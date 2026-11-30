"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
test("completed parent retains its exit fact while discarding paths and recovery payload", async () => {
  const root = path.resolve("fake-project"), node = { kind: "remote", root: "/root", host: "worker", sshBinding: { hostname: "host" } };
  const baseline = { token: "a".repeat(48), digest: "digest", operationId: "op", consumerRoot: root, node, rootIdentity: { path: "/root" },
    action: "delete", authorizationMode: "confirmed_paths", isolationParentCleanup: true, confirmations: 2,
    targets: [{ relativePath: "out", type: "directory" }], artifactSnapshotToken: "snapshot", recoverySshBinding: { hostname: "host" } };
  let stored = JSON.stringify(baseline);
  const fakeFs = { async mkdir() {}, async lstat() { return { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700 }; },
    async readFile() { return stored; } };
  const moduleContext = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../cleanup-file-api.js"), "utf8");
  vm.runInNewContext(source, { module: moduleContext, exports: moduleContext.exports, process, Buffer, console, setTimeout, clearTimeout,
    require(name) {
      if (name === "node:fs/promises") return fakeFs;
      if (name === "./state-store") return { atomicWriteText: async (_file, value, options) => { await options.beforeRename(); stored = value; } };
      return require(name);
    } });
  const api = new moduleContext.exports.CleanupFileApi({ storageRoot: "unused", transport: async () => {},
    ledgerLease: async () => ({ assertHeld: async () => {}, release: async () => {} }) });
  const row = structuredClone(baseline);
  row.parentOutcome = "completed"; row.isolationParentsCompleted = true;
  row.parentReceipt = { operationId: row.operationId, action: "prune-isolation-parents", phase: "completed", exitCode: 0 };
  api.ledgerBaselines.set(row, structuredClone(baseline));
  api.previews.set("snapshot", { targets: ["private path"] });
  await api.save(row);
  const durable = JSON.parse(stored);
  assert.equal(durable.parentReceipt.exitCode, 0);
  assert.equal(durable.node.sshBinding, undefined);
  assert.equal(durable.recoverySshBinding, undefined);
  assert.equal(durable.targets, undefined);
  assert.equal(durable.artifactSnapshotToken, undefined);
  assert.equal(api.previews.has("snapshot"), false);
});
