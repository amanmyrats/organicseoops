"""Explicit original schema job over the checked once-only competitor lifecycle."""
from django.core.exceptions import ValidationError
from config.read_scope import scoped

from . import competitor_collection as lifecycle
from .competitor_fetch import SCHEMA_METHOD as METHOD, collect_competitor_schema
from .competitor_schema import validate_schema
from .competitor_collection import validate_input


HANDLER = "collect_competitor_schema_root"
STAGE = "Collect selected competitor schema root"


def validate_result(result, binding):
    return lifecycle._validate_result(result, binding, method=METHOD, check_evidence=validate_schema)


@scoped
def selection_snapshot(project, actor, data):
    return lifecycle.selection_snapshot(project, actor, data, handler=HANDLER)


@scoped
def validate_job(job, *, current=False):
    if job.handler != HANDLER: raise ValidationError("Choose the explicit competitor schema job.")
    return lifecycle.validate_job(job, current=current)


@scoped
def queue_competitor_schema_collection(*, project, actor, data, idempotency_key):
    return lifecycle.queue_competitor_collection(project=project, actor=actor, data=data,
        idempotency_key=idempotency_key, handler=HANDLER)


def execute_competitor_schema_collection(job_id, *, fetcher=None):
    return lifecycle.execute_competitor_collection(job_id, fetcher=fetcher, handler=HANDLER)


@scoped
def read_competitor_schema_observation(*, project, actor, job_id):
    return lifecycle.read_competitor_observation(project=project, actor=actor, job_id=job_id, handler=HANDLER)
