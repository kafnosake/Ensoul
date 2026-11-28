#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '..');
const widgetDock = path.join(root, 'plugins', 'widget-dock');
const widgetTests = fs.readdirSync(widgetDock, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.cjs'))
  .map((entry) => entry.name)
  .sort();
if (!widgetTests.length) throw new Error('widget-dock 缺少离线测试');

const tempRoot = path.resolve(os.tmpdir());
const scratch = fs.mkdtempSync(path.join(tempRoot, 'ensoul-plugin-suites-'));
const env = { ...process.env, ENSOUL_WORKSPACE: scratch, ENSOUL_SOURCE_ROOT: scratch };
const suites = [
  ['recall', ['--test', 'plugins/recall/configured-source.test.cjs']],
  ['video-frames', ['--test', 'plugins/video-frames/probe.test.cjs']],
  ['widget-dock', ['--test', ...widgetTests.map((file) => path.join(widgetDock, file))]],
];

function testCounts(output) {
  const counts = { tests: 0, pass: 0, fail: 0 };
  for (const [, key, value] of output.matchAll(/^# (tests|pass|fail) (\d+)\r?$/gm)) counts[key] += Number(value);
  return counts;
}

const totals = { tests: 0, pass: 0, fail: 0 };
try {
  console.log(`widget-dock 离线测试文件 共 ${widgetTests.length} 个 (${widgetTests.join(', ')})`);
  for (const [label, args] of suites) {
    const start = performance.now();
    const result = spawnSync(process.execPath, args, {
      cwd: root, env, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
    const counts = testCounts(result.stdout || '');
    for (const key of Object.keys(totals)) totals[key] += counts[key];

    const ok = !result.error && result.status === 0 && counts.tests > 0 && counts.pass === counts.tests && !counts.fail;
    const duration = Math.round(performance.now() - start);
    console.log(`${ok ? '✓' : '✗'} ${label}  ${counts.pass}/${counts.tests} 项  ${duration}ms`);
    if (!ok) {
      process.exitCode = 1;
      if (result.error) console.error(result.error.message);
      if (result.signal) console.error(`子进程信号 ${result.signal}`);
      if (result.stdout) process.stderr.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
  }
} finally {
  if (path.dirname(scratch) === tempRoot && path.basename(scratch).startsWith('ensoul-plugin-suites-')) {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
console.log(`# tests ${totals.tests}\n# pass ${totals.pass}\n# fail ${totals.fail}`);
