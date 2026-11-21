"""CI-14 (C14.1a): a read-only domain snapshot joined from evidence this project already stored.

No provider call, model, queue or write happens here. Every block names its own method, market, device, collection
date and source job; missing data is `unavailable` with a reason, never zero. The target must be one of the project's
configured hosts (project origins or configured competitors, exact host, no www stripping), and a stored job is
shown only while its own source check still passes.
"""
import re

from django.core.exceptions import ValidationError

from tenancy.project_scope import SourceScope
from . import backlink_index, traffic_estimate
from .backlink_index_api import _targets
from .models import JobStatus, JobRun, SiteHealthSnapshot
from .site_health import METHOD_VERSION as HEALTH_METHOD, active_suppressions, snapshot_summary

METHOD = "domain-snapshot-v1"
MAX_MARKETS = 50
MARKET_SCAN = 200
LANGUAGE = re.compile(r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?")
SCOPES = ("project", "competitor")
RULES = (
    "every figure comes from evidence stored earlier in this project; opening the snapshot never calls a provider",
    "traffic, keyword counts and the position distribution are one provider estimate for one market, with the "
    "provider's own definition; they are not actual visits and compare only within the same market and method",
    "backlinks are a provider sample of the selected host with no market or device; absence from the sample never "
    "proves a link is missing",
    "crawl facts exist only for this project's own crawl; competitors are never crawled for this snapshot",
    "a missing block reads unavailable with a reason, never zero",
)


def parse_target(project, params):
    """The requested (target, market) or a ValidationError; the target must be one of the project's configured hosts."""
    if set(params) != {"scope", "origin", "location_code", "language_code"} or any(len(params.getlist(key)) != 1 for key in params):
        raise ValidationError("Choose one target, market and language.")
    scope, origin = params["scope"], params["origin"]
    code, language = params["location_code"], params["language_code"]
    if (scope not in SCOPES or not code.isascii() or not code.isdecimal() or not 1 <= len(code) <= 9 or int(code) < 1
            or not LANGUAGE.fullmatch(language)):
        raise ValidationError("Choose one target, market and language.")
    targets, _truncated = _targets(project)
    match = next((row for row in targets if row["scope"] == scope and row["origin"] == origin and row["available"]), None)
    if match is None:
        raise ValidationError("Target is not configured for this project.")
    return match, {"location_code": int(code), "language_code": language}


def _newest(project, handler, **filters):
    return (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=handler,
                                  status=JobStatus.SUCCEEDED, **filters)
            .select_related("project__organization", "actor").order_by("-pk").first())


def _unavailable(reason, **extra):
    return {"state": "unavailable", "reason": reason, **extra}


def organic_block(project, target, market):
    """Keywords, modeled traffic and position distribution from the newest stored Labs estimate of this host and market."""
    job = _newest(project, traffic_estimate.HANDLER, input_snapshot__scope=target["scope"], input_snapshot__origin=target["origin"],
                  input_snapshot__location_code=market["location_code"], input_snapshot__language_code=market["language_code"])
    if job is None:
        return _unavailable("no_stored_estimate_for_this_market", market=market, device=None)
    if not traffic_estimate.source_current(job):
        return _unavailable("stored_estimate_source_changed", market=market, device=None, job_id=job.pk)
    output = job.output
    estimate = output.get("estimate") if type(output) is dict else None
    if type(estimate) is not dict:
        return _unavailable("provider_returned_no_estimate", market=market, device=None, job_id=job.pk,
                            collected_at=output.get("collected_at") if type(output) is dict else None)
    buckets = estimate.get("ranking_position_buckets")
    near = None
    if type(buckets) is dict:
        parts = [buckets.get(key) for key in ("pos_1", "pos_2_3", "pos_4_10")]
        near = {"top_3": parts[0] + parts[1] if None not in parts[:2] else None,
                "top_10": sum(parts) if None not in parts else None}
    return {"state": "available", "label": "provider_estimate", "provider": output.get("provider"), "method": output.get("method"),
            "job_id": job.pk, "collected_at": output.get("collected_at"),
            "market": {**market, "location_label": job.config_snapshot.get("location_label"),
                       "language_label": job.config_snapshot.get("language_label")},
            "device": None, "target_scope": output.get("target_scope"),
            "estimated_monthly_organic_traffic": estimate.get("estimated_monthly_organic_traffic"),
            "ranking_keyword_count": estimate.get("ranking_keyword_count"),
            "estimated_paid_equivalent_cost_usd": estimate.get("estimated_paid_equivalent_cost_usd"),
            "position_distribution": buckets if type(buckets) is dict else None, "position_summary": near,
            "estimate_meaning": output.get("estimate_meaning"), "cost_meaning": output.get("cost_meaning"),
            "coverage": output.get("coverage"), "absence_meaning": output.get("absence_meaning"),
            "definition_reference": output.get("definition_reference")}


def backlink_block(project, target):
    """A summary of the newest stored backlink sample of this host (it has no market or device)."""
    job = _newest(project, backlink_index.HANDLER, input_snapshot__scope=target["scope"], input_snapshot__origin=target["origin"])
    base = {"market": None, "device": None}
    if job is None:
        return _unavailable("no_stored_backlink_sample", **base)
    if not backlink_index.source_current(job):
        return _unavailable("stored_backlink_source_changed", job_id=job.pk, **base)
    output = job.output
    if type(output) is not dict or type(output.get("rows")) is not list:
        return _unavailable("stored_backlink_sample_unreadable", job_id=job.pk, **base)
    source = SourceScope(project)
    output, scope = backlink_index.scoped_sample(job, output, source), backlink_index.scope_block(job, source)
    rows = [row for row in output["rows"] if type(row) is dict]
    flag = lambda key, value: sum(1 for row in rows if row.get(key) is value)
    return {"state": "available", "label": "provider_sample", "provider": output.get("provider"), "method": output.get("method"),
            "job_id": job.pk, "collected_at": output.get("collected_at"), **base,
            "target_scope": output.get("target_scope"), "coverage": output.get("coverage"),
            "provider_reported_total": output.get("provider_reported_total"), "sample_rows": len(rows),
            "sample_referring_hosts": len(output.get("referring_hosts") or []),
            "sample_dofollow": flag("provider_dofollow", True), "sample_nofollow": flag("provider_dofollow", False),
            "sample_dofollow_unknown": sum(1 for row in rows if row.get("provider_dofollow") is None),
            "sample_new": flag("provider_is_new", True), "sample_lost": flag("provider_is_lost", True),
            "sample_broken": flag("provider_is_broken", True), "has_more": output.get("has_more"),
            "status_meaning": output.get("status_meaning"), "absence_meaning": output.get("absence_meaning"),
            "definition_reference": output.get("definition_reference"), "scope": scope}


def crawl_block(project, target):
    """Facts of this project's newest scored crawl, for the project's own hosts only."""
    if target["scope"] != "project":
        return _unavailable("competitors_are_not_crawled")
    snapshot = (SiteHealthSnapshot.objects.filter(project=project, method_version=HEALTH_METHOD).select_related("crawl_run")
                .order_by("-crawl_run__completed_at", "-crawl_run_id").first())
    if snapshot is None:
        return _unavailable("no_scored_crawl_yet")
    summary = snapshot_summary(snapshot, active_suppressions(project))
    return {"state": "available", "label": "own_crawl", "method": snapshot.method_version, "crawl_scope": "whole_project_crawl",
            "collected_at": summary["crawl_completed_at"], **{key: summary[key] for key in (
                "snapshot_id", "crawl_run_id", "score", "band", "score_exact", "coverage_state", "pages_evaluated")}}


def intent_block():
    return _unavailable("no_stored_per_domain_intent_source")


def build(project, target, market):
    return {"method": METHOD, "project_id": project.pk, "target": {key: target[key] for key in ("scope", "origin", "hostname")},
            "market": market, "device": None, "rules": list(RULES),
            "organic": organic_block(project, target, market), "intent": intent_block(),
            "backlinks": backlink_block(project, target), "crawl": crawl_block(project, target)}


def markets(project):
    """Markets with a stored succeeded estimate (newest first, bounded), the choices the snapshot can show."""
    seen, rows = set(), []
    for job in JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=traffic_estimate.HANDLER,
                                     status=JobStatus.SUCCEEDED).order_by("-pk")[:MARKET_SCAN]:
        snapshot = job.input_snapshot
        key = (snapshot.get("location_code"), snapshot.get("language_code"))
        if key in seen or len(rows) >= MAX_MARKETS:
            continue
        seen.add(key)
        rows.append({"location_code": key[0], "language_code": key[1], "location_label": job.config_snapshot.get("location_label"),
                     "language_label": job.config_snapshot.get("language_label")})
    return sorted(rows, key=lambda row: (row["location_code"], row["language_code"]))
