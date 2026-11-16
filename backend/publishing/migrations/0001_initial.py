import django.core.validators
import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):
    initial = True

    dependencies = [
        ("tenancy", "0086_customer_export_copy_expiry"),
        ("jobs", "0050_passive_redirect_chain_finding_source"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(name="WordPressConnection", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("site_url", models.URLField(max_length=512)), ("username", models.CharField(max_length=60)),
            ("encrypted_credentials", models.TextField(blank=True)),
            ("wordpress_user_id", models.PositiveBigIntegerField(blank=True, null=True)),
            ("application_password_uuid", models.CharField(blank=True, max_length=36)),
            ("roles", models.JSONField(default=list)), ("can_publish", models.BooleanField(default=False)),
            ("mode", models.CharField(choices=[("draft", "Create WordPress drafts only"), ("publish", "Drafts or explicitly confirmed live posts")], default="draft", max_length=8)),
            ("state", models.CharField(choices=[("active", "Active"), ("disconnected", "Disconnected")], default="active", max_length=16)),
            ("revision", models.PositiveIntegerField(default=1)), ("verified_at", models.DateTimeField()),
            ("disconnected_at", models.DateTimeField(blank=True, null=True)),
            ("disconnect_evidence", models.CharField(blank=True, max_length=48)),
            ("created_at", models.DateTimeField(auto_now_add=True)), ("updated_at", models.DateTimeField(auto_now=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="wordpress_connections", to=settings.AUTH_USER_MODEL)),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="wordpress_connections", to="tenancy.project")),
        ], options={"constraints": [
            models.UniqueConstraint(condition=models.Q(state="active"), fields=("project",), name="publishing_one_active_wordpress_connection"),
            models.CheckConstraint(condition=models.Q(state="active", encrypted_credentials__startswith="v1:", disconnected_at__isnull=True)
                | models.Q(state="disconnected", encrypted_credentials="", disconnected_at__isnull=False), name="publishing_wordpress_connection_state"),
            models.CheckConstraint(condition=models.Q(mode__in=["draft", "publish"]), name="publishing_wordpress_mode_valid"),
            models.CheckConstraint(condition=~models.Q(mode="publish") | models.Q(can_publish=True), name="publishing_wordpress_publish_capability"),
        ]}),
        migrations.CreateModel(name="WordPressPublication", fields=[
            ("id", models.BigAutoField(auto_created=True, primary_key=True, serialize=False, verbose_name="ID")),
            ("connection_revision", models.PositiveIntegerField()),
            ("content_sha256", models.CharField(max_length=64, validators=[django.core.validators.RegexValidator("^[0-9a-f]{64}$")])),
            ("request_key", models.CharField(max_length=64, validators=[django.core.validators.RegexValidator("^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")])),
            ("marker", models.CharField(max_length=40, unique=True, validators=[django.core.validators.RegexValidator("^seoops-[0-9a-f]{32}$")])),
            ("target_status", models.CharField(choices=[("draft", "WordPress draft"), ("publish", "Live WordPress post")], max_length=8)),
            ("operation", models.CharField(choices=[("create", "Create post"), ("update", "Update earlier post")], default="create", max_length=8)),
            ("target_post_id", models.PositiveBigIntegerField(blank=True, null=True)),
            ("state", models.CharField(choices=[("queued", "Queued; nothing sent"), ("sending", "Request sent; awaiting response"),
                ("succeeded", "WordPress confirmed the post"), ("outcome_unknown", "Outcome unknown; reconcile before another attempt"),
                ("failed", "Not sent or rejected; no post created"), ("reconciled_found", "Reconciled: post found on the site"),
                ("reconciled_absent", "Reconciled: no post found")], default="queued", max_length=20)),
            ("error_category", models.CharField(blank=True, max_length=48)),
            ("provider_post_id", models.PositiveBigIntegerField(blank=True, null=True)),
            ("provider_status", models.CharField(blank=True, max_length=16)),
            ("provider_link", models.URLField(blank=True, max_length=1024)),
            ("provider_modified_at", models.CharField(blank=True, max_length=32)),
            ("dispatched_at", models.DateTimeField(blank=True, null=True)), ("sent_at", models.DateTimeField(blank=True, null=True)),
            ("completed_at", models.DateTimeField(blank=True, null=True)), ("reconciled_at", models.DateTimeField(blank=True, null=True)),
            ("created_at", models.DateTimeField(auto_now_add=True)), ("updated_at", models.DateTimeField(auto_now=True)),
            ("actor", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="wordpress_publications", to=settings.AUTH_USER_MODEL)),
            ("connection", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="publications", to="publishing.wordpressconnection")),
            ("content_revision", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="wordpress_publications", to="jobs.contentrevision")),
            ("organization", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, to="tenancy.organization")),
            ("project", models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name="wordpress_publications", to="tenancy.project")),
            ("reconciled_by", models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.PROTECT, related_name="wordpress_reconciliations", to=settings.AUTH_USER_MODEL)),
        ], options={"ordering": ["-pk"], "constraints": [
            models.UniqueConstraint(fields=("project", "request_key"), name="publishing_unique_wordpress_request"),
            models.UniqueConstraint(condition=models.Q(state__in=["queued", "sending", "outcome_unknown"]), fields=("content_revision",), name="publishing_one_unresolved_wordpress_attempt"),
            models.CheckConstraint(condition=models.Q(target_status__in=["draft", "publish"]), name="publishing_wordpress_target_valid"),
            models.CheckConstraint(condition=models.Q(operation="create", target_post_id__isnull=True)
                | models.Q(operation="update", target_post_id__isnull=False), name="publishing_wordpress_operation_valid"),
            models.CheckConstraint(condition=~models.Q(state__in=["succeeded", "reconciled_found"]) | models.Q(provider_post_id__isnull=False), name="publishing_wordpress_receipt_complete"),
            models.CheckConstraint(condition=~models.Q(state__in=["sending", "succeeded", "outcome_unknown", "reconciled_found", "reconciled_absent"])
                | models.Q(sent_at__isnull=False), name="publishing_wordpress_sent_recorded"),
        ]}),
    ]
