"""CI-15 C15.1c2: token-authenticated push of Cloudflare Logpush/Worker batches into the D122 bot-log import.

`POST /api/bot-log-ingest/push/` with `Authorization: Bearer obl1_…` (never in the path or query, which proxies log).
No session, cookie or CSRF authority is used: the bearer credential (C15.1c1) alone names the project, origin, source
and actor (its creator, whose manager role and origin verification `authenticate` re-checks on every push). The body is
the provider's NDJSON, plain or `Content-Encoding: gzip`, capped at `MAX_BYTES` compressed and decompressed.

Each batch becomes one queued `import_bot_logs` job (one usage unit, so trial/paid entitlement and the internal caps
apply through `queue_job`) against the newest inventory that is still current for the credential's origin; the window
is derived from the kept rows. A batch with no bot rows is accepted with nothing stored and no unit used. Replays of
the same body under the same credential return the existing job. Responses carry counts only, never evidence.

PENDING CONFIRMATION (Cloudflare docs unread, see TODO.md -> Live Verification): the content types Logpush sends,
gzip by default, custom header support for `Authorization`, the destination-validation request, and its retry rule.
"""
from hashlib import sha256
from http import HTTPStatus
import re
import zlib

from allauth.core import ratelimit
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST

from .bot_log_import import HANDLER, queue_bot_log_import, source_snapshot
from .bot_log_ingest import authenticate
from .bot_logs import BotLogError, MAX_BYTES
from .models import IndexationEvidenceSnapshot, JobRun, JobStatus
from .usage import UsageLimitError, require_billable_access

PATH = re.compile(r"^/api/bot-log-ingest/push/?$")
CONTENT_TYPES = frozenset({"application/x-ndjson", "application/json", "text/plain", "application/octet-stream"})
INVENTORY_CANDIDATES = 20
RATE_ACTION = "bot_log_ingest_push"


def guard_rejects(request):
    """`BotLogBodyGuard` rule for the push path: bounded, non-form body, plain or gzip, before any parsing."""
    length = request.META.get("CONTENT_LENGTH", "")
    return (request.content_type not in CONTENT_TYPES
            or request.headers.get("Content-Encoding", "") not in {"", "gzip"}
            or not re.fullmatch(r"[0-9]{1,7}", length) or not 1 <= int(length) <= MAX_BYTES)


def decompress(raw, encoding):
    if encoding == "":
        return raw
    if encoding != "gzip":
        raise BotLogError("unsupported_encoding")
    inflater = zlib.decompressobj(wbits=31)  # gzip container only
    try:
        content = inflater.decompress(raw, MAX_BYTES + 1)
    except zlib.error:
        raise BotLogError("invalid_gzip") from None
    if len(content) > MAX_BYTES or inflater.unconsumed_tail:
        raise BotLogError("invalid_upload_size")
    if not inflater.eof or inflater.unused_data or not content:
        raise BotLogError("invalid_gzip")
    return content


def queue_push(*, credential, content, report):
    """Returns (job or None, replayed). None means the batch held no bot request for the origin (nothing stored)."""
    project, actor = credential.project, credential.creator
    key = sha256(f"bot-log-push:{credential.pk}:{sha256(content).hexdigest()}".encode()).hexdigest()
    existing = JobRun.objects.filter(project=project, handler=HANDLER, idempotency_key=key).first()
    if existing is not None:
        return existing, True
    inventory_id = None
    for candidate in IndexationEvidenceSnapshot.objects.filter(project=project).order_by("-pk").values_list(
            "pk", flat=True)[:INVENTORY_CANDIDATES]:
        try:
            source_snapshot(project, actor, origin=credential.origin, inventory_id=candidate)
        except (PermissionDenied, ValidationError):
            continue
        inventory_id = candidate
        break
    if inventory_id is None:
        raise BotLogError("no_current_inventory")
    try:
        job = queue_bot_log_import(project=project, actor=actor, content=content, origin=credential.origin,
            window_start=None, window_end=None, inventory_id=inventory_id, authorize_logfile=True,
            idempotency_key=key, log_format=credential.source, report=report, ingest_credential_id=credential.pk)
    except BotLogError as error:
        if error.args == ("no_bot_requests",):
            return None, False
        raise
    return job, False


def _response(payload, status):
    response = JsonResponse(payload, status=status)
    response["Cache-Control"] = "no-store"
    response["Referrer-Policy"] = "no-referrer"
    return response


def _rejected(code, status):
    response = _response({"accepted": False, "error": code}, status)
    if status == HTTPStatus.UNAUTHORIZED:
        response["WWW-Authenticate"] = 'Bearer realm="bot-log-ingest"'
    return response


@csrf_exempt
@require_POST
def bot_log_push(request):
    if request.GET:
        return _rejected("no_query_parameters", HTTPStatus.BAD_REQUEST)
    header = request.headers.get("Authorization", "")
    try:
        # One indistinguishable denial for a missing, malformed, unknown, revoked or no-longer-authorized token.
        credential = authenticate(header[len("Bearer "):] if header.startswith("Bearer ") else None)
    except (PermissionDenied, ValidationError):
        return _rejected("credential_unavailable", HTTPStatus.UNAUTHORIZED)
    if not ratelimit.consume(request, action=RATE_ACTION, key=f"credential:{credential.pk}"):
        return _rejected("rate_limited", HTTPStatus.TOO_MANY_REQUESTS)
    try:
        require_billable_access(organization=credential.project.organization)
        length = int(request.META["CONTENT_LENGTH"])  # bounded by BotLogBodyGuard
        raw = request.read(MAX_BYTES + 1)
        if len(raw) != length:
            raise BotLogError("invalid_upload_size")
        report = {}
        job, replayed = queue_push(credential=credential, content=decompress(raw, request.headers.get(
            "Content-Encoding", "")), report=report)
    except UsageLimitError as error:
        return _rejected(error.category, HTTPStatus.TOO_MANY_REQUESTS)
    except PermissionDenied:
        return _rejected("credential_unavailable", HTTPStatus.UNAUTHORIZED)
    except BotLogError as error:
        code = error.args[0] if error.args and type(error.args[0]) is str else "invalid_batch"
        return _rejected(code if re.fullmatch(r"[a-z_]{1,40}", code) else "invalid_batch", HTTPStatus.CONFLICT)
    except (ValidationError, ValueError, TypeError, KeyError, IntegrityError):
        # Includes the same batch already staged under another credential or a manual upload.
        return _rejected("batch_not_accepted", HTTPStatus.CONFLICT)
    if job is None:
        return _response({"accepted": True, "stored": False, "reason": "no_bot_requests"}, HTTPStatus.OK)
    # A replay reports the earlier job's real state: a cancelled or failed attempt is never shown as stored.
    payload = {"accepted": True, "stored": job.status not in {JobStatus.CANCELLED, JobStatus.FAILED},
               "replayed": replayed, "status": job.status}
    if report:
        payload["adapter"] = report
    return _response(payload, HTTPStatus.OK if replayed else HTTPStatus.ACCEPTED)
