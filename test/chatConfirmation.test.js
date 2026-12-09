"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), crypto = require("node:crypto");
const { CleanupFileApi } = require("../cleanup-file-api");
const { LocalApiServer, currentApiRequestContext } = require("../api-server");
const tick = () => new Promise(resolve => setImmediate(resolve));
test("direct Agent command carries a one-use confirmation handoff and retains native fallback", async () => {
  const { confirmationVscode, withCommandConfirmation } = require('../chat-confirmation');
  let nativeCalls=0, prompts=0, resolvePrompt, guard=true;
  const native={window:{showWarningMessage:async()=>{nativeCalls++;return 'native';}},extensions:{getExtension:()=>({isActive:true,exports:{
    takeChatConfirmation(id,method,params){
      assert.equal(id,'issued');assert.equal(method,'agents.lifecycle');
      assert.deepEqual(params,{action:'restart',expectedWindow:{windowId:'@12'}});
      return {assertCurrent(){if(!guard)throw Error('changed');},run:work=>work(),window:{showWarningMessage:async()=>{
        prompts++;return new Promise(resolve=>{resolvePrompt=resolve;});
      }}};
    }
  }})}};
  const window=confirmationVscode(native).window;
  const options={action:'restart',expectedWindow:{windowId:'@12'},assertCurrent(){},_chatConfirmationId:'issued'};
  const pending=withCommandConfirmation(native,'agents.lifecycle',options,async params=>{
    assert.equal(params._chatConfirmationId,undefined);assert.equal(params.assertCurrent,options.assertCurrent);
    return window.showWarningMessage('confirm exact window');
  });
  await tick();assert.equal(prompts,1);assert.equal(nativeCalls,0);
  resolvePrompt('approved');assert.equal(await pending,'approved');
  assert.equal(await withCommandConfirmation(native,'agents.lifecycle',{},()=>window.showWarningMessage('native')),'native');
  assert.equal(nativeCalls,1);
  guard=false;assert.throws(()=>withCommandConfirmation(native,'agents.lifecycle',options,()=>assert.fail('must not execute')),/changed/);
  assert.throws(()=>withCommandConfirmation(native,'agents.lifecycle',{...options,_chatConfirmationId:'forged'},()=>assert.fail('must not execute')));
  assert.match(fs.readFileSync(path.join(__dirname,'../extension.js'),'utf8'),/registerCommand\("simpleSftp\.agentLifecycle", options =>\s*require\("\.\/chat-confirmation"\)\.withCommandConfirmation\(vscode, "agents.lifecycle", options, agentLifecycle\)/);
});
function reviewFixture() {
  const root = path.resolve("virtual-project"), target = path.join(root, "result.txt"), control = { root: path.resolve("virtual-control"), anchor: { path: path.resolve("virtual-control") } };
  let row = { token: "b".repeat(48), digest: "digest", consumerRoot: root, action: "delete", authorizationMode: "confirmed_paths",
    confirmations: 0, expiresAt: Date.now() + 60000, batchExecuting: false, states: ["pending"], node: { kind: "local", root },
    rootIdentity: { path: root, device: "1", inode: "2" }, targets: [{ relativePath: "result.txt", absolutePath: target, type: "file", fingerprint: "f" }],
    registryReview: { kind: "unknown", related: true, reason: "分支关联未核实" }, humanReviewRequired: true,
    localControlSpec: { targets: [target], focus: root, observed: control } };
  const api = new CleanupFileApi({ storageRoot: "unused", classifyBranchCleanup: async () => row.registryReview,
    inspectLocalControl: async () => control, transport: async () => { throw Error("unexpected deletion or transport"); } });
  api.read = async () => structuredClone(row);
  api.save = async value => { row = structuredClone(value); };
  api.withLedgerWrite = async (_token, work) => work();
  api.checkedForRow = async (_row, request) => {
    assert.equal(request.action, "batch-inspect"); return { rootIdentity: row.rootIdentity, targets: structuredClone(row.targets) };
  };
  const prompts = [], answers = [];
  const context = { assertCurrent() {}, chatConfirmation: { request: prompt => { prompts.push(prompt); return new Promise(resolve => answers.push(resolve)); } } };
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8"), start = source.indexOf("async function requestBranchCleanupReview("), end = source.indexOf("\nfunction createLocalApiMethods(", start);
  const review = vm.runInNewContext("(" + source.slice(start, end) + ")", { crypto, require, cleanupFileApi: api,
    vscode: { window: { createWebviewPanel() { throw Error("chat must not open a native window"); } } },
    cleanupFail: code => { throw Object.assign(Error(code), { code }); }, currentApiRequestContext: () => context });
  return { api, prompts, answers, row: () => row, review: () => review({ requests: [{ token: row.token, digest: row.digest, consumerRoot: root }] }) };
}
test("chat deletion uses both original backend review phases and exposes every exact path", async () => {
  const f = reviewFixture(), result = f.review(); await tick();
  assert.equal(f.prompts.length, 1); assert.equal(f.row().confirmations, 0);
  assert.equal(f.prompts[0].exactTargets[0].path, f.row().targets[0].absolutePath);
  assert.match(f.prompts[0].detail, /分支关联未核实/);
  await assert.rejects(f.api.confirm({ token: f.row().token, confirm: true }), { code: "HUMAN_REVIEW_REQUIRED" });
  f.answers.shift()({ decision: "confirm" }); await tick();
  assert.equal(f.row().confirmations, 1); assert.equal(f.prompts.length, 2);
  await assert.rejects(f.api.assertHumanReviewGroup(f.row()), { code: "HUMAN_REVIEW_REQUIRED" });
  assert.deepEqual(f.prompts[0].exactTargets, f.prompts[1].exactTargets);
  f.answers.shift()({ decision: "confirm" }); assert.equal((await result).ok, true);
  assert.equal(f.row().confirmations, 2); await f.api.assertHumanReviewGroup(f.row());
});
test("cancellation or changed targets never creates a usable deletion approval", async () => {
  for (const phase of [1, 2, "changed"]) {
    const f = reviewFixture(), result = f.review();
    const observed = phase === "changed" ? assert.rejects(result, /所有节点均未核实/) : result;
    await tick();
    if (phase !== 1) { f.answers.shift()({ decision: "confirm" }); await tick(); }
    if (phase === "changed") f.row().digest = "changed";
    f.answers.shift()({ decision: phase === "changed" ? "confirm" : "cancel" });
    await observed;
    await assert.rejects(f.api.assertHumanReviewGroup(f.row()), { code: "HUMAN_REVIEW_REQUIRED" });
  }
});
test("HTTP confirmation flags cannot create a companion handoff", async () => {
  const root = path.resolve("virtual-project"); let calls = 0, takeCalls = 0;
  const server = new LocalApiServer({ workspace: root, methods: { "files.branchCleanup.review": async params => {
    calls++; assert.equal(params._chatConfirmationId, undefined); return { ok: true, chat: !!currentApiRequestContext().chatConfirmation };
  } }, takeChatConfirmation: (id, method, params) => {
    takeCalls++; assert.equal(method, "files.branchCleanup.review"); assert.deepEqual(params, { confirm: true });
    if (id !== "issued") throw Error("MCP_CONFIRMATION_HANDOFF_INVALID"); return { assertCurrent() {} };
  } });
  await server.start();
  try {
    const rpc = params => new Promise((resolve, reject) => {
      const request = require('node:http').request(`http://127.0.0.1:${server.port}/api/v1/rpc`, { method: 'POST', agent: false,
        headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json', 'x-simple-workspace': root } }, response => {
          let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; }); response.on('end', () => resolve(JSON.parse(body)));
        });
      request.on('error', reject); request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'files.branchCleanup.review', params }));
    });
    const forged = await rpc({ confirm: true, _chatConfirmationId: "invented" });
    assert.match(forged.error.message, /HANDOFF_INVALID/); assert.equal(calls, 0);
    const valid = await rpc({ confirm: true, _chatConfirmationId: "issued" });
    assert.equal(valid.result.chat, true); assert.equal(calls, 1); assert.equal(takeCalls, 2);
  } finally { await server.dispose(); }
});
