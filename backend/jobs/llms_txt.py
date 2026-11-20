"""llms.txt evidence for the AI-readiness area (C02.2b).

llms.txt (https://llmstxt.org) is an emerging convention, not a standard: a Markdown file at `/llms.txt`
whose first element is an H1 title. The crawl fetches the canonical origin's file once at crawl end with our
own user agent, outside the page budget and only where robots.txt allows it. Only bounded facts are stored
in `CrawlRun.discovery["llms_txt"]` (never the body, which is untrusted). The site health check is a notice
on a site-level URL, so it is listed and never scored.
"""
from urllib.parse import urlsplit

METHOD = "llms-txt-v1"
PATH = "/llms.txt"
# present / missing / not_llms_txt are conclusive: only they mean the check ran.
CONCLUSIVE = ("present", "missing", "not_llms_txt")
STATES = (*CONCLUSIVE, "denied", "failed", "robots_disallowed", "robots_unavailable", "not_fetched")
NOT_LLMS_TXT_REASONS = ("redirected", "html", "empty", "no_title")
MAX_INSPECTED_BYTES = 65_536
MAX_TEXT_FIELD = 200
_KEYS = ("method", "origin", "url", "state", "reason", "status_code", "final_url", "bytes", "content_type")


def result(*, origin, url, state, reason="", status_code=None, final_url=None, size=None, content_type=""):
    return {"method": METHOD, "origin": origin, "url": url, "state": state, "reason": reason[:MAX_TEXT_FIELD],
            "status_code": status_code, "final_url": final_url, "bytes": size,
            "content_type": content_type[:MAX_TEXT_FIELD]}


def classify(*, origin, url, response):
    """One fetched response as bounded facts. A 2xx that is HTML, empty, has no H1 first line or was redirected
    away from `/llms.txt` (the usual soft-404 shapes) is `not_llms_txt`, never `present`."""
    media = (response.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    facts = {"origin": origin, "url": url, "status_code": response.status, "final_url": response.url,
             "size": len(response.body), "content_type": media}
    if response.status in {404, 410}:
        return result(state="missing", **facts)
    if response.status in {401, 403, 451}:
        return result(state="denied", reason=f"http_{response.status}", **facts)
    if not 200 <= response.status < 300:
        return result(state="failed", reason=f"http_{response.status}", **facts)
    if urlsplit(response.url).path != PATH:
        return result(state="not_llms_txt", reason="redirected", **facts)
    text = response.body[:MAX_INSPECTED_BYTES].decode("utf-8", errors="replace").removeprefix("﻿").strip()
    if media == "text/html" or text.startswith("<"):
        return result(state="not_llms_txt", reason="html", **facts)
    if not text:
        return result(state="not_llms_txt", reason="empty", **facts)
    first = text.splitlines()[0].strip()
    if not first.startswith("# ") or not first[2:].strip():
        return result(state="not_llms_txt", reason="no_title", **facts)
    return result(state="present", **facts)


def valid(value):
    """Shape check before stored JSON is read."""
    return (type(value) is dict and set(value) == set(_KEYS) and value["method"] == METHOD
            and value["state"] in STATES and all(type(value[key]) is str for key in ("origin", "url", "reason",
                                                                                    "content_type"))
            and (value["status_code"] is None or type(value["status_code"]) is int)
            and (value["bytes"] is None or type(value["bytes"]) is int)
            and (value["final_url"] is None or type(value["final_url"]) is str)
            and urlsplit(value["url"]).path == PATH)
