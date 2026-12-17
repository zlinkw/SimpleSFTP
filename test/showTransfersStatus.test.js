const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
const start = source.indexOf("async function showTransfers() {");
const end = source.indexOf("/** 守卫与只读 transfers.list", start);
assert.ok(start >= 0 && end > start, "could not find production QuickPick projection");
const origin = { method: "upload.files", host: "fixture.invalid", port: 22, username: "fixture", remotePath: "/synthetic", consumerRoot: "C:/synthetic" };
const prior = { operationId: "prior-upload", operationInstanceId: "fixture", requestKey: "synthetic", status: "outcomeUnknown", origin };
const base = { operation: "sync.projectInventory", phase: "preparing", status: "running",
  processedBytes: 0, processedFiles: 0, localPath: "C:/synthetic", host: "fixture.invalid", remotePath: "/synthetic" };
function fixture(choose, confirm) {
  const calls = [], prompts = [], reconciliation = [];
  let reads = 0;
  const context = { activeUploadOperations: new Map(),
    transferListSnapshot: async () => { reads++; return { instanceId: "fixture", operations: [prior], transfers: [
      { ...base, id: "running", operationId: "running", stalled: false },
      { ...base, id: "stalled", operationId: "stalled", stalled: true },
    ] }; },
    reconcileTransferOperation: async params => { reconciliation.push(params); return { settled: true }; },
    vscode: { window: {
      showQuickPick: async (items, options) => { calls.push({ items, options }); return choose(items, reads); },
      showWarningMessage: async (...args) => { prompts.push(args); return confirm; },
      showInformationMessage: async () => {},
    } },
  };
  return { run: vm.runInNewContext(source.slice(start, end) + "\nshowTransfers", context), calls, prompts,
    reconciliation, reads: () => reads };
}
test("active preparing transfers with identical counters visibly identify the stalled one and preserve refresh", async () => {
  const f = fixture((items, reads) => reads === 1 ? items.find(i => i.action === "refresh") : items.find(i => i.transferId === "stalled"));
  await f.run();
  assert.equal(f.reads(), 2);
  for (const { items, options } of f.calls) {
    const running = items.find(i => i.transferId === "running"), stalled = items.find(i => i.transferId === "stalled");
    assert.equal(running.label, stalled.label);
    assert.equal(running.detail, stalled.detail);
    assert.match(running.description, /preparing · 阶段已处理 0 字节 · 0 个文件/);
    assert.doesNotMatch(running.description, /停滞/);
    assert.equal(stalled.description.replace(" · 停滞（等待进展）", ""), running.description);
    assert.match(stalled.description, /preparing · 停滞（等待进展） · 阶段已处理 0 字节 · 0 个文件/);
    assert.equal(items.filter(i => i.action).length, 1, "does not add a cancellation or retry action");
    assert.equal(items.find(i => i.label === "核实上传退出").row, prior);
    assert.equal(options.title, "当前窗口传输");
  }
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.reconciliation, []);
});
test("the existing upload-exit review remains confirmation-gated and scoped to the selected original receipt", async () => {
  const pick = items => items.find(i => i.row === prior);
  const rejected = fixture(pick);
  await rejected.run();
  assert.equal(rejected.prompts.length, 1);
  assert.equal(rejected.prompts[0][1].modal, true);
  assert.deepEqual(rejected.reconciliation, []);
  const approved = fixture(pick, "核实退出");
  assert.equal((await approved.run()).settled, true);
  assert.deepEqual(JSON.parse(JSON.stringify(approved.reconciliation)), [
    { operationId: "prior-upload", operationInstanceId: "fixture", requestKey: "synthetic" },
  ]);
});
