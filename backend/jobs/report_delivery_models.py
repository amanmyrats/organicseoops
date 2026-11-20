"""CI-10 C10.3a: the log of approved report emails to external recipients (`report-email-delivery-v1`).

A row is one person's approval of one exact message (subject and body rendered from one stored report document) for
one address. The stored text is what is sent, at most once. An uncertain outcome is never retried by the platform; a
person can re-send it as a new attempt (`report_delivery.py`).
"""
from hashlib import sha256
import json

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q

_SHA256 = RegexValidator(r"^[0-9a-f]{64}$")


def message_digest(recipient, language, subject, body):
    """The approval binds the address, language and exact text."""
    data = json.dumps({"recipient": recipient, "language": language, "subject": subject, "body": body},
                      sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(data.encode()).hexdigest()


class ProjectReportEmailDelivery(models.Model):
    class State(models.TextChoices):
        QUEUED = "queued", "Approved; nothing sent yet"
        SENDING = "sending", "Handed to the mail server; awaiting result"
        SENT = "sent", "The mail server accepted the message"
        FAILED = "failed", "Not sent"
        UNKNOWN = "unknown", "Outcome unknown; never re-sent automatically"

    TRANSITIONS = {"queued": {"sending", "failed"}, "sending": {"sent", "failed", "unknown"},
                   "sent": set(), "failed": set(), "unknown": set()}
    RESENDABLE = ("failed", "unknown")

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="report_email_deliveries")
    document = models.ForeignKey("jobs.ProjectReportDocument", on_delete=models.PROTECT,
                                 related_name="email_deliveries")
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
                              related_name="report_email_deliveries")
    recipient = models.EmailField()
    language = models.CharField(max_length=2, choices=[("en", "English"), ("tr", "Türkçe")])
    subject = models.CharField(max_length=200)
    body = models.TextField(max_length=32768)
    message_sha256 = models.CharField(max_length=64, validators=[_SHA256])
    delivery_key = models.CharField(max_length=64, unique=True, validators=[_SHA256])
    attempt = models.PositiveSmallIntegerField(default=1)
    # The re-sent delivery's id in this project; a plain id so organization deletion has no self-protected rows.
    retry_of = models.PositiveBigIntegerField(null=True, blank=True, unique=True)
    acknowledged_at = models.DateTimeField()
    state = models.CharField(max_length=16, choices=State.choices, default=State.QUEUED)
    error_category = models.CharField(max_length=48, blank=True)
    sent_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state__in=["queued", "sending", "sent", "failed", "unknown"]),
                                   name="jobs_report_email_state_valid"),
            models.CheckConstraint(condition=~Q(state__in=["sending", "sent", "unknown"]) | Q(sent_at__isnull=False),
                                   name="jobs_report_email_sent_recorded"),
            models.CheckConstraint(condition=Q(attempt=1, retry_of__isnull=True) | Q(attempt__gt=1, retry_of__isnull=False),
                                   name="jobs_report_email_attempt_chain"),
        ]
        ordering = ["-pk"]

    def clean(self):
        if (self.document.project_id != self.project_id or self.recipient != self.recipient.strip().lower()
                or self.message_sha256 != message_digest(self.recipient, self.language, self.subject, self.body)):
            raise ValidationError("A report email, its document and its approved text belong together.")
        if self.retry_of is not None and self._state.adding and not type(self).objects.filter(
                pk=self.retry_of, project_id=self.project_id, document_id=self.document_id,
                recipient=self.recipient, message_sha256=self.message_sha256, state__in=self.RESENDABLE,
                attempt=self.attempt - 1).exists():
            raise ValidationError("A re-send repeats a failed or unknown message to the same address.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                    or any(getattr(self, field) != getattr(previous, field) for field in (
                        "project_id", "document_id", "actor_id", "recipient", "language", "subject", "body",
                        "message_sha256", "delivery_key", "attempt", "retry_of", "acknowledged_at", "created_at"))):
                raise ValidationError("Delivery identity is immutable and its outcome only moves forward.")
        elif self.state != self.State.QUEUED:
            raise ValidationError("Deliveries start queued.")
        self.full_clean()
        return super().save(*args, **kwargs)
