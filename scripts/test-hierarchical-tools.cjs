const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveKits, renderKitCatalog } = require('../dist/main/tool-kits');

const definitions = [
  { key: 'art', label: '美术出图', tools: ['render_old'] },
  { key: 'studio', label: '工作室', type: '创作', tools: ['clip_*'] },
  { key: 'all', label: '全部', tools: ['*'] },
];
const wheels = { key: 'wheels', label: '脚本复用（轮子库）', type: '知识与复用' };
const registry = [
  { name: 'render_old', plugin: 'brush', kits: ['art'] },
  { name: 'render_new', plugin: 'brush' },
  { name: 'render_foreign', plugin: 'foreign' },
  { name: 'clip_trim', plugin: 'studio-plugin' },
  { name: 'wheel_read', plugin: 'wheels', defaultKit: wheels, description: '查找复用脚本' },
  { name: 'wheel_add', plugin: 'wheels', defaultKit: wheels },
  { name: 'secret_internal', plugin: 'brush', hidden: true },
];
const visible = registry.filter(s => !s.hidden && s.name !== 'wheel_add');
test('同插件同族自动入组，保留自定义匹配，跨插件同名不继承', () => {
  const kits = resolveKits(registry, definitions);
  assert.deepEqual(kits.find(k => k.key === 'art').tools, ['render_new','render_old']);
  assert.ok(kits.find(k => k.key === 'studio').tools.includes('clip_trim'));
  assert.ok(kits.find(k => k.key === 'wheels').tools.includes('wheel_add'));
  assert.ok(kits.every(k => !k.tools.includes('secret_internal')));
  const reloaded = resolveKits(registry.filter(t => t.name !== 'render_new'), definitions);
  assert.ok(!reloaded.find(k => k.key === 'art').tools.includes('render_new'));
});
test('首页仅列类型与可用套件；下钻、兼容检索均限当前面板', () => {
  const kits = resolveKits(registry, definitions);
  const home = renderKitCatalog(kits, visible, {});
  assert.match(home, /脚本复用/);
  assert.doesNotMatch(home, /wheel_(read|add)|secret_internal/);
  const group = renderKitCatalog(kits, visible, {kit:'wheels'});
  assert.match(group, /wheel_read/);
  assert.doesNotMatch(group, /wheel_add|render_new/);
  assert.match(renderKitCatalog(kits, visible, {group:'脚本复用'}), /wheel_read/);
  assert.doesNotMatch(renderKitCatalog(kits, visible, {keyword:'wheel'}), /wheel_add/);
  assert.doesNotMatch(renderKitCatalog(kits, visible, {type:'创作'}), /wheel_read|wheels/);
});

test('大套件可续读，模糊名称有多个候选时先列套件', () => {
  const specs = Array.from({length:40}, (_, i) => ({ name: 'clip_' + String(i).padStart(2,'0'), kits:['frames'] }));
  specs.push({name:'voice_read', kits:['voice']});
  const kits = resolveKits(specs, [
    {key:'frames', label:'素材抽帧', tools:[]}, {key:'voice', label:'素材朗读', tools:[]},
  ]);
  assert.doesNotMatch(renderKitCatalog(kits,specs,{kit:'素材'}), /clip_00|voice_read/);
  const first = renderKitCatalog(kits,specs,{kit:'frames'});
  assert.match(first,/offset=32/);
  assert.doesNotMatch(first,/clip_32/);
  assert.match(renderKitCatalog(kits,specs,{kit:'frames',offset:32}),/clip_39/);
});

test('调度看板和原有员工使用同一套登记结果；重载时保留范围与权限', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { installPluginGlobals, pluginApiStub } = require('./plugin-test-shim');
  installPluginGlobals();
  const agent = require('../dist/main/agent');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ensoul-live-kit-'));
  const dispatch = require('../plugins/dispatch');
  t.after(() => {
    dispatch.dispose();
    agent.setExtensions({tools:[], kitDefinitions:()=>[]});
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const tool = (name, extra={}) => ({ plugin:'sample', spec:{name, description:name, parameters:{}, level:'read', ...extra}, handler:()=>'ok' });
  let registry = [tool('render_old',{kits:['art']})];
  let definitions;
  const api = pluginApiStub({workspace:dir, provideToolKits: read => { definitions = read; },
    resolveToolKits: rules => agent.installedToolKits(registry,rules)});
  dispatch.setup(api);
  const board = JSON.parse(fs.readFileSync(api.dataPath('.ensoul/state/dispatch.board.json'),'utf8'));
  assert.ok(board.kits.find(k=>k.key==='art').tools.includes('render_old'));
  const panel = {kind:'chat', noWorkspacePrompt:true, noDelegate:true, tools:['art']};
  const panelNames = () => agent.toolsForPanel(panel).map(t=>t.function.name);
  agent.setExtensions({tools:registry,kitDefinitions:definitions});
  assert.ok(panelNames().includes('render_old'));
  registry = [...registry, tool('render_new'), tool('render_secret',{hidden:true}),
    tool('render_elsewhere',{scope:['other']}), tool('render_privileged',{level:'full'}),
    tool('subagent_run',{kits:['art']}), { ...tool('render_other'), plugin:'other' }];
  agent.setExtensions({tools:registry});
  assert.deepEqual(panelNames().filter(n=>n.startsWith('render_') || n==='subagent_run').sort(), ['render_new','render_old']);
  const drill = agent.panelToolCatalog(agent.toolsForPanel(panel), {kit:'art'});
  assert.match(drill,/render_new/);
  assert.doesNotMatch(drill,/render_secret|render_elsewhere|render_privileged|render_other|subagent_run/);
  const {renderToolFind} = require('../dist/main/ptc');
  const unrestricted = agent.toolsForPanel({kind:'chat'});
  assert.match(renderToolFind(unrestricted,'art'),/render_new/);
  assert.doesNotMatch(renderToolFind(unrestricted,'art'),/render_secret/);
  assert.match(renderToolFind(unrestricted,'unknown-sample'),/tool_catalog/);
  const boardKits = agent.installedToolKits(registry,definitions());
  assert.ok(boardKits.find(k=>k.key==='art').tools.includes('render_new'));
  agent.setExtensions({tools:registry.filter(t=>t.spec.name!=='render_new')});
  assert.ok(!panelNames().includes('render_new'));
});

test('目录与参数查找可组合关键词，优先工具名，保留套件边界', () => {
  const tools = [
    {name:'audit_notes',description:'记录 wheel 的 read 操作', kits:['notes']},
    {name:'wheel_write',description:'保存脚本', kits:['library']},
    {name:'wheel_read',description:'读取已经登记的脚本', kits:['library']},
    {name:'measure_alpha',description:'沿指定的行测量透明图层的遮罩边缘', kits:['art']},
    {name:'secret_alpha',description:'沿行测量透明遮罩', kits:['ops']},
  ];
  const visible = tools.filter(t => t.name !== 'secret_alpha');
  const kits = resolveKits(tools);
  const catalog = args => renderKitCatalog(kits,visible,args);
  assert.match(catalog({keyword:'wheel read'}).split('\n')[0], /^wheel_read\(/);
  assert.match(catalog({kit:'art',keyword:'透明 遮罩 行'}), /^measure_alpha\(/);
  assert.doesNotMatch(catalog({kit:'library',keyword:'wheel read'}), /audit_notes|wheel_write/);
  assert.doesNotMatch(catalog({keyword:'透明 遮罩 行'}), /secret_alpha/);
  assert.match(catalog({keyword:'透明 completely-unknown'}), /没有匹配/);
  const {renderToolFind} = require('../dist/main/ptc');
  const wire = visible.map(s => ({type:'function',function:s}));
  const near = renderToolFind(wire,'wheel read','native').split('\n');
  assert.match(near[1], /wheel_read/);
  assert.match(renderToolFind(wire,'透明 遮罩 行','ptc'), /- measure_alpha/);
});

test('用类型名进入套件选择时，目录返回该类型的可选套件', () => {
  const kits = resolveKits(registry,definitions);
  const menu = renderKitCatalog(kits,visible,{kit:'知识与复用'});
  assert.equal(menu,renderKitCatalog(kits,visible,{type:'知识与复用'}));
  assert.match(menu,/脚本复用/);
  assert.doesNotMatch(menu,/wheel_read|render_new/);
});

test('精确查参只传一份完整约束，原生与 PTC 各自保留正确的调用方式', () => {
  const {renderToolFind} = require('../dist/main/ptc');
  const schema = {type:'object',required:['axis','refs'],properties:{
    axis:{type:'string',enum:['row','column'],description:'选择测量方向'},
    refs:{type:'array',minItems:1,items:{type:'string'}},
  },additionalProperties:false};
  const wire = [{type:'function',function:{name:'measure',description:'测量',parameters:schema}}];
  for (const style of ['native','ptc']) {
    const reply = renderToolFind(wire,'measure',style,3);
    assert.equal(reply.split('选择测量方向').length-1,1);
    assert.deepEqual(JSON.parse(reply.match(/```json\n([\s\S]+?)\n```/)[1]),schema);
    assert.match(reply,/修订 3/);
    assert.ok(reply.includes(style === 'native' ? 'tool_call(' : 'await tools.measure('));
  }
});

test('套件工具行区分必填和可选，给出短枚举，长枚举留给完整参数表', () => {
  const tool = {name:'measure',description:'测量',kits:['art'],parameters:{type:'object', required:['axis'], properties:{
    axis:{type:'string', enum:['row','column']},
    tolerance:{type:'number'},
    profile:{type:'string', enum:Array.from({length:40}, (_,i)=>'profile-'+i)},
  }}};
  const result = renderKitCatalog(resolveKits([tool]),[tool],{kit:'art'});
  assert.match(result,/axis:"row"\|"column"/);
  assert.match(result,/tolerance\?/);
  assert.match(result,/profile\?/);
  assert.doesNotMatch(result,/profile-39/);
});
