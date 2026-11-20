"""C06.2a: project scope policy (`tenancy.project_scope`), its stored fields and the export review."""
from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.test import SimpleTestCase, TestCase

from jobs.crawling import CrawlScope, FetchDenied
from jobs.site_health import normalize_path_prefix as site_health_prefix

from .customer_export import _reviewed_fields
from .models import ProjectConfiguration
from .project_scope import ProjectScope, normalize_path_prefix
from .services import create_organization, create_project

CANONICAL = "https://www.scope.example.invalid"
ALIAS = "http://scope.example.invalid"


def scope(**settings):
    return ProjectScope.build(canonical_origin=CANONICAL, alias_origins=[ALIAS], **settings)


class ProjectScopePolicyTests(SimpleTestCase):
    def test_default_domain_scope_is_canonical_and_alias_hosts_on_both_schemes_and_every_path(self):
        default = scope()
        for url in (f"{CANONICAL}/", f"{CANONICAL}/any/page?x=1", "http://www.scope.example.invalid/a",
                    "https://scope.example.invalid/b", "https://WWW.Scope.Example.Invalid./c"):
            self.assertTrue(default.contains(url), url)
        for url in ("https://blog.www.scope.example.invalid/", "https://www.scope.example.invalid:8443/",
                    "ftp://www.scope.example.invalid/", "https://other.example.invalid/", "not a url", None):
            self.assertFalse(default.contains(url), url)
        self.assertEqual(default.seed_url(), f"{CANONICAL}/")
        self.assertEqual(default.describe()["method"], "project-scope-v1")

    def test_path_scope_keeps_segment_boundary_and_never_narrows_the_fetch_boundary(self):
        blog = scope(mode="path", path=" /blog/ ")
        self.assertEqual(blog.path, "/blog")
        self.assertEqual(blog.seed_url(), f"{CANONICAL}/blog")
        self.assertTrue(blog.contains(f"{CANONICAL}/blog"))
        self.assertTrue(blog.contains(f"{CANONICAL}/blog/post?page=2"))
        self.assertTrue(blog.contains("http://scope.example.invalid/blog/alias-host"))
        self.assertFalse(blog.contains(f"{CANONICAL}/blogger"))
        self.assertFalse(blog.contains(f"{CANONICAL}/robots.txt"))
        self.assertTrue(blog.allows_host("https", "www.scope.example.invalid"))  # robots.txt and sitemaps stay fetchable
        unicode_scope = scope(mode="path", path="/çiçek")
        self.assertEqual(unicode_scope.path, "/%C3%A7i%C3%A7ek")
        self.assertTrue(unicode_scope.contains(f"{CANONICAL}/çiçek/x"))  # unescaped source URLs still match
        self.assertTrue(unicode_scope.contains(f"{CANONICAL}/%C3%A7i%C3%A7ek/x"))
        for escape in ("/blog/../admin", "/blog/%2e%2e/admin", "/blog/./x"):
            self.assertFalse(blog.contains(CANONICAL + escape), escape)
        self.assertEqual(normalize_path_prefix, site_health_prefix)  # one normalizer for segments and scopes
        for bad in ("/", "blog", "//blog", "/blog?x", "/a b", "", "/blog/..", "/a/%2E/b"):
            with self.assertRaises(ValidationError):
                scope(mode="path", path=bad)

    def test_exact_url_scope_matches_one_path_and_keeps_its_trailing_slash(self):
        page = scope(mode="exact_url", path="/pricing/")
        self.assertTrue(page.contains(f"{CANONICAL}/pricing/"))
        self.assertTrue(page.contains(f"{CANONICAL}/pricing/?utm=1"))
        self.assertFalse(page.contains(f"{CANONICAL}/pricing"))
        self.assertFalse(page.contains(f"{CANONICAL}/pricing/plans"))
        home = scope(mode="exact_url", path="/")
        self.assertTrue(home.contains(CANONICAL))
        self.assertFalse(home.contains(f"{CANONICAL}/about"))
        with self.assertRaises(ValidationError):
            scope(mode="exact_url", path="/pricing?plan=pro")

    def test_subdomains_scope_uses_label_boundary_and_refuses_ip_and_single_label_hosts(self):
        subdomains = scope(mode="subdomains")
        self.assertTrue(subdomains.contains("https://shop.www.scope.example.invalid/"))
        self.assertTrue(subdomains.allows_host("http", "a.b.www.scope.example.invalid"))
        self.assertFalse(subdomains.contains("https://evilwww.scope.example.invalid/"))
        self.assertFalse(subdomains.contains("https://www.scope.example.invalid.evil.test/"))
        self.assertFalse(scope().allows_host("https", "shop.www.scope.example.invalid"))
        with self.assertRaises(ValidationError):
            scope(mode="subdomains", path="/blog")
        for origin in ("https://192.0.2.10", "http://[2001:db8::1]", "http://intranet"):
            with self.assertRaises(ValidationError):
                ProjectScope.build(canonical_origin=origin, mode="subdomains")
        for mode, protocol in (("everything", "http_and_https"), ("domain", "https_only")):
            with self.assertRaises(ValidationError):
                scope(mode=mode, protocol=protocol)

    def test_configured_only_protocol_keeps_each_origin_scheme(self):
        strict = scope(mode="subdomains", protocol="configured_only")
        self.assertTrue(strict.contains(f"{CANONICAL}/"))
        self.assertFalse(strict.contains("http://www.scope.example.invalid/"))
        self.assertTrue(strict.contains("http://scope.example.invalid/"))  # the alias is configured on http
        self.assertFalse(strict.contains("https://scope.example.invalid/"))
        self.assertTrue(strict.contains("https://shop.www.scope.example.invalid/"))  # canonical scheme
        self.assertFalse(strict.contains("http://shop.www.scope.example.invalid/"))


class ProjectScopeStorageTests(TestCase):
    def setUp(self):
        owner = get_user_model().objects.create_user("scope-owner@example.invalid", password="test-password")
        EmailAddress.objects.create(user=owner, email=owner.email, primary=True, verified=True)
        organization = create_organization(user=owner, name="Scope organization")
        self.project = create_project(organization=organization, user=owner, name="Scope project",
                                      canonical_origin=CANONICAL, aliases=[ALIAS])

    def test_stored_scope_defaults_validation_db_check_and_reviewed_export_fields(self):
        ProjectConfiguration.objects.filter(project=self.project).delete()
        default = ProjectScope.for_project(self.project)
        self.assertEqual(default, scope())  # no row: today's origin scope
        crawl_scope = CrawlScope.for_project(self.project)
        for url in (f"{CANONICAL}/", f"{CANONICAL}/a?b=1", "http://www.scope.example.invalid/x",
                    "https://scope.example.invalid/", "http://scope.example.invalid/y",
                    "https://shop.www.scope.example.invalid/", "https://www.scope.example.invalid:8443/",
                    "ftp://www.scope.example.invalid/", "https://other.example.invalid/"):
            try:
                crawl_scope.validate_url(url)
                crawlable = True
            except FetchDenied:
                crawlable = False
            self.assertEqual(default.contains(url), crawlable, url)  # same answer as the pre-C06.2 crawler
        configuration = ProjectConfiguration(project=self.project, scope_mode="path", scope_path="/docs/")
        configuration.full_clean()
        configuration.save()
        self.assertEqual(configuration.scope_path, "/docs")
        stored = ProjectScope.for_project(self.project)
        self.assertEqual((stored.mode, stored.path, stored.protocol), ("path", "/docs", "http_and_https"))
        self.assertTrue(stored.contains("http://scope.example.invalid/docs/a"))
        configuration.scope_mode = "domain"
        with self.assertRaises(ValidationError):
            configuration.full_clean()  # a domain scope keeps no path
        for mode, path, protocol in (("path", "", "http_and_https"), ("path", "/", "http_and_https"),
                                     ("domain", "/docs", "http_and_https"), ("everything", "", "http_and_https"),
                                     ("domain", "", "https_only")):
            with self.subTest(mode=mode, path=path, protocol=protocol), self.assertRaises(IntegrityError), \
                    transaction.atomic():
                ProjectConfiguration.objects.filter(pk=configuration.pk).update(
                    scope_mode=mode, scope_path=path, scope_protocol=protocol)
        model, fields = _reviewed_fields("tenancy.ProjectConfiguration")
        self.assertTrue({"scope_mode", "scope_path", "scope_protocol"} <= {field.attname for field in fields})
