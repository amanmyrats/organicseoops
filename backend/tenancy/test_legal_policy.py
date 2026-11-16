from datetime import timedelta

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from .legal_policy import (account_closure_enabled, active_policy, export_class, included_export_classes,
    legal_hold_active, organization_closure_enabled, public_payload, publish, retention_days)
from .legal_policy_models import DRAFT_LABEL, LegalPolicyVersion, draft_retention
from .models import AuditEvent


class LegalPolicyTests(TestCase):
    def setUp(self):
        self.operator = get_user_model().objects.create_user("operator@example.com", password="test-password")

    def draft(self, version=1, **changes):
        return LegalPolicyVersion.objects.create(**{**dict(version=version, created_by=self.operator,
            legal_entity_name="Example Ltd", legal_contact_email="legal@example.com", confirmation_reference="counsel-2026-10",
            effective_at=timezone.now() - timedelta(minutes=1), organization_closure_enabled=True,
            export_inclusions=["projects", "content"]), **changes})

    def test_without_a_published_version_draft_defaults_are_labelled_and_switches_stay_off(self):
        self.draft()
        payload = public_payload()
        self.assertEqual((payload["state"], payload["label"], payload["legal_entity"]), ("pending_legal_confirmation", DRAFT_LABEL, None))
        self.assertEqual(payload["retention_days"], draft_retention())
        self.assertIsNone(active_policy())
        self.assertEqual(retention_days("backups", 35), 35)
        self.assertIsNone(included_export_classes())
        with override_settings(SELF_SERVICE_CLOSURE_ENABLED=True):
            self.assertFalse(organization_closure_enabled())

    def test_publication_requires_identity_reference_and_effective_date_and_is_audited(self):
        for missing in ({"legal_entity_name": ""}, {"confirmation_reference": ""}, {"effective_at": None}):
            policy = self.draft(version=len(missing) + LegalPolicyVersion.objects.count() + 10, **missing)
            with self.subTest(missing=missing), self.assertRaises(ValidationError):
                publish(policy_id=policy.pk, actor=self.operator)
        policy = publish(policy_id=self.draft().pk, actor=self.operator)
        self.assertEqual(active_policy(), policy)
        self.assertTrue(AuditEvent.objects.filter(details__version=1, details__confirmation_reference="counsel-2026-10").exists())
        with self.assertRaises(ValidationError):
            publish(policy_id=policy.pk, actor=self.operator)

    def test_published_versions_are_immutable_and_future_dates_do_not_take_effect(self):
        policy = publish(policy_id=self.draft().pk, actor=self.operator)
        policy.legal_hold = True
        with self.assertRaises(ValidationError):
            policy.save()
        future = publish(policy_id=self.draft(version=2, effective_at=timezone.now() + timedelta(days=1)).pk, actor=self.operator)
        self.assertEqual(active_policy().pk, policy.pk)
        self.assertNotEqual(active_policy().pk, future.pk)
        older = self.draft(version=0)
        with self.assertRaises(ValidationError):
            publish(policy_id=older.pk, actor=self.operator)

    def test_closure_needs_both_environment_switch_and_published_policy(self):
        publish(policy_id=self.draft(account_closure_enabled=False, legal_hold=True).pk, actor=self.operator)
        self.assertFalse(organization_closure_enabled())
        with override_settings(SELF_SERVICE_CLOSURE_ENABLED=True, SELF_SERVICE_ACCOUNT_CLOSURE_ENABLED=True):
            self.assertTrue(organization_closure_enabled())
            self.assertFalse(account_closure_enabled())
        self.assertTrue(legal_hold_active())
        self.assertEqual(included_export_classes(), {"projects", "content"})

    def test_retention_values_are_bounded_per_class(self):
        for bad in ({**draft_retention(), "backups": 400}, {**draft_retention(), "audit": 30}, {"backups": 35},
                    {**draft_retention(), "backups": "35"}):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                self.draft(version=LegalPolicyVersion.objects.count() + 20, retention_days=bad)
        with self.assertRaises(ValidationError):
            self.draft(export_inclusions=["projects", "projects"])
        with self.assertRaises(ValidationError):
            retention_days("unknown")

    def test_export_class_mapping(self):
        self.assertIsNone(export_class("tenancy.Organization"))
        self.assertEqual(export_class("jobs.ContentRevision"), "content")
        self.assertEqual(export_class("jobs.JobRun"), "jobs")
        self.assertEqual(export_class("jobs.Finding"), "findings")
        self.assertEqual(export_class("publishing.WordPressPublication"), "publications")

    def test_public_endpoint_is_cacheable_and_noindex(self):
        response = Client().get("/api/public/legal-policy/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["X-Robots-Tag"], "noindex")
        self.assertEqual(response.json()["state"], "pending_legal_confirmation")
