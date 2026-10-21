"""Trusted image agent: one model relay, one in-memory source-matched patch, no repository execution."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import runpy
import signal
import stat
import sys
import time

METHOD = "repository-single-turn-patch-v1"
HUNK = re.compile(r"@@ -(\d{1,6})(?:,(\d{1,6}))? \+(\d{1,6})(?:,(\d{1,6}))? @@(?: [^\n]{0,120})?\n\Z")


def unique(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError
        value[key] = item
    return value


def reject(_value):
    raise ValueError


def receive(prefix, maximum, seconds):
    path, ready = Path(f"/tmp/{prefix}.json"), Path(f"/tmp/{prefix}.ready")
    deadline = time.monotonic() + seconds
    while not ready.exists() and time.monotonic() < deadline:
        time.sleep(.05)
    marker = os.stat(ready, follow_symlinks=False)
    if not stat.S_ISREG(marker.st_mode) or marker.st_size != 0:
        raise ValueError
    ready.unlink()
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or not 1 <= metadata.st_size <= maximum:
            raise ValueError
        with os.fdopen(descriptor, "rb", closefd=False) as source:
            raw = source.read(maximum + 1)
        path.unlink()
        if len(raw) > maximum:
            raise ValueError
        return json.loads(raw, object_pairs_hook=unique, parse_constant=reject)
    finally:
        os.close(descriptor)


def apply_diff(source, diff, path):
    if (type(diff) is not str or len(diff.encode()) > 16384 or not diff.endswith("\n") or "\r" in diff
        or any(ord(char) < 32 and char not in "\n\t" or ord(char) == 127 for char in diff)):
        raise ValueError
    lines, original = diff.splitlines(keepends=True), source.splitlines(keepends=True)
    if lines[:2] != [f"--- a/{path}\n", f"+++ b/{path}\n"] or len(lines) > 1000:
        raise ValueError
    cursor, position, changed, result = 0, 2, 0, []
    while position < len(lines):
        match = HUNK.fullmatch(lines[position])
        if match is None:
            raise ValueError
        start, count, target, target_count = [int(value) if value is not None else 1 for value in match.groups()]
        index = start - int(count > 0)
        if not cursor <= index <= len(original) or index + count > len(original):
            raise ValueError
        result.extend(original[cursor:index])
        if target - int(target_count > 0) != len(result):
            raise ValueError
        cursor, removed, added = index, 0, 0
        position += 1
        while position < len(lines) and not lines[position].startswith("@@ "):
            line = lines[position]
            if line[:1] not in {" ", "+", "-"}:
                raise ValueError
            if line[0] in " -":
                if cursor >= len(original) or original[cursor] != line[1:]:
                    raise ValueError
                cursor += 1
                removed += 1
            if line[0] in " +":
                result.append(line[1:])
                added += 1
            changed += int(line[0] in "+-")
            position += 1
        if (removed, added) != (count, target_count):
            raise ValueError
    result.extend(original[cursor:])
    text = "".join(result)
    if not changed or text == source or len(text.encode()) > 32768:
        raise ValueError
    return hashlib.sha256(text.encode()).hexdigest()


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
    resource.setrlimit(resource.RLIMIT_AS, (268435456, 268435456))
    resource.setrlimit(resource.RLIMIT_FSIZE, (65536, 65536))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    signal.alarm(60)
    data = receive("request", 600000, 10)
    if (type(data) is not dict or set(data) != {"method", "nonce", "files", "context"} or data["method"] != METHOD
        or type(data["nonce"]) is not str or not re.fullmatch(r"[0-9a-f]{64}", data["nonce"])
        or type(data["files"]) is not list or len(data["files"]) != 1 or type(data["context"]) is not dict):
        raise ValueError
    # Only this immutable trusted image script is loaded, never a repository-controlled path.
    analyze = runpy.run_path("/app/analyze.py")
    analysis = analyze["code_observations"]({"method": analyze["CODE_METHOD"], "nonce": data["nonce"], "files": data["files"]})
    if analysis["coverage"]["parse_state"] != "parsed":
        raise ValueError
    file, context = data["files"][0], data["context"]
    raw = base64.b64decode(file["content_b64"], validate=True)
    if len(raw) > 16384:
        raise ValueError
    source = raw.decode("utf-8", errors="strict")
    if "\r" in source or source.startswith("\ufeff") or source and not source.endswith("\n"):
        raise ValueError
    if (set(context) != {"source_path", "source_sha256", "source", "instruction", "finding"}
        or context["source_path"] != file["name"] or context["source_sha256"] != file["sha256"] or context["source"] != source
        or type(context["instruction"]) is not str or not 1 <= len(context["instruction"].encode()) <= 1000
        or type(context["finding"]) is not dict or set(context["finding"]) != {"detector", "subject"}
        or any(type(context["finding"][key]) is not str or not 1 <= len(context["finding"][key].encode()) <= maximum
            for key, maximum in (("detector", 80), ("subject", 2048)))):
        raise ValueError
    request = json.dumps({"method": METHOD, "nonce": data["nonce"], "context": context}, separators=(",", ":"), allow_nan=False).encode()
    if len(request) > 65536:
        raise ValueError
    pending = Path("/tmp/model-request.pending")
    pending.write_bytes(request)
    pending.replace("/tmp/model-request.json")
    response = receive("model-response", 65536, 40)
    if (type(response) is not dict or set(response) != {"method", "nonce", "completion"}
        or response["method"] != METHOD or response["nonce"] != data["nonce"]
        or type(response["completion"]) is not dict or set(response["completion"]) != {"diff", "reason"}):
        raise ValueError
    patch = response["completion"]
    if type(patch["reason"]) is not str or not 1 <= len(patch["reason"].encode()) <= 500:
        raise ValueError
    digest = apply_diff(source, patch["diff"], file["name"])
    value = {"method": METHOD, "nonce": data["nonce"], "status": "succeeded", "analysis": analysis,
        "patch": {**patch, "result_sha256": digest, "context_matched": True, "checks": "unrun"}}
    encoded = json.dumps(value, separators=(",", ":"), allow_nan=False)
    if len(encoded.encode()) > 32768:
        raise ValueError
    print(encoded, flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print('{"status":"failed","error_category":"patch_agent_unavailable"}', flush=True)
        sys.exit(1)
