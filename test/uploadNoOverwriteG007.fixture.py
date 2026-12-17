"""G007 upload publication contract, receiver-only, memory POSIX; never deletes real files."""
import ast
from contextlib import ExitStack
import hashlib
import io
import json
import pathlib
import posixpath
import stat
import sys
import tarfile
from types import SimpleNamespace
from unittest.mock import patch

root = pathlib.Path(__file__).resolve().parents[1]
receiver_file = root / "staged-tar-receive.py"
helper_file = root / "test" / "staged_receive_probe.py"
assert not receiver_file.is_symlink() and not helper_file.is_symlink()
source = helper_file.read_text(encoding="utf-8")
picked = [n for n in ast.parse(source).body if isinstance(n, (ast.ClassDef, ast.FunctionDef)) and n.name in ("Filesystem", "archive", "entries")]
assert [n.name for n in picked] == ["Filesystem", "archive", "entries"]
import os
if os.name == "nt":
    sys.modules["fcntl"] = SimpleNamespace(LOCK_EX=2, LOCK_NB=4, flock=lambda *a: None)
for k, v in {"O_DIRECTORY": 65536, "O_NOFOLLOW": 131072}.items():
    if not hasattr(os, k):
        setattr(os, k, v)
exec(compile(ast.Module(body=picked, type_ignores=[]), str(helper_file), "exec"))
receiver = SimpleNamespace()
receiver.__dict__.update(__name__="g007_receiver_source")
exec(compile(receiver_file.read_text(encoding="utf-8"), str(receiver_file), "exec"), receiver.__dict__)

PATH = "results/probe.bin"
FULL = "/project/" + PATH
COMMITTED = "SIMPLE_CREATE_ONLY_COMMITTED "
class Memory(Filesystem):
    def __init__(self):
        super().__init__()
        self.nodes["/project/results"] = {"mode": stat.S_IFDIR, "data": b"", "links": 1}
        self.before_link = None
        self.fail_after_link = False
        self.linked = False
        self.open_events = []
    def open(self, leaf, flags, mode=0o600, dir_fd=None):
        target = self.full(leaf, dir_fd)
        mode_excl = bool(flags & os.O_CREAT and flags & os.O_EXCL)
        self.open_events.append((target, mode_excl))
        if mode_excl and target in self.nodes:
            raise FileExistsError(17, "isolated simulated EEXIST", target)
        return super().open(leaf, flags, mode, dir_fd)
    def stat(self, leaf, dir_fd=None, **kw):
        result = super().stat(leaf, dir_fd, **kw)
        result.st_ino = id(self.nodes[self.full(leaf, dir_fd)])
        return result
    def fdopen(self, fd, mode):
        handle = super().fdopen(fd, mode)
        flush = handle.flush
        if "w" in mode or "+" in mode:
            name = self.fds[fd]
            def flush_into_inode():
                if not handle.closed:
                    self.nodes[name]["data"] = handle.getvalue()
                return flush()
            handle.flush = flush_into_inode
        return handle
    def fsync(self, fd):
        if self.fail_after_link and self.linked and self.fds[fd] == "/project/results":
            self.fail_after_link = False
            raise OSError(5, "synthetic parent fsync failure after successful link")
    def link(self, src, dst, src_dir_fd=None, dst_dir_fd=None, **kw):
        source, target = self.full(src, src_dir_fd), self.full(dst, dst_dir_fd)
        assert target == FULL and source.startswith("/project/simple_cluster/.simple-sftp-staging/")
        if self.before_link is not None:
            callback, self.before_link = self.before_link, None
            callback()
        if target in self.nodes:
            raise FileExistsError(17, "isolated simulated EEXIST", target)
        node = self.nodes[source]
        assert node["mode"] == stat.S_IFREG
        self.nodes[target] = node
        node["links"] += 1
        self.linked = True
    def unlink(self, *args, **kwargs):
        raise AssertionError("receiver probe must not request deletion")

def request(i, data, *, protected=True, name=PATH):
    identity = hashlib.sha256(i.encode()).hexdigest()
    files = {name: data}
    if not protected:
        envelope = {"identity": identity, "entries": entries(files)}
    else:
        envelope = {"mode": "receiveCreateOnly", "createOnly": True, "createOnlyProtocol": "staged-link-v1",
                    "root": "/project", "logicalKey": identity, "generation": identity,
                    "operationId": "g007-c-" + i, "operationInstanceId": "fixture:1",
                    "createOnlyManifest": {"entries": entries(files)}}
    return envelope, io.BytesIO(archive(files))

def exercise(fn):
    mem = Memory()
    with ExitStack() as stack:
        for n in ("open","mkdir","close","dup","stat","fstat","fdopen","replace","listdir","unlink","fsync"):
            stack.enter_context(patch.object(receiver.os, n, getattr(mem,n)))
        link = mem.link
        stack.enter_context(patch.object(receiver.os, "link", link))
        stack.enter_context(patch.object(receiver.os, "supports_dir_fd", {link}))
        stack.enter_context(patch.object(receiver.os, "supports_follow_symlinks", {link}))
        stack.enter_context(patch.object(receiver.os.path, "realpath", lambda p:p))
        stack.enter_context(patch.object(receiver.fcntl, "flock", lambda *a: None))
        telemetry = io.StringIO()
        stack.enter_context(patch.object(receiver.sys, "stderr", telemetry))
        fn(mem, telemetry)
        assert not mem.fds

def run(i, data, *, protected=True, name=PATH):
    envelope, stream = request(i,data,protected=protected,name=name)
    f = receiver.receive_create_only if protected else receiver.receive
    return f("/project", envelope, stream)

def refused(expected, fn):
    try:
        fn()
    except ValueError as exc:
        assert str(exc) == expected, repr(exc)
    else:
        raise AssertionError("expected refusal " + expected)

def receipts(out):
    return [json.loads(line[len(COMMITTED):]) for line in out.getvalue().splitlines() if line.startswith(COMMITTED)]

def default(mem, out):
    mem.put(FULL,b"old")
    run("default",b"legacy default",protected=False)
    assert mem.nodes[FULL]["data"] == b"legacy default" and not receipts(out)

def first(mem, out):
    data = b"safe first"
    run("first",data)
    assert mem.nodes[FULL]["data"] == data
    exact = {"operationId":"g007-c-first", "operationInstanceId":"fixture:1",
             "generation":hashlib.sha256(b"first").hexdigest(), "path": PATH,
             "size":len(data), "sha256":hashlib.sha256(data).hexdigest()}
    assert receipts(out) == [exact]
    assert any(name.endswith("/create-only-0.part") and exclusive for name,exclusive in mem.open_events)
    before = mem.nodes[FULL]
    refused("CREATE_ONLY_STAGING_EXISTS",lambda:run("first",b"committed replay must fail"))
    assert mem.nodes[FULL] is before and before["data"] == data and receipts(out) == [exact]

def existing(mem, out):
    mem.put(FULL,b"original bytes")
    before = mem.nodes[FULL]
    refused("CREATE_ONLY_TARGET_EXISTS", lambda:run("existing",b"should never replace"))
    assert mem.nodes[FULL] is before and before["data"] == b"original bytes" and not receipts(out)

def race(mem, out):
    # Interleave another independently identified request at the first atomic link point.
    mem.before_link = lambda: run("race-second",b"second wins")
    refused("CREATE_ONLY_TARGET_EXISTS", lambda: run("race-first",b"first loses"))
    assert mem.before_link is None and mem.nodes[FULL]["data"] == b"second wins"
    assert [x["operationId"] for x in receipts(out)] == ["g007-c-race-second"]

def post_link_unsettled_replay_and_legacy(mem, out):
    mem.fail_after_link = True
    refused("CREATE_ONLY_OUTCOME_UNKNOWN", lambda:run("crash",b"published once"))
    before = mem.nodes[FULL]
    assert len([n for path,n in mem.nodes.items() if path.endswith("/create-only-0.part") and n is before]) == 1
    assert before["links"] == 2 and before["data"] == b"published once" and not receipts(out)
    refused("CREATE_ONLY_STAGING_EXISTS",lambda:run("crash",b"same generation must never reopen or truncate"))
    assert mem.nodes[FULL] is before and before["data"] == b"published once"
    # Same external logical identity and generation sent through legacy path for a distinct leaf.
    at = len(mem.open_events)
    run("crash",b"legacy different leaf",protected=False,name="results/legacy.bin")
    assert mem.nodes["/project/results/legacy.bin"]["data"] == b"legacy different leaf"
    assert not any(name.endswith("/create-only-0.part") for name,_ in mem.open_events[at:])
    assert mem.nodes[FULL] is before and before["data"] == b"published once" and not receipts(out)

def dedicated_envelope_refuses_legacy(mem, out):
    envelope, stream = request("gate",b"not legacy")
    refused("CREATE_ONLY_DEDICATED_RECEIVER_REQUIRED",lambda:receiver.receive("/project",envelope,stream))
    assert FULL not in mem.nodes and not mem.open_events and not receipts(out)

if __name__ == "__main__":
    for test in (default, first, existing, race, post_link_unsettled_replay_and_legacy, dedicated_envelope_refuses_legacy):
        exercise(test)
        print(json.dumps({"scenario":test.__name__,"pass":True}))
