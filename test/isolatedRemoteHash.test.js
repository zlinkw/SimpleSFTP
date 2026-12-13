const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

test("isolated host hashes full content without Worker caches or direct SSH", () => {
  const original = Module._load;
  const previous = process.env.SIMPLE_SFTP_DISABLE_REMOTE_HASH_CACHE;
  let api;
  try {
    process.env.SIMPLE_SFTP_DISABLE_REMOTE_HASH_CACHE = "1";
    Module._load = function (name, ...args) {
      return name === "vscode" ? { TreeItem: class {}, window: {}, workspace: { getConfiguration: () => ({ get: (_, fallback) => fallback }) } }
        : original.call(this, name, ...args);
    };
    api = require("../extension.js").__test;
  } finally {
    Module._load = original;
    if (previous === undefined) delete process.env.SIMPLE_SFTP_DISABLE_REMOTE_HASH_CACHE;
    else process.env.SIMPLE_SFTP_DISABLE_REMOTE_HASH_CACHE = previous;
  }
  assert.equal(api.requiresHostRelay({ host: "a" }, { host: "b" }), true);
  const fixture = path.join(__dirname, "isolatedRemoteHash.fixture.py");
  const scripts = [api.projectInventoryScript(), api.batchFileHashScript(), api.scopeInventoryScript()];
  const run = spawnSync(process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", "-S", "-X", "utf8", fixture],
    { encoding: "utf8", input: JSON.stringify(scripts), timeout: 10000, windowsHide: true });
  assert.equal(run.status, 0, run.stderr || run.stdout || String(run.error));
  const results = run.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(results.length, 3);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(fixture)).digest("hex");
  for (const [index, result] of results.entries()) {
    assert.equal(result.cacheStatus, "disabled");
    assert.equal(result.files[path.basename(fixture)].sha256, digest);
    assert.equal(index ? result.cacheHits : result.reusedFiles, 0);
    assert.equal(index ? result.cacheRehash : result.hashedFiles, 1);
    assert.equal(index ? result.cacheQueries : result.cacheRows, 0);
  }
});
