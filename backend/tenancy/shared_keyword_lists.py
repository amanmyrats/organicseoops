"""Organization-shared keyword lists (C17.2a).

A list stores keyword text only (no project id, URL, rank or provider data), so sharing it with the organization
cannot leak project data. Every member reads; owner, admin and member write; a viewer cannot.
"""
from http import HTTPStatus

from django.core.exceptions import ValidationError
from django.db import transaction
from django.views.decorators.http import require_http_methods

from .api import _authenticated, _error, _get_organization, _payload, _response, _role
from .models import MembershipRole, Organization, SharedKeywordList

MAX_LISTS = 20
MAX_NAME_LENGTH = 60
MAX_KEYWORDS = 200
WRITE_ROLES = {MembershipRole.OWNER, MembershipRole.ADMIN, MembershipRole.MEMBER}


class ListConflict(ValidationError):
    pass


def _list_name(value):
    name = " ".join(value.split()) if type(value) is str else ""
    if not name or len(name) > MAX_NAME_LENGTH or any(ord(char) < 32 or ord(char) == 127 for char in name):
        raise ValidationError("A keyword list needs a name of up to 60 characters.")
    return name


def normalize_keywords(value):
    """Plain keywords under the rank-tracking rules, de-duplicated case-insensitively, in the given order."""
    from jobs.rank_tracking import normalize_keyword
    if type(value) is not list or len(value) > MAX_KEYWORDS:
        raise ValidationError("A keyword list holds up to 200 keywords.")
    keywords, seen = [], set()
    for item in value:
        keyword = normalize_keyword(item)
        if keyword.casefold() not in seen:
            seen.add(keyword.casefold())
            keywords.append(keyword)
    return keywords


def list_payload(keyword_list):
    return {"list_id": keyword_list.pk, "name": keyword_list.name, "keywords": keyword_list.keywords,
            "keyword_count": len(keyword_list.keywords), "updated_at": keyword_list.updated_at.isoformat()}


def _locked_organization(organization):
    # The row lock serialises list creation (cap and duplicate-name checks) within one organization.
    return Organization.objects.select_for_update().get(pk=organization.pk)


def create_list(*, organization, name, keywords):
    name, keywords = _list_name(name), normalize_keywords(keywords)
    with transaction.atomic():
        locked = _locked_organization(organization)
        lists = SharedKeywordList.objects.filter(organization=locked)
        if lists.count() >= MAX_LISTS:
            raise ValidationError(f"An organization can keep at most {MAX_LISTS} keyword lists.")
        if lists.filter(name__iexact=name).exists():
            raise ListConflict("A keyword list with this name already exists.")
        return SharedKeywordList.objects.create(organization=locked, name=name, keywords=keywords)


def update_list(*, organization, list_id, changes):
    name = _list_name(changes["name"]) if "name" in changes else None
    keywords = normalize_keywords(changes["keywords"]) if "keywords" in changes else None
    with transaction.atomic():
        locked = _locked_organization(organization)
        keyword_list = SharedKeywordList.objects.filter(pk=list_id, organization=locked).first()
        if keyword_list is None:
            raise SharedKeywordList.DoesNotExist
        if name is not None:
            if SharedKeywordList.objects.filter(organization=locked, name__iexact=name).exclude(
                    pk=keyword_list.pk).exists():
                raise ListConflict("A keyword list with this name already exists.")
            keyword_list.name = name
        if keywords is not None:
            keyword_list.keywords = keywords
        keyword_list.save()
        return keyword_list


def _organization_or_error(request, organization_id, *, write):
    if not _authenticated(request):
        return None, _error("Authentication required.", status=HTTPStatus.UNAUTHORIZED)
    organization = _get_organization(request, organization_id)
    if organization is None:
        return None, _error("Organization not found.", status=HTTPStatus.NOT_FOUND)
    if write and _role(organization, request.user) not in WRITE_ROLES:
        return None, _error("Your role cannot change keyword lists.", status=HTTPStatus.FORBIDDEN)
    return organization, None


_INPUT_ERROR = ("Enter a list name of up to 60 characters and up to 200 plain keywords of up to 200 characters "
                "each; an organization keeps at most 20 lists.")


@require_http_methods(["GET", "POST"])
def keyword_lists(request, organization_id):
    organization, error = _organization_or_error(request, organization_id, write=request.method == "POST")
    if error:
        return error
    if request.method == "GET":
        lists = SharedKeywordList.objects.filter(organization=organization)[:MAX_LISTS]
        return _response({"organization_id": organization.pk, "max_lists": MAX_LISTS, "max_keywords": MAX_KEYWORDS,
                          "lists": [list_payload(item) for item in lists]})
    try:
        payload = _payload(request, allowed={"name", "keywords"}, required={"name"})
        keyword_list = create_list(organization=organization, name=payload["name"],
                                   keywords=payload.get("keywords", []))
    except ListConflict:
        return _error("A keyword list with this name already exists.", status=HTTPStatus.CONFLICT)
    except ValidationError:
        return _error(_INPUT_ERROR)
    return _response({"list": list_payload(keyword_list)}, status=HTTPStatus.CREATED)


@require_http_methods(["GET", "PATCH", "DELETE"])
def keyword_list(request, organization_id, list_id):
    organization, error = _organization_or_error(request, organization_id, write=request.method != "GET")
    if error:
        return error
    try:
        if request.method == "GET":
            item = SharedKeywordList.objects.filter(pk=list_id, organization=organization).first()
            if item is None:
                raise SharedKeywordList.DoesNotExist
            return _response({"list": list_payload(item)})
        if request.method == "DELETE":
            deleted, _ = SharedKeywordList.objects.filter(pk=list_id, organization=organization).delete()
            if not deleted:
                raise SharedKeywordList.DoesNotExist
            return _response({"deleted_list_id": list_id})
        payload = _payload(request, allowed={"name", "keywords"})
        if not payload:
            raise ValidationError("Send a name or keywords.")
        item = update_list(organization=organization, list_id=list_id, changes=payload)
    except SharedKeywordList.DoesNotExist:
        return _error("Keyword list not found.", status=HTTPStatus.NOT_FOUND)
    except ListConflict:
        return _error("A keyword list with this name already exists.", status=HTTPStatus.CONFLICT)
    except ValidationError:
        return _error(_INPUT_ERROR)
    return _response({"list": list_payload(item)})
