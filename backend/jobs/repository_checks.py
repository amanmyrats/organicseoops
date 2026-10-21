"""Explicit repository-owned Python checks; only a dedicated disposable sandbox executes code."""
import base64
from hashlib import sha1, sha256
import re

from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone

from integrations.repository_oauth import unseal, verify_grant_source
from integrations.repository_transport import RepositoryError
from . import repository_code as code
from tenancy.models import Organization
from .models import JobRun, JobStatus, JobStep

OPERATION = "reviewed_python_patch_checks"
METHOD = "repository-python-check-script-v1"
FIELDS = {"analysis_job_id", "draft_id", "review_id", "source_path", "check_path", "support_paths", "acknowledge_isolated_execution"}
CONFIG_KEYS = {"check_method", "check_review_reference", "patch_source"}
SCOPE = "selected_repository_python_check_script_exit_only_not_full_suite_fix_security_or_deployment_proof"
BOOT = "import runpy,sys; sys.path.insert(0, '/tmp/repository'); runpy.run_path(sys.argv[1], run_name='__main__')"


def validate_input(data):
    if (any(type(data[key]) is not int or not 0 < data[key] < 2**53 for key in ("analysis_job_id", "draft_id", "review_id"))
        or data["acknowledge_isolated_execution"] is not True
        or type(data["support_paths"]) is not list or len(data["support_paths"]) > 6):
        raise ValidationError("Select one exact reviewed draft and explicitly authorize isolated repository-code execution.")
    for path in [data["source_path"], data["check_path"], *data["support_paths"]]:
        code.validate_path(path)
    paths = selected_paths(data)
    if len(set(paths)) != len(paths):
        raise ValidationError("Select distinct source, check-entry and support paths.")
    if data["support_paths"] != sorted(data["support_paths"]):
        raise ValidationError("List support paths in sorted order.")


def selected_paths(data):
    return [data["source_path"], data["check_path"], *data["support_paths"]]


def configuration():
    reference = settings.REPOSITORY_CHECK_REVIEW_REFERENCE
    if (not settings.REPOSITORY_CHECK_ENABLED or type(reference) is not str
        or not re.fullmatch(r"[A-Za-z0-9._:-]{8,128}", reference)):
        raise ValidationError("Repository execution requires its own enabled reviewed isolation configuration.")
    return {"check_method": METHOD, "check_review_reference": reference}


def binding(project, actor, data):
    from . import repository_patches as patches
    from .repository_analysis import HANDLER
    parent = JobRun.objects.select_related("project__organization", "actor").get(
        pk=data["analysis_job_id"], project=project, organization_id=project.organization_id, handler=HANDLER)
    if (parent.input_snapshot["grant_id"] != data["grant_id"]
        or parent.input_snapshot["grant_revision"] != data["grant_revision"]):
        raise PermissionDenied
    draft = patches._draft(parent, actor, data["draft_id"])
    review = patches.latest_review(parent, draft.pk)
    if review is None or review.pk != data["review_id"]:
        raise ValidationError("Inspect the latest human decision for this exact draft.")
    decision = patches.payload(review, actor)
    if decision["decision"] != "approved_for_manual_handoff" or not decision["reviewer_current"]:
        raise PermissionDenied
    if draft.output["source_path"] != data["source_path"]:
        raise PermissionDenied
    return {**patches.source(parent, actor), "analysis_job_id": parent.pk, "draft_id": draft.pk,
        "review_id": review.pk, "diff_sha256": draft.output["diff_sha256"],
        "finding_id": draft.output["finding_id"], "finding_fingerprint": draft.output["finding_fingerprint"]}


def current(job):
    try:
        return binding(job.project, job.actor, job.input_snapshot) == job.config_snapshot["patch_source"]
    except (ObjectDoesNotExist, PermissionDenied, ValidationError, KeyError, TypeError, ValueError):
        return False


def collect_files(job, grant):
    from .repository_analysis import _checkpoint, _request, _tree_entries
    from .repository_patches import _text, apply_diff
    request, checkpoint = _request(job.pk), lambda: _checkpoint(job.pk)
    verify_grant_source(grant, request=request, authority_checkpoint=checkpoint)
    token = unseal(f"grant:{grant.consent_id}", grant.encrypted_tokens)["access_token"]
    commit = request(f"/repos/{grant.repository}/git/commits/{grant.commit_sha}", token=token, checkpoint=checkpoint)
    try:
        root = commit["tree"]["sha"]
        if commit.get("sha") != grant.commit_sha or not re.fullmatch(r"[0-9a-f]{40}", root):
            raise ValueError
        trees, files, total = {}, [], 0
        for path in selected_paths(job.input_snapshot):
            parent, parts = root, path.split("/")
            for index, segment in enumerate(parts):
                if parent not in trees:
                    trees[parent] = _tree_entries(request, grant.repository, parent, token, checkpoint)
                entry = next((row for row in trees[parent] if row["path"] == segment), None)
                if entry is None or type(entry.get("sha")) is not str or not re.fullmatch(r"[0-9a-f]{40}", entry["sha"]):
                    raise ValueError
                if index < len(parts) - 1:
                    if entry.get("type") != "tree" or entry.get("mode") != "040000":
                        raise ValueError
                    parent = entry["sha"]
                    continue
                if (entry.get("type") != "blob" or entry.get("mode") not in {"100644", "100755"}
                    or type(entry.get("size")) is not int or not 0 <= entry["size"] <= 65536):
                    raise ValueError
                blob = request(f"/repos/{grant.repository}/git/blobs/{entry['sha']}", token=token, checkpoint=checkpoint)
                if (blob.get("sha") != entry["sha"] or blob.get("size") != entry["size"] or blob.get("encoding") != "base64"
                    or type(blob.get("content")) is not str or len(blob["content"]) > 100000):
                    raise ValueError
                raw = base64.b64decode(blob["content"].replace("\n", ""), validate=True)
                if (len(raw) != entry["size"]
                    or sha1(b"blob " + str(len(raw)).encode() + b"\0" + raw, usedforsecurity=False).hexdigest() != entry["sha"]):
                    raise ValueError
                text = raw.decode("utf-8", errors="strict")
                if text:
                    _text(text, 65536)
                total += len(raw)
                if total > 262144:
                    raise ValueError
                files.append({"name": path, "content_b64": base64.b64encode(raw).decode(), "sha256": sha256(raw).hexdigest()})
        pin = binding(job.project, job.actor, job.input_snapshot)
        if pin != job.config_snapshot["patch_source"] or files[0]["sha256"] != pin["source_sha256"]:
            raise PermissionDenied
        draft = JobRun.objects.get(pk=pin["analysis_job_id"], project=job.project).steps.get(pk=pin["draft_id"])
        candidate = apply_diff(base64.b64decode(files[0]["content_b64"], validate=True), draft.output["diff"], pin["source_path"], maximum=65536)
        if total - len(base64.b64decode(files[0]["content_b64"], validate=True)) + len(candidate) > 262144:
            raise ValueError
        original = [{"name": row["name"], "sha256": row["sha256"]} for row in files]
        files[0] = {"name": pin["source_path"], "content_b64": base64.b64encode(candidate).decode(), "sha256": sha256(candidate).hexdigest()}
        checkpoint()
        return files, root, original
    except (KeyError, TypeError, ValueError, AttributeError, UnicodeError):
        raise RepositoryError("bounded_repository_check_source_unavailable") from None


def evidence(job, result, files, original):
    if (type(result) is not dict or set(result) != {"outcome", "exit_code", "output_state", "output_sha256", "output_bytes"}
        or result["outcome"] not in {"command_exit_zero", "command_exit_nonzero", "memory_limit", "deadline"}
        or (result["exit_code"] is not None and (type(result["exit_code"]) is not int or not 0 <= result["exit_code"] <= 255))
        or result["outcome"] == "command_exit_zero" and result["exit_code"] != 0
        or result["outcome"] == "command_exit_nonzero" and result["exit_code"] in {None, 0}
        or result["output_state"] not in {"bounded_snapshot", "unavailable_or_limit"}
        or type(result["output_bytes"]) is not int or not 0 <= result["output_bytes"] <= 65536
        or result["output_state"] == "bounded_snapshot" and (type(result["output_sha256"]) is not str or not re.fullmatch(r"[0-9a-f]{64}", result["output_sha256"]))
        or result["output_state"] == "unavailable_or_limit" and (result["output_sha256"] is not None or result["output_bytes"] != 0)):
        raise RepositoryError("repository_check_evidence_unavailable")
    return {"method": METHOD, "scope": SCOPE, "patch_source": job.config_snapshot["patch_source"],
        "entry_path": job.input_snapshot["check_path"], "command": ["python", "-I", "-B", "-c", BOOT, "/tmp/repository/" + job.input_snapshot["check_path"]],
        "original_files": original, "candidate_files": [{"name": row["name"], "sha256": row["sha256"]} for row in files],
        "baseline": "unrun", "raw_output": "not_retained", "interpretation": "untrusted_repository_command_exit_not_fix_or_full_suite_proof", **result}


def record_observation(job, step, result, files, original, tree_sha):
    """Retain the observed outcome before cleanup; this is not final delivery authority."""
    value = {"checks": evidence(job, result, files, original), "tree_sha": tree_sha, "observed_at": timezone.now().isoformat()}
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=job.organization_id)
        current = JobRun.objects.select_for_update().get(pk=job.pk, project_id=job.project_id, status=JobStatus.RUNNING)
        saved = JobStep.objects.select_for_update().get(pk=step.pk, job=current)
        if "check_observation" in saved.output:
            raise RepositoryError("repository_check_observation_already_recorded")
        saved.output = {**saved.output, "check_observation": value}
        saved.save(update_fields=["output"])
        step.output = saved.output


def observation_summary(job, step):
    if step is None or step.output.get("cleanup_confirmed") is not True or not current(job):
        return None
    value = step.output.get("check_observation")
    if type(value) is not dict:
        return None
    return {"outcome": value["checks"]["outcome"], "exit_code": value["checks"]["exit_code"],
        "observed_at": value["observed_at"], "final_source_proof": bool(job.output.get("checks"))}
