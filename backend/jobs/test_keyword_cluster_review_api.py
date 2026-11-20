import json
from unittest.mock import patch

from django.core.cache import cache
from django.test import Client, TransactionTestCase, override_settings

from config.test_foundations import TEST_STORAGES
from tenancy.models import MembershipRole
from tenancy.services import create_organization, create_project

from .keyword_cluster_review import record_review, review_cluster
from .keyword_cluster_review_job import HANDLER
from .keyword_cluster_review_models import KeywordClusterReview
from .models import JobRun
from .usage import UsageLimitError
from . import test_keyword_cluster_review_job as job_fixtures  # module imports, so their test classes do not run twice
from . import test_keyword_clusters as cluster_fixtures
from .test_keyword_clusters import pages

answer = job_fixtures.answer


@override_settings(STORAGES=TEST_STORAGES, CACHES={"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}})
class KeywordClusterReviewApiTests(TransactionTestCase):
    # The queue budget (`ai_text_request`) is 10/h/user and 30/h/ip, shared by every client of a test.
    setUp_job = job_fixtures.KeywordClusterReviewJobTests.setUp  # shoes cluster, models, dispatch patched
    setUp_clusters = job_fixtures.KeywordClusterReviewJobTests.setUp_clusters
    setUp_cluster = job_fixtures.KeywordClusterReviewJobTests.setUp_cluster
    user = job_fixtures.KeywordClusterReviewJobTests.user
    collect = job_fixtures.KeywordClusterReviewJobTests.collect
    member = job_fixtures.KeywordClusterReviewJobTests.member
    client_for = cluster_fixtures.KeywordClusterApiTests.client_for

    def setUp(self):
        cache.clear()
        self.setUp_job()

    @property
    def reviews(self):
        return f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/keyword-cluster-reviews/"

    def post(self, client, body, path=None):
        cookie = client.cookies.get("csrftoken")
        return client.post(path or self.reviews, data=json.dumps(body), content_type="application/json",
                           HTTP_X_CSRFTOKEN=cookie.value if cookie else "")

    def queue(self, client, key, **changes):
        return self.post(client, {"idempotency_key": key, **self.data, **changes})

    def decide(self, client, review_id, decision, review_sha256):
        return self.post(client, {"decision": decision, "review_sha256": review_sha256},
                         f"{self.reviews}{review_id}/review/")

    def joined(self, client, query=""):
        clusters = client.get(self.url + query).json()["markets"][0]["clusters"]
        return next(cluster for cluster in clusters if cluster["cluster_id"] == self.cluster_id)["ai_reviews"]

    def test_members_read_and_draft_owners_and_admins_review_and_tenants_and_budgets_stay_apart(self):
        stranger_user = self.user("cluster-api-stranger@example.com")
        foreign = create_project(organization=create_organization(user=stranger_user, name="Cluster API stranger"),
                                 user=stranger_user, name="Stranger", canonical_origin="https://stranger.example.com")
        self.collect(foreign, stranger_user, "running shoes", pages(1, 2, 3, 4))
        self.collect(foreign, stranger_user, "best running shoes", pages(1, 2, 3, 5))
        theirs = record_review(project=foreign, cluster_id=self.cluster_id, min_shared=3, language="en",
                               output=answer(name="Their shoes"))  # the same cluster id in another project
        theirs = review_cluster(project=foreign, actor=stranger_user, review_id=theirs.pk, decision="approve",
                                review_sha256=theirs.review_sha256)
        stranger = self.client_for(stranger_user)
        viewer = self.client_for(self.member("cluster-api-viewer@example.com", MembershipRole.VIEWER))
        member = self.client_for(self.member("cluster-api-member@example.com", MembershipRole.MEMBER))
        admin = self.client_for(self.member("cluster-api-admin@example.com", MembershipRole.ADMIN))
        owner = self.client_for(self.owner)
        foreign_path = f"{self.reviews}{theirs.pk}/review/"
        # Anonymous 401 and non-member 404 on every route; viewers read only, members read and draft but never review.
        self.assertEqual(Client().get(self.reviews).status_code, 401)
        for path in (self.reviews, foreign_path):
            self.assertEqual(Client().post(path, data="{}", content_type="application/json").status_code, 401)
            self.assertEqual(self.post(stranger, {}, path).status_code, 404)
        self.assertEqual(stranger.get(self.reviews).status_code, 404)
        listed = viewer.get(self.reviews).json()
        self.assertEqual((listed["reviews"], listed["drafts"], listed["can_draft"], listed["can_review"]),
                         ([], [], False, False))  # the other project's approved review is not listed
        listed = member.get(self.reviews).json()
        self.assertEqual((listed["can_draft"], listed["can_review"]), (True, False))
        self.assertEqual(owner.get(self.reviews).json()["can_review"], True)
        self.assertEqual(self.queue(viewer, "cluster-api-role").status_code, 403)
        for client in (viewer, member):
            self.assertEqual(self.decide(client, theirs.pk, "approve", theirs.review_sha256).status_code, 403)
        # Bad bodies, an unknown cluster and a text-only model are refused unqueued (409, never a 500).
        for number, bad in enumerate(({"cluster_id": "f" * 16}, {"cluster_id": "BAD"}, {"min_shared": "3"},
                                      {"min_shared": 11}, {"language": "de"}, {"language": ["en"]},
                                      {"model_id": self.text_model.pk}, {"ai_processing_permission": False},
                                      {"max_cost_usd": 5}, {"extra": 1}, {"idempotency_key": 5},
                                      {"idempotency_key": "k" * 65}, {"idempotency_key": "a\u0000b"})):
            client = owner if number % 2 else admin  # each user stays inside its 10/h queue budget
            self.assertEqual(self.queue(client, f"cluster-api-bad-{number}", **bad).status_code, 409, bad)
        self.assertFalse(JobRun.objects.filter(handler=HANDLER).exists())
        # A member queues (D435); the same key replays the same job; a second draft of that cluster and language waits.
        accepted = self.queue(member, "cluster-api-1")
        self.assertEqual(accepted.status_code, 202)
        draft = accepted.json()["draft"]
        self.assertEqual((draft["cluster_id"], draft["min_shared"], draft["language"], draft["status"],
                          draft["requested_by"], draft["review_id"]), (self.cluster_id, 3, "en", "queued", "you", None))
        self.assertEqual(self.queue(member, "cluster-api-1").json()["draft"]["id"], draft["id"])
        running = self.queue(owner, "cluster-api-2")
        self.assertEqual((running.status_code, running.json()["errors"][0]["code"]), (409, "cluster_review_in_flight"))
        self.assertIn("already running", running.json()["errors"][0]["message"])
        # Billing loss reads like a foreign cluster (404); an exhausted AI allowance is 429; nothing else is queued.
        with patch("jobs.keyword_cluster_review_job.require_billable_access", side_effect=UsageLimitError("no")):
            self.assertEqual(self.queue(owner, "cluster-api-3", language="tr").status_code, 404)
        with patch("jobs.usage.reserve_usage", side_effect=UsageLimitError("no", category="ai_allowance_unavailable")):
            limited = self.queue(owner, "cluster-api-4", language="tr")
        self.assertEqual((limited.status_code, limited.json()["errors"][0]["code"]), (429, "ai_allowance_unavailable"))
        self.assertEqual(list(JobRun.objects.filter(handler=HANDLER).values_list("pk", flat=True)), [draft["id"]])
        # Every member sees the draft job without its model, account, budget or prompt.
        seen = viewer.get(self.reviews)
        self.assertEqual([(row["id"], row["requested_by"]) for row in seen.json()["drafts"]],
                         [(draft["id"], "another_member")])
        for private in ("model_id", "account_id", "max_cost_usd", "Cluster (JSON)", "Their shoes"):
            self.assertNotIn(private, seen.content.decode())
        # Another project's approved review neither joins our cluster nor is found on review; it stays unchanged.
        self.assertEqual(self.joined(viewer), [])
        self.assertEqual(self.decide(owner, theirs.pk, "withdraw", theirs.review_sha256).status_code, 404)
        self.assertEqual(KeywordClusterReview.objects.get(pk=theirs.pk).state, "approved")
        with patch("jobs.keyword_cluster_review_api.ratelimit.consume", return_value=False):
            self.assertEqual(self.queue(owner, "cluster-api-5", language="tr").status_code, 429)
            self.assertEqual(self.decide(owner, theirs.pk, "approve", "0" * 64).status_code, 429)

    def test_a_listed_draft_is_reviewed_only_as_shown_and_joins_its_cluster_only_while_its_keywords_match(self):
        viewer = self.client_for(self.member("cluster-review-viewer@example.com", MembershipRole.VIEWER))
        member = self.client_for(self.member("cluster-review-member@example.com", MembershipRole.MEMBER))
        admin = self.client_for(self.member("cluster-review-admin@example.com", MembershipRole.ADMIN))
        owner = self.client_for(self.owner)
        english = record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="en",
                                output=answer(name="Running shoe buying", intents=["commercial"],
                                              roles=[("running shoes", "pillar"), ("x", "subpage")]))
        turkish = record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="tr",
                                output=answer(name="Koşu ayakkabısı", intents=["informational"]))
        rows = viewer.get(self.reviews).json()["reviews"]
        self.assertEqual([row["id"] for row in rows], [turkish.pk, english.pk])
        row = rows[1]
        self.assertEqual((row["state"], row["label"], row["name"], row["intents"], row["roles"], row["dropped"],
                          row["hub"], row["members"], row["min_shared"], row["review_sha256"], row["cluster_current"],
                          row["reviewed_by"]),
                         ("drafted", "ai_drafted", "Running shoe buying", ["commercial"],
                          [{"keyword": "running shoes", "role": "pillar"}], {"unknown_keyword": 1},
                          "best running shoes", ["best running shoes", "running shoes"], 3, english.review_sha256,
                          True, None))
        # An open review takes its language's slot, so a new draft is refused before anyone pays for it.
        taken = self.queue(owner, "cluster-review-1")
        self.assertEqual((taken.status_code, taken.json()["errors"][0]["code"]), (409, "cluster_review_open"))
        # Only the exact shown draft can be reviewed; wrong-typed or unknown decisions are 409, never a 500.
        for decision, digest in (("approve", "0" * 64), ("publish", english.review_sha256),
                                 (["approve"], english.review_sha256), ({"a": 1}, english.review_sha256),
                                 ("approve", 5), ("withdraw", english.review_sha256)):
            self.assertEqual(self.decide(admin, english.pk, decision, digest).status_code, 409, decision)
        self.assertEqual(self.post(admin, {"decision": "approve", "review_sha256": english.review_sha256, "extra": 1},
                                   f"{self.reviews}{english.pk}/review/").status_code, 409)
        self.assertEqual(self.decide(member, english.pk, "approve", english.review_sha256).status_code, 403)
        self.assertEqual(self.joined(viewer), [])  # a draft is never shown beside the cluster
        approved = self.decide(admin, english.pk, "approve", english.review_sha256)
        self.assertEqual(approved.status_code, 200)
        self.assertEqual((approved.json()["review"]["state"], approved.json()["review"]["reviewed_by"]),
                         ("approved", "you"))
        replay = self.decide(admin, english.pk, "approve", english.review_sha256)  # a double click
        self.assertEqual((replay.status_code, replay.json()["review"]["state"]), (200, "approved"))
        # The approved name joins the cluster beside its hub, labelled AI-drafted, only at its shared-URL count.
        self.assertEqual(self.joined(viewer), [{
            "review_id": english.pk, "label": "ai_drafted", "state": "approved", "language": "en",
            "name": "Running shoe buying", "intents": ["commercial"],
            "roles": [{"keyword": "running shoes", "role": "pillar"}],
            "reviewed_at": KeywordClusterReview.objects.get(pk=english.pk).reviewed_at.isoformat()}])
        clusters = viewer.get(self.url).json()["markets"][0]["clusters"]
        self.assertEqual(clusters[0]["hub"], {"keyword": "best running shoes"})  # the deterministic label stays
        self.assertEqual(self.joined(viewer, "?min_shared=2"), [])
        rejected = self.decide(owner, english.pk, "reject", english.review_sha256)
        self.assertEqual((rejected.status_code, rejected.json()["errors"][0]["message"]),
                         (409, "This cluster review was already reviewed."))
        # The cluster's keywords change: the name leaves the cluster, the list marks it stale, and it stays withdrawable.
        self.collect(self.project, self.owner, "running shoes sale", pages(1, 2, 3, 6))
        self.assertEqual(self.joined(viewer), [])
        self.assertEqual([row["cluster_current"] for row in viewer.get(self.reviews).json()["reviews"]], [False, False])
        stale = self.decide(owner, turkish.pk, "approve", turkish.review_sha256)
        self.assertEqual((stale.status_code, stale.json()["errors"][0]["message"]),
                         (409, "The cluster's keywords changed since this draft; draft it again."))
        self.assertEqual(self.decide(owner, turkish.pk, "reject", turkish.review_sha256).json()["review"]["state"],
                         "rejected")
        withdrawn = self.decide(owner, english.pk, "withdraw", english.review_sha256).json()["review"]
        self.assertEqual((withdrawn["state"], withdrawn["reviewed_by"], withdrawn["withdrawn_by"]),
                         ("withdrawn", "another_member", "you"))
        rows = viewer.get(self.reviews).json()["reviews"]
        self.assertEqual([(row["state"], row["cluster_current"]) for row in rows],
                         [("rejected", None), ("withdrawn", None)])
        self.assertEqual(self.queue(member, "cluster-review-2").status_code, 202)  # the slot is free again
