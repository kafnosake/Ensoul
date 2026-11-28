const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const TIMER_PATH = '.ensoul/state/notes.timers.json';
const REQUEST_PREFIX = 'note:';
const FINISHED_TIMER_TTL = 24 * 60 * 60 * 1000;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function sameTimer(current, expected) {
  return current && current.id === expected.id && current.requestId === expected.requestId
    && current.createdAt === expected.createdAt && current.due === expected.due
    && current.noteId === expected.noteId && current.panelId === expected.panelId;
}

function createNoteDispatch(api, { memoFileOf, prefix, stripPrefix, pinLimit }) {
  const timersFile = api.dataPath(TIMER_PATH);
  const readPins = (boardId) => {
    const list = readJson(memoFileOf(boardId), []);
    return Array.isArray(list) ? list : [];
  };
  const pinOf = (boardId, noteId) => readPins(boardId).find((pin) => pin?.id === noteId);
  const updatePin = (boardId, noteId, update) => {
    const list = readPins(boardId);
    const index = list.findIndex((pin) => pin?.id === noteId);
    if (index < 0) return false;
    const next = update(list[index]);
    if (!next) return false;
    list[index] = next;
    writeJson(memoFileOf(boardId), list);
    return true;
  };
  const readTimers = () => {
    const value = readJson(timersFile, {});
    return { ...value, tasks: Array.isArray(value?.tasks) ? value.tasks : [] };
  };
  const writeTimers = (doc) => writeJson(timersFile, { ...doc, at: Date.now() });
  const appendTimer = (timer) => {
    const doc = readTimers();
    const seq = (Number(doc.seq) || 0) + 1;
    const entry = { ...timer, id: 't' + seq, createdAt: Date.now(), autoSend: true };
    writeTimers({ ...doc, seq, tasks: [...doc.tasks, entry] });
    return entry;
  };

  const findTarget = (panelId) => api.panels().find((panel) => panel.id === panelId)
    || (panelId && api.openClosedPanel?.(panelId));

  function submit(boardId, target, text, requestId) {
    const previous = api.tasks.request(requestId, boardId);
    if (previous) {
      if (previous.panelId !== target.panelId || previous.text !== text) throw new Error('便签请求编号已用于另一份任务');
      if (['failed', 'cancelled', 'cancelling', 'interrupted'].includes(previous.status)) {
        throw new Error(previous.error || '便签任务已停止');
      }
      if (previous.status !== 'queued') return previous;
    }
    const panel = findTarget(target.panelId);
    if (!panel) throw new Error('便签承办人的工作面无法打开');
    const title = stripPrefix(text).trim().split(/\r?\n/, 1)[0].slice(0, 60);
    const result = api.tasks.submit({ panelId: panel.id, requestId, title, text }, { panelId: boardId });
    if (!result.ok) throw new Error(result.error || '便签派单失败');
    return result.task;
  }

  function assign({ boardId, noteId, text, target, requestId, delayMin, dueAt }) {
    if (!boardId || !noteId || !requestId || !target?.panelId || target.panelId === boardId
        || !api.panels().some((panel) => panel.id === boardId && ['notes', 'sticker'].includes(panel.kind))) {
      throw new Error('便签派单需要原白板、便签和承办人');
    }
    const pin = pinOf(boardId, noteId);
    if (!pin) throw new Error('找不到要派送的原便签');
    const body = stripPrefix(text || pin.text).trim();
    if (!body) throw new Error('便签内容不能为空');
    const sendText = prefix + '\n' + body;
    const key = REQUEST_PREFIX + noteId + ':' + requestId;
    if (pin.targetRequestId === key) {
      const previous = pin.targetTaskId ? api.tasks.get(pin.targetTaskId) : readTimers().tasks.find((timer) => timer?.requestId === key && timer.boardId === boardId);
      if (previous && ((previous.text || previous.sendText) !== sendText || previous.panelId !== target.panelId)) {
        throw new Error('便签请求编号已用于另一份任务');
      }
      return { taskId: pin.targetTaskId, due: pin.targetDue };
    }

    const now = Date.now();
    const delay = Number(delayMin);
    const requestedDue = Number(dueAt);
    const due = Number.isFinite(requestedDue) && requestedDue > 0 ? requestedDue
      : Number.isFinite(delay) && delay > 0 ? now + delay * 60000 : 0;
    let task;
    let entry;
    if (due) {
      entry = appendTimer({ boardId, noteId, requestId: key, panelId: target.panelId, target, due, sendText, workspace: api.workspace });
    } else {
      task = submit(boardId, target, sendText, key);
    }
    try {
      updatePin(boardId, noteId, (current) => ({
        ...current, done: undefined, targetError: undefined, targetEmp: target,
        targetRequestId: key, targetTaskId: task?.id, targetDue: due || undefined, targetSent: Boolean(task),
      }));
    } catch (error) {
      if (task && !api.tasks.get(task.id)?.runId) api.tasks.cancel(task.id, boardId);
      if (entry) removeTimer(entry);
      throw error;
    }
    return { taskId: task?.id, due: due || undefined };
  }

  function removeTimer(timer) {
    const doc = readTimers();
    const tasks = doc.tasks.filter((entry) => !sameTimer(entry, timer));
    if (tasks.length !== doc.tasks.length) writeTimers({ ...doc, tasks });
  }

  function cancel({ boardId, noteId, requestId }) {
    const pin = pinOf(boardId, noteId);
    if (!pin || pin.targetSent || pin.targetRequestId !== requestId) throw new Error('便签派单状态已变化，请刷新后重试');
    const doc = readTimers();
    const memoFile = memoFileOf(boardId);
    const tasks = doc.tasks.filter((entry) => {
      if (entry?.sent || entry?.noteId !== noteId) return true;
      if (requestId) return entry.requestId !== requestId || entry.boardId !== boardId;
      return entry.boardId !== boardId && !isMemoFile(entry.memoFile, memoFile, boardId);
    });
    if (tasks.length !== doc.tasks.length) writeTimers({ ...doc, tasks });
    updatePin(boardId, noteId, (current) => ({
      ...current, targetEmp: undefined, targetRequestId: undefined, targetTaskId: undefined,
      targetDue: undefined, targetSent: undefined, targetError: undefined,
    }));
  }

  function receipt(ctx) {
    if (!ctx?.taskId) return null;
    const task = api.tasks.get(ctx.taskId, ctx.panelId);
    if (!task?.requestId?.startsWith(REQUEST_PREFIX)) return '当前任务没有关联的便签派单。';
    if (task.panelId !== ctx.panelId || task.runId !== ctx.runId || task.status !== 'running') {
      return '当前便签的执行记录已变化，无法提交回执。';
    }
    const boardId = task.originPanelId;
    const pin = readPins(boardId).find((item) => item?.targetTaskId === task.id && item.targetRequestId === task.requestId);
    if (!pin) return '找不到当前任务的原便签，或便签已被重新派单。';
    if (pin.done) return '这张便签已盖过完成章。';
    const by = pin.targetEmp?.name || t('AI员工');
    updatePin(boardId, pin.id, (current) => ({
      ...current, targetSent: true,
      done: { at: Date.now(), by, empId: current.targetEmp?.id || '', panelId: ctx.panelId },
    }));
    return '已给便签「' + stripPrefix(pin.text).slice(0, 30) + '」盖上「已完成」章（' + by + '）。';
  }

  function isMemoFile(candidate, absolute, boardId) {
    return candidate && (path.resolve(candidate) === absolute
      || candidate.replace(/\\/g, '/') === '.ensoul/state/memo/' + boardId + '.json');
  }

  function legacyBoard(timer) {
    if (!timer.memoFile || !timer.noteId) return '';
    const name = path.basename(timer.memoFile, '.json');
    return isMemoFile(timer.memoFile, memoFileOf(name), name) ? name : '';
  }

  function settle(timer, info) {
    const doc = readTimers();
    const index = doc.tasks.findIndex((current) => sameTimer(current, timer) && !current.sent);
    if (index < 0) return;
    const sentAt = Date.now();
    const { taskId, error } = info;
    const ok = !error;
    const boardId = timer.boardId || legacyBoard(timer);
    if (boardId && timer.noteId) {
      updatePin(boardId, timer.noteId, (pin) => {
        if (timer.requestId ? pin.targetRequestId !== timer.requestId : pin.targetRequestId || (pin.targetDue && pin.targetDue !== timer.due)) {
          return null;
        }
        return { ...pin, targetTaskId: taskId, targetSent: ok, targetError: error };
      });
    }
    doc.tasks[index] = { ...doc.tasks[index], sent: true, sentAt, ok, taskId, error };
    writeTimers({ ...doc, tasks: doc.tasks.filter((item) => !item?.sent || sentAt - (item.sentAt || 0) < FINISHED_TIMER_TTL) });
  }

  let firing = false;
  let disposed = false;
  async function fireDue() {
    if (firing || disposed) return;
    firing = true;
    try {
      const now = Date.now();
      const due = readTimers().tasks.filter((timer) => timer?.due && timer.due <= now && !timer.sent
        && (!timer.workspace || timer.workspace === api.workspace));
      for (const timer of due) {
        if (disposed || !readTimers().tasks.some((current) => sameTimer(current, timer) && !current.sent)) continue;
        const info = {};
        try {
          if (timer.requestId) {
            if (pinOf(timer.boardId, timer.noteId)?.targetRequestId !== timer.requestId) {
              removeTimer(timer);
              continue;
            }
            info.taskId = submit(timer.boardId, timer.target, timer.sendText, timer.requestId).id;
          } else {
            const text = String(timer.sendText || timer.text || '');
            if (!timer.panelId || !text) throw new Error('旧定时便签缺少目标或正文');
            const boardId = timer.boardId || legacyBoard(timer);
            const board = boardId && api.panels().find((panel) => panel.id === boardId);
            if (board && timer.noteId && boardId !== timer.panelId) {
              const pin = pinOf(boardId, timer.noteId);
              const requestId = ['legacy', timer.id, timer.createdAt || timer.due].join(':');
              const key = REQUEST_PREFIX + timer.noteId + ':' + requestId;
              if (!pin || (pin.targetRequestId && pin.targetRequestId !== key) || (pin.targetDue && pin.targetDue !== timer.due)) {
                removeTimer(timer);
                continue;
              }
              const target = { id: timer.empId || timer.panelId, name: timer.empName || timer.panelId, ...pin.targetEmp, panelId: timer.panelId };
              info.taskId = assign({ boardId, noteId: timer.noteId, requestId, target, text }).taskId;
            } else {
              const result = await api.send(timer.panelId, text, undefined, { silent: true });
              if (result?.ok === false) throw new Error(result.error || '旧定时便签发送失败');
            }
          }
        } catch (error) {
          info.error = String(error?.message || error);
          api.log('倒计时便签发送失败：' + info.error);
        }
        if (!disposed) settle(timer, info);
      }
    } catch (error) {
      api.log('倒计时便签账读取或写入失败：' + (error?.message || error));
    } finally {
      firing = false;
    }
  }

  function edit({ boardId, noteId, pin, text, delayMin, remove }) {
    if (!boardId || !noteId || !api.panels().some((panel) => panel.id === boardId && ['notes', 'sticker'].includes(panel.kind))) {
      throw new Error('没有找到要修改的便签白板');
    }
    if (pin) {
      const list = readPins(boardId);
      if (!list.some((item) => item?.id === noteId)) {
        const { at, rotation, color, pinColor } = pin;
        list.push({ id: noteId, text: String(pin.text || ''), at, rotation, color, pinColor, delayMin: 0 });
        writeJson(memoFileOf(boardId), list.slice(-pinLimit));
      }
    } else if (remove) {
      writeJson(memoFileOf(boardId), readPins(boardId).filter((item) => item?.id !== noteId));
    } else {
      updatePin(boardId, noteId, (current) => (current.done ? null : {
        ...current, ...(typeof text === 'string' ? { text } : { delayMin }),
      }));
    }
  }

  return { assign, cancel, receipt, edit, fireDue, appendTimer, dispose: () => { disposed = true; } };
}

module.exports = { createNoteDispatch };
