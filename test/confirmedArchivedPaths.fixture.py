"""Exercise confirmed archive paths against a fake filesystem only."""
import json
import sys

import fastdelete_harness as harness

root = "/srv/proj"
relative = "clean_dir/job-" + "a" * 48 + "/result.bin"
answers = []
for old_state in (None, "deleted", "damaged"):
    tree = harness.Tree(root)
    tree.seed_base()
    tree.add_dir(root + "/clean_dir")
    tree.add_dir(root + "/clean_dir/job-" + "a" * 48)
    tree.add_file(root + "/" + relative, b"new confirmed content")
    engine = harness.build_engine(tree, sys.argv[1])
    namespace = engine["delete_fast"].__globals__
    namespace["cleanup_node_identity"] = lambda: {"bootId": "00000000-0000-0000-0000-000000000001", "user": "0"}
    namespace["cleanup_control_root"] = lambda request, target_root, rels: (target_root, target_root)
    def old_record(_control, _relative):
        if old_state == "damaged":
            raise engine["GuardError"]("CLEANUP_CONTROL_CHANGED")
        return {"state": old_state} if old_state else None
    namespace["isolation_state"] = old_record
    namespace["tracked_dirty"] = lambda *_args: None
    namespace["mount_points"] = lambda: set()
    verified_root, identity = engine["root_guard"](root)
    preview = engine["batch_inspect"](verified_root, identity, {"authorizationMode": "confirmed_paths",
        "operationId": "op", "targets": [{"relativePath": relative, "type": "file"}]})["targets"][0]
    if old_state == "damaged":
        assert preview["isolationHintError"] == "CLEANUP_CONTROL_CHANGED"
    entry = {key: preview[key] for key in ("relativePath", "type", "device", "inode", "size", "mtime", "fingerprint", "inventory")}
    result = engine["delete_fast"](verified_root, identity, {"rootIdentity": identity, "operationId": "op",
        "authorizationMode": "confirmed_paths", "entries": [entry]})
    answers.append(result["ok"] and root + "/" + relative not in tree.entries and tree.controls == []
                   and tree.removed == [("./result.bin", root + "/clean_dir/job-" + "a" * 48)])
print(json.dumps({"unregistered": answers[0], "recreated": answers[1], "damaged": answers[2]}))
