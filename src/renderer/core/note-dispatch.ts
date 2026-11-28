import { api } from './api';

export async function noteAction(action: 'assign' | 'cancel' | 'edit', payload: object): Promise<string> {
  const result = await api.ext.sectionAction('notes', 'note-dispatch', action, JSON.stringify(payload));
  if (!result.ok) throw new Error(result.error || '便签操作失败');
  return result.reply || '';
}
