"""CI-10 C10.3a: approved email delivery of one stored report document (`report-email-delivery-v1`).

Nothing here runs on a schedule or a state change. An owner or admin previews the exact message, acknowledges that it
goes outside the organization, and approves its sha256 for one address; the platform then sends those stored bytes
once. Network calls never run inside a database transaction: the row moves to ``sending`` and commits before the mail
leaves, so a crash afterwards is ``unknown``, never a retry. Recovery only closes stale rows; it never sends.

The text is rendered deterministically from the frozen document (no link, no token, no attachment). The only AI text
is a summary a person approved in that language (C10.3c, `report_summary.py`), re-checked against the document here.
Only numbers, booleans, dates and short code-style tokens of widget ``data`` are shown, lists only as counts, so
crawled or provider strings (Search Console queries, backlink hosts) never reach the subject or body. Each widget's and
comparison's evidence label is shown in the message language from ``EVIDENCE_LABELS`` (an unmapped code-shaped label
as it is; anything else is dropped).
"""
from datetime import timedelta, timezone as utc
from hashlib import sha256
import math
import re

from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.core.mail import send_mail
from django.core.validators import validate_email
from django.db import IntegrityError, transaction
from django.utils import timezone

from tenancy.email_feedback import is_email_suppressed
from tenancy.models import AuditEvent, AuditEventType, Organization, Project
from tenancy.services import Action, require_project_action

from .models import ProjectReportDocument
from .report_delivery_models import ProjectReportEmailDelivery, message_digest
from .send_to import clean_text
from .usage import UsageLimitError, require_billable_access

DELIVERY_METHOD = "report-email-delivery-v1"
QUEUED_TTL = timedelta(minutes=5)  # an approval that could not start in time is dropped, never sent late
STALE_SENDING = timedelta(minutes=2)
DAILY_CAP = 50
MAX_BODY_BYTES = 32768
MAX_DATA_LINES = 12
MAX_LIMITATIONS = 4
LANGUAGES = ("en", "tr")
REQUEST_PREFIX = "[OrganicSEOOps]"
TOKEN = re.compile(r"[a-z][a-z0-9_]{0,39}")
EVIDENCE_CODE = re.compile(r"[a-z][a-z0-9_]{0,79}")  # an unmapped code-defined label is shown as it is
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")

EVIDENCE_LABELS = {  # code-defined widget/comparison evidence label -> (English, Turkish); the caveat is the point
    "crawl_stored_facts_deterministic_check_not_ranking_proof": (
        "stored crawl facts checked by fixed rules; not proof of rankings",
        "kayıtlı tarama verileri sabit kurallarla denetlendi; sıralama kanıtı değildir"),
    "search_console_stored_provider_totals_top_rows_only": (
        "stored Search Console totals and top rows only",
        "yalnızca kayıtlı Search Console toplamları ve en üst satırlar"),
    "sampled_serp_rank_top_10_deterministic_not_traffic": (
        "sampled search result positions (top 10) by fixed rules; not traffic",
        "örneklenmiş arama sonucu sıraları (ilk 10), sabit kurallarla; trafik değildir"),
    "human_reviewed_api_text_samples_not_consumer_visibility": (
        "human-reviewed AI API answer samples; not what consumers see",
        "insan tarafından incelenmiş yapay zekâ API yanıt örnekleri; tüketicilerin gördüğü görünürlük değildir"),
    "provider_index_sample_first20_not_complete_profile": (
        "first 20 rows of a provider's index sample; not the complete backlink profile",
        "sağlayıcının dizin örneğinin ilk 20 satırı; tam geri bağlantı profili değildir"),
    "crawl_stored_facts_two_crawl_compare_not_ranking_proof": (
        "two stored crawls compared; not proof of rankings",
        "iki kayıtlı tarama karşılaştırıldı; sıralama kanıtı değildir"),
    "provider_index_sample_membership_compare_not_link_gain_or_loss": (
        "provider index samples compared by membership; not links gained or lost",
        "sağlayıcı dizin örnekleri üyeliğe göre karşılaştırıldı; kazanılan veya kaybedilen bağlantı değildir"),
}

KIND_LABELS = {  # code-defined widget kind -> (English, Turkish)
    "site_health": ("Site health", "Site sağlığı"),
    "search_console_summary": ("Search Console summary", "Search Console özeti"),
    "rank_overview": ("Rank overview", "Sıralama özeti"),
    "ai_visibility": ("AI visibility", "Yapay zekâ görünürlüğü"),
    "backlink_sample": ("Backlink sample", "Geri bağlantı örneği"),
    "crawl_changes": ("Crawl changes", "Tarama değişiklikleri"),
}
TEXT = {
    "en": {"intro": "{name} shared this report with you. Figures are frozen as of the dates shown.",
           "created": "Prepared on {date} (UTC)", "as_of": "As of", "unknown": "unknown", "evidence": "Evidence",
           "data": "Figures", "compare": "Compared with {date}", "limits": "Limitations", "yes": "yes", "no": "no",
           "items": "items", "none": "none",
           "summary": "Summary (drafted by AI from the figures below, then reviewed and approved by a member of {name}):",
           "section": "section {number}: {label}",
           "footer": "Approved for sending by a member of {name}. This message has no link, login or attachment."},
    "tr": {"intro": "{name} bu raporu sizinle paylaştı. Rakamlar, gösterilen tarihler itibarıyla sabitlenmiştir.",
           "created": "Hazırlanma tarihi: {date} (UTC)", "as_of": "Tarih", "unknown": "bilinmiyor",
           "evidence": "Kanıt", "data": "Rakamlar", "compare": "{date} ile karşılaştırma", "limits": "Sınırlamalar",
           "yes": "evet", "no": "hayır", "items": "kayıt", "none": "yok",
           "summary": ("Özet (aşağıdaki rakamlardan yapay zekâ ile taslak olarak hazırlandı, ardından {name} üyesi "
                       "tarafından incelenip onaylandı):"),
           "section": "bölüm {number}: {label}",
           "footer": "{name} üyesi tarafından gönderilmek üzere onaylandı. Bu iletide bağlantı, giriş veya ek yoktur."},
}


class _Refused(Exception):
    def __init__(self, category):
        super().__init__(category)
        self.category = category


class Superseded(Exception):
    """Another worker or decision already moved this delivery; stop without recording anything."""


def _safe_line(value, limit):
    text = clean_text(value, limit).replace("\n", " ")
    return "" if "://" in text or "www." in text.lower() else text


def _evidence_line(label, language):
    """The evidence label in the message language, or the code itself; anything not code-shaped is dropped."""
    if type(label) is not str:
        return ""
    if label in EVIDENCE_LABELS:
        return f"{TEXT[language]['evidence']}: {EVIDENCE_LABELS[label][LANGUAGES.index(language)]}"
    return f"{TEXT[language]['evidence']}: {label}" if EVIDENCE_CODE.fullmatch(label) else ""


def _data_lines(data, text, prefix="", depth=0, out=None):
    out = [] if out is None else out
    if type(data) is not dict:
        return out
    for key, value in data.items():
        if len(out) >= MAX_DATA_LINES:
            break
        if type(key) is not str or not TOKEN.fullmatch(key):
            continue
        name = prefix + key
        if type(value) is bool:
            out.append(f"{name}: {text['yes'] if value else text['no']}")
        elif type(value) in (int, float) and math.isfinite(value):
            out.append(f"{name}: {value}")
        elif type(value) is str and (TOKEN.fullmatch(value) or DATE.fullmatch(value)):
            out.append(f"{name}: {value}")
        elif type(value) is list:
            out.append(f"{name}: {len(value)} {text['items']}")
        elif type(value) is dict and depth < 2:
            _data_lines(value, text, name + ".", depth + 1, out)
    return out[:MAX_DATA_LINES]


def kind_label(widget, language):
    kind = widget["kind"]
    return KIND_LABELS.get(kind, (kind, kind))[LANGUAGES.index(language)] if TOKEN.fullmatch(kind) else "-"


def section_lines(widget, language):
    """One widget's email section. It is also all a report summary may draw on (C10.3c, `report_summary.py`)."""
    text = TEXT[language]
    as_of = widget["as_of"] if type(widget.get("as_of")) is str and DATE.fullmatch(widget["as_of"]) else text["unknown"]
    evidence = _evidence_line(widget.get("evidence_label"), language)
    lines = [f"== {kind_label(widget, language)} ==", f"{text['as_of']}: {as_of}"]
    if evidence:
        lines.append(evidence)
    figures = _data_lines(widget.get("data"), text)
    if figures:
        lines += [f"{text['data']}:"] + [f"  {line}" for line in figures]
    comparison = widget.get("comparison")
    if type(comparison) is dict:
        previous = comparison.get("previous_as_of")
        if type(previous) is str and DATE.fullmatch(previous):
            lines.append(text["compare"].format(date=previous) + ":")
            compared = _evidence_line(comparison.get("evidence_label"), language)
            if compared:
                lines.append(f"  {compared}")
            lines += [f"  {line}" for line in _data_lines(comparison.get("data"), text)]
    limits = [line for line in (_safe_line(item, 300) for item in (widget.get("limitations") or [])[:MAX_LIMITATIONS])
              if line]
    if limits:
        lines += [f"{text['limits']}:"] + [f"  - {line}" for line in limits]
    return lines


def render_message(document, language, summary=None):
    """(subject, body) for one stored document and, when given, its approved summary; deterministic and bounded."""
    from .report_summary import summary_joins

    if language not in LANGUAGES:
        raise ValidationError("Choose English or Turkish for the message.")
    text = TEXT[language]
    branding = document.branding if type(document.branding) is dict else {}
    name = _safe_line(branding.get("display_name"), 80) or "OrganicSEOOps"
    title = _safe_line(document.title, 120) or "Report"
    lines = [title, "", text["intro"].format(name=name), text["created"].format(date=document.created_at.astimezone(utc.utc).date().isoformat())]
    if summary is not None and summary_joins(document, language, summary):
        lines += ["", text["summary"].format(name=name)] + [
            f"  - {sentence['text']} ({text['section'].format(number=sentence['widget'], label=kind_label(document.widgets[sentence['widget'] - 1], language))})"
            for sentence in summary.sentences]
    for widget in document.widgets:
        lines += [""] + section_lines(widget, language)
    lines += ["", text["footer"].format(name=name)]
    body = "\n".join(lines) + "\n"
    if len(body.encode()) > MAX_BODY_BYTES:
        raise ValidationError("The report is too large to send as one message.")
    return f"{REQUEST_PREFIX} {name}: {title}"[:200], body


def _recipient(value):
    if type(value) is not str or len(value) > 254:
        raise ValidationError("Choose a valid recipient address.")
    try:
        validate_email(value)
    except ValidationError:
        raise ValidationError("Choose a valid recipient address.") from None
    return value.strip().lower()


def _enabled():
    return bool(settings.REPORT_EMAIL_DELIVERY_ENABLED and settings.EMAIL_DELIVERY_ENABLED)


def _authority(organization, project, actor):
    """Owner/admin and billable access; the same authority gates external report links."""
    require_project_action(project=project, user=actor, action=Action.CREATE_EXTERNAL_SHARE)
    try:
        require_billable_access(organization=organization)
    except UsageLimitError:
        raise PermissionDenied from None


def approved_summary(document, language):
    from .report_summary_models import ProjectReportSummary
    return ProjectReportSummary.objects.filter(document=document, language=language, state="approved").first()


def preview(*, project, actor, document_id, recipient, language):
    from .report_summary import summary_joins

    if type(document_id) is not int or document_id < 1:
        raise ValidationError("Choose a report document of this project.")
    recipient = _recipient(recipient)
    organization = Organization.objects.get(pk=project.organization_id)
    _authority(organization, project, actor)
    document = ProjectReportDocument.objects.filter(pk=document_id, project=project).first()
    if document is None:
        raise PermissionDenied
    summary = approved_summary(document, language)
    subject, body = render_message(document, language, summary)
    return {"recipient": recipient, "language": language, "subject": subject, "body": body,
            "message_sha256": message_digest(recipient, language, subject, body), "body_bytes": len(body.encode()),
            "summary_id": summary.pk if summary is not None and summary_joins(document, language, summary) else None,
            "enabled": _enabled(),
            "disclosure": ("This message leaves your organization. The recipient can forward it and a sent email "
                           "cannot be recalled.")}


def queue_delivery(*, project, actor, document_id, recipient, language, message_sha256,
                   acknowledge_external_delivery, resend_of=None, request_id=""):
    """One approved send. The same approval again (a double click, a retried request) returns the same delivery."""
    if (type(document_id) is not int or document_id < 1 or type(message_sha256) is not str
            or len(message_sha256) != 64 or acknowledge_external_delivery is not True
            or resend_of is not None and type(resend_of) is not int):
        raise ValidationError("Acknowledge that the report leaves your organization and approve the previewed message.")
    recipient = _recipient(recipient)
    if not _enabled():
        raise ValidationError("Report email delivery is not enabled on this platform.")
    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=project.organization_id)
        project = Project.objects.select_for_update().get(pk=project.pk, organization=organization)
        _authority(organization, project, actor)
        document = ProjectReportDocument.objects.filter(pk=document_id, project=project).first()
        if document is None:
            raise PermissionDenied
        if is_email_suppressed(recipient):
            raise ValidationError("This address cannot receive email.")
        subject, body = render_message(document, language, approved_summary(document, language))
        if message_digest(recipient, language, subject, body) != message_sha256:
            raise ValidationError("The message changed since the preview; preview it again.")
        attempt, destination = 1, f"report-email:{document.pk}:{recipient}"
        if resend_of is not None:
            prior = ProjectReportEmailDelivery.objects.select_for_update().filter(
                pk=resend_of, project=project, document=document, recipient=recipient,
                message_sha256=message_sha256).first()
            if prior is None or prior.state not in ProjectReportEmailDelivery.RESENDABLE:
                raise ValidationError("Only a failed or unknown delivery of this message can be re-sent.")
            again = ProjectReportEmailDelivery.objects.filter(retry_of=prior.pk).first()
            if again is not None:
                return again
            attempt, destination = prior.attempt + 1, f"{destination}:attempt:{prior.attempt + 1}"
        key = sha256(f"{DELIVERY_METHOD}|{project.pk}|{destination}|{message_sha256}".encode()).hexdigest()
        existing = ProjectReportEmailDelivery.objects.filter(delivery_key=key).first()
        if existing is not None:
            return existing
        since = timezone.now() - timedelta(hours=24)
        if ProjectReportEmailDelivery.objects.filter(project=project, created_at__gte=since).count() >= DAILY_CAP:
            raise ValidationError("This project reached the daily limit of report emails.")
        now = timezone.now()
        try:
            with transaction.atomic():
                delivery = ProjectReportEmailDelivery.objects.create(
                    project=project, document=document, actor=actor, recipient=recipient, language=language,
                    subject=subject, body=body, message_sha256=message_sha256, delivery_key=key, attempt=attempt,
                    retry_of=resend_of, acknowledged_at=now)
        except IntegrityError:
            return ProjectReportEmailDelivery.objects.get(delivery_key=key)
        AuditEvent.objects.create(organization=organization, project=project, actor=actor,
            event_type=AuditEventType.REPORT_SHARE_CREATED, request_id=request_id,
            details={"email_delivery_id": delivery.pk, "document_id": document.pk, "attempt": attempt,
                     "recipient_sha256": sha256(recipient.encode()).hexdigest()[:16]})
        transaction.on_commit(lambda: dispatch(delivery.pk))
        return delivery


def dispatch(delivery_id):
    from .tasks import send_report_email_task
    try:
        send_report_email_task.apply_async(args=[delivery_id], queue="default")
    except Exception:  # Broker unavailable: the row stays queued, nothing was sent, recovery drops it.
        pass


def _recheck(delivery_id):
    """Locked current authority: actor still owner/admin, billing, setting, address and stored text intact, approval fresh."""
    identity = ProjectReportEmailDelivery.objects.select_related("project").get(pk=delivery_id)
    organization = Organization.objects.select_for_update().get(pk=identity.project.organization_id)
    current = ProjectReportEmailDelivery.objects.select_for_update().select_related("project", "document").get(pk=delivery_id)
    if current.state != "queued":
        raise Superseded
    if not _enabled():
        raise _Refused("delivery_disabled")
    try:
        _authority(organization, current.project, current.actor)
    except PermissionDenied:
        raise _Refused("authority_changed") from None
    if is_email_suppressed(current.recipient):
        raise _Refused("address_suppressed")
    if message_digest(current.recipient, current.language, current.subject, current.body) != current.message_sha256:
        raise _Refused("message_changed")
    if current.created_at < timezone.now() - QUEUED_TTL:
        raise _Refused("approval_expired")
    return current


def _finish(delivery_id, *, state, error=""):
    with transaction.atomic():
        current = ProjectReportEmailDelivery.objects.select_for_update().get(pk=delivery_id)
        if state not in ProjectReportEmailDelivery.TRANSITIONS[current.state]:
            return current
        # A queryset update, so even a row whose stored text no longer matches its approval can be closed as failed.
        now = timezone.now()
        ProjectReportEmailDelivery.objects.filter(pk=delivery_id, state=current.state).update(
            state=state, error_category=error[:48], completed_at=now, updated_at=now)
        current.refresh_from_db()
        return current


def execute_delivery(delivery_id):
    """Send one approved message once; True only when the mail server accepted it."""
    if not transaction.get_autocommit():
        raise RuntimeError("Report email delivery requires its own committed transaction.")
    try:
        with transaction.atomic():
            current = _recheck(delivery_id)
            current.state, current.sent_at = "sending", timezone.now()
            current.save(update_fields=["state", "sent_at", "updated_at"])  # committed before the mail leaves
            recipient, subject, body = current.recipient, current.subject, current.body
    except (Superseded, ObjectDoesNotExist):
        return False
    except _Refused as refused:
        _finish(delivery_id, state="failed", error=refused.category)
        return False
    try:
        sent = send_mail(subject, body, None, [recipient], fail_silently=False)
    except Exception:
        sent = 0
    if sent == 1:
        _finish(delivery_id, state="sent")
        return True
    _finish(delivery_id, state="unknown", error="delivery_uncertain")
    return False


def recover_email_deliveries(*, limit=50):
    """Never sends: stale sending rows become unknown and stale queued approvals are dropped."""
    now = timezone.now()
    stale = list(ProjectReportEmailDelivery.objects.filter(state="sending", sent_at__lt=now - STALE_SENDING)
                 .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in stale:
        _finish(pk, state="unknown", error="worker_outcome_unknown")
    queued = list(ProjectReportEmailDelivery.objects.filter(state="queued", created_at__lt=now - QUEUED_TTL)
                  .order_by("pk").values_list("pk", flat=True)[:limit])
    for pk in queued:
        _finish(pk, state="failed", error="approval_expired")
    return {"unknown": len(stale), "expired": len(queued)}


def close_organization_report_emails(organization):
    """Closure (no mail): unstarted approvals are dropped."""
    now = timezone.now()
    ProjectReportEmailDelivery.objects.filter(project__organization=organization, state="queued").update(
        state="failed", error_category="organization_closed", completed_at=now, updated_at=now)
