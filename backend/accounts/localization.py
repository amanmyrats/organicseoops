from django.conf import settings


def product_email_language(user):
    # Turkish email outside development follows the operator surface flag (default on, D458).
    if not getattr(user, "is_active", False) or getattr(user, "product_language", None) != "tr":
        return "en"
    if settings.DEBUG:
        return "tr"
    from tenancy.translations import email_turkish_ready
    return "tr" if email_turkish_ready() else "en"
