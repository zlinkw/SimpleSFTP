import ast
import hashlib
import io
import json
import posixpath
import re
import stat
import sys
import time
import types
from pathlib import Path

source = Path(sys.argv[1]).read_text(encoding="utf-8")
tree = ast.parse(source)
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in ("path_guard", "contents", "verify_frozen_file", "fast_tree_remove", "decode_request", "fast_entry_check", "batch_verify", "observe_entry", "observed_path_exists", "batch_observe")]
assert len(functions) == 10
files = {"/root/dir/file": b"one"}
cwd = ["/root"]
def full(name):
    return posixpath.normpath(posixpath.join(cwd[0], name))
def info(name):
    name = full(name)
    if name == "/root/dir":
        return types.SimpleNamespace(st_mode=stat.S_IFDIR, st_dev=1, st_ino=2, st_nlink=1, st_size=0, st_mtime_ns=1, st_ctime_ns=1)
    data = files[name]
    return types.SimpleNamespace(st_mode=stat.S_IFREG, st_dev=1, st_ino=3, st_nlink=1, st_size=len(data), st_mtime_ns=1, st_ctime_ns=1)
fake_path = types.SimpleNamespace(join=posixpath.join, ismount=lambda _name: False, basename=posixpath.basename,
                                  relpath=posixpath.relpath, realpath=full, normcase=lambda value: value)
effects = []
fake_os = types.SimpleNamespace(path=fake_path, sep="/", lstat=info, stat=info, getcwd=lambda: cwd[0],
    chdir=lambda name: cwd.__setitem__(0, full(name)), listdir=lambda _name: sorted(posixpath.basename(name) for name in files),
    unlink=lambda name: effects.append(("unlink", name)), rmdir=lambda name: effects.append(("rmdir", name)))
def deny(code, *_args):
    raise ValueError(code)
namespace = {"os": fake_os, "stat": stat, "time": time, "sys": sys, "json": json, "re": re, "hashlib": hashlib, "deny": deny,
             "MAX_CLEANUP_REQUEST_BYTES": 32 * 1024 * 1024,
             "relative": lambda value: value, "mount_points": lambda: set(),
             "FAST_TREE_MAX_DEPTH": 100, "FAST_MUTATION_FACTS": {}, "parent_cd": lambda *_args: None,
             "digest": lambda rows: hashlib.sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest(),
             "open": lambda name, _mode: io.BytesIO(files[name])}
exec(compile(ast.Module(body=functions, type_ignores=[]), "fixture", "exec"), namespace)
wire = json.dumps({"action": "delete-fast", "entries": [], "padding": "x" * 1048576}).encode()
assert namespace["decode_request"](wire)["action"] == "delete-fast"
try:
    namespace["decode_request"](wire.replace(b"delete-fast", b"unrelated"))
    raise AssertionError("the existing limit must remain for unrelated requests")
except ValueError as error:
    assert str(error) == "REQUEST_TOO_LARGE"
snapshot = namespace["contents"]("/root", "/root/dir", "directory", entry_limit=float("inf"), allow_confirmed_hardlinks=True)
fixed = snapshot["inventory"][1]
namespace["verify_frozen_file"]("/root/dir/file", "/root/dir/file", fixed)
files["/root/dir/file"] = b"two"  # same inode, size and reported timestamps
try:
    namespace["verify_frozen_file"]("/root/dir/file", "/root/dir/file", fixed)
    raise AssertionError("changed content must not be removed")
except ValueError as error:
    assert str(error) == "ENTRY_IDENTITY_CHANGED"
changed = namespace["contents"]("/root", "/root/dir", "directory", entry_limit=float("inf"), allow_confirmed_hardlinks=True)
assert changed["fingerprint"] != snapshot["fingerprint"]
files["/root/dir/file"] = b"one"
files["/root/dir/new"] = b"new"
try:
    namespace["fast_tree_remove"]("/root", "/root/dir", False, {"entries": 0, "files": 0, "rmdirs": 0},
        {"device": "1", "inode": "2", "frozenInventory": snapshot["inventory"]})
    raise AssertionError("a new descendant must not be removed")
except ValueError as error:
    assert str(error) == "ENTRY_IDENTITY_CHANGED"
assert effects == []
files.clear()
lookups = [0]
def replaced_directory(name):
    value = info(name)
    if name == "./dir":
        lookups[0] += 1
        if lookups[0] == 3:
            value.st_ino = 99
    return value
fake_os.lstat = replaced_directory
try:
    namespace["fast_tree_remove"]("/root", "/root/dir", False, {"entries": 0, "files": 0, "rmdirs": 0},
        {"device": "1", "inode": "2", "frozenInventory": [snapshot["inventory"][0]]})
    raise AssertionError("a replaced directory must not be removed")
except ValueError as error:
    assert str(error) == "ENTRY_IDENTITY_CHANGED"
assert effects == []
files["/root/dir/file"] = b"one"
fake_os.lstat = info
namespace["open"] = lambda name, _mode: io.BytesIO(files[full(name)])
namespace["parent_cd"] = lambda _root, name: (cwd.__setitem__(0, posixpath.dirname(name)) or "./" + posixpath.basename(name))
namespace["progress_heartbeat"] = lambda: None
present_dir = [True]
fake_path.lexists = lambda name: full(name) in files or full(name) == "/root/dir" and present_dir[0]
def current_info(name):
    if not fake_path.lexists(name):
        raise FileNotFoundError(name)
    return info(name)
fake_os.lstat = current_info
fake_os.unlink = lambda name: (effects.append(("unlink", name)), files.pop(full(name)))
fake_os.rmdir = lambda name: (effects.append(("rmdir", name)), present_dir.__setitem__(0, False))
namespace["fast_tree_remove"]("/root", "/root/dir", False, {"entries": 0, "files": 0, "rmdirs": 0},
    {"device": "1", "inode": "2", "frozenInventory": snapshot["inventory"]})
assert effects == [("unlink", "./file"), ("rmdir", "./dir")]
namespace["ARCHIVED_BATCH_RE"] = re.compile(r"^clean_dir/job-[a-f0-9]{48}/")
namespace["FAST_BATCH_LIMIT"] = 5000
guard_path = namespace["path_guard"]
fake_os.stat = lambda _name: types.SimpleNamespace(st_dev=1)
fake_path.abspath = posixpath.abspath
namespace["below"] = lambda root, target: target.startswith(root + "/")
fake_os.lstat = lambda _name: (_ for _ in ()).throw(PermissionError("access denied"))
try:
    guard_path("/root", "dir", missing=True)
    raise AssertionError("an inaccessible ancestor must not be treated as missing")
except PermissionError:
    pass
namespace["path_guard"] = lambda *_args, **_kwargs: "/root/dir"
def denied_stat(_name):
    raise PermissionError("access denied")
fake_os.lstat = denied_stat
entry = {"relativePath": "dir", "type": "directory"}
for observe in (lambda: namespace["fast_entry_check"]("/root", entry, "op"),
                lambda: namespace["batch_verify"]("/root", {}, {"authorizationMode": "confirmed_paths", "entries": [entry]}),
                lambda: namespace["observe_entry"]("/root", "dir", "directory"),
                lambda: namespace["observed_path_exists"]("/root/dir")):
    try:
        observe()
        raise AssertionError("an inaccessible target must not be reported missing")
    except PermissionError:
        pass
namespace["GuardError"] = type("GuardError", (Exception,), {})
namespace["FAST_CAPABILITIES"] = {}
namespace["path_guard"] = lambda root, rel, *_args, **_kwargs: posixpath.join(root, rel)
namespace["cleanup_executor_inventory"] = lambda _root: ([], False)
def selective_stat(name):
    if name.endswith("/denied"):
        raise PermissionError("access denied")
    raise FileNotFoundError(name)
fake_os.lstat = selective_stat
observed = namespace["batch_observe"]("/root", {}, {"observationId": "round", "entries": [
    {"key": "denied", "relativePath": "denied", "type": "directory"},
    {"key": "gone", "relativePath": "gone", "type": "directory"}]})["observations"]
assert observed[0]["error"]["code"] == "PERMISSION_DENIED"
assert observed[1]["status"] == "gone"
print("ok")
