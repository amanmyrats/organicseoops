import django.core.validators
import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("integrations", "0024_backlink_configuration"), migrations.swappable_dependency(settings.AUTH_USER_MODEL)]

    operations = [
        migrations.CreateModel(name="BingWebmasterApplication", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("key", models.CharField(default="primary", editable=False, max_length=8, unique=True)),
            ("client_id", models.CharField(max_length=128)), ("redirect_uri", models.URLField(max_length=512)),
            ("encrypted_secret", models.TextField(editable=False, max_length=8192)),
            ("revision", models.PositiveIntegerField(default=1)), ("updated_at", models.DateTimeField(auto_now=True)),
        ], options={"constraints": [models.CheckConstraint(condition=models.Q(key="primary", encrypted_secret__startswith="v1:"), name="integrations_bing_app_valid")]}),
        migrations.CreateModel(name="BingWebmasterIntent", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("app_revision", models.PositiveIntegerField()), ("origin", models.URLField(max_length=512)),
            ("state_digest", models.CharField(max_length=64, unique=True, validators=[django.core.validators.RegexValidator(r"^[0-9a-f]{64}$")])),
            ("session_digest", models.CharField(max_length=64, validators=[django.core.validators.RegexValidator(r"^[0-9a-f]{64}$")])),
            ("status", models.CharField(choices=[("pending", "Pending"), ("consumed", "Consumed"), ("denied", "Denied")], default="pending", max_length=12)),
            ("expires_at", models.DateTimeField()), ("used_at", models.DateTimeField(blank=True, null=True)),
            ("user_reported_revoked_at", models.DateTimeField(blank=True, null=True)),
            ("created_at", models.DateTimeField(auto_now_add=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to=settings.AUTH_USER_MODEL)),
            ("application", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="integrations.bingwebmasterapplication")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.project")),
        ], options={"constraints": [models.CheckConstraint(condition=models.Q(status="pending", used_at__isnull=True)
            | models.Q(status__in=["consumed", "denied"], used_at__isnull=False), name="integrations_bing_intent_valid")]}),
        migrations.CreateModel(name="BingWebmasterGrant", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("kind", models.CharField(choices=[("oauth", "OAuth"), ("api_key", "API key")], max_length=8)),
            ("origin", models.URLField(max_length=512)), ("site_url", models.CharField(blank=True, max_length=512)),
            ("encrypted_credentials", models.TextField(blank=True, max_length=16384)),
            ("expires_at", models.DateTimeField(blank=True, null=True)),
            ("refresh_started_at", models.DateTimeField(blank=True, null=True)),
            ("scope", models.CharField(default="webmaster.read", max_length=32)),
            ("state", models.CharField(choices=[("verifying", "Verifying site"), ("active", "Active"), ("revoked", "Locally deleted")], default="verifying", max_length=12)),
            ("revision", models.PositiveIntegerField(default=0)), ("revoked_at", models.DateTimeField(blank=True, null=True)),
            ("created_at", models.DateTimeField(auto_now_add=True)), ("updated_at", models.DateTimeField(auto_now=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to=settings.AUTH_USER_MODEL)),
            ("application", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, to="integrations.bingwebmasterapplication")),
            ("connection", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, to="integrations.integrationconnection")),
            ("intent", models.OneToOneField(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, to="integrations.bingwebmasterintent")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.project")),
        ], options={"constraints": [
            models.CheckConstraint(condition=models.Q(state__in=["verifying", "active"], revoked_at__isnull=True, encrypted_credentials__startswith="v1:")
                | models.Q(state="revoked", revoked_at__isnull=False, encrypted_credentials="", site_url=""), name="integrations_bing_grant_valid"),
            models.CheckConstraint(condition=models.Q(kind="oauth", intent__isnull=False, application__isnull=False)
                | models.Q(kind="api_key", intent__isnull=True, application__isnull=True, expires_at__isnull=True), name="integrations_bing_grant_kind_valid"),
        ]}),
    ]
