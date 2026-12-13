// Runs inside the actual SSH writer. The slot descriptor is inherited by its
// children, so a disconnected client cannot make a surviving writer disappear.
const script = String.raw`
import base64, fcntl, hashlib, json, os, re, shutil, stat, subprocess, sys, uuid

def read_exact(count):
    chunks = []
    while count:
        chunk = os.read(0, min(count, 65536))
        if not chunk: raise ValueError("TRANSFER_ADMISSION_INPUT_INCOMPLETE")
        chunks.append(chunk)
        count -= len(chunk)
    return b"".join(chunks)

size = read_exact(16)
if not re.fullmatch(b"[0-9a-f]{16}", size): raise ValueError("TRANSFER_ADMISSION_INPUT_INVALID")
length = int(size, 16)
payload = json.loads(read_exact(length).decode("utf-8"))
if not isinstance(payload, list) or len(payload) not in (8, 9, 10): raise ValueError("TRANSFER_ADMISSION_INPUT_INVALID")
root, paths, operation_id, instance_id, command, require_task_observation, bound_project_roots, takeover_owners = payload[:8]
check_task_conflicts = payload[8] if len(payload) >= 9 else True
task_socket = payload[9] if len(payload) == 10 else None
if task_socket is not None and (not isinstance(task_socket, str) or not os.path.isabs(task_socket) or os.path.normpath(task_socket) != task_socket or "\n" in task_socket):
    raise ValueError("TRANSFER_TASK_SOCKET_INVALID")
if require_task_observation and not task_socket: raise ValueError("TRANSFER_TASK_SOCKET_UNKNOWN")
if type(check_task_conflicts) is not bool: raise ValueError("TRANSFER_ADMISSION_INPUT_INVALID")
if not isinstance(root, str) or not os.path.isabs(root) or os.path.normpath(root) != os.path.realpath(root):
    raise ValueError("TRANSFER_ADMISSION_ROOT_INVALID")
root = os.path.realpath(root)
if not isinstance(bound_project_roots, list): raise ValueError("TRANSFER_ADMISSION_BOUND_ROOT_INVALID")
for bound_project_root in bound_project_roots:
    if not isinstance(bound_project_root, str) or not os.path.isabs(bound_project_root) or os.path.realpath(bound_project_root) != bound_project_root:
        raise ValueError("TRANSFER_ADMISSION_BOUND_ROOT_INVALID")
if not operation_id or not instance_id or not isinstance(paths, list) or not paths:
    raise ValueError("TRANSFER_ADMISSION_IDENTITY_REQUIRED")
if not isinstance(takeover_owners, list) or any(not isinstance(item, dict) or not isinstance(item.get("operationId"), str)
        or not item["operationId"] or not isinstance(item.get("instanceId"), str) or not item["instanceId"] for item in takeover_owners):
    raise ValueError("TRANSFER_ADMISSION_OWNER_INVALID")
resolved = []
for relative in paths:
    if not isinstance(relative, str) or not relative or relative.startswith("/") or "\\" in relative or any(part in ("", ".", "..") for part in relative.split("/")):
        raise ValueError("TRANSFER_ADMISSION_PATH_INVALID")
    target = os.path.normpath(os.path.join(root, relative))
    if os.path.commonpath([root, target]) != root or target == root or os.path.realpath(target) != target:
        raise ValueError("TRANSFER_ADMISSION_PATH_INVALID")
    resolved.append(target)

def tmux(args, socket=None):
    try:
        result = subprocess.run(["tmux", *(["-S", socket] if socket else []), *args], capture_output=True, text=True, timeout=5)
    except FileNotFoundError as error:
        if args[0] == "list-panes" and socket is None and not require_task_observation and shutil.which("tmux") is None:
            return None
        raise RuntimeError("TRANSFER_TASK_QUERY_FAILED: tmux executable unavailable") from error
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError("TRANSFER_TASK_QUERY_FAILED: " + str(error)) from error
    if result.returncode:
        error = (result.stderr or "").strip().lower()
        if args[0] == "list-panes" and socket is None and (error.startswith("no server running on ") or error == "no sessions"
                or "error connecting" in error and ("no such file or directory" in error or "connection refused" in error)):
            return ""
        raise RuntimeError("TRANSFER_TASK_QUERY_FAILED: " + (result.stderr or "")[-1000:])
    return result.stdout.rstrip("\r\n")

def read_job(pane, encoded, socket=None):
    header = json.loads(base64.urlsafe_b64decode(encoded).decode("utf-8"))
    binding = header.get("_se_payload")
    if binding is None: return header
    if not isinstance(binding, dict) or binding.get("version") != 1 or type(binding.get("parts")) is not int or not 1 <= binding["parts"] <= 1024 or not re.fullmatch(r"[a-f0-9]{64}", str(binding.get("sha256") or "")):
        raise ValueError("TRANSFER_TASK_IDENTITY_INVALID")
    prefix = "job_" + binding["sha256"][:16] + "_"
    chunks = []
    for start in range(0, binding["parts"], 32):
        fmt = "".join("#{@se_" + prefix + str(index) + "}" for index in range(start, min(start + 32, binding["parts"])))
        chunks.append(tmux(["display-message", "-p", "-t", pane, fmt], socket))
    encoded = "".join(chunks)
    if len(encoded) != binding.get("bytes") or len(encoded) > 2097152 or hashlib.sha256(encoded.encode("ascii")).hexdigest() != binding["sha256"]:
        raise ValueError("TRANSFER_TASK_IDENTITY_INCOMPLETE")
    job = json.loads(base64.urlsafe_b64decode(encoded).decode("utf-8"))
    if any(job.get(key) != value for key, value in header.items() if key != "_se_payload"):
        raise ValueError("TRANSFER_TASK_IDENTITY_MISMATCH")
    return job

def overlap(left, right):
    return left == right or left == "/" or right == "/" or left.startswith(right + "/") or right.startswith(left + "/")

def check_live_transfer(data):
    if (not isinstance(data, dict) or data.get("schemaVersion") != 1
            or not isinstance(data.get("operationId"), str) or not data["operationId"]
            or not isinstance(data.get("instanceId"), str) or not data["instanceId"]
            or not isinstance(data.get("root"), str) or not os.path.isabs(data["root"])
            or os.path.normpath(data["root"]) != data["root"]
            or not isinstance(data.get("paths"), list) or not data["paths"]
            or any(not isinstance(item, str) or not os.path.isabs(item) or os.path.normpath(item) != item
                   or os.path.commonpath([data["root"], item]) != data["root"] for item in data["paths"])):
        raise ValueError("TRANSFER_ADMISSION_RECORD_INVALID")
    owner = (data["operationId"], data["instanceId"])
    if owner == (operation_id, instance_id) or any(owner == (item["operationId"], item["instanceId"]) for item in takeover_owners):
        return
    for previous in data["paths"]:
        if any(overlap(previous, current) for current in resolved):
            raise ValueError("TRANSFER_PATH_BUSY: " + previous)

def check_tasks(socket=None):
    rows = tmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_dead}\t#{@se_phase}\t#{@se_job}\t#{@se_endpoint}\t#{@simple_experiment_command}\t#{pane_current_path}\t#{@se_root}"], socket)
    if rows is None:
        return "unavailable"
    def physical_root(value):
        if not isinstance(value, str) or not os.path.isabs(value): return None
        try:
            resolved_root = os.path.realpath(value)
            return resolved_root if stat.S_ISDIR(os.stat(value).st_mode) else None
        except OSError:
            return None
    def valid_root(value):
        return (isinstance(value, str) and os.path.normpath(value) == value
                and physical_root(value) == value)
    def relevant(value):
        return any(overlap(value, target) for target in [*resolved, *bound_project_roots])
    parsed = []
    old_scheduler_roots = []
    cooperating_scheduler_roots = []
    for line in rows.splitlines():
        fields = line.split("\t", 7)
        if len(fields) != 8: raise ValueError("TRANSFER_TASK_QUERY_INCOMPLETE")
        parsed.append(fields)
        pane, dead, phase, encoded, endpoint_text, legacy_command, current_path, declared_root = fields
        if dead not in ("0", "1"): raise ValueError("TRANSFER_TASK_QUERY_INCOMPLETE")
        if endpoint_text and dead == "0":
            try:
                endpoint = json.loads(endpoint_text)
                scheduler_root = endpoint.get("root") if isinstance(endpoint, dict) else None
            except (ValueError, TypeError):
                endpoint, scheduler_root = {}, None
            if declared_root and not valid_root(declared_root):
                raise ValueError("TRANSFER_SCHEDULER_SCOPE_UNKNOWN: invalid root attribute")
            if valid_root(scheduler_root) and declared_root and scheduler_root != declared_root:
                if relevant(scheduler_root) or relevant(declared_root):
                    raise ValueError("TRANSFER_SCHEDULER_IDENTITY_CONFLICT")
                continue
            if not valid_root(scheduler_root):
                physical = physical_root(scheduler_root)
                if declared_root and physical and physical != declared_root and (relevant(physical) or relevant(declared_root)):
                    raise ValueError("TRANSFER_SCHEDULER_IDENTITY_CONFLICT")
                if isinstance(scheduler_root, str) and os.path.isabs(scheduler_root) and not physical:
                    raise ValueError("TRANSFER_SCHEDULER_SCOPE_UNKNOWN: endpoint root cannot be resolved")
                if declared_root and not relevant(declared_root): continue
                raise ValueError("TRANSFER_SCHEDULER_SCOPE_UNKNOWN: endpoint root unavailable" + ("" if declared_root else "; @se_root unavailable"))
            if not relevant(scheduler_root): continue
            if endpoint.get("transferAdmission") != 1:
                old_scheduler_roots.append(scheduler_root)
            else:
                cooperating_scheduler_roots.append(scheduler_root)
    for pane, dead, phase, encoded, endpoint_text, legacy_command, current_path, declared_root in parsed:
        if dead == "1": continue
        if declared_root and not valid_root(declared_root):
            raise ValueError("TRANSFER_TASK_SCOPE_UNKNOWN: invalid root attribute")
        if not encoded and declared_root and not relevant(declared_root): continue
        if dead == "0" and not encoded and (phase not in ("", "rejected")
                or declared_root and phase != "rejected" and not endpoint_text):
            raise ValueError("TRANSFER_TASK_SCOPE_UNKNOWN: @se_job missing" + ("" if declared_root else "; @se_root unavailable"))
        if not encoded and legacy_command and dead == "0":
            raise ValueError("TRANSFER_TASK_SCOPE_UNKNOWN: legacy task identity missing" + ("" if declared_root else "; @se_root unavailable"))
        if not encoded or dead == "1" or phase == "rejected": continue
        if dead != "0" or not re.fullmatch(r"%\d+", pane): raise ValueError("TRANSFER_TASK_QUERY_INCOMPLETE")
        try:
            header = json.loads(base64.urlsafe_b64decode(encoded).decode("utf-8"))
            task_root = header.get("root") if isinstance(header, dict) else None
        except (ValueError, UnicodeError):
            if declared_root and not relevant(declared_root): continue
            raise ValueError("TRANSFER_TASK_ROOT_UNKNOWN")
        if not valid_root(task_root):
            physical = physical_root(task_root)
            if declared_root and physical and physical != declared_root and (relevant(physical) or relevant(declared_root)):
                raise ValueError("TRANSFER_TASK_IDENTITY_MISMATCH")
            if isinstance(task_root, str) and os.path.isabs(task_root) and not physical:
                raise ValueError("TRANSFER_TASK_ROOT_UNKNOWN: task root cannot be resolved")
            if declared_root and not relevant(declared_root): continue
            raise ValueError("TRANSFER_TASK_ROOT_UNKNOWN")
        if declared_root and declared_root != task_root:
            if relevant(declared_root) or relevant(task_root): raise ValueError("TRANSFER_TASK_IDENTITY_MISMATCH")
            continue
        if not relevant(task_root): continue
        if (phase in ("binding", "queued") and any(overlap(task_root, current_root) for current_root in cooperating_scheduler_roots)
                and not any(overlap(task_root, old_root) for old_root in old_scheduler_roots)):
            continue
        job = read_job(pane, encoded, socket)
        if job.get("pane") != pane or job.get("root") != task_root or job.get("lifecycleProtocol") != 2:
            raise ValueError("TRANSFER_TASK_IDENTITY_MISMATCH")
        code = job.get("codePaths")
        outputs = job.get("outputs")
        if not isinstance(code, list) or not isinstance(outputs, list) or not job.get("outputDir"):
            raise ValueError("TRANSFER_TASK_SCOPE_UNKNOWN: " + task_root)
        for relative in [job["outputDir"], *outputs, job.get("collectionResultCsv"), *code]:
            if not relative: continue
            if not isinstance(relative, str) or relative.startswith("/") or any(part in ("", ".", "..") for part in relative.split("/")):
                raise ValueError("TRANSFER_TASK_SCOPE_UNKNOWN: " + task_root)
            target = os.path.normpath(os.path.join(task_root, relative))
            if os.path.commonpath([task_root, target]) != task_root: raise ValueError("TRANSFER_TASK_SCOPE_UNKNOWN: " + task_root)
            if any(overlap(target, item) for item in resolved):
                raise ValueError("TRANSFER_TASK_PATH_BUSY: " + target)
    return "checked"

def admission_base(root):
    if "SIMPLE_EXPERIMENT_ISOLATED_PROJECT" not in os.environ:
        return os.path.join(os.path.expanduser("~"), ".simple-cluster", "worker-state")
    # A private HOME must not put the transfer in a different lock domain from the Scheduler.
    import pwd
    if root != os.environ["SIMPLE_EXPERIMENT_ISOLATED_PROJECT"] or root == "/":
        raise ValueError("TRANSFER_ISOLATED_PROJECT_INVALID")
    uid = os.getuid()
    base = os.path.join(pwd.getpwuid(uid).pw_dir, ".simple-cluster", "worker-state")
    lock = os.path.join(base, "gpu-admission.lock")
    info = os.lstat(lock)
    if (not os.path.isabs(base) or os.path.realpath(lock) != lock or not stat.S_ISREG(info.st_mode)
            or info.st_uid != uid or info.st_nlink != 1):
        raise ValueError("TRANSFER_ISOLATED_ADMISSION_INVALID")
    return base

base = admission_base(root)
if not check_task_conflicts:
    if os.path.realpath(base) != base or any(overlap(base, item) for item in resolved):
        raise ValueError("CONTROL_SCOPE_OVERLAP")
lock_flags = os.O_RDWR | os.O_NOFOLLOW
if "SIMPLE_EXPERIMENT_ISOLATED_PROJECT" not in os.environ:
    os.makedirs(base, mode=0o700, exist_ok=True)
    lock_flags |= os.O_CREAT
admission = os.open(os.path.join(base, "gpu-admission.lock"), lock_flags, 0o600)
slot = None
try:
    fcntl.flock(admission, fcntl.LOCK_EX)
    os.lseek(admission, 0, os.SEEK_SET)
    chunks = []
    while True:
        chunk = os.read(admission, 65536)
        if not chunk: break
        chunks.append(chunk)
    registry = b"".join(chunks) if check_task_conflicts else b""
    if registry and not registry.endswith(b"\n"): raise ValueError("TRANSFER_SOCKET_REGISTRY_INCOMPLETE")
    sockets = []
    for line in registry.splitlines():
        value = json.loads(line.decode("utf-8"))
        endpoint = value.get("socket") if isinstance(value, dict) and value.get("version") == 1 else None
        if not isinstance(endpoint, str) or not os.path.isabs(endpoint) or os.path.normpath(endpoint) != endpoint or "\n" in endpoint:
            raise ValueError("TRANSFER_SOCKET_REGISTRY_INVALID")
        if endpoint not in sockets: sockets.append(endpoint)
    try:
        observation = check_tasks(task_socket) if check_task_conflicts else "not_checked"
        if require_task_observation and observation != "checked":
            raise ValueError("TRANSFER_TASK_SOCKET_UNKNOWN")
        for socket in sockets:
            if socket != task_socket:
                check_tasks(socket)
    except ValueError as error:
        # No writer has been started or given a slot at this point.
        print("SIMPLE_TASK_ADMISSION_REFUSED " + json.dumps({"operationId": operation_id,
              "instanceId": instance_id, "code": str(error).split(":")[0]}), file=sys.stderr, flush=True)
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(65)
    directory = os.path.join(base, "transfer-admission")
    os.makedirs(directory, mode=0o700, exist_ok=True)
    directory_stat = os.lstat(directory)
    if not stat.S_ISDIR(directory_stat.st_mode) or os.path.realpath(directory) != os.path.join(os.path.realpath(base), "transfer-admission"):
        raise ValueError("TRANSFER_ADMISSION_DIRECTORY_INVALID")
    for name in sorted(os.listdir(directory)):
        if not re.fullmatch(r"[a-f0-9]{32}\.json", name): continue
        candidate_path = os.path.join(directory, name)
        before = os.lstat(candidate_path)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1: raise ValueError("TRANSFER_ADMISSION_RECORD_INVALID")
        candidate = os.open(candidate_path, os.O_RDWR | os.O_NOFOLLOW)
        try:
            metadata = os.fstat(candidate)
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or (metadata.st_dev, metadata.st_ino) != (before.st_dev, before.st_ino):
                raise ValueError("TRANSFER_ADMISSION_RECORD_INVALID")
            fcntl.flock(candidate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if slot is None:
                slot = candidate
                slot_path = candidate_path
            else:
                os.close(candidate)
        except BlockingIOError:
            try:
                remaining, chunks = metadata.st_size, []
                while remaining:
                    chunk = os.read(candidate, remaining)
                    if not chunk: raise ValueError("TRANSFER_ADMISSION_RECORD_INCOMPLETE")
                    chunks.append(chunk)
                    remaining -= len(chunk)
                check_live_transfer(json.loads(b"".join(chunks).decode("utf-8")))
            finally:
                os.close(candidate)
        except BaseException:
            os.close(candidate)
            raise
    if slot is None:
        slot_path = os.path.join(directory, uuid.uuid4().hex + ".json")
        slot = os.open(slot_path, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
    data = json.dumps({"schemaVersion": 1, "operationId": operation_id, "instanceId": instance_id,
                       "root": root, "paths": resolved}, ensure_ascii=False).encode("utf-8")
    os.ftruncate(slot, 0)
    offset = 0
    while offset < len(data):
        count = os.write(slot, data[offset:])
        if count <= 0: raise ValueError("TRANSFER_ADMISSION_WRITE_FAILED")
        offset += count
    os.fsync(slot)
    print("SIMPLE_TASK_OBSERVATION " + json.dumps({"operationId": operation_id, "instanceId": instance_id,
          "status": observation}, ensure_ascii=True), file=sys.stderr, flush=True)
finally:
    os.close(admission)
finished = False
try:
    os.set_inheritable(slot, True)
    result = subprocess.run(["bash", "-o", "pipefail", "-c", command], stdin=0, pass_fds=(slot,))
    finished = True
    sys.exit(result.returncode if result.returncode >= 0 else 128 - result.returncode)
finally:
    if slot is not None:
        try:
            if finished:
                cleanup = os.open(os.path.join(base, "gpu-admission.lock"), lock_flags, 0o600)
                try:
                    fcntl.flock(cleanup, fcntl.LOCK_EX)
                    identity = os.fstat(slot)
                    os.close(slot)
                    slot = None
                    candidate = os.open(slot_path, os.O_RDWR | os.O_NOFOLLOW)
                    try:
                        current = os.fstat(candidate)
                        if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1 or (current.st_dev, current.st_ino) != (identity.st_dev, identity.st_ino):
                            raise ValueError("TRANSFER_ADMISSION_RECORD_INVALID")
                        try:
                            fcntl.flock(candidate, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            raise RuntimeError("TRANSFER_ADMISSION_WRITER_STILL_ACTIVE: writer exit " + str(result.returncode))
                        else:
                            os.ftruncate(candidate, 0)
                            os.fsync(candidate)
                    finally:
                        os.close(candidate)
                finally:
                    os.close(cleanup)
        finally:
            if slot is not None: os.close(slot)
`;

// A direct chunk copy also carries the source reader on the Windows SSH command line.
const packedAdmission = require("node:zlib").deflateSync(Buffer.from(script, "utf8")).toString("base64");
const admissionLoader = "import base64,sys,zlib; exec(compile(zlib.decompress(base64.b64decode(sys.argv[1])), 'simple_sftp_transfer_admission', 'exec'))";

function guardedRemoteWrite(root, paths, operationId, instanceId, command, shellQuote, requireTaskObservation = false, boundProjectRoots = [], takeoverOwners = [], checkTaskConflicts = true, taskSocket = undefined) {
  const payload = Buffer.from(JSON.stringify([root, paths, operationId, instanceId, command, requireTaskObservation, boundProjectRoots, takeoverOwners, checkTaskConflicts, taskSocket || null]), "utf8");
  return { command: `python3 -c ${shellQuote(admissionLoader)} ${shellQuote(packedAdmission)}`, header: Buffer.concat([Buffer.from(payload.length.toString(16).padStart(16, "0"), "ascii"), payload]) };
}

module.exports = { guardedRemoteWrite, script };
