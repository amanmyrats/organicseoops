from datetime import timedelta
import json

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from .consent import (active_consent_policy, attribution_breakdown, current_analytics_record, purge_expired,
    record_attribution, record_choice, sanitize_touch, withdraw)
from .consent_models import AcquisitionAttribution, ConsentRecord


@override_settings(FRONTEND_ORIGIN="https://app.example.com",
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "consent-tests"}})
class ConsentTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user("consent@example.com", password="test-password")
        self.user.registration_origin = self.user.RegistrationOrigin.SELF_SERVICE
        self.user.save(update_fields=["registration_origin"])

    def test_draft_policy_is_labelled_and_choices_are_recorded_against_it(self):
        self.assertIsNone(active_consent_policy())
        body = Client().get("/api/public/consent-policy/").json()
        self.assertEqual((body["state"], body["version"]), ("pending_legal_confirmation", None))
        self.assertEqual(body["collection"], "first_party_server_side_no_third_party_tags_no_fingerprinting")
        key, record = record_choice(analytics=True, policy_version=None)
        self.assertNotEqual(record.key_digest, key)  # only a digest of the browser key is stored
        self.assertFalse(record.marketing)
        self.assertEqual(current_analytics_record(key), record)
        with self.assertRaises(ValidationError):
            record_choice(analytics=True, policy_version=3)
        with self.assertRaises(ValidationError):
            record_choice(analytics="yes", policy_version=None)

    def test_a_new_choice_withdraws_the_previous_record_and_withdrawal_stops_collection(self):
        first, _record = record_choice(analytics=True, policy_version=None)
        second, _record = record_choice(analytics=False, policy_version=None, previous_key=first)
        self.assertIsNone(current_analytics_record(first))
        self.assertIsNone(current_analytics_record(second))  # declined
        third, _record = record_choice(analytics=True, policy_version=None, previous_key=second)
        self.assertTrue(withdraw(key=third))
        self.assertFalse(withdraw(key=third))
        self.assertIsNone(current_analytics_record(third))

    def test_attribution_needs_current_analytics_consent_and_a_fresh_self_registered_account(self):
        declined, _record = record_choice(analytics=False, policy_version=None)
        with self.assertRaises(PermissionDenied):
            record_attribution(user=self.user, key=declined, touch={"source": "newsletter"})
        key, _record = record_choice(analytics=True, policy_version=None)
        row = record_attribution(user=self.user, key=key, touch={"source": "Newsletter", "medium": "email",
            "referrer": "https://news.example.org/path?q=secret", "first_touch_on": timezone.now().date().isoformat()})
        self.assertEqual((row.source, row.medium, row.referrer_host), ("newsletter", "email", "news.example.org"))
        self.assertEqual(record_attribution(user=self.user, key=key, touch={"source": "other"}).pk, row.pk)  # once per account
        old = get_user_model().objects.create_user("old@example.com", password="test-password")
        old.registration_origin = old.RegistrationOrigin.SELF_SERVICE
        old.date_joined = timezone.now() - timedelta(days=3)
        old.save(update_fields=["registration_origin", "date_joined"])
        with self.assertRaises(ValidationError):
            record_attribution(user=old, key=key, touch={"source": "late"})

    def test_touch_sanitizing_drops_personal_data_identity_and_payment_referrers(self):
        clean = sanitize_touch({"source": "person@example.com", "campaign": "a" * 45, "term": "spring-sale",
            "content": "0123456789abcdef0123456789abcdef", "referrer": "https://checkout.paddle.com/x",
            "landing_route_id": "<script>", "first_touch_on": "1999-01-01"}, own_hosts={"app.example.com"})
        self.assertEqual((clean["source"], clean["campaign"], clean["content"], clean["term"]), ("", "", "", "spring-sale"))
        self.assertEqual((clean["referrer_host"], clean["landing_route_id"]), ("", ""))
        self.assertEqual(clean["first_touch_on"], timezone.now().date())
        self.assertEqual(sanitize_touch({"referrer": "https://app.example.com/"}, own_hosts={"app.example.com"})["referrer_host"], "")
        with self.assertRaises(ValidationError):
            sanitize_touch({"email": "x"}, own_hosts=set())

    def test_purge_and_breakdown_keep_unknown_explicit(self):
        key, record = record_choice(analytics=True, policy_version=None)
        record_attribution(user=self.user, key=key, touch={"source": "partner", "medium": "referral"})
        other = get_user_model().objects.create_user("unknown@example.com", password="test-password")
        users = get_user_model().objects.filter(pk__in=[self.user.pk, other.pk])
        self.assertEqual(attribution_breakdown(users, "registered"),
            {"milestone": "registered", "total": 2, "by_source": {"partner/referral": 1}, "unknown_or_not_consented": 1})
        AcquisitionAttribution.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
        ConsentRecord.objects.filter(pk=record.pk).update(expires_at=timezone.now() - timedelta(seconds=1))
        self.assertEqual(purge_expired(), {"consent_records": 1, "attributions": 1})

    def test_public_endpoints_return_no_store_and_bounded_errors(self):
        client = Client()
        response = client.post("/api/public/consent/", data=json.dumps({"analytics": True, "policy_version": None,
            "previous_key": None}), content_type="application/json")
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response["Cache-Control"], "private, no-store")
        key = response.json()["key"]
        self.assertEqual(client.post("/api/public/consent/", data=json.dumps({"analytics": True}),
            content_type="application/json").status_code, 409)
        self.assertEqual(client.post("/api/public/consent/withdraw/", data=json.dumps({"key": key}),
            content_type="application/json").json(), {"state": "withdrawn"})
        self.assertEqual(client.post("/api/public/consent/withdraw/", data=json.dumps({"key": "bad"}),
            content_type="application/json").status_code, 400)
        self.assertEqual(client.post("/api/account/attribution/", data=json.dumps({"key": key, "touch": {}}),
            content_type="application/json").status_code, 401)
