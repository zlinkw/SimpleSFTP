"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const pkg = require("../package.json");

test("package checks the runtime and assembles without tests or installation", () => {
  assert.equal(pkg.scripts.package, "node scripts/verify-runtime.js && node scripts/package-vsix.js");
  assert.ok(pkg.scripts.test.includes("test-serial"));
  for (const name of ["prepackage", "postpackage", "prepack", "postpack", "prepare", "prepublish", "prepublishOnly", "vscode:prepublish"])
    assert.equal(pkg.scripts[name], undefined, name);
});
