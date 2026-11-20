"""C06.1a: list a Search Console grant's properties as import candidates; C06.1b: import them as projects."""
import json
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone

from providers.google_app import google_oauth_client
from tenancy.models import DomainAlias, Organization, Project, normalize_origin
from tenancy.services import Action, create_project, require_organization_action, require_project_action

from .google_oauth import require_google_reconnect
from .google_tokens import GoogleTokenError, GoogleTokens, refresh_google_tokens
from .models import GoogleOAuthGrant, SearchConsoleOwnershipEvidence, _domain_site, normalize_external_property
from .oauth import _verified
from .search_console_transport import SearchConsoleTransportError, google_site_get, google_sites_list


METHOD = "gsc-bulk-import-candidates-v1"
STATES = ("importable", "already_configured", "not_site_owner", "unverified_or_unknown_permission",
          "domain_property", "path_prefix_or_invalid")
_PERMISSIONS = {"siteOwner": 3, "siteFullUser": 2, "siteRestrictedUser": 1}
RULES = (
    "Listed from one Search Console sites.list call; each chosen property is checked again when imported.",
    "Only origin-level URL-prefix properties where the connected Google account is an owner can be imported.",
    "GSC ownership does not replace the HTTP-file ownership check used by active features.",
    "The Google authorization stays with its project; an imported project connects Search Console separately.",
)


class ImportCandidatesUnavailable(Exception):
    def __init__(self, category):
        self.category = category
        super().__init__(category)


def classify_import_candidates(response, configured_origins):
    """Pure: one state per Search Console property, duplicates kept at their highest permission."""
    if type(response) is not dict:
        raise ValidationError("Search Console sites response is invalid.")
    try:
        encoded = json.dumps(response, allow_nan=False, separators=(",", ":")).encode()
    except (TypeError, ValueError, RecursionError):
        raise ValidationError("Search Console sites response is invalid.") from None
    entries = response.get("siteEntry", [])
    if len(encoded) > 256 * 1024 or type(entries) is not list or len(entries) > 500:
        raise ValidationError("Search Console sites response exceeds its safe bound.")
    configured = set(configured_origins)
    chosen = {}
    for entry in entries:
        if type(entry) is not dict or not isinstance(entry.get("siteUrl"), str) or not isinstance(entry.get("permissionLevel"), str):
            raise ValidationError("Search Console sites response contains an invalid entry.")
        site_url, permission = entry["siteUrl"], entry["permissionLevel"]
        item = {"site_url": site_url[:512], "permission_level": permission[:64], "kind": "url_prefix",
                "origin": None, "domain": None}
        if len(site_url) > 512 or site_url != site_url.strip():
            item["state"] = "path_prefix_or_invalid"
        elif site_url.startswith("sc-domain:"):
            item["kind"] = "domain"
            try:
                item["domain"] = _domain_site(site_url)
            except ValidationError:
                item["state"] = "path_prefix_or_invalid"
            else:
                item["state"] = ("unverified_or_unknown_permission" if permission not in _PERMISSIONS
                                 else "domain_property" if permission == "siteOwner" else "not_site_owner")
        else:
            try:
                item["origin"] = normalize_external_property("google_search_console", site_url)
            except ValidationError:
                item["state"] = "path_prefix_or_invalid"
            else:
                if permission not in _PERMISSIONS:
                    item["state"] = "unverified_or_unknown_permission"
                elif item["origin"] in configured:
                    item["state"] = "already_configured"
                elif permission != "siteOwner":
                    item["state"] = "not_site_owner"
                else:
                    item["state"] = "importable"
        key = item["origin"] or ("sc-domain:" + item["domain"] if item["domain"] else "raw:" + item["site_url"])
        previous = chosen.get(key)
        if previous is None or _PERMISSIONS.get(permission, 0) > _PERMISSIONS.get(previous["permission_level"], 0):
            chosen[key] = item
    properties = [chosen[key] for key in sorted(chosen)]
    counts = {state: sum(1 for item in properties if item["state"] == state) for state in STATES}
    return {"properties": properties, "counts": counts, "duplicates_merged": len(entries) - len(properties)}


def _require_grant_user(*, grant, user, lock=False):
    projects = Project.objects.select_for_update() if lock else Project.objects
    project = projects.select_related("organization").get(pk=grant.project_id, organization_id=grant.organization_id)
    require_project_action(project=project, user=user, action=Action.MANAGE_PROJECT)
    require_organization_action(organization=project.organization, user=user, action=Action.CREATE_PROJECT)
    grants = GoogleOAuthGrant.objects.select_for_update() if lock else GoogleOAuthGrant.objects
    current = grants.get(pk=grant.pk, project=project, organization_id=project.organization_id)
    if current.actor_id != getattr(user, "pk", None) or not _verified(user):
        raise PermissionDenied
    if current.state != GoogleOAuthGrant.State.ACTIVE or not current.encrypted_refresh_token:
        raise ImportCandidatesUnavailable("grant_not_active")
    return project, current


def _access_token(current, refresh):
    """Refresh like the sync jobs: the rotated token is not stored; a rejected refresh requires reconnect."""
    try:
        client = google_oauth_client(require_redirect=False)
    except (GoogleTokenError, ValidationError):
        raise ImportCandidatesUnavailable("provider_unavailable") from None
    try:
        tokens = refresh(encrypted_refresh=current.encrypted_refresh_token,
                         client_id=client.client_id, client_secret=client.client_secret)
        if not isinstance(tokens, GoogleTokens):
            raise GoogleTokenError("malformed_response")
    except GoogleTokenError as exc:
        if exc.category in {"authorization_rejected", "reauthorization_required"}:
            require_google_reconnect(grant=current)
            raise ImportCandidatesUnavailable("reconnect_required") from None
        raise ImportCandidatesUnavailable("provider_unavailable") from None
    except (ValidationError, TypeError):
        raise ImportCandidatesUnavailable("provider_unavailable") from None
    return tokens.access_token


def _configured_origins(organization_id):
    return {*Project.objects.filter(organization_id=organization_id).values_list("canonical_origin", flat=True),
            *DomainAlias.objects.filter(organization_id=organization_id).values_list("origin", flat=True)}


def list_import_candidates(*, grant, user, refresh=refresh_google_tokens, list_sites=google_sites_list):
    project, current = _require_grant_user(grant=grant, user=user)
    access_token = _access_token(current, refresh)
    try:
        response = list_sites(access_token=access_token)
    except SearchConsoleTransportError as exc:
        if exc.category == "authorization_unavailable":
            require_google_reconnect(grant=current, reason="authorization_unavailable")
            raise ImportCandidatesUnavailable("reconnect_required") from None
        raise ImportCandidatesUnavailable("provider_unavailable") from None
    except (ValidationError, TypeError):
        raise ImportCandidatesUnavailable("provider_unavailable") from None
    # Re-check access after the remote call; a role or grant change meanwhile denies the result.
    project, current = _require_grant_user(grant=current, user=user)
    try:
        result = classify_import_candidates(response, _configured_origins(project.organization_id))
    except ValidationError:
        raise ImportCandidatesUnavailable("malformed_response") from None
    return {"method": METHOD, "project_id": project.pk, "grant_id": current.pk, "as_of": timezone.now().isoformat(),
            "listing_evidence": "sites_list_only_rechecked_on_import", "live_verified": False,
            **result, "rules": list(RULES)}


IMPORT_METHOD = SearchConsoleOwnershipEvidence.METHOD
MAX_IMPORT = 20
RECHECK_TIMEOUT_SECONDS = 5
IMPORT_RULES = (
    "Each chosen property was checked again with Search Console sites.get just before import; all or none are imported.",
    "Owner in Search Console when imported; ownership checks for active features still use the file challenge.",
    "Only projects are created: no crawl, audit, job or Search Console connection is started.",
    "The Google authorization stays with its project; an imported project connects Search Console separately.",
)


def validate_import_selection(properties):
    """Pure: 1–20 chosen properties as [(site_url, origin, kind)], one project origin each."""
    if type(properties) is not list or not 1 <= len(properties) <= MAX_IMPORT:
        raise ValidationError("Choose 1 to 20 Search Console properties.", code="invalid_selection")
    chosen, origins = [], set()
    for item in properties:
        if (type(item) is not dict or not isinstance(item.get("site_url"), str)
                or not {"site_url"} <= set(item) <= {"site_url", "origin"}):
            raise ValidationError("Choose Search Console properties by their site URL.", code="invalid_selection")
        site_url = item["site_url"]
        if len(site_url) > 512 or site_url != site_url.strip():
            raise ValidationError("Choose a bounded Search Console property.", code="invalid_selection")
        if site_url.startswith("sc-domain:"):
            domain = _domain_site(site_url)
            if not isinstance(item.get("origin"), str) or len(item["origin"]) > 2048:
                raise ValidationError("Choose an origin within the domain property.", code="origin_required")
            origin = normalize_origin(item["origin"])
            host = urlsplit(origin).hostname
            if host != domain and not host.endswith("." + domain):
                raise ValidationError("The origin must be the domain or one of its subdomains.",
                                      code="origin_outside_domain")
            kind = SearchConsoleOwnershipEvidence.Kind.DOMAIN
        else:
            if "origin" in item:
                raise ValidationError("A URL-prefix property is imported as its own origin.", code="invalid_selection")
            try:
                origin = normalize_external_property("google_search_console", site_url)
            except ValidationError:
                raise ValidationError("Only origin-level URL-prefix properties can be imported.",
                                      code="path_prefix_or_invalid") from None
            kind = SearchConsoleOwnershipEvidence.Kind.URL_PREFIX
        if origin in origins:
            raise ValidationError("Each imported project needs a different origin.", code="duplicate_origin")
        origins.add(origin)
        chosen.append((site_url, origin, kind))
    return chosen


def _recheck(site_url, kind, access_token, verify_site):
    try:
        response = verify_site(site_url=site_url, access_token=access_token, timeout=RECHECK_TIMEOUT_SECONDS)
    except SearchConsoleTransportError as exc:
        # A property-level 401/403/404 refuses this import only; the source grant keeps working.
        if exc.category in {"authorization_unavailable", "property_unavailable"}:
            raise ImportCandidatesUnavailable("recheck_failed") from None
        raise ImportCandidatesUnavailable("provider_unavailable") from None
    except (ValidationError, TypeError):
        raise ImportCandidatesUnavailable("malformed_response") from None
    if type(response) is not dict or response.get("siteUrl") != site_url:
        raise ImportCandidatesUnavailable("recheck_failed")
    try:
        state = classify_import_candidates({"siteEntry": [response]}, set())["properties"][0]["state"]
    except (ValidationError, IndexError):
        raise ImportCandidatesUnavailable("malformed_response") from None
    expected = "domain_property" if kind == SearchConsoleOwnershipEvidence.Kind.DOMAIN else "importable"
    if state != expected:
        raise ImportCandidatesUnavailable("not_site_owner")
    return timezone.now()


def import_properties(*, grant, user, properties, refresh=refresh_google_tokens, verify_site=google_site_get):
    """Create one project per re-checked owner property, all or none, with separate ownership evidence."""
    chosen = validate_import_selection(properties)
    project, current = _require_grant_user(grant=grant, user=user)
    if _configured_origins(project.organization_id) & {origin for _, origin, _ in chosen}:
        raise ImportCandidatesUnavailable("origin_configured")
    access_token = _access_token(current, refresh)
    observed = [_recheck(site_url, kind, access_token, verify_site) for site_url, _, kind in chosen]
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=current.organization_id)
        project, current = _require_grant_user(grant=current, user=user, lock=True)
        if _configured_origins(organization.pk) & {origin for _, origin, _ in chosen}:
            raise ImportCandidatesUnavailable("origin_configured")
        imported = []
        for (site_url, origin, kind), observed_at in zip(chosen, observed):
            created = create_project(organization=organization, user=user,
                                     name=urlsplit(origin).netloc[:160], canonical_origin=origin)
            evidence = SearchConsoleOwnershipEvidence(
                project=created, origin=created.canonical_origin, site_url=site_url, property_kind=kind,
                permission_level="siteOwner", source_grant_id=current.pk, actor=user, observed_at=observed_at)
            evidence.save()
            imported.append({"project_id": created.pk, "name": created.name,
                             "canonical_origin": created.canonical_origin, "site_url": site_url,
                             "property_kind": kind, "permission_level": "siteOwner",
                             "observed_at": observed_at.isoformat()})
    return {"method": IMPORT_METHOD, "project_id": project.pk, "grant_id": current.pk, "live_verified": False,
            "imported": imported, "rules": list(IMPORT_RULES)}
