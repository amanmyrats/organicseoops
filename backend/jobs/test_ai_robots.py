from urllib.robotparser import RobotFileParser

from django.test import SimpleTestCase

from .ai_robots import (AGENT_TOKENS, MAX_PATHS, build_ai_robots, decide, origin_matrix, parse_groups, path_of,
                        unavailable_matrix, valid_matrix)
from .crawling import RobotsResult

ROBOTS = """# comment
User-agent: Applebot
Disallow: /

User-agent: GPTBot
User-agent: ClaudeBot   # one group for both tokens
Disallow: /
Allow: /public
Disallow: /public/drafts

user-agent: gptbot/1.2
Allow: /merged

User-agent: *
Disallow: /*.pdf$
Disallow: /tmp
Allow: /tmp
Disallow: /%c3%bcr%C3%BCn
Disallow:
"""


def cells(matrix, agent):
    row = next(row for row in matrix["agents"] if row["agent"] == agent)
    return [(cell["state"], cell["effective"]) for cell in row["cells"]]


class AiRobotsTests(SimpleTestCase):
    def test_rfc9309_groups_longest_match_and_wildcards(self):
        groups = parse_groups(ROBOTS)
        # Exact product tokens: an Applebot group does not capture Applebot-Extended (the stdlib parser does).
        self.assertEqual(decide(groups, "Applebot-Extended", "/"), ("wildcard", True))
        stdlib = RobotFileParser(); stdlib.parse(ROBOTS.splitlines())
        self.assertFalse(stdlib.can_fetch("Applebot-Extended", "https://x.example/"))
        self.assertEqual(decide(groups, "Applebot", "/"), ("own", False))
        self.assertEqual(decide(groups, "GPTBot", "/"), ("own", False))
        self.assertEqual(decide(groups, "GPTBot", "/public/page"), ("own", True))  # longest match, not file order
        self.assertEqual(decide(groups, "ClaudeBot", "/public/drafts/x"), ("own", False))
        self.assertEqual(decide(groups, "GPTBot", "/merged/x"), ("own", True))  # same-token groups merge
        self.assertEqual(decide(groups, "ClaudeBot", "/merged/x"), ("own", False))
        self.assertEqual(decide(groups, "CCBot", "/file.pdf"), ("wildcard", False))
        self.assertEqual(decide(groups, "CCBot", "/file.pdf?x=1"), ("wildcard", True))  # $ anchors the end
        self.assertEqual(decide(groups, "CCBot", "/a/b.pdf"), ("wildcard", False))
        self.assertEqual(decide(groups, "CCBot", "/tmp/a"), ("wildcard", True))  # Allow wins a tie
        self.assertEqual(decide(groups, "CCBot", path_of("https://x.example/%C3%BCr%C3%BCn/a")), ("wildcard", False))
        self.assertEqual(decide(groups, "CCBot", path_of("https://x.example/ürün")), ("wildcard", False))
        self.assertEqual(decide(parse_groups(""), "CCBot", "/"), ("none", True))
        self.assertEqual(decide(parse_groups("﻿User-agent: GPTBot\nDisallow: /"), "GPTBot", "/"), ("own", False))
        self.assertEqual(decide(parse_groups("Disallow: /\nUser-agent: CCBot\nAllow: /x"), "CCBot", "/"), ("own", True))

    def test_matrix_states_flags_and_bounds(self):
        urls = ["https://x.example/", "https://x.example/public/a", "https://x.example/public/a",
                *(f"https://x.example/p{number}" for number in range(20))]
        matrix = origin_matrix(origin="https://x.example", robots_url="https://x.example/robots.txt",
            robots_status="available", text=ROBOTS, urls=urls)
        self.assertEqual(matrix["paths"][:3], ["/", "/public/a", "/p0"])
        self.assertEqual(len(matrix["paths"]), MAX_PATHS)
        self.assertEqual([row["agent"] for row in matrix["agents"]], list(AGENT_TOKENS))
        self.assertEqual(cells(matrix, "GPTBot")[:2], [("disallowed", "disallowed"), ("allowed", "allowed")])
        self.assertEqual(cells(matrix, "OAI-SearchBot")[:2], [("no_rule", "allowed"), ("no_rule", "allowed")])
        self.assertEqual(cells(matrix, "Applebot-Extended")[0], ("no_rule", "allowed"))
        flags = matrix["inconsistencies"]
        self.assertIn({"operator": "openai", "path": "/", "allowed": ["OAI-SearchBot", "ChatGPT-User"],
                       "disallowed": ["GPTBot"]}, flags)
        self.assertIn({"operator": "anthropic", "path": "/p0", "allowed": ["Claude-SearchBot", "Claude-User"],
                       "disallowed": ["ClaudeBot"]}, flags)
        self.assertFalse(any(flag["path"] == "/public/a" and flag["operator"] == "openai" for flag in flags))
        self.assertFalse(any(flag["operator"] in {"google", "apple", "common_crawl"} for flag in flags))

        missing = origin_matrix(origin="https://x.example", robots_url="https://x.example/robots.txt",
            robots_status="missing", text="User-agent: *\nDisallow: /", urls=[])
        self.assertEqual({cell for agent in AGENT_TOKENS for cell in cells(missing, agent)}, {("no_rule", "allowed")})
        failed = unavailable_matrix("https://x.example", "failed")["origins"][0]
        self.assertEqual({cell for agent in AGENT_TOKENS for cell in cells(failed, agent)}, {("robots_unavailable", None)})
        self.assertEqual(failed["inconsistencies"], [])

    def test_build_from_crawl_results_and_shape_check(self):
        available = RobotsResult(url="https://x.example/robots.txt", status="available", text="User-agent: CCBot\nDisallow: /")
        refused = RobotsResult(url="https://cdn.x.example/robots.txt", status="denied")
        built = build_ai_robots([("https://x.example", available, ["https://x.example/a"]),
                                 ("https://cdn.x.example", refused, [])])
        self.assertTrue(valid_matrix(built))
        self.assertEqual(cells(built["origins"][0], "CCBot"), [("disallowed", "disallowed")] * 2)
        self.assertEqual(cells(built["origins"][1], "CCBot"), [("robots_unavailable", None)])
        self.assertTrue(valid_matrix(unavailable_matrix("https://x.example", "denied")))
        for broken in (None, {}, {**built, "method": "other"}, {**built, "origins": []},
                       {**built, "origins": [{**built["origins"][0], "agents": built["origins"][0]["agents"][1:]}]},
                       {**built, "origins": [{**built["origins"][0], "paths": ["/"]}]}):
            self.assertFalse(valid_matrix(broken))
        tampered = {**built["origins"][0], "agents": [{**row, "cells": [{"state": "maybe", "effective": None}] * 2}
                                                       for row in built["origins"][0]["agents"]]}
        self.assertFalse(valid_matrix({**built, "origins": [tampered]}))
