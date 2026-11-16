from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("integrations", "0026_ga4_stream_mapping")]
    operations = [
        migrations.AddField(model_name="serpconfiguration", name="traffic_enabled", field=models.BooleanField(default=False)),
        migrations.AddField(model_name="serpconfiguration", name="traffic_estimated_cost_usd", field=models.DecimalField(blank=True, null=True, max_digits=10, decimal_places=6)),
        migrations.AddField(model_name="serpconfiguration", name="traffic_reviewed_until", field=models.DateTimeField(blank=True, null=True)),
        migrations.AddField(model_name="serpconfiguration", name="traffic_review_reference", field=models.CharField(blank=True, max_length=100,
            help_text="Non-secret P3A12- reference covering Labs traffic-estimation access, one-target pricing, commercial justification, terms, retention/export and the etv definition. Markets reuse the reviewed Labs keyword locations/languages.")),
    ]
