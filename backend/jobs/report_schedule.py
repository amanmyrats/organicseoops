"""CI-10 C10.3d: report schedules (`report-schedule-v1`) that make documents and leave every email to a person.

An owner or admin with billable access fixes a schedule's content (template, widget kinds, title, language,
recipients, cadence). An hourly Beat scan takes one current occurrence per due schedule, never a backlog; it
re-checks the creator's authority and billing and disables the schedule with the reason when either is gone. It
builds one document from each widget kind's newest stored source and records one pending delivery per recipient.
It never creates a `ProjectReportEmailDelivery` and never sends mail. A pending delivery is sent only after a current
owner/admin previews the message and approves its digest (`approve_pending` → `report_delivery.queue_delivery`).

D435 choices: "newest stored source" = among the newest 3 candidates of a kind (snapshots, Search Console
connections, prompt sets, backlink snapshots by recency; the project itself for rank overview), the widget with the
latest `as_of`, ties to the newer candidate. A kind with no usable source skips the whole occurrence (a partial
document would break the template and the live-link series). A newer occurrence drops the older pending deliveries
of its schedule, so nobody approves a stale report by mistake. Scheduled AI summary drafts, compare-to-previous
widgets and PDF are out of scope.
"""
from datetime import timedelta
from hashlib import sha256
import re

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone

from tenancy.email_feedback import is_email_suppressed
from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action

from .report_delivery import _authority, _enabled, _recipient, queue_delivery
from .report_documents import _check_kinds, _clean_title, create_report_document
from .report_schedule_models import (MAX_RECIPIENTS, ProjectReportPendingDelivery, ProjectReportSchedule,
                                     ProjectReportScheduleRun)
from .report_widgets import WIDGETS, build_widget
from .usage import UsageLimitError, require_billable_access

SCHEDULE_METHOD = "report-schedule-v1"
MAX_ENABLED = 5
MAX_CANDIDATES = 3
SCAN_LIMIT = 20
REQUEST_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}")
CADENCES = ("weekly", "monthly")


def clean_recipients(value):
    if type(value) is not list or not 1 <= len(value) <= MAX_RECIPIENTS:
        raise ValidationError("Choose 1 to 10 recipient addresses.")
    cleaned = [_recipient(item) for item in value]
    if len(set(cleaned)) != len(cleaned):
        raise ValidationError("Each recipient address can appear once.")
    return cleaned


def validate_layout(template, kinds, title):
    if type(kinds) is not list:
        raise ValidationError("Choose 1 to 12 known report widgets.")
    _check_kinds(template, kinds)
    return _clean_title(title)


def step(when, cadence):
    """The next slot: a week later, or the same day next month (days 29 to 31 become the 28th)."""
    if cadence == "weekly":
        return when + timedelta(days=7)
    return when.replace(year=when.year + (when.month == 12), month=when.month % 12 + 1, day=min(when.day, 28))


def _site_health(project):
    from .models import SiteHealthSnapshot
    return SiteHealthSnapshot.objects.filter(project=project).order_by("-created_at", "-pk")


def _search_console(project):
    from integrations.models import IntegrationConnection
    return IntegrationConnection.objects.filter(project=project, provider="google_search_console").order_by("-pk")


def _backlinks(project):
    from .backlink_index import HANDLER
    from .models import JobRun, JobStatus
    return JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                 status=JobStatus.SUCCEEDED, cancellation__isnull=True).order_by("-created_at", "-pk")


def _crawls(project):
    from .crawl_pages_compare import _eligible
    return _eligible(project).order_by("-completed_at", "-pk")


# Widget kind -> the project's candidate sources, newest first (rank overview's only source is the project).
CANDIDATES = {"site_health": _site_health, "search_console_summary": _search_console, "crawl_changes": _crawls,
              "rank_overview": lambda project: [project.pk],
              "ai_visibility": lambda project: project.visibility_prompt_sets.order_by("-pk"),
              "backlink_sample": _backlinks}


def _candidates(project, kind):
    rows = CANDIDATES[kind](project)
    return rows[:MAX_CANDIDATES] if type(rows) is list else list(rows.values_list("pk", flat=True)[:MAX_CANDIDATES])


def newest_source(project, kind):
    """The candidate whose widget has the latest `as_of` (ties to the newer one), or None when none builds."""
    if kind not in WIDGETS or kind not in CANDIDATES:
        return None
    best, best_as_of = None, None
    for source_id in _candidates(project, kind):
        try:
            widget = build_widget(project, kind, source_id)
        except (ValidationError, PermissionDenied):
            continue
        as_of = widget["as_of"] or ""
        if best is None or as_of > best_as_of:
            best, best_as_of = source_id, as_of
    return best


def create_schedule(*, project, actor, request_key, template, widget_kinds, title, language, recipients, cadence,
                    acknowledge_external_delivery):
    """Create (or replay by `request_key`) one schedule; it makes its first document at the next scan."""
    if type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key):
        raise ValidationError("Choose a valid schedule request key.")
    title = validate_layout(template, widget_kinds, title)
    recipients = clean_recipients(recipients)
    if language not in ("en", "tr") or cadence not in CADENCES or acknowledge_external_delivery is not True:
        raise ValidationError("Choose English or Turkish, a weekly or monthly cadence, and acknowledge that the "
                              "reports leave your organization once a person approves each one.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        _authority(organization, project, actor)
        existing = ProjectReportSchedule.objects.filter(project=project, request_key=request_key).first()
        if existing is not None:
            if (existing.created_by_id != actor.pk or existing.template != template
                    or existing.widget_kinds != widget_kinds or existing.title != title
                    or existing.language != language or existing.recipients != recipients
                    or existing.cadence != cadence):
                raise ValidationError("Schedule request key belongs to a different schedule.")
            return existing
        if any(is_email_suppressed(address) for address in recipients):
            raise ValidationError("One of these addresses cannot receive email.")
        if ProjectReportSchedule.objects.filter(project=project, enabled=True).count() >= MAX_ENABLED:
            raise ValidationError("This project already has 5 active report schedules.")
        return ProjectReportSchedule.objects.create(
            project=project, created_by=actor, request_key=request_key, template=template, widget_kinds=widget_kinds,
            title=title, language=language, recipients=recipients, cadence=cadence, next_run_at=timezone.now())


def set_schedule_enabled(*, project, actor, schedule_id, enabled):
    """Pause, or resume from now (missed slots are not made up)."""
    if type(enabled) is not bool or type(schedule_id) is not int:
        raise ValidationError("Choose a schedule and whether it runs.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        _authority(organization, project, actor)
        schedule = (ProjectReportSchedule.objects.select_for_update(of=("self",)).select_related("created_by")
                    .filter(pk=schedule_id, project=project).first())
        if schedule is None:
            raise PermissionDenied
        if enabled == schedule.enabled:
            return schedule
        if enabled:
            if _denial(organization, schedule):
                raise ValidationError("The person who created this schedule can no longer send reports; "
                                      "create a new schedule.")
            if ProjectReportSchedule.objects.filter(project=project, enabled=True).count() >= MAX_ENABLED:
                raise ValidationError("This project already has 5 active report schedules.")
            schedule.enabled, schedule.next_run_at, schedule.last_error_category = True, timezone.now(), ""
        else:
            schedule.enabled, schedule.next_run_at, schedule.last_error_category = False, None, "paused"
        schedule.save(update_fields=["enabled", "next_run_at", "last_error_category", "updated_at"])
        return schedule


def _denial(organization, schedule):
    try:
        require_project_action(project=schedule.project, user=schedule.created_by, action=Action.CREATE_EXTERNAL_SHARE)
    except PermissionDenied:
        return "creator_authority_lost"
    try:
        require_billable_access(organization=organization)
    except UsageLimitError:
        return "billing_unavailable"
    return ""


def document_key(schedule, occurrence):
    """Deterministic per slot, but built from the schedule's private request key, so no member (document create is
    VIEW_PROJECT) can take the key first and block an occurrence."""
    material = f"{SCHEDULE_METHOD}|{schedule.pk}|{schedule.request_key}|{occurrence.isoformat()}"
    return "rs" + sha256(material.encode()).hexdigest()[:40]


def _occurrence(schedule, occurrence):
    """One run row; with a document, one pending delivery per recipient. Never a delivery, never mail."""
    existing = ProjectReportScheduleRun.objects.filter(schedule=schedule, scheduled_for=occurrence).first()
    if existing is not None:
        return existing
    project = schedule.project
    sources = []
    for kind in schedule.widget_kinds:
        source_id = newest_source(project, kind)
        if source_id is None:
            return ProjectReportScheduleRun.objects.create(schedule=schedule, project=project, scheduled_for=occurrence,
                                                           state="skipped", error_category="source_missing")
        sources.append({"kind": kind, "source_id": source_id})
    try:
        with transaction.atomic():
            document, _created = create_report_document(
                project=project, actor=schedule.created_by, template=schedule.template, title=schedule.title,
                request_key=document_key(schedule, occurrence), sources=sources)
    except (ValidationError, PermissionDenied):
        return ProjectReportScheduleRun.objects.create(schedule=schedule, project=project, scheduled_for=occurrence,
                                                       state="skipped", error_category="document_unavailable")
    now = timezone.now()
    ProjectReportPendingDelivery.objects.filter(run__schedule=schedule, state="pending").update(
        state="dropped", error_category="superseded", decided_at=now)
    run = ProjectReportScheduleRun.objects.create(schedule=schedule, project=project, scheduled_for=occurrence,
                                                  document=document, state="created")
    for recipient in schedule.recipients:
        pending = ProjectReportPendingDelivery.objects.create(run=run, project=project, document=document,
                                                              recipient=recipient, language=schedule.language)
        if is_email_suppressed(recipient):
            pending.state, pending.error_category, pending.decided_at = "dropped", "address_suppressed", now
            pending.save(update_fields=["state", "error_category", "decided_at"])
    return run


def scan_report_schedules(*, limit=SCAN_LIMIT, now=None):
    """Bounded Beat scan; off while report email is off, so no documents pile up for a platform that cannot send."""
    if not _enabled():
        return {"state": "disabled", "created": 0, "skipped": 0, "disabled": 0}
    if type(limit) is not int or not 1 <= limit <= SCAN_LIMIT:
        raise ValidationError("Choose a bounded schedule scan limit.")
    now = now or timezone.now()
    status = {"state": "scanned", "created": 0, "skipped": 0, "disabled": 0}
    due = list(ProjectReportSchedule.objects.filter(enabled=True, next_run_at__lte=now).order_by("next_run_at", "pk")
               .values_list("pk", "project__organization_id")[:limit])
    for pk, organization_id in due:
        with transaction.atomic():
            organization = Organization.objects.select_for_update().get(pk=organization_id)
            schedule = (ProjectReportSchedule.objects.select_for_update(of=("self",))
                        .select_related("project", "created_by").get(pk=pk))
            if not schedule.enabled or schedule.next_run_at is None or schedule.next_run_at > now:
                continue
            reason = _denial(organization, schedule)
            if reason:
                schedule.enabled, schedule.next_run_at, schedule.last_error_category = False, None, reason
                schedule.save(update_fields=["enabled", "next_run_at", "last_error_category", "updated_at"])
                status["disabled"] += 1
                continue
            occurrence, missed = schedule.next_run_at, 0
            while missed < 1200 and step(occurrence, schedule.cadence) <= now:  # one current occurrence, no backlog
                occurrence, missed = step(occurrence, schedule.cadence), missed + 1
            run = _occurrence(schedule, occurrence)
            status["created" if run.state == "created" else "skipped"] += 1
            schedule.next_run_at = step(occurrence, schedule.cadence)
            schedule.last_run_at = occurrence
            schedule.skipped_occurrences = min(1_000_000, schedule.skipped_occurrences + missed)
            schedule.last_error_category = run.error_category
            schedule.save(update_fields=["next_run_at", "last_run_at", "skipped_occurrences", "last_error_category",
                                         "updated_at"])
    return status


def _pending(project, actor, pending_id):
    if type(pending_id) is not int or pending_id < 1:
        raise ValidationError("Choose a scheduled delivery of this project.")
    organization = Organization.objects.select_for_update().get(pk=project.organization_id)
    project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
    _authority(organization, project, actor)
    pending = (ProjectReportPendingDelivery.objects.select_for_update(of=("self",)).select_related("delivery")
               .filter(pk=pending_id, project=project).first())
    if pending is None:
        raise PermissionDenied
    return project, pending


def approve_pending(*, project, actor, pending_id, message_sha256, acknowledge_external_delivery, request_id=""):
    """A current owner/admin approves the previewed message of one scheduled document for its recipient."""
    with transaction.atomic():
        project, pending = _pending(project, actor, pending_id)
        if pending.state == "approved" and pending.delivery.message_sha256 == message_sha256:
            return pending.delivery  # a double click or a retried request
        if pending.state != "pending":
            raise ValidationError("This scheduled delivery was already decided.")
        delivery = queue_delivery(project=project, actor=actor, document_id=pending.document_id,
                                  recipient=pending.recipient, language=pending.language,
                                  message_sha256=message_sha256,
                                  acknowledge_external_delivery=acknowledge_external_delivery, request_id=request_id)
        pending.state, pending.delivery, pending.decided_by, pending.decided_at = "approved", delivery, actor, timezone.now()
        pending.save(update_fields=["state", "delivery", "decided_by", "decided_at"])
        return delivery


def dismiss_pending(*, project, actor, pending_id):
    with transaction.atomic():
        _project, pending = _pending(project, actor, pending_id)
        if pending.state == "dismissed":
            return pending
        if pending.state != "pending":
            raise ValidationError("This scheduled delivery was already decided.")
        pending.state, pending.decided_by, pending.decided_at = "dismissed", actor, timezone.now()
        pending.save(update_fields=["state", "decided_by", "decided_at"])
        return pending


def close_organization_report_schedules(organization):
    """Closure: schedules stop for good (a reopened organization never resumes them) and nothing waits to be sent."""
    now = timezone.now()
    ProjectReportSchedule.objects.filter(project__organization=organization, enabled=True).update(
        enabled=False, next_run_at=None, last_error_category="organization_closed", updated_at=now)
    ProjectReportPendingDelivery.objects.filter(project__organization=organization, state="pending").update(
        state="dropped", error_category="organization_closed", decided_at=now)
