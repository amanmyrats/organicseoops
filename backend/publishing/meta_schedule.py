"""P14-02 approval-bound native Facebook Page schedules and first-party insight snapshots.

A schedule sends the exact latest approved ``social`` revision once, as an unpublished Page post with Meta's own
``scheduled_publish_time``. It commits ``sending`` before the request leaves; an unanswered request becomes
``outcome_unknown`` and is settled only by matching the exact text and time among the Page's posts.
"""
from datetime import date, datetime, time as dt_time, timedelta, timezone as dt_timezone
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action
from .meta import app_secret, require_enabled, unseal
from .meta_models import MetaConnection, SocialInsightSnapshot, SocialSchedule
from .meta_transport import MetaError, graph_request
from .wordpress import approved_revision, content_digest

# Meta accepts Page schedules between 10 minutes and 75 days ahead; the local window is narrower (draft, pending confirmation).
EARLIEST = timedelta(minutes=15)
LATEST = timedelta(days=30)
SEND_MARGIN = timedelta(minutes=11)
RECONCILE_AFTER = timedelta(minutes=2)
STALE_SENDING = timedelta(minutes=3)
STALE_QUEUED = timedelta(minutes=5)
NOT_CREATED = frozenset({"authorization_unavailable", "permission_unavailable", "request_rejected", "quota_limited",
                         "egress_denied", "invalid_request", "request_limit"})
# Draft metric names pending live confirmation; Meta renames insight metrics between Graph versions.
PAGE_METRICS = ("page_impressions_unique", "page_post_engagements", "page_follows")
POST_METRICS = ("post_impressions_unique", "post_clicks")
INSTAGRAM_METRICS = ("reach", "follower_count")
MAX_INSIGHT_DAYS = 30


class Superseded(Exception):
    """Another worker or decision already moved this schedule."""


def social_revision(project, revision_id):
    revision = approved_revision(project, revision_id)
    if revision.kind != "social" or len(revision.body.strip()) > 5000:
        raise ValidationError("Only an approved single social post of at most 5,000 characters can be scheduled.")
    return revision


def message(revision):
    return revision.body.strip()


def _parse_time(value, timezone_name):
    try:
        ZoneInfo(timezone_name)
        moment = datetime.fromisoformat(value)
    except (TypeError, ValueError, ZoneInfoNotFoundError):
        raise ValidationError("Choose a valid time and IANA timezone.") from None
    if type(timezone_name) is not str or len(timezone_name) > 64 or timezone.is_naive(moment):
        raise ValidationError("Choose a valid time and IANA timezone.")
    return moment.astimezone(dt_timezone.utc).replace(second=0, microsecond=0)


def queue_schedule(*, project, actor, connection_id, connection_revision, revision_id, scheduled_for, timezone_name, request_key):
    require_enabled()
    if (type(connection_id) is not int or type(connection_revision) is not int or type(revision_id) is not int
        or type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}", request_key)):
        raise ValidationError("Choose a connection, an approved social post and a time.")
    moment = _parse_time(scheduled_for, timezone_name)
    now = timezone.now()
    if not now + EARLIEST <= moment <= now + LATEST:
        raise ValidationError("Choose a time between 15 minutes and 30 days from now.")
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        existing = SocialSchedule.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.actor_id != actor.pk or existing.connection_id != connection_id
                or existing.content_revision_id != revision_id or existing.scheduled_for != moment):
                raise ValidationError("Request key belongs to another schedule.")
            return existing
        connection = MetaConnection.objects.select_for_update().filter(pk=connection_id, project=project).first()
        if connection is None:
            raise PermissionDenied
        if connection.state != "active" or connection.revision != connection_revision or "CREATE_CONTENT" not in connection.page_tasks:
            raise ValidationError("Meta connection changed or cannot create Page content.")
        revision = social_revision(project, revision_id)
        if SocialSchedule.objects.filter(project=project, content_revision__item_id=revision.item_id,
                state__in=[*SocialSchedule.UNRESOLVED, "scheduled"]).exists():
            raise ValidationError("Cancel or reconcile the existing schedule for this post first.")
        schedule = SocialSchedule.objects.create(organization_id=project.organization_id, project=project, connection=connection,
            connection_revision=connection.revision, content_revision=revision, content_sha256=content_digest(revision),
            actor=actor, request_key=request_key, scheduled_for=moment, timezone_name=timezone_name)
        transaction.on_commit(lambda: dispatch(schedule.pk))
        return schedule


def dispatch(schedule_id):
    from .tasks import schedule_meta_task
    try:
        schedule_meta_task.apply_async(args=[schedule_id], queue="default")
    except Exception:  # Broker unavailable: still queued, nothing sent; recovery re-dispatches.
        pass


def _recheck(schedule_id, *, expected_state):
    schedule = SocialSchedule.objects.get(pk=schedule_id)
    Organization.objects.select_for_update().get(pk=schedule.organization_id)
    current = SocialSchedule.objects.select_for_update().select_related("project").get(pk=schedule_id)
    if current.state != expected_state:
        raise Superseded
    require_enabled()
    require_project_action(project=current.project, user=current.actor, action=Action.APPROVE)
    connection = MetaConnection.objects.select_for_update().select_related("application").get(pk=current.connection_id)
    if connection.state != "active" or connection.revision != current.connection_revision or "CREATE_CONTENT" not in connection.page_tasks:
        raise PermissionDenied
    revision = social_revision(current.project, current.content_revision_id)
    if content_digest(revision) != current.content_sha256:
        raise ValidationError("Approved text changed.")
    if current.scheduled_for < timezone.now() + SEND_MARGIN:
        raise ValidationError("Scheduled time is too close.")
    return current, connection, revision


def _finish(schedule_id, *, state, error="", post_id="", permalink=""):
    with transaction.atomic():
        current = SocialSchedule.objects.select_for_update().get(pk=schedule_id)
        if state not in SocialSchedule.TRANSITIONS[current.state]:
            return current
        current.state, current.error_category, current.completed_at = state, error[:48], timezone.now()
        if post_id:
            current.provider_post_id = post_id
        if permalink:
            current.provider_permalink = permalink
        current.save()
        return current


def _credentials(connection):
    tokens = unseal("tokens", connection.encrypted_credentials)
    return connection.application.graph_version, tokens["page_token"], app_secret(connection.application)


def _post_id(value):
    if type(value) is not str or not re.fullmatch(r"([0-9]{1,32}_)?[0-9]{1,32}", value):
        raise MetaError("malformed_response")
    return value


def _permalink(value):
    return value if type(value) is str and len(value) <= 1024 and re.match(r"https://(www\.)?facebook\.com/", value) else ""


@sensitive_variables("page_token", "secret")
def execute_schedule(schedule_id):
    try:
        with transaction.atomic():
            schedule, connection, revision = _recheck(schedule_id, expected_state="queued")
            version, page_token, secret = _credentials(connection)
    except (Superseded, ObjectDoesNotExist):
        return False
    except (ValidationError, PermissionDenied, MetaError, KeyError, TypeError):
        _finish(schedule_id, state="failed", error="authority_or_approval_changed")
        return False
    sent = {"value": False}

    def checkpoint():
        with transaction.atomic():
            _recheck(schedule_id, expected_state="queued")

    def before_send():
        with transaction.atomic():
            current, _connection, _revision = _recheck(schedule_id, expected_state="queued")
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])
        sent["value"] = True

    try:
        value = graph_request(version, "schedule", f"/{connection.page_id}/feed", params={"message": message(revision),
            "published": "false", "scheduled_publish_time": str(int(schedule.scheduled_for.timestamp()))},
            token=page_token, app_secret=secret, checkpoint=checkpoint, before_send=before_send)
        post_id = _post_id(value.get("id"))
    except Superseded:
        if sent["value"]:
            _finish(schedule_id, state="outcome_unknown", error="request_outcome_unknown")
        return False
    except (MetaError, PermissionDenied, ValidationError, ObjectDoesNotExist) as error:
        category = getattr(error, "category", "authority_or_approval_changed")
        _finish(schedule_id, state="failed" if not sent["value"] or category in NOT_CREATED else "outcome_unknown", error=category)
        return False
    _finish(schedule_id, state="scheduled", post_id=post_id)
    return True


def _owned(schedule_id, actor):
    schedule = SocialSchedule.objects.select_related("project", "connection", "content_revision").get(pk=schedule_id)
    require_project_action(project=schedule.project, user=actor, action=Action.APPROVE)
    # The original connection or a later reconnection to the same Page may act on this schedule.
    connection = MetaConnection.objects.select_related("application").filter(project=schedule.project, state="active",
        page_id=schedule.connection.page_id).first()
    if connection is None:
        raise ValidationError("Reconnect the same Facebook Page first.")
    return schedule, connection


@sensitive_variables("page_token", "secret")
def cancel_schedule(*, schedule_id, actor):
    """Queued schedules cancel locally; Meta-scheduled posts are deleted at Meta before their time."""
    with transaction.atomic():
        current = SocialSchedule.objects.select_for_update().select_related("project").get(pk=schedule_id)
        require_project_action(project=current.project, user=actor, action=Action.APPROVE)
        if current.state == "queued":
            current.state, current.cancelled_by, current.completed_at = "cancelled", actor, timezone.now()
            current.save()
            return current
    schedule, connection = _owned(schedule_id, actor)
    if schedule.state != "scheduled" or schedule.scheduled_for <= timezone.now() + timedelta(minutes=2):
        raise ValidationError("Only a scheduled post more than two minutes away can be cancelled here.")
    version, page_token, secret = _credentials(connection)

    def checkpoint():
        if not SocialSchedule.objects.filter(pk=schedule_id, state="scheduled").exists():
            raise ValidationError("Schedule changed.")
        require_project_action(project=schedule.project, user=actor, action=Action.APPROVE)

    result = graph_request(version, "delete_post", f"/{schedule.provider_post_id}", token=page_token, app_secret=secret,
        checkpoint=checkpoint, before_send=lambda: None)
    if result.get("success") is not True:
        raise MetaError("malformed_response")
    with transaction.atomic():
        current = SocialSchedule.objects.select_for_update().get(pk=schedule_id)
        if current.state == "scheduled":
            current.state, current.cancelled_by, current.completed_at = "cancelled", actor, timezone.now()
            current.save()
        return current


@sensitive_variables("page_token", "secret")
def refresh_status(*, schedule_id, actor):
    schedule, connection = _owned(schedule_id, actor)
    if schedule.state != "scheduled":
        raise ValidationError("Only scheduled posts have a pending Meta status.")
    version, page_token, secret = _credentials(connection)
    value = graph_request(version, "post", f"/{schedule.provider_post_id}", params={"fields": "id,is_published,permalink_url"},
        token=page_token, app_secret=secret, checkpoint=lambda: require_project_action(
            project=schedule.project, user=actor, action=Action.APPROVE))
    if value.get("is_published") is True:
        return _finish(schedule_id, state="published", permalink=_permalink(value.get("permalink_url")))
    return SocialSchedule.objects.get(pk=schedule_id)


@sensitive_variables("page_token", "secret")
def reconcile(*, schedule_id, actor):
    """Match the exact approved text (and time for scheduled posts): one match settles it, none is absent."""
    schedule, connection = _owned(schedule_id, actor)
    if schedule.state != "outcome_unknown" or schedule.sent_at > timezone.now() - RECONCILE_AFTER:
        raise ValidationError("Wait for the attempt to settle before reconciling.")
    version, page_token, secret = _credentials(connection)
    text, when = message(schedule.content_revision), int(schedule.scheduled_for.timestamp())

    def checkpoint():
        require_project_action(project=schedule.project, user=actor, action=Action.APPROVE)
        if not SocialSchedule.objects.filter(pk=schedule_id, state="outcome_unknown").exists():
            raise ValidationError("Schedule changed.")

    pending = graph_request(version, "scheduled_posts", f"/{connection.page_id}/scheduled_posts",
        params={"fields": "id,message,scheduled_publish_time", "limit": "100"}, token=page_token, app_secret=secret, checkpoint=checkpoint)
    published = graph_request(version, "published_posts", f"/{connection.page_id}/published_posts",
        params={"fields": "id,message,created_time,permalink_url", "limit": "25"}, token=page_token, app_secret=secret, checkpoint=checkpoint)
    rows = [("scheduled", row) for row in pending.get("data", []) if type(row) is dict and row.get("message") == text
            and row.get("scheduled_publish_time") in {when, str(when)}]
    rows += [("published", row) for row in published.get("data", []) if type(row) is dict and row.get("message") == text]
    if len(rows) > 1:
        raise MetaError("duplicate_posts_found")
    with transaction.atomic():
        current = SocialSchedule.objects.select_for_update().get(pk=schedule_id)
        if current.state != "outcome_unknown":
            return current
        if rows:
            state, row = rows[0]
            current.state, current.provider_post_id = state, _post_id(row.get("id"))
            current.provider_permalink = _permalink(row.get("permalink_url"))
        else:
            current.state = "reconciled_absent"
        current.reconciled_by, current.completed_at = actor, timezone.now()
        current.save()
        return current


def _series(payload):
    rows = payload.get("data")
    if type(rows) is not list or not rows or type(rows[0]) is not dict or type(rows[0].get("values")) is not list:
        raise MetaError("malformed_response")
    values = []
    for row in rows[0]["values"][:93]:
        value = row.get("value") if type(row) is dict else None
        if type(value) is not int or value < 0:
            raise MetaError("malformed_response")
        values.append({"end_time": str(row.get("end_time", ""))[:32] or None, "value": value})
    return values


@sensitive_variables("page_token", "secret")
def collect_insights(*, project, actor, connection_id, source, date_start=None, date_end=None, schedule_id=None):
    """One bounded read per metric; a rejected metric is recorded unavailable, never zero."""
    require_enabled()
    require_project_action(project=project, user=actor, action=Action.LAUNCH_JOB)
    connection = MetaConnection.objects.select_related("application").filter(pk=connection_id, project=project, state="active").first()
    if connection is None or "ANALYZE" not in connection.page_tasks:
        raise PermissionDenied
    schedule = None
    if source == "facebook_post":
        schedule = SocialSchedule.objects.filter(pk=schedule_id, project=project, connection__page_id=connection.page_id,
            state="published").first()
        if schedule is None:
            raise ValidationError("Choose a post Meta has published.")
        object_id, metrics, params = schedule.provider_post_id, POST_METRICS, {}
    elif source in {"facebook_page", "instagram_account"}:
        try:
            start, end = date.fromisoformat(date_start), date.fromisoformat(date_end)
        except (TypeError, ValueError):
            raise ValidationError("Choose an inclusive date range.") from None
        if not 0 <= (end - start).days < MAX_INSIGHT_DAYS or end >= timezone.now().date():
            raise ValidationError("Choose at most 30 completed days.")
        if source == "instagram_account" and not connection.instagram_user_id:
            raise ValidationError("No Instagram professional account is linked to this Page.")
        object_id = connection.page_id if source == "facebook_page" else connection.instagram_user_id
        metrics = PAGE_METRICS if source == "facebook_page" else INSTAGRAM_METRICS
        since = int(datetime.combine(start, dt_time.min, tzinfo=dt_timezone.utc).timestamp())
        until = int(datetime.combine(end + timedelta(days=1), dt_time.min, tzinfo=dt_timezone.utc).timestamp())
        params = {"period": "day", "since": str(since), "until": str(until)}
    else:
        raise ValidationError("Choose a supported insight source.")
    version, page_token, secret = _credentials(connection)
    checkpoint = lambda: require_project_action(project=project, user=actor, action=Action.LAUNCH_JOB)
    collected, unavailable = {}, []
    for metric in metrics:
        try:
            collected[metric] = _series(graph_request(version, "insights", f"/{object_id}/insights",
                params={"metric": metric, **params}, token=page_token, app_secret=secret, checkpoint=checkpoint))
        except MetaError as error:
            if error.category in {"authorization_unavailable", "egress_denied", "quota_limited"}:
                raise
            unavailable.append({"metric": metric, "category": error.category})
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.LAUNCH_JOB)
        if not MetaConnection.objects.filter(pk=connection.pk, state="active", revision=connection.revision).exists():
            raise PermissionDenied
        return SocialInsightSnapshot.objects.create(organization_id=project.organization_id, project=project, connection=connection,
            schedule=schedule, actor=actor, source=source, object_id=object_id,
            date_start=None if schedule else start, date_end=None if schedule else end, metrics=collected, unavailable=unavailable)


def recover_schedules(*, limit=20):
    """Stale queued schedules (nothing sent) are re-dispatched; stale sending ones become unknown, never resent."""
    now = timezone.now()
    stale = list(SocialSchedule.objects.filter(state="sending", sent_at__lt=now - STALE_SENDING)
        .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in stale:
        _finish(pk, state="outcome_unknown", error="request_outcome_unknown")
    queued = list(SocialSchedule.objects.filter(state="queued", created_at__lt=now - STALE_QUEUED)
        .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in queued:
        dispatch(pk)
    return {"unknown": len(stale), "redispatched": len(queued)}


def schedule_payload(row):
    return {"id": row.pk, "connection_id": row.connection_id, "page_name": row.connection.page_name or None,
        "content_revision_id": row.content_revision_id, "item_id": row.content_revision.item_id,
        "excerpt": message(row.content_revision)[:280], "platform": row.platform, "state": row.state,
        "scheduled_for": row.scheduled_for.isoformat(), "timezone_name": row.timezone_name,
        "error_category": row.error_category, "provider_post_id": row.provider_post_id or None,
        "provider_permalink": row.provider_permalink or None, "created_at": row.created_at.isoformat(),
        "sent_at": row.sent_at.isoformat() if row.sent_at else None,
        "completed_at": row.completed_at.isoformat() if row.completed_at else None,
        "can_cancel": row.state == "queued" or row.state == "scheduled" and row.scheduled_for > timezone.now() + timedelta(minutes=2),
        "can_reconcile": row.state == "outcome_unknown" and row.sent_at is not None and row.sent_at <= timezone.now() - RECONCILE_AFTER}


def insight_payload(row):
    return {"id": row.pk, "source": row.source, "object_id": row.object_id, "schedule_id": row.schedule_id,
        "date_start": row.date_start.isoformat() if row.date_start else None,
        "date_end": row.date_end.isoformat() if row.date_end else None, "metrics": row.metrics,
        "unavailable": row.unavailable, "collected_at": row.collected_at.isoformat(),
        "scope": "first_party_meta_reported_values_not_attribution_or_search_outcomes"}
