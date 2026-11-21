"""C19.1b: one explicit, paid DataForSEO domain rank + spam score run for selected project/competitor hostnames.

A run sends at most two requests (Backlinks `bulk_ranks`, then `bulk_spam_score`), each one `JobStep` that is the spend
checkpoint. It never resends a request, stops before a send that would pass the reserved `max_cost_usd`, and stops (and
disables these runs) when a charge becomes unknown. The values are DataForSEO's own estimates under DataForSEO's names,
never our score; a target the provider does not report stays null, never 0.
"""
from datetime import timedelta
from decimal import Decimal
import re

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.serp_models import SerpConfiguration
from tenancy.models import Organization, Project, ProjectConfiguration
from tenancy.services import project_has_origin
from .backlink_index import _hostname, target_source
from .models import JobCancellation, JobRun, JobStatus, JobStep
from .serp import SHARED_PROVIDER_HANDLERS, SerpCapacityError, _reported_cost, credentials, money
from .serp_transport import SerpError, collect_bulk_ranks, collect_bulk_spam_score
from .usage import require_billable_access, settle_usage, usage_denial

HANDLER = "collect_domain_metrics"
METHOD = "dataforseo-backlinks-domain-metrics-v1"
STAGE = "Attempt one paid domain metric request"
MAX_TARGETS = 25  # D435: the project host plus up to 24 saved competitors per run.
RANK_SCALE = "one_hundred"
METRICS = ("domain_rank", "spam_score")  # Step 1 is bulk_ranks, step 2 bulk_spam_score.
DEFINITIONS = {"domain_rank": "https://dataforseo.com/help-center/what_is_rank_in_backlinks_api",
    "spam_score": "https://dataforseo.com/help-center/what-is-spam-score-and-how-is-it-calculated"}
INPUT_KEYS = {"targets", "max_cost_usd", "acknowledge_paid_disclosure"}
CONFIG_KEYS = {"provider", "configuration_id", "revision", "price_per_request_usd", "price_per_target_usd",
    "estimated_request_usd", "estimated_total_usd", "rank_scale", "review_reference", "target_sources", "budget_month"}
PROOF_KEYS = {"scope", "origin", "hostname", "source_sha256"}
METHOD_TEXT = {"method": METHOD, "requests": ["backlinks/bulk_ranks/live (rank_scale one_hundred)", "backlinks/bulk_spam_score/live"],
    "meaning": "DataForSEO's own domain rank (0-100 on the requested scale, 0 = no backlinks detected) and spam score (0-100) for each selected hostname, shown under DataForSEO's names; not our authority score",
    "absence": "A hostname the provider did not report stays empty, never 0.",
    "cost": "Each request reserves the operator-entered request price plus targets x per-target price (pending confirmation); the reported cost is the provider's figure.",
    "definitions": DEFINITIONS}


class MetricError(Exception):
    pass


def validate_input(data):
    if (type(data) is not dict or set(data) != INPUT_KEYS or data["acknowledge_paid_disclosure"] is not True
        or type(data["targets"]) is not list or not 1 <= len(data["targets"]) <= MAX_TARGETS
        or any(type(target) is not dict or set(target) != {"scope", "origin"} or target["scope"] not in {"project", "competitor"}
            for target in data["targets"])):
        raise ValidationError(f"Select 1-{MAX_TARGETS} project or competitor hostnames and acknowledge the paid disclosure.")
    hosts = [_hostname(target["origin"]) for target in data["targets"]]
    if len(set(hosts)) != len(hosts):
        raise ValidationError("Select each hostname once.")
    money(data["max_cost_usd"])
    return hosts


def _proof(project, actor, data, target, cache):
    key = (project.pk, actor.pk, target["scope"], target["origin"])
    if cache is None or key not in cache:
        proof = target_source(project, actor, {**target, "max_cost_usd": data["max_cost_usd"], "acknowledge_paid_disclosure": True})
        if cache is None:
            return proof
        cache[key] = proof
    return cache[key]


def proofs(project, actor, data, cache=None):
    validate_input(data)
    return [_proof(project, actor, data, target, cache) for target in data["targets"]]


def configuration():
    config = SerpConfiguration.objects.filter(key="primary").first()
    if (config is None or not config.domain_metrics_enabled or config.domain_metrics_reviewed_until is None
        or config.domain_metrics_reviewed_until <= timezone.now()):
        raise ValidationError("Domain rank and spam score capability, price or review unavailable.")
    config.full_clean()
    return config


def estimate(targets, price_per_request, price_per_target):
    quantum = Decimal("0.000001")
    request = (Decimal(price_per_request) + targets * Decimal(price_per_target)).quantize(quantum)
    return {"price_per_request_usd": str(Decimal(price_per_request).quantize(quantum)),
        "price_per_target_usd": str(Decimal(price_per_target).quantize(quantum)),
        "estimated_request_usd": str(request), "estimated_total_usd": str((request * len(METRICS)).quantize(quantum))}


def selection(project, actor, data, cache=None):
    sources, config = proofs(project, actor, data, cache), configuration()
    cost = estimate(len(sources), config.domain_metrics_price_per_request_usd, config.domain_metrics_price_per_target_usd)
    if Decimal(cost["estimated_total_usd"]) > money(data["max_cost_usd"]):
        raise ValidationError("Refresh the run's estimated cost (two requests x (request price + targets x target price)).")
    return {"provider": "dataforseo", "configuration_id": config.pk, "revision": config.revision, **cost,
        "rank_scale": RANK_SCALE, "review_reference": config.domain_metrics_review_reference, "target_sources": sources}


def validate_job(job, *, current=False):
    hosts = validate_input(job.input_snapshot)
    config = job.config_snapshot
    if (job.handler != HANDLER or job.method_version != METHOD or job.retry_of_id or job.schedule_id or job.scheduled_for
        or type(config) is not dict or set(config) != CONFIG_KEYS or config["provider"] != "dataforseo"
        or type(config["configuration_id"]) is not int or config["configuration_id"] < 1
        or type(config["revision"]) is not int or config["revision"] < 1 or config["rank_scale"] != RANK_SCALE
        or type(config["review_reference"]) is not str or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", config["review_reference"])
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}", str(config["budget_month"]))
        or type(config["target_sources"]) is not list or len(config["target_sources"]) != len(hosts)):
        raise ValidationError("Use an immutable explicit domain metric selection, without automatic repeats.")
    for proof, target, host in zip(config["target_sources"], job.input_snapshot["targets"], hosts):
        if (type(proof) is not dict or set(proof) != PROOF_KEYS or proof["scope"] != target["scope"]
            or proof["origin"] != target["origin"] or proof["hostname"] != host
            or type(proof["source_sha256"]) is not str or not re.fullmatch(r"[0-9a-f]{64}", proof["source_sha256"])):
            raise ValidationError("Keep the exact original project/competitor target proofs.")
    cost = estimate(len(hosts), config["price_per_request_usd"], config["price_per_target_usd"])
    if (any(cost[key] != config[key] for key in cost)
        or Decimal(config["estimated_total_usd"]) > money(job.input_snapshot["max_cost_usd"])):
        raise ValidationError("Keep the original prices and estimated exposure.")
    if current and (selection(job.project, job.actor, job.input_snapshot) != {k: v for k, v in config.items() if k != "budget_month"}
        or config["budget_month"] != timezone.now().strftime("%Y-%m")):
        raise ValidationError("Domain metric targets, configuration, review or budget month changed.")


def current_targets(job):
    """Read-time view: is each stored target still one of the project's origins or saved competitors?

    A removed competitor (or alias) hides only its own values. The competitor proof hashes the whole project
    configuration, so it is used for the run itself (`source_current`), not to decide which stored rows stay visible.
    """
    try:
        validate_job(job)
        configured = ProjectConfiguration.objects.filter(project=job.project).values_list("competitor_origins", flat=True).first()
        configured = configured if type(configured) is list else []
        return [project_has_origin(job.project, target["origin"]) if target["scope"] == "project" else target["origin"] in configured
            for target in job.input_snapshot["targets"]]
    except (ObjectDoesNotExist, ValidationError, ValueError, TypeError, KeyError):
        return []


def source_current(job, cache=None):
    """Strict: every stored project/competitor proof still holds for the run's actor."""
    try:
        validate_job(job)
        return proofs(job.project, job.actor, job.input_snapshot, cache) == job.config_snapshot["target_sources"]
    except (ObjectDoesNotExist, PermissionDenied, ValidationError, ValueError, TypeError, KeyError):
        return False


def queue_metrics(*, project, actor, data, revision, request_key):
    from .services import queue_job
    validate_input(data)
    if type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,63}", request_key):
        raise ValidationError("Use a bounded domain metric request key.")
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
        cache = {}
        proofs(project, actor, data, cache)
        existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=request_key).first()
        if existing:
            if existing.actor_id != actor.pk or existing.input_snapshot != data:
                raise ValidationError("Request key belongs to another domain metric selection.")
            return existing
        require_billable_access(organization=project.organization)
        selected = selection(project, actor, data, cache)
        if type(revision) is not int or revision != selected["revision"]:
            raise ValidationError("Refresh domain metric configuration before submitting.")
        month = timezone.now().strftime("%Y-%m")
        reserved = config.reserved_exposure_usd if config.budget_month == month else Decimal("0")
        if reserved + money(data["max_cost_usd"]) > config.monthly_exposure_usd:
            raise ValidationError("Shared DataForSEO monthly estimated exposure is exhausted.")
        if JobRun.objects.filter(handler__in=SHARED_PROVIDER_HANDLERS, status__in=[JobStatus.QUEUED, JobStatus.RUNNING]).exists():
            raise SerpCapacityError("The shared DataForSEO provider slot has unfinished work.")
        config.budget_month, config.reserved_exposure_usd = month, reserved + money(data["max_cost_usd"])
        config.save(update_fields=["budget_month", "reserved_exposure_usd", "updated_at"])
        selected["budget_month"] = month
        return queue_job(project=project, actor=actor, handler=HANDLER, input_snapshot=data,
            config_snapshot=selected, idempotency_key=request_key)


def _value(value, *, integer):
    if value is None:
        return None
    if type(value) is int and 0 <= value <= 100:
        return value
    if not integer and type(value) is float and value == value and 0 <= value <= 100:
        return round(value, 2)
    raise MetricError("malformed_response")


def parse_metric(payload, metric, hosts):
    """Map each sent hostname to the provider value (None = not reported). Raises MetricError with a category."""
    try:
        if payload.get("status_code") != 20000 or type(payload.get("tasks")) is not list or len(payload["tasks"]) != 1:
            raise ValueError
        task = payload["tasks"][0]
        if type(task) is not dict:
            raise ValueError
        if task.get("status_code") != 20000:
            raise MetricError("provider_task_unavailable")
        echo, results = task.get("data"), task.get("result")
        if type(echo) is not dict or echo.get("targets") != hosts:
            raise ValueError
        if metric == "domain_rank" and echo.get("rank_scale", RANK_SCALE) != RANK_SCALE:
            raise ValueError
        if type(results) is not list or len(results) != 1 or type(results[0]) is not dict:
            raise ValueError
        items = results[0].get("items")
        if items is None and results[0].get("items_count") == 0:
            items = []
        if type(items) is not list or results[0].get("items_count") != len(items) or len(items) > len(hosts):
            raise ValueError
        values, field = dict.fromkeys(hosts), "rank" if metric == "domain_rank" else "spam_score"
        seen = set()
        for item in items:
            if (type(item) is not dict or item.get("target") not in values or item["target"] in seen
                or (metric == "spam_score" and item.get("type", "backlinks_bulk_spam_score") != "backlinks_bulk_spam_score")):
                raise ValueError
            seen.add(item["target"])
            values[item["target"]] = _value(item.get(field), integer=metric == "domain_rank")
        return values
    except MetricError:
        raise
    except (ValueError, KeyError, TypeError, AttributeError):
        raise MetricError("malformed_response") from None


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
    """Persist the unknown-charge boundary for one request, or refuse the send at the spend cap."""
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
        price = Decimal(job.config_snapshot["estimated_request_usd"])
        spent = sum((Decimal(step.output["reported_cost_usd"]) for step in steps), Decimal("0"))
        if spent + price > money(job.input_snapshot["max_cost_usd"]):
            raise SerpError("budget_cap_reached")
        JobStep.objects.create(job=job, sequence=index + 1, name=STAGE, status=JobStep.Status.RUNNING,
            output={"metric": METRICS[index], "reserved_usd": str(price), "reported_cost_usd": None, "state": "attempted"})
        _touch(job_id)


def _record(job_id, index, *, values=None, error="", cost=None):
    with transaction.atomic():
        step = JobStep.objects.select_for_update().get(job_id=job_id, sequence=index + 1, job__handler=HANDLER)
        step.status = JobStep.Status.SUCCEEDED if values is not None else JobStep.Status.FAILED
        step.progress_percent = 100
        step.error_category = error
        step.output = {**step.output, "reported_cost_usd": cost, "state": "collected" if values is not None else "failed",
            **({"values": values} if values is not None else {})}
        step.save()
        _touch(job_id)


def _finish(job_id, *, error=""):
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
        if job.status != JobStatus.RUNNING:
            return False
        steps = list(job.steps.select_for_update().order_by("sequence"))
        price, cap = Decimal(job.config_snapshot["estimated_request_usd"]), money(job.input_snapshot["max_cost_usd"])
        costs = [step.output.get("reported_cost_usd") for step in steps]
        unknown = any(step.status == JobStep.Status.RUNNING or cost is None for step, cost in zip(steps, costs))
        known = [Decimal(cost) for cost in costs if cost is not None]
        if any(cost > price for cost in known) or sum(known, Decimal("0")) > cap:
            # The operator's estimate was wrong: stop every DataForSEO capability, as the other paid jobs do.
            config.revision += 1
            SerpConfiguration.objects.filter(pk=config.pk).update(enabled=False, keyword_enabled=False, backlink_enabled=False,
                traffic_enabled=False, maps_enabled=False, domain_metrics_enabled=False, revision=config.revision,
                updated_at=timezone.now())
            error = "reported_cost_exceeded_estimate"
        elif unknown:
            config.revision += 1
            SerpConfiguration.objects.filter(pk=config.pk).update(domain_metrics_enabled=False, revision=config.revision,
                updated_at=timezone.now())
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
        collected = {step.output["metric"]: step.output["values"] for step in steps if step.status == JobStep.Status.SUCCEEDED}
        output = {}
        if collected and not cancelled:
            states = {step.output["metric"]: step.output["state"] if step.status == JobStep.Status.SUCCEEDED
                else (step.error_category or "failed") for step in steps}
            output = {"method": METHOD, "provider": "dataforseo", "collected_at": timezone.now().isoformat(),
                "rank_scale": RANK_SCALE, "definition_references": DEFINITIONS,
                "requests": {metric: states.get(metric, "not_attempted") for metric in METRICS},
                "targets": [{**{key: proof[key] for key in ("scope", "origin", "hostname")},
                    **{metric: collected[metric].get(proof["hostname"]) if metric in collected else None for metric in METRICS}}
                    for proof in job.config_snapshot["target_sources"]],
                "stop_reason": error or None, "estimated_total_usd": job.config_snapshot["estimated_total_usd"],
                "reported_cost_usd": None if unknown else str(sum(known, Decimal("0"))),
                "price_meaning": "operator_entered_price_pending_confirmation_reported_cost_is_the_provider_figure",
                "metric_meaning": "dataforseo_estimates_under_dataforseo_names_not_our_authority_score",
                "absence_meaning": "null_means_not_reported_by_the_provider_never_zero",
                "raw_response_retained": False}
        partial = len(collected) < len(METRICS) or bool(error)
        job.output = output
        job.error_category = ((denied or "cancelled") if cancelled else error or ("some_requests_failed" if partial else ""))[:64]
        job.status = (JobStatus.CANCELLED if cancelled else JobStatus.FAILED if not collected
            else JobStatus.PARTIALLY_SUCCEEDED if partial else JobStatus.SUCCEEDED)
        job.save(update_fields=["status", "output", "error_category", "updated_at"])
        if hasattr(job, "usage"):
            settle_usage(job=job, actual_units=len(steps))
        return job.status == JobStatus.SUCCEEDED


@sensitive_variables()
def execute_metrics(job_id):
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
            hosts = [proof["hostname"] for proof in job.config_snapshot["target_sources"]]
            for index, collect in enumerate((collect_bulk_ranks, collect_bulk_spam_score)):
                written = []

                def before_send(index=index, written=written):
                    _attempt(job_id, index)
                    written.append(True)

                def checkpoint(written=written):
                    # Once this request's step exists it may be charged, so its response is always recorded.
                    if not written:
                        _checkpoint(job_id)
                try:
                    payload = collect(hosts, secret, checkpoint=checkpoint, before_send=before_send)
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
                    values = parse_metric(payload, METRICS[index], hosts)
                except MetricError as failed:
                    _record(job_id, index, error=str(failed), cost=cost)
                    if str(failed) == "malformed_response":
                        error = "malformed_response"  # A format mismatch would repeat; stop paying for it.
                        break
                    continue
                _record(job_id, index, values=values, cost=cost)
                if Decimal(cost) > Decimal(job.config_snapshot["estimated_request_usd"]):
                    break  # _finish stops every capability.
        except (PermissionDenied, ObjectDoesNotExist):
            error = "actor_or_source_revoked"
        except ValidationError:
            error = "selection_changed"
        except SerpError as stop:
            error = stop.category
        return _finish(job_id, error=error)


def recover_metrics(*, limit=20):
    """Finish quiet runs with the requests already checkpointed; never sends a request."""
    from .crawler import _crawl_execution_lock
    ids = list(JobRun.objects.filter(handler=HANDLER, status=JobStatus.RUNNING,
        updated_at__lt=timezone.now() - timedelta(minutes=3)).order_by("pk").values_list("pk", flat=True)[:limit])
    recovered = 0
    for job_id in ids:
        with _crawl_execution_lock(job_id) as acquired:
            if acquired:
                _finish(job_id, error="run_interrupted")
                recovered += 1
    return recovered
