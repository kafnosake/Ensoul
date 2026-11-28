/**
 * prompt-manager —— 本地提示词块的编辑与合并预览。
 */

const fs = require('fs');
const path = require('path');
const { slicePromptBlocks } = require('./parser');

const STATE_FILE = '.ensoul/state/prompt-manager.json';
const CMD_FILE = '.ensoul/state/prompt-manager.cmd.json';

module.exports = {
  name: 'prompt-manager',
  description: t('提示词管理台：拆分、编辑和预览提示词块'),
  panel: {
    kind: 'prompt-manager',
    label: t('提示词管理台'),
    title: t('提示词管理台'),
    hint: t('编辑本地保存的提示词块，或从内置示例开始'),
    body: 'messages',
  },
  setup(api) {
    api.log(t('[prompt-manager] 原生提示词管理台插件已加载'));

    const ensureDir = (p) => {
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    };

    const readState = () => {
      try {
        if (fs.existsSync(STATE_FILE)) {
          return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        }
      } catch {}
      return null;
    };

    const writeState = (s) => {
      try {
        ensureDir(STATE_FILE);
        fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), 'utf8');
      } catch (e) {
        api.log(`[prompt-manager] 写入状态失败: ${e.message}`);
      }
    };

    // 轮询检查命令文件（来自渲染层）
    const interval = setInterval(() => {
      try {
        if (!fs.existsSync(CMD_FILE)) return;
        const text = fs.readFileSync(CMD_FILE, 'utf8');
        fs.unlinkSync(CMD_FILE);
        if (!text) return;
        const cmd = JSON.parse(text);
        const state = readState() || {};

        if (cmd.action === 'save_blocks') {
          state.blocks = cmd.blocks;
          state.updatedAt = Date.now();
          writeState(state);
          api.log(t('[prompt-manager] 用户更新了提示词块配置'));
        } else if (cmd.action === 'reset_to_raw') {
          state.blocks = slicePromptBlocks(cmd.rawPrompt || state.rawPrompt || '');
          state.updatedAt = Date.now();
          writeState(state);
          api.log(t('[prompt-manager] 已重新拆分提示词'));
        }
      } catch (e) {
        api.log(`[prompt-manager] 执行命令失败: ${e.message}`);
      }
    }, 400);

    return () => clearInterval(interval);
  },
};
