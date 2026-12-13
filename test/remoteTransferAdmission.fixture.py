import ast
import base64
import json
from pathlib import Path
import posixpath
import re
import stat
import subprocess
import sys
from types import SimpleNamespace

source = Path(__file__).resolve().parents[1].joinpath("remote-transfer-admission.js").read_text(encoding="utf-8")
script = source.split("const script = String.raw`", 1)[1].split("`;", 1)[0]
tree = ast.parse(script)

def isolated_admission():
    from unittest.mock import patch
    base = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "admission_base")
    info = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=7, st_nlink=1)
    fake = SimpleNamespace(environ={}, getuid=lambda: 7, lstat=lambda path: info,
        path=SimpleNamespace(join=posixpath.join, isabs=posixpath.isabs, realpath=lambda path: path, expanduser=lambda _: "/private"))
    env = {"os": fake, "stat": stat}
    exec(compile(ast.Module(body=[base], type_ignores=[]), "isolated-admission", "exec"), env)
    resolve = env["admission_base"]
    assert resolve("/project") == "/private/.simple-cluster/worker-state"
    with patch.dict(sys.modules, pwd=SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir="/account"))):
        fake.environ["SIMPLE_EXPERIMENT_ISOLATED_PROJECT"] = "/project"
        assert resolve("/project") == "/account/.simple-cluster/worker-state"
        for root, links, owner in (("/different", 1, 7), ("/project", 2, 7), ("/project", 1, 8)):
            info.st_nlink, info.st_uid = links, owner
            try:
                resolve(root)
            except ValueError as error:
                assert "TRANSFER_ISOLATED_" in str(error)
            else:
                raise AssertionError("isolated admission accepted a mismatched target")

isolated_admission()
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in {"tmux", "overlap", "check_tasks", "check_live_transfer"}]
fake_os = lambda path: SimpleNamespace(path=path, stat=lambda value: SimpleNamespace(st_mode=stat.S_IFDIR | 0o700))
scope = {"os": fake_os(posixpath), "stat": stat, "re": re, "json": json, "base64": base64,
         "root": "/project", "bound_project_roots": [], "resolved": ["/project/src/a.py"]}
exec(compile(ast.Module(body=functions, type_ignores=[]), "transfer-admission-functions", "exec"), scope)

if sys.argv[1:] == ["--root-association"]:
    scope["resolved"] = ["/project/src/a.py"]
    scope["bound_project_roots"] = ["/project"]
    scope["read_job"] = lambda pane, value, socket=None: json.loads(base64.urlsafe_b64decode(value).decode("utf-8"))
    def check(row, expected=None):
        scope["tmux"] = lambda args, socket=None: "\t".join(row + [""] * (8 - len(row)))
        try:
            result = scope["check_tasks"]()
        except ValueError as error:
            if expected is None or expected not in str(error): raise
        else:
            if expected is not None: raise AssertionError("expected " + expected)
            assert result == "checked"
    seen = []
    scope["tmux"] = lambda args, socket=None: seen.append(socket) or ""
    assert scope["check_tasks"]("/tmp/tmux-1/actual") == "checked"
    assert seen == ["/tmp/tmux-1/actual"]
    guards = [node for node in tree.body if isinstance(node, ast.If) and isinstance(node.test, ast.BoolOp)
              and "require_task_observation and not task_socket" in ast.get_source_segment(script, node.test)]
    assert len(guards) == 1
    try:
        exec(compile(ast.Module(body=guards, type_ignores=[]), "socket-guard", "exec"),
             {"require_task_observation": True, "task_socket": None})
    except ValueError as error:
        assert "TRANSFER_TASK_SOCKET_UNKNOWN" in str(error)
    else:
        raise AssertionError("missing socket must remain unknown")
    admission = next(node for node in tree.body if isinstance(node, ast.Try) and any(
        isinstance(child, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "registry" for target in child.targets) for child in node.body))
    start = next(i for i, node in enumerate(admission.body) if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "sockets" for target in node.targets))
    end = next(i for i, node in enumerate(admission.body[start:], start) if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "directory" for target in node.targets))
    def observe(registry, socket, required, probe):
        env = {"registry": registry, "task_socket": socket, "require_task_observation": required, "check_task_conflicts": True,
               "bound_project_roots": ["/project"], "check_tasks": probe, "json": json, "os": fake_os(posixpath)}
        exec(compile(ast.Module(body=admission.body[start:end], type_ignores=[]), "transfer-observation", "exec"), env)
    observe(b"", None, False, lambda socket: "unavailable")
    for registry, socket in ((b"", "/original"), (b'{"version":1,"socket":"/registered"}\n', None)):
        try: observe(registry, socket, False, lambda value: "unavailable" if value is None else (_ for _ in ()).throw(RuntimeError("unreachable")))
        except RuntimeError as error: assert "unreachable" in str(error)
        else: raise AssertionError("an explicit or registered socket must not be skipped")
    check(["%1", "0", "running", "", "", "", "/project", "/other"])
    check(["%1", "0", "running", "", "", "", "/other", "/project"], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "0", "running", "", "", "", "/other", ""], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "?", "running", "", "", "", "/other", "/other"], "TRANSFER_TASK_QUERY_INCOMPLETE")
    check(["%1", "0", "", "", "", "old-command", "/other", ""], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "0", "binding", "", "", "", "/project", "/project"], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "0", "binding", "", "", "", "/other", ""], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "0", "", "", "", "", "/project", "/project"], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "0", "", "", '{"root":"/project","transferAdmission":1}', "", "/project", "/project"])
    check(["%1", "0", "", "", '{"root":"bad"}', "", "/other", "/other"])
    check(["%1", "0", "", "", '{"root":"bad"}', "", "/other", "/project"], "TRANSFER_SCHEDULER_SCOPE_UNKNOWN")
    check(["%1", "0", "", "", '{"root":"bad"}', "", "/other", ""], "TRANSFER_SCHEDULER_SCOPE_UNKNOWN")
    check(["%1", "0", "", "", '{"root":"/project"}', "", "/other", "/other"], "TRANSFER_SCHEDULER_IDENTITY_CONFLICT")
    check(["%1", "0", "", "", '{"root":"/other-two"}', "", "/other", "/other"])
    check(["%1", "0", "running", "not-base64", "", "", "/other", "/other"])
    check(["%1", "0", "running", "not-base64", "", "", "/project", "/project"], "TRANSFER_TASK_ROOT_UNKNOWN")
    class PathAlias:
        def __getattr__(self, name): return getattr(posixpath, name)
        def realpath(self, value): return "/project" if value == "/alias" else value
    scope["os"] = fake_os(PathAlias())
    check(["%1", "0", "running", "", "", "", "/alias", "/alias"], "TRANSFER_TASK_SCOPE_UNKNOWN")
    check(["%1", "0", "", "", '{"root":"/alias"}', "", "/other", "/other"], "TRANSFER_SCHEDULER_IDENTITY_CONFLICT")
    alias_job = base64.urlsafe_b64encode(json.dumps({"root":"/alias"}).encode()).decode()
    check(["%1", "0", "running", alias_job, "", "", "/other", "/other"], "TRANSFER_TASK_IDENTITY_MISMATCH")
    def denied_stat(value): raise PermissionError(value)
    scope["os"] = SimpleNamespace(path=posixpath, stat=denied_stat)
    check(["%1", "0", "running", "", "", "", "/other", "/other"], "TRANSFER_TASK_SCOPE_UNKNOWN")
    def selective_stat(value):
        if value == "/project": raise PermissionError(value)
        return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700)
    scope["os"] = SimpleNamespace(path=posixpath, stat=selective_stat)
    check(["%1", "0", "", "", '{"root":"/project"}', "", "/other", "/other"], "TRANSFER_SCHEDULER_SCOPE_UNKNOWN")
    scope["os"] = fake_os(posixpath)
    job = base64.urlsafe_b64encode(json.dumps({"root":"/project"}).encode()).decode()
    check(["%1", "0", "running", job, "", "", "/other", "/other"], "TRANSFER_TASK_IDENTITY_MISMATCH")
    print("root association cases passed")
    sys.exit(0)

def no_tmux(*args, **kwargs):
    raise FileNotFoundError("tmux")

scope["subprocess"] = SimpleNamespace(run=no_tmux, TimeoutExpired=subprocess.TimeoutExpired)
scope["shutil"] = SimpleNamespace(which=lambda name: None)
scope["require_task_observation"] = False
assert scope["tmux"](["list-panes"]) is None
assert scope["check_tasks"]() == "unavailable"
try:
    scope["tmux"](["list-panes"], "/registered/socket")
except RuntimeError as error:
    assert "TRANSFER_TASK_QUERY_FAILED" in str(error)
else:
    raise AssertionError("a registered socket must not be skipped when tmux is unavailable")
scope["require_task_observation"] = True
try:
    scope["tmux"](["list-panes"])
except RuntimeError as error:
    assert "TRANSFER_TASK_QUERY_FAILED" in str(error)
else:
    raise AssertionError("bound task observation must not be skipped")
scope["require_task_observation"] = False
scope["shutil"].which = lambda name: "/usr/bin/tmux"
try:
    scope["tmux"](["list-panes"])
except RuntimeError as error:
    assert "TRANSFER_TASK_QUERY_FAILED" in str(error)
else:
    raise AssertionError("an installed but unlaunchable tmux must not be treated as missing")
def denied_tmux(*args, **kwargs):
    raise PermissionError("tmux")
scope["subprocess"].run = denied_tmux
try:
    scope["tmux"](["list-panes"])
except RuntimeError as error:
    assert "TRANSFER_TASK_QUERY_FAILED" in str(error)
else:
    raise AssertionError("permission failure must not look like a missing executable")
scope["subprocess"].run = lambda *args, **kwargs: SimpleNamespace(returncode=1, stderr="no server running on /tmp/tmux-1000/default", stdout="")
scope["require_task_observation"] = True
assert scope["tmux"](["list-panes"]) == ""
scope["require_task_observation"] = False
assert scope["tmux"](["list-panes"]) == ""
scope["subprocess"].run = lambda *args, **kwargs: SimpleNamespace(returncode=1, stderr="error connecting to socket: connection refused", stdout="")
try:
    scope["tmux"](["list-panes"], "/stale/socket")
except RuntimeError as error:
    assert "TRANSFER_TASK_QUERY_FAILED" in str(error)
else:
    raise AssertionError("an unreachable registered socket must stay unknown")

def encoded(job):
    return base64.urlsafe_b64encode(json.dumps(job).encode("utf-8")).decode("ascii")

def run(rows, expected=None):
    scope["tmux"] = lambda args, socket=None: "\n".join("\t".join(row + [""] * (8 - len(row))) for row in rows)
    scope["read_job"] = lambda pane, value, socket=None: json.loads(base64.urlsafe_b64decode(value).decode("utf-8"))
    try:
        result = scope["check_tasks"]()
    except ValueError as error:
        if expected is None or expected not in str(error):
            raise
    else:
        if expected is not None:
            raise AssertionError("expected " + expected)
        assert result == "checked"

job = {"pane": "%1", "root": "/project", "lifecycleProtocol": 2,
       "outputDir": "runs/one", "outputs": [], "codePaths": ["src/a.py"]}
live = ["%1", "0", "running", encoded(job), ""]
new_endpoint = ["%2", "0", "", "", json.dumps({"root": "/project", "transferAdmission": 1})]
old_endpoint = ["%2", "0", "", "", json.dumps({"root": "/project"})]
run([])
run([old_endpoint])
run([["%3", "0", "running", "", ""]], "TRANSFER_TASK_SCOPE_UNKNOWN")
run([["%3", "0", "", "", "", "old-command", "/project"]], "TRANSFER_TASK_SCOPE_UNKNOWN")
run([["%3", "0", "", "", "", "old-command", "/unrelated"]], "TRANSFER_TASK_SCOPE_UNKNOWN")
scope["root"], scope["bound_project_roots"] = "/project/src", ["/project"]
run([["%3", "0", "", "", "", "old-command", "/project"]], "TRANSFER_TASK_SCOPE_UNKNOWN")
scope["root"], scope["bound_project_roots"], scope["resolved"] = "/base", ["/base/project", "/base/other"], ["/base/project/a.py", "/base/other/b.py"]
run([["%3", "0", "", "", "", "old-command", "/base/other"]], "TRANSFER_TASK_SCOPE_UNKNOWN")
scope["resolved"] = ["/project/src/a.py"]
scope["root"], scope["bound_project_roots"] = "/project", []
run([live], "TRANSFER_TASK_PATH_BUSY")
run([["%1", "1", "running", encoded(job), ""]])
run([["%1", "0", "queued", encoded(job), ""], new_endpoint])
run([["%1", "0", "queued", encoded(job), ""], old_endpoint], "TRANSFER_TASK_PATH_BUSY")
independent = {**job, "codePaths": ["src/b.py"]}
run([["%1", "0", "running", encoded(independent), ""]])
socket_rows = {"/socket-a": [["%1", "0", "running", encoded(independent), ""]],
               "/socket-b": [["%1", "0", "running", encoded(job), ""]]}
scope["tmux"] = lambda args, socket=None: "\n".join("\t".join(row + [""] * (8 - len(row))) for row in socket_rows[socket])
scope["read_job"] = lambda pane, value, socket=None: json.loads(base64.urlsafe_b64decode(value).decode("utf-8"))
assert scope["check_tasks"]("/socket-a") == "checked"
try:
    scope["check_tasks"]("/socket-b")
except ValueError as error:
    assert "TRANSFER_TASK_PATH_BUSY" in str(error)
else:
    raise AssertionError("same pane ID on a second socket must retain its own conflicting paths")
unknown = {**job, "codePaths": None}
run([["%1", "0", "running", encoded(unknown), ""]], "TRANSFER_TASK_SCOPE_UNKNOWN")

scope.update(operation_id="current", instance_id="current-instance", takeover_owners=[])
transfer = {"schemaVersion": 1, "operationId": "old", "instanceId": "old-instance",
            "root": "/project", "paths": ["/project/src/a.py"]}
try:
    scope["check_live_transfer"](transfer)
except ValueError as error:
    assert "TRANSFER_PATH_BUSY" in str(error)
else:
    raise AssertionError("overlapping transfer must remain protected")
scope["check_live_transfer"]({**transfer, "paths": ["/project/src/b.py"]})
scope["check_live_transfer"]({**transfer, "operationId": "current", "instanceId": "current-instance"})
scope["takeover_owners"] = [{"operationId": "old", "instanceId": "old-instance"}]
scope["check_live_transfer"](transfer)
try:
    scope["check_live_transfer"]({**transfer, "instanceId": "other-instance"})
except ValueError as error:
    assert "TRANSFER_PATH_BUSY" in str(error)
else:
    raise AssertionError("takeover cannot authorize a different instance")
try:
    scope["check_live_transfer"]({**transfer, "paths": ["/outside"]})
except ValueError as error:
    assert "TRANSFER_ADMISSION_RECORD_INVALID" in str(error)
else:
    raise AssertionError("invalid live scope must not be ignored")

# Exercise the actual slot-selection loop without accessing the host filesystem.
loop = next(node for node in ast.walk(tree) if isinstance(node, ast.For)
            and isinstance(node.target, ast.Name) and node.target.id == "name"
            and isinstance(node.iter, ast.Call) and isinstance(node.iter.func, ast.Name)
            and node.iter.func.id == "sorted")
select = ast.FunctionDef(name="select_slot", args=ast.arguments(posonlyargs=[], args=[ast.arg(arg="directory")],
    kwonlyargs=[], kw_defaults=[], defaults=[]), body=[
        ast.Assign(targets=[ast.Name(id="slot", ctx=ast.Store())], value=ast.Constant(None)),
        ast.Assign(targets=[ast.Name(id="slot_path", ctx=ast.Store())], value=ast.Constant(None)), loop,
        ast.Return(value=ast.Tuple(elts=[ast.Name(id="slot", ctx=ast.Load()), ast.Name(id="slot_path", ctx=ast.Load())], ctx=ast.Load()))], decorator_list=[])
ast.fix_missing_locations(select)

def slot_case(overlapping):
    names = ["1" * 32 + ".json", "2" * 32 + ".json", "3" * 32 + ".json"]
    live = {**transfer, "paths": ["/project/src/a.py" if overlapping else "/project/src/b.py"]}
    payload = json.dumps(live).encode("utf-8")
    metadata = {index: SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_nlink=1,
                 st_dev=1, st_ino=index, st_size=len(payload) if index == 2 else 0) for index in (1, 2, 3)}
    events = []
    def file_index(name): return int(posixpath.basename(name)[0])
    fake_os = SimpleNamespace(path=posixpath, O_RDWR=2, O_NOFOLLOW=4,
        listdir=lambda directory: names, lstat=lambda name: metadata[file_index(name)],
        open=lambda name, flags: file_index(name), fstat=lambda fd: metadata[fd],
        read=lambda fd, count: payload[:count], close=lambda fd: events.append(fd))
    def flock(fd, flags):
        if fd == 2: raise BlockingIOError()
    environment = {**scope, "os": fake_os, "stat": stat,
                   "fcntl": SimpleNamespace(flock=flock, LOCK_EX=1, LOCK_NB=2), "takeover_owners": []}
    check = next(node for node in functions if node.name == "check_live_transfer")
    exec(compile(ast.Module(body=[check, select], type_ignores=[]), "transfer-slot-selection", "exec"), environment)
    if overlapping:
        try: environment["select_slot"]("/state")
        except ValueError as error: assert "TRANSFER_PATH_BUSY" in str(error)
        else: raise AssertionError("a later live slot must not be skipped after finding an idle one")
    else:
        fd, slot_path = environment["select_slot"]("/state")
        assert fd == 1 and slot_path == "/state/" + names[0]
        assert events == [2, 3]

slot_case(False)
slot_case(True)

# Two client aliases can route to the same remote lock domain. The extracted
# production selection loop must see that domain's held slot, not the alias.
def alias_routing_case():
    names = ["1" * 32 + ".json"]
    routes = {"first-alias": "shared", "second-alias": "shared", "other-machine": "other"}
    domains = {"shared": {**transfer, "paths": ["/project/src/a.py"]}, "other": None}
    for alias, independent, expected_busy in (("second-alias", False, True), ("other-machine", False, False), ("second-alias", True, False)):
        record = domains[routes[alias]]
        if record and independent: record = {**record, "paths": ["/project/src/independent.py"]}
        payload = json.dumps(record).encode("utf-8") if record else b""
        metadata = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_nlink=1, st_dev=1, st_ino=1, st_size=len(payload))
        fake_os = SimpleNamespace(path=posixpath, O_RDWR=2, O_NOFOLLOW=4,
            listdir=lambda directory: names, lstat=lambda name: metadata,
            open=lambda name, flags: 1, fstat=lambda fd: metadata,
            read=lambda fd, count: payload[:count], close=lambda fd: None)
        def flock(fd, flags):
            if record is not None: raise BlockingIOError()
        environment = {**scope, "os": fake_os, "stat": stat, "takeover_owners": [],
                       "fcntl": SimpleNamespace(flock=flock, LOCK_EX=1, LOCK_NB=2)}
        check = next(node for node in functions if node.name == "check_live_transfer")
        exec(compile(ast.Module(body=[check, select], type_ignores=[]), "alias-domain-admission", "exec"), environment)
        try: environment["select_slot"]("/state")
        except ValueError as error:
            assert expected_busy and "TRANSFER_PATH_BUSY" in str(error)
        else:
            assert not expected_busy
alias_routing_case()

# Exercise the actual finalizer with fake descriptors: a surviving inherited
# writer must keep its recorded scope, while an idle slot may be cleared.
start = next(index for index, node in enumerate(tree.body)
             if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "finished" for target in node.targets))
finalizer = ast.FunctionDef(name="finish_writer", args=ast.arguments(posonlyargs=[], args=[ast.arg(arg="slot"),
    ast.arg(arg="slot_path"), ast.arg(arg="base")], kwonlyargs=[], kw_defaults=[], defaults=[]),
    body=tree.body[start:], decorator_list=[])
ast.fix_missing_locations(finalizer)

def finalizer_case(child_holds_slot):
    events = []
    metadata = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_nlink=1, st_dev=1, st_ino=2)
    fake_os = SimpleNamespace(path=posixpath, O_CREAT=1, O_RDWR=2, O_NOFOLLOW=4,
        open=lambda path, flags, *mode: 11 if path.endswith("gpu-admission.lock") else 12,
        close=lambda fd: events.append(("close", fd)), fstat=lambda fd: metadata,
        ftruncate=lambda fd, size: events.append(("truncate", fd, size)), fsync=lambda fd: None,
        set_inheritable=lambda fd, value: None)
    def flock(fd, flags):
        if fd == 12 and child_holds_slot:
            raise BlockingIOError()
    fake_fcntl = SimpleNamespace(flock=flock, LOCK_EX=1, LOCK_NB=2)
    fake_subprocess = SimpleNamespace(run=lambda *args, **kwargs: SimpleNamespace(returncode=0))
    def exit_process(status):
        raise SystemExit(status)
    environment = {"os": fake_os, "lock_flags": 7, "stat": stat, "fcntl": fake_fcntl, "subprocess": fake_subprocess,
                   "sys": SimpleNamespace(exit=exit_process), "command": "tar"}
    exec(compile(ast.Module(body=[finalizer], type_ignores=[]), "transfer-finalizer", "exec"), environment)
    try:
        environment["finish_writer"](10, "/state/slot", "/state")
    except SystemExit as error:
        assert error.code == 0 and not child_holds_slot
    except RuntimeError as error:
        assert child_holds_slot and "TRANSFER_ADMISSION_WRITER_STILL_ACTIVE" in str(error)
    else:
        raise AssertionError("writer exit was not reported")
    assert (any(event[0] == "truncate" for event in events)) is (not child_holds_slot)
    assert events.count(("close", 10)) == 1
    assert events.count(("close", 12)) == 1

finalizer_case(False)
finalizer_case(True)
print("transfer admission scope cases passed")
