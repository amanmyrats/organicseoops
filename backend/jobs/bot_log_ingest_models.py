"""CI-15 C15.1c1: a digest-only, revocable per-project ingest credential for pushed bot logs.

One credential is bound at issue to one project, one verified origin, one log source (`bot_logs.SOURCES`) and its
creator, whose manager role and origin verification are re-checked on every use (`bot_log_ingest.py`). Only the
SHA-256 digest of the token is stored; the token is shown once. There is no inventory binding (the push endpoint,
C15.1c2, picks the newest current inventory) and no in-flight state, so no job recovery wiring.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q

from .bot_logs import SOURCES


class BotLogIngestCredential(models.Model):
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="bot_log_ingest_credentials")
    creator = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
                                related_name="bot_log_ingest_credentials")
    origin = models.CharField(max_length=255)
    source = models.CharField(max_length=32, choices=[(value, value) for value in SOURCES])
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    token_digest = models.CharField(max_length=64, unique=True, validators=[RegexValidator(r"^[0-9a-f]{64}$")],
                                    editable=False)
    created_at = models.DateTimeField(auto_now_add=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoked_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                   related_name="revoked_bot_log_ingest_credentials")

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="jobs_unique_project_bot_log_ingest_request"),
            models.CheckConstraint(condition=Q(revoked_by__isnull=True) | Q(revoked_at__isnull=False),
                                   name="jobs_bot_log_ingest_revoker_needs_revocation"),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = BotLogIngestCredential.objects.get(pk=self.pk)
            if any(getattr(self, field) != getattr(previous, field) for field in (
                "project_id", "creator_id", "origin", "source", "request_key", "token_digest", "created_at",
            )) or previous.revoked_at is not None or self.revoked_at is None:
                raise ValidationError("Only one irreversible ingest credential revocation is allowed.")
        self.full_clean()
        return super().save(*args, **kwargs)
