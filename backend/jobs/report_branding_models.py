"""CI-10 C10.2b1: one organization's report branding (display name and two colours).

The row is the organization's current choice only. A report document copies it at creation
(`report_documents.create_report_document`), so a later edit or removal never changes an issued document.
The logo comes in C10.2b2.
"""
from django.conf import settings
from django.db import models
from django.db.models import Q


class OrganizationReportBranding(models.Model):
    organization = models.OneToOneField("tenancy.Organization", on_delete=models.PROTECT,
                                        related_name="report_branding")
    display_name = models.CharField(max_length=80)
    primary_color = models.CharField(max_length=7)
    accent_color = models.CharField(max_length=7)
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

    def save(self, *args, **kwargs):
        self.full_clean()
        return super().save(*args, **kwargs)
