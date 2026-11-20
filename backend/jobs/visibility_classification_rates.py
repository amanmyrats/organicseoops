"""Classification read model per `sample_rates` group (C05.3e): the person-made intent/funnel tag of each sampled
prompt and per-aspect net sentiment over eligible, sentiment-reviewed answers. Read time only; it never changes the
entity-review method, the group keys or any stored review."""
from decimal import Decimal

from django.core.exceptions import PermissionDenied, ValidationError

from .models import AIVisibilityAnswerSentiment, AIVisibilityPromptClassification
from .visibility_classification import prompt_digest
from .visibility_sentiment import ASPECTS, PROJECT_ENTITY, validate_answer_sentiment

RATES_METHOD = "visibility-classification-rates-v1"
NET_FORMULA = ("net(aspect, entity) = (answers with a positive row - answers with a negative row) / answers with any row "
               "for that aspect and entity x 100; neutral and mixed rows count in the denominator only")
RULES = (
    "Computed inside one like-for-like rate group, separately for neutral and branded prompts; groups are never summed.",
    "Only answers eligible for the group's mention rates count, and only their latest sentiment revision; an invalid "
    "latest revision is excluded and counted, never replaced by an earlier one.",
    "An unreviewed answer is never neutral; a reviewed answer with no rows counts as reviewed with no aspect sentiment.",
    "Rows about the project brand or a competitor of this group's entity context count; rows naming another competitor "
    "are left out and counted.",
    "Origins count reviews entered by a person, AI proposals accepted unchanged, and AI proposals a person corrected.",
    "A prompt tag applies only when it was made for the exact prompt text that was sampled.",
    "A person's reading of sampled API answers, not market opinion, reviews or consumer visibility.",
)
ORIGINS = tuple(AIVisibilityPromptClassification.Origin.values)


def _net(positive, negative, total):
    return str((Decimal(positive - negative) * 100 / total).quantize(Decimal("0.01"))) if total else None


def net_sentiment(answers, competitors):
    """Pure: `answers` = [(state, origin, rows)] for the eligible answers of one prompt kind, state `reviewed`,
    `unreviewed` or `invalid`; `competitors` = the group's configured competitor domains."""
    allowed = {PROJECT_ENTITY, *competitors}
    reviewed = [(origin, rows) for state, origin, rows in answers if state == "reviewed"]
    counts, outside = {}, 0
    for _, rows in reviewed:
        for row in rows:
            if row["entity"] not in allowed:
                outside += 1
                continue
            # One row per (aspect, entity) per review, so each counter is a number of answers.
            entry = counts.setdefault((row["entity"], row["aspect"]), dict.fromkeys(("positive", "neutral", "negative", "mixed"), 0))
            entry[row["polarity"]] += 1
    entities = [PROJECT_ENTITY, *sorted(set(competitors))]
    aspects = []
    for (entity, aspect), entry in sorted(counts.items(), key=lambda item: (entities.index(item[0][0]), ASPECTS.index(item[0][1]))):
        total = sum(entry.values())
        aspects.append({"entity": entity, "aspect": aspect, "answers": total, **entry,
            "net_percent": _net(entry["positive"], entry["negative"], total)})
    reason = ("no_eligible_samples" if not answers else "no_sentiment_reviews" if not reviewed
              else "no_aspect_sentiment" if not aspects else "")
    return {"available": bool(reviewed), "reason": reason, "eligible_samples": len(answers),
        "reviewed_answers": len(reviewed), "unreviewed_answers": sum(state == "unreviewed" for state, _, _ in answers),
        "invalid_reviews": sum(state == "invalid" for state, _, _ in answers),
        "origins": {origin: sum(value == origin for value, _ in reviewed) for origin in ORIGINS},
        "rows_outside_group_competitors": outside, "aspects": aspects}


def prompt_tags(prompts, latest):
    """Pure: `prompts` = {key: {kind, text, samples, eligible_samples}} sampled in one group; `latest` = {key: newest
    tag of that prompt's chain} with `prompt_sha256`. A tag made for other text is shown as `text_changed`, not applied."""
    output, counts = [], dict.fromkeys((*ORIGINS, "text_changed", "unclassified"), 0)
    for key in sorted(prompts):
        prompt, tag = prompts[key], latest.get(key)
        digest = prompt_digest(prompt["text"])
        state = "unclassified" if tag is None else "classified" if tag["prompt_sha256"] == digest else "text_changed"
        applied = tag if state == "classified" else None
        counts[applied["origin"] if applied else state] += 1
        output.append({"prompt_key": key, "prompt_kind": prompt["kind"], "prompt_sha256": digest,
            "samples": prompt["samples"], "eligible_samples": prompt["eligible_samples"], "state": state,
            "intent": applied and applied["intent"], "funnel_stage": applied and applied["funnel_stage"],
            "origin": applied and applied["origin"], "classification_id": tag and tag["id"],
            "classification_revision": tag and tag["revision"]})
    return {"prompts": output, "counts": counts}


def _sentiment_state(row):
    if row is None:
        return "unreviewed", None, []
    try:
        validate_answer_sentiment(row)
    except (ValidationError, PermissionDenied):
        return "invalid", None, []
    return "reviewed", row.origin, row.rows


def group_classifications(*, project, prompt_set, groups):
    """`groups` = [(competitor domains, [(job, prompt kind, eligible)])] in `sample_rates` order; one block per group."""
    jobs = [job for _, members in groups for job, _, eligible in members if eligible]
    latest = {row.job_id: row for row in AIVisibilityAnswerSentiment.objects.filter(project=project, job__in=jobs)
              .select_related("job", "source_job").order_by("job_id", "-revision").distinct("job_id")}
    keys = {job.config_snapshot["visibility"]["prompt"]["key"] for _, members in groups for job, _, _ in members}
    tags = {row.prompt_key: {"id": row.pk, "revision": row.revision, "prompt_sha256": row.prompt_sha256,
                             "intent": row.intent, "funnel_stage": row.funnel_stage, "origin": row.origin}
            for row in AIVisibilityPromptClassification.objects.filter(project=project, set_id=prompt_set.set_id,
                prompt_key__in=keys).order_by("prompt_key", "-revision").distinct("prompt_key")}
    output = []
    for competitors, members in groups:
        prompts, answers = {}, {"neutral": [], "branded": []}
        for job, kind, eligible in members:
            prompt = job.config_snapshot["visibility"]["prompt"]
            entry = prompts.setdefault(prompt["key"], {"kind": prompt["kind"], "text": prompt["text"],
                                                      "samples": 0, "eligible_samples": 0})
            entry["samples"] += 1
            if eligible:
                entry["eligible_samples"] += 1
                answers[kind].append(_sentiment_state(latest.get(job.pk)))
        output.append({"method": RATES_METHOD, "prompt_tags": prompt_tags(prompts, tags),
            "sentiment": {kind: net_sentiment(values, competitors) for kind, values in answers.items()}})
    return output
