import json
from io import BytesIO
from types import SimpleNamespace
from zipfile import ZipFile

from allauth.account.models import EmailAddress
from cryptography.fernet import Fernet
from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.test import Client, SimpleTestCase, TransactionTestCase, override_settings
from django.utils import timezone

from tenancy.models import MembershipRole, Organization, OrganizationMembership
from tenancy.services import create_organization, create_project

from . import test_dataforseo_profiles as profiles
from . import test_traffic_estimate as traffic_fixtures
from .backlink_broken import (FINDING_DETECTOR, METHOD, broken_backlink_evidence_current, broken_backlink_finding_current,
                              broken_candidates, crawl_state,
                              finding_evidence, flagged_targets, is_flagged, record_broken_backlink_findings)
from .findings import review_finding
from .models import CrawlPageSnapshot, CrawlRun, Finding, JobRun, JobStatus
from .test_backlink_changes import BacklinkChangesApiTests


def page(status=200, **fields):
    return SimpleNamespace(status_code=status, error_category=fields.get("error_category", ""),
                           reused_from_id=fields.get("reused_from_id"), final_url=fields.get("final_url", ""),
                           requested_url=fields.get("requested_url", "https://x.example.com/a"),
                           redirect_chain=fields.get("redirect_chain", []))


class BacklinkBrokenUnitTests(SimpleTestCase):
    def test_flagged_needs_the_provider_flag_or_a_stored_error_status(self):
        self.assertTrue(is_flagged({"provider_is_broken": True}))
        self.assertTrue(is_flagged({"target_status_code": 404}))
        self.assertTrue(is_flagged({"target_status_code": 500, "provider_is_broken": False}))
        for row in ({}, {"provider_is_broken": None}, {"provider_is_broken": False, "target_status_code": 200},
                    {"target_status_code": 301}, {"target_status_code": True}, {"target_status_code": "404"}):
            self.assertFalse(is_flagged(row), row)

    def test_crawl_state_reads_only_a_clean_final_status(self):
        cases = [(None, "not_in_crawl"), (page(404), "candidate_crawl_confirmed"), (page(410), "candidate_crawl_confirmed"),
                 (page(503), "candidate_crawl_confirmed"), (page(200), "provider_stale"), (page(204), "provider_stale"),
                 (page(200, final_url="https://x.example.com/b"), "provider_stale"),
                 (page(404, error_category="timeout"), "crawl_inconclusive"), (page(None), "crawl_inconclusive"),
                 (page(304), "crawl_inconclusive"), (page(301), "crawl_inconclusive"), (page(100), "crawl_inconclusive"),
                 (page(404, reused_from_id=5), "crawl_inconclusive"), (page(200, reused_from_id=5), "crawl_inconclusive")]
        for stored, state in cases:
            self.assertEqual(crawl_state(stored), state, vars(stored) if stored else None)

    def test_targets_group_by_url_and_keep_bounded_evidence(self):
        rows = [
            {"url_from": f"https://h{i}.example.org/p", "referring_host": f"h{i}.example.org", "url_to": "https://x.example.com/a",
             "provider_is_broken": True, "target_status_code": 404, "last_seen": "2026-01-0%d" % (i + 1)} for i in range(5)
        ] + [
            {"url_from": "https://z.example.org/p", "referring_host": "z.example.org", "url_to": "https://x.example.com/b",
             "provider_is_broken": None, "target_status_code": 500},
            {"url_from": "https://y.example.org/p", "referring_host": "y.example.org", "url_to": "https://x.example.com/c",
             "provider_is_broken": False, "target_status_code": 200},
            {"url_from": "https://w.example.org/p", "referring_host": "w.example.org", "url_to": None, "provider_is_broken": True},
        ]
        targets, without = flagged_targets(rows)
        self.assertEqual(without, 1)
        self.assertEqual([item["url"] for item in targets], ["https://x.example.com/a", "https://x.example.com/b"])
        first = targets[0]
        self.assertEqual((first["flagged_links"], first["referring_hosts"], first["provider_marked_broken"],
                          first["provider_target_status_codes"]), (5, 5, True, [404]))
        self.assertEqual(len(first["sample_links"]), 3)
        self.assertFalse(targets[1]["provider_marked_broken"])

    def test_states_candidates_and_never_a_live_reading_without_crawl_evidence(self):
        def row(path, **flags):
            return {"url_from": "https://a.example.org" + path, "referring_host": "a.example.org",
                    "url_to": "https://x.example.com" + path, "provider_is_broken": True, **flags}

        output = {"rows": [row("/gone"), row("/moved"), row("/slow"), row("/outside"), row("/fine", provider_is_broken=False)]}
        run = SimpleNamespace(pk=1)
        pages = {"https://x.example.com/gone": page(404, requested_url="https://x.example.com/gone"),
                 "https://x.example.com/moved": page(200, requested_url="https://x.example.com/moved",
                                                     final_url="https://x.example.com/new",
                                                     redirect_chain=[{"url": "https://x.example.com/new", "status": 301}]),
                 "https://x.example.com/slow": page(None, error_category="timeout")}
        body = broken_candidates(output, run=run, pages=pages)
        self.assertEqual(body["method"], METHOD)
        self.assertEqual({item["url"].rsplit("/", 1)[1]: item["state"] for item in body["rows"]},
                         {"gone": "candidate_crawl_confirmed", "moved": "provider_stale", "slow": "crawl_inconclusive",
                          "outside": "not_in_crawl"})
        self.assertEqual(body["counts"], {"rows": 5, "flagged_targets": 4, "candidates": 1,
                                          "flagged_rows_without_target_url": 0, "candidate_crawl_confirmed": 1,
                                          "provider_stale": 1, "crawl_inconclusive": 1, "not_in_crawl": 1,
                                          "no_completed_crawl": 0})
        by_name = {item["url"].rsplit("/", 1)[1]: item for item in body["rows"]}
        self.assertEqual((by_name["gone"]["candidate"], by_name["gone"]["suggested_action"]), (True, "redirect_or_restore"))
        self.assertTrue(by_name["moved"]["crawl_redirected_to_live"])
        for name in ("moved", "slow", "outside"):
            self.assertEqual((by_name[name]["candidate"], by_name[name]["suggested_action"]), (False, None), name)
        self.assertEqual(by_name["outside"]["crawl_status_code"], None)
        empty = broken_candidates(output, run=None)
        self.assertEqual(empty["counts"]["no_completed_crawl"], 4)
        self.assertEqual(empty["counts"]["candidates"], 0)
        self.assertEqual({item["state"] for item in empty["rows"]}, {"no_completed_crawl"})
        self.assertEqual(broken_candidates({"rows": []}, run=run)["rows"], [])


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkBrokenApiTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job
    snapshot = BacklinkChangesApiTests.snapshot
    client_for = BacklinkChangesApiTests.client_for

    def crawl(self, project, *, actor=None, completed=True, pages=()):
        job = JobRun.objects.create(organization=project.organization, project=project, actor=actor or self.owner,
            handler="crawl_site", input_snapshot={"seeds": [project.canonical_origin + "/"], "page_limit": 5},
            config_snapshot={"host_delay_seconds": 1}, method_version="crawl-http-v1")
        job.status = JobStatus.RUNNING
        job.save(update_fields=["status"])
        run = CrawlRun.objects.create(job=job, organization=project.organization, project=project, page_limit=5,
                                      pages_attempted=0, pages_observed=0, discovery={})
        for url, fields in pages:
            CrawlPageSnapshot.objects.create(crawl_run=run, project=project, requested_url=url, **fields)
        if completed:
            run.pages_attempted = run.pages_observed = run.pages.count()
            run.completed_at = timezone.now()
            run.save(update_fields=["pages_attempted", "pages_observed", "completed_at"])
            job.status = JobStatus.SUCCEEDED
            job.save(update_fields=["status"])
        return run

    def test_viewer_reads_candidates_from_this_projects_snapshot_and_latest_completed_crawl_only(self):
        host = "https://traffic.example.com"
        job = self.snapshot("backlink-broken-01", [
            ("https://a.example.org/p", {"url_to": f"{host}/gone", "is_broken": True, "url_to_status_code": 404}),
            ("https://f.example.org/p", {"url_to": f"{host}/gone", "url_to_status_code": 404}),
            ("https://b.example.org/p", {"url_to": f"{host}/moved", "is_broken": True}),
            ("https://c.example.org/p", {"url_to": f"{host}/slow", "url_to_status_code": 500}),
            ("https://d.example.org/p", {"url_to": f"{host}/outside", "url_to_status_code": 410}),
            ("https://e.example.org/p", {"url_to": f"{host}/fine", "is_broken": False, "url_to_status_code": 200}),
        ])
        stranger = get_user_model().objects.create_user("broken-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other broken org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other-broken.example.com")
        foreign = self.snapshot("backlink-broken-02", [("https://a.example.org/p", {"is_broken": True})], project=other,
                                actor=stranger, origin="https://other-broken.example.com")
        # another project's completed crawl holds a 404 for the very same URL: it must never be read here
        self.crawl(other, actor=stranger, pages=[(f"{host}/gone", {"final_url": f"{host}/gone", "status_code": 404})])
        viewer_user = get_user_model().objects.create_user("broken-viewer@example.com", password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=viewer_user,
                                              role=MembershipRole.VIEWER)
        viewer = self.client_for(viewer_user)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/broken/"

        before = viewer.get(url, {"target": job.pk})
        self.assertEqual(before.status_code, 200, before.content)
        self.assertIn("no-store", before["Cache-Control"])
        body = before.json()
        self.assertEqual((body["method"], body["target"]["job_id"], body["crawl"]["state"]), (METHOD, job.pk, "no_completed_crawl"))
        self.assertEqual(body["counts"]["flagged_targets"], 4)
        self.assertEqual((body["counts"]["candidates"], body["counts"]["no_completed_crawl"]), (0, 4))

        self.crawl(self.project, pages=[
            (f"{host}/gone", {"final_url": f"{host}/gone", "status_code": 404}),
            (f"{host}/moved", {"final_url": f"{host}/new", "status_code": 200,
                               "redirect_chain": [{"url": f"{host}/new", "status": 301}]}),
            (f"{host}/slow", {"error_category": "timeout"}),
        ])
        newer = self.crawl(self.project, completed=False, pages=[(f"{host}/gone", {"final_url": f"{host}/gone", "status_code": 200})])
        self.assertIsNone(newer.completed_at)
        body = viewer.get(url, {"target": job.pk}).json()
        self.assertEqual(body["crawl"]["state"], "used")
        self.assertNotEqual(body["crawl"]["crawl_run_id"], newer.pk)
        rows = {row["url"].rsplit("/", 1)[1]: row for row in body["rows"]}
        self.assertEqual({name: row["state"] for name, row in rows.items()},
                         {"gone": "candidate_crawl_confirmed", "moved": "provider_stale", "slow": "crawl_inconclusive",
                          "outside": "not_in_crawl"})
        self.assertEqual((rows["gone"]["flagged_links"], rows["gone"]["referring_hosts"], rows["gone"]["candidate"]), (2, 2, True))
        self.assertTrue(rows["moved"]["crawl_redirected_to_live"])
        self.assertEqual(body["counts"]["candidates"], 1)
        self.assertEqual(body["absence_meaning"], "a_url_missing_from_the_crawl_or_the_sample_is_never_live_or_fixed")
        for params in ({}, {"target": "x"}, {"target": [job.pk, job.pk]}, {"target": job.pk, "base": job.pk}):
            self.assertEqual(viewer.get(url, params).status_code, 400, params)
        for params in ({"target": foreign.pk}, {"target": 999999}):
            self.assertEqual(viewer.get(url, params).status_code, 404, params)
        outsider = self.client_for(get_user_model().objects.create_user("broken-out@example.com", password="x-password"))
        self.assertEqual(outsider.get(url, {"target": job.pk}).status_code, 404)
        other_url = f"/api/organizations/{other_org.pk}/projects/{other.pk}/backlinks/broken/"
        self.assertEqual(viewer.get(other_url, {"target": foreign.pk}).status_code, 404)
        self.assertEqual(Client().get(url, {"target": job.pk}).status_code, 401)
        plain = Client()
        plain.force_login(viewer_user)
        self.assertEqual(plain.post(url, {"target": job.pk}).status_code, 405)


class BacklinkFindingEvidenceTests(SimpleTestCase):
    def test_evidence_stays_under_4_kib_and_drops_long_text(self):
        run = SimpleNamespace(pk=7, completed_at=timezone.now())
        wide = "https://a.example.org/" + "ü" * 480  # 6 bytes per character once JSON-escaped
        row = {"state": "candidate_crawl_confirmed", "crawl_status_code": 404, "flagged_links": 3, "referring_hosts": 1,
               "provider_marked_broken": True, "provider_target_status_codes": [404],
               "sample_links": [{"url_from": wide, "last_seen": "2026-01-01"}] * 3}
        evidence = finding_evidence(SimpleNamespace(pk=3), {"collected_at": "2026-01-02T00:00:00Z"}, run, row)
        size = len(json.dumps(evidence, separators=(",", ":")).encode())
        self.assertLessEqual(size, 3800)
        self.assertGreaterEqual(evidence["sample_links_omitted"], 1)
        self.assertEqual(len(evidence["sample_links"]) + evidence["sample_links_omitted"], 3)
        self.assertEqual((evidence["target_job_id"], evidence["crawl_run_id"], evidence["method"]), (3, 7, METHOD))
        long_ascii = {**row, "sample_links": [{"url_from": "https://a.example.org/" + "x" * 600, "last_seen": "x" * 65}]}
        link = finding_evidence(SimpleNamespace(pk=3), {}, run, long_ascii)["sample_links"][0]
        self.assertEqual(link, {"url_from": None, "last_seen": None})


@override_settings(PROVIDER_ENCRYPTION_KEYS=(Fernet.generate_key().decode(),))
class BacklinkBrokenFindingTests(TransactionTestCase):
    setUp_base = traffic_fixtures.TrafficEstimateTests.setUp
    setUp = profiles.DataForSEOProfileTests.setUp
    run_job = profiles.DataForSEOProfileTests.run_job
    snapshot = BacklinkChangesApiTests.snapshot
    client_for = BacklinkChangesApiTests.client_for
    crawl = BacklinkBrokenApiTests.crawl
    host = "https://traffic.example.com"

    def broken_snapshot(self, key="backlink-finding-01"):
        return self.snapshot(key, [
            ("https://a.example.org/p", {"url_to": f"{self.host}/gone", "is_broken": True, "url_to_status_code": 404}),
            ("https://b.example.org/p", {"url_to": f"{self.host}/moved", "is_broken": True}),
            ("https://c.example.org/p", {"url_to": "http://traffic.example.com/plain", "url_to_status_code": 404}),
            ("https://d.example.org/p", {"url_to": f"{self.host}/outside", "url_to_status_code": 410}),
        ])

    def confirmed_crawl(self, gone_status=404, *, fetch_gone=True):
        pages = [(f"{self.host}/moved", {"final_url": f"{self.host}/moved", "status_code": 200}),
                 ("http://traffic.example.com/plain", {"final_url": "http://traffic.example.com/plain", "status_code": 404})]
        if fetch_gone:
            pages.append((f"{self.host}/gone", {"final_url": f"{self.host}/gone", "status_code": gone_status}))
        return self.crawl(self.project, pages=pages)

    def member(self, email, role):
        user = get_user_model().objects.create_user(email, password="test-password")
        OrganizationMembership.objects.create(organization=self.organization, user=user, role=role)
        client = Client()
        client.force_login(user)
        return user, client

    def test_recorder_keeps_crawl_confirmed_in_scope_targets_idempotent_and_role_scoped(self):
        job = self.broken_snapshot()
        with self.assertRaises(ValidationError):  # no completed crawl yet
            record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=job.pk)
        run = self.confirmed_crawl()
        findings, counts = record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=job.pk)
        self.assertEqual([finding.subject for finding in findings], [f"{self.host}/gone"])
        self.assertEqual((counts["candidates"], counts["recorded"], counts["skipped_out_of_scope"], counts["truncated"]),
                         (2, 1, 1, False))  # the http:// URL is crawl-confirmed but not an exact project page
        finding = findings[0]
        self.assertEqual((finding.source_backlink_id, finding.detector, finding.method_version),
                         (job.pk, FINDING_DETECTOR, METHOD))
        self.assertEqual((finding.evidence["crawl_run_id"], finding.evidence["state"], finding.evidence["target_job_id"]),
                         (run.pk, "candidate_crawl_confirmed", job.pk))
        self.assertLessEqual(len(json.dumps(finding.evidence, separators=(",", ":")).encode()), 4096)
        again, _ = record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=job.pk)
        self.assertEqual([item.pk for item in again], [finding.pk])
        self.confirmed_crawl()  # a newer crawl confirms it again: the same Finding is returned, nothing new is stored
        again, _ = record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=job.pk)
        self.assertEqual([item.pk for item in again], [finding.pk])
        self.assertEqual(Finding.objects.filter(project=self.project).count(), 1)
        with self.assertRaises(ValidationError):  # a backlink source must be a backlink snapshot
            Finding(project=self.project, actor=self.owner, source_backlink=run.job, detector=FINDING_DETECTOR,
                    method_version=METHOD, subject=f"{self.host}/gone", fingerprint="a" * 64,
                    evidence={"target_job_id": run.job.pk}).full_clean()

        stranger = get_user_model().objects.create_user("finding-other@example.com", password="test-password")
        EmailAddress.objects.create(user=stranger, email=stranger.email, verified=True, primary=True)
        other_org = create_organization(user=stranger, name="Other finding org")
        other = create_project(organization=other_org, user=stranger, name="Other",
                               canonical_origin="https://other-finding.example.com")
        foreign = self.snapshot("backlink-finding-02", [("https://a.example.org/p", {"is_broken": True})], project=other,
                                actor=stranger, origin="https://other-finding.example.com")
        with self.assertRaises(ValidationError):
            record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=foreign.pk)
        url = f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/backlinks/broken/findings/"
        body = json.dumps({"target": job.pk})
        _, viewer = self.member("finding-viewer@example.com", MembershipRole.VIEWER)
        member_user, member = self.member("finding-member@example.com", MembershipRole.MEMBER)
        for client in (viewer, member):
            self.assertEqual(client.post(url, body, content_type="application/json").status_code, 403)
        with self.assertRaises(PermissionDenied):
            record_broken_backlink_findings(project=self.project, actor=member_user, target_job_id=job.pk)
        owner = Client()
        owner.force_login(self.owner)
        response = owner.post(url, body, content_type="application/json")
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual((response.json()["finding_ids"], response.json()["recorded"]), ([finding.pk], 1))
        self.assertEqual(owner.post(url, json.dumps({"target": foreign.pk}), content_type="application/json").status_code, 404)
        for bad in ("{}", json.dumps({"target": "1"}), json.dumps({"target": job.pk, "x": 1}), "nope"):
            self.assertEqual(owner.post(url, bad, content_type="application/json").status_code, 400, bad)
        self.assertEqual(owner.get(url).status_code, 405)
        outsider = Client()
        outsider.force_login(get_user_model().objects.create_user("finding-out@example.com", password="x-password"))
        self.assertEqual(outsider.post(url, body, content_type="application/json").status_code, 404)
        self.assertEqual(Client().post(url, body, content_type="application/json").status_code, 401)
        self.assertEqual(Finding.objects.filter(project=self.project).count(), 1)

    def test_review_needs_the_latest_crawl_to_still_confirm_the_target(self):
        job = self.broken_snapshot()
        self.confirmed_crawl()
        finding = record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=job.pk)[0][0]
        self.assertTrue(broken_backlink_finding_current(project=self.project, finding=finding))
        review = review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=0,
                                priority="high", estimated_effort="small", business_relevance="unknown",
                                reason="Redirect the gone page")
        self.assertEqual(review.revision, 1)
        owner = Client()
        owner.force_login(self.owner)
        listed = owner.get(f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/findings/").json()
        row = next(item for item in listed["findings"] if item["id"] == finding.pk)
        self.assertEqual((row["source_backlink_id"], row["source_current"]), (job.pk, True))

        self.confirmed_crawl(200)  # the latest crawl now sees the page live
        self.assertFalse(broken_backlink_finding_current(project=self.project, finding=finding))
        # later Action steps check the evidence only, so recording the fix never makes its own source stale
        self.assertTrue(broken_backlink_evidence_current(project=self.project, finding=finding))
        with self.assertRaises(ValidationError):
            review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=1,
                           priority="low", estimated_effort="small", business_relevance="unknown", reason="Again")
        listed = owner.get(f"/api/organizations/{self.organization.pk}/projects/{self.project.pk}/findings/").json()
        self.assertFalse(next(item for item in listed["findings"] if item["id"] == finding.pk)["source_current"])
        self.confirmed_crawl(fetch_gone=False)  # not fetched by the newest crawl: fail closed, never "still broken"
        self.assertFalse(broken_backlink_finding_current(project=self.project, finding=finding))
        self.confirmed_crawl(410)
        self.assertTrue(broken_backlink_finding_current(project=self.project, finding=finding))

    def test_export_and_deletion_with_the_project(self):
        from tenancy.customer_export import complete_bounded_customer_archive
        from tenancy.deletion import (delete_customer_database_records, prepare_customer_data_deletion,
                                      sweep_customer_artifact_versions)
        job = self.broken_snapshot()
        self.confirmed_crawl()
        finding = record_broken_backlink_findings(project=self.project, actor=self.owner, target_job_id=job.pk)[0][0]
        review_finding(project=self.project, actor=self.owner, finding_id=finding.pk, expected_revision=0,
                       priority="high", estimated_effort="small", business_relevance="unknown", reason="Redirect it")
        archive = complete_bounded_customer_archive(organization=self.project.organization, actor=self.owner)
        with ZipFile(BytesIO(archive)) as zipped:
            records = json.loads(zipped.read("records/jobs/Finding.json"))
        self.assertEqual([(record["id"], record["source_backlink_id"], record["scope"]) for record in records],
                         [(finding.pk, job.pk, "historical_index_claim_confirmed_by_one_project_crawl_not_current_link_or_page_state")])
        Organization.objects.filter(pk=self.project.organization_id).update(is_suspended=True, closed_at=timezone.now())
        run = sweep_customer_artifact_versions(run=prepare_customer_data_deletion(organization=self.project.organization))
        delete_customer_database_records(run=run)
        self.assertFalse(Finding.objects.filter(pk=finding.pk).exists())
        self.assertFalse(JobRun.objects.filter(pk=job.pk).exists())
