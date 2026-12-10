"""Wait for one local cleanup executor and publish its exact exit fact."""
import hashlib
import json
import os
import re
import socket
import stat
import subprocess
import sys
import uuid

PINNED_BOOTSTRAP = ("import hashlib,sys; p=sys.argv[1]; b=open(p,'rb').read(); "
                    "hashlib.sha256(b).hexdigest()!=sys.argv[2] and sys.exit('RUNTIME_PROGRAM_CHANGED'); "
                    "exec(compile(b,p,'exec'),{'__file__':p,'__name__':'__main__'})")


def identity(raw):
    if not isinstance(raw, str) or not os.path.isabs(raw):
        raise ValueError("ROOT_IDENTITY_CHANGED")
    root = os.path.abspath(raw)
    cursor = root
    while cursor != os.path.dirname(cursor):
        info = os.lstat(cursor)
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 1024:
            raise ValueError("LINK_OR_REPARSE_POINT")
        cursor = os.path.dirname(cursor)
    if os.path.normcase(os.path.realpath(root)) != os.path.normcase(root):
        raise ValueError("ROOT_IDENTITY_CHANGED")
    info = os.stat(root)
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError("ROOT_IDENTITY_CHANGED")
    return {"path": os.path.realpath(root), "device": str(info.st_dev), "inode": str(info.st_ino),
            "machine": socket.gethostname(), "user": str(os.getuid()) if hasattr(os, "getuid") else os.environ.get("USERNAME", "")}


def verify_programs(expected_programs, program):
    if not isinstance(expected_programs, list) or len(expected_programs) != 2:
        raise ValueError("RUNTIME_PROGRAM_REQUIRED")
    for expected, candidate in zip(expected_programs, (os.path.abspath(__file__), program)):
        info = os.lstat(candidate)
        # Node/libuv exposes VolumeSerialNumber.LowPart on Windows. Only this
        # Node-to-Python program binding uses it; target identities stay full.
        device = str(info.st_dev & 0xffffffff) if os.name == "nt" else str(info.st_dev)
        if not isinstance(expected, dict) or not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) \
                or getattr(info, "st_file_attributes", 0) & 1024 or os.path.normcase(os.path.realpath(candidate)) != os.path.normcase(candidate) \
                or os.path.normcase(str(expected.get("path", ""))) != os.path.normcase(candidate) \
                or device != expected.get("device") or str(info.st_ino) != expected.get("inode"):
            raise ValueError("RUNTIME_PROGRAM_CHANGED")
        with open(candidate, "rb") as stream:
            if hashlib.sha256(stream.read()).hexdigest() != expected.get("sha256"):
                raise ValueError("RUNTIME_PROGRAM_CHANGED")


def run(request):
    operation = request.get("operationId")
    digest = request.get("cleanupDigest")
    if not re.fullmatch(r"cleanup-[a-f0-9]{32}", str(operation or "")) or not re.fullmatch(r"[a-f0-9]{64}", str(digest or "")):
        raise ValueError("CLEANUP_IDENTITY_INVALID")
    if request.get("action") not in ("delete-fast", "prune-isolation-parents"):
        raise ValueError("INVALID_ACTION")
    review = request.get("reviewInstance")
    if review is not None and (not isinstance(review, str) or not re.fullmatch(r"[a-f0-9]{48}", review)):
        raise ValueError("CONFIRM_REQUIRED")
    root = request.get("rootIdentity")
    control = request.get("controlRootIdentity")
    if not isinstance(root, dict) or identity(root.get("path")) != root:
        raise ValueError("ROOT_IDENTITY_CHANGED")
    if not isinstance(control, dict) or identity(control.get("path")) != control:
        raise ValueError("CONTROL_ROOT_CHANGED")
    if os.path.normcase(os.path.abspath(request.get("root", ""))) != os.path.normcase(root["path"]):
        raise ValueError("ROOT_IDENTITY_CHANGED")
    entries = request.get("entries")
    if not isinstance(entries, list) or not entries:
        raise ValueError("FAST_BATCH_INVALID")
    for entry in entries:
        relative = entry.get("relativePath") if isinstance(entry, dict) else None
        if not isinstance(relative, str) or not relative or any(part in ("", ".", "..") for part in relative.split("/")) or "\\" in relative:
            raise ValueError("UNSAFE_PATH")
        target = os.path.normcase(os.path.join(root["path"], *relative.split("/")))
        control_path = os.path.normcase(control["path"])
        if os.path.splitdrive(target)[0] == os.path.splitdrive(control_path)[0] and os.path.commonpath((target, control_path)) in (target, control_path):
            raise ValueError("CONTROL_SCOPE_OVERLAP")
    marker = os.path.join(control["path"], operation + ("." + review if review else "") + ".exit.json")
    if os.path.lexists(marker):
        raise ValueError("CLEANUP_ALREADY_RECORDED")
    program = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cleanup-files.py")
    program_binding = request.get("programBinding")
    not_started = False
    try:
        verify_programs(program_binding, program)
    except (OSError, ValueError) as error:
        # The child has not been launched. Publish this exact failure so a
        # reload cannot turn a rejected program binding into an unknown run.
        not_started = True
        result = subprocess.CompletedProcess([], 1, b"", (type(error).__name__ + ": " + str(error)).encode("utf-8"))
    if not not_started:
        request = dict(request)
        request.pop("cleanupDigest", None)
        request.pop("programBinding", None)
        request["managedInner"] = True
        result = subprocess.run([sys.executable, "-B", "-X", "utf8", "-c", PINNED_BOOTSTRAP, program, program_binding[1]["sha256"]], input=json.dumps(request, ensure_ascii=False).encode("utf-8"),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    # Do not publish a receipt if the control root was replaced while the child ran.
    if identity(control["path"]) != control:
        raise ValueError("CONTROL_ROOT_CHANGED")
    receipt = {"schemaVersion": 1, "operationId": operation, "digest": digest, "rootIdentity": root,
               "controlRootIdentity": control, "action": request["action"], "exitCode": result.returncode}
    if not_started:
        receipt["notStarted"] = True
    if review:
        receipt["reviewInstance"] = review
    temporary = os.path.join(control["path"], "." + operation + "." + uuid.uuid4().hex + ".tmp")
    with open(temporary, "x", encoding="utf-8", newline="\n") as stream:
        json.dump(receipt, stream, ensure_ascii=False, separators=(",", ":"))
        stream.flush()
        os.fsync(stream.fileno())
    if os.name == "nt":
        # Windows rename is atomic and fails if the destination exists.
        os.rename(temporary, marker)
    else:
        # POSIX rename would replace an existing receipt. Publish without
        # overwrite and retain the source temp, even when the link fails.
        os.link(temporary, marker)
    sys.stdout.buffer.write(result.stdout)
    sys.stderr.buffer.write(result.stderr)
    return result.returncode


if __name__ == "__main__":
    try:
        sys.exit(run(json.load(sys.stdin)))
    except Exception as error:
        sys.stderr.write(type(error).__name__ + ": " + str(error))
        sys.exit(1)
