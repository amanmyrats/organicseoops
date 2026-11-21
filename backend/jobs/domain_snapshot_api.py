"""CI-14 domain snapshot API (C14.1a): one GET, project-scoped, read-only, never starts paid work."""
from http import HTTPStatus

from django.core.exceptions import PermissionDenied, ValidationError
from django.views.decorators.http import require_GET

from tenancy.services import Action, require_project_action
from .ai_text_api import _project
from .backlink_index_api import _targets
from .domain_snapshot import METHOD, RULES, build, markets, parse_target
from .research_api import _result


@require_GET
def project_domain_snapshot(request, organization_id, project_id):
    """Without a query: the configured targets and the markets that have stored evidence.
    With `scope`, `origin`, `location_code` and `language_code`: the snapshot of that target in that market."""
    project = _project(request, organization_id, project_id)
    if project is None:
        return _result({"message": "Project unavailable."}, HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
        if not request.GET:
            targets, truncated = _targets(project)
            return _result({"project_id": project.pk, "method": METHOD, "targets": targets, "targets_truncated": truncated,
                            "markets": markets(project), "rules": list(RULES)})
        target, market = parse_target(project, request.GET)
        return _result(build(project, target, market))
    except PermissionDenied:
        return _result({"message": "Current project authority required."}, HTTPStatus.FORBIDDEN)
    except ValidationError as error:
        status = HTTPStatus.NOT_FOUND if "not configured" in " ".join(error.messages) else HTTPStatus.BAD_REQUEST
        return _result({"message": error.messages[0]}, status)
