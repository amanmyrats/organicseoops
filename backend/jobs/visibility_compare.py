"""Per prompt x engine project-mention compare between the two newest finished samples (C04.1e).

`visibility-sample-compare-v1` reuses `snapshot_diff.classify` on a 0/1 "project mentioned" metric with the
`sample_rates` eligibility (succeeded, collected, human-evaluated, valid review, no uncertain match). A row is the
newest finished sample of one prompt and engine against the one before it; it says "mentioned in this sample, not in
the previous one", never improved visibility. Citations are unavailable (text-only samples, no tools).
"""
from django.core.exceptions import PermissionDenied, ValidationError

from tenancy.services import Action, require_project_action
from .models import AIVisibilityAnswerReview, JobRun, JobStatus
from .snapshot_diff import METHOD as DIFF_METHOD, STATES, classify
from .visibility_collection import HANDLER
from .visibility_entities import validate_review_snapshot
from .visibility_history import comparable_context

METHOD = "visibility-sample-compare-v1"
SCAN_LIMIT = 200
FINISHED = (JobStatus.SUCCEEDED, JobStatus.FAILED, JobStatus.CANCELLED, JobStatus.PARTIALLY_SUCCEEDED)
# Context fields that can change the answer or the mention decision; any other difference is served, never deciding.
DECIDING_FIELDS = ("prompt_sha256", "prompt_group", "prompt_method", "collection_method", "surface", "mode",
    "provider_id", "requested_model", "returned_model", "max_output_tokens", "requested_market",
    "requested_language", "brand_aliases", "origins", "entity_method")
CITATION = {"state": "unavailable", "reason": "no_citation_capable_samples"}
RULES = (
    "One row per prompt and engine (provider and requested model): its newest finished sample against the one before it.",
    "The metric is whether a human-confirmed brand or project-domain mention is in the answer (1) or not (0).",
    "Only succeeded, collected, human-evaluated samples with a valid review and no uncertain match are compared; "
    "any other sample makes the row not comparable.",
    "A change of prompt, model, returned model, output cap, market, language, brand context or method makes the row "
    "not comparable; other context changes are listed beside the row.",
    "Improved means mentioned in this sample but not in the previous one; declined the reverse. One API sample is not "
    "consumer visibility, share of voice or a trend.",
    "Citations are not measured: samples are text-only without tools, and text links are not citations.",
)


def mention(job, review):
    """(mentioned or None, exclusion) with exactly the `sample_rates` eligibility."""
    if job.status != JobStatus.SUCCEEDED or job.output.get("collection_eligible") is not True:
        return None, "failed_partial_cancelled_unknown_or_not_collected"
    if review is None or not review.evaluated:
        return None, "unevaluated"
    try:
        validate_review_snapshot(review)
    except (ValidationError, PermissionDenied):
        return None, "invalid_or_changed_evidence"
    if any(row["decision"] == "uncertain" for row in review.matches):
        return None, "uncertain_entity"
    return any(row["decision"] == "confirmed" and row["kind"] in {"brand", "project_domain"} for row in review.matches), ""


def deciding_changes(previous, current):
    return [field for field in DECIDING_FIELDS if previous[field] != current[field]]


def pair_state(previous, current, *, deciding, baseline_loaded=True):
    """`previous`/`current` are side dicts (`mentioned`, `exclusion`); `previous` None = no earlier sample.
    Returns (state, reason)."""
    if previous is None:
        return "no_baseline", "no_earlier_sample" if baseline_loaded else "baseline_not_loaded"
    if previous["exclusion"] or current["exclusion"]:
        return classify(None, None, higher_is_better=True), "sample_not_eligible"
    if deciding:
        return classify(None, None, higher_is_better=True), "context_changed"
    return classify(int(previous["mentioned"]), int(current["mentioned"]), higher_is_better=True), ""


def _context(job, review):
    # The prompt-set context digest also covers its configuration revision, so brand aliases and origins decide instead.
    original = job.config_snapshot["visibility"]["context"]
    return {**comparable_context(job, review), "brand_aliases": original["brand_aliases"], "origins": original["origins"]}


def _side(job, review):
    mentioned, exclusion = mention(job, review)
    return {"sample_id": job.pk, "status": job.status, "created_at": job.created_at.isoformat(),
        "collected_at": job.output.get("collected_at"), "returned_model": job.output.get("returned_model"),
        "review_revision": review.revision if review else None, "mentioned": mentioned, "exclusion": exclusion}


def compare_samples(*, project, actor):
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    jobs = list(JobRun.objects.filter(project=project, handler=HANDLER, status__in=FINISHED)
        .select_related("schedule").order_by("-pk")[:SCAN_LIMIT + 1])
    has_more = len(jobs) > SCAN_LIMIT
    jobs = jobs[:SCAN_LIMIT]
    reviews = {row.job_id: row for row in AIVisibilityAnswerReview.objects.filter(job_id__in=[job.pk for job in jobs])
        .select_related("job").order_by("job_id", "-revision").distinct("job_id")}
    pairs = {}
    for job in jobs:
        method = job.config_snapshot["visibility"]
        key = (method["set_id"], method["prompt"]["key"], job.config_snapshot["provider_id"], job.config_snapshot["model_identifier"])
        if len(pairs.setdefault(key, [])) < 2:
            pairs[key].append(job)
    rows, counts = [], dict.fromkeys(STATES, 0)
    for key in sorted(pairs, key=lambda item: tuple(str(part) for part in item)):
        current_job, *rest = pairs[key]
        previous_job = rest[0] if rest else None
        current = _side(current_job, reviews.get(current_job.pk))
        current_context = _context(current_job, reviews.get(current_job.pk))
        previous = changes = deciding = None
        if previous_job is not None:
            previous = _side(previous_job, reviews.get(previous_job.pk))
            previous_context = _context(previous_job, reviews.get(previous_job.pk))
            changes = [field for field in current_context if current_context[field] != previous_context[field]]
            deciding = deciding_changes(previous_context, current_context)
        state, reason = pair_state(previous, current, deciding=deciding, baseline_loaded=not has_more)
        counts[state] += 1
        rows.append({"set_id": key[0], "prompt_key": key[1], "prompt_group": current_context["prompt_group"],
            "provider_id": key[2], "requested_model": key[3], "state": state, "reason": reason,
            "previous": previous, "current": current, "context_changes": changes, "deciding_changes": deciding,
            "citation": CITATION})
    return {"method": METHOD, "diff_method": DIFF_METHOD, "project_id": project.pk, "metric": "project_mentioned",
        "higher_is_better": True, "scope": {"scanned_samples": len(jobs), "scan_limit": SCAN_LIMIT, "has_more": has_more,
            "samples": "finished_samples_only_newest_first"},
        "rows": rows, "counts": counts, "citation_measurement": "unavailable", "rules": list(RULES),
        "limitations": "API text samples are not consumer sessions, share of voice, visits or causal improvement; "
            "one sample per row side, so a change can be sampling noise."}
