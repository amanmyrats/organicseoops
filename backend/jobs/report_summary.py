"""CI-10 C10.3c1: checked, person-approved summaries of one stored report document (`report-summary-v1`).

A summary is at most eight sentences, each citing one widget of the document by its 1-based position. The only
evidence a summary may use is each widget's email section (`report_delivery.section_lines`): figures, dates, evidence
label and limitations, never a crawled or provider string. Code refuses a sentence that cites no existing widget,
carries a link, an address or markup-like prefix, or uses a number that its cited widget's section does not show
(numbers are compared as values in the sentence's language: `1,234.5` in English, `1.234,5` in Turkish; dates only as
whole dates, `2026-11-01` or Turkish `01.11.2026`, so a date's parts never vouch for a bare number). Numbers written as
words ("half", "doubled"), signs, direction and rounding cannot be checked; that limit is stated in the plan.

Drafts come from C10.3c2's model job (`record_draft`); a draft joins a report email only after an owner or admin
approves its exact sentences (`review_summary`), and the email renderer re-checks them before every render.
"""
from decimal import Decimal
import re

from django.core.exceptions import PermissionDenied, ValidationError
from django.db import IntegrityError, transaction
from django.utils import timezone

from tenancy.models import Organization, Project

from .models import ProjectReportDocument
from .report_delivery import LANGUAGES, _authority, section_lines
from .report_summary_models import ProjectReportSummary, sentences_digest
from .send_to import clean_text

SUMMARY_METHOD = "report-summary-v1"
MAX_SENTENCES = 8
MAX_RETURNED = 20  # rows a draft may hand in; more is a malformed draft, not a longer summary
MAX_SENTENCE = 300
DROP_REASONS = ("unknown_widget", "text_refused", "number_not_in_widget", "over_limit")
DECISIONS = {"approve": ("drafted", "approved"), "reject": ("drafted", "rejected"),
             "withdraw": ("approved", "withdrawn")}
_NUMBER = re.compile(r"\d+(?:[.,]\d+)*")
_PLAIN = re.compile(r"\d+(?:\.\d+)?")
_GROUPED = {"en": re.compile(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?"), "tr": re.compile(r"\d{1,3}(?:\.\d{3})+(?:,\d+)?")}
_DECIMAL = {"en": re.compile(r"\d+(?:\.\d+)?"), "tr": re.compile(r"\d+(?:,\d+)?")}
_SEPARATORS = {"en": (",", "."), "tr": (".", ",")}  # (list/group separator, decimal mark)
_ISO_DATE = re.compile(r"(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)")
_TR_DATE = re.compile(r"(?<![\d.])(\d{2})\.(\d{2})\.(\d{4})(?![\d.])")


def widget_sections(document, language):
    """Each widget's email section as the summary's only evidence (also C10.3c2's whole prompt material)."""
    return [{"widget": position, "text": "\n".join(section_lines(widget, language))}
            for position, widget in enumerate(document.widgets, 1)]


def _shown(text):
    """(dates, numbers) a section shows; a date's parts are not numbers of their own."""
    dates = set(_ISO_DATE.findall(text))
    return dates, {Decimal(token) for token in _PLAIN.findall(_ISO_DATE.sub(" ", text))}


def _sentence_dates(text, language):
    dates = _ISO_DATE.findall(text)
    if language == "tr":
        dates += [f"{year}-{month}-{day}" for day, month, year in _TR_DATE.findall(text)]
        text = _TR_DATE.sub(" ", text)
    return dates, _ISO_DATE.sub(" ", text)


def _sentence_numbers(text, language):
    """Every number of a sentence as a value, reading separators the way the sentence's language writes them."""
    group, mark = _SEPARATORS[language]
    values = []
    for token in _NUMBER.findall(text):
        if _GROUPED[language].fullmatch(token):
            values.append(Decimal(token.replace(group, "").replace(mark, ".")))
            continue
        for chunk in token.split(group):  # "2026.11.01" (tr) or "3,4" (en) are separate numbers
            if _DECIMAL[language].fullmatch(chunk):
                values.append(Decimal(chunk.replace(mark, ".")))
            else:
                values += [Decimal(part) for part in chunk.split(mark) if part]
    return values


def _numbers_shown(text, language, dates, numbers):
    """Every date of the sentence is a whole date the section shows, and every other number a value it shows."""
    found, rest = _sentence_dates(text, language)
    return all(date in dates for date in found) and all(
        number in numbers for number in _sentence_numbers(rest, language))


def _clean_sentence(value):
    if type(value) is not str:
        return None
    text = re.sub(r" {2,}", " ", clean_text(value, 4 * MAX_SENTENCE).replace("\n", " ")).strip()
    if (not 1 <= len(text) <= MAX_SENTENCE or "://" in text or "www." in text.lower() or "@" in text
            or text.startswith(("=", "-", "*", "#", ">"))):
        return None
    return text


def check_sentences(document, rows, language):
    """`(kept, dropped)`: the sentences that passed every check and `{reason: count}` of the rest."""
    if language not in LANGUAGES:
        raise ValidationError("Choose English or Turkish for the summary.")
    if (type(rows) is not list or len(rows) > MAX_RETURNED
            or any(type(row) is not dict or set(row) != {"widget", "text"} for row in rows)):
        raise ValidationError("Summary sentences have an unexpected shape.")
    shown = [_shown(section["text"]) for section in widget_sections(document, language)]
    kept, dropped = [], dict.fromkeys(DROP_REASONS, 0)
    for row in rows:
        widget = row["widget"]
        if type(widget) is not int or not 1 <= widget <= len(shown):
            dropped["unknown_widget"] += 1
            continue
        text = _clean_sentence(row["text"])
        if text is None:
            dropped["text_refused"] += 1
        elif not _numbers_shown(text, language, *shown[widget - 1]):
            dropped["number_not_in_widget"] += 1
        elif len(kept) >= MAX_SENTENCES:
            dropped["over_limit"] += 1
        else:
            kept.append({"widget": widget, "text": text})
    return kept, {reason: count for reason, count in dropped.items() if count}


def stored_sentences_valid(document, sentences, language):
    """Stored text passes every check unchanged (the model guard and every email render ask this)."""
    try:
        kept, dropped = check_sentences(document, sentences, language)
    except (ValidationError, KeyError, TypeError, IndexError):
        return False
    return 1 <= len(kept) and kept == sentences and not dropped


def summary_joins(document, language, summary):
    """Only an approved summary of this document in this language whose stored text is still intact joins an email."""
    return (summary.state == ProjectReportSummary.State.APPROVED and summary.language == language
            and summary.document_id == getattr(document, "pk", None)
            and summary.sentences_sha256 == sentences_digest(summary.document_id, language, summary.sentences)
            and stored_sentences_valid(document, summary.sentences, language))


def record_draft(*, document, language, rows):
    """Store one checked draft (C10.3c2's job hands the model's rows here); refused rows are only counted.

    The check reads the document as stored: PostgreSQL orders the widget keys, so the figures an email shows come from
    the stored copy, never from an unsaved in-memory one."""
    document = ProjectReportDocument.objects.get(pk=document.pk)
    kept, dropped = check_sentences(document, rows, language)
    if not kept:
        raise ValidationError("No drafted sentence passed the checks.")
    with transaction.atomic():
        if ProjectReportSummary.objects.filter(document=document, language=language,
                                               state__in=ProjectReportSummary.OPEN).exists():
            raise ValidationError("This report already has an open summary in that language.")
        try:
            with transaction.atomic():
                return ProjectReportSummary.objects.create(
                    project_id=document.project_id, document=document, language=language, sentences=kept,
                    sentences_sha256=sentences_digest(document.pk, language, kept), dropped=dropped)
        except IntegrityError:
            raise ValidationError("This report already has an open summary in that language.") from None


def review_summary(*, project, actor, summary_id, decision, sentences_sha256):
    """An owner or admin approves or rejects the exact shown draft, or withdraws an approved summary."""
    if (decision not in DECISIONS or type(summary_id) is not int or summary_id < 1
            or type(sentences_sha256) is not str or len(sentences_sha256) != 64):
        raise ValidationError("Review the summary as it was shown.")
    before, after = DECISIONS[decision]
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        _authority(organization, project, actor)
        summary = (ProjectReportSummary.objects.select_for_update().select_related("document")
                   .filter(pk=summary_id, project=project).first())
        if summary is None:
            raise PermissionDenied
        if summary.sentences_sha256 != sentences_sha256:
            raise ValidationError("The summary changed since it was shown; reload it.")
        if summary.state == after:
            return summary  # the same decision again (a double click) changes nothing
        if summary.state != before:
            raise ValidationError("This summary was already reviewed.")
        now = timezone.now()
        if decision == "withdraw":
            summary.withdrawn_by, summary.withdrawn_at = actor, now
        else:
            summary.reviewed_by, summary.reviewed_at = actor, now
        summary.state = after
        summary.save()
        return summary
