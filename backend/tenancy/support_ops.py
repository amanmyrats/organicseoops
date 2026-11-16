"""P03-03aj support operations: published hours/targets, business-hour timers, metadata queue and notifications."""
from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from allauth.account.models import EmailAddress
from django.conf import settings
from django.core.exceptions import PermissionDenied, ValidationError
from django.core.mail import send_mail
from django.db import IntegrityError, transaction
from django.db.models import OuterRef, Subquery
from django.utils import timezone

from .models import AuditEvent, AuditEventType, SupportRequest, SupportRequestUpdate
from .support_ops_models import (CATEGORY_TARGET_HOURS, DAYS, DRAFT_LABEL, SupportAssignment, SupportInternalNote,
                                 SupportNotification, SupportOperationSettings, draft_hours, draft_targets)

QUEUE_LIMIT = 100


def active_settings(now=None):
    now = now or timezone.now()
    return SupportOperationSettings.objects.filter(state="published", effective_at__lte=now).order_by("-version").first()


def publish_settings(*, settings_id, actor):
    with transaction.atomic():
        row = SupportOperationSettings.objects.select_for_update().get(pk=settings_id)
        if row.state != "draft" or not row.confirmation_reference or row.effective_at is None:
            raise ValidationError("Publish a draft with an effective date and confirmation reference.")
        row.state, row.published_by, row.published_at = "published", actor, timezone.now()
        row.save()
        AuditEvent.objects.create(actor=actor, event_type=AuditEventType.LEGAL_POLICY_PUBLISHED,
            details={"kind": "support_operation_settings", "version": row.version,
                     "effective_at": row.effective_at.isoformat(), "confirmation_reference": row.confirmation_reference})
        return row


def _schedule():
    row = active_settings()
    if row:
        return row.timezone_name, row.weekly_hours, row.response_target_hours, True
    return "Europe/Istanbul", draft_hours(), draft_targets(), False


def public_payload():
    row = active_settings()
    zone, hours, targets, confirmed = _schedule()
    return {"state": "published" if confirmed else "pending_confirmation", "label": None if confirmed else DRAFT_LABEL,
            "version": row.version if row else None, "timezone": zone, "weekly_hours": hours,
            "response_target_business_hours": targets,
            "channels": row.channels if row else ["in_app"], "languages": row.languages if row else ["en"],
            "basis": "targets_are_goals_not_guaranteed_response_times"}


def add_business_hours(start, hours, *, zone, weekly):
    """Walk forward through the configured weekly spans in the support timezone (bounded to 120 days)."""
    tz = ZoneInfo(zone)
    remaining = timedelta(hours=hours)
    cursor = start.astimezone(tz)
    for _ in range(120):
        day = cursor.date()
        for begin, end in weekly[DAYS[day.weekday()]]:
            span_start = datetime.combine(day, time.fromisoformat(begin), tz)
            span_end = datetime.combine(day, time.fromisoformat(end), tz)
            if span_end <= cursor:
                continue
            available = span_end - max(span_start, cursor)
            if available >= remaining:
                return (max(span_start, cursor) + remaining).astimezone(start.tzinfo)
            remaining -= available
        cursor = datetime.combine(day + timedelta(days=1), time.min, tz)
    raise ValidationError("Support schedule cannot reach the response target.")


def due_at(request_row):
    zone, weekly, targets, _confirmed = _schedule()
    return add_business_hours(request_row.created_at, targets.get(request_row.category, CATEGORY_TARGET_HOURS["other"]),
                              zone=zone, weekly=weekly)


def _latest_status():
    latest = SupportRequestUpdate.objects.filter(request=OuterRef("pk")).order_by("-revision")
    return Subquery(latest.values("status")[:1]), Subquery(latest.values("created_at")[:1])


def staff_queue(*, request, include_resolved=False):
    """Metadata only: no question text, requester identity or responses."""
    from .support_staff import require_support_staff
    require_support_staff(request)
    status, replied = _latest_status()
    rows = SupportRequest.objects.annotate(status=status, last_reply_at=replied).select_related(
        "project", "assignment__assignee").order_by("created_at")
    if not include_resolved:
        rows = rows.exclude(status="resolved")
    now = timezone.now()
    result = []
    for row in rows[:QUEUE_LIMIT]:
        due = due_at(row)
        assignment = getattr(row, "assignment", None)
        result.append({"id": row.pk, "organization_id": row.project.organization_id, "project_id": row.project_id,
            "category": row.category, "created_at": row.created_at, "status": row.status or "received",
            "last_reply_at": row.last_reply_at, "due_at": due,
            "overdue": row.status in (None, "received") and due < now,
            "assignee": assignment.assignee.email if assignment and assignment.assignee else None,
            "assignment_revision": assignment.revision if assignment else 0,
            "notes": row.internal_notes.count()})
    return result


def assign(*, request, request_id, assignee_id, expected_revision):
    from .support_staff import require_support_staff
    actor = require_support_staff(request, change=True)
    with transaction.atomic():
        support = SupportRequest.objects.select_related("project").get(pk=request_id)
        assignee = None
        if assignee_id is not None:
            from django.contrib.auth import get_user_model
            assignee = get_user_model().objects.filter(pk=assignee_id, is_active=True, is_staff=True).first()
            if assignee is None or not assignee.has_perm("tenancy.view_supportrequest"):
                raise ValidationError("Assign only active support staff.")
        row = SupportAssignment.objects.select_for_update().filter(request=support).first()
        if (row.revision if row else 0) != expected_revision:
            raise ValidationError("Assignment changed; refresh the queue.")
        if row is None:
            row = SupportAssignment.objects.create(request=support, assignee=assignee, updated_by=actor)
        else:
            row.assignee, row.updated_by, row.revision = assignee, actor, row.revision + 1
            row.save()
        AuditEvent.objects.create(organization_id=support.project.organization_id, project=support.project, actor=actor,
            event_type=AuditEventType.SUPPORT_REQUEST_UPDATED,
            details={"request_id": support.pk, "kind": "assignment", "assignee_id": assignee.pk if assignee else None,
                     "revision": row.revision})
        return row


def add_note(*, request, request_id, note):
    from .support_staff import require_support_staff
    actor = require_support_staff(request, change=True)
    if type(note) is not str or not 1 <= len(note.strip()) <= 2000:
        raise ValidationError("Write a bounded internal note.")
    with transaction.atomic():
        support = SupportRequest.objects.select_related("project").get(pk=request_id)
        row = SupportInternalNote.objects.create(request=support, author=actor, note=note.strip())
        AuditEvent.objects.create(organization_id=support.project.organization_id, project=support.project, actor=actor,
            event_type=AuditEventType.SUPPORT_REQUEST_UPDATED,
            details={"request_id": support.pk, "kind": "internal_note", "note_id": row.pk})
        return row


def enqueue(*, request_id, kind, update_id=None):
    """Idempotent: one staff_new/staff_overdue per request and one customer_reply per staff update."""
    try:
        with transaction.atomic():
            row = SupportNotification.objects.create(request_id=request_id, kind=kind, update_id=update_id)
    except IntegrityError:
        return None
    transaction.on_commit(lambda: _dispatch(row.pk))
    return row


def _dispatch(notification_id):
    from .tasks import deliver_support_notification_task
    try:
        deliver_support_notification_task.apply_async(args=[notification_id], queue="default", retry=False)
    except Exception:  # Broker down: stays queued; the overdue scan re-dispatches queued rows.
        pass


def enqueue_overdue(*, limit=50):
    status, _replied = _latest_status()
    now = timezone.now()
    count = 0
    for row in (SupportRequest.objects.annotate(status=status).filter(status__isnull=True)
                .exclude(notifications__kind="staff_overdue").order_by("created_at")[:limit]):
        if due_at(row) < now and enqueue(request_id=row.pk, kind="staff_overdue"):
            count += 1
    for pk in SupportNotification.objects.filter(state="queued", created_at__lt=now - timedelta(minutes=5)).values_list("pk", flat=True)[:limit]:
        _dispatch(pk)
    SupportNotification.objects.filter(state="sending", attempted_at__lt=now - timedelta(minutes=5)).update(
        state="unknown", error_category="worker_outcome_unknown")
    return count


def _recipient(notification):
    if notification.kind == "customer_reply":
        user = notification.request.requester
        if not user.is_active:
            return None
        email = EmailAddress.objects.filter(user=user, primary=True, verified=True, email=user.email).values_list(
            "email", flat=True).first()
        from .email_feedback import is_email_suppressed
        return email if email and not is_email_suppressed(email) else None
    row = active_settings()
    return row.staff_notification_email if row and row.staff_notification_email else None


def _message(notification):
    support = notification.request
    if notification.kind == "customer_reply":
        link = f"{settings.FRONTEND_ORIGIN}/app/reports/{support.project.organization_id}/{support.project_id}"
        from accounts.localization import product_email_language
        if product_email_language(support.requester) == "tr":
            return ("[OrganicSEOOps] Destek talebinize yanıt verildi",
                    f"Destek ekibimiz #{support.pk} numaralı talebinize yanıt verdi. Yanıtı uygulamada okuyun: {link}\n"
                    "Yanıt bu e-postaya eklenmemiştir. Parola veya ödeme bilgilerini e-postayla göndermeyin.")
        return ("[OrganicSEOOps] Support replied to your request",
                f"Our support team replied to your request #{support.pk}. Read the reply in the app: {link}\n"
                "The reply is not included in this email. Do not send passwords or payment details by email.")
    admin = f"{getattr(settings, 'API_ORIGIN', '') or ''}/admin/tenancy/supportrequest/queue/"
    label = "New support request" if notification.kind == "staff_new" else "Support response target passed"
    return (f"[OrganicSEOOps staff] {label} #{support.pk}",
            f"{label}: #{support.pk}, category {support.category}. Open the staff queue: {admin}\n"
            "Request content is only available through the audited scoped inspection.")


def deliver(notification_id):
    with transaction.atomic():
        row = SupportNotification.objects.select_for_update().select_related(
            "request__project", "request__requester").filter(pk=notification_id).first()
        if row is None or row.state != "queued":
            return row.state if row else "missing"
        email = _recipient(row) if settings.EMAIL_DELIVERY_ENABLED else None
        row.attempted_at = timezone.now()
        row.state = "sending" if email else "skipped"
        row.error_category = "" if email else ("delivery_disabled" if not settings.EMAIL_DELIVERY_ENABLED else "no_eligible_recipient")
        row.save(update_fields=["attempted_at", "state", "error_category"])
    if not email:
        return "skipped"
    subject, body = _message(row)
    try:
        sent = send_mail(subject, body, None, [email], fail_silently=False)
        state, error = ("sent", "") if sent == 1 else ("unknown", "delivery_uncertain")
    except Exception:
        state, error = "unknown", "delivery_uncertain"
    SupportNotification.objects.filter(pk=notification_id, state="sending").update(
        state=state, error_category=error, sent_at=timezone.now() if state == "sent" else None)
    return state


def require_request_exists(request_id):
    if not SupportRequest.objects.filter(pk=request_id).exists():
        raise PermissionDenied
