"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), crypto = require("node:crypto");
const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
const start = source.indexOf("function inspectLocalBranchControlRoot(");
const end = source.indexOf("\nasync function prepareLocalBranchControlRoot(", start);
assert.ok(start >= 0 && end > start);
const fakeFs = {
  lstatSync() { return { isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, dev: 1n, ino: 2n }; },
  readFileSync() { return Buffer.from("program"); },
  realpathSync: { native: value => path.win32.resolve(value) },
};
const inspect = vm.runInNewContext("(" + source.slice(start, end) + ")", {
  extensionContext: { globalStorageUri: { fsPath: "C:\\state\\extension" } },
  __dirname: "C:\\apps\\simple-sftp", process: { platform: "win32", env: {} },
  fs: fakeFs, path: path.win32, crypto, Buffer, os: { homedir: () => "C:\\users\\me" },
  cleanupFail(code) { throw Object.assign(new Error(code), { code }); },
});
test("branch cleanup rejects targets containing the installed cleanup program", () => {
  assert.throws(() => inspect(["C:\\apps"], undefined, "C:\\apps"), { code: "PROTECTED_PATH" });
  const result = inspect(["C:\\projects\\branch"], undefined, "C:\\projects\\branch");
  assert.match(result.root, /^C:\\state\\extension\\branch-cleanup-control\\/i);
});
