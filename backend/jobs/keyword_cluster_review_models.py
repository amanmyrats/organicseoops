"""CI-13 C13.2b1: an AI-drafted name, multi-label intent and pillar/subpage roles for one keyword cluster
(`keyword-cluster-review-v1`).

A row is one draft in one language for one C13.1 cluster at one shared-URL count. `sources` is exactly what the model
was shown (market, hub and listed member keywords, never a SERP URL, title or provider string); the fields were checked
in code against it (`keyword_cluster_review.py`). The hub keyword stays the cluster's deterministic label: an approved
draft is shown beside it, labelled as AI-drafted, and only while the cluster's membership still matches
`members_sha256`. After an owner or admin approves the exact fields (`review_sha256`) nothing changes but withdrawal.
"""
from hashlib import sha256
import json

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import MaxValueValidator, MinValueValidator, RegexValidator
from django.db import models
from django.db.models import Q

_SHA256 = RegexValidator(r"^[0-9a-f]{64}$")


def review_digest(cluster_id, members_sha256, min_shared, language, name, intents, roles):
    """The approval binds the cluster's membership, the language and the exact drafted fields."""
    data = json.dumps({"cluster": cluster_id, "members": members_sha256, "min_shared": min_shared,
                       "language": language, "name": name, "intents": intents, "roles": roles},
                      sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(data.encode()).hexdigest()


class KeywordClusterReview(models.Model):
    class State(models.TextChoices):
        DRAFTED = "drafted", "Drafted by AI; waiting for a person's review"
        APPROVED = "approved", "Approved; shown beside the cluster while its members match"
        REJECTED = "rejected", "Rejected by a person; never shown"
        WITHDRAWN = "withdrawn", "Approved earlier, withdrawn; no longer shown"

    TRANSITIONS = {"drafted": {"approved", "rejected"}, "approved": {"withdrawn"}, "rejected": set(), "withdrawn": set()}
    OPEN = ("drafted", "approved")

    project = models.ForeignKey("tenancy.Project", on_delete=models.PROTECT, related_name="keyword_cluster_reviews")
    cluster_id = models.CharField(max_length=16, validators=[RegexValidator(r"^[0-9a-f]{16}$")])
    members_sha256 = models.CharField(max_length=64, validators=[_SHA256])
    min_shared = models.PositiveSmallIntegerField(validators=[MinValueValidator(1), MaxValueValidator(10)])
    language = models.CharField(max_length=2, choices=[("en", "English"), ("tr", "Türkçe")])
    sources = models.JSONField()  # what the model was shown (`keyword_cluster_review.cluster_sources`)
    name = models.CharField(max_length=80)
    intents = models.JSONField()  # canonical-order subset of `keyword_cluster_review.INTENTS`
    roles = models.JSONField(default=list, blank=True)  # [{"keyword": listed member, "role": "pillar"|"subpage"}]
    dropped = models.JSONField(default=dict, blank=True)  # {reason: count} of drafted parts the code refused
    review_sha256 = models.CharField(max_length=64, validators=[_SHA256])
    state = models.CharField(max_length=16, choices=State.choices, default=State.DRAFTED)
    reviewed_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True, blank=True,
                                    related_name="keyword_cluster_reviews")
    reviewed_at = models.DateTimeField(null=True, blank=True)
    withdrawn_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True, blank=True,
                                     related_name="keyword_cluster_withdrawals")
    withdrawn_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(state__in=["drafted", "approved", "rejected", "withdrawn"]),
                                   name="jobs_cluster_review_state_valid"),
            models.CheckConstraint(condition=Q(min_shared__gte=1, min_shared__lte=10),
                                   name="jobs_cluster_review_min_shared_valid"),
            models.CheckConstraint(condition=Q(state="drafted", reviewed_by__isnull=True, reviewed_at__isnull=True)
                                   | (~Q(state="drafted") & Q(reviewed_by__isnull=False, reviewed_at__isnull=False)),
                                   name="jobs_cluster_review_review_recorded"),
            models.CheckConstraint(condition=Q(state="withdrawn", withdrawn_by__isnull=False, withdrawn_at__isnull=False)
                                   | (~Q(state="withdrawn") & Q(withdrawn_by__isnull=True, withdrawn_at__isnull=True)),
                                   name="jobs_cluster_review_withdrawal_recorded"),
            # One open draft or approved review per cluster and language.
            models.UniqueConstraint(fields=["project", "cluster_id", "language"],
                                    condition=Q(state__in=["drafted", "approved"]), name="jobs_cluster_review_one_open"),
        ]
        ordering = ["-pk"]

    def clean(self):
        from .keyword_cluster_review import stored_fields_valid

        # The fields are checked when they are stored and when they are approved; rejecting or withdrawing must always
        # work, even for a row that no longer passes (it would otherwise hold its language's open slot forever).
        if (self._state.adding or self.state == "approved") and (
                self.review_sha256 != review_digest(self.cluster_id, self.members_sha256, self.min_shared,
                                                    self.language, self.name, self.intents, self.roles)
                or not stored_fields_valid(self)):
            raise ValidationError("A cluster review, its cluster and its checked fields belong together.")

    def save(self, *args, **kwargs):
        if not self._state.adding:
            previous = type(self).objects.get(pk=self.pk)
            if (self.state != previous.state and self.state not in self.TRANSITIONS[previous.state]
                    or any(getattr(self, field) != getattr(previous, field) for field in (
                        "project_id", "cluster_id", "members_sha256", "min_shared", "language", "sources", "name",
                        "intents", "roles", "dropped", "review_sha256", "created_at"))
                    or previous.state != "drafted" and (self.reviewed_by_id, self.reviewed_at) != (
                        previous.reviewed_by_id, previous.reviewed_at)):
                raise ValidationError("Review fields are immutable and the review only moves forward.")
        elif self.state != self.State.DRAFTED:
            raise ValidationError("Cluster reviews start as drafts.")
        self.full_clean()
        return super().save(*args, **kwargs)
