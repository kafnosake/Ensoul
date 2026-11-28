/**
 * 协调器写入前保存旧版本，提交成功后记录自动回滚所需的版本信息。
 * 历史备份保存在应用数据根的项目分区 .ensoul/backups/。
 */
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');

const PARAMS = {
  keep: { label: t('每个文件最多留几份'), type: 'number', default: 40, min: 1, max: 500, hint: t('超了就删最旧的') },
  crossPanel: { label: t('允许撤销别的面板的写入'), type: 'bool', default: false, hint: t('默认只撤本面板自己的写入') },
};

// 恢复前的版本也要能够手工恢复，恢复动作本身则不进入自动撤销流水。
const INTERNAL = new Set(['restore_backup', 'rollback_recent']);
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const pathKey = (rel) => process.platform === 'win32' ? rel.toLowerCase() : rel;
const safeRel = (root, full) => {
  const rel = path.relative(root, full);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return '';
  return rel.replace(/\\/g, '/');
};

module.exports = {
  params: PARAMS,
  name: 'file-backup',
  storage: { project: ['.ensoul/state/file-backup.json', '.ensoul/backups'] },
  description: t('写文件前自动备份旧内容，并提供 list_backups / restore_backup 两个工具'),

  setup(api) {
    const root = path.resolve(api.workspace);
    const realRoot = fs.realpathSync.native(root);
    const maxKeep = Math.max(1, Math.round(Number(api.param('keep')) || 40));
    const box = api.dataPath('.ensoul/backups');
    const journal = path.join(box, '_journal.json');
    const slot = (rel) => path.join(box, 'by-path', sha(pathKey(rel)));
    const legacySlot = (rel) => path.join(box, rel.replace(/[\\/]/g, '__'));

    const resolveFile = (input) => {
      const full = path.resolve(root, input);
      const given = safeRel(root, full);
      if (!given) return null;
      const suffix = [];
      let existing = full;
      while (true) {
        try {
          const rel = safeRel(realRoot, path.join(fs.realpathSync.native(existing), ...suffix));
          return rel ? { rel, given } : null;
        } catch (error) {
          const parent = path.dirname(existing);
          if (error.code !== 'ENOENT' || parent === existing) return null;
          suffix.unshift(path.basename(existing));
          existing = parent;
        }
      }
    };

    const scan = (dir) => {
      try {
        return fs.readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.bak')).map((entry) => entry.name).sort().reverse();
      } catch { return []; }
    };
    const backups = ({ rel, given }) => {
      const entries = new Map();
      for (const dir of new Set([slot(rel), legacySlot(rel), legacySlot(given)])) {
        for (const name of scan(dir)) if (!entries.has(name)) entries.set(name, path.join(dir, name));
      }
      return new Map([...entries.keys()].sort().reverse().map((name) => [name, entries.get(name)]));
    };
    const keepOne = (rel, text) => {
      const dir = slot(rel);
      fs.mkdirSync(dir, { recursive: true });
      const time = new Date().toISOString().replace(/[:.]/g, '-');
      const prefix = time + '~';
      const last = scan(dir).find((name) => name.startsWith(prefix));
      const sequence = last?.startsWith(prefix) ? Number(last.slice(prefix.length, -4)) + 1 : 0;
      const name = prefix + String(sequence).padStart(6, '0') + '.bak';
      fs.writeFileSync(path.join(dir, name), text, { encoding: 'utf8', flag: 'wx' });
      return name;
    };
    const loadJournal = () => {
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(journal, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      if (!Array.isArray(parsed)) throw Error(t('历史流水格式错误'));
      return parsed;
    };
    const saveJournal = (entries) => {
      const temp = journal + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(temp, JSON.stringify(entries.slice(-80), null, 2), 'utf8');
        fs.renameSync(temp, journal);
      } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp);
      }
    };

    api.onFileWrite((event) => {
      const rel = safeRel(realRoot, event.path);
      if (!rel || event.before === null || sha(event.before) !== event.beforeHash) return;
      let bak;
      try { bak = keepOne(rel, event.before); }
      catch (error) { api.log(t('备份失败：'), error.message); return; }
      return () => {
        try {
          if (!INTERNAL.has(event.toolName)) {
            const entries = loadJournal().filter((entry) => entry && !entry.internal);
            entries.push({ rel, bak, time: Date.now(), panelId: event.panelId, toolCallId: event.toolCallId,
              tool: event.toolName, beforeHash: event.beforeHash, afterHash: event.afterHash });
            saveJournal(entries);
          }
          const dir = slot(rel);
          for (const name of scan(dir).slice(maxKeep)) fs.unlinkSync(path.join(dir, name));
        } catch (error) { api.log(t('更新备份流水失败：'), error.message); }
      };
    });

    api.addTool(
      {
        name: 'list_backups', kits: ['ops'],
        description: t('看某个文件留了几份历史备份（每次改它之前自动留的）'),
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
      (args) => {
        const input = String(args?.path || '');
        const file = resolveFile(input);
        if (!file) return t('路径不在工作区里：') + input;
        const names = [...backups(file).keys()];
        if (!names.length) return input + t(' 还没有备份。');
        return input + t(' 的备份（新的在前）：\n') + names.map((name) => '- ' + name).join('\n');
      },
    );

    api.addTool(
      {
        name: 'restore_backup', kits: ['ops'],
        description: t('把某个文件回滚到某一份备份；不传 backup 就回滚到最新的一份'),
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, backup: { type: 'string' } },
          required: ['path'],
        },
      },
      (args) => {
        const input = String(args?.path || '');
        const file = resolveFile(input);
        if (!file) return t('路径不在工作区里：') + input;
        const entries = backups(file);
        if (!entries.size) return input + t(' 没有备份，回滚不了。');
        const chosen = String(args?.backup || entries.keys().next().value);
        const source = entries.get(chosen);
        if (!source) return t('没有这份备份：') + chosen + '\n' + t('现有的：') + [...entries.keys()].join('、');
        try {
          const text = fs.readFileSync(source, 'utf8');
          api.files.write(file.rel, text);
          return '已把 ' + input + ' 回滚到 ' + chosen + '（' + text.length + ' 字符）。';
        } catch (error) { return t('回滚失败：') + error.message; }
      },
    );

    api.addTool(
      {
        name: 'rollback_recent', kits: ['ops'],
        description: t('撤销最近几步本面板的写入。仅在对应写入版本仍在位时恢复。'),
        parameters: {
          type: 'object',
          properties: {
            steps: { type: 'number', description: t('撤销最近几步写入操作（默认 1，最多 20）') },
            panelId: { type: 'string', description: t('限制到指定面板；撤销其他面板需启用跨面板设置') },
          },
        },
      },
      (args) => {
        const steps = Math.max(1, Math.min(20, Math.round(Number(args?.steps) || 1)));
        const allowCross = api.param('crossPanel') === true;
        const me = api.currentWrite?.()?.panelId || '';
        const requested = String(args?.panelId || '');
        if (!allowCross && !me) return t('这条调用没有面板身份，无法撤销写入。');
        if (!allowCross && requested && requested !== me) return t('未启用跨面板撤销。');

        let entries;
        try { entries = loadJournal(); }
        catch { return t('读取历史流水失败。'); }
        if (!entries.length) return t('暂无写入历史流水，无法批量撤销。');
        const owner = requested || (allowCross ? '' : me);
        const indexed = entries.map((item, index) => ({ item, index, file: item?.rel ? resolveFile(item.rel) : null }));
        const candidates = indexed.filter(({ item }) => item?.panelId && !item.internal && (!owner || item.panelId === owner));
        if (!candidates.length) return t('本面板没有可撤销的写入记录。');

        const complete = new Set();
        const rolled = [];
        const failed = [];
        for (const { item, index, file } of candidates.slice(-steps).reverse()) {
          try {
            if (!file) throw Error(t('路径非法'));
            if (!item.beforeHash || !item.afterHash) throw Error(t('旧记录缺少版本信息，请选定备份后显式恢复'));
            const key = pathKey(file.rel);
            if (indexed.slice(index + 1).some((other) => other.file && pathKey(other.file.rel) === key && !other.item.internal && !complete.has(other.index))) {
              throw Error(t('此文件有后续写入，保留当前版本'));
            }
            if (api.files.revision(file.rel) !== item.afterHash) throw Error(t('文件在该次写入后已变化，保留当前版本'));
            const source = backups(file).get(item.bak);
            if (!source) throw Error(t('备份文件缺失'));
            const old = fs.readFileSync(source, 'utf8');
            if (sha(old) !== item.beforeHash) throw Error(t('备份内容与流水不符'));
            api.files.writeBatch([{ path: file.rel, text: old, expected: item.afterHash }]);
            complete.add(index);
            rolled.push(item.rel);
          } catch (error) { failed.push(item.rel + '（' + error.message + '）'); }
        }

        const lines = [
          '已恢复 ' + rolled.length + ' 项，未恢复 ' + failed.length + ' 项：',
          ...rolled.map((rel) => '✔ 恢复：' + rel),
          ...failed.map((detail) => '✖ 失败：' + detail),
        ];
        if (complete.size) {
          try { saveJournal(entries.filter((_item, index) => !complete.has(index))); }
          catch (error) { lines.push(t('无法更新历史流水：') + error.message); }
        }
        return lines.join('\n');
      },
    );
  },
};
