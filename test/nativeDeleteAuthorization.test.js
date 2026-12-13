"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { CleanupFileApi } = require("../cleanup-file-api.js");
function fixture(confirmations) {
  const row = { token: "a".repeat(48), digest: "digest", consumerRoot: "C:/project", action: "delete",
    authorizationMode: "confirmed_paths", confirmations, node: { kind: "remote", root: "/project", sshBinding: { alias: "worker" } },
    targets: [{ relativePath: "out/file", absolutePath: "/project/out/file", type: "file", missing: false }], states: ["pending"] };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  api.read = async () => structuredClone(row);
  api.assertRegistryReview = async () => {};
  api.withLedgerWrite = async (_token, run) => run();
  return { api, row };
}
test("a failed stopped executor preserves its failure when active absence is proven", () => {
  const { api } = fixture(2);
  api.reservePending = async () => {};
  const row = { action: "delete", observationMode: "tmux", states: ["executing"] };
  const proof = api.requireExecutorEnd({ state: "completed", verifiedBy: "active_absence",
    executor: { dead: true, exitCode: 17 } }, row, 0);
  assert.equal(proof.state, "completed");
  assert.deepEqual(proof.executorFailure, { code: "REMOTE_EXECUTOR_FAILED", exitCode: 17, endProof: "remote_window_exit" });
  const pending = api.requireExecutorEnd({ state: "pending", executor: { dead: true, exitCode: 17 } }, row, 0);
  assert.equal(pending.state, "unknown");
  assert.equal(pending.executorStopped, true);
});
test("a compact changed request cancels only its original review identity", async () => {
  const { api, row } = fixture(2), oldId = "1".repeat(32), newId = "2".repeat(32);
  Object.assign(row, { finalized: true, targetChanged: true, reviewId: oldId });
  api.humanReviews.set(newId, { isCurrent: () => true });
  await assert.rejects(api.cancelHumanReview({ token: row.token, digest: row.digest, consumerRoot: row.consumerRoot, reviewId: newId }),
    { code: "HUMAN_REVIEW_IDENTITY_UNVERIFIED" });
  const result = await api.cancelHumanReview({ token: row.token, digest: row.digest, consumerRoot: row.consumerRoot, reviewId: oldId });
  assert.equal(result.state, "already_invalidated"); assert.equal(api.humanReviews.has(newId), true);
});

test("ordinary reviewed cleanup can retain independently bound protection when association is unknown", async () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  api.classifyBranchCleanup = async () => ({ kind: "unknown", related: true, reason: "projection unavailable" });
  const base = { action: "delete", authorizationMode: "confirmed_paths", node: { kind: "local", root: "C:/project" },
    targets: [{ absolutePath: "C:/project/result", type: "file" }], consumerRoot: "C:/project",
    humanReviewRequired: true, registryReview: { kind: "unknown", related: true }, localControlSpec: { observed: { root: "outside" } } };
  await api.assertRegistryReview(base);
  api.read = async () => base;
  await assert.rejects(api.confirm({ token: "token", consumerRoot: "C:/project" }), { code: "HUMAN_REVIEW_REQUIRED" });
  await assert.rejects(api.assertRegistryReview({ ...base, localControlSpec: undefined }), { code: "CONTROL_ROOT_UNVERIFIED" });
  await assert.rejects(api.assertRegistryReview({ ...base, humanReviewRequired: false }), { code: "HUMAN_REVIEW_REQUIRED" });
  await assert.rejects(api.assertRegistryReview({ ...base, branchRootReadOnly: true }), { code: "BRANCH_REGISTRATION_UNVERIFIED" });
  await assert.rejects(api.assertRegistryReview({ ...base, branchWorktreeBinding: {} }), { code: "BRANCH_REGISTRATION_UNVERIFIED" });
  api.hasLiveHumanReview = () => true;
  const remote = { ...base, node: { kind: "remote", root: "/project" }, localControlSpec: undefined,
    registryReview: { kind: "branch", requiredProtectedPaths: ["/state", "/runtime"], allowedStateRoots: ["/state"] },
    controlSpec: { protectedPaths: ["/state", "/runtime"], stateRoot: "/state" } };
  await api.assertRegistryReview(remote);
  await assert.rejects(api.assertRegistryReview({ ...remote, controlSpec: { protectedPaths: ["/state"], stateRoot: "/state" } }), { code: "PROTECTION_UNVERIFIED" });
  await assert.rejects(api.assertRegistryReview({ ...remote, registryReview: { kind: "unknown", related: true } }), { code: "PROTECTION_UNVERIFIED" });
  api.classifyBranchCleanup = async () => ({ kind: "unknown" });
  await assert.rejects(api.assertRegistryReview({ ...remote, registryReview: { kind: "unknown", related: true } }), { code: "PROTECTION_UNVERIFIED" });
  api.classifyBranchCleanup = async () => ({ kind: "branch", protectedMachineState: ["/runtime"] });
  await assert.rejects(api.assertRegistryReview(remote), { code: "PROTECTED_PATH" });
  api.classifyBranchCleanup = async () => ({ kind: "unknown", related: true });
  await assert.rejects(api.assertRegistryReview({ ...base, action: "move" }), { code: "BRANCH_REGISTRATION_UNVERIFIED" });
});
test("related unknown local association requires both native review pages", async () => {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), crypto = require("node:crypto");
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const start = source.indexOf("async function requestBranchCleanupReview("), end = source.indexOf("\nfunction createLocalApiMethods(", start);
  assert.ok(start >= 0 && end > start);
  const root = path.resolve("virtual-project"), target = path.join(root, "result.txt"), control = { root: path.resolve("virtual-control"), anchor: { path: path.resolve("virtual-control") } };
  let row = { token: "b".repeat(48), digest: "digest", consumerRoot: root, action: "delete", authorizationMode: "confirmed_paths",
    confirmations: 0, expiresAt: Date.now() + 60000, batchExecuting: false, states: ["pending"], node: { kind: "local", root },
    rootIdentity: { path: root, device: "1", inode: "2" }, targets: [{ relativePath: "result.txt", absolutePath: target, type: "file", fingerprint: "f" }],
    registryReview: { kind: "unknown", related: true, reason: "分支关联未核实" }, humanReviewRequired: true,
    localControlSpec: { targets: [target], focus: root, observed: control } };
  let projection = row.registryReview;
  const api = new CleanupFileApi({ storageRoot: "unused", classifyBranchCleanup: async () => projection,
    inspectLocalControl: async () => control, transport: async () => { throw Error("unexpected transport"); } });
  api.read = async (token, consumerRoot, digest) => {
    if (token !== row.token || consumerRoot !== row.consumerRoot || digest !== undefined && digest !== row.digest) throw Error("unexpected cleanup identity");
    return structuredClone(row);
  };
  api.save = async value => { row = structuredClone(value); };
  api.withLedgerWrite = async (_token, work) => work();
  api.checkedForRow = async (_row, request) => {
    assert.equal(request.action, "batch-inspect"); assert.equal(request.root, root);
    return { rootIdentity: row.rootIdentity, targets: structuredClone(row.targets) };
  };
  let receive, panel; const posts = [];
  const vscode = { ViewColumn: { Active: 1 }, window: { createWebviewPanel(_kind, _title, _column, options) {
    assert.equal(options.retainContextWhenHidden, true);
    panel = { webview: { html: "", onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
      async postMessage(value) { posts.push(value); } }, onDidDispose() {}, dispose() {} };
    return panel;
  } } };
  const cleanupFail = code => { throw Object.assign(Error(code), { code }); };
  const nativeRequire = name => { if (name === "node:util") return require(name); throw Error("unexpected require: " + name); };
  const review = vm.runInNewContext("(" + source.slice(start, end) + ")", { vscode, crypto, require: nativeRequire, cleanupFileApi: api,
    cleanupFail, currentApiRequestContext: () => undefined });
  const params = { requests: [{ token: row.token, digest: row.digest, consumerRoot: root }] };
  const cancelled = review(params);
  await new Promise(resolve => setImmediate(resolve));
  await receive({ type: "confirm", phase: 1 });
  assert.equal(row.confirmations, 1);
  await receive({ type: "cancel" });
  assert.equal((await cancelled).cancelled, true);
  assert.equal(row.confirmations, 0);
  await assert.rejects(api.assertHumanReviewGroup(row), { code: "HUMAN_REVIEW_REQUIRED" });
  const request = review(params);
  void request.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.match(panel.webview.html, /分支关联未核实/);
  const ui = { confirm: {}, cancel: {}, message: {}, title: {} };
  const events = {}, outgoing = [];
  const document = { hidden: false, getElementById: id => ui[id],
    addEventListener: (name, fn) => { events[name] = fn; } };
  const window = { addEventListener: (name, fn) => { events[name] = fn; }, scrollTo() {} };
  const script = panel.webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, { window, document, acquireVsCodeApi: () => ({ postMessage: value => outgoing.push(value) }) });
  const previousPosts = posts.length;
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].type, "resume");
  await receive(outgoing.shift());
  assert.equal(posts.length, previousPosts);
  assert.equal(row.confirmations, 0);
  await assert.rejects(api.assertHumanReviewGroup(row), { code: "HUMAN_REVIEW_REQUIRED" });
  ui.confirm.onclick();
  assert.equal(ui.confirm.disabled, true);
  document.hidden = true;
  events.visibilitychange();
  assert.equal(outgoing.length, 1);
  await receive(outgoing.shift());
  assert.equal(posts.at(-1).type, "next"); assert.match(panel.webview.html, /分支关联未核实/); assert.equal(row.confirmations, 1);
  // The hidden page missed the first reply. Showing it again requests the same page.
  document.hidden = false;
  events.visibilitychange();
  assert.equal(outgoing[0].type, "resume");
  await receive(outgoing.shift());
  assert.equal(posts.length, previousPosts + 2);
  assert.equal(posts.at(-1).type, "next");
  events.message({ data: posts.at(-1) });
  assert.equal(ui.confirm.disabled, false);
  assert.equal(ui.confirm.textContent, "确认永久删除");
  assert.doesNotMatch(ui.message.textContent, /未核实节点/);
  document.hidden = true;
  events.visibilitychange();
  document.hidden = false;
  events.visibilitychange();
  assert.equal(outgoing.length, 0);
  assert.equal(row.confirmations, 1);
  await assert.rejects(api.assertHumanReviewGroup(row), { code: "HUMAN_REVIEW_REQUIRED" });
  ui.confirm.onclick();
  await receive(outgoing.shift());
  assert.equal((await request).ok, true); assert.equal(row.confirmations, 2);
  await api.assertHumanReviewGroup(row);
  await api.preflightHumanReviewBackend(row);
  projection = { kind: "branch", protectedMachineState: [target] };
  await assert.rejects(api.preflightHumanReviewBackend(row), { code: "PROTECTED_PATH" });
});
test("current replacement and an isolation replacement never prove deletion", async () => {
  const { api } = fixture(2), rootIdentity = { path: "/project", inode: "1" };
  let status = { "out/run": "replaced" };
  api.checkedForRow = async (_row, request) => ({ rootIdentity,
    targets: request.entries.map(entry => ({ ...entry, status: status[entry.relativePath] || "gone" })) });
  const row = { node: { kind: "remote", root: "/project" }, rootIdentity, states: ["completed"], batchExecuting: false,
    targets: [{ relativePath: "out/run", type: "directory", device: "1", inode: "2" }] };
  let proof = await api.fastVerify(row, 0);
  assert.equal(proof.state, "unknown"); assert.equal(proof.code, "SOURCE_RECREATED_OR_CHANGED");
  row.targets[0].isolationName = "isolated";
  status = { "out/run": "replaced", "out/isolated": "replaced" };
  proof = await api.fastVerify(row, 0); assert.equal(proof.state, "unknown");
  status["out/isolated"] = "gone";
  proof = await api.fastVerify(row, 0); assert.equal(proof.state, "unknown"); assert.equal(proof.code, "SOURCE_RECREATED_OR_CHANGED");
  Object.assign(row, { token: "c".repeat(48), consumerRoot: "C:/project", operationId: "op", action: "delete", authorizationMode: "confirmed_paths" });
  row.node.sshBinding = { alias: "worker" }; api.read = async () => structuredClone(row);
  assert.equal((await api.check({ token: row.token, consumerRoot: row.consumerRoot, index: 0 })).state, "unknown");
  row.batchReceipt = { operationId: "op", action: "delete-fast", phase: "completed", exitCode: 0 };
  assert.equal((await api.check({ token: row.token, consumerRoot: row.consumerRoot, index: 0 })).state, "unknown");
});
test("terminal parent and isolation records require real executor facts", async () => {
  const { api, row } = fixture(2);
  row.node = { kind: "local", root: "C:/project" }; row.operationId = "op";
  Object.assign(row, { isolationParentCleanup: true, isolationParentsCompleted: true, parentOutcome: "completed",
    parentReceipt: { operationId: "op", action: "prune-isolation-parents", phase: "completed" } });
  assert.equal((await api.status({ token: row.token, consumerRoot: row.consumerRoot })).statusQueryError, "CLEANUP_NOT_VERIFIED");
  row.parentReceipt.exitCode = 0;
  assert.equal((await api.status({ token: row.token, consumerRoot: row.consumerRoot })).statusQueryError, undefined);
  delete row.isolationParentCleanup; delete row.isolationParentsCompleted; delete row.parentOutcome;
  row.action = "isolate"; row.isolatedFinalized = true;
  row.isolatedDelete = { phase: "completed", operationId: "op", verifiedBy: "active_absence" };
  assert.equal((await api.status({ token: row.token, consumerRoot: row.consumerRoot })).statusQueryError, "CLEANUP_NOT_VERIFIED");
  row.isolatedDelete.executorExitCode = 0;
  assert.equal((await api.status({ token: row.token, consumerRoot: row.consumerRoot })).statusQueryError, undefined);
});
test("a remote structured response does not replace observing the managed window", async () => {
  const { api, row } = fixture(2);
  Object.assign(row, { operationId: "op", isolationParentCleanup: true, parentOutcome: "unknown",
    controlSpec: { root: "/control" }, rootIdentity: { path: "/project" },
    parentExecutorFailed: { code: "TRANSPORT_ERROR", exitCode: 1, endProof: "structured_response" } });
  let observed = 0, released = 0;
  api.verifyRecoverySshBinding = async () => {};
  api.checkedForRow = async () => { observed++; return { rootIdentity: row.rootIdentity, state: "unknown" }; };
  api.resolvePending = async () => { released++; };
  const status = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
  assert.equal(observed, 1); assert.equal(released, 0);
  assert.equal(status.statusQueryError, "CLEANUP_EXECUTOR_UNKNOWN");
  assert.equal(status.parentOutcome, "unknown");
});
test("status settles isolation and parent observations without starting a parent", async () => {
  const { api, row } = fixture(2);row.node={kind:"local",root:"C:/project"};row.action="isolate";row.operationId="op";
  row.isolatedDelete={phase:"completed",operationId:"op",verifiedBy:"active_absence",executorExitCode:0};
  let observationOnly=false,scheduled=0;
  api.isolatedMaintenanceDelete=async (_params,_accepted,only)=>{observationOnly=only;return {state:"already_accepted"};};
  api.queueConfirmedIsolationParents=()=>{scheduled++;};
  await api.status({token:row.token,consumerRoot:row.consumerRoot,backendDigest:row.digest,settleIsolatedDelete:true});
  assert.equal(observationOnly,true);assert.equal(scheduled,0);
  delete row.isolatedDelete;row.action="delete";Object.assign(row,{isolationParentCleanup:true,includeIsolatedArtifacts:true,
    parentOutcome:"executing",localControlSpec:{},rootIdentity:{path:"C:/project"}});
  api.checkedForRow=async()=>({rootIdentity:row.rootIdentity,state:"completed",executor:{dead:true,exitCode:0},
    verification:{targets:row.targets.map(target=>({relativePath:target.relativePath,status:"gone"}))}});
  api.save=async value=>Object.assign(row,structuredClone(value));api.resolvePending=async()=>{};
  await api.status({token:row.token,consumerRoot:row.consumerRoot});
  assert.equal(scheduled,0);assert.equal(row.isolationParentsCompleted,true);
});
test("a finalized isolation observation never queues its parent", async () => {
  const {api,row}=fixture(2);row.node={kind:"local",root:"C:/project"};row.action="isolate";row.operationId="op";
  row.isolatedFinalized=true;row.isolatedDelete={phase:"completed",operationId:"op",verifiedBy:"active_absence",executorExitCode:0,parentCleanupToken:"parent"};
  let scheduled=0;api.resolvePending=async()=>{};api.queueConfirmedIsolationParents=()=>{scheduled++;};
  const params={token:row.token,digest:row.digest,consumerRoot:row.consumerRoot};
  await api.isolatedMaintenanceDelete(params,undefined,true);assert.equal(scheduled,0);
  await api.isolatedMaintenanceDelete(params);assert.equal(scheduled,1);
});
test("delete confirmation fields and replay cannot replace native human review", async () => {
  const first = fixture(0);
  await assert.rejects(first.api.confirm({ token: first.row.token, digest: first.row.digest, consumerRoot: first.row.consumerRoot,
    phase: 1, confirm: true, exactTargets: ["/project/out/file"] }), { code: "HUMAN_REVIEW_REQUIRED" });
  const replay = fixture(2);
  replay.row.controlSpec = { root: "/control" };
  await assert.rejects(replay.api.execute({ token: replay.row.token, digest: replay.row.digest, consumerRoot: replay.row.consumerRoot, index: 0 }),
    { code: "HUMAN_REVIEW_REQUIRED" });
});
test("cancelling one exact review never invalidates another or a newer review", async () => {
  const {api,row}=fixture(2),old='a'.repeat(32),newer='b'.repeat(32),independent='c'.repeat(32);
  const member={token:row.token,digest:row.digest,consumerRoot:row.consumerRoot};
  const parentMember={token:'parent',digest:'parent-digest',consumerRoot:row.consumerRoot},members=[member,parentMember];
  const parent={...row,...parentMember,isolationParentCleanup:true,humanReviewGroup:{id:old,members}};
  row.humanReviewGroup={id:old,members};api.humanReviews.set(old,{members,isCurrent:()=>true});
  api.humanReviews.set(independent,{members:[]});
  const args={token:row.token,digest:row.digest,consumerRoot:row.consumerRoot,reviewId:old};
  assert.equal(api.hasLiveHumanReview(row),true);assert.equal(api.hasLiveHumanReview(parent),true);
  assert.equal((await api.cancelHumanReview(args)).state,'invalidated');assert.equal(api.hasLiveHumanReview(row),false);assert.equal(api.hasLiveHumanReview(parent),false);assert.equal(api.humanReviews.has(independent),true);
  assert.equal((await api.cancelHumanReview(args)).state,'already_invalidated');
  row.humanReviewGroup.id=newer;api.humanReviews.set(newer,{members});
  await assert.rejects(api.cancelHumanReview(args),error=>error.apiData?.code==='HUMAN_REVIEW_IDENTITY_UNVERIFIED');
  assert.equal(api.humanReviews.has(newer),true);
});
test("revocation after intent prevents the fast executor from starting", async () => {
  const {api,row}=fixture(2),reviewId='d'.repeat(32),member={token:row.token,digest:row.digest,consumerRoot:row.consumerRoot};
  Object.assign(row,{operationId:'op',rootIdentity:{path:'/project'},controlSpec:{},humanReviewRequired:true,
    humanReviewGroup:{id:reviewId,members:[member]}});
  row.targets[0].fingerprint='f'.repeat(64);row.targets[0].inventory=[];
  api.humanReviews.set(reviewId,{members:[member],isCurrent:()=>true,backendKeys:new Map([[row.token,'backend']]),
    preflightedBackends:new Set(),stoppedBackends:new Set(),runningBackends:new Map()});
  api.prepareControl=async()=>({path:'/control'});api.preflightHumanReviewBackend=async()=>{};
  api.activity=async()=>{};api.lease=async(_node,_targets,run)=>run();
  api.save=async value=>{if(value.batchExecuting)api.invalidateHumanReview(reviewId);};
  let starts=0;api.checkedForRow=async()=>{starts++;throw Error('must not start');};
  await assert.rejects(api.execute({token:row.token,digest:row.digest,consumerRoot:row.consumerRoot,index:0}),
    error=>error.apiData?.code==='HUMAN_REVIEW_REQUIRED'&&error.apiData.notStarted===true);
  assert.equal(starts,0);
});
test("a lost native review refuses a parent before submission", async () => {
  const {api,row}=fixture(2);row.isolationParentCleanup=true;row.controlSpec={};
  api.assertRegistryReview=async()=>{};
  api.assertHumanReviewGroup=async()=>{const error=Error("review expired");error.apiData={code:"HUMAN_REVIEW_REQUIRED"};throw error;};
  await assert.rejects(api.executeIsolationParents(row,{token:row.token,digest:row.digest,index:0}),error=>
    error.apiData?.code==="HUMAN_REVIEW_REQUIRED"&&error.apiData.notStarted===true);
});

test("a workspace change invalidates only reviews whose original context is no longer current", () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  let oldCurrent = true;
  api.humanReviews.set("old", { isCurrent: () => oldCurrent });
  api.humanReviews.set("independent", { isCurrent: () => true });
  oldCurrent = false;
  api.invalidateStaleHumanReviews();
  oldCurrent = true;
  assert.equal(api.humanReviews.has("old"), false);
  assert.equal(api.humanReviews.has("independent"), true);
});

test("read-only inspection uses the frozen recovery SSH binding", async () => {
  const node = { kind: "remote", root: "/project", host: "worker" }, binding = { alias: "worker", hostname: "fake" };
  let verified, request;
  const api = new CleanupFileApi({ storageRoot: "unused", verifyRecoverySshBinding: async (_node, value) => { verified = value; },
    transport: async value => { request = value; return { ok: true }; } });
  await api.inspect({ node, target: { relativePath: "out/file", type: "file" }, expectedRecoverySshBinding: binding });
  assert.deepEqual(verified, binding); assert.deepEqual(request.recoverySshBinding, binding);
  await assert.rejects(api.inspect({ node: { ...node, sshBinding: binding }, target: { relativePath: "out/file", type: "file" },
    expectedRecoverySshBinding: binding }), { code: "SSH_BINDING_UNVERIFIED" });
});

test("a pending ledger cannot prove that an earlier delete was never sent", async () => {
  const { api, row } = fixture(2);
  row.batchExecuting = false; row.operationId = "op";
  api.verifyRecoverySshBinding = async () => {};
  await assert.rejects(api.finalizeFastDelete(row, row.digest), { code: "CLEANUP_NOT_VERIFIED" });
  let stored = structuredClone(row);
  api.reservePending = async () => {}; api.read = async () => structuredClone(stored);
  api.fastVerify = async () => ({ 0: { ok: true, state: "completed", status: "gone" } });
  api.save = async value => { stored = structuredClone(value); };
  const status = await api.status({ token: row.token, consumerRoot: row.consumerRoot, backendDigest: row.digest });
  assert.equal(status.reviewInvalidated, true); assert.equal(status.statusQueryError, "PREVIEW_CHANGED_OR_OUTCOME_UNKNOWN");
  assert.equal(status.notStarted, undefined); assert.equal(status.batchExecutorFailed, undefined);
});

test("confirmation inspection does not wait behind a ledger task", async () => {
  const token = "b".repeat(48), row = { token, digest: "digest", consumerRoot: "C:/project", action: "move",
    node: { kind: "local", root: "C:/project" }, confirmations: 0, expiresAt: Date.now() + 60000,
    targets: [{ absolutePath: "C:/project/out.txt", missing: false }] };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  api.read = async () => structuredClone(row);
  api.assertRegistryReview = async () => {};
  let saved = false, release;
  api.save = async () => { saved = true; };
  api.ledgerChains.set(token, new Promise(resolve => { release = resolve; }));
  const confirmation = api.confirm({ token, digest: row.digest, consumerRoot: row.consumerRoot,
    phase: 1, confirm: true, exactTargets: [row.targets[0].absolutePath] });
  await new Promise(resolve => setImmediate(resolve));
  const savedBeforeRelease = saved;
  release();
  await confirmation;
  assert.equal(savedBeforeRelease, true);
});

test("a concurrent ledger update reports busy without waiting", async () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => {} });
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const first = api.withLedgerWrite("token", async () => {
    entered();
    await new Promise(resolve => { release = resolve; });
  });
  await ready;
  assert.throws(() => api.withLedgerWrite("token", async () => {}), { code: "CLEANUP_LEDGER_BUSY" });
  release();
  await first;
  assert.equal(await api.withLedgerWrite("token", async () => "ok"), "ok");
});

test("recording a failure does not hold the token transaction while logging", async () => {
  const token = "c".repeat(48), row = { token, digest: "d", operationId: "op", consumerRoot: "C:/project", node: { kind: "local" } };
  let releaseLog, logStarted, saved;
  const started = new Promise(resolve => { logStarted = resolve; });
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => {}, logExecutionFailure: async () => {
    logStarted(); await new Promise(resolve => { releaseLog = resolve; });
  } });
  api.read = async () => structuredClone(row);
  api.save = async value => { saved = value; };
  const recording = api.recordExecutionError({ token, consumerRoot: row.consumerRoot, index: 0 }, Object.assign(new Error("failure"), { code: "FAILED", exitCode: 3 }));
  await started;
  assert.equal(await api.withLedgerWrite(token, async () => "available"), "available");
  releaseLog();
  await recording;
  assert.deepEqual(saved.executionErrors["0"], { code: "FAILED", exitCode: 3 });
  assert.equal(saved.executionErrorsLogged["0"], true);
});

test("ordinary remote deletion freezes a separate read-only control root at preview", async () => {
  const binding = { alias: "worker", hostname: "host", user: "u", port: 22, requestedUser: "", requestedPort: 22, authentication: [] };
  const rootIdentity = { path: "/safe", machine: "fake", user: "1000", device: "1", inode: "2" };
  let controlRequest, prepared = false;
  const api = new CleanupFileApi({ storageRoot: "unused", resolveRecoverySshBinding: async () => binding,
    verifyRecoverySshBinding: async () => {}, classifyBranchCleanup: async () => ({ kind: "ordinary" }),
    inspectControl: async request => { controlRequest = request; return { root: "/state/cleanup", machine: "fake", user: "1000", anchor: { path: "/state" }, protectedPaths: [] }; },
    prepareControl: async () => { prepared = true; },
    transport: async () => ({ ok: true, rootIdentity, capabilities: { confirmedContentSnapshot: 1 },
      targets: [{ relativePath: "out/file", absolutePath: "/safe/out/file", type: "file", missing: false,
        device: "1", inode: "3", fingerprint: "a".repeat(64), inventory: [] }] }) });
  const preview = await api.previewFast({ kind: "remote", id: "worker", host: "worker", root: "/safe" },
    [{ relativePath: "out/file", type: "file" }], "simple", process.platform === "win32" ? "C:\\project" : "/project");
  assert.deepEqual(controlRequest.protectedTargets, ["/safe/out/file"]);
  assert.equal(preview.controlSpec.observed.root, "/state/cleanup");
  assert.deepEqual(preview.recoverySshBinding, binding);
  assert.deepEqual(preview.controlSpec.boundNode.sshBinding, binding);
  assert.equal(prepared, false);
});

test("ordinary local deletion freezes an independent control root", async () => {
  const root = process.platform === "win32" ? "C:\\project" : "/project";
  const target = require("node:path").join(root, "out");
  let observed;
  const api = new CleanupFileApi({ storageRoot: "unused", inspectLocalControl: async (targets, anchor, focus) => {
    observed = { targets, anchor, focus }; return { root: "control", programs: [] };
  } });
  const row = { node: { kind: "local", root }, registryReview: { kind: "ordinary" } };
  await api.bindOrdinaryControl(row, [{ absolutePath: target, missing: false }]);
  assert.deepEqual(observed.targets, [target]);
  assert.equal(observed.focus, root);
  assert.equal(row.localControlSpec.observed.root, "control");
});

test("local branch output isolation binds the current workspace, exact destinations and native review", async () => {
  const path = require("node:path"), root = process.cwd(), batch = "job-" + "b".repeat(48);
  const relativePath = "work_dirs/sample", absolutePath = path.join(root, relativePath), destination = "clean_dir/" + batch + "/" + relativePath;
  const { api, row } = fixture(0);
  Object.assign(row, { node: { kind: "local", root }, rootIdentity: { path: root }, consumerRoot: root, action: "isolate",
    registryReview: { kind: "branch", roots: [root] }, observationMode: "filesystem", safety: { backgroundIsolatedDelete: 0 },
    localControlSpec: { focus: root, observed: { root: "control" } }, expiresAt: Date.now() + 60000,
    targets: [{ type: "directory", absolutePath, relativePath, destination, archiveBatch: batch }] });
  delete row.authorizationMode;
  api.getWorkspaceRoot = () => root;
  delete row.localControlSpec;
  api.previews.set(row.token, structuredClone(row));
  api.read = async () => { const value = structuredClone(row); api.ledgerBaselines.set(value, row.observations ? structuredClone(row) : null); return value; };
  api.save = async value => Object.assign(row, structuredClone(value));
  const params = { token: row.token, digest: row.digest, consumerRoot: root, phase: 1, confirm: true, exactTargets: [absolutePath], index: 0 };
  api.inspectLocalControl = async () => ({ root: "control" });
  const bound = await api.bindLocalBranchControl(params);
  params.digest = bound.digest;
  Object.assign(row, api.previews.get(row.token), { observations: [{ state: "pending" }] });
  let approve = false;
  api.reviewLocalIsolation = async paths => {
    assert.deepEqual(paths, [{ source: absolutePath, destination: path.join(root, destination) }]);
    return approve;
  };
  await assert.rejects(api.confirm(params), { code: "HUMAN_REVIEW_REQUIRED" });
  assert.equal(row.confirmations, 0);
  approve = true;
  await api.confirm(params);
  assert.equal(row.confirmations, 1);
  const blocked = { code: "BRANCH_CLEANUP_CONTROL_ROOT_REQUIRED" };
  for (const change of [{ action: "move" }, { action: "restore" }, { localControlSpec: undefined }, { branchRelated: true },
    { consumerRoot: path.dirname(root) }, { registryReview: { kind: "branch", roots: [root, path.dirname(root)] } },
    { targets: [{ ...row.targets[0], destination: "clean_dir/unreviewed" }] }]) {
    assert.throws(() => api.localIsolationBinding({ ...row, ...change }), blocked);
  }
  api.getWorkspaceRoot = () => path.dirname(root);
  await assert.rejects(api.execute(params), blocked);
  api.getWorkspaceRoot = () => root;
  row.targets[0].inode = 123;
  await assert.rejects(api.execute(params), { code: "HUMAN_REVIEW_REQUIRED" });
  delete row.targets[0].inode;
  api.prepareLocalControl = async () => ({ path: "control" });
  api.activity = async () => {};
  const actions = [];
  api.transport = async request => {
    actions.push(request.action);
    assert.deepEqual(request.controlRootIdentity, { path: "control" });
    return { ok: true, state: request.action === "managed-observe" ? "pending" : "completed" };
  };
  assert.equal((await api.execute(params)).state, "completed");
  assert.deepEqual(actions, ["managed-observe", "isolate"]);
  api.localIsolationReviews.clear();
  await assert.rejects(api.execute(params), { code: "HUMAN_REVIEW_REQUIRED" });
});

test("branch execution requires confirmed paths, a control root and the live review", async () => {
  const node = { kind: "remote", root: "/root", sshBinding: { hostname: "host", user: "u", port: 22 } };
  let row = { token: "a".repeat(48), digest: "digest", consumerRoot: "C:/project", node,
    action: "delete", authorizationMode: "confirmed_paths", registryReview: { kind: "branch" },
    targets: [{ relativePath: "out", absolutePath: "/root/out", type: "directory", missing: false }] };
  let sends = 0;
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { sends++; throw Error("must not send"); } });
  api.read = async () => structuredClone(row); api.assertRegistryReview = async () => {};
  const params = { token: row.token, consumerRoot: row.consumerRoot, digest: row.digest, index: 0 };
  await assert.rejects(api.execute(params), { code: "CONTROL_ROOT_UNVERIFIED" });
  row.controlSpec = { observed: { root: "/control" } };
  api.assertHumanReviewGroup = async () => { throw Object.assign(Error("review required"), { code: "HUMAN_REVIEW_REQUIRED" }); };
  await assert.rejects(api.execute(params), { code: "HUMAN_REVIEW_REQUIRED" });
  row.action = "isolate"; delete row.authorizationMode;
  await assert.rejects(api.execute(params), { code: "BRANCH_CLEANUP_CONTROL_ROOT_REQUIRED" });
  row.registryReview = { kind: "ordinary" }; delete row.controlSpec;
  await assert.rejects(api.execute(params), { code: "CONFIRM_REQUIRED" });
  assert.equal(sends, 0);
});

test("large directory preview keeps a bounded content snapshot without inventory", async () => {
  let streamCapability = 1;
  const binding = { alias: "worker", hostname: "host", user: "u", port: 22, requestedUser: "", requestedPort: 22, authentication: [] };
  const rootIdentity = { path: "/safe", machine: "fake", user: "1000", device: "1", inode: "2" };
  const api = new CleanupFileApi({ storageRoot: "unused", resolveRecoverySshBinding: async () => binding,
    verifyRecoverySshBinding: async () => {}, classifyBranchCleanup: async () => ({ kind: "ordinary" }),
    inspectControl: async () => ({ root: "/state/cleanup", machine: "fake", user: "1000", anchor: { path: "/state" }, protectedPaths: [] }),
    transport: async () => ({ ok: true, rootIdentity, capabilities: { confirmedContentSnapshot: 1, streamedContentSnapshot: streamCapability },
      targets: [{ relativePath: "out", absolutePath: "/safe/out", type: "directory", missing: false,
        device: "1", inode: "3", size: 0, mtime: "4", fingerprint: "a".repeat(64), snapshotMode: "stream-v1", snapshotCount: 50001 }] }) });
  const preview = await api.previewFast({ kind: "remote", id: "worker", host: "worker", root: "/safe" },
    [{ relativePath: "out", type: "directory" }], "simple", process.platform === "win32" ? "C:\\project" : "/project");
  assert.equal(preview.targets[0].snapshotMode, "stream-v1");
  assert.equal(preview.targets[0].snapshotCount, 50001);
  assert.equal(preview.targets[0].inventory, undefined);
  assert.equal(preview.safety.streamedContentSnapshot, 1);
  streamCapability = 0;
  await assert.rejects(api.previewFast({ kind: "remote", id: "worker", host: "worker", root: "/safe" },
    [{ relativePath: "out", type: "directory" }], "simple", process.platform === "win32" ? "C:\\project" : "/project"), { code: "UPDATE_REQUIRED" });
});

test("backend recheck accepts only its verified control preparation", async () => {
  const rootIdentity = { path: "/project", machine: "host", user: "1000" };
  const frozen = { root: "/state/branch-cleanup/op", stateRoot: "/state", machine: "host", user: "1000", bootId: "boot",
    anchor: { path: "/", device: "1", inode: "1" }, protectedPaths: [{ path: "/state", physical: "/state", state: "missing" }] };
  const observed = { ...frozen, protectedPaths: [{ path: "/state", physical: "/state", state: "present", type: "directory",
    overlaps: false, device: "1", inode: "2" }] };
  const target = { relativePath: "out", absolutePath: "/project/out", type: "file", missing: false, fingerprint: "digest" };
  const row = { token: "b".repeat(48), digest: "digest", operationId: "op", consumerRoot: "C:/project", node: { kind: "remote", root: "/project" },
    rootIdentity, action: "delete", authorizationMode: "confirmed_paths", confirmations: 2, expiresAt: Date.now() + 60000,
    targets: [target], controlSpec: { targets: ["/project"], focusTarget: "/project", observed: frozen } };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); }, inspectControl: async () => observed });
  api.read = async () => structuredClone(row);
  api.assertRegistryReview = async () => {};
  api.save = async () => {};
  api.checkedForRow = async () => ({ rootIdentity, targets: [target] });
  const params = { token: row.token, consumerRoot: row.consumerRoot, digest: row.digest, phase: 2, confirm: true, exactTargets: [target.absolutePath] };
  await api.confirm(params, true, true, { path: frozen.root, machine: "host", user: "1000" });
  await assert.rejects(api.confirm(params, true, true, { path: "/other/control", machine: "host", user: "1000" }), { code: "CONTROL_ROOT_CHANGED" });
  observed.bootId = "changed";
  await assert.rejects(api.confirm(params, true, true, { path: frozen.root, machine: "host", user: "1000" }), { code: "CONTROL_ROOT_CHANGED" });
});

test("maintenance preflight excludes only its own admission, not an active local executor", () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => {} });
  const root = process.platform === "win32" ? "C:\\project" : "/project";
  const token = "e".repeat(48), node = { kind: "local", root };
  api.previews.set(token, { node, targets: [{ relativePath: "source", destination: "clean_dir/job-" + "f".repeat(48) + "/out" }] });
  api.busy.add(token);
  const target = "clean_dir/job-" + "f".repeat(48) + "/out";
  assert.equal(api.localCleanupExecutors(node, target, token).length, 0);
  api.localExecutions.set(token + ":0", Promise.resolve());
  assert.deepEqual(api.localCleanupExecutors(node, target, token), [{ kind: "active_local_transfer" }]);
});

test("local managed status requires exit and active absence, retaining failure and unknown", async () => {
  for (const scenario of ["unknown", "absent", "changed", "nonzero"]) {
    let row = { token: "f".repeat(48), digest: "digest", operationId: "operation", consumerRoot: "C:/project",
      action: "delete", authorizationMode: "confirmed_paths", confirmations: 2, node: { kind: "local", root: "C:/project" },
      rootIdentity: { root: "identity" }, localControlSpec: { root: "control" }, controlRootIdentity: { root: "control" },
      batchExecuting: true, targets: [{ relativePath: "out", type: "file", missing: false }], states: ["pending"] };
    const released = [];
    const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected execution"); },
      reservePending: async () => {}, resolvePending: async token => released.push(token), logExecutionFailure: async () => {} });
    api.read = async () => structuredClone(row);
    api.save = async value => { row = structuredClone(value); };
    api.checkedForRow = async () => ({ rootIdentity: row.rootIdentity,
      ...(scenario === "unknown" ? { state: "unknown" } : { state: scenario === "absent" ? "completed" : "unknown",
        executor: { dead: true, exitCode: scenario === "nonzero" ? 3 : 0 },
        verification: { targets: [{ relativePath: "out", status: scenario === "absent" ? "gone" : "present" }] } }) });
    const result = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
    if (scenario === "unknown") {
      assert.equal(result.batchExecuting, true);
      assert.equal(result.statusQueryError, "CLEANUP_EXECUTOR_UNKNOWN");
      assert.deepEqual(released, []);
    } else {
      assert.equal(result.batchExecuting, false);
      if (scenario === "changed") {
        assert.deepEqual(released, []); assert.equal(result.reviewInvalidated, true);
        assert.equal(result.batchReceipt.exitCode, 0); assert.equal(result.batchExecutorFailed, undefined);
        api.fastVerify = async () => ({ 0: { ok: true, state: "unknown", status: "replaced", isolationStatus: "gone" } });
        const observed = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
        assert.equal(observed.targetChanged, true); assert.equal(observed.batchReceipt.exitCode, 0);
        assert.equal(observed.targets, undefined); assert.deepEqual(released, [row.token + ":batch"]);
        const replay = await api.execute({ token: row.token, consumerRoot: row.consumerRoot, digest: row.digest, index: 0 });
        assert.equal(replay.state, "unknown"); assert.equal(replay.targetChanged, true); assert.equal(replay.alreadyCompleted, undefined);
      } else {
        assert.deepEqual(released, [row.token + ":batch"]);
        if (scenario === "absent") { assert.equal(result.batchReceipt.phase, "completed"); assert.equal(result.batchReceipt.exitCode, 0); }
        else { assert.equal(result.batchExecutorFailed.code, "LOCAL_EXECUTOR_FAILED"); assert.equal(result.batchExecutorFailed.exitCode, 3); }
      }
    }
  }
});

test("remote zero exit with a replaced path preserves exit and waits for the temporary tree observation", async () => {
  let row = { token: "d".repeat(48), digest: "digest", operationId: "operation", consumerRoot: "C:/project", action: "delete",
    authorizationMode: "confirmed_paths", confirmations: 2, node: { kind: "remote", root: "/project", sshBinding: { alias: "worker" } },
    rootIdentity: { root: "identity" }, controlSpec: { root: "/control" }, controlRootIdentity: { root: "/control" },
    managedExecutor: { windowId: "@1", paneId: "%1" }, batchExecuting: true,
    targets: [{ relativePath: "out", type: "directory", missing: false, isolationName: "iso" }], states: ["executing"] };
  const released = [], api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected execution"); },
    reservePending: async () => {}, resolvePending: async key => released.push(key) });
  api.read = async () => structuredClone(row); api.save = async value => { row = structuredClone(value); };
  api.verifyRecoverySshBinding = async () => {};
  api.checkedForRow = async () => ({ rootIdentity: row.rootIdentity, state: "unknown",
    executor: { dead: true, exitCode: 0, windowId: "@1", paneId: "%1" },
    verification: { targets: [{ relativePath: "out", status: "replaced" }] } });
  const result = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
  assert.equal(result.batchReceipt.exitCode, 0); assert.equal(result.batchExecutorFailed, undefined); assert.equal(result.reviewInvalidated, true);
  assert.deepEqual(released, []);
  api.fastVerify = async () => ({ 0: { ok: true, state: "unknown", status: "replaced", isolationStatus: "present" } });
  const pending = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
  assert.equal(pending.finalized, undefined); assert.deepEqual(released, []);
  // The replacement disappeared after it invalidated the original review.
  api.fastVerify = async () => ({ 0: { ok: true, state: "completed", status: "gone", isolationStatus: "gone" } });
  const final = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
  assert.equal(final.targetChanged, true); assert.equal(final.batchReceipt.exitCode, 0); assert.deepEqual(released, [row.token + ":batch"]);
});

test("a replacement discovered after exit remains invalidated when it later disappears", async () => {
  let row = { token: "e".repeat(48), digest: "digest", operationId: "operation", consumerRoot: "C:/project", action: "delete",
    authorizationMode: "confirmed_paths", confirmations: 2, node: { kind: "remote", root: "/project", sshBinding: { alias: "worker" } },
    rootIdentity: { root: "identity" }, controlSpec: { root: "/control" }, controlRootIdentity: { root: "/control" },
    managedExecutor: { windowId: "@1", paneId: "%1" }, batchExecuting: true,
    targets: [{ relativePath: "out", type: "directory", missing: false, isolationName: "iso" }], states: ["executing"] };
  const released = [], api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected execution"); },
    reservePending: async () => {}, resolvePending: async key => released.push(key) });
  api.read = async () => structuredClone(row); api.save = async value => { row = structuredClone(value); };
  api.verifyRecoverySshBinding = async () => {};
  api.checkedForRow = async () => ({ rootIdentity: row.rootIdentity, state: "completed",
    executor: { dead: true, exitCode: 0, windowId: "@1", paneId: "%1" },
    verification: { targets: [{ relativePath: "out", status: "gone" }] } });
  let gone = false;
  api.fastVerify = async () => ({ 0: gone ? { ok: true, state: "completed", status: "gone", isolationStatus: "gone" }
    : { ok: true, state: "unknown", status: "replaced", isolationStatus: "gone" } });
  assert.equal((await api.status({ token: row.token, consumerRoot: row.consumerRoot })).statusQueryError, "CLEANUP_NOT_VERIFIED");
  assert.equal(row.targetChangedAfterExit, true); assert.deepEqual(released, []);
  gone = true;
  assert.equal((await api.status({ token: row.token, consumerRoot: row.consumerRoot })).statusQueryError, "CLEANUP_REVIEW_INVALIDATED_PENDING");
  assert.deepEqual(released, []);
  const final = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
  assert.equal(final.targetChanged, true); assert.equal(final.batchReceipt.exitCode, 0); assert.deepEqual(released, [row.token + ":batch"]);
});

test("an old mode-A request keeps its reservation while the temporary tree remains", async () => {
  for (const kind of ["local", "remote"]) {
    let row = { token: "e".repeat(48), digest: "digest", operationId: "operation", consumerRoot: "C:/project", action: "delete",
      authorizationMode: "confirmed_paths", confirmations: 2, node: { kind, root: "/project", ...(kind === "remote" ? { sshBinding: { alias: "worker" } } : {}) }, rootIdentity: { root: "identity" },
      ...(kind === "local" ? { localControlSpec: { root: "control" } } : { controlSpec: { root: "/control" } }),
      controlRootIdentity: { root: "control" }, batchExecuting: true,
      targets: [{ relativePath: "out", type: "directory", missing: false, isolationName: "iso" }], states: ["executing"] };
    const released = [], api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected execution"); },
      reservePending: async () => {}, resolvePending: async key => released.push(key) });
    api.read = async () => structuredClone(row); api.save = async value => { row = structuredClone(value); };
    api.verifyRecoverySshBinding = async () => {};
    api.checkedForRow = async () => ({ rootIdentity: row.rootIdentity, state: "completed",
      executor: { dead: true, exitCode: 0, windowId: "@1", paneId: "%1" }, verification: { targets: [{ relativePath: "out", status: "gone" }] } });
    let gone = false;
    api.fastVerify = async () => { throw Object.assign(Error("query failed"), { code: "QUERY_FAILED" }); };
    const failedQuery = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
    assert.equal(failedQuery.statusQueryError, "QUERY_FAILED"); assert.equal(failedQuery.batchReceipt.exitCode, 0); assert.deepEqual(released, []);
    api.fastVerify = async () => ({ 0: { ok: true, state: gone ? "completed" : "unknown", status: "gone", isolationStatus: gone ? "gone" : "present" } });
    const pending = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
    assert.equal(pending.statusQueryError, "CLEANUP_NOT_VERIFIED"); assert.equal(pending.batchExecuting, false);
    assert.equal(pending.batchReceipt.exitCode, 0); assert.equal(pending.settlementPending, true);
    assert.equal(row.batchExecuting, true); assert.deepEqual(released, []);
    gone = true;
    const completed = await api.status({ token: row.token, consumerRoot: row.consumerRoot });
    assert.equal(completed.batchReceipt.exitCode, 0); assert.equal(completed.batchExecuting, false); assert.deepEqual(released, [row.token + ":batch"]);
  }
});

test("local isolated maintenance may be observed after reload", async () => {
  const row = { token: "1".repeat(48), digest: "digest", operationId: "operation", consumerRoot: "C:/project",
    action: "isolate", node: { kind: "local", root: "C:/project" }, localControlSpec: { root: "control" },
    isolatedDelete: { phase: "unknown", managedEntries: [{ relativePath: "out" }] } };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  api.read = async () => structuredClone(row);
  let calls = 0;
  api.isolatedMaintenanceDelete = async () => { calls++; return { state: "unknown" }; };
  const result = await api.status({ token: row.token, consumerRoot: row.consumerRoot, backendDigest: row.digest, settleIsolatedDelete: true });
  assert.equal(calls, 1);
  assert.equal(result.statusQueryError, "CLEANUP_NOT_VERIFIED");
});

test("unverified cross-route identity blocks remote backends without blocking local cleanup", async () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  const remote = host => ({ node: { kind: "remote", root: "/root", sshBinding: { hostname: host, user: "u", port: 22 } } });
  const rows = new Map([["local", { node: { kind: "local", root: "C:/root" } }], ["a", remote("a")], ["b", remote("b")]]);
  const grouping = api.groupHumanReviewBackends(rows);
  assert.equal(grouping.unverifiedTokens.has("local"), false);
  assert.deepEqual([...grouping.unverifiedTokens].sort(), ["a", "b"]);
  api.assertHumanReviewGroup = async () => {};
  api.humanReviews.set("review", { ...grouping, members: [], preflightedBackends: new Set(), stoppedBackends: new Set(), runningBackends: new Map() });
  await api.preflightHumanReviewBackend({ ...rows.get("local"), token: "local", humanReviewGroup: { id: "review" } });
  await assert.rejects(api.preflightHumanReviewBackend({ ...rows.get("a"), token: "a", humanReviewGroup: { id: "review" } }),
    { code: "NODE_IDENTITY_UNVERIFIED" });
});
test("a changed reviewed member stops its backend while an independent backend can proceed", async () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  const rows = new Map([
    ["a", { token: "a", digest: "a", consumerRoot: "C:/project", node: { kind: "local", root: "C:/root" }, targets: [] }],
    ["b", { token: "b", digest: "b", consumerRoot: "C:/project", node: { kind: "local", root: "C:/root" }, targets: [] }],
    ["c", { token: "c", digest: "c", consumerRoot: "C:/project", node: { kind: "remote", root: "/root",
      sshBinding: { hostname: "host", user: "u", port: 22 } }, targets: [] }],
  ]);
  const members = [...rows].map(([token, row]) => ({ token, digest: row.digest, consumerRoot: row.consumerRoot }));
  const grouping = api.groupHumanReviewBackends(rows), checked = [];
  api.humanReviews.set("review", { ...grouping, members, preflightedBackends: new Set(), stoppedBackends: new Set(), runningBackends: new Map() });
  api.assertHumanReviewGroup = async () => {};
  api.read = async token => structuredClone(rows.get(token));
  api.confirm = async params => { checked.push(params.token); if (params.token === "b") throw Object.assign(Error("changed"), { code: "PREVIEW_CHANGED" }); };
  const anchor = token => ({ ...rows.get(token), humanReviewGroup: { id: "review" } });
  await assert.rejects(api.preflightHumanReviewBackend(anchor("a")), { code: "PREVIEW_CHANGED" });
  await assert.rejects(api.preflightHumanReviewBackend(anchor("a")), { code: "CLEANUP_BATCH_STOPPED" });
  await api.preflightHumanReviewBackend(anchor("c"));
  assert.deepEqual(checked, ["a", "b", "c"]);
});
test("one backend is reserved while its entire review is rechecked", async () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  const rows = new Map(["a", "b"].map(token => [token, { token, digest: token, consumerRoot: "C:/project",
    node: { kind: "local", root: "C:/root" }, targets: [], humanReviewGroup: { id: "review" } }]));
  const members = [...rows.values()].map(({ token, digest, consumerRoot }) => ({ token, digest, consumerRoot }));
  const grouping = api.groupHumanReviewBackends(rows);
  const review = { ...grouping, members, preflightedBackends: new Set(), stoppedBackends: new Set(), runningBackends: new Map() };
  api.humanReviews.set("review", review);
  api.assertHumanReviewGroup = async () => {};
  api.read = async token => structuredClone(rows.get(token));
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  let held = false;
  api.confirm = async params => { if (params.token === "a" && !held) { held = true; entered(); await new Promise(resolve => { release = resolve; }); } };
  const first = rows.get("a"), second = rows.get("b");
  api.reserveHumanReviewBackend(first);
  const checking = api.preflightHumanReviewBackend(first, true);
  await started;
  assert.throws(() => api.reserveHumanReviewBackend(second), { code: "CLEANUP_BATCH_IN_FLIGHT" });
  assert.equal(review.stoppedBackends.size, 0);
  release();
  await checking;
  api.releaseHumanReviewBackend(first);
  api.reserveHumanReviewBackend(second);
  await api.preflightHumanReviewBackend(second, true);
  api.noteHumanReviewBackendStarted(first);
  assert.equal(review.runningBackends.get(grouping.backendKeys.get("b")), "b");
  api.releaseHumanReviewBackend(second);
});
test("legacy ledger import retains its publication source and never overwrites a raced record", async () => {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../cleanup-file-api.js"), "utf8");
  const start = source.indexOf("  async read(token, consumerRoot, expectedDigest) {"), end = source.indexOf("\n  /** Ownership is mandatory", start);
  assert.ok(start >= 0 && end > start);
  const token = "a".repeat(48), legacyPath = path.join("legacy", token + ".json"), target = path.join("ledger", token + ".json");
  const legacy = JSON.stringify({ token, digest: "digest", value: "旧数据" });
  for (const mode of ["normal", "raced", "denied"]) {
    const files = new Map([[legacyPath, legacy]]), events = [];
    const missing = () => Object.assign(Error("missing"), { code: "ENOENT" });
    const fakeFs = {
      async readFile(file) { if (!files.has(file)) throw missing(); return files.get(file); },
      async writeFile(file, text, options) { events.push("write"); assert.equal(options.flag, "wx"); assert.equal(options.encoding, "utf8"); files.set(file, text); },
      async link(from, to) {
        events.push("link");
        if (mode === "denied") throw Object.assign(Error("denied"), { code: "EACCES" });
        if (mode === "raced") { files.set(to, JSON.stringify({ token, digest: "new" })); throw Object.assign(Error("exists"), { code: "EEXIST" }); }
        files.set(to, files.get(from));
      },
      async rm() { throw Error("unexpected deletion"); },
    };
    const context = { fs: fakeFs, path, crypto: { randomBytes: () => ({ toString: () => "12345678" }) }, process,
      existingConsumerCleanupDir: async () => "ledger", requireConsumerRoot: value => value, copy: structuredClone,
      fail: code => { throw Object.assign(Error(code), { code }); } };
    const read = vm.runInNewContext("({" + source.slice(start, end).trim() + "}).read", context);
    const api = { previews: new Map(), ledgerBaselines: new WeakMap(), storageRoot: "legacy",
      ledgerLease: async () => ({ assertHeld: async () => {}, release: async () => { events.push("release"); } }) };
    await assert.rejects(read.call(api, token, "project", "wrong"), { code: "TOKEN_DIGEST_MISMATCH" });
    if (mode === "denied") await assert.rejects(read.call(api, token, "project", "digest"), { code: "EACCES" });
    else assert.equal((await read.call(api, token, "project", "digest")).digest, mode === "normal" ? "digest" : "new");
    assert.equal(files.get(legacyPath), legacy);
    const temp = [...files.keys()].find(file => file.includes(".migrating-"));
    assert.equal(files.get(temp), legacy);
    if (mode === "normal") assert.equal(files.get(target), legacy);
    if (mode === "raced") assert.equal(JSON.parse(files.get(target)).digest, "new");
    assert.deepEqual(events, ["write", "link", "release"]);
  }
});
test("parent preview rebinds current remote identity after isolation completion", async () => {
  const destination = "clean_dir/job-" + "a".repeat(48) + "/file";
  const row = { token: "f".repeat(48), digest: "digest", consumerRoot: "C:/project", action: "isolate",
    node: { kind: "remote", root: "/root", host: "host" }, rootIdentity: { path: "/root" }, operationId: "op",
    isolatedFinalized: true, isolatedDelete: { phase: "completed", operationId: "op", verifiedBy: "active_absence" } };
  const binding = { hostname: "host", user: "u", port: 22 }, calls = [];
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); },
    resolveRecoverySshBinding: async () => binding, verifyRecoverySshBinding: async () => calls.push("verified") });
  api.read = async () => structuredClone(row);
  api.checkedForRow = async (original, request) => { calls.push(request.action); assert.deepEqual(original.recoverySshBinding, binding);
    assert.equal(request.controlRootIdentity, undefined); return { rootIdentity: row.rootIdentity, eligible: false, targets: [] }; };
  const result = await api.previewIsolationParents({ isolationTokens: [row.token], consumerRoot: row.consumerRoot,
    finalizedDestinations: [{ token: row.token, destination }] });
  assert.equal(result.eligible, false);
  assert.deepEqual(calls, ["verified", "inspect-isolation-parents"]);
});
test("parent preview combines completed and still active isolation identities", async () => {
  const base = "clean_dir/job-" + "a".repeat(48), binding = { hostname: "host", user: "u", port: 22 };
  const node = { kind: "remote", root: "/root", host: "host" }, rootIdentity = { path: "/root" };
  const completed = { token: "3".repeat(48), action: "isolate", consumerRoot: "C:/project", node, rootIdentity, operationId: "op",
    isolatedFinalized: true, isolatedDelete: { phase: "completed", operationId: "op", verifiedBy: "active_absence" } };
  const active = { token: "4".repeat(48), action: "isolate", consumerRoot: "C:/project", node: { ...node, sshBinding: binding }, rootIdentity,
    controlRootIdentity: { path: "/control" }, targets: [{ destination: base + "/active", missing: false }] };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  api.read = async token => structuredClone(token === completed.token ? completed : active);
  api.checkedForRow = async (original, request) => { assert.deepEqual(original.node.sshBinding, binding);
    assert.deepEqual(request.controlRootIdentity, active.controlRootIdentity); return { rootIdentity, eligible: false, targets: [] }; };
  const result = await api.previewIsolationParents({ isolationTokens: [completed.token, active.token], consumerRoot: completed.consumerRoot,
    finalizedDestinations: [{ token: completed.token, destination: base + "/completed" }] });
  assert.equal(result.eligible, false);
});
test("reviewed parent can recognize a completed child after binding is pruned", async () => {
  const node = { kind: "remote", root: "/root", host: "host" }, rootIdentity = { path: "/root" };
  const parent = { token: "5".repeat(48), digest: "parent", consumerRoot: "C:/project", node: { ...node, sshBinding: { hostname: "host" } }, rootIdentity,
    isolationParentCleanup: true, includeIsolatedArtifacts: true, confirmations: 2, artifactSnapshotToken: "snapshot", artifactSnapshotDigest: "snapshot-digest",
    sourceIsolationTokens: ["child"] };
  const child = { token: "child", action: "isolate", node, rootIdentity, operationId: "op", isolatedFinalized: true,
    isolatedDelete: { phase: "completed", operationId: "op", verifiedBy: "active_absence", executorExitCode: 0 } };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  const members = [{ token: parent.token, digest: parent.digest, consumerRoot: parent.consumerRoot }];
  parent.humanReviewGroup = { id: "review", members };
  api.humanReviews.set("review", { members, isCurrent: () => true });
  api.read = async token => structuredClone(token === parent.token ? parent : child);
  api.previews.set("snapshot", { digest: "snapshot-digest", consumerRoot: parent.consumerRoot, expiresAt: Date.now() - 1 });
  let calls = 0;
  api.executeIsolationParents = async () => { calls++; };
  await api.scheduleConfirmedIsolationParents(parent.token, parent.consumerRoot);
  assert.equal(calls, 1);
});
test("reviewed parents wait for every child and serialize on the backend", async () => {
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  const members = ["p1", "p2"].map(token => ({ token, digest: token, consumerRoot: "C:/project" }));
  const parents = members.map((member, index) => ({ ...member, isolationParentCleanup: true, includeIsolatedArtifacts: true,
    confirmations: 2, sourceIsolationTokens: ["s" + (index + 1)], artifactSnapshotToken: "snapshot" + index,
    artifactSnapshotDigest: "digest" + index, rootIdentity: { path: "/project" }, node: { kind: "local", root: "/project" }, humanReviewGroup: { id: "review", members } }));
  const sources = [1, 2].map(index => ({ token: "s" + index, operationId: "op" + index,
    isolatedDelete: { phase: index === 1 ? "completed" : "executing", operationId: "op" + index, verifiedBy: "active_absence", executorExitCode: 0 } }));
  const rows = new Map([...parents, ...sources].map(row => [row.token, row]));
  api.read = async token => structuredClone(rows.get(token));
  api.save = async row => { rows.set(row.token, structuredClone(row)); };
  api.humanReviews.set("review", { members, isCurrent: () => true, backendKeys: new Map(members.map(row => [row.token, "backend"])),
    stoppedBackends: new Set(), runningBackends: new Map() });
  parents.forEach((parent, index) => api.previews.set(parent.artifactSnapshotToken, { digest: parent.artifactSnapshotDigest,
    targets: [{ relativePath: "isolated" + index, type: "directory", device: "1", inode: String(index + 2) }] }));
  let present = false;
  api.checkedForRow = async (parent, request) => ({ rootIdentity: parent.rootIdentity,
    targets: request.entries.map(entry => ({ ...entry, status: present ? "replaced" : "gone" })) });
  const sent = [];
  api.scheduleConfirmedIsolationParents = async token => { sent.push(token); rows.get(token).parentOutcome = "executing"; };
  await api.queueConfirmedIsolationParents("p1", "C:/project");
  assert.deepEqual(sent, []);
  rows.get("s2").isolatedDelete.phase = "completed";
  present = true; await api.queueConfirmedIsolationParents("p2", "C:/project"); assert.deepEqual(sent, []);
  assert.equal(api.humanReviews.get("review").stoppedBackends.has("backend"), true);
  // The following drain represents a newly reviewed batch.
  api.humanReviews.get("review").stoppedBackends = new Set(); present = false;
  await api.queueConfirmedIsolationParents("p2", "C:/project");
  assert.deepEqual(sent, ["p1"]);
  const original = structuredClone(rows.get("p1"));
  rows.get("p1").isolationParentsCompleted = true;
  await api.queueConfirmedIsolationParents("p1", "C:/project", original);
  assert.deepEqual(sent, ["p1", "p2"]);
});
test("terminal status uses its exact digest without retaining a recovery binding", async () => {
  const row = { token: "2".repeat(48), digest: "digest", operationId: "operation", consumerRoot: "C:/project", action: "delete",
    node: { kind: "remote", root: "/root", host: "host" }, authorizationMode: "confirmed_paths", finalized: true, batchExecuting: false,
    batchReceipt: { operationId: "operation", action: "delete-fast", phase: "completed", exitCode: 0 } };
  const api = new CleanupFileApi({ storageRoot: "unused", transport: async () => { throw Error("unexpected transport"); } });
  api.read = async () => structuredClone(row);
  const result = await api.status({ token: row.token, consumerRoot: row.consumerRoot, backendDigest: row.digest,
    expectedSshBinding: { hostname: "host", user: "u", port: 22 } });
  assert.equal(result.finalized, true);
  assert.equal(result.node.sshBinding, undefined);
  assert.equal(result.recoverySshBinding, undefined);
  await assert.rejects(api.status({ token: row.token, consumerRoot: row.consumerRoot, backendDigest: "wrong",
    expectedSshBinding: { hostname: "host", user: "u", port: 22 } }), { code: "SSH_BINDING_CHANGED" });
});
test("deleteOnly forwards the reviewed destination without requiring a source", async () => {
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "../extension.js"), "utf8");
  const start = source.indexOf("async function syncServerToServer("), end = source.indexOf("\nconst BATCH_HASH_QUIET_SECONDS", start);
  assert.ok(start >= 0 && end > start);
  let forwarded;
  const sync = vm.runInNewContext("(" + source.slice(start, end) + ")", {
    directSyncTarget(value, label) { assert.equal(label, "目标"); return value; }, directSyncRelativePath: value => value,
    deleteProjectPath: async options => { forwarded = options; return { state: "accepted" }; },
  });
  const destination = { host: "worker", remotePath: "/root" };
  const result = await sync({ destination, relativePath: "output", directory: true, deleteOnly: true,
    cleanupToken: "token", cleanupDigest: "digest", consumerRoot: "C:/project" });
  assert.equal(result.state, "accepted");
  assert.equal(forwarded.target, destination);
  assert.equal(forwarded.relativePath, "output");
  assert.equal(forwarded.cleanupToken, "token");
});
