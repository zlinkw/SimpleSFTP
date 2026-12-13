"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { atomicWriteText } = require("./state-store");
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const cleanupNodeIdentity = (value, root) => value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.bootId || "")
  && /^\d+$/.test(value.user || "") && value.user === root?.user ? { bootId: value.bootId, user: value.user } : null;
const batchSafetyFailure = error => ["PARENT_CD_FAILED", "ROOT_IDENTITY_CHANGED", "CONTROL_ROOT_CHANGED", "ENTRY_IDENTITY_CHANGED",
  "TYPE_CHANGED", "UNCERTAIN_TYPE", "PROTECTED_PATH", "PROTECTED_DESCENDANT", "PATH_ESCAPE", "UNSAFE_PATH", "UNSAFE_ROOT",
  "LINK_OR_REPARSE_POINT", "CROSS_FILESYSTEM", "MOUNT_ESCAPE", "MISSING_TARGET", "IDENTITY_CHANGED", "CONTENT_CHANGED", "PREVIEW_CHANGED",
  "CLEANUP_TARGET_CHANGED", "DIRECTORY_INVENTORY_CHANGED"].includes(String(error?.code || ""));
function managedExecutorBinding(executor) {
  if (!executor || !/^@\d+$/.test(String(executor.windowId || "")) || !/^%\d+$/.test(String(executor.paneId || "")))
    fail("CLEANUP_WINDOW_BINDING_UNVERIFIED");
  return { windowId: executor.windowId, paneId: executor.paneId };
}
const compactExecutorFailure = failure => ({ code: String(failure?.code || "CLEANUP_FAILED"),
  ...(failure?.notStarted === true ? { notStarted: true } : {}),
  ...(failure?.mutationStarted === false ? { mutationStarted: false } : {}),
  ...(["structured_response", "remote_window_exit", "local_managed_exit"].includes(failure?.endProof) ? { endProof: failure.endProof } : {}),
  ...(Number.isInteger(failure?.exitCode) ? { exitCode: failure.exitCode } : {}) });
const completedNode = node => { const { sshBinding: _binding, ...identity } = node; return identity; };
const compactIsolationParents = row => ({ token: row.token, digest: row.digest, operationId: row.operationId,
  consumerRoot: row.consumerRoot, node: completedNode(row.node), rootIdentity: row.rootIdentity, action: "delete",
  authorizationMode: "confirmed_paths", isolationParentCleanup: true, isolationParentsCompleted: true,
  parentOutcome: "completed", ...(row.notStarted === true ? { notStarted: true } : {}), parentReceipt: { operationId: row.operationId, action: "prune-isolation-parents", phase: "completed",
    ...(Number.isInteger(row.parentReceipt?.exitCode) ? { exitCode: row.parentReceipt.exitCode } : {}) },
  ...(row.parentExecutorFailed ? { parentExecutorFailed: compactExecutorFailure(row.parentExecutorFailed) } : {}),
  ...(row.failureLogError ? { failureLogError: true } : {}) });
const protectedPeerHash = value => hash({ target: value?.target, peers: value?.peers });
function assertReviewedAliases(previous, current) {
  for (const alias of current?.aliases || []) if (alias.state === "same_directory"
      && !(previous?.aliases || []).some(item => item.state === "same_directory" && item.workerId === alias.workerId
        && item.host === alias.host && item.user === alias.user && item.hostname === alias.hostname && item.port === alias.port && item.path === alias.path))
    fail("CLEANUP_TARGET_CHANGED", "新核实的同目录节点未显示在两页审核中，请重新预览。");
}
// Binary numbers avoid JavaScript/Python decimal and exponent formatting differences.
const canonical = value => typeof value === "number" ? "n" + (() => {
  if (!Number.isFinite(value)) fail("CLEANUP_INPUT_CHANGED");
  const bytes = Buffer.alloc(8); bytes.writeDoubleBE(value === 0 ? 0 : value); return bytes.toString("hex");
})() : Array.isArray(value) ? "[" + value.map(row => canonical(row) ?? "null").join(",") + "]" : value && typeof value === "object"
  ? "{" + Object.keys(value).filter(key => value[key] !== undefined).sort((a,b) => Buffer.compare(Buffer.from(a),Buffer.from(b)))
    .map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}" : JSON.stringify(value);
const targetHash = value => crypto.createHash("sha256").update(canonical(value)).digest("hex");
const copy = value => JSON.parse(JSON.stringify(value));
const retainFailureDetail = (stored, memory) => stored && memory
  && JSON.stringify(compactExecutorFailure(stored)) === JSON.stringify(compactExecutorFailure(memory))
  ? { ...stored, ...memory } : stored;
const retainPreviewInventory = (targets, priorTargets) => targets.map((target, index) => {
  const prior = priorTargets?.[index];
  if (!prior || target.missing || ["absolutePath", "type", "device", "inode", "size", "mtime"]
      .some(key => target[key] !== prior[key])) return target;
  return { ...target, ...(prior.fingerprint !== undefined ? { fingerprint: prior.fingerprint } : {}),
    ...(prior.inventory !== undefined ? { inventory: copy(prior.inventory) } : {}),
    ...(prior.snapshotMode === "stream-v1" ? { snapshotMode: prior.snapshotMode, snapshotCount: prior.snapshotCount } : {}) };
});
const hasFastSnapshot = target => /^[a-f0-9]{64}$/.test(String(target.fingerprint || "")) &&
  (target.snapshotMode === undefined && Array.isArray(target.inventory) || target.type === "directory" && target.snapshotMode === "stream-v1" &&
    target.inventory === undefined && Number.isSafeInteger(target.snapshotCount) && target.snapshotCount > 50000 && target.snapshotCount <= 2000000);
const FAST_VERIFY_BATCH_LIMIT = 5000; // engine FAST_BATCH_LIMIT parity, counted in EXPANDED verify entries
const isFastDeleteRow = row => row.authorizationMode === "confirmed_paths" && row.action === "delete";
const failureExitKnown = (failure, node) => failure?.notStarted === true || Number.isInteger(failure?.exitCode)
  && (node?.kind === "local" && failure.endProof === "local_managed_exit"
    || node?.kind === "remote" && failure.endProof === "remote_window_exit");
const fastExitKnown = row => row.batchExecutorFailed ? failureExitKnown(row.batchExecutorFailed, row.node) : row.notStarted === true
  || row.batchReceipt?.operationId === row.operationId && row.batchReceipt?.action === "delete-fast"
    && row.batchReceipt?.phase === "completed" && row.batchReceipt.exitCode === 0;
const parentExitKnown = row => row.parentExecutorFailed ? failureExitKnown(row.parentExecutorFailed, row.node) : row.notStarted === true
  || row.parentReceipt?.operationId === row.operationId && row.parentReceipt?.action === "prune-isolation-parents"
    && row.parentReceipt?.phase === "completed" && row.parentReceipt.exitCode === 0;
const isolatedExitKnown = (lifecycle, node) => lifecycle?.executorFailure ? failureExitKnown(lifecycle.executorFailure, node)
  : lifecycle?.error ? lifecycle.error.notStarted === true || lifecycle.executorStopped === true
      && failureExitKnown({ ...lifecycle.error, endProof: lifecycle.endProof }, node)
    : lifecycle?.notStarted === true || lifecycle?.executorExitCode === 0
      || lifecycle?.receipt?.operationId === lifecycle?.operationId && lifecycle?.receipt?.phase === "completed"
        && lifecycle.receipt.action === "delete-fast" && lifecycle.receipt.exitCode === 0;
// A delayed settlement of a previous review must never release a new review's reservation.
// Existing ledgers used one maintenance key per isolation token.
const isolatedReservationKey = (token, lifecycle) => token + ":maintenance"
  + (lifecycle?.reservationByReview === true ? ":" + lifecycle.parentCleanupToken : "");
const isolatedReviewFailed = (row, lifecycle) => Boolean(row.operationId && lifecycle?.operationId === row.operationId
  && lifecycle.parentCleanupToken && isolatedExitKnown(lifecycle, row.node)
  && (lifecycle.phase === "failed" && (lifecycle.error?.notStarted === true || lifecycle.error?.mutationStarted === false)
      || lifecycle.phase === "unknown" && lifecycle.executorStopped === true));
// The only remote deletion chain runs a content-addressed engine program that
// was pinned into the protected managed program area; requests never carry a
// copy of the source through argv. Commands stay far below the Windows argv
// quoting budget because only a fixed short invocation crosses the wire.
const REMOTE_COMMAND_BUDGET = 20000;
const RUNTIME_PROGRAM_DIR = "clean_dir/.operations/managed";
function runtimeProgramRelativePath(sha256) {
  if (!/^[a-f0-9]{64}$/.test(String(sha256))) fail("INVALID_REQUEST");
  return RUNTIME_PROGRAM_DIR + "/runtime-" + sha256 + ".py";
}
function runtimePrepareRequest({ root, source, rootIdentity, controlAnchor }) {
  if (typeof source !== "string" || !source || Buffer.byteLength(source) > 262144) fail("INVALID_REQUEST");
  const sha256 = crypto.createHash("sha256").update(source).digest("hex");
  const request = { action: "runtime-prepare", root, runtimeSha256: sha256, runtimeSource: source };
  if (controlAnchor !== undefined) {
    if (!controlAnchor || typeof controlAnchor.path !== "string" || !path.posix.isAbsolute(controlAnchor.path)
      || path.posix.normalize(controlAnchor.path) !== controlAnchor.path || typeof controlAnchor.device !== "string"
      || typeof controlAnchor.inode !== "string" || typeof controlAnchor.machine !== "string"
      || typeof controlAnchor.user !== "string" || !(root === controlAnchor.path || root.startsWith(controlAnchor.path.replace(/\/+$/, "") + "/"))) fail("INVALID_REQUEST");
    request.controlAnchor = copy(controlAnchor);
  }
  // The identity travels as the real {path,device,inode,machine,user} object
  // contract when one is already known; the engine and installer must observe
  // the very same verified root or the install is refused. A wrong shape is
  // an explicit error, never a silently dropped field.
  if (rootIdentity !== undefined && rootIdentity !== null) {
    if (typeof rootIdentity !== "object" || typeof rootIdentity.path !== "string" || !rootIdentity.path
      || typeof rootIdentity.device !== "string" || typeof rootIdentity.inode !== "string") fail("INVALID_REQUEST");
    request.rootIdentity = copy(rootIdentity);
  }
  return { sha256, programRelativePath: runtimeProgramRelativePath(sha256), request };
}
// The bounded short installer never creates before checking: the root itself
// is first pinned through O_DIRECTORY|O_NOFOLLOW and its identity is derived
// from that very pinned fd (device+inode of the open, never of a later
// re-stat), so a same-device inode swap between checks is refused with
// ROOT_IDENTITY_CHANGED before any creation. Every managed-program component
// is opened through the pinned dir_fd chain (a missing level is only created
// after its parent fd is proven), mounts and reparse points are refused, the
// directory owner must be the executing user, and the program itself is
// created O_EXCL with a write loop until the last byte, fsync and full
// read-back. The installer is POSIX-openat-only and FAIL-CLOSED: a missing
// O_NOFOLLOW/O_DIRECTORY flag or dir_fd capability aborts with
// RUNTIME_CAPABILITY_UNAVAILABLE before any mkdir or write — there is no
// weaker path-based fallback (the old plain_chain downgrade is removed).
// This only bounds the remote short installer: local nodes execute the engine
// directly (its own platform path_guard), so Windows local cleanup is
// unaffected. First installs bind and return the verified root identity; a
// supplied identity must match the pinned fd exactly.
const RUNTIME_PREPARE_BOOTSTRAP = [
  "import hashlib,json,os,socket,stat,sys",
  "def out(code,detail=''):",
  "    sys.stdout.write(json.dumps({'ok':False,'error':{'code':code,'message':detail}}));raise SystemExit(1)",
  "def done(state):",
  "    sys.stdout.write(json.dumps({'ok':True,'state':state,'runtimeSha256':sha,'programRelativePath':'" + RUNTIME_PROGRAM_DIR + "/runtime-'+sha+'.py','rootIdentity':identity}));raise SystemExit(0)",
  "try:",
  "    req=json.loads(sys.stdin.buffer.read(4194304).rstrip(b" + "\"\\x00\"" + ").decode('utf-8'))",
  "except Exception:",
  "    out('INVALID_REQUEST')",
  "if not isinstance(req,dict) or req.get('action')!='runtime-prepare':out('INVALID_REQUEST')",
  "src=req.get('runtimeSource');sha=req.get('runtimeSha256')",
  "if not isinstance(src,str) or not isinstance(sha,str):out('INVALID_REQUEST')",
  "code=src.encode('utf-8')",
  "if len(code)==0 or len(code)>262144 or len(sha)!=64 or hashlib.sha256(code).hexdigest()!=sha:out('RUNTIME_CODE_MISMATCH')",
  "root=req.get('root')",
  "if not isinstance(root,str) or not os.path.isabs(root) or chr(0) in root or '..' in root.replace(chr(92),'/').split('/'):out('UNSAFE_ROOT')",
  "anchor=req.get('controlAnchor')",
  "isolated=os.environ.get('SIMPLE_EXPERIMENT_ISOLATED_PROJECT')",
  "if isolated is not None:",
  "    if not os.path.isabs(isolated) or isolated=='/' or os.path.realpath(isolated)!=isolated:out('CLEANUP_ISOLATED_PROJECT_INVALID')",
  "    if anchor is None:",
  "        if root!=isolated:out('CLEANUP_ISOLATED_PROJECT_INVALID')",
  "    elif not isinstance(anchor,dict) or not isinstance(anchor.get('path'),str) or not (anchor['path']==isolated or anchor['path'].startswith(isolated+'/')) or not root.startswith(isolated+'/'):out('CONTROL_ROOT_INVALID')",
  "if anchor is not None:",
  "    if not isinstance(anchor,dict) or not isinstance(anchor.get('path'),str) or not os.path.isabs(anchor['path']) or os.path.normpath(anchor['path'])!=anchor['path'] or os.path.normpath(root)!=root or not (root==anchor['path'] or root.startswith(anchor['path'].rstrip('/')+'/')):out('CONTROL_ROOT_INVALID')",
  "    for capability in ('O_RDONLY','O_NOFOLLOW','O_DIRECTORY'):",
  "        if not hasattr(os,capability):out('RUNTIME_CAPABILITY_UNAVAILABLE',capability)",
  "    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW",
  "    if os.path.realpath(anchor['path'])!=anchor['path']:out('CONTROL_PATH_INVALID')",
  "    try:",
  "        afd=os.open(anchor['path'],flags)",
  "        ast=os.fstat(afd)",
  "        if str(ast.st_dev)!=anchor.get('device') or str(ast.st_ino)!=anchor.get('inode') or socket.gethostname()!=anchor.get('machine') or str(os.getuid())!=anchor.get('user'):out('CONTROL_ROOT_CHANGED')",
  "        base_dev=ast.st_dev; current=anchor['path']",
  "        for part in ([] if root==anchor['path'] else os.path.relpath(root,anchor['path']).split('/')):",
  "            if part in ('','.','..'):out('CONTROL_ROOT_INVALID')",
  "            current=os.path.join(current,part)",
  "            try: os.mkdir(part,mode=0o700,dir_fd=afd)",
  "            except FileExistsError: pass",
  "            child=os.open(part,flags,dir_fd=afd); info=os.fstat(child)",
  "            if not stat.S_ISDIR(info.st_mode) or info.st_dev!=base_dev or info.st_uid!=os.getuid() or os.path.ismount(current) or os.path.realpath(current)!=current:out('CONTROL_PATH_INVALID',current)",
  "            os.close(afd); afd=child",
  "        os.close(afd)",
  "    except (OSError,NotImplementedError,ValueError,AttributeError) as error:out('CONTROL_ROOT_PREPARE_FAILED',str(error))",
  "if os.path.normpath(os.path.realpath(root))!=os.path.normpath(root) or not os.path.isdir(root):out('ROOT_IDENTITY_CHANGED')",
  "cursor=root",
  "while cursor!=os.path.dirname(cursor):",
  "    info=os.lstat(cursor)",
  "    if stat.S_ISLNK(info.st_mode) or getattr(info,'st_file_attributes',0)&1024:out('LINK_OR_REPARSE_POINT',cursor)",
  "    cursor=os.path.dirname(cursor)",
  "import re as _re",
  "mounts=set()",
  "try:",
  "    if os.path.exists('/proc/self/mountinfo'):",
  "        with open('/proc/self/mountinfo','r',encoding='utf-8') as stream:",
  "            mounts={os.path.abspath(_re.sub(r'\\\\([0-7]{3})',lambda m:chr(int(m.group(1),8)),line.split()[4])) for line in stream if len(line.split())>4}",
  "except OSError:",
  "    pass",
  "for capability in ('O_RDONLY','O_WRONLY','O_CREAT','O_EXCL','O_NOFOLLOW','O_DIRECTORY'):",
  "    if not hasattr(os,capability):out('RUNTIME_CAPABILITY_UNAVAILABLE',capability)",
  "DIRS=('clean_dir','.operations','managed')",
  "def fail_open(error,chain):",
  "    out('LINK_OR_REPARSE_POINT' if getattr(error,'errno',None) in (40,62) else 'RUNTIME_PROGRAM_PREPARE_FAILED',chain+':'+str(error))",
  "FLAGS=os.O_DIRECTORY|os.O_NOFOLLOW",
  "try:",
  "    fd=os.open(root,os.O_RDONLY|FLAGS)",
  "except OSError as error:",
  "    fail_open(error,root)",
  "info=os.fstat(fd)",
  "if not stat.S_ISDIR(info.st_mode):out('UNSAFE_ROOT',root)",
  "identity={'path':root,'device':str(info.st_dev),'inode':str(info.st_ino),'machine':socket.gethostname(),'user':str(os.getuid()) if hasattr(os,'getuid') else os.environ.get('USERNAME','')}",
  "if req.get('rootIdentity') is not None and req['rootIdentity']!=identity:out('ROOT_IDENTITY_CHANGED')",
  "root_dev=info.st_dev",
  "def pinned_chain(fd):",
  "    chain=root",
  "    for name in DIRS:",
  "        chain=chain+'/'+name",
  "        if os.path.ismount(chain) or chain in mounts:out('MOUNT_ESCAPE',chain)",
  "        try:",
  "            child=os.open(name,os.O_RDONLY|FLAGS,dir_fd=fd)",
  "        except FileNotFoundError:",
  "            try:",
  "                os.mkdir(name,mode=0o700,dir_fd=fd)",
  "            except FileExistsError:",
  "                pass",
  "            except OSError as error:",
  "                out('RUNTIME_PROGRAM_PREPARE_FAILED',chain+':'+str(error))",
  "            try:",
  "                child=os.open(name,os.O_RDONLY|FLAGS,dir_fd=fd)",
  "            except OSError as error:",
  "                fail_open(error,chain)",
  "        except OSError as error:",
  "            fail_open(error,chain)",
  "        info=os.fstat(child)",
  "        if not stat.S_ISDIR(info.st_mode) or info.st_dev!=root_dev:out('MOUNT_ESCAPE',chain)",
  "        if os.path.ismount(chain) or chain in mounts:out('MOUNT_ESCAPE',chain)",
  "        if hasattr(os,'getuid') and info.st_uid!=os.getuid():out('RUNTIME_PROGRAM_PREPARE_FAILED',chain+' 归属不符')",
  "        os.close(fd)",
  "        fd=child",
  "    return fd",
  "try:",
  "    dirfd=pinned_chain(fd)",
  "except (NotImplementedError,ValueError,AttributeError) as error:",
  "    out('RUNTIME_CAPABILITY_UNAVAILABLE','dir_fd:'+str(error))",
  "progname='runtime-'+sha+'.py'",
  "def verify_existing():",
  "    try:",
  "        pfd=os.open(progname,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=dirfd)",
  "    except OSError as error:",
  "        fail_open(error,progname)",
  "    info=os.fstat(pfd)",
  "    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_size!=len(code):out('RUNTIME_PROGRAM_MISMATCH',progname)",
  "    handle=os.fdopen(pfd,'rb')",
  "    same=handle.read()==code",
  "    handle.close()",
  "    if not same:out('RUNTIME_PROGRAM_MISMATCH',progname)",
  "try:",
  "    _probe=os.open(progname,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=dirfd)",
  "    os.close(_probe)",
  "    verify_existing();done('verified')",
  "except FileNotFoundError:",
  "    pass",
  "except OSError as error:",
  "    fail_open(error,progname)",
  "try:",
  "    fd2=os.open(progname,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=dirfd)",
  "except FileExistsError:",
  "    verify_existing();done('verified')",
  "except OSError as error:",
  "    fail_open(error,progname)",
  "view=memoryview(code);written=0",
  "while written<len(code):",
  "    written+=os.write(fd2,view[written:])",
  "os.fsync(fd2)",
  "info=os.fstat(fd2)",
  "if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:out('RUNTIME_PROGRAM_MISMATCH',progname)",
  "os.close(fd2)",
  "verify_existing()",
  "done('installed')",
].join("\n");
function remoteRuntimePrepareCommand(shellQuote) {
  const command = "python3 -B -c " + shellQuote(RUNTIME_PREPARE_BOOTSTRAP);
  if (command.length > REMOTE_COMMAND_BUDGET) fail("REMOTE_COMMAND_TOO_LARGE");
  return command;
}
function remoteRuntimeCommand(programPath, shellQuote) {
  if (typeof programPath !== "string" || !programPath.startsWith("/") || programPath.includes("\0")) fail("UNSAFE_ROOT");
  const command = "python3 -B -X utf8 " + shellQuote(programPath);
  if (command.length > REMOTE_COMMAND_BUDGET) fail("REMOTE_COMMAND_TOO_LARGE");
  return command;
}
// One synchronous, memory-only projection of the three transfer-activity sets. The cleanup guard and the read-only
// transfers.list route must agree on exactly this value, so the predicate is written once here instead of twice.
// A status that is not one of the terminal names stays busy (fail closed). Nothing here reads the filesystem, the
// network or any ledger, and a raw workspace key never leaves the projection: queue keys travel as one-way hashes only.
const TERMINAL_TRANSFER_STATUSES = new Set(["completed", "failed", "cancelled"]);
const MAX_BUSY_ROWS = 12;
// 文本化只用于输出：恶意/异常 toString 不得让守卫抛出别的错误码，兜底成空串后仍按原值判忙。
const busyText = (value, max = 40) => { try { return String(value ?? "").slice(0, max).replace(/[\u0000-\u001f]/g, " "); } catch { return ""; } };
// 终态判定必须用 status 原值：0.2.102 用的是 ["completed","failed","cancelled"].includes(row.status)（SameValueZero），
// new String("completed")、自定义 toString 的 {toString:()=>"completed"} 在原版里都不算终态，判忙之前绝不能先转成文本。
const busyStatusText = status => typeof status === "string" ? busyText(status, 32) || "unknown" : "unknown";
// 队列键是一向哈希：无法文本化的键也要计入忙（原版 uploadQueues.size 无条件计数），但绝不外泄原值。
const queueKeyHash = key => { let text; try { text = String(key).toLowerCase(); } catch { text = "unstringifiable:" + typeof key; }
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12); };
// 清理的生产事实由服务端路由登记；它仍是修改，目标冲突由路径租约处理。
// 方法名、客户端参数、非布尔标记都换不到豁免；同时声明只读观测身份的自相矛盾行也无效；
// 缺事实的行一律继续按写入计忙（fail closed）。
const maintenanceCleanupRow = row => Boolean(row) && row.maintenanceCleanup === true && row.remoteMutation === true && row.readObserver !== true;
function transferBusySnapshot(collections = {}, identity = {}) {
  // 只读观测身份只认控制器携带的生产事实（路由证明的 readObserver 且明确非远端变更）；
  // 缺任一项、值为 null 或状态异常的行都继续按写入计忙，绝不因为名字像只读就放行。
  const readOnlyObserver = row => Boolean(row) && row.readObserver === true && row.remoteMutation === false;
  // 自身豁免只认调用上下文里由服务端路由登记的那一个控制器对象（对象同一性）。
  // 控制器 id 由服务端生成、operationId 可被客户端 _operationId 指定，因此两者都不作为豁免依据；
  // 缺上下文、非同一对象或其他任何在途行一律继续按写入计忙（fail closed）。
  const self = collections.self && typeof collections.self === "object" ? collections.self : null;
  const nonTerminalRows = [...(collections.transfers || [])]
    // Set.has(原值) 与原版 Array.includes(原值) 同语义；缺 row.status（含 null 行）按非终态计忙，比原版崩溃更保守。
    .filter(row => !TERMINAL_TRANSFER_STATUSES.has(row && row.status))
    .map(row => ({ readOnlyObserver: readOnlyObserver(row), selfAttempt: Boolean(self) && row === self, id: busyText(row && row.id), status: busyStatusText(row && row.status),
      ...(row && row.operation ? { operation: busyText(row.operation) } : {}), ...(row && row.phase ? { phase: busyText(row.phase) } : {}),
      // 维护标记只在生产事实成立时随证据行携带；缺标记的行形状与 0.2.110 完全一致。
      ...(maintenanceCleanupRow(row) ? { maintenanceCleanup: true } : {}) }));
  // 清理不占用全局传输忙，具体目标仍由路径租约互斥。
  const blockingTransferCount = nonTerminalRows.filter(row => row.readOnlyObserver !== true && row.selfAttempt !== true && row.maintenanceCleanup !== true).length;
  const uploadOperations = [...(collections.uploadOperations || [])]
    .map(row => ({ id: busyText(row.id), ...(row.stage ? { stage: busyText(row.stage) } : {}) }));
  const keys = [...(collections.uploadQueueKeys || [])];
  const snapshot = {
    schemaVersion: 1,
    observedAt: busyText(identity.observedAt, 40),
    instanceId: busyText(identity.instanceId, 60),
    // 忙判定只认真正可能改动文件系统的传输（写入/未知状态）；被生产事实证明的只读观测
    // （清理预览/巡检、代码清单等）不再互相对撞，但逐条保留在快照里，当时在途的事实不会被抹掉。
    busy: blockingTransferCount > 0 || uploadOperations.length > 0 || keys.length > 0,
    activeTransferCount: nonTerminalRows.length,
    blockingTransferCount,
    observerTransferCount: nonTerminalRows.filter(row => row.readOnlyObserver === true).length,
    maintenanceTransferCount: nonTerminalRows.filter(row => row.maintenanceCleanup === true).length,
    selfAttemptCount: nonTerminalRows.filter(row => row.selfAttempt === true).length,
    activeTransfers: nonTerminalRows.slice(0, MAX_BUSY_ROWS),
    uploadOperationCount: uploadOperations.length,
    uploadOperations: uploadOperations.slice(0, MAX_BUSY_ROWS),
    uploadQueueCount: keys.length,
    uploadQueues: { count: keys.length, keyHashes: keys.slice(0, MAX_BUSY_ROWS).map(queueKeyHash) },
  };
  if (nonTerminalRows.length > MAX_BUSY_ROWS || uploadOperations.length > MAX_BUSY_ROWS || keys.length > MAX_BUSY_ROWS) snapshot.truncated = true;
  return snapshot;
}
// Only the projection's own shape may travel inside an error: an unrelated object can never smuggle extra fields.
function busyEvidence(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.schemaVersion !== 1) return undefined;
  const row = (value, fields) => value && typeof value === "object"
    ? Object.fromEntries(fields.filter(field => typeof value[field] === "string" && value[field]).map(field => [field, String(value[field]).slice(0, 40)])) : null;
  const pick = (value, fields) => Array.isArray(value) ? value.map(item => row(item, fields)).filter(Boolean).slice(0, MAX_BUSY_ROWS) : [];
  const queues = snapshot.uploadQueues && typeof snapshot.uploadQueues === "object" ? snapshot.uploadQueues : {};
  const hashes = Array.isArray(queues.keyHashes) ? queues.keyHashes.filter(key => /^[0-9a-f]{6,64}$/.test(String(key))).map(String).slice(0, MAX_BUSY_ROWS) : [];
  const counts = name => Number.isInteger(snapshot[name]) && snapshot[name] >= 0 ? snapshot[name] : undefined;
  const transferRow = value => { const base = row(value, ["id", "status", "operation", "phase"]); if (!base) return null;
    // 只读观测标记是白名单里的布尔事实：外部对象无法伪造出别的字段。
    base.readOnlyObserver = value.readOnlyObserver === true; base.selfAttempt = value.selfAttempt === true;
    // 维护标记同样只认真布尔，且只在成立时出现（缺标记的行形状保持不变）。
    if (value.maintenanceCleanup === true) base.maintenanceCleanup = true;
    return base; };
  const transferRows = Array.isArray(snapshot.activeTransfers) ? snapshot.activeTransfers.map(transferRow).filter(Boolean).slice(0, MAX_BUSY_ROWS) : [];
  const evidence = {
    schemaVersion: 1, observedAt: busyText(snapshot.observedAt, 40), instanceId: busyText(snapshot.instanceId, 60),
    busy: snapshot.busy === true,
    activeTransferCount: counts("activeTransferCount") ?? transferRows.length,
    blockingTransferCount: counts("blockingTransferCount") ?? transferRows.filter(item => item.readOnlyObserver !== true).length,
    observerTransferCount: counts("observerTransferCount") ?? transferRows.filter(item => item.readOnlyObserver === true).length,
    maintenanceTransferCount: counts("maintenanceTransferCount") ?? transferRows.filter(item => item.maintenanceCleanup === true).length,
    selfAttemptCount: counts("selfAttemptCount") ?? transferRows.filter(item => item.selfAttempt === true).length,
    activeTransfers: transferRows,
    uploadOperationCount: counts("uploadOperationCount") ?? 0, uploadOperations: pick(snapshot.uploadOperations, ["id", "stage"]),
    uploadQueueCount: counts("uploadQueueCount") ?? counts("queueCount") ?? hashes.length,
    uploadQueues: { count: counts("uploadQueueCount") ?? hashes.length, keyHashes: hashes },
  };
  if (snapshot.truncated === true) evidence.truncated = true;
  return evidence;
}
function fail(code, message = code, details = {}) { const error = new Error(message); error.code = code; error.apiCode = code === "CONFIRM_REQUIRED" ? 2001 : 2010; error.apiData = { code };
  for (const key of ["blockingPath", "reason"]) if (typeof details[key] === "string" && details[key]) error.apiData[key] = details[key].slice(0, 4096);
  // The refuse-moment busy snapshot travels with the refusal: a later idle projection must never overwrite what
  // was actually in flight when the guard said no, and the caller never has to guess from a bare code string.
  const busy = busyEvidence(details.busy); if (busy) error.apiData.busy = busy;
  // The engine's explicit batch-phase fact travels with the error: a retry is
  // only admissible when it proves the refused batch mutated nothing.
  if (typeof details.mutationStarted === "boolean") error.mutationStarted = details.mutationStarted;
  if (details.localExecutorExited === true) error.localExecutorExited = true;
  if (details.remoteExecutorExited === true) error.remoteExecutorExited = true;
  if (Number.isInteger(details.exitCode)) error.exitCode = details.exitCode;
  if (typeof details.executorOutput === "string") error.executorOutput = details.executorOutput;
  throw error; }

// r17-D consumerRoot: a cleanup token is an authorized-mutation batch and its ledger now lives
// INSIDE the consuming local project (the project that issued the cleanup), never in a shared
// global folder. row.node.root is the REMOTE target root and is never the local consumer. Every
// token read/write must carry the local absolute consumer root; memory previews, project files
// and legacy imports are all bound to it. The digest field set stays exactly as before —
// consumerRoot is ownership metadata, never a business field.
function requireConsumerRoot(value) {
  const root = String(value || "");
  if (!root || !path.isAbsolute(root) || /[\x00\r\n]/.test(root)) fail("CONSUMER_ROOT_INVALID");
  return root;
}
async function guardLocalConsumerLedger(node, targets, consumerRoot) {
  if (node.kind !== "local" || !targets.length) return;
  const physicalConsumer = await fs.realpath(consumerRoot);
  const ledgerRoot = path.resolve(physicalConsumer, "simple_cluster", "state", "simple-sftp", "cleanup-operations");
  const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const contains = (parent, child) => {
    const relative = path.relative(key(parent), key(child));
    return relative === "" || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };
  if (targets.some(target => contains(target, ledgerRoot) || contains(ledgerRoot, target)))
    fail("CONTROL_SCOPE_OVERLAP", "目标与本次清理登记重叠；请从其他登记的管理项目重新审核。");
}
function registryTargets(row) {
  const targets = row.targets || [];
  if (!["move", "restore", "isolate"].includes(row.action)) return targets;
  const join = row.node.kind === "local" ? path.join : path.posix.join;
  return targets.flatMap(target => [target, ...(target.destination
    ? [{ absolutePath: join(row.node.root, target.destination), type: target.type }] : [])]);
}
function sameReviewedControl(observed, frozen, prepared) {
  if (hash(observed) === hash(frozen)) return true;
  if (!observed || !frozen || !prepared || typeof prepared.path !== "string" || !path.posix.isAbsolute(prepared.path)
      || path.posix.normalize(prepared.path) !== prepared.path || prepared.machine !== frozen.machine || prepared.user !== frozen.user
      || !Array.isArray(observed.protectedPaths) || !Array.isArray(frozen.protectedPaths)
      || observed.protectedPaths.length !== frozen.protectedPaths.length) return false;
  const { protectedPaths: currentPaths, ...current } = observed;
  const { protectedPaths: frozenPaths, ...original } = frozen;
  return hash(current) === hash(original) && currentPaths.every((item, index) => {
    const prior = frozenPaths[index];
    if (hash(item) === hash(prior)) return true;
    return prior?.state === "missing" && item?.state === "present" && item.type === "directory"
      && item.path === prior.path && item.physical === prior.physical && item.overlaps === false
      && typeof item.device === "string" && typeof item.inode === "string"
      && (prepared.path === item.path || prepared.path.startsWith(item.path.replace(/\/+$/, "") + "/"));
  });
}
// Same managed-segment semantics as the companion plugin: every simple_cluster segment is a
// REAL directory created level by level (a linked managed tree would write THIS project's
// authorization ledger into another project), POSIX write-bit rule only — Windows st_mode
// carries no NTFS ACL semantics.
async function ensureManagedSegment(dir) {
  try { await fs.mkdir(dir, { mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail("MANAGED_DIR_UNSAFE", "项目受管目录不得为链接或非目录：" + dir);
  if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) fail("MANAGED_DIR_UNSAFE", "项目受管目录允许组/其他用户写入：" + dir);
}
async function ensureConsumerCleanupDir(consumerRoot) {
  let current = path.join(consumerRoot, "simple_cluster");
  await ensureManagedSegment(current);
  for (const part of ["state", "simple-sftp", "cleanup-operations"]) {
    current = path.join(current, part);
    await ensureManagedSegment(current);
  }
  return current;
}
async function existingConsumerCleanupDir(consumerRoot) {
  let current = consumerRoot;
  for (const part of ["simple_cluster", "state", "simple-sftp", "cleanup-operations"]) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory() || process.platform !== "win32" && (stat.mode & 0o022) !== 0)
      fail("MANAGED_DIR_UNSAFE", "项目受管目录身份或权限无效：" + current);
  }
  return current;
}

// Discriminating identity fields of a CleanupNode; tokens bind to exactly one
// node, so an observation request must agree on every field both sides carry.
// When both sides carry a stable worker id it must match too: two tunnels can
// share host/port/user yet terminate on different workers, and evidence frozen
// under one worker id never answers for the other. An id-free side keeps the
// older sync-scope field-only compatibility.
const sameNode = (a, b) => Boolean(a && b) && ["kind", "root", "host", "port", "user"].every(field => String(a[field] ?? "") === String(b[field] ?? ""))
  && (a.id === undefined || a.id === null || a.id === "" || b.id === undefined || b.id === null || b.id === "" || String(a.id) === String(b.id));

// A round's entire frozen request, including isolation names, shares one budget
// across its engine batches. Different roots on the same node can overlap.
function observationScope(node, items) {
  const windows = node.kind === "local" && (/^[a-z]:[\\/]/i.test(node.root) || node.root.startsWith("\\\\"));
  const paths = new Set();
  for (const item of items) for (const rel of [item.relativePath, item.isolationRelativePath]) if (rel !== undefined) {
    let value = windows ? path.win32.resolve(node.root, rel).replace(/\\/g, "/").toLowerCase() : path.posix.resolve(node.root, rel);
    paths.add(value.replace(/\/$/, "") || "/");
  }
  return { node, paths };
}
function observationScopesOverlap(a, b) {
  if (a.node.kind !== b.node.kind) return false;
  if (a.node.kind === "remote" && (String(a.node.host || "").toLowerCase() !== String(b.node.host || "").toLowerCase()
      || Number(a.node.port || 22) !== Number(b.node.port || 22))) return false;
  const containsAncestor = (paths, other) => {
    for (const value of paths) {
      let part = value;
      for (;;) {
        if (other.has(part)) return true;
        const slash = part.lastIndexOf("/");
        if (slash < 0 || part === "/") break;
        part = slash === 0 ? "/" : part.slice(0, slash);
      }
    }
    return false;
  };
  return containsAncestor(a.paths, b.paths) || containsAncestor(b.paths, a.paths);
}

/** A path capability authorizes one frozen batch, never a later or remembered path. */
class CleanupFileApi {
  /** ONE instance per window stays the design: scoped observe slots, busy set and leases
   * must not be split into per-project instances. storageRoot is the
   * LEGACY global folder, kept ONLY as the read-only byte source for exact digest-verified
   * imports; every new record lives under the consuming project's managed tree. */
  constructor({ storageRoot, transport, activity, lease, ledgerLease, reservePending, resolvePending, observePendingLocalCleanups, inspectPendingCleanupKeys, prepareControl, inspectControl, inspectLocalControl, prepareLocalControl, classifyBranchCleanup, inspectBranchPeers, logExecutionFailure, verifyRecoverySshBinding, resolveRecoverySshBinding, getWorkspaceRoot, reviewLocalIsolation }) {
    if (Boolean(reservePending) !== Boolean(resolvePending)) throw Error("清理目标预约与结算必须同时配置。");
    this.storageRoot = storageRoot; this.transport = transport; this.activity = activity; this.lease = lease;
    this.ledgerLease = ledgerLease;
    this.ledgerBaselines = new WeakMap();
    this.reservePending = reservePending; this.resolvePending = resolvePending;
    this.observePendingLocalCleanups = observePendingLocalCleanups;
    this.inspectPendingCleanupKeys = inspectPendingCleanupKeys;
    this.prepareControl = prepareControl;
    this.inspectControl = inspectControl;
    this.inspectLocalControl = inspectLocalControl;
    this.prepareLocalControl = prepareLocalControl;
    this.getWorkspaceRoot = getWorkspaceRoot;
    this.reviewLocalIsolation = reviewLocalIsolation;
    this.localIsolationReviews = new Map();
    this.classifyBranchCleanup = classifyBranchCleanup;
    this.inspectBranchPeers = inspectBranchPeers;
    this.logExecutionFailure = logExecutionFailure;
    this.verifyRecoverySshBinding = verifyRecoverySshBinding;
    this.resolveRecoverySshBinding = resolveRecoverySshBinding;
    this.previews = new Map(); this.busy = new Set(); this.localExecutions = new Map();
    this.humanReviews = new Map();
    this.observeInFlight = 0; this.observeActive = new Set(); this.observeWaiters = []; this.ledgerChains = new Map();
  }
  async preserveExecutionFailure(row, failure) {
    if (!failure) return undefined;
    try {
      if (typeof this.logExecutionFailure !== "function") throw new Error("CLEANUP_OPERATION_LOG_UNAVAILABLE");
      await this.logExecutionFailure({ token: row.token, operationId: row.operationId, nodeId: String(row.node.id || row.node.host || row.node.kind), failure: copy(failure) });
      return undefined;
    } catch (error) {
      const detail = "清理执行器失败记录写入操作日志失败：" + String(error?.message || error);
      console.error(detail, row.token, row.operationId, failure);
      return detail;
    }
  }
  /** Overlapping request scopes share two read slots; independent scopes proceed. */
  async observeSlot(scope, run) {
    while ([...this.observeActive].filter(active => observationScopesOverlap(active.scope, scope)).length >= 2)
      await new Promise(resolve => this.observeWaiters.push(resolve));
    const active = { scope }; this.observeActive.add(active);
    this.observeInFlight += 1;
    try { return await run(); }
    finally { this.observeInFlight -= 1; this.observeActive.delete(active); this.observeWaiters.splice(0).forEach(resolve => resolve()); }
  }
  async checked(request) {
    const value = await this.transport(copy(request));
    if (!value?.ok) fail(value?.error?.code || "UNVERIFIED_RESPONSE", value?.error?.message, value?.error || {});
    return value;
  }
  async checkedForRow(row, request) {
    return this.checked({ ...request, ...(row.recoverySshBinding ? { recoverySshBinding: row.recoverySshBinding } : {}) });
  }
  /** Read a token's row bound to ONE verified local consumer root. An in-memory preview must
   * belong to the same project; the project location is the only writable source. A missing
   * project record may be restored from the untouched legacy global folder ONLY with the
   * caller's exact frozen digest reference (backendDigest byte-match), never by scanning or
   * guessing; a corrupt project record never falls back to legacy. */
  async read(token, consumerRoot, expectedDigest) {
    if (!/^[a-f0-9]{48}$/.test(String(token))) fail("INVALID_TOKEN");
    const root = requireConsumerRoot(consumerRoot);
    const memory = this.previews.get(token);
    if (memory && memory.consumerRoot !== undefined && memory.consumerRoot !== root) fail("CONSUMER_ROOT_MISMATCH");
    let directory;
    try { directory = await existingConsumerCleanupDir(root); }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    let target = directory && path.join(directory, token + ".json");
    let text;
    try { if (!target) throw Object.assign(new Error("missing ledger"), { code: "ENOENT" }); text = await fs.readFile(target, "utf8"); }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if (memory) {
        const row = copy(memory);
        if (row.leaseTypesVerified !== 1) for (const item of row.targets || []) delete item.leaseFileVerified;
        this.ledgerBaselines.set(row, null);
        return row;
      }
      // No project record yet. The legacy global folder is mixed and read-only: import happens
      // only for a token this project can prove with its frozen backend digest. No reference,
      // no import — the caller surfaces this stop code instead of the api guessing an owner.
      if (typeof expectedDigest !== "string") fail("LEGACY_IMPORT_UNBOUND");
      let legacyText;
      try { legacyText = await fs.readFile(path.join(this.storageRoot, token + ".json"), "utf8"); }
      catch (error) { if (error?.code === "ENOENT") fail("PREVIEW_EXPIRED"); throw error; }
      let legacyRow;
      try { legacyRow = JSON.parse(legacyText); } catch { fail("TOKEN_DIGEST_MISMATCH"); }
      if (legacyRow?.token !== token || legacyRow?.digest !== expectedDigest) fail("TOKEN_DIGEST_MISMATCH");
      if (!directory) { directory = await ensureConsumerCleanupDir(root); target = path.join(directory, token + ".json"); }
      // Exact evidence established: publish the legacy BYTES at the project location. A record
      // that raced ahead at the target keeps its NEW value (link EEXIST), it is never clobbered.
      const temp = path.join(path.dirname(target), `.migrating-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
      if (typeof this.ledgerLease !== "function") fail("CLEANUP_LEDGER_LOCK_UNAVAILABLE");
      const handle = await this.ledgerLease(root, target);
      try {
        await handle.assertHeld();
        await fs.writeFile(temp, legacyText, { flag: "wx", encoding: "utf8" }); // Never reuse a surviving temp.
        await handle.assertHeld();
        try { await fs.link(temp, target); }
        catch (linkError) { if (linkError?.code !== "EEXIST") throw linkError; }
      } finally {
        await handle.release();
      }
      try { text = await fs.readFile(target, "utf8"); }
      catch (error) { if (error?.code === "ENOENT") fail("PREVIEW_EXPIRED"); throw error; }
    }
    let row;
    try { row = JSON.parse(text); } catch { fail("PREVIEW_CORRUPT"); } // corrupt project record: NO legacy fallback
    if (!row || row.token !== token) fail("PREVIEW_CORRUPT");
    if (row.consumerRoot !== undefined && row.consumerRoot !== root) fail("CONSUMER_ROOT_MISMATCH");
    row.consumerRoot = root;
    const baseline = copy(row);
    if (memory && memory.digest === row.digest) {
      for (const key of ["batchExecutorFailed", "parentExecutorFailed"])
        if (row[key]) row[key] = retainFailureDetail(row[key], memory[key]);
      if (row.isolatedDelete?.error && row.isolatedDelete.parentCleanupToken === memory.isolatedDelete?.parentCleanupToken
          && row.isolatedDelete.reviewInstance === memory.isolatedDelete?.reviewInstance)
        row.isolatedDelete.error = retainFailureDetail(row.isolatedDelete.error, memory.isolatedDelete.error);
    }
    // Fingerprints and inventories are deliberately memory-only. Reattach them only to
    // the same still-present frozen target; the durable lifecycle always wins.
    if (memory && memory.digest === row.digest && Array.isArray(row.targets) && Array.isArray(memory.targets)) {
      row.targets = retainPreviewInventory(row.targets, memory.targets);
      if (memory.targetDigests !== undefined && row.targets.length === memory.targets.length
          && row.targets.every((target, index) => ["absolutePath", "type", "device", "inode", "size", "mtime", "missing", "retiredAbsent"]
            .every(key => target[key] === memory.targets[index]?.[key]))) row.targetDigests = copy(memory.targetDigests);
    }
    if (row.leaseTypesVerified !== 1) for (const target of row.targets || []) delete target.leaseFileVerified;
    this.ledgerBaselines.set(row, baseline);
    return row;
  }
  /** Ownership is mandatory: a record without a verified consumer root is never written, and
   * the shared legacy folder is never a write target again. */
  async save(row, options = {}) {
    const root = requireConsumerRoot(row.consumerRoot);
    const terminalSnapshotToken = row.artifactSnapshotToken || this.ledgerBaselines.get(row)?.artifactSnapshotToken;
    const failure = row.batchExecutorFailed || row.parentExecutorFailed || row.isolatedDelete?.error;
    if (failure && !row.failureReported && !options.skipFailureLog) {
      const failureLogError = await this.preserveExecutionFailure(row, failure);
      if (failureLogError) row.failureLogError = true;
      else row.failureReported = true;
    }
    for (const [index, error] of Object.entries(options.skipFailureLog ? {} : row.executionErrors || {})) {
      if (row.executionErrorsLogged?.[index] || typeof error?.message !== "string" && typeof error?.executorOutput !== "string") continue;
      const failureLogError = await this.preserveExecutionFailure(row, error);
      if (failureLogError) row.failureLogError = true;
      else (row.executionErrorsLogged ||= {})[index] = true;
    }
    let durable = copy(row);
    if (durable.batchExecutorFailed) durable.batchExecutorFailed = compactExecutorFailure(durable.batchExecutorFailed);
    if (durable.parentExecutorFailed) durable.parentExecutorFailed = compactExecutorFailure(durable.parentExecutorFailed);
    if (durable.isolatedDelete?.error) durable.isolatedDelete.error = compactExecutorFailure(durable.isolatedDelete.error);
    if (durable.executionErrors) durable.executionErrors = Object.fromEntries(Object.entries(durable.executionErrors)
      .map(([index, error]) => [index, compactExecutorFailure(error)]));
    if (durable.parentExecutorFailed && durable.parentScheduleError) durable.parentScheduleError = durable.parentExecutorFailed.code;
    if (row.isolationParentCleanup === true && row.isolationParentsCompleted === true) {
      const receipt = row.parentReceipt;
      if (!row.operationId || !parentExitKnown(row) || !receipt || receipt.operationId !== row.operationId || receipt.action !== "prune-isolation-parents" || receipt.phase !== "completed")
        fail("CLEANUP_NOT_VERIFIED");
      durable = { token: row.token, digest: row.digest, operationId: row.operationId, consumerRoot: root,
        node: completedNode(row.node), rootIdentity: row.rootIdentity, action: "delete", authorizationMode: "confirmed_paths",
        isolationParentCleanup: true, isolationParentsCompleted: true, confirmations: 2, parentOutcome: "completed", ...(row.notStarted === true ? { notStarted: true } : {}),
        ...(row.parentExecutorFailed ? { parentExecutorFailed: compactExecutorFailure(row.parentExecutorFailed) } : {}),
        ...(row.failureLogError ? { failureLogError: true } : {}),
        parentReceipt: { operationId: row.operationId, action: "prune-isolation-parents", phase: "completed",
          ...(Number.isInteger(receipt.emptyDirectoriesRemoved) ? { emptyDirectoriesRemoved: receipt.emptyDirectoriesRemoved } : {}),
          ...(Number.isInteger(receipt.exitCode) ? { exitCode: receipt.exitCode } : {}),
          ...(receipt.verifiedBy === "active_absence" ? { verifiedBy: "active_absence" } : {}) } };
    }
    if (isFastDeleteRow(durable)) {
      for (const target of durable.targets || []) { delete target.inventory; delete target.fingerprint; }
      for (const observation of durable.observations || []) if (observation?.target) {
        delete observation.target.inventory; delete observation.target.fingerprint;
      }
      delete durable.targetDigests;
    }
    if (!this.ledgerBaselines.has(row)) fail("CLEANUP_LEDGER_BASELINE_MISSING", "清理账本状态未绑定，请重新查询。");
    if (typeof this.ledgerLease !== "function") fail("CLEANUP_LEDGER_LOCK_UNAVAILABLE");
    const file = path.join(await ensureConsumerCleanupDir(root), row.token + ".json");
    const handle = await this.ledgerLease(root, file);
    try {
      await handle.assertHeld();
      let current = null;
      try { current = JSON.parse(await fs.readFile(file, "utf8")); }
      catch (error) { if (error?.code !== "ENOENT") fail("PREVIEW_CORRUPT"); }
      if (current && (current.token !== row.token || current.consumerRoot !== undefined && current.consumerRoot !== root)) fail("PREVIEW_CORRUPT");
      if (current) current.consumerRoot = root;
      const baseline = this.ledgerBaselines.get(row);
      if ((baseline === null) !== (current === null)) fail("CLEANUP_LEDGER_CHANGED", "清理账本已变化，请重新查询。");
      if (baseline !== null) {
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const terminal = durable.finalized === true || durable.isolatedFinalized === true || durable.isolationParentsCompleted === true;
        if (["digest", "operationId", "node", "rootIdentity", "action", "authorizationMode"]
            .some(key => !same(current[key], baseline[key]) || !same(durable[key], key === "node" && terminal ? completedNode(baseline[key]) : baseline[key])))
          fail("CLEANUP_LEDGER_CHANGED", "清理请求身份已变化，请重新查询。");
        const keys = new Set([...Object.keys(baseline), ...Object.keys(current), ...Object.keys(durable)]);
        const admitting = durable.batchExecuting === true && baseline.batchExecuting !== true
          || durable.parentOutcome === "executing" && baseline.parentOutcome !== "executing"
          || durable.isolatedDelete?.phase === "accepted" && baseline.isolatedDelete?.phase !== "accepted"
          || Array.isArray(durable.states) && durable.states.some((state, i) => state === "executing" && baseline.states?.[i] !== "executing");
        // These fields describe one indexed target set and its execution/review
        // lifecycle. Merging different members independently could attach an
        // old state or receipt to a newly retired/reordered target.
        const coupled = ["digest", "operationId", "node", "rootIdentity", "nodeIdentity", "controlRootIdentity", "controlSpec", "localControlSpec",
          "managedExecutor", "parentManagedExecutor", "targets", "states", "observations", "receipts", "executionErrors", "executionErrorsLogged",
          "confirmations", "reviewInvalidated", "targetChangedAfterExit", "humanReviewGroup", "batchExecuting", "batchExecutorFailed", "batchReceipt", "failureReported", "failureLogError",
          "parentOutcome", "parentExecutorFailed", "parentReceipt", "isolatedDelete", "recoverySshBinding", "localExecutorEnded", "localExecutorFailed",
          "destinations", "confirmationPaths", "retiredAfterFailure", "parentRetiredAfterFailure"];
        if (coupled.some(key => !same(durable[key], baseline[key])) && coupled.some(key => !same(current[key], baseline[key])))
          fail("CLEANUP_LEDGER_CHANGED", "清理目标或状态已被其他窗口更新，请重新查询。");
        if ((admitting || terminal) && [...keys].some(key => !same(current[key], baseline[key])))
          fail("CLEANUP_LEDGER_CHANGED", "清理账本已变化，请重新查询后继续。");
        for (const key of keys) {
          const changed = !same(durable[key], baseline[key]);
          const concurrent = !same(current[key], baseline[key]);
          if (changed && concurrent)
            fail("CLEANUP_LEDGER_CHANGED", "清理账本已被其他窗口更新，请重新查询。");
          if (!changed && concurrent) {
            if (Object.hasOwn(current, key)) {
              durable[key] = copy(current[key]);
              row[key] = key === "targets" && Array.isArray(current[key])
                ? retainPreviewInventory(copy(current[key]), row[key]) : copy(current[key]);
            }
            else { delete durable[key]; delete row[key]; }
          }
        }
      }
      await handle.assertHeld();
      await atomicWriteText(file, JSON.stringify(durable), { beforeRename: () => handle.assertHeld() });
      this.ledgerBaselines.set(row, copy(durable));
    } finally { await handle.release(); }
    if (isFastDeleteRow(row) && row.finalized === true || row.isolatedFinalized === true || row.isolationParentsCompleted === true) {
      this.previews.delete(row.token);
      this.localIsolationReviews.delete(row.token);
      if (row.isolationParentsCompleted === true && terminalSnapshotToken) this.previews.delete(terminalSnapshotToken);
    }
    else this.previews.set(row.token, copy(row));
  }
  inheritLedgerBaseline(target, source) {
    if (this.ledgerBaselines.has(source)) this.ledgerBaselines.set(target, copy(this.ledgerBaselines.get(source)));
    return target;
  }
  /** Reject concurrent work on this token; cross-window commits use save's short lease. */
  withLedgerWrite(token, task) {
    if (this.ledgerChains.has(token)) fail("CLEANUP_LEDGER_BUSY", "清理账本正在更新，请重新查询。");
    const step = Promise.resolve().then(task).finally(() => {
      if (this.ledgerChains.get(token) === step) this.ledgerChains.delete(token);
    });
    this.ledgerChains.set(token, step);
    return step;
  }
  async persistObservationProgress(row, mutations, observations) {
    return this.withLedgerWrite(row.token, async () => {
      const fresh = await this.read(row.token, row.consumerRoot);
      if (fresh.isolatedFinalized === true) {
        if (!fresh.operationId || fresh.isolatedDelete?.phase !== "completed" || fresh.isolatedDelete.operationId !== fresh.operationId
            || fresh.isolatedDelete.verifiedBy !== "active_absence") fail("CLEANUP_NOT_VERIFIED");
        return;
      }
      for (const mutation of mutations) {
        if (!Number.isInteger(mutation.index) || fresh.states[mutation.index] === undefined) continue;
        if (fresh.states[mutation.index] === "completed") continue; // completed only advances from a completed proof
        fresh.states[mutation.index] = mutation.state;
      }
      if (observations !== undefined) fresh.observations = copy(observations);
      await this.save(fresh, { skipFailureLog: true });
    });
  }
  /** r110b: the maintenance flow's isolatedDelete object is the authority for the lifecycle
   * field only; everything else (target states, observations) is taken from the current row
   * inside the same token boundary - the lifecycle never vanishes under an observer's stale
   * write, and a maintenance save never rewrites a fresher observation state. */
  async saveIsolatedDelete(row, expectedLifecycle, retired = []) {
    const failure = row.isolatedDelete?.error;
    const failureLogError = failure ? await this.preserveExecutionFailure(row, failure) : undefined;
    return this.withLedgerWrite(row.token, async () => {
      const fresh = await this.read(row.token, row.consumerRoot);
      if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || hash(fresh.node) !== hash(row.node)
          || hash(fresh.rootIdentity) !== hash(row.rootIdentity)) fail("CLEANUP_NOT_VERIFIED");
      if (fresh.isolatedFinalized === true) fail("CLEANUP_INPUT_CHANGED", "原清理已结束，请重新查询。");
      if (expectedLifecycle !== undefined && hash(fresh.isolatedDelete ?? null) !== hash(expectedLifecycle)) fail("CLEANUP_INPUT_CHANGED");
      if (fresh.isolatedDelete && row.isolatedDelete?.phase === "accepted"
          && fresh.isolatedDelete.parentCleanupToken !== row.isolatedDelete.parentCleanupToken) delete fresh.failureReported;
      if (row.failureLogError) fresh.failureLogError = true;
      if (failureLogError) fresh.failureLogError = true;
      else if (failure) fresh.failureReported = true;
      for (const item of retired) {
        const target = fresh.targets?.[item.index];
        if (!target || target.destination !== item.destination || target.type !== item.type)
          fail("CLEANUP_INPUT_CHANGED");
        fresh.targets[item.index] = { missing: true, retiredAbsent: true };
        if (fresh.observations) fresh.observations[item.index] = { state: "completed", status: "gone" };
      }
      if (row.recoverySshBinding) {
        if (fresh.recoverySshBinding && hash(fresh.recoverySshBinding) !== hash(row.recoverySshBinding)) fail("SSH_BINDING_CHANGED");
        fresh.recoverySshBinding = copy(row.recoverySshBinding);
      }
      for (const field of ["controlSpec", "localControlSpec", "controlRootIdentity"]) if (row[field]) {
        if (fresh[field] && hash(fresh[field]) !== hash(row[field])) fail("CONTROL_ROOT_CHANGED");
        fresh[field] = copy(row[field]);
      }
      fresh.isolatedDelete = copy(row.isolatedDelete);
      if (fresh.isolatedDelete?.phase === "completed") {
        if (fresh.isolatedDelete.operationId !== fresh.operationId || fresh.isolatedDelete.verifiedBy !== "active_absence" || !isolatedExitKnown(fresh.isolatedDelete, fresh.node))
          fail("CLEANUP_NOT_VERIFIED");
        const final = { token: fresh.token, digest: fresh.digest, operationId: fresh.operationId,
          consumerRoot: fresh.consumerRoot, action: "isolate", node: completedNode(fresh.node), rootIdentity: fresh.rootIdentity,
          isolatedFinalized: true, isolatedDelete: { phase: "completed", operationId: fresh.isolatedDelete.operationId,
            verifiedBy: fresh.isolatedDelete.verifiedBy, ...(fresh.isolatedDelete.parentCleanupToken
              ? { parentCleanupToken: fresh.isolatedDelete.parentCleanupToken } : {}),
            ...(expectedLifecycle?.reservationByReview ? { reservationByReview: true } : {}),
            ...(fresh.isolatedDelete.notStarted === true ? { notStarted: true } : {}),
            ...(Number.isInteger(fresh.isolatedDelete.executorExitCode) ? { executorExitCode: fresh.isolatedDelete.executorExitCode } : {}),
            ...(fresh.isolatedDelete.priorFailures?.length ? { priorFailures: copy(fresh.isolatedDelete.priorFailures) } : {}),
            ...(fresh.isolatedDelete.executorFailure ? { executorFailure: compactExecutorFailure(fresh.isolatedDelete.executorFailure) } : {}) },
          ...(fresh.failureLogError || fresh.isolatedDelete.failureLogError ? { failureLogError: true } : {}) };
        await this.save(this.inheritLedgerBaseline(final, fresh), { skipFailureLog: true });
      } else await this.save(fresh, { skipFailureLog: true });
    });
  }
  async preview(params) {
    const consumerRoot = requireConsumerRoot(params.consumerRoot); // the LOCAL consuming project, never node.root
    const tmuxSessionPrefix = String(params.tmuxSessionPrefix || "simple").trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(tmuxSessionPrefix)) fail("INVALID_TMUX_SESSION_PREFIX");
    const liveSnapshots = new Set();
    for (const review of this.humanReviews.values()) for (const item of review.members) {
      const parent = this.previews.get(item.token);
      if (parent?.artifactSnapshotToken && this.hasLiveHumanReview(parent)) liveSnapshots.add(parent.artifactSnapshotToken);
    }
    for (const [token, preview] of this.previews) if (Date.now() > preview.expiresAt
        && !this.hasLiveHumanReview(preview) && !liveSnapshots.has(token)) {
      this.previews.delete(token);
      this.localIsolationReviews.delete(token);
    }
    if (this.previews.size >= 4096) fail("CLEANUP_PREVIEW_CAPACITY_EXCEEDED");
    const { node, action = "move", targets } = params;
    if (params.authorizationMode !== undefined && params.authorizationMode !== "confirmed_paths") fail("INVALID_AUTHORIZATION_MODE");
    // Staged-slot reclaim authorizations are recorded EXPLICITLY and travel with the frozen ledger
    // row: "auto_expiry_reclaim" is the automatic claim-scoped policy, "single_confirmation_release"
    // is the exact-preview user-confirmed release. Both are isolate-only; nothing else accepts them
    // and they never change the confirmation counts, digests or delete rules of any other chain.
    const reclaimAuthorizationSource = params.authorizationSource;
    if (reclaimAuthorizationSource !== undefined
      && (action !== "isolate" || !["auto_expiry_reclaim", "single_confirmation_release"].includes(reclaimAuthorizationSource))) fail("INVALID_AUTHORIZATION_SOURCE");
    // P1-3 ruling: an expiry/single-confirmation reclaim may only ride an EXPLICIT journal
    // binding — identity + committed generation + terminal moment + expiry threshold for the
    // exact slot. The binding is ownership metadata on the frozen row (outside the digest
    // preimage, like reclaimAuthorizationSource) and is handed to the engine's isolate so the
    // eligibility can be re-proven UNDER the slot lock at rename time. Malformed or unrelated
    // bindings are refused outright; nothing implicit is ever inferred.
    const stagedJournal = params.stagedJournal;
    if (stagedJournal !== undefined) {
      if (action !== "isolate" || !reclaimAuthorizationSource
        || !stagedJournal || typeof stagedJournal !== "object" || Array.isArray(stagedJournal)
        || !/^[0-9a-f]{64}$/.test(String(stagedJournal.identity || ""))
        || !/^[0-9a-f]{64}$/.test(String(stagedJournal.generation || ""))
        || stagedJournal.status !== "committed"
        || !(Number.isInteger(stagedJournal.expiryMs) && stagedJournal.expiryMs > 0)
        || !(stagedJournal.terminalAt === null || (Number.isInteger(stagedJournal.terminalAt) && stagedJournal.terminalAt > 0))
        // 0.2.114: WHO authorized the isolation is an explicit boolean, never a truthy stand-in;
        // ABSENT means true, so every 0.2.113 caller keeps expiry behaviour byte-for-byte.
        || !(stagedJournal.requireExpired === undefined || typeof stagedJournal.requireExpired === "boolean")) fail("INVALID_STAGED_JOURNAL_BINDING");
    }
    // The mode freezes with the preview (0.2.114): it joins the digest preimage, so flipping it
    // between preview → confirm → execute breaks the exact-digest check, and execute can only
    // ever replay the frozen value stored on the row. expiryMs stays required and > 0 in BOTH
    // modes — nobody smuggles 0 to switch the age rule off implicitly.
    const frozenRequireExpired = stagedJournal === undefined ? undefined : (stagedJournal.requireExpired === undefined ? true : stagedJournal.requireExpired);
    const pathOnly = params.authorizationMode === "confirmed_paths";
    if (pathOnly && action !== "delete") fail("INVALID_ACTION");
    if (params.branchWorktreeReadOnly === true && (!params.branchWorktreeBinding || typeof params.branchWorktreeBinding !== "object")) fail("INVALID_REQUEST");
    const observationMode = params.observationMode === "managed_tmux" || pathOnly ? node?.kind === "local" ? "filesystem" : "tmux" : undefined;
    // Public batch entry: pathOnly (confirmed permanent deletion) rides the
    // batched fast chain and accepts the full engine FAST_BATCH_LIMIT of 5000
    // targets; move/restore/isolate keep their own per-target 500 limit.
    if (!node?.root || !["local", "remote"].includes(node.kind) || !["move", "delete", "restore", "isolate"].includes(action)
      || !Array.isArray(targets) || !targets.length || targets.length > (pathOnly ? 5000 : 500)) fail("INVALID_REQUEST");
    let sourceControl;
    if (params.isolationSource !== undefined) {
      const source = params.isolationSource;
      if (!pathOnly || !source || typeof source.token !== "string" || typeof source.digest !== "string") fail("INVALID_REQUEST");
      const original = await this.read(source.token, consumerRoot, source.digest);
      if (original.action !== "isolate" || original.digest !== source.digest || hash(original.node) !== hash(node)
          || !original.controlRootIdentity || !Array.isArray(original.targets)
          || targets.some(target => !original.targets.some(entry => entry.destination === target.relativePath
            && entry.type === target.type))) fail("ISOLATED_OPERATION_IDENTITY_CHANGED");
      sourceControl = { rootIdentity: original.rootIdentity, controlRootIdentity: original.controlRootIdentity };
    }
    if (pathOnly) return await this.previewFast(node, targets, tmuxSessionPrefix, consumerRoot, params.branchRootReadOnly === true,
      params.branchWorktreeReadOnly === true ? params.branchWorktreeBinding : undefined, params.branchRelated === true, sourceControl, params.expectedRecoverySshBinding);
    let recoverySshBinding;
    if (node.kind === "remote" && !node.sshBinding) {
      if (typeof this.resolveRecoverySshBinding !== "function" || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      recoverySshBinding = await this.resolveRecoverySshBinding(node);
      if (params.expectedRecoverySshBinding !== undefined && hash(params.expectedRecoverySshBinding) !== hash(recoverySshBinding)) fail("SSH_BINDING_CHANGED");
      await this.verifyRecoverySshBinding(node, recoverySshBinding);
    }
    if (!pathOnly && !this.reservePending) await this.activity(node);
    const rows = []; let identity;
    // Per-backend capability proof for the background-delete chain: EVERY
    // isolate inspect answer of THIS backend must carry the engine's
    // backgroundIsolatedDelete flag. An older engine that never answers it
    // keeps safety silent for this backend, and SE's per-backend check then
    // keeps the whole plan on the old downgrade chain — the plugin never
    // advertises a capability the connected backend did not show.
    const isolateEngineProof = [];
    // Same-source proof for the user-confirmed early release (0.2.114): ONLY staged-slot inspect
    // answers carry the engine's userConfirmedSlotRelease flag, so a mixed batch, a non-staged
    // target or an older engine keeps the safety flag silent — never advertised for free.
    const userReleaseEngineProof = [];
    for (const original of targets) {
      const target = { ...original, ...(observationMode ? { activityEvidenceMode: "managed_tmux" } : {}) };
      if (pathOnly) { target.authorizationMode = "confirmed_paths"; delete target.expectedOwner; delete target.expectedSha256; }
      else if (target.authorizationMode !== undefined) fail("INVALID_AUTHORIZATION_MODE");
      if (!target || !["file", "directory"].includes(target.type)) fail("UNCERTAIN_TYPE");
      if (target.archiveBatch !== undefined && !/^job-[a-f0-9]{48}$/.test(target.archiveBatch)) fail("UNSAFE_ARCHIVE_BATCH");
      // C1: a controlled fast isolation always lands in an explicit job batch
      // derived from this rerun intent; recovery of the same intent is stable.
      if (action === "isolate" && target.archiveBatch === undefined) fail("UNSAFE_ARCHIVE_BATCH");
      if (target.requiredInputs !== undefined && (!Array.isArray(target.requiredInputs) || target.requiredInputs.length > 200
        || target.requiredInputs.some(name => typeof name !== "string" || !name || name.length > 4096
          || /[\\\x00-\x1f:*?[\]{}]/.test(name) || name.startsWith("/")
          || name.split("/").some(part => part === "" || part === "." || part === "..")))) fail("INVALID_REQUEST");
      // C4: confirmed-path permanent deletion reaches only registered isolated
      // artifact subtrees; the clean_dir root, MANIFEST, locks and runtime stay out.
      const archivedDelete = pathOnly && /^clean_dir\/job-[a-f0-9]{48}\//.test(String(target.relativePath || ""));
      if (pathOnly && String(target.relativePath || "").startsWith("clean_dir/") && !archivedDelete) fail("UNSAFE_DESTINATION");
      const archivePrefix = "clean_dir/" + (target.archiveBatch ? target.archiveBatch + "/" : "");
      if (archivedDelete ? target.destination !== target.relativePath
        : action === "restore" ? !target.relativePath?.startsWith(archivePrefix) || target.destination !== target.relativePath.slice(archivePrefix.length)
        : target.destination !== archivePrefix + target.relativePath) fail("UNSAFE_DESTINATION");
      const result = await this.checked({ node, root: node.root, action: "inspect", archived: action === "restore",
        ...(recoverySshBinding ? { recoverySshBinding } : {}),
        ...(action === "isolate" ? { isolate: true } : {}), target });
      if (identity && hash(identity) !== hash(result.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
      identity = result.rootIdentity;
      if (action === "isolate") { isolateEngineProof.push(result.backgroundIsolatedDelete === 1); userReleaseEngineProof.push(result.userConfirmedSlotRelease === 1); }
      rows.push({ ...copy(target), ...result.target, type: result.target?.type,
        device: result.target?.device, inode: result.target?.inode, destination: target.destination,
        leaseFileVerified: result.target?.type === "file" && result.target?.device != null && result.target?.inode != null });
    }
    await guardLocalConsumerLedger(node, rows.filter(row => !row.missing).flatMap(row => [row.absolutePath,
      ...(["move", "restore", "isolate"].includes(action) && row.destination ? [path.join(node.root, row.destination)] : [])]), consumerRoot);
    const backgroundIsolatedDelete = action === "isolate" && isolateEngineProof.length === rows.length
      && isolateEngineProof.every(Boolean) ? 1 : undefined;
    const userConfirmedSlotRelease = action === "isolate" && userReleaseEngineProof.length === rows.length
      && userReleaseEngineProof.every(Boolean) ? 1 : undefined;
    const row = { token: crypto.randomBytes(24).toString("hex"), operationId: "cleanup-" + crypto.randomBytes(16).toString("hex"), consumerRoot, node: copy(node), rootIdentity: identity,
      action, observationMode, authorizationMode: pathOnly ? "confirmed_paths" : undefined, reclaimAuthorizationSource,
      ...(recoverySshBinding ? { recoverySshBinding: copy(recoverySshBinding) } : {}),
      // The stored binding carries the EXPLICIT mode (0.2.114): execute replays this copy verbatim,
      // so the engine always sees the frozen requireExpired, never a caller-time re-guess.
      stagedJournal: stagedJournal ? copy({ ...stagedJournal, requireExpired: frozenRequireExpired }) : undefined, targets: rows,
      ...(params.branchRelated === true && node.kind === "local" && ["isolate", "move", "restore"].includes(action) ? { branchRelated: true } : {}),
      safety: { gitRepositoryAncestors: true, readOnlyReceiptCheck: true, formalJobOwner: true, immutableArchiveBatch: true, batchPreviewCapacity: 4096, managedObservation: 1, confirmedPathDeletion: 1, confirmedPathMetadata: 1, confirmedPathNestedRepositories: 1, isolateFast: action === "isolate" ? 1 : undefined, requiredInputGuard: action === "isolate" ? 1 : undefined, isolationCompletionReceipt: backgroundIsolatedDelete, backgroundIsolatedDelete, userConfirmedSlotRelease, registeredIsolationDeletion: 1, subtreeSingleWriter: 1, serverWindowSelfClose: 1, chunkedFrozenManifest: 1, pinnedRuntimeProgram: 1, handleScan: pathOnly ? "confirmed_paths" : observationMode ? "managed_tmux" : "visible_same_user_processes" }, expiresAt: Date.now() + 30 * 60 * 1000, confirmations: 0, states: rows.map(row => row.missing ? "absent" : "pending") };
    row.tmuxSessionPrefix = tmuxSessionPrefix;
    row.leaseTypesVerified = 1;
    row.targetDigests = rows.map(targetHash);
    if (this.classifyBranchCleanup) {
      row.registryReview = await this.classifyBranchCleanup(row.node, registryTargets(row), row.consumerRoot);
      if (row.registryReview.protectedMachineState?.length)
        fail("PROTECTED_PATH", "目标与受管状态目录重叠：" + row.registryReview.protectedMachineState.join("、"));
    }
    // requireExpired joins the digest preimage when a binding froze it (0.2.114 contract ③):
    // previews that differ only in the mode get different digests, so a mode flip can never
    // survive the exact-digest check from confirm to execute. Without a binding the key is
    // undefined and JSON.stringify drops it — every existing (0.2.113) digest is byte-identical.
    row.digest = hash({ node: row.node, rootIdentity: identity, action, targets: rows, safety: row.safety, tmuxSessionPrefix, requireExpired: frozenRequireExpired,
      ...(row.recoverySshBinding ? { recoverySshBinding: row.recoverySshBinding } : {}),
      ...(row.branchRelated ? { branchRelated: true } : {}), ...(row.registryReview ? { registryReview: row.registryReview } : {}) });
    this.previews.set(row.token, copy(row)); // Preview does not write a journal or a remote hash cache.
    return copy(row);
  }
  /** v1.9 confirmed selection: entry identity binds, one batched read-only
   * metadata transfer per chunk, bounded parallel reads; mutation stays one
   * serial delete-fast call. Confirmed directories are deleted directly. */
  async bindOrdinaryControl(row, targets) {
    const ordinary = row.registryReview?.kind === "ordinary"
      || row.registryReview?.kind === "unknown" && (row.registryReview.related !== true || row.node.kind === "local");
    const present = [...new Set(targets.filter(target => !target.missing).map(target => target.absolutePath))];
    if (!ordinary || !present.length || row.controlSpec || row.localControlSpec) return;
    if (row.node.kind === "local" && typeof this.inspectLocalControl === "function") {
      const focus = row.node.root;
      const observed = await this.inspectLocalControl(present, undefined, focus);
      row.localControlSpec = { targets: present, focus, observed };
    }
    if (row.node.kind === "remote" && typeof this.inspectControl === "function") {
      const binding = row.node.sshBinding || row.recoverySshBinding;
      if (!binding) fail("SSH_BINDING_UNVERIFIED");
      const boundNode = row.node.sshBinding ? row.node : { ...row.node, user: binding.user, port: binding.port, sshBinding: copy(binding) };
      if (row.recoverySshBinding) await this.verifyRecoverySshBinding(row.node, binding);
      const roots = [row.node.root], focusTarget = row.node.root, protectedPaths = [];
      const observed = await this.inspectControl({ node: boundNode, targets: roots, focusTarget, stateRoot: "", protectedPaths, protectedTargets: present });
      if (observed.machine !== row.rootIdentity.machine || observed.user !== row.rootIdentity.user) fail("CONTROL_ROOT_UNVERIFIED");
      row.controlSpec = { targets: roots, focusTarget, stateRoot: "", protectedPaths, protectedTargets: present, observed,
        ...(!row.node.sshBinding ? { boundNode } : {}) };
    }
  }
  async previewFast(node, targets, tmuxSessionPrefix, consumerRoot, branchRootReadOnly = false, branchWorktreeBinding = undefined, branchRelated = false, sourceControl = undefined, expectedRecoverySshBinding = undefined) {
    if (branchRelated && node.kind !== "local") fail("INVALID_REQUEST");
    if (branchWorktreeBinding && (branchRootReadOnly || node.kind !== "local" || targets.length !== 1 || targets[0]?.type !== "directory"
      || typeof targets[0]?.relativePath !== "string" || targets[0].relativePath.includes("/"))) fail("INVALID_REQUEST");
    if (branchRootReadOnly && (!["local", "remote"].includes(node.kind) || targets.length !== 1 || targets[0]?.type !== "directory"
      || typeof targets[0]?.relativePath !== "string" || targets[0].relativePath.includes("/"))) fail("INVALID_REQUEST");
    for (const target of targets) {
      if (!target || !["file", "directory"].includes(target.type)) fail("UNCERTAIN_TYPE");
      const rel = target.relativePath;
      if (typeof rel !== "string" || !rel || rel.length > 4096 || rel.startsWith("/")
        || /[\\\x00\r\n\x00-\x1f:*?[\]{}]/.test(rel) || rel.split("/").some(part => !part || part === "." || part === "..")) fail("INVALID_REQUEST");
      if (rel.split("/").includes(".git")) fail("PROTECTED_PATH");
      const archivedDelete = /^clean_dir\/job-[a-f0-9]{48}\//.test(rel);
      if (rel === "clean_dir" || rel.startsWith("clean_dir/") && !archivedDelete) fail("UNSAFE_DESTINATION");
      if (archivedDelete && target.destination !== rel) fail("UNSAFE_DESTINATION");
    }
    let recoverySshBinding;
    if (node.kind === "remote" && !node.sshBinding) {
      if (typeof this.resolveRecoverySshBinding !== "function" || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      recoverySshBinding = await this.resolveRecoverySshBinding(node);
      if (expectedRecoverySshBinding !== undefined && hash(expectedRecoverySshBinding) !== hash(recoverySshBinding)) fail("SSH_BINDING_CHANGED");
      await this.verifyRecoverySshBinding(node, recoverySshBinding);
    }
    if (expectedRecoverySshBinding !== undefined && !recoverySshBinding) fail("SSH_BINDING_CHANGED");
    const operationId = "cleanup-" + crypto.randomBytes(16).toString("hex");
    const chunks = [];
    for (let i = 0; i < targets.length; i += 1000) chunks.push(targets.slice(i, i + 1000));
    const inspected = [];
    for (let i = 0; i < chunks.length; i += 2) { // bounded parallel: at most two reads in flight
      const part = await Promise.all(chunks.slice(i, i + 2).map(chunk => this.checked({ node, root: node.root,
        action: "batch-inspect", authorizationMode: "confirmed_paths", operationId,
        ...(recoverySshBinding ? { recoverySshBinding } : {}),
        ...(sourceControl ? { rootIdentity: sourceControl.rootIdentity, controlRootIdentity: sourceControl.controlRootIdentity } : {}),
        ...(branchRootReadOnly ? { branchRootReadOnly: true } : {}),
        ...(branchWorktreeBinding ? { branchWorktreeReadOnly: true, branchWorktreeBinding } : {}),
        targets: chunk.map(target => ({ relativePath: target.relativePath, type: target.type })) })));
      inspected.push(...part);
    }
    const rows = []; let identity, nodeIdentity;
    for (const [chunkIndex, result] of inspected.entries()) {
      if (result.capabilities?.confirmedContentSnapshot !== 1) fail("UPDATE_REQUIRED", "清理执行端缺少内容快照能力，请更新后重新预览。");
      if (!result.rootIdentity) fail("ROOT_IDENTITY_CHANGED");
      if (identity && hash(identity) !== hash(result.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
      identity = result.rootIdentity;
      const observedNode = cleanupNodeIdentity(result.nodeIdentity, identity);
      if (chunkIndex && hash(nodeIdentity) !== hash(observedNode)) fail("NODE_IDENTITY_CHANGED");
      nodeIdentity = observedNode;
      const requested = chunks[chunkIndex];
      const pathApi = node.kind === "remote" ? path.posix : path;
      const comparable = value => node.kind === "local" && process.platform === "win32" ? value.toLowerCase() : value;
      if (typeof identity.path !== "string" || !pathApi.isAbsolute(identity.path)
          || comparable(pathApi.resolve(identity.path)) !== comparable(pathApi.resolve(node.root))) fail("ROOT_IDENTITY_CHANGED");
      if (!Array.isArray(result.targets) || result.targets.length !== requested.length
          || result.targets.some((entry, index) => entry?.relativePath !== requested[index].relativePath || entry.type !== requested[index].type
            || typeof entry.absolutePath !== "string" || !pathApi.isAbsolute(entry.absolutePath) || comparable(pathApi.resolve(entry.absolutePath))
              !== comparable(pathApi.resolve(identity.path, ...requested[index].relativePath.split("/")))))
        fail("PREVIEW_CHANGED", "预览结果与所选目标不一致，请重新预览。");
      for (const entry of result.targets) {
        if (entry.isolationName) fail("UPDATE_REQUIRED", "清理执行端仍使用改名删除，更新后重新预览。");
        if (entry.snapshotMode === "stream-v1" && result.capabilities?.streamedContentSnapshot !== 1)
          fail("UPDATE_REQUIRED", "清理执行端缺少流式内容快照能力，请更新后重新预览。");
        if (!entry.missing && !hasFastSnapshot(entry))
          fail("UPDATE_REQUIRED", "清理执行端缺少完整内容快照，请更新后重新预览。");
        rows.push({ ...entry, ...(entry.archived ? { destination: entry.relativePath } : {}),
          leaseFileVerified: entry.type === "file" && !entry.missing && entry.device != null && entry.inode != null });
      }
    }
    await guardLocalConsumerLedger(node, rows.filter(entry => !entry.missing).map(entry => entry.absolutePath), consumerRoot);
    const row = { token: crypto.randomBytes(24).toString("hex"), operationId, consumerRoot, node: copy(node), rootIdentity: identity,
      action: "delete", authorizationMode: "confirmed_paths", targets: rows, ...(branchRootReadOnly ? { branchRootReadOnly: true } : {}),
      ...(recoverySshBinding ? { recoverySshBinding: copy(recoverySshBinding) } : {}), ...(nodeIdentity ? { nodeIdentity } : {}),
      ...(branchWorktreeBinding ? { branchWorktreeBinding: copy(branchWorktreeBinding) } : {}), ...(branchRelated ? { branchRelated: true } : {}),
      ...(sourceControl ? { controlRootIdentity: copy(sourceControl.controlRootIdentity) } : {}),
      safety: { batchPreviewCapacity: 4096, confirmedPathDeletion: 1, entryIdentityBind: 1, batchedFastDelete: 1,
        directoryTreeDirectDelete: 1, registeredIsolationDeletion: 1, subtreeSingleWriter: 1,
        pinnedRuntimeProgram: 1, fastDeleteBatchLimit: 5000, contentHash: 1, descendantFingerprint: 1,
        streamedContentSnapshot: inspected.every(result => result.capabilities?.streamedContentSnapshot === 1) ? 1 : 0, handleScan: "entry_only" },
      metrics: { inspectRpcCalls: inspected.length,
        entryReads: inspected.reduce((sum, result) => sum + (result.metrics?.entryReads || 0), 0),
        mountReads: inspected.reduce((sum, result) => sum + (result.metrics?.mountReads || 0), 0),
        entryCheckMs: inspected.reduce((sum, result) => sum + (result.metrics?.entryCheckMs || 0), 0) },
      expiresAt: Date.now() + 30 * 60 * 1000, confirmations: 0, batchExecuting: false,
      states: rows.map(entry => entry.missing ? "absent" : "pending") };
    if (this.classifyBranchCleanup) {
      row.registryReview = await this.classifyBranchCleanup(row.node, row.targets, row.consumerRoot, { branchRootReadOnly, branchWorktreeBinding });
      if (branchRootReadOnly && row.registryReview.exactRoots?.length !== 1
        || branchWorktreeBinding && row.registryReview.worktreeRoots?.length !== 1)
        fail("BRANCH_REGISTRATION_UNVERIFIED", "整体分支或 worktree 目标未绑定到唯一的当前登记。");
      if (branchRootReadOnly && node.kind === "local" && (row.registryReview.protectedAncestors?.length || row.registryReview.presentOtherRoots?.length || row.registryReview.protectedCommonDirs?.length))
        fail("PROTECTED_PATH", "整体分支目标包含其他已登记项目。");
      if (row.registryReview.protectedMachineState?.length)
        fail("PROTECTED_PATH", "目标与受管状态目录重叠，请先处理配置或迁移后重新预览：" + row.registryReview.protectedMachineState.join("、"));
      if (row.registryReview.kind !== "ordinary") row.humanReviewRequired = true;
    }
    await this.bindOrdinaryControl(row, rows);
    if (branchRootReadOnly) row.safety = { branchRootReadOnly: 1, contentHash: 1, descendantFingerprint: 1, entryIdentityBind: 1,
      streamedContentSnapshot: inspected.every(result => result.capabilities?.streamedContentSnapshot === 1) ? 1 : 0,
      ...(node.sshBinding ? { resolvedSshBinding: 1 } : {}) };
    row.tmuxSessionPrefix = tmuxSessionPrefix;
    row.leaseTypesVerified = 1;
    row.targetDigests = rows.map(targetHash);
    row.digest = hash({ node: row.node, rootIdentity: identity, nodeIdentity: row.nodeIdentity, action: "delete", targets: rows, safety: row.safety, tmuxSessionPrefix,
      ...(row.recoverySshBinding ? { recoverySshBinding: row.recoverySshBinding } : {}),
      ...(branchRootReadOnly ? { branchRootReadOnly: true } : {}), ...(branchWorktreeBinding ? { branchWorktreeBinding } : {}),
      ...(branchRelated ? { branchRelated: true } : {}), ...(sourceControl ? { sourceControl } : {}),
      ...(row.localControlSpec ? { localControlSpec: row.localControlSpec } : {}),
      ...(row.controlSpec ? { controlSpec: row.controlSpec } : {}),
      ...(row.registryReview ? { registryReview: row.registryReview } : {}) });
    this.previews.set(row.token, copy(row)); // Preview performs no journal or remote write.
    const reply = copy(row);
    for (const target of reply.targets) delete target.inventory;
    return reply;
  }
  async bindBranchControl(params, inspectControl) {
    const consumerRoot = requireConsumerRoot(params.consumerRoot);
    const memory = this.previews.get(params.token);
    if (!memory || memory.consumerRoot !== consumerRoot) fail("PREVIEW_EXPIRED");
    const current = await this.read(params.token, consumerRoot, params.digest);
    if (current.digest !== memory.digest || current.confirmations !== 0 || this.ledgerBaselines.get(current) !== null)
      fail("CLEANUP_LEDGER_CHANGED", "该预览已开始审核，请重新预览。");
    const row = copy(memory);
    const artifactSnapshot = row.isolationParentCleanup && row.includeIsolatedArtifacts ? this.previews.get(row.artifactSnapshotToken) : undefined;
    if (row.isolationParentCleanup && row.includeIsolatedArtifacts
        && (!artifactSnapshot || artifactSnapshot.digest !== row.artifactSnapshotDigest || Date.now() > artifactSnapshot.expiresAt)) fail("PREVIEW_EXPIRED");
    const controlTargets = [...row.targets, ...(artifactSnapshot?.targets || [])].filter(target => !target.missing);
    if (row.node.kind === "remote" && !row.node.sshBinding && row.recoverySshBinding && row.registryReview?.kind === "branch"
        && !row.isolationParentCleanup && row.confirmations === 0 && row.digest === params.digest) {
      const binding = row.recoverySshBinding;
      const fixedNode = { ...row.node, user: binding.user, port: binding.port, sshBinding: copy(binding) };
      if (typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      await this.verifyRecoverySshBinding(fixedNode, binding);
      row.node = fixedNode;
      delete row.recoverySshBinding;
    }
    if (row.node.kind !== "remote" || !row.node.sshBinding || !(isFastDeleteRow(row) || ["isolate", "move", "restore"].includes(row.action)) || row.confirmations !== 0 || row.digest !== params.digest
      || !controlTargets.length
      || row.branchRootReadOnly && (row.targets.length !== 1 || row.targets[0].missing)) fail("INVALID_REQUEST");
    if (!isFastDeleteRow(row) && row.observationMode !== "tmux") fail("CONTROL_ROOT_UNVERIFIED", "分支操作需要受管窗口观察。");
    if (Date.now() > row.expiresAt) fail("PREVIEW_EXPIRED");
    const spec = params.control;
    const focus = row.branchRootReadOnly ? row.targets[0].absolutePath : row.node.root;
    if (!spec || !Array.isArray(spec.targets) || !spec.targets.includes(focus)
      || spec.focusTarget !== focus || !Array.isArray(spec.protectedPaths)) fail("INVALID_REQUEST");
    if (row.registryReview?.kind === "branch" && (row.registryReview.allowedStateRoots?.length !== 1
      || row.registryReview.allowedStateRoots[0] !== (spec.stateRoot || "")))
      fail("CONTROL_ROOT_UNVERIFIED", "控制根与登记节点的状态配置不一致。");
    if (row.registryReview?.kind !== "branch" && spec.stateRoot)
      fail("CONTROL_ROOT_UNVERIFIED", "普通清理控制根只能取当前账号已有的状态配置。");
    const protectedTargets = [...new Set(controlTargets.flatMap(target => [target.absolutePath,
      ...(["move", "restore", "isolate"].includes(row.action) && target.destination
        ? [path.posix.join(row.node.root, target.destination)] : [])]))];
    const protectedPaths = [...new Set([...spec.protectedPaths, ...(row.registryReview?.requiredProtectedPaths || [])])];
    const observed = await inspectControl({ node: row.node, targets: spec.targets, focusTarget: spec.focusTarget,
      stateRoot: spec.stateRoot || "", protectedPaths, protectedTargets });
    if (observed.machine !== row.rootIdentity.machine || observed.user !== row.rootIdentity.user
      || observed.protectedPaths.some(item => item.state === "present" && item.overlaps)) fail("CONTROL_ROOT_UNVERIFIED");
    const peers = row.branchRootReadOnly ? await this.inspectBranchPeers?.(row, observed) : undefined;
    if (row.branchRootReadOnly && !peers) fail("NODE_IDENTITY_UNVERIFIED");
    row.controlSpec = { targets: copy(spec.targets), focusTarget: spec.focusTarget, stateRoot: spec.stateRoot || "",
      protectedPaths, protectedTargets, observed, ...(peers ? { peers } : {}) };
    if (row.action === "isolate") row.safety.backgroundIsolatedDelete = 0;
    row.digest = hash({ previewDigest: row.digest, node: row.node, controlSpec: row.controlSpec, ...(row.action === "isolate" ? { safety: row.safety } : {}) });
    const latest = await this.read(params.token, consumerRoot, params.digest);
    if (latest.digest !== memory.digest || latest.confirmations !== 0 || this.ledgerBaselines.get(latest) !== null)
      fail("CLEANUP_LEDGER_CHANGED", "该预览已开始审核，请重新预览。");
    this.previews.set(row.token, copy(row));
    return { ok: true, token: row.token, digest: row.digest, node: copy(row.node), control: copy(observed), safety: copy(row.safety) };
  }
  async bindLocalBranchControl(params) {
      const consumerRoot = requireConsumerRoot(params.consumerRoot);
      const row = this.previews.get(params.token);
      if (!row || row.consumerRoot !== consumerRoot) fail("PREVIEW_EXPIRED");
      const current = await this.read(params.token, consumerRoot, params.digest);
      if (current.digest !== row.digest || current.confirmations !== 0 || this.ledgerBaselines.get(current) !== null)
        fail("CLEANUP_LEDGER_CHANGED", "该预览已开始审核，请重新预览。");
      const artifactSnapshot = row?.isolationParentCleanup && row.includeIsolatedArtifacts ? this.previews.get(row.artifactSnapshotToken) : undefined;
      if (row?.isolationParentCleanup && row.includeIsolatedArtifacts
          && (!artifactSnapshot || artifactSnapshot.digest !== row.artifactSnapshotDigest || Date.now() > artifactSnapshot.expiresAt)) fail("PREVIEW_EXPIRED");
      const controlTargets = [...(row?.targets || []), ...(artifactSnapshot?.targets || [])].filter(target => !target.missing);
      if (!row || row.consumerRoot !== consumerRoot || row.node.kind !== "local" || row.digest !== params.digest
        || row.confirmations !== 0 || Date.now() > row.expiresAt || !(row.branchRootReadOnly || row.branchWorktreeBinding || row.branchRelated
          || row.registryReview?.kind === "branch" || row.registryReview?.related === true)
        || !controlTargets.length || typeof this.inspectLocalControl !== "function") fail("INVALID_REQUEST");
      if (!isFastDeleteRow(row) && row.observationMode !== "filesystem") fail("CONTROL_ROOT_UNVERIFIED", "分支操作需要本机执行状态观察。");
      const targets = [...new Set(controlTargets.flatMap(target => [target.absolutePath,
        ...(["move", "restore", "isolate"].includes(row.action) && target.destination
          ? [path.join(row.node.root, target.destination)] : [])]))];
      // The authorization ledger lives in the consuming project's state tree.
      // A local target containing it would erase the operation while it runs.
      await guardLocalConsumerLedger(row.node, targets, consumerRoot);
      const focus = row.branchRootReadOnly ? row.targets[0].absolutePath : row.node.root;
      const observed = await this.inspectLocalControl(targets, undefined, focus);
      const frozen = copy(row);
      frozen.localControlSpec = { targets, focus, observed };
      if (frozen.action === "isolate") frozen.safety.backgroundIsolatedDelete = 0;
      frozen.digest = hash({ previewDigest: row.digest, localControlSpec: frozen.localControlSpec, ...(frozen.action === "isolate" ? { safety: frozen.safety } : {}) });
      const latest = await this.read(params.token, consumerRoot, params.digest);
      if (latest.digest !== row.digest || latest.confirmations !== 0 || this.ledgerBaselines.get(latest) !== null)
        fail("CLEANUP_LEDGER_CHANGED", "该预览已开始审核，请重新预览。");
      this.previews.set(frozen.token, copy(frozen));
      if (frozen.action === "isolate" && !frozen.branchRelated && frozen.registryReview?.kind === "branch") {
        this.localIsolationReviews.set(frozen.token, { binding: this.localIsolationBinding(frozen), approved: false });
      }
      return { ok: true, token: frozen.token, digest: frozen.digest, control: copy(observed), safety: copy(frozen.safety) };
  }
  localCleanupExecutors(node, relativePath, excludeBusyToken) {
      const result = [];
      const requested = path.resolve(node.root, relativePath);
      const overlaps = (left, right) => {
        const a = process.platform === "win32" ? left.toLowerCase() : left;
        const b = process.platform === "win32" ? right.toLowerCase() : right;
        const ab = path.relative(a, b), ba = path.relative(b, a);
        return !ab || !ba || ab !== ".." && !ab.startsWith(".." + path.sep) && !path.isAbsolute(ab)
          || ba !== ".." && !ba.startsWith(".." + path.sep) && !path.isAbsolute(ba);
      };
      for (const token of this.busy) {
        if (token === excludeBusyToken) continue;
        const row = this.previews.get(token);
        if (row?.node?.kind !== "local") continue;
        const paths = (row.targets || []).flatMap(target => [target.relativePath, target.destination].filter(value => typeof value === "string"));
        if (paths.some(value => overlaps(requested, path.resolve(row.node.root, value))))
          result.push({ kind: "active_local_cleanup" });
      }
      for (const [key] of this.localExecutions) {
        const [token, index] = key.split(":"), row = this.previews.get(token), target = row?.targets[Number(index)];
        if (row?.node?.kind === "local" && target && [target.relativePath, target.destination].filter(value => typeof value === "string")
          .some(value => overlaps(requested, path.resolve(row.node.root, value))))
          result.push({ kind: "active_local_transfer" });
      }
      return result;
  }
  async inspect(params) {
    if (!params.node?.root || !["file", "directory"].includes(params.target?.type)) fail("INVALID_REQUEST");
    if (params.expectedRecoverySshBinding !== undefined) {
      if (params.node.kind !== "remote" || params.node.sshBinding || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      await this.verifyRecoverySshBinding(params.node, params.expectedRecoverySshBinding);
    }
    const result = await this.checked({ node: params.node, root: params.node.root, action: "inventory", target: params.target,
      ...(params.expectedRecoverySshBinding ? { recoverySshBinding: params.expectedRecoverySshBinding } : {}),
      manifestOnly: params.manifestOnly === true, presenceOnly: params.presenceOnly === true,
      allowMissing: params.allowMissing === true, observeExecutors: params.observeExecutors === true });
    if (params.consumerRoot !== undefined) requireConsumerRoot(params.consumerRoot);
    if (params.observeExecutors === true && params.node.kind === "local") {
      result.executors = this.localCleanupExecutors(params.node, params.target.relativePath);
      if (typeof this.observePendingLocalCleanups !== "function") fail("LOCAL_CLEANUP_OBSERVATION_UNAVAILABLE");
      const pending = await this.observePendingLocalCleanups([{ node: params.node, targets: [{ relativePath: params.target.relativePath }] }]);
      if (!Array.isArray(pending) || pending.length !== 1 || typeof pending[0] !== "boolean") fail("LOCAL_CLEANUP_OBSERVATION_UNAVAILABLE");
      result.executorsChecked = !pending[0];
      result.executorScope = "local_managed_cleanup_and_pending";
      if (pending[0]) result.queryError = "相关清理请求尚未结算；执行器状态未知。";
    }
    return result;
  }
  /** Read-only observation of a frozen receipt. Never settles audit state or starts a file operation. */
  /** Active batched presence query for a fast confirmed row; read-only. */
  async fastVerify(row, indexes) {
    const single = !Array.isArray(indexes);
    const list = single ? [indexes] : indexes;
    for (const i of list) if (!Number.isInteger(i) || !row.targets[i]) fail("INVALID_TARGET");
    const proofs = {};
    const live = list.filter(i => {
      if (row.targets[i].missing) proofs[i] = { ok: true, state: "absent", status: "absent", target: row.targets[i] };
      return !row.targets[i].missing;
    });
    if (live.length) {
      // Expansion is grouped per target: the deterministic entry-bound
      // isolation twin of a mode-A directory rides in the SAME group (bound to
      // the frozen original dev/inode), and groups are packed into read-only
      // batch-verify RPCs of at most FAST_VERIFY_BATCH_LIMIT EXPANDED entries
      // (engine FAST_BATCH_LIMIT parity). Public status/check/verify/settle
      // all share this entry point, so 2501+ directories no longer overflow a
      // single RPC; independent batches run at most two at a time and pairing
      // is resolved by relativePath+type, never by response position.
      const entries = [];
      const slots = []; // per live position: { orig, iso|null } slot indices into entries
      for (const i of live) {
        const target = row.targets[i];
        const orig = entries.length;
        entries.push({ relativePath: target.relativePath, type: target.type, device: target.device, inode: target.inode });
        let iso = null;
        if (target.type === "directory" && !target.archived && target.isolationName) {
          // Older mode-A requests also need the temporary tree checked; it
          // was not an independently approved target.
          const parent = target.relativePath.slice(0, target.relativePath.lastIndexOf("/") + 1);
          iso = entries.length;
          entries.push({ relativePath: parent + target.isolationName, type: "directory", device: target.device, inode: target.inode });
        }
        slots.push({ orig, iso });
      }
      const chunks = [];
      const slotChunk = new Array(slots.length);
      let chunk = { start: 0, end: 0 };
      slots.forEach((slot, position) => {
        const size = slot.iso === null ? 1 : 2;
        if (chunk.end > chunk.start && chunk.end - chunk.start + size > FAST_VERIFY_BATCH_LIMIT) { chunks.push(chunk); chunk = { start: chunk.end, end: chunk.end }; }
        slotChunk[position] = chunks.length; // this slot lands in the chunk being filled
        chunk.end += size;
      });
      if (chunk.end > chunk.start) { chunks.push(chunk); slotChunk[slotChunk.length - 1] = chunks.length - 1; }
      const responses = new Array(chunks.length);
      const failures = new Array(chunks.length);
      for (let s = 0; s < chunks.length; s += 2) { // read-only batches: at most two in flight
        const settled = await Promise.allSettled(chunks.slice(s, s + 2).map(async part => {
          const result = await this.checkedForRow(row, {
          node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
          action: "batch-verify", authorizationMode: "confirmed_paths", entries: entries.slice(part.start, part.end) });
          if (!row.rootIdentity || !result.rootIdentity || hash(result.rootIdentity) !== hash(row.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
          return result;
        }));
        settled.forEach((outcome, k) => {
          if (outcome.status === "fulfilled") responses[s + k] = outcome.value;
          else failures[s + k] = outcome.reason;
        });
      }
      const rowsByKey = new Map(), duplicateKeys = new Set();
      responses.forEach((result, ci) => {
        if (result) for (const answered of result.targets || []) {
          const key = ci + " " + answered.relativePath + "\u0000" + answered.type;
          if (rowsByKey.has(key)) duplicateKeys.add(key);
          else rowsByKey.set(key, answered);
        }
      });
      let batchFailure;
      live.forEach((i, position) => {
        const target = row.targets[i];
        const { orig, iso } = slots[position];
        const ci = slotChunk[position]; // original and isolation twin share the chunk
        if (failures[ci]) {
          // A failed batch answers for NOTHING it carried: those entries are
          // safely unknown (never "gone"), while other batches' resolved
          // evidence stands untouched and batchExecuting is left alone.
          batchFailure ||= failures[ci];
          proofs[i] = { ok: false, state: "unknown", queryError: failures[ci].code || failures[ci].message, target };
          return;
        }
        const originalKey = ci + " " + entries[orig].relativePath + "\u0000" + entries[orig].type;
        const isolationKey = iso === null ? null : ci + " " + entries[iso].relativePath + "\u0000directory";
        if (duplicateKeys.has(originalKey) || isolationKey !== null && duplicateKeys.has(isolationKey)) {
          proofs[i] = { ok: false, state: "unknown", queryError: "DUPLICATE_ANSWER", target };
          return;
        }
        const entry = rowsByKey.get(originalKey) || { status: "missing" };
        let state;
        const proofExtra = {};
        if (iso !== null) {
          const isoRow = rowsByKey.get(isolationKey) || { status: "missing" };
          proofExtra.isolationStatus = isoRow.status;
          // A temporary isolation name is not a separately reviewed target.
          // A replacement at the user's original path needs a fresh review.
          if (isoRow.status !== "gone") state = "unknown";
          else state = entry.status === "gone" ? "completed"
              : entry.status === "missing" ? "unknown"
                : entry.status === "replaced" ? "unknown"
                : row.batchExecuting || row.states[i] === "executing" || row.states[i] === "completed" ? "unknown" : "pending";
        } else {
          state = entry.status === "gone" ? "completed"
            : entry.status === "replaced" ? "unknown"
              : entry.status === "missing" ? "unknown" : "pending";
        }
        proofs[i] = { ok: true, state, status: entry.status, target: entry,
          ...(entry.status === "replaced" ? { code: "SOURCE_RECREATED_OR_CHANGED" } : {}), ...proofExtra };
      });
      if (single && batchFailure) throw batchFailure; // single-index callers keep their own error handling
    }
    return single ? proofs[list[0]] : proofs;
  }
  /** v1.10 exception recovery: one public check call is one observation round.
   *
   * Answers contract questions per caller key with CURRENT facts only: the
   * engine re-reads the filesystem and shares ONE managed-window sweep per
   * batch; frozen receipts are never replayed as this round's evidence. A
   * backend token additionally cross-checks the frozen target, node and root
   * (a token never travels across nodes or roots) and contributes its entry
   * identity plus the explicit isolation mapping - the isolation name is
   * never guessed. Unanswered, duplicated, contradicted or failed keys stay
   * unknown; nothing observed here authorizes a confirm/execute/settle step.
   */
  async observeBatch(params, excludeBusyToken) {
    const node = params.node, observationId = params.observationId, targets = params.targets;
    if (!node?.root || typeof observationId !== "string" || !observationId
        || !Array.isArray(targets) || !targets.length || targets.length > 5000) fail("INVALID_REQUEST");
    if (params.readConcurrency !== 1 && params.readConcurrency !== 2) fail("INVALID_REQUEST");
    if (params.expectedRecoverySshBinding !== undefined) {
      if (node.kind !== "remote" || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      await this.verifyRecoverySshBinding(node, params.expectedRecoverySshBinding);
    }
    const observedPath = value => typeof value === "string" && value && value.length <= 4096 && !value.startsWith("/")
      && !/[\\\x00\r\n\x00-\x1f:*?[\]{}]/.test(value) && !value.split("/").some(part => !part || part === "." || part === "..");
    const seen = new Set(), planned = [], plannedByKey = new Map(), early = new Map();
    // One frozen backend row is READ at most once per observeBatch call; every
    // target pinned to the same token shares that immutable snapshot (rows
    // are never mutated here), and a token that failed to read is remembered
    // as failed for the rest of the round instead of being retried per target.
    // The next public call reads again: no cross-round cache, read()'s own
    // semantics for other callers stay exactly as they were.
    const rowSnapshots = new Map(), ROW_READ_FAILED = Symbol("row-read-failed");
    // Every token read inside the round binds the caller's local consumer root; a round that
    // carries backend references without one is refused at REQUEST level, not per target.
    const consumerRoot = targets.some(target => target?.backendToken !== undefined || target?.backendIndex !== undefined)
      ? requireConsumerRoot(params.consumerRoot) : undefined;
    for (const target of targets) {
      const key = target?.key, rel = target?.relativePath, type = target?.type;
      if (typeof key !== "string" || !key || seen.has(key) || !["file", "directory"].includes(type)) fail("INVALID_REQUEST");
      if (!observedPath(rel)) fail("INVALID_REQUEST");
      if (rel.split("/").includes(".git")) fail("PROTECTED_PATH");
      if (rel.startsWith("clean_dir/") && !/^clean_dir\/job-[a-f0-9]{48}\//.test(rel)
          && !(type === "directory" && /^clean_dir\/job-[a-f0-9]{48}$/.test(rel))) fail("UNSAFE_DESTINATION");
      seen.add(key);
      let device = target.device, inode = target.inode, row, archived = false, deleteLifecycle;
      let isolationRelativePath = target.isolationRelativePath, rootIdentity = params.rootIdentity;
      if (target.backendToken !== undefined || target.backendIndex !== undefined) {
        if (typeof target.backendToken !== "string" || !Number.isInteger(target.backendIndex) || target.backendIndex < 0
            || isolationRelativePath !== undefined && typeof isolationRelativePath !== "string"
            || target.backendDigest !== undefined && typeof target.backendDigest !== "string") fail("INVALID_REQUEST");
        const unknown = code => { early.set(key, { key, relativePath: rel, type, state: "unknown", executors: [], executorsChecked: false,
          ...(isolationRelativePath !== undefined ? { isolationChecked: false } : {}), error: { code, message: code } }); };
        const snapshot = rowSnapshots.get(target.backendToken);
        if (snapshot === ROW_READ_FAILED) { unknown("TOKEN_UNAVAILABLE"); continue; }
        if (snapshot !== undefined) row = snapshot;
        // The round's stop codes (attribution, unbound legacy, corrupt) surface per target as
        // that target's honest unknown instead of being flattened into TOKEN_UNAVAILABLE.
        else try { row = await this.read(target.backendToken, consumerRoot, typeof target.backendDigest === "string" ? target.backendDigest : undefined); rowSnapshots.set(target.backendToken, row); }
        catch (error) { rowSnapshots.set(target.backendToken, ROW_READ_FAILED); unknown(String(error?.code || "TOKEN_UNAVAILABLE")); continue; }
        // A raced-in project record keeps its own value; if it no longer matches THIS target's
        // frozen reference, the target answers unknown rather than borrowing foreign facts.
        if (typeof target.backendDigest === "string" && row.digest !== target.backendDigest) { unknown("TOKEN_DIGEST_MISMATCH"); continue; }
        // Cross-node or cross-root token reuse is refused per target, never
        // answered with the wrong root's facts.
        const bound = row.node?.sshBinding;
        const requestedNodeMatches = bound && node.kind === "remote" && row.node.kind === node.kind && row.node.root === node.root
          && bound.alias === node.host && bound.requestedUser === String(node.user || "") && bound.requestedPort === Number(node.port || 22)
          && (!row.node.id || !node.id || row.node.id === node.id);
        if (!(sameNode(row.node, node) || requestedNodeMatches) || rootIdentity !== undefined && hash(row.rootIdentity) !== hash(rootIdentity)) { unknown("TOKEN_NODE_MISMATCH"); continue; }
        const frozenSsh = row.node?.sshBinding || row.recoverySshBinding;
        if (row.node?.kind === "remote" && !frozenSsh && (row.batchExecuting
            || ["accepted", "executing", "unknown"].includes(row.isolatedDelete?.phase)
            || ["executing", "unknown"].includes(row.parentOutcome)
            || Array.isArray(row.states) && row.states.some(state => ["executing", "unknown"].includes(state)))) {
          unknown("ORIGINAL_SSH_BINDING_UNVERIFIED"); continue;
        }
        if (node.sshBinding && row.finalized !== true && hash(node.sshBinding) !== hash(row.node.sshBinding || null)) { unknown("TOKEN_NODE_MISMATCH"); continue; }
        if (row.finalized === true) {
          if (isolationRelativePath !== undefined && !observedPath(isolationRelativePath)) fail("INVALID_REQUEST");
          planned.push({ key, relativePath: rel, type, device, inode, isolationRelativePath, rootIdentity: row.rootIdentity,
            transportNode: frozenSsh ? row.node : node, recoverySshBinding: frozenSsh ? row.recoverySshBinding : params.expectedRecoverySshBinding, archived: false });
          plannedByKey.set(key, planned[planned.length - 1]);
          continue;
        }
        if (row.isolatedFinalized === true) { unknown("ISOLATED_TARGETS_REQUIRE_REQUERY"); continue; }
        const frozen = row.targets[target.backendIndex];
        // 0.2.111: an isolate token that owns a background-delete lifecycle may
        // ALSO be observed through its registered destination paths. The
        // binding still comes from the frozen ledger row only — a caller claim
        // the row contradicts stays an explicit unknown, never a probe.
        const lifecycle = row.isolatedDelete && typeof row.isolatedDelete === "object" ? row.isolatedDelete : undefined;
        const destinationBound = Boolean(frozen) && !frozen.missing && frozen.type === type
          && lifecycle !== undefined && frozen.destination === rel;
        // The deletion lifecycle semantics below apply ONLY to the destination
        // rows; a source-path observation of the same token keeps the existing
        // state derivation untouched.
        if (destinationBound) deleteLifecycle = lifecycle;
        if (!frozen || frozen.type !== type || (frozen.relativePath !== rel && !destinationBound)) { unknown("TOKEN_TARGET_MISMATCH"); continue; }
        device = frozen.device; inode = frozen.inode; rootIdentity = row.rootIdentity; archived = Boolean(frozen.archived) || destinationBound;
        // Only the frozen mapping counts as an explicit isolation path; the
        // observer never guesses one, and a caller claim the row contradicts
        // is refused instead of probed.
        const frozenIso = frozen.type === "directory" && !frozen.archived && frozen.isolationName
          ? rel.slice(0, rel.lastIndexOf("/") + 1) + frozen.isolationName : undefined;
        if (isolationRelativePath !== undefined && isolationRelativePath !== frozenIso) { unknown("TOKEN_TARGET_MISMATCH"); continue; }
        isolationRelativePath = frozenIso;
      }
      if (isolationRelativePath !== undefined && !observedPath(isolationRelativePath)) fail("INVALID_REQUEST");
      const item = { key, relativePath: rel, type, device, inode, isolationRelativePath, rootIdentity, row, archived,
        transportNode: row?.node || node, recoverySshBinding: row?.recoverySshBinding || params.expectedRecoverySshBinding,
        deleteLifecycle, index: row ? target.backendIndex : undefined };
      planned.push(item); plannedByKey.set(key, item);
    }
    // Original and its explicit isolation probe travel together; batches are
    // capped in EXPANDED entries (engine FAST_BATCH_LIMIT parity) and issued
    // inside the caller's read budget and the overlapping request-scope budget.
    const scope = observationScope(node, planned);
    const groups = new Map();
    for (const item of planned) {
      const id = hash([item.rootIdentity || null, item.transportNode.sshBinding || null, item.recoverySshBinding || null]);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }
    const batches = [];
    for (const items of groups.values()) {
      let part = { items: [], size: 0 };
      for (const item of items) {
        const size = item.isolationRelativePath === undefined ? 1 : 2;
        if (part.size && part.size + size > FAST_VERIFY_BATCH_LIMIT) { batches.push(part); part = { items: [], size: 0 }; }
        part.items.push(item); part.size += size;
      }
      if (part.size) batches.push(part);
    }
    const batchIndex = new Map();
    batches.forEach((part, index) => part.items.forEach(item => batchIndex.set(item.key, index)));
    const responses = new Array(batches.length), failures = new Array(batches.length);
    for (let s = 0; s < batches.length; s += params.readConcurrency) {
      const settled = await Promise.allSettled(batches.slice(s, s + params.readConcurrency).map(part => {
        const entries = part.items.map(item => ({ key: item.key, relativePath: item.relativePath, type: item.type,
          ...(item.device === undefined ? {} : { device: item.device }),
          ...(item.inode === undefined ? {} : { inode: item.inode }),
          ...(item.isolationRelativePath === undefined ? {} : { isolationRelativePath: item.isolationRelativePath }) }));
        const rootIdentity = part.items[0].rootIdentity;
        return this.observeSlot(scope, () => this.checked({ node: part.items[0].transportNode, root: node.root,
          ...(part.items[0].recoverySshBinding ? { recoverySshBinding: part.items[0].recoverySshBinding } : {}),
          ...(rootIdentity === undefined ? {} : { rootIdentity }), action: "batch-observe", observationId, entries }));
      }));
      settled.forEach((outcome, k) => {
        if (outcome.status === "fulfilled") responses[s + k] = outcome.value;
        else failures[s + k] = outcome.reason;
      });
    }
    const answers = new Map(), duplicate = new Set();
    let roundIdentity;
    responses.forEach((result, index) => {
      if (!result) return;
      const mismatch = code => { responses[index] = null; failures[index] = Object.assign(Error(code), { code }); };
      // A response not bound to THIS round and root is untrusted wholesale.
      if (result.observationId !== observationId) return mismatch("ANSWER_MISMATCH");
      if (roundIdentity === undefined) roundIdentity = result.rootIdentity;
      else if (hash(roundIdentity) !== hash(result.rootIdentity)) return mismatch("ROOT_IDENTITY_CHANGED");
      for (const answered of Array.isArray(result.observations) ? result.observations : []) {
        if (answers.has(answered.key)) { answers.delete(answered.key); duplicate.add(answered.key); }
        else answers.set(answered.key, answered);
      }
    });
    const deriveState = (item, answered, observation) => {
      if (answered.error) return "unknown";
      const status = observation.status, iso = observation.isolationStatus;
      if (observation.pendingCleanupUnknown || observation.executorsChecked && observation.executors.length
          && (status === "gone" || status === "replaced" || iso !== undefined)) return "unknown";
      if (item.row?.node?.kind === "local" && item.row.observationMode === "filesystem"
          && ["executing", "unknown"].includes(item.row.states?.[item.index]) && item.row.localExecutorEnded?.[item.index] !== true)
        return "unknown";
      if (item.row && isFastDeleteRow(item.row)) {
        if (item.row.batchExecuting !== false || item.row.states[item.index] !== "completed"
            || !fastExitKnown(item.row)) return "unknown";
      }
      if (item.deleteLifecycle) {
        // Background-delete observation of one registered destination:
        // completion additionally requires the LEDGER lifecycle to say
        // completed — while the delete is accepted/executing/unknown, an
        // absent destination is not proof (the mutation answer may have been
        // lost), and a still-present or replaced path is never residue that
        // authorizes another deletion from here.
        if (item.deleteLifecycle.phase === "completed") {
          return status === "gone" && isolatedExitKnown(item.deleteLifecycle, item.row?.node) ? "completed" : "unknown";
        }
        if (status === "present") return item.deleteLifecycle.phase === "executing" ? "executing" : "pending";
        return "unknown";
      }
      if (iso !== undefined) {
        // This is the temporary isolation name of the approved original path.
        if (observation.isolationChecked !== true || iso !== "gone") return "unknown";
        if (status === "gone") return "completed";
        if (status === "replaced") return "unknown";
        if (status !== "present") return "unknown";
        return item.row?.batchExecuting || item.row?.states?.[item.index] === "executing" || item.row?.states?.[item.index] === "completed" ? "unknown" : "pending";
      }
      if (status === "gone") return "completed";
      if (status === "replaced") return "unknown";
      if (status !== "present") return "unknown";
      if (observation.executorsChecked && observation.executors.length) return "executing";
      return item.row?.batchExecuting || item.row?.states?.[item.index] === "executing" ? "unknown" : "pending";
    };
    const localItems = planned.filter(item => item.transportNode.kind === "local");
    const localIndexes = new Map(localItems.map((item, index) => [item.key, index]));
    let pendingLocal, pendingLocalError;
    if (localItems.length) {
      try {
        if (typeof this.observePendingLocalCleanups !== "function") fail("LOCAL_CLEANUP_OBSERVATION_UNAVAILABLE");
        pendingLocal = await this.observePendingLocalCleanups(localItems.map(item => ({ node: item.transportNode,
          targets: [item.relativePath, item.isolationRelativePath].filter(Boolean).map(relativePath => ({ relativePath })) })));
        if (!Array.isArray(pendingLocal) || pendingLocal.length !== localItems.length || pendingLocal.some(value => typeof value !== "boolean"))
          fail("LOCAL_CLEANUP_OBSERVATION_UNAVAILABLE");
      } catch (error) { pendingLocalError = error; }
    }
    const observations = [];
    for (const target of targets) {
      const key = target.key;
      if (early.has(key)) { observations.push(early.get(key)); continue; }
      const item = plannedByKey.get(key), base = { key, relativePath: item.relativePath, type: item.type };
      // Every non-answer is an EXPLICIT unknown: SE must never mistake a dropped,
      // duplicated or failed-batch row for absence, and never read a bare error
      // as "no verdict yet". Answered rows keep deriveState semantics untouched.
      const unknownWith = (code, message) => ({ ...base, state: "unknown", executors: [], executorsChecked: false,
        ...(item.isolationRelativePath === undefined ? {} : { isolationChecked: false }), error: { code, message: message || code } });
      const index = batchIndex.get(item.key);
      // A failed batch answers for NOTHING it carried: its keys are unknown,
      // never "gone", while other batches' fresh facts stand untouched.
      if (failures[index]) { observations.push(unknownWith(failures[index].code || "OBSERVATION_UNAVAILABLE", failures[index].message)); continue; }
      if (duplicate.has(key)) { observations.push(unknownWith("DUPLICATE_ANSWER")); continue; }
      const answered = answers.get(key);
      if (!answered) { observations.push(unknownWith("ANSWER_MISSING")); continue; }
      const observation = { ...base, status: answered.status, target: answered.target,
        executors: Array.isArray(answered.executors) ? answered.executors : [], executorsChecked: answered.executorsChecked === true,
        ...(answered.isolationStatus !== undefined ? { isolationStatus: answered.isolationStatus, isolationChecked: answered.isolationChecked === true }
          : item.isolationRelativePath !== undefined ? { isolationStatus: "unknown", isolationChecked: false } : {}) };
      if (item.transportNode.kind === "local") {
        observation.executors = [...observation.executors, ...[item.relativePath, item.isolationRelativePath].filter(Boolean)
          .flatMap(relativePath => this.localCleanupExecutors(item.transportNode, relativePath, excludeBusyToken))];
        const pending = !pendingLocalError && pendingLocal[localIndexes.get(item.key)];
        observation.executorsChecked = !pendingLocalError && !pending;
        observation.executorScope = "local_managed_cleanup_and_pending";
        if (pending || pendingLocalError) {
          observation.pendingCleanupUnknown = true;
          observation.error = { code: pendingLocalError?.code || "LOCAL_CLEANUP_OUTCOME_UNKNOWN",
            message: pendingLocalError ? String(pendingLocalError.message || pendingLocalError) : "相关清理请求尚未结算；执行器状态未知。" };
        }
      }
      if (answered.error) observation.error = answered.error;
      if (item.row) observation.state = deriveState(item, answered, observation);
      else if (observation.error || observation.executorsChecked && observation.executors.length
          && ["gone", "replaced"].includes(observation.status)) observation.state = "unknown";
      observations.push(observation);
    }
    return { ok: true, observationId, capabilities: { batchCleanupObservation: 1, maxTargets: 5000 },
      ...(roundIdentity === undefined ? {} : { rootIdentity: roundIdentity }), observations };
  }
  async check(params) {
    const row = await this.read(params.token, params.consumerRoot, typeof params.backendDigest === "string" ? params.backendDigest : undefined), index = params.index;
    if (row.node?.kind === "remote" && !row.node.sshBinding && !row.recoverySshBinding
        && (row.batchExecuting || row.states?.some(state => ["executing", "unknown"].includes(state)))) fail("ORIGINAL_SSH_BINDING_UNVERIFIED");
    if (row.finalized === true || row.isolatedFinalized === true) fail("CLEANUP_ALREADY_FINALIZED", "请求已结束；当前路径须重新主动查询。");
    if (!Number.isInteger(index) || !row.targets[index]) fail("INVALID_TARGET");
    if (isFastDeleteRow(row)) {
      const proof = await this.fastVerify(row, index);
      const fresh = await this.read(params.token, params.consumerRoot, typeof params.backendDigest === "string" ? params.backendDigest : undefined);
      return fresh.batchExecuting || proof.state === "completed" && (fresh.states[index] !== "completed" || !fastExitKnown(fresh)) ? { ...proof, state: "unknown" } : proof;
    }
    if (row.observationMode) {
      // r108: a completed observation is durable before the answer returns. The
      // ledger must never keep saying "executing" after the engine proved the
      // move completed; a background delete reads ONLY persisted states.
      const proof = this.requireExecutorEnd(await this.observe(row, index), row, index);
      if (proof && proof.state === "completed" && row.states[index] !== "completed") { row.states[index] = "completed"; await this.persistObservationProgress(row, [{ index, state: "completed" }]); }
      if (proof.executorStopped === true) await this.resolvePending?.(row.token + ":" + index);
      return proof;
    }
    return this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity, target: row.targets[index],
      action: "check", settledAction: row.action, deleted: row.action === "delete", receiptCompleted: row.states[index] === "completed",
      ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}) });
  }
  async previewIsolationParents(params) {
    const tokens = params.isolationTokens ?? [params.isolationToken];
    if (!Array.isArray(tokens) || !tokens.length || tokens.length > 500 || new Set(tokens).size !== tokens.length) fail("INVALID_REQUEST");
    const originals = [];
    for (const token of tokens) originals.push(await this.read(token, params.consumerRoot));
    const original = originals.find(row => row.isolatedFinalized !== true) || originals[0];
    if (originals.some(row => row.action !== "isolate")) fail("NOT_ISOLATION_TOKEN");
    if (originals.some(row => !sameNode(row.node, original.node) || hash(row.rootIdentity) !== hash(original.rootIdentity)
        || row.isolatedFinalized !== true && hash(row.node) !== hash(original.node))) fail("ROOT_IDENTITY_CHANGED");
    if (originals.some(row => row.isolatedFinalized !== true
        && hash(row.controlRootIdentity || null) !== hash(original.controlRootIdentity || null))) fail("CONTROL_ROOT_CHANGED");
    if (original.node.kind === "remote" && !original.node.sshBinding) {
      const bindings = originals.map(row => row.recoverySshBinding).filter(Boolean);
      if (bindings.some(binding => hash(binding) !== hash(bindings[0]))) fail("SSH_BINDING_CHANGED");
      if (originals.some(row => !row.recoverySshBinding && (row.isolatedDelete && ["accepted", "executing", "unknown"].includes(row.isolatedDelete.phase)
          || Array.isArray(row.states) && row.states.some(state => ["executing", "unknown"].includes(state))))) fail("ORIGINAL_SSH_BINDING_UNVERIFIED");
      if (!bindings.length && typeof this.resolveRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      original.recoverySshBinding = bindings[0] || await this.resolveRecoverySshBinding(original.node);
      if (typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      await this.verifyRecoverySshBinding(original.node, original.recoverySshBinding);
    }
    const finalized = originals.filter(row => row.isolatedFinalized === true);
    if (finalized.some(row => !row.operationId || row.isolatedDelete?.operationId !== row.operationId
        || row.isolatedDelete?.phase !== "completed" || row.isolatedDelete?.verifiedBy !== "active_absence")) fail("CLEANUP_NOT_VERIFIED");
    if (finalized.length && !Array.isArray(params.finalizedDestinations)) fail("ISOLATED_TARGETS_REQUIRE_REQUERY");
    const restored = new Map();
    for (const row of finalized) {
      const values = params.finalizedDestinations.filter(item => item?.token === row.token).map(item => item.destination);
      if (!values.length || values.some(value => typeof value !== "string" || value.length > 4096
          || !/^clean_dir\/job-[a-f0-9]{48}\//.test(value) || /[\\\x00-\x1f:*?[\]{}]/.test(value)
          || value.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")))
        fail("ISOLATED_TARGETS_REQUIRE_REQUERY");
      restored.set(row.token, values);
    }
    if (finalized.length && params.forReplacement === true) {
      const targets = finalized.flatMap(row => params.finalizedDestinations.filter(item => item?.token === row.token)
        .map((item, index) => ({ key: row.token + ":" + index, relativePath: item.destination, type: item.type })));
      if (targets.some(target => !["file", "directory"].includes(target.type))) fail("ISOLATED_TARGETS_REQUIRE_REQUERY");
      await this.lease(original.node, targets.map(target => ({ relativePath: target.relativePath })), async () => {
        const observationId = crypto.randomBytes(12).toString("hex");
        const observed = await this.observeBatch({ node: original.node, consumerRoot: original.consumerRoot,
          rootIdentity: original.rootIdentity, observationId, targets, readConcurrency: 1,
          ...(original.recoverySshBinding ? { expectedRecoverySshBinding: original.recoverySshBinding } : {}) });
        if (observed.ok !== true || observed.observationId !== observationId || hash(observed.rootIdentity) !== hash(original.rootIdentity)
            || observed.observations.length !== targets.length || targets.some(target => {
              const matches = observed.observations.filter(item => item.key === target.key);
              return matches.length !== 1 || matches[0].relativePath !== target.relativePath || matches[0].type !== target.type
                || matches[0].status !== "gone" || matches[0].error
                || original.node.kind !== "local" && (matches[0].executorsChecked !== true
                  || !Array.isArray(matches[0].executors) || matches[0].executors.length);
            })) fail("ISOLATED_TARGETS_REQUIRE_REQUERY", "已完成目标或执行器当前未核实，请重新查询。");
        if (original.node.kind === "local") for (const target of targets) {
          const current = await this.inspect({ node: original.node,
            target: { relativePath: target.relativePath, type: target.type }, allowMissing: true, presenceOnly: true, observeExecutors: true });
          if (hash(current.rootIdentity) !== hash(original.rootIdentity) || current.target?.missing !== true
              || current.executorsChecked !== true || !Array.isArray(current.executors) || current.executors.length)
            fail("ISOLATED_TARGETS_REQUIRE_REQUERY", "本机目标或执行器当前未核实，请重新查询。");
        }
      });
    }
    const destinations = [...new Set(originals.flatMap(row => row.isolatedFinalized === true ? restored.get(row.token)
      : row.targets.filter(target => !target.missing).map(target => target.destination)))];
    if (new Set(destinations.map(destination => destination.split("/").slice(0, 2).join("/"))).size !== 1) fail("EMPTY_ISOLATION_SCOPE_INVALID");
    if (!destinations.length) return { ok: true, eligible: false, targets: [] };
    const result = await this.checkedForRow(original, { node: original.node, root: original.node.root, rootIdentity: original.rootIdentity,
      action: "inspect-isolation-parents", destinations, forReplacement: params.forReplacement === true,
      ...(original.controlRootIdentity ? { controlRootIdentity: original.controlRootIdentity } : {}) });
    if (hash(result.rootIdentity) !== hash(original.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
    if (!result.eligible || (!result.targets?.length && params.forReplacement !== true)) return { ok: true, eligible: false, targets: [], reason: result.reason };
    let artifactSnapshot;
    if (params.forReplacement === true) {
      const byDestination = new Map();
      for (const source of originals.filter(source => source.isolatedFinalized !== true)) for (const target of source.targets.filter(target => !target.missing)) {
        const previous = byDestination.get(target.destination);
        if (previous && previous.type !== target.type) fail("UNCERTAIN_TYPE");
        byDestination.set(target.destination, { relativePath: target.destination, destination: target.destination, type: target.type });
      }
      if (!byDestination.size) fail("ISOLATED_TARGETS_REQUIRE_REQUERY", "已完成目标请使用空目录审核。");
      for (const source of finalized) for (const item of params.finalizedDestinations.filter(item => item?.token === source.token)) {
        const previous = byDestination.get(item.destination);
        if (previous && previous.type !== item.type) fail("UNCERTAIN_TYPE");
        byDestination.set(item.destination, { relativePath: item.destination, destination: item.destination, type: item.type });
      }
      const expected = [...byDestination.values()];
      artifactSnapshot = await this.previewFast(original.node, expected, undefined, original.consumerRoot, false, undefined, false,
        original.controlRootIdentity ? { rootIdentity: original.rootIdentity, controlRootIdentity: original.controlRootIdentity } : undefined,
        original.recoverySshBinding);
      if (hash(artifactSnapshot.rootIdentity) !== hash(original.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
      if (artifactSnapshot.targets.length !== expected.length || expected.some((target, i) =>
          artifactSnapshot.targets[i].relativePath !== target.relativePath || artifactSnapshot.targets[i].type !== target.type)) fail("PREVIEW_CHANGED");
      const finishedPaths = new Set(finalized.flatMap(source => restored.get(source.token)));
      if (artifactSnapshot.targets.some(target => finishedPaths.has(target.relativePath) && target.missing !== true))
        fail("ISOLATED_TARGETS_REQUIRE_REQUERY", "已完成目标已重新出现，请单独审核当前文件。");
      if (!result.targets.length && artifactSnapshot.targets.every(target => target.missing))
        return { ok: true, eligible: false, targets: [] };
    }
    const row = { token: crypto.randomBytes(24).toString("hex"), operationId: "cleanup-" + crypto.randomBytes(16).toString("hex"),
      consumerRoot: original.consumerRoot, node: copy(original.node), rootIdentity: copy(original.rootIdentity),
      action: "delete", authorizationMode: "confirmed_paths", isolationParentCleanup: true,
      sourceIsolationToken: original.token, sourceIsolationTokens: tokens, destinations, includeIsolatedArtifacts: params.forReplacement === true,
      ...(cleanupNodeIdentity(result.nodeIdentity, result.rootIdentity) ? { nodeIdentity: cleanupNodeIdentity(result.nodeIdentity, result.rootIdentity) } : {}),
      targets: copy(result.targets), confirmations: 0, expiresAt: Date.now() + 30 * 60 * 1000,
      states: result.targets.map(() => "pending"), safety: { emptyDirectoriesOnly: 1, parentCwdRequired: 1, doubleConfirmation: 1 } };
    for (const field of ["controlRootIdentity", "controlSpec", "localControlSpec", "branchRelated", "tmuxSessionPrefix", "recoverySshBinding"]) {
      if (original[field] !== undefined) row[field] = copy(original[field]);
    }
    if (artifactSnapshot) { row.artifactSnapshotToken = artifactSnapshot.token; row.artifactSnapshotDigest = artifactSnapshot.digest; }
    if (this.classifyBranchCleanup) {
      row.registryReview = await this.classifyBranchCleanup(row.node, [...row.targets, ...(artifactSnapshot?.targets || [])], row.consumerRoot);
      if (row.registryReview.kind !== "ordinary") row.humanReviewRequired = true;
    }
    await this.bindOrdinaryControl(row, [...row.targets, ...(artifactSnapshot?.targets || [])]);
    row.confirmationPaths = [...row.targets.map(target => target.absolutePath), ...(row.includeIsolatedArtifacts
      ? destinations.map(destination => original.node.kind === "local" ? path.join(original.node.root, destination)
        : path.posix.join(original.node.root, destination)) : [])];
    row.digest = hash({ node: row.node, rootIdentity: row.rootIdentity, sourceIsolationTokens: row.sourceIsolationTokens,
      targets: row.targets, destinations, confirmationPaths: row.confirmationPaths, safety: row.safety,
      artifactSnapshotDigest: row.artifactSnapshotDigest, controlRootIdentity: row.controlRootIdentity,
      controlSpec: row.controlSpec, localControlSpec: row.localControlSpec, branchRelated: row.branchRelated,
      registryReview: row.registryReview, humanReviewRequired: row.humanReviewRequired, tmuxSessionPrefix: row.tmuxSessionPrefix,
      recoverySshBinding: row.recoverySshBinding, nodeIdentity: row.nodeIdentity });
    this.previews.set(row.token, copy(row));
    return { ...copy(row), eligible: true };
  }
  async executeIsolationParents(row, params, onAccepted) {
    if (row.parentRetiredAfterFailure) fail("OPERATION_OUTCOME_UNKNOWN", "原清理已结束，剩余目录须重新预览并确认。");
    await this.assertRegistryReview(row);
    await guardLocalConsumerLedger(row.node, (row.targets || []).map(target => target.absolutePath), row.consumerRoot);
    if ((row.targets.length || row.includeIsolatedArtifacts)
        && (row.node.kind === "local" ? !row.localControlSpec : !row.controlSpec)) fail("CONTROL_ROOT_UNVERIFIED");
    try { await this.assertHumanReviewGroup(row); }
    catch (error) {
      if (error?.apiData && typeof error.apiData === "object") error.apiData.notStarted = true;
      throw error;
    }
    if (params.index !== 0 || row.confirmations !== 2 || params.digest !== row.digest) fail("CONFIRM_REQUIRED");
    try { if (row.includeIsolatedArtifacts && !row.isolationParentsCompleted) {
      const snapshot = this.previews.get(row.artifactSnapshotToken);
      if (!snapshot || snapshot.digest !== row.artifactSnapshotDigest || !this.hasLiveHumanReview(row)
          || !Array.isArray(row.sourceIsolationTokens) || !row.sourceIsolationTokens.length) fail("PREVIEW_EXPIRED");
      for (const token of row.sourceIsolationTokens) {
        const source = await this.read(token, row.consumerRoot), done = source.isolatedDelete;
        if (source.action !== "isolate" || !(hash(source.node) === hash(row.node)
              || source.isolatedFinalized === true && hash(source.node) === hash(completedNode(row.node)))
            || hash(source.rootIdentity) !== hash(row.rootIdentity) || done?.executorFailure || done?.phase !== "completed" || !isolatedExitKnown(done, source.node)
            || done.operationId !== source.operationId || done.verifiedBy !== "active_absence") fail("CLEANUP_EXECUTOR_OUTCOME_UNKNOWN");
      }
      const targets = snapshot.targets.filter(target => !target.missing);
      for (let offset = 0; offset < targets.length; offset += FAST_VERIFY_BATCH_LIMIT) {
        const entries = targets.slice(offset, offset + FAST_VERIFY_BATCH_LIMIT).map(target => ({ relativePath: target.relativePath,
          type: target.type, device: target.device, inode: target.inode }));
        const proof = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
          action: "batch-verify", authorizationMode: "confirmed_paths", entries });
        if (hash(proof.rootIdentity) !== hash(row.rootIdentity) || !Array.isArray(proof.targets) || proof.targets.length !== entries.length
            || proof.targets.some((item, index) => item.relativePath !== entries[index].relativePath || item.type !== entries[index].type || item.status !== "gone"))
          fail("PREVIEW_CHANGED", "隔离目标或执行器状态已变化，请重新预览。");
      }
    } } catch (error) {
      if (error?.apiData && typeof error.apiData === "object") error.apiData.notStarted = true;
      throw error;
    }
    if (row.isolationParentsCompleted) {
      if (this.busy.has(row.token)) fail("OPERATION_BUSY");
      if (!row.operationId || !parentExitKnown(row) || !row.parentReceipt || row.parentReceipt.operationId !== row.operationId || row.parentReceipt.action !== "prune-isolation-parents"
          || row.parentReceipt.phase !== "completed") fail("CLEANUP_NOT_VERIFIED");
      await this.resolvePending?.(row.token + ":parents");
      return { ok: true, state: "accepted", token: row.token, operationId: row.operationId, currentPathUnverified: true, receipt: row.parentReceipt };
    }
    if (this.busy.has(row.token) || row.parentOutcome === "executing") fail("OPERATION_BUSY");
    if (row.parentOutcome === "unknown") fail("OPERATION_OUTCOME_UNKNOWN");
    if (!Number.isFinite(row.expiresAt) || Date.now() > row.expiresAt && !this.hasLiveHumanReview(row)) fail("PREVIEW_EXPIRED");
    if (row.node.kind === "remote" && !row.node.sshBinding && !row.recoverySshBinding) {
      if (typeof this.resolveRecoverySshBinding !== "function" || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      row.recoverySshBinding = await this.resolveRecoverySshBinding(row.node);
      await this.verifyRecoverySshBinding(row.node, row.recoverySshBinding);
      row = await this.withLedgerWrite(row.token, async () => {
        const fresh = await this.read(row.token, row.consumerRoot);
        if (this.busy.has(row.token) || fresh.digest !== row.digest || ["executing", "unknown"].includes(fresh.parentOutcome)
            || hash([fresh.confirmations, fresh.targets, fresh.states, fresh.humanReviewGroup, fresh.parentOutcome])
              !== hash([row.confirmations, row.targets, row.states, row.humanReviewGroup, row.parentOutcome])
            || fresh.recoverySshBinding && hash(fresh.recoverySshBinding) !== hash(row.recoverySshBinding)) fail("SSH_BINDING_CHANGED");
        fresh.recoverySshBinding = copy(row.recoverySshBinding); await this.save(fresh, { skipFailureLog: true });
        return fresh;
      });
    }
    if (this.busy.has(row.token)) fail("OPERATION_BUSY");
    this.busy.add(row.token);
    const key = row.token + ":parents"; let reserved = false, sent = false, reviewClaimed = false;
    try {
      if (!row.targets.length) {
        row.parentOutcome = "completed"; row.isolationParentsCompleted = true; row.notStarted = true;
        row.parentReceipt = { operationId: row.operationId, action: "prune-isolation-parents", phase: "completed", emptyDirectoriesRemoved: 0 };
        row.states = []; row.confirmationPaths = []; row.destinations = [];
        delete row.controlSpec; delete row.localControlSpec; delete row.controlRootIdentity;
        delete row.artifactSnapshotToken; delete row.artifactSnapshotDigest;
        await this.save(this.inheritLedgerBaseline(compactIsolationParents(row), row));
        return { ok: true, state: "completed", notStarted: true, rootIdentity: row.rootIdentity, receipt: row.parentReceipt };
      }
      const run = async () => {
        if (row.controlSpec) {
          if (typeof this.prepareControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareControl(row.controlSpec.boundNode || row.node, row.controlSpec, row.rootIdentity, row.controlRootIdentity);
          row.cleanupInstanceId ||= crypto.randomBytes(16).toString("hex");
        }
        if (row.localControlSpec) {
          if (typeof this.prepareLocalControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareLocalControl(row.localControlSpec, row.rootIdentity, row.controlRootIdentity);
        }
        await this.assertRegistryReview(row);
        if (row.humanReviewRequired || row.branchRelated || row.controlSpec || row.localControlSpec) await this.assertHumanReviewGroup(row);
        if (row.recoverySshBinding) await this.verifyRecoverySshBinding(row.node, row.recoverySshBinding);
        if (row.humanReviewGroup) { this.reserveHumanReviewBackend(row); reviewClaimed = true; await this.preflightHumanReviewBackend(row, true); }
        row.parentOutcome = "executing"; await this.save(row);
        let result;
        try {
          try { if (row.humanReviewGroup && !this.hasLiveHumanReview(row)) fail("HUMAN_REVIEW_REQUIRED"); }
          catch (error) { error.cleanupNotStarted = true; if (error.apiData) error.apiData.notStarted = true; throw error; }
          onAccepted?.({ok:true,state:"accepted",operationId:row.operationId,token:row.token});
          sent = true; result = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
            action: row.controlSpec ? "managed-fast-start" : "prune-isolation-parents", operationId: row.operationId,
            parentConfirmations: 2, destinations: row.destinations, entries: row.targets,
            ...(row.controlSpec ? { managedAction: "prune-isolation-parents", controlSpec: row.controlSpec,
              controlRootIdentity: row.controlRootIdentity, cleanupInstanceId: row.cleanupInstanceId, tmuxSessionPrefix: row.tmuxSessionPrefix } : {}),
            ...(row.localControlSpec ? { controlRootIdentity: row.controlRootIdentity, cleanupDigest: row.digest,
              programBinding: row.localControlSpec.observed.programs } : {}) });
          if (row.controlSpec) {
            if (!["requested", "executing", "completed"].includes(result.state) || hash(result.rootIdentity) !== hash(row.rootIdentity)) fail("CLEANUP_NOT_VERIFIED");
            row.parentManagedExecutor = managedExecutorBinding(result.executor);
            await this.save(row);
            return result;
          }
          if (result.state !== "completed" || !result.rootIdentity || hash(result.rootIdentity) !== hash(row.rootIdentity)
              || result.receipt?.operationId !== row.operationId || result.receipt?.action !== "prune-isolation-parents"
              || result.receipt?.phase !== "completed") fail("CLEANUP_NOT_VERIFIED");
        }
        catch (error) {
          if (row.humanReviewGroup) {
            if (batchSafetyFailure(error) || error.localExecutorExited === true && error.mutationStarted !== false)
              this.stopHumanReviewBackend(row);
            else if (error.cleanupNotStarted === true || error.mutationStarted === false && error.localExecutorExited === true)
              this.releaseHumanReviewBackend(row);
          }
          row.parentOutcome = "unknown";
          row.parentScheduleError = String(error?.code || error?.message || error);
          if (error.cleanupNotStarted === true || row.node.kind === "local" && error.localExecutorExited === true
              || row.node.kind === "remote" && error.remoteExecutorExited === true)
            row.parentExecutorFailed = { code: String(error.code || "CLEANUP_FAILED"), message: String(error.message || error),
              ...(error.cleanupNotStarted === true ? { notStarted: true } : {}),
              ...(error.localExecutorExited === true && Number.isInteger(error.exitCode) ? { endProof: "local_managed_exit" } : {}),
              ...(error.remoteExecutorExited === true && Number.isInteger(error.exitCode) ? { endProof: "structured_response" } : {}),
              ...(error.mutationStarted === false ? { mutationStarted: false } : {}),
              ...(Number.isInteger(error.exitCode) ? { exitCode: error.exitCode } : {}),
              ...(typeof error.executorOutput === "string" ? { executorOutput: error.executorOutput } : {}) };
          await this.save(row); throw error;
        }
        row.parentOutcome = "completed"; row.isolationParentsCompleted = true; row.parentReceipt = { ...result.receipt,
          ...(row.localControlSpec ? { exitCode: 0 } : {}) };
        delete row.parentScheduleError;
        // Keep completion identity, not an extra archived file/path inventory.
        row.targets = []; row.states = []; row.confirmationPaths = []; row.destinations = [];
        delete row.controlSpec; delete row.localControlSpec; delete row.controlRootIdentity;
        delete row.artifactSnapshotToken; delete row.artifactSnapshotDigest;
        await this.save(this.inheritLedgerBaseline(compactIsolationParents(row), row));
        if (row.humanReviewGroup) this.noteHumanReviewBackendStarted(row);
        return { ...result, receipt: row.parentReceipt };
      };
      if (!this.reservePending) return await this.lease(row.node, row.targets, run);
      await this.reservePending(key, row.node, row.targets); reserved = true;
      const result = await run();
      if (row.controlSpec) return result;
      await this.resolvePending(key); reserved = false;
      return result;
    } catch (error) {
      if (row.humanReviewGroup && !sent && error?.code !== "CLEANUP_BATCH_IN_FLIGHT") this.stopHumanReviewBackend(row);
      if (reviewClaimed && !sent) this.releaseHumanReviewBackend(row);
      if (reserved && (!sent || error.cleanupNotStarted === true || row.node.kind === "local" && error.localExecutorExited === true)) await this.resolvePending(key);
      throw error;
    } finally { this.busy.delete(row.token); }
  }
  async assertRegistryReview(row) {
    if (!this.classifyBranchCleanup) return;
    let targets = registryTargets(row);
    if (row.isolationParentCleanup && row.includeIsolatedArtifacts) {
      const snapshot = this.previews.get(row.artifactSnapshotToken);
      if (!snapshot || snapshot.digest !== row.artifactSnapshotDigest || Date.now() > snapshot.expiresAt && !this.hasLiveHumanReview(row))
        fail("PREVIEW_EXPIRED", "隔离产物审核快照不可用，请重新预览。");
      targets = [...targets, ...snapshot.targets];
    }
    const current = await this.classifyBranchCleanup(row.node, targets, row.consumerRoot,
      { branchRootReadOnly: row.branchRootReadOnly, branchWorktreeBinding: row.branchWorktreeBinding });
    const ordinaryUnknownDelete = current.kind === "unknown" && isFastDeleteRow(row)
      && !row.branchRootReadOnly && !row.branchWorktreeBinding;
    if (current.kind === "unknown" && !ordinaryUnknownDelete && (current.related === true || row.action !== "delete"))
      fail("BRANCH_REGISTRATION_UNVERIFIED", current.reason || "相关目标的保护范围无法核实，请重新预览。");
    if (row.branchRootReadOnly && current.exactRoots?.length !== 1
      || row.branchWorktreeBinding && current.worktreeRoots?.length !== 1)
      fail("BRANCH_REGISTRATION_UNVERIFIED", "整体分支或 worktree 登记已变化，请重新预览。");
    if (row.branchRootReadOnly && row.node.kind === "local" && (current.protectedAncestors?.length || current.presentOtherRoots?.length || current.protectedCommonDirs?.length))
      fail("PROTECTED_PATH", "整体分支目标包含其他已登记项目。");
    if (current.protectedMachineState?.length)
      fail("PROTECTED_PATH", "目标与受管状态目录重叠，请先处理配置或迁移后重新预览：" + current.protectedMachineState.join("、"));
    if (ordinaryUnknownDelete) {
      if (!row.humanReviewRequired && !this.hasLiveHumanReview(row)) fail("HUMAN_REVIEW_REQUIRED", "分支关联未知，请重新预览并完成原生审核。");
      if (row.registryReview?.kind !== "unknown" && !this.hasLiveHumanReview(row))
        fail("PREVIEW_CHANGED", "分支关联现已未知，请重新预览并在原生审核中核对。");
      const control = row.node.kind === "local" ? row.localControlSpec : row.controlSpec;
      if (!control) fail("CONTROL_ROOT_UNVERIFIED", "无法独立核实控制根和保护路径，请重新预览。");
      if (row.node.kind === "remote" && (current.related === true || row.registryReview?.related === true) && row.registryReview?.kind !== "branch")
        fail("PROTECTION_UNVERIFIED", "相关节点的机器保护路径缺少独立绑定，请重新预览。");
      if (row.registryReview?.kind === "branch" && row.node.kind === "remote") {
        const paths = row.registryReview.requiredProtectedPaths, roots = row.registryReview.allowedStateRoots;
        if (!Array.isArray(paths) || !Array.isArray(roots) || roots.length !== 1 || !Array.isArray(control.protectedPaths)
            || paths.some(value => !control.protectedPaths.includes(value)) || control.stateRoot !== roots[0])
          fail("PROTECTION_UNVERIFIED", "原已冻结的机器保护路径未完整绑定。");
      }
      // The control facts are rechecked below by confirm; an unavailable
      // association projection cannot grant any branch-root exception.
      return;
    }
    if (!row.registryReview) {
      if (current.kind !== "ordinary") fail(row.action === "delete" ? "HUMAN_REVIEW_REQUIRED" : "CLEANUP_INPUT_CHANGED",
        row.action === "delete" ? "当前目标需要原生两页审核，请重新预览。" : "当前目标的分支归属未绑定，请重新预览。");
      return;
    }
    if (row.action === "delete") {
      if ((current.kind === "unknown" || current.kind === "branch" && row.registryReview.kind !== "branch") && !row.humanReviewRequired)
        fail("HUMAN_REVIEW_REQUIRED", "当前目标需要原生两页审核，请重新预览。");
      const protectedFields = ["requiredProtectedPaths", "allowedStateRoots"];
      if (row.branchRootReadOnly) protectedFields.push("exactRoots");
      if (row.branchWorktreeBinding) protectedFields.push("worktreeRoots");
      if (protectedFields.some(key => hash(current[key] || []) !== hash(row.registryReview[key] || [])))
        fail("CLEANUP_TARGET_CHANGED", "目标绑定或受保护路径已变化，请重新预览。");
    } else if (hash(current) !== hash(row.registryReview)) fail("CLEANUP_TARGET_CHANGED", "分支登记或目标归属已变化，请重新预览。");
  }
  localIsolationBinding(row) {
    const review = row.registryReview;
    if (row.action === "delete" || !(review?.kind === "branch" || review?.related || row.branchRootReadOnly
        || row.branchWorktreeBinding || row.branchRelated)) return;
    const workspace = this.getWorkspaceRoot?.();
    const same = value => workspace && path.isAbsolute(workspace) && typeof value === "string"
      && path.isAbsolute(value) && path.relative(workspace, value) === "";
    if (row.action !== "isolate" || row.node.kind !== "local" || row.observationMode !== "filesystem"
        || row.branchRelated || row.branchRootReadOnly || row.branchWorktreeBinding || row.stagedJournal
        || review?.kind !== "branch" || review.roots?.length !== 1 || !same(review.roots[0])
        || review.protectedAncestors?.length || review.protectedCommonDirs?.length || review.presentOtherRoots?.length
        || !same(row.consumerRoot) || !same(row.node.root) || !same(row.rootIdentity?.path)
        || !same(row.localControlSpec?.focus) || !row.localControlSpec.observed || row.safety?.backgroundIsolatedDelete !== 0
        || !row.targets.every(t => /^(?:work_dirs?|tmp\/result)\/[^/]/.test(t.relativePath)
          && !t.relativePath.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\"))
          && /^job-[a-f0-9]{48}$/.test(t.archiveBatch) && t.destination === "clean_dir/" + t.archiveBatch + "/" + t.relativePath
          && path.relative(row.node.root, t.absolutePath) === t.relativePath.split("/").join(path.sep)))
      fail("BRANCH_CLEANUP_CONTROL_ROOT_REQUIRED", "仅支持在当前已绑定控制根的分支工作区审核隔离本机任务输出，未处理目标。");
    return JSON.stringify([row.digest, row.operationId, row.node, row.rootIdentity, row.localControlSpec, review, row.targets]);
  }
  async confirm(params, humanReview = false, recheck = false, preparedControl = undefined, nativeReviewId) {
    const row = await this.read(params.token, params.consumerRoot, typeof params.digest === "string" ? params.digest : undefined);
    if (row.reviewInvalidated) fail("PREVIEW_CHANGED", "原审核已失效，请重新预览并确认。");
    try {
    await this.assertRegistryReview(row);
    if ((row.action === "delete" || row.humanReviewRequired || row.branchRootReadOnly || row.branchWorktreeBinding) && humanReview !== true)
      fail("HUMAN_REVIEW_REQUIRED", "请在 SimpleSFTP 打开路径审核，完成两次确认。");
    if (row.finalized === true || row.isolatedFinalized === true) fail("CLEANUP_ALREADY_FINALIZED", "请求已结束；当前路径须重新主动查询。");
    if (Date.now() > row.expiresAt && !this.hasLiveHumanReview(row)) fail("PREVIEW_EXPIRED");
    const exact = row.isolationParentCleanup ? row.confirmationPaths : row.targets.filter(t => !t.missing).map(t => t.absolutePath);
    if (params.confirm !== true || params.digest !== row.digest || hash(params.exactTargets) !== hash(exact)) fail("CONFIRM_REQUIRED");
    if (recheck ? !humanReview || row.action !== "delete" || row.confirmations !== 2 || params.phase !== 2
      : params.phase !== row.confirmations + 1 || params.phase > (row.action === "delete" ? 2 : 1)) fail("CONFIRM_REQUIRED");
    const isolation = this.localIsolationBinding(row);
    if (isolation) {
      // Status can persist observations before confirmation. Bind only to the
      // live preview's paths, identities and control, never to ledger absence.
      if (this.localIsolationReviews.get(row.token)?.binding !== isolation)
        fail("PREVIEW_CHANGED", "请在当前工作区重新预览本机隔离路径。");
      const paths = row.targets.filter(t => !t.missing).map(t => ({ source: t.absolutePath, destination: path.join(row.node.root, t.destination) }));
      if (!paths.length || await this.reviewLocalIsolation?.(paths) !== true)
        fail("HUMAN_REVIEW_REQUIRED", "本机分支输出隔离未获本人确认。");
      if (Date.now() > row.expiresAt) fail("PREVIEW_EXPIRED");
      this.localIsolationBinding(row);
    }
    let currentPeerEvidence;
    if ((row.controlSpec || row.branchRelated || row.humanReviewRequired || humanReview && isFastDeleteRow(row)) && row.action === "delete" || row.branchRootReadOnly || row.branchWorktreeBinding) {
      if (row.humanReviewRequired && !isFastDeleteRow(row)) fail("HUMAN_REVIEW_REQUIRED", "请用确认路径模式重新预览。");
      if (row.localControlSpec) {
        if (typeof this.inspectLocalControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
        const observed = await this.inspectLocalControl(row.localControlSpec.targets, row.localControlSpec.observed.anchor, row.localControlSpec.focus);
        if (hash(observed) !== hash(row.localControlSpec.observed)) fail("CONTROL_ROOT_CHANGED");
      }
      if (row.controlSpec) {
        if (typeof this.inspectControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
        const spec = row.controlSpec;
        const control = await this.inspectControl({ node: spec.boundNode || row.node, targets: spec.targets, focusTarget: spec.focusTarget,
          stateRoot: spec.stateRoot, protectedPaths: spec.protectedPaths, protectedTargets: spec.protectedTargets, expectedAnchor: spec.observed.anchor });
        if (!sameReviewedControl(control, spec.observed, preparedControl)) fail("CONTROL_ROOT_CHANGED", "控制根或保护路径已变化，请重新预览。");
        if (row.branchRootReadOnly) {
          if (!this.inspectBranchPeers) fail("NODE_IDENTITY_CHANGED", "相关节点或保护路径已变化，请重新预览。");
          currentPeerEvidence = await this.inspectBranchPeers(row, control);
          if (protectedPeerHash(currentPeerEvidence) !== protectedPeerHash(spec.peers))
            fail("NODE_IDENTITY_CHANGED", "相关节点或保护路径已变化，请重新预览。");
          assertReviewedAliases(spec.peers, currentPeerEvidence);
        }
      }
      if (row.isolationParentCleanup) {
        const parents = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
          action: "inspect-isolation-parents", destinations: row.destinations, forReplacement: row.includeIsolatedArtifacts === true,
          ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}) });
        if (row.nodeIdentity && hash(cleanupNodeIdentity(parents.nodeIdentity, parents.rootIdentity)) !== hash(row.nodeIdentity)) fail("NODE_IDENTITY_CHANGED");
        if (hash(parents.rootIdentity) !== hash(row.rootIdentity) || parents.eligible !== true || hash(parents.targets) !== hash(row.targets))
          fail("CLEANUP_TARGET_CHANGED", "隔离目录已变化，请重新预览。");
        if (row.includeIsolatedArtifacts) {
          const snapshot = await this.read(row.artifactSnapshotToken, row.consumerRoot, row.artifactSnapshotDigest);
          if (snapshot.digest !== row.artifactSnapshotDigest || Date.now() > snapshot.expiresAt && !this.hasLiveHumanReview(row)) fail("PREVIEW_EXPIRED");
          for (let offset = 0; offset < snapshot.targets.length; offset += 1000) {
            const prior = snapshot.targets.slice(offset, offset + 1000);
            const observed = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
              action: "batch-inspect", authorizationMode: "confirmed_paths", operationId: row.operationId,
              ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}),
              targets: prior.map(target => ({ relativePath: target.relativePath, type: target.type })) });
            if (hash(observed.rootIdentity) !== hash(row.rootIdentity) || !Array.isArray(observed.targets)
                || observed.targets.length !== prior.length || observed.targets.some((item, i) => item.missing !== prior[i].missing
                  || item.type !== prior[i].type || item.absolutePath !== prior[i].absolutePath
                  || !item.missing && item.fingerprint !== prior[i].fingerprint))
              fail("CLEANUP_TARGET_CHANGED", "隔离产物已变化，请重新预览。");
          }
        }
      } else {
      const targets = row.targets.map(target => ({ relativePath: target.relativePath, type: target.type }));
      const observed = await this.checkedForRow(row, { node: row.node, root: row.node.root, action: "batch-inspect",
        authorizationMode: "confirmed_paths", operationId: row.operationId, targets,
        ...(row.controlRootIdentity ? { rootIdentity: row.rootIdentity, controlRootIdentity: row.controlRootIdentity } : {}),
        ...(row.branchRootReadOnly ? { branchRootReadOnly: true } : {}),
        ...(row.branchWorktreeBinding ? { branchWorktreeReadOnly: true, branchWorktreeBinding: row.branchWorktreeBinding } : {}) });
      if (row.nodeIdentity && hash(cleanupNodeIdentity(observed.nodeIdentity, observed.rootIdentity)) !== hash(row.nodeIdentity)) fail("NODE_IDENTITY_CHANGED");
      const gitFields = ["branchGitPresent", "branchGitDirty", "branchGitStatus", "branchGitDir", "branchGitCommonDir"];
      if (hash(observed.rootIdentity) !== hash(row.rootIdentity) || !Array.isArray(observed.targets)
        || observed.targets.length !== row.targets.length || observed.targets.some((item, index) => {
          const prior = row.targets[index];
          return item.missing !== prior.missing || item.type !== prior.type || item.absolutePath !== prior.absolutePath
            || (!item.missing && (item.fingerprint !== prior.fingerprint || row.branchWorktreeBinding && hash(item.branchWorktreeIdentity) !== hash(prior.branchWorktreeIdentity) || row.branchRootReadOnly
              && (item.branchGitError || gitFields.some(name => item[name] !== prior[name]))));
        })) fail("CLEANUP_TARGET_CHANGED", "确认路径或内容已变化，请重新预览。");
      }
    }
    // The inspection above can outlive a project configuration change.
    await this.assertRegistryReview(row);
    if (!recheck) {
      if (nativeReviewId) {
        if (params.phase === 2 && row.pendingReviewId !== nativeReviewId) fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
        row.pendingReviewId = nativeReviewId;
      }
      row.confirmations = params.phase;
      await this.save(row);
      if (isolation) this.localIsolationReviews.set(row.token, { binding: isolation, approved: true });
    }
    return { ok: true, token: row.token, digest: row.digest, confirmations: row.confirmations,
      ...(currentPeerEvidence?.aliases ? { aliases: copy(currentPeerEvidence.aliases) } : {}) };
    } catch (error) {
      if (row.confirmations > 0 && ["CLEANUP_TARGET_CHANGED", "CONTROL_ROOT_CHANGED", "NODE_IDENTITY_CHANGED", "ROOT_IDENTITY_CHANGED",
        "ENTRY_IDENTITY_CHANGED", "TYPE_CHANGED", "MISSING_TARGET"].includes(error?.code)) {
        row.reviewInvalidated = true;
        await this.save(row);
      }
      throw error;
    }
  }
  async finishHumanReview(requests, reviewId, isCurrent) {
    if (!Array.isArray(requests) || !requests.length) fail("INVALID_REQUEST");
    if (!/^[a-f0-9]{32}$/.test(String(reviewId)) || typeof isCurrent !== "function") fail("INVALID_REQUEST");
    const group = requests.map(item => ({ token: item.token, digest: item.digest, consumerRoot: requireConsumerRoot(item.consumerRoot) }));
    if (new Set(group.map(item => item.token)).size !== group.length) fail("INVALID_REQUEST");
    const backendRows = new Map();
    for (const item of group) {
      const row = await this.read(item.token, item.consumerRoot, item.digest);
      if (row.digest !== item.digest || row.confirmations !== 2 || row.reviewInvalidated || !isFastDeleteRow(row)) fail("CONFIRM_REQUIRED");
      backendRows.set(item.token, row);
    }
    const { backendKeys, backendIdentities, unverifiedTokens } = this.groupHumanReviewBackends(backendRows);
    for (const item of group) await this.withLedgerWrite(item.token, async () => {
      const row = await this.read(item.token, item.consumerRoot, item.digest);
      if (row.digest !== item.digest || row.confirmations !== 2 || row.reviewInvalidated) fail("CONFIRM_REQUIRED");
      if (row.pendingReviewId && row.pendingReviewId !== reviewId) fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
      delete row.pendingReviewId;
      row.humanReviewGroup = { id: reviewId, members: copy(group) };
      await this.save(row, { skipFailureLog: true });
    });
    if (!isCurrent()) fail("HUMAN_REVIEW_CANCELLED");
    this.humanReviews.set(reviewId, { members: copy(group), isCurrent, backendKeys, backendIdentities, unverifiedTokens, preflightedBackends: new Set(), stoppedBackends: new Set(), runningBackends: new Map() });
    return { ok: true, reviewId, reviewed: group.length, backendGroups: [...new Set(backendKeys.values())].map(key =>
      group.filter(item => backendKeys.get(item.token) === key).map(item => item.token)) };
  }
  async branchAliasStatus(params) {
    const row = await this.read(params.token, params.consumerRoot, params.digest);
    if (!row.branchRootReadOnly || !row.controlSpec || row.digest !== params.digest || row.confirmations !== 2)
      fail("CONFIRM_REQUIRED");
    await this.assertRegistryReview(row);
    await this.assertHumanReviewGroup(row);
    const spec = row.controlSpec;
    const observed = await this.inspectControl({ node: row.node, targets: spec.targets, focusTarget: spec.focusTarget,
      stateRoot: spec.stateRoot, protectedPaths: spec.protectedPaths, protectedTargets: spec.protectedTargets, expectedAnchor: spec.observed.anchor });
    if (hash(observed) !== hash(spec.observed)) fail("CONTROL_ROOT_CHANGED");
    const peers = await this.inspectBranchPeers(row, observed);
    if (protectedPeerHash(peers) !== protectedPeerHash(spec.peers)) fail("NODE_IDENTITY_CHANGED");
    await this.assertRegistryReview(row);
    await this.assertHumanReviewGroup(row);
    return { ok: true, token: row.token, digest: row.digest, aliases: copy(peers.aliases || []) };
  }
  async discardUnfinishedReview(requests, reviewId) {
    this.invalidateHumanReview(reviewId);
    for (const item of requests) await this.withLedgerWrite(item.token, async () => {
      const row = await this.read(item.token, item.consumerRoot, item.digest);
      if (row.pendingReviewId !== reviewId && row.humanReviewGroup?.id !== reviewId || row.finalized || row.batchExecuting) return;
      if (row.humanReviewGroup && row.humanReviewGroup.id !== reviewId) return;
      delete row.pendingReviewId;
      delete row.humanReviewGroup;
      row.confirmations = 0;
      await this.save(row);
    });
  }
  invalidateHumanReview(reviewId) { this.humanReviews.delete(reviewId); }
  invalidateStaleHumanReviews() {
    for (const [id, review] of this.humanReviews) {
      try { if (!review.isCurrent()) this.invalidateHumanReview(id); }
      catch { this.invalidateHumanReview(id); }
    }
  }
  async cancelHumanReview(params) {
    if (!/^[a-f0-9]{32}$/.test(String(params.reviewId || ""))) fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
    const row = await this.read(params.token, requireConsumerRoot(params.consumerRoot), params.digest);
    if (row.finalized === true && row.targetChanged === true && row.reviewId === params.reviewId && row.digest === params.digest) {
      const live = this.humanReviews.get(row.reviewId);
      if (live) this.invalidateHumanReview(row.reviewId);
      return { ok: true, token: row.token, reviewId: row.reviewId, state: live ? "invalidated" : "already_invalidated" };
    }
    const group = row.humanReviewGroup;
    if (row.digest !== params.digest || group?.id !== params.reviewId || !Array.isArray(group.members)
        || !group.members.some(member => member.token === row.token && member.digest === row.digest && member.consumerRoot === row.consumerRoot))
      fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED", "原审核身份不匹配，服务端撤销未确认。");
    const review = this.humanReviews.get(group.id);
    if (review && hash(review.members) !== hash(group.members)) fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
    if (review) this.invalidateHumanReview(group.id);
    return { ok: true, token: row.token, reviewId: group.id, state: review ? "invalidated" : "already_invalidated" };
  }
  hasLiveHumanReview(row) {
    const group = row?.humanReviewGroup?.members, review = this.humanReviews.get(row?.humanReviewGroup?.id);
    if (!Array.isArray(group) || !review) return false;
    try { return Boolean(review.isCurrent() && hash(review.members) === hash(group)
      && row.confirmations === 2 && !row.reviewInvalidated && group.some(item => item.token === row.token
        && item.digest === row.digest && item.consumerRoot === row.consumerRoot)); }
    catch { return false; }
  }
  async assertHumanReviewGroup(row) {
    const group = row.humanReviewGroup?.members, reviewId = row.humanReviewGroup?.id;
    const review = this.humanReviews.get(reviewId);
    if (!Array.isArray(group) || !group.length || !review || !this.hasLiveHumanReview(row)) fail("HUMAN_REVIEW_REQUIRED");
    // A review grants only the exact members shown by the host. Admission
    // separately rechecks the members on the same backend before its first send.
  }
  async preflightHumanReviewBackend(row, claimed = false) {
    await this.assertHumanReviewGroup(row);
    const review = this.humanReviews.get(row.humanReviewGroup.id);
    const key = review.backendKeys.get(row.token);
    if (!key) fail("NODE_IDENTITY_CHANGED");
    if (review.stoppedBackends?.has(key)) fail("CLEANUP_BATCH_STOPPED", "该节点的审核批次已停止，请重新预览。");
    // Admission owns the backend throughout its asynchronous first recheck.
    if (review.runningBackends?.has(key) && (!claimed || review.runningBackends.get(key) !== row.token))
      fail("CLEANUP_BATCH_IN_FLIGHT", "该节点的前一清理尚未确认结束，请先查询状态。");
    try {
      if (review.unverifiedTokens?.has(row.token)) fail("NODE_IDENTITY_UNVERIFIED", "不同 SSH 路由的节点关系未核实，请重新预览。");
      if (hash(this.humanReviewBackendIdentities(row)) !== review.backendIdentities.get(row.token)) fail("NODE_IDENTITY_CHANGED");
      if (review.preflightedBackends.has(key)) return;
      for (const member of review.members) {
        if (review.backendKeys.get(member.token) !== key) continue;
        const peer = await this.read(member.token, member.consumerRoot, member.digest);
        if (hash(this.humanReviewBackendIdentities(peer)) !== review.backendIdentities.get(member.token)) fail("NODE_IDENTITY_CHANGED");
        await this.confirm({ token: peer.token, digest: peer.digest, consumerRoot: peer.consumerRoot, phase: 2, confirm: true,
          exactTargets: peer.isolationParentCleanup ? peer.confirmationPaths : peer.targets.filter(target => !target.missing).map(target => target.absolutePath) }, true, true,
          row.controlSpec ? row.controlRootIdentity : undefined);
      }
      await this.assertHumanReviewGroup(row);
    } catch (error) {
      // Once any reviewed member fails the first backend preflight, restoring
      // its prior bytes cannot revive the already invalidated human review.
      this.stopHumanReviewBackend(row);
      throw error;
    }
  }
  humanReviewBackendIdentities(value) {
    if (value.node.kind === "local") return ["local"];
    const identities = [];
    if (value.nodeIdentity && value.controlSpec?.observed?.bootId
        && (value.nodeIdentity.bootId !== value.controlSpec.observed.bootId || value.nodeIdentity.user !== value.controlSpec.observed.user))
      fail("NODE_IDENTITY_CHANGED");
    if (value.nodeIdentity?.bootId && value.nodeIdentity?.user) {
      identities.push(JSON.stringify(["boot", value.nodeIdentity.bootId, value.nodeIdentity.user]));
      identities.push(JSON.stringify(["kernel", value.nodeIdentity.bootId]));
    }
    if (value.controlSpec?.observed?.bootId && value.controlSpec.observed.user) {
      identities.push(JSON.stringify(["boot", value.controlSpec.observed.bootId, value.controlSpec.observed.user]));
      identities.push(JSON.stringify(["kernel", value.controlSpec.observed.bootId]));
    }
    const binding = value.node.sshBinding || value.recoverySshBinding;
    if (!binding?.hostname || !binding.user || !Number.isInteger(Number(binding.port)) || Number(binding.port) < 1 || Number(binding.port) > 65535)
      fail("NODE_IDENTITY_UNVERIFIED", "清理节点的 SSH 身份未核实，请重新预览。");
    identities.push(JSON.stringify(["ssh", String(binding.hostname).toLowerCase(), binding.user, Number(binding.port)]));
    return identities.sort();
  }
  groupHumanReviewBackends(rows) {
    const groups = [], backendKeys = new Map(), backendIdentities = new Map();
    const remote = [...rows.values()].filter(row => row.node.kind === "remote");
    const routes = new Set(remote.map(row => {
      const binding = row.node.sshBinding || row.recoverySshBinding;
      return binding?.hostname && binding.user && Number.isInteger(Number(binding.port))
        ? JSON.stringify([String(binding.hostname).toLowerCase(), binding.user, Number(binding.port)]) : "unknown:" + row.token;
    }));
    const unverifiedTokens = new Set(routes.size > 1 && remote.some(row => !(row.nodeIdentity?.bootId && row.nodeIdentity?.user)
      && !(row.controlSpec?.observed?.bootId && row.controlSpec?.observed?.user))
      ? [...rows].filter(([, row]) => row.node.kind === "remote").map(([token]) => token) : []);
    for (const [token, row] of rows) {
      const identities = this.humanReviewBackendIdentities(row);
      backendIdentities.set(token, hash(identities));
      const matches = groups.filter(group => identities.some(identity => group.identities.has(identity)));
      const group = matches.shift() || { identities: new Set(), tokens: [] };
      if (!groups.includes(group)) groups.push(group);
      for (const other of matches) {
        for (const identity of other.identities) group.identities.add(identity);
        group.tokens.push(...other.tokens);
        groups.splice(groups.indexOf(other), 1);
      }
      for (const identity of identities) group.identities.add(identity);
      group.tokens.push(token);
    }
    for (const group of groups) for (const token of group.tokens) backendKeys.set(token, group.tokens[0]);
    return { backendKeys, backendIdentities, unverifiedTokens };
  }
  noteHumanReviewBackendStarted(row) {
    const review = this.humanReviews.get(row.humanReviewGroup?.id);
    const key = review?.backendKeys.get(row.token);
    if (key) {
      review.preflightedBackends.add(key);
      if (review.runningBackends.get(key) === row.token) review.runningBackends.delete(key);
    }
  }
  reserveHumanReviewBackend(row) {
    const review = this.humanReviews.get(row.humanReviewGroup?.id), key = review?.backendKeys.get(row.token);
    if (!review || !key || review.stoppedBackends.has(key)) fail("CLEANUP_BATCH_STOPPED");
    if (review.runningBackends.has(key)) fail("CLEANUP_BATCH_IN_FLIGHT");
    review.runningBackends.set(key, row.token);
  }
  releaseHumanReviewBackend(row) {
    const review = this.humanReviews.get(row.humanReviewGroup?.id), key = review?.backendKeys.get(row.token);
    if (key && review.runningBackends.get(key) === row.token) review.runningBackends.delete(key);
  }
  stopHumanReviewBackend(row) {
    const review = this.humanReviews.get(row.humanReviewGroup?.id);
    const key = review?.backendKeys.get(row.token);
    if (key) { review.stoppedBackends.add(key); review.runningBackends.delete(key); }
  }
  async execute(params, onAccepted) {
    let row = await this.read(params.token, params.consumerRoot, typeof params.digest === "string" ? params.digest : undefined);
    if (!["local", "remote"].includes(row.node?.kind)) fail("INVALID_REQUEST");
    if (row.reviewInvalidated && !(row.finalized === true && row.targetChanged === true)) {
      try { fail("PREVIEW_CHANGED", "确认后的目标发生变化，请重新预览并完成两次确认。"); }
      catch (error) { if (row.isolationParentCleanup && error.apiData) error.apiData.notStarted = true; throw error; }
    }
    if (row.retiredAfterFailure) fail("DELETE_RECEIPT_UNCERTAIN", "原执行器已失败，请重新预览剩余目标并确认。");
    if (isFastDeleteRow(row) && row.finalized === true) {
      if (params.digest !== row.digest || !row.operationId || row.batchExecuting !== false || !fastExitKnown(row)
          || !(row.batchReceipt?.operationId === row.operationId && row.batchReceipt.action === "delete-fast" && row.batchReceipt.phase === "completed"
            || row.completionProof?.operationId === row.operationId && row.completionProof.phase === "inactive" && row.completionProof.verifiedBy === "active_absence"))
        fail("CLEANUP_NOT_VERIFIED");
      return row.batchExecutorFailed
        ? { ok: false, state: "failed", currentPathUnverified: true, executorFailure: row.batchExecutorFailed,
            ...(row.failureLogError ? { failureLogError: true } : {}) }
        : row.targetChanged === true ? { ok: true, state: "unknown", targetChanged: true, currentPathUnverified: true, receipt: row.batchReceipt }
        : row.notStarted === true ? { ok: true, state: "unknown", notStarted: true, currentPathUnverified: true }
        : { ok: true, state: "unknown", alreadyCompleted: true, currentPathUnverified: true, receipt: row.batchReceipt };
    }
    if (row.node.kind === "remote" && !row.node.sshBinding && !row.recoverySshBinding)
      fail(Array.isArray(row.states) && row.states.some(state => ["executing", "unknown"].includes(state))
        ? "ORIGINAL_SSH_BINDING_UNVERIFIED" : "SSH_BINDING_UNVERIFIED", "原 SSH 目标未冻结；请保留未决请求，未发送新操作。");
    if (row.isolationParentsCompleted === true && row.isolationParentCleanup === true) {
      if (params.digest !== row.digest || params.index !== 0 || row.parentReceipt?.operationId !== row.operationId || !parentExitKnown(row)) fail("CONFIRM_REQUIRED");
      return row.parentExecutorFailed ? { ok: false, state: "failed", currentPathUnverified: true, executorFailure: row.parentExecutorFailed }
        : { ok: true, state: "accepted", token: row.token, operationId: row.operationId, currentPathUnverified: true, receipt: row.parentReceipt };
    }
    try { await this.assertRegistryReview(row); }
    catch (error) {
      if (row.humanReviewGroup) this.stopHumanReviewBackend(row);
      if (row.isolationParentCleanup && error?.apiData && typeof error.apiData === "object") error.apiData.notStarted = true;
      throw error;
    }
    await guardLocalConsumerLedger(row.node, (row.targets || []).filter(target => !target.missing).flatMap(target => [target.absolutePath,
      ...(["move", "restore", "isolate"].includes(row.action) && target.destination ? [path.join(row.node.root, target.destination)] : [])]), row.consumerRoot);
    if (row.action === "delete" && (row.targets || []).some(target => !target.missing)
        && (row.node.kind === "local" ? !row.localControlSpec : !row.controlSpec))
      fail("CONTROL_ROOT_UNVERIFIED", "缺少本节点的独立控制根，未发送清理请求。");
    const isolation = this.localIsolationBinding(row);
    const reviewed = this.localIsolationReviews.get(row.token);
    if (isolation && (!reviewed?.approved || reviewed.binding !== isolation || Date.now() > row.expiresAt))
      fail("HUMAN_REVIEW_REQUIRED", "请重新审核当前分支的本机输出隔离。");
    if (row.action === "delete") {
      if (!isFastDeleteRow(row)) fail("HUMAN_REVIEW_REQUIRED", "请用确认路径模式重新预览。");
      try { await this.assertHumanReviewGroup(row); }
      catch (error) {
        if (row.isolationParentCleanup && error?.apiData && typeof error.apiData === "object") error.apiData.notStarted = true;
        throw error;
      }
    }
    if (row.isolationParentCleanup) return this.executeIsolationParents(row, params, onAccepted);
    if (params.digest !== row.digest || row.confirmations !== (row.action === "delete" ? 2 : 1)) fail("CONFIRM_REQUIRED");
    if (row.node.kind === "remote" && isFastDeleteRow(row) && params.recoverySshBinding === undefined
        && !row.node.sshBinding && !row.recoverySshBinding && typeof this.resolveRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
    if (row.node.kind === "remote" && isFastDeleteRow(row) && params.recoverySshBinding === undefined
        && !row.node.sshBinding && !row.recoverySshBinding)
      params = { ...params, recoverySshBinding: await this.resolveRecoverySshBinding(row.node) };
    if (params.recoverySshBinding !== undefined) {
      if (row.node.kind !== "remote" || row.batchExecuting || typeof this.verifyRecoverySshBinding !== "function"
          || row.recoverySshBinding && hash(row.recoverySshBinding) !== hash(params.recoverySshBinding)) fail("SSH_BINDING_CHANGED");
      await this.verifyRecoverySshBinding(row.node, params.recoverySshBinding);
      row = await this.withLedgerWrite(row.token, async () => {
        const fresh = await this.read(row.token, row.consumerRoot);
        if (this.busy.has(row.token) || fresh.digest !== row.digest || fresh.batchExecuting
            || hash([fresh.confirmations, fresh.targets, fresh.states, fresh.humanReviewGroup, fresh.reviewInvalidated, fresh.batchExecutorFailed])
              !== hash([row.confirmations, row.targets, row.states, row.humanReviewGroup, row.reviewInvalidated, row.batchExecutorFailed])
            || fresh.recoverySshBinding && hash(fresh.recoverySshBinding) !== hash(params.recoverySshBinding)) fail("SSH_BINDING_CHANGED");
        fresh.recoverySshBinding = copy(params.recoverySshBinding);
        await this.save(fresh, { skipFailureLog: true });
        return fresh;
      });
    }
    const index = params.index;
    if (!Number.isInteger(index) || !row.targets[index]) fail("INVALID_TARGET");
    if (row.states[index] === "absent") fail("NOT_AN_EXECUTABLE_TARGET");
    if (row.authorizationMode === "confirmed_paths" && row.action === "delete") {
      // One serial delete-fast RPC executes the whole confirmed batch; the
      // engine re-checks every entry identity before touching anything.
      if (this.busy.has(row.token)) fail("OPERATION_BUSY");
      this.busy.add(row.token);
      const pending = row.targets.map((target, i) => ({ target, i })).filter(({ target, i }) => !target.missing && row.states[i] !== "completed");
      const key = row.token + ":batch";
      let sent = false, reserved = false, reviewClaimed = false;
      try {
        const run = async () => {
          if (!pending.length) return { ok: true, state: "unknown", alreadyCompleted: true, currentPathUnverified: true, receipt: row.batchReceipt };
          await this.assertRegistryReview(row);
          if (row.humanReviewRequired) await this.assertHumanReviewGroup(row);
          if (row.batchExecuting) fail("DELETE_RECEIPT_UNCERTAIN");
          if (row.batchExecutorFailed) fail("DELETE_RECEIPT_UNCERTAIN", "原执行器已失败，请重新预览剩余目标并确认。");
          if (pending.some(({ target }) => !hasFastSnapshot(target)))
            fail("PREVIEW_EXPIRED", "确认快照不可用，请重新预览并确认。");
          const entries = pending.map(({ target }) => ({ relativePath: target.relativePath, type: target.type, device: target.device, inode: target.inode, size: target.size, mtime: target.mtime,
            fingerprint: target.fingerprint, ...(target.snapshotMode === "stream-v1"
              ? { snapshotMode: target.snapshotMode, snapshotCount: target.snapshotCount } : { inventory: target.inventory }),
            ...(target.type === "directory" && !target.archived && target.isolationName ? { isolationName: target.isolationName } : {}) }));
          if (row.controlSpec) {
            if (typeof this.prepareControl !== "function") fail("BRANCH_CLEANUP_CONTROL_ROOT_REQUIRED");
            row.controlRootIdentity = await this.prepareControl(row.controlSpec.boundNode || row.node, row.controlSpec, row.rootIdentity, row.controlRootIdentity);
            row.cleanupInstanceId ||= crypto.randomBytes(16).toString("hex");
            await this.save(row);
          }
          if (row.localControlSpec) {
            if (typeof this.prepareLocalControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
            row.controlRootIdentity = await this.prepareLocalControl(row.localControlSpec, row.rootIdentity, row.controlRootIdentity);
            await this.save(row);
          }
          // Preparing a control root may take time. Recheck the current registry
          // and the live host review before publishing an execution intent.
          await this.assertRegistryReview(row);
          if (row.humanReviewRequired || row.branchRootReadOnly || row.branchWorktreeBinding || row.branchRelated || row.controlSpec || row.localControlSpec)
            await this.assertHumanReviewGroup(row);
          let finalPeers;
          if (row.branchRootReadOnly && row.controlSpec) {
            if (!this.inspectBranchPeers) fail("NODE_IDENTITY_CHANGED", "相关节点或保护路径已变化，请重新预览。");
            finalPeers = await this.inspectBranchPeers(row, row.controlSpec.observed);
            if (protectedPeerHash(finalPeers) !== protectedPeerHash(row.controlSpec.peers))
              fail("NODE_IDENTITY_CHANGED", "相关节点或保护路径已变化，请重新预览。");
            assertReviewedAliases(row.controlSpec.peers, finalPeers);
          }
          if (row.recoverySshBinding) await this.verifyRecoverySshBinding(row.node, row.recoverySshBinding);
          if (row.humanReviewGroup) { this.reserveHumanReviewBackend(row); reviewClaimed = true; await this.preflightHumanReviewBackend(row, true); }
          row.batchExecuting = true;
          for (const { i } of pending) row.states[i] = "executing";
          await this.save(row);
          let result;
          try {
            try { if (row.humanReviewGroup && !this.hasLiveHumanReview(row)) fail("HUMAN_REVIEW_REQUIRED"); }
            catch (error) { error.cleanupNotStarted = true; if (error.apiData) error.apiData.notStarted = true; throw error; }
            onAccepted?.({ok:true,state:"accepted",operationId:row.operationId,token:row.token,
              ...(finalPeers?.aliases ? { aliases: copy(finalPeers.aliases) } : {})});
            sent = true;
            result = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
              action: row.controlSpec ? "managed-fast-start" : "delete-fast",
              authorizationMode: "confirmed_paths", operationId: row.operationId, entries,
              ...(row.controlSpec ? { controlSpec: row.controlSpec, controlRootIdentity: row.controlRootIdentity,
                cleanupInstanceId: row.cleanupInstanceId, tmuxSessionPrefix: row.tmuxSessionPrefix } : {}),
              ...(row.localControlSpec ? { controlRootIdentity: row.controlRootIdentity } : {}),
              ...(row.localControlSpec ? { cleanupDigest: row.digest, programBinding: row.localControlSpec.observed.programs } : {}),
              ...(row.branchWorktreeBinding ? { branchWorktreeDelete: true, branchWorktreeBinding: row.branchWorktreeBinding,
                branchWorktreeIdentity: row.targets[0].branchWorktreeIdentity } : {}),
              ...(row.branchRootReadOnly ? { branchRootDelete: true, branchGitIdentity: Object.fromEntries(["branchGitPresent", "branchGitDirty", "branchGitStatus", "branchGitDir", "branchGitCommonDir"].map(name => [name, row.targets[0][name]])) } : {}) });
            if (row.controlSpec) {
              if (!["requested", "executing", "completed"].includes(result.state) || hash(result.rootIdentity) !== hash(row.rootIdentity))
                fail("CLEANUP_RECEIPT_UNVERIFIED");
              row.managedExecutor = managedExecutorBinding(result.executor);
              await this.save(row);
              return result;
            }
            if (!result.rootIdentity || hash(result.rootIdentity) !== hash(row.rootIdentity) || result.receipt?.operationId !== row.operationId
                || result.receipt?.action !== "delete-fast" || result.receipt?.phase !== "completed")
              fail("CLEANUP_RECEIPT_UNVERIFIED", "清理执行回执身份或终态未核实，请查询实际状态。");
          } catch (error) {
            if (row.humanReviewGroup) {
              if (batchSafetyFailure(error) || error.localExecutorExited === true && error.mutationStarted !== false)
                this.stopHumanReviewBackend(row);
              else if (error.cleanupNotStarted === true || error.mutationStarted === false && error.localExecutorExited === true)
                this.releaseHumanReviewBackend(row);
            }
            // Only the engine's explicit zero-mutation fact proves no target
            // was changed. An error code alone proves nothing: TYPE_CHANGED or
            // ENTRY_IDENTITY_CHANGED can also raise mid-walk or during the
            // file-group recheck AFTER earlier unlinks (partial mutation), and
            // a lost/uncertain receipt must be resolved by active verify, not
            // by a blind second mutation RPC.
            if (error.cleanupNotStarted === true || error.mutationStarted === false && error.localExecutorExited === true) {
              row.batchExecuting = false;
              for (const { i } of pending) row.states[i] = "pending";
              row.batchExecutorFailed = { code: String(error.code || "CLEANUP_FAILED"), message: String(error.message || error),
                ...(error.cleanupNotStarted === true ? { notStarted: true } : {}),
                ...(error.mutationStarted === false ? { mutationStarted: false } : {}),
                ...(Number.isInteger(error.exitCode) ? { exitCode: error.exitCode } : {}),
                ...(error.localExecutorExited === true && Number.isInteger(error.exitCode) ? { endProof: "local_managed_exit" } : {}),
                ...(error.remoteExecutorExited === true ? { endProof: "structured_response" } : {}),
                ...(typeof error.executorOutput === "string" ? { executorOutput: error.executorOutput } : {}) };
              await this.save(row);
            }
            throw error;
          }
          for (const { i } of pending) row.states[i] = "completed";
          row.batchExecuting = false;
          row.batchReceipt = { ...result.receipt, ...(row.localControlSpec ? { exitCode: 0 } : {}) };
          for (const target of row.targets) { delete target.inventory; delete target.fingerprint; }
          delete row.targetDigests;
          row.metrics = { ...(row.metrics || {}), executeRpcCalls: (row.metrics?.executeRpcCalls || 0) + 1,
            deleteMetrics: result.receipt?.metrics || null };
          await this.save(row);
          if (row.humanReviewGroup) this.noteHumanReviewBackendStarted(row);
          return result;
        };
        if (!this.reservePending) return await this.lease(row.node, row.targets, run);
        if (!pending.length) return await run();
        if (row.batchExecuting) fail("DELETE_RECEIPT_UNCERTAIN");
        if (this.inspectPendingCleanupKeys) {
          const groups = await this.inspectPendingCleanupKeys(row.node, pending.map(item => item.target));
          if (!Array.isArray(groups) || groups.length !== 1 || !Array.isArray(groups[0])) fail("CLEANUP_EXECUTOR_UNKNOWN");
          for (const prior of groups[0]) {
            const match = typeof prior === "string" && /^([a-f0-9]{48}):batch$/.exec(prior);
            if (!match || prior === key) fail("DELETE_RECEIPT_UNCERTAIN");
            const status = await this.status({ token: match[1], consumerRoot: row.consumerRoot });
            if (status.token !== match[1] || status.action !== "delete" || status.authorizationMode !== "confirmed_paths"
                || status.statusQueryError || status.batchExecuting !== false || !fastExitKnown(status))
              fail("DELETE_RECEIPT_UNCERTAIN", "原清理执行器仍在运行或退出未核实。");
            await this.resolvePending(prior);
          }
        }
        await this.reservePending(key, row.node, pending.map(item => item.target), { confirmedPaths: true }); reserved = true;
        const result = await run();
        if (row.controlSpec) return result;
        await this.resolvePending(key); reserved = false;
        return result;
      } catch (error) {
        if (row.humanReviewGroup && !sent && error?.code !== "CLEANUP_BATCH_IN_FLIGHT") this.stopHumanReviewBackend(row);
        if (reviewClaimed && !sent) this.releaseHumanReviewBackend(row);
        if (reserved && sent && Number.isInteger(error.exitCode) && row.node.kind === "local" && error.localExecutorExited === true) {
          const failure = { code: String(error.code || "CLEANUP_FAILED"), message: String(error.message || error),
            ...(Number.isInteger(error.exitCode) ? { exitCode: error.exitCode } : {}),
            ...(error.localExecutorExited === true && Number.isInteger(error.exitCode) ? { endProof: "local_managed_exit" } : {}),
            ...(error.remoteExecutorExited === true ? { endProof: "structured_response" } : {}),
            ...(typeof error.executorOutput === "string" ? { executorOutput: error.executorOutput } : {}) };
          const failureLogError = await this.preserveExecutionFailure(row, failure);
          await this.withLedgerWrite(row.token, async () => {
            const fresh = await this.read(row.token, row.consumerRoot);
            if (fresh.batchExecuting) {
              // The local child has actually exited. Preserve its failure and
              // require a fresh preview for anything it did not finish.
              fresh.batchExecuting = false;
              fresh.batchExecutorFailed = failure;
              if (failureLogError) fresh.failureLogError = true;
              else fresh.failureReported = true;
              fresh.states = fresh.targets.map(target => target.missing ? "absent" : "unknown");
              await this.save(fresh, { skipFailureLog: true });
            }
          });
        }
        if (reserved && (!sent || error.cleanupNotStarted === true
          || Number.isInteger(error.exitCode) && row.node.kind === "local" && error.localExecutorExited === true)) await this.resolvePending(key);
        throw error;
      } finally { this.busy.delete(row.token); }
    }
    if (row.observationMode) {
      const key = row.token + ":" + index;
      if (row.observationMode === "filesystem" && this.localExecutions.has(key)) return { ok: true, state: "executing" };
      // Managed isolation records live under the independent control root.
      // Resolve that root before observing, so an absent binding never makes
      // this branch inspect the legacy state under the project being cleaned.
      if (!row.controlRootIdentity && (row.controlSpec || row.localControlSpec)) {
        if (row.states[index] !== "pending") fail("OPERATION_OUTCOME_UNKNOWN", "原控制根身份未知，不会创建新执行器。");
        if (row.controlSpec) {
          if (typeof this.prepareControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareControl(row.controlSpec.boundNode || row.node, row.controlSpec, row.rootIdentity);
        } else {
          if (typeof this.prepareLocalControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareLocalControl(row.localControlSpec, row.rootIdentity);
        }
        await this.withLedgerWrite(row.token, async () => {
          const fresh = await this.read(row.token, row.consumerRoot);
          if (fresh.digest !== row.digest || fresh.controlRootIdentity && hash(fresh.controlRootIdentity) !== hash(row.controlRootIdentity)) fail("CLEANUP_INPUT_CHANGED");
          fresh.controlRootIdentity = row.controlRootIdentity;
          await this.save(fresh, { skipFailureLog: true });
        });
      }
      const proof = this.requireExecutorEnd(await this.observe(row, index), row, index);
      if (["completed", "executing"].includes(proof.state)) {
        // r108: completion proved at execute-time lands in the ledger before the
        // return; only a completed proof may write completed, and an already
        // completed row is never rewritten. The returned proof is untouched.
        if (proof.state === "completed" && row.states[index] !== "completed") { row.states[index] = "completed"; await this.persistObservationProgress(row, [{ index, state: "completed" }]); }
        if (proof.state === "completed" && !proof.finalizePending && (!proof.executor || proof.executor.dead)) await this.resolvePending?.(key);
        return proof;
      }
      if (proof.state !== "pending") fail("CLEANUP_TARGET_CHANGED");
      if (["executing", "unknown"].includes(row.states[index])) fail("OPERATION_OUTCOME_UNKNOWN");
      if (row.authorizationMode !== "confirmed_paths" && !this.reservePending) await this.activity(row.node);
      const request = { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
        ...(row.recoverySshBinding ? { recoverySshBinding: row.recoverySshBinding } : {}),
        action: row.observationMode === "tmux" ? "managed-start" : row.action,
        cleanupAction: row.action, operationId: row.operationId, target: row.targets[index],
        tmuxSessionPrefix: row.tmuxSessionPrefix || params.tmuxSessionPrefix || "simple" };
      // A lost response cannot leave a local busy flag that blocks later observations.
      // r110: this write must also merge (never whole-copy), or a stale round could erase a
      // sibling target's completed written while this observation was in flight.
      await this.reservePending?.(key, row.node, [row.targets[index]]);
      try {
        await this.assertRegistryReview(row);
        if (row.action === "delete" && row.humanReviewRequired) await this.assertHumanReviewGroup(row);
      } catch (error) { await this.resolvePending?.(key); throw error; }
      if (row.controlSpec) {
        try {
          if (typeof this.prepareControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareControl(row.controlSpec.boundNode || row.node, row.controlSpec, row.rootIdentity, row.controlRootIdentity);
          request.controlSpec = row.controlSpec;
          request.controlRootIdentity = row.controlRootIdentity;
          await this.withLedgerWrite(row.token, async () => {
            const fresh = await this.read(row.token, row.consumerRoot);
            if (fresh.digest !== row.digest) fail("CLEANUP_INPUT_CHANGED");
            fresh.controlRootIdentity = row.controlRootIdentity;
            await this.save(fresh, { skipFailureLog: true });
          });
        } catch (error) { await this.resolvePending?.(key); throw error; }
      }
      if (row.localControlSpec) {
        try {
          if (typeof this.prepareLocalControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareLocalControl(row.localControlSpec, row.rootIdentity, row.controlRootIdentity);
          request.controlRootIdentity = row.controlRootIdentity;
          await this.withLedgerWrite(row.token, async () => {
            const fresh = await this.read(row.token, row.consumerRoot);
            if (fresh.digest !== row.digest) fail("CLEANUP_INPUT_CHANGED");
            fresh.controlRootIdentity = row.controlRootIdentity;
            await this.save(fresh, { skipFailureLog: true });
          });
        } catch (error) { await this.resolvePending?.(key); throw error; }
      }
      try {
        await this.assertRegistryReview(row);
        if (isolation && this.localIsolationBinding(row) !== isolation) fail("CLEANUP_INPUT_CHANGED");
        if (row.action === "delete" && (row.humanReviewRequired || row.branchRootReadOnly || row.branchWorktreeBinding || row.branchRelated || row.controlSpec || row.localControlSpec))
          await this.assertHumanReviewGroup(row);
      } catch (error) { await this.resolvePending?.(key); throw error; }
      row.states[index] = "executing";
      try { await this.persistObservationProgress(row, [{ index, state: "executing" }]); }
      catch (error) { await this.resolvePending?.(key); throw error; }
      onAccepted?.({ok:true,state:"accepted",operationId:row.operationId,token:row.token,index});
      if (row.observationMode === "filesystem") {
        if (this.localExecutions.has(key)) return { ok: true, state: "executing" };
        const execution = this.checked(request); this.localExecutions.set(key, execution);
        try {
          const result = await execution;
          if (this.reservePending) {
            await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              fresh.localExecutorEnded ||= {};
              fresh.localExecutorEnded[index] = true;
              fresh.states[index] = "completed";
              await this.save(fresh, { skipFailureLog: true });
            });
            await this.resolvePending(key);
          }
          return result;
        } catch (error) {
          if (this.reservePending && error?.localExecutorExited === true) {
            const failure = { code: String(error.code || "CLEANUP_FAILED"), message: String(error.message || error), at: new Date().toISOString(),
              ...(Number.isInteger(error.exitCode) ? { exitCode: error.exitCode } : {}),
              ...(typeof error.executorOutput === "string" ? { executorOutput: error.executorOutput } : {}) };
            const failureLogError = await this.preserveExecutionFailure(row, failure);
            await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              fresh.states[index] = "unknown";
              fresh.localExecutorFailed ||= {};
              fresh.localExecutorFailed[index] = true;
              fresh.executionErrors ||= {};
              fresh.executionErrors[String(index)] = failure;
              if (failureLogError) fresh.failureLogError = true;
              else (fresh.executionErrorsLogged ||= {})[String(index)] = true;
              await this.save(fresh, { skipFailureLog: true });
            });
            await this.resolvePending(key);
          }
          throw error;
        } finally { if (this.localExecutions.get(key) === execution) this.localExecutions.delete(key); }
      }
      try { return await this.checked(request); }
      catch (error) {
        // A live OS mutation lock refused admission before any window was
        // created. The client may retry this same confirmed request, while
        // lifecycle checks continue reading actual tmux/filesystem evidence.
        if (row.observationMode === "tmux" && error.code === "OPERATION_BUSY") {
          // r110b (P1-1): this rollback copy predates the managed-start attempt, so a sibling
          // completion or a maintenance lifecycle persisted during that window must survive;
          // the rollback advances only its own target, and a target already proved completed
          // is never rolled back.
          row.states[index] = "pending"; await this.persistObservationProgress(row, [{ index, state: "pending" }]);
          await this.resolvePending?.(key);
          return { ok: true, state: "waiting", reason: "CLEANUP_MUTATION_BUSY", notStarted: true };
        }
        throw error;
      }
    }
    if (this.busy.has(row.token)) fail("OPERATION_BUSY");
    this.busy.add(row.token);
    const key = row.token + ":" + index; let reserved = false, sent = false;
    try {
      const run = async () => {
        if (!this.reservePending) await this.activity(row.node);
        if (row.states[index] === "completed") return { ok: true, alreadyCompleted: true, receipt: row.receipts[index] };
        const request = { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity, action: row.action,
          ...(row.recoverySshBinding ? { recoverySshBinding: row.recoverySshBinding } : {}),
          operationId: row.operationId, target: row.targets[index],
          // The engine re-proves the reclaim eligibility from THIS binding under the slot lock
          // immediately before the rename (settle never re-moves, so it needs nothing).
          ...(row.stagedJournal ? { stagedJournal: copy(row.stagedJournal) } : {}) };
        if (row.states[index] === "executing") {
          if (row.action === "delete") fail("DELETE_RECEIPT_UNCERTAIN");
          try {
            const settled = await this.checked({ ...request, action: "settle", settledAction: row.action });
            row.states[index] = "completed"; (row.receipts ||= {})[index] = settled.receipt; await this.save(row);
            return { ok: true, receipt: settled.receipt, settled: true };
          } catch (error) {
            if (error.code !== "SOURCE_RECREATED_OR_NOT_MOVED") throw error;
            // The remote lock must have settled; an unchanged source with absent destination can retry.
            const unchanged = await this.checked({ ...request, action: "inspect", archived: row.action === "restore",
              ...(row.action === "isolate" ? { isolate: true } : {}) });
            if (unchanged.target.fingerprint !== request.target.fingerprint || hash(unchanged.rootIdentity) !== hash(row.rootIdentity)) fail("SOURCE_RECREATED_OR_CHANGED");
            row.states[index] = "pending"; await this.save(row);
          }
        }
        // Preflight the complete node batch again before the first mutation.
        for (let i = 0; i < row.targets.length; i++) {
          if (row.states[i] === "completed") continue;
          const result = await this.checked({ ...request, action: "inspect", archived: row.action === "restore",
            ...(row.action === "isolate" ? { isolate: true } : {}), target: row.targets[i] });
          if (hash(result.rootIdentity) !== hash(row.rootIdentity) || Boolean(result.target.missing) !== Boolean(row.targets[i].missing)
            || result.target.fingerprint !== row.targets[i].fingerprint) fail("PREVIEW_CHANGED");
        }
        await this.assertRegistryReview(row);
        if (row.humanReviewRequired) await this.assertHumanReviewGroup(row);
        row.states[index] = "executing"; await this.save(row);
        onAccepted?.({ok:true,state:"accepted",operationId:row.operationId,token:row.token,index});
        sent = true;
        const result = await this.checked(request);
        row.states[index] = "completed"; (row.receipts ||= {})[index] = result.receipt; await this.save(row);
        return result;
      };
      if (!this.reservePending) return await this.lease(row.node, row.targets, run);
      if (row.states[index] === "completed") return { ok: true, alreadyCompleted: true, receipt: row.receipts[index] };
      if (row.states[index] === "executing") fail("OPERATION_OUTCOME_UNKNOWN");
      await this.reservePending(key, row.node, [row.targets[index]]); reserved = true;
      const result = await run();
      await this.resolvePending(key); reserved = false;
      return result;
    } catch (error) {
      if (reserved && !sent) await this.resolvePending(key);
      throw error;
    } finally { this.busy.delete(row.token); }
  }
  async recordExecutionError(params, error) {
    const consumerRoot = params.consumerRoot ?? this.previews.get(String(params.token))?.consumerRoot;
    const row = await this.read(params.token, consumerRoot, typeof params.digest === "string" ? params.digest : undefined);
    if ((row.finalized === true || row.isolatedFinalized === true || row.isolationParentsCompleted === true) && error?.code === "CLEANUP_WAITING") return;
    const failureLogError = await this.preserveExecutionFailure(row, { code: String(error?.code || "CLEANUP_FAILED"),
      message: String(error?.message || error), ...(Number.isInteger(error?.exitCode) ? { exitCode: error.exitCode } : {}),
      ...(typeof error?.executorOutput === "string" ? { executorOutput: error.executorOutput } : {}) });
    await this.withLedgerWrite(row.token, async () => {
      const fresh = await this.read(row.token, row.consumerRoot);
      if (fresh.finalized === true || fresh.isolatedFinalized === true || fresh.isolationParentsCompleted === true) {
        if (failureLogError) { fresh.failureLogError = true; await this.save(fresh, { skipFailureLog: true }); }
        return;
      }
      fresh.executionErrors ||= {};
      fresh.executionErrors[String(params.index)] = compactExecutorFailure(error);
      if (failureLogError) fresh.failureLogError = true;
      else (fresh.executionErrorsLogged ||= {})[String(params.index)] = true;
      await this.save(fresh, { skipFailureLog: true });
    });
  }
  async observe(row, index) {
    if (row.observationMode === "filesystem" && this.localExecutions.has(row.token + ":" + index))
      return { ok: true, state: "executing", executor: { kind: "active_local_transfer" } };
    if ((row.controlSpec || row.localControlSpec) && !row.controlRootIdentity)
      return { ok: true, state: row.states[index] === "pending" ? "pending" : "unknown", code: "CONTROL_ROOT_NOT_PREPARED" };
    const frozen = row.targets[index];
    const compact = row.observationMode === "tmux" && ["executing", "completed"].includes(row.states[index]);
    const target = compact ? Object.fromEntries(["relativePath", "destination", "type", "fingerprint", "contentFingerprint", "inode", "fingerprintMode", "authorizationMode", "chunked", "count"]
      .filter(key => frozen[key] !== undefined).map(key => [key, frozen[key]])) : frozen;
    return this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
      action: "managed-observe", cleanupAction: row.action, localObservation: row.observationMode === "filesystem",
      operationId: row.operationId, target,
      ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}),
      ...(compact ? { frozenTargetDigest: row.targetDigests?.[index] || targetHash(frozen) } : {}) });
  }
  failedExecutorEnded(row, proof) {
    return Boolean(row.observationMode === "tmux" && proof?.executor?.dead === true &&
      Number.isInteger(proof.executor.exitCode) && proof.executor.exitCode !== 0);
  }
  requireExecutorEnd(proof, row, index) {
    if (row.observationMode === "filesystem" && row.localExecutorFailed?.[index] === true)
      return { ...proof, state: "unknown", code: "CLEANUP_EXECUTOR_FAILED", ...(row.action !== "delete" ? { executorStopped: true } : {}) };
    if (this.failedExecutorEnded(row, proof)) {
      if (row.action === "delete" && proof.state === "completed" && proof.verifiedBy === "active_absence")
        return { ...proof, executorStopped: true, executorFailure: { code: "REMOTE_EXECUTOR_FAILED", exitCode: proof.executor.exitCode, endProof: "remote_window_exit" } };
      return { ...proof, state: "unknown", code: "CLEANUP_EXECUTOR_FAILED", executorStopped: true };
    }
    if (row.action === "delete" && proof?.state === "completed" && (proof.executor?.dead !== true || !Number.isInteger(proof.executor.exitCode)))
      return { ...proof, state: "unknown", code: "CLEANUP_EXECUTOR_OUTCOME_UNKNOWN" };
    if (this.reservePending && proof?.state === "completed" && (proof.finalizePending || proof.executor?.dead === false))
      return { ...proof, state: "executing" };
    if (this.reservePending && row.observationMode === "tmux" && ["executing", "unknown"].includes(row.states[index]) &&
        proof?.state === "completed" && proof.verifiedBy !== "completion_receipt" && proof.executor?.dead !== true)
      return { ...proof, state: "unknown", code: "REMOTE_EXECUTOR_OUTCOME_UNKNOWN" };
    if (this.reservePending && row.observationMode === "filesystem" && proof?.state === "completed" && row.localExecutorEnded?.[index] !== true)
      return { ...proof, state: "unknown", code: "LOCAL_EXECUTOR_OUTCOME_UNKNOWN" };
    return proof;
  }
  async finalizeFastDelete(row, digest) {
    if (digest !== row.digest || row.confirmations !== 2) fail("CLEANUP_NOT_VERIFIED");
    const completed = row.batchExecuting === false && row.batchReceipt?.operationId === row.operationId
      && row.batchReceipt?.action === "delete-fast" && row.batchReceipt?.phase === "completed" && fastExitKnown(row);
    const stopped = row.batchExecuting === false && Boolean(row.batchExecutorFailed) && fastExitKnown(row);
    if (!completed && !stopped) fail("CLEANUP_NOT_VERIFIED");
    if (this.busy.has(row.token)) fail("OPERATION_BUSY");
    this.busy.add(row.token);
    try {
      if ((stopped || completed) && this.resolvePending) await this.resolvePending(row.token + ":batch");
      const verifyAndFinalize = async () => {
        const fresh = await this.read(row.token, row.consumerRoot, digest);
        if (fresh.digest !== digest || fresh.operationId !== row.operationId || fresh.batchExecuting !== row.batchExecuting
            || hash(fresh.batchReceipt ?? null) !== hash(row.batchReceipt ?? null)
            || hash(fresh.batchExecutorFailed ?? null) !== hash(row.batchExecutorFailed ?? null)) fail("CLEANUP_NOT_VERIFIED");
        // A stopped executor can retire individually verified absent paths
        // before the rest of its batch is resolved. Their placeholders retain
        // only the original index, never a path or inventory.
        const indexes = fresh.targets.map((target, i) => target.retiredAbsent === true ? -1 : i).filter(i => i >= 0);
        const entries = fresh.targets.map(target => ({ ...target, missing: false }));
        const proofs = await this.fastVerify({ ...fresh, targets: entries }, indexes);
        if (indexes.some(i => {
          const proof = proofs[i];
          const absent = proof?.isolationStatus === "gone" ? proof.status === "gone"
            : proof?.isolationStatus === undefined && proof?.status === "gone";
          return proof?.ok !== true || proof.state !== "completed" || !absent;
        })) fail("CLEANUP_NOT_VERIFIED");
        const failureLogError = fresh.failureLogError ? "清理执行器原始失败记录未写入操作日志。"
          : fresh.failureReported ? undefined : await this.preserveExecutionFailure(fresh, fresh.batchExecutorFailed);
        const final = { token: row.token, digest: row.digest, operationId: row.operationId, consumerRoot: row.consumerRoot,
          node: completedNode(row.node), rootIdentity: row.rootIdentity, action: "delete", authorizationMode: "confirmed_paths",
          confirmations: 2, batchExecuting: false, finalized: true,
          ...(fresh.batchExecutorFailed?.notStarted === true ? { notStarted: true } : {}),
          ...(fresh.batchExecutorFailed ? { batchExecutorFailed: compactExecutorFailure(fresh.batchExecutorFailed) } : {}),
          ...(failureLogError ? { failureLogError: true } : {}),
          ...(completed ? { batchReceipt: { operationId: row.operationId, action: "delete-fast", phase: "completed",
            ...(Number.isInteger(fresh.batchReceipt.exitCode) ? { exitCode: fresh.batchReceipt.exitCode } : {}) } }
            : { completionProof: { operationId: row.operationId, phase: "inactive", verifiedBy: "active_absence" } }) };
        await this.save(this.inheritLedgerBaseline(final, fresh));
        return { ...final, ...(fresh.batchExecutorFailed ? { batchExecutorFailed: fresh.batchExecutorFailed } : {}),
          ...(failureLogError ? { failureLogError } : {}) };
      };
      const unresolved = row.targets.filter(target => target.retiredAbsent !== true);
      return unresolved.length ? await this.lease(row.node, unresolved, verifyAndFinalize) : await verifyAndFinalize();
    } finally { this.busy.delete(row.token); }
  }
  async status(params) {
    const row = await this.read(params.token, params.consumerRoot, typeof params.backendDigest === "string" ? params.backendDigest : undefined);
    if (params.settleIsolatedDelete === true && params.parentCleanupToken !== undefined
        && (!params.parentCleanupToken || params.parentCleanupToken !== row.isolatedDelete?.parentCleanupToken
          || !row.operationId || row.operationId !== row.isolatedDelete.operationId)) fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
    const originalBinding = row.node?.sshBinding || row.recoverySshBinding;
    if (row.node?.kind === "remote" && !originalBinding && (isFastDeleteRow(row) && row.batchExecuting
        || ["accepted", "executing", "unknown"].includes(row.isolatedDelete?.phase)
        || ["executing", "unknown"].includes(row.parentOutcome)
        || Array.isArray(row.states) && row.states.some(state => ["executing", "unknown"].includes(state))))
      return { ...row, statusQueryError: "ORIGINAL_SSH_BINDING_UNVERIFIED" };
    const terminal = row.finalized === true || row.isolatedFinalized === true || row.isolationParentsCompleted === true;
    if (params.expectedSshBinding !== undefined && (!terminal || originalBinding)) {
      if (params.backendDigest !== row.digest || row.node?.kind !== "remote" || !originalBinding
          || hash(params.expectedSshBinding) !== hash(originalBinding) || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_CHANGED");
    }
    if (params.expectedSshBinding !== undefined && terminal && !originalBinding && (params.backendDigest !== row.digest || row.node?.kind !== "remote")) fail("SSH_BINDING_CHANGED");
    if (originalBinding && row.finalized !== true && row.isolatedFinalized !== true && row.isolationParentsCompleted !== true) {
      if (typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      await this.verifyRecoverySshBinding(row.node, originalBinding);
    }
    if (row.isolatedFinalized === true) {
      if (params.settleIsolatedDelete === true && params.backendDigest !== row.digest) fail("CONFIRM_REQUIRED");
      if (this.busy.has(row.token)) return { ...row, statusQueryError: "CLEANUP_SETTLEMENT_IN_PROGRESS", settlementPending: true };
      if (!row.operationId || row.isolatedDelete?.phase !== "completed" || row.isolatedDelete.operationId !== row.operationId
          || row.isolatedDelete.verifiedBy !== "active_absence" || !isolatedExitKnown(row.isolatedDelete, row.node)) return { ...row, statusQueryError: "CLEANUP_NOT_VERIFIED" };
      try { await this.resolvePending?.(isolatedReservationKey(row.token, row.isolatedDelete)); }
      catch (error) { return { ...row, statusQueryError: String(error?.code || error?.message || error) }; }
      return row.isolatedDelete?.executorFailure ? { ...row, executorFailure: row.isolatedDelete.executorFailure } : row;
    }
    if (params.settleIsolatedDelete === true) {
      const lifecycle = row.isolatedDelete;
      const refused = lifecycle?.phase === "failed" && isolatedReviewFailed(row, lifecycle);
      const stopped = lifecycle?.phase === "unknown" && (lifecycle.executorStopped === true || lifecycle.error?.notStarted === true)
        && isolatedExitKnown(lifecycle, row.node);
      const receipt = lifecycle?.receipt;
      const completed = lifecycle?.phase === "completed" && isolatedExitKnown(lifecycle, row.node) && (lifecycle.operationId === row.operationId && lifecycle.verifiedBy === "active_absence"
        || receipt?.operationId === row.operationId && receipt.action === "delete-fast" && receipt.phase === "completed");
      const managedObservation = Boolean((row.controlSpec || row.localControlSpec) && ["accepted", "executing", "unknown"].includes(lifecycle?.phase)
        && Array.isArray(lifecycle.managedEntries) && lifecycle.managedEntries.length);
      if (row.action !== "isolate" || params.backendDigest !== row.digest || !(refused || stopped || completed || managedObservation))
        fail("CLEANUP_NOT_VERIFIED");
      if (this.busy.has(row.token)) return { ...row, statusQueryError: "CLEANUP_SETTLEMENT_IN_PROGRESS", settlementPending: true };
      let settled;
      if (refused) {
        // A crash can leave the reservation held after the refusal was persisted.
        if (params.parentCleanupToken !== lifecycle.parentCleanupToken) fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
        await this.resolvePending?.(isolatedReservationKey(row.token, lifecycle));
        settled = { state: "failed" };
      } else {
        settled = await this.isolatedMaintenanceDelete({ token: row.token, consumerRoot: row.consumerRoot, digest: row.digest,
          parentCleanupToken: lifecycle.parentCleanupToken }, undefined, true);
      }
      const current = await this.read(row.token, row.consumerRoot, row.digest);
      if (current.digest !== row.digest || current.operationId !== row.operationId
          || current.isolatedDelete?.parentCleanupToken !== lifecycle.parentCleanupToken) fail("CLEANUP_INPUT_CHANGED");
      return { ...current, ...(settled.executorFailure ? { executorFailure: settled.executorFailure } : {}),
        ...(settled.state === "failed" && isolatedReviewFailed(current, current.isolatedDelete)
          && params.parentCleanupToken === lifecycle.parentCleanupToken ? { isolatedReviewReleased: true } : {}),
        ...(settled.settlementPending === true ? { settlementPending: true } : {}),
        ...(settled.state === "unknown" ? { statusQueryError: settled.queryError?.code || settled.reason || "CLEANUP_NOT_VERIFIED" } : {}),
        ...(settled.failureLogError ? { failureLogError: settled.failureLogError } : {}) };
    }
    if (isFastDeleteRow(row) && row.finalized === true) {
      if (params.finalizeCompleted === true && params.backendDigest !== row.digest) fail("CONFIRM_REQUIRED");
      if (!row.operationId || row.batchExecuting !== false || !fastExitKnown(row)
          || !(row.batchReceipt?.operationId === row.operationId && row.batchReceipt.action === "delete-fast" && row.batchReceipt.phase === "completed"
            || row.completionProof?.operationId === row.operationId && row.completionProof.phase === "inactive" && row.completionProof.verifiedBy === "active_absence"))
        return { ...row, statusQueryError: "CLEANUP_NOT_VERIFIED" };
      if (row.targetChanged === true) try { await this.resolvePending?.(row.token + ":batch"); }
      catch (error) { return { ...row, statusQueryError: String(error?.code || error?.message || error) }; }
      return row;
    }
    if (params.finalizeCompleted === true) {
      if (!isFastDeleteRow(row)) fail("INVALID_ACTION");
      return this.finalizeFastDelete(row, params.backendDigest);
    }
    if (row.isolationParentCleanup) {
      if (row.isolationParentsCompleted) {
        if (this.busy.has(row.token)) return { ...row, statusQueryError: "CLEANUP_SETTLEMENT_IN_PROGRESS" };
        if (!row.operationId || !parentExitKnown(row) || !row.parentReceipt || row.parentReceipt.operationId !== row.operationId || row.parentReceipt.action !== "prune-isolation-parents"
            || row.parentReceipt.phase !== "completed") return { ...row, statusQueryError: "CLEANUP_NOT_VERIFIED" };
        try { await this.resolvePending?.(row.token + ":parents"); }
        catch (error) { return { ...row, statusQueryError: String(error?.code || error?.message || error) }; }
        return row;
      }
      if (!row.parentOutcome || this.busy.has(row.token)) return row;
      if ((row.controlSpec || row.localControlSpec) && !failureExitKnown(row.parentExecutorFailed, row.node) && ["executing", "unknown"].includes(row.parentOutcome)) {
        try {
          const proof = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
            action: row.controlSpec ? "managed-fast-observe" : "local-fast-observe", managedAction: "prune-isolation-parents", operationId: row.operationId,
            ...(row.localControlSpec ? { cleanupDigest: row.digest } : {}),
            controlRootIdentity: row.controlRootIdentity, destinations: row.destinations, entries: row.targets,
            ...(row.parentManagedExecutor ? { expectedExecutor: row.parentManagedExecutor } : {}) });
          if (hash(proof.rootIdentity) !== hash(row.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
          if (proof.executor && row.controlSpec) {
            const binding = managedExecutorBinding(proof.executor);
            if (row.parentManagedExecutor && hash(binding) !== hash(row.parentManagedExecutor)) fail("CLEANUP_WINDOW_BINDING_UNVERIFIED");
            if (!row.parentManagedExecutor) await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !["executing", "unknown"].includes(fresh.parentOutcome)
                  || fresh.parentManagedExecutor && hash(fresh.parentManagedExecutor) !== hash(binding)) fail("CLEANUP_INPUT_CHANGED");
              fresh.parentManagedExecutor = binding; await this.save(fresh, { skipFailureLog: true });
            });
          }
          const ended = proof.executor?.dead === true && Number.isInteger(proof.executor.exitCode);
          const changedAfterExit = ended && proof.executor.exitCode === 0 && Array.isArray(proof.verification?.targets)
            && proof.verification.targets.length === row.targets.length
            && proof.verification.targets.every((item, i) => item.relativePath === row.targets[i].relativePath && ["gone", "present"].includes(item.status))
            && proof.verification.targets.some(item => item.status === "present");
          if (ended && proof.executor.exitCode === 0 && !(proof.state === "completed"
              && proof.verification?.targets?.length === row.targets.length
              && proof.verification.targets.every((item, i) => item.relativePath === row.targets[i].relativePath && item.status === "gone")) && !changedAfterExit)
            return { ...row, statusQueryError: String(proof.verificationError?.code || "CLEANUP_NOT_VERIFIED") };
          if (ended) {
            if (row.humanReviewGroup && (proof.executor.exitCode !== 0 || changedAfterExit)) this.stopHumanReviewBackend(row);
            const failure = proof.executor.exitCode === 0 && !changedAfterExit ? null : { code: String(proof.executionError?.code || (changedAfterExit ? "TARGET_CHANGED_AFTER_EXIT" : row.localControlSpec ? "LOCAL_EXECUTOR_FAILED" : "REMOTE_EXECUTOR_FAILED")), exitCode: proof.executor.exitCode, endProof: row.localControlSpec ? "local_managed_exit" : "remote_window_exit",
              ...(proof.executionError?.mutationStarted === false ? { mutationStarted: false } : {}),
              ...(proof.verificationError ? { verificationError: proof.verificationError } : {}),
              ...(typeof proof.executorOutput === "string" ? { executorOutput: proof.executorOutput } : {}),
              ...(proof.executorOutputError ? { executorOutputError: proof.executorOutputError } : {}) };
            const failureLogError = failure ? await this.preserveExecutionFailure(row, failure) : false;
            await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !["executing", "unknown"].includes(fresh.parentOutcome)) fail("CLEANUP_INPUT_CHANGED");
              if (proof.state === "completed" && proof.executor.exitCode === 0 && proof.verification?.targets?.length === fresh.targets.length
                  && proof.verification.targets.every((item, i) => item.relativePath === fresh.targets[i].relativePath && item.status === "gone")) {
                fresh.parentOutcome = "completed"; fresh.isolationParentsCompleted = true;
                delete fresh.parentExecutorFailed; delete fresh.parentScheduleError;
                fresh.parentReceipt = { operationId: fresh.operationId, action: "prune-isolation-parents", phase: "completed", verifiedBy: "active_absence", exitCode: 0 };
                fresh.targets = []; fresh.states = []; fresh.confirmationPaths = []; fresh.destinations = [];
                delete fresh.controlSpec; delete fresh.localControlSpec; delete fresh.controlRootIdentity;
                delete fresh.artifactSnapshotToken; delete fresh.artifactSnapshotDigest;
              } else {
                fresh.parentOutcome = "unknown";
                fresh.parentExecutorFailed = failure;
                if (failureLogError) fresh.failureLogError = true;
                else fresh.failureReported = true;
              }
              await this.save(fresh, { skipFailureLog: true });
            });
            if (row.humanReviewGroup && proof.executor.exitCode === 0 && !changedAfterExit) this.noteHumanReviewBackendStarted(row);
            await this.resolvePending?.(row.token + ":parents");
            return this.read(row.token, row.consumerRoot);
          }
          return { ...row, statusQueryError: proof.state === "executing" ? undefined : "CLEANUP_EXECUTOR_UNKNOWN" };
        } catch (error) { return { ...row, statusQueryError: String(error.code || error.message) }; }
      }
      const parentStopped = Boolean(row.parentExecutorFailed) && (row.parentExecutorFailed.notStarted === true
        || Number.isInteger(row.parentExecutorFailed.exitCode) && (row.node.kind === "local" && row.parentExecutorFailed.endProof === "local_managed_exit"
          || row.node.kind === "remote" && row.parentExecutorFailed.endProof === "remote_window_exit"));
      if (parentStopped) {
        try { await this.resolvePending?.(row.token + ":parents"); }
        catch (error) { row.statusQueryError = String(error.code || error.message); return row; }
      }
      try {
        const stopped = parentStopped;
        const check = async () => {
          if (stopped) {
            const current = await this.read(row.token, row.consumerRoot);
            if (this.busy.has(row.token) || current.digest !== row.digest || current.operationId !== row.operationId
                || current.parentOutcome !== row.parentOutcome || !current.parentExecutorFailed) fail("CLEANUP_NOT_VERIFIED");
          }
          const proof = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
            action: "check-isolation-parents", destinations: row.destinations, entries: row.targets,
            ...(row.parentRetiredAfterFailure ? { observationOnly: true } : {}),
            ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}) });
          if (hash(proof.rootIdentity) !== hash(row.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
          const detailed = Array.isArray(proof.targets) && proof.targets.length === row.targets.length
            && proof.targets.every((item, index) => item.relativePath === row.targets[index].relativePath
              && item.type === "directory" && ["gone", "present"].includes(item.status));
          // A proven stopped executor cannot still mutate these paths. An active
          // absence query may resolve the targets while retaining its failure.
          const completed = stopped && proof.state === "completed" && detailed && proof.targets.every(item => item.status === "gone");
          const retiring = completed || stopped && detailed && proof.targets.some(item => item.status === "gone");
          const observedFailure = row.parentExecutorFailed;
          const observedLogError = retiring && observedFailure && !row.failureReported && !row.failureLogError
            ? await this.preserveExecutionFailure(row, observedFailure) : undefined;
          return this.withLedgerWrite(row.token, async () => {
            const fresh = await this.read(row.token, row.consumerRoot);
            if (fresh.digest !== row.digest || fresh.operationId !== row.operationId) fail("CLEANUP_INPUT_CHANGED");
            if (fresh.isolationParentsCompleted) return fresh;
            if (fresh.parentOutcome !== row.parentOutcome || this.busy.has(row.token)
                || hash(fresh.parentExecutorFailed ?? null) !== hash(observedFailure ?? null)) fail("CLEANUP_INPUT_CHANGED");
            fresh.parentOutcome = completed ? "completed" : "unknown";
            let executorFailure, failureLogError;
            if (completed) {
              executorFailure = fresh.parentExecutorFailed;
              failureLogError = fresh.failureLogError ? "清理执行器原始失败记录未写入操作日志。" : observedLogError;
              if (failureLogError) fresh.failureLogError = true;
              else if (executorFailure) fresh.failureReported = true;
              fresh.isolationParentsCompleted = true; fresh.parentReceipt = { operationId: fresh.operationId,
                action: "prune-isolation-parents", phase: "completed", verifiedBy: "active_absence" };
              delete fresh.parentScheduleError;
              if (executorFailure) fresh.parentExecutorFailed = compactExecutorFailure(executorFailure);
              fresh.targets = []; fresh.states = []; fresh.confirmationPaths = []; fresh.destinations = [];
              delete fresh.controlSpec; delete fresh.localControlSpec; delete fresh.controlRootIdentity;
              delete fresh.artifactSnapshotToken; delete fresh.artifactSnapshotDigest;
            } else if (stopped && detailed && proof.targets.some(item => item.status === "gone")) {
              if (hash(fresh.targets) !== hash(row.targets)) fail("CLEANUP_INPUT_CHANGED");
              executorFailure = fresh.parentExecutorFailed;
              failureLogError = fresh.failureLogError ? "清理执行器原始失败记录未写入操作日志。" : observedLogError;
              if (failureLogError) fresh.failureLogError = true; else fresh.failureReported = true;
              fresh.parentExecutorFailed = compactExecutorFailure(executorFailure);
              fresh.targets = fresh.targets.filter((_, index) => proof.targets[index].status !== "gone");
              fresh.states = fresh.targets.map(() => "pending");
              fresh.confirmationPaths = []; fresh.destinations = [];
              fresh.parentRetiredAfterFailure = true;
              delete fresh.controlSpec; delete fresh.localControlSpec; delete fresh.humanReviewGroup;
              delete fresh.artifactSnapshotToken; delete fresh.artifactSnapshotDigest;
            }
            delete fresh.statusQueryError;
            const saved = completed ? this.inheritLedgerBaseline(compactIsolationParents(fresh), fresh) : fresh;
            await this.save(saved, { skipFailureLog: true });
            return { ...saved, ...(executorFailure ? { parentExecutorFailed: executorFailure } : {}), ...(failureLogError ? { failureLogError } : {}) };
          });
        };
        return stopped ? await this.lease(row.node, row.targets, check) : await check();
      } catch (error) { row.statusQueryError = String(error.code || error.message); }
      return row;
    }
    if (isFastDeleteRow(row)) {
      if ((row.controlSpec || row.localControlSpec) && this.busy.has(row.token))
        return { ...row, statusQueryError: "CLEANUP_START_IN_PROGRESS" };
      if (row.localControlSpec && row.batchExecuting) {
        try {
          const entries = row.targets.filter(target => !target.missing).map(target => ({ relativePath: target.relativePath,
            type: target.type, device: target.device, inode: target.inode }));
          const proof = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
            action: "local-fast-observe", operationId: row.operationId, cleanupDigest: row.digest,
            controlRootIdentity: row.controlRootIdentity, entries });
          if (hash(proof.rootIdentity) !== hash(row.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
          if (proof.state === "completed" && proof.executor?.dead === true && proof.executor.exitCode === 0
              && Array.isArray(proof.verification?.targets) && proof.verification.targets.length === entries.length
              && proof.verification.targets.every((item, index) => item.relativePath === entries[index].relativePath && item.status === "gone")) {
            const indexes = row.targets.map((_, index) => index).filter(index => !row.targets[index].missing);
            if (row.targetChangedAfterExit || indexes.some(index => row.targets[index].isolationName)) {
              let verified;
              try { verified = await this.fastVerify(row, indexes); }
              catch (error) { return { ...row, batchExecuting: false, settlementPending: true,
                batchReceipt: { operationId: row.operationId, action: "delete-fast", phase: "completed", exitCode: 0 }, statusQueryError: String(error?.code || error?.message || error) }; }
              if (indexes.some(index => verified[index]?.ok === true && ["present", "replaced"].includes(verified[index].status))) {
                if (row.humanReviewGroup) this.stopHumanReviewBackend(row);
                await this.withLedgerWrite(row.token, async () => {
                  const fresh = await this.read(row.token, row.consumerRoot);
                  if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting) fail("CLEANUP_INPUT_CHANGED");
                  fresh.reviewInvalidated = true; fresh.targetChangedAfterExit = true; await this.save(fresh, { skipFailureLog: true });
                });
              }
              if (!indexes.every(index => verified[index]?.ok === true && verified[index].state === "completed" && verified[index].status === "gone"))
                return { ...row, batchExecuting: false, settlementPending: true,
                  batchReceipt: { operationId: row.operationId, action: "delete-fast", phase: "completed", exitCode: 0 },
                  statusQueryError: indexes.map(index => verified[index]?.queryError).find(Boolean) || "CLEANUP_NOT_VERIFIED" };
            }
            const invalidated = await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting) fail("CLEANUP_INPUT_CHANGED");
              fresh.batchExecuting = false;
              fresh.states = fresh.targets.map(target => target.missing ? "absent" : "completed");
              fresh.batchReceipt = { operationId: fresh.operationId, action: "delete-fast", phase: "completed", exitCode: 0 };
              fresh.observations = fresh.targets.map(target => target.missing ? { state: "absent" } : { state: "completed", status: "gone" });
              await this.save(fresh, { skipFailureLog: true });
              return fresh.targetChangedAfterExit === true;
            });
            if (invalidated) return { ...await this.read(row.token, row.consumerRoot), statusQueryError: "CLEANUP_REVIEW_INVALIDATED_PENDING" };
            if (row.humanReviewGroup) this.noteHumanReviewBackendStarted(row);
            await this.resolvePending?.(row.token + ":batch");
            return this.read(row.token, row.consumerRoot);
          }
          const changedAfterExit = proof.executor?.dead === true && proof.executor.exitCode === 0
            && Array.isArray(proof.verification?.targets) && proof.verification.targets.length === entries.length
            && proof.verification.targets.every((item, index) => item.relativePath === entries[index].relativePath && ["gone", "present", "replaced"].includes(item.status))
            && proof.verification.targets.some(item => item.status !== "gone");
          if (proof.executor?.dead === true && Number.isInteger(proof.executor.exitCode) && (proof.executor.exitCode !== 0 || changedAfterExit)) {
            if (row.humanReviewGroup) this.stopHumanReviewBackend(row);
            const failure = changedAfterExit ? null : { code: "LOCAL_EXECUTOR_FAILED",
              exitCode: proof.executor.exitCode, endProof: "local_managed_exit" };
            const failureLogError = failure ? await this.preserveExecutionFailure(row, failure) : undefined;
            await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting) fail("CLEANUP_INPUT_CHANGED");
              fresh.batchExecuting = false;
              if (failure) { fresh.batchExecutorFailed = failure; if (failureLogError) fresh.failureLogError = true; else fresh.failureReported = true; }
              else { fresh.reviewInvalidated = true; fresh.targetChangedAfterExit = true; fresh.batchReceipt = { operationId: fresh.operationId, action: "delete-fast", phase: "completed", exitCode: 0 }; }
              fresh.states = fresh.targets.map(target => target.missing ? "absent" : "unknown");
              await this.save(fresh, { skipFailureLog: true });
            });
            if (!changedAfterExit) await this.resolvePending?.(row.token + ":batch");
            return this.read(row.token, row.consumerRoot);
          }
          return { ...row, statusQueryError: "CLEANUP_EXECUTOR_UNKNOWN" };
        } catch (error) { return { ...row, statusQueryError: String(error.code || error.message) }; }
      }
      if (row.controlSpec && row.batchExecuting) {
        try {
          const entries = row.targets.filter(target => !target.missing).map(target => ({ relativePath: target.relativePath,
            type: target.type, device: target.device, inode: target.inode }));
          const proof = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
            action: "managed-fast-observe", operationId: row.operationId, controlRootIdentity: row.controlRootIdentity, entries,
            ...(row.managedExecutor ? { expectedExecutor: row.managedExecutor } : {}) });
          if (hash(proof.rootIdentity) !== hash(row.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
          if (proof.executor) {
            const binding = managedExecutorBinding(proof.executor);
            if (row.managedExecutor && hash(binding) !== hash(row.managedExecutor)) fail("CLEANUP_WINDOW_BINDING_UNVERIFIED");
            if (!row.managedExecutor) await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting
                  || fresh.managedExecutor && hash(fresh.managedExecutor) !== hash(binding)) fail("CLEANUP_INPUT_CHANGED");
              fresh.managedExecutor = binding;
              await this.save(fresh, { skipFailureLog: true });
            });
          }
          if (proof.state === "completed" && proof.executor?.dead === true && proof.executor.exitCode === 0
            && Array.isArray(proof.verification?.targets) && proof.verification.targets.length === entries.length
            && proof.verification.targets.every((item, index) => item.relativePath === entries[index].relativePath && item.status === "gone")) {
            const indexes = row.targets.map((_, index) => index).filter(index => !row.targets[index].missing);
            if (row.targetChangedAfterExit || indexes.some(index => row.targets[index].isolationName)) {
              let verified;
              try { verified = await this.fastVerify(row, indexes); }
              catch (error) { return { ...row, batchExecuting: false, settlementPending: true,
                batchReceipt: { operationId: row.operationId, action: "delete-fast", phase: "completed", exitCode: 0 }, statusQueryError: String(error?.code || error?.message || error) }; }
              if (indexes.some(index => verified[index]?.ok === true && ["present", "replaced"].includes(verified[index].status))) {
                if (row.humanReviewGroup) this.stopHumanReviewBackend(row);
                await this.withLedgerWrite(row.token, async () => {
                  const fresh = await this.read(row.token, row.consumerRoot);
                  if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting) fail("CLEANUP_INPUT_CHANGED");
                  fresh.reviewInvalidated = true; fresh.targetChangedAfterExit = true; await this.save(fresh, { skipFailureLog: true });
                });
              }
              if (!indexes.every(index => verified[index]?.ok === true && verified[index].state === "completed" && verified[index].status === "gone"))
                return { ...row, batchExecuting: false, settlementPending: true,
                  batchReceipt: { operationId: row.operationId, action: "delete-fast", phase: "completed", exitCode: 0 },
                  statusQueryError: indexes.map(index => verified[index]?.queryError).find(Boolean) || "CLEANUP_NOT_VERIFIED" };
            }
            const invalidated = await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting) fail("CLEANUP_INPUT_CHANGED");
              fresh.batchExecuting = false;
              fresh.states = fresh.targets.map(target => target.missing ? "absent" : "completed");
              fresh.batchReceipt = { operationId: fresh.operationId, action: "delete-fast", phase: "completed", exitCode: 0 };
              fresh.observations = fresh.targets.map(target => target.missing ? { state: "absent" } : { state: "completed", status: "gone" });
              await this.save(fresh, { skipFailureLog: true });
              return fresh.targetChangedAfterExit === true;
            });
            if (invalidated) return { ...await this.read(row.token, row.consumerRoot), statusQueryError: "CLEANUP_REVIEW_INVALIDATED_PENDING" };
            if (row.humanReviewGroup) this.noteHumanReviewBackendStarted(row);
            await this.resolvePending?.(row.token + ":batch");
            return this.read(row.token, row.consumerRoot);
          }
          const changedAfterExit = proof.executor?.dead === true && proof.executor.exitCode === 0
            && Array.isArray(proof.verification?.targets) && proof.verification.targets.length === entries.length
            && proof.verification.targets.every((item, index) => item.relativePath === entries[index].relativePath && ["gone", "present", "replaced"].includes(item.status))
            && proof.verification.targets.some(item => item.status !== "gone");
          if (proof.executor?.dead === true && proof.executor.exitCode === 0 && !changedAfterExit)
            return { ...row, statusQueryError: String(proof.verificationError?.code || "CLEANUP_NOT_VERIFIED") };
          if (proof.executor?.dead === true && Number.isInteger(proof.executor.exitCode)) {
            if (row.humanReviewGroup) this.stopHumanReviewBackend(row);
            const failure = changedAfterExit ? null : { code: String(proof.executionError?.code || "REMOTE_EXECUTOR_FAILED"), exitCode: proof.executor.exitCode, endProof: "remote_window_exit",
              ...(proof.executionError?.mutationStarted === false ? { mutationStarted: false } : {}),
              ...(proof.verificationError ? { verificationError: proof.verificationError } : {}),
              ...(typeof proof.executorOutput === "string" ? { executorOutput: proof.executorOutput } : {}),
              ...(proof.executorOutputError ? { executorOutputError: proof.executorOutputError } : {}) };
            const failureLogError = failure ? await this.preserveExecutionFailure(row, failure) : undefined;
            await this.withLedgerWrite(row.token, async () => {
              const fresh = await this.read(row.token, row.consumerRoot);
              if (fresh.digest !== row.digest || fresh.operationId !== row.operationId || !fresh.batchExecuting) fail("CLEANUP_INPUT_CHANGED");
              fresh.batchExecuting = false;
              if (failure) { fresh.batchExecutorFailed = failure; if (failureLogError) fresh.failureLogError = true; else fresh.failureReported = true; }
              else { fresh.reviewInvalidated = true; fresh.targetChangedAfterExit = true; fresh.batchReceipt = { operationId: fresh.operationId, action: "delete-fast", phase: "completed", exitCode: 0 }; }
              fresh.states = fresh.targets.map(target => target.missing ? "absent" : "unknown");
              await this.save(fresh, { skipFailureLog: true });
            });
            if (!changedAfterExit) await this.resolvePending?.(row.token + ":batch");
            return this.read(row.token, row.consumerRoot);
          }
          return { ...row, statusQueryError: proof.state === "executing" ? undefined : "CLEANUP_EXECUTOR_UNKNOWN" };
        } catch (error) { return { ...row, statusQueryError: String(error.code || error.message) }; }
      }
      if (this.reservePending) {
        const stoppedBatch = row.batchExecutorFailed && row.batchExecuting === false && fastExitKnown(row);
        if (stoppedBatch) {
          try { await this.resolvePending(row.token + ":batch"); }
          catch (error) { const fresh = await this.read(params.token, params.consumerRoot); fresh.statusQueryError = error.code || error.message; return fresh; }
        }
        const indexes = row.targets.map((_, i) => i).filter(i => !row.targets[i].missing && row.states[i] !== "absent");
        let proofs;
        try { proofs = await this.fastVerify(row, indexes); }
        catch (error) { const fresh = await this.read(params.token, params.consumerRoot); fresh.statusQueryError = error.code || error.message; return fresh; }
        // Do not save a read-only observation over a concurrent execution receipt.
        const fresh = await this.read(params.token, params.consumerRoot);
        delete fresh.statusQueryError;
        fresh.observations = fresh.observations || [];
        const changedAfterCompletion = fresh.batchExecuting === false && !fresh.batchExecutorFailed
          && fresh.batchReceipt?.exitCode === 0 && fastExitKnown(fresh)
          && indexes.every(i => proofs[i]?.ok === true && ["gone", "present", "replaced"].includes(proofs[i].status)
            && (proofs[i].isolationStatus === undefined || proofs[i].isolationStatus === "gone"))
          && (fresh.targetChangedAfterExit === true || indexes.some(i => proofs[i]?.ok === true && ["present", "replaced"].includes(proofs[i].status)));
        if (changedAfterCompletion) {
          if (fresh.humanReviewGroup) this.stopHumanReviewBackend(fresh);
          const final = await this.withLedgerWrite(row.token, async () => {
            const current = await this.read(params.token, params.consumerRoot);
            if (current.digest !== row.digest || current.operationId !== row.operationId || current.batchExecuting !== false
                || current.batchExecutorFailed || current.batchReceipt?.exitCode !== 0 || !fastExitKnown(current)
                || current.targetChangedAfterExit !== fresh.targetChangedAfterExit
                || hash(current.targets) !== hash(row.targets)) fail("CLEANUP_INPUT_CHANGED");
            const terminal = { token: current.token, digest: current.digest, operationId: current.operationId, consumerRoot: current.consumerRoot,
              node: completedNode(current.node), rootIdentity: current.rootIdentity, action: "delete", authorizationMode: "confirmed_paths",
              confirmations: 2, batchExecuting: false, finalized: true, reviewInvalidated: true, targetChanged: true, reason: "SOURCE_RECREATED_OR_CHANGED",
              ...(current.humanReviewGroup?.id ? { reviewId: current.humanReviewGroup.id } : {}),
              batchReceipt: { operationId: current.operationId, action: "delete-fast", phase: "completed", exitCode: 0 } };
            await this.save(this.inheritLedgerBaseline(terminal, current), { skipFailureLog: true });
            return terminal;
          });
          await this.resolvePending?.(row.token + ":batch");
          return final;
        }
        const retire = [];
        const changedBeforeSend = row.confirmations > 0 && !row.batchExecuting && !row.batchReceipt && !row.batchExecutorFailed
          && row.states.every(state => state === "pending" || state === "absent")
          && indexes.some(i => proofs[i]?.ok === true && ["gone", "replaced"].includes(proofs[i].status));
        if (changedBeforeSend) {
          return this.withLedgerWrite(row.token, async () => {
          const current = await this.read(params.token, params.consumerRoot);
          if (this.busy.has(row.token) || current.digest !== row.digest || current.operationId !== row.operationId
              || current.batchExecuting || current.batchReceipt || current.batchExecutorFailed
              || hash(current.targets) !== hash(row.targets) || hash(current.states) !== hash(row.states)) fail("CLEANUP_INPUT_CHANGED");
          current.reviewInvalidated = true;
          await this.save(current, { skipFailureLog: true });
          return { ...current, statusQueryError: "PREVIEW_CHANGED_OR_OUTCOME_UNKNOWN" };
          });
        }
        for (const i of indexes) {
          const proof = proofs[i];
          if (proof.ok === false) fresh.statusQueryError ||= proof.queryError;
          if (proof.status === "missing" || proof.isolationStatus === "missing") fresh.statusQueryError ||= "OBSERVATION_MISSING";
          const stopped = row.batchExecuting === false && fresh.batchExecuting === false && Boolean(row.batchExecutorFailed) && Boolean(fresh.batchExecutorFailed)
            && fastExitKnown(row) && fastExitKnown(fresh);
          const uncertain = (fresh.batchExecuting || proof.state === "completed" && (fresh.states[i] !== "completed" || !fastExitKnown(fresh)))
            && !(stopped && proof.state === "completed");
          fresh.observations[i] = uncertain ? { ...proof, state: "unknown" } : proof;
          if (uncertain) fresh.states[i] = "unknown";
          else if (proof.state !== "completed") fresh.states[i] = proof.state;
          else if (stopped && proof.ok === true && proof.status === "gone") retire.push(i);
        }
        if (retire.length) {
          const failureLogError = row.failureLogError ? "清理执行器原始失败记录未写入操作日志。"
            : row.failureReported ? undefined : await this.preserveExecutionFailure(row, row.batchExecutorFailed);
          let supplementalLogError;
          for (const [index, error] of Object.entries(row.executionErrors || {})) {
            if (row.executionErrorsLogged?.[index]) continue;
            if (typeof error?.message !== "string" && typeof error?.executorOutput !== "string") continue;
            const logError = await this.preserveExecutionFailure(row, error);
            supplementalLogError ||= logError;
          }
          return this.withLedgerWrite(row.token, async () => {
          const retiredIndexes = new Set(retire);
          const current = await this.read(params.token, params.consumerRoot);
          if (this.busy.has(row.token) || current.digest !== row.digest || current.operationId !== row.operationId
              || current.batchExecuting !== row.batchExecuting || hash(current.batchExecutorFailed) !== hash(row.batchExecutorFailed)
              || hash(current.executionErrors || {}) !== hash(row.executionErrors || {})
              || hash(current.executionErrorsLogged || {}) !== hash(row.executionErrorsLogged || {}))
            fail("CLEANUP_INPUT_CHANGED");
          current.observations ||= [];
          for (const i of retire) {
            if (current.targets[i]?.retiredAbsent === true) continue;
            if (hash(current.targets[i]) !== hash(row.targets[i])) fail("CLEANUP_INPUT_CHANGED");
            current.targets[i] = { missing: true, retiredAbsent: true };
            current.states[i] = "completed";
            current.observations[i] = { ok: true, state: "completed", status: "gone" };
          }
          const failure = current.batchExecutorFailed;
          current.batchExecutorFailed = compactExecutorFailure(failure);
          if (failureLogError || supplementalLogError) current.failureLogError = true;
          else current.failureReported = true;
          current.retiredAfterFailure = true;
          delete current.targetDigests;
          delete current.registryReview;
          delete current.controlSpec;
          delete current.localControlSpec;
          delete current.humanReviewGroup;
          if (current.executionErrors) current.executionErrors = Object.fromEntries(Object.entries(current.executionErrors)
            .map(([index, error]) => [index, compactExecutorFailure(error)]));
          await this.save(current, { skipFailureLog: true });
          // Preserve fresh answers for unresolved entries in this response only.
          for (const i of indexes) if (!retiredIndexes.has(i)) {
            current.observations[i] = fresh.observations[i];
            current.states[i] = fresh.states[i];
          }
          if (fresh.statusQueryError) current.statusQueryError = fresh.statusQueryError;
          current.batchExecutorFailed = failure;
          if (failureLogError || supplementalLogError) current.failureLogError = failureLogError || supplementalLogError;
          return current;
          });
        }
        return fresh;
      }
      // Batched active queries refresh the whole selection in bounded
      // read-only RPCs (fastVerify chunks by expanded entries), never per file.
      const indexes = row.targets.map((_, i) => i).filter(i => !row.targets[i].missing && row.states[i] !== "absent");
      const uncertainBatch = Boolean(this.reservePending && row.batchExecuting);
      delete row.statusQueryError; // a stale round's error must not outlive a fresh successful round
      try {
        const proofs = await this.fastVerify(row, indexes);
        if (row.batchExecuting === false && fastExitKnown(row)
            && indexes.every(i => proofs[i]?.ok === true && ["gone", "present", "replaced"].includes(proofs[i].status)
              && (proofs[i].isolationStatus === undefined || proofs[i].isolationStatus === "gone"))
            && indexes.some(i => ["present", "replaced"].includes(proofs[i].status))) {
          row.reviewInvalidated = true;
          if (row.humanReviewGroup) this.stopHumanReviewBackend(row);
        }
        row.observations = row.observations || [];
        let queryError;
        for (const i of indexes) {
          const proof = proofs[i];
          if (proof.ok === false) queryError ||= proof.queryError;
          // A short or failed current query is unknown; an older observation
          // cannot establish present absence or authorize settlement.
          if (proof.status === "missing" || proof.isolationStatus === "missing") queryError ||= "OBSERVATION_MISSING";
          const exitUnverified = proof.state === "completed" && !fastExitKnown(row);
          row.observations[i] = uncertainBatch || exitUnverified ? { ...proof, state: "unknown",
            ...(exitUnverified ? { code: "CLEANUP_EXECUTOR_OUTCOME_UNKNOWN" } : {}) } : proof;
          row.states[i] = proof.state === "completed" && !uncertainBatch && !exitUnverified ? "completed" : proof.state === "pending" && row.states[i] === "pending" ? "pending" : "unknown";
        }
        if (queryError) row.statusQueryError = queryError;
        // An active query that accounts for every entry resolves a lost receipt;
        // the resolved truth is persisted so a later rerun sees alreadyCompleted.
        if (!uncertainBatch && row.batchExecuting && row.targets.every((target, i) => target.missing || row.states[i] === "completed")) row.batchExecuting = false;
        await this.save(row);
      } catch (error) { row.statusQueryError = error.code || error.message; }
      return row;
    }
    if (row.observationMode) {
      row.observations = [];
      const progress = [];
      for (let index = 0; index < row.targets.length; index++) {
        try {
          const proof = this.requireExecutorEnd(await this.observe(row, index), row, index);
          row.observations.push(proof);
          // r108 accounting (mirrors the batched fast-delete rules): completed is reached
          // only through a completed proof, and missing or degraded evidence can never
          // erase an already-persisted completion.
          if (row.action === "delete" && row.states[index] === "completed" && proof.state !== "completed") {
            row.states[index] = "unknown";
            row.statusQueryError ||= proof.code || "CLEANUP_NOT_VERIFIED";
          } else if (!(row.states[index] === "completed" && proof.state !== "completed"))
            row.states[index] = proof.state === "pending" && ["executing", "unknown"].includes(row.states[index]) ? "unknown" : proof.state;
          if (proof.executorStopped === true || proof.state === "completed" && !proof.finalizePending && (!proof.executor || proof.executor.dead))
            await this.resolvePending?.(row.token + ":" + index);
        } catch(error) {
          row.observations.push({ state: "unknown", queryError: error.message });
          if (row.action === "delete" || row.states[index] !== "completed") row.states[index] = "unknown";
          if (row.action === "delete") row.statusQueryError ||= String(error.code || error.message || error);
        }
        progress.push({ index, state: row.states[index] });
      }
      // The ledger is durable after every full status round: a reader that never
      // calls status (or a later background-delete admission) sees the same truth.
      // r110: merged per-index against the current row (completed is sticky there too),
      // so a slow round cannot erase completions or lifecycle written mid-round.
      await this.persistObservationProgress(row, progress, row.observations);
    }
    return row;
  }
  /** Settle an already-authorized receipt before coordinator preflight. Never starts a new move. */
  async settle(params) {
    const row = await this.read(params.token, params.consumerRoot, typeof params.digest === "string" ? params.digest : undefined), index = params.index;
    if (row.finalized === true || row.isolatedFinalized === true) fail("CLEANUP_ALREADY_FINALIZED", "请求已结束；当前路径须重新主动查询。");
    const target = row.targets[index];
    if (params.digest !== row.digest || !Number.isInteger(index) || !target || row.confirmations !== (row.action === "delete" ? 2 : 1)) fail("CONFIRM_REQUIRED");
    if (isFastDeleteRow(row)) {
      const proof = await this.fastVerify(row, index);
      const fresh = await this.read(params.token, params.consumerRoot, typeof params.digest === "string" ? params.digest : undefined);
      return fresh.batchExecuting || proof.state === "completed" && (fresh.states[index] !== "completed" || !fastExitKnown(fresh)) ? { ...proof, state: "unknown" } : proof;
    }
    if (row.observationMode) {
      const proof = this.requireExecutorEnd(await this.observe(row, index), row, index);
      if (proof.executorStopped === true) await this.resolvePending?.(row.token + ":" + index);
      return proof;
    }
    if (row.action === "delete") fail("DELETE_RECEIPT_UNCERTAIN");
    if (this.busy.has(row.token)) fail("OPERATION_BUSY");
    this.busy.add(row.token);
    const wasExecuting = row.states[index] === "executing";
    try {
      const run = async () => {
        if (!this.reservePending) await this.activity(row.node);
        if (row.states[index] === "completed") { await this.verify(params); return { ok: true, state: "completed", receipt: row.receipts[index] }; }
        if (!["pending", "executing"].includes(row.states[index])) fail("RECEIPT_UNVERIFIED");
        const request = { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity, operationId: row.operationId, target };
        if (row.states[index] === "executing") {
          try {
            const settled = await this.checked({ ...request, action: "settle", settledAction: row.action });
            row.states[index] = "completed"; (row.receipts ||= {})[index] = settled.receipt; await this.save(row);
            return { ok: true, state: "completed", receipt: settled.receipt };
          } catch (error) { if (error.code !== "SOURCE_RECREATED_OR_NOT_MOVED") throw error; }
        }
        const unchanged = await this.checked({ ...request, action: "inspect", archived: row.action === "restore",
          ...(row.action === "isolate" ? { isolate: true } : {}) });
        if (unchanged.target.fingerprint !== target.fingerprint || hash(unchanged.rootIdentity) !== hash(row.rootIdentity)) fail("SOURCE_RECREATED_OR_CHANGED");
        row.states[index] = "pending"; await this.save(row); return { ok: true, state: "pending" };
      };
      if (!this.reservePending) return await this.lease(row.node, row.targets, run);
      const result = await run();
      if (wasExecuting && ["completed", "pending"].includes(result.state)) await this.resolvePending(row.token + ":" + index);
      return result;
    } finally { this.busy.delete(row.token); }
  }
  /** 0.2.111 background permanent deletion of ONE registered isolation token.
   * Wire contract (verbatim, published by SE 0.5.414): method
   * files.cleanup.isolatedMaintenanceDelete, params exactly
   * { token, digest, targets: [{ index, relativePath, destination }] },
   * answer { ok, state, operationId } where state is "accepted" |
   * "already_accepted" | "failed" — accepted is deliberately NEVER worded as
   * "deleted", and any other value is the caller's unknown channel. The
   * caller bindings are a cross-check ONLY: each must equal the ledger target
   * at that index exactly; they never contribute a path to delete and a
   * replaced or extended destination is refused (TARGET_BINDINGS_MISMATCH).
   * The delete set is derived exclusively from THIS ledger row's registered
   * destinations. No consumerRoot arrives with this call: without it the row
   * is located in THIS plugin process's ledger only and the frozen digest
   * must match byte-for-byte; a non-resident record fails as PREVIEW_EXPIRED
   * instead of ever guessing an owner by scanning, and those rows keep the
   * manual two-confirmation chain. */
  async scheduleConfirmedIsolationParents(token, consumerRoot) {
    if (!token) return;
    try {
      const parent = await this.read(token, consumerRoot);
      if (!parent.isolationParentCleanup || !parent.includeIsolatedArtifacts || parent.confirmations !== 2
          || parent.isolationParentsCompleted || parent.parentOutcome || this.busy.has(token)) return;
      const snapshot = this.previews.get(parent.artifactSnapshotToken);
      if (!snapshot || snapshot.digest !== parent.artifactSnapshotDigest || snapshot.consumerRoot !== consumerRoot
          || Date.now() > snapshot.expiresAt && !this.hasLiveHumanReview(parent)) fail("PREVIEW_EXPIRED");
      for (const sourceToken of parent.sourceIsolationTokens) {
        const source = await this.read(sourceToken, consumerRoot);
        const completion = source.isolatedDelete, receipt = completion?.receipt;
        if (source.action !== "isolate" || completion?.executorFailure || !(hash(source.node) === hash(parent.node)
              || source.isolatedFinalized === true && hash(source.node) === hash(completedNode(parent.node)))
            || hash(source.rootIdentity) !== hash(parent.rootIdentity)
            || completion?.phase !== "completed" || !isolatedExitKnown(completion, source.node) || !((completion.operationId === source.operationId && completion.verifiedBy === "active_absence")
              || (receipt?.operationId === source.operationId && receipt.action === "delete-fast" && receipt.phase === "completed"))) return;
      }
      await this.executeIsolationParents(parent, { index: 0, digest: parent.digest });
    } catch (error) {
      if (error?.code === "OPERATION_BUSY") return;
      await this.withLedgerWrite(token, async () => {
        const fresh = await this.read(token, consumerRoot);
        if (!fresh.isolationParentsCompleted && !fresh.parentOutcome && !this.busy.has(token)) {
          fresh.parentScheduleError = String(error?.code || error?.message || error);
          await this.save(fresh, { skipFailureLog: true });
        }
      });
    }
  }
  queueConfirmedIsolationParents(token, consumerRoot, knownParent) {
    if (!token) return;
    return (async () => {
      const anchor = knownParent || await this.read(token, consumerRoot);
      if (!this.hasLiveHumanReview(anchor)) return;
      const review = this.humanReviews.get(anchor.humanReviewGroup.id);
      const backend = review.backendKeys.get(anchor.token);
      if (!backend || review.stoppedBackends.has(backend)) return;
      review.parentScheduling ||= new Set();
      review.parentSchedulingAgain ||= new Set();
      if (review.parentScheduling.has(backend)) { review.parentSchedulingAgain.add(backend); return; }
      review.parentScheduling.add(backend);
      try {
        const parents = [];
        for (const member of review.members) {
          if (review.backendKeys.get(member.token) !== backend) continue;
          const parent = await this.read(member.token, member.consumerRoot, member.digest);
          if (!parent.isolationParentCleanup || !parent.includeIsolatedArtifacts) continue;
          if (parent.parentExecutorFailed) return;
          if (parent.isolationParentsCompleted) continue;
          if (!this.hasLiveHumanReview(parent) || parent.parentOutcome || parent.parentExecutorFailed) return;
          parents.push(parent);
        }
        // A parent must not race another reviewed artifact on the same backend.
        // Check every source first; a later completion event resumes this drain.
        for (const parent of parents) for (const sourceToken of parent.sourceIsolationTokens) {
          const source = await this.read(sourceToken, parent.consumerRoot);
          const completion = source.isolatedDelete, receipt = completion?.receipt;
          if (completion?.executorFailure || completion?.phase !== "completed" || !isolatedExitKnown(completion, source.node)
              || !((completion.operationId === source.operationId && completion.verifiedBy === "active_absence")
                || (receipt?.operationId === source.operationId && receipt.action === "delete-fast" && receipt.phase === "completed"))) return;
        }
        for (const parent of parents) {
          const snapshot = this.previews.get(parent.artifactSnapshotToken);
          if (!snapshot || snapshot.digest !== parent.artifactSnapshotDigest || !this.hasLiveHumanReview(parent)) return;
          const targets = snapshot.targets.filter(target => !target.missing);
          for (let offset = 0; offset < targets.length; offset += FAST_VERIFY_BATCH_LIMIT) {
            const entries = targets.slice(offset, offset + FAST_VERIFY_BATCH_LIMIT).map(target => ({ relativePath: target.relativePath,
              type: target.type, device: target.device, inode: target.inode }));
            const proof = await this.checkedForRow(parent, { node: parent.node, root: parent.node.root, rootIdentity: parent.rootIdentity,
              action: "batch-verify", authorizationMode: "confirmed_paths", entries });
            if (hash(proof.rootIdentity) !== hash(parent.rootIdentity) || !Array.isArray(proof.targets) || proof.targets.length !== entries.length
                || proof.targets.some((item, index) => item.relativePath !== entries[index].relativePath || item.status !== "replaced" && item.type !== entries[index].type
                  || !["gone", "present", "replaced"].includes(item.status))) fail("CLEANUP_OBSERVATION_UNKNOWN");
            if (proof.targets.some(item => item.status !== "gone")) {
              this.stopHumanReviewBackend(parent);
              fail("PREVIEW_CHANGED", "隔离目标已变化，原审核失效，请重新预览。");
            }
          }
        }
        for (const parent of parents) {
          if (!this.hasLiveHumanReview(parent) || review.stoppedBackends.has(backend)) return;
          await this.scheduleConfirmedIsolationParents(parent.token, parent.consumerRoot);
          const current = await this.read(parent.token, parent.consumerRoot, parent.digest);
          // A running or uncertain executor is only resumed by an actual status observation.
          if (!current.isolationParentsCompleted || current.parentExecutorFailed) return;
        }
      } finally {
        review.parentScheduling.delete(backend);
        if (review.parentSchedulingAgain.delete(backend)) this.queueConfirmedIsolationParents(token, consumerRoot, anchor);
      }
    })().catch(async error => {
      try {
        await this.withLedgerWrite(token, async () => {
          const parent = await this.read(token, consumerRoot);
          if (!parent.isolationParentsCompleted && !parent.parentOutcome && !this.busy.has(token)) {
            parent.parentScheduleError = String(error?.code || error?.message || error);
            await this.save(parent, { skipFailureLog: true });
          }
        });
      } catch (writeError) { console.error("空目录清理调度状态无法记录：", writeError, error); }
    });
  }
  async isolatedMaintenanceDelete(params, onAccepted, observationOnly = false) {
    let row;
    if (params.consumerRoot === undefined) {
      if (!/^[a-f0-9]{48}$/.test(String(params.token))) fail("INVALID_TOKEN");
      const memory = this.previews.get(String(params.token));
      if (!memory) fail("PREVIEW_EXPIRED", undefined, { reason: "隔离 token 不在当前插件进程台账中，后台删除不猜测归属，请走两次确认人工审核链" });
      row = await this.read(params.token, memory.consumerRoot, typeof params.digest === "string" ? params.digest : undefined);
    } else {
      row = await this.read(params.token, params.consumerRoot, typeof params.digest === "string" ? params.digest : undefined);
    }
    if (typeof params.digest !== "string" || params.digest !== row.digest) fail("CONFIRM_REQUIRED", undefined, { reason: "后台删除必须绑定该隔离 token 的冻结摘要" });
    if (row.action !== "isolate") fail("NOT_ISOLATION_TOKEN", "后台删除入口只接受已登记的隔离 token，永久删除的通用确认链不变");
    if (observationOnly && params.parentCleanupToken !== undefined && params.parentCleanupToken !== row.isolatedDelete?.parentCleanupToken)
      fail("HUMAN_REVIEW_IDENTITY_UNVERIFIED");
    if (row.isolatedFinalized === true && row.operationId && row.isolatedDelete?.phase === "completed"
        && row.isolatedDelete.operationId === row.operationId && row.isolatedDelete.verifiedBy === "active_absence"
        && isolatedExitKnown(row.isolatedDelete, row.node)) {
      if (this.busy.has(row.token)) fail("OPERATION_BUSY");
      await this.resolvePending?.(isolatedReservationKey(row.token, row.isolatedDelete));
      if (!observationOnly) this.queueConfirmedIsolationParents(row.isolatedDelete.parentCleanupToken, row.consumerRoot);
      if (row.isolatedDelete.executorFailure)
        return { ok: true, state: "failed", currentPathUnverified: true, operationId: row.operationId,
          executorFailure: copy(row.isolatedDelete.executorFailure), ...(row.failureLogError ? { failureLogError: true } : {}) };
      return { ok: true, state: "already_accepted", currentPathUnverified: true, operationId: row.operationId, isolatedDelete: copy(row.isolatedDelete) };
    }
    if (row.isolatedFinalized === true) fail("CLEANUP_NOT_VERIFIED");
    const observeManagedBranch = Boolean((row.controlSpec || row.localControlSpec) && ["accepted", "executing", "unknown"].includes(row.isolatedDelete?.phase)
      && (row.isolatedDelete.executorStopped === true || Array.isArray(row.isolatedDelete.managedEntries) && row.isolatedDelete.managedEntries.length));
    // Existing accepted requests may only be observed below. A new delete
    // requires a real, twice-confirmed review of the same isolated targets.
    const lifecycle = row.isolatedDelete;
    const reviewableFailure = Boolean(!observationOnly && isolatedReviewFailed(row, lifecycle) && params.parentCleanupToken
      && params.parentCleanupToken !== lifecycle.parentCleanupToken
      && !lifecycle.priorFailures?.some(previous => previous.parentCleanupToken === params.parentCleanupToken));
    if (lifecycle?.phase === "failed" && !reviewableFailure)
      fail("CONFIRM_REQUIRED", "原审核的隔离目标未通过执行前检查；请重新预览并完成两次确认。");
    const priorFailures = reviewableFailure ? [...(lifecycle.priorFailures || []),
      { operationId: lifecycle.operationId, parentCleanupToken: lifecycle.parentCleanupToken,
        ...compactExecutorFailure({ ...(lifecycle.error || { code: "CLEANUP_FAILED" }), endProof: lifecycle.endProof }) }] : lifecycle?.priorFailures || [];
    if (row.node.kind === "remote" && !row.node.sshBinding && !row.recoverySshBinding) {
      if (lifecycle && ["accepted", "executing", "unknown"].includes(lifecycle.phase)) fail("ORIGINAL_SSH_BINDING_UNVERIFIED");
      if (typeof this.resolveRecoverySshBinding !== "function" || typeof this.verifyRecoverySshBinding !== "function") fail("SSH_BINDING_UNVERIFIED");
      row.recoverySshBinding = await this.resolveRecoverySshBinding(row.node);
      await this.verifyRecoverySshBinding(row.node, row.recoverySshBinding);
    }
    let frozenArtifacts, reviewAnchor;
    if (reviewableFailure || !lifecycle || !["accepted", "executing", "unknown", "completed"].includes(lifecycle.phase)) {
      if (params.parentCleanupToken === undefined) fail("CONFIRM_REQUIRED");
      const parents = await this.read(params.parentCleanupToken, params.consumerRoot ?? row.consumerRoot);
      reviewAnchor = parents;
      const destinations = row.targets.filter(target => !target.missing).map(target => target.destination);
      if (!parents.isolationParentCleanup || !Number.isFinite(parents.expiresAt) || Date.now() > parents.expiresAt && !this.hasLiveHumanReview(parents)
          || !Array.isArray(parents.sourceIsolationTokens) || !parents.sourceIsolationTokens.includes(row.token) || parents.confirmations !== 2
          || !parents.includeIsolatedArtifacts || hash(parents.node) !== hash(row.node)
          || hash(parents.rootIdentity) !== hash(row.rootIdentity)
          || !Array.isArray(parents.destinations) || destinations.some(destination => !parents.destinations.includes(destination))) fail("CONFIRM_REQUIRED");
      await this.assertHumanReviewGroup(parents);
      frozenArtifacts = this.previews.get(parents.artifactSnapshotToken);
      if (!frozenArtifacts || frozenArtifacts.digest !== parents.artifactSnapshotDigest || Date.now() > frozenArtifacts.expiresAt && !this.hasLiveHumanReview(parents)
          || frozenArtifacts.consumerRoot !== row.consumerRoot || hash(frozenArtifacts.node) !== hash(row.node)
          || hash(frozenArtifacts.rootIdentity) !== hash(row.rootIdentity))
        fail("PREVIEW_EXPIRED", "确认快照不可用，请重新预览并确认。");
      for (const field of ["controlSpec", "localControlSpec"]) if (parents[field]) {
        if (row[field] && hash(row[field]) !== hash(parents[field])) fail("CONTROL_ROOT_CHANGED");
        row[field] = copy(parents[field]);
      }
      if (row.node.kind === "local" ? !row.localControlSpec : !row.controlSpec)
        fail("CONTROL_ROOT_UNVERIFIED", "隔离产物缺少独立控制根，未发送清理请求。");
    }
    // Caller bindings { index, relativePath, destination } are verified ONLY.
    if (params.targets !== undefined) {
      if (!Array.isArray(params.targets)) fail("INVALID_REQUEST");
      const claimed = new Set();
      for (const binding of params.targets) {
        if (!binding || !Number.isInteger(binding.index) || binding.index < 0 || binding.index >= row.targets.length
            || typeof binding.relativePath !== "string" || typeof binding.destination !== "string") fail("TARGET_BINDINGS_MISMATCH");
        const target = row.targets[binding.index];
        if (target.relativePath !== binding.relativePath || target.destination !== binding.destination) fail("TARGET_BINDINGS_MISMATCH");
        if (claimed.has(binding.index)) fail("TARGET_BINDINGS_MISMATCH");
        claimed.add(binding.index);
      }
    }
    if (this.busy.has(row.token)) return { ok: true, state: "already_accepted", operationId: row.operationId, settlementPending: true,
      reason: "同一 token 的后台删除正在进行中，不创建第二个删除执行器" };
    // The review freezes exact archive paths; old isolation records are hints,
    // while the live executor and current path identity remain authoritative.
    const derived = [];
    for (let index = 0; index < row.targets.length; index++) {
      const target = row.targets[index];
      if (target.missing) continue; // absent at preview: never isolated, nothing to delete
      if (typeof target.destination !== "string" || !/^clean_dir\/job-[a-f0-9]{48}\//.test(target.destination))
        fail("UNSAFE_DESTINATION", "隔离目标路径无效，拒绝后台删除");
      derived.push({ index, target });
    }
    if (!derived.length) fail("NOT_AN_EXECUTABLE_TARGET", "该隔离 token 没有已登记的可删除目标");
    const inspectSet = async (currentPaths = false) => {
      const inspected = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity, action: "batch-inspect", authorizationMode: "confirmed_paths",
        operationId: row.operationId, ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}),
        targets: derived.map(({ target }) => ({ relativePath: target.destination, type: target.type,
          ...(!reviewableFailure && !currentPaths ? { device: target.device, inode: target.inode } : {}) })) });
      if (hash(inspected.rootIdentity) !== hash(row.rootIdentity) || !Array.isArray(inspected.targets)
          || inspected.targets.length !== derived.length) fail("OBSERVATION_MISSING");
      return inspected;
    };
    const answersByKey = inspected => { const map = new Map();
      // type 只有 file/directory 两种取值，"路径 + 空格 + 类型" 的组合键是单射的，不会串号。
      for (const answer of inspected.targets) {
        const key = String(answer?.relativePath) + " " + String(answer?.type);
        if (map.has(key)) fail("DUPLICATE_ANSWER");
        map.set(key, answer);
      }
      return map; };
    // "accepted"/"already_accepted" both only ever mean "maintenance was
    // accepted" — never "deleted"; the internal phase and receipt hold the truth.
    if (lifecycle && lifecycle.phase === "completed") {
      const receipt = lifecycle.receipt;
      if (!(lifecycle.operationId === row.operationId && lifecycle.verifiedBy === "active_absence"
          || receipt?.operationId === row.operationId && receipt.action === "delete-fast" && receipt.phase === "completed"))
        fail("CLEANUP_NOT_VERIFIED");
      if (!isolatedExitKnown(lifecycle, row.node)) fail("CLEANUP_EXECUTOR_OUTCOME_UNKNOWN");
      const result = await this.lease(row.node, derived.map(({ target }) => ({ relativePath: target.destination })), async () => {
        const fresh = await this.read(row.token, row.consumerRoot, row.digest);
        if (fresh.operationId !== row.operationId || hash(fresh.isolatedDelete) !== hash(lifecycle)) fail("CLEANUP_NOT_VERIFIED");
        const inspected = await inspectSet(), answers = answersByKey(inspected);
        if (hash(inspected.rootIdentity) !== hash(row.rootIdentity) || !derived.every(({ target }) =>
            answers.get(target.destination + " " + target.type)?.missing === true)) fail("CLEANUP_NOT_VERIFIED");
        fresh.isolatedDelete = { phase: "completed", operationId: row.operationId, verifiedBy: "active_absence",
          ...(lifecycle.parentCleanupToken ? { parentCleanupToken: lifecycle.parentCleanupToken } : {}),
          ...(lifecycle.notStarted === true ? { notStarted: true } : {}),
          ...(Number.isInteger(lifecycle.executorExitCode) ? { executorExitCode: lifecycle.executorExitCode } : {}),
          ...(lifecycle.priorFailures?.length ? { priorFailures: lifecycle.priorFailures } : {}),
          ...(lifecycle.executorFailure ? { executorFailure: lifecycle.executorFailure } : {}),
          ...(lifecycle.failureLogError ? { failureLogError: true } : {}) };
        await this.saveIsolatedDelete(fresh, lifecycle);
        return lifecycle.executorFailure
          ? { ok: true, state: "failed", targetsAbsent: true, operationId: row.operationId, executorFailure: copy(lifecycle.executorFailure),
              ...(fresh.failureLogError ? { failureLogError: true } : {}) }
          : { ok: true, state: "already_accepted", operationId: row.operationId, isolatedDelete: copy(fresh.isolatedDelete) };
      });
      await this.resolvePending?.(isolatedReservationKey(row.token, lifecycle));
      if (!observationOnly) this.queueConfirmedIsolationParents(params.parentCleanupToken || lifecycle.parentCleanupToken, row.consumerRoot);
      return result;
    }
    if (lifecycle && !reviewableFailure && ["accepted", "executing", "unknown"].includes(lifecycle.phase)) {
      if ((row.controlSpec || row.localControlSpec) && !isolatedExitKnown(lifecycle, row.node) && Array.isArray(lifecycle.managedEntries) && lifecycle.managedEntries.length) {
        const proof = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
          action: row.controlSpec ? "managed-fast-observe" : "local-fast-observe", operationId: row.operationId, controlRootIdentity: lifecycle.controlRootIdentity,
          ...(row.localControlSpec ? { cleanupDigest: row.digest } : {}),
          ...(lifecycle.reviewInstance ? { reviewInstance: lifecycle.reviewInstance } : {}),
          entries: lifecycle.managedEntries, ...(lifecycle.managedExecutor ? { expectedExecutor: lifecycle.managedExecutor } : {}) });
        if (hash(proof.rootIdentity) !== hash(row.rootIdentity)) fail("ROOT_IDENTITY_CHANGED");
        if (proof.executor && row.controlSpec) {
          const binding = managedExecutorBinding(proof.executor);
          if (lifecycle.managedExecutor && hash(binding) !== hash(lifecycle.managedExecutor)) fail("CLEANUP_WINDOW_BINDING_UNVERIFIED");
          if (!lifecycle.managedExecutor) {
            row.isolatedDelete = { ...lifecycle, managedExecutor: binding };
            await this.saveIsolatedDelete(row, lifecycle);
            lifecycle.managedExecutor = binding;
          }
        }
        if (proof.executor?.dead === true && Number.isInteger(proof.executor.exitCode)) {
          let completed = proof.state === "completed" && proof.executor.exitCode === 0
            && proof.verification?.targets?.length === lifecycle.managedEntries.length
            && proof.verification.targets.every((item, i) => item.relativePath === lifecycle.managedEntries[i].relativePath && item.status === "gone");
          if (completed) {
            const inspected = await inspectSet(), answers = answersByKey(inspected);
            completed = hash(inspected.rootIdentity) === hash(row.rootIdentity) && derived.every(({ target }) =>
              answers.get(target.destination + " " + target.type)?.missing === true);
          }
          const changedAfterExit = !completed && proof.executor.exitCode === 0 && Array.isArray(proof.verification?.targets)
            && proof.verification.targets.length === lifecycle.managedEntries.length
            && proof.verification.targets.every((item, i) => item.relativePath === lifecycle.managedEntries[i].relativePath && ["gone", "present", "replaced"].includes(item.status))
            && proof.verification.targets.some(item => item.status !== "gone");
          if (!completed && proof.executor.exitCode === 0 && !changedAfterExit)
            return { ok: true, state: "unknown", operationId: row.operationId, isolatedDelete: copy(lifecycle),
              ...(proof.verificationError ? { queryError: copy(proof.verificationError) } : {}),
              reason: "清理窗口已退出，目标状态尚未核实；可继续查询，不会重复发送。" };
          {
            const fresh = { ...row };
            fresh.isolatedDelete = completed
              ? { capability: "isolationBackgroundDelete", protocol: 1, phase: "completed", operationId: row.operationId,
                  verifiedBy: "active_absence", executorExitCode: 0, parentCleanupToken: lifecycle.parentCleanupToken,
                  ...(lifecycle.priorFailures?.length ? { priorFailures: lifecycle.priorFailures } : {}) }
              : { ...lifecycle, phase: "unknown", executorStopped: true, endProof: row.localControlSpec ? "local_managed_exit" : "remote_window_exit",
                  error: { code: String(proof.executionError?.code || (changedAfterExit ? "TARGET_CHANGED_AFTER_EXIT" : row.localControlSpec ? "LOCAL_EXECUTOR_FAILED" : "REMOTE_EXECUTOR_FAILED")), exitCode: proof.executor.exitCode,
                    ...(proof.executionError?.mutationStarted === false ? { mutationStarted: false } : {}),
                    ...(proof.verificationError ? { verificationError: proof.verificationError } : {}),
                    ...(typeof proof.executorOutput === "string" ? { executorOutput: proof.executorOutput } : {}),
                    ...(proof.executorOutputError ? { executorOutputError: proof.executorOutputError } : {}) } };
            await this.saveIsolatedDelete(fresh, lifecycle);
          }
          let reviewedParent;
          if (lifecycle.parentCleanupToken && this.humanReviews.size) {
            const parent = await this.read(lifecycle.parentCleanupToken, row.consumerRoot);
            reviewedParent = parent;
            if (parent.humanReviewGroup) {
              if (completed) this.noteHumanReviewBackendStarted(parent);
              else this.stopHumanReviewBackend(parent);
            }
          }
          await this.resolvePending?.(isolatedReservationKey(row.token, lifecycle));
          if (!observationOnly && completed && (!observeManagedBranch || reviewedParent && this.hasLiveHumanReview(reviewedParent)))
            this.queueConfirmedIsolationParents(lifecycle.parentCleanupToken, row.consumerRoot);
          return { ok: true, state: completed ? "already_accepted" : "failed", operationId: row.operationId };
        }
        return { ok: true, state: "unknown", operationId: row.operationId, isolatedDelete: copy(lifecycle),
          ...(proof.state === "executing" ? { settlementPending: true } : {}),
          reason: proof.state === "executing" ? "清理窗口仍在运行。" : "清理窗口状态未知，不会重复发送。" };
      }
      if (lifecycle.phase === "unknown" && lifecycle.executorStopped === true && isolatedExitKnown(lifecycle, row.node)) {
        // The proven stopped executor may still own its durable reservation after a crash.
        // Release only this request, then hold the same exact range during fresh verification.
        await this.resolvePending?.(isolatedReservationKey(row.token, lifecycle));
        const recovered = await this.lease(row.node, derived.map(({ target }) => ({ relativePath: target.destination })), async () => {
          const fresh = await this.read(row.token, row.consumerRoot, row.digest);
          if (fresh.isolatedDelete?.phase !== "unknown" || fresh.isolatedDelete.executorStopped !== true
              || fresh.isolatedDelete.operationId !== row.operationId || fresh.isolatedDelete.endProof !== lifecycle.endProof
              || fresh.isolatedDelete.parentCleanupToken !== lifecycle.parentCleanupToken) fail("CLEANUP_NOT_VERIFIED");
          // A replaced destination must go through another frozen preview, not the old identity guard.
          const inspected = await inspectSet(true), answers = answersByKey(inspected);
          if (hash(inspected.rootIdentity) !== hash(row.rootIdentity)) fail("CLEANUP_NOT_VERIFIED");
          const absent = derived.filter(({ target }) => answers.get(target.destination + " " + target.type)?.missing === true);
          if (!derived.every(({ target }) => {
            const answer = answers.get(target.destination + " " + target.type);
            return answer?.missing === true || answer?.archived === true && answer.device !== undefined && answer.inode !== undefined;
          })) fail("CLEANUP_NOT_VERIFIED");
          if (!absent.length) {
            return { ok: true, state: "failed", operationId: fresh.operationId, isolatedDelete: copy(fresh.isolatedDelete) };
          }
          const failureLogError = fresh.failureLogError ? "清理执行器原始失败记录未写入操作日志。"
            : fresh.failureReported ? undefined : await this.preserveExecutionFailure(fresh, lifecycle.error);
          const complete = absent.length === derived.length;
          const absentPaths = new Set(absent.map(({ target }) => target.destination));
          fresh.isolatedDelete = complete ? { capability: "isolationBackgroundDelete", protocol: 1, phase: "completed",
            operationId: row.operationId, verifiedBy: "active_absence", ...(lifecycle.parentCleanupToken ? { parentCleanupToken: lifecycle.parentCleanupToken } : {}),
            ...(lifecycle.priorFailures?.length ? { priorFailures: lifecycle.priorFailures } : {}),
            ...(lifecycle.error ? { executorFailure: compactExecutorFailure({ ...lifecycle.error, endProof: lifecycle.endProof }) } : {}), ...(failureLogError ? { failureLogError: true } : {}) }
            : { ...lifecycle, ...(lifecycle.error ? { error: compactExecutorFailure(lifecycle.error) } : {}),
                ...(Array.isArray(lifecycle.managedEntries) ? { managedEntries: lifecycle.managedEntries.filter(entry => !absentPaths.has(entry.relativePath)) } : {}),
                ...(Array.isArray(lifecycle.targets) ? { targets: lifecycle.targets.filter(entry => !absentPaths.has(entry.destinationRelativePath)) } : {}),
                ...(Array.isArray(lifecycle.alreadyDeleted) ? { alreadyDeleted: [] } : {}) };
          if (failureLogError) fresh.failureLogError = true;
          await this.saveIsolatedDelete(fresh, lifecycle, absent.map(({ index, target }) => ({ index, destination: target.destination, type: target.type })));
          return { ok: true, state: complete && !lifecycle.error ? "already_accepted" : "failed", operationId: row.operationId,
            ...(complete ? { targetsAbsent: true } : {}), isolatedDelete: copy(fresh.isolatedDelete),
            ...(lifecycle.error ? { executorFailure: copy(lifecycle.error) } : {}), ...(failureLogError ? { failureLogError } : {}) };
        });
        if ((recovered.state === "already_accepted" || recovered.targetsAbsent === true) && !observeManagedBranch)
          if (!observationOnly) this.queueConfirmedIsolationParents(lifecycle.parentCleanupToken, row.consumerRoot);
        return recovered;
      }
      // A lost mutation answer is resolved by read-only facts, never by a
      // second mutation RPC: completion needs every destination gone AND the
      // deletion record persisted; anything else stays uncertain.
      const inspected = await inspectSet();
      const answers = answersByKey(inspected);
      const resolved = derived.every(({ target }) => { const answer = answers.get(target.destination + " " + target.type);
        return Boolean(answer) && answer.missing === true && answer.isolationState === "deleted"; });
      return { ok: true, state: "unknown", operationId: row.operationId, isolatedDelete: copy(lifecycle),
        targetsAbsent: resolved,
        reason: resolved ? "目标已不存在，但原删除执行器是否结束仍未确认；不会重复执行删除"
          : "上一次后台删除结果未知；可继续只读核查，不会重复执行删除" };
    }
    if (observationOnly) fail("CLEANUP_NOT_VERIFIED", "状态查询不能启动新的删除。");
    this.busy.add(row.token);
    const reviewBinding = { parentCleanupToken: params.parentCleanupToken, reservationByReview: true };
    const identity = { token: row.token, digest: row.digest, operationId: row.operationId, parentCleanupToken: params.parentCleanupToken };
    const key = isolatedReservationKey(row.token, reviewBinding);
    let reserved = false, sent = false, reviewClaimed = false, checkingTargets = false;
    try {
      const run = async () => {
        checkingTargets = true;
        if (row.controlSpec) {
          if (typeof this.prepareControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareControl(row.controlSpec.boundNode || row.node, row.controlSpec, row.rootIdentity, row.controlRootIdentity);
          row.cleanupInstanceId = reviewableFailure ? crypto.randomBytes(16).toString("hex")
            : row.cleanupInstanceId || crypto.randomBytes(16).toString("hex");
        }
        if (row.localControlSpec) {
          if (typeof this.prepareLocalControl !== "function") fail("CONTROL_ROOT_UNVERIFIED");
          row.controlRootIdentity = await this.prepareLocalControl(row.localControlSpec, row.rootIdentity, row.controlRootIdentity);
        }
        if (reviewAnchor) {
          const parents = await this.read(params.parentCleanupToken, row.consumerRoot);
          await this.assertRegistryReview(parents);
          await this.assertHumanReviewGroup(parents);
        }
        // Recheck this token now; the review group is checked across the whole
        // backend immediately before its first mutation below.
        const ownDestinations = new Set(derived.map(({ target }) => target.destination));
        const ownArtifacts = frozenArtifacts.targets.filter(target => ownDestinations.has(target.relativePath));
        if (ownArtifacts.length !== ownDestinations.size) fail("PREVIEW_CHANGED");
        for (let offset = 0; offset < ownArtifacts.length; offset += 1000) {
          const expected = ownArtifacts.slice(offset, offset + 1000);
          const check = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity,
            action: "batch-inspect", authorizationMode: "confirmed_paths", operationId: row.operationId,
            ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}),
            targets: expected.map(target => ({ relativePath: target.relativePath, type: target.type })) });
          if (hash(check.rootIdentity) !== hash(row.rootIdentity) || check.capabilities?.confirmedContentSnapshot !== 1
              || !Array.isArray(check.targets) || check.targets.length !== expected.length) fail("PREVIEW_CHANGED");
          for (let i = 0; i < expected.length; i++) {
            const before = expected[i], current = check.targets[i];
            if (current.relativePath !== before.relativePath || current.type !== before.type || Boolean(current.missing) !== Boolean(before.missing)
                || (!current.missing && (current.device !== before.device || current.inode !== before.inode || current.fingerprint !== before.fingerprint)))
              fail("PREVIEW_CHANGED", "确认后的隔离目标发生变化，请重新预览并确认。");
          }
        }
        // Registration truth per destination, in ONE read-only batched RPC:
        // archived shape, state "isolated", frozen device+inode (the engine
        // refuses identity drift), plus the persisted move-moment completion
        // facts where the ledger itself lacks them.
        const inspected = await inspectSet();
        const answers = answersByKey(inspected);
        const entries = []; const alreadyDone = [];
        for (const { index, target } of derived) {
          const answer = answers.get(target.destination + " " + target.type);
          if (!answer) fail("OBSERVATION_MISSING", "登记目的地缺少复检答案，按未知处理，不启动删除");
          if (answer.archived !== true) fail("UNSAFE_DESTINATION", "复检结果不属于已登记隔离区形状");
          const frozen = frozenArtifacts.targets.find(entry => entry.relativePath === target.destination && entry.type === target.type);
          if (answer.missing === true) {
            if (!frozen?.missing) fail("PREVIEW_CHANGED", "确认后的隔离目标已不存在，请重新预览并确认。");
            alreadyDone.push(target.destination); continue;
          }
          if (!frozen || frozen.missing || String(answer.device) !== frozen.device || String(answer.inode) !== frozen.inode)
            fail("PREVIEW_CHANGED", "隔离目标在确认后变化，请重新预览并确认。");
          entries.push({ relativePath: frozen.relativePath, type: frozen.type, device: frozen.device, inode: frozen.inode,
            size: frozen.size, mtime: frozen.mtime, fingerprint: frozen.fingerprint,
            ...(frozen.snapshotMode === "stream-v1" ? { snapshotMode: frozen.snapshotMode, snapshotCount: frozen.snapshotCount }
              : { inventory: frozen.inventory }) });
        }
        if (reviewAnchor) {
          const parents = await this.read(params.parentCleanupToken, row.consumerRoot);
          await this.assertRegistryReview(parents);
          await this.assertHumanReviewGroup(parents);
        }
        if (row.recoverySshBinding) await this.verifyRecoverySshBinding(row.node, row.recoverySshBinding);
        if (reviewAnchor?.humanReviewGroup) {
          this.reserveHumanReviewBackend(reviewAnchor);
          reviewClaimed = true;
          await this.preflightHumanReviewBackend(reviewAnchor, true);
        }
        checkingTargets = false;
        row.isolatedDelete = { capability: "isolationBackgroundDelete", protocol: 1, phase: "accepted", operationId: row.operationId,
          acceptedAt: new Date().toISOString(), alreadyDeleted: alreadyDone,
          ...reviewBinding,
          reviewInstance: params.parentCleanupToken,
          ...(priorFailures.length ? { priorFailures } : {}),
          ...(row.reclaimAuthorizationSource ? { reclaimAuthorizationSource: row.reclaimAuthorizationSource } : {}),
          targets: entries.map(entry => ({ destinationRelativePath: entry.relativePath, type: entry.type })),
          ...(row.controlSpec || row.localControlSpec ? { controlRootIdentity: copy(row.controlRootIdentity),
            managedEntries: entries.map(({ relativePath, type, device, inode }) => ({ relativePath, type, device, inode })) } : {}) };
        await this.saveIsolatedDelete(row, lifecycle ?? null); // durable acceptance BEFORE any mutation
        const acceptedLifecycle = copy(row.isolatedDelete);
        if (!entries.length) {
          row.isolatedDelete = { capability: "isolationBackgroundDelete", protocol: 1, phase: "completed",
            operationId: row.operationId, verifiedBy: "active_absence", notStarted: true, parentCleanupToken: params.parentCleanupToken,
            ...(priorFailures.length ? { priorFailures } : {}) };
          await this.saveIsolatedDelete(row, acceptedLifecycle);
          if (reviewClaimed) this.releaseHumanReviewBackend(reviewAnchor);
          return { ok: true, state: "already_accepted", verifiedBy: "active_absence", operationId: row.operationId,
            isolatedDelete: copy(row.isolatedDelete) };
        }
        row.isolatedDelete.phase = "executing"; await this.saveIsolatedDelete(row, acceptedLifecycle);
        const executingLifecycle = copy(row.isolatedDelete);
        let result, confirmedEnded = false;
        try {
          // One serial delete-fast RPC over the derived set; the engine is the
          // same single confirmed-path executor as the manual chain.
          try { if (reviewAnchor?.humanReviewGroup && !this.hasLiveHumanReview(reviewAnchor)) fail("HUMAN_REVIEW_REQUIRED"); }
          catch (error) { error.cleanupNotStarted = true; if (error.apiData) error.apiData.notStarted = true; throw error; }
          onAccepted?.({ ok: true, state: "accepted", ...identity });
          sent = true;
          result = await this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity, action: row.controlSpec ? "managed-fast-start" : "delete-fast",
            authorizationMode: "confirmed_paths", operationId: row.operationId, entries,
            ...(row.controlSpec ? { controlSpec: row.controlSpec, cleanupInstanceId: row.cleanupInstanceId, tmuxSessionPrefix: row.tmuxSessionPrefix,
              reviewInstance: row.isolatedDelete.reviewInstance } : {}),
            ...(row.localControlSpec ? { cleanupDigest: row.digest, programBinding: row.localControlSpec.observed.programs,
              reviewInstance: row.isolatedDelete.reviewInstance } : {}),
            ...(row.controlRootIdentity ? { controlRootIdentity: row.controlRootIdentity } : {}) });
          if (row.controlSpec) {
            if (!["requested", "executing", "completed"].includes(result.state) || hash(result.rootIdentity) !== hash(row.rootIdentity)) fail("CLEANUP_RECEIPT_UNVERIFIED");
            row.isolatedDelete.managedExecutor = managedExecutorBinding(result.executor);
            await this.saveIsolatedDelete(row, executingLifecycle);
            return { ok: true, state: "unknown", operationId: row.operationId, isolatedDelete: copy(row.isolatedDelete) };
          }
          if (!result.rootIdentity || hash(result.rootIdentity) !== hash(row.rootIdentity) || result.receipt?.operationId !== row.operationId
              || result.receipt?.action !== "delete-fast" || result.receipt?.phase !== "completed") fail("CLEANUP_RECEIPT_UNVERIFIED");
          if (!row.localControlSpec) fail("CLEANUP_EXECUTOR_OUTCOME_UNKNOWN");
          confirmedEnded = true;
          const targets = derived.map(({ target }) => frozenArtifacts.targets.find(item => item.relativePath === target.destination));
          const indexes = targets.map((_, index) => index);
          const proofs = await this.fastVerify({ ...row, batchExecuting: false, targets: targets.map(target => ({ ...target, missing: false })),
            states: targets.map(() => "completed") }, indexes);
          if (indexes.some(index => proofs[index]?.ok !== true || proofs[index].status !== "gone" || proofs[index].state !== "completed")) fail("CLEANUP_NOT_VERIFIED");
        } catch (error) {
          // A proven zero-mutation refusal invalidates this review. An unknown
          // outcome remains observation-only and is never blindly resent.
          const ended = confirmedEnded || Number.isInteger(error.exitCode) && row.node.kind === "local" && error.localExecutorExited === true;
          const zeroMutation = error.cleanupNotStarted === true || ended && error.mutationStarted === false;
          if (reviewClaimed) {
            if (batchSafetyFailure(error) || ended && !zeroMutation) this.stopHumanReviewBackend(reviewAnchor);
            else if (zeroMutation) this.releaseHumanReviewBackend(reviewAnchor);
          }
          row.isolatedDelete.phase = zeroMutation ? "failed" : "unknown";
          if (ended) {
            row.isolatedDelete.executorStopped = true;
            row.isolatedDelete.endProof = row.node.kind === "local" ? "local_managed_exit" : "structured_response";
          }
          row.isolatedDelete.error = { code: String(error && error.code || "UNVERIFIED_RESPONSE"),
            message: String(error?.message || error), at: new Date().toISOString(),
            ...(error.cleanupNotStarted === true ? { notStarted: true } : {}),
            ...(error.mutationStarted === false ? { mutationStarted: false } : {}),
            ...(confirmedEnded ? { exitCode: 0 } : Number.isInteger(error?.exitCode) ? { exitCode: error.exitCode } : {}),
            ...(typeof error?.executorOutput === "string" ? { executorOutput: error.executorOutput } : {}) };
          await this.saveIsolatedDelete(row, executingLifecycle);
          return { ok: true, state: zeroMutation ? "failed" : "unknown", operationId: row.operationId,
            reason: String(error && error.code || "UNVERIFIED_RESPONSE") + (error && error.message ? ": " + String(error.message).slice(0, 200) : ""),
            isolatedDelete: copy(row.isolatedDelete) };
        }
        row.isolatedDelete = { capability: "isolationBackgroundDelete", protocol: 1, phase: "completed",
          operationId: row.operationId, verifiedBy: "active_absence", parentCleanupToken: params.parentCleanupToken,
          ...(row.localControlSpec ? { executorExitCode: 0 } : {}),
          ...(priorFailures.length ? { priorFailures } : {}) };
        // A ledger-write failure here reaches the caller as an error, but the
        // engine-side truth (all destinations gone + persisted deleted markers)
        // lets the next call resolve to already_accepted; the engine refuses
        // any re-mutation of those entries anyway.
        await this.saveIsolatedDelete(row, executingLifecycle);
        if (reviewClaimed) this.noteHumanReviewBackendStarted(reviewAnchor);
        return { ok: true, state: "accepted", operationId: row.operationId,
          isolatedDelete: copy(row.isolatedDelete), receipt: result.receipt };
      };
      if (reviewAnchor) {
        const observationId = crypto.randomBytes(12).toString("hex");
        const requested = derived.map(({ target }, index) => ({ key: String(index), relativePath: target.destination, type: target.type }));
        const observed = await this.observeBatch({ node: row.node, consumerRoot: row.consumerRoot, rootIdentity: row.rootIdentity,
          observationId, targets: requested, readConcurrency: 1,
          ...(row.recoverySshBinding ? { expectedRecoverySshBinding: row.recoverySshBinding } : {}) }, row.token);
        if (observed.ok !== true || observed.observationId !== observationId || hash(observed.rootIdentity) !== hash(row.rootIdentity)
            || !Array.isArray(observed.observations) || observed.observations.length !== requested.length
            || requested.some(target => {
              const matches = observed.observations.filter(item => item.key === target.key);
              return matches.length !== 1 || matches[0].relativePath !== target.relativePath || matches[0].type !== target.type
                || matches[0].executorsChecked !== true || !Array.isArray(matches[0].executors) || matches[0].executors.length || matches[0].error;
            })) fail("CLEANUP_EXECUTOR_UNKNOWN", "隔离目标的当前清理执行器尚未核实，请重新查询。");
      }
      let result;
      if (!this.reservePending) result = await this.lease(row.node, row.targets, run);
      else {
        await this.reservePending(key, row.node, derived.map(({ target }) => ({ relativePath: target.destination })));
        reserved = true;
        result = await run();
        if (result.state !== "unknown" || result.isolatedDelete?.executorStopped === true && isolatedExitKnown(result.isolatedDelete, row.node)) {
          reserved = false;
          await this.resolvePending(key);
        }
      }
      if (row.isolatedDelete?.phase === "completed") this.queueConfirmedIsolationParents(params.parentCleanupToken, row.consumerRoot);
      return { ...result, ...identity, ...(result.state === "failed" && result.isolatedDelete?.error?.notStarted === true
        ? { notStarted: true } : {}) };
    } catch (error) {
      if (reviewAnchor?.humanReviewGroup && !sent && error?.code !== "CLEANUP_BATCH_IN_FLIGHT") this.stopHumanReviewBackend(reviewAnchor);
      // Only an owned preflight before acceptance can attest to this precise attempt.
      // Busy, reservation and ledger failures do not establish a durable refusal.
      const refused = checkingTargets && !sent && ["PREVIEW_CHANGED", "CLEANUP_TARGET_CHANGED", "ENTRY_IDENTITY_CHANGED",
        "TYPE_CHANGED", "MISSING_TARGET", "HUMAN_REVIEW_REQUIRED"].includes(error?.code);
      if (refused) {
        row.isolatedDelete = { capability: "isolationBackgroundDelete", protocol: 1, phase: "failed",
          operationId: row.operationId, ...reviewBinding,
          ...(priorFailures.length ? { priorFailures } : {}),
          error: { code: error.code, message: String(error.message || error), notStarted: true } };
        try { await this.saveIsolatedDelete(row, lifecycle ?? null); }
        catch (saveError) {
          if (reserved) {
            try { await this.resolvePending(key); }
            catch (releaseError) {
              throw new AggregateError([saveError, releaseError], String(saveError.message) + "；解除预约失败：" + String(releaseError.message));
            }
          }
          throw saveError;
        }
      }
      if (reserved && !sent) await this.resolvePending(key);
      if (refused) error.apiData = { ...error.apiData, ...identity, notStarted: true };
      throw error;
    } finally { this.busy.delete(row.token); }
  }
  async verify(params) {
    const row = await this.read(params.token, params.consumerRoot, typeof params.backendDigest === "string" ? params.backendDigest : undefined);
    if (row.node?.kind === "remote" && !row.node.sshBinding && !row.recoverySshBinding
        && (row.batchExecuting || row.states?.some(state => ["executing", "unknown"].includes(state)))) fail("ORIGINAL_SSH_BINDING_UNVERIFIED");
    if (row.finalized === true || row.isolatedFinalized === true) fail("CLEANUP_ALREADY_FINALIZED", "请求已结束；当前路径须重新主动查询。");
    const target = row.targets[params.index];
    if (isFastDeleteRow(row) && target) {
      if (this.reservePending && (row.batchExecuting || row.states[params.index] !== "completed")) fail("CLEANUP_NOT_VERIFIED");
      const proof = await this.fastVerify(row, params.index);
      if (proof.state !== "completed") fail("CLEANUP_NOT_VERIFIED");
      return proof;
    }
    if (row.observationMode && target) {
      const proof = this.requireExecutorEnd(await this.observe(row, params.index), row, params.index);
      if (proof.state !== "completed") fail("CLEANUP_NOT_VERIFIED");
      return proof;
    }
    if (!target || row.states[params.index] !== "completed") fail("RECEIPT_UNVERIFIED");
    return this.checkedForRow(row, { node: row.node, root: row.node.root, rootIdentity: row.rootIdentity, target, action: "verify", settledAction: row.action, deleted: row.action === "delete" });
  }
}
module.exports = { CleanupFileApi, fail, hash, transferBusySnapshot, busyEvidence, TERMINAL_TRANSFER_STATUSES, runtimePrepareRequest, runtimeProgramRelativePath, RUNTIME_PREPARE_BOOTSTRAP, remoteRuntimePrepareCommand, remoteRuntimeCommand, REMOTE_COMMAND_BUDGET };
