const assert = require("node:assert/strict"), test = require("node:test"), Module = require("node:module");
const { spawnSync } = require("node:child_process");
const { clientRequestKey, simpleExperimentRequestKey, retryIdentity, assertLocalProcessesIdle, settlementProbeCommand } = require("../transfer-settlement");
const originalLoad = Module._load;
Module._load = function(request, ...args) {
  return request === "vscode" ? { TreeItem: class {}, ProgressLocation: { Notification: 1 },
    workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    window: { withProgress: (_options, operation) => operation({ report() {} }), showErrorMessage() {} },
  } : originalLoad.call(this, request, ...args);
};
const { __test } = require("../extension");
Module._load = originalLoad;
const method = "sync.serverToServerFpsync";
const params = { source: { id: "source", host: "source-host", username: "tester", port: 2222, remotePath: "/projects/example" },
  destination: { id: "destination", host: "dest-host", username: "tester", port: 2223, remotePath: "/projects/example" } };
const key = clientRequestKey(method, params), ledgerKey = "simple-sftp-transfer-settlement.v1";

function downloadFixture(options = {}) {
  const downloadMethod = options.method || "sync.downloadMappedPaths";
  const originalInstanceId = options.originalInstanceId || "123:old";
  const retryParams = { localPath: "C:/projects/example", server: { id: "source", host: "source-host", username: "tester", port: 2222, remotePath: "/projects/example" } };
  const requestKey = clientRequestKey(downloadMethod, retryParams), order = [];
  const values = new Map([[ledgerKey, [{ operationId: "old-download", operationInstanceId: originalInstanceId, status: "outcomeUnknown",
    startedAt: new Date().toISOString(), remoteMutation: options.remoteMutation === true, requestKey,
    ...(options.origin ? { origin: options.origin } : {}) }]]]);
  const globalState = { get: (name, fallback) => values.get(name) || fallback,
    async update(name, value) { if (options.failPersistence) throw Error("disk locked"); values.set(name, structuredClone(value)); } };
  __test.setTransferSettlementTestContext({ globalState, instanceId: "456:new", recoveryHooks: {
    async localProof(instanceId, allowCurrentOwner) {
      order.push("local"); if (options.localBusy) throw Error("LOCAL_TRANSFER_OR_OWNER_STILL_ACTIVE");
      return options.localProof?.(instanceId, allowCurrentOwner);
    },
    async acquire() { throw Error("read-only recovery must not lock remote writers"); },
  } });
  __test.setRemoteBatchTransport(() => { throw Error("read-only recovery must not run remote writer probes"); });
  const reconcile = (overrides = {}) => __test.createLocalApiMethods()["transfers.reconcile"]({ operationId: "old-download", operationInstanceId: originalInstanceId,
    requestKey, retryMethod: downloadMethod, retryParams, ...overrides });
  return { values, order, requestKey, retryParams, reconcile };
}

test("a released inventory key is corrected only on its original read receipt, without releasing any lease", async () => {
  const operationId = "inventory-key", operationInstanceId = "123:old";
  const claim = "transfer:" + operationId + ":1a51d7a4-3c6c-487d-9d59-71e31a0ce388";
  const consumerRoot = "C:/projects/example", source = params.source, method = "sync.projectInventory";
  const request = { consumerRoot, source };
  for (const state of ["released", "busy", "missing", "duplicate", "mixed", "other-project", "write", "save-failed", "late-local"]) {
    const row = { operationId, operationInstanceId, status: "outcomeUnknown", remoteMutation: state === "write",
      requestKey: clientRequestKey(method, request), recoveryContext: { method, params: retryIdentity(request) },
      origin: { method, consumerRoot, targets: [source] }, resourceLeaseKeys: [claim],
      transferScope: { readOnly: true, resources: [{ server: "source-host:2222", path: "/projects/example/file",
        access: state === "mixed" ? "write" : "read" }] } };
    const rows = [row], order = [];
    if (state === "duplicate") rows.push({ ...row, operationId: "another" });
    let stored = structuredClone(rows);
    __test.setTransferSettlementTestContext({ instanceId: "456:new", globalState: {
      get: (name, fallback) => name === ledgerKey ? stored : fallback,
      async update(_name, value) {
        if (state === "save-failed" && value[0].status === "settled") throw Error("disk locked");
        stored = structuredClone(value);
      },
    }, recoveryHooks: {
      async localProof() {
        if (state === "late-local" && order.length) throw Error("owner still alive");
        order.push("local");
      },
      async assertPendingTransferReleased(key, old) {
        order.push("check");
        assert.equal(key, claim); assert.equal(old.operationId, operationId);
        if (state === "missing") throw Error("absent");
        return state !== "busy";
      },
      async resolvePendingTransfer() { order.push("release"); throw Error("must not unlock"); },
    } });
    const response = await __test.createLocalApiMethods()["transfers.reconcile"]({ operationId, operationInstanceId,
      consumerRoot: state === "other-project" ? "C:/other" : consumerRoot });
    assert.equal(response.settled, state === "released", state + " " + response.reason);
    assert.ok(!order.includes("release"));
    if (state === "released") {
      assert.deepEqual(order, ["local", "check", "local"]);
      assert.deepEqual(stored[0].resourceLeaseKeys, []);
      assert.equal(stored[0].recovery.originalOutcome, "outcomeUnknown");
      assert.equal(stored[0].recovery.proofs[0].releasedReadKey, claim);
    } else {
      assert.equal(stored[0].status, "outcomeUnknown");
      assert.deepEqual(stored[0].resourceLeaseKeys, [claim]);
      if (["duplicate", "mixed", "other-project", "write"].includes(state)) assert.deepEqual(order, []);
    }
  }
});

function rootlessInventory() {
  const source = { ...params.source, projectBoundTarget: true, taskObservationRoot: params.source.remotePath,
    sshBinding: { alias: "source-host", requestedUser: "tester", requestedPort: 2222,
      hostname: "source-host", user: "tester", port: 2222, authentication: [] } };
  const method = "sync.projectInventory", operationId = "old-inventory";
  return { operationId, operationInstanceId: "123:old", status: "outcomeUnknown", remoteMutation: false,
    startedAt: new Date().toISOString(), reason: "original read interrupted", resourceLeaseKeys: [],
    requestKey: simpleExperimentRequestKey(method, { source }), recoveryContext: { method, params: retryIdentity({ source }) },
    origin: { method, targets: [source] },
    transferScope: { stage: ["file-operation", source.remotePath, operationId], readOnly: true,
      resources: [{ server: "source-host:2222", path: source.remotePath + "/work_dirs/run", access: "read" }] } };
}

function inventoryApi(receipt, hooks = {}) {
  let saved = [structuredClone(receipt)];
  const proofs = [];
  __test.setTransferSettlementTestContext({ instanceId: "456:new", globalState: {
    get: (name, fallback) => name === ledgerKey ? saved : fallback,
    async update(name, value) { assert.equal(name, ledgerKey); saved = structuredClone(value); },
  }, recoveryHooks: {
    async localProof(instance, allowCurrentOwner) { proofs.push([instance, allowCurrentOwner]); },
    async acquire() { assert.fail("do not acquire a writer lease"); },
    async resolvePendingTransfer() { assert.fail("do not release someone else's lease"); },
    async settleExitedInventory(key, old, exit) {
      assert.equal(key, undefined);
      assert.equal(old.operationId, receipt.operationId);
      await exit();
      return "no-key";
    },
    ...hooks,
  } });
  return { api: __test.createLocalApiMethods(), proofs, original: () => saved.find(row => row.operationId === receipt.operationId) };
}

test("only an exited, bound inventory generation can settle its own remaining reservation", async () => {
  for (const state of ["exited", "second-proof-failed", "wrong-binding", "wrong-stage", "current-owner", "refused"]) {
    const row = rootlessInventory();
    const claim = "transfer:" + row.operationId + ":1a51d7a4-3c6c-487d-9d59-71e31a0ce388";
    const consumerRoot = "C:/projects/example";
    const request = { consumerRoot, source: row.origin.targets[0] };
    row.origin.consumerRoot = consumerRoot;
    row.resourceLeaseKeys = [claim];
    row.recoveryContext.params = structuredClone(retryIdentity(request));
    row.requestKey = simpleExperimentRequestKey(row.origin.method, request);
    if (state === "wrong-binding") row.origin.targets[0].sshBinding.hostname = "another-host";
    if (state === "wrong-stage") row.transferScope.stage[2] = "different-operation";
    if (state === "current-owner") row.operationInstanceId = "456:new";
    const calls = [];
    const { api, original } = inventoryApi(row, {
      async localProof(id, current) {
        assert.equal(id, row.operationInstanceId);
        assert.equal(current, state === "current-owner");
        if (state === "second-proof-failed" && calls.length) throw Error("still alive");
        calls.push("idle");
      },
      async assertPendingTransferReleased() { calls.push("inspect"); return false; },
      async settleExitedInventory(key, receipt, assertExited) {
        assert.equal(key, claim);
        assert.equal(receipt.operationId, row.operationId);
        await assertExited();
        if (state === "refused") return false;
        calls.push("release");
        return true;
      },
    });
    const { operationId, operationInstanceId } = row;
    const response = await api["transfers.reconcile"]({ operationId, operationInstanceId, consumerRoot });
    assert.equal(response.settled, state === "exited", state + ": " + response.reason);
    if (state === "exited") {
      assert.deepEqual(calls, ["idle", "idle", "release"]);
      assert.deepEqual(original().resourceLeaseKeys, []);
      assert.equal(original().recovery.kind, "verified-read-transfer-exit");
      assert.equal(original().recovery.originalOutcome, "outcomeUnknown");
    } else {
      assert.ok(!calls.includes("release"));
      if (state === "current-owner") {
        assert.match(response.reason, /本地请求\/进程尚未退出/);
        assert.deepEqual(calls, []);
      }
      assert.deepEqual(original().resourceLeaseKeys, [claim]);
      assert.equal(original().status, "outcomeUnknown");
    }
  }
});

test("old remote inventory keys require their original unscoped request, with absence recorded separately", async () => {
  for (const state of ["absent", "released", "no-key", "consumer", "different-key", "wrong-method", "contradictory"]) {
    const row = rootlessInventory(), { operationId, operationInstanceId, requestKey } = row;
    const key = "transfer:" + operationId + ":1a51d7a4-3c6c-487d-9d59-71e31a0ce388";
    row.resourceLeaseKeys = [key];
    if (state === "contradictory") row.origin.localPath = "C:/another";
    const calls = [];
    const { api, original } = inventoryApi(row, {
      async settleExitedInventory(claim, receipt, exit) {
        assert.equal(claim, key); assert.equal(receipt.operationInstanceId, operationInstanceId);
        await exit(); calls.push(key);
        return state === "absent" ? "no-registration" : true;
      },
    });
    const args = { operationId, operationInstanceId, requestKey };
    if (state === "consumer") args.consumerRoot = "C:/fixture";
    if (state === "no-key") delete args.requestKey;
    if (state === "different-key") args.requestKey += "1";
    if (state === "wrong-method") args.retryMethod = "upload.files";
    const response = await api["transfers.reconcile"](args);
    assert.equal(response.settled, ["absent", "released"].includes(state), state + ": " + response.reason);
    if (response.settled) {
      assert.deepEqual(calls, [key]);
      assert.deepEqual(original().resourceLeaseKeys, []);
      assert.deepEqual(original().recovery.proofs, [state === "absent" ? { absentReadKey: key } : { releasedReadKey: key }]);
    } else {
      assert.deepEqual(calls, []);
      assert.deepEqual(original().resourceLeaseKeys, [key]);
    }
  }
});

test("a verified read without a ledger key can still have a durable inventory reservation", async () => {
  for (const state of ["prior-proof", "original", "busy", "mismatch"]) {
    const row = rootlessInventory(), { operationId, operationInstanceId, requestKey } = row;
    const key = "transfer:" + operationId + ":1a51d7a4-3c6c-487d-9d59-71e31a0ce388";
    if (state !== "original") {
      row.status = "settled"; row.settledAt = new Date().toISOString();
      row.recovery = { kind: "verified-read-transfer-exit", proofs: [], originalOutcome: "outcomeUnknown" };
    }
    const { api, proofs, original } = inventoryApi(row, {
      async settleExitedInventory(claim, old, exit, available) {
        assert.equal(claim, undefined); assert.equal(old.operationId, operationId);
        await exit();
        assert.equal(available(key), true);
        if (state === "busy") throw Error("conflicting owner");
        return { releasedReadKey: state === "mismatch" ? "other" : key };
      },
    });
    const response = await api["transfers.reconcile"]({ operationId, operationInstanceId, requestKey });
    assert.deepEqual(proofs, [[operationInstanceId, false], [operationInstanceId, false]]);
    assert.equal(response.settled, ["prior-proof", "original"].includes(state), response.reason);
    if (state !== "original") assert.equal(original().settledAt, row.settledAt);
    assert.deepEqual(original().recovery.proofs, response.settled ? [{ releasedReadKey: key }] : []);
  }
});

test("rootless inventory with no lease reconciles only by its original identity, never a supplied project root", async () => {
  const receipt = rootlessInventory(), { api, proofs, original } = inventoryApi(receipt);
  const { operationId, operationInstanceId, requestKey } = receipt;
  const reconcile = extra => api["transfers.reconcile"]({ operationId, operationInstanceId, requestKey, ...extra });
  assert.equal((await reconcile({ consumerRoot: "C:/projects/example" })).status, "outcomeUnknown");
  assert.equal((await reconcile({ operationInstanceId: "456:new" })).status, "identityMismatch");
  assert.equal((await reconcile({ requestKey: key })).status, "identityMismatch");
  assert.deepEqual(proofs, []); assert.deepEqual(original(), receipt);
  const result = await reconcile();
  assert.equal(result.settled, true, result.reason);
  assert.deepEqual(proofs, [[operationInstanceId, false], [operationInstanceId, false]]);
  assert.equal(original().recovery.kind, "verified-read-transfer-exit");
  assert.equal(original().recovery.originalOutcome, "outcomeUnknown");
  assert.equal(original().reason, receipt.reason);
  assert.deepEqual(original().transferScope, receipt.transferScope);
  const snapshot = await api["transfers.list"]({ includeScopes: true });
  assert.deepEqual(snapshot.pendingScopes, []);
  assert.deepEqual(snapshot.settledOperations.map(row => [row.operationId, row.operationInstanceId, row.requestKey]),
    [[operationId, operationInstanceId, requestKey]]);
});

test("a pending inventory shares only the fpsync source and stays protected against every destination write", async () => {
  const receipt = rootlessInventory(), { api, proofs, original } = inventoryApi(receipt);
  const file = "work_dirs/run/artifact_manifest.json";
  const submit = (id, source, destination, relativePaths) => api[method]({
    source, destination, relativePaths, _operationId: id, _operationInstanceId: "456:new",
  });
  // Stop at the actual API confirmation boundary. No transfer is authorized.
  await assert.rejects(submit("read-source", params.source, params.destination, [file]),
    error => error.apiCode === 2001 && error.apiData.method === method && error.apiData.relativePaths[0] === file);
  const blocked = error => error.apiData?.notStarted === true && error.apiData.blockedOperationId === receipt.operationId
    && error.apiData.operationInstanceId === receipt.operationInstanceId && !error.apiData.blockedRequestKey;
  await assert.rejects(submit("write-target", params.destination, params.source, ["work_dirs/other/data", file]), blocked);
  await assert.rejects(submit("write-parent", params.destination, params.source, ["work_dirs"]), blocked);
  assert.deepEqual(proofs, []); assert.deepEqual(original(), receipt);
  const state = await api["transfers.list"]({ includeScopes: true });
  assert.deepEqual(state.operations.map(row => [row.operationId, row.status]), [[receipt.operationId, "outcomeUnknown"]]);
  assert.deepEqual(state.settledOperations.map(row => row.operationId), ["read-source"]);
});

test("source sharing still fences a mixed write, the same slot and missing access or identity evidence", async () => {
  const root = params.source.remotePath, source = { server: "source-host:2222", path: root + "/work_dirs/run/artifact_manifest.json", access: "read" };
  const destination = { server: "dest-host:2223", path: source.path };
  for (const scenario of ["mixed", "old-mixed", "same-slot", "old-write", "unknown", "empty",
    "missing-scope", "old-access", "new-access", "local-write"]) {
    const receipt = rootlessInventory(), scope = { stage: [destination.server, root, "lane"], resources: [{ ...source }, destination] };
    if (scenario === "mixed") scope.resources.push({ server: source.server, path: root + "/work_dirs/run/another-file" });
    if (scenario === "old-mixed") receipt.transferScope.resources.push({ server: source.server, path: root + "/other" });
    if (scenario === "same-slot") receipt.transferScope.stage = scope.stage;
    if (scenario === "old-write") receipt.remoteMutation = true;
    if (scenario === "unknown") delete receipt.remoteMutation;
    if (scenario === "empty") receipt.transferScope.resources = [];
    if (scenario === "missing-scope") delete receipt.transferScope;
    if (scenario === "old-access") delete receipt.transferScope.resources[0].access;
    if (scenario === "new-access") delete scope.resources[0].access;
    if (scenario === "local-write") receipt.transferScope.readOnly = false;
    const { original } = inventoryApi(receipt);
    await assert.rejects(__test.beginTransferOperation("new-copy", "456:new", true, key,
      { method, params: retryIdentity(params) }, scope),
      error => error.apiData?.notStarted === true && error.apiData.blockedOperationId === receipt.operationId, scenario);
    assert.deepEqual(original(), receipt);
  }
});

test("legacy read-only download is settled only after local exit proof and permits a fresh request", async () => {
  const f = downloadFixture();
  await assert.rejects(__test.beginTransferOperation("too-early", "456:new", false, f.requestKey), /未确认的旧请求/);
  assert.equal((await f.reconcile()).settled, true);
  assert.deepEqual(f.order, ["local", "local"]);
  assert.equal(f.values.get(ledgerKey)[0].recovery.kind, "verified-read-transfer-exit");
  await __test.beginTransferOperation("fresh-read", "456:new", false, f.requestKey);
  await __test.finishTransferOperation("fresh-read");
});

for (const method of ["sync.projectInventory", "sync.projectTree", "sync.projectFileStats"]) {
  test(`legacy ${method} inspection recovers after proven local exit without a remote writer probe`, async () => {
    const f = downloadFixture({ method });
    assert.equal((await f.reconcile()).settled, true);
    assert.deepEqual(f.order, ["local", "local"]);
    await __test.beginTransferOperation("fresh-inspection", "456:new", false, f.requestKey);
    await __test.finishTransferOperation("fresh-inspection");
    const busy = downloadFixture({ method, localBusy: true });
    assert.equal((await busy.reconcile()).settled, false);
    const writer = downloadFixture({ method, remoteMutation: true });
    assert.equal((await writer.reconcile()).settled, false);
    const changed = downloadFixture({ method });
    assert.equal((await changed.reconcile({ retryParams: { ...changed.retryParams, localPath: 'C:/other' } })).status, 'identityMismatch');
  });
}

for (const option of ["localBusy", "remoteMutation", "failPersistence"]) {
  test(`read-only recovery refuses uncertain evidence (${option})`, async () => {
    const f = downloadFixture({ [option]: true });
    assert.equal((await f.reconcile()).settled, false);
    await assert.rejects(__test.beginTransferOperation("blocked-read", "456:new", false, f.requestKey), /未确认的旧请求/);
  });
}

test("changed read target or a live child cannot be cleared by read-only recovery", async () => {
  const f = downloadFixture();
  assert.equal((await f.reconcile({ retryParams: { ...f.retryParams, localPath: "C:/projects/other" } })).status, "identityMismatch");
  __test.trackTransferResource({ once() { return this; } }, "old-download");
  assert.equal((await f.reconcile()).settled, false);
  assert.deepEqual(f.order, []);
});

test("legacy inventory reconciles while a different Worker inventory continues in the new service", async () => {
  const oldStartedAt = "2026-10-09T14:55:46.715Z";
  const census = [
    { ProcessId: 456, ParentProcessId: 0, Name: "Code.exe", CreationDate: "2026-10-09T15:57:07.733Z" },
    { ProcessId: 457, ParentProcessId: 456, Name: "ssh.exe", CreationDate: "2026-10-09T16:00:00.000Z" },
  ];
  const f = downloadFixture({ method: "sync.projectInventory", originalInstanceId: `123:${oldStartedAt}`,
    localProof(instanceId, allowCurrentOwner) {
      return assertLocalProcessesIdle(census, Number(instanceId.split(":")[0]), allowCurrentOwner, 456, Date.parse(oldStartedAt));
    } });
  const otherParams = { ...f.retryParams, server: { ...f.retryParams.server, host: "other-worker" } };
  await __test.beginTransferOperation("other-inventory", "456:new", false, clientRequestKey("sync.projectInventory", otherParams),
    { method: "sync.projectInventory", params: retryIdentity(otherParams) });
  assert.equal((await f.reconcile()).settled, true);
  assert.deepEqual(f.order, ["local", "local"]);
  const state = await __test.listTransferOperationState();
  assert.equal(state.operations.find(row => row.operationId === "other-inventory").status, "running");
  assert.ok(!state.operations.find(row => row.operationId === "other-inventory").cancelRequestedAt);
  assert.equal(f.values.get(ledgerKey).find(row => row.operationId === "old-download").recovery.kind, "verified-read-transfer-exit");
  await __test.beginTransferOperation("replacement-read", "456:new", false, f.requestKey,
    { method: "sync.projectInventory", params: retryIdentity(f.retryParams) });
  await __test.finishTransferOperation("replacement-read"); await __test.finishTransferOperation("other-inventory");
});

function fixture(options = {}) {
  const values = new Map([[ledgerKey, options.noLegacy ? [] : [{ operationId: "legacy-op", operationInstanceId: "123:old", status: "outcomeUnknown",
    startedAt: new Date().toISOString(), reason: "process closed without authoritative remote exit status (SIGTERM)",
    remoteMutation: true, requestKey: key, ...(options.resourceLeaseKeys ? { resourceLeaseKeys: options.resourceLeaseKeys } : {}),
    ...(options.scope ? { transferScope: options.scope, recoveryContext: { method, params: retryIdentity(params) } } : {}),
    ...(options.settled ? {status:'settled',persisted:true,requestDone:true,recoveryContext:{method,params:retryIdentity(params)},
      recovery:{kind:'verified-writer-exit',proofs:[{inspectedProcesses:0,inspectedLocks:0},{inspectedProcesses:0,inspectedLocks:0}]}} : {}) }]]]);
  const order = [];
  const globalState = { get: (name, fallback) => values.get(name) || fallback,
    async update(name, value) { if (options.failPersistence) throw Error("disk locked"); await options.onWrite?.(); values.set(name, structuredClone(value)); } };
  __test.setTransferSettlementTestContext({ globalState, instanceId: "456:new", recoveryHooks: {
    async inspect() { return { records: options.records || [] }; },
    async localProof() { order.push("local"); if (options.localBusy) throw Error("LOCAL_TRANSFER_OR_OWNER_STILL_ACTIVE"); },
    async resolvePendingTransfer(key, operationId) { order.push('settle:'+key); if(options.releaseFailure) throw Error('release failed'); assert.equal(operationId,'legacy-op'); },
    async acquire(resources) {
      order.push("lease"); assert.equal(resources.length, 2);
      if (options.expectedPaths) assert.deepEqual(resources.map(r => [r.server, r.target, r.access]), options.expectedPaths);
      else assert.equal(resources[0].target, params.source.remotePath);
      return { async assertHeld() { if (options.leaseLost) throw Error("LEASE_LOST"); }, async release() { order.push("release"); } };
    },
  } });
  __test.setRemoteBatchTransport(async (target, command, paths, _timeout, transport) => {
    order.push(target.host); assert.equal(transport.remoteMutation, false); assert.deepEqual(paths, []);
    assert.match(command, /simple_sftp_settlement_probe/);
    if (options.remoteBusy && target.host === "dest-host") return JSON.stringify({ idle: false, reason: "REMOTE_TRANSFER_SLOT_BUSY" });
    if (options.processBlocker && target.host === "dest-host") return JSON.stringify({ idle: false, reason: "REMOTE_TRANSFER_STILL_ACTIVE",
      blocker: options.processBlocker });
    if (options.malformedProof) return JSON.stringify({ idle: true, root: target.remotePath });
    if (options.externalProof) return JSON.stringify({ idle: true, root: target.remotePath, inspectedProcesses: 3, inspectedLocks: 1, ...options.externalProof });
    return JSON.stringify({ idle: true, root: target.remotePath, inspectedProcesses: 3, inspectedLocks: 1 });
  });
  const reconcile = (overrides = {}) => __test.createLocalApiMethods()["transfers.reconcile"]({ operationId: "legacy-op", operationInstanceId: "123:old",
    requestKey: key, retryMethod: method, retryParams: params, ...overrides });
  return { values, order, reconcile };
}

for (const readMethod of ["sync.projectInventory", "sync.projectTree", "sync.projectFileStats"]) {
  test(`${readMethod}: four Plan checks coexist with background reads on the same Workers`, async () => {
    fixture({ noLegacy: true });
    const requests = [];
    const start = async (worker, caller, scopePaths) => {
      const readParams = { source: { host: worker, username: "tester", remotePath: "/projects/example" }, scopePaths };
      const id = `${readMethod}-${worker}-${caller}`;
      await __test.beginTransferOperation(id, "456:new", false, clientRequestKey(readMethod, readParams),
        { method: readMethod, params: retryIdentity(readParams) });
      requests.push(id);
    };
    for (const worker of ["NWPU3", "NWPU5"]) await start(worker, "background", ["work_dirs/completed"]);
    const checks = await Promise.allSettled(Array.from({ length: 4 }, (_, plan) => ["NWPU3", "NWPU5"]
      .map(worker => start(worker, `plan-${plan}`, ["configs", "models"]))).flat());
    assert.deepEqual(checks.map(row => row.status), Array(8).fill("fulfilled"));
    const state = await __test.listTransferOperationState();
    assert.equal(state.operations.length, 10);
    assert.ok(state.operations.every(row => row.status === "running" && !row.cancelRequestedAt));
    for (const id of requests) await __test.finishTransferOperation(id);
    assert.equal((await __test.listTransferOperationState()).settledOperations.length, 10);
  });
}

test("cancelling one metadata read leaves another same-target caller running", async () => {
  fixture({ noLegacy: true });
  const readMethod = "sync.projectInventory", readParams = { source: params.source };
  const requestKey = clientRequestKey(readMethod, readParams);
  const context = { method: readMethod, params: retryIdentity(readParams) };
  await __test.beginTransferOperation("read-a", "456:new", false, requestKey, context);
  await __test.beginTransferOperation("read-b", "456:new", false, requestKey, context);
  const first = __test.createTransferController({ id: "controller-a", operation: readMethod });
  const second = __test.createTransferController({ id: "controller-b", operation: readMethod });
  first.operationId = "read-a"; second.operationId = "read-b";
  try {
    const result = await __test.createLocalApiMethods()["transfers.cancel"]({ operationId: "read-a", operationInstanceId: "456:new" });
    assert.equal(result.cancelled, true);
    assert.equal(first.status, "cancelled");
    assert.equal(second.status, "running");
    const state = await __test.listTransferOperationState();
    assert.equal(state.operations.find(row => row.operationId === "read-b").status, "running");
    assert.ok(!state.operations.find(row => row.operationId === "read-b").cancelRequestedAt);
    await __test.beginTransferOperation("read-c", "456:new", false, requestKey, context);
    first.dispose(); await __test.finishTransferOperation("read-a");
    await __test.finishTransferOperation("read-c");
  } finally {
    first.dispose(); second.dispose(); await __test.finishTransferOperation("read-b");
  }
});

test("inventory API queues four new Plans behind each Worker background scan without replacing callers", async () => {
  fixture({ noLegacy: true });
  const api = __test.createLocalApiMethods(), calls = [], active = new Map();
  __test.setRemoteBatchTransport(async (target, _command, scopes, _timeout, transport) => {
    assert.equal(transport.remoteMutation, false);
    assert.equal(active.get(target.host) || 0, 0, "keep the existing per-Worker capacity limit");
    active.set(target.host, 1);
    await new Promise(setImmediate);
    calls.push({ host: target.host, scopes }); active.set(target.host, 0);
    return JSON.stringify({ files: { [scopes[0]]: { sha256: "a".repeat(64), size: 10 } } });
  });
  const requests = ["NWPU3", "NWPU5"].flatMap(host => Array.from({ length: 5 }, (_, index) => {
    const readParams = { source: { host, username: "tester", port: 22, remotePath: "/projects/example" },
      scopePaths: [index === 0 ? "work_dirs/completed" : `configs/plan-${index}.yaml`] };
    return { ...readParams, _operationId: `api-${host}-${index}`, _operationInstanceId: "456:new",
      _requestKey: clientRequestKey("sync.projectInventory", readParams) };
  }));
  try {
    const outcomes = await Promise.allSettled(requests.map(request => api["sync.projectInventory"](request)));
    assert.deepEqual(outcomes.map(row => row.status), Array(10).fill("fulfilled"));
    for (let index = 0; index < requests.length; index++) {
      assert.deepEqual(Object.keys(outcomes[index].value.files), requests[index].scopePaths);
    }
    assert.equal(calls.length, 10);
    const state = await __test.listTransferOperationState();
    assert.equal(state.operations.length, 0);
    // Scoped resource reads may retain settled receipts; none may remain active.
    assert.ok(state.settledOperations.every(row => requests.some(request => request._operationId === row.operationId)
      && row.status === "settled" && row.childCount === 0));
  } finally { __test.setRemoteBatchTransport(null); }
});

test("metadata concurrency never bypasses unknown receipts, local downloads or remote writers", async () => {
  for (const [readMethod, remoteMutation, knownContext] of [
    ["sync.downloadMappedPaths", false, true],
    ["sync.serverToServerFpsync", true, true],
    ["sync.projectInventory", true, true],
    ["sync.projectInventory", false, false],
  ]) {
    fixture({ noLegacy: true });
    const requestKey = clientRequestKey(readMethod, params);
    const context = knownContext ? { method: readMethod, params: retryIdentity(params) } : undefined;
    await __test.beginTransferOperation("owner", "456:new", remoteMutation, requestKey, context);
    await assert.rejects(__test.beginTransferOperation("blocked", "456:new", remoteMutation, requestKey, context),
      error => error.apiData?.blockedOperationId === "owner" && error.apiData?.notStarted === true);
    await __test.finishTransferOperation("owner");
  }
  const oldRead = downloadFixture({ method: "sync.projectInventory" });
  await assert.rejects(__test.beginTransferOperation("new-read", "456:new", false, oldRead.requestKey,
    { method: "sync.projectInventory", params: retryIdentity(oldRead.retryParams) }), /未确认的旧请求/);
});

test("legacy SIGTERM receipt blocks first, then proven exit permits one fresh dispatch without deleting history", async () => {
  const f = fixture();
  await assert.rejects(__test.beginTransferOperation("not-started", "456:new", true, key), error => {
    assert.equal(error.apiData.notStarted, true); assert.equal(error.apiData.blockedOperationId, "legacy-op"); return true;
  });
  assert.equal((await f.reconcile()).settled, true);
  assert.deepEqual(f.order, ["lease", "local", "source-host", "dest-host", "local", "release"]);
  const old = f.values.get(ledgerKey)[0];
  assert.match(old.reason, /SIGTERM/); assert.equal(old.recovery.originalOutcome, "outcomeUnknown");
  assert.equal(old.recovery.kind, "verified-writer-exit");
  await __test.beginTransferOperation("new-op", "456:new", true, key);
  await __test.finishTransferOperation("new-op");
  const state = await __test.listTransferOperationState();
  assert.equal(state.settledOperations.length, 2);
  __test.setTransferSettlementTestContext({ globalState: { get: (name, fallback) => f.values.get(name) || fallback }, instanceId: "789:next" });
  assert.equal((await __test.listTransferOperationState()).settledOperations[0].recovery.kind, "verified-writer-exit");
});

for (const [option, reason] of [["localBusy", /LOCAL_TRANSFER/], ["remoteBusy", /REMOTE_TRANSFER_SLOT_BUSY/],
  ["malformedProof", /INVALID_REMOTE_EXIT_PROOF/], ["leaseLost", /LEASE_LOST/], ["failPersistence", /PERSISTENCE_FAILED/]]) {
  test(`incomplete exit evidence (${option}) remains guarded and never permits replay`, async () => {
    const f = fixture({ [option]: true });
    const receipt = await f.reconcile(); assert.equal(receipt.settled, false); assert.match(receipt.reason, reason);
    await assert.rejects(__test.beginTransferOperation("new-op", "456:new", true, key), /未确认的旧请求/);
    assert.equal((await __test.listTransferOperationState()).settledOperations.length, 0);
  });
}

test("changed host, original instance, or unsupported method cannot unlock legacy evidence", async () => {
  const f = fixture();
  assert.equal((await f.reconcile({ operationInstanceId: "other:instance" })).status, "identityMismatch");
  assert.equal((await f.reconcile({ retryParams: { ...params, destination: { ...params.destination, host: "other-host" } } })).status, "identityMismatch");
  assert.equal((await f.reconcile({ retryMethod: "sync.deletePath" })).settled, false);
  assert.deepEqual(f.order, []);
});

test('explicit tar exit proof preserves bounded unobserved external SFTP evidence without argv', async () => {
  const f = fixture({ externalProof: { protocol: 'staged-tar-v1', unobservedExternalSessions: [
    { pid: 345, name: 'sftp-server', scope: 'external-session-uninspectable', argv: 'secret' },
  ] } });
  assert.equal((await f.reconcile()).settled, true);
  const proof = f.values.get(ledgerKey)[0].recovery.proofs[0];
  assert.deepEqual(proof.unobservedExternalSessions, [{ pid: 345, name: 'sftp-server', scope: 'external-session-uninspectable' }]);
  assert.doesNotMatch(JSON.stringify(proof), /secret|argv/);
  const invalid = fixture({ externalProof: { protocol: 'unknown', unobservedExternalSessions: [
    { pid: 345, name: 'sftp-server', scope: 'external-session-uninspectable' },
  ] } });
  assert.equal((await invalid.reconcile()).settled, false);
});

test("a real active remote process reports bounded endpoint identity without unlocking or exposing argv", async () => {
  const f = fixture({ processBlocker: { pid: 345, name: "python3", state: "S", scope: "target-root", command: "password=secret" } });
  const receipt = await f.reconcile();
  assert.equal(receipt.settled, false);
  assert.deepEqual(receipt.blocker, { role: "destination", pid: 345, name: "python3", state: "S", scope: "target-root" });
  assert.match(receipt.reason, /destination:dest-host pid=345 python3 state=S scope=target-root/);
  assert.doesNotMatch(JSON.stringify(receipt), /password|secret/);
  await assert.rejects(__test.beginTransferOperation("new-op", "456:new", true, key), /未确认的旧请求/);
  assert.equal((await __test.listTransferOperationState()).settledOperations.length, 0);
});

test("untrusted blocker fields cannot enter diagnostics and never count as exit evidence", async () => {
  const f = fixture({ processBlocker: { pid: "bad", name: "secret", state: "Z", scope: "anything" } });
  const receipt = await f.reconcile();
  assert.equal(receipt.settled, false); assert.equal(receipt.blocker, undefined);
  assert.match(receipt.reason, /REMOTE_TRANSFER_STILL_ACTIVE destination:dest-host/);
  assert.doesNotMatch(receipt.reason, /secret/);
});

test("an SFTP session with a target write handle still denies replay with only bounded process identity", async () => {
  const f = fixture({ processBlocker: { pid: 345, name: "sftp-server", state: "S", scope: "target-root", path: "/project/private.csv" } });
  const receipt = await f.reconcile();
  assert.equal(receipt.settled, false);
  assert.deepEqual(receipt.blocker, { role: "destination", pid: 345, name: "sftp-server", state: "S", scope: "target-root" });
  assert.doesNotMatch(JSON.stringify(receipt), /private\.csv/);
  await assert.rejects(__test.beginTransferOperation("new-op", "456:new", true, key), /未确认的旧请求/);
  assert.equal((await __test.listTransferOperationState()).settledOperations.length, 0);
});

test("live same-instance request with no child count is not proof of exit", async () => {
  const f = fixture({ noLegacy: true });
  await __test.beginTransferOperation("live-op", "456:new", true, key);
  const receipt = await f.reconcile({ operationId: "live-op", operationInstanceId: "456:new", requestKey: key });
  assert.equal(receipt.settled, false); assert.match(receipt.reason, /尚未退出/); assert.deepEqual(f.order, []);
});

test("failed start persistence never dispatches business work and can later establish an exit receipt", async () => {
  const options = { noLegacy: true, failPersistence: true }, f = fixture(options);
  await assert.rejects(__test.beginTransferOperation("failed-start", "456:new", true, key), error => error.apiData.notStarted === true);
  options.failPersistence = false;
  assert.equal((await f.reconcile({ operationId: "failed-start", operationInstanceId: "456:new" })).settled, true);
  await __test.beginTransferOperation("replacement", "456:new", true, key);
  await __test.finishTransferOperation("replacement");
});

test("same-target dispatch cannot pass while the recovered receipt is still being committed", async () => {
  const options = {}, f = fixture(options); let checked = 0;
  options.onWrite = async () => {
    checked++; await assert.rejects(__test.beginTransferOperation("early-replay", "456:new", true, key), /未确认的旧请求/);
  };
  assert.equal((await f.reconcile()).settled, true); assert.equal(checked, 1);
});

test("probe uses the packaged read-only protocol; identities do not carry credentials or file manifests", () => {
  assert.equal(key.length, 64);
  assert.equal(clientRequestKey(method, { ...params, confirm: true, relativePaths: ["one"], password: "secret" }), key);
  assert.notEqual(clientRequestKey(method, { ...params, source: { ...params.source, port: 99 } }), key);
  const command = settlementProbeCommand("/projects/example", value => "'" + value.replace(/'/g, "'\\''") + "'");
  assert.match(command, /python3 -B -c/); assert.doesNotMatch(command, /rm |kill |rsync /);
});

test("a previous service in the same PID cannot be confused with a drained current-generation request", () => {
  const current = [{ ProcessId: 123, ParentProcessId: 0, Name: "Code.exe" }];
  assert.throws(() => assertLocalProcessesIdle(current, 123, false, 123), /OWNER_STILL_ACTIVE/);
  assert.doesNotThrow(() => assertLocalProcessesIdle(current, 123, true, 123));
  assert.throws(() => assertLocalProcessesIdle([{ ProcessId: 999, ParentProcessId: 0, Name: "Code.exe" }], 999, true, 123), /OWNER_STILL_ACTIVE/);
  assert.throws(() => assertLocalProcessesIdle([{ ProcessId: 124, ParentProcessId: 123, Name: "ssh.exe" }], 123, true, 123), /LOCAL_TRANSFER/);
  assert.throws(() => assertLocalProcessesIdle([{}], 123, false, 123), /UNAVAILABLE/);
  assert.throws(() => assertLocalProcessesIdle([], 999, false, 123), /UNAVAILABLE/);
});

test("read-only remote census and stage-lock recovery safety gates", () => {
  const result = spawnSync("python", ["-B", "-X", "utf8", "test/transfer_settlement_probe_test.py"],
    { cwd: require("node:path").join(__dirname, ".."), encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
});

test("reconciliation refuses a different consuming project before any observation", async () => {
  const f = downloadFixture({ origin: { localPath: "C:/projects/example" } });
  const result = await f.reconcile({ consumerRoot: "C:/projects/other" });
  assert.equal(result.status, "identityMismatch");
  assert.deepEqual(f.order, []);
  assert.equal(f.values.get(ledgerKey)[0].status, "outcomeUnknown");
});

test("a matching fpsync file guard excludes unrelated uploads but still requires both remote proofs", async () => {
  const leaseId = "transfer:legacy-op:12345678-1234-4123-8123-123456789abc";
  const target = "/projects/example/work_dirs/run/manifest.json";
  const scope = { stage: ["dest-host:2223", "/projects/example", "lane"],
    resources: [{ server: "source-host:2222", path: target, access: "read" }, { server: "dest-host:2223", path: target }] };
  const lease = { leaseId, processId: 123, pluginId: "simple-local.simple-sftp", pendingTransfer: true,
    resources: scope.resources.map(({ server, path, access }) => ({ server, project: "/projects/example", target: path, access })) };
  const base = { resourceLeaseKeys: [leaseId], scope, records: [lease] };
  const exact = { ...base, expectedPaths: scope.resources.map(r => [r.server, target, undefined]) };
  const f = fixture(exact);
  assert.equal((await f.reconcile()).settled, true);
  assert.deepEqual(f.order, ["lease", "local", "source-host", "dest-host", "local", "settle:" + leaseId, "release"]);
  const busy = fixture({ ...exact, remoteBusy: true });
  assert.equal((await busy.reconcile()).settled, false);
  assert.deepEqual(busy.values.get(ledgerKey)[0].resourceLeaseKeys, [leaseId]);
  for (const change of [{ processId: 888 }, { resources: lease.resources.slice(1) },
    { resources: [lease.resources[0], { ...lease.resources[1], target: target + ".different" }] }]) {
    const mismatch = fixture({ ...base, records: [{ ...lease, ...change }] });
    assert.equal((await mismatch.reconcile()).reason, "TRANSFER_SCOPE_MISMATCH");
    assert.deepEqual(mismatch.order, []);
  }
  const old = fixture({ ...base, records: [] });
  assert.equal((await old.reconcile()).settled, true);
});

test("upload.files reconciles one proven original writer, never infers upload success", async () => {
  const operationId = "old-upload", operationInstanceId = "123:old";
  const leaseId = "transfer:old-upload:12345678-1234-4123-8123-123456789abc";
  const endpoint = { ...params.destination, projectBoundTarget: true, sshBinding: { alias: "dest-host", requestedUser: "tester",
    requestedPort: 2223, hostname: "dest-host", user: "tester", port: 2223, authentication: [] } };
  const root = endpoint.remotePath, server = "dest-host:2223", file = root + "/config.yaml";
  const consumerRoot = "C:/project";
  const digest = require("node:crypto").createHash("sha256").update(JSON.stringify(["config.yaml"])).digest("hex");
  const scope = { stage: [server, root, "upload-files:" + digest], resources: [{ server, path: file }] };
  for (const scenario of ["changed", "busy", "missing", "wrong-protocol", "runtime", "plain", "legacy-ambiguous"]) {
    const origin = scenario === "runtime" ? { method: "upload.files", localPath: consumerRoot, ...endpoint }
      : { method: "upload.files", consumerRoot, targets: [endpoint] };
    if (scenario === "legacy-ambiguous") origin.targets = [{host:endpoint.host, username:endpoint.username, port:endpoint.port, remotePath:root}];
    const row = { operationId, operationInstanceId, requestKey: key, origin, status: "outcomeUnknown", remoteMutation: true,
      transferScope: scope, resourceLeaseKeys: [leaseId] };
    const values = new Map([[ledgerKey, [row]]]);
    const lease = { leaseId, pendingTransfer: true, pluginId: "simple-local.simple-sftp", actionType: "上传指定文件",
      processId: 123, consumerRoot, resources: [{ server, project: root, target: scenario === "changed" ? root : file },
        { server: "local", project: consumerRoot, target: consumerRoot + "/config.yaml", access: "read" }] };
    const steps = [];
    __test.setTransferSettlementTestContext({ globalState: { get: name => values.get(name), update: async (name, value) => values.set(name, structuredClone(value)) },
      instanceId: "456:new", recoveryHooks: {
        async inspect() { return { records: scenario === "missing" ? [] : [lease] }; },
        async localProof() { steps.push("local"); },
        async acquire(resources) { assert.deepEqual(resources, lease.resources); return { async assertHeld() {}, async release() {} }; },
        async resolvePendingTransfer(k, id) { assert.equal(k, leaseId); assert.equal(id, operationId); steps.push("release"); },
      } });
    __test.setRemoteBatchTransport(async (target, command, paths, timeout, options) => {
      assert.equal(options.exitProbe, true); assert.equal(options.remoteMutation, false); assert.equal(target.host, endpoint.host);
      assert.match(command, /upload-tar-v1/); steps.push("remote");
      return JSON.stringify({ idle: scenario !== "busy", root, inspectedProcesses: 5, inspectedLocks: 2,
        protocol: scenario === "wrong-protocol" ? "staged-tar-v1" : "upload-tar-v1" });
    });
    const rpc = __test.createLocalApiMethods()["transfers.reconcile"];
    const args = { operationId, operationInstanceId, consumerRoot };
    assert.equal((await rpc({ ...args, retryParams: {} })).settled, false);
    assert.equal((await rpc({ ...args, consumerRoot: "C:/other" })).settled, false);
    assert.deepEqual(steps, []);
    const result = await rpc(args);
    const expected = ["plain", "runtime"].includes(scenario);
    if (scenario === "legacy-ambiguous") { assert.match(result.reason, /UPLOAD_ENDPOINT_UNKNOWN/); assert.deepEqual(steps, []); }
    assert.equal(result.settled, expected, scenario + ": " + result.reason);
    if (expected) {
      assert.deepEqual(steps, ["local", "remote", "local", "release"]);
      const proof = values.get(ledgerKey)[0].recovery;
      assert.equal(proof.originalOutcome, "outcomeUnknown"); assert.equal(proof.proofs.length, 1);
      assert.equal(proof.proofs[0].protocol, "upload-tar-v1");
    } else {
      assert.ok(!steps.includes("release")); assert.deepEqual(values.get(ledgerKey)[0].resourceLeaseKeys, [leaseId]);
    }
  }
});

test("an inherited inventory key can be retired without replaying or rewriting the parent upload", async () => {
  const operationId = "upload-before-inventory", operationInstanceId = "123:2026-01-01T00:00:00.000Z";
  const consumerRoot = "C:/project", key = "transfer:" + operationId + ":1a51d7a4-3c6c-487d-9d59-71e31a0ce388";
  for (const state of ["exited", "unknown-key", "live", "other-root", "wrong-instance", "duplicate", "missing-scope"]) {
    const old = { operationId, operationInstanceId, status: "settled", remoteMutation: true,
      startedAt: new Date(Date.now() - 1000).toISOString(), settledAt: new Date().toISOString(),
      resourceLeaseKeys: [key], origin: { method: "upload.files", consumerRoot, targets: [params.destination] } };
    let saved = [structuredClone(old)];
    if (state === "duplicate") saved.push({ ...old, operationId: "other" });
    const calls = [];
    __test.setTransferSettlementTestContext({ instanceId: "456:new", globalState: {
      get: (name, fallback) => name === ledgerKey ? saved : fallback,
      async update(_name, value) { saved = structuredClone(value); },
    }, recoveryHooks: {
      async localProof(instance, current) {
        assert.equal(instance, operationInstanceId); assert.equal(current, false);
        if (state === "live" && calls.length) throw Error("transport still running");
        calls.push("idle");
      },
      async settleExitedInventory(readKey, receipt, verify) {
        assert.equal(readKey, key); assert.equal(receipt.settledAt, old.settledAt);
        await verify();
        if (state === "unknown-key") throw Error("unproven reservation");
        calls.push("inventory");
        return true;
      },
      async resolvePendingTransfer() { calls.push("writer"); throw Error("never release a writer"); }
    } });
    const args = { operationId, operationInstanceId, consumerRoot };
    if (state === "other-root") args.consumerRoot = "C:/another";
    if (state === "missing-scope") delete args.consumerRoot;
    if (state === "wrong-instance") args.operationInstanceId = "999:new";
    const result = await __test.createLocalApiMethods()["transfers.reconcile"](args);
    assert.equal(result.settled, state === "exited", state + ": " + result.reason);
    assert.ok(!calls.includes("writer"));
    if (state === "exited") assert.deepEqual(calls, ["idle", "idle", "inventory"]);
    else assert.ok(!calls.includes("inventory"));
    assert.equal(saved[0].settledAt, old.settledAt);
    assert.equal(saved[0].status, old.status);
    assert.equal(saved[0].recovery, undefined);
    assert.deepEqual(saved[0].resourceLeaseKeys, state === "exited" ? [] : [key]);
  }
});

test("verified transfer exit releases only its original resource registrations", async () => {
  const key='transfer:legacy-op:12345678-1234-4123-8123-123456789abc';
  const settled=fixture({resourceLeaseKeys:[key],settled:true});
  for(const mismatch of [{requestKey:'wrong'}, {retryMethod:'sync.other'},
    {retryParams:{...params,destination:{...params.destination,host:'different'}}}]) {
    assert.equal((await settled.reconcile(mismatch)).status,'identityMismatch');
    assert.deepEqual(settled.order,[]);assert.deepEqual(settled.values.get(ledgerKey)[0].resourceLeaseKeys,[key]);
  }
  assert.equal((await settled.reconcile()).settled,true);assert.deepEqual(settled.order,['settle:'+key]);
  const f=fixture({resourceLeaseKeys:[key]});
  const result=await f.reconcile();
  assert.equal(result.settled,true);assert.ok(f.order.includes('settle:'+key));
  const row=f.values.get(ledgerKey).find(item=>item.operationId==='legacy-op');
  assert.deepEqual(row.resourceLeaseKeys,[]);assert.equal(row.recovery.kind,'verified-writer-exit');
  const failed=fixture({resourceLeaseKeys:[key],releaseFailure:true});
  assert.equal((await failed.reconcile()).status,'outcomeUnknown');
  assert.deepEqual(failed.values.get(ledgerKey)[0].resourceLeaseKeys,[key]);
});
