"""C13.1 keyword clusters (`keyword-clusters-v1`): keywords whose Google top-10 organic results share URLs.

Read at request time from the project's succeeded `collect_serp` jobs (the stored, parsed top-10 organic rows; rank
tracking runs and manual observations alike). No model, nothing is written, no request leaves the platform, and no AI
is involved in the clustering: provider volume/difficulty/CPC, traffic potential and presets (C13.2a) are read-time
too. An AI-drafted name, multi-label intent and pillar/subpage roles (C13.2b) join a listed cluster as `ai_reviews` only
after an owner or admin approved them and while the cluster's keywords still match; the hub stays the label. Only SERPs
of the same market
(location, language, device) are ever compared, and only each keyword's newest stored SERP counts.

Two keywords are *related* when their top 10 share at least `min_shared` URLs (same page as `rank_metrics.same_page`:
scheme and host case-insensitive, empty path read as `/`, query kept). Clusters are hub based, not connected
components, so a chain A~B, B~C never merges A and C: keywords are visited by most related keywords first (then keyword
text, then job id) and each unassigned keyword becomes a hub that takes every still unassigned keyword related to it.
Every member therefore shares at least `min_shared` URLs with its hub, and the result does not depend on input order.
"""
import hashlib
import json
from collections import Counter, defaultdict
from datetime import datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from http import HTTPStatus
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied
from django.db.models import Q
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from . import keyword_discovery
from .models import JobRun, JobStatus, TrackedKeyword
from .rank_metrics import VOLUME_JOBS, ctr_table, volume_key
from .rank_tracking import MAX_KEYWORDS, _own, project_origins
from .site_health_api import _error, _response

METHOD = "keyword-clusters-v1"
HANDLER = "collect_serp"
DEFAULT_MIN_SHARED = 3
MIN_SHARED_RANGE = (1, 10)
PRESETS = ("balanced", "commercial", "volume")
MAX_JOBS_SCANNED = 1000
MAX_CLUSTERS_LISTED = 200
MAX_MEMBERS_LISTED = 50
MAX_COMMON_URLS = 10
MAX_NOT_SAMPLED = 50
DEVICES = ("desktop", "mobile")
RULES = (
    "keywords are grouped only when their stored Google top-10 organic results share URLs; only each keyword's newest "
    "stored SERP is used and only SERPs of the same location, language and device are compared",
    "two keywords are related when their top 10 share at least the chosen number of URLs; the same page means the "
    "same scheme and host (case-insensitive), path and query",
    "a cluster is a hub plus every unassigned keyword related to it, so every member shares at least that many URLs "
    "with the hub; hubs are taken by most related keywords first, then keyword text, so related keywords never chain "
    "into one large group and the result does not depend on input order",
    "a keyword whose SERP has fewer results than the chosen number cannot be related to any keyword and is listed "
    "separately, as are tracked keywords with no stored SERP yet; a keyword with enough results but no related "
    "keyword is a cluster of one",
    "SERPs are provider samples taken on the dates shown, not a universal or personalized ranking; shared URLs show "
    "that Google answers the keywords with the same pages, not that the keywords have the same intent",
    "search volume, keyword difficulty and CPC are DataForSEO estimates read from this project's stored keyword "
    "discovery jobs (newest job's row per keyword, location and language, collection date shown); a keyword without "
    "one is unknown, never 0, and the provider's difficulty is its own 0-100 top-10 scale, not ours",
    "volume_total = sum of the known member volumes; difficulty = the provider's value for the hub, the highest member "
    "value, and the volume-weighted mean over members that have both a volume and a difficulty",
    "traffic_potential = sum of member volume x the operator CTR table's position-1 rate: estimated monthly clicks if "
    "the cluster's page ranked first for every member, a CTR-model estimate, not a forecast; commercial_value_usd = sum "
    "of volume x CPC over members that have both, the provider's ad-market value, not organic revenue",
    "presets only reorder clusters: volume = volume_total; commercial = commercial_value_usd; balanced = "
    "traffic_potential x (100 - mean difficulty) / 100; a cluster whose score is unknown comes after all scored ones "
    "in the default order",
    "the hub keyword is each cluster's label; an AI-drafted name, search intents and pillar/subpage roles are shown "
    "beside it, labelled as AI-drafted, only after an owner or admin approved them for this shared-URL count and only "
    "while the cluster's keywords stay the same",
)


def identity(url):
    """The page identity of a result URL (`rank_metrics.same_page`), or None for a value that is not a URL."""
    if type(url) is not str:
        return None
    try:
        split = urlsplit(url)
        if not split.scheme or not split.netloc:
            return None
        return f"{split.scheme.lower()}://{split.netloc.lower()}{split.path or '/'}" + (
            f"?{split.query}" if split.query else "")
    except ValueError:
        return None


def _market(dimensions):
    return dimensions["location_code"], dimensions["language_code"], dimensions["device"]


def _sample(job_id, output, origins):
    """One stored SERP as a plain dict, or None when its shape is not the one `serp.parse_observation` stores."""
    try:
        dimensions = output["dimensions"]
        query = dimensions["query"]
        market = _market(dimensions)
        observed = datetime.fromisoformat(output["observed_at"])
        if (type(query) is not str or not query.strip() or type(market[0]) is not int or type(market[1]) is not str
                or market[2] not in DEVICES or type(output["rows"]) is not list):
            return None
        urls, own = {}, set()
        for row in output["rows"]:
            key = identity(row["url"])
            if key is None:
                continue
            urls.setdefault(key, row["url"])
            if _own(row["url"], origins):
                own.add(key)
        return {"job_id": job_id, "keyword": query.strip(), "key": query.strip().casefold(), "market": market,
                "observed_at": observed, "urls": urls, "own": own}
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


def latest_samples(rows, origins):
    """({(market, keyword key): newest sample}, skipped count) from (job id, output) pairs."""
    newest, skipped = {}, 0
    for job_id, output in rows:
        sample = _sample(job_id, output, origins)
        if sample is None:
            skipped += 1
            continue
        slot = (sample["market"], sample["key"])
        held = newest.get(slot)
        if held is None or (sample["observed_at"], job_id) > (held["observed_at"], held["job_id"]):
            newest[slot] = sample
    return newest, skipped


def _count(value, maximum):
    return value if type(value) is int and 0 <= value <= maximum else None


def _money(value):
    try:
        result = Decimal(value) if type(value) is str else None
    except InvalidOperation:
        return None
    return result if result is not None and result.is_finite() and result >= 0 else None


def metrics_index(jobs):
    """Newest-first `(job_id, output)` keyword-discovery outputs → {volume_key: provider facts}. The newest job's row
    for a keyword wins as a whole; a figure off the expected type or range reads as unknown (None), never 0."""
    index = {}
    for job_id, output in jobs:
        try:
            if output.get("method") != keyword_discovery.METHOD:
                continue
            location, language = output["dimensions"]["location_code"], output["dimensions"]["language_code"]
            collected = output.get("collected_at")
            for row in output["rows"]:
                if type(row.get("keyword")) is not str:
                    continue
                index.setdefault(volume_key(row["keyword"], location, language), {
                    "search_volume": _count(row.get("search_volume"), 10**12),
                    "keyword_difficulty": _count(row.get("keyword_difficulty"), 100),
                    "cpc_usd": _money(row.get("cpc_usd")), "job_id": job_id,
                    "collected_at": collected if type(collected) is str else None})
        except (AttributeError, KeyError, TypeError):
            continue
    return index


def _metrics(facts, hub, rate1, rate_reason):
    """Cluster figures from the members' provider facts (a list of dicts or None per member); Decimals until presented."""
    known = [item for item in facts if item is not None]
    volumes = [item["search_volume"] for item in known if item["search_volume"] is not None]
    difficulties = [item["keyword_difficulty"] for item in known if item["keyword_difficulty"] is not None]
    cpcs = [item["cpc_usd"] for item in known if item["cpc_usd"] is not None]
    weighted = [(item["search_volume"], item["keyword_difficulty"]) for item in known
                if item["search_volume"] is not None and item["keyword_difficulty"] is not None]
    priced = [(item["search_volume"], item["cpc_usd"]) for item in known
              if item["search_volume"] is not None and item["cpc_usd"] is not None]
    weight = sum(volume for volume, _ in weighted)
    return {
        "members": len(facts), "members_with_volume": len(volumes),
        "volume_total": sum(volumes) if volumes else None,
        "difficulty": {"hub": hub["keyword_difficulty"] if hub else None,
                       "max": max(difficulties) if difficulties else None,
                       "volume_weighted_mean": (Decimal(sum(volume * level for volume, level in weighted)) / weight
                                                if weight else None)},
        "cpc_usd_max": max(cpcs) if cpcs else None,
        "traffic_potential": (rate1 * sum(volumes) if volumes and rate1 is not None else None),
        "traffic_potential_reason": (None if volumes and rate1 is not None else
                                     rate_reason if rate1 is None else "no_volumes"),
        "commercial_value_usd": sum(volume * cpc for volume, cpc in priced) if priced else None,
    }


def _score(metrics, preset):
    """The preset's score (Decimal) or None when a figure it needs is unknown."""
    if preset == "volume":
        return None if metrics["volume_total"] is None else Decimal(metrics["volume_total"])
    if preset == "commercial":
        return metrics["commercial_value_usd"]
    if preset == "balanced":
        mean, potential = metrics["difficulty"]["volume_weighted_mean"], metrics["traffic_potential"]
        return None if mean is None or potential is None else potential * (100 - mean) / 100
    return None


def _text(value, places):
    return None if value is None else str(Decimal(value).quantize(Decimal(places), rounding=ROUND_HALF_UP))


def _present(metrics):
    return {**metrics, "difficulty": {**metrics["difficulty"],
                                      "volume_weighted_mean": _text(metrics["difficulty"]["volume_weighted_mean"], "0.1")},
            "cpc_usd_max": _text(metrics["cpc_usd_max"], "0.01"),
            "traffic_potential": _text(metrics["traffic_potential"], "0.1"),
            "commercial_value_usd": _text(metrics["commercial_value_usd"], "0.01"),
            "provider_estimate": True}


def cluster_market(samples, min_shared, facts=None, rate1=None, rate_reason="ctr_table_missing"):
    """(clusters, too_few) for the samples of one market; deterministic whatever the input order. `facts` maps
    `volume_key` to provider facts; the clusters carry raw (Decimal) `metrics` for `_present`."""
    ordered = sorted(samples, key=lambda sample: (sample["key"], sample["job_id"]))
    too_few = [sample for sample in ordered if len(sample["urls"]) < min_shared]
    usable = [sample for sample in ordered if len(sample["urls"]) >= min_shared]
    index = defaultdict(list)
    for position, sample in enumerate(usable):
        for url in sample["urls"]:
            index[url].append(position)
    shared = [Counter() for _ in usable]
    for members in index.values():
        for first in members:
            for second in members:
                if first != second:
                    shared[first][second] += 1
    related = [{other for other, count in counts.items() if count >= min_shared} for counts in shared]
    visit = sorted(range(len(usable)), key=lambda position: (-len(related[position]), position))
    assigned, clusters = set(), []
    for hub in visit:
        if hub in assigned:
            continue
        members = [hub] + sorted(position for position in related[hub] if position not in assigned)
        assigned.update(members)
        clusters.append(_cluster(usable, shared, hub, members, facts or {}, rate1, rate_reason))
    clusters.sort(key=lambda cluster: (-cluster["size"], cluster["hub"]["keyword"].casefold(), cluster["cluster_id"]))
    return clusters, too_few


def _cluster(usable, shared, hub, members, facts, rate1, rate_reason):
    hub_sample = usable[hub]
    provider = {position: facts.get(volume_key(usable[position]["keyword"], *usable[position]["market"][:2]))
                for position in members}
    counts = Counter(url for position in members for url in usable[position]["urls"])
    own = set().union(*(usable[position]["own"] for position in members))
    spelling = {}
    for position in members:
        for url, original in usable[position]["urls"].items():
            spelling.setdefault(url, original)
    common = sorted(((url, count) for url, count in counts.items() if count >= 2 and len(members) > 1),
                    key=lambda item: (-item[1], item[0]))
    listed = sorted(members, key=lambda position: (position != hub, -shared[hub][position], usable[position]["key"]))
    digest = hashlib.sha256(json.dumps([hub_sample["market"], hub_sample["key"]], sort_keys=True).encode())
    # C13.2b: a reviewed name binds the whole membership (every member, not only the listed ones).
    membership = hashlib.sha256(json.dumps([hub_sample["market"], hub_sample["key"],
                                            sorted(usable[position]["key"] for position in members)]).encode())
    return {
        "cluster_id": digest.hexdigest()[:16],
        "members_sha256": membership.hexdigest(),
        "hub": {"keyword": hub_sample["keyword"]},
        "size": len(members),
        "singleton": len(members) == 1,
        "observed_from": min(usable[position]["observed_at"] for position in members).isoformat(),
        "observed_to": max(usable[position]["observed_at"] for position in members).isoformat(),
        "common_urls": [{"url": spelling[url], "keywords": count, "own": url in own}
                        for url, count in common[:MAX_COMMON_URLS]],
        "common_urls_total": len(common),
        "members": [{"keyword": usable[position]["keyword"], "is_hub": position == hub,
                     "shared_with_hub": len(usable[position]["urls"]) if position == hub else shared[hub][position],
                     "results": len(usable[position]["urls"]), "ranks_in_top_10": bool(usable[position]["own"]),
                     "observed_at": usable[position]["observed_at"].isoformat(),
                     "search_volume": (provider[position] or {}).get("search_volume"),
                     "keyword_difficulty": (provider[position] or {}).get("keyword_difficulty"),
                     "cpc_usd": _text((provider[position] or {}).get("cpc_usd"), "0.01"),
                     "provider_collected_at": (provider[position] or {}).get("collected_at")}
                    for position in listed[:MAX_MEMBERS_LISTED]],
        "members_truncated": len(members) > MAX_MEMBERS_LISTED,
        "metrics": _metrics([provider[position] for position in members], provider[hub], rate1, rate_reason),
        "score": None,
    }


def provider_facts(project, origins, markets):
    """({volume_key: provider facts}, jobs used) from this project's newest succeeded keyword-discovery jobs in the
    given (location, language) markets whose origin is still the project's (as `rank_metrics.keyword_volumes`)."""
    if not markets:
        return {}, 0
    in_markets = Q()
    for location, language in markets:
        in_markets |= Q(input_snapshot__location_code=location, input_snapshot__language_code=language)
    jobs = JobRun.objects.filter(
        in_markets, project=project, organization_id=project.organization_id, handler=keyword_discovery.HANDLER,
        method_version=keyword_discovery.METHOD, status=JobStatus.SUCCEEDED,
    ).order_by("-pk").values_list("pk", "input_snapshot", "output")[:VOLUME_JOBS]
    rows = [(pk, output) for pk, data, output in jobs if type(data) is dict and data.get("origin") in origins]
    return metrics_index(rows), len(rows)


def _ranked(clusters, preset):
    """Clusters with their score set and, for a preset, stably reordered (unscored last)."""
    for cluster in clusters:
        score = _score(cluster["metrics"], preset)
        cluster["score"] = _text(score, "0.1")
        cluster["_raw"] = score
    if preset is not None:
        clusters.sort(key=lambda cluster: (cluster["_raw"] is None, -(cluster["_raw"] or 0)))
    for cluster in clusters:
        del cluster["_raw"]
        cluster["metrics"] = _present(cluster["metrics"])
    return clusters


def project_samples(project, origins):
    """(scanned rows, truncated, {(market, key): newest sample}, skipped) from this project's stored SERPs."""
    jobs = JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                 status=JobStatus.SUCCEEDED).order_by("-pk").values_list("pk", "output")
    rows, truncated = [], False
    for count, (job_id, output) in enumerate(jobs.iterator(chunk_size=100)):
        if count >= MAX_JOBS_SCANNED:
            truncated = True
            break
        rows.append((job_id, output))
    newest, skipped = latest_samples(rows, origins)
    return rows, truncated, newest, skipped


def find_cluster(project, cluster_id, min_shared):
    """(market, cluster) of the current cluster with this id at this shared-URL count, uncapped, or None (C13.2b)."""
    _rows, _truncated, newest, _skipped = project_samples(project, project_origins(project))
    by_market = defaultdict(list)
    for (market, _key), sample in newest.items():
        by_market[market].append(sample)
    for market in sorted(by_market):
        for cluster in cluster_market(by_market[market], min_shared)[0]:
            if cluster["cluster_id"] == cluster_id:
                return market, cluster
    return None


def project_keyword_clusters(project, *, min_shared=DEFAULT_MIN_SHARED, device=None, preset=None):
    origins = project_origins(project)
    rows, truncated, newest, skipped = project_samples(project, origins)
    by_market = defaultdict(list)
    for (market, _key), sample in newest.items():
        if device is None or market[2] == device:
            by_market[market].append(sample)
    tracked = TrackedKeyword.objects.filter(project=project)
    if device is not None:
        tracked = tracked.filter(device=device)
    unsampled = sorted(
        (item for item in tracked.order_by("keyword", "id").values("keyword", "location_code", "language_code",
                                                                   "device")[:MAX_KEYWORDS]
         if ((item["location_code"], item["language_code"], item["device"]), item["keyword"].strip().casefold())
         not in newest),
        key=lambda item: (item["location_code"], item["language_code"], item["device"], item["keyword"].casefold()))
    facts, provider_jobs = provider_facts(project, origins, {market[:2] for market in by_market})
    table, rate_reason = ctr_table()
    rate1 = table["rates"].get(1) if table is not None else None
    if table is not None and rate1 is None:
        rate_reason = "ctr_table_invalid"
    from .keyword_cluster_review import approved_reviews  # that module imports this one

    markets = []
    for market in sorted(by_market):
        clusters, too_few = cluster_market(by_market[market], min_shared, facts, rate1, rate_reason)
        clusters = _ranked(clusters, preset)
        reviews = approved_reviews(project, clusters[:MAX_CLUSTERS_LISTED], min_shared)
        for cluster in clusters[:MAX_CLUSTERS_LISTED]:
            cluster["ai_reviews"] = reviews.get(cluster["cluster_id"], [])
        markets.append({
            "location_code": market[0], "language_code": market[1], "device": market[2],
            "keywords_sampled": len(by_market[market]),
            "clusters_total": len(clusters),
            "multi_keyword_clusters": sum(1 for cluster in clusters if not cluster["singleton"]),
            "clusters": clusters[:MAX_CLUSTERS_LISTED], "clusters_truncated": len(clusters) > MAX_CLUSTERS_LISTED,
            "too_few_results": [{"keyword": sample["keyword"], "results": len(sample["urls"]),
                                 "observed_at": sample["observed_at"].isoformat()} for sample in too_few[:MAX_NOT_SAMPLED]],
            "too_few_results_total": len(too_few),
        })
    return {
        "project_id": project.pk, "method": METHOD, "min_shared": min_shared, "device": device, "preset": preset,
        "markets": markets,
        "not_sampled": [dict(item) for item in unsampled[:MAX_NOT_SAMPLED]], "not_sampled_total": len(unsampled),
        "sources": {"jobs_scanned": len(rows), "jobs_scan_truncated": truncated, "jobs_skipped_malformed": skipped,
                    "provider_jobs_used": provider_jobs},
        "ctr_table_reason": rate_reason if rate1 is None else None,
        "methodology": {"method": METHOD, "rules": list(RULES)},
    }


def _query(request):
    """(min_shared, device, preset) from strict query parameters, or None when one is malformed or repeated."""
    keys = set(request.GET)
    if keys - {"min_shared", "device", "preset"} or any(len(request.GET.getlist(key)) != 1 for key in keys):
        return None
    preset = request.GET.get("preset")
    if preset is not None and preset not in PRESETS:
        return None
    value = request.GET.get("min_shared", str(DEFAULT_MIN_SHARED))
    if not value.isascii() or not value.isdecimal() or not MIN_SHARED_RANGE[0] <= int(value) <= MIN_SHARED_RANGE[1]:
        return None
    device = request.GET.get("device")
    if device is not None and device not in DEVICES:
        return None
    return int(value), device, preset


@require_GET
def project_keyword_clusters_view(request, organization_id, project_id):
    """GET [?min_shared=1..10][&device=desktop|mobile][&preset=balanced|commercial|volume] (viewer): this project's
    keyword clusters."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Keyword clusters are unavailable.", HTTPStatus.FORBIDDEN)
    parsed = _query(request)
    if parsed is None:
        return _error("Choose a shared-URL count from 1 to 10, a device of desktop or mobile and a preset of balanced, "
                      "commercial or volume.", HTTPStatus.BAD_REQUEST)
    return _response(project_keyword_clusters(project, min_shared=parsed[0], device=parsed[1], preset=parsed[2]))
