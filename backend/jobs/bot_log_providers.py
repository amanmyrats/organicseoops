"""C15.2: Vercel, CloudFront and Fastly adapters for the D122 bot-log intake, next to the Cloudflare one.

Pure conversion, no storage. Each adapter turns the provider's export into the canonical rows `parse_bot_logs` accepts,
keeping only requests of the verified origin whose user agent claims a known AI agent. These providers give no bot score
or bot category in the fields read here, so the rule is the user-agent token only and no `provider_category` is set
(the summary is still v2 with the source label). Only the fields named in each `*_FIELDS` constant are read; client IP,
referrer, cookies, query strings and every other field are never looked at or kept. Errors are categorical (`BotLogError`).

The field names, timestamp units and the Fastly format string are RECALLED, NOT READ: the provider docs were not
readable in the runner, so they are PENDING CONFIRMATION (see TODO.md -> Live Verification) and each adapter accepts only
what it validates.
"""
from datetime import datetime, timezone
import json
import re
from urllib.parse import unquote, urlsplit

from .bot_log_cloudflare import MAX_RAW_ROWS, _AGENT_PATTERNS, _timestamp, convert as convert_cloudflare
from .bot_logs import BotLogError, MAX_LINE_BYTES, _json_object, _nonfinite, _safe_text

VERCEL = "vercel_log_drain"
CLOUDFRONT = "cloudfront_standard_logs"
FASTLY = "fastly_log_streaming"
VERCEL_FIELDS = ("proxy.timestamp", "proxy.host", "proxy.path", "proxy.userAgent", "proxy.statusCode")
CLOUDFRONT_FIELDS = ("date", "time", "cs(Host)", "cs-uri-stem", "sc-status", "cs(User-Agent)")
FASTLY_FIELDS = ("timestamp", "host", "url", "status", "user_agent")
# The line format to configure in a Fastly logging endpoint (PENDING CONFIRMATION: VCL escaping and `%{...}V` usage).
FASTLY_FORMAT = ('{"timestamp":"%{strftime(\\{"%Y-%m-%dT%H:%M:%SZ"\\}, time.start)}V","host":"%{json.escape(req.http.Host)}V",'
                 '"url":"%{json.escape(req.url.path)}V","status":%{resp.status}V,'
                 '"user_agent":"%{json.escape(req.http.User-Agent)}V"}')


def _loads(text):
    try:
        return json.loads(text, object_pairs_hook=_json_object, parse_constant=_nonfinite)
    except BotLogError:
        raise
    except (ValueError, TypeError, RecursionError):
        raise BotLogError("invalid_json") from None


def _objects(text):
    """JSON objects of an NDJSON body, or of one top-level JSON array (Vercel can send either)."""
    if text.lstrip().startswith("["):
        rows = _loads(text.strip())
        if type(rows) is not list:
            raise BotLogError("invalid_json")
        yield from rows
        return
    for line in text.split("\n"):
        if not line.strip():
            continue
        if len(line.encode()) > MAX_LINE_BYTES:
            raise BotLogError("line_limit")
        yield _loads(line)


def _status(value):
    """HTTP status as an int, or None for 0 and other values that are not a completed response."""
    if type(value) is str and re.fullmatch(r"[0-9]{1,3}", value):
        value = int(value)
    if type(value) is not int:
        raise BotLogError("invalid_request_fields")
    return value if 100 <= value <= 599 else None


def _epoch_milliseconds(value):
    if type(value) is not int or not 10 ** 11 <= value < 10 ** 14:
        raise BotLogError("invalid_timestamp")
    seconds, millis = divmod(value, 1000)
    try:
        return datetime.fromtimestamp(seconds, timezone.utc).replace(microsecond=millis * 1000).isoformat()
    except (ValueError, OverflowError, OSError):
        raise BotLogError("invalid_timestamp") from None


def _vercel_rows(text):
    for row in _objects(text):
        if type(row) is not dict:
            raise BotLogError("invalid_row_fields")
        proxy = row.get("proxy")
        if proxy is None:  # build, function and other non-edge-request log lines
            yield None
            continue
        if type(proxy) is not dict or not {"timestamp", "host", "path", "userAgent", "statusCode"} <= set(proxy):
            raise BotLogError("invalid_row_fields")
        agent = proxy["userAgent"]
        if type(agent) is list and all(type(part) is str for part in agent):
            agent = " ".join(agent)
        if type(agent) is not str or not _safe_text(proxy["host"], 253) or type(proxy["path"]) is not str:
            raise BotLogError("invalid_request_fields")
        yield (_epoch_milliseconds(proxy["timestamp"]), proxy["host"], proxy["path"], _status(proxy["statusCode"]), agent)


def _fastly_rows(text):
    for row in _objects(text):
        if type(row) is not dict or not set(FASTLY_FIELDS) <= set(row):
            raise BotLogError("invalid_row_fields")
        if (not _safe_text(row["host"], 253) or type(row["url"]) is not str or type(row["user_agent"]) is not str):
            raise BotLogError("invalid_request_fields")
        yield (_timestamp(row["timestamp"]), row["host"], row["url"], _status(row["status"]), row["user_agent"])


def _cloudfront_rows(text):
    """W3C tab-separated standard (legacy) log: `#Fields:` names the columns; the user agent is URL-encoded."""
    columns = None
    for line in text.split("\n"):
        line = line.rstrip("\r")
        if not line.strip():
            continue
        if len(line.encode()) > MAX_LINE_BYTES:
            raise BotLogError("line_limit")
        if line.startswith("#"):
            if line.startswith("#Fields:"):
                columns = line[len("#Fields:"):].split()
                if not set(CLOUDFRONT_FIELDS) <= set(columns) or len(set(columns)) != len(columns):
                    raise BotLogError("invalid_row_fields")
            continue
        parts = line.split("\t")
        if columns is None or len(parts) != len(columns):
            raise BotLogError("invalid_row_fields")
        row = dict(zip(columns, parts))
        stamp = f"{row['date']}T{row['time']}Z"
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", stamp):
            raise BotLogError("invalid_timestamp")
        agent = "" if row["cs(User-Agent)"] == "-" else unquote(row["cs(User-Agent)"])
        yield (_timestamp(stamp), unquote(row["cs(Host)"]), unquote(row["cs-uri-stem"]), _status(row["sc-status"]), agent)


ADAPTERS = {VERCEL: _vercel_rows, CLOUDFRONT: _cloudfront_rows, FASTLY: _fastly_rows}
FORMATS = ("cloudflare_logpush", *ADAPTERS)


def _convert(fmt, content, *, origin):
    if type(content) is not bytes or not content:
        raise BotLogError("invalid_upload_size")
    try:
        text = content.decode("utf-8", errors="strict")
        host = urlsplit(origin).netloc.lower()
    except (UnicodeDecodeError, ValueError):
        raise BotLogError("invalid_utf8") from None
    if not host:
        raise BotLogError("invalid_origin")
    lines, read, other_host, not_bot, not_request = [], 0, 0, 0, 0
    for item in ADAPTERS[fmt](text):
        read += 1
        if read > MAX_RAW_ROWS:
            raise BotLogError("row_limit")
        if item is None or item[3] is None:
            not_request += 1
            continue
        stamp, request_host, target, status, agent = item
        if not _safe_text(request_host, 253):
            raise BotLogError("invalid_request_fields")
        if request_host.lower() != host:
            other_host += 1
            continue
        # A user agent that is empty, too long or holds control characters can name no known AI agent.
        if not _safe_text(agent, 500) or not any(pattern.search(agent) for pattern in _AGENT_PATTERNS):
            not_bot += 1
            continue
        target = target.split("?")[0].split("#")[0]  # a query or fragment is never carried, not even transiently
        if (not _safe_text(target, 2048) or not target.startswith("/") or target.startswith("//") or "\\" in target):
            raise BotLogError("invalid_request_fields")
        lines.append(json.dumps({"timestamp": stamp, "origin": origin, "target": target, "status": status,
                                 "user_agent": agent}, allow_nan=False))
    if not read:
        raise BotLogError("empty_log")
    if not lines:
        raise BotLogError("no_bot_requests")
    report = {"format": fmt, "rows_read": read, "rows_kept": len(lines), "dropped_not_bot": not_bot,
              "dropped_other_host": other_host, "dropped_not_request": not_request, "mapping": "pending_confirmation"}
    return ("\n".join(lines)).encode(), report


def convert(fmt, content, *, origin):
    """Returns (canonical JSONL bytes, report) for any supported adapter format; BotLogError for a bad input."""
    if fmt == "cloudflare_logpush":
        return convert_cloudflare(content, origin=origin)
    if fmt not in ADAPTERS:
        raise BotLogError("invalid_source")
    return _convert(fmt, content, origin=origin)
