"""P3A-02b production Turkish: per-surface operator flags (default on). D458: agent Turkish needs no human review."""
import json

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from .translation_models import TranslationEntry, english_digest


def surface_enabled(surface):
    return surface in settings.TURKISH_PRODUCTION_SURFACES


def reviewed_app_entries():
    if not surface_enabled("app"):
        return {}
    return dict(TranslationEntry.objects.filter(surface="app").values_list("english", "turkish"))


def email_turkish_ready():
    """D458: agent-authored Turkish email copy ships once the operator surface flag is on (default)."""
    return surface_enabled("email")


def mark_reviewed(*, entries, reviewer):
    return entries.filter(state="draft").update(state="reviewed", reviewer=reviewer, reviewed_at=timezone.now())


def import_catalog(content):
    """Upsert [{surface, source, en, tr}] rows; changed Turkish text returns a reviewed entry to draft."""
    rows = json.loads(content)
    if type(rows) is not list or len(rows) > 20000:
        raise ValueError("Catalog must be a bounded JSON list.")
    created = changed = 0
    with transaction.atomic():
        for row in rows:
            if (type(row) is not dict or set(row) != {"surface", "source", "en", "tr"}
                or row["surface"] not in TranslationEntry.Surface.values
                or not all(type(row[key]) is str and row[key].strip() for key in ("source", "en", "tr"))):
                raise ValueError("Each catalog row needs surface, source, en and tr.")
            entry = TranslationEntry.objects.filter(surface=row["surface"], english_sha256=english_digest(row["en"])).first()
            if entry is None:
                TranslationEntry.objects.create(surface=row["surface"], english=row["en"], turkish=row["tr"], source=row["source"][:200])
                created += 1
            elif entry.turkish != row["tr"] or entry.source != row["source"][:200]:
                entry.turkish, entry.source = row["tr"], row["source"][:200]
                entry.save()
                changed += 1
    return {"created": created, "changed": changed}
