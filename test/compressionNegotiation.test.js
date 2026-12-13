const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const original = Module._load;
Module._load = function (name, ...args) {
  if (name === "child_process") {
    const reject = () => assert.fail("unexpected external process in simulated transfer");
    return { ...original.call(this, name, ...args), spawn: reject, execFile: reject };
  }
  if (name === "./host-operation-lease.js") return { ...original.call(this, name, ...args),
    HostOperationLeaseManager: class {
      async run(_input, work) { return work(); }
      async runPendingTransfer(_key, _input, work, admit) { admit(); return { value: await work() }; }
      async resolvePendingTransfer() {}
    } };
  return name === "vscode" ? { TreeItem: class {}, ProgressLocation: { Notification: 1 }, window: { withProgress: (_o, f) => f({ report() {} }) }, workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } } : original.call(this, name, ...args);
};
const { __test: api } = require("../extension");
Module._load = original;
const source = { host: "source", username: "user", port: 22, remotePath: "/project" };
const target = { ...source, host: "target" };
const sample = { sampleBytes: 65536, sampleMs: 10, gzip: { bytes: 1000, cpuMs: 0.3, wallMs: 0.3 }, zstd: { bytes: 700, cpuMs: 0.1, wallMs: 0.1 } };
test.beforeEach(() => api.setTransferSettlementTestContext({ instanceId: "compression-negotiation" }));
test.afterEach(() => { api.setCompressionProbeTransport(null); api.setRemoteBatchTransport(null); api.compressionHistory.rows.clear(); });

function readGuard({ stdinData }, expectedPaths, suffix = "") {
  const size = stdinData.subarray(0, 16).toString("ascii");
  assert.match(size, /^[a-f0-9]{16}$/);
  const end = 16 + parseInt(size, 16);
  const [root, paths, operation, instance, receiver, , , , checkTasks] = JSON.parse(stdinData.subarray(16, end).toString("utf8"));
  assert.equal(root, target.remotePath);
  assert.deepEqual(paths, expectedPaths);
  assert.ok(operation);
  assert.equal(instance, "compression-negotiation");
  assert.equal(checkTasks, true);
  assert.equal(stdinData.subarray(end).toString("utf8"), suffix);
  assert.match(receiver, /simple_sftp_staged_receive/);
  assert.doesNotMatch(receiver, /rm -rf|os\.rmdir\(|os\.unlink\(/);
  return { operation, receiver };
}

function transferLargeFile(name, size = 513 * 1024 ** 2) {
  return api.transferPartitionedTar(source, target, [name], 5000, undefined, {
    compression: "gzip", fileSizes: { [name]: size }, expectedFiles: { [name]: { size, sha256: "a".repeat(64) } },
  });
}

test("large files resume a verified block using one compressed stream with bounded frames", async () => {
  let statusCalls = 0, streams = 0, checkpointOperation;
  api.setRemoteBatchTransport(async (endpoint, command, paths, _timeout, options) => {
    assert.deepEqual(paths, []);
    assert.doesNotMatch(command, /tar --null|rm -rf|os\.unlink\(/);
    const { operation, receiver } = readGuard(options, [name]);
    if (endpoint.host === target.host) {
      checkpointOperation = operation;
      assert.equal(options.remoteMutation, true);
      assert.equal(options.stage, "核验分块检查点");
      statusCalls++; return JSON.stringify({ offset: 8 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 });
    }
    streams++;
    assert.equal(endpoint.host, source.host);
    assert.equal(operation, checkpointOperation);
    assert.match(command, /gzip -6 -c/);
    assert.match(receiver, /gzip -dc/);
    assert.match(command, /simple_sftp_staged_receive/);
    assert.equal(options.stage, "压缩分块传输");
    assert.ok(Buffer.byteLength(command, "utf8") < 24000);
    return JSON.stringify({ completed: true });
  });
  const name = "work/latest/model.pth";
  await transferLargeFile(name);
  assert.equal(statusCalls, 1);
  assert.equal(streams, 1);
  await assert.rejects(transferLargeFile(name, 65 * 1024 ** 3), /64GiB/);
  assert.equal(statusCalls, 1);
  assert.equal(streams, 1);
});

test("auto negotiates zstd only with destination support and real sample benefit", async () => {
  api.setCompressionProbeTransport(async (_endpoint, command) => command.startsWith("command -v") ? "supported" : JSON.stringify(sample));
  const decision = await api.selectTransferCompression({}, source, target, ["one.csv"], {});
  assert.equal(decision.compression, "zstd");
  assert.equal(decision.measuredLink, false);
  api.setCompressionProbeTransport(async (_endpoint, command) => command.startsWith("command -v") ? "unavailable" : JSON.stringify(sample));
  assert.equal((await api.selectTransferCompression({}, source, target, ["one.csv"], {})).compression, "gzip");
});
test("large-file failure preserves checkpoint rejection, exit code and exact endpoint/file identity", async () => {
  let streams = 0;
  const name = "work/latest/model.pth";
  api.setRemoteBatchTransport(async (endpoint, _command, _paths, _timeout, options) => {
    readGuard(options, [name]);
    if (endpoint.host === target.host) return JSON.stringify({ offset: 8 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 });
    streams++;
    throw Object.assign(new Error("ValueError: stale or invalid chunk offset"), { exitCode: 1, stage: "压缩分块传输" });
  });
  await assert.rejects(transferLargeFile(name), error => {
      assert.equal(error.exitCode, 1);
      assert.equal(error.stage, "压缩分块传输");
      assert.match(error.message, /work\/latest\/model\.pth.*source → target.*stale or invalid chunk offset/);
      return true;
    });
  assert.equal(streams, 1, "checkpoint failure must not replay or bypass the rejected receiver");
});
test("explicit choices bypass sampling, but explicit zstd still requires both peers", async () => {
  api.setCompressionProbeTransport(() => { throw new Error("no tools"); });
  assert.equal((await api.selectTransferCompression({ compression: "none" }, source, target, ["one.bin"], {})).compression, "none");
  await assert.rejects(api.selectTransferCompression({ compression: "zstd" }, source, target, ["one.bin"], {}));
  await assert.rejects(api.selectTransferCompression({ compression: "zstd" }, source, target, ["one.bin"], {}, true), /不支持 zstd/);
});
test("unavailable sampling safely falls back while cancellation does not start a transfer", async () => {
  api.setCompressionProbeTransport(async () => { throw new Error("missing python"); });
  assert.equal((await api.selectTransferCompression({}, source, target, ["one.csv"], {})).reason, "sample-unavailable");
  await assert.rejects(api.selectTransferCompression({ token: { isCancellationRequested: true } }, source, target, ["one.csv"], {}), /取消/);
});
test("measured link cost selects none and local downloads limit candidates to gzip", async () => {
  api.compressionHistory.record(api.compressionHistory.key(source, target), 1e9, 1000);
  api.setCompressionProbeTransport(async (_endpoint, command) => command.startsWith("command -v") ? "supported" : JSON.stringify({ ...sample, gzip: { bytes: 1000, cpuMs: 15, wallMs: 15 }, zstd: { bytes: 700, cpuMs: 10, wallMs: 10 } }));
  const decision = await api.selectTransferCompression({}, source, target, ["one.csv"], {});
  assert.equal(decision.compression, "none");
  assert.equal(decision.measuredLink, true);
  api.compressionHistory.rows.clear();
  api.setCompressionProbeTransport(async (_endpoint, command) => command.startsWith("command -v") ? "supported" : JSON.stringify(sample));
  assert.equal((await api.selectTransferCompression({}, source, target, ["one.csv"], {}, true)).compression, "gzip");
});
test("full cross-Plan pipeline uses the sampled encoder and keeps hash authority", async () => {
  const files = ["work/a/one.csv", "work/b/two.csv"];
  let inspections = 0, packed = 0;
  api.setCompressionProbeTransport(async (_endpoint, command) => command.startsWith("command -v") ? "supported" : JSON.stringify(sample));
  api.setRemoteBatchTransport(async (endpoint, command, paths, _timeout, options) => {
    if (command.includes("tar --null")) {
      packed++;
      const { receiver } = readGuard(options, files, files.join("\0") + "\0");
      assert.match(command, /zstd -T2 -6 -c/);
      assert.match(receiver, /zstd -dc/);
      assert.match(command, /SIMPLE_COMPRESSION_WIRE/);
      assert.doesNotMatch(command, /rm -rf|os\.rmdir\(|os\.unlink\(/);
      assert.deepEqual(paths, files);
      return "";
    }
    inspections++;
    return JSON.stringify({ files: Object.fromEntries(paths.map(p => [p, { sha256: endpoint.host === "target" && inspections <= 2 ? "b".repeat(64) : "a".repeat(64), size: 10000 }])) });
  });
  const result = await api.syncServerToServerFpsyncCore({ source, destination: target, relativePaths: files, singleStream: true, confirm: true, pathConfirmed: true }, { report() {} });
  assert.equal(packed, 1);
  assert.equal(result.compression, "zstd");
  assert.equal(result.verification, "sha256");
  assert.equal(result.compressionDecision.sampleBytes, 65536);
});
test("manifest argument bytes remain bounded even when file contents are tiny", () => {
  const files = Array.from({ length: 100 }, (_, i) => `${"long/".repeat(400)}${i}.csv`);
  const sizes = Object.fromEntries(files.map(name => [name, 1]));
  const groups = api.partitionTransferPaths(files, 5000, 2, sizes, 128 * 1024 * 1024);
  assert.ok(groups.length > 1);
  assert.deepEqual(groups.flat(), files);
  assert.ok(groups.every(group => group.reduce((n, name) => n + Buffer.byteLength(name) * 2 + 160, 0) <= 48000));
});

test("LAN archives group up to 512 MiB without allocating entire file contents", async () => {
  const files = Array.from({ length: 6 }, (_, index) => `work/current/weight-${index}.pth`);
  const packed = [], progress = [];
  api.setRemoteBatchTransport(async (_endpoint, command, paths, _timeout, options) => {
    assert.match(command, /tar --null/);
    readGuard(options, paths, paths.join("\0") + "\0");
    packed.push([...paths]);
    if (paths.length > 1) await new Promise(setImmediate);
    return "";
  });
  const partitions = await api.transferPartitionedTar(source, target, files, 5000, row=>progress.push(row), {
    compression: "none", singleStream: true,
    fileSizes: Object.fromEntries(files.map(file => [file, 100 * 1024 * 1024])),
    expectedFiles: Object.fromEntries(files.map(file => [file, {size:100 * 1024 * 1024,sha256:"a".repeat(64)}])),
  });
  assert.equal(partitions,2);
  assert.deepEqual(packed.map(group=>group.length).sort((a,b)=>a-b),[1,5]);
  assert.ok(packed.every(group=>group.length * 100 * 1024 * 1024 <= 512 * 1024 * 1024));
  assert.deepEqual(progress.filter(row=>row.phase==='done').map(row=>row.completedFiles),[1,6],
    'out-of-order parallel groups contribute their actual file counts once');
  assert.equal(progress.at(-1).completed,2);assert.equal(progress.at(-1).totalFiles,6);
});
