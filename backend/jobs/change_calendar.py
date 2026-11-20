"""C04.3 change calendar (`change-calendar-v1`): one project's changes grouped by UTC day, derived at read time from
stored snapshots (no model, nothing is built or written).

Each event compares one snapshot with the source's previous stored snapshot (which may be older than the month) and
is dated by the UTC day the later one completed. One event per snapshot, never merged across snapshots of a day.
A source's first snapshot ever has no baseline and no counts. Sources a later sub-task adds are listed in
`sources_not_included`. An empty day means nothing was observed by the included sources, never "no change".

Rank moves (C04.3b) are not snapshot-shaped: each tracked keyword is its own series sampled once per period, so the
source serves one event per UTC day of samples, counting each keyword's newest sample that day against its own previous
earlier-period sample (`rank_metrics.diff_state`). Different keywords are different series, so a day's counts never add
two snapshots of one series together. Referring domains (C04.3b) are one event per stored backlink index sample, paired
with the previous eligible sample of the same target by job id, as `…/backlinks/compare/` pairs them without `base`.
CrUX regressions (C04.3c) are one event per stored CrUX history observation, dated by its collection time: each
observation carries its own baseline (its previous 28-day field period), assessed by the existing material threshold
policy for the requesting user, so the integrity and credential fences of the CrUX readers apply unchanged.
"""
import re
from datetime import UTC, datetime
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import OuterRef, Subquery
from django.utils import timezone
from django.views.decorators.http import require_GET

from tenancy.services import Action

from . import rank_metrics
from .backlink_compare import METHOD as BACKLINK_METHOD
from .backlink_compare import _hosts, _sample, _target, compare_members
from .backlink_index import HANDLER as BACKLINK_HANDLER
from .crawl_pages_compare import METHOD as PAGES_METHOD
from .crawl_pages_compare import _eligible, crawl_pages_compare
from .crux_threshold_policy import METHOD as CRUX_METHOD
from .crux_threshold_policy import current_material_crux_source
from .models import JobRun, JobStatus, PerformanceObservationSnapshot, RankObservation, SiteHealthSnapshot
from .rank_tracking import MAX_KEYWORDS
from .site_health import METHOD_VERSION, active_suppressions, compare_health, snapshot_summary
from .site_health_api import _authorized_project, _error, _response

METHOD = "change-calendar-v1"
MAX_SNAPSHOTS = 62  # per source and month: two crawls a day
NOT_INCLUDED = ()
PAGE_STATES = ("new", "lost", "entered", "left", "unchanged")
CRUX_STATES = ("material_threshold_worsening_candidate", "below_material_change_floor",
               "no_threshold_worsening_observed", "incomparable_source_periods",
               "unknown_insufficient_eligible_periods", "unknown_relative_zero_baseline",
               "unknown_exact_numeric_precision")
# The stored dimensions that make two observations the same field series (target URL included, never served).
CRUX_SERIES = ("source", "method", "form_factor", "observed_grain", "observed_key", "collection_timezone")
ISSUE_STATES = ("new", "fixed", "not_reevaluated", "persisting")
RANK_STATES = ("improved", "declined", "unchanged", "entered", "left", "not_comparable", "no_baseline")
HOST_STATES = ("entered", "left", "unchanged")
MAX_RANK_SAMPLES = MAX_KEYWORDS * 31  # one sample per keyword and day for a whole month
MAX_BACKLINK_SCAN = 200  # newest backlink index jobs created before the month end, checked for eligibility
_MONTH = re.compile(r"^(\d{4})-(\d{2})$")
RULES = (
    "each event is dated by the UTC day its later snapshot completed and compares it with that source's previous "
    "stored snapshot, which can be older than the month; its base and base date are shown",
    "one event per snapshot: several crawls on one day are never added together",
    "pages and audit issues: a source's first snapshot has no baseline and no counts, never new",
    "pages: page membership between two completed crawls (crawl-pages-compare-v1); new/lost only where the crawl "
    "lacking the page answered it definitely or was complete with the same seeds, otherwise entered/left the "
    "crawled set; lost means no longer found as a page by the crawl, never deleted",
    "audit issues: stored site health snapshots only (reads never build one), compared with the previous stored "
    "snapshot under the project's current suppressions; fixed only where the later crawl evaluated the URL, "
    "otherwise not re-evaluated; inexact counts are lower bounds",
    "a crawl without a site health snapshot has no audit event: not scored, never no change",
    "rank moves: one event per UTC day on which tracked keywords were sampled; each keyword's newest sample that day "
    "is compared with its own previous sample from an earlier period, which can be older than the month, so the base "
    "differs per keyword and its earliest and latest period are shown; only the returned top 10 is collected, so "
    "entering or leaving it reads entered/left, never new/lost, and outside it on both sides is not comparable; a "
    "keyword without an earlier sample has no baseline; counts are keywords, never snapshots added together",
    f"rank moves read at most {MAX_RANK_SAMPLES} samples per month, newest first; truncated says older days were "
    "left out, and a day read only in part is left out rather than shown with partial counts",
    "referring domains: one event per stored backlink index sample, dated by its collection time and compared with "
    "the previous eligible sample of the same scope and hostname by job id; referring hosts (hostnames, not "
    "registrable domains) entered or left the 20-record sample, never gained or lost; a target's first sample has no "
    "baseline; samples whose target source is no longer current are not shown",
    f"referring domains check at most {MAX_BACKLINK_SCAN} newest backlink index jobs; truncated says older ones were "
    "not read, and a sample whose earlier one was not read says baseline not loaded, never no baseline",
    "CrUX regressions: one event per stored CrUX history observation, dated by the UTC day it was collected, not by "
    "the day a metric worsened; each observation compares its own two latest 28-day field periods (its base), so a "
    "first collection still has a base; per metric, a material threshold-worsening candidate needs a worse grade plus "
    "both the absolute and the 20% relative floor, and is a field-data candidate, never a confirmed or causal SEO "
    "regression; sample size and significance are unknown",
    "CrUX regressions: collecting the same page, form factor and periods again repeats the same comparison; such an "
    "event names the earlier collection it repeats, checked only against collections shown in the same month",
    "CrUX regressions: an observation whose original source cannot be verified, or whose launching member, key or "
    "source is no longer current, is listed as not assessed, never as no worsening",
    f"pages, audit issues and CrUX regressions: at most {MAX_SNAPSHOTS} snapshots per source and month, newest "
    "first; truncated says older ones were left out",
    "every compared snapshot is an event, even with zero changes; an empty day means no included source completed "
    "a snapshot that day (nothing observed), never that nothing changed; sources not yet included are listed",
)


def month_window(value, now=None):
    """(label, start, end) of a `YYYY-MM` UTC month; None means the current one."""
    if value is None:
        now = now or timezone.now()
        year, month = now.astimezone(UTC).year, now.astimezone(UTC).month
    else:
        match = _MONTH.match(value) if value.isascii() else None
        if match is None:
            raise ValidationError("Choose a month as YYYY-MM.")
        year, month = int(match[1]), int(match[2])
        if not (2000 <= year <= 2100 and 1 <= month <= 12):
            raise ValidationError("Choose a month as YYYY-MM.")
    start = datetime(year, month, 1, tzinfo=UTC)
    end = datetime(year + month // 12, month % 12 + 1, 1, tzinfo=UTC)
    return f"{year:04d}-{month:02d}", start, end


def pairs(items, start, completed, limit=MAX_SNAPSHOTS):
    """`items`: up to `limit + 1` snapshots completed before the window end, newest first.

    Returns ([(item, previous or None)] for the newest `limit` items inside the window, truncated). The item after
    the last one shown is its previous snapshot, inside or before the window; without one the item has no baseline.
    """
    shown = [item for item in items[:limit] if completed(item) >= start]
    truncated = len(items) > limit and completed(items[limit]) >= start
    return [(item, items[index + 1] if index + 1 < len(items) else None) for index, item in enumerate(shown)], truncated


def group_days(events):
    """Events (each with an ISO `at`) grouped by UTC day, days and events in time order."""
    days = {}
    for event in sorted(events, key=lambda item: (item["at"], item["source"], item["snapshot_id"])):
        day = datetime.fromisoformat(event["at"]).astimezone(UTC).date().isoformat()
        days.setdefault(day, []).append(event)
    return [{"date": day, "events": items} for day, items in days.items()]


def _iso(value):
    return value.astimezone(UTC).isoformat()


def page_events(project, start, end):
    runs = list(_eligible(project).filter(completed_at__lt=end).order_by("-completed_at", "-pk")[:MAX_SNAPSHOTS + 1])
    shown, truncated = pairs(runs, start, lambda run: run.completed_at)
    scored = set(SiteHealthSnapshot.objects.filter(project=project, method_version=METHOD_VERSION,
                                                   crawl_run__in=[run for run, _ in shown])
                 .values_list("crawl_run_id", flat=True))
    events = []
    for run, previous in shown:
        result = crawl_pages_compare(project, previous, run)
        events.append({
            "source": "pages", "snapshot_id": run.pk, "at": _iso(run.completed_at), "crawl_run_id": run.pk,
            "base": None if previous is None else {"crawl_run_id": previous.pk, "at": _iso(previous.completed_at),
                                                   "coverage_state": result["base"]["coverage_state"]},
            "counts": None if previous is None else {state: result["counts"][state] for state in PAGE_STATES},
            "seeds_match": result["seeds_match"], "coverage_state": result["target"]["coverage_state"],
            "status": run.job.status, "site_health_scored": run.pk in scored})
    return events, truncated


def audit_events(project, start, end):
    snapshots = list(SiteHealthSnapshot.objects.filter(project=project, method_version=METHOD_VERSION,
                                                       crawl_run__completed_at__lt=end)
                     .select_related("crawl_run").order_by("-crawl_run__completed_at", "-crawl_run_id")
                     [:MAX_SNAPSHOTS + 1])
    shown, truncated = pairs(snapshots, start, lambda item: item.crawl_run.completed_at)
    suppressed = active_suppressions(project)
    events = []
    for snapshot, previous in shown:
        summary = snapshot_summary(snapshot, suppressed)
        event = {"source": "audit_issues", "snapshot_id": snapshot.pk, "at": _iso(snapshot.crawl_run.completed_at),
                 "crawl_run_id": snapshot.crawl_run_id, "score": summary["score"], "band": summary["band"],
                 "base": None, "counts": None, "exact": None, "score_change": None}
        if previous is not None:
            result = compare_health(previous, snapshot, suppressed)
            event.update(base={"crawl_run_id": previous.crawl_run_id, "at": _iso(previous.crawl_run.completed_at),
                               "score": result["base"]["score"]},
                         counts={state: result["totals"][state] for state in ISSUE_STATES},
                         exact=result["exact"], score_change=result["score_change"])
        events.append(event)
    return events, truncated


def rank_events(project, start, end, limit=MAX_RANK_SAMPLES):
    """One event per UTC day of rank samples (`observed_at`) in the window, from this project's tracked keywords."""
    scoped = RankObservation.objects.filter(project_id=project.pk, keyword__project_id=project.pk)
    previous = scoped.filter(keyword_id=OuterRef("keyword_id"), period_start__lt=OuterRef("period_start")).order_by(
        "-period_start", "-observed_at", "-id")
    fields = ("id", "keyword_id", "period_start", "observed_at", "position")
    rows = list(scoped.filter(observed_at__gte=start, observed_at__lt=end)
                .annotate(previous_id=Subquery(previous.values("id")[:1]))
                .order_by("-observed_at", "-id").values(*fields, "previous_id")[:limit + 1])
    truncated = len(rows) > limit
    if truncated:  # the day of the first unread sample was read only in part: leave it out
        cut = rows[limit]["observed_at"].astimezone(UTC).date()
        rows = [row for row in rows[:limit] if row["observed_at"].astimezone(UTC).date() > cut]
    bases = {row["id"]: row for row in RankObservation.objects.filter(
        id__in={row["previous_id"] for row in rows if row["previous_id"]}).values(*fields)}
    newest = {}  # (day, keyword) -> the keyword's newest sample that day
    for row in rows:
        key = (row["observed_at"].astimezone(UTC).date(), row["keyword_id"])
        if key not in newest or rank_metrics._key(row) > rank_metrics._key(newest[key]):
            newest[key] = row
    days = {}
    for (day, _), row in newest.items():
        days.setdefault(day, []).append((row, bases.get(row["previous_id"])))
    events = []
    for day, samples in days.items():
        counts = dict.fromkeys(RANK_STATES, 0)
        for row, base in samples:
            counts[rank_metrics.diff_state(row, base)] += 1
        periods = sorted(base["period_start"] for _, base in samples if base is not None)
        events.append({"source": "rank_moves", "snapshot_id": None, "date": day.isoformat(),
                       "at": _iso(max(row["observed_at"] for row, _ in samples)), "keywords_sampled": len(samples),
                       "base": {"per_keyword": True, "earliest_period_start": periods[0].isoformat(),
                                "latest_period_start": periods[-1].isoformat()} if periods else None,
                       "counts": counts})
    return events, truncated


def _collected_at(output):
    try:
        value = datetime.fromisoformat(output["collected_at"])
    except (KeyError, TypeError, ValueError):
        return None
    return value if value.tzinfo is not None else None


def referring_domain_events(project, start, end, limit=MAX_BACKLINK_SCAN):
    """One event per eligible backlink index sample collected in the window, per target (scope + hostname). Every
    eligible scanned sample can be a base, even one collected after the window, as the compare endpoint pairs by id."""
    jobs = list(JobRun.objects.filter(project=project, organization_id=project.organization_id,
                                      handler=BACKLINK_HANDLER, status=JobStatus.SUCCEEDED,
                                      cancellation__isnull=True, created_at__lt=end)
                .select_related("project__organization", "actor").order_by("-pk")[:limit + 1])
    truncated = len(jobs) > limit
    samples = []  # newest job id first
    for job in jobs[:limit]:
        output = _sample(job)
        at = _collected_at(output) if output is not None else None
        if at is not None:
            samples.append((job, output, at))
    events = []
    for index, (job, output, at) in enumerate(samples):
        if not start <= at < end:
            continue
        target = _target(job)
        previous = next((item for item in samples[index + 1:] if _target(item[0]) == target), None)
        event = {"source": "referring_domains", "snapshot_id": job.pk, "job_id": job.pk, "at": _iso(at),
                 "scope": target[0], "hostname": target[1], "base": None, "counts": None,
                 "baseline_not_loaded": previous is None and truncated}
        if previous is not None:
            _, counts = compare_members(_hosts(previous[1]), _hosts(output))
            event.update(base={"job_id": previous[0].pk, "at": _iso(previous[2])},
                         counts={state: counts[state] for state in HOST_STATES})
        events.append(event)
    return events, truncated


def _crux_period(observation):
    return {"start": observation["period"]["start"], "end": observation["period"]["end"]}


def _crux_side(observation):
    return {"p75": observation["p75"], "grade": observation["grade"], "state": observation["state"]}


def _crux_assessed(event, material):
    source = material["source"]
    comparisons = source["comparisons"]
    paired = next((item["observations"] for item in comparisons if len(item["observations"]) == 2), None)
    counts = dict.fromkeys(CRUX_STATES, 0)
    metrics = []
    for comparison, row in zip(comparisons, material["rows"], strict=True):
        counts[row["state"]] += 1
        sides = comparison["observations"]
        metrics.append({"metric": row["metric"], "unit": row["unit"], "state": row["state"],
                        "absolute_increase": row["absolute_increase"],
                        "previous": _crux_side(sides[0]) if len(sides) == 2 else None,
                        "current": _crux_side(sides[-1]) if sides else None})
    event.update(state="assessed", form_factor=source["form_factor"], observed_grain=source["observed_grain"],
                 origin_fallback=source["origin_fallback"],
                 period_contract=comparisons[0]["period_contract"] if comparisons else None,
                 base=_crux_period(paired[0]) if paired else None, period=_crux_period(paired[1]) if paired else None,
                 counts=counts, metrics=metrics)


def crux_events(project, actor, start, end, limit=MAX_SNAPSHOTS):
    """One event per CrUX history observation of this project collected in the window (newest `limit`), each
    assessed by the material threshold policy for `actor`. A failed assessment is listed as not assessed."""
    rows = list(PerformanceObservationSnapshot.objects.filter(
        project_id=project.pk, job__project_id=project.pk, job__organization_id=project.organization_id,
        source="crux_history", collected_at__gte=start, collected_at__lt=end)
        .order_by("-collected_at", "-pk").values("pk", "job_id", "collected_at", "output")[:limit + 1])
    truncated = len(rows) > limit
    events, series = [], []
    for row in rows[:limit]:
        event = {"source": "crux_regressions", "snapshot_id": row["pk"], "observation_id": row["pk"],
                 "job_id": row["job_id"], "at": _iso(row["collected_at"]), "method": CRUX_METHOD,
                 "state": "not_assessed_source_needs_review", "form_factor": None, "observed_grain": None,
                 "origin_fallback": None, "period_contract": None, "base": None, "period": None, "counts": None,
                 "metrics": [], "same_periods_as": None}
        key = None
        try:
            material = current_material_crux_source(project=project, actor=actor, observation_id=row["pk"])
        except PermissionDenied:
            event["state"] = "not_assessed_source_not_current"
        except ValidationError:
            pass
        else:
            if material["state"] == "unknown_original_raw_integrity":
                event["state"] = "not_assessed_original_integrity_unknown"
            else:
                _crux_assessed(event, material)
                output = row["output"] if type(row["output"]) is dict else {}
                if event["period"] is not None:
                    key = (*(output.get(name) for name in CRUX_SERIES), event["base"]["start"],
                           event["base"]["end"], event["period"]["start"], event["period"]["end"])
        events.append(event)
        series.append(key)
    for index, key in enumerate(series):  # newest first: the earlier copy is further down the list
        if key is not None:
            events[index]["same_periods_as"] = next(
                (events[later]["observation_id"] for later in range(index + 1, len(series)) if series[later] == key),
                None)
    return events, truncated


def change_calendar(project, window, actor):
    """`window` is `month_window(...)`; `actor` is the reading user (the CrUX readers check it themselves)."""
    label, start, end = window
    pages, pages_truncated = page_events(project, start, end)
    audits, audits_truncated = audit_events(project, start, end)
    ranks, ranks_truncated = rank_events(project, start, end)
    hosts, hosts_truncated = referring_domain_events(project, start, end)
    crux, crux_truncated = crux_events(project, actor, start, end)
    return {"method": METHOD, "month": label, "start": _iso(start), "end": _iso(end), "timezone": "UTC",
            "sources": [{"source": "pages", "method": PAGES_METHOD, "truncated": pages_truncated},
                        {"source": "audit_issues", "method": METHOD_VERSION, "truncated": audits_truncated},
                        {"source": "rank_moves", "method": rank_metrics.METHOD, "truncated": ranks_truncated},
                        {"source": "referring_domains", "method": BACKLINK_METHOD, "truncated": hosts_truncated},
                        {"source": "crux_regressions", "method": CRUX_METHOD, "truncated": crux_truncated}],
            "sources_not_included": list(NOT_INCLUDED), "days": group_days(pages + audits + ranks + hosts + crux),
            "methodology": {"method": METHOD, "rules": list(RULES)}}


@require_GET
def project_change_calendar(request, organization_id, project_id):
    """GET [?month=YYYY-MM] (viewer): the project's changes per UTC day in that month (default: the current one)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    try:
        keys = set(request.GET)
        if keys - {"month"} or any(len(request.GET.getlist(key)) != 1 for key in keys):
            raise ValidationError("Choose a month.")
        window = month_window(request.GET.get("month"))
    except ValidationError:
        return _error("Choose a month as YYYY-MM.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **change_calendar(project, window, request.user)})
