"""C04.1c crawl page membership compare (`crawl-pages-compare-v1`): which in-scope page URLs were gained or lost
between two completed crawls of one project, classified by the shared `snapshot_diff` vocabulary.

Membership only, read at request time from stored `CrawlPageSnapshot` rows (no model, nothing is built or written).
Per crawl each URL is one of:
- `page`: answered 2xx, or 304 reusing the prior copy (an unchanged page is still a page);
- `not_a_page`: requested and answered with a redirect elsewhere, 404 or 410 (a definite answer);
- `unknown_status`: any other answer (5xx, 429, 403, 304 without a reused copy…), so unknown;
- `fetch_failed`: requested but the fetch failed (`error_category`), so unknown;
- `not_attempted`: not in this crawl.
A URL missing as a page is `new`/`lost` only when that crawl answered it definitely (`not_a_page`) or was complete for
its crawl scope with the same seeds as the other crawl and no unknown answer; otherwise it `entered`/`left` the
crawled set.
"""
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.db.models import Q
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .diagnostics import _coverage
from .findings import in_scope_page_url
from .models import CrawlRun
from .site_health_api import _SCORABLE, _crawl_id, _error, _response
from .snapshot_diff import ABSENT, STATES, classify

METHOD = "crawl-pages-compare-v1"
PAGE, NOT_A_PAGE, UNKNOWN_STATUS, FETCH_FAILED, NOT_ATTEMPTED = (
    "page", "not_a_page", "unknown_status", "fetch_failed", "not_attempted")
_RANK = {PAGE: 4, NOT_A_PAGE: 3, UNKNOWN_STATUS: 2, FETCH_FAILED: 1}
_GONE = frozenset({404, 410})
RULES = (
    "a page is an in-scope URL (no query or fragment) that answered 2xx, or 304 reusing its earlier copy",
    "a URL that redirected elsewhere or answered 404/410 is not a page in that crawl; any other answer (5xx, 429, "
    "403 …) or a failed fetch is unknown",
    "new/lost only when the crawl lacking the page answered that URL with a redirect, 404 or 410, or was complete "
    "for its crawl scope with the same seed URLs as the other crawl and no unknown answer; otherwise entered/left "
    "the crawled set, which says nothing about the site",
    "lost means no longer found as a page by the crawl, never that the page was deleted",
    "without an earlier completed crawl every page is no_baseline",
)


def memberships(pages, in_scope):
    """URL -> {observation, status_code} for one crawl's page rows; `in_scope(url)` filters URLs.

    A redirected request makes its requested URL `not_a_page` and its final URL a `page` when that answered 2xx.
    Where rows disagree on a URL the strongest observation wins (page > not_a_page > fetch_failed).
    """
    found = {}

    def note(url, observation, status_code):
        if url and in_scope(url) and _RANK[observation] > _RANK.get(found.get(url, {}).get("observation"), 0):
            found[url] = {"observation": observation, "status_code": status_code}

    for page in pages:
        if page.error_category:
            note(page.requested_url, FETCH_FAILED, None)
            continue
        final = page.final_url or page.requested_url
        status = page.status_code
        ok = status is not None and (200 <= status <= 299 or (status == 304 and page.reused_from_id is not None))
        note(final, PAGE if ok else NOT_A_PAGE if status in _GONE else UNKNOWN_STATUS, status)
        if final != page.requested_url:
            note(page.requested_url, NOT_A_PAGE, status)
    return found


def absence_complete(found, coverage_state, seeds_match):
    """Whether a page missing from this crawl's memberships is definitely not there. An unknown answer may hide links
    to pages only reachable through it, so it counts like a page failure."""
    return (seeds_match and coverage_state == "complete_for_crawl_scope"
            and all(item["observation"] != UNKNOWN_STATUS for item in found.values()))


def _definite(item, complete):
    """Whether this crawl's lack of the page is definite: it answered the URL with a redirect/404/410, or it was
    complete and its answer for that URL was not unknown."""
    return item["observation"] == NOT_A_PAGE or (
        complete and item["observation"] not in {FETCH_FAILED, UNKNOWN_STATUS})


def compare_memberships(base, target, *, base_complete, target_complete):
    """Rows `{url, state, base, target}` (URL order) and counts for every URL that is a page in either crawl.

    `base` None means no baseline. `*_complete` says whether that crawl's absence of a page is definite."""
    counts = dict.fromkeys(STATES, 0)
    rows = []
    missing = {"observation": NOT_ATTEMPTED, "status_code": None}
    urls = {url for side in (base or {}, target) for url, item in side.items() if item["observation"] == PAGE}
    for url in sorted(urls):
        before, after = (base or {}).get(url, missing), target.get(url, missing)
        if base is None:
            state = "no_baseline"
        else:
            state = classify(True if before["observation"] == PAGE else ABSENT,
                             True if after["observation"] == PAGE else ABSENT, higher_is_better=True,
                             before_complete=_definite(before, base_complete),
                             after_complete=_definite(after, target_complete))
        counts[state] += 1
        rows.append({"url": url, "state": state, "base": None if base is None else before, "target": after})
    return rows, counts


def _eligible(project):
    return (CrawlRun.objects.filter(project=project, completed_at__isnull=False, job__status__in=_SCORABLE)
            .exclude(job__cancellation__isnull=False).select_related("job"))


def _summary(run, coverage):
    return {"crawl_run_id": run.pk, "crawl_completed_at": run.completed_at.isoformat(), "status": run.job.status,
            "coverage_state": coverage["state"], "coverage_reasons": coverage["reasons"],
            "pages_attempted": run.pages_attempted, "page_limit": run.page_limit}


def crawl_pages_compare(project, base_run, target_run):
    """Compare one project's two eligible crawls (`base_run` None = no baseline)."""
    def side(run):
        pages = list(run.pages.order_by("pk"))
        return memberships(pages, lambda url: in_scope_page_url(project, url)), _coverage(run, pages)

    target, target_coverage = side(target_run)
    base, base_coverage = side(base_run) if base_run is not None else (None, None)
    seeds_match = base_run is not None and (sorted(base_run.job.input_snapshot.get("seeds", []))
                                            == sorted(target_run.job.input_snapshot.get("seeds", [])))
    rows, counts = compare_memberships(
        base, target,
        base_complete=base is not None and absence_complete(base, base_coverage["state"], seeds_match),
        target_complete=absence_complete(target, target_coverage["state"], seeds_match))
    return {"method": METHOD, "base": None if base_run is None else _summary(base_run, base_coverage),
            "target": _summary(target_run, target_coverage), "seeds_match": seeds_match if base_run else None,
            "counts": counts, "rows": rows, "methodology": {"method": METHOD, "rules": list(RULES)}}


@require_GET
def project_crawl_pages_compare(request, organization_id, project_id):
    """GET ?target=<crawl_run_id>[&base=<crawl_run_id>] (viewer): pages gained/lost between two crawls; without
    `base`, the project's previous eligible crawl before the target."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Crawl comparison is unavailable.", HTTPStatus.FORBIDDEN)
    try:
        keys = set(request.GET)
        if "target" not in keys or keys - {"base", "target"} or any(len(request.GET.getlist(k)) != 1 for k in keys):
            raise ValidationError("Choose crawls.")
        target_id = _crawl_id(request.GET["target"])
        base_id = _crawl_id(request.GET["base"]) if "base" in keys else None
        if base_id == target_id:
            raise ValidationError("Choose two different crawls.")
    except ValidationError:
        return _error("Choose two different crawls from this project.", HTTPStatus.BAD_REQUEST)
    eligible = _eligible(project)
    target_run = eligible.filter(pk=target_id).first()
    if target_run is None:
        return _error("Crawl not found.", HTTPStatus.NOT_FOUND)
    if base_id is not None:
        base_run = eligible.filter(pk=base_id).first()
        if base_run is None:
            return _error("Crawl not found.", HTTPStatus.NOT_FOUND)
    else:
        base_run = (eligible.filter(Q(completed_at__lt=target_run.completed_at)
                                    | Q(completed_at=target_run.completed_at, pk__lt=target_run.pk))
                    .order_by("-completed_at", "-pk").first())
    return _response({"project_id": project.pk, **crawl_pages_compare(project, base_run, target_run)})
