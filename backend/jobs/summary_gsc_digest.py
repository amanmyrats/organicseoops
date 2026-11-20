"""Search Console change digest for the optional weekly summary mail (C04.4, `weekly-gsc-digest-v1`).

Built at send time from stored API daily query reports through `search_console_compare` (7 days against the 7 days
before), so it is never part of the delivery source fingerprint and nothing is fetched. Counts only: query text and
page URLs stay in the private app. Any read problem drops the section; it never costs the mail.
"""
from datetime import date

from django.core.exceptions import PermissionDenied, ValidationError

from integrations.models import IntegrationConnection, SearchAnalyticsPageSnapshot
from integrations.search_console_compare import search_console_compare

from .rank_metrics import pick_gsc_connection

METHOD = "weekly-gsc-digest-v1"
WINDOW = 7
STATES = ("improved", "declined", "entered", "left", "unchanged")


def gsc_change_digest(*, project, recipient, week_start):
    """Counts for one URL-prefix Search Console property of this project with stored API query reports (the canonical
    origin's property, else the lowest connection id; never blended), or None when there is none, the two windows are
    not comparable, the current window ends before the mail's `week_start` (a stalled sync would repeat old changes)
    or the recipient can no longer view the project."""
    try:
        reported = SearchAnalyticsPageSnapshot.objects.filter(project=project, dimension="query").values("connection_id")
        candidates = list(IntegrationConnection.objects.filter(
            project=project, provider="google_search_console", pk__in=reported,
        ).exclude(external_property_id__startswith="sc-domain:").values_list("pk", "external_property_id"))
        picked = pick_gsc_connection(candidates, project.canonical_origin)
        if picked is None:
            return None
        connection = IntegrationConnection.objects.get(project=project, pk=picked[0])
        result = search_console_compare(project=project, user=recipient, connection=connection, dimension="query",
                                        window=WINDOW)
        if not result["comparable"] or date.fromisoformat(result["current"]["end"]) < week_start:
            return None
        return {"method": METHOD, "window_days": WINDOW, "current": result["current"], "previous": result["previous"],
                "counts": {state: result["counts"][state] for state in STATES},
                "other_properties": len(candidates) - 1}
    except (PermissionDenied, ValidationError, IntegrationConnection.DoesNotExist, KeyError, TypeError, ValueError):
        return None


def gsc_digest_paragraph(digest, *, language, link):
    if digest is None:
        return ""
    current, previous, counts = digest["current"], digest["previous"], digest["counts"]
    others = digest["other_properties"]
    if language == "tr":
        other = f" Bu projenin diğer {others} Search Console mülkü dahil edilmedi." if others else ""
        return ("\n\nSearch Console sorgu değişiklikleri (tek bir URL ön eki mülkünün saklanan günlük en iyi sorgu "
                f"satırları, mülk genelinde web araması): {current['start']} – {current['end']} dönemi "
                f"{previous['start']} – {previous['end']} dönemiyle karşılaştırıldığında {counts['improved']} sorguda "
                f"tıklama arttı, {counts['declined']} sorguda azaldı, {counts['unchanged']} sorguda değişmedi; "
                f"{counts['entered']} sorgu saklanan günlük en iyi satırlara girdi, {counts['left']} sorgu bu "
                "satırlardan çıktı (bu satırların dışı bilinmez; yeni veya kaybedilmiş sorgu anlamına gelmez). Bunlar "
                "yalnızca saklanan en iyi satırlar arasındaki değişikliklerdir; toplamlar alt sınırdır ve gözlenen bir "
                f"değişiklik nedenini göstermez.{other} Sayılar zaten saklanan raporlardan hesaplandı; bu ileti için "
                f"Google'dan veri çekilmedi. Sorguları özel uygulamada inceleyin: {link}.")
    other = f" Other Search Console properties of this project not included: {others}." if others else ""
    return ("\n\nSearch Console query changes (stored daily top query rows of one URL-prefix property, property-wide "
            f"web search): comparing {current['start']} to {current['end']} with {previous['start']} to "
            f"{previous['end']}: queries with more clicks {counts['improved']}, fewer clicks {counts['declined']}, "
            f"unchanged clicks {counts['unchanged']}; entered the stored daily top rows {counts['entered']}, left them "
            f"{counts['left']} (outside them is unknown; these are not new or lost queries). These are changes "
            "among the stored top rows only; sums are lower bounds and an observed change does not show its cause."
            f"{other} The counts were calculated from reports already stored; nothing was fetched from Google for "
            f"this message. Review the queries in the private app: {link}.")
