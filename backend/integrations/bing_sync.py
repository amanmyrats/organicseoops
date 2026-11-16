"""Bounded manual Bing Webmaster reads; Bing semantics, periods and unknowns stay explicit.

One job reads site traffic by day, query rows by Bing's own reporting period, crawl/index counts by
day and submitted sitemaps for one verified exact-origin site. Missing provider values stay null,
absent days stay absent, and an unavailable optional section never becomes zero.
"""
from datetime import date, datetime, timedelta, timezone as dt_timezone
from decimal import Decimal, InvalidOperation
import json
import re
from urllib.parse import urlsplit
from uuid import uuid4

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from jobs.models import JobCancellation, JobRun, JobStatus, JobStep
from jobs.usage import settle_usage, usage_denial
from tenancy.models import Organization, Project
from tenancy.services import Action, project_has_origin, require_project_action
from .bing_auth import _application, _authority, credential, parse_tokens, require_enabled, seal, unseal, verified_site
from .bing_models import BingWebmasterGrant
from .bing_transport import BingError, bing_json
from .models import IntegrationConnection, SyncCursor

HANDLER = "sync_bing_webmaster"
METHOD = "bing-webmaster-stats-v1"
HISTORY_DAYS = 180
QUERY_ROWS = 50
FEED_ROWS = 20
CRAWL_FIELDS = ("CrawledPages", "CrawlErrors", "InIndex", "InLinks", "BlockedByRobotsTxt", "Code2xx", "Code301",
    "Code302", "Code4xx", "Code5xx", "AllOtherCodes", "ConnectionTimeout", "DnsFailures")
SECTIONS = ("traffic", "queries", "crawl", "sitemaps")


def _day(value):
    if type(value) is not str or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValidationError("Choose ISO calendar dates.")
    try:
        return date.fromisoformat(value)
    except ValueError:
        raise ValidationError("Choose valid calendar dates.") from None


def validate_input(data):
    if (type(data) is not dict or set(data) != {"grant_id", "date_start", "date_end"}
        or type(data["grant_id"]) is not int or data["grant_id"] < 1):
        raise ValidationError("Choose a Bing grant and bounded window.")
    start, end = _day(data["date_start"]), _day(data["date_end"])
    if not 0 <= (end - start).days < 31:
        raise ValidationError("Choose at most31 inclusive calendar days.")
    return {}, False


def _config(grant, connection):
    return {"method": METHOD, "connection_id": connection.pk, "credential_reference": str(connection.credential_reference),
        "origin": grant.origin, "site_url": grant.site_url, "kind": grant.kind}


def bind_connection(grant):
    if grant.connection_id:
        return grant.connection
    connection = IntegrationConnection.objects.select_for_update().filter(project=grant.project,
        provider="bing_webmaster", external_property_id=grant.origin).first()
    if connection is None:
        connection = IntegrationConnection(project=grant.project, provider="bing_webmaster", external_property_id=grant.origin,
            capabilities=["api_sync", "indexing_status", "query_metrics", "sitemaps"], available_dimensions=["date", "query"],
            source_semantics="bing_webmaster_stats", source_semantics_version=METHOD, timezone="source_timestamp_offset",
            backfill_limit_days=HISTORY_DAYS)
    elif BingWebmasterGrant.objects.filter(connection=connection).exclude(pk=grant.pk).exclude(state="revoked").exists():
        raise ValidationError("This Bing connection belongs to another retained grant.")
    connection.credential_reference = uuid4()
    connection.state = "active"
    connection.save()
    cursor, _ = SyncCursor.objects.get_or_create(project=grant.project, connection=connection)
    cursor.status, cursor.position, cursor.quota_state, cursor.error_category = "idle", {}, "available", ""
    cursor.coverage_start = cursor.coverage_end = cursor.fresh_through = cursor.retry_after = None
    cursor.last_attempt_at = cursor.last_success_at = None
    cursor.revision += 1
    cursor.save()
    BingWebmasterGrant.objects.filter(pk=grant.pk, connection__isnull=True).update(connection=connection)
    grant.connection = connection
    return connection


def validate_job(job, *, current=False, allow_refresh=False):
    validate_input(job.input_snapshot)
    config = job.config_snapshot
    if (type(config) is not dict or set(config) != {"method", "connection_id", "credential_reference", "origin", "site_url", "kind"}
        or config["method"] != METHOD or job.method_version != METHOD or job.retry_of_id or job.schedule_id or job.scheduled_for
        or type(config["connection_id"]) is not int or config["connection_id"] < 1 or config["kind"] not in {"oauth", "api_key"}):
        raise ValidationError("Bing sync requires an explicit manual source selection.")
    if current:
        try:
            require_enabled()
        except BingError:
            raise PermissionDenied from None
        require_project_action(project=job.project, user=job.actor, action=Action.MANAGE_PROJECT)
        require_project_action(project=job.project, user=job.actor, action=Action.LAUNCH_JOB)
        grant = BingWebmasterGrant.objects.select_related("project__organization", "actor", "connection").get(
            pk=job.input_snapshot["grant_id"], project_id=job.project_id, organization_id=job.organization_id)
        _authority(job.project_id, grant.actor, grant.origin)
        connection = grant.connection
        if (grant.state != "active" or grant.refresh_started_at and not allow_refresh or connection is None
            or connection.state != "active" or not project_has_origin(grant.project, grant.origin)
            or config != _config(grant, connection) or connection.project_id != job.project_id
            or connection.provider != "bing_webmaster" or connection.external_property_id != grant.origin):
            raise PermissionDenied
        return grant


def source_current(job):
    try:
        validate_job(job, current=True)
        return True
    except (ObjectDoesNotExist, PermissionDenied, ValidationError):
        return False


def queue_sync(*, project, actor, grant_id, expected_revision, date_start, date_end, idempotency_key):
    from jobs.services import queue_job
    require_enabled()
    data = {"grant_id": grant_id, "date_start": date_start, "date_end": date_end}
    validate_input(data)
    if type(idempotency_key) is not str or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", idempotency_key):
        raise ValidationError("A bounded request key is required.")
    today = timezone.now().date()
    if not today - timedelta(days=HISTORY_DAYS) <= _day(date_start) <= _day(date_end) < today:
        raise ValidationError("Choose past dates within the local180-day request bound; provider availability is not guaranteed.")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        grant = BingWebmasterGrant.objects.select_for_update(of=("self",)).select_related("project", "connection").get(
            pk=grant_id, project=project, organization_id=project.organization_id)
        existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=idempotency_key).first()
        if existing:
            if existing.actor_id != actor.pk or existing.input_snapshot != data:
                raise ValidationError("This request key belongs to another sync selection.")
            return existing
        if grant.state != "active" or grant.refresh_started_at or type(expected_revision) is not int or grant.revision != expected_revision:
            raise ValidationError("Refresh Bing connection status before selecting a sync.")
        _authority(project.pk, grant.actor, grant.origin)
        connection = bind_connection(grant)
        if JobRun.objects.filter(project=project, handler=HANDLER, input_snapshot__grant_id=grant.pk,
            status__in=[JobStatus.QUEUED, JobStatus.RUNNING]).exists():
            raise ValidationError("This Bing source already has unfinished work.")
        cursor = SyncCursor.objects.select_for_update().get(connection=connection)
        if cursor.retry_after and cursor.retry_after > timezone.now() or cursor.last_attempt_at and cursor.last_attempt_at > timezone.now() - timedelta(minutes=1):
            raise ValidationError("Wait for this source's retry/throttle interval.")
        return queue_job(project=project, actor=actor, handler=HANDLER, input_snapshot=data,
            config_snapshot=_config(grant, connection), idempotency_key=idempotency_key)


def _checkpoint(job_id, *, allow_refresh=False):
    job = JobRun.objects.select_related("project__organization", "actor").get(pk=job_id, handler=HANDLER)
    if job.status != JobStatus.RUNNING or JobCancellation.objects.filter(job=job).exists():
        raise PermissionDenied
    grant = validate_job(job, current=True, allow_refresh=allow_refresh)
    denial = usage_denial(job=job)
    if denial:
        raise BingError(denial)
    return grant


@sensitive_variables()
def _credentials(job_id):
    """Return ``{"api_key": ...}`` or ``{"token": ...}``, refreshing an expiring OAuth access token once."""
    grant = _checkpoint(job_id)
    if grant.kind == "api_key":
        return {"api_key": credential(unseal("api_key", grant.encrypted_credentials), limit=128)}
    tokens = unseal("tokens", grant.encrypted_credentials)
    if type(tokens) is not dict:
        raise BingError("credential_unavailable")
    if grant.expires_at and grant.expires_at > timezone.now() + timedelta(minutes=5):
        return {"token": credential(tokens.get("access_token"))}
    refresh = credential(tokens.get("refresh_token"))
    app = _application(grant.application_id)
    secret = credential(unseal("application", app.encrypted_secret))
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=grant.organization_id)
        current = BingWebmasterGrant.objects.select_for_update().get(pk=grant.pk)
        _checkpoint(job_id)
        current.refresh_started_at = timezone.now()
        current.revision += 1
        current.save(update_fields=["refresh_started_at", "revision", "updated_at"])
        marker = current.refresh_started_at
    payload = bing_json(form={"grant_type": "refresh_token", "refresh_token": refresh, "client_id": app.client_id,
        "client_secret": secret}, checkpoint=lambda: _checkpoint(job_id, allow_refresh=True), limit=16384)
    # Persist issued material before parsing metadata or checking authority again.
    access = credential(payload.get("access_token"))
    try:
        refreshed = credential(payload["refresh_token"]) if payload.get("refresh_token") else refresh
    except ValidationError:
        refreshed = refresh
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=grant.organization_id)
        current = BingWebmasterGrant.objects.select_for_update().get(pk=grant.pk)
        if current.refresh_started_at != marker or current.state == "revoked":
            raise PermissionDenied
        current.encrypted_credentials = seal("tokens", {"access_token": access, "refresh_token": refreshed})
        current.revision += 1
        current.save(update_fields=["encrypted_credentials", "revision", "updated_at"])
    _parsed, expiry = parse_tokens(payload, previous_refresh=refreshed)
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=grant.organization_id)
        current = BingWebmasterGrant.objects.select_for_update().get(pk=grant.pk)
        if current.refresh_started_at != marker or current.state == "revoked":
            raise PermissionDenied
        current.expires_at, current.refresh_started_at = expiry, None
        current.revision += 1
        current.save(update_fields=["expires_at", "refresh_started_at", "revision", "updated_at"])
    _checkpoint(job_id)
    return {"token": access}


def source_day(value):
    """Bing WCF dates look like ``/Date(1316156400000-0700)/``; keep the provider's own offset date."""
    match = re.fullmatch(r"/Date\((-?[0-9]{1,15})([+-][0-9]{4})?\)/", value) if type(value) is str else None
    if match is None:
        raise BingError("malformed_response")
    offset = match.group(2) or "+0000"
    minutes = int(offset[1:3]) * 60 + int(offset[3:])
    if int(offset[1:3]) > 14 or int(offset[3:]) > 59:
        raise BingError("malformed_response")
    try:
        instant = datetime.fromtimestamp(int(match.group(1)) / 1000, tz=dt_timezone.utc)
    except (OverflowError, OSError, ValueError):
        raise BingError("malformed_response") from None
    return (instant + timedelta(minutes=minutes if offset[0] == "+" else -minutes)).date()


def _number(value, *, integer):
    if value is None:
        return None
    if type(value) not in {int, float}:
        raise BingError("malformed_response")
    try:
        number = Decimal(str(value))
    except InvalidOperation:
        raise BingError("malformed_response") from None
    if not number.is_finite() or not 0 <= number <= 10**12 or integer and number != number.to_integral_value():
        raise BingError("malformed_response")
    return int(number) if integer else str(number)


def _rows(payload, limit):
    rows = payload.get("d") if type(payload) is dict else None
    if type(rows) is not list or len(rows) > limit or any(type(row) is not dict for row in rows):
        raise BingError("malformed_response")
    return rows


def parse_traffic(payload, *, start, end):
    days = {}
    for row in _rows(payload, 1000):
        day = source_day(row.get("Date"))
        if not start <= day <= end:
            continue
        if day in days:
            raise BingError("malformed_response")
        days[day] = {"date": day.isoformat(), "source_timestamp": row["Date"],
            "clicks": _number(row.get("Clicks"), integer=True), "impressions": _number(row.get("Impressions"), integer=True)}
    output = [days[day] for day in sorted(days)]
    complete = len(output) == (end - start).days + 1 and all(
        row["clicks"] is not None and row["impressions"] is not None for row in output)
    return output, complete


def parse_queries(payload, *, start, end):
    rows = []
    for row in _rows(payload, 20000):
        day = source_day(row.get("Date"))
        if not start <= day <= end:
            continue
        query = row.get("Query")
        if type(query) is not str or not 1 <= len(query) <= 1000:
            raise BingError("malformed_response")
        rows.append({"period_date": day.isoformat(), "source_timestamp": row["Date"], "query": query[:200],
            "query_truncated": len(query) > 200, "impressions": _number(row.get("Impressions"), integer=True),
            "clicks": _number(row.get("Clicks"), integer=True),
            "avg_impression_position": _number(row.get("AvgImpressionPosition"), integer=False),
            "avg_click_position": _number(row.get("AvgClickPosition"), integer=False)})
    rows.sort(key=lambda row: (-(row["impressions"] or 0), row["period_date"], row["query"]))
    return rows[:QUERY_ROWS], len(rows)


def parse_crawl(payload, *, start, end):
    days = {}
    for row in _rows(payload, 1000):
        day = source_day(row.get("Date"))
        if not start <= day <= end:
            continue
        if day in days:
            raise BingError("malformed_response")
        days[day] = {"date": day.isoformat(), "source_timestamp": row["Date"],
            **{name: _number(row.get(name), integer=True) for name in CRAWL_FIELDS}}
    return [days[day] for day in sorted(days)]


def parse_feeds(payload, *, origin):
    feeds = []
    for row in _rows(payload, 1000)[:FEED_ROWS]:
        url = row.get("Url")
        if type(url) is not str or len(url) > 2048:
            raise BingError("malformed_response")
        try:
            parts = urlsplit(url)
            same_origin = f"{parts.scheme}://{parts.netloc}".lower() == origin.lower()
        except ValueError:
            same_origin = False
        status, kind = row.get("Status"), row.get("Type")
        feeds.append({"url": url if same_origin else None, "url_outside_origin": not same_origin,
            "type": kind[:40] if type(kind) is str else None, "status": status[:40] if type(status) is str else None,
            "url_count": _number(row.get("UrlCount"), integer=True),
            "last_crawled": _feed_day(row.get("LastCrawled")), "submitted": _feed_day(row.get("Submitted"))})
    return feeds


def _feed_day(value):
    # Bing uses a year-1 sentinel for "never"; anything before 2000 is unknown, not a date.
    try:
        day = source_day(value)
    except BingError:
        return None
    return day.isoformat() if day.year >= 2000 else None


def _finish(job_id, *, output=None, error="", actual_units=1):
    identity = JobRun.objects.filter(pk=job_id, handler=HANDLER).values_list("organization_id", flat=True).first()
    if identity is None:
        return False
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=identity)
        job = JobRun.objects.select_for_update(no_key=True).select_related("project__organization", "actor").get(pk=job_id)
        if job.status != JobStatus.RUNNING:
            return False
        cursor = SyncCursor.objects.select_for_update().get(connection_id=job.config_snapshot["connection_id"], project=job.project)
        cancelled = JobCancellation.objects.filter(job=job).exists()
        allowed = source_current(job) and not usage_denial(job=job)
        if cancelled or not allowed:
            error, output = "cancelled" if cancelled else "source_revoked", None
        complete = bool(output and output["complete_window"] and all(output["sections"][name] == "available" for name in SECTIONS))
        job.output = output or {}
        job.status = JobStatus.CANCELLED if cancelled or not allowed else JobStatus.FAILED if error else (
            JobStatus.SUCCEEDED if complete else JobStatus.PARTIALLY_SUCCEEDED)
        job.error_category = error or ("" if complete else "partial_coverage")
        job.save(update_fields=["status", "output", "error_category", "updated_at"])
        cursor.status = "succeeded" if job.status == JobStatus.SUCCEEDED else "partially_succeeded" if output else "failed"
        cursor.error_category = job.error_category
        cursor.quota_state = "limited" if error == "quota_limited" else "available"
        cursor.retry_after = timezone.now() + timedelta(minutes=15) if error == "quota_limited" else None
        next_start = cursor.position.get("next_start")
        anchor = cursor.position.get("anchor_start")
        if output:
            cursor.coverage_start, cursor.coverage_end = _day(job.input_snapshot["date_start"]), _day(job.input_snapshot["date_end"])
            cursor.last_success_at = timezone.now()
            next_day = _day(next_start) if next_start else cursor.coverage_start
            anchor = anchor or cursor.coverage_start.isoformat()
            if output["complete_window"] and cursor.coverage_start <= next_day <= cursor.coverage_end + timedelta(days=1):
                next_day = cursor.coverage_end + timedelta(days=1)
                cursor.fresh_through = cursor.coverage_end
            next_start = next_day.isoformat()
        cursor.position = {"method": METHOD, "job_id": job.pk, "window_complete": bool(output and output["complete_window"]),
            "next_start": next_start, "anchor_start": anchor}
        cursor.revision += 1
        cursor.save()
        JobStep.objects.create(job=job, sequence=1, name="Read bounded Bing Webmaster statistics", progress_percent=100,
            status=JobStep.Status.SUCCEEDED if output else JobStep.Status.FAILED,
            output={"traffic_days": len(output["traffic"]), "query_rows": len(output["queries"])} if output else {},
            error_category=job.error_category)
        if hasattr(job, "usage"):
            settle_usage(job=job, actual_units=actual_units)
        return bool(output)


def _optional(read, parse, sections, name):
    """Optional sections fail independently and are recorded as unavailable, never as zero."""
    try:
        value = parse(read())
        sections[name] = "available"
        return value
    except BingError as error:
        if error.category not in {"provider_unavailable", "malformed_response"}:
            raise
        sections[name] = "unavailable_" + error.category
        return None


@sensitive_variables()
def execute_sync(job_id):
    from jobs.crawler import _crawl_execution_lock
    with _crawl_execution_lock(job_id) as acquired:
        if not acquired:
            return False
        identity = JobRun.objects.filter(pk=job_id, handler=HANDLER).values_list("organization_id", flat=True).first()
        if identity is None:
            return False
        with transaction.atomic():
            Organization.objects.select_for_update().get(pk=identity)
            job = JobRun.objects.select_for_update(no_key=True).select_related("project__organization", "actor").get(pk=job_id)
            if job.status != JobStatus.QUEUED:
                return False
            job.status = JobStatus.RUNNING
            job.save(update_fields=["status", "updated_at"])
            cursor = SyncCursor.objects.select_for_update().get(connection_id=job.config_snapshot["connection_id"], project=job.project)
            cursor.status, cursor.error_category, cursor.retry_after = "running", "", None
            cursor.last_attempt_at = timezone.now()
            cursor.revision += 1
            cursor.save()
        started = False
        try:
            grant = _checkpoint(job_id)
            started = True
            auth = _credentials(job_id)
            checkpoint = lambda: _checkpoint(job_id)
            site = {"siteUrl": grant.site_url}

            def read(method, params=None):
                return bing_json(method, params=params, checkpoint=checkpoint, **auth)

            if verified_site(read("GetUserSites"), origin=grant.origin) != grant.site_url:
                raise BingError("verified_property_unavailable")
            start, end = _day(job.input_snapshot["date_start"]), _day(job.input_snapshot["date_end"])
            traffic, complete = parse_traffic(read("GetRankAndTrafficStats", site), start=start, end=end)
            sections = {"traffic": "available"}
            queries = _optional(lambda: read("GetQueryStats", site), lambda payload: parse_queries(payload, start=start, end=end),
                sections, "queries")
            crawl = _optional(lambda: read("GetCrawlStats", site), lambda payload: parse_crawl(payload, start=start, end=end),
                sections, "crawl")
            feeds = _optional(lambda: read("GetFeeds", site), lambda payload: parse_feeds(payload, origin=grant.origin),
                sections, "sitemaps")
            if verified_site(read("GetUserSites"), origin=grant.origin) != grant.site_url:
                raise BingError("verified_property_unavailable")
            output = {"method": METHOD, "provider": "bing_webmaster", "origin": grant.origin, "site_url": grant.site_url,
                "credential_kind": grant.kind, "date_start": start.isoformat(), "date_end": end.isoformat(),
                "calendar": "provider_returned_timestamp_offset", "coverage": "provider_reported_not_guaranteed_complete_or_final",
                "query_grain": "bing_reporting_period_not_daily", "query_row_limit": QUERY_ROWS,
                "complete_window": complete, "sections": sections, "traffic": traffic,
                "queries": queries[0] if queries else [], "query_rows_in_window": queries[1] if queries else None,
                "crawl": crawl or [], "sitemaps": feeds or []}
            if len(json.dumps(output).encode()) > 65536:
                raise BingError("malformed_response")
            return _finish(job_id, output=output)
        except (PermissionDenied, ObjectDoesNotExist):
            return _finish(job_id, error="source_revoked", actual_units=int(started))
        except ValidationError:
            return _finish(job_id, error="reauthorization_required", actual_units=int(started))
        except BingError as error:
            return _finish(job_id, error=error.category, actual_units=int(started))


def reconcile_stuck_syncs(*, limit=20):
    from jobs.crawler import _crawl_execution_lock
    ids = list(JobRun.objects.filter(handler=HANDLER, status=JobStatus.RUNNING,
        updated_at__lt=timezone.now() - timedelta(minutes=3)).order_by("pk").values_list("pk", flat=True)[:limit])
    recovered = 0
    for job_id in ids:
        with _crawl_execution_lock(job_id) as acquired:
            if acquired and JobRun.objects.filter(pk=job_id, status=JobStatus.RUNNING).exists():
                _finish(job_id, error="request_outcome_unknown")
                recovered += 1
    return recovered
