"""Use this file as the single input for each remote hash mode."""
import io
import json
import os
import sqlite3
import sys


def reject_cache(*args, **kwargs):
    raise AssertionError("isolated hash attempted a persistent cache operation")


scripts = json.load(sys.stdin)
root, name = os.path.split(os.path.abspath(__file__))
os.makedirs = sqlite3.connect = reject_cache
for script, args in zip(scripts, [
    [".", "1", "@stdin"],
    ["0", "0"],
    [name, "0", "1", "0", "0"],
]):
    sys.argv = ["inventory", root, *args]
    sys.stdin = io.TextIOWrapper(io.BytesIO(name.encode("utf-8") + b"\0"), encoding="utf-8")
    exec(compile(script, "<inventory>", "exec"), {})
