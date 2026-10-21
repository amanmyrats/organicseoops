from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("integrations", "0023_keyword_discovery_configuration")]
    operations = [
        migrations.AddField(model_name="serpconfiguration", name="backlink_enabled", field=models.BooleanField(default=False)),
        migrations.AddField(model_name="serpconfiguration", name="backlink_estimated_cost_usd", field=models.DecimalField(blank=True, null=True, max_digits=10, decimal_places=6)),
        migrations.AddField(model_name="serpconfiguration", name="backlink_reviewed_until", field=models.DateTimeField(blank=True, null=True)),
        migrations.AddField(model_name="serpconfiguration", name="backlink_review_reference", field=models.CharField(blank=True, max_length=100,
            help_text="Non-secret P3A12- reference covering Backlinks index entitlement, first20-row pricing, exact-host coverage, permitted anchor/URL retention and customer export.")),
    ]
