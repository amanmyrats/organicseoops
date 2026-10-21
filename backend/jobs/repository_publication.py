"""One explicitly authorized fresh branch/draft PR; uncertain writes are never repeated."""
import base64
from hashlib import sha256
import json
import re

from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone
from django.views.decorators.debug import sensitive_variables

from integrations.repository_models import RepositoryGrant
from integrations.repository_oauth import grant_current, unseal, verify_grant_source, WRITE_PERMISSIONS
from integrations.repository_transport import github_request, RepositoryError
from tenancy.models import Organization
from tenancy.services import Action, require_project_action
from . import repository_checks as checks
from .models import JobRun, JobStatus, JobStep

OPERATION = "reviewed_python_patch_publication"
METHOD = "repository-reviewed-draft-pr-v1"
ATTEMPT = "GitHub repository write attempt"
OPERATIONS = ["tree", "commit", "branch", "draft_pr"]
FIELDS = {"analysis_job_id", "draft_id", "review_id", "source_path", "check_job_id", "write_grant_id", "write_grant_revision",
    "base_branch", "acknowledge_publish_exact_diff", "acknowledge_repository_automation"}
CONFIG_KEYS = {"publication_method", "publication_review_reference", "patch_source", "check_source", "write_permissions"}
SHA = re.compile(r"[0-9a-f]{40}\Z")
HEX = re.compile(r"[0-9a-f]{64}\Z")


def fingerprint(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def validate_input(data):
    from .repository_code import validate_path
    if (any(type(data[key]) is not int or not 0 < data[key] < 2**53 for key in
            ("analysis_job_id", "draft_id", "review_id", "check_job_id", "write_grant_id", "write_grant_revision"))
        or data["acknowledge_publish_exact_diff"] is not True or data["acknowledge_repository_automation"] is not True):
        raise ValidationError("Explicitly authorize this exact reviewed/checked diff and reviewed repository automation effects.")
    validate_path(data["source_path"])
    branch = data["base_branch"]
    if (type(branch) is not str or not 1 <= len(branch) <= 80 or ".." in branch
        or any(not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,59}", part) or part.endswith((".", ".lock")) for part in branch.split("/"))):
        raise ValidationError("Choose one bounded explicit base branch without Git reference operators.")


def configuration():
    reference = settings.REPOSITORY_PUBLICATION_REVIEW_REFERENCE
    if (not settings.REPOSITORY_PUBLICATION_ENABLED or type(reference) is not str or not re.fullmatch(r"[A-Za-z0-9._:-]{8,128}", reference)):
        raise ValidationError("Reviewed branch/PR publication is disabled until its separate acceptance is configured.")
    return {"publication_method": METHOD, "publication_review_reference": reference}


def available():
    try:
        configuration()
        return True
    except ValidationError:
        return False


def binding(project, actor, data):
    from .repository_analysis import HANDLER, source_current
    require_project_action(project=project, user=actor, action=Action.APPROVE)
    pin = checks.binding(project, actor, data)
    checked = JobRun.objects.select_related("project__organization", "actor").get(
        pk=data["check_job_id"], project=project, organization_id=project.organization_id, handler=HANDLER)
    value = checked.output.get("checks", {})
    if (checked.input_snapshot.get("operation") != checks.OPERATION or checked.status != JobStatus.SUCCEEDED
        or not source_current(checked) or checked.output.get("cleanup_confirmed") is not True
        or value.get("method") != checks.METHOD or value.get("patch_source") != pin
        or value.get("outcome") != "command_exit_zero" or value.get("exit_code") != 0
        or not SHA.fullmatch(str(checked.output.get("tree_sha")))
        or type(value.get("candidate_files")) is not list or not value["candidate_files"]
        or value["candidate_files"][0].get("name") != pin["source_path"]
        or not HEX.fullmatch(str(value["candidate_files"][0].get("sha256")))):
        raise ValidationError("Choose completed exact-diff check evidence with a zero command exit and confirmed cleanup/final source proof.")
    writer = RepositoryGrant.objects.select_related("actor", "consent", "application").get(
        pk=data["write_grant_id"], project=project, organization_id=project.organization_id)
    original = RepositoryGrant.objects.get(pk=data["grant_id"], project=project)
    if (writer.actor_id != actor.pk or writer.revision != data["write_grant_revision"] or not grant_current(writer, purpose="write")
        or (writer.repository_id, writer.repository, writer.commit_sha) != (original.repository_id, original.repository, original.commit_sha)):
        raise PermissionDenied
    return pin, {"check_job_id": checked.pk, "check_sha256": fingerprint(value), "tree_sha": checked.output["tree_sha"],
        "result_sha256": value["candidate_files"][0]["sha256"], "write_application_id": writer.application_id,
        "write_application_revision": writer.consent.app_revision}


def selection(project, actor, data):
    pin, proof = binding(project, actor, data)
    return {**configuration(), "patch_source": pin, "check_source": proof, "write_permissions": WRITE_PERMISSIONS}


def current(job):
    try:
        pin, proof = binding(job.project, job.actor, job.input_snapshot)
        return pin == job.config_snapshot["patch_source"] and proof == job.config_snapshot["check_source"]
    except (ObjectDoesNotExist, PermissionDenied, ValidationError, KeyError, ValueError, TypeError):
        return False


def require_new_publication(project, data):
    from .repository_analysis import HANDLER
    previous = JobRun.objects.filter(project=project, handler=HANDLER, input_snapshot__operation=OPERATION, steps__name=ATTEMPT)
    if (previous.filter(input_snapshot__analysis_job_id=data["analysis_job_id"], input_snapshot__draft_id=data["draft_id"]).exists()
        or previous.filter(steps__name=ATTEMPT, steps__status__in=[JobStep.Status.RUNNING, JobStep.Status.FAILED]).exists()):
        raise ValidationError("A previous repository write exists or is unconfirmed. Inspect its original outcome; do not create another branch/PR.")


def validate_write_step(step):
    value = step.output
    if (step.job.handler != "analyze_repository" or step.job.input_snapshot.get("operation") != OPERATION
        or step.name != ATTEMPT or not 60 <= step.sequence <= 63 or type(value) is not dict
        or set(value) != {"operation", "request_sha256", "receipt"} or value["operation"] != OPERATIONS[step.sequence - 60]
        or type(value["request_sha256"]) is not str or not HEX.fullmatch(value["request_sha256"])
        or value["receipt"] is not None and type(value["receipt"]) is not dict
        or step.status == JobStep.Status.SUCCEEDED and value["receipt"] is None):
        raise ValidationError("Use immutable bounded repository publication request/receipt evidence.")
    receipt = value["receipt"]
    if receipt is not None:
        fields = {"tree": {"sha"}, "commit": {"sha", "tree_sha", "parent_sha"},
            "branch": {"ref", "sha"}, "draft_pr": {"number", "url", "base_unchanged", "head_sha", "draft"}}[value["operation"]]
        if set(receipt) != fields or any(type(receipt[key]) is not str or not SHA.fullmatch(receipt[key]) for key in fields & {"sha", "tree_sha", "parent_sha", "head_sha"}):
            raise ValidationError("Use bounded exact publication receipt fields.")
        if value["operation"] == "branch" and receipt["ref"] != f"seoops/review-{step.job_id}-{step.job.config_snapshot['patch_source']['diff_sha256'][:12]}":
            raise ValidationError("The branch receipt must identify this exact publication.")
        if value["operation"] == "draft_pr" and (type(receipt["number"]) is not int or not 0 < receipt["number"] < 2**53
            or receipt["url"] != f"https://github.com/{step.job.config_snapshot['repository']}/pull/{receipt['number']}"
            or type(receipt["base_unchanged"]) is not bool or receipt["draft"] is not True):
            raise ValidationError("Use this repository's bounded draft PR receipt.")


@sensitive_variables()
def write(job, kind, path, payload, normalize):
    from .repository_analysis import _checkpoint, ATTEMPT as read_attempt, maximum_requests
    holder = []
    def before_send():
        with transaction.atomic():
            Organization.objects.select_for_update().get(pk=job.organization_id)
            current_job = JobRun.objects.select_for_update().get(pk=job.pk, project=job.project)
            _checkpoint(job.pk)
            if (current_job.steps.filter(name=ATTEMPT, output__operation=kind).exists()
                or current_job.steps.filter(name__in=[ATTEMPT, read_attempt]).count() >= maximum_requests(current_job.input_snapshot)):
                raise RepositoryError("publication_write_not_repeatable")
            holder.append(JobStep.objects.create(job=current_job, sequence=60 + OPERATIONS.index(kind), name=ATTEMPT,
                status=JobStep.Status.RUNNING, output={"operation": kind, "request_sha256": fingerprint({"path": path, "payload": payload}), "receipt": None}))
    writer = RepositoryGrant.objects.get(pk=job.input_snapshot["write_grant_id"], project=job.project)
    token = unseal(f"grant:{writer.consent_id}", writer.encrypted_tokens)["access_token"]
    try:
        result = github_request(path, token=token, checkpoint=lambda: _checkpoint(job.pk),
            before_send=before_send, write={"operation": kind, "payload": payload})
        receipt = normalize(result)
        if len(json.dumps(receipt).encode()) > 4096:
            raise RepositoryError("publication_receipt_unavailable")
        step = holder[0]
        step.output = {**step.output, "receipt": receipt}
        step.status, step.progress_percent = JobStep.Status.SUCCEEDED, 100
        step.save(update_fields=["output", "status", "progress_percent"])
        _checkpoint(job.pk)
        return receipt
    except Exception:
        if holder and holder[0].status == JobStep.Status.RUNNING:
            holder[0].status, holder[0].error_category = JobStep.Status.FAILED, "publication_write_outcome_unknown"
            holder[0].save(update_fields=["status", "error_category"])
        raise


def object_sha(value):
    if type(value) is not str or not SHA.fullmatch(value):
        raise RepositoryError("publication_receipt_unavailable")
    return value


def reference(value, expected_ref, expected_sha):
    if (value.get("ref") != "refs/heads/" + expected_ref or value.get("object", {}).get("type") != "commit"
        or value["object"].get("sha") != expected_sha):
        raise RepositoryError("publication_reference_changed")
    return {"ref": expected_ref, "sha": expected_sha}


def pull_request(value, *, repository_id, repository, branch, base, commit, original):
    number = value.get("number")
    if (type(number) is not int or not 0 < number < 2**53 or value.get("draft") is not True
        or value.get("state") != "open" or value.get("head", {}).get("ref") != branch
        or value["head"].get("sha") != commit or value["head"].get("repo", {}).get("id") != repository_id
        or value.get("base", {}).get("ref") != base or value["base"].get("repo", {}).get("id") != repository_id):
        raise RepositoryError("publication_receipt_unavailable")
    return {"number": number, "url": f"https://github.com/{repository}/pull/{number}",
        "base_unchanged": value["base"].get("sha") == original, "head_sha": commit, "draft": True}


@sensitive_variables()
def execute(job, grant):
    from .repository_analysis import _checkpoint, _request, collect_manifests
    from .repository_patches import _text, apply_diff
    request, checkpoint = _request(job.pk), lambda: _checkpoint(job.pk)
    files, root = collect_manifests(job, grant)
    pin, proof = binding(job.project, job.actor, job.input_snapshot)
    if (len(files) != 1 or files[0]["sha256"] != pin["source_sha256"] or root != proof["tree_sha"]):
        raise RepositoryError("publication_source_changed")
    draft = JobRun.objects.get(pk=pin["analysis_job_id"], project=job.project).steps.get(pk=pin["draft_id"])
    raw = base64.b64decode(files[0]["content_b64"], validate=True)
    if raw:
        _text(raw.decode("utf-8"), 65536)
    candidate = apply_diff(raw, draft.output["diff"], pin["source_path"], maximum=65536)
    if sha256(candidate).hexdigest() != proof["result_sha256"]:
        raise RepositoryError("publication_checked_candidate_changed")
    writer = RepositoryGrant.objects.get(pk=job.input_snapshot["write_grant_id"], project=job.project)
    verify_grant_source(writer, request=request, authority_checkpoint=checkpoint, purpose="write")
    token = unseal(f"grant:{writer.consent_id}", writer.encrypted_tokens)["access_token"]
    prefix, base, original = f"/repos/{grant.repository}", job.input_snapshot["base_branch"], grant.commit_sha
    branch = f"seoops/review-{job.pk}-{pin['diff_sha256'][:12]}"
    def base_current():
        reference(request(f"{prefix}/git/ref/heads/{base}", token=token, checkpoint=checkpoint), base, original)
    base_current()
    tree = write(job, "tree", prefix + "/git/trees", {"base_tree": root, "tree": [{"path": pin["source_path"],
        "mode": files[0]["mode"], "type": "blob", "content": candidate.decode("utf-8")}]}, lambda value: {"sha": object_sha(value.get("sha"))})
    message = f"OrganicSEOOps reviewed proposal {job.pk} [skip ci]"
    def commit_receipt(value):
        if value.get("tree", {}).get("sha") != tree["sha"] or value.get("message") != message or [row.get("sha") for row in value.get("parents", [])] != [original]:
            raise RepositoryError("publication_commit_changed")
        return {"sha": object_sha(value.get("sha")), "tree_sha": tree["sha"], "parent_sha": original}
    commit = write(job, "commit", prefix + "/git/commits", {"tree": tree["sha"], "parents": [original], "message": message}, commit_receipt)
    base_current()
    write(job, "branch", prefix + "/git/refs", {"ref": "refs/heads/" + branch, "sha": commit["sha"]},
        lambda value: reference(value, branch, commit["sha"]))
    reference(request(f"{prefix}/git/ref/heads/{branch}", token=token, checkpoint=checkpoint), branch, commit["sha"])
    base_current()
    normalizer = lambda value: pull_request(value, repository_id=grant.repository_id, repository=grant.repository,
        branch=branch, base=base, commit=commit["sha"], original=original)
    body = (f"Reviewed proposal {job.pk}. Source commit {original}; diff SHA256 {pin['diff_sha256']}; "
        f"candidate SHA256 {proof['result_sha256']}; original human decision {pin['review_id']}; "
        f"repository check record {proof['check_job_id']} (selected command exit zero, baseline unrun; not proof of a fix or full suite). "
        "Human review required. No merge or deployment is authorized by this proposal.")
    pr = write(job, "draft_pr", prefix + "/pulls", {"title": f"Reviewed SEO proposal {job.pk}", "head": branch,
        "base": base, "body": body, "draft": True, "maintainer_can_modify": False}, normalizer)
    if not pr["base_unchanged"]:
        raise RepositoryError("publication_base_changed_after_pr_created")
    current_pr = normalizer(request(f"{prefix}/pulls/{pr['number']}", token=token, checkpoint=checkpoint))
    if current_pr != pr:
        raise RepositoryError("publication_pr_changed")
    verify_grant_source(grant, request=request, authority_checkpoint=checkpoint)
    verify_grant_source(writer, request=request, authority_checkpoint=checkpoint, purpose="write")
    checkpoint()
    return {"method": job.method_version, "source": job.config_snapshot, "tree_sha": root, "collected_at": timezone.now().isoformat(),
        "coverage": "one_reviewed_checked_python_patch_draft_pr_not_merge_deployment_or_fix_proof", "cleanup_confirmed": True, "analysis": None,
        "publication": {"method": METHOD, "patch_source": pin, "check_source": proof, "branch": branch, "base_branch": base,
            "commit_sha": commit["sha"], "pull_request": pr, "merge": "not_authorized", "deployment": "not_authorized"}}


def projection(job, *, current_source):
    rows = list(job.steps.filter(name=ATTEMPT).order_by("sequence"))
    return {"method": METHOD, "attempted_writes": len(rows), "writes_not_replayed": True,
        "uncertain_writes": sum(row.status != JobStep.Status.SUCCEEDED for row in rows),
        "state": "complete" if job.output.get("publication") else "partial_or_unknown" if rows else "not_started",
        "receipts": [{"operation": row.output["operation"], "status": row.status,
            "receipt": row.output.get("receipt")} for row in rows] if current_source else []}
