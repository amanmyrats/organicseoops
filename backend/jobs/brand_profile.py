"""Evidence and verification for AI-proposed brand profiles (C06.3a, `brand-profile-proposal-v1`).

Pure and provider-free. The evidence is the stored title, meta description, headings and JSON-LD strings of one
crawl's pages (there is no visible-body-text extractor), bounded and ordered so the same crawl always renders the
same prompt. A proposal is `{field, value, source_url, quote}`; it is kept only when its source page was sent and
its quote appears verbatim in that page's evidence. Nothing here writes to the project configuration.
"""
import hashlib
import json

from django.core.exceptions import PermissionDenied

from tenancy.project_scope import SourceScope
from .models import CrawlPageSnapshot, JobRun, JobStatus

METHOD = "brand-profile-proposal-v1"
MAX_PAGES = 12
MAX_PAGE_BYTES = 6000
MAX_TOTAL_BYTES = 48000
MAX_SEGMENT_CHARS = 300
MAX_HEADINGS = 30
MAX_JSON_STRINGS = 30
MAX_ROWS = 40
QUOTE_LENGTH = (1, 500)
TEXT_LIMIT = 2000
ITEM_LIMIT = 240
# proposal field -> (configuration field, kind, max proposals, value must appear in its quote)
FIELDS = {
    "brand_name": ("brand_aliases", "list", 8, True),
    "location": ("business_locations", "list", 8, True),
    "service_area": ("service_areas", "list", 8, True),
    "focus_topic": ("seed_topics", "list", 8, False),
    "offer": ("offer", "text", 3, False),
    "audience": ("audience", "text", 3, False),
}
DROP_REASONS = ("invalid_row", "unknown_field", "source_not_in_evidence", "quote_not_found", "value_invalid",
                "value_not_in_quote", "duplicate", "already_configured", "over_field_cap")
CRAWL_STATES = (JobStatus.SUCCEEDED, JobStatus.PARTIALLY_SUCCEEDED)
RULES = (
    "Evidence is page titles, meta descriptions, headings and structured-data strings from one crawl, not full page text.",
    "A proposal is kept only when its source page was sent and its quote appears verbatim in that page's evidence.",
    "Proposals are unverified suggestions; nothing is saved until a person accepts or edits each value.",
)


def _clean_text(value):
    return " ".join(value.split()) if isinstance(value, str) else ""


def _json_strings(value, found, depth=0):
    if len(found) >= MAX_JSON_STRINGS or depth > 8:
        return
    if isinstance(value, str):
        text = _clean_text(value)
        if text and len(text) <= MAX_SEGMENT_CHARS and not text.lower().startswith(("http://", "https://")) \
                and text not in found:
            found.append(text)
    elif isinstance(value, dict):
        for key in sorted(value):
            _json_strings(value[key], found, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _json_strings(item, found, depth + 1)


def _segments(page):
    candidates = [("title", page.title), ("meta_description", page.meta_description)]
    seen = {_clean_text(page.title), _clean_text(page.meta_description)}
    headings = 0
    for heading in page.headings if isinstance(page.headings, list) else []:
        text = _clean_text(heading.get("text")) if isinstance(heading, dict) else ""
        if text and text not in seen and headings < MAX_HEADINGS:
            seen.add(text)
            headings += 1
            candidates.append(("heading", text))
    strings = []
    for block in page.structured_data if isinstance(page.structured_data, list) else []:
        _json_strings(block, strings)
    candidates += [("structured_data", text) for text in strings if text not in seen]
    return [{"kind": kind, "text": _clean_text(text)[:MAX_SEGMENT_CHARS]} for kind, text in candidates
            if _clean_text(text)]


def build_evidence(project, crawl_job_id):
    """Bounded, deterministic page evidence of one of this project's finished crawls. Callers check the role."""
    job = JobRun.objects.filter(pk=crawl_job_id, project=project, handler="crawl_site",
                                status__in=CRAWL_STATES).select_related("crawl_run").first()
    if job is None or not hasattr(job, "crawl_run"):
        raise PermissionDenied
    scope = SourceScope(project)
    pages, skipped, total, truncated, seen = [], 0, 0, False, set()
    rows = CrawlPageSnapshot.objects.filter(crawl_run=job.crawl_run, project=project, status_code=200,
                                            error_category="").order_by("requested_url", "id")
    for page in rows:
        url = page.final_url or page.requested_url
        if url in seen:
            continue
        seen.add(url)
        if not scope.keep(url):
            continue
        if len(pages) >= MAX_PAGES:
            truncated = True
            break
        kept, used = [], 0
        for segment in _segments(page):
            size = len(segment["text"].encode())
            if used + size > MAX_PAGE_BYTES or total + used + size > MAX_TOTAL_BYTES:
                truncated = True
                break
            kept.append(segment)
            used += size
        if not kept:
            skipped += 1
            continue
        pages.append({"url": url, "segments": kept})
        total += used
    body = {"method": METHOD, "crawl_job_id": job.pk, "pages": pages}
    digest = hashlib.sha256(json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()).hexdigest()
    return {**body, "digest": digest, "crawl_state": job.status, "pages_outside_scope": scope.rows_outside_scope,
            "pages_without_text": skipped, "truncated": truncated, "bytes": total}


def _clean_value(field, value):
    if not isinstance(value, str) or any(ord(character) < 32 for character in value):
        return None
    value = value.strip()
    limit = TEXT_LIMIT if FIELDS[field][1] == "text" else ITEM_LIMIT
    return value if value and len(value) <= limit else None


def validate_proposals(rows, evidence, current=None):
    """Return `(kept, dropped)`; `dropped` counts every rejected row by reason. Zero kept rows is a valid result."""
    current = current or {}
    pages = {page["url"]: page["segments"] for page in evidence["pages"]}
    dropped = {reason: 0 for reason in DROP_REASONS}
    kept, per_field, seen = [], {}, set()
    for row in rows if isinstance(rows, list) else []:
        if len(kept) >= MAX_ROWS:
            dropped["over_field_cap"] += 1
            continue
        if type(row) is not dict or set(row) != {"field", "value", "source_url", "quote"} \
                or any(type(row[key]) is not str for key in row):
            dropped["invalid_row"] += 1
            continue
        field = row["field"]
        if field not in FIELDS:
            dropped["unknown_field"] += 1
            continue
        segments = pages.get(row["source_url"])
        if segments is None:
            dropped["source_not_in_evidence"] += 1
            continue
        quote = row["quote"]
        if not QUOTE_LENGTH[0] <= len(quote) <= QUOTE_LENGTH[1] or not quote.strip() \
                or not any(quote in segment["text"] for segment in segments):
            dropped["quote_not_found"] += 1
            continue
        value = _clean_value(field, row["value"])
        if value is None:
            dropped["value_invalid"] += 1
            continue
        config_field, kind, cap, must_quote = FIELDS[field]
        if must_quote and value.casefold() not in quote.casefold():
            dropped["value_not_in_quote"] += 1
            continue
        existing = current.get(config_field)
        if kind == "list":
            already = value.casefold() in {item.casefold() for item in existing or [] if isinstance(item, str)}
        else:
            already = isinstance(existing, str) and existing.strip() == value
        if already:
            dropped["already_configured"] += 1
            continue
        key = (field, value.casefold())
        if key in seen:
            dropped["duplicate"] += 1
            continue
        if per_field.get(field, 0) >= cap:
            dropped["over_field_cap"] += 1
            continue
        seen.add(key)
        per_field[field] = per_field.get(field, 0) + 1
        kept.append({"field": field, "value": value, "source_url": row["source_url"], "quote": quote})
    return kept, {reason: count for reason, count in dropped.items() if count}
