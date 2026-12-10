"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), { spawnSync } = require("node:child_process");
test("Python accepts actual Node program identities and rejects replacements", () => {
  const binding = ["cleanup-local-manager.py", "cleanup-files.py"].map(name => {
    const file = path.resolve(__dirname, "..", name), info = fs.lstatSync(file, { bigint: true });
    return { path: file, device: String(info.dev), inode: String(info.ino),
      sha256: require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
  });
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localCleanupManager.fixture.py"), "programs"],
    { input: JSON.stringify(binding), encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["accepted", "RUNTIME_PROGRAM_CHANGED", "RUNTIME_PROGRAM_CHANGED", "RUNTIME_PROGRAM_CHANGED"]);
});
test("rejected program binding records a failure without launching the child", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localCleanupManager.fixture.py"), "program-changed"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(value.events, ["open", "published"]);
  assert.equal(value.exitCode, 1);
  assert.equal(value.receipt.exitCode, 1);
  assert.equal(value.receipt.notStarted, true);
});
test("manager publishes the real child exit only after it returns", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localCleanupManager.fixture.py")],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(value.events, ["child-exited", "open", "published"]);
  assert.equal(value.exitCode, 3);
  assert.equal(value.receipt.exitCode, 3);
  assert.equal(value.receipt.operationId, "cleanup-" + "a".repeat(32));
});
test("an unknown child result publishes no exit record", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localCleanupManager.fixture.py"), "unknown"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(value.events, ["child-unknown"]);
  assert.equal(value.receipt, null);
});
test("POSIX manager links the exit record without overwriting a winner", () => {
  for (const exists of [false, true]) {
    const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localCleanupManager.fixture.py"), "posix", ...(exists ? ["exists"] : [])],
      { encoding: "utf8", timeout: 10000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const value = JSON.parse(result.stdout);
    assert.deepEqual(value.events, ["child-exited", "open", exists ? "exists" : "linked"]);
    assert.equal(value.exitCode, exists ? null : 3);
    assert.equal(value.receipt.exitCode, 3);
  }
});
test("Windows parent cleanup does not require a tmux pane", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localIsolationParents.fixture.py")],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).receipt.phase, "completed");
});
test("Windows parent verification accepts the same path with different case", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localIsolationParents.fixture.py"), "parent"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).child, "./file.txt");
});
test("a directory absent during review cannot be deleted if it later appears", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localIsolationParents.fixture.py"), "future"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).error, "PREVIEW_CHANGED");
});
test("replacement preview excludes directories that are absent now", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "localIsolationParents.fixture.py"), "inspect"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).targets, []);
});
test("cancelling the caller cannot kill an accepted local cleanup manager", () => {
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const start = source.indexOf("function watchTransferProcess(");
  const end = source.indexOf("\nconst remoteRuntimePrograms", start);
  assert.ok(start >= 0 && end > start);
  let cancel, killed = false;
  const parent = { onCancel(fn) { cancel = fn; return { dispose() {} }; }, updateProgress() {} };
  const watch = vm.runInNewContext("(" + source.slice(start, end) + ")", {
    transferContext: { getStore: () => parent }, currentApiRequestContext: () => undefined,
    trackTransferResource() {}, ProgressInactivity: class { update() {} dispose() {} },
  });
  const child = { pid: 1, kill() { killed = true; }, stderr: { on() {}, off() {} }, once() {} };
  watch(child, () => {}, true, [], true, { preserveExecutor: true });
  if (cancel) cancel("cancelled");
  assert.equal(killed, false);
});
test("reloaded observer requires the same exit identity and fresh absence", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const start = source.indexOf("async function observeLocalFastExit(");
  const end = source.indexOf("\nasync function cleanupFileTransport(", start);
  assert.ok(start >= 0 && end > start);
  const control = { path: "C:\\control", device: "1" }, root = { path: "C:\\project", device: "2" };
  const request = { node: { kind: "local", root: root.path }, root: root.path, rootIdentity: root,
    controlRootIdentity: control, operationId: "cleanup-" + "a".repeat(32), cleanupDigest: "b".repeat(64), entries: [{ relativePath: "out/file", type: "file" }] };
  let receipt = { schemaVersion: 1, operationId: request.operationId, digest: request.cleanupDigest, action: "delete-fast", rootIdentity: root, controlRootIdentity: control, exitCode: 0 };
  let status = "gone", reads = 0, targetsOverride;
  const observe = vm.runInNewContext("(" + source.slice(start, end) + ")", {
    path: path.win32, process: { platform: "win32" },
    require(name) { if (name === "node:util") return { isDeepStrictEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b) }; return require(name); },
    cleanupFail(code) { throw Object.assign(new Error(code), { code }); },
    fs: { constants: { O_RDONLY: 0 }, openSync() { return 1; }, closeSync() {}, realpathSync: { native: value => value },
      fstatSync() { return { isFile: () => true, size: 100, dev: 1, ino: 2 }; },
      lstatSync() { if (!receipt) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return { isFile: () => true, isSymbolicLink: () => false, size: 100, dev: 1, ino: 2 }; },
      readFileSync() { return JSON.stringify(receipt); } },
    cleanupFileTransport: async value => value.action === "batch-inspect" ? { rootIdentity: control }
      : (reads++, { rootIdentity: root, targets: targetsOverride || [{ relativePath: "out/file", status }] }),
  });
  assert.equal((await observe(request)).state, "completed");
  assert.equal(reads, 1);
  status = "present";
  assert.equal((await observe(request)).state, "unknown");
  targetsOverride = [];
  assert.equal((await observe(request)).state, "unknown");
  targetsOverride = [{ relativePath: "other", status: "gone" }];
  assert.equal((await observe(request)).state, "unknown");
  targetsOverride = undefined;
  receipt.exitCode = 3;
  assert.equal((await observe(request)).executor.exitCode, 3);
  receipt.notStarted = true;
  assert.equal((await observe(request)).executor.notStarted, true);
  receipt.exitCode = 0;
  await assert.rejects(observe(request), { code: "CLEANUP_EXIT_RECORD_INVALID" });
  delete receipt.notStarted;
  receipt.digest = "c".repeat(64);
  await assert.rejects(observe(request), { code: "CLEANUP_EXIT_RECORD_INVALID" });
  receipt = null;
  assert.equal((await observe(request)).state, "unknown");
});

test("transport preserves bootstrap errors without inventing an executor exit", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const start = source.indexOf("async function cleanupFileTransport(");
  const end = source.indexOf("\nasync function runSsh(", start);
  assert.ok(start >= 0 && end > start);
  const { EventEmitter } = require("node:events");
  let proof = { state: "unknown" };
  const transport = vm.runInNewContext("(" + source.slice(start, end).trim() + ")", {
    path, __dirname: path.resolve(__dirname, ".."), require, process: { platform: "win32" },
    fs: { readFileSync: () => "" }, currentApiRequestContext: () => undefined,
    transferContext: { getStore: () => undefined }, watchTransferProcess: () => ({ dispose() {} }),
    cleanupFail(code) { throw Object.assign(new Error(code), { code }); },
    observeLocalFastExit: async () => proof,
    spawn() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.stdin = new EventEmitter(); child.stdin.end = () => queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("ValueError: RUNTIME_PROGRAM_CHANGED"));
        child.emit("close", 1);
      });
      return child;
    },
  });
  const request = { node: { kind: "local", root: path.resolve(__dirname) }, action: "delete-fast", controlRootIdentity: {}, cleanupDigest: "d" };
  await assert.rejects(transport(request), error => {
    assert.match(error.message, /LOCAL_CLEANUP_EXIT_UNKNOWN.*RUNTIME_PROGRAM_CHANGED/);
    assert.equal(error.executorOutput, "ValueError: RUNTIME_PROGRAM_CHANGED");
    assert.equal(error.localExecutorExited, undefined);
    assert.equal(error.cleanupNotStarted, undefined);
    return true;
  });
  proof = { state: "failed", executor: { dead: true, exitCode: 1, notStarted: true } };
  await assert.rejects(transport(request), error => {
    assert.equal(error.localExecutorExited, true);
    assert.equal(error.cleanupNotStarted, true);
    assert.equal(error.mutationStarted, false);
    assert.equal(error.exitCode, 1);
    return true;
  });
});
