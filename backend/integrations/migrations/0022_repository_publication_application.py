from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("integrations", "0021_repository_authorization")]
    operations = [migrations.AlterField(model_name="repositoryapplication", name="key",
        field=models.CharField(choices=[("primary", "Read-only observations"), ("write", "Reviewed branch and draft PR")],
            default="primary", max_length=8, unique=True))]
