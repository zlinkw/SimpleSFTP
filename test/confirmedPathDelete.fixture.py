"""Confirmed exact-path guards reject changed content and unsafe paths. All deletion uses FakeOS."""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fastdelete_harness as H

ROOT = "/srv/proj"
engine_path = sys.argv[1]
tree = H.Tree(ROOT)
tree.seed_base()
tree.add_dir(ROOT + "/output")
tree.add_file(ROOT + "/output/job.txt", b"fixture only")
tree.add_link(ROOT + "/output/link", ROOT + "/output/job.txt")
tree.add_dir(ROOT + "/clean_dir")
engine = H.build_engine(tree, engine_path)
refusal = H.make_refusal(engine)


def stale(*args, **kwargs):
    raise engine["GuardError"]("STALE_METADATA_GATE")


for name in ("open_handles", "managed_active"):
    engine["delete_fast"].__globals__[name] = stale

root, identity = engine["root_guard"](ROOT)


def fast(entries):
    return engine["delete_fast"](root, identity, {"rootIdentity": identity, "operationId": "confirmed-fixture",
                                                  "authorizationMode": "confirmed_paths", "entries": entries})


def entry(rel, expected_type):
    return {"relativePath": rel, "type": expected_type, **tree.identity(ROOT + "/" + rel), "size": 0, "mtime": "0"}


unsafe = {"relativePath": "../outside", "type": "file", "device": "7", "inode": "1", "size": 0, "mtime": "0"}
guards = True
guards &= refusal(lambda: fast([unsafe]), "UNSAFE_PATH").code == "UNSAFE_PATH"
guards &= refusal(lambda: fast([entry("output/job.txt", "directory")]), "TYPE_CHANGED").code == "TYPE_CHANGED"
guards &= refusal(lambda: fast([entry("output/link", "file")]), "LINK_OR_REPARSE_POINT").code == "LINK_OR_REPARSE_POINT"
guards &= tree.removed == []

# Legacy confirmed routes are retired fail-closed, never a silent fallback.
guards &= refusal(lambda: engine["main"]({"root": ROOT, "action": "delete",
                                          "target": {"relativePath": "output/job.txt", "type": "file",
                                                     "authorizationMode": "confirmed_paths"}}),
                  "UPDATE_REQUIRED").code == "UPDATE_REQUIRED"
guards &= refusal(lambda: engine["main"]({"root": ROOT, "action": "move",
                                          "target": {"relativePath": "output/job.txt", "type": "file",
                                                     "authorizationMode": "confirmed_paths",
                                                     "destination": "clean_dir/output/job.txt"}}),
                  "INVALID_AUTHORIZATION_MODE").code == "INVALID_AUTHORIZATION_MODE"
guards &= refusal(lambda: engine["main"]({"root": ROOT, "action": "managed-start", "cleanupAction": "delete",
                                          "target": {"relativePath": "output/job.txt", "type": "file",
                                                     "authorizationMode": "confirmed_paths",
                                                     "destination": "clean_dir/output/job.txt"}}),
                  "UPDATE_REQUIRED").code == "UPDATE_REQUIRED"
guards &= tree.removed == [] and tree.renamed == [] and tree.controls == []

# Content changes invalidate the confirmed snapshot.
row = engine["batch_inspect"](root, identity, {"authorizationMode": "confirmed_paths",
    "operationId": "confirmed-fixture", "targets": [{"relativePath": "output/job.txt", "type": "file"}]})["targets"][0]
original = tree.entries[ROOT + "/output/job.txt"]
tree.entries[ROOT + "/output/job.txt"] = ("f", original[1], b"changed after preview")
refusal(lambda: fast([row]), "ENTRY_IDENTITY_CHANGED")
assert tree.removed == []
tree.entries[ROOT + "/output/job.txt"] = original
receipt = fast([row])
exact_path_deleted = receipt["ok"] and ROOT + "/output/job.txt" not in tree.entries
print(json.dumps({"ok": True, "exactPathDeleted": bool(exact_path_deleted), "guardsRetained": bool(guards)}))
