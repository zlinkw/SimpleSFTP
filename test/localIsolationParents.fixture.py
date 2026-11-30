"""Read the real parent-prune function and exercise admission with fake state."""
import ast
import json
import os
import sys
import types

source = os.path.join(os.path.dirname(__file__), "..", "cleanup-files.py")
with open(source, encoding="utf-8") as stream:
    tree = ast.parse(stream.read(), filename=source)
mode = sys.argv[1] if len(sys.argv) > 1 else "prune"
name = "inspect_isolation_parents" if mode == "inspect" else "parent_cd" if mode == "parent" else "prune_isolation_parents"
function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == name)
module = ast.fix_missing_locations(ast.Module(body=[function], type_ignores=[]))
fake_os = types.SimpleNamespace(name="nt", environ={})
if mode == "parent":
    import ntpath
    fake_os.path = types.SimpleNamespace(realpath=lambda value: value, normcase=ntpath.normcase, basename=ntpath.basename)
    fake_os.chdir = lambda _value: None
    fake_os.getcwd = lambda: "c:\\safe\\folder"
    scope = {"os": fake_os, "checked_parent": lambda *_args: "C:\\SAFE\\FOLDER",
             "deny": lambda code, *args: (_ for _ in ()).throw(ValueError(code))}
    exec(compile(module, source, "exec"), scope)
    print(json.dumps({"child": scope[name]("C:\\SAFE", "C:\\SAFE\\FOLDER\\file.txt")}))
    sys.exit(0)
future_path = "clean_dir/job-" + "a" * 48
scope = {"os": fake_os, "isolation_parent_paths": lambda destinations: [future_path],
         "cleanup_control_root": lambda *args: ("control", None), "path_guard": lambda root, path, *args: path,
         "observed_path_exists": lambda path: False, "current_cleanup_executors": lambda *args: [],
         "cleanup_node_identity": lambda: {"bootId": "fake"},
         "FAST_MUTATION_FACTS": {}, "deny": lambda code, *args: (_ for _ in ()).throw(ValueError(code))}
exec(compile(module, source, "exec"), scope)
identity = {"path": "root"}
request = {"rootIdentity": identity, "parentConfirmations": 2, "operationId": "op", "managedInner": True,
           "destinations": ["clean_dir/job-" + "a" * 48 + "/file"], "entries": []}
if mode == "inspect":
    request["forReplacement"] = True
    print(json.dumps(scope[name]("root", identity, request)))
elif mode == "future":
    request["entries"] = [{"relativePath": future_path, "type": "directory", "future": True}]
    try:
        scope["prune_isolation_parents"]("root", identity, request)
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
else:
    print(json.dumps(scope["prune_isolation_parents"]("root", identity, request)))
