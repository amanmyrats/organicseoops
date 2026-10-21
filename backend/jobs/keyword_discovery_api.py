"""Private external keyword snapshots and explicitly acknowledged paid collection."""
from http import HTTPStatus
import re

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods

from tenancy.models import DomainAlias
from tenancy.services import Action, project_has_origin, require_project_action
from .ai_text_api import _project
from .models import JobCancellation, JobRun
from .research_api import _result
from .serp_api import _body
from .keyword_discovery import HANDLER, METHOD, LIMIT, configuration, queue_discovery
from .services import cancel_job
from .usage import UsageLimitError, require_billable_access


def job_payload(job, *, detailed=False):
    current = project_has_origin(job.project, job.input_snapshot["origin"])
    step = job.steps.filter(sequence=1).first()
    return {"id": job.pk, "project_id": job.project_id, "status": job.status, "request_key": job.idempotency_key,
        "selection": job.input_snapshot, "source": job.config_snapshot, "source_current": current,
        "created_at": job.created_at.isoformat(), "error_category": job.error_category or job.dispatch_error,
        "cancel_requested": JobCancellation.objects.filter(job=job).exists(), "attempted": step is not None,
        "reported_cost_usd": step.output.get("reported_cost_usd") if step else None,
        "evidence": job.output if current and detailed and job.output else None}


def _capabilities():
    try:
        config = configuration()
        return {"provider": "dataforseo", "engine": "google", "revision": config.revision,
            "locations": config.keyword_locations, "languages": config.keyword_languages, "limit": LIMIT,
            "estimated_task_cost_usd": str(config.keyword_estimated_cost_usd),
            "reviewed_until": config.keyword_reviewed_until.isoformat(), "hard_provider_cost_cap": False}
    except ValidationError:
        return None


@require_http_methods(["GET", "POST"])
def project_keywords(request, organization_id, project_id, job_id=None):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        query = JobRun.objects.filter(project=project, organization_id=organization_id, handler=HANDLER).select_related("project")
        job = query.get(pk=job_id) if job_id else None
        if request.method == "POST":
            if request.GET:
                raise ValidationError("Use the exact keyword command address.")
            require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
            if not ratelimit.consume(request, action="keyword_discovery", user=request.user):
                return _result({"message": "Too many keyword decisions."}, HTTPStatus.TOO_MANY_REQUESTS)
            data = _body(request)
            if job:
                if data != {"command": "cancel"}:
                    raise ValidationError("Use an explicit cancellation command.")
                job, _changed, _pending = cancel_job(job=job, actor=request.user)
                return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job)})
            if set(data) != {"command", "sample", "revision", "request_key", "acknowledge_paid_disclosure"} or data.pop("command") != "discover":
                raise ValidationError("Use exact keyword discovery fields.")
            if data.pop("acknowledge_paid_disclosure") is not True:
                raise ValidationError("Acknowledge provider disclosure, paid exposure and retaining/exporting the result.")
            job = queue_discovery(project=project, actor=request.user, data=data.pop("sample"), **data)
            return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job)}, HTTPStatus.ACCEPTED)
        if job:
            if request.GET:
                raise ValidationError("Use the exact keyword snapshot address.")
            return _result({"project_id": project.pk, "method": METHOD, "job": job_payload(job, detailed=True)})
        if set(request.GET) - {"before", "request_key"} or any(len(values) != 1 for _, values in request.GET.lists()):
            raise ValidationError("Use one bounded keyword history cursor or key.")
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
            "capabilities": _capabilities(), "origins": sorted({project.canonical_origin, *DomainAlias.objects.filter(project=project).values_list("origin", flat=True)}),
            "jobs": [job_payload(row) for row in rows[:20]], "next_before": rows[19].pk if len(rows) > 20 else None,
            "live_verified": False, "automatic_repeat": False, "automatic_pagination": False})
    except PermissionDenied:
        return _result({"message": "Current project authority required."}, HTTPStatus.FORBIDDEN)
    except ObjectDoesNotExist:
        return _result({"message": "Keyword configuration or snapshot unavailable."}, HTTPStatus.NOT_FOUND)
    except UsageLimitError as error:
        return _result({"message": "Job allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (ValidationError, IntegrityError, ValueError, TypeError, UnicodeError, RecursionError):
        return _result({"message": "Keyword request unconfirmed. Look up its original key before another paid selection."}, HTTPStatus.CONFLICT)
