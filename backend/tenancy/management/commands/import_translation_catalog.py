from pathlib import Path

from django.core.management.base import BaseCommand, CommandError

from tenancy.translations import import_catalog


class Command(BaseCommand):
    help = "Import the extracted EN/TR catalog (frontend/translation-catalog.json); changed Turkish returns to draft."

    def add_arguments(self, parser):
        parser.add_argument("path")

    def handle(self, *args, **options):
        path = Path(options["path"])
        if not path.is_file() or path.stat().st_size > 16 * 1024 * 1024:
            raise CommandError("Choose a bounded catalog file.")
        try:
            result = import_catalog(path.read_text(encoding="utf-8"))
        except ValueError as error:
            raise CommandError(str(error)) from None
        self.stdout.write(f"created={result['created']} changed={result['changed']}")
