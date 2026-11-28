const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {installPluginGlobals, pluginApiStub} = require('../../scripts/plugin-test-shim');

test('无令牌的直接员工任务只接收本轮交付，重复调用复用同一清单', async t => {
  installPluginGlobals();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),'ensoul-direct-'));
  const plugin = require('./index');
  t.after(() => { plugin.dispose(); fs.rmSync(workspace,{recursive:true,force:true}); });
  let writes = 0;
  const task = {id:'job',panelId:'employee',runId:'current',status:'running'};
  const api = pluginApiStub({workspace,dataRoot:path.join(workspace,'runtime'),tasks:{
    get:id => id === task.id ? task : undefined,
    delivered(id,pid,files) {
      assert.equal(id, task.id);
      assert.equal(pid, task.panelId);
      for (const f of files) assert.ok(fs.statSync(path.resolve(workspace,f)).isFile());
      task.delivery = {files}; writes++;
    },
  }});
  plugin.setup(api);
  const deliver = api.tools.get('deliver_result');
  const ctx = {taskId:'job',panelId:'employee',runId:'current'};
  const args = {files:['preview.png']};
  fs.writeFileSync(path.join(workspace,'preview.png'), 'fixture');
  await deliver(args,{...ctx,runId:'old'});
  await deliver(args,{...ctx,panelId:'wrong'});
  await deliver({...args,token:'tk-other'},ctx);
  assert.equal(writes,0);
  assert.match(await deliver(args,ctx), /已提交/);
  assert.match(await deliver(args,ctx), /已提交/);
  assert.deepEqual(task.delivery.files,['preview.png']);
  assert.equal(writes,1);
  const logical = '.ensoul/comfyui/out/generated.png';
  const actual = api.dataPath(logical);
  fs.mkdirSync(path.dirname(actual),{recursive:true});
  fs.writeFileSync(actual,'generated');
  assert.match(await deliver({files:[logical]},ctx), /已提交/);
  assert.equal(path.resolve(workspace,task.delivery.files[0]),actual);
  assert.equal(writes,2);
});
