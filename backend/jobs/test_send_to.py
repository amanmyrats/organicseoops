from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4

from django.core.exceptions import PermissionDenied, ValidationError
from django.test import SimpleTestCase

from .send_to import (MAX_BODY, MAX_MESSAGE_BYTES, MAX_URLS, SCHEMA, action_message, canonical_body, clean_text,
                      delivery_key, finding_message, normalize_webhook_url, sign, verify)

PROJECT = SimpleNamespace(pk=7)
OTHER = SimpleNamespace(pk=8)
SECRET = "s" * 24


def finding(**change):
    return SimpleNamespace(**{"pk": 11, "project_id": 7, "detector": "technical_missing_title", "method_version": "v1",
                              "subject": "https://x.example.com/a", "confidence": "candidate_not_proven_business_value",
                              "detected_at": datetime(2026, 11, 1, tzinfo=timezone.utc), **change})


def opportunity(**change):
    return SimpleNamespace(**{"pk": 3, "project_id": 7, "finding_id": 11, "priority": "high", "estimated_effort": "small",
                              "business_relevance": "medium", "review_reason": "Ranks for a money page", "revision": 2, **change})


def action(**change):
    return SimpleNamespace(**{"pk": 5, "project_id": 7, "action_id": uuid4(), "revision": 3, "state": "accepted",
                              "action_kind": "refresh", "affected_urls": ["https://x.example.com/a"],
                              "acceptance_criteria": "Title is unique", "reason": "Duplicate titles", **change})


class SendToMessageTests(SimpleTestCase):
    def test_finding_message_carries_facts_and_review_but_no_evidence_or_secrets(self):
        message = finding_message(PROJECT, finding(), opportunity())
        self.assertEqual(message["schema"], SCHEMA)
        self.assertEqual(message["source"], {"type": "finding", "id": "11", "project_id": 7})
        self.assertEqual(message["facts"]["review"]["priority"], "high")
        self.assertIn("not proven business value", message["body"])
        self.assertEqual(finding_message(PROJECT, finding())["facts"].get("review"), None)
        self.assertEqual(canonical_body(message), canonical_body(finding_message(PROJECT, finding(), opportunity())))

    def test_action_message_bounds_urls_and_says_nothing_is_changed_automatically(self):
        urls = [f"https://x.example.com/{i}" for i in range(40)] + ["javascript:alert(1)", 5, "https://x.example.com/" + "a" * 600]
        message = action_message(PROJECT, action(affected_urls=["javascript:alert(1)", *urls]))
        self.assertEqual(len(message["facts"]["affected_urls"]), MAX_URLS)
        self.assertTrue(all(url.startswith("https://") for url in message["facts"]["affected_urls"]))
        self.assertIn("website is not changed automatically", message["body"])
        self.assertLessEqual(len(canonical_body(message)), MAX_MESSAGE_BYTES)
        self.assertEqual(action_message(PROJECT, action(affected_urls="not a list"))["facts"]["affected_urls"], [])

    def test_another_projects_rows_are_refused(self):
        with self.assertRaises(PermissionDenied):
            finding_message(OTHER, finding())
        with self.assertRaises(PermissionDenied):
            action_message(OTHER, action())
        with self.assertRaises(PermissionDenied):
            finding_message(PROJECT, finding(), opportunity(project_id=8))
        with self.assertRaises(PermissionDenied):
            finding_message(PROJECT, finding(), opportunity(finding_id=99))

    def test_untrusted_text_loses_control_and_bidi_characters_and_is_bounded(self):
        hostile = "Title\x00\x1b[31m‮evil⁦ \r\n\r\n\r\n\r\nline\t\t  two" + "z" * 5000
        message = finding_message(PROJECT, finding(subject=hostile, detector="ok\x07"))
        for text in (message["title"], message["body"], message["facts"]["subject"]):
            self.assertNotRegex(text, "[\x00-\x08\x0b-\x1f\x7f‮⁦]")
        self.assertLessEqual(len(message["body"]), MAX_BODY)
        self.assertEqual(clean_text("a\n\n\n\nb", 20), "a\n\nb")
        self.assertEqual(clean_text(5, 20), "")
        self.assertTrue(clean_text("x" * 50, 10).endswith("…") and len(clean_text("x" * 50, 10)) == 10)

    def test_signature_and_delivery_key(self):
        body = canonical_body(finding_message(PROJECT, finding()))
        signature = sign(SECRET, 1_700_000_000, body)
        self.assertTrue(signature.startswith("sha256=") and len(signature) == 71)
        self.assertTrue(verify(SECRET, 1_700_000_000, body, signature))
        for secret, stamp, payload in ((SECRET + "x", 1_700_000_000, body), (SECRET, 1_700_000_001, body), (SECRET, 1_700_000_000, body + b" ")):
            self.assertFalse(verify(secret, stamp, payload, signature))
        self.assertFalse(verify(SECRET, 1_700_000_000, body, None))
        for bad in (("short", 1, body), (SECRET, "1", body), (SECRET, True and 1.5, body), (SECRET, 1, "text")):
            with self.assertRaises(ValidationError):
                sign(*bad)
        first, again = finding_message(PROJECT, finding()), finding_message(PROJECT, finding())
        self.assertEqual(delivery_key(PROJECT, first, "webhook:1"), delivery_key(PROJECT, again, "webhook:1"))
        self.assertNotEqual(delivery_key(PROJECT, first, "webhook:1"), delivery_key(PROJECT, first, "webhook:2"))
        self.assertNotEqual(delivery_key(PROJECT, first, "webhook:1"),
                            delivery_key(PROJECT, finding_message(PROJECT, finding(subject="https://x.example.com/b")), "webhook:1"))
        with self.assertRaises(PermissionDenied):
            delivery_key(OTHER, first, "webhook:1")

    def test_webhook_url_must_be_a_plain_public_https_host(self):
        self.assertEqual(normalize_webhook_url("https://Hooks.Example.com/in/abc"), "https://hooks.example.com/in/abc")
        self.assertEqual(normalize_webhook_url("https://hooks.example.com:443"), "https://hooks.example.com/")
        for bad in ("http://hooks.example.com/x", "https://hooks.example.com:8443/x", "https://u:p@hooks.example.com/x",
                    "https://hooks.example.com/x?token=1", "https://hooks.example.com/x#f", "https://127.0.0.1/x",
                    "https://[::1]/x", "https://169.254.169.254/latest", "https://localhost/x", "https://db.internal/x",
                    "https://printer.local/x", "https://1.2.3.4.5/x", "https://-a.example.com/x",
                    "https://exa mple.com/x", "https://hooks.example.com/%2e%2e/x", "https://hooks.example.com\\@evil.com/",
                    "https://bücher.example.com/x", " https://hooks.example.com/x", "https://" + "a" * 60 + ".example.com/" + "p" * 500,
                    "", None, 5):
            with self.assertRaises(ValidationError, msg=repr(bad)):
                normalize_webhook_url(bad)
