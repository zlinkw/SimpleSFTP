"""Ordinary subtree cleanup protects nested Git and clean_dir descendants. All deletion uses FakeOS."""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fastdelete_harness as H

ROOT = "/srv/proj"
tree = H.Tree(ROOT)
tree.seed_base()
tree.add_dir(ROOT + "/.git")
tree.add_file(ROOT + "/.git/config", b"main repository must survive")
tree.add_dir(ROOT + "/repos")
tree.add_dir(ROOT + "/repos/cpsc")
tree.add_dir(ROOT + "/repos/cpsc/.git")
tree.add_file(ROOT + "/repos/cpsc/.git/config", b"nested repository metadata")
tree.add_file(ROOT + "/repos/cpsc/train.py", b"nested source")
tree.add_dir(ROOT + "/repos/cpsc/work_dirs")
tree.add_file(ROOT + "/repos/cpsc/work_dirs/latest.bin", b"nested result")
tree.add_dir(ROOT + "/jobs")
tree.add_dir(ROOT + "/jobs/run")
tree.add_file(ROOT + "/jobs/run/result.bin", b"job result")
tree.add_dir(ROOT + "/jobs/run/clean_dir")
tree.add_file(ROOT + "/jobs/run/clean_dir/keep.txt", b"protected archive child")
tree.add_dir(ROOT + "/clean_dir")
engine = H.build_engine(tree, sys.argv[1])


def refusal(call, code):
    try:
        call()
    except engine["GuardError"] as error:
        assert error.code == code, (error.code, code)
        return error
    raise AssertionError("expected GuardError " + code)


root, identity = engine["root_guard"](ROOT)


def fast(rel, expected_type, operation="fixture-subtree"):
    insp = engine["batch_inspect"](root, identity, {"authorizationMode": "confirmed_paths",
                                                    "operationId": operation,
                                                    "targets": [{"relativePath": rel, "type": expected_type}]})
    row = insp["targets"][0]
    entry = dict(row)
    if row.get("isolationName"):
        entry["isolationName"] = row["isolationName"]
    return entry


def execute(entries, operation="fixture-subtree"):
    return engine["delete_fast"](root, identity, {"rootIdentity": identity, "operationId": operation,
                                                  "authorizationMode": "confirmed_paths", "entries": entries})


guards = True
# Directly nominating the main repository or unsafe paths stays refused.
guards &= refusal(lambda: fast(".git", "directory"), "PROTECTED_PATH").code == "PROTECTED_PATH"
unsafe = {"relativePath": "../outside", "type": "directory", "device": "7", "inode": "1", "size": 0, "mtime": "0"}
guards &= refusal(lambda: execute([unsafe]), "UNSAFE_PATH").code == "UNSAFE_PATH"
# The legacy confirmed delete route is retired, never a silent fallback.
guards &= refusal(lambda: engine["main"]({"root": ROOT, "action": "delete",
                                          "target": {"relativePath": "repos/cpsc", "type": "directory",
                                                     "authorizationMode": "confirmed_paths"}}),
                  "UPDATE_REQUIRED").code == "UPDATE_REQUIRED"

# Ordinary subtree cleanup refuses nested Git metadata.
refusal(lambda: fast("repos/cpsc", "directory"), "PROTECTED_DESCENDANT")
nested_git_protected = ROOT + "/repos/cpsc/.git/config" in tree.entries and tree.removed == []
main_git_protected = tree.entries[ROOT + "/.git/config"][2] == b"main repository must survive"

# A protected clean_dir descendant is rejected before any mutation.
removed_before = len(tree.removed)
refusal(lambda: fast("jobs/run", "directory", operation="fixture-protected"), "PROTECTED_DESCENDANT")
guards &= ROOT + "/jobs/run/clean_dir/keep.txt" in tree.entries
guards &= len(tree.removed) == removed_before
print(json.dumps({"ok": True, "nestedGitProtected": bool(nested_git_protected),
                  "mainGitProtected": bool(main_git_protected), "guardsRetained": bool(guards),
                  "mockedDeletion": True}))
