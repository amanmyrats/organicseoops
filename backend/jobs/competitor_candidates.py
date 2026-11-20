"""CI-06 C06.4a: competitor candidates from SERP co-occurrence (`serp-competitor-cooccurrence-v1`).

Read time only, no model, no provider call. The evidence is the newest stored `RankObservation` of each tracked keyword
(its returned top-10 organic rows, ours already separated). A site is a candidate when it shows up in the returned top
10 of at least two tracked keywords, so one lucky result never proposes a competitor. The list is a research aid:
a site that ranks for the same keywords can be a publisher, a marketplace or a directory, and adding a competitor to the
project stays a separate human decision (the configuration `competitor_origins` field).
"""
from collections import defaultdict
from datetime import timedelta
import re
from urllib.parse import urlsplit

from django.db.models import F, Window
from django.db.models.functions import RowNumber
from django.utils import timezone

from .models import RankObservation, TrackedKeyword
from .rank_metrics import _ratio, project_competitors, site_host
from .rank_tracking import MAX_KEYWORDS, project_origins

METHOD = "serp-competitor-cooccurrence-v1"
MAX_AGE_DAYS = 90
MIN_SAMPLED_KEYWORDS = 3
MIN_KEYWORDS_PER_DOMAIN = 2
MAX_CANDIDATES = 50
MAX_EXAMPLES = 3
DOMAIN_LIMIT = 253
DEPTH = 10
_DOMAIN = re.compile(r"[^\s/:@?#\\\x00-\x1f\x7f]+")
RULES = ["domains_are_provider_returned_top_10_results_not_confirmed_competitors",
         "a_site_ranking_for_the_same_keywords_may_be_a_publisher_marketplace_or_directory",
         "adding_a_competitor_is_a_separate_human_decision"]


def _domain(item):
    """The row's site (share-of-voice host rule) or None for a missing, oversized or malformed provider value."""
    if type(item) is not dict:
        return None
    value = item.get("domain")
    if not value:
        try:
            value = urlsplit(item.get("url")).hostname if type(item.get("url")) is str else None
        except ValueError:
            value = None
    if type(value) is not str:
        return None
    host = site_host(value.strip())
    if not host or len(host) > DOMAIN_LIMIT or "." not in host or _DOMAIN.fullmatch(host) is None:
        return None
    return host


def _rank(item):
    rank = item.get("rank_group")
    return rank if type(rank) is int and 1 <= rank <= DEPTH else None


def cooccurrence(entries, *, tracked, own_sites, configured_sites, now):
    """Pure core. `entries`: one dict per tracked keyword that has a stored sample
    `{keyword_id, keyword, observed_at, competitors}` (its newest); `tracked`: the number of tracked keywords."""
    cutoff = now - timedelta(days=MAX_AGE_DAYS)
    fresh = [entry for entry in entries if entry["observed_at"] >= cutoff]
    sampled = len(fresh)
    seen = defaultdict(dict)  # site → {keyword_id: (rank_group, keyword)}: the best rank of one keyword's sample.
    invalid_rows = 0
    for entry in fresh:
        rows = entry["competitors"] if type(entry["competitors"]) is list else []
        for item in rows:
            site, rank = _domain(item), _rank(item) if type(item) is dict else None
            if site is None or rank is None:
                invalid_rows += 1
                continue
            known = seen[site].get(entry["keyword_id"])
            if known is None or rank < known[0]:
                seen[site][entry["keyword_id"]] = (rank, entry["keyword"])
    own = {site for site in seen if site in own_sites}
    configured = {site for site in seen if site in configured_sites}
    candidates = []
    for site, keywords in seen.items():
        if site in own or site in configured or len(keywords) < MIN_KEYWORDS_PER_DOMAIN:
            continue
        ranks = [rank for rank, _ in keywords.values()]
        examples = sorted((rank, text, keyword_id) for keyword_id, (rank, text) in keywords.items())
        candidates.append({
            "domain": site, "keywords_present": len(keywords), "keywords_sampled": sampled,
            "presence_pct": _ratio(100 * len(keywords), sampled, "0.1"), "best_rank_group": min(ranks),
            "average_rank_group": _ratio(sum(ranks), len(ranks), "0.1"),
            "example_keywords": [{"keyword_id": keyword_id, "keyword": text, "rank_group": rank}
                                 for rank, text, keyword_id in examples[:MAX_EXAMPLES]]})
    candidates.sort(key=lambda item: (-item["keywords_present"], item["best_rank_group"], item["domain"]))
    if sampled == 0:
        reason = "no_recent_samples"
    elif sampled < MIN_SAMPLED_KEYWORDS:
        reason = "too_few_sampled_keywords"
    elif not candidates:
        reason = "no_site_in_two_keywords"
    else:
        reason = None
    if sampled < MIN_SAMPLED_KEYWORDS:
        candidates = []
    return {"method": METHOD, "evidence": "newest_stored_serp_sample_per_tracked_keyword", "reason": reason,
            "window_days": MAX_AGE_DAYS, "min_sampled_keywords": MIN_SAMPLED_KEYWORDS,
            "min_keywords_per_site": MIN_KEYWORDS_PER_DOMAIN,
            "keywords_tracked": tracked, "keywords_sampled": sampled, "keywords_without_sample": tracked - len(entries),
            "keywords_with_stale_sample": len(entries) - sampled, "invalid_rows": invalid_rows,
            "excluded_as_own": len(own), "excluded_already_configured": len(configured),
            "candidates": candidates[:MAX_CANDIDATES], "candidates_total": len(candidates),
            "truncated": len(candidates) > MAX_CANDIDATES, "max_candidates": MAX_CANDIDATES, "rules": RULES}


def project_competitor_candidates(project, *, now=None):
    """The project's SERP co-occurrence competitor candidates from its own stored observations only."""
    now = now or timezone.now()
    keywords = {row["id"]: row["keyword"] for row in TrackedKeyword.objects.filter(project=project).order_by(
        "keyword", "id").values("id", "keyword")[:MAX_KEYWORDS]}
    newest = RankObservation.objects.filter(project=project, keyword_id__in=list(keywords)).annotate(
        newest=Window(RowNumber(), partition_by=[F("keyword_id")],
                      order_by=[F("period_start").desc(), F("observed_at").desc(), F("id").desc()]),
    ).filter(newest=1).values("keyword_id", "observed_at", "competitors")
    entries = [{"keyword_id": row["keyword_id"], "keyword": keywords[row["keyword_id"]],
                "observed_at": row["observed_at"], "competitors": row["competitors"]} for row in newest]
    own = {site_host(urlsplit(origin).hostname) for origin in project_origins(project)}
    configured, _ = project_competitors(project)
    return cooccurrence(entries, tracked=len(keywords), own_sites=own, configured_sites=set(configured), now=now)
