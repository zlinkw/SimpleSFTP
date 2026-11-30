"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { CleanupFileApi } = require("../cleanup-file-api");
const { ResourceOperationLeaseManager } = require("../resource-operation-lease");

test("ledger admission and stale writes preserve another window's state", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-concurrency-"));
  let now = Date.now();
  const manager = name => new ResourceOperationLeaseManager({ leasePath: path.join(root, "leases"), windowId: name,
    ttlMs: 100, heartbeatMs: 0, now: () => now, ownerAlive: () => true });
  const a = manager("ledger-window-a"), b = manager("ledger-window-b");
  const leaseInput = file => ({ pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + root,
    hostProjectPath: root, actionType: "cleanup-ledger-write", strictLedger: true,
    resources: [{ server: "cleanup-ledger", project: root, target: file, targetType: "file" }] });
  const api = owner => new CleanupFileApi({ storageRoot: root, ledgerLease: (_, file) => owner.acquire(leaseInput(file)) });
  const first = api(a), second = api(b), token = "a".repeat(48);
  const preview = { token, consumerRoot: root, digest: "digest", action: "delete", authorizationMode: "confirmed_paths",
    confirmations: 2, node: { kind: "local", root }, targets: [{ absolutePath: path.join(root, "target"), type: "file", device: "1", inode: "2",
      fingerprint: "frozen", inventory: [{ path: "" }] }],
    states: ["pending"], batchExecuting: false };
  first.previews.set(token, preview);
  const initial = await first.read(token, root);
  await first.save(initial);
  const stale = await first.read(token, root);
  const fresh = await second.read(token, root);
  assert.equal(stale.targets[0].fingerprint, "frozen");
  assert.equal(fresh.targets[0].fingerprint, undefined);
  fresh.batchExecuting = true;
  await second.save(fresh);
  stale.batchExecuting = true;
  await assert.rejects(first.save(stale), { code: "CLEANUP_LEDGER_CHANGED" });
  assert.equal((await first.read(token, root)).batchExecuting, true);
  const observation = await first.read(token, root), failure = await second.read(token, root);
  failure.failureLogError = true;
  await second.save(failure);
  observation.statusQueryError = "OBSERVATION_UNAVAILABLE";
  await first.save(observation);
  const merged = await second.read(token, root);
  assert.equal(merged.failureLogError, true);
  assert.equal(merged.statusQueryError, "OBSERVATION_UNAVAILABLE");
  const staleState = await first.read(token, root), retired = await second.read(token, root);
  retired.targets = [{ missing: true, retiredAbsent: true }];
  await second.save(retired);
  assert.equal((await first.read(token, root)).targets[0].fingerprint, undefined);
  staleState.states = ["completed"];
  await assert.rejects(first.save(staleState), { code: "CLEANUP_LEDGER_CHANGED" });

  const file = path.join(root, "independent.json");
  const held = await a.acquire(leaseInput(file));
  now += 1000;
  await assert.rejects(b.acquire(leaseInput(file)), { code: "RESOURCE_CONFLICT" });
  const independent = await b.acquire(leaseInput(path.join(root, "another.json")));
  await independent.release();
  await held.assertHeld();
  await held.release();
});

test("an isolation admission cannot overwrite another window's accepted request", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-isolation-ledger-"));
  const manager = name => new ResourceOperationLeaseManager({ leasePath: path.join(root, "leases"), windowId: name,
    heartbeatMs: 0, ownerAlive: () => true });
  const api = owner => new CleanupFileApi({ storageRoot: root, ledgerLease: (_, file) => owner.acquire({
    pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + root, hostProjectPath: root,
    actionType: "cleanup-ledger-write", strictLedger: true,
    resources: [{ server: "cleanup-ledger", project: root, target: file, targetType: "file" }] }) });
  const first = api(manager("first")), second = api(manager("second")), token = "b".repeat(48);
  const preview = { token, consumerRoot: root, digest: "digest", operationId: "operation", action: "isolate",
    node: { kind: "local", root }, rootIdentity: { path: root }, targets: [], states: [] };
  first.previews.set(token, preview); await first.save(await first.read(token, root));
  const a = await first.read(token, root), b = await second.read(token, root);
  a.isolatedDelete = { phase: "accepted", operationId: "operation", parentCleanupToken: "first-review" };
  b.isolatedDelete = { phase: "accepted", operationId: "operation", parentCleanupToken: "second-review" };
  await first.saveIsolatedDelete(a, null);
  await assert.rejects(second.saveIsolatedDelete(b, null), { code: "CLEANUP_INPUT_CHANGED" });
  assert.equal((await second.read(token, root)).isolatedDelete.parentCleanupToken, "first-review");
});

test("a lost ledger lease refuses the final state-file rename", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-lost-")), token = "c".repeat(48);
  let checks = 0;
  const api = new CleanupFileApi({ storageRoot: root, ledgerLease: async () => ({
    assertHeld: async () => { if (++checks === 3) throw Object.assign(Error("lease lost"), { code: "EBUSY" }); }, release: async () => {} }) });
  api.previews.set(token, { token, consumerRoot: root, digest: "digest", action: "isolate",
    node: { kind: "local", root }, rootIdentity: { path: root }, targets: [], states: [] });
  await assert.rejects(api.save(await api.read(token, root)), /lease lost/);
  assert.equal(checks, 3);
  const directory = path.join(root, "simple_cluster", "state", "simple-sftp", "cleanup-operations");
  await assert.rejects(fs.stat(path.join(directory, token + ".json")), { code: "ENOENT" });
  assert.equal((await fs.stat(path.join(directory, token + ".json.writing"))).isFile(), true);
});

test("ledger admission is scoped to the exact record", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-admission-"));
  const manager = (windowId, namespace) => new ResourceOperationLeaseManager({ leasePath: path.join(root, namespace), windowId,
    heartbeatMs: 0, ownerAlive: () => true });
  const first = manager("first", "a"), second = manager("second", "a"), independentManager = manager("other", "b"), ordinaryManager = manager("ordinary", "global");
  const target = name => ({ server: "cleanup-ledger", project: root, target: path.join(root, name), targetType: "file" });
  const input = name => ({ pluginId: "test", workspaceUri: root, hostProjectPath: root, actionType: "ledger",
    strictLedger: true, resources: [target(name)] });
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const hold = first.admission(async () => { entered(); await new Promise(resolve => { release = resolve; }); }, undefined, true);
  await ready;
  try {
    await assert.rejects(second.acquire(input("a")), { code: "CLEANUP_LEDGER_BUSY" });
    const independent = await independentManager.acquire(input("b")); await independent.release();
    const ordinary = await ordinaryManager.acquire({ pluginId: "test", workspaceUri: root, hostProjectPath: root,
      actionType: "ordinary", resources: [{ server: "local", project: root, target: path.join(root, "other") }] });
    await ordinary.release();
  } finally { release(); await hold; }
  const ordinaryReady = new Promise(resolve => { entered = resolve; });
  const ordinaryHold = ordinaryManager.admission(async () => { entered(); await new Promise(resolve => { release = resolve; }); });
  await ordinaryReady;
  try { const independent = await second.acquire(input("a")); await independent.release(); }
  finally { release(); await ordinaryHold; }
});

test("expired strict owners require exit evidence and an unchanged record", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-owner-proof-"));
  let now = Date.now(), answer = "alive", probeHeldAdmission = false;
  const common = { leasePath: path.join(root, "leases"), heartbeatMs: 0, ttlMs: 100, now: () => now };
  const first = new ResourceOperationLeaseManager({ ...common, windowId: "old", processId: 100001 });
  const second = new ResourceOperationLeaseManager({ ...common, windowId: "new", processId: 100002,
    strictOwnerProbe: async () => { probeHeldAdmission ||= second.state.registry.choosing || second.state.registry.ticket > 0;
      if (answer === "error") throw Error("probe failed");
      if (answer === "changed") { first.state.registry.leases[0].leaseId = "replacement"; await first.write(); return "gone"; }
      return answer; } });
  const input = { pluginId: "test", workspaceUri: root, hostProjectPath: root, actionType: "ledger", strictLedger: true,
    resources: [{ server: "cleanup-ledger", project: root, target: path.join(root, "record"), targetType: "file" }] };
  await first.acquire(input); now += 1000;
  for (answer of ["alive", "unknown", "error", "changed"]) await assert.rejects(second.acquire(input), { code: "RESOURCE_CONFLICT" });
  answer = "gone";
  const recovered = await second.acquire(input); await recovered.release();
  assert.equal(probeHeldAdmission, false);
});

test("an expired admission ticket is retained until owner exit is proven", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-ticket-proof-"));
  let answer = "unknown", probeHeldAdmission = false;
  const common = { leasePath: path.join(root, "leases"), heartbeatMs: 0 };
  const first = new ResourceOperationLeaseManager({ ...common, windowId: "old-ticket", processId: 100001 });
  const second = new ResourceOperationLeaseManager({ ...common, windowId: "new-ticket", processId: 100002,
    strictOwnerProbe: async () => { probeHeldAdmission ||= second.state.registry.choosing || second.state.registry.ticket > 0;
      if (answer === "changed") { first.state.registry.ticket = 2; await first.write(true); return "gone"; } return answer; } });
  const target = { server: "cleanup-ledger", project: root, target: path.join(root, "record"), targetType: "file" };
  Object.assign(first.state.registry, { choosing: false, ticket: 1, strictAdmission: true,
    admissionExpiresAt: 1 });
  await first.write();
  const input = { pluginId: "test", workspaceUri: root, hostProjectPath: root, actionType: "ledger", strictLedger: true, resources: [target] };
  await assert.rejects(second.acquire(input), { code: "CLEANUP_LEDGER_BUSY" });
  answer = "changed";
  await assert.rejects(second.acquire(input), { code: "CLEANUP_LEDGER_BUSY" });
  answer = "gone";
  const recovered = await second.acquire(input); await recovered.release();
  assert.equal(probeHeldAdmission, false);
});

test("strict ledger admission does not probe idle PIDs with signals", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-no-signal-"));
  const common = { leasePath: path.join(root, "leases"), heartbeatMs: 0 };
  const idle = new ResourceOperationLeaseManager({ ...common, windowId: "idle", processId: 100001 });
  await idle.write(true);
  const next = new ResourceOperationLeaseManager({ ...common, windowId: "next", processId: 100002 });
  const original = process.kill;
  let calls = 0;
  process.kill = () => { calls++; throw Error("unexpected PID signal"); };
  try {
    const lease = await next.acquire({ pluginId: "test", workspaceUri: root, hostProjectPath: root, actionType: "ledger", strictLedger: true,
      resources: [{ server: "cleanup-ledger", project: root, target: path.join(root, "record"), targetType: "file" }] });
    await lease.release();
    assert.equal(calls, 0);
  } finally { process.kill = original; }
});

test("a damaged owner blocks only its own ledger namespace", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-isolation-"));
  const manager = (windowId, namespace) => new ResourceOperationLeaseManager({ leasePath: path.join(root, namespace), windowId, heartbeatMs: 0 });
  const damaged = manager("damaged", "a"), same = manager("same", "a"), other = manager("other", "b"), ordinary = manager("ordinary", "global");
  await fs.mkdir(damaged.directory, { recursive: true }); await fs.writeFile(damaged.file, "invalid", "utf8");
  const input = name => ({ pluginId: "test", workspaceUri: root, hostProjectPath: root, actionType: "ledger", strictLedger: true,
    resources: [{ server: "cleanup-ledger", project: root, target: path.join(root, name), targetType: "file" }] });
  await assert.rejects(same.acquire(input("a")), { code: "RESOURCE_LEASE_OWNER_UNKNOWN" });
  const isolated = await other.acquire(input("b")); await isolated.release();
  const normal = await ordinary.acquire({ pluginId: "test", workspaceUri: root, hostProjectPath: root,
    actionType: "ordinary", resources: [{ server: "local", project: root, target: path.join(root, "other") }] });
  await normal.release();
});

test("Windows owner probe distinguishes a live fixture from its exit", { skip: process.platform !== "win32" }, async () => {
  const { spawn } = require("node:child_process"), { once } = require("node:events");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-ledger-owner-platform-"));
  const manager = new ResourceOperationLeaseManager({ leasePath: path.join(root, "leases"), windowId: "probe", heartbeatMs: 0 });
  const child = spawn("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::In.ReadLine() | Out-Null"],
    { windowsHide: true, timeout: 10000, stdio: ["pipe", "ignore", "ignore"] });
  await once(child, "spawn");
  const exited = once(child, "exit");
  try { assert.equal(await manager.strictOwnerGone({ processId: child.pid }, new Map()), false); }
  finally { child.stdin.end(); }
  const [code] = await exited; assert.equal(code, 0);
  assert.equal(await manager.strictOwnerGone({ processId: child.pid }, new Map()), true);
});
