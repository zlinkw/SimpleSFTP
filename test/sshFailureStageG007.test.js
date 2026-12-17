'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
const start = source.indexOf('function classifyTransportFailure(');
const end = source.indexOf('\nfunction getSshTarget(', start);
assert.ok(start >= 0 && end > start);
const box = { Error, String };
vm.runInNewContext(source.slice(start, end) + '\nthis.classify = classifyTransportFailure;', box);

test('SSH host identity, authentication and remote directory failures retain distinct stages', () => {
  const host = box.classify(new Error('Host key verification failed.'), { sshCode: 255 });
  const auth = box.classify(new Error('Permission denied (publickey,password).'), { sshCode: 255 });
  const password = box.classify(new Error('Permission denied (password).'), { sshCode: 255 });
  const directory = box.classify(new Error('mkdir: Permission denied'), { sshCode: 1 });
  assert.equal(host.category, 'ssh_host_key_failed');
  assert.equal(auth.category, 'ssh_auth_failed');
  assert.equal(password.category, 'ssh_auth_failed');
  assert.equal(directory.category, 'remote_permission_denied');
  assert.equal(host.details.sshExitCode, 255);
  assert.equal(auth.details.sshExitCode, 255);
});
