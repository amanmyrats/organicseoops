"""CI-03 C03.6f1: one tracked keyword's rank history from stored `RankObservation` rows, with change markers.

One point per sampled period (the period's newest sample, the same tie-break as `rank_metrics._key`). A sample not in
the returned top 10 is a point with `position: None`, never 11 and never a gap; a gap is a period with no sample.
Observations do not store the cadence they were sampled under, so gaps are judged against the current schedule
(the campaign's cadence, else the default weekly one) and are labelled that way: a cadence change can make older
spacing read as a gap or hide one. Nothing is interpolated. Markers are the draft pull requests this app opened for
the project (the only change events stored); merges and deployments are not recorded anywhere, so they are served as
`not_stored`. A marker carries only what the repository list serves without a current source (job id and the time
the publication job was created), never the PR number, URL or repository.
"""
from datetime import datetime, time, timezone as dt_timezone

from django.db.models import F, Window
from django.db.models.functions import RowNumber
from django.utils import timezone

from .models import JobRun, JobStatus, RankObservation, RankTrackingCampaign
from .rank_metrics import _key
from .rank_tracking import CADENCE_DAYS, period_start

METHOD = "rank-history-v1"
MAX_POINTS = 120
MAX_EVENTS = 20
DEFAULT_CADENCE = "weekly"
EVENT_SOURCES = {"repository_draft_pr": "stored", "merge": "not_stored", "deploy": "not_stored"}
NOTES = ["position_is_sampled_rank_group", "not_in_top_10_is_a_sample_not_a_gap",
         "one_point_per_period_newest_sample", "gaps_relative_to_current_schedule", "never_interpolated",
         "events_are_draft_prs_opened_by_this_app_not_merges_or_deploys"]
RULES = {
    "point": "one point per sampled period: the period's newest sample (observed_at, then id)",
    "gap_before": "days between this point's period start and the previous point's > interval_days of the current "
                  "schedule",
    "trailing_gap": "days between the latest point's period start and the current period start > interval_days",
}


def history_points(observations, interval_days):
    """Plain rows (`id`, `period_start`, `observed_at`, `position`, `landing_url`) → oldest-first points."""
    newest = {}
    for row in sorted(observations, key=_key):
        newest[row["period_start"]] = row
    points, previous = [], None
    for period in sorted(newest):
        row = newest[period]
        points.append({"observation_id": row["id"], "period_start": period.isoformat(),
                       "observed_at": row["observed_at"].isoformat(), "in_top_10": row["position"] is not None,
                       "position": row["position"], "landing_url": row["landing_url"] or None,
                       "gap_before": previous is not None and (period - previous).days > interval_days})
        previous = period
    return points


def trailing_gap(points, interval_days, current_start):
    """True when at least one whole period of the current schedule passed after the latest point without a sample."""
    if not points:
        return False
    latest = datetime.fromisoformat(points[-1]["period_start"]).date()
    return (current_start - latest).days > interval_days


def draft_pr_events(project, since):
    """Draft PRs this app opened for the project since `since`, newest first (≤ MAX_EVENTS, plus a truncated flag)."""
    from .repository_analysis import HANDLER
    from .repository_publication import OPERATION
    jobs = JobRun.objects.filter(
        project=project, organization_id=project.organization_id, handler=HANDLER,
        input_snapshot__operation=OPERATION, status=JobStatus.SUCCEEDED, output__has_key="publication",
        created_at__gte=since,
    ).order_by("-created_at", "-id").values("id", "created_at", "output__publication__pull_request")[:MAX_EVENTS + 1]
    rows = [row for row in jobs if isinstance(row["output__publication__pull_request"], dict)]
    return ([{"kind": "repository_draft_pr_opened", "job_id": row["id"], "created_at": row["created_at"].isoformat()}
             for row in rows[:MAX_EVENTS]], len(rows) > MAX_EVENTS)


def keyword_history(project, keyword, now=None):
    now = now or timezone.now()
    campaign = RankTrackingCampaign.objects.filter(project=project).first()
    cadence = campaign.cadence if campaign else DEFAULT_CADENCE
    interval = CADENCE_DAYS[cadence]
    current_start = period_start(now, cadence).date()
    rows = list(RankObservation.objects.filter(project=project, keyword=keyword).annotate(
        newest=Window(RowNumber(), partition_by=[F("period_start")],
                      order_by=[F("observed_at").desc(), F("id").desc()]),
    ).filter(newest=1).order_by("-period_start").values(
        "id", "period_start", "observed_at", "position", "landing_url")[:MAX_POINTS + 1])
    points = history_points(rows[:MAX_POINTS], interval)
    events, events_truncated = ([], False) if not points else draft_pr_events(
        project, datetime.combine(datetime.fromisoformat(points[0]["period_start"]).date(), time.min,
                                  tzinfo=dt_timezone.utc))
    return {"method": METHOD,
            "keyword": {"keyword_id": keyword.pk, "keyword": keyword.keyword, "location_code": keyword.location_code,
                        "language_code": keyword.language_code, "device": keyword.device,
                        "target_url": keyword.target_url or None},
            "schedule": {"cadence": cadence, "interval_days": interval, "source": "campaign" if campaign else "default",
                         "enabled": bool(campaign and campaign.enabled)},
            "current_period_start": current_start.isoformat(), "points": points, "truncated": len(rows) > MAX_POINTS,
            "max_points": MAX_POINTS, "trailing_gap": trailing_gap(points, interval, current_start),
            "events": events, "events_truncated": events_truncated, "max_events": MAX_EVENTS,
            "event_sources": EVENT_SOURCES, "rules": RULES, "notes": NOTES}
