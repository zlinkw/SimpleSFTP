const assert = require("node:assert/strict");
const Module = require("node:module");
const test = require("node:test");

const warnings = [];
let warningAnswer = "覆盖并继续";
const originalLoad = Module._load;
Module._load = function (request, ...args) {
  return request === "vscode" ? {
    TreeItem: class {},
    ProgressLocation: { Notification: 1 },
    window: { withProgress: (_options, operation) => operation({ report: () => undefined }), showErrorMessage: () => undefined,
      showWarningMessage: async (...args) => { warnings.push(args); return warningAnswer; } },
    workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
  } : originalLoad.call(this, request, ...args);
};
const { __test } = require("../extension.js");
Module._load = originalLoad;

function storage() {
  const values = new Map();
  return {
    get(key, fallback) { return values.has(key) ? values.get(key) : fallback; },
    async update(key, value) { values.set(key, structuredClone(value)); },
  };
}

test("code takeover binds the old upload, target and confirmation without settling it", async () => {
  const globalState = storage(), origin = { method: 'upload.workspace', kind: 'simpleexperiment-code', targetId: 'w',
    localPath: 'C:/project', host: 'worker', port: 22, remotePath: '/project' };
  __test.setTransferSettlementTestContext({ globalState, instanceId: 'instance-a' });
  await __test.beginTransferOperation('old-code', 'instance-a', true, 'a'.repeat(64), undefined, undefined, origin);
  const row = (await __test.listTransferOperationState()).operations.find(item => item.operationId === 'old-code');
  const item = { operationId: row.operationId, operationInstanceId: row.operationInstanceId, startedAt: row.startedAt };
  const params = { transientManifest: true, manifest: { 'src/code.py': { size: 1 } }, _codeTakeover: [item] };
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse(row.startedAt) + 3 * 60 * 60 * 1000;
    assert.throws(() => __test.validatedCodeTakeover(params, origin), /未取得本轮覆盖确认/);
    assert.throws(() => __test.validatedCodeTakeover({ ...params, _codeTakeover: [{ ...item, confirmed: true }] }, origin), /未取得本轮覆盖确认/);
    warningAnswer = '取消';
    assert.equal((await __test.createLocalApiMethods()['transfers.confirmCodeTakeover']({ records: [item], manifest: params.manifest })).approved, false);
    assert.throws(() => __test.validatedCodeTakeover(params, origin), /未取得本轮覆盖确认/);
    warningAnswer = '覆盖并继续';
    const approval = await __test.createLocalApiMethods()['transfers.confirmCodeTakeover']({ records: [item], manifest: params.manifest });
    const [message, options, ...buttons] = warnings.at(-1);
    assert.equal(message, '旧代码上传尚未确认退出，是否覆盖所列文件？');
    assert.equal(options.modal, true);
    for (const value of ['old-code', 'instance-a', row.startedAt, 'C:/project', 'w', 'worker:22', '/project/src/code.py', '覆盖不代表旧执行器已经退出或代码已就绪']) {
      assert.ok(options.detail.includes(value), value);
    }
    assert.deepEqual(buttons, ['覆盖并继续', '取消']);
    assert.deepEqual(__test.validatedCodeTakeover({ ...params, _codeTakeoverApproval: approval.token }, origin).ids, ['old-code']);
    const records = [item];
    for (let index = 0; index < 12; index++) {
      await __test.beginTransferOperation('old-code-' + index, 'instance-a', true, index.toString(16).padStart(64, '0'), undefined, undefined, origin);
      const extra = (await __test.listTransferOperationState()).operations.find(entry => entry.operationId === 'old-code-' + index);
      records.push({ operationId: extra.operationId, operationInstanceId: extra.operationInstanceId, startedAt: extra.startedAt });
    }
    await __test.createLocalApiMethods()['transfers.confirmCodeTakeover']({ records, manifest: params.manifest });
    const allDetails = warnings.at(-1)[1].detail;
    for (const record of records) assert.ok(allDetails.includes('旧操作 ' + record.operationId + '｜'), record.operationId);
    assert.equal((allDetails.match(/旧操作 /g) || []).length, 13);
    assert.equal(/略|省略|…|etc\./.test(allDetails), false);
    Date.now = () => Date.parse(row.startedAt) + 3 * 60 * 60 * 1000 + 1;
    assert.deepEqual(__test.validatedCodeTakeover(params, origin).ids, ['old-code']);
    assert.deepEqual(__test.validatedCodeTakeover(params, origin).owners, [{ operationId: 'old-code', instanceId: 'instance-a' }]);
    assert.throws(() => __test.validatedCodeTakeover(params, { ...origin, targetId: 'other' }), /身份或目标已变化/);
    assert.throws(() => __test.validatedCodeTakeover(params, { ...origin, projectBoundTarget: true, username: 'other' }), /身份或目标已变化/);
    assert.throws(() => __test.validatedCodeTakeover({ ...params, transientManifest: false }, origin), /范围或身份无效/);
    assert.equal((await __test.listTransferOperationState()).operations.some(row => row.operationId === 'old-code'), true);
    __test.setTransferSettlementTestContext({ globalState, instanceId: 'instance-b' });
    assert.deepEqual(__test.validatedCodeTakeover(params, origin).ids, ['old-code']);
    const saved = globalState.get('simple-sftp-transfer-settlement.v1', []);
    saved[0].startedAt = 'invalid-clock';
    await globalState.update('simple-sftp-transfer-settlement.v1', saved);
    __test.setTransferSettlementTestContext({ globalState, instanceId: 'instance-c' });
    const invalid = { ...item, startedAt: 'invalid-clock' };
    assert.throws(() => __test.validatedCodeTakeover({ ...params, _codeTakeover: [invalid] }, origin), /未取得本轮覆盖确认/);
    assert.throws(() => __test.validatedCodeTakeover({ ...params, _codeTakeover: [{ ...invalid, confirmed: true }] }, origin), /未取得本轮覆盖确认/);
    const invalidApproval = await __test.createLocalApiMethods()['transfers.confirmCodeTakeover']({ records: [invalid], manifest: params.manifest });
    assert.deepEqual(__test.validatedCodeTakeover({ ...params, _codeTakeover: [invalid], _codeTakeoverApproval: invalidApproval.token }, origin).ids, ['old-code']);
  } finally { Date.now = realNow; warningAnswer = '覆盖并继续'; }
});

test("pending scope projection preserves its original project identity after restart", async () => {
  const globalState = storage(), origin = { method: "upload.workspace", localPath: "C:/project", targetId: "w", host: "alias" };
  __test.setTransferSettlementTestContext({ globalState, instanceId: "old-instance" });
  await __test.beginTransferOperation("scoped-old", "old-instance", true, "d".repeat(64), undefined, undefined, origin);
  __test.setTransferSettlementTestContext({ globalState, instanceId: "new-instance" });
  const state = await __test.listTransferOperationState({ includeScopes: true });
  const row = state.pendingScopes.find(item => item.operationId === "scoped-old");
  assert.deepEqual(row.origin, origin); assert.equal(row.resources, undefined);
  assert.equal(state.operations.some(item => item.operationId === "scoped-old"), true);
});

test("scoped code sync includes prior managed paths and sync records without claiming unrelated uploads", async () => {
  const origin = { host: 'worker', port: 22, remotePath: '/project' };
  const params = { managedScopedManifest: true, managedScopePaths: ['src'], manifest: { 'run.py': {size:1} } };
  const scope = __test.workspaceUploadTransferScope(params, origin, 'sync');
  assert.deepEqual(scope.resources.map(r => r.path), ['/project/run.py', '/project/simple_cluster/code_sync_manifest.json',
    '/project/simple_cluster/code_sync_state.json', '/project/src', '/project/zlk_cluster/code_sync_manifest.json']);
  const all = __test.workspaceUploadTransferScope({manifest:params.manifest}, origin, 'all');
  assert.deepEqual(all.resources.map(r => r.path), ['/project']);
  assert.throws(() => __test.workspaceUploadTransferScope({...params,managedScopePaths:['../x']}, origin, 'unsafe'));
  const globalState = storage(), key = 'a'.repeat(64);
  __test.setTransferSettlementTestContext({globalState, instanceId:'owner'});
  const pending = {stage:['worker:22','/project','upload'], resources:[{server:'worker:22',path:'/project/plans/old.bin'}]};
  await __test.beginTransferOperation('unresolved', 'owner', true, key, undefined, pending);
  __test.setTransferSettlementTestContext({globalState, instanceId:'current'});
  const attempt = (id, targets) => __test.beginTransferOperation(id, 'current', true, key, undefined, targets);
  await assert.rejects(attempt('whole', all), e => e.apiData?.blockedOperationId === 'unresolved' && !e.apiData.blockedRequestKey);
  await assert.rejects(attempt('same', pending), e => e.apiData?.blockedRequestKey === key);
  await attempt('sync', scope);
  await assert.rejects(attempt('same-state', __test.workspaceUploadTransferScope({...params,managedScopePaths:['x'],manifest:{}}, origin, 'sync2')),
    e => e.apiData?.blockedOperationId === 'sync' && !e.apiData.blockedRequestKey);
});

test("a filtered inventory can read separate code while the original upload remains unresolved", async () => {
  const globalState = storage(), server = "worker:22", root = "/project";
  const retained = { stage: [server, root, "upload-files"], resources: [{ server, path: root + "/plans/pending.bin" }] };
  __test.setTransferSettlementTestContext({ globalState, instanceId: "old" });
  await __test.beginTransferOperation("old-upload", "old", true, "a".repeat(64), undefined, retained);
  __test.setTransferSettlementTestContext({ globalState, instanceId: "current" });
  const selected = { explicitOnly: true, scopes: ["train.py", "configs"], includes: [], topExcluded: [], nestedExcluded: [], generated: [], held: [] };
  const inspect = (id, codeScope) => __test.beginTransferOperation(id, "current", false, "b".repeat(64), undefined, {
    stage: ["file-operation", root, id],
    resources: [{ server, path: root, access: "read", codeScope }],
  });
  await assert.rejects(inspect("parent-read", { ...selected, scopes: ["plans"] }), /old-upload/);
  await assert.rejects(inspect("unsafe-filter", { ...selected, scopes: ["../outside"] }), /old-upload/);
  await inspect("code-read", selected);
  const state = await __test.listTransferOperationState({ includeScopes: true });
  assert.ok(state.pendingScopes.some(row => row.operationId === "old-upload"));
});

function isolatedProfile() {
  const fs = require("node:fs"), path = require("node:path");
  const globalStorageUri = { fsPath: fs.mkdtempSync(path.join(require("node:os").tmpdir(), "sftp-two-windows-")) };
  return (instanceId, globalState = storage(), atomicWriteText) => {
    const file = require.resolve("../extension.js"), other = new Module(file, module);
    other.filename = file; other.paths = module.paths;
    const stub = { TreeItem: class {}, window: {}, workspace: { workspaceFolders: [] } };
    other.require = name => {
      if (name === "vscode") return stub;
      const dependency = Module.prototype.require.call(other, name);
      if (name === "./state-store" && atomicWriteText) return { ...dependency, atomicWriteText };
      if (name === "./host-operation-lease.js") return { ...dependency,
        HostOperationLeaseManager: class extends dependency.HostOperationLeaseManager {
          constructor(options) { super({ ...options, windowId: instanceId }); }
        } };
      return dependency;
    };
    other._compile(fs.readFileSync(file, "utf8"), file);
    const api = other.exports.__test;
    api.setTransferSettlementTestContext({ globalState, instanceId, globalStorageUri });
    return api;
  };
}

test("two hosts with separate VS Code caches keep each other's receipts and see settlements", async () => {
  const openHost = isolatedProfile();
  const old = storage();
  await old.update("simple-sftp-transfer-settlement.v1", [{
    operationId:"old", operationInstanceId:"previous", status:"outcomeUnknown", requestKey:"1".repeat(64)
  }]);
  const a = openHost("a", old), b = openHost("b");
  assert.equal((await b.listTransferOperationState()).operations.length, 0);
  await a.beginTransferOperation("first", "a", true, "2".repeat(64));
  await b.beginTransferOperation("second", "b", true, "3".repeat(64));
  await assert.rejects(b.beginTransferOperation("first", "b", true, "4".repeat(64)), /请求身份已使用/);
  assert.equal((await a.listTransferOperationState()).operations.length, 3);
  await a.finishTransferOperation("first");
  await b.finishTransferOperation("second");
  for (const host of [a, b, openHost("reloaded")]) {
    const state = await host.listTransferOperationState();
    assert.deepEqual(state.operations.map(row => row.operationId), ["old"]);
    assert.deepEqual(state.settledOperations.map(row => [row.operationId, row.operationInstanceId]),
      [["first", "a"], ["second", "b"]]);
  }
});

test("a late legacy cache imports its unresolved upload even after the empty window wrote first", async () => {
  const openHost = isolatedProfile(), legacy = storage();
  const old = { operationId: "previous", operationInstanceId: "owner", status: "outcomeUnknown",
    requestKey: "1".repeat(64), remoteMutation: true, origin: { method: "upload.files" } };
  await legacy.update("simple-sftp-transfer-settlement.v1", [old]);
  const first = openHost("empty");
  await first.beginTransferOperation("first", "empty", true, "2".repeat(64));
  await first.finishTransferOperation("first");
  const late = openHost("late", legacy);
  assert.deepEqual((await late.listTransferOperationState()).operations.map(row => row.operationId), ["previous"]);
  for (const host of [first, openHost("restart")]) {
    const state = await host.listTransferOperationState();
    assert.equal(state.operations[0].operationInstanceId, "owner");
    assert.equal(state.operations[0].status, "outcomeUnknown");
    assert.equal(state.settledOperations[0].operationId, "first");
    await assert.rejects(host.beginTransferOperation("blocked", "", true, old.requestKey),
      error => error.apiData?.blockedOperationId === old.operationId);
  }
});

test("a stale unknown cache cannot resurrect a settled legacy receipt, including after pruning", async () => {
  for (const settledAt of [new Date().toISOString(), "2000-01-01T00:00:00.000Z"]) {
    const openHost = isolatedProfile(), current = storage(), stale = storage();
    const row = { operationId: "previous", operationInstanceId: "owner", requestKey: "1".repeat(64) };
    await current.update("simple-sftp-transfer-settlement.v1", [{ ...row, status: "settled", settledAt }]);
    await stale.update("simple-sftp-transfer-settlement.v1", [{ ...row, status: "outcomeUnknown" }]);
    await openHost("current", current).listTransferOperationState();
    const late = openHost("late", stale);
    const state = await late.listTransferOperationState();
    assert.deepEqual(state.operations, []);
    assert.equal(state.settledOperations.length, settledAt.startsWith("2000") ? 0 : 1);
    await late.beginTransferOperation("next", "late", true, row.requestKey);
    await late.finishTransferOperation("next");
    assert.deepEqual((await openHost("restart", stale).listTransferOperationState()).operations, []);
  }
});

test("a competing start rejects only the losing identity in a coalesced write", async () => {
  const openHost = isolatedProfile(), a = openHost("a"), b = openHost("b");
  const starts = await Promise.allSettled([
    a.beginTransferOperation("same", "a", true, "1".repeat(64)),
    b.beginTransferOperation("same", "b", true, "2".repeat(64)),
    a.beginTransferOperation("only-a", "a", true, "3".repeat(64)),
    b.beginTransferOperation("only-b", "b", true, "4".repeat(64)),
  ]);
  assert.deepEqual(starts.slice(2).map(item => item.status), ["fulfilled", "fulfilled"]);
  const rejected = starts.filter(item => item.status === "rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "TRANSFER_LEDGER_CONFLICT");
  assert.equal(rejected[0].reason.apiData.notStarted, true);
  const winner = starts[0].status === "fulfilled" ? "a" : "b";
  for (const host of [a, b, openHost("restart")]) {
    const state = await host.listTransferOperationState();
    assert.deepEqual(state.operations.map(row => row.operationId).sort(), ["only-a", "only-b", "same"]);
    const same = state.operations.find(row => row.operationId === "same");
    assert.equal(same.operationInstanceId, winner);
    assert.equal(same.status, host === (winner === "a" ? a : b) ? "running" : "outcomeUnknown");
    assert.deepEqual(state.settledOperations, []);
  }
});

test("two windows cannot reserve the same upload path using different operation and request IDs", async () => {
  const openHost = isolatedProfile();
  const scope = { stage: ["worker:22", "/project", "upload-files:test"],
    resources: [{ server: "worker:22", path: "/project/file" }] };
  const starts = await Promise.allSettled([
    openHost("a").beginTransferOperation("first", "a", true, "1".repeat(64), undefined, scope),
    openHost("b").beginTransferOperation("second", "b", true, "2".repeat(64), undefined, scope),
  ]);
  const rejected = starts.filter(item => item.status === "rejected");
  assert.equal(rejected.length, 1);
  const winner = starts[0].status === "fulfilled" ? "first" : "second";
  assert.equal(rejected[0].reason.apiData.blockedOperationId, winner);
  const state = await openHost("restart").listTransferOperationState();
  assert.deepEqual(state.operations.map(row => row.operationId), [winner]);
  assert.deepEqual(state.settledOperations, []);
});

test("failed-start correction cannot settle a different persisted owner", async () => {
  const openHost = isolatedProfile(), { atomicWriteText } = require("../state-store");
  const owner = { operationId: "same", operationInstanceId: "previous", status: "outcomeUnknown",
    requestKey: "1".repeat(64), remoteMutation: true, origin: { method: "upload.files" } };
  let first = true;
  const host = openHost("active", storage(), async (file, text, options) => {
    if (!first) return atomicWriteText(file, text, options);
    first = false;
    await atomicWriteText(file, JSON.stringify([owner]), options);
    throw new Error("synthetic persistence failure");
  });
  await assert.rejects(host.beginTransferOperation("same", "active", true, "2".repeat(64)),
    error => error.apiData?.notStarted === true);
  for (const reader of [host, openHost("restart")]) {
    const state = await reader.listTransferOperationState();
    assert.equal(state.operations[0].operationInstanceId, "previous");
    assert.equal(state.operations[0].status, "outcomeUnknown");
    assert.deepEqual(state.settledOperations, []);
    await assert.rejects(reader.beginTransferOperation("replay", "", true, owner.requestKey),
      error => error.apiData?.blockedOperationId === owner.operationId);
  }
});

test("a shared storage failure does not mark an already dispatched operation as not started", async () => {
  const openHost = isolatedProfile(), { atomicWriteText } = require("../state-store");
  let locked = false;
  const host = openHost("active", storage(), async (...args) => {
    if (locked) throw new Error("synthetic persistence failure");
    await atomicWriteText(...args);
  });
  await host.beginTransferOperation("existing", "active", true, "1".repeat(64));
  locked = true;
  const [fresh, existing] = await Promise.allSettled([
    host.beginTransferOperation("fresh", "active", true, "2".repeat(64)),
    host.finishTransferOperation("existing"),
  ]);
  assert.equal(fresh.status, "rejected");
  assert.equal(existing.status, "rejected");
  assert.equal(fresh.reason.apiData.notStarted, true);
  assert.equal(existing.reason.apiData?.notStarted, undefined);
  const state = await openHost("restart").listTransferOperationState();
  assert.deepEqual(state.operations.map(row => [row.operationId, row.status]), [["existing", "outcomeUnknown"]]);
});

for (const afterRename of [false, true]) {
  test(`a failed start ${afterRename ? "after" : "before"} publication cannot leak a running upload on a later write`, async () => {
    const openHost = isolatedProfile(), key = "1".repeat(64), origin = { method: "upload.files" };
    const { atomicWriteText } = require("../state-store");
    let locked = true, first = true;
    const host = openHost("active", storage(), async (...args) => {
      if (!locked) return atomicWriteText(...args);
      if (afterRename && first) await atomicWriteText(...args);
      first = false;
      throw new Error("synthetic persistence failure");
    });
    await assert.rejects(host.beginTransferOperation("failed", "active", true, key, undefined, undefined, origin),
      error => error.apiData?.notStarted === true && error.apiData.startReceiptPending === true
        && error.message === "synthetic persistence failure");
    locked = false;
    await host.beginTransferOperation("other", "active", true, "2".repeat(64));
    await host.finishTransferOperation("other");
    const restart = openHost("restart"), state = await restart.listTransferOperationState();
    assert.deepEqual(state.operations, []);
    const failed = state.settledOperations.find(row => row.operationId === "failed");
    assert.equal(failed.operationInstanceId, "active");
    assert.equal(failed.recovery.kind, "not-started");
    await restart.beginTransferOperation("fresh", "restart", true, key, undefined, undefined, origin);
    await restart.finishTransferOperation("fresh");
  });
}

test("settled transfer receipts survive service restart with their original operation identity", async () => {
  const globalState = storage();
  const requestKey = "a".repeat(64);
  __test.setTransferSettlementTestContext({ globalState, instanceId: "pid-a:started-a" });
  await __test.beginTransferOperation("done-op", "pid-a:started-a", false, requestKey);
  await __test.finishTransferOperation("done-op");

  __test.setTransferSettlementTestContext({ globalState, instanceId: "pid-b:started-b" });
  const state = await __test.listTransferOperationState();
  assert.equal(state.instanceId, "pid-b:started-b");
  assert.deepEqual(state.settledOperations.map(({ operationId, operationInstanceId, status }) => ({ operationId, operationInstanceId, status })), [
    { operationId: "done-op", operationInstanceId: "pid-a:started-a", status: "settled" },
  ]);
  await __test.beginTransferOperation("retry-op", "pid-b:started-b", false, requestKey);
  await __test.finishTransferOperation("retry-op");
});

test("unsettled transfer after restart stays outcomeUnknown and cannot be acknowledged as stopped", async () => {
  const globalState = storage();
  const requestKey = "b".repeat(64);
  __test.setTransferSettlementTestContext({ globalState, instanceId: "pid-a:started-a" });
  await __test.beginTransferOperation("unknown-op", "pid-a:started-a", true, requestKey);
  __test.trackTransferResource({ once() { return this; } }, "unknown-op");
  await __test.finishTransferOperation("unknown-op");

  __test.setTransferSettlementTestContext({ globalState, instanceId: "pid-b:started-b" });
  const state = await __test.listTransferOperationState();
  assert.equal(state.operations.some((row) => row.operationId === "unknown-op" && row.status === "outcomeUnknown"), true);
  await assert.rejects(__test.beginTransferOperation("retry-op", "pid-b:started-b", true, requestKey), /未确认的旧请求 unknown-op：传输目标与本次范围重叠或尚未核实/);
  const cancellation = await __test.createLocalApiMethods()["transfers.cancel"]({ operationId: "unknown-op" });
  assert.equal(cancellation.cancelled, false);
  assert.equal(cancellation.settled, false);
  assert.equal(cancellation.status, "outcomeUnknown");
  const mismatched = await __test.createLocalApiMethods()["transfers.cancel"]({ operationId: "unknown-op", operationInstanceId: "pid-b:started-b" });
  assert.equal(mismatched.status, "identityMismatch");
});

test("settlement waits for mapped-download write streams to close", async () => {
  const globalState = storage();
  __test.setTransferSettlementTestContext({ globalState, instanceId: "pid-a:started-a" });
  await __test.beginTransferOperation("write-op", "pid-a:started-a", false, "c".repeat(64));
  const stream = { once(_event, listener) { this.onClose = listener; return this; } };
  __test.trackTransferResource(stream, "write-op");
  await __test.finishTransferOperation("write-op");
  let state = await __test.listTransferOperationState();
  assert.equal(state.settledOperations.some((row) => row.operationId === "write-op"), false);
  stream.onClose();
  await new Promise((resolve) => setImmediate(resolve));
  state = await __test.listTransferOperationState();
  assert.equal(state.settledOperations.some((row) => row.operationId === "write-op" && row.status === "settled"), true);
});
