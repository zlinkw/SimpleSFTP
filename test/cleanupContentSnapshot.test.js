const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('confirmed content snapshot rejects a same-metadata rewrite', () => {
  const result = spawnSync('python', ['-B', '-X', 'utf8', path.join(__dirname, 'cleanupContentSnapshot.fixture.py'),
    path.resolve(__dirname, '../cleanup-files.py')], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ok/);
});
