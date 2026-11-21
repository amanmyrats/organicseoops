"""Deterministic content sub-scores for a saved draft (C20.1a). No provider, no AI, no ranking claim.

Every score stands alone with its own formula text; there is deliberately no combined total.
Text comes only from a saved ContentRevision (title, body, meta description) and the bounded public-page
excerpts already collected by a research job; nothing here fetches anything.
"""
from collections import Counter
import re

METHOD = "content-subscores-v1"
LANGUAGES = ("en", "tr")
INTERPRETATION = "separate_heuristic_checks_on_saved_text_not_a_ranking_prediction"

FLESCH = {"id": "flesch-reading-ease", "name": "Flesch Reading Ease", "scale": "0-100, higher is easier",
          "formula": "206.835 - 1.015 x (words / sentences) - 84.6 x (syllables / words)",
          "definition_url": "https://en.wikipedia.org/wiki/Flesch%E2%80%93Kincaid_readability_tests"}
ATESMAN = {"id": "atesman-readability", "name": "Ateşman Okunabilirlik", "scale": "0-100, higher is easier",
           "formula": "198.825 - 40.175 x (syllables / words) - 2.610 x (words / sentences)",
           "definition_url": None}
FLESCH_BANDS = ((90, "very_easy"), (80, "easy"), (70, "fairly_easy"), (60, "standard"), (50, "fairly_difficult"),
                (30, "difficult"), (float("-inf"), "very_difficult"))
ATESMAN_BANDS = ((90, "very_easy"), (70, "easy"), (50, "medium"), (30, "hard"), (float("-inf"), "very_hard"))

MIN_READABILITY_WORDS = 30
TITLE_RANGE = (30, 60)
META_RANGE = (70, 160)
MAX_COVERAGE_TERMS = 20
MIN_TERM_LENGTH = 4
TR_STEM = 5

STOPWORDS = {
    "en": frozenset("""about above after again also another because been before being between both could does doing down
        during each even every from further have having here hers herself him himself his how into itself just like more
        most much must myself only other ours ourselves over same should some such than that their theirs them themselves
        then there these they this those through under until very want well were what when where which while who whom
        will with would your yours yourself yourselves""".split()),
    "tr": frozenset("""ama ancak bana bazı belki ben beni benim bile birkaç birçok bizi bizim bunu bunun burada çok çünkü daha
        değil diye dolayı fakat gibi göre hangi hatta herhangi için ile ise kadar kendi kendini madem mi nasıl neden
        nerede niçin onlar onları onun orada olarak oldu olan olmak sadece sanki sonra şey şu şunu tüm veya yani
        yine zaten""".split()),
}
_WORD = re.compile(r"[^\W\d_]+(?:['’][^\W\d_]+)*", re.UNICODE)
_SENTENCE_END = re.compile(r"[.!?…]+(?=\s|$)")
_MD_IMAGE = re.compile(r"!\[([^\]]*)\]\(([^)\s]*)[^)]*\)")
_HTML_IMG = re.compile(r"<img\b([^>]*)>", re.IGNORECASE)
_ALT_ATTR = re.compile(r"""\balt\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.IGNORECASE)
_TAGS = re.compile(r"<[^>]*>")
_MD_LINK_OR_IMAGE = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_MD_MARKS = re.compile(r"(^|\n)\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+")


def _fold(text, language):
    """Lower-case with the Turkish dotted/dotless I rules."""
    if language == "tr":
        text = text.replace("I", "ı").replace("İ", "i")
    return text.lower()


def _plain(text):
    """Visible prose: image/link markup reduced to its label, tags and list marks removed."""
    text = _MD_LINK_OR_IMAGE.sub(lambda match: match.group(1), text)
    text = _TAGS.sub(" ", text)
    return _MD_MARKS.sub(r"\1", text)


def words(text, language="en"):
    return [_fold(match, language) for match in _WORD.findall(text)]


def sentences(text):
    """Sentence count: terminal punctuation runs, plus one for trailing text; blank lines also end a sentence."""
    count = 0
    for block in re.split(r"\n\s*\n", text):
        block = block.strip()
        if not block:
            continue
        count += len(_SENTENCE_END.findall(block))
        if not re.search(r"[.!?…]\s*$", block):
            count += 1
    return count


def syllables_tr(word):
    """Turkish syllables equal vowels (each syllable has exactly one)."""
    return sum(1 for char in word if char in "aeıioöuü")


def syllables_en(word):
    """Vowel-group estimate with a silent final e; an estimate, not a dictionary count."""
    word = re.sub(r"[^a-z]", "", word.lower())
    if not word:
        return 0
    count = len(re.findall(r"[aeiouy]+", word))
    if word.endswith("e") and not word.endswith(("le", "ee", "ye")) and count > 1:
        count -= 1
    elif word.endswith("es") and not word.endswith(("ses", "zes", "ces", "ges", "xes", "ches", "shes")) and count > 1:
        count -= 1
    return max(count, 1)


def _band(value, bands):
    return next(name for floor, name in bands if value >= floor)


def readability(body, language):
    """Flesch (EN) or Ateşman (TR) on the body prose. Needs at least 30 words; otherwise 'not enough text'."""
    if language not in LANGUAGES:
        return {"state": "unsupported_language", "language": language}
    meta = ATESMAN if language == "tr" else FLESCH
    prose = _plain(body)
    tokens = words(prose, language)
    sentence_count = sentences(prose)
    base = {**meta, "language": language, "words": len(tokens), "sentences": sentence_count}
    if len(tokens) < MIN_READABILITY_WORDS or sentence_count < 1:
        return {**base, "state": "not_enough_text", "minimum_words": MIN_READABILITY_WORDS, "value": None, "band": None}
    count = syllables_tr if language == "tr" else syllables_en
    syllable_count = sum(count(word) for word in tokens)
    per_word, per_sentence = syllable_count / len(tokens), len(tokens) / sentence_count
    if language == "tr":
        value = 198.825 - 40.175 * per_word - 2.610 * per_sentence
        bands = ATESMAN_BANDS
    else:
        value = 206.835 - 1.015 * per_sentence - 84.6 * per_word
        bands = FLESCH_BANDS
    value = max(0.0, min(100.0, value))
    return {**base, "state": "scored", "syllables": syllable_count, "value": round(value, 1),
            "band": _band(value, bands), "estimate": "syllables_counted_by_rule_not_dictionary"}


def _check(check_id, status, **details):
    return {"id": check_id, "status": status, **details}


def title_meta_checks(title, meta_description, topic, language):
    """Length, presence, topic-word and duplication checks. Length ranges are display guidelines, not limits."""
    title, meta = (title or "").strip(), (meta_description or "").strip()
    topic_words = [word for word in words(topic or "", language) if len(word) >= MIN_TERM_LENGTH
                   and word not in STOPWORDS[language]] if language in LANGUAGES else []
    checks = []
    if not title:
        checks.append(_check("title_present", "fail"))
    else:
        low, high = TITLE_RANGE
        checks.append(_check("title_length", "pass" if low <= len(title) <= high else "review", length=len(title),
                             guideline=f"{low}-{high} characters"))
    if not meta:
        checks.append(_check("meta_present", "fail"))
    else:
        low, high = META_RANGE
        checks.append(_check("meta_length", "pass" if low <= len(meta) <= high else "review", length=len(meta),
                             guideline=f"{low}-{high} characters"))
        if title and _fold(title, language) == _fold(meta, language):
            checks.append(_check("meta_differs_from_title", "review"))
    for check_id, text in (("title_mentions_topic", title), ("meta_mentions_topic", meta)):
        if not text or not topic_words:
            continue
        present = {_stem(word, language) for word in words(text, language)}
        found = [word for word in topic_words if _stem(word, language) in present]
        checks.append(_check(check_id, "pass" if found else "review", topic_words_found=found,
                             topic_words=topic_words))
    return checks


def alt_text_checks(body):
    """Markdown and HTML images in the saved text: missing or empty alternative text. No images is not a failure."""
    images = []
    for match in _MD_IMAGE.finditer(body or ""):
        images.append((match.start(), match.group(1)))
    for match in _HTML_IMG.finditer(body or ""):
        alt = _ALT_ATTR.search(match.group(1))
        images.append((match.start(), None if alt is None else (alt.group(1) if alt.group(1) is not None else alt.group(2))))
    images.sort(key=lambda item: item[0])
    if not images:
        return {"id": "image_alt_text", "status": "not_applicable", "images": 0, "missing": 0, "empty": 0}
    missing = sum(1 for _, alt in images if alt is None)
    empty = sum(1 for _, alt in images if alt is not None and not alt.strip())
    return {"id": "image_alt_text", "status": "pass" if not missing and not empty else "review",
            "images": len(images), "missing": missing, "empty": empty,
            "note": "an empty alt is valid for a purely decorative image; confirm each one"}


def _stem(word, language):
    """Turkish is agglutinative, so terms and matches use the first five letters; English matches exact words."""
    return word[:TR_STEM] if language == "tr" else word


def topic_coverage(draft_text, source_excerpts, language):
    """Share of recurring source terms that the draft also contains.

    Terms: words of 4+ letters, minus stop words, that appear in at least two sources (one source: at least twice).
    The 20 most widespread are compared with the draft. Source text is the bounded public-page excerpt only.
    """
    if language not in LANGUAGES:
        return {"id": "topic_coverage", "state": "unsupported_language", "language": language}
    excerpts = [text for text in source_excerpts if isinstance(text, str) and text.strip()]
    base = {"id": "topic_coverage", "language": language, "sources": len(excerpts), "limit": MAX_COVERAGE_TERMS,
            "formula": "covered terms / compared terms, over recurring words of the collected excerpts",
            "scope": "bounded_public_page_excerpts_not_full_pages_not_a_ranking_signal"}
    if not excerpts:
        return {**base, "state": "no_sources", "value": None, "terms": []}
    stop = STOPWORDS[language]
    source_count, total, surface = Counter(), Counter(), {}
    for text in excerpts:
        tokens = [word for word in words(_plain(text), language) if len(word) >= MIN_TERM_LENGTH and word not in stop]
        stems = Counter()
        for word in tokens:
            stem = _stem(word, language)
            stems[stem] += 1
            surface.setdefault(stem, Counter())[word] += 1
        for stem, n in stems.items():
            source_count[stem] += 1
            total[stem] += n
    chosen = [stem for stem in source_count if source_count[stem] >= 2 or (len(excerpts) == 1 and total[stem] >= 2)]
    chosen.sort(key=lambda stem: (-source_count[stem], -total[stem], stem))
    chosen = chosen[:MAX_COVERAGE_TERMS]
    if len(chosen) < 3:
        return {**base, "state": "not_enough_terms", "value": None, "terms": [], "minimum_terms": 3}
    present = {_stem(word, language) for word in words(_plain(draft_text), language)}
    terms = [{"term": surface[stem].most_common(1)[0][0], "sources": source_count[stem], "covered": stem in present}
             for stem in chosen]
    covered = sum(1 for row in terms if row["covered"])
    return {**base, "state": "scored", "value": round(100 * covered / len(terms), 1), "covered": covered,
            "compared": len(terms), "terms": terms,
            "missing": [row["term"] for row in terms if not row["covered"]]}


def content_subscores(*, title, body, meta_description, language, topic="", source_excerpts=()):
    """The four separate sub-scores for one saved text. There is no total."""
    draft = "\n".join(part for part in (title, meta_description, body) if part)
    return {"method": METHOD, "language": language, "interpretation": INTERPRETATION,
            "readability": readability(body, language),
            "topic_coverage": topic_coverage(draft, list(source_excerpts), language),
            "title_meta": title_meta_checks(title, meta_description, topic, language),
            "images": alt_text_checks(body),
            "combined_score": None}
