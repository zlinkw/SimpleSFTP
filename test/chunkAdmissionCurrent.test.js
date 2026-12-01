const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8');
function method(name) {
  const start = source.indexOf(`async function ${name}(`), tail = source.slice(start + 1);
  const next = tail.search(/\n(?:async )?function /);
  assert.ok(start >= 0 && next >= 0);
  return source.slice(start, start + 1 + next);
}

test('chunk checkpoint admission observes cancellation and unknown before and after status', async () => {
  const controller = { status: 'running' }, calls = [], context = { transferContext: { getStore: () => controller },
    remoteTransferOutcomeUnknown: () => context.unknown, unknown: false, stagedLogicalKey: () => 'identity', transferScope64: () => 'generation',
    directSyncRelativePath: name => name, chunkTransferCommand: () => 'status', currentRemoteTransferGuard: () => ({ command: 'guard', header: Buffer.from('header') }),
    runRemoteBatchSsh: async (_target, _command, _paths, _timeout, options) => { calls.push(options); controller.status = 'cancelled'; return JSON.stringify({ offset: 0, chunkBytes: 8 * 1024 * 1024 }); } };
  vm.createContext(context); vm.runInContext(method('transferChunkedServerFile'), context);
  const options = { expectedFiles: { file: { size: 9 * 1024 * 1024, sha256: 'a'.repeat(64) } } }, source = { host: 'a' }, target = { host: 'b', remotePath: '/project' };
  controller.status = 'cancelled'; await assert.rejects(context.transferChunkedServerFile(source, target, 'file', 100, options), /未检查/); assert.equal(calls.length, 0);
  controller.status = 'running'; context.unknown = true; await assert.rejects(context.transferChunkedServerFile(source, target, 'file', 100, options), /未检查/); assert.equal(calls.length, 0);
  context.unknown = false; await assert.rejects(context.transferChunkedServerFile(source, target, 'file', 100, options), /未重发/);
  assert.equal(calls.length, 1); assert.equal(calls[0].remoteMutation, true); assert.equal(calls[0].checkTransferCancellation, true);
});

test('chunk checkpoint does not spawn after cancellation during SSH identity review', async () => {
  let release, spawned = 0, unknown = false; const controller = { status: 'running' };
  const context = { remoteBatchTransport: undefined, transferContext: { getStore: () => controller }, remoteTransferOutcomeUnknown: () => unknown,
    assertBoundSshIdentity: () => new Promise(resolve => { release = resolve; }), currentApiRequestContext: () => undefined,
    spawn: () => { spawned++; throw Error('unexpected spawn'); } };
  vm.createContext(context); vm.runInContext(method('runRemoteBatchSsh'), context);
  const call = () => context.runRemoteBatchSsh({ sshBinding: {} }, 'status', [], 100, { remoteMutation: true, checkTransferCancellation: true });
  let pending = call(); controller.status = 'cancelled'; release(); await assert.rejects(pending, /未启动/); assert.equal(spawned, 0);
  controller.status = 'running'; pending = call(); unknown = true; release(); await assert.rejects(pending, /未启动/); assert.equal(spawned, 0);
});
