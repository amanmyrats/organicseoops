"""Human intent/funnel tags per exact prompt text (C05.3a); AI proposals become tags only when a person accepts
or corrects one (C05.3b2), and the source proposal job is kept with the row."""
from hashlib import sha256
import re

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action
from .models import AIVisibilityPromptClassification, AIVisibilityPromptSet, IntentClusterReview, JobRun, JobStatus

METHOD = "visibility-classification-v1"
INTENTS = frozenset(IntentClusterReview.Intent.values)
FUNNEL_STAGES = frozenset(AIVisibilityPromptClassification.Funnel.values)
REQUEST_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}")


def prompt_digest(text):
    return sha256(text.encode()).hexdigest()


def _latest_set(project, set_id):
    return AIVisibilityPromptSet.objects.filter(project=project, set_id=set_id).order_by("-revision").first()


def _prompt(prompt_set, key):
    return next((row for row in prompt_set.prompts if row["key"] == key), None)


def _accepted_proposal(job, project_id, prompt_set_id, set_id, prompt_key, digest):
    """The proposal a person may accept: this project's succeeded proposal job for this exact revision and text."""
    from .visibility_classification_job import HANDLER, METHOD as PROPOSAL_METHOD, STATE
    output = job.output if job is not None else None
    if (job is None or job.project_id != project_id or job.handler != HANDLER or job.status != JobStatus.SUCCEEDED
        or job.method_version != PROPOSAL_METHOD or type(output) is not dict or output.get("method") != PROPOSAL_METHOD
        or output.get("state") != STATE or output.get("set_id") != str(set_id)
        or output.get("prompt_set_id") != prompt_set_id or type(output.get("proposals")) is not list):
        raise ValidationError("Accept a succeeded proposal of this prompt-set revision.")
    proposal = next((row for row in output["proposals"] if type(row) is dict and row.get("prompt_key") == prompt_key), None)
    if proposal is None or proposal.get("prompt_sha256") != digest:
        raise ValidationError("The proposal was made for other prompt text.")
    return proposal


def proposal_origin(proposal, intent, funnel_stage):
    accepted = (proposal.get("intent"), proposal.get("funnel_stage")) == (intent, funnel_stage)
    return AIVisibilityPromptClassification.Origin.AI_ACCEPTED if accepted else AIVisibilityPromptClassification.Origin.AI_CORRECTED


def validate_prompt_classification(row):
    if (not row.project_id or not row.prompt_set_id or row.prompt_set.project_id != row.project_id
        or row.set_id != row.prompt_set.set_id or not row.actor_id or row.method_version != METHOD):
        raise ValidationError("A prompt classification must stay inside its prompt set's project and method.")
    prompt = _prompt(row.prompt_set, row.prompt_key)
    if prompt is None or row.prompt_sha256 != prompt_digest(prompt["text"]):
        raise ValidationError("Classify an exact prompt text of the selected prompt-set revision.")
    if (row.intent not in INTENTS or row.funnel_stage not in FUNNEL_STAGES
        or type(row.note) is not str or len(row.note) > 500
        or any(ord(char) < 32 and char not in "\n\t" for char in row.note)):
        raise ValidationError("Choose a supported intent, funnel stage and bounded note.")
    if row.origin == AIVisibilityPromptClassification.Origin.HUMAN:
        if row.source_job_id is not None:
            raise ValidationError("A person's own classification has no source proposal.")
    elif row.source_job_id is None or row.origin != proposal_origin(
            _accepted_proposal(row.source_job, row.project_id, row.prompt_set_id, row.set_id, row.prompt_key,
                               row.prompt_sha256), row.intent, row.funnel_stage):
        raise ValidationError("Accept or correct an exact proposal of this prompt-set revision.")
    if row._state.adding:
        require_project_action(project=row.project, user=row.actor, action=Action.APPROVE)
        latest = _latest_set(row.project, row.set_id)
        if latest is None or latest.pk != row.prompt_set_id:
            raise ValidationError("Classify prompts of the latest prompt-set revision only.")


def classify_prompt(*, project, actor, set_id, request_key, prompt_key, expected_revision, intent, funnel_stage, note="",
                    source_job_id=None):
    """A person's tag, or a person accepting/correcting an AI proposal (`source_job_id`; origin derived here)."""
    if (type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key)
        or type(prompt_key) is not str or type(expected_revision) is not int or not 0 <= expected_revision < 65535
        or type(intent) is not str or type(funnel_stage) is not str or type(note) is not str
        or not (source_job_id is None or (type(source_job_id) is int and source_job_id >= 1))):
        raise ValidationError("Reload the exact current prompt classification.")
    note = note.strip()
    with transaction.atomic():
        org = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=org)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        prompt_set = _latest_set(project, set_id)
        if prompt_set is None:
            raise PermissionDenied
        prompt = _prompt(prompt_set, prompt_key)
        if prompt is None:
            raise ValidationError("Choose a prompt of the latest prompt-set revision.")
        chain = AIVisibilityPromptClassification.objects.filter(project=project, set_id=prompt_set.set_id, prompt_key=prompt_key)
        previous = chain.order_by("-revision").first()
        values = (prompt_set.pk, prompt_digest(prompt["text"]), intent, funnel_stage, note, source_job_id)
        existing = AIVisibilityPromptClassification.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (previous is None or previous.pk != existing.pk or existing.actor_id != actor.pk
                or existing.set_id != prompt_set.set_id or existing.prompt_key != prompt_key
                or existing.revision != expected_revision + 1
                or (existing.prompt_set_id, existing.prompt_sha256, existing.intent, existing.funnel_stage, existing.note,
                    existing.source_job_id) != values):
                raise ValidationError("Classification key belongs to another decision.")
            return existing, False
        if (previous.revision if previous else 0) != expected_revision:
            raise ValidationError("Prompt classification changed; reload before correcting.")
        source_job, origin = None, AIVisibilityPromptClassification.Origin.HUMAN
        if source_job_id is not None:
            source_job = JobRun.objects.filter(pk=source_job_id, project=project).first()
            origin = proposal_origin(_accepted_proposal(source_job, project.pk, prompt_set.pk, prompt_set.set_id,
                                                        prompt_key, values[1]), intent, funnel_stage)
        row = AIVisibilityPromptClassification.objects.create(project=project, prompt_set=prompt_set, set_id=prompt_set.set_id,
            prompt_key=prompt_key, prompt_sha256=values[1], actor=actor, request_key=request_key,
            revision=expected_revision + 1, method_version=METHOD, intent=intent, funnel_stage=funnel_stage, note=note,
            origin=origin, source_job=source_job)
        return row, True


def serialize_classification(row, actor):
    return {"id": row.pk, "prompt_set_id": row.prompt_set_id, "prompt_key": row.prompt_key,
        "prompt_sha256": row.prompt_sha256, "revision": row.revision, "method": row.method_version,
        "intent": row.intent, "funnel_stage": row.funnel_stage, "origin": row.origin, "source_job_id": row.source_job_id,
        "note": row.note, "actor": "you" if row.actor_id == actor.pk else "another_member",
        "created_at": row.created_at.isoformat()}


def prompt_classifications(*, project, actor, set_id):
    """Each prompt of the latest revision with its cluster intent and latest person-made tag (never written back)."""
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    prompt_set = _latest_set(project, set_id)
    if prompt_set is None:
        raise PermissionDenied
    keys = [row["key"] for row in prompt_set.prompts]
    latest = {row.prompt_key: row for row in AIVisibilityPromptClassification.objects.filter(
        project=project, set_id=prompt_set.set_id, prompt_key__in=keys).order_by("prompt_key", "-revision").distinct("prompt_key")}
    clusters = {row.pk: row for row in IntentClusterReview.objects.filter(
        project=project, pk__in=[row["intent_review_id"] for row in prompt_set.prompts])}
    prompts = []
    for prompt in prompt_set.prompts:
        tag = latest.get(prompt["key"])
        cluster = clusters.get(prompt["intent_review_id"])
        state = "unclassified" if tag is None else "classified" if tag.prompt_sha256 == prompt_digest(prompt["text"]) else "text_changed"
        prompts.append({"key": prompt["key"], "kind": prompt["kind"], "text": prompt["text"],
            "cluster_intent": None if cluster is None else {"intent": cluster.intent, "intent_review_id": cluster.pk,
                "source": "human_intent_cluster_review"},
            "state": state, "expected_revision": tag.revision if tag else 0,
            "latest": serialize_classification(tag, actor) if tag else None})
    return {"method": METHOD, "project_id": project.pk, "set_id": str(prompt_set.set_id), "prompt_set_id": prompt_set.pk,
        "revision": prompt_set.revision, "prompts": prompts, "intents": sorted(INTENTS), "funnel_stages": sorted(FUNNEL_STAGES),
        "rules": ["A tag applies only to the exact prompt text it was made for; changed text shows the old tag as text_changed.",
                  "Cluster intent comes from the human intent cluster review and is never changed here.",
                  "Corrections are new revisions; earlier revisions are kept.",
                  "An AI proposal becomes a tag only when a person accepts it (ai_accepted) or changes it (ai_corrected)."]}
