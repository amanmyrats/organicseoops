from unittest.mock import patch

from django.core.exceptions import PermissionDenied
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.services import create_organization, create_project
from . import content_scores as scores


class ReadabilityTests(SimpleTestCase):
    def test_syllable_rules(self):
        self.assertEqual([scores.syllables_en(word) for word in
                          ("the", "make", "table", "beautiful", "names", "houses", "readability")], [1, 1, 2, 3, 1, 2, 5])
        self.assertEqual([scores.syllables_tr(word) for word in ("değerlendirmelerimizi", "düşünüyoruz", "çok")], [9, 5, 1])

    def test_sentence_counting(self):
        self.assertEqual(scores.sentences("Hello world. How are you? Fine!"), 3)
        self.assertEqual(scores.sentences("One two three"), 1)
        self.assertEqual(scores.sentences("First line\n\nSecond line."), 2)

    def test_ateşman_uses_turkish_vowel_syllables_and_formula(self):
        result = scores.readability("Bugün okula gidiyorum. " * 10, "tr")
        self.assertEqual((result["words"], result["sentences"], result["syllables"]), (30, 10, 90))
        self.assertEqual(result["value"], round(198.825 - 40.175 * 3 - 2.610 * 3, 1))
        self.assertEqual((result["value"], result["band"], result["id"]), (70.5, "easy", "atesman-readability"))

    def test_scores_are_clamped_and_banded(self):
        hard = scores.readability("Değerlendirmelerimizi tamamlayabileceğimizi düşünüyoruz. " * 10, "tr")
        self.assertEqual((hard["value"], hard["band"]), (0.0, "very_hard"))
        easy = scores.readability("The cat sat on the mat. " * 5, "en")
        self.assertEqual((easy["value"], easy["band"], easy["id"]), (100.0, "very_easy", "flesch-reading-ease"))

    def test_flesch_matches_its_own_inputs(self):
        text = "Readability matters because people skim pages. " * 4 + "Good plain words help most readers. " * 3
        result = scores.readability(text, "en")
        words, sentences = result["words"], result["sentences"]
        expected = 206.835 - 1.015 * (words / sentences) - 84.6 * (result["syllables"] / words)
        self.assertEqual(result["value"], round(max(0.0, min(100.0, expected)), 1))
        self.assertEqual(result["state"], "scored")

    def test_short_or_unsupported_text_is_not_scored(self):
        short = scores.readability("Too short to score.", "en")
        self.assertEqual((short["state"], short["value"], short["minimum_words"]), ("not_enough_text", None, 30))
        self.assertEqual(scores.readability("Hallo Welt " * 20, "de")["state"], "unsupported_language")

    def test_markup_is_reduced_to_prose(self):
        text = "# Title\n\n![a chart](x.png)\n\n" + "- Bullet [link text](https://example.com) here.\n" * 12
        result = scores.readability(text, "en")
        self.assertEqual(result["state"], "scored")
        self.assertEqual(result["words"], 1 + 2 + 12 * 4)


class TitleMetaAndAltTests(SimpleTestCase):
    def checks(self, title, meta, topic="Keyword research tools", language="en"):
        return {row["id"]: row for row in scores.title_meta_checks(title, meta, topic, language)}

    def test_lengths_and_topic_words(self):
        rows = self.checks("Best keyword tools for small teams", "Learn how to plan " * 5)
        self.assertEqual((rows["title_length"]["status"], rows["title_length"]["length"]), ("pass", 34))
        self.assertEqual(rows["meta_length"]["status"], "pass")
        self.assertEqual(rows["title_mentions_topic"]["topic_words_found"], ["keyword", "tools"])
        self.assertEqual((rows["meta_mentions_topic"]["status"], rows["meta_mentions_topic"]["topic_words_found"]),
                         ("review", []))

    def test_missing_and_out_of_range_values(self):
        rows = self.checks("Short", "")
        self.assertEqual((rows["title_length"]["status"], rows["meta_present"]["status"]), ("review", "fail"))
        self.assertNotIn("meta_mentions_topic", rows)
        self.assertEqual(self.checks("", "x")["title_present"]["status"], "fail")
        same = "Keyword research tools guide for every team that needs one"
        self.assertEqual(self.checks(same, same)["meta_differs_from_title"]["status"], "review")

    def test_turkish_topic_match_uses_stems(self):
        rows = self.checks("Anahtar kelimelerle başlayın", "", topic="Anahtar kelime araştırması", language="tr")
        self.assertEqual(rows["title_mentions_topic"]["topic_words_found"], ["anahtar", "kelime"])

    def test_alt_text(self):
        body = ('![](a.png) ![chart of traffic](b.png) <img src="c.png"> <img src=\'d.png\' alt=\'Team photo\'> '
                '<img src="e.png" alt="">')
        row = scores.alt_text_checks(body)
        self.assertEqual((row["status"], row["images"], row["missing"], row["empty"]), ("review", 5, 1, 2))
        ok = scores.alt_text_checks("![ok](a.png)")
        self.assertEqual((ok["status"], ok["images"]), ("pass", 1))
        self.assertEqual(scores.alt_text_checks("No pictures here.")["status"], "not_applicable")


class TopicCoverageTests(SimpleTestCase):
    A = ("Keyword research tools help marketers discover keyword opportunities. "
         "Backlink analysis supports keyword strategy.")
    B = "Backlink analysis and keyword research guide marketers. Content strategy drives traffic."

    def test_recurring_terms_are_compared_with_the_draft(self):
        result = scores.topic_coverage("We explain keyword research and backlink analysis.", [self.A, self.B], "en")
        self.assertEqual([row["term"] for row in result["terms"]],
                         ["keyword", "analysis", "backlink", "marketers", "research", "strategy"])
        self.assertEqual((result["value"], result["covered"], result["compared"]), (66.7, 4, 6))
        self.assertEqual(result["missing"], ["marketers", "strategy"])
        self.assertEqual(result["sources"], 2)
        self.assertIn("not_a_ranking_signal", result["scope"])

    def test_turkish_terms_match_by_five_letter_stem(self):
        a = "Anahtar kelime araştırması ile rakip analizi yapılır. Anahtar kelimeler önemlidir."
        b = "Rakip analizi ve anahtar kelime stratejisi önemlidir."
        result = scores.topic_coverage("Anahtar kelimelerle rakip analizini inceleyin.", [a, b], "tr")
        self.assertEqual((result["value"], result["compared"]), (80.0, 5))
        self.assertEqual(result["missing"], ["önemlidir"])

    def test_single_source_needs_repeated_terms(self):
        text = "Pricing plans and billing. Pricing plans, billing and refund. Pricing."
        result = scores.topic_coverage("Pricing and plans", [text], "en")
        self.assertEqual([row["term"] for row in result["terms"]], ["pricing", "billing", "plans"])
        self.assertEqual(result["value"], 66.7)

    def test_not_scored_states(self):
        self.assertEqual(scores.topic_coverage("draft", [], "en")["state"], "no_sources")
        self.assertEqual(scores.topic_coverage("draft", ["   ", 7], "en")["state"], "no_sources")
        self.assertEqual(scores.topic_coverage("draft", ["one two"], "en")["state"], "not_enough_terms")
        self.assertEqual(scores.topic_coverage("draft", [self.A], "de")["state"], "unsupported_language")


class SubscoreBundleTests(SimpleTestCase):
    def test_bundle_keeps_scores_separate_with_no_total(self):
        bundle = scores.content_subscores(title="Best keyword tools for small teams", meta_description="",
            body="Keyword research tools help teams. " * 10, language="en", topic="Keyword tools",
            source_excerpts=[TopicCoverageTests.A, TopicCoverageTests.B])
        self.assertEqual(bundle["method"], "content-subscores-v1")
        self.assertIsNone(bundle["combined_score"])
        self.assertEqual({"readability", "topic_coverage", "title_meta", "images"} <= set(bundle), True)
        self.assertEqual(bundle["readability"]["state"], "scored")
        self.assertEqual(bundle["topic_coverage"]["state"], "scored")
        self.assertIn("not_a_ranking_prediction", bundle["interpretation"])


@override_settings(STORAGES=TEST_STORAGES, ARTIFACT_ALLOWED_CONTENT_TYPES=frozenset({"application/json"}), DEBUG=True,
    CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache", "LOCATION": "content-score-fixtures"}})
class ContentScoresApiTests(TransactionTestCase):
    BODY = ("Review the service page with the people who run it every day. Check each detail against real records. "
            "Ask customers which questions they still have after reading. Keep the answers short and clear for readers. "
            "![](https://research-project.example.invalid/team.png)")

    def setUp(self):
        from .test_content import ContentTests
        ContentTests.setUp(self)
        from .content import record_content
        self.row = record_content(project=self.project, actor=self.owner, **{**self.fields, "body": self.BODY,
            "title": "Review useful service evidence with the owners", "meta_description": ""})
        self.scores_path = (f"/api/organizations/{self.org.pk}/projects/{self.project.pk}"
                            f"/content/revisions/{self.row.pk}/scores/")

    def test_member_reads_separate_scores_and_coverage_needs_the_manager_readback(self):
        owner = Client(); owner.force_login(self.owner)
        response = owner.get(self.scores_path)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn("no-store", response["Cache-Control"])
        data = response.json()
        self.research.refresh_from_db()
        excerpt = self.research.output["sources"][0]["excerpt"]
        expected = scores.content_subscores(title=self.row.title, body=self.BODY, meta_description="", language="en",
            topic=self.research.input_snapshot["topic"], source_excerpts=[excerpt])
        self.assertEqual(data["scores"], expected)
        self.assertEqual((data["source_access"], data["scores"]["topic_coverage"]["sources"]), ("read", 1))
        self.assertIsNone(data["scores"]["combined_score"])
        self.assertEqual(data["scores"]["readability"]["state"], "scored")
        self.assertEqual(data["scores"]["images"]["missing"] + data["scores"]["images"]["empty"], 1)
        self.assertIn({"id": "meta_present", "status": "fail"}, data["scores"]["title_meta"])
        self.assertEqual(data["methodology"]["ranking"], "heuristic_checks_no_ranking_guarantee")
        self.assertNotIn(excerpt, response.content.decode())
        self.assertNotIn(self.brief.artifact_key, response.content.decode())
        self.assertEqual(owner.post(self.scores_path).status_code, 405)
        viewer = Client(); viewer.force_login(self.viewer)
        seen = viewer.get(self.scores_path).json()
        self.assertEqual(seen["source_access"], "source_access_requires_manager")
        self.assertEqual(seen["scores"]["topic_coverage"],
                         {"id": "topic_coverage", "language": "en", "state": "source_access_requires_manager",
                          "value": None, "terms": []})
        self.assertEqual({key: seen["scores"][key] for key in ("readability", "title_meta", "images")},
                         {key: expected[key] for key in ("readability", "title_meta", "images")})
        with patch("jobs.content_scores_api.research_authority_source", side_effect=PermissionDenied):
            changed = owner.get(self.scores_path)
        self.assertEqual(changed.status_code, 200)
        self.assertEqual(changed.json()["source_access"], "sources_changed_or_unavailable")
        self.assertEqual({key: changed.json()["scores"][key] for key in ("readability", "title_meta", "images")},
                         {key: expected[key] for key in ("readability", "title_meta", "images")})

    def test_scores_stay_inside_the_project(self):
        outsider = Client(); outsider.force_login(self.other)
        self.assertEqual(outsider.get(self.scores_path).status_code, 404)
        org = create_organization(user=self.other, name="Foreign scores")
        project = create_project(organization=org, user=self.other, name="Foreign scores project",
                                 canonical_origin="https://foreign-scores.example.invalid")
        foreign = f"/api/organizations/{org.pk}/projects/{project.pk}/content/revisions/{self.row.pk}/scores/"
        self.assertEqual(outsider.get(foreign).status_code, 404)
        owner = Client(); owner.force_login(self.owner)
        self.assertEqual(owner.get(foreign).status_code, 404)
        self.assertEqual(owner.get(self.scores_path + "?language=tr").status_code, 400)
