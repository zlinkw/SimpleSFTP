import io
import json
import os
import runpy
import sys
import types
from unittest.mock import patch

module = runpy.run_path(os.path.join(os.path.dirname(__file__), "..", "cleanup-local-manager.py"))
run = module["run"]
if "programs" in sys.argv:
    binding = json.load(sys.stdin)
    program = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "cleanup-files.py"))
    results = []
    for field in (None, "device", "inode", "sha256"):
        candidate = [dict(item) for item in binding]
        if field:
            candidate[1][field] = "0"
        try:
            module["verify_programs"](candidate, program)
            results.append("accepted")
        except ValueError as error:
            results.append(str(error))
    print(json.dumps(results))
    sys.exit(0)
posix = "posix" in sys.argv
root = {"path": "/project" if posix else "C:\\project", "device": "1", "inode": "2", "machine": "fake", "user": "u"}
control = {"path": "/control" if posix else "C:\\control", "device": "1", "inode": "3", "machine": "fake", "user": "u"}
request = {"root": root["path"], "rootIdentity": root, "controlRootIdentity": control,
           "operationId": "cleanup-" + "a" * 32, "cleanupDigest": "b" * 64, "action": "delete-fast",
           "programBinding": [{"sha256": "c" * 64}, {"sha256": "d" * 64}],
           "entries": [{"relativePath": "out/file", "type": "file"}]}
events = []
class MemoryReceipt(io.StringIO):
    def fileno(self):
        return 1

written = MemoryReceipt()

class ReceiptFile:
    def __enter__(self):
        events.append("open")
        return written
    def __exit__(self, *args):
        return False

def child(*args, **kwargs):
    if "unknown" in sys.argv:
        events.append("child-unknown")
        raise OSError("fake result lost")
    events.append("child-exited")
    return types.SimpleNamespace(returncode=3, stdout=b"", stderr=b"")

stdout = types.SimpleNamespace(buffer=io.BytesIO())
stderr = types.SimpleNamespace(buffer=io.BytesIO())
import ntpath, posixpath
path_module = posixpath if posix else ntpath
def publish(*args):
    if "exists" in sys.argv:
        events.append("exists")
        raise FileExistsError("existing receipt wins")
    events.append("linked" if posix else "published")
def verify(*args):
    if "program-changed" in sys.argv:
        raise ValueError("RUNTIME_PROGRAM_CHANGED")

with patch.dict(run.__globals__, {"identity": lambda path: root if path == root["path"] else control, "verify_programs": verify}), \
     patch.object(os, "name", "posix" if posix else "nt"), patch.object(os, "path", path_module), \
     patch.object(path_module, "lexists", return_value=False), patch("subprocess.run", side_effect=child), \
     patch("builtins.open", return_value=ReceiptFile()), patch.object(os, "fsync"), \
     patch.object(os, "rename", side_effect=publish), patch.object(os, "link", side_effect=publish), \
     patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
    try:
        code = run(request)
    except OSError:
        code = None
print(json.dumps({"exitCode": code, "events": events, "receipt": json.loads(written.getvalue()) if written.getvalue() else None}))
