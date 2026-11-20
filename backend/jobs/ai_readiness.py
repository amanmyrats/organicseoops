"""CI-02 page-level AI-readiness checks (C02.2a), the `ai_readiness` area of the site health catalog.

Deterministic code over facts the crawl already stored (raw HTML, the latest browser render, response headers);
no extra request. Kept apart from `findings.technical_candidates` so the Finding recorder's fingerprints and its
100-record cut-off stay unchanged. JSON-LD syntax validity stays the Schema area's `schema_invalid_syntax_candidate`
(one fact, one issue); this module only flags HTML pages carrying no JSON-LD block at all.

A check runs in a crawl only when at least one page carries the evidence it needs; otherwise it is "not run",
never "0 issues". The site-level llms.txt check (C02.2b) reads the result the crawl stored in its discovery
(`jobs/llms_txt.py`); its URL is not an evaluated page, so it is listed and never scored.
"""
from datetime import timedelta, timezone as dt_timezone
from email.utils import parsedate_to_datetime

from . import llms_txt
from .diagnostics import _artifact_visible_text
from .findings import evaluated_page_url, in_scope_page_url
from .models import RenderedPageSnapshot


JS_DEPENDENT = "ai_js_dependent_content_candidate"
HEAVY_HTML = "ai_heavy_raw_html_candidate"
NO_JSON_LD = "ai_no_json_ld_candidate"
STALE_LAST_MODIFIED = "ai_stale_last_modified_candidate"
LLMS_TXT = "ai_llms_txt_missing_candidate"  # C02.2b, site-level: listed on `<origin>/llms.txt`, never scored
PAGE_ISSUE_TYPES = (JS_DEPENDENT, HEAVY_HTML, NO_JSON_LD, STALE_LAST_MODIFIED)
SITE_ISSUE_TYPES = (LLMS_TXT,)
ISSUE_TYPES = (*PAGE_ISSUE_TYPES, *SITE_ISSUE_TYPES)

COMPLETE_RENDER = "complete_for_supplied_html"
MAX_RAW_TO_RENDERED_RATIO = 0.5
MIN_TEXT_GAIN = 500
HEAVY_HTML_BYTES = 1024 * 1024
CRAWL_FETCH_LIMIT_BYTES = 2 * 1024 * 1024  # `SafeFetcher` default in crawling.py; larger pages fail as response_too_large
STALE_AFTER_DAYS = 365

THRESHOLDS = {
    "js_dependent_content": {
        "rule": "raw_visible_characters < ratio × rendered_visible_characters and the render adds ≥ min characters",
        "max_raw_to_rendered_ratio": MAX_RAW_TO_RENDERED_RATIO, "min_added_characters": MIN_TEXT_GAIN,
        "render_completeness": COMPLETE_RENDER, "visible_text_cap_characters": 16000},
    "heavy_raw_html": {"min_bytes": HEAVY_HTML_BYTES, "crawl_fetch_limit_bytes": CRAWL_FETCH_LIMIT_BYTES,
                       "measures": "raw HTML document bytes only, not images, scripts or styles"},
    "no_json_ld": {"rule": "HTML page with no application/ld+json block; invalid blocks are a Schema issue"},
    "stale_last_modified": {"min_age_days": STALE_AFTER_DAYS,
                            "compared_with": "the crawl's own observation time of the page"},
    "llms_txt": {"rule": "the canonical origin's /llms.txt is missing (404/410) or is not a Markdown file starting "
                         "with an H1 title (HTML, empty, no title, or redirected elsewhere)",
                 "convention": "emerging, unofficial (llmstxt.org)", "scored": False},
}


def _is_html(page):
    return (page.status_code == 200 and page.raw_artifact_id is not None
            and page.raw_artifact.content_type == "text/html")


def _last_modified(value):
    """The Last-Modified header as an aware datetime, or None when it is missing or not an HTTP date."""
    if not value:
        return None
    try:
        parsed = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError, OverflowError):
        return None
    if parsed is None:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt_timezone.utc)


def ai_readiness_inputs(project, pages):
    """({issue_type: set(urls)}, [issue types that did not run]) over one crawl's pages.

    `pages` are the crawl pages site health scores (first 26 by id, raw artifacts selected). URLs are each page's
    evaluated URL, except pages over the crawl's fetch limit: they were never evaluated, so they are listed under
    their requested URL and stay unscored.
    """
    issues = {name: set() for name in ISSUE_TYPES}
    ran = set()
    html_pages = []
    for page in pages:
        if page.error_category == "response_too_large" and in_scope_page_url(project, page.requested_url):
            issues[HEAVY_HTML].add(page.requested_url)
            ran.add(HEAVY_HTML)
            continue
        url = evaluated_page_url(project, page)
        if url is not None and _is_html(page):
            html_pages.append((url, page))

    for url, page in html_pages:
        ran.update((HEAVY_HTML, NO_JSON_LD))
        if page.raw_artifact.size_bytes >= HEAVY_HTML_BYTES:
            issues[HEAVY_HTML].add(url)
        if not page.structured_data and not page.structured_data_errors:
            issues[NO_JSON_LD].add(url)
        modified = _last_modified(page.last_modified)
        if modified is not None and modified <= page.observed_at:
            ran.add(STALE_LAST_MODIFIED)
            if page.observed_at - modified > timedelta(days=STALE_AFTER_DAYS):
                issues[STALE_LAST_MODIFIED].add(url)

    # The latest render per page, the same choice technical diagnostics makes for this crawl.
    renders = {}
    for observation in RenderedPageSnapshot.objects.filter(
            project=project, crawl_page_id__in=[page.pk for _url, page in html_pages],
    ).order_by("crawl_page_id", "-observed_at", "-id"):
        renders.setdefault(observation.crawl_page_id, observation)
    for url, page in html_pages:
        render = renders.get(page.pk)
        if render is None or type(render.comparison) is not dict or render.comparison.get("completeness") != COMPLETE_RENDER:
            continue
        raw_text, _complete = _artifact_visible_text(page.raw_artifact.key)
        if raw_text is None:
            continue
        ran.add(JS_DEPENDENT)
        raw, rendered = len(raw_text), len(render.text_excerpt)
        if rendered - raw >= MIN_TEXT_GAIN and raw < MAX_RAW_TO_RENDERED_RATIO * rendered:
            issues[JS_DEPENDENT].add(url)

    return ({name: urls for name, urls in issues.items() if urls},
            sorted(name for name in PAGE_ISSUE_TYPES if name not in ran))


def site_level_inputs(project, discovery):
    """({issue_type: set(urls)}, [site URLs the checks evaluated], [issue types that did not run]) for one crawl.

    The llms.txt check runs only when the crawl stored a conclusive llms.txt result for an in-scope URL; a failed
    or robots-blocked fetch, a malformed stored value or a crawl from before C02.2b means "not run".
    """
    stored = discovery.get("llms_txt") if type(discovery) is dict else None
    if (not llms_txt.valid(stored) or stored["state"] not in llms_txt.CONCLUSIVE
            or not in_scope_page_url(project, stored["url"])):
        return {}, [], [LLMS_TXT]
    issues = {} if stored["state"] == "present" else {LLMS_TXT: {stored["url"]}}
    return issues, [stored["url"]], []
