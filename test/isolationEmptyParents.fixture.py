"""Empty-parent deletion uses the real guards against an in-memory filesystem."""
import json, sys
import fastdelete_harness as H

tree = H.Tree()
tree.seed_base()
tree.add_dir(tree.root + "/clean_dir")
engine = H.build_engine(tree, sys.argv[1])
env = engine["main"].__globals__
env["current_cleanup_executors"] = lambda *args: []
env["read_control_json"] = lambda *args: None
root, identity = engine["root_guard"](tree.root)
refuse = H.make_refusal(engine)

def prepare(digit):
    batch = "clean_dir/job-" + digit * 48
    destination = batch + "/work_dirs/nested/result"
    request = {"destinations": [destination]}
    assert engine["inspect_isolation_parents"](root, identity, {**request, "forReplacement": True})["targets"] == []
    for relative in (batch, batch + "/work_dirs", batch + "/work_dirs/nested"):
        tree.add_dir(root + "/" + relative)
    preview = engine["inspect_isolation_parents"](root, identity, request)
    assert preview["eligible"] and len(preview["targets"]) == 3
    return {**request, "rootIdentity": identity, "parentConfirmations": 2, "entries": preview["targets"]}

def prune(request):
    return engine["prune_isolation_parents"](root, identity, request)

request = prepare("a")
refuse(lambda: prune({**request, "parentConfirmations": 1}), "CONFIRM_REQUIRED")
assert not tree.rmdired
assert prune(request)["receipt"]["emptyDirectoriesRemoved"] == 3
assert all(name.startswith("./") and "/" not in name[2:] for name, parent in tree.rmdired)
refuse(lambda: prune(request), "MISSING_TARGET")
assert root + "/clean_dir" in tree.entries
request = prepare("b")
tree.add_file(root + "/" + request["entries"][0]["relativePath"] + "/keep.txt", b"keep")
before = len(tree.rmdired)
refuse(lambda: prune(request), "EMPTY_ISOLATION_PARENT_NOT_EMPTY")
assert len(tree.rmdired) == before
request = prepare("c")
bad = {**request, "entries": [{**request["entries"][0], "inode": "wrong"}]}
refuse(lambda: prune(bad), "ENTRY_IDENTITY_CHANGED")
refuse(lambda: prune({**request, "entries": [{"relativePath": "clean_dir", "type": "directory"}]}), "EMPTY_ISOLATION_SCOPE_INVALID")
tree.fail_chdir = True
refuse(lambda: prune(request), "PARENT_CD_FAILED")
tree.fail_chdir = False
assert all(root + "/" + row["relativePath"] in tree.entries for row in request["entries"])
request = prepare("d")
tree.add_dir(root + "/" + request["entries"][-1]["relativePath"] + "/unapproved")
refuse(lambda: prune(request), "EMPTY_ISOLATION_PARENT_NOT_EMPTY")
print(json.dumps({"ok": True, "onlyEmptyDirectories": True, "legacySupported": True}))
