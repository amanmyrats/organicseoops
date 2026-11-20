"""CI-10 C10.3c1: a summary of one stored report document whose every sentence cites one of its widgets
(`report-summary-v1`).

A row is one draft in one language. The sentences were checked in code against the document (`report_summary.py`):
each cites an existing widget and uses no number that widget's email section does not show. A draft joins a report
email only after an owner or admin approves its exact sentences (their sha256); after that the text never changes.
"""
from hashlib import sha256
import json

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q

_SHA256 = RegexValidator(r"^[0-9a-f]{64}$")


def sentences_digest(document_id, language, sentences):
    """The approval binds the document, the language and the exact cited sentences."""
    data = json.dumps({"document": document_id, "language": language, "sentences": sentences},
                      sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(data.encode()).hexdigest()


class ProjectReportSummary(models.Model):
    class State(models.TextChoices):
        DRAFTED = "drafted", "Drafted; waiting for a person's review"
        APPROVED = "approved", "Approved; joins report emails in its language"
        REJECTED = "rejected", "Rejected by a person; never sent"
        WITHDRAWN = "withdrawn", "Approved earlier, withdrawn; joins no new email"

    TRANSITIONS = {"drafted": {"approved", "rejected"}, "approved": {"withdrawn"}, "rejected": set(), "withdrawn": set()}
    OPEN = ("drafted", "approved")

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="report_summaries")
    document = models.ForeignKey("jobs.ProjectReportDocument", on_delete=models.PROTECT, related_name="summaries")
    language = models.CharField(max_length=2, choices=[("en", "English"), ("tr", "Türkçe")])
    sentences = models.JSONField()  # [{"widget": 1-based position in document.widgets, "text": "..."}]
    sentences_sha256 = models.CharField(max_length=64, validators=[_SHA256])
    dropped = models.JSONField(default=dict, blank=True)  # {reason: count} of sentences the code refused
    state = models.CharField(max_length=16, choices=State.choices, default=State.DRAFTED)
    reviewed_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True, blank=True,
                                    related_name="report_summary_reviews")
    reviewed_at = models.DateTimeField(null=True, blank=True)
    withdrawn_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True, blank=True,
                                     related_name="report_summary_withdrawals")
    withdrawn_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state__in=["drafted", "approved", "rejected", "withdrawn"]),
                                   name="jobs_report_summary_state_valid"),
            models.CheckConstraint(condition=Q(state="drafted", reviewed_by__isnull=True, reviewed_at__isnull=True)
                                   | (~Q(state="drafted") & Q(reviewed_by__isnull=False, reviewed_at__isnull=False)),
                                   name="jobs_report_summary_review_recorded"),
            models.CheckConstraint(condition=Q(state="withdrawn", withdrawn_by__isnull=False, withdrawn_at__isnull=False)
                                   | (~Q(state="withdrawn") & Q(withdrawn_by__isnull=True, withdrawn_at__isnull=True)),
                                   name="jobs_report_summary_withdrawal_recorded"),
            # One open draft or approved summary per document and language.
            models.UniqueConstraint(fields=["document", "language"], condition=Q(state__in=["drafted", "approved"]),
                                    name="jobs_report_summary_one_open"),
        ]
        ordering = ["-pk"]

    def clean(self):
        from .report_summary import stored_sentences_valid

        # The text is checked when it is stored and when it is approved; rejecting or withdrawing must always work,
        # even for a row whose sentences no longer pass (it would otherwise hold its language's open slot forever).
        if self.document.project_id != self.project_id or (self._state.adding or self.state == "approved") and (
                self.sentences_sha256 != sentences_digest(self.document_id, self.language, self.sentences)
                or not stored_sentences_valid(self.document, self.sentences, self.language)):
            raise ValidationError("A report summary, its document and its checked sentences belong together.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                    or any(getattr(self, field) != getattr(previous, field) for field in (
                        "project_id", "document_id", "language", "sentences", "sentences_sha256", "dropped",
                        "created_at"))
                    or previous.state != "drafted" and (self.reviewed_by_id, self.reviewed_at) != (
                        previous.reviewed_by_id, previous.reviewed_at)):
                raise ValidationError("Summary text is immutable and its review only moves forward.")
        elif self.state != self.State.DRAFTED:
            raise ValidationError("Summaries start as drafts.")
        self.full_clean()
        return super().save(*args, **kwargs)
