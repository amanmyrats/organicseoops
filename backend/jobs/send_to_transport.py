"""C11.1b: one signed POST of approved bytes to one project webhook: public addresses only, no redirects, 15 s.

C11.2b: the same transport rules for one Trello card on the pinned Trello API host.
C11.2c: and for one Jira Cloud issue on the tool's own checked `<name>.atlassian.net` site.
"""
import base64
import http.client
import json
import re
import ssl
import time
from urllib.parse import urlsplit

from django.core.exceptions import ValidationError
from django.views.decorators.debug import sensitive_variables
from config.read_scope import boundary

from integrations.search_console_transport import _reject_constant, _unique_object

from .crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _read_body, _remaining,
                       _resolve_public_addresses, _set_socket_timeout, _system_resolver)
from .send_to import (_DIGITS, _EMAIL, _HEADER_TOKEN, _JIRA_PROJECT_KEY, _JIRA_SITE, _TRELLO_ID, _TRELLO_SECRET,
                      jira_document, normalize_webhook_url, sign)

USER_AGENT = "OrganicSEOOps-send-to"
DEADLINE_SECONDS = 15
MAX_RESPONSE_BYTES = 65536


class SendToError(Exception):
    """`sent` says whether request bytes may have reached the endpoint (an uncertain outcome)."""

    def __init__(self, category, *, sent, status_class=""):
        self.category, self.sent, self.status_class = category, sent, status_class
        super().__init__(category)


def outcome(status):
    """2xx is accepted; 3xx (never followed) and plain 4xx are refused; 408, 429 and 5xx may have been processed."""
    status_class = f"{status // 100}xx" if 200 <= status < 600 else ""
    if status_class == "2xx":
        return "sent", status_class, ""
    if status in {408, 429} or status_class == "5xx" or not status_class:
        return "unknown", status_class, "endpoint_outcome_unknown"
    return "failed", status_class, "endpoint_redirected" if status_class == "3xx" else "endpoint_refused"


@sensitive_variables("secret", "headers")
@boundary
def post_webhook(url, body, *, secret, delivery_id, checkpoint, before_send):
    """Returns (state, status_class, error). Raises SendToError for anything that is not an HTTP status."""
    url = normalize_webhook_url(url)
    if type(body) is not bytes or not callable(before_send):
        raise SendToError("invalid_request", sent=False)
    parts = urlsplit(url)
    host, deadline, connection, sent = parts.hostname, time.monotonic() + DEADLINE_SECONDS, None, False
    try:
        checkpoint()
        addresses = _resolve_public_addresses(host, 443, resolver=_system_resolver,
                                              timeout=_remaining(deadline, time.monotonic))
        connection = _connection_factory("https", addresses[0], host, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        checkpoint()
        # Committed before any request byte leaves: a crash after this point is an unknown outcome, never a retry.
        before_send()
        sent = True
        timestamp = int(time.time())
        headers = {"Content-Type": "application/json; charset=utf-8", "Accept-Encoding": "identity",
                   "Connection": "close", "Host": host, "User-Agent": USER_AGENT,
                   "X-OrganicSEOOps-Timestamp": str(timestamp), "X-OrganicSEOOps-Delivery": str(delivery_id),
                   "X-OrganicSEOOps-Signature": sign(secret, timestamp, body)}
        connection.request("POST", parts.path or "/", body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        result = outcome(response.status)
        try:
            response.read(MAX_RESPONSE_BYTES)  # Read and discarded: nothing from the endpoint is stored.
        except Exception:  # The status already decided the outcome.
            pass
        return result
    except SendToError:
        raise
    except FetchDenied:
        raise SendToError("egress_denied", sent=sent) from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise SendToError("request_outcome_unknown" if sent else "endpoint_unreachable", sent=sent) from None
    finally:
        if connection is not None:
            connection.close()


TRELLO_HOST = "api.trello.com"
JIRA_ISSUE_PATH = "/rest/api/3/issue"
_JIRA_ISSUE_ID = re.compile(r"[0-9]{1,20}")
# Read 2026-11-22 from the Jira Cloud OpenAPI spec (`createIssue`): 201 created; 400 missing/invalid fields or no
# permission, 401 bad or missing credentials, 403 no permission, 422 a configuration problem prevents creation. 429 is
# from the rate-limiting guide (C11.2a). A 404 is not documented for this operation, so it stays an unknown outcome.
JIRA_REFUSALS = {400: "request_refused", 401: "authorization_unavailable", 403: "authorization_unavailable",
                 422: "request_refused", 429: "quota_limited"}
_TRELLO_CARD_ID = re.compile(r"[0-9a-f]{24}")
_TRELLO_SHORT_URL = re.compile(r"https://trello\.com/c/[A-Za-z0-9]{6,32}")
# Read 2026-11-22 from Trello's status-code guide: these say the request was refused (bad fields, credentials, not
# allowed, unknown list, rate limit). Anything else after the request (409, 449 "unable to process every part", 5xx,
# another 2xx, a bad receipt) may have created a card, so it is an unknown outcome.
TRELLO_REFUSALS = {400: "request_refused", 401: "authorization_unavailable", 403: "authorization_unavailable",
                   404: "destination_not_found", 429: "quota_limited"}


def trello_receipt(value, *, list_id):
    """The created card in exactly the tool's list: its id and short link only (the long URL carries the card name)."""
    card_id = value.get("id") if type(value) is dict else None
    short_url = value.get("shortUrl") if type(value) is dict else None
    if (type(card_id) is not str or not _TRELLO_CARD_ID.fullmatch(card_id) or value.get("idList") != list_id
            or type(short_url) is not str or not _TRELLO_SHORT_URL.fullmatch(short_url)):
        raise SendToError("item_receipt_unavailable", sent=True, status_class="2xx")
    return {"key": card_id, "url": short_url}


@sensitive_variables("credentials", "authorization")
def create_trello_card(*, credentials, list_id, name, desc, checkpoint, before_send):
    """C11.2b: `POST https://api.trello.com/1/cards` with a JSON body; the key and token only in the OAuth header.

    Returns the receipt; raises SendToError (`sent` says whether request bytes may have reached Trello).
    """
    if (type(credentials) is not dict or set(credentials) != {"api_key", "token"}
            or any(type(value) is not str or not _TRELLO_SECRET.fullmatch(value) for value in credentials.values())
            or type(list_id) is not str or not _TRELLO_ID.fullmatch(list_id) or type(name) is not str or not name
            or type(desc) is not str or not desc or not callable(before_send)):
        raise SendToError("invalid_request", sent=False)
    body = json.dumps({"idList": list_id, "name": name, "desc": desc}, separators=(",", ":"), allow_nan=False).encode()
    authorization = f'OAuth oauth_consumer_key="{credentials["api_key"]}", oauth_token="{credentials["token"]}"'
    card = _post_task_json(TRELLO_HOST, "/1/cards", body, authorization=authorization, success=200,
                           refusals=TRELLO_REFUSALS, checkpoint=checkpoint, before_send=before_send)
    return trello_receipt(card, list_id=list_id)


@sensitive_variables("authorization", "headers")
@boundary
def _post_task_json(host, path, body, *, authorization, success, refusals, checkpoint, before_send):
    """One JSON POST to a pinned task-tool host (public addresses only, no redirects, 15 s, ≤64 KiB JSON answer).

    Returns the parsed answer of a `success` status; raises SendToError (`sent` says whether bytes may have left).
    """
    deadline, connection, sent = time.monotonic() + DEADLINE_SECONDS, None, False
    try:
        checkpoint()
        addresses = _resolve_public_addresses(host, 443, resolver=_system_resolver,
                                              timeout=_remaining(deadline, time.monotonic))
        connection = _connection_factory("https", addresses[0], host, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        checkpoint()
        before_send()  # committed as `sending` before any request byte leaves
        sent = True
        headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close",
                   "Content-Type": "application/json", "Host": host, "User-Agent": USER_AGENT,
                   "Authorization": authorization}
        connection.request("POST", path, body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        status = response.status
        status_class = f"{status // 100}xx" if 200 <= status < 600 else ""
        if status in refusals:
            raise SendToError(refusals[status], sent=True, status_class=status_class)
        if status != success:
            raise SendToError("provider_outcome_unknown", sent=True, status_class=status_class)
        response_headers = {key.lower(): value.strip() for key, value in response.getheaders()}
        if response_headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise SendToError("item_receipt_unavailable", sent=True, status_class="2xx")
        raw = _read_body(response, response_headers, max_bytes=MAX_RESPONSE_BYTES, deadline=deadline,
                         clock=time.monotonic, connection=connection)
        try:
            return json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        except (ValueError, TypeError, UnicodeError, RecursionError):
            raise SendToError("item_receipt_unavailable", sent=True, status_class="2xx") from None
    except SendToError:
        raise
    except FetchDenied:
        raise SendToError("egress_denied", sent=sent) from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise SendToError("request_outcome_unknown" if sent else "endpoint_unreachable", sent=sent) from None
    finally:
        if connection is not None:
            connection.close()


def jira_receipt(value, *, site, project_key):
    """The created issue in exactly the tool's project: its key and a link built from our own site (not `self`)."""
    issue_id = value.get("id") if type(value) is dict else None
    key = value.get("key") if type(value) is dict else None
    if (type(issue_id) is not str or not _JIRA_ISSUE_ID.fullmatch(issue_id) or type(key) is not str
            or not re.fullmatch(re.escape(project_key) + r"-[1-9][0-9]{0,17}", key)):
        raise SendToError("item_receipt_unavailable", sent=True, status_class="2xx")
    return {"key": key, "url": f"https://{site}/browse/{key}"}


@sensitive_variables("credentials", "authorization", "pair")
def create_jira_issue(*, credentials, site, project_key, issue_type_id, message, checkpoint, before_send):
    """C11.2c: `POST https://<site>/rest/api/3/issue` with the approved summary and its ADF description.

    The email and API token are sent only as Basic auth on the tool's own Jira Cloud site. Returns the receipt; raises
    SendToError (`sent` says whether request bytes may have reached Jira).
    """
    if (type(credentials) is not dict or set(credentials) != {"email", "api_token"}
            or type(credentials["email"]) is not str or len(credentials["email"]) > 254
            or not _EMAIL.fullmatch(credentials["email"]) or type(credentials["api_token"]) is not str
            or not _HEADER_TOKEN.fullmatch(credentials["api_token"])
            or type(site) is not str or not _JIRA_SITE.fullmatch(site)
            or type(project_key) is not str or not _JIRA_PROJECT_KEY.fullmatch(project_key)
            or type(issue_type_id) is not str or not _DIGITS.fullmatch(issue_type_id)
            or type(message) is not dict or type(message.get("title")) is not str or not message["title"]
            or "\n" in message["title"] or not callable(before_send)):
        raise SendToError("invalid_request", sent=False)
    try:
        description = jira_document(message)
    except ValidationError:
        raise SendToError("invalid_request", sent=False) from None
    fields = {"project": {"key": project_key}, "issuetype": {"id": issue_type_id}, "summary": message["title"],
              "description": description}
    body = json.dumps({"fields": fields}, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    pair = f"{credentials['email']}:{credentials['api_token']}".encode()
    authorization = "Basic " + base64.b64encode(pair).decode("ascii")
    issue = _post_task_json(site, JIRA_ISSUE_PATH, body, authorization=authorization, success=201,
                            refusals=JIRA_REFUSALS, checkpoint=checkpoint, before_send=before_send)
    return jira_receipt(issue, site=site, project_key=project_key)
