const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Exercise the production partitioner, preflight, lease catch and settlement together.
// Keep the transport, registry and persistent ledger in memory.
const source = fs.readFileSync(require.resolve("../extension.js"), "utf8");
const program = [
  "requestedTransferCompression", "partitionTransferPaths", "transferScope64", "stagedScope", "stagedLogicalKey",
  "reclaimExpiredStagedSlots", "stagedSlotStageBlock", "attachStagedStageBlock", "syncServerToServerFpsyncCore",
  "fileResourceInput", "withFileResourceLeases", "transferOperationResourceCount", "markTransferOperationUnknown",
  "finishTransferOperation", "settleTransferOperation",
].map(name => {
  const start = source.search(new RegExp("^(?:async )?function " + name + "[(]", "m"));
  const end = source.indexOf("\n}", start) + 2;
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end);
}).join("\n");

function fixture({ full = 0, split = false, race = false, resumed = false } = {}) {
  const row = { operationId: "copy", status: "running", remoteMutation: true, outcomeUnknown: false };
  const events = [], reports = [];
  const controller = { operationId: row.operationId, id: "controller", updateProgress() {} };
  const limit = 512 * 1024 * 1024;
  const files = { "out/a": { size: split ? limit : 1, sha256: "a".repeat(64) }, "out/b": { size: 1, sha256: "b".repeat(64) } };
  const sandbox = {
    Buffer, crypto, path, process: { platform: "win32" }, FPSYNC_MAX_BATCH_BYTES: limit, FPSYNC_PARALLEL_STREAMS: 2,
    transferOperationLedger: new Map([[row.operationId, row]]), activeTransfers: new Map(), activeUploadOperations: new Map(),
    activeTransferResources: new Map(), persistTransferOperationLedger: async () => {},
    transferContext: { getStore: () => controller }, transferTimeoutMs: () => 1000, currentApiRequestContext: () => undefined,
    hostOperationLease: {
      run: (_input, work) => work(),
      async runPendingTransfer(key, _input, work, admit) { events.push(["reserve", key]); admit(); return { value: await work() }; },
      async resolvePendingTransfer(key, id) { events.push(["release", key, id]); },
    },
    directSyncTarget: target => target, directSyncRelativePath: name => name, remoteResourceServer: target => target.host,
    registeredTaskRoots: () => [], compressionHistory: { key() {}, record() {} },
    inspectRemoteBatchFiles: async target => ({ files: target.host === "src" || events.some(([name]) => name === "send") ? files : {} }),
    selectTransferCompression: async options => ({ compression: options.compression }),
    stagedSlotExpirySettings: () => ({ enabled: true, expiryMs: 86400000 }),
    cleanupFileApi: { preview() { events.push(["unexpected-cleanup"]); } },
    stagedSlotStaleReport: async (target, identity, generation) => {
      reports.push({ target, identity, generation });
      if (identity !== sandbox.stagedLogicalKey("/project", [], { retentionKey: "scope", stagingLane: full })
          || race && !events.some(([name]) => name === "send")) return { slots: [], stale: [] };
      const slots = [0, 1].map(index => ({ identity, path: "simple_cluster/.simple-sftp-staging/d-" + identity.slice(0, 24) + "/" + index,
        generation: index && resumed ? generation : (index ? "e" : "d").repeat(64),
        locked: false, status: "committed", role: index ? "held" : "leaving" }));
      return { slots, stale: [{ ...slots[0], expiredCommitted: false, expiryReason: "within-threshold" }] };
    },
    transferPartitionedTar: async (_source, _destination, _paths, _timeout, _onGroup, options) => {
      events.push(["send", options.compression]);
      if (race) throw Error("TRANSFER_STAGE_PENDING: receiver refused after launch");
      return 1;
    },
  };
  vm.runInNewContext(program, sandbox);
  async function run() {
    try {
      return await sandbox.syncServerToServerFpsyncCore({ apiMode: true, confirm: true, pathConfirmed: true, consumerRoot: "/consumer",
        source: { host: "src", remotePath: "/project" }, destination: { id: "worker-b", host: "dst-alias", remotePath: "/project" },
        compression: "gzip", singleStream: true, relativePaths: Object.keys(files), retentionKey: "scope", generation: "third" }, { report() {} });
    } finally { await sandbox.finishTransferOperation(row.operationId); }
  }
  return { run, events, reports, row };
}

for (const lane of [0, 1]) test("full required lane " + lane + " refuses before launch and settles its exact reservation", async () => {
  const { run, events, reports, row } = fixture({ full: lane, split: lane === 1 });
  await assert.rejects(run(), error => {
    assert.match(error.message, /^TRANSFER_STAGE_PENDING/);
    assert.equal(error.apiData.notStarted, true);
    const block = error.apiData.stageBlock;
    assert.equal(block.destination.id, "worker-b");
    assert.equal(block.destination.host, "dst-alias");
    assert.equal(block.scope, "scope");
    assert.equal(block.lane, lane);
    assert.equal(block.identity, crypto.createHash("sha256").update(JSON.stringify(["scope", lane])).digest("hex"));
    assert.equal(block.incomingGeneration, crypto.createHash("sha256").update("third").digest("hex"));
    assert.equal(block.releaseCandidate, true);
    assert.equal(block.slots.length, 2);
    return true;
  });
  assert.equal(reports.length, lane + 1);
  assert.deepEqual(events, [["reserve", events[0][1]], ["release", events[0][1], "copy"]]);
  assert.equal(row.status, "settled");
  assert.equal(row.resourceLeaseKeys.length, 0);
});

test("an unused second lane or a resumable slot cannot block the gzip stream", async () => {
  for (const options of [{ full: 1 }, { resumed: true }]) {
    const { run, events, row } = fixture(options);
    const result = await run();
    assert.equal(result.verification, "sha256");
    assert.deepEqual(events[1], ["send", "gzip"]);
    assert.ok(result.stagedSlotReclaim.every(item => !("blockedReport" in item)));
    assert.equal(row.status, "settled");
  }
});

test("post-launch slot evidence cannot prove the writer exited", async () => {
  const { run, events, row } = fixture({ race: true });
  await assert.rejects(run(), error => {
    assert.equal(error.apiData.stageBlock.releaseCandidate, true);
    assert.equal(error.apiData.notStarted, undefined);
    return true;
  });
  assert.deepEqual(events.map(([name]) => name), ["reserve", "send"]);
  assert.equal(row.status, "outcomeUnknown");
  assert.deepEqual(Array.from(row.resourceLeaseKeys), [events[0][1]]);
});
