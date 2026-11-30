import ast
import io
import itertools
import json
import pathlib
import re
import sys
import types

source = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
tree = ast.parse(source)
names = {"AgentLifecycleError", "lifecycle_require_bind_auth", "lifecycle_window_evidence", "lifecycle_tmux_exact", "lifecycle_close_tmux", "lifecycle_control", "lifecycle_verify_launch_binding"}
nodes = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in names]
assert {node.name for node in nodes} == names
class FakeLock(io.StringIO):
    def fileno(self):
        return 7

scope = {"re": re, "os": types.SimpleNamespace(path=__import__("posixpath"), makedirs=lambda *a, **k: None,
    open=lambda *a, **k: 7, fdopen=lambda *a, **k: FakeLock(), environ={}, O_RDWR=2, O_CREAT=64, O_NOFOLLOW=0),
    "time": types.SimpleNamespace(monotonic=lambda counter=itertools.count(): next(counter), sleep=lambda _: None)}
exec(compile(ast.Module(body=nodes, type_ignores=[]), "lifecycle-functions", "exec"), scope)
Error = scope["AgentLifecycleError"]
close_tmux = scope["lifecycle_close_tmux"]
def raises(code, fn):
    try:
        fn()
    except Error as error:
        assert error.code == code, (code, error.code)
    else:
        raise AssertionError("missing " + code)

auth = scope["lifecycle_require_bind_auth"]
auth({"host": "127.0.0.1"}, {})
auth({"host": "2001:db8::5"}, {"agentToken": "secret"})
raises("AGENT_TOKEN_REQUIRED", lambda: auth({"host": "0.0.0.0"}, {}))

window = {"server": "31", "session": "user-worker-w-agent", "windowId": "@12", "windowName": "agent"}
exact = scope["lifecycle_tmux_exact"]
scope["lifecycle_tmux_run"] = lambda *a, **k: "31\tuser-worker-w-agent\t@12\tagent\n"
assert exact(window) == window
assert exact(dict(window, windowId="@13")) == {}
raises("AGENT_TMUX_WINDOW_CHANGED", lambda: exact(dict(window, server="32")))
scope["lifecycle_verify_launch_binding"]({"nonce": "n", "tmuxWindow": window}, "n", window)
raises("AGENT_TMUX_BINDING_UNVERIFIED", lambda: scope["lifecycle_verify_launch_binding"]({"nonce": "other", "tmuxWindow": window}, "n", window))
raises("AGENT_TMUX_BINDING_UNVERIFIED", lambda: scope["lifecycle_verify_launch_binding"]({"nonce": "n", "tmuxWindow": dict(window, windowId="@13")}, "n", window))
state = {"owner": {"projectDir": "/p"}, "record": {"tmuxWindow": window, "tmuxVerified": True}, "current": window, "closed": []}
scope.update(lifecycle_check_owner=lambda *a, **k: state["owner"], lifecycle_json=lambda *a: state["record"],
    lifecycle_tmux_window=lambda *a, **k: state["current"], lifecycle_tmux_exact=lambda expected: state["current"] if state["current"] and state["current"]["windowId"] == expected["windowId"] else {})
contract = {"stateDir": "/state", "installDir": "/install", "host": "127.0.0.1"}
evidence = scope["lifecycle_window_evidence"]({}, contract)
assert evidence["bound"] and evidence["window"] == window
state["current"] = dict(window, windowId="@13")
assert scope["lifecycle_window_evidence"]({}, contract)["window"] == {}
assert state["closed"] == []
state["current"] = window
state["record"] = {"tmuxWindow": window}
assert not scope["lifecycle_window_evidence"]({}, contract)["bound"]
state["record"] = {}
assert not scope["lifecycle_window_evidence"]({}, contract)["bound"]

fake_fcntl = types.SimpleNamespace(LOCK_EX=1, LOCK_NB=2, flock=lambda *a: None)
sys.modules["fcntl"] = fake_fcntl
scope.update(lifecycle_contract=lambda p: dict(contract, host=p.get("host", "127.0.0.1")),
    lifecycle_close_tmux=lambda params, selected: state["closed"].append(selected) or selected,
    lifecycle_files=lambda *a: {"cluster_agent.py": "a", "cluster_scheduler.py": "b"})
params = {"action": "stop"}
raises("AGENT_WINDOW_SELECTION_REQUIRED", lambda: scope["lifecycle_control"](params))
assert state["closed"] == []
assert scope["lifecycle_control"](dict(params, expectedWindow=dict(window, windowId="@13")))["status"] == "absent"
assert state["closed"] == []
assert scope["lifecycle_control"](dict(params, expectedWindow=window))["status"] == "stopped"
assert state["closed"] == [window]
state["closed"].clear()
state["record"] = {"tmuxWindow": dict(window, windowId="@13"), "tmuxVerified": True}
state["current"] = dict(window, windowId="@13")
raises("AGENT_TMUX_WINDOW_CHANGED", lambda: scope["lifecycle_control"](dict(params, action="restart", expectWindowAbsent=True)))
raises("AGENT_TMUX_WINDOW_CHANGED", lambda: scope["lifecycle_control"](dict(params, action="ensure", expectWindowAbsent=True)))
assert scope["lifecycle_control"](dict(params, expectedWindow=window))["status"] == "absent"
assert state["closed"] == []
state["current"] = window
raises("AGENT_TMUX_WINDOW_CHANGED", lambda: scope["lifecycle_control"](dict(params, expectedWindow=window)))
assert state["closed"] == []
state["record"] = {"tmuxWindow": window, "tmuxVerified": True}
assert scope["lifecycle_control"](dict(params, host="10.0.0.8"))["status"] == "stopped"
assert state["closed"] == [window]
state["closed"].clear()
raises("AGENT_TOKEN_REQUIRED", lambda: scope["lifecycle_control"](dict(params, action="restart", host="0.0.0.0")))
assert state["closed"] == []

calls = []
scope["lifecycle_tmux_exact"] = lambda expected: window
scope["lifecycle_tmux_run"] = lambda args, **kw: calls.append(args) or ""
assert close_tmux({}, window) == window
assert calls[0] == ["kill-window", "-t", "@12"]
assert calls[1][0] == "list-windows"
scope["lifecycle_tmux_run"] = lambda args, **kw: "@12\n" if args[0] == "list-windows" else ""
raises("AGENT_TMUX_STOP_UNCONFIRMED", lambda: close_tmux({}, window))
print(json.dumps({"ok": True}))
