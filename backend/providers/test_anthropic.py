import json
import os
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import TestCase
from django.utils import timezone

from .adapters import ANTHROPIC_MESSAGES_ENDPOINT, ProviderRequestError, create_response, post_json
from .models import AIModelCapability, AIProvider
from .services import configure_model, create_provider, create_provider_account
from .test_adapters import FakeConnection, FakeHTTPResponse

SCHEMA = {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"],
          "additionalProperties": False}


def message(text, stop_reason="end_turn", **extra):
    return {"id": "msg_01", "model": "claude-opus-5-5", "type": "message", "role": "assistant",
            "content": [{"type": "text", "text": text}], "stop_reason": stop_reason,
            "usage": {"input_tokens": 20, "output_tokens": 5, "cache_read_input_tokens": 100}, **extra}


class AnthropicProviderTests(TestCase):
    def setUp(self):
        self.operator = get_user_model().objects.create_superuser("anthropic-operator@example.com", "test-password")
        self.provider = create_provider(actor=self.operator, key="anthropic", name="Anthropic",
                                        kind=AIProvider.Kind.ANTHROPIC, enabled=True)
        self.account = create_provider_account(actor=self.operator, provider=self.provider, label="Platform",
                                               secret_reference="env:OPENAI_API_KEY")
        self.model = configure_model(
            actor=self.operator, provider=self.provider, identifier="claude-opus-5-5", name="Claude Opus 5.5",
            capabilities=[AIModelCapability.TEXT_GENERATION, AIModelCapability.STRUCTURED_OUTPUT, AIModelCapability.WEB_SEARCH],
            context_window=1_000_000, max_output_tokens=128_000,
            capability_source="https://platform.claude.com/docs/en/about-claude/models/overview",
            capabilities_verified_at=timezone.now(), enabled=True)

    def call(self, response, **options):
        seen = {}

        def transport(**request):
            seen.update(request)
            return 200, "req_claude", json.dumps(response).encode()

        with patch.dict(os.environ, {"OPENAI_API_KEY": "sk-ant-api03-test_key"}, clear=False):
            result = create_response(account=self.account, model=self.model, prompt="Write a title.",
                                     max_output_tokens=4000, transport=transport, **options)
        return result, seen

    def test_provider_kind_uses_fixed_official_endpoint(self):
        self.assertEqual(self.provider.egress_policy, AIProvider.EgressPolicy.OFFICIAL_ANTHROPIC)
        self.assertEqual(self.provider.base_url, "")
        with self.assertRaises(ValidationError):
            create_provider(actor=self.operator, key="anthropic2", name="Anthropic 2", kind=AIProvider.Kind.ANTHROPIC,
                            base_url="https://example.com/v1", enabled=True)

    def test_structured_request_shape_and_usage(self):
        result, request = self.call(message('{"title": "Merhaba"}'), output_schema=SCHEMA)
        self.assertEqual(request["endpoint"], ANTHROPIC_MESSAGES_ENDPOINT)
        self.assertEqual(request["egress_policy"], AIProvider.EgressPolicy.OFFICIAL_ANTHROPIC)
        body = json.loads(request["body"])
        self.assertEqual(body, {"model": "claude-opus-5-5", "max_tokens": 4000,
                                "messages": [{"role": "user", "content": "Write a title."}],
                                "output_config": {"format": {"type": "json_schema", "schema": SCHEMA}}})
        self.assertEqual(result.structured, {"title": "Merhaba"})
        self.assertEqual((result.input_tokens, result.output_tokens, result.response_model), (120, 5, "claude-opus-5-5"))

    def test_web_search_uses_server_tool_and_block_citations(self):
        response = {**message(""), "content": [
            {"type": "server_tool_use", "id": "srv_1", "name": "web_search", "input": {"query": "x"}},
            {"type": "web_search_tool_result", "tool_use_id": "srv_1", "content": []},
            {"type": "text", "text": "Intro. "},
            {"type": "text", "text": "Cited claim.", "citations": [
                {"type": "web_search_result_location", "url": "https://example.com/a", "title": "Example A",
                 "cited_text": "claim", "encrypted_index": "x"},
                {"type": "web_search_result_location", "url": "http://10.0.0.1/private", "title": "Private",
                 "cited_text": "x", "encrypted_index": "y"}]}]}
        result, request = self.call(response, web_search=True)
        body = json.loads(request["body"])
        self.assertEqual(body["tools"], [{"type": "web_search_20260209", "name": "web_search", "max_uses": 5}])
        self.assertEqual(result.text, "Intro. Cited claim.")
        self.assertEqual([(c.url, c.start_index, c.end_index) for c in result.citations], [("https://example.com/a", 7, 19)])

    def test_refusal_truncation_and_pause_are_not_answers(self):
        for stop, category in (("refusal", "refused"), ("max_tokens", "incomplete_response"),
                               ("pause_turn", "incomplete_response")):
            with self.subTest(stop=stop), self.assertRaisesRegex(ProviderRequestError, category) as error:
                self.call(message('{"title": "cut', stop_reason=stop), output_schema=SCHEMA)
            self.assertEqual(error.exception.output_tokens, 5)

    def test_transport_sends_x_api_key_not_bearer_and_pins_endpoint(self):
        calls = []
        response = FakeHTTPResponse(200, {"ok": True}, {"request-id": "req_anthropic"})
        result = post_json(endpoint=ANTHROPIC_MESSAGES_ENDPOINT, body=b"{}", secret="sk-ant-api03-test_key", timeout=10,
                           egress_policy=AIProvider.EgressPolicy.OFFICIAL_ANTHROPIC,
                           resolver=lambda hostname, port, timeout: ["160.79.104.10"],
                           connection_factory=lambda *args: FakeConnection(response, calls, *args))
        headers = calls[1][3]["headers"]
        self.assertNotIn("Authorization", headers)
        self.assertEqual((headers["x-api-key"], headers["anthropic-version"]), ("sk-ant-api03-test_key", "2023-06-01"))
        self.assertEqual(result[1], "req_anthropic")
        with self.assertRaisesRegex(ProviderRequestError, "egress_denied"):
            post_json(endpoint="https://api.anthropic.com/v1/complete", body=b"{}", secret="sk-ant", timeout=10,
                      egress_policy=AIProvider.EgressPolicy.OFFICIAL_ANTHROPIC,
                      connection_factory=lambda *_args: self.fail("must not connect"))
