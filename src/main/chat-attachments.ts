import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fitImageForModel } from './image-fit';
import { userDataPath } from './paths';

const IMAGE_DATA = /^data:image\//i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MODEL_EDGE = 1600;
const TOOL_FALLBACK_EDGES = [1200, 900];
const USER_SHRINK_AT = 2.5 * 1024 * 1024;
const TOOL_SHRINK_AT = 1.5 * 1024 * 1024;
const TOOL_SEND_LIMIT = 3.6 * 1024 * 1024;

interface ImagePart {
  type: 'image_url';
  image_url: { url: string };
}

const imagePart = (url: string): ImagePart => ({ type: 'image_url', image_url: { url } });

/** 先存原图供后续引用，模型尺寸和压缩在组装请求时单独决定。 */
export function saveShot(dataUrl: string): string {
  const match = /^data:image\/([a-z][a-z0-9.+-]*);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!match) return '';
  const ext = match[1].toLowerCase().replace(/^jpeg$/, 'jpg').replace(/\+xml$/, '');
  const dir = userDataPath('shots');
  const file = path.join(dir, `${Date.now().toString(36)}-${randomUUID()}.${ext}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, Buffer.from(match[2], 'base64'), { flag: 'wx' });
    return file;
  } catch {
    return '';
  }
}

/** 排队里的磁盘路径原样引用；只有新粘贴的 data URL 需要落盘。 */
export function keepShot(value: string): string {
  const source = String(value || '');
  if (IMAGE_DATA.test(source)) return saveShot(source);
  return source && fs.existsSync(source) ? source : '';
}

/** 旧附件可能被改过扩展名，以可识别的文件签名为准。 */
function mimeOf(bytes: Buffer, file: string): string {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const header = bytes.toString('ascii', 0, 12);
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';

  const ext = path.extname(file).slice(1).toLowerCase() || 'png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'svg') return 'image/svg+xml';
  return `image/${ext}`;
}

async function readPart(file: string): Promise<ImagePart | null> {
  try {
    const bytes = await fs.promises.readFile(file);
    return imagePart(`data:${mimeOf(bytes, file)};base64,${bytes.toString('base64')}`);
  } catch {
    return null;
  }
}

/** 用户附件和历史图片允许原始 data URL，拟合失败时仍尝试读取原图。 */
export async function shotPart(file: string): Promise<ImagePart | null> {
  const source = String(file || '');
  if (!source) return null;
  if (IMAGE_DATA.test(source)) return imagePart(source);
  try {
    const fit = await fitImageForModel(source, { edge: MODEL_EDGE, quality: 92, maxBytes: USER_SHRINK_AT });
    return readPart(fit?.path ?? source);
  } catch {
    return null;
  }
}

/** 工具预览与插话的磁盘图片按更严的请求上限拟合，超限时逐档缩小。 */
export async function seePart(file: string): Promise<ImagePart | null> {
  try {
    const options = { quality: 90, maxBytes: TOOL_SHRINK_AT };
    const fit = await fitImageForModel(file, { ...options, edge: MODEL_EDGE });
    if (!fit) return null;
    if (fit.bytes <= TOOL_SEND_LIMIT) return readPart(fit.path);
    for (const edge of TOOL_FALLBACK_EDGES) {
      const smaller = await fitImageForModel(file, { ...options, edge });
      if (smaller && smaller.bytes <= TOOL_SEND_LIMIT) return readPart(smaller.path);
    }
    return null;
  } catch {
    return null;
  }
}
