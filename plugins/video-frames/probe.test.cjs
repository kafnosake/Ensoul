const test = require('node:test');
const assert = require('node:assert/strict');
const { installPluginGlobals } = require('../../scripts/plugin-test-shim');
const { reportOnly } = require('./pipeline');
installPluginGlobals();

test('two requested timestamps keep distinct visual attachments when extracted in the same second', async (ctx) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const ff = require('./ff');
  const { pluginApiStub } = require('../../scripts/plugin-test-shim');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ensoul-frames-'));
  ctx.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  ctx.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  fs.writeFileSync(path.join(workspace, 'clip.mkv'), 'fixture');
  ctx.mock.method(ff, 'haveBin', async () => true);
  ctx.mock.method(ff, 'probe', async () => ({ duration: 3 }));
  ctx.mock.method(ff, 'grabFrame', async (_src, seconds, out) => {
    fs.writeFileSync(out, String(seconds));
    return { ok: true };
  });
  const api = pluginApiStub({ workspace });
  require('./index').setup(api);
  const extract = api.tools.get('video_frame');
  const files = [];
  for (const at of [0, 1.25]) {
    const receipt = await extract({ path: 'clip.mkv', at }, {});
    files.push(receipt.match(/\[\[see: (.+?)\]\]/)[1]);
  }
  assert.notEqual(files[0], files[1]);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), ['0', '1.25']);
});

test('规格回执按媒体流明确给出有无音轨，包括动图编码封装在视频中的情况', () => {
  const api = {workspace:process.cwd()};
  const info = {width:96,height:54,fps:4,duration:1,frames:4,sizeBytes:4096};
  for (const animated of [true,false]) {
    const report = hasAudio => reportOnly(api,'sample.mkv',{...info,animated,hasAudio});
    assert.match(report(true), /(?:^|\n)有音轨/);
    assert.doesNotMatch(report(true), /没有音轨/);
    assert.match(report(false), /没有音轨/);
  }
});
