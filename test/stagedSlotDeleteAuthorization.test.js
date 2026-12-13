const test = require('node:test');
const assert = require('node:assert/strict');
const { CleanupFileApi } = require('../cleanup-file-api.js');
const sshBinding = { alias: 'worker', hostname: 'worker.invalid', user: 'fixture', port: 22 };

// Only the transport and the persisted fixtures are synthetic. The live group, expiry,
// matching path, frozen content and backend identity checks use the product methods.
function bindReview(api, row, parent) {
  const member = { token: 'review', digest: 'review-digest', consumerRoot: '/local/project' };
  const members = [member], id = 'a'.repeat(32);
  row.consumerRoot = member.consumerRoot;
  Object.assign(parent, member, { humanReviewGroup: { members, id }, artifactSnapshotToken: 'snapshot',
    artifactSnapshotDigest: 'frozen', controlSpec: { boundNode: row.node },
    confirmationPaths: parent.destinations.map(path => row.node.root + '/' + path) });
  api.humanReviews = new Map([[id, { members, isCurrent: () => true,
    ...api.groupHumanReviewBackends(new Map([[member.token, parent]])),
    preflightedBackends: new Set(), stoppedBackends: new Set(), runningBackends: new Map() }]]);
  api.previews = new Map([['snapshot', { digest: 'frozen', node: row.node, rootIdentity: row.rootIdentity,
    consumerRoot: member.consumerRoot, expiresAt: parent.expiresAt, targets: parent.destinations.map(relativePath =>
      ({ relativePath, type: 'directory', device: '1', inode: '3', fingerprint: 'content', inventory: [] })) }]]);
  api.confirm = async (request, native, verifyOnly) => {
    assert.equal(native, true); assert.equal(verifyOnly, true); assert.equal(request.phase, 2);
    assert.deepEqual(request.exactTargets, parent.confirmationPaths);
  };
}

test('legacy isolated deletion requires the actual twice-confirmed matching review', async () => {
  const destination = 'clean_dir/job-' + 'a'.repeat(48) + '/slot';
  const node = { kind: 'remote', host: 'worker', root: '/project', sshBinding };
  const rootIdentity = { device: '1', inode: '2' };
  const row = { token: 'source', digest: 'digest', action: 'isolate', node, rootIdentity,
    targets: [{ destination }], operationId: 'operation' };
  const parent = { isolationParentCleanup: true, sourceIsolationTokens: ['source'], confirmations: 2,
    includeIsolatedArtifacts: true, node, rootIdentity, destinations: [destination], expiresAt: Date.now() + 60000 };
  let currentParent = parent, effects = 0;
  const api = Object.create(CleanupFileApi.prototype);
  bindReview(api, row, parent);
  api.read = async token => token === 'source' ? row : currentParent;
  api.busy = new Set(['source']);
  api.checked = async () => { effects++; throw new Error('unexpected transport'); };
  const request = { consumerRoot: '/local/project', token: 'source', digest: 'digest' };
  await assert.rejects(api.isolatedMaintenanceDelete(request), error => error.code === 'CONFIRM_REQUIRED');
  for (const changed of [
    { confirmations: 1 }, { expiresAt: 1, reviewInvalidated: true }, { includeIsolatedArtifacts: false }, { sourceIsolationTokens: ['other'] },
    { node: { ...node, host: 'other' } }, { rootIdentity: { device: '1', inode: '3' } },
    { destinations: [destination + '-other'] },
  ]) {
    currentParent = { ...parent, ...changed };
    await assert.rejects(api.isolatedMaintenanceDelete({ ...request, parentCleanupToken: 'review' }),
      error => error.code === 'CONFIRM_REQUIRED');
  }
  currentParent = parent;
  const group = api.humanReviews.get(parent.humanReviewGroup.id);
  group.isCurrent = () => false;
  await assert.rejects(api.isolatedMaintenanceDelete({ ...request, parentCleanupToken: 'review' }),
    error => error.code === 'HUMAN_REVIEW_REQUIRED');
  group.isCurrent = () => true;
  const result = await api.isolatedMaintenanceDelete({ ...request, parentCleanupToken: 'review' });
  assert.equal(result.state, 'already_accepted');
  assert.equal(effects, 0);
});

test('a previously uncertain request is observed without another delete', async () => {
  const archiveBatch = 'job-' + 'a'.repeat(48), destination = 'clean_dir/' + archiveBatch + '/slot';
  const row = { token: 'source', digest: 'digest', action: 'isolate', operationId: 'original',
    node: { kind: 'remote', host: 'worker', root: '/project', sshBinding }, rootIdentity: { device: '1', inode: '2' },
    targets: [{ relativePath: 'slot', destination, archiveBatch, type: 'directory', device: '1', inode: '3' }],
    states: ['completed'], isolatedDelete: { phase: 'unknown', operationId: 'original' } };
  const calls = [], api = Object.create(CleanupFileApi.prototype);
  api.read = async () => row;
  api.busy = new Set();
  api.checked = async request => { calls.push(request.action); return { rootIdentity: row.rootIdentity, targets: [
    { relativePath: destination, type: 'directory', missing: false, isolationState: 'isolated' },
  ] }; };
  const result = await api.isolatedMaintenanceDelete({ consumerRoot: '/local/project', token: 'source', digest: 'digest' });
  assert.equal(result.state, 'unknown');
  assert.equal(result.operationId, 'original');
  assert.deepEqual(calls, ['batch-inspect']);
  api.checked = async request => { calls.push(request.action); return { rootIdentity: row.rootIdentity, targets: [
    { relativePath: destination, type: 'directory', missing: true, isolationState: 'deleted' },
  ] }; };
  const absent = await api.isolatedMaintenanceDelete({ consumerRoot: '/local/project', token: 'source', digest: 'digest' });
  assert.equal(absent.state, 'unknown');
  assert.equal(absent.targetsAbsent, true);
  assert.deepEqual(calls, ['batch-inspect', 'batch-inspect']);
});

test('a matching twice-confirmed review permits only its registered target', async () => {
  const archiveBatch = 'job-' + 'b'.repeat(48), destination = 'clean_dir/' + archiveBatch + '/slot';
  const node = { kind: 'remote', host: 'worker', root: '/project', sshBinding }, rootIdentity = { device: '1', inode: '2' };
  const proof = { isolationCompletionProtocol: 1, renameCommitted: true, sourceMissingAtMove: true,
    registered: true, executorsChecked: true, executors: [], archiveBatch,
    sourceRelativePath: 'slot', destinationRelativePath: destination };
  const row = { token: 'source', digest: 'digest', action: 'isolate', operationId: 'operation', node, rootIdentity,
    targets: [{ relativePath: 'slot', destination, archiveBatch, type: 'directory', device: '1', inode: '3' }],
    states: ['completed'], receipts: { 0: proof } };
  const parent = { isolationParentCleanup: true, sourceIsolationTokens: ['source'], confirmations: 2,
    includeIsolatedArtifacts: true, node, rootIdentity, destinations: [destination], expiresAt: Date.now() + 60000 };
  const calls = [], api = Object.create(CleanupFileApi.prototype);
  api.read = async token => token === 'source' ? row : parent;
  bindReview(api, row, parent);
  api.prepareControl = async () => ({ device: '1', inode: '4' });
  api.observeBatch = async request => ({ ok: true, observationId: request.observationId, rootIdentity,
    observations: request.targets.map(target => ({ ...target, status: 'present', executorsChecked: true, executors: [] })) });
  api.busy = new Set();
  api.lease = async (_node, _targets, run) => run();
  api.saveIsolatedDelete = async () => {};
  api.checked = async request => {
    calls.push(request);
    if (request.action === 'batch-inspect') return { rootIdentity, capabilities: { confirmedContentSnapshot: 1 },
      targets: [{ relativePath: destination, type: 'directory', fingerprint: 'content',
      archived: true, isolationState: 'isolated', device: '1', inode: '3' }] };
    assert.equal(request.action, 'managed-fast-start');
    return { state: 'requested', rootIdentity, executor: { windowId: '@42', paneId: '%42' } };
  };
  let accepted;
  const result = await api.isolatedMaintenanceDelete({ consumerRoot: '/local/project', token: 'source',
    digest: 'digest', parentCleanupToken: 'review' }, receipt => { accepted = receipt; });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.parentCleanupToken, 'review');
  assert.equal(result.state, 'unknown');
  assert.deepEqual(result.isolatedDelete.managedExecutor, { windowId: '@42', paneId: '%42' });
  assert.deepEqual(calls.map(request => request.action), ['batch-inspect', 'batch-inspect', 'managed-fast-start']);
  assert.deepEqual(calls[2].entries.map(entry => entry.relativePath), [destination]);
  assert.equal(calls[2].reviewInstance, 'review');
});
