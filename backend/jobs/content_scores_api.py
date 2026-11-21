"""Read-only sub-scores for one saved content revision (C20.1b). No storage, fetch, provider, AI or ranking claim."""
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_http_methods

from integrations.oauth import _verified
from tenancy.services import Action, require_project_action
from .ai_text_api import _project
from .authority import research_authority_source
from .content_scores import (ATESMAN, FLESCH, MAX_COVERAGE_TERMS, META_RANGE, METHOD, MIN_READABILITY_WORDS,
                             TITLE_RANGE, content_subscores)
from .models import ContentRevision
from .research_api import _result

METHODOLOGY = {
    "method": METHOD,
    "combined_score": "none_each_result_stands_alone",
    "ranking": "heuristic_checks_no_ranking_guarantee",
    "readability": {"en": FLESCH["formula"], "tr": ATESMAN["formula"], "clamp": "0-100",
                    "minimum_words": MIN_READABILITY_WORDS, "syllables": "rule_based_estimate"},
    "title_meta": {"title_characters": f"{TITLE_RANGE[0]}-{TITLE_RANGE[1]}",
                   "meta_characters": f"{META_RANGE[0]}-{META_RANGE[1]}",
                   "ranges": "display_guidelines_not_limits", "topic_words": "research_topic_words_tr_by_five_letter_stem"},
    "images": "markdown_and_html_images_without_or_with_empty_alt_no_images_is_not_a_failure",
    "topic_coverage": {"terms": f"up_to_{MAX_COVERAGE_TERMS}_recurring_words_of_4_plus_letters_without_stop_words",
                       "sources": "research_job_collected_public_page_excerpts_not_full_pages_not_necessarily_competitors",
                       "access": "excerpts_read_through_the_private_source_readback_managers_only"},
}


def _language(value):
    """Primary language subtag of the research language (`tr-TR` scores as `tr`)."""
    return value.split("-", 1)[0].lower() if type(value) is str else ""


def _excerpts(project, actor, research):
    """Collected excerpts through the existing private readback; (None, state) when they cannot be read."""
    output = research.output if type(research.output) is dict else {}
    sources = output.get("sources") if type(output.get("sources")) is list else []
    indexes = [row["index"] for row in sources
               if type(row) is dict and row.get("state") == "collected" and type(row.get("index")) is int]
    try:
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        if not _verified(actor):
            raise PermissionDenied
    except PermissionDenied:
        return None, "source_access_requires_manager"
    excerpts = []
    try:
        for index in indexes:
            excerpts.append(research_authority_source(project=project, actor=actor, research_job_id=research.pk,
                                                      source_index=index)["excerpt"])
    except (PermissionDenied, ValidationError, KeyError, TypeError, ValueError):
        # The research author's role or the source configuration changed, or the stored evidence no longer matches.
        return None, "sources_changed_or_unavailable"
    return excerpts, "read"


@require_http_methods(["GET"])
def project_content_scores(request, organization_id, project_id, revision_id):
    if not request.user.is_authenticated or not request.user.is_active:
        return _result({"message": "Authentication required."}, HTTPStatus.UNAUTHORIZED)
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _result({"message": "Content unavailable."}, HTTPStatus.FORBIDDEN)
    if request.GET:
        return _result({"message": "Scores take no query parameters."}, HTTPStatus.BAD_REQUEST)
    row = ContentRevision.objects.filter(pk=revision_id, project=project).select_related("brief__research_job").first()
    if row is None:
        return _result({"message": "Content unavailable."}, HTTPStatus.NOT_FOUND)
    research = row.brief.research_job
    snapshot = research.input_snapshot if type(research.input_snapshot) is dict else {}
    language = _language(snapshot.get("language"))
    topic = snapshot.get("topic") if type(snapshot.get("topic")) is str else ""
    excerpts, source_access = _excerpts(project, request.user, research)
    scores = content_subscores(title=row.title, body=row.body, meta_description=row.meta_description,
                               language=language, topic=topic, source_excerpts=excerpts or ())
    if excerpts is None:
        scores["topic_coverage"] = {"id": "topic_coverage", "language": language, "state": source_access,
                                    "value": None, "terms": []}
    latest = not ContentRevision.objects.filter(project=project, item_id=row.item_id, revision__gt=row.revision).exists()
    return _result({"project_id": project.pk,
        "revision": {"id": row.pk, "item_id": row.item_id, "revision": row.revision, "state": row.state, "kind": row.kind,
                     "title": row.title, "created_at": row.created_at.isoformat(), "is_latest": latest},
        "brief_id": row.brief_id, "research_job_id": research.pk, "topic": topic,
        "research_language": snapshot.get("language"), "language": language,
        "source_access": source_access, "scores": scores, "methodology": METHODOLOGY,
        "storage": "computed_on_read_not_stored"})
