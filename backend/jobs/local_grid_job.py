"""C18.1b: one explicit, paid Google Maps grid run; one JobStep per grid point is the spend checkpoint.

A run sends at most one request per point, never resends a point, stops before a send that would pass the reserved
`max_cost_usd`, and stops (and disables Maps runs) when a charge becomes unknown. Numbers are provider-reported Maps
positions at approximate grid points, scored by `local_grid` (deterministic).
"""
from datetime import timedelta
from decimal import Decimal
import re
import time

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.oauth import _verified
from integrations.serp_models import SerpConfiguration
from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action
from .local_grid import (DEFINITION, RANK_CAP, SEARCH_DEPTH, GridError, _is_target, build_grid, estimate_cost,
    parse_point, summarize, validate_target)
from .models import JobCancellation, JobRun, JobStatus, JobStep
from .serp import SHARED_PROVIDER_HANDLERS, SerpCapacityError, _reported_cost, credentials, money
from .serp_transport import SerpError, collect_maps
from .usage import require_billable_access, settle_usage, usage_denial

HANDLER = "collect_local_grid"
METHOD = "dataforseo-google-maps-grid-v1"
STAGE = "Attempt one paid Maps grid point"
INPUT_KEYS = {"keyword", "language_code", "grid", "target", "max_cost_usd", "acknowledge_paid_disclosure"}
CONFIG_KEYS = {"provider", "configuration_id", "revision", "price_per_request_usd", "points", "estimated_total_usd",
    "zoom", "depth", "device", "language_label", "review_reference", "budget_month"}
RUN_SECONDS = 1800  # No new point starts after 30 minutes; the task limits leave room for one last request.
STALE_MINUTES = 3  # Every attempt and result touches the job, so a live run is never this quiet.


def validate_input(data):
    """Return the built grid after strict input checks; raises ValidationError."""
    if type(data) is not dict or set(data) != INPUT_KEYS or data["acknowledge_paid_disclosure"] is not True:
        raise ValidationError("Send keyword, language_code, grid, target, max_cost_usd and acknowledge the paid disclosure.")
    keyword = data["keyword"]
    if (type(keyword) is not str or not 1 <= len(keyword) <= 200 or keyword != keyword.strip()
        or any(c in keyword for c in ":%+") or any(ord(c) < 32 or ord(c) == 127 for c in keyword)
        or type(data["language_code"]) is not str or not re.fullmatch(r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?", data["language_code"])):
        raise ValidationError("Use a plain keyword (no search operators, % or +) and a reviewed language.")
    try:
        grid = build_grid(data["grid"])
        target = validate_target(data["target"])
    except GridError as error:
        raise ValidationError(str(error)) from None
    if target != {"place_ids": data["target"].get("place_ids", []), "domain": data["target"].get("domain")}:
        raise ValidationError("Send the target business with unique place ids and a lower-case hostname without www.")
    money(data["max_cost_usd"])
    return grid


def configuration():
    config = SerpConfiguration.objects.filter(key="primary").first()
    if (config is None or not config.maps_enabled or config.maps_reviewed_until is None
        or config.maps_reviewed_until <= timezone.now()):
        raise ValidationError("Maps grid capability, price or review unavailable.")
    config.full_clean()
    return config


def _authority(project, actor):
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if not _verified(actor):
        raise PermissionDenied


def selection(project, actor, data):
    grid = validate_input(data)
    _authority(project, actor)
    config = configuration()
    estimate = estimate_cost(len(grid["points"]), config.maps_price_per_request_usd)
    if data["language_code"] not in config.languages or Decimal(estimate["estimated_total_usd"]) > money(data["max_cost_usd"]):
        raise ValidationError("Refresh the reviewed language and the run's estimated cost (points x price).")
    return {"provider": "dataforseo", "configuration_id": config.pk, "revision": config.revision,
        "price_per_request_usd": estimate["price_per_request_usd"], "points": len(grid["points"]),
        "estimated_total_usd": estimate["estimated_total_usd"], "zoom": grid["zoom"], "depth": SEARCH_DEPTH,
        "device": "desktop", "language_label": config.languages[data["language_code"]],
        "review_reference": config.maps_review_reference}


def validate_job(job, *, current=False):
    grid = validate_input(job.input_snapshot)
    config = job.config_snapshot
    if (job.handler != HANDLER or job.method_version != METHOD or job.retry_of_id or job.schedule_id or job.scheduled_for
        or type(config) is not dict or set(config) != CONFIG_KEYS or config["provider"] != "dataforseo"
        or type(config["configuration_id"]) is not int or config["configuration_id"] < 1
        or type(config["revision"]) is not int or config["revision"] < 1
        or config["points"] != len(grid["points"]) or config["zoom"] != grid["zoom"]
        or config["depth"] != SEARCH_DEPTH or config["device"] != "desktop"
        or any(type(config[key]) is not str or not 1 <= len(config[key]) <= 100 for key in ("language_label", "review_reference"))
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}", str(config["budget_month"]))):
        raise ValidationError("Use an immutable explicit Maps grid selection, without automatic repeats.")
    estimate = estimate_cost(config["points"], config["price_per_request_usd"])
    if (estimate["estimated_total_usd"] != config["estimated_total_usd"]
        or Decimal(config["estimated_total_usd"]) > money(job.input_snapshot["max_cost_usd"])):
        raise ValidationError("Keep the original per-request price and estimated exposure.")
    if current and (selection(job.project, job.actor, job.input_snapshot) != {k: v for k, v in config.items() if k != "budget_month"}
        or config["budget_month"] != timezone.now().strftime("%Y-%m")):
        raise ValidationError("Maps grid configuration, review or budget month changed.")


def source_current(job):
    try:
        validate_job(job)
        _authority(job.project, job.actor)
        return True
    except (ObjectDoesNotExist, PermissionDenied, ValidationError, ValueError, TypeError, KeyError):
        return False


def queue_grid(*, project, actor, data, revision, request_key):
    from .services import queue_job
    validate_input(data)
    if type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,63}", request_key):
        raise ValidationError("Use a bounded Maps grid request key.")
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
        _authority(project, actor)
        existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=request_key).first()
        if existing:
            if existing.actor_id != actor.pk or existing.input_snapshot != data:
                raise ValidationError("Request key belongs to another Maps grid selection.")
            return existing
        require_billable_access(organization=project.organization)
        selected = selection(project, actor, data)
        if type(revision) is not int or revision != selected["revision"]:
            raise ValidationError("Refresh Maps grid configuration before submitting.")
        month = timezone.now().strftime("%Y-%m")
        reserved = config.reserved_exposure_usd if config.budget_month == month else Decimal("0")
        if reserved + money(data["max_cost_usd"]) > config.monthly_exposure_usd:
            raise ValidationError("Shared DataForSEO monthly estimated exposure is exhausted.")
        # A grid run holds the platform-wide paid slot for its whole duration (up to RUN_SECONDS).
        if JobRun.objects.filter(handler__in=SHARED_PROVIDER_HANDLERS, status__in=[JobStatus.QUEUED, JobStatus.RUNNING]).exists():
            raise SerpCapacityError("The shared DataForSEO provider slot has unfinished work.")
        config.budget_month, config.reserved_exposure_usd = month, reserved + money(data["max_cost_usd"])
        config.save(update_fields=["budget_month", "reserved_exposure_usd", "updated_at"])
        selected["budget_month"] = month
        return queue_job(project=project, actor=actor, handler=HANDLER, input_snapshot=data,
            config_snapshot=selected, idempotency_key=request_key)


def maps_task(data, point):
    """The exact provider task for one point; `parse_point` checks the echo against these same values."""
    return {"keyword": data["keyword"], "location_coordinate": point["location_coordinate"],
        "language_code": data["language_code"], "device": "desktop", "os": "windows", "depth": SEARCH_DEPTH, "max_crawl_pages": 1}


def _checkpoint(job_id):
    job = JobRun.objects.select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
    if job.status != JobStatus.RUNNING or JobCancellation.objects.filter(job=job).exists():
        raise PermissionDenied
    validate_job(job, current=True)
    denied = usage_denial(job=job)
    if denied:
        raise SerpError(denied)
    return job


def _touch(job_id):
    JobRun.objects.filter(pk=job_id).update(updated_at=timezone.now())


def _attempt(job_id, index):
    """Persist the unknown-charge boundary for one point, or refuse the send at the spend cap."""
    with transaction.atomic():
        SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).get(pk=job_id, handler=HANDLER)
        _checkpoint(job_id)
        steps = list(job.steps.all())
        if any(step.status == JobStep.Status.RUNNING or step.sequence == index + 1
               or step.output.get("reported_cost_usd") is None for step in steps):
            raise SerpError("request_outcome_unknown")
        price = Decimal(job.config_snapshot["price_per_request_usd"])
        spent = sum((Decimal(step.output["reported_cost_usd"]) for step in steps), Decimal("0"))
        if spent + price > money(job.input_snapshot["max_cost_usd"]):
            raise SerpError("budget_cap_reached")
        JobStep.objects.create(job=job, sequence=index + 1, name=STAGE, status=JobStep.Status.RUNNING,
            output={"point": index, "reserved_usd": str(price), "reported_cost_usd": None, "state": "attempted"})
        _touch(job_id)


def _record(job_id, index, *, places=None, error="", cost=None):
    with transaction.atomic():
        step = JobStep.objects.select_for_update().get(job_id=job_id, sequence=index + 1, job__handler=HANDLER)
        step.status = JobStep.Status.SUCCEEDED if places is not None else JobStep.Status.FAILED
        step.progress_percent = 100
        step.error_category = error
        step.output = {**step.output, "reported_cost_usd": cost, "state": "collected" if places is not None else "failed",
            **({"places": places} if places is not None else {})}
        step.save()
        _touch(job_id)


def _kept(places, target):
    """Only what scoring needs: the first 20 positions plus any listing of the target business."""
    return [place for place in places if place["rank"] <= RANK_CAP or _is_target(place, target)][:RANK_CAP + 5]


def _finish(job_id, *, error=""):
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
        if job.status != JobStatus.RUNNING:
            return False
        steps = list(job.steps.select_for_update().order_by("sequence"))
        price, cap = Decimal(job.config_snapshot["price_per_request_usd"]), money(job.input_snapshot["max_cost_usd"])
        costs = [step.output.get("reported_cost_usd") for step in steps]
        unknown = any(step.status == JobStep.Status.RUNNING or cost is None for step, cost in zip(steps, costs))
        known = [Decimal(cost) for cost in costs if cost is not None]
        if any(cost > price for cost in known) or sum(known, Decimal("0")) > cap:
            # The operator's estimate was wrong: stop every DataForSEO capability, as the single-request jobs do.
            config.revision += 1
            SerpConfiguration.objects.filter(pk=config.pk).update(enabled=False, keyword_enabled=False, backlink_enabled=False,
                traffic_enabled=False, maps_enabled=False, domain_metrics_enabled=False, revision=config.revision,
                updated_at=timezone.now())
            error = "reported_cost_exceeded_estimate"
        elif unknown:
            config.revision += 1
            SerpConfiguration.objects.filter(pk=config.pk).update(maps_enabled=False, revision=config.revision, updated_at=timezone.now())
            # Keep a transport reason (e.g. a 401 on the first point); recovery and anything else become unknown.
            error = error if error in {"provider_cost_unknown", "quota_limited", "authorization_unavailable",
                "request_outcome_unknown", "malformed_response"} else "request_outcome_unknown"
        for step in steps:
            if step.status == JobStep.Status.RUNNING:
                step.status, step.progress_percent, step.error_category = JobStep.Status.FAILED, 100, "request_outcome_unknown"
                step.output = {**step.output, "state": "outcome_unknown"}
                step.save()
        try:
            if not source_current(job):
                raise PermissionDenied
            denied = usage_denial(job=job)
        except PermissionDenied:
            denied = "actor_or_source_revoked"
        cancelled = JobCancellation.objects.filter(job=job).exists() or bool(denied)
        observations = [(step.output["point"], step.output["places"] if step.status == JobStep.Status.SUCCEEDED else None)
            for step in steps]
        scored = sum(1 for _, places in observations if places is not None)
        total = job.config_snapshot["points"]
        output = {}
        if scored and not cancelled:
            grid = build_grid(job.input_snapshot["grid"])
            states = {step.output["point"]: step.output["state"] if step.status == JobStep.Status.SUCCEEDED else
                (step.error_category or "failed") for step in steps}
            output = {"method": METHOD, "provider": "dataforseo", "collected_at": timezone.now().isoformat(),
                "keyword": job.input_snapshot["keyword"], "language_code": job.input_snapshot["language_code"],
                "device": "desktop", "definition_reference": DEFINITION,
                "grid": {"size": grid["size"], "spacing_km": grid["spacing_km"], "zoom": grid["zoom"],
                    "center_latitude": job.input_snapshot["grid"]["center_latitude"],
                    "center_longitude": job.input_snapshot["grid"]["center_longitude"],
                    "points": [{**{key: point[key] for key in ("index", "row", "col", "latitude", "longitude")},
                        "state": states.get(point["index"], "not_attempted")} for point in grid["points"]]},
                "points_total": total, "points_attempted": len(steps), "points_not_attempted": total - len(steps),
                "stop_reason": error or None, "scoring": summarize(observations, job.input_snapshot["target"]),
                "estimated_total_usd": job.config_snapshot["estimated_total_usd"],
                "reported_cost_usd": None if unknown else str(sum(known, Decimal("0"))),
                "price_meaning": "operator_entered_price_pending_confirmation_reported_cost_is_the_provider_figure",
                "raw_response_retained": False}
        partial = scored < total or bool(error)
        job.output = output
        job.error_category = ((denied or "cancelled") if cancelled else error or ("some_points_failed" if partial else ""))[:64]
        job.status = (JobStatus.CANCELLED if cancelled else JobStatus.FAILED if not scored
            else JobStatus.PARTIALLY_SUCCEEDED if partial else JobStatus.SUCCEEDED)
        job.save(update_fields=["status", "output", "error_category", "updated_at"])
        if hasattr(job, "usage"):
            settle_usage(job=job, actual_units=len(steps))
        return job.status == JobStatus.SUCCEEDED


@sensitive_variables()
def execute_grid(job_id):
    from .crawler import _crawl_execution_lock
    with _crawl_execution_lock(job_id) as acquired:
        if not acquired:
            return False
        with transaction.atomic():
            identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
            Organization.objects.select_for_update().get(pk=identity)
            job = JobRun.objects.select_for_update().get(pk=job_id, handler=HANDLER)
            if job.status != JobStatus.QUEUED:
                return False
            job.status = JobStatus.RUNNING
            job.save(update_fields=["status", "updated_at"])
        error = ""
        try:
            job = _checkpoint(job_id)
            secret = credentials(configuration())
            data, deadline = job.input_snapshot, time.monotonic() + RUN_SECONDS
            target = validate_target(data["target"])
            for point in build_grid(data["grid"])["points"]:
                if time.monotonic() > deadline:
                    error = "run_time_limit"
                    break
                task, index, written = maps_task(data, point), point["index"], []

                def before_send(index=index, written=written):
                    _attempt(job_id, index)
                    written.append(True)

                def checkpoint(written=written):
                    # Once this point's step exists the request may be charged, so its response is always recorded; a
                    # cancellation or denial then stops the run at the next point's first checkpoint.
                    if not written:
                        _checkpoint(job_id)
                try:
                    payload = collect_maps(task, secret, checkpoint=checkpoint, before_send=before_send)
                except SerpError as stop:
                    if stop.category == "budget_cap_reached":
                        error = stop.category
                        break
                    raise
                cost = _reported_cost(payload)
                if cost is None:
                    _record(job_id, index, error="provider_cost_unknown")
                    error = "provider_cost_unknown"
                    break
                try:
                    places = parse_point(payload, {key: task[key] for key in ("keyword", "language_code", "location_coordinate")})
                except GridError as failed:
                    category = "provider_task_unavailable" if str(failed) == "provider_task_unavailable" else "malformed_response"
                    _record(job_id, index, error=category, cost=cost)
                    if category == "malformed_response":
                        error = category  # A format mismatch would repeat at every point; stop paying for it.
                        break
                    continue
                _record(job_id, index, places=_kept(places, target), cost=cost)
                if Decimal(cost) > Decimal(job.config_snapshot["price_per_request_usd"]):
                    break  # _finish stops every capability.
        except (PermissionDenied, ObjectDoesNotExist):
            error = "actor_or_source_revoked"
        except ValidationError:
            error = "selection_changed"
        except SerpError as stop:
            error = stop.category
        return _finish(job_id, error=error)


def recover_grids(*, limit=20):
    """Finish quiet runs with the points already checkpointed; never sends a request."""
    from .crawler import _crawl_execution_lock
    ids = list(JobRun.objects.filter(handler=HANDLER, status=JobStatus.RUNNING,
        updated_at__lt=timezone.now() - timedelta(minutes=STALE_MINUTES)).order_by("pk").values_list("pk", flat=True)[:limit])
    recovered = 0
    for job_id in ids:
        with _crawl_execution_lock(job_id) as acquired:
            if acquired:
                _finish(job_id, error="run_interrupted")
                recovered += 1
    return recovered
