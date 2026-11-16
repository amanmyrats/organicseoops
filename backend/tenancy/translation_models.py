"""P3A-02b: per-string English/Turkish catalog with an optional review state; D458 serves agent Turkish without review."""
from hashlib import sha256

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.db.models import Q


def english_digest(text):
    return sha256(text.encode()).hexdigest()


class TranslationEntry(models.Model):
    class Surface(models.TextChoices):
        APP = "app", "Signed-in app"
        EMAIL = "email", "Email"
        PUBLIC = "public", "Public pages"

    class State(models.TextChoices):
        DRAFT = "draft", "Draft (unreviewed)"
        REVIEWED = "reviewed", "Reviewed"

    surface = models.CharField(max_length=8, choices=Surface.choices)
    english_sha256 = models.CharField(max_length=64, editable=False)
    english = models.TextField(max_length=8000)
    turkish = models.TextField(max_length=8000)
    source = models.CharField(max_length=200, help_text="Component or module that owns the string")
    state = models.CharField(max_length=10, choices=State.choices, default=State.DRAFT)
    reviewer = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.PROTECT,
                                 related_name="translation_reviews")
    reviewed_at = models.DateTimeField(null=True, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["surface", "source", "pk"]
        constraints = [
            models.UniqueConstraint(fields=["surface", "english_sha256"], name="tenancy_translation_entry_once"),
            models.CheckConstraint(condition=Q(state="draft", reviewer__isnull=True, reviewed_at__isnull=True)
                | Q(state="reviewed", reviewer__isnull=False, reviewed_at__isnull=False), name="tenancy_translation_review_complete"),
        ]

    def save(self, *args, **kwargs):
        if not self.english.strip() or not self.turkish.strip():
            raise ValidationError("Both English and Turkish text are required.")
        self.english_sha256 = english_digest(self.english)
        if not self._state.adding:
            previous = type(self).objects.filter(pk=self.pk).values("english", "turkish").first()
            if previous and (previous["english"], previous["turkish"]) != (self.english, self.turkish):
                self.state, self.reviewer, self.reviewed_at = "draft", None, None  # Edited text needs a fresh review.
        self.full_clean()
        return super().save(*args, **kwargs)
