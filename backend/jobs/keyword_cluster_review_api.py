"""CI-13 C13.2b3: project HTTP API over the checked, person-approved keyword cluster reviews
(`keyword_cluster_review.py`) and their AI draft jobs (`keyword_cluster_review_job.py`).

Any project member reads the reviews (AI-drafted name, intents and roles with the keywords the model was shown, state,
refused-part counts, whether the cluster's keywords still match) and the draft jobs; people are shown only as "you" or
"another_member". A member who may launch jobs queues a draft (D435: the draft is billed and gated); only owners and
admins approve or reject the exact shown draft, or withdraw an approved review, by its `review_sha256`. An approved
review joins `GET …/keyword-clusters/` beside the hub keyword (`keyword_cluster_review.approved_reviews`); nothing here
changes the deterministic label or leaves the platform.
"""
from collections import defaultdict
from http import HTTPStatus

from allauth.core import ratelimit
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import IntegrityError
from django.views.decorators.http import require_http_methods, require_POST

from tenancy.services import Action, require_project_action

from .findings_api import _error, _response
from .keyword_cluster_review import METHOD as REVIEW_METHOD, review_cluster
from .keyword_cluster_review_job import HANDLER, METHOD, RULES, queue_cluster_review
from .keyword_cluster_review_models import KeywordClusterReview
from .keyword_clusters import cluster_market, project_samples
from .models import JobRun
from .rank_tracking import project_origins
from .report_api import _access
from .send_to_api import _body
from .usage import UsageLimitError

LOG_LIMIT = 50
NOT_FOUND = "Keyword cluster review unavailable."
QUEUE_FIELDS = {"idempotency_key", "cluster_id", "min_shared", "language", "ai_processing_permission", "model_id",
                "account_id", "max_output_tokens", "max_cost_usd"}
CODE_MESSAGES = {
    "cluster_review_open": "This cluster already has an open review in that language; approve, reject or withdraw it "
                           "first.",
    "cluster_review_in_flight": "A review draft for this cluster and language is already running.",
}


def _allowed(project, user, action):
    try:
        require_project_action(project=project, user=user, action=action)
    except PermissionDenied:
        return False
    return True


def _who(user_id, user):
    return None if user_id is None else "you" if user_id == user.pk else "another_member"


def _write_access(request, organization_id, project_id, *, action, budget, refused):
    """Project member first (401/404), then the role (403), then the write budget (429)."""
    project, error = _access(request, organization_id, project_id)
    if error:
        return None, error
    if not _allowed(project, request.user, action):
        return None, _error(refused, HTTPStatus.FORBIDDEN)
    if not ratelimit.consume(request, action=budget, user=request.user):
        return None, _error("Too many keyword cluster review requests. Try again later.", HTTPStatus.TOO_MANY_REQUESTS)
    return project, None


def _invalid(error):
    """Kernel messages are platform-written and never echo the input; a bare code gets its sentence."""
    code = getattr(error, "code", None)
    message = CODE_MESSAGES.get(code) or (error.messages[0] if error.messages else "Invalid request.")
    return _response({"errors": [{"message": message, "code": code if code in CODE_MESSAGES else None}]},
                     HTTPStatus.CONFLICT)


def _market(sources):
    return (sources.get("location_code"), sources.get("language_code"), sources.get("device"))


def _memberships(project, rows):
    """{(market, min_shared): {cluster_id: members_sha256}} for the open rows, from one read of the stored SERPs."""
    wanted = {(_market(row.sources), row.min_shared) for row in rows
              if row.state in KeywordClusterReview.OPEN and type(row.sources) is dict}
    if not wanted:
        return {}
    _scanned, _truncated, newest, _skipped = project_samples(project, project_origins(project))
    by_market = defaultdict(list)
    for (market, _key), sample in newest.items():
        by_market[market].append(sample)
    return {(market, min_shared): {cluster["cluster_id"]: cluster["members_sha256"]
                                   for cluster in cluster_market(by_market[market], min_shared)[0]}
            if market in by_market else {} for market, min_shared in wanted}


def _review(row, *, user, memberships=None):
    sources = row.sources if type(row.sources) is dict else {}
    current = None
    if memberships is not None and row.state in KeywordClusterReview.OPEN:
        current = memberships.get((_market(sources), row.min_shared), {}).get(row.cluster_id) == row.members_sha256
    return {"id": row.pk, "cluster_id": row.cluster_id, "min_shared": row.min_shared, "language": row.language,
            "location_code": sources.get("location_code"), "language_code": sources.get("language_code"),
            "device": sources.get("device"), "hub": sources.get("hub"), "members": sources.get("members"),
            "members_total": sources.get("members_total"), "label": "ai_drafted", "state": row.state,
            "name": row.name, "intents": row.intents, "roles": row.roles, "dropped": row.dropped,
            "review_sha256": row.review_sha256, "cluster_current": current,
            "reviewed_by": _who(row.reviewed_by_id, user),
            "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
            "withdrawn_by": _who(row.withdrawn_by_id, user),
            "withdrawn_at": row.withdrawn_at.isoformat() if row.withdrawn_at else None,
            "created_at": row.created_at.isoformat()}


def _draft(job, *, user):
    """A draft job without its model, account, budget or prompt."""
    data = job.input_snapshot if type(job.input_snapshot) is dict else {}
    return {"id": job.pk, "cluster_id": data.get("cluster_id"), "min_shared": data.get("min_shared"),
            "language": data.get("language"), "status": job.status,
            "error_category": job.error_category or job.dispatch_error,
            "review_id": job.output.get("review_id") if type(job.output) is dict else None,
            "requested_by": _who(job.actor_id, user), "created_at": job.created_at.isoformat()}


@require_http_methods(["GET", "POST"])
def project_keyword_cluster_reviews(request, organization_id, project_id):
    if request.method == "GET":
        project, error = _access(request, organization_id, project_id)
        if error:
            return error
        rows = list(KeywordClusterReview.objects.filter(project=project).order_by("-pk")[:LOG_LIMIT + 1])
        jobs = list(JobRun.objects.filter(project=project, handler=HANDLER).order_by("-pk")[:LOG_LIMIT + 1])
        memberships = _memberships(project, rows[:LOG_LIMIT])
        return _response({"method": REVIEW_METHOD, "draft_method": METHOD,
                          "can_draft": _allowed(project, request.user, Action.LAUNCH_JOB),
                          "can_review": _allowed(project, request.user, Action.APPROVE), "rules": list(RULES),
                          "reviews": [_review(row, user=request.user, memberships=memberships)
                                      for row in rows[:LOG_LIMIT]],
                          "has_more": len(rows) > LOG_LIMIT,
                          "drafts": [_draft(job, user=request.user) for job in jobs[:LOG_LIMIT]],
                          "drafts_has_more": len(jobs) > LOG_LIMIT})
    project, error = _write_access(request, organization_id, project_id, action=Action.LAUNCH_JOB,
                                   budget="ai_text_request",
                                   refused="Only members who can launch jobs can draft keyword cluster names.")
    if error:
        return error
    try:
        data = _body(request, QUEUE_FIELDS)
        key = data.pop("idempotency_key")
        if type(key) is not str or not 1 <= len(key) <= 64 or "\x00" in key:  # PostgreSQL text cannot hold NUL
            raise ValidationError("A bounded idempotency key is required.")
        job = queue_cluster_review(project=project, actor=request.user, data=data, idempotency_key=key)
    except (PermissionDenied, ObjectDoesNotExist):  # the role was checked above, so this is billing loss
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except UsageLimitError as limited:
        return _response({"errors": [{"message": "AI allowance unavailable.", "code": limited.category}]},
                         HTTPStatus.TOO_MANY_REQUESTS)
    except ValidationError as invalid:  # bad input, no usable model, unknown cluster, open or running review
        return _invalid(invalid)
    except (ValueError, TypeError, KeyError, IntegrityError):
        return _invalid(ValidationError("Choose a current keyword cluster of this project, a shared-URL count from 1 "
                                        "to 10, English or Turkish, an eligible structured-output model and a bounded "
                                        "budget, and allow AI processing."))
    return _response({"draft": _draft(job, user=request.user), "rules": list(RULES)}, HTTPStatus.ACCEPTED)


@require_POST
def project_keyword_cluster_review_decision(request, organization_id, project_id, review_id):
    project, error = _write_access(request, organization_id, project_id, action=Action.APPROVE,
                                   budget="keyword_cluster_review",
                                   refused="Only organization owners and admins can review keyword cluster names.")
    if error:
        return error
    try:
        body = _body(request, {"decision", "review_sha256"})
        if type(body["decision"]) is not str:  # a list or dict would reach the kernel's `in` check
            raise ValidationError("Review the cluster name as it was shown.")
        review = review_cluster(project=project, actor=request.user, review_id=review_id,
                                decision=body["decision"], review_sha256=body["review_sha256"])
    except (PermissionDenied, ObjectDoesNotExist):  # another project's review: never which
        return _error(NOT_FOUND, HTTPStatus.NOT_FOUND)
    except ValidationError as invalid:  # stale digest, changed cluster on approve, already reviewed, bad decision
        return _invalid(invalid)
    return _response({"review": _review(review, user=request.user)})
