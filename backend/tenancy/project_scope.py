"""C06.2 project scope (`project-scope-v1`): which hosts a project may fetch and which pages belong to it.

Pure policy, no fetching and no `jobs` import. Two separate questions:
- `allows_host` is the fetch boundary. Only the `subdomains` mode and the protocol change it, so `robots.txt`,
  sitemaps, `llms.txt` and redirect hops stay fetchable outside a path scope.
- `contains` is page inclusion. The `path` and `exact_url` modes apply on every configured host.

The defaults (`domain`, `http_and_https`, or no configuration row) reproduce the origin scope the crawler used
before C06.2: the canonical and alias hostnames on their default ports, both schemes, every path. A scope never
creates or satisfies `ProjectOriginVerification` (D467).
"""
import ipaddress
from dataclasses import dataclass
from urllib.parse import quote, unquote, urlsplit

from django.core.exceptions import ValidationError

METHOD = "project-scope-v1"
MAX_PATH_LENGTH = 200
MAX_PREFIX_LENGTH = MAX_PATH_LENGTH
_PATH_SAFE = "/%:@!$&'()*+,;=-._~"
_DEFAULT_PORTS = {"http": 80, "https": 443}

DOMAIN, SUBDOMAINS, PATH, EXACT_URL = "domain", "subdomains", "path", "exact_url"
MODES = (DOMAIN, SUBDOMAINS, PATH, EXACT_URL)
HTTP_AND_HTTPS, CONFIGURED_ONLY = "http_and_https", "configured_only"
PROTOCOLS = (HTTP_AND_HTTPS, CONFIGURED_ONLY)


def _clean_path(value, message):
    if type(value) is not str:
        raise ValidationError(message)
    value = value.strip()
    if (not value.startswith("/") or value.startswith("//") or any(char in value for char in "?#\\")
            or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value)):
        raise ValidationError(message)
    return quote(value, safe=_PATH_SAFE)


def normalize_path_prefix(value):
    """A URL path prefix: leading `/`, no query/fragment/whitespace, non-ASCII percent-encoded,
    no trailing `/`, never the whole site (`/`)."""
    value = _clean_path(value, "Enter a URL path such as /blog.").rstrip("/")
    if not value or len(value) > MAX_PREFIX_LENGTH:
        raise ValidationError("Enter a URL path such as /blog, up to 200 characters.")
    return value


def normalize_exact_path(value):
    """An exact page path: as `normalize_path_prefix`, but `/` is allowed and a trailing `/` is kept."""
    value = _clean_path(value, "Enter the page path such as /pricing.")
    if len(value) > MAX_PATH_LENGTH:
        raise ValidationError("Enter the page path such as /pricing, up to 200 characters.")
    return value


def path_has_prefix(path, prefix):
    """True when `path` is `prefix` or continues it after `/` (`/blog` never matches `/blogger`)."""
    return path == prefix or path.startswith(prefix + "/")


def _has_dot_segment(path):
    return any(segment in {".", ".."} for segment in unquote(path).split("/"))


def _hostname(value):
    return value.rstrip(".").encode("idna").decode("ascii").lower() if value else ""


def _subdomain_base(hostname):
    """The canonical hostname, refused when it is an IP literal or a single label (no registrable suffix)."""
    try:
        ipaddress.ip_address(hostname.strip("[]"))
    except ValueError:
        pass
    else:
        raise ValidationError("Subdomain scope needs a domain name, not an IP address.")
    if "." not in hostname:
        raise ValidationError("Subdomain scope needs a domain name with a dot, such as example.com.")
    return hostname


def validate_scope(*, mode, path, protocol, canonical_origin):
    """Normalized `(mode, path, protocol)` for a project's canonical origin, or `ValidationError`."""
    if mode not in MODES:
        raise ValidationError("Choose exact URL, path, domain or subdomains as the project scope.")
    if protocol not in PROTOCOLS:
        raise ValidationError("Choose HTTP and HTTPS or the configured protocol only.")
    if mode in {DOMAIN, SUBDOMAINS}:
        if path != "":
            raise ValidationError("Domain and subdomain scopes cover every path; leave the path empty.")
        if mode == SUBDOMAINS:
            _subdomain_base(_hostname(urlsplit(canonical_origin).hostname))
        return mode, "", protocol
    path = normalize_path_prefix(path) if mode == PATH else normalize_exact_path(path)
    if _has_dot_segment(path):
        raise ValidationError("Enter the path without . or .. segments.")
    return mode, path, protocol


@dataclass(frozen=True)
class ProjectScope:
    mode: str
    path: str
    protocol: str
    canonical_origin: str
    # {hostname: configured scheme} for the canonical and alias origins on default ports.
    origins: tuple

    @classmethod
    def build(cls, *, canonical_origin, alias_origins=(), mode=DOMAIN, path="", protocol=HTTP_AND_HTTPS):
        mode, path, protocol = validate_scope(mode=mode, path=path, protocol=protocol, canonical_origin=canonical_origin)
        origins = {}
        for origin in [canonical_origin, *alias_origins]:
            parsed = urlsplit(origin)
            if parsed.port is not None and parsed.port != _DEFAULT_PORTS.get(parsed.scheme):
                continue  # The crawler fetches default ports only; such an origin adds no host.
            origins.setdefault(_hostname(parsed.hostname), set()).add(parsed.scheme)
        return cls(mode=mode, path=path, protocol=protocol, canonical_origin=canonical_origin,
                   origins=tuple(sorted((host, frozenset(schemes)) for host, schemes in origins.items())))

    @classmethod
    def for_project(cls, project):
        from .models import ProjectConfiguration

        configuration = ProjectConfiguration.objects.filter(project=project).only(
            "scope_mode", "scope_path", "scope_protocol").first()
        settings = ({"mode": configuration.scope_mode, "path": configuration.scope_path,
                     "protocol": configuration.scope_protocol} if configuration else {})
        return cls.build(canonical_origin=project.canonical_origin,
                         alias_origins=list(project.domain_aliases.values_list("origin", flat=True)), **settings)

    @property
    def canonical_scheme(self):
        return urlsplit(self.canonical_origin).scheme

    @property
    def canonical_hostname(self):
        return _hostname(urlsplit(self.canonical_origin).hostname)

    def allows_host(self, scheme, hostname, port=None):
        """Fetch boundary for one request target; the path is never considered here."""
        scheme = (scheme or "").lower()
        if scheme not in _DEFAULT_PORTS or (port is not None and port != _DEFAULT_PORTS[scheme]):
            return False
        hostname = _hostname(hostname)
        configured = dict(self.origins)
        if hostname in configured:
            return self.protocol == HTTP_AND_HTTPS or scheme in configured[hostname]
        if self.mode == SUBDOMAINS and hostname.endswith("." + self.canonical_hostname):
            return self.protocol == HTTP_AND_HTTPS or scheme == self.canonical_scheme
        return False

    def contains(self, url):
        """Page inclusion: an allowed host and, for `path`/`exact_url`, the scoped path. Queries are ignored."""
        try:
            parsed = urlsplit(url)
            port = parsed.port
            hostname = parsed.hostname
        except (TypeError, ValueError, UnicodeError):
            return False
        try:
            if not self.allows_host(parsed.scheme, hostname, port):
                return False
        except UnicodeError:
            return False
        # Compare in the crawler's escaped form, and never trust dot segments a server would resolve.
        path = quote(parsed.path or "/", safe=_PATH_SAFE)
        if _has_dot_segment(path):
            return False
        if self.mode == PATH:
            return path_has_prefix(path, self.path)
        if self.mode == EXACT_URL:
            return path == self.path
        return True

    def seed_url(self):
        """The first URL a crawl of this scope starts from."""
        return self.canonical_origin + (self.path if self.mode in {PATH, EXACT_URL} else "/")

    def describe(self):
        return {"method": METHOD, "mode": self.mode, "path": self.path, "protocol": self.protocol,
                "canonical_origin": self.canonical_origin, "seed_url": self.seed_url()}


SOURCE_RULE = ("Rows of a stored source report are filtered at read time: only the path and exact URL modes filter "
               "(like the crawler), the stored evidence is never changed, and a scope change applies to old reports "
               "too. Filtered rows are the source's own top rows that fall in the scope, not the scope's top rows.")


class SourceScope:
    """C06.2c read-time filter for page rows of a stored source report, gated like `CrawlScope.contains`.

    An invalid stored scope fails closed: `withheld` is true and every page row is withheld, never served unfiltered.
    """

    def __init__(self, project):
        try:
            self.scope = ProjectScope.for_project(project)
            self.withheld = False
        except ValidationError:
            self.scope, self.withheld = None, True
        self.applied = self.withheld or self.scope.mode in {PATH, EXACT_URL}
        self.rows_outside_scope = 0

    def keep(self, url):
        """True when the page row is in scope; rows left out are counted."""
        if not self.applied:
            return True
        kept = not self.withheld and type(url) is str and self.scope.contains(url)
        self.rows_outside_scope += not kept
        return kept

    def describe(self, *, applies_to, property_wide):
        """`applies_to` names the scoped response fields; `property_wide` the ones a page scope cannot filter."""
        scope, applied = self.scope, self.applied and bool(applies_to)
        return {"method": METHOD,
                "state": "invalid_scope_rows_withheld" if self.withheld and applied else "invalid_scope" if self.withheld else "valid",
                "mode": scope.mode if scope else None, "path": scope.path if scope else None,
                "protocol": scope.protocol if scope else None, "applied": applied,
                "rows_outside_scope": self.rows_outside_scope if applied else 0,
                "applies_to": applies_to, "property_wide": property_wide, "rule": SOURCE_RULE}
