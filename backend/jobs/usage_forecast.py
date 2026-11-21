"""CI-22 C22.1a: read-only unit estimate before a job or repeat, and a quota run-out forecast (units only, no USD).

Nothing here reserves, saves or calls a provider. Units come from the same `_usage_request` that `queue_job` reserves
with, so the estimate cannot drift from what launching the job would reserve.
"""
from datetime import datetime, timedelta, timezone as dt_timezone
from decimal import ROUND_HALF_UP, Decimal

from django.conf import settings
from django.core.exceptions import ValidationError
from django.utils import timezone

from tenancy.services import Action, require_project_action

from .models import UsageReservation
from .services import HANDLERS, _handler_allowed, _required_action, _snapshot, _usage_request
from .usage import _units_used, allowance_state, internal_month_state

METHOD = "usage-forecast-v1"
LOOKBACK_DAYS = 14
MIN_HISTORY = timedelta(days=1)
MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES, MAX_OCCURRENCES = 60, 10080, 366

ESTIMATE_RULES = (
    "Nothing is saved, reserved or sent to a provider; the estimate reflects the moment it was made.",
    "Units are the internal usage units the job would reserve when launched: the same count the launch uses.",
    "A job fits only when its units are within the remaining units of the commercial window and of the internal "
    "organization, project and provider monthly ceilings, and a free active-job slot is left in each scope.",
    "Other jobs and schedules use the same units, so a fit now is not a promise for later.",
    "A repeat counts its slots as now + k × interval, per window: slots after a window ends are not forecast.",
    "Provider cost in USD is not estimated here; campaign and AI previews show their own ceilings.",
)
FORECAST_RULES = (
    "Burn rate = units reserved or settled in the lookback ÷ days elapsed, over the last 14 days or since the window "
    "started, whichever is shorter.",
    "Runs out = now + remaining units ÷ burn rate, only when that is before the window ends.",
    "Under one day of history or no recent use gives no date; the forecast is never invented.",
    "The forecast assumes future use matches the lookback: a descriptive projection, not a guarantee or a limit.",
)


def _ceilings(scope):
    return {"organization": settings.INTERNAL_ORG_ACTIVE_JOBS, "project": settings.INTERNAL_PROJECT_ACTIVE_JOBS,
            "provider": settings.INTERNAL_PROVIDER_ACTIVE_JOBS}[scope]


def _month_end(period_start):
    return datetime(period_start.year + period_start.month // 12, period_start.month % 12 + 1, 1,
                    tzinfo=dt_timezone.utc)


def _internal(project, provider, now):
    period_start, rows = internal_month_state(organization=project.organization, project=project,
                                              provider=provider, now=now)
    records = UsageReservation.objects.filter(organization=project.organization, period_start=period_start,
                                              state=UsageReservation.State.RESERVED)
    active = {"organization": records, "project": records.filter(project=project),
              "provider": records.filter(provider=provider)}
    return period_start, [{**row, "active_jobs": active[row["scope"]].count(),
                           "active_job_limit": _ceilings(row["scope"])} for row in rows]


def _usage_units(handler, data, config):
    try:
        provider, units = _usage_request(handler, data, config)
    except (KeyError, TypeError, ValueError, AttributeError):
        raise ValidationError("This request cannot be sized: check its input.") from None
    if type(units) is not int or units < 0:
        raise ValidationError("This request cannot be sized: check its input.")
    return provider, units


def _slots(now, interval_minutes, occurrences):
    if (type(interval_minutes) is not int or not MIN_INTERVAL_MINUTES <= interval_minutes <= MAX_INTERVAL_MINUTES
            or type(occurrences) is not int or not 1 <= occurrences <= MAX_OCCURRENCES):
        raise ValidationError("Choose a repeat of 60 to 10080 minutes and 1 to 366 occurrences.")
    return [now + timedelta(minutes=interval_minutes * index) for index in range(1, occurrences + 1)]


def _slot_window(slots, *, ends_at, remaining, per_run):
    inside = [slot for slot in slots if slot < ends_at]
    fits = None if per_run == 0 else remaining // per_run
    return {"slots_in_window": len(inside), "slots_after_window": len(slots) - len(inside),
            "units_in_window": per_run * len(inside),
            "runs_out_at": inside[fits].isoformat() if fits is not None and len(inside) > fits else None}


def job_estimate(*, project, actor, handler, input_snapshot, config_snapshot=None, repeat=None, now=None):
    """No-write estimate of one job's units and whether it fits the current windows; `repeat` projects a finite series."""
    if type(handler) is not str or not _handler_allowed(handler):
        raise ValidationError("Choose a supported job type.")
    require_project_action(project=project, user=actor, action=_required_action(handler))
    data = _snapshot(input_snapshot)
    HANDLERS[handler](data)
    config = _snapshot(config_snapshot or {})
    provider, units = _usage_units(handler, data, config)
    now = now or timezone.now()
    slots = _slots(now, repeat["interval_minutes"], repeat["occurrences"]) if repeat is not None else None
    period_start, internal = _internal(project, provider, now)
    month_end = _month_end(period_start)

    allowance = allowance_state(organization=project.organization)
    blocked = []
    if allowance["available"]:
        commercial_fits = units <= allowance["remaining_units"]
        window_end = allowance["ends_at"]
        allowance = {**allowance, "starts_at": allowance["starts_at"].isoformat(),
                     "ends_at": window_end.isoformat(), "fits": commercial_fits}
        if slots is not None:
            allowance.update(_slot_window(slots, ends_at=window_end, remaining=allowance["remaining_units"],
                                          per_run=units))
        if not commercial_fits:
            blocked.append("commercial")
    elif units:
        blocked.append("commercial")
    scopes = []
    for row in internal:
        fits_units = units <= row["remaining_units"]
        fits_active = row["active_jobs"] < row["active_job_limit"]
        row = {**row, "fits_units": fits_units, "fits_active_jobs": fits_active}
        if slots is not None:
            row.update(_slot_window(slots, ends_at=month_end, remaining=row["remaining_units"], per_run=units))
        scopes.append(row)
        if not (fits_units and fits_active):
            blocked.append(f"internal_{row['scope']}")
    result = {"method": METHOD, "as_of": now.isoformat(), "handler": handler, "provider": provider,
              "units": units, "fits": not blocked, "blocked_by": blocked, "commercial": allowance,
              "internal_month": {"starts_on": period_start.isoformat(), "ends_at": month_end.isoformat(),
                                 "scopes": scopes},
              "rules": list(ESTIMATE_RULES)}
    if slots is not None:
        runs = [value for value in [allowance.get("runs_out_at"), *(row["runs_out_at"] for row in scopes)] if value]
        result["repeat"] = {"interval_minutes": repeat["interval_minutes"], "occurrences": repeat["occurrences"],
                            "first_at": slots[0].isoformat(), "last_at": slots[-1].isoformat(),
                            "units_per_run": units, "total_units": units * len(slots),
                            "runs_out_at": min(runs) if runs else None}
    return result


def forecast_window(*, used_in_lookback, lookback_start, now, remaining, window_end):
    """Pure projection of one window's run-out from its recent burn; `None` dates always carry a reason."""
    elapsed = (now - lookback_start).total_seconds()
    if elapsed < MIN_HISTORY.total_seconds():
        return {"reason": "less_than_one_day_of_history", "runs_out_at": None, "daily_burn": None}
    if used_in_lookback <= 0:
        return {"reason": "no_recent_usage", "runs_out_at": None, "daily_burn": "0.00"}
    daily = (Decimal(used_in_lookback) * 86400 / Decimal(elapsed)).quantize(Decimal("0.01"), ROUND_HALF_UP)
    if remaining <= 0:
        return {"reason": "exhausted", "runs_out_at": now.isoformat(), "daily_burn": format(daily, "f")}
    runs_out = now + timedelta(seconds=int(remaining * elapsed / used_in_lookback))
    if runs_out >= window_end:
        projected = used_in_lookback + used_in_lookback * (window_end - now).total_seconds() / elapsed
        return {"reason": "lasts_through_window", "runs_out_at": None, "daily_burn": format(daily, "f"),
                "projected_units_at_window_end": int(projected)}
    return {"reason": None, "runs_out_at": runs_out.isoformat(), "daily_burn": format(daily, "f")}


def quota_forecast(*, project, actor, now=None):
    """Manager-only: organization-wide windows are shown, so a viewer never reads other projects' units."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    now = now or timezone.now()
    organization = project.organization
    records = UsageReservation.objects.filter(organization=organization)
    windows = []

    def add(scope, kind, starts_at, ends_at, limit, used, remaining, query):
        start = max(starts_at, now - timedelta(days=LOOKBACK_DAYS))
        in_lookback = _units_used(query.filter(created_at__gte=start, created_at__lt=now))
        windows.append({"scope": scope, "kind": kind, "available": True, "starts_at": starts_at.isoformat(),
                        "ends_at": ends_at.isoformat(), "unit_limit": limit, "used_units": used,
                        "remaining_units": remaining, "lookback_started_at": start.isoformat(),
                        "units_in_lookback": in_lookback,
                        "forecast": forecast_window(used_in_lookback=in_lookback, lookback_start=start, now=now,
                                                    remaining=remaining, window_end=ends_at)})

    allowance = allowance_state(organization=organization)
    if allowance["available"]:
        add("commercial", allowance["kind"], allowance["starts_at"], allowance["ends_at"], allowance["unit_limit"],
            allowance["used_units"], allowance["remaining_units"], records)
    else:
        windows.append({"scope": "commercial", "available": False, "reason": allowance["reason"]})
    period_start, internal = _internal(project, "ai", now)
    month_start = datetime(period_start.year, period_start.month, 1, tzinfo=dt_timezone.utc)
    queries = {"organization": records, "project": records.filter(project=project)}
    for row in internal:
        if row["scope"] in queries:
            add(f"internal_{row['scope']}", "internal_month", month_start, _month_end(period_start), row["unit_limit"],
                row["used_units"], row["remaining_units"], queries[row["scope"]])
    since = max(month_start, now - timedelta(days=LOOKBACK_DAYS))
    recent = records.filter(project=project, created_at__gte=since, created_at__lt=now)
    by_provider = [{"provider": name, "units_in_lookback": _units_used(recent.filter(provider=name))}
                   for name in sorted(recent.values_list("provider", flat=True).distinct())]
    return {"method": METHOD, "as_of": now.isoformat(), "lookback_days": LOOKBACK_DAYS, "windows": windows,
            "by_provider": [row for row in by_provider if row["units_in_lookback"]],
            "rules": list(FORECAST_RULES)}
