"""Trusted materialization, then replace this process with one explicitly selected untrusted check script."""
import base64
import hashlib
import os
from pathlib import Path
import re
import resource
import runpy
import sys

METHOD = "repository-python-check-script-v1"
BOOT = "import runpy,sys; sys.path.insert(0, '/tmp/repository'); runpy.run_path(sys.argv[1], run_name='__main__')"


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
    resource.setrlimit(resource.RLIMIT_AS, (268435456, 268435456))
    resource.setrlimit(resource.RLIMIT_FSIZE, (65536, 65536))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    receive = runpy.run_path("/app/agent.py")["receive"]
    data = receive("request", 600000, 10)
    if (type(data) is not dict or set(data) != {"method", "nonce", "files", "check_path"}
        or data["method"] != METHOD or type(data["nonce"]) is not str or not re.fullmatch(r"[0-9a-f]{64}", data["nonce"])
        or type(data["files"]) is not list or not 2 <= len(data["files"]) <= 8
        or type(data["check_path"]) is not str):
        raise ValueError
    root, seen, total = Path("/tmp/repository"), set(), 0
    root.mkdir(mode=0o700)
    for row in data["files"]:
        if type(row) is not dict or set(row) != {"name", "content_b64", "sha256"}:
            raise ValueError
        name = row["name"]
        if (type(name) is not str or not 1 <= len(name) <= 240 or not name.endswith(".py") or len(name.split("/")) > 6
            or any(not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,59}", part) for part in name.split("/"))
            or name in seen or type(row["content_b64"]) is not str or len(row["content_b64"]) > 90000):
            raise ValueError
        raw = base64.b64decode(row["content_b64"], validate=True)
        total += len(raw)
        if len(raw) > 65536 or total > 262144 or hashlib.sha256(raw).hexdigest() != row["sha256"]:
            raise ValueError
        raw.decode("utf-8", errors="strict")
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with path.open("xb") as destination:
            destination.write(raw)
        seen.add(name)
    if data["check_path"] not in seen:
        raise ValueError
    os.chdir(root)
    # The controller observes container exit; repository stdout is never a trusted result protocol.
    os.execve(sys.executable, [sys.executable, "-I", "-B", "-c", BOOT, str(root / data["check_path"])],
        {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/tmp", "LANG": "C.UTF-8"})


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(125)
