"""CI-01 site health: one issue catalog and a deterministic per-crawl score (C01.1).

The score is objective code, never AI. Its formula and the catalog are published in the
methodology panel (C01.4) from `methodology()`; keep the two in step with `METHOD_VERSION`.
"""
from urllib.parse import urlsplit

from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from tenancy.models import Project
from tenancy.project_scope import normalize_path_prefix, path_has_prefix  # noqa: F401 (re-exported for segments)
from tenancy.services import Action, require_project_action

from . import ai_readiness
from .diagnostics import build_technical_diagnostics
from .findings import evaluated_page_url, in_scope_page_url, technical_candidates
from .models import CrawlRun, SiteHealthSegment, SiteHealthSnapshot, SiteHealthSuppression


METHOD_VERSION = "site-health-v1"
ERROR, WARNING, NOTICE = "error", "warning", "notice"
WEIGHTS = {ERROR: 1.0, WARNING: 0.5, NOTICE: 0.0}
AREAS = ("crawlability", "https_tls", "international", "performance", "internal_links", "schema",
         "on_page", "ai_readiness")
# Ahrefs-style plain-language bands over 0..100 (inclusive upper bounds).
BANDS = ((30, "poor"), (70, "needs_work"), (90, "good"), (100, "excellent"))
MAX_URLS_PER_ISSUE = 100


def _issue(area, severity, *, complete_only=False):
    return {"area": area, "severity": severity, "complete_coverage_only": complete_only}


# Detectors emitted by `findings.technical_candidates` for one crawl: these enter the per-crawl score.
# Frozen: snapshots stored before C02.2a carry no `checks_run` and ran exactly these checks.
_FIRST_CATALOG = {
    "observed_http_error_candidate": _issue("crawlability", ERROR),
    "observed_redirect_chain_candidate": _issue("crawlability", WARNING),
    "canonical_canonical_target_non_200": _issue("crawlability", ERROR),
    "canonical_canonical_target_noindex": _issue("crawlability", ERROR),
    "canonical_canonical_target_redirects": _issue("crawlability", WARNING),
    "canonical_canonical_chain": _issue("crawlability", WARNING),
    "canonical_raw_rendered_disagreement": _issue("crawlability", WARNING),
    "high_variant_count_candidate": _issue("crawlability", WARNING),
    "pagination_variant_candidate": _issue("crawlability", NOTICE),
    "observed_internal_link_http_error_candidate": _issue("internal_links", ERROR),
    "orphan_relative_to_complete_crawl_candidate": _issue("internal_links", WARNING, complete_only=True),
    "weakly_connected_candidate": _issue("internal_links", NOTICE),
    "conflicting_raw_hreflang_candidate": _issue("international", ERROR),
    "schema_invalid_syntax_candidate": _issue("schema", ERROR),
    "schema_type_shape_issue_observed_candidate": _issue("schema", WARNING),
    "raw_title_missing_candidate": _issue("on_page", ERROR),
    "raw_title_short_candidate": _issue("on_page", WARNING),
    "raw_title_excessive_candidate": _issue("on_page", WARNING),
    "raw_meta_description_missing_candidate": _issue("on_page", WARNING),
    "raw_meta_description_short_candidate": _issue("on_page", NOTICE),
    "raw_meta_description_excessive_candidate": _issue("on_page", NOTICE),
    "exact_raw_html_duplicate_candidate": _issue("on_page", WARNING, complete_only=True),
    "duplicate_raw_title_candidate": _issue("on_page", WARNING, complete_only=True),
    "duplicate_raw_description_candidate": _issue("on_page", NOTICE, complete_only=True),
}
CRAWL_ISSUES = {
    **_FIRST_CATALOG,
    # C02.2a page-level AI-readiness checks (`jobs/ai_readiness.py`), outside the Finding recorder.
    ai_readiness.JS_DEPENDENT: _issue("ai_readiness", WARNING),
    ai_readiness.HEAVY_HTML: _issue("ai_readiness", WARNING),
    ai_readiness.NO_JSON_LD: _issue("ai_readiness", NOTICE),
    ai_readiness.STALE_LAST_MODIFIED: _issue("ai_readiness", NOTICE),
    # C02.2b site-level check: never in `_FIRST_CATALOG`, so older snapshots read it as not run.
    ai_readiness.LLMS_TXT: _issue("ai_readiness", NOTICE),
}
# Checks on a site-level URL (not an evaluated page): listed, never scored, and alone they never make an area
# "evaluated". Coverage stores the site URLs they evaluated (`site_urls`) so compare can tell fixed from unknown.
SITE_LEVEL_CHECKS = frozenset(ai_readiness.SITE_ISSUE_TYPES)


def checks_not_run(coverage):
    """Catalogued crawl checks that did not run for one stored snapshot's coverage.

    A type missing from the stored `checks_run` did not run (it was added to the catalog later); snapshots
    stored before C02.2a have no `checks_run` and ran only `_FIRST_CATALOG`.
    """
    ran = coverage.get("checks_run")
    ran = set(_FIRST_CATALOG) if ran is None else set(ran)
    return sorted((set(CRAWL_ISSUES) - ran) | (set(coverage.get("checks_not_run", [])) & set(CRAWL_ISSUES)))

# Catalogued for the unified issue list, but their evidence is not bound to one crawl
# (indexation reconciliation, engine reports, field/lab performance), so v1 does not score them per crawl.
LISTED_ISSUES = {
    "sitemap_redirect_candidate": _issue("crawlability", WARNING),
    "sitemap_http_or_noindex_candidate": _issue("crawlability", ERROR),
    "local_noindex_vs_google_indexed_candidate": _issue("crawlability", WARNING),
    "local_http_error_vs_google_indexed_candidate": _issue("crawlability", WARNING),
    "declared_vs_google_selected_canonical_candidate": _issue("crawlability", WARNING),
    "low_lighthouse_lab_score_candidate": _issue("performance", WARNING),
    "poor_crux_field_lcp_candidate": _issue("performance", ERROR),
    "poor_crux_field_inp_candidate": _issue("performance", ERROR),
    "poor_crux_field_cls_candidate": _issue("performance", ERROR),
    "crux_field_threshold_regression_candidate": _issue("performance", WARNING),
}

# Passive collections keep many detector names; the catalog maps them by source family.
SOURCE_FAMILY_AREAS = {
    "source_passive_tls": "https_tls",
    "source_passive_header": "https_tls",
    "source_passive_resource": "https_tls",
    "source_passive_redirect": "https_tls",
    "source_passive_redirect_chain": "crawlability",
}
# Analytics and search-performance findings are outcomes, not site health issues; broken-backlink findings (C08.1b2)
# start from off-site index evidence, and the crawl's own 4xx is already scored as `observed_http_error_candidate`.
EXCLUDED_SOURCES = ("source_metric", "source_api_page", "source_ga4_landing", "source_backlink")


def catalog_entry(issue_type):
    entry = CRAWL_ISSUES.get(issue_type) or LISTED_ISSUES.get(issue_type)
    if entry is None:
        return None
    return {"issue_type": issue_type, "scored_per_crawl": issue_type in CRAWL_ISSUES, **entry}


def band(score):
    if score is None:
        return "not_scored"
    return next(name for upper, name in BANDS if score <= upper)


def _is_suppressed(suppressed, issue_type, url):
    return (issue_type, None) in suppressed or (issue_type, url) in suppressed


def segment_matcher(path_prefix):
    """True for URLs whose path is the prefix or continues it after `/` (`/blog` never matches `/blogger`).

    None (no segment) matches every URL. The host is not compared: a segment spans every in-scope host.
    """
    if path_prefix is None:
        return lambda url: True

    def match(url):
        try:
            path = urlsplit(url).path or "/"
        except ValueError:
            return False
        return path_has_prefix(path, path_prefix)

    return match


def _scores(pages, checks_run, hits):
    """Total and area scores from evaluated URLs and the unsuppressed (issue_type, url) hits on them."""
    url_weight = {url: 0.0 for url in pages}
    area_weight = {area: {url: 0.0 for url in pages} for area in AREAS}
    for issue_type, url in hits:
        if url in url_weight:
            entry = CRAWL_ISSUES[issue_type]
            weight = WEIGHTS[entry["severity"]]
            url_weight[url] = max(url_weight[url], weight)
            area_weight[entry["area"]][url] = max(area_weight[entry["area"]][url], weight)

    def score(weights):
        return round(100 * sum(1 - value for value in weights.values()) / len(weights)) if weights else None

    evaluated_areas = {CRAWL_ISSUES[name]["area"] for name in checks_run if name not in SITE_LEVEL_CHECKS}
    areas = {}
    for area in AREAS:
        if area not in evaluated_areas or not pages:
            areas[area] = {"state": "not_evaluated", "score": None, "band": "not_scored"}
        else:
            value = score(area_weight[area])
            areas[area] = {"state": "evaluated", "score": value, "band": band(value)}
    total = score(url_weight)
    return {"score": total, "band": band(total), "pages_evaluated": len(pages),
            "pages_with_errors": sum(1 for value in url_weight.values() if value == WEIGHTS[ERROR]),
            "pages_with_warnings_only": sum(1 for value in url_weight.values() if value == WEIGHTS[WARNING]),
            "areas": areas}


def compute_health(*, pages, issues, coverage_state, suppressed=(), not_run=()):
    """Deterministic score from evaluated page URLs and {issue_type: [affected urls]}.

    `not_run` names catalogued checks that had no evidence in this crawl (C02.2a); like complete-coverage checks
    on a partial crawl they are listed in `checks_not_run`, never read as "0 issues".

    score = round(100 × Σ_u (1 − max_weight(u)) / |U|) over evaluated URLs U, where max_weight(u) is the
    largest weight (error 1, warning 0.5, notice 0) among unsuppressed issues on u. Issues on URLs outside U
    are listed but unscored. `suppressed` holds (issue_type, url) pairs, or (issue_type, None) for a whole type.
    Zero evaluated URLs yields no score, never 100. Each row keeps every scored URL (`scored_urls`, bounded by
    the evaluated pages) so a stored snapshot can be rescored exactly under later suppressions (C01.3).
    """
    if coverage_state not in {"complete_for_crawl_scope", "partial"}:
        raise ValidationError("Site health needs a known crawl coverage state.")
    pages = sorted(set(pages))
    page_set = set(pages)
    suppressed = {tuple(item) for item in suppressed}
    complete = coverage_state == "complete_for_crawl_scope"
    not_run = set(not_run)
    if not not_run <= set(CRAWL_ISSUES):
        raise ValidationError("Site health received uncatalogued checks.")
    checks_run = sorted(name for name, entry in CRAWL_ISSUES.items()
                        if (complete or not entry["complete_coverage_only"]) and name not in not_run)
    checks_not_run = sorted(set(CRAWL_ISSUES) - set(checks_run))
    unknown = sorted(set(issues) - set(CRAWL_ISSUES))
    if unknown:
        raise ValidationError("Site health received uncatalogued issue types.")
    hits = []
    rows = []
    for issue_type in sorted(issues):
        entry = CRAWL_ISSUES[issue_type]
        urls = sorted(set(issues[issue_type]))
        if issue_type in checks_not_run or not urls:
            continue
        active = [url for url in urls if not _is_suppressed(suppressed, issue_type, url)]
        hits.extend((issue_type, url) for url in active)
        rows.append({"issue_type": issue_type, "area": entry["area"], "severity": entry["severity"],
                     "affected_urls": len(urls), "active_urls": len(active),
                     "suppressed_urls": len(urls) - len(active),
                     "unscored_urls": sum(1 for url in active if url not in page_set),
                     "urls": urls[:MAX_URLS_PER_ISSUE], "urls_truncated": len(urls) > MAX_URLS_PER_ISSUE,
                     "scored_urls": [url for url in urls if url in page_set]})
    rows.sort(key=lambda row: (-WEIGHTS[row["severity"]], -row["active_urls"], row["issue_type"]))
    return {
        "method_version": METHOD_VERSION,
        **_scores(pages, checks_run, hits),
        "checks_run": checks_run, "checks_not_run": checks_not_run,  # stored in coverage by the builder
        "issues": rows,
        "suppressed": sorted([list(item) for item in suppressed], key=lambda item: (item[0], item[1] or "")),
    }


def _segment_affected(row, match):
    """In-segment affected URLs of a stored row and whether that count is exact (a truncated list is a lower bound)."""
    if row is None:
        return 0, True
    known = {url for url in row["urls"] if match(url)} | {url for url in row.get("scored_urls") or [] if match(url)}
    return len(known), not row["urls_truncated"]


def effective_health(snapshot, suppressed=(), segment=None):
    """Rescore one stored snapshot under the project's current suppressions (C01.3), never changing the snapshot.

    `suppressed` holds (issue_type, url) pairs, or (issue_type, None) for a whole type. Rows built before
    `scored_urls` was stored fall back to their stored URL prefix; a truncated one makes the result inexact.
    `segment` (a normalized path prefix, C01.5a) restricts evaluated pages and issue URLs to that segment; rows
    then report `affected_exact: false` where the stored list was truncated, and keep the unfiltered cut-off.
    """
    suppressed = {tuple(item) for item in suppressed}
    match = segment_matcher(segment)
    pages = sorted(url for url in set(snapshot.coverage.get("evaluated_urls", [])) if match(url))
    page_set = set(pages)
    checks_run = sorted(set(CRAWL_ISSUES) - set(checks_not_run(snapshot.coverage)))
    exact = True
    segment_exact = True
    hits = []
    rows = []
    for row in snapshot.issues:
        issue_type = row["issue_type"]
        if issue_type not in CRAWL_ISSUES:
            continue
        scored = row.get("scored_urls")
        if scored is None:
            scored = [url for url in row["urls"] if url in page_set]
            exact = exact and not row["urls_truncated"]
        listed, affected, extra = row["urls"], row["affected_urls"], {}
        if segment is not None:
            scored = [url for url in scored if match(url)]
            listed = [url for url in row["urls"] if match(url)]
            affected, affected_exact = _segment_affected({**row, "scored_urls": scored}, match)
            segment_exact = segment_exact and affected_exact
            if not affected:
                continue
            extra = {"urls": listed, "scored_urls": scored, "affected_urls": affected, "affected_exact": affected_exact}
        hits.extend((issue_type, url) for url in scored if not _is_suppressed(suppressed, issue_type, url))
        if (issue_type, None) in suppressed:
            hidden, counts_exact = affected, True
        else:
            # A truncated list is a sorted prefix: a suppressed URL past its last entry may or may not be affected.
            # The cut-off is always the unfiltered stored list's last URL, also inside a segment.
            known = set(listed) | set(scored)
            targeted = {url for kind, url in suppressed if kind == issue_type and url is not None and match(url)}
            hidden = len(targeted & known)
            counts_exact = not row["urls_truncated"] or all(url in known or url < row["urls"][-1] for url in targeted)
        rows.append({**row, **extra, "suppressed_urls": hidden, "active_urls": affected - hidden,
                     "unscored_urls": max(0, affected - hidden - sum(
                         1 for url in scored if not _is_suppressed(suppressed, issue_type, url))),
                     "type_suppressed": (issue_type, None) in suppressed, "suppression_counts_exact": counts_exact})
    rows.sort(key=lambda row: (row["type_suppressed"], -WEIGHTS[row["severity"]], -row["active_urls"],
                               row["issue_type"]))
    result = {"method_version": snapshot.method_version, **_scores(pages, checks_run, hits),
              "stored_score": snapshot.score, "stored_band": snapshot.band, "exact": exact, "issues": rows,
              "suppressed": sorted([list(item) for item in suppressed], key=lambda item: (item[0], item[1] or ""))}
    if segment is not None:
        result["segment_counts_exact"] = segment_exact
    return result


def methodology():
    return {
        "method_version": METHOD_VERSION,
        "formula": "score = round(100 × Σ_u (1 − max_weight(u)) / pages_evaluated)",
        "weights": WEIGHTS, "bands": [{"max": upper, "band": name} for upper, name in BANDS],
        "rules": ["notices weigh 0", "suppressed issues are excluded with a recorded reason",
                  "suppressions apply at read time and can be revoked; the stored score is kept unchanged",
                  "checks that need complete crawl coverage do not run on partial crawls",
                  "issues on URLs that were not evaluated are listed but not scored",
                  "areas without a check in this crawl read 'not evaluated', never 100",
                  "a segment scores the pages whose URL path is the segment path or below it, from the same "
                  "stored crawl; a segment with no evaluated page has no score",
                  "custom issues are saved filters over the crawl's stored page facts; they are listed per crawl "
                  "and never change the score",
                  "AI-readiness checks use only facts the crawl stored (raw HTML, the latest browser render, "
                  "response headers); a check without that evidence in a crawl, or a crawl scored before the check "
                  "existed, reads 'not run'",
                  "the llms.txt check (an emerging, unofficial convention) reads the canonical origin's /llms.txt, "
                  "fetched once per crawl with our own user agent where robots.txt allows it; it is a notice on a "
                  "site-level URL, listed and never scored, and a failed or blocked fetch reads 'not run'"],
        "catalog": [catalog_entry(name) for name in sorted({**CRAWL_ISSUES, **LISTED_ISSUES})],
        "source_family_areas": SOURCE_FAMILY_AREAS,
        "ai_readiness_thresholds": ai_readiness.THRESHOLDS,
    }


MAX_COMPARE_URLS = 50


def snapshot_summary(snapshot, suppressed=(), segment=None):
    """Summary with the score under current suppressions; `stored_score` is the immutable score at build time.

    Inside a segment, `stored_score` is the segment's score without suppressions and `pages_evaluated` counts the
    segment's evaluated pages.
    """
    effective = effective_health(snapshot, suppressed, segment)
    summary = {"snapshot_id": snapshot.pk, "crawl_run_id": snapshot.crawl_run_id, "score": effective["score"],
            "band": effective["band"], "stored_score": snapshot.score, "stored_band": snapshot.band,
            "score_exact": effective["exact"], "coverage_state": snapshot.coverage.get("state"),
            "pages_evaluated": snapshot.coverage.get("pages_evaluated"),
            "crawl_completed_at": completed.isoformat() if (completed := snapshot.crawl_run.completed_at) else None,
            "created_at": snapshot.created_at.isoformat() if snapshot.created_at else None}
    if segment is not None:
        plain = effective_health(snapshot, (), segment)
        summary.update(stored_score=plain["score"], stored_band=plain["band"],
                       pages_evaluated=effective["pages_evaluated"])
    return summary


def compare_health(base, target, suppressed=(), segment=None):
    """New and fixed issues per issue type between two stored snapshots of one project (C01.2).

    Per type, over the stored affected URLs: new = in target, not in base; fixed = in base, evaluated in the
    target crawl and no longer affected; not_reevaluated = in base, but the target crawl did not evaluate that
    URL (never counted as fixed); persisting = in both. A type that did not run in either crawl (complete-coverage
    checks on a partial crawl) is not comparable. Stored URL lists are capped sorted prefixes, so a truncated
    side makes that type's counts inexact lower bounds (URLs past the cut-off are left out, never guessed).
    The project's current suppressions (C01.3) apply to both sides: suppressed URLs are left out of every
    count, a wholly suppressed type reads "suppressed", and the score change uses both effective scores.
    A `segment` (C01.5a) keeps only URLs inside it; the truncation cut-off stays the unfiltered list's last URL.
    """
    suppressed = {tuple(item) for item in suppressed}
    match = segment_matcher(segment)
    if base.project_id != target.project_id:
        raise ValidationError("Site health comparisons stay within one project.")
    if base.method_version != target.method_version:
        raise ValidationError("Site health comparisons need the same method version.")
    if base.crawl_run_id == target.crawl_run_id:
        raise ValidationError("Choose two different crawls.")
    base_rows = {row["issue_type"]: row for row in base.issues}
    target_rows = {row["issue_type"]: row for row in target.issues}
    base_not_run = set(checks_not_run(base.coverage))
    target_not_run = set(checks_not_run(target.coverage))
    # Site-level URLs (C02.2b) the crawl evaluated count as evaluated for "fixed"; they are never scored pages.
    base_pages = {url for url in [*base.coverage.get("evaluated_urls", []), *base.coverage.get("site_urls", [])]
                  if match(url)}
    target_pages = {url for url in [*target.coverage.get("evaluated_urls", []), *target.coverage.get("site_urls", [])]
                    if match(url)}
    totals = {"new": 0, "fixed": 0, "not_reevaluated": 0, "persisting": 0}
    rows = []
    for issue_type in sorted(set(base_rows) | set(target_rows) | base_not_run | target_not_run):
        entry = CRAWL_ISSUES.get(issue_type)
        if entry is None:
            continue
        before, after = base_rows.get(issue_type), target_rows.get(issue_type)
        row = {"issue_type": issue_type, "area": entry["area"], "severity": entry["severity"],
               "base_affected": (before["affected_urls"] if before else 0) if segment is None
               else _segment_affected(before, match)[0],
               "target_affected": (after["affected_urls"] if after else 0) if segment is None
               else _segment_affected(after, match)[0]}
        not_run = [side for side, names in (("base", base_not_run), ("target", target_not_run)) if issue_type in names]
        if not_run:
            if before is None and after is None and len(not_run) == 2:
                continue
            rows.append({**row, "state": "not_comparable", "reason": "check_not_run_in_" + "_and_".join(not_run),
                         "exact": False})
            continue
        if (issue_type, None) in suppressed:
            rows.append({**row, "state": "suppressed", "reason": "issue_type_suppressed", "exact": True})
            continue
        old = {url for url in before["urls"] if match(url) and (issue_type, url) not in suppressed} if before else set()
        new = {url for url in after["urls"] if match(url) and (issue_type, url) not in suppressed} if after else set()
        hidden = len({url for kind, url in suppressed if kind == issue_type and url is not None and match(url)} & (
            set(before["urls"] if before else []) | set(after["urls"] if after else [])))

        def absent(url, row, listed):
            # A truncated list is a sorted prefix: a URL past its last entry is unknown, not absent.
            return url not in listed and (row is None or not row["urls_truncated"] or url <= row["urls"][-1])

        added = sorted(url for url in new if absent(url, before, old))
        gone = {url for url in old if absent(url, after, new)}
        fixed = sorted(url for url in gone if url in target_pages)
        stale = sorted(url for url in gone if url not in target_pages)
        persisting = old & new
        counts = {"new": len(added), "fixed": len(fixed), "not_reevaluated": len(stale), "persisting": len(persisting)}
        exact = not ((before and before["urls_truncated"]) or (after and after["urls_truncated"]))
        # Zero counts behind a truncated list are unknown, not "no change": keep the row so it reads inexact.
        if not any(counts.values()) and not hidden and (exact or not (row["base_affected"] or row["target_affected"])):
            continue
        for key, value in counts.items():
            totals[key] += value
        rows.append({**row, "state": "compared", "reason": None, "suppressed_urls": hidden, "exact": exact,
                     **counts, "new_on_unevaluated_base_urls": sum(1 for url in added if url not in base_pages),
                     "new_urls": added[:MAX_COMPARE_URLS], "fixed_urls": fixed[:MAX_COMPARE_URLS],
                     "not_reevaluated_urls": stale[:MAX_COMPARE_URLS]})
    rows.sort(key=lambda row: (row["state"] != "compared", -WEIGHTS[row["severity"]],
                               -(row.get("new", 0) + row.get("fixed", 0)), row["issue_type"]))
    base_summary = snapshot_summary(base, suppressed, segment)
    target_summary = snapshot_summary(target, suppressed, segment)
    score_change = (None if base_summary["score"] is None or target_summary["score"] is None
                    else target_summary["score"] - base_summary["score"])
    return {"method_version": base.method_version, "base": base_summary,
            "target": target_summary, "score_change": score_change, "totals": totals,
            "exact": all(row["exact"] for row in rows if row["state"] == "compared"),
            "issue_types": rows, "max_urls_per_list": MAX_COMPARE_URLS}


MAX_HISTORY = 10
_CHANGE_KEYS = ("new", "fixed", "not_reevaluated", "persisting", "exact")


def snapshot_detail(snapshot, history, suppressed=(), segment=None):
    """One stored snapshot for the site health page (C01.4a), under the project's current suppressions.

    `history` holds the project's stored snapshots oldest→newest by crawl completion and ends with `snapshot`
    (≤ MAX_HISTORY). Each issue row gets `history` (active URL count per snapshot; None where the check did not
    run) and `change` against the previous snapshot (None without one, or for a not comparable or suppressed
    type). Types fully fixed since the previous crawl have no row of their own and come in `fixed_issue_types`.
    A `segment` (C01.5a) restricts every score, row, count and history value to that segment.
    """
    suppressed = {tuple(item) for item in suppressed}
    if (not history or history[-1].pk != snapshot.pk or len(history) > MAX_HISTORY
            or any(item.project_id != snapshot.project_id for item in history)):
        raise ValidationError("Site health history must end with this project's snapshot.")
    effective = {item.pk: effective_health(item, suppressed, segment) for item in history}
    active = {item.pk: {row["issue_type"]: row["active_urls"] for row in effective[item.pk]["issues"]}
              for item in history}

    not_run = {item.pk: set(checks_not_run(item.coverage)) for item in history}

    def counts(issue_type):
        return [None if issue_type in not_run[item.pk] else active[item.pk].get(issue_type, 0) for item in history]

    previous = history[-2] if len(history) > 1 else None
    compared = {}
    if previous is not None:
        compared = {row["issue_type"]: row for row in compare_health(previous, snapshot, suppressed, segment)["issue_types"]
                    if row["state"] == "compared"}

    def change(issue_type):
        row = compared.get(issue_type)
        return None if row is None else {key: row[key] for key in _CHANGE_KEYS}

    current = effective[snapshot.pk]
    rows = [{**{key: value for key, value in row.items() if key != "scored_urls"},
             "history": counts(row["issue_type"]), "change": change(row["issue_type"])}
            for row in current["issues"]]
    listed = {row["issue_type"] for row in rows}
    fixed_types = [{"issue_type": row["issue_type"], "area": row["area"], "severity": row["severity"],
                    "fixed_urls": row["fixed_urls"], "not_reevaluated_urls": row["not_reevaluated_urls"],
                    "history": counts(row["issue_type"]), "change": change(row["issue_type"])}
                   for row in compared.values()
                   if row["issue_type"] not in listed and (row["fixed"] or row["not_reevaluated"])]
    coverage = {key: value for key, value in snapshot.coverage.items()
                if key not in {"evaluated_urls", "checks_run", "site_urls"}}
    coverage["checks_not_run"] = checks_not_run(snapshot.coverage)
    detail = {"method_version": snapshot.method_version, "snapshot": snapshot_summary(snapshot, suppressed, segment),
              "previous": snapshot_summary(previous, suppressed, segment) if previous is not None else None,
              "coverage": coverage, "areas": current["areas"], "exact": current["exact"],
              "pages_with_errors": current["pages_with_errors"],
              "pages_with_warnings_only": current["pages_with_warnings_only"],
              "issues": rows, "fixed_issue_types": fixed_types,
              "score_history": [{"crawl_run_id": item.crawl_run_id, "score": effective[item.pk]["score"],
                                 "band": effective[item.pk]["band"],
                                 "crawl_completed_at": item.crawl_run.completed_at.isoformat()
                                 if item.crawl_run.completed_at else None} for item in history]}
    if segment is not None:
        detail["segment_counts_exact"] = current["segment_counts_exact"]
    return detail


MAX_REASON_LENGTH = 500
MAX_ACTIVE_SUPPRESSIONS = 500


def active_suppressions(project):
    """The project's current suppressions as (issue_type, url | None) pairs."""
    return {(issue_type, url or None) for issue_type, url in SiteHealthSuppression.objects.filter(
        project=project, revoked_at__isnull=True).values_list("issue_type", "url")[:MAX_ACTIVE_SUPPRESSIONS]}


def suppression_summary(item, viewer):
    """Who acted is shown relative to the viewer; member emails and user ids are not exposed."""
    def who(user_id):
        return None if user_id is None else "you" if user_id == viewer.pk else "another_member"

    return {"suppression_id": item.pk, "issue_type": item.issue_type, "url": item.url or None,
            "scope": "url" if item.url else "issue_type", "reason": item.reason, "created_by": who(item.actor_id),
            "created_at": item.created_at.isoformat(), "active": item.revoked_at is None,
            "revoked_by": who(item.revoked_by_id),
            "revoked_at": item.revoked_at.isoformat() if item.revoked_at else None}


def suppress_issue(*, project, actor, issue_type, url, reason):
    """Record a manager's reasoned suppression; a URL must be a page URL inside the project's crawl scope."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    reason = reason.strip() if type(reason) is str else ""
    if not reason or len(reason) > MAX_REASON_LENGTH:
        raise ValidationError("A suppression needs a reason of up to 500 characters.")
    if issue_type not in CRAWL_ISSUES:
        raise ValidationError("Choose a catalogued site health issue.")
    if url is not None and not in_scope_page_url(project, url):
        raise ValidationError("Choose a page URL inside this project's crawl scope.")
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=project.pk)
        if SiteHealthSuppression.objects.filter(project=project, revoked_at__isnull=True).count() >= MAX_ACTIVE_SUPPRESSIONS:
            raise ValidationError("This project has too many active suppressions.")
        if SiteHealthSuppression.objects.filter(project=project, issue_type=issue_type, url=url or "",
                                                revoked_at__isnull=True).exists():
            raise SuppressionConflict("This issue is already suppressed.")
        item = SiteHealthSuppression(project=project, issue_type=issue_type, url=url or "", reason=reason, actor=actor)
        item.full_clean()
        item.save()
        return item


def revoke_suppression(*, project, actor, suppression_id):
    """Revoke an active suppression of this project; the row stays with who revoked it and when."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    with transaction.atomic():
        updated = SiteHealthSuppression.objects.filter(pk=suppression_id, project=project,
                                                       revoked_at__isnull=True).update(
            revoked_at=timezone.now(), revoked_by=actor)
        if not updated:
            raise SiteHealthSuppression.DoesNotExist
        return SiteHealthSuppression.objects.get(pk=suppression_id)


class SuppressionConflict(ValidationError):
    pass


MAX_SEGMENTS = 20
MAX_SEGMENT_NAME_LENGTH = 80


class SegmentConflict(ValidationError):
    pass


def segment_summary(item, viewer):
    """Who created it is shown relative to the viewer; member emails and user ids are not exposed."""
    return {"segment_id": item.pk, "name": item.name, "path_prefix": item.path_prefix,
            "created_by": None if item.created_by_id is None else "you" if item.created_by_id == viewer.pk
            else "another_member", "created_at": item.created_at.isoformat()}


def create_segment(*, project, actor, name, path_prefix):
    """Save a manager's URL path segment for this project (C01.5a)."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    name = name.strip() if type(name) is str else ""
    if not name or len(name) > MAX_SEGMENT_NAME_LENGTH:
        raise ValidationError("A segment needs a name of up to 80 characters.")
    path_prefix = normalize_path_prefix(path_prefix)
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=project.pk)
        if SiteHealthSegment.objects.filter(project=project).count() >= MAX_SEGMENTS:
            raise ValidationError("This project already has the most segments allowed.")
        if SiteHealthSegment.objects.filter(project=project, path_prefix=path_prefix).exists():
            raise SegmentConflict("A segment with this path already exists.")
        item = SiteHealthSegment(project=project, name=name, path_prefix=path_prefix, created_by=actor)
        item.full_clean()
        item.save()
        return item


def delete_segment(*, project, actor, segment_id):
    """Delete one saved segment of this project; stored snapshots are not affected."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    deleted, _ = SiteHealthSegment.objects.filter(pk=segment_id, project=project).delete()
    if not deleted:
        raise SiteHealthSegment.DoesNotExist


def _crawl_inputs(project, diagnostics):
    pages = []
    # Link-graph and redirect-chain candidates name the requested URL; canonical, schema and raw-page
    # candidates name the final URL. Score every issue against the page's one evaluated URL.
    evaluated = {}
    crawl_pages = list(diagnostics.crawl_run.pages.select_related("raw_artifact").order_by("pk")[:26])
    for page in crawl_pages:
        url = evaluated_page_url(project, page)
        if url is not None:
            pages.append(url)
            evaluated.setdefault(page.requested_url, url)
            evaluated.setdefault(url, url)
    issues = {}
    for url, detector, _details, _variant in technical_candidates(project=project, source=diagnostics):
        if in_scope_page_url(project, url):
            issues.setdefault(detector, set()).add(evaluated.get(url, url))
    ai_issues, not_run = ai_readiness.ai_readiness_inputs(project, crawl_pages)
    site_issues, site_urls, site_not_run = ai_readiness.site_level_inputs(project, diagnostics.crawl_run.discovery)
    for detector, urls in [*ai_issues.items(), *site_issues.items()]:
        issues.setdefault(detector, set()).update(urls)
    return pages, {name: sorted(urls) for name, urls in issues.items()}, [*not_run, *site_not_run], site_urls


def build_site_health_snapshot(crawl_run_id):
    """Store (or return the stored) site health snapshot for one completed crawl; idempotent per method."""
    diagnostics = build_technical_diagnostics(crawl_run_id)
    with transaction.atomic():
        project = Project.objects.select_for_update().get(pk=diagnostics.project_id)
        crawl_run = CrawlRun.objects.select_for_update().get(pk=crawl_run_id, project=project)
        existing = SiteHealthSnapshot.objects.filter(crawl_run=crawl_run, method_version=METHOD_VERSION).first()
        if existing is not None:
            return existing
        coverage = diagnostics.output["coverage"]
        pages, issues, not_run, site_urls = _crawl_inputs(project, diagnostics)
        result = compute_health(pages=pages, issues=issues, coverage_state=coverage["state"], not_run=not_run)
        return SiteHealthSnapshot.objects.create(
            project=project, crawl_run=crawl_run, diagnostics=diagnostics, method_version=METHOD_VERSION,
            score=result["score"], band=result["band"],
            coverage={"state": coverage["state"], "reasons": coverage["reasons"],
                      "pages_attempted": coverage["pages_attempted"], "pages_observed": coverage["pages_observed"],
                      "page_limit": coverage["page_limit"], "pages_evaluated": result["pages_evaluated"],
                      "evaluated_urls": sorted(set(pages)), "site_urls": sorted(set(site_urls)),
                      "checks_run": result["checks_run"],
                      "checks_not_run": result["checks_not_run"]},
            areas=result["areas"], issues=result["issues"], suppressed=result["suppressed"])
