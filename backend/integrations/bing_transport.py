"""Fixed Bing Webmaster hosts, pinned public DNS/TLS, bounded JSON and categorical errors."""
import http.client
import json
import ssl
import time
from urllib.parse import urlencode
from django.views.decorators.debug import sensitive_variables
from config.read_scope import boundary

from jobs.crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _host_header,
    _read_body, _remaining, _resolve_public_addresses, _set_socket_timeout, _system_resolver)
from .search_console_transport import _reject_constant, _unique_object

METHODS = frozenset({"GetUserSites", "GetRankAndTrafficStats", "GetQueryStats", "GetCrawlStats", "GetFeeds"})
TOKEN_PATH = "/webmasters/oauth/token"


class BingError(Exception):
    def __init__(self, category):
        self.category = category
        super().__init__(category)


@sensitive_variables()
@boundary
def bing_json(method=None, *, params=None, token=None, api_key=None, form=None, checkpoint, limit=262144):
    """One read-only API method, or the OAuth token form when ``form`` is given; never logs the URL."""
    from .bing_auth import credential
    if not callable(checkpoint) or (form is None) == (method is None):
        raise BingError("invalid_request")
    if form is not None:
        host, path, body = "www.bing.com", TOKEN_PATH, urlencode(form).encode()
    else:
        if method not in METHODS or (token is None) == (api_key is None) or params is not None and (
            type(params) is not dict or set(params) - {"siteUrl"}):
            raise BingError("invalid_request")
        query = dict(params or {})
        if api_key is not None:
            query["apikey"] = credential(api_key, limit=128)
        else:
            credential(token)
        # API-key samples use ssl.bing.com; the OAuth sample uses www.bing.com (live verification pending).
        host = "ssl.bing.com" if api_key is not None else "www.bing.com"
        path, body = f"/webmaster/api.svc/json/{method}" + ("?" + urlencode(query) if query else ""), None
    deadline = time.monotonic() + 20
    connection = None
    try:
        checkpoint()
        addresses = _resolve_public_addresses(host, 443, resolver=_system_resolver, timeout=_remaining(deadline, time.monotonic))
        checkpoint()
        connection = _connection_factory("https", addresses[0], host, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        checkpoint()
        headers = {"Host": _host_header(host, 443, "https"), "Accept": "application/json",
            "Accept-Encoding": "identity", "Connection": "close"}
        if body is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        elif token is not None:
            headers["Authorization"] = "Bearer " + token
        connection.request("GET" if body is None else "POST", path, body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        if response.status != 200:
            raise BingError("redirect_denied" if 300 <= response.status < 400 else
                "authorization_unavailable" if response.status in {400, 401, 403} else
                "quota_limited" if response.status == 429 else "provider_unavailable")
        headers = {name.lower(): value.strip() for name, value in response.getheaders()}
        if headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise BingError("malformed_response")
        raw = _read_body(response, headers, max_bytes=limit, deadline=deadline, clock=time.monotonic, connection=connection)
        payload = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(payload) is not dict:
            raise BingError("malformed_response")
        return payload
    except BingError:
        raise
    except FetchDenied:
        raise BingError("egress_denied") from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise BingError("network_unavailable") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise BingError("malformed_response") from None
    finally:
        if connection is not None:
            connection.close()
