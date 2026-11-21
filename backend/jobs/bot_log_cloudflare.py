"""C15.1a: Cloudflare Logpush `http_requests` adapter for the existing D122 bot-log intake.

Pure conversion, no storage. Turns Logpush NDJSON into the canonical rows `parse_bot_logs` accepts, keeping only bot
requests for the verified origin. The Cloudflare field names and the bot rule are PENDING CONFIRMATION: the provider docs
were not readable in the runner, so only fields validated here are accepted (see TODO.md -> Live Verification).
Never reads client IP, referrer, cookies or any field not listed in FIELDS. Errors are categorical (`BotLogError`).
"""
from datetime import datetime, timezone
import json
import re
from urllib.parse import urlsplit

from .bot_logs import AGENTS, BotLogError, MAX_LINE_BYTES, _json_object, _nonfinite, _safe_text, provider_category

FORMAT = "cloudflare_logpush"
MAX_RAW_ROWS = 5000  # Raw Logpush lines examined per upload; the filtered rows still obey the importer's MAX_ROWS.
FIELDS = ("EdgeStartTimestamp", "ClientRequestHost", "ClientRequestURI", "ClientRequestPath", "EdgeResponseStatus",
          "ClientRequestUserAgent", "BotScore", "VerifiedBotCategory")
BOT_SCORE_MAX = 29  # Cloudflare scores 1 (automated) to 99 (human); below 30 is "likely automated" (pending confirmation).
_AGENT_PATTERNS = tuple(re.compile(r"(?<![\w-])" + re.escape(agent) + r"(?![\w-])") for agent in AGENTS)


def _timestamp(value):
    """RFC 3339 text, unix seconds or unix nanoseconds (the Logpush `timestamp_format` choices), as UTC ISO text."""
    try:
        if type(value) is str and re.fullmatch(r"[0-9]{1,19}", value):
            value = int(value)
        if type(value) is int:
            if 0 < value < 10 ** 11:
                seconds = value
            elif 10 ** 17 <= value < 10 ** 20:
                seconds = value / 10 ** 9
            else:
                raise BotLogError("invalid_timestamp")
            return datetime.fromtimestamp(seconds, timezone.utc).isoformat()
        if (_safe_text(value, 40) and re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})", value)):
            text = re.sub(r"(\.\d{6})\d+", r"\1", value)
            return datetime.fromisoformat(text).astimezone(timezone.utc).isoformat()
    except (ValueError, OverflowError, OSError):
        pass
    raise BotLogError("invalid_timestamp")


def _is_bot(row, user_agent):
    category = row.get("VerifiedBotCategory")
    score = row.get("BotScore")
    if category is not None and type(category) is not str:
        raise BotLogError("invalid_row_fields")
    if score is not None and (type(score) is not int or not 0 <= score <= 99):
        raise BotLogError("invalid_row_fields")
    return bool((category or "").strip()) or (score is not None and 1 <= score <= BOT_SCORE_MAX) \
        or any(pattern.search(user_agent) for pattern in _AGENT_PATTERNS)


def convert(content, *, origin):
    """Returns (canonical JSONL bytes for the bot rows of `origin`, report). Raises BotLogError for any bad input.

    The report counts rows only (read, kept, dropped for not being a bot, dropped for another host); it is returned
    to the caller and is not part of the stored evidence.
    """
    if type(content) is not bytes or not content:
        raise BotLogError("invalid_upload_size")
    try:
        text = content.decode("utf-8", errors="strict")
        host = urlsplit(origin).netloc.lower()
    except (UnicodeDecodeError, ValueError):
        raise BotLogError("invalid_utf8") from None
    if not host:
        raise BotLogError("invalid_origin")
    lines, read, other_host, not_bot = [], 0, 0, 0
    for line in text.split("\n"):
        if not line.strip():
            continue
        if len(line.encode()) > MAX_LINE_BYTES:
            raise BotLogError("line_limit")
        read += 1
        if read > MAX_RAW_ROWS:
            raise BotLogError("row_limit")
        try:
            row = json.loads(line, object_pairs_hook=_json_object, parse_constant=_nonfinite)
        except BotLogError:
            raise
        except (ValueError, TypeError, RecursionError):
            raise BotLogError("invalid_json") from None
        if (type(row) is not dict or not {"EdgeStartTimestamp", "ClientRequestHost", "EdgeResponseStatus",
                                          "ClientRequestUserAgent"} <= set(row)
                or not ("ClientRequestURI" in row or "ClientRequestPath" in row)):
            raise BotLogError("invalid_row_fields")
        request_host, user_agent, status = row["ClientRequestHost"], row["ClientRequestUserAgent"], row["EdgeResponseStatus"]
        if not _safe_text(request_host, 253) or type(status) is not int or isinstance(status, bool):
            raise BotLogError("invalid_request_fields")
        if request_host.lower() != host:
            other_host += 1
            continue
        if type(user_agent) is not str or len(user_agent) > 500:
            raise BotLogError("invalid_request_fields")
        # An empty UA is a valid log value (never a bot signal by itself); the importer needs non-empty text.
        user_agent = user_agent or "-"
        if not _is_bot(row, user_agent):
            not_bot += 1
            continue
        target = row.get("ClientRequestURI", row.get("ClientRequestPath"))
        canonical = {"timestamp": _timestamp(row["EdgeStartTimestamp"]), "origin": origin, "target": target,
                     "status": status, "user_agent": user_agent}
        category = provider_category(row.get("VerifiedBotCategory"))  # Cloudflare's own label, allowlisted slug (C15.1b)
        if category:
            canonical["provider_category"] = category
        lines.append(json.dumps(canonical, allow_nan=False))
    if not read:
        raise BotLogError("empty_log")
    if not lines:
        raise BotLogError("no_bot_requests")
    report = {"format": FORMAT, "rows_read": read, "rows_kept": len(lines), "dropped_not_bot": not_bot,
              "dropped_other_host": other_host, "mapping": "pending_confirmation"}
    return ("\n".join(lines)).encode(), report
