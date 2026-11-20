"""CI-03 C03.5a: read-only daily rank alert candidates from stored `RankObservation` rows, never send authority.

Two deterministic, change-based kinds over observations recorded (`created_at`) in the completed UTC day, after the
recipient's alert intent, each compared with the keyword's previous observation (the newest one from an earlier
period, recorded before the day's end; `rank_metrics.latest_pair` order):
- `lost`: the previous observation was in the returned top 10 and this one is not (`rank_metrics.movement` "lost").
  "Not observed in the returned top 10" is never "unranked": the transport collects depth 10 only.
- `outranked`: the observation's target URL snapshot is set, one of our URLs is in the returned top 10 and our best
  one is not the target page (`rank_metrics.same_page`, the rule `target_mismatch` uses: an alias host, another scheme
  or a trailing slash is another URL, because search engines index those separately). It fires only when the previous
  observation was not already outranked for the same target (a first observation fires), so a persisting mismatch
  alerts once. `landing_variant_of_target` marks a best URL that differs from the target only by scheme, host or a
  trailing slash (a canonicalization signal, not a different page).
Rows carry ids, kinds, periods and positions only: no keyword text or URLs reach the digest or its email.
"""
from datetime import timedelta, timezone as utc
from hashlib import sha256
import json
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import OuterRef, Subquery
from django.utils import timezone

from tenancy.services import Action, require_project_action
from .alert_delivery_source import _binding
from .models import RankObservation, TrackedKeyword
from .rank_metrics import movement, same_page


METHOD = "optional-daily-rank-alert-source-v1"
SCOPE = "post_intent_rank_observations_recorded_in_completed_utc_day_returned_top10_only_not_unranked_or_send_authority"
FAMILY = "rank_tracking"
CANDIDATES = 500  # At most one observation per tracked keyword (≤500) per period.
ROWS = 20
KINDS = ("lost", "outranked")
_FIELDS = ("id", "keyword_id", "period_start", "observed_at", "created_at", "position", "landing_url",
           "own_results", "target_url")


def _read(project, start, end, intent_at):
    """(candidates, previous by id): the day's post-intent observations, newest first, and their previous ones."""
    scoped = RankObservation.objects.filter(project_id=project.pk, keyword__project_id=project.pk)
    previous = scoped.filter(keyword_id=OuterRef("keyword_id"), period_start__lt=OuterRef("period_start"),
                             created_at__lt=end).order_by("-period_start", "-observed_at", "-id").values("id")[:1]
    candidates = list(scoped.filter(created_at__gte=start, created_at__lt=end).filter(created_at__gte=intent_at)
                      .annotate(previous_id=Subquery(previous)).order_by("-created_at", "-id")
                      .values(*_FIELDS, "previous_id")[:CANDIDATES + 1])
    ids = {row["previous_id"] for row in candidates[:CANDIDATES] if row["previous_id"]}
    rows = {row["id"]: row for row in scoped.filter(id__in=ids).values(*_FIELDS)}
    return candidates, rows


def outranked(row):
    """Our best URL in the returned top 10 is not the target page (both from the same observation)."""
    return bool(row["target_url"]) and row["position"] is not None and not same_page(row["landing_url"],
                                                                                     row["target_url"])


def _own(row):
    rows = row["own_results"] if type(row["own_results"]) is list else []
    return [item for item in rows if type(item) is dict and type(item.get("rank_group")) is int
            and type(item.get("url")) is str]


def target_position(row):
    """The target page's best `rank_group` in the returned top 10, `None` when it was not observed there."""
    return min((item["rank_group"] for item in _own(row) if same_page(item["url"], row["target_url"])), default=None)


def _path(url):
    try:
        split = urlsplit(url)
    except ValueError:
        return None
    path = split.path or "/"
    return (path[:-1] if len(path) > 1 and path.endswith("/") else path), split.query


def variant_of_target(landing, target):
    """True when the URLs differ only by scheme, host or one trailing slash."""
    return not same_page(landing, target) and _path(landing) is not None and _path(landing) == _path(target)


def alert_kind(row, previous):
    if movement(row, previous) == "lost":
        return "lost"
    if outranked(row) and not (previous is not None and previous["target_url"] == row["target_url"]
                               and outranked(previous)):
        return "outranked"
    return None


def alerts(candidates, previous):
    result = []
    for row in candidates[:CANDIDATES]:
        before = previous.get(row["previous_id"])
        kind = alert_kind(row, before)
        if kind is None:
            continue
        result.append({
            "observation_id": row["id"], "keyword_id": row["keyword_id"], "kind": kind,
            "period_start": row["period_start"].isoformat(), "recorded_at": row["created_at"].isoformat(),
            "position": row["position"],
            "previous_observation_id": before and before["id"],
            "previous_period_start": before["period_start"].isoformat() if before else None,
            "previous_position": before and before["position"],
            "target_position": target_position(row) if kind == "outranked" else None,
            "landing_variant_of_target": (variant_of_target(row["landing_url"], row["target_url"])
                                          if kind == "outranked" else None)})
    return result


RECENT_METHOD = "rank-alerts-recent-v1"
RECENT_DAYS = 30
RECENT_ROWS = 50


def recent_alerts(project, *, now=None):
    """C03.6e1: the alert conditions of the project's observations recorded in the last 30 days, for the page.

    The same kinds and rules as the digest (`_read` and `alerts` unchanged), but for every viewer and without an
    alert intent: these are conditions derived from stored samples, not a record of mail sent. Only here, in the
    signed-in app, are the keyword text, market, device and (for `outranked`) the landing and target URLs added.
    Known limit: the previous observation is the newest earlier-period one recorded before now, where the digest
    stops at the end of the candidate's UTC day; they differ only if an earlier-period sample is recorded later.
    """
    end = (now or timezone.now()).astimezone(utc.utc)
    start = end - timedelta(days=RECENT_DAYS)
    candidates, previous = _read(project, start, end, start)
    rows = alerts(candidates, previous)
    by_id = {row["id"]: row for row in candidates[:CANDIDATES]}
    keywords = {item["id"]: item for item in TrackedKeyword.objects.filter(
        project_id=project.pk, id__in={row["keyword_id"] for row in rows[:RECENT_ROWS]}).values(
        "id", "keyword", "location_code", "language_code", "device")}
    served = []
    for row in rows[:RECENT_ROWS]:
        keyword, observed = keywords.get(row["keyword_id"]), by_id[row["observation_id"]]
        if keyword is None:  # Deleted between the two reads; its observations are deleted with it.
            continue
        outranked_row = row["kind"] == "outranked"
        served.append({**row, "keyword": keyword["keyword"], "location_code": keyword["location_code"],
                       "language_code": keyword["language_code"], "device": keyword["device"],
                       "landing_url": observed["landing_url"] if outranked_row else None,
                       "target_url": observed["target_url"] if outranked_row else None})
    return {"method_version": RECENT_METHOD, "source_method": METHOD, "window_days": RECENT_DAYS,
            "window_start": start.isoformat(), "window_end": end.isoformat(),
            "counts": {kind: sum(row["kind"] == kind for row in rows) for kind in KINDS},
            "alerts": served, "alerts_total": len(rows), "has_more": len(rows) > RECENT_ROWS,
            # The scan reads at most CANDIDATES observations, newest first: when it is cut, older days are unread,
            # so the page must not read "no alert in the window" as complete.
            "candidates_truncated": len(candidates) > CANDIDATES,
            "max_alerts": RECENT_ROWS, "max_candidates": CANDIDATES}


def _digest(value):
    return sha256(json.dumps(value, default=str, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _snapshot(project, start, end, intent_at):
    """Bounded identity of everything the rows were derived from (URLs and own results hashed, never stored)."""
    candidates, previous = _read(project, start, end, intent_at)
    return {"candidates": len(candidates), "digest": _digest([candidates, sorted(previous.items())])}


def current_daily_rank_alert_source(*, project, recipient):
    original = _binding(project, recipient, FAMILY)
    result = {"method_version": METHOD, "project_id": project.pk, "scope": SCOPE,
              "state": "unavailable_rank_alert_intent", "preference_revision": None,
              "intent_updated_at": None, "day_start": None, "day_end": None, "assessed_at": None,
              "rows": [], "has_more": False}
    if original is None:
        require_project_action(project=project, user=recipient, action=Action.VIEW_PROJECT)
        return result
    assessed = timezone.now().astimezone(utc.utc)
    end = assessed.replace(hour=0, minute=0, second=0, microsecond=0)
    start = end - timedelta(days=1)
    source = _read(project, start, end, original[3])
    rows = alerts(*source)
    result.update(state="available_rank_alert_candidates_not_sent" if rows else "unavailable_no_rank_alert_candidates",
                  preference_revision=original[1], intent_updated_at=original[3].isoformat(),
                  day_start=start.isoformat(), day_end=end.isoformat(), assessed_at=assessed.isoformat(),
                  rows=rows[:ROWS], has_more=len(rows) > ROWS or len(source[0]) > CANDIDATES)
    if _read(project, start, end, original[3]) != source:
        raise ValidationError("Current daily rank alert selection changed during inspection.")
    if _binding(project, recipient, FAMILY) != original:
        raise PermissionDenied
    return result
