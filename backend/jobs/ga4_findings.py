"""P08-01b: conversion candidates from complete, owner-mapped GA4 landing evidence (P06-05c).

Only landing rows GA4 returned for days covered by successful mapped jobs are used. A page with many sessions and no
reported key events is a candidate to review, not proof of a broken conversion path or of business value.
"""
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction

from integrations.ga4_mapping import active_mapping, mapping_reference
from integrations.ga4_mapping_models import GA4StreamOriginMapping
from integrations.models import GA4LandingPageSnapshot, IntegrationConnection
from tenancy.models import Organization, Project
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action
from .findings import _store_snapshot_candidate
from .models import JobStatus

METHOD = "ga4-mapped-landing-conversion-v1"
DETECTOR = "mapped_landing_sessions_without_key_events"
MIN_SESSIONS = 50
MAX_DAYS = 31
MAX_FINDINGS = 20


def _snapshots(project, mapping, start, end):
    return (GA4LandingPageSnapshot.objects.filter(project=project, connection=mapping.connection, report_kind="all_channels",
            day__gte=start, day__lte=end, job__status=JobStatus.SUCCEEDED,
            job__config_snapshot__stream_mapping=mapping_reference(mapping)).order_by("day", "offset", "pk"))


def record_ga4_conversion_findings(*, project, actor, connection_id, date_start, date_end):
    try:
        start, end = date.fromisoformat(date_start), date.fromisoformat(date_end)
    except (TypeError, ValueError):
        raise ValidationError("Choose an inclusive date range.") from None
    if not 0 <= (end - start).days < MAX_DAYS:
        raise ValidationError("Choose at most 31 days.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT)
        connection = IntegrationConnection.objects.filter(pk=connection_id, project=project, provider="google_analytics_4").first()
        if connection is None:
            raise PermissionDenied
        mappings = [row for row in GA4StreamOriginMapping.objects.filter(connection=connection, state="active")
                    if active_mapping(connection, row.origin) is not None]
        if not mappings:
            raise ValidationError("Confirm a GA4 stream→origin mapping first.")
        findings = []
        # C06.2c2: rows outside the project scope are left out before aggregation and the cut; stored findings
        # are never rewritten, and the evidence fields do not depend on the scope (replays stay identical).
        scope = SourceScope(project)
        for mapping in mappings:
            snapshots = list(_snapshots(project, mapping, start, end)[:MAX_DAYS * 2])
            days = {row.day for row in snapshots}
            if len(days) != (end - start).days + 1:
                raise ValidationError("Sync every day in the window for the mapped origin first.")
            totals, seen = {}, set()
            for row in snapshots:
                if (row.day, row.offset) in seen:
                    continue
                seen.add((row.day, row.offset))
                for item in row.result.get("rows", []):
                    path = item.get("path")
                    if type(path) is not str or not path.startswith("/") or len(path) > 1024 or "?" in path:
                        continue
                    if not scope.keep(mapping.origin + path):
                        continue
                    try:
                        sessions, events = int(item.get("sessions") or 0), Decimal(str(item.get("key_events") or 0))
                    except (ValueError, InvalidOperation):
                        raise ValidationError("GA4 landing evidence is malformed.") from None
                    current = totals.setdefault(path, [0, Decimal(0)])
                    current[0] += sessions
                    current[1] += events
            latest = max(snapshots, key=lambda row: (row.day, -row.offset))
            candidates = sorted(((path, values) for path, values in totals.items()
                                 if values[0] >= MIN_SESSIONS and values[1] == 0), key=lambda item: -item[1][0])
            for path, (sessions, _events) in candidates[:MAX_FINDINGS]:
                evidence = {"origin": mapping.origin, "path": path, "sessions": sessions, "key_events": "0",
                    "date_start": start.isoformat(), "date_end": end.isoformat(), "days": len(days),
                    "mapping": mapping_reference(mapping), "property_id": mapping.property_id, "snapshot_id": latest.pk,
                    "min_sessions": MIN_SESSIONS, "coverage": "ga4_landing_rows_hostname_path_returned_rows_only",
                    "attribution": "attributed_via_owner_confirmed_stream_mapping",
                    "interpretation": "review_candidate_not_proof_of_broken_conversion_or_value"}
                findings.append(_store_snapshot_candidate(project=project, actor=actor, source=latest,
                    field="source_ga4_landing", method=METHOD, detector=DETECTOR, subject=mapping.origin + path,
                    evidence=evidence, variant=f"{start.isoformat()}..{end.isoformat()}"))
        return findings


def ga4_finding_current(*, project, finding):
    """Current only while the same mapping revision is confirmed and the source job still stands."""
    if finding.source_ga4_landing_id is None or finding.method_version != METHOD:
        return False
    source = finding.source_ga4_landing
    evidence = finding.evidence
    if source.project_id != project.pk or source.job.status != JobStatus.SUCCEEDED or evidence.get("snapshot_id") != source.pk:
        return False
    mapping = active_mapping(source.connection, evidence.get("origin"))
    if mapping is None or mapping_reference(mapping) != evidence.get("mapping"):
        return False
    return urlsplit(finding.subject).path == evidence.get("path")
