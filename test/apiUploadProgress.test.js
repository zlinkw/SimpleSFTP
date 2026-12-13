const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
const start = source.indexOf("function runUploadWithProgress(");
const end = source.indexOf("async function confirmTransferPath(", start);
assert.ok(start >= 0 && end > start);

function createRunner() {
  let progressCalls = 0;
  const sandbox = {
    vscode: {
      ProgressLocation: { Notification: 15 },
      window: {
        withProgress: (_options, operation) => {
          progressCalls += 1;
          return operation(undefined, { isCancellationRequested: false });
        },
      },
    },
    uploadProgressCancellable: () => true,
    createTransferController: () => ({ id: "test", status: "running", dispose() {} }),
    transferContext: new (require("node:async_hooks").AsyncLocalStorage)(),
    nextTransferId: () => "test",
  };
  vm.createContext(sandbox);
  vm.runInContext(`${source.slice(start, end)}\nthis.run = runUploadWithProgress;`, sandbox);
  return { run: sandbox.run, context: sandbox.transferContext, get progressCalls() { return progressCalls; } };
}

test("API upload resolves without waiting for VS Code notification lifecycle", async () => {
  const runner = createRunner();
  const result = await runner.run({ apiMode: true }, "upload", async (token) => {
    assert.equal(token, undefined);
    return { ok: true };
  });
  assert.equal(result.ok, true);
  assert.equal(runner.progressCalls, 0);
});

test("interactive upload retains the cancellable progress notification", async () => {
  const runner = createRunner();
  const result = await runner.run({}, "upload", async (token) => {
    assert.equal(token.isCancellationRequested, false);
    return { ok: true };
  });
  assert.equal(result.ok, true);
  assert.equal(runner.progressCalls, 1);
});

test('disconnected read removes its capacity ticket without touching the active transfer', async () => {
  const { TransferCapacity } = require('../transfer-capacity');
  const pool = new TransferCapacity(), controller = new AbortController();
  let release, started = false;
  const active = pool.run(['worker:22'], undefined, () => new Promise(resolve => { release = resolve; }));
  const start = source.indexOf('async function withTransferCapacity('), end = source.indexOf('module.exports =', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = { AbortController, Error, String, transferContext: { getStore: () => undefined },
    currentApiRequestContext: () => ({ readOnly: true, signal: controller.signal }),
    transferCapacity: pool, normalizeSshPort: (_port, fallback) => fallback, waitLocalTransferResources: async () => {} };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end) + '\nthis.capacity = withTransferCapacity;', sandbox);
  const queued = sandbox.capacity({ source: { host: 'worker' } }, () => { started = true; });
  assert.equal(pool.pending.length, 1);
  controller.abort(Error('reader disconnected'));
  await assert.rejects(queued, /reader disconnected/);
  assert.equal(started, false); assert.equal(pool.pending.length, 0); assert.equal(pool.active, 1);
  release(); await active; assert.equal(pool.active, 0);
});

function runTestUpload(onSpawn, writeTarEntriesToStream = () => new Promise(() => {})) {
  const uploadStart = source.indexOf("function runLocalTarUpload(");
  const uploadEnd = source.indexOf("function createRemoteExtractCommand(", uploadStart);
  assert.ok(uploadStart >= 0 && uploadEnd > uploadStart);
  let disposed = false, child;
  const row = { operationId: "upload", operationInstanceId: "instance" };
  const sandbox = {
    Date,
    Promise,
    path,
    clearTimeout,
    setTimeout,
    crypto: require("node:crypto"),
    createRemoteExtractCommand: () => "tar -xf -",
    hashUploadPlanChunks: () => ({ algorithm: "sha256", chunks: [] }),
    tarEntryPath: (value) => value,
    remoteResourceServer: () => "worker:22",
    fileResourceInput: (operation, root, paths) => ({ operation, root, paths }),
    withFileResourceLeases: (_inputs, work) => work(),
    currentRemoteTransferGuard: () => ({ command: "test-upload", header: Buffer.alloc(0) }),
    currentApiRequestContext: () => undefined,
    withTransferCapacity: (_options, work) => work(),
    createTransferController: () => ({ onCancel() {}, dispose() { disposed = true; } }),
    trackTransferResource: () => {},
    transferContext: { getStore: () => ({ operationId: row.operationId, onCancel() {} }) },
    transferOperationLedger: new Map([[row.operationId, row]]),
    recordTaskObservation: line => line.startsWith("SIMPLE_TASK_OBSERVATION "),
    startRemoteFileProgress: () => ({ child: new EventEmitter(), ready: Promise.resolve(), exited: Promise.resolve(), stop() {} }),
    shellQuote: String,
    nextTransferId: () => "test-upload",
    getSshArgs: () => [],
    transferTimeoutMs: () => 200,
    classifySftpFailure: error => error,
    formatProcessFailure: ({ sshCode }) => "SSH exited " + sshCode,
    appendProcessOutput: (prev, chunk) => prev + String(chunk),
    writeTarEntriesToStream,
    spawn: () => {
      child = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.write = () => true;
      child.stdin.end = () => {};
      child.stderr = new EventEmitter();
      child.kill = () => { throw new Error("kill failed"); };
      queueMicrotask(() => onSpawn(child));
      return child;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${source.slice(uploadStart, uploadEnd)}\nthis.upload = runLocalTarUpload;`, sandbox);
  const upload = sandbox.upload({
    localPath: "C:/project",
    sftp: { remotePath: "/project" },
    uploadPlan: { files: [], fileCount: 0, byteCount: 0 },
    operation: "test",
    timeoutMs: 200,
  });
  return { upload, get child() { return child; }, get disposed() { return disposed; } };
}

test("SSH spawn errors settle uploads even if killing the child throws", async () => {
  const run = runTestUpload(child => child.emit("error", new Error("ssh unavailable")));
  await assert.rejects(run.upload, /ssh unavailable/);
  assert.equal(run.disposed, false);
  run.child.emit("close", null, "SIGTERM");
  assert.equal(run.disposed, true);
});

test("a closed upload pipe settles as not started only with its own pre-admission refusal and exit code", async () => {
  const code = "TRANSFER_TASK_SCOPE_UNKNOWN";
  for (const [instanceId, exit, admitted, expected] of [
    ["instance", 65, false, true], ["other", 65, false, false],
    ["instance", 1, false, false], ["instance", 65, true, false],
  ]) {
    const run = runTestUpload(child => {
      if (admitted) child.stderr.emit("data", Buffer.from("SIMPLE_TASK_OBSERVATION {}\n"));
      const receipt = JSON.stringify({ operationId: "upload", instanceId, code });
      child.stderr.emit("data", Buffer.from("SIMPLE_TASK_ADMISSION_REFUSED " + receipt + "\n"));
      setImmediate(() => child.emit("close", exit));
    }, async () => { throw Object.assign(new Error("write EOF"), { code: "EOF" }); });
    await assert.rejects(run.upload, error => {
      assert.equal(error.apiData?.notStarted === true, expected);
      if (expected) assert.equal(error.apiData.code, code);
      return true;
    });
  }
});

test("nested upload retains the original operation's scoped takeover and observation requirements", async () => {
  const runner = createRunner();
  const parent = { operationId: "old-scope", taskObservationRequired: true,
    codeTakeoverKeys: ["lease"], codeTakeoverOwners: [{ operationId: "old", instanceId: "instance" }] };
  await runner.context.run(parent, () => runner.run({ apiMode: true }, "upload", async () => {
    const child = runner.context.getStore();
    assert.equal(child.operationId, parent.operationId);
    assert.equal(child.taskObservationRequired, true);
    assert.equal(child.codeTakeoverKeys, parent.codeTakeoverKeys);
    assert.equal(child.codeTakeoverOwners, parent.codeTakeoverOwners);
  }));
});
