const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const fs = require("node:fs");
const { ResourceOperationLeaseManager } = require("../resource-operation-lease");
const stateStore = require("../state-store");
const { simpleExperimentRequestKey } = require("../transfer-settlement");

// Exercise both sides of the actual settlement contract. Only storage, the
// process census and SSH are replaced. There is no on-disk registry.
const leases = Object.create(ResourceOperationLeaseManager.prototype);
const original = Module._load;
let api;
try {
  Module._load = function(name, parent, ...args) {
    if (name === "vscode") return { TreeItem: class {}, ProgressLocation: { Notification: 1 },
      workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
      window: { withProgress: (_options, work) => work({ report() {} }) } };
    if (parent.filename === path.join(__dirname, "../extension.js")) {
      if (name === "./host-operation-lease.js") return { ...original.call(this, name, parent, ...args),
        HostOperationLeaseManager: class { constructor() { return leases; } } };
      if (name === "fs") return { ...fs, readFileSync(file, ...options) {
        return path.basename(file) === "servers.json" ? '{"version":1,"servers":[]}' : fs.readFileSync(file, ...options);
      } };
      if (name === "child_process") return { spawn: assert.fail, execFile: assert.fail };
    }
    return original.call(this, name, parent, ...args);
  };
  api = require("../extension").__test;
} finally { Module._load = original; }

const method = "sync.projectInventory", consumerRoot = "C:/fixture";
const source = { id: "worker", host: "worker.invalid", port: 2222, user: "tester", username: "tester", remotePath: "/project" };
const operationId = "inventory-manifest", operationInstanceId = "123:2026-01-01T00:00:00.000Z";
const args = { operationId, operationInstanceId, consumerRoot, requestKey: simpleExperimentRequestKey(method, { consumerRoot, source }) };
const ledger = "simple-sftp-transfer-settlement.v1";

async function fixture(t) {
  const values = new Map(), writes = [], proofs = [];
  const globalState = { get: (key, fallback) => values.get(key) || fallback,
    update: async (key, value) => { values.set(key, structuredClone(value)); } };
  let registry;
  const record = () => values.get(ledger)[0];
  const run = (instanceId, failProof = false) => {
    api.setTransferSettlementTestContext({ instanceId, globalState, recoveryHooks: {
      async localProof(id, current) {
        assert.equal(id, operationInstanceId);
        proofs.push(current);
        if (failProof && proofs.length === 2) throw Error("owner still active");
      },
    } });
    return api.createLocalApiMethods();
  };
  const file = "virtual-ledger";
  leases.windowId = "observer";
  leases.run = async (_input, work) => work();
  leases.runPendingTransfer = async (key, input, _work, admit) => {
    const lease = { ...input, leaseId: key, resourceFile: file, pendingTransfer: true,
      windowId: "original", processId: 123, heartbeatAt: new Date().toISOString(), expiresAt: "9999-12-31T23:59:59.999Z" };
    registry = { pendingCleanupKey: key, processId: 123, windowId: "original", leases: [lease] };
    admit();
    throw Error("connection lost");
  };
  leases.admission = async work => work([registry]);
  leases.readPendingTransferPair = async (key, receipt, acceptReservation, checkUnregistered) => {
    assert.equal(key, registry.pendingCleanupKey);
    assert.equal(receipt.operationId, operationId);
    assert.ok(!checkUnregistered, "a project-owned read still requires the paired registration");
    if (!acceptReservation && registry.leases.length) throw Error("held");
    return { file, row: registry, started: Date.parse(receipt.startedAt), earliestWrite: Date.now() };
  };
  t.mock.method(stateStore, "atomicWriteText", async (slot, value) => {
    writes.push(slot);
    const next = JSON.parse(value);
    assert.deepEqual(next, { ...registry, leases: [] });
    if (slot === file) registry.leases = next.leases;
  });
  const methods = run(operationInstanceId);
  await assert.rejects(methods[method]({ source, consumerRoot, managedCodeManifest: true,
    _operationId: operationId, _operationInstanceId: operationInstanceId, _requestKey: args.requestKey }), /connection lost/);
  assert.equal(record().transferScope.readOnly, true);
  assert.equal(record().remoteMutation, false);
  assert.deepEqual(record().transferScope.resources, ["simple_cluster", "zlk_cluster"].map(dir =>
    ({ server: "worker.invalid:2222", path: "/project/" + dir + "/code_sync_manifest.json", access: "read" })));
  assert.equal(registry.leases[0].actionType, "读取代码同步清单");
  return { record, registry, run, writes, proofs, methods };
}

for (const legacy of [false, true]) {
  test((legacy ? "historical" : "current") + " code manifest read requires a proven exited owner and exact lease", async t => {
    const f = await fixture(t);
    const key = f.record().resourceLeaseKeys[0];
    if (legacy) f.record().transferScope.readOnly = false;
    const current = legacy ? f.run(operationInstanceId) : f.methods;
    assert.equal((await current["transfers.reconcile"](args)).status, "outcomeUnknown");
    assert.deepEqual(f.writes, []);
    f.proofs.length = 0;
    const next = f.run("456:new");
    const result = await next["transfers.reconcile"](args);
    assert.equal(result.status, "settled", result.reason);
    assert.deepEqual(f.proofs, [false, false]);
    assert.deepEqual(f.writes, ["virtual-ledger.ownership", "virtual-ledger"]);
    assert.deepEqual(f.record().resourceLeaseKeys, []);
    assert.deepEqual(f.record().recovery.proofs, [{ releasedReadKey: key }]);
    assert.equal(f.record().recovery.originalOutcome, "outcomeUnknown");
    assert.equal(f.record().transferScope.readOnly, !legacy);
  });
}

test("an old manifest label cannot release a writer, stale identity, mixed scope or mismatched registration", async t => {
  const f = await fixture(t);
  const row = f.record(), lease = f.registry.leases[0];
  row.transferScope.readOnly = false;
  const original = structuredClone(row), reserved = structuredClone(lease);
  for (const edit of [
    () => { row.remoteMutation = true; },
    () => { row.origin.targets[0].host = "other.invalid"; },
    () => { row.origin.consumerRoot = "C:/other"; },
    () => { row.transferScope.stage[2] = "other"; },
    () => { row.transferScope.resources[1].access = "write"; },
    () => { row.transferScope.resources[0].path = "/project/other"; },
    () => { row.transferScope.resources.pop(); },
    () => { row.resourceLeaseKeys.push(row.resourceLeaseKeys[0]); },
    () => { lease.actionLabel = lease.actionType = "读取项目清单"; },
    () => { lease.resources[1].access = "write"; },
    () => { lease.resources[0].target = "/project/other"; },
    () => { lease.consumerRoot = "C:/other"; },
    () => { leases.windowId = "original"; },
  ]) {
    Object.assign(row, structuredClone(original));
    Object.assign(lease, structuredClone(reserved));
    edit();
    const reply = await f.run("456:new")["transfers.reconcile"](args);
    assert.equal(reply.settled, false, String(edit));
    assert.deepEqual(f.writes, []);
  }
  leases.windowId = "observer";
  f.proofs.length = 0;
  const blocked = await f.run("456:new", true)["transfers.reconcile"](args);
  assert.equal(blocked.status, "outcomeUnknown");
  assert.deepEqual(f.proofs, [false, false]);
  assert.deepEqual(f.writes, []);
  leases.readPendingTransferPair = async () => { throw Error("missing paired registration"); };
  const missing = await f.run("456:new")["transfers.reconcile"](args);
  assert.equal(missing.status, "outcomeUnknown");
  assert.match(missing.reason, /missing paired registration/);
  assert.deepEqual(f.writes, []);
});
