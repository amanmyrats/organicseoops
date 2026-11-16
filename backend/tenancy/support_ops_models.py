"""P03-03aj: published support operation settings, staff assignment/notes and a notification outbox.

Queue rows expose metadata only; request content still requires the audited exact-scope inspection.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q
from django.utils import timezone

DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
CATEGORY_TARGET_HOURS = {"job": 24, "account_billing": 24, "data_sources": 48, "accessibility": 24, "other": 72}
DRAFT_LABEL = "Draft support hours and targets pending confirmation"


def draft_hours():
    return {day: [["09:00", "17:00"]] if day not in {"sat", "sun"} else [] for day in DAYS}


def draft_targets():
    return dict(CATEGORY_TARGET_HOURS)


class SupportOperationSettings(models.Model):
    class State(models.TextChoices):
        DRAFT = "draft", "Draft (pending confirmation)"
        PUBLISHED = "published", "Published"

    version = models.PositiveIntegerField(unique=True)
    state = models.CharField(max_length=10, choices=State.choices, default=State.DRAFT)
    timezone_name = models.CharField(max_length=64, default="Europe/Istanbul")
    weekly_hours = models.JSONField(default=draft_hours)
    channels = models.JSONField(default=list, help_text='Subset of ["in_app", "email"]')
    languages = models.JSONField(default=list, help_text='Subset of ["en", "tr"]')
    response_target_hours = models.JSONField(default=draft_targets)
    staff_notification_email = models.EmailField(blank=True)
    effective_at = models.DateTimeField(null=True, blank=True)
    confirmation_reference = models.CharField(max_length=64, blank=True,
        validators=[RegexValidator(r"^([A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$")])
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="support_settings_drafts")
    created_at = models.DateTimeField(auto_now_add=True)
    published_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                     related_name="support_settings_publications")
    published_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-version"]
        constraints = [models.CheckConstraint(condition=Q(state="draft", published_at__isnull=True)
            | Q(state="published", published_at__isnull=False, effective_at__isnull=False) & ~Q(confirmation_reference=""),
            name="tenancy_support_settings_publication_complete")]

    def clean(self):
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
        try:
            ZoneInfo(self.timezone_name)
        except (ZoneInfoNotFoundError, ValueError):
            raise ValidationError("Choose an IANA timezone.") from None
        hours = self.weekly_hours
        span = r"^([01][0-9]|2[0-3]):[0-5][0-9]$"
        import re
        if (type(hours) is not dict or set(hours) != set(DAYS)
            or any(type(spans) is not list or len(spans) > 3 or any(type(pair) is not list or len(pair) != 2
                   or not all(type(value) is str and re.fullmatch(span, value) for value in pair) or pair[0] >= pair[1]
                   for pair in spans) for spans in hours.values())):
            raise ValidationError("Weekly hours map each day to up to three [start, end] HH:MM spans.")
        if not any(hours.values()):
            raise ValidationError("Configure at least one support span.")
        targets = self.response_target_hours
        if (type(targets) is not dict or set(targets) != set(CATEGORY_TARGET_HOURS)
            or any(type(value) is not int or not 1 <= value <= 720 for value in targets.values())):
            raise ValidationError("Set a 1–720 business-hour target for every category.")
        if (type(self.channels) is not list or not set(self.channels) <= {"in_app", "email"}
            or type(self.languages) is not list or not set(self.languages) <= {"en", "tr"}):
            raise ValidationError("Choose channels from in_app/email and languages from en/tr.")

    def save(self, *args, **kwargs):
        if not self._state.adding and type(self).objects.filter(pk=self.pk, state="published").exists():
            raise ValidationError("Published support settings are immutable; create a new draft version.")
        self.full_clean()
        return super().save(*args, **kwargs)


class SupportAssignment(models.Model):
    request = models.OneToOneField("tenancy.SupportRequest", on_delete=models.PROTECT, related_name="assignment")
    assignee = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                 related_name="support_assignments")
    revision = models.PositiveIntegerField(default=1)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="support_assignment_changes")
    updated_at = models.DateTimeField(auto_now=True)


class SupportInternalNote(models.Model):
    """Staff-only note; never shown to the customer or included in customer exports."""
    request = models.ForeignKey("tenancy.SupportRequest", on_delete=models.PROTECT, related_name="internal_notes")
    author = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="support_notes")
    note = models.CharField(max_length=2000)
    created_at = models.DateTimeField(default=timezone.now, editable=False)

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("Internal notes are immutable.")
        self.full_clean()
        return super().save(*args, **kwargs)


class SupportNotification(models.Model):
    class Kind(models.TextChoices):
        STAFF_NEW = "staff_new", "Staff: new request"
        STAFF_OVERDUE = "staff_overdue", "Staff: response target passed"
        CUSTOMER_REPLY = "customer_reply", "Customer: staff replied"

    class State(models.TextChoices):
        QUEUED = "queued", "Queued"
        SENDING = "sending", "Sending"
        SENT = "sent", "Sent"
        UNKNOWN = "unknown", "Outcome unknown; not retried"
        SKIPPED = "skipped", "Skipped"

    request = models.ForeignKey("tenancy.SupportRequest", on_delete=models.PROTECT, related_name="notifications")
    update = models.ForeignKey("tenancy.SupportRequestUpdate", null=True, blank=True, on_delete=models.PROTECT,
                               related_name="notifications")
    kind = models.CharField(max_length=16, choices=Kind.choices)
    state = models.CharField(max_length=10, choices=State.choices, default=State.QUEUED)
    error_category = models.CharField(max_length=40, blank=True)
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    attempted_at = models.DateTimeField(null=True, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["request", "kind"], condition=Q(update__isnull=True),
                                    name="tenancy_support_notification_once"),
            models.UniqueConstraint(fields=["update"], condition=Q(update__isnull=False),
                                    name="tenancy_support_reply_notification_once"),
            models.CheckConstraint(condition=Q(kind="customer_reply", update__isnull=False)
                | Q(kind__in=["staff_new", "staff_overdue"], update__isnull=True), name="tenancy_support_notification_kind"),
        ]
