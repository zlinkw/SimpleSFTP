"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { spawnSync } = require("node:child_process");

test("confirmed archive paths use current contents, not old isolation records", () => {
  const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", "-X", "utf8",
    path.join(__dirname, "confirmedArchivedPaths.fixture.py"), path.join(__dirname, "../cleanup-files.py")],
  { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { unregistered: true, recreated: true, damaged: true });
});
