'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const filename = path.join(__dirname, '../plugins/comfyui/index.js');
const source = fs.readFileSync(filename, 'utf8');
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const pixelData = Buffer.alloc(256 * 1024, 1);

function chunk(type, data = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, data, Buffer.alloc(4)]);
}

function workflow(steps) {
  return {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: '历史提示词' } },
    '2': { class_type: 'KSampler', inputs: { positive: ['1', 0], steps, cfg: 2 } },
  };
}

function fixture(t) {
  const temp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'ensoul-comfy-scan-'));
  t.after(() => {
    assert.equal(path.dirname(root), temp);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dataPath = rel => path.join(root, 'runtime', rel);
  const imageDir = path.join(root, 'comfyui/out');
  const workflows = dataPath('.ensoul/comfyui/workflows');
  const archive = dataPath('.ensoul/state/comfyui-image-meta.json');
  const imageIndex = dataPath('.ensoul/state/comfyui-image-index.json');
  const timers = new Set();
  const descriptors = new Map();
  const metrics = { wholeImages: 0, imagesOpened: 0, imageBytes: 0, workflowReads: 0, archiveWrites: 0 };
  const put = (target, value) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  };
  const isImage = file => /\.png$/i.test(String(file));
  const openedFiles = [];
  const statedFiles = [];
  const pluginFs = {
    ...fs,
    statSync(file, ...args) {
      if (isImage(file)) statedFiles.push(file);
      return fs.statSync(file, ...args);
    },
    openSync(file, ...args) {
      const fd = fs.openSync(file, ...args);
      if (isImage(file)) {
        metrics.imagesOpened += 1;
        openedFiles.push(file);
        descriptors.set(fd, file);
      }
      return fd;
    },
    closeSync(fd) {
      descriptors.delete(fd);
      return fs.closeSync(fd);
    },
    readSync(fd, ...args) {
      const count = fs.readSync(fd, ...args);
      if (descriptors.has(fd)) metrics.imageBytes += count;
      return count;
    },
    readFileSync(file, ...args) {
      const value = fs.readFileSync(file, ...args);
      if (isImage(file)) {
        metrics.wholeImages += 1;
        metrics.imageBytes += value.length;
      }
      if (path.dirname(String(file)) === workflows) metrics.workflowReads += 1;
      return value;
    },
    writeFileSync(file, ...args) {
      if (file === archive) metrics.archiveWrites += 1;
      return fs.writeFileSync(file, ...args);
    },
  };
  const noop = () => {};
  const notAllowed = () => { throw new Error('fixture prohibits external execution and network calls'); };
  const modules = new Map([
    ['fs', pluginFs], ['path', path], ['crypto', require('node:crypto')],
    ['net', { isIP: require('node:net').isIP, connect: notAllowed }],
    ['child_process', { spawn: notAllowed, spawnSync: notAllowed }],
  ]);
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, Buffer, URL, AbortController,
    process: { platform: process.platform, env: {}, cwd: () => root },
    require(name) {
      assert.ok(modules.has(name), `unexpected module ${name}`);
      return modules.get(name);
    },
    setTimeout(callback, delay) {
      const timer = { callback, delay, unref: noop };
      timers.add(timer);
      return timer;
    },
    clearTimeout: timer => timers.delete(timer),
    setInterval: () => ({ unref: noop }),
    clearInterval: noop,
    fetch: notAllowed,
    t: value => value,
  }, { filename });

  function fire(delay) {
    const timer = [...timers].find(item => item.delay === delay);
    if (!timer) return false;
    timers.delete(timer);
    timer.callback();
    return true;
  }

  const putWorkflow = (name, steps) => put(path.join(workflows, name + '.json'), JSON.stringify(workflow(steps)));
  const putImage = (name, steps, dir = imageDir) => {
    const prompt = Buffer.from('prompt\0' + JSON.stringify(workflow(steps)));
    const png = Buffer.concat([signature, chunk('IDAT', pixelData), chunk('tEXt', prompt), chunk('IEND')]);
    const file = path.join(dir, name);
    put(file, png);
    return file;
  };
  function mount(workspace = root, output = 'comfyui/out') {
    module.exports.setup({
      workspace, dataPath,
      param: name => name === 'out' ? output : undefined,
      addTool: noop, addPrompt: noop, addStatusItem: noop, addSettingsSection: noop, addCommand: noop, log: noop,
    });
  }
  t.after(() => module.exports.dispose());
  const scan = () => {
    assert.equal(fire(1500), true);
    while (fire(0)) { /* 耗尽合成目录的回填批次 */ }
  };
  return {
    archive, imageIndex, metrics, descriptors, fire, root, openedFiles, statedFiles, mount, scan, putWorkflow, putImage,
    dispose: () => module.exports.dispose(),
    seed(count) {
      for (const [name, steps] of [['unique', 10], ['different', 11], ['ambiguous-a', 12], ['ambiguous-b', 12]]) putWorkflow(name, steps);
      for (let i = 1; i <= count; i++) {
        const steps = i === 2 ? 12 : i === 3 ? 13 : 10;
        putImage(`scan_${String(i).padStart(5, '0')}_.png`, steps);
      }
      put(path.join(imageDir, 'broken_99999_.png'), Buffer.concat([signature, Buffer.from([0x7f, 0xff, 0xff, 0xff]), Buffer.from('tEXt')]));
      mount();
    },
  };
}

test('图库回填分批读取 PNG 元数据，每份工作流只读一次', t => {
  const f = fixture(t);
  const images = 30;
  f.seed(images);
  assert.equal(f.fire(1500), true);
  const started = f.metrics.imagesOpened + f.metrics.wholeImages;
  let continuations = 0;
  let previous = started + f.metrics.workflowReads;
  let largestBatch = previous;
  while (f.fire(0)) {
    continuations += 1;
    const count = f.metrics.imagesOpened + f.metrics.workflowReads;
    largestBatch = Math.max(largestBatch, count - previous);
    previous = count;
    assert.ok(continuations < images);
  }
  t.diagnostic(`${f.metrics.imageBytes} PNG bytes, ${f.metrics.workflowReads} workflow reads, ${continuations + 1} batches`);
  assert.ok(started < images && continuations > 0, `before first yield: ${started}, continuations: ${continuations}`);
  assert.ok(largestBatch <= 8, `file reads in one batch: ${largestBatch}`);
  assert.equal(f.metrics.wholeImages, 0);
  assert.equal(f.metrics.workflowReads, 4);
  assert.ok(f.metrics.imageBytes < images * 1024, `image metadata bytes read: ${f.metrics.imageBytes}`);
  assert.equal(f.metrics.archiveWrites, 1);
  assert.equal(f.descriptors.size, 0);

  const archive = JSON.parse(fs.readFileSync(f.archive, 'utf8'));
  const index = JSON.parse(fs.readFileSync(f.imageIndex, 'utf8'));
  assert.equal(Object.keys(archive).length, images);
  assert.equal(archive['scan_00001_.png'].workflow, 'unique');
  assert.equal(archive['scan_00002_.png'].workflow, '');
  assert.equal(archive['scan_00003_.png'].workflow, '');
  assert.equal(archive['scan_00004_.png'].prompt, '历史提示词');
  assert.deepEqual(index['scan_00001_.png'].params, { steps: 10, cfg: 2 });
});

test('补认旧图工作流时保留出图记录，重复启动不会重写相同档案', t => {
  const f = fixture(t);
  const name = 'scan_00002_.png';
  const saved = { workflow: '', prompt: '生成时保存的提示词', sourceImage: 'refs/base.png',
    seed: 123, label: '旧版备注', params: { extra: '已有参数' }, at: 111 };
  fs.mkdirSync(path.dirname(f.archive), { recursive: true });
  fs.writeFileSync(f.archive, JSON.stringify({ [name]: saved }));
  f.seed(3);
  f.scan();
  const updated = JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name];
  assert.equal(updated.sourceImage, saved.sourceImage);
  assert.equal(updated.seed, saved.seed);
  assert.equal(updated.label, saved.label);
  assert.equal(updated.prompt, saved.prompt);
  assert.deepEqual(updated.params, { steps: 12, cfg: 2, extra: '已有参数' });
  assert.equal(JSON.parse(fs.readFileSync(f.imageIndex, 'utf8'))[name].sourceImage, saved.sourceImage);
  const writes = f.metrics.archiveWrites;
  f.openedFiles.length = 0;
  f.dispose();
  f.mount();
  f.scan();
  assert.equal(f.metrics.archiveWrites, writes);
  const reopened = f.openedFiles.map(file => path.basename(file)).filter(file => file !== 'broken_99999_.png');
  t.diagnostic('已解析 PNG 重启后再次打开：' + JSON.stringify(reopened));
  assert.deepEqual(reopened, []);
});

test('插件卸载会取消后续图库回填批次', t => {
  const f = fixture(t);
  f.seed(30);
  assert.equal(f.fire(1500), true);
  const opened = f.metrics.imagesOpened;
  f.dispose();
  assert.equal(f.fire(0), false);
  assert.equal(f.metrics.imagesOpened, opened);
  assert.equal(f.descriptors.size, 0);
  assert.equal(f.metrics.archiveWrites, 0);
});


test('补进命名工作流可用已存 PNG 指纹重新匹配，并保留人工参数', t => {
  const f = fixture(t);
  const name = 'scan_00003_.png';
  fs.mkdirSync(path.dirname(f.archive), { recursive: true });
  fs.writeFileSync(f.archive, JSON.stringify({ [name]: { workflow: '', prompt: '手写', params: { steps: 99 }, manual: '留档' } }));
  f.seed(3);
  f.scan();
  f.putWorkflow('later', 13);
  f.openedFiles.length = 0;
  f.mount();
  f.scan();
  const updated = JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name];
  assert.equal(updated.workflow, 'later');
  assert.equal(updated.params.steps, 99);
  assert.equal(updated.prompt, '手写');
  assert.equal(updated.manual, '留档');
  assert.ok(!f.openedFiles.some(file => path.basename(file) === name));
});

test('PNG 被替换后重读指纹，已知普通工作流的条目无需 stat', t => {
  const f = fixture(t);
  const ordinary = 'scan_00001_.png';
  const name = 'scan_00003_.png';
  fs.mkdirSync(path.dirname(f.archive), { recursive: true });
  const regular = { workflow: 'unique', prompt: '已知', file: path.join(f.root, 'comfyui/out', ordinary) };
  fs.writeFileSync(f.archive, JSON.stringify({ [ordinary]: regular }));
  f.seed(3);
  f.scan();
  f.openedFiles.length = 0;
  f.statedFiles.length = 0;
  f.putImage(name, 11);
  f.mount();
  f.scan();
  const archive = JSON.parse(fs.readFileSync(f.archive, 'utf8'));
  assert.equal(archive[name].workflow, 'different');
  assert.deepEqual(archive[ordinary], regular);
  assert.ok(f.openedFiles.some(file => path.basename(file) === name));
  assert.ok(!f.openedFiles.some(file => path.basename(file) === ordinary));
  assert.ok(!f.statedFiles.some(file => path.basename(file) === ordinary));
});

test('已补匹配且版本没变的图库重启时无需重读工作流目录', t => {
  const f = fixture(t);
  f.seed(0);
  fs.unlinkSync(path.join(f.root, 'comfyui/out/broken_99999_.png'));
  const name = 'scan_00003_.png';
  f.putImage(name, 13);
  f.scan();
  f.putWorkflow('later', 13);
  f.mount();
  f.scan();
  const saved = JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name];
  assert.equal(saved.workflow, 'later');
  const reads = f.metrics.workflowReads;
  f.openedFiles.length = 0;
  f.mount();
  f.scan();
  assert.deepEqual(f.openedFiles, []);
  assert.equal(f.metrics.workflowReads - reads, 0);
  assert.deepEqual(Object.keys(saved.pngMatch).sort(), ['params', 'signature', 'version']);
});

test('只有损坏 PNG 的输出目录不触发工作流索引', t => {
  const f = fixture(t);
  f.seed(0);
  f.scan();
  assert.equal(f.metrics.imagesOpened, 1);
  assert.equal(f.metrics.workflowReads, 0);
});

test('建立工作流索引让出事件循环后会核对 PNG 版本', t => {
  const f = fixture(t);
  f.seed(0);
  const name = 'scan_00003_.png';
  f.putImage(name, 13);
  for (let n = 0; n < 12; n++) f.putWorkflow('extra-' + n, 30 + n);
  assert.equal(f.fire(1500), true);
  assert.ok(f.openedFiles.some(file => path.basename(file) === name));
  f.putImage(name, 11);
  while (f.fire(0)) { /* 耗尽索引后续批次 */ }
  assert.equal(fs.existsSync(f.archive), false);
  f.mount();
  f.scan();
  assert.equal(JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name].workflow, 'different');
});

test('旧元组指纹允许重新读图并改存命名字段', t => {
  const f = fixture(t);
  const name = 'scan_00001_.png';
  f.seed(1);
  fs.mkdirSync(path.dirname(f.archive), { recursive: true });
  fs.writeFileSync(f.archive, JSON.stringify({ [name]: {
    workflow: '', prompt: '保留的提示词', pngMatch: ['旧版文件指纹', '旧结构签名', { steps: 10 }],
  } }));
  f.scan();
  const record = JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name];
  assert.ok(f.openedFiles.some(file => path.basename(file) === name));
  assert.equal(record.workflow, 'unique');
  assert.equal(record.prompt, '保留的提示词');
  assert.deepEqual(Object.keys(record.pngMatch).sort(), ['file', 'params', 'signature', 'version']);
});

test('同名不同输出目录或工作区不覆盖已解析的历史档案', t => {
  const f = fixture(t);
  const name = 'scan_00003_.png';
  f.seed(3);
  f.scan();
  const recorded = JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name];
  assert.ok(path.isAbsolute(recorded.file));
  const alt = path.join(f.root, 'other');
  const workspace = path.join(f.root, 'another-workspace');
  const alternateFile = f.putImage(name, 11, alt);
  const crossWorkspaceFile = f.putImage(name, 10, path.join(workspace, 'comfyui/out'));
  f.openedFiles.length = 0;
  f.mount(f.root, 'other');
  f.scan();
  f.mount(workspace);
  f.scan();
  assert.deepEqual(JSON.parse(fs.readFileSync(f.archive, 'utf8'))[name], recorded);
  assert.ok(!f.openedFiles.includes(alternateFile));
  assert.ok(!f.openedFiles.includes(crossWorkspaceFile));
});
