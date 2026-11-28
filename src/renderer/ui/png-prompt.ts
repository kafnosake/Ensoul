import { fileUrl } from './file-open';

/**
 * 从 ComfyUI 出的 PNG 里挖出**生成时用的提示词与采样参数**。
 *
 * ComfyUI 默认会把提交的 API 工作流整份写进 PNG 的 tEXt 块（键名 `prompt`），
 * 所以图本身就带着"我是怎么被画出来的"。
 *
 * 图片查看器和作品页都用 PNG 文件补全生成记录。
 *
 * 直接读 file:// 的响应流。像素块随读随丢，找到工作流后停止读取。
 * 文本块在 IDAT 后时仍要走过前面的字节，只有命中的文本会留在解析器中。
 */
export interface PngPrompt {
  positive: string;
  negative: string;
  params: Record<string, unknown>;
}

/** 一个节点里能当提示词的文本格 —— 不同工作流叫的名字不一样，都得认 */
function textOfNode(node: any): string {
  const i = (node && node.inputs) || {};
  for (const k of ['text', 'prompt', 'instruction', 'positive', 'caption']) {
    const v = i[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

/** 顺着引用（`[节点id, 输出序号]`）取那个节点的文本 */
function textOfRef(wf: Record<string, any>, ref: unknown): string {
  if (!Array.isArray(ref)) return '';
  const n = wf[String(ref[0])];
  return textOfNode(n);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PROMPT_KEY = [0x70, 0x72, 0x6f, 0x6d, 0x70, 0x74, 0];
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_LEGACY_FILE_BYTES = 1024 * 1024;
const utf8 = new TextDecoder('utf-8');

function legacyPngText(bytes: Uint8Array): string {
  // tEXt / zTXt 规范用 Latin-1，ComfyUI 也写过 UTF-8。
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return text;
  }
}

async function inflatePngText(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  let delivered = 0;
  const input = new ReadableStream<BufferSource>({
    pull(controller) {
      // 每次只喂一小段，让解压器在压缩率很高时也能及时停住。
      const end = Math.min(delivered + 4096, bytes.length);
      if (end > delivered) controller.enqueue(bytes.subarray(delivered, end));
      delivered = end;
      if (delivered === bytes.length) controller.close();
    },
  });
  const reader = input.pipeThrough(new DecompressionStream('deflate')).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_TEXT_BYTES) throw new Error('PNG 解压文本超出读取上限');
      chunks.push(value);
    }
    const text = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      text.set(chunk, offset);
      offset += chunk.length;
    }
    return text;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function promptChunkText(type: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (type === 'tEXt') return legacyPngText(bytes);
  if (type === 'zTXt') return bytes[0] === 0 ? legacyPngText(await inflatePngText(bytes.subarray(1))) : '';
  // 旧图有直接把 JSON 写在 iTXt 关键词之后的格式。
  const flag = bytes[0];
  if (flag !== 0 && flag !== 1) return utf8.decode(bytes);
  if (bytes[1] !== 0) return '';
  const languageEnd = bytes.indexOf(0, 2);
  const keywordEnd = languageEnd < 0 ? -1 : bytes.indexOf(0, languageEnd + 1);
  if (keywordEnd < 0) return '';
  const text = bytes.subarray(keywordEnd + 1);
  return utf8.decode(flag ? await inflatePngText(text) : text);
}

async function readPngWorkflow(body: ReadableStream<Uint8Array>): Promise<Record<string, any> | null> {
  const reader = body.getReader();
  let chunk: Uint8Array = new Uint8Array(0);
  let cursor = 0;
  // 无输出缓冲区时只推进游标，因此不复制 IDAT 等跳过的块。
  async function advance(bytes: number, output?: Uint8Array): Promise<boolean> {
    let copied = 0;
    while (copied < bytes) {
      if (cursor === chunk.length) {
        const next = await reader.read();
        if (next.done) return false;
        chunk = next.value;
        cursor = 0;
      }
      const count = Math.min(bytes - copied, chunk.length - cursor);
      if (output) output.set(chunk.subarray(cursor, cursor + count), copied);
      cursor += count;
      copied += count;
    }
    return true;
  }

  try {
    const header = new Uint8Array(8);
    if (!await advance(header.length, header) || !PNG_SIGNATURE.every((byte, index) => header[index] === byte)) return null;
    const lengths = new DataView(header.buffer);
    const key = new Uint8Array(PROMPT_KEY.length);
    while (await advance(header.length, header)) {
      const length = lengths.getUint32(0);
      const type = String.fromCharCode(...header.subarray(4));
      if (type === 'IEND' || length > 0x7fff_ffff) break;
      let left = length;
      if (left >= key.length && (type === 'tEXt' || type === 'iTXt' || type === 'zTXt')) {
        if (!await advance(key.length, key)) break;
        left -= key.length;
        if (PROMPT_KEY.every((byte, index) => key[index] === byte)) {
          if (length > MAX_TEXT_BYTES) return null;
          const text = new Uint8Array(left);
          if (!await advance(left, text) || !await advance(4)) break;
          try {
            const workflow = JSON.parse(await promptChunkText(type, text));
            if (workflow && typeof workflow === 'object' && !Array.isArray(workflow)) return workflow;
          } catch { /* 无效的文本块不拦住后续的有效提示词。 */ }
          continue;
        }
      }
      if (!await advance(left + 4)) break; // 数据 + CRC
    }
    return null;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function pngBody(response: Response): Promise<ReadableStream<Uint8Array> | null> {
  if (response.body) return response.body;
  const size = Number(response.headers?.get('content-length'));
  if (!Number.isInteger(size) || size <= 0 || size > MAX_LEGACY_FILE_BYTES) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== size) return null;
  return new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.close(); },
  });
}

export async function pngPromptFromFile(target: string, signal?: AbortSignal): Promise<PngPrompt | null> {
  try {
    const raw = String(target || '').trim();
    if (!raw || signal?.aborted) return null;
    const res = await fetch(/^file:\/\//i.test(raw) ? raw : fileUrl(raw), signal ? { signal } : undefined);
    if (!res.ok) return null;
    const body = await pngBody(res);
    const wf = body && await readPngWorkflow(body);
    if (!wf || signal?.aborted) return null;
    let positive = '';
    let negative = '';
    const params: Record<string, unknown> = {};

    // 认正/负向：看哪个文本节点被采样器的 positive / negative 引用了
    for (const id of Object.keys(wf)) {
      const n = wf[id];
      if (!n || !/^(KSampler|SamplerCustom)/.test(String(n.class_type || ''))) continue;
      const ins = n.inputs || {};
      positive = positive || textOfRef(wf, ins.positive);
      negative = negative || textOfRef(wf, ins.negative);
      if (typeof ins.steps === 'number') params.steps = ins.steps;
      if (typeof ins.cfg === 'number') params.cfg = ins.cfg;
      if (typeof ins.sampler_name === 'string') params.sampler = ins.sampler_name;
      if (typeof ins.scheduler === 'string') params.scheduler = ins.scheduler;
      break;
    }
    // 没挂到采样器上（不少图像编辑工作流就是这样，提示词直接喂给 conditioning 节点）：
    // 退到"所有节点里最长的那段文本" —— 长的那段几乎一定是正向描述
    if (!positive) {
      let best = '';
      for (const id of Object.keys(wf)) {
        const t = textOfNode(wf[id]);
        if (t.trim().length > best.length) best = t;
      }
      positive = best;
    }
    if (negative && negative.trim() === positive.trim()) negative = '';
    // 支持将采样参数直接写在节点输入里的工作流。
    if (params.steps === undefined || params.seed === undefined) {
      for (const id of Object.keys(wf)) {
        const i = (wf[id] && wf[id].inputs) || {};
        if (params.steps === undefined && typeof i.steps === 'number') params.steps = i.steps;
        if (params.seed === undefined && typeof i.seed === 'number') params.seed = i.seed;
        if (typeof i.aspect_ratio === 'string' && i.aspect_ratio.trim()) params.aspect = i.aspect_ratio;
      }
    }

    // 尺寸：Empty*Latent 优先，其次 conditioning 节点自带的 width / height
    let sized = false;
    for (const id of Object.keys(wf)) {
      const n = wf[id];
      const i = (n && n.inputs) || {};
      if (/^Empty.*Latent/.test(String(n && n.class_type)) && typeof i.width === 'number' && typeof i.height === 'number') {
        params.size = i.width + 'x' + i.height;
        sized = true;
        break;
      }
    }
    if (!sized) {
      for (const id of Object.keys(wf)) {
        const i = (wf[id] && wf[id].inputs) || {};
        if (typeof i.width === 'number' && typeof i.height === 'number') {
          params.size = i.width + 'x' + i.height;
          break;
        }
      }
    }

    return { positive: positive.trim(), negative: negative.trim(), params };
  } catch {
    return null;
  }
}
