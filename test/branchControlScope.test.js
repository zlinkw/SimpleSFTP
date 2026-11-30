"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), { spawnSync } = require("node:child_process");
const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
const start = source.indexOf("async function inspectBranchControlRoot(");
const end = source.indexOf("\nasync function ensureRemoteRuntimeProgram(", start);
assert.ok(start >= 0 && end > start);
const inspect = vm.runInNewContext("(" + source.slice(start, end) + ")", {
  path, directSyncTarget: value => value, assertBoundSshIdentity: async () => {}, shellQuote: value => value,
  cleanupFail(code) { throw Object.assign(new Error(code), { code }); },
  runRemoteBatchSsh: async (_source, command, input) => {
    const prefix = "python3 -B -X utf8 -c ";
    assert.ok(command.startsWith(prefix));
    const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8", path.join(__dirname, "branchControlScope.fixture.py")],
      { input: JSON.stringify({ script: command.slice(prefix.length), params: JSON.parse(input[0]) }), encoding: "utf8", timeout: 10000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const value = JSON.parse(result.stdout);
    if (value.error) throw Object.assign(new Error(value.error), { code: value.error });
    return result.stdout;
  },
});
test("control root may be inside the safety root but never inside a confirmed target", async () => {
  const common = { node: { kind: "remote", root: "/safe", host: "fake" }, targets: ["/safe"], focusTarget: "/safe", stateRoot: "/safe/state" };
  const safe = await inspect({ ...common, protectedTargets: ["/safe/output"] });
  assert.match(safe.root, /^\/safe\/state\/branch-cleanup\//);
  await assert.rejects(inspect({ ...common, protectedTargets: ["/safe"] }), { code: "CONTROL_SCOPE_OVERLAP" });
  await assert.rejects(inspect({ ...common, protectedTargets: ["/safe/link"] }), { code: "CONTROL_SCOPE_OVERLAP" });
});
