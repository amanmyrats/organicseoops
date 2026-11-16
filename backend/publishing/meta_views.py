"""Private Meta consent, Page selection, native schedule and first-party insight endpoints; tokens never return."""
from http import HTTPStatus
import re

from allauth.core import ratelimit
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.debug import sensitive_variables
from django.views.decorators.http import require_GET, require_POST

from integrations.oauth_views import _project, _redirect, _response
from jobs.models import ContentRevision
from tenancy.services import Action, _recent_authentication, require_project_action
from .meta import REMOTE_REMOVAL, begin_consent, complete_consent, connection_payload, disconnect, select_page
from .meta_models import MetaApplication, MetaConnection, SocialInsightSnapshot, SocialSchedule
from .meta_schedule import (EARLIEST, INSTAGRAM_METRICS, LATEST, MAX_INSIGHT_DAYS, PAGE_METRICS, POST_METRICS,
                            cancel_schedule, collect_insights, insight_payload, queue_schedule, reconcile, refresh_status,
                            schedule_payload, social_revision)
from .meta_transport import MetaError
from .views import _allowed, _body


def _approved_social(project):
    rows = []
    for revision in ContentRevision.objects.filter(project=project, state="approved", kind="social").order_by("-pk")[:60]:
        try:
            social_revision(project, revision.pk)
        except (ValidationError, PermissionDenied):
            continue
        rows.append({"id": revision.pk, "item_id": revision.item_id, "revision": revision.revision, "title": revision.title,
            "excerpt": revision.body.strip()[:280], "approved_at": revision.approved_at.isoformat()})
        if len(rows) == 20:
            break
    return rows


@require_GET
def meta_overview(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        before = request.GET.get("before")
        if set(request.GET) - {"before"} or before is not None and not re.fullmatch(r"[1-9][0-9]{0,18}", before):
            raise ValidationError("Choose a valid history cursor.")
        schedules = SocialSchedule.objects.filter(project=project, organization_id=organization_id).select_related(
            "connection", "content_revision")
        if before:
            schedules = schedules.filter(pk__lt=int(before))
        rows = list(schedules.order_by("-pk")[:21])
        live = MetaConnection.objects.filter(project=project, state__in=["selecting", "active"]).first()
        return _response({"project_id": project.pk, "enabled": settings.META_SOCIAL_ENABLED,
            "oauth_configured": MetaApplication.objects.exists(),
            "can_manage": _allowed(project, request.user, Action.MANAGE_PROJECT),
            "can_approve": _allowed(project, request.user, Action.APPROVE),
            "can_collect": _allowed(project, request.user, Action.LAUNCH_JOB),
            "remote_access_removal": REMOTE_REMOVAL, "connection": connection_payload(live) if live else None,
            "previous_connections": [connection_payload(row) for row in MetaConnection.objects.filter(
                project=project, state="disconnected").order_by("-pk")[:5]],
            "approved_posts": _approved_social(project),
            "schedules": [schedule_payload(row) for row in rows[:20]], "next_before": rows[19].pk if len(rows) > 20 else None,
            "insights": [insight_payload(row) for row in SocialInsightSnapshot.objects.filter(project=project).order_by("-pk")[:10]],
            "limits": {"earliest_minutes": int(EARLIEST.total_seconds() // 60), "latest_days": LATEST.days,
                       "max_insight_days": MAX_INSIGHT_DAYS, "page_metrics": PAGE_METRICS, "post_metrics": POST_METRICS,
                       "instagram_metrics": INSTAGRAM_METRICS, "instagram_publishing": "unavailable_text_only_content"}})
    except PermissionDenied:
        return _response({"error": "Current project access unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "Choose a valid history cursor."}, HTTPStatus.BAD_REQUEST)


@require_POST
def meta_oauth_start(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="meta_connect", user=request.user):
            return _response({"error": "Too many consent attempts."}, HTTPStatus.TOO_MANY_REQUESTS)
        _body(request, set())
        if not request.session.session_key:
            raise PermissionDenied
        return _response({"authorization_url": begin_consent(project=project, actor=request.user,
            session_key=request.session.session_key)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current manager access and a verified account are required."}, HTTPStatus.FORBIDDEN)
    except (ValidationError, MetaError, IntegrityError):
        return _response({"error": "Configure the Meta app and encryption, or disconnect the existing connection first."},
            HTTPStatus.CONFLICT)


@require_GET
@sensitive_variables("code", "state")
def meta_oauth_callback(request):
    if not request.user.is_authenticated or not request.user.is_active:
        return _redirect("/account/login")
    try:
        if (set(request.GET) - {"code", "state", "error", "error_reason", "error_description"}
            or any(len(request.GET.getlist(key)) != 1 for key in request.GET)
            or not ratelimit.consume(request, action="meta_connect", user=request.user)):
            raise ValidationError("Invalid consent response.")
        connection = complete_consent(actor=request.user, session_key=request.session.session_key, state=request.GET.get("state"),
            callback_url=request.build_absolute_uri(request.path), code=request.GET.get("code"), denied="error" in request.GET)
        return _redirect(f"/app/social/{connection.organization_id}/{connection.project_id}")
    except (PermissionDenied, ObjectDoesNotExist, ValidationError, MetaError, IntegrityError):
        return _redirect("/app")


def _connection_action(request, organization_id, project_id, connection_id, fields):
    project = _project(request, organization_id, project_id)
    if project is None or not MetaConnection.objects.filter(pk=connection_id, project=project, organization_id=organization_id).exists():
        raise PermissionDenied
    if not ratelimit.consume(request, action="meta_connect", user=request.user):
        raise ValidationError("Too many requests.")
    return project, _body(request, fields)


@require_POST
def meta_select_page(request, organization_id, project_id, connection_id):
    try:
        _recent_authentication(request, request.user)
        project, body = _connection_action(request, organization_id, project_id, connection_id, {"revision", "page_id"})
        row = select_page(connection_id=connection_id, actor=request.user, expected_revision=body["revision"], page_id=body["page_id"])
        return _response({"project_id": project.pk, "connection": connection_payload(row)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Reauthenticate with current manager access."}, HTTPStatus.FORBIDDEN)
    except MetaError as error:
        return _response({"error": "Meta did not confirm content or insight access to that Page.", "code": error.category}, HTTPStatus.CONFLICT)
    except ValidationError:
        return _response({"error": "The connection changed or the Page was not offered; refresh and retry."}, HTTPStatus.CONFLICT)


@require_POST
def meta_disconnect(request, organization_id, project_id, connection_id):
    try:
        project, body = _connection_action(request, organization_id, project_id, connection_id, {"revision"})
        require_project_action(project=project, user=request.user, action=Action.MANAGE_PROJECT)
        row = disconnect(connection_id=connection_id, actor=request.user, expected_revision=body["revision"])
        return _response({"project_id": project.pk, "connection": connection_payload(row), "remote_access_removal": REMOTE_REMOVAL})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Current Meta management access unavailable."}, HTTPStatus.FORBIDDEN)
    except ValidationError:
        return _response({"error": "The connection changed or a schedule request is in flight; refresh and retry."}, HTTPStatus.CONFLICT)


@require_POST
def meta_schedules(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="meta_publish", user=request.user):
            return _response({"error": "Too many schedule requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"connection_id", "connection_revision", "content_revision_id", "scheduled_for", "timezone_name", "request_key"})
        row = queue_schedule(project=project, actor=request.user, connection_id=body["connection_id"],
            connection_revision=body["connection_revision"], revision_id=body["content_revision_id"],
            scheduled_for=body["scheduled_for"], timezone_name=body["timezone_name"], request_key=body["request_key"])
        row = SocialSchedule.objects.select_related("connection", "content_revision").get(pk=row.pk)
        return _response({"project_id": project.pk, "schedule": schedule_payload(row)}, HTTPStatus.ACCEPTED)
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Scheduling requires current approval access to this project."}, HTTPStatus.FORBIDDEN)
    except (ValidationError, MetaError, IntegrityError):
        return _response({"error": "Check the approved post, connection, time window and any open schedule for this post."},
            HTTPStatus.CONFLICT)


@require_POST
def meta_schedule_action(request, organization_id, project_id, schedule_id, action):
    project = _project(request, organization_id, project_id)
    if project is None or action not in {"cancel", "refresh", "reconcile"}:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="meta_publish", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        _body(request, set())
        if not SocialSchedule.objects.filter(pk=schedule_id, project=project, organization_id=organization_id).exists():
            raise PermissionDenied
        handler = {"cancel": cancel_schedule, "refresh": refresh_status, "reconcile": reconcile}[action]
        handler(schedule_id=schedule_id, actor=request.user)
        row = SocialSchedule.objects.select_related("connection", "content_revision").get(pk=schedule_id)
        return _response({"project_id": project.pk, "schedule": schedule_payload(row)})
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "This action requires current approval access."}, HTTPStatus.FORBIDDEN)
    except MetaError as error:
        return _response({"error": "Meta did not confirm this action; the schedule is unchanged.", "code": error.category},
            HTTPStatus.CONFLICT)
    except ValidationError:
        return _response({"error": "The schedule is not in a state for this action, or the Page must be reconnected."},
            HTTPStatus.CONFLICT)


@require_POST
def meta_insights(request, organization_id, project_id):
    project = _project(request, organization_id, project_id)
    if project is None:
        return _response({"error": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        if not ratelimit.consume(request, action="meta_insights", user=request.user):
            return _response({"error": "Too many insight requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"connection_id", "source", "date_start", "date_end", "schedule_id"})
        row = collect_insights(project=project, actor=request.user, connection_id=body["connection_id"], source=body["source"],
            date_start=body["date_start"], date_end=body["date_end"], schedule_id=body["schedule_id"])
        return _response({"project_id": project.pk, "insight": insight_payload(row)}, HTTPStatus.CREATED)
    except (PermissionDenied, ObjectDoesNotExist):
        return _response({"error": "Collecting insights requires current project access and Page insight permission."},
            HTTPStatus.FORBIDDEN)
    except MetaError as error:
        return _response({"error": "Meta did not return insights.", "code": error.category}, HTTPStatus.CONFLICT)
    except (ValidationError, TypeError):
        return _response({"error": "Choose a supported source and at most 30 completed days."}, HTTPStatus.CONFLICT)
