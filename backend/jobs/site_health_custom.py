"""CI-01 C01.5b custom issues: a manager's saved filters over a crawl's stored page facts.

Custom issues are listed per crawl, never scored in v1, and kept out of `site_health.CRAWL_ISSUES`, suppressions and
compare. They are evaluated at read time over `CrawlPageSnapshot` rows of the crawl, limited to the URLs that crawl's
stored site health snapshot evaluated, so a definition also applies to older crawls. The filter grammar is a fixed
allowlist (no regex): every condition must match.
"""
from django.core.exceptions import ValidationError
from django.db import transaction

from tenancy.models import Project
from tenancy.services import Action, require_project_action

from .models import CrawlPageSnapshot, SiteHealthCustomIssue
from .site_health import ERROR, MAX_URLS_PER_ISSUE, NOTICE, WARNING, segment_matcher

MAX_CUSTOM_ISSUES = 20
MAX_CONDITIONS = 10
MAX_NAME_LENGTH = 80
MAX_TEXT_VALUE = 200
MAX_NUMBER_VALUE = 1_000_000
SEVERITIES = (ERROR, WARNING, NOTICE)

# Stored page facts are capped by the crawler (title 500, description 1000 characters, 1000 links, 20 JSON-LD
# blocks), so length and count filters saturate at those caps.
TEXT_FIELDS = ("url", "title", "meta_description", "canonical_url", "meta_robots")
NUMBER_FIELDS = ("status_code", "title_length", "meta_description_length", "h1_count", "internal_link_count",
                 "external_link_count", "structured_data_count", "structured_data_error_count", "redirect_count",
                 "hreflang_count")
TEXT_OPERATORS = ("contains", "not_contains", "equals", "is_empty", "not_empty")
NUMBER_OPERATORS = ("eq", "ne", "gt", "gte", "lt", "lte")
VALUELESS = ("is_empty", "not_empty")


class CustomIssueConflict(ValidationError):
    pass


def grammar():
    """The filter allowlist and limits, served to the editor so it never hand-copies them."""
    return {"text_fields": list(TEXT_FIELDS), "number_fields": list(NUMBER_FIELDS),
            "text_operators": list(TEXT_OPERATORS), "number_operators": list(NUMBER_OPERATORS),
            "valueless_operators": list(VALUELESS), "severities": list(SEVERITIES),
            "max_conditions": MAX_CONDITIONS, "max_text_length": MAX_TEXT_VALUE, "max_number": MAX_NUMBER_VALUE,
            "max_name_length": MAX_NAME_LENGTH}


def normalize_conditions(value):
    """1–10 {field, operator, value} conditions from the allowlist, with strict types; raises ValidationError."""
    if type(value) is not list or not 1 <= len(value) <= MAX_CONDITIONS:
        raise ValidationError("Choose 1 to 10 conditions.")
    result = []
    for item in value:
        if type(item) is not dict or not {"field", "operator"} <= set(item) <= {"field", "operator", "value"}:
            raise ValidationError("Each condition needs a field and an operator.")
        field, operator = item["field"], item["operator"]
        if field in TEXT_FIELDS and operator in VALUELESS:
            if item.get("value") is not None:
                raise ValidationError("This operator takes no value.")
            result.append({"field": field, "operator": operator, "value": None})
        elif field in TEXT_FIELDS and operator in TEXT_OPERATORS:
            text = item.get("value")
            if type(text) is not str or not text.strip() or len(text) > MAX_TEXT_VALUE:
                raise ValidationError("Enter text of up to 200 characters.")
            result.append({"field": field, "operator": operator, "value": text})
        elif field in NUMBER_FIELDS and operator in NUMBER_OPERATORS:
            number = item.get("value")
            if type(number) is not int or not 0 <= number <= MAX_NUMBER_VALUE:
                raise ValidationError("Enter a whole number from 0 to 1,000,000.")
            result.append({"field": field, "operator": operator, "value": number})
        else:
            raise ValidationError("Choose a supported field and operator.")
    return result


def _count(value, predicate=lambda item: True):
    return sum(1 for item in value if predicate(item)) if isinstance(value, list) else 0


def page_facts(page):
    """The filterable facts of one stored crawl page (pure; tolerant of malformed stored JSON)."""
    title, description = page.title or "", page.meta_description or ""
    robots = page.robots_directives if isinstance(page.robots_directives, list) else []
    return {
        "url": page.final_url or page.requested_url,
        "title": title, "meta_description": description, "canonical_url": page.canonical_url or "",
        "meta_robots": ", ".join(item["content"] for item in robots
                                 if isinstance(item, dict) and type(item.get("content")) is str),
        "status_code": page.status_code,
        "title_length": len(title), "meta_description_length": len(description),
        "h1_count": _count(page.headings, lambda item: isinstance(item, dict) and item.get("level") == "h1"),
        "internal_link_count": _count(page.links, lambda item: isinstance(item, dict) and item.get("internal") is True),
        "external_link_count": _count(page.links, lambda item: isinstance(item, dict) and item.get("internal") is False),
        "structured_data_count": _count(page.structured_data),
        "structured_data_error_count": _count(page.structured_data_errors),
        "redirect_count": _count(page.redirect_chain),
        "hreflang_count": _count(page.hreflang),
    }


def matches(conditions, facts):
    """True when every (already normalized) condition holds for the page facts. Text compares case-insensitively."""
    for condition in conditions:
        operator, expected, actual = condition["operator"], condition["value"], facts.get(condition["field"])
        if condition["field"] in TEXT_FIELDS:
            actual = (actual or "").casefold()
            expected = expected.casefold() if expected is not None else None
            held = {"contains": lambda: expected in actual, "not_contains": lambda: expected not in actual,
                    "equals": lambda: actual == expected, "is_empty": lambda: not actual.strip(),
                    "not_empty": lambda: bool(actual.strip())}[operator]()
        else:
            if actual is None:
                return False
            held = {"eq": actual == expected, "ne": actual != expected, "gt": actual > expected,
                    "gte": actual >= expected, "lt": actual < expected, "lte": actual <= expected}[operator]
        if not held:
            return False
    return True


def crawl_page_facts(project, snapshots):
    """{crawl_run_id: {evaluated url: facts}} for stored snapshots of one project, in one query.

    Only URLs the snapshot evaluated are kept (`coverage.evaluated_urls`), using the per-page rule of
    `findings.evaluated_page_url` without re-reading the project's current scope; the lowest page id wins a URL.
    """
    evaluated = {item.crawl_run_id: set(item.coverage.get("evaluated_urls", [])) for item in snapshots}
    if any(item.project_id != project.pk for item in snapshots):
        raise ValidationError("Custom issues stay within one project.")
    facts = {crawl_run_id: {} for crawl_run_id in evaluated}
    pages = (CrawlPageSnapshot.objects.filter(project=project, crawl_run_id__in=list(evaluated))
             .only("id", "crawl_run_id", "requested_url", "final_url", "status_code", "error_category",
                   "reused_from_id", "title", "meta_description", "canonical_url", "robots_directives", "headings",
                   "links", "structured_data", "structured_data_errors", "redirect_chain", "hreflang")
             .order_by("pk"))
    for page in pages:
        url = page.final_url or page.requested_url
        if (url not in evaluated[page.crawl_run_id] or page.error_category or page.reused_from_id
                or page.status_code in {None, 304}):
            continue
        facts[page.crawl_run_id].setdefault(url, page_facts(page))
    return facts


def custom_issue_rows(items, history, facts, segment=None):
    """Rows for the site health detail: one per custom issue over `history` (oldest→newest, ending with the shown
    snapshot) and `facts` from `crawl_page_facts`.

    Per row: affected URLs in the shown crawl, `history` (affected count per snapshot; None where that crawl had no
    evaluated page in the segment), `change` vs the previous snapshot (fixed only if the shown crawl evaluated that
    URL, otherwise not re-evaluated; None without a previous snapshot), never a score. A stored definition that no
    longer validates reads `state: "invalid"` with no counts.
    """
    match = segment_matcher(segment)
    pages = [{url: value for url, value in facts.get(item.crawl_run_id, {}).items() if match(url)} for item in history]
    rows = []
    for item in items:
        row = {"custom_issue_id": item.pk, "name": item.name, "severity": item.severity, "scored": False}
        try:
            conditions = normalize_conditions(item.conditions)
        except ValidationError:
            rows.append({**row, "state": "invalid", "conditions": None, "affected_urls": None, "urls": [],
                         "urls_truncated": False, "history": [None for _ in history], "change": None})
            continue
        hits = [sorted(url for url, value in crawl.items() if matches(conditions, value)) for crawl in pages]
        current = hits[-1] if hits else []
        change = None
        if len(history) > 1 and pages[-2]:
            before, after = set(hits[-2]), set(current)
            gone = before - after
            change = {"new": len(after - before), "fixed": sum(1 for url in gone if url in pages[-1]),
                      "not_reevaluated": sum(1 for url in gone if url not in pages[-1]),
                      "persisting": len(before & after), "exact": True}
        rows.append({**row, "state": "evaluated" if pages and pages[-1] else "no_evaluated_pages",
                     "conditions": conditions,
                     "affected_urls": len(current) if pages and pages[-1] else None,
                     "urls": current[:MAX_URLS_PER_ISSUE], "urls_truncated": len(current) > MAX_URLS_PER_ISSUE,
                     "history": [len(hit) if crawl else None for hit, crawl in zip(hits, pages)], "change": change})
    return rows


def custom_issue_summary(item, viewer):
    """Who created it is shown relative to the viewer; member emails and user ids are not exposed."""
    return {"custom_issue_id": item.pk, "name": item.name, "severity": item.severity, "conditions": item.conditions,
            "scored": False,
            "created_by": None if item.created_by_id is None else "you" if item.created_by_id == viewer.pk
            else "another_member", "created_at": item.created_at.isoformat()}


def create_custom_issue(*, project, actor, name, severity, conditions):
    """Save a manager's custom issue for this project (C01.5b)."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    name = name.strip() if type(name) is str else ""
    if not name or len(name) > MAX_NAME_LENGTH:
        raise ValidationError("A custom issue needs a name of up to 80 characters.")
    if severity not in SEVERITIES:
        raise ValidationError("Choose error, warning or notice.")
    conditions = normalize_conditions(conditions)
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=project.pk)
        if SiteHealthCustomIssue.objects.filter(project=project).count() >= MAX_CUSTOM_ISSUES:
            raise ValidationError("This project already has the most custom issues allowed.")
        if SiteHealthCustomIssue.objects.filter(project=project, name=name).exists():
            raise CustomIssueConflict("A custom issue with this name already exists.")
        item = SiteHealthCustomIssue(project=project, name=name, severity=severity, conditions=conditions,
                                     created_by=actor)
        item.full_clean()
        item.save()
        return item


def delete_custom_issue(*, project, actor, custom_issue_id):
    """Delete one custom issue of this project; stored snapshots and the score are not affected."""
    require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
    deleted, _ = SiteHealthCustomIssue.objects.filter(pk=custom_issue_id, project=project).delete()
    if not deleted:
        raise SiteHealthCustomIssue.DoesNotExist
