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
