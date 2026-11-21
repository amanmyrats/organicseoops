"""P11-03: bounded external-index observations, never a complete backlink profile."""
from collections import Counter
from datetime import datetime, timedelta
from decimal import Decimal
from hashlib import sha256
import ipaddress
import json
import re
from urllib.parse import urlsplit

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.serp_models import SerpConfiguration
from tenancy.models import DomainAlias, Organization, Project
from tenancy.services import Action, require_project_action
from .competitor_source import _origin, current_competitor_source
from .keyword_discovery import _integer, _updated_at
from .models import JobCancellation, JobRun, JobStatus, JobStep
from .serp import SerpCapacityError, _authority, _reported_cost, credentials, money
from .serp_transport import SerpError, collect_backlinks
from .usage import require_billable_access, settle_usage, usage_denial

HANDLER = "collect_backlink_index"
METHOD = "dataforseo-backlink-host-sample-v1"
STAGE = "Attempt one paid backlink index observation"
LIMIT = 20
DEFINITION = "https://docs.dataforseo.com/v3/backlinks-backlinks-live/"
PAID_HANDLERS = ("collect_serp", "discover_external_keywords", HANDLER, "estimate_organic_traffic", "collect_local_grid",
    "collect_domain_metrics")


def _hostname(origin):
    host = _origin(origin)
    if host.startswith("www.") or len(host) > 253 or "." not in host:
        raise ValidationError("Choose a separately configured non-www public hostname. This profile never strips www or broadens the target.")
    if any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part) for part in host.split(".")):
        raise ValidationError("Use a canonical public hostname.")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return host
    raise ValidationError("IP-address index targets are unavailable.")


def validate_input(data):
    if (type(data) is not dict or set(data) != {"scope", "origin", "max_cost_usd", "acknowledge_paid_disclosure"}
        or data["scope"] not in {"project", "competitor"} or data["acknowledge_paid_disclosure"] is not True):
        raise ValidationError("Explicitly select one configured source and acknowledge paid disclosure/retention/export rights.")
    _hostname(data["origin"])
    money(data["max_cost_usd"])


def target_source(project, actor, data):
    validate_input(data)
    fresh = Project.objects.select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
    if data["scope"] == "competitor":
        proof = current_competitor_source(project=fresh, actor=actor,
            data={"origin": data["origin"], "collection_permission": True})
        return {"scope": "competitor", "origin": proof["origin"], "hostname": proof["hostname"], "source_sha256": proof["source_sha256"]}
    _authority(fresh, actor, data)
    membership = require_project_action(project=fresh, user=actor, action=Action.MANAGE_PROJECT)
    aliases = list(DomainAlias.objects.filter(project=fresh, organization_id=fresh.organization_id).order_by("pk").values("pk", "origin"))
    source = {"project_id": fresh.pk, "organization_id": fresh.organization_id, "canonical_origin": fresh.canonical_origin,
        "aliases": aliases, "actor_id": actor.pk, "membership_id": membership.pk, "role": membership.role, "origin": data["origin"]}
    return {"scope": "project", "origin": data["origin"], "hostname": _hostname(data["origin"]),
        "source_sha256": sha256(json.dumps(source, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()}


def configuration():
    config = SerpConfiguration.objects.filter(key="primary").first()
    if config is None or not config.backlink_enabled or config.backlink_reviewed_until is None or config.backlink_reviewed_until <= timezone.now():
        raise ValidationError("Backlinks index capability, price or terms review unavailable.")
    config.full_clean()
    return config


def selection(project, actor, data):
    proof, config = target_source(project, actor, data), configuration()
    if config.backlink_estimated_cost_usd > money(data["max_cost_usd"]):
        raise ValidationError("Reserve the reviewed first20-row estimated exposure.")
    return {"provider": "dataforseo", "configuration_id": config.pk, "revision": config.revision,
        "estimated_task_cost_usd": str(config.backlink_estimated_cost_usd), "limit": LIMIT,
        "review_reference": config.backlink_review_reference, "target_source": proof}


def validate_job(job, *, current=False):
    validate_input(job.input_snapshot)
    config = job.config_snapshot
    if (job.handler != HANDLER or job.method_version != METHOD or job.retry_of_id or job.schedule_id or job.scheduled_for
        or type(config) is not dict or set(config) != {"provider", "configuration_id", "revision", "estimated_task_cost_usd", "limit", "review_reference", "target_source", "budget_month"}
        or config["provider"] != "dataforseo" or type(config["configuration_id"]) is not int or config["configuration_id"] < 1
        or type(config["revision"]) is not int or config["revision"] < 1 or config["limit"] != LIMIT
        or type(config["review_reference"]) is not str or not re.fullmatch(r"P3A12-[A-Za-z0-9_.-]{1,93}", config["review_reference"])
        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}", str(config["budget_month"]))):
        raise ValidationError("Use an immutable explicit backlink index selection, without automatic repeats.")
    proof = config["target_source"]
    if (type(proof) is not dict or set(proof) != {"scope", "origin", "hostname", "source_sha256"}
        or proof["scope"] != job.input_snapshot["scope"] or proof["origin"] != job.input_snapshot["origin"]
        or proof["hostname"] != _hostname(proof["origin"]) or type(proof["source_sha256"]) is not str
        or not re.fullmatch(r"[0-9a-f]{64}", proof["source_sha256"])
        or money(config["estimated_task_cost_usd"]) > money(job.input_snapshot["max_cost_usd"])):
        raise ValidationError("Keep the exact original project/competitor target proof and estimated exposure.")
    if current and (selection(job.project, job.actor, job.input_snapshot) != {k: v for k, v in config.items() if k != "budget_month"}
        or config["budget_month"] != timezone.now().strftime("%Y-%m")):
        raise ValidationError("Backlink source, operator review or budget month changed.")


SCOPE_APPLIES_TO = ["rows", "referring_hosts", "anchors"]
SCOPE_PROPERTY_WIDE = ["provider_reported_total", "provider_rows_returned", "excluded_records", "has_more"]


def scoped_sample(job, output, source):
    """C06.2c4 read-time project-scope view of a stored own-project sample (`source` is a `SourceScope`).

    Only `project` snapshots in path/exact-URL scope are filtered, by the row's own target URL (`url_to`); competitor
    snapshots and every default-scope response come back untouched. Stored evidence is never changed. Referring hosts
    and anchor groups are recomputed from the kept rows; provider totals and exclusion counters stay property-wide.
    An invalid stored scope fails closed (no rows).
    """
    if job.input_snapshot.get("scope") != "project" or not source.applied:
        return output
    rows = [row for row in output["rows"] if source.keep(row.get("url_to"))]
    hosts = Counter(row["referring_host"] for row in rows)
    anchors = {}
    for row in rows:
        sha = row.get("anchor_sha256")
        if sha is not None:
            group = anchors.setdefault(sha, {"anchor": row.get("anchor"), "anchor_sha256": sha,
                "truncated": row.get("anchor_truncated"), "retained_rows": 0})
            group["retained_rows"] += 1
    return {**output, "rows": rows, "referring_hosts": [{"hostname": host, "retained_rows": amount} for host, amount in sorted(hosts.items())],
        "anchors": [anchors[key] for key in sorted(anchors)]}


def scope_block(job, source):
    """The `scope` block served beside a scoped own-project sample, or None when nothing was filtered."""
    if job.input_snapshot.get("scope") != "project" or not source.applied:
        return None
    return source.describe(applies_to=SCOPE_APPLIES_TO, property_wide=SCOPE_PROPERTY_WIDE)


def source_current(job):
    try:
        validate_job(job)
        return target_source(job.project, job.actor, job.input_snapshot) == job.config_snapshot["target_source"]
    except (ObjectDoesNotExist, PermissionDenied, ValidationError, ValueError, TypeError, KeyError):
        return False


def queue_snapshot(*, project, actor, data, revision, request_key):
    from .services import queue_job
    validate_input(data)
    if type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{7,63}", request_key):
        raise ValidationError("Use a bounded backlink request key.")
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
        target_source(project, actor, data)
        existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=request_key).first()
        if existing:
            if existing.actor_id != actor.pk or existing.input_snapshot != data:
                raise ValidationError("Request key belongs to another backlink selection.")
            return existing
        require_billable_access(organization=project.organization)
        selected = selection(project, actor, data)
        if type(revision) is not int or revision != selected["revision"]:
            raise ValidationError("Refresh Backlinks configuration before submitting.")
        month = timezone.now().strftime("%Y-%m")
        reserved = config.reserved_exposure_usd if config.budget_month == month else Decimal("0")
        if reserved + money(data["max_cost_usd"]) > config.monthly_exposure_usd:
            raise ValidationError("Shared DataForSEO monthly estimated exposure is exhausted.")
        if JobRun.objects.filter(handler__in=PAID_HANDLERS, status__in=[JobStatus.QUEUED, JobStatus.RUNNING]).exists():
            raise SerpCapacityError("The shared DataForSEO provider slot has unfinished work.")
        config.budget_month, config.reserved_exposure_usd = month, reserved + money(data["max_cost_usd"])
        config.save(update_fields=["budget_month", "reserved_exposure_usd", "updated_at"])
        selected["budget_month"] = month
        return queue_job(project=project, actor=actor, handler=HANDLER, input_snapshot=data,
            config_snapshot=selected, idempotency_key=request_key)


def _checkpoint(job_id):
    job = JobRun.objects.select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
    if job.status != JobStatus.RUNNING or JobCancellation.objects.filter(job=job).exists():
        raise PermissionDenied
    validate_job(job, current=True)
    denied = usage_denial(job=job)
    if denied:
        raise SerpError(denied)
    return job


def _attempt(job_id):
    with transaction.atomic():
        SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).get(pk=job_id, handler=HANDLER)
        _checkpoint(job_id)
        if job.steps.exists():
            raise SerpError("request_outcome_unknown")
        JobStep.objects.create(job=job, sequence=1, name=STAGE, status=JobStep.Status.RUNNING,
            output={"reserved_exposure_usd": job.input_snapshot["max_cost_usd"], "reported_cost_usd": None, "provider_task_id": None})


def _url(value):
    if type(value) is not str or not 1 <= len(value) <= 2048 or "\\" in value or any(ord(c) <= 32 or ord(c) == 127 for c in value):
        raise ValueError
    parts = urlsplit(value)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError
    _origin(f"{parts.scheme}://{parts.netloc}")
    return parts.hostname


def _boolean(value):
    if value is not None and type(value) is not bool:
        raise ValueError
    return value


def _status(value):
    if value is not None and (type(value) is not int or not 100 <= value <= 599):
        raise ValueError
    return value


def parse_snapshot(payload, proof):
    try:
        if payload.get("status_code") != 20000 or type(payload.get("tasks")) is not list or len(payload["tasks"]) != 1:
            raise ValueError
        task = payload["tasks"][0]
        if task.get("status_code") != 20000:
            raise SerpError("provider_task_unavailable")
        task_id, results, echo = task.get("id"), task.get("result"), task.get("data")
        if (type(task_id) is not str or not re.fullmatch(r"[A-Za-z0-9-]{1,128}", task_id)
            or type(results) is not list or len(results) != 1 or type(echo) is not dict):
            raise ValueError
        expected = {"target": proof["hostname"], "mode": "as_is", "limit": LIMIT, "offset": 0,
            "backlinks_status_type": "all", "include_subdomains": False, "exclude_internal_backlinks": True,
            "rank_scale": "one_thousand", "order_by": ["last_seen,desc"]}
        if any(type(echo.get(key)) is not type(value) or echo[key] != value for key, value in expected.items()):
            raise ValueError
        result = results[0]
        if result.get("target") != proof["hostname"] or result.get("mode") != "as_is":
            raise ValueError
        items = result.get("items")
        if items is None and result.get("items_count") == 0:
            items = []
        if type(items) is not list or len(items) > LIMIT or type(result.get("items_count")) is not int or result["items_count"] != len(items):
            raise ValueError
        total = _integer(result.get("total_count"), 10**12)
        if total is not None and total < len(items):
            raise ValueError
        rows, seen, excluded = [], set(), Counter()
        hosts, anchors = Counter(), {}
        for item in items:
            if item.get("type") != "backlink":
                raise ValueError
            try:
                referring = _url(item.get("url_from"))
                target = _url(item.get("url_to"))
            except (ValidationError, ValueError, TypeError):
                excluded["unsupported_or_sensitive_url"] += 1
                continue
            if target != proof["hostname"]:
                excluded["outside_selected_hostname"] += 1
                continue
            if referring == target or referring.endswith("." + target) or target.endswith("." + referring):
                excluded["internal_or_parent_host"] += 1
                continue
            kind = item.get("item_type")
            if kind not in {"anchor", "image", "meta", "canonical", "alternate", "redirect"}:
                excluded["unsupported_link_kind"] += 1
                continue
            if item["url_from"] in seen:
                raise ValueError
            seen.add(item["url_from"])
            anchor = item.get("anchor")
            if anchor is not None and (type(anchor) is not str or len(anchor) > 10000 or any(ord(c) < 32 and c not in "\t\n\r" for c in anchor)):
                raise ValueError
            anchor_sha = sha256(anchor.encode()).hexdigest() if anchor is not None else None
            truncated = anchor is not None and len(anchor) > 256
            retained_anchor = anchor[:256] if anchor is not None else None
            attributes = item.get("attributes")
            if attributes is not None and (type(attributes) is not list or len(attributes) > 16
                or any(type(attr) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", attr) for attr in attributes)
                or len(set(attributes)) != len(attributes)):
                raise ValueError
            first, previous, last = (_updated_at(item.get(key)) for key in ("first_seen", "prev_seen", "last_seen"))
            if (first and last and datetime.fromisoformat(first) > datetime.fromisoformat(last)
                or previous and last and datetime.fromisoformat(previous) > datetime.fromisoformat(last)):
                raise ValueError
            row = {"url_from": item["url_from"], "url_to": item["url_to"], "referring_host": referring, "link_kind": kind,
                "anchor": retained_anchor, "anchor_sha256": anchor_sha, "anchor_truncated": truncated, "attributes": attributes,
                "first_seen": first, "previous_seen": previous, "last_seen": last,
                "provider_is_lost": _boolean(item.get("is_lost")), "provider_is_new": _boolean(item.get("is_new")),
                "provider_is_broken": _boolean(item.get("is_broken")), "provider_dofollow": _boolean(item.get("dofollow")),
                "provider_is_indirect": _boolean(item.get("is_indirect_link")),
                "source_status_code": _status(item.get("page_from_status_code")), "target_status_code": _status(item.get("url_to_status_code")),
                "provider_same_page_links_count": _integer(item.get("links_count"), 10**9)}
            rows.append(row)
            hosts[referring] += 1
            if anchor_sha is not None:
                group = anchors.setdefault(anchor_sha, {"anchor": retained_anchor, "anchor_sha256": anchor_sha, "truncated": truncated, "retained_rows": 0})
                group["retained_rows"] += 1
        output = {"method": METHOD, "provider": "dataforseo", "provider_task_id": task_id, "collected_at": timezone.now().isoformat(),
            "target_source": proof, "target_scope": "selected_hostname_http_https_default_ports_no_subdomains",
            "definition_reference": DEFINITION, "provider_definition_version": None, "market": None, "device": None,
            "coverage": "first20_index_records_latest_seen_order_highest_rank_link_per_referring_page_not_complete_web_or_anchor_profile",
            "provider_reported_total": total, "provider_rows_returned": len(items), "excluded_records": dict(excluded),
            "has_more": bool(result.get("search_after_token")) or total is None or total > len(items) or bool(excluded),
            "status_meaning": "provider_reported_at_index_crawl_dates_not_current_independent_link_or_http_verification",
            "absence_meaning": "absence_from_sample_never_proves_unlinked_or_lost",
            "rows": rows, "referring_hosts": [{"hostname": host, "retained_rows": amount} for host, amount in sorted(hosts.items())],
            "anchors": [anchors[key] for key in sorted(anchors)], "raw_response_retained": False,
            "reported_cost_usd": _reported_cost(payload),
            "source_sha256": sha256(json.dumps(payload, sort_keys=True, allow_nan=False).encode()).hexdigest()}
        if len(json.dumps(output, allow_nan=False).encode()) > 131072:
            raise ValueError
        return output
    except SerpError:
        raise
    except (ValidationError, ValueError, KeyError, TypeError, AttributeError, OverflowError, UnicodeError):
        raise SerpError("malformed_response") from None


def _finish(job_id, *, output=None, error="", cost=None):
    with transaction.atomic():
        config = SerpConfiguration.objects.select_for_update().get(key="primary")
        identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(of=("self",)).select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
        if job.status != JobStatus.RUNNING:
            return False
        step = job.steps.filter(sequence=1).first()
        if step and (cost is None or Decimal(cost) > money(job.input_snapshot["max_cost_usd"])):
            config.backlink_enabled = False
            if cost is not None:
                config.enabled = config.keyword_enabled = config.traffic_enabled = config.maps_enabled = False
                config.domain_metrics_enabled = False
                error = "reported_cost_exceeded_estimate"
            config.revision += 1
            SerpConfiguration.objects.filter(pk=config.pk).update(enabled=config.enabled, keyword_enabled=config.keyword_enabled,
                backlink_enabled=False, traffic_enabled=config.traffic_enabled, maps_enabled=config.maps_enabled,
                domain_metrics_enabled=config.domain_metrics_enabled, revision=config.revision, updated_at=timezone.now())
        try:
            if not source_current(job):
                raise PermissionDenied
            denied = usage_denial(job=job)
        except PermissionDenied:
            denied = "actor_or_source_revoked"
        cancelled = JobCancellation.objects.filter(job=job).exists() or bool(denied)
        job.output = output if output and not cancelled else {}
        job.error_category = (denied or "cancelled") if cancelled else error
        job.status = JobStatus.CANCELLED if cancelled else JobStatus.FAILED if error or not output else JobStatus.SUCCEEDED
        job.save(update_fields=["status", "output", "error_category", "updated_at"])
        if step:
            step.status = JobStep.Status.SUCCEEDED if output else JobStep.Status.FAILED
            step.progress_percent = 100
            step.error_category = job.error_category
            step.output = {**step.output, "reported_cost_usd": cost, "provider_task_id": output["provider_task_id"] if output else None}
            step.save()
        if hasattr(job, "usage"):
            settle_usage(job=job, actual_units=int(step is not None))
        return job.status == JobStatus.SUCCEEDED


@sensitive_variables()
def execute_snapshot(job_id):
    from .crawler import _crawl_execution_lock
    with _crawl_execution_lock(job_id) as acquired:
        if not acquired:
            return False
        with transaction.atomic():
            identity = JobRun.objects.values_list("organization_id", flat=True).get(pk=job_id, handler=HANDLER)
            Organization.objects.select_for_update().get(pk=identity)
            job = JobRun.objects.select_for_update().get(pk=job_id, handler=HANDLER)
            if job.status != JobStatus.QUEUED:
                return False
            job.status = JobStatus.RUNNING
            job.save(update_fields=["status", "updated_at"])
        cost = None
        try:
            job = _checkpoint(job_id)
            secret = credentials(configuration())
            payload = collect_backlinks(job.config_snapshot["target_source"]["hostname"], secret,
                checkpoint=lambda: _checkpoint(job_id), before_send=lambda: _attempt(job_id))
            cost = _reported_cost(payload)
            output = parse_snapshot(payload, job.config_snapshot["target_source"])
            return _finish(job_id, output=output, cost=cost)
        except (PermissionDenied, ObjectDoesNotExist):
            return _finish(job_id, error="actor_or_source_revoked", cost=cost)
        except ValidationError:
            return _finish(job_id, error="selection_changed", cost=cost)
        except SerpError as error:
            return _finish(job_id, error=error.category, cost=cost)


def recover_snapshots(*, limit=20):
    from .crawler import _crawl_execution_lock
    ids = list(JobRun.objects.filter(handler=HANDLER, status=JobStatus.RUNNING,
        updated_at__lt=timezone.now() - timedelta(minutes=3)).order_by("pk").values_list("pk", flat=True)[:limit])
    recovered = 0
    for job_id in ids:
        with _crawl_execution_lock(job_id) as acquired:
            if acquired:
                _finish(job_id, error="request_outcome_unknown")
                recovered += 1
    return recovered
