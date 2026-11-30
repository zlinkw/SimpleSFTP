"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os");
const path = require("node:path"), crypto = require("node:crypto"), Module = require("node:module");
const test = require("node:test"), { Readable } = require("node:stream");
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === "vscode" ? { TreeItem: class {}, ProgressLocation: { Notification: 1 },
    window: { withProgress: (_options, run) => run({ report() {} }), showErrorMessage() {} },
    workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }) } }
    : originalLoad.call(this, name, ...args);
};
const { __test } = require("../extension.js");
Module._load = originalLoad;

function archives(bodies) {
  const parts = [];
  bodies.forEach((body, index) => {
    const header = Buffer.alloc(512); header.write("mapped/" + index);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    header.write("        ", 148, "ascii"); header.write("0", 156); header.write("ustar\0", 257); header.write("00", 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    parts.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  });
  return Readable.from([...parts, Buffer.alloc(1024)]);
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mapped-publish-"));
  const body = Buffer.from("ordinary artifact\n"), sha256 = crypto.createHash("sha256").update(body).digest("hex");
  const destination = path.join(root, "out", "file.txt");
  const target = { remotePath: "out/file.txt", localRelativePath: "out/file.txt", localFullPath: destination, bytes: body.length, sha256 };
  const run = (overwrite = false) => __test.extractMappedTarStream({ stream: archives([body]),
    byArchiveName: new Map([["mapped/0", target]]), localPath: root, maxFileBytes: 1024, overwrite });
  return { root, body, sha256, destination, run };
}

test("exclusive publish leaves a concurrently created target unchanged", async () => {
  const f = fixture(), originalOpen = fs.promises.open;
  fs.promises.open = async function (name, flags, ...args) {
    if (name === f.destination && flags === "wx") fs.writeFileSync(name, "other writer", { flag: "wx" });
    return originalOpen.call(this, name, flags, ...args);
  };
  try { await assert.rejects(f.run(), /EEXIST/); }
  finally { fs.promises.open = originalOpen; }
  assert.equal(fs.readFileSync(f.destination, "utf8"), "other writer");
  assert.equal(fs.readdirSync(path.join(f.root, "simple_cluster", ".simple-sftp-staging")).length, 1);
});

test("exclusive publish verifies content and leaves no hardlink to the retained stage", async () => {
  const f = fixture(), result = await f.run();
  assert.equal(result.length, 1); assert.equal(result[0].bytes, f.body.length); assert.equal(result[0].sha256, f.sha256);
  assert.deepEqual(fs.readFileSync(f.destination), f.body);
  assert.equal(fs.statSync(f.destination).nlink, 1);
  const result2 = await f.run(true);
  assert.equal(result2.length, 1); assert.deepEqual(fs.readFileSync(f.destination), f.body);
});

test("failed publish retains the exact partial target and stage without claiming success", async () => {
  const f = fixture(), originalOpen = fs.promises.open;
  fs.promises.open = async function (name, flags, ...args) {
    const handle = await originalOpen.call(this, name, flags, ...args);
    if (name === f.destination && flags === "wx") {
      const write = handle.write.bind(handle); let first = true;
      handle.write = async (buffer, offset, length, ...rest) => {
        if (!first) throw new Error("injected write failure");
        first = false; return write(buffer, offset, Math.min(3, length), ...rest);
      };
    }
    return handle;
  };
  let failure;
  try { await f.run().catch(error => { failure = error; }); }
  finally { fs.promises.open = originalOpen; }
  assert.match(failure.message, /injected write failure/);
  assert.deepEqual(failure.partialTargets, [f.destination]); assert.deepEqual(failure.partial, []);
  assert.equal(fs.readFileSync(f.destination, "utf8"), f.body.subarray(0, 3).toString());
  assert.equal(failure.partialResiduals.length, 1); assert.equal(fs.existsSync(failure.partialResiduals[0]), true);
});

test("a changed ancestor after the first publication blocks the next target", async () => {
  const f = fixture(), nested = path.join(f.root, "nested"), originalLstat = fs.lstatSync;
  const bodies = [Buffer.from("first"), Buffer.from("second")]; let published = false;
  const targets = bodies.map((body, index) => ({ remotePath: `r/${index}`, localRelativePath: `nested/${index}.txt`,
    localFullPath: path.join(nested, `${index}.txt`), bytes: body.length,
    sha256: crypto.createHash("sha256").update(body).digest("hex") }));
  fs.lstatSync = function (name, ...args) {
    if (published && name === nested) return { isSymbolicLink: () => true };
    return originalLstat.call(this, name, ...args);
  };
  try {
    await assert.rejects(__test.extractMappedTarStream({ stream: archives(bodies),
      byArchiveName: new Map(targets.map((target, index) => [`mapped/${index}`, target])),
      localPath: f.root, maxFileBytes: 1024, overwrite: false, onFile: () => { published = true; } }), /符号链接/);
  } finally { fs.lstatSync = originalLstat; }
  assert.equal(fs.readFileSync(targets[0].localFullPath, "utf8"), "first");
  assert.equal(fs.existsSync(targets[1].localFullPath), false);
});
