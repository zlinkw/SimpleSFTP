const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const { guardedRemoteWrite, script } = require("../remote-transfer-admission");

test("confirmed upload keeps its exact target and task observation socket", () => {
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const start = source.indexOf("function assertTransferTargetUnchanged("), end = source.indexOf("\nfunction firstNonEmpty(", start);
  assert.ok(start >= 0 && end > start);
  const section = source.slice(start, end);
  assert.equal(section.split("function assertTransferTargetUnchanged(").length - 1, 1);
  const check = vm.runInNewContext(section + "\nassertTransferTargetUnchanged");
  const expected = { host: "worker", port: 22, username: "user", remotePath: "/p", taskObservationRoot: "/p",
    taskObservationSocket: "/tmp/tmux-a", projectBoundTarget: true, sshBinding: { host: "worker" }, taskObservationRoots: ["/p"] };
  const actual = { ...expected, taskObservationRoots: ["/q"] }; check(expected, actual);
  assert.deepEqual(Array.from(actual.taskObservationRoots), ["/p", "/q"]);
  for (const [key, value] of Object.entries({ host: "other", port: 23, username: "other", remotePath: "/q",
    taskObservationRoot: "/q", taskObservationSocket: "/tmp/tmux-b", projectBoundTarget: false, sshBinding: { host: "other" } }))
    assert.throws(() => check(expected, { ...expected, [key]: value }), /变化/);
});

test("root attributes limit unknown task admission to the associated scope", () => {
  const fixture = path.join(__dirname, "remoteTransferAdmission.fixture.py");
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", fixture, "--root-association"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
  assert.match(result.stdout, /root association cases passed/);
});

test("transfer header preserves exact Unicode paths and leaves following binary bytes untouched", () => {
  const values = ["/project", ["模型/a.bin", "src/a.py"], "op-1", "instance-1", "tar -xf -"];
  const frame = guardedRemoteWrite(...values, text => "'" + text.replace(/'/g, "'\\''") + "'");
  const binary = Buffer.from([0, 255, 1, 10, 0]);
  const stream = Buffer.concat([frame.header, binary]);
  const length = Number.parseInt(stream.subarray(0, 16).toString("ascii"), 16);
  assert.deepEqual(JSON.parse(stream.subarray(16, 16 + length).toString("utf8")), [...values, false, [], [], true, null]);
  assert.deepEqual(stream.subarray(16 + length), binary);
  assert.match(frame.command, /^python3 -c /);
  const packed = frame.command.match(/ '([A-Za-z0-9+/]+=*)'$/)[1];
  assert.equal(require("node:zlib").inflateSync(Buffer.from(packed, "base64")).toString("utf8"), script);
  const bound = guardedRemoteWrite(...values, text => "'" + text.replace(/'/g, "'\\''") + "'", true);
  assert.equal(JSON.parse(bound.header.subarray(16).toString("utf8"))[5], true);
  const owners = [{ operationId: "old", instanceId: "old-instance" }];
  const takeover = guardedRemoteWrite(...values, text => text, true, ["/project"], owners, true, "/tmp/tmux-1/default");
  assert.deepEqual(JSON.parse(takeover.header.subarray(16).toString("utf8"))[7], owners);
  assert.equal(JSON.parse(takeover.header.subarray(16).toString("utf8"))[9], "/tmp/tmux-1/default");
});

test("server copy capability excludes delete-only and routes copy through fpsync", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const capabilityStart = source.indexOf("const API_METHOD_CAPABILITIES = ");
  const capabilityEnd = source.indexOf("\nconst FPSYNC_PARALLEL_STREAMS", capabilityStart);
  assert.ok(capabilityStart >= 0 && capabilityEnd > capabilityStart);
  const capabilities = vm.runInNewContext(source.slice(capabilityStart, capabilityEnd) + "\nAPI_METHOD_CAPABILITIES", { FPSYNC_MAX_BATCH_BYTES: 512 * 1024 * 1024 });
  assert.equal(capabilities["sync.serverToServer"].taskTransferAdmissionCopyOnly, 1);
  assert.equal(capabilities["sync.serverToServer"].taskTransferAdmission, undefined);
  const start = source.indexOf("async function syncServerToServer("), end = source.indexOf("\nconst BATCH_HASH_QUIET_SECONDS", start);
  assert.ok(start >= 0 && end > start);
  let copied;
  const run = vm.runInNewContext(source.slice(start, end) + "\nsyncServerToServer", {
    directSyncTarget: value => value, directSyncRelativePath: value => value,
    syncServerToServerFpsync: async options => { copied = options; return { ok: true }; },
    deleteProjectPath: () => { throw Error("unexpected delete"); },
  });
  const result = await run({ source: { host: "a", port: 22, remotePath: "/a" }, destination: { host: "b", port: 22, remotePath: "/b" },
    relativePath: "work/a", confirm: true, pathConfirmed: true });
  assert.equal(result.ok, true);
  assert.deepEqual(Array.from(copied.relativePaths), ["work/a"]);
  assert.notEqual(copied.deleteOnly, true);
});

test("remote task checks distinguish live overlap, independent paths and unsupported queued tasks", () => {
  const fixture = path.join(__dirname, "remoteTransferAdmission.fixture.py");
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", fixture],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
  assert.match(result.stdout, /transfer admission scope cases passed/);
});
