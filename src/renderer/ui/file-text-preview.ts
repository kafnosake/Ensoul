import { api } from '../core/api';
import { t } from '../core/i18n';

export interface FileTextPreview {
  state: 'ok' | 'note' | 'fail';
  text: string;
}

export function errorText(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
}

export function missingFileHandler(error: unknown, channel: 'fs:resolve' | 'fs:readVersioned'): boolean {
  const message = errorText(error);
  const prefix = "Error invoking remote method '" + channel + "': ";
  const detail = message.startsWith(prefix) ? message.slice(prefix.length) : message;
  const missing = "No handler registered for '" + channel + "'";
  return detail === missing || detail === 'Error: ' + missing;
}

const LEGACY_READ_FAILURE = '读取失败：';
const LEGACY_PREVIEW_NOTICE = /^(?:（这个文件有 \d+ KB，先不整个读进来）|（二进制文件，\d+ KB）)$/;

/** 复制需要原始正文；预览框还可以显示目录、大文件等说明。 */
export async function readFileTextPreview(
  path: string, panelId?: string, workspace?: string, isCurrent = () => true,
): Promise<FileTextPreview | null> {
  if (!isCurrent()) return null;
  if (typeof api.fs.readVersioned === 'function') {
    try {
      const { text, error, version } = await api.fs.readVersioned(path, panelId, workspace ? { expectedWorkspace: workspace } : undefined);
      if (error !== undefined) return { state: 'fail', text: error };
      if (version.preview === 'directory') return { state: 'note', text: t('这是一个目录，没有可编辑的正文。') };
      return { state: version.preview ? 'note' : 'ok', text };
    } catch (error) {
      if (!missingFileHandler(error, 'fs:readVersioned')) return { state: 'fail', text: errorText(error) };
    }
  }

  if (!isCurrent()) return null;
  try {
    const text = await api.fs.read(path, panelId);
    if (text.startsWith(LEGACY_READ_FAILURE)) return { state: 'fail', text: text.slice(LEGACY_READ_FAILURE.length) };
    return { state: LEGACY_PREVIEW_NOTICE.test(text) ? 'note' : 'ok', text };
  } catch (error) {
    return { state: 'fail', text: errorText(error) };
  }
}
