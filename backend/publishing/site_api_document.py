"""D463: deterministic conversion of one approved revision into a blog authoring v2 draft document.

The approved body uses a small, documented text convention, never raw HTML:

* ``## Heading`` starts a section (the site renders it as h2); text before the first heading is refused.
* ``### Subheading`` / ``#### Subheading`` become h3/h4 inside a section.
* ``- item`` / ``* item`` lines become a bullet list, ``1. item`` lines a numbered list.
* ``> note`` lines become a blockquote note.
* ``**bold**``, ``*italic*`` and ``[label](https://…)`` or ``[label](/path)`` links are the only inline markup.
* A section whose first line starts with ``Q:`` is a FAQ section of ``Q:`` / ``A:`` pairs.

Every other character is escaped, so the site's sanitizer receives only the tags generated here.
"""
from hashlib import sha256
import html
import json
import re

from django.core.exceptions import ValidationError

SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
LINK = re.compile(r"\[([^\]\n]{1,200})\]\((https://[^\s()<>\"]{1,500}|/[^\s()<>\"]{0,500})\)")
UNVERIFIED_MARKERS = ("AI DRAFT", "[UNVERIFIED", "[SOURCE ")
MAX_SECTIONS = 100
MAX_FAQS = 40
PUBLISHABLE_KINDS = frozenset({"blog", "refresh"})


def _inline(text):
    """Escape everything, then add only bold, italic and safe links."""
    out, last = [], 0
    for match in LINK.finditer(text):
        out.append(_emphasis(html.escape(text[last:match.start()], quote=False)))
        out.append(f'<a href="{html.escape(match.group(2), quote=True)}">'
                   f'{_emphasis(html.escape(match.group(1), quote=False))}</a>')
        last = match.end()
    out.append(_emphasis(html.escape(text[last:], quote=False)))
    return "".join(out)


def _emphasis(text):
    text = re.sub(r"\*\*(\S(?:.*?\S)?)\*\*", r"<strong>\1</strong>", text)
    return re.sub(r"(?<![*\w])\*(\S(?:.*?\S)?)\*(?![*\w])", r"<em>\1</em>", text)


def _blocks(lines):
    """Line convention → semantic HTML for one text section or one FAQ answer."""
    parts, paragraph, items, kind = [], [], [], None

    def flush():
        nonlocal paragraph, items, kind
        if paragraph:
            parts.append("<p>" + _inline(" ".join(paragraph)) + "</p>")
        if items:
            tag = "blockquote" if kind == "quote" else kind
            inner = "<p>" + _inline(" ".join(items)) + "</p>" if kind == "quote" else "".join(
                f"<li>{_inline(item)}</li>" for item in items)
            parts.append(f"<{tag}>{inner}</{tag}>")
        paragraph, items, kind = [], [], None

    for raw in lines:
        line = raw.strip()
        heading = re.fullmatch(r"(#{3,4})\s+(.{1,200})", line)
        bullet = re.fullmatch(r"[-*]\s+(.+)", line)
        numbered = re.fullmatch(r"\d{1,3}[.)]\s+(.+)", line)
        quote = re.fullmatch(r">\s?(.*)", line)
        if not line:
            flush()
        elif heading:
            flush()
            level = len(heading.group(1))
            parts.append(f"<h{level}>{_inline(heading.group(2).strip())}</h{level}>")
        elif line.startswith("#"):
            raise ValidationError("Use ## for section headings and ### or #### inside a section.")
        elif bullet or numbered or quote:
            current = "ul" if bullet else "ol" if numbered else "quote"
            if paragraph or kind not in {None, current}:
                flush()
            kind = current
            items.append((bullet or numbered or quote).group(1).strip())
        else:
            if items:
                flush()
            paragraph.append(line)
    flush()
    return "".join(parts)


def _faqs(lines):
    pairs, question, answer = [], None, []
    for raw in lines:
        line = raw.strip()
        if line.startswith("Q:"):
            if question is not None:
                pairs.append((question, answer))
            question, answer = line[2:].strip(), []
        elif line.startswith("A:") and question is not None and not answer:
            answer.append(line[2:].strip())
        elif question is not None and answer:
            answer.append(line)
        elif line:
            raise ValidationError("Write FAQ sections as Q: question lines, each followed by an A: answer.")
    if question is not None:
        pairs.append((question, answer))
    faqs = []
    for question, answer in pairs:
        body = _blocks(answer)
        if not 1 <= len(question) <= 255 or not body:
            raise ValidationError("Every FAQ needs a question of up to 255 characters and an answer.")
        faqs.append({"translations": [{"question": question, "answer": body}]})
    if not 1 <= len(faqs) <= MAX_FAQS:
        raise ValidationError("A FAQ section needs between 1 and 40 questions.")
    return faqs


def parse_body(body):
    """Approved body → ordered sections: (heading, "text", html) or (heading, "faq", faqs)."""
    if any(marker in body for marker in UNVERIFIED_MARKERS):
        raise ValidationError("Remove the unverified AI draft labels and verify the text before publishing.")
    sections, heading, lines = [], None, []

    def close():
        if heading is None:
            if any(line.strip() for line in lines):
                raise ValidationError("Start the article with a ## section heading.")
            return
        first = next((line.strip() for line in lines if line.strip()), "")
        if first.startswith("Q:"):
            sections.append((heading, "faq", _faqs(lines)))
            return
        content = _blocks(lines)
        if not content:
            raise ValidationError("Every section needs text under its heading.")
        sections.append((heading, "text", content))

    for line in body.replace("\r\n", "\n").split("\n"):
        match = re.fullmatch(r"##\s+(.+)", line.strip())
        if match:
            close()
            heading, lines = match.group(1).strip(), []
            if len(heading) > 255:
                raise ValidationError("Section headings are limited to 255 characters.")
        else:
            lines.append(line)
    close()
    if not 1 <= len(sections) <= MAX_SECTIONS:
        raise ValidationError("An article needs between 1 and 100 ## sections.")
    return sections


def validate_package(package, languages):
    """The publication fields the approved revision does not carry; returned normalized."""
    expected = {"language", "slugs", "short_description", "seo_title", "author"}
    if type(package) is not dict or set(package) != expected:
        raise ValidationError("Choose the language, slugs, short description, SEO title and author.")
    language, slugs = package["language"], package["slugs"]
    if language not in languages or type(slugs) is not dict or set(slugs) != set(languages):
        raise ValidationError("Choose a source language and one slug for every site language.")
    if any(type(slug) is not str or len(slug) > 250 or not SLUG.fullmatch(slug) for slug in slugs.values()):
        raise ValidationError("Slugs use lowercase Latin letters, digits and single hyphens.")
    if len(set(slugs.values())) != len(slugs):
        raise ValidationError("Each language needs its own slug.")
    text = {key: package[key] for key in ("short_description", "seo_title", "author")}
    if any(type(value) is not str for value in text.values()):
        raise ValidationError("Check the short description, SEO title and author.")
    text = {key: value.strip() for key, value in text.items()}
    if (not 1 <= len(text["short_description"]) <= 500 or not 1 <= len(text["seo_title"]) <= 255
        or len(text["author"]) > 120):
        raise ValidationError("Short description (1–500), SEO title (1–255) and author (up to 120) are required.")
    return {"language": language, "slugs": {code: slugs[code] for code in languages}, **text}


def build_document(revision, package, languages):
    """The exact authoring v2 creation document; other languages are slug-only reservations."""
    if revision.kind not in PUBLISHABLE_KINDS:
        raise ValidationError("Only blog articles and article refreshes go to a website blog.")
    if not revision.meta_description.strip():
        raise ValidationError("Add a meta description to the approved revision; it becomes the SEO description.")
    package = validate_package(package, languages)
    source = package["language"]
    translations = [{"language": source, "title": revision.title.strip(), "slug": package["slugs"][source],
                     "short_description": package["short_description"], "seo_title": package["seo_title"],
                     "seo_description": revision.meta_description.strip()}]
    translations += [{"language": code, "slug": package["slugs"][code]} for code in languages if code != source]
    sections = []
    for index, (heading, kind, content) in enumerate(parse_body(revision.body), start=1):
        section = {"order": index * 10, "section_type": kind,
                   "translations": [{"language": source, "heading": heading}]}
        if kind == "text":
            section["translations"][0]["body"] = content
        else:
            section["faqs"] = [{"translations": [{"language": source, **faq["translations"][0]}]} for faq in content]
        sections.append(section)
    return {"internal_title": revision.title.strip()[:200], "author": package["author"], "category": None, "tags": [],
            "translations": translations, "sections": sections}, package


def document_digest(document):
    return sha256(json.dumps(document, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def quality_checks(document, site_url):
    """Deterministic on-page checks shown before sending; editorial heuristics, not ranking rules."""
    source = document["translations"][0]
    bodies = [t.get("body", "") for s in document["sections"] for t in s["translations"]]
    answers = [t["answer"] for s in document["sections"] for faq in s.get("faqs", []) for t in faq["translations"]]
    text = re.sub(r"<[^>]+>", " ", " ".join(bodies + answers))
    words = len(re.findall(r"\w+", html.unescape(text)))
    links = re.findall(r'href="([^"]+)"', " ".join(bodies + answers))
    host = site_url.split("://", 1)[-1]
    internal = [link for link in links if link.startswith("/") or html.unescape(link).split("/")[2:3] == [host]]
    faq_count = sum(len(s.get("faqs", [])) for s in document["sections"])
    return [
        {"code": "seo_title_length", "ok": 30 <= len(source["seo_title"]) <= 60, "value": len(source["seo_title"])},
        {"code": "seo_description_length", "ok": 70 <= len(source["seo_description"]) <= 160,
         "value": len(source["seo_description"])},
        {"code": "faq_present", "ok": faq_count > 0, "value": faq_count},
        {"code": "internal_link_present", "ok": bool(internal), "value": len(internal)},
        {"code": "external_links", "ok": len(links) - len(internal) <= 12, "value": len(links) - len(internal)},
        {"code": "word_count", "ok": words >= 300, "value": words},
        {"code": "section_count", "ok": len(document["sections"]) >= 3, "value": len(document["sections"])},
    ]
