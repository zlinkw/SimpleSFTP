"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeResourceTarget, resourceTargetsConflict } = require("../resource-operation-lease");
const { retryIdentity } = require("../transfer-settlement");

test("a branch cannot treat an unresolved old endpoint as an independent overlapping target", () => {
  const make = (server, target, resolved = false) => normalizeResourceTarget({
    server, project: "/projects", target, endpointResolved: resolved,
  });
  const current = make("worker.example:2222", "/projects/a/output", true);
  const unknown = make("old-alias:22", "/projects/a");
  assert.equal(resourceTargetsConflict([current], [unknown], true), true);
  assert.equal(resourceTargetsConflict([unknown], [current], true), false);
  assert.equal(resourceTargetsConflict([current], [make("old-alias:22", "/projects/b")], true), false);
  assert.equal(resourceTargetsConflict([current], [make("different.example:2222", "/projects/a", true)], true), false);
  assert.equal(resourceTargetsConflict([current], [unknown], false), false);
});

test("transfer recovery retains digests but rejects raw authentication values", () => {
  const sshBinding = { alias: "worker", requestedUser: "", requestedPort: 22, hostname: "host.example",
    user: "research", port: 2222, authentication: [["identityfile", "a".repeat(64)]] };
  const target = { host: "worker", sshBinding, taskObservationSocket: "/tmp/tmux-1/custom" };
  assert.deepEqual(retryIdentity({ source: target }).source.sshBinding, sshBinding);
  assert.equal(retryIdentity({ source: target }).source.taskObservationSocket, target.taskObservationSocket);
  assert.throws(() => retryIdentity({ source: { ...target, sshBinding: { ...sshBinding, authentication: [["identityfile", "secret"]] } } }), /INVALID_TRANSFER_IDENTITY/);
});
