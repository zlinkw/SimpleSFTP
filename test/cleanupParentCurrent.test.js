"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CleanupFileApi } = require("../cleanup-file-api.js");

test("missing targets keep their type and empty-parent review checks current facts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-parent-current-"));
  const result = spawnSync("python", ["-B", "-X", "utf8", path.join(__dirname, "cleanupVerifyAbsent.fixture.py"), root],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).targets, [{ relativePath: "missing", type: "file", status: "gone" }]);
});

test("checking and settling a restored file use the recorded action, never a caller override", async () => {
  const row = { token: "t", operationId: "op", digest: "d", confirmations: 1, node: { kind: "local", root: "/project" },
    action: "restore", targets: [{relativePath: "clean_dir/x", destination: "x", type: "file"}],
    states: ["completed"], receipts: [{phase: "completed"}] };
  const api = new CleanupFileApi({ storageRoot: "unused", activity: async () => ({}), lease: async (_node, _targets, run) => run() });
  api.read = async () => row;
  const seen = [];
  api.checkedForRow = async (current, request) => {
    assert.equal(current, row);
    seen.push([request.action, request.settledAction]);
    return {ok:true};
  };
  const params = {token:"t", digest:"d", index:0, settledAction:"delete"};
  await api.check(params);
  await api.verify(params);
  assert.equal((await api.settle(params)).state, "completed");
  row.action = "move";
  await api.verify({...params, settledAction:"restore"});
  assert.deepEqual(seen, [["check","restore"], ["verify","restore"], ["verify","restore"], ["verify","move"]]);
});

test("parent execution binds its receipt to the preview operation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-receipt-"));
  const row = { token: "t", operationId: "op", digest: "d", confirmations: 2, consumerRoot: root, node: { kind: "local", root },
    localControlSpec: {observed:{programs:[]}},
    rootIdentity: { root }, targets: [{ relativePath: "parent", absolutePath: path.join(root, "parent") }], destinations: [], states: ["pending"], expiresAt: Date.now() + 60000 };
  const api = new CleanupFileApi({ storageRoot: "unused", activity: async () => ({}), lease: async (_node, _targets, run) => run(),
    transport: async request => {
      assert.equal(request.operationId, "op");
      return { ok: true, state: "completed", rootIdentity: row.rootIdentity, receipt: { operationId: request.operationId, action: "prune-isolation-parents", phase: "completed" } };
    } });
  api.save = async () => {};
  await assert.rejects(api.executeIsolationParents(row, { index: 0, digest: "d" }), {code:"HUMAN_REVIEW_REQUIRED"});
  // Isolate receipt binding from the separate native review and control-root tests.
  api.assertHumanReviewGroup = async frozen => { assert.equal(frozen, row); };
  api.prepareLocalControl = async spec => { assert.equal(spec, row.localControlSpec); return {path:"fixture-control"}; };
  const result = await api.executeIsolationParents(row, { index: 0, digest: "d" });
  assert.equal(result.receipt.operationId, "op");
});
