"""CI-13 C13.2b1: checked, person-approved AI names, multi-label intent and pillar/subpage roles for keyword clusters
(`keyword-cluster-review-v1`).

The only material a draft may use is `cluster_sources`: the cluster's market, hub and listed member keywords (never a
SERP URL, title or provider string). Code keeps a name of at most 80 characters without a link, address or
markup-like prefix (the report summary text rules), intents from the concrete `IntentClusterReview.Intent` values
(not `unknown`/`mixed`) in a fixed order, and role rows that cite a listed member once each, with at most one pillar;
everything else is refused and counted. A draft is bound to the cluster's whole membership (`members_sha256`, over
every member, not only the 50 listed) and shown beside the cluster only after an owner or admin approves its exact
fields and while that membership still matches (`review_joins`). The hub keyword stays the deterministic label.

Drafts come from C13.2b2's model job (`record_review`); C13.2b3 lists them and joins approved ones into the clusters.
"""
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .keyword_cluster_review_models import KeywordClusterReview, review_digest
from .keyword_clusters import MAX_MEMBERS_LISTED, MIN_SHARED_RANGE, find_cluster
from .models import IntentClusterReview
from .report_summary import _clean_sentence

METHOD = "keyword-cluster-review-v1"
LANGUAGES = ("en", "tr")
INTENTS = tuple(value for value in IntentClusterReview.Intent.values if value not in ("unknown", "mixed"))
ROLES = ("pillar", "subpage")
MAX_NAME = 80
MAX_INTENTS_RETURNED = 10
MAX_ROLES_RETURNED = 60  # role rows a draft may hand in; more is a malformed draft
DROP_REASONS = ("unknown_intent", "duplicate_intent", "unknown_keyword", "duplicate_keyword", "unknown_role",
                "second_pillar")
DECISIONS = {"approve": ("drafted", "approved"), "reject": ("drafted", "rejected"),
             "withdraw": ("approved", "withdrawn")}
SOURCE_KEYS = frozenset({"cluster_id", "members_sha256", "min_shared", "location_code", "language_code", "device",
                         "hub", "members", "members_total", "members_truncated", "observed_from", "observed_to"})


def cluster_sources(market, cluster, min_shared):
    """What a draft is made from and what the model is shown: keywords and the market only."""
    return {"cluster_id": cluster["cluster_id"], "members_sha256": cluster["members_sha256"], "min_shared": min_shared,
            "location_code": market[0], "language_code": market[1], "device": market[2],
            "hub": cluster["hub"]["keyword"], "members": [member["keyword"] for member in cluster["members"]],
            "members_total": cluster["size"], "members_truncated": cluster["members_truncated"],
            "observed_from": cluster["observed_from"], "observed_to": cluster["observed_to"]}


def _clean_name(value):
    text = _clean_sentence(value)
    return text if text is not None and len(text) <= MAX_NAME else None


def check_review(sources, output, language):
    """`(fields, dropped)`: the name, intents and role rows that passed every check and `{reason: count}` of the rest."""
    if language not in LANGUAGES:
        raise ValidationError("Choose English or Turkish for the cluster name.")
    if (type(output) is not dict or set(output) != {"name", "intents", "roles"}
            or type(output["intents"]) is not list or len(output["intents"]) > MAX_INTENTS_RETURNED
            or type(output["roles"]) is not list or len(output["roles"]) > MAX_ROLES_RETURNED
            or any(type(row) is not dict or set(row) != {"keyword", "role"} for row in output["roles"])):
        raise ValidationError("The cluster review has an unexpected shape.")
    name = _clean_name(output["name"])
    if name is None:
        raise ValidationError("The drafted cluster name was refused.")
    dropped = dict.fromkeys(DROP_REASONS, 0)
    chosen = set()
    for value in output["intents"]:
        if type(value) is not str or value not in INTENTS:
            dropped["unknown_intent"] += 1
        elif value in chosen:
            dropped["duplicate_intent"] += 1
        else:
            chosen.add(value)
    if not chosen:
        raise ValidationError("No drafted intent passed the checks.")
    members = {keyword.casefold(): (position, keyword) for position, keyword in enumerate(sources["members"])}
    roles, pillar = {}, False
    for row in output["roles"]:
        found = members.get(row["keyword"].strip().casefold()) if type(row["keyword"]) is str else None
        if found is None:
            dropped["unknown_keyword"] += 1
        elif row["role"] not in ROLES:
            dropped["unknown_role"] += 1
        elif found[0] in roles:
            dropped["duplicate_keyword"] += 1
        elif row["role"] == "pillar" and pillar:
            dropped["second_pillar"] += 1
        else:
            pillar = pillar or row["role"] == "pillar"
            roles[found[0]] = {"keyword": found[1], "role": row["role"]}
    fields = {"name": name, "intents": [value for value in INTENTS if value in chosen],
              "roles": [roles[position] for position in sorted(roles)]}
    return fields, {reason: count for reason, count in dropped.items() if count}


def _sources_valid(review):
    sources = review.sources
    return (type(sources) is dict and set(sources) == SOURCE_KEYS and sources["cluster_id"] == review.cluster_id
            and sources["members_sha256"] == review.members_sha256 and sources["min_shared"] == review.min_shared
            and type(sources["members"]) is list and 1 <= len(sources["members"]) <= MAX_MEMBERS_LISTED
            and all(type(keyword) is str and keyword for keyword in sources["members"])
            and len({keyword.casefold() for keyword in sources["members"]}) == len(sources["members"])
            and sources["members"][0] == sources["hub"])


def stored_fields_valid(review):
    """Stored fields pass every check unchanged against the stored sources (the model guard and every join ask this)."""
    try:
        if not _sources_valid(review):
            return False
        fields, dropped = check_review(review.sources, {"name": review.name, "intents": review.intents,
                                                        "roles": review.roles}, review.language)
    except (ValidationError, KeyError, TypeError, AttributeError):
        return False
    return not dropped and fields == {"name": review.name, "intents": review.intents, "roles": review.roles}


def review_joins(review, cluster, min_shared):
    """Only an approved review of this exact membership and shared-URL count with intact fields is shown."""
    return (review.state == KeywordClusterReview.State.APPROVED and review.cluster_id == cluster["cluster_id"]
            and review.members_sha256 == cluster["members_sha256"] and review.min_shared == min_shared
            and review.review_sha256 == review_digest(review.cluster_id, review.members_sha256, review.min_shared,
                                                      review.language, review.name, review.intents, review.roles)
            and stored_fields_valid(review))


def approved_reviews(project, clusters, min_shared):
    """{cluster_id: [approved review shown beside it]} for these listed clusters, from one query (C13.2b3); the hub
    keyword stays the cluster's label and the AI fields are labelled as AI-drafted."""
    by_id = {cluster["cluster_id"]: cluster for cluster in clusters}
    joined = {}
    rows = KeywordClusterReview.objects.filter(project=project, min_shared=min_shared, cluster_id__in=list(by_id),
                                               state=KeywordClusterReview.State.APPROVED).order_by("language", "pk")
    for review in rows:
        if review_joins(review, by_id[review.cluster_id], min_shared):
            joined.setdefault(review.cluster_id, []).append({
                "review_id": review.pk, "label": "ai_drafted", "state": review.state, "language": review.language,
                "name": review.name, "intents": review.intents, "roles": review.roles,
                "reviewed_at": review.reviewed_at.isoformat()})
    return joined


def current_sources(project, cluster_id, min_shared):
    """The sources of the project's current cluster with this id, or a ValidationError when it is gone."""
    if (type(cluster_id) is not str or len(cluster_id) != 16 or any(char not in "0123456789abcdef" for char in cluster_id)
            or type(min_shared) is not int or not MIN_SHARED_RANGE[0] <= min_shared <= MIN_SHARED_RANGE[1]):
        raise ValidationError("Choose a keyword cluster and a shared-URL count from 1 to 10.")
    found = find_cluster(project, cluster_id, min_shared)
    if found is None:
        raise ValidationError("This keyword cluster is not among the project's current clusters.")
    return cluster_sources(*found, min_shared)


def record_review(*, project, cluster_id, min_shared, language, output, sources=None):
    """Store one checked draft (C13.2b2's job hands the model's answer and the sources it showed); refused parts are
    only counted. A cluster whose keywords changed since the sources were read is refused."""
    current = current_sources(project, cluster_id, min_shared)
    if sources is not None and sources != current:
        raise ValidationError("The keyword cluster changed since the draft was requested.")
    fields, dropped = check_review(current, output, language)
    with transaction.atomic():
        if KeywordClusterReview.objects.filter(project=project, cluster_id=cluster_id, language=language,
                                               state__in=KeywordClusterReview.OPEN).exists():
            raise ValidationError("This cluster already has an open review in that language.")
        try:
            with transaction.atomic():
                return KeywordClusterReview.objects.create(
                    project=project, cluster_id=cluster_id, members_sha256=current["members_sha256"],
                    min_shared=min_shared, language=language, sources=current, dropped=dropped,
                    review_sha256=review_digest(cluster_id, current["members_sha256"], min_shared, language,
                                                fields["name"], fields["intents"], fields["roles"]), **fields)
        except IntegrityError:
            raise ValidationError("This cluster already has an open review in that language.") from None


def review_cluster(*, project, actor, review_id, decision, review_sha256):
    """An owner or admin approves or rejects the exact shown draft, or withdraws an approved review. Approval needs
    the cluster's membership to be unchanged; rejecting and withdrawing always work."""
    if (decision not in DECISIONS or type(review_id) is not int or review_id < 1
            or type(review_sha256) is not str or len(review_sha256) != 64):
        raise ValidationError("Review the cluster name as it was shown.")
    before, after = DECISIONS[decision]
    with transaction.atomic():
        project = Project.objects.select_for_update().get(pk=project.pk)
        require_project_action(project=project, user=actor, action=Action.APPROVE)
        review = KeywordClusterReview.objects.select_for_update().filter(pk=review_id, project=project).first()
        if review is None:
            raise PermissionDenied
        if review.review_sha256 != review_sha256:
            raise ValidationError("The cluster review changed since it was shown; reload it.")
        if review.state == after:
            return review  # the same decision again (a double click) changes nothing
        if review.state != before:
            raise ValidationError("This cluster review was already reviewed.")
        if decision == "approve":
            found = find_cluster(project, review.cluster_id, review.min_shared)
            if found is None or found[1]["members_sha256"] != review.members_sha256:
                raise ValidationError("The cluster's keywords changed since this draft; draft it again.")
        now = timezone.now()
        if decision == "withdraw":
            review.withdrawn_by, review.withdrawn_at = actor, now
        else:
            review.reviewed_by, review.reviewed_at = actor, now
        review.state = after
        review.save()
        return review
