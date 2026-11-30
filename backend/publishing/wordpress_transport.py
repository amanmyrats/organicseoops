"""WordPress REST API over HTTPS to one verified project site: fixed paths, public addresses, no redirects."""
import base64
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
POST_FIELDS = {"title", "content", "excerpt", "status"}
OPERATIONS = {
    # name: (method, path pattern relative to the site's /wp-json root, expected status)
    "me": ("GET", r"/wp/v2/users/me\?context=edit", 200),
    "introspect": ("GET", r"/wp/v2/users/me/application-passwords/introspect", 200),
    "revoke": ("DELETE", r"/wp/v2/users/me/application-passwords/[0-9a-f-]{36}", 200),
    "create": ("POST", r"/wp/v2/posts", 201),
    "update": ("POST", r"/wp/v2/posts/[1-9][0-9]{0,15}", 200),
    "find": ("GET", r"/wp/v2/posts\?[A-Za-z0-9_=&%.,-]{1,400}", 200),
}


class WordPressError(Exception):
    def __init__(self, category):
        self.category = category
        super().__init__(category)


def find_query(marker):
    """Search drafts and posts for one publication marker; WordPress full-text search covers raw content."""
    return "/wp/v2/posts?" + urlencode({"search": marker, "status": "draft,pending,private,future,publish",
        "context": "edit", "per_page": "5", "_fields": "id,status,link,modified_gmt,content"})


@sensitive_variables("username", "password", "headers")
@boundary
def wordpress_request(site_url, operation, path, *, username, password, checkpoint, payload=None, before_send=None):
    if operation not in OPERATIONS:
        raise WordPressError("invalid_request")
    method, pattern, expected = OPERATIONS[operation]
    parts = urlsplit(site_url)
    if (parts.scheme != "https" or not parts.hostname or parts.port not in {None, 443} or parts.query or parts.fragment
        or parts.username or parts.password or not re.fullmatch(pattern, path)
        or type(username) is not str or not re.fullmatch(r"[A-Za-z0-9 _.@-]{1,60}", username)
        or type(password) is not str or not re.fullmatch(r"[A-Za-z0-9 ]{16,64}", password)):
        raise WordPressError("invalid_request")
    body = None
    if method == "POST":
        if (type(payload) is not dict or set(payload) != POST_FIELDS or payload["status"] not in {"draft", "publish"}
            or not callable(before_send)):
            raise WordPressError("invalid_publication_request")
        body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
        if len(body) > 400000:
            raise WordPressError("publication_request_limit")
    elif payload is not None:
        raise WordPressError("invalid_request")
    host = parts.hostname
    headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close", "Host": host,
        "User-Agent": USER_AGENT, "Authorization": "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()}
    if body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    target = quote(parts.path.rstrip("/"), safe="/-._~") + "/wp-json" + path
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
        if response.status != expected:
            # A rejected write (4xx except throttling) created nothing; anything else stays uncertain.
            if response.status in {401, 403}:
                raise WordPressError("authorization_unavailable")
            if response.status in {400, 404, 409, 410, 413, 415, 422}:
                raise WordPressError("request_rejected")
            raise WordPressError("quota_limited" if response.status == 429 else "provider_unavailable")
        response_headers = {name.lower(): value.strip() for name, value in response.getheaders()}
        if response_headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise WordPressError("malformed_response")
        raw = _read_body(response, response_headers, max_bytes=1048576, deadline=deadline, clock=time.monotonic, connection=connection)
        value = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(value) not in {dict, list}:
            raise WordPressError("malformed_response")
        return value
    except WordPressError:
        raise
    except FetchDenied:
        raise WordPressError("egress_denied") from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise WordPressError("request_outcome_unknown") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise WordPressError("malformed_response") from None
    finally:
        if connection is not None:
            connection.close()
