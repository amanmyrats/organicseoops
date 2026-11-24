"""CI-10 report builder widgets (`project-report-widgets-v1`): each widget is a frozen, dated read of one stored
project source with its own evidence label, method and limitations. Pure functions over stored rows; no model,
no provider call and no AI. A report document (C10.1b) stores these payloads unchanged."""
from collections import Counter

from django.core.exceptions import ValidationError
from django.db.models import Q

from .models import SiteHealthSnapshot
from .site_health import METHOD_VERSION as SITE_HEALTH_METHOD, active_suppressions, effective_health

SEARCH_CONSOLE_METHOD = "gsc-performance-summary-v1"  # integrations.search_console_performance.METHOD
WIDGETS_METHOD = "project-report-widgets-v1"
MAX_ISSUE_ROWS = 10
WIDGET_KEYS = {"kind", "method", "as_of", "evidence_label", "source", "data", "limitations"}

SITE_HEALTH_LIMITATIONS = (
    "Score from facts one crawl stored; it is not a ranking factor and not a promise of traffic.",
    "A partial crawl or a check that did not run is shown as such, never as a clean result.",
    "Issues you suppressed are excluded; the stored score at build time is shown beside the adjusted one.",
)


def site_health_widget(snapshot, suppressed=()):
    """Site health score, areas and the most affected issue types of one stored snapshot, as of its crawl."""
    result = effective_health(snapshot, suppressed)
    completed = snapshot.crawl_run.completed_at
    as_of = (completed or snapshot.created_at)
    issues = [{"issue_type": row["issue_type"], "area": row["area"], "severity": row["severity"],
               "affected_urls": row["affected_urls"], "active_urls": row["active_urls"]}
              for row in result["issues"] if not row["type_suppressed"] and row["active_urls"] > 0]
    return {"kind": "site_health", "method": WIDGETS_METHOD + "/site_health/" + SITE_HEALTH_METHOD,
            "as_of": as_of.date().isoformat() if as_of else None,
            "evidence_label": "crawl_stored_facts_deterministic_check_not_ranking_proof",
            "source": {"site_health_snapshot_id": snapshot.pk, "crawl_run_id": snapshot.crawl_run_id,
                       "method_version": snapshot.method_version},
            "data": {"score": result["score"], "band": result["band"], "stored_score": snapshot.score,
                     "stored_band": snapshot.band, "score_exact": result["exact"],
                     "coverage_state": snapshot.coverage.get("state"),
                     "pages_evaluated": result["pages_evaluated"],
                     "areas": {name: {"state": area["state"], "score": area["score"], "band": area["band"]}
                               for name, area in result["areas"].items()},
                     "issues": issues[:MAX_ISSUE_ROWS], "issues_total": len(issues),
                     "suppressions_applied": len(result["suppressed"])},
            "limitations": list(SITE_HEALTH_LIMITATIONS)}


def load_site_health_widget(project, source_id):
    """The widget for one snapshot of this project under its current suppressions; a foreign or unknown id fails."""
    snapshot = (SiteHealthSnapshot.objects.select_related("crawl_run")
                .filter(project=project, pk=source_id).first()
                if type(source_id) is int and source_id > 0 else None)
    if snapshot is None:
        raise ValidationError("Choose a site health snapshot of this project.")
    return site_health_widget(snapshot, active_suppressions(project))


SEARCH_CONSOLE_WINDOW = 28
MAX_TOP_ROWS = 5
MAX_KEY_CHARS = 200
SEARCH_CONSOLE_LIMITATIONS = (
    "Numbers are Search Console's own stored daily totals as the provider reported them, not a ranking or traffic promise.",
    "A day without a stored report is unknown, never zero; the change is shown only when both windows are fully covered.",
    "Top queries and pages come from one stored top-rows report each, not from every row; page rows follow the project scope.",
)


def _top_rows(block):
    """At most five rows of one stored top-rows report; keys are untrusted text, cut to a bounded length."""
    if not block:
        return None
    return {"source": block["source"], "start": block["start"], "end": block["end"],
            "rows": [{"key": str(row["key"])[:MAX_KEY_CHARS], "clicks": row["clicks"],
                      "impressions": row["impressions"], "position": row.get("position")}
                     for row in block["rows"][:MAX_TOP_ROWS]]}


def search_console_widget(summary):
    """Search Console summary of one stored source (`performance_summary`, 28 days), as of its last stored day."""
    current, previous = summary["current"], summary["previous"]
    change = None
    if previous is not None:
        change = {"clicks": current["clicks"] - previous["clicks"],
                  "impressions": current["impressions"] - previous["impressions"]}
    return {"kind": "search_console_summary", "method": WIDGETS_METHOD + "/search_console_summary/" + SEARCH_CONSOLE_METHOD,
            "as_of": summary["end"],
            "evidence_label": "search_console_stored_provider_totals_top_rows_only",
            "source": {"connection_id": summary["connection_id"], "property": summary["property"]},
            "data": {"window_days": summary["window_days"], "observed_days": current["observed_days"],
                     "clicks": current["clicks"], "impressions": current["impressions"], "ctr": current["ctr"],
                     "position": current["position"], "previous": previous, "change": change,
                     "top_queries": _top_rows(summary["top_queries"]), "top_pages": _top_rows(summary["top_pages"]),
                     "scope_state": summary["scope"]["state"], "scope_applied": summary["scope"]["applied"],
                     "coverage": summary["coverage"], "missing_days": summary["missing_days"]},
            "limitations": list(SEARCH_CONSOLE_LIMITATIONS)}


def load_search_console_widget(project, source_id):
    """The widget for one Search Console source of this project; another project's or a non-GSC id fails."""
    from integrations.models import IntegrationConnection
    from integrations.search_console_performance import performance_summary

    connection = (IntegrationConnection.objects.filter(project=project, pk=source_id, provider="google_search_console").first()
                  if type(source_id) is int and source_id > 0 else None)
    if connection is None:
        raise ValidationError("Choose a Search Console source of this project.")
    summary = performance_summary(project=project, connection=connection, window=SEARCH_CONSOLE_WINDOW)
    if summary["end"] is None:
        raise ValidationError("This source has no stored daily Search Console totals yet.")
    return search_console_widget(summary)


RANK_METHOD = "rank-metrics-v1"  # jobs.rank_metrics.METHOD
RANK_LIMITATIONS = (
    "Positions are the sampled rank group of each tracked keyword's latest stored SERP observation, top 10 only; "
    "a keyword outside the returned top 10 is counted separately, never given a position.",
    "Visibility is a model from the operator-entered CTR table, not clicks; share of voice uses provider volume "
    "estimates among the configured competitors only. Either one is absent with its reason when its inputs are missing.",
    "Movement compares a keyword with its own previous observed period; gaps are not filled. The widget covers all "
    "tracked keywords of the project (no tag or device filter).",
)


def rank_overview_widget(project_id, metrics):
    """Rank overview of one project's tracked keywords from `rank_metrics.project_metrics`, as of the newest sample."""
    summary = metrics["summary"]
    visibility, voice = summary["visibility"], summary["share_of_voice"]
    return {"kind": "rank_overview", "method": WIDGETS_METHOD + "/rank_overview/" + RANK_METHOD,
            "as_of": summary["latest_observed_at"][:10] if summary["latest_observed_at"] else None,
            "evidence_label": "sampled_serp_rank_top_10_deterministic_not_traffic",
            "source": {"project_id": project_id},
            "data": {"keywords_total": summary["keywords_total"], "keywords_observed": summary["keywords_observed"],
                     "keywords_not_yet_observed": summary["keywords_not_yet_observed"],
                     "average_position": summary["average_position"], "collected_depth": summary["collected_depth"],
                     "buckets": summary["buckets"], "movement": summary["movement"],
                     "cannibalization": summary["cannibalization"],
                     "visibility": {key: visibility[key] for key in ("method", "value_pct", "reason", "keywords_observed",
                                                                     "keywords_in_top_10", "keywords_not_in_top_10")},
                     "share_of_voice": {key: voice[key] for key in ("method", "reason", "domains", "competitors",
                                                                    "keywords_observed", "keywords_with_volume",
                                                                    "keywords_without_volume", "volume_source")}},
            "limitations": list(RANK_LIMITATIONS)}


def load_rank_overview_widget(project, source_id):
    """The rank overview of this project (its own id is the only valid source); another project's id fails."""
    from .rank_metrics import project_metrics

    if type(source_id) is not int or source_id != project.pk:
        raise ValidationError("Choose this project as the rank overview source.")
    metrics = project_metrics(project)
    if metrics["summary"]["keywords_observed"] == 0:
        raise ValidationError("This project has no stored rank observations yet.")
    return rank_overview_widget(project.pk, metrics)


AI_VISIBILITY_METHOD = "visibility-entities-v1"  # jobs.visibility_entities.METHOD
MAX_AI_GROUPS = 10
MAX_LABEL_CHARS = 200
AI_VISIBILITY_LIMITATIONS = (
    "Human-evaluated API text samples of one prompt set: not consumer or global AI visibility, not rankings and not "
    "referral visits. Each rate shows its numerator and denominator; a rate with no eligible sample is absent, never 0%.",
    "These samples use no web search, so no answer can carry a citation: the citation rate is unavailable "
    "(no_citation_capable_samples), never 0%.",
    "Share of voice is the share of mentions among the configured brands in sampled answers, not market share. "
    "Like-for-like groups (model, revision, entity context, repeat policy) are never summed and neutral and branded prompts are never blended.",
    "Only the newest 100 sample jobs of the prompt set's exact revision are read; a group list longer than "
    f"{MAX_AI_GROUPS} is cut and says so.",
)


def _ai_group(group):
    """One like-for-like group's counts and rates; sample ids, accounts and entity digests are not frozen."""
    return {"requested_model": group["requested_model"], "model_revision": group["model_revision"],
            "returned_model": group["returned_model"], "repeated": group["repeat_policy"] is not None,
            "samples": len(group["sample_ids"]), "eligible_samples": len(group["eligible_sample_ids"]),
            "statuses": group["statuses"], "exclusions": group["exclusions"], "prompt_mix": group["prompt_mix"],
            "mention_rate": group["mention_rate"], "neutral_branded_rates": group["neutral_branded_rates"],
            "competitor_mention_rates": group["competitor_mention_rates"], "citation_rate": group["citation_rate"],
            "share_of_voice": group["share_of_voice"]}


def ai_visibility_widget(prompt_set, rates, as_of):
    """AI visibility rates of one prompt set from `visibility_entities.prompt_set_rates`, as of its newest sample."""
    groups = rates["groups"]
    return {"kind": "ai_visibility", "method": WIDGETS_METHOD + "/ai_visibility/" + AI_VISIBILITY_METHOD,
            "as_of": as_of.date().isoformat() if as_of else None,
            "evidence_label": "human_reviewed_api_text_samples_not_consumer_visibility",
            "source": {"prompt_set_id": prompt_set.pk, "set_id": str(prompt_set.set_id), "revision": prompt_set.revision,
                       "label": str(prompt_set.label)[:MAX_LABEL_CHARS]},
            "data": {"surface": rates["surface"], "mode": rates["mode"], "scope": rates["scope"],
                     "has_more": rates["has_more"], "groups_total": len(groups),
                     "groups": [_ai_group(group) for group in groups[:MAX_AI_GROUPS]]},
            "limitations": list(AI_VISIBILITY_LIMITATIONS)}


def load_ai_visibility_widget(project, source_id):
    """The AI visibility widget of one prompt set of this project; another project's or a malformed id fails."""
    from .models import JobRun
    from .visibility_entities import prompt_set_rates

    prompt_set = (project.visibility_prompt_sets.filter(pk=source_id).first()
                  if type(source_id) is int and source_id > 0 else None)
    if prompt_set is None:
        raise ValidationError("Choose an AI visibility prompt set of this project.")
    rates = prompt_set_rates(project, prompt_set)
    if not rates["groups"]:
        raise ValidationError("This prompt set has no stored samples yet.")
    sample_ids = [pk for group in rates["groups"] for pk in group["sample_ids"]]
    as_of = max(JobRun.objects.filter(project=project, pk__in=sample_ids).values_list("created_at", flat=True))
    return ai_visibility_widget(prompt_set, rates, as_of)


BACKLINK_METHOD = "dataforseo-backlink-host-sample-v1"  # jobs.backlink_index.METHOD
MAX_BACKLINK_HOSTS = 5
BACKLINK_LIMITATIONS = (
    "A provider index sample: at most the first 20 records in last-seen order, one link per referring page. It is "
    "not a complete backlink profile and not an authority or quality score.",
    "New, lost, broken and dofollow are the provider's own flags at its index crawl dates, never independent link or "
    "HTTP verification. Absence from a sample never proves a link is lost.",
    "The provider total and the excluded-record counts describe the whole target; when a page scope applies only "
    "the sample rows, hosts and link kinds are filtered by their target URL.",
    f"Only the {MAX_BACKLINK_HOSTS} referring hosts with the most sampled rows are listed, and no page URLs or anchor texts are frozen.",
)


def backlink_sample_widget(job, output, scope):
    """One stored backlink index sample as counts only; `scope` is the read-time scope block or None."""
    rows = output["rows"]
    hosts = Counter(row["referring_host"] for row in rows)
    flags = {name: sum(row.get("provider_" + name) is True for row in rows) for name in ("is_new", "is_lost", "is_broken")}
    dofollow = {"dofollow": sum(row.get("provider_dofollow") is True for row in rows),
                "nofollow": sum(row.get("provider_dofollow") is False for row in rows),
                "not_reported": sum(row.get("provider_dofollow") is None for row in rows)}
    collected = output.get("collected_at")
    data = {"scope": job.input_snapshot["scope"], "hostname": output["target_source"]["hostname"],
            "collected_at": collected, "retained_rows": len(rows), "referring_hosts_total": len(hosts),
            "top_referring_hosts": [{"hostname": host[:MAX_KEY_CHARS], "retained_rows": amount}
                                    for host, amount in sorted(hosts.items(), key=lambda item: (-item[1], item[0]))[:MAX_BACKLINK_HOSTS]],
            "link_kinds": dict(sorted(Counter(row.get("link_kind") for row in rows if row.get("link_kind")).items())),
            "provider_flags": flags, "provider_dofollow": dofollow,
            "provider_reported_total": output.get("provider_reported_total"),
            "provider_rows_returned": output.get("provider_rows_returned"),
            "excluded_records": output.get("excluded_records"), "has_more": output.get("has_more"),
            "scope_applied": scope is not None and scope.get("applied") is True,
            "rows_outside_scope": scope.get("rows_outside_scope", 0) if scope else 0}
    return {"kind": "backlink_sample", "method": WIDGETS_METHOD + "/backlink_sample/" + BACKLINK_METHOD,
            "as_of": collected[:10] if type(collected) is str else None,
            "evidence_label": "provider_index_sample_first20_not_complete_profile",
            "source": {"job_id": job.pk, "scope": job.input_snapshot["scope"], "hostname": data["hostname"]},
            "data": data, "limitations": list(BACKLINK_LIMITATIONS)}


def load_backlink_sample_widget(project, source_id):
    """The widget of one succeeded, uncancelled backlink snapshot of this project whose source is still current."""
    from tenancy.project_scope import SourceScope
    from .backlink_compare import _sample
    from .backlink_index import HANDLER, scope_block, scoped_sample
    from .models import JobRun, JobStatus

    job = (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                 status=JobStatus.SUCCEEDED, cancellation__isnull=True, pk=source_id)
           .select_related("project__organization", "actor").first()
           if type(source_id) is int and source_id > 0 else None)
    output = _sample(job) if job is not None else None
    if output is None:
        raise ValidationError("Choose a stored backlink snapshot of this project.")
    source = SourceScope(project)
    output = scoped_sample(job, output, source)
    return backlink_sample_widget(job, output, scope_block(job, source))


CRAWL_CHANGES_METHOD = "crawl-pages-compare-v1"  # jobs.crawl_pages_compare.METHOD
CRAWL_CHANGES_LIMITATIONS = (
    "Counts of in-scope pages found, or no longer found, as pages by two stored crawls of this project; the list of "
    "URLs is not frozen. It is not proof of rankings or traffic.",
    "Lost means the crawl no longer found the page, never that it was deleted. A partial crawl, a crawl with other "
    "seed URLs or an unknown answer (5xx, 429, 403) only moves a page to entered/left the crawled set.",
    "The earlier crawl is the project's previous completed crawl at build time.",
)


def _crawl_side(summary):
    return {key: summary[key] for key in ("crawl_run_id", "coverage_state", "pages_attempted", "page_limit")} | {
        "crawl_completed_at": summary["crawl_completed_at"][:10]}


def crawl_changes_widget(result):
    """Page membership change counts of two stored crawls from `crawl_pages_compare.crawl_pages_compare`, counts only."""
    base, target = result["base"], result["target"]
    return {"kind": "crawl_changes", "method": WIDGETS_METHOD + "/crawl_changes/" + CRAWL_CHANGES_METHOD,
            "as_of": target["crawl_completed_at"][:10],
            "evidence_label": "crawl_stored_facts_two_crawl_compare_not_ranking_proof",
            "source": {"crawl_run_id": target["crawl_run_id"], "base_crawl_run_id": base["crawl_run_id"]},
            "data": {"counts": dict(result["counts"]), "seeds_match": result["seeds_match"],
                     "target": _crawl_side(target), "base": _crawl_side(base)},
            "limitations": list(CRAWL_CHANGES_LIMITATIONS)}


def load_crawl_changes_widget(project, source_id):
    """The changes of one completed crawl of this project against its previous completed crawl; both must exist."""
    from .crawl_pages_compare import _eligible, crawl_pages_compare

    eligible = _eligible(project)
    target = eligible.filter(pk=source_id).first() if type(source_id) is int and source_id > 0 else None
    if target is None:
        raise ValidationError("Choose a completed crawl of this project.")
    base = (eligible.filter(Q(completed_at__lt=target.completed_at) | Q(completed_at=target.completed_at, pk__lt=target.pk))
            .order_by("-completed_at", "-pk").first())
    if base is None:
        raise ValidationError("This crawl has no earlier completed crawl to compare with.")
    return crawl_changes_widget(crawl_pages_compare(project, base, target))


WIDGETS = {"site_health": load_site_health_widget, "search_console_summary": load_search_console_widget,
           "rank_overview": load_rank_overview_widget, "ai_visibility": load_ai_visibility_widget,
           "backlink_sample": load_backlink_sample_widget, "crawl_changes": load_crawl_changes_widget}
SOURCE_ID_KEYS = {"site_health": "site_health_snapshot_id",  # kind -> the `source` key holding the loader's id
                  "search_console_summary": "connection_id", "rank_overview": "project_id",
                  "ai_visibility": "prompt_set_id", "backlink_sample": "job_id", "crawl_changes": "crawl_run_id"}


def source_id_of(widget):
    """The id a stored widget was built from, in the form `build_widget` takes."""
    return widget["source"][SOURCE_ID_KEYS[widget["kind"]]]


def build_widget(project, kind, source_id):
    """Build one widget payload for `project`; unknown kinds and sources of other projects are rejected."""
    loader = WIDGETS.get(kind)
    if loader is None:
        raise ValidationError("Choose a known report widget.")
    widget = loader(project, source_id)
    if set(widget) != WIDGET_KEYS or widget["kind"] != kind:
        raise ValidationError("Report widget has an unexpected shape.")
    return widget
