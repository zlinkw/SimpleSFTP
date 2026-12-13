"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ResourceOperationLeaseManager = void 0;
exports.normalizeResourceTarget = normalizeResourceTarget;
exports.resourceTargetsConflict = resourceTargetsConflict;
exports.isManagedCodeInventory = isManagedCodeInventory;
const fs = __importStar(require("fs/promises"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const os = __importStar(require("os"));
const fs_1 = require("fs");
const { isDeepStrictEqual } = require("node:util");
const async_hooks_1 = require("async_hooks");
const child_process_1 = require("child_process");
const StateStore_1 = require("./state-store");
const poolKey = Symbol.for("simple-local.resource-leases.v2");
const contextKey = Symbol.for("simple-local.resource-lease-context.v2");
const globals = globalThis;
const contexts = globals[contextKey] ||= new async_hooks_1.AsyncLocalStorage();
const pools = globals[poolKey] ||= new Map();
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ownerProbeScript = `
$ErrorActionPreference = 'Stop'
$id = [int]$env:SIMPLE_LEDGER_OWNER_PID
$state = 'unknown'
$reason = ''
$p = $null
try {
  try { $p = [System.Diagnostics.Process]::GetProcessById($id) }
  catch {
    $e = $_.Exception
    if ($e -is [System.ArgumentException] -or ($e -is [System.Management.Automation.MethodInvocationException] -and $e.InnerException -is [System.ArgumentException])) { $state = 'gone' }
    else { throw }
  }
  if ($null -ne $p) { if ($p.HasExited) { $state = 'gone' } else { $state = 'alive' } }
} catch { $state = 'unknown'; $reason = $_.Exception.Message }
finally { if ($null -ne $p) { $p.Dispose() } }
@{ pid = $id; state = $state; reason = $reason } | ConvertTo-Json -Compress
`;
const ownerProbeCommand = Buffer.from(ownerProbeScript, "utf16le").toString("base64");
function probeStrictOwner(pid) {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647 || process.platform !== "win32") return Promise.resolve("unknown");
    if (pid === process.pid) return Promise.resolve("alive");
    return new Promise(resolve => {
        (0, child_process_1.execFile)("pwsh.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", ownerProbeCommand],
            { windowsHide: true, timeout: 5000, maxBuffer: 4096, env: { ...process.env, SIMPLE_LEDGER_OWNER_PID: String(pid) } },
            (error, stdout) => {
                if (error) { console.error("清理账本 owner 退出核验失败", pid, error); return resolve("unknown"); }
                try {
                    const result = JSON.parse(String(stdout));
                    if (result?.state === "unknown" && result.reason) console.error("清理账本 owner 退出核验未知", pid, result.reason);
                    resolve(result?.pid === pid && ["alive", "gone"].includes(result.state) ? result.state : "unknown");
                } catch (error) { console.error("清理账本 owner 退出核验响应无效", pid, error); resolve("unknown"); }
            });
    });
}
const LEASE_POLL_BASE_MS = 20;
const LEASE_POLL_MAX_MS = 250;
function waitForLeaseRetry(attempt, signal) {
    if (signal?.aborted)
        return Promise.reject(signal.reason || Object.assign(new Error("Operation aborted."), { name: "AbortError" }));
    const backoff = Math.min(LEASE_POLL_MAX_MS, LEASE_POLL_BASE_MS * (2 ** Math.min(4, Math.max(0, attempt))));
    const delay = backoff + Math.floor(Math.random() * Math.min(40, backoff / 4));
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            error ? reject(error) : resolve();
        };
        const onAbort = () => finish(signal?.reason || Object.assign(new Error("Operation aborted."), { name: "AbortError" }));
        const timer = setTimeout(() => finish(), delay);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted)
            onAbort();
    });
}
function normalizedPath(value) {
    if (!value || value.split(/[\\/]/).includes(".."))
        throw new Error("资源锁目标必须是明确路径，不能包含 ..。");
    if (/^[a-z]:[\\/]|^\\\\/i.test(value)) {
        const normalized = path.win32.normalize(value).replace(/\\/g, "/").toLowerCase();
        return /^[a-z]:\/$/.test(normalized) ? normalized : normalized.replace(/\/$/, "");
    }
    if (!path.posix.isAbsolute(value))
        throw new Error("资源锁需要绝对项目和目标路径。");
    return path.posix.normalize(value).replace(/\/$/, "") || "/";
}
function within(parent, child) { return parent === child || child.startsWith(parent.endsWith("/") ? parent : parent + "/"); }
function normalizeResourceTarget(value) {
    const server = String(value.server || "local").trim().toLowerCase();
    const project = normalizedPath(value.project), target = normalizedPath(value.target || value.project);
    if (!within(project, target))
        throw new Error("资源锁目标不在对应项目内。");
    return { server, project, target, ...(value.access === "read" ? { access: "read" } : {}),
        ...(value.endpointResolved === true ? { endpointResolved: true } : {}),
        ...(value.targetType === "file" ? { targetType: "file" } : {}),
        ...(value.access === "read" && value.codeScope ? { codeScope: value.codeScope } : {}) };
}
function codeScopeIntersects(reader, other) {
    const filter = reader.codeScope;
    if (!filter || reader.access !== "read" || !within(reader.target, other.target) || reader.target === other.target) return true;
    if (!Array.isArray(filter.scopes) || !Array.isArray(filter.includes) || !Array.isArray(filter.held)
        || !Array.isArray(filter.topExcluded) || !Array.isArray(filter.nestedExcluded) || !Array.isArray(filter.generated)
        || typeof filter.explicitOnly !== "boolean") return true;
    const safePath = value => typeof value === "string" && value !== "" && !value.startsWith("/")
        && !value.includes("\\") && !value.split("/").some(part => !part || part === ".." || part === ".");
    if (!filter.scopes.every(value => value === "." || safePath(value)) || !filter.includes.every(safePath)
        || !filter.held.every(value => value && safePath(value.path) && typeof value.directory === "boolean")
        || ![filter.topExcluded, filter.nestedExcluded, filter.generated].every(values => values.every(value => safePath(value) && !value.includes("/")))) return true;
    const relative = other.target.slice(reader.target.length).replace(/^\/+/, "");
    const overlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
    if (filter.held.some(item => item.directory === true && (relative === item.path || relative.startsWith(item.path + "/")))) return false;
    if (other.targetType === "file" && filter.held.some(item => item.directory === false && item.path === relative)) return false;
    const parts = relative.toLowerCase().split("/");
    if (parts.slice(0, -1).some(part => filter.generated.includes(part))) return false;
    const explicit = filter.includes.some(value => overlap(relative, value));
    if (!filter.explicitOnly && !explicit && (filter.topExcluded.includes(parts[0]) || parts.slice(1, -1).some(part => filter.nestedExcluded.includes(part)))) return false;
    return filter.scopes.includes(".") || filter.scopes.some(value => overlap(relative, value));
}
// The optional comparison is directional: a is the new resolved target and b
// is an older, unresolved pending transfer from the same evidenced project.
function resourceTargetsConflict(a, b, unresolvedEndpoint = false) {
    return a.some(x => b.some(y => !(x.access === "read" && y.access === "read") && (x.server === y.server ||
        unresolvedEndpoint && x.server !== "local" && y.server !== "local" && !x.server.startsWith("artifact-admission:") && !y.server.startsWith("artifact-admission:")
          && x.endpointResolved === true && y.endpointResolved !== true)
        && (within(x.target, y.target) || within(y.target, x.target)) && codeScopeIntersects(x, y) && codeScopeIntersects(y, x)));
}
function sameLeaseProject(a, b) {
    const key = value => {
        const raw = String(value || "").replace(/\\/g, "/");
        const text = raw.replace(/\/+$/, "") || (raw.startsWith("/") ? "/" : "");
        return /^[a-z]:\//i.test(text) ? text.toLowerCase() : text;
    };
    const project = value => value.consumerRoot || (value.pluginId === "simple-local.simple-experiment"
        || /^(?:[a-z]:[\\/]|\\\\)/i.test(String(value.hostProjectPath || "")) ? value.hostProjectPath : "");
    const first = key(project(a)), second = key(project(b));
    return Boolean(first && second && first === second);
}
async function canonicalResourceTarget(value) {
    const normalized = normalizeResourceTarget(value);
    if (normalized.server !== "local")
        return normalized;
    async function physical(input) {
        if (process.platform !== "win32" && /^[a-z]:/i.test(input))
            return input;
        const segments = [];
        let current = input;
        for (;;) {
            try {
                return normalizedPath(path.resolve(await fs.realpath(current), ...segments.reverse()));
            }
            catch (error) {
                if (!["ENOENT", "ENOTDIR"].includes(error.code))
                    throw error;
                const parent = path.dirname(current);
                if (parent === current)
                    return input;
                segments.push(path.basename(current));
                current = parent;
            }
        }
    }
    return normalizeResourceTarget({ server: "local", project: await physical(normalized.project), target: await physical(normalized.target), access: normalized.access, targetType: normalized.targetType });
}
/** Per-window bakery admission protects only registry writes, never business operations.
 * Registry release and crash recovery are logical: no filesystem cleanup is required.
 */
function allowsTransferConflict(input, lease) {
    if (input.actionType === "transfer-reconcile" && lease.pendingTransfer === true && lease.pendingCleanup !== true)
        return input.settlementKeys?.includes(lease.leaseId) === true;
    if (input.actionType !== "上传受管理代码文件" || lease.actionType !== "上传受管理代码文件" || lease.pendingCleanup === true) return false;
    if (lease.pendingTransfer === true) return input.settlementKeys?.includes(lease.leaseId) === true;
    const owner = lease.codeUploadOwner;
    return Boolean(owner?.operationId && owner?.instanceId && input.codeTakeoverOwners?.some(item =>
        item.operationId === owner.operationId && item.instanceId === owner.instanceId));
}

// Early code-manifest reads missed the readOnly action list. Only this exact
// pair of read resources can recover that flag, never a broader inventory.
function isManagedCodeInventory(receipt) {
    const { origin, recoveryContext, transferScope: scope } = receipt;
    const params = recoveryContext?.params, source = params?.source, target = origin?.targets?.[0];
    const root = source?.remotePath, port = Number(source?.port);
    if (receipt.status !== "outcomeUnknown" || receipt.remoteMutation !== false || receipt.recovery
        || origin?.method !== "sync.projectInventory" || recoveryContext?.method !== origin.method
        || !Array.isArray(receipt.resourceLeaseKeys) || receipt.resourceLeaseKeys.length !== 1
        || !origin.consumerRoot || origin.consumerRoot !== params?.consumerRoot || !path.win32.isAbsolute(origin.consumerRoot)
        || !Array.isArray(origin.targets) || origin.targets.length !== 1
        || !source?.id || source.id !== target?.id || !source.host || source.host !== target.host
        || !target.username || (source.username ?? source.user) !== target.username
        || (source.user !== undefined && source.user !== target.username)
        || !Number.isInteger(port) || port < 1 || port > 65535 || port !== Number(target.port)
        || !root || root !== target.remotePath || !path.posix.isAbsolute(root) || root === "/" || path.posix.normalize(root) !== root
        || source.projectBoundTarget !== target.projectBoundTarget || !isDeepStrictEqual(source.sshBinding, target.sshBinding)
        || (source.projectBoundTarget === true ? !source.sshBinding || source.taskObservationRoot !== root
            : source.sshBinding || params.projectBinding || source.taskObservationRoot)
        || typeof scope?.readOnly !== "boolean") return false;
    const server = String(source.sshBinding?.hostname || source.host).toLowerCase() + ":" + port;
    const resources = ["simple_cluster", "zlk_cluster"].map(dir => ({
        server, path: root + "/" + dir + "/code_sync_manifest.json", access: "read",
    }));
    return isDeepStrictEqual(scope, { stage: ["file-operation", root, receipt.operationId], resources, readOnly: scope.readOnly });
}

async function writePendingTransferRelease(file, row) {
    const text = JSON.stringify({ ...row, leases: [] });
    await (0, StateStore_1.atomicWriteText)(file + ".ownership", text);
    await (0, StateStore_1.atomicWriteText)(file, text);
}

class ResourceOperationLeaseManager {
    options;
    leasePath;
    ttlMs;
    heartbeatMs;
    windowId;
    processId;
    now;
    directory;
    file;
    state;
    constructor(options) {
        this.options = options;
        this.leasePath = options.leasePath;
        this.ttlMs = Math.max(100, options.ttlMs ?? 30_000);
        this.heartbeatMs = options.heartbeatMs ?? 5_000;
        this.windowId = options.windowId;
        this.processId = options.processId ?? process.pid;
        this.now = options.now || Date.now;
        this.directory = this.leasePath + ".resources-v2";
        const processOwner = `${os.hostname()}:${this.processId}`;
        const stableOwner = this.windowId.startsWith(processOwner + ":") ? processOwner : this.windowId;
        this.file = path.join(this.directory, crypto.createHash("sha256").update(stableOwner).digest("hex") + ".json");
        const key = this.file.toLowerCase();
        if (!pools.has(key))
            pools.set(key, { queue: Promise.resolve(), registry: { schemaVersion: 2, windowId: this.windowId, processId: this.processId, ticket: 0, choosing: false, admissionExpiresAt: 0, leases: [] } });
        this.state = pools.get(key);
    }
    exclusive(operation) {
        const work = this.state.queue.catch(() => undefined).then(operation);
        this.state.queue = work.catch(() => undefined);
        return work;
    }
    async write(avoidReuse = false) {
        if (avoidReuse || this.state.registry.strictAdmission) await fs.mkdir(this.directory, { recursive: true });
        else await this.reuseIdleRegistry();
        const text = JSON.stringify(this.state.registry);
        if (Buffer.byteLength(text, "utf8") > 8 * 1024 * 1024)
            throw new Error("资源锁快照超过有界大小。");
        // A second fixed slot preserves ownership if the main registry is damaged.
        // Declaration precedes commit; business work begins only after the main commit succeeds.
        await (0, StateStore_1.atomicWriteText)(this.file + ".ownership", text);
        await (0, StateStore_1.atomicWriteText)(this.file, text);
    }
    async reuseIdleRegistry() {
        try {
            await fs.lstat(this.file);
            return;
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
        }
        await fs.mkdir(this.directory, { recursive: true });
        const names = (await fs.readdir(this.directory)).filter(name => /^[a-f0-9]{64}[.]json$/.test(name)).sort();
        for (const name of names.slice(0, 512)) {
            const source = path.join(this.directory, name);
            try {
                const row = await this.readRegistry(source);
                const oldPid = row.processId ?? Number(row.windowId.split(":")[1]);
                // Released registries only. Unknown or live owners and recovery records stay protected.
                if (row.pendingCleanupKey || !Number.isInteger(oldPid) || oldPid <= 0 || oldPid === this.processId || row.leases.length || row.choosing || row.ticket ||
                    row.admissionExpiresAt > this.now() || this.ownerAlive({ processId: oldPid }))
                    continue;
                // Atomic rename claims one idle slot: two new owners cannot both consume the source.
                await fs.rename(source, this.file);
                for (const suffix of [".ownership", ".writing", ".ownership.writing"]) {
                    try {
                        const side = await this.readRegistry(source + suffix);
                        if (side.windowId === row.windowId && !side.leases.length && !side.choosing && !side.ticket)
                            await fs.rename(source + suffix, this.file + suffix);
                    }
                    catch { /* Unknown sidecar is retained; new ownership is written to our fixed slots. */ }
                }
                return;
            }
            catch { /* Contested, damaged or unknown records are never reclaimed. */ }
        }
    }
    async readRegistry(file, withSnapshot = false) {
        const handle = await fs.open(file, fs_1.constants.O_RDONLY | (fs_1.constants.O_NOFOLLOW || 0));
        try {
            const before = await handle.stat();
            const current = await fs.lstat(file);
            if (current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino)
                throw new Error("资源锁路径身份无效。");
            if (!before.isFile() || before.nlink > 1 || before.size > 8 * 1024 * 1024)
                throw new Error("资源锁文件身份或大小无效。");
            const bytes = Buffer.alloc(before.size);
            let offset = 0;
            while (offset < bytes.length) {
                const result = await handle.read(bytes, offset, bytes.length - offset, offset);
                if (!result.bytesRead)
                    throw new Error("资源锁读取未前进。");
                offset += result.bytesRead;
            }
            const after = await handle.stat();
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
                throw new Error("资源锁读取期间发生变化。");
            const row = JSON.parse(bytes.toString("utf8"));
            if (row.schemaVersion !== 2 || !Array.isArray(row.leases) || !row.windowId || row.leases.some((lease) => !Array.isArray(lease.resources) || !lease.resources.length))
                throw new Error("资源锁记录损坏。");
            return withSnapshot ? { row, bytes, stat: after } : row;
        }
        finally {
            await handle.close();
        }
    }
    async rows() {
        await fs.mkdir(this.directory, { recursive: true });
        const names = (await fs.readdir(this.directory)).filter(name => /^[a-f0-9]{64}[.]json$/.test(name));
        const rows = await Promise.all(names.map(async (name) => {
            const file = path.join(this.directory, name);
            try {
                return await this.readRegistry(file);
            }
            catch (error) {
                try {
                    return await this.readRegistry(file + ".ownership");
                }
                catch (fallback) {
                    if (error.code === "ENOENT" && fallback.code === "ENOENT")
                        return undefined; // Atomically consumed idle slot.
                    throw Object.assign(new Error("资源锁归属无法核实，记录已保留；请检查持有窗口，不能忽略未知活动锁。"), { code: "RESOURCE_LEASE_OWNER_UNKNOWN" });
                }
            }
        }));
        return rows.filter((row) => row !== undefined);
    }
    async observePendingCleanups(inputs, includeKeys = false) {
        const targets = await Promise.all(inputs.map(input => Promise.all(input.resources.map(canonicalResourceTarget))));
        let names;
        try { names = await fs.readdir(this.directory); }
        catch (error) { if (error.code === "ENOENT") return inputs.map(() => includeKeys ? [] : false); throw error; }
        const slots = names.filter(name => /^[a-f0-9]{64}[.]json(?:[.]ownership)?$/.test(name))
            .map(name => name.replace(/[.]ownership$/, ""));
        const rows = await Promise.all([...new Set(slots)].map(async name => {
            const file = path.join(this.directory, name);
            // Declaration is written to ownership first. Read both copies so
            // an older main slot cannot hide a newly declared cleanup.
            const copies = await Promise.allSettled([this.readRegistry(file), this.readRegistry(file + ".ownership")]);
            if (copies[0].status === "fulfilled" && copies[1].status === "rejected" && copies[1].reason.code !== "ENOENT")
                throw Object.assign(new Error("未能读取清理资源归属副本：" + String(copies[1].reason.message || copies[1].reason)),
                    { code: "RESOURCE_LEASE_OWNER_UNKNOWN" });
            const readable = copies.filter(copy => copy.status === "fulfilled").map(copy => copy.value);
            if (readable.length) return readable;
            const [primary, fallback] = copies.map(copy => copy.reason);
            if (primary.code === "ENOENT" && fallback.code === "ENOENT") return [];
            throw Object.assign(new Error("未能读取清理资源登记：" + String(primary.message || primary)
                + "；备用登记：" + String(fallback.message || fallback)), { code: "RESOURCE_LEASE_OWNER_UNKNOWN" });
        }));
        const snapshots = rows.flat();
        return targets.map(target => {
            const keys = [...new Set(snapshots.flatMap(row => row.leases.filter(lease => lease.pendingCleanup === true
                && resourceTargetsConflict(target, lease.resources, false)).map(lease => lease.leaseId)))];
            return includeKeys ? keys : keys.length > 0;
        });
    }
    async legacyGuard(existingOperation = false) {
        try {
            const text = await fs.readFile(this.leasePath, "utf8");
            let row;
            try {
                row = JSON.parse(text);
            }
            catch {
                row = {};
            }
            // Paired updates block admission, not the transfers already draining.
            // Existing owners still pass all ordinary ownership/heartbeat gates.
            if (existingOperation && row.actionType === "paired-plugin-update")
                return;
            const expiry = Date.parse(row.expiresAt) || (await fs.stat(this.leasePath)).mtimeMs + 30_000;
            if (expiry > this.now())
                throw new Error(`旧版全局锁仍由窗口 ${row.windowId || "未知"} 持有。请重新加载该窗口以完成两款插件升级，然后重试；不能绕过活动旧锁。`);
        }
        catch (error) {
            if (error.code !== "ENOENT")
                throw error;
        }
    }
    async strictOwnerGone(record, cache) {
        if (this.options.ownerAlive) return this.options.ownerAlive(record) === false;
        const pid = record?.processId;
        if (!cache.has(pid)) cache.set(pid, Promise.resolve().then(() => this.options.strictOwnerProbe
            ? this.options.strictOwnerProbe(pid) : probeStrictOwner(pid)).catch(() => "unknown"));
        return await cache.get(pid) === "gone";
    }
    async admission(operation, signal, strict = false, targets) {
        return this.exclusive(async () => {
            const own = this.state.registry;
            const ownerEvidence = new Map();
            signal?.throwIfAborted();
            await this.legacyGuard();
            const before = await this.rows();
            const goneRecords = new Set();
            await Promise.all(before.filter(row => row.windowId !== own.windowId &&
                ((row.choosing || row.ticket > 0) && row.admissionExpiresAt <= this.now() && (strict || row.strictAdmission === true)
                    || strict && targets && row.leases.some(lease => lease.strictLedger === true && Date.parse(lease.expiresAt) <= this.now()
                        && resourceTargetsConflict(targets, lease.resources))))
                .map(async row => { if (await this.strictOwnerGone(row, ownerEvidence)) goneRecords.add(JSON.stringify(row)); }));
            const gone = row => goneRecords.has(JSON.stringify(row));
            signal?.throwIfAborted();
            own.choosing = true;
            own.strictAdmission = strict;
            own.admissionExpiresAt = this.now() + 30_000;
            try {
                await this.write();
                const rows = await this.rows();
                const activeAdmission = row => {
                    if (!row.choosing && !(row.ticket > 0)) return false;
                    if (row.admissionExpiresAt > this.now()) return true;
                    if (!(strict || row.strictAdmission === true)) return false;
                    return !gone(row);
                };
                const activeRows = rows.map(activeAdmission);
                own.ticket = 1 + Math.max(0, ...rows.filter((_, index) => activeRows[index]).map(row => row.ticket));
                own.choosing = false;
                await this.write();
                const started = Date.now();
                let renewed = started, pollAttempt = 0;
                for (;;) {
                    signal?.throwIfAborted();
                    const current = await this.rows();
                    const active = current.map(activeAdmission);
                    const earlier = current.some((row, index) => row.windowId !== own.windowId && active[index] &&
                        (row.choosing || row.ticket > 0 && (row.ticket < own.ticket || row.ticket === own.ticket && row.windowId < own.windowId)));
                    if (!earlier)
                        return await operation(current, gone);
                    if (strict || current.some((row, index) => row.windowId !== own.windowId && active[index] && row.strictAdmission === true))
                        throw Object.assign(new Error("清理账本正由其他窗口更新，请重查后重试。"), { code: "CLEANUP_LEDGER_BUSY" });
                    if (Date.now() - started >= 30_000)
                        throw new Error("资源锁协调 30 秒无有效响应，请重新加载持有窗口后重试。");
                    if (Date.now() - renewed >= Math.min(1000, this.ttlMs / 3)) {
                        for (const lease of own.leases) {
                            if (Date.parse(lease.expiresAt) > this.now()) {
                                lease.heartbeatAt = new Date(this.now()).toISOString();
                                lease.expiresAt = new Date(this.now() + this.ttlMs).toISOString();
                            }
                        }
                        await this.write();
                        renewed = Date.now();
                    }
                    await waitForLeaseRetry(pollAttempt++, signal);
                }
            }
            finally {
                own.ticket = 0;
                own.choosing = false;
                own.admissionExpiresAt = 0;
                own.strictAdmission = false;
                await this.write(true);
            }
        });
    }
    async run(input, operation) {
        if (input.readOnly)
            return operation();
        const handle = await this.acquire(input);
        try {
            return await contexts.run([...(contexts.getStore() || []), handle.record], async () => {
                const result = await operation();
                await handle.assertHeld();
                return result;
            });
        }
        finally {
            await handle.release();
        }
    }
    async reservePendingCleanup(key, input) {
        return this.reservePendingOperation(key, input, "cleanup");
    }
    async reservePendingTransfer(key, input) {
        return this.reservePendingOperation(key, input, "transfer");
    }
    async reservePendingOperation(key, input, kind) {
        if (!String(key || "").trim()) throw new Error("清理范围缺少请求身份。");
        const targets = await Promise.all(input.resources.map(canonicalResourceTarget));
        if (!targets.length) throw new Error("清理范围缺少目标路径。");
        const file = path.join(this.directory, crypto.createHash("sha256").update("cleanup:" + key).digest("hex") + ".json");
        return this.admission(async rows => {
            let previous;
            try { previous = await this.readRegistry(file); }
            catch (error) { if (error.code !== "ENOENT") throw error; }
            if (previous && (previous.pendingCleanupKey !== key || previous.leases.length))
                throw Object.assign(new Error("清理请求仍在执行或结果未知，不能重复执行。"), { code: "RESOURCE_CONFLICT" });
            const parents = contexts.getStore() || [];
            for (const row of rows) for (const lease of row.leases) {
                if (kind === "cleanup" && input.confirmedPaths === true && lease.pendingCleanup !== true) continue;
                if (kind === "transfer" && parents.some(parent => parent.leaseId === lease.leaseId && parent.resourceFile === lease.resourceFile)) continue;
                if (kind === "transfer" && allowsTransferConflict(input, lease)) continue;
                if ((lease.pendingCleanup === true || lease.pendingTransfer === true || (lease.strictLedger === true || Date.parse(lease.expiresAt) > this.now()) && this.ownerAlive(lease, lease.strictLedger === true)) && resourceTargetsConflict(targets, lease.resources, lease.pendingTransfer === true && sameLeaseProject(input, lease))) {
                    const error = this.options.conflictError?.(lease) || new Error("清理目标与正在执行的文件操作冲突。");
                    error.message = `目标与在途操作冲突：${lease.resources.map(resource => `${resource.server} ${resource.target}`).join("、")}；操作 ${lease.actionLabel || lease.actionType}。旧端点未解析时无法证明独立，请核实原操作。`;
                    error.code = "RESOURCE_CONFLICT"; throw error;
                }
            }
            const lease = { ...input, resources: targets, leaseId: key, resourceFile: file,
                ...(kind === "cleanup" ? { pendingCleanup: true } : { pendingTransfer: true }),
                windowId: this.windowId, processId: this.processId, heartbeatAt: new Date(this.now()).toISOString(),
                actionLabel: input.actionLabel || input.actionType, expiresAt: "9999-12-31T23:59:59.999Z" };
            const record = { schemaVersion: 2, windowId: this.windowId, processId: this.processId,
                pendingCleanupKey: key, ticket: 0, choosing: false, admissionExpiresAt: 0, leases: [lease] };
            const text = JSON.stringify(record);
            await (0, StateStore_1.atomicWriteText)(file + ".ownership", text);
            await (0, StateStore_1.atomicWriteText)(file, text);
            return lease;
        });
    }
    async runPendingTransfer(key, input, work, onAdmitted) {
        const targets = await Promise.all(input.resources.map(canonicalResourceTarget));
        const parents = contexts.getStore() || [];
        const parent = parents.find(row => row.pendingTransfer === true && targets.every(target => row.resources.some(held =>
            !held.codeScope && held.server === target.server && (held.access !== "read" || target.access === "read") && within(held.target, target.target))));
        if (parent) return { borrowed: true, value: await work() };
        const record = await this.reservePendingTransfer(key, input);
        onAdmitted();
        return { borrowed: false, value: await contexts.run([...parents, record], work) };
    }
    async resolvePendingCleanup(key) {
        const file = path.join(this.directory, crypto.createHash("sha256").update("cleanup:" + key).digest("hex") + ".json");
        return this.admission(async () => {
            let row;
            try { row = await this.readRegistry(file); }
            catch (error) { if (error.code === "ENOENT") return; throw error; }
            if (row.pendingCleanupKey !== key) throw new Error("清理资源登记身份不匹配。");
            row.leases = [];
            const text = JSON.stringify(row);
            await (0, StateStore_1.atomicWriteText)(file + ".ownership", text);
            await (0, StateStore_1.atomicWriteText)(file, text);
        });
    }
    validPendingTransferKey(operationId, key) {
        const prefix = "transfer:" + String(operationId || "") + ":";
        return Boolean(operationId && typeof key === "string" && key.startsWith(prefix)
            && uuidV4.test(key.slice(prefix.length)));
    }
    // Only the original ledger can bind a transfer UUID to its request. This
    // proves release of that reservation, not process exit or transfer success.
    async assertPendingTransferReleased(key, receipt) {
        await this.readPendingTransferPair(key, receipt, false);
        return true;
    }
    async readPendingTransferPair(key, receipt, acceptReservation, checkUnregistered = false) {
        if (typeof receipt?.operationId !== "string" || !this.validPendingTransferKey(receipt.operationId, key)
            || !Array.isArray(receipt.resourceLeaseKeys)
            || receipt.resourceLeaseKeys.length !== 1 || receipt.resourceLeaseKeys[0] !== key)
            throw new Error("传输资源登记与原操作不匹配。");
        const instance = /^([1-9][0-9]{0,9}):(.+)$/.exec(receipt.operationInstanceId);
        const pid = Number(instance?.[1]), instanceStart = Date.parse(instance?.[2]), started = Date.parse(receipt.startedAt);
        if (typeof receipt.operationInstanceId !== "string" || !Number.isFinite(instanceStart) || !Number.isFinite(started) || started < instanceStart
            || new Date(instanceStart).toISOString() !== instance[2] || new Date(started).toISOString() !== receipt.startedAt)
            throw new Error("原传输实例或启动时间无法核实。");
        const file = path.join(this.directory, crypto.createHash("sha256").update("cleanup:" + key).digest("hex") + ".json");
        const slots = [file, file + ".ownership"];
        const checkDrafts = async () => {
            for (const slot of slots) {
                try { await fs.lstat(slot + ".writing"); }
                catch (error) { if (error.code === "ENOENT") continue; throw error; }
                throw new Error("传输资源登记存在未完成的写入。");
            }
        };
        const directory = await fs.lstat(this.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("传输资源登记目录无效。");
        await checkDrafts();
        if (checkUnregistered) {
            // The old inventory persisted its proposed key before admission.
            // Absence of both slots is distinct from a committed release.
            const state = await Promise.all(slots.map(slot => fs.lstat(slot).catch(error => {
                if (error.code !== "ENOENT") throw error;
                return null;
            })));
            if (state.every(stat => stat === null)) {
                await checkDrafts();
                const current = await fs.lstat(this.directory);
                if (directory.dev !== current.dev || directory.ino !== current.ino || current.isSymbolicLink())
                    throw new Error("传输资源登记目录核实期间发生变化。");
                return { file, row: null };
            }
            if (state.some(stat => stat === null)) throw new Error("原清单读取登记缺少副本，保留原范围。");
        }
        const copies = await Promise.all(slots.map(slot => this.readRegistry(slot, true)));
        const { windowId } = copies[0].row, prefix = os.hostname() + ":" + pid + ":";
        if (typeof windowId !== "string" || !windowId.startsWith(prefix) || !uuidV4.test(windowId.slice(prefix.length)))
            throw new Error("原传输资源持有窗口无法核实。");
        // Reservation always writes a nonempty lease. Release commits the
        // empty ownership slot first, then the main slot. Never use fallback.
        const expected = Buffer.from(JSON.stringify({ schemaVersion: 2, windowId, processId: pid,
            pendingCleanupKey: key, ticket: 0, choosing: false, admissionExpiresAt: 0,
            leases: acceptReservation ? copies[0].row.leases : [] }), "utf8");
        for (const [index, { bytes, stat }] of copies.entries()) {
            if (!bytes.equals(expected) || stat.mtimeMs < started)
                throw new Error("原传输资源登记缺少一致的释放记录。");
            const current = await fs.lstat(slots[index]);
            if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.dev !== stat.dev
                || current.ino !== stat.ino || current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs)
                throw new Error("传输资源登记核实期间发生变化。");
        }
        await checkDrafts();
        const currentDirectory = await fs.lstat(this.directory);
        if (!currentDirectory.isDirectory() || currentDirectory.isSymbolicLink()
            || currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino)
            throw new Error("传输资源登记目录核实期间发生变化。");
        return { file, row: copies[0].row, started, earliestWrite: Math.min(...copies.map(copy => copy.stat.mtimeMs)) };
    }
    async settleExitedInventory(key, receipt, assertExited, assertKeyAvailable) {
        // Process inspection must not hold up unrelated registry admissions.
        if (await assertExited() === false) throw new Error("未证实原清单读取已退出。");
        return this.admission(async rows => {
            const origin = receipt.origin, scope = receipt.transferScope;
            const target = origin?.targets?.[0], project = target?.remotePath, port = Number(target?.port);
            // Older queued inventories could inherit an already settled upload's
            // operation ID. Its write scope is never the read reservation.
            const inherited = origin?.method === "upload.files" && receipt.status === "settled"
                && receipt.remoteMutation === true && !receipt.recovery;
            const source = receipt.recoveryContext?.params?.source;
            const remoteOnly = origin?.consumerRoot === undefined && !origin?.localPath
                && receipt.recoveryContext?.method === "sync.projectInventory" && source && !receipt.recoveryContext.params.localPath
                && receipt.recoveryContext.params.consumerRoot === undefined && !receipt.recoveryContext.params.projectBinding
                && source?.projectBoundTarget === true && target?.projectBoundTarget === true
                && source.taskObservationRoot === project && source.remotePath === project && source.id === target.id
                && source.host === target.host && (source.username || source.user) === target.username && Number(source.port) === port
                && !!target.sshBinding && isDeepStrictEqual(target.sshBinding, source.sshBinding);
            const discover = key === undefined && remoteOnly && Array.isArray(receipt.resourceLeaseKeys) && !receipt.resourceLeaseKeys.length;
            const recheck = discover && receipt.status === "settled" && receipt.recovery?.kind === "verified-read-transfer-exit"
                && receipt.recovery.originalOutcome === "outcomeUnknown" && isDeepStrictEqual(receipt.recovery.proofs, []);
            const managedCode = isManagedCodeInventory(receipt);
            if ((!inherited && ((!recheck && receipt.status !== "outcomeUnknown") || receipt.remoteMutation !== false
                    || origin?.method !== "sync.projectInventory" || (scope?.readOnly !== true && !managedCode)
                    || !isDeepStrictEqual(scope.stage, ["file-operation", project, receipt.operationId])))
                || !Array.isArray(origin.targets) || origin.targets.length !== 1
                || (!remoteOnly && (!origin.consumerRoot || !path.win32.isAbsolute(origin.consumerRoot)))
                || (origin.localPath && normalizedPath(origin.localPath) !== normalizedPath(origin.consumerRoot))
                || !target?.id || !target.host || !Number.isInteger(port) || port < 1 || port > 65535
                || !project || !path.posix.isAbsolute(project) || project === "/" || normalizedPath(project) !== project
                || !Array.isArray(scope?.resources) || !scope.resources.length)
                throw new Error("原项目清单读取身份不匹配。");
            // A crash can leave a committed reservation without its pointer in
            // the transfer ledger. Only consider a unique exact operation UUID.
            const owners = rows.flatMap(other => other.leases.filter(item => this.validPendingTransferKey(receipt.operationId, item.leaseId)));
            if (discover) {
                if (!owners.length) return "no-key";
                if (owners.length !== 1 || owners[0].pendingTransfer !== true || assertKeyAvailable(owners[0].leaseId) !== true)
                    throw new Error("读取登记不能唯一绑定到原请求。");
                key = owners[0].leaseId;
            }
            if (owners.some(item => item.leaseId !== key) || owners.length > 1)
                throw new Error("传输资源登记身份不匹配。");
            const binding = discover ? { ...receipt, resourceLeaseKeys: [key] } : receipt;
            const { file, row, started, earliestWrite } = await this.readPendingTransferPair(key, binding, true, remoteOnly && !discover);
            if (rows.filter(other => other.pendingCleanupKey === key).length !== (row ? 1 : 0))
                throw new Error("传输资源登记身份不匹配。");
            const lease = row?.leases[0];
            const server = String(target.sshBinding?.hostname || target.host).toLowerCase() + ":" + port;
            // Older inventory reservations predate endpointResolved. For one
            // endpoint that marker must be consistent across the entire list.
            const resolved = target.sshBinding && lease?.resources[0]?.endpointResolved === true;
            const exactTarget = p => p && normalizedPath(p) === p && within(project, p);
            let reads = scope.resources;
            if (inherited) {
                const settled = Date.parse(receipt.settledAt);
                if (!lease || !target.username || !require("node:net").isIP(target.host) || target.sshBinding
                    || !Number.isFinite(settled) || settled < started || settled >= Date.parse(lease.heartbeatAt)
                    || !lease.resources?.length || !scope.resources.every(file => exactTarget(file.path) && file.path !== project
                        && isDeepStrictEqual(file, { server, path: file.path })))
                    throw new Error("无法核对上传结束后独立登记的清单读取。");
                const files = [...new Set(scope.resources.map(file => path.posix.relative(project, file.path)))].sort();
                const batch = "upload-files:" + crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
                if (!isDeepStrictEqual(scope.stage, [server, project, batch]) || scope.readOnly
                    || lease.resources.some(read => !exactTarget(read.target)
                        || scope.resources.some(file => within(read.target, file.path) || within(file.path, read.target))))
                    throw new Error("上传与后续读取范围无法区分。");
                reads = lease.resources.map(read => ({ server: read.server, path: read.target, access: read.access }));
            }
            const resources = reads.map(resource => {
                const filePath = resource?.path;
                if (!exactTarget(filePath)
                    || !isDeepStrictEqual(resource, { server, path: filePath, access: "read" }))
                    throw new Error("原清单读取范围与服务器不匹配。");
                return { server, project, target: filePath, access: "read", ...(resolved ? { endpointResolved: true } : {}) };
            });
            if (!row) return "no-registration";
            if (!lease && !owners.length) return true;
            if (!lease || owners.length !== 1 || !isDeepStrictEqual(owners[0], lease))
                throw new Error("读取登记在核实期间发生变化。");
            const heartbeat = Date.parse(lease.heartbeatAt);
            if (row.leases.length !== 1 || row.windowId === this.windowId || !Number.isFinite(heartbeat)
                || new Date(heartbeat).toISOString() !== lease.heartbeatAt || heartbeat < started || heartbeat > Math.ceil(earliestWrite))
                throw new Error("原项目清单读取身份或登记时间不匹配。");
            const actionType = managedCode && (!scope.readOnly || !source.projectBoundTarget || lease.actionType === "读取代码同步清单")
                ? "读取代码同步清单" : "读取项目清单";
            if (!isDeepStrictEqual(lease, { pluginId: "simple-local.simple-sftp", workspaceUri: "file://" + project,
                hostProjectPath: project, actionType, actionLabel: actionType, resources,
                ...(!remoteOnly ? { consumerRoot: origin.consumerRoot } : {}), leaseId: key, resourceFile: file, pendingTransfer: true,
                windowId: row.windowId, processId: row.processId, heartbeatAt: lease.heartbeatAt, expiresAt: "9999-12-31T23:59:59.999Z" }))
                throw new Error("原清单读取登记与目标范围不匹配。");
            await writePendingTransferRelease(file, row);
            await this.assertPendingTransferReleased(key, binding);
            return discover ? { releasedReadKey: key } : true;
        });
    }
    async resolvePendingTransfer(key, operationId) {
        if (!this.validPendingTransferKey(operationId, key)) throw new Error("传输资源登记身份不匹配。");
        const file = path.join(this.directory, crypto.createHash("sha256").update("cleanup:" + key).digest("hex") + ".json");
        return this.admission(async () => {
            let row;
            try { row = await this.readRegistry(file); }
            catch (error) { if (error.code === "ENOENT") return; throw error; }
            if (row.pendingCleanupKey !== key || row.leases.length > 1 || row.leases.some(lease =>
                lease.leaseId !== key || lease.pendingTransfer !== true || lease.pendingCleanup === true))
                throw new Error("传输资源登记类型或身份不匹配。");
            if (!row.leases.length) return;
            await writePendingTransferRelease(file, row);
        });
    }
    async acquire(input) {
        const targets = await Promise.all((input.resources?.length ? input.resources : [{ server: "local", project: input.hostProjectPath }]).map(canonicalResourceTarget));
        if (input.strictLedger === true && (targets.length !== 1 || targets[0].targetType !== "file"))
            throw new Error("账本资源必须绑定单个短事务文件。");
        for (const field of ["pluginId", "workspaceUri", "hostProjectPath", "actionType"])
            if (!String(input[field] || "").trim())
                throw new Error(`资源锁缺少 ${field}。`);
        const parents = contexts.getStore() || [];
        const parent = parents.find(row => row.windowId === this.windowId && row.resourceFile === this.file && targets.every((target) => row.resources.some((held) => !held.codeScope && held.server === target.server && (held.access !== "read" || target.access === "read") && within(held.target, target.target))));
        if (parent)
            return { record: parent, assertHeld: () => this.assertOwned(parent), release: async () => undefined };
        const time = this.now();
        const record = { ...input, schemaVersion: 1, leaseId: crypto.randomUUID(), windowId: this.windowId, processId: this.processId, resourceFile: this.file,
            resources: targets, actionLabel: input.actionLabel || input.actionType, createdAt: new Date(time).toISOString(), heartbeatAt: new Date(time).toISOString(), expiresAt: new Date(time + this.ttlMs).toISOString() };
        const waitStarted = Date.now();
        let conflictAttempt = 0;
        for (;;) {
            try {
                await this.admission(async (rows, gone) => {
                    input.signal?.throwIfAborted();
                    for (const row of rows)
                        for (const lease of row.leases) {
                            if (allowsTransferConflict(input, lease)) continue;
                            if (!resourceTargetsConflict(targets, lease.resources, lease.pendingTransfer === true && sameLeaseProject(input, lease))) continue;
                            if (input.strictLedger === true && lease.strictLedger === true && row.windowId === lease.windowId
                                && row.processId === lease.processId && Date.parse(lease.expiresAt) <= this.now()
                                && gone(row)) continue;
                            if (lease.pendingCleanup === true || lease.pendingTransfer === true || lease.strictLedger === true
                                || Date.parse(lease.expiresAt) > this.now() && this.ownerAlive(lease)) {
                                const conflict = this.options.conflictError?.(lease) || new Error(`目标正在由 ${lease.windowId} 的“${lease.actionLabel}”修改，请等待该操作完成后重试。`);
                                if (lease.pendingCleanup === true || lease.pendingTransfer === true) conflict.message = `目标与未结算操作冲突：${lease.resources.map(resource => `${resource.server} ${resource.target}`).join("、")}；请求 ${lease.leaseId}。旧端点未解析时无法证明独立，请查询该操作的实际状态后重试。`;
                                conflict.code = "RESOURCE_CONFLICT";
                                throw conflict;
                            }
                        }
                    this.state.registry.leases = this.state.registry.leases.filter(row => Date.parse(row.expiresAt) > this.now() || row.strictLedger === true && this.ownerAlive(row, true));
                    record.heartbeatAt = new Date(this.now()).toISOString();
                    record.expiresAt = new Date(this.now() + this.ttlMs).toISOString();
                    this.state.registry.leases.push(record);
                }, input.signal, input.strictLedger === true, targets);
                break;
            }
            catch (error) {
                if (input.strictLedger === true || !input.waitForConflict || error.code !== "RESOURCE_CONFLICT" || Date.now() - waitStarted >= 30_000)
                    throw error;
                input.signal?.throwIfAborted();
                await waitForLeaseRetry(conflictAttempt++, input.signal);
            }
        }
        let released = false, lost;
        const renew = async () => this.exclusive(async () => {
            await this.assertOwned(record);
            record.heartbeatAt = new Date(this.now()).toISOString();
            record.expiresAt = new Date(this.now() + this.ttlMs).toISOString();
            await this.write(record.strictLedger === true);
        });
        const timer = this.heartbeatMs > 0 ? setInterval(() => { if (!released)
            void renew().catch(error => { lost = error; }); }, this.heartbeatMs) : undefined;
        timer?.unref?.();
        return { record, assertHeld: async () => { if (lost)
                throw lost; await this.assertOwned(record); }, release: async () => {
                if (released)
                    return;
                released = true;
                clearInterval(timer);
                await this.exclusive(async () => { this.state.registry.leases = this.state.registry.leases.filter(row => row.leaseId !== record.leaseId); await this.write(record.strictLedger === true); });
            } };
    }
    async assertOwned(record) {
        await this.legacyGuard(true);
        const own = record.strictLedger === true ? await this.readRegistry(this.file) : JSON.parse(await fs.readFile(this.file, "utf8"));
        if (own.windowId !== this.windowId || !own.leases.some((row) => row.leaseId === record.leaseId
            && (record.strictLedger === true ? row.strictLedger === true && row.processId === record.processId
                && row.windowId === record.windowId && row.resourceFile === record.resourceFile
                && JSON.stringify(row.resources) === JSON.stringify(record.resources) : Date.parse(row.expiresAt) > this.now()))) {
            throw this.options.lostError?.() || new Error("资源锁持有证明已失效，停止提交修改；请重新加载窗口后重试。");
        }
    }
    ownerAlive(record, strict = false) {
        if (this.options.ownerAlive)
            return this.options.ownerAlive(record) !== false;
        // A failed PID probe is not proof of exit on Windows. Until an
        // authoritative owner-exit observation is available, strict metadata
        // leases remain held rather than being stolen after TTL expiry.
        if (strict) return true;
        // Only ESRCH proves disappearance; Windows permission/probe failures are not proof.
        try {
            process.kill(record.processId, 0);
            return true;
        }
        catch (error) {
            return error.code !== "ESRCH";
        }
    }
    async inspect() { return { records: (await this.rows()).flatMap(row => row.leases).filter(row => row.strictLedger === true && this.ownerAlive(row, true) || Date.parse(row.expiresAt) > this.now()) }; }
}
exports.ResourceOperationLeaseManager = ResourceOperationLeaseManager;
