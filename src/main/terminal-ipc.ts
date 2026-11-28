import { workspaceRoot } from './fsapi';
import type { RpcIpcMain } from './rpc';
import { closeTerminal, readTerminal, resizeTerminal, restartTerminal, startTerminal, writeTerminal } from './terminal';

export function registerTerminalIpc(ipcMain: Pick<RpcIpcMain, 'handle'>): void {
  const start = (open: typeof startTerminal, panelId: string, cwd?: string, cols?: number, rows?: number) =>
    open(String(panelId || ''), String(cwd || '') || workspaceRoot(), Number(cols) || 100, Number(rows) || 30);

  ipcMain.handle('term:start', (_e, panelId: string, cwd?: string, cols?: number, rows?: number) =>
    start(startTerminal, panelId, cwd, cols, rows),
  );
  // xterm 已经发送原始回车，不再补换行。
  ipcMain.handle('term:write', (_e, panelId: string, data: string) =>
    writeTerminal(String(panelId || ''), String(data ?? '')),
  );
  ipcMain.handle('term:resize', (_e, panelId: string, cols: number, rows: number) =>
    resizeTerminal(String(panelId || ''), Number(cols) || 0, Number(rows) || 0),
  );
  ipcMain.handle('term:read', (_e, panelId: string) => readTerminal(String(panelId || '')));
  ipcMain.handle('term:restart', (_e, panelId: string, cwd?: string, cols?: number, rows?: number) =>
    start(restartTerminal, panelId, cwd, cols, rows),
  );
  ipcMain.handle('term:close', (_e, panelId: string) => closeTerminal(String(panelId || '')));
}
