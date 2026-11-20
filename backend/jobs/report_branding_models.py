"""CI-10 C10.2b: one organization's report branding (display name, two colours and an optional logo).

The row is the organization's current choice only. A report document copies it at creation
(`report_documents.create_report_document`), so a later edit or removal never changes an issued document.
The logo (C10.2b2) is an immutable `OrganizationReportLogo` row; a document keeps it by reference
(`ProjectReportDocument.branding_logo`, PROTECT), so a logo is never deleted while a document uses it.
"""
from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.db.models import Q


class OrganizationReportLogo(models.Model):
    """CI-10 C10.2b2: immutable PNG/JPEG bytes (≤256 KB), typed by its own bytes (`report_logo.inspect_logo`)."""
    organization = models.ForeignKey("tenancy.Organization", on_delete=models.PROTECT,
                                     related_name="report_logos")
    content = models.BinaryField()
    content_type = models.CharField(max_length=10)
    sha256 = models.CharField(max_length=64)
    size_bytes = models.PositiveIntegerField()
    width = models.PositiveIntegerField()
    height = models.PositiveIntegerField()
    uploaded_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
                                    related_name="organization_report_logos")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["organization", "sha256"], name="jobs_unique_report_logo_digest"),
            models.CheckConstraint(condition=Q(content_type__in=["image/png", "image/jpeg"])
                                   & Q(sha256__regex=r"^[0-9a-f]{64}$")
                                   & Q(size_bytes__gte=1, size_bytes__lte=262144)
                                   & Q(width__gte=1, width__lte=2048) & Q(height__gte=1, height__lte=2048),
                                   name="jobs_report_logo_valid"),
        ]

    def clean(self):
        from .report_logo import validate_logo_row
        validate_logo_row(self)

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("Report logos are immutable.")
        self.full_clean()
        return super().save(*args, **kwargs)


class OrganizationReportBranding(models.Model):
    organization = models.OneToOneField("tenancy.Organization", on_delete=models.PROTECT,
                                        related_name="report_branding")
    display_name = models.CharField(max_length=80)
    primary_color = models.CharField(max_length=7)
    accent_color = models.CharField(max_length=7)
    # C10.2b2: the current logo, or None. Its organization must be this row's (checked in `clean`).
    logo = models.ForeignKey(OrganizationReportLogo, on_delete=models.PROTECT, null=True, blank=True,
                             related_name="current_for")
    revision = models.PositiveIntegerField(default=1)
    updated_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT,
                                   related_name="organization_report_brandings")
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=Q(primary_color__regex=r"^#[0-9a-f]{6}$")
                                   & Q(accent_color__regex=r"^#[0-9a-f]{6}$"),
                                   name="jobs_report_branding_colors_valid"),
            models.CheckConstraint(condition=Q(revision__gte=1), name="jobs_report_branding_revision_valid"),
        ]

    def clean(self):
        from .report_branding import clean_branding
        clean_branding(self.display_name, self.primary_color, self.accent_color)
        if self.logo_id is not None and self.logo.organization_id != self.organization_id:
            raise ValidationError("A report logo belongs to its own organization only.")

    def save(self, *args, **kwargs):
        self.full_clean()
        return super().save(*args, **kwargs)
