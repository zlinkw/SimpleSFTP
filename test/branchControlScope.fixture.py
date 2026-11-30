import builtins
import io
import json
import posixpath
import stat
import sys
import types

request = json.load(sys.stdin)
real_import = builtins.__import__
fake_os = types.ModuleType("os")
fake_os.path = posixpath
fake_os.environ = {}
fake_os.getuid = lambda: 1000
fake_os.lstat = lambda path: types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_dev=1, st_ino=2)
fake_os.stat = fake_os.lstat
fake_os.path.realpath = lambda path: "/safe/state" if path == "/safe/link" else posixpath.normpath(path)
fake_socket = types.ModuleType("socket")
fake_socket.gethostname = lambda: "fake-machine"
fake_pathlib = types.ModuleType("pathlib")
fake_pathlib.Path = lambda _: types.SimpleNamespace(read_text=lambda **kwargs: "00000000-0000-0000-0000-000000000001")
fake_sys = types.ModuleType("sys")
fake_sys.stdin = types.SimpleNamespace(buffer=io.BytesIO(json.dumps(request["params"]).encode("utf-8")))
fake_sys.stdout = sys.stdout

def import_fake(name, *args, **kwargs):
    return {"os": fake_os, "socket": fake_socket, "pathlib": fake_pathlib, "sys": fake_sys}.get(name) or real_import(name, *args, **kwargs)

namespace = {"__builtins__": {**vars(builtins), "__import__": import_fake}}
try:
    exec(request["script"], namespace)
except ValueError as error:
    print(json.dumps({"error": str(error)}))
