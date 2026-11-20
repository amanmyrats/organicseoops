"""CI-10 C10.3d: scheduled report documents waiting for a person's approval (`report-schedule-v1`).

A schedule only makes documents and pending items. Nothing here is an approval: a pending delivery has no message text
and no digest; a current owner or admin previews and approves it through `report_delivery.queue_delivery`, and only
then does a `ProjectReportEmailDelivery` exist (`report_schedule.py`).
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q

LANGUAGES = [("en", "English"), ("tr", "Türkçe")]
MAX_RECIPIENTS = 10


class ProjectReportSchedule(models.Model):
    class Cadence(models.TextChoices):
        WEEKLY = "weekly", "Every week"
        MONTHLY = "monthly", "Every month (days 29 to 31 run on the 28th)"

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="report_schedules")
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
                                   related_name="report_schedules")
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    template = models.CharField(max_length=40)
    widget_kinds = models.JSONField(default=list)
    title = models.CharField(max_length=120)
    language = models.CharField(max_length=2, choices=LANGUAGES)
    recipients = models.JSONField(default=list)
    cadence = models.CharField(max_length=8, choices=Cadence.choices)
    enabled = models.BooleanField(default=True)
    next_run_at = models.DateTimeField(null=True, blank=True)
    last_run_at = models.DateTimeField(null=True, blank=True)
    skipped_occurrences = models.PositiveIntegerField(default=0)
    last_error_category = models.CharField(max_length=40, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-pk"]
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="jobs_unique_report_schedule_key"),
            models.CheckConstraint(condition=Q(cadence__in=["weekly", "monthly"]), name="jobs_report_schedule_cadence"),
            models.CheckConstraint(condition=Q(enabled=False) | Q(next_run_at__isnull=False),
                                   name="jobs_report_schedule_enabled_has_next_run"),
        ]

    def clean(self):
        from .report_schedule import clean_recipients, validate_layout
        validate_layout(self.template, self.widget_kinds, self.title)
        if self.recipients != clean_recipients(self.recipients) or self.language not in dict(LANGUAGES):
            raise ValidationError("A report schedule needs 1 to 10 distinct valid recipients and English or Turkish.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if any(getattr(self, field) != getattr(previous, field) for field in (
                    "project_id", "created_by_id", "request_key", "template", "widget_kinds", "title", "language",
                    "recipients", "cadence", "created_at")):
                raise ValidationError("A report schedule's content is fixed; create a new schedule to change it.")
        self.full_clean()
        return super().save(*args, **kwargs)


class ProjectReportScheduleRun(models.Model):
    """One occurrence of a schedule: the document it made, or why none was made."""
    class State(models.TextChoices):
        CREATED = "created", "Document created; deliveries wait for approval"
        SKIPPED = "skipped", "No document created"

    schedule = models.ForeignKey(ProjectReportSchedule, on_delete=models.PROTECT, related_name="runs")
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="report_schedule_runs")
    scheduled_for = models.DateTimeField()
    document = models.ForeignKey("jobs.ProjectReportDocument", on_delete=models.PROTECT, null=True, blank=True,
                                 related_name="schedule_runs")
    state = models.CharField(max_length=8, choices=State.choices)
    error_category = models.CharField(max_length=40, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-pk"]
        constraints = [
            models.UniqueConstraint(fields=["schedule", "scheduled_for"], name="jobs_unique_report_schedule_slot"),
            models.CheckConstraint(condition=Q(state="created", document__isnull=False, error_category="")
                                   | Q(state="skipped", document__isnull=True),
                                   name="jobs_report_schedule_run_outcome"),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("A schedule occurrence is immutable.")
        if (self.schedule.project_id != self.project_id
                or self.document_id is not None and self.document.project_id != self.project_id):
            raise ValidationError("A schedule occurrence, its schedule and its document belong together.")
        self.full_clean()
        return super().save(*args, **kwargs)


class ProjectReportPendingDelivery(models.Model):
    """One recipient of one scheduled document; never sent until a person approves the previewed message."""
    class State(models.TextChoices):
        PENDING = "pending", "Waiting for a person's approval"
        APPROVED = "approved", "Approved; see the linked delivery"
        DISMISSED = "dismissed", "A person chose not to send it"
        DROPPED = "dropped", "Not sendable any more"

    TRANSITIONS = {"pending": {"approved", "dismissed", "dropped"}, "approved": set(), "dismissed": set(),
                   "dropped": set()}

    run = models.ForeignKey(ProjectReportScheduleRun, on_delete=models.PROTECT, related_name="pending_deliveries")
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT,
                                related_name="report_pending_deliveries")
    document = models.ForeignKey("jobs.ProjectReportDocument", on_delete=models.PROTECT,
                                 related_name="pending_deliveries")
    recipient = models.EmailField()
    language = models.CharField(max_length=2, choices=LANGUAGES)
    state = models.CharField(max_length=10, choices=State.choices, default=State.PENDING)
    error_category = models.CharField(max_length=40, blank=True)
    delivery = models.OneToOneField("jobs.ProjectReportEmailDelivery", on_delete=models.PROTECT, null=True,
                                    blank=True, related_name="scheduled_from")
    decided_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True, blank=True,
                                   related_name="report_pending_decisions")
    decided_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-pk"]
        constraints = [
            models.UniqueConstraint(fields=["run", "recipient"], name="jobs_unique_report_pending_recipient"),
            models.CheckConstraint(condition=Q(state="approved", delivery__isnull=False)
                                   | ~Q(state="approved") & Q(delivery__isnull=True),
                                   name="jobs_report_pending_delivery_link"),
        ]

    def clean(self):
        run = self.run
        if (run.project_id != self.project_id or run.document_id != self.document_id
                or self.recipient != self.recipient.strip().lower() or self.language != run.schedule.language):
            raise ValidationError("A pending delivery, its occurrence and its document belong together.")
        delivery = self.delivery
        if delivery is not None and (delivery.project_id != self.project_id or delivery.document_id != self.document_id
                                     or delivery.recipient != self.recipient or delivery.language != self.language):
            raise ValidationError("An approval must send this scheduled document to this recipient.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                    or any(getattr(self, field) != getattr(previous, field) for field in (
                        "run_id", "project_id", "document_id", "recipient", "language", "created_at"))):
                raise ValidationError("A pending delivery's identity is fixed and its decision only moves forward.")
        elif self.state != self.State.PENDING:
            raise ValidationError("Pending deliveries start pending.")
        self.full_clean()
        return super().save(*args, **kwargs)
