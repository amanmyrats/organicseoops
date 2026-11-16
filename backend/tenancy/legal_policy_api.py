"""Public read of the active legal identity/retention policy, or labeled draft defaults when none is published."""
from django.http import JsonResponse
from django.views.decorators.http import require_GET

from .legal_policy import public_payload


@require_GET
def public_legal_policy(request):
    response = JsonResponse(public_payload())
    response["Cache-Control"] = "public, max-age=300"
    response["X-Robots-Tag"] = "noindex"
    return response
