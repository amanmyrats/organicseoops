"""CI-21 C21.1a: personal SERP volatility from stored `RankObservation` rows (Contract C21.1).

For each tracked keyword the returned top 10 of one sample is the ordered list of result URLs rebuilt from the stored
`own_results` and `competitors` (sorted by `rank_group`, then `rank_absolute`). Volatility between two consecutive
sampled periods is the normalized Levenshtein edit distance of those two lists: the fewest insertions, deletions and
substitutions of one result that turn one list into the other, divided by the longer list's length (0 = identical
top 10, 1 = nothing in common at any position). Nothing is fetched and nothing is imputed: a keyword with fewer than
two sampled periods has no distance, a period with no sample is not filled, and an empty result list gives no
distance. The score describes this project's own sampled keywords at this project's own cadence; it is not a
market-wide volatility index and two projects' numbers are not comparable.
"""
from decimal import ROUND_HALF_UP, Decimal
from fractions import Fraction
from urllib.parse import urlsplit, urlunsplit

from django.db.models import F, Window
from django.db.models.functions import DenseRank

from .models import RankObservation
from .rank_metrics import tracked_keywords

METHOD = "serp-volatility-v1"
# One pair per two consecutive sampled periods; the newest 14 pairs (15 periods) are read per keyword.
MAX_PAIRS = 14
PERIODS_PER_KEYWORD = MAX_PAIRS + 1
COLLECTED_DEPTH = 10
FORMULA = {
    "top_10": "result URLs of one sample ordered by rank_group (then rank_absolute); scheme and host are lower case, "
              "an empty path reads as /, the fragment is dropped",
    "distance": "Levenshtein edit distance (insert, delete or replace one result, cost 1 each) between the top 10 of "
                "two consecutive sampled periods ÷ the longer list's length",
    "keyword_mean": "mean of the keyword's pair distances over its newest 14 pairs of consecutive sampled periods",
    "project_mean": "mean of the keyword means over keywords with at least one pair; each keyword counts once",
}
NOTES = ["distance_is_between_consecutive_sampled_periods_not_calendar_days",
         "missing_periods_not_filled_see_days_apart",
         "score_is_this_projects_sampled_keywords_not_a_market_index",
         "top_10_is_the_provider_response_at_sample_time_and_can_differ_by_location_device_and_personalization",
         "empty_top_10_gives_no_distance", "no_ranking_or_traffic_guarantee"]


def _decimal(fraction, places="0.001"):
    return str((Decimal(fraction.numerator) / Decimal(fraction.denominator)).quantize(Decimal(places),
                                                                                    rounding=ROUND_HALF_UP))


def normalize_url(url):
    """Comparison form of a result URL: lower-case scheme and host, `/` for an empty path, no fragment."""
    try:
        split = urlsplit(url.strip())
    except ValueError:
        return url.strip()
    return urlunsplit((split.scheme.lower(), split.netloc.lower(), split.path or "/", split.query, ""))


def top_ten(row):
    """The sample's returned top-10 result URLs in order. Items off the stored shape are skipped."""
    items = []
    for item in [*(row.get("own_results") or []), *(row.get("competitors") or [])]:
        if (type(item) is dict and type(item.get("rank_group")) is int and type(item.get("rank_absolute")) is int
                and type(item.get("url")) is str and item["url"].strip()):
            items.append((item["rank_group"], item["rank_absolute"], normalize_url(item["url"])))
    items.sort(key=lambda item: item[:2])
    return [url for _, _, url in items[:COLLECTED_DEPTH]]


def edit_distance(first, second):
    """Levenshtein distance between two sequences (insert, delete, replace; cost 1 each)."""
    row = list(range(len(second) + 1))
    for i, left in enumerate(first, 1):
        previous, row[0] = row[0], i
        for j, right in enumerate(second, 1):
            previous, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, previous + (left != right))
    return row[-1]


def compare(before, after):
    """(edits, longer length) for two top-10 lists, or None when either is empty."""
    if not before or not after:
        return None
    return edit_distance(before, after), max(len(before), len(after))


def _newest_per_period(observations):
    newest = {}
    for row in sorted(observations, key=lambda row: (row["period_start"], row["observed_at"], row["id"])):
        newest[row["period_start"]] = row
    return [newest[period] for period in sorted(newest)]


def keyword_volatility(keyword, observations):
    """One keyword's volatility facts from plain observation rows (any order): its newest `MAX_PAIRS` pairs of
    consecutive sampled periods, oldest first, and their mean."""
    samples = _newest_per_period(observations)[-PERIODS_PER_KEYWORD:]
    pairs, fractions = [], []
    for before, after in zip(samples, samples[1:]):
        before_list, after_list = top_ten(before), top_ten(after)
        result = compare(before_list, after_list)
        entry = {"from_period": before["period_start"].isoformat(), "to_period": after["period_start"].isoformat(),
                 "days_apart": (after["period_start"] - before["period_start"]).days, "distance": None,
                 "edits": None, "results_compared": None, "entered": None, "left": None,
                 "reason": "empty_top_10" if result is None else None}
        if result is not None:
            edits, length = result
            fractions.append(Fraction(edits, length))
            entry.update(distance=_decimal(fractions[-1]), edits=edits, results_compared=length,
                         entered=len(set(after_list) - set(before_list)), left=len(set(before_list) - set(after_list)))
        pairs.append(entry)
    reason = (None if fractions else "no_observations" if not samples else "needs_two_sampled_periods"
              if len(samples) < 2 else "no_pair_with_results")
    mean = sum(fractions, Fraction(0)) / len(fractions) if fractions else None
    return {"keyword_id": keyword["id"], "keyword": keyword["keyword"], "location_code": keyword["location_code"],
            "language_code": keyword["language_code"], "device": keyword["device"], "tags": list(keyword["tags"]),
            "periods_sampled": len(samples), "pairs": pairs, "pairs_with_distance": len(fractions),
            "mean_distance": None if mean is None else _decimal(mean),
            "latest_distance": next((pair["distance"] for pair in reversed(pairs) if pair["distance"] is not None),
                                    None),
            "mean_days_apart": (_decimal(Fraction(sum(pair["days_apart"] for pair in pairs), len(pairs)), "0.1")
                                if pairs else None),
            "reason": reason, "_mean": mean}


def compute(keywords, observations):
    """Volatility for plain keyword rows and their observation rows (foreign keyword ids are ignored)."""
    grouped = {keyword["id"]: [] for keyword in keywords}
    for row in observations:
        if row["keyword_id"] in grouped:
            grouped[row["keyword_id"]].append(row)
    rows = [keyword_volatility(keyword, grouped[keyword["id"]]) for keyword in keywords]
    means = [row["_mean"] for row in rows if row["_mean"] is not None]
    for row in rows:
        del row["_mean"]
    project_mean = sum(means, Fraction(0)) / len(means) if means else None
    return {"method_version": METHOD,
            "summary": {"keywords_total": len(rows), "keywords_with_distance": len(means),
                        "keywords_without_distance": len(rows) - len(means),
                        "mean_distance": None if project_mean is None else _decimal(project_mean),
                        "reason": None if means else "no_keyword_with_two_sampled_periods",
                        "max_pairs_per_keyword": MAX_PAIRS, "collected_depth": COLLECTED_DEPTH},
            "keywords": rows, "formula": dict(FORMULA), "notes": list(NOTES)}


def project_volatility(project, *, tag=None, device=None):
    """The project's SERP volatility, optionally for one tag (case-insensitive) and/or device."""
    keywords = tracked_keywords(project, tag=tag, device=device)
    observations = RankObservation.objects.filter(
        project=project, keyword_id__in=[row["id"] for row in keywords],
    ).annotate(recent=Window(DenseRank(), partition_by=[F("keyword_id")], order_by=[F("period_start").desc()]),
               ).filter(recent__lte=PERIODS_PER_KEYWORD).values(
        "id", "keyword_id", "period_start", "observed_at", "own_results", "competitors")
    return {**compute(keywords, list(observations)), "filters": {"tag": tag, "device": device}}
