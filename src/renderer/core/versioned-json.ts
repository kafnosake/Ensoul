import { COLLECTION_MAX_BYTES, MISSING_HASH, type FileVersion } from '../../shared/file-version';
import { api } from './api';

export async function readVersionedJson(
  rel: string,
  label: string,
  panelId?: string,
  expectedWorkspace?: string,
): Promise<{ data: unknown; version: FileVersion }> {
  const snapshot = await api.fs.readVersioned(rel, panelId, { purpose: 'collection', expectedWorkspace });
  const version = snapshot?.version;
  if (version?.preview === 'large') {
    throw new Error(label + '太大，无法更新（' + Math.ceil(version.size / 1024) + ' KB）');
  }
  if (!version?.hash || version.preview || (snapshot.error && version.hash !== MISSING_HASH)) {
    throw new Error('读取' + label + '失败' + (snapshot?.error ? '：' + snapshot.error : ''));
  }
  if (version.hash === MISSING_HASH) return { data: undefined, version };

  try {
    return { data: JSON.parse(snapshot.text.trim()) as unknown, version };
  } catch {
    throw new Error(label + '的 JSON 无法解析');
  }
}

/** 在同一份快照上读取和写入。冲突时，调用方的修改会合并进最新版本。 */
export async function updateVersionedJson(
  rel: string,
  label: string,
  mutate: (data: unknown) => unknown,
  panelId?: string,
  expectedWorkspace?: string,
): Promise<unknown> {
  let existed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, version } = await readVersionedJson(rel, label, panelId, expectedWorkspace);
    const missing = version.hash === MISSING_HASH;
    if (missing && existed) throw new Error(label + '已被删除，请重新操作');
    existed ||= !missing;

    const next = mutate(data);
    if (next === data) return data;
    const json = JSON.stringify(next, null, 2);
    if (json === undefined) throw new Error(label + '的格式无法识别');
    const text = json.replace(/\n/g, version.eol ?? '\n');
    if (new TextEncoder().encode(text).byteLength > COLLECTION_MAX_BYTES) {
      throw new Error(label + '更新后会超出大小上限');
    }
    const receipt = await api.fs.write(rel, text, panelId, version, { allowMissing: missing, expectedWorkspace });
    if (receipt?.ok === true) return next;
    if (!receipt?.conflict && receipt?.reason !== 'conflict') {
      throw new Error(receipt?.error || '写入' + label + '失败，未收到成功回执');
    }
  }
  throw new Error(label + '同时被修改，请重试');
}
