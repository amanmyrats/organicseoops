import json

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, TestCase, override_settings

from accounts.localization import product_email_language
from .translation_models import TranslationEntry
from .translations import email_turkish_ready, import_catalog, mark_reviewed, reviewed_app_entries, surface_enabled


class TranslationCatalogTests(TestCase):
    def catalog(self, *rows):
        return json.dumps([{"surface": surface, "source": "fixture", "en": en, "tr": tr} for surface, en, tr in rows])

    def test_import_upserts_and_changed_turkish_returns_to_draft(self):
        self.assertEqual(import_catalog(self.catalog(("app", "Save", "Kaydet"), ("email", "Hello", "Merhaba"))),
            {"created": 2, "changed": 0})
        reviewer = get_user_model().objects.create_user("reviewer@example.com", password="test-password")
        self.assertEqual(mark_reviewed(entries=TranslationEntry.objects.all(), reviewer=reviewer), 2)
        self.assertEqual(import_catalog(self.catalog(("app", "Save", "Kaydet!"))), {"created": 0, "changed": 1})
        self.assertEqual((TranslationEntry.objects.get(english="Save").turkish, TranslationEntry.objects.get(english="Save").state), ("Kaydet!", "draft"))
        for bad in ("{}", json.dumps([{"surface": "fax", "source": "x", "en": "a", "tr": "b"}]),
                    json.dumps([{"surface": "app", "source": "x", "en": " ", "tr": "b"}])):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                import_catalog(bad)

    @override_settings(TURKISH_PRODUCTION_SURFACES=frozenset({"app", "email"}))
    def test_d458_serves_agent_turkish_without_review_when_surfaces_are_on(self):
        import_catalog(self.catalog(("app", "Save", "Kaydet"), ("email", "Hello", "Merhaba")))
        self.assertEqual(reviewed_app_entries(), {"Save": "Kaydet"})  # draft rows included
        self.assertTrue(email_turkish_ready())
        body = Client().get("/api/public/translations/app/").json()
        self.assertEqual((body["enabled"], body["entries"]), (True, {"Save": "Kaydet"}))
        user = get_user_model().objects.create_user("tr@example.com", password="test-password")
        user.product_language = "tr"
        with override_settings(DEBUG=False):
            self.assertEqual(product_email_language(user), "tr")

    @override_settings(TURKISH_PRODUCTION_SURFACES=frozenset())
    def test_operator_can_still_turn_surfaces_off(self):
        import_catalog(self.catalog(("app", "Save", "Kaydet")))
        self.assertFalse(surface_enabled("app"))
        self.assertEqual(reviewed_app_entries(), {})
        self.assertFalse(email_turkish_ready())
        user = get_user_model().objects.create_user("tr-off@example.com", password="test-password")
        user.product_language = "tr"
        with override_settings(DEBUG=False):
            self.assertEqual(product_email_language(user), "en")
