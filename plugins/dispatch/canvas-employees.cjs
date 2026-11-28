const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function installCanvasEmployees(api, roster, wake) {
  const file = api.dataPath('.ensoul/state/canvas.employees.json');
  function load() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  }
  function save(registry) {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    const temp = file + '.' + randomUUID();
    try { fs.writeFileSync(temp, JSON.stringify(registry), {flag:'wx'}); fs.renameSync(temp,file); }
    finally { fs.rmSync(temp,{force:true}); }
  }
  function board(id) {
    if (!api.panels().some(p => p.id === id && p.kind === 'canvas')) throw Error('请在无限画布的面板对话中注册员工');
  }
  function kindOf(value) {
    const kind = value ?? 'image';
    if (!['image','audio','video'].includes(kind)) throw Error('请选择图片、音频或视频');
    return kind;
  }
  function members(registry, id) {
    const cards = new Map(roster().map(c => [c.id,c]));
    return (registry[id] || []).flatMap(r => cards.has(r.id) ? [{id:r.id, name:cards.get(r.id).name, mediaKind:kindOf(r.mediaKind)}] : []);
  }
  api.addTool({
    name:'canvas_employee', kits:['canvas'], scope:['canvas'], level:'write',
    description:'按用户要求将已有员工注册为当前画布的图片、音频或视频模型，或移除登记。模型列表显示员工姓名。每次登记一种用途，生图用 image，音频用 audio，视频用 video。',
    parameters:{type:'object',properties:{action:{type:'string',enum:['register','remove','list']},
      mediaKind:{type:'string',enum:['image','audio','video'],description:'注册或移除的用途，默认图片'},
      employee:{type:'string',description:'已有员工的确切姓名或 ID'}},required:['action']},
  }, (args,ctx) => {
    const id = ctx?.panelId;
    board(id);
    if (ctx.taskId) throw Error('请在画布面板对话中直接管理注册');
    const registry = load();
    const rows = registry[id] || [];
    if (args.action === 'list') return JSON.stringify(members(registry,id));
    const key = String(args.employee || '').trim();
    const kind = kindOf(args.mediaKind);
    const sameKind = row => kindOf(row.mediaKind) === kind;
    const people = args.action === 'register' ? roster() : rows.filter(sameKind);
    const matches = people.some(c=>c.id===key) ? people.filter(c=>c.id===key) : people.filter(c=>c.name===key);
    if (!key || matches.length !== 1) throw Error(matches.length ? '有同名员工，请指定员工 ID' : '没有找到这位员工');
    const card = matches[0];
    if (args.action === 'register') {
      if (!rows.some(r=>r.id===card.id && sameKind(r))) { registry[id]=[...rows,{id:card.id,name:card.name,mediaKind:kind,registrationId:randomUUID()}]; save(registry); }
      return '已注册到当前画布：' + card.name;
    }
    if (args.action !== 'remove') throw Error('未知员工操作');
    registry[id]=rows.filter(r=>r.id!==card.id || !sameKind(r)); save(registry);
    return '已从当前画布移除：' + card.name;
  });
  api.addSettingsSection({
    id:'canvas-employees', label:'画布员工', hidden:true,
    view() {
      const registry = load();
      return {rows:Object.keys(registry).map(id=>({id,title:id,value:JSON.stringify(members(registry,id))}))};
    },
    onAction(action, raw) {
      if (action !== 'open') throw Error('请在画布对话中管理登记');
      const {boardId, employeeId, mediaKind} = JSON.parse(raw);
      board(boardId);
      const registry = load();
      const member = registry[boardId]?.find(r=>r.id===employeeId && kindOf(r.mediaKind)===kindOf(mediaKind));
      const cards = roster();
      const card = member && cards.find(c=>c.id===employeeId);
      if (!card) throw Error('此员工尚未注册到当前画布');
      if (!card.model) throw Error('请先给这位员工配置推理模型');
      const other = cards.some(c=>c.id!==card.id && c.name===card.name);
      if (other) throw Error('员工存在重名，无法确定工作面');
      const live = member.panelId && card.panel === member.panelId && api.panels().find(p =>
        p.id === member.panelId && p.title === card.name && p.noWorkspacePrompt && p.lockedModel);
      const opened = live || wake(card);
      const panel = live || (opened && api.panels().find(p => p.id === opened.id));
      if (!panel || !panel.noWorkspacePrompt || !panel.lockedModel) throw Error('无法打开员工工作面');
      const rows = registry[boardId];
      const first = rows.find(row => kindOf(row.mediaKind) === kindOf(mediaKind));
      if (first !== member || member.name !== card.name || member.panelId !== panel.id) {
        Object.assign(member,{name:card.name,panelId:panel.id});
        if (first !== member) {
          rows.splice(rows.indexOf(member),1);
          rows.splice(rows.indexOf(first),0,member);
        }
        save(registry);
      }
      return JSON.stringify(member);
    },
  });
}
module.exports = {installCanvasEmployees};
