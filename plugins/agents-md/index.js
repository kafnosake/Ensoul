/** Load the active project's instructions into its panel conversations. */
const fs = require('fs');
const path = require('path');
const MAX_BYTES = 64 * 1024;

module.exports = {
  name: 'agents-md',
  description: t('读取当前工作区的 AGENTS.md 作为面板会话的项目说明。'),
  setup(api) {
    let cachedFile = '';
    let cachedStamp = '';
    let cachedRules = '';

    api.addPrompt((ctx) => {
      const root = api.workspace;
      if (!root || (ctx?.panelId && api.panels().find(p => p.id === ctx.panelId)?.noWorkspacePrompt)) return '';
      const file = path.join(root, 'AGENTS.md');
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) return '';
        const stamp = String(stat.mtimeMs) + ':' + stat.size;
        if (file === cachedFile && stamp === cachedStamp) return cachedRules;
        const handle = fs.openSync(file, 'r');
        let body;
        try {
          const bytes = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
          const length = fs.readSync(handle, bytes, 0, bytes.length, 0);
          body = bytes.subarray(0, length).toString('utf8').trim();
        } finally {
          fs.closeSync(handle);
        }
        const tail = stat.size > MAX_BYTES ? t('说明过长，可使用 read_file 查看余下内容。') : '';
        cachedRules = body ? ['--- AGENTS.md ---', body, tail].filter(Boolean).join('\n') : '';
        cachedFile = file;
        cachedStamp = stamp;
        return cachedRules;
      } catch (error) {
        if (error.code !== 'ENOENT') api.log('AGENTS.md: ' + error.message);
        cachedFile = '';
        return '';
      }
    });
  },
};
