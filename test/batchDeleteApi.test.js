const test = require('node:test');
const __CONSUMER__ = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'consumer-root-'));
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CleanupFileApi } = require('../cleanup-file-api.js');

// Pure transport-injected drive of the v1.9 confirmed-path fast chain: no
// python, no real deletion, no network. Scratch storage stays on disk (kept
// deliberately; this lane never deletes).
const IDENTITY = { path: '/srv/proj', device: '7', inode: '100', machine: 'host', user: '0' };
const JOB = 'clean_dir/job-' + 'a'.repeat(48) + '/out';

function harness(options = {}) {
  const calls = [];
  let deleteFastReplies = [];
  let active = 0;
  const counters = { peakActive: 0 };
  const transport = async request => {
    calls.push(JSON.parse(JSON.stringify(request)));
    if (request.action === 'batch-inspect') {
      active += 1;
      counters.peakActive = Math.max(counters.peakActive, active);
      const reply = {
        ok: true, rootIdentity: IDENTITY, capabilities: { confirmedContentSnapshot: 1 },
        metrics: { entryReads: request.targets.length, mountReads: 1, entryCheckMs: 2 },
        targets: request.targets.map(target => {
          if (options.entryRow) { const custom = options.entryRow(target); if (custom) return { fingerprint: 'a'.repeat(64), inventory: [], ...custom }; }
          if (target.relativePath === 'out/gone.log') return { relativePath: target.relativePath, type: 'file', absolutePath: '/srv/proj/' + target.relativePath, missing: true };
          const row = {
            relativePath: target.relativePath, type: target.type,
            absolutePath: '/srv/proj/' + target.relativePath, device: '7', inode: '2' + calls.length + target.relativePath.length,
          };
          row.fingerprint = 'a'.repeat(64); row.inventory = [];
          if (target.relativePath.startsWith('clean_dir/')) {
            row.archived = true;
            // 0.2.111 echo shapes stay opt-in so every pre-existing expectation
            // keeps its byte-for-byte transport; the maintenance tests ask for
            // exactly what the real engine answers.
            if (options.isolateProbeRow) Object.assign(row, options.isolateProbeRow(target));
          }
          return row;
        }),
      };
      await new Promise(resolve => setImmediate(resolve)); // hold the slot so concurrency is observable
      active -= 1;
      return reply;
    }
    if (request.action === 'managed-fast-start') {
      if (options.managedFastStart) return options.managedFastStart(request);
      return { ok: true, state: 'requested', executor: { windowId: '@10', paneId: '%10' }, rootIdentity: IDENTITY };
    }
    if (request.action === 'local-fast-observe') return { ok: true, state: 'unknown', rootIdentity: IDENTITY };
    if (request.action === 'delete-fast') {
      if (options.deleteFast) return options.deleteFast(request);
      const reply = deleteFastReplies.length ? deleteFastReplies.shift() : {
        ok: true, rootIdentity: IDENTITY,
        receipt: { operationId: request.operationId, action: 'delete-fast', phase: 'completed', exitCode: 0, metrics: { groups: 2, unlinkedFiles: 3, renames: 0, treeDirsRemoved: 1 },
          receipts: request.entries.map(entry => ({ relativePath: entry.relativePath, mode: 'removed' })) },
      };
      return reply;
    }
    if (request.action === 'inspect' && request.isolate === true) {
      if (options.inspectFail) return { ok: false, error: { code: options.inspectFail } };
      return { ok: true, rootIdentity: IDENTITY, backgroundIsolatedDelete: 1, target: { type: request.target.type, absolutePath: '/srv/proj/' + request.target.relativePath,
        fingerprint: 'top-' + request.target.relativePath, device: '7', inode: '9' + request.target.relativePath.length,
        fingerprintMode: 'top_level', inventory: [], executorsChecked: true, executors: [] } };
    }
    if (request.action === 'isolate') {
      if (typeof options.isolate === 'function') return options.isolate(request);
      if (options.isolateError) return { ok: false, error: { code: options.isolateError,
        ...(options.mutationStarted === undefined ? {} : { mutationStarted: options.mutationStarted }) } };
      return { ok: true, rootIdentity: IDENTITY, receipt: { operationId: request.operationId, action: 'isolate', phase: 'completed',
        isolationCompletionProtocol: 1, archiveBatch: request.target.archiveBatch, sourceRelativePath: request.target.relativePath,
        destinationRelativePath: request.target.destination, renameCommitted: true, sourceMissingAtMove: true, registered: true,
        executorsChecked: true, executors: [] } };
    }
    if (request.action === 'batch-verify') {
      return {
        ok: true, rootIdentity: IDENTITY, metrics: { entryReads: request.entries.length },
        targets: request.entries.map(entry => ({ relativePath: entry.relativePath, type: entry.type,
          status: typeof options.verifyStatus === 'function' ? options.verifyStatus(entry) : (options.verifyStatus || 'gone') })),
      };
    }
    if (request.action === 'batch-observe') return {
      ok: true, observationId: request.observationId, rootIdentity: IDENTITY,
      observations: request.entries.map(entry => ({ ...entry, status: 'present', executorsChecked: true, executors: [] })),
    };
    if (request.action === 'managed-start') return options.managedStart ? options.managedStart(request) : { ok: true, state: 'requested', executor: { windowId: '@10', paneId: '%10' }, rootIdentity: IDENTITY };
    if (request.action === 'managed-observe') return options.managedObserve ? options.managedObserve(request) : { ok: true, state: 'pending', rootIdentity: IDENTITY };
    if (request.action === 'inspect-isolation-parents') return { ok: true, eligible: true, rootIdentity: IDENTITY, targets: [] };
    throw new Error('UNEXPECTED_ACTION:' + request.action);
  };
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-delete-api-'));
  const api = new CleanupFileApi({ storageRoot, transport,
    ledgerLease: async () => ({ assertHeld: async () => {}, release: async () => {} }),
    classifyBranchCleanup: async () => ({ kind: 'ordinary' }),
    inspectLocalControl: async () => ({ root: '/control', programs: {} }),
    prepareLocalControl: async () => ({ path: '/control' }),
    observePendingLocalCleanups: async items => items.map(() => false),
    inspectControl: async () => ({ root: '/control', machine: 'host', user: '0', programs: {} }),
    prepareControl: async () => ({ path: '/control' }),
    resolveRecoverySshBinding: async () => ({ hostname: 'h', port: 22, user: 'zlk' }),
    verifyRecoverySshBinding: async () => {},
    activity: async () => ({}), lease: async (node, targets, run) => run() });
  return { api, calls, transport, deleteFastReplies,
    get peakActive() { return counters.peakActive; },
    preview: targets => api.preview({consumerRoot: __CONSUMER__,  node: { kind: 'local', root: '/srv/proj' }, action: 'delete',
      authorizationMode: 'confirmed_paths', targets }),
    counts: action => calls.filter(call => call.action === action).length,
    lastOf: action => [...calls].reverse().find(call => call.action === action) };
}
const file = relativePath => ({ relativePath, type: 'file' });

async function confirmed(h, row) {
  const exact = row.targets.filter(t => !t.missing).map(t => t.absolutePath);
  await apiConfirm(h, row, 1, exact);
  await apiConfirm(h, row, 2, exact);
  return h.api.finishHumanReview([{ token: row.token, digest: row.digest, consumerRoot: __CONSUMER__ }],
    require('node:crypto').randomBytes(16).toString('hex'), () => true);
}
async function apiConfirm(h, row, phase, exact) {
  return h.api.confirm({consumerRoot: __CONSUMER__,  token: row.token, digest: row.digest, confirm: true, phase, exactTargets: exact }, true);
}

test('confirmed preview batches content snapshots with identity-bound rows', async () => {
  const h = harness();
  const targets = [...Array.from({ length: 30 }, (_, i) => file('out/f' + i + '.log')),
    { relativePath: 'out/run1', type: 'directory' }, { relativePath: JOB, type: 'directory', destination: JOB },
    file('out/gone.log')];
  const row = await h.preview(targets);
  assert.equal(h.counts('batch-inspect'), 1, '32 entries must ride a single metadata RPC');
  assert.equal(h.counts('inspect'), 0, 'the fast chain must never use per-target inspect');
  assert.equal(row.targets.length, 33);
  assert.equal(row.authorizationMode, 'confirmed_paths');
  assert.equal(row.states.filter(s => s === 'absent').length, 1);
  assert.equal(row.safety.entryIdentityBind, 1);
  assert.equal(row.safety.directoryTreeDirectDelete, 1);
  assert.equal(row.safety.contentHash, 1);
  assert.equal(row.safety.descendantFingerprint, 1);
  assert.equal(row.safety.handleScan, 'entry_only');
  assert.equal(row.metrics.inspectRpcCalls, 1);
  assert.equal(row.metrics.entryReads, 33);
  const run1 = row.targets.find(t => t.relativePath === 'out/run1');
  assert.equal(run1.isolationName, undefined);
  assert.equal(run1.fingerprint, 'a'.repeat(64));
  assert.equal(run1.device, '7');
  assert.ok(Number.isInteger(Number(run1.inode)) || typeof run1.inode === 'string');
});

test('confirmed preview refuses protected paths and non-delete actions before any RPC', async () => {
  const h = harness();
  await assert.rejects(h.preview([file('.git/config')]), error => error.code === 'PROTECTED_PATH');
  await assert.rejects(h.preview([file('clean_dir/scratch')]), error => error.code === 'UNSAFE_DESTINATION');
  await assert.rejects(h.preview([{ relativePath: '/etc/passwd', type: 'file' }]), error => error.code === 'INVALID_REQUEST');
  await assert.rejects(h.api.preview({consumerRoot: __CONSUMER__,  node: { kind: 'local', root: '/srv/proj' }, action: 'move',
    authorizationMode: 'confirmed_paths', targets: [file('out/a')] }), error => error.code === 'INVALID_ACTION');
  assert.equal(h.calls.length, 0);
});

test('the public confirmed preview entry carries 5000 targets through bounded batched reads', async () => {
  const h = harness();
  const row500 = await h.preview(Array.from({ length: 500 }, (_, i) => file('out/f' + i + '.log')));
  assert.equal(h.counts('batch-inspect'), 1);
  assert.equal(row500.targets.length, 500);
  // The reviewer counterexample: 1200 and 5000 targets must flow through the
  // PUBLIC api.preview(), not an internals backdoor, and never hit a 500 pre-cap.
  const row1200 = await h.preview(Array.from({ length: 1200 }, (_, i) => file('out/g' + i + '.log')));
  assert.equal(row1200.targets.length, 1200);
  assert.equal(row1200.metrics.inspectRpcCalls, 2, '1200 entries ride two 1000-entry metadata RPCs');
  const row5000 = await h.preview(Array.from({ length: 5000 }, (_, i) => file('out/h' + i + '.log')));
  assert.equal(row5000.targets.length, 5000);
  assert.equal(row5000.metrics.inspectRpcCalls, 5, 'the engine FAST_BATCH_LIMIT of 5000 is the public cap');
  assert.ok(h.peakActive <= 2, 'metadata reads must stay bounded-parallel: at most two RPCs in flight');
  assert.ok(h.peakActive >= 2, 'the batcher must actually overlap pairs, not serialize by accident');
  await assert.rejects(h.preview(Array.from({ length: 5001 }, (_, i) => file('out/i' + i + '.log'))),
    error => error.code === 'INVALID_REQUEST', 'beyond 5000 the public entry refuses before any RPC');
  // move/restore/isolate keep their own per-target 500 limit untouched.
  await assert.rejects(h.api.preview({consumerRoot: __CONSUMER__,  node: { kind: 'local', root: '/srv/proj' }, action: 'move',
    targets: Array.from({ length: 501 }, (_, i) => file('out/j' + i + '.log')) }), error => error.code === 'INVALID_REQUEST');
});

test('a full confirmed row mutates through one serial RPC and never re-runs', async () => {
  const h = harness();
  const row = await h.preview(Array.from({ length: 500 }, (_, i) => file('out/f' + i + '.log')));
  await confirmed(h, row);
  const executed = await h.api.execute({consumerRoot: __CONSUMER__,  token: row.token, digest: row.digest, index: 0 });
  assert.equal(executed.ok, true);
  assert.equal(h.counts('delete-fast'), 1, 'the whole batch mutates through exactly one serial RPC');
  assert.equal(h.lastOf('delete-fast').entries.length, 500);
  assert.equal(h.lastOf('delete-fast').rootIdentity.inode, '100');
  const rerun = await h.api.execute({consumerRoot: __CONSUMER__,  token: row.token, digest: row.digest, index: 0 });
  assert.equal(rerun.alreadyCompleted, true);
  assert.equal(h.counts('delete-fast'), 1, 'a completed batch must never re-mutate');
});

test('execute passes entry identity through and verify settles with one batched query', async () => {
  const h = harness();
  const row = await h.preview([file('out/a.log'), { relativePath: 'out/run1', type: 'directory' },
    { relativePath: JOB, type: 'directory', destination: JOB }, file('out/gone.log')]);
  await confirmed(h, row);
  await h.api.execute({consumerRoot: __CONSUMER__,  token: row.token, digest: row.digest, index: 0 });
  const entries = h.lastOf('delete-fast').entries;
  assert.equal(entries.length, 3, 'the missing entry never reaches the mutation RPC');
  assert.deepEqual(entries.map(e => e.relativePath), ['out/a.log', 'out/run1', JOB]);
  assert.equal(entries[1].isolationName, undefined, 'direct deletion does not rename directories');
  assert.ok(!entries[2].isolationName, 'registered archived artifacts must never gain an isolation rename');
  assert.equal(entries[0].device, '7');
  const proof = await h.api.verify({consumerRoot: __CONSUMER__,  token: row.token, index: 0 });
  assert.equal(proof.state, 'completed');
  assert.equal(h.counts('batch-verify'), 1, 'verification is one batched active query, not per file');
  const status = await h.api.status({consumerRoot: __CONSUMER__,  token: row.token });
  assert.equal(h.counts('batch-verify'), 2);
  assert.equal(status.statusQueryError, undefined);
  assert.ok(status.states.filter(s => s === 'completed').length === 3);
  assert.equal(status.states[3], 'absent');
});

test('missing executor exit proof cannot authorize a retry even when mutationStarted is false', async () => {
  const h = harness();
  h.deleteFastReplies.push({ ok: false, error: { code: 'ENTRY_IDENTITY_CHANGED', mutationStarted: false } });
  const row = await h.preview([file('out/a.log')]);
  await confirmed(h, row);
  const request = { consumerRoot: __CONSUMER__, token: row.token, digest: row.digest, index: 0 };
  await assert.rejects(h.api.execute(request), { code: 'ENTRY_IDENTITY_CHANGED' });
  assert.equal((await h.api.read(row.token, __CONSUMER__)).batchExecuting, true);
  await assert.rejects(h.api.execute(request), { code: 'DELETE_RECEIPT_UNCERTAIN' });
  assert.equal(h.counts('delete-fast'), 1);
});

test('partial or fact-less failures stay uncertain and cannot authorize retries', async () => {
  // The reviewer counterexample: a TYPE_CHANGED raised by the file-group recheck
  // happens AFTER earlier unlinks. Only the engine fact distinguishes it from a
  // pre-mutation refusal sharing the same code.
  const partial = harness();
  partial.deleteFastReplies.push({ ok: false, error: { code: 'TYPE_CHANGED', mutationStarted: true } });
  const row = await partial.preview([file('out/a.log'), file('out/b.log')]);
  await confirmed(partial, row);
  await assert.rejects(partial.api.execute({consumerRoot: __CONSUMER__,  token: row.token, digest: row.digest, index: 0 }),
    error => error.code === 'TYPE_CHANGED' && error.mutationStarted === true);
  const stored = await partial.api.read(row.token, __CONSUMER__);
  assert.equal(stored.batchExecuting, true, 'a proven partial batch stays uncertain');
  assert.deepEqual(stored.states, ['executing', 'executing'], 'already-unlinked entries must not be shown pending');
  await assert.rejects(partial.api.execute({consumerRoot: __CONSUMER__,  token: row.token, digest: row.digest, index: 0 }),
    error => error.code === 'DELETE_RECEIPT_UNCERTAIN');
  assert.equal(partial.counts('delete-fast'), 1, 'the partial batch must never be blindly rerun');

  // An old engine envelope without the fact is treated conservatively: no rerun.
  const factless = harness();
  factless.deleteFastReplies.push({ ok: false, error: { code: 'ENTRY_IDENTITY_CHANGED' } });
  const row2 = await factless.preview([file('out/c.log')]);
  await confirmed(factless, row2);
  await assert.rejects(factless.api.execute({consumerRoot: __CONSUMER__,  token: row2.token, digest: row2.digest, index: 0 }),
    error => error.code === 'ENTRY_IDENTITY_CHANGED');
  await assert.rejects(factless.api.execute({consumerRoot: __CONSUMER__,  token: row2.token, digest: row2.digest, index: 0 }),
    error => error.code === 'DELETE_RECEIPT_UNCERTAIN', 'a missing fact must never unlock a rerun');
  assert.equal(factless.counts('delete-fast'), 1);


});

// ---------- 0.2.111 files.cleanup.isolatedMaintenanceDelete (wire contract verbatim) ----------
// params are exactly { token, digest, targets: [{ index, relativePath, destination }] };
// the answer state is "accepted" | "already_accepted" | "failed" (+ optional operationId);
// anything else the caller records as unknown. The delete set derives from the LEDGER only.
const ISO_BATCH = 'job-' + 'a'.repeat(48);
const ISO_SRC = 'out/run1';
const ISO_DEST = 'clean_dir/' + ISO_BATCH + '/out/run1';
const ISO_COMPLETION = { isolationCompletionProtocol: 1, archiveBatch: ISO_BATCH, renameCommitted: true,
  sourceMissingAtMove: true, registered: true, executorsChecked: true, executors: [] };
// the echo derives its bindings from the destination itself, exactly like the
// engine reads them back from the registration record.
const isolatedProbe = (target, extra = {}) => ({ relativePath: target.relativePath, type: target.type,
  absolutePath: '/srv/proj/' + target.relativePath, device: '7', inode: '3' + target.relativePath.length,
  archived: true, isolationState: 'isolated',
  isolationCompletion: { ...ISO_COMPLETION, archiveBatch: ISO_BATCH, sourceRelativePath: target.relativePath.slice(('clean_dir/' + ISO_BATCH + '/').length),
    destinationRelativePath: target.relativePath }, ...extra });
async function authorizeParent(h, preview) {
  const parent = await h.api.previewIsolationParents({ consumerRoot: __CONSUMER__, isolationToken: preview.token, forReplacement: true });
  for (const phase of [1, 2]) await h.api.confirm({ consumerRoot: __CONSUMER__, token: parent.token, digest: parent.digest,
    phase, confirm: true, exactTargets: parent.confirmationPaths }, true);
  await h.api.finishHumanReview([{ token: parent.token, digest: parent.digest, consumerRoot: __CONSUMER__ }],
    require('node:crypto').randomBytes(16).toString('hex'), () => true);
  preview.parentCleanupToken = parent.token;
  return preview;
}
async function isolatedToken(h) {
  const preview = await h.api.preview({ consumerRoot: __CONSUMER__, node: { kind: 'local', root: '/srv/proj' }, action: 'isolate',
    targets: [{ relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST }] });
  assert.equal(preview.safety.backgroundIsolatedDelete, 1, 'the isolate preview must advertise the SE-published capability verbatim');
  await h.api.confirm({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, confirm: true, phase: 1, exactTargets: ['/srv/proj/' + ISO_SRC] });
  await h.api.execute({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  return authorizeParent(h, preview);
}

async function reviewedMaintenance(options = {}) {
  const h = harness({ entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target) : null, ...options });
  const preview = await isolatedToken(h);
  const request = { consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken };
  const query = { consumerRoot: __CONSUMER__, token: preview.token, backendDigest: preview.digest,
    parentCleanupToken: preview.parentCleanupToken, settleIsolatedDelete: true };
  const identity = { token: preview.token, digest: preview.digest, operationId: h.lastOf('isolate').operationId,
    parentCleanupToken: preview.parentCleanupToken };
  const held = new Set();
  h.api.logExecutionFailure = async () => {};
  h.api.reservePending = async key => { assert.equal(held.has(key), false); held.add(key); };
  h.api.resolvePending = async key => { held.delete(key); };
  return { h, preview, request, query, identity, held };
}

test('an exact changed preview carries a durable no-start proof only after releasing its reservation', async () => {
  let changed = false;
  const { h, request, query, identity, held } = await reviewedMaintenance({
    entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target, changed ? { inode: '999' } : {}) : null,
  });
  changed = true;
  const release = h.api.resolvePending;
  h.api.resolvePending = async key => {
    const durable = readLedgerFile(request.token).isolatedDelete;
    assert.equal(durable.phase, 'failed');
    assert.equal(durable.error.notStarted, true);
    assert.equal(durable.parentCleanupToken, identity.parentCleanupToken);
    await release(key);
  };
  await assert.rejects(h.api.isolatedMaintenanceDelete(request), error => {
    assert.deepEqual(error.apiData, { code: 'PREVIEW_CHANGED', ...identity, notStarted: true });
    assert.equal(held.size, 0);
    return true;
  });
  assert.equal(h.counts('delete-fast'), 0);
  await assert.rejects(h.api.isolatedMaintenanceDelete(request), { code: 'CONFIRM_REQUIRED' });
  h.api.previews.clear();
  assert.equal((await h.api.status(query)).isolatedReviewReleased, true);
  assert.equal(h.counts('delete-fast'), 0);
});

test('failed reservation release needs exact same-review settlement and cannot release a later attempt', async () => {
  let changed = false;
  const { h, preview, request, query, held } = await reviewedMaintenance({
    entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target, changed ? { inode: '999' } : {}) : null,
  });
  changed = true;
  const release = h.api.resolvePending;
  h.api.resolvePending = async () => { throw Error('reservation still held'); };
  await assert.rejects(h.api.isolatedMaintenanceDelete(request), error =>
    error.message === 'reservation still held' && error.apiData?.notStarted !== true);
  assert.equal(held.size, 1);
  const original = [...held][0];
  const reopened = harness().api;
  reopened.resolvePending = release;
  await assert.rejects(reopened.status({ ...query, parentCleanupToken: undefined }), { code: 'HUMAN_REVIEW_IDENTITY_UNVERIFIED' });
  await assert.rejects(reopened.status({ ...query, parentCleanupToken: 'b'.repeat(48) }), { code: 'HUMAN_REVIEW_IDENTITY_UNVERIFIED' });
  await assert.rejects(reopened.status({ ...query, backendDigest: 'bad' }), { code: 'CLEANUP_NOT_VERIFIED' });
  assert.equal(held.has(original), true);
  assert.equal((await reopened.status(query)).isolatedReviewReleased, true);
  assert.equal(held.size, 0);
  h.api.resolvePending = release;
  await authorizeParent(h, preview);
  h.deleteFastReplies.push({ ok: false, error: { code: 'REQUEST_TIMEOUT' } });
  const result = await h.api.isolatedMaintenanceDelete({ ...request, parentCleanupToken: preview.parentCleanupToken });
  assert.equal(result.state, 'unknown');
  assert.equal(result.notStarted, undefined);
  assert.equal(held.size, 1);
  assert.equal(held.has(original), false);
  await assert.rejects(reopened.status(query), { code: 'HUMAN_REVIEW_IDENTITY_UNVERIFIED' });
  await release(original);
  const pending = await reopened.status({ ...query, parentCleanupToken: preview.parentCleanupToken });
  assert.equal(pending.isolatedReviewReleased, undefined);
  assert.equal(pending.statusQueryError, '清理窗口状态未知，不会重复发送。');
  assert.equal(held.size, 1);
  assert.equal(h.counts('delete-fast'), 1);
});

test('revocation after durable admission returns a failed no-start result without publishing acceptance', async () => {
  const { h, request, query, identity, held } = await reviewedMaintenance();
  const write = h.api.saveIsolatedDelete.bind(h.api);
  const reviewId = (await h.api.read(request.parentCleanupToken, __CONSUMER__)).humanReviewGroup.id;
  h.api.saveIsolatedDelete = async (...args) => {
    await write(...args);
    if (args[0].isolatedDelete.phase === 'executing') h.api.invalidateHumanReview(reviewId);
  };
  let accepted = false;
  const result = await h.api.isolatedMaintenanceDelete(request, () => { accepted = true; });
  assert.equal(accepted, false);
  assert.equal(result.state, 'failed');
  assert.equal(result.notStarted, true);
  for (const [key, value] of Object.entries(identity)) assert.equal(result[key], value);
  assert.equal(held.size, 0);
  assert.equal(h.counts('delete-fast'), 0);
  const status = await h.api.status(query);
  assert.equal(status.isolatedReviewReleased, true);
  assert.equal(status.isolatedDelete.error.code, 'HUMAN_REVIEW_REQUIRED');
});

test('a proven executor exit is distinct from a refusal before startup', async () => {
  const { h, request, query, identity, held } = await reviewedMaintenance();
  h.deleteFastReplies.push({ ok: false, error: { code: 'LOCAL_EXECUTOR_FAILED', localExecutorExited: true,
    exitCode: 1, mutationStarted: false } });
  let accepted;
  const result = await h.api.isolatedMaintenanceDelete(request, receipt => { accepted = receipt; });
  assert.deepEqual(accepted, { ok: true, state: 'accepted', ...identity });
  assert.equal(result.state, 'failed');
  assert.equal(result.notStarted, undefined);
  assert.equal(held.size, 0);
  const status = await harness().api.status(query);
  assert.equal(status.isolatedReviewReleased, true);
  assert.equal(status.isolatedDelete.endProof, 'local_managed_exit');
  assert.equal(status.isolatedDelete.error.exitCode, 1);
  assert.equal(status.isolatedDelete.error.notStarted, undefined);
  assert.equal(h.counts('delete-fast'), 1);
});

test('a stopped executor with a present destination allows a fresh review without replaying the old one', async () => {
  const { h, request, query, held } = await reviewedMaintenance();
  h.deleteFastReplies.push({ ok: false, error: { code: 'LOCAL_EXECUTOR_FAILED', localExecutorExited: true,
    exitCode: 1, mutationStarted: true } });
  const result = await h.api.isolatedMaintenanceDelete(request);
  assert.equal(result.state, 'unknown');
  assert.equal(result.notStarted, undefined);
  assert.equal(held.size, 0);
  const status = await h.api.status(query);
  assert.equal(status.isolatedReviewReleased, true);
  assert.equal(status.isolatedDelete.phase, 'unknown');
  assert.equal(status.isolatedDelete.executorStopped, true);
  assert.equal(status.isolatedDelete.error.exitCode, 1);
  assert.equal(status.isolatedFinalized, undefined);
  assert.equal(h.lastOf('batch-inspect').targets[0].inode, undefined);
  assert.equal((await h.api.isolatedMaintenanceDelete(request)).state, 'failed');
  assert.equal(h.counts('delete-fast'), 1);
});

test('neither a post-dispatch preview error nor a failed ledger write proves a safe no-start', async () => {
  const sent = await reviewedMaintenance();
  sent.h.deleteFastReplies.push({ ok: false, error: { code: 'PREVIEW_CHANGED' } });
  const result = await sent.h.api.isolatedMaintenanceDelete(sent.request);
  assert.equal(result.state, 'unknown');
  assert.equal(result.notStarted, undefined);
  assert.equal(sent.held.size, 1);
  assert.equal((await sent.h.api.status(sent.query)).isolatedReviewReleased, undefined);
  assert.equal(sent.h.counts('delete-fast'), 1);

  let changed = false;
  const refused = await reviewedMaintenance({
    entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target, changed ? { inode: '999' } : {}) : null,
  });
  changed = true;
  refused.h.api.saveIsolatedDelete = async () => { throw Error('cannot persist the refusal'); };
  await assert.rejects(refused.h.api.isolatedMaintenanceDelete(refused.request), error =>
    error.message === 'cannot persist the refusal' && error.apiData?.notStarted !== true);
  assert.equal(refused.held.size, 0);
  assert.equal(refused.h.counts('delete-fast'), 0);
});

test('isolatedMaintenanceDelete derives the delete set from the ledger; a replaced caller destination is refused before any RPC', async () => {
  const h = harness({ entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target) : null });
  const preview = await isolatedToken(h);
  const inspections = h.counts('batch-inspect');
  await assert.rejects(h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken,
    targets: [{ index: 0, relativePath: ISO_SRC, destination: 'clean_dir/' + ISO_BATCH + '/out/OTHER' }] }), error => error.code === 'TARGET_BINDINGS_MISMATCH');
  await assert.rejects(h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken,
    targets: [{ index: 1, relativePath: ISO_SRC, destination: ISO_DEST }] }), error => error.code === 'TARGET_BINDINGS_MISMATCH', 'index must name the frozen target');
  await assert.rejects(h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken,
    targets: [{ index: 0, relativePath: ISO_SRC, destination: ISO_DEST }, { index: 0, relativePath: ISO_SRC, destination: ISO_DEST }] }),
    error => error.code === 'TARGET_BINDINGS_MISMATCH', 'one ledger target may only be claimed once');
  await assert.rejects(h.api.isolatedMaintenanceDelete({ token: preview.token, digest: 'f'.repeat(64) }), error => error.code === 'CONFIRM_REQUIRED',
    'the frozen digest is mandatory');
  assert.equal(h.counts('delete-fast'), 0, 'every refusal above happened before the wire');
  assert.equal(h.counts('batch-inspect'), inspections, 'even the read-only re-check is refused until the request shape and bindings hold');
  const bound = await h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken,
    targets: [{ index: 0, relativePath: ISO_SRC, destination: ISO_DEST }] });
  assert.equal(bound.ok, true);
  assert.equal(bound.state, 'accepted', 'accepted is the highest claim this entry may make');
  assert.equal(bound.operationId, h.lastOf('isolate').operationId, 'the maintenance round is bound to the isolate operation');
  assert.equal(h.counts('delete-fast'), 1);
  const inspected = h.lastOf('batch-inspect');
  assert.deepEqual(inspected.targets.map(t => t.relativePath), [ISO_DEST], 'the ledger destination is the ONLY path re-checked');
  const entries = h.lastOf('delete-fast').entries;
  assert.deepEqual(entries.map(e => e.relativePath), [ISO_DEST]);
  assert.equal(entries[0].device, '7'); assert.equal(entries[0].inode, '3' + ISO_DEST.length, 'entries bind the engine-confirmed identity');
  assert.equal(JSON.stringify(h.calls.filter(c => ['batch-inspect', 'delete-fast'].includes(c.action))).includes('"' + ISO_SRC + '"'), false,
    'the source path never reaches the maintenance chain');
  assert.equal(JSON.stringify(h.lastOf('delete-fast')).includes('.operations'), false, 'the control region never appears in a mutation entry');
  const stored = await h.api.read(preview.token, __CONSUMER__);
  assert.equal(stored.isolatedDelete.phase, 'completed');
  assert.equal(stored.isolatedDelete.targets, undefined, 'completed records do not retain target lists');
  const again = await h.api.isolatedMaintenanceDelete({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken,
    targets: [{ index: 0, relativePath: ISO_SRC, destination: ISO_DEST }] });
  assert.equal(again.state, 'already_accepted');
  assert.equal(h.counts('delete-fast'), 1, 'a finished maintenance delete is never re-run');
});

test('non-isolate tokens and missing ledger residency refuse without mutation', async () => {
  const h = harness({ entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target) : null });
  const del = await h.preview([file('out/x.log')]);
  await confirmed(h, del);
  await assert.rejects(h.api.isolatedMaintenanceDelete({ token: del.token, digest: del.digest, parentCleanupToken: del.parentCleanupToken }), error => error.code === 'NOT_ISOLATION_TOKEN',
    'the generic two-confirmation permanent delete chain keeps its own entry');
  // a token that lives in no ledger of THIS plugin process stops at the owner contract:
  await assert.rejects(h.api.isolatedMaintenanceDelete({ token: 'a'.repeat(48), digest: 'f'.repeat(64) }), error => error.code === 'PREVIEW_EXPIRED',
    'no owner is ever guessed by scanning');

});





test('lost mutation answers stay unknown on read-only checks without executor exit proof', async () => {
  let gone = false;
  const h = harness({ entryRow: target => target.relativePath !== ISO_DEST ? null
    : gone ? { relativePath: ISO_DEST, type: 'directory', missing: true, archived: true, isolationState: 'deleted' } : isolatedProbe(target) });
  const preview = await isolatedToken(h);
  h.deleteFastReplies.push({ ok: false, error: { code: 'REQUEST_TIMEOUT', message: 'the mutation answer was lost' } });
  const lost = await h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  assert.equal(lost.ok, true, 'a maintenance failure is never thrown back into the dispatch chain');
  assert.equal(lost.state, 'unknown');
  assert.match(lost.reason, /REQUEST_TIMEOUT/, 'the failure carries a displayable reason');
  const mid = await h.api.read(preview.token, __CONSUMER__);
  assert.equal(mid.isolatedDelete.phase, 'unknown');
  // still-present destinations while unknown: NOT re-mutated, answered unknown.
  const stillThere = await h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  assert.equal(stillThere.state, 'unknown');
  assert.equal(h.counts('delete-fast'), 1, 'unknown is resolved by read-only re-inspection, never by a second mutation');
  // Missing destinations and deleted markers still do not prove the executor ended.
  gone = true;
  const resolved = await h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  assert.equal(resolved.state, 'unknown');
  assert.equal(resolved.state, 'unknown', 'absence cannot prove executor exit');
  assert.equal(h.counts('delete-fast'), 1);
  const done = await h.api.read(preview.token, __CONSUMER__);
  assert.equal(done.isolatedDelete.phase, 'unknown');

});

test('concurrent calls for one token never create a second executor', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  let notifyStarted;
  const executorStarted = new Promise(resolve => { notifyStarted = resolve; });
  const base = harness({ entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target) : null });
  const preview = await isolatedToken(base);
  const original = base.transport;
  // hold the delete-fast reply so the second call arrives while the first runs
  base.api.transport = async request => { const value = await original(request);
    if (request.action === 'delete-fast') { notifyStarted(); await gate; }
    return value;
  };
  const first = base.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  let second;
  try {
    await Promise.race([executorStarted, first.then(() => assert.fail('first call finished before reaching its executor'))]);
    second = await base.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  }
  finally { release(); }
  assert.equal(second.state, 'already_accepted', 'a running maintenance delete answers already_accepted, never a second mutation');
  assert.equal(second.settlementPending, true);
  const finished = await first;
  assert.equal(finished.state, 'accepted');
  assert.equal(base.counts('delete-fast'), 1);
});

// ---------- r108: observation completion must reach the durable ledger ----------
// Field defect (0.2.111): managed isolation rows stayed states:["executing"] forever
// while the engine proved completion; isolatedMaintenanceDelete reads ONLY persisted
// states, so the background delete refused NOT_ISOLATED_COMPLETE for ever.
const MANAGED_COMPLETED = { ok: true, rootIdentity: IDENTITY, state: 'completed', verifiedBy: 'completion_receipt',
  irreversible: false, finalizePending: false, executor: null };
const MANAGED_PENDING = { ok: true, rootIdentity: IDENTITY, state: 'pending' };
async function managedIsolateToken(h, targets) {
  // The field rows are node.kind remote -> observationMode normalizes to "tmux"
  // (cleanup-file-api.js:458); a local node would normalize to "filesystem" and
  // execute would run the synchronous local isolate chain instead of managed-start.
  const preview = await h.api.preview({ consumerRoot: __CONSUMER__, node: { kind: 'remote', host: 'h', port: 22, user: 'zlk', root: '/srv/proj', sshBinding: { hostname: 'h', port: 22, user: 'zlk' } }, action: 'isolate',
    observationMode: 'managed_tmux', targets });
  await h.api.confirm({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, confirm: true, phase: 1,
    exactTargets: targets.map(t => '/srv/proj/' + t.relativePath) });
  return authorizeParent(h, preview);
}

test('r108 a completed managed observation is durable before the answer returns and admits the background delete', async () => {
  let rounds = 0;
  const h = harness({ entryRow: target => target.relativePath === ISO_DEST ? isolatedProbe(target) : null,
    managedObserve: () => (++rounds === 1 ? MANAGED_PENDING : MANAGED_COMPLETED) });
  const preview = await managedIsolateToken(h, [{ relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST }]);
  await h.api.execute({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  assert.equal(h.counts('managed-start'), 1, 'the pending round proceeds to the managed start exactly once');
  assert.equal((await h.api.read(preview.token, __CONSUMER__)).states[0], 'executing', 'before any completion proof the ledger honestly says executing');
  const returned = await h.api.status({ consumerRoot: __CONSUMER__, token: preview.token });
  assert.equal(returned.states[0], 'completed'); assert.equal(returned.observations[0].verifiedBy, 'completion_receipt');
  assert.equal((await h.api.read(preview.token, __CONSUMER__)).states[0], 'completed',
    'the completion proof must be durable, not merely returned — this is the r108 field defect');
  const ran = await h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  assert.equal(ran.state, 'unknown', 'remote start acceptance alone does not prove deletion completed');
  assert.equal(h.counts('managed-fast-start'), 1);
});

test('r108 execute that re-observes a committed rename persists completed before returning, without re-mutating', async () => {
  const h = harness({ managedObserve: () => MANAGED_COMPLETED });
  const preview = await managedIsolateToken(h, [{ relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST }]);
  const result = await h.api.execute({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  assert.equal(result.state, 'completed');
  assert.equal(h.counts('managed-start'), 0, 'an already committed rename is never re-started');
  assert.equal((await h.api.read(preview.token, __CONSUMER__)).states[0], 'completed');
});

test('r108 check persists a completed observation for observation-mode rows and still returns the engine proof verbatim', async () => {
  const h = harness({ managedObserve: () => MANAGED_COMPLETED });
  const preview = await managedIsolateToken(h, [{ relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST }]);
  const proof = await h.api.check({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  assert.equal(proof.state, 'completed'); assert.equal(proof.verifiedBy, 'completion_receipt');
  assert.equal((await h.api.read(preview.token, __CONSUMER__)).states[0], 'completed');
});



// P2: api.read() prefers the in-memory previews copy, so every concurrency claim below is
// ALSO checked against the ledger JSON file itself (the durable truth a restart would see).
const readLedgerFile = token => JSON.parse(fs.readFileSync(
  path.join(__CONSUMER__, 'simple_cluster', 'state', 'simple-sftp', 'cleanup-operations', token + '.json'), 'utf8'));

// ---------- r110 (review blocker): concurrent rounds must merge, never write a stale copy back ----------
// read() hands out an independent copy and save() writes the whole row with no CAS. The gate below
// forces the interleave deterministically: both check() rounds capture their row copies (both
// [pending, pending]) BEFORE either persists, so a whole-copy writeback loses one completion no
// matter which save lands last; the per-token merge chain must keep both.


test('r110 a persisted completed never demotes: later pending answers and query failures keep the ledger completed', async () => {
  let mode = 'completed';
  const h = harness({ managedObserve: () => {
    if (mode === 'completed') return MANAGED_COMPLETED;
    if (mode === 'pending') return MANAGED_PENDING;
    throw new Error('TRANSPORT_EXPLODED');
  } });
  const preview = await managedIsolateToken(h, [{ relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST }]);
  await h.api.check({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  assert.equal((await h.api.read(preview.token, __CONSUMER__)).states[0], 'completed', 'baseline: the completion proof is durable');
  assert.equal(readLedgerFile(preview.token).states[0], 'completed', 'P2: baseline completion is in the ledger file');
  mode = 'pending';
  const pendingCheck = await h.api.check({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  assert.equal(pendingCheck.state, 'pending', 'the engine answer is still returned verbatim while the ledger stays completed');
  const pendingRound = await h.api.status({ consumerRoot: __CONSUMER__, token: preview.token });
  assert.equal(pendingRound.states[0], 'completed');
  assert.equal(readLedgerFile(preview.token).states[0], 'completed', 'a later pending round rewrites the file only with the same truth');
  mode = 'error';
  const failedRound = await h.api.status({ consumerRoot: __CONSUMER__, token: preview.token });
  assert.equal(failedRound.states[0], 'completed');
  assert.equal(failedRound.observations[0].state, 'unknown');
  assert.equal(failedRound.observations[0].queryError, 'TRANSPORT_EXPLODED');
  assert.equal((await h.api.read(preview.token, __CONSUMER__)).states[0], 'completed',
    'missing or degraded evidence never erases the persisted completed, through check or status');
  assert.equal(readLedgerFile(preview.token).states[0], 'completed',
    'P2: the ledger file itself never demotes either');
});

// r110b (P1-1): the OPERATION_BUSY rollback happens on the row copy captured BEFORE the managed
// start attempt. The gates below make the window deterministic: the sibling completion fully
// persists while the start is held, so the rollback fires with a copy that cannot contain it.
test('r110b a mutation-busy rollback keeps the sibling completion durable on disk and in memory', async () => {
  let rounds = 0;
  let releaseStart, startArrived;
  const startGate = new Promise(resolve => { releaseStart = resolve; });
  const started = new Promise(resolve => { startArrived = resolve; });
  const h = harness({
    managedObserve: () => (++rounds === 1 ? MANAGED_PENDING : MANAGED_COMPLETED),
    managedStart: () => { startArrived(); return startGate.then(() => { const error = new Error('mutation window busy'); error.code = 'OPERATION_BUSY'; throw error; }); } });
  const preview = await managedIsolateToken(h, [
    { relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST },
    { relativePath: 'out/run2', type: 'directory', archiveBatch: ISO_BATCH, destination: 'clean_dir/' + ISO_BATCH + '/out/run2' }]);
  const running = h.api.execute({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  await started;
  const sibling = await h.api.check({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 1 });
  assert.equal(sibling.state, 'completed');
  releaseStart();
  const waited = await running;
  assert.equal(waited.state, 'waiting'); assert.equal(waited.reason, 'CLEANUP_MUTATION_BUSY'); assert.equal(waited.notStarted, true);
  assert.deepEqual(readLedgerFile(preview.token).states, ['pending', 'completed'],
    'P1-1: the rollback advances only its own target on the CURRENT row; a whole-copy writeback would erase the sibling completion');
  assert.deepEqual((await h.api.read(preview.token, __CONSUMER__)).states, ['pending', 'completed']);
});

// r110b (P1-2): the rollback races a RUNNING background delete. The engine call stays held, so
// acceptance+executing lifecycle is durable while the stale-copy rollback fires; the file is
// inspected at that instant (before the delete's own next save could mask any erasure).
test('r110b a rollback during a running background delete keeps the maintenance lifecycle and completions durable', async () => {
  let rounds = 0;
  let releaseStart, releaseDelete, startArrived, deleteArrived;
  const startGate = new Promise(resolve => { releaseStart = resolve; });
  const deleteGate = new Promise(resolve => { releaseDelete = resolve; });
  const started = new Promise(resolve => { startArrived = resolve; });
  const deleting = new Promise(resolve => { deleteArrived = resolve; });
  const h = harness({
    entryRow: target => target.relativePath.startsWith('clean_dir/' + ISO_BATCH + '/') ? isolatedProbe(target) : null,
    managedObserve: () => (++rounds === 1 ? MANAGED_PENDING : MANAGED_COMPLETED),
    managedStart: () => { startArrived(); return startGate.then(() => { const error = new Error('mutation window busy'); error.code = 'OPERATION_BUSY'; throw error; }); },
    managedFastStart: request => { deleteArrived(); return deleteGate.then(() => ({ ok: true, rootIdentity: IDENTITY, executor: { windowId: '@10', paneId: '%10' }, state: 'requested' })); } });
  const preview = await managedIsolateToken(h, [
    { relativePath: ISO_SRC, type: 'directory', archiveBatch: ISO_BATCH, destination: ISO_DEST },
    { relativePath: 'out/run2', type: 'directory', archiveBatch: ISO_BATCH, destination: 'clean_dir/' + ISO_BATCH + '/out/run2' }]);
  const running = h.api.execute({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  await started; // the pending observation and the held managed-start are in flight
  await h.api.check({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 0 });
  await h.api.check({ consumerRoot: __CONSUMER__, token: preview.token, digest: preview.digest, index: 1 });
  const maintenance = h.api.isolatedMaintenanceDelete({ token: preview.token, digest: preview.digest, parentCleanupToken: preview.parentCleanupToken });
  await Promise.race([deleting, maintenance.then(() => { throw Error('maintenance returned before managed start'); })]); // acceptance and executing lifecycle are saved; the engine is still running
  releaseStart();
  const waited = await running;
  assert.equal(waited.state, 'waiting');
  const mid = readLedgerFile(preview.token);
  assert.deepEqual(mid.states, ['completed', 'completed'],
    'P1-1: a target already proved completed is never rolled back by the busy path');
  assert.equal(mid.isolatedDelete && mid.isolatedDelete.phase, 'executing',
    'P1-2: the in-flight maintenance lifecycle must still be on disk after the rollback; a stale-copy writeback erases it');
  releaseDelete();
  const finished = await maintenance;
  assert.equal(finished.state, 'unknown');
  const done = readLedgerFile(preview.token);
  assert.equal(done.isolatedDelete.phase, 'executing', 'remote start receipt leaves execution pending');
  assert.deepEqual(done.states, ['completed', 'completed'], 'the maintenance saves keep the persisted completions');
  assert.deepEqual((await h.api.read(preview.token, __CONSUMER__)).states, ['completed', 'completed']);
});
