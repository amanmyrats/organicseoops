"""CI-10 C10.2c: a digest-only, expiring, revocable bearer link to one series of frozen report documents.

The series is fixed at creation from the shared document: same project, same creator (the share creator, whose
`CREATE_EXTERNAL_SHARE` role is re-checked on every read), same template, title and ordered widget kinds. Later
documents the creator makes with that key join the link; documents by anyone else never do. The link serves the
stored documents unchanged (`report_live_shares.py`) and never recomputes live data.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q


class ProjectReportLiveShare(models.Model):
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="report_live_shares")
    document = models.ForeignKey("jobs.ProjectReportDocument", on_delete=models.PROTECT, related_name="live_shares")
    creator = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
                                related_name="project_report_live_shares")
    series_template = models.CharField(max_length=40)
    series_title = models.CharField(max_length=120)
    series_kinds = models.JSONField(default=list)
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    token_digest = models.CharField(max_length=64, unique=True, validators=[RegexValidator(r"^[0-9a-f]{64}$")],
                                    editable=False)
    intended_recipient = models.EmailField()
    expires_at = models.DateTimeField()
    disclosure_confirmed_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="jobs_unique_project_live_share_request"),
            models.CheckConstraint(condition=Q(expires_at__gt=models.F("created_at")),
                                   name="jobs_live_share_expires_after_issue"),
        ]

    def clean(self):
        document = self.document if self.document_id else None
        if (document is None or not self.project_id or document.project_id != self.project_id
            or document.created_by_id != self.creator_id or self.series_template != document.template
            or self.series_title != document.title
            or self.series_kinds != [widget["kind"] for widget in document.widgets]):
            raise ValidationError("A live link is limited to the series of one owned project report document.")
        if self.expires_at and self.disclosure_confirmed_at and self.expires_at <= self.disclosure_confirmed_at:
            raise ValidationError("A share must expire after link disclosure.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = ProjectReportLiveShare.objects.get(pk=self.pk)
            if any(getattr(self, field) != getattr(previous, field) for field in (
                "project_id", "document_id", "creator_id", "series_template", "series_title", "series_kinds",
                "request_key", "token_digest", "intended_recipient", "expires_at", "disclosure_confirmed_at",
                "created_at",
            )) or previous.revoked_at is not None or self.revoked_at is None:
                raise ValidationError("Only one irreversible share revocation is allowed.")
        self.full_clean()
        return super().save(*args, **kwargs)
