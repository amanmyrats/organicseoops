"""Inspectable lexical candidates and human corrections, not inferred factual truth."""
from decimal import Decimal
from hashlib import sha256
import json
import re
from urllib.parse import urlsplit, urlunsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from providers.models import normalize_compatible_endpoint
from tenancy.models import (COMPETITOR_NAME_LENGTH, COMPETITOR_NAMES_TOTAL, Organization, Project,
    ProjectConfiguration)
from tenancy.services import Action, require_project_action
from .models import AIVisibilityAnswerReview, JobRun, JobStatus
from .visibility_collection import HANDLER, METHOD as COLLECTION_METHOD, valid_answer

METHOD = "visibility-entities-v1"
KINDS = {"brand", "competitor", "project_domain", "competitor_domain", "other_domain"}
DECISIONS = {"confirmed", "rejected", "uncertain"}


def answer_for(job):
    answer = job.output.get("answer") if job.handler == HANDLER and job.method_version == COLLECTION_METHOD and type(job.output) is dict else None
    if not valid_answer(answer):
        raise ValidationError("This sample has no bounded collected answer evidence.")
    return answer


CONTEXT_KEYS = frozenset({"brand_aliases", "project_domains", "competitor_domains", "configuration_revision", "business_facts"})


def competitor_names(config):
    """{competitor hostname: [names]} in configured order; origins sharing a host merge."""
    names = {}
    for entry in config.competitor_names:
        bucket = names.setdefault(urlsplit(entry["origin"]).hostname, [])
        bucket.extend(name for name in entry["names"] if name not in bucket)
    return names


def entity_context(job, config):
    original = job.config_snapshot["visibility"]["context"]
    context = {"brand_aliases": original["brand_aliases"],
        "project_domains": list(dict.fromkeys(urlsplit(origin).hostname for origin in original["origins"])),
        "competitor_domains": list(dict.fromkeys(urlsplit(origin).hostname for origin in config.competitor_origins)),
        "configuration_revision": config.revision,
        "business_facts": "unavailable_no_approved_fact_registry"}
    names = competitor_names(config)
    # Absent (never empty) without names, so reviews stored before names existed keep their exact context and digest.
    if names:
        context["competitor_names"] = names
    return context


def _valid_competitor_names(context):
    if "competitor_names" not in context:
        return True
    names = context["competitor_names"]
    return (type(names) is dict and names and set(names) <= set(context["competitor_domains"])
        # Origins of one host (scheme or port) merge, so only the total cap bounds a host.
        and all(type(values) is list and 1 <= len(values) <= COMPETITOR_NAMES_TOTAL for values in names.values())
        and sum(len(values) for values in names.values()) <= COMPETITOR_NAMES_TOTAL
        and all(type(name) is str and COMPETITOR_NAME_LENGTH[0] <= len(name) <= COMPETITOR_NAME_LENGTH[1]
                for values in names.values() for name in values))


def _safe_url(value):
    if type(value) is not str or not 1 <= len(value) <= 2048 or any(ord(char) < 32 for char in value) or "\\" in value:
        return None
    try:
        parsed = urlsplit(value)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None or parsed.password is not None or parsed.port not in {None, 80 if parsed.scheme == "http" else 443}:
            return None
        normalize_compatible_endpoint(urlunsplit(("https", parsed.hostname, parsed.path, "", "")))
    except (ValidationError, ValueError):
        return None
    return parsed.hostname.lower()


def _spans(text, term, *, domain=False):
    # casefold may expand a character (e.g. ß); map back to exact original Unicode codepoints.
    positions = [index for index, char in enumerate(text) for _ in char.casefold()]
    boundary = r"[\w.-]" if domain else r"\w"
    for match in re.finditer("(?<!" + boundary + ")" + re.escape(term.casefold()) + "(?!" + boundary + ")", text.casefold()):
        yield positions[match.start()], positions[match.end() - 1] + 1


def candidates(answer, context):
    rows = {}
    for kind, terms in (("brand", context["brand_aliases"]), ("project_domain", context["project_domains"]), ("competitor_domain", context["competitor_domains"])):
        for term in terms:
            for start, end in _spans(answer, term, domain=kind != "brand"):
                entity = "project_brand" if kind == "brand" else term.lower()
                key = (kind, entity, start, end)
                rows[key] = {"kind": kind, "entity": entity, "start": start, "end": end, "decision": "uncertain",
                    "note": "Lexical candidate only; review alias/domain meaning in the full answer."}
    # Only the names snapshotted in this context; a stored review never reads the live configuration.
    for domain, names in context.get("competitor_names", {}).items():
        for name in names:
            for start, end in _spans(answer, name):
                rows[("competitor", domain, start, end)] = {"kind": "competitor", "entity": domain, "start": start, "end": end,
                    "decision": "uncertain", "note": "Lexical candidate only; review whether this competitor name means that competitor."}
    links = []
    for match in re.finditer(r"https?://[^\s<>\"']+", answer):
        value = match.group().rstrip(".,;!?)")
        domain = _safe_url(value)
        start, end = match.start(), match.start() + len(value)
        links.append({"start": start, "end": end, "text": value, "domain": domain, "safe_syntax": domain is not None,
            "citation": "unavailable_text_link_not_measured_citation", "redirect": "not_fetched_unknown"})
        if domain:
            kind = "project_domain" if domain in context["project_domains"] else "competitor_domain" if domain in context["competitor_domains"] else "other_domain"
            rows[(kind, domain, start, end)] = {"kind": kind, "entity": domain, "start": start, "end": end, "decision": "uncertain",
                "note": "Safe-syntax text link, not a measured citation; exact host only, redirects not fetched."}
    # Explicit coverage ceiling; a truncated candidate list cannot establish absence.
    ordered = sorted(rows.values(), key=lambda row: (row["start"], row["end"], row["kind"]))
    return {"method": METHOD, "span_units": "unicode_codepoints", "matches": ordered[:100], "links": links[:50],
        "has_more": len(ordered) > 100 or len(links) > 50, "factual_comparison": context["business_facts"],
        "citation_measurement": "unavailable", "evaluation": "human_review_required"}


def validate_matches(answer, context, matches):
    if type(matches) is not list or len(matches) > 100:
        raise ValidationError("Review at most100 exact entity spans.")
    seen = set()
    for row in matches:
        if (type(row) is not dict or set(row) != {"kind", "entity", "start", "end", "decision", "note"}
            or type(row["kind"]) is not str or row["kind"] not in KINDS
            or type(row["decision"]) is not str or row["decision"] not in DECISIONS
            or type(row["entity"]) is not str or not 1 <= len(row["entity"]) <= 253
            or type(row["start"]) is not int or type(row["end"]) is not int or not 0 <= row["start"] < row["end"] <= len(answer)
            or not answer[row["start"]:row["end"]].strip()
            or not valid_answer(row["note"]) or not 1 <= len(row["note"].strip()) <= 240):
            raise ValidationError("Use exact bounded Unicode-codepoint spans, entity, decision and human rationale.")
        kind, entity = row["kind"], row["entity"]
        if kind == "brand":
            if entity != "project_brand":
                raise ValidationError("Resolve a human-reviewed brand alias to this project brand only.")
        elif kind == "competitor":
            if entity not in context["competitor_domains"]:
                raise ValidationError("A human-reviewed competitor name must resolve to a configured competitor domain.")
        else:
            if _safe_url("https://" + entity + "/") != entity:
                raise ValidationError("Domain entities must be safe exact lowercase public hostnames.")
            if kind == "project_domain" and entity not in context["project_domains"] or kind == "competitor_domain" and entity not in context["competitor_domains"]:
                raise ValidationError("Domain match must resolve to the snapshotted project or configured competitor.")
            text = answer[row["start"]:row["end"]]
            if text.casefold() != entity and _safe_url(text) != entity:
                raise ValidationError("Domain evidence must name its exact hostname; redirects/variants are not inferred.")
        identity = (kind, entity, row["start"], row["end"])
        if identity in seen:
            raise ValidationError("Do not duplicate the same evidence span.")
        seen.add(identity)


def validate_review_snapshot(row):
    if not row.project_id or not row.job_id or row.job.project_id != row.project_id or not row.actor_id:
        raise ValidationError("Review must stay inside the collected answer's project.")
    answer = answer_for(row.job)
    if row.method_version != METHOD or row.answer_sha256 != sha256(answer.encode()).hexdigest():
        raise ValidationError("Review must retain the exact immutable answer and extraction version.")
    context = row.context
    original = row.job.config_snapshot["visibility"]["context"]
    if (type(context) is not dict or set(context) - {"competitor_names"} != CONTEXT_KEYS
        or context["brand_aliases"] != original["brand_aliases"]
        or context["project_domains"] != list(dict.fromkeys(urlsplit(origin).hostname for origin in original["origins"]))
        or type(context["configuration_revision"]) is not int or context["configuration_revision"] < 1
        or type(context["competitor_domains"]) is not list or len(context["competitor_domains"]) > 20
        or any(type(domain) is not str or _safe_url("https://" + domain + "/") != domain for domain in context["competitor_domains"])
        or not _valid_competitor_names(context)
        or context["business_facts"] != "unavailable_no_approved_fact_registry"
        or type(row.evaluated) is not bool or not valid_answer(row.review_note) or not 1 <= len(row.review_note.strip()) <= 500):
        raise ValidationError("Keep original answer entity scope, reviewed competitor context and explicit factual limits.")
    if row.evaluated and (row.job.status != JobStatus.SUCCEEDED or row.job.output.get("collection_eligible") is not True):
        raise ValidationError("Failed/partial/cancelled samples cannot become evaluated valid answers.")
    if row.evaluated and candidates(answer, context)["has_more"]:
        raise ValidationError("Truncated extraction cannot establish an evaluated negative; retain unevaluated coverage.")
    validate_matches(answer, context, row.matches)
    if type(row.factual_notes) is not list or len(row.factual_notes) > 10:
        raise ValidationError("Use at most ten human factual-uncertainty notes.")
    for note in row.factual_notes:
        if (type(note) is not dict or set(note) != {"start", "end", "note"} or type(note["start"]) is not int
            or type(note["end"]) is not int or not 0 <= note["start"] < note["end"] <= len(answer)
            or not valid_answer(note["note"]) or not 1 <= len(note["note"].strip()) <= 240):
            raise ValidationError("Factual concerns need exact evidence and human uncertainty notes, never a verified-fact claim.")
    if len(json.dumps({"context": context, "matches": row.matches, "notes": row.factual_notes}).encode()) > 32768:
        raise ValidationError("Review exceeds the private evidence limit.")
    if row._state.adding:
        require_project_action(project=row.project, user=row.actor, action=Action.APPROVE)
        config = ProjectConfiguration.objects.get(project=row.project)
        if context != entity_context(row.job, config):
            raise ValidationError("A new review must snapshot actual current configured competitor context.")


def review_answer(*, project, actor, job_id, request_key, expected_revision, expected_configuration_revision,
                  matches, evaluated, review_note, factual_notes):
    if (type(job_id) is not int or job_id < 1 or type(expected_revision) is not int or not 0 <= expected_revision < 65535
        or type(expected_configuration_revision) is not int or expected_configuration_revision < 1
        or type(request_key) is not str or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}", request_key)):
        raise ValidationError("Reload the exact current human review and entity configuration.")
    with transaction.atomic():
        org = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=org)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        job = JobRun.objects.filter(pk=job_id, project=project, handler=HANDLER).first()
        if job is None:
            raise PermissionDenied
        config = ProjectConfiguration.objects.get(project=project)
        if config.revision != expected_configuration_revision:
            raise ValidationError("Entity configuration changed; inspect before correcting.")
        context = entity_context(job, config)
        digest = sha256(answer_for(job).encode()).hexdigest()
        previous = AIVisibilityAnswerReview.objects.filter(job=job).order_by("-revision").first()
        existing = AIVisibilityAnswerReview.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (previous is None or previous.pk != existing.pk or existing.job_id != job.pk or existing.actor_id != actor.pk
                or (existing.revision, existing.answer_sha256, existing.context, existing.matches, existing.evaluated, existing.review_note, existing.factual_notes)
                != (expected_revision + 1, digest, context, matches, evaluated, review_note, factual_notes)):
                raise ValidationError("Review key belongs to another decision.")
            return existing
        if (previous.revision if previous else 0) != expected_revision:
            raise ValidationError("Answer review changed; reload before correcting.")
        return AIVisibilityAnswerReview.objects.create(project=project, job=job, actor=actor, request_key=request_key,
            revision=expected_revision + 1, answer_sha256=digest, method_version=METHOD, context=context,
            matches=matches, evaluated=evaluated, review_note=review_note, factual_notes=factual_notes)


def _rate(numerator, denominator):
    return {"numerator": numerator, "denominator": denominator,
        "percent": str((Decimal(numerator) * 100 / denominator).quantize(Decimal("0.01"))) if denominator else None,
        "state": "sampled_human_evaluated" if denominator else "unavailable"}


SOV_METHOD = "visibility-share-of-voice-v1"
SOV_FORMULA = "share(brand) = sampled answers mentioning brand / sum over configured brands of sampled answers mentioning that brand"
SOV_RULES = (
    "Computed inside one like-for-like rate group (prompt set, model, model revision, account, returned model, entity "
    "context and repeat policy), separately for neutral and branded prompts; groups are never summed.",
    "Only succeeded, collected, human-evaluated samples with a valid review and no uncertain match count.",
    "Each brand counts at most once per answer: the project (confirmed brand or project-domain match) and each "
    "configured competitor domain (confirmed competitor name or domain match).",
    "The split puts every eligible answer in exactly one bucket: only the project, the project with competitors, "
    "competitors only, or no configured brand.",
    "Unavailable without a configured competitor or an eligible sample; never 0% or 100% by default.",
    "A share of mentions among configured brands in sampled API answers, not market share or global visibility.",
)


def share_of_voice(samples, competitors):
    """Pure: `samples` = [(project_mentioned, competitor domains mentioned)], `competitors` = configured domains."""
    competitors = sorted(set(competitors))
    count = len(samples)
    # Without an eligible review the group's competitor set is unknown, so missing samples are reported first.
    reason = "no_eligible_samples" if not count else "no_configured_competitors" if not competitors else ""
    if reason:
        return {"method": SOV_METHOD, "available": False, "reason": reason, "eligible_samples": count,
            "mention_total": None, "brand": None, "competitors": {}, "split": None}
    present = [(bool(us), set(others) & set(competitors)) for us, others in samples]
    brand = sum(us for us, _ in present)
    per_competitor = {domain: sum(domain in others for _, others in present) for domain in competitors}
    total = brand + sum(per_competitor.values())
    buckets = {"only_project": 0, "project_with_competitors": 0, "competitors_only": 0, "no_configured_brand": 0}
    for us, others in present:
        buckets["only_project" if us and not others else "project_with_competitors" if us
            else "competitors_only" if others else "no_configured_brand"] += 1
    return {"method": SOV_METHOD, "available": True, "reason": "" if total else "no_brand_mentions",
        "eligible_samples": count, "mention_total": total, "brand": _rate(brand, total),
        "competitors": {domain: _rate(value, total) for domain, value in per_competitor.items()},
        "split": {bucket: _rate(value, count) for bucket, value in buckets.items()}}


def _exclusion(job, review):
    """The `sample_rates` eligibility: "" when the sample counts, else why it does not."""
    if job.status != JobStatus.SUCCEEDED or job.output.get("collection_eligible") is not True:
        return "failed_partial_cancelled_unknown_or_not_collected"
    if review is None or not review.evaluated:
        return "unevaluated"
    try:
        validate_review_snapshot(review)
    except (ValidationError, PermissionDenied):
        return "invalid_or_changed_evidence"
    if any(row["decision"] == "uncertain" for row in review.matches):
        return "uncertain_entity"
    return ""


def _mentions(review):
    """(project mentioned, configured competitor domains mentioned) from confirmed matches of one eligible review."""
    confirmed = [row for row in review.matches if row["decision"] == "confirmed"]
    competitors = set(review.context["competitor_domains"])
    return (any(row["kind"] in {"brand", "project_domain"} for row in confirmed),
            {row["entity"] for row in confirmed if row["kind"] in {"competitor", "competitor_domain"} and row["entity"] in competitors})


def _competitors_only(job):
    """Competitor domains of an eligible competitors-only sample, else None."""
    review = AIVisibilityAnswerReview.objects.filter(job=job).order_by("-revision").first()
    if _exclusion(job, review):
        return None
    mentioned, competitors = _mentions(review)
    return competitors if competitors and not mentioned else None


COMPETITORS_ONLY_METHOD = "visibility-competitors-only-topics-v1"
COMPETITORS_ONLY_LIMITS = {"jobs": 100, "prompts": 20, "sample_ids": 20}


def competitors_only_prompts(*, project, actor, prompt_set_id):
    """Prompts whose eligible reviewed answers named a configured competitor but not the project (topic sources)."""
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    row = project.visibility_prompt_sets.filter(pk=prompt_set_id).first() if type(prompt_set_id) is int else None
    if row is None:
        raise PermissionDenied
    jobs = list(JobRun.objects.filter(project=project, handler=HANDLER, input_snapshot__prompt_set_id=prompt_set_id)
                .order_by("-pk")[:COMPETITORS_ONLY_LIMITS["jobs"] + 1])
    prompts = {}
    for job in jobs[:COMPETITORS_ONLY_LIMITS["jobs"]]:
        review = AIVisibilityAnswerReview.objects.filter(job=job).order_by("-revision").first()
        if _exclusion(job, review):
            continue
        prompt = job.config_snapshot["visibility"]["prompt"]
        entry = prompts.setdefault(prompt["key"], {"prompt_key": prompt["key"], "prompt_kind": prompt["kind"],
            "prompt_text": prompt["text"], "eligible_samples": 0, "samples": []})
        entry["eligible_samples"] += 1
        mentioned, competitors = _mentions(review)
        if competitors and not mentioned:
            entry["samples"].append((job.pk, competitors))
    rows = sorted((entry for entry in prompts.values() if entry["samples"]),
                  key=lambda entry: (-len(entry["samples"]), entry["prompt_key"]))
    output = []
    for entry in rows[:COMPETITORS_ONLY_LIMITS["prompts"]]:
        samples = entry.pop("samples")
        kept = samples[:COMPETITORS_ONLY_LIMITS["sample_ids"]]
        # The domain union comes from the kept samples only, so a review can re-check it from `sample_ids`.
        output.append({**entry, "competitors_only_samples": len(samples), "sample_ids": [pk for pk, _ in kept],
            "competitor_domains": sorted(set().union(*(domains for _, domains in kept)))})
    return {"method": COMPETITORS_ONLY_METHOD, "project_id": project.pk, "prompt_set_id": row.pk,
        "set_id": str(row.set_id), "prompt_set_revision": row.revision, "label": row.label,
        "scope": "latest_100_sample_jobs_of_this_prompt_set_revision", "has_more": len(jobs) > COMPETITORS_ONLY_LIMITS["jobs"],
        "truncated_prompts": len(rows) > COMPETITORS_ONLY_LIMITS["prompts"],
        "prompts": output,
        "rule": "An eligible human-evaluated answer that confirmed a configured competitor but not the project; "
                "API text samples, not consumer visibility or rankings."}


def current_competitors_only_candidate(*, project, actor, candidate):
    """The candidate's own samples must still be eligible competitors-only answers of its prompt; newer samples never matter."""
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    ids = candidate.get("sample_ids")
    if (type(ids) is not list or not 1 <= len(ids) <= COMPETITORS_ONLY_LIMITS["sample_ids"]
            or any(type(value) is not int for value in ids) or len(set(ids)) != len(ids)):
        raise ValidationError("AI visibility candidate evidence is malformed.")
    jobs = {job.pk: job for job in JobRun.objects.filter(project=project, handler=HANDLER, pk__in=ids,
        input_snapshot__prompt_set_id=candidate.get("prompt_set_id"))}
    domains = set()
    for value in ids:
        job = jobs.get(value)
        found = None if job is None or job.config_snapshot["visibility"]["prompt"]["key"] != candidate.get("prompt_key") \
            else _competitors_only(job)
        if found is None:
            raise ValidationError("A sample behind this candidate is no longer an eligible competitors-only answer.")
        domains |= found
    if sorted(domains) != candidate.get("competitor_domains"):
        raise ValidationError("The competitors named in this candidate's samples changed.")
    return candidate


def sample_rates(*, project, actor, prompt_set_id):
    require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
    prompt_set = project.visibility_prompt_sets.filter(pk=prompt_set_id).first() if type(prompt_set_id) is int else None
    if prompt_set is None:
        raise PermissionDenied
    return prompt_set_rates(project, prompt_set)


def prompt_set_rates(project, prompt_set):
    """`sample_rates` without its role check, for a prompt set already known to belong to `project` (report widgets)."""
    from .visibility_classification_rates import NET_FORMULA, RATES_METHOD, RULES, group_classifications
    prompt_set_id = prompt_set.pk
    jobs = list(JobRun.objects.filter(project=project, handler=HANDLER, input_snapshot__prompt_set_id=prompt_set_id).order_by("-pk")[:101])
    groups = {}
    for job in jobs[:100]:
        review = AIVisibilityAnswerReview.objects.filter(job=job).order_by("-revision").first()
        entity_digest = sha256(json.dumps(review.context, sort_keys=True).encode()).hexdigest() if review else "unevaluated"
        key = (job.input_snapshot["model_id"], job.config_snapshot["model_revision"], job.input_snapshot["account_id"],
               job.output.get("returned_model"), entity_digest,
               json.dumps(job.schedule.input_snapshot["policy"], sort_keys=True) if job.schedule_id else "manual")
        group = groups.setdefault(key, {"requested_model": job.config_snapshot["model_identifier"], "model_revision": key[1],
            "account_id": key[2], "returned_model": key[3], "entity_context_sha256": key[4], "sample_ids": [],
            "repeat_policy": json.loads(key[5]) if job.schedule_id else None,
            "eligible_sample_ids": [], "prompt_mix": {"neutral": 0, "branded": 0}, "statuses": {}, "exclusions": {},
            "mention_numerator": 0, "competitor_numerators": {}, "separate_prompt_groups": {"neutral": [0, 0], "branded": [0, 0]},
            "sov_samples": {"neutral": [], "branded": []}, "sov_competitors": [], "members": []})
        group["sample_ids"].append(job.pk)
        group["statuses"][job.status] = group["statuses"].get(job.status, 0) + 1
        kind = job.config_snapshot["visibility"]["prompt"]["kind"]
        group["prompt_mix"][kind] += 1
        exclusion = _exclusion(job, review)
        group["members"].append((job, kind, not exclusion))
        if exclusion:
            group["exclusions"][exclusion] = group["exclusions"].get(exclusion, 0) + 1
            continue
        group["eligible_sample_ids"].append(job.pk)
        mentioned, mentioned_competitors = _mentions(review)
        group["mention_numerator"] += int(mentioned)
        group["separate_prompt_groups"][kind][0] += int(mentioned)
        group["separate_prompt_groups"][kind][1] += 1
        # One entity-context digest per group, so every eligible review here shares this competitor set.
        group["sov_competitors"] = review.context["competitor_domains"]
        for domain in set(review.context["competitor_domains"]):
            group["competitor_numerators"][domain] = group["competitor_numerators"].get(domain, 0) + int(domain in mentioned_competitors)
        group["sov_samples"][kind].append((mentioned, mentioned_competitors))
    classifications = group_classifications(project=project, prompt_set=prompt_set,
        groups=[(group["sov_competitors"], group.pop("members")) for group in groups.values()])
    output = []
    for group, classification in zip(groups.values(), classifications):
        group["classification"] = classification
        count = len(group["eligible_sample_ids"])
        group["mention_rate"] = _rate(group.pop("mention_numerator"), count)
        group["citation_rate"] = {**_rate(0, 0), "numerator": None, "reason": "no_citation_capable_samples"}
        group["neutral_branded_rates"] = {kind: _rate(*pair) for kind, pair in group.pop("separate_prompt_groups").items()}
        group["competitor_mention_rates"] = {domain: _rate(value, count) for domain, value in group.pop("competitor_numerators").items()}
        competitors = group.pop("sov_competitors")
        group["share_of_voice"] = {kind: share_of_voice(samples, competitors) for kind, samples in group.pop("sov_samples").items()}
        output.append(group)
    return {"method": METHOD, "project_id": project.pk, "prompt_set_id": prompt_set_id,
        "scope": "latest_100_sample_jobs_of_this_exact_methodology_revision", "has_more": len(jobs) > 100,
        "groups": output, "surface": "openai_responses_text", "mode": "text_only_no_tools",
        "share_of_voice_methodology": {"method": SOV_METHOD, "formula": SOV_FORMULA, "rules": list(SOV_RULES)},
        "classification_methodology": {"method": RATES_METHOD, "formula": NET_FORMULA, "rules": list(RULES)},
        "limitations": "Human-evaluated samples only; no consumer/global visibility, competitor market share or referral visits."}
