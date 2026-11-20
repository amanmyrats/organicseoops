"""Human aspect sentiment per exact collected answer (C05.3c): exact code-point spans about the project brand or a
snapshotted configured competitor. A person's reading of one sampled API answer, never market opinion; an AI proposal
(C05.3d1) becomes a review only when a person accepts or corrects it (C05.3d2), and the source job is kept with it."""
from hashlib import sha256

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from tenancy.models import Organization, Project, ProjectConfiguration
from tenancy.services import Action, require_project_action
from .models import AIVisibilityAnswerSentiment, AIVisibilityPromptClassification, JobRun, JobStatus
from .visibility_classification import METHOD, REQUEST_KEY
from .visibility_collection import HANDLER
from .visibility_entities import _safe_url, answer_for, entity_context

ASPECTS = ("overall", "price_value", "quality", "features", "ease_of_use", "customer_support", "reliability",
           "trust_reputation", "availability", "other")
POLARITIES = ("positive", "neutral", "negative", "mixed")
PROJECT_ENTITY = "project_brand"
ROW_KEYS = frozenset({"aspect", "entity", "polarity", "start", "end"})
LIMITS = {"rows": 50, "span_codepoints": 1000, "competitor_domains": 20, "note": 500, "history": 20}
RULES = (
    "Each row marks an exact span of the collected answer (Unicode code points) about one aspect of the project brand "
    "or a configured competitor.",
    "At most one row per aspect and entity in a review; use mixed when one answer is both positive and negative.",
    "An empty review records that a person found no aspect sentiment; an unreviewed answer is never counted as neutral.",
    "Competitors are the configured competitor domains when the review was saved; later configuration changes do not "
    "rewrite earlier reviews.",
    "Corrections are new revisions; earlier revisions are kept.",
    "Sentiment is a person's reading of one sampled API answer, not market opinion, reviews or consumer visibility.",
    "An AI proposal is stored only when a person accepts it unchanged (AI accepted) or edits it (AI corrected); the "
    "proposal job is kept with the review.",
)


def _row_order(row):
    return (row["start"], row["end"], ASPECTS.index(row["aspect"]), row["entity"])


def validate_rows(answer, competitor_domains, rows, *, canonical=True):
    if type(rows) is not list or len(rows) > LIMITS["rows"]:
        raise ValidationError("Review at most 50 aspect-sentiment rows.")
    seen = set()
    for row in rows:
        if (type(row) is not dict or set(row) != ROW_KEYS
            or type(row["aspect"]) is not str or row["aspect"] not in ASPECTS
            or type(row["polarity"]) is not str or row["polarity"] not in POLARITIES
            or type(row["entity"]) is not str
            or (row["entity"] != PROJECT_ENTITY and row["entity"] not in competitor_domains)
            or type(row["start"]) is not int or type(row["end"]) is not int
            or not 0 <= row["start"] < row["end"] <= len(answer)
            or row["end"] - row["start"] > LIMITS["span_codepoints"]
            or not answer[row["start"]:row["end"]].strip()):
            raise ValidationError("Use a supported aspect and polarity, the project brand or a configured competitor, "
                                  "and an exact non-blank span of the answer.")
        if (row["aspect"], row["entity"]) in seen:
            raise ValidationError("Use one row per aspect and entity; choose mixed for conflicting sentiment.")
        seen.add((row["aspect"], row["entity"]))
    if canonical and rows != sorted(rows, key=_row_order):
        raise ValidationError("Sentiment rows must be stored in answer order.")


def _valid_note(note):
    return (type(note) is str and len(note) <= LIMITS["note"] and note == note.strip()
            and not any(ord(char) < 32 and char not in "\n\t" for char in note))


def _valid_domains(domains):
    return (type(domains) is list and len(domains) <= LIMITS["competitor_domains"] and len(set(domains)) == len(domains)
            and all(type(domain) is str and _safe_url("https://" + domain + "/") == domain for domain in domains))


def _accepted_proposal(job, project_id, sample_job_id, answer_sha256, competitor_domains):
    """The proposals a person may accept: this project's succeeded proposal job for this exact answer and the review's
    snapshotted competitors (never live configuration, so later edits keep accepted reviews valid)."""
    from .visibility_sentiment_job import HANDLER, METHOD as PROPOSAL_METHOD, STATE
    output = job.output if job is not None else None
    if (job is None or job.project_id != project_id or job.handler != HANDLER or job.status != JobStatus.SUCCEEDED
        or job.method_version != PROPOSAL_METHOD or type(output) is not dict or output.get("method") != PROPOSAL_METHOD
        or output.get("state") != STATE or output.get("sample_job_id") != sample_job_id
        or output.get("answer_sha256") != answer_sha256 or output.get("competitor_domains") != competitor_domains
        or type(output.get("proposals")) is not list):
        raise ValidationError("Accept a succeeded proposal for this exact answer and these competitors.")
    return output["proposals"]


def proposal_origin(proposals, rows):
    """`ai_accepted` only when the stored (canonical) rows equal the proposal's located rows exactly."""
    Origin = AIVisibilityPromptClassification.Origin
    return Origin.AI_ACCEPTED if rows == proposals else Origin.AI_CORRECTED


def validate_answer_sentiment(row):
    if (not row.project_id or not row.job_id or row.job.project_id != row.project_id or row.job.handler != HANDLER
        or not row.actor_id or row.method_version != METHOD):
        raise ValidationError("A sentiment review must stay inside its collected answer's project and method.")
    answer = answer_for(row.job)
    if row.answer_sha256 != sha256(answer.encode()).hexdigest():
        raise ValidationError("A sentiment review must keep the exact immutable answer.")
    if not _valid_domains(row.competitor_domains) or not _valid_note(row.note):
        raise ValidationError("Keep the snapshotted competitor domains and a bounded note.")
    validate_rows(answer, row.competitor_domains, row.rows)
    # The provenance fields match C05.3a; an AI origin is re-derived from its source proposal for every row.
    if row.origin == AIVisibilityPromptClassification.Origin.HUMAN:
        if row.source_job_id is not None:
            raise ValidationError("A person's own sentiment review has no source proposal.")
    elif row.source_job_id is None or row.origin != proposal_origin(_accepted_proposal(
            row.source_job, row.project_id, row.job_id, row.answer_sha256, row.competitor_domains), row.rows):
        raise ValidationError("Accept or correct an exact proposal for this answer.")
    if row._state.adding:
        require_project_action(project=row.project, user=row.actor, action=Action.APPROVE)
        if row.job.status != JobStatus.SUCCEEDED or row.job.output.get("collection_eligible") is not True:
            raise ValidationError("Review the sentiment of a succeeded, collected answer only.")
        config = ProjectConfiguration.objects.get(project=row.project)
        if row.competitor_domains != entity_context(row.job, config)["competitor_domains"]:
            raise ValidationError("A new sentiment review must snapshot the current configured competitors.")


def review_sentiment(*, project, actor, job_id, request_key, expected_revision, rows, note="", source_job_id=None):
    """A person's aspect-sentiment review of one collected answer, or a person accepting/correcting an AI proposal
    (`source_job_id`; origin derived here); replays of the same request key are idempotent."""
    if (type(job_id) is not int or job_id < 1 or type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key)
        or type(expected_revision) is not int or not 0 <= expected_revision < 65535 or type(note) is not str
        or not (source_job_id is None or (type(source_job_id) is int and source_job_id >= 1))):
        raise ValidationError("Reload the exact current sentiment review.")
    note = note.strip()
    with transaction.atomic():
        org = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=org)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        job = JobRun.objects.filter(pk=job_id, project=project, handler=HANDLER).first()
        if job is None:
            raise PermissionDenied
        answer = answer_for(job)
        domains = entity_context(job, ProjectConfiguration.objects.get(project=project))["competitor_domains"]
        validate_rows(answer, domains, rows, canonical=False)
        values = (sha256(answer.encode()).hexdigest(), domains, sorted(rows, key=_row_order), note, source_job_id)
        previous = AIVisibilityAnswerSentiment.objects.filter(job=job).order_by("-revision").first()
        existing = AIVisibilityAnswerSentiment.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (previous is None or previous.pk != existing.pk or existing.job_id != job.pk or existing.actor_id != actor.pk
                or existing.revision != expected_revision + 1
                or (existing.answer_sha256, existing.competitor_domains, existing.rows, existing.note,
                    existing.source_job_id) != values):
                raise ValidationError("Sentiment review key belongs to another decision.")
            return existing, False
        if (previous.revision if previous else 0) != expected_revision:
            raise ValidationError("Sentiment review changed; reload before correcting.")
        source_job, origin = None, AIVisibilityPromptClassification.Origin.HUMAN
        if source_job_id is not None:
            # A missing or other-project job reads exactly like an unacceptable one (409, never 403/404).
            source_job = JobRun.objects.filter(pk=source_job_id, project=project).first()
            origin = proposal_origin(_accepted_proposal(source_job, project.pk, job.pk, values[0], domains), values[2])
        row = AIVisibilityAnswerSentiment.objects.create(project=project, job=job, answer_sha256=values[0],
            competitor_domains=values[1], rows=values[2], actor=actor, request_key=request_key,
            revision=expected_revision + 1, method_version=METHOD, note=values[3], origin=origin, source_job=source_job)
        return row, True


def _serialize(row, answer, actor):
    try:
        validate_answer_sentiment(row)
        valid = True
    except (ValidationError, PermissionDenied):
        valid = False
    return {"id": row.pk, "job_id": row.job_id, "revision": row.revision, "method": row.method_version,
        "answer_sha256": row.answer_sha256, "valid": valid, "competitor_domains": row.competitor_domains,
        "rows": [{**item, "quote": answer[item["start"]:item["end"]] if valid else None} for item in row.rows],
        "origin": row.origin, "source_job_id": row.source_job_id, "note": row.note,
        "actor": "you" if row.actor_id == actor.pk else "another_member", "created_at": row.created_at.isoformat()}


def answer_sentiments(*, project, actor, job_id):
    """The latest and earlier sentiment reviews of one sample, with the values a new review may use."""
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    job = JobRun.objects.filter(pk=job_id, project=project, handler=HANDLER).first() if type(job_id) is int else None
    if job is None:
        raise PermissionDenied
    try:
        answer = answer_for(job)
    except ValidationError:
        answer = None
    history = list(AIVisibilityAnswerSentiment.objects.filter(project=project, job=job)
                   .order_by("-revision")[:LIMITS["history"] + 1]) if answer is not None else []
    rows = [_serialize(row, answer, actor) for row in history[:LIMITS["history"]]]
    latest = rows[0] if rows else None
    state = ("no_answer" if answer is None else "unreviewed" if latest is None
             else "reviewed" if latest["valid"] else "invalid_or_changed_evidence")
    domains = (entity_context(job, ProjectConfiguration.objects.get(project=project))["competitor_domains"]
               if answer is not None else [])
    return {"method": METHOD, "project_id": project.pk, "job_id": job.pk, "state": state,
        "collection_eligible": job.status == JobStatus.SUCCEEDED and job.output.get("collection_eligible") is True,
        "answer_sha256": sha256(answer.encode()).hexdigest() if answer is not None else None,
        "expected_revision": history[0].revision if history else 0, "latest": latest, "history": rows,
        "history_has_more": len(history) > LIMITS["history"], "aspects": list(ASPECTS), "polarities": list(POLARITIES),
        "entities": [PROJECT_ENTITY, *domains], "span_units": "unicode_codepoints", "limits": dict(LIMITS),
        "rules": list(RULES)}
