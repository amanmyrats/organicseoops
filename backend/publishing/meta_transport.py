"""Meta Graph API over HTTPS to the fixed graph.facebook.com host: allowlisted paths, bounded bodies, no redirects."""
import hashlib
import hmac
import http.client
import json
import re
import ssl
import time
from urllib.parse import urlencode

from django.views.decorators.debug import sensitive_variables
from config.read_scope import boundary
from jobs.crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _read_body,
    _remaining, _resolve_public_addresses, _set_socket_timeout, _system_resolver)
from integrations.search_console_transport import _reject_constant, _unique_object

HOST = "graph.facebook.com"
USER_AGENT = "OrganicSEOOps-approved-social"
ID = r"[0-9]{1,32}"
OPERATIONS = {
    "token": ("GET", r"/oauth/access_token"),
    "accounts": ("GET", r"/me/accounts"),
    "permissions": ("GET", r"/me/permissions"),
    "revoke": ("DELETE", r"/me/permissions"),
    "page": ("GET", rf"/{ID}"),
    "schedule": ("POST", rf"/{ID}/feed"),
    "post": ("GET", rf"/({ID}_)?{ID}"),
    "delete_post": ("DELETE", rf"/({ID}_)?{ID}"),
    "scheduled_posts": ("GET", rf"/{ID}/scheduled_posts"),
    "published_posts": ("GET", rf"/{ID}/published_posts"),
    "insights": ("GET", rf"/({ID}_)?{ID}/insights"),
}
QUOTA_CODES = {4, 17, 32, 613, 80001, 80004}


class MetaError(Exception):
    def __init__(self, category):
        self.category = category
        super().__init__(category)


def appsecret_proof(token, secret):
    return hmac.new(secret.encode(), token.encode(), hashlib.sha256).hexdigest()


def _graph_error(raw):
    try:
        error = json.loads(raw).get("error")
        return int(error.get("code")) if type(error) is dict else None
    except (ValueError, TypeError, AttributeError):
        return None


@sensitive_variables("params", "token", "app_secret", "body", "query")
@boundary
def graph_request(version, operation, path, *, params=None, token=None, app_secret=None, checkpoint, before_send=None):
    if (operation not in OPERATIONS or type(version) is not str or not re.fullmatch(r"v[1-9][0-9]?\.0", version)
        or type(path) is not str or not re.fullmatch(OPERATIONS[operation][1], path)
        or params is not None and (type(params) is not dict or any(type(k) is not str or type(v) is not str for k, v in params.items()))):
        raise MetaError("invalid_request")
    method = OPERATIONS[operation][0]
    if method != "GET" and not callable(before_send):
        raise MetaError("invalid_request")
    values = dict(params or {})
    if token is not None:
        if type(token) is not str or not re.fullmatch(r"[A-Za-z0-9_.|-]{20,1024}", token) or type(app_secret) is not str:
            raise MetaError("invalid_request")
        values["access_token"], values["appsecret_proof"] = token, appsecret_proof(token, app_secret)
    query = urlencode(values)
    if len(query) > 70000:
        raise MetaError("request_limit")
    target, body = f"/{version}{path}", None
    headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close", "Host": HOST, "User-Agent": USER_AGENT}
    if method == "POST":
        body = query.encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif query:
        target += "?" + query
    deadline, connection = time.monotonic() + 20, None
    try:
        checkpoint()
        addresses = _resolve_public_addresses(HOST, 443, resolver=_system_resolver, timeout=_remaining(deadline, time.monotonic))
        checkpoint()
        connection = _connection_factory("https", addresses[0], HOST, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        checkpoint()
        if before_send is not None:
            before_send()
        connection.request(method, target, body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        response_headers = {name.lower(): value.strip() for name, value in response.getheaders()}
        raw = _read_body(response, response_headers, max_bytes=1048576, deadline=deadline, clock=time.monotonic, connection=connection)
        if response.status != 200:
            code = _graph_error(raw)
            if code in QUOTA_CODES or response.status == 429:
                raise MetaError("quota_limited")
            if code == 190 or response.status == 401:
                raise MetaError("authorization_unavailable")
            if code == 10 or code is not None and 200 <= code <= 299 or response.status == 403:
                raise MetaError("permission_unavailable")
            if response.status in {400, 404}:
                raise MetaError("request_rejected")
            raise MetaError("provider_unavailable")
        if response_headers.get("content-type", "").split(";", 1)[0].strip().lower() not in {"application/json", "text/javascript"}:
            raise MetaError("malformed_response")
        value = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(value) is not dict:
            raise MetaError("malformed_response")
        return value
    except MetaError:
        raise
    except FetchDenied:
        raise MetaError("egress_denied") from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise MetaError("request_outcome_unknown") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise MetaError("malformed_response") from None
    finally:
        if connection is not None:
            connection.close()
