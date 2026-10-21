"""Source-bound manual/isolated-agent drafts and immutable review, never repository execution."""
from hashlib import sha256
import re

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from config.observability import redact
from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action
from . import repository_code as code
from .findings import indexation_finding_current, performance_finding_current, technical_finding_current
from .models import Finding, JobRun, JobStatus, JobStep
from .repository_analysis import HANDLER, source_current

METHOD = "repository-human-patch-review-v1"
DRAFT = "Human repository patch draft"
REVIEW = "Human repository patch review"
STAGES = {DRAFT, REVIEW}
DECISIONS = {"approved_for_manual_handoff", "rejected"}
MAX_EVENTS = 50
KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}\Z")
HEX = re.compile(r"[0-9a-f]{64}\Z")
HUNK = re.compile(r"@@ -(\d{1,6})(?:,(\d{1,6}))? \+(\d{1,6})(?:,(\d{1,6}))? @@(?: [^\n]{0,120})?\n\Z")
SECRET = re.compile(r"(?i)(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk[-_][A-Za-z0-9_-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|://[^\s/@]+:[^\s/@]+@)")


def _text(value, maximum):
    if (type(value) is not str or not value.strip() or len(value.encode()) > maximum
        or any(ord(char) < 32 and char not in "\n\t" or ord(char) == 127 for char in value)
        or redact(value) != value or SECRET.search(value)):
        raise ValidationError("Use bounded text without credentials or secret-like content.")


def validate_diff(value, path, source_lines):
    """Validate a single-file unified diff; original bytes/applicability remain unverified."""
    _text(value, 32768)
    code.validate_path(path)
    lines = value.splitlines(keepends=True)
    if (not value.endswith("\n") or len(lines) > 1000
        or lines[:2] != [f"--- a/{path}\n", f"+++ b/{path}\n"]):
        raise ValidationError("Use one plain unified diff with exact a/ and b/ selected-file headers.")
    position, old_end, new_end, delta, changed, hunks = 2, 0, 0, 0, 0, 0
    while position < len(lines):
        match = HUNK.fullmatch(lines[position])
        if match is None:
            raise ValidationError("Use bounded unified-diff hunks, without additional files or commands.")
        start, count, target, target_count = [int(value) if value is not None else 1 for value in match.groups()]
        old_index, new_index = start - int(count > 0), target - int(target_count > 0)
        if (min(old_index, new_index) < 0 or old_index < old_end or new_index < new_end
            or old_index + count > source_lines or new_index != old_index + delta
            or count == target_count == 0):
            raise ValidationError("Hunk ranges must be ordered and consistent with the selected source extent.")
        position += 1
        removed = added = 0
        previous_marker = False
        while position < len(lines) and not lines[position].startswith("@@ "):
            line = lines[position]
            if line == "\\ No newline at end of file\n":
                if position == 0 or previous_marker or lines[position - 1][:1] not in {" ", "+", "-"}:
                    raise ValidationError("Invalid end-of-file marker.")
                previous_marker = True
            elif line[:1] in {" ", "+", "-"} and line.endswith("\n"):
                removed += int(line[0] in " -")
                added += int(line[0] in " +")
                changed += int(line[0] in "+-")
                previous_marker = False
            else:
                raise ValidationError("Every hunk line needs a valid context/addition/removal prefix.")
            position += 1
        if (removed, added) != (count, target_count):
            raise ValidationError("Hunk counts must match the actual diff lines.")
        old_end, new_end = old_index + count, new_index + target_count
        delta += target_count - count
        hunks += 1
    if not hunks or not changed:
        raise ValidationError("Propose an actual bounded file change.")


def _finding(project, actor, finding_id):
    finding = Finding.objects.filter(pk=finding_id, project=project).first()
    if finding is None:
        raise PermissionDenied
    current = (technical_finding_current(project=project, finding=finding) if finding.source_diagnostics_id else
        performance_finding_current(project=project, finding=finding) if finding.source_performance_id else
        indexation_finding_current(project=project, user=actor, finding=finding) if finding.source_indexation_id else False)
    if not current:
        raise ValidationError("Choose current project technical, performance or indexation finding evidence.")
    return finding


def apply_diff(raw, diff, path, *, maximum=163840):
    """Match original bytes before constructing a single-file candidate in memory."""
    text = raw.decode("utf-8", errors="strict")
    if "\r" in text or text.startswith("\ufeff") or text and not text.endswith("\n"):
        raise ValidationError("Source matching requires UTF8/LF with a final newline or an empty file.")
    original = text.splitlines(keepends=True)
    validate_diff(diff, path, len(original))
    lines, position, cursor, changed = diff.splitlines(keepends=True), 2, 0, []
    while position < len(lines):
        match = HUNK.fullmatch(lines[position])
        start = int(match[1]) - int(match[2] is None or int(match[2]) > 0)
        changed.extend(original[cursor:start])
        cursor, position = start, position + 1
        while position < len(lines) and not lines[position].startswith("@@ "):
            line = lines[position]
            if line[:1] not in {" ", "+", "-"}:
                raise ValidationError("Source matching requires explicit LF hunk lines.")
            if line[0] in " -":
                if cursor >= len(original) or original[cursor] != line[1:]:
                    raise ValidationError("The diff context does not match the original source bytes.")
                cursor += 1
            if line[0] in " +":
                changed.append(line[1:])
            position += 1
    changed.extend(original[cursor:])
    candidate = "".join(changed).encode()
    if len(candidate) > maximum or candidate == raw:
        raise ValidationError("The source-matched result must be bounded and changed.")
    return candidate


def source(job, actor):
    require_project_action(project=job.project, user=actor, action=Action.VIEW_PROJECT)
    if (job.handler != HANDLER or job.status != JobStatus.SUCCEEDED
        or job.input_snapshot.get("operation") not in code.SOURCE_OPERATIONS or not source_current(job)
        or job.output.get("cleanup_confirmed") is not True):
        raise PermissionDenied
    analysis = job.output.get("analysis", {})
    path = job.input_snapshot["source_path"]
    if (analysis.get("method") != code.METHOD or analysis.get("coverage", {}).get("parse_state") != "parsed"
        or len(analysis.get("manifests", [])) != 1 or analysis["manifests"][0].get("name") != path):
        raise ValidationError("Inspect one completed, parsed exact-source Python analysis first.")
    return {"commit_sha": job.config_snapshot["commit_sha"], "source_path": path,
        "source_sha256": analysis["manifests"][0]["sha256"], "source_lines": analysis["coverage"]["line_count"]}


def validate_event(step):
    value = step.output
    common = {"method", "actor_id", "request_sha256", "reason", "checks"}
    fields = (common | {"finding_id", "finding_fingerprint", "commit_sha", "source_path", "source_sha256", "source_lines", "diff", "diff_sha256", "origin"}
        if step.name == DRAFT else common | {"draft_id", "expected_review_id", "decision"})
    if (step.job.handler != HANDLER or step.job.status != JobStatus.SUCCEEDED
        or step.job.input_snapshot.get("operation") not in code.SOURCE_OPERATIONS
        or step.name not in STAGES or not 100 <= step.sequence < 100 + MAX_EVENTS
        or step.status != JobStep.Status.SUCCEEDED or step.progress_percent != 100 or step.error_category
        or type(value) is not dict or set(value) != fields or value["method"] != METHOD or value["checks"] != "unrun"
        or type(value["actor_id"]) is not int or not 0 < value["actor_id"] < 2**53
        or type(value["request_sha256"]) is not str or not HEX.fullmatch(value["request_sha256"])):
        raise ValidationError("Use immutable source-bound human patch events.")
    _text(value["reason"], 500)
    if step.name == DRAFT:
        if (type(value["finding_id"]) is not int or not 0 < value["finding_id"] < 2**53
            or any(type(value[key]) is not str or not HEX.fullmatch(value[key]) for key in ("source_sha256", "finding_fingerprint", "diff_sha256"))
            or type(value["commit_sha"]) is not str or not re.fullmatch(r"[0-9a-f]{40}", value["commit_sha"])
            or type(value["source_lines"]) is not int or not 0 <= value["source_lines"] <= 131073
            or value["origin"] not in {"human_supplied_unverified", "isolated_single_turn_agent_unverified"}
            or value["origin"] == "isolated_single_turn_agent_unverified" and
                (step.job.input_snapshot.get("operation") != code.PATCH_OPERATION
                    or step.job.output.get("generation", {}).get("method") != "repository-single-turn-patch-v1")
            or value["source_path"] != step.job.input_snapshot.get("source_path")
            or value["commit_sha"] != step.job.config_snapshot.get("commit_sha")
            or not Finding.objects.filter(pk=value["finding_id"], project_id=step.job.project_id,
                fingerprint=value["finding_fingerprint"]).exists()
            or type(value["diff"]) is not str or sha256(value["diff"].encode()).hexdigest() != value["diff_sha256"]):
            raise ValidationError("Use the exact selected source and supplied diff fingerprint.")
        validate_diff(value["diff"], value["source_path"], value["source_lines"])
    elif (type(value["draft_id"]) is not int or not 0 < value["draft_id"] < 2**53
        or value["expected_review_id"] is not None and (type(value["expected_review_id"]) is not int or not 0 < value["expected_review_id"] < 2**53)
        or type(value["decision"]) is not str or value["decision"] not in DECISIONS
        or not step.job.steps.filter(pk=value["draft_id"], name=DRAFT, sequence__lt=step.sequence).exists()
        or value["expected_review_id"] is not None and not step.job.steps.filter(
            pk=value["expected_review_id"], name=REVIEW, sequence__lt=step.sequence, output__draft_id=value["draft_id"]).exists()):
        raise ValidationError("Review one exact immutable draft.")


def _draft(job, actor, draft_id):
    draft = job.steps.get(pk=draft_id, name=DRAFT)
    validate_event(draft)
    expected = source(job, actor)
    if any(draft.output[key] != value for key, value in expected.items()):
        raise PermissionDenied
    finding = _finding(job.project, actor, draft.output["finding_id"])
    if finding.fingerprint != draft.output["finding_fingerprint"]:
        raise PermissionDenied
    return draft


def latest_review(job, draft_id):
    return job.steps.filter(name=REVIEW, output__draft_id=draft_id).order_by("-sequence").first()


def _record(job, actor, request_key, name, values):
    if type(request_key) is not str or not KEY.fullmatch(request_key):
        raise ValidationError("Use a bounded patch decision request key.")
    output = {"method": METHOD, "actor_id": actor.pk, "request_sha256": sha256(request_key.encode()).hexdigest(),
        "checks": "unrun", **values}
    existing = job.steps.filter(name__in=STAGES, output__request_sha256=output["request_sha256"]).first()
    if existing:
        if existing.name != name or existing.output != output:
            raise ValidationError("The request key belongs to another patch decision.")
        return existing
    count = job.steps.filter(name__in=STAGES).count()
    if count >= MAX_EVENTS:
        raise ValidationError("This analysis has reached its bounded patch history limit.")
    return JobStep.objects.create(job=job, sequence=100 + count, name=name, output=output,
        status=JobStep.Status.SUCCEEDED, progress_percent=100)


def record(*, project, actor, job_id, data, draft_id=None):
    fields = {"request_key", "reason", "acknowledge_unrun_checks"}
    fields |= {"finding_id", "diff", "acknowledge_retained_diff"} if draft_id is None else {"expected_review_id", "decision"}
    if (type(data) is not dict or set(data) != fields or data["acknowledge_unrun_checks"] is not True
        or draft_id is None and (type(data["finding_id"]) is not int or not 0 < data["finding_id"] < 2**53
            or data["acknowledge_retained_diff"] is not True)):
        raise ValidationError("Use exact patch fields and acknowledge unrun checks and private diff retention.")
    _text(data["reason"], 500)
    with transaction.atomic():
        Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().select_related("organization").get(pk=project.pk, organization_id=project.organization_id)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT if draft_id is None else Action.APPROVE)
        job = JobRun.objects.select_for_update().select_related("project__organization", "actor").get(pk=job_id, project=project, handler=HANDLER)
        pin = source(job, actor)
        if draft_id is None:
            finding = _finding(project, actor, data["finding_id"])
            validate_diff(data["diff"], pin["source_path"], pin["source_lines"])
            values = {**pin, "finding_id": finding.pk, "finding_fingerprint": finding.fingerprint,
                "diff": data["diff"], "diff_sha256": sha256(data["diff"].encode()).hexdigest(),
                "origin": "human_supplied_unverified", "reason": data["reason"]}
            event = _record(job, actor, data["request_key"], DRAFT, values)
            _draft(job, actor, event.pk)
        else:
            _draft(job, actor, draft_id)
            previous = latest_review(job, draft_id)
            values = {"draft_id": draft_id, "expected_review_id": data["expected_review_id"],
                "decision": data["decision"], "reason": data["reason"]}
            existing = job.steps.filter(name__in=STAGES, output__request_sha256=sha256(str(data["request_key"]).encode()).hexdigest()).first()
            if existing is None and data["expected_review_id"] != (previous.pk if previous else None):
                raise ValidationError("Review changed; inspect the latest decision before submitting.")
            event = _record(job, actor, data["request_key"], REVIEW, values)
            _draft(job, actor, draft_id)
            require_project_action(project=project, user=actor, action=Action.APPROVE)
        if source(job, actor) != pin:
            raise PermissionDenied
        return event


def record_generated(job, patch):
    from .repository_agent import ATTEMPT, METHOD as agent_method
    from .models import AIUsageRecord
    if (job.input_snapshot.get("operation") != code.PATCH_OPERATION
        or job.output.get("generation", {}).get("method") != agent_method
        or not job.steps.filter(name=ATTEMPT, status=JobStep.Status.SUCCEEDED).exists()
        or not AIUsageRecord.objects.filter(job=job, status=AIUsageRecord.Status.COMPLETED).exists()):
        raise ValidationError("An unapproved generated draft requires one completed isolated-agent model attempt.")
    pin = source(job, job.actor)
    finding = _finding(job.project, job.actor, job.input_snapshot["finding_id"])
    event = _record(job, job.actor, f"agent-draft-{job.pk}", DRAFT, {**pin, "finding_id": finding.pk,
        "finding_fingerprint": finding.fingerprint, "diff": patch["diff"], "diff_sha256": sha256(patch["diff"].encode()).hexdigest(),
        "origin": "isolated_single_turn_agent_unverified", "reason": patch["reason"]})
    # Terminal job evidence is saved once after this draft, in the same locked finalization transaction.
    if source(job, job.actor) != pin:
        raise PermissionDenied
    return event


def payload(step, actor, *, detailed=False):
    validate_event(step)
    draft = _draft(step.job, actor, step.pk if step.name == DRAFT else step.output["draft_id"])
    value = {key: item for key, item in step.output.items() if key not in {"diff", "request_sha256"}}
    if detailed and step.name == DRAFT:
        value["diff"] = draft.output["diff"]
    value.update(id=step.pk, kind="draft" if step.name == DRAFT else "review", created_at=step.created_at.isoformat())
    if step.name == REVIEW:
        reviewer = get_user_model().objects.filter(pk=value["actor_id"]).first()
        value["reviewer_current"] = False
        if reviewer:
            try:
                require_project_action(project=step.job.project, user=reviewer, action=Action.APPROVE)
                value["reviewer_current"] = True
            except PermissionDenied:
                pass
    _draft(step.job, actor, draft.pk)
    return value
