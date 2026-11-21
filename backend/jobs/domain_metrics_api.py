"""C19.1b: private domain rank + spam score run history and explicit paid decisions for one project."""
from decimal import Decimal
from http import HTTPStatus
import re

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods

from tenancy.models import DomainAlias, ProjectConfiguration
from tenancy.services import Action, require_project_action
from .ai_text_api import _project
from .backlink_index import _hostname
from .domain_metrics import HANDLER, MAX_TARGETS, METHOD, METHOD_TEXT, METRICS, configuration, current_targets, queue_metrics
from .models import JobCancellation, JobRun
from .research_api import _result
from .serp_api import _body
from .services import cancel_job
from .usage import UsageLimitError, require_billable_access


def job_payload(job, *, detailed=False):
    states = current_targets(job)  # cheap per row: no proof hashing on reads
    current = bool(states) and all(states)
    costs = [step.output.get("reported_cost_usd") for step in job.steps.all()]
    evidence = None
    if detailed and job.output and any(states):
        # A target whose project/competitor proof no longer holds (e.g. a removed competitor) keeps its row, without values.
        evidence = {**job.output, "targets": [{**row, **({} if state else {metric: None for metric in METRICS}), "source_current": state}
            for row, state in zip(job.output["targets"], states)]}
    return {"id": job.pk, "project_id": job.project_id, "status": job.status, "request_key": job.idempotency_key,
        "selection": job.input_snapshot, "source": job.config_snapshot, "source_current": current,
        "created_at": job.created_at.isoformat(), "error_category": job.error_category or job.dispatch_error,
        "cancel_requested": JobCancellation.objects.filter(job=job).exists(), "requests_attempted": len(costs),
        "reported_cost_usd": None if None in costs else str(sum((Decimal(cost) for cost in costs), Decimal("0"))),
        "evidence": evidence}


def _capabilities():
    try:
        config = configuration()
        return {"provider": "dataforseo", "revision": config.revision,
            "price_per_request_usd": str(config.domain_metrics_price_per_request_usd),
            "price_per_target_usd": str(config.domain_metrics_price_per_target_usd), "price_status": "pending_confirmation",
            "requests_per_run": len(METRICS), "max_targets": MAX_TARGETS,
            "reviewed_until": config.domain_metrics_reviewed_until.isoformat(), "hard_provider_cost_cap": False}
    except (ValidationError, ValueError, TypeError, AttributeError):
        return None


def _candidates(project):
    """Hostnames the project can select: its own origins and its saved competitors (a run re-proves each one)."""
    own = [project.canonical_origin, *DomainAlias.objects.filter(project=project, organization_id=project.organization_id)
        .order_by("pk").values_list("origin", flat=True)]
    configured = ProjectConfiguration.objects.filter(project=project).values_list("competitor_origins", flat=True).first()
    rows = [("project", origin) for origin in own] + [("competitor", origin) for origin in
        (configured if type(configured) is list else [])[:50] if type(origin) is str]
    result = []
    for scope, origin in rows:
        try:
            result.append({"scope": scope, "origin": origin, "hostname": _hostname(origin)})
        except ValidationError:
            result.append({"scope": scope, "origin": origin, "hostname": None})  # e.g. a www host: never broadened
    return result


@require_http_methods(["GET", "POST"])
def project_domain_metrics(request, organization_id, project_id, job_id=None):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        query = JobRun.objects.filter(project=project, organization_id=organization_id, handler=HANDLER).select_related("project__organization", "actor")
        job = query.get(pk=job_id) if job_id else None
        if request.method == "POST":
            if request.GET:
                raise ValidationError("Use the exact domain metric command address.")
            require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
            if not ratelimit.consume(request, action="domain_metrics", user=request.user):
                return _result({"message": "Too many domain metric decisions."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _body(request)
            if job:
                if data != {"command": "cancel"}:
                    raise ValidationError("Use an explicit cancellation command.")
                job, _changed, _pending = cancel_job(job=job, actor=request.user)
                return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job)})
            if set(data) != {"command", "run", "revision", "request_key"} or data.pop("command") != "run":
                raise ValidationError("Use exact domain metric command fields.")
            job = queue_metrics(project=project, actor=request.user, data=data.pop("run"), **data)
            return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job)}, HTTPStatus.ACCEPTED)
        if job:
            if request.GET:
                raise ValidationError("Use the exact domain metric address.")
            return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job, detailed=True)})
        if set(request.GET) - {"before", "request_key"} or any(len(values) != 1 for _, values in request.GET.lists()):
            raise ValidationError("Use one bounded domain metric history cursor or key.")
        before, key = request.GET.get("before"), request.GET.get("request_key")
        if before is not None:
            if not re.fullmatch(r"[1-9][0-9]{0,15}", before):
                raise ValidationError("Use an actual history cursor.")
            query = query.filter(pk__lt=int(before))
        if key is not None:
            if before is not None or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,63}", key):
                raise ValidationError("Use the original bounded request key without a history cursor.")
            query = query.filter(idempotency_key=key)
        rows = list(query.order_by("-pk")[:21])
        can_manage, can_collect = False, False
        try:
            require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
            can_manage = True
            require_billable_access(organization=project.organization)
            can_collect = True
        except (PermissionDenied, UsageLimitError):
            pass
        return _result({"project_id": project.pk, "method": METHOD, "can_manage": can_manage, "can_collect": can_collect,
            "capabilities": _capabilities(), "methodology": METHOD_TEXT,
            "candidates": _candidates(project) if can_manage else [],
            "jobs": [job_payload(row) for row in rows[:20]], "next_before": rows[19].pk if len(rows) > 20 else None,
            "live_verified": False, "automatic_repeat": False,
            "metric_meaning": "dataforseo_estimates_under_dataforseo_names_not_our_authority_score"})
    except PermissionDenied:
        return _result({"message": "Current project authority required."}, HTTPStatus.FORBIDDEN)
    except ObjectDoesNotExist:
        return _result({"message": "Domain metric configuration or record unavailable."}, HTTPStatus.NOT_FOUND)
    except UsageLimitError as error:
        return _result({"message": "Job allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (ValidationError, IntegrityError, ValueError, TypeError, UnicodeError, RecursionError):
        return _result({"message": "Domain metric request unconfirmed. Look up its original key before another paid selection."}, HTTPStatus.CONFLICT)
