import django.core.validators
import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models

DIGEST = django.core.validators.RegexValidator("^[0-9a-f]{64}$")
NUMERIC_ID = django.core.validators.RegexValidator("^[0-9]{1,32}$")


class Migration(migrations.Migration):
    dependencies = [
        ("publishing", "0001_initial"),
        ("tenancy", "0086_customer_export_copy_expiry"),
        ("jobs", "0050_passive_redirect_chain_finding_source"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(name="MetaApplication", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("key", models.CharField(default="primary", editable=False, max_length=8, unique=True)),
            ("app_id", models.CharField(max_length=32, validators=[NUMERIC_ID])),
            ("redirect_uri", models.URLField(max_length=512)),
            ("graph_version", models.CharField(default="v21.0", max_length=8, validators=[django.core.validators.RegexValidator("^v[1-9][0-9]?\\.0$")])),
            ("encrypted_secret", models.TextField(editable=False, max_length=8192)),
            ("revision", models.PositiveIntegerField(default=1)), ("updated_at", models.DateTimeField(auto_now=True)),
        ], options={"constraints": [models.CheckConstraint(condition=models.Q(key="primary", encrypted_secret__startswith="v1:"), name="publishing_meta_app_valid")]}),
        migrations.CreateModel(name="MetaIntent", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("app_revision", models.PositiveIntegerField()),
            ("state_digest", models.CharField(max_length=64, unique=True, validators=[DIGEST])),
            ("session_digest", models.CharField(max_length=64, validators=[DIGEST])),
            ("status", models.CharField(choices=[("pending", "Pending"), ("consumed", "Consumed"), ("denied", "Denied")], default="pending", max_length=12)),
            ("expires_at", models.DateTimeField()), ("used_at", models.DateTimeField(blank=True, null=True)),
            ("created_at", models.DateTimeField(auto_now_add=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="meta_intents", to=settings.AUTH_USER_MODEL)),
            ("application", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="publishing.metaapplication")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.project")),
        ], options={"constraints": [models.CheckConstraint(condition=models.Q(status="pending", used_at__isnull=True)
            | models.Q(status__in=["consumed", "denied"], used_at__isnull=False), name="publishing_meta_intent_valid")]}),
        migrations.CreateModel(name="MetaConnection", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("candidates", models.JSONField(default=list)),
            ("page_id", models.CharField(blank=True, max_length=32, validators=[NUMERIC_ID])),
            ("page_name", models.CharField(blank=True, max_length=200)), ("page_tasks", models.JSONField(default=list)),
            ("instagram_user_id", models.CharField(blank=True, max_length=32, validators=[NUMERIC_ID])),
            ("instagram_username", models.CharField(blank=True, max_length=60)),
            ("granted_scopes", models.JSONField(default=list)),
            ("encrypted_credentials", models.TextField(blank=True, max_length=16384)),
            ("state", models.CharField(choices=[("selecting", "Choose one Facebook Page"), ("active", "Active"), ("disconnected", "Disconnected")], default="selecting", max_length=12)),
            ("revision", models.PositiveIntegerField(default=1)),
            ("verified_at", models.DateTimeField(blank=True, null=True)), ("disconnected_at", models.DateTimeField(blank=True, null=True)),
            ("disconnect_evidence", models.CharField(blank=True, max_length=48)),
            ("created_at", models.DateTimeField(auto_now_add=True)), ("updated_at", models.DateTimeField(auto_now=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="meta_connections", to=settings.AUTH_USER_MODEL)),
            ("application", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="publishing.metaapplication")),
            ("intent", models.OneToOneField(on_delete=django.db.models.deletion.PROTECT, to="publishing.metaintent")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="meta_connections", to="tenancy.project")),
        ], options={"constraints": [
            models.UniqueConstraint(condition=models.Q(state__in=["selecting", "active"]), fields=("project",), name="publishing_one_live_meta_connection"),
            models.CheckConstraint(condition=models.Q(state__in=["selecting", "active"], encrypted_credentials__startswith="v1:", disconnected_at__isnull=True)
                | models.Q(state="disconnected", encrypted_credentials="", disconnected_at__isnull=False), name="publishing_meta_connection_state"),
            models.CheckConstraint(condition=~models.Q(state="active") | (~models.Q(page_id="") & models.Q(verified_at__isnull=False)), name="publishing_meta_active_page"),
        ]}),
        migrations.CreateModel(name="SocialSchedule", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("connection_revision", models.PositiveIntegerField()),
            ("content_sha256", models.CharField(max_length=64, validators=[DIGEST])),
            ("request_key", models.CharField(max_length=64, validators=[django.core.validators.RegexValidator("^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])),
            ("platform", models.CharField(choices=[("facebook_page", "Facebook Page")], default="facebook_page", max_length=16)),
            ("scheduled_for", models.DateTimeField()), ("timezone_name", models.CharField(max_length=64)),
            ("state", models.CharField(choices=[("queued", "Queued; nothing sent"), ("sending", "Request sent; awaiting response"),
                ("scheduled", "Scheduled natively by Meta"), ("published", "Published by Meta"), ("cancelled", "Cancelled before publication"),
                ("outcome_unknown", "Outcome unknown; reconcile before another attempt"), ("failed", "Not sent or rejected; nothing scheduled"),
                ("reconciled_absent", "Reconciled: nothing found on the Page")], default="queued", max_length=20)),
            ("error_category", models.CharField(blank=True, max_length=48)),
            ("provider_post_id", models.CharField(blank=True, max_length=80, validators=[django.core.validators.RegexValidator("^([0-9]{1,32}_)?[0-9]{1,32}$")])),
            ("provider_permalink", models.URLField(blank=True, max_length=1024)),
            ("sent_at", models.DateTimeField(blank=True, null=True)), ("completed_at", models.DateTimeField(blank=True, null=True)),
            ("created_at", models.DateTimeField(auto_now_add=True)), ("updated_at", models.DateTimeField(auto_now=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="social_schedules", to=settings.AUTH_USER_MODEL)),
            ("cancelled_by", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name="social_cancellations", to=settings.AUTH_USER_MODEL)),
            ("connection", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="schedules", to="publishing.metaconnection")),
            ("content_revision", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="social_schedules", to="jobs.contentrevision")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="social_schedules", to="tenancy.project")),
            ("reconciled_by", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name="social_reconciliations", to=settings.AUTH_USER_MODEL)),
        ], options={"ordering": ["-pk"], "constraints": [
            models.UniqueConstraint(fields=("project", "request_key"), name="publishing_unique_social_request"),
            models.UniqueConstraint(condition=models.Q(state__in=["queued", "sending", "outcome_unknown", "scheduled"]), fields=("content_revision",), name="publishing_one_open_social_schedule"),
            models.CheckConstraint(condition=~models.Q(state__in=["scheduled", "published"]) | ~models.Q(provider_post_id=""), name="publishing_social_receipt_complete"),
            models.CheckConstraint(condition=~models.Q(state__in=["sending", "scheduled", "published", "outcome_unknown", "reconciled_absent"])
                | models.Q(sent_at__isnull=False), name="publishing_social_sent_recorded"),
        ]}),
        migrations.CreateModel(name="SocialInsightSnapshot", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("source", models.CharField(choices=[("facebook_page", "Facebook Page"), ("facebook_post", "Facebook Page post"), ("instagram_account", "Instagram professional account")], max_length=20)),
            ("object_id", models.CharField(max_length=80)),
            ("date_start", models.DateField(blank=True, null=True)), ("date_end", models.DateField(blank=True, null=True)),
            ("metrics", models.JSONField(default=dict)), ("unavailable", models.JSONField(default=list)),
            ("collected_at", models.DateTimeField(auto_now_add=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="social_insights", to=settings.AUTH_USER_MODEL)),
            ("connection", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="insights", to="publishing.metaconnection")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="social_insights", to="tenancy.project")),
            ("schedule", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name="insights", to="publishing.socialschedule")),
        ], options={"ordering": ["-pk"], "constraints": [models.CheckConstraint(condition=models.Q(source="facebook_post", schedule__isnull=False)
            | models.Q(source__in=["facebook_page", "instagram_account"], schedule__isnull=True, date_start__isnull=False, date_end__isnull=False),
            name="publishing_social_insight_scope")]}),
    ]
