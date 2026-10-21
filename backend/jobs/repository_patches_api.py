"""Private source-bound human patch history; no remote operations or check execution."""
from http import HTTPStatus
import json
import re
from hashlib import sha256

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from django.views.decorators.http import require_http_methods

from integrations.search_console_transport import _reject_constant, _unique_object
from tenancy.services import Action, require_project_action
from .ai_text_api import _project
from .models import JobRun
from .repository_analysis import HANDLER
from .repository_analysis_api import available
from .repository_publication import available as publication_available
from integrations.repository_models import RepositoryGrant
from integrations.repository_oauth import grant_current
from . import repository_patches as patches
from .research_api import _result


@sensitive_variables()
@sensitive_post_parameters()
@require_http_methods(["GET", "POST"])
def project_repository_patches(request, organization_id, project_id, job_id, draft_id=None):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        job = JobRun.objects.select_related("project__organization", "actor").get(
            pk=job_id, project=project, organization_id=organization_id, handler=HANDLER)
        pin = patches.source(job, request.user)
        if request.method == "POST":
            if not ratelimit.consume(request, action="repository_patch_decision", user=request.user):
                return _result({"message": "Too many patch decisions."}, HTTPStatus.TOO_MANY_REQUESTS)
            if request.GET or request.content_type != "application/json" or len(request.body) > 210000:
                raise ValidationError("Use bounded exact patch JSON commands.")
            data = json.loads(request.body, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
            event = patches.record(project=project, actor=request.user, job_id=job_id, data=data, draft_id=draft_id)
            result = {"event": patches.payload(event, request.user)}
            status = HTTPStatus.CREATED
        elif draft_id is not None:
            if request.GET:
                raise ValidationError("Use the exact draft address.")
            draft = job.steps.get(pk=draft_id, name=patches.DRAFT)
            review = patches.latest_review(job, draft_id)
            result = {"draft": patches.payload(draft, request.user, detailed=True),
                "review": patches.payload(review, request.user) if review else None}
            current = patches.latest_review(job, draft_id)
            if (current.pk if current else None) != (review.pk if review else None):
                raise PermissionDenied
            status = HTTPStatus.OK
        else:
            if set(request.GET) - {"before", "request_key"} or any(len(values) != 1 for _, values in request.GET.lists()):
                raise ValidationError("Use bounded patch history cursors.")
            query = job.steps.filter(name__in=patches.STAGES)
            before = request.GET.get("before")
            if before is not None:
                if not re.fullmatch(r"[1-9][0-9]{0,15}", before):
                    raise ValidationError("Use an actual history cursor.")
                query = query.filter(pk__lt=int(before))
            key = request.GET.get("request_key")
            if key is not None:
                if not patches.KEY.fullmatch(key):
                    raise ValidationError("Use the original bounded decision request key.")
                query = query.filter(output__request_sha256=sha256(key.encode()).hexdigest())
            rows = list(query.order_by("-sequence")[:21])
            result = {"events": [patches.payload(row, request.user) for row in rows[:20]],
                "next_before": rows[19].pk if len(rows) > 20 else None}
            status = HTTPStatus.OK
        can_manage = can_review = False
        try:
            require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
            can_manage = True
            require_project_action(project=project, user=request.user, action=Action.APPROVE)
            can_review = True
        except PermissionDenied:
            pass
        if patches.source(job, request.user) != pin:
            raise PermissionDenied
        writers = list(RepositoryGrant.objects.filter(project=project, actor=request.user, application__key="write", state="active",
            repository_id=job.config_snapshot["repository_id"], commit_sha=job.config_snapshot["commit_sha"])
            .select_related("actor", "consent", "application").order_by("-pk")[:20]) if can_review else []
        return _result({"project_id": project.pk, "job_id": job.pk, "method": patches.METHOD,
            "source": pin, "checks": "unrun", "applicability": "unverified", "can_manage": can_manage,
            "execution_available": available(check=True), "grant_id": job.input_snapshot["grant_id"], "grant_revision": job.input_snapshot["grant_revision"],
            "publication_available": publication_available(), "write_grants": [{"id": row.pk, "revision": row.revision,
                "repository_id": row.repository_id, "repository": row.repository, "commit_sha": row.commit_sha,
                "source_current": row.actor_id == request.user.pk and grant_current(row, purpose="write")} for row in writers],
            "can_review": can_review, **result}, status)
    except PermissionDenied:
        return _result({"message": "Current project and original source authority required."}, HTTPStatus.FORBIDDEN)
    except ObjectDoesNotExist:
        return _result({"message": "Source or patch record unavailable."}, HTTPStatus.NOT_FOUND)
    except (ValidationError, IntegrityError, ValueError, TypeError, KeyError, UnicodeError, RecursionError):
        return _result({"message": "Patch decision unconfirmed. Look up its original request key and inspect current source before retrying."}, HTTPStatus.CONFLICT)
