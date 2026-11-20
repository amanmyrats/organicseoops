"""CI-10 C10.3d2: project HTTP API over report schedules and their pending deliveries (`report_schedule.py`).

Any project member reads the schedules, their recent occurrences (with each widget's chosen source) and the pending
deliveries; recipient addresses only for owners/admins (everyone else sees counts), people only as "you" or
"another_member", and never a schedule's private `request_key` (the scheduled document key depends on it). Owners/admins
create, pause and resume schedules, and dismiss a pending delivery or approve the previewed message of one
(`report-deliveries/preview/` with its document, address and language) through `approve_pending`, so the row is linked.
Nothing here sends anything without that approval.

D435 choices: approve consumes `report_share_create`, the budget of a direct report email, so the pending route never
bypasses the send limit; create, pause/resume and dismiss share `report_schedule_write`. Schedules list enabled ones
first (they cannot be deleted, so disabled ones would otherwise crowd out the 5 live ones) and pending rows list the
undecided ones first (paused schedules keep theirs).
"""
from http import HTTPStatus

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db.models import Case, IntegerField, Value, When
from django.views.decorators.http import require_http_methods, require_POST

from .findings_api import _error, _response
from .report_api import _access
from .report_delivery import _enabled
from .report_delivery_api import DISCLOSURE, _can_send, _invalid, _retried, _sender_access
from .report_delivery_api import _summary as _delivery_summary
from .report_schedule import (CADENCES, MAX_CANDIDATES, MAX_ENABLED, REQUEST_KEY, SCHEDULE_METHOD, approve_pending,
                              create_schedule, dismiss_pending, set_schedule_enabled)
from .report_schedule_models import (MAX_RECIPIENTS, ProjectReportPendingDelivery, ProjectReportSchedule,
                                     ProjectReportScheduleRun)
from .send_to_api import _body

LIST_LIMIT = 50
NOT_FOUND = "Report schedule unavailable."
CREATE_FIELDS = {"request_key", "template", "widget_kinds", "title", "language", "recipients", "cadence",
                 "acknowledge_external_delivery"}
RULES = (
    "A schedule makes one report document per occurrence from each widget's newest stored source (of the newest "
    f"{MAX_CANDIDATES} candidates, the one with the latest date); a widget without a source skips the occurrence.",
    "Missed occurrences are not made up; a paused schedule resumes from now.",
    "Nothing is emailed until an owner or admin previews and approves each recipient's message; a newer occurrence "
    "drops what was still waiting from the one before.",
    "Schedules run only while report email is enabled on the platform, and stop when their creator can no longer "
    "send reports or billing is unavailable.",
)


def _who(user_id, user):
    return None if user_id is None else "you" if user_id == user.pk else "another_member"


def _when(value):
    return value.isoformat() if value else None


def _schedule(row, *, user, manager):
    return {"id": row.pk, "template": row.template, "widget_kinds": list(row.widget_kinds), "title": row.title,
            "language": row.language, "cadence": row.cadence, "recipient_count": len(row.recipients),
            "recipients": list(row.recipients) if manager else None, "enabled": row.enabled,
            "next_run_at": _when(row.next_run_at), "last_run_at": _when(row.last_run_at),
            "skipped_occurrences": row.skipped_occurrences, "last_error_category": row.last_error_category,
            "created_by": _who(row.created_by_id, user), "created_at": row.created_at.isoformat()}


def _sources(document):
    """The source each widget kind resolved to, so a person sees which property, prompt set or scope was used."""
    widgets = document.widgets if document is not None and type(document.widgets) is list else []
    return [{"kind": widget.get("kind"), "as_of": widget.get("as_of"), "source": widget.get("source")}
            for widget in widgets if type(widget) is dict]


def _run(row):
    return {"id": row.pk, "schedule_id": row.schedule_id, "scheduled_for": row.scheduled_for.isoformat(),
            "state": row.state, "error_category": row.error_category, "document_id": row.document_id,
            "sources": _sources(row.document), "created_at": row.created_at.isoformat()}


def _pending(row, *, user, manager):
    return {"id": row.pk, "schedule_id": row.run.schedule_id, "run_id": row.run_id, "document_id": row.document_id,
            "language": row.language, "recipient": row.recipient if manager else None, "state": row.state,
            "error_category": row.error_category, "delivery_id": row.delivery_id,
            "decided_by": _who(row.decided_by_id, user), "decided_at": _when(row.decided_at),
            "created_at": row.created_at.isoformat(), "can_approve": manager and row.state == "pending"}


def _first(field, value):
    return Case(When(**{field: value}, then=Value(0)), default=Value(1), output_field=IntegerField())


@require_http_methods(["GET", "POST"])
def project_report_schedules(request, organization_id, project_id):
    if request.method == "GET":
        project, error = _access(request, organization_id, project_id)
        if error:
            return error
        manager = _can_send(project, request.user)
        schedules = list(ProjectReportSchedule.objects.filter(project=project)
                         .order_by(_first("enabled", True), "-pk")[:LIST_LIMIT + 1])
        runs = list(ProjectReportScheduleRun.objects.filter(project=project).select_related("document")
                    .order_by("-pk")[:LIST_LIMIT + 1])
        pending = list(ProjectReportPendingDelivery.objects.filter(project=project).select_related("run")
                       .order_by(_first("state", "pending"), "-pk")[:LIST_LIMIT + 1])
        return _response({
            "method": SCHEDULE_METHOD, "enabled": _enabled(), "can_manage": manager, "rules": list(RULES),
            "limits": {"max_enabled": MAX_ENABLED, "max_recipients": MAX_RECIPIENTS, "cadences": list(CADENCES)},
            "schedules": [_schedule(row, user=request.user, manager=manager) for row in schedules[:LIST_LIMIT]],
            "has_more": len(schedules) > LIST_LIMIT,
            "runs": [_run(row) for row in runs[:LIST_LIMIT]], "runs_has_more": len(runs) > LIST_LIMIT,
            "pending": [_pending(row, user=request.user, manager=manager) for row in pending[:LIST_LIMIT]],
            "pending_has_more": len(pending) > LIST_LIMIT, "disclosure": DISCLOSURE})
    project, error = _sender_access(request, organization_id, project_id, action="report_schedule_write")
    if error:
        return error
    try:
        body = _body(request, CREATE_FIELDS)
        key = body["request_key"]
        replay = (type(key) is str and REQUEST_KEY.fullmatch(key) is not None  # never a NUL into PostgreSQL
                  and ProjectReportSchedule.objects.filter(project=project, request_key=key).exists())
        schedule = create_schedule(project=project, actor=request.user, request_key=key, template=body["template"],
            widget_kinds=body["widget_kinds"], title=body["title"], language=body["language"],
            recipients=body["recipients"], cadence=body["cadence"],
            acknowledge_external_delivery=body["acknowledge_external_delivery"])
    except (PermissionDenied, ObjectDoesNotExist):  # the role was checked above, so this is billing loss
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # bad fields, suppressed address, 5 active, key of another schedule
        return _invalid(invalid)
    except (TypeError, ValueError):
        return _invalid(ValidationError("Choose a known template and widgets, a title, English or Turkish, 1 to 10 "
                                        "recipients and a weekly or monthly cadence."))
    return _response({"schedule": _schedule(schedule, user=request.user, manager=True), "disclosure": DISCLOSURE},
                     HTTPStatus.OK if replay else HTTPStatus.CREATED)


@require_POST
def project_report_schedule_enabled(request, organization_id, project_id, schedule_id):
    project, error = _sender_access(request, organization_id, project_id, action="report_schedule_write")
    if error:
        return error
    try:
        body = _body(request, {"enabled"})
        schedule = set_schedule_enabled(project=project, actor=request.user, schedule_id=schedule_id,
                                        enabled=body["enabled"])
    except (PermissionDenied, ObjectDoesNotExist):  # another project's schedule or billing loss: never which
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # creator lost authority, 5 active, wrong type
        return _invalid(invalid)
    return _response({"schedule": _schedule(schedule, user=request.user, manager=True)})


@require_POST
def project_report_pending_approve(request, organization_id, project_id, pending_id):
    project, error = _sender_access(request, organization_id, project_id, action="report_share_create")
    if error:
        return error
    try:
        body = _body(request, {"message_sha256", "acknowledge_external_delivery"})
        delivery = approve_pending(project=project, actor=request.user, pending_id=pending_id,
            message_sha256=body["message_sha256"], acknowledge_external_delivery=body["acknowledge_external_delivery"],
            request_id=getattr(request, "request_id", ""))
    except (PermissionDenied, ObjectDoesNotExist):  # another project's row, a lost document or billing loss
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # stale preview, already decided, email off, suppressed address, cap
        return _invalid(invalid)
    pending = ProjectReportPendingDelivery.objects.select_related("run").get(pk=pending_id)
    return _response({"pending": _pending(pending, user=request.user, manager=True),
                      "delivery": _delivery_summary(delivery, user=request.user, show_recipient=True,
                                                    retried=_retried(project, [delivery.pk])),
                      "disclosure": DISCLOSURE}, HTTPStatus.ACCEPTED)


@require_POST
def project_report_pending_dismiss(request, organization_id, project_id, pending_id):
    project, error = _sender_access(request, organization_id, project_id, action="report_schedule_write")
    if error:
        return error
    try:
        _body(request, set())
        pending = dismiss_pending(project=project, actor=request.user, pending_id=pending_id)
    except (PermissionDenied, ObjectDoesNotExist):
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # already approved or dropped
        return _invalid(invalid)
    pending = ProjectReportPendingDelivery.objects.select_related("run").get(pk=pending.pk)
    return _response({"pending": _pending(pending, user=request.user, manager=True)})
