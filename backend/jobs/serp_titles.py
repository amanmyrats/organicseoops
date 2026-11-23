"""C27.1a: our crawled `<title>` against the title Google showed in the latest tracked SERP sample.

Stored data only: the title comes from the `RankObservation.own_results` entry (copied from the provider's organic
item, `serp.py`), ours from the project's latest completed crawls. Nothing here builds, crawls or calls a provider.
Comparison is deterministic; the rule order is the methodology shown to the user (`METHODOLOGY`).
"""
import re
import unicodedata
from urllib.parse import urlsplit, urlunsplit

from django.db.models import Q

from .models import CrawlPageSnapshot, CrawlRun, JobStatus, RankObservation

METHOD = "serp-title-compare-v1"
MAX_ROWS = 200
CRAWLS_CONSIDERED = 10
# Statuses that mean the title Google shows differs from ours in wording (not just cut for width).
REWRITE_STATUSES = ("rewritten", "extended", "shortened")
STATUSES = ("same", "truncated", "extended", "shortened", "rewritten", "not_comparable")
REASONS = ("no_shown_title", "no_crawled_page", "no_crawl_title")
_ELLIPSIS = re.compile(r"\s*(?:…|\.{3})\s*\Z")
_WORD = re.compile(r"\w+", re.UNICODE)
METHODOLOGY = (
    "Both titles are compared after Unicode NFKC normalisation, lower-casing and collapsing whitespace.",
    "1. Equal: same. 2. The shown title ends with an ellipsis and the part before it starts our title: truncated "
    "(cut for width, not a rewrite). 3. The shown title contains ours: extended (for example a site name added). "
    "4. Ours contains the shown title, or starts with it without an ellipsis: shortened. "
    "5. Otherwise: rewritten, with the share of shared words (Jaccard, 0 to 1).",
    "A row is not comparable, never counted as unchanged, when the sample has no title, when no completed crawl "
    f"of this project (the latest {CRAWLS_CONSIDERED}) fetched the URL with status 200, or when the crawled page has "
    "no title.",
    "The title is the provider's reported result title for one sampled search, not what every searcher sees. "
    "The crawl may be older or newer than the sample, so a difference can also be a title we changed since.",
)


def _norm(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def _url_key(url):
    try:
        split = urlsplit(url.strip())
    except (ValueError, AttributeError):
        return None
    if not split.netloc:
        return None
    return urlunsplit((split.scheme.lower(), split.netloc.lower(), split.path or "/", split.query, ""))


def compare_titles(ours, shown):
    """(status, similarity or None) for two non-empty titles; see `METHODOLOGY` for the rule order."""
    ours_n, shown_n = _norm(ours), _norm(shown)
    if ours_n == shown_n:
        return "same", None
    if _ELLIPSIS.search(shown_n):
        stem = _ELLIPSIS.sub("", shown_n)
        if stem and ours_n.startswith(stem):
            return "truncated", None
    if ours_n in shown_n:
        return "extended", None
    if shown_n in ours_n or ours_n.startswith(shown_n):
        return "shortened", None
    first, second = set(_WORD.findall(ours_n)), set(_WORD.findall(shown_n))
    union = first | second
    return "rewritten", round(len(first & second) / len(union), 2) if union else 0.0


def _crawled_titles(project):
    """{normalised URL: (title, crawl_run_id, completed_at)} from the latest completed crawls; newest crawl wins and a
    final URL beats a requested URL that only redirected to it."""
    runs = list(CrawlRun.objects.filter(project=project, completed_at__isnull=False,
                                        job__status__in=[JobStatus.SUCCEEDED, JobStatus.PARTIALLY_SUCCEEDED])
                .order_by("-completed_at", "-pk")[:CRAWLS_CONSIDERED])
    found = {}
    for run in runs:
        # An unchanged page of a recrawl is stored as 304 with the prior snapshot's title copied (`crawler.py`).
        pages = CrawlPageSnapshot.objects.filter(
            Q(status_code=200) | Q(status_code=304, reused_from__isnull=False), crawl_run=run, project=project,
        ).order_by("pk")
        final, requested = {}, {}
        for page in pages.only("final_url", "requested_url", "title"):
            value = (page.title, run.pk, run.completed_at)
            for table, url in ((final, page.final_url), (requested, page.requested_url)):
                key = _url_key(url) if url else None
                if key:
                    table.setdefault(key, value)
        for table in (final, requested):
            for key, value in table.items():
                found.setdefault(key, value)
    return found


def project_title_rewrites(project):
    """Stored read for one project: the latest sample of each tracked keyword that has our result URLs, with the
    shown title next to the crawled one. Newest rewrites first, then keyword text."""
    latest = (RankObservation.objects.filter(project=project).select_related("keyword")
              .order_by("keyword_id", "-observed_at", "-pk").distinct("keyword_id"))
    samples = [sample for sample in latest if sample.own_results]
    crawled = _crawled_titles(project) if samples else {}
    rows = []
    for sample in samples:
        for entry in sample.own_results:
            if type(entry) is not dict or type(entry.get("url")) is not str:
                continue
            shown = entry.get("title") if type(entry.get("title")) is str and entry["title"].strip() else None
            page = crawled.get(_url_key(entry["url"]) or "")
            title = page[0].strip() if page else ""
            row = {"keyword_id": sample.keyword_id, "keyword": sample.keyword.keyword,
                   "location_code": sample.keyword.location_code, "language_code": sample.keyword.language_code,
                   "device": sample.keyword.device, "observed_at": sample.observed_at.isoformat(),
                   "rank_group": entry.get("rank_group"), "url": entry["url"], "shown_title": shown,
                   "crawled_title": title or None, "crawl_run_id": page[1] if page else None,
                   "crawl_completed_at": page[2].isoformat() if page else None,
                   "crawl_is_newer": bool(page and page[2] > sample.observed_at),
                   "status": "not_comparable", "reason": None, "similarity": None}
            if not shown:
                row["reason"] = "no_shown_title"
            elif page is None:
                row["reason"] = "no_crawled_page"
            elif not title:
                row["reason"] = "no_crawl_title"
            else:
                row["status"], row["similarity"] = compare_titles(title, shown)
            rows.append(row)
    rows.sort(key=lambda row: (row["status"] not in REWRITE_STATUSES, row["keyword"], row["rank_group"] or 0, row["url"]))
    counts = {status: sum(1 for row in rows if row["status"] == status) for status in STATUSES}
    return {"method": METHOD, "keywords_sampled": len(samples), "counts": counts,
            "rewrite_count": sum(counts[status] for status in REWRITE_STATUSES), "rows": rows[:MAX_ROWS],
            "rows_truncated": len(rows) > MAX_ROWS, "methodology": list(METHODOLOGY),
            "basis": "provider_reported_title_for_one_sampled_search_vs_latest_crawl_not_universal"}
