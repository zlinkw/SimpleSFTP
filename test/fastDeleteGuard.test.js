const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('confirmed deletion preserves direct-child mutation and rejects obsolete rename previews', () => {
  const source = fs.readFileSync(path.join(__dirname, '../cleanup-files.py'), 'utf8');
  const start = source.indexOf('def fast_tree_remove(');
  const end = source.indexOf('\ndef ', source.indexOf('def delete_fast(') + 4);
  assert.ok(start >= 0 && end > start);
  const chain = source.slice(start, end);
  // Literal ./leaf mutation arguments are the project's public safety contract.
  assert.ok(chain.includes('os.unlink("./" + leaf)'));
  assert.ok(chain.includes('os.rmdir("./" + rel_name)'));
  assert.ok(source.includes('parent_cd(root, full)'));
  assert.ok(!chain.includes('no_replace('));
  assert.ok(chain.includes('PREVIEW_EXPIRED'));
  assert.ok(chain.includes('LINK_OR_REPARSE_POINT'));
  assert.ok(chain.includes('MOUNT_ESCAPE'));
  assert.ok(chain.includes('FAST_MUTATION_FACTS["started"] = True'));
});

test('confirmed content is rechecked even when file metadata is unchanged', () => {
  const result = spawnSync('python', ['-B', '-X', 'utf8',
    path.join(__dirname, 'cleanupContentSnapshot.fixture.py'), path.join(__dirname, '../cleanup-files.py')],
    { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ok/);
});
