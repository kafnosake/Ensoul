const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {bootTestHost} = require('./headless-test-host.cjs');

test('员工任务的结果只交付最终答复，原会话保存查找过程', async t => {
  const {invoke,tasks,store,workspace} = await bootTestHost(t);
  fs.writeFileSync(path.join(workspace,'交付.txt'),'封面.png');
  invoke('providers:save',{key:'fixture',label:'fixture',api:'openai-completions',baseUrl:'https://fixture.invalid/v1',
    apiKey:'fixture',models:[{id:'local',name:'local',contextWindow:128000}]});
  const owner = invoke('panel:create',{kind:'chat',title:'发起人'});
  const worker = invoke('panel:create',{kind:'chat',title:'员工'});
  invoke('model:set',worker.id,{pick:'fixture::local'});
  invoke('panel:patch',worker.id,{noWorkspacePrompt:true,tools:['read_file']});
  const progress = '我先核对登记的文件名。';
  const answer = '封面.png';
  t.mock.method(globalThis,'fetch', async (_url,options)=>{
    const {messages} = JSON.parse(options.body);
    const hasReceipt = messages.some(m=>m.role==='tool' && m.content.includes(answer));
    const delta = hasReceipt ? {content:answer} : {content:progress,tool_calls:[{
      index:0,id:'read1',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'交付.txt'})},
    }]};
    const packet = {choices:[{delta,finish_reason:hasReceipt?'stop':'tool_calls'}]};
    return new Response('data: '+JSON.stringify(packet)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const created = tasks.submit({panelId:worker.id,requestId:'one-filename',text:'读交付.txt，只回文件名。'},{panelId:owner.id});
  assert.ok(created.ok);
  let row;
  for (let i=0; i<100; i++) {
    row = invoke('tasks:get',created.task.id,owner.id);
    if (row.status!=='queued' && row.status!=='running') break;
    await delay(30);
  }
  assert.equal(row.status,'completed',row.error);
  const message = store.panel(worker.id).chat.find(m=>m.role==='assistant' && m.responses?.length);
  assert.ok(message.responses.some(r=>r.phase==='progress' && r.content===progress));
  assert.equal(message.displayContent,answer);
  assert.equal(row.result,answer);
});
