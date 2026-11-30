"""Current original resource candidates under their independent private source boundary."""
from django.core.exceptions import PermissionDenied
from config.read_scope import scoped

from tenancy.support_requests import _safe_id
from . import passive_header_collection as lifecycle
from . import passive_resource_collection as collection
from .models import JobRun, JobStatus
from .passive_header_candidate_source import _metadata
from .passive_resource_candidates import static_resource_candidates


@scoped
def current_resource_candidates(*, project, actor, job_id):
    _safe_id(job_id)
    # Shared full passive metadata/cancellation pins confer no header permission.
    original = _metadata(job_id, project=project, actor=actor, handler=collection.HANDLER)
    source = collection.read_passive_resource_observation(project=project, actor=actor, job_id=job_id)
    if _metadata(job_id, project=project, actor=actor, handler=collection.HANDLER) != original: raise PermissionDenied
    report = static_resource_candidates(source["collection"], binding=original["job"]["config_snapshot"]["binding"])
    current = JobRun.objects.select_related("project", "actor").filter(pk=job_id, project_id=project.pk,
        organization_id=project.organization_id, handler=collection.HANDLER, status=JobStatus.SUCCEEDED).first()
    if current is None: raise PermissionDenied
    lifecycle._read_source(current, project, actor)
    if _metadata(job_id, project=project, actor=actor, handler=collection.HANDLER) != original: raise PermissionDenied
    return {"job_id": job_id, "source_current": True, **report}
