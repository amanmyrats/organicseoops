"""CI-07 C07.1a: keyword gap from the stored SERP samples (`serp-keyword-gap-v1`).

Read time only, no model, no provider call. The evidence is the newest stored `RankObservation` of each tracked keyword
(its returned top-10 organic rows). A site "ranks" for a keyword only when it is in that returned top 10, so "not in
the sampled top 10" is never "does not rank". The selected competitors are the project's configured competitor sites
(at most 4), never sites guessed from the SERP. The categories are overlapping filters, not a partition.
"""
from datetime import timedelta

from django.db.models import F, Window
from django.db.models.functions import RowNumber
from django.utils import timezone

from .competitor_candidates import MAX_AGE_DAYS, _domain, _rank
from .models import RankObservation, TrackedKeyword
from .rank_metrics import project_competitors, site_host
from .rank_tracking import MAX_KEYWORDS

METHOD = "serp-keyword-gap-v1"
MAX_COMPETITORS = 4
MIN_SAMPLED_KEYWORDS = 3
MAX_ROWS = MAX_KEYWORDS
CATEGORIES = ("missing", "untapped", "weak", "shared", "strong", "unique")
RULES = ["ranks_means_in_the_returned_top_10_of_the_newest_stored_sample_not_unranked_otherwise",
         "categories_overlap_a_keyword_can_be_in_several",
         "a_tie_is_neither_strong_nor_weak",
         "competitors_are_the_configured_competitor_sites_you_selected_not_guessed",
         "a_gap_is_a_research_lead_not_a_confirmed_opportunity"]


def categories_for(you, competitors):
    """`you`: our best rank_group or None; `competitors`: ranks (int or None) of every selected competitor."""
    present = [rank for rank in competitors if rank is not None]
    found = []
    if you is None:
        if present:
            found.append("untapped")
            if len(present) == len(competitors):
                found.append("missing")
    else:
        if len(present) == len(competitors):
            found.append("shared")
        if not present:
            found.append("unique")
        else:
            if you < min(present):
                found.append("strong")
            elif you > max(present):
                found.append("weak")
    return sorted(found, key=CATEGORIES.index)


def keyword_gap(entries, *, tracked, selected, defaulted, configured_total, now):
    """Pure core. `entries`: one dict per tracked keyword with a stored sample
    `{keyword_id, keyword, location_code, language_code, device, observed_at, position, competitors}` (its newest)."""
    cutoff = now - timedelta(days=MAX_AGE_DAYS)
    fresh = [entry for entry in entries if entry["observed_at"] >= cutoff]
    sampled = len(fresh)
    invalid_rows, rows, nobody = 0, [], 0
    counts = dict.fromkeys(CATEGORIES, 0)
    chosen = set(selected)
    for entry in sorted(fresh, key=lambda item: (item["keyword"], item["keyword_id"])):
        best = {}
        for item in entry["competitors"] if type(entry["competitors"]) is list else []:
            site, rank = _domain(item), _rank(item) if type(item) is dict else None
            if site is None or rank is None:
                invalid_rows += 1
            elif site in chosen and rank < best.get(site, 11):
                best[site] = rank
        position = entry["position"]
        you = position if type(position) is int and 1 <= position <= 10 else None
        ranks = [best.get(site) for site in selected]
        found = categories_for(you, ranks)
        if you is None and not best:
            nobody += 1
            continue
        for name in found:
            counts[name] += 1
        rows.append({"keyword_id": entry["keyword_id"], "keyword": entry["keyword"],
                     "location_code": entry["location_code"], "language_code": entry["language_code"],
                     "device": entry["device"], "you": you,
                     "competitors": [{"domain": site, "rank_group": rank} for site, rank in zip(selected, ranks)],
                     "categories": found})
    if not selected:
        reason = "no_configured_competitors"
    elif sampled == 0:
        reason = "no_recent_samples"
    elif sampled < MIN_SAMPLED_KEYWORDS:
        reason = "too_few_sampled_keywords"
    else:
        reason = None
    if reason:
        rows, counts = [], dict.fromkeys(CATEGORIES, 0)
    rows.sort(key=lambda row: (CATEGORIES.index(row["categories"][0]) if row["categories"] else len(CATEGORIES),
                               row["keyword"], row["keyword_id"]))
    return {"method": METHOD, "evidence": "newest_stored_serp_sample_per_tracked_keyword", "reason": reason,
            "window_days": MAX_AGE_DAYS, "min_sampled_keywords": MIN_SAMPLED_KEYWORDS,
            "competitors": {"selected": list(selected), "defaulted": defaulted, "configured_total": configured_total,
                            "max": MAX_COMPETITORS},
            "keywords_tracked": tracked, "keywords_sampled": sampled, "keywords_without_sample": tracked - len(entries),
            "keywords_with_stale_sample": len(entries) - sampled, "invalid_rows": invalid_rows,
            "not_in_top_10_for_anyone": 0 if reason else nobody, "counts": counts, "rows": rows[:MAX_ROWS],
            "rows_total": len(rows), "truncated": len(rows) > MAX_ROWS, "max_rows": MAX_ROWS,
            "categories": list(CATEGORIES), "rules": RULES}


def selected_competitors(project, requested=None):
    """(selected sites, defaulted, configured_total) or ValueError for a request that is not a subset of the
    configured competitor sites or holds more than four."""
    configured, _ = project_competitors(project)
    if not requested:
        return list(configured[:MAX_COMPETITORS]), True, len(configured)
    sites = []
    for value in requested:
        site = site_host(value.strip()) if type(value) is str else ""
        if site not in configured:
            raise ValueError("Choose configured competitor sites.")
        if site not in sites:
            sites.append(site)
    if len(sites) > MAX_COMPETITORS:
        raise ValueError("Choose up to four competitors.")
    return sites, False, len(configured)


def project_keyword_gap(project, requested=None, *, now=None):
    """The project's keyword gap against its configured competitors from its own stored observations only."""
    now = now or timezone.now()
    selected, defaulted, configured_total = selected_competitors(project, requested)
    keywords = {row["id"]: row for row in TrackedKeyword.objects.filter(project=project).order_by(
        "keyword", "id").values("id", "keyword", "location_code", "language_code", "device")[:MAX_KEYWORDS]}
    newest = RankObservation.objects.filter(project=project, keyword_id__in=list(keywords)).annotate(
        newest=Window(RowNumber(), partition_by=[F("keyword_id")],
                      order_by=[F("period_start").desc(), F("observed_at").desc(), F("id").desc()]),
    ).filter(newest=1).values("keyword_id", "observed_at", "position", "competitors")
    entries = [{"keyword_id": row["keyword_id"], "keyword": keywords[row["keyword_id"]]["keyword"],
                "location_code": keywords[row["keyword_id"]]["location_code"],
                "language_code": keywords[row["keyword_id"]]["language_code"],
                "device": keywords[row["keyword_id"]]["device"], "observed_at": row["observed_at"],
                "position": row["position"], "competitors": row["competitors"]} for row in newest]
    data = keyword_gap(entries, tracked=len(keywords), selected=selected, defaulted=defaulted,
                       configured_total=configured_total, now=now)
    data["competitors"]["configured"] = list(project_competitors(project)[0])
    return data
