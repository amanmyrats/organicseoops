"""C11.1b: one signed POST of approved bytes to one project webhook: public addresses only, no redirects, 15 s."""
import http.client
import ssl
import time
from urllib.parse import urlsplit

from django.views.decorators.debug import sensitive_variables

from .crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _remaining,
                       _resolve_public_addresses, _set_socket_timeout, _system_resolver)
from .send_to import normalize_webhook_url, sign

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
