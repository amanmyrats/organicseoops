"""A member's private stars and folders for the projects they can see (C17.1a).

Every list and count starts from ``Project.objects.for_user``; the organizer rows are never read on their
own, so a project the member lost access to disappears from the list and from the folder counts.
"""
from http import HTTPStatus

from django.core.exceptions import ValidationError
from django.db import transaction
from django.views.decorators.http import require_http_methods

from .api import _authenticated, _error, _get_organization, _get_project, _payload, _response
from .models import OrganizationMembership, Project, ProjectFolder, ProjectOrganizerEntry

MAX_FOLDERS = 20
MAX_FOLDER_NAME_LENGTH = 60
MAX_PROJECTS = 100


class FolderConflict(ValidationError):
    pass


def _folder_name(value):
    name = value.strip() if type(value) is str else ""
    if not name or len(name) > MAX_FOLDER_NAME_LENGTH or any(ord(char) < 32 or ord(char) == 127 for char in name):
        raise ValidationError("A folder needs a name of up to 60 characters.")
    return name


def _locked_membership(organization, user):
    # The row lock serialises one member's folder/placement changes (cap and duplicate-name checks).
    return OrganizationMembership.objects.select_for_update().get(organization=organization, user=user)


def organizer_state(*, organization, user):
    membership = OrganizationMembership.objects.get(organization=organization, user=user)
    visible = list(Project.objects.for_user(user).filter(organization=organization)[:MAX_PROJECTS + 1])
    shown = visible[:MAX_PROJECTS]
    entries = {entry.project_id: entry for entry in ProjectOrganizerEntry.objects.filter(
        organization_membership=membership, project_id__in=[project.pk for project in shown])}
    counts = {}
    for entry in entries.values():
        if entry.folder_id:
            counts[entry.folder_id] = counts.get(entry.folder_id, 0) + 1
    folders = ProjectFolder.objects.filter(organization_membership=membership)[:MAX_FOLDERS]
    return {
        "organization_id": organization.pk, "max_folders": MAX_FOLDERS,
        "folders": [{"folder_id": folder.pk, "name": folder.name, "project_count": counts.get(folder.pk, 0)}
                    for folder in folders],
        "projects": [{"project_id": project.pk, "name": project.name, "canonical_origin": project.canonical_origin,
                      "starred": bool(entries.get(project.pk) and entries[project.pk].starred),
                      "folder_id": entries[project.pk].folder_id if project.pk in entries else None}
                     for project in shown],
        "has_more": len(visible) > MAX_PROJECTS,
    }


def create_folder(*, organization, user, name):
    name = _folder_name(name)
    with transaction.atomic():
        membership = _locked_membership(organization, user)
        folders = ProjectFolder.objects.filter(organization_membership=membership)
        if folders.count() >= MAX_FOLDERS:
            raise ValidationError(f"You can keep at most {MAX_FOLDERS} folders.")
        if folders.filter(name__iexact=name).exists():
            raise FolderConflict("A folder with this name already exists.")
        return ProjectFolder.objects.create(organization_membership=membership, name=name)


def rename_folder(*, organization, user, folder_id, name):
    name = _folder_name(name)
    with transaction.atomic():
        membership = _locked_membership(organization, user)
        folder = ProjectFolder.objects.filter(pk=folder_id, organization_membership=membership).first()
        if folder is None:
            raise ProjectFolder.DoesNotExist
        if ProjectFolder.objects.filter(organization_membership=membership).exclude(pk=folder.pk).filter(
                name__iexact=name).exists():
            raise FolderConflict("A folder with this name already exists.")
        folder.name = name
        folder.save(update_fields=["name"])
        return folder


def delete_folder(*, organization, user, folder_id):
    """Deleting a folder un-files its projects; their stars stay."""
    with transaction.atomic():
        membership = _locked_membership(organization, user)
        folder = ProjectFolder.objects.filter(pk=folder_id, organization_membership=membership).first()
        if folder is None:
            raise ProjectFolder.DoesNotExist
        ProjectOrganizerEntry.objects.filter(folder=folder, starred=False).delete()
        folder.delete()


_UNSET = object()


def place_project(*, project, user, starred=_UNSET, folder_id=_UNSET):
    """Star and/or file one project the caller can already see. A row with neither is removed."""
    with transaction.atomic():
        membership = _locked_membership(project.organization, user)
        entry = ProjectOrganizerEntry.objects.filter(organization_membership=membership, project=project).first()
        new_starred = (entry.starred if entry else False) if starred is _UNSET else starred
        folder = entry.folder if entry else None
        if folder_id is not _UNSET:
            folder = None
            if folder_id is not None:
                folder = ProjectFolder.objects.filter(pk=folder_id, organization_membership=membership).first()
                if folder is None:
                    raise ProjectFolder.DoesNotExist
        if not new_starred and folder is None:
            if entry:
                entry.delete()
            return {"project_id": project.pk, "starred": False, "folder_id": None}
        if entry is None:
            entry = ProjectOrganizerEntry(organization_membership=membership, project=project)
        entry.starred, entry.folder = new_starred, folder
        entry.save()
        return {"project_id": project.pk, "starred": entry.starred, "folder_id": entry.folder_id}


def _folder_payload(folder):
    return {"folder_id": folder.pk, "name": folder.name}


def _organization_or_error(request, organization_id):
    if not _authenticated(request):
        return None, _error("Authentication required.", status=HTTPStatus.UNAUTHORIZED)
    organization = _get_organization(request, organization_id)
    if organization is None:
        return None, _error("Organization not found.", status=HTTPStatus.NOT_FOUND)
    return organization, None


_NAME_ERROR = "Enter a folder name of up to 60 characters; you can keep at most 20 folders."


@require_http_methods(["GET"])
def project_organizer(request, organization_id):
    organization, error = _organization_or_error(request, organization_id)
    if error:
        return error
    return _response(organizer_state(organization=organization, user=request.user))


@require_http_methods(["POST"])
def project_organizer_folders(request, organization_id):
    organization, error = _organization_or_error(request, organization_id)
    if error:
        return error
    try:
        payload = _payload(request, allowed={"name"}, required={"name"})
        folder = create_folder(organization=organization, user=request.user, name=payload["name"])
    except FolderConflict:
        return _error("A folder with this name already exists.", status=HTTPStatus.CONFLICT)
    except ValidationError:
        return _error(_NAME_ERROR)
    return _response({"folder": _folder_payload(folder)}, status=HTTPStatus.CREATED)


@require_http_methods(["PATCH", "DELETE"])
def project_organizer_folder(request, organization_id, folder_id):
    organization, error = _organization_or_error(request, organization_id)
    if error:
        return error
    try:
        if request.method == "DELETE":
            delete_folder(organization=organization, user=request.user, folder_id=folder_id)
            return _response({"deleted_folder_id": folder_id})
        payload = _payload(request, allowed={"name"}, required={"name"})
        folder = rename_folder(organization=organization, user=request.user, folder_id=folder_id,
                               name=payload["name"])
    except ProjectFolder.DoesNotExist:
        return _error("Folder not found.", status=HTTPStatus.NOT_FOUND)
    except FolderConflict:
        return _error("A folder with this name already exists.", status=HTTPStatus.CONFLICT)
    except ValidationError:
        return _error(_NAME_ERROR)
    return _response({"folder": _folder_payload(folder)})


@require_http_methods(["PUT"])
def project_organizer_project(request, organization_id, project_id):
    if not _authenticated(request):
        return _error("Authentication required.", status=HTTPStatus.UNAUTHORIZED)
    project = _get_project(request, organization_id, project_id)
    if project is None:
        return _error("Project not found.", status=HTTPStatus.NOT_FOUND)
    try:
        payload = _payload(request, allowed={"starred", "folder_id"})
        if not payload or ("starred" in payload and type(payload["starred"]) is not bool) or (
                "folder_id" in payload and payload["folder_id"] is not None and type(payload["folder_id"]) is not int):
            raise ValidationError("Check the submitted fields.")
        placement = place_project(project=project, user=request.user,
                                  **{key: payload[key] for key in ("starred", "folder_id") if key in payload})
    except ProjectFolder.DoesNotExist:
        return _error("Folder not found.", status=HTTPStatus.NOT_FOUND)
    except ValidationError:
        return _error("Send starred as true or false and folder_id as one of your folders or null.")
    return _response({"placement": placement})
