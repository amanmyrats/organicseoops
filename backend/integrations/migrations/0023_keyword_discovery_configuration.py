from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("integrations", "0022_repository_publication_application")]
    operations = [
        migrations.AddField(model_name="serpconfiguration", name="keyword_enabled", field=models.BooleanField(default=False)),
        migrations.AddField(model_name="serpconfiguration", name="keyword_locations", field=models.JSONField(blank=True, default=dict,
            help_text="Separately reviewed Labs Google location codes/labels; SERP availability does not establish Labs availability.")),
        migrations.AddField(model_name="serpconfiguration", name="keyword_languages", field=models.JSONField(blank=True, default=dict)),
        migrations.AddField(model_name="serpconfiguration", name="keyword_estimated_cost_usd", field=models.DecimalField(blank=True, null=True, max_digits=10, decimal_places=6)),
        migrations.AddField(model_name="serpconfiguration", name="keyword_reviewed_until", field=models.DateTimeField(blank=True, null=True)),
        migrations.AddField(model_name="serpconfiguration", name="keyword_review_reference", field=models.CharField(blank=True, max_length=100,
            help_text="Non-secret P3A12- reference covering Labs access, first20-row pricing, terms, retention/export and metric definitions. Shared monthly exposure includes SERP and keyword requests.")),
    ]
