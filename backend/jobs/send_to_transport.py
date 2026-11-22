"""C11.1b: one signed POST of approved bytes to one project webhook: public addresses only, no redirects, 15 s.

C11.2b: the same transport rules for one Trello card on the pinned Trello API host.
"""
import http.client
import json
import re
import ssl
import time
from urllib.parse import urlsplit

from django.views.decorators.debug import sensitive_variables

from integrations.search_console_transport import _reject_constant, _unique_object

from .crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _read_body, _remaining,
                       _resolve_public_addresses, _set_socket_timeout, _system_resolver)
from .send_to import _TRELLO_ID, _TRELLO_SECRET, normalize_webhook_url, sign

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


@sensitive_variables("credentials", "headers")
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
    deadline, connection, sent = time.monotonic() + DEADLINE_SECONDS, None, False
    try:
        checkpoint()
        addresses = _resolve_public_addresses(TRELLO_HOST, 443, resolver=_system_resolver,
                                              timeout=_remaining(deadline, time.monotonic))
        connection = _connection_factory("https", addresses[0], TRELLO_HOST, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        checkpoint()
        before_send()  # committed as `sending` before any request byte leaves
        sent = True
        headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close",
                   "Content-Type": "application/json", "Host": TRELLO_HOST, "User-Agent": USER_AGENT,
                   "Authorization": f'OAuth oauth_consumer_key="{credentials["api_key"]}", '
                                    f'oauth_token="{credentials["token"]}"'}
        connection.request("POST", "/1/cards", body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        status = response.status
        status_class = f"{status // 100}xx" if 200 <= status < 600 else ""
        if status in TRELLO_REFUSALS:
            raise SendToError(TRELLO_REFUSALS[status], sent=True, status_class=status_class)
        if status != 200:
            raise SendToError("provider_outcome_unknown", sent=True, status_class=status_class)
        response_headers = {key.lower(): value.strip() for key, value in response.getheaders()}
        if response_headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise SendToError("item_receipt_unavailable", sent=True, status_class="2xx")
        raw = _read_body(response, response_headers, max_bytes=MAX_RESPONSE_BYTES, deadline=deadline,
                         clock=time.monotonic, connection=connection)
        try:
            card = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        except (ValueError, TypeError, UnicodeError, RecursionError):
            raise SendToError("item_receipt_unavailable", sent=True, status_class="2xx") from None
        return trello_receipt(card, list_id=list_id)
    except SendToError:
        raise
    except FetchDenied:
        raise SendToError("egress_denied", sent=sent) from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise SendToError("request_outcome_unknown" if sent else "endpoint_unreachable", sent=sent) from None
    finally:
        if connection is not None:
            connection.close()
