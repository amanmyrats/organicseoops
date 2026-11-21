"""C18.1a: deterministic geographic grid and local-rank scoring; no network, no database, no provider call.

The numbers here are plain arithmetic over provider-reported Maps positions. They describe where a business appeared
for one keyword at each grid point, not search demand, traffic or a guarantee for any real searcher location.
"""
from decimal import ROUND_HALF_UP, Decimal
import math
import re

METHOD = "local-grid-rank-v1"
DEFINITION = "https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/"
GRID_SIZES = (3, 5, 7)
MIN_SPACING_KM, MAX_SPACING_KM = Decimal("0.5"), Decimal("10")
SEARCH_DEPTH = 20  # One Maps SERP page; billed per SERP of up to 100 results, so depth 20 is one request per point.
RANK_CAP = 20
MISSING_RANK = 21  # Positions beyond 20 and "not listed" both count as 21.
GOOD_MAX, AVERAGE_MAX = 3, 10  # good 1-3, average 4-10, poor 11 and beyond (including 21).
COMPETITORS_PER_POINT, COMPETITORS_OVERALL = 3, 10
KM_PER_DEGREE_LATITUDE, KM_PER_DEGREE_EQUATOR = 110.574, 111.32
MAX_LATITUDE = 80
MAX_POINT_ITEMS = 700
BUCKETS = ("good", "average", "poor")
METHOD_TEXT = {
    "average_rank": "Mean of each successful point's rank, where a position beyond 20 or a missing listing counts as 21. Failed points are left out and counted.",
    "buckets": "Per point: good = rank 1-3, average = rank 4-10, poor = rank 11 or beyond, including not listed.",
    "competitors": "Per point the three best-ranked other places; overall the places seen at the most points. Provider-reported, may change between runs.",
    "coverage": "One keyword, one provider and one device. Grid points are approximate search origins, not real searcher locations.",
}


class GridError(ValueError):
    """Bad input or a malformed provider payload; carries a short, non-secret message."""


def _round(value, places):
    return Decimal(value).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)


def zoom_for_spacing(spacing_km):
    """Search-area zoom matched to the spacing so neighbouring points overlap a little but stay distinct."""
    spacing = Decimal(spacing_km)
    for limit, zoom in ((Decimal("1"), 16), (Decimal("2.5"), 15), (Decimal("5"), 14)):
        if spacing <= limit:
            return zoom
    return 13


def format_coordinate(latitude, longitude, zoom):
    if type(zoom) is not int or not 3 <= zoom <= 21:
        raise GridError("Zoom must be between 3 and 21.")
    return f"{Decimal(latitude):.7f},{Decimal(longitude):.7f},{zoom}z"


def _decimal_input(value, name):
    if type(value) is bool or type(value) not in (int, str, Decimal):
        raise GridError(f"{name} must be a number written as text or an integer.")
    try:
        number = Decimal(value)
    except ArithmeticError:
        raise GridError(f"{name} must be a number.") from None
    if not number.is_finite():
        raise GridError(f"{name} must be a number.")
    return number


def validate_grid(data):
    """Return `(latitude, longitude, size, spacing_km)` as Decimals/int after strict checks."""
    if type(data) is not dict or set(data) != {"center_latitude", "center_longitude", "size", "spacing_km"}:
        raise GridError("Send center_latitude, center_longitude, size and spacing_km only.")
    latitude = _round(_decimal_input(data["center_latitude"], "center_latitude"), 7)
    longitude = _round(_decimal_input(data["center_longitude"], "center_longitude"), 7)
    spacing = _round(_decimal_input(data["spacing_km"], "spacing_km"), 1)
    if abs(latitude) > MAX_LATITUDE or abs(longitude) > 180:
        raise GridError(f"Latitude must be within {MAX_LATITUDE} degrees and longitude within 180.")
    if type(data["size"]) is not int or data["size"] not in GRID_SIZES:
        raise GridError("Grid size must be 3, 5 or 7 points per side.")
    if not MIN_SPACING_KM <= spacing <= MAX_SPACING_KM:
        raise GridError("Spacing must be between 0.5 and 10 km.")
    return latitude, longitude, data["size"], spacing


def build_grid(data):
    """Square grid centred on the given coordinate, numbered row-major from the north-west corner."""
    latitude, longitude, size, spacing = validate_grid(data)
    zoom, half, points = zoom_for_spacing(spacing), size // 2, []
    for row in range(size):
        north_steps = half - row
        point_lat = float(latitude) + north_steps * float(spacing) / KM_PER_DEGREE_LATITUDE
        if abs(point_lat) > 85:
            raise GridError("The grid reaches too close to a pole.")
        km_per_degree_lng = KM_PER_DEGREE_EQUATOR * math.cos(math.radians(point_lat))
        for col in range(size):
            east_steps = col - half
            point_lng = float(longitude) + east_steps * float(spacing) / km_per_degree_lng
            if abs(point_lng) > 180:
                raise GridError("The grid crosses the 180th meridian; move the centre.")
            lat_text, lng_text = _round(point_lat, 7), _round(point_lng, 7)
            points.append({"index": row * size + col, "row": row, "col": col,
                "latitude": str(lat_text), "longitude": str(lng_text),
                "location_coordinate": format_coordinate(lat_text, lng_text, zoom)})
    return {"size": size, "spacing_km": str(spacing), "zoom": zoom, "points": points}


def estimate_cost(point_count, price_per_request_usd):
    """Maximum exposure for a run: one depth-20 request per grid point."""
    if type(point_count) is not int or not 1 <= point_count <= max(GRID_SIZES) ** 2:
        raise GridError("Point count out of range.")
    price = _decimal_input(price_per_request_usd, "price_per_request_usd")
    if price < 0 or price > Decimal("10"):
        raise GridError("Price per request must be between 0 and 10 USD.")
    return {"points": point_count, "requests": point_count, "price_per_request_usd": str(price),
        "estimated_total_usd": str(_round(price * point_count, 6))}


def normalize_domain(value):
    if value is None:
        return None
    if type(value) is not str:
        raise GridError("Domain must be text.")
    host = value.strip().lower().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    if not host or len(host) > 253 or not re.fullmatch(r"[a-z0-9.-]+", host):
        raise GridError("Use a plain hostname.")
    return host


def validate_target(target):
    """The business to find: known provider place ids and/or an exact website hostname (www-insensitive match only)."""
    if type(target) is not dict or set(target) - {"place_ids", "domain"} or not target:
        raise GridError("Target needs place_ids and/or domain.")
    place_ids = target.get("place_ids", [])
    if (type(place_ids) is not list or len(place_ids) > 5
        or any(type(value) is not str or not 1 <= len(value) <= 255 for value in place_ids)):
        raise GridError("Use up to five place ids of 1-255 characters.")
    domain = normalize_domain(target.get("domain"))
    if not place_ids and domain is None:
        raise GridError("Target needs place_ids and/or domain.")
    return {"place_ids": list(dict.fromkeys(place_ids)), "domain": domain}


def _text(value, limit):
    if value is None:
        return None
    if type(value) is not str:
        raise ValueError
    return value.strip()[:limit] or None


def _number(value, low, high):
    if value is None:
        return None
    if type(value) not in (int, float) or isinstance(value, bool) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError
    return value


def parse_point(payload, expected):
    """Validate one Maps response and reduce it to bounded ranked places; raises GridError when malformed.

    `expected` is `{"keyword", "language_code", "location_coordinate"}` exactly as sent to the provider.
    """
    try:
        if payload.get("status_code") != 20000 or type(payload.get("tasks")) is not list or len(payload["tasks"]) != 1:
            raise ValueError
        task = payload["tasks"][0]
        if task.get("status_code") != 20000:
            raise GridError("provider_task_unavailable")
        results, echo = task.get("result"), task.get("data")
        if type(results) is not list or len(results) != 1 or type(echo) is not dict:
            raise ValueError
        if any(echo.get(key) != expected[key] for key in ("keyword", "language_code", "location_coordinate")):
            raise ValueError
        items = results[0].get("items")
        if items is None and results[0].get("items_count") == 0:
            items = []
        if type(items) is not list or len(items) > MAX_POINT_ITEMS or results[0].get("items_count") != len(items):
            raise ValueError
        places = []
        for item in items:
            if type(item) is not dict or item.get("type") != "maps_search":
                continue  # Paid or other item types are never ranked.
            rank = item.get("rank_absolute")
            if type(rank) is not int or not 1 <= rank <= MAX_POINT_ITEMS:
                raise ValueError
            rating = item.get("rating") if isinstance(item.get("rating"), dict) else {}
            place_id = _text(item.get("place_id"), 255)
            places.append({"rank": rank, "title": _text(item.get("title"), 200), "place_id": place_id,
                "domain": normalize_domain(_text(item.get("domain"), 253)) if item.get("domain") else None,
                "rating": _number(rating.get("value"), 0, 10), "votes": _number(rating.get("votes_count"), 0, 10**9)})
        places.sort(key=lambda place: place["rank"])
        return places
    except GridError:
        raise
    except (KeyError, TypeError, AttributeError, ValueError, ArithmeticError):
        raise GridError("malformed_response") from None


def _is_target(place, target):
    return ((place["place_id"] is not None and place["place_id"] in target["place_ids"])
        or (target["domain"] is not None and place["domain"] == target["domain"]))


def bucket_for(rank):
    return "good" if rank <= GOOD_MAX else "average" if rank <= AVERAGE_MAX else "poor"


def score_point(places, target):
    """Rank, bucket and top competitors for one successful observation."""
    target = validate_target(target)
    matches = [place["rank"] for place in places if _is_target(place, target)]
    best = min(matches) if matches else None
    rank = best if best is not None and best <= RANK_CAP else MISSING_RANK
    competitors = [{key: place[key] for key in ("rank", "title", "place_id", "domain", "rating", "votes")}
        for place in places if not _is_target(place, target)][:COMPETITORS_PER_POINT]
    return {"rank": rank, "listed": best is not None, "reported_rank": best, "bucket": bucket_for(rank),
        "competitors": competitors}


def _competitor_key(place):
    return place["place_id"] or place["domain"] or (place["title"] or "").lower()


def summarize(observations, target):
    """`observations` is `[(point_index, places | None)]`; None marks a failed point (left out, counted)."""
    target = validate_target(target)
    scored, failed, tally = [], 0, {}
    for index, places in observations:
        if places is None:
            failed += 1
            continue
        point = {"index": index, **score_point(places, target)}
        scored.append(point)
        for place in places:
            if _is_target(place, target) or place["rank"] > RANK_CAP or not _competitor_key(place):
                continue
            row = tally.setdefault(_competitor_key(place), {"title": place["title"], "place_id": place["place_id"],
                "domain": place["domain"], "points": 0, "rank_sum": 0})
            row["points"] += 1
            row["rank_sum"] += place["rank"]
    counts = {name: sum(1 for point in scored if point["bucket"] == name) for name in BUCKETS}
    average = _round(Decimal(sum(point["rank"] for point in scored)) / len(scored), 2) if scored else None
    overall = sorted(tally.values(), key=lambda row: (-row["points"], row["rank_sum"] / row["points"], row["title"] or ""))
    return {"method": METHOD, "definition_reference": DEFINITION, "target": target,
        "points_scored": len(scored), "points_failed": failed,
        "average_rank": str(average) if average is not None else None,
        "listed_points": sum(1 for point in scored if point["listed"]), "buckets": counts, "points": scored,
        "competitors": [{"title": row["title"], "place_id": row["place_id"], "domain": row["domain"],
            "points": row["points"], "average_rank": str(_round(Decimal(row["rank_sum"]) / row["points"], 2))}
            for row in overall[:COMPETITORS_OVERALL]],
        "rank_meaning": "provider_reported_maps_position_at_an_approximate_grid_point_not_a_real_searcher_location",
        "methodology": METHOD_TEXT}
