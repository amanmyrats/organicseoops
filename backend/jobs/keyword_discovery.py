"""P11-03: explicit bounded provider estimates, never first-party query metrics."""
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from hashlib import sha256
import json
import re

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.serp_models import SerpConfiguration
from tenancy.models import Organization, Project, normalize_origin
from .models import JobCancellation, JobRun, JobStatus, JobStep
from .serp import SerpCapacityError, _authority, _reported_cost, credentials, money
from .serp_transport import SerpError, collect_keywords
from .usage import require_billable_access, settle_usage, usage_denial

HANDLER = "discover_external_keywords"
METHOD = "dataforseo-google-keyword-suggestions-v1"
STAGE = "Attempt one paid keyword discovery"
LIMIT = 20
DEFINITION = "https://docs.dataforseo.com/v3/dataforseo_labs-google-keyword_suggestions-live/"
PAID_HANDLERS = ("collect_serp", HANDLER, "collect_backlink_index", "estimate_organic_traffic", "collect_local_grid",
    "collect_domain_metrics")


def validate_input(data):
    if type(data) is not dict or set(data) != {"engine", "seed", "location_code", "language_code", "origin", "max_cost_usd"}:
        raise ValidationError("Use exact keyword discovery dimensions and exposure.")
    seed = data["seed"]
    if (data["engine"] != "google" or type(seed) is not str or not 1 <= len(seed) <= 80 or seed != seed.strip()
        or ":" in seed or any(ord(c) < 32 or ord(c) == 127 for c in seed)
        or len(seed.encode("utf-8")) > 240
        or type(data["location_code"]) is not int or not 1 <= data["location_code"] <= 999999999
        or type(data["language_code"]) is not str or not re.fullmatch(r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?", data["language_code"])
        or type(data["origin"]) is not str or normalize_origin(data["origin"]) != data["origin"]):
        raise ValidationError("Choose one bounded plain seed, reviewed Labs market/language and exact project origin.")
    money(data["max_cost_usd"])


def configuration():
    config = SerpConfiguration.objects.filter(key="primary").first()
    if (config is None or not config.keyword_enabled or config.keyword_reviewed_until is None
        or config.keyword_reviewed_until <= timezone.now()):
        raise ValidationError("Keyword discovery capability, pricing or terms review unavailable.")
    config.full_clean()
    return config


def selection(project, actor, data):
    validate_input(data)
    _authority(project, actor, data)
    config = configuration()
    if (str(data["location_code"]) not in config.keyword_locations or data["language_code"] not in config.keyword_languages
        or config.keyword_estimated_cost_usd > money(data["max_cost_usd"])):
        raise ValidationError("Refresh reviewed Labs dimensions and estimated exposure.")
    return {"provider": "dataforseo", "configuration_id": config.pk, "revision": config.revision,
        "estimated_task_cost_usd": str(config.keyword_estimated_cost_usd), "limit": LIMIT,
        "location_label": config.keyword_locations[str(data["location_code"])],
        "language_label": config.keyword_languages[data["language_code"]],
        "review_reference": config.keyword_review_reference}


def validate_job(job, *, current=False):
    validate_input(job.input_snapshot)
    config = job.config_snapshot
    keys = {"provider", "configuration_id", "revision", "estimated_task_cost_usd", "limit", "location_label", "language_label", "review_reference", "budget_month"}
    if (job.handler != HANDLER or job.method_version != METHOD or job.retry_of_id or job.schedule_id or job.scheduled_for
        or type(config) is not dict or set(config) != keys or config["provider"] != "dataforseo" or config["limit"] != LIMIT
        or type(config["configuration_id"]) is not int or config["configuration_id"] < 1
        or type(config["revision"]) is not int or config["revision"] < 1
        or any(type(config[key]) is not str or not 1 <= len(config[key]) <= 100 for key in ("location_label", "language_label", "review_reference"))
        or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", config["review_reference"])
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}", str(config["budget_month"]))):
        raise ValidationError("Use an immutable explicit keyword snapshot selection, without automatic repeats.")
    if money(config["estimated_task_cost_usd"]) > money(job.input_snapshot["max_cost_usd"]):
        raise ValidationError("Reserve the reviewed estimated cost.")
    if current and (selection(job.project, job.actor, job.input_snapshot) != {k: v for k, v in config.items() if k != "budget_month"}
        or config["budget_month"] != timezone.now().strftime("%Y-%m")):
        raise ValidationError("Keyword source selection or budget month changed.")


def queue_discovery(*, project, actor, data, revision, request_key):
    from .services import queue_job
    validate_input(data)
    if type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,63}", request_key):
        raise ValidationError("Use a bounded keyword request key.")
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
        _authority(project, actor, data)
        existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=request_key).first()
        if existing:
            if existing.actor_id != actor.pk or existing.input_snapshot != data:
                raise ValidationError("Request key belongs to another keyword selection.")
            return existing
        require_billable_access(organization=project.organization)
        selected = selection(project, actor, data)
        if type(revision) is not int or revision != selected["revision"]:
            raise ValidationError("Refresh provider configuration before submitting.")
        month = timezone.now().strftime("%Y-%m")
        reserved = config.reserved_exposure_usd if config.budget_month == month else Decimal("0")
        if reserved + money(data["max_cost_usd"]) > config.monthly_exposure_usd:
            raise ValidationError("Shared DataForSEO monthly estimated exposure is exhausted.")
        if JobRun.objects.filter(handler__in=PAID_HANDLERS, status__in=[JobStatus.QUEUED, JobStatus.RUNNING]).exists():
            raise SerpCapacityError("The shared DataForSEO provider slot has unfinished work.")
        config.budget_month, config.reserved_exposure_usd = month, reserved + money(data["max_cost_usd"])
        config.save(update_fields=["budget_month", "reserved_exposure_usd", "updated_at"])
        selected["budget_month"] = month
        return queue_job(project=project, actor=actor, handler=HANDLER, input_snapshot=data,
            config_snapshot=selected, idempotency_key=request_key)


def _checkpoint(job_id):
    job = JobRun.objects.select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
    if job.status != JobStatus.RUNNING or JobCancellation.objects.filter(job=job).exists():
        raise PermissionDenied
    validate_job(job, current=True)
    denied = usage_denial(job=job)
    if denied:
        raise SerpError(denied)
    return job


def _attempt(job_id):
    with transaction.atomic():
        SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).get(pk=job_id, handler=HANDLER)
        _checkpoint(job_id)
        if job.steps.exists():
            raise SerpError("request_outcome_unknown")
        JobStep.objects.create(job=job, sequence=1, name=STAGE, status=JobStep.Status.RUNNING,
            output={"reserved_exposure_usd": job.input_snapshot["max_cost_usd"], "reported_cost_usd": None, "provider_task_id": None})


def _integer(value, maximum):
    if value is not None and (type(value) is not int or not 0 <= value <= maximum):
        raise ValueError
    return value


def _decimal(value, maximum):
    if value is None:
        return None
    if type(value) not in (int, float):
        raise ValueError
    result = Decimal(str(value))
    if not result.is_finite() or not Decimal("0") <= result <= Decimal(maximum):
        raise ValueError
    return str(result)


def _updated_at(value):
    if value is None:
        return None
    if type(value) is not str or len(value) > 40:
        raise ValueError
    result = datetime.strptime(value, "%Y-%m-%d %H:%M:%S %z")
    if result > timezone.now() + timedelta(minutes=5):
        raise ValueError
    return result.isoformat()


def parse_snapshot(payload, data):
    try:
        if payload.get("status_code") != 20000 or type(payload.get("tasks")) is not list or len(payload["tasks"]) != 1:
            raise ValueError
        task = payload["tasks"][0]
        if task.get("status_code") != 20000:
            raise SerpError("provider_task_unavailable")
        task_id = task.get("id")
        if type(task_id) is not str or not re.fullmatch(r"[A-Za-z0-9-]{1,128}", task_id):
            raise ValueError
        results, echo = task.get("result"), task.get("data")
        if type(results) is not list or len(results) != 1 or type(echo) is not dict:
            raise ValueError
        result = results[0]
        if (result.get("se_type") != "google" or type(result.get("seed_keyword")) is not str
            or result["seed_keyword"].lower() != data["seed"].lower()
            or any(result.get(key) != data[key] or echo.get(key) != data[key] for key in ("location_code", "language_code"))
            or echo.get("limit") != LIMIT or echo.get("include_seed_keyword") is not False
            or echo.get("include_serp_info") is not False or echo.get("include_clickstream_data") is not False
            or result.get("offset") != 0):
            raise ValueError
        items = result.get("items")
        if items is None and result.get("items_count") == 0:
            items = []
        if type(items) is not list or len(items) > LIMIT or result.get("items_count") != len(items):
            raise ValueError
        total = _integer(result.get("total_count"), 10**12)
        if total is not None and total < len(items):
            raise ValueError
        rows, seen = [], set()
        for item in items:
            keyword = item.get("keyword")
            if (item.get("se_type") != "google" or type(keyword) is not str or not 1 <= len(keyword) <= 200
                or len(keyword.encode("utf-8")) > 800 or keyword != keyword.strip()
                or any(ord(c) < 32 or ord(c) == 127 for c in keyword) or keyword in seen
                or item.get("location_code") != data["location_code"] or item.get("language_code") != data["language_code"]):
                raise ValueError
            seen.add(keyword)
            info, properties = item.get("keyword_info"), item.get("keyword_properties")
            if info is not None and type(info) is not dict or properties is not None and type(properties) is not dict:
                raise ValueError
            info, properties = info or {}, properties or {}
            if any(part and part.get("se_type") != "google" for part in (info, properties)):
                raise ValueError
            months = info.get("monthly_searches")
            if months is not None:
                if type(months) is not list or len(months) > 12:
                    raise ValueError
                history, periods = [], set()
                for month in months:
                    year, number = month.get("year"), month.get("month")
                    if (type(year) is not int or not 2000 <= year <= timezone.now().year or type(number) is not int
                        or not 1 <= number <= 12 or (year, number) in periods
                        or (year, number) > (timezone.now().year, timezone.now().month)):
                        raise ValueError
                    periods.add((year, number))
                    history.append({"year": year, "month": number, "search_volume": _integer(month.get("search_volume"), 10**12)})
                months = sorted(history, key=lambda row: (row["year"], row["month"]), reverse=True)
            rows.append({"keyword": keyword, "search_volume": _integer(info.get("search_volume"), 10**12),
                "volume_updated_at": _updated_at(info.get("last_updated_time")),
                "monthly_searches": months, "cpc_usd": _decimal(info.get("cpc"), "1000000"),
                "ads_competition": _decimal(info.get("competition"), "1"),
                "keyword_difficulty": _integer(properties.get("keyword_difficulty"), 100), "difficulty_updated_at": None})
        output = {"method": METHOD, "provider": "dataforseo", "provider_task_id": task_id,
            "collected_at": timezone.now().isoformat(), "dimensions": {k: data[k] for k in ("engine", "seed", "location_code", "language_code", "origin")},
            "definition_reference": DEFINITION, "definitions_version": METHOD, "provider_definition_version": None,
            "volume_meaning": "provider_estimated_monthly_searches_not_project_clicks_or_sessions",
            "difficulty_meaning": "dataforseo_top10_organic_logarithmic_0_to_100_not_universal_probability",
            "competition_meaning": "google_ads_competition_0_to_1_not_organic_difficulty",
            "coverage": "first20_provider_suggestions_sorted_by_estimated_volume_not_all_search_demand",
            "provider_reported_total": total, "has_more": bool(result.get("offset_token")) or total is None or total > len(rows),
            "history_meaning": "only_returned_provider_months_not_platform_backfill_or_comparable_causal_trend",
            "device": None, "raw_response_retained": False, "rows": rows,
            "reported_cost_usd": _reported_cost(payload),
            "source_sha256": sha256(json.dumps(payload, sort_keys=True, allow_nan=False).encode()).hexdigest()}
        if len(json.dumps(output, allow_nan=False).encode()) > 65536:
            raise ValueError
        return output
    except SerpError:
        raise
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError, InvalidOperation):
        raise SerpError("malformed_response") from None


def _finish(job_id, *, output=None, error="", cost=None):
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
        if job.status != JobStatus.RUNNING:
            return False
        step = job.steps.filter(sequence=1).first()
        if step and (cost is None or Decimal(cost) > money(job.input_snapshot["max_cost_usd"])):
            config.keyword_enabled = False
            if cost is not None:
                config.enabled = False
                config.backlink_enabled = config.traffic_enabled = config.maps_enabled = config.domain_metrics_enabled = False
                error = "reported_cost_exceeded_estimate"
            config.revision += 1
            # A safety stop must still persist when a different capability review expired in flight.
            SerpConfiguration.objects.filter(pk=config.pk).update(enabled=config.enabled,
                keyword_enabled=False, backlink_enabled=config.backlink_enabled, traffic_enabled=config.traffic_enabled,
                maps_enabled=config.maps_enabled, domain_metrics_enabled=config.domain_metrics_enabled,
                revision=config.revision, updated_at=timezone.now())
        try:
            _authority(job.project, job.actor, job.input_snapshot)
            denied = usage_denial(job=job)
        except PermissionDenied:
            denied = "actor_or_origin_revoked"
        cancelled = JobCancellation.objects.filter(job=job).exists() or bool(denied)
        job.output = output if output and not cancelled else {}
        job.error_category = (denied or "cancelled") if cancelled else error
        job.status = JobStatus.CANCELLED if cancelled else JobStatus.FAILED if error or not output else JobStatus.SUCCEEDED
        job.save(update_fields=["status", "output", "error_category", "updated_at"])
        if step:
            step.status = JobStep.Status.SUCCEEDED if output else JobStep.Status.FAILED
            step.progress_percent = 100
            step.error_category = job.error_category
            step.output = {**step.output, "reported_cost_usd": cost, "provider_task_id": output["provider_task_id"] if output else None}
            step.save()
        if hasattr(job, "usage"):
            settle_usage(job=job, actual_units=int(step is not None))
        return job.status == JobStatus.SUCCEEDED


@sensitive_variables()
def execute_discovery(job_id):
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
        cost = None
        try:
            job = _checkpoint(job_id)
            secret = credentials(configuration())
            payload = collect_keywords(job.input_snapshot, secret, checkpoint=lambda: _checkpoint(job_id), before_send=lambda: _attempt(job_id))
            cost = _reported_cost(payload)
            return _finish(job_id, output=parse_snapshot(payload, job.input_snapshot), cost=cost)
        except (PermissionDenied, ObjectDoesNotExist):
            return _finish(job_id, error="actor_or_source_revoked", cost=cost)
        except ValidationError:
            return _finish(job_id, error="selection_changed", cost=cost)
        except SerpError as error:
            return _finish(job_id, error=error.category, cost=cost)


def recover_discoveries(*, limit=20):
    from .crawler import _crawl_execution_lock
    ids = list(JobRun.objects.filter(handler=HANDLER, status=JobStatus.RUNNING,
        updated_at__lt=timezone.now() - timedelta(minutes=3)).order_by("pk").values_list("pk", flat=True)[:limit])
    recovered = 0
    for job_id in ids:
        with _crawl_execution_lock(job_id) as acquired:
            if acquired:
                _finish(job_id, error="request_outcome_unknown")
                recovered += 1
    return recovered
