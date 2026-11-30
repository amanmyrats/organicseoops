"""One fixed-host paid request; no redirects, retries or result-page scraping."""
import base64
import http.client
import json
import ssl
import time

from django.views.decorators.debug import sensitive_variables
from config.read_scope import boundary

from integrations.search_console_transport import _reject_constant, _unique_object
from .crawling import (FetchDenied, FetchError, FetchLimitExceeded, _connection_factory, _read_body,
    _remaining, _resolve_public_addresses, _set_socket_timeout, _system_resolver)


class SerpError(Exception):
    def __init__(self, category):
        self.category = category
        super().__init__(category)


@sensitive_variables()
def collect_serp(data, credentials, *, checkpoint, before_send):
    task = {"keyword": data["query"].replace("%", "%25").replace("+", "%2B"),
        "location_code": data["location_code"], "language_code": data["language_code"],
        "device": data["device"], "os": "windows" if data["device"] == "desktop" else "android",
        "depth": 10, "max_crawl_pages": 1, "load_async_ai_overview": False,
        "calculate_rectangles": False, "group_organic_results": True}
    return _collect("/v3/serp/google/organic/live/advanced", task, credentials, checkpoint=checkpoint, before_send=before_send)


@sensitive_variables()
def collect_keywords(data, credentials, *, checkpoint, before_send):
    task = {"keyword": data["seed"].replace("%", "%25").replace("+", "%2B"),
        "location_code": data["location_code"], "language_code": data["language_code"],
        "limit": 20, "offset": 0, "include_seed_keyword": False, "include_serp_info": False,
        "include_clickstream_data": False, "exact_match": False, "ignore_synonyms": False,
        "order_by": ["keyword_info.search_volume,desc"]}
    return _collect("/v3/dataforseo_labs/google/keyword_suggestions/live", task, credentials,
        checkpoint=checkpoint, before_send=before_send)


@sensitive_variables()
def collect_backlinks(target, credentials, *, checkpoint, before_send):
    task = {"target": target, "mode": "as_is", "limit": 20, "offset": 0,
        "backlinks_status_type": "all", "include_subdomains": False, "exclude_internal_backlinks": True,
        "rank_scale": "one_thousand", "order_by": ["last_seen,desc"]}
    return _collect("/v3/backlinks/backlinks/live", task, credentials, checkpoint=checkpoint, before_send=before_send)


@sensitive_variables()
def collect_traffic(target, data, credentials, *, checkpoint, before_send):
    task = {"targets": [target], "location_code": data["location_code"], "language_code": data["language_code"],
        "item_types": ["organic"], "ignore_synonyms": False}
    return _collect("/v3/dataforseo_labs/google/bulk_traffic_estimation/live", task, credentials,
        checkpoint=checkpoint, before_send=before_send)


@sensitive_variables()
def collect_maps(task, credentials, *, checkpoint, before_send):
    """C18.1b: one Google Maps Live Advanced request for one grid point; `task` comes from `local_grid_job.maps_task`."""
    if type(task) is not dict or set(task) != {"keyword", "location_coordinate", "language_code", "device", "os", "depth", "max_crawl_pages"}:
        raise SerpError("egress_denied")
    return _collect("/v3/serp/google/maps/live/advanced", task, credentials, checkpoint=checkpoint, before_send=before_send)


def _bulk_targets(targets):
    if (type(targets) is not list or not 1 <= len(targets) <= 25 or len(set(targets)) != len(targets)
            or any(type(target) is not str or not 1 <= len(target) <= 253 for target in targets)):
        raise SerpError("egress_denied")
    return list(targets)


@sensitive_variables()
def collect_bulk_ranks(targets, credentials, *, checkpoint, before_send):
    """C19.1b: one Backlinks bulk_ranks request for the run's hostnames, on the fixed 0-100 scale."""
    return _collect("/v3/backlinks/bulk_ranks/live", {"targets": _bulk_targets(targets), "rank_scale": "one_hundred"},
        credentials, checkpoint=checkpoint, before_send=before_send)


@sensitive_variables()
def collect_bulk_spam_score(targets, credentials, *, checkpoint, before_send):
    """C19.1b: one Backlinks bulk_spam_score request for the run's hostnames."""
    return _collect("/v3/backlinks/bulk_spam_score/live", {"targets": _bulk_targets(targets)},
        credentials, checkpoint=checkpoint, before_send=before_send)


@sensitive_variables()
@boundary
def _collect(path, task, credentials, *, checkpoint, before_send):
    if path not in {"/v3/serp/google/organic/live/advanced", "/v3/dataforseo_labs/google/keyword_suggestions/live", "/v3/backlinks/backlinks/live",
            "/v3/dataforseo_labs/google/bulk_traffic_estimation/live", "/v3/serp/google/maps/live/advanced",
            "/v3/backlinks/bulk_ranks/live", "/v3/backlinks/bulk_spam_score/live"}:
        raise SerpError("egress_denied")
    host = "api.dataforseo.com"
    body = json.dumps([task], ensure_ascii=False, allow_nan=False).encode()
    deadline, connection = time.monotonic() + 45, None
    try:
        checkpoint()
        addresses = _resolve_public_addresses(host, 443, resolver=_system_resolver, timeout=_remaining(deadline, time.monotonic))
        checkpoint()
        connection = _connection_factory("https", addresses[0], host, 443, deadline, time.monotonic)
        connection.connect()
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        before_send()  # Persist the unknown-charge boundary after DNS/TLS and fresh authority checks.
        authorization = base64.b64encode((credentials[0] + ":" + credentials[1]).encode()).decode()
        connection.request("POST", path, body=body, headers={
            "Host": host, "Authorization": "Basic " + authorization, "Content-Type": "application/json",
            "Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close"})
        _set_socket_timeout(connection, _remaining(deadline, time.monotonic))
        response = connection.getresponse()
        if response.status != 200:
            raise SerpError("quota_limited" if response.status == 429 else "authorization_unavailable"
                if response.status in {401, 403} else "request_outcome_unknown")
        headers = {name.lower(): value.strip() for name, value in response.getheaders()}
        if headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
            raise SerpError("malformed_response")
        raw = _read_body(response, headers, max_bytes=1048576, deadline=deadline, clock=time.monotonic, connection=connection)
        checkpoint()
        payload = json.loads(raw, object_pairs_hook=_unique_object, parse_constant=_reject_constant)
        if type(payload) is not dict:
            raise SerpError("malformed_response")
        return payload
    except SerpError:
        raise
    except FetchDenied:
        raise SerpError("egress_denied") from None
    except (FetchError, FetchLimitExceeded, TimeoutError, OSError, ssl.SSLError, http.client.HTTPException):
        raise SerpError("request_outcome_unknown") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise SerpError("malformed_response") from None
    finally:
        if connection is not None:
            connection.close()
