"""Optional index provenance for independently supplied human reports; no collection."""
from datetime import datetime
from hashlib import sha256
import json
import re
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.utils import timezone

from tenancy.services import Action, require_project_action
from tenancy.models import normalize_origin
from .backlink_index import HANDLER, LIMIT, METHOD as INDEX_METHOD, source_current
from .local_feedback import validate_owned_website_url
from .models import JobCancellation, JobRun, JobStatus

METHOD = "authority-backlink-reference-v1"
FIELDS = {"method", "job_id", "row_index", "snapshot_sha256", "row_sha256", "collected_at"}


def validate_reference(value):
    if (type(value) is not dict or set(value) != FIELDS or value["method"] != METHOD
        or type(value["job_id"]) is not int or not 1 <= value["job_id"] < 2**53
        or type(value["row_index"]) is not int or not 0 <= value["row_index"] < LIMIT
        or any(type(value[key]) is not str or not re.fullmatch(r"[a-f0-9]{64}", value[key])
            for key in ("snapshot_sha256", "row_sha256"))):
        raise ValidationError("Choose one exact stored backlink row reference.")
    try:
        observed = datetime.fromisoformat(value["collected_at"])
        if timezone.is_naive(observed) or observed > timezone.now():
            raise ValueError
    except (ValueError, TypeError):
        raise ValidationError("Keep the original aware backlink collection date.") from None
    return value


def _digest(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def _snapshot(job):
    output = job.output
    if (job.status != JobStatus.SUCCEEDED or job.method_version != INDEX_METHOD or not source_current(job)
        or JobCancellation.objects.filter(job=job).exists()
        or job.input_snapshot.get("scope") != "project" or type(output) is not dict
        or output.get("method") != INDEX_METHOD or output.get("provider") != "dataforseo"
        or output.get("target_source") != job.config_snapshot["target_source"]
        or type(output.get("rows")) is not list or len(output["rows"]) > LIMIT):
        raise ValidationError("Choose a completed current own-project backlink snapshot.")
    try:
        collected = datetime.fromisoformat(output["collected_at"])
        if timezone.is_naive(collected) or not job.created_at <= collected <= job.updated_at <= timezone.now():
            raise ValueError
        digest = _digest(output)
    except (KeyError, TypeError, ValueError, UnicodeError):
        raise ValidationError("Stored backlink provenance is unavailable.") from None
    return output, digest


def _reference(job, output, digest, index):
    return {"method": METHOD, "job_id": job.pk, "row_index": index, "snapshot_sha256": digest,
        "row_sha256": _digest(output["rows"][index]), "collected_at": output["collected_at"]}


def require_index_reference(*, project, actor, intake):
    """A reference associates URLs, never attests to the independent human observation."""
    reference = validate_reference(intake["index_source"])
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    job = JobRun.objects.select_related("project__organization", "actor").filter(
        pk=reference["job_id"], project=project, organization_id=project.organization_id, handler=HANDLER).first()
    if job is None:
        raise PermissionDenied
    output, digest = _snapshot(job)
    index = reference["row_index"]
    if index >= len(output["rows"]):
        raise ValidationError("Selected backlink row is unavailable.")
    row = output["rows"][index]
    if (type(row) is not dict or reference != _reference(job, output, digest, index)
        or job.input_snapshot["origin"] != intake["origin"]
        or row.get("url_from") != intake["source_url"] or row.get("url_to") != intake["target_url"]):
        raise ValidationError("Keep the exact index row, original collection date and matching human source/target URLs.")


def index_candidates(*, project, targets):
    """At most five recent own-project snapshots, twenty rows each; read-only partial list."""
    urls = {(target["origin"], target["requested_url"]) for target in targets}
    if not urls:
        return []
    jobs = JobRun.objects.select_related("project__organization", "actor").filter(
        project=project, organization_id=project.organization_id, handler=HANDLER,
        status=JobStatus.SUCCEEDED, input_snapshot__scope="project").order_by("-pk")[:5]
    candidates = []
    for job in jobs:
        try:
            output, digest = _snapshot(job)
            for index, row in enumerate(output["rows"]):
                if type(row) is not dict or (job.input_snapshot["origin"], row.get("url_to")) not in urls:
                    continue
                # Keep this consumer's existing independent HTTPS report limits.
                source = row.get("url_from")
                if type(source) is not str or len(source) > 1024 or len(row["url_to"]) > 1024:
                    continue
                parts = urlsplit(source)
                if parts.scheme != "https" or parts.port not in {None, 443}:
                    continue
                origin = normalize_origin(parts.scheme + "://" + parts.netloc)
                validate_owned_website_url(source, approved_origin=origin)
                candidates.append({"reference": _reference(job, output, digest, index),
                    "source_url": source, "target_url": row["url_to"], "origin": job.input_snapshot["origin"]})
        except (PermissionDenied, ValidationError, ValueError, TypeError, KeyError):
            continue
    return candidates
