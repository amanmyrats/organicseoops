"""CI-03 C03.1 rank tracking settings API, project-scoped: viewers read, managers change.

No SERP request is made here (the C03.2 scheduler does that, under the campaign's budget cap).
"""
import json
import re
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET, require_http_methods, require_POST

from tenancy.models import Project, SharedKeywordList
from tenancy.services import Action, require_project_action

from .competitor_candidates import project_competitor_candidates
from .keyword_gap import project_keyword_gap
from .link_gap import project_link_gap
from .models import RankTrackingCampaign, TrackedKeyword
from .rank_alert_source import recent_alerts
from .rank_history import keyword_history
from .rank_metrics import MAX_GSC_CANDIDATES, project_gsc_candidates, project_metrics
from .rank_tracking import (CADENCE_DAYS, DEVICES, MAX_BULK_ROWS, MAX_KEYWORDS, MAX_TAG_LENGTH, MAX_TAGS,
                            KeywordConflict, add_keyword, add_keywords, apply_keyword_list, campaign_summary, cost_preview, delete_keyword,
                            keyword_summary, normalize_market, normalize_tags, provider_markets, save_campaign,
                            update_keyword)
from .serp_titles import project_title_rewrites
from .serp_volatility import project_volatility
from .site_health_api import _error, _response

# 100 rows of a 200-character keyword, 10 tags and a 2,048-character target URL, with JSON escaping headroom.
BULK_BODY_LIMIT = 512 * 1024


def _authorized_project(request, organization_id, project_id, action):
    """Return (project, None) or (None, error response)."""
    if not request.user.is_authenticated or not request.user.is_active:
        return None, _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return None, _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=action)
    except PermissionDenied:
        return None, _error("Rank tracking is unavailable.", HTTPStatus.FORBIDDEN)
    return project, None


def _body(request, limit):
    if len(request.body) > limit:
        raise ValidationError("Too large.")
    data = json.loads(request.body)
    if type(data) is not dict:
        raise ValidationError("Unexpected body.")
    return data


@require_http_methods(["GET", "POST"])
def project_rank_tracking(request, organization_id, project_id):
    """GET the campaign and tracked keywords (viewer); POST {cadence, monthly_budget_usd, enabled,
    acknowledge_paid_requests?} creates or updates the campaign (manager)."""
    action = Action.MANAGE_PROJECT if request.method == "POST" else Action.VIEW_PROJECT
    project, error = _authorized_project(request, organization_id, project_id, action)
    if error:
        return error
    if request.method == "POST":
        try:
            data = _body(request, 1024)
            if not {"cadence", "monthly_budget_usd", "enabled"} <= set(data) <= {
                    "cadence", "monthly_budget_usd", "enabled", "acknowledge_paid_requests"}:
                raise ValidationError("Unexpected fields.")
            campaign, created = save_campaign(project=project, actor=request.user, cadence=data["cadence"],
                                              monthly_budget_usd=data["monthly_budget_usd"], enabled=data["enabled"],
                                              acknowledge_paid_requests=data.get("acknowledge_paid_requests", False))
        except PermissionDenied:
            return _error("Rank tracking is unavailable.", HTTPStatus.FORBIDDEN)
        except (UnicodeError, ValueError, ValidationError):
            return _error("Choose daily, every 3 days or weekly, a monthly budget cap up to USD 1000 as a decimal "
                          "string and, to enable it, acknowledge paid SERP requests.", HTTPStatus.BAD_REQUEST)
        return _response({"project_id": project.pk, "campaign": campaign_summary(campaign, request.user)},
                          HTTPStatus.CREATED if created else HTTPStatus.OK)
    markets = provider_markets()
    campaign = RankTrackingCampaign.objects.filter(project=project).first()
    rows = TrackedKeyword.objects.filter(project=project).order_by("keyword", "id")[:MAX_KEYWORDS]
    return _response({"project_id": project.pk, "campaign": campaign_summary(campaign, request.user),
                      "keywords": [keyword_summary(item, request.user, markets) for item in rows],
                      "provider_available": markets is not None,
                      # C03.6a: the reviewed location/language labels for the keyword form (the SERP page serves the
                      # same labels to viewers); null while SERP collection is unavailable.
                      "markets": markets,
                      "limits": {"max_keywords": MAX_KEYWORDS, "max_tags": MAX_TAGS, "max_tag_length": MAX_TAG_LENGTH,
                                 "cadences": list(CADENCE_DAYS), "devices": list(DEVICES),
                                 "max_monthly_budget_usd": "1000",
                                 # C03.6d1: rows per bulk add request and Search Console candidates per read.
                                 "max_bulk_rows": MAX_BULK_ROWS, "max_gsc_candidates": MAX_GSC_CANDIDATES}})


@require_GET
def project_rank_tracking_cost_preview(request, organization_id, project_id):
    """GET ?cadence=&monthly_budget_usd= (both optional) previews the monthly estimate (viewer); nothing is saved."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    params = request.GET
    try:
        if not set(params) <= {"cadence", "monthly_budget_usd"} or any(len(params.getlist(k)) != 1 for k in params):
            raise ValidationError("Unexpected parameters.")
        preview = cost_preview(project=project, cadence=params.get("cadence"),
                               monthly_budget_usd=params.get("monthly_budget_usd"))
    except ValidationError:
        return _error("Preview daily, every 3 days or weekly and a monthly budget cap up to USD 1000 as a decimal.",
                      HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **preview})


def _tag_device_filters(params):
    """(tag, device) from optional single `tag` and `device` query parameters; ValidationError otherwise."""
    if not set(params) <= {"tag", "device"} or any(len(params.getlist(k)) != 1 for k in params):
        raise ValidationError("Unexpected parameters.")
    device = params.get("device")
    if device is not None and device not in DEVICES:
        raise ValidationError("Unknown device.")
    return (normalize_tags([params["tag"]])[0] if "tag" in params else None), device


@require_GET
def project_rank_tracking_metrics(request, organization_id, project_id):
    """GET ?tag=&device= (both optional) serves the C03.4a metrics from stored observations (viewer)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    try:
        tag, device = _tag_device_filters(request.GET)
    except ValidationError:
        return _error(f"Filter by one tag of up to {MAX_TAG_LENGTH} characters and desktop or mobile.",
                      HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **project_metrics(project, tag=tag, device=device)})


@require_GET
def project_rank_tracking_volatility(request, organization_id, project_id):
    """GET ?tag=&device= (both optional) serves the C21.1 SERP volatility from stored observations (viewer)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    try:
        tag, device = _tag_device_filters(request.GET)
    except ValidationError:
        return _error(f"Filter by one tag of up to {MAX_TAG_LENGTH} characters and desktop or mobile.",
                      HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **project_volatility(project, tag=tag, device=device)})


@require_GET
def project_rank_tracking_alerts(request, organization_id, project_id):
    """GET (no parameters) lists the rank alert conditions of the last 30 days from stored samples (viewer)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    if request.GET:
        return _error("This read takes no parameters.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **recent_alerts(project)})


@require_GET
def project_rank_tracking_history(request, organization_id, project_id):
    """GET ?keyword_id= (required) serves one tracked keyword's C03.6f1 rank history and change markers (viewer)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    params = request.GET
    value = params.get("keyword_id", "")
    if (set(params) != {"keyword_id"} or len(params.getlist("keyword_id")) != 1
            or not re.fullmatch(r"[1-9][0-9]{0,17}", value)):
        return _error("Choose one tracked keyword by its id.", HTTPStatus.BAD_REQUEST)
    keyword = TrackedKeyword.objects.filter(project=project, pk=int(value)).first()
    if keyword is None:
        return _error("Tracked keyword not found.", HTTPStatus.NOT_FOUND)
    return _response({"project_id": project.pk, **keyword_history(project, keyword)})


@require_GET
def project_rank_tracking_title_rewrites(request, organization_id, project_id):
    """GET (no parameters) serves the C27.1a shown-vs-crawled title comparison from stored samples and crawls (viewer)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    if request.GET:
        return _error("This read takes no parameters.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **project_title_rewrites(project)})


_KEYWORD_FIELDS = {"keyword", "location_code", "language_code", "device"}


@require_POST
def project_rank_tracking_keywords(request, organization_id, project_id):
    """POST {keyword, location_code, language_code, device, tags?, target_url?} tracks one keyword (manager)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        data = _body(request, 4096)
        if not _KEYWORD_FIELDS <= set(data) <= _KEYWORD_FIELDS | {"tags", "target_url"}:
            raise ValidationError("Unexpected fields.")
        item = add_keyword(project=project, actor=request.user, **data)
    except KeywordConflict:
        return _error("This keyword is already tracked for this market and device.", HTTPStatus.CONFLICT)
    except PermissionDenied:
        return _error("Rank tracking is unavailable.", HTTPStatus.FORBIDDEN)
    except (UnicodeError, ValueError, ValidationError):
        return _error("Enter a plain keyword of up to 200 characters, a location and language code, desktop or "
                      f"mobile, up to {MAX_TAGS} tags, an optional page URL in this project and at most "
                      f"{MAX_KEYWORDS} keywords per project.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, "keyword": keyword_summary(item, request.user, provider_markets())},
                     HTTPStatus.CREATED)


@require_POST
def project_rank_tracking_keywords_bulk(request, organization_id, project_id):
    """POST {keywords: [{keyword, location_code, language_code, device, tags?, target_url?}, …]} (1–100 rows) adds
    each row it can (manager); 200 with one result per row, so duplicates and invalid rows never fail the others."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        data = _body(request, BULK_BODY_LIMIT)
        if set(data) != {"keywords"}:
            raise ValidationError("Unexpected fields.")
        results, counts, added = add_keywords(project=project, actor=request.user, rows=data["keywords"])
    except PermissionDenied:
        return _error("Rank tracking is unavailable.", HTTPStatus.FORBIDDEN)
    except (UnicodeError, ValueError, ValidationError):
        return _error(f"Send 1 to {MAX_BULK_ROWS} keywords in a keywords list.", HTTPStatus.BAD_REQUEST)
    markets = provider_markets()
    return _response({"project_id": project.pk, "counts": counts, "results": [
        {**row, "keyword": None if row["keyword"] is None else keyword_summary(row["keyword"], request.user, markets)}
        for row in results]})


@require_POST
def project_rank_tracking_apply_keyword_list(request, organization_id, project_id):
    """POST {list_id, location_code, language_code, device, tags?} tracks every keyword of one of the organization's
    shared keyword lists (C17.2b, manager of this project) under the bulk-add rules; 200 with one result per keyword."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        data = _body(request, 4096)
        if not {"list_id", "location_code", "language_code", "device"} <= set(data) <= {
                "list_id", "location_code", "language_code", "device", "tags"}:
            raise ValidationError("Unexpected fields.")
        list_id = data.pop("list_id")
        if type(list_id) is not int or not 1 <= list_id < 10**18:
            raise ValidationError("Choose a keyword list.")
        keyword_list = SharedKeywordList.objects.filter(pk=list_id, organization_id=project.organization_id).first()
        if keyword_list is None:
            return _error("Keyword list not found.", HTTPStatus.NOT_FOUND)
        results, counts = apply_keyword_list(project=project, actor=request.user, keyword_list=keyword_list, **data)
    except PermissionDenied:
        return _error("Rank tracking is unavailable.", HTTPStatus.FORBIDDEN)
    except (UnicodeError, ValueError, ValidationError):
        return _error("Choose a non-empty keyword list, a location and language code, desktop or mobile and up to "
                      f"{MAX_TAGS} tags.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, "list_id": keyword_list.pk, "counts": counts, "results": results})


@require_GET
def project_rank_tracking_gsc_candidates(request, organization_id, project_id):
    """GET ?location_code=&language_code=&device= proposes stored Search Console queries not yet tracked for that
    market and device (viewer, as the Search Console performance read); nothing is fetched or saved."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    params = request.GET
    try:
        if set(params) != {"location_code", "language_code", "device"} or any(
                len(params.getlist(k)) != 1 for k in params) or not re.fullmatch(r"[1-9][0-9]{0,8}",
                                                                                  params["location_code"]):
            raise ValidationError("Unexpected parameters.")
        market = normalize_market(int(params["location_code"]), params["language_code"], params["device"])
    except ValidationError:
        return _error("Choose a location code, a language code and desktop or mobile.", HTTPStatus.BAD_REQUEST)
    location_code, language_code, device = market
    return _response({"project_id": project.pk, **project_gsc_candidates(
        project, location_code=location_code, language_code=language_code, device=device)})


@require_GET
def project_rank_tracking_competitor_candidates(request, organization_id, project_id):
    """GET (no parameters) proposes sites that repeat in the returned top 10 of this project's tracked keywords
    (C06.4a, viewer); nothing is fetched or saved, and adding a competitor stays a manager's configuration change."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    if request.GET:
        return _error("This read takes no parameters.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **project_competitor_candidates(project)})


@require_GET
def project_rank_tracking_keyword_gap(request, organization_id, project_id):
    """GET `?competitor=<configured site>` (repeat up to 4 times; none = the first 4 configured) compares this
    project's stored top-10 samples with its configured competitors (C07.1a, viewer); nothing is fetched or saved."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    if set(request.GET) - {"competitor"}:
        return _error("Only competitor parameters are accepted.", HTTPStatus.BAD_REQUEST)
    try:
        data = project_keyword_gap(project, request.GET.getlist("competitor"))
    except ValueError:
        return _error("Choose up to four configured competitor sites.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **data})


@require_GET
def project_backlink_link_gap(request, organization_id, project_id):
    """GET `?competitor=<configured site>` (repeat up to 4 times; none = the first 4 configured) compares this
    project's stored backlink index sample with its configured competitors' samples (C07.2, viewer); nothing is
    fetched or saved."""
    project, error = _authorized_project(request, organization_id, project_id, Action.VIEW_PROJECT)
    if error:
        return error
    if set(request.GET) - {"competitor"}:
        return _error("Only competitor parameters are accepted.", HTTPStatus.BAD_REQUEST)
    try:
        data = project_link_gap(project, request.GET.getlist("competitor"))
    except ValueError:
        return _error("Choose up to four configured competitor sites.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, **data})


@require_http_methods(["PATCH", "DELETE"])
def project_rank_tracking_keyword(request, organization_id, project_id, keyword_id):
    """PATCH {tags?, target_url?} changes one tracked keyword; DELETE stops tracking it (manager)."""
    project, error = _authorized_project(request, organization_id, project_id, Action.MANAGE_PROJECT)
    if error:
        return error
    try:
        if request.method == "DELETE":
            delete_keyword(project=project, actor=request.user, keyword_id=keyword_id)
            return _response({"project_id": project.pk, "deleted_keyword_id": keyword_id})
        item = update_keyword(project=project, actor=request.user, keyword_id=keyword_id,
                              changes=_body(request, 4096))
    except TrackedKeyword.DoesNotExist:
        return _error("Tracked keyword not found.", HTTPStatus.NOT_FOUND)
    except PermissionDenied:
        return _error("Rank tracking is unavailable.", HTTPStatus.FORBIDDEN)
    except (UnicodeError, ValueError, ValidationError):
        return _error(f"Change up to {MAX_TAGS} tags or a page URL in this project.", HTTPStatus.BAD_REQUEST)
    return _response({"project_id": project.pk, "keyword": keyword_summary(item, request.user, provider_markets())})
