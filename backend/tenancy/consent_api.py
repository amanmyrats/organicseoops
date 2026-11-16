"""P3A-11aa public consent endpoints and the post-registration attribution hand-off."""
from http import HTTPStatus
import json

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.http import JsonResponse
from django.middleware.csrf import get_token
from django.views.decorators.http import require_GET, require_POST

from .consent import public_policy_payload, record_attribution, record_choice, withdraw


def _response(payload, status=HTTPStatus.OK):
    response = JsonResponse(payload, status=status)
    response["Cache-Control"] = "private, no-store"
    response["X-Robots-Tag"] = "noindex"
    return response


def _body(request, fields):
    if request.content_type != "application/json" or len(request.body) > 4096:
        raise ValidationError("Use a bounded JSON request.")
    try:
        value = json.loads(request.body)
    except (ValueError, UnicodeError):
        raise ValidationError("Use valid JSON.") from None
    if type(value) is not dict or set(value) != fields:
        raise ValidationError("Check request fields.")
    return value


@require_GET
def public_consent_policy(request):
    response = JsonResponse(public_policy_payload())
    response["Cache-Control"] = "public, max-age=300"
    return response


@require_GET
def public_consent_csrf(request):
    return _response({"csrfToken": get_token(request)})


@require_POST
def public_consent_choice(request):
    try:
        if not ratelimit.consume(request, action="public_consent"):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"analytics", "policy_version", "previous_key"})
        key, record = record_choice(analytics=body["analytics"], policy_version=body["policy_version"],
            previous_key=body["previous_key"])
        return _response({"key": key, "policy_version": record.policy_version, "analytics": record.analytics,
                          "marketing": False, "expires_at": record.expires_at.isoformat()}, HTTPStatus.CREATED)
    except ValidationError:
        return _response({"error": "Refresh the consent policy and choose again."}, HTTPStatus.CONFLICT)


@require_POST
def public_consent_withdraw(request):
    try:
        if not ratelimit.consume(request, action="public_consent"):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        return _response({"state": "withdrawn" if withdraw(key=_body(request, {"key"})["key"]) else "not_found"})
    except ValidationError:
        return _response({"error": "Use the consent key issued to this browser."}, HTTPStatus.BAD_REQUEST)


@require_POST
def account_attribution(request):
    if not request.user.is_authenticated or not request.user.is_active:
        return _response({"error": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    try:
        if not ratelimit.consume(request, action="account_attribution", user=request.user):
            return _response({"error": "Too many requests."}, HTTPStatus.TOO_MANY_REQUESTS)
        body = _body(request, {"key", "touch"})
        row = record_attribution(user=request.user, key=body["key"], touch=body["touch"])
        return _response({"state": "recorded", "source": row.source or None, "medium": row.medium or None,
                          "referrer_host": row.referrer_host or None}, HTTPStatus.CREATED)
    except PermissionDenied:
        return _response({"state": "not_recorded_without_current_analytics_consent"}, HTTPStatus.OK)
    except ValidationError:
        return _response({"state": "not_recorded"}, HTTPStatus.OK)
