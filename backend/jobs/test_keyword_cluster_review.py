from django.core.exceptions import PermissionDenied, ValidationError
from django.test import SimpleTestCase, TransactionTestCase
from django.utils import timezone

from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from .keyword_cluster_review import (INTENTS, check_review, current_sources, record_review, review_cluster,
                                     review_joins)
from .keyword_cluster_review_models import KeywordClusterReview, review_digest
from .keyword_clusters import find_cluster, project_keyword_clusters
from . import test_keyword_clusters as cluster_fixtures  # a module import, so its test classes do not run twice
from .test_keyword_clusters import pages

SOURCES = {"members": ["running shoes", "best running shoes", "Trail Shoes"]}


def answer(name="Running shoes", intents=("commercial",), roles=()):
    return {"name": name, "intents": list(intents), "roles": [{"keyword": k, "role": r} for k, r in roles]}


class KeywordClusterReviewCheckTests(SimpleTestCase):
    def test_name_intents_and_roles_are_checked_against_the_listed_members(self):
        self.assertEqual(INTENTS, ("informational", "commercial", "navigational", "transactional", "local"))
        fields, dropped = check_review(SOURCES, answer(
            name="  Running   shoes\nbuying guide ",
            intents=["transactional", "informational", "transactional", "mixed", "unknown", 3, "shopping"],
            roles=[("BEST running shoes ", "subpage"), ("running shoes", "pillar"), ("trail shoes", "pillar"),
                   ("running shoes", "subpage"), ("hiking boots", "subpage"), (4, "pillar"),
                   ("Trail Shoes", "hub")]), "en")
        self.assertEqual(fields, {"name": "Running shoes buying guide", "intents": ["informational", "transactional"],
                                  "roles": [{"keyword": "running shoes", "role": "pillar"},
                                            {"keyword": "best running shoes", "role": "subpage"}]})
        self.assertEqual(dropped, {"unknown_intent": 4, "duplicate_intent": 1, "second_pillar": 1,
                                   "duplicate_keyword": 1, "unknown_keyword": 2, "unknown_role": 1})
        fields, dropped = check_review(SOURCES, answer(name="Koşu ayakkabıları", roles=[]), "tr")
        self.assertEqual((fields["roles"], dropped), ([], {}))
        for name in ("https://evil.example/x", "Visit www.example.com", "Mail sales@example.com", "= SUM(A1)",
                     "# Heading", "   ", "x" * 81, 5, None):
            with self.assertRaises(ValidationError, msg=name):
                check_review(SOURCES, answer(name=name), "en")
        for bad in ({"name": "N", "intents": ["local"]}, {**answer(), "extra": 1}, {**answer(), "intents": "local"},
                    {**answer(), "intents": ["local"] * 11}, {**answer(), "roles": [["running shoes", "pillar"]]},
                    {**answer(), "roles": [{"keyword": "running shoes", "role": "pillar", "why": "x"}]},
                    {**answer(), "roles": [{"keyword": "running shoes", "role": "subpage"}] * 61},
                    answer(intents=["mixed", "unknown"]), answer(intents=[]), "not a dict"):
            with self.assertRaises(ValidationError, msg=bad):
                check_review(SOURCES, bad, "en")
        with self.assertRaises(ValidationError):
            check_review(SOURCES, answer(), "de")


class KeywordClusterReviewTests(TransactionTestCase):
    setUp = cluster_fixtures.KeywordClusterApiTests.setUp
    user = cluster_fixtures.KeywordClusterApiTests.user
    collect = cluster_fixtures.KeywordClusterApiTests.collect

    def member(self, email, role):
        user = self.user(email)
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        return user

    def cluster(self, project=None, min_shared=3):
        """The current shoes cluster (its id is the hash of the market and the hub "best running shoes")."""
        project = project or self.project
        sources = current_sources(project, self.cluster_id, min_shared)
        return sources, find_cluster(project, self.cluster_id, min_shared)[1]

    def review(self, review, decision, actor=None, **changes):
        values = {"project": self.project, "actor": actor or self.owner, "review_id": review.pk,
                  "decision": decision, "review_sha256": review.review_sha256}
        values.update(changes)
        return review_cluster(**values)

    def setUp_cluster(self):
        self.collect(self.project, self.owner, "running shoes", pages(1, 2, 3, 4))
        self.collect(self.project, self.owner, "best running shoes", pages(1, 2, 3, 5))
        self.cluster_id = project_keyword_clusters(self.project)["markets"][0]["clusters"][0]["cluster_id"]

    def test_a_checked_draft_is_shown_only_after_an_owner_or_admin_approves_it_and_while_its_members_match(self):
        self.setUp_cluster()
        sources, cluster = self.cluster()
        self.assertEqual((sources["hub"], sources["members"], sources["members_total"], sources["min_shared"]),
                         ("best running shoes", ["best running shoes", "running shoes"], 2, 3))
        self.assertFalse(any("example.com" in str(value) for value in sources.values()))  # no SERP URL is shown
        draft = record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="en",
                              sources=sources, output=answer(name="Running shoe buying", intents=["commercial", "local"],
                                                             roles=[("running shoes", "pillar"), ("x", "subpage")]))
        self.assertEqual((draft.state, draft.name, draft.intents, draft.roles, draft.dropped, draft.sources),
                         ("drafted", "Running shoe buying", ["commercial", "local"],
                          [{"keyword": "running shoes", "role": "pillar"}], {"unknown_keyword": 1}, sources))
        self.assertFalse(review_joins(draft, cluster, 3))  # a draft is never shown
        with self.assertRaises(ValidationError):  # one open review per cluster and language
            record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="en",
                          output=answer())
        for bad in ({"cluster_id": "f" * 16}, {"cluster_id": "BAD"}, {"min_shared": 11}, {"min_shared": "3"},
                    {"sources": {**sources, "members": ["running shoes"]}}):
            values = {"project": self.project, "cluster_id": self.cluster_id, "min_shared": 3, "language": "tr",
                      "output": answer(), **bad}
            with self.assertRaises(ValidationError, msg=bad):
                record_review(**values)
        # Roles and tenancy: only an owner or admin of this project decides; another project's id never says which.
        viewer = self.member("cluster-review-viewer@example.com", MembershipRole.VIEWER)
        member = self.member("cluster-review-member@example.com", MembershipRole.MEMBER)
        admin = self.member("cluster-review-admin@example.com", MembershipRole.ADMIN)
        stranger = self.user("cluster-review-stranger@example.com")
        foreign = create_project(organization=create_organization(user=stranger, name="Cluster review stranger org"),
                                 user=stranger, name="Stranger", canonical_origin="https://stranger.example.com")
        for actor in (viewer, member, stranger):
            with self.assertRaises(PermissionDenied, msg=actor.email):
                self.review(draft, "approve", actor=actor)
        with self.assertRaises(PermissionDenied):
            review_cluster(project=foreign, actor=stranger, review_id=draft.pk, decision="approve",
                           review_sha256=draft.review_sha256)
        for bad in ({"review_sha256": "0" * 64}, {"decision": "publish"}, {"review_id": str(draft.pk)}):
            with self.assertRaises(ValidationError, msg=bad):
                self.review(draft, bad.pop("decision", "approve"), **bad)
        approved = self.review(draft, "approve", actor=admin)
        self.assertEqual((approved.state, approved.reviewed_by_id), ("approved", admin.pk))
        self.assertEqual(self.review(draft, "approve").reviewed_by_id, admin.pk)  # a double click changes nothing
        with self.assertRaises(ValidationError):
            self.review(draft, "reject")
        approved.name = "Changed after approval"
        with self.assertRaises(ValidationError):
            approved.save()
        approved.refresh_from_db()
        self.assertTrue(review_joins(approved, cluster, 3))
        self.assertFalse(review_joins(approved, cluster, 2))  # another shared-URL count is another grouping
        # A row changed behind the guard (even with a matching digest) is never shown.
        KeywordClusterReview.objects.filter(pk=approved.pk).update(
            name="Visit https://evil.example", review_sha256=review_digest(
                approved.cluster_id, approved.members_sha256, 3, "en", "Visit https://evil.example",
                approved.intents, approved.roles))
        approved.refresh_from_db()
        self.assertFalse(review_joins(approved, cluster, 3))
        KeywordClusterReview.objects.filter(pk=approved.pk).update(name=draft.name, review_sha256=draft.review_sha256)
        approved.refresh_from_db()
        # A new keyword joins the cluster: same id and hub, other members, so the approved name is stale.
        self.collect(self.project, self.owner, "running shoes sale", pages(1, 2, 3, 6))
        changed_sources, changed = self.cluster()
        self.assertEqual((changed["cluster_id"], changed["size"]), (self.cluster_id, 3))
        self.assertNotEqual(changed["members_sha256"], cluster["members_sha256"])
        self.assertFalse(review_joins(approved, changed, 3))
        with self.assertRaises(ValidationError):  # the job's sources no longer match the cluster
            record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="tr",
                          sources=sources, output=answer())
        # Withdrawing frees the language; a draft of the old membership cannot be approved after another change.
        withdrawn = self.review(approved, "withdraw")
        self.assertEqual((withdrawn.state, withdrawn.withdrawn_by_id, withdrawn.reviewed_by_id),
                         ("withdrawn", self.owner.pk, admin.pk))
        again = record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="en",
                              sources=changed_sources, output=answer(name="Running shoes"))
        self.collect(self.project, self.owner, "cheap running shoes", pages(1, 2, 3, 7))
        with self.assertRaisesMessage(ValidationError, "draft it again"):
            self.review(again, "approve")
        self.assertEqual(self.review(again, "reject").state, "rejected")  # rejecting a stale draft still works
        turkish = record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3, language="tr",
                                output=answer(name="Koşu ayakkabıları", intents=["informational"]))
        self.assertTrue(review_joins(self.review(turkish, "approve"), self.cluster()[1], 3))
        with self.assertRaises(ValidationError):  # another project has no such cluster
            current_sources(foreign, self.cluster_id, 3)

    def test_cluster_reviews_are_exported_and_erased_with_their_own_organization_only(self):
        from tenancy.customer_export import project_customer_rows
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        self.setUp_cluster()
        mine = self.review(record_review(project=self.project, cluster_id=self.cluster_id, min_shared=3,
                                         language="en", output=answer()), "approve")
        stranger = self.user("cluster-review-erasure@example.com")
        other = create_project(organization=create_organization(user=stranger, name="Cluster erasure org"),
                               user=stranger, name="Erasure", canonical_origin="https://erasure.example.com")
        self.collect(other, stranger, "running shoes", pages(1, 2, 3, 4))
        self.collect(other, stranger, "best running shoes", pages(1, 2, 3, 5))
        theirs = record_review(project=other, cluster_id=self.cluster_id, min_shared=3, language="tr",
                               output=answer(name="Koşu"))
        exported = project_customer_rows(organization=self.organization, actor=self.owner,
                                         model_label="jobs.KeywordClusterReview", after_id=0,
                                         through_id=max(mine.pk, theirs.pk))
        self.assertEqual([row["id"] for row in exported["rows"]], [mine.pk])
        row = exported["rows"][0]
        self.assertEqual((row["cluster_id"], row["state"], row["name"], row["sources"], row["reviewed_by_id"]),
                         (self.cluster_id, "approved", mine.name, mine.sources, self.owner.pk))
        Organization.objects.filter(pk=self.organization.pk).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(KeywordClusterReview.objects.filter(pk=mine.pk).exists())
        self.assertTrue(KeywordClusterReview.objects.filter(pk=theirs.pk).exists())
