"""Private bounded backlink-index history and explicit paid decisions."""
from http import HTTPStatus
import re

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods

from tenancy.models import DomainAlias
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action
from .ai_text_api import _project
from .backlink_index import (HANDLER, METHOD, LIMIT, _hostname, configuration, queue_snapshot, scope_block, scoped_sample,
    source_current)
from .models import JobCancellation, JobRun
from .research_api import _result
from .serp_api import _body
from .services import cancel_job
from .usage import UsageLimitError, require_billable_access


def job_payload(job, *, detailed=False):
    current = source_current(job)
    step = job.steps.filter(sequence=1).first()
    evidence = job.output if current and detailed and job.output else None
    scope = None
    if evidence is not None:
        source = SourceScope(job.project)
        evidence, scope = scoped_sample(job, evidence, source), scope_block(job, source)
    payload = {"id": job.pk, "project_id": job.project_id, "status": job.status, "request_key": job.idempotency_key,
        "selection": job.input_snapshot, "source": job.config_snapshot, "source_current": current,
        "created_at": job.created_at.isoformat(), "error_category": job.error_category or job.dispatch_error,
        "cancel_requested": JobCancellation.objects.filter(job=job).exists(), "attempted": step is not None,
        "reported_cost_usd": step.output.get("reported_cost_usd") if step else None,
        "evidence": evidence}
    if scope is not None:
        payload["scope"] = scope
    return payload


def _capabilities():
    try:
        config = configuration()
        return {"provider": "dataforseo", "revision": config.revision, "limit": LIMIT,
            "estimated_task_cost_usd": str(config.backlink_estimated_cost_usd),
            "reviewed_until": config.backlink_reviewed_until.isoformat(), "hard_provider_cost_cap": False}
    except ValidationError:
        return None


def _targets(project):
    own = sorted({project.canonical_origin, *DomainAlias.objects.filter(project=project).values_list("origin", flat=True)})
    try:
        competitors = project.configuration.competitor_origins
    except ObjectDoesNotExist:
        competitors = []
    if type(competitors) is not list or len(competitors) > 50 or any(type(origin) is not str for origin in competitors):
        competitors = []
    rows = []
    for scope, origins in (("project", own), ("competitor", sorted(set(competitors)))):
        for origin in origins[:100]:
            try:
                hostname, available = _hostname(origin), True
            except ValidationError:
                hostname, available = None, False
            rows.append({"scope": scope, "origin": origin, "hostname": hostname, "available": available})
    return rows, len(own) > 100


@require_http_methods(["GET", "POST"])
def project_backlinks(request, organization_id, project_id, job_id=None):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        query = JobRun.objects.filter(project=project, organization_id=organization_id, handler=HANDLER).select_related("project__organization", "actor")
        job = query.get(pk=job_id) if job_id else None
        if request.method == "POST":
            if request.GET:
                raise ValidationError("Use the exact backlink command address.")
            require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
            if not ratelimit.consume(request, action="backlink_index", user=request.user):
                return _result({"message": "Too many backlink decisions."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _body(request)
            if job:
                if data != {"command": "cancel"}:
                    raise ValidationError("Use an explicit cancellation command.")
                job, _changed, _pending = cancel_job(job=job, actor=request.user)
                return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job)})
            if set(data) != {"command", "sample", "revision", "request_key"} or data.pop("command") != "observe":
                raise ValidationError("Use exact backlink-index command fields.")
            job = queue_snapshot(project=project, actor=request.user, data=data.pop("sample"), **data)
            return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job)}, HTTPStatus.ACCEPTED)
        if job:
            if request.GET:
                raise ValidationError("Use the exact backlink snapshot address.")
            return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job, detailed=True)})
        if set(request.GET) - {"before", "request_key"} or any(len(values) != 1 for _, values in request.GET.lists()):
            raise ValidationError("Use one bounded backlink history cursor or key.")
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
        targets, targets_truncated = _targets(project)
        return _result({"project_id": project.pk, "method": METHOD, "can_manage": can_manage, "can_collect": can_collect,
            "capabilities": _capabilities(), "targets": targets, "targets_truncated": targets_truncated,
            "jobs": [job_payload(row) for row in rows[:20]], "next_before": rows[19].pk if len(rows) > 20 else None,
            "live_verified": False, "automatic_repeat": False, "automatic_pagination": False})
    except PermissionDenied:
        return _result({"message": "Current project authority required."}, HTTPStatus.FORBIDDEN)
    except ObjectDoesNotExist:
        return _result({"message": "Backlink configuration or snapshot unavailable."}, HTTPStatus.NOT_FOUND)
    except UsageLimitError as error:
        return _result({"message": "Job allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (ValidationError, IntegrityError, ValueError, TypeError, UnicodeError, RecursionError):
        return _result({"message": "Backlink request unconfirmed. Look up its original key before another paid selection."}, HTTPStatus.CONFLICT)
