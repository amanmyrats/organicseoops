"""P11-03: optional modeled organic traffic estimates, never actual visits or first-party sessions."""
from datetime import timedelta
from decimal import Decimal
from hashlib import sha256
import json
import re

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.serp_models import SerpConfiguration
from tenancy.models import Organization, Project
from .backlink_index import _hostname, target_source as _index_source
from .keyword_discovery import _decimal, _integer
from .models import JobCancellation, JobRun, JobStatus, JobStep
from .serp import SerpCapacityError, _reported_cost, credentials, money
from .serp_transport import SerpError, collect_traffic
from .usage import require_billable_access, settle_usage, usage_denial

HANDLER = "estimate_organic_traffic"
METHOD = "dataforseo-labs-traffic-estimate-v1"
STAGE = "Attempt one paid traffic estimate"
DEFINITION = "https://docs.dataforseo.com/v3/dataforseo_labs-google-bulk_traffic_estimation-live/"
PAID_HANDLERS = ("collect_serp", "discover_external_keywords", "collect_backlink_index", HANDLER, "collect_local_grid",
    "collect_domain_metrics")
POSITION_BUCKETS = ("pos_1", "pos_2_3", "pos_4_10", "pos_11_20", "pos_21_30", "pos_31_40", "pos_41_50",
    "pos_51_60", "pos_61_70", "pos_71_80", "pos_81_90", "pos_91_100")


def validate_input(data):
    if (type(data) is not dict
        or set(data) != {"scope", "origin", "location_code", "language_code", "max_cost_usd", "acknowledge_paid_disclosure"}
        or data["scope"] not in {"project", "competitor"} or data["acknowledge_paid_disclosure"] is not True
        or type(data["location_code"]) is not int or not 1 <= data["location_code"] <= 999999999
        or type(data["language_code"]) is not str or not re.fullmatch(r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?", data["language_code"])):
        raise ValidationError("Explicitly select one configured source, reviewed Labs market/language and acknowledge paid estimate disclosure.")
    _hostname(data["origin"])
    money(data["max_cost_usd"])


def target_source(project, actor, data):
    validate_input(data)
    # Same exact-host project/competitor proof as the D450 index profile; no www stripping or broadening.
    return _index_source(project, actor, {key: data[key] for key in ("scope", "origin", "max_cost_usd", "acknowledge_paid_disclosure")})


def configuration():
    config = SerpConfiguration.objects.filter(key="primary").first()
    if config is None or not config.traffic_enabled or config.traffic_reviewed_until is None or config.traffic_reviewed_until <= timezone.now():
        raise ValidationError("Traffic estimate capability, price or commercial/terms review unavailable.")
    config.full_clean()
    return config


def selection(project, actor, data):
    proof, config = target_source(project, actor, data), configuration()
    if (str(data["location_code"]) not in config.keyword_locations or data["language_code"] not in config.keyword_languages
        or config.traffic_estimated_cost_usd > money(data["max_cost_usd"])):
        raise ValidationError("Refresh reviewed Labs market/language and the one-target estimated exposure.")
    return {"provider": "dataforseo", "configuration_id": config.pk, "revision": config.revision,
        "estimated_task_cost_usd": str(config.traffic_estimated_cost_usd),
        "location_label": config.keyword_locations[str(data["location_code"])],
        "language_label": config.keyword_languages[data["language_code"]],
        "review_reference": config.traffic_review_reference, "target_source": proof}


def validate_job(job, *, current=False):
    validate_input(job.input_snapshot)
    config = job.config_snapshot
    keys = {"provider", "configuration_id", "revision", "estimated_task_cost_usd", "location_label", "language_label",
        "review_reference", "target_source", "budget_month"}
    if (job.handler != HANDLER or job.method_version != METHOD or job.retry_of_id or job.schedule_id or job.scheduled_for
        or type(config) is not dict or set(config) != keys or config["provider"] != "dataforseo"
        or type(config["configuration_id"]) is not int or config["configuration_id"] < 1
        or type(config["revision"]) is not int or config["revision"] < 1
        or any(type(config[key]) is not str or not 1 <= len(config[key]) <= 100 for key in ("location_label", "language_label", "review_reference"))
        or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", config["review_reference"])
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}", str(config["budget_month"]))):
        raise ValidationError("Use an immutable explicit traffic estimate selection, without automatic repeats.")
    proof = config["target_source"]
    if (type(proof) is not dict or set(proof) != {"scope", "origin", "hostname", "source_sha256"}
        or proof["scope"] != job.input_snapshot["scope"] or proof["origin"] != job.input_snapshot["origin"]
        or proof["hostname"] != _hostname(proof["origin"]) or type(proof["source_sha256"]) is not str
        or not re.fullmatch(r"[0-9a-f]{64}", proof["source_sha256"])
        or money(config["estimated_task_cost_usd"]) > money(job.input_snapshot["max_cost_usd"])):
        raise ValidationError("Keep the exact original project/competitor target proof and estimated exposure.")
    if current and (selection(job.project, job.actor, job.input_snapshot) != {k: v for k, v in config.items() if k != "budget_month"}
        or config["budget_month"] != timezone.now().strftime("%Y-%m")):
        raise ValidationError("Traffic estimate source, operator review or budget month changed.")


def source_current(job):
    try:
        validate_job(job)
        return target_source(job.project, job.actor, job.input_snapshot) == job.config_snapshot["target_source"]
    except (ObjectDoesNotExist, PermissionDenied, ValidationError, ValueError, TypeError, KeyError):
        return False


def queue_estimate(*, project, actor, data, revision, request_key):
    from .services import queue_job
    validate_input(data)
    if type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,63}", request_key):
        raise ValidationError("Use a bounded traffic estimate request key.")
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
        target_source(project, actor, data)
        existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=request_key).first()
        if existing:
            if existing.actor_id != actor.pk or existing.input_snapshot != data:
                raise ValidationError("Request key belongs to another traffic estimate selection.")
            return existing
        require_billable_access(organization=project.organization)
        selected = selection(project, actor, data)
        if type(revision) is not int or revision != selected["revision"]:
            raise ValidationError("Refresh traffic estimate configuration before submitting.")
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


def parse_estimate(payload, data, proof):
    try:
        if payload.get("status_code") != 20000 or type(payload.get("tasks")) is not list or len(payload["tasks"]) != 1:
            raise ValueError
        task = payload["tasks"][0]
        if task.get("status_code") != 20000:
            raise SerpError("provider_task_unavailable")
        task_id, results, echo = task.get("id"), task.get("result"), task.get("data")
        if (type(task_id) is not str or not re.fullmatch(r"[A-Za-z0-9-]{1,128}", task_id)
            or type(results) is not list or len(results) != 1 or type(echo) is not dict):
            raise ValueError
        expected = {"targets": [proof["hostname"]], "location_code": data["location_code"], "language_code": data["language_code"],
            "item_types": ["organic"]}
        if any(type(echo.get(key)) is not type(value) or echo[key] != value for key, value in expected.items()):
            raise ValueError
        result = results[0]
        if any(result.get(key) != data[key] for key in ("location_code", "language_code")):
            raise ValueError
        items = result.get("items")
        if items is None and result.get("items_count") == 0:
            items = []
        if type(items) is not list or len(items) > 1 or result.get("items_count") != len(items):
            raise ValueError
        estimate = None
        if items:
            item = items[0]
            if item.get("se_type") != "google" or item.get("target") != proof["hostname"] or type(item.get("metrics")) is not dict:
                raise ValueError
            organic = item["metrics"].get("organic")
            if organic is not None and type(organic) is not dict:
                raise ValueError
            if organic is not None:
                buckets = {key: _integer(organic.get(key), 10**9) for key in POSITION_BUCKETS}
                estimate = {"estimated_monthly_organic_traffic": _decimal(organic.get("etv"), "1000000000000"),
                    "ranking_keyword_count": _integer(organic.get("count"), 10**9),
                    "estimated_paid_equivalent_cost_usd": _decimal(organic.get("estimated_paid_traffic_cost"), "1000000000000"),
                    "ranking_position_buckets": buckets if any(value is not None for value in buckets.values()) else None}
        output = {"method": METHOD, "provider": "dataforseo", "provider_task_id": task_id, "collected_at": timezone.now().isoformat(),
            "target_source": proof, "target_scope": "selected_hostname_as_provider_target_no_www_stripping_or_subdomain_merge",
            "market": {"location_code": data["location_code"], "language_code": data["language_code"]}, "device": None,
            "definition_reference": DEFINITION, "provider_definition_version": None,
            "estimate_meaning": "provider_modeled_monthly_organic_clicks_from_ranked_keywords_ctr_and_volume_not_actual_visits_sessions_or_first_party_analytics",
            "cost_meaning": "provider_paid_search_equivalent_value_not_revenue_or_spend",
            "coverage": "provider_keyword_database_for_one_market_language_not_all_search_demand_or_other_engines",
            "absence_meaning": "missing_or_null_estimate_never_means_zero_traffic",
            "comparison_meaning": "compare_only_same_method_market_language_and_provider_definition",
            "estimate": estimate, "raw_response_retained": False, "reported_cost_usd": _reported_cost(payload),
            "source_sha256": sha256(json.dumps(payload, sort_keys=True, allow_nan=False).encode()).hexdigest()}
        if len(json.dumps(output, allow_nan=False).encode()) > 16384:
            raise ValueError
        return output
    except SerpError:
        raise
    except (ValidationError, ValueError, KeyError, TypeError, AttributeError, OverflowError, UnicodeError, ArithmeticError):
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
            config.traffic_enabled = False
            if cost is not None:
                config.enabled = config.keyword_enabled = config.backlink_enabled = False
                error = "reported_cost_exceeded_estimate"
            config.revision += 1
            # A safety stop must still persist when a different capability review expired in flight.
            SerpConfiguration.objects.filter(pk=config.pk).update(enabled=config.enabled, keyword_enabled=config.keyword_enabled,
                backlink_enabled=config.backlink_enabled, traffic_enabled=False, revision=config.revision, updated_at=timezone.now(),
                **({"maps_enabled": False, "domain_metrics_enabled": False} if cost is not None else {}))
        try:
            if not source_current(job):
                raise PermissionDenied
            denied = usage_denial(job=job)
        except PermissionDenied:
            denied = "actor_or_source_revoked"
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
def execute_estimate(job_id):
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
            proof = job.config_snapshot["target_source"]
            payload = collect_traffic(proof["hostname"], job.input_snapshot, secret,
                checkpoint=lambda: _checkpoint(job_id), before_send=lambda: _attempt(job_id))
            cost = _reported_cost(payload)
            return _finish(job_id, output=parse_estimate(payload, job.input_snapshot, proof), cost=cost)
        except (PermissionDenied, ObjectDoesNotExist):
            return _finish(job_id, error="actor_or_source_revoked", cost=cost)
        except ValidationError:
            return _finish(job_id, error="selection_changed", cost=cost)
        except SerpError as error:
            return _finish(job_id, error=error.category, cost=cost)


def recover_estimates(*, limit=20):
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
