"""AI-agent robots.txt matrix built from robots files the crawl already fetched (C02.1).

No request is made here and nothing is fetched with an AI agent's user agent: the
crawl fetches robots.txt once per origin with our own user agent, and this module
only reads that text. Verdicts follow RFC 9309 as the AI operators describe it
(exact product-token groups merged, `*` fallback, longest match with Allow on ties,
`*`/`$` wildcards), not the stdlib parser behind `RobotsResult.allows()`, which uses
first-match order, substring agent matching (a `User-agent: Applebot` group would
capture `Applebot-Extended`) and no wildcards.
"""
import re
from urllib.parse import quote, urlsplit

METHOD = "ai-robots-v1"
MAX_ORIGINS = 5
MAX_PATHS = 10
MAX_FLAGS = 50
MAX_ROBOTS_CHARACTERS = 512_000  # RFC 9309 asks parsers to read at least 500 KiB.
STATES = ("allowed", "disallowed", "no_rule", "robots_unavailable")

# (token, operator, purpose). Purposes come from the Semrush/Ahrefs review; the vendor
# documentation re-check is pending (see RUNNER_PLAN C02.1 Contract).
AGENTS = (
    ("GPTBot", "openai", "training"),
    ("OAI-SearchBot", "openai", "search"),
    ("ChatGPT-User", "openai", "user_triggered"),
    ("Google-Extended", "google", "training_control_token"),
    ("PerplexityBot", "perplexity", "search"),
    ("Perplexity-User", "perplexity", "user_triggered"),
    ("ClaudeBot", "anthropic", "training"),
    ("Claude-SearchBot", "anthropic", "search"),
    ("Claude-User", "anthropic", "user_triggered"),
    ("Applebot-Extended", "apple", "training_control_token"),
    ("CCBot", "common_crawl", "open_dataset"),
)
AGENT_TOKENS = tuple(agent for agent, _operator, _purpose in AGENTS)

_PRODUCT_TOKEN = re.compile(r"[A-Za-z_-]+")
_ESCAPE = re.compile(r"%[0-9a-fA-F]{2}")


def _encode(value):
    """Percent-encode like the crawler stores URLs (UTF-8, uppercase escapes), keeping `*` and `$`."""
    return _ESCAPE.sub(lambda match: match.group(0).upper(), quote(value, safe="/?=&;:@!$'()*+,-._~%"))


def _pattern(value):
    anchored = value.endswith("$")
    body = value[:-1] if anchored else value
    return re.compile(".*".join(re.escape(part) for part in body.split("*")) + (r"\Z" if anchored else ""), re.DOTALL)


def parse_groups(text):
    """RFC 9309 groups: consecutive user-agent lines share the rules that follow them."""
    groups, current, in_rules = [], None, False
    for raw in text[:MAX_ROBOTS_CHARACTERS].removeprefix("﻿").splitlines():
        key, separator, value = raw.split("#", 1)[0].partition(":")
        if not separator:
            continue
        key, value = key.strip().lower(), value.strip()
        if key == "user-agent":
            if current is None or in_rules:
                current, in_rules = {"agents": set(), "rules": []}, False
                groups.append(current)
            token = _PRODUCT_TOKEN.match(value)
            current["agents"].add("*" if value.startswith("*") else token.group(0).lower() if token else "")
        elif key in {"allow", "disallow"} and current is not None:
            in_rules = True
            if value:  # An empty rule matches nothing (an empty Disallow allows everything).
                encoded = _encode(value)
                current["rules"].append((key == "allow", len(encoded), _pattern(encoded)))
    return groups


def decide(groups, token, target):
    """Return (group, allowed): group is "own", "wildcard" or "none"."""
    own = [group for group in groups if token.lower() in group["agents"]]
    chosen = own or [group for group in groups if "*" in group["agents"]]
    best = None
    for group in chosen:
        for allow, length, regex in group["rules"]:
            if regex.match(target) and (best is None or (length, allow) > best):
                best = (length, allow)
    return ("own" if own else "wildcard" if chosen else "none"), best is None or best[1]


def path_of(url):
    parts = urlsplit(url)
    return _encode(parts.path or "/") + (f"?{_encode(parts.query)}" if parts.query else "")


def origin_matrix(*, origin, robots_url, robots_status, text, urls):
    """One origin's agent × path matrix plus per-operator inconsistency flags."""
    paths = ["/"]
    for url in urls:
        path = path_of(url)
        if path not in paths and len(paths) < MAX_PATHS:
            paths.append(path)
    groups = parse_groups(text) if robots_status == "available" else []
    agents, flags = [], []
    for token, operator, purpose in AGENTS:
        cells = []
        for path in paths:
            if robots_status not in {"available", "missing"}:
                cells.append({"state": "robots_unavailable", "effective": None})
                continue
            group, allowed = decide(groups, token, path)
            effective = "allowed" if allowed else "disallowed"
            cells.append({"state": effective if group == "own" else "no_rule", "effective": effective})
        agents.append({"agent": token, "operator": operator, "purpose": purpose, "cells": cells})
    for operator in dict.fromkeys(operator for _token, operator, _purpose in AGENTS):
        rows = [row for row in agents if row["operator"] == operator]
        for index, path in enumerate(paths):
            allowed = [row["agent"] for row in rows if row["cells"][index]["effective"] == "allowed"]
            disallowed = [row["agent"] for row in rows if row["cells"][index]["effective"] == "disallowed"]
            if allowed and disallowed and len(flags) < MAX_FLAGS:
                flags.append({"operator": operator, "path": path, "allowed": allowed, "disallowed": disallowed})
    return {"origin": origin, "robots_url": robots_url, "robots_status": robots_status,
            "paths": paths, "agents": agents, "inconsistencies": flags}


def build_ai_robots(entries):
    """`entries`: (origin, RobotsResult, sampled page URLs on that origin), canonical origin first."""
    return {"method": METHOD, "origins": [origin_matrix(origin=origin, robots_url=robots.url,
        robots_status=robots.status, text=robots.text, urls=urls) for origin, robots, urls in entries[:MAX_ORIGINS]]}


def unavailable_matrix(origin, robots_status):
    """A crawl that stopped at robots discovery: every cell is robots_unavailable."""
    return {"method": METHOD, "origins": [origin_matrix(origin=origin, robots_url=origin + "/robots.txt",
        robots_status=robots_status, text="", urls=[])]}


def valid_matrix(value):
    """Shape check before serving stored JSON."""
    try:
        if type(value) is not dict or value.get("method") != METHOD or type(value.get("origins")) is not list:
            return False
        if not 1 <= len(value["origins"]) <= MAX_ORIGINS:
            return False
        for origin in value["origins"]:
            paths = origin["paths"]
            if (type(origin["origin"]) is not str or type(paths) is not list or not 1 <= len(paths) <= MAX_PATHS
                or any(type(path) is not str for path in paths)
                or [row["agent"] for row in origin["agents"]] != list(AGENT_TOKENS)
                or type(origin["inconsistencies"]) is not list or len(origin["inconsistencies"]) > MAX_FLAGS):
                return False
            for row in origin["agents"]:
                if len(row["cells"]) != len(paths) or any(cell["state"] not in STATES
                        or cell["effective"] not in {"allowed", "disallowed", None} for cell in row["cells"]):
                    return False
        return True
    except (KeyError, TypeError):
        return False
