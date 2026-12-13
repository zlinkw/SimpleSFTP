"""Exercise both managed launchers with a virtual POSIX tree and no real tmux."""
import hashlib
import json
import posixpath
import shlex
import stat
import sys
from types import SimpleNamespace

import fastdelete_harness as H

root = "/srv/isolated project"
state = root + "/.simple-agent-state"
control = root + "/control"
tree = H.Tree(root)
tree.seed_base()
for directory in (root, state, state + "/home", state + "/tmp"):
    tree.add_dir(directory)
    tree.entries[directory][1].st_mode = stat.S_IFDIR | 0o700
for directory in ("/srv/other", control, control + "/clean_dir", control + "/clean_dir/.operations",
                  control + "/clean_dir/.operations/managed"):
    tree.add_dir(directory)
tree.add_file("/proc/self/mountinfo", b"")
engine = H.build_engine(tree, sys.argv[1])
g = engine["managed_start"].__globals__
g["socket"] = SimpleNamespace(gethostname=lambda: "测试节点")
g["cleanup_control_root"] = engine["cleanup_control_root"]
g["os"].path.splitdrive = posixpath.splitdrive
mounts = set()
g["mount_points"] = lambda: mounts
sys.modules["pwd"] = SimpleNamespace(getpwuid=lambda uid: SimpleNamespace(pw_dir="/account"))
refuse = H.make_refusal(engine)
env = g["os"].environ
marker = "SIMPLE_EXPERIMENT_ISOLATED_PROJECT"
project = {"root": root, "rootIdentity": g["root_guard"](root)[1],
           "controlRootIdentity": g["root_guard"](control)[1]}
g["check_isolated_cleanup"](project)
assert g["cleanup_pane_command"](root, "echo ok") == ["bash", "-c", "echo ok"]
env.update(HOME=state + "/home", TMPDIR=state + "/tmp", BASH_ENV="/account/hook", ENV="/account/hook")
env[marker] = root
g["check_isolated_cleanup"](project)
for name, value in ((marker, ""), (marker, root + "/"), ("HOME", "/account"), ("TMPDIR", "/tmp")):
    before, env[name] = env[name], value
    refuse(lambda: g["check_isolated_cleanup"](project), "CLEANUP_ISOLATED_PROJECT_INVALID")
    env[name] = before
info = tree.entries[state + "/home"][1]
for attr, bad in (("st_uid", 5), ("st_mode", stat.S_IFDIR | 0o755), ("st_mode", stat.S_IFLNK | 0o700)):
    old = getattr(info, attr)
    setattr(info, attr, bad)
    refuse(lambda: g["check_isolated_cleanup"](project), "CLEANUP_ISOLATED_DIRECTORY_INVALID")
    setattr(info, attr, old)
mounts.add(control)
refuse(lambda: g["check_isolated_cleanup"](project), "MOUNT_ESCAPE")
mounts.clear()
outside = {**project, "controlRootIdentity": g["root_guard"]("/srv/other")[1]}
refuse(lambda: g["cleanup_control_root"](outside, root, ["out"]), "CONTROL_ROOT_INVALID")
refuse(lambda: g["cleanup_control_root"](project, root, [".simple-agent-state"]), "PROTECTED_PATH")
assert g["cleanup_control_root"](project, root, ["out"]) == (control, root)

session = g["isolated_cleanup_session"](root)
owner = root
calls = []
known = False
pane = "%33"
binding = {}


def has_session(args, **kwargs):
    assert args == ["tmux", "has-session", "-t", "=" + session]
    return SimpleNamespace(returncode=0 if known else 1)


def tmux(args):
    global known
    calls.append(args)
    if args[0] == "list-panes":
        return ""
    if args[0] == "new-session":
        known = True
    elif args[0] == "show-options":
        assert args == ["show-options", "-v", "-t", "=" + session + ":", "@sftp_isolated_root"]
        assert binding["@sftp_isolated_root"] == root
        return owner
    elif args[0] == "new-window":
        assert args[args.index("-t") + 1] == "=" + session + ":"
        return pane
    elif args[0] == "set-option":
        if args[-2] == "@sftp_isolated_root":
            assert args == ["set-option", "-t", "=" + session + ":", "@sftp_isolated_root", root]
        binding[args[-2]] = args[-1]
    elif args[0] == "display-message":
        values = {**binding, "socket_path": "/tmp/tmux-0/default", "session_name": session, "pane_id": pane,
                  "window_id": "@9", "pane_dead": "1", "@sftp_isolated_root": owner}
        return "\t".join(values[field[2:-1]] for field in args[-1].split("\t"))
    else:
        assert args[0] == "respawn-pane", args
    return ""


g["subprocess"] = SimpleNamespace(run=has_session)
g["managed_tmux"] = tmux
body = b"program"
managed = control + "/clean_dir/.operations/managed/"
g["__file__"] = managed + "runtime-" + hashlib.sha256(body).hexdigest() + ".py"
tree.add_file(g["__file__"], body)
tree.add_file(managed + "guard.py", b"guard")


def pinned_guard(request):
    assert request["root"] == control and request["runtimeSource"] == "guard"
    return {"programRelativePath": "clean_dir/.operations/managed/guard.py"}


g["runtime_prepare"] = pinned_guard
base = {**project, "operationId": "op", "cleanupInstanceId": "1" * 32, "admissionScript": "guard",
        "admissionSha256": hashlib.sha256(b"guard").hexdigest()}
ordinary = {**base, "cleanupAction": "isolate", "target": {"relativePath": "out", "fingerprint": "a",
                                                          "destination": "clean_dir/out"}}
key = g["managed_key"](ordinary)
inner = {**project, "operationId": "op", "action": "isolate", "target": ordinary["target"], "managedInner": True}
tree.add_file(managed + key + ".json", json.dumps(inner, ensure_ascii=False, sort_keys=True).encode("utf-8"))
proof = {"state": "pending"}
g["managed_observe"] = lambda request: proof
assert g["managed_start"](ordinary)["state"] == "requested"
env["TMUX_PANE"] = pane
g["check_isolated_cleanup"](inner)
proof["executor"] = {"windowId": "@9", "paneId": pane, "dead": True}
assert g["managed_start"](ordinary)["state"] == "requested"
fast = {**base, "entries": [{"relativePath": "out", "type": "file", "device": "7", "inode": "3"}]}
assert g["managed_fast_start"](fast)["state"] == "requested"
g["check_isolated_cleanup"]({**fast, "managedInner": True, "action": "delete-fast"})
refuse(lambda: g["check_isolated_cleanup"](inner), "CLEANUP_WINDOW_BINDING_UNVERIFIED")
owner = "/srv/other"
refuse(lambda: g["cleanup_session"](root, "ordinary"), "CLEANUP_WINDOW_BINDING_UNVERIFIED")
refuse(lambda: g["check_isolated_pane"](root, pane), "CLEANUP_WINDOW_BINDING_UNVERIFIED")

launches = [args for args in calls if args[0] in ("new-session", "new-window", "respawn-pane")]
assert [args[0] for args in launches] == ["new-session", "new-window", "respawn-pane", "new-window"]
for args in launches:
    assert args[args.index("-c") + 1] == root
    assert args[-8:-1] == ["/usr/bin/env", "-u", "BASH_ENV", "-u", "ENV", "/bin/sh", "-c"]
    words = shlex.split(args[-1])
    assert words[:5] == ["exec", "/usr/bin/env", "-i", "TMUX=$TMUX", "TMUX_PANE=$TMUX_PANE"]
    assert "HOME=" + env["HOME"] in words and marker + "=" + root in words
    assert all(name + "=" + env["TMPDIR"] in words for name in ("TMPDIR", "TMP", "TEMP"))
    assert "/account/hook" not in args[-1]
    shell = words[words.index("/bin/bash"):]
    assert shell[:3] == ["/bin/bash", "--noprofile", "--norc"]
    if args[0] != "new-session":
        assert shell[3] == "-c" and "guard.py" in shell[4]
assert not tree.removed and not tree.renamed and not tree.rmdired
print("ok")
