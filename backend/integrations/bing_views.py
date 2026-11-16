"""Bing Webmaster consent, credential, and manual sync endpoints; credentials never return to the browser."""
from datetime import date, timedelta
from http import HTTPStatus
import json
import re

from allauth.core import ratelimit
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from jobs.models import JobCancellation, JobRun, JobStatus
from jobs.services import cancel_job
from jobs.usage import UsageLimitError
from tenancy.models import Organization, Project
from tenancy.services import Action, _recent_authentication, require_project_action
from .bing_auth import (REMOTE_REMOVAL, begin_consent, complete_consent, connect_api_key, disconnect_grant,
    report_unknown_exchange_revoked)
from .bing_models import BingWebmasterApplication, BingWebmasterGrant, BingWebmasterIntent
from .bing_sync import HANDLER, HISTORY_DAYS, METHOD, QUERY_ROWS, queue_sync, source_current
from .bing_transport import BingError
from .models import SyncCursor
from .oauth_views import _project, _redirect, _response


def _body(request, fields, *, limit=2048):
    if request.content_type != "application/json" or len(request.body) > limit:
        raise ValidationError("Use a bounded JSON request.")
    try:
        value = json.loads(request.body)
    except (ValueError, UnicodeError):
        raise ValidationError("Use valid JSON.") from None
    if type(value) is not dict or set(value) != fields:
        raise ValidationError("Check request fields.")
    return value


def job_payload(job, *, detailed=False):
    current = source_current(job)
    return {"id": job.pk, "project_id": job.project_id, "status": job.status,
        "created_at": job.created_at.isoformat(), "error_category": job.error_category or job.dispatch_error,
        "grant_id": job.input_snapshot["grant_id"], "date_start": job.input_snapshot["date_start"],
        "date_end": job.input_snapshot["date_end"], "source_current": current,
        "cancel_requested": JobCancellation.objects.filter(job=job).exists(),
        "evidence": job.output if detailed and current and job.status in {JobStatus.SUCCEEDED, JobStatus.PARTIALLY_SUCCEEDED} else None}


def _sync_metadata(grant, cursor, today):
    start = (cursor.position.get("next_start") if cursor else None) or (today - timedelta(days=7)).isoformat()
    end = min(date.fromisoformat(start) + timedelta(days=30), today - timedelta(days=1))
    return {"suggested_start": start, "suggested_end": end.isoformat(),
        "cursor": None if cursor is None else {"status": cursor.status, "error_category": cursor.error_category,
            "quota_state": cursor.quota_state, "retry_after": cursor.retry_after.isoformat() if cursor.retry_after else None,
            "next_start": cursor.position.get("next_start"),
            "contiguous_reported_through": cursor.fresh_through.isoformat() if cursor.fresh_through else None,
            "last_attempt_at": cursor.last_attempt_at.isoformat() if cursor.last_attempt_at else None}}


@require_GET
def bing_grants(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        with transaction.atomic():
            Organization.objects.select_for_update().get(pk=organization_id)
            require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
            try:
                require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
                can_manage = True
            except PermissionDenied:
                can_manage = False
            rows = list(BingWebmasterGrant.objects.filter(organization_id=organization_id, project=project)
                .exclude(state="revoked").order_by("-pk")[:21])
            unknown = list(BingWebmasterIntent.objects.filter(organization_id=organization_id, project=project,
                status="consumed", bingwebmastergrant__isnull=True, user_reported_revoked_at__isnull=True).order_by("-pk")[:20])
            cursors = {row.connection_id: row for row in SyncCursor.objects.filter(project=project,
                connection_id__in=[grant.connection_id for grant in rows if grant.connection_id])}
            today = timezone.now().date()
            origins = [project.canonical_origin, *project.domain_aliases.order_by("origin").values_list("origin", flat=True)]
            return _response({"project_id": project.pk, "can_manage": can_manage, "enabled": settings.BING_WEBMASTER_ENABLED,
                "oauth_configured": BingWebmasterApplication.objects.exists(), "origins": origins[:20],
                "remote_access_removal": REMOTE_REMOVAL, "has_more": len(rows) > 20,
                "max_window_days": 31, "local_history_days": HISTORY_DAYS, "query_row_limit": QUERY_ROWS,
                "unknown_exchanges": [{"id": row.pk, "origin": row.origin, "created_at": row.created_at.isoformat(),
                    "can_report_revoked": row.used_at <= timezone.now() - timedelta(minutes=10)} for row in unknown],
                "grants": [{"id": row.pk, "origin": row.origin, "kind": row.kind, "state": row.state, "revision": row.revision,
                    "site_url": row.site_url or None, "expires_at": row.expires_at.isoformat() if row.expires_at else None,
                    "refresh_unknown": row.refresh_started_at is not None, "created_at": row.created_at.isoformat(),
                    **_sync_metadata(row, cursors.get(row.connection_id), today)} for row in rows[:20]]})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current project access unavailable."}, HTTPStatus.FORBIDDEN)


@require_POST
@sensitive_post_parameters()
@sensitive_variables("body")
def bing_api_key_connect(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="bing_connect", user=request.user):
            return _response({"error": "Too many connection attempts."}, HTTPStatus.TOO_MANY_REQUESTS)
        _recent_authentication(request, request.user)
        body = _body(request, {"origin", "api_key"})
        grant = connect_api_key(project=project, actor=request.user, origin=body["origin"], api_key=body["api_key"])
        return _response({"project_id": project.pk, "grant_id": grant.pk, "state": grant.state}, HTTPStatus.CREATED)
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reauthenticate with current manager access and a verified account."}, HTTPStatus.FORBIDDEN)
    except BingError as error:
        return _response({"error": "Bing did not confirm one verified site for this exact origin; the key was deleted locally.",
            "code": error.category}, HTTPStatus.CONFLICT)
    except (ValidationError, IntegrityError):
        return _response({"error": "Check the origin and key, or disconnect the existing Bing access for this origin first."},
            HTTPStatus.CONFLICT)


@require_POST
def bing_oauth_start(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="bing_connect", user=request.user):
            return _response({"error": "Too many consent attempts."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"origin"})
        if not request.session.session_key:
            raise PermissionDenied
        url = begin_consent(project=project, actor=request.user, origin=body["origin"], session_key=request.session.session_key)
        return _response({"authorization_url": url})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current manager access and verified account are required."}, HTTPStatus.FORBIDDEN)
    except (ValidationError, BingError, IntegrityError):
        return _response({"error": "Configure Bing OAuth and encryption, check the origin or disconnect its existing access first."},
            HTTPStatus.CONFLICT)


@require_GET
@sensitive_variables("code", "state")
def bing_oauth_callback(request):
    if not request.user.is_authenticated or not request.user.is_active:
        return _redirect("/account/login")
    try:
        if (set(request.GET) - {"code", "state", "error", "error_description"}
            or any(len(request.GET.getlist(key)) != 1 for key in request.GET)
            or not ratelimit.consume(request, action="bing_oauth_callback", user=request.user)):
            raise ValidationError("Invalid consent response.")
        grant = complete_consent(actor=request.user, session_key=request.session.session_key, state=request.GET.get("state"),
            callback_url=request.build_absolute_uri(request.path), code=request.GET.get("code"), denied="error" in request.GET)
        return _redirect(f"/app/bing/{grant.organization_id}/{grant.project_id}")
    except (PermissionDenied, ObjectDoesNotExist, ValidationError, BingError, IntegrityError):
        return _redirect("/app")


@require_POST
def bing_disconnect(request, organization_id, project_id, grant_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
        if not ratelimit.consume(request, action="bing_disconnect", user=request.user):
            return _response({"error": "Too many disconnect requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"revision"})
        if not BingWebmasterGrant.objects.filter(pk=grant_id, project=project, organization_id=organization_id).exists():
            raise PermissionDenied
        grant = disconnect_grant(grant_id=grant_id, actor=request.user, expected_revision=body["revision"])
        return _response({"project_id": project.pk, "grant_id": grant.pk, "state": grant.state,
            "remote_access_removal": REMOTE_REMOVAL})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current Bing access management unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "Bing access changed; refresh and retry."}, HTTPStatus.CONFLICT)


@require_POST
def bing_unknown_revoked(request, organization_id, project_id, intent_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        _recent_authentication(request, request.user)
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
        if not ratelimit.consume(request, action="bing_disconnect", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        if _body(request, {"remote_revocation_completed"})["remote_revocation_completed"] is not True:
            raise ValidationError("Record actual remote removal first.")
        if not BingWebmasterIntent.objects.filter(pk=intent_id, organization_id=organization_id, project=project).exists():
            raise PermissionDenied
        report_unknown_exchange_revoked(intent_id=intent_id, actor=request.user)
        return _response({"project_id": project.pk, "state": "user_reported_revoked_not_provider_verified"})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reauthenticate and use current project management access."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "Wait for the exchange to settle; record only remote removal you actually completed."},
            HTTPStatus.CONFLICT)


@require_http_methods(["GET", "POST"])
def bing_syncs(request, organization_id, project_id, job_id=None):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        if request.method == "POST":
            require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
            if not ratelimit.consume(request, action="bing_sync", user=request.user):
                return _response({"error": "Too many Bing requests."}, HTTPStatus.TOO_MANY_REQUESTS)
            if job_id:
                if _body(request, set()) != {}:
                    raise ValidationError("Use an empty cancellation request.")
                job = JobRun.objects.get(pk=job_id, project=project, organization_id=organization_id, handler=HANDLER)
                job, _changed, _pending = cancel_job(job=job, actor=request.user)
            else:
                data = _body(request, {"grant_id", "revision", "date_start", "date_end", "request_key"})
                job = queue_sync(project=project, actor=request.user, grant_id=data["grant_id"], expected_revision=data["revision"],
                    date_start=data["date_start"], date_end=data["date_end"], idempotency_key=data["request_key"])
            return _response({"project_id": project.pk, "job": job_payload(job)}, HTTPStatus.OK if job_id else HTTPStatus.ACCEPTED)
        with transaction.atomic():
            Organization.objects.select_for_update().get(pk=organization_id)
            Project.objects.select_for_update().get(pk=project_id, organization_id=organization_id)
            require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
            if job_id:
                job = JobRun.objects.get(pk=job_id, project=project, organization_id=organization_id, handler=HANDLER)
                return _response({"project_id": project.pk, "job": job_payload(job, detailed=True)})
            before = request.GET.get("before")
            if set(request.GET) - {"before"} or before is not None and not re.fullmatch(r"[1-9][0-9]{0,18}", before):
                raise ValidationError("Choose a valid history cursor.")
            records = JobRun.objects.filter(project=project, organization_id=organization_id, handler=HANDLER)
            if before:
                records = records.filter(pk__lt=int(before))
            rows = list(records.order_by("-pk")[:21])
            return _response({"project_id": project.pk, "method": METHOD, "jobs": [job_payload(row) for row in rows[:20]],
                "next_before": rows[19].pk if len(rows) > 20 else None, "max_window_days": 31,
                "local_history_days": HISTORY_DAYS, "estimate_units": 1, "provider_history_guaranteed": False})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current project/source access unavailable."}, HTTPStatus.FORBIDDEN)
    except UsageLimitError as error:
        return _response({"error": "Sync allowance unavailable.", "code": error.category}, HTTPStatus.TOO_MANY_REQUESTS)
    except (BingError, ValidationError, IntegrityError, TypeError, ValueError):
        return _response({"error": "Refresh Bing access and check dates, unfinished work, request key and retry interval."},
            HTTPStatus.CONFLICT)
