"""C12.1 crawl statistics (`crawl-statistics-v1`): internal-link importance, crawl depth, link structure, sitemap versus
crawled pages, and canonical / hreflang / markup distributions for one completed crawl of one project.

Read at request time from the stored `CrawlPageSnapshot` rows and `CrawlRun.discovery` (no model, nothing is written,
no request leaves the platform). Depth, inbound-link, orphan and sitemap-flag rules are the ones `diagnostics` already
applies (`_coverage`, `_link_edges`); this module adds the importance score and the aggregates. Everything is relative
to this crawl's page budget (at most 25 pages), never a statement about the whole site.

A *page* is a crawled row that answered 2xx (or 304 reusing its earlier copy) and did not fail; a redirected request
counts as the page it ended on. Failed fetches, 404/410 and other answers are never ranked or counted in a
distribution; they are not hidden either (`pages_counted` against `pages_attempted`).
"""
import re
from collections import Counter, deque
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .crawl_pages_compare import _eligible
from .crawling import CrawlScope, FetchDenied
from .diagnostics import _coverage, _link_edges, _schema_observation
from .site_health_api import _crawl_id, _error, _response

METHOD = "crawl-statistics-v1"
DAMPING = 0.85
MAX_ITERATIONS = 100
TOLERANCE = 1e-10
MAX_LISTED = 50
_HREFLANG_CODE = re.compile(r"^(x-default|[a-z]{2,3}(-[a-z0-9]{2,8}){0,3})$")
RULES = (
    "pages are crawled URLs that answered 2xx (or 304 reusing an earlier copy) without a failed fetch; a redirected "
    "request counts as the page it ended on",
    "link importance is a PageRank-style score over the internal links this crawl observed between its pages "
    "(damping 0.85, uniform start and teleport, a page without links shares its score evenly, self-links ignored); "
    "it is relative to this crawl only and is neither Google's PageRank nor a backlink metric",
    "depth is the fewest observed internal links from a crawl start URL; a page no observed link path reaches is an "
    "unreachable candidate only when the crawl was complete for its scope, otherwise unknown",
    "single-inbound and no-inbound counts use links from other crawled pages; no-inbound pages are orphan candidates "
    "relative to this crawl, never proof that no other page links to them",
    "a sitemap URL is listed as not attempted when no crawled row requested or ended on it; the crawl budget may be "
    "the reason, so it is never reported as missing",
    "crawled pages absent from the sitemap are reported only when the sitemap was read in full",
)


def _is_page(page):
    status = page.status_code
    return (not page.error_category and status is not None
            and (200 <= status <= 299 or (status == 304 and page.reused_from_id is not None)))


def link_importance(nodes, edges):
    """url -> score (sums to 1) for a graph of `nodes` with `edges` {url: set(target urls)}; deterministic."""
    order = sorted(nodes)
    count = len(order)
    if not count:
        return {}
    out = {url: sorted(edges.get(url, ())) for url in order}
    rank = dict.fromkeys(order, 1 / count)
    for _ in range(MAX_ITERATIONS):
        dangling = sum(rank[url] for url in order if not out[url])
        fresh = dict.fromkeys(order, (1 - DAMPING) / count + DAMPING * dangling / count)
        for url in order:
            for target in out[url]:
                fresh[target] += DAMPING * rank[url] / len(out[url])
        delta = sum(abs(fresh[url] - rank[url]) for url in order)
        rank = fresh
        if delta < TOLERANCE:
            break
    return rank


def _depths(entries, edges):
    depth = dict.fromkeys(entries, 0)
    pending = deque(sorted(entries))
    while pending:
        source = pending.popleft()
        for target in sorted(edges.get(source, ())):
            if target not in depth:
                depth[target] = depth[source] + 1
                pending.append(target)
    return depth


def _graph_statistics(run, pages, page_nodes, coverage):
    _lookup, all_edges, _inbound, unknown_targets = _link_edges(pages)
    nodes = {page.requested_url: page for page in page_nodes}
    edges = {url: {target for target in all_edges.get(url, ()) if target in nodes and target != url}
             for url in nodes}
    inbound = Counter(target for targets in edges.values() for target in targets)
    complete = coverage["state"] == "complete_for_crawl_scope"
    entries = {seed for seed in run.job.input_snapshot.get("seeds", []) if seed in nodes}
    for page in page_nodes:  # a seed that redirected is its page under its final URL
        if page.final_url and page.final_url in run.job.input_snapshot.get("seeds", []):
            entries.add(page.requested_url)
    depth = _depths(entries, edges)
    sitemap = run.discovery.get("sitemap_urls")
    sitemap = set(sitemap) if isinstance(sitemap, list) else set()

    scores = link_importance(nodes, edges)
    top = max(scores.values(), default=0)
    importance = sorted((
        {"url": url, "score": round(scores[url], 6), "relative": round(scores[url] / top * 100, 1) if top else 0.0,
         "inbound_links": inbound[url], "outbound_links": len(edges[url]),
         "depth": depth.get(url), "is_entry": url in entries}
        for url in nodes), key=lambda row: (-row["score"], row["url"]))

    histogram = Counter(depth.values())
    unreached = [url for url in sorted(nodes) if url not in depth]
    no_inbound = [url for url in sorted(nodes) if url not in entries and not inbound[url]]
    return {
        "coverage_state": coverage["state"],
        "entries": sorted(entries),
        "observed_links": sum(len(targets) for targets in edges.values()),
        "unobserved_internal_targets": len(unknown_targets),
        "link_importance": {"damping": DAMPING, "rows": importance[:MAX_LISTED], "rows_total": len(importance)},
        "depth": {
            "histogram": [{"depth": value, "pages": histogram[value]} for value in sorted(histogram)],
            "max_depth": max(histogram, default=None),
            "unreachable": {"state": "unreachable_candidate" if complete else "unknown_partial_coverage",
                            "pages": len(unreached), "urls": unreached[:MAX_LISTED]},
        },
        "single_inbound": {"pages": sum(1 for url in nodes if url not in entries and inbound[url] == 1),
                           "urls": [url for url in sorted(nodes) if url not in entries and inbound[url] == 1][:MAX_LISTED]},
        "no_inbound": {"state": "orphan_candidate" if complete else "unknown_partial_coverage",
                       "pages": len(no_inbound),
                       "urls": [{"url": url, "in_sitemap": url in sitemap or nodes[url].final_url in sitemap}
                                for url in no_inbound[:MAX_LISTED]]},
    }


def _sitemap_statistics(run, pages, page_nodes):
    discovery = run.discovery
    urls = discovery.get("sitemap_urls")
    if not isinstance(urls, list):
        return {"state": "not_recorded"}
    listed = list(dict.fromkeys(url for url in urls if isinstance(url, str)))
    if not listed:
        return {"state": "none_found", "sitemap_failures": discovery.get("sitemap_failures", 0)}
    in_sitemap = set(listed)
    attempted = {url for page in pages for url in (page.requested_url, page.final_url) if url}
    not_attempted = [url for url in listed if url not in attempted]
    page_urls = {page.requested_url for page in page_nodes}
    non_page = sorted({page.requested_url for page in pages
                       if page.requested_url not in page_urls
                       and (page.requested_url in in_sitemap or page.final_url in in_sitemap)})
    full = not discovery.get("truncated") and not discovery.get("sitemap_failures")
    outside = sorted(page.requested_url for page in page_nodes
                     if page.requested_url not in in_sitemap and page.final_url not in in_sitemap)
    return {
        "state": "available" if full else "partial",
        "sitemap_urls": len(listed),
        "truncated": bool(discovery.get("truncated")),
        "sitemap_failures": discovery.get("sitemap_failures", 0),
        "crawl_budget_reached": run.pages_attempted >= run.page_limit or bool(discovery.get("queue_remaining")),
        "crawled_in_sitemap": len(page_nodes) - len(outside),
        "not_attempted": {"pages": len(not_attempted), "urls": not_attempted[:MAX_LISTED]},
        "sitemap_not_a_page": {"pages": len(non_page), "urls": non_page[:MAX_LISTED]},
        "crawled_not_in_sitemap": ({"pages": len(outside), "urls": outside[:MAX_LISTED]} if full else None),
    }


def _canonical_statistics(page_nodes, scope):
    counts = Counter()
    examples = []
    for page in page_nodes:
        declared = page.canonical_url
        if not declared:
            counts["absent"] += 1
            continue
        try:
            target = scope.validate_url(declared)
        except FetchDenied:
            counts["outside_scope"] += 1
            continue
        if target in {page.requested_url, page.final_url}:
            counts["self"] += 1
        else:
            counts["other_in_scope"] += 1
            if len(examples) < MAX_LISTED:
                examples.append({"url": page.requested_url, "canonical_url": target})
    return {"pages": len(page_nodes), "absent": counts["absent"], "self": counts["self"],
            "other_in_scope": counts["other_in_scope"], "outside_scope": counts["outside_scope"],
            "other_examples": examples}


def _hreflang_statistics(page_nodes):
    languages = Counter()
    malformed = with_hreflang = without_self = without_default = 0
    for page in page_nodes:
        entries = [item for item in page.hreflang
                   if isinstance(item, dict) and isinstance(item.get("language"), str)
                   and isinstance(item.get("url"), str)]
        if not entries:
            continue
        with_hreflang += 1
        codes = set()
        for item in entries:
            code = item["language"].strip().lower()
            if _HREFLANG_CODE.match(code):
                codes.add(code)
            else:
                malformed += 1
        languages.update(codes)
        if not any(item["url"] in {page.requested_url, page.final_url} for item in entries):
            without_self += 1
        if "x-default" not in codes:
            without_default += 1
    return {"pages": len(page_nodes), "pages_with_hreflang": with_hreflang,
            "pages_without_hreflang": len(page_nodes) - with_hreflang,
            "pages_without_self_reference": without_self, "pages_without_x_default": without_default,
            "malformed_codes": malformed,
            "languages": [{"code": code, "pages": count}
                          for code, count in sorted(languages.items(), key=lambda item: (-item[1], item[0]))[:MAX_LISTED]]}


def _markup_statistics(page_nodes):
    types = Counter()
    states = Counter()
    for page in page_nodes:
        observation = _schema_observation(page.structured_data, page.structured_data_errors, None, False)
        states[observation["state"]] += 1
        types.update({name for node in observation["nodes"] for name in node["types"]})
    return {"pages": len(page_nodes),
            "pages_with_markup": sum(count for state, count in states.items() if state != "not_present"),
            "pages_without_markup": states["not_present"],
            "pages_with_invalid_syntax": states["invalid_syntax"],
            "pages_with_type_issues": states["type_shape_issue_observed"],
            "pages_with_limit_observations": states["partial_limit"],
            "types": [{"type": name, "pages": count}
                      for name, count in sorted(types.items(), key=lambda item: (-item[1], item[0]))[:MAX_LISTED]]}


def crawl_statistics(project, run):
    """All statistics for one eligible crawl `run` of `project`."""
    pages = list(run.pages.order_by("pk"))
    page_nodes = [page for page in pages if _is_page(page)]
    coverage = _coverage(run, pages)
    scope = CrawlScope.for_project(project)
    return {
        "method": METHOD,
        "crawl": {"crawl_run_id": run.pk, "crawl_completed_at": run.completed_at.isoformat(), "status": run.job.status,
                  "coverage_state": coverage["state"], "coverage_reasons": coverage["reasons"],
                  "pages_attempted": run.pages_attempted, "page_limit": run.page_limit},
        "pages_counted": len(page_nodes),
        "links": _graph_statistics(run, pages, page_nodes, coverage),
        "sitemap": _sitemap_statistics(run, pages, page_nodes),
        "canonical": _canonical_statistics(page_nodes, scope),
        "hreflang": _hreflang_statistics(page_nodes),
        "markup": _markup_statistics(page_nodes),
        "methodology": {"method": METHOD, "rules": list(RULES)},
    }


@require_GET
def project_crawl_statistics(request, organization_id, project_id):
    """GET [?crawl=<crawl_run_id>] (viewer): statistics of that completed crawl, else the project's latest one."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Crawl statistics are unavailable.", HTTPStatus.FORBIDDEN)
    try:
        keys = set(request.GET)
        if keys - {"crawl"} or any(len(request.GET.getlist(key)) != 1 for key in keys):
            raise ValidationError("Choose a crawl.")
        crawl_id = _crawl_id(request.GET["crawl"]) if keys else None
    except ValidationError:
        return _error("Choose a crawl from this project.", HTTPStatus.BAD_REQUEST)
    eligible = _eligible(project)
    if crawl_id is None:
        run = eligible.order_by("-completed_at", "-pk").first()
        if run is None:
            return _response({"project_id": project.pk, "method": METHOD, "crawl": None})
    else:
        run = eligible.filter(pk=crawl_id).first()
        if run is None:
            return _error("Crawl not found.", HTTPStatus.NOT_FOUND)
    return _response({"project_id": project.pk, **crawl_statistics(project, run)})
