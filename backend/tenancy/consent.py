"""P3A-11aa consent records and consented first-touch attribution; nothing is collected before an explicit choice."""
from datetime import date, timedelta
from hashlib import sha256
import re
import secrets
from urllib.parse import urlsplit

from django.conf import settings
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone

from .consent_models import (CATEGORIES, DRAFT_LABEL, AcquisitionAttribution, ConsentPolicyVersion, ConsentRecord,
                             draft_region_defaults)

DRAFT_RETENTION_DAYS = 395
UTM_KEYS = ("source", "medium", "campaign", "term", "content")
# Payment and identity hand-offs are never acquisition sources.
EXCLUDED_REFERRERS = ("paddle.com", "paddle.net", "accounts.google.com", "login.microsoftonline.com",
                      "facebook.com", "oauth.yandex.ru", "github.com")


def active_consent_policy(now=None):
    now = now or timezone.now()
    return ConsentPolicyVersion.objects.filter(state="published", effective_at__lte=now).order_by("-version").first()


def publish_consent_policy(*, policy_id, actor):
    from .models import AuditEvent, AuditEventType
    with transaction.atomic():
        policy = ConsentPolicyVersion.objects.select_for_update().get(pk=policy_id)
        if policy.state != "draft" or not policy.confirmation_reference or policy.effective_at is None:
            raise ValidationError("Publish a draft with an effective date and confirmation reference.")
        policy.state, policy.published_by, policy.published_at = "published", actor, timezone.now()
        policy.save()
        AuditEvent.objects.create(actor=actor, event_type=AuditEventType.LEGAL_POLICY_PUBLISHED,
            details={"kind": "consent_policy", "version": policy.version, "effective_at": policy.effective_at.isoformat(),
                     "confirmation_reference": policy.confirmation_reference})
        return policy


def public_policy_payload():
    policy = active_consent_policy()
    return {"state": "published" if policy else "pending_legal_confirmation", "label": None if policy else DRAFT_LABEL,
            "version": policy.version if policy else None, "categories": CATEGORIES,
            "region_defaults": policy.region_defaults if policy else draft_region_defaults(),
            "record_retention_days": policy.record_retention_days if policy else DRAFT_RETENTION_DAYS,
            "attribution_retention_days": policy.attribution_retention_days if policy else DRAFT_RETENTION_DAYS,
            "collection": "first_party_server_side_no_third_party_tags_no_fingerprinting"}


def _digest(key):
    if type(key) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        raise ValidationError("Use the consent key issued to this browser.")
    return sha256(("consent-record-v1:" + key).encode()).hexdigest()


def record_choice(*, analytics, policy_version, previous_key=None):
    """A new record per decision; the previous one (if any) is withdrawn. Returns the new browser-held key."""
    policy = active_consent_policy()
    if type(analytics) is not bool or policy_version != (policy.version if policy else None):
        raise ValidationError("Choose under the current consent policy.")
    days = policy.record_retention_days if policy else DRAFT_RETENTION_DAYS
    key = secrets.token_urlsafe(32)
    with transaction.atomic():
        if previous_key is not None:
            ConsentRecord.objects.filter(key_digest=_digest(previous_key), withdrawn_at__isnull=True).update(
                withdrawn_at=timezone.now())
        record = ConsentRecord.objects.create(key_digest=_digest(key), policy_version=policy_version, analytics=analytics,
            marketing=False, expires_at=timezone.now() + timedelta(days=days))
    return key, record


def withdraw(*, key):
    updated = ConsentRecord.objects.filter(key_digest=_digest(key), withdrawn_at__isnull=True).update(withdrawn_at=timezone.now())
    return updated == 1


def current_analytics_record(key):
    record = ConsentRecord.objects.filter(key_digest=_digest(key)).first()
    if record is None or not record.analytics or record.withdrawn_at or record.expires_at <= timezone.now():
        return None
    policy = active_consent_policy()
    return record if record.policy_version == (policy.version if policy else None) else None


def _token(value):
    if value in (None, ""):
        return ""
    value = str(value).strip().lower()[:64]
    # Drop anything that could carry personal data or credentials rather than trying to clean it.
    if (not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", value) or "@" in value
        or re.search(r"[0-9a-f]{24,}|[a-z0-9_-]{40,}", value)):
        return ""
    return value


def sanitize_touch(touch, *, own_hosts):
    if type(touch) is not dict or not set(touch) <= {*UTM_KEYS, "referrer", "landing_route_id", "first_touch_on"}:
        raise ValidationError("Use the bounded attribution fields.")
    clean = {key: _token(touch.get(key)) for key in UTM_KEYS}
    host = ""
    referrer = touch.get("referrer")
    if type(referrer) is str and referrer:
        try:
            parsed = urlsplit(referrer[:2048])
            scheme, candidate = parsed.scheme, (parsed.hostname or "").lower()
        except ValueError:
            scheme, candidate = "", ""
        if (scheme in {"http", "https"} and re.fullmatch(r"[a-z0-9.-]{1,253}", candidate)
            and candidate not in own_hosts and not any(candidate == h or candidate.endswith("." + h) for h in EXCLUDED_REFERRERS)):
            host = candidate
    route = touch.get("landing_route_id") or ""
    if type(route) is not str or not re.fullmatch(r"([A-Z][A-Z0-9_]{0,31})?", route):
        route = ""
    try:
        day = date.fromisoformat(touch.get("first_touch_on") or "")
    except (TypeError, ValueError):
        day = timezone.now().date()
    today = timezone.now().date()
    if not today - timedelta(days=90) <= day <= today:
        day = today
    return {**clean, "referrer_host": host, "landing_route_id": route, "first_touch_on": day}


def record_attribution(*, user, key, touch):
    """Once per self-registered account within a day of registration, only under a current analytics consent."""
    if getattr(user, "registration_origin", None) != user.RegistrationOrigin.SELF_SERVICE:
        raise PermissionDenied
    existing = AcquisitionAttribution.objects.filter(user=user).first()
    if existing:
        return existing  # once per account
    if user.date_joined < timezone.now() - timedelta(days=1):
        raise ValidationError("Attribution is accepted only right after registration.")
    record = current_analytics_record(key)
    if record is None:
        raise PermissionDenied
    own = {urlsplit(origin).hostname for origin in (settings.FRONTEND_ORIGIN, getattr(settings, "API_ORIGIN", "")) if origin}
    values = sanitize_touch(touch, own_hosts=own)
    policy = active_consent_policy()
    days = policy.attribution_retention_days if policy else DRAFT_RETENTION_DAYS
    try:
        return AcquisitionAttribution.objects.create(user=user, consent_record=record, policy_version=record.policy_version,
            expires_at=timezone.now() + timedelta(days=days), **values)
    except (IntegrityError, ValidationError):
        # A concurrent first touch for the same account already won; keep that one.
        existing = AcquisitionAttribution.objects.filter(user=user).first()
        if existing is None:
            raise
        return existing


def purge_expired(*, limit=500):
    now = timezone.now()
    records = list(ConsentRecord.objects.filter(expires_at__lte=now).values_list("pk", flat=True)[:limit])
    attributions = list(AcquisitionAttribution.objects.filter(expires_at__lte=now).values_list("pk", flat=True)[:limit])
    AcquisitionAttribution.objects.filter(pk__in=attributions).delete()
    ConsentRecord.objects.filter(pk__in=records).delete()
    return {"consent_records": len(records), "attributions": len(attributions)}


def attribution_breakdown(users, label):
    """Counts by consented source for a user queryset; the remainder is explicitly unknown."""
    total = users.count()
    rows = (AcquisitionAttribution.objects.filter(user__in=users, expires_at__gt=timezone.now())
            .values_list("source", "medium", "referrer_host"))
    sources = {}
    for source, medium, host in rows:
        key = source or (f"referral:{host}" if host else "direct_or_unlabeled")
        if medium and source:
            key = f"{source}/{medium}"
        sources[key] = sources.get(key, 0) + 1
    known = sum(sources.values())
    return {"milestone": label, "total": total, "by_source": dict(sorted(sources.items())),
            "unknown_or_not_consented": total - known}
