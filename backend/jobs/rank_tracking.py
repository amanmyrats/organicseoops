"""CI-03: tracked keywords and the project's rank tracking campaign (cadence and monthly budget cap).

C03.1 stores the settings. C03.2 (`run_due_campaigns`, on the existing one-minute `jobs.schedule_due` Beat tick)
turns enabled campaigns into SERP observations through `serp.queue_observation`: at most one per tick platform-wide
(the shared provider slot allows one unfinished paid request), each tracked keyword at most once per cadence period,
missed periods are never caught up, and a campaign stops at its monthly cap. Keywords follow `serp.validate_input`;
market codes are checked for shape here and against the operator-reviewed `SerpConfiguration` when read
(`market_supported`) and scheduled.
"""
from datetime import date, datetime, time, timedelta, timezone as dt_timezone
from decimal import Decimal
import logging
import math
import re
from urllib.parse import urlsplit

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import DatabaseError, IntegrityError, transaction
from django.db.models import F, Q
from django.utils import timezone

from integrations.oauth import _verified
from integrations.serp_models import SerpConfiguration
from tenancy.models import DomainAlias, Organization, Project, normalize_origin
from tenancy.services import Action, project_has_origin, require_project_action

from .findings import in_scope_page_url
from .models import JobRun, JobStatus, RankObservation, RankTrackingCampaign, TrackedKeyword
from .serp import HANDLER, SHARED_PROVIDER_HANDLERS, SerpCapacityError, money, queue_observation
from .usage import UsageLimitError, require_billable_access

CADENCE_DAYS = {"daily": 1, "every_3_days": 3, "weekly": 7}
# Periods are UTC days counted from a Monday, so weekly periods start on Mondays and every period boundary is fixed
# (re-enabling or editing a campaign never shifts it).
PERIOD_EPOCH = date(1970, 1, 5)
REQUEST_PREFIX = "rank-"
CAMPAIGNS_PER_TICK = 20
# The `jobs.schedule_due` Beat interval (config/settings.py); each tick queues at most one observation platform-wide.
SCHEDULER_TICK_SECONDS = 60
PLATFORM_REQUESTS_PER_DAY = 24 * 60 * 60 // SCHEDULER_TICK_SECONDS
PREVIEW_MONTH_DAYS = 31
DEFER_AFTER_REFUSAL = timedelta(minutes=5)
DEFER_AFTER_USAGE_LIMIT = timedelta(hours=1)
DEVICES = ("desktop", "mobile")
MAX_KEYWORDS = 500
MAX_TAGS = 10
MAX_TAG_LENGTH = 40
MAX_KEYWORD_LENGTH = 200
MAX_TARGET_URL_LENGTH = 2048
# C03.6d1: one bulk add request (GSC or file import); larger imports are sent in several requests.
MAX_BULK_ROWS = 100
BULK_REQUIRED = frozenset({"keyword", "location_code", "language_code", "device"})
BULK_STATUSES = ("added", "duplicate", "invalid", "cap_reached")
_LANGUAGE = re.compile(r"[a-z]{2,3}(?:-[A-Za-z]{2,4})?")
_REQUEST_KEY = re.compile(r"rank-([1-9][0-9]{0,17})-([0-9]{8})")
OBSERVATION_METHOD = "rank-observation-v1"
logger = logging.getLogger(__name__)


class KeywordConflict(ValidationError):
    pass


def _plain(value, limit):
    """Stripped text with inner whitespace collapsed; None when empty, too long or holding control characters."""
    if type(value) is not str:
        return None
    text = " ".join(value.split())
    if not 1 <= len(text) <= limit or any(ord(c) < 32 or ord(c) == 127 for c in text):
        return None
    return text


def normalize_keyword(value):
    """The keyword as stored, under the same rules as `serp.validate_input` (no search operators)."""
    text = _plain(value, MAX_KEYWORD_LENGTH)
    if text is None or ":" in text:
        raise ValidationError("Enter a plain keyword of up to 200 characters. Search operators are unavailable.")
    return text


def normalize_market(location_code, language_code, device):
    if (type(location_code) is not int or not 1 <= location_code <= 999999999 or type(language_code) is not str
            or not _LANGUAGE.fullmatch(language_code) or device not in DEVICES):
        raise ValidationError("Choose a location code, a language code and desktop or mobile.")
    return location_code, language_code, device


def normalize_tags(value):
    if type(value) is not list or len(value) > MAX_TAGS:
        raise ValidationError("Use up to 10 tags.")
    tags, seen = [], set()
    for item in value:
        tag = _plain(item, MAX_TAG_LENGTH)
        if tag is None:
            raise ValidationError("Use tags of 1 to 40 characters.")
        if tag.casefold() not in seen:
            seen.add(tag.casefold())
            tags.append(tag)
    return tags


def valid_target_url(project, url):
    return type(url) is str and len(url) <= MAX_TARGET_URL_LENGTH and in_scope_page_url(project, url)


def _who(user_id, viewer):
    """Shown relative to the viewer; member emails and user ids are not exposed."""
    return None if user_id is None else "you" if user_id == viewer.pk else "another_member"


def _provider_config(now=None):
    """The enabled, still-reviewed SERP configuration, or None when SERP collection is unavailable."""
    config = SerpConfiguration.objects.filter(key="primary").first()
    if config is None or not config.enabled or config.reviewed_until <= (now or timezone.now()):
        return None
    return config


def provider_markets():
    """The operator-reviewed SERP markets, or None when SERP collection is unavailable."""
    config = _provider_config()
    if config is None:
        return None
    return {"locations": dict(config.locations), "languages": dict(config.languages)}


def _usd(value):
    return format(value.normalize(), "f")


def reserved_this_month(campaign, now=None):
    """Estimated exposure the scheduler reserved for this campaign in the current UTC month (provider estimate)."""
    month = (now or timezone.now()).strftime("%Y-%m")
    return campaign.reserved_usd if campaign.budget_month == month else Decimal("0")


def cost_preview(*, project, cadence=None, monthly_budget_usd=None, now=None):
    """C03.2b: read-only monthly estimate for the project's tracked keywords; proposed values are never saved.

    `cadence`/`monthly_budget_usd` (a decimal string, `serp.money` rules) preview a change; left out, the stored
    campaign's values are used (cadence defaults to weekly, no cap without a campaign). Provider-dependent numbers are
    `None` (not 0) while SERP collection is unavailable. Platform-wide operator exposure is never served: it sums
    every tenant. Counts the cadence periods that start in a 31-day month, so it is an estimate, not a maximum; the
    campaign's monthly cap is the hard limit.
    """
    now = now or timezone.now()
    if cadence is not None and cadence not in CADENCE_DAYS:
        raise ValidationError("Choose daily, every 3 days or weekly.")
    proposed_cap = None if monthly_budget_usd is None else money(monthly_budget_usd)
    campaign = RankTrackingCampaign.objects.filter(project=project).first()
    used_cadence = cadence or (campaign.cadence if campaign else RankTrackingCampaign._meta.get_field("cadence").default)
    cap = proposed_cap if proposed_cap is not None else campaign.monthly_budget_usd if campaign else None
    reserved = reserved_this_month(campaign, now) if campaign else Decimal("0")
    remaining = None if cap is None else max(cap - reserved, Decimal("0"))
    markets = list(TrackedKeyword.objects.filter(project=project).values_list("location_code", "language_code"))
    periods = math.ceil(PREVIEW_MONTH_DAYS / CADENCE_DAYS[used_cadence])
    config = _provider_config(now)
    supported = excluded = cost = requests = monthly = cap_requests = remaining_requests = None
    if config is not None:
        locations, languages = dict(config.locations), dict(config.languages)
        supported = sum(1 for location, language in markets if str(location) in locations and language in languages)
        excluded, cost = len(markets) - supported, config.estimated_task_cost_usd
        requests = supported * periods
        monthly = cost * requests
        if cost > 0 and cap is not None:
            cap_requests, remaining_requests = int(cap // cost), int(remaining // cost)
    usd = lambda value: None if value is None else _usd(value)
    return {
        "provider_available": config is not None, "estimate_source": "provider_estimate",
        "cadence": used_cadence, "interval_days": CADENCE_DAYS[used_cadence], "cadence_proposed": cadence is not None,
        "monthly_budget_usd": usd(cap), "budget_proposed": proposed_cap is not None,
        "campaign_enabled": bool(campaign and campaign.enabled),
        "keywords_total": len(markets), "supported_keywords": supported, "excluded_unsupported_keywords": excluded,
        "estimated_cost_per_request_usd": usd(cost), "periods_per_month": periods, "requests_per_month": requests,
        "estimated_monthly_cost_usd": usd(monthly), "requests_per_month_within_cap": cap_requests,
        "budget_month": now.astimezone(dt_timezone.utc).strftime("%Y-%m"),
        "reserved_this_month_usd": _usd(reserved), "remaining_this_month_usd": usd(remaining),
        "requests_remaining_this_month": remaining_requests,
        "formula": {"requests_per_month": f"supported_keywords × ceil({PREVIEW_MONTH_DAYS} / interval_days)",
                    "estimated_monthly_cost_usd": "requests_per_month × estimated_cost_per_request_usd"},
        "platform_ceiling": {"requests_per_tick": 1, "tick_seconds": SCHEDULER_TICK_SECONDS,
                             "requests_per_day": PLATFORM_REQUESTS_PER_DAY, "shared_by_all_projects": True},
        "notes": ["estimate_not_maximum", "monthly_cap_is_hard_limit", "unsupported_markets_never_requested",
                  "platform_ceiling_shared"],
    }


def campaign_summary(campaign, viewer):
    if campaign is None:
        return None
    return {"cadence": campaign.cadence, "interval_days": CADENCE_DAYS[campaign.cadence],
            "monthly_budget_usd": _usd(campaign.monthly_budget_usd),
            "reserved_this_month_usd": _usd(reserved_this_month(campaign)), "stop_reason": campaign.stop_reason or None,
            "enabled": campaign.enabled, "enabled_by": _who(campaign.enabled_by_id, viewer) if campaign.enabled else None,
            "enabled_at": campaign.enabled_at.isoformat() if campaign.enabled and campaign.enabled_at else None,
            "created_by": _who(campaign.created_by_id, viewer), "updated_at": campaign.updated_at.isoformat()}


def keyword_summary(item, viewer, markets=None):
    supported = None if markets is None else (
        str(item.location_code) in markets["locations"] and item.language_code in markets["languages"])
    return {"keyword_id": item.pk, "keyword": item.keyword, "location_code": item.location_code,
            "language_code": item.language_code, "device": item.device, "tags": list(item.tags),
            "target_url": item.target_url or None, "market_supported": supported,
            "created_by": _who(item.created_by_id, viewer), "created_at": item.created_at.isoformat()}


def save_campaign(*, project, actor, cadence, monthly_budget_usd, enabled, acknowledge_paid_requests=False):
    """Create or update the project's campaign; returns (campaign, created).

    Saving it enabled needs an explicit paid-request acknowledgement and a verified manager, who becomes the actor
    the scheduler re-checks. Changing an enabled campaign re-acknowledges it under the saving manager.
    """
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if cadence not in CADENCE_DAYS or type(enabled) is not bool:
        raise ValidationError("Choose daily, every 3 days or weekly.")
    budget = money(monthly_budget_usd)
    if enabled and (acknowledge_paid_requests is not True or not _verified(actor)):
        raise ValidationError("Enabling rank tracking needs an explicit acknowledgement of paid SERP requests "
                              "from a verified manager.")
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=project.pk)
        campaign = RankTrackingCampaign.objects.filter(project=project).first()
        created = campaign is None
        if created:
            campaign = RankTrackingCampaign(project=project, created_by=actor)
        campaign.cadence, campaign.monthly_budget_usd, campaign.enabled = cadence, budget, enabled
        # A changed cadence or cap is looked at on the next tick; the period rule still prevents double requests.
        campaign.next_run_at, campaign.stop_reason = None, ""
        if enabled:
            campaign.enabled_by, campaign.enabled_at = actor, timezone.now()
        campaign.full_clean()
        campaign.save()
        return campaign, created


def _keyword_fields(project, keyword, location_code, language_code, device, tags=None, target_url=None):
    """The normalized fields of one keyword to add; raises `ValidationError` with an `invalid_*` code."""
    # Text PostgreSQL cannot store (a lone surrogate) or a URL `urlsplit` rejects is an invalid row, not a failed batch.
    try:
        keyword = normalize_keyword(keyword)
        keyword.encode("utf-8")
    except (ValidationError, UnicodeError):
        raise ValidationError("Enter a plain keyword.", code="invalid_keyword") from None
    try:
        location_code, language_code, device = normalize_market(location_code, language_code, device)
    except ValidationError:
        raise ValidationError("Choose a market and device.", code="invalid_market") from None
    try:
        tags = normalize_tags([] if tags is None else tags)
        for tag in tags:
            tag.encode("utf-8")
    except (ValidationError, UnicodeError):
        raise ValidationError("Use valid tags.", code="invalid_tags") from None
    try:
        valid_url = target_url is None or (valid_target_url(project, target_url) and bool(target_url.encode("utf-8")))
    except (ValueError, UnicodeError):
        valid_url = False
    if not valid_url:
        raise ValidationError("Choose a target page URL inside this project's crawl scope.", code="invalid_target_url")
    return {"keyword": keyword, "location_code": location_code, "language_code": language_code, "device": device,
            "tags": tags, "target_url": target_url or ""}


def _tracked(project, fields):
    return TrackedKeyword.objects.filter(project=project, keyword__iexact=fields["keyword"],
                                         location_code=fields["location_code"], language_code=fields["language_code"],
                                         device=fields["device"]).exists()


def _insert_keyword(project, actor, fields):
    """Inside the caller's project lock: the new keyword, or `KeywordConflict` (the database is the authority on
    case-insensitive duplicates, including two rows of one batch)."""
    if _tracked(project, fields):
        raise KeywordConflict("This keyword is already tracked for this market and device.")
    item = TrackedKeyword(project=project, created_by=actor, **fields)
    item.full_clean(validate_constraints=False)
    try:
        with transaction.atomic():
            item.save()
    except IntegrityError:
        raise KeywordConflict("This keyword is already tracked for this market and device.") from None
    return item


def _keywords_added(project):
    # A drained campaign waits for its next period; a new keyword is collected in the current one.
    RankTrackingCampaign.objects.filter(project=project, next_run_at__isnull=False).update(next_run_at=None)


def add_keyword(*, project, actor, keyword, location_code, language_code, device, tags=None, target_url=None):
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    fields = _keyword_fields(project, keyword, location_code, language_code, device, tags, target_url)
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=project.pk)
        if TrackedKeyword.objects.filter(project=project).count() >= MAX_KEYWORDS:
            raise ValidationError("This project already tracks the most keywords allowed.")
        item = _insert_keyword(project, actor, fields)
        _keywords_added(project)
        return item


def add_keywords(*, project, actor, rows):
    """C03.6d1 bulk add (GSC or file import): up to `MAX_BULK_ROWS` rows shaped like `add_keyword`'s arguments.

    Every row gets its own result, in order: `added` (with the keyword), `duplicate` (already tracked for that market
    and device, or an earlier row of this batch), `invalid` (with a `reason` code; the row is never echoed) or
    `cap_reached` (the project reached `MAX_KEYWORDS`). Rows never fail each other: valid rows are added even when
    others are not. Returns (results, counts, added items)."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if type(rows) is not list or not 1 <= len(rows) <= MAX_BULK_ROWS:
        raise ValidationError(f"Send 1 to {MAX_BULK_ROWS} keywords.")
    prepared = []
    for row in rows:
        if type(row) is not dict:
            prepared.append("not_an_object")
        elif not BULK_REQUIRED <= set(row) <= BULK_REQUIRED | {"tags", "target_url"}:
            prepared.append("unexpected_fields")
        else:
            try:
                prepared.append(_keyword_fields(project, **row))
            except ValidationError as error:
                prepared.append(error.code or "invalid_keyword")
    results, added = [], []
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=project.pk)
        count = TrackedKeyword.objects.filter(project=project).count()
        for index, fields in enumerate(prepared):
            if type(fields) is str:
                results.append({"index": index, "status": "invalid", "reason": fields, "keyword": None})
                continue
            # Already tracked reads as a duplicate even at the cap, so a re-sent import never claims the cap blocked it.
            if _tracked(project, fields):
                results.append({"index": index, "status": "duplicate", "reason": None, "keyword": None})
                continue
            if count >= MAX_KEYWORDS:
                results.append({"index": index, "status": "cap_reached", "reason": None, "keyword": None})
                continue
            try:
                item = _insert_keyword(project, actor, fields)
            except KeywordConflict:
                results.append({"index": index, "status": "duplicate", "reason": None, "keyword": None})
                continue
            count += 1
            added.append(item)
            results.append({"index": index, "status": "added", "reason": None, "keyword": item})
        if added:
            _keywords_added(project)
    counts = {status: sum(1 for item in results if item["status"] == status) for status in BULK_STATUSES}
    return results, counts, added


def apply_keyword_list(*, project, actor, keyword_list, location_code, language_code, device, tags=None):
    """C17.2b: track every keyword of one shared list for one market and device, as `add_keywords` does.

    The list must belong to the project's organization (else `SharedKeywordList.DoesNotExist`). Rows go through
    `add_keywords` in chunks of `MAX_BULK_ROWS`, so the project's keyword cap, duplicate rule and market and tag checks
    are the existing ones; rows never fail each other. Returns (results, counts) with one result per list keyword:
    `index` (list order), `keyword` (the list's own text), `status` and `reason`."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if keyword_list.organization_id != project.organization_id:
        raise ObjectDoesNotExist("Keyword list not found.")
    keywords = list(keyword_list.keywords)
    if not keywords:
        raise ValidationError("This keyword list is empty.")
    # One request-level market and tag set: a bad one fails the request instead of every row.
    location_code, language_code, device = normalize_market(location_code, language_code, device)
    tags = normalize_tags([] if tags is None else tags)
    results = []
    for start in range(0, len(keywords), MAX_BULK_ROWS):
        rows = [{"keyword": text, "location_code": location_code, "language_code": language_code, "device": device,
                 "tags": tags} for text in keywords[start:start + MAX_BULK_ROWS]]
        chunk, _, _ = add_keywords(project=project, actor=actor, rows=rows)
        results += [{"index": start + item["index"], "keyword": keywords[start + item["index"]],
                     "status": item["status"], "reason": item["reason"]} for item in chunk]
    counts = {status: sum(1 for item in results if item["status"] == status) for status in BULK_STATUSES}
    return results, counts


def update_keyword(*, project, actor, keyword_id, changes):
    """Change a tracked keyword's tags and/or target URL (`None` clears it); keyword and market stay fixed."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    if type(changes) is not dict or not changes or not set(changes) <= {"tags", "target_url"}:
        raise ValidationError("Change tags or the target URL.")
    tags = normalize_tags(changes["tags"]) if "tags" in changes else None
    url = changes.get("target_url")
    if url is not None and not valid_target_url(project, url):
        raise ValidationError("Choose a target page URL inside this project's crawl scope.")
    with transaction.atomic():
        item = TrackedKeyword.objects.select_for_update().get(pk=keyword_id, project=project)
        if tags is not None:
            item.tags = tags
        if "target_url" in changes:
            item.target_url = url or ""
        item.full_clean(validate_constraints=False)
        item.save(update_fields=["tags", "target_url"])
        return item


def delete_keyword(*, project, actor, keyword_id):
    """Stop tracking a keyword and remove its observation history (C03.3); its SERP jobs stay as evidence."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    with transaction.atomic():
        item = TrackedKeyword.objects.select_for_update().filter(pk=keyword_id, project=project).first()
        if item is None:
            raise TrackedKeyword.DoesNotExist
        RankObservation.objects.filter(project=project, keyword=item).delete()
        item.delete()


def project_origins(project):
    """The project's canonical origin and domain aliases, as currently configured."""
    return {project.canonical_origin, *DomainAlias.objects.filter(
        project=project, organization_id=project.organization_id).values_list("origin", flat=True)}


def _own(url, origins):
    try:
        parts = urlsplit(url)
        return normalize_origin(f"{parts.scheme}://{parts.netloc}") in origins
    except (ValidationError, ValueError):
        return False


def _ai_overview_facts(output, origins):
    """(state, cited, cited hosts). `cited` is True/False only for a loaded AI Overview with a complete host list."""
    if "ai_overview" not in output:  # Recorded before C03.3: presence is known from the features, citations are not.
        return ("present_unknown" if "ai_overview" in output["features"] else "absent"), None, []
    facts = output["ai_overview"]
    if facts is None:
        return "absent", None, []
    if facts["state"] != "loaded":
        return f"present_{facts['state']}", None, []
    ours = {urlsplit(origin).hostname for origin in origins}
    cited = sorted(ours & set(facts["reference_hosts"]))
    if cited:
        return "present_loaded", True, cited
    return "present_loaded", (None if facts["reference_hosts_truncated"] else False), []


def record_observation(job):
    """C03.3: the job's `RankObservation`, built from its stored output; idempotent. None when the job is not a
    succeeded rank-tracking request for a keyword still tracked in the same project with the same query and market.

    "Ours" is matched against the project's current canonical origin and aliases (the stored `matches_origin` only
    knows the canonical origin). Position is our best `rank_group` in the returned top 10; every own row is kept for
    cannibalization (C03.4).
    """
    match = _REQUEST_KEY.fullmatch(job.idempotency_key or "")
    if (job.handler != HANDLER or job.status != JobStatus.SUCCEEDED or match is None or job.schedule_id
            or job.scheduled_for is not None or not job.output):
        return None
    existing = RankObservation.objects.filter(job=job).first()
    if existing is not None:
        return existing
    keyword = TrackedKeyword.objects.filter(pk=int(match[1]), project_id=job.project_id).first()
    data, output = job.input_snapshot, job.output
    if keyword is None or (data["query"], data["location_code"], data["language_code"], data["device"]) != (
            keyword.keyword, keyword.location_code, keyword.language_code, keyword.device):
        return None
    try:
        start = datetime.strptime(match[2], "%Y%m%d").date()
    except ValueError:
        return None
    origins = project_origins(job.project)
    own, competitors = [], []
    for row in sorted(output["rows"], key=lambda row: row["rank_group"]):
        entry = {"rank_group": row["rank_group"], "rank_absolute": row["rank_absolute"], "url": row["url"]}
        if _own(row["url"], origins):
            if type(row.get("title")) is str and row["title"]:  # C27.1a: ours only; absent before then.
                entry["title"] = row["title"]
            own.append(entry)
        else:
            competitors.append({**entry, "domain": row["domain"]})
    best = own[0] if own else None
    state, cited, cited_hosts = _ai_overview_facts(output, origins)
    return RankObservation.objects.create(
        project_id=job.project_id, keyword=keyword, job=job, method_version=OBSERVATION_METHOD, period_start=start,
        observed_at=datetime.fromisoformat(output["observed_at"]), origin=data["origin"],
        target_url=keyword.target_url, position=best and best["rank_group"],
        rank_absolute=best and best["rank_absolute"], landing_url=best["url"] if best else "", own_results=own,
        competitors=competitors, features=list(output["features"]), ai_overview=state, ai_overview_cited=cited,
        ai_overview_cited_hosts=cited_hosts)


def record_observation_safely(job):
    """Called from `serp._finish` inside its transaction: a failure rolls back only this savepoint and is logged."""
    try:
        with transaction.atomic():
            return record_observation(job)
    except (DatabaseError, ValidationError, ValueError, KeyError, TypeError, AttributeError):
        logger.warning("Rank observation not recorded for job %s.", job.pk, exc_info=True)
        return None


def period_start(now, cadence):
    """Start (UTC midnight) of the cadence period that contains `now`."""
    today = now.astimezone(dt_timezone.utc).date()
    start = today - timedelta(days=(today - PERIOD_EPOCH).days % CADENCE_DAYS[cadence])
    return datetime.combine(start, time.min, tzinfo=dt_timezone.utc)


def _next_month(now):
    first = now.astimezone(dt_timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return (first + timedelta(days=32)).replace(day=1)


def request_key(keyword_id, start):
    """The observation's request key: the only link from a SERP job to its tracked keyword and period (C03.3)."""
    return f"{REQUEST_PREFIX}{keyword_id}-{start:%Y%m%d}"


def _due_keyword(campaign, markets, start):
    """The first tracked keyword in a supported market without a request in the current period, else None.

    A request made since the period started (under any cadence) counts, so a cadence change never repeats a keyword
    inside the new period; the current period's own key always counts.
    """
    done = set()
    keys = JobRun.objects.filter(project_id=campaign.project_id, handler=HANDLER,
                                 idempotency_key__startswith=REQUEST_PREFIX).filter(
        Q(created_at__gte=start) | Q(idempotency_key__endswith=f"-{start:%Y%m%d}")).values_list("idempotency_key", flat=True)
    for key in keys:
        parts = key.split("-")
        if len(parts) == 3 and parts[1].isdigit():
            done.add(int(parts[1]))
    for item in TrackedKeyword.objects.filter(project_id=campaign.project_id).order_by("pk"):
        if (item.pk not in done and str(item.location_code) in markets["locations"]
                and item.language_code in markets["languages"]):
            return item
    return None


def _pause(campaign, reason, until):
    campaign.stop_reason, campaign.next_run_at = reason[:40], until
    campaign.save(update_fields=["stop_reason", "next_run_at"])


def _disable(campaign, reason):
    """Switch a campaign off; a manager must re-acknowledge paid requests to restart it."""
    campaign.enabled, campaign.stop_reason, campaign.next_run_at = False, reason[:40], None
    campaign.save(update_fields=["enabled", "stop_reason", "next_run_at", "updated_at"])


def _serve(campaign_id, now):
    """Queue at most one observation for one campaign. Returns "queued", "provider_busy" (end the tick) or "next"."""
    with transaction.atomic():
        # Same lock order as `serp.queue_observation`: configuration, organization, project, then the campaign.
        config = SerpConfiguration.objects.select_for_update().filter(key="primary").first()
        if config is None or not config.enabled or config.reviewed_until <= now:
            return "provider_busy"
        organization_id, project_id = RankTrackingCampaign.objects.values_list(
            "project__organization_id", "project_id").get(pk=campaign_id)
        Organization.objects.select_for_update().get(pk=organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project_id)
        campaign = RankTrackingCampaign.objects.select_for_update(of=("self",)).select_related("enabled_by").get(
            pk=campaign_id)
        if not campaign.enabled or campaign.next_run_at is not None and campaign.next_run_at > now:
            return "next"
        if JobRun.objects.filter(handler__in=SHARED_PROVIDER_HANDLERS,
                                 status__in=[JobStatus.QUEUED, JobStatus.RUNNING]).exists():
            return "provider_busy"
        cost, month = config.estimated_task_cost_usd, now.strftime("%Y-%m")
        platform = config.reserved_exposure_usd if config.budget_month == month else Decimal("0")
        if platform + cost > config.monthly_exposure_usd:
            return "provider_busy"  # The operator's platform exposure is spent: wait, never disable the campaign.
        actor = campaign.enabled_by
        try:
            require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
            if not actor.is_active or not _verified(actor) or not project_has_origin(project, project.canonical_origin):
                raise PermissionDenied
            require_billable_access(organization=project.organization)
        except UsageLimitError as error:
            _disable(campaign, getattr(error, "category", "") or "billable_access_unavailable")
            return "next"
        except (PermissionDenied, ValidationError, ObjectDoesNotExist):
            _disable(campaign, "actor_or_origin_lost")
            return "next"
        start = period_start(now, campaign.cadence)
        item = _due_keyword(campaign, {"locations": dict(config.locations), "languages": dict(config.languages)}, start)
        if item is None:
            _pause(campaign, "", start + timedelta(days=CADENCE_DAYS[campaign.cadence]))
            return "next"
        if reserved_this_month(campaign, now) + cost > campaign.monthly_budget_usd:
            _pause(campaign, "budget_cap_reached", _next_month(now))
            return "next"
        data = {"engine": "google", "query": item.keyword, "location_code": item.location_code,
                "language_code": item.language_code, "device": item.device, "origin": project.canonical_origin,
                "max_cost_usd": format(cost, "f")}
        try:
            job = queue_observation(project=project, actor=actor, data=data, revision=config.revision,
                                    request_key=request_key(item.pk, start))
        except SerpCapacityError:
            return "provider_busy"
        except UsageLimitError as error:
            _pause(campaign, getattr(error, "category", "") or "usage_limit_reached", now + DEFER_AFTER_USAGE_LIMIT)
            return "next"
        except PermissionDenied:
            _disable(campaign, "actor_or_origin_lost")
            return "next"
        except ValidationError:
            _pause(campaign, "deferred", now + DEFER_AFTER_REFUSAL)
            return "next"
        job_month = job.config_snapshot["budget_month"]
        campaign.reserved_usd = (campaign.reserved_usd if campaign.budget_month == job_month else Decimal("0")) + cost
        # Served campaigns move to the back of the rotation (`next_run_at` orders due campaigns).
        campaign.budget_month, campaign.stop_reason, campaign.next_run_at = job_month, "", now
        campaign.save(update_fields=["reserved_usd", "budget_month", "stop_reason", "next_run_at"])
        return "queued"


def run_due_campaigns(*, now=None):
    """One Beat tick: queue at most one rank observation, least recently served campaign first."""
    now = now or timezone.now()
    ids = list(RankTrackingCampaign.objects.filter(enabled=True).filter(
        Q(next_run_at__isnull=True) | Q(next_run_at__lte=now)).order_by(
        F("next_run_at").asc(nulls_first=True), "pk").values_list("pk", flat=True)[:CAMPAIGNS_PER_TICK])
    for campaign_id in ids:
        outcome = _serve(campaign_id, now)
        if outcome != "next":
            return int(outcome == "queued")
    return 0
