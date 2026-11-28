const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {installPluginGlobals,pluginApiStub}=require('../../scripts/plugin-test-shim');
installPluginGlobals();
const plugin=require('./index');

test('新手入口建卡并按主部门组合业务规则，热会话采用最新保存版本', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ensoul-staff-rules-'));
  const panels=[];
  const api=pluginApiStub({workspace:dir,panels:()=>panels,
    patchPanel(id,v){const p=panels.find(p=>p.id===id); if(p) Object.assign(p,v);},
    models:()=>[]});
  const file=n=>api.dataPath('.ensoul/state/'+n+'.json');
  const put=(n,value)=>{const p=file(n);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(value));};
  const read=n=>JSON.parse(fs.readFileSync(file(n),'utf8'));
  put('dispatch',{companies:[{id:'c',name:'工作室'}],depts:[]});
  put('companies/c',{base:'公司交付规则',intro:'公司简介'});
  plugin.setup(api);
  t.after(()=>{plugin.dispose();fs.rmSync(dir,{recursive:true,force:true});});
  const settings=api.sections.find(s=>s.id==='employees');
  assert.ok(settings.view().rows.some(r=>r.actions?.some(a=>a.id==='newEmployee')));
  let seq=100;
  async function command(args){
    const id=++seq;
    put('dispatch.cmd',{cmds:[{...args,panelId:'board',seq:id}]});
    for(let n=0;n<110;n++){
      const b=read('dispatch.board');
      if(b.feed.some(f=>f.seq===id)) return b;
      await new Promise(r=>setTimeout(r,40));
    }
    assert.fail('未收到命令回执');
  }
  const made=await command({cmd:'addAgent',dept:'',company:'c',createDefaultDept:true,openPanel:false,
    name:'design-agent',model:'local::text',prompt:'员工交付规则',kits:['art']});
  const dept=made.depts.find(d=>d.members.some(c=>c.name==='design-agent'));
  assert.ok(dept);assert.equal(made.feed.at(-1).ok,true);assert.equal(api.created.length,0);
  const person=dept.members.find(c=>c.name==='design-agent');
  assert.deepEqual(read('agents/'+person.id).kits,['art']);
  await command({cmd:'saveDept',company:'c',name:dept.name,prompt:'部门交付规则',intro:''});
  const before=read('dispatch.board').depts.find(d=>d.name===dept.name).members[0].composed;
  for (const text of ['【公司规则】','公司交付规则','【部门规则】','部门交付规则','【员工规则】','员工交付规则']) assert.ok(before.includes(text),text);
  const panel={id:'worker',title:'design-agent',kind:'chat',lockedModel:true,noWorkspacePrompt:true,spec:{systemPrompt:before},
    chat:[{id:'u',role:'user',content:'上次任务'}],promptState:{activeBase:before,pendingDeltas:[]}};
  panels.push(panel);
  put('agents/'+person.id,{...read('agents/'+person.id),panel:panel.id});
  const edit=prompt=>command({cmd:'saveCard',id:person.id,name:'design-agent',model:'local::text',prompt,kits:['art']});
  await edit('新的员工规则');
  assert.equal(panel.spec.systemPrompt,before);
  const latest=()=>panel.promptState.pendingDeltas.at(-1)?.text || panel.spec.systemPrompt;
  assert.match(latest(),/新的员工规则/);
  const count=panel.promptState.pendingDeltas.length;
  await edit('新的员工规则');
  assert.equal(panel.promptState.pendingDeltas.length,count);
  await edit('员工交付规则');
  assert.equal(latest(),before);
  put('dispatch',{companies:[],depts:[]});
  const first=await command({cmd:'addAgent',createDefaultDept:true,openPanel:false,name:'制图员',intro:'把参考图缩成缩略图'});
  assert.equal(first.feed.at(-1).ok,true);
  const simple=first.depts.flatMap(d=>d.members).find(c=>c.name==='制图员');
  assert.equal(simple.prompt,'');
  assert.ok(simple.composed.includes('把参考图缩成缩略图'));
  assert.doesNotMatch(simple.composed,/先看公司层/);
  assert.ok(simple.kits.includes('art'));
});
