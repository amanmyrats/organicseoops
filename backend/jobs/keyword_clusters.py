"""C13.1 keyword clusters (`keyword-clusters-v1`): keywords whose Google top-10 organic results share URLs.

Read at request time from the project's succeeded `collect_serp` jobs (the stored, parsed top-10 organic rows; rank
tracking runs and manual observations alike). No model, nothing is written, no request leaves the platform, and no AI
is involved: naming, pillar/subpage roles, presets and difficulty belong to C13.2. Only SERPs of the same market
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
from http import HTTPStatus
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .models import JobRun, JobStatus, TrackedKeyword
from .rank_tracking import MAX_KEYWORDS, _own, project_origins
from .site_health_api import _error, _response

METHOD = "keyword-clusters-v1"
HANDLER = "collect_serp"
DEFAULT_MIN_SHARED = 3
MIN_SHARED_RANGE = (1, 10)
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


def cluster_market(samples, min_shared):
    """(clusters, too_few) for the samples of one market; deterministic whatever the input order."""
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
        clusters.append(_cluster(usable, shared, hub, members))
    clusters.sort(key=lambda cluster: (-cluster["size"], cluster["hub"]["keyword"].casefold(), cluster["cluster_id"]))
    return clusters, too_few


def _cluster(usable, shared, hub, members):
    hub_sample = usable[hub]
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
    return {
        "cluster_id": digest.hexdigest()[:16],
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
                     "observed_at": usable[position]["observed_at"].isoformat()}
                    for position in listed[:MAX_MEMBERS_LISTED]],
        "members_truncated": len(members) > MAX_MEMBERS_LISTED,
    }


def project_keyword_clusters(project, *, min_shared=DEFAULT_MIN_SHARED, device=None):
    origins = project_origins(project)
    jobs = JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                 status=JobStatus.SUCCEEDED).order_by("-pk").values_list("pk", "output")
    rows, truncated = [], False
    for count, (job_id, output) in enumerate(jobs.iterator(chunk_size=100)):
        if count >= MAX_JOBS_SCANNED:
            truncated = True
            break
        rows.append((job_id, output))
    newest, skipped = latest_samples(rows, origins)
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
    markets = []
    for market in sorted(by_market):
        clusters, too_few = cluster_market(by_market[market], min_shared)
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
        "project_id": project.pk, "method": METHOD, "min_shared": min_shared, "device": device,
        "markets": markets,
        "not_sampled": [dict(item) for item in unsampled[:MAX_NOT_SAMPLED]], "not_sampled_total": len(unsampled),
        "sources": {"jobs_scanned": len(rows), "jobs_scan_truncated": truncated, "jobs_skipped_malformed": skipped},
        "methodology": {"method": METHOD, "rules": list(RULES)},
    }


def _query(request):
    """(min_shared, device) from strict query parameters, or None when one is malformed or repeated."""
    keys = set(request.GET)
    if keys - {"min_shared", "device"} or any(len(request.GET.getlist(key)) != 1 for key in keys):
        return None
    value = request.GET.get("min_shared", str(DEFAULT_MIN_SHARED))
    if not value.isascii() or not value.isdecimal() or not MIN_SHARED_RANGE[0] <= int(value) <= MIN_SHARED_RANGE[1]:
        return None
    device = request.GET.get("device")
    if device is not None and device not in DEVICES:
        return None
    return int(value), device


@require_GET
def project_keyword_clusters_view(request, organization_id, project_id):
    """GET [?min_shared=1..10][&device=desktop|mobile] (viewer): this project's keyword clusters."""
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
        return _error("Choose a shared-URL count from 1 to 10 and a device of desktop or mobile.",
                      HTTPStatus.BAD_REQUEST)
    return _response(project_keyword_clusters(project, min_shared=parsed[0], device=parsed[1]))
