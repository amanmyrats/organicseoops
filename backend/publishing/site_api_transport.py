"""Blog authoring v2 API over HTTPS to one staff-configured API base: fixed paths, public addresses, no redirects."""
import http.client
import json
import re
import ssl
import time
from urllib.parse import quote, urlencode, urlsplit

from django.views.decorators.debug import sensitive_variables
from config.read_scope import boundary
from jobs.crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _read_body,
    _remaining, _resolve_public_addresses, _set_socket_timeout, _system_resolver)
from integrations.search_console_transport import _reject_constant, _unique_object

USER_AGENT = "OrganicSEOOps-approved-publication"
OPERATIONS = {
    # name: (method, path pattern relative to the API base, expected status)
    "token": ("POST", r"/auth/integration-token/", 200),
    "structure": ("GET", r"/blogs/authoring/structure/", 200),
    "validate": ("POST", r"/blogs/authoring/posts/validate/", 200),
    "create": ("POST", r"/blogs/authoring/posts/", 201),
    "find": ("GET", r"/blogs/authoring/posts/\?[A-Za-z0-9_=&%.,-]{1,400}", 200),
}
MAX_REQUEST_BYTES = 400000
MAX_RESPONSE_BYTES = 4 * 1024 * 1024


class SiteApiError(Exception):
    def __init__(self, category, details=()):
        self.category = category
        self.details = list(details)
        super().__init__(category)


def find_query(slug):
    return "/blogs/authoring/posts/?" + urlencode({"search": slug, "page_size": "5"})


def remote_errors(value, prefix=""):
    """At most twenty short 'field: message' strings from an untrusted validation response."""
    found = []

    def walk(item, path, depth):
        if len(found) >= 20 or depth > 6:
            return
        if type(item) is dict:
            for key, child in list(item.items())[:40]:
                walk(child, f"{path}.{key}" if path else str(key), depth + 1)
        elif type(item) is list:
            for index, child in enumerate(item[:40]):
                walk(child, f"{path}[{index}]" if type(child) in {dict, list} else path, depth + 1)
        elif type(item) is str:
            text = re.sub(r"\s+", " ", item).strip()[:240]
            if text:
                found.append(f"{path[:120]}: {text}" if path else text)

    walk(value, prefix, 0)
    return found


@sensitive_variables("token", "payload", "headers", "body")
@boundary
def site_api_request(api_base_url, operation, path, *, token=None, payload=None, checkpoint, before_send=None):
    if operation not in OPERATIONS:
        raise SiteApiError("invalid_request")
    method, pattern, expected = OPERATIONS[operation]
    parts = urlsplit(api_base_url)
    if (parts.scheme != "https" or not parts.hostname or parts.port not in {None, 443} or parts.query or parts.fragment
        or parts.username or parts.password or not re.fullmatch(pattern, path)
        or (operation == "token") == (token is not None)
        or token is not None and (type(token) is not str or not re.fullmatch(r"[A-Za-z0-9._-]{16,4096}", token))):
        raise SiteApiError("invalid_request")
    body = None
    if method == "POST":
        if type(payload) is not dict or operation == "create" and not callable(before_send):
            raise SiteApiError("invalid_publication_request")
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
        if len(body) > MAX_REQUEST_BYTES:
            raise SiteApiError("publication_request_limit")
    elif payload is not None:
        raise SiteApiError("invalid_request")
    host = parts.hostname
    headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close", "Host": host,
               "User-Agent": USER_AGENT}
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    target = quote(parts.path.rstrip("/"), safe="/-._~") + path
    deadline, connection = time.monotonic() + 20, None
    try:
        checkpoint()
        addresses = _resolve_public_addresses(host, 443, resolver=_system_resolver, timeout=_remaining(deadline, time.monotonic))
        checkpoint()
        connection = _connection_factory("https", addresses[0], host, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        checkpoint()
        if before_send is not None:
            before_send()
        connection.request(method, target, body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        response_headers = {name.lower(): value.strip() for name, value in response.getheaders()}
        is_json = response_headers.get("content-type", "").split(";", 1)[0].strip().lower() == "application/json"
        if response.status != expected:
            # A rejected request (4xx except throttling) changed nothing on the site; anything else stays uncertain.
            if response.status in {401, 403}:
                raise SiteApiError("authorization_unavailable")
            if response.status in {400, 404, 409, 413, 415, 422}:
                details = []
                if response.status == 400 and is_json:
                    try:
                        raw = _read_body(response, response_headers, max_bytes=262144, deadline=deadline,
                                         clock=time.monotonic, connection=connection)
                        details = remote_errors(json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant))
                    except Exception:  # The status alone already proves rejection; details are optional.
                        details = []
                raise SiteApiError("request_rejected", details)
            raise SiteApiError("quota_limited" if response.status == 429 else "provider_unavailable")
        if not is_json:
            raise SiteApiError("malformed_response")
        raw = _read_body(response, response_headers, max_bytes=MAX_RESPONSE_BYTES, deadline=deadline,
                         clock=time.monotonic, connection=connection)
        value = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(value) is not dict:
            raise SiteApiError("malformed_response")
        return value
    except SiteApiError:
        raise
    except FetchDenied:
        raise SiteApiError("egress_denied") from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise SiteApiError("request_outcome_unknown") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise SiteApiError("malformed_response") from None
    finally:
        if connection is not None:
            connection.close()
