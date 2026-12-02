"""Exercise archive name validation against virtual remote directory entries."""
import base64
import os
import io
import posixpath
import sys
import tarfile  # Load before replacing the path adapter for this isolated fixture.
from types import SimpleNamespace

script = base64.b64decode(sys.argv[1])
mode = sys.argv[2]
names = ["bad:name.csv"] if mode == "invalid" else ["A.csv", "a.csv"]
os.path = posixpath
os.sep = "/"
os.path.realpath = posixpath.normpath
os.path.islink = lambda value: False
virtual_files = {posixpath.join("/virtual", name) for name in names}
os.path.isfile = lambda value: value in virtual_files
os.path.isdir = lambda value: value == "/virtual"
os.path.getsize = lambda value: 1 if value in virtual_files else (_ for _ in ()).throw(AssertionError(value))
def walk(value, followlinks=False):
    assert value == "/virtual" and followlinks is False
    return [("/virtual", [], names)]
os.walk = walk
output = io.BytesIO()
original_stdout = sys.stdout
sys.stdout = SimpleNamespace(buffer=output)
try:
    exec(compile(script, "scoped_archive_windows_fixture", "exec"))
except ValueError as error:
    expected = "远端名称无法在 Windows 本机保存" if mode == "invalid" else "远端名称在 Windows 本机冲突"
    assert expected in str(error), str(error)
    for name in names:
        assert name in str(error), str(error)
    assert output.getvalue() == b"", "archive emitted bytes before validation"
else:
    raise AssertionError("archive unexpectedly accepted the unsupported name")
finally:
    sys.stdout = original_stdout
sys.__stdout__.buffer.write(b"expected rejection; no archive bytes\n")
