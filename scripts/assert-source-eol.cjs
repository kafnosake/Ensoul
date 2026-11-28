const assert = require('node:assert/strict');

function assertUniformLineEndings(source, label) {
  const endings = new Set(source.match(/\r\n|\n|\r/g) ?? []);
  assert.ok(!endings.has('\r'), label + ' 含有单独的 CR');
  assert.ok(endings.size <= 1, label + ' 混用 LF 和 CRLF');
}

module.exports = { assertUniformLineEndings };
