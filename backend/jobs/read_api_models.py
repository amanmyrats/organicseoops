"""CI-26 C26.1a: a digest-only, expiring, revocable read token for one project's read API.

One token is bound at issue to one project and its creator, whose `CREATE_EXTERNAL_SHARE` role and the
organization's billable access are re-checked on every use (`read_tokens.py`). Only the SHA-256 digest of the token
is stored; the token is shown once. `last_used_at` is the only field that changes after issue besides the one-way
revocation, and it is written with a queryset update, never through `save()`. No in-flight state, so no job
recovery wiring.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models import Q


class ProjectReadToken(models.Model):
    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="read_tokens")
    creator = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="project_read_tokens")
    name = models.CharField(max_length=80)
    request_key = models.CharField(max_length=64, validators=[RegexValidator(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])
    token_digest = models.CharField(max_length=64, unique=True, validators=[RegexValidator(r"^[0-9a-f]{64}$")],
                                    editable=False)
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    last_used_at = models.DateTimeField(null=True, blank=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoked_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                   related_name="revoked_project_read_tokens")

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["project", "request_key"], name="jobs_unique_project_read_token_request"),
            models.CheckConstraint(condition=Q(expires_at__gt=models.F("created_at")),
                                   name="jobs_read_token_expires_after_issue"),
            models.CheckConstraint(condition=Q(revoked_by__isnull=True) | Q(revoked_at__isnull=False),
                                   name="jobs_read_token_revoker_needs_revocation"),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = ProjectReadToken.objects.get(pk=self.pk)
            if any(getattr(self, field) != getattr(previous, field) for field in (
                "project_id", "creator_id", "name", "request_key", "token_digest", "created_at", "expires_at",
            )) or previous.revoked_at is not None or self.revoked_at is None:
                raise ValidationError("Only one irreversible read token revocation is allowed.")
        self.full_clean()
        return super().save(*args, **kwargs)
