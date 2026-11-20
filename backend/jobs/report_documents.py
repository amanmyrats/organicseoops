"""CI-10 C10.1b report documents (`project-report-documents-v1`): an ordered, frozen list of report widgets.

A document stores the widget payloads from `report_widgets.build_widget` unchanged, so it never changes after
creation. Templates are code-defined widget-kind lists; there is no free-form layout, no AI text and no provider
call. A source may name an earlier `compare_source_id` of the same kind (C10.2a, `report_compare.py`); the widget
then carries a frozen `comparison` block, and a widget without one has no such key. The organization's report
branding is copied into `branding` at creation (C10.2b1, `report_branding.py`; None without branding), outside the
widget digest; a logo is frozen as a reference and kept as `branding_logo` (C10.2b2, `report_logo.py`). Live
share links to a series of documents are in `report_live_shares.py` (C10.2c); delivery (C10.3) and the UI (C10.4)
come later."""
import json
import re
from hashlib import sha256

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from tenancy.models import Organization, Project
from tenancy.services import Action, require_project_action

from .models import ProjectReportDocument
from .report_branding import frozen_branding, validate_frozen_branding
from .report_compare import (COMPARED_KEYS, COMPARERS, COMPARISON_KEYS, build_comparison, check_compare_request,
                             compare_id_of)
from .report_widgets import WIDGET_KEYS, WIDGETS, build_widget, source_id_of

DOCUMENTS_METHOD = "project-report-documents-v1"
MAX_WIDGETS = 12
MAX_BYTES = 262144
MAX_TITLE = 120
REQUEST_KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,63}")
# Template key -> ordered widget kinds the document must contain; None = any known kinds, 1..MAX_WIDGETS of them.
TEMPLATES = {"site_health_overview": ("site_health",), "custom": None}


def template_catalog():
    return [{"key": key, "widget_kinds": list(kinds) if kinds is not None else None,
             "max_widgets": MAX_WIDGETS} for key, kinds in TEMPLATES.items()]


def _encode(widgets):
    try:
        return json.dumps(widgets, allow_nan=False, sort_keys=True, separators=(",", ":")).encode()
    except (TypeError, ValueError):
        raise ValidationError("Report widgets must be valid JSON.") from None


def _clean_title(title):
    if (type(title) is not str or title != title.strip() or not 1 <= len(title) <= MAX_TITLE
        or any(ord(char) < 32 or ord(char) == 127 for char in title)):
        raise ValidationError("Choose a report title of 1 to 120 characters without control characters.")
    return title


def _check_kinds(template, kinds):
    if type(template) is not str or template not in TEMPLATES:
        raise ValidationError("Choose a known report template.")
    expected = TEMPLATES[template]
    if not 1 <= len(kinds) <= MAX_WIDGETS or any(type(kind) is not str or kind not in WIDGETS for kind in kinds):
        raise ValidationError("Choose 1 to 12 known report widgets.")
    if expected is not None and tuple(kinds) != expected:
        raise ValidationError("The widgets must match the report template.")


def validate_document(document):
    """Model-level guard: template, title, stored widget shapes, size and digest all agree."""
    _clean_title(document.title)
    widgets = document.widgets
    if type(widgets) is not list or any(type(widget) is not dict or set(widget) not in (WIDGET_KEYS, COMPARED_KEYS)
                                        for widget in widgets):
        raise ValidationError("Report widgets have an unexpected shape.")
    _check_kinds(document.template, [widget["kind"] for widget in widgets])
    if any("comparison" in widget and (widget["kind"] not in COMPARERS or type(widget["comparison"]) is not dict
                                       or set(widget["comparison"]) != COMPARISON_KEYS) for widget in widgets):
        raise ValidationError("Report comparisons have an unexpected shape.")
    validate_frozen_branding(document.branding, document.branding_logo,
                             document.project.organization_id if document.project_id else None)
    data = _encode(widgets)
    if len(data) > MAX_BYTES or document.size_bytes != len(data) or document.content_sha256 != sha256(data).hexdigest():
        raise ValidationError("Report document size or digest does not match its widgets.")


SOURCE_FIELDS = ({"kind", "source_id"}, {"kind", "source_id", "compare_source_id"})


def _sources(sources):
    if (type(sources) is not list or not 1 <= len(sources) <= MAX_WIDGETS
        or any(type(item) is not dict or set(item) not in SOURCE_FIELDS for item in sources)):
        raise ValidationError("Choose 1 to 12 report widget sources.")
    wanted = [(item["kind"], item["source_id"], item.get("compare_source_id")) for item in sources]
    for kind, source_id, compare_source_id in wanted:
        check_compare_request(kind, source_id, compare_source_id)
    return wanted


def create_report_document(*, project, actor, request_key, template, title, sources):
    """Create (or replay by `request_key`) one immutable report document for `project`."""
    if type(request_key) is not str or not REQUEST_KEY.fullmatch(request_key):
        raise ValidationError("Choose a valid report request key.")
    title = _clean_title(title)
    wanted = _sources(sources)
    _check_kinds(template, [kind for kind, _source, _compare in wanted])
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.VIEW_PROJECT)
        existing = ProjectReportDocument.objects.filter(project=project, request_key=request_key).first()
        if existing:
            if (existing.created_by_id != actor.pk or existing.template != template or existing.title != title
                or [(widget["kind"], source_id_of(widget), compare_id_of(widget))
                    for widget in existing.widgets] != wanted):
                raise ValidationError("Report request key belongs to a different document.")
            return existing, False
        widgets = []
        for kind, source_id, compare_source_id in wanted:
            try:
                widget = build_widget(project, kind, source_id)
            except ValidationError:
                raise PermissionDenied from None  # unknown or other-project source: never say which
            if compare_source_id is not None:  # PermissionDenied: unknown/foreign; ValidationError: not comparable
                comparison = build_comparison(project, kind, source_id, compare_source_id)
                if comparison["previous_as_of"] and widget["as_of"] and comparison["previous_as_of"] > widget["as_of"]:
                    raise ValidationError("The compare-to source must not be dated after the widget's source.")
                widget = {**widget, "comparison": comparison}
            widgets.append(widget)
        data = _encode(widgets)
        if len(data) > MAX_BYTES:
            raise ValidationError("Report exceeds the bounded document size.")
        branding, logo = frozen_branding(organization)  # read under the organization lock above
        document = ProjectReportDocument.objects.create(
            project=project, created_by=actor, request_key=request_key, template=template, title=title,
            widgets=widgets, content_sha256=sha256(data).hexdigest(), size_bytes=len(data),
            branding=branding, branding_logo=logo)
        return document, True
