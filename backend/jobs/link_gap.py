"""CI-07 C07.2: link gap from the stored backlink index samples (`backlink-sample-link-gap-v1`).

Read time only: no model, no provider call. The evidence is the newest succeeded `collect_backlink_index` sample of
each target (the first 20 index records, never a complete backlink profile), read through the same gate as
`backlink_compare` (method, shape, current source) and, on our side, the project's page scope. A site "links" only when
it is in the stored sample, so every statement is "in the stored sample", never "does not link". The compared
competitors are the project's configured competitor sites (at most 4), never guessed. The categories partition the
referring sites; `matches` counts the sampled competitors whose sample holds the site.
"""
from datetime import datetime, timedelta
from urllib.parse import urlsplit

from django.core.exceptions import ObjectDoesNotExist
from django.utils import timezone

from tenancy.project_scope import SourceScope

from .backlink_compare import _sample
from .backlink_index import HANDLER, LIMIT, scoped_sample
from .competitor_candidates import MAX_AGE_DAYS
from .keyword_gap import MAX_COMPETITORS, selected_competitors
from .models import JobRun, JobStatus
from .rank_metrics import project_competitors, site_host
from .rank_tracking import project_origins

METHOD = "backlink-sample-link-gap-v1"
SCAN = 100  # newest backlink snapshots of the project looked at for the newest one per target
MAX_ROWS = 500
MAX_PAGES = 3
CATEGORIES = ("best", "weak", "strong", "shared", "unique")
RULES = [
    "every_side_is_a_stored_first_20_record_index_sample_never_a_complete_backlink_profile",
    "links_means_in_the_stored_sample_not_linked_never_means_does_not_link",
    "matches_counts_the_competitors_with_a_usable_sample_whose_sample_holds_the_site",
    "a_competitor_without_a_usable_sample_is_listed_and_left_out_of_every_all_competitors_test",
    "best_is_not_in_your_sample_but_in_every_sampled_competitors_weak_is_in_some_not_all",
    "shared_is_in_your_sample_and_every_sampled_competitors_strong_is_in_yours_and_some_not_all_unique_is_yours_only",
    "your_own_sites_and_the_selected_competitors_are_never_listed_as_referring_sites",
    "your_side_follows_the_project_page_scope_competitor_samples_are_never_scope_filtered",
    "a_gap_is_a_research_lead_not_a_confirmed_link_opportunity",
]


def category_for(you, matches, sampled):
    """`you`: our sample holds the site; `matches`: sampled competitors holding it; `sampled`: sampled competitors."""
    if not you:
        return "best" if matches == sampled else "weak"
    if matches == sampled:
        return "shared"
    return "unique" if matches == 0 else "strong"


def sample_hosts(output):
    """Stored sample rows → {referring site: {retained_rows, pages}} (a leading `www.` is the same site)."""
    hosts = {}
    for row in output["rows"]:
        host = site_host(row["referring_host"])
        if not host:
            continue
        item = hosts.setdefault(host, {"retained_rows": 0, "pages": []})
        item["retained_rows"] += 1
        if len(item["pages"]) < MAX_PAGES:
            item["pages"].append(row["url_from"])
    return hosts


def link_gap(own, sources, *, own_sites, selected, defaulted, configured_total):
    """Pure core. `own`: `{state, targets_total, targets_sampled, job_ids, retained_rows, hosts}`; `sources`: one dict per
    selected site, in order, `{domain, state, sampleable, job_ids, retained_rows, has_more, provider_reported_total,
    collected_at, hosts}`. `hosts` maps a referring site to `{retained_rows, pages}`."""
    compared = [source for source in sources if source["state"] == "sampled"]
    if not selected:
        reason = "no_configured_competitors"
    elif own["state"] == "scope_invalid":
        reason = "own_scope_invalid"
    elif own["state"] != "sampled":
        reason = "no_own_sample"
    elif not compared:
        reason = "no_competitor_samples"
    else:
        reason = None
    counts, missing, rows, excluded = dict.fromkeys(CATEGORIES, 0), {}, [], 0
    if reason is None:
        skip = set(own_sites) | set(selected)
        union = set(own["hosts"]).union(*(source["hosts"] for source in compared))
        excluded = len(union & skip)
        for host in sorted(union - skip):
            you = host in own["hosts"]
            matches = sum(host in source["hosts"] for source in compared)
            name = category_for(you, matches, len(compared))
            counts[name] += 1
            if not you:
                missing[str(matches)] = missing.get(str(matches), 0) + 1
            rows.append({"host": host, "you": you, "you_retained_rows": own["hosts"][host]["retained_rows"] if you else 0,
                         "competitors": [{"domain": source["domain"],
                                          "linked": None if source["state"] != "sampled" else host in source["hosts"],
                                          "retained_rows": source["hosts"].get(host, {}).get("retained_rows", 0),
                                          "pages": source["hosts"].get(host, {}).get("pages", [])}
                                         for source in sources],
                         "matches": matches, "category": name})
        rows.sort(key=lambda row: (CATEGORIES.index(row["category"]), -row["matches"], row["host"]))
    return {"method": METHOD, "evidence": "newest_stored_backlink_index_sample_per_target", "reason": reason,
            "window_days": MAX_AGE_DAYS, "sample_limit": LIMIT,
            "competitors": {"selected": list(selected), "defaulted": defaulted, "configured_total": configured_total,
                            "max": MAX_COMPETITORS},
            "own": {key: own[key] for key in ("state", "targets_total", "targets_sampled", "job_ids", "retained_rows")},
            "sources": [{key: value for key, value in source.items() if key != "hosts"} for source in sources],
            "sampled_competitors": len(compared), "excluded_sites": excluded, "counts": counts,
            "missing_by_matches": dict(sorted(missing.items(), key=lambda item: int(item[0]))),
            "rows": rows[:MAX_ROWS], "rows_total": len(rows), "truncated": len(rows) > MAX_ROWS, "max_rows": MAX_ROWS,
            "categories": list(CATEGORIES), "rules": RULES}


def _key(job):
    snapshot, config = job.input_snapshot, job.config_snapshot
    scope = snapshot.get("scope") if type(snapshot) is dict else None
    proof = config.get("target_source") if type(config) is dict else None
    host = proof.get("hostname") if type(proof) is dict else None
    return (scope, host) if scope in {"project", "competitor"} and type(host) is str and host else None


def _collected(output):
    value = output.get("collected_at")
    try:
        moment = datetime.fromisoformat(value) if type(value) is str else None
    except ValueError:
        return None
    return moment if moment is not None and moment.tzinfo is not None else None


def _evaluate(job, scope, now):
    """(state, output): `sampled` with the scope-filtered stored output, else why the sample is not usable."""
    output = _sample(job)
    collected = None if output is None else _collected(output)
    if collected is None:
        return "unavailable", None
    if collected < now - timedelta(days=MAX_AGE_DAYS):
        return "stale", None
    return "sampled", scoped_sample(job, output, scope)


def _side_state(states):
    for state in ("sampled", "stale", "unavailable"):
        if state in states:
            return state
    return "no_sample"


def _configured_hosts(project):
    try:
        configured = project.configuration.competitor_origins
    except ObjectDoesNotExist:
        return set()
    hosts = set()
    for origin in configured if type(configured) is list else []:
        try:
            hosts.add((urlsplit(origin).hostname or "").lower() if type(origin) is str else "")
        except ValueError:
            continue
    return hosts


def project_link_gap(project, requested=None, *, now=None):
    """The project's link gap against its configured competitors from its own stored backlink samples only."""
    now = now or timezone.now()
    selected, defaulted, configured_total = selected_competitors(project, requested)
    origins = project_origins(project)
    own_sites = set()
    for origin in origins:
        try:
            own_sites.add(site_host(urlsplit(origin).hostname))
        except ValueError:
            continue
    newest = {}
    for job in JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                     status=JobStatus.SUCCEEDED).select_related("project__organization", "actor"
                                                                                ).order_by("-pk")[:SCAN]:
        key = _key(job)
        if key is not None and key not in newest:
            newest[key] = job
    scope = SourceScope(project)

    def side(jobs):
        states, hosts, ids, rows, last = [], {}, [], 0, []
        for job in jobs:
            state, output = _evaluate(job, scope, now)
            states.append(state)
            if output is None:
                continue
            ids.append(job.pk)
            rows += len(output["rows"])
            last.append(output)
            for host, item in sample_hosts(output).items():
                merged = hosts.setdefault(host, {"retained_rows": 0, "pages": []})
                merged["retained_rows"] += item["retained_rows"]
                merged["pages"] = (merged["pages"] + item["pages"])[:MAX_PAGES]
        return _side_state(states), hosts, sorted(ids), rows, last

    state, hosts, ids, rows, _ = side([job for (kind, _host), job in newest.items() if kind == "project"])
    own = {"state": "scope_invalid" if scope.withheld else state, "targets_total": len(origins),
           "targets_sampled": len(ids), "job_ids": ids, "retained_rows": rows, "hosts": hosts}
    configured = _configured_hosts(project)
    sources = []
    for site in selected:
        state, hosts, ids, rows, outputs = side([job for (kind, host), job in newest.items()
                                                 if kind == "competitor" and site_host(host) == site])
        collected = sorted(value for value in (_collected(output) for output in outputs) if value is not None)
        sources.append({"domain": site, "state": state, "sampleable": site in configured, "job_ids": ids,
                        "retained_rows": rows,
                        "has_more": any(output.get("has_more") is not False for output in outputs) if outputs else None,
                        "provider_reported_total": outputs[0].get("provider_reported_total") if len(outputs) == 1 else None,
                        "collected_at": collected[0].isoformat() if collected else None, "hosts": hosts})
    data = link_gap(own, sources, own_sites=own_sites, selected=selected, defaulted=defaulted,
                    configured_total=configured_total)
    data["competitors"]["configured"] = list(project_competitors(project)[0])
    return data
