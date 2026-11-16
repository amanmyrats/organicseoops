"""Turkish app catalog strings for production (D458: review state is optional); empty when the app surface is off."""
from django.http import JsonResponse
from django.views.decorators.http import require_GET

from .translations import reviewed_app_entries, surface_enabled


@require_GET
def public_app_translations(request):
    entries = reviewed_app_entries()
    response = JsonResponse({"surface": "app", "enabled": surface_enabled("app"), "entries": entries})
    response["Cache-Control"] = "public, max-age=300"
    return response
