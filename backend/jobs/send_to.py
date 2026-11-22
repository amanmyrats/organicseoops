"""C11.1a: the exact message a person approves when sending a Finding or an Action to a task tool.

Pure functions, no network and no database writes. A later task owns the destinations (webhook, GitHub Issues), the
delivery log and the endpoints; this module only builds, bounds, signs and de-duplicates the message so every
destination sends byte-identical, project-scoped, secret-free content.

Text from crawled pages, imports and provider output is untrusted: it is stripped of control characters, bounded and
carried as data, never as markup or instructions.
"""
from hashlib import sha256
import hmac
import ipaddress
import json
import re
from urllib.parse import urlsplit

from django.core.exceptions import PermissionDenied, ValidationError

SCHEMA = "organicseoops.send-to.v1"
SOURCE_TYPES = ("finding", "action")
MAX_TITLE = 200
MAX_BODY = 4000
MAX_URLS = 20
MAX_URL_LENGTH = 512
MAX_MESSAGE_BYTES = 16384
MAX_WEBHOOK_URL = 512
# Hosts that can only name an internal service. The sender still resolves the name and refuses non-public addresses.
_INTERNAL_SUFFIXES = (".local", ".localhost", ".internal", ".intranet", ".lan", ".home", ".corp", ".test", ".invalid")
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f  ‪-‮⁦-⁩]")
_SURROGATE = re.compile(r"[\ud800-\udfff]")  # a lone surrogate from JSON cannot be stored or encoded as UTF-8
_HOST_LABEL = re.compile(r"(?!-)[a-z0-9-]{1,63}(?<!-)")


def clean_text(value, limit):
    """Untrusted text as one bounded plain string: control and bidi characters removed, whitespace kept single."""
    if type(value) is not str:
        return ""
    text = _SURROGATE.sub("", _CONTROL.sub("", value)).replace("\r\n", "\n").replace("\r", "\n")
    text = "\n".join(re.sub(r"[ \t]+", " ", line).strip() for line in text.split("\n"))
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "…"


def _urls(values):
    found = []
    for value in values if type(values) is list else []:
        if type(value) is str and len(value) <= MAX_URL_LENGTH and urlsplit(value).scheme in {"http", "https"}:
            found.append(clean_text(value, MAX_URL_LENGTH))
        if len(found) == MAX_URLS:
            break
    return found


def _same_project(project, item):
    if getattr(item, "project_id", None) != project.pk:
        raise PermissionDenied("Only this project's findings and actions can be sent.")


def finding_message(project, finding, opportunity=None):
    """`opportunity` is the finding's latest human review in this project, when there is one."""
    _same_project(project, finding)
    if opportunity is not None:
        _same_project(project, opportunity)
        if opportunity.finding_id != finding.pk:
            raise PermissionDenied("The review belongs to another finding.")
    subject = clean_text(finding.subject, 300)
    facts = {"detector": clean_text(finding.detector, 80), "method_version": clean_text(finding.method_version, 64),
             "confidence": clean_text(finding.confidence, 40), "subject": subject,
             "detected_at": finding.detected_at.isoformat() if finding.detected_at else None}
    if opportunity is not None:
        facts["review"] = {"priority": opportunity.priority, "estimated_effort": opportunity.estimated_effort,
                           "business_relevance": opportunity.business_relevance,
                           "reason": clean_text(opportunity.review_reason, 240), "revision": opportunity.revision}
    lines = [f"Detector: {facts['detector']} ({facts['method_version']})", f"Subject: {subject}",
             f"Confidence: {facts['confidence']}. This is an automated candidate, not proven business value."]
    if opportunity is not None:
        review = facts["review"]
        lines.append(f"Reviewed priority: {review['priority']}; effort {review['estimated_effort']}; "
                     f"relevance {review['business_relevance']}. Reason: {review['reason']}")
    return _message("finding", finding.pk, None, project, f"SEO finding: {facts['detector']} on {subject}", lines, facts)


def action_message(project, review):
    """`review` is the action's current revision."""
    _same_project(project, review)
    urls = _urls(review.affected_urls)
    facts = {"action_id": str(review.action_id), "revision": review.revision, "state": review.state,
             "action_kind": review.action_kind, "affected_urls": urls,
             "acceptance_criteria": clean_text(review.acceptance_criteria, 500), "reason": clean_text(review.reason, 500)}
    lines = [f"Action: {facts['action_kind']} ({facts['state']})", f"Why: {facts['reason']}",
             f"Done when: {facts['acceptance_criteria']}"]
    if urls:
        lines.append("Affected URLs:\n" + "\n".join(f"- {url}" for url in urls))
    lines.append("Approved for manual work only; the website is not changed automatically.")
    return _message("action", review.pk, str(review.action_id), project,
                    f"SEO action: {facts['action_kind']} {urls[0] if urls else ''}".strip(), lines, facts)


def _message(source_type, source_pk, source_key, project, title, lines, facts):
    message = {"schema": SCHEMA,
               "source": {"type": source_type, "id": source_key or str(source_pk), "project_id": project.pk},
               "title": clean_text(title, MAX_TITLE), "body": clean_text("\n".join(lines), MAX_BODY), "facts": facts}
    if len(canonical_body(message)) > MAX_MESSAGE_BYTES:
        raise ValidationError("The message is over the size limit.")
    return message


ISSUE_SCHEMA = "organicseoops.send-to.github-issue.v1"
ISSUE_TITLE_LIMIT = 256
_BACKTICKS = re.compile(r"`+")


def issue_title(text):
    """One line; `@` and `#` become visible full-width signs so crawled text can't mention people or link issues."""
    title = " ".join(clean_text(text, ISSUE_TITLE_LIMIT).split()).replace("@", "＠").replace("#", "＃")
    return title[:ISSUE_TITLE_LIMIT].rstrip()


def issue_message(message):
    """The exact GitHub issue a person approves for one message (C11.1c2): its hash is what is approved and sent.

    A platform-written line, then the message body as plain text inside a code fence one backtick longer than any
    backtick run in it, so the text can't close the fence, mention people (`@name`) or cross-link (`#123`).
    """
    from integrations.repository_transport import issue_payload_valid
    source, body = message["source"], message["body"]
    fence = "`" * max(3, max((len(run) for run in _BACKTICKS.findall(body)), default=0) + 1)
    header = _task_note(source)
    rendered = {"schema": ISSUE_SCHEMA, "source": dict(source), "title": issue_title(message["title"]),
                "body": f"{header}\n\n{fence}text\n{body}\n{fence}\n"}
    if not issue_payload_valid({"title": rendered["title"], "body": rendered["body"]}):
        raise ValidationError("This message can't be shown as a GitHub issue.")
    return rendered


TRELLO_SCHEMA = "organicseoops.send-to.trello-card.v1"
JIRA_SCHEMA = "organicseoops.send-to.jira-issue.v1"
TASK_TITLE_LIMIT = 200
_JIRA_SITE = re.compile(r"(?!-)[a-z0-9-]{1,63}(?<!-)\.atlassian\.net")
_JIRA_PROJECT_KEY = re.compile(r"[A-Z][A-Z0-9_]{0,31}")
_DIGITS = re.compile(r"[0-9]{1,20}")
_TRELLO_ID = re.compile(r"[A-Za-z0-9]{8,64}")
# Credentials are bounded by length and charset only (their formats are the provider's to change). Header-safe:
# Trello values sit inside a quoted header parameter, so they are plain letters and digits.
_TRELLO_SECRET = re.compile(r"[A-Za-z0-9]{16,256}")
_HEADER_TOKEN = re.compile(r"[\x21-\x7e]{8,512}")
_EMAIL = re.compile(r"[\x21-\x39\x3b-\x3f\x41-\x7e]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")  # no `:` (Basic auth)


def task_tool_target(kind, *, site="", project_key="", issue_type_id="", list_id=""):
    """The checked target of a Jira Cloud project (site, key, issue type) or a Trello list; nothing else is stored."""
    values = (site, project_key, issue_type_id, list_id)
    if any(type(value) is not str for value in values):
        raise ValidationError("Enter the destination as plain text.")
    if kind == "jira":
        site = site.strip().lower().rstrip(".")
        project_key, issue_type_id = project_key.strip(), issue_type_id.strip()
        if not _JIRA_SITE.fullmatch(site):
            raise ValidationError("Use your Jira Cloud site name, like your-team.atlassian.net.")
        if not _JIRA_PROJECT_KEY.fullmatch(project_key):
            raise ValidationError("Use the Jira project key in capital letters, like SEO.")
        if not _DIGITS.fullmatch(issue_type_id):
            raise ValidationError("Use the numeric id of the Jira issue type.")
        if list_id:
            raise ValidationError("A Jira destination has no Trello list.")
        return {"site": site, "project_key": project_key, "issue_type_id": issue_type_id, "list_id": ""}
    if kind == "trello":
        list_id = list_id.strip()
        if site or project_key or issue_type_id:
            raise ValidationError("A Trello destination is only a list.")
        if not _TRELLO_ID.fullmatch(list_id):
            raise ValidationError("Use the id of the Trello list.")
        return {"site": "", "project_key": "", "issue_type_id": "", "list_id": list_id}
    raise ValidationError("Choose Jira or Trello.")


def task_tool_credentials(kind, credentials):
    """The exact credential fields a kind takes, checked for shape only; no network call proves them here."""
    expected = {"jira": {"email", "api_token"}, "trello": {"api_key", "token"}}.get(kind)
    if (expected is None or type(credentials) is not dict or set(credentials) != expected
            or any(type(value) is not str for value in credentials.values())):
        raise ValidationError("Enter the credentials this destination needs.")
    if kind == "jira":
        email, token = credentials["email"].strip(), credentials["api_token"].strip()
        if len(email) > 254 or not _EMAIL.fullmatch(email):
            raise ValidationError("Enter the email address of your Atlassian account.")
        if not _HEADER_TOKEN.fullmatch(token):
            raise ValidationError("Enter the Atlassian API token as shown when you created it.")
        return {"email": email, "api_token": token}
    key, token = credentials["api_key"].strip(), credentials["token"].strip()
    if not _TRELLO_SECRET.fullmatch(key) or not _TRELLO_SECRET.fullmatch(token):
        raise ValidationError("Enter the Trello API key and token as letters and digits only.")
    return {"api_key": key, "token": token}


def _task_title(text):
    """One line; `@` and `#` become visible full-width signs, as in GitHub titles."""
    title = " ".join(clean_text(text, TASK_TITLE_LIMIT).split()).replace("@", "＠").replace("#", "＃")
    return title[:TASK_TITLE_LIMIT].rstrip()


def _task_note(source):
    kind = "finding" if source["type"] == "finding" else "action"
    return (f"Sent from OrganicSEOOps by a project manager (SEO {kind} {clean_text(source['id'], 64)}). "
            "The approved message is quoted below as plain text and may contain text from crawled pages.")


def trello_card_message(message):
    """The exact Trello card (name, description) a person approves (C11.2): its hash is what is approved and sent.

    How Trello's markdown treats fences was not read, so the body is fenced and its `@`/`#` are neutralised as well.
    """
    source = message["source"]
    body = message["body"].replace("@", "＠").replace("#", "＃")
    fence = "`" * max(3, max((len(run) for run in _BACKTICKS.findall(body)), default=0) + 1)
    title = _task_title(message["title"])
    if not title:
        raise ValidationError("This message has no title to use as a Trello card name.")
    return {"schema": TRELLO_SCHEMA, "source": dict(source), "title": title,
            "body": f"{_task_note(source)}\n\n{fence}\n{body}\n{fence}\n"}


def jira_issue_message(message):
    """The exact Jira issue (summary, platform note, body text) a person approves (C11.2).

    Title and body stay strings; `jira_document` wraps them into the same Atlassian Document every time.
    """
    source = message["source"]
    title = _task_title(message["title"])
    if not title:
        raise ValidationError("This message has no title to use as a Jira summary.")
    return {"schema": JIRA_SCHEMA, "source": dict(source), "title": title, "note": _task_note(source),
            "body": message["body"]}


def jira_document(rendered):
    """Atlassian Document Format for an approved Jira message: the note as a paragraph, the body as a code block.

    A code block holds only text without marks, so the body can't carry links, mentions or formatting.
    """
    if rendered.get("schema") != JIRA_SCHEMA or type(rendered.get("note")) is not str \
            or type(rendered.get("body")) is not str or not rendered["body"]:
        raise ValidationError("Only an approved Jira message can be sent to Jira.")
    return {"type": "doc", "version": 1, "content": [
        {"type": "paragraph", "content": [{"type": "text", "text": rendered["note"]}]},
        {"type": "codeBlock", "content": [{"type": "text", "text": rendered["body"]}]},
    ]}


def canonical_body(message):
    """The exact bytes that are approved, signed and sent."""
    return json.dumps(message, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()


def sign(secret, timestamp, body):
    """`X-OrganicSEOOps-Signature` value: HMAC-SHA256 over `<unix seconds>.<body>`, so a replay needs a fresh timestamp."""
    if type(secret) is not str or len(secret) < 16 or type(timestamp) is not int or type(body) is not bytes:
        raise ValidationError("A signature needs a secret of at least 16 characters, an integer time and the body bytes.")
    return "sha256=" + hmac.new(secret.encode(), str(timestamp).encode() + b"." + body, sha256).hexdigest()


def verify(secret, timestamp, body, signature):
    return hmac.compare_digest(sign(secret, timestamp, body), signature or "")


def delivery_key(project, message, destination):
    """One approved send per project, source revision content and destination: a retry or a double click is the same key."""
    if message["source"]["project_id"] != project.pk:
        raise PermissionDenied("The message belongs to another project.")
    identity = {"project": project.pk, "destination": destination, "body": sha256(canonical_body(message)).hexdigest()}
    return sha256(json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def normalize_webhook_url(value):
    """HTTPS to one named public host on the default port: no credentials, query, fragment, IP literal or internal name.

    The sender repeats the public-address check when it resolves the name; this check only keeps bad targets from
    being stored.
    """
    if type(value) is not str or not 12 <= len(value) <= MAX_WEBHOOK_URL or value != value.strip() or not value.isascii() \
            or any(ord(char) < 33 for char in value):
        raise ValidationError("Use an https:// address of at most 512 plain characters.")
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:  # an unclosed IPv6 bracket or a non-numeric port
        raise ValidationError("Use the default HTTPS port.") from None
    host = (parts.hostname or "").lower().rstrip(".")
    if (parts.scheme != "https" or not host or port not in {None, 443} or parts.query or parts.fragment or parts.username
            or parts.password or "%" in parts.path or "\\" in value):
        raise ValidationError("Use https://host/path with the default port, no credentials, query or fragment.")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise ValidationError("Use a host name, not an IP address.")
    labels = host.split(".")
    if (len(host) > 253 or len(labels) < 2 or not all(_HOST_LABEL.fullmatch(label) for label in labels)
            or host.endswith(_INTERNAL_SUFFIXES) or labels[-1].isdigit()):
        raise ValidationError("Use a public host name.")
    return "https://" + host + (parts.path or "/")
