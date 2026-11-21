"""Organization portfolios: named groups of projects with a per-viewer summary (C17.2c).

A portfolio row stores only a name and project links. Every project that is shown, counted or summed comes from
``Project.objects.for_user`` for the caller, so a project the viewer cannot access never appears in rows, counts
or totals, and nothing is cached across viewers. Every member reads; owner, admin and member write; a viewer
cannot. An editor replaces only the projects they can see: members they cannot see are kept untouched.
"""
from http import HTTPStatus

from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Count
from django.views.decorators.http import require_http_methods

from .api import _authenticated, _error, _get_organization, _payload, _response, _role
from .models import MembershipRole, Organization, Portfolio, PortfolioProject, Project

MAX_PORTFOLIOS = 20
MAX_NAME_LENGTH = 60
MAX_PROJECTS = 50
WRITE_ROLES = {MembershipRole.OWNER, MembershipRole.ADMIN, MembershipRole.MEMBER}

SUMMARY_METHOD = ("Projects: the portfolio's projects you can access. Tracked keywords: the sum of each project's "
                  "tracked keywords. Site health: the latest stored site health score of each project; the average "
                  "covers scored projects only, rounded to one decimal, and is empty when no project is scored.")


class PortfolioConflict(ValidationError):
    pass


def _portfolio_name(value):
    name = " ".join(value.split()) if type(value) is str else ""
    if not name or len(name) > MAX_NAME_LENGTH or any(ord(char) < 32 or ord(char) == 127 for char in name):
        raise ValidationError("A portfolio needs a name of up to 60 characters.")
    return name


def _project_ids(value):
    if type(value) is not list or len(value) > MAX_PROJECTS or any(type(item) is not int or item < 1 for item in value):
        raise ValidationError("A portfolio holds up to 50 projects.")
    return list(dict.fromkeys(value))


def _visible_projects(organization, user):
    return Project.objects.for_user(user).filter(organization=organization)


def _locked_organization(organization):
    # The row lock serialises portfolio creation and edits (cap and duplicate-name checks) within one organization.
    return Organization.objects.select_for_update().get(pk=organization.pk)


def _set_projects(portfolio, organization, user, project_ids):
    """Make the visible members equal ``project_ids``; members the editor cannot see stay as they are."""
    visible = {project.pk for project in _visible_projects(organization, user)}
    if not set(project_ids) <= visible:
        raise Project.DoesNotExist
    current = set(PortfolioProject.objects.filter(portfolio=portfolio).values_list("project_id", flat=True))
    hidden = current - visible
    if len(hidden) + len(project_ids) > MAX_PROJECTS:
        raise ValidationError("A portfolio holds up to 50 projects.")
    PortfolioProject.objects.filter(portfolio=portfolio, project_id__in=current & visible - set(project_ids)).delete()
    for project_id in project_ids:
        if project_id not in current:
            PortfolioProject.objects.create(portfolio=portfolio, project_id=project_id)


def create_portfolio(*, organization, user, name, project_ids):
    name, project_ids = _portfolio_name(name), _project_ids(project_ids)
    with transaction.atomic():
        locked = _locked_organization(organization)
        portfolios = Portfolio.objects.filter(organization=locked)
        if portfolios.count() >= MAX_PORTFOLIOS:
            raise ValidationError(f"An organization can keep at most {MAX_PORTFOLIOS} portfolios.")
        if portfolios.filter(name__iexact=name).exists():
            raise PortfolioConflict("A portfolio with this name already exists.")
        portfolio = Portfolio.objects.create(organization=locked, name=name)
        _set_projects(portfolio, locked, user, project_ids)
        return portfolio


def update_portfolio(*, organization, user, portfolio_id, changes):
    name = _portfolio_name(changes["name"]) if "name" in changes else None
    project_ids = _project_ids(changes["project_ids"]) if "project_ids" in changes else None
    with transaction.atomic():
        locked = _locked_organization(organization)
        portfolio = Portfolio.objects.filter(pk=portfolio_id, organization=locked).first()
        if portfolio is None:
            raise Portfolio.DoesNotExist
        if name is not None:
            if Portfolio.objects.filter(organization=locked, name__iexact=name).exclude(pk=portfolio.pk).exists():
                raise PortfolioConflict("A portfolio with this name already exists.")
            portfolio.name = name
            portfolio.save(update_fields=["name", "updated_at"])
        if project_ids is not None:
            _set_projects(portfolio, locked, user, project_ids)
            portfolio.save(update_fields=["updated_at"])
        return portfolio


def _member_ids(portfolio_ids, visible_ids):
    members = {}
    for portfolio_id, project_id in PortfolioProject.objects.filter(
            portfolio_id__in=portfolio_ids, project_id__in=visible_ids).values_list("portfolio_id", "project_id"):
        members.setdefault(portfolio_id, []).append(project_id)
    return members


def portfolio_payload(portfolio, project_ids):
    return {"portfolio_id": portfolio.pk, "name": portfolio.name, "project_ids": sorted(project_ids),
            "project_count": len(project_ids), "updated_at": portfolio.updated_at.isoformat()}


def _payloads(organization, user, portfolios):
    visible_ids = list(_visible_projects(organization, user).values_list("pk", flat=True))
    members = _member_ids([portfolio.pk for portfolio in portfolios], visible_ids)
    return [portfolio_payload(portfolio, members.get(portfolio.pk, [])) for portfolio in portfolios]


def portfolio_summary(*, organization, user, portfolio):
    """Rows and totals over the viewer's visible projects only (deterministic; no provider numbers)."""
    from jobs.models import SiteHealthSnapshot, TrackedKeyword
    visible = {project.pk: project for project in _visible_projects(organization, user)}
    project_ids = sorted(PortfolioProject.objects.filter(
        portfolio=portfolio, project_id__in=list(visible)).values_list("project_id", flat=True))
    keywords = dict(TrackedKeyword.objects.filter(project_id__in=project_ids).values_list("project_id").annotate(
        total=Count("pk")))
    health = {snapshot.project_id: snapshot for snapshot in SiteHealthSnapshot.objects.filter(
        project_id__in=project_ids).order_by("project_id", "-created_at", "-id").distinct("project_id")}
    rows, scores = [], []
    for project_id in project_ids:
        snapshot = health.get(project_id)
        if snapshot is not None and snapshot.score is not None:
            scores.append(snapshot.score)
        rows.append({"project_id": project_id, "name": visible[project_id].name,
                     "canonical_origin": visible[project_id].canonical_origin,
                     "tracked_keywords": keywords.get(project_id, 0),
                     "site_health_score": snapshot.score if snapshot else None,
                     "site_health_band": snapshot.band if snapshot else None,
                     "site_health_at": snapshot.created_at.isoformat() if snapshot else None})
    return {"portfolio_id": portfolio.pk, "name": portfolio.name, "method": SUMMARY_METHOD, "rows": rows,
            "totals": {"projects": len(rows), "tracked_keywords": sum(row["tracked_keywords"] for row in rows),
                       "scored_projects": len(scores),
                       "average_site_health_score": round(sum(scores) / len(scores), 1) if scores else None}}


def _organization_or_error(request, organization_id, *, write):
    if not _authenticated(request):
        return None, _error("Authentication required.", status=HTTPStatus.UNAUTHORIZED)
    organization = _get_organization(request, organization_id)
    if organization is None:
        return None, _error("Organization not found.", status=HTTPStatus.NOT_FOUND)
    if write and _role(organization, request.user) not in WRITE_ROLES:
        return None, _error("Your role cannot change portfolios.", status=HTTPStatus.FORBIDDEN)
    return organization, None


_INPUT_ERROR = ("Enter a portfolio name of up to 60 characters and up to 50 projects; an organization keeps at "
                "most 20 portfolios.")


@require_http_methods(["GET", "POST"])
def portfolios(request, organization_id):
    organization, error = _organization_or_error(request, organization_id, write=request.method == "POST")
    if error:
        return error
    if request.method == "GET":
        items = list(Portfolio.objects.filter(organization=organization)[:MAX_PORTFOLIOS])
        return _response({"organization_id": organization.pk, "max_portfolios": MAX_PORTFOLIOS,
                          "max_projects": MAX_PROJECTS,
                          "portfolios": _payloads(organization, request.user, items)})
    try:
        payload = _payload(request, allowed={"name", "project_ids"}, required={"name"})
        portfolio = create_portfolio(organization=organization, user=request.user, name=payload["name"],
                                     project_ids=payload.get("project_ids", []))
    except PortfolioConflict:
        return _error("A portfolio with this name already exists.", status=HTTPStatus.CONFLICT)
    except Project.DoesNotExist:
        return _error("Project not found.", status=HTTPStatus.NOT_FOUND)
    except ValidationError:
        return _error(_INPUT_ERROR)
    return _response({"portfolio": _payloads(organization, request.user, [portfolio])[0]},
                     status=HTTPStatus.CREATED)


@require_http_methods(["GET", "PATCH", "DELETE"])
def portfolio(request, organization_id, portfolio_id):
    organization, error = _organization_or_error(request, organization_id, write=request.method != "GET")
    if error:
        return error
    try:
        item = Portfolio.objects.filter(pk=portfolio_id, organization=organization).first()
        if item is None:
            raise Portfolio.DoesNotExist
        if request.method == "DELETE":
            item.delete()
            return _response({"deleted_portfolio_id": portfolio_id})
        if request.method == "PATCH":
            payload = _payload(request, allowed={"name", "project_ids"})
            if not payload:
                raise ValidationError("Send a name or project_ids.")
            item = update_portfolio(organization=organization, user=request.user, portfolio_id=portfolio_id,
                                    changes=payload)
        return _response({"portfolio": _payloads(organization, request.user, [item])[0]})
    except Portfolio.DoesNotExist:
        return _error("Portfolio not found.", status=HTTPStatus.NOT_FOUND)
    except Project.DoesNotExist:
        return _error("Project not found.", status=HTTPStatus.NOT_FOUND)
    except PortfolioConflict:
        return _error("A portfolio with this name already exists.", status=HTTPStatus.CONFLICT)
    except ValidationError:
        return _error(_INPUT_ERROR)


@require_http_methods(["GET"])
def portfolio_summary_view(request, organization_id, portfolio_id):
    organization, error = _organization_or_error(request, organization_id, write=False)
    if error:
        return error
    item = Portfolio.objects.filter(pk=portfolio_id, organization=organization).first()
    if item is None:
        return _error("Portfolio not found.", status=HTTPStatus.NOT_FOUND)
    return _response(portfolio_summary(organization=organization, user=request.user, portfolio=item))
