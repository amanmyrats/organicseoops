"""Fixed GitHub OAuth/API hosts and exact operation shapes, no redirects or raw errors."""
import base64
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
from .search_console_transport import _reject_constant, _unique_object


class RepositoryError(Exception):
    def __init__(self, category):
        self.category = category
        super().__init__(category)


WRITE_PATHS = {"tree": "git/trees", "commit": "git/commits", "branch": "git/refs", "draft_pr": "pulls", "create_issue": "issues"}
ISSUE_TITLE_LIMIT = 256
ISSUE_BODY_LIMIT = 65536


def issue_payload_valid(payload):
    """`POST /repos/{owner}/{repo}/issues` with a title and body only: no labels, assignees, milestone or type."""
    title, body = payload.get("title"), payload.get("body")
    return (type(title) is str and 1 <= len(title) <= ISSUE_TITLE_LIMIT and title == title.strip()
            and not re.search(r"[\x00-\x1f\x7f]", title)
            and type(body) is str and 1 <= len(body) <= ISSUE_BODY_LIMIT and "\x00" not in body)


def issue_receipt(value, *, repository, repository_id):
    """The created issue in exactly the granted repository: its number and canonical web address only."""
    number = value.get("number") if type(value) is dict else None
    html_url = value.get("html_url") if type(value) is dict else None
    expected = f"https://github.com/{repository}/issues/{number}"
    if (type(number) is not int or not 0 < number < 2**53 or type(html_url) is not str
            or html_url.casefold() != expected.casefold() or value.get("state") != "open"
            or value.get("pull_request") is not None
            or type(value.get("repository_url")) is not str
            or value["repository_url"].casefold() != f"https://api.github.com/repos/{repository}".casefold()):
        raise RepositoryError("issue_receipt_unavailable")
    return {"repository_id": repository_id, "number": number, "url": expected}


@sensitive_variables()
@boundary
def github_request(path, *, checkpoint, token=None, exchange=None, revoke=None, basic=None, before_send=None, response_limit=524288, write=None):
    if (type(response_limit) is not int or response_limit not in {524288, 1048576}
        or response_limit > 524288 and (exchange is not None or revoke is not None or not re.fullmatch(
            r"/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/git/blobs/[0-9a-f]{40}", path))):
        raise RepositoryError("invalid_response_limit")
    host, method, body = "api.github.com", "GET", None
    headers = {"Accept": "application/vnd.github+json", "Accept-Encoding": "identity", "Connection": "close",
        "User-Agent": "OrganicSEOOps-repository-readonly", "X-GitHub-Api-Version": "2026-03-10"}
    if exchange is not None:
        if path != "/login/oauth/access_token" or token or revoke or basic or write is not None:
            raise RepositoryError("invalid_request")
        host, method = "github.com", "POST"
        body = urlencode(exchange).encode()
        headers.update({"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"})
    elif revoke is not None:
        if not re.fullmatch(r"/applications/[A-Za-z0-9_.-]{1,128}/token", path) or token or type(basic) is not tuple or len(basic) != 2 or write is not None:
            raise RepositoryError("invalid_request")
        method, body = "DELETE", json.dumps({"access_token": revoke}).encode()
        headers.update({"Content-Type": "application/json", "Authorization": "Basic " + base64.b64encode((basic[0] + ":" + basic[1]).encode()).decode()})
    else:
        if type(token) is not str or not re.fullmatch(r"ghu_[A-Za-z0-9_]{8,512}", token):
            raise RepositoryError("invalid_request")
        if write is not None:
            if (type(write) is not dict or set(write) != {"operation", "payload"} or not callable(before_send)
                or write["operation"] not in WRITE_PATHS
                or not re.fullmatch(r"/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/" + WRITE_PATHS[write["operation"]], path)
                or type(write["payload"]) is not dict
                or set(write["payload"]) != {"tree": {"base_tree", "tree"}, "commit": {"message", "tree", "parents"},
                    "branch": {"ref", "sha"}, "draft_pr": {"title", "head", "base", "body", "draft", "maintainer_can_modify"},
                    "create_issue": {"title", "body"}}[write["operation"]]
                or write["operation"] == "draft_pr" and (write["payload"]["draft"] is not True or write["payload"]["maintainer_can_modify"] is not False)
                or write["operation"] == "create_issue" and not issue_payload_valid(write["payload"])):
                raise RepositoryError("invalid_publication_request")
            method, body = "POST", json.dumps(write["payload"], separators=(",", ":"), allow_nan=False).encode()
            if len(body) > 500000:
                raise RepositoryError("publication_request_limit")
            headers["Content-Type"] = "application/json"
            headers["User-Agent"] = "OrganicSEOOps-send-to-issue" if write["operation"] == "create_issue" else "OrganicSEOOps-reviewed-publication"
        elif not re.fullmatch(r"/(?:user|user/installations\?per_page=100|repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/git/(?:commits|trees|blobs)/[0-9a-f]{40}|/git/ref/heads/[A-Za-z0-9_./-]{1,120}|/pulls/[1-9][0-9]{0,15})?)", path):
            raise RepositoryError("invalid_request")
        headers["Authorization"] = "Bearer " + token
    headers["Host"] = host
    deadline, connection = time.monotonic() + 15, None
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
        connection.request(method, path, body=body, headers=headers)
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        if method == "DELETE" and response.status == 204:
            return {"revoked": True}
        if response.status != (201 if write is not None else 200):
            raise RepositoryError("authorization_unavailable" if response.status in {401, 403, 404} else
                "quota_limited" if response.status == 429 else "provider_unavailable")
        response_headers = {name.lower(): value.strip() for name, value in response.getheaders()}
        if response_headers.get("content-type", "").split(";", 1)[0].strip().lower() not in {"application/json", "application/vnd.github+json"}:
            raise RepositoryError("malformed_response")
        raw = _read_body(response, response_headers, max_bytes=response_limit, deadline=deadline, clock=time.monotonic, connection=connection)
        payload = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(payload) is not dict:
            raise RepositoryError("malformed_response")
        return payload
    except RepositoryError:
        raise
    except FetchDenied:
        raise RepositoryError("egress_denied") from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise RepositoryError("request_outcome_unknown") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise RepositoryError("malformed_response") from None
    finally:
        if connection is not None:
            connection.close()
