const vscode = require("./chat-confirmation").confirmationVscode(require("vscode"));
const { registerQuickAccess } = require("./quick-access");
const { AsyncLocalStorage } = require("node:async_hooks");
const { ProgressInactivity } = require("./progress-inactivity");
const { startRemoteFileProgress } = require("./transfer-file-progress");
const { LatestSnapshotWriter } = require("./latest-snapshot-writer");
const { TransferCapacity } = require("./transfer-capacity");
const transferCapacity = new TransferCapacity();
const metadataTreeCapacity = new TransferCapacity();
const metadataInventoryCapacity = new TransferCapacity();
const cleanupReadCapacity = new TransferCapacity();
// 0.2.111 隔离区后台删除走独立的受限并发维护通道：既不与批量传输抢容量，也不得被借用为读池。
const maintenanceCleanupCapacity = new TransferCapacity();
// Short, exact code checks cannot queue behind a recursive artifact inventory.
// Each lane remains bounded to two servers globally and one read per server.
const codeInventoryCapacity = new TransferCapacity();
// Memory-only metrics are capped at 4 MiB by the existing normalizer/extractor.
// They cannot hold up, or queue behind, bulk hashes and disk-writing transfers.
const memoryResultCapacity = new TransferCapacity();
let projectTreeTransport;
let extensionDeactivating = false;
const { chooseSampleFiles, chooseCompression, CompressionHistory, SAMPLE_TIMEOUT_MS } = require("./compression-policy");
const compressionSampleScript = require("node:fs").readFileSync(require("node:path").join(__dirname, "compression-sample.py"), "utf8");
const compressionHistory = new CompressionHistory();
let compressionProbeTransport = null;
const transferContext = new AsyncLocalStorage();
// 清理守卫需要判断「当前这次调用是不是它自己」；排队中的请求可能丢失 transferContext 异步链，
// 因此在真正执行 handler 的那一层再登记一次控制器对象（仅进程内事实，不落盘、不出现在响应里）。
const apiRouteController = new AsyncLocalStorage();
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { READ_ONLY_SETTLEMENT_METHODS, clientRequestKey, simpleExperimentRequestKey, retryIdentity, localTransferExitProof, settlementProbeCommand } = require("./transfer-settlement");
let transferRecoveryTestHooks = null;
const transferRecoveries = new Map();
const { execFile, spawn } = require("child_process");
const { resolveWorkspaceLocation } = require("./workspace-path.js");
const { resourceTargetsConflict, isManagedCodeInventory } = require("./resource-operation-lease.js");
const { toTarPath: tarEntryPath, writeTarEntriesToStream } = require("./tar-writer.js");
const { guardedRemoteWrite, script: remoteAdmissionScript } = require("./remote-transfer-admission.js");
const { LocalApiServer, confirmationRequired, currentApiRequestContext } = require("./api-server.js");
const { CleanupFileApi, fail: cleanupFail, transferBusySnapshot, runtimePrepareRequest, remoteRuntimePrepareCommand, remoteRuntimeCommand } = require("./cleanup-file-api");
let cleanupFileApi;
const {
  HostOperationLeaseConflictError,
  HostOperationLeaseManager,
} = require("./host-operation-lease.js");
const PACKAGE_JSON = require("./package.json");
const APPDATA = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
// Host startup only. In isolated runs neither the SQLite hash index nor the
// source Worker's SSH known_hosts may be updated by a transfer.
const DISABLE_REMOTE_HASH_CACHE = process.env.SIMPLE_SFTP_DISABLE_REMOTE_HASH_CACHE === "1";
const SHARED_SERVER_DIR = path.join(APPDATA, "SimpleSFTP", "server-profiles");
const SHARED_SERVER_FILE = path.join(SHARED_SERVER_DIR, "servers.json");
const LEGACY_SHARED_SERVER_FILE = path.join(APPDATA, "ZLK", "server-profiles", "servers.json");
const API_CONFIG_NAMESPACE = "simpleSftp";
const API_CONFIG_PREFIX = `${API_CONFIG_NAMESPACE}.`;
const SIMPLE_SFTP_CONFIG_KEYS = new Set(Object.keys(PACKAGE_JSON.contributes?.configuration?.properties || {}));

const DEFAULT_HANDOFF_MARKER = ".simple-sftp-handoff.json";
const AGENTS_BLOCK_START = "<!-- SIMPLE_SFTP_START -->";
const AGENTS_BLOCK_END = "<!-- SIMPLE_SFTP_END -->";

const DEFAULT_IGNORES = [
  "clean_dir",
  ".git",
  ".vscode",
  ".idea",
  DEFAULT_HANDOFF_MARKER,
  ".ipynb_checkpoints",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".tox",
  ".venv",
  "venv",
  "env",
  "build",
  "dist",
  "node_modules",
  "comparison_methods/_repos",
  "data",
  "dataset",
  "datasets",
  "Datasets",
  "VOCdevkit",
  "checkpoints",
  "checkpoint",
  "weights",
  "weight",
  "pretrained",
  "pretrained_ckpt",
  "runs",
  "work_dirs",
  "wandb",
  "tensorboard",
  "logs",
  "log",
  "output",
  "outputs",
  "results",
  "result",
  "backup",
  "tmp",
  "temp",
  "*.log",
  "*.out",
  "*.err",
  "*.csv",
  "*.tsv",
  "*.xlsx",
  "*.xls",
  "*.zip",
  "*.tar",
  "*.tar.gz",
  "*.tgz",
  "*.rar",
  "*.7z",
  "*.h5",
  "*.hdf5",
  "*.pkl",
  "*.pickle",
  "*.joblib",
  "*.pth",
  "*.pt",
  "*.ckpt",
  "*.onnx",
  "*.engine",
  "*.nii",
  "*.nii.gz",
  "*.mha",
  "*.mhd",
  "*.dcm",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.bmp",
  "*.tif",
  "*.tiff",
  "*.npy",
  "*.npz",
];

// These editor and Git internals never belong in a project transfer.
const FIXED_IGNORES = [".git", ".vscode", ".simple-sftp-stage-*", ".simple-sftp-staging", "*.simple-sftp-partial-*"];

const HIDDEN_TOP_LEVEL = new Set([
  ".codex",
  ".vscode-server",
  "run",
  "tmp",
  "tensorboard",
]);

const promptedWorkspaces = new Set();
const uploadQueues = new Map();
const activeTransfers = new Map();
const cancelledTransferOperations = new Map();
const activeUploadOperations = new Map();
const transferOperationLedger = new Map();
// Publication paths live only with this window's ledger row. Do not persist
// them or include them in unrelated transfer enumerations.
const mappedPublications = new WeakMap();
// One-round approvals are issued only by the native confirmation below.
const codeTakeoverApprovals = new Map();
const activeTransferResources = new Map();
const SAVE_UPLOAD_STATE = "simple-sftp-upload-state.json";
const TARGET_DOWNLOAD_SCOPE_STATE = "sftp-download-scopes.json";
const DEFAULT_DOWNLOAD_EXTENSIONS = ["*"];
const DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB = 1024;
const PATH_CONFIRMATIONS_STATE = "simple-sftp-confirmed-transfer-paths.v1";
const TRANSFER_OPERATION_STATE = "simple-sftp-transfer-settlement.v1";
const MAX_TRANSFER_OPERATIONS = 512;
const SETTLED_TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
let transferSequence = 0;
const transferLedgerSeen = new Map();
const transferLedgerDirty = new Map();
let transferLedgerWrite = Promise.resolve();
const transferLedgerWriter = new LatestSnapshotWriter(writeTransferReceipts);
let defaultConnectTimeoutSeconds = 15;
let extensionContext;
let localApiServer;
let localApiReady;
let serverStatusButton;
let quickAccess;
let sharedWatcher;
const hostOperationLease = new HostOperationLeaseManager();
const cleanupLedgerManagers = new Map();

function activate(context) {
  extensionDeactivating = false;
  extensionContext = context;
  quickAccess = registerQuickAccess(vscode, context);
  loadTransferOperationLedger();
  refreshConnectTimeoutFromConfig();
  const command = vscode.commands.registerCommand(
    "simpleSftp.createOrOpen",
    (options) => createOrOpenProject(options)
  );
  const syncCommand = vscode.commands.registerCommand(
    "simpleSftp.syncFromRemote",
    () => withSelectedWorkspace({}, options => syncFromRemote(options))
  );
  const uploadWorkspaceCommand = vscode.commands.registerCommand(
    "simpleSftp.uploadWorkspace",
    (options) => withSelectedWorkspace(options, selected => uploadWorkspace(selected))
  );
  const uploadFilesCommand = vscode.commands.registerCommand(
    "simpleSftp.uploadFiles",
    (options) => withSelectedWorkspace(options, selected => uploadFilesFromCommand(selected))
  );
  const uploadSelectionCommand = vscode.commands.registerCommand("simpleSftp.uploadExplorerSelection", uploadExplorerSelection);
  const browseDownloadCommand = vscode.commands.registerCommand("simpleSftp.downloadSelection", () =>
    withSelectedWorkspace({}, options => downloadRemoteSelection(options)));
  const previewDownloadCommand = vscode.commands.registerCommand("simpleSftp.previewDownloadScope", (options) =>
    withSelectedWorkspace({ localPath: options?.localPath }, selected => previewDownloadScope(selected)));
  context.subscriptions.push(vscode.commands.registerCommand("simpleSftp.downloadPaths", async (options = {}) => {
    await localApiReady;
    if (!localApiServer || localApiServer.disposed) throw new Error("SimpleSFTP 当前窗口 API 未就绪。");
    return localApiServer.downloadPathsFromHost(options, getWorkspaceRoot());
  }));
  context.subscriptions.push(vscode.commands.registerCommand("simpleSftp.agentLifecycle", options =>
    require("./chat-confirmation").withCommandConfirmation(vscode, "agents.lifecycle", options, agentLifecycle)));
  const transferStatusCommand = vscode.commands.registerCommand("simpleSftp.showTransfers", () => showTransfers());
  const selectServerCommand = vscode.commands.registerCommand(
    "simpleSftp.selectServer",
    () => selectServer()
  );
  const importSshConfigCommand = vscode.commands.registerCommand(
    "simpleSftp.importSshConfig",
    () => importSharedSshConfig()
  );
  const openSharedServerConfigCommand = vscode.commands.registerCommand(
    "simpleSftp.openSharedServerConfig",
    () => openSharedServerConfig()
  );
  const showCurrentTargetCommand = vscode.commands.registerCommand(
    "simpleSftp.showCurrentTarget",
    () => withSelectedWorkspace({}, options => showCurrentTarget(options))
  );
  const handoffCommand = vscode.commands.registerCommand(
    "simpleSftp.markHandoffReady",
    () => withSelectedWorkspace({}, options => markHandoffReady(options))
  );
  const configureDownloadScopeCommand = vscode.commands.registerCommand(
    "simpleSftp.configureDownloadScope",
    (options) => withSelectedWorkspace(options, selected => configureDownloadScope(selected))
  );
  context.subscriptions.push(command, syncCommand, uploadWorkspaceCommand, uploadFilesCommand, uploadSelectionCommand, browseDownloadCommand, previewDownloadCommand, handoffCommand, configureDownloadScopeCommand, transferStatusCommand, selectServerCommand, importSshConfigCommand, openSharedServerConfigCommand, showCurrentTargetCommand);
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      void handleSavedDocument(document);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("simpleSftp.connectTimeoutSeconds")) {
        refreshConnectTimeoutFromConfig();
      }
      if (event.affectsConfiguration("simpleSftp.uploadOnSave")) {
        applyUploadOnSaveSettingToOpenWorkspaces();
      }
    })
  );

  const actionsProvider = new ActionTreeProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("simpleSftp.actions", actionsProvider)
  );

  context.subscriptions.push(
    createServerStatusButton(),
    createStatusButton(
      "$(cloud-download) SimpleSFTP 项目",
      "选择远端项目并创建本地 SFTP 同步工作区。",
      "simpleSftp.createOrOpen",
      102
    ),
    createStatusButton(
      "$(sync) 远端到本地",
      "从远端同步代码到当前本地工作区，适合开始编辑前使用。",
      "simpleSftp.syncFromRemote",
      101
    ),
    createStatusButton(
      "$(cloud-upload) 交接",
      "上传本地代码并写入交接标记，适合切换设备前使用。",
      "simpleSftp.markHandoffReady",
      100
    ),
    createStatusButton(
      "$(cloud-download) 下载范围",
      "选择允许从远端下载到本机的文件和文件夹。",
      "simpleSftp.configureDownloadScope",
      99
    )
  );
  initializeSharedServerProfiles();
  startSharedServerWatcher();
  updateServerStatusButton();

  applyUploadOnSaveSettingToOpenWorkspaces();
  void maybePromptForHandoff().catch((error) => {
    vscode.window.showWarningMessage(`SimpleSFTP 工作区路径检查失败：${formatError(error)}`);
  });
  startLocalApiServer(context);
  if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      cleanupFileApi?.invalidateStaleHumanReviews();
      void localApiReady.then(() => localApiServer?.writeDiscovery()).catch(error => console.warn(formatError(error)));
    }));
  return Object.freeze({
    apiVersion: 1,
    getLocalApiDiscovery: async () => {
      await localApiReady;
      if (!localApiServer || localApiServer.disposed || !localApiServer.port) throw new Error('SimpleSFTP 当前窗口 API 未就绪');
      return localApiServer.discovery();
    },
  });
}


function cleanupActivityGuard(selfController = apiRouteController.getStore()) {
  // 守卫与只读 transfers.list 共用同一份纯内存投影；拒绝那一刻把快照放进 ACTIVE_TRANSFER 错误里。
  // busy 已经排除被生产事实证明的只读观测，也排除当前调用自己的那一个控制器（自身执行隔离不得
  // 把自己的 files.cleanup.execute 当成别人的忙）；其他任何在途传输仍按真实阻断处理。
  const snapshot = currentTransferBusySnapshot(new Date().toISOString(), selfController);
  if (snapshot.busy) cleanupFail("ACTIVE_TRANSFER", "ACTIVE_TRANSFER", { busy: snapshot });
  return snapshot;
}

function cleanupResourceInput(node, targets, includeIsolation = false) {
  const entries = targets.flatMap(target => [
    ...(typeof target.relativePath === "string" && target.relativePath ? [{ path: target.relativePath,
      type: target.leaseFileVerified === true && !target.missing ? target.type : undefined }] : []),
    ...[target.destination, ...(includeIsolation ? [target.isolationAbsolutePath] : [])].filter(value => typeof value === "string" && value).map(path => ({ path })),
  ]);
  const input = fileResourceInput("PLAN 安全清理", node.root, entries.map(entry => entry.path),
    node.kind === "local" ? "local" : remoteResourceServer({ host: node.host, port: node.port }));
  entries.forEach((entry, index) => { if (entry.type === "file") input.resources[index].targetType = "file"; });
  return input;
}
let branchRegistrySeen = false;
let lastBranchConnectionProjection;
async function cleanupSshEndpoint(host, user, port) {
  if (!host || String(host).startsWith("-") || /[\s\x00-\x1f@\\/]/.test(String(host))) return undefined;
  const target = user ? `${user}@${host}` : host;
  const args = ["-G", ...(Number(port) !== 22 ? ["-p", String(port)] : []), "--", target];
  try {
    const output = await new Promise((resolve, reject) => execFile("ssh", args, { windowsHide: true, timeout: 5000, encoding: "utf8" },
      (error, stdout) => error ? reject(error) : resolve(stdout)));
    const values = new Map();
    for (const line of String(output).split(/\r?\n/)) {
      const match = /^(hostname|user|port)\s+(.+)$/i.exec(line.trim());
      if (match && !values.has(match[1].toLowerCase())) values.set(match[1].toLowerCase(), match[2].trim());
    }
    const hostname = values.get("hostname"), resolvedUser = values.get("user"), resolvedPort = Number(values.get("port"));
    return hostname && resolvedUser && Number.isInteger(resolvedPort) && resolvedPort > 0 && resolvedPort <= 65535
      ? [hostname.toLowerCase(), resolvedUser, resolvedPort] : undefined;
  } catch { return undefined; }
}
async function classifyBranchCleanupTarget(node, targets, consumerRoot, binding = {}) {
  const file = path.join(APPDATA, "SimpleExperiment", "branch-projects.json");
  let text;
  try { text = await fs.promises.readFile(file, "utf8"); branchRegistrySeen = true; }
  catch (error) {
    if (error?.code === "ENOENT" && !branchRegistrySeen) return { kind: "ordinary" };
    return { kind: "unknown", reason: "分支登记无法读取，请在审核中核对目标。" };
  }
  try {
    const data = JSON.parse(text);
    if (!data || Number(data.schemaVersion) !== 1 || !Array.isArray(data.ancestors) || !Array.isArray(data.branches)) throw Error("INVALID_REGISTRY");
    const textValid = (value, max) => typeof value === "string" && !!value.trim() && value.trim().length <= max;
    const timestampValid = value => textValid(value, 64) && Number.isFinite(Date.parse(value));
    const registryRoots = new Set();
    const uniqueRoot = value => {
      if (!textValid(value, 1000) || !path.isAbsolute(value)) throw Error("INVALID_REGISTRY");
      const normalized = path.resolve(value).replace(/[\\/]+$/, "");
      const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
      if (registryRoots.has(key)) throw Error("INVALID_REGISTRY");
      registryRoots.add(key);
    };
    const ids = new Set(), ancestorRoots = new Map(), ancestorCanonicalRoots = new Map();
    for (const ancestor of data.ancestors) {
      if (!ancestor || !/^[a-f0-9]{16,64}$/.test(String(ancestor.id || "")) || ids.has(ancestor.id)
          || !textValid(ancestor.label, 300) || !textValid(ancestor.targetBranch, 300)
          || !timestampValid(ancestor.registeredAt) || !timestampValid(ancestor.updatedAt)) throw Error("INVALID_REGISTRY");
      uniqueRoot(ancestor.gitRoot);
      ids.add(ancestor.id);
      ancestorRoots.set(ancestor.id, path.resolve(ancestor.gitRoot));
      try { ancestorCanonicalRoots.set(ancestor.id, await fs.promises.realpath(ancestor.gitRoot)); }
      catch (error) { if (error?.code !== "ENOENT") throw error; ancestorCanonicalRoots.set(ancestor.id, path.resolve(ancestor.gitRoot)); }
    }
    const roots = [], branchIds = new Set();
    for (const branch of data.branches) {
      if (!branch || !/^[a-f0-9]{16,64}$/.test(String(branch.id || "")) || branchIds.has(branch.id) || !ids.has(branch.ancestorId)
          || !textValid(branch.label, 300) || !textValid(branch.branch, 300)
          || !["registered-existing", "created-worktree"].includes(branch.source)
          || !timestampValid(branch.registeredAt) || !timestampValid(branch.updatedAt)) throw Error("INVALID_REGISTRY");
      uniqueRoot(branch.workspaceRoot);
      branchIds.add(branch.id);
      let root = path.resolve(branch.workspaceRoot);
      let present = true;
      try { root = await fs.promises.realpath(root); }
      catch (error) { if (error?.code !== "ENOENT") throw error; present = false; }
      roots.push({ id: branch.id, root, present, ancestorRoot: ancestorRoots.get(branch.ancestorId) });
    }
    const contains = (parent, child) => {
      const left = process.platform === "win32" ? parent.toLowerCase() : parent;
      const right = process.platform === "win32" ? child.toLowerCase() : child;
      const relative = path.relative(left, right);
      return relative === "" || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
    };
    const gitCommonDir = async root => {
      const gitEnv = { ...process.env };
      for (const key of Object.keys(gitEnv)) if (key.toUpperCase().startsWith("GIT_")) delete gitEnv[key];
      gitEnv.GIT_OPTIONAL_LOCKS = "0";
      const output = await new Promise((resolve, reject) => execFile("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        { windowsHide: true, timeout: 10000, encoding: "utf8", env: gitEnv }, (error, stdout) => error ? reject(error) : resolve(stdout)));
      return fs.promises.realpath(String(output).trim());
    };
    if (node.kind === "remote") {
      if (!roots.length) return { kind: "ordinary" };
      const sameRoot = value => typeof value === "string" && path.isAbsolute(value)
        && (process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value))
          === (process.platform === "win32" ? path.resolve(consumerRoot || "").toLowerCase() : path.resolve(consumerRoot || ""));
      const potentialProject = roots.some(item => sameRoot(item.root));
      const overlaps = (a, b) => a === "/" || b === "/" || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
      const endpoints = new Map();
      const endpoint = async (host, user, port) => {
        const key = JSON.stringify([host, user, port]);
        if (!endpoints.has(key)) endpoints.set(key, await cleanupSshEndpoint(host, user, port));
        return endpoints.get(key);
      };
      const related = async (projection, exact = false, forceEndpoint = false) => {
        let actual;
        for (const branch of projection?.branches || []) for (const worker of branch.workers) {
        if (!targets.some(target => typeof target.absolutePath === "string" && (exact
          ? target.type === "directory" && target.absolutePath === worker.remoteRoot
          : [worker.remoteRoot, ...worker.protectedPaths].some(root => overlaps(target.absolutePath, root))))) continue;
        const alias = String(node.sshBinding?.alias || node.host || "").toLowerCase();
        const requestedUser = String(node.sshBinding?.requestedUser || node.user || "");
        const requestedPort = Number(node.sshBinding?.requestedPort || node.port || 22), workerPort = Number(worker.port || 22);
        if (!exact && !forceEndpoint && alias && alias === String(worker.host || "").toLowerCase()
            && !(requestedUser && worker.user && requestedUser !== String(worker.user))
            && !(requestedPort !== 22 && workerPort !== 22 && requestedPort !== workerPort)) return true;
        actual ||= node.sshBinding ? [String(node.sshBinding.hostname).toLowerCase(), node.sshBinding.user, Number(node.sshBinding.port)]
          : await endpoint(node.host, requestedUser, requestedPort);
        if (!actual) continue;
        const candidate = await endpoint(worker.host, worker.user, workerPort);
        if (candidate && JSON.stringify(actual) === JSON.stringify(candidate)) return true;
        }
        return false;
      };
      const extension = vscode.extensions.getExtension("simple-local.simple-experiment");
      if (!extension?.isActive || typeof extension.exports?.branchCleanupConnectionProjection !== "function")
        return potentialProject && !!node.host && !!node.root || await related(lastBranchConnectionProjection)
          ? { kind: "unknown", related: true, reason: "分支连接投影不可用，相关远端目标须重新审核。" } : { kind: "ordinary" };
      let projection;
      try {
        projection = await extension.exports.branchCleanupConnectionProjection();
        if (projection?.schemaVersion !== 1 || !Array.isArray(projection.branches) || projection.branches.length !== roots.length
            || !Array.isArray(projection.ancestors) || projection.ancestors.length !== ancestorCanonicalRoots.size
            || new Set(projection.ancestors.map(item => item?.id)).size !== ancestorCanonicalRoots.size
            || projection.ancestors.some(item => !item || !ancestorCanonicalRoots.has(item.id) || !Array.isArray(item.workers)
              || typeof item.root !== "string" || !path.isAbsolute(item.root)
              || !contains(ancestorCanonicalRoots.get(item.id), item.root) || !contains(item.root, ancestorCanonicalRoots.get(item.id)))
            || new Set(projection.branches.map(branch => branch?.id)).size !== roots.length
            || projection.branches.some(branch => !branch || !branchIds.has(branch.id) || !Array.isArray(branch.workers)
              || !roots.some(item => item.id === branch.id && typeof branch.root === "string" && path.isAbsolute(branch.root) && contains(item.root, branch.root) && contains(branch.root, item.root))
              || branch.workers.some(worker => !worker || typeof worker.host !== "string" || !worker.host
                || typeof worker.remoteRoot !== "string" || !path.posix.isAbsolute(worker.remoteRoot)
                || worker.remoteRoot === "/" || path.posix.normalize(worker.remoteRoot) !== worker.remoteRoot
                || !Array.isArray(worker.protectedPaths) || worker.protectedPaths.some(value => typeof value !== "string"
                  || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value)))
            || projection.ancestors.some(item => item.workers.some(worker => !worker || typeof worker.host !== "string" || !worker.host
              || typeof worker.remoteRoot !== "string" || !path.posix.isAbsolute(worker.remoteRoot) || worker.remoteRoot === "/"
              || path.posix.normalize(worker.remoteRoot) !== worker.remoteRoot || !Array.isArray(worker.protectedPaths)
              || worker.protectedPaths.some(value => typeof value !== "string" || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value)))) throw Error("INVALID_PROJECTION");
        lastBranchConnectionProjection = projection;
      } catch {
        return potentialProject && !!node.host && !!node.root || await related(lastBranchConnectionProjection)
          ? { kind: "unknown", related: true, reason: "分支连接投影无法读取，相关远端目标须重新审核。" } : { kind: "ordinary" };
      }
      const matches = [];
      const exactRoots = [];
      const requiredProtectedPaths = new Set();
      const allowedStateRoots = new Set();
      for (const branch of projection.branches) if (await related({ branches: [branch] })) matches.push(branch.id);
      for (const branch of projection.branches) if (await related({ branches: [branch] }, true)) exactRoots.push(branch.id);
      for (const project of [...projection.branches, ...projection.ancestors]) for (const worker of project.workers) {
        const relevant = worker.protectedPaths.filter(value => targets.some(target => typeof target.absolutePath === "string" && overlaps(target.absolutePath, value)));
        const ownsRoot = worker.remoteRoot === node.root || targets.some(target => target.absolutePath === worker.remoteRoot);
        if ((relevant.length || ownsRoot) && await related({ branches: [{ workers: [worker] }] }, false, true)) {
          for (const value of relevant) requiredProtectedPaths.add(value);
          if (ownsRoot && worker.id === node.id && matches.includes(project.id) && typeof worker.stateRoot === "string"
              && (!worker.stateRoot || worker.stateRoot === worker.controlContainer))
            allowedStateRoots.add(worker.stateRoot);
        }
      }
      matches.sort();
      exactRoots.sort();
      return matches.length ? { kind: "branch", roots: matches, exactRoots, requiredProtectedPaths: [...requiredProtectedPaths].sort(), allowedStateRoots: [...allowedStateRoots].sort(),
        ...(binding.includeProjection ? { _projection: projection } : {}) } : { kind: "ordinary" };
    }
    const matches = roots.filter(({ root }) => targets.some(target => {
      if (typeof target.absolutePath !== "string" || !path.isAbsolute(target.absolutePath)) throw Error("INVALID_TARGET");
      const absolute = path.resolve(target.absolutePath);
      return contains(root, absolute) || target.type === "directory" && contains(absolute, root);
    })).map(item => item.root);
    const exactRoots = roots.filter(({ root }) => targets.some(target => target.type === "directory"
      && typeof target.absolutePath === "string" && contains(root, path.resolve(target.absolutePath))
      && contains(path.resolve(target.absolutePath), root))).map(item => item.id).sort();
    const presentOtherRoots = roots.filter(item => item.present && !exactRoots.includes(item.id) && targets.some(target =>
      target.type === "directory" && typeof target.absolutePath === "string" && contains(path.resolve(target.absolutePath), item.root)))
      .map(item => item.root).sort();
    const workspace = binding.branchWorktreeBinding?.workspace;
    const worktreeRoots = [];
    if (typeof workspace === "string" && path.isAbsolute(workspace)) {
      for (const branch of roots.filter(({ root }) => contains(root, path.resolve(workspace)) && contains(path.resolve(workspace), root))) {
        const commonDir = binding.branchWorktreeBinding?.commonDir;
        if (typeof commonDir !== "string" || !path.isAbsolute(commonDir)) throw Error("INVALID_WORKTREE_BINDING");
        const actual = await gitCommonDir(branch.ancestorRoot);
        const expected = await fs.promises.realpath(commonDir);
        if (contains(actual, expected) && contains(expected, actual)) worktreeRoots.push(branch.id);
      }
    }
    worktreeRoots.sort();
    const protectedAncestors = [];
    for (const root of ancestorCanonicalRoots.values()) if (targets.some(target => target.type === "directory"
      && typeof target.absolutePath === "string" && contains(path.resolve(target.absolutePath), root))) {
      try { await fs.promises.lstat(root); protectedAncestors.push(root); }
      catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    protectedAncestors.sort();
    const protectedCommonDirs = [];
    if (binding.branchRootReadOnly && exactRoots.length === 1) {
      const otherRoots = [...ancestorCanonicalRoots.values(), ...roots.filter(item => item.present && item.id !== exactRoots[0]).map(item => item.root)];
      for (const root of new Set(otherRoots)) {
        try { await fs.promises.lstat(root); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
        const common = await gitCommonDir(root);
        if (targets.some(target => target.type === "directory" && typeof target.absolutePath === "string"
          && (contains(path.resolve(target.absolutePath), common) || contains(common, path.resolve(target.absolutePath)))))
          protectedCommonDirs.push(common);
      }
    }
    protectedCommonDirs.sort();
    const protectedMachineState = [];
    for (const branch of roots) {
      for (const plugin of ["simple-experiment", "simple-sftp"]) {
        const state = path.join(branch.root, "simple_cluster", "state", plugin);
        if (!targets.some(target => typeof target.absolutePath === "string" && (contains(state, path.resolve(target.absolutePath))
            || contains(path.resolve(target.absolutePath), state)))) continue;
        try { await fs.promises.lstat(state); protectedMachineState.push(state); }
        catch (error) { if (error?.code !== "ENOENT") throw error; }
      }
    }
    protectedMachineState.sort();
    return matches.length || worktreeRoots.length ? { kind: "branch", roots: [...new Set(matches)].sort(), exactRoots, worktreeRoots,
      presentOtherRoots, protectedAncestors, protectedCommonDirs, protectedMachineState } : { kind: "ordinary" };
  } catch { return { kind: "unknown", reason: "分支登记损坏或路径身份无法核实，请在审核中核对目标。" }; }
}

function startLocalApiServer(context) {
  cleanupFileApi = new CleanupFileApi({
    storageRoot: path.join(context.globalStorageUri.fsPath, "cleanup-operations"),
    transport: cleanupFileTransport,
    inspectControl: inspectBranchControlRoot,
    inspectBranchPeers: inspectBranchCleanupPeers,
    inspectLocalControl: inspectLocalBranchControlRoot,
    getWorkspaceRoot,
    reviewLocalIsolation: async paths => {
      const context = currentApiRequestContext();
      const detail = paths.map(item => item.source + "\n→ " + item.destination).join("\n\n");
      const answer = await vscode.window.showWarningMessage("将当前分支的本机输出移入隔离区？", { modal: true, detail }, "确认隔离");
      context?.signal?.throwIfAborted();
      context?.assertCurrent?.();
      return answer === "确认隔离";
    },
    classifyBranchCleanup: classifyBranchCleanupTarget,
    resolveRecoverySshBinding: node => resolveBranchPeerBinding(node),
    verifyRecoverySshBinding: async (node, binding) => {
      if (!binding || binding.alias !== node.host || (node.sshBinding
          ? JSON.stringify(node.sshBinding) !== JSON.stringify(binding)
          : binding.requestedUser !== String(node.user || "") || binding.requestedPort !== normalizeSshPort(node.port, 22)))
        throw new Error("SSH_BINDING_CHANGED");
      boundSshIdentity(binding, binding.alias, binding.user, binding.port);
      await assertBoundSshIdentity(binding);
    },
    logExecutionFailure: async entry => {
      try {
        const extension = vscode.extensions.getExtension("simple-local.simple-experiment");
        if (!extension?.isActive || typeof extension.exports?.recordCleanupExecutionFailure !== "function")
          throw new Error("CLEANUP_OPERATION_LOG_UNAVAILABLE");
        await extension.exports.recordCleanupExecutionFailure(entry);
      } catch (error) {
        void vscode.window.showErrorMessage("清理执行器失败记录无法写入操作日志；原始错误已保留在扩展开发者控制台。");
        throw error;
      }
    },
    prepareLocalControl: prepareLocalBranchControlRoot,
    prepareControl: async (node, spec, targetIdentity, expectedIdentity) => {
      const source = directSyncTarget({ host: node.host, username: node.user, port: node.port, remotePath: node.root,
        taskObservationRoot: node.root, projectBoundTarget: true, sshBinding: node.sshBinding }, "清理节点", true);
      await assertBoundSshIdentity(source.sshBinding);
      const script = fs.readFileSync(path.join(__dirname, "cleanup-files.py"), "utf8");
      const prepared = await prepareBoundCleanupRuntime(source, node, script, spec, targetIdentity, expectedIdentity);
      return prepared.identity;
    },
    activity: async () => { cleanupActivityGuard(); },
    lease: (node, targets, work) => withFileResourceLeases([cleanupResourceInput(node, targets)], work),
    ledgerLease: async (root, file) => {
      const physicalRoot = await fs.promises.realpath(root);
      const parent = await fs.promises.realpath(path.dirname(file));
      const physicalFile = path.join(parent, path.basename(file));
      const keyPath = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
      const container = path.join(parent, ".ledger-leases");
      try { await fs.promises.mkdir(container, { mode: 0o700 }); }
      catch (error) { if (error?.code !== "EEXIST") throw error; }
      const info = await fs.promises.lstat(container);
      if (!info.isDirectory() || info.isSymbolicLink() || keyPath(await fs.promises.realpath(container)) !== keyPath(container))
        cleanupFail("CLEANUP_LEDGER_LOCK_UNAVAILABLE", "清理账本租约目录身份未核实。");
      const leasePath = path.join(container, process.platform === "win32" ? path.basename(physicalFile).toLowerCase() : path.basename(physicalFile));
      const key = keyPath(leasePath);
      let manager = cleanupLedgerManagers.get(key);
      if (!manager) {
        manager = new HostOperationLeaseManager({ leasePath, windowId: hostOperationLease.windowId });
        cleanupLedgerManagers.set(key, manager);
      }
      try {
        return await manager.acquire({
          pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + physicalRoot, hostProjectPath: physicalRoot,
          actionType: "cleanup-ledger-write", strictLedger: true,
          resources: [{ server: "cleanup-ledger", project: physicalRoot, target: physicalFile, targetType: "file" }],
        });
      } catch (error) {
        if (error?.code === "RESOURCE_CONFLICT") { error.code = "CLEANUP_LEDGER_BUSY"; error.message = "该清理账本正由其他窗口更新，请重查后重试。"; }
        throw error;
      }
    },
    reservePending: (key, node, targets, options) => hostOperationLease.reservePendingCleanup(key,
      { ...cleanupResourceInput(node, targets, true), ...(options?.confirmedPaths === true ? { confirmedPaths: true } : {}) }),
    resolvePending: key => hostOperationLease.resolvePendingCleanup(key),
    observePendingLocalCleanups: entries => hostOperationLease.observePendingCleanups(entries.map(entry => cleanupResourceInput(entry.node, entry.targets, true))),
    inspectPendingCleanupKeys: (node, targets) => hostOperationLease.observePendingCleanups([cleanupResourceInput(node, targets, true)], true),
  });
  const server = new LocalApiServer({
    name: "SimpleSFTP",
    version: String(PACKAGE_JSON.version || "0.2.0"),
    preferredPort: 19766,
    discoveryPath: path.join(APPDATA, "SimpleSFTP", "api.json"),
    getWorkspace: currentApiWorkspace,
    methods: createLocalApiMethods(),
    methodOptions: publishedTransferMethodOptions(),
    takeChatConfirmation: (id, method, params) => {
      const provider = vscode.extensions.getExtension("simple-local.simple-experiment");
      if (!provider?.isActive || typeof provider.exports?.takeChatConfirmation !== "function") throw Error("CHAT_CONFIRMATION_UNAVAILABLE");
      return provider.exports.takeChatConfirmation(id, method, params);
    },
  });
  localApiServer = server;
  context.subscriptions.push({
    dispose: () => {
      void server.dispose().catch(() => undefined);
    },
  });
  localApiReady = server.start();
  void localApiReady.catch((error) => {
    console.warn(`SimpleSFTP local API failed to start: ${formatError(error)}`);
  });
  return server;
}

function currentApiWorkspace() {
  const folder = getPrimaryWorkspaceFolder();
  const workspaceUri = String(folder?.uri?.toString?.(true) || '');
  try { return { workspace: folder ? workspaceLocationForFolder(folder).hostPath : '', workspaceUri }; }
  catch { return { workspace: '', workspaceUri }; }
}

function createStatusButton(text, tooltip, command, priority) {
  const button = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    priority
  );
  button.text = text;
  button.tooltip = tooltip;
  button.command = command;
  return quickAccess.track(button, command);
}

function createServerStatusButton() {
  serverStatusButton = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    103
  );
  serverStatusButton.command = "simpleSftp.selectServer";
  serverStatusButton.tooltip = "选择共享服务器配置。";
  return quickAccess.track(serverStatusButton, "simpleSftp.selectServer");
}

function emptySharedServers() {
  return { version: 1, updatedAt: new Date().toISOString(), updatedBy: "simple-sftp", activeServerId: "", servers: [] };
}

function readSharedServers(includeDisabled = false) {
  let contents;
  try {
    contents = fs.readFileSync(SHARED_SERVER_FILE, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return emptySharedServers();
    throw error;
  }
  const parsed = JSON.parse(contents);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.servers)
      || parsed.servers.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    throw new Error("共享服务器配置格式无效。");
  }
  return {
      ...parsed,
      version: 1,
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      updatedBy: parsed.updatedBy || "simple-sftp",
      activeServerId: parsed.activeServerId || "",
      servers: parsed.servers.filter((item) => includeDisabled || item.enabled !== false),
  };
}

function writeSharedServers(data) {
  fs.mkdirSync(SHARED_SERVER_DIR, { recursive: true });
  const next = { ...data, version: 1, updatedAt: new Date().toISOString(), updatedBy: "simple-sftp" };
  const temp = `${SHARED_SERVER_FILE}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(temp, SHARED_SERVER_FILE);
}

function getActiveSharedServer() {
  const data = readSharedServers();
  return data.servers.find((item) => item.id === data.activeServerId) || data.servers[0];
}

function updateServerStatusButton() {
  if (!serverStatusButton) return;
  const active = getActiveSharedServer();
  serverStatusButton.text = active ? `$(plug) SimpleSFTP：${active.label || active.id}` : "$(plug) SimpleSFTP：未选服务器";
  serverStatusButton.tooltip = active
    ? `${active.user || ""}@${active.host}${active.remotePath ? ":" + active.remotePath : ""}`
    : "尚未配置共享服务器。";
}

function initializeSharedServerProfiles() {
  fs.mkdirSync(SHARED_SERVER_DIR, { recursive: true });
  if (fs.existsSync(SHARED_SERVER_FILE)) return;
  if (fs.existsSync(LEGACY_SHARED_SERVER_FILE)) {
    fs.copyFileSync(LEGACY_SHARED_SERVER_FILE, SHARED_SERVER_FILE);
    return;
  }
  writeSharedServers(emptySharedServers());
}

function startSharedServerWatcher() {
  try {
    if (sharedWatcher) sharedWatcher.close();
    sharedWatcher = fs.watch(SHARED_SERVER_DIR, (_event, filename) => {
      if (filename !== "servers.json") return;
      updateServerStatusButton();
    });
  } catch {}
}

async function selectServer() {
  while (true) {
    const data = readSharedServers(true);
    const enabled = data.servers.filter((item) => item.enabled !== false);
    const active = enabled.find((item) => item.id === data.activeServerId) || enabled[0];
    const items = enabled.map((item) => ({
      label: item.label || item.id,
      description: `${item.user || ""}@${item.host}${item.remotePath ? ":" + item.remotePath : ""}${item.id === active?.id ? " · 当前" : ""}`,
      id: item.id,
    })).concat([
      { label: "编辑服务器配置", id: "__edit" },
      { label: "+ 从 VS Code SSH 配置导入", id: "__import" },
      { label: "+ 打开共享服务器配置", id: "__open" },
      { label: "+ 刷新服务器列表", id: "__refresh" },
    ]);
    const picked = await vscode.window.showQuickPick(items, { title: "SimpleSFTP 服务器" });
    if (!picked) return;
    if (picked.id === "__edit") { await editSharedServer(); updateServerStatusButton(); continue; }
    if (picked.id === "__import") return importSharedSshConfig();
    if (picked.id === "__open") return openSharedServerConfig();
    if (picked.id === "__refresh") { updateServerStatusButton(); continue; }
    const latest = readSharedServers(true);
    const selected = enabled.find((item) => item.id === picked.id);
    const current = latest.servers.find((item) => item.id === picked.id && item.enabled !== false);
    if (!current || JSON.stringify(current) !== JSON.stringify(selected)) {
      vscode.window.showWarningMessage("所选服务器已变化、移除或停用，请重新选择。");
      continue;
    }
    writeSharedServers({ ...latest, activeServerId: picked.id });
    updateServerStatusButton();
    return;
  }
}

async function editSharedServer() {
  const original = readSharedServers(true);
  const picked = await vscode.window.showQuickPick(original.servers.map(server => ({
    label: server.label || server.id, description: `${server.id} · ${server.enabled === false ? "已停用" : "已启用"}`, id: server.id,
  })), { title: "选择要编辑的服务器", ignoreFocusOut: true });
  if (!picked) return;
  const before = original.servers.find(server => server.id === picked.id);
  if (!before) throw new Error("所选服务器不存在，请刷新列表。");
  const initialLabel = String(before.label || before.id), initialRemote = String(before.remotePath || before.remoteBase || ""), initialLocal = String(before.localBase ?? "");
  const label = await vscode.window.showInputBox({ title: "服务器显示名", value: initialLabel, ignoreFocusOut: true });
  if (label === undefined) return;
  if (!label.trim()) throw new Error("服务器显示名不能为空。");
  const remotePath = await vscode.window.showInputBox({ title: "远端项目根目录", value: initialRemote, ignoreFocusOut: true });
  if (remotePath === undefined) return;
  const localBase = await vscode.window.showInputBox({ title: "本地项目根目录", value: initialLocal, ignoreFocusOut: true });
  if (localBase === undefined) return;
  const states = [{ label: "启用", enabled: true }, { label: "停用", enabled: false }];
  if (before.enabled === false) states.reverse();
  const enabled = await vscode.window.showQuickPick(states,
    { title: `服务器状态（当前${before.enabled === false ? "停用" : "启用"}）`, ignoreFocusOut: true });
  if (!enabled) return;
  const latest = readSharedServers(true), current = latest.servers.find(server => server.id === picked.id);
  if (!current || JSON.stringify(current) !== JSON.stringify(before)) {
    await vscode.window.showWarningMessage("所选服务器在编辑期间已变化或移除，请重新选择。"); return;
  }
  const changes = {};
  if (label !== initialLabel) changes.label = label.trim();
  if (remotePath !== initialRemote) {
    changes.remotePath = remotePath.trim();
    if (Object.prototype.hasOwnProperty.call(before, "remoteBase")) changes.remoteBase = remotePath.trim();
  }
  if (localBase !== initialLocal) changes.localBase = localBase.trim();
  if (enabled.enabled !== (before.enabled !== false)) changes.enabled = enabled.enabled;
  if (!Object.keys(changes).length) return;
  writeSharedServers({ ...latest, servers: latest.servers.map(server => server.id === picked.id ? { ...server, ...changes } : server) });
}

async function openSharedServerConfig() {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(SHARED_SERVER_FILE));
  await vscode.window.showTextDocument(doc, { preview: false });
}

async function importSharedSshConfig() {
  const result = importSharedSshConfigCore();
  updateServerStatusButton();
  vscode.window.showInformationMessage(`已导入 ${result.imported} 个 SSH 配置。`);
  return result;
}

function importSharedSshConfigCore() {
  const imported = readProfilesFromSshConfig();
  const data = readSharedServers(true);
  const byId = new Map(data.servers.map((item) => [item.id, item]));
  for (const item of imported) {
    const previous = byId.get(item.id);
    byId.set(item.id, { ...previous, ...item, label: previous?.label || item.label, enabled: previous?.enabled ?? true });
  }
  const next = { ...data, servers: [...byId.values()] };
  if (!next.activeServerId) next.activeServerId = next.servers.find((item) => item.enabled !== false)?.id || "";
  writeSharedServers(next);
  return { ok: true, imported: imported.length, activeServerId: next.activeServerId };
}

function sshConfigWords(value) {
  const words = [];
  const pattern = /\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(#.*)|([^\s]+))/g;
  let match;
  while ((match = pattern.exec(value))) {
    if (match[3]) break;
    words.push(match[1] ?? match[2] ?? match[4]);
  }
  return words;
}

function sshHostPatternMatches(alias, patterns) {
  let included = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
    if (!regex.test(alias)) continue;
    if (negated) return false;
    included = true;
  }
  return included;
}

function sshIncludeFiles(pattern) {
  const sshRoot = path.join(os.homedir(), ".ssh");
  const expanded = pattern === "~" ? os.homedir() : pattern.startsWith("~/") || pattern.startsWith("~\\")
    ? path.join(os.homedir(), pattern.slice(2)) : pattern;
  const absolute = path.resolve(path.isAbsolute(expanded) ? expanded : path.join(sshRoot, expanded));
  const parsed = path.parse(absolute);
  let paths = [parsed.root];
  for (const part of absolute.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean)) {
    if (!/[*?]|\[[^\]]+\]/.test(part)) { paths = paths.map((base) => path.join(base, part)); continue; }
    const expression = part.replace(/\[[^\]]+\]|[?*]|[\\^$+.()|{}\[\]]/g, (token) => {
      if (token === "*") return ".*";
      if (token === "?") return ".";
      if (token.startsWith("[")) return token.startsWith("[!") ? `[^${token.slice(2)}` : token;
      return `\\${token}`;
    });
    const regex = new RegExp(`^${expression}$`, process.platform === "win32" ? "i" : "");
    paths = paths.flatMap((base) => {
      let names;
      try { names = fs.readdirSync(base); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
      return names.filter((name) => regex.test(name)).sort().map((name) => path.join(base, name));
    });
  }
  return paths.filter((file) => fs.existsSync(file));
}

function readProfilesFromSshConfig() {
  const configPath = path.join(os.homedir(), ".ssh", "config");
  if (!fs.existsSync(configPath)) return [];
  const aliases = new Map();
  function readFile(file, guards, ancestors) {
    const resolved = path.resolve(file);
    if (ancestors.has(resolved)) throw new Error(`SSH 配置 Include 循环：${resolved}`);
    const nextAncestors = new Set(ancestors); nextAncestors.add(resolved);
    let patterns = ["*"], conditional = false;
    for (const raw of fs.readFileSync(resolved, "utf8").split(/\r?\n/)) {
      const match = /^\s*([^\s=#]+)\s*(?:=\s*|\s+)(.*)$/.exec(raw);
      if (!match) continue;
      const key = match[1].toLowerCase(), words = sshConfigWords(match[2]);
      if (!words.length) continue;
      if (key === "host") {
        patterns = words;
        conditional = false;
        for (const alias of words.filter((word) => !/[*!?]/.test(word))) {
          if (guards.every((guard) => sshHostPatternMatches(alias, guard)) && !aliases.has(alias.toLowerCase())) {
            aliases.set(alias.toLowerCase(), alias);
          }
        }
      } else if (key === "match") {
        conditional = true;
      } else if (key === "include" && !conditional) {
        for (const include of words) for (const included of sshIncludeFiles(include)) {
          readFile(included, [...guards, patterns], nextAncestors);
        }
      }
    }
  }
  readFile(configPath, [], new Set());
  return [...aliases.values()].map((alias) => ({
    id: alias, label: alias, sshConfigHost: alias, source: "vscode-ssh-config", authType: "ssh-config", enabled: true, host: alias,
  }));
}

class ActionTreeProvider {
  getTreeItem(item) {
    return item;
  }

  getChildren() {
    return [
      new ActionTreeItem({
        label: "快捷入口与快捷键设置",
        description: "控制底部按钮显示，并设置对应键盘快捷键",
        icon: "settings-gear",
        command: "simpleSftp.openQuickAccessSettings",
      }),
      new ActionTreeItem({
        label: "创建或打开项目",
        description: "选择远端项目目录并创建本地工作区",
        icon: "cloud-download",
        command: "simpleSftp.createOrOpen",
      }),
      new ActionTreeItem({
        label: "远端同步到本地",
        description: "开始编辑前同步远端代码",
        icon: "sync",
        command: "simpleSftp.syncFromRemote",
      }),
      new ActionTreeItem({
        label: "上传并标记交接",
        description: "切换设备前上传并写入交接标记",
        icon: "cloud-upload",
        command: "simpleSftp.markHandoffReady",
      }),
      new ActionTreeItem({
        label: "设置下载文件范围",
        description: "选择允许下载的远端文件和文件夹",
        icon: "cloud-download",
        command: "simpleSftp.configureDownloadScope",
      }),
      new ActionTreeItem({
        label: "查看当前传输",
        description: "查看本窗口传输并手动刷新",
        icon: "sync",
        command: "simpleSftp.showTransfers",
      }),
      new ActionTreeItem({
        label: "查看当前目标",
        description: "查看当前 SFTP 工作区映射",
        icon: "info",
        command: "simpleSftp.showCurrentTarget",
      }),
    ];
  }
}

class ActionTreeItem extends vscode.TreeItem {
  constructor({ label, description, icon, command }) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.tooltip = description;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = {
      command,
      title: label,
    };
  }
}

async function createOrOpenProject(options = {}, resolvedTarget) {
  try {
    const cfg = vscode.workspace.getConfiguration("simpleSftp");
    const target = resolvedTarget || resolveCreateProjectTargetForOptions(cfg, options);
    const writeAgentsFile = cfg.get("writeAgentsFile");

    const remotePath = options.apiMode
      ? String(options.remotePath || "").trim().replace(/\/+$/, "")
      : await pickRemoteDirectory({ remoteBase: target.remoteBase, sftp: target.sftp });
    if (!remotePath) {
      const message = "缺少远端项目目录 remotePath。";
      if (options.apiMode) throw new Error(message);
      return;
    }

    const projectName = path.posix.basename(remotePath);
    let localPath = String(options.localPath || path.join(target.localBase, projectName)).trim();
    const selectedTarget = { ...target.sftp, remotePath };
    let existingBinding;
    for (;;) {
      existingBinding = readWorkspaceBinding(localPath);
      if (!existingBinding || sameWorkspaceBinding(existingBinding, selectedTarget)) break;
      if (options.apiMode) throw new Error("现有工作区绑定其他远端目标；请另选本地目录，不能通过创建项目隐式重绑。");
      const choice = await vscode.window.showWarningMessage(
        `本地目录：${localPath}\n现有目标：${formatSftpTargetSummary(localPath, existingBinding)}\n新目标：${formatSftpTargetSummary(localPath, selectedTarget)}`,
        { modal: true }, "明确重绑", "选择其他本地目录");
      if (choice === "明确重绑") break;
      if (choice !== "选择其他本地目录") return;
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, title: "选择本地项目目录" });
      if (!picked?.[0]) return;
      localPath = picked[0].fsPath;
    }
    await withHostOperationLease("create-workspace", "创建 SFTP 工作区", localPath, async () => {
      await confirmTransferPath({
        localPath,
        sftp: selectedTarget,
        operation: "创建 SFTP 工作区",
        detail: "从远端目录同步到本地工作区",
        options,
      });
      const currentBinding = readWorkspaceBinding(localPath);
      if (JSON.stringify(currentBinding) !== JSON.stringify(existingBinding)) throw new Error("工作区绑定在确认期间发生变化，请重新操作。");
      await writeWorkspace({
        execHost: target.execHost,
        localPath,
        projectName,
        remotePath,
        sftp: target.sftp,
        serverLabel: target.label,
        userName: target.sftp.username,
        writeAgentsFile,
      });
    });

    if (options.apiMode) {
      return {
        ok: true,
        localPath,
        remotePath,
        host: selectedTarget.host,
        username: selectedTarget.username || "",
        port: normalizeSshPort(selectedTarget.port, 22),
      };
    }

    const action = await vscode.window.showInformationMessage(
      `已创建 SFTP 工作区：${localPath}`,
      "打开项目",
      "显示文件夹"
    );
    if (action === "显示文件夹") {
      await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(localPath));
      return;
    }
    if (action === "打开项目") {
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(localPath), false);
    }
  } catch (error) {
    if (options.apiMode) throw error;
    vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
  }
}

function readWorkspaceBinding(localPath) {
  const file = path.join(localPath, ".vscode", "sftp.json");
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) || !value.host || !value.remotePath)
      throw new Error("现有工作区 SFTP 配置无效，请先检查配置。");
    return value;
  }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function sameWorkspaceBinding(left, right) {
  return String(left.host || "").toLowerCase() === String(right.host || "").toLowerCase()
    && String(left.username || "") === String(right.username || "")
    && normalizeSshPort(left.port, 22) === normalizeSshPort(right.port, 22)
    && String(left.remotePath || "").replace(/\/+$/, "") === String(right.remotePath || "").replace(/\/+$/, "");
}

function resolveCreateProjectTargetForOptions(cfg, options = {}) {
  const active = getActiveSharedServer() || {};
  const incoming = options.server && typeof options.server === "object" ? options.server : {};
  const shared = sharedServerForOptions(options, incoming);
  const item = { ...active, ...shared, ...incoming };
  for (const key of ["host", "sftpHost", "sshHost", "sshConfigHost", "sshConfigAlias", "user", "username", "port", "sshPort", "remoteBase", "localBase", "execHost"]) {
    if (options[key] !== undefined) item[key] = options[key];
  }
  const explicit = options.server || options.targetId || options.id || options.host || options.sftpHost
    || options.sshHost || options.sshConfigHost || options.sshConfigAlias || options.projectBinding;
  if (!explicit) return resolveCreateProjectTarget(item, cfg, options);
  const connection = apiTransferSftp(options);
  Object.assign(item, { host: connection.host, sftpHost: connection.host, sshHost: connection.host,
    user: connection.username, username: connection.username, port: connection.port, sshPort: connection.port });
  const target = resolveCreateProjectTarget(item, cfg, options);
  target.sftp = { ...target.sftp, ...connection, remotePath: target.remoteBase };
  return target;
}

function resolveCreateProjectTarget(server, cfg, options = {}) {
  const item = server && typeof server === "object" ? server : {};
  const fallback = options && typeof options === "object"
    ? { ...(options.server && typeof options.server === "object" ? options.server : {}), ...options }
    : {};
  const host = firstNonEmpty(item.sftpHost, item.sshHost, fallback.sftpHost, fallback.sshHost, item.host, fallback.host, item.sshConfigHost, item.sshConfigAlias, fallback.sshConfigHost, fallback.sshConfigAlias, cfg.get("sshHost"));
  const username = String(item.user || item.username || fallback.user || fallback.username || cfg.get("userName") || "").trim();
  const fallbackPort = normalizeSshPort(fallback.port || fallback.sshPort, normalizeSshPort(cfg.get("sshPort"), 22));
  const port = normalizeSshPort(item.sshPort || item.port, fallbackPort);
  const remoteBase = String(item.remotePath || fallback.remoteBase || fallback.remotePath || cfg.get("remoteBase") || "").replace(/\/+$/, "");
  const localBase = String(item.localBase || fallback.localBase || cfg.get("localBase") || "").trim();
  const execHost = String(item.host || item.sshConfigHost || fallback.execHost || fallback.host || fallback.sshConfigHost || cfg.get("execHost") || host).trim();
  const label = String(item.id || item.label || fallback.id || fallback.label || host || "simple-sftp-target").trim();
  assertCreateProjectTarget({ host, remoteBase, localBase });
  return {
    label,
    remoteBase,
    localBase,
    execHost,
    sftp: {
      name: label,
      host,
      port,
      username,
      remotePath: remoteBase,
      ...(item.privateKeyPath ? { privateKeyPath: String(item.privateKeyPath) } : {}),
    },
  };
}

function assertCreateProjectTarget({ host, remoteBase, localBase }) {
  const missing = [];
  if (!host) missing.push("SSH 主机");
  if (!remoteBase) missing.push("远端根目录");
  if (!localBase) missing.push("本地根目录");
  if (missing.length) throw new Error(`SFTP 项目目标配置缺失：${missing.join("、")}。`);
}

async function showCurrentTarget(options = {}) {
  const hasExplicitTarget = Boolean(
    options &&
    (options.server ||
      options.remotePath ||
      options.host ||
      options.sshHost ||
      options.sshConfigHost ||
      options.sshConfigAlias)
  );
  const workspaceFolder = options.localPath ? getWorkspaceFolderForFile(options.localPath) : getPrimaryWorkspaceFolder();
  if (!workspaceFolder && !options.localPath) {
    if (options.apiMode && hasExplicitTarget) {
      const localPath = String(options.localPath || "").trim();
      const sftp = localPath ? resolveUploadSftp(localPath, options) : apiTransferSftp({ ...options, localPath });
      if (sftp && sftp.host && sftp.remotePath) {
        const summary = formatSftpTargetSummary(localPath, sftp);
        return {
          ok: true,
          localPath,
          host: sftp.host,
          username: sftp.username || "",
          port: normalizeSshPort(sftp.port, 22),
          remotePath: sftp.remotePath,
          ignoreCount: 0,
          summary,
        };
      }
    }
    if (!options.apiMode) vscode.window.showInformationMessage("当前未打开工作区。");
    return { ok: false, error: "当前未打开工作区。请传入 localPath。" };
  }
  const localPath = String(options.localPath || getWorkspaceRoot(workspaceFolder)).trim();
  const sftp = hasExplicitTarget ? resolveUploadSftp(localPath, options) : readSftpConfig(localPath);
  if (!sftp || !sftp.remotePath || !sftp.host) {
    const message = hasExplicitTarget
      ? "未提供可用的 SFTP 目标。"
      : "当前工作区没有可用的 .vscode/sftp.json 目标。";
    if (!options.apiMode) vscode.window.showInformationMessage(message);
    return { ok: false, error: message };
  }
  const location = workspaceLocationForFolder(workspaceFolder);
  const summary = `${formatSftpTargetSummary(localPath, sftp)}${location && location.remote ? ` | 工作区 ${location.editorUri}` : ""}`;
  if (!options.apiMode) {
    const action = await vscode.window.showInformationMessage(summary, "打开 sftp.json");
    if (action === "打开 sftp.json") {
      if (workspaceFolder) {
        const relativeRoot = path.win32.relative(getWorkspaceRoot(workspaceFolder), localPath);
        await openWorkspaceRelativeFile(path.win32.join(relativeRoot, ".vscode", "sftp.json"), workspaceFolder);
      } else {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(localPath, ".vscode", "sftp.json")));
        await vscode.window.showTextDocument(document, { preview: false });
      }
    }
  }
  return {
    ok: true,
    localPath,
    host: sftp.host,
    username: sftp.username || "",
    port: normalizeSshPort(sftp.port, 22),
    remotePath: sftp.remotePath,
    ignoreCount: Array.isArray(sftp.ignore) ? sftp.ignore.length : 0,
  };
}

function formatSftpTargetSummary(localPath, sftp) {
  const user = sftp.username ? `${sftp.username}@` : "";
  const port = normalizeSshPort(sftp.port, 22);
  return `SimpleSFTP 目标：${user}${sftp.host}:${port} ${sftp.remotePath} -> ${localPath}`;
}

async function updateWorkspaceTarget(options = {}, resolvedTarget) {
  const localPath = String(options.localPath || getWorkspaceRoot()).trim();
  if (!localPath)
    throw new Error("target.update 缺少本地工作区 localPath。");
  return withHostOperationLease("update-target", "更新 SFTP 工作区目标", localPath, () =>
    updateWorkspaceTargetCore({ ...options, localPath }, resolvedTarget)
  );
}

function resolveWorkspaceTarget(options = {}) {
  const localPath = String(options.localPath || "").trim();
  if (!localPath)
    throw new Error("target.update 缺少本地工作区 localPath。");
  const patch = options.patch && typeof options.patch === "object" && !Array.isArray(options.patch)
    ? options.patch
    : {};
  const existing = readSftpConfig(localPath) || {};
  const host = String(patch.host || patch.hostname || existing.host || "").trim();
  const remotePath = String(patch.remotePath || existing.remotePath || "").trim().replace(/\/+$/, "");
  if (!host)
    throw new Error("target.update 缺少目标主机 host。");
  if (!remotePath)
    throw new Error("target.update 缺少远端路径 remotePath。");
  const port = normalizeSshPort(patch.port ?? patch.sshPort ?? existing.port, 22);
  const username = String(patch.username ?? patch.user ?? existing.username ?? existing.user ?? "").trim();
  const ignore = mergeIgnorePatterns(DEFAULT_IGNORES, FIXED_IGNORES);
  const sftp = {
    ...existing,
    ...patch,
    name: String(patch.name || existing.name || `${host}-simple-sftp-target`).trim(),
    host,
    protocol: "sftp",
    port,
    username,
    remotePath,
    uploadOnSave: typeof patch.uploadOnSave === "boolean" ? patch.uploadOnSave : Boolean(existing.uploadOnSave),
    downloadOnOpen: typeof patch.downloadOnOpen === "boolean" ? patch.downloadOnOpen : Boolean(existing.downloadOnOpen),
    useTempFile: typeof patch.useTempFile === "boolean" ? patch.useTempFile : Boolean(existing.useTempFile),
    openSsh: true,
    ignore,
  };
  return sftp;
}

async function updateWorkspaceTargetCore(options = {}, resolvedTarget) {
  const localPath = String(options.localPath || "").trim();
  const sftp = resolvedTarget || resolveWorkspaceTarget(options);
  const { host, username, port, remotePath, ignore } = sftp;
  const configPath = path.join(localPath, ".vscode", "sftp.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(sftp, null, 2)}\n`, "utf8");
  return {
    ok: true,
    localPath,
    host,
    username,
    port,
    remotePath,
    ignoreCount: ignore.length,
  };
}

async function maybePromptForHandoff() {
  const cfg = vscode.workspace.getConfiguration("simpleSftp");
  if (!cfg.get("handoffPrompt")) return;

  const workspaceFolder = getPrimaryWorkspaceFolder();
  if (!workspaceFolder) return;

  const localPath = getWorkspaceRoot();
  const workspaceKey = localPath.toLowerCase();
  if (promptedWorkspaces.has(workspaceKey)) return;
  promptedWorkspaces.add(workspaceKey);

  const sftp = readSftpConfig(localPath);
  if (!sftp || !sftp.remotePath || !sftp.host) return;
  const workspaceUri = workspaceFolder.uri.toString(true);
  const continueHandoff = async () => {
    assertWorkspaceStillOpen(workspaceUri);
    assertTransferTargetUnchanged(sftp, readSftpConfig(localPath));
    await syncFromRemote({ localPath, confirmMarker: false, expectedTransferTarget: sftp, expectedWorkspaceUri: workspaceUri }, sftp);
  };

  const markerName = cfg.get("handoffMarkerName") || DEFAULT_HANDOFF_MARKER;
  let marker = null;
  try {
    marker = await readRemoteHandoffMarker(sftp, markerName);
  } catch (error) {
    const action = await vscode.window.showWarningMessage(
      `无法读取 SimpleSFTP 交接标记。是否在编辑前同步远端代码？${formatError(error)}`,
      "远端同步到本地",
      "跳过"
    );
    if (action === "远端同步到本地") {
      await continueHandoff();
    }
    return;
  }

  const currentDevice = getDeviceName();
  const shouldPrompt = !marker || !marker.device || marker.device !== currentDevice;
  if (!shouldPrompt) return;

  const message = marker
    ? `SimpleSFTP 交接：${marker.device} 已在 ${formatTime(marker.markedAt)} 标记 ${sftp.remotePath} 可交接。是否在编辑前同步远端代码？`
    : `SimpleSFTP 交接：未找到 ${sftp.remotePath} 的远端交接标记。是否在编辑前同步远端代码？`;

  const action = await vscode.window.showInformationMessage(
    message,
    "远端同步到本地",
    "跳过"
  );
  if (action === "远端同步到本地") {
    await continueHandoff();
  }
}

async function syncFromRemote(options = {}, resolvedSftp) {
  const localPath = resolveLocalWorkspacePath(options.localPath, "远端同步到本地");
  return withHostOperationLease("sync-from-remote", "远端同步到本地", localPath, () => syncFromRemoteCore({ ...options, localPath }, resolvedSftp));
}

function boundSshIdentity(binding, host, username, port) {
  if (!binding || binding.alias !== host || binding.user !== username || Number(binding.port) !== port
      || typeof binding.hostname !== "string" || !binding.hostname || binding.hostname.startsWith("-") || /[\s\x00-\x1f@\\/]/.test(binding.hostname)
      || typeof binding.requestedUser !== "string" || binding.requestedUser.startsWith("-") || /[\s\x00-\x1f@\\/]/.test(binding.requestedUser)
      || !Number.isInteger(binding.requestedPort) || binding.requestedPort < 1 || binding.requestedPort > 65535
      || !Array.isArray(binding.authentication) || binding.authentication.some(row => !Array.isArray(row) || row.length !== 2
        || typeof row[0] !== "string" || !/^[a-f0-9]{64}$/.test(row[1])))
    throw new Error("PROJECT_SSH_BINDING_INVALID：有效 SSH 目标不完整或不一致。");
  return { alias: binding.alias, requestedUser: binding.requestedUser, requestedPort: binding.requestedPort,
    hostname: binding.hostname, user: binding.user, port: Number(binding.port), authentication: binding.authentication };
}

let sshConfigInspectionTransport;
function parsedSshConfiguration(output) {
  const values = new Map(), authentication = [];
  const keys = new Set(["identityfile", "identityagent", "identitiesonly", "certificatefile", "proxyjump", "proxycommand", "pkcs11provider", "securitykeyprovider",
    "preferredauthentications", "pubkeyauthentication", "passwordauthentication", "kbdinteractiveauthentication", "hostkeyalias", "userknownhostsfile",
    "globalknownhostsfile", "stricthostkeychecking", "controlmaster", "controlpath", "canonicalizehostname"]);
  for (const line of String(output).split(/\r?\n/)) {
    const match = /^(\S+)\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1].toLowerCase(), value = match[2].trim();
    if (!values.has(key)) values.set(key, value);
    if (keys.has(key)) authentication.push([key, crypto.createHash("sha256").update(value).digest("hex")]);
  }
  for (const [key, variable] of [["envsshauthsock", "SSH_AUTH_SOCK"], ["envsshaskpass", "SSH_ASKPASS"], ["envsshskprovider", "SSH_SK_PROVIDER"]])
    if (process.env[variable]) authentication.push([key, crypto.createHash("sha256").update(process.env[variable]).digest("hex")]);
  return { values, authentication };
}
async function assertBoundSshIdentity(binding) {
  const target = binding.requestedUser ? `${binding.requestedUser}@${binding.alias}` : binding.alias;
  const args = ["-G", ...(binding.requestedPort !== 22 ? ["-p", String(binding.requestedPort)] : []), "--", target];
  const stdout = sshConfigInspectionTransport ? await sshConfigInspectionTransport(args)
    : await new Promise((resolve, reject) => execFile("ssh", args, { windowsHide: true, timeout: 5000, encoding: "utf8" },
      (error, out) => error ? reject(new Error(`SSH 配置解析失败：${error.message}`)) : resolve(out)));
  const { values, authentication } = parsedSshConfiguration(stdout);
  if (values.get("hostname") !== binding.hostname || values.get("user") !== binding.user || Number(values.get("port")) !== binding.port
      || JSON.stringify(authentication) !== JSON.stringify(binding.authentication))
    throw new Error("SSH_BINDING_CHANGED：有效 SSH 目标或认证来源已变化，请重新确认。");
}

// Resolve the same OpenSSH arguments used by a registered peer. No credentials
// are copied; only the existing authentication-source comparison is retained.
async function resolveBranchPeerBinding(worker) {
  const alias = String(worker.host || "").trim(), requestedUser = String(worker.user || "").trim();
  if (worker.port !== undefined && worker.port !== null && (!Number.isInteger(Number(worker.port)) || Number(worker.port) < 1 || Number(worker.port) > 65535))
    cleanupFail("SSH_BINDING_INVALID");
  const requestedPort = normalizeSshPort(worker.port, 22);
  if (!alias || alias.startsWith("-") || /[\s\x00-\x1f@\\/]/.test(alias)
      || requestedUser.startsWith("-") || /[\s\x00-\x1f@\\/]/.test(requestedUser)) cleanupFail("SSH_BINDING_INVALID");
  const target = requestedUser ? `${requestedUser}@${alias}` : alias;
  const args = ["-G", ...(requestedPort !== 22 ? ["-p", String(requestedPort)] : []), "--", target];
  const output = sshConfigInspectionTransport ? await sshConfigInspectionTransport(args)
    : await new Promise((resolve, reject) => execFile("ssh", args, { windowsHide: true, timeout: 5000, encoding: "utf8" },
      (error, stdout) => error ? reject(error) : resolve(stdout)));
  const { values, authentication } = parsedSshConfiguration(output);
  const binding = { alias, requestedUser, requestedPort, hostname: values.get("hostname"), user: values.get("user"),
    port: Number(values.get("port")), authentication };
  if (!binding.user || !Number.isInteger(binding.port) || binding.port < 1 || binding.port > 65535) cleanupFail("SSH_BINDING_INVALID");
  boundSshIdentity(binding, alias, binding.user, binding.port);
  await assertBoundSshIdentity(binding);
  return binding;
}

function directSyncTarget(value, label, allowDefaultUsername = false) {
  const item = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const host = String(item.host || "").trim();
  const username = String(item.user || item.username || "").trim();
  const remotePath = String(item.remotePath || "").trim().replace(/\/+$/, "");
  const port = normalizeSshPort(item.port || item.sshPort, 22);
  const validHost = item.projectBoundTarget === true
    ? host && !host.startsWith("-") && !/[\s\x00-\x1f@\\/]/.test(host)
    : /^[A-Za-z0-9._-]+$/.test(host);
  const validUser = item.projectBoundTarget === true
    ? !username || (!username.startsWith("-") && !/[\s\x00-\x1f@\\/]/.test(username))
    : (!username && allowDefaultUsername) || (!!username && !username.startsWith("-") && /^[A-Za-z0-9._-]+$/.test(username));
  if (!validHost || !validUser) throw new Error(`${label} SSH 主机或用户名无效。`);
  if (!remotePath.startsWith("/") || remotePath === "/" || remotePath.split("/").includes("..")) throw new Error(`${label} 项目根目录不安全。`);
  if (item.projectBoundTarget === true) {
    if (!Number.isInteger(Number(item.port)) || Number(item.port) !== port || port < 1 || port > 65535
        || item.sshPort != null && Number(item.sshPort) !== port
        || item.user && item.username && String(item.user).trim() !== String(item.username).trim()
        || path.posix.normalize(remotePath) !== remotePath || item.taskObservationRoot !== remotePath)
      throw new Error(`${label} 项目服务器绑定不完整或不一致。`);
    if (!item.sshBinding && !allowDefaultUsername) throw new Error(`${label} 缺少经确认的 SSH 有效目标。`);
    const sshBinding = item.sshBinding ? boundSshIdentity(item.sshBinding, host, username, port) : undefined;
    return { host, username, remotePath, port, taskObservationRoot: remotePath, taskObservationSocket: item.taskObservationSocket, projectBoundTarget: true,
      ...(item.privateKeyPath ? { privateKeyPath: String(item.privateKeyPath) } : {}), ...(sshBinding ? { sshBinding } : {}) };
  }
  const shared = sharedServerForOptions(item, item);
  const sharedHost = firstNonEmpty(shared.transferHost, shared.resolvedHost, shared.sftpHost, shared.sshHost, shared.host);
  const sharedRoot = String(shared.remotePath || shared.remoteBase || "").replace(/\/+$/, "");
  const boundRoot = shared.source === "simple-experiment" && String(sharedHost).toLowerCase() === host.toLowerCase()
    && normalizeSshPort(shared.sshPort || shared.port, 22) === port
    && String(shared.user || shared.username || "").trim() === username && sharedRoot.startsWith("/")
    ? path.posix.normalize(sharedRoot) : "";
  const inheritedRoot = typeof item.taskObservationRoot === "string" && item.taskObservationRoot.startsWith("/")
    && item.taskObservationRoot !== "/" && path.posix.normalize(item.taskObservationRoot) === item.taskObservationRoot ? item.taskObservationRoot : "";
  const taskObservationRoot = boundRoot || inheritedRoot;
  const sameSharedConnection = String(sharedHost).toLowerCase() === host.toLowerCase()
    && normalizeSshPort(shared.sshPort || shared.port, 22) === port
    && String(shared.user || shared.username || "").trim() === username;
  const privateKeyPath = String(item.privateKeyPath ?? (sameSharedConnection ? shared.privateKeyPath : "") ?? "").trim();
  return { host, username, remotePath, port, taskObservationSocket: item.taskObservationSocket,
    ...(privateKeyPath ? { privateKeyPath } : {}), ...(taskObservationRoot ? { taskObservationRoot } : {}) };
}

function directSyncRelativePath(value) {
  const relative = String(value || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (Buffer.byteLength(relative, "utf8") > 4096 || /[:\0\r\n]/.test(relative)) throw new Error("Plan 产物相对路径不安全。");
  if (!relative || relative.startsWith("/") || relative.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Plan 产物相对路径不安全。");
  if (relative.split("/").some(part => part.toLowerCase() === "clean_dir")) throw new Error("归档目录不参与同步或收集。");
  if (relative.split("/").some((part) => part.startsWith(".simple-sftp-stage-") || part === ".simple-sftp-staging" || part.includes(".simple-sftp-partial-"))) throw new Error("路径保留给 SimpleSFTP 传输暂存使用。");
  return relative;
}

function guardedRemoteDeleteCommand(target, relativePath) {
  if (!projectTreePathAllowed(relativePath) || relativePath === "simple_cluster") throw new Error("删除路径属于机器状态或包含机器状态。");
  const absolute = path.posix.join(target.remotePath, relativePath);
  const parent = path.posix.dirname(absolute);
  const leaf = `./${path.posix.basename(absolute)}`;
  return `root=$(realpath -e -- ${shellQuote(target.remotePath)}) || { echo PARENT_CD_FAILED >&2; exit 75; }; parent=$(realpath -e -- ${shellQuote(parent)}) || { echo PARENT_CD_FAILED >&2; exit 75; }; case "$parent" in "$root"|"$root"/*) ;; *) exit 72;; esac; cd -- "$parent" || { echo PARENT_CD_FAILED >&2; exit 75; }; test "$(pwd -P)" = "$parent" || { echo PARENT_CD_FAILED >&2; exit 75; }; test ! -L ${shellQuote(leaf)} || exit 72; if test -d ${shellQuote(leaf)}; then command -v rsync >/dev/null 2>&1 || { echo RSYNC_UNAVAILABLE >&2; exit 76; }; empty=$(mktemp -d -- './.simple-sftp-empty.XXXXXXXX') || exit 76; trap 'rmdir -- "$empty" >/dev/null 2>&1 || true' EXIT; rsync -r --delete -- "$empty/" ${shellQuote(`${leaf}/`)} && rmdir -- ${shellQuote(leaf)}; else rm -f -- ${shellQuote(leaf)}; fi && test ! -e ${shellQuote(leaf)}`;
}

function removeLocalStagingDirectory(tempDir, options = {}) {
  const safetyRoot = fs.realpathSync(os.tmpdir());
  const parent = fs.realpathSync(path.dirname(tempDir));
  const leaf = path.basename(tempDir);
  const info = fs.lstatSync(tempDir);
  if (parent !== safetyRoot || !/^simple-sftp-(?:files|code-sync-state)-[A-Za-z0-9]+$/.test(leaf) || !info.isDirectory() || info.isSymbolicLink())
    throw new Error("临时目录不在已验证的暂存根目录内；禁止清理。");
  if (options.confirm !== true || options.secondConfirmation !== true || options.confirmedAbsolutePath !== tempDir)
    throw confirmationRequired({ method: "local.cleanupStaging", absolutePath: tempDir, requires: ["confirm", "secondConfirmation", "confirmedAbsolutePath"] });
  const psQuote = (value) => `'${value.replace(/'/g, "''")}'`;
  const command = process.platform === "win32" ? "pwsh.exe" : "sh";
  const args = process.platform === "win32"
    ? ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; Set-Location -LiteralPath ${psQuote(parent)}; if ((Get-Location).ProviderPath -ne ${psQuote(parent)}) { throw 'PARENT_CD_FAILED' }; Remove-Item -LiteralPath ${psQuote(`./${leaf}`)} -Recurse -Force -ErrorAction Stop`]
    : ["-c", 'cd -- "$1" || exit 75; test "$(pwd -P)" = "$2" || exit 75; rm -rf -- "./$3"', "sh", parent, safetyRoot, leaf];
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd: parent, windowsHide: true, timeout: 0 }, (error) => error ? reject(error) : resolve());
    const monitor = watchTransferProcess(child, reject, true);
    child.stdout?.on("data", monitor.receive);
  });
}

async function deleteProjectPath(options = {}, onAccepted) {
  const target = directSyncTarget(options.target, "删除目标");
  const relativePath = directSyncRelativePath(options.relativePath);
  const absolutePath = path.posix.join(target.remotePath, relativePath);
  if (!projectTreePathAllowed(relativePath) || relativePath === "simple_cluster") throw new Error("删除路径属于机器状态或包含机器状态。");
  if (typeof options.cleanupToken !== "string" || typeof options.cleanupDigest !== "string" || typeof options.consumerRoot !== "string")
    throw confirmationRequired({ method: "sync.deletePath", operation: "永久删除单台 Worker 的项目路径", target, relativePath, absolutePath,
      requires: ["已展示完整路径和类型的清理预览", "两次确认", "cleanupToken", "cleanupDigest", "consumerRoot"] });
  const row = await cleanupFileApi.read(options.cleanupToken, options.consumerRoot, options.cleanupDigest);
  const node = row.node || {}, item = row.targets?.[0];
  const sameNode = node.kind === "remote" && String(node.host || "").toLowerCase() === target.host.toLowerCase()
    && normalizeSshPort(node.port, 22) === target.port && String(node.user || node.username || "") === target.username
    && String(node.root || "").replace(/\/+$/, "") === target.remotePath;
  if (row.digest !== options.cleanupDigest || row.action !== "delete" || row.authorizationMode !== "confirmed_paths" || row.confirmations !== 2
      || !sameNode || row.targets?.length !== 1 || item?.relativePath !== relativePath || item?.absolutePath !== absolutePath
      || !["file", "directory"].includes(item?.type) || row.safety?.entryIdentityBind !== 1
      || (typeof options.directory === "boolean" && options.directory !== (item.type === "directory")))
    throw new Error("清理审核与目标、类型或两次确认不一致；请重新预览并确认。");
  return cleanupFileApi.execute({ token: options.cleanupToken, digest: options.cleanupDigest, consumerRoot: options.consumerRoot, index: 0 }, onAccepted);
}

function directSyncCommand(source, destination, relativePath, directory, deleteOnly = false) {
  const sourcePath = path.posix.join(source.remotePath, relativePath);
  const destinationPath = path.posix.join(destination.remotePath, relativePath);
  const destinationHost = getSshTarget(destination);
  const sshOptions = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=30 -p ${destination.port}`;
  const destinationGuard = `root=$(realpath -e -- ${shellQuote(destination.remotePath)}) && target=$(realpath -m -- ${shellQuote(destinationPath)}) && case "$target" in "$root"/*) ;; *) exit 72;; esac`;
  if (deleteOnly) return `${sshOptions} ${shellQuote(destinationHost)} ${shellQuote(guardedRemoteDeleteCommand(destination, relativePath))}`;
  const destinationParent = directory ? destinationPath : path.posix.dirname(destinationPath);
  const parentGuard = `root=$(realpath -e -- ${shellQuote(destination.remotePath)}) && parent=$(realpath -m -- ${shellQuote(destinationParent)}) && case "$parent" in "$root"|"$root"/*) ;; *) exit 72;; esac`;
  const prepare = `${sshOptions} ${shellQuote(destinationHost)} ${shellQuote(`${parentGuard} && mkdir -p -- ${shellQuote(destinationParent)} && ${destinationGuard}`)}`;
  const sourceArg = directory ? `${sourcePath}/` : sourcePath;
  const destinationParentForRsync = path.posix.dirname(destinationPath);
  const destinationLeaf = `./${path.posix.basename(destinationPath)}`;
  const guardedRsync = `root=$(realpath -e -- ${shellQuote(destination.remotePath)}) || exit 75; parent=$(realpath -e -- ${shellQuote(destinationParentForRsync)}) || exit 75; case "$parent" in "$root"|"$root"/*) ;; *) exit 72;; esac; cd -- "$parent" || exit 75; test "$(pwd -P)" = "$parent" || exit 75; test ! -L ${shellQuote(destinationLeaf)} || exit 72; rsync`;
  const destinationArg = `${destinationHost}:${directory ? `${destinationLeaf}/` : destinationLeaf}`;
  const rsyncArgs = `-a -c -s --delete-missing-args ${directory ? "--delete " : ""}--rsync-path=${shellQuote(guardedRsync)} -e ${shellQuote(sshOptions)} -- ${shellQuote(sourceArg)} ${shellQuote(destinationArg)}`;
  const sync = `rsync ${rsyncArgs}`;
  const verify = `remaining=$(rsync -n -i ${rsyncArgs}) || exit 74; if [ -n "$remaining" ]; then printf '内容校验不一致: %s\\n' "$remaining"; exit 73; fi`;
  const sourceGuard = `root=$(realpath -e -- ${shellQuote(source.remotePath)}) && target=$(realpath -m -- ${shellQuote(sourcePath)}) && case "$target" in "$root"/*) ;; *) exit 72;; esac`;
  return `${sourceGuard} && ${prepare} && ${sync} && ${verify}`;
}

async function syncServerToServer(options = {}, onAccepted) {
  const destination = directSyncTarget(options.destination, "目标");
  const relativePath = directSyncRelativePath(options.relativePath);
  if (options.deleteOnly === true) {
    return deleteProjectPath({ ...options, target: destination, relativePath }, onAccepted);
  }
  const source = directSyncTarget(options.source, "来源");
  if (options.directory === true && relativePath.split("/").length < 2 && options.manualRetain !== true) throw new Error("目录同步必须限定到 Plan 独立子目录，禁止清理项目顶层目录。");
  if (options.manualRetain === true && (!projectTreePathAllowed(relativePath) || options.directory === true && relativePath === "simple_cluster")) throw new Error("手动保留版本路径属于机器状态或包含机器状态。");
  if (source.host === destination.host && source.port === destination.port && source.remotePath === destination.remotePath) throw new Error("来源与目标相同。" );
  if (options.confirm !== true || options.pathConfirmed !== true) throw confirmationRequired({
    method: "sync.serverToServer", operation: "Worker 间直接同步 Plan 产物",
    requires: ["confirm", "pathConfirmed"],
    source, destination, relativePath, directory: options.directory === true, deleteOnly: options.deleteOnly === true, deleteStale: true,
  });
  const packed = await syncServerToServerFpsync({ ...options, source, destination,
    ...(options.directory === true ? { relativePath, directory: true } : { relativePaths: [relativePath], directory: false }),
    confirm: true, pathConfirmed: true });
  return { ...packed, source, destination, relativePath, directory: options.directory === true, deletedStale: false };
}

const BATCH_HASH_QUIET_SECONDS = 15;
const BATCH_HASH_POLL_SECONDS = 0.25;

async function inspectRemoteScope(target, relativePath, directory, timeoutMs, required = false) {
  return withFileResourceLeases([fileResourceInput("读取同步范围", target.remotePath, [relativePath], remoteResourceServer(target), "read")], async () => {
    const script = scopeInventoryScript();
    const stdout = await runSsh(target, `python3 -c ${shellQuote(script)} ${shellQuote(target.remotePath)} ${shellQuote(relativePath)} ${directory ? "1" : "0"} ${required ? "1" : "0"} ${BATCH_HASH_QUIET_SECONDS} ${BATCH_HASH_POLL_SECONDS}`, timeoutMs);
    return scopeHashPayload(JSON.parse(stdout));
  });
}

function relayTarFiles(source, destination, paths, timeoutMs, options = {}) {
  if (!paths.length) return Promise.resolve();
  return withFileResourceLeases([fileResourceInput("Worker 流传输", source.remotePath, paths, remoteResourceServer(source), "read"),
    fileResourceInput("Worker 流传输", destination.remotePath, paths, remoteResourceServer(destination))],
    () => relayTarFilesCore(source, destination, paths, timeoutMs, options));
}
async function relayTarFilesCore(source, destination, paths, timeoutMs, options = {}) {
  if (!paths.length) return;
  const compression = transferCompression(options);
  const sourceCommand = options.sourceCommand || `bash -o pipefail -c ${shellQuote(`cd ${shellQuote(source.remotePath)} && ${tarPackingCommand(compression)}`)}`;
  const destinationCommand = options.destinationCommand || `bash -o pipefail -c ${shellQuote(stagedTarUnpackingCommand(destination, compression, options, options.expectedFiles, paths) )}`;
  const guarded = currentRemoteTransferGuard(destination, paths, destinationCommand);
  await Promise.all([source, destination].filter(target => target.sshBinding).map(target => assertBoundSshIdentity(target.sshBinding)));
  currentApiRequestContext()?.signal?.throwIfAborted();
  currentApiRequestContext()?.assertCurrent?.();
  return new Promise((resolve, reject) => {
    const reader = spawn("ssh", getSshArgs(source, sourceCommand), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const writer = spawn("ssh", getSshArgs(destination, guarded.command), { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let sourceCode;
    let destinationCode;
    const sourceErrors = transferErrorLog(paths), destinationErrors = transferErrorLog(paths);
    let settled = false;
    let wireBytes = 0;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { reader.kill(); writer.kill(); reject(error); } else { options.onWireBytes?.(wireBytes); resolve(); }
    };
    const timer = null;
    const wireScope = `relay-${reader.pid}`;
    const monitor = watchTransferProcess(reader, finish, true, paths, undefined, { wireScope });
    const destinationMonitor = watchTransferProcess(writer, finish, true, paths, undefined, { wireScope, filenamePhase: "unpacking" });
    reader.stdout.on("data", (chunk) => { wireBytes += chunk.length; monitor.receive(chunk); destinationMonitor.receive(chunk); });
    reader.stderr.on("data", (chunk) => sourceErrors.receive(chunk));
    writer.stderr.on("data", (chunk) => destinationErrors.receive(chunk));
    reader.on("error", (error) => finish(error));
    writer.on("error", (error) => finish(error));
    const failure = () => new Error(`内存转发失败（来源退出码 ${sourceCode} / 目标退出码 ${destinationCode}）：${[sourceErrors.text(), destinationErrors.text()].filter(Boolean).join("\n") || "SSH 不可用"}`);
    reader.on("close", (code) => { sourceCode = code; if (destinationCode !== undefined) finish(sourceCode === 0 && destinationCode === 0 ? null : failure()); });
    writer.on("close", (code) => { destinationCode = code; if (sourceCode !== undefined) finish(sourceCode === 0 && destinationCode === 0 ? null : failure()); });
    writer.stdin.on("error", () => {});
    writer.stdin.write(guarded.header);
    reader.stdout.pipe(writer.stdin);
    reader.stdin.on("error", () => {});
    reader.stdin.end(Buffer.from(paths.map((name) => `${name}\0`).join(""), "utf8"));
  });
}

async function removeStaleRemoteFiles(destination, scope, paths, timeoutMs) {
  // Preserve the legacy entry as a preview. Removal uses the explicit double-confirmed API.
  throw confirmationRequired({ method: "sync.deletePath", target: destination, relativePath: scope,
    absolutePaths: paths.map(name => path.posix.join(destination.remotePath, directSyncRelativePath(name))),
    requires: ["confirm", "pathConfirmed", "secondConfirmation", "confirmedAbsolutePath"] });
}

async function relayServerToServer(source, destination, relativePath, directory, timeoutMs) {
  const sourceFiles = (await inspectRemoteScope(source, relativePath, directory, timeoutMs, directory)).files;
  const destinationFiles = (await inspectRemoteScope(destination, relativePath, directory, timeoutMs)).files;
  if (directory) {
    const target = path.posix.join(destination.remotePath, relativePath);
    const guard = `root=$(realpath -e -- ${shellQuote(destination.remotePath)}) && target=$(realpath -m -- ${shellQuote(target)}) && case "$target" in "$root"/*) ;; *) exit 72;; esac`;
    await runSsh(destination, `${guard} && mkdir -p -- ${shellQuote(target)}`, timeoutMs);
  }
  const changed = Object.keys(sourceFiles).filter((name) => sourceFiles[name].sha256 !== destinationFiles[name]?.sha256).sort();
  const stale = Object.keys(destinationFiles).filter((name) => !sourceFiles[name]).sort();
  if (stale.length) await removeStaleRemoteFiles(destination, relativePath, stale, timeoutMs);
  await relayTarFiles(source, destination, changed, timeoutMs, { expectedFiles: sourceFiles });
  const verified = (await inspectRemoteScope(destination, relativePath, directory, timeoutMs)).files;
  if (JSON.stringify(Object.entries(sourceFiles).sort()) !== JSON.stringify(Object.entries(verified).sort()))
    throw new Error("本机内存转发后内容 SHA256 不一致；同步保持待处理。");
  return { ok: true, source, destination, relativePath, directory, deletedStale: stale.length > 0, transferredFiles: changed.length, verification: "sha256", transport: "memory-relay" };
}

async function listPlanLogPaths(options = {}) {
  const source = directSyncTarget(options.source, "来源");
  const statePath = directSyncRelativePath(options.statePath);
  if (!statePath.startsWith("simple_cluster/tmp/cluster_scheduler/") || !statePath.endsWith("_state.json"))
    throw new Error("Plan 状态文件路径不受支持。");
  const text = await runSsh(source, `cat -- ${shellQuote(path.posix.join(source.remotePath, statePath))}`, transferTimeoutMs(source, options));
  if (Buffer.byteLength(text, "utf8") > 20 * 1024 * 1024) throw new Error("Plan 状态文件过大。");
  return { ok: true, paths: planLogPathsFromState(JSON.parse(text), options.planFile) };
}

function planLogPathsFromState(state, planFile) {
  const expectedPlan = String(planFile || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const actualPlan = String(state.plan || "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (!expectedPlan || actualPlan !== expectedPlan) throw new Error("Plan 状态文件与目标 Plan 不匹配。");
  const paths = new Set();
  const add = (raw) => {
    if (!raw) return;
    const relative = directSyncRelativePath(raw);
    if (!relative.startsWith("simple_cluster/tmp/cluster_scheduler/") && !relative.startsWith("simple_cluster/debug_runs/") && !relative.startsWith("tmp/tmux_logs/"))
      throw new Error(`Plan 日志路径超出允许范围：${relative}`);
    paths.add(relative);
  };
  add(state.scheduler_log);
  for (const key of ["completed_experiments", "failed_experiments", "stopped_experiments", "running_experiments", "testing_experiments"])
    for (const row of Array.isArray(state[key]) ? state[key] : []) add(row?.log_path);
  return [...paths].sort();
}

async function projectInventory(options = {}) {
  const source = options.projectBinding !== undefined
    ? resolveProjectBoundUpload(options.localPath, { ...options, server: options.source })
    : directSyncTarget(options.source, "来源");
  if (options.managedCodeManifest === true) {
    const previous = await withFileResourceLeases([fileResourceInput("读取代码同步清单", source.remotePath,
      ["simple_cluster/code_sync_manifest.json", "zlk_cluster/code_sync_manifest.json"], remoteResourceServer(source), "read")],
      () => readRemoteCodeManifest(source, { nonInteractive: true }));
    if (previous && (!previous.manifest || typeof previous.manifest !== "object"
      || !previous.manifest.files || typeof previous.manifest.files !== "object" || Array.isArray(previous.manifest.files)
      || Object.keys(previous.manifest.files).some(file => !isSafeRemoteManagedPath(file))))
      throw new Error("远端旧代码清单无效，无法核实同步范围。");
    return { ok: true, remotePath: source.remotePath, managedCodeManifest: previous ? previous.manifest.files : null };
  }
  const relativePath = options.relativePath === undefined ? "." : String(options.relativePath) === "." ? "." : directSyncRelativePath(options.relativePath);
  const recursive = options.recursive !== false;
  if (options.scopePaths !== undefined && !Array.isArray(options.scopePaths)) throw new Error("清单范围必须是路径数组。");
  const scopePaths = options.scopePaths === undefined ? null : options.scopePaths.map((item) => String(item) === "." ? "." : directSyncRelativePath(item));
  if (scopePaths && scopePaths.length > 5000) throw new Error("一次清单最多 5000 个范围路径。");
  if (scopePaths && Buffer.byteLength(JSON.stringify(scopePaths), "utf8") > 1048576) throw new Error("清单范围超过 1 MiB。");
  const artifactFiles = options.inventoryPurpose === "declared-artifacts";
  const artifactExcluded = options.excludedPaths === undefined ? [] : options.excludedPaths;
  if (!Array.isArray(artifactExcluded) || artifactExcluded.length > 5000
      || artifactExcluded.some(item => typeof item !== "string" || !isSafeRemoteManagedPath(item) || directSyncRelativePath(item) !== item)
      || Buffer.byteLength(JSON.stringify(artifactExcluded), "utf8") > 1048576
      || artifactExcluded.length && !artifactFiles) throw new Error("声明产物排除范围无效。");
  const workerOutputs = options.inventoryPurpose === "worker-sync";
  const codeResidual = options.inventoryPurpose === "code-residual";
  const filter = options.codeFilter && { ...options.codeFilter, held: options.codeFilter.held === undefined ? [] : options.codeFilter.held };
  if (codeResidual && (options.metadataOnly !== true || !Array.isArray(scopePaths) || !filter || typeof filter.explicitOnly !== "boolean"
    || ![filter.includes, filter.topExcluded, filter.nestedExcluded, filter.generated, filter.held].every(Array.isArray)
    || filter.includes.some(item => typeof item !== "string" || !isSafeRemoteManagedPath(item))
    || filter.held.some(item => !item || typeof item.path !== "string" || !isSafeRemoteManagedPath(item.path) || typeof item.directory !== "boolean")
    || [...filter.topExcluded, ...filter.nestedExcluded, ...filter.generated].some(item =>
      typeof item !== "string" || !item || item === "." || item === ".." || /[\\/:\0\r\n]/.test(item))))
    throw new Error("旧代码查询范围无效。");
  if (artifactFiles && (!scopePaths?.length || scopePaths.includes("."))) throw new Error("声明产物清单必须限定明确的项目内范围。");
  const outputPath = /^(?:work_dirs|work_dir)(?:\/|$)/i.test(relativePath);
  if (relativePath !== "." && !projectTreePathAllowed(relativePath, artifactFiles || workerOutputs && outputPath)) throw new Error("清单目录属于机器状态。");
  const script = projectInventoryScript(options.metadataOnly === true, artifactFiles, workerOutputs, codeResidual ? filter : undefined, artifactExcluded.length > 0);
  const command = `python3 -c ${shellQuote(script)} ${shellQuote(source.remotePath)} ${shellQuote(relativePath)} ${recursive ? "1" : "0"} ${shellQuote(codeResidual ? "@stdin-code" : artifactExcluded.length ? "@stdin-artifact" : scopePaths ? "@stdin" : "null")}`;
  const readPaths = scopePaths?.length && !scopePaths.includes(".") ? scopePaths : [relativePath];
  const read = () => scopePaths ? runRemoteBatchSsh(source, command, scopePaths, transferTimeoutMs(source, options), { remoteMutation: false, stage: "产物清单校验",
    ...(codeResidual ? { completeCodeInventory: true, stdinData: Buffer.from(JSON.stringify(filter) + "\n" + scopePaths.map(value => value + "\0").join(""), "utf8") }
      : artifactExcluded.length ? { stdinData: Buffer.from(JSON.stringify(artifactExcluded) + "\n" + scopePaths.map(value => value + "\0").join(""), "utf8") } : {}) })
    : runSsh(source, command, transferTimeoutMs(source, options), { foregroundRead: true });
  let output;
  if (codeResidual) {
    const checkResources = async () => {
      const inspection = await hostOperationLease.inspect();
      if (!inspection || !Array.isArray(inspection.records)) throw new Error("文件操作状态未核实，无法确认代码范围。");
      const server = remoteResourceServer(source), root = path.posix.normalize(source.remotePath);
      const overlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
      const selected = scopePaths || ["."];
      const relevant = (relative, targetType) => {
        if (filter.held.some(item => item.directory && (relative === item.path || relative.startsWith(item.path + "/")))) return false;
        if (targetType === "file" && filter.held.some(item => !item.directory && relative === item.path)) return false;
        const parts = relative.toLowerCase().split("/");
        if (parts.slice(0, -1).some(part => filter.generated.includes(part))) return false;
        const explicit = filter.includes.some(value => overlap(relative, value));
        if (!filter.explicitOnly && !explicit && (filter.topExcluded.includes(parts[0]) || parts.slice(1, -1).some(part => filter.nestedExcluded.includes(part)))) return false;
        return selected.includes(".") || selected.some(value => overlap(relative, value));
      };
      if ((inspection.records || []).some(record => (record.resources || []).some(resource => {
        if (!selected.length || resource.access === "read" || resource.server !== server) return false;
        const target = path.posix.normalize(resource.target);
        return target === root || root.startsWith(target + "/") || target.startsWith(root + "/") && relevant(target.slice(root.length + 1), resource.targetType);
      }))) throw new Error("代码范围存在未结束的文件操作，未确认同步就绪。");
    };
    const input = fileResourceInput("读取代码范围", source.remotePath, [source.remotePath], remoteResourceServer(source), "read");
    input.resources[0].codeScope = { ...filter, scopes: scopePaths };
    output = await withFileResourceLeases([input], async () => {
      await checkResources(); const result = await read(); await checkResources(); return result;
    });
  } else if (artifactExcluded.length) {
    const input = fileResourceInput("读取项目清单", source.remotePath, [source.remotePath], remoteResourceServer(source), "read");
    input.resources[0].codeScope = { explicitOnly: true, scopes: scopePaths, includes: [], topExcluded: [], nestedExcluded: [], generated: [],
      held: artifactExcluded.map(file => ({ path: file, directory: true })) };
    output = await withFileResourceLeases([input], read);
  } else output = await withFileResourceLeases([fileResourceInput("读取项目清单", source.remotePath, readPaths, remoteResourceServer(source), "read")], read);
  const result = JSON.parse(output);
  if (!result.files || typeof result.files !== "object" || Array.isArray(result.files)) throw new Error("远端项目清单无效。");
  if (codeResidual && [result.files, result.unverifiedFiles || {}].some(entries =>
    Object.keys(entries).some(file => Buffer.from(file, "utf8").toString("utf8") !== file)))
    throw new Error("远端代码清单包含无法表示的文件路径，未核实同步范围。");
  return { ok: true, files: result.files, unverifiedFiles: result.unverifiedFiles || {}, ...(options.metadataOnly === true ? { comparisonBasis: "metadata" } : {}), hashedFiles: result.hashedFiles, reusedFiles: result.reusedFiles, cacheRows: result.cacheRows, cacheStatus: result.cacheStatus };
}

async function projectFileStats(options = {}) {
  const source = directSyncTarget(options.source, "来源");
  if (!Array.isArray(options.paths) || !options.paths.length) throw new Error("文件属性查询必须提供 paths，且不能扫描整个项目。");
  if (options.paths.length > 128) throw new Error("一次最多查询 128 个项目内文件属性。");
  const paths = [...new Map(options.paths.map((item) => {
    const relative = directSyncRelativePath(item);
    if (!projectTreePathAllowed(relative)) throw new Error(`文件属性路径属于插件或机器状态：${relative}`);
    return [relative, relative];
  })).values()];
  const script = [
    "import json,os,stat,sys",
    "root=os.path.realpath(sys.argv[1]); paths=json.loads(sys.argv[2]); files={}; missing=[]",
    "for rel in paths:",
    " parts=rel.split('/')",
    " if any(part in ('','.','..') for part in parts): raise ValueError('unsafe path')",
    " cursor=root",
    " for part in parts:",
    "  cursor=os.path.join(cursor,part)",
    "  if os.path.islink(cursor): raise ValueError('symlink path: '+rel)",
    " full=os.path.realpath(cursor)",
    " if os.path.commonpath((root,full))!=root: raise ValueError('path outside project: '+rel)",
    " try: st=os.stat(full,follow_symlinks=False)",
    " except FileNotFoundError: missing.append(rel); continue",
    " if not stat.S_ISREG(st.st_mode): raise ValueError('not a regular file: '+rel)",
    " files[rel]={'size':int(st.st_size),'modifiedAtMs':int(st.st_mtime_ns//1000000)}",
    "print(json.dumps({'files':files,'missing':missing},ensure_ascii=False,separators=(',',':')))"
  ].join("\n");
  const output = await runSsh(source, `python3 -c ${shellQuote(script)} ${shellQuote(source.remotePath)} ${shellQuote(JSON.stringify(paths))}`, transferTimeoutMs(source, options));
  const result = JSON.parse(output);
  if (!result.files || typeof result.files !== "object" || Array.isArray(result.files)) throw new Error("远端文件属性响应无效。");
  return { ok: true, files: result.files, missing: Array.isArray(result.missing) ? result.missing : [] };
}

function projectInventoryScript(metadataOnly = false, artifactFiles = false, workerOutputs = false, codeFilter, artifactExclusions = false) {
  return [
    ...(DISABLE_REMOTE_HASH_CACHE ? ["import sys; sys.dont_write_bytecode=True"] : []),
    "import hashlib,json,os,sqlite3,stat as statmod,sys,time,threading",
    "SQLITE_INT64_SPAN=1<<64",
    "def sql_int(value):",
    " value=int(value)",
    " if value>=1<<63: value-=SQLITE_INT64_SPAN",
    " return value",
    "def content_identity(st): return (int(st.st_size),int(st.st_mtime_ns))",
    "def cache_identity(st): return (sql_int(st.st_dev),sql_int(st.st_ino),int(st.st_size),int(st.st_mtime_ns),sql_int(st.st_ctime_ns))",
    "from concurrent.futures import ThreadPoolExecutor,wait,FIRST_COMPLETED",
    "root=os.path.realpath(sys.argv[1]); relroot=sys.argv[2]; recursive=sys.argv[3]=='1'; found={}; unverified={}; updates=[]; hashed=0; reused=0",
    ...(codeFilter ? ["code_filter=json.loads(sys.stdin.buffer.readline().decode('utf-8'))"] : []),
    ...(artifactExclusions ? ["artifact_excluded=json.loads(sys.stdin.buffer.readline().decode('utf-8'))"] : []),
    "if len(sys.argv)>4 and sys.argv[4] in ('@stdin','@stdin-code','@stdin-artifact'):",
    " raw=sys.stdin.buffer.read(1048577)",
    " if len(raw)>1048576: raise ValueError('inventory scopes exceed 1 MiB')",
    " scopes=[item.decode('utf-8') for item in raw.split(b'\\0') if item]",
    " if len(scopes)>5000: raise ValueError('inventory scopes exceed 5000 paths')",
    "else: scopes=json.loads(sys.argv[4]) if len(sys.argv)>4 else None",
    "if scopes is not None and any(scope!='.' and (scope.startswith('/') or any(part in ('','.','..') for part in scope.split('/'))) for scope in scopes): raise ValueError('unsafe inventory scope')",
    "scope_set=set(scopes or []); scope_ancestors=set()",
    "for scope in scope_set:",
    " parts=scope.split('/')",
    " for index in range(1,len(parts)): scope_ancestors.add('/'.join(parts[:index]))",
    "progress_lock=threading.Lock(); progress={'bytes':0,'files':0,'at':0}",
    "def report_progress(byte_count=0,file_count=0,force=False):",
    " with progress_lock:",
    "  progress['bytes']+=byte_count; progress['files']+=file_count; now=time.monotonic()",
    "  if force or now-progress['at']>=0.25:",
    "   sys.stderr.write('SIMPLE_PROGRESS '+json.dumps({'phase':'hashing','processedBytes':progress['bytes'],'processedFiles':progress['files'],'cacheHits':reused,'cacheRehash':hashed,'cacheStatus':cache_status})+chr(10)); sys.stderr.flush(); progress['at']=now",
    "scan_count=0; scan_at=0",
    "def report_scan(count=0,force=False):",
    " global scan_count,scan_at",
    " scan_count+=count; now=time.monotonic()",
    " if force or now-scan_at>=0.25:",
    "  sys.stderr.write('SIMPLE_PROGRESS '+json.dumps({'phase':'preparing','processedFiles':scan_count})+chr(10)); sys.stderr.flush(); scan_at=now",
    "blocked={'.git','.vscode','.codex','.agents','.coding-tools','.local-gpt','.runtime','clean_dir','zlk_cluster'}",
    "ordinary_exclusions={'.venv','venv','env','node_modules','__pycache__','.cache','.pytest_cache','.mypy_cache','.ruff_cache','.tox'}",
    ...(codeFilter ? [
    "def code_allowed(rel,isdir=False):",
    " if any((rel==item['path'] and (item['directory'] or not isdir)) or (item['directory'] and rel.startswith(item['path']+'/')) for item in code_filter.get('held',[])): return False",
    " parts=rel.lower().split('/'); includes=code_filter['includes']",
    " if any(p in code_filter['generated'] for p in (parts if isdir else parts[:-1])): return False",
    " if any(rel==s or rel.startswith(s+'/') or s.startswith(rel+'/') for s in includes): return True",
    " if code_filter['explicitOnly']: return True",
    " if not isdir and (parts[-1]=='.env' or parts[-1].startswith('.env.') or parts[-1].endswith(('.writing','.pending')) or '.tmp.' in parts[-1] or parts[-1].endswith('.tmp') or '.upload.' in parts[-1]): return False",
    " return parts[0] not in code_filter['topExcluded'] and not (isdir and any(p in code_filter['nestedExcluded'] for p in parts[1:]))",
    ] : []),
    "def allowed(rel,isdir=False):",
    " parts=rel.replace(os.sep,'/').lower().split('/')",
    ...(artifactExclusions ? [" normalized=rel.replace(os.sep,'/');",
      " if any(normalized==item or normalized.startswith(item+'/') for item in artifact_excluded): return False"] : []),
    ` artifacts=${artifactFiles ? "True" : "False"} or (${workerOutputs ? "True" : "False"} and parts[0] in ('work_dirs','work_dir'))`,
    " if (parts[0]=='tmp' and len(parts)>1 and parts[1]!='result') or any(p in blocked for p in parts): return False",
    ...(codeFilter ? [] : [" if not artifacts and any(p in ordinary_exclusions for p in parts): return False"]),
    " if any(p.startswith('.simple-sftp-stage-') or p=='.simple-sftp-staging' or '.simple-sftp-partial-' in p for p in parts): return False",
    " if len(parts)>2 and parts[:2]==['experiments','results'] and parts[-1].endswith('.csv.lock'): return False",
    " if not artifacts and parts[0]=='work_dirs' and parts[-1]=='.tb_mean.lock': return False",
    ...(codeFilter ? [] : [" if not artifacts and parts[-1].startswith('.env'): return False"]),
    " if not (artifacts and parts[0] in ('work_dirs','work_dir')) and parts[-1] in ('plan_sync_ledger.json','project_mirror_state.json'): return False",
    " if parts[0]!='simple_cluster': return True",
    " if len(parts)<2: return True",
    " if parts[1] in ('results','debug_runs'): return True",
    " if parts[1]=='tmp' and len(parts)==2: return isdir",
    " if parts[1]=='tmp' and len(parts)>2 and parts[2]=='tmux_logs': return True",
    " if parts[1]=='tmp' and len(parts)>2 and parts[2]=='cluster_scheduler': return (len(parts)==3 and isdir) or (len(parts)>3 and parts[3]=='logs') or (len(parts)==4 and parts[-1].endswith('.log'))",
    " return False",
    "def in_scope(rel,isdir=False):",
    " if scopes is None or '.' in scope_set: return True",
    " parts=rel.split('/')",
    " return (isdir and rel in scope_ancestors) or any('/'.join(parts[:index]) in scope_set for index in range(1,len(parts)+1))",
    "parts=[] if relroot=='.' else relroot.split('/')",
    "if any(p in ('','.','..') for p in parts): raise ValueError('unsafe inventory path')",
    "if any(os.path.islink(os.path.join(root,*parts[:i])) for i in range(1,len(parts)+1)): raise ValueError('symlink inventory path')",
    "target=os.path.join(root,*parts)",
    "if os.path.commonpath((root,os.path.realpath(target)))!=root: raise ValueError('inventory path outside project')",
    "if not os.path.isdir(root): raise ValueError('INVENTORY_ROOT_UNAVAILABLE')",
    "try: target_info=os.stat(target,follow_symlinks=False)",
    "except FileNotFoundError: print(json.dumps({'files':{}})); sys.exit(0)",
    "if not (statmod.S_ISDIR(target_info.st_mode) or statmod.S_ISREG(target_info.st_mode)): raise ValueError('INVENTORY_TARGET_TYPE')",
    ...(metadataOnly ? [] : [
    "cache={}; db=None; cache_status='ready'; cache_at=time.monotonic(); update_bytes=0; cache_root=hashlib.sha256(root.encode('utf-8')).hexdigest()",
    ...(DISABLE_REMOTE_HASH_CACHE ? ["cache_status='disabled'"] : [
    "try:",
    " cache_dir=os.environ.get('SIMPLE_SFTP_HASH_CACHE_DIR') or os.path.join(os.path.expanduser('~'),'.cache','simple-sftp')",
    " os.makedirs(cache_dir,mode=0o700,exist_ok=True)",
    " db=sqlite3.connect(os.path.join(cache_dir,'project-inventory.sqlite3'),timeout=5)",
    " db.execute('CREATE TABLE IF NOT EXISTS hashes (root TEXT NOT NULL, path TEXT NOT NULL, dev INTEGER NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, ctime_ns INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(root,path))')",
    "except (OSError,sqlite3.Error):",
    " if db is not None: db.close()",
    " db=None; cache={}; cache_status='unavailable'",
    ]),
    ]),
    "def fail_walk(error): raise error",
    "def scoped_walk():",
    " if scopes is None or '.' in scope_set or not recursive: roots=[relroot] if scopes is None or scope_set else []",
    " else:",
    "  roots=[]; retained=set()",
    "  for scope in sorted(scope_set,key=lambda value:(len(value.split('/')),value)):",
    "   candidate=scope if relroot=='.' or scope.startswith(relroot+'/') else relroot if scope==relroot or relroot.startswith(scope+'/') else None",
    "   if candidate is None or any('/'.join(candidate.split('/')[:i]) in retained for i in range(1,len(candidate.split('/'))+1)): continue",
    "   retained.add(candidate); roots.append(candidate)",
    " for relative in roots:",
    "  pieces=[] if relative=='.' else relative.split('/')",
    "  if relative!='.' and not allowed(relative,True): continue",
    "  cursor=root",
    "  for piece in pieces:",
    "   cursor=os.path.join(cursor,piece)",
    "   if os.path.islink(cursor): raise ValueError('symlink inventory scope: '+relative)",
    "  if os.path.commonpath((root,os.path.realpath(cursor)))!=root: raise ValueError('inventory scope outside project')",
    "  try: info=os.stat(cursor,follow_symlinks=False)",
    "  except FileNotFoundError: continue",
    "  if statmod.S_ISREG(info.st_mode): yield (os.path.dirname(cursor),[],[os.path.basename(cursor)])",
    "  elif statmod.S_ISDIR(info.st_mode):",
    "   if recursive: yield from os.walk(cursor,followlinks=False,onerror=fail_walk)",
    "   else: yield (cursor,[],[name for name in os.listdir(cursor) if not os.path.isdir(os.path.join(cursor,name))])",
    "  else: raise ValueError('INVENTORY_SCOPE_TYPE: '+relative)",
    "walk=scoped_walk()",
    "names=[]",
    "for current,dirs,files in walk:",
    " report_scan(1)",
    ...(metadataOnly && !codeFilter ? [" if scan_count>100000: raise ValueError('METADATA_ENTRY_LIMIT')"] : []),
    ...(codeFilter ? [
    " if recursive:",
    "  relevant=[d for d in dirs if allowed(os.path.relpath(os.path.join(current,d),root),True) and in_scope(os.path.relpath(os.path.join(current,d),root).replace(os.sep,'/'),True) and code_allowed(os.path.relpath(os.path.join(current,d),root).replace(os.sep,'/'),True)]",
    "  if any(os.path.islink(os.path.join(current,d)) for d in relevant): raise ValueError('symlink code scope')",
    "  dirs[:]=relevant",
    ] : [" if recursive: dirs[:]=[d for d in dirs if allowed(os.path.relpath(os.path.join(current,d),root),True) and in_scope(os.path.relpath(os.path.join(current,d),root).replace(os.sep,'/'),True) and not os.path.islink(os.path.join(current,d))]"]),
    " for name in files:",
    "  full=os.path.join(current,name); rel=os.path.relpath(full,root).replace(os.sep,'/')",
    codeFilter ? "  if allowed(rel) and in_scope(rel) and code_allowed(rel): names.append((rel,full))" : "  if allowed(rel) and in_scope(rel): names.append((rel,full))",
    "  report_scan(1)",
    ...(metadataOnly && !codeFilter ? ["  if scan_count>100000 or len(names)>50000: raise ValueError('METADATA_ENTRY_LIMIT')"] : []),
    "report_scan(force=True)",
    ...(metadataOnly ? [
    "for rel,full in names:",
    " try:",
    "  physical=os.path.realpath(full)",
    "  if physical!=os.path.abspath(full) or os.path.commonpath((root,physical))!=root: raise ValueError('symlink or escaped metadata path')",
    "  info=os.lstat(full)",
    "  if not statmod.S_ISREG(info.st_mode): raise ValueError('metadata target changed type')",
    "  found[rel]={'size':info.st_size,'modifiedAtMs':info.st_mtime_ns//1000000,'changedAtMs':info.st_ctime_ns//1000000,'device':str(info.st_dev),'inode':str(info.st_ino),'contentRevision':str(info.st_mtime_ns)+':'+str(info.st_ctime_ns)}",
    " except (OSError,ValueError) as exc: unverified[rel]=type(exc).__name__",
    " report_scan(1)",
    "print(json.dumps({'files':found,'unverifiedFiles':unverified,'comparisonBasis':'metadata'},ensure_ascii=False,separators=(',',':')))",
    "sys.exit(0)",
    ] : []),
    "if db is not None:",
    " try:",
    "  for offset in range(0,len(names),512):",
    "   wanted=[item[0] for item in names[offset:offset+512]]",
    "   for row in db.execute('SELECT path,dev,ino,size,mtime_ns,ctime_ns,sha256 FROM hashes WHERE root=? AND path IN ('+','.join('?' for _ in wanted)+')',(cache_root,*wanted)): cache[row[0]]=tuple(row[1:])",
    " except sqlite3.Error: cache={}; cache_status='read-failed'; db.close(); db=None",
    "def flush_inventory_cache(force=False):",
    " global update_bytes,cache_at,db,cache_status",
    " if db is None: updates.clear(); return",
    " if not updates or not (force or len(updates)>=32 or update_bytes>=67108864 or time.monotonic()-cache_at>=1): return",
    " try:",
    "  db.executemany('INSERT INTO hashes (root,path,dev,ino,size,mtime_ns,ctime_ns,sha256) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET dev=excluded.dev,ino=excluded.ino,size=excluded.size,mtime_ns=excluded.mtime_ns,ctime_ns=excluded.ctime_ns,sha256=excluded.sha256',updates)",
    "  db.commit()",
    " except (OSError,sqlite3.Error): db.close(); db=None; cache_status='write-failed'",
    " updates.clear(); update_bytes=0; cache_at=time.monotonic()",
    "def inspect(item):",
    " rel,full=item",
    " try:",
    "  stat=os.lstat(full)",
    "  if statmod.S_ISLNK(stat.st_mode): return (rel,None,None,None)",
    "  if not statmod.S_ISREG(stat.st_mode): return (rel,None,None,'文件读取期间消失或不是普通文件')",
    "  identity=cache_identity(stat)",
    "  cached=cache.get(rel)",
    "  if cached is not None and cached[:5]==identity:",
    "   flags=os.O_RDONLY|getattr(os,'O_NOFOLLOW',0); descriptor=os.open(full,flags)",
    "   try: opened=os.fstat(descriptor)",
    "   finally: os.close(descriptor)",
    "   closed=os.lstat(full)",
    "   if statmod.S_ISREG(opened.st_mode) and not statmod.S_ISLNK(closed.st_mode) and identity[:4]==cache_identity(opened)[:4] and identity==cache_identity(closed): return (rel,{'sha256':cached[5],'size':closed.st_size,'modifiedAtMs':closed.st_mtime_ns//1000000,'changedAtMs':closed.st_ctime_ns//1000000,'device':str(closed.st_dev),'inode':str(closed.st_ino)},None,None)",
    "  with open(full,'rb') as stream:",
    "   before=os.fstat(stream.fileno()); h=hashlib.sha256()",
    "   for chunk in iter(lambda:stream.read(1048576),b''): h.update(chunk); report_progress(len(chunk))",
    "   after=os.fstat(stream.fileno())",
    "  closed=os.lstat(full)",
    "  if content_identity(stat)!=content_identity(before) or content_identity(before)!=content_identity(after) or content_identity(after)!=content_identity(closed) or cache_identity(stat)[:2]!=cache_identity(before)[:2] or cache_identity(before)[:2]!=cache_identity(after)[:2] or cache_identity(after)[:2]!=cache_identity(closed)[:2] or cache_identity(stat)!=cache_identity(closed):",
    "   return (rel,None,None,'文件校验期间发生变化')",
    "  digest=h.hexdigest()",
    "  return (rel,{'sha256':digest,'size':closed.st_size,'modifiedAtMs':closed.st_mtime_ns//1000000,'changedAtMs':closed.st_ctime_ns//1000000,'device':str(closed.st_dev),'inode':str(closed.st_ino)},(cache_root,rel,*cache_identity(closed),digest),None)",
    " except (FileNotFoundError,PermissionError,OSError) as exc:",
    "  return (rel,None,None,type(exc).__name__)",
    "with ThreadPoolExecutor(max_workers=8) as pool:",
    " remaining=iter(names); pending=set()",
    " def fill_pending():",
    "  while len(pending)<16:",
    "   item=next(remaining,None)",
    "   if item is None: break",
    "   pending.add(pool.submit(inspect,item))",
    " fill_pending()",
    " while pending:",
    "  done,pending=wait(pending,return_when=FIRST_COMPLETED)",
    "  for future in done:",
    "   rel,entry,update,error=future.result()",
    "   if error: unverified[rel]=error",
    "   elif entry:",
    "    found[rel]=entry",
    "    if update: hashed+=1; updates.append(update); update_bytes+=entry['size']",
    "    else: reused+=1",
    "   flush_inventory_cache(); report_progress(file_count=1)",
    "  fill_pending()",
    "flush_inventory_cache(True)",
    "if db is not None:",
    " try:",
    "  count=int(db.execute('SELECT COUNT(*) FROM hashes').fetchone()[0])",
    "  if count>250000:",
    "   db.execute('DELETE FROM hashes WHERE rowid IN (SELECT rowid FROM hashes ORDER BY rowid LIMIT ?)',(count-250000,))",
    "   db.commit()",
    " except (OSError,sqlite3.Error): pass",
    " finally: db.close()",
    "report_progress(force=True)",
    "print(json.dumps({'files':found,'unverifiedFiles':unverified,'hashedFiles':hashed,'reusedFiles':reused,'cacheRows':len(cache),'cacheStatus':cache_status},separators=(',',':')))",
  ].join("\n");
}

function projectTreePathAllowed(relative, includeArtifactFiles = false) {
  const parts = String(relative || "").toLowerCase().split("/");
  if (parts.some(part => part.startsWith(".simple-sftp-stage-") || part === ".simple-sftp-staging" || part.includes(".simple-sftp-partial-"))) return false;
  if (parts[0] === "tmp" && parts.length > 1 && parts[1] !== "result" || parts.some((part) => [".git", ".vscode", ".codex", ".agents", ".coding-tools", ".local-gpt", ".runtime", "clean_dir", "zlk_cluster"].includes(part)) || !includeArtifactFiles && parts.some((part) => [".venv", "venv", "env", "node_modules", "__pycache__", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox"].includes(part))) return false;
  if (parts[0] === "experiments" && parts[1] === "results" && parts.at(-1).endsWith(".csv.lock")) return false;
  if (!includeArtifactFiles && parts[0] === "work_dirs" && parts.at(-1) === ".tb_mean.lock") return false;
  if (!includeArtifactFiles && parts.at(-1).startsWith(".env")) return false;
  if (!(includeArtifactFiles && ["work_dirs", "work_dir"].includes(parts[0])) && ["plan_sync_ledger.json", "project_mirror_state.json"].includes(parts.at(-1))) return false;
  if (parts[0] !== "simple_cluster" || parts.length < 2) return true;
  if (["results", "debug_runs"].includes(parts[1])) return true;
  if (parts[1] !== "tmp") return false;
  if (parts.length === 2 || parts[2] === "tmux_logs") return true;
  if (parts[2] === "cluster_scheduler") return parts.length === 3 || parts[3] === "logs" || parts.length === 4 && parts.at(-1).endsWith(".log");
  return false;
}

async function projectTree(options = {}) {
  const source = directSyncTarget(options.source, "来源");
  const relativePath = String(options.relativePath || ".") === "." ? "." : directSyncRelativePath(options.relativePath);
  const workerOutputs = options.inventoryPurpose === "worker-sync";
  const allowed = relative => projectTreePathAllowed(relative, workerOutputs && /^(?:work_dirs|work_dir)(?:\/|$)/i.test(relative));
  if (relativePath !== "." && !allowed(relativePath)) throw new Error("远端目录属于机器状态，不可纳入同步范围。");
  const output = await (projectTreeTransport || runSsh)(source, `python3 -c ${shellQuote(projectTreeScript())} ${shellQuote(source.remotePath)} ${shellQuote(relativePath)}`, transferTimeoutMs(source, options));
  const result = JSON.parse(output);
  if (!Array.isArray(result.entries) || typeof result.exists !== "boolean") throw new Error("远端目录清单无效。");
  return { ok: true, relativePath, exists: result.exists, entries: result.entries.filter((entry) => allowed(entry.path)).sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)) };
}

function projectTreeScript() {
  return [
    "import json,os,stat,sys",
    "root=os.path.realpath(sys.argv[1]); rel=sys.argv[2]",
    "parts=[] if rel=='.' else rel.split('/')",
    "if any(p in ('','.','..') for p in parts): raise ValueError('unsafe tree path')",
    "if any(os.path.islink(os.path.join(root,*parts[:i])) for i in range(1,len(parts)+1)): raise ValueError('symlink tree path')",
    "target=os.path.join(root,*parts)",
    "if os.path.commonpath((root,os.path.realpath(target)))!=root: raise ValueError('tree directory outside project')",
    "if not os.path.isdir(root): raise ValueError('TREE_ROOT_UNAVAILABLE')",
    "try: info=os.stat(target,follow_symlinks=False)",
    "except FileNotFoundError: print(json.dumps({'entries':[],'exists':False})); sys.exit(0)",
    "if not stat.S_ISDIR(info.st_mode): raise ValueError('TREE_TARGET_NOT_DIRECTORY')",
    "entries=[]; processed=0",
    "for item in os.scandir(target):",
    " processed+=1",
    " if processed>50000: raise ValueError('TREE_ENTRY_LIMIT')",
    " if processed%32==0: print('SIMPLE_PROGRESS '+json.dumps({'phase':'verifying','processedFiles':processed}),file=sys.stderr,flush=True)",
    " if item.is_symlink(): continue",
    " try:",
    "  directory=item.is_dir(follow_symlinks=False)",
    "  if not directory and not item.is_file(follow_symlinks=False): continue",
    "  info=item.stat(follow_symlinks=False)",
    " except FileNotFoundError: continue",
    " name=item.name; child=name if rel=='.' else rel+'/'+name",
    " entries.append({'name':name,'path':child,'directory':directory,'size':None if directory else info.st_size,'modifiedAtMs':info.st_mtime_ns//1000000})",
    "print(json.dumps({'entries':entries,'exists':True},ensure_ascii=False,separators=(',',':')))",
  ].join("\n");
}

function projectTreeStateScript() {
  return [
    "import json,os,stat,sys",
    "root=os.path.realpath(sys.argv[1]); rel=sys.argv[2]; parts=[] if rel=='.' else rel.split('/')",
    "if any(p in ('','.','..') for p in parts): raise ValueError('unsafe tree path')",
    "if any(os.path.islink(os.path.join(root,*parts[:i])) for i in range(1,len(parts)+1)): raise ValueError('symlink tree path')",
    "target=os.path.join(root,*parts)",
    "if os.path.commonpath((root,os.path.realpath(target)))!=root: raise ValueError('tree directory outside project')",
    "if not os.path.isdir(root): raise ValueError('TREE_ROOT_UNAVAILABLE')",
    "try: info=os.stat(target,follow_symlinks=False)",
    "except FileNotFoundError: print(json.dumps({'exists':False})); sys.exit(0)",
    "if not stat.S_ISDIR(info.st_mode): raise ValueError('TREE_TARGET_NOT_DIRECTORY')",
    "with os.scandir(target) as entries: empty=next(entries,None) is None",
    "result={'exists':True,'empty':empty}",
    "if len(sys.argv)>3 and sys.argv[3]=='1':",
    " directories=[]; recursive_empty=True",
    " def fail_walk(error): raise error",
    " for current,dirs,files in os.walk(target,followlinks=False,onerror=fail_walk):",
    "  if files or any(os.path.islink(os.path.join(current,name)) for name in dirs): recursive_empty=False; break",
    "  directories.extend(os.path.relpath(os.path.join(current,name),root).replace(os.sep,'/') for name in dirs)",
    " result.update({'recursiveEmpty':recursive_empty,'directories':directories})",
    "print(json.dumps(result))",
  ].join("\n");
}
async function projectTreeState(options = {}) {
  const source = directSyncTarget(options.source, "来源");
  const relativePath = String(options.relativePath || ".") === "." ? "." : directSyncRelativePath(options.relativePath);
  const workerOutput = options.inventoryPurpose === "worker-sync" && /^(?:work_dirs|work_dir)(?:\/|$)/i.test(relativePath);
  if (relativePath !== "." && !projectTreePathAllowed(relativePath, workerOutput || options.recursiveEmpty === true)) throw new Error("目录属于机器状态。");
  const output = await (projectTreeTransport || runSsh)(source, `python3 -c ${shellQuote(projectTreeStateScript())} ${shellQuote(source.remotePath)} ${shellQuote(relativePath)}${options.recursiveEmpty === true ? " 1" : ""}`, transferTimeoutMs(source, options));
  const result = JSON.parse(output);
  if (typeof result.exists !== "boolean" || result.exists && typeof result.empty !== "boolean") throw new Error("目录状态无效。");
  if (options.recursiveEmpty === true && result.exists && (typeof result.recursiveEmpty !== "boolean" || !Array.isArray(result.directories))) throw new Error("递归目录状态无效。");
  const { directories, ...state } = result;
  if (state.recursiveEmpty && directories.some(relative => !projectTreePathAllowed(relative, true))) state.recursiveEmpty = false;
  return { ok: true, relativePath, ...state };
}

function remoteBatchStage(command) {
  const text = String(command || "");
  if (/tar --null -T - -cvf -/.test(text)) return /gzip|pigz|zstd/.test(text) ? "压缩打包传输" : "无压缩打包传输";
  if (/hashlib|sha256|inspect/.test(text) || /python3 -c/.test(text)) return "内容清单";
  return "远端命令";
}

let remoteBatchTransport = null;
function setRemoteBatchTransport(fn) {
  remoteBatchTransport = typeof fn === "function" ? fn : null;
}

function transferErrorLog(paths = []) {
  const decoder = new (require("node:string_decoder").StringDecoder)("utf8");
  const operationId = transferContext.getStore()?.operationId;
  const filenames = new Set(paths.flatMap(name => [name, `./${name}`]));
  let pending = "", errors = "";
  const append = line => {
    const text = line.trim();
    if (recordTaskObservation(text, operationId)) return;
    if (!text || filenames.has(text) || /^SIMPLE_(?:CHUNK_VERIFIED|COMPRESSION_WIRE) \d+$/.test(text)
      || /^SIMPLE_STAGE_COMMITTED (?:d-[0-9a-f]{24}\/[01]|\.simple-sftp-stage-[0-9a-f]{2})$/.test(text)) return;
    if (text.startsWith("SIMPLE_PROGRESS ")) {
      try {
        const row = JSON.parse(text.slice(16));
        if (["preparing", "hashing", "packing", "transferring", "unpacking", "verifying", "publishing", "distributing"].includes(row.phase)
          && ["processedFiles", "processedBytes"].every(key => row[key] === undefined || Number.isSafeInteger(row[key]) && row[key] >= 0)) return;
      } catch { /* Malformed protocol data remains diagnostic evidence. */ }
    }
    errors = (errors + (errors ? "\n" : "") + text).slice(-4096);
  };
  return {
    receive(chunk) {
      pending += decoder.write(chunk);
      let end;
      while ((end = pending.indexOf("\n")) >= 0) { append(pending.slice(0, end)); pending = pending.slice(end + 1); }
      if (pending.length > 8192) { append(pending.slice(0, 4096)); pending = pending.slice(-4096); }
    },
    text() { if (pending) { append(pending); pending = ""; } return errors; },
  };
}

async function runRemoteBatchSsh(source, command, paths, timeoutMs, options = {}) {
  if (remoteBatchTransport) return Promise.resolve().then(() => remoteBatchTransport(source, command, paths, timeoutMs, options));
  try {
    if (source?.sshBinding) await assertBoundSshIdentity(source.sshBinding);
    if (source?.recoverySshBinding && JSON.stringify(source.recoverySshBinding) !== JSON.stringify(source.sshBinding))
      await assertBoundSshIdentity(source.recoverySshBinding);
    currentApiRequestContext()?.signal?.throwIfAborted();
    currentApiRequestContext()?.assertCurrent?.();
    if (options.checkTransferCancellation && (transferContext.getStore()?.status === "cancelled" || remoteTransferOutcomeUnknown()))
      throw new Error("传输已取消或旧传输未确认退出，未启动分块状态修改。");
  } catch (error) {
    if (options.cleanupLaunch) {
      if (!error || typeof error !== "object") error = new Error(String(error));
      error.cleanupNotStarted = true;
    }
    throw error;
  }
  const stage = options.stage || remoteBatchStage(command);
  return new Promise((resolve, reject) => {
    // Explicitly bound transfers never need the source Worker to authenticate
    // to another host; leave agent forwarding to the user's OpenSSH config.
    const forwarding = options.exitProbe ? ["-a", "-o", "ClearAllForwardings=yes"] : source?.sshBinding ? [] : ["-A"];
    const child = spawn("ssh", [...forwarding, "-o", "BatchMode=yes", ...getSshArgs(source, command)], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    const stdoutDecoder = new (require("node:util").TextDecoder)("utf-8", { fatal: true });
    const errors = transferErrorLog(paths);
    let wireBuffer = "", wireBytes = 0;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else { options.onWireBytes?.(wireBytes); resolve(value); }
    };
    // Only optional, read-only alias attribution has a short deadline; wait
    // for this exact SSH process to close before reporting an unknown peer.
    let optionalTimedOut = false;
    const timer = options.optionalAliasTimeoutMs && options.remoteMutation === false && options.controlRequest === true
      ? setTimeout(() => { optionalTimedOut = true; child.kill(); }, options.optionalAliasTimeoutMs) : null;
    const monitor = watchTransferProcess(child, finish, options.controlRequest !== true, paths, options.remoteMutation,
      { stdoutBytesArePayload: false, cancellableRead: options.controlRequest === true,
        filenamePhase: /内容清单|清单校验|分块检查点/.test(stage) ? "hashing" : "packing" });
    child.stdout.on("data", (chunk) => {
      monitor.receive(chunk);
      try { stdout += stdoutDecoder.decode(chunk, { stream: true }); }
      catch { child.kill(); finish(new Error("远端批量清单包含无效 UTF-8，未核实文件路径。")); return; }
      if (!options.completeCodeInventory && !options.completeCleanupInventory && stdout.length > 4 * 1024 * 1024) { child.kill(); finish(new Error("远端批量清单超过 4 MB。")); }
    });
    child.stderr.on("data", (chunk) => {
      errors.receive(chunk);
      wireBuffer += chunk.toString("utf8");
      let end;
      while ((end = wireBuffer.indexOf("\n")) >= 0) {
        const line = wireBuffer.slice(0, end); wireBuffer = wireBuffer.slice(end + 1);
        if (!line.startsWith("SIMPLE_COMPRESSION_WIRE ")) continue;
        const count = Number(line.slice(24).trim());
        if (Number.isSafeInteger(count) && count >= wireBytes) wireBytes = count;
      }
      wireBuffer = wireBuffer.slice(-1024);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      if (optionalTimedOut) return finish(Object.assign(new Error("别名关联查询超时，状态未知。"), { code: "ALIAS_OBSERVATION_TIMEOUT" }));
      try { stdout += stdoutDecoder.decode(); }
      catch { return finish(new Error("远端批量清单包含无效 UTF-8，未核实文件路径。")); }
      if (code === 0) return finish(null, stdout.trim());
      const stderr = errors.text();
      finish(Object.assign(new Error(`跨 Worker ${stage}失败（退出码 ${code}）：${stderr || stdout.trim().slice(-4096) || "SSH 不可用"}`), {
        exitCode: code, stage, stderr,
        // SSH 255 or a local signal cannot prove that the foreground remote read ended.
        remoteReadExited: options.remoteMutation === false && !signal && Number.isInteger(code) && code > 0 && code < 255,
      }));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.stdinData || Buffer.from(paths.map((name) => `${name}\0`).join(""), "utf8"));
  });
}

function hashQuiescenceHelpers() {
  return [
    "SQLITE_INT64_SPAN=1<<64",
    "def sql_int(value):",
    " value=int(value)",
    " if value>=1<<63: value-=SQLITE_INT64_SPAN",
    " return value",
    "def content_identity(st): return (int(st.st_size),int(st.st_mtime_ns))",
    "def cache_identity(st): return (sql_int(st.st_dev),sql_int(st.st_ino),int(st.st_size),int(st.st_mtime_ns),sql_int(st.st_ctime_ns))",
    "def hash_progress(force=False):",
    " now=time.monotonic()",
    " if force or now-hash_stats.get('progressAt',0)>=0.25:",
    "  sys.stderr.write('SIMPLE_PROGRESS '+json.dumps({'phase':'hashing','processedBytes':hash_stats.get('processedBytes',0),'processedFiles':hash_stats.get('processedFiles',0),'cacheHits':cache_hits,'cacheRehash':cache_rehash,'cacheStatus':cache_status})+chr(10)); sys.stderr.flush(); hash_stats['progressAt']=now",
    "def hash_current(full):",
    " global hash_stats",
    " hash_stats['digestReads']+=1",
    " before=os.lstat(full)",
    " if statmod.S_ISLNK(before.st_mode) or not statmod.S_ISREG(before.st_mode): return None",
    " descriptor=open_nofollow(full)",
    " try:",
    "  opened=os.fstat(descriptor); h=hashlib.sha256()",
    "  if not statmod.S_ISREG(opened.st_mode) or content_identity(opened)!=content_identity(before) or cache_identity(opened)[:2]!=cache_identity(before)[:2]: return None",
    "  while True:",
    "   chunk=os.read(descriptor,1048576)",
    "   if not chunk: break",
    "   h.update(chunk)",
    "   hash_stats['processedBytes']=hash_stats.get('processedBytes',0)+len(chunk)",
    "   hash_progress()",
    "  closed=os.fstat(descriptor)",
    " finally:",
    "  os.close(descriptor)",
    " after=os.lstat(full)",
    " if content_identity(before)!=content_identity(opened) or content_identity(opened)!=content_identity(closed) or content_identity(closed)!=content_identity(after) or cache_identity(before)[:2]!=cache_identity(opened)[:2] or cache_identity(opened)[:2]!=cache_identity(closed)[:2] or cache_identity(closed)[:2]!=cache_identity(after)[:2] or cache_identity(before)!=cache_identity(after): return None",
    " return h.hexdigest(),after.st_size,cache_identity(after)",
    "def stable_digest(full,deadline,poll):",
    " delay=0",
    " while True:",
    "  hashed=hash_current(full)",
    "  if hashed is not None: return hashed",
    "  now=time.monotonic()",
    "  if now>=deadline: return None",
    "  delay=poll if delay==0 else min(delay*2,1)",
    "  time.sleep(min(delay,max(0,deadline-now)))",
  ];
}

function batchHashCacheHelpers() {
  return [
    "import sqlite3,stat as statmod",
    "cache_hits=0; cache_rehash=0; hash_stats={'digestReads':0}; cache_updates=[]; cache_queries=0",
    "cache_root=hashlib.sha256(root.encode('utf-8')).hexdigest(); db=None; cache_ready=False; cache_status='ready'; cache_at=time.monotonic(); cache_bytes=0",
    ...(DISABLE_REMOTE_HASH_CACHE ? ["cache_status='disabled'"] : [
    "try:",
    " cache_dir=os.environ.get('SIMPLE_SFTP_HASH_CACHE_DIR') or os.path.join(os.path.expanduser('~'),'.cache','simple-sftp')",
    " os.makedirs(cache_dir,mode=0o700,exist_ok=True)",
    " db=sqlite3.connect(os.path.join(cache_dir,'project-inventory.sqlite3'),timeout=5)",
    " db.execute('CREATE TABLE IF NOT EXISTS hashes (root TEXT NOT NULL, path TEXT NOT NULL, dev INTEGER NOT NULL, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, ctime_ns INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY(root,path))')",
    " cache_ready=True",
    "except (OSError,sqlite3.Error):",
    " if db is not None:",
    "  try: db.close()",
    "  except sqlite3.Error: pass",
    " db=None; cache_ready=False; cache_status='unavailable'",
    ]),
    "def open_nofollow(full):",
    " flags=os.O_RDONLY",
    " if hasattr(os,'O_NOFOLLOW'): flags|=os.O_NOFOLLOW",
    " if hasattr(os,'O_BINARY'): flags|=os.O_BINARY",
    " return os.open(full,flags)",
    "def trim_hash_cache():",
    " if not cache_ready: return",
    " try:",
    "  count=int(db.execute('SELECT COUNT(*) FROM hashes').fetchone()[0])",
    "  if count>250000:",
    "   db.execute('DELETE FROM hashes WHERE rowid IN (SELECT rowid FROM hashes ORDER BY rowid LIMIT ?)',(count-250000,))",
    "   db.commit()",
    " except sqlite3.Error: pass",
    "def lookup_cached(rel,full,stat):",
    " global cache_hits,cache_queries,cache_status,cache_ready",
    " if not cache_ready or statmod.S_ISLNK(stat.st_mode) or not statmod.S_ISREG(stat.st_mode): return None",
    " cache_queries+=1",
    " try:",
    "  row=db.execute('SELECT dev,ino,size,mtime_ns,ctime_ns,sha256 FROM hashes WHERE root=? AND path=?',(cache_root,rel)).fetchone()",
    " except sqlite3.Error: cache_status='read-failed'; cache_ready=False; return None",
    " if row is None: return None",
    " current=cache_identity(stat)",
    " if tuple(int(part) for part in row[:5])!=current: return None",
    " try:",
    "  descriptor=open_nofollow(full)",
    " except OSError: return None",
    " try:",
    "  opened=os.fstat(descriptor)",
    "  if not statmod.S_ISREG(opened.st_mode) or content_identity(opened)!=content_identity(stat) or cache_identity(opened)[:2]!=current[:2]: return None",
    " finally:",
    "  os.close(descriptor)",
    " again=os.lstat(full)",
    " if statmod.S_ISLNK(again.st_mode) or not statmod.S_ISREG(again.st_mode) or cache_identity(again)!=current: return None",
    " cache_hits+=1",
    " return row[5],again.st_size",
    "def remember_hash(rel,file_identity,digest):",
    " global cache_rehash,cache_bytes",
    " cache_rehash+=1",
    " if cache_ready: cache_updates.append((cache_root,rel,*file_identity,digest)); cache_bytes+=file_identity[2]; flush_hash_cache(False)",
    "def flush_hash_cache(final=True):",
    " global cache_at,cache_bytes,cache_status,cache_ready,db",
    " if db is None: return",
    " if not final and len(cache_updates)<32 and cache_bytes<67108864 and time.monotonic()-cache_at<1: return",
    " try:",
    "  if cache_updates:",
    "   db.executemany('INSERT INTO hashes (root,path,dev,ino,size,mtime_ns,ctime_ns,sha256) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET dev=excluded.dev,ino=excluded.ino,size=excluded.size,mtime_ns=excluded.mtime_ns,ctime_ns=excluded.ctime_ns,sha256=excluded.sha256',cache_updates)",
    "   db.commit()",
    "  cache_updates.clear(); cache_bytes=0; cache_at=time.monotonic()",
    "  if final: trim_hash_cache()",
    " except (OSError,sqlite3.Error): cache_status='write-failed'; cache_ready=False; final=True; cache_updates.clear()",
    " finally:",
    "  if final:",
    "   try: db.close()",
    "   except sqlite3.Error: pass",
    "   db=None",
  ];
}

function batchFileHashScript() {
  return [
    ...(DISABLE_REMOTE_HASH_CACHE ? ["import sys; sys.dont_write_bytecode=True"] : []),
    "import hashlib,json,os,sys,time",
    "root=os.path.realpath(sys.argv[1]); quiet_s=float(sys.argv[2]); poll_s=float(sys.argv[3]); found={}; unstable=[]",
    ...batchHashCacheHelpers(),
    ...hashQuiescenceHelpers(),
    "for raw in sys.stdin.buffer.read().split(b'\\0'):",
    " if not raw: continue",
    " rel=raw.decode('utf-8'); parts=rel.split('/')",
    " if any(p in ('','.','..') for p in parts): raise ValueError('unsafe batch path')",
    " if any(os.path.islink(os.path.join(root,*parts[:i])) for i in range(1,len(parts)+1)): raise ValueError('symlink batch path: '+rel)",
    " full=os.path.join(root,*parts)",
    " if os.path.commonpath((root,os.path.realpath(full)))!=root: raise ValueError('batch path outside project')",
    " if not os.path.lexists(full): found[rel]=None; continue",
    " if os.path.islink(full) or not os.path.isfile(full): raise ValueError('batch path is not a file: '+rel)",
    " stat=os.lstat(full)",
    " cached=lookup_cached(rel,full,stat)",
    " if cached is not None:",
    "  found[rel]={'sha256':cached[0],'size':cached[1]}",
    "  hash_stats['processedFiles']=len(found); hash_progress()",
    "  continue",
    " hashed=stable_digest(full,time.monotonic()+quiet_s,poll_s)",
    " if hashed is None: unstable.append(rel)",
    " else:",
    "  remember_hash(rel,hashed[2],hashed[0])",
    "  found[rel]={'sha256':hashed[0],'size':hashed[1]}",
    " hash_stats['processedFiles']=len(found); hash_progress()",
    "flush_hash_cache()",
    "hash_progress(True)",
    "if unstable: raise ValueError('file changed during batch sync: '+', '.join(unstable))",
    "print(json.dumps({'files':found,'cacheHits':cache_hits,'cacheRehash':cache_rehash,'cacheStatus':cache_status,'digestReads':hash_stats['digestReads'],'cacheQueries':cache_queries},separators=(',',':')))",
  ].join("\n");
}

function scopeInventoryScript() {
  return [
    ...(DISABLE_REMOTE_HASH_CACHE ? ["import sys; sys.dont_write_bytecode=True"] : []),
    "import hashlib,json,os,sys,time",
    "root=os.path.realpath(sys.argv[1]); rel=sys.argv[2]; directory=sys.argv[3]=='1'; required=sys.argv[4]=='1'; quiet_s=float(sys.argv[5]); poll_s=float(sys.argv[6])",
    "parts=rel.split('/'); target=os.path.join(root,*parts)",
    "if any(p in ('','.','..') for p in parts): raise ValueError('unsafe scope')",
    "if any(os.path.islink(os.path.join(root,*parts[:i])) for i in range(1,len(parts)+1)): raise ValueError('symlink scope')",
    "if os.path.commonpath((root,os.path.realpath(target)))!=root: raise ValueError('scope outside project')",
    "if directory and required and not os.path.isdir(target): raise ValueError('Plan directory missing: '+rel)",
    "paths=[]",
    "if directory and os.path.isdir(target):",
    " for current,dirs,files in os.walk(target,followlinks=False):",
    "  if any(os.path.islink(os.path.join(current,d)) for d in dirs): raise ValueError('symlink directory in Plan scope')",
    "  paths.extend(os.path.join(current,name) for name in files)",
    "elif os.path.isfile(target): paths=[target]",
    "found={}; unstable=[]",
    ...batchHashCacheHelpers(),
    ...hashQuiescenceHelpers(),
    "for full in paths:",
    " relpath=os.path.relpath(full,root).replace(os.sep,'/')",
    " if os.path.islink(full) or not os.path.isfile(full): raise ValueError('unsafe file in Plan scope')",
    " stat=os.lstat(full)",
    " cached=lookup_cached(relpath,full,stat)",
    " if cached is not None:",
    "  found[relpath]={'sha256':cached[0],'size':cached[1]}; hash_stats['processedFiles']=len(found); hash_progress(); continue",
    " hashed=stable_digest(full,time.monotonic()+quiet_s,poll_s)",
    " if hashed is None: unstable.append(relpath)",
    " else:",
    "  remember_hash(relpath,hashed[2],hashed[0])",
    "  found[relpath]={'sha256':hashed[0],'size':hashed[1]}",
    " hash_stats['processedFiles']=len(found); hash_progress()",
    "flush_hash_cache()",
    "hash_progress(True)",
    "if unstable: raise ValueError('file changed during Plan sync: '+', '.join(unstable))",
    "print(json.dumps({'files':found,'cacheHits':cache_hits,'cacheRehash':cache_rehash,'cacheStatus':cache_status,'digestReads':hash_stats['digestReads'],'cacheQueries':cache_queries},separators=(',',':')))",
  ].join("\n");
}

function batchHashPayload(parsed, expectedCount) {
  const files = parsed && parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files) ? parsed.files : null;
  if (!files || Object.keys(files).length !== expectedCount) throw new Error("远端批量内容清单不完整。");
  return {
    files,
    cacheHits: Number(parsed.cacheHits) || 0,
    cacheRehash: Number(parsed.cacheRehash) || 0,
    digestReads: Number(parsed.digestReads) || 0,
    cacheQueries: Number(parsed.cacheQueries) || 0,
    cacheStatus: parsed.cacheStatus,
  };
}

function scopeHashPayload(parsed) {
  if (!parsed || !parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) throw new Error("Plan 内容清单无效。");
  return {
    files: parsed.files,
    cacheHits: Number(parsed.cacheHits) || 0,
    cacheRehash: Number(parsed.cacheRehash) || 0,
    digestReads: Number(parsed.digestReads) || 0,
    cacheQueries: Number(parsed.cacheQueries) || 0,
    cacheStatus: parsed.cacheStatus,
  };
}

async function inspectRemoteBatchFiles(target, paths, timeoutMs) {
  return withFileResourceLeases([fileResourceInput("读取同步文件", target.remotePath, paths, remoteResourceServer(target), "read")], async () => {
    const script = batchFileHashScript();
    const stdout = await runRemoteBatchSsh(target, `python3 -c ${shellQuote(script)} ${shellQuote(target.remotePath)} ${BATCH_HASH_QUIET_SECONDS} ${BATCH_HASH_POLL_SECONDS}`, paths, timeoutMs, { remoteMutation: false });
    return batchHashPayload(JSON.parse(stdout), paths.length);
  });
}

function batchDestinationGuardCommand(destination) {
  const destinationHost = getSshTarget(destination);
  const destinationGuard = `root=$(realpath -e -- ${shellQuote(destination.remotePath)}) && test "$root" = ${shellQuote(destination.remotePath)}`;
  // The guard runs before rsync and must not consume its --files-from stdin.
  return `ssh -n -o BatchMode=yes -o StrictHostKeyChecking=accept-new -p ${destination.port} ${shellQuote(destinationHost)} ${shellQuote(destinationGuard)}`;
}

async function syncServerToServerBatch(options = {}) {
  const source = directSyncTarget(options.source, "来源");
  const destination = directSyncTarget(options.destination, "目标");
  const paths = [...new Set((Array.isArray(options.relativePaths) ? options.relativePaths : []).map(directSyncRelativePath))].sort();
  if (!paths.length || paths.length > 5000) throw new Error("批量同步需要 1–5000 个项目内文件路径。");
  if (source.host === destination.host && source.port === destination.port && source.remotePath === destination.remotePath) throw new Error("来源与目标相同。");
  if (options.confirm !== true || options.pathConfirmed !== true) throw confirmationRequired({
    method: "sync.serverToServerBatch", operation: "Worker 间批量补齐项目文件", requires: ["confirm", "pathConfirmed"],
    source, destination, relativePaths: paths,
  });
  return syncServerToServerFpsync({ ...options, source, destination, relativePaths: paths, confirm: true, pathConfirmed: true });
}

// Streaming archives never buffer the batch; the byte limit bounds retry/staging cost.
const FPSYNC_MAX_BATCH_BYTES = 512 * 1024 * 1024;

// 对外能力表与清理守卫的只读身份判定共用同一份声明：只读方法只能在这里显式声明，
// 守卫不会因为方法名看起来像只读就放行；没有声明的方法一律按可能写入计忙（fail closed）。
const API_METHOD_CAPABILITIES = {
      "upload.workspace": { scopedCodeTakeover: 2, taskTransferAdmission: 1, projectBoundTarget: 1, resolvedSshBinding: 1 },
      "upload.files": { taskTransferAdmission: 1 },
      "sync.serverToServer": { taskTransferAdmissionCopyOnly: 1 },
      "agents.lifecycle": { actions: ["inspect", "inspectWindow", "ensure", "stop", "restart", "migrate"], independentService: 1, isolatedTmuxSocket: 1, isolatedClosedWindow: 1, rootMapping: 1, windowBinding: 1, controlStrategy: "assigned_tmux_window", noPidSignals: true, runtimeHashProof: true, inspectZeroWrites: true, schedulerRuntimeEvidence: 1, localTunnelRequired: false, activeTasksBlockRestart: false, restartPreservesTasks: true, researchEnvironmentManagement: "external", agentResearchEnvironmentValidation: false, legacyMigration: { explicitFrozenDigest: true, noActiveJobs: false, preservesState: true } },
      "files.cleanup.inspect": { readOnly: true, zeroWrites: true },
      "files.cleanup.observeBatch": { readOnly: true, zeroWrites: true, maxTargets: 5000, batchCleanupObservation: 1, readConcurrency: [1, 2] },
      "files.cleanup.check": { readOnly: true, zeroWrites: true, receiptOnly: true, automaticExecution: false },
      "files.cleanup.verify": { readOnly: true, completedReceiptRequired: true },
      "files.cleanup.settle": { frozenApprovalRequired: true, receiptOnly: true, startsNewMoves: false },
      "files.cleanup.preview": { readOnly: true, maxTargets: 500, fixedTypes: ["file", "directory"], zeroWrites: true, gitRepositoryAncestors: true, readOnlyReceiptCheck: true, formalJobOwnerGuard: 1, immutableArchiveBatch: 1, confirmedPathDeletion: 1, confirmedPathMetadata: 1, confirmedPathNestedRepositories: 1, isolateFast: 1, requiredInputGuard: 1, registeredIsolationDeletion: 1, backgroundIsolatedDelete: 1, branchBoundReadOnly: 1, handleScan: "visible_same_user_processes", procVisibilityLimit: "reported", activeHandleBlocks: true },
      "files.branchRoot.inspect": { readOnly: true, zeroWrites: true, branchRootReadOnly: 1, confirmedContentSnapshot: 1, resolvedSshBinding: 1 },
      "files.branchRoot.inspectWorktree": { readOnly: true, zeroWrites: true, confirmedContentSnapshot: 1 },
      "files.branchRoot.nodeIdentity": { readOnly: true, zeroWrites: true, resolvedSshBinding: 1 },
      "files.branchRoot.controlRoot": { readOnly: true, zeroWrites: true, resolvedSshBinding: 1 },
      "files.branchRoot.bindControl": { readOnly: true, zeroWrites: true, exactPreviewRequired: true },
      "files.branchRoot.aliasStatus": { readOnly: true, zeroWrites: true, exactHumanReviewRequired: true },
      "files.branchRoot.bindLocalControl": { readOnly: true, zeroWrites: true, exactPreviewRequired: true },
      "files.branchCleanup.review": { interactiveHumanReview: true, completePathBatch: true, confirmationCount: 2, chatConfirmation: 1 },
      "files.cleanup.isolationParentsPreview": { readOnly: true, zeroWrites: true, emptyDirectoriesOnly: 1, exactParentPaths: 1, deleteConfirmationCount: 2 },
      "files.cleanup.confirm": { exactBatchDigest: true, deleteConfirmationCount: 2, rememberedPaths: false },
      "files.cleanup.cancelReview": { exactNativeReview: true },
      "files.cleanup.stagedSlots": { readOnly: true, incomingGenerationPreview: true, retainedGenerations: 2, expiredCommittedReclaim: 0, defaultExpiryMs: 86400000, virtualRetentionWindow: 2, structuredBlockEvidence: 1, releaseConfirmationCount: 2 },
      "files.cleanup.execute": { noOverwrite: true, parentCwdRequired: true, targetArgument: "./direct-child", journaled: true, managedObservation: 1, tmuxSessionPrefix: 1, subtreeSingleWriter: 1, serverWindowSelfClose: 1, isolationCompletionReceipt: 1 },
      // 后台清理从审核目标派生，发送前重新检查实际执行器。
      "files.cleanup.isolatedMaintenanceDelete": { registeredIsolationTokenOnly: 1, pluginDerivedDeleteSet: 1, confirmedPathsReviewRequired: 1, activeExecutorCheckRequired: 1, clientSuppliedDestinations: false, maintenanceChannel: 1, userConfirmedSlotRelease: 1, twiceConfirmedParentRequired: 1 },
      "sync.projectInventory": { scopeTransport: "stdin",
        readOnly: true, ownCacheWritesOnly: true, maxScopePaths: 5000, maxScopeBytes: 1048576, idlePolicy: "observe-filesystem", scopedTraversal: "direct-roots-v1", codeInventoryLane: 1, capacityTiming: 1, metadataOnly: 1, contentIdentity: 1, declaredEnvAndTbLock: 1, declaredExcludedScope: 1, workerWorkDirsInventory: 1, managedCodeManifest: 1, codeResidualInventory: 1, scopedCodeReadLease: 1, projectBoundTarget: 1, resolvedSshBinding: 1 },
      "sync.projectTree": { readOnly: true, workerWorkDirsTree: 1 },
      "sync.projectTreeState": { readOnly: true, workerWorkDirsTree: 1 },
      "sync.serverToServerFpsync": { retentionKey: "stable-logical-source", generation: "stable-run-id", retainedGenerations: 2, claimScopedExpiredReclaim: 0, stageBlockEvidence: 1, compression: ["auto", "gzip", "zstd", "none"], singleStream: "boolean", compressionPolicy: "bounded-sample-cpu-link-v1", maxBatchBytes: FPSYNC_MAX_BATCH_BYTES, chunkBytes: 8 * 1024 * 1024, fileProgress: "committed-files-v1", taskTransferAdmission: 1, projectBoundTarget: 1, resolvedSshBinding: 1, expectedSourceHashes: 1 },
      "sync.downloadMappedPaths": { compression: ["auto", "gzip", "none"], maxBatchBytes: "number", memoryOnly: true, memoryWrapperResults: true, memoryGeneralFiles: 1, projectBoundTarget: 1, resolvedSshBinding: 1, projectBoundExactStream: 1, maxMemoryBytes: 4 * 1024 * 1024, manifestTransport: "stdin", maxManifestBytes: 1024 * 1024, memoryReadLane: 1, capacityTiming: 1 },
    };

const FPSYNC_PARALLEL_STREAMS = 2;

function partitionTransferPaths(paths, singleStreamFiles = 80, parallelSlots = 4, fileSizes, maxBytes = Infinity) {
  const list = Array.isArray(paths) ? paths : [];
  const cap = Math.max(1, Math.min(5000, singleStreamFiles));
  const slots = Math.max(1, parallelSlots);
  if (!list.length) return [];
  if (fileSizes && Number.isFinite(maxBytes) && maxBytes > 0) {
    const groups = [];
    let group = [];
    let groupBytes = 0;
    let manifestBytes = 0;
    for (const name of list) {
      const rawSize = typeof fileSizes[name] === "object" ? fileSizes[name]?.size : fileSizes[name];
      const size = Number.isFinite(Number(rawSize)) && Number(rawSize) > 0 ? Math.floor(Number(rawSize)) : 0;
      const entryBytes = Buffer.byteLength(name, "utf8") * 2 + 160;
      if (group.length && (group.length >= cap || groupBytes + size > maxBytes || manifestBytes + entryBytes > 32000)) {
        groups.push(group);
        group = [];
        groupBytes = 0;
        manifestBytes = 0;
      }
      group.push(name);
      manifestBytes += entryBytes;
      groupBytes += size;
      // An oversized file remains alone; callers can report it separately and avoid mixing it with other work.
      if (group.length === 1 && size > maxBytes) {
        groups.push(group);
        group = [];
        groupBytes = 0;
        manifestBytes = 0;
      }
    }
    if (group.length) groups.push(group);
    return groups;
  }
  if (list.length <= cap) return [list.slice()];
  const width = Math.min(slots, list.length);
  const span = Math.ceil(list.length / width);
  const groups = [];
  for (let offset = 0; offset < list.length; offset += span) groups.push(list.slice(offset, offset + span));
  return groups;
}

function transferCompression(options = {}) {
  const compression = options.compression === undefined ? "auto" : String(options.compression);
  if (!["auto", "gzip", "zstd", "none"].includes(compression)) throw new Error("compression 必须是 auto、gzip、zstd 或 none。");
  return compression === "auto" ? "gzip" : compression;
}

function requestedTransferCompression(options = {}) {
  const compression = options.compression === undefined ? "auto" : String(options.compression);
  if (!["auto", "gzip", "zstd", "none"].includes(compression)) throw new Error("compression 必须是 auto、gzip、zstd 或 none。");
  return compression;
}

async function negotiateTransferCompression(options, source, destination, timeoutMs) {
  return (await selectTransferCompression(options, source, destination, options.samplePaths || [], options.fileSizes || {})).compression;
}

function setCompressionProbeTransport(fn) { compressionProbeTransport = typeof fn === "function" ? fn : null; }

function runCompressionProbe(target, command) {
  if (compressionProbeTransport) return Promise.resolve().then(() => compressionProbeTransport(target, command));
  // Existing transport test doubles represent archive/hash channels only.
  if (remoteBatchTransport || mappedDownloadTransport) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    const child = execFile("ssh", getSshArgs(target, command), { timeout: SAMPLE_TIMEOUT_MS, windowsHide: true, maxBuffer: 16384 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    const monitor = watchTransferProcess(child, reject, false, [], false);
    child.stdout?.on("data", monitor.receive);
  });
}

async function selectTransferCompression(options, source, destination, paths, sizes, gzipOnly = false) {
  const requested = requestedTransferCompression(options);
  if (requested === "none" || requested === "gzip") return { compression: requested, reason: "explicit", sampleBytes: 0 };
  const cancelled = () => options.token?.isCancellationRequested || transferContext.getStore()?.status === "cancelled";
  if (cancelled()) throw new Error("传输已取消");
  const probe = (target) => runCompressionProbe(target, "command -v zstd >/dev/null 2>&1 && printf supported || printf unavailable").then(value => String(value).trim() === "supported");
  if (requested === "zstd") {
    if (gzipOnly) throw Object.assign(new Error("映射下载支持 auto、gzip 或 none；此通道不支持 zstd。"),
      { apiData: { notStarted: true } });
    const supported = await Promise.all([probe(source), probe(destination)]);
    if (cancelled()) throw new Error("传输已取消");
    if (!supported.every(Boolean)) throw new Error("来源和目标 Worker 必须都支持 zstd；未开始传输。");
    return { compression: "zstd", reason: "explicit-negotiated", sampleBytes: 0 };
  }
  const selected = chooseSampleFiles(paths, sizes);
  if (!selected.length) return { compression: "gzip", reason: "no-changed-files", sampleBytes: 0 };
  try {
    const request = JSON.stringify({ root: source.remotePath, paths: selected, zstd: !gzipOnly });
    const [text, supportsZstd] = await Promise.all([
      runCompressionProbe(source, `python3 -c ${shellQuote(compressionSampleScript)} ${shellQuote(request)}`),
      gzipOnly ? false : probe(destination),
    ]);
    if (cancelled()) throw new Error("传输已取消");
    const sample = JSON.parse(String(text));
    const history = compressionHistory.get(compressionHistory.key(source, destination));
    return chooseCompression(sample, supportsZstd ? ["gzip", "zstd"] : ["gzip"], history?.bytesPerSecond, !!history);
  } catch (error) {
    if (cancelled()) throw new Error("传输已取消");
    // Read-only sampling cannot change data authority; transfers still require complete hashes.
    return { compression: "gzip", reason: "sample-unavailable", sampleBytes: 0 };
  }
}

function tarPackingCommand(compression, telemetry = false) {
  return `tar --null -T - -cvf -${compressionStreamCommand(compression, telemetry)}`;
}

function compressionStreamCommand(compression, telemetry = false) {
  // Bound compressor CPU even when several transfers share the same Worker.
  const compressor = compression === "zstd" ? "zstd -T2 -6 -c" : "if command -v pigz >/dev/null 2>&1; then pigz -p 2 -6 -c; else gzip -6 -c; fi";
  const counter = "import sys,time; n=0; at=0\nwhile True:\n b=sys.stdin.buffer.read1(65536)\n if not b: break\n sys.stdout.buffer.write(b); sys.stdout.buffer.flush(); n+=len(b); now=time.monotonic()\n if now-at>=0.25:\n  sys.stderr.write('SIMPLE_COMPRESSION_WIRE '+str(n)+'\\n'); sys.stderr.flush(); at=now\nsys.stderr.write('SIMPLE_COMPRESSION_WIRE '+str(n)+'\\n'); sys.stderr.flush()";
  return `${compression === "none" ? "" : ` | (${compressor})`}${telemetry ? ` | python3 -c ${shellQuote(counter)}` : ""}`;
}

function tarUnpackingCommand(compression) {
  const decoder = compression === "zstd" ? "zstd -dc | " : compression === "none" ? "" : "gzip -dc | ";
  return `${decoder}tar -xvf - --index-file=/dev/stderr`;
}

function transferScope64(value) {
  const text = String(value || "");
  return /^[0-9a-f]{64}$/.test(text) ? text : crypto.createHash("sha256").update(text).digest("hex");
}

// Logical identity of a staging source: the destination PROJECT path plus the sorted set of
// project-relative source paths. It never contains stage ids, content hashes, Worker/GPU or node
// identities, so the same logical source keeps ONE two-generation slot across workers and reruns;
// generation is the caller's stable run/command id (retries and extra batches reuse it).
function stagedScope(options = {}) {
  // The caller-declared stable scope shown in the structured stage block: the SAME string the
  // identity hashes over, never a recomputed or display-only variant.
  return String(options.retentionKey || (options.directory ? "directory:" + options.relativePath : "project-files"));
}

function stagedLogicalKey(destinationRemotePath, paths, options = {}) {
  // Scope is declared by the caller, not the current changed-file selection or content.
  // Two fixed lanes belong to the same job/run; changing archive partitions opens no new keys.
  const scope = stagedScope(options);
  return transferScope64(JSON.stringify([scope, Number(options.stagingLane) === 1 ? 1 : 0]));
}

// The ruled 1-day floor: the AUTOMATIC chain can never be configured below it (early reclaim of a
// under-threshold candidate stays a per-batch user-confirmed release, never a config side door).
const STAGED_SLOT_DEFAULT_EXPIRY_MS = 86400000;

function stagedSlotExpirySettings() {
  const config = vscode.workspace.getConfiguration("simpleSftp");
  const enabled = simpleSftpConfigValue(config, "simpleSftp.autoReclaimExpiredCommittedSlots") === true;
  const raw = Number(simpleSftpConfigValue(config, "simpleSftp.stagedSlotCommittedExpiryMs"));
  const expiryMs = Number.isFinite(raw) && raw > STAGED_SLOT_DEFAULT_EXPIRY_MS ? Math.floor(raw) : STAGED_SLOT_DEFAULT_EXPIRY_MS;
  return { enabled, expiryMs };
}

function stagedSlotStageBlock(context, report) {
  // The structured TRANSFER_STAGE_PENDING stage block (schemaVersion 1). Python side supplies ONLY
  // slot facts; host/profile/scope/lane are filled in HERE by the calling JS layer. The complete
  // readable error text stays on error.message — this block is additive evidence, never a path the
  // caller has to parse, and every backend binding for a release still uses the FULL values below.
  const rows = Array.isArray(report && report.slots) ? report.slots : [];
  const leaving = (Array.isArray(report && report.stale) ? report.stale : [])[0];
  // A bound Worker ID is assigned by the caller. Its SSH alias may name a different Worker.
  const destinationId = context.destination?.id || (context.destination?.projectBoundTarget ? "" : context.destination?.host);
  const time = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  const slots = rows.map(row => ({
    slot: String(row.path || "").split("/").pop(),
    path: String(row.path || ""),
    generation: String(row.generation || ""),
    status: String(row.status || "unresolved"),
    createdAt: time(row.createdAt),
    terminalAt: time(row.terminalAt),
    updatedAt: time(row.updatedAt),
    timeSource: typeof row.timeSource === "string" ? row.timeSource : null,
    ageMs: Number.isInteger(row.ageMs) ? row.ageMs : null,
    locked: row.locked === true,
    protectedReason: typeof row.protectedReason === "string" ? row.protectedReason : null,
  }));
  return {
    schemaVersion: 1,
    code: "TRANSFER_STAGE_PENDING",
    destination: { id: String(destinationId || ""),
      profile: String(context.profile || ""), host: String(context.destination?.host || "") },
    scope: String(context.scope || ""),
    lane: Number(context.lane) === 1 ? 1 : 0,
    identity: String(context.identity || ""),
    incomingGeneration: String(context.incomingGeneration || ""),
    slots,
    // A releasable candidate is ONLY a structured, unlocked, committed leaving slot — never a
    // locked, non-terminal, unresolved or time-unknown one, and never derived from error text.
    releaseCandidate: Boolean(destinationId && leaving) && String(leaving.status) === "committed" && leaving.locked !== true,
  };
}

async function attachStagedStageBlock(error, context, preview) {
  // Fresh read-only facts at refuse time; the block and the enriched text travel with the ORIGINAL
  // error (message prefix preserved verbatim). A failing probe must never replace the real error.
  const node = { kind: "remote", host: context.destination.host, user: context.destination.username,
    port: context.destination.port, root: context.destination.remotePath,
    ...(context.destination.sshBinding ? { sshBinding: context.destination.sshBinding } : {}) };
  const report = preview || await stagedSlotStaleReport(node, context.identity, context.incomingGeneration, context.expiryMs);
  const block = stagedSlotStageBlock(context, report);
  error.stageBlock = block;
  error.apiData = { ...(error.apiData && typeof error.apiData === "object" ? error.apiData : {}), stageBlock: block };
  const profileText = block.destination.profile ? `（profile ${block.destination.profile}）` : "";
  error.message = `${error.message} · 暂存槽卡点：主机 ${block.destination.host}${profileText} · 范围 ${block.scope} · 通道 ${block.lane} · 身份 ${block.identity.slice(0, 12)}… · 待进入代 ${block.incomingGeneration.slice(0, 12)}…`;
  return error;
}

async function reclaimExpiredStagedSlots(options = {}) {
  // Expired slots are only discovered here. Permanent deletion requires the
  // user's exact-path review and two confirmations in the cleanup workflow.
  const { destination, identity, generation, lane, expiryMs, consumerRoot, api } = options;
  if (!api || typeof api.preview !== "function") return { attempted: false, reason: "no-cleanup-api" };
  if (!/^[0-9a-f]{64}$/.test(String(identity || "")) || !/^[0-9a-f]{64}$/.test(String(generation || ""))) return { attempted: false, reason: "invalid-scope" };
  const root = String(consumerRoot || "");
  if (!root || !path.isAbsolute(root) || /[\x00\r\n]/.test(root)) return { attempted: false, reason: "no-consumer-root" };
  const node = { kind: "remote", host: destination.host, user: destination.username, port: destination.port, root: destination.remotePath,
    ...(destination.sshBinding ? { sshBinding: destination.sshBinding } : {}) };
  const report = await stagedSlotStaleReport(node, identity, generation, expiryMs);
  const leaving = (report.stale || [])[0];
  if (!leaving) return { attempted: false, reason: "no-leaving-candidate", lane, identity };
  // stale_report proposes exactly one leaving slot only when this generation has no free or resumable slot.
  const blockedReport = report.stale.length === 1 && report.slots.length === 2
    && report.slots.every(slot => slot.identity === identity && slot.generation && slot.generation !== generation
      && slot.locked === false && ["committed", "failed"].includes(slot.status))
    && report.slots.some(slot => slot.role === "leaving" && slot.path === leaving.path && slot.generation === leaving.generation
      && slot.status === leaving.status && leaving.identity === identity && leaving.locked === false) ? report : undefined;
  if (leaving.expiredCommitted !== true || leaving.status !== "committed" || leaving.locked === true)
    return { attempted: false, reason: String(leaving.expiryReason || "not-expired"), lane, identity, blockedReport };
  return { attempted: false, reason: "manual-review-required", manualReviewRequired: true,
    relativePath: String(leaving.path || ""), lane, identity, blockedReport };
}

function stagedTarUnpackingCommand(destination, compression, options = {}, expectedFiles = {}, paths = Object.keys(expectedFiles)) {
  const entries = paths.map(name => {
    const item = expectedFiles[name];
    return { path: directSyncRelativePath(name), sha256: typeof item === "string" ? item : item?.sha256 || "", size: typeof item?.size === "number" ? item.size : null };
  });
  if (typeof options === "string") options = { generation: options };
  const identity = stagedLogicalKey(destination.remotePath, paths.map(name => directSyncRelativePath(name)), options);
  const generation = transferScope64(options.generation || options._operationId || options.transferId || transferContext.getStore()?.operationId || identity);
  const request = Buffer.from(JSON.stringify({ root: destination.remotePath, identity, generation, entries }), "utf8");
  if (request.length > 65536) throw new Error("暂存 manifest 超过有界大小，必须拆分批次。");
  const payload = require("node:zlib").deflateRawSync(request).toString("base64");
  const decoder = compression === "zstd" ? "zstd -dc | " : compression === "none" ? "" : "gzip -dc | ";
  return decoder + stagedReceiverInvocation(payload);
}

function stagedReceiverCode() {
  const source = fs.readFileSync(path.join(__dirname, "staged-tar-receive.py"), "utf8");
  return require("node:zlib").deflateSync(Buffer.from(source, "utf8")).toString("base64");
}

function stagedReceiverInvocation(payload) {
  const code = stagedReceiverCode();
  const loader = "import base64,zlib,sys; code=zlib.decompress(base64.b64decode(sys.argv[1])); sys.argv=sys.argv[1:]; exec(compile(code,'simple_sftp_staged_receive','exec'))";
  return `python3 -c ${shellQuote(loader)} ${shellQuote(code)} ${shellQuote(payload)}`;
}

function directTarBatchCommand(source, destination, options = {}) {
  const compression = transferCompression(options);
  const destinationHost = getSshTarget(destination);
  const destinationCommand = options.guard?.command || `bash -o pipefail -c ${shellQuote(stagedTarUnpackingCommand(destination, compression, options, options.expectedFiles, options.groupPaths))}`;
  const sshOptions = `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -p ${destination.port}`;
  const pack = tarPackingCommand(compression, options.wireTelemetry === true);
  const guardedPack = options.guard ? `{ head -c ${options.guard.header.length}; ${pack}; }` : pack;
  const sourceCommand = `root=$(realpath -e -- ${shellQuote(source.remotePath)}) && test "$root" = ${shellQuote(source.remotePath)} && cd -- "$root" && ${guardedPack} | ${sshOptions} ${shellQuote(destinationHost)} ${shellQuote(destinationCommand)}`;
  return `bash -o pipefail -c ${shellQuote(sourceCommand)}`;
}

function chunkTransferCommand(target, request) {
  const payload = require("node:zlib").deflateRawSync(Buffer.from(JSON.stringify({ ...request, root: target.remotePath }), "utf8")).toString("base64");
  return stagedReceiverInvocation(payload);
}

// Read-only classification of one logical source's staging slots. WITH an incoming generation this is
// the admission preview: the returned leaving slot (current/previous stay protected) becomes an exact
// subtree candidate that ONLY continues through files.cleanup.preview(confirmed_paths) and both path
// confirmations before the batched executor runs — never auto-confirmed. WITHOUT a generation the
// inventory never proposes the retained two generations at all.
function stagedSlotStaleReportCommand(target, identity, generation, expiryMs) {
  // `expiry: {ms}` ONLY travels when a caller asked for the remote-clock expiry verdict; the plain
  // inventory/admission commands stay byte-identical for every older consumer of this protocol.
  const payload = require("node:zlib").deflateRawSync(Buffer.from(JSON.stringify({ mode: "staleReport", root: target.remotePath, identity,
    ...(generation ? { generation } : {}), ...(Number.isInteger(expiryMs) && expiryMs > 0 ? { expiry: { ms: expiryMs } } : {}) }), "utf8")).toString("base64");
  return stagedReceiverInvocation(payload);
}

async function stagedSlotStaleReport(node, identity, generation, expiryMs) {
  if (node?.kind === "local") return { stale: [], held: [], slots: [] };
  if (!/^[0-9a-f]{64}$/.test(String(identity || "")) || (generation != null && generation !== "" && !/^[0-9a-f]{64}$/.test(String(generation)))) cleanupFail("INVALID_REQUEST");
  const target = directSyncTarget({ host: node.host, username: node.user, port: node.port, remotePath: node.root,
    ...(node.sshBinding ? { projectBoundTarget: true, taskObservationRoot: node.root, sshBinding: node.sshBinding } : {}) }, "清点暂存槽", true);
  if (target.sshBinding) await assertBoundSshIdentity(target.sshBinding);
  const reply = await runRemoteBatchSsh(target, stagedSlotStaleReportCommand(target, identity, generation ? String(generation) : undefined, expiryMs), [], 20000, { stage: "清点暂存槽" });
  const report = JSON.parse(reply);
  return { stale: Array.isArray(report.stale) ? report.stale : [], held: Array.isArray(report.held) ? report.held : [],
    slots: Array.isArray(report.slots) ? report.slots : [] };
}

function stagedSlotCleanupCandidates(report) {
  // Additive structured facts ride along so a capable caller can render the exact release preview
  // without ever parsing paths out of error text; older consumers keep the original fields verbatim.
  return (report.stale || []).map(row => ({ relativePath: row.path, type: "directory", status: row.status, logicalKey: row.identity || "",
    generation: row.generation || "", updatedAt: row.updatedAt || 0,
    createdAt: Number.isFinite(Number(row.createdAt)) ? Number(row.createdAt) : 0,
    terminalAt: Number.isFinite(Number(row.terminalAt)) ? Number(row.terminalAt) : 0,
    timeSource: typeof row.timeSource === "string" ? row.timeSource : null,
    ageMs: Number.isInteger(row.ageMs) ? row.ageMs : null,
    expiredCommitted: row.expiredCommitted === true,
    expiryReason: typeof row.expiryReason === "string" ? row.expiryReason : null,
    locked: row.locked === true,
    releaseCandidate: row.status === "committed" && row.locked !== true,
    protectedReason: typeof row.protectedReason === "string" ? row.protectedReason : null }));
}

function remoteTransferOutcomeUnknown() {
  const operationId = transferContext.getStore()?.operationId;
  return !!operationId && transferOperationLedger.get(operationId)?.outcomeUnknown === true;
}

function requiresHostRelay(source, destination) {
  return DISABLE_REMOTE_HASH_CACHE || source.projectBoundTarget === true || destination.projectBoundTarget === true
    || Boolean(source.privateKeyPath || destination.privateKeyPath);
}

async function transferChunkedServerFile(source, destination, name, timeoutMs, options) {
  try {
    if (options.token?.isCancellationRequested || transferContext.getStore()?.status === "cancelled" || remoteTransferOutcomeUnknown())
      throw new Error("传输已取消或旧传输未确认退出，未检查或修改大文件分块状态。");
    const entry = options.expectedFiles?.[name];
    if (!entry || !Number.isSafeInteger(entry.size) || entry.size > 64 * 1024 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(entry.sha256 || "")) throw new Error("大文件分块需要完整 SHA256/size，单文件上限 64GiB。");
    const entries = [{ path: name, sha256: entry.sha256, size: entry.size }];
    // Stable source scope: destination project path + relative file name — identical across
    // retries/workers; the generation is the caller's stable run id so one run resumes its own
    // checkpoint instead of opening a new generation.
    const identity = stagedLogicalKey(destination.remotePath, [directSyncRelativePath(name)], options);
    const generation = transferScope64(options.generation || options._operationId || options.transferId || transferContext.getStore()?.operationId || identity);
    const request = { identity, generation, entries };
    // Checkpoint reconciliation can create/truncate an owned staging file and write its journal.
    // A disconnected status request therefore requires the same settlement protection as writes.
    const statusGuard = currentRemoteTransferGuard(destination, [name], chunkTransferCommand(destination, { ...request, mode: "chunkStatus" }));
    const reply = await runRemoteBatchSsh(destination, statusGuard.command, [], timeoutMs,
      { stdinData: statusGuard.header, remoteMutation: true, checkTransferCancellation: true, stage: "核验分块检查点" });
    const status = JSON.parse(reply);
    const chunkBytes = 8 * 1024 * 1024;
    if (!Number.isSafeInteger(status.offset) || status.offset < 0 || status.offset >= entry.size || status.offset % chunkBytes || status.chunkBytes !== chunkBytes) throw new Error("大文件恢复检查点无效。");
    if (options.token?.isCancellationRequested || transferContext.getStore()?.status === "cancelled" || remoteTransferOutcomeUnknown())
      throw new Error("传输已取消或旧传输未确认退出，未重发大文件分块。");
    const offset = status.offset;
    const read = chunkTransferCommand(source, { ...request, mode: "readChunks", offset }) + compressionStreamCommand(options.compression, options.wireTelemetry === true);
    const decode = options.compression === "zstd" ? "zstd -dc | " : options.compression === "none" ? "" : "gzip -dc | ";
    const receive = decode + chunkTransferCommand(destination, { ...request, mode: "receiveChunks", offset });
    const sourceCommand = `bash -o pipefail -c ${shellQuote(read)}`;
    const destinationCommand = `bash -o pipefail -c ${shellQuote(receive)}`;
    // The local OpenSSH alias may resolve differently on the source Worker.
    // Keep explicitly bound projects on the same local endpoint resolution
    // used for their inventory and verification.
    if (requiresHostRelay(source, destination)) {
      await relayTarFilesCore(source, destination, [name], timeoutMs, { ...options, sourceCommand, destinationCommand });
      return;
    }
    // Both endpoints execute the identical pinned receiver. Send its compressed code once in
    // the SSH command, expanding a quoted base64-only shell variable into both invocations.
    // This preserves the bounded command frame as the guarded receiver grows.
    const receiverCode = stagedReceiverCode();
    const sharedCode = "'\"$simple_sftp_receiver\"'";
    const directRead = read.replace(receiverCode, sharedCode);
    const guard = currentRemoteTransferGuard(destination, [name], destinationCommand);
    const directScript = `simple_sftp_receiver=${shellQuote(receiverCode)}; { head -c ${guard.header.length}; ${directRead}; } | ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -p ${destination.port} ${shellQuote(getSshTarget(destination))} ${shellQuote(guard.command)}`;
    const direct = `bash -o pipefail -c ${shellQuote(directScript)}`;
    try { await runRemoteBatchSsh(source, direct, [], timeoutMs, { ...options, stdinData: guard.header, stage: options.compression === "none" ? "分块传输" : "压缩分块传输" }); }
    catch (error) {
      if (remoteTransferOutcomeUnknown() || /TRANSFER_(?:TASK|ADMISSION)/.test(formatError(error))
          || !/host key verification failed|no .* host key|permission denied|connect to host|network is unreachable|could not resolve hostname|connection refused/i.test(formatError(error))) throw error;
      await relayTarFilesCore(source, destination, [name], timeoutMs, { ...options, sourceCommand, destinationCommand });
    }
  } catch (error) {
    if (error instanceof Error) error.message = `大文件 ${name}（${source.host} → ${destination.host}）同步失败：${error.message}`;
    throw error;
  }
}

async function transferPartitionedTar(source, destination, paths, timeoutMs, onPartition, options = {}) {
  if (!paths.length) return transferPartitionedTarCore(source, destination, paths, timeoutMs, onPartition, options);
  return withFileResourceLeases([fileResourceInput("Worker 批量同步", source.remotePath, paths, remoteResourceServer(source), "read"),
    fileResourceInput("Worker 批量同步", destination.remotePath, paths, remoteResourceServer(destination))],
    () => transferPartitionedTarCore(source, destination, paths, timeoutMs, onPartition, options));
}
async function transferPartitionedTarCore(source, destination, paths, timeoutMs, onPartition, options = {}) {
  // Explicit grouped archives stay in one stream; other large batches use at most two.
  const groups = partitionTransferPaths(paths, options.singleStream === true ? Math.max(paths.length, 1) : 80,
    FPSYNC_PARALLEL_STREAMS, options.fileSizes, FPSYNC_MAX_BATCH_BYTES);
  let next = 0;
  let completed = 0;
  let completedFiles = 0;
  let failed = false;
  let failure = null;
  const report = (phase, index, group) => {
    if (failed || !onPartition) return;
    onPartition({ phase, index, groupFiles: group.length, completed, total: groups.length, completedFiles, totalFiles: paths.length });
  };
  const noteFailure = (error) => {
    failed = true;
    if (!failure) failure = error;
  };
  const workers = Array.from({ length: Math.min(FPSYNC_PARALLEL_STREAMS, groups.length) }, async (_, stagingLane) => {
    try {
      while (next < groups.length) {
        if (failed) return;
        const index = next;
        const group = groups[next++];
        if (!group || failed) return;
        report("start", index + 1, group);
        await Promise.resolve();
        if (failed) return;
        const transferId = require("crypto").createHash("sha256").update(group.join("\0")).digest("hex").slice(0, 32);
        if (group.length === 1 && Number(options.fileSizes?.[group[0]]) > FPSYNC_MAX_BATCH_BYTES) {
          await transferChunkedServerFile(source, destination, group[0], timeoutMs, { ...options, stagingLane });
          if (failed) return;
          completed += 1;
          completedFiles += 1;
          report("done", index + 1, group);
          continue;
        }
        const directOptions = { ...options, stagingLane, transferId, groupPaths: group };
        if (requiresHostRelay(source, destination)) {
          await relayTarFilesCore(source, destination, group, timeoutMs, directOptions);
          if (failed) return;
          completed += 1;
          completedFiles += group.length;
          report("done", index + 1, group);
          continue;
        }
        const receive = `bash -o pipefail -c ${shellQuote(stagedTarUnpackingCommand(destination, transferCompression(directOptions), directOptions, directOptions.expectedFiles, group))}`;
        const guard = currentRemoteTransferGuard(destination, group, receive);
        const directCommand = directTarBatchCommand(source, destination, { ...directOptions, guard });
        try {
          await runRemoteBatchSsh(source, directCommand, group, timeoutMs, { ...options,
            stdinData: Buffer.concat([guard.header, Buffer.from(group.map(name => `${name}\0`).join(""), "utf8")]) });
        } catch (error) {
          if (error instanceof Error && error.stagingLane === undefined) error.stagingLane = stagingLane;
          const retryable = !/TRANSFER_(?:TASK|ADMISSION)/.test(formatError(error))
            && /host key verification failed|no .* host key|permission denied|connection timed out|connect to host|network is unreachable|could not resolve hostname|connection refused/i.test(formatError(error));
          if (!retryable || remoteTransferOutcomeUnknown()) {
            noteFailure(error);
            return;
          }
          try {
            await relayTarFiles(source, destination, group, timeoutMs, { ...options, stagingLane, transferId });
          } catch (relayError) {
            if (relayError instanceof Error && relayError.stagingLane === undefined) relayError.stagingLane = stagingLane;
            noteFailure(relayError);
            return;
          }
        }
        if (failed) return;
        completed += 1;
        completedFiles += group.length;
        report("done", index + 1, group);
      }
    } catch (error) {
      if (error instanceof Error && error.stagingLane === undefined) error.stagingLane = stagingLane;
      noteFailure(error);
      throw error;
    }
  });
  const settled = await Promise.allSettled(workers);
  const rejected = settled.find((item) => item.status === "rejected");
  if (failure) throw failure;
  if (rejected) throw rejected.reason;
  return groups.length;
}

function fpsyncProgressTitle(options = {}) {
  const raw = String(options.taskLabel || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const safe = raw
    .replace(/(password|passwd|token|secret|privateKey|private_key|agentToken)\s*[:=]\s*\S+/gi, "$1=<已遮蔽>")
    .replace(/Bearer\s+\S+/gi, "Bearer <已遮蔽>");
  if (safe) return `Worker 同步 · ${safe.slice(0, 180)}`;
  const source = String(options.source?.id || options.source?.host || "来源 Worker").slice(0, 40);
  const destination = String(options.destination?.id || options.destination?.host || "目标 Worker").slice(0, 40);
  const relative = options.directory ? String(options.relativePath || "")
    : Array.isArray(options.relativePaths) ? `${options.relativePaths.length} 个文件${options.relativePaths.length === 1 ? ` · ${options.relativePaths[0]}` : ""}` : "文件";
  return `Worker 同步 · ${source} → ${destination} · ${String(relative).slice(0, 80)}`;
}

async function syncServerToServerFpsync(options = {}) {
  const execute = (progress) => withTransferCapacity(options, () => syncServerToServerFpsyncCore(options, progress));
  if (options.apiMode) return execute({ report() {} });
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: fpsyncProgressTitle(options),
    cancellable: false,
  }, execute);
}

async function syncServerToServerFpsyncCore(options = {}, progress) {
  const notifyStartedAt = Date.now();
  const phaseLabels = { preparing: "准备清单", hashing: "SHA256 校验", packing: "流处理（打包、传输与解包）", transferring: "流处理（打包、传输与解包）",
    unpacking: "流处理（打包、传输与解包）", verifying: "内容复核", publishing: "发布文件", distributing: "本地分发" };
  const notification = options.apiMode ? undefined : transferContext.getStore()?.onProgress?.((snapshot) => {
    const label = phaseLabels[snapshot.phase] || "处理文件";
    const committed = snapshot.completedFiles !== undefined;
    const wire = committed || snapshot.phase === "transferring";
    const bytes = Number(wire ? snapshot.transferredBytes : snapshot.processedBytes) || 0;
    const files = committed ? `已完成 ${snapshot.completedFiles}/${snapshot.totalFiles} 个文件`
      : snapshot.processedFiles ? `阶段已处理 ${snapshot.processedFiles} 个文件` : "文件流处理中";
    const groups = snapshot.totalGroups ? ` · 分组 ${snapshot.completedGroups || 0}/${snapshot.totalGroups}` : "";
    progress.report({ message: `${label} · ${files}${groups} · ${Math.round(bytes / 1024)} KiB${wire ? " 实际流字节" : " 已处理"} · 已耗时 ${Math.floor((Date.now() - notifyStartedAt) / 1000)} 秒` });
  });
  let stageBlockContext = null;
  try {
  const requestedCompression = requestedTransferCompression(options);
  const source = directSyncTarget(options.source, "来源");
  const destination = directSyncTarget(options.destination, "目标");
  const destinationWorkerId = typeof options.destination.id === "string" ? options.destination.id : "";
  if (source.host === destination.host && source.port === destination.port && source.remotePath === destination.remotePath) throw new Error("来源与目标相同。");
  const directory = options.directory === true;
  const relativePath = directory ? directSyncRelativePath(options.relativePath) : "";
  if (directory && relativePath.split("/").length < 2 && options.manualRetain !== true) throw new Error("目录同步必须限定到 Plan 独立子目录。");
  const requested = directory ? [] : [...new Set((Array.isArray(options.relativePaths) ? options.relativePaths : []).map(directSyncRelativePath))].sort();
  if (!directory && (!requested.length || requested.length > 5000)) throw new Error("批量同步需要 1–5000 个项目内文件路径。");
  if (options.expectedSourceHashes !== undefined && (directory || !options.expectedSourceHashes || typeof options.expectedSourceHashes !== "object"
      || Array.isArray(options.expectedSourceHashes) || Object.keys(options.expectedSourceHashes).length !== requested.length
      || requested.some(name => typeof options.expectedSourceHashes[name] !== "string" || !/^[a-f0-9]{64}$/i.test(options.expectedSourceHashes[name]))))
    throw new Error("来源版本清单与本次文件范围不一致，未同步。");
  if (options.confirm !== true || options.pathConfirmed !== true) throw confirmationRequired({
    method: "sync.serverToServerFpsync", operation: "Worker 间分批打包同步", requires: ["confirm", "pathConfirmed"],
    source, destination, relativePath, relativePaths: requested, directory,
  });
  const transferPaths = directory ? [relativePath] : requested;
  destination.taskObservationRoots = registeredTaskRoots(destination, transferPaths);
  let sourceVersionError;
  const outcome = await withFileResourceLeases([
    fileResourceInput("Worker 同步范围", source.remotePath, transferPaths, remoteResourceServer(source), "read"),
    fileResourceInput("Worker 同步范围", destination.remotePath, transferPaths, remoteResourceServer(destination)),
  ], async () => {
  const timeoutMs = transferTimeoutMs(source, options);
  let reportedPercent = 0;
  const advance = (percent, message) => {
    const next = Math.max(reportedPercent, Math.min(100, percent));
    progress.report({ increment: next - reportedPercent, message });
    reportedPercent = next;
  };
  progress.report({ message: directory ? `清单：比对目录 ${relativePath} 的来源和目标哈希…` : `清单：比对 ${requested.length} 个文件的来源和目标哈希…` });
  const inventoryStartedAt = Date.now();
  let sourcePayload;
  let destinationPayload;
  if (directory) {
    [sourcePayload, destinationPayload] = await Promise.all([
      inspectRemoteScope(source, relativePath, true, timeoutMs, true),
      inspectRemoteScope(destination, relativePath, true, timeoutMs),
    ]);
    const stale = Object.keys(destinationPayload.files).filter((name) => !sourcePayload.files[name]);
    if (stale.length) throw new Error(`目标目录有 ${stale.length} 个旧文件，需要先通过双重确认清理：${stale.slice(0, 3).join("、")}`);
  } else {
    const inspected = await Promise.allSettled([
      inspectRemoteBatchFiles(source, requested, timeoutMs),
      inspectRemoteBatchFiles(destination, requested, timeoutMs),
    ]);
    if (inspected[0].status === "rejected") {
      let error = inspected[0].reason;
      if (options.expectedSourceHashes) {
        if (!error || typeof error !== "object") error = new Error(String(error));
        error.apiData = { ...(error.apiData || {}), code: "ARTIFACT_SOURCE_UNVERIFIED" };
      }
      throw error;
    }
    sourcePayload = inspected[0].value;
    if (requested.some((name) => !sourcePayload.files[name])) {
      const error = new Error("来源 Worker 缺少批量同步文件；同步保持待处理。");
      if (options.expectedSourceHashes) {
        error.apiData = { code: "ARTIFACT_SOURCE_CHANGED" };
        sourceVersionError = error;
        return;
      }
      throw error;
    }
    if (options.expectedSourceHashes && requested.some(name => String(sourcePayload.files[name]?.sha256 || "").toLowerCase()
        !== options.expectedSourceHashes[name].toLowerCase())) {
      sourceVersionError = Object.assign(new Error("来源产物在传输前已变化，未同步旧版本。"), { apiData: { code: "ARTIFACT_SOURCE_CHANGED" } });
      return;
    }
    if (inspected[1].status === "rejected") throw inspected[1].reason;
    destinationPayload = inspected[1].value;
  }
  const sourceHashes = sourcePayload.files;
  const destinationHashes = destinationPayload.files;
  const inventoryMs = Math.max(0, Date.now() - inventoryStartedAt);
  const paths = directory ? Object.keys(sourceHashes).sort() : requested;
  const digest = (entry) => typeof entry === "string" ? entry : entry && entry.sha256;
  const fileSizes = Object.fromEntries(paths.map((name) => [name, Number(sourceHashes[name]?.size) || 0]));
  const changed = paths.filter((name) => digest(sourceHashes[name]) !== digest(destinationHashes[name]));
  const missingFiles = changed.filter(name => !digest(destinationHashes[name])).length;
  const differentFiles = changed.length - missingFiles;
  const unchangedFiles = paths.length - changed.length;
  const transferController = transferContext.getStore();
  if (transferController) {
    transferController.totalBytes = changed.reduce((sum, name) => sum + fileSizes[name], 0);
    transferController.comparedFiles = paths.length;
    transferController.changedFiles = changed.length;
    Object.assign(transferController, { missingFiles, differentFiles, unchangedFiles });
    transferController.updateProgress({ phase: "preparing", scope: transferController.id, processedFiles: 0,
      completedFiles: 0, totalFiles: changed.length, completedGroups: 0 });
  }
  const compressionDecision = changed.length
    ? await selectTransferCompression({ ...options, compression: requestedCompression }, source, destination, changed, fileSizes)
    : { compression: requestedCompression === "none" ? "none" : requestedCompression === "zstd" ? "zstd" : "gzip", reason: "no-changed-files", sampleBytes: 0 };
  const compression = compressionDecision.compression;
  let wireBytes = 0;
  const effectiveOptions = { ...options, generation: options.generation || options._operationId || transferController?.operationId || transferController?.id || nextTransferId("staging"), compression, expectedFiles: sourceHashes, wireTelemetry: true, onWireBytes: (count) => { wireBytes += count; } };
  const planned = partitionTransferPaths(changed, options.singleStream === true ? Math.max(changed.length, 1) : 80,
    FPSYNC_PARALLEL_STREAMS, fileSizes, FPSYNC_MAX_BATCH_BYTES);
  // Inspect only this run's identities. An expired slot requires manual
  // review; the transfer never confirms, isolates or deletes it automatically.
  // EXACTLY the receiver's own normalization (transferScope64 over options.generation, which the
  // effective options always set): a plain supported run id like "run-1" must reach the reclaim
  // check, the reclaim itself and the stage-block probe as the same 64-hex generation the
  // staging request carries — the raw value would fail invalid-scope/`generation` comparison and
  // silently disable both new features. transferScope64 is idempotent, so hex ids stay identical.
  const stageGeneration = transferScope64(effectiveOptions.generation);
  const stageScopeText = stagedScope(effectiveOptions);
  const stageIdentities = [0, 1].map(stagingLane => stagedLogicalKey(destination.remotePath, [], { ...effectiveOptions, stagingLane }));
  const stageExpiry = stagedSlotExpirySettings();
  stageBlockContext = { destination: { ...destination, id: destinationWorkerId }, generation: stageGeneration, scope: stageScopeText, identities: stageIdentities,
    profile: String(options.profile || destination.profile || ""), expiryMs: stageExpiry.expiryMs };
  const stagedSlotReclaim = [];
  let blockedLane;
  if (stageExpiry.enabled && planned.length) {
    const reclaimConsumerRoot = typeof options.consumerRoot === "string" && options.consumerRoot ? options.consumerRoot
      : String(vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || "");
    for (const stagingLane of [0, 1]) {
      try {
        const { blockedReport, ...reclaim } = await reclaimExpiredStagedSlots({ destination, scope: stageScopeText, lane: stagingLane,
          identity: stageIdentities[stagingLane], generation: stageGeneration,
          consumerRoot: reclaimConsumerRoot, api: cleanupFileApi, expiryMs: stageExpiry.expiryMs });
        stagedSlotReclaim.push(reclaim);
        // The first group of each worker is assigned before either starts writing.
        if (blockedReport && stagingLane < Math.min(FPSYNC_PARALLEL_STREAMS, planned.length)) {
          blockedLane = { lane: stagingLane, report: blockedReport };
          break;
        }
      } catch { /* Without a conclusive preview the receiver still enforces admission. */ }
    }
  }
  progress.report({ message: changed.length
    ? "清单完成（" + inventoryMs + " ms）；跳过相同 " + unchangedFiles + "，目标缺失 " + missingFiles + "，内容不同 " + differentFiles + "；采用" + (compression === "none" ? "无压缩" : compression === "zstd" ? "zstd 压缩" : "gzip 压缩") + "流处理 " + changed.length + "/" + paths.length + " 个文件，共 " + planned.length + " 组"
    : `清单完成（${inventoryMs} ms）；${paths.length} 个文件均无需传输，准备校验…` });
  if (changed.length) {
    if (source.sshBinding) {
      try { await assertBoundSshIdentity(source.sshBinding); }
      catch (error) {
        if (options.expectedSourceHashes && error && typeof error === "object") error.apiData = { code: "ARTIFACT_SOURCE_IDENTITY_CHANGED" };
        throw error;
      }
    }
    if (destination.sshBinding) await assertBoundSshIdentity(destination.sshBinding);
    currentApiRequestContext()?.signal?.throwIfAborted();
    currentApiRequestContext()?.assertCurrent?.();
    if (blockedLane) {
      const { lane, report } = blockedLane;
      const error = new Error("TRANSFER_STAGE_PENDING: 本次同步所需的两个暂存槽已由其他代占用，未启动传输。");
      await attachStagedStageBlock(error, { ...stageBlockContext, lane, identity: stageIdentities[lane],
        incomingGeneration: stageGeneration }, report);
      error.apiData.notStarted = true;
      throw error;
    }
  }
  const streamStartedAt = Date.now();
  const partitions = await transferPartitionedTar(source, destination, changed, timeoutMs, (event) => {
    // Only a successfully exited, hash-verified receiver commits a whole group.
    // Child-local packing/unpacking counters must never overwrite this total.
    transferController?.updateProgress({ phase: "transferring", scope: `groups:${transferController.id}`,
      processedFiles: event.completedFiles, completedFiles: event.completedFiles, totalFiles: event.totalFiles,
      completedGroups: event.completed, totalGroups: event.total });
    if (event.phase === "start") {
      progress.report({ message: `正在流处理（打包、传输与解包）第 ${event.index}/${event.total} 组（${event.groupFiles} 个文件）· 已完成 ${event.completed}/${event.total} 组` });
      return;
    }
    const percent = event.totalFiles ? Math.floor(event.completedFiles * 90 / event.totalFiles) : 90;
    advance(percent, `第 ${event.index}/${event.total} 组流处理结束 · 已完成 ${event.completedFiles}/${event.totalFiles} 个文件`);
  }, { ...effectiveOptions, fileSizes });
  const streamMs = Math.max(0, Date.now() - streamStartedAt);
  compressionHistory.record(compressionHistory.key(source, destination), wireBytes, streamMs);
  advance(95, `流处理结束（${streamMs} ms，含打包、传输与解包）；正在校验目标 Worker 的 ${paths.length} 个文件…`);
  const verifyStartedAt = Date.now();
  const verifiedPayload = directory
    ? await inspectRemoteScope(destination, relativePath, true, timeoutMs)
    : await inspectRemoteBatchFiles(destination, requested, timeoutMs);
  const verified = verifiedPayload.files;
  const verifyMs = Math.max(0, Date.now() - verifyStartedAt);
  if (paths.some((name) => digest(sourceHashes[name]) !== digest(verified[name]))) throw new Error("分批打包同步后 SHA256 不一致；同步保持待处理。");
  const hashCache = {
    hits: sourcePayload.cacheHits + destinationPayload.cacheHits + verifiedPayload.cacheHits,
    rehash: sourcePayload.cacheRehash + destinationPayload.cacheRehash + verifiedPayload.cacheRehash,
    digestReads: sourcePayload.digestReads + destinationPayload.digestReads + verifiedPayload.digestReads,
    cacheQueries: sourcePayload.cacheQueries + destinationPayload.cacheQueries + verifiedPayload.cacheQueries,
  };
  const timing = {
    inventoryMs,
    streamMs,
    verifyMs,
    totalMs: Math.max(0, Date.now() - inventoryStartedAt),
    streamPhase: "pack+network+unpack",
    hashCache,
  };
  advance(100, `完成：传输 ${changed.length}/${paths.length} 个文件，SHA256 校验通过 · 清单 ${timing.inventoryMs} ms · 流处理 ${timing.streamMs} ms · 校验 ${timing.verifyMs} ms`);
  return { ok: true, paths: paths.length, transferredFiles: changed.length, partitions,
    verification: "sha256", transport: "partitioned-tar", compression, singleStream: options.singleStream === true,
    directory, relativePath, timing, hashCache, compressionDecision, wireBytes, missingFiles, differentFiles, unchangedFiles,
    stagedSlotReclaim };
  });
  if (sourceVersionError) throw sourceVersionError;
  return outcome;
  } catch (error) {
    // A blocked admission keeps its exact TRANSFER_STAGE_PENDING text (prefix untouched, release
    // bindings never parsed from text) and additionally carries the structured stage block so the
    // caller can show WHICH host and WHICH scope is stuck. Evidence gathering must never replace
    // the original failure: any probe problem falls back to the untouched error.
    if (stageBlockContext && !error?.stageBlock && /TRANSFER_STAGE_PENDING/.test(String(error && error.message || ""))) {
      const lane = Number.isInteger(error && error.stagingLane) ? error.stagingLane : 0;
      try {
        await attachStagedStageBlock(error, { ...stageBlockContext, lane, identity: stageBlockContext.identities[lane],
          incomingGeneration: stageBlockContext.generation });
      } catch { /* the original error travels unchanged */ }
    }
    throw error;
  } finally { notification?.dispose?.(); }
}

function resolveDownloadSftp(localPath, options) {
  const sftp = options.server || options.remotePath || options.host || options.projectBinding !== undefined
    ? resolveUploadSftp(localPath, options) : readSftpConfig(localPath);
  return sftp && options.server?.sshBinding && !sftp.sshBinding
    ? { ...sftp, sshBinding: options.server.sshBinding } : sftp;
}

async function syncFromRemoteCore(options = {}, resolvedSftp) {
  try {
    const workspaceFolder = getPrimaryWorkspaceFolder();
    if (!workspaceFolder && !options.localPath) {
      const message = "请先打开 SimpleSFTP 工作区，或传入 localPath。";
      if (options.apiMode) throw new Error(message);
      vscode.window.showErrorMessage(message);
      return { ok: false, error: message };
    }

    const localPath = String(options.localPath || getWorkspaceRoot()).trim();
    const hasTargetOptions = Boolean(options.server || options.remotePath || options.host || options.projectBinding !== undefined);
    const sftp = resolvedSftp || resolveDownloadSftp(localPath, options);
    if (!sftp) {
      const message = hasTargetOptions ? "未提供可用的远端来源。" : "当前工作区未找到 .vscode/sftp.json。";
      if (options.apiMode) throw new Error(message);
      vscode.window.showErrorMessage(message);
      return { ok: false, error: message };
    }

    const assertHandoffCurrent = () => {
      if (!options.expectedWorkspaceUri) return;
      assertWorkspaceStillOpen(options.expectedWorkspaceUri);
      assertTransferTargetUnchanged(options.expectedTransferTarget, readSftpConfig(localPath));
    };
    assertHandoffCurrent();

    const savedScope = options.requireSavedScope === true ? readTargetDownloadScope(localPath, options, sftp, true) : undefined;
    await confirmTransferPath({ localPath, sftp, operation: "远端同步到本地", detail: Array.isArray(options.paths) ? `仅下载：${options.paths.join("、")}` : "远端项目文件覆盖到当前工作区", options });
    assertHandoffCurrent();
    if (options.expectedDownloadScope && (JSON.stringify(options.expectedDownloadScope) !== JSON.stringify(savedScope)
      || JSON.stringify(savedScope) !== JSON.stringify(readTargetDownloadScope(localPath, options, sftp, true))))
      throw new Error("已保存的下载范围发生变化，请重新审核。");

    const cfg = vscode.workspace.getConfiguration("simpleSftp");
    const markerName = cfg.get("handoffMarkerName") || DEFAULT_HANDOFF_MARKER;
    const marker = await readRemoteHandoffMarker(sftp, markerName).catch(() => {
      currentApiRequestContext()?.signal?.throwIfAborted();
      currentApiRequestContext()?.assertCurrent?.();
      return null;
    });
    if (!options.apiMode && options.confirmMarker !== false && marker) {
      const action = await vscode.window.showInformationMessage(
        `上次交接上传：${marker.device || "未知设备"}，时间 ${formatTime(marker.markedAt)}。是否继续从远端同步到本地？`,
        "继续",
        "取消"
      );
      if (action !== "继续") return;
    }

    const syncStartedAt = new Date();
    const scopedPaths = options.requireSavedScope !== true && Array.isArray(options.paths) ? options.paths : null;
    const downloadScope = options.requireSavedScope === true ? savedScope
      : scopedPaths ? explicitDownloadScope(options) : readTargetDownloadScope(localPath, options, sftp);
    assertHandoffCurrent();
    if (scopedPaths) assertSafeScopedLocalPaths(localPath, downloadScope.paths);
    await downloadRemoteToLocal({ localPath, sftp, downloadScope });
    if (!scopedPaths) {
      writeLocalSessionRecord(localPath, {
        action: "remoteToLocal",
        device: getDeviceName(),
        remotePath: sftp.remotePath,
        at: new Date().toISOString(),
      });
      writeUploadState(localPath, {
        lastUploadedAt: syncStartedAt.toISOString(),
        mode: "remoteToLocal",
        targetKey: transferPathConfirmationKey(localPath, sftp),
        remotePath: sftp.remotePath,
      });
    }
    if (options.apiMode) {
      return {
        ok: true,
        localPath,
        remotePath: sftp.remotePath,
        downloadedAt: syncStartedAt.toISOString(),
        ...(scopedPaths ? { paths: downloadScope.paths } : {}),
      };
    }
    vscode.window.showInformationMessage("SimpleSFTP 已完成远端到本地同步。");
  } catch (error) {
    if (options.apiMode) throw error;
    vscode.window.showErrorMessage(`启动远端到本地同步失败：${formatError(error)}`);
  }
}

async function markHandoffReady(options = {}) {
  const localPath = resolveLocalWorkspacePath(options.localPath, "上传并标记交接");
  return withHostOperationLease("mark-handoff-ready", "上传并标记交接", localPath, () => markHandoffReadyCore({ ...options, localPath }));
}

function resolveHandoffTarget(localPath, options) {
  if (!options.server && !options.host && !options.sftpHost && !options.sshHost && !options.sshConfigHost
    && !options.sshConfigAlias && !options.remotePath && !options.remoteBase) return readSftpConfig(localPath);
  const server = options.server || {};
  if (!firstNonEmpty(server.transferHost, server.resolvedHost, server.sftpHost, server.sshHost, server.host,
    server.sshConfigHost, server.sshConfigAlias, options.sftpHost, options.sshHost, options.host, options.sshConfigHost, options.sshConfigAlias)
    || !requestedRemotePath(options)) {
    throw new Error("交接的明确服务器目标不完整，未使用工作区默认目标。");
  }
  return resolveUploadSftp(localPath, { ...options, port: options.port || options.sshPort || server.sshPort || server.port || 22 });
}

async function markHandoffReadyCore(options = {}) {
  try {
    const workspaceFolder = getWorkspaceFolderForFile(options.localPath || "") || getPrimaryWorkspaceFolder();
    const localPath = String(options.localPath || getWorkspaceRoot() || "").trim();
    if (!workspaceFolder && !localPath) {
      const message = "请先打开 SimpleSFTP 工作区，或由调用方传入 localPath。";
      if (options.apiMode) throw new Error(message);
      vscode.window.showErrorMessage(message);
      return { ok: false, error: message };
    }
    const sftp = resolveHandoffTarget(localPath, options);
    if (!sftp || !sftp.remotePath || !sftp.host) {
      const message = "当前工作区没有可用的 .vscode/sftp.json。";
      if (options.apiMode) throw new Error(message);
      vscode.window.showErrorMessage(message);
      return { ok: false, error: message };
    }

    if (options.expectedTransferTarget) assertTransferTargetUnchanged(options.expectedTransferTarget, sftp);
    const workspaceUri = workspaceFolder?.uri.toString(true);
    const assertCurrent = () => {
      if (workspaceUri) assertWorkspaceStillOpen(workspaceUri);
      assertTransferTargetUnchanged(sftp, resolveHandoffTarget(localPath, options));
    };
    await confirmTransferPath({ localPath, sftp, operation: "写入交接标记", detail: "远端项目交接标记；若选择上传则包含全部本地文件", options });

    let uploadRequested = false;
    if (options.apiMode) {
      uploadRequested = options.upload === true;
    } else {
      const action = await vscode.window.showInformationMessage(
        "是否先上传全部本地代码，再把该项目标记为可交接到下一台设备？",
        "上传全部并标记",
        "仅标记",
        "取消"
      );
      if (!action || action === "取消") return { ok: false, cancelled: true };
      uploadRequested = action === "上传全部并标记";
    }

    assertCurrent();
    const uploadResult = uploadRequested ? await uploadAllLocalToRemote({ localPath, sftp, pathConfirmed: true, options }) : undefined;

    const marker = {
      version: 1,
      project: path.posix.basename(String(sftp.remotePath).replace(/\/+$/, "")),
      remotePath: sftp.remotePath,
      localPath,
      device: getDeviceName(),
      user: os.userInfo().username,
      markedAt: new Date().toISOString(),
      uploadRequested,
      uploadMode: uploadRequested ? "all" : "none",
    };

    const cfg = vscode.workspace.getConfiguration("simpleSftp");
    const markerName = cfg.get("handoffMarkerName") || DEFAULT_HANDOFF_MARKER;
    assertCurrent();
    const markerObservation = await writeRemoteHandoffMarker(sftp, markerName, marker, options);
    const taskObservation = uploadResult?.taskObservation === "unavailable" || markerObservation === "unavailable"
      ? "unavailable" : markerObservation || uploadResult?.taskObservation;
    writeLocalSessionRecord(localPath, {
      action: "handoffReady",
      ...marker,
    });

    if (options.apiMode) {
      return {
        ok: true,
        localPath,
        remotePath: sftp.remotePath,
        markedAt: marker.markedAt,
        uploadRequested,
        ...(taskObservation ? { taskObservation } : {}),
      };
    }
    vscode.window.showInformationMessage(`SimpleSFTP 已由 ${marker.device} 写入交接标记。`);
  } catch (error) {
    if (options.apiMode) throw error;
    vscode.window.showErrorMessage(`写入交接标记失败：${formatError(error)}`);
  }
}

async function uploadWorkspace(options = {}) {
  const localPath = resolveLocalWorkspacePath(options.localPath, "上传工作区");
  if (!transferContext.getStore()?.operationId) {
    const operationId = nextTransferId("upload-workspace");
    try {
      const target = resolveUploadSftp(localPath, options);
      const origin = { method: "upload.workspace", kind: "workspace-upload", targetId: String(options.targetId || options.server?.id || ""),
        ...(options.server?.id ? { id: String(options.server.id) } : {}),
        localPath, host: String(target?.host || ""), port: target?.port, remotePath: String(target?.remotePath || ""), username: target?.username || "",
        ...(target?.projectBoundTarget ? { projectBoundTarget: true, username: target.username, sshBinding: target.sshBinding } : {}) };
      const scope = workspaceUploadTransferScope(options, origin, operationId);
      await beginTransferOperation(operationId, "", true, transferRequestKey("upload.workspace", options), undefined, scope, origin);
      let controller;
      try {
        controller = createTransferController({ id: nextTransferId("workspace-upload-parent"), operation: "upload.workspace",
          localPath, remotePath: target?.remotePath || "", host: target?.host || "", remoteMutation: true });
        controller.operationId = operationId;
        return await transferContext.run(controller, () => uploadWorkspace({ ...options, expectedTransferTarget: target }));
      } finally { controller?.dispose(); await finishTransferOperation(operationId); }
    } catch (error) {
      if (options.apiMode) throw error;
      const message = `上传工作区失败：${formatError(error)}`;
      vscode.window.showErrorMessage(message);
      return { ok: false, error: message };
    }
  }
  return withHostOperationLease("upload-workspace", "上传工作区", localPath, () => uploadWorkspaceCore(options));
}

async function uploadWorkspaceCore(options = {}) {
  try {
    const localPath = resolveLocalWorkspacePath(options.localPath, "上传工作区");
    if (!localPath) throw new Error("请先打开工作区，或传入 localPath。");
    const sftp = resolveUploadSftp(localPath, options);
    if (options.expectedTransferTarget) assertTransferTargetUnchanged(options.expectedTransferTarget, sftp);
    if (!sftp || !sftp.remotePath || !sftp.host) {
      throw new Error("未提供可用的 SFTP 目标。");
    }
    const remoteRoot = String(sftp.remotePath || "").replace(/\/+$/, "");
    await confirmTransferPath({ localPath, sftp, operation: "上传工作区", detail: options.manifest ? "manifest 指定代码文件" : "当前工作区内未被忽略的文件", options });
    migrateLegacyCodeSyncState(localPath);
    const state = createCodeSyncState(sftp, options);
    const manifest = getManagedManifest(options.manifest);
    let previousState = null;
    if (manifest && options.transientManifest !== true) {
      try {
        previousState = await readRemoteCodeManifest(sftp);
        if (previousState && (!previousState.manifest || typeof previousState.manifest !== "object"
          || !previousState.manifest.files || typeof previousState.manifest.files !== "object" || Array.isArray(previousState.manifest.files)))
          throw new Error("旧代码清单格式无效");
        if (previousState && Object.keys(previousState.manifest.files).some(file => !isSafeRemoteManagedPath(file)))
          throw new Error("旧代码清单包含无法安全核实的路径");
      }
      catch (error) {
        const message = `无法读取远端旧代码清单，未上传或更改清单：${String(error?.message || error)}`;
        if (!options.apiMode) void vscode.window.showWarningMessage(message);
        return { ok: false, code: "MANAGED_MANIFEST_QUERY_FAILED", error: message, remotePath: remoteRoot };
      }
    }
    const previousManifest = previousState && typeof previousState === "object" ? previousState.manifest : null;
    const legacyManagedDir = previousState && typeof previousState === "object" ? previousState.legacyManagedDir : "";
    const inManagedScope = file => managedCodePathInScope(file, options.managedScopePaths, options.managedExcludedPaths);
    const stateManifest = manifest && previousManifest
      ? { ...Object.fromEntries(Object.entries(previousManifest.files).filter(([file]) => !Object.hasOwn(manifest, file)
        && (options.managedScopedManifest !== true && isIgnoredLocalPath(file, sftp.ignore) || !inManagedScope(file)))), ...manifest }
      : manifest;
    let missingManagedFiles = manifest && options.transientManifest !== true
      ? getMissingManagedFiles(previousManifest, manifest, options.managedScopedManifest === true ? [] : sftp.ignore).filter(inManagedScope)
      : [];
    let uploadStats;
    if (manifest) {
      const before = options.preComparedManifest === true
        ? { mismatches: Object.keys(manifest) }
        : await inspectRemoteManagedFiles(sftp, manifest, transferTimeoutMs(sftp, options));
      uploadStats = await uploadManifestLocalFilesToRemote({
        localPath,
        sftp,
        manifest,
        changedPaths: before.mismatches,
        uploadOptions: options,
      });
      const after = await inspectRemoteManagedFiles(sftp, manifest, transferTimeoutMs(sftp, options));
      if (after.mismatches.length) throw new Error(`远端代码内容校验失败：${after.mismatches.slice(0, 12).join("、")}`);
      uploadStats.verification = { method: "remote-sha256", checkedFiles: Object.keys(manifest).length, changedFiles: before.mismatches.length };
    } else {
      uploadStats = await uploadAllLocalToRemote({ localPath, sftp, writeState: options.stateFileMode !== "virtual", pathConfirmed: true, options });
    }
    let missingQueryError = "";
    let stateWritten = false;
    if (missingManagedFiles.length) {
      const requestedMissing = missingManagedFiles;
      const node = { id: options.targetId || options.id || sftp.name || sftp.host, kind: "remote", host: sftp.host,
        user: sftp.user || sftp.username, port: sftp.port, root: remoteRoot,
        ...(sftp.sshBinding ? { sshBinding: sftp.sshBinding } : {}) };
      try {
        await withFileResourceLeases([fileResourceInput("核实旧代码路径", remoteRoot, missingManagedFiles, remoteResourceServer(sftp), "read")], async () => {
          const remaining = [];
          let observedRootIdentity;
          for (const relativePath of missingManagedFiles) {
            try {
              const proof = await cleanupFileApi.inspect({ node, consumerRoot: localPath, target: { relativePath, type: "file" },
                presenceOnly: true, allowMissing: true, observeExecutors: true });
              const identity = proof?.rootIdentity;
              if (!identity || identity.path !== path.posix.normalize(remoteRoot) || typeof identity.device !== "string" || typeof identity.inode !== "string"
                || observedRootIdentity && JSON.stringify(identity) !== observedRootIdentity) throw new Error("远端项目根身份未核实或发生变化");
              observedRootIdentity ||= JSON.stringify(identity);
              if (proof?.ok !== true || proof.executorsChecked !== true || !Array.isArray(proof.executors)
                || proof.executors.length || proof.target?.missing !== true || proof.target?.type !== "file"
                || proof.target?.absolutePath !== path.posix.join(remoteRoot, relativePath)) remaining.push(relativePath);
            } catch (error) {
              missingQueryError ||= String(error?.message || error);
              remaining.push(relativePath);
            }
          }
          if (!remaining.length) {
            await writeRemoteCodeSyncState(sftp, state, stateManifest);
            stateWritten = true;
          }
          missingManagedFiles = remaining;
        });
      } catch (error) { missingQueryError ||= String(error?.message || error); missingManagedFiles = requestedMissing; }
    }
    if (missingManagedFiles.length) {
      const message = `代码文件已上传，但远端旧文件尚待逐路径预览并两次确认清理或重新查询；同步未完成，清单更新未确认：${missingManagedFiles.slice(0, 20).join("、")}${missingQueryError ? `；查询或更新失败：${missingQueryError}` : ""}`;
      if (!options.apiMode) void vscode.window.showWarningMessage(message);
      return { ok: false, partial: true, code: "STALE_MANAGED_FILES_REVIEW_REQUIRED", error: message,
        cleanupCandidates: missingManagedFiles, remotePath: remoteRoot, stats: uploadStats };
    }
    const prune = { deleted: 0 };
    if (options.transientManifest !== true && !stateWritten) await writeRemoteCodeSyncState(sftp, state, stateManifest);
    if (options.stateFileMode !== "virtual") {
      writeLocalCodeSyncState(localPath, state);
    }
    const legacyLocalManagedDir = path.join(localPath, "zlk_cluster");
    const hasLegacyLocalManagedDir = fs.existsSync(legacyLocalManagedDir);
    if (hasLegacyLocalManagedDir) {
      void vscode.window.showWarningMessage(`检测到本地旧版托管目录 ${legacyLocalManagedDir}。新状态已写入 simple_cluster；请人工核对后手动删除。`);
    }
    if (legacyManagedDir && !options.apiMode) {
      void vscode.window.showWarningMessage(`检测到旧版托管目录 ${remoteRoot}/${legacyManagedDir}。新上传已改用 ${remoteRoot}/simple_cluster；请人工核对其中的自有文件后手动删除该目录。`);
    }
    return {
      ok: true,
      targetId: options.targetId || options.id || sftp.name || sftp.host,
      remotePath: sftp.remotePath,
      fingerprint: state.fingerprint,
      uploadedAt: state.updatedAt,
      deletedRemoteFiles: prune.deleted,
      stats: uploadStats,
      legacyManagedPath: legacyManagedDir ? `${remoteRoot}/${legacyManagedDir}` : "",
      cleanupRequired: Boolean(legacyManagedDir || hasLegacyLocalManagedDir),
    };
  } catch (error) {
    if (options.apiMode) throw error;
    const message = `上传工作区失败：${formatError(error)}`;
    vscode.window.showErrorMessage(message);
    return { ok: false, error: message };
  }
}

async function uploadManifestLocalFilesToRemote({ localPath, sftp, manifest, changedPaths, uploadOptions = {} }) {
  const uploadPlan = createManifestUploadPlan({ localPath, sftp, manifest, changedPaths });
  if (uploadPlan.fileCount > 0) {
    return await runUploadWithProgress({ ...uploadOptions, localPath, sftp }, `上传受管理代码文件 -> ${sftp.remotePath}`, (token, progress) => runLocalTarUpload({
        localPath,
        sftp,
        uploadPlan,
        operation: "上传受管理代码文件",
        timeoutMs: transferTimeoutMs(sftp, uploadOptions),
        token,
        transferId: uploadOptions.transferId,
        progress,
      }));
  }
  return {
    fileCount: 0,
    byteCount: 0,
    excludedRuleHits: 0,
    excludedNestedGitRepos: 0,
    nestedGitRoots: [],
    durationMs: 0,
    verification: { method: "manifest-empty" },
  };
}

async function uploadExplorerSelection(uri, selectedUris) {
  try {
    const uris = Array.isArray(selectedUris) && selectedUris.length ? selectedUris : uri ? [uri] : [];
    if (!uris.length) throw new Error("请在资源管理器中选择一个或多个文件。");
    const folder = vscode.workspace.getWorkspaceFolder(uris[0]);
    if (!folder || uris.some(item => vscode.workspace.getWorkspaceFolder(item)?.uri.toString(true) !== folder.uri.toString(true)))
      throw new Error("请选择同一工作区内的文件。");
    const workspaceUri = folder.uri.toString(true), localBase = getWorkspaceRoot(folder);
    const server = projectUploadServer(localBase);
    const target = resolveUploadSftp(localBase, { server });
    const files = uris.map(item => {
      const localPath = workspaceHostPathForUri(item), relative = path.relative(localBase, localPath);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw new Error("所选文件不在工作区内。");
      if (localPath.trim() !== localPath || !fs.lstatSync(localPath).isFile()) throw new Error(`不能上传所选路径：${localPath}`);
      return { localPath, relativePath: sanitizeRelativeUploadPath(toPosixPath(relative)) };
    });
    assertWorkspaceStillOpen(workspaceUri);
    return await uploadFiles({ localBase, files, server, expectedTransferTarget: target, workspaceUploadUri: workspaceUri, requireTargetPreview: true });
  } catch (error) {
    vscode.window.showErrorMessage(`上传所选文件失败：${formatError(error)}`);
    return { ok: false, error: formatError(error) };
  }
}

async function uploadFilesFromCommand(options = {}) {
  if (options.apiMode || options.files || options.manifest) return uploadFiles(options);
  const localBase = resolveLocalWorkspacePath(options.localBase || options.localPath, "上传指定文件");
  const folder = (vscode.workspace.workspaceFolders || []).find(item => getWorkspaceRoot(item) === localBase);
  if (!folder) throw new Error("请先打开需要上传的工作区。");
  const uris = await vscode.window.showOpenDialog({
    defaultUri: folder.uri, canSelectFiles: true, canSelectFolders: false, canSelectMany: true,
    title: "选择要上传的工作区文件",
  });
  if (!uris?.length) return { ok: false, cancelled: true };
  if (uris.some(item => vscode.workspace.getWorkspaceFolder(item)?.uri.toString(true) !== folder.uri.toString(true)))
    throw new Error("请选择所选工作区内的文件。");
  return uploadExplorerSelection(uris[0], uris);
}

function projectUploadServer(localBase) {
  const server = readSftpConfig(localBase);
  if (!server?.host || !server?.remotePath) throw new Error("所选工作区未配置 SFTP 目标。");
  const port = normalizeSshPort(server.port, 22), username = server.username || "";
  return { ...server, port, sshPort: port, user: username, username, privateKeyPath: server.privateKeyPath || "" };
}

async function uploadFiles(options = {}) {
  const createOnly = uploadCreateOnlyRequested(options);
  if (createOnly) verifiedCreateOnlyReceiverCode();
  const localPath = resolveLocalWorkspacePath(options.localBase || options.localPath, "上传指定文件");
  if (!transferContext.getStore()?.operationId) {
    const operationId = String(options.transferId || nextTransferId("upload-files"));
    try {
      const target = resolveUploadSftp(localPath, options);
      if (options.expectedTransferTarget) assertTransferTargetUnchanged(options.expectedTransferTarget, target);
      const scope = uploadFilesTransferScope("upload.files", options, target);
      await beginTransferOperation(operationId, "", true, transferRequestKey("upload.files", options), undefined, scope,
        { method: "upload.files", localPath, host: target.host, port: target.port, remotePath: target.remotePath, username: target.username || "",
          ...(createOnly ? { createOnly: true } : {}),
          ...(options.server?.id ? { id: String(options.server.id) } : {}),
          ...(target.projectBoundTarget ? { projectBoundTarget: true, sshBinding: target.sshBinding } : {}) });
      let controller;
      try {
        controller = createTransferController({ id: nextTransferId("files-upload-parent"), operation: "upload.files",
          localPath, remotePath: target?.remotePath || "", host: target?.host || "", remoteMutation: true });
        controller.operationId = operationId;
        controller.uploadFilesScope = scope;
        return await transferContext.run(controller, () => uploadFiles({ ...options, expectedTransferTarget: target }));
      } finally { controller?.dispose(); await finishTransferOperation(operationId); }
    } catch (error) {
      if (options.apiMode) throw error;
      const message = `上传指定文件失败：${formatError(error)}`;
      vscode.window.showErrorMessage(message);
      return { ok: false, error: message };
    }
  }
  const operationId = String(transferContext.getStore()?.operationId || options.transferId || nextTransferId("upload-files"));
  activeUploadOperations.set(operationId, { id: operationId, stage: "acquiring-lease", startedAt: new Date().toISOString() });
  try {
    return await withHostOperationLease("upload-files", "上传指定文件", localPath, () => {
      setUploadOperationStage(operationId, "preparing-files");
      return uploadFilesCore({ ...options, transferId: operationId });
    });
  } finally {
    activeUploadOperations.delete(operationId);
  }
}

function setUploadOperationStage(operationId, stage) {
  const operation = activeUploadOperations.get(operationId);
  if (operation) operation.stage = stage;
}

async function uploadFilesCore(options = {}) {
  let sealedSource;
  try {
    const localBase = resolveLocalWorkspacePath(options.localBase || options.localPath, "上传指定文件");
    if (!localBase) throw new Error("请先打开工作区，或传入 localBase。");
    const sftp = resolveUploadSftp(localBase, options);
    if (options.expectedTransferTarget) assertTransferTargetUnchanged(options.expectedTransferTarget, sftp);
    if (!sftp || !sftp.remotePath || !sftp.host) throw new Error("没有可用的 SFTP 上传目标。");
    const files = Array.isArray(options.files) ? options.files : [];
    if (!files.length && !options.manifest) throw new Error("没有要上传的文件。");
    const targets = uploadFileTargets(options, localBase);
    const protectedTarget = createOnlyUploadTarget(options, localBase, sftp, targets);
    const receiverCode = protectedTarget ? verifiedCreateOnlyReceiverCode() : undefined;
    if (protectedTarget)
      sealedSource = await sealCreateOnlyUploadSource({ fullPath: protectedTarget.localPath, size: fs.lstatSync(protectedTarget.localPath).size });
    setUploadOperationStage(options.transferId, "confirming-path");
    const detail = protectedTarget ? createOnlyUploadDetail(protectedTarget, sftp) : options.workspaceUploadUri
      ? targets.map(item => `${item.relativePath} → ${path.posix.join(sftp.remotePath, item.relativePath)}`).join("\n")
      : filesSummary(options.files, localBase);
    await confirmTransferPath({ localPath: localBase, sftp, operation: "上传指定文件", detail, options });
    if (options.workspaceUploadUri) {
      assertWorkspaceStillOpen(options.workspaceUploadUri);
      assertTransferTargetUnchanged(sftp, resolveUploadSftp(localBase, { server: projectUploadServer(localBase) }));
    }
    setUploadOperationStage(options.transferId, "preparing-files");
    const relativePaths = [];
    const uploadPlanFiles = [];
    for (const { localPath, relativePath } of targets.filter(item => !item.manifest)) {
      if (!localPath || !fs.existsSync(localPath) || !fs.lstatSync(localPath).isFile()) {
        throw new Error(`本地文件不存在：${localPath || "-"}`);
      }
      relativePaths.push(relativePath);
      uploadPlanFiles.push({ relativePath, fullPath: localPath, size: sealedSource ? sealedSource.stat.size : fs.statSync(localPath).size,
        ...(sealedSource ? { sealedSource } : {}) });
    }
    if (options.manifest) {
      const content = Buffer.from(`${JSON.stringify(options.manifest, null, 2)}\n`, "utf8");
      if (content.length > 2 * 1024 * 1024) throw new Error("运行清单超过 2MiB 上限。");
      relativePaths.push("runtime_manifest.json");
      uploadPlanFiles.push({ relativePath: "runtime_manifest.json", content, size: content.length });
    }
    const frozenScope = transferContext.getStore()?.uploadFilesScope;
    if ((protectedTarget && !frozenScope) || (frozenScope && JSON.stringify(frozenScope) !== JSON.stringify(uploadFilesScopeForPaths(sftp, relativePaths, protectedTarget))))
      throw new Error("上传目标或文件范围已变化，未启动传输。");
    setUploadOperationStage(options.transferId, "transferring");
    const stats = await runUploadWithProgress({ ...options, localPath: localBase, sftp }, `上传指定文件 -> ${sftp.remotePath}`, (token, progress) => runLocalTarUpload({
        localPath: localBase,
        sftp,
        uploadPlan: { files: uploadPlanFiles, fileCount: uploadPlanFiles.length, byteCount: uploadPlanFiles.reduce((total, file) => total + file.size, 0), excludedRuleHits: 0, excludedNestedGitRepos: 0, nestedGitRoots: [] },
        operation: "上传指定文件",
        timeoutMs: transferTimeoutMs(sftp, options),
        token,
        transferId: options.transferId,
        progress,
        ...(protectedTarget ? { createOnlyUpload: { receiverCode, target: protectedTarget } } : {}),
      }));
    setUploadOperationStage(options.transferId, "transfer-complete");
    return {
      ok: true,
      targetId: options.targetId || options.id || sftp.name || sftp.host,
      remotePath: sftp.remotePath,
      files: relativePaths,
      stats: stats,
      ...(protectedTarget ? { createOnly: true, createOnlyReceipt: stats.createOnlyReceipt } : {}),
      uploadedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (options.apiMode) throw error;
    const message = `上传指定文件失败：${formatError(error)}`;
    vscode.window.showErrorMessage(message);
    return { ok: false, error: message };
  } finally {
    if (sealedSource) await sealedSource.handle.close();
  }
}

function resolveUploadSftp(localPath, options) {
  if (options?.projectBinding !== undefined) return resolveProjectBoundUpload(localPath, options);
  const incomingServer = options && typeof options.server === "object" ? options.server : {};
  const sharedServer = sharedServerForOptions(options, incomingServer);
  const existing = readSftpConfig(localPath) || {};
  const server = { ...sharedServer, ...incomingServer };
  let host = firstNonEmpty(
    incomingServer.transferHost,
    incomingServer.resolvedHost,
    incomingServer.sftpHost,
    incomingServer.sshHost,
    incomingServer.host,
    incomingServer.sshConfigHost,
    incomingServer.sshConfigAlias,
    options.sftpHost,
    options.sshHost,
    options.host,
    options.sshConfigHost,
    options.sshConfigAlias,
    sharedServer.transferHost,
    sharedServer.resolvedHost,
    sharedServer.sftpHost,
    sharedServer.sshHost,
    sharedServer.host,
    existing.host
  );
  const explicitUsers = [incomingServer.user, incomingServer.username, options.user, options.username].filter(value => value !== undefined && value !== null);
  const inlineUser = host.includes("@") ? host.slice(0, host.lastIndexOf("@")) : "";
  if (inlineUser) host = host.slice(inlineUser.length + 1);
  const user = String(explicitUsers.length || incomingServer.source === "simple-experiment" || inlineUser
    ? firstNonEmpty(...explicitUsers, inlineUser) : firstNonEmpty(sharedServer.user, sharedServer.username, existing.username)).trim();
  const accounts = [...explicitUsers, inlineUser].map(value => String(value).trim()).filter(Boolean);
  if (accounts.some(value => value !== user)) throw new Error("上传目标的 SSH 账号不一致。");
  const remotePath = requestedRemotePath(options) || String(sharedServer.remotePath || sharedServer.remoteBase || existing.remotePath || "").replace(/\/+$/, "");
  const ports = [incomingServer.sshPort, incomingServer.port, options.sshPort, options.port]
    .filter(value => value != null && value !== "").map(Number);
  const port = normalizeSshPort(ports[0] ?? (sharedServer.sshPort || sharedServer.port || existing.port), 22);
  if (ports.some(value => value !== port)) throw new Error("上传目标的 SSH 端口无效或不一致。");
  const ignore = mergeIgnorePatterns(DEFAULT_IGNORES, FIXED_IGNORES);
  const sharedHost = firstNonEmpty(sharedServer.transferHost, sharedServer.resolvedHost, sharedServer.sftpHost, sharedServer.sshHost, sharedServer.host);
  const sharedRoot = String(sharedServer.remotePath || sharedServer.remoteBase || "").replace(/\/+$/, "");
  const taskObservationRoot = (sharedServer.source === "simple-experiment" && String(sharedHost).toLowerCase() === String(host).toLowerCase()
    && normalizeSshPort(sharedServer.sshPort || sharedServer.port, 22) === port
    && String(sharedServer.user || sharedServer.username || "").trim() === user
    && sharedRoot.startsWith("/") ? path.posix.normalize(sharedRoot) : "")
    || registeredTaskRoot({ host, username: user, port, remotePath });
  const resolved = {
    ...existing,
    name: String(options.targetId || server.id || server.label || existing.name || host || "simple-sftp-target"),
    host,
    protocol: "sftp",
    port,
    username: user,
    remotePath,
    privateKeyPath: String(incomingServer.privateKeyPath ?? options.privateKeyPath ?? sharedServer.privateKeyPath
      ?? (options.server || options.targetId || options.id ? "" : existing.privateKeyPath) ?? "").trim(),
    taskObservationRoot,
    taskObservationSocket: incomingServer.taskObservationSocket,
    uploadOnSave: false,
    downloadOnOpen: false,
    useTempFile: false,
    openSsh: true,
    connectTimeoutSeconds: resolvedConnectTimeoutSeconds(server.connectTimeoutSeconds),
    ignore,
  };
  return { ...resolved, taskObservationRoots: registeredTaskRoots(resolved, ["."]) };
}

function resolveProjectBoundUpload(localPath, options) {
  const binding = options.projectBinding, server = options.server;
  const localIdentity = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (!binding || typeof binding !== "object" || !server || typeof server !== "object"
      || typeof binding.localRoot !== "string" || !path.isAbsolute(binding.localRoot)
      || typeof localPath !== "string" || !path.isAbsolute(localPath)
      || localIdentity(binding.localRoot) !== localIdentity(localPath))
    throw new Error("PROJECT_BINDING_INVALID：本机项目身份不匹配。");
  const host = firstNonEmpty(server.transferHost, server.resolvedHost, server.sftpHost, server.sshHost,
    server.host, server.sshConfigHost, server.sshConfigAlias);
  const remotePath = requestedRemotePath(options);
  const port = Number(server.sshPort ?? server.port);
  const username = String(server.user || server.username || "").trim();
  const transportHosts = [server.transferHost, server.resolvedHost, server.sftpHost, server.sshHost, server.host,
    options.transferHost, options.resolvedHost, options.sftpHost, options.sshHost, options.host]
    .map(value => String(value || "").trim()).filter(Boolean);
  if (transportHosts.some(value => value.toLowerCase() !== host.toLowerCase())
      || (server.user && server.username && String(server.user).trim() !== String(server.username).trim())
      || (server.sshPort != null && server.port != null && Number(server.sshPort) !== Number(server.port))
      || (options.port != null && Number(options.port) !== port)
      || (options.sshPort != null && Number(options.sshPort) !== port)
      || (options.username && String(options.username).trim() !== username)
      || (options.user && String(options.user).trim() !== username))
    throw new Error("PROJECT_BINDING_INVALID：显式服务器身份不一致。");
  if (!host || host.startsWith("-") || /[\s\x00-\x1f@\\/]/.test(host)
      || username.startsWith("-") || /[\s\x00-\x1f@\\/]/.test(username)
      || !Number.isInteger(port) || port < 1 || port > 65535 || !remotePath || remotePath === "/"
      || !path.posix.isAbsolute(remotePath) || path.posix.normalize(remotePath) !== remotePath
      || /[\x00-\x1f*?\\]/.test(remotePath) || binding.remoteRoot !== remotePath)
    throw new Error("PROJECT_BINDING_INVALID：服务器、端口或远端项目目录未明确绑定。");
  if (!server.sshBinding) throw new Error("PROJECT_SSH_BINDING_INVALID：缺少经确认的 SSH 有效目标。");
  const target = { name: String(options.targetId || server.id || host), host, port,
    username, remotePath,
    ...(server.privateKeyPath ? { privateKeyPath: String(server.privateKeyPath) } : {}),
    ...(server.sshBinding ? { sshBinding: boundSshIdentity(server.sshBinding, host, username, port) } : {}),
    taskObservationRoot: remotePath, taskObservationSocket: server.taskObservationSocket,
    protocol: "sftp", openSsh: true, projectBoundTarget: true,
    connectTimeoutSeconds: resolvedConnectTimeoutSeconds(server.connectTimeoutSeconds),
    uploadOnSave: false, downloadOnOpen: false, useTempFile: false,
    ignore: mergeIgnorePatterns(DEFAULT_IGNORES, FIXED_IGNORES) };
  return { ...target, taskObservationRoots: [...new Set([remotePath, ...registeredTaskRoots(target, ["."])])] };
}

function requestedRemotePath(options = {}) {
  const server = options.server && typeof options.server === "object" ? options.server : {};
  const top = String(options.remotePath || options.remoteBase || "").trim().replace(/\/+$/, "");
  const nested = String(server.remotePath || server.remoteBase || "").trim().replace(/\/+$/, "");
  if (top && nested && top !== nested) {
    throw new Error(`远端目标冲突：请求 ${top}，服务器对象 ${nested}。已阻止传输。`);
  }
  return top || nested;
}

function assertTransferTargetUnchanged(expected, actual) {
  const fields = ["host", "port", "username", "remotePath", "taskObservationRoot", "taskObservationSocket", "projectBoundTarget"];
  if (fields.some((field) => String(expected?.[field] || "") !== String(actual?.[field] || ""))) {
    throw new Error("上传目标在确认后发生变化，已阻止传输。");
  }
  if (JSON.stringify(expected?.sshBinding) !== JSON.stringify(actual?.sshBinding)) throw new Error("上传 SSH 目标在确认后发生变化，已阻止传输。");
  actual.taskObservationRoots = [...new Set([...(expected?.taskObservationRoots || []), ...(actual.taskObservationRoots || [])])];
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) return text;
  }
  return "";
}

function sharedServerForOptions(options, server) {
  const candidates = sharedServerCandidateKeys(options, server);
  if (!candidates.length) return {};
  const data = readSharedServers();
  const explicitIds = [options?.targetId, options?.id, server?.targetId, server?.id,
    typeof options?.server === "string" ? options.server : ""].map((value) => String(value || "").trim()).filter(Boolean);
  const idCandidates = explicitIds.flatMap((id) => [id, id.replace(/-(agent-runtime|runtime|code-sync|workspace|files)$/i, "")]);
  const exact = data.servers.find((item) => explicitIds.some((id) => item.id === id));
  const compatibleId = data.servers.find((item) => idCandidates.some((id) => String(item.id || "").toLowerCase() === id.toLowerCase()));
  const hasExplicitId = Boolean(options?.targetId || options?.id || server?.targetId || server?.id);
  const found = exact || compatibleId || (!hasExplicitId && data.servers.find((item) => {
    const keys = sharedServerCandidateKeys(item, item);
    return keys.some((key) => candidates.some((candidate) => candidate.toLowerCase() === key.toLowerCase()));
  }));
  if (!found && typeof options?.server === "string" && options.server.trim()) {
    throw new Error(`未找到指定的 SFTP 服务器：${options.server.trim()}`);
  }
  return found || {};
}

function sharedServerCandidateKeys(options, server) {
  const raw = [
    options && options.targetId,
    options && options.id,
    options && typeof options.server === "string" ? options.server : "",
    server && server.targetId,
    server && server.id,
    server && server.label,
  ].map((value) => String(value || "").trim()).filter(Boolean);
  const out = [];
  for (const key of raw) {
    out.push(key);
    out.push(key.replace(/-(agent-runtime|runtime|code-sync|workspace|files)$/i, ""));
  }
  return [...new Set(out.filter(Boolean))];
}

function createCodeSyncState(sftp, options) {
  return {
    version: 1,
    targetId: options.targetId || options.id || sftp.name || sftp.host,
    targetRole: options.targetRole || "",
    remotePath: sftp.remotePath,
    fingerprint: options.fingerprint || "",
    manifest: options.manifest || null,
    source: "local",
    transport: "simple-sftp",
    updatedAt: new Date().toISOString(),
  };
}

function writeLocalCodeSyncState(localPath, state) {
  const dir = path.join(localPath, "simple_cluster");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "code_sync_state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function atomicWriteJsonIfMissing(targetPath, value) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) return false;
  // One deterministic staging path: a crash can leave at most this single .writing sibling,
  // which the next write overwrites in place — random temp names must never accumulate.
  const temp = `${targetPath}.writing`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, targetPath);
  return true;
}

function migrateLegacyCodeSyncState(localPath) {
  const newPath = path.join(localPath, "simple_cluster", "code_sync_state.json");
  const legacyPath = path.join(localPath, "zlk_cluster", "code_sync_state.json");
  if (fs.existsSync(newPath) || !fs.existsSync(legacyPath)) return false;
  try {
    const legacy = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) {
      return false;
    }
    return atomicWriteJsonIfMissing(newPath, {
      ...legacy,
      migration: {
        source: "zlk_cluster/code_sync_state.json",
        migratedAt: new Date().toISOString(),
        mode: "copy_read_only_source",
      },
    });
  } catch {
    return false;
  }
}

async function pruneRemoteMissingManagedFiles(sftp, missing) {
  if (!missing.length) return { deleted: 0 };
  let deleted = 0;
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const script = [
      "import json, os",
      `root=${JSON.stringify(String(sftp.remotePath).replace(/\/+$/, ""))}`,
      `paths=json.loads(${JSON.stringify(JSON.stringify(chunk))})`,
      "deleted=0",
      "for rel in paths:",
      "    rel=rel.replace('\\\\','/').lstrip('/')",
      "    if not rel or rel.startswith('../') or '/../' in rel or rel.startswith('simple_cluster/') or rel.startswith('zlk_cluster/'):",
      "        continue",
      "    target=os.path.abspath(os.path.join(root, rel))",
      "    base=os.path.abspath(root)",
      "    if not (target == base or target.startswith(base + os.sep)):",
      "        continue",
      "    parent=os.path.realpath(os.path.dirname(target))",
      "    if os.path.commonpath((os.path.realpath(base),parent))!=os.path.realpath(base): continue",
      "    if os.path.isfile(target) and not os.path.islink(target):",
      "        try: os.chdir(parent)",
      "        except OSError as error: raise RuntimeError('PARENT_CD_FAILED: '+str(error))",
      "        if os.path.realpath(os.getcwd())!=parent: raise RuntimeError('PARENT_CD_FAILED')",
      "        os.remove('./'+os.path.basename(target)); deleted += 1",
      "print(deleted)",
    ].join("\n");
    const stdout = await runSsh(sftp, `python3 - <<'PY'\n${script}\nPY`, 60000);
    deleted += Number(String(stdout).trim() || 0) || 0;
  }
  return { deleted };
}

function getManagedManifest(manifest) {
  return manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest : null;
}

function getManifestUploadRelativePaths({ localPath, manifest }) {
  const managedManifest = getManagedManifest(manifest);
  if (!managedManifest) return [];
  const paths = [];
  let legacyManagedPathWarned = false;
  for (const key of Object.keys(managedManifest).sort((a, b) => a.localeCompare(b))) {
    const relativePath = sanitizeRelativeUploadPath(key);
    if (relativePath.replace(/\\/g, "/").toLowerCase().startsWith("zlk_cluster/")) {
      if (!legacyManagedPathWarned) {
        void vscode.window.showWarningMessage(`检测到旧版托管路径 ${relativePath}；新版本不会上传它。请人工核对后删除本地/远端旧版 zlk_cluster 目录。`);
        legacyManagedPathWarned = true;
      }
      continue;
    }
    if (!isSafeRemoteManagedPath(relativePath)) {
      throw new Error(`不安全的受管理代码路径：${relativePath}`);
    }
    const fullPath = path.join(localPath, relativePath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      throw new Error(`manifest 文件缺失：${relativePath}`);
    }
    paths.push(relativePath);
  }
  return paths;
}

function getMissingManagedFiles(previous, manifest, ignorePatterns) {
  const managedManifest = getManagedManifest(manifest);
  const previousFiles = previous && typeof previous.files === "object" && previous.files && !Array.isArray(previous.files)
    ? Object.keys(previous.files)
    : [];
  if (!managedManifest || !previousFiles.length) return [];
  const nextFiles = new Set(Object.keys(managedManifest));
  return previousFiles
    .filter((relativePath) => !nextFiles.has(relativePath))
    .filter(isSafeRemoteManagedPath)
    .filter((relativePath) => !isIgnoredLocalPath(relativePath, ignorePatterns))
    .sort((a, b) => a.localeCompare(b));
}

function managedCodePathInScope(file, scopePaths, excludedPaths) {
  if (scopePaths !== undefined && (!Array.isArray(scopePaths) || scopePaths.some(item => !isSafeRemoteManagedPath(item))))
    throw new Error("代码同步范围无效。");
  if (excludedPaths !== undefined && (!Array.isArray(excludedPaths) || excludedPaths.some(item => !isSafeRemoteManagedPath(item))))
    throw new Error("代码同步排除范围无效。");
  const under = (value, scope) => value === scope || value.startsWith(scope + "/");
  return (scopePaths === undefined || scopePaths.some(scope => under(file, scope)))
    && !(excludedPaths || []).some(scope => under(file, scope));
}

async function readRemoteCodeManifest(sftp, { nonInteractive = false } = {}) {
  const remoteRoot = `${String(sftp.remotePath).replace(/\/+$/, "")}`;
  const managedDirs = [
    { dir: "simple_cluster", legacy: false },
    { dir: "zlk_cluster", legacy: true },
  ];
  for (const managedDir of managedDirs) {
    const manifestPath = `${remoteRoot}/${managedDir.dir}/code_sync_manifest.json`;
    const quoted = shellQuote(manifestPath);
    const stdout = await runSsh(sftp, `if [ -L ${quoted} ]; then exit 74; elif [ -e ${quoted} ]; then [ -f ${quoted} ] || exit 74; printf 'PRESENT\n'; cat -- ${quoted}; else printf 'ABSENT\n'; fi`, 20000, { foregroundRead: true, nonInteractive });
    const text = String(stdout || "");
    if (text === "ABSENT\n") continue;
    if (text.startsWith("PRESENT\n")) {
      return {
        manifest: JSON.parse(text.slice("PRESENT\n".length)),
        legacyManagedDir: managedDir.legacy ? managedDir.dir : "",
      };
    }
    throw new Error("远端代码清单查询响应无效");
  }
  return null;
}

async function inspectRemoteManagedFiles(sftp, manifest, timeoutMs) {
  const files = getManagedManifest(manifest);
  if (!files) throw new Error("代码 manifest 格式无效。");
  for (const [relativePath, item] of Object.entries(files)) {
    if (!isSafeRemoteManagedPath(relativePath) || !/^[a-f0-9]{64}$/i.test(String(item?.sha256 || "")))
      throw new Error(`代码 manifest 路径或 SHA256 无效：${relativePath}`);
  }
  const script = [
    "import hashlib,json,os,sys,time",
    "root=os.path.realpath(sys.argv[1]); files=json.load(sys.stdin); bad=[]; processed=0; progress_at=0",
    "for rel,item in files.items():",
    " parts=rel.split('/')",
    " if not rel or any(p in ('','.','..') for p in parts): raise ValueError('unsafe path')",
    " target=os.path.join(root,*parts)",
    " if any(os.path.islink(os.path.join(root,*parts[:i])) for i in range(1,len(parts)+1)): raise ValueError('symlink path: '+rel)",
    " if os.path.commonpath((root,os.path.realpath(target)))!=root: raise ValueError('path outside project')",
    " if not os.path.isfile(target): bad.append(rel); continue",
    " h=hashlib.sha256()",
    " with open(target,'rb') as stream:",
    "  for chunk in iter(lambda:stream.read(1048576),b''):",
    "   h.update(chunk); processed+=len(chunk)",
    "   now=time.monotonic()",
    "   if now-progress_at>=0.25:",
    "    print('SIMPLE_PROGRESS '+json.dumps({'phase':'verifying','processedBytes':processed}),file=sys.stderr,flush=True); progress_at=now",
    " if h.hexdigest()!=str(item.get('sha256','')).lower(): bad.append(rel)",
    "print('SIMPLE_PROGRESS '+json.dumps({'phase':'verifying','processedBytes':processed}),file=sys.stderr,flush=True)",
    "print(json.dumps({'mismatches':bad}))",
  ].join("\n");
  const command = `python3 -c ${shellQuote(script)} ${shellQuote(String(sftp.remotePath).replace(/\/+$/, ""))}`;
  if (sftp.sshBinding) await assertBoundSshIdentity(sftp.sshBinding);
  currentApiRequestContext()?.signal?.throwIfAborted();
  currentApiRequestContext()?.assertCurrent?.();
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", getSshArgs(sftp, command), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = null;
    const monitor = watchTransferProcess(child, finish);
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk.toString("utf8")).slice(-20 * 1024 * 1024); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-16384); });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code !== 0) return finish(new Error(`远端代码 SHA256 校验失败：${stderr.trim() || `SSH 退出码 ${code}`}`));
      try {
        const result = JSON.parse(stdout);
        if (!Array.isArray(result.mismatches) || result.mismatches.some((name) => !Object.hasOwn(files, name))) throw new Error("校验结果无效");
        finish(null, result);
      } catch (error) { finish(new Error(`远端代码 SHA256 校验响应无效：${formatError(error)}`)); }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(files));
  });
}

async function writeRemoteCodeSyncState(sftp, state, manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return;
  const files = [
    ["simple_cluster/code_sync_state.json", state],
    ["simple_cluster/code_sync_manifest.json", { version: 1, files: manifest, updatedAt: new Date().toISOString() }],
  ].map(([relativePath, value]) => {
    const content = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    if (content.length > 2 * 1024 * 1024) throw new Error("代码同步清单超过 2MiB 上限。");
    return { relativePath, content, size: content.length };
  });
  await runLocalTarUpload({
      localPath: sftp.remotePath,
      sftp,
      uploadPlan: {
        files,
        fileCount: 2,
        byteCount: files.reduce((sum, file) => sum + file.size, 0),
        excludedRuleHits: 0,
        excludedNestedGitRepos: 0,
        nestedGitRoots: [],
      },
      operation: "上传代码同步 manifest",
  });
}

function isSafeRemoteManagedPath(relativePath) {
  if (typeof relativePath !== "string" || Buffer.from(relativePath, "utf8").toString("utf8") !== relativePath) return false;
  let normalized;
  try { normalized = sanitizeRelativeUploadPath(relativePath); }
  catch { return false; }
  const segments = normalized.toLowerCase().split("/");
  const top = segments[0];
  // The manifest producer owns file-type and size policy. Reapplying a
  // directory/name allowlist here rejects files the user explicitly selected.
  // Keep only transport-level confinement and plugin-state protections.
  if ([".git", ".vscode", ".codex", "zlk_cluster"].includes(top)) return false;
  if (top === "simple_cluster") return true;
  return true;
}

function sanitizeRelativeUploadPath(value) {
  const normalized = toPosixPath(String(value || ""));
  // A filename such as tree_..json is valid; only a complete '..' segment traverses.
  // Keep the same canonical relative-path boundary as the tar writer.
  if (!normalized || path.posix.isAbsolute(normalized) || /[:\0\r\n]/.test(normalized)
      || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`非法远端相对路径：${value}`);
  }
  return normalized;
}

function targetScopeKey(options, sftp) {
  const server = options && typeof options.server === "object" ? options.server : {};
  return String(options.targetId || options.id || server.id || server.label || sftp.name || `${sftp.host}:${sftp.remotePath}`).trim();
}

function targetDownloadScopeStatePath(localPath) {
  return path.join(localPath, "simple_cluster", TARGET_DOWNLOAD_SCOPE_STATE);
}

function normalizeDownloadExtensions(values) {
  const extensions = [...new Set((Array.isArray(values) ? values : DEFAULT_DOWNLOAD_EXTENSIONS)
    .map((value) => String(value || "").trim().toLowerCase())
    .filter(Boolean)
    .map((value) => value === "*" ? value : value.startsWith(".") ? value : `.${value}`))];
  if (!extensions.length) throw new Error("至少保留一种下载文件类型，或填写 *。");
  if (extensions.some((value) => value !== "*" && !/^\.[a-z0-9][a-z0-9._+-]*$/.test(value))) {
    throw new Error("文件类型格式无效；请使用 .py、.yaml 这类扩展名，或填写 *。");
  }
  return extensions.sort((a, b) => a.localeCompare(b));
}

function normalizeDownloadMaxFileSizeMB(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0.1 || size > 1048576) {
    throw new Error("单文件大小上限必须在 0.1–1048576 MB 之间。");
  }
  return Math.round(size * 100) / 100;
}

function normalizeDownloadScopePath(value) {
  const normalized = String(value ?? "").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".") return ".";
  if (path.posix.isAbsolute(normalized) || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`下载范围必须是远端项目内相对路径：${value}`);
  }
  if (downloadScopeBlockedPath(normalized)) {
    throw new Error(`下载范围包含插件或版本控制状态目录：${value}`);
  }
  for (const part of normalized.split("/")) {
    if (/[<>:"\\|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)) {
      throw new Error(`远端名称无法在 Windows 本机保存：${value}`);
    }
  }
  return normalized;
}

function downloadScopeBlockedPath(relative) {
  const parts = String(relative || "").toLowerCase().split("/");
  if (parts.some((part) => [".git", ".vscode", ".codex", "zlk_cluster"].includes(part))) return true;
  if (parts[0] !== "simple_cluster") return false;
  if (parts.length === 1) return false;
  if (parts[1] === "results" || parts[1] === "debug_runs") return false;
  if (parts[1] === "tmp" && parts.length === 2) return false;
  if (parts[1] === "tmp" && parts[2] === "cluster_scheduler")
    return parts.length > 3 && parts[3] !== "logs" && !parts.at(-1).endsWith(".log");
  if (parts[1] === "tmp" && parts[2] === "tmux_logs") return false;
  return true;
}

function normalizeDownloadScope(value = {}) {
  return {
    paths: [...new Set((Array.isArray(value.paths) ? value.paths : []).map(normalizeDownloadScopePath))].sort((a, b) => a.localeCompare(b)),
    extensions: normalizeDownloadExtensions(value.extensions),
    maxFileSizeMB: value.noSizeLimit === true ? null : normalizeDownloadMaxFileSizeMB(value.maxFileSizeMB ?? DEFAULT_DOWNLOAD_MAX_FILE_SIZE_MB),
    ...(value.noSizeLimit === true ? { noSizeLimit: true } : {}),
  };
}

function explicitDownloadScope(options = {}) {
  if (!Array.isArray(options.paths) || !options.paths.length || options.paths.some((item) => item === "."))
    throw new Error("显式下载路径必须是一个或多个项目内文件或目录，禁止选择整个项目根目录。");
  return normalizeDownloadScope({ paths: options.paths.map((value) => String(value).replace(/\\/g, "/")), extensions: ["*"], noSizeLimit: true });
}

const MAPPED_DOWNLOAD_DEFAULT_MAX_FILE_BYTES = 128 * 1024 * 1024;
const MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES = 128 * 1024 * 1024;
const MAPPED_DOWNLOAD_MAX_ENTRIES = 256;
const METRIC_DOWNLOAD_EXTENSIONS = new Set([".csv", ".json", ".md", ".txt", ".log"]);
const WEIGHT_DOWNLOAD_EXTENSIONS = new Set([".pt", ".pth", ".ckpt", ".safetensors", ".bin", ".onnx", ".pkl", ".pickle"]);

function normalizeMappedRelativePath(value, label) {
  const raw = toPosixPath(String(value || "").trim());
  if (!raw || raw === "." || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || path.win32.isAbsolute(String(value || "").trim())) {
    throw new Error(`${label}必须是项目内相对文件路径：${value}`);
  }
  const normalized = raw.replace(/^\.\//, "").replace(/\/+$/g, "");
  if (normalized.length > 4096 || normalized.includes(":")) throw new Error(`${label}包含不安全路径段：${value}`);
  if (!normalized || normalized === "." || path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`${label}必须是项目内相对文件路径：${value}`);
  }
  if (normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label}包含越界或空路径段：${value}`);
  }
  if (/[\0\r\n]/.test(normalized)) throw new Error(`${label}包含非法字符：${value}`);
  return normalized;
}

function mappedDownloadMaxFileBytes(value) {
  if (value == null || value === "") return MAPPED_DOWNLOAD_DEFAULT_MAX_FILE_BYTES;
  const size = Number(value);
  if (!Number.isFinite(size) || size < 1 || size > 1024 * 1024 * 1024) {
    throw new Error("映射下载单文件上限必须在 1 字节到 1 GiB 之间。");
  }
  return Math.floor(size);
}

function mappedDownloadMaxBatchBytes(value) {
  if (value == null || value === "") return MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES;
  const size = Number(value);
  if (!Number.isFinite(size) || size < 1 || size > MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES) {
    throw new Error(`映射下载单批未压缩上限必须在 1 字节到 ${MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES} 字节之间。`);
  }
  return Math.floor(size);
}

function rejectMappedDownloadKind(remotePath, options) {
  const lower = remotePath.toLowerCase();
  const extension = path.posix.extname(lower);
  const base = path.posix.basename(lower);
  if (options.kind === "files" && !projectTreePathAllowed(remotePath, true))
    throw new Error(`普通文件读取路径属于插件或机器状态：${remotePath}`);
  const metricsOnly = options.metricsOnly === true || options.kind === "metrics";
  if (metricsOnly) {
    if (WEIGHT_DOWNLOAD_EXTENSIONS.has(extension) || /(^|\/)(weights?|checkpoints?)(\/|$)/.test(lower)) {
      throw new Error(`映射下载拒绝权重或检查点文件：${remotePath}`);
    }
    const wrapper = options.wrapperResults === true && options.memoryOnly === true;
    if (wrapper && (!extension || /\.(pt|pth|ckpt|safetensors|onnx|bin|py|pyc|js|ts|sh|exe|dll|lock|pid)$/i.test(extension)
      || /(^|\/)(code_backup|\.runtime|__pycache__|clean_dir)(\/|$)/i.test(lower)))
      throw new Error(`wrapper 内存下载拒绝代码、状态或权重：${remotePath}`);
    if (!wrapper && !METRIC_DOWNLOAD_EXTENSIONS.has(extension)) {
      throw new Error(`指标批量下载只接受 csv/json/md/txt/log：${remotePath}`);
    }
    if (base.endsWith(".csv.lock") || base === ".tb_mean.lock") {
      throw new Error(`映射下载拒绝锁文件：${remotePath}`);
    }
  }
  if (downloadScopeBlockedPath(remotePath)) {
    throw new Error(`映射下载路径包含插件或版本控制状态目录：${remotePath}`);
  }
}

function normalizeMappedDownloadEntries(options = {}) {
  const raw = Array.isArray(options.entries) ? options.entries : null;
  if (!raw || !raw.length) throw new Error("映射下载必须提供 entries，且不能扫描整个项目。");
  if (raw.length > MAPPED_DOWNLOAD_MAX_ENTRIES) {
    throw new Error(`映射下载一次最多 ${MAPPED_DOWNLOAD_MAX_ENTRIES} 个文件，当前 ${raw.length} 个。`);
  }
  const memoryOnly = options.memoryOnly === true;
  if (memoryOnly && options.metricsOnly !== true && options.kind !== "files") throw new Error("内存下载须明确选择指标或普通文件。");
  const exactBoundFile = !memoryOnly && options.kind === "files" && options.confirm === true && options.pathConfirmed === true
    && options.projectBinding && options.server?.projectBoundTarget === true && options.server?.sshBinding && raw.length === 1
    && Number.isSafeInteger(raw[0]?.bytes) && raw[0].bytes >= 0 && /^[a-f0-9]{64}$/i.test(String(raw[0]?.sha256 || ""));
  const maxFileBytes = exactBoundFile ? Math.max(1, raw[0].bytes) : Math.min(mappedDownloadMaxFileBytes(options.maxFileBytes), memoryOnly ? 4 * 1024 * 1024 : Infinity);
  const maxBatchBytes = exactBoundFile ? Math.max(1, raw[0].bytes) : Math.min(mappedDownloadMaxBatchBytes(options.maxBatchBytes), memoryOnly ? 4 * 1024 * 1024 : Infinity);
  const overwrite = options.overwrite === true;
  const seenRemote = new Map();
  const seenLocal = new Map();
  const entries = raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`映射下载第 ${index + 1} 项必须是对象。`);
    }
    const remotePath = normalizeMappedRelativePath(item.remotePath, "远端路径");
    const localRelativePath = normalizeMappedRelativePath(item.localRelativePath, "本机相对路径");
    rejectMappedDownloadKind(remotePath, options);
    const remoteKey = remotePath;
    const localKey = memoryOnly || process.platform !== "win32" ? localRelativePath : localRelativePath.toLowerCase();
    if (seenRemote.has(remoteKey)) throw new Error(`映射下载远端路径重复：${remotePath}`);
    if (!memoryOnly && seenLocal.has(localKey)) throw new Error(`映射下载本机路径重复：${localRelativePath}`);
    seenRemote.set(remoteKey, remotePath);
    if (!memoryOnly) seenLocal.set(localKey, localRelativePath);
    const declared = item.bytes == null || item.bytes === "" ? null : Number(item.bytes);
    if (declared != null && (!Number.isFinite(declared) || declared < 0 || declared > maxFileBytes)) {
      throw new Error(`映射下载条目超过单文件上限 ${maxFileBytes} 字节：${remotePath}`);
    }
    if (declared != null && declared > maxBatchBytes) {
      throw new Error(`映射下载条目超过单批上限 ${maxBatchBytes} 字节：${remotePath}`);
    }
    const sha256 = String(item.sha256 || "").trim().toLowerCase();
    if (sha256 && !/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`映射下载条目 SHA256 无效：${remotePath}`);
    if (memoryOnly && (!sha256 || declared == null || !Number.isSafeInteger(declared))) throw new Error(`内存文件读取必须提供大小和 SHA256：${remotePath}`);
    return { remotePath, localRelativePath, bytes: declared == null ? null : Math.floor(declared), sha256, index };
  });
  const byteCount = entries.reduce((total, entry) => total + (entry.bytes || 0), 0);
  if (byteCount > maxBatchBytes) throw new Error(`映射下载批次超过未压缩上限 ${maxBatchBytes} 字节。`);
  return {
    entries,
    maxFileBytes,
    maxBatchBytes,
    overwrite,
    memoryOnly,
    requestedCompression: requestedTransferCompression(options),
    compression: transferCompression({ compression: options.compression === undefined ? "auto" : options.compression }),
    byteCount,
  };
}

function assertMappedLocalDestinations(localPath, plan) {
  const root = path.resolve(localPath);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`本机项目目录不存在：${root}`);
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`本机项目目录必须是真实目录：${root}`);
  let rootReal;
  try { rootReal = fs.realpathSync(root); }
  catch { throw new Error(`无法解析本机项目目录：${root}`); }
  for (const entry of plan.entries) {
    const full = path.resolve(root, ...entry.localRelativePath.split("/"));
    const within = path.relative(root, full);
    if (!within || within === ".." || within.startsWith(`..${path.sep}`) || path.isAbsolute(within)) {
      throw new Error(`本机映射路径超出项目根目录：${entry.localRelativePath}`);
    }
    let cursor = root;
    const parts = entry.localRelativePath.split("/");
    for (const [index, part] of parts.entries()) {
      cursor = path.join(cursor, part);
      let stat;
      try { stat = fs.lstatSync(cursor); }
      catch (error) {
        if (error.code === "ENOENT") break;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error(`本机映射路径包含符号链接：${cursor}`);
      const last = index === parts.length - 1;
      if (!last && !stat.isDirectory()) throw new Error(`本机映射路径的父级不是目录：${cursor}`);
      if (last && stat.isDirectory()) throw new Error(`本机映射目标是目录，不能当作文件：${cursor}`);
      if (last && !stat.isFile()) throw new Error(`本机映射目标不是普通文件：${cursor}`);
      if (last && stat.isFile()) {
        let real;
        try { real = fs.realpathSync(cursor); }
        catch { throw new Error(`无法解析已有本机文件：${cursor}`); }
        const realWithin = path.relative(rootReal, real);
        if (realWithin === ".." || realWithin.startsWith(`..${path.sep}`) || path.isAbsolute(realWithin)) {
          throw new Error(`已有本机文件解析后超出项目根目录：${entry.localRelativePath}`);
        }
        if (!plan.overwrite) throw new Error(`本机文件已存在，未确认覆盖：${entry.localRelativePath}`);
      }
    }
    entry.localFullPath = full;
  }
}

function assertSafeScopedLocalPaths(localPath, paths) {
  const root = path.resolve(localPath);
  try { if (fs.lstatSync(root).isSymbolicLink()) throw new Error(`本机项目目录是符号链接：${root}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  for (const relative of paths) {
    const full = path.resolve(root, ...relative.split("/"));
    const within = path.relative(root, full);
    if (!within || within === ".." || within.startsWith(`..${path.sep}`) || path.isAbsolute(within))
      throw new Error(`本机下载路径超出项目根目录：${relative}`);
    let cursor = root;
    const parts = relative.split("/");
    for (const [index, part] of parts.entries()) {
      cursor = path.join(cursor, part);
      let stat;
      try { stat = fs.lstatSync(cursor); }
      catch (error) { if (error.code === "ENOENT") break; throw error; }
      if (stat.isSymbolicLink() || index < parts.length - 1 && !stat.isDirectory())
        throw new Error(`本机下载路径包含符号链接或非目录：${cursor}`);
    }
  }
}

function loadTargetDownloadScopes(localPath) {
  const file = targetDownloadScopeStatePath(localPath);
  let contents;
  try { contents = fs.readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  const state = JSON.parse(contents);
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("下载范围文件格式无效。");
  for (const item of Object.values(state)) {
    if (!item || typeof item !== "object" || Array.isArray(item) || !Array.isArray(item.paths)
        || item.paths.some(value => typeof value !== "string" || !value.trim())
        || item.extensions !== undefined && (!Array.isArray(item.extensions) || item.extensions.some(value => typeof value !== "string"))
        || item.noSizeLimit !== undefined && typeof item.noSizeLimit !== "boolean")
      throw new Error("下载范围条目格式无效。");
    item.paths = item.paths.map((value) => value.replace(/\\/g, "/"));
    normalizeDownloadScope(item);
  }
  return state;
}

function downloadScopeTargetIdentity(value) {
  const host = String(value?.host || "").trim().toLowerCase();
  const username = String(value?.username || "").trim();
  const port = Number(value?.port || 22);
  const rawPath = String(value?.remotePath || "").trim().replace(/\\/g, "/");
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535 || !rawPath.startsWith("/")) return "";
  const remote = path.posix.normalize(rawPath).replace(/\/+$/, "") || "/";
  return JSON.stringify([host, username, port, remote]);
}

function resolveDownloadScopeKey(state, options, sftp) {
  const key = targetScopeKey(options, sftp), identity = downloadScopeTargetIdentity(sftp);
  const exact = state[key], exactIdentity = exact && downloadScopeTargetIdentity(exact);
  if (exactIdentity && identity && exactIdentity !== identity)
    throw new Error("已保存下载范围的服务器或远端目录与当前目标不一致，请重新核对。 ");
  const matches = identity ? Object.keys(state).filter(name => downloadScopeTargetIdentity(state[name]) === identity) : [];
  if (exact && !exactIdentity && matches.length && !matches.includes(key)
      && JSON.stringify(normalizeDownloadScope(exact)) !== JSON.stringify(normalizeDownloadScope(state[matches[0]])))
    throw new Error("旧目标范围与同服务器范围不一致，请先核对保存的范围。 ");
  if (matches.length > 1) {
    const scopes = matches.map(name => JSON.stringify(normalizeDownloadScope(state[name])));
    if (new Set(scopes).size !== 1) throw new Error("同一目标存在多个不同下载范围，请先核对保存的范围。 ");
  }
  return exact ? key : matches[0] || key;
}

function readTargetDownloadScope(localPath, options, sftp, required = false, includeEmpty = false) {
  try {
    const state = loadTargetDownloadScopes(localPath);
    const item = state[resolveDownloadScopeKey(state, options || {}, sftp || {})];
    if (!item || (!item.paths.length && !includeEmpty)) {
      if (required) throw new Error("所选 Worker 没有有效的已保存下载范围。");
      return null;
    }
    if (required && !item.paths.length) throw new Error("所选 Worker 没有有效的已保存下载范围。");
    return normalizeDownloadScope(item);
  } catch (error) {
    if (required) throw new Error("无法读取所选 Worker 的已保存下载范围：" + String(error.message || error), { cause: error });
    throw error;
  }
}

function writeTargetDownloadScope(localPath, options, sftp, scope) {
  const file = targetDownloadScopeStatePath(localPath);
  const state = loadTargetDownloadScopes(localPath);
  const normalized = normalizeDownloadScope(scope);
  const key = resolveDownloadScopeKey(state, options || {}, sftp || {});
  const identity = downloadScopeTargetIdentity(sftp);
  const aliases = identity ? Object.keys(state).filter(name => downloadScopeTargetIdentity(state[name]) === identity) : [];
  if (!aliases.includes(key)) aliases.push(key);
  const updatedAt = new Date().toISOString();
  for (const alias of aliases) state[alias] = {
    ...state[alias],
    targetId: alias,
    host: sftp.host,
    username: sftp.username,
    port: sftp.port,
    remotePath: sftp.remotePath,
    ...normalized,
    updatedAt,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  return state[key];
}

function relativeRemoteScopePath(remoteRoot, selectedPath) {
  const base = path.posix.normalize(String(remoteRoot || "").replace(/\/+$/, ""));
  const selected = path.posix.normalize(String(selectedPath || "").replace(/\/+$/, ""));
  if (!base || !selected || (selected !== base && !selected.startsWith(`${base}/`))) {
    throw new Error(`所选远端路径超出项目根目录：${selectedPath}`);
  }
  return normalizeDownloadScopePath(selected === base ? "." : selected.slice(base.length + 1));
}

async function configureDownloadScope(options = {}) {
  const localPath = resolveLocalWorkspacePath(options.localPath, "设置下载文件范围");
  const scopeFile = targetDownloadScopeStatePath(localPath);
  return withHostOperationLease("configure-download-scope", "设置下载文件范围", localPath,
    () => configureDownloadScopeCore({ ...options, localPath }),
    [{ server: "local", project: localPath, target: scopeFile }]);
}

async function configureDownloadScopeCore(options = {}) {
  try {
    const localPath = resolveLocalWorkspacePath(options.localPath, "设置下载文件范围");
    const hasTargetOptions = Boolean(options && (options.server || options.remotePath || options.host));
    const sftp = hasTargetOptions ? resolveUploadSftp(localPath, options) : readSftpConfig(localPath);
    if (!sftp || !sftp.remotePath || !sftp.host) throw new Error("未提供可用的 SFTP 目标。");
    await confirmTransferPath({ localPath, sftp, operation: "设置下载文件范围", detail: "浏览远端项目目录并保存允许下载的范围", options });

    const current = readTargetDownloadScope(localPath, options, sftp, false, true) || normalizeDownloadScope({ paths: [] });
    if (options.apiMode) {
      if (options.expectedDownloadScope && JSON.stringify(options.expectedDownloadScope) !== JSON.stringify(current))
        throw new Error("已保存的下载范围发生变化，请重新审核。");
      const saved = writeTargetDownloadScope(localPath, options, sftp, {
        paths: Array.isArray(options.paths) ? options.paths.map((value) => String(value).replace(/\\/g, "/")) : current.paths,
        extensions: Array.isArray(options.extensions) ? options.extensions : current.extensions,
        maxFileSizeMB: options.maxFileSizeMB ?? current.maxFileSizeMB,
      });
      return { ok: true, targetId: saved.targetId, remotePath: sftp.remotePath, scope: saved };
    }

    let next = { ...current, paths: [...current.paths] };
    const browseStep = async (read) => {
      try { return await read(); }
      catch {
        void vscode.window.showWarningMessage("远端浏览失败，已保留本次选择。");
        return null;
      }
    };
    for (;;) {
      const action = await vscode.window.showQuickPick([
        { label: "$(folder-opened) 添加远端文件夹", description: "浏览远端项目", id: "folder" },
        { label: "$(file-add) 添加远端文件", description: "先进入所在目录，再多选文件", id: "file" },
        { label: "$(symbol-file) 设置允许的文件类型", description: next.extensions.join("、"), id: "extensions" },
        { label: "$(file-binary) 设置单文件大小上限", description: `${next.maxFileSizeMB} MB`, id: "max-size" },
        { label: "$(list-selection) 查看已选远端路径", description: `${next.paths.length} 条`, id: "preview" },
        { label: "$(trash) 移除已选远端路径", description: next.paths.join("、") || "暂无", id: "remove" },
        { label: "$(save) 保存全部更改", id: "save" },
        { label: "$(close) 取消全部更改", id: "cancel" },
      ], { title: "设置下载文件范围", placeHolder: "更改暂未保存；选择保存或取消", ignoreFocusOut: true });
      if (!action || action.id === "cancel") return { ok: false, cancelled: true };
      if (action.id === "save") {
        const added = next.paths.filter(value => !current.paths.includes(value));
        const removed = current.paths.filter(value => !next.paths.includes(value));
        const review = [`新增路径：${added.join("、") || "无"}`, `移除路径：${removed.join("、") || "无"}`,
          `文件类型：${current.extensions.join("、")} → ${next.extensions.join("、")}`,
          `单文件大小：${current.noSizeLimit ? "不限" : `${current.maxFileSizeMB} MB`} → ${next.noSizeLimit ? "不限" : `${next.maxFileSizeMB} MB`}`].join("\n");
        const decision = await vscode.window.showWarningMessage(`保存下载范围更改？\n\n${review}`, { modal: true }, "确认保存", "继续编辑");
        if (decision !== "确认保存") continue;
        if (current.paths.length && !next.paths.length) {
          const confirmed = await vscode.window.showWarningMessage(
            "移除最后一条路径后，远端到本地同步将使用整项目内置规则；已设置的筛选条件暂不生效。",
            { modal: true }, "移除并使用整项目规则"
          );
          if (confirmed !== "移除并使用整项目规则") continue;
        }
        const latest = readTargetDownloadScope(localPath, options, sftp, false, true) || normalizeDownloadScope({ paths: [] });
        if (JSON.stringify(latest) !== JSON.stringify(current)) throw new Error("已保存的下载范围发生变化，请重新审核。");
        const saved = writeTargetDownloadScope(localPath, options, sftp, next);
        void vscode.window.showInformationMessage(`下载范围已保存：${saved.paths.length} 条路径，${saved.extensions.join("、")}，单文件不超过 ${saved.maxFileSizeMB} MB。`);
        return { ok: true, targetId: saved.targetId, remotePath: sftp.remotePath, scope: saved };
      }
      if (action.id === "extensions") {
        const value = await vscode.window.showInputBox({
          title: "允许下载的文件类型",
          prompt: "用英文逗号分隔，例如 .py,.yaml,.json；填写 * 表示任意类型。",
          value: next.extensions.join(","),
          ignoreFocusOut: true,
          validateInput: (input) => { try { normalizeDownloadExtensions(input.split(",")); return undefined; } catch (error) { return formatError(error); } },
        });
        if (value === undefined) continue;
        next.extensions = normalizeDownloadExtensions(value.split(","));
      } else if (action.id === "max-size") {
        const value = await vscode.window.showInputBox({
          title: "下载单文件大小上限",
          prompt: "单位 MB，允许 0.1–1048576。",
          value: String(next.maxFileSizeMB),
          ignoreFocusOut: true,
          validateInput: (input) => { try { normalizeDownloadMaxFileSizeMB(Number(input)); return undefined; } catch (error) { return formatError(error); } },
        });
        if (value === undefined) continue;
        next.maxFileSizeMB = normalizeDownloadMaxFileSizeMB(Number(value));
        delete next.noSizeLimit;
      } else if (action.id === "preview") {
        if (!next.paths.length) {
          void vscode.window.showInformationMessage("尚未设置下载文件范围；远端到本地同步会沿用原有整项目规则。");
          continue;
        }
        await vscode.window.showQuickPick(next.paths.map((relative) => ({ label: relative, description: `${sftp.remotePath.replace(/\/+$/, "")}/${relative === "." ? "" : relative}` })), { title: "已选远端下载路径", placeHolder: "只读预览", ignoreFocusOut: true });
      } else if (action.id === "remove") {
        if (!next.paths.length) continue;
        const picked = await vscode.window.showQuickPick(next.paths.map((relative) => ({ label: relative })), { title: "移除远端下载路径", canPickMany: true, ignoreFocusOut: true });
        if (!picked?.length) continue;
        const removed = new Set(picked.map((item) => item.label));
        next.paths = next.paths.filter((relative) => !removed.has(relative));
      } else if (action.id === "folder" || action.id === "file") {
        const selectedPaths = await browseStep(async () => {
          const selectedDir = await pickRemoteDirectory(action.id === "folder"
            ? { remoteBase: sftp.remotePath, sftp, title: "选择允许下载的远端文件夹", showHiddenTopLevel: true }
            : { remoteBase: sftp.remotePath, sftp, title: "进入远端文件所在目录", showHiddenTopLevel: true });
          if (!selectedDir) return;
          const relativeDir = relativeRemoteScopePath(sftp.remotePath, selectedDir);
          if (action.id === "folder") return [relativeDir];
          const directory = path.posix.join(sftp.remotePath, relativeDir);
          const files = await listRemoteFiles(sftp, directory);
          const picked = await vscode.window.showQuickPick(files.map((file) => ({ label: file.name, description: formatBytes(file.sizeBytes), file })),
            { title: `选择远端文件：${directory}`, canPickMany: true, ignoreFocusOut: true });
          return picked?.map((item) => relativeRemoteScopePath(sftp.remotePath, `${directory}/${item.file.name}`));
        });
        if (selectedPaths?.length) next.paths = [...new Set([...next.paths, ...selectedPaths])].sort((a, b) => a.localeCompare(b));
      }
    }
  } catch (error) {
    if (options.apiMode) throw error;
    const message = `设置下载文件范围失败：${formatError(error)}`;
    vscode.window.showErrorMessage(message);
    return { ok: false, error: message };
  }
}

async function downloadRemoteSelection(options = {}) {
  try {
    const localPath = resolveLocalWorkspacePath(options.localPath, "下载所选远端内容");
    const sftp = readSftpConfig(localPath);
    if (!sftp?.host || !sftp?.remotePath) throw new Error("当前工作区未配置 SFTP 目标。");
    const folder = getWorkspaceFolderForFile(localPath), workspaceUri = folder?.uri.toString(true);
    await confirmTransferPath({ localPath, sftp, operation: "浏览并下载所选内容", detail: "仅下载本次选择；不修改已保存范围", options });
    const directory = await pickRemoteDirectory({ remoteBase: sftp.remotePath, sftp, title: "选择远端目录或文件所在目录", showHiddenTopLevel: true });
    if (!directory) return { ok: false, cancelled: true };
    const relativeDirectory = relativeRemoteScopePath(sftp.remotePath, directory);
    const action = await vscode.window.showQuickPick([
      ...(relativeDirectory === "." ? [] : [{ label: "下载当前目录", id: "folder", description: directory }]),
      { label: "选择当前目录中的文件", id: "files" },
    ], { title: "下载所选远端内容", ignoreFocusOut: true });
    if (!action) return { ok: false, cancelled: true };
    let paths;
    if (action.id === "folder") paths = [relativeDirectory];
    else {
      const files = await listRemoteFiles(sftp, directory);
      const picked = await vscode.window.showQuickPick(files.map(file => ({ label: file.name, description: formatBytes(file.sizeBytes), file })),
        { title: `选择远端文件：${directory}`, canPickMany: true, ignoreFocusOut: true });
      if (!picked?.length) return { ok: false, cancelled: true };
      paths = picked.map(item => relativeRemoteScopePath(sftp.remotePath, `${directory}/${item.file.name}`));
    }
    explicitDownloadScope({ paths });
    if (workspaceUri) assertWorkspaceStillOpen(workspaceUri);
    assertTransferTargetUnchanged(sftp, readSftpConfig(localPath));
    return await syncFromRemote({ localPath, paths, expectedTransferTarget: sftp, expectedWorkspaceUri: workspaceUri }, sftp);
  } catch (error) {
    vscode.window.showErrorMessage(`下载所选远端内容失败：${formatError(error)}`);
    return { ok: false, error: formatError(error) };
  }
}

async function previewDownloadScope(options = {}) {
  try {
    const localPath = resolveLocalWorkspacePath(options.localPath, "预览下载范围");
    const sftp = readSftpConfig(localPath);
    if (!sftp?.host || !sftp?.remotePath) throw new Error("当前工作区未配置 SFTP 目标。");
    await confirmTransferPath({ localPath, sftp, operation: "预览下载范围", detail: "只列出当前规则命中的远端内容，不传输文件", options });
    const scope = readTargetDownloadScope(localPath, options, sftp);
    const files = await listDownloadPreview(sftp, scope);
    const bytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
    await vscode.window.showQuickPick(downloadPreviewItems(localPath, files),
      { title: `下载预览 ${localPath} ← ${sftp.host}:${sftp.remotePath}：${files.length} 项，${formatBytes(bytes)}`, placeHolder: scope ? "已保存的下载范围" : "整项目内置规则", ignoreFocusOut: true });
    return { ok: true, files, count: files.length, sizeBytes: bytes };
  } catch (error) {
    vscode.window.showErrorMessage(`预览下载范围失败：${formatError(error)}`);
    return { ok: false, error: formatError(error) };
  }
}

function downloadPreviewItems(localPath, files) {
  const targets = new Map();
  const items = files.map(file => {
    const full = path.resolve(localPath, file.path);
    const key = process.platform === "win32" ? full.toLowerCase() : full;
    targets.set(key, (targets.get(key) || 0) + 1);
    const item = { label: file.path, description: `${formatBytes(file.sizeBytes)}${file.kind === "symlink" ? " · 符号链接" : ""}`, detail: full };
    try {
      if (file.path.includes("\\") || file.path.split("/").includes("..")) throw new Error("远端相对路径无效");
      assertSafeScopedLocalPaths(localPath, [file.path]);
      try { fs.lstatSync(full); return { key, item, group: "本地已存在" }; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      return { key, item, group: "新目标" };
    } catch (error) {
      return { key, item: { ...item, detail: formatError(error) }, group: "待核对" };
    }
  });
  const groups = new Map();
  for (const { key, item, group } of items) {
    const label = targets.get(key) > 1 ? "同名目标" : group;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(item);
  }
  return [...groups].flatMap(([label, entries]) => [{ kind: vscode.QuickPickItemKind.Separator, label: `${label} · ${entries.length}` }, ...entries]);
}

async function listDownloadPreview(sftp, scope) {
  if (sftp.sshBinding) await assertBoundSshIdentity(sftp.sshBinding);
  const script = scope?.paths?.length ? createRemoteDownloadScript(sftp.remotePath, scope, true) : createDefaultDownloadPreviewScript(sftp);
  const command = `python3 -c ${shellQuote(script)}`;
  const output = await new Promise((resolve, reject) => {
    const child = spawn("ssh", getSshArgs(sftp, command), { windowsHide: true });
    const chunks = [], errors = [];
    child.stdout.on("data", chunk => chunks.push(chunk)); child.stderr.on("data", chunk => errors.push(chunk));
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(Buffer.concat(errors).toString("utf8") || `ssh 退出码：${code}`)));
    const monitor = watchTransferProcess(child, reject, true);
    child.stdout.on("data", monitor.receive);
  });
  const text = output.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(output)) throw new Error("远端清单不是有效 UTF-8。");
  const files = JSON.parse(text);
  if (!Array.isArray(files) || files.some(file => !file || typeof file.path !== "string" || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0))
    throw new Error("远端下载预览格式无效。");
  return files;
}

function mergeIgnorePatterns(...groups) {
  const out = new Set();
  for (const group of groups) {
    for (const item of Array.isArray(group) ? group : []) {
      const value = String(item || "").trim();
      if (value) out.add(value);
    }
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

async function pickRemoteDirectory({ remoteBase, sftp, title = "选择远端项目根目录", showHiddenTopLevel = false }) {
  let current = remoteBase.replace(/\/+$/, "");
  for (;;) {
    const dirs = await listRemoteDirs(sftp, current);
    const items = [
      {
        label: "$(check) 使用当前目录",
        description: current,
        kind: "use",
      },
      {
        label: "$(edit) 手动输入路径",
        description: "粘贴远端项目根目录",
        kind: "manual",
      },
    ];

    if (current !== remoteBase.replace(/\/+$/, "")) {
      items.push({
        label: "$(arrow-up) 返回上一级",
        description: path.posix.dirname(current),
        kind: "up",
      });
    }

    for (const dir of dirs) {
      if (!showHiddenTopLevel && current === remoteBase.replace(/\/+$/, "") && HIDDEN_TOP_LEVEL.has(dir)) {
        continue;
      }
      items.push({
        label: `$(folder) ${dir}`,
        description: `${current}/${dir}`,
        kind: "dir",
        name: dir,
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title,
      placeHolder: current,
      matchOnDescription: true,
    });
    if (!picked) return null;
    if (picked.kind === "use") return current;
    if (picked.kind === "up") {
      current = path.posix.dirname(current);
      continue;
    }
    if (picked.kind === "manual") {
      const manual = await vscode.window.showInputBox({
        title: "远端项目根目录",
        prompt: "输入远端项目根目录路径。",
        value: current,
      });
      return manual ? manual.replace(/\/+$/, "") : null;
    }
    if (picked.kind === "dir") {
      current = `${current}/${picked.name}`;
    }
  }
}

function decodeRemoteListing(stdout, fieldsPerEntry) {
  const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || "", "utf8");
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("远端名称不是有效 UTF-8，无法无损显示。");
  if (!text) return [];
  if (!text.endsWith("\0")) throw new Error("远端目录列表不完整。");
  const fields = text.slice(0, -1).split("\0");
  if (fields.length % fieldsPerEntry) throw new Error("远端目录列表格式无效。");
  const entries = [];
  for (let index = 0; index < fields.length; index += fieldsPerEntry) {
    const name = fields[index];
    if (!name || name.includes("/")) throw new Error("远端目录列表包含无效名称。");
    if (fieldsPerEntry === 1) entries.push(name);
    else {
      const size = fields[index + 1];
      if (!/^\d+$/.test(size)) throw new Error(`远端文件大小无效：${name}`);
      entries.push({ name, sizeBytes: Number(size) });
    }
  }
  return entries.sort((a, b) => (typeof a === "string" ? a : a.name).localeCompare(typeof b === "string" ? b : b.name));
}

function listRemoteFiles(sftp, remotePath) {
  const command = `find ${shellQuote(remotePath)} -mindepth 1 -maxdepth 1 -type f -printf '%f\\0%s\\0'`;
  return new Promise((resolve, reject) => {
    const child = execFile("ssh", getSshArgs(sftp, command), { timeout: 0, windowsHide: true, encoding: "buffer" }, (error, stdout, stderr) => {
      if (error) { reject(new Error(`列出远端文件失败：${String(stderr || "") || error.message}`)); return; }
      try { resolve(decodeRemoteListing(stdout, 2)); } catch (failure) { reject(failure); }
    });
    const monitor = watchTransferProcess(child, reject, true);
    child.stdout?.on("data", monitor.receive);
  });
}

function listRemoteDirs(sftp, remotePath) {
  const args = createListRemoteDirsSshArgs(sftp, remotePath);
  return new Promise((resolve, reject) => {
    const child = execFile("ssh", args, { timeout: 0, windowsHide: true, encoding: "buffer" }, (error, stdout, stderr) => {
      if (error) { reject(new Error(`列出远端目录失败：${String(stderr || "") || error.message}`)); return; }
      try { resolve(decodeRemoteListing(stdout, 1)); } catch (failure) { reject(failure); }
    });
    const monitor = watchTransferProcess(child, reject, true);
    child.stdout?.on("data", monitor.receive);
  });
}

function createListRemoteDirsSshArgs(sftp, remotePath) {
  const command = `find ${shellQuote(remotePath)} -mindepth 1 -maxdepth 1 -type d -printf '%f\\0'`;
  return getSshArgs(sftp, command);
}

async function writeWorkspace({
  execHost,
  localPath,
  projectName,
  remotePath,
  sftp: remoteSftp,
  serverLabel,
  userName,
  writeAgentsFile,
}) {
  const vscodeDir = path.join(localPath, ".vscode");
  fs.mkdirSync(vscodeDir, { recursive: true });

  const workspaceSftp = {
    name: createWorkspaceTargetName(serverLabel || remoteSftp.name || remoteSftp.host, projectName),
    host: remoteSftp.host,
    protocol: "sftp",
    port: normalizeSshPort(remoteSftp.port, 22),
    username: remoteSftp.username || userName || "",
    remotePath,
    ...(remoteSftp.privateKeyPath ? { privateKeyPath: String(remoteSftp.privateKeyPath) } : {}),
    uploadOnSave: false,
    downloadOnOpen: false,
    useTempFile: false,
    openSsh: true,
    ignore: DEFAULT_IGNORES,
  };

  fs.writeFileSync(
    path.join(vscodeDir, "sftp.json"),
    `${JSON.stringify(workspaceSftp, null, 2)}\n`,
    "utf8"
  );

  if (writeAgentsFile !== false) {
    upsertAgentsFile({ execHost, localPath, remotePath, userName: workspaceSftp.username, port: workspaceSftp.port });
    addGitInfoExclude(localPath, "AGENTS.md");
  }
}

function createWorkspaceTargetName(serverLabel, projectName) {
  const base = String(serverLabel || "simple-sftp-target").trim() || "simple-sftp-target";
  const project = String(projectName || "project").trim() || "project";
  return `${base}-${project}`.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "");
}

function getPrimaryWorkspaceFolder() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length > 0 ? folders[0] : null;
}

function assertWorkspaceStillOpen(uri) {
  if (!(vscode.workspace.workspaceFolders || []).some(folder => folder.uri.toString(true) === uri))
    throw new Error("工作区已变化，未继续交接。");
}

async function withSelectedWorkspace(options = {}, operation) {
  if (options.apiMode || options.localPath || options.localBase) return operation(options);
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length <= 1) return operation(options);
  let folder = vscode.window.activeTextEditor?.document?.uri && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
  if (!folder) {
    const selected = await vscode.window.showQuickPick(folders.map(item => ({ label: item.name, description: item.uri.toString(true), folder: item })),
      { title: "选择 SimpleSFTP 工作区", ignoreFocusOut: true, matchOnDescription: true });
    if (!selected) return { ok: false, cancelled: true };
    folder = selected.folder;
  }
  assertWorkspaceStillOpen(folder.uri.toString(true));
  return operation({ ...options, localPath: getWorkspaceRoot(folder) });
}

function workspaceMappingConfig() {
  const cfg = vscode.workspace.getConfiguration("simpleSftp");
  return {
    hostRoot: cfg.get("workspaceHostRoot") || "",
    containerRoot: cfg.get("workspaceContainerRoot") || "",
    remoteScheme: "vscode-remote",
  };
}

function workspaceLocationForFolder(folder) {
  if (!folder || !folder.uri) return null;
  const uri = folder.uri;
  const location = resolveWorkspaceLocation({
    scheme: uri.scheme,
    path: uri.path,
    fsPath: uri.fsPath,
    external: typeof uri.toString === "function" ? uri.toString(true) : "",
  }, workspaceMappingConfig());
  if (location.remote && process.platform !== "win32") {
    throw new Error("远程工作区必须由 Windows UI Extension Host 执行。请确认 SimpleSFTP 未运行于 Linux workspace host。");
  }
  return location;
}

function getWorkspaceRoot(folder = getPrimaryWorkspaceFolder()) {
  const location = workspaceLocationForFolder(folder);
  return location ? location.hostPath : "";
}

function fileResourceInput(operation, project, paths, server, access) {
  if (process.platform !== "win32") throw new Error("SimpleSFTP 文件副作用必须由 Windows UI Extension Host 执行。");
  const targetProject = server === "local" ? path.resolve(project) : String(project).replace(/\/+$/, "");
  const resources = (paths.length ? paths : [targetProject]).map(target => ({
    server, project: targetProject, target: server === "local" ? path.resolve(targetProject, target) : (target.startsWith("/") ? target : targetProject + "/" + target),
    ...(access === "read" ? { access } : {}),
  }));
  return { pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + targetProject,
    hostProjectPath: targetProject, actionType: operation, actionLabel: operation, resources };
}
async function withFileResourceLease(operation, project, paths, server, work) {
  return withFileResourceLeases([fileResourceInput(operation, project, paths, server)], work);
}
async function withFileResourceLeases(inputs, work, localOrigin) {
  const input = { ...inputs[0], resources: inputs.flatMap(item => item.resources) };
  const controller = transferContext.getStore();
  const operationId = String(controller?.operationId || "");
  if (!operationId) {
    if (!extensionContext?.globalState || !currentTransferApiInstanceId())
      throw new Error("文件操作身份尚未就绪，未启动传输。");
    const id = nextTransferId("file-operation");
    const controller = createTransferController({ id: nextTransferId("file-operation-parent"), operation: input.actionType,
      localPath: localOrigin?.localPath || input.hostProjectPath, remotePath: localOrigin?.remotePath || "", host: localOrigin?.host || "",
      readObserver: ["读取同步范围", "读取代码范围", "读取项目清单", "读取代码同步清单", "读取同步文件"].includes(input.actionType)
        && input.resources.every(resource => resource.access === "read"),
      remoteMutation: input.resources.some(resource => resource.server !== "local" && resource.access !== "read") });
    controller.operationId = id;
    controller.resourceOrigin = localOrigin;
    try { return await transferContext.run(controller, () => withFileResourceLeases(inputs, work, localOrigin)); }
    finally { await controller.dispose(); }
  }
  let row = operationId ? transferOperationLedger.get(operationId) : undefined;
  // A queued read may have waited while another host registered the same ID.
  // Nested reads can share only the receipt created by this controller.
  if (controller.metadataOwner && controller.metadataOwner.receipt !== row)
    throw new Error("清单读取请求身份已变化，未复用其他传输记录。");
  const recovery = row?.recoveryContext?.params;
  const consumerRoot = row?.origin?.localPath || row?.origin?.consumerRoot || row?.origin?.projectBinding?.localRoot
    || recovery?.projectBinding?.localRoot || recovery?.consumerRoot || recovery?.localPath
    || controller?.resourceOrigin?.consumerRoot || controller?.resourceOrigin?.localPath;
  if (consumerRoot) input.consumerRoot = consumerRoot;
  const originTargets = [...(Array.isArray(row?.origin?.targets) ? row.origin.targets : row?.origin ? [row.origin] : []),
    recovery?.server, recovery?.sftp, recovery?.source, recovery?.destination].filter(Boolean);
  const resolvedServers = new Set(originTargets.filter(target => target?.sshBinding).map(target => remoteResourceServer(target)));
  for (const resource of input.resources) if (resolvedServers.has(resource.server)) resource.endpointResolved = true;
  // Only the actual manifest upload lease may be borrowed under the narrow
  // old-code-upload authorization. Other leases in the same operation keep
  // their normal conflict rules.
  if (input.actionType === "上传受管理代码文件" && row?.origin?.kind === "simpleexperiment-code") {
    input.codeUploadOwner = { operationId, instanceId: row.operationInstanceId };
    if (controller?.codeTakeoverKeys?.length) input.settlementKeys = controller.codeTakeoverKeys;
    if (controller?.codeTakeoverOwners?.length) input.codeTakeoverOwners = controller.codeTakeoverOwners;
  }
  let created = false;
  try { return await hostOperationLease.run(input, async () => {
    if (!row) {
      if (!extensionContext?.globalState || !currentTransferApiInstanceId())
        throw new Error("文件操作身份尚未就绪，未启动传输。");
      const requestKey = controller?.resourceRequestKey || crypto.createHash("sha256").update(JSON.stringify([operationId, input.resources])).digest("hex");
      const remoteResources = input.resources.filter(resource => resource.server !== "local")
        .map(resource => ({ server: resource.server, path: path.posix.normalize(resource.target),
          ...(resource.access === "read" ? { access: "read" } : {}),
          ...(resource.codeScope ? { codeScope: resource.codeScope } : {}) }));
      const resourceScope = remoteResources.length
        ? { stage: ["file-operation", input.hostProjectPath, operationId], resources: remoteResources,
          // A mapped download to disk also reserves a local write. Only its
          // memory-only variant has exclusively read resources.
          readOnly: ["读取同步范围", "读取代码范围", "读取项目清单", "读取代码同步清单", "读取同步文件", "映射下载"].includes(input.actionType)
            && input.resources.every(resource => resource.access === "read") } : undefined;
      const origin = { method: input.actionType, localPath: controller?.localPath || "", host: controller?.host || "",
        remotePath: controller?.remotePath || "", ...(controller?.resourceOrigin || {}) };
      await beginTransferOperation(operationId, controller.metadataOwner?.instanceId || "", input.resources.some(resource => resource.server !== "local" && resource.access !== "read"), requestKey, controller?.resourceRecoveryContext, resourceScope, origin);
      row = transferOperationLedger.get(operationId); created = true;
      if (controller.metadataOwner) controller.metadataOwner.receipt = row;
    }
    const key = "transfer:" + operationId + ":" + crypto.randomUUID();
    let admitted = false;
    if (row) { (row.resourceLeaseKeys ||= []).push(key); await persistTransferOperationLedger(row); }
    try {
      const result = await hostOperationLease.runPendingTransfer(key, input, work, () => { admitted = true; });
      await hostOperationLease.resolvePendingTransfer(key, operationId);
      if (row) { row.resourceLeaseKeys = row.resourceLeaseKeys.filter(value => value !== key); await persistTransferOperationLedger(row); }
      return result.value;
    } catch (error) {
      // An exact create-only refusal is recorded only after the receiver exits with
      // a matching refusal receipt. Other writer failures remain unknown.
      const refusedCreateOnly = error?.apiData?.notPublished === true &&
        row?.origin?.createOnly === true && row?.transferScope?.createOnly === true &&
        row?.recovery?.kind === "create-only-refused" &&
        row.recovery.proof === error.apiData.createOnlyRefusal &&
        row.recovery.proof?.operationId === operationId &&
        row.recovery.proof?.operationInstanceId === row.operationInstanceId;
      const provenStopped = row && !row.outcomeUnknown && transferOperationResourceCount(operationId) === 0 &&
        (error?.apiData?.notStarted === true || refusedCreateOnly || !input.resources.some(resource => resource.server !== "local")
          || error?.remoteReadExited === true && input.resources.every(resource => resource.access === "read"
            || input.actionType === "映射下载" && resource.server === "local"));
      if (admitted && provenStopped) await hostOperationLease.resolvePendingTransfer(key, operationId);
      if ((!admitted || provenStopped) && row) { row.resourceLeaseKeys = row.resourceLeaseKeys.filter(value => value !== key); await persistTransferOperationLedger(row); }
      if (admitted && row && !provenStopped) markTransferOperationUnknown(operationId,
        "文件操作未取得明确结束回执，保留目标范围直到核实退出：" + String(error?.message || error));
      throw error;
    }
  }); } finally {
    if (created) await finishTransferOperation(operationId);
    else if (row) await settleTransferOperation(row);
  }
}
function remoteResourceServer(sftp) { return String(sftp.sshBinding?.hostname || sftp.host).toLowerCase() + ":" + normalizeSshPort(sftp.port, 22); }

async function withHostOperationLease(actionType, actionLabel, localPath, operation, resources) {
  if (process.platform !== "win32") {
    throw new Error("SimpleSFTP 文件副作用必须由 Windows UI Extension Host 执行。");
  }
  if (/^(upload-|download-|sync-from-remote|mark-handoff-ready)/.test(actionType)) return operation();
  const folders = Array.isArray(vscode.workspace.workspaceFolders) ? vscode.workspace.workspaceFolders : [];
  const folder = getWorkspaceFolderForFile(localPath) || (folders.length === 1 ? folders[0] : null);
  const location = folder ? workspaceLocationForFolder(folder) : null;
  const hostProjectPath = String(location && location.hostPath || localPath || "(未打开工作区)");
  const workspaceUri = String(location && location.editorUri || folder && folder.uri && folder.uri.toString?.(true) || "untitled://simple-sftp/no-workspace");
  try {
    return await hostOperationLease.run({
      pluginId: "simple-local.simple-sftp",
      workspaceUri,
      hostProjectPath,
      actionType,
      actionLabel,
      ...(resources ? { resources } : {}),
    }, operation);
  } catch (error) {
    if (error instanceof HostOperationLeaseConflictError) {
      await vscode.window.showErrorMessage(error.message, { modal: true }, "知道了");
    }
    throw error;
  }
}

function workspaceHostPathForUri(uri) {
  if (!uri) throw new Error("缺少工作区文件 URI。");
  const location = resolveWorkspaceLocation({
    scheme: uri.scheme,
    path: uri.path,
    fsPath: uri.fsPath,
    external: typeof uri.toString === "function" ? uri.toString(true) : "",
  }, workspaceMappingConfig());
  if (location.remote && process.platform !== "win32") {
    throw new Error("远程工作区文件必须由 Windows UI Extension Host 处理。");
  }
  return location.hostPath;
}

function resolveLocalWorkspacePath(value, operation) {
  const input = String(value || "").trim();
  const remoteFolder = input.startsWith("/") && !input.startsWith("//")
    ? (vscode.workspace.workspaceFolders || []).filter(item => item.uri.scheme === "vscode-remote" &&
        (input === item.uri.path || input.startsWith(`${item.uri.path.replace(/\/$/, "")}/`)))
        .sort((a, b) => b.uri.path.length - a.uri.path.length)[0]
    : null;
  const folder = input && getWorkspaceFolderForFile(input) || remoteFolder || getPrimaryWorkspaceFolder();
  if (!folder) return input;
  const location = workspaceLocationForFolder(folder);
  if (!input) return location.hostPath;
  if (!location.remote) return input;

  let resolved = input;
  if (input.startsWith("/") && !input.startsWith("//")) {
    resolved = resolveWorkspaceLocation({
      scheme: "vscode-remote",
      path: input,
      fsPath: input,
      external: input,
    }, workspaceMappingConfig()).hostPath;
  } else {
    resolved = path.win32.normalize(input);
  }
  const relative = path.win32.relative(location.hostPath, resolved);
  if (relative === ".." || relative.startsWith(`..${path.win32.sep}`) || path.win32.isAbsolute(relative)) {
    throw new Error(`${operation || "当前操作"}的本地路径不在当前宿主工作区内：${input}`);
  }
  return resolved;
}

function resolveUploadFilePath(value, localBase) {
  const input = String(value || "").trim();
  const folder = localBase ? getWorkspaceFolderForFile(localBase) : getPrimaryWorkspaceFolder();
  if (!input || !folder) return input;
  const location = workspaceLocationForFolder(folder);
  if (!location.remote || !input.startsWith("/") || input.startsWith("//")) return input;
  return resolveWorkspaceLocation({
    scheme: "vscode-remote",
    path: input,
    fsPath: input,
    external: input,
  }, workspaceMappingConfig()).hostPath;
}

function workspaceEditorUriForRelative(relativePath, folder = getPrimaryWorkspaceFolder()) {
  if (!folder) throw new Error("请先打开工作区。");
  const normalized = path.posix.normalize(String(relativePath || "").replace(/\\/g, "/").replace(/^\/+/, ""));
  if (!normalized || normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new Error(`只能打开当前工作区内文件：${relativePath}`);
  }
  const location = workspaceLocationForFolder(folder);
  if (location.remote) return vscode.Uri.joinPath(folder.uri, ...normalized.split("/"));
  return vscode.Uri.file(path.join(location.hostPath, ...normalized.split("/")));
}

async function openWorkspaceRelativeFile(relativePath, folder = getPrimaryWorkspaceFolder()) {
  const document = await vscode.workspace.openTextDocument(workspaceEditorUriForRelative(relativePath, folder));
  await vscode.window.showTextDocument(document, { preview: false });
}

function transferPathConfirmationKey(localPath, sftp) {
  const local = path.win32.normalize(String(localPath || "")).toLowerCase();
  const remote = String(sftp && sftp.remotePath || "").replace(/\/+$/, "");
  const host = String(sftp?.host || "").trim();
  const separator = host.lastIndexOf("@");
  const account = separator >= 0 ? host.slice(0, separator) : String(sftp?.username || "").trim();
  const port = normalizeSshPort(sftp && sftp.port, 22);
  const binding = sftp?.sshBinding;
  return JSON.stringify([local, host.slice(separator + 1).toLowerCase(), port, remote, account,
    binding ? [binding.alias, binding.hostname, binding.port, binding.user] : null]);
}

function refreshConnectTimeoutFromConfig() {
  const value = Number(vscode.workspace.getConfiguration("simpleSftp").get("connectTimeoutSeconds", 15));
  defaultConnectTimeoutSeconds = Number.isFinite(value) && value >= 0
    ? Math.min(Math.max(0, Math.floor(value)), 3600)
    : 15;
}

function resolvedConnectTimeoutSeconds(value) { return 30; }

function nextTransferId(operation) {
  transferSequence += 1;
  return `transfer-${Date.now()}-${transferSequence}-${String(operation || "").replace(/[^\w.-]+/g, "-")}`;
}

function createTransferController({ id, operation, localPath, remotePath, host, observeOnlyIdle = true, readObserver = false, remoteMutation = false, maintenanceCleanup = false }) {
  const listeners = new Set();
  const progressListeners = new Set();
  let cancelled = false;
  let cancelReason = "";
  let disposed = false;
  const controller = {
    id,
    operation,
    localPath,
    remotePath,
    host,
    operationId: transferContext.getStore()?.operationId || id,
    phase: "preparing",
    processedFiles: 0,
    processedBytes: 0,
    progressScope: id,
    lastProgressAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    status: "running",
    setCapacityState(state) {
      const at = new Date().toISOString();
      controller.capacityState = state;
      if (state === "queued") controller.capacityQueuedAt = at;
      else {
        controller.capacityGrantedAt = at;
        controller.capacityWaitMs = Date.parse(at) - Date.parse(controller.capacityQueuedAt || at);
      }
      localApiServer?.publish({ type: "transfer_progress", data: { id, operationId: controller.operationId,
        phase: controller.phase, status: controller.status, capacityState: state,
        capacityQueuedAt: controller.capacityQueuedAt, capacityGrantedAt: controller.capacityGrantedAt, capacityWaitMs: controller.capacityWaitMs } });
    },
    observeOnlyIdle,
    stalled: false,
    totalBytes: 0,
    transferredBytes: 0,
    onCancel(listener) {
      if (disposed) return;
      if (cancelled) {
        queueMicrotask(() => listener(cancelReason));
        return;
      }
      listeners.add(listener);
      return { dispose() { listeners.delete(listener); } };
    },
    onProgress(listener) { progressListeners.add(listener); return { dispose() { progressListeners.delete(listener); } }; },
    cancel(reason) {
      if (disposed || cancelled) return false;
      cancelled = true;
      cancelReason = String(reason || "传输已取消");
      controller.status = "cancelled";
      idle.dispose();
      localApiServer?.publish({ type: "transfer_cancelled", data: { id, operationId: controller.operationId, reason: cancelReason, status: "cancelled" } });
      for (const listener of [...listeners]) {
        try { listener(cancelReason); } catch {}
      }
      return true;
    },
    pause() { idle.pause(); parentController?.pause(); },
    resume() { idle.resume(); parentController?.resume(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      idle.dispose();
      parentCancellation?.dispose?.();
      listeners.clear();
      progressListeners.clear();
      activeTransfers.delete(controller.id);
      return maybeSettleTransferOperation(controller.operationId);
    },
  };
  controller.markStalled = () => {
    if (disposed || cancelled || controller.stalled) return;
    controller.stalled = true;
    const snapshot = { id, operationId: controller.operationId, phase: controller.phase, status: "running", stalled: true,
      writtenBytes: controller.writtenBytes, writtenFiles: controller.writtenFiles, totalBytes: controller.totalBytes, totalFiles: controller.totalFiles };
    localApiServer?.publish({ type: "transfer_progress", data: snapshot });
    for (const listener of progressListeners) { try { listener(snapshot); } catch {} }
    parentController?.markStalled?.();
  };
  const idle = new ProgressInactivity(120000, () => observeOnlyIdle ? controller.markStalled() : controller.cancel(`文件步骤（${controller.phase}）120 秒无真实进展，已取消。请检查该阶段日志和目标状态后重试。`), Date.now, observeOnlyIdle);
  let transferredBytes = 0;
  const wireScopes = new Map();
  let lastEventAt = 0;
  Object.defineProperty(controller, "transferredBytes", { enumerable: true, get: () => transferredBytes, set: (value) => { if (disposed || cancelled) return; transferredBytes = Math.max(transferredBytes, Number(value) || 0); controller.updateProgress({ processedBytes: transferredBytes, phase: "transferring" }); } });
  controller.updateProgress = (evidence) => {
    if (disposed || cancelled || !idle.update(evidence)) return false;
    controller.stalled = false;
    const phaseChanged = Boolean(evidence.phase && evidence.phase !== controller.phase);
    if (evidence.metric === "wire") {
      const scope = String(evidence.scope || id), count = Math.max(0, Number(evidence.processedBytes) || 0);
      const previous = wireScopes.get(scope) || 0;
      transferredBytes += Math.max(0, count - previous);
      wireScopes.set(scope, Math.max(previous, count));
      while (wireScopes.size > 128) wireScopes.delete(wireScopes.keys().next().value);
    }
    if (evidence.phase) controller.phase = evidence.phase;
    controller.progressScope = evidence.scope || id;
    if (evidence.processedBytes !== undefined) controller.processedBytes = evidence.processedBytes;
    if (evidence.processedFiles !== undefined) controller.processedFiles = evidence.processedFiles;
    for (const key of ["cacheHits", "cacheRehash"]) controller[key] = Number.isSafeInteger(evidence[key]) && evidence[key] >= 0 ? evidence[key] : undefined;
    controller.cacheStatus = ["ready", "disabled", "unavailable", "read-failed", "write-failed"].includes(evidence.cacheStatus) ? evidence.cacheStatus : undefined;
    for (const key of ["completedFiles", "totalFiles", "completedGroups", "totalGroups", "totalBytes", "writtenBytes", "writtenFiles"]) {
      if (Number.isSafeInteger(evidence[key]) && evidence[key] >= 0)
        controller[key] = Math.max(controller[key] || 0, evidence[key]);
    }
    controller.lastProgressAt = new Date(idle.lastProgressAt).toISOString();
    if (phaseChanged || Date.now() - lastEventAt >= 200 || evidence.status) {
      lastEventAt = Date.now();
      const snapshot = { id, operationId: controller.operationId, phase: controller.phase, processedBytes: controller.processedBytes,
        transferredBytes, totalBytes: controller.totalBytes, comparedFiles: controller.comparedFiles, changedFiles: controller.changedFiles,
        missingFiles: controller.missingFiles, differentFiles: controller.differentFiles, unchangedFiles: controller.unchangedFiles,
        cacheHits: controller.cacheHits, cacheRehash: controller.cacheRehash, cacheStatus: controller.cacheStatus,
        progressScope: controller.progressScope, processedFiles: controller.processedFiles,
        completedFiles: controller.completedFiles, totalFiles: controller.totalFiles,
        completedGroups: controller.completedGroups, totalGroups: controller.totalGroups,
        writtenBytes: controller.writtenBytes, writtenFiles: controller.writtenFiles, stalled: controller.stalled,
        lastProgressAt: controller.lastProgressAt, status: controller.status };
      localApiServer?.publish({ type: "transfer_progress", data: snapshot });
      for (const listener of progressListeners) { try { listener(snapshot); } catch {} }
    }
    if (parentController && parentController !== controller) parentController.updateProgress(evidence);
    return true;
  };
  const parentController = transferContext.getStore();
  const parentCancellation = parentController?.onCancel((reason) => controller.cancel(reason));
  // 只读观测身份在注册那一刻随控制器一起固定；未显式证明的控制器一律按可能写入处理。
  // 维护豁免同样只在注册时固定，且必须与 remoteMutation 事实同时成立才在投影中生效。
  controller.readObserver = readObserver === true;
  controller.remoteMutation = remoteMutation === true;
  controller.maintenanceCleanup = maintenanceCleanup === true;
  activeTransfers.set(controller.id, controller);
  if (parentController?.status === "cancelled") controller.cancel("上层操作已取消");
  return controller;
}

function listActiveTransfers() {
  return [...activeTransfers.values()].map(({ id, operation, localPath, remotePath, host, startedAt, status, totalBytes, transferredBytes, operationId, phase, processedFiles, processedBytes, progressScope, lastProgressAt, comparedFiles, changedFiles, completedFiles, totalFiles, completedGroups, totalGroups, missingFiles, differentFiles, unchangedFiles, cacheHits, cacheRehash, cacheStatus, writtenBytes, writtenFiles, stalled, capacityState, capacityQueuedAt, capacityGrantedAt, capacityWaitMs, processStartedAt, firstProgressAt }) => ({
    id,
    operation,
    localPath,
    remotePath,
    host,
    startedAt,
    status,
    totalBytes,
    writtenBytes, writtenFiles, stalled,
    capacityState, capacityQueuedAt, capacityGrantedAt, capacityWaitMs, processStartedAt, firstProgressAt,
    transferredBytes,
    operationId, phase, processedFiles, lastProgressAt,
    processedBytes, progressScope, comparedFiles, changedFiles,
    completedFiles, totalFiles, completedGroups, totalGroups,
    missingFiles, differentFiles, unchangedFiles, cacheHits, cacheRehash, cacheStatus,
  }));
}

async function transferListSnapshot(params = {}) {
  const operationState = await listTransferOperationState({ includeScopes: params.includeScopes === true });
  const publications = [];
  if (params.includePublications === true && typeof params.consumerRoot === "string" && params.consumerRoot) {
    for (const row of transferOperationLedger.values()) {
      const publication = mappedPublications.get(row);
      const root = row.origin?.consumerRoot || row.origin?.localPath;
      if (publication && root && path.relative(root, params.consumerRoot) === "") {
        publications.push({ operationId: row.operationId, operationInstanceId: row.operationInstanceId, publication });
      }
    }
  }
  return { ok: true, instanceId: operationState.instanceId, scopeProjectionVersion: operationState.scopeProjectionVersion,
    ...(params.includePublications === true ? { publications } : {}),
    scopeComplete: operationState.scopeComplete, pendingScopes: operationState.pendingScopes, transfers: listActiveTransfers(), operations: operationState.operations,
    settledOperations: operationState.settledOperations, busy: currentTransferBusySnapshot() };
}

async function showTransfers() {
  while (true) {
    const snapshot = await transferListSnapshot();
    const active = snapshot.transfers.map(row => {
      const op = String(row.operation || "未知操作");
      const direction = /upload|上传/i.test(op) ? "本地 → 远端" : /download|下载|远端到本地|同步到本地/i.test(op) ? "远端 → 本地" : op;
      const wire = row.phase === "transferring";
      const bytes = wire ? row.transferredBytes : row.processedBytes;
      const progress = Number.isFinite(bytes) ? `${wire ? "已传输" : "阶段已处理"} ${bytes}${wire && Number.isFinite(row.totalBytes) ? "/" + row.totalBytes : ""} 字节${!wire && Number.isFinite(row.processedFiles) ? ` · ${row.processedFiles} 个文件` : ""}` : "进度未报告";
      return { label: direction, description: `${op} · ${row.phase || row.status || "阶段未知"}${row.stalled === true ? " · 停滞（等待进展）" : ""} · ${progress}`,
        detail: `本地：${row.localPath || "未知"} · 远端：${row.host || "未知"}:${row.remotePath || "未知"}`, transferId: row.id };
    });
    const known = new Set(snapshot.transfers.map(row => row.operationId).filter(Boolean));
    const operations = snapshot.operations.filter(row => {
      const id = row.operationId || row.id;
      if (!(row.operationInstanceId === snapshot.instanceId || activeUploadOperations.get(id) === row) || known.has(id)) return false;
      known.add(id); return true;
    }).map(row => ({ label: activeUploadOperations.get(row.id) === row ? "本地 → 远端（准备中）" : "传输请求", description: `${row.stage || row.status || "状态未知"} · ${row.reason || "等待传输明细"}`,
      detail: `${row.origin?.host || "目标未知"}:${row.origin?.remotePath || "路径未知"} · ${row.operationId || row.id || ""}` }));
    const pending = snapshot.operations.filter(row => row.status === "outcomeUnknown" && row.origin?.method === "upload.files"
      && !snapshot.transfers.some(item => item.operationId === row.operationId)).map(row => {
      const target = row.origin.targets?.[0] || row.origin;
      return { label: "核实上传退出", description: row.operationId, detail: `${target.username}@${target.host}:${target.port} · ${target.remotePath}`, row };
    });
    const items = [{ label: "刷新", action: "refresh" }, ...active, ...operations, ...pending];
    const picked = await vscode.window.showQuickPick(items, { title: "当前窗口传输", placeHolder: pending.length ? "可核实旧上传是否退出，不会重新上传" : active.length || operations.length ? "显示当前窗口的传输；选择刷新重新读取" : "当前窗口没有传输；选择刷新重新读取", ignoreFocusOut: true });
    if (picked?.row) {
      const { operationId, operationInstanceId, requestKey, origin } = picked.row;
      const detail = [operationId, origin.localPath || origin.consumerRoot, picked.detail, "仅核实传输进程是否退出。核实通过后解除该次占用，文件是否上传成功需单独核对。"].join("\n");
      if (await vscode.window.showWarningMessage("核实这笔上传是否退出？", { modal: true, detail }, "核实退出") !== "核实退出") return;
      const result = await reconcileTransferOperation({ operationId, operationInstanceId, requestKey });
      if (result.settled) void vscode.window.showInformationMessage("上传已退出，未重传。请单独核对文件内容。");
      else void vscode.window.showWarningMessage("上传退出未核实：" + (result.reason || result.status));
      return result;
    }
    if (!picked || picked.action !== "refresh") return;
  }
}

/** 守卫与只读 transfers.list 的唯一忙投影入口：同步、纯内存，不加租约、不碰远端、不写状态。
 *  活跃条件与 0.2.102 逐项等价（非终态传输 / 上传操作 / 保存时上传排队队列），未知状态继续按忙处理。 */
function currentTransferBusySnapshot(observedAt = new Date().toISOString(), selfController = null) {
  return transferBusySnapshot({
    self: selfController,
    transfers: [...activeTransfers.values()],
    uploadOperations: [...activeUploadOperations.values()],
    uploadQueueKeys: [...uploadQueues.keys()],
  }, { observedAt, instanceId: currentTransferApiInstanceId() });
}

function currentTransferApiInstanceId() {
  return localApiServer && typeof localApiServer.instanceId === "function" && localApiServer.instanceId()
    ? localApiServer.instanceId()
    : `${process.pid}:simple-sftp-unavailable`;
}

// Each window may have a different legacy globalState snapshot. Remember only
// imported identities after pruning so a stale window cannot revive an old row.
function transferReceiptFile(context) {
  const root = context?.globalStorageUri?.fsPath;
  return root && path.join(root, TRANSFER_OPERATION_STATE + ".json");
}

function readTransferReceipts(context) {
  const file = transferReceiptFile(context);
  const legacy = context?.globalState?.get(TRANSFER_OPERATION_STATE, []) ?? [];
  if (!Array.isArray(legacy)) throw new Error("传输记录格式错误。");
  if (!file) return { rows: legacy };
  let rows = [], imported = [], oldArray = false;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("传输记录不是普通文件。");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(data)) { rows = data; oldArray = true; }
    else {
      if (!Array.isArray(data?.rows) || !Array.isArray(data.imported)) throw new Error("传输记录格式错误。");
      ({ rows, imported } = data);
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const migrated = new Set(imported), legacyIds = new Set();
  const current = new Map(rows.map(row => [row?.operationId, row]));
  // The first file format did not distinguish imported rows from new ones.
  if (oldArray) for (const row of rows) migrated.add(JSON.stringify([row?.operationId, row?.operationInstanceId]));
  for (const row of legacy) {
    if (!row?.operationId || !row.operationInstanceId || legacyIds.has(row.operationId))
      throw new Error("旧传输记录身份缺失或重复，未覆盖原记录。");
    legacyIds.add(row.operationId);
    const identity = JSON.stringify([row.operationId, row.operationInstanceId]);
    if (migrated.has(identity)) continue;
    const saved = current.get(row.operationId);
    if (saved && saved.operationInstanceId !== row.operationInstanceId)
      throw new Error("旧传输记录实例冲突，未覆盖原记录：" + row.operationId);
    if (!saved) {
      rows.push(row);
      current.set(row.operationId, row);
    }
    migrated.add(identity);
  }
  return { rows, migrated, needsMigration: oldArray || migrated.size !== imported.length };
}

function loadTransferOperationLedger() {
  const { rows: saved, migrated, needsMigration } = readTransferReceipts(extensionContext);
  const present = new Set();
  for (const row of saved) {
    if (!row || typeof row.operationId !== "string" || typeof row.operationInstanceId !== "string") continue;
    const id = row.operationId;
    present.add(id);
    const serialized = JSON.stringify(row);
    if (transferLedgerSeen.get(id) === serialized || transferLedgerDirty.has(id) || transferRecoveries.has(id)) continue;
    transferLedgerSeen.set(id, serialized);
    const normalized = {
      operationId: row.operationId,
      operationInstanceId: row.operationInstanceId,
      status: row.status === "settled" ? "settled" : "outcomeUnknown",
      startedAt: String(row.startedAt || ""),
      settledAt: row.status === "settled" ? String(row.settledAt || "") : "",
      cancelRequestedAt: String(row.cancelRequestedAt || ""),
      reason: String(row.reason || ""),
      remoteMutation: row.remoteMutation === true ? true : row.remoteMutation === false ? false : undefined,
      requestKey: String(row.requestKey || ""),
      recoveryContext: row.recoveryContext,
      origin: row.origin,
      transferScope: row.transferScope,
      recovery: row.recovery,
      resourceLeaseKeys: Array.isArray(row.resourceLeaseKeys) ? row.resourceLeaseKeys.slice() : row.resourceLeaseKeys === undefined ? [] : [row.resourceLeaseKeys],
      requestDone: false,
      outcomeUnknown: row.status !== "settled",
      persisted: row.status === "settled",
      settling: false,
    };
    transferOperationLedger.set(id, normalized);
  }
  for (const id of transferLedgerSeen.keys()) {
    if (present.has(id) || transferLedgerDirty.has(id) || transferRecoveries.has(id)) continue;
    const row = transferOperationLedger.get(id);
    if (row && (row.status !== "settled" || row.resourceLeaseKeys?.length)
        && !migrated?.has(JSON.stringify([id, row.operationInstanceId]))) continue;
    transferOperationLedger.delete(id);
    transferLedgerSeen.delete(id);
  }
  pruneTransferOperationLedger(transferOperationLedger, MAX_TRANSFER_OPERATIONS);
  if (needsMigration || [...transferLedgerDirty.values()].some(update => update.failedStart)) {
    transferLedgerWrite = transferLedgerWriter.enqueue(extensionContext);
    void transferLedgerWrite.catch(error => console.error("传输回执保存未完成", error));
  }
  return saved;
}

function pruneTransferOperationLedger(rows = transferOperationLedger, limit = MAX_TRANSFER_OPERATIONS - 1) {
  const now = Date.now();
  const canPrune = row => row.status === "settled" && row.persisted !== false && !row.resourceLeaseKeys?.length;
  for (const [id, row] of rows) {
    if (canPrune(row) && now - Date.parse(row.settledAt || "") >= SETTLED_TRANSFER_TTL_MS)
      rows.delete(id);
  }
  while (rows.size > limit) {
    const settledId = [...rows].find(([, row]) => canPrune(row))?.[0];
    if (!settledId) break;
    rows.delete(settledId);
  }
}

async function writeTransferReceipts(context) {
  const file = transferReceiptFile(context);
  let lease;
  if (file) {
    const root = path.dirname(file);
    const manager = new HostOperationLeaseManager({ leasePath: file + ".lease", windowId: hostOperationLease.windowId });
    lease = await manager.acquire({ pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + root,
      hostProjectPath: root, actionType: "transfer-ledger-write", waitForConflict: true,
      resources: [{ server: "local", project: root, target: file, targetType: "file" }] });
  }
  try {
    const { rows: saved, migrated, needsMigration } = readTransferReceipts(context);
    if (!transferLedgerDirty.size && !needsMigration) return;
    const changes = [];
    const current = new Map();
    for (const row of saved) {
      if (!row?.operationId || !row.operationInstanceId || current.has(row.operationId))
        throw new Error("传输记录身份缺失或重复，未覆盖原记录。");
      current.set(row.operationId, row);
    }
    for (const [id, update] of transferLedgerDirty) {
      const { text } = update;
      const latest = JSON.stringify(current.get(id));
      // A failed atomic write may have published the initial receipt before
      // reporting failure. Only its exact draft is eligible for correction.
      if (latest !== transferLedgerSeen.get(id) && latest !== text && (!update.failedStart || latest !== update.failedStart)) {
        update.error = new Error("传输记录已由其他窗口更新，未覆盖原记录：" + id);
      } else if (update.codeTakeoverIds && !update.failedStart) {
        // Another window can reserve the same range under a different ID
        // while we wait for the profile lease.
        update.error = transferStartConflict(current.values(), update.owner, update.codeTakeoverIds);
      }
      if (update.error) {
        update.error.code = "TRANSFER_LEDGER_CONFLICT";
        transferLedgerDirty.delete(id);
        continue;
      }
      current.set(id, JSON.parse(text));
      changes.push([id, update, text]);
    }
    if (!changes.length && !needsMigration) return;
    pruneTransferOperationLedger(current, MAX_TRANSFER_OPERATIONS);
    const rows = [...current.values()];
    if (file) await require("./state-store").atomicWriteText(file,
      JSON.stringify({ rows, imported: [...migrated] }), { beforeRename: () => lease.assertHeld() });
    else await context.globalState.update(TRANSFER_OPERATION_STATE, rows);
    for (const [id, update, text] of changes) {
      transferLedgerSeen.set(id, text);
      update.codeTakeoverIds = undefined;
      if (update.text === text) {
        transferLedgerDirty.delete(id);
        if (update.failedStart) update.owner.persisted = true;
      }
    }
  } finally { await lease?.release(); }
}

async function persistTransferOperationLedger(changed, { failedStart, codeTakeoverIds } = {}) {
  let update;
  if (changed) {
    if (transferOperationLedger.get(changed.operationId) !== changed)
      throw new Error("传输记录已变化，未覆盖原记录：" + changed.operationId);
    const { requestDone, outcomeUnknown, persisted, settling, ...row } = changed;
    update = transferLedgerDirty.get(row.operationId) || { owner: changed };
    update.text = JSON.stringify(row);
    if (failedStart) update.failedStart = failedStart;
    if (codeTakeoverIds) update.codeTakeoverIds = codeTakeoverIds;
    transferLedgerDirty.set(row.operationId, update);
  }
  if (transferLedgerDirty.size) transferLedgerWrite = transferLedgerWriter.enqueue(extensionContext);
  // The writer coalesces snapshots, but a stale row rejects only its own waiters.
  try { await transferLedgerWrite; }
  catch (error) { throw update?.error || error; }
  if (update?.error) throw update.error;
}

function transferRequestKey(method, params) {
  const localPath = String((method === "upload.files" ? params.localBase || params.localPath : params.localPath || params.localBase)
    || params.workspacePath || "").trim().replace(/[\\/]+/g, "/");
  const boundTarget = params.projectBinding !== undefined ? resolveProjectBoundUpload(localPath, { ...params, server: params.server || params.source }) : undefined;
  const protectedSftp = method === "upload.files" && uploadCreateOnlyRequested(params)
    ? boundTarget || resolveUploadSftp(localPath, params) : undefined;
  const protectedTarget = protectedSftp ? {
    ...createOnlyUploadTarget(params, localPath, protectedSftp), server: remoteResourceServer(protectedSftp), root: protectedSftp.remotePath,
  } : undefined;
  const identity = {
    method,
    ...(protectedTarget ? { createOnly: true, protectedTarget } : {}),
    ...(params.projectBinding !== undefined ? { projectBound: true } : {}),
    ...(boundTarget ? { boundTarget: { host: boundTarget.host, port: boundTarget.port,
      username: boundTarget.username, remotePath: boundTarget.remotePath, sshBinding: boundTarget.sshBinding,
      taskObservationSocket: boundTarget.taskObservationSocket } } : {}),
    localPath: process.platform === "win32" ? localPath.toLowerCase() : localPath,
    remotePath: String(params.remotePath || "").trim(),
    targetId: params.targetId || params.serverId || "",
    host: params.host || "",
    server: params.server && { id: params.server.id, name: params.server.name, host: params.server.host, remotePath: params.server.remotePath, port: params.server.port, username: params.server.username },
    source: params.source && { id: params.source.id, host: params.source.host, remotePath: params.source.remotePath, port: params.source.port, username: params.source.projectBoundTarget === true ? (params.source.user || params.source.username || "") : params.source.username,
      ...(params.source.projectBoundTarget === true ? { projectBoundTarget: true, taskObservationRoot: params.source.taskObservationRoot, taskObservationSocket: params.source.taskObservationSocket, sshBinding: params.source.sshBinding } : {}) },
    destination: params.destination && { id: params.destination.id, host: params.destination.host, remotePath: params.destination.remotePath, port: params.destination.port, username: params.destination.projectBoundTarget === true ? (params.destination.user || params.destination.username || "") : params.destination.username,
      ...(params.destination.projectBoundTarget === true ? { projectBoundTarget: true, taskObservationRoot: params.destination.taskObservationRoot, taskObservationSocket: params.destination.taskObservationSocket, sshBinding: params.destination.sshBinding } : {}) },
    target: params.target && { id: params.target.id, host: params.target.host, remotePath: params.target.remotePath, port: params.target.port, username: params.target.username },
  };
  return crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}


function uploadCreateOnlyRequested(params) {
  if (params.createOnly !== undefined && typeof params.createOnly !== "boolean")
    throw createOnlyUploadError("CREATE_ONLY_INVALID", "createOnly 必须为布尔值。", { notStarted: true });
  return params.createOnly === true;
}

function createOnlyUploadError(code, message, data = {}) {
  const error = new Error(message);
  error.code = code;
  error.apiData = { ...data, code, retryable: false };
  return error;
}

function createOnlyUploadTarget(params, localBase, sftp, targets = uploadFileTargets(params, localBase)) {
  if (!uploadCreateOnlyRequested(params)) return undefined;
  if (!Array.isArray(params.files) || params.files.length !== 1 || params.manifest != null || targets.length !== 1 ||
      targets[0].manifest || !sftp?.host || typeof sftp.remotePath !== "string" || sftp.remotePath === "/" ||
      !sftp.remotePath.startsWith("/") || path.posix.normalize(sftp.remotePath) !== sftp.remotePath || /[\\\x00-\x1f]/.test(sftp.remotePath))
    throw createOnlyUploadError("CREATE_ONLY_INVALID", "防覆盖上传仅支持一个明确的本地文件和一个远端文件。", { notStarted: true });
  const { localPath, relativePath } = targets[0];
  if (!path.isAbsolute(localPath) || !path.isAbsolute(localBase))
    throw createOnlyUploadError("CREATE_ONLY_INVALID", "防覆盖上传需要绝对本机文件位置。", { notStarted: true });
  const relative = path.relative(localBase, localPath);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ||
      path.relative(localBase, fs.realpathSync(localBase)) || path.relative(localPath, fs.realpathSync(localPath)) ||
      !fs.lstatSync(localPath).isFile())
    throw createOnlyUploadError("CREATE_ONLY_INVALID", "防覆盖上传源须为工作区内无路径重定向的单个普通文件。", { notStarted: true });
  return { localPath: path.resolve(localPath), relativePath };
}

function createOnlyUploadDetail(target, sftp) {
  return "仅在目标不存在时创建；禁止覆盖且不回退到普通上传。\n" +
    target.localPath + " → " + path.posix.join(sftp.remotePath, target.relativePath);
}

function createOnlyUploadIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

async function sealCreateOnlyUploadSource(file) {
  const stat = await fs.promises.lstat(file.fullPath);
  if (!stat.isFile() || stat.size !== file.size ||
      path.relative(file.fullPath, await fs.promises.realpath(file.fullPath)))
    throw createOnlyUploadError("CREATE_ONLY_SOURCE_CHANGED", "确认后的上传源已变化。", { notStarted: true });
  const handle = await fs.promises.open(file.fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const id = createOnlyUploadIdentity(stat);
    if (createOnlyUploadIdentity(await handle.stat()) !== id) throw createOnlyUploadError("CREATE_ONLY_SOURCE_CHANGED", "上传源身份已变化。", { notStarted: true });
    const hash = crypto.createHash("sha256");
    const chunkSize = 1024 * 1024, chunkDigests = [];
    let bytes = 0;
    while (bytes < stat.size) {
      const block = Buffer.allocUnsafe(Math.min(chunkSize, stat.size - bytes));
      for (let offset = 0; offset < block.length;) {
        const read = (await handle.read(block, offset, block.length - offset, bytes + offset)).bytesRead;
        if (!read) throw createOnlyUploadError("CREATE_ONLY_SOURCE_CHANGED", "上传源读取不足。", { notStarted: true });
        offset += read;
      }
      hash.update(block);
      chunkDigests.push(crypto.createHash("sha256").update(block).digest("hex"));
      bytes += block.length;
    }
    if (bytes !== stat.size || createOnlyUploadIdentity(await handle.stat()) !== id ||
        createOnlyUploadIdentity(await fs.promises.lstat(file.fullPath)) !== id ||
        path.relative(file.fullPath, await fs.promises.realpath(file.fullPath)))
      throw createOnlyUploadError("CREATE_ONLY_SOURCE_CHANGED", "上传源在固定内容时发生变化。", { notStarted: true });
    return { handle, stat, sha256: hash.digest("hex"), chunkSize, chunkDigests };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function verifiedCreateOnlyReceiverCode() {
  let source;
  try { source = fs.readFileSync(path.join(__dirname, "staged-tar-receive.py"), "utf8"); }
  catch { throw createOnlyUploadError("CREATE_ONLY_UNSUPPORTED", "当前 SimpleSFTP 未提供防覆盖接收器。", { notStarted: true }); }
  if (!/^def receive_create_only[ \t]*\(/m.test(source))
    throw createOnlyUploadError("CREATE_ONLY_UNSUPPORTED", "当前 SimpleSFTP 未提供防覆盖专用接收入口。", { notStarted: true });
  return require("node:zlib").deflateSync(Buffer.from(source, "utf8")).toString("base64");
}

function createOnlyReceiverCommand(request, receiverCode = verifiedCreateOnlyReceiverCode()) {
  const body = Buffer.from(JSON.stringify(request), "utf8");
  if (body.length > 65536) throw createOnlyUploadError("CREATE_ONLY_INVALID", "防覆盖上传清单超出上限。", { notStarted: true });
  const payload = require("node:zlib").deflateRawSync(body).toString("base64");
  // The module's ordinary __main__ dispatch is deliberately never executed.
  const loader = [
    "import base64,json,sys,zlib",
    "scope={'__name__':'simple_sftp_create_only'}",
    "code=zlib.decompress(base64.b64decode(sys.argv[1]))",
    "exec(compile(code,'simple_sftp_create_only','exec'),scope)",
    "entry=scope.get('receive_create_only')",
    "if not callable(entry): raise SystemExit('CREATE_ONLY_UNSUPPORTED')",
    "request=json.loads(zlib.decompress(base64.b64decode(sys.argv[2]),-15))",
    "entry(request['root'],request,sys.stdin.buffer)",
  ].join("\n");
  return "python3 -c " + shellQuote(loader) + " " + shellQuote(receiverCode) + " " + shellQuote(payload);
}

function createOnlyUploadReceipt(lines, request, sshCode) {
  const committed = "SIMPLE_CREATE_ONLY_COMMITTED ", refused = "SIMPLE_CREATE_ONLY_REFUSED ";
  const identity = { operationId: request.operationId, operationInstanceId: request.operationInstanceId,
    generation: request.generation, ...request.createOnlyManifest.entries[0] };
  const matches = (candidate, fields) => candidate && Object.keys(candidate).length === fields && Object.keys(identity).every(key => candidate[key] === identity[key]);
  const receipts = lines.filter(line => line.startsWith(committed) || line.startsWith(refused));
  if (receipts.length === 1) {
    const accepted = receipts[0].startsWith(committed);
    let value;
    try { value = JSON.parse(receipts[0].slice(accepted ? committed.length : refused.length)); } catch { /* No proof. */ }
    if (matches(value, 6) && accepted && sshCode === 0) return identity;
    if (matches(value, 7) && !accepted && Number.isInteger(sshCode) && sshCode > 0 && sshCode !== 255 &&
        ["CREATE_ONLY_TARGET_EXISTS", "CREATE_ONLY_UNSUPPORTED"].includes(value.code))
      throw createOnlyUploadError(value.code, "远端已明确拒绝防覆盖上传，未公布目标文件。", { notPublished: true, createOnlyRefusal: { ...identity, code: value.code } });
  }
  throw createOnlyUploadError("CREATE_ONLY_OUTCOME_UNKNOWN", "防覆盖上传未取得可核实的终态，保留原操作并核查，不自动重发。", { settlementUnknown: true });
}

function createOnlyUploadGeneration(operationId, operationInstanceId) {
  return transferScope64(JSON.stringify(["upload.files:create-only", operationId, operationInstanceId]));
}

function recordCreateOnlyUploadResult(request, proof, kind) {
  const row = transferOperationLedger.get(request.operationId);
  if (!row || row.operationInstanceId !== request.operationInstanceId || row.origin?.createOnly !== true ||
      row.transferScope?.createOnly !== true || row.outcomeUnknown || row.status === "settled")
    throw createOnlyUploadError("CREATE_ONLY_OUTCOME_UNKNOWN", "防覆盖上传的原结算身份已变化，不自动重发。", { settlementUnknown: true });
  row.recovery = { kind, proof };
}

function publishedTransferMethodOptions() {
  try { verifiedCreateOnlyReceiverCode(); }
  catch { return API_METHOD_CAPABILITIES; }
  return { ...API_METHOD_CAPABILITIES, "upload.files": { ...API_METHOD_CAPABILITIES["upload.files"], createOnly: 1 } };
}

function fpsyncTransferScope(method, params) {
  if (!["sync.serverToServerFpsync", "sync.serverToServerBatch"].includes(method) && !(method === "sync.serverToServer" && params.deleteOnly !== true)) return undefined;
  const source = directSyncTarget(params.source, "来源"), destination = directSyncTarget(params.destination, "目标");
  const paths = params.directory === true || method === "sync.serverToServer" ? [directSyncRelativePath(params.relativePath)]
    : [...new Set((Array.isArray(params.relativePaths) ? params.relativePaths : []).map(directSyncRelativePath))];
  if (!paths.length || paths.length > 5000) throw new Error("批量同步需要 1–5000 个项目内文件路径。");
  const server = target => remoteResourceServer(target);
  return { stage: [server(destination), path.posix.normalize(destination.remotePath), stagedLogicalKey(destination.remotePath, [], params)],
    resources: [source, destination].flatMap((target, index) => paths.map(relative => ({ server: server(target),
      path: path.posix.join(target.remotePath, relative), ...(index === 0 ? { access: "read" } : {}) }))) };
}

// Explicit uploads have no shared staging slot: bind admission to the exact
// destination files, while retaining the legacy broad guard for old receipts.
function uploadFileTargets(params, localBase) {
  const targets = (Array.isArray(params.files) ? params.files : []).map(item => {
    const raw = typeof item === "string" ? item : String(item && (item.localPath || item.path) || "");
    const localPath = resolveUploadFilePath(raw, localBase);
    const relativePath = toPosixPath(sanitizeRelativeUploadPath(typeof item === "string" ? path.basename(localPath) : (item.remoteName || item.relativePath || path.basename(localPath))));
    return { localPath, relativePath };
  });
  if (params.manifest) targets.push({ manifest: true, relativePath: "runtime_manifest.json" });
  const seen = new Map();
  for (const target of targets) {
    const source = target.manifest ? "生成的 runtime_manifest.json" : target.localPath;
    if (seen.has(target.relativePath))
      throw new Error(`上传目标冲突：${target.relativePath}（来源：${seen.get(target.relativePath)}；${source}）`);
    seen.set(target.relativePath, source);
  }
  return targets;
}

function uploadFilesTransferScope(method, params, target) {
  if (method !== "upload.files") return undefined;
  const localBase = resolveLocalWorkspacePath(params.localBase || params.localPath, "上传指定文件");
  const sftp = target || resolveUploadSftp(localBase, params);
  const targets = uploadFileTargets(params, localBase);
  const protectedTarget = createOnlyUploadTarget(params, localBase, sftp, targets);
  return uploadFilesScopeForPaths(sftp, targets.map(item => item.relativePath), protectedTarget);
}
function uploadFilesScopeForPaths(sftp, paths, protectedTarget) {
  const root = path.posix.normalize(String(sftp?.remotePath || ""));
  if (!sftp?.host || !root.startsWith("/")) return undefined;
  const unique = [...new Set(paths)].sort();
  if (!unique.length) return undefined;
  const server = remoteResourceServer(sftp);
  return { stage: [server, root, "upload-files:" + crypto.createHash("sha256").update(JSON.stringify(unique)).digest("hex")],
    resources: unique.map(file => ({ server, path: path.posix.join(root, file) })),
    ...(protectedTarget ? { createOnly: true, source: protectedTarget.localPath, target: protectedTarget.relativePath } : {}) };
}

function workspaceUploadTransferScope(params, origin, operationId) {
  if (!origin?.host || !origin.remotePath) return undefined;
  const root = path.posix.normalize(origin.remotePath), server = remoteResourceServer(origin);
  if (!root.startsWith("/") || root === "/") return undefined;
  // An explicit managed scope bounds old-file checks. The manifest itself
  // and both state files are shared, even between disjoint selections.
  const scoped = params.managedScopedManifest === true && Array.isArray(params.managedScopePaths);
  const manifest = (params.transientManifest === true || scoped) && getManagedManifest(params.manifest);
  const paths = manifest ? Object.keys(manifest).map(file => {
    const relative = sanitizeRelativeUploadPath(file);
    if (!isSafeRemoteManagedPath(relative)) throw new Error("不安全的受管理代码路径：" + relative);
    return relative;
  }) : [];
  if (manifest && params.transientManifest !== true) {
    for (const item of params.managedScopePaths) {
      if (!isSafeRemoteManagedPath(item) || sanitizeRelativeUploadPath(item) !== item)
        throw new Error("代码同步范围无效。");
      paths.push(item);
    }
    paths.push("simple_cluster/code_sync_manifest.json", "simple_cluster/code_sync_state.json", "zlk_cluster/code_sync_manifest.json");
  }
  const targets = paths.length ? [...new Set(paths)].sort().map(file => path.posix.join(root, file)) : [root];
  return { stage: [server, root, "workspace:" + operationId], resources: targets.map(target => ({ server, path: target })) };
}

function disjointTransferScopes(left, right, shareSourceReads) {
  const valid = scope => scope && Array.isArray(scope.stage) && scope.stage.length === 3
    && scope.stage.every(value => typeof value === "string" && value.length > 0)
    && Array.isArray(scope.resources) && scope.resources.length > 0 && scope.resources.every(item => item
      && typeof item.server === "string" && item.server && typeof item.path === "string"
      && item.path.startsWith("/") && item.path !== "/" && path.posix.normalize(item.path) === item.path);
  if (!valid(left) || !valid(right) || JSON.stringify(left.stage) === JSON.stringify(right.stage)) return false;
  // Filtered inventory holds the project root; only its selected paths are read.
  const filteredRead = resource => resource.access === "read" && resource.codeScope;
  if (left.resources.some(filteredRead) || right.resources.some(filteredRead)) {
    const asTarget = resource => ({ ...resource, target: resource.path });
    return !resourceTargetsConflict(left.resources.map(asTarget), right.resources.map(asTarget));
  }
  const groups = new Map();
  for (const resource of right.resources) {
    // Only the incoming copy's source can share the old reader. Keep every
    // destination (including the same path on another Worker) in the index.
    if (shareSourceReads && resource.access === "read") continue;
    if (!groups.has(resource.server)) groups.set(resource.server, new Set());
    groups.get(resource.server).add(resource.path);
  }
  const sorted = new Map([...groups].map(([server, paths]) => [server, [...paths].sort()]));
  return !left.resources.some(resource => {
    const paths = groups.get(resource.server);
    if (!paths) return false;
    let parent = resource.path;
    while (parent !== "/") {
      if (paths.has(parent)) return true;
      parent = path.posix.dirname(parent);
    }
    const prefix = resource.path + "/", ordered = sorted.get(resource.server);
    let low = 0, high = ordered.length;
    while (low < high) { const middle = (low + high) >>> 1; if (ordered[middle] < prefix) low = middle + 1; else high = middle; }
    return ordered[low]?.startsWith(prefix) === true;
  });
}

function unresolvedEndpointOverlap(oldScope, oldOrigin, newScope, newOrigin, oldRecovery) {
  const entries = origin => Array.isArray(origin?.targets) ? origin.targets : origin ? [origin] : [];
  const oldTargets = [...entries(oldOrigin), oldRecovery?.params?.source, oldRecovery?.params?.destination, oldRecovery?.params?.server].filter(Boolean);
  const newTargets = entries(newOrigin);
  if (!newTargets.some(target => target?.sshBinding) || !oldScope?.resources || !newScope?.resources) return undefined;
  const boundServers = new Set(oldTargets.filter(target => target?.sshBinding)
    .map(target => remoteResourceServer(target)));
  const currentBoundServers = new Set(newTargets.filter(target => target?.sshBinding).map(target => remoteResourceServer(target)));
  const projectKey = value => {
    const raw = String(value || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[a-z]:\//i.test(raw) ? raw.toLowerCase() : raw;
  };
  const oldProject = projectKey(oldOrigin?.localPath || oldOrigin?.consumerRoot || oldOrigin?.projectBinding?.localRoot
    || oldRecovery?.params?.projectBinding?.localRoot || oldRecovery?.params?.consumerRoot || oldRecovery?.params?.localPath);
  const newProject = projectKey(newOrigin?.localPath || newOrigin?.consumerRoot || newOrigin?.projectBinding?.localRoot);
  const sameProject = Boolean(oldProject && newProject && oldProject === newProject);
  const rawEndpoint = target => {
    const host = String(target?.sshBinding?.alias || target?.host || "").trim().toLowerCase();
    const port = normalizeSshPort(target?.sshBinding?.requestedPort || target?.port, 22);
    return host ? `${host}:${port}` : "";
  };
  for (const old of oldScope.resources) {
    if (boundServers.has(old.server) || typeof old.path !== "string") continue;
    for (const current of newScope.resources) {
      if (!currentBoundServers.has(current.server) || typeof current.path !== "string") continue;
      if (old.access === "read" && current.access === "read") continue;
      if (!(old.path === current.path || old.path.startsWith(current.path + "/") || current.path.startsWith(old.path + "/"))) continue;
      const prior = oldTargets.filter(target => target.host && remoteResourceServer(target) === old.server);
      const next = newTargets.filter(target => target.sshBinding && remoteResourceServer(target) === current.server);
      const sameRawEndpoint = prior.some(left => next.some(right => rawEndpoint(left) && rawEndpoint(left) === rawEndpoint(right)));
      if (sameProject || sameRawEndpoint) return old;
    }
  }
  return undefined;
}

// Older receipts may lack per-file scopes but still bind the actual remote
// roots. Those roots remain the narrowest known conflicting range until the
// old operation is settled or its existing code-upload takeover is authorized.
function retainedTransferScope(row) {
  if (row.transferScope) return row.transferScope;
  const readSource = READ_ONLY_SETTLEMENT_METHODS.includes(row.recoveryContext?.method) ? row.recoveryContext?.params?.source : undefined;
  if (!row.origin && !readSource) return undefined;
  if (!row.remoteMutation && !readSource && !["upload.workspace", "sync.serverToServer", "sync.serverToServerFpsync"].includes(row.origin?.method)) return undefined;
  const candidates = readSource ? [readSource] : Array.isArray(row.origin?.targets) ? row.origin.targets : [row.origin];
  if (!candidates.length) return undefined;
  const resources = candidates.map(target => {
    const raw = String(target?.remotePath || "");
    const root = path.posix.normalize(raw);
    if (!target?.host || !root.startsWith("/") || root === "/" || /[\\\x00-\x1f]/.test(raw)) return undefined;
    return { server: remoteResourceServer(target), path: root };
  });
  // A multi-target receipt is only scoped when every target is identifiable.
  if (resources.some(resource => !resource)) return undefined;
  return { stage: [resources[0].server, resources[0].path, "retained:" + row.operationId], resources };
}

function codeTakeoverManifest(manifest) {
  const managed = getManagedManifest(manifest);
  if (!managed) throw new Error("代码覆盖清单无效。");
  const entries = Object.keys(managed).sort().map(file => {
    const relative = sanitizeRelativeUploadPath(file);
    if (relative !== file || !isSafeRemoteManagedPath(relative)) throw new Error("代码覆盖路径无效：" + file);
    return [relative, managed[file]];
  });
  if (!entries.length) throw new Error("代码覆盖清单为空。");
  return entries;
}

async function confirmCodeTakeover(params = {}) {
  loadTransferOperationLedger();
  const manifest = codeTakeoverManifest(params.manifest);
  const requested = Array.isArray(params.records) ? params.records : [];
  if (!requested.length) throw new Error("缺少待确认的旧代码上传。");
  const records = new Map();
  for (const item of requested) {
    const row = transferOperationLedger.get(String(item?.operationId || ""));
    if (!row || row.status === "settled" || row.origin?.method !== "upload.workspace"
        || row.origin?.kind !== "simpleexperiment-code" || !row.origin.targetId || !row.origin.localPath
        || !row.origin.host || !row.origin.remotePath || row.operationInstanceId !== item.operationInstanceId
        || row.startedAt !== item.startedAt)
      throw new Error("待确认的旧上传身份或目标已变化，未批准覆盖。");
    if ([row.operationId, row.operationInstanceId, row.startedAt, row.origin.targetId, row.origin.localPath, row.origin.host, row.origin.remotePath]
        .some(value => /[\x00-\x1f\x7f]/.test(String(value))) || !row.origin.remotePath.startsWith("/")
        || row.origin.remotePath === "/" || path.posix.normalize(row.origin.remotePath) !== row.origin.remotePath)
      throw new Error("待确认的旧上传目标无效，未批准覆盖。");
    records.set(row.operationId, JSON.stringify([row.operationInstanceId, row.startedAt, row.origin]));
  }
  const detail = [...records.keys()].flatMap(id => {
    const row = transferOperationLedger.get(id), origin = row.origin;
    return [`旧操作 ${id}｜实例 ${row.operationInstanceId}｜开始 ${row.startedAt || "未知"}`,
      `本机 ${origin.localPath}｜目标 ${origin.targetId} ${origin.projectBoundTarget ? (origin.username || "SSH 配置用户") + "@" : ""}${origin.host}:${origin.port} ${origin.remotePath}`,
      ...(origin.sshBinding ? [`有效服务器 ${origin.sshBinding.user}@${origin.sshBinding.hostname}:${origin.sshBinding.port}｜认证来源：本机 OpenSSH 配置（${[...new Set(origin.sshBinding.authentication.map(([key]) => key))].join("、") || "默认"}）`] : []),
      ...manifest.map(([file]) => "  " + JSON.stringify(path.posix.join(origin.remotePath, file)))];
  }).join("\n");
  const answer = await vscode.window.showWarningMessage("旧代码上传尚未确认退出，是否覆盖所列文件？",
    { modal: true, detail: detail + "\n覆盖不代表旧执行器已经退出或代码已就绪。" }, "覆盖并继续", "取消");
  currentApiRequestContext()?.signal?.throwIfAborted();
  currentApiRequestContext()?.assertCurrent?.();
  if (extensionDeactivating) throw new Error("SimpleSFTP 正在停用，未批准覆盖。");
  if (answer !== "覆盖并继续") return { ok: true, approved: false };
  for (const [id, binding] of records) {
    const row = transferOperationLedger.get(id);
    if (!row || row.status === "settled" || JSON.stringify([row.operationInstanceId, row.startedAt, row.origin]) !== binding)
      throw new Error("确认期间旧上传身份已变化，未批准覆盖。");
  }
  for (const [previousToken, previous] of codeTakeoverApprovals) {
    for (const id of records.keys()) previous.records.delete(id);
    if (!previous.records.size) codeTakeoverApprovals.delete(previousToken);
  }
  const token = crypto.randomUUID();
  codeTakeoverApprovals.set(token, { manifest: JSON.stringify(manifest), records });
  return { ok: true, approved: true, token };
}

function validatedCodeTakeover(params, origin) {
  if (params._codeTakeover === undefined) return { ids: [], keys: [], owners: [] };
  if (origin?.kind !== "simpleexperiment-code" || params.transientManifest !== true
      || !params.manifest || typeof params.manifest !== "object" || Array.isArray(params.manifest)
      || !Array.isArray(params._codeTakeover) || !params._codeTakeover.length)
    throw new Error("代码覆盖范围或身份无效，未启动上传。");
  loadTransferOperationLedger();
  const ids = [], keys = [], owners = [], localKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const approval = codeTakeoverApprovals.get(String(params._codeTakeoverApproval || ""));
  const manifest = JSON.stringify(codeTakeoverManifest(params.manifest));
  for (const item of params._codeTakeover) {
    const row = transferOperationLedger.get(String(item?.operationId || ""));
    if (!row || row.status === "settled" || !row.operationInstanceId || row.operationInstanceId !== item.operationInstanceId
        || row.startedAt !== item.startedAt || ids.includes(row.operationId) || row.origin?.kind !== "simpleexperiment-code"
        || !origin.targetId || row.origin.targetId !== origin.targetId
        || row.origin.method !== "upload.workspace" || localKey(row.origin.localPath) !== localKey(origin.localPath)
        || String(row.origin.host).toLowerCase() !== String(origin.host).toLowerCase()
        || Number(row.origin.port) !== Number(origin.port) || row.origin.remotePath !== origin.remotePath
        || ((origin.projectBoundTarget || row.origin.projectBoundTarget)
          && (origin.projectBoundTarget !== row.origin.projectBoundTarget || row.origin.username !== origin.username
            || JSON.stringify(row.origin.sshBinding) !== JSON.stringify(origin.sshBinding))))
      throw new Error("旧代码上传身份或目标已变化，未启动覆盖。");
    const at = Date.parse(row.startedAt), now = Date.now(), age = now - at;
    if (!(Number.isFinite(at) && at > 0 && at <= now && age > 3 * 60 * 60 * 1000)
        && (!approval || approval.manifest !== manifest || approval.records.get(row.operationId) !== JSON.stringify([row.operationInstanceId, row.startedAt, row.origin])))
      throw new Error("旧代码上传未取得本轮覆盖确认，未启动上传。");
    const rowKeys = row.resourceLeaseKeys || [];
    if (!Array.isArray(rowKeys) || rowKeys.some(key => !hostOperationLease.validPendingTransferKey(row.operationId, key)))
      throw new Error("旧代码上传资源身份无效，未启动覆盖。");
    ids.push(row.operationId); keys.push(...rowKeys);
    owners.push({ operationId: row.operationId, instanceId: row.operationInstanceId });
  }
  if (approval) {
    for (const id of ids) approval.records.delete(id);
    if (!approval.records.size) codeTakeoverApprovals.delete(String(params._codeTakeoverApproval));
  }
  return { ids, keys, owners };
}

function transferStartConflict(rows, { requestKey: targetKey, remoteMutation, recoveryContext, transferScope, origin }, codeTakeoverIds) {
  // Independent metadata reads can coexist with an older unknown reader;
  // both receipts retain their own identity and path protection.
  const metadataMethods = ["sync.projectInventory", "sync.projectTree", "sync.projectFileStats"];
  const concurrentMetadataRead = (row) => remoteMutation === false && row.remoteMutation === false
    && metadataMethods.includes(recoveryContext?.method) && row.recoveryContext?.method === recoveryContext.method;
  const blocker = [...rows].find((row) => {
    if (codeTakeoverIds.includes(row.operationId) || row.status === "settled" && (row.persisted !== false || row.recovery?.kind === "not-started")
        && !row.resourceLeaseKeys?.length || concurrentMetadataRead(row)) return false;
    const retained = retainedTransferScope(row);
    const remoteReadOnly = scope => scope?.readOnly === true && Array.isArray(scope.resources) && scope.resources.length > 0
      && scope.resources.every(resource => resource?.access === "read");
    if (remoteMutation === false && row.remoteMutation === false && remoteReadOnly(transferScope) && remoteReadOnly(retained)) return false;
    const shareSourceReads = recoveryContext?.method === "sync.serverToServerFpsync"
      && row.remoteMutation === false && remoteReadOnly(retained);
    // A receipt without a usable range is not a new global lock. Preserve the
    // original request-key fence for retries of that exact operation below.
    return Boolean(unresolvedEndpointOverlap(retained, row.origin, transferScope, origin, row.recoveryContext)) ||
      (row.requestKey === targetKey || retained && transferScope) && !disjointTransferScopes(retained, transferScope, shareSourceReads);
  });
  if (blocker) {
    const unresolved = unresolvedEndpointOverlap(retainedTransferScope(blocker), blocker.origin, transferScope, origin, blocker.recoveryContext);
    const error = new Error(unresolved
      ? `未确认的旧请求：传输 ${blocker.operationId} 的 ${unresolved.server} ${unresolved.path} 与本次范围重叠；旧端点未解析，无法证明独立。请核实原传输结束后重试。`
      : `未确认的旧请求 ${blocker.operationId}：传输目标与本次范围重叠或尚未核实，未启动并发传输。`);
    // A path conflict alone is not an instruction to cancel its owner.
    const retained = retainedTransferScope(blocker);
    const sameResources = !retained && !transferScope || retained?.resources?.length > 0
      && JSON.stringify(retained.resources) === JSON.stringify(transferScope?.resources);
    error.apiData = { blockedOperationId: blocker.operationId, operationInstanceId: blocker.operationInstanceId, notStarted: true,
      ...(sameResources && !unresolved && blocker.requestKey === targetKey ? { blockedRequestKey: targetKey } : {}) };
    return error;
  }
}

async function beginTransferOperation(operationId, requestedInstanceId, remoteMutation, requestKey, recoveryContext, transferScope, origin, codeTakeoverIds = []) {
  if (extensionDeactivating) throw new Error("SimpleSFTP 正在停用，未启动新传输。");
  loadTransferOperationLedger();
  pruneTransferOperationLedger();
  const id = String(operationId || "").trim();
  const instanceId = currentTransferApiInstanceId();
  if (!id || !instanceId) throw new Error("SimpleSFTP 传输身份尚未就绪，未启动传输。");
  if (requestedInstanceId && requestedInstanceId !== instanceId)
    throw new Error("SimpleSFTP 实例已变化，未启动旧身份传输。");
  if (transferOperationLedger.has(id)) throw new Error("SimpleSFTP 请求身份已使用，未重复启动传输。");
  const targetKey = /^[a-f0-9]{64}$/i.test(String(requestKey || "")) ? String(requestKey).toLowerCase() : transferRequestKey("unknown", {});
  const row = { operationId: id, operationInstanceId: instanceId, requestKey: targetKey, recoveryContext, transferScope, origin, status: "running", startedAt: new Date().toISOString(), settledAt: "", cancelRequestedAt: "", reason: "", remoteMutation: remoteMutation === true, requestDone: false, outcomeUnknown: false, persisted: false, settling: false };
  const blocker = transferStartConflict(transferOperationLedger.values(), row, codeTakeoverIds);
  if (blocker) throw blocker;
  transferOperationLedger.set(id, row);
  const start = persistTransferOperationLedger(row, { codeTakeoverIds });
  const draft = transferLedgerDirty.get(id)?.text;
  try { await start; row.persisted = true; }
  catch (error) {
    // No business work was dispatched. Never flush the original running draft
    // on the next unrelated write, or settle a different host's operation.
    let conflict = error.code === "TRANSFER_LEDGER_CONFLICT", startReceiptPending = false;
    if (!conflict && draft && transferOperationLedger.get(id) === row) {
      row.status = "settled"; row.requestDone = true; row.settledAt = new Date().toISOString();
      row.reason = "传输开始回执保存失败，未启动传输。";
      row.recovery = { kind: "not-started" };
      try { await persistTransferOperationLedger(row, { failedStart: draft }); }
      catch (failure) {
        // A storage failure leaves only the terminal correction queued.
        conflict = failure.code === "TRANSFER_LEDGER_CONFLICT";
        startReceiptPending = !conflict;
      }
    }
    if (conflict && transferOperationLedger.get(id) === row) {
      transferOperationLedger.delete(id);
      transferLedgerSeen.delete(id);
    }
    // The failed write may also have waiters for an already dispatched job.
    // Its failure is not evidence that those jobs never started.
    const rejection = Object.assign(new Error(error.message, { cause: error }), error);
    rejection.apiData = { ...error.apiData, notStarted: true, ...(startReceiptPending ? { startReceiptPending } : {}) };
    throw rejection;
  }
}

function transferOperationResourceCount(operationId) {
  return activeTransferResources.get(operationId)?.size || 0;
}

async function settleTransferOperation(row) {
  if (!row || !row.requestDone || row.status === "settled" || row.outcomeUnknown || row.settling ||
      row.resourceLeaseKeys?.length || transferOperationResourceCount(row.operationId) > 0) return;
  const hasLiveController = [...activeTransfers.values()].some((transfer) => transfer.operationId === row.operationId);
  const hasLiveUpload = activeUploadOperations.has(row.operationId);
  if (hasLiveController || hasLiveUpload) return;
  row.settling = true;
  row.status = "settled";
  row.settledAt = new Date().toISOString();
  row.persisted = false;
  try {
    await persistTransferOperationLedger(row);
    row.persisted = true;
  } catch (error) {
    row.status = "outcomeUnknown";
    row.settledAt = "";
    row.reason = "settlement receipt persistence failed";
    row.outcomeUnknown = true;
    await persistTransferOperationLedger(row).catch(() => undefined);
    throw error;
  } finally { row.settling = false; }
}

async function finishTransferOperation(operationId) {
  const row = transferOperationLedger.get(operationId);
  if (!row || row.status === "settled") return;
  row.requestDone = true;
  if (row.status !== "cancelling" && !row.outcomeUnknown && transferOperationResourceCount(operationId) > 0) row.status = "draining";
  await persistTransferOperationLedger(row);
  row.persisted = true;
  await settleTransferOperation(row);
}

function markTransferOperationUnknown(operationId, reason) {
  const row = transferOperationLedger.get(operationId);
  if (!row || row.status === "settled") return;
  row.outcomeUnknown = true;
  row.status = "outcomeUnknown";
  row.reason = String(reason || "transfer process exit could not confirm remote settlement");
  void persistTransferOperationLedger(row).catch(() => undefined);
}

function trackTransferResource(resource, operationId = transferContext.getStore()?.operationId, remoteMutation) {
  const id = String(operationId || "").trim();
  if (!id || !resource || typeof resource.once !== "function") return;
  let resources = activeTransferResources.get(id);
  if (!resources) activeTransferResources.set(id, resources = new Set());
  if (resources.has(resource)) return;
  resources.add(resource);
  resource.once("close", (code, signal) => {
    resources.delete(resource);
    if (!resources.size) activeTransferResources.delete(id);
    const row = transferOperationLedger.get(id);
    if ((remoteMutation ?? row?.remoteMutation) && (code === null || code === undefined || signal || code === 255))
      markTransferOperationUnknown(id, `process closed without authoritative remote exit status (${signal || code})`);
    void maybeSettleTransferOperation(id);
  });
}

async function maybeSettleTransferOperation(operationId) {
  const row = transferOperationLedger.get(operationId);
  if (!row) return;
  try { await settleTransferOperation(row); } catch { /* Keep outcome unknown and fail closed. */ }
}

async function listTransferOperationState(options = {}) {
  let ledgerError = false;
  const priorWrite = transferLedgerWrite;
  await priorWrite.catch(() => { ledgerError = true; });
  const stored = loadTransferOperationLedger();
  if (transferLedgerWrite !== priorWrite) await transferLedgerWrite.catch(() => { ledgerError = true; });
  const saved = options.includeScopes === true ? stored : undefined;
  let scopeComplete = options.includeScopes === true && !ledgerError && Array.isArray(saved) && saved.every(row => row && typeof row === "object" && !Array.isArray(row));
  let leases = [];
  if (options.includeScopes === true && ([...transferOperationLedger.values()].some(row => row.resourceLeaseKeys?.length)
      || Array.isArray(saved) && saved.some(row => Array.isArray(row?.resourceLeaseKeys) && row.resourceLeaseKeys.length))) try {
    const state = await hostOperationLease.inspect(); if (!Array.isArray(state?.records)) throw new Error("RESOURCE_STATE_UNKNOWN"); leases = state.records;
  }
  catch { scopeComplete = false; }
  const pendingScopes = options.includeScopes !== true ? [] : [...transferOperationLedger.values()].filter(row =>
    !(row.status === "settled" && row.persisted && !row.resourceLeaseKeys?.length)).flatMap(row => {
      const keys = row.resourceLeaseKeys || [];
      if (keys.some(key => !hostOperationLease.validPendingTransferKey(row.operationId, key)))
        return [{ operationId: row.operationId, resources: undefined, origin: row.origin }];
      const declared = retainedTransferScope(row);
      if (declared?.resources?.length) return [{ operationId: row.operationId, resources: declared.resources, origin: row.origin }];
      const records = keys.map(key => hostOperationLease.validPendingTransferKey(row.operationId, key)
        ? leases.find(lease => lease.pendingTransfer === true && lease.leaseId === key) : undefined);
      if (row.requestDone === true && keys.length && records.every(lease => lease && Array.isArray(lease.resources) && lease.resources.length
          && lease.resources.every(resource => typeof resource?.server === "string" && resource.server))) {
        const resources = records.flatMap(lease => lease.resources).filter(resource => resource.server !== "local")
          .map(resource => ({ server: resource.server, path: resource.target,
            ...(resource.access === "read" ? { access: "read", ...(resource.codeScope ? { codeScope: resource.codeScope } : {}) } : {}) }));
        return resources.length ? [{ operationId: row.operationId, resources, origin: row.origin }] : [];
      }
      return [{ operationId: row.operationId, resources: undefined, origin: row.origin }];
    });
  if (Array.isArray(saved)) for (const row of saved) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    // 另一窗口可能更新同一实例；内存里的终态不能覆盖持久化的未结算范围。
    if (typeof row.operationId === "string" && typeof row.operationInstanceId === "string"
        && row.status === "settled" && (row.resourceLeaseKeys === undefined || Array.isArray(row.resourceLeaseKeys) && !row.resourceLeaseKeys.length)) continue;
    const keys = row.resourceLeaseKeys;
    const invalidKeys = keys !== undefined && (!Array.isArray(keys) || keys.some(key =>
      typeof row.operationId !== "string" || !hostOperationLease.validPendingTransferKey(row.operationId, key)));
    pendingScopes.push({ operationId: typeof row.operationId === "string" ? row.operationId : "未知",
      resources: invalidKeys ? undefined : retainedTransferScope(row)?.resources, origin: row.origin });
  }
  if (options.includeScopes === true) for (const operation of activeUploadOperations.values()) {
    if (!transferOperationLedger.has(operation.id))
      pendingScopes.push({ operationId: operation.id, resources: undefined, origin: operation.origin });
  }
  const rows = [...transferOperationLedger.values()].map((row) => ({
    operationId: row.operationId, operationInstanceId: row.operationInstanceId, requestKey: row.requestKey,
    status: row.status === "settled" && row.resourceLeaseKeys?.length ? "outcomeUnknown" : row.status,
    startedAt: row.startedAt, settledAt: row.settledAt || undefined,
    reason: row.status === "settled" && row.resourceLeaseKeys?.length ? "执行退出已记录，资源登记仍待核实。" : row.reason || undefined,
    recovery: row.recovery, origin: row.origin,
    childCount: transferOperationResourceCount(row.operationId),
  }));
  return {
    instanceId: currentTransferApiInstanceId(),
    scopeProjectionVersion: 1, scopeComplete, pendingScopes,
    operations: [...activeUploadOperations.values(), ...rows.filter((row) => row.status !== "settled").map((row) => ({ id: row.operationId, ...row }))],
    settledOperations: rows.filter((row) => row.status === "settled" && row.settledAt && transferOperationLedger.get(row.operationId)?.persisted),
  };
}

async function reconcileTransferOperation(params = {}) {
  loadTransferOperationLedger();
  const operationId = String(params.operationId || "");
  const request = JSON.stringify([params.operationInstanceId, params.consumerRoot, params.requestKey, params.retryMethod, params.retryParams]);
  const existing = transferRecoveries.get(operationId);
  if (existing) return existing.request === request ? existing.work : { ok: true, operationId, status: "identityMismatch", settled: false, reason: "原传输核实请求身份不匹配" };
  if (transferRecoveries.size >= 8) throw new Error("TRANSFER_RECONCILIATION_BUSY");
  const work = reconcileTransferOperationCore(params);
  const running = { request, work };
  transferRecoveries.set(operationId, running);
  try { return await work; } finally { if (transferRecoveries.get(operationId) === running) transferRecoveries.delete(operationId); }
}

// retryIdentity binds the endpoints, not the file list. Only use a narrower
// guard when the original pending lease independently confirms every path.
async function fpsyncExitGuard(row, source, destination) {
  const roots = [source, destination].map(target => ({ server: remoteResourceServer(target),
    project: target.remotePath, target: target.remotePath }));
  const scope = row.transferScope;
  if (row.recoveryContext?.method !== "sync.serverToServerFpsync" || row.resourceLeaseKeys?.length !== 1
      || !scope || !row.remoteMutation) return { resources: roots };
  const state = transferRecoveryTestHooks?.inspect ? await transferRecoveryTestHooks.inspect() : await hostOperationLease.inspect();
  const leases = state.records.filter(item => item.leaseId === row.resourceLeaseKeys[0]);
  if (!leases.length) return { resources: roots };
  const [lease] = leases;
  const count = scope.resources?.length / 2;
  if (leases.length !== 1 || !lease.pendingTransfer || lease.pendingCleanup || lease.pluginId !== "simple-local.simple-sftp"
      || String(lease.processId) !== row.operationInstanceId.split(":")[0]
      || scope.stage?.[0] !== roots[1].server || scope.stage[1] !== roots[1].project || !scope.stage[2]
      || !Array.isArray(scope.resources) || !Number.isInteger(count) || !count || lease.resources.length !== count * 2)
    throw new Error("TRANSFER_SCOPE_MISMATCH");
  const resources = scope.resources.map((item, index) => {
    const reading = index < count, root = roots[reading ? 0 : 1], held = lease.resources[index];
    const relative = directSyncRelativePath(path.posix.relative(roots[0].project, scope.resources[index % count].path));
    const target = path.posix.join(root.project, relative);
    if (item.path !== target || held.target !== target || held.project !== root.project
        || item.server !== root.server || held.server !== root.server || held.codeScope
        || item.access !== (reading ? "read" : undefined) || held.access !== item.access)
      throw new Error("TRANSFER_SCOPE_MISMATCH");
    return { ...root, target, ...(held.endpointResolved === true ? { endpointResolved: true } : {}) };
  });
  return { resources, consumerRoot: lease.consumerRoot };
}

async function uploadExitGuard(row) {
  const origin = row.origin, endpoints = origin.targets || [origin];
  if (!row.remoteMutation || row.resourceLeaseKeys?.length !== 1 || endpoints.length !== 1
      || !Array.isArray(row.transferScope?.resources) || !row.transferScope.resources.length)
    throw new Error("UPLOAD_SCOPE_UNAVAILABLE");
  const endpoint = endpoints[0];
  // Earlier API receipts copied request fields, which can differ from the SSH target.
  if (origin.targets && !origin.resolvedUploadTarget && !(endpoint.projectBoundTarget && endpoint.sshBinding))
    throw new Error("UPLOAD_ENDPOINT_UNKNOWN");
  if (!endpoint.username || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535)
    throw new Error("UPLOAD_ENDPOINT_UNKNOWN");
  const target = directSyncTarget({ host: endpoint.host, port: endpoint.port, username: endpoint.username,
    privateKeyPath: "", remotePath: endpoint.remotePath }, "原上传目标");
  if (endpoint.sshBinding) {
    target.sshBinding = boundSshIdentity(endpoint.sshBinding, target.host, target.username, target.port);
  } else {
    if (endpoint.projectBoundTarget) throw new Error("UPLOAD_ENDPOINT_UNKNOWN");
    target.sshBinding = await resolveBranchPeerBinding({ host: target.host, user: target.username, port: target.port });
    if (target.sshBinding.hostname !== target.host || target.sshBinding.user !== target.username
        || target.sshBinding.port !== target.port) throw new Error("SSH_BINDING_CHANGED");
  }
  const relative = row.transferScope.resources.map(r => directSyncRelativePath(path.posix.relative(target.remotePath, r.path)));
  const scope = uploadFilesScopeForPaths(target, relative);
  if (!require("node:util").isDeepStrictEqual(scope, row.transferScope)) throw new Error("UPLOAD_SCOPE_MISMATCH");
  const state = transferRecoveryTestHooks?.inspect ? await transferRecoveryTestHooks.inspect() : await hostOperationLease.inspect();
  const leases = state.records.filter(item => item.leaseId === row.resourceLeaseKeys[0]);
  const [lease] = leases;
  if (leases.length !== 1 || lease.pendingTransfer !== true || lease.pendingCleanup || lease.pluginId !== "simple-local.simple-sftp"
      || lease.actionType !== "上传指定文件" || String(lease.processId) !== row.operationInstanceId.split(":")[0]
      || !lease.consumerRoot || lease.consumerRoot !== (origin.localPath || origin.consumerRoot))
    throw new Error("UPLOAD_LEASE_MISMATCH");
  const expected = new Set(scope.resources.map(r => r.path));
  for (const r of lease.resources) {
    if (r.server === "local" && r.access === "read") continue;
    if (r.server !== scope.stage[0] || r.project !== target.remotePath || r.access || !expected.delete(r.target))
      throw new Error("UPLOAD_LEASE_MISMATCH");
  }
  if (expected.size) throw new Error("UPLOAD_LEASE_MISMATCH");
  return { target, guard: { resources: lease.resources, consumerRoot: lease.consumerRoot } };
}

async function reconcileTransferOperationCore(params) {
  await transferLedgerWrite.catch(() => undefined);
  const operationId = String(params.operationId || ""), row = transferOperationLedger.get(operationId);
  let blocker;
  const receipt = (status, reason) => ({ ok: true, operationId, operationInstanceId: row?.operationInstanceId || "",
    instanceId: currentTransferApiInstanceId(), status, settled: status === "settled", reason, ...(blocker ? { blocker } : {}) });
  if (!row) return receipt("notFound", "缺少原始传输身份");
  const upload = row.origin?.method === "upload.files";
  if (upload && (params.retryMethod !== undefined || params.retryParams !== undefined))
    return receipt("identityMismatch", "核实上传只接受原操作身份，不接受重试参数");
  if (!params.operationInstanceId || params.operationInstanceId !== row.operationInstanceId) return receipt("identityMismatch", "旧传输实例不匹配");
  if (params.requestKey !== undefined && params.requestKey !== row.requestKey)
    return receipt("identityMismatch", "原传输请求身份不匹配");
  if (params.retryMethod !== undefined && row.recoveryContext?.method && params.retryMethod !== row.recoveryContext.method)
    return receipt("identityMismatch", "原传输协议不匹配");
  if (params.retryMethod !== undefined && !row.recoveryContext?.method && params.retryParams === undefined)
    return receipt("identityMismatch", "无法核实提供的原传输协议");
  if (params.retryParams !== undefined) {
    try {
      const method = String(params.retryMethod || row.recoveryContext?.method || ""), identity = retryIdentity(params.retryParams);
      if (!method || ![clientRequestKey(method, identity), simpleExperimentRequestKey(method, identity), transferRequestKey(method, identity)].includes(row.requestKey))
        return receipt("identityMismatch", "原传输目标不匹配");
    } catch { return receipt("identityMismatch", "原传输目标不匹配"); }
  }
  if (params.consumerRoot !== undefined) {
    const savedRoot = row.origin?.localPath || row.origin?.consumerRoot || row.recoveryContext?.params?.projectBinding?.localRoot
      || row.recoveryContext?.params?.consumerRoot || row.recoveryContext?.params?.localPath;
    const normalized = value => process.platform === "win32" ? path.win32.normalize(String(value || "")).toLowerCase() : path.resolve(String(value || ""));
    if (!savedRoot || !params.consumerRoot) return receipt("outcomeUnknown", "原传输项目身份未知，未查询或结算。");
    if (normalized(savedRoot) !== normalized(params.consumerRoot))
      return receipt("identityMismatch", "原传输不属于当前项目，未查询或结算。");
  }
  if ((row.resourceLeaseKeys || []).some(key => !hostOperationLease.validPendingTransferKey(operationId, key)))
    return receipt("identityMismatch", "传输资源登记身份不匹配，保留原范围");
  const hasLocalWork = () => transferOperationResourceCount(operationId) > 0 || activeUploadOperations.has(operationId)
    || [...activeTransfers.values()].some(transfer => transfer.operationId === operationId)
    || (row.operationInstanceId === currentTransferApiInstanceId() && !row.requestDone);
  if (row.origin?.createOnly === true || row.transferScope?.createOnly === true) {
    // The generic upload probe can verify process exit, not create-only publication.
    if (hasLocalWork() || row.status !== "settled" || !row.persisted || row.resourceLeaseKeys?.length)
      return receipt("outcomeUnknown", "防覆盖上传尚无已保存的专用终态，保留原范围，不重发。");
    const { kind, proof } = row.recovery || {};
    if (!proof || proof.operationId !== row.operationId || proof.operationInstanceId !== row.operationInstanceId ||
        proof.generation !== createOnlyUploadGeneration(row.operationId, row.operationInstanceId) ||
        !row.transferScope?.createOnly || proof.path !== row.transferScope.target ||
        !Number.isSafeInteger(proof.size) || proof.size < 0 || !/^[0-9a-f]{64}$/.test(proof.sha256))
      return receipt("outcomeUnknown", "缺少可核对的防覆盖专用回执；不使用普通退出探针或重新上传。");
    if (kind === "create-only-committed") return { ...receipt("settled"), createOnly: true, createOnlyReceipt: proof };
    if (kind === "create-only-refused" && ["CREATE_ONLY_TARGET_EXISTS", "CREATE_ONLY_UNSUPPORTED"].includes(proof.code))
      return { ...receipt("settled"), createOnly: true, createOnlyRefusal: proof };
    return receipt("outcomeUnknown", "防覆盖上传结果未经核实，不重发。");
  }
  const readKey = row.resourceLeaseKeys?.[0];
  const keyAvailable = key => ![...transferOperationLedger.values()].some(other => other !== row && other.resourceLeaseKeys?.includes(key));
  const uniqueReadKey = () => row.resourceLeaseKeys.length === 1 && row.resourceLeaseKeys[0] === readKey
    && keyAvailable(readKey);
  const recheckRead = !readKey && row.status === "settled" && row.recovery?.kind === "verified-read-transfer-exit"
    && row.recovery.originalOutcome === "outcomeUnknown" && row.recovery.proofs?.length === 0
    && params.requestKey && params.requestKey === row.requestKey && !row.origin?.consumerRoot
    && row.origin?.method === "sync.projectInventory" && row.remoteMutation === false;
  const signal = currentApiRequestContext()?.signal;
  const localProof = transferRecoveryTestHooks?.localProof || localTransferExitProof;
  const settleReadReservation = async () => {
    const manager = transferRecoveryTestHooks?.settleExitedInventory ? transferRecoveryTestHooks : hostOperationLease;
    return manager.settleExitedInventory(readKey, row, async () => {
      await localProof(row.operationInstanceId, false);
      signal?.throwIfAborted();
      if (hasLocalWork() || transferOperationLedger.get(operationId) !== row
          || (readKey ? !uniqueReadKey() : row.resourceLeaseKeys.length !== 0))
        throw new Error("TRANSFER_IDENTITY_CHANGED");
    }, keyAvailable);
  };
  const releaseVerifiedKeys = async () => {
    for (const key of [...(row.resourceLeaseKeys || [])]) {
      if (transferRecoveryTestHooks?.resolvePendingTransfer) await transferRecoveryTestHooks.resolvePendingTransfer(key, operationId);
      else await hostOperationLease.resolvePendingTransfer(key, operationId);
      row.resourceLeaseKeys = row.resourceLeaseKeys.filter(value => value !== key);
      row.persisted = false;
      await persistTransferOperationLedger(row);
      row.persisted = true;
    }
  };
  if (row.status === "settled" && !row.persisted && row.recovery?.kind === "verified-writer-exit") {
    try { await persistTransferOperationLedger(row); row.persisted = true; }
    catch (error) { return receipt("outcomeUnknown", "资源结算回执尚未保存：" + String(error?.message || error)); }
  }
  if (row.status === "settled" && row.persisted && !recheckRead) {
    if (hasLocalWork()) return receipt("outcomeUnknown", "旧传输本地请求/进程尚未退出");
    // An old inventory could acquire a read key after its parent upload had
    // settled. Never apply this to a writer or change the upload's outcome.
    if (upload && readKey && !row.recovery && params.consumerRoot && row.origin.consumerRoot
        && !row.origin.localPath && row.remoteMutation === true && uniqueReadKey()
        && row.operationInstanceId !== currentTransferApiInstanceId()) {
      try {
        signal?.throwIfAborted();
        await localProof(row.operationInstanceId, false);
        if (await settleReadReservation() !== true) return receipt("outcomeUnknown", "后续清单读取未确认退出");
        const previousKeys = row.resourceLeaseKeys;
        row.resourceLeaseKeys = [];
        row.persisted = false;
        try {
          await persistTransferOperationLedger(row);
          row.persisted = true;
        } catch (error) {
          row.resourceLeaseKeys = previousKeys;
          throw error;
        }
        return receipt("settled");
      } catch (error) { return receipt("outcomeUnknown", String(error?.message || error).slice(0, 200)); }
    }
    if (row.resourceLeaseKeys?.length && (row.recovery?.kind !== "verified-writer-exit"
      || !Array.isArray(row.recovery.proofs) || row.recovery.proofs.length !== (upload ? 1 : 2)
      || (upload && row.recovery.proofs[0]?.protocol !== "upload-tar-v1")
      || row.recovery.proofs.some(proof => !Number.isSafeInteger(proof?.inspectedProcesses) || proof.inspectedProcesses < 0
        || !Number.isSafeInteger(proof?.inspectedLocks) || proof.inspectedLocks < 0)))
      return receipt("outcomeUnknown", "终态回执缺少完整的远端退出核实，保留原范围");
    try { await releaseVerifiedKeys(); } catch (error) { return receipt("outcomeUnknown", "退出已核实，资源登记仍待结算：" + String(error?.message || error)); }
    return receipt("settled");
  }
  if (hasLocalWork()) return receipt("outcomeUnknown", "旧传输本地请求/进程尚未退出");
  const method = upload ? "upload.files" : String(params.retryMethod || row.recoveryContext?.method || "");
  if (!upload && method !== "sync.serverToServerFpsync" && !READ_ONLY_SETTLEMENT_METHODS.includes(method)) return receipt("outcomeUnknown", "该传输协议尚不支持自动核实退出");
  let identity, source, destination, uploadGuard;
  if (upload) {
    try {
      const original = await uploadExitGuard(row);
      destination = original.target;
      uploadGuard = original.guard;
    } catch (error) { return receipt("outcomeUnknown", String(error.message).slice(0, 200)); }
  } else try {
    identity = retryIdentity(params.retryParams || row.recoveryContext?.params || {});
    if ((params.requestKey || row.requestKey) !== row.requestKey || ![clientRequestKey(method, identity), simpleExperimentRequestKey(method, identity), transferRequestKey(method, identity)].includes(row.requestKey))
      return receipt("identityMismatch", "重试目标与旧传输身份不匹配");
    if (row.recoveryContext && JSON.stringify(row.recoveryContext) !== JSON.stringify({ method, params: identity })) {
      // Older receipts did not retain the local consumer root. Their request
      // key was already checked above; only accept the old shape when no
      // project-bound endpoint or binding is involved.
      const { consumerRoot: _consumerRoot, ...legacyIdentity } = identity;
      const legacy = !identity.projectBinding && !identity.source?.projectBoundTarget && !identity.destination?.projectBoundTarget
        && row.recoveryContext.params?.consumerRoot === undefined
        && JSON.stringify(row.recoveryContext) === JSON.stringify({ method, params: legacyIdentity });
      if (!legacy) return receipt("identityMismatch", "持久化传输目标不匹配");
    }
    if (method === "sync.serverToServerFpsync") {
      source = directSyncTarget(identity.source, "旧传输来源", true);
      destination = directSyncTarget(identity.destination, "旧传输目标", true);
    }
    const retryTargets = method === "sync.serverToServerFpsync" ? [source, destination]
      : identity.projectBinding ? [resolveProjectBoundUpload(identity.localPath, { ...identity, server: identity.server || identity.source })] : [];
    await Promise.all(retryTargets.filter(target => target.sshBinding).map(target => assertBoundSshIdentity(target.sshBinding)));
  } catch { return receipt("identityMismatch", "无法证明旧传输的来源和目标"); }
  const commitExitProof = async (kind, proofs, releasedReadKey) => {
    if (hasLocalWork() || transferOperationLedger.get(operationId) !== row) throw new Error("TRANSFER_IDENTITY_CHANGED");
    const previousKeys = row.resourceLeaseKeys;
    if (releasedReadKey) {
      if (previousKeys.length !== 1 || previousKeys[0] !== releasedReadKey) throw new Error("TRANSFER_IDENTITY_CHANGED");
      // The paired registry check has already completed under the admission lock.
      row.resourceLeaseKeys = [];
    }
    row.status = "settled"; row.settledAt = new Date().toISOString(); row.persisted = false;
    row.recovery = { kind, verifiedAt: row.settledAt, originalOutcome: "outcomeUnknown", proofs };
    try {
      await persistTransferOperationLedger(row);
      row.persisted = true;
      row.outcomeUnknown = false;
    } catch {
      if (releasedReadKey) row.resourceLeaseKeys = previousKeys;
      row.status = "outcomeUnknown"; row.settledAt = ""; row.persisted = false; row.outcomeUnknown = true; row.recovery = undefined;
      await persistTransferOperationLedger(row).catch(() => undefined);
      throw new Error("EXIT_RECEIPT_PERSISTENCE_FAILED");
    }
    if (kind === "verified-writer-exit") {
      try { await releaseVerifiedKeys(); } catch (error) { return receipt("outcomeUnknown", "退出已核实，资源登记仍待结算：" + String(error?.message || error)); }
    }
    return receipt("settled");
  };
  if (READ_ONLY_SETTLEMENT_METHODS.includes(method)) {
    if (row.remoteMutation !== false) return receipt("outcomeUnknown", "旧请求无法确认为只读下载，保留退出保护");
    // Early server-only inventories had no local consumer. A scoped client
    // cannot adopt one. Standalone reconciliation must name the original key.
    const standaloneInventory = method === "sync.projectInventory" && params.consumerRoot === undefined && row.origin?.consumerRoot === undefined
      && identity.consumerRoot === undefined && !identity.localPath && !row.origin?.localPath && !identity.projectBinding
      && params.requestKey && params.requestKey === row.requestKey && params.retryParams === undefined
      && params.retryMethod === undefined && (row.status === "outcomeUnknown" || recheckRead)
      && row.operationInstanceId !== currentTransferApiInstanceId()
      && identity.source?.projectBoundTarget === true && identity.source.taskObservationRoot === identity.source.remotePath;
    if (recheckRead && !standaloneInventory) return receipt("outcomeUnknown", "原项目清单绑定无法核实。");
    const managedCode = readKey && isManagedCodeInventory(row);
    if (readKey || standaloneInventory) {
      const source = identity.source, target = row.origin?.targets?.[0], scope = row.transferScope;
      if (method !== "sync.projectInventory" || row.origin?.method !== method || row.recoveryContext?.method !== method
          || (!standaloneInventory && (!params.consumerRoot || !row.origin.consumerRoot || row.origin.consumerRoot !== identity.consumerRoot))
          || (row.origin.localPath && path.resolve(row.origin.localPath).toLowerCase() !== path.resolve(row.origin.consumerRoot).toLowerCase())
          || (readKey && !uniqueReadKey())
          || row.origin.targets?.length !== 1 || !source?.id || target?.id !== source.id || target.host !== source.host
          || target.username !== (source.username ?? source.user) || Number(target.port) !== Number(source.port || 22)
          || !source.remotePath || target.remotePath !== source.remotePath || (scope?.readOnly !== true && !managedCode)
          || !Array.isArray(scope.resources) || !scope.resources.length
          || !scope.resources.every(resource => resource?.access === "read" && resource.server === remoteResourceServer(source)
            && typeof resource.path === "string" && path.posix.normalize(resource.path) === resource.path
            && (resource.path === source.remotePath || resource.path.startsWith(source.remotePath + "/"))))
        return receipt("outcomeUnknown", "无法核实原项目清单的只读范围及唯一资源登记，保留目标范围");
    }
    // A project inventory can outlive its host in the reservation ledger.
    // Only its own old generation, bound endpoint and original read set are eligible.
    try {
      let readProof = readKey ? { releasedReadKey: readKey } : undefined;
      signal?.throwIfAborted();
      const current = row.operationInstanceId === currentTransferApiInstanceId();
      await localProof(row.operationInstanceId, current);
      if (standaloneInventory || (readKey && !current && (identity.source.projectBoundTarget === true || managedCode) && row.status === "outcomeUnknown")) {
        const target = row.origin.targets[0];
        if (identity.source.projectBoundTarget === true) {
          boundSshIdentity(identity.source.sshBinding, target.host, target.username, Number(target.port));
          if (target.projectBoundTarget !== true || JSON.stringify(target.sshBinding) !== JSON.stringify(identity.source.sshBinding))
            return receipt("outcomeUnknown", "原清单的服务器绑定或读取身份不一致，保留登记");
        }
        if (JSON.stringify(row.transferScope.stage) !== JSON.stringify(["file-operation", target.remotePath, operationId]))
          return receipt("outcomeUnknown", "原清单的服务器绑定或读取身份不一致，保留登记");
        const proof = await settleReadReservation();
        if (standaloneInventory && !readKey) {
          if (proof !== "no-key" && !hostOperationLease.validPendingTransferKey(operationId, proof?.releasedReadKey))
            return receipt("outcomeUnknown", "未能核实原清单读取登记");
          readProof = proof === "no-key" ? undefined : proof;
        } else if (standaloneInventory && proof === "no-registration") readProof = { absentReadKey: readKey };
        else if (proof !== true)
          return receipt("outcomeUnknown", "未能核实原清单读取已退出，保留登记");
      } else {
        if (readKey) {
          const manager = transferRecoveryTestHooks?.assertPendingTransferReleased ? transferRecoveryTestHooks : hostOperationLease;
          const released = await manager.assertPendingTransferReleased(readKey, row);
          if (released !== true) return receipt("outcomeUnknown", "未确认原清单读取资源已释放");
        }
        await localProof(row.operationInstanceId, current);
      }
      signal?.throwIfAborted();
      if (recheckRead) {
        if (readProof) {
          const previous = row.recovery;
          row.recovery = { ...previous, proofs: [readProof] };
          try { await persistTransferOperationLedger(row); }
          catch (error) { row.recovery = previous; throw error; }
        }
        return receipt("settled");
      }
      return await commitExitProof("verified-read-transfer-exit", readProof ? [readProof] : [], readKey);
    } catch (error) { return receipt("outcomeUnknown", String(error?.message || error).slice(0, 200)); }
  }
  let handle;
  try {
    signal?.throwIfAborted();
    const guard = uploadGuard || await fpsyncExitGuard(row, source, destination);
    handle = transferRecoveryTestHooks?.acquire
      ? await transferRecoveryTestHooks.acquire(guard.resources)
      : await hostOperationLease.acquire({ pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + destination.remotePath,
        hostProjectPath: destination.remotePath, actionType: "transfer-reconcile", actionLabel: "核实旧传输退出", ...guard,
        settlementKeys: row.resourceLeaseKeys || [] });
    await handle.assertHeld();
    await localProof(row.operationInstanceId, row.operationInstanceId === currentTransferApiInstanceId());
    const proofs = [];
    const protocol = upload ? "upload-tar-v1" : "staged-tar-v1";
    for (const target of upload ? [destination] : [source, destination]) {
      signal?.throwIfAborted();
      const text = await runRemoteBatchSsh(target, settlementProbeCommand(target.remotePath, shellQuote, protocol), [], 20000,
        { remoteMutation: false, exitProbe: true, stage: "旧传输退出核实" });
      if (String(text).length > 4096) throw new Error("INVALID_REMOTE_EXIT_PROOF");
      const proof = JSON.parse(text);
      if (proof.idle === false && proof.reason === "REMOTE_TRANSFER_STILL_ACTIVE") {
        const detail = proof.blocker;
        const role = target === source ? "source" : "destination";
        if (Number.isSafeInteger(detail?.pid) && detail.pid > 0 && detail.pid <= 2147483647
            && typeof detail.name === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(detail.name)
            && typeof detail.state === "string" && /^[RSDTtKWPI]$/.test(detail.state)
            && ["target-root", "unscoped"].includes(detail.scope))
          blocker = { role, pid: detail.pid, name: detail.name, state: detail.state, scope: detail.scope };
        const description = blocker ? ` pid=${blocker.pid} ${blocker.name} state=${blocker.state} scope=${blocker.scope}` : "";
        throw new Error(`REMOTE_TRANSFER_STILL_ACTIVE ${role}:${target.host}${description}`);
      }
      if (proof.idle !== true || proof.root !== target.remotePath || (upload && proof.protocol !== protocol) || !Number.isSafeInteger(proof.inspectedProcesses)
          || proof.inspectedProcesses < 0 || proof.inspectedProcesses > 8192 || !Number.isSafeInteger(proof.inspectedLocks)
          || proof.inspectedLocks < 0 || (!upload && proof.inspectedLocks > 32)) throw new Error(proof.reason || "INVALID_REMOTE_EXIT_PROOF");
      const external = proof.unobservedExternalSessions;
      if (external !== undefined && (!Array.isArray(external) || external.length > 32 || external.some(item =>
          !Number.isSafeInteger(item?.pid) || item.pid <= 0 || item.pid > 2147483647 || item.name !== "sftp-server"
          || item.scope !== "external-session-uninspectable") || (external.length && proof.protocol !== protocol)))
        throw new Error("INVALID_REMOTE_EXIT_PROOF");
      proofs.push({ inspectedProcesses: proof.inspectedProcesses, inspectedLocks: proof.inspectedLocks, ...(upload ? { protocol } : {}),
        ...(external?.length ? { protocol: proof.protocol, unobservedExternalSessions: external.map(({ pid, name, scope }) => ({ pid, name, scope })) } : {}) });
    }
    // The probes themselves use SSH. Check again only after both have closed.
    await localProof(row.operationInstanceId, row.operationInstanceId === currentTransferApiInstanceId());
    await handle.assertHeld();
    signal?.throwIfAborted();
    return await commitExitProof("verified-writer-exit", proofs);
  } catch (error) {
    return receipt("outcomeUnknown", String(error?.message || error).slice(0, 200));
  } finally { await handle?.release().catch(() => undefined); }
}

function transferTimeoutMs(sftp, options = {}) { return 120000; }

function uploadProgressCancellable(options = {}) {
  if (options && typeof options.cancellable === "boolean") return options.cancellable;
  return vscode.workspace.getConfiguration("simpleSftp").get("uploadCancellable", true) !== false;
}

function runUploadWithProgress(options, title, operation) {
  const execute = async (progress, token) => {
    const parent = transferContext.getStore();
    const controller = createTransferController({ id: nextTransferId(title), operation: title, localPath: options.localPath || "", remotePath: options.sftp?.remotePath || "", host: options.sftp?.host || "", observeOnlyIdle: true });
    controller.operationId = options._operationId || parent?.operationId || controller.id;
    controller.uploadFilesScope = parent?.uploadFilesScope;
    controller.taskObservationRequired = options._taskObservationRequired === true || parent?.taskObservationRequired === true;
    controller.codeTakeoverKeys = parent?.codeTakeoverKeys;
    controller.codeTakeoverOwners = parent?.codeTakeoverOwners;
    controller.resourceOrigin = parent?.resourceOrigin || (options.sftp ? { localPath: options.localPath || "", host: options.sftp.host,
      port: options.sftp.port, remotePath: options.sftp.remotePath, username: options.sftp.username || "" } : undefined);
    const stalled = controller.onProgress?.(snapshot => { if (snapshot.stalled) progress?.report?.({ message: "暂未观察到新增写入，仍在查询实际文件；可手动取消" }); });
    const cancellation = token?.onCancellationRequested?.(() => controller.cancel("用户取消"));
    try {
      if (controller.status === "cancelled") throw new Error("传输已取消");
      const result = await transferContext.run(controller, () => operation(token, progress));
      if (controller.status === "cancelled") throw new Error("传输已取消，执行结果待确认"); return result;
    } finally { cancellation?.dispose(); stalled?.dispose(); controller.dispose(); }
  };
  if (options.apiMode) return execute({ report() {} }, undefined);
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: uploadProgressCancellable(options) }, execute);
}

async function confirmTransferPath({ localPath, sftp, operation, detail, options = {} }) {
  const key = transferPathConfirmationKey(localPath, sftp);
  const remembered = extensionContext && extensionContext.globalState
    ? extensionContext.globalState.get(PATH_CONFIRMATIONS_STATE, [])
    : [];
  if (options.createOnly !== true && !options.requireTargetPreview && Array.isArray(remembered) && remembered.includes(key)) return true;
  const preview = createTransferPreview({ localPath, sftp, operation, detail });

  if (options && options.apiMode) {
    const requires = [];
    if (options.confirm !== true) requires.push("confirm");
    if (options.pathConfirmed !== true) requires.push("pathConfirmed");
    if (requires.length) throw confirmationRequired({ ...preview, requires });
    return true;
  }

  const currentLocation = (() => {
    try { return workspaceLocationForFolder(getWorkspaceFolderForFile(localPath) || getPrimaryWorkspaceFolder()); } catch { return null; }
  })();
  const currentUriMatches = currentLocation && currentLocation.remote && (() => {
    const relative = path.win32.relative(currentLocation.hostPath, path.win32.normalize(String(localPath || "")));
    return relative === "" || (!relative.startsWith(`..${path.win32.sep}`) && relative !== ".." && !path.win32.isAbsolute(relative));
  })();
  const waiting = transferContext.getStore();
  waiting?.pause();
  let answer;
  try { answer = await vscode.window.showWarningMessage(
    [
      "【SimpleSFTP 文件位置确认】",
      "",
      `操作：${preview.operation}`,
      `本地宿主位置：${preview.localPath}`,
      `远端预期位置：${preview.remotePath}`,
      `服务器：${preview.username}${preview.username ? "@" : ""}${preview.host}:${preview.port}`,
      currentUriMatches ? `远程工作区 URI：${currentLocation.editorUri}` : "",
      preview.detail ? `文件范围：${preview.detail}` : "",
      "",
      "请确认本地宿主位置和远端预期位置均正确后再继续。",
    ].filter(Boolean).join("\n"), { modal: true }, "仅本次继续",
    ...(options.createOnly === true ? ["取消"] : ["此后该路径不再提醒", "取消"])); } finally { waiting?.resume(); }
  if (answer === "此后该路径不再提醒" && options.createOnly !== true) {
    if (extensionContext && extensionContext.globalState) {
      const next = [...new Set([...(Array.isArray(remembered) ? remembered : []), key])].slice(-100);
      await extensionContext.globalState.update(PATH_CONFIRMATIONS_STATE, next);
    }
    return true;
  }
  if (answer === "仅本次继续") return true;
  throw new Error("用户取消了 SimpleSFTP 文件位置确认。");
}

function createTransferPreview({ localPath, sftp, operation, detail }) {
  return {
    operation: operation || "文件传输",
    detail: detail || "",
    localPath: String(localPath || ""),
    remotePath: String(sftp && sftp.remotePath || ""),
    host: String(sftp && sftp.host || ""),
    port: normalizeSshPort(sftp && sftp.port, 22),
    username: String(sftp && sftp.username || ""),
  };
}

async function agentLifecycle(options = {}) {
  const protocol = require("./agent-lifecycle.js");
  const payload = protocol.agentPayload(options);
  const sftp = apiTransferSftp(options);
  if (!sftp.host) throw new Error("AGENT_TRANSPORT_REQUIRED");
  if (!["inspect", "inspectWindow"].includes(payload.action) && (options.confirm !== true || options.pathConfirmed !== true))
    throw confirmationRequired({ method: "agents.lifecycle", target: { host: sftp.host, port: sftp.port, user: sftp.username },
      payload: { ...payload, agentToken: undefined }, requires: ["confirm", "pathConfirmed"] });
  if (payload.expectedWindow) {
    const window = payload.expectedWindow;
    const binding = sftp.sshBinding;
    await options.assertCurrent?.();
    const current = await protocol.runAgentRemote(getSshArgs(sftp, protocol.agentRemoteCommand()), { ...payload, action: "inspectWindow", expectedWindow: undefined });
    await options.assertCurrent?.();
    if (current?.ok !== true) throw new Error(`AGENT_WINDOW_INSPECTION_FAILED: ${current?.error || "无法核实窗口"}`);
    const same = current.window && ["server", "session", "windowId", "windowName"].every(key => current.window[key] === window[key]);
    const proof = same && current.bound ? "当前记录已核实该窗口。" : "窗口归属未自动核实或已变化，请核对精确窗口。";
    const detail = `服务器：${binding?.user || sftp.username || "SSH 默认用户"}@${binding?.hostname || sftp.host}:${binding?.port || sftp.port}\n项目：${payload.projectDir}\nAgent：${payload.installDir}\n状态：${payload.stateDir || "自动项目状态目录"}\n窗口：${window.session}:${window.windowName} ${window.windowId}（tmux server ${window.server}）\n${proof}`;
    if (await vscode.window.showWarningMessage("确认选择 Agent 窗口？", { modal: true, detail }, "仅关闭此窗口") !== "仅关闭此窗口")
      throw new Error("AGENT_WINDOW_SELECTION_CANCELLED: 未操作远端窗口");
    await options.assertCurrent?.();
  }
  if (!["inspect", "inspectWindow"].includes(payload.action)) {
    await options.beforeAgentMutation?.();
    await options.assertCurrent?.();
  }
  return protocol.runAgentRemote(getSshArgs(sftp, protocol.agentRemoteCommand(payload)), payload);
}

function acceptCleanupCall(method, params) {
  return new Promise((resolve, reject) => {
    let accepted = false;
    const controller = apiRouteController.getStore();
    const completion = Promise.resolve().then(() => cleanupFileApi[method](params, receipt => { accepted = true; resolve(receipt); })).then(async result => {
      if (!accepted) resolve(result);
      else if (result?.state === "waiting") await cleanupFileApi.recordExecutionError(params,
        { code: result.reason || "CLEANUP_WAITING", message: "清理尚未启动，请查询状态后继续。" }).catch(error => console.error("清理状态记录失败", error));
    }, async error => {
      if (!accepted) reject(error);
      else await cleanupFileApi.recordExecutionError(params, error).catch(recordError => console.error("清理失败且状态记录失败", error, recordError));
    });
    if (controller) controller.cleanupBackground = completion;
  });
}

function acceptDirectCleanup(params, invoke = deleteProjectPath) {
  return new Promise((resolve, reject) => {
    let accepted = false;
    const controller = apiRouteController.getStore();
    const completion = Promise.resolve().then(() => invoke(params, receipt => { accepted = true; resolve(receipt); })).then(result => {
      if (!accepted) resolve(result);
    }, async error => {
      if (!accepted) reject(error);
      else await cleanupFileApi.recordExecutionError({ token: params.cleanupToken, digest: params.cleanupDigest, consumerRoot: params.consumerRoot, index: 0 }, error)
        .catch(recordError => console.error("后台清理失败且状态记录失败", error, recordError));
    });
    if (controller) controller.cleanupBackground = completion;
  });
}

async function requestBranchCleanupReview(params) {
  const requests = params?.requests;
  const references = params?.references === undefined ? [] : params.references;
  if (!Array.isArray(requests) || !Array.isArray(references) || references.length > 2 || !requests.length && !references.length
      || references.some(item => !item || !["local", "github"].includes(item.kind) || typeof item.repository !== "string" || !item.repository
        || typeof item.ref !== "string" || !item.ref.startsWith("refs/heads/")
        || !(item.kind === "local" ? /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i : /^[a-f0-9]{40}$/i).test(String(item.oid || "")))
      || new Set(references.map(item => item.kind)).size !== references.length
      || new Set(requests.map(item => item?.token)).size !== requests.length)
    cleanupFail("INVALID_REQUEST");
  const frozenReferences = references.map(item => ({ kind: item.kind, repository: item.repository, ref: item.ref, oid: item.oid }));
  const apiContext = currentApiRequestContext();
  const assertCurrent = () => { apiContext?.signal?.throwIfAborted(); apiContext?.assertCurrent?.(); };
  const rows = [], reviewArtifacts = new Map(), preRejected = [], absent = [];
  for (const item of requests) {
    assertCurrent();
    try {
    const row = await cleanupFileApi.read(item.token, item.consumerRoot, item.digest);
    if (row.digest !== item.digest || row.confirmations !== 0 || row.authorizationMode !== "confirmed_paths"
      || row.action !== "delete" || Date.now() > row.expiresAt) cleanupFail("PREVIEW_EXPIRED");
    const missing = row.targets.filter(target => target.missing);
    if (missing.length) {
      const observationId = crypto.randomBytes(12).toString("hex");
      const observation = await cleanupFileApi.observeBatch({ node: row.node, consumerRoot: row.consumerRoot,
        rootIdentity: row.rootIdentity, observationId, readConcurrency: 1,
        ...(row.recoverySshBinding ? { expectedRecoverySshBinding: row.recoverySshBinding } : {}),
        targets: missing.map((target, index) => ({ key: String(index), relativePath: target.relativePath, type: target.type })) });
      const answers = new Map(), duplicates = new Set();
      for (const value of Array.isArray(observation?.observations) ? observation.observations : []) {
        if (typeof value?.key !== "string") continue;
        if (answers.has(value.key)) duplicates.add(value.key); else answers.set(value.key, value);
      }
      if (observation?.ok !== true || observation.observationId !== observationId || observation.capabilities?.batchCleanupObservation !== 1
          || !require("node:util").isDeepStrictEqual(observation.rootIdentity, row.rootIdentity) || !Array.isArray(observation.observations)
          || missing.some((target, index) => {
            const key = String(index), value = answers.get(key);
            return duplicates.has(key) || !value || value.relativePath !== target.relativePath || value.type !== target.type || value.status !== "gone"
              || value.executorsChecked !== true || !Array.isArray(value.executors) || value.executors.length !== 0
              || row.node.kind === "local" && value.executorScope !== "local_managed_cleanup_and_pending" || value.error;
          })) cleanupFail("CLEANUP_TARGET_CHANGED", "缺失目标或执行窗口尚未核实，请重新查询。");
    }
    if (!row.isolationParentCleanup && row.targets.length && row.targets.every(target => target.missing)) {
      if (row.batchExecuting !== false || row.batchExecutorFailed || !Array.isArray(row.states)
          || row.states.some(state => state !== "absent")) cleanupFail("CLEANUP_EXECUTOR_OUTCOME_UNKNOWN", "原请求结束状态尚未核实；请查询原请求。");
      const current = await cleanupFileApi.read(row.token, row.consumerRoot, row.digest);
      if (current.digest !== row.digest || current.confirmations !== 0 || current.batchExecuting !== false || current.batchExecutorFailed
          || !Array.isArray(current.states) || current.states.some(state => state !== "absent"))
        cleanupFail("CLEANUP_EXECUTOR_OUTCOME_UNKNOWN", "原请求状态已变化；请重新查询。");
      absent.push(row.token);
      continue;
    }
    const branchRelated = row.branchRootReadOnly || row.branchWorktreeBinding || row.branchRelated
      || row.registryReview?.kind === "branch" || row.registryReview?.related === true;
    if ((branchRelated || row.targets.some(target => !target.missing) || row.includeIsolatedArtifacts)
        && (row.node.kind === "local" ? !row.localControlSpec : !row.controlSpec)) cleanupFail("CONTROL_ROOT_UNVERIFIED");
    if (row.isolationParentCleanup && row.includeIsolatedArtifacts) {
      const snapshot = await cleanupFileApi.read(row.artifactSnapshotToken, row.consumerRoot, row.artifactSnapshotDigest);
      if (snapshot.digest !== row.artifactSnapshotDigest || Date.now() > snapshot.expiresAt) cleanupFail("PREVIEW_EXPIRED");
      reviewArtifacts.set(row.token, snapshot.targets);
    }
    rows.push(row);
    } catch (error) {
      assertCurrent();
      preRejected.push({ token: item.token, reason: String(error?.message || error) });
    }
  }
  assertCurrent();
  // Different SSH routes are not proof of different kernels. Reuse the
  // identity returned by each preview; an unverified route stays out of this
  // multi-route review rather than being assigned its own backend.
  const remoteRows = rows.filter(row => row.node.kind === "remote");
  const routeKey = row => {
    const binding = row.node.sshBinding || row.recoverySshBinding;
    return binding?.hostname && binding.user && Number.isInteger(Number(binding.port))
      ? JSON.stringify([String(binding.hostname).toLowerCase(), binding.user, Number(binding.port)]) : "unknown:" + row.token;
  };
  const multiRoute = new Set(remoteRows.map(routeKey)).size > 1;
  const unverifiedRemoteRelations = multiRoute && remoteRows.some(row => !(row.nodeIdentity?.bootId && row.nodeIdentity?.user)
    && !(row.controlSpec?.observed?.bootId && row.controlSpec?.observed?.user));
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    try {
      cleanupFileApi.humanReviewBackendIdentities(row);
      if (row.node.kind === "remote" && unverifiedRemoteRelations)
        cleanupFail("NODE_IDENTITY_UNVERIFIED", "不同 SSH 路由的节点关系未核实，请重新预览。");
    } catch (error) {
      preRejected.push({ token: row.token, reason: String(error?.message || error) });
      rows.splice(index, 1);
    }
  }
  if (!rows.length && !frozenReferences.length) {
    if (absent.length) return { ok: true, reviewed: 0, references: [], aliasProofs: [], rejected: preRejected, absent, backendGroups: [] };
    cleanupFail("PREVIEW_EXPIRED", "所有节点均未核实，请重新预览。");
  }
  if (rows.length && new Set(rows.map(row => row.consumerRoot)).size !== 1) cleanupFail("CONSUMER_ROOT_MISMATCH");
  const { backendKeys: reviewBackendKeys } = cleanupFileApi.groupHumanReviewBackends(new Map(rows.map(row => [row.token, row])));
  assertCurrent();
  const nonce = crypto.randomBytes(16).toString("hex");
  const reviewId = crypto.randomBytes(16).toString("hex");
  const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const display = rows.map(row => {
    const node = row.node || {}, ssh = node.sshBinding || row.recoverySshBinding || {};
    const endpoint = node.kind === "local" ? "本机" : `${node.id || "Worker"} · ${ssh.user || node.user || ""}@${ssh.hostname || node.host || ""}:${ssh.port || node.port || ""}`;
    const control = row.controlSpec?.observed?.root || row.localControlSpec?.observed?.root || "无待执行目标";
    const entries = [...row.targets, ...(reviewArtifacts.get(row.token) || [])].map(target => `<tr><td>${escape(target.type)}</td><td>${escape(target.absolutePath)}</td><td>${target.future ? "尚不存在，隔离完成后核实" : target.missing ? "不存在，不删除" : "待确认"}${target.snapshotMode === "stream-v1" && Number.isSafeInteger(target.snapshotCount) ? `；快照 ${target.snapshotCount} 项` : ""}${target.isolationHintError ? "；旧隔离登记损坏，状态未知" : ""}</td></tr>`).join("");
    const git = row.targets.map(target => target.branchGitStatus || "").filter(Boolean).join("\n");
    const metadata = row.targets.filter(target => target.branchGitDir || target.branchGitCommonDir)
      .map(target => `Git 元数据：${target.branchGitDir || "未核实"}\nGit 公共目录：${target.branchGitCommonDir || "未核实"}`).join("\n");
    const worktree = row.branchWorktreeBinding ? `worktree 元数据属于：${row.branchWorktreeBinding.workspace}\n共享 Git 目录：${row.branchWorktreeBinding.commonDir}\n${row.targets.some(target => target.inventory?.some(item => item.path === "locked")) ? "该 worktree 已锁定；本次确认包含其登记元数据。" : "该 worktree 未发现锁定标记。"}` : "";
    const protectedPaths = (row.controlSpec?.observed?.protectedPaths || []).map(item => `${item.path} · ${item.state}`).join("\n");
    const peerPaths = (row.controlSpec?.peers?.peers || []).flatMap(peer => (peer.identity?.paths || [])
      .map(item => `${peer.kind === "ancestor" ? "祖先" : "分支"} ${peer.id} · ${peer.workerId} · ${peer.binding.user}@${peer.binding.hostname}:${peer.binding.port} · ${item.path} · ${item.state}${item.physical ? ` · ${item.physical}` : ""}`)).join("\n");
    const aliases = (row.controlSpec?.peers?.aliases || []).map(item => `${item.workerId} · ${item.host}${item.user && item.hostname && item.port ? ` → ${item.user}@${item.hostname}:${item.port}` : ""} · ${item.path || "路径未知"}：${item.state === "same_directory"
      ? "已核实指向同一目录，删除会同时影响该别名" : "关联未核实，可能指向同一目录"}`).join("\n");
    const registry = row.registryReview?.kind === "unknown" ? row.registryReview.reason
      : row.registryReview?.kind === "branch" ? (row.branchRootReadOnly
        ? `登记分支副本：${row.targets[0]?.absolutePath || ""}`
        : "目标涉及登记分支；普通清理不会获得整体分支或 Git 元数据删除例外。") : "";
    const sharedRoots = row.registryReview?.presentOtherRoots?.length
      ? `<p>目标包含其他登记目录，删除会影响这些路径：</p><pre>${escape(row.registryReview.presentOtherRoots.join("\n"))}</pre>` : "";
    const kernel = row.nodeIdentity || row.controlSpec?.observed;
    const sharedKernel = kernel?.bootId && kernel.user && rows.some(other => {
      const identity = other.nodeIdentity || other.controlSpec?.observed;
      return other !== row && other.node.kind === "remote" && identity?.bootId === kernel.bootId && identity.user;
    });
    return `<section data-token="${escape(row.token)}"><h3>${escape(endpoint)}</h3><p>安全根：${escape(node.root)}<br>控制根：${escape(control)}</p>${sharedKernel ? `<p>同内核节点按一组复查；此节点 UID ${escape(kernel.user)}，各账号和路径仍分别确认。</p>` : ""}${registry ? `<p>${escape(registry)}</p>` : ""}${sharedRoots}<table><thead><tr><th>类型</th><th>完整路径</th><th>状态</th></tr></thead><tbody>${entries}</tbody></table>${git ? `<p>未提交修改：</p><pre>${escape(git)}</pre>` : ""}${metadata ? `<p>Git 身份：</p><pre>${escape(metadata)}</pre>` : ""}${worktree ? `<p>worktree 信息：</p><pre>${escape(worktree)}</pre>` : ""}${protectedPaths ? `<p>保护路径：</p><pre>${escape(protectedPaths)}</pre>` : ""}${peerPaths ? `<p>相关节点的保护路径：</p><pre>${escape(peerPaths)}</pre>` : ""}${aliases ? `<p>同分支节点关联：</p><pre>${escape(aliases)}</pre>` : ""}</section>`;
  }).join("") + (preRejected.length ? `<section><h3>未进入本轮审核的节点</h3><p>这些节点不会单独发送；若与其他节点共享目录仍可能受影响。</p><pre>${escape(preRejected.map(item => item.reason).join("\n"))}</pre></section>` : "");
  const refDisplay = frozenReferences.map(item => `<tr><td>${item.kind === "local" ? "本地 Git" : "GitHub"}</td><td>${escape(item.repository)}</td><td>${escape(item.ref)}</td><td>${escape(item.oid)}</td></tr>`).join("");
  const chat = apiContext?.chatConfirmation;
  const panel = chat ? undefined : vscode.window.createWebviewPanel("simpleSftp.branchCleanupReview", "永久删除审核", vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  if (panel) panel.webview.html = `<!DOCTYPE html><html lang="zh"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>body{font:var(--vscode-font-size) var(--vscode-font-family);padding:20px;color:var(--vscode-foreground)}table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--vscode-panel-border);padding:8px;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere}button{padding:10px;margin:16px 8px 0 0}</style></head><body><h2 id="title">第 1 页：核对永久删除范围</h2>${rows.length ? `<p>项目：${escape(rows[0].consumerRoot)}。</p>` : ""}<p>请完整核对全部节点、路径和引用；两次确认后仍由原请求执行并查询结果。</p>${display}${refDisplay ? `<section><h3>已选 Git 引用</h3><table><thead><tr><th>类型</th><th>仓库</th><th>完整引用</th><th>当前提交</th></tr></thead><tbody>${refDisplay}</tbody></table></section>` : ""}<p id="message">第一次确认全部目标。</p><button id="confirm">第一次确认</button><button id="cancel">取消</button><script nonce="${nonce}">const api=acquireVsCodeApi();let phase=1;const button=document.getElementById('confirm'),message=document.getElementById('message'),title=document.getElementById('title');button.onclick=()=>{button.disabled=true;api.postMessage({type:'confirm',phase});};document.getElementById('cancel').onclick=()=>api.postMessage({type:'cancel'});window.addEventListener('message',event=>{const value=event.data;if(value.type==='next'&&phase===1){for(const item of value.rejected||[]){for(const section of document.querySelectorAll('section[data-token]'))if(section.dataset.token===item.token){const notice=document.createElement('p');notice.textContent='本节点未核实，不单独发送；若与其他节点共享目录仍会受影响：'+item.reason;section.prepend(notice);}}phase=2;title.textContent='第 2 页：最终确认永久删除';message.textContent=value.rejected?.length?'第二次确认其余已核实目标。未核实节点不单独发送，共享目录仍可能受影响。':'请再次核对上方目标。确认后将永久删除。';button.textContent='确认永久删除';button.disabled=false;window.scrollTo(0,0);}else if(value.type==='error'){message.textContent=value.message;button.disabled=true;}});const resume=()=>{if(!document.hidden&&phase===1)api.postMessage({type:'resume'});};document.addEventListener('visibilitychange',resume);resume();</script></body></html>`;
  return new Promise((resolve, reject) => {
    let phase = 1, busy = false, settled = false, cancelled = false;
    const aliasProofs = [], rejected = [...preRejected];
    let subscription;
    let pendingWrite;
    const touched = new Map();
    const abort = () => finish(null, { ok: false, cancelled: true });
    const finish = async (error, value) => {
      if (settled) return;
      settled = true;
      apiContext?.signal?.removeEventListener("abort", abort);
      subscription?.dispose();
      panel?.dispose();
      if (error || !value?.ok) {
        cancelled = true;
        cleanupFileApi.invalidateHumanReview(reviewId);
        // A close or Cancel can arrive while the first page is being saved.
        // Wait for that write before revoking this dialog's partial approvals.
        try { await pendingWrite; } catch (writeError) { error ??= writeError; }
        try { await cleanupFileApi.discardUnfinishedReview(touched.values(), reviewId); }
        catch (revokeError) { reject(revokeError); return; }
      }
      if (error) reject(error); else resolve(value);
    };
    const handleConfirmation = async message => {
      if (message?.type === "cancel") return finish(null, { ok: false, cancelled: true });
      if (message?.type === "resume" && !settled && phase === 2 && !busy)
        return panel?.webview.postMessage({ type: "next", rejected });
      if (busy || message?.type !== "confirm" || message.phase !== phase) return;
      busy = true;
      try {
        assertCurrent();
        for (let index = 0; index < rows.length; index++) {
          if (settled) throw new Error("HUMAN_REVIEW_CANCELLED");
          const frozen = rows[index];
          if (rejected.some(item => item.token === frozen.token)) continue;
          try {
          const current = await cleanupFileApi.read(frozen.token, frozen.consumerRoot, frozen.digest);
          if (settled) throw new Error("HUMAN_REVIEW_CANCELLED");
          if (current.digest !== frozen.digest || JSON.stringify(current.node) !== JSON.stringify(frozen.node)
              || current.confirmations !== phase - 1) cleanupFail("CLEANUP_TARGET_CHANGED");
          if (frozen.isolationParentCleanup && frozen.includeIsolatedArtifacts) {
            const snapshot = await cleanupFileApi.read(frozen.artifactSnapshotToken, frozen.consumerRoot, frozen.artifactSnapshotDigest);
            if (snapshot.digest !== frozen.artifactSnapshotDigest || Date.now() > snapshot.expiresAt
                || JSON.stringify(snapshot.targets) !== JSON.stringify(reviewArtifacts.get(frozen.token))) cleanupFail("CLEANUP_TARGET_CHANGED");
          }
          assertCurrent();
          if (settled) return;
          touched.set(frozen.token, frozen);
          pendingWrite = cleanupFileApi.confirm({ token: frozen.token, digest: frozen.digest, consumerRoot: frozen.consumerRoot,
            phase, confirm: true, exactTargets: frozen.isolationParentCleanup ? frozen.confirmationPaths
              : frozen.targets.filter(target => !target.missing).map(target => target.absolutePath) }, true, false, undefined, reviewId);
          const confirmation = await pendingWrite;
          if (phase === 2 && frozen.branchRootReadOnly && frozen.controlSpec) {
            const reviewed = frozen.controlSpec.peers?.aliases || [], current = confirmation.aliases || [];
            aliasProofs.push({ token: frozen.token, aliases: reviewed.map(item => ({ ...item, reviewedSame: item.state === "same_directory",
              state: current.some(other => other.workerId === item.workerId
                && other.host === item.host && other.user === item.user && other.hostname === item.hostname && other.port === item.port
                && other.state === "same_directory") ? "same_directory" : "unknown" })) });
          }
          } catch (error) {
            if (settled) throw error;
            assertCurrent();
            for (const peer of rows.filter(item => reviewBackendKeys.get(frozen.token) === reviewBackendKeys.get(item.token))) {
              if (!rejected.some(item => item.token === peer.token)) rejected.push({ token: peer.token,
                reason: String(error?.message || error) + (peer === frozen ? "" : "；同一节点的审核目标发生变化") });
            }
          }
        }
        if (settled) throw new Error("HUMAN_REVIEW_CANCELLED");
        assertCurrent();
        const approved = requests.filter(item => !absent.includes(item.token) && !rejected.some(failure => failure.token === item.token));
        if (!approved.length && !frozenReferences.length) throw new Error("所有节点均未核实；请重新预览。");
        if (phase === 1) { phase = 2; busy = false; await panel?.webview.postMessage({ type: "next", rejected }); return; }
        pendingWrite = approved.length ? cleanupFileApi.finishHumanReview(approved, reviewId, () => { assertCurrent(); return !cancelled && !apiContext?.signal?.aborted; })
          : { ok: true, reviewed: 0, backendGroups: [] };
        const result = await pendingWrite;
        assertCurrent();
        finish(null, { ...result, references: frozenReferences, aliasProofs, rejected, absent });
      } catch (error) {
        if (settled) return;
        await panel?.webview.postMessage({ type: "error", message: String(error.message || error) + "；请关闭并重新预览。" });
        finish(error);
      }
    };
    if (panel) subscription = panel.webview.onDidReceiveMessage(handleConfirmation);
    panel?.onDidDispose(abort);
    apiContext?.signal?.addEventListener("abort", abort, { once: true });
    if (apiContext?.signal?.aborted) abort();
    if (chat && !settled) void (async () => {
      const exactTargets = rows.flatMap(row => [...row.targets, ...(reviewArtifacts.get(row.token) || [])].map(target => ({ node: row.node, path: target.absolutePath, type: target.type,
        missing: !!target.missing, digest: row.digest, confirmationPaths: row.confirmationPaths }))).concat(frozenReferences.map(reference => ({ reference })));
      const detail = display.replace(/<[^>]*>/g, "\n").replace(/&(amp|lt|gt|quot|#39);/g, (_, key) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[key]);
      for (const expectedPhase of [1, 2]) {
        assertCurrent();
        if (settled || phase !== expectedPhase) return;
        const reply = await chat.request({ kind: "delete", title: `永久删除确认 ${expectedPhase}/2`, phase: expectedPhase,
          detail, exactTargets, rejected, references: frozenReferences });
        if (reply.decision !== "confirm") { abort(); return; }
        assertCurrent();
        if (settled) return;
        await handleConfirmation({ type: "confirm", phase: expectedPhase });
      }
    })().catch(error => finish(error));
  });
}

function createLocalApiMethods() {
  const methods = {
    "agents.lifecycle": params => agentLifecycle(params),
    "files.cleanup.check": params => cleanupFileApi.check(params),
    "files.cleanup.verify": params => cleanupFileApi.verify(params),
    "files.cleanup.settle": params => cleanupFileApi.settle(params),
    "files.cleanup.inspect": params => cleanupFileApi.inspect(params),
    "files.cleanup.observeBatch": params => cleanupFileApi.observeBatch(params),
    "files.cleanup.preview": params => cleanupFileApi.preview(params),
    "files.branchRoot.inspect": params => cleanupFileApi.preview({ ...params, action: "delete", authorizationMode: "confirmed_paths", branchRootReadOnly: true }),
    "files.branchRoot.inspectWorktree": params => cleanupFileApi.preview({ ...params, action: "delete", authorizationMode: "confirmed_paths", branchWorktreeReadOnly: true }),
    "files.branchRoot.nodeIdentity": params => inspectBranchNodeIdentity(params),
    "files.branchRoot.controlRoot": params => inspectBranchControlRoot(params),
    "files.branchRoot.bindControl": params => cleanupFileApi.bindBranchControl(params, inspectBranchControlRoot),
    "files.branchRoot.aliasStatus": params => cleanupFileApi.branchAliasStatus(params),
    "files.branchRoot.bindLocalControl": params => cleanupFileApi.bindLocalBranchControl(params),
    "files.branchCleanup.review": params => requestBranchCleanupReview(params),
    "files.cleanup.isolationParentsPreview": params => cleanupFileApi.previewIsolationParents(params),
    "files.cleanup.stagedSlots": async params => {
      // params.generation (a stable incoming run id) turns this into an admission preview; without
      // it the call is a pure read-only inventory that never lists the retained two generations.
      // The remote-clock expiry verdict rides on the leaving candidate so a capable caller can
      // distinguish an expired committed old generation from a retained one without guessing time.
      const generation = params.generation ? transferScope64(params.generation) : undefined;
      const identities = params.identity ? [String(params.identity)] : [0, 1].map(stagingLane =>
        stagedLogicalKey(params.node?.root, [], { retentionKey: params.retentionKey, stagingLane }));
      if (!params.identity && !String(params.retentionKey || "").trim()) cleanupFail("INVALID_REQUEST");
      const expiry = stagedSlotExpirySettings();
      const reports = await Promise.all(identities.map(identity => stagedSlotStaleReport(params.node, identity, generation, expiry.expiryMs)));
      return { candidates: reports.flatMap(stagedSlotCleanupCandidates),
        slots: reports.flatMap(report => Array.isArray(report.slots) ? report.slots : []),
        held: reports.reduce((count, report) => count + report.held.length, 0), identities,
        expiry: { enabled: expiry.enabled, ms: expiry.expiryMs } };
    },
    "files.cleanup.confirm": params => cleanupFileApi.confirm(params),
    "files.cleanup.cancelReview": params => cleanupFileApi.cancelHumanReview(params),
    "files.cleanup.execute": params => acceptCleanupCall("execute", params),
    "files.cleanup.status": async params => {
      const result = await cleanupFileApi.status(params);
      if (result?.action === "delete" && result.authorizationMode === "confirmed_paths") {
        for (const target of result.targets || []) delete target.inventory;
        for (const observation of result.observations || []) if (observation?.target) delete observation.target.inventory;
      }
      return result;
    },
    "files.cleanup.isolatedMaintenanceDelete": params => acceptCleanupCall("isolatedMaintenanceDelete", params),
    status: async () => {
      const active = getActiveSharedServer();
      return {
        ok: true,
        plugin: "SimpleSFTP",
        version: String(PACKAGE_JSON.version || "0.2.0"),
        activeServer: active ? publicServerRecord(active) : null,
        api: localApiServer
          ? { port: localApiServer.port, pid: localApiServer.startedAt ? process.pid : 0, startedAt: localApiServer.startedAt }
          : null,
        // Real backend metadata so the unified CLI never has to guess the shared server file location.
        serverConfigFile: SHARED_SERVER_FILE,
      };
    },
    "config.list": async () => {
      const config = vscode.workspace.getConfiguration(API_CONFIG_NAMESPACE);
      const schema = simpleSftpConfigSchema();
      return {
        namespace: API_CONFIG_NAMESPACE,
        keys: Object.entries(schema)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => ({
            key,
            type: item.type || "",
            scope: item.scope || "",
            default: item.default,
            value: simpleSftpConfigValue(config, key),
          })),
      };
    },
    "config.get": async (params = {}) => {
      const key = String(params.key || "").trim();
      const schema = simpleSftpConfigSchema()[key];
      if (!schema)
        throw new Error(`未知 SimpleSFTP 配置：${key}`);
      const config = vscode.workspace.getConfiguration(API_CONFIG_NAMESPACE);
      return {
        key,
        type: schema.type || "",
        scope: schema.scope || "",
        default: schema.default,
        value: simpleSftpConfigValue(config, key),
      };
    },
    "config.set": async (params = {}) => {
      const key = String(params.key || "").trim();
      if (!SIMPLE_SFTP_CONFIG_KEYS.has(key))
        throw new Error(`未知 SimpleSFTP 配置：${key}`);
      requireApiConfirmation(params, {
        method: "config.set",
        operation: `修改 SimpleSFTP 配置 ${key}`,
        sftp: null,
        localPath: "",
        pathRequired: false,
      });
      validateSimpleSftpConfigValue(key, params.value);
      const config = vscode.workspace.getConfiguration(API_CONFIG_NAMESPACE);
      await config.update(simpleSftpConfigSuffix(key), params.value, vscode.ConfigurationTarget.Global);
      const value = simpleSftpConfigValue(vscode.workspace.getConfiguration(API_CONFIG_NAMESPACE), key);
      publishLocalApiEvent("config.set", { key, value });
      return { ok: true, key, value };
    },
    "config.reset": async (params = {}) => {
      const key = String(params.key || "").trim();
      if (!SIMPLE_SFTP_CONFIG_KEYS.has(key))
        throw new Error(`未知 SimpleSFTP 配置：${key}`);
      requireApiConfirmation(params, {
        method: "config.reset",
        operation: `重置 SimpleSFTP 配置 ${key}`,
        sftp: null,
        localPath: "",
        pathRequired: false,
      });
      const config = vscode.workspace.getConfiguration(API_CONFIG_NAMESPACE);
      await config.update(simpleSftpConfigSuffix(key), undefined, vscode.ConfigurationTarget.Global);
      publishLocalApiEvent("config.reset", { key });
      return { ok: true, key, reset: true };
    },
    "servers.list": async () => {
      const data = readSharedServers(true);
      return {
        ok: true,
        activeServerId: data.activeServerId,
        servers: data.servers.map(publicServerRecord),
      };
    },
    "servers.save": async (params = {}) => {
      const incoming = params.server && typeof params.server === "object" && !Array.isArray(params.server)
        ? params.server
        : params;
      const data = readSharedServers(true);
      const incomingId = String(incoming.id || "").trim();
      const existing = data.servers.find((item) =>
        incomingId ? item.id === incomingId : Boolean(incoming.label && item.label === incoming.label)
      );
      const server = sanitizeServerProfile(
        incomingId || !existing ? incoming : { ...incoming, id: existing.id },
        existing || {}
      );
      if (params.setActive === true && server.enabled === false)
        throw new Error("不能将已停用服务器设为活动服务器：" + server.id);
      requireApiConfirmation(params, {
        method: "servers.save",
        operation: existing ? "更新 SimpleSFTP 服务器配置" : "新增 SimpleSFTP 服务器配置",
        sftp: server,
        localPath: "",
        pathRequired: false,
      });
      const servers = existing
        ? data.servers.map((item) => item.id === server.id ? server : item)
        : [...data.servers, server];
      const activeServerId = server.enabled === false && data.activeServerId === server.id
        ? (servers.find((item) => item.enabled !== false)?.id || "")
        : params.setActive === true || (!data.activeServerId && !existing && server.enabled !== false)
          ? server.id
          : data.activeServerId;
      writeSharedServers({ ...data, servers, activeServerId });
      updateServerStatusButton();
      publishLocalApiEvent("servers.save", { id: server.id, activeServerId });
      return { ok: true, server: publicServerRecord(server), activeServerId };
    },
    "servers.delete": async (params = {}) => {
      const id = String(params.id || params.serverId || "").trim();
      const data = readSharedServers(true);
      const server = data.servers.find((item) => item.id === id);
      if (!server)
        throw new Error("未找到指定服务器：" + (id || "-"));
      requireApiConfirmation(params, {
        method: "servers.delete",
        operation: "删除 SimpleSFTP 服务器配置",
        sftp: server,
        localPath: "",
        pathRequired: false,
      });
      const servers = data.servers.filter((item) => item.id !== id);
      const activeServerId = data.activeServerId === id ? (servers.find((item) => item.enabled !== false)?.id || "") : data.activeServerId;
      writeSharedServers({ ...data, servers, activeServerId });
      updateServerStatusButton();
      publishLocalApiEvent("servers.delete", { id, activeServerId });
      return { ok: true, deletedId: id, activeServerId };
    },
    "servers.setActive": async (params = {}) => {
      const id = String(params.id || params.serverId || "").trim();
      const data = readSharedServers(true);
      const server = data.servers.find((item) => item.id === id && item.enabled !== false);
      if (!server) throw new Error("未找到指定服务器：" + (id || "-"));
      requireApiConfirmation(params, {
        method: "servers.setActive",
        operation: "切换 SimpleSFTP 活动服务器",
        sftp: server,
        localPath: "",
        pathRequired: false,
      });
      writeSharedServers({ ...data, activeServerId: id });
      updateServerStatusButton();
      publishLocalApiEvent("servers.setActive", { activeServerId: id });
      return { ok: true, activeServerId: id, server: publicServerRecord(server) };
    },
    "servers.importSshConfig": async (params = {}) => {
      requireApiConfirmation(params, {
        method: "servers.importSshConfig",
        operation: "导入并行 SSH 配置",
        sftp: null,
        localPath: "",
        pathRequired: false,
      });
      const result = importSharedSshConfigCore();
      updateServerStatusButton();
      publishLocalApiEvent("servers.importSshConfig", result);
      return result;
    },
    "remote.listDirs": async (params = {}) => {
      const remotePath = String(params.remotePath || "").trim();
      if (!remotePath) throw new Error("缺少远端目录 remotePath。");
      const sftp = apiTransferSftp(params);
      sftp.remotePath = remotePath;
      requireApiConfirmation(params, {
        method: "remote.listDirs",
        operation: "列出远端目录",
        sftp,
        localPath: String(params.localPath || ""),
        pathRequired: true,
      });
      const dirs = await listRemoteDirs(sftp, remotePath);
      publishLocalApiEvent("remote.listDirs", { remotePath, count: dirs.length });
      return { ok: true, remotePath, dirs };
    },
    "target.show": async (params = {}) => {
      return showCurrentTarget({ ...params, apiMode: true });
    },
    "target.update": async (params = {}) => {
      const localPath = String(params.localPath || getWorkspaceRoot() || "").trim();
      if (!localPath)
        throw new Error("target.update 缺少本地工作区 localPath。");
      const preview = resolveWorkspaceTarget({ ...params, localPath });
      requireApiConfirmation(params, {
        method: "target.update",
        operation: "更新 SFTP 工作区目标",
        sftp: preview,
        localPath,
        pathRequired: true,
      });
      const result = await updateWorkspaceTarget({ ...params, apiMode: true, localPath }, preview);
      publishLocalApiEvent("target.update", {
        localPath,
        remotePath: result.remotePath,
        updatedAt: new Date().toISOString(),
      });
      return result;
    },
    "project.create": async (params = {}) => {
      const remotePath = String(params.remotePath || "").trim();
      if (!remotePath) throw new Error("缺少远端项目目录 remotePath。");
      const cfg = vscode.workspace.getConfiguration("simpleSftp");
      const target = resolveCreateProjectTargetForOptions(cfg, params);
      const sftp = { ...target.sftp, remotePath: remotePath.replace(/\/+$/, "") };
      const localPath = String(params.localPath || path.join(target.localBase, path.posix.basename(sftp.remotePath))).trim();
      requireApiConfirmation(params, {
        method: "project.create",
        operation: "创建 SFTP 工作区",
        sftp,
        localPath,
        pathRequired: true,
      });
      const result = await createOrOpenProject({ ...params, apiMode: true, localPath }, target);
      publishLocalApiEvent("project.create", {
        localPath: result && result.localPath,
        remotePath: result && result.remotePath,
      });
      return result;
    },
    "sync.fromRemote": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      if (!localPath) throw new Error("缺少本地工作区 localPath。");
      const sftp = resolveDownloadSftp(localPath, params);
      if (!sftp) throw new Error("当前工作区未找到 .vscode/sftp.json。");
      requireApiConfirmation(params, {
        method: "sync.fromRemote",
        operation: "远端同步到本地",
        sftp: { ...sftp, remotePath: sftp.remotePath || params.remotePath || "" },
        localPath,
        pathRequired: true,
      });
      const result = await syncFromRemote({ ...params, apiMode: true, localPath }, sftp);
      publishLocalApiEvent("sync.fromRemote", {
        localPath,
        remotePath: result && result.remotePath,
      });
      return result;
    },
    "sync.downloadPaths": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      if (!localPath) throw new Error("缺少本地项目目录 localPath。");
      if (!params.server || typeof params.server !== "object") throw new Error("必须明确指定来源 Worker。");
      const scope = explicitDownloadScope(params);
      const sftp = resolveDownloadSftp(localPath, params);
      requireApiConfirmation(params, {
        method: "sync.downloadPaths",
        operation: `仅下载 ${scope.paths.length} 条指定路径到本机`,
        sftp,
        localPath,
        pathRequired: true,
      });
      const result = await syncFromRemote({ ...params, apiMode: true, localPath, paths: scope.paths }, sftp);
      publishLocalApiEvent("sync.downloadPaths", { localPath, remotePath: result.remotePath, paths: scope.paths });
      return result;
    },
    "sync.downloadMappedPaths": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      if (!localPath) throw new Error("缺少本地项目目录 localPath。");
      if (!params.server || typeof params.server !== "object") throw new Error("必须明确指定来源 Worker。");
      const plan = transferContext.getStore()?.mappedPlan || normalizeMappedDownloadEntries(params);
      const sftp = apiTransferSftp({ ...params, localPath });
      if (!sftp.host || !sftp.remotePath) throw new Error("必须明确指定来源 Worker 的主机和远端项目目录。");
      const previewEntries = plan.entries.map((entry) => ({
        remotePath: entry.remotePath,
        localRelativePath: entry.localRelativePath,
        bytes: entry.bytes,
        sha256: entry.sha256,
      }));
      requireApiConfirmation({
        ...params,
        mappedDownload: {
          fileCount: plan.entries.length,
          byteCount: plan.byteCount,
          maxFileBytes: plan.maxFileBytes,
          maxBatchBytes: plan.maxBatchBytes,
          overwrite: plan.overwrite,
          entries: previewEntries,
        },
      }, {
        method: "sync.downloadMappedPaths",
        operation: plan.memoryOnly ? `一次打包接收 ${plan.entries.length} 个指标文件到内存，仅校验不落盘` : `一次打包下载 ${plan.entries.length} 个映射文件到本机不同路径`,
        sftp,
        localPath,
        pathRequired: true,
        detail: previewEntries.map((entry) => `${entry.remotePath} -> ${entry.localRelativePath}`).join("\n"),
      });
      const result = await downloadMappedPaths({ ...params, apiMode: true, localPath, sftp, plan });
      publishLocalApiEvent("sync.downloadMappedPaths", {
        localPath,
        remotePath: sftp.remotePath,
        fileCount: result.fileCount,
        byteCount: result.byteCount,
        maxBatchBytes: plan.maxBatchBytes,
      });
      return result;
    },
    "sync.planLogPaths": async (params = {}) => listPlanLogPaths(params),
    "sync.projectInventory": async (params = {}) => projectInventory(params),
    "sync.projectFileStats": async (params = {}) => projectFileStats(params),
    "sync.projectTree": async (params = {}) => projectTree(params),
    "sync.projectTreeState": async (params = {}) => projectTreeState(params),
    "sync.deletePath": async (params = {}) => acceptDirectCleanup(params),
    "sync.serverToServerBatch": async (params = {}) => syncServerToServerBatch({ ...params, apiMode: true }),
    "sync.serverToServerFpsync": async (params = {}) => syncServerToServerFpsync({ ...params, apiMode: true }),
    "sync.serverToServer": async (params = {}) => {
      if (params.deleteOnly === true) return acceptDirectCleanup({ ...params, apiMode: true }, syncServerToServer);
      const result = await syncServerToServer({ ...params, apiMode: true });
      publishLocalApiEvent("sync.serverToServer", {
        sourceId: params.source && params.source.id,
        destinationId: params.destination && params.destination.id,
        relativePath: result.relativePath,
      });
      return result;
    },
    "transfers.list": params => transferListSnapshot(params),
    "transfers.confirmCodeTakeover": params => confirmCodeTakeover(params),
    "transfers.clearCodeTakeover": async (params = {}) => ({ ok: true, cleared: codeTakeoverApprovals.delete(String(params.token || "")) }),
    "transfers.reconcile": async (params = {}) => reconcileTransferOperation(params),
    "transfers.cancel": async (params = {}) => {
      const id = String(params.transferId || params.id || "").trim();
      const operationId = String(params.operationId || "").trim();
      if (!id && !operationId) throw new Error("缺少 transferId 或 operationId。");
      const reason = String(params.reason || "用户通过 API 取消");
      let operation = operationId ? transferOperationLedger.get(operationId) : undefined;
      const selectedTransfer = id ? activeTransfers.get(id) : undefined;
      const selectedTransferOperationId = selectedTransfer?.operationId;
      const transferOperation = selectedTransfer?.operationId ? transferOperationLedger.get(selectedTransfer.operationId) : undefined;
      if (id && operationId && selectedTransfer && selectedTransfer.operationId !== operationId)
        return { ok: true, transferId: id, operationId, cancelled: false, status: "identityMismatch", settled: false, instanceId: currentTransferApiInstanceId() };
      if (id && operation && !selectedTransfer)
        return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, operationInstanceId: operation.operationInstanceId, instanceId: currentTransferApiInstanceId() };
      if (id && !operationId && params.operationInstanceId && (!transferOperation || params.operationInstanceId !== transferOperation.operationInstanceId))
        return { ok: true, transferId: id, operationId, cancelled: false, status: transferOperation ? "identityMismatch" : "outcomeUnknown", settled: false, instanceId: currentTransferApiInstanceId() };
      if (operation && params.operationInstanceId && params.operationInstanceId !== operation.operationInstanceId)
        return { ok: true, transferId: id, operationId, cancelled: false, status: "identityMismatch", settled: false, operationInstanceId: operation.operationInstanceId, instanceId: currentTransferApiInstanceId() };
      const boundOperation = operation || transferOperation;
      const boundOperationId = operationId || selectedTransferOperationId;
      const explicitRoot = params.consumerRoot !== undefined;
      const normalizeRoot = value => process.platform === "win32" ? path.win32.normalize(String(value || "")).toLowerCase() : path.resolve(String(value || ""));
      const rootStatus = () => {
        if (!explicitRoot) return "";
        const savedRoot = boundOperation?.origin?.localPath || boundOperation?.origin?.consumerRoot
          || boundOperation?.recoveryContext?.params?.projectBinding?.localRoot
          || boundOperation?.recoveryContext?.params?.consumerRoot || boundOperation?.recoveryContext?.params?.localPath
          || selectedTransfer?.resourceOrigin?.localPath;
        if (!savedRoot || !params.consumerRoot) return "outcomeUnknown";
        return normalizeRoot(savedRoot) === normalizeRoot(params.consumerRoot) ? "" : "identityMismatch";
      };
      const rejected = status => ({ ok: true, transferId: id, operationId, cancelled: false, status, settled: false, instanceId: currentTransferApiInstanceId() });
      const initialRootStatus = rootStatus();
      if (initialRootStatus) return rejected(initialRootStatus);
      const selectedTargets = explicitRoot && !id
        ? [...activeTransfers.entries()].filter(([, transfer]) => transfer.operationId === operationId)
        : undefined;
      const bindingStatus = () => {
        if (!explicitRoot) return "";
        if (boundOperationId && transferOperationLedger.get(boundOperationId) !== boundOperation) return "outcomeUnknown";
        if (id && (activeTransfers.get(id) !== selectedTransfer || selectedTransfer?.operationId !== selectedTransferOperationId)) return "outcomeUnknown";
        if (selectedTargets && selectedTargets.some(([key, transfer]) => {
          const current = activeTransfers.get(key);
          return current && (current !== transfer || transfer.operationId !== operationId);
        })) return "outcomeUnknown";
        return rootStatus();
      };
      if (operation && operation.status === "settled") {
        const settledOperation = operation;
        await transferLedgerWrite.catch(() => undefined);
        if (id && (activeTransfers.get(id) !== selectedTransfer || selectedTransfer.operationId !== selectedTransferOperationId))
          return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, instanceId: currentTransferApiInstanceId() };
        operation = transferOperationLedger.get(operationId);
        const status = bindingStatus();
        if (status) return rejected(status);
        if (operation === settledOperation && operation.status === "settled" && operation.persisted && !operation.resourceLeaseKeys?.length)
          return { ok: true, transferId: id, operationId, cancelled: true, status: "settled", settled: true, operationInstanceId: operation.operationInstanceId, instanceId: currentTransferApiInstanceId() };
        return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, operationInstanceId: operation?.operationInstanceId || "", instanceId: currentTransferApiInstanceId() };
      }
      if (operationId) {
        if (!operation) return { ok: true, transferId: id, operationId, cancelled: false, status: "notFound", settled: false, operationInstanceId: "", instanceId: currentTransferApiInstanceId() };
        if (operation.outcomeUnknown)
          return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, operationInstanceId: operation.operationInstanceId, instanceId: currentTransferApiInstanceId() };
        if (operation.operationInstanceId !== currentTransferApiInstanceId())
          return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, operationInstanceId: operation.operationInstanceId, instanceId: currentTransferApiInstanceId() };
        cancelledTransferOperations.set(operationId, reason);
        while (cancelledTransferOperations.size > 512) cancelledTransferOperations.delete(cancelledTransferOperations.keys().next().value);
        operation.status = "cancelling";
        operation.cancelRequestedAt ||= new Date().toISOString();
        operation.reason = reason;
        await persistTransferOperationLedger(operation);
      }
      if (operationId && (transferOperationLedger.get(operationId) !== operation || operation.status !== "cancelling"))
        return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, instanceId: currentTransferApiInstanceId() };
      if (id && (activeTransfers.get(id) !== selectedTransfer || selectedTransfer && selectedTransfer.operationId !== selectedTransferOperationId))
        return { ok: true, transferId: id, operationId, cancelled: false, status: "outcomeUnknown", settled: false, instanceId: currentTransferApiInstanceId() };
      const status = bindingStatus();
      if (status) return rejected(status);
      const targets = id ? (selectedTransfer ? [selectedTransfer] : []) : selectedTargets
        ? selectedTargets.filter(([key, transfer]) => activeTransfers.get(key) === transfer && transfer.operationId === operationId).map(([, transfer]) => transfer)
        : [...activeTransfers.values()].filter(t => t.operationId === operationId);
      if (!targets.length && !operationId) throw new Error("未找到活动传输：" + id);
      for (const transfer of targets) transfer.cancel(reason);
      if (operation) await maybeSettleTransferOperation(operationId);
      operation = operationId ? transferOperationLedger.get(operationId) : undefined;
      return { ok: true, transferId: id, operationId, cancelled: Boolean(targets.length || operation), status: operation?.status || "cancelling", settled: operation?.status === "settled" && operation.persisted === true, operationInstanceId: operation?.operationInstanceId || "", instanceId: currentTransferApiInstanceId() };
    },
    "upload.workspace": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      const sftp = resolveUploadSftp(localPath, params);
      if (params.expectedTransferTarget) assertTransferTargetUnchanged(params.expectedTransferTarget, sftp);
      requireApiConfirmation(params, {
        method: "upload.workspace",
        operation: "上传工作区",
        sftp,
        localPath,
        pathRequired: true,
      });
      const result = await uploadWorkspace({ ...params, apiMode: true, expectedTransferTarget: sftp });
      publishLocalApiEvent("upload.workspace", {
        targetId: result && result.targetId,
        remotePath: result && result.remotePath,
        uploadedAt: result && result.uploadedAt,
      });
      return result;
    },
    "upload.files": async (params = {}) => {
      const createOnly = uploadCreateOnlyRequested(params);
      if (createOnly) verifiedCreateOnlyReceiverCode();
      if (!Array.isArray(params.files) && !params.manifest) {
        throw new Error("缺少上传文件列表 files 或 manifest。");
      }
      const localBase = String(params.localBase || params.localPath || "").trim();
      const sftp = resolveUploadSftp(localBase, params);
      if (params.expectedTransferTarget) assertTransferTargetUnchanged(params.expectedTransferTarget, sftp);
      requireApiConfirmation(params, {
        method: "upload.files",
        operation: "上传指定文件",
        sftp,
        localPath: localBase,
        pathRequired: true,
        ...(createOnly ? { createOnly: true, detail: createOnlyUploadDetail(createOnlyUploadTarget(params, localBase, sftp), sftp) } : {}),
      });
      const result = await uploadFiles({ ...params, apiMode: true, expectedTransferTarget: sftp });
      publishLocalApiEvent("upload.files", {
        remotePath: result && result.remotePath,
        files: result && result.files,
        uploadedAt: result && result.uploadedAt,
      });
      return result;
    },
    "handoff.markReady": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      if (!localPath) throw new Error("缺少本地工作区 localPath。");
      const sftp = resolveHandoffTarget(localPath, params);
      requireApiConfirmation(params, {
        method: "handoff.markReady",
        operation: "上传并标记交接",
        sftp,
        localPath,
        pathRequired: true,
      });
      const result = await markHandoffReady({ ...params, apiMode: true, localPath, expectedTransferTarget: sftp });
      publishLocalApiEvent("handoff.markReady", {
        localPath,
        remotePath: result && result.remotePath,
        markedAt: result && result.markedAt,
      });
      return result;
    },
    "downloadScope.configure": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      const sftp = apiTransferSftp(params);
      requireApiConfirmation(params, {
        method: "downloadScope.configure",
        operation: Array.isArray(params.paths) && !params.paths.length
          ? "清空下载路径；同步将使用整项目内置规则"
          : "设置下载文件范围",
        sftp,
        localPath,
        pathRequired: true,
      });
      const result = await configureDownloadScope({ ...params, apiMode: true });
      publishLocalApiEvent("downloadScope.configure", {
        targetId: result && result.targetId,
        remotePath: result && result.remotePath,
        scope: result && result.scope,
      });
      return result;
    },
    "downloadScope.read": async (params = {}) => {
      const localPath = String(params.localPath || "").trim();
      const sftp = apiTransferSftp(params);
      return { ok: true, scope: readTargetDownloadScope(localPath, params, sftp, params.required === true, params.required !== true) || normalizeDownloadScope({ paths: [] }) };
    },
    "confirmations.reset": async (params = {}) => {
      requireApiConfirmation(params, {
        method: "confirmations.reset",
        operation: "重置 SimpleSFTP 路径免提醒记录",
        sftp: null,
        localPath: "",
        pathRequired: false,
      });
      const previous = extensionContext && extensionContext.globalState
        ? extensionContext.globalState.get(PATH_CONFIRMATIONS_STATE, [])
        : [];
      if (extensionContext && extensionContext.globalState) {
        await extensionContext.globalState.update(PATH_CONFIRMATIONS_STATE, []);
      }
      publishLocalApiEvent("confirmations.reset", { resetCount: previous.length });
      return { ok: true, resetCount: previous.length };
    },
  };
  for (const [name, method] of Object.entries(methods)) {
    if (!/^(sync[.]|upload[.]|download[.]|remote[.]|files[.]cleanup[.])/.test(name)) continue;
    methods[name] = async (params = {}) => {
      const createOnly = uploadCreateOnlyRequested(params);
      if (createOnly && name !== "upload.files")
        throw createOnlyUploadError("CREATE_ONLY_INVALID", "createOnly 只能用于 upload.files。", { notStarted: true });
      if (createOnly) verifiedCreateOnlyReceiverCode();
      const sshTargets = params.projectBinding !== undefined
        ? [resolveProjectBoundUpload(params.localPath, { ...params, server: params.server || params.source })]
        : [params.source, params.destination].filter(target => target?.projectBoundTarget === true)
          .map(target => directSyncTarget(target, "项目传输目标"));
      const checkedArtifactSource = name === "sync.serverToServerFpsync" && params.expectedSourceHashes
        && params.source?.projectBoundTarget === true && params.source?.sshBinding;
      const checkTargets = async () => {
        if (checkedArtifactSource) {
          try { await assertBoundSshIdentity(params.source.sshBinding); }
          catch (error) {
            if (error && typeof error === "object") error.apiData = { code: "ARTIFACT_SOURCE_IDENTITY_CHANGED" };
            throw error;
          }
        }
        await Promise.all(sshTargets.filter((target, index) => target.sshBinding && !(checkedArtifactSource && index === 0))
          .map(target => assertBoundSshIdentity(target.sshBinding)));
      };
      await checkTargets();
      currentApiRequestContext()?.signal?.throwIfAborted();
      currentApiRequestContext()?.assertCurrent?.();
      const controllerId = nextTransferId(name);
      const operationId = String(params._operationId || controllerId);
      // 清理仍是修改；路径冲突由受理前的持久目标租约处理，不占用全局传输忙状态。
      const cleanupMutation = ["files.cleanup.execute", "files.cleanup.isolatedMaintenanceDelete", "sync.deletePath"].includes(name)
        || name === "sync.serverToServer" && params.deleteOnly === true;
      const remoteMutation = cleanupMutation
        || /^(upload[.]|handoff[.]|sync[.](?:serverToServer|deletePath)|remote[.])/.test(name);
      const recoveryContext = name === "sync.serverToServerFpsync" || READ_ONLY_SETTLEMENT_METHODS.includes(name)
        ? { method: name, params: retryIdentity(params) } : undefined;
      // Metadata is a cancellable read. A scoped read can persist its own
      // unsettled range without preventing another read of the same files.
      const cleanupRequest = name.startsWith("files.cleanup.") || name === "sync.deletePath" || name === "sync.serverToServer" && params.deleteOnly === true;
      // downloadMappedPaths reads the server but writes local destinations.
      // It needs writer settlement/cancellation receipts, unlike pure metadata.
      const metadataRead = (READ_ONLY_SETTLEMENT_METHODS.includes(name) && (name !== "sync.downloadMappedPaths" || params.memoryOnly === true))
        || ["sync.projectTreeState", "sync.planLogPaths", "remote.listDirs"].includes(name) || cleanupRequest;
      const metadataOwner = metadataRead && !cleanupRequest ? { instanceId: currentTransferApiInstanceId() } : undefined;
      if (metadataOwner && params._operationInstanceId && params._operationInstanceId !== metadataOwner.instanceId)
        throw new Error("SimpleSFTP 实例已变化，未启动旧身份读取。");
      if (!cleanupRequest && params._operationId) {
        if (!operationId.trim() || operationId !== operationId.trim()) throw new Error("SimpleSFTP 请求身份无效。");
        if (metadataOwner) loadTransferOperationLedger();
        if ((metadataOwner && transferOperationLedger.has(operationId))
            || [...activeTransfers.values()].some(item => item.operationId === operationId))
          throw new Error("SimpleSFTP 请求身份已使用，未重复启动传输。");
      }
      let origin = { method: name, ...(params.localPath || params.localBase || params.consumerRoot
        ? { consumerRoot: String(params.consumerRoot || params.localPath || params.localBase) } : {}) };
      let expectedUploadTarget;
      if (name === "upload.files") {
        const localBase = resolveLocalWorkspacePath(params.localBase || params.localPath, "上传指定文件");
        const target = resolveUploadSftp(localBase, params);
        expectedUploadTarget = target;
        origin = { method: name, consumerRoot: localBase, resolvedUploadTarget: true, ...(createOnly ? { createOnly: true } : {}), targets: [{
          host: target.host, port: target.port, remotePath: target.remotePath, username: target.username || "",
          ...(params.server?.id ? { id: String(params.server.id) } : {}),
          ...(target.projectBoundTarget ? { projectBoundTarget: true, sshBinding: target.sshBinding } : {}),
        }] };
      } else if (name === "upload.workspace" && params.localPath) {
        const localPath = resolveLocalWorkspacePath(params.localPath, "上传工作区");
        const target = resolveUploadSftp(localPath, params);
        expectedUploadTarget = target;
        origin = { method: name, kind: params._codeSyncOrigin === "simpleexperiment" ? "simpleexperiment-code" : "workspace-upload", targetId: String(params.targetId || params.server?.id || ""),
          ...(params.server?.id ? { id: String(params.server.id) } : {}),
          localPath, host: String(target.host || ""), port: target.port, remotePath: String(target.remotePath || ""), username: target.username || "",
          ...(target.projectBoundTarget ? { projectBoundTarget: true, sshBinding: target.sshBinding,
            taskObservationSocket: target.taskObservationSocket } : {}) };
      } else if (!metadataRead && ["sync.serverToServer", "sync.serverToServerBatch", "sync.serverToServerFpsync"].includes(name) && params.source && params.destination) {
        origin = { method: name, targets: [directSyncTarget(params.source, "来源", true), directSyncTarget(params.destination, "目标", true)]
          .map(({ host, port, remotePath, projectBoundTarget, username, sshBinding, taskObservationSocket }, index) => ({ host, port, remotePath, username: username || "",
            ...(String((index ? params.destination : params.source).id || "") ? { id: String((index ? params.destination : params.source).id) } : {}),
            ...(projectBoundTarget ? { projectBoundTarget, sshBinding, taskObservationSocket } : {}) })),
          ...(params.consumerRoot || params.projectBinding?.localRoot || params.localPath
            ? { consumerRoot: String(params.consumerRoot || params.projectBinding?.localRoot || params.localPath) } : {}) };
      } else if (!cleanupRequest && (params.server || params.source)?.host && (params.server || params.source)?.remotePath) {
        const target = params.server || params.source;
        origin = { ...origin, targets: [{ host: target.host, port: target.port || target.sshPort || 22, remotePath: target.remotePath, username: target.username || target.user || "",
          ...(target.id ? { id: String(target.id) } : {}),
          ...(target.projectBoundTarget ? { projectBoundTarget: true, sshBinding: target.sshBinding } : {}) }] };
      }
      if (params._taskObservationRequired === true) origin.taskObservationRequired = true;
      const codeTakeover = name === "upload.workspace" ? validatedCodeTakeover(params, origin) : { ids: [], keys: [], owners: [] };
      const uploadScope = uploadFilesTransferScope(name, params, expectedUploadTarget);
      const workspaceScope = name === "upload.workspace" ? workspaceUploadTransferScope(params, origin, operationId) : undefined;
      const requestKey = (!createOnly && params._requestKey) || transferRequestKey(name, params);
      if (!metadataRead) await beginTransferOperation(operationId, params._operationInstanceId, remoteMutation, requestKey, recoveryContext, fpsyncTransferScope(name, params) || uploadScope || workspaceScope, origin, codeTakeover.ids);
      // 只读身份只能由生产事实成立：本次路由不进入持久写事务（metadataRead）、不是远端变更方法，
      // 且对外能力表显式声明它只读。任一条件缺失就按普通（可能写入）传输计忙。
      const readObserver = metadataRead === true && remoteMutation === false
        && Boolean(API_METHOD_CAPABILITIES[name]) && API_METHOD_CAPABILITIES[name].readOnly === true;
      const controller = createTransferController({ id: controllerId, operation: name, localPath: params.localPath || params.localBase || "", remotePath: origin.remotePath || params.remotePath || "", host: origin.host || params.source?.host || params.host || "",
        // No file operation is failed or killed because a filesystem call is slow.
        // Errors and explicit cancellation still settle through the original path.
        // 清理身份由路由固定登记，客户端参数不能伪装。
        observeOnlyIdle: true, readObserver, remoteMutation, maintenanceCleanup: cleanupMutation });
      controller.operationId = operationId;
      controller.metadataOwner = metadataOwner;
      controller.codeTakeoverKeys = codeTakeover.keys;
      controller.codeTakeoverOwners = codeTakeover.owners;
      controller.resourceRequestKey = requestKey;
      controller.resourceRecoveryContext = recoveryContext;
      controller.resourceOrigin = origin;
      controller.uploadFilesScope = uploadScope;
      const requestContext = currentApiRequestContext();
      const readSignal = requestContext?.readOnly ? requestContext.signal : undefined;
      const cancelRead = () => controller.cancel("API_READ_CANCELLED");
      readSignal?.addEventListener("abort", cancelRead, { once: true });
      if (readSignal?.aborted) cancelRead();
      let mappedFailure;
      try {
        if (name === "sync.downloadMappedPaths" && params.memoryOnly !== true)
          controller.mappedPlan = normalizeMappedDownloadEntries(params);
        if (cancelledTransferOperations.has(operationId)) throw new Error(cancelledTransferOperations.get(operationId));
        const codeInventory = name === "sync.projectInventory" && ["code-sync", "code-readiness"].includes(params.inventoryPurpose)
          && Array.isArray(params.scopePaths) && params.scopePaths.length > 0 && !params.scopePaths.includes(".");
        const memoryRead = name === "sync.downloadMappedPaths" && params.memoryOnly === true;
        const cleanupRead = ["files.cleanup.preview", "files.branchRoot.inspect", "files.branchRoot.inspectWorktree", "files.branchRoot.nodeIdentity", "files.branchRoot.controlRoot", "files.branchRoot.bindControl", "files.branchRoot.bindLocalControl", "files.branchRoot.aliasStatus", "files.cleanup.isolationParentsPreview", "files.cleanup.inspect", "files.cleanup.check", "files.cleanup.verify", "files.cleanup.status", "files.cleanup.observeBatch", "files.cleanup.stagedSlots"].includes(name);
        const metadataInventory = name === "sync.projectInventory" && params.metadataOnly === true;
        const maintenanceDelete = name === "files.cleanup.isolatedMaintenanceDelete";
        const pool = maintenanceDelete ? maintenanceCleanupCapacity : cleanupRead ? cleanupReadCapacity : metadataInventory ? metadataInventoryCapacity : memoryRead ? memoryResultCapacity : codeInventory ? codeInventoryCapacity
          : ["sync.projectTree", "sync.projectTreeState", "sync.projectFileStats"].includes(name) ? metadataTreeCapacity : transferCapacity;
        const result = await transferContext.run(controller, () => cleanupMutation
          ? apiRouteController.run(controller, () => method(params))
          : withTransferCapacity(params, async () => {
            await checkTargets();
            currentApiRequestContext()?.signal?.throwIfAborted();
            currentApiRequestContext()?.assertCurrent?.();
            return apiRouteController.run(controller, () => method(expectedUploadTarget
              ? { ...params, expectedTransferTarget: expectedUploadTarget } : params));
          }, pool));
        if (controller.status === "cancelled") {
          throw new Error("传输已取消，执行结果待确认");
        }
        if (name === "sync.projectInventory" || memoryRead) return { ...result, queryTiming: {
          capacityQueuedAt: controller.capacityQueuedAt, capacityGrantedAt: controller.capacityGrantedAt,
          capacityWaitMs: controller.capacityWaitMs, processStartedAt: controller.processStartedAt,
          firstProgressAt: controller.firstProgressAt, completedAt: new Date().toISOString(),
          lane: metadataInventory ? "metadata-inventory" : memoryRead ? "memory-results" : codeInventory ? "code-sync" : "bulk",
        } };
        const observation = transferOperationLedger.get(operationId)?.taskObservation;
        return observation && result && typeof result === "object" ? { ...result, taskObservation: observation } : result;
      } catch (error) {
        if (name === "sync.downloadMappedPaths" && error instanceof Error) {
          mappedFailure = error;
          if (controller.mappedPlan) {
            const publication = error.apiData?.publication || controller.mappedPublication ||
              mappedDownloadPublication(controller.mappedPlan, [], [], { files: 0, bytes: 0, unverified: 0 });
            if (controller.status === "cancelled" || params.token?.isCancellationRequested || cancelledTransferOperations.has(operationId))
              publication.cancelled = true;
            error.apiData = { ...error.apiData, publication };
            controller.mappedPublication = publication;
          }
        }
        throw error;
      } finally {
        readSignal?.removeEventListener("abort", cancelRead);
        const mappedRow = controller.mappedPublication && transferOperationLedger.get(operationId);
        if (mappedRow) mappedPublications.set(mappedRow, controller.mappedPublication);
        try {
          if (controller.cleanupBackground) {
            void controller.cleanupBackground.catch(error => console.error("后台清理处理失败", error)).finally(() => controller.dispose());
          } else {
            // Keep the read receipt visible until the final controller has settled.
            await controller.dispose();
          }
          if (!metadataRead) await finishTransferOperation(operationId);
        } catch (error) {
          if (name !== "sync.downloadMappedPaths") throw error;
          throw mappedSettlementFailure(mappedFailure, error, controller.mappedPublication);
        }
      }
    };
  }
  return methods;
}

function requireApiConfirmation(params, { method, operation, sftp, localPath, pathRequired, detail, createOnly }) {
  const preview = buildApiConfirmationPreview({ method, operation, sftp, localPath, pathRequired, detail, createOnly, mappedDownload: params && params.mappedDownload });
  const requires = [];
  if (params.confirm !== true) requires.push("confirm");
  if (pathRequired && params.pathConfirmed !== true && (createOnly === true || !isRememberedTransferPath(localPath, sftp))) {
    requires.push("pathConfirmed");
  }
  if (requires.length) throw confirmationRequired({ ...preview, requires });
  return true;
}

function buildApiConfirmationPreview({ method, operation, sftp, localPath, pathRequired, detail, mappedDownload, createOnly }) {
  return {
    method,
    operation,
    requires: [
      "confirm",
      ...(pathRequired ? ["pathConfirmed"] : []),
    ],
    ...(mappedDownload ? { mappedDownload } : {}),
    ...(createOnly === true ? { createOnly: true } : {}),
    target: createTransferPreview({
      localPath,
      sftp,
      operation,
      detail: detail || "",
    }),
  };
}

function isRememberedTransferPath(localPath, sftp) {
  if (!localPath || !sftp || !sftp.host || !sftp.remotePath) return false;
  const key = transferPathConfirmationKey(localPath, sftp);
  const remembered = extensionContext && extensionContext.globalState
    ? extensionContext.globalState.get(PATH_CONFIRMATIONS_STATE, [])
    : [];
  return Array.isArray(remembered) && remembered.includes(key);
}

function apiTransferSftp(params = {}) {
  if (params.projectBinding !== undefined) return resolveProjectBoundUpload(params.localPath, params);
  const active = getActiveSharedServer() || {};
  const incoming = params.server && typeof params.server === "object" ? params.server : {};
  const shared = sharedServerForOptions(params, incoming);
  const merged = { ...active, ...shared, ...incoming, ...params };
  const host = firstNonEmpty(
    incoming.transferHost,
    incoming.resolvedHost,
    incoming.sftpHost,
    incoming.sshHost,
    incoming.host,
    incoming.sshConfigHost,
    incoming.sshConfigAlias,
    params.sftpHost,
    params.sshHost,
    params.host,
    params.sshConfigHost,
    params.sshConfigAlias,
    shared.transferHost,
    shared.resolvedHost,
    merged.sftpHost,
    merged.sshHost,
    merged.host,
    merged.sshConfigHost,
    merged.sshConfigAlias,
    active.host,
    active.sshConfigHost
  );
  const username = String(Object.hasOwn(incoming, "user") ? incoming.user ?? ""
    : Object.hasOwn(incoming, "username") ? incoming.username ?? ""
    : shared.user || shared.username || merged.user || merged.username || "").trim();
  const port = normalizeSshPort(
    incoming.sshPort || incoming.port || shared.sshPort || shared.port || merged.sshPort || merged.port,
    22
  );
  const remotePath = String(
    requestedRemotePath(params) ||
    shared.remotePath ||
    shared.remoteBase ||
    merged.remotePath ||
    merged.remoteBase ||
    active.remotePath ||
    ""
  ).replace(/\/+$/, "");
  return {
    name: String(incoming.id || incoming.label || shared.id || shared.label || merged.id || merged.label || host || "simple-sftp-target"),
    host,
    port,
    username,
    remotePath,
    privateKeyPath: String(incoming.privateKeyPath ?? params.privateKeyPath ?? shared.privateKeyPath
      ?? (params.server || params.targetId || params.id ? "" : active.privateKeyPath) ?? "").trim(),
    ...(incoming.sshBinding ? { sshBinding: incoming.sshBinding } : {}),
    connectTimeoutSeconds: resolvedConnectTimeoutSeconds(merged.connectTimeoutSeconds),
  };
}

function publicServerRecord(item) {
  if (!item) return null;
  return {
    id: item.id || "",
    label: item.label || item.id || "",
    host: firstNonEmpty(item.sftpHost, item.sshHost, item.host, item.sshConfigHost, item.sshConfigAlias),
    user: item.user || item.username || "",
    port: normalizeSshPort(item.sshPort || item.port, 22),
    remotePath: String(item.remotePath || item.remoteBase || "").replace(/\/+$/, ""),
    sshConfigHost: item.sshConfigHost || item.sshConfigAlias || "",
    privateKeyPath: String(item.privateKeyPath || ""),
    source: item.source || "",
    enabled: item.enabled !== false,
  };
}

function simpleSftpConfigSchema() {
  return PACKAGE_JSON.contributes?.configuration?.properties || {};
}

function simpleSftpConfigSuffix(key) {
  return key.startsWith(API_CONFIG_PREFIX) ? key.slice(API_CONFIG_PREFIX.length) : key;
}

function simpleSftpConfigValue(config, key) {
  const schema = simpleSftpConfigSchema()[key] || {};
  return config.get(simpleSftpConfigSuffix(key), schema.default);
}

function validateSimpleSftpConfigValue(key, value) {
  const schema = simpleSftpConfigSchema()[key] || {};
  const type = schema.type;
  if (type === "string" && typeof value !== "string")
    throw new Error(`SimpleSFTP 配置 ${key} 需要 string：${typeof value}`);
  if (type === "number" && (typeof value !== "number" || !Number.isFinite(value)))
    throw new Error(`SimpleSFTP 配置 ${key} 需要 number：${typeof value}`);
  if (type === "integer" && !Number.isInteger(value))
    throw new Error(`SimpleSFTP 配置 ${key} 需要 integer：${typeof value}`);
  if (type === "boolean" && typeof value !== "boolean")
    throw new Error(`SimpleSFTP 配置 ${key} 需要 boolean：${typeof value}`);
  if (type === "array" && !Array.isArray(value))
    throw new Error(`SimpleSFTP 配置 ${key} 需要 array：${typeof value}`);
  if (type === "object" && (!value || typeof value !== "object" || Array.isArray(value)))
    throw new Error(`SimpleSFTP 配置 ${key} 需要 object：${typeof value}`);
  if (Number.isFinite(schema.minimum) && typeof value === "number" && value < schema.minimum)
    throw new Error(`SimpleSFTP 配置 ${key} 不能小于 ${schema.minimum}`);
  if (Number.isFinite(schema.maximum) && typeof value === "number" && value > schema.maximum)
    throw new Error(`SimpleSFTP 配置 ${key} 不能大于 ${schema.maximum}`);
  return value;
}

function serverIdFromLabel(label) {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "") || `server-${Date.now()}`;
}

function sanitizeServerProfile(input, existing = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("servers.save 的 server 参数必须是对象。");
  const label = String(input.label || existing.label || "").trim();
  const id = String(input.id || label || "").trim() || serverIdFromLabel(label);
  if (!id)
    throw new Error("servers.save 缺少服务器 id 或 label。");
  const host = firstNonEmpty(
    input.host,
    input.sftpHost,
    input.sshHost,
    input.sshConfigHost,
    input.sshConfigAlias,
    existing.host,
    existing.sftpHost,
    existing.sshHost,
    existing.sshConfigHost,
    existing.sshConfigAlias
  );
  if (!host)
    throw new Error("servers.save 至少需要一个 host、sftpHost、sshHost 或 sshConfigHost。");
  const sshPort = normalizeSshPort(input.sshPort ?? input.port ?? existing.sshPort ?? existing.port, 22);
  return {
    ...existing,
    ...input,
    id,
    label: String(input.label || existing.label || id).trim() || id,
    enabled: input.enabled === undefined ? existing.enabled !== false : input.enabled !== false,
    source: String(input.source || existing.source || "api").trim() || "api",
    sshPort,
    port: sshPort,
    remotePath: String(input.remotePath ?? input.remoteBase ?? existing.remotePath ?? existing.remoteBase ?? "")
      .trim()
      .replace(/\/+$/, ""),
    localBase: String(input.localBase ?? existing.localBase ?? "").trim(),
    sshConfigHost: String(input.sshConfigHost ?? input.sshConfigAlias ?? existing.sshConfigHost ?? existing.sshConfigAlias ?? "").trim(),
    sshConfigAlias: String(input.sshConfigAlias ?? input.sshConfigHost ?? existing.sshConfigAlias ?? existing.sshConfigHost ?? "").trim(),
    sftpHost: String(input.sftpHost ?? existing.sftpHost ?? "").trim(),
    sshHost: String(input.sshHost ?? existing.sshHost ?? "").trim(),
    host: String(input.host ?? existing.host ?? host).trim(),
    user: String(input.user ?? input.username ?? existing.user ?? existing.username ?? "").trim(),
    username: String(input.username ?? input.user ?? existing.username ?? existing.user ?? "").trim(),
    maxConcurrentGpus: Number.isInteger(input.maxConcurrentGpus ?? existing.maxConcurrentGpus ?? 1)
      ? Math.max(1, Number(input.maxConcurrentGpus ?? existing.maxConcurrentGpus ?? 1))
      : 1,
    allowedGpuIds: Array.isArray(input.allowedGpuIds ?? existing.allowedGpuIds)
      ? [...(input.allowedGpuIds ?? existing.allowedGpuIds)].map(String)
      : [],
  };
}

function publishLocalApiEvent(type, data) {
  if (!localApiServer) return null;
  return localApiServer.publish({
    type,
    data: {
      ...(data || {}),
      publishedAt: new Date().toISOString(),
    },
  });
}

function filesSummary(files, localBase) {
  const items = Array.isArray(files) ? files : [];
  if (!items.length) return "调用方提供的 runtime manifest";
  const names = items.slice(0, 8).map((item) => {
    const value = typeof item === "string" ? item : String(item && (item.localPath || item.path || item.remoteName) || "");
    if (!value) return "-";
    try { return resolveUploadFilePath(value, localBase); } catch { return value; }
  });
  return `${names.join("、")}${items.length > names.length ? ` 等 ${items.length} 个文件` : ""}`;
}

function readSftpConfig(localPath) {
  const configPath = path.join(localPath, ".vscode", "sftp.json");
  if (!fs.existsSync(configPath)) return null;
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

function patternMatchesPath(lowerPath, pattern) {
  const lowerPattern = String(pattern).toLowerCase();
  if (lowerPattern.startsWith("*.")) {
    return lowerPath.endsWith(lowerPattern.slice(1));
  }
  if (lowerPattern.includes("*")) {
    return wildcardToRegExp(lowerPattern).test(lowerPath);
  }
  return lowerPath === lowerPattern || lowerPath.endsWith(`/${lowerPattern}`);
}

function wildcardToRegExp(pattern) {
  return new RegExp(`^${escapeRegExp(pattern).replace(/\\\*/g, ".*")}$`, "i");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
}

// r26: session records (plugin action/time/device/remote-path facts) WRITES land in the consuming
// project's managed tree, same single-source pattern as upload-state; the old .vscode file stays a
// READ-ONLY source, never migrated, rewritten or deleted, and no old project directories are ever
// enumerated. One fixed file per project is overwritten with the current value — no per-session history.
function projectSessionPath(localPath) {
  return path.join(localPath, "simple_cluster", "state", "simple-sftp", "session.json");
}
function writeLocalSessionRecord(localPath, record) {
  const file = projectSessionPath(localPath);
  let current = path.join(localPath, "simple_cluster");
  const segments = [current];
  for (const part of ["state", "simple-sftp"]) { current = path.join(current, part); segments.push(current); }
  ensureManagedSegmentsSync(segments);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

// r28: handoff markers are written to the remote project's managed state tree instead of the
// remote root. The legacy root-level path stays a read-only source; a broken, empty or unusual
// new marker never falls back to it, so a stale legacy handoff can never resurrect.
const REMOTE_HANDOFF_MANAGED_SEGMENTS = ["simple_cluster", "state", "simple-sftp", "handoff"];

function requireRemoteRoot(remotePath) {
  const root = String(remotePath === undefined || remotePath === null ? "" : remotePath).replace(/\/+$/, "");
  if (!root.startsWith("/")) {
    throw new Error("远端项目根缺失或无效：必须是远端服务器上的 POSIX 绝对路径（不允许相对路径、空值或仅根目录），交接标记只能落在该项目的管理目录下。");
  }
  return root;
}

function safeHandoffMarkerName(markerName) {
  const safeMarkerName = path.posix.basename(String(markerName || DEFAULT_HANDOFF_MARKER));
  if (!safeMarkerName || safeMarkerName === "." || safeMarkerName === "..") {
    throw new Error(`交接标记名称无效：${String(markerName)}`);
  }
  return safeMarkerName;
}

function getRemoteMarkerPath(remotePath, markerName) {
  const root = requireRemoteRoot(remotePath);
  return `${root}/${REMOTE_HANDOFF_MANAGED_SEGMENTS.join("/")}/${safeHandoffMarkerName(markerName)}`;
}

function legacyRemoteMarkerPath(remotePath, markerName) {
  const root = requireRemoteRoot(remotePath);
  return `${root}/${safeHandoffMarkerName(markerName)}`;
}

// r29: the sentinel is only trustworthy when the shell proved every parent step. A bare
// `[ -e ]` on the marker returns false even under a parent that exists but is not searchable,
// and a managed parent that is a symlink could read another project's marker. So the single
// read-only command first proves the project root is a searchable directory, then walks each
// managed parent: symlink, non-directory or non-searchable parents fail closed (exit 62/63/64
// with stderr), and a missing parent under an already-proved searchable chain exits right away
// with M. Only then may the marker itself emit U / R<payload> / M.
function createRemoteHandoffReadCommand(root, markerPath) {
  const steps = [`{ [ -d ${shellQuote(root)} ] && [ -x ${shellQuote(root)} ] || { printf %s 'remote root is not a searchable directory' >&2; exit 61; }; }`];
  let parent = root;
  for (const segment of REMOTE_HANDOFF_MANAGED_SEGMENTS) {
    parent = `${parent}/${segment}`;
    const quotedParent = shellQuote(parent);
    steps.push(`{ if [ -L ${quotedParent} ]; then printf %s 'managed parent is a symlink' >&2; exit 62; fi; if [ -e ${quotedParent} ]; then [ -d ${quotedParent} ] || { printf %s 'managed parent is not a directory' >&2; exit 63; }; [ -x ${quotedParent} ] || { printf %s 'managed parent is not searchable' >&2; exit 64; }; else printf %s M; exit 0; fi; }`);
  }
  const quoted = shellQuote(markerPath);
  // r30 ordinary-file contract: only a regular file may be cat'ed (an existing-but-not-regular
  // marker such as a FIFO/device would block cat under a bare -e, a real regression against the
  // old `-f` reader). Symlink/dir/FIFO/device all report U; a regular-but-unreadable marker keeps
  // the real cat error; M is emitted only when the entry genuinely does not exist.
  steps.push(`{ if [ -L ${quoted} ] || [ -d ${quoted} ]; then printf %s U; elif [ -f ${quoted} ]; then printf %s R; cat ${quoted}; elif [ -e ${quoted} ]; then printf %s U; else printf %s M; fi; }`);
  return steps.join("; ");
}

async function readRemoteHandoffMarker(sftp, markerName) {
  const markerPath = getRemoteMarkerPath(sftp.remotePath, markerName);
  const command = createRemoteHandoffReadCommand(requireRemoteRoot(sftp.remotePath), markerPath);
  const stdout = await runSsh(sftp, command, 15000);
  const text = String(stdout);
  if (text === "M") {
    const legacyPath = legacyRemoteMarkerPath(sftp.remotePath, markerName);
    const legacyCommand = `if [ -f ${shellQuote(legacyPath)} ]; then cat ${shellQuote(legacyPath)}; fi`;
    const legacyStdout = await runSsh(sftp, legacyCommand, 15000);
    const legacyText = legacyStdout.trim();
    return legacyText ? JSON.parse(legacyText) : null;
  }
  if (text === "U") throw new Error(`远端交接标记不可读（符号链接或目录），禁止读取旧路径内容：${markerPath}`);
  if (text.startsWith("R")) {
    const payload = text.slice(1).trim();
    return payload ? JSON.parse(payload) : null;
  }
  throw new Error(`无法判定远端交接标记状态：${markerPath}`);
}

async function writeRemoteHandoffMarker(sftp, markerName, marker, options = {}) {
  const markerPath = getRemoteMarkerPath(sftp.remotePath, markerName);
  const json = `${JSON.stringify(marker, null, 2)}\n`;
  const steps = [];
  let managedPath = requireRemoteRoot(sftp.remotePath);
  for (const segment of REMOTE_HANDOFF_MANAGED_SEGMENTS) {
    managedPath = `${managedPath}/${segment}`;
    const quotedDir = shellQuote(managedPath);
    steps.push(`{ if [ -L ${quotedDir} ]; then exit 65; fi; mkdir -p -m 0700 ${quotedDir}; }`);
  }
  const quotedMarker = shellQuote(markerPath);
  steps.push(`{ if [ -L ${quotedMarker} ]; then exit 66; fi; printf %s ${shellQuote(json)} > ${quotedMarker}; }`);
  const command = steps.join(" && ");
  return withFileResourceLeases([fileResourceInput("写入交接标记", sftp.remotePath, [markerPath], remoteResourceServer(sftp))], async () => {
    if (sftp.sshBinding) await assertBoundSshIdentity(sftp.sshBinding);
    currentApiRequestContext()?.signal?.throwIfAborted();
    currentApiRequestContext()?.assertCurrent?.();
    const relative = path.posix.relative(sftp.remotePath, markerPath);
    const guard = currentRemoteTransferGuard(sftp, [relative], command, options._taskObservationRequired === true);
    return runRemoteBatchSsh(sftp, guard.command, [], 15000,
      { stdinData: guard.header, remoteMutation: true, stage: "写入交接标记" }).then(() =>
        transferOperationLedger.get(String(transferContext.getStore()?.operationId || ""))?.taskObservation);
  }, { localPath: options.localPath, host: sftp.host, port: sftp.port, remotePath: sftp.remotePath, username: sftp.username || "" });
}


function watchTransferProcess(child, onIdle, fileStep = true, filenames = [], remoteMutation, options = {}) {
  const parent = transferContext.getStore();
  if (parent) parent.processStartedAt ||= new Date().toISOString();
  const apiContext = currentApiRequestContext();
  trackTransferResource(child, parent?.operationId, apiContext?.readOnly ? false : remoteMutation);
  let buffer = "", bytes = 0, wireBytes = 0;
  const allowed = new Set(filenames), completed = new Set();
  const observeOnlyIdle = fileStep || Boolean(parent?.observeOnlyIdle);
  const idle = new ProgressInactivity(fileStep ? 120000 : 30000, () => {
    if (observeOnlyIdle) { parent?.markStalled(); return; }
    child.kill(); onIdle(new Error(fileStep ? "文件步骤 120 秒无真实进展，已停止。" : "控制请求 30 秒无有效响应，执行结果待确认。"));
  }, Date.now, observeOnlyIdle);
  const cancellation = options.preserveExecutor ? undefined : parent?.onCancel((reason) => { child.kill(); idle.dispose(); onIdle(new Error(reason)); });
  const cancelledRead = () => { if (parent?.status === "cancelled") return; child.kill(); idle.dispose(); onIdle(apiContext.signal.reason); };
  if (apiContext?.readOnly) {
    apiContext.signal.addEventListener("abort", cancelledRead, { once: true });
    if (apiContext.signal.aborted) cancelledRead();
  }
  if (parent?.status === "cancelled" && !options.preserveExecutor) { child.kill(); idle.dispose(); throw new Error("传输已取消"); }
  const update = (evidence) => {
    if (parent) parent.firstProgressAt ||= new Date().toISOString();
    evidence = { ...evidence, scope: String(evidence.metric === "wire" && options.wireScope || child.pid || child) };
    idle.update(evidence);
    parent?.updateProgress(evidence);
  };
  const receive = (chunk) => {
    if (options.stdoutBytesArePayload === false || (!fileStep && options.stdoutBytesArePayload !== true)) return;
    bytes += chunk.length; update({ phase: "transferring", processedBytes: bytes, metric: "wire" });
  };
  const stderr = (chunk) => {
    buffer += chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (allowed.has(line) && !completed.has(line)) { completed.add(line); update({ phase: options.filenamePhase || "packing", processedFiles: completed.size }); }
      const wirePrefix = "SIMPLE_COMPRESSION_WIRE ";
      if (line.startsWith(wirePrefix)) {
        const count = Number(line.slice(wirePrefix.length));
        if (Number.isSafeInteger(count) && count > wireBytes) { wireBytes = count; update({ phase: "transferring", metric: "wire", processedBytes: count }); }
      }
      if (!line.startsWith("SIMPLE_PROGRESS ")) continue;
      try {
        const item = JSON.parse(line.slice(16));
        if (!["preparing", "hashing", "packing", "transferring", "unpacking", "verifying", "publishing", "distributing"].includes(item.phase)) continue;
        const evidence = { phase: item.phase };
        const keys = ["processedBytes", "processedFiles", "cacheHits", "cacheRehash"];
        if (keys.some(key => item[key] !== undefined && (!Number.isSafeInteger(item[key]) || item[key] < 0))) continue;
        for (const key of keys) if (item[key] !== undefined) evidence[key] = item[key];
        if (["ready", "disabled", "unavailable", "read-failed", "write-failed"].includes(item.cacheStatus)) evidence.cacheStatus = item.cacheStatus;
        if (["processedBytes", "processedFiles"].some(key => evidence[key] !== undefined)) update(evidence);
      } catch {}
    }
    if (buffer.length > 16384) buffer = buffer.slice(-16384);
  };
  child.stderr?.on("data", stderr);
  child.once("close", () => { idle.dispose(); cancellation?.dispose?.(); child.stderr?.off?.("data", stderr); apiContext?.signal.removeEventListener("abort", cancelledRead); });
  child.once("error", () => idle.dispose());
  return { dispose: () => idle.dispose(), receive, update };
}

const remoteRuntimePrograms = new Set();
const remoteRuntimeIdentities = new Map();
function inspectLocalBranchControlRoot(targets, expectedAnchor, focus) {
  if (!extensionContext?.globalStorageUri?.fsPath || !Array.isArray(targets) || !targets.length) cleanupFail("CONTROL_ROOT_UNVERIFIED");
  const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (typeof focus !== "string" || !path.isAbsolute(focus)) cleanupFail("CONTROL_ROOT_UNVERIFIED");
  const namespace = crypto.createHash("sha256").update(key(focus), "utf8").digest("hex");
  const root = path.resolve(extensionContext.globalStorageUri.fsPath, "branch-cleanup-control", namespace);
  if (root.split(/[\\/]+/).some(part => part.toLowerCase() === ".git")) cleanupFail("CONTROL_ROOT_INVALID");
  const contains = (left, right) => {
    const relative = path.relative(key(left), key(right));
    return !relative || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };
  for (const target of targets) {
    if (typeof target !== "string" || !path.isAbsolute(target) || contains(root, target) || contains(target, root))
      cleanupFail("CONTROL_SCOPE_OVERLAP");
  }
  const statePaths = [process.env.SIMPLE_EXPERIMENT_AGENT_STATE_DIR, process.env.SIMPLE_EXPERIMENT_WORKER_STATE_DIR,
    path.join(os.homedir(), ".simple-cluster", "worker-state"), extensionContext.globalStorageUri.fsPath, __dirname].filter(Boolean);
  for (const state of statePaths) {
    if (!path.isAbsolute(state)) cleanupFail("CONTROL_ROOT_UNVERIFIED", "本机状态目录配置不是绝对路径。");
    let physical;
    try { fs.lstatSync(state); physical = fs.realpathSync.native(state); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if ([state, physical].some(candidate => targets.some(target => contains(candidate, target) || contains(target, candidate))))
      cleanupFail("PROTECTED_PATH", "目标与本机现存状态目录重叠：" + state);
  }
  const parsed = path.parse(root), parts = root.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root, anchor;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    let info;
    try { info = fs.lstatSync(cursor, { bigint: true }); }
    catch (error) { if (error?.code === "ENOENT") break; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink() || key(fs.realpathSync.native(cursor)) !== key(cursor)) cleanupFail("CONTROL_ROOT_CHANGED");
    anchor = { path: cursor, device: String(info.dev), inode: String(info.ino) };
  }
  if (!anchor) cleanupFail("CONTROL_ROOT_UNVERIFIED");
  if (expectedAnchor) {
    if (!contains(expectedAnchor.path, root)) cleanupFail("CONTROL_ROOT_CHANGED");
    const info = fs.lstatSync(expectedAnchor.path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || key(fs.realpathSync.native(expectedAnchor.path)) !== key(expectedAnchor.path)
      || String(info.dev) !== expectedAnchor.device || String(info.ino) !== expectedAnchor.inode) cleanupFail("CONTROL_ROOT_CHANGED");
    anchor = expectedAnchor;
  }
  const programs = ["cleanup-local-manager.py", "cleanup-files.py"].map(name => {
    const file = path.join(__dirname, name), info = fs.lstatSync(file, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || key(fs.realpathSync.native(file)) !== key(file)) cleanupFail("CONTROL_ROOT_CHANGED");
    return { path: file, device: String(info.dev), inode: String(info.ino), sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") };
  });
  return { root, anchor, programs };
}
async function prepareLocalBranchControlRoot(spec, targetIdentity, expectedIdentity) {
  const before = inspectLocalBranchControlRoot(spec.targets, spec.observed.anchor, spec.focus);
  if (JSON.stringify(before) !== JSON.stringify(spec.observed)) cleanupFail("CONTROL_ROOT_CHANGED");
  let cursor = before.anchor.path;
  for (const part of path.relative(cursor, before.root).split(path.sep).filter(Boolean)) {
    inspectLocalBranchControlRoot(spec.targets, spec.observed.anchor, spec.focus);
    cursor = path.join(cursor, part);
    try { fs.mkdirSync(cursor, { mode: 0o700 }); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
    inspectLocalBranchControlRoot(spec.targets, spec.observed.anchor, spec.focus);
  }
  const result = await cleanupFileTransport({ node: { id: "branch-control", kind: "local", root: before.root }, root: before.root,
    action: "batch-inspect", authorizationMode: "confirmed_paths", operationId: "control-identity", targets: [] });
  const samePath = (left, right) => process.platform === "win32" ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase() : path.resolve(left) === path.resolve(right);
  if (!result?.ok || typeof result.rootIdentity?.path !== "string" || !samePath(result.rootIdentity.path, before.root) || result.rootIdentity?.machine !== targetIdentity.machine
      || result.rootIdentity?.user !== targetIdentity.user || expectedIdentity && JSON.stringify(result.rootIdentity) !== JSON.stringify(expectedIdentity))
    cleanupFail("CONTROL_ROOT_CHANGED");
  inspectLocalBranchControlRoot(spec.targets, spec.observed.anchor, spec.focus);
  return result.rootIdentity;
}
async function inspectBranchNodeIdentity(params) {
  const node = params?.node;
  if (node?.kind !== "remote" || !node.sshBinding || !path.posix.isAbsolute(String(node.root || ""))) cleanupFail("INVALID_REQUEST");
  const source = directSyncTarget({ host: node.host, username: node.user, port: node.port, remotePath: node.root,
    taskObservationRoot: node.root, projectBoundTarget: true, sshBinding: node.sshBinding }, "分支清理节点", true);
  await assertBoundSshIdentity(source.sshBinding);
  const script = "import json,os,pathlib,socket; p=pathlib.Path('/proc/sys/kernel/random/boot_id'); print(json.dumps({'bootId':p.read_text(encoding='ascii').strip(),'machine':socket.gethostname(),'user':str(os.getuid())}))";
  const output = await runRemoteBatchSsh(source, "python3 -B -X utf8 -c " + shellQuote(script), [], 60000,
    { remoteMutation: false, controlRequest: true, stage: "核实分支节点身份" });
  const identity = JSON.parse(output);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identity?.bootId || "")
      || typeof identity.machine !== "string" || !identity.machine || typeof identity.user !== "string" || !identity.user)
    cleanupFail("NODE_IDENTITY_UNVERIFIED");
  identity.bootId = identity.bootId.toLowerCase();
  return identity;
}
async function inspectBranchPeerPaths(node, paths, timeoutMs = 60000) {
  if (!node?.sshBinding || !Array.isArray(paths) || !paths.length || paths.some(value => typeof value !== "string"
      || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value || /[\x00-\x1f*?\\]/.test(value))) cleanupFail("INVALID_REQUEST");
  const source = directSyncTarget({ host: node.host, username: node.user, port: node.port, remotePath: node.root,
    taskObservationRoot: node.root, projectBoundTarget: true, sshBinding: node.sshBinding }, "分支保护节点", true);
  await assertBoundSshIdentity(source.sshBinding);
  const script = [
    "import json,os,pathlib,re,socket,sys",
    "paths=json.loads(sys.stdin.buffer.read(1048577).rstrip(bytes([0])).decode('utf-8'))",
    "rows=[]",
    "for value in paths:",
    " try:",
    "  info=os.stat(value); rows.append({'path':value,'state':'present','physical':os.path.realpath(value),'device':str(info.st_dev),'inode':str(info.st_ino)})",
    " except FileNotFoundError: rows.append({'path':value,'state':'missing'})",
    "boot=pathlib.Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip().lower()",
    "if not re.fullmatch('[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',boot): raise ValueError('NODE_IDENTITY_UNVERIFIED')",
    "print(json.dumps({'bootId':boot,'machine':socket.gethostname(),'user':str(os.getuid()),'paths':rows},ensure_ascii=False))",
  ].join("\n");
  const output = await runRemoteBatchSsh(source, "python3 -B -X utf8 -c " + shellQuote(script), [JSON.stringify(paths)], timeoutMs,
    { remoteMutation: false, controlRequest: true, stage: "核实分支保护路径身份", ...(timeoutMs === 5000 ? { optionalAliasTimeoutMs: 5000 } : {}) });
  const result = JSON.parse(String(output));
  if (!result || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(result.bootId || "")
      || typeof result.user !== "string" || !/^\d+$/.test(result.user) || typeof result.machine !== "string" || !result.machine
      || !Array.isArray(result.paths) || result.paths.length !== paths.length
      || result.paths.some((row, index) => row.path !== paths[index] || !["present", "missing"].includes(row.state)
        || row.state === "present" && (!path.posix.isAbsolute(String(row.physical || "")) || !/^\d+$/.test(row.device || "") || !/^\d+$/.test(row.inode || ""))))
    cleanupFail("NODE_IDENTITY_UNVERIFIED");
  return result;
}
async function inspectBranchCleanupPeers(row, control) {
  if (!row.branchRootReadOnly || row.node.kind !== "remote") return undefined;
  const classification = await classifyBranchCleanupTarget(row.node, row.targets, row.consumerRoot, { includeProjection: true });
  if (classification.kind !== "branch" || classification.exactRoots?.length !== 1 || !classification._projection)
    cleanupFail("BRANCH_REGISTRATION_UNVERIFIED");
  const selectedId = classification.exactRoots[0], selectedPath = row.targets[0].absolutePath;
  const aliases = [];
  const sameBranch = classification._projection.branches.find(record => record.id === selectedId);
  const aliasWorkers = (sameBranch?.workers || []).filter(worker => worker.id !== row.node.id);
  if (aliasWorkers.length) {
    const selectedIdentity = await inspectBranchPeerPaths(row.node, [selectedPath]);
    if (selectedIdentity.bootId !== control.bootId || selectedIdentity.machine !== control.machine || selectedIdentity.user !== control.user)
      cleanupFail("NODE_IDENTITY_UNVERIFIED");
    const selectedEntry = selectedIdentity.paths[0];
    await Promise.all(aliasWorkers.map(async worker => {
      const alias = { workerId: String(worker.id), host: String(worker.host || ""), path: String(worker.remoteRoot || ""), state: "unknown" };
      if (worker.remoteRoot !== selectedPath) { aliases.push(alias); return; }
      try {
        const binding = await resolveBranchPeerBinding(worker);
        const node = { id: worker.id, kind: "remote", host: binding.alias, user: binding.user, port: binding.port,
          root: worker.remoteRoot, sshBinding: binding };
        const identity = JSON.stringify(binding) === JSON.stringify(row.node.sshBinding) ? selectedIdentity : await inspectBranchPeerPaths(node, [selectedPath], 5000);
        const entry = identity.paths[0];
        if (identity.bootId === selectedIdentity.bootId && identity.user === selectedIdentity.user
            && entry.state === "present" && selectedEntry.state === "present" && entry.physical === selectedEntry.physical
            && entry.device === selectedEntry.device && entry.inode === selectedEntry.inode) alias.state = "same_directory";
        alias.host = binding.alias;
        alias.user = binding.user; alias.hostname = binding.hostname; alias.port = binding.port;
      } catch {
        currentApiRequestContext()?.signal?.throwIfAborted();
        currentApiRequestContext()?.assertCurrent?.();
        // An unrelated or offline alias does not block this target.
      }
      aliases.push(alias);
    }));
    aliases.sort((left, right) => left.workerId.localeCompare(right.workerId));
  }
  const overlaps = (a, b) => a === b || a === "/" || b === "/" || a.startsWith(b + "/") || b.startsWith(a + "/");
  const candidates = [];
  for (const [kind, records] of [["branch", classification._projection.branches], ["ancestor", classification._projection.ancestors]]) {
    for (const record of records) for (const worker of record.workers) {
      // The managed control namespace is deliberately below its configured
      // state container; the container is not itself a deletion target.
      const values = worker.protectedPaths.filter(value => !(value === control.stateRoot && value === worker.controlContainer
        && (control.root === value || control.root.startsWith(value.replace(/\/+$/, "") + "/"))
        && !overlaps(value, selectedPath)));
      if (kind === "ancestor") values.push(worker.remoteRoot);
      const paths = [...new Set(values.filter(value => overlaps(value, selectedPath) || overlaps(value, control.root)))].sort();
      if (paths.length) candidates.push({ kind, id: record.id, worker, paths });
    }
  }
  if (!candidates.length) return { target: null, peers: [], aliases };
  const allPaths = [...new Set(candidates.flatMap(candidate => candidate.paths))].sort();
  const target = await inspectBranchPeerPaths(row.node, allPaths);
  if (target.bootId !== control.bootId || target.machine !== control.machine || target.user !== control.user) cleanupFail("NODE_IDENTITY_UNVERIFIED");
  const byPath = new Map(target.paths.map(item => [item.path, item]));
  const cache = new Map(), routes = new Map(), peers = [];
  for (const candidate of candidates) {
    const worker = candidate.worker;
    const route = JSON.stringify([worker.host, worker.user || "", worker.port || 22]);
    let binding, identity;
    try {
      if (!routes.has(route)) routes.set(route, await resolveBranchPeerBinding(worker));
      binding = routes.get(route);
      const key = JSON.stringify([binding, candidate.paths]);
      if (!cache.has(key)) {
        if (JSON.stringify(binding) === JSON.stringify(row.node.sshBinding))
          cache.set(key, { ...target, paths: candidate.paths.map(value => byPath.get(value)) });
        else {
          const peer = { id: worker.id, kind: "remote", host: binding.alias, user: binding.user, port: binding.port,
            root: worker.remoteRoot, sshBinding: binding };
          cache.set(key, await inspectBranchPeerPaths(peer, candidate.paths));
        }
      }
      identity = cache.get(key);
    } catch (error) {
      currentApiRequestContext()?.signal?.throwIfAborted();
      currentApiRequestContext()?.assertCurrent?.();
      if (candidate.kind !== "branch" || candidate.id !== selectedId) throw error;
      if (!aliases.some(item => item.workerId === String(worker.id) && item.host === String(worker.host || "")))
        aliases.push({ workerId: String(worker.id), host: String(worker.host || ""), path: String(worker.remoteRoot || ""), state: "unknown" });
      continue;
    }
    if (identity.bootId === target.bootId) for (const item of identity.paths) {
      const local = byPath.get(item.path);
      if (item.state === "present" && local?.state === "present" && item.physical === local.physical
          && item.device === local.device && item.inode === local.inode)
        cleanupFail("PROTECTED_PATH", `分支目标或控制根与登记项目的现存保护路径重叠：${item.path}`);
    }
    peers.push({ kind: candidate.kind, id: candidate.id, workerId: worker.id, binding, identity });
  }
  peers.sort((a, b) => JSON.stringify([a.kind, a.id, a.workerId, a.binding]).localeCompare(JSON.stringify([b.kind, b.id, b.workerId, b.binding])));
  return { target, peers, aliases };
}
async function inspectBranchControlRoot(params) {
  const node = params?.node, targets = params?.targets, focusTarget = params?.focusTarget, stateRoot = params?.stateRoot || "", protectedPaths = params?.protectedPaths || [], runtimeBinding = params?.runtimeBinding, expectedAnchor = params?.expectedAnchor;
  const protectedTargets = params?.protectedTargets || [focusTarget];
  if (node?.kind !== "remote" || !path.posix.isAbsolute(String(node.root || "")) || !Array.isArray(targets) || !targets.length
      || typeof stateRoot !== "string" || stateRoot && (!path.posix.isAbsolute(stateRoot) || path.posix.normalize(stateRoot) !== stateRoot || /[\x00-\x1f*?\\]/.test(stateRoot))
      || !targets.includes(focusTarget) || runtimeBinding !== undefined && (!runtimeBinding || !/^[a-f0-9]{32}$/.test(runtimeBinding.branchId || "") || !/^worker-[1-9][0-9]*$/.test(runtimeBinding.workerKey || ""))
      || !Array.isArray(protectedPaths) || !Array.isArray(protectedTargets) || !protectedTargets.length
      || [...targets, ...protectedPaths, ...protectedTargets].some(value => typeof value !== "string" || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value || /[\x00-\x1f*?\\]/.test(value)))
    cleanupFail("INVALID_REQUEST");
  const source = directSyncTarget({ host: node.host, username: node.user, port: node.port, remotePath: node.root,
    taskObservationRoot: node.root, projectBoundTarget: true, ...(node.sshBinding ? { sshBinding: node.sshBinding } : {}) }, "分支清理节点", true);
  if (source.sshBinding) await assertBoundSshIdentity(source.sshBinding);
  const script = [
    "import hashlib,json,os,pathlib,re,socket,stat,sys",
    "req=json.loads(sys.stdin.buffer.read(1048577).rstrip(bytes([0])).decode('utf-8'))",
    "targets=req.get('targets')",
    "if not isinstance(targets,list) or not targets: raise ValueError('INVALID_TARGETS')",
    "base=req.get('stateRoot') or os.environ.get('SIMPLE_EXPERIMENT_WORKER_STATE_DIR')",
    "if not base:",
    " candidate=os.path.join(os.path.expanduser('~'),'.simple-cluster','worker-state')",
    " if os.path.isdir(candidate) and not os.path.islink(candidate) and os.path.realpath(candidate)==candidate: base=candidate",
    "if not isinstance(base,str) or not os.path.isabs(base) or base=='/' or os.path.normpath(base)!=base or any(ord(ch)<32 or ch in '*?\\\\' for ch in base): raise ValueError('CONTROL_ROOT_INVALID')",
    "binding=req.get('runtimeBinding')",
    "if binding is not None and (not isinstance(binding,dict) or not re.fullmatch('[a-f0-9]{32}',str(binding.get('branchId') or '')) or not re.fullmatch('worker-[1-9][0-9]*',str(binding.get('workerKey') or ''))): raise ValueError('INVALID_RUNTIME_BINDING')",
    "focus=req.get('focusTarget')",
    "control=os.path.join(base,'branch-runtimes',binding['branchId'],binding['workerKey']) if binding is not None else os.path.join(base,'branch-cleanup',hashlib.sha256(focus.encode('utf-8')).hexdigest())",
    "if '.git' in [part.lower() for part in control.split('/')]: raise ValueError('CONTROL_ROOT_INVALID')",
    "for target in targets:",
    " if not isinstance(target,str) or not os.path.isabs(target) or os.path.normpath(target)!=target or any(ord(ch)<32 or ch in '*?\\\\' for ch in target): raise ValueError('INVALID_TARGETS')",
    "protected=req.get('protectedPaths') or []",
    "protected_targets=req.get('protectedTargets') or [focus]",
    "if focus not in targets: raise ValueError('INVALID_TARGETS')",
    "for target in protected_targets:",
    " if not isinstance(target,str) or not os.path.isabs(target) or os.path.normpath(target)!=target or any(ord(ch)<32 or ch in '*?\\\\' for ch in target): raise ValueError('INVALID_TARGETS')",
    " for candidate in (target,os.path.realpath(target)):",
    "  if os.path.commonpath((control,candidate)) in (control,candidate): raise ValueError('CONTROL_SCOPE_OVERLAP')",
    "if not isinstance(protected,list): raise ValueError('INVALID_PROTECTED_PATHS')",
    "checked=[]",
    "for value in protected:",
    " if not isinstance(value,str) or not os.path.isabs(value) or os.path.normpath(value)!=value or any(ord(ch)<32 or ch in '*?\\\\' for ch in value): raise ValueError('INVALID_PROTECTED_PATHS')",
    " try: info=os.lstat(value)",
    " except FileNotFoundError:",
    "  checked.append({'path':value,'physical':os.path.realpath(value),'state':'missing'}); continue",
    " if not (stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or stat.S_ISREG(info.st_mode)): raise ValueError('PROTECTED_PATH_TYPE_UNKNOWN')",
    " physical=os.path.realpath(value)",
    " conflict=any(os.path.commonpath((target,value)) in (target,value) or os.path.commonpath((target,physical)) in (target,physical) for target in protected_targets)",
    " actual=os.stat(value)",
    " checked.append({'path':value,'physical':physical,'state':'present','overlaps':conflict,'device':str(actual.st_dev),'inode':str(actual.st_ino),'type':'directory' if stat.S_ISDIR(info.st_mode) else 'link' if stat.S_ISLNK(info.st_mode) else 'file'})",
    "cursor='/'; anchor=None",
    "for part in control.strip('/').split('/'):",
    " cursor=os.path.join(cursor,part)",
    " try: st=os.lstat(cursor)",
    " except FileNotFoundError: break",
    " if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode) or os.path.realpath(cursor)!=cursor: raise ValueError('CONTROL_PATH_INVALID')",
    " anchor={'path':cursor,'device':str(st.st_dev),'inode':str(st.st_ino)}",
    "if anchor is None: raise ValueError('CONTROL_ROOT_INVALID')",
    "expected=req.get('expectedAnchor')",
    "if expected is not None:",
    " if not isinstance(expected,dict) or not isinstance(expected.get('path'),str) or os.path.commonpath((control,expected['path']))!=expected['path']: raise ValueError('CONTROL_ROOT_CHANGED')",
    " info=os.lstat(expected['path'])",
    " if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or os.path.realpath(expected['path'])!=expected['path'] or str(info.st_dev)!=expected.get('device') or str(info.st_ino)!=expected.get('inode'): raise ValueError('CONTROL_ROOT_CHANGED')",
    " anchor=expected",
    "boot=pathlib.Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()",
    "if not re.fullmatch('[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}',boot): raise ValueError('NODE_IDENTITY_UNVERIFIED')",
    "print(json.dumps({'root':control,'stateRoot':base,'anchor':anchor,'machine':socket.gethostname(),'user':str(os.getuid()),'bootId':boot.lower(),'protectedPaths':checked},ensure_ascii=False))",
  ].join("\n");
  const output = await runRemoteBatchSsh(source, "python3 -B -X utf8 -c " + shellQuote(script), [JSON.stringify({ targets, focusTarget, stateRoot, protectedPaths, protectedTargets, runtimeBinding, expectedAnchor })], 60000,
    { remoteMutation: false, controlRequest: true, stage: "分支清理状态目录只读检查" });
  const value = JSON.parse(output);
  if (!value || typeof value.root !== "string" || !path.posix.isAbsolute(value.root) || !value.anchor || !value.machine || !value.user)
    cleanupFail("CONTROL_ROOT_UNVERIFIED");
  return value;
}
async function ensureRemoteRuntimeProgram(source, runtime) {
  // One bounded installer transaction per node and engine version: content
  // addressed exclusive install/verification inside the managed program area.
  // When a root identity is already known it travels in the request and the
  // installer must observe the same verified root; the first install verifies
  // the real selected root and binds the returned identity to this exact
  // node/root/version key. Missing identity is never a license for any path.
  const prepareOnce = async () => {
    const output = await runRemoteBatchSsh(source, remoteRuntimePrepareCommand(shellQuote), [JSON.stringify(runtime.request)], 60000,
      { remoteMutation: true, stage: "清理程序准备" });
    let result = null;
    try { result = JSON.parse(String(output)); } catch { result = null; }
    if (!result?.ok || !["installed", "verified"].includes(result.state)
      || result.runtimeSha256 !== runtime.sha256 || result.programRelativePath !== runtime.programRelativePath
      || !result.rootIdentity || typeof result.rootIdentity.path !== "string") {
      cleanupFail(result?.error?.code || "RUNTIME_PROGRAM_PREPARE_FAILED", result?.error?.message, result?.error || {});
    }
    if (runtime.request.rootIdentity && JSON.stringify(result.rootIdentity) !== JSON.stringify(runtime.request.rootIdentity)) cleanupFail("ROOT_IDENTITY_CHANGED");
    remoteRuntimeIdentities.set(runtime.cacheKey, result.rootIdentity);
    remoteRuntimePrograms.add(runtime.cacheKey);
    return result.rootIdentity;
  };
  try {
    return await prepareOnce();
  } catch (error) {
    if (runtime.request.controlAnchor || String(error?.code || "") !== "ROOT_IDENTITY_CHANGED" || !runtime.request.rootIdentity) throw error;
    // The root itself was recreated since the last session: rebind exactly once
    // against the freshly verified root; never install against an unverified path.
    remoteRuntimeIdentities.delete(runtime.cacheKey);
    delete runtime.request.rootIdentity;
    return await prepareOnce();
  }
}

// Bind the runtime to the actual account and an independently inspected root.
// This prepares no target and grants no permission to remove one.
async function prepareBoundCleanupRuntime(source, node, script, spec, targetIdentity, expectedIdentity) {
  if (!source.sshBinding || !spec || !Array.isArray(spec.targets) || !spec.targets.length
      || !spec.targets.includes(spec.focusTarget) || !targetIdentity) cleanupFail("CONTROL_ROOT_UNVERIFIED");
  const observed = await inspectBranchControlRoot({ node, targets: spec.targets, focusTarget: spec.focusTarget,
    stateRoot: spec.stateRoot || "", protectedPaths: spec.protectedPaths || [], protectedTargets: spec.protectedTargets, expectedAnchor: spec.observed?.anchor });
  const original = spec.observed;
  if (!original || observed.machine !== targetIdentity.machine || observed.user !== targetIdentity.user
      || observed.root !== original.root || observed.stateRoot !== original.stateRoot || observed.machine !== original.machine
      || observed.user !== original.user || observed.bootId !== original.bootId || JSON.stringify(observed.anchor) !== JSON.stringify(original.anchor)
      || !Array.isArray(original.protectedPaths) || observed.protectedPaths.length !== original.protectedPaths.length
      || observed.protectedPaths.some((item, index) => {
        const prior = original.protectedPaths[index];
        if (JSON.stringify(item) === JSON.stringify(prior)) return false;
        return !(expectedIdentity && prior?.state === "missing" && item.state === "present" && item.type === "directory" && item.path === prior.path
          && item.physical === prior.physical && (observed.root === item.path || observed.root.startsWith(item.path.replace(/\/+$/, "") + "/")));
      })) cleanupFail("CONTROL_ROOT_CHANGED");
  if (observed.protectedPaths.some(row => row.state === "present" && row.overlaps)) cleanupFail("CONTROL_SCOPE_OVERLAP");
  const anchor = { ...observed.anchor, machine: observed.machine, user: observed.user };
  const runtime = runtimePrepareRequest({ root: observed.root, source: script, controlAnchor: anchor });
  runtime.cacheKey = JSON.stringify([node.sshBinding, observed.root, anchor, runtime.sha256]);
  const known = expectedIdentity || remoteRuntimeIdentities.get(runtime.cacheKey);
  if (known) runtime.request.rootIdentity = known;
  const identity = await ensureRemoteRuntimeProgram(source, runtime);
  if (identity.machine !== targetIdentity.machine || identity.user !== targetIdentity.user || identity.path !== observed.root)
    cleanupFail("CONTROL_ROOT_CHANGED");
  return { runtime, identity };
}

async function observeLocalFastExit(request) {
  const control = request.controlRootIdentity, root = request.rootIdentity;
  if (!control || !root || !/^[a-f0-9]{64}$/.test(String(request.cleanupDigest || ""))
      || !/^cleanup-[a-f0-9]{32}$/.test(String(request.operationId || ""))
      || request.reviewInstance !== undefined && !/^[a-f0-9]{48}$/.test(String(request.reviewInstance))) cleanupFail("CLEANUP_IDENTITY_INVALID");
  const inspectControl = async () => cleanupFileTransport({ node: { kind: "local", root: control.path }, root: control.path,
    action: "batch-inspect", authorizationMode: "confirmed_paths", operationId: "control-identity", targets: [] });
  const same = require("node:util").isDeepStrictEqual;
  if (!same((await inspectControl()).rootIdentity, control)) cleanupFail("CONTROL_ROOT_CHANGED");
  const marker = path.join(control.path, request.operationId + (request.reviewInstance ? "." + request.reviewInstance : "") + ".exit.json");
  let receipt;
  try {
    const info = fs.lstatSync(marker);
    const canonical = fs.realpathSync.native(marker);
    const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8192 || key(canonical) !== key(marker)) cleanupFail("CLEANUP_EXIT_RECORD_INVALID");
    const handle = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(handle), current = fs.lstatSync(marker);
      if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || opened.size > 8192
          || opened.dev !== info.dev || opened.ino !== info.ino || current.dev !== info.dev || current.ino !== info.ino)
        cleanupFail("CLEANUP_EXIT_RECORD_INVALID");
      receipt = JSON.parse(fs.readFileSync(handle, "utf8"));
    } finally { fs.closeSync(handle); }
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, state: "unknown", rootIdentity: root };
    throw error;
  }
  if (!same((await inspectControl()).rootIdentity, control) || receipt?.schemaVersion !== 1
      || receipt.operationId !== request.operationId || receipt.digest !== request.cleanupDigest
      || (receipt.reviewInstance || undefined) !== request.reviewInstance
      || receipt.action !== (request.managedAction || "delete-fast") || !Number.isInteger(receipt.exitCode)
      || receipt.notStarted !== undefined && (receipt.notStarted !== true || receipt.exitCode === 0)
      || !same(receipt.rootIdentity, root) || !same(receipt.controlRootIdentity, control)) cleanupFail("CLEANUP_EXIT_RECORD_INVALID");
  const executor = { dead: true, exitCode: receipt.exitCode, ...(receipt.notStarted === true ? { notStarted: true } : {}) };
  if (receipt.exitCode !== 0) return { ok: true, state: "failed", rootIdentity: root, executor };
  if (request.managedAction === "prune-isolation-parents") {
    const proof = await cleanupFileTransport({ node: request.node, root: request.root, rootIdentity: root,
      action: "check-isolation-parents", entries: request.entries, destinations: request.destinations });
    const verified = same(proof.rootIdentity, root) && proof.state === "completed" && Array.isArray(proof.targets) && Array.isArray(request.entries)
      && proof.targets.length === request.entries.length
      && proof.targets.every((item, i) => item.relativePath === request.entries[i].relativePath && item.status === "gone");
    return { ok: true, state: verified ? "completed" : "unknown", rootIdentity: proof.rootIdentity, executor, verification: proof };
  }
  const proof = await cleanupFileTransport({ node: request.node, root: request.root, rootIdentity: root,
    action: "batch-verify", authorizationMode: "confirmed_paths", entries: request.entries });
  const verified = same(proof.rootIdentity, root) && Array.isArray(proof.targets) && Array.isArray(request.entries) && proof.targets.length === request.entries.length
    && proof.targets.every((item, i) => item.relativePath === request.entries[i].relativePath && item.status === "gone");
  return { ok: true, state: verified ? "completed" : "unknown",
    rootIdentity: proof.rootIdentity, executor, verification: proof };
}

async function cleanupFileTransport(request) {
  const node = request.node;
  const recoverySshBinding = request.recoverySshBinding;
  if (recoverySshBinding) { request = { ...request }; delete request.recoverySshBinding; }
  let output;
  const script = fs.readFileSync(path.join(__dirname, "cleanup-files.py"), "utf8");
  if (node?.kind === "local") {
    if (!path.isAbsolute(node.root)) cleanupFail("UNSAFE_ROOT");
    if (request.action === "local-fast-observe") return observeLocalFastExit(request);
    const completePreview = request.action === "batch-inspect";
    const managed = ["delete-fast", "prune-isolation-parents"].includes(request.action)
      && request.controlRootIdentity && request.cleanupDigest;
    if (managed && (currentApiRequestContext()?.signal?.aborted || transferContext.getStore()?.status === "cancelled")) {
      const error = new Error("CLEANUP_CANCELLED_BEFORE_START");
      error.cleanupNotStarted = true;
      throw error;
    }
    output = await new Promise((resolve, reject) => {
      const program = path.join(__dirname, managed ? "cleanup-local-manager.py" : "cleanup-files.py");
      const bootstrap = "import hashlib,sys; p=sys.argv[1]; b=open(p,'rb').read(); hashlib.sha256(b).hexdigest()!=sys.argv[2] and sys.exit('RUNTIME_PROGRAM_CHANGED'); exec(compile(b,p,'exec'),{'__file__':p,'__name__':'__main__'})";
      const args = managed ? ["-B", "-X", "utf8", "-c", bootstrap, program, request.programBinding?.[0]?.sha256 || ""]
        : ["-B", "-X", "utf8", program];
      const child = spawn(process.platform === "win32" ? "python" : "python3", args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let text = "";
      const decoder = new (require("node:string_decoder").StringDecoder)("utf8");
      let previewError = "";
      const errorDecoder = new (require("node:string_decoder").StringDecoder)("utf8");
      child.stderr.on("data", chunk => { previewError += errorDecoder.write(chunk); });
      const monitor = watchTransferProcess(child, reject, true, [], !["inspect", "check", "batch-inspect", "batch-verify", "inspect-isolation-parents", "check-isolation-parents"].includes(request.action),
        { preserveExecutor: Boolean(managed) });
      child.stdout.on("data", chunk => {
        text += decoder.write(chunk);
        if (!completePreview && !managed && text.length > 16 * 1024 * 1024) { child.kill(); reject(new Error("INVENTORY_LIMIT")); }
      });
      child.on("error", error => { monitor.dispose(); reject(error); });
      child.on("close", async code => {
        monitor.dispose(); text += decoder.end();
        previewError += errorDecoder.end();
        if (managed) {
          let proof;
          try { proof = await observeLocalFastExit({ ...request, action: "local-fast-observe", managedAction: request.action }); }
          catch (error) { error.executorOutput = text + previewError; reject(error); return; }
          if (!proof.executor?.dead || !Number.isInteger(proof.executor.exitCode)) {
            reject(Object.assign(new Error(previewError ? `LOCAL_CLEANUP_EXIT_UNKNOWN: ${previewError}` : "LOCAL_CLEANUP_EXIT_UNKNOWN"),
              { managerExitCode: code, executorOutput: text + previewError })); return;
          }
          if (proof.executor.exitCode !== 0) {
            reject(Object.assign(new Error(previewError || "LOCAL_CLEANUP_FAILED"),
              { localExecutorExited: true, exitCode: proof.executor.exitCode, executorOutput: text + previewError,
                ...(proof.executor.notStarted === true ? { cleanupNotStarted: true, mutationStarted: false } : {}) })); return;
          }
          if (code !== 0) { reject(new Error("LOCAL_CLEANUP_MANAGER_FAILED")); return; }
          if (proof.state !== "completed") { reject(new Error("LOCAL_CLEANUP_ABSENCE_UNVERIFIED")); return; }
          resolve(text); return;
        }
        code === 0 ? resolve(text) : reject(Object.assign(new Error(previewError ? `LOCAL_CLEANUP_FAILED: ${previewError}` : "LOCAL_CLEANUP_FAILED"),
          { ...(Number.isInteger(code) ? { localExecutorExited: true, exitCode: code } : {}), executorOutput: text + previewError }));
      });
      child.stdin.on("error", () => {}); child.stdin.end(JSON.stringify(request));
    });
  } else {
    const source = directSyncTarget({ host: node.host, username: node.user, port: node.port, remotePath: node.root,
      ...(request.branchRootReadOnly === true || node.sshBinding ? { taskObservationRoot: node.root, projectBoundTarget: true, ...(node.sshBinding ? { sshBinding: node.sshBinding } : {}) } : {}) }, "清理节点", true);
    if (recoverySshBinding) {
      source.recoverySshBinding = recoverySshBinding;
      // Recovery must use the frozen alias and its authentication options,
      // not merely verify it before connecting with a different argv.
      if (!source.sshBinding) {
        if (recoverySshBinding.requestedUser !== String(node.user || "")
            || recoverySshBinding.requestedPort !== normalizeSshPort(node.port, 22)) cleanupFail("SSH_BINDING_CHANGED");
        source.sshBinding = boundSshIdentity(recoverySshBinding, node.host, recoverySshBinding.user, recoverySshBinding.port);
      }
    }
    if (source.sshBinding) {
      try { await assertBoundSshIdentity(source.sshBinding); }
      catch (error) {
        if (["managed-fast-start", "managed-start"].includes(request.action) && request.controlSpec && request.controlRootIdentity) {
          if (!error || typeof error !== "object") error = new Error(String(error));
          error.cleanupNotStarted = true;
        }
        throw error;
      }
    }
    // The frozen, fully specified node is the authority for this exact operation.
    // Never merge an active profile or require a second spelling of an SSH alias.
    // SSH authentication and canonical root/parent checks still apply.
    // The engine executes only as the pinned program in the managed program
    // area; requests cross as bounded stdin, never as an argv source copy.
    if (!path.isAbsolute(node.root)) cleanupFail("UNSAFE_ROOT");
    const boundRead = ["batch-inspect", "inspect", "inventory", "check", "batch-verify", "batch-observe", "managed-observe", "managed-fast-observe", "inspect-isolation-parents", "check-isolation-parents"].includes(request.action);
    if (request.branchRootReadOnly === true || boundRead) {
      if (request.branchRootReadOnly === true && (request.action !== "batch-inspect" || request.authorizationMode !== "confirmed_paths")) cleanupFail("INVALID_REQUEST");
      const code = Buffer.from(script, "utf8");
      const body = Buffer.from(JSON.stringify(request), "utf8");
      const header = Buffer.from(code.length.toString(16).padStart(16, "0"), "ascii");
      // The remote launcher also checks the action before evaluating the received
      // engine. The request remains on stdin; no program or preview file is installed.
      const launcher = [
        "import io,json,re,sys",
        "s=sys.stdin.buffer; h=s.read(16)",
        "if not re.fullmatch(b'[0-9a-f]{16}',h): raise ValueError('INVALID_FRAME')",
        "n=int(h,16)",
        "if not 0<n<=262144: raise ValueError('INVALID_FRAME')",
        "c=s.read(n); b=s.read(33554433)",
        "if len(c)!=n or len(b)>33554432: raise ValueError('INVALID_FRAME')",
        "r=json.loads(b.rstrip(bytes([0])))",
        "if not isinstance(r,dict) or r.get('action') not in ('batch-inspect','inspect','inventory','check','batch-verify','batch-observe','managed-observe','managed-fast-observe','inspect-isolation-parents','check-isolation-parents'): raise ValueError('READ_ONLY_ACTION_REQUIRED')",
        "if r.get('branchRootReadOnly') is True and (r.get('action')!='batch-inspect' or r.get('authorizationMode')!='confirmed_paths'): raise ValueError('READ_ONLY_ACTION_REQUIRED')",
        "sys.stdin=io.TextIOWrapper(io.BytesIO(b),encoding='utf-8')",
        "exec(compile(c,'<cleanup-read-only>','exec'),{'__name__':'__main__'})",
      ].join("\n");
      output = await runRemoteBatchSsh(source, "python3 -B -X utf8 -c " + shellQuote(launcher), [], 60000,
        { remoteMutation: false, stage: "分支目录只读预览", stdinData: Buffer.concat([header, code, body]), completeCleanupInventory: true });
      const result = JSON.parse(String(output));
      return result;
    }
    if (source.sshBinding && ["managed-fast-start", "managed-start"].includes(request.action) && request.controlSpec && request.controlRootIdentity) {
      let prepared;
      try {
        prepared = await prepareBoundCleanupRuntime(source, request.controlSpec.boundNode || node, script, request.controlSpec, request.rootIdentity, request.controlRootIdentity);
        await assertBoundSshIdentity(source.sshBinding);
      } catch (error) {
        // The remote window launch has not been called yet. Preparing the
        // separate control root cannot mutate any confirmed target.
        if (!error || typeof error !== "object") error = new Error(String(error));
        error.cleanupNotStarted = true;
        throw error;
      }
      const program = prepared.identity.path.replace(/\/+$/, "") + "/" + prepared.runtime.programRelativePath;
      const guardedRequest = { ...request, ...(request.action === "managed-start" ? { cleanupInstanceId: crypto.randomBytes(16).toString("hex") } : {}), admissionScript: remoteAdmissionScript,
        admissionSha256: crypto.createHash("sha256").update(remoteAdmissionScript, "utf8").digest("hex") };
      output = await runRemoteBatchSsh(source, remoteRuntimeCommand(program, shellQuote), [JSON.stringify(guardedRequest)], 60000,
        { remoteMutation: true, cleanupLaunch: true, stage: "受管清理窗口启动" });
      return JSON.parse(String(output));
    }
    if (node.sshBinding) cleanupFail("BRANCH_CLEANUP_CONTROL_ROOT_REQUIRED", "分支清理尚未绑定独立程序和状态目录，未安装程序或处理目标。");
    const runtime = runtimePrepareRequest({ root: node.root, source: script });
    runtime.cacheKey = JSON.stringify([node.host, node.port ?? 22, node.user ?? "", node.root, runtime.sha256, node.sshBinding || null]);
    const knownIdentity = remoteRuntimeIdentities.get(runtime.cacheKey);
    if (knownIdentity) runtime.request.rootIdentity = knownIdentity;
    const programPath = node.root.replace(/\/+$/, "") + "/" + runtime.programRelativePath;
    const command = remoteRuntimeCommand(programPath, shellQuote);
    const options = { remoteMutation: !["check", "inspect", "inventory", "verify", "managed-observe", "batch-inspect", "batch-verify", "inspect-isolation-parents", "check-isolation-parents"].includes(request.action), stage: "PLAN 安全文件操作" };
    const missingProgram = error => /can't open file|No such file or directory|RUNTIME_PROGRAM_MISSING|RUNTIME_CODE_MISMATCH/i.test(String(error?.stderr || "") + String(error?.message || ""));
    if (!remoteRuntimePrograms.has(runtime.cacheKey)) await ensureRemoteRuntimeProgram(source, runtime);
    try {
      if (source.sshBinding) await assertBoundSshIdentity(source.sshBinding);
      if (["delete-fast", "prune-isolation-parents", "isolate", "move", "delete", "restore", "settle"].includes(request.action)) {
        const paths = Array.isArray(request.entries) ? request.entries.map(item => item.relativePath)
          : [request.target?.relativePath, request.target?.destination].filter(value => typeof value === "string" && value);
        const guarded = guardedRemoteWrite(node.root, paths, request.operationId, crypto.randomBytes(16).toString("hex"),
          command, shellQuote, false, [], [], false);
        output = await runRemoteBatchSsh(source, guarded.command, [], 60000,
          { ...options, stdinData: Buffer.concat([guarded.header, Buffer.from(JSON.stringify(request), "utf8")]) });
      } else {
        const runtimeRequest = request.action === "managed-start" ? { ...request, admissionScript: remoteAdmissionScript,
          admissionSha256: crypto.createHash("sha256").update(remoteAdmissionScript, "utf8").digest("hex"),
          cleanupInstanceId: crypto.randomBytes(16).toString("hex") } : request;
        output = await runRemoteBatchSsh(source, command, [JSON.stringify(runtimeRequest)], 60000, options);
      }
    } catch (error) {
      if (options.remoteMutation || !missingProgram(error)) throw error;
      // Read-only queries may reinstall a missing pinned program and retry.
      // A mutation with a lost response is never replayed automatically.
      remoteRuntimePrograms.delete(runtime.cacheKey);
      await ensureRemoteRuntimeProgram(source, runtime);
      if (source.sshBinding) await assertBoundSshIdentity(source.sshBinding);
      output = await runRemoteBatchSsh(source, command, [JSON.stringify(request)], 60000, options);
    }
  }
  const result = JSON.parse(String(output));
  // A parsed local error is returned only after this exact child exited with
  // code zero; an interrupted client or a signalled child cannot prove exit.
  if (node?.kind === "local" && result?.ok === false && result.error) {
    result.error.localExecutorExited = true;
    result.error.exitCode = 0;
    result.error.executorOutput = String(output);
  }
  if (node?.kind === "remote" && ["delete-fast", "prune-isolation-parents"].includes(request.action) && result?.ok === false && result.error) {
    result.error.remoteExecutorExited = true;
    result.error.exitCode = 0;
    result.error.executorOutput = String(output);
  }
  return result;
}

async function runSsh(sftp, command, timeout, { foregroundRead = false, nonInteractive = false } = {}) {
  if (sftp.sshBinding) await assertBoundSshIdentity(sftp.sshBinding);
  currentApiRequestContext()?.signal?.throwIfAborted();
  currentApiRequestContext()?.assertCurrent?.();
  const args = getSshArgs(sftp, command);
  return new Promise((resolve, reject) => {
    const child = execFile("ssh", foregroundRead && nonInteractive ? ["-n", "-o", "BatchMode=yes", ...args] : args, { timeout: 0, windowsHide: true, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(stderr || error.message);
        failure.stderr = stderr;
        const classified = classifySftpFailure(failure, sftp, {
          command,
          sshStderr: stderr,
          sshCode: error.code,
        });
        // Only this foreground SSH child's normal exit can release its read lease.
        if (foregroundRead && !child.killed && !error.killed && !child.signalCode && !error.signal
            && child.exitCode === error.code && Number.isInteger(error.code) && error.code > 0 && error.code < 255)
          classified.remoteReadExited = true;
        reject(classified);
        return;
      }
      resolve(stdout);
    });
    const monitor = watchTransferProcess(child, reject, true, [], undefined, { stdoutBytesArePayload: false });
    child.stdout?.on("data", monitor.receive);
  });
}

async function handleSavedDocument(document) {
  if (!document || !["file", "vscode-remote"].includes(document.uri.scheme)) return;

  const cfg = vscode.workspace.getConfiguration("simpleSftp");
  if (!cfg.get("uploadOnSave")) return;

  let documentHostPath;
  try {
    documentHostPath = workspaceHostPathForUri(document.uri);
  } catch (error) {
    vscode.window.showWarningMessage(`SimpleSFTP 保存时上传已阻止：${formatError(error)}`);
    return;
  }
  const workspaceFolder = getWorkspaceFolderForFile(documentHostPath);
  if (!workspaceFolder) return;

  const localPath = getWorkspaceRoot(workspaceFolder);
  const sftp = readSftpConfig(localPath);
  if (!sftp || !sftp.remotePath || !sftp.host) return;

  disableExternalUploadOnSave(localPath);
  enqueueWorkspaceUpload(localPath, () => uploadChangedLocalFiles({ localPath, sftp }));
}

function enqueueWorkspaceUpload(localPath, task) {
  const key = localPath.toLowerCase();
  const previous = uploadQueues.get(key) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(task)
    .catch((error) => {
      vscode.window.showWarningMessage(`SimpleSFTP 保存时上传失败：${formatError(error)}`);
    })
    .finally(() => {
      if (uploadQueues.get(key) === next) {
        uploadQueues.delete(key);
      }
    });
  uploadQueues.set(key, next);
}

async function uploadChangedLocalFiles({ localPath, sftp }) {
  return withHostOperationLease("upload-on-save", "保存时上传", localPath, () => uploadChangedLocalFilesCore({ localPath, sftp }));
}

async function uploadChangedLocalFilesCore({ localPath, sftp }) {
  const currentTarget = () => {
    if (!vscode.workspace.getConfiguration("simpleSftp").get("uploadOnSave"))
      throw new Error("保存时上传已关闭，本次未上传。");
    const current = readSftpConfig(localPath);
    assertTransferTargetUnchanged(sftp, current);
    if (JSON.stringify(current.ignore) !== JSON.stringify(sftp.ignore))
      throw new Error("保存时上传的忽略规则已变化，本次未上传。");
    return current;
  };
  currentTarget();
  await confirmTransferPath({ localPath, sftp, operation: "保存时上传", detail: "当前工作区内自上次同步后变更的文件" });
  sftp = currentTarget();
  const scanStartedAt = new Date();
  const changedFiles = findChangedLocalFiles({ localPath, sftp });
  if (changedFiles.length === 0) {
    vscode.window.setStatusBarMessage("SimpleSFTP：没有需要上传的变更文件", 2500);
    return;
  }
  const uploadPlan = {
    mode: "changed",
    files: changedFiles.map((relativePath) => {
      const fullPath = path.join(localPath, relativePath);
      return { relativePath, fullPath, size: fs.statSync(fullPath).size };
    }),
    excludedRuleHits: 0,
    excludedNestedGitRepos: 0,
    nestedGitRoots: [],
  };
  uploadPlan.fileCount = uploadPlan.files.length;
  uploadPlan.byteCount = uploadPlan.files.reduce((total, file) => total + file.size, 0);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `SimpleSFTP 正在上传 ${changedFiles.length} 个变更文件`,
      cancellable: uploadProgressCancellable(),
    },
    (progress, token) => runLocalTarUpload({
      localPath,
      sftp: currentTarget(),
      assertCanStart: currentTarget,
      uploadPlan,
      operation: "上传变更文件",
      timeoutMs: transferTimeoutMs(sftp),
      token,
      progress,
    })
  );

  writeUploadState(localPath, {
    lastUploadedAt: scanStartedAt.toISOString(),
    mode: "changed",
    targetKey: transferPathConfirmationKey(localPath, sftp),
    fileCount: changedFiles.length,
    remotePath: sftp.remotePath,
  });
  writeLocalSessionRecord(localPath, {
    action: "uploadChanged",
    device: getDeviceName(),
    remotePath: sftp.remotePath,
    fileCount: changedFiles.length,
    at: new Date().toISOString(),
  });
  vscode.window.setStatusBarMessage(`SimpleSFTP：已上传 ${changedFiles.length} 个变更文件`, 3500);
}

async function uploadAllLocalToRemote({ localPath, sftp, writeState = true, pathConfirmed = false, options = {} }) {
  return withHostOperationLease("upload-all-files", "上传全部本地文件", localPath, () => uploadAllLocalToRemoteCore({ localPath, sftp, writeState, pathConfirmed, options }));
}

async function uploadAllLocalToRemoteCore({ localPath, sftp, writeState = true, pathConfirmed = false, options = {} }) {
  if (!sftp || !sftp.remotePath || !sftp.host) {
    throw new Error("未配置可用的 SFTP 远端路径。");
  }
  if (!pathConfirmed) {
    await confirmTransferPath({ localPath, sftp, operation: "上传全部本地文件", detail: "当前工作区内未被忽略的文件" });
  }

  const uploadStartedAt = new Date();
  const uploadPlan = createWorkspaceUploadPlan(localPath, sftp);
  if (!uploadPlan.fileCount) {
    throw new Error("没有要上传的文件；所有文件都被忽略规则排除。");
  }
  const stats = await runUploadWithProgress({ ...options, localPath, sftp }, `上传全部本地文件 -> ${sftp.remotePath}`, (token, progress) => runLocalTarUpload({
      localPath,
      sftp,
      uploadPlan,
      operation: "上传全部文件",
      timeoutMs: transferTimeoutMs(sftp, options),
      token,
      transferId: options.transferId,
      progress,
    }));
  if (writeState) {
    writeUploadState(localPath, {
      lastUploadedAt: uploadStartedAt.toISOString(),
      mode: "all",
      targetKey: transferPathConfirmationKey(localPath, sftp),
      remotePath: sftp.remotePath,
    });
  }
  return stats;
}

function findChangedLocalFiles({ localPath, sftp }) {
  const baselineMs = getUploadBaselineMs(localPath, sftp);
  const changed = [];
  walkLocalFiles(localPath, "", sftp.ignore, (relativePath, fullPath) => {
    const stat = fs.statSync(fullPath);
    if (stat.mtimeMs > baselineMs + 1) {
      changed.push(relativePath);
    }
  });
  return changed.sort((a, b) => a.localeCompare(b));
}

function walkLocalFiles(rootPath, relativeDir, ignorePatterns, visitFile, planStats = null, nestedGitRoots = null) {
  const currentDir = relativeDir ? path.join(rootPath, relativeDir) : rootPath;
  if (relativeDir && fs.existsSync(path.join(currentDir, ".git"))) {
    if (planStats) {
      planStats.excludedNestedGitRepos += 1;
      (nestedGitRoots || []).push(relativeDir);
    }
    return;
  }
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });

  for (const entry of entries) {
    const relativePath = toPosixPath(relativeDir ? path.join(relativeDir, entry.name) : entry.name);
    // Workspace handoff must not copy the originating window's queues, leases or UI history.
    const ignored = /^simple_cluster\/(?:state|ui)(?:\/|$)/i.test(relativePath)
      || isIgnoredLocalPath(relativePath, ignorePatterns);
    if (ignored && planStats) planStats.excludedRuleHits += 1;
    if (ignored) continue;

    const fullPath = path.join(rootPath, relativePath);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkLocalFiles(rootPath, relativePath, ignorePatterns, visitFile, planStats, nestedGitRoots);
      continue;
    }
    if (entry.isFile()) {
      visitFile(relativePath, fullPath);
    }
  }
}

function createWorkspaceUploadPlan(localPath, sftp) {
  const files = [];
  const nestedGitRoots = [];
  const stats = { excludedRuleHits: 0, excludedNestedGitRepos: 0 };
  walkLocalFiles(localPath, "", sftp.ignore, (relativePath, fullPath) => {
    const size = fs.statSync(fullPath).size;
    files.push({ relativePath, fullPath, size });
    stats.byteCount = (stats.byteCount || 0) + Number(size) || 0;
  }, stats, nestedGitRoots);
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return {
    mode: "workspace",
    files,
    fileCount: files.length,
    byteCount: files.reduce((total, file) => total + file.size, 0),
    excludedRuleHits: stats.excludedRuleHits,
    excludedNestedGitRepos: stats.excludedNestedGitRepos,
    nestedGitRoots: nestedGitRoots.sort(),
  };
}

function createManifestUploadPlan({ localPath, sftp, manifest, changedPaths }) {
  const changed = Array.isArray(changedPaths) ? new Set(changedPaths) : null;
  const relativePaths = getManifestUploadRelativePaths({ localPath, sftp, manifest })
    .filter((relativePath) => !changed || changed.has(relativePath));
  const files = relativePaths.map((relativePath) => {
    const fullPath = path.join(localPath, relativePath);
    const size = fs.statSync(fullPath).size;
    return { relativePath, fullPath, size };
  });
  return {
    mode: "manifest",
    files,
    fileCount: files.length,
    byteCount: files.reduce((total, file) => total + file.size, 0),
    excludedRuleHits: 0,
    excludedNestedGitRepos: 0,
    nestedGitRoots: [],
  };
}

function hashUploadPlanChunks(files, chunkSize = 500) {
  const hash = crypto.createHash("sha256");
  const chunks = [];
  for (let start = 0; start < files.length; start += chunkSize) {
    const entries = files.slice(start, start + chunkSize).map((file) => [
      toTarPath(file.relativePath),
      Number(file.size) || 0,
    ]);
    const payload = `${start}:${entries.length}:${JSON.stringify(entries)}`;
    const checksum = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
    hash.update(checksum);
    chunks.push({ start, count: entries.length, checksum });
  }
  return { algorithm: "sha256", chunkSize, chunks, combinedChecksum: hash.digest("hex") };
}

function uploadPlanVerification(chunkedChecksum, manifestContent) {
  return {
    method: "chunked-sha256",
    ...chunkedChecksum,
    manifestSha256: crypto.createHash("sha256").update(manifestContent, "utf8").digest("hex"),
    scope: "upload-plan-metadata",
    combinedChecksumScope: "paths-and-sizes",
    manifestSha256Scope: "paths-only",
    verifiesFileBytes: false,
  };
}

function getUploadBaselineMs(localPath, sftp) {
  const state = readUploadState(localPath);
  const targetKey = sftp && transferPathConfirmationKey(localPath, sftp);
  const checkTarget = (record) => {
    if (targetKey && record && record.targetKey !== targetKey)
      throw new Error("上次同步属于其他目标或缺少账号信息。请核对当前服务器和目录并完成一次整项目同步。");
  };
  const stateTime = parseTimeMs(state && state.lastUploadedAt);
  if (stateTime !== null) { checkTarget(state); return stateTime; }

  const session = readLocalSessionRecord(localPath);
  const sessionTime = parseTimeMs(session && (session.at || session.markedAt));
  if (sessionTime !== null) { checkTarget(session); return sessionTime; }

  const now = new Date();
  writeUploadState(localPath, {
    lastUploadedAt: now.toISOString(),
    mode: "initial",
    targetKey,
  });
  return now.getTime();
}

// r17-D: upload-state WRITES land in the project's managed tree; the old .vscode location stays
// a READ-ONLY source (the new value always wins; the old file is never moved, rewritten or
// deleted). A corrupt new file never falls back to the old timestamp — re-initializing is the
// fail-closed reading of an unreadable own record.
function ensureManagedSegmentsSync(roots) {
  for (const dir of roots) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("项目受管目录不得为链接或非目录：" + dir);
    // Windows st_mode carries no NTFS ACL semantics; the write-bit rule is POSIX-only.
    if (process.platform !== "win32" && (stat.mode & 0o022) !== 0) throw new Error("项目受管目录允许组/其他用户写入：" + dir);
  }
}
function projectUploadStatePath(localPath) {
  return path.join(localPath, "simple_cluster", "state", "simple-sftp", "upload-state.json");
}
function readUploadState(localPath) {
  const newPath = projectUploadStatePath(localPath);
  if (fs.existsSync(newPath)) {
    try { return JSON.parse(fs.readFileSync(newPath, "utf8")); }
    catch { return null; }
  }
  const statePath = path.join(localPath, ".vscode", SAVE_UPLOAD_STATE);
  if (!fs.existsSync(statePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return null;
  }
}

function writeUploadState(localPath, state) {
  const file = projectUploadStatePath(localPath);
  let current = path.join(localPath, "simple_cluster");
  const segments = [current];
  for (const part of ["state", "simple-sftp"]) { current = path.join(current, part); segments.push(current); }
  ensureManagedSegmentsSync(segments);
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function readLocalSessionRecord(localPath) {
  // r26: the managed-tree record wins whenever it exists; a corrupt new record never resurrects the
  // old .vscode value (fail-closed on our own unreadable record). Only a missing new file consults
  // the exact legacy path, read-only.
  const newPath = projectSessionPath(localPath);
  if (fs.existsSync(newPath)) {
    try { return JSON.parse(fs.readFileSync(newPath, "utf8")); }
    catch { return null; }
  }
  const sessionPath = path.join(localPath, ".vscode", "simple-sftp-session.json");
  if (!fs.existsSync(sessionPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  } catch {
    return null;
  }
}

function parseTimeMs(value) {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function isIgnoredLocalPath(relativePath, ignorePatterns) {
  if (String(relativePath).replace(/\\/g, "/").split("/").some(part => part.toLowerCase() === "clean_dir")) return true;
  const normalized = toPosixPath(relativePath).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized) return false;
  const lowerPath = normalized.toLowerCase();
  const patterns = Array.isArray(ignorePatterns) ? ignorePatterns : [];
  return patterns.some((pattern) => patternMatchesPath(lowerPath, String(pattern).toLowerCase()));
}

function applyUploadOnSaveSettingToOpenWorkspaces() {
  const folders = vscode.workspace.workspaceFolders || [];
  for (const folder of folders) {
    let localPath;
    try {
      localPath = getWorkspaceRoot(folder);
    } catch {
      continue;
    }
    const sftp = readSftpConfig(localPath);
    if (!sftp) continue;
    disableExternalUploadOnSave(localPath);
    if (!readUploadState(localPath) && !readLocalSessionRecord(localPath)) getUploadBaselineMs(localPath, sftp);
  }
}

function disableExternalUploadOnSave(localPath) {
  const sftpPath = path.join(localPath, ".vscode", "sftp.json");
  if (!fs.existsSync(sftpPath)) return;

  let sftp;
  try {
    sftp = JSON.parse(fs.readFileSync(sftpPath, "utf8"));
  } catch {
    return;
  }
  if (!sftp || sftp.uploadOnSave === false) return;

  sftp.uploadOnSave = false;
  fs.writeFileSync(sftpPath, `${JSON.stringify(sftp, null, 2)}\n`, "utf8");
}

function getWorkspaceFolderForFile(filePath) {
  const folders = vscode.workspace.workspaceFolders || [];
  const normalizedFile = path.win32.normalize(filePath).toLowerCase();
  return folders
    .map((folder) => {
      try {
        return { folder, normalizedPath: path.win32.normalize(getWorkspaceRoot(folder)).toLowerCase() };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .filter(({ normalizedPath }) => (
      normalizedFile === normalizedPath ||
      normalizedFile.startsWith(`${normalizedPath}${path.win32.sep}`)
    ))
    .sort((a, b) => b.normalizedPath.length - a.normalizedPath.length)
    .map(({ folder }) => folder)[0] || null;
}

function recordTaskObservation(line, operationId) {
  if (!line.startsWith("SIMPLE_TASK_OBSERVATION ")) return false;
  const transfer = transferOperationLedger.get(String(operationId || ""));
  let evidence;
  try { evidence = JSON.parse(line.slice("SIMPLE_TASK_OBSERVATION ".length)); } catch { return false; }
  if (!transfer || evidence?.operationId !== transfer.operationId || evidence?.instanceId !== transfer.operationInstanceId
      || !["checked", "unavailable"].includes(evidence?.status)) return false;
  if (evidence.status === "unavailable" && transfer.taskObservation !== "unavailable") {
    transfer.taskObservation = "unavailable";
    void vscode.window.showWarningMessage("本次传输已登记范围，但服务器没有 tmux，SimpleExperiment 任务状态未检查。");
  } else if (!transfer.taskObservation) transfer.taskObservation = "checked";
  return true;
}

function registeredTaskRoots(target, paths) {
  // A saved workspace target may not carry a shared profile ID. Match only an
  // explicitly registered project with the same endpoint and selected paths.
  const remotePath = String(target.remotePath || "").replace(/\/+$/, "");
  const selected = Array.isArray(paths) ? paths.map(relative => path.posix.resolve(remotePath, relative)) : null;
  return [...new Set(readSharedServers(true).servers.filter(server => {
    const host = firstNonEmpty(server.transferHost, server.resolvedHost, server.sftpHost, server.sshHost, server.host);
    const root = String(server.remotePath || server.remoteBase || "").replace(/\/+$/, "");
    return server.source === "simple-experiment" && root.startsWith("/") && root !== "/" && path.posix.normalize(root) === root
      && (selected ? selected.some(file => file === root || file.startsWith(root + "/") || root.startsWith(file + "/"))
        : remotePath === root || remotePath.startsWith(root + "/"))
      && String(host).toLowerCase() === String(target.host).toLowerCase()
      && normalizeSshPort(server.sshPort || server.port, 22) === normalizeSshPort(target.port, 22)
      && String(server.user || server.username || "").trim() === String(target.username || "").trim();
  }).map(server => String(server.remotePath || server.remoteBase).replace(/\/+$/, "")))].sort();
}

function registeredTaskRoot(target) {
  return registeredTaskRoots(target).sort((a, b) => a.length - b.length)[0] || "";
}

function currentRemoteTransferGuard(target, paths, command, taskObservationRequired = false) {
  const parent = transferContext.getStore();
  const transfer = transferOperationLedger.get(String(parent?.operationId || ""));
  if (!transfer?.operationId || !transfer.operationInstanceId) throw new Error("传输身份未就绪，未开始远端写入。");
  const roots = [...new Set([target.taskObservationRoot, ...(target.taskObservationRoots || []), ...registeredTaskRoots(target, paths)].filter(Boolean))];
  const boundRoots = roots.filter(taskRoot => paths.some(relative => {
    const file = path.posix.resolve(target.remotePath, relative);
    return file === taskRoot || file.startsWith(taskRoot + "/") || taskRoot.startsWith(file + "/");
  }));
  return guardedRemoteWrite(target.remotePath, paths, transfer.operationId, transfer.operationInstanceId, command, shellQuote,
    taskObservationRequired || parent?.taskObservationRequired === true
      || transfer.origin?.taskObservationRequired === true || transfer.origin?.kind === "simpleexperiment-code", boundRoots,
    transfer.origin?.kind === "simpleexperiment-code" ? (parent?.codeTakeoverOwners || []) : [], true, target.taskObservationSocket);
}

function runLocalTarUpload(options) {
  const plan = options.uploadPlan || createWorkspaceUploadPlan(options.localPath, options.sftp);
  const operation = options.operation || "批量上传";
  const sources = plan.files.filter(file => file.fullPath).map(file => fileResourceInput(operation, path.dirname(file.fullPath),
    [path.basename(file.fullPath)], "local", "read"));
  return withFileResourceLeases([fileResourceInput(operation, options.sftp.remotePath,
    plan.files.map(file => file.relativePath), remoteResourceServer(options.sftp)), ...sources],
    () => withTransferCapacity({ server: options.sftp }, () => runLocalTarUploadCore({ ...options, uploadPlan: plan })));
}
async function runLocalTarUploadCore({ localPath, sftp, uploadPlan, operation, timeoutMs, token, transferId, progress, assertCanStart, createOnlyUpload }) {
  const plan = uploadPlan || createWorkspaceUploadPlan(localPath, sftp);
  const manifestContent = `${plan.files.map((file) => tarEntryPath(file.relativePath)).join("\n")}\n`;
  const chunkedChecksum = hashUploadPlanChunks(plan.files);
  const startedAt = Date.now();
  const parent = transferContext.getStore();
  // Even an empty archive creates its destination directory. Admit that exact
  // directory against other writers instead of running an unguarded mkdir.
  const destination = path.posix.normalize(String(sftp.remotePath));
  if (destination === "/") throw new Error("上传目标不能是服务器根目录。");
  const guardTarget = plan.files.length ? sftp : { ...sftp, remotePath: path.posix.dirname(destination) };
  const guardPaths = plan.files.length ? plan.files.map(file => file.relativePath) : [path.posix.basename(destination)];
  let createOnlyRequest, extractCommand;
  if (createOnlyUpload) {
    const row = transferOperationLedger.get(String(parent?.operationId || ""));
    const file = plan.files[0], scoped = parent?.uploadFilesScope;
    if (plan.files.length !== 1 || !file?.sealedSource || !scoped?.createOnly || scoped.source !== file.fullPath ||
        scoped.target !== file.relativePath || createOnlyUpload.target.localPath !== file.fullPath ||
        createOnlyUpload.target.relativePath !== file.relativePath || !row?.operationId || !row.operationInstanceId ||
        verifiedCreateOnlyReceiverCode() !== createOnlyUpload.receiverCode)
      throw createOnlyUploadError("CREATE_ONLY_UNSUPPORTED", "防覆盖上传的文件、操作身份或接收器已变化，未开始远端写入。", { notStarted: true });
    const operationId = row.operationId, operationInstanceId = row.operationInstanceId;
    createOnlyRequest = {
      mode: "receiveCreateOnly", createOnly: true, createOnlyProtocol: "staged-link-v1",
      root: sftp.remotePath, operationId, operationInstanceId,
      logicalKey: transferScope64(JSON.stringify(["upload.files:create-only", sftp.remotePath, file.relativePath])),
      generation: createOnlyUploadGeneration(operationId, operationInstanceId),
      createOnlyManifest: { entries: [{ path: file.relativePath, size: file.size, sha256: file.sealedSource.sha256 }] },
    };
    extractCommand = createOnlyReceiverCommand(createOnlyRequest, createOnlyUpload.receiverCode);
  } else extractCommand = createRemoteExtractCommand(sftp.remotePath);
  const guarded = currentRemoteTransferGuard(guardTarget, guardPaths, extractCommand);
  const remoteCommand = guarded.command;
  const observer = createOnlyRequest ? { stop() {} } : startRemoteFileProgress({ source: sftp, files: plan.files, launch: spawn, sshArgs: getSshArgs, quote: shellQuote,
    onProgress: value => {
      parent?.updateProgress({ phase: "transferring", scope: "remote-files", processedBytes: value.writtenBytes, processedFiles: value.writtenFiles, ...value });
      progress?.report?.({ message: `远端已写入 ${value.writtenBytes}/${value.totalBytes} 字节，${value.writtenFiles}/${value.totalFiles} 个文件；内容待核验` });
    }, onError: () => progress?.report?.({ message: "远端文件进度暂时无法查询，传输完成后仍会校验内容" }) });
  trackTransferResource(observer.child, parent?.operationId, false);
  const observerCancellation = parent?.onCancel(() => observer.stop());
  await observer.ready;
  if (parent?.status === "cancelled") { observer.stop(); observerCancellation?.dispose(); throw new Error("用户已取消本次上传"); }
  try {
    if (sftp.sshBinding) await assertBoundSshIdentity(sftp.sshBinding);
    currentApiRequestContext()?.signal?.throwIfAborted();
    currentApiRequestContext()?.assertCurrent?.();
    assertCanStart?.();
  }
  catch (error) {
    observer.stop();
    observerCancellation?.dispose();
    await observer.exited;
    error.apiData = { ...error.apiData, notStarted: true };
    throw error;
  }
  if (parent?.status === "cancelled") { observer.stop(); observerCancellation?.dispose(); throw new Error("用户已取消本次上传"); }
  const upload = new Promise((resolve, reject) => {
    const controller = createTransferController({
      id: transferId || nextTransferId(operation),
      operation,
      localPath,
      remotePath: String(sftp && sftp.remotePath || ""),
      host: String(sftp && sftp.host || ""),
      observeOnlyIdle: true,
    });
    controller.totalBytes = plan.byteCount;
    let reportedPercent = 0;
    const sshProc = spawn("ssh", getSshArgs(sftp, remoteCommand), {
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    trackTransferResource(sshProc, controller.operationId);

    let settled = false;
    let sshCode;
    let sshStderr = "";
    let refused, pipeError, admitted = false, inputFinished = false;
    const createOnlyLines = [];
    let truncatedCreateOnlyLine = false;
    let cancelListener;
    let tokenDisposable;
    let timer;

    const stopController = (disposeController = true) => {
      clearTimeout(timer);
      if (tokenDisposable && typeof tokenDisposable.dispose === "function") {
        tokenDisposable.dispose();
      }
      if (disposeController) controller.dispose();
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      stopController(false);
      // EOF lets the remote tar process report its exit before retry is permitted.
      try { sshProc.stdin.end(); } catch { try { sshProc.kill(); } catch {} }
      if (createOnlyRequest) {
        const failure = createOnlyUploadError("CREATE_ONLY_OUTCOME_UNKNOWN", "防覆盖上传中断，需核对原操作，不自动重发。", { settlementUnknown: true });
        failure.cause = error;
        markTransferOperationUnknown(createOnlyRequest.operationId, failure.message);
        reject(failure);
        return;
      }
      try {
        reject(classifySftpFailure(error, sftp, {
          command: remoteCommand,
          sshStderr,
        }));
      } catch {
        reject(error);
      }
    };

    const finish = () => {
      if (settled || sshCode === undefined || sshCode === 0 && !inputFinished) return;
      settled = true;
      stopController();
      let createOnlyReceipt;
      if (createOnlyRequest) {
        try {
          if (pipeError && sshCode === 0 || truncatedCreateOnlyLine || unpackBuffer.trim().startsWith("SIMPLE_CREATE_ONLY_"))
            throw createOnlyUploadError("CREATE_ONLY_OUTCOME_UNKNOWN", "防覆盖上传的信道终态不完整，未自动重发。", { settlementUnknown: true });
          createOnlyReceipt = createOnlyUploadReceipt(createOnlyLines, createOnlyRequest, sshCode);
          recordCreateOnlyUploadResult(createOnlyRequest, createOnlyReceipt, "create-only-committed");
        } catch (error) {
          if (error.apiData?.createOnlyRefusal) {
            try { recordCreateOnlyUploadResult(createOnlyRequest, error.apiData.createOnlyRefusal, "create-only-refused"); }
            catch (persistenceError) { error = persistenceError; }
          }
          if (sshCode === 65 && refused && !admitted && !createOnlyLines.length && !truncatedCreateOnlyLine &&
              !unpackBuffer.trim().startsWith("SIMPLE_CREATE_ONLY_"))
            error = createOnlyUploadError(refused, "远端任务检查在文件写入前拒绝防覆盖上传。", { notStarted: true });
          if (error.apiData?.settlementUnknown) markTransferOperationUnknown(createOnlyRequest.operationId, error.message);
          error.apiData = { ...error.apiData, sshExitCode: sshCode, sshStderr: sshStderr.slice(-4000) };
          reject(error);
          return;
        }
      }
      if (sshCode !== 0) {
        const failure = new Error(formatProcessFailure({
          operation,
          sshCode,
          sshStderr,
        }));
        const error = classifySftpFailure(failure, sftp, {
          command: remoteCommand,
          sshCode,
          sshStderr,
        });
        if (sshCode === 65 && refused && !admitted) {
          error.message = `远端任务检查拒绝上传（${refused}），文件写入尚未开始。`;
          error.apiData = { ...error.apiData, code: refused, category: "task_admission_refused", diagnosis: error.message, notStarted: true };
        }
        reject(error);
        return;
      }
      if (pipeError) { reject(pipeError); return; }
      if (progress && reportedPercent < 100) progress.report({ increment: 100 - reportedPercent, message: "已上传并完成远端解包" });
      resolve({
        fileCount: plan.fileCount,
        byteCount: plan.byteCount,
        excludedRuleHits: plan.excludedRuleHits,
        excludedNestedGitRepos: plan.excludedNestedGitRepos,
        nestedGitRoots: plan.nestedGitRoots,
        durationMs: Date.now() - startedAt,
        ...(transferOperationLedger.get(String(parent?.operationId || ""))?.taskObservation
          ? { taskObservation: transferOperationLedger.get(String(parent.operationId)).taskObservation } : {}),
        verification: createOnlyReceipt ? { method: "create-only-sha256", verifiesFileBytes: true, ...createOnlyReceipt }
          : uploadPlanVerification(chunkedChecksum, manifestContent),
        ...(createOnlyReceipt ? { createOnlyReceipt } : {}),
      });
    };

    cancelListener = (reason) => fail(new Error(reason || "传输已取消"));
    controller.onCancel(cancelListener);
    if (token) {
      if (token.isCancellationRequested) {
        fail(new Error("传输已取消"));
      } else if (typeof token.onCancellationRequested === "function") {
        tokenDisposable = token.onCancellationRequested(() => fail(new Error("传输已取消")));
      }
    }


    sshProc.on("error", fail);
    let unpackBuffer = ""; const unpacked = new Set();
    sshProc.stderr.on("data", (chunk) => {
      unpackBuffer += chunk.toString("utf8");
      const lines = unpackBuffer.split("\n"); unpackBuffer = lines.pop() || "";
      if (createOnlyRequest && unpackBuffer.length > 8192) { truncatedCreateOnlyLine = true; unpackBuffer = ""; }
      for (const name of lines) {
        const line = name.trim();
        if (createOnlyRequest && line.startsWith("SIMPLE_CREATE_ONLY_")) {
          if (line.length > 8192) truncatedCreateOnlyLine = true;
          else if (createOnlyLines.length < 2) createOnlyLines.push(line);
        }
        if (recordTaskObservation(line, parent?.operationId)) admitted = true;
        const prefix = "SIMPLE_TASK_ADMISSION_REFUSED ";
        if (line.startsWith(prefix)) {
          let receipt;
          try { receipt = JSON.parse(line.slice(prefix.length)); } catch { /* Unverified stderr cannot settle a writer. */ }
          const row = transferOperationLedger.get(parent?.operationId);
          if (row && receipt?.operationId === row.operationId && receipt.instanceId === row.operationInstanceId
              && /^TRANSFER_[A-Z_]+$/.test(receipt.code)) refused = receipt.code;
        }
        if (plan.files.some(file => tarEntryPath(file.relativePath) === name) && !unpacked.has(name)) { unpacked.add(name); controller.updateProgress({ phase: "unpacking", processedFiles: unpacked.size }); }
      }
      sshStderr = appendProcessOutput(sshStderr, chunk);
    });
    sshProc.stdin.on("error", () => {});

    if (guarded) sshProc.stdin.write(guarded.header);
    writeTarEntriesToStream({ localPath, files: plan.files, stream: sshProc.stdin, onFileBytes: (bytes) => {
      controller.transferredBytes += bytes;
      if (progress && plan.byteCount > 0) {
        const percent = Math.min(99, Math.floor(controller.transferredBytes * 100 / plan.byteCount));
        if (percent > reportedPercent) {
          progress.report({ increment: percent - reportedPercent, message: `${percent}% · ${controller.transferredBytes}/${plan.byteCount} 字节` });
          reportedPercent = percent;
        }
      }
    } })
      .then(() => { sshProc.stdin.end(); inputFinished = true; finish(); })
      .catch(error => {
        // A remote admission refusal can close stdin before the SSH exit receipt arrives.
        if (["EPIPE", "EOF", "ERR_STREAM_DESTROYED", "ERR_STREAM_PREMATURE_CLOSE"].includes(error?.code)) {
          pipeError = error;
          inputFinished = true;
          sshProc.stdin.end();
          finish();
        } else fail(error);
      });
    sshProc.on("close", (code, signal) => {
      sshCode = code === null ? `signal ${signal || "unknown"}` : code;
      if (settled) { controller.dispose(); return; }
      finish();
      });
    });

  return upload.finally(async () => {
    observer.stop(); observerCancellation?.dispose();
    await observer.exited;
  });
}

function createRemoteExtractCommand(remotePath) {
  const safeRemotePath = String(remotePath).replace(/\/+$/, "");
  return `mkdir -p ${shellQuote(safeRemotePath)} && tar -xvf - --no-overwrite-dir --index-file=/dev/stderr -C ${shellQuote(safeRemotePath)}`;
}

let mappedDownloadTransport = null;
function setMappedDownloadTransport(fn) {
  mappedDownloadTransport = typeof fn === "function" ? fn : null;
}

async function downloadMappedPaths(options = {}) {
  const localPath = resolveLocalWorkspacePath(options.localPath, "映射批量下载");
  return withHostOperationLease("download-mapped-paths", "映射批量下载", localPath, () => downloadMappedPathsCore({ ...options, localPath }));
}

async function downloadMappedPathsCore(options = {}) {
  const memoryRead = options.memoryOnly === true;
  const plan = options.plan || normalizeMappedDownloadEntries(options);
  const sftp = options.sftp || apiTransferSftp(options);
  // Reject known collisions before reserving a transfer. Check again under the lease.
  if (!plan.memoryOnly) assertMappedLocalDestinations(options.localPath, plan);
  const resources = [fileResourceInput("映射下载", sftp.remotePath, plan.entries.map(entry => entry.remotePath), remoteResourceServer(sftp), "read")];
  if (!plan.memoryOnly) resources.push(fileResourceInput("映射下载", options.localPath, plan.entries.map(entry => entry.localRelativePath), "local"));
  const run = plan.memoryOnly ? withFileResourceLeases : withMappedDownloadLease;
  return run(resources,
    () => withTransferCapacity(options, () => downloadMappedPathsInternal({ ...options, plan, sftp }), memoryRead ? memoryResultCapacity : transferCapacity));
}

async function withMappedDownloadLease(resources, work) {
  // A failed lease release can replace the operation's error, including its partial writes.
  let primary, finished = false;
  try {
    return await withFileResourceLeases(resources, async () => {
      try { return await work(); }
      catch (error) { primary = error; throw error; }
      finally { finished = true; }
    });
  } catch (error) {
    if (!finished || error === primary) throw error;
    throw mappedSettlementFailure(primary, error, transferContext.getStore()?.mappedPublication);
  }
}

function mappedSettlementFailure(primary, error, publication) {
  const failure = primary || new Error("映射下载的结算回执未能保存", { cause: error });
  failure.apiData = {
    ...failure.apiData, ...(publication ? { publication } : {}), settlementUnknown: true,
    settlementErrors: [...(failure.apiData?.settlementErrors || []), formatError(error)],
  };
  return failure;
}

function mappedDownloadPublication(plan, written, review, retainedStaging, cancelled = false) {
  const done = new Set(written.map(item => item.localRelativePath));
  const uncertain = new Set(review);
  const completed = [], notWritten = [], needsReview = [];
  for (const { localRelativePath, localFullPath } of plan.entries) {
    const target = uncertain.has(localFullPath) ? needsReview : done.has(localRelativePath) ? completed : notWritten;
    target.push(localRelativePath);
  }
  return { completed, notWritten, needsReview, retainedStaging, cancelled };
}

async function downloadMappedPathsInternal(options = {}) {
  const localPath = String(options.localPath || "").trim();
  let plan = options.plan || normalizeMappedDownloadEntries(options);
  const sftp = options.sftp || apiTransferSftp({ ...options, localPath });
  if (!sftp || !sftp.host || !sftp.remotePath) throw new Error("未配置可用的 SFTP 远端路径。");
  if (!plan.memoryOnly) {
    try { assertMappedLocalDestinations(localPath, plan); }
    catch (error) { error.apiData = { ...error.apiData, notStarted: true }; throw error; }
  }
  const decision = await selectTransferCompression({ ...options, compression: plan.requestedCompression || options.compression || plan.compression }, sftp,
    { host: "local", port: 0, username: "", remotePath: localPath }, plan.entries.map(item => item.remotePath), Object.fromEntries(plan.entries.map(item => [item.remotePath, item.bytes || 0])), true);
  plan = { ...plan, compression: decision.compression };
  const archiveNames = plan.entries.map((_, index) => `mapped/${index}`);
  const byArchiveName = new Map(plan.entries.map((entry, index) => [archiveNames[index], entry]));
  const stage = { name: "validate", sshCount: 0 };
  const progressState = {
    phase: "打包前校验",
    transferredBytes: 0,
    byteCount: plan.byteCount,
    fileCount: plan.entries.length,
    completedFiles: 0,
  };
  const report = (message) => {
    progressState.message = message;
    if (options.progress && typeof options.progress.report === "function") options.progress.report({ message });
  };
  report(`校验 ${plan.entries.length} 个映射，准备单批最多 ${plan.maxBatchBytes} 字节的${plan.compression === "gzip" ? "gzip 压缩" : "无压缩"}打包`);
  let stream;
  let sshExitSeen = null;
  let retainedStaging = { bytes: 0, files: 0, unverified: 0 };
  const controller = transferContext.getStore();
  const shouldCancel = () => Boolean(options.token?.isCancellationRequested || controller?.status === "cancelled"
    || stream?.cancelled || cancelledTransferOperations.has(controller?.operationId));
  const attachPublication = (error) => {
    if (!plan.memoryOnly) {
      const publication = controller?.mappedPublication || mappedDownloadPublication(plan,
        error.partial || [], error.partialTargets || [], retainedStaging, shouldCancel());
      if (controller?.mappedPlan) controller.mappedPublication = publication;
      error.apiData = { ...error.apiData, publication };
    }
    return error;
  };
  const watchSshExit = () => {
    if (!stream || !stream.sshExit || typeof stream.sshExit.then !== "function" || sshExitSeen) return;
    sshExitSeen = stream.sshExit.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
  };
  try {
    stage.name = "transfer";
    if (mappedDownloadTransport) {
      stage.sshCount = 1;
      const transportResult = await Promise.resolve().then(() => mappedDownloadTransport({
        sftp,
        entries: plan.entries.map((entry) => ({ remotePath: entry.remotePath, archiveName: `mapped/${entry.index}`, bytes: entry.bytes, sha256: entry.sha256 })),
        maxFileBytes: plan.maxFileBytes,
        maxBatchBytes: plan.maxBatchBytes,
        remoteCommand: createMappedDownloadCommand(sftp, plan),
        timeoutMs: transferTimeoutMs(sftp, options),
        transferId: options.transferId,
        signal: {
          cancelled: shouldCancel,
        },
      }));
      stream = transportResult;
      watchSshExit();
    } else {
      stream = openMappedDownloadStream({
        sftp,
        plan,
        localPath,
        timeoutMs: transferTimeoutMs(sftp, options),
        token: options.token,
        transferId: options.transferId,
        progress: options.progress,
        onSpawn: () => { stage.sshCount += 1; },
      });
      watchSshExit();
    }
    stage.name = "extract";
    const extract = () => (plan.memoryOnly ? extractMappedMetricsToMemory : extractMappedTarStream)({
      stream,
      byArchiveName,
      localPath,
      maxFileBytes: plan.maxFileBytes,
      maxBatchBytes: plan.maxBatchBytes,
      overwrite: plan.overwrite,
      shouldCancel,
      onRetainedStaging: summary => { retainedStaging = summary; },
      onFileBytes: (bytes) => {
        progressState.transferredBytes += bytes;
        transferContext.getStore()?.updateProgress({ phase: "distributing", processedBytes: progressState.transferredBytes });
        report(`已接收 ${progressState.transferredBytes} 字节，${plan.memoryOnly ? "正在核验指标（不落盘）" : "正在按映射写入"}`);
      },
      onFile: () => { progressState.completedFiles += 1; transferContext.getStore()?.updateProgress({ phase: "distributing", processedFiles: progressState.completedFiles }); },
    });
    let publication;
    const written = plan.memoryOnly ? await extract() : await withMappedDownloadLease([
      fileResourceInput("指标文件分发", localPath, plan.entries.map(entry => entry.localRelativePath), "local"),
    ], async () => {
      let files;
      try { files = await extract(); }
      catch (error) { throw attachPublication(error); }
      // The lease can fail to settle after every destination has already been verified.
      publication = mappedDownloadPublication(plan, files, [], retainedStaging, shouldCancel());
      if (controller?.mappedPlan) controller.mappedPublication = publication;
      return files;
    });
    if (written.length !== plan.entries.length) {
      const missing = plan.entries.filter((entry) => !written.some((item) => item.remotePath === entry.remotePath));
      const error = new Error(`映射下载未完成：缺少 ${missing.map((entry) => entry.remotePath).join("、") || "未知条目"}。阶段：解包。下一步：核对远端文件是否仍是普通文件后重试这一批。`);
      error.stage = "extract";
      error.partial = written;
      throw error;
    }
    if (sshExitSeen) {
      stage.name = "transfer";
      const exit = await sshExitSeen;
      if (!exit.ok) throw exit.error;
    }
    return {
      ok: true,
      ...(plan.memoryOnly ? { memoryOnly: true } : { publication }),
      localPath,
      remotePath: sftp.remotePath,
      host: sftp.host,
      fileCount: written.length,
      byteCount: written.reduce((total, item) => total + item.bytes, 0),
      transferredBytes: progressState.transferredBytes,
      completedFiles: written.length,
      streamCount: 1,
      compression: plan.compression || "none",
      compressionDecision: decision,
      wireBytes: stream.wireBytes || 0,
      sshCount: stage.sshCount,
      entries: written,
      phase: "complete",
    };
  } catch (error) {
    if (stream && typeof stream.destroy === "function") stream.destroy();
    if (sshExitSeen) {
      const exit = await sshExitSeen;
      const code = exit.ok ? exit.value?.sshCode : exit.error?.sshCode;
      if (error && (stream.remoteReadExited === true || Number.isInteger(code) && code >= 0 && code < 255))
        error.remoteReadExited = true;
      if (!exit.ok && !stream.closedByExtractor && error && error.stage === "extract" && exit.error && exit.error.stage === "transfer") {
        if (error.apiData?.settlementUnknown) exit.error.apiData = { ...exit.error.apiData, ...error.apiData };
        if (error.remoteReadExited) exit.error.remoteReadExited = true;
        if (error.partialResiduals) exit.error.partialResiduals = error.partialResiduals;
        if (error.partial) exit.error.partial = error.partial;
        if (error.partialTargets) exit.error.partialTargets = error.partialTargets;
        if (error.partialTargets?.length) exit.error.message += ` ${error.partialTargets.length} 个新建目标待检查。`;
        exit.error.message += mappedStagingNotice(retainedStaging);
        throw attachPublication(exit.error);
      }
    }
    if (plan.memoryOnly && error) { delete error.partial; delete error.partialResiduals; }
    if (error && error.stage) throw attachPublication(error);
    const wrapped = error instanceof Error ? error : new Error(String(error || "映射下载失败"));
    wrapped.stage = wrapped.stage || stage.name;
    if (!wrapped.nextStep) {
      wrapped.nextStep = plan.memoryOnly
        ? "指标批次未完整核验，未发布本批指标且未写入原始文件；核对 SSH 后重试整批。"
        : stage.name === "transfer"
        ? "传输未完成，已写入的文件保留；核对 SSH 后重试整批，不要逐文件下载。"
        : "解包未完成，已写入的文件保留；核对映射和远端文件后重试整批。";
    }
    if (!/阶段：/.test(wrapped.message)) {
      wrapped.message = `映射下载失败。阶段：${wrapped.stage}。${wrapped.message} 下一步：${wrapped.nextStep}`;
    }
    throw attachPublication(wrapped);
  }
}

function openMappedDownloadStream({ sftp, plan, localPath, timeoutMs, token, transferId, onSpawn, progress, spawnImpl }) {
  const remoteCommand = createMappedDownloadCommand(sftp, plan);
  const remoteRequest = createMappedDownloadRequest(sftp, plan);
  const { PassThrough } = require("stream");
  const output = new PassThrough();
  let resolveExit;
  let rejectExit;
  output.sshExit = new Promise((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  output.sshExit.catch(() => undefined);
  const controller = createTransferController({
    id: transferId || nextTransferId("映射批量下载"),
    operation: "映射批量下载",
    localPath: String(localPath || ""),
    remotePath: String(sftp.remotePath || ""),
    host: String(sftp.host || ""),
    observeOnlyIdle: true,
  });
  controller.totalBytes = plan.byteCount || 0;
  const launch = spawnImpl || spawn;
  let sshProc;
  try {
    sshProc = launch("ssh", getSshArgs(sftp, remoteCommand), {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    // No child exists: do not retain a phantom active transfer after spawn fails.
    controller.dispose();
    error.apiData = { ...error.apiData, notStarted: true };
    rejectExit(error);
    output.destroy();
    throw error;
  }
  trackTransferResource(sshProc, controller.operationId);
  if (onSpawn) onSpawn(sshProc);
  let sshStderr = "";
  let settled = false;
  let timer;
  let tokenDisposable;
  let lastProgressAt = 0;
  output.wireBytes = 0;
  const wireStartedAt = Date.now();
  const archiveDecoder = plan.compression === "gzip" ? require("node:zlib").createGunzip() : null;
  let streamFailure;
  const finishFailure = (error) => {
    const classified = classifySftpFailure(error, sftp, {
      command: remoteCommand,
      sshStderr,
      sshCode: error && error.sshCode,
    });
    classified.stage = "transfer";
    classified.sshCode = error && error.sshCode;
    classified.nextStep = "SSH 打包流未完成；核对主机、超时和远端 python3 后重试整批。";
    // Cancelling the stream can precede SSH close. Keep the failure, but only
    // let the lease settle once the transport has supplied its exit status.
    if (output.remoteReadExited === undefined) streamFailure = classified;
    else rejectExit(classified);
    archiveDecoder?.destroy();
    output.destroy();
  };
  const fail = (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (tokenDisposable && typeof tokenDisposable.dispose === "function") tokenDisposable.dispose();
    archiveDecoder?.destroy();
    try { sshProc.kill(); } catch {}
    finishFailure(error);
  };
  controller.onCancel((reason) => {
    output.cancelled = true;
    fail(new Error(reason || "传输已取消"));
  });
  if (token) {
    if (token.isCancellationRequested) fail(new Error("传输已取消"));
    else if (typeof token.onCancellationRequested === "function") {
      tokenDisposable = token.onCancellationRequested(() => fail(new Error("传输已取消")));
    }
  }

  sshProc.on("error", fail);
  if (archiveDecoder) {
    archiveDecoder.on("error", fail);
    archiveDecoder.on("data", (chunk) => { if (!output.write(chunk)) archiveDecoder.pause(); });
    archiveDecoder.on("drain", () => sshProc.stdout.resume());
  }
  sshProc.stderr.on("data", (chunk) => { sshStderr = appendProcessOutput(sshStderr, chunk); });
  sshProc.stdout.on("data", (chunk) => {
    output.wireBytes += chunk.length;
    controller.transferredBytes += chunk.length;
    const now = Date.now();
    if (progress && typeof progress.report === "function" && now - lastProgressAt >= 250) {
      progress.report({ message: `已接收 ${controller.transferredBytes} 字节，正在解包映射` });
      lastProgressAt = now;
    }
    if (!(archiveDecoder || output).write(chunk)) sshProc.stdout.pause();
  });
  output.on("drain", () => {
    if (archiveDecoder) { archiveDecoder.resume(); return; }
    if (sshProc.stdout && !sshProc.stdout.destroyed && typeof sshProc.stdout.resume === "function") sshProc.stdout.resume();
  });
  output.on("close", () => {
    if (!settled) {
      output.closedByExtractor = true;
      fail(new Error("传输已取消"));
    }
  });
  sshProc.on("close", (code, signal) => {
    clearTimeout(timer);
    if (tokenDisposable && typeof tokenDisposable.dispose === "function") tokenDisposable.dispose();
    output.remoteReadExited = !signal && Number.isInteger(code) && code >= 0 && code < 255;
    controller.dispose();
    if (streamFailure) { rejectExit(streamFailure); return; }
    const sshCode = code === null ? `signal ${signal || "unknown"}` : code;
    if (code !== 0) {
      const failure = new Error(formatProcessFailure({
        operation: "映射批量下载",
        sshCode,
        sshStderr,
      }));
      failure.sshCode = sshCode;
      failure.stage = "transfer";
      if (!settled) {
        settled = true;
        finishFailure(failure);
      }
      return;
    }
    if (settled) return;
    const finish = () => {
      if (settled) return;
      settled = true;
      output.end();
      compressionHistory.record(compressionHistory.key(sftp, { host: "local", port: 0, username: "", remotePath: localPath }), output.wireBytes, Date.now() - wireStartedAt);
      resolveExit({ sshCode: 0 });
    };
    if (archiveDecoder) { archiveDecoder.once("end", finish); archiveDecoder.end(); }
    else finish();
  });
  sshProc.stdin.on("error", fail);
  if (!settled) {
    try { sshProc.stdin.end(remoteRequest); } catch (error) { fail(error); }
  }
  return output;
}

function createMappedDownloadCommand(sftp, plan) {
  return `python3 -c ${shellQuote(createMappedDownloadScript())}`;
}

function createMappedDownloadRequest(sftp, plan) {
  const payload = Buffer.from(JSON.stringify({
    root: String(sftp.remotePath).replace(/\/+$/, ""),
    files: plan.entries.map((entry) => ({ remotePath: entry.remotePath, archiveName: `mapped/${entry.index}`, bytes: entry.bytes, sha256: entry.sha256 })),
    maxFileBytes: plan.maxFileBytes,
    maxBatchBytes: plan.maxBatchBytes,
    compression: plan.compression || "none",
  }), "utf8");
  if (payload.length > 1024 * 1024) throw Object.assign(new Error("映射下载请求超过 1 MiB 上限，未启动 SSH。"),
    { apiData: { notStarted: true } });
  return payload;
}

function createMappedDownloadScript() {
  return [
    "import gzip,json,os,sys,tarfile",
    "payload=sys.stdin.buffer.read(1048577)",
    "if len(payload) > 1048576: raise SystemExit('mapped request exceeds byte limit')",
    "request=json.loads(payload.decode('utf-8'))",
    "root_path=str(request.get('root') or '')",
    "if not os.path.isabs(root_path): raise SystemExit('mapped root must be absolute')",
    "root=os.path.realpath(root_path)",
    "files=request.get('files') or []",
    "limit=int(request.get('maxFileBytes') or 0)",
    "batch_limit=int(request.get('maxBatchBytes') or 0)",
    "def fail(message):",
    "    sys.stderr.write(message+'\\n')",
    "    raise SystemExit(73)",
    "def inside(value):",
    "    try: return os.path.commonpath([root, value]) == root",
    "    except ValueError: return False",
    "selected=[]",
    "total_size=0",
    "seen=set()",
    "for item in files:",
    "    rel=str(item.get('remotePath') or '').replace('\\\\','/').strip('/')",
    "    archive=str(item.get('archiveName') or '')",
    "    parts=[part for part in rel.split('/') if part]",
    "    if not rel or rel != '/'.join(parts) or any(part in ('.','..') for part in parts): fail('unsafe remote path: '+rel)",
    "    if not archive.startswith('mapped/') or '/' in archive[7:] or not archive[7:].isdigit(): fail('unsafe archive name')",
    "    if rel.lower() in seen: fail('duplicate remote path: '+rel)",
    "    seen.add(rel.lower())",
    "    cursor=root",
    "    for part in parts:",
    "        cursor=os.path.join(cursor, part)",
    "        if os.path.islink(cursor): fail('remote symlink: '+rel)",
    "    full=os.path.realpath(cursor)",
    "    if not inside(full) or os.path.islink(full) or not os.path.isfile(full): fail('remote file missing or unsafe: '+rel)",
    "    size=os.path.getsize(full)",
    "    declared=item.get('bytes')",
    "    if size > limit: fail('remote file exceeds limit: '+rel)",
    "    if declared is not None and int(declared) != size: fail('remote size changed: '+rel)",
    "    total_size += size",
    "    if batch_limit > 0 and total_size > batch_limit: fail('mapped batch exceeds uncompressed byte limit: '+str(batch_limit))",
    "    selected.append((archive, full, size))",
    "sink=gzip.GzipFile(fileobj=sys.stdout.buffer,mode='wb',compresslevel=6) if request.get('compression') == 'gzip' else sys.stdout.buffer",
    "with tarfile.open(fileobj=sink, mode='w|', format=tarfile.GNU_FORMAT) as archive:",
    "    for name, full, size in selected:",
    "        info=tarfile.TarInfo(name)",
    "        info.size=size",
    "        info.mode=0o644",
    "        info.type=tarfile.REGTYPE",
    "        with open(full, 'rb') as handle: archive.addfile(info, handle)",
    "if request.get('compression') == 'gzip': sink.close()",
  ].join("\n");
}

const MAPPED_TAR_BLOCK = 512;

async function extractMappedMetricsToMemory({ stream, byArchiveName, maxFileBytes, maxBatchBytes, onFileBytes, onFile, shouldCancel }) {
  const pending = new Map(byArchiveName), written = [];
  const reader = createTarByteReader(stream);
  let total = 0, zeros = 0;
  for (;;) {
    if (shouldCancel?.()) throw new Error("指标下载已取消");
    const header = await reader.take(512);
    if (!header) throw new Error("指标 tar 流缺少完整尾部");
    if (header.every(byte => byte === 0)) { if (++zeros === 2) break; continue; }
    if (zeros) throw new Error("指标 tar 尾部不连续");
    const parsed = parseMappedTarHeader(header), target = pending.get(parsed.name);
    if (!target || !["0", "\0"].includes(parsed.typeflag) || parsed.size !== target.bytes || parsed.size > maxFileBytes) throw new Error("指标 tar 条目或大小不符合声明");
    total += parsed.size;
    if (total > maxBatchBytes || total > 4 * 1024 * 1024) throw new Error("内存指标下载超过批次上限");
    const body = Buffer.alloc(parsed.size), digest = crypto.createHash("sha256");
    for (let received = 0; received < body.length;) {
      if (shouldCancel?.()) throw new Error("指标下载已取消");
      const piece = await reader.take(Math.min(65536, body.length - received));
      if (!piece) throw new Error("指标 tar 文件中断");
      piece.copy(body, received); received += piece.length; digest.update(piece); onFileBytes?.(piece.length);
    }
    const sha256 = digest.digest("hex");
    if (sha256 !== target.sha256) throw new Error(`文件 SHA256 与权威结果不一致：${target.remotePath}`);
    const padding = (512 - parsed.size % 512) % 512;
    if (padding) await reader.discard(padding);
    written.push({ remotePath: target.remotePath, bytes: body.length, sha256, dataBase64: body.toString("base64"), ok: true });
    pending.delete(parsed.name); onFile?.(target);
  }
  if (pending.size) throw new Error("指标 tar 缺少声明文件");
  if (stream.sshExit) await stream.sshExit;
  if (shouldCancel?.()) throw new Error("指标读取已取消");
  return written;
}

async function extractMappedTarStream({ stream, byArchiveName, localPath, maxFileBytes, maxBatchBytes = MAPPED_DOWNLOAD_DEFAULT_MAX_BATCH_BYTES, overwrite, onFileBytes, onFile, shouldCancel, onRetainedStaging }) {
  const pending = new Map(byArchiveName);
  const written = [];
  const staged = [];
  const residuals = [];
  const stagePaths = new Set();
  const partialTargets = [];
  const reader = createTarByteReader(stream);
  const root = path.resolve(localPath);
  let zeroBlocks = 0;
  let archiveBytes = 0;
  const reportStaging = () => {
    if (!onRetainedStaging) return;
    const summary = { bytes: 0, files: 0, unverified: 0 };
    for (const staging of stagePaths) {
      try {
        assertMappedAncestorChain(root, path.relative(root, staging).split(path.sep).join("/"));
        const stat = fs.lstatSync(staging);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !Number.isSafeInteger(summary.bytes + stat.size)) {
          summary.unverified++;
          continue;
        }
        summary.bytes += stat.size;
        summary.files++;
      } catch (error) {
        if (error.code !== "ENOENT") summary.unverified++;
      }
    }
    onRetainedStaging(summary);
    return summary;
  };
  const failExtract = (message, extra = {}) => {
    const error = new Error(`${message}。阶段：解包。已写入的文件保留，目标状态和暂存占用见 publication。`);
    error.stage = "extract";
    error.partial = written.slice();
    error.partialResiduals = residuals.slice();
    error.partialTargets = partialTargets.slice();
    Object.assign(error, extra);
    return error;
  };
  try {
    for (;;) {
      if (shouldCancel && shouldCancel()) {
        if (stream && typeof stream.destroy === "function") stream.destroy();
        throw failExtract("传输已取消");
      }
      const block = await reader.take(MAPPED_TAR_BLOCK);
      if (!block) break;
      if (block.every((byte) => byte === 0)) {
        zeroBlocks += 1;
        if (zeroBlocks >= 2) break;
        continue;
      }
      zeroBlocks = 0;
      const parsed = parseMappedTarHeader(block);
      const padding = (MAPPED_TAR_BLOCK - (parsed.size % MAPPED_TAR_BLOCK)) % MAPPED_TAR_BLOCK;
      if (parsed.pax || parsed.typeflag === "5") {
        if (parsed.size > 65536) throw failExtract("tar 元数据超过有界大小");
        await reader.discard(parsed.size + padding);
        continue;
      }
      const target = pending.get(parsed.name);
      if (!target || parsed.typeflag !== "0" && parsed.typeflag !== "\0" || parsed.size > maxFileBytes || target.bytes != null && parsed.size !== target.bytes) {
        throw failExtract(`tar 条目未通过映射校验：${parsed.name || "(empty)"}`);
      }
      archiveBytes += parsed.size;
      if (archiveBytes > maxBatchBytes) throw failExtract("映射批次超过未压缩字节上限");
      if (shouldCancel?.()) throw failExtract("传输已取消");
      const destination = target.localFullPath;
      const parent = path.dirname(destination);
      fs.mkdirSync(parent, { recursive: true });
      assertMappedAncestorChain(root, target.localRelativePath);
      let existing = null;
      try { existing = fs.lstatSync(destination); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) throw failExtract(`写入前本机目标不再是独占普通文件：${target.localRelativePath}`);
        if (!overwrite) throw failExtract(`本机文件已存在，未确认覆盖：${target.localRelativePath}`);
      }
      const staging = mappedStagingPath(root, destination);
      residuals.push(staging);
      stagePaths.add(staging);
      const handle = openMappedStagingStream(staging);
      trackTransferResource(handle);
      let received = 0;
      const expectedSha256 = String(target.sha256 || "").toLowerCase();
      const digest = !overwrite || expectedSha256 ? crypto.createHash("sha256") : null;
      try {
        while (received < parsed.size) {
          if (shouldCancel && shouldCancel()) throw failExtract("传输已取消");
          const piece = await reader.take(Math.min(64 * 1024, parsed.size - received));
          if (!piece) throw failExtract("tar 流在文件结束前中断");
          await writeStreamChunk(handle, piece);
          if (digest) digest.update(piece);
          received += piece.length;
          if (onFileBytes) onFileBytes(piece.length);
        }
        await new Promise((resolve, reject) => fs.fsync(handle.fd, error => error ? reject(error) : resolve()));
        await closeWriteStream(handle);
        const actualSha256 = digest ? digest.digest("hex") : "";
        if (expectedSha256 && actualSha256 !== expectedSha256) throw failExtract(`文件 SHA256 与权威结果不一致：${target.remotePath}`);
        if (padding) await reader.discard(padding);
        assertMappedAncestorChain(root, target.localRelativePath);
        if (existing && !overwrite) throw failExtract(`本机文件已存在，未确认覆盖：${target.localRelativePath}`);
        staged.push({ staging, destination, target, size: parsed.size, sha256: actualSha256, existed: Boolean(existing) });
      } catch (error) {
        handle.destroy();
        if (!handle.closed) await new Promise((resolve) => handle.once("close", resolve));
        if (error && error.partialResiduals) throw error;
        throw failExtract(error && error.message || "映射写入失败");
      }
      pending.delete(parsed.name);
    }
    if (zeroBlocks < 2 || pending.size) throw failExtract("映射归档缺少完整尾部或声明文件");
    if (stream && stream.sshExit && typeof stream.sshExit.then === "function") await stream.sshExit;
    for (const item of staged) {
      if (shouldCancel?.()) throw failExtract("传输已取消");
      assertMappedAncestorChain(root, item.target.localRelativePath);
      if (overwrite) {
        fs.renameSync(item.staging, item.destination);
      } else {
        const stageInfo = fs.lstatSync(item.staging);
        if (stageInfo.isSymbolicLink() || !stageInfo.isFile() || stageInfo.nlink !== 1 || stageInfo.size !== item.size)
          throw failExtract(`已验证暂存文件发生变化：${item.target.localRelativePath}`);
        let source, destination;
        try {
          source = await fs.promises.open(item.staging, "r");
          const openedInfo = await source.stat();
          if (!openedInfo.isFile() || openedInfo.nlink !== 1 || openedInfo.size !== item.size
            || openedInfo.dev !== stageInfo.dev || openedInfo.ino !== stageInfo.ino)
            throw new Error(`已验证暂存文件发生变化：${item.target.localRelativePath}`);
          if (shouldCancel?.()) throw new Error("传输已取消");
          assertMappedAncestorChain(root, item.target.localRelativePath);
          destination = await fs.promises.open(item.destination, "wx", stageInfo.mode & 0o777);
          partialTargets.push(item.destination);
          if (shouldCancel?.()) throw new Error("传输已取消");
          const digest = crypto.createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
          let copied = 0;
          while (copied < item.size) {
            if (shouldCancel && shouldCancel()) throw new Error("传输已取消");
            const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, item.size - copied), copied);
            if (!bytesRead) throw new Error("已验证暂存文件读取中断");
            digest.update(buffer.subarray(0, bytesRead));
            for (let offset = 0; offset < bytesRead;) {
              if (shouldCancel?.()) throw new Error("传输已取消");
              const { bytesWritten } = await destination.write(buffer, offset, bytesRead - offset);
              if (!bytesWritten) throw new Error("本机目标写入中断");
              offset += bytesWritten;
            }
            copied += bytesRead;
          }
          if ((await source.stat()).size !== item.size || digest.digest("hex") !== item.sha256)
            throw new Error("已验证暂存文件内容发生变化");
          await destination.sync();
          assertMappedAncestorChain(root, item.target.localRelativePath);
          const published = await destination.stat(), current = fs.lstatSync(item.destination);
          if (!published.isFile() || current.isSymbolicLink() || !current.isFile()
            || published.dev !== current.dev || published.ino !== current.ino)
            throw new Error("新建目标身份发生变化，未确认下载完成");
          await destination.close(); destination = undefined;
        } finally {
          if (destination) await destination.close();
          if (source) await source.close();
        }
        partialTargets.pop();
      }
      const index = residuals.indexOf(item.staging);
      if (index >= 0) residuals.splice(index, 1);
      written.push({
        remotePath: item.target.remotePath,
        localRelativePath: item.target.localRelativePath,
        localPath: item.destination,
        bytes: item.size,
        sha256: item.sha256,
        ok: true,
      });
      if (onFile) onFile(item.target);
    }
  } catch (error) {
    const original = error && error.partialResiduals ? error : failExtract(error && error.message || "映射解包失败");
    const cleanupFailures = cleanupMappedStagingFiles(root, residuals);
    original.partialResiduals = cleanupFailures;
    original.partialTargets = partialTargets.slice();
    if (partialTargets.length) original.message += ` ${partialTargets.length} 个新建目标待检查。`;
    original.message += mappedStagingNotice(reportStaging());
    throw original;
  }
  reportStaging();
  return written;
}

function mappedStagingNotice(summary) {
  return (summary?.files ? ` 本次保留 ${summary.files} 个暂存文件。` : "")
    + (summary?.unverified ? ` 另有 ${summary.unverified} 个暂存位置待核对。` : "");
}

// Compatibility entry: report recoverable slots; never delete incomplete data automatically.
function cleanupMappedStagingFiles(root, paths) {
  return paths.filter(candidate => fs.existsSync(candidate));
}

// Local transfer staging lives inside the reserved project staging subtree: failed transfers no longer
// scatter partial siblings through the workspace, and names stay deterministic per destination identity.
function mappedStagingDirectory(root) {
  const cluster = path.join(root, "simple_cluster");
  let clusterInfo = null;
  try { clusterInfo = fs.lstatSync(cluster); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (clusterInfo && (clusterInfo.isSymbolicLink() || !clusterInfo.isDirectory())) throw new Error("本机映射暂存容器不是普通目录：simple_cluster");
  if (!clusterInfo) fs.mkdirSync(cluster, { recursive: true });
  const base = path.join(cluster, ".simple-sftp-staging");
  let baseInfo = null;
  try { baseInfo = fs.lstatSync(base); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!baseInfo) fs.mkdirSync(base, { recursive: true });
  else if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) throw new Error("本机映射暂存目录不是普通目录");
  const realRoot = fs.realpathSync(root);
  const realBase = fs.realpathSync(base);
  const within = path.relative(realRoot, realBase);
  if (!within || within === ".." || within.startsWith(`..${path.sep}`) || path.isAbsolute(within)) throw new Error("本机映射暂存目录会越出项目根目录，已停止。");
  return realBase;
}
function mappedStagingPath(root, destination) {
  const identity = crypto.createHash("sha256").update(path.resolve(destination)).digest("hex").slice(0, 32);
  return path.join(mappedStagingDirectory(root), `.${path.basename(destination)}.simple-sftp-partial-${identity}`);
}

function openMappedStagingStream(staging) {
  let before;
  try { before = fs.lstatSync(staging); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (before && (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1)) throw new Error("暂存槽不是独占普通文件");
  const fd = fs.openSync(staging, before ? fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0) : "wx");
  try {
    const opened = fs.fstatSync(fd), after = fs.lstatSync(staging);
    if (!opened.isFile() || opened.nlink !== 1 || after.isSymbolicLink() || opened.dev !== after.dev || opened.ino !== after.ino || before && (before.dev !== opened.dev || before.ino !== opened.ino)) throw new Error("暂存槽身份发生变化");
    fs.ftruncateSync(fd, 0);
    return fs.createWriteStream(staging, { fd, autoClose: true });
  } catch (error) { fs.closeSync(fd); throw error; }
}

function assertMappedAncestorChain(root, relativePath) {
  let rootStat;
  try { rootStat = fs.lstatSync(root); }
  catch { throw Object.assign(new Error(`本机项目目录不可用：${root}`), { stage: "extract" }); }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw Object.assign(new Error(`本机项目目录必须是真实目录：${root}`), { stage: "extract" });
  }
  let cursor = root;
  const parts = String(relativePath || "").split("/");
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const last = index === parts.length - 1;
    let stat;
    try { stat = fs.lstatSync(cursor); }
    catch (error) {
      if (error.code === "ENOENT") {
        if (last) return;
        throw Object.assign(new Error(`写入前映射父目录缺失：${cursor}`), { stage: "extract" });
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw Object.assign(new Error(`写入前映射路径包含符号链接：${cursor}`), { stage: "extract" });
    }
    if (!last && !stat.isDirectory()) {
      throw Object.assign(new Error(`写入前映射父级不是目录：${cursor}`), { stage: "extract" });
    }
    if (!last) {
      let real;
      try { real = fs.realpathSync(cursor); }
      catch { throw Object.assign(new Error(`无法解析映射父目录：${cursor}`), { stage: "extract" }); }
      const within = path.relative(fs.realpathSync(root), real);
      if (within === ".." || within.startsWith(`..${path.sep}`) || path.isAbsolute(within)) {
        throw Object.assign(new Error(`写入前映射路径越出项目根目录：${relativePath}`), { stage: "extract" });
      }
    }
  }
}

function createTarByteReader(stream) {
  const chunks = [];
  let buffered = 0;
  const pull = () => new Promise((resolve, reject) => {
    if (stream.readableEnded || stream.destroyed || stream.closed) {
      const existing = typeof stream.read === "function" ? stream.read() : null;
      resolve(existing && existing.length ? existing : null);
      return;
    }
    const existing = stream.read();
    if (existing && existing.length) {
      resolve(existing);
      return;
    }
    const onReadable = () => {
      cleanup();
      resolve(stream.read() || Buffer.alloc(0));
    };
    const onDone = () => { cleanup(); resolve(null); };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => {
      stream.off("readable", onReadable);
      stream.off("end", onDone);
      stream.off("close", onDone);
      stream.off("error", onError);
    };
    stream.once("readable", onReadable);
    stream.once("end", onDone);
    stream.once("close", onDone);
    stream.once("error", onError);
  });
  return {
    async take(size) {
      while (buffered < size) {
        const chunk = await pull();
        if (!chunk || !chunk.length) {
          if (!buffered) return null;
          const error = new Error("tar 流在块边界前中断。阶段：解包。下一步：重试整批。");
          error.stage = "extract";
          throw error;
        }
        chunks.push(chunk);
        buffered += chunk.length;
      }
      const out = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const head = chunks[0];
        const need = size - offset;
        if (head.length <= need) {
          head.copy(out, offset);
          offset += head.length;
          buffered -= head.length;
          chunks.shift();
        } else {
          head.copy(out, offset, 0, need);
          chunks[0] = head.subarray(need);
          buffered -= need;
          offset += need;
        }
      }
      return out;
    },
    async discard(size) {
      let left = size;
      while (left > 0) {
        const piece = await this.take(Math.min(left, 64 * 1024));
        if (!piece) {
          const error = new Error("tar 填充块不完整。阶段：解包。下一步：重试整批。");
          error.stage = "extract";
          throw error;
        }
        left -= piece.length;
      }
    },
  };
}

function parseMappedTarHeader(block) {
  if (!block || block.length !== MAPPED_TAR_BLOCK) {
    throw Object.assign(new Error("tar 头长度无效。阶段：解包。"), { stage: "extract" });
  }
  const checksumField = block.subarray(148, 156).toString("ascii");
  if (!/^[\0 ]*[0-7]{6}\0[ \0]$/.test(checksumField) && !/^[\0 ]*[0-7]{6}\0 $/.test(checksumField)) {
    throw Object.assign(new Error("tar 头校验域无效。阶段：解包。"), { stage: "extract" });
  }
  const unsigned = Buffer.from(block);
  unsigned.fill(0x20, 148, 156);
  const sum = unsigned.reduce((total, value) => total + value, 0);
  const expected = parseInt(checksumField.replace(/\0.*$/, "").trim(), 8);
  if (sum !== expected) throw Object.assign(new Error("tar 头校验和不匹配。阶段：解包。"), { stage: "extract" });
  const name = readTarField(block, 0, 100);
  const prefix = readTarField(block, 345, 155);
  const sizeText = block.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
  if (sizeText && !/^[0-7]+$/.test(sizeText)) {
    throw Object.assign(new Error("tar 头大小无效。阶段：解包。"), { stage: "extract" });
  }
  const typeflag = String.fromCharCode(block[156] || 48);
  const size = sizeText ? parseInt(sizeText, 8) : 0;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw Object.assign(new Error("tar 头大小无效。阶段：解包。"), { stage: "extract" });
  }
  const fullName = prefix ? `${prefix.replace(/\/$/, "")}/${name}` : name;
  return { name: fullName.replace(/^\.\//, ""), size, typeflag, pax: typeflag === "x" || typeflag === "g" };
}

function readTarField(block, offset, length) {
  return block.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/, "").trim();
}

function writeStreamChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => error ? reject(error) : resolve());
  });
}

function closeWriteStream(stream) {
  return new Promise((resolve, reject) => {
    stream.end((error) => error ? reject(error) : resolve());
  });
}

async function downloadRemoteToLocal({ localPath, sftp, downloadScope }) {
  return withHostOperationLease("download-workspace", "下载远端工作区", localPath, () => downloadRemoteToLocalCore({ localPath, sftp, downloadScope }));
}

async function downloadRemoteToLocalCore({ localPath, sftp, downloadScope }) {
  if (!sftp || !sftp.remotePath || !sftp.host) {
    throw new Error("未配置可用的 SFTP 远端路径。");
  }

  fs.mkdirSync(localPath, { recursive: true });
  const title = `正在同步远端到本地：${sftp.remotePath} -> ${localPath}`;
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: uploadProgressCancellable(),
    },
    (progress, token) => runRemoteTarExtract({
      localPath,
      sftp,
      downloadScope,
      timeoutMs: transferTimeoutMs(sftp),
      token,
      progress,
    })
  );
}

function runRemoteTarExtract(options) {
  return withFileResourceLeases([fileResourceInput("批量下载", options.localPath, options.downloadScope?.paths || [], "local"),
    fileResourceInput("批量下载", options.sftp.remotePath, options.downloadScope?.paths || [], remoteResourceServer(options.sftp), "read")],
    () => runRemoteTarExtractCore(options), { localPath: options.localPath, host: options.sftp.host, port: options.sftp.port,
      remotePath: options.sftp.remotePath, username: options.sftp.username || "" });
}
async function runRemoteTarExtractCore({ localPath, sftp, downloadScope, timeoutMs, token, transferId, progress }) {
  const remoteCommand = createRemoteTarCommand(sftp, downloadScope);
  if (sftp.sshBinding) await assertBoundSshIdentity(sftp.sshBinding);
  currentApiRequestContext()?.signal?.throwIfAborted();
  currentApiRequestContext()?.assertCurrent?.();
  return new Promise((resolve, reject) => {
    const controller = createTransferController({
      id: transferId || nextTransferId("远端到本地同步"),
      operation: "远端到本地同步",
      observeOnlyIdle: true,
      localPath,
      remotePath: String(sftp && sftp.remotePath || ""),
      host: String(sftp && sftp.host || ""),
    });
    if (controller.status === "cancelled") {
      controller.dispose();
      const error = new Error("传输已取消");
      error.apiData = { notStarted: true };
      reject(error);
      return;
    }
    const sshProc = spawn("ssh", getSshArgs(sftp, remoteCommand), {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tarProc = spawn("tar", ["-xvf", "-", "-C", localPath], {
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    trackTransferResource(sshProc, controller.operationId);
    trackTransferResource(tarProc, controller.operationId);

    let settled = false;
    let sshCode;
    let tarCode;
    let sshStderr = "";
    let tarStderr = "";
    let cancelListener;
    let tokenDisposable;
    let timer;
    let lastProgressAt = 0;

    const stopController = (disposeController = true) => {
      clearTimeout(timer);
      if (tokenDisposable && typeof tokenDisposable.dispose === "function") {
        tokenDisposable.dispose();
      }
      if (disposeController) controller.dispose();
    };

    const disposeAfterProcessesClose = () => {
      if (sshCode === undefined || tarCode === undefined) return;
      clearTimeout(timer);
      if (tokenDisposable && typeof tokenDisposable.dispose === "function") tokenDisposable.dispose();
      controller.dispose();
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      stopController(false);
      try { sshProc.kill(); } catch {}
      try { tarProc.kill(); } catch {}
      reject(classifySftpFailure(error, sftp, {
        command: remoteCommand,
        sshStderr,
        tarStderr,
      }));
      disposeAfterProcessesClose();
    };

    const finish = () => {
      if (settled || sshCode === undefined || tarCode === undefined) return;
      settled = true;
      stopController();
      if (sshCode !== 0 || tarCode !== 0) {
        const failure = new Error(formatProcessFailure({
          operation: "远端到本地同步",
          sshCode,
          tarCode,
          sshStderr,
          tarStderr,
        }));
        reject(classifySftpFailure(failure, sftp, {
          command: remoteCommand,
          sshCode,
          tarCode,
          sshStderr,
          tarStderr,
        }));
        return;
      }
      resolve();
    };

    cancelListener = (reason) => fail(new Error(reason || "传输已取消"));
    controller.onCancel(cancelListener);
    if (token) {
      if (token.isCancellationRequested) {
        fail(new Error("传输已取消"));
      } else if (typeof token.onCancellationRequested === "function") {
        tokenDisposable = token.onCancellationRequested(() => fail(new Error("传输已取消")));
      }
    }


    sshProc.on("error", fail);
    tarProc.on("error", fail);
    sshProc.stderr.on("data", (chunk) => {
      sshStderr = appendProcessOutput(sshStderr, chunk);
    });
    let unpackBuffer = ""; const unpacked = new Set();
    tarProc.stderr.on("data", (chunk) => {
      tarStderr = appendProcessOutput(tarStderr, chunk);
      unpackBuffer += chunk.toString("utf8");
      let newline;
      while ((newline = unpackBuffer.indexOf("\n")) >= 0) {
        const entry = unpackBuffer.slice(0, newline).replace(/\r$/, ""); unpackBuffer = unpackBuffer.slice(newline + 1);
        // Windows bsdtar reports only successfully extracted members with the x prefix.
        if (entry.startsWith("x ") && !unpacked.has(entry)) {
          unpacked.add(entry); controller.updateProgress({ phase: "unpacking", processedFiles: unpacked.size });
        }
      }
      if (unpackBuffer.length > 16384) unpackBuffer = unpackBuffer.slice(-16384);
    });
    tarProc.stdin.on("error", () => {});

    sshProc.stdout.on("data", (chunk) => {
      controller.transferredBytes += chunk.length;
      const now = Date.now();
      if (progress && now - lastProgressAt >= 250) {
        progress.report({ message: `已接收 ${(controller.transferredBytes / 1048576).toFixed(1)} MiB，正在解包` });
        lastProgressAt = now;
      }
    });
    sshProc.stdout.pipe(tarProc.stdin);
    sshProc.on("close", (code, signal) => {
      sshCode = code === null ? `signal ${signal || "unknown"}` : code;
      if (settled) { disposeAfterProcessesClose(); return; }
      finish();
    });
    tarProc.on("close", (code, signal) => {
      tarCode = code === null ? `signal ${signal || "unknown"}` : code;
      if (settled) { disposeAfterProcessesClose(); return; }
      finish();
    });
  });
}

function createRemoteTarCommand(sftp, downloadScope) {
  const remotePath = String(sftp.remotePath).replace(/\/+$/, "");
  const scope = downloadScope && Array.isArray(downloadScope.paths) && downloadScope.paths.length
    ? normalizeDownloadScope(downloadScope)
    : null;
  if (scope) {
    return `python3 -c ${shellQuote(createRemoteDownloadScript(remotePath, scope))}`;
  }
  const args = [
    "tar",
    "-cf",
    "-",
    ...getTarExcludeArgs(sftp.ignore),
    ".",
  ];
  return `cd ${shellQuote(remotePath)} && ${args.map(shellQuote).join(" ")}`;
}

function createRemoteDownloadScript(remotePath, downloadScope, preview = false) {
    const scope = normalizeDownloadScope(downloadScope);
    const payload = Buffer.from(JSON.stringify(scope), "utf8").toString("base64");
    return [
      "import base64,json,os,re,sys,tarfile",
      `root=os.path.realpath(${JSON.stringify(remotePath)})`,
      `scope=json.loads(base64.b64decode(${JSON.stringify(payload)}).decode('utf-8'))`,
      "paths=scope.get('paths') or []",
      "extensions=[str(v).lower() for v in (scope.get('extensions') or ['*'])]",
      "allow_any='*' in extensions",
      "max_bytes=None if scope.get('noSizeLimit') else int(float(scope.get('maxFileSizeMB') or 1024)*1024*1024)",
      "blocked={'.git','.vscode','.codex','zlk_cluster'}",
      "def blocked_path(rel):",
      "    parts=rel.replace('\\\\','/').lower().split('/')",
      "    if any(p in blocked for p in parts): return True",
      "    if parts[0]!='simple_cluster': return False",
      "    if len(parts)==1: return False",
      "    if len(parts)>1 and parts[1] in ('results','debug_runs'): return False",
      "    if len(parts)==2 and parts[1]=='tmp': return False",
      "    if len(parts)>2 and parts[1]=='tmp' and parts[2]=='tmux_logs': return False",
      "    if len(parts)>2 and parts[1]=='tmp' and parts[2]=='cluster_scheduler': return len(parts)>3 and parts[3]!='logs' and not parts[-1].endswith('.log')",
      "    return True",
      "selected=[]",
      "seen=set()",
      "def inside(value):",
      "    try: return os.path.commonpath([root, value]) == root",
      "    except ValueError: return False",
      "def allowed(rel, full):",
      "    if not rel or rel in seen or os.path.islink(full) or not os.path.isfile(full): return False",
      "    if blocked_path(rel): return False",
      "    if max_bytes is not None and os.path.getsize(full) > max_bytes: return False",
      "    lower=rel.lower()",
      "    return allow_any or any(lower.endswith(ext) for ext in extensions)",
      "for rel_root in paths:",
      "    rel_root=str(rel_root or '.').replace('\\\\','/').strip('/') or '.'",
      "    target=os.path.realpath(os.path.join(root, rel_root))",
      "    if not inside(target) or os.path.islink(target): continue",
      "    if os.path.isfile(target):",
      "        rel=os.path.relpath(target,root).replace(os.sep,'/')",
      "        if allowed(rel,target): seen.add(rel); selected.append((rel,target))",
      "        continue",
      "    if not os.path.isdir(target): continue",
      "    for current,dirs,files in os.walk(target,followlinks=False):",
      "        dirs[:]=[d for d in dirs if not os.path.islink(os.path.join(current,d)) and not blocked_path(os.path.relpath(os.path.join(current,d),root).replace(os.sep,'/'))]",
      "        for name in files:",
      "            full=os.path.join(current,name)",
      "            rel=os.path.relpath(full,root).replace(os.sep,'/')",
      "            if allowed(rel,full): seen.add(rel); selected.append((rel,full))",
      "names={}",
      "for rel,full in selected:",
      "    prefix=[]",
      "    for part in rel.split('/'):",
      "        if any(ord(ch)<32 or 0xd800<=ord(ch)<=0xdfff or ch in '<>:\"\\\\|?*' for ch in part) or part.endswith((' ','.')) or re.match(r'^(con|prn|aux|nul|conin\\$|conout\\$|com[1-9¹²³]|lpt[1-9¹²³])(\\.|$)',part,re.I): raise ValueError('远端名称无法在 Windows 本机保存：'+repr(rel))",
      "        prefix.append(part)",
      "        original='/'.join(prefix); key=original.lower()",
      "        if key in names and names[key]!=original: raise ValueError('远端名称在 Windows 本机冲突：'+repr(names[key])+' / '+repr(original))",
      "        names[key]=original",
      ...(preview ? [
        "json.dump([{'path':rel,'sizeBytes':os.path.getsize(full),'kind':'file'} for rel,full in sorted(selected)],sys.stdout,ensure_ascii=False)",
      ] : [
        "with tarfile.open(fileobj=sys.stdout.buffer,mode='w|') as archive:",
        "    for rel,full in sorted(selected): archive.add(full,arcname=rel,recursive=False)",
      ]),
    ].join("\n");
}

function createDefaultDownloadPreviewScript(sftp) {
  const remotePath = String(sftp.remotePath).replace(/\/+$/, "");
  const patterns = getTarExcludeArgs(sftp.ignore).map(value => value.slice("--exclude=".length));
  return [
    "import fnmatch,json,os,stat,sys",
    `root=${JSON.stringify(remotePath)}`,
    `patterns=json.loads(${JSON.stringify(JSON.stringify(patterns))})`,
    "def excluded(rel):",
    "    parts=rel.split('/')",
    "    candidates=['/'.join(parts[i:]) for i in range(len(parts))]",
    "    for pattern in patterns:",
    "        values=['./'+rel] if pattern.startswith('./') else candidates",
    "        if any(fnmatch.fnmatchcase(value,pattern) for value in values): return True",
    "    return False",
    "files=[]",
    "def walk(current,relative=''):",
    "    with os.scandir(current) as entries:",
    "        for entry in entries:",
    "            rel=(relative+'/'+entry.name).lstrip('/')",
    "            if excluded(rel): continue",
    "            info=entry.stat(follow_symlinks=False)",
    "            if stat.S_ISDIR(info.st_mode): walk(entry.path,rel)",
    "            elif stat.S_ISREG(info.st_mode): files.append({'path':rel,'sizeBytes':info.st_size,'kind':'file'})",
    "            elif stat.S_ISLNK(info.st_mode): files.append({'path':rel,'sizeBytes':0,'kind':'symlink'})",
    "            elif not stat.S_ISSOCK(info.st_mode): files.append({'path':rel,'sizeBytes':0,'kind':'special'})",
    "walk(root)",
    "json.dump(files,sys.stdout,ensure_ascii=False)",
  ].join("\n");
}

function getTarExcludeArgs(ignorePatterns) {
  const excludes = new Set();
  addTarExcludePattern(excludes, "clean_dir");
  for (const pattern of Array.isArray(ignorePatterns) ? ignorePatterns : []) {
    addTarExcludePattern(excludes, pattern);
  }
  addTarExcludePattern(excludes, ".vscode");
  addTarExcludePattern(excludes, DEFAULT_HANDOFF_MARKER);
  // r28: the managed handoff tree lives under the remote root; a custom marker basename must
  // never ride the plain root tar. simple_cluster/results and other kept prefixes are untouched.
  addTarExcludePattern(excludes, "simple_cluster/state/simple-sftp");
  return Array.from(excludes).map((pattern) => `--exclude=${pattern}`);
}

function addTarExcludePattern(excludes, pattern) {
  const normalized = String(pattern || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized === ".") return;

  excludes.add(normalized);
  if (!normalized.startsWith("./")) {
    excludes.add(`./${normalized}`);
  }
  if (!normalized.includes("/") && !normalized.includes("*")) {
    excludes.add(`*/${normalized}`);
  }
}

function appendProcessOutput(existing, chunk) {
  return `${existing}${chunk.toString("utf8")}`.slice(-4000);
}

function toPosixPath(value) {
  return String(value).replace(/\\/g, "/");
}

function toTarPath(value) {
  const normalized = toPosixPath(value).replace(/^\/+/, "");
  return normalized.startsWith("-") ? `./${normalized}` : normalized;
}

function formatProcessFailure({ operation, sshCode, tarCode, sshStderr, tarStderr }) {
  const sshText = String(sshStderr || "").trim();
  const tarText = String(tarStderr || "").trim();
  const details = [
    `ssh 退出码：${sshCode}`,
    tarCode === undefined ? "" : `tar 退出码：${tarCode}`,
    sshText ? `ssh: ${sshText}` : "",
    tarText ? `tar: ${tarText}` : "",
  ].filter(Boolean);
  return `${operation || "SFTP 传输"}失败。${details.join(" | ")}`;
}

function classifySftpFailure(error, sftp, context = {}) {
  const classified = classifyTransportFailure(error, context);
  const host = String(sftp && sftp.host || "").trim();
  const port = normalizeSshPort(sftp && sftp.port, 22);
  if (classified.category !== "user_cancelled") {
    classified.message = `SimpleSFTP 到 ${host || "未知主机"}:${port} 的传输失败：${classified.message} ${classified.diagnosis}`;
  }
  classified.apiData = {
    category: classified.category,
    retryable: classified.retryable,
    diagnosis: classified.diagnosis,
    host,
    port,
    remotePath: String(sftp && sftp.remotePath || ""),
    sshStderr: classified.details.sshStderr,
  };
  return classified;
}

function classifyTransportFailure(error, context = {}) {
  const source = error instanceof Error ? error : new Error(String(error || "传输失败"));
  const combined = [
    source.message,
    source.stderr || "",
    String(context.sshStderr || ""),
    String(context.tarStderr || ""),
  ].join("\n").toLowerCase();
  const classified = new Error(source.message || "SimpleSFTP 传输失败。");
  classified.cause = source;
  classified.details = {
    sshExitCode: context.sshCode,
    tarExitCode: context.tarCode,
    sshStderr: String(context.sshStderr || "").slice(-4000),
    tarStderr: String(context.tarStderr || "").slice(-4000),
  };
  if (source.name === "Cancel" || /传输已取消|用户通过 api 取消/.test(combined)) {
    classified.category = "user_cancelled";
    classified.retryable = false;
    classified.diagnosis = "用户或调用方取消了传输。";
    return classified;
  }
  if (/connection timed out|no route to host|network is unreachable/.test(combined)) {
    classified.category = "dns_tcp_unreachable";
    classified.retryable = true;
    classified.diagnosis = "SSH 地址或端口不可达；核对服务器配置、网络和防火墙。";
    return classified;
  }
  if (/传输超过|simple-sftp timeout|timeout|timed out/.test(combined)) {
    classified.category = "transfer_timeout";
    classified.retryable = true;
    classified.diagnosis = "传输超时；先核对 SSH IP、端口和网络，再检查目标负载或增大超时。";
    return classified;
  }
  if (/host key verification failed|remote host identification has changed/.test(combined)) {
    classified.category = "ssh_host_key_failed";
    classified.retryable = false;
    classified.diagnosis = "SSH 主机身份校验失败；核对目标地址与已信任的主机密钥。";
    return classified;
  }
  if (/permission denied \((?:publickey|password|keyboard-interactive)|authentication failed|invalid format\)/.test(combined)) {
    classified.category = "ssh_auth_failed";
    classified.retryable = false;
    classified.diagnosis = "SSH 认证或密钥失败；先用同一 alias 核对认证方式。";
    return classified;
  }
  if (/local forward|forwarding failed|channel .* not opened/.test(combined)) {
    classified.category = "local_forward_unavailable";
    classified.retryable = true;
    classified.diagnosis = "本机转发端口未建立或目标 Agent/SSH 服务不可达。";
    return classified;
  }
  if (/enotfound|no such host|name or service not known|temporary failure in name resolution|econnrefused|connection refused/.test(combined)) {
    classified.category = "dns_tcp_unreachable";
    classified.retryable = true;
    classified.diagnosis = "DNS 或 TCP 链路不可达；核对网络、防火墙和服务器地址。";
    return classified;
  }
  if (/subsystem request failed|unknown subsystem/.test(combined)) {
    classified.category = "sftp_subsystem_unavailable";
    classified.retryable = false;
    classified.diagnosis = "远端 SSH 子系统不可用；确认服务器允许当前账号使用所需子系统。";
    return classified;
  }
  if (/mkdir |permission denied|read-only file system|disk quota exceeded|no space left on device/.test(combined)) {
    classified.category = "remote_permission_denied";
    classified.retryable = false;
    classified.diagnosis = "远端目录权限、只读文件系统或磁盘配额导致写入失败。";
    return classified;
  }
  if (/remote root|outside .*root|路径越界|不安全的受管理代码路径/.test(combined)) {
    classified.category = "remote_root_validation_failed";
    classified.retryable = false;
    classified.diagnosis = "目标路径未通过远端根目录或托管路径安全校验。";
    return classified;
  }
  classified.category = "transport_failed";
  classified.retryable = true;
  classified.diagnosis = "传输失败；请查看 SSH/tar 的退出码和错误输出。";
  return classified;
}

function getSshTarget(sftp) {
  const host = String(sftp.host || "").trim();
  const username = String(sftp.username || "").trim();
  if (!host) throw new Error("缺少 SFTP host。");
  if (!username || host.includes("@")) return host;
  return `${username}@${host}`;
}

function getSshArgs(sftp, command) {
  const args = [];
  const binding = sftp?.sshBinding;
  if (sftp?.privateKeyPath) args.push("-i", String(sftp.privateKeyPath));
  const port = normalizeSshPort(binding ? binding.requestedPort : sftp && sftp.port, 22);
  if (port !== 22) {
    args.push("-p", String(port));
  }
  const rawConnectTimeout = Number((sftp && sftp.connectTimeoutSeconds) || defaultConnectTimeoutSeconds);
  const connectTimeout = Number.isFinite(rawConnectTimeout)
    ? Math.min(Math.max(0, Math.floor(rawConnectTimeout)), 3600)
    : defaultConnectTimeoutSeconds;
  if (connectTimeout > 0) {
    args.push("-o", `ConnectTimeout=${connectTimeout}`);
  }
  const target = binding ? (binding.requestedUser ? `${binding.requestedUser}@${binding.alias}` : binding.alias) : getSshTarget(sftp);
  if (binding) args.push("--");
  args.push(target, command);
  return args;
}

function normalizeSshPort(value, fallback = 22) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

function upsertAgentsFile({ execHost, localPath, remotePath, userName, port }) {
  const agentsPath = path.join(localPath, "AGENTS.md");
  const existing = fs.existsSync(agentsPath)
    ? fs.readFileSync(agentsPath, "utf8")
    : "# Agent Instructions\n";
  const block = createAgentsManagedBlock({ execHost, localPath, remotePath, userName, port });

  let next;
  if (existing.includes(AGENTS_BLOCK_START) && existing.includes(AGENTS_BLOCK_END)) {
    const pattern = new RegExp(
      `${escapeRegExp(AGENTS_BLOCK_START)}[\\s\\S]*?${escapeRegExp(AGENTS_BLOCK_END)}`,
      "m"
    );
    next = existing.replace(pattern, block.trimEnd());
  } else {
    next = `${existing.trimEnd()}\n\n${block}`;
  }

  fs.writeFileSync(agentsPath, `${next.trimEnd()}\n`, "utf8");
}

function createAgentsManagedBlock({ execHost, localPath, remotePath, userName, port }) {
  const sshCommand = createSshCommandTemplate({ execHost, remotePath, userName, port });
  return `${AGENTS_BLOCK_START}
## SimpleSFTP

此工作区在本地 VS Code 中编辑，并通过 SimpleSFTP 与远端 Linux 项目目录同步。

路径映射：

- 远端：${remotePath}
- 本地：${localPath}

工作流：

- 切换设备后开始编辑前，先运行 \`SimpleSFTP：远端同步到本地\`。
- 编辑时保存本地文件，SimpleSFTP 会上传自上次成功同步或上传后发生变化的文件。
- 关闭本设备前，运行 \`SimpleSFTP：上传并标记交接\`，选择 \`上传全部并标记\`。
- 命令、测试、训练、Git 操作和依赖服务器环境的脚本仍应在服务器上执行。

远端命令模板：

\`\`\`bash
${sshCommand}
\`\`\`

除非用户明确要求，不要直接在 Windows 本地运行项目测试或训练。
${AGENTS_BLOCK_END}
`;
}

function createSshCommandTemplate({ execHost, remotePath, userName, port }) {
  const sshPort = normalizeSshPort(port, 22);
  const target = userName ? `${userName}@${execHost}` : execHost;
  const portArgs = sshPort === 22 ? "" : ` -p ${sshPort}`;
  return `ssh${portArgs} ${target} 'cd ${remotePath} && <command>'`;
}

function addGitInfoExclude(localPath, entry) {
  const excludePath = path.join(localPath, ".git", "info", "exclude");
  if (!fs.existsSync(path.dirname(excludePath))) return;

  const existing = fs.existsSync(excludePath)
    ? fs.readFileSync(excludePath, "utf8")
    : "";
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(entry)) return;

  const prefix = existing.trimEnd();
  const next = `${prefix}${prefix ? "\n" : ""}${entry}\n`;
  fs.writeFileSync(excludePath, next, "utf8");
}

function getDeviceName() {
  return os.hostname();
}

function formatTime(value) {
  if (!value) return "未知时间";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

async function deactivate() {
  extensionDeactivating = true;
  for (const controller of [...activeTransfers.values()]) controller.cancel("插件停用");
  for (const resources of activeTransferResources.values()) for (const resource of resources) {
    try { resource.kill?.(); resource.destroy?.(); } catch { /* Keep unconfirmed receipts. */ }
  }
  const boundedWait = async promise => {
    let timer;
    try { await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
    finally { clearTimeout(timer); }
  };
  await boundedWait(Promise.all([...activeTransferResources.keys()].map(waitLocalTransferResources)));
  await boundedWait(persistTransferOperationLedger());
  if (localApiServer) {
    await localApiServer.dispose().catch(() => undefined);
    localApiServer = undefined;
  }
}

function waitLocalTransferResources(operationId) {
  const resources = [...(activeTransferResources.get(operationId) || [])];
  return Promise.all(resources.map(resource => new Promise(resolve => {
    if (resource.closed || resource.destroyed && typeof resource.kill !== "function") { resolve(); return; }
    resource.once("close", resolve);
  })));
}

async function withTransferCapacity(options, work, pool = transferCapacity) {
  const parent = transferContext.getStore();
  const abort = new AbortController();
  const cancel = reason => abort.abort(new Error(reason || "传输已取消"));
  const cancelSubscription = parent?.onCancel(cancel);
  if (parent?.status === "cancelled" || options.token?.isCancellationRequested) cancel("传输已取消");
  const tokenSubscription = options.token?.onCancellationRequested?.(() => cancel("传输已取消"));
  const readSignal = currentApiRequestContext()?.readOnly ? currentApiRequestContext().signal : undefined;
  const cancelRead = () => abort.abort(readSignal.reason);
  readSignal?.addEventListener("abort", cancelRead, { once: true });
  if (readSignal?.aborted) cancelRead();
  const keys = [options.source, options.destination, options.server, options.sftp, options.target, options].filter(item => item?.host).map(item => String(item.host).toLowerCase() + ":" + normalizeSshPort(item.port, 22));
  parent?.pause();
  parent?.setCapacityState?.("queued");
  try {
    return await pool.run(keys, abort.signal, async () => {
      parent?.setCapacityState?.("running");
      parent?.resume();
      try { return await work(); }
      finally { if (parent?.operationId) await waitLocalTransferResources(parent.operationId); }
    });
  } finally { parent?.resume(); cancelSubscription?.dispose?.(); tokenSubscription?.dispose?.(); readSignal?.removeEventListener("abort", cancelRead); }
}

module.exports = {
  activate,
  deactivate,
  __test: {
    addTarExcludePattern,
    // r17-D test hooks: upload-state moved into the project managed tree with the legacy
    // .vscode file kept as a read-only source; tests pin the new/old precedence.
    readUploadState, writeUploadState, projectUploadStatePath,
    // r26: session records use the same managed-tree pattern; tests pin precedence and the
    // getUploadBaselineMs priority chain (upload-state → session → initial) on top of it.
    readLocalSessionRecord, writeLocalSessionRecord, projectSessionPath, getUploadBaselineMs,
    // r28: remote handoff marker placement — pure path derivations for tests; read/write are
    // exercised at source level with a scripted runSsh transport (workspaceIntegration pattern).
    getRemoteMarkerPath, legacyRemoteMarkerPath,
    apiTransferSftp,
    createListRemoteDirsSshArgs,
    createRemoteExtractCommand,
    createRemoteTarCommand,
    createRemoteDownloadScript,
    createMappedDownloadCommand,
    createMappedDownloadScript,
    normalizeMappedDownloadEntries,
    assertMappedLocalDestinations,
    downloadMappedPathsCore,
    setMappedDownloadTransport,
    extractMappedTarStream,
    mappedStagingPath,
    stagedSlotCleanupCandidates,
    stagedSlotStaleReportCommand,
    transferScope64,
    attachStagedStageBlock,
    stagedScope,
    stagedSlotExpirySettings,
    stagedSlotStageBlock,
    reclaimExpiredStagedSlots,
    STAGED_SLOT_DEFAULT_EXPIRY_MS,
    openMappedDownloadStream,
    directSyncTarget,
    directSyncRelativePath,
    directSyncCommand,
    guardedRemoteDeleteCommand,
    removeLocalStagingDirectory,
    batchDestinationGuardCommand,
    directTarBatchCommand,
    tarPackingCommand,
    tarUnpackingCommand,
    stagedTarUnpackingCommand,
    transferCompression,
    negotiateTransferCompression,
    selectTransferCompression,
    setCompressionProbeTransport,
    compressionHistory,
    partitionTransferPaths,
    transferPartitionedTar,
    requiresHostRelay,
    transferChunkedServerFile,
    transferErrorLog,
    syncServerToServerFpsyncCore,
    syncServerToServerFpsync,
    setRemoteBatchTransport,
    batchFileHashScript,
    scopeInventoryScript,
    remoteBatchStage,
    fpsyncProgressTitle,
    planLogPathsFromState,
    projectInventoryScript,
    projectTreeScript,
    projectTreeStateScript,
    setProjectTreeTransport: value => { projectTreeTransport = value; },
    projectTreePathAllowed,
    normalizeDownloadScope,
    normalizeDownloadScopePath,
    relativeRemoteScopePath,
    readTargetDownloadScope,
    writeTargetDownloadScope,
    createAgentsManagedBlock,
    createSshCommandTemplate,
    createWorkspaceTargetName,
    createTransferPreview,
    createTransferController,
    createLocalApiMethods,
    downloadPreviewItems,
    setTransferSettlementTestContext(options = {}) {
      if (Object.hasOwn(options, "cleanupApi")) cleanupFileApi = options.cleanupApi;
      transferRecoveryTestHooks = options.recoveryHooks || null;
      transferRecoveries.clear();
      const values = new Map();
      extensionContext = { globalState: options.globalState || {
        get: (key, fallback) => values.get(key) ?? fallback,
        update: async (key, value) => { values.set(key, structuredClone(value)); },
      }, globalStorageUri: options.globalStorageUri };
      localApiServer = { instanceId: () => String(options.instanceId || "test-instance"), publish() {} };
      if (options.reset !== false) {
        transferLedgerDirty.clear();
        transferLedgerSeen.clear();
        transferLedgerWrite = Promise.resolve();
        transferOperationLedger.clear();
        activeTransferResources.clear();
        activeTransfers.clear();
        activeUploadOperations.clear();
      }
    },
    validatedCodeTakeover,
    beginTransferOperation,
    workspaceUploadTransferScope,
    finishTransferOperation,
    trackTransferResource,
    listTransferOperationState,
    atomicWriteJsonIfMissing,
    migrateLegacyCodeSyncState,
    createManifestUploadPlan,
    createWorkspaceUploadPlan,
    hashUploadPlanChunks,
    classifyTransportFailure,
    isRememberedTransferPath,
    listActiveTransfers,
    currentTransferBusySnapshot, cleanupActivityGuard,
    refreshConnectTimeoutFromConfig,
    resolveCreateProjectTarget,
    updateWorkspaceTargetCore,
    getSshArgs,
    getSshTarget,
    getManifestUploadRelativePaths,
    getMissingManagedFiles,
    formatSftpTargetSummary,
    getTarExcludeArgs,
    isIgnoredLocalPath,
    isSafeRemoteManagedPath,
    mergeIgnorePatterns,
    patternMatchesPath,
    resolveUploadSftp,
    sanitizeRelativeUploadPath,
    sharedServerCandidateKeys,
    simpleSftpConfigSchema,
    simpleSftpConfigSuffix,
    transferTimeoutMs,
    uploadProgressCancellable,
    validateSimpleSftpConfigValue,
    sanitizeServerProfile,
    toTarPath,
    writeWorkspace,
  },
};
