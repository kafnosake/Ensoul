import { api } from '../core/api';

const missingFocusHandler = /^Error invoking remote method 'panel:focus': (?:Error: )?No handler registered for 'panel:focus'$/;

/** 显式跳转会带回实际宿主。旧桥仍可选标签，先确认面板存在。 */
export async function focusConversationPanel(id: string): Promise<boolean> {
  if (!id) return false;
  if (api.panel.focus) {
    try {
      return await api.panel.focus(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!missingFocusHandler.test(message)) return false;
    }
  }

  try {
    const ws = await api.workspace.get();
    if (!ws?.panels || !Object.hasOwn(ws.panels, id)) return false;
    return Boolean(await api.panel.activate(id));
  } catch {
    return false;
  }
}
