"""P06-05c owner/admin-confirmed GA4 web stream → verified origin mapping and the conversions it permits.

GA4 ``hostName`` cannot prove scheme or port. A landing report is attributed to an origin only while an
owner/admin confirmation says the stream collects that one origin and nothing else; revoking or replacing
the mapping stops attribution going forward. Unmapped streams stay unavailable.
"""
from decimal import Decimal, InvalidOperation
import re
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.utils import timezone

from jobs.models import JobStatus
from tenancy.models import (AuditEvent, AuditEventType, Organization, Project, ProjectOriginVerification,
                            normalize_origin)
from tenancy.services import Action, _recent_authentication, project_has_origin, require_project_action
from .ga4_mapping_models import ATTESTATION, GA4StreamOriginMapping
from .models import GA4LandingPageSnapshot, GA4OAuthGrant, IntegrationConnection

ATTRIBUTION = "attributed_via_owner_confirmed_stream_mapping"
MAX_CONTEXT_DAYS = 93


def _verified(project, origin):
    return project_has_origin(project, origin) and ProjectOriginVerification.objects.filter(
        organization_id=project.organization_id, project=project, origin=origin,
        state=ProjectOriginVerification.State.VERIFIED, revoked_at__isnull=True).exists()


def confirm_mapping(*, request, project, actor, connection_id, stream_id, origin, attestation):
    """Owner/admin, recently reauthenticated, attests that one stream collects only one verified origin."""
    _recent_authentication(request, actor)
    if (type(connection_id) is not int or type(stream_id) is not str or not re.fullmatch(r"[1-9][0-9]{0,19}", stream_id)
        or type(origin) is not str or attestation != ATTESTATION):
        raise ValidationError("Choose a GA4 connection, its web stream and one verified origin, and confirm the statement.")
    origin = normalize_origin(origin)
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT_ACCESS)
        connection = IntegrationConnection.objects.select_for_update().filter(pk=connection_id, project=project,
            provider="google_analytics_4").first()
        if connection is None:
            raise PermissionDenied
        grant = GA4OAuthGrant.objects.filter(project=project, organization=organization, state=GA4OAuthGrant.State.ACTIVE,
            credential_reference=connection.credential_reference, property_id=connection.external_property_id).first()
        if (grant is None or connection.state != IntegrationConnection.State.ACTIVE or origin not in grant.selected_origins
            or not origin.startswith("https://") or not _verified(project, origin)):
            raise ValidationError("Connect the GA4 property, select this origin and verify its ownership first.")
        if GA4StreamOriginMapping.objects.filter(connection=connection, state="active").filter(
                origin=origin).exists() or GA4StreamOriginMapping.objects.filter(
                connection=connection, state="active", stream_id=stream_id).exists():
            raise ValidationError("Revoke the existing mapping for this stream or origin first.")
        mapping = GA4StreamOriginMapping.objects.create(organization=organization, project=project, connection=connection,
            property_id=connection.external_property_id, stream_id=stream_id, origin=origin, attestation=ATTESTATION,
            confirmed_by=actor, confirmed_at=timezone.now())
        AuditEvent.objects.create(organization=organization, project=project, actor=actor,
            event_type=AuditEventType.INTEGRATION_CREDENTIAL_UPDATED,
            details={"kind": "ga4_stream_mapping_confirmed", "mapping_id": mapping.pk, "property_id": mapping.property_id,
                     "stream_id": stream_id, "origin": origin})
        return mapping


def revoke_mapping(*, project, actor, mapping_id, expected_revision, reason="owner_revoked"):
    if type(expected_revision) is not int or reason not in {"owner_revoked", "stream_serves_other_hosts", "origin_changed"}:
        raise ValidationError("Choose the current mapping and a revocation reason.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        require_project_action(project=project, user=actor, action=Action.MANAGE_PROJECT_ACCESS)
        mapping = GA4StreamOriginMapping.objects.select_for_update().filter(pk=mapping_id, project=project).first()
        if mapping is None:
            raise PermissionDenied
        if mapping.state != "active" or mapping.revision != expected_revision:
            raise ValidationError("Mapping changed; refresh first.")
        mapping.state, mapping.revoked_by, mapping.revoked_at = "revoked", actor, timezone.now()
        mapping.revocation_reason, mapping.revision = reason, mapping.revision + 1
        mapping.save()
        AuditEvent.objects.create(organization=organization, project=project, actor=actor,
            event_type=AuditEventType.INTEGRATION_CREDENTIAL_REVOKED,
            details={"kind": "ga4_stream_mapping_revoked", "mapping_id": mapping.pk, "reason": reason})
        return mapping


def active_mapping(connection, origin):
    """The current confirmation for this connection/origin, only while the origin stays verified."""
    mapping = GA4StreamOriginMapping.objects.filter(connection=connection, origin=origin, state="active",
        property_id=connection.external_property_id).select_related("project").first()
    if mapping is None or not _verified(mapping.project, origin):
        return None
    return mapping


def mapping_reference(mapping):
    return {"id": mapping.pk, "revision": mapping.revision, "stream_id": mapping.stream_id}


def stream_matches(streams_response, mapping):
    """The mapped stream still exists as a web stream whose default URI is the mapped origin."""
    for stream in (streams_response or {}).get("dataStreams", []):
        if (type(stream) is dict and type(stream.get("name")) is str
            and stream["name"].endswith(f"/dataStreams/{mapping.stream_id}") and stream.get("type") == "WEB_DATA_STREAM"):
            uri = (stream.get("webStreamData") or {}).get("defaultUri")
            try:
                return type(uri) is str and normalize_origin(uri) == mapping.origin
            except ValidationError:
                return False
    return False


def mapping_payload(row):
    return {"id": row.pk, "connection_id": row.connection_id, "property_id": row.property_id, "stream_id": row.stream_id,
        "origin": row.origin, "state": row.state, "revision": row.revision, "confirmed_by_id": row.confirmed_by_id,
        "confirmed_at": row.confirmed_at.isoformat(), "revoked_at": row.revoked_at.isoformat() if row.revoked_at else None,
        "revocation_reason": row.revocation_reason or None, "attestation": row.attestation, "attribution": ATTRIBUTION}


def _decimal(value):
    try:
        return Decimal(str(value))
    except (InvalidOperation, ValueError):
        raise ValidationError("GA4 landing evidence is malformed.") from None


def conversion_context(*, project, page_url, start, end):
    """Landing-page sessions/key events/revenue for one page over complete mapped GA4 days, else a labeled gap."""
    parts = urlsplit(page_url)
    origin = normalize_origin(f"{parts.scheme}://{parts.netloc}")
    path = parts.path or "/"
    expected = (end - start).days + 1
    if not 1 <= expected <= MAX_CONTEXT_DAYS:
        return {"state": "unavailable_window_outside_bounds"}
    mappings = [mapping for mapping in GA4StreamOriginMapping.objects.filter(project=project, origin=origin, state="active")
                .select_related("connection") if active_mapping(mapping.connection, origin) is not None]
    if len(mappings) != 1:
        return {"state": "unavailable_no_owner_confirmed_stream_mapping" if not mappings
                else "unavailable_multiple_mapped_properties"}
    mapping = mappings[0]
    snapshots = GA4LandingPageSnapshot.objects.filter(project=project, connection=mapping.connection,
        report_kind="all_channels", day__gte=start, day__lte=end, job__status=JobStatus.SUCCEEDED,
        job__config_snapshot__stream_mapping__id=mapping.pk,
        job__config_snapshot__stream_mapping__revision=mapping.revision).order_by("day", "offset", "pk")
    days, sessions, key_events, revenue = set(), 0, Decimal(0), Decimal(0)
    seen = set()
    for snapshot in snapshots[:MAX_CONTEXT_DAYS * 2]:
        if (snapshot.day, snapshot.offset) in seen:
            continue
        seen.add((snapshot.day, snapshot.offset))
        days.add(snapshot.day)
        for row in snapshot.result.get("rows", []):
            if row.get("path") == path:
                sessions += int(row.get("sessions") or 0)
                key_events += _decimal(row.get("key_events") or 0)
                revenue += _decimal(row.get("total_revenue") or 0)
    base = {"attribution": ATTRIBUTION, "mapping_id": mapping.pk, "mapping_revision": mapping.revision,
            "property_id": mapping.property_id, "stream_id": mapping.stream_id, "origin": origin, "path": path,
            "days_expected": expected, "days_available": len(days)}
    if len(days) != expected:
        return {**base, "state": "incomplete_mapped_ga4_days"}
    return {**base, "state": "available", "sessions": sessions, "key_events": str(key_events),
            "total_revenue": str(revenue), "coverage": "ga4_landing_rows_hostname_and_path_returned_rows_only"}
