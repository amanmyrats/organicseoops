"""CI-03 C03.4a: deterministic rank tracking metrics from stored `RankObservation` rows (Contract C03.4).

Pure functions over plain rows (`compute`) plus one bounded, project-scoped loader (`project_metrics`). Positions are
sampled `rank_group` values from the provider's returned top 10: "not in the returned top 10" is counted separately and
never imputed, and buckets past the collected depth are `None`, never 0. Visibility % (C03.4b1) weights each
position by the operator-entered CTR table and is `None` with a reason without one. Share of voice (C03.4b2) weights
the same CTR table by the stored provider search volume (Labs keyword discovery) against the configured competitors.
The Search Console position (C03.4c) is a separate, property-wide, impression-weighted field per keyword, joined on
the normalized query from stored reports only and never blended with the sampled ranks.
"""
from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from urllib.parse import urlsplit

from django.core.exceptions import ObjectDoesNotExist, ValidationError
from django.db.models import F, Max, Q, Window
from django.db.models.functions import RowNumber

from integrations.models import ImportRun, IntegrationConnection, SearchAnalyticsPageSnapshot, SearchMetricObservation
from integrations.serp_models import SerpConfiguration, parse_ctr_curve

from . import keyword_discovery, snapshot_diff
from .models import JobRun, JobStatus, RankObservation, TrackedKeyword
from .rank_tracking import MAX_KEYWORDS, normalize_keyword, project_origins

METHOD = "rank-metrics-v1"
VISIBILITY_METHOD = "ctr-visibility-v1"
SHARE_OF_VOICE_METHOD = "ctr-share-of-voice-v1"
# As `backlink_index_api._targets`: a longer or malformed competitor list reads as no competitors.
MAX_COMPETITORS = 50
# Newest succeeded keyword-discovery jobs read for volumes (each stores ≤20 rows, ≤64 KiB).
VOLUME_JOBS = 50
# The SERP transport requests `depth: 10` and `RankObservation` stores positions 1–10 only.
COLLECTED_DEPTH = 10
BUCKETS = (("1-3", 1, 3), ("4-10", 4, 10), ("11-20", 11, 20), ("21-50", 21, 50), ("51-100", 51, 100))
# C03.6c: per-keyword SERP facts. Up to 500 keywords × 10 rows go in one response, so result URLs are bounded
# (a longer one is served as None, never cut); `organic` and `ai_overview` are served by their own fields.
SERP_URL_LIMIT = 512
SERP_FEATURES_LIMIT = 40
SERP_FEATURES_OMITTED = frozenset({"organic", "ai_overview"})
MOVEMENTS = ("new","lost", "improved", "declined", "unchanged", "not_in_top_10", "no_baseline")
# The newest observations read per keyword: the latest, its previous period, and one same-period duplicate.
OBSERVATIONS_PER_KEYWORD = 3
GSC_METHOD = "gsc-query-position-v1"
# Daily API query reports read: the newest stored day and the 27 days before it.
GSC_WINDOW_DAYS = 28
# A Search Console CSV import holds at most 1,000 rows (`search_console.MAX_CSV_ROWS`).
GSC_CSV_ROWS = 1000
# C03.6d1: queries proposed for tracking from the same stored rows, most impressions first.
GSC_CANDIDATES_METHOD = "gsc-keyword-candidates-v1"
MAX_GSC_CANDIDATES = 500
FORMULA = {
    "average_position": "mean(position) over keywords observed in the returned top 10; keywords not in the returned "
                        "top 10 are counted separately, never imputed",
    "position_change": "previous_position − position (positive = improved)",
    "movement": "each keyword's latest observation vs its own previous observed period",
    "cannibalization_health_pct": "100 × (keywords_in_top_10 − multiple_own_urls) / keywords_in_top_10",
    "visibility_pct": "100 × Σ CTR(position) / (keywords_observed × CTR(1)) over each keyword's latest observation; "
                      "a keyword not in the returned top 10 adds 0; CTR from the operator-entered table; not weighted "
                      "by search volume",
    "share_of_voice_pct": "100 × Σ_k vol_k × CTR(best position of d for k) / Σ_d' Σ_k vol_k × CTR(best position of "
                          "d' for k), over each keyword's latest observation with a provider search volume; d = this "
                          "project or a configured competitor (www. and the bare host are one site); a domain not in "
                          "the returned top 10 adds 0",
    "gsc_position": "Σ(position_d × impressions_d) / Σ impressions_d over the days of the window whose stored daily "
                    "report lists the query (newest sync job per day), or the position of the latest CSV range import "
                    "when it ends later; queries joined casefolded with collapsed whitespace; property-wide (all "
                    "countries and devices, web search); never blended with the sampled rank",
}
NOTES = ["position_is_sampled_rank_group", "not_in_top_10_not_imputed", "buckets_beyond_collected_depth_not_collected",
         "movement_gaps_not_filled", "visibility_is_ctr_model_estimate_not_clicks",
         "visibility_beyond_collected_depth_adds_zero", "share_of_voice_volume_is_provider_estimate",
         "share_of_voice_keywords_without_volume_excluded", "share_of_voice_volume_has_no_device",
         "share_of_voice_among_configured_competitors_only", "share_of_voice_beyond_collected_depth_adds_zero",
         "gsc_position_is_impression_weighted_average", "gsc_position_is_property_wide_not_keyword_market",
         "gsc_position_top_rows_only_absent_is_unknown", "gsc_position_never_blended_with_sampled_rank"]


def ctr_table():
    """(parsed operator CTR table, None) or (None, reason). Read straight from the stored configuration: visibility
    uses stored observations, so it does not depend on SERP being enabled or reviewed now. A stored table is
    re-validated because `.update()` writes skip `clean()`."""
    stored = SerpConfiguration.objects.filter(key="primary").values_list("ctr_curve", flat=True).first()
    try:
        table = parse_ctr_curve(stored)
    except ValidationError:
        return None, "ctr_table_invalid"
    return (table, None) if table is not None else (None, "ctr_table_missing")


def served_ctr_table(table):
    if table is None:
        return None
    return {**{key: table[key] for key in ("version", "as_of", "source", "source_url", "confirmed")},
            "rates": {str(position): str(rate) for position, rate in table["rates"].items()}}


def visibility(rows, table, unavailable="ctr_table_missing"):
    """CTR-weighted visibility over each keyword's latest observation: 100 % = position 1 for every observed keyword.
    `value_pct` is None with a `reason` without a table or without an observed keyword, never 0."""
    observed = [row for row in rows if row["movement"] is not None]
    ranked = [row for row in observed if row["in_top_10"]]
    reason = (unavailable if table is None else "no_observed_keywords" if not observed else None)
    value = None
    if reason is None:
        rates = table["rates"]
        value = _ratio(100 * sum(rates.get(row["position"], Decimal(0)) for row in ranked),
                       len(observed) * rates[1], "0.1")
    return {"method": VISIBILITY_METHOD, "value_pct": value, "reason": reason, "keywords_observed": len(observed),
            "keywords_in_top_10": len(ranked), "keywords_not_in_top_10": len(observed) - len(ranked)}


def site_host(host):
    """Host rule for share of voice: lower case, a leading `www.` is the same site as the bare host
    (`www.example.com` = `example.com`); other subdomains are separate sites."""
    host = (host or "").lower().rstrip(".")
    return host[4:] if host.startswith("www.") and "." in host[4:] else host


def competitor_sites(origins, own_hosts):
    """Configured competitor origins → (sorted unique sites, {"configured", "unavailable", "excluded_as_own"}).
    A malformed or oversized list reads as no competitors; an origin whose site is one of ours is dropped."""
    if type(origins) is not list or len(origins) > MAX_COMPETITORS or any(type(item) is not str for item in origins):
        origins = []
    own = {site_host(host) for host in own_hosts}
    sites, unavailable, excluded = set(), 0, 0
    for origin in origins:
        try:
            host = site_host(urlsplit(origin).hostname)
        except ValueError:
            host = ""
        if not host:
            unavailable += 1
        elif host in own:
            excluded += 1
        else:
            sites.add(host)
    return sorted(sites), {"configured": len(origins), "unavailable": unavailable, "excluded_as_own": excluded}


def volume_key(text, location_code, language_code):
    return " ".join(text.split()).casefold(), location_code, language_code


def volume_index(jobs):
    """Newest-first `(job_id, output)` keyword-discovery outputs → {volume_key: volume facts}. The newest row with a
    provider volume wins (a provider 0 is a value); rows without one and outputs off the expected shape are skipped."""
    index = {}
    for job_id, output in jobs:
        try:
            if output.get("method") != keyword_discovery.METHOD:
                continue
            location, language = output["dimensions"]["location_code"], output["dimensions"]["language_code"]
            for row in output["rows"]:
                volume = row.get("search_volume")
                if type(volume) is not int or volume < 0 or type(row.get("keyword")) is not str:
                    continue
                index.setdefault(volume_key(row["keyword"], location, language), {
                    "search_volume": volume, "job_id": job_id, "collected_at": output.get("collected_at"),
                    "volume_updated_at": row.get("volume_updated_at"), "estimate_source": "provider_estimate"})
        except (AttributeError, KeyError, TypeError):
            continue
    return index


def share_of_voice(entries, table, competitors, own_domain=None, unavailable="ctr_table_missing"):
    """Volume-weighted CTR share among this project and the configured competitor sites. `entries` are
    `{"volume": int|None, "latest": observation|None}` per keyword; ours is the observation's `position`, a competitor's
    its best `rank_group` among the latest observation's `competitors` under `site_host`. `None` with a reason, never 0
    or 100 %, without a table, competitors, observed keywords, volumes or any weight."""
    observed = [entry for entry in entries if entry["latest"] is not None]
    weighted = [entry for entry in observed if entry["volume"] is not None]
    reason = (unavailable if table is None else "no_competitors" if not competitors
              else "no_observed_keywords" if not observed else "no_keywords_with_volume" if not weighted else None)
    domains = []
    if reason is None:
        rates = table["rates"]
        totals = {None: [Decimal(0), 0], **{site: [Decimal(0), 0] for site in competitors}}
        for entry in weighted:
            best = {None: entry["latest"]["position"]}
            for row in entry["latest"].get("competitors") or []:
                site = site_host(row.get("domain"))
                if site in totals and (best.get(site) is None or row["rank_group"] < best[site]):
                    best[site] = row["rank_group"]
            for site, position in best.items():
                if position is not None:
                    totals[site][0] += entry["volume"] * rates.get(position, Decimal(0))
                    totals[site][1] += 1
        denominator = sum(weight for weight, _ in totals.values())
        if not denominator:
            reason = "zero_denominator"
        else:
            domains = [{"scope": "project" if site is None else "competitor",
                        "domain": own_domain if site is None else site,
                        "share_pct": _ratio(100 * weight, denominator, "0.1"), "keywords_in_top_10": count}
                       for site, (weight, count) in totals.items()]
    return {"method": SHARE_OF_VOICE_METHOD, "reason": reason, "domains": domains,
            "competitors": len(competitors), "keywords_observed": len(observed),
            "keywords_with_volume": len(weighted), "keywords_without_volume": len(observed) - len(weighted),
            "volume_source": "provider_estimate"}


def gsc_key(text):
    """Join key for Search Console queries and tracked keywords (no market: GSC rows are property-wide)."""
    return " ".join(text.split()).casefold()


def _gsc_number(value):
    if type(value) not in {str, Decimal}:
        return None
    try:
        number = Decimal(value)
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() and number >= 1 else None


def gsc_index(rows):
    """`{"query", "impressions", "clicks", "position", "day"}` rows → {gsc_key: position facts}. The position is the
    impression-weighted mean of the rows sharing a key (several days, or queries that normalize alike); rows without
    impressions or a usable position are skipped. A missing click count makes the key's clicks None, never 0.
    `day` is None for a CSV range row."""
    totals = {}
    for row in rows:
        query, impressions, clicks = row.get("query"), row.get("impressions"), row.get("clicks")
        position = _gsc_number(row.get("position"))
        if (type(query) is not str or not query.strip() or type(impressions) is not int or impressions <= 0
                or clicks is not None and (type(clicks) is not int or not 0 <= clicks <= impressions)
                or position is None):
            continue
        entry = totals.setdefault(gsc_key(query), {"weighted": Decimal(0), "impressions": 0, "clicks": 0, "days": set()})
        entry["weighted"] += position * impressions
        entry["impressions"] += impressions
        entry["clicks"] = None if clicks is None or entry["clicks"] is None else entry["clicks"] + clicks
        if row.get("day") is not None:
            entry["days"].add(row["day"])
    return {key: {"position": _ratio(entry["weighted"], entry["impressions"], "0.01"),
                  "impressions": entry["impressions"], "clicks": entry["clicks"],
                  "days_with_query": len(entry["days"]) or None}
            for key, entry in totals.items()}


def newest_job_per_day(pairs):
    """`(day, job_id)` pairs of stored daily query reports → {day: newest job id}. A re-sync or backfill can store
    the same day again; only the newest job's pages (0 and 100) are read, never both jobs summed."""
    newest = {}
    for day, job_id in pairs:
        newest[day] = max(newest.get(day, job_id), job_id)
    return newest


def api_report_rows(reports):
    """`(day, result)` stored daily query reports → `gsc_index` rows; results off the stored shape are skipped."""
    for day, result in reports:
        observations = result.get("observations") if type(result) is dict else None
        if result is None or type(observations) is not list or result.get("dimension") != "query":
            continue
        for row in observations:
            if type(row) is dict:
                yield {"query": row.get("key"), "impressions": row.get("impressions"), "clicks": row.get("clicks"),
                       "position": row.get("position"), "day": day}


def pick_gsc_source(api_end, csv_end):
    """As `search_console_performance._top_rows`: the API window when it ends no earlier than the latest CSV import,
    else the CSV import; one source per value, never summed."""
    if api_end is not None and (csv_end is None or api_end >= csv_end):
        return "api_sync"
    return "csv_import" if csv_end is not None else None


def pick_gsc_connection(candidates, canonical_origin):
    """`(connection id, property)` with query evidence → the canonical origin's property, else the lowest id."""
    ordered = sorted(candidates)
    return next((item for item in ordered if item[1] == canonical_origin), ordered[0] if ordered else None)


def gsc_unavailable(reason):
    return {"method": GSC_METHOD, "reason": reason, "source": None, "connection_id": None, "property": None,
            "start": None, "end": None, "timezone": None, "window_days": None, "days_with_report": None,
            "search_type": "web", "segmentation": "property_wide", "country": None, "device": None,
            "coverage": "top_rows_only", "other_properties_with_query_evidence": 0}


def gsc_keyword(keyword, index):
    """Per keyword: None when there is no source (the summary carries the reason); otherwise the facts, or a None
    position with `not_in_stored_top_rows`, which is unknown, never "no impressions"."""
    if index is None:
        return None
    facts = index.get(gsc_key(keyword["keyword"]))
    if facts is None:
        return {"position": None, "impressions": None, "clicks": None, "days_with_query": None,
                "reason": "not_in_stored_top_rows"}
    return {**facts, "reason": None}


def _key(row):
    return row["period_start"], row["observed_at"], row["id"]


def latest_pair(observations):
    """(latest, previous) for one keyword. Previous is the newest observation from an earlier period, so a duplicate
    in the latest period is skipped; gaps (pauses, missed periods, cadence changes) are not filled."""
    ordered = sorted(observations, key=_key, reverse=True)
    if not ordered:
        return None, None
    latest = ordered[0]
    return latest, next((row for row in ordered[1:] if row["period_start"] < latest["period_start"]), None)


def movement(latest, previous):
    if latest is None:
        return None
    if previous is None:
        return "no_baseline"
    now, before = latest["position"], previous["position"]
    if now is None:
        return "not_in_top_10" if before is None else "lost"
    if before is None:
        return "new"
    return "improved" if now < before else "declined" if now > before else "unchanged"


def diff_state(latest, previous):
    """C04.1b: `movement` in the shared `snapshot-diff-v1` vocabulary for compare chips (C04.2). Coverage is the
    collected top 10, so a keyword is never absent, only beyond the collected depth: entering or leaving the top 10
    reads `entered`/`left` (never `new`/`lost`), and outside the top 10 on both sides is `not_comparable`."""
    if latest is None:
        return None
    if previous is None:
        return "no_baseline"
    def side(row):
        return snapshot_diff.ABSENT if row["position"] is None else row["position"]
    return snapshot_diff.classify(side(previous), side(latest), higher_is_better=False, before_complete=False,
                                  after_complete=False) or "not_comparable"


def same_page(first, second):
    """Equal URLs with scheme/host compared case-insensitively and an empty path read as `/`."""
    def parts(url):
        split = urlsplit(url)
        return split.scheme.lower(), split.netloc.lower(), split.path or "/", split.query
    try:
        return parts(first) == parts(second)
    except ValueError:
        return first == second


def _serp_url(url):
    return url if type(url) is str and len(url) <= SERP_URL_LIMIT else None


def _serp_host(url):
    try:
        return (urlsplit(url).hostname or None) if type(url) is str else None
    except ValueError:
        return None


def serp_facts(latest, competitors=()):
    """C03.6c: the latest observation's returned top-10 organic rows (ours and every other site, ordered by
    `rank_group`), its other SERP features and its AI Overview facts. `None` only when the keyword was never sampled;
    a sample not in the top 10 still lists the other sites. `configured_competitor` uses the share-of-voice host rule.
    A URL longer than `SERP_URL_LIMIT` is served as `None` (never cut); its domain stays."""
    if latest is None:
        return None
    configured = set(competitors)
    results = []
    for item in latest.get("own_results") or []:
        results.append({"rank_group": item["rank_group"], "rank_absolute": item["rank_absolute"],
                        "url": _serp_url(item["url"]), "domain": _serp_host(item["url"]), "own": True,
                        "configured_competitor": False})
    for item in latest.get("competitors") or []:
        domain = item.get("domain") or _serp_host(item["url"])
        results.append({"rank_group": item["rank_group"], "rank_absolute": item["rank_absolute"],
                        "url": _serp_url(item["url"]), "domain": domain, "own": False,
                        "configured_competitor": site_host(domain) in configured})
    results.sort(key=lambda row: (row["rank_group"], row["rank_absolute"]))
    features = sorted({item for item in latest.get("features") or []
                       if type(item) is str and item not in SERP_FEATURES_OMITTED})
    return {"results": results[:COLLECTED_DEPTH], "features": features[:SERP_FEATURES_LIMIT],
            "features_truncated": len(features) > SERP_FEATURES_LIMIT,
            "ai_overview": {"state": latest.get("ai_overview"), "cited": latest.get("ai_overview_cited"),
                            "cited_hosts": list(latest.get("ai_overview_cited_hosts") or [])}}


def keyword_row(keyword, observations, competitors=()):
    latest, previous = latest_pair(observations)
    position = latest and latest["position"]
    ranked = position is not None
    target = (latest and latest["target_url"]) or None
    before = previous and previous["position"]
    return {
        "keyword_id": keyword["id"], "keyword": keyword["keyword"], "location_code": keyword["location_code"],
        "language_code": keyword["language_code"], "device": keyword["device"], "tags": list(keyword["tags"]),
        "period_start": latest["period_start"].isoformat() if latest else None,
        "observed_at": latest["observed_at"].isoformat() if latest else None,
        "position": position, "in_top_10": None if latest is None else ranked,
        "landing_url": latest["landing_url"] if ranked else None,
        "own_url_count": len(latest["own_results"]) if latest else None,
        "multiple_own_urls": len(latest["own_results"]) >= 2 if ranked else None,
        "target_url": target,
        "target_mismatch": (not same_page(latest["landing_url"], target)) if ranked and target else None,
        "previous_period_start": previous["period_start"].isoformat() if previous else None,
        "previous_position": before,
        "position_change": before - position if ranked and before is not None else None,
        "movement": movement(latest, previous),
        "diff_state": diff_state(latest, previous),
        "serp": serp_facts(latest, competitors),
    }


def _ratio(numerator, denominator, places):
    if not denominator:
        return None
    return str((Decimal(numerator) / Decimal(denominator)).quantize(Decimal(places), rounding=ROUND_HALF_UP))


def summarize(rows):
    observed = [row for row in rows if row["movement"] is not None]
    ranked = [row for row in observed if row["in_top_10"]]
    positions = [row["position"] for row in ranked]
    multiple = sum(1 for row in ranked if row["multiple_own_urls"])
    targeted = [row for row in ranked if row["target_url"]]
    stamps = [row["observed_at"] for row in observed]
    return {
        "keywords_total": len(rows), "keywords_observed": len(observed),
        "keywords_not_yet_observed": len(rows) - len(observed),
        "latest_observed_at": max(stamps) if stamps else None,
        "average_position": {"value": _ratio(sum(positions), len(positions), "0.01"),
                             "keywords_in_top_10": len(ranked),
                             "keywords_not_in_top_10": len(observed) - len(ranked)},
        "collected_depth": COLLECTED_DEPTH,
        "buckets": {label: (sum(1 for p in positions if low <= p <= high) if high <= COLLECTED_DEPTH else None)
                    for label, low, high in BUCKETS},
        "movement": {name: sum(1 for row in observed if row["movement"] == name) for name in MOVEMENTS},
        "cannibalization": {"keywords_in_top_10": len(ranked), "multiple_own_urls": multiple,
                            "health_pct": _ratio(100 * (len(ranked) - multiple), len(ranked), "0.1"),
                            "keywords_with_target_url": len(targeted),
                            "target_mismatch": sum(1 for row in targeted if row["target_mismatch"])},
    }


def compute(keywords, observations, *, ctr=None, ctr_unavailable="ctr_table_missing", volumes=None,
            competitors=(), own_domain=None, gsc=None):
    """Metrics for plain keyword rows and their observation rows (any order; foreign keyword ids are ignored).
    `ctr` is a parsed CTR table (`parse_ctr_curve`); without it visibility is None with `ctr_unavailable`.
    `volumes` is a `volume_index`, `competitors` the `competitor_sites` for share of voice. `gsc` is a
    `(scope, gsc_index)` pair from `project_gsc`; without it the Search Console field reads as no source."""
    grouped = {keyword["id"]: [] for keyword in keywords}
    for row in observations:
        if row["keyword_id"] in grouped:
            grouped[row["keyword_id"]].append(row)
    volumes = volumes or {}
    gsc_scope, gsc_rows = gsc or (gsc_unavailable("no_search_console_source"), None)
    rows, entries = [], []
    for keyword in keywords:
        volume = volumes.get(volume_key(keyword["keyword"], keyword["location_code"], keyword["language_code"]))
        rows.append({**keyword_row(keyword, grouped[keyword["id"]], competitors), "search_volume_estimate": volume,
                     "gsc_position": gsc_keyword(keyword, gsc_rows)})
        entries.append({"volume": volume and volume["search_volume"], "latest": latest_pair(grouped[keyword["id"]])[0]})
    with_position = sum(1 for row in rows if row["gsc_position"] and row["gsc_position"]["position"] is not None)
    summary = {**summarize(rows), "visibility": visibility(rows, ctr, ctr_unavailable),
               "share_of_voice": share_of_voice(entries, ctr, list(competitors), own_domain, ctr_unavailable),
               "search_console": {**gsc_scope, "keywords_with_position": with_position if gsc_rows is not None else None,
                                  "keywords_without_position": (len(rows) - with_position) if gsc_rows is not None
                                  else None}}
    return {"method_version": METHOD, "summary": summary, "keywords": rows,
            # C03.6c: the configured competitor sites (≤50) the rows' `configured_competitor` flags match, so a site
            # missing from a keyword's results reads "not in the returned top 10".
            "configured_competitors": list(competitors), "ctr_table": served_ctr_table(ctr),
            "formula": dict(FORMULA), "notes": list(NOTES)}


def keyword_volumes(project, keywords):
    """Stored provider volumes for the keywords' markets from this project's newest succeeded keyword-discovery jobs
    whose origin is still the project's (as the keyword API serves evidence only then)."""
    markets = {(row["location_code"], row["language_code"]) for row in keywords}
    if not markets:
        return {}
    in_markets = Q()
    for location, language in markets:
        in_markets |= Q(input_snapshot__location_code=location, input_snapshot__language_code=language)
    origins = project_origins(project)
    jobs = JobRun.objects.filter(
        in_markets, project=project, organization_id=project.organization_id, handler=keyword_discovery.HANDLER,
        method_version=keyword_discovery.METHOD, status=JobStatus.SUCCEEDED,
    ).order_by("-pk").values_list("pk", "input_snapshot", "output")[:VOLUME_JOBS]
    return volume_index((pk, output) for pk, data, output in jobs
                        if type(data) is dict and data.get("origin") in origins)


def project_competitors(project):
    try:
        configured = project.configuration.competitor_origins
    except ObjectDoesNotExist:
        configured = []
    own_hosts = {urlsplit(origin).hostname for origin in project_origins(project)}
    return competitor_sites(configured, own_hosts)


def project_gsc(project):
    """(scope, gsc_index or None): `project_gsc_rows` joined into position facts per normalized query."""
    scope, rows = project_gsc_rows(project)
    return scope, None if rows is None else gsc_index(rows)


def gsc_candidates(rows, tracked_keys, limit=MAX_GSC_CANDIDATES):
    """C03.6d1: stored query rows → keywords to propose for tracking, most impressions first (then the join key).

    Facts per query are `gsc_index`'s (the same join the metrics use). The proposed text is the whitespace-collapsed
    spelling with the most impressions (ties: the smallest string), never the casefolded join key. Queries already in
    `tracked_keys` (join keys of the chosen market and device) or that `normalize_keyword` rejects (a `:`, over 200
    characters, control characters) are left out and counted. Returns (candidates ≤ limit, counts)."""
    index = gsc_index(rows)
    spellings = {}
    for row in rows:
        query, impressions = row.get("query"), row.get("impressions")
        if type(query) is str and type(impressions) is int and impressions > 0 and gsc_key(query) in index:
            text = " ".join(query.split())
            tally = spellings.setdefault(gsc_key(query), {})
            tally[text] = tally.get(text, 0) + impressions
    candidates, tracked, invalid = [], 0, 0
    for key, facts in index.items():
        if key in tracked_keys:
            tracked += 1
            continue
        tally = spellings[key]
        text = min(tally, key=lambda item: (-tally[item], item))
        try:
            text = normalize_keyword(text)
        except ValidationError:
            invalid += 1
            continue
        candidates.append({"keyword": text, **facts})
    candidates.sort(key=lambda item: (-item["impressions"], gsc_key(item["keyword"]), item["keyword"]))
    return candidates[:limit], {"candidates_total": len(candidates), "truncated": len(candidates) > limit,
                                "excluded_already_tracked": tracked, "excluded_invalid": invalid}


def project_gsc_candidates(project, *, location_code, language_code, device):
    """The project's Search Console queries not yet tracked for one market and device (no market or device is
    stored with them: they are property-wide, so the user's market applies to the whole import)."""
    scope, rows = project_gsc_rows(project)
    tracked = TrackedKeyword.objects.filter(project=project)
    remaining = max(MAX_KEYWORDS - tracked.count(), 0)
    tracked_keys = {gsc_key(text) for text in tracked.filter(
        location_code=location_code, language_code=language_code, device=device).values_list("keyword", flat=True)}
    candidates, counts = gsc_candidates([] if rows is None else rows, tracked_keys)
    return {"method": GSC_CANDIDATES_METHOD, "search_console": scope,
            "market": {"location_code": location_code, "language_code": language_code, "device": device},
            "candidates": candidates, **counts, "remaining_capacity": remaining, "max_keywords": MAX_KEYWORDS,
            "max_candidates": MAX_GSC_CANDIDATES}


def project_gsc_rows(project):
    """(scope, rows or None) from this project's stored Search Console query reports, as `gsc_index` input rows. Only
    Google Search Console URL-prefix properties that are still a project origin; the canonical origin's property wins,
    else the lowest connection id (properties are never blended). Within it, the 28-day API window or the latest
    succeeded CSV import with web query rows, whichever ends later. Nothing is fetched."""
    origins = project_origins(project)
    connections = list(IntegrationConnection.objects.filter(
        project=project, provider="google_search_console", external_property_id__in=origins,
    ).order_by("pk").values_list("pk", "external_property_id"))
    evidence = {}
    for pk, prop in connections:
        api_end = SearchAnalyticsPageSnapshot.objects.filter(
            project=project, connection_id=pk, dimension="query").aggregate(end=Max("day"))["end"]
        run = ImportRun.objects.filter(
            project=project, connection_id=pk, provider="google_search_console", status=ImportRun.Status.SUCCEEDED,
            search_metrics__query__gt="", search_metrics__search_type=SearchMetricObservation.SearchType.WEB,
        ).order_by("-date_end", "-pk").distinct().first()
        if api_end is not None or run is not None:
            evidence[(pk, prop)] = (api_end, run)
    if not evidence:
        return gsc_unavailable("no_query_evidence" if connections else "no_search_console_source"), None
    pk, prop = pick_gsc_connection(list(evidence), project.canonical_origin)
    api_end, run = evidence[(pk, prop)]
    scope = {**gsc_unavailable(None), "connection_id": pk, "property": prop,
             "other_properties_with_query_evidence": len(evidence) - 1}
    if pick_gsc_source(api_end, run and run.date_end) == "api_sync":
        start = api_end - timedelta(days=GSC_WINDOW_DAYS - 1)
        newest = newest_job_per_day(SearchAnalyticsPageSnapshot.objects.filter(
            project=project, connection_id=pk, dimension="query", day__range=(start, api_end),
        ).values_list("day", "job_id"))
        chosen = Q()
        for day, job_id in newest.items():
            chosen |= Q(day=day, job_id=job_id)
        reports = SearchAnalyticsPageSnapshot.objects.filter(
            chosen, project=project, connection_id=pk, dimension="query").order_by("day", "start_row").values_list(
            "day", "result")
        scope.update(source="api_sync", start=start.isoformat(), end=api_end.isoformat(),
                     timezone="America/Los_Angeles", window_days=GSC_WINDOW_DAYS, days_with_report=len(newest))
        return scope, list(api_report_rows(reports))
    rows = SearchMetricObservation.objects.filter(
        import_run=run, query__gt="", search_type=SearchMetricObservation.SearchType.WEB,
    ).exclude(position=None).exclude(impressions=None).order_by("pk").values(
        "query", "impressions", "clicks", "position")[:GSC_CSV_ROWS]
    scope.update(source="csv_import", start=run.date_start.isoformat(), end=run.date_end.isoformat(),
                 timezone=run.source_timezone)
    return scope, [{**row, "day": None} for row in rows]


def tracked_keywords(project, *, tag=None, device=None):
    """The project's tracked keyword rows (≤ MAX_KEYWORDS), optionally for one tag (case-insensitive) and/or device."""
    query = TrackedKeyword.objects.filter(project=project)
    if device is not None:
        query = query.filter(device=device)
    keywords = list(query.order_by("keyword", "id").values(
        "id", "keyword", "location_code", "language_code", "device", "tags")[:MAX_KEYWORDS])
    if tag is not None:
        keywords = [row for row in keywords if tag.casefold() in {item.casefold() for item in row["tags"]}]
    return keywords


def project_metrics(project, *, tag=None, device=None):
    """The project's metrics, optionally for one tag (case-insensitive) and/or device."""
    keywords = tracked_keywords(project, tag=tag, device=device)
    observations = RankObservation.objects.filter(
        project=project, keyword_id__in=[row["id"] for row in keywords],
    ).annotate(newest=Window(RowNumber(), partition_by=[F("keyword_id")],
                             order_by=[F("period_start").desc(), F("observed_at").desc(), F("id").desc()]),
               ).filter(newest__lte=OBSERVATIONS_PER_KEYWORD).values(
        "id", "keyword_id", "period_start", "observed_at", "position", "landing_url", "own_results", "target_url",
        "competitors", "features", "ai_overview", "ai_overview_cited", "ai_overview_cited_hosts")
    table, unavailable = ctr_table()
    competitors, counts = project_competitors(project)
    result = compute(keywords, list(observations), ctr=table, ctr_unavailable=unavailable,
                     volumes=keyword_volumes(project, keywords), competitors=competitors,
                     own_domain=site_host(urlsplit(project.canonical_origin).hostname), gsc=project_gsc(project))
    result["summary"]["share_of_voice"]["competitor_origins"] = counts
    return {**result, "filters": {"tag": tag, "device": device}}
