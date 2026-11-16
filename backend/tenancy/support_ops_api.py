"""Public read of configured support hours and response targets (or labeled drafts)."""
from django.http import JsonResponse
from django.views.decorators.http import require_GET

from .support_ops import public_payload


@require_GET
def public_support_operations(request):
    response = JsonResponse(public_payload())
    response["Cache-Control"] = "public, max-age=300"
    return response
