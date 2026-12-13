"""Agent lifecycle in the user's assigned tmux window. Never signals PIDs."""
import contextlib
import hashlib
import json
import os
import pathlib
import re
import shlex
import signal
import socket
import subprocess
import sys
import time
import urllib.request
import uuid

AGENT_ACTIVITY_MAX_BYTES = 16 * 1024 * 1024
AGENT_ISOLATED_TMUX_PROTOCOL = 1
AGENT_ISOLATED_CLOSED_WINDOW_PROTOCOL = 1
AGENT_TERMINAL_TASK_STATES = frozenset(("completed", "failed", "cancelled", "canceled", "stopped", "unavailable"))


class AgentLifecycleError(RuntimeError):
    def __init__(self, code, detail=""):
        self.code = code
        super().__init__(code + (": " + str(detail) if detail else ""))


def lifecycle_json(path, max_bytes=65536):
    if not os.path.exists(path):
        return {}
    if os.path.islink(path) or not os.path.isfile(path) or os.stat(path).st_size > max_bytes:
        raise AgentLifecycleError("AGENT_OWNER_INVALID", path)
    with open(path, "rb") as stream:
        raw = stream.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise AgentLifecycleError("AGENT_OWNER_INVALID", path)
    value = json.loads(raw.decode("utf-8"))
    if not isinstance(value, dict):
        raise AgentLifecycleError("AGENT_OWNER_INVALID", path)
    return value


def lifecycle_save(path, value):
    # Owner files are plugin metadata. O_NOFOLLOW prevents replacement through links.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False)
        stream.flush()
        os.fsync(stream.fileno())


def lifecycle_canonical(raw, exists=True):
    p = pathlib.Path(str(raw))
    if not p.is_absolute() or ".." in p.parts or any(ch in str(p) for ch in "*?\n\r\0"):
        raise AgentLifecycleError("AGENT_PATH_INVALID", raw)
    for item in (p, *p.parents):
        if item.is_symlink():
            raise AgentLifecycleError("AGENT_PATH_LINK", raw)
    resolved = str(p.resolve(strict=exists))
    if resolved in ("/", os.path.expanduser("~")):
        raise AgentLifecycleError("AGENT_PATH_INVALID", raw)
    return resolved


def lifecycle_machine():
    def read(p):
        try:
            return pathlib.Path(p).read_text(encoding="utf-8").strip()
        except OSError:
            return ""
    values = [read("/etc/machine-id"), socket.gethostname(), os.readlink("/proc/self/ns/mnt"),
              os.readlink("/proc/self/ns/pid"), sorted(str(p) for p in pathlib.Path("/dev").glob("nvidia[0-9]*")),
              os.environ.get("CUDA_VISIBLE_DEVICES"), os.environ.get("NVIDIA_VISIBLE_DEVICES")]
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def lifecycle_contract(params):
    root = lifecycle_canonical(params["projectDir"], exists=False)
    install = lifecycle_canonical(params["installDir"], exists=False)
    namespace = os.path.basename(root) + "." + hashlib.sha256(root.encode()).hexdigest()[:16]
    state = lifecycle_canonical(params.get("stateDir") or os.path.join(install, "state", "projects", namespace), exists=False)
    mode = params.get("mode")
    worker = str(params.get("workerId") or "")
    if mode != "worker_telemetry" or not worker:
        raise AgentLifecycleError("AGENT_IDENTITY_REQUIRED")
    host = str(params.get("host") or "").strip()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    if not re.fullmatch(r"[A-Za-z0-9._:%-]{1,253}", host):
        raise AgentLifecycleError("AGENT_BIND_INVALID", host)
    if ":" in host:
        import ipaddress
        try:
            ipaddress.ip_address(host)
        except ValueError:
            raise AgentLifecycleError("AGENT_BIND_INVALID", host)
    port = int(params["port"])
    if not 1 <= port <= 65535:
        raise AgentLifecycleError("AGENT_BIND_INVALID")
    contract = {"schemaVersion": 1, "workerId": worker, "mode": mode, "projectDir": root,
            "installDir": install, "stateDir": state, "condaEnv": str(params.get("condaEnv") or ""),
            "machine": lifecycle_machine(), "uid": os.getuid(), "host": host, "port": port,
            "tokenConfigured": bool(params.get("agentToken"))}
    if "isolatedTmuxSocket" in params:
        contract["isolatedTmuxSocket"] = lifecycle_isolated_scope(params, contract)
    return contract


def lifecycle_isolated_scope(params, contract):
    import ipaddress
    root = contract["projectDir"]
    sock = params["isolatedTmuxSocket"]
    if (params.get("action") not in ("inspect", "migrate") or not params.get("tmuxSession") or not params.get("tmuxWindow")
            or not isinstance(sock, str) or not sock or params["projectDir"] != root):
        raise AgentLifecycleError("AGENT_ISOLATION_INVALID")
    lifecycle_tmux_config(params)
    try:
        if not ipaddress.ip_address(contract["host"]).is_loopback:
            raise ValueError()
    except ValueError:
        raise AgentLifecycleError("AGENT_BIND_INVALID")
    # A bind mount can lead outside the project without changing st_dev.
    with open("/proc/self/mountinfo", encoding="utf-8") as mounts:
        mounted = {re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), line.split()[4]) for line in mounts}
    for mount in mounted:
        if mount.startswith((contract["installDir"] + "/", contract["stateDir"] + "/")):
            raise AgentLifecycleError("AGENT_PATH_INVALID", mount)
    paths = [params["installDir"], params.get("stateDir") or contract["stateDir"], sock]
    if params.get("workerStateDir"):
        paths.append(params["workerStateDir"])
    for path in paths:
        if (not isinstance(path, str) or not path.startswith(root + "/") or lifecycle_canonical(path, exists=False) != path
                or any(path == mount or path.startswith(mount + "/") for mount in mounted if mount.startswith(root + "/"))):
            raise AgentLifecycleError("AGENT_PATH_INVALID", path)
    for directory in (root, contract["installDir"], contract["stateDir"], os.path.dirname(sock)):
        if not os.path.isdir(directory) or os.stat(directory).st_uid != contract["uid"]:
            raise AgentLifecycleError("AGENT_ISOLATION_INVALID", directory)
    if os.stat(os.path.dirname(sock)).st_mode & 0o077 or os.path.basename(sock) == "default":
        raise AgentLifecycleError("AGENT_TMUX_SOCKET_INVALID", sock)
    return sock


def lifecycle_check_owner(contract, stopping=False):
    owner = lifecycle_json(os.path.join(contract["stateDir"], "agent.owner.json"))
    if owner:
        if owner.get("isolatedTmuxSocket") != contract.get("isolatedTmuxSocket"):
            raise AgentLifecycleError("AGENT_STATE_OWNER_CONFLICT", "isolatedTmuxSocket")
        mutable = ("condaEnv", "host", "port", "tokenConfigured")
        fields = [key for key in contract if key not in mutable and owner.get(key) != contract[key]]
        if fields:
            raise AgentLifecycleError("AGENT_STATE_OWNER_CONFLICT", ",".join(fields))
    elif os.path.isdir(contract["stateDir"]) and set(os.listdir(contract["stateDir"])) - {"agent.owner.lock"}:
        # Legacy state has no machine proof. Explicit migration is required; never adopt it.
        raise AgentLifecycleError("AGENT_LEGACY_STATE_UNVERIFIED", contract["stateDir"])
    return owner


def lifecycle_require_bind_auth(contract, params):
    import ipaddress
    host = contract["host"]
    try:
        loopback = ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = host.lower() == "localhost"
    if not loopback and not params.get("agentToken"):
        raise AgentLifecycleError("AGENT_TOKEN_REQUIRED", "非本机监听需要配置 Agent token")


def lifecycle_process(pid):
    try:
        base = pathlib.Path("/proc") / str(int(pid))
        stat = (base / "stat").read_text(encoding="utf-8").split(") ", 1)[1].split()
        if stat[0] == "Z":
            return {}
        return {"pid": int(pid), "start": stat[19], "exe": os.path.realpath(base / "exe"),
                "argv": (base / "cmdline").read_bytes().decode("utf-8").split("\0")[:-1],
                "uid": base.stat().st_uid}
    except (OSError, ValueError, IndexError):
        return {}


def lifecycle_active_tasks(state):
    """Diagnostic observations only; task activity never gates Agent lifecycle."""
    active = []
    for name, key in (("worker_task_snapshot.json", "tasks"), ("distributed_plan_queue.json", "jobs")):
        try:
            rows = lifecycle_json(os.path.join(state, name), AGENT_ACTIVITY_MAX_BYTES).get(key, [])
            if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
                raise ValueError("invalid activity rows")
        except (OSError, ValueError, AgentLifecycleError):
            active.append("unverified-activity:" + name)
            continue
        for row in rows:
            if str(row.get("status") or "").strip().lower() not in AGENT_TERMINAL_TASK_STATES:
                active.append(str(row.get("commandId") or row.get("globalJobId") or "unknown"))
    return list(dict.fromkeys(active))


def lifecycle_tmux_config(params):
    prefix = re.sub(r"[^a-z0-9._-]+", "-", str(params.get("sessionPrefix") or "simple").strip().lower()).strip("-")[:32]
    if not prefix or not prefix[0].isalnum():
        prefix = "simple"
    worker = re.sub(r"[^a-z0-9._-]+", "-", str(params.get("workerId") or "worker").strip().lower()).strip("-") or "worker"
    default = prefix + "-worker-" + worker + "-agent"
    session = str(params.get("tmuxSession") or default)
    window = str(params.get("tmuxWindow") or "agent")
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,127}-agent", session) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}", window):
        raise AgentLifecycleError("AGENT_TMUX_TARGET_INVALID")
    return {"session": session, "window": window}


def lifecycle_tmux_run(args, allow_absent=False, isolated_socket=None):
    env = dict(os.environ)
    env.pop("TMUX", None)
    if isolated_socket is not None:
        if not isolated_socket or args[0] not in ("list-panes", "kill-window"):
            raise AgentLifecycleError("AGENT_ISOLATION_INVALID")
        args = ["-S", isolated_socket, *args]
    else:
        # Even a read-only tmux client can create a missing default socket directory.
        socket_root = os.path.join(env.get("TMUX_TMPDIR") or "/tmp", "tmux-" + str(os.getuid()))
        if allow_absent and not os.path.exists(os.path.join(socket_root, "default")):
            return ""
    try:
        result = subprocess.run(["tmux", *args], capture_output=True, text=True, encoding="utf-8", env=env, timeout=3)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise AgentLifecycleError("AGENT_TMUX_UNAVAILABLE", type(error).__name__)
    if result.returncode:
        if allow_absent and any(text in result.stderr.lower() for text in ("no server running", "no sessions", "can't find session", "no such file or directory")):
            return ""
        raise AgentLifecycleError("AGENT_TMUX_COMMAND_FAILED", result.stderr.strip()[:500])
    if len(result.stdout) > 65536:
        raise AgentLifecycleError("AGENT_TMUX_OUTPUT_LIMIT")
    return result.stdout.strip()


def lifecycle_isolated_window(params, contract):
    import stat
    sock = lifecycle_isolated_scope(params, contract)
    identity = os.lstat(sock)
    if not stat.S_ISSOCK(identity.st_mode) or identity.st_uid != contract["uid"] or identity.st_nlink != 1:
        raise AgentLifecycleError("AGENT_TMUX_SOCKET_INVALID", sock)
    target = lifecycle_tmux_config(params)
    fields = ("server", "session", "windowId", "windowName", "paneId", "cwd", "socket")
    fmt = "#{pid}\t#{session_name}\t#{window_id}\t#{window_name}\t#{pane_id}\t#{pane_current_path}\t#{socket_path}"
    raw = lifecycle_tmux_run(["list-panes", "-a", "-F", fmt], isolated_socket=sock)
    if len(raw.splitlines()) != 1 or len(raw.split("\t")) != len(fields):
        raise AgentLifecycleError("AGENT_TMUX_WINDOW_AMBIGUOUS", target["session"])
    window = dict(zip(fields, raw.split("\t")))
    if (window["socket"] != sock or window["session"] != target["session"] or window["windowName"] != target["window"]
            or not re.fullmatch(r"[0-9]+", window["server"]) or not re.fullmatch(r"@[0-9]+", window["windowId"])
            or not re.fullmatch(r"%[0-9]+", window["paneId"]) or window["cwd"] != contract["projectDir"]
            or not os.path.samestat(identity, os.lstat(sock))):
        raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
    window["socketIdentity"] = [identity.st_dev, identity.st_ino]
    return window


def lifecycle_tmux_window(params, legacy=False):
    target = lifecycle_tmux_config(params)
    raw = lifecycle_tmux_run(["list-windows", "-t", "=" + target["session"], "-F", "#{pid}\t#{session_name}\t#{window_id}\t#{window_name}"], allow_absent=True)
    if not raw:
        return {}
    rows = []
    for line in raw.splitlines():
        parts = line.split("\t")
        if len(parts) != 4 or parts[1] != target["session"] or not re.fullmatch(r"@[0-9]+", parts[2]):
            raise AgentLifecycleError("AGENT_TMUX_TARGET_INVALID")
        rows.append(dict(zip(("server", "session", "windowId", "windowName"), parts)))
    matches = [row for row in rows if row["windowName"] == target["window"]]
    if len(matches) == 1:
        return matches[0]
    if legacy and not matches and len(rows) == 1:
        # Historical dedicated Agent sessions used the shell's default name.
        return rows[0]
    if matches:
        raise AgentLifecycleError("AGENT_TMUX_WINDOW_AMBIGUOUS", target["session"])
    return {}


def lifecycle_window_evidence(params, contract):
    try:
        owner = lifecycle_check_owner(contract, stopping=True)
    except AgentLifecycleError as error:
        if error.code != "AGENT_LEGACY_STATE_UNVERIFIED":
            raise
        owner = {}
    record = lifecycle_json(os.path.join(contract["stateDir"], "agent.process.json"))
    binding = record.get("tmuxWindow")
    window = lifecycle_tmux_exact(binding) if binding else lifecycle_tmux_window(params)
    bound = bool(owner and record.get("tmuxVerified") is True and binding and window and all(binding.get(key) == window.get(key) for key in ("server", "session", "windowId")))
    return {"window": window, "bound": bound,
            "reason": "" if bound else "旧状态没有经核实的窗口绑定"}


def lifecycle_tmux_exact(expected):
    if not isinstance(expected, dict) or not re.fullmatch(r"@[0-9]+", str(expected.get("windowId") or "")):
        raise AgentLifecycleError("AGENT_TMUX_TARGET_INVALID")
    raw = lifecycle_tmux_run(["list-windows", "-t", "=" + str(expected["session"]), "-F", "#{pid}\t#{session_name}\t#{window_id}\t#{window_name}"], allow_absent=True)
    for line in raw.splitlines():
        parts = line.split("\t")
        if len(parts) != 4:
            raise AgentLifecycleError("AGENT_TMUX_TARGET_INVALID")
        row = dict(zip(("server", "session", "windowId", "windowName"), parts))
        if row["windowId"] == expected["windowId"]:
            if row["server"] != expected.get("server") or row["session"] != expected.get("session"):
                raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
            return row
    return {}


def lifecycle_isolated_stopped(contract, expected=None, require_socket=False):
    """A stopped tmux 3.0a server can leave its Unix socket in place."""
    import errno, stat
    sock = contract["isolatedTmuxSocket"]
    try:
        info = os.lstat(sock)
    except FileNotFoundError:
        if require_socket:
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
    else:
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != contract["uid"] or info.st_nlink != 1:
            raise AgentLifecycleError("AGENT_TMUX_SOCKET_INVALID", sock)
        if expected and [info.st_dev, info.st_ino] != expected["socketIdentity"]:
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(1)
            if client.connect_ex(sock) != errno.ECONNREFUSED:
                return False
        try:
            if not os.path.samestat(info, os.lstat(sock)):
                raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
        except FileNotFoundError:
            if require_socket:
                raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
    family = socket.AF_INET6 if ":" in contract["host"] else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as client:
        client.settimeout(1)
        return client.connect_ex((contract["host"], contract["port"])) == errno.ECONNREFUSED


def lifecycle_close_tmux(params, expected):
    if not expected:
        return {}
    if "isolatedTmuxSocket" in params:
        contract = lifecycle_contract(params)
        if lifecycle_isolated_window(params, contract) != expected:
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
        sock = contract["isolatedTmuxSocket"]
        lifecycle_tmux_run(["kill-window", "-t", expected["windowId"]], isolated_socket=sock)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if lifecycle_isolated_stopped(contract, expected):
                return expected
            time.sleep(.1)
        raise AgentLifecycleError("AGENT_TMUX_STOP_UNCONFIRMED")
    current = lifecycle_tmux_exact(expected)
    if not current:
        raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
    # Close only the frozen window id, never the session/server or any PID.
    lifecycle_tmux_run(["kill-window", "-t", current["windowId"]])
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        ids = lifecycle_tmux_run(["list-windows", "-t", "=" + current["session"], "-F", "#{window_id}"], allow_absent=True).splitlines()
        if current["windowId"] not in ids:
            return current
        time.sleep(.1)
    raise AgentLifecycleError("AGENT_TMUX_STOP_UNCONFIRMED", "assigned window still exists")


def lifecycle_legacy_proof(contract, params, after_close=None):
    """Observe legacy ownership without adopting it, signalling or writing."""
    state = contract["stateDir"]
    session = lifecycle_json(os.path.join(state, "agent.session.json"))
    if session.get("agentInstallDir") != contract["installDir"] or session.get("agentStateDir") != state:
        raise AgentLifecycleError("AGENT_LEGACY_IDENTITY_UNVERIFIED")
    availability = lifecycle_json(os.path.join(state, "worker_availability.json"))
    workers = availability.get("workers", [])
    if isinstance(workers, dict):
        if any(not isinstance(row, dict) or row.get("workerId") != key for key, row in workers.items()):
            raise AgentLifecycleError("AGENT_LEGACY_WORKER_CONFLICT")
        workers = list(workers.values())
    if not isinstance(workers, list) or any(not isinstance(row, dict) for row in workers):
        raise AgentLifecycleError("AGENT_LEGACY_WORKER_CONFLICT")
    if contract["mode"] == "worker_telemetry" and (len(workers) != 1 or workers[0].get("workerId") != contract["workerId"]):
        raise AgentLifecycleError("AGENT_LEGACY_WORKER_CONFLICT")
    if workers and int(workers[0].get("totalGpus") or 0) > 0:
        # A CPU fallback container must never claim the former GPU container's state.
        try:
            gpus = subprocess.run(["nvidia-smi", "--query-gpu=index,uuid", "--format=csv,noheader"], capture_output=True, text=True, timeout=3)
            gpu_rows = [line.strip().split(",") for line in gpus.stdout.splitlines() if line.strip()]
            indices = sorted(int(row[0].strip()) for row in gpu_rows)
            uuids = sorted(row[1].strip() for row in gpu_rows)
        except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
            raise AgentLifecycleError("AGENT_LEGACY_GPU_CONTAINER_CONFLICT")
        old_indices = sorted(int(row["index"]) for row in workers[0].get("gpus", []) if "index" in row)
        old_uuids = sorted(str(row.get("uuid") or "") for row in workers[0].get("gpus", []))
        if gpus.returncode or len(indices) != int(workers[0]["totalGpus"]) or old_indices != indices or old_uuids != uuids:
            raise AgentLifecycleError("AGENT_LEGACY_GPU_CONTAINER_CONFLICT")
    active = lifecycle_active_tasks(state)
    # Queue contents/cursors remain untouched. Unprocessed or unreadable activity
    # is diagnostic; ownership is proved independently of research task state.
    for queue in pathlib.Path(state).glob("worker_commands_*.jsonl"):
        if queue.is_symlink() or not queue.is_file():
            raise AgentLifecycleError("AGENT_LEGACY_QUEUE_UNVERIFIED")
        if queue.stat().st_size > 4 * 1024 * 1024:
            active.append("unverified-activity:" + queue.name)
            continue
        try:
            raw = queue.read_bytes()
            cursor = lifecycle_json(str(queue)[:-6] + ".cursor.json")
            count = int(cursor.get("queueSeq") or 0)
            stat = queue.stat()
            prefix = int(cursor.get("prefixLength") or 0)
            if count < 0 or count > len(raw.splitlines()) or count and (
                    int(cursor.get("device", -1)) != stat.st_dev or int(cursor.get("inode", -1)) != stat.st_ino
                    or len(raw) < int(cursor.get("size", -1)) or prefix < 0 or prefix > len(raw)
                    or hashlib.sha256(raw[:prefix]).hexdigest() != cursor.get("prefixSha256")):
                raise ValueError("unverified cursor")
            for line in raw.splitlines()[count:]:
                row = json.loads(line)
                active.append(str(row.get("commandId") or "unprocessed-command"))
        except (OSError, ValueError, AttributeError, AgentLifecycleError):
            active.append("unverified-activity:" + queue.name)
    if "isolatedTmuxSocket" in contract:
        previous = params.get("isolatedClosedWindow")
        if previous is not None or after_close is not None:
            window = previous if previous is not None else after_close
            if not lifecycle_isolated_stopped(contract, window, require_socket=previous is not None):
                raise AgentLifecycleError("AGENT_TMUX_STOP_UNCONFIRMED")
            health = {}
        else:
            window = lifecycle_isolated_window(params, contract)
            health = lifecycle_health(contract, params.get("agentToken") or "")
            if not health:
                raise AgentLifecycleError("AGENT_LEGACY_HEALTH_CONFLICT")
        if not session.get("agentVersion") or not session.get("startedAt"):
            raise AgentLifecycleError("AGENT_LEGACY_HEALTH_CONFLICT")
    else:
        health = lifecycle_health(contract, params.get("agentToken") or "")
        window = lifecycle_tmux_window(params, legacy=bool(health))
    if health:
        if not window:
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_MISSING", lifecycle_tmux_config(params)["session"])
        for key, wanted_value in {"projectRoot": contract["projectDir"], "agentInstallDir": contract["installDir"], "agentStateDir": state,
                                  "runtimeVersion": session.get("agentVersion"), "startedAt": session.get("startedAt"),
                                  "mode": "worker_telemetry" if contract["mode"] == "worker_telemetry" else "realtime"}.items():
            if health.get(key) != wanted_value:
                raise AgentLifecycleError("AGENT_LEGACY_HEALTH_CONFLICT", key)
    # Closing the assigned window neither traverses nor modifies task history.
    # Arbitrary history filenames/counts must not become Agent lifecycle gates.
    # Bind the configured tmux window and stable service/root/container identity.
    # Mutable telemetry bytes are retained, not rewritten. Changing task
    # activity and newly written telemetry names are not confirmation bindings.
    state_stat = os.stat(state)
    if state_stat.st_uid != contract["uid"]:
        raise AgentLifecycleError("AGENT_LEGACY_IDENTITY_UNVERIFIED")
    proof = {"contract": contract, "session": session, "tmuxWindow": window,
             "stateIdentity": [state_stat.st_dev, state_stat.st_ino, state_stat.st_uid], "runtimeFiles": lifecycle_files(contract, {})}
    if "isolatedTmuxSocket" in contract and not all(proof["runtimeFiles"].values()):
        raise AgentLifecycleError("AGENT_RUNTIME_PROOF_REQUIRED")
    digest = hashlib.sha256(json.dumps(proof, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    stable = dict(proof, tmuxWindow={})
    stable_digest = hashlib.sha256(json.dumps(stable, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"digest": digest, "activeTasks": list(dict.fromkeys(active)), "activeTasksBlockRestart": False, "runningVersion": health.get("runtimeVersion"),
            "tmuxWindow": window, "contract": contract, "stableDigest": stable_digest}


def lifecycle_reviewed_window(contract, params):
    previous = params.get("isolatedClosedWindow")
    if previous is not None:
        # Finish only the previously reviewed migration. This path never calls tmux.
        target = lifecycle_tmux_config(params)
        if ("isolatedTmuxSocket" not in contract or not isinstance(previous, dict)
                or previous.get("session") != target["session"] or previous.get("windowName") != target["window"]
                or previous.get("socket") != contract["isolatedTmuxSocket"] or previous.get("cwd") != contract["projectDir"]
                or not re.fullmatch(r"@[0-9]+", str(previous.get("windowId")))
                or not re.fullmatch(r"%[0-9]+", str(previous.get("paneId")))
                or not re.fullmatch(r"[0-9]+", str(previous.get("server"))) or not previous.get("socketIdentity")):
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
        lock_path = os.path.join(contract["installDir"], "agent-control.lock")
        if (not os.path.isfile(lock_path) or os.path.islink(lock_path) or os.stat(lock_path).st_nlink != 1
                or os.stat(lock_path).st_uid != contract["uid"]):
            raise AgentLifecycleError("AGENT_MIGRATION_PREVIEW_CHANGED")
    return previous


def lifecycle_migrate(params):
    import fcntl
    contract = lifecycle_contract(params)
    previous = lifecycle_reviewed_window(contract, params)
    proof = lifecycle_legacy_proof(contract, params)
    if not params.get("migrationDigest") or params["migrationDigest"] != proof["digest"]:
        raise AgentLifecycleError("AGENT_MIGRATION_CONFIRM_REQUIRED")
    if lifecycle_json(os.path.join(contract["stateDir"], "agent.owner.json")):
        raise AgentLifecycleError("AGENT_MIGRATION_ALREADY_CHANGED")
    lock_path = os.path.join(contract["installDir"], "agent-control.lock")
    if "isolatedTmuxSocket" in contract and os.path.lexists(lock_path):
        if not os.path.isfile(lock_path) or os.path.islink(lock_path) or os.stat(lock_path).st_nlink != 1:
            raise AgentLifecycleError("AGENT_ISOLATION_INVALID", lock_path)
    lock_fd = os.open(lock_path, os.O_RDWR | (0 if previous else os.O_CREAT) | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, "a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = lifecycle_legacy_proof(contract, params)
        if current["digest"] != proof["digest"]:
            raise AgentLifecycleError("AGENT_MIGRATION_PREVIEW_CHANGED")
        closed = previous if previous else lifecycle_close_tmux(params, current["tmuxWindow"])
        if lifecycle_contract(params) != contract or lifecycle_legacy_proof(contract, params, after_close=closed)["stableDigest"] != current["stableDigest"]:
            raise AgentLifecycleError("AGENT_MIGRATION_PREVIEW_CHANGED")
        owner = os.path.join(contract["stateDir"], "agent.owner.json")
        fd = os.open(owner, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(contract, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
    return {"ok": True, "status": "migrated", "closedTmuxWindow": closed, "contract": contract,
            **({"resumedAfterClose": True} if previous else {})}


def lifecycle_health(contract, token=""):
    host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(contract["host"], contract["host"])
    address = "[" + host + "]" if ":" in host else host
    url = "http://" + address + ":" + str(contract["port"]) + "/api/health"
    try:
        # Ignore login shell proxy variables for the configured Agent endpoint.
        request = urllib.request.Request(url, headers={"X-Simple-Agent-Token": token} if token else {})
        handlers = [urllib.request.ProxyHandler({})]
        if "isolatedTmuxSocket" in contract:
            class LocalOnly(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args):
                    raise AgentLifecycleError("AGENT_HEALTH_INVALID", "unexpected redirect")
            handlers.append(LocalOnly())
        response = urllib.request.build_opener(*handlers).open(request, timeout=1)
        data = response.read(65537)
        if len(data) > 65536:
            raise AgentLifecycleError("AGENT_HEALTH_INVALID")
        return json.loads(data)
    except (OSError, ValueError):
        return {}


def lifecycle_verify_running(contract, health, process):
    instance = health.get("agentIdentity") or {}
    differences = [key for key in contract if key != "condaEnv" and instance.get(key) != contract[key]]
    if health.get("agentLifecycleProtocol") != 1 or health.get("schemaVersion") != 1:
        differences.append("capabilities")
    if process.get("nonce") and instance.get("nonce") != process["nonce"]:
        differences.append("instance")
    if differences:
        raise AgentLifecycleError("AGENT_PROCESS_UNVERIFIED", ",".join(differences))
    return instance


def lifecycle_verify_launch_binding(record, nonce, launched):
    if record.get("nonce") != nonce or record.get("tmuxWindow") != launched:
        raise AgentLifecycleError("AGENT_TMUX_BINDING_UNVERIFIED")


def lifecycle_python(contract):
    # The auxiliary service uses its transport's stdlib Python. Never resolve,
    # activate, import-test or change a research environment during preparation.
    return sys.executable


def lifecycle_files(contract, params):
    hashes = params.get("files") or {}
    runtime = os.path.join(contract["installDir"], "simple_cluster", "runtime")
    result = {}
    for name in ("cluster_agent.py", "cluster_scheduler.py"):
        p = lifecycle_canonical(os.path.join(runtime, name), exists=False)
        if not os.path.isfile(p):
            result[name] = ""
            continue
        if os.stat(p).st_size > 8 * 1024 * 1024:
            raise AgentLifecycleError("AGENT_RUNTIME_INVALID", name)
        with open(p, "rb") as stream:
            digest_state = hashlib.sha256()
            for chunk in iter(lambda: stream.read(65536), b""):
                digest_state.update(chunk)
            digest = digest_state.hexdigest()
        result[name] = digest
        if hashes.get(name) and hashes[name] != digest:
            raise AgentLifecycleError("AGENT_RUNTIME_HASH_MISMATCH", name)
    return result


def lifecycle_service_guard(args, version):
    import fcntl
    # Held for the entire Agent process, before its first task/cache/state mutation.
    params = {"projectDir": args.project_dir, "installDir": os.environ.get("SIMPLE_EXPERIMENT_AGENT_INSTALL_DIR") or os.path.dirname(os.path.dirname(os.path.dirname(__file__))),
              "mode": args.mode, "workerId": args.worker_id, "host": args.host, "port": args.port,
              "condaEnv": os.environ.get("SIMPLE_EXPERIMENT_CONDA_ENV", ""), "agentToken": getattr(args, "token", "") or os.environ.get("SIMPLE_EXPERIMENT_AGENT_TOKEN", "")}
    alternate_state = getattr(args, "state_dir", "") or os.environ.get("SIMPLE_EXPERIMENT_AGENT_STATE_DIR", "")
    params["stateDir"] = alternate_state
    contract = lifecycle_contract(params)
    if alternate_state and lifecycle_canonical(alternate_state, exists=False) != contract["stateDir"]:
        raise AgentLifecycleError("AGENT_STATE_DIR_UNMANAGED")
    lifecycle_check_owner(contract)
    os.makedirs(contract["stateDir"], exist_ok=True)
    lock = os.open(os.path.join(contract["stateDir"], "agent.owner.lock"), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lifecycle_check_owner(contract)
        lifecycle_save(os.path.join(contract["stateDir"], "agent.owner.json"), contract)
    except BaseException:
        os.close(lock)
        raise
    identity = dict(contract, pid=os.getpid(), nonce=os.environ.get("SIMPLE_EXPERIMENT_AGENT_NONCE") or uuid.uuid4().hex,
                    version=version, python=os.path.realpath(sys.executable), runtimeFiles=lifecycle_files(contract, {}))
    record = {"pid": identity["pid"], "nonce": identity["nonce"], "process": lifecycle_process(identity["pid"])}
    pane = os.environ.get("TMUX_PANE")
    if pane:
        raw = lifecycle_tmux_run(["display-message", "-p", "-t", pane, "#{pid}\t#{session_name}\t#{window_id}\t#{window_name}"])
        parts = raw.split("\t")
        if len(parts) != 4 or not re.fullmatch(r"@[0-9]+", parts[2]):
            raise AgentLifecycleError("AGENT_TMUX_TARGET_INVALID")
        record["tmuxWindow"] = dict(zip(("server", "session", "windowId", "windowName"), parts))
    lifecycle_save(os.path.join(contract["stateDir"], "agent.process.json"), record)
    return lock, identity


def lifecycle_inspect(params):
    contract = lifecycle_contract(params)
    try:
        lifecycle_check_owner(contract)
    except AgentLifecycleError as error:
        if error.code != "AGENT_LEGACY_STATE_UNVERIFIED":
            raise
        # Read-only, fixed small metadata evidence. Never adopt legacy state or
        # expose process commands, credentials, arbitrary files or entire configs.
        fields = {"agent.session.json": ("agentVersion", "startedAt", "agentInstallDir", "agentStateDir", "tokenConfigured"),
                  "worker_availability.json": ("schemaVersion", "workerId", "projectId", "projectRoot", "generatedAt", "agentVersion", "status"),
                  "gpu_snapshot.json": ("schemaVersion", "workerId", "projectId", "projectRoot", "generatedAt", "agentVersion")}
        metadata = []
        for name, allowed in fields.items():
            filename = os.path.join(contract["stateDir"], name)
            value = lifecycle_json(filename)
            if not os.path.exists(filename):
                continue
            with open(filename, "rb") as stream:
                raw = stream.read(65537)
            if len(raw) > 65536:
                raise AgentLifecycleError("AGENT_OWNER_INVALID", filename)
            metadata.append({"path": filename, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                             "values": {key: value[key] for key in allowed if key in value}})
        # Isolated probes must establish the private socket and pane before any HTTP request.
        health = {} if "isolatedTmuxSocket" in contract else lifecycle_health(contract, params.get("agentToken") or "")
        try:
            previous = lifecycle_reviewed_window(contract, params)
            migration = lifecycle_legacy_proof(contract, params)
            if previous and migration["digest"] != params.get("migrationDigest"):
                raise AgentLifecycleError("AGENT_MIGRATION_CONFIRM_REQUIRED")
        except Exception as failure:
            migration = {"blocked": getattr(failure, "code", "AGENT_LEGACY_PROOF_FAILED"), "errorType": type(failure).__name__}
        return {"ok": False, "code": error.code, "error": str(error), "evidence": {
            "stateDir": contract["stateDir"], "metadata": metadata, "requiresExplicitMigration": True,
            "migration": migration,
            "health": {key: health[key] for key in ("projectRoot", "agentStateDir", "agentInstallDir", "runtimeVersion", "mode", "startedAt") if key in health}}}
    files = lifecycle_files(contract, {**params, "files": {}})
    if "isolatedTmuxSocket" in contract:
        window = {} if lifecycle_isolated_stopped(contract) else lifecycle_isolated_window(params, contract)
        health = lifecycle_health(contract, params.get("agentToken") or "") if window else {}
    else:
        health = lifecycle_health(contract, params.get("agentToken") or "")
        window = lifecycle_tmux_window(params)
    if health:
        other_project = (health.get("agentIdentity") or {}).get("projectDir")
        if other_project and other_project != contract["projectDir"]:
            raise AgentLifecycleError("AGENT_ENDPOINT_IN_USE", "该 Agent 端口已被其他项目使用，请配置独立监听端口及 SSH 转发")
        if not window:
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_MISSING", lifecycle_tmux_config(params)["session"])
        lifecycle_verify_running(contract, health, {})
    active = lifecycle_active_tasks(contract["stateDir"])
    return {"ok": True, "status": "running" if health else "unhealthy" if window else "absent", "contract": contract, "tmuxWindow": window, "activeTasks": active, "activeTasksBlockRestart": False,
            "identity": health.get("agentIdentity"), "runningVersion": health.get("runtimeVersion"), "files": files,
            "schedulerRuntime": {key: health["schedulerRuntime"][key] for key in ("protocol", "status", "workerId", "windowId", "paneId", "dead", "runningVersion", "runtimeFiles", "error") if key in health["schedulerRuntime"]} if isinstance(health.get("schedulerRuntime"), dict) else None,
            "schedulerUpdateError": str(health.get("schedulerUpdateError") or "")[:500]}


def lifecycle_control(params):
    import fcntl
    if "agentToken" not in params and os.environ.get("SIMPLE_EXPERIMENT_AGENT_TOKEN"):
        params = dict(params, agentToken=os.environ["SIMPLE_EXPERIMENT_AGENT_TOKEN"])
    action = params.get("action", "inspect")
    if "isolatedClosedWindow" in params and (action not in ("inspect", "migrate") or not params["isolatedClosedWindow"]
                                             or not params.get("isolatedTmuxSocket")):
        raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
    if action == "inspectWindow":
        contract = lifecycle_contract(params)
        return {"ok": True, "contract": contract, **lifecycle_window_evidence(params, contract)}
    if action == "inspect":
        return lifecycle_inspect(params)
    if action == "migrate":
        return lifecycle_migrate(params)
    if action not in ("ensure", "stop", "restart"):
        raise AgentLifecycleError("AGENT_ACTION_INVALID")
    contract = lifecycle_contract(params)
    if action in ("ensure", "restart"):
        lifecycle_require_bind_auth(contract, params)
    if action not in ("stop", "restart"):
        lifecycle_check_owner(contract)
    os.makedirs(contract["installDir"], exist_ok=True)
    lock_path = os.path.join(contract["installDir"], "agent-control.lock")
    lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, "a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise AgentLifecycleError("AGENT_LIFECYCLE_BUSY")
        if params.get("expectWindowAbsent"):
            evidence = lifecycle_window_evidence(params, contract)
            if evidence["window"] or lifecycle_tmux_window(params):
                raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED", "原观察为空，后来出现窗口；请重新确认")
        if action in ("stop", "restart"):
            expected = params.get("expectedWindow")
            if expected:
                original = lifecycle_tmux_exact(expected)
                if not original:
                    if action == "stop":
                        return {"ok": True, "status": "absent", "closedTmuxWindow": {}, "contract": contract}
                    raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED", "确认的原窗口已不存在")
                if original != expected:
                    raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED", "确认的窗口名称或身份已变化")
            evidence = lifecycle_window_evidence(params, contract)
            window = evidence["window"]
            if expected and window != expected:
                raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED", "窗口绑定已变化，请重新确认")
            if window and not evidence["bound"] and expected != window:
                raise AgentLifecycleError("AGENT_WINDOW_SELECTION_REQUIRED", evidence["reason"])
            if action == "restart":
                if not window and lifecycle_tmux_window(params):
                    raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED", "原窗口不存在，配置位置已有其他窗口")
                lifecycle_check_owner(contract)
                proofs = lifecycle_files(contract, params)
                if not params.get("expectedVersion") or any(not proofs.get(name) or proofs[name] != (params.get("files") or {}).get(name) for name in proofs):
                    raise AgentLifecycleError("AGENT_RUNTIME_PROOF_REQUIRED")
            closed = lifecycle_close_tmux(params, window)
            if action == "stop":
                return {"ok": True, "status": "stopped" if closed else "absent", "closedTmuxWindow": closed, "contract": contract}
            before = {"status": "absent", "identity": None}
        else:
            before = lifecycle_inspect(params)
        record_path = os.path.join(contract["stateDir"], "agent.process.json")
        closed = closed if action == "restart" else {}
        version = str(params.get("expectedVersion") or "")
        if action != "stop":
            proofs = lifecycle_files(contract, params)
            if not version or any(not proofs.get(name) or proofs[name] != (params.get("files") or {}).get(name) for name in proofs):
                raise AgentLifecycleError("AGENT_RUNTIME_PROOF_REQUIRED")
        if before["status"] in ("running", "unhealthy"):
            identity = before["identity"]
            if action == "ensure" and before["status"] == "unhealthy":
                raise AgentLifecycleError("AGENT_RESTART_REQUIRED", "现有窗口未核实，需明确选择重启。")
            if action == "ensure" and before["status"] == "running" and before["runningVersion"] == version:
                lifecycle_files(contract, params)
                if identity.get("runtimeFiles") != params.get("files"):
                    raise AgentLifecycleError("AGENT_RUNNING_HASH_MISMATCH")
                return dict(before, reused=True)
            if action == "ensure" and before["status"] == "running":
                raise AgentLifecycleError("AGENT_RUNNING_VERSION_MISMATCH", str(before["runningVersion"]))
            closed = lifecycle_close_tmux(params, before["tmuxWindow"])
        files = lifecycle_files(contract, params)
        if not version or any(not files.get(name) or files[name] != (params.get("files") or {}).get(name) for name in files):
            raise AgentLifecycleError("AGENT_RUNTIME_PROOF_REQUIRED")
        python = lifecycle_python(contract)
        script = os.path.join(contract["installDir"], "simple_cluster", "runtime", "cluster_agent.py")
        nonce = uuid.uuid4().hex
        # The Worker machine-state root is part of the launch contract (parent A):
        # the template carries the SAME resolved authoritative value the collector
        # and every consumer use (deployment injection wins, else the managed
        # per-USER anchor), so a template-started Agent never falls back to a
        # per-project root and never forks a second collector source.
        worker_state_root = str(params.get("workerStateDir") or os.environ.get("SIMPLE_EXPERIMENT_WORKER_STATE_DIR") or "").strip() \
            or os.path.join(os.path.expanduser("~"), ".simple-cluster", "worker-state")
        worker_state_root = lifecycle_canonical(worker_state_root, exists=False)
        env = {"SIMPLE_EXPERIMENT_AGENT_INSTALL_DIR": contract["installDir"], "SIMPLE_EXPERIMENT_CONDA_ENV": contract["condaEnv"],
               "SIMPLE_EXPERIMENT_AGENT_NONCE": nonce, "SIMPLE_EXPERIMENT_REMOTE_TMUX_SESSION_PREFIX": str(params.get("sessionPrefix") or "simple"),
               "SIMPLE_EXPERIMENT_AGENT_TOKEN": str(params.get("agentToken") or ""),
               "SIMPLE_EXPERIMENT_WORKER_STATE_DIR": worker_state_root,
               "SIMPLE_EXPERIMENT_AGENT_STATE_DIR": contract["stateDir"]}
        # Do not inherit a previous tmux server shell's GPU/container binding.
        # Preserve only this controller's binding in this one Agent command.
        for key in ("CUDA_VISIBLE_DEVICES", "NVIDIA_VISIBLE_DEVICES", "TMUX_TMPDIR"):
            if key in os.environ:
                env[key] = os.environ[key]
        os.makedirs(os.path.join(contract["installDir"], "logs"), exist_ok=True)
        log = os.path.join(contract["installDir"], "logs", "agent-lifecycle.log")
        command = "unset SIMPLE_EXPERIMENT_AGENT_STATE_DIR SIMPLE_EXPERIMENT_HUB_UPLINK_URL CUDA_VISIBLE_DEVICES NVIDIA_VISIBLE_DEVICES TMUX_TMPDIR; exec env " + " ".join(shlex.quote(key + "=" + value) for key, value in env.items())
        command += " " + " ".join(shlex.quote(value) for value in [python, script, "serve", "--project-dir", contract["projectDir"], "--mode", contract["mode"],
                                "--worker-id", contract["workerId"], "--host", contract["host"], "--port", str(contract["port"])])
        command += " >> " + shlex.quote(log) + " 2>&1"
        target = lifecycle_tmux_config(params)
        existing = lifecycle_tmux_run(["list-windows", "-t", "=" + target["session"], "-F", "#{window_id}"], allow_absent=True)
        args = ["new-window", "-d", "-t", "=" + target["session"]] if existing else ["new-session", "-d", "-s", target["session"]]
        created = lifecycle_tmux_run([*args, "-P", "-F", "#{window_id}", "-n", target["window"], "-c", contract["projectDir"], command])
        if not re.fullmatch(r"@[0-9]+", created):
            raise AgentLifecycleError("AGENT_TMUX_TARGET_INVALID")
        launched = lifecycle_tmux_window(params)
        if not launched or launched["windowId"] != created:
            raise AgentLifecycleError("AGENT_TMUX_WINDOW_CHANGED")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if lifecycle_tmux_window(params) != launched or not launched:
                raise AgentLifecycleError("AGENT_START_FAILED", {"tmuxWindow": launched, "log": log})
            health = lifecycle_health(contract, params.get("agentToken") or "")
            if health:
                process = {"nonce": nonce, "tmuxWindow": launched}
                lifecycle_verify_running(contract, health, process)
                record = lifecycle_json(os.path.join(contract["stateDir"], "agent.process.json"))
                lifecycle_verify_launch_binding(record, nonce, launched)
                if health.get("runtimeVersion") != version or health.get("agentIdentity", {}).get("version") != version:
                    raise AgentLifecycleError("AGENT_RUNNING_VERSION_MISMATCH", health.get("runtimeVersion"))
                if health.get("agentIdentity", {}).get("runtimeFiles") != params.get("files"):
                    raise AgentLifecycleError("AGENT_RUNNING_HASH_MISMATCH")
                record = lifecycle_json(os.path.join(contract["stateDir"], "agent.process.json"))
                lifecycle_verify_launch_binding(record, nonce, launched)
                record["tmuxVerified"] = True
                lifecycle_save(os.path.join(contract["stateDir"], "agent.process.json"), record)
                return dict(lifecycle_inspect(params), reused=False, closedTmuxWindow=closed)
            time.sleep(0.1)
        # Leave the single identified launch intact for explicit inspect/recovery; no retry.
        raise AgentLifecycleError("AGENT_START_UNCONFIRMED", {"tmuxWindow": launched, "log": log})


def lifecycle_main(params=None):
    try:
        result = lifecycle_control(params if params is not None else json.load(sys.stdin))
    except Exception as error:
        result = {"ok": False, "code": getattr(error, "code", "AGENT_LIFECYCLE_FAILED"), "error": str(error)}
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result.get("ok") else 1
if __name__ == "__main__":
    sys.exit(lifecycle_main())
