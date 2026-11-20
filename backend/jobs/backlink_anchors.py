"""C08.1c anchor over-optimisation flags (`backlink-anchor-profile-v1`): deterministic anchor-text buckets and shares over
the retained rows of one stored 20-record backlink index sample.

Read at request time (no model, no migration, no provider call). Flags only: nothing is disavowed, written or sent.
Buckets are a fixed priority order over the stored anchor text (`no_text`, `url`, `branded`, `exact_match`,
`commercial`, `generic`, `other`), so every row lands in exactly one. Shares are over the rows that carry anchor text;
the thresholds are draft values pending confirmation and are served with the result.
"""
from http import HTTPStatus
from urllib.parse import urlsplit

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.views.decorators.http import require_GET

from tenancy.models import Project
from tenancy.project_scope import SourceScope
from tenancy.services import Action, require_project_action

from .backlink_compare import _sample, _summary
from .backlink_index import HANDLER, scope_block, scoped_sample
from .models import JobRun, JobStatus, TrackedKeyword
from .rank_metrics import site_host
from .rank_tracking import project_origins
from .site_health_api import _crawl_id, _error, _response

METHOD = "backlink-anchor-profile-v1"
BUCKETS = ("no_text", "url", "branded", "exact_match", "commercial", "generic", "other")
FLAGS = ("exact_match_share_high", "money_anchor_share_high", "single_anchor_dominates")
MIN_ANALYSED_ROWS = 10
THRESHOLDS = {"exact_match_percent": 20, "money_anchor_percent": 40, "single_anchor_percent": 30,
              "single_anchor_min_rows": 4, "status": "draft_pending_confirmation"}
MAX_KEYWORDS = 1000
COMMERCIAL_TERMS = (
    "buy", "cheap", "cheapest", "price", "prices", "pricing", "discount", "coupon", "deal", "deals", "sale", "order",
    "shop", "store", "best", "top", "review", "reviews", "quote", "hire", "near me", "free trial", "satın al", "fiyat",
    "fiyatları", "ucuz", "indirim", "kampanya", "sipariş", "en iyi", "yorumlar", "teklif",
)
GENERIC_ANCHORS = frozenset({
    "click here", "here", "this", "this link", "link", "source", "website", "web site", "site", "read more", "more",
    "learn more", "visit", "visit site", "visit website", "homepage", "home", "page", "this page", "this site",
    "this website", "check it out", "go", "tıklayın", "tıklayınız", "burada", "buraya tıklayın", "devamı", "daha fazla",
    "kaynak", "web sitesi", "site", "ziyaret et",
})
RULES = (
    "the sample is the stored 20-record index sample of one target; it is not a complete anchor profile",
    "each row with anchor text lands in the first matching bucket of this order: url (a web address or one of the "
    "project's own hosts), branded (contains a configured brand alias), exact match (equals a tracked keyword or seed "
    "topic), commercial (contains a fixed commercial term), generic (a fixed generic phrase), other; rows without "
    "anchor text are counted as no text and left out of every share",
    "matching is case-insensitive on the stored anchor, which is cut at 256 characters; the commercial and generic "
    "lists are fixed English and Turkish lists, not a language model",
    "a share is its bucket's rows divided by the rows with anchor text, shown beside both counts",
    "a flag is raised when the exact-match share, the exact-match plus commercial share, or the share of one repeated "
    "non-branded anchor reaches its draft threshold; flags need at least 10 rows with anchor text, below which the "
    "profile is not evaluated, never all clear",
    "a flag is a prompt to review the links by hand, never proof of a penalty or of manipulation; nothing is "
    "disavowed or sent",
)


def normalize(text):
    return " ".join(text.casefold().split())


def _has(text, terms):
    """Whole-word containment (so `top` does not match `laptop`); terms may hold spaces."""
    cleaned = " ".join("".join(c if c.isalnum() else " " for c in text).split())
    return any(f" {term} " in f" {cleaned} " for term in terms)


def bucket_for(anchor, *, brands, hosts, keywords):
    """The bucket of one stored anchor (priority order above); `brands`, `hosts`, `keywords` are normalized."""
    if type(anchor) is not str:
        return "no_text"
    text = normalize(anchor)
    if not text:
        return "no_text"
    bare = text.removeprefix("https://").removeprefix("http://").removeprefix("www.").rstrip("/")
    if text.startswith(("http://", "https://", "www.")) or site_host(bare.split("/")[0]) in hosts:
        return "url"
    if _has(text, brands):
        return "branded"
    if text in keywords:
        return "exact_match"
    if _has(text, COMMERCIAL_TERMS):
        return "commercial"
    if text in GENERIC_ANCHORS:
        return "generic"
    return "other"


def _percent(count, total):
    return round(count * 100 / total, 1) if total else None


def anchor_profile(rows, *, brand_aliases=(), own_hosts=(), keywords=()):
    """The anchor profile of one eligible (already scoped) sample's retained rows."""
    brands = tuple(sorted({normalize(alias) for alias in brand_aliases if type(alias) is str and normalize(alias)}))
    hosts = frozenset(site_host(host) for host in own_hosts if host)
    words = frozenset(normalize(word) for word in keywords if type(word) is str and normalize(word))
    counts = dict.fromkeys(BUCKETS, 0)
    repeated = {}
    truncated = 0
    for row in rows:
        bucket = bucket_for(row.get("anchor"), brands=brands, hosts=hosts, keywords=words)
        counts[bucket] += 1
        if bucket != "no_text" and row.get("anchor_truncated") is True:
            truncated += 1
        if bucket not in ("no_text", "url", "branded"):
            key = normalize(row["anchor"])
            repeated[key] = repeated.get(key, 0) + 1
    analysed = len(rows) - counts["no_text"]
    top = sorted(repeated.items(), key=lambda item: (-item[1], item[0]))[:5]
    reason = "no_rows" if not rows else "too_few_rows_with_anchor_text" if analysed < MIN_ANALYSED_ROWS else None
    flags = []
    if reason is None:
        exact = _percent(counts["exact_match"], analysed)
        money = _percent(counts["exact_match"] + counts["commercial"], analysed)
        if exact >= THRESHOLDS["exact_match_percent"]:
            flags.append("exact_match_share_high")
        if money >= THRESHOLDS["money_anchor_percent"]:
            flags.append("money_anchor_share_high")
        if top and top[0][1] >= THRESHOLDS["single_anchor_min_rows"] and _percent(top[0][1], analysed) >= \
                THRESHOLDS["single_anchor_percent"]:
            flags.append("single_anchor_dominates")
    return {"method": METHOD, "state": "not_evaluated" if reason else ("flagged" if flags else "no_flags"),
            "reason": reason, "flags": flags,
            "counts": {"rows": len(rows), "with_anchor_text": analysed, "truncated_anchors": truncated, **counts},
            "shares": {bucket: {"rows": counts[bucket], "of": analysed, "percent": _percent(counts[bucket], analysed)}
                       for bucket in BUCKETS if bucket != "no_text"},
            "top_repeated_anchors": [{"anchor": anchor, "rows": count, "of": analysed,
                                      "percent": _percent(count, analysed)} for anchor, count in top],
            "context": {"brand_aliases": len(brands), "own_hosts": len(hosts), "keywords": len(words)},
            "thresholds": THRESHOLDS, "min_rows_with_anchor_text": MIN_ANALYSED_ROWS,
            "methodology": {"method": METHOD, "buckets": list(BUCKETS), "flags": list(FLAGS), "rules": list(RULES)}}


def project_context(project):
    """(brand aliases, own hosts, keywords) as currently configured for the project."""
    try:
        config = project.configuration
        aliases = config.brand_aliases if type(config.brand_aliases) is list else []
        seeds = config.seed_topics if type(config.seed_topics) is list else []
    except ObjectDoesNotExist:
        aliases, seeds = [], []
    hosts = []
    for origin in sorted(project_origins(project)):
        try:
            hosts.append(urlsplit(origin).hostname or "")
        except ValueError:
            continue
    tracked = TrackedKeyword.objects.filter(project=project).values_list("keyword", flat=True)[:MAX_KEYWORDS]
    return aliases, hosts, [*tracked, *seeds][:MAX_KEYWORDS]


@require_GET
def project_backlink_anchors(request, organization_id, project_id):
    """GET ?target=<job_id> (viewer): anchor shares and over-optimisation flags of one stored backlink snapshot."""
    if not request.user.is_authenticated or not request.user.is_active:
        return _error("Authentication required.", HTTPStatus.UNAUTHORIZED)
    project = Project.objects.for_user(request.user).filter(pk=project_id, organization_id=organization_id).first()
    if project is None:
        return _error("Project not found.", HTTPStatus.NOT_FOUND)
    try:
        require_project_action(project=project, user=request.user, action=Action.VIEW_PROJECT)
    except PermissionDenied:
        return _error("Backlink anchors are unavailable.", HTTPStatus.FORBIDDEN)
    try:
        if set(request.GET) != {"target"} or len(request.GET.getlist("target")) != 1:
            raise ValidationError("Choose a snapshot.")
        target_id = _crawl_id(request.GET["target"])
    except ValidationError:
        return _error("Choose one backlink snapshot from this project.", HTTPStatus.BAD_REQUEST)
    target = (JobRun.objects.filter(project=project, organization_id=project.organization_id, handler=HANDLER,
                                    status=JobStatus.SUCCEEDED, cancellation__isnull=True, pk=target_id)
              .select_related("project__organization", "actor").first())
    output = _sample(target) if target is not None else None
    if output is None:
        return _error("Backlink snapshot not found.", HTTPStatus.NOT_FOUND)
    source = SourceScope(project)
    output = scoped_sample(target, output, source)
    aliases, hosts, keywords = project_context(project)
    body = {**anchor_profile(output["rows"], brand_aliases=aliases, own_hosts=hosts, keywords=keywords),
            "target": _summary(target, output)}
    block = scope_block(target, source)
    if block is not None:
        body["scope"] = block
    return _response({"project_id": project.pk, **body})
