from decimal import Decimal

from django.test import SimpleTestCase

from . import local_grid as grid

CENTER = {"center_latitude": "41.0082000", "center_longitude": "28.9784000", "size": 5, "spacing_km": "2"}
TARGET = {"place_ids": ["ChIJtarget"], "domain": "Example.com"}
EXPECTED = {"keyword": "plumber", "language_code": "en", "location_coordinate": "41.0082000,28.9784000,15z"}


def item(rank, title, place_id=None, domain=None, kind="maps_search", rating=None):
    row = {"type": kind, "rank_absolute": rank, "rank_group": rank, "title": title, "place_id": place_id, "domain": domain}
    if rating is not None:
        row["rating"] = {"value": rating, "votes_count": 10, "rating_max": 5}
    return row


def payload(items, echo=None):
    return {"status_code": 20000, "tasks": [{"status_code": 20000, "id": "t1", "data": echo or EXPECTED,
        "result": [{"items_count": len(items), "items": items}]}]}


class GridGeometryTests(SimpleTestCase):
    def test_grid_is_centred_row_major_and_symmetric(self):
        built = grid.build_grid(CENTER)
        points = built["points"]
        self.assertEqual(len(points), 25)
        self.assertEqual([point["index"] for point in points], list(range(25)))
        centre = points[12]
        self.assertEqual((centre["latitude"], centre["longitude"]), ("41.0082000", "28.9784000"))
        self.assertGreater(Decimal(points[0]["latitude"]), Decimal(points[24]["latitude"]))  # north-west first
        self.assertLess(Decimal(points[0]["longitude"]), Decimal(points[4]["longitude"]))
        # Two km spacing is about 0.0181 degrees of latitude.
        step = Decimal(points[7]["latitude"]) - Decimal(points[12]["latitude"])
        self.assertAlmostEqual(float(step), 2 / 110.574, places=5)
        self.assertEqual(built["zoom"], 15)
        self.assertEqual(centre["location_coordinate"], "41.0082000,28.9784000,15z")

    def test_grid_input_is_validated(self):
        for change in ({"size": 4}, {"size": True}, {"spacing_km": "0.4"}, {"spacing_km": "11"}, {"center_latitude": "85"},
                {"center_longitude": "181"}, {"center_latitude": "abc"}, {"center_latitude": "NaN"}, {"center_latitude": 41.0}):
            with self.assertRaises(grid.GridError, msg=change):
                grid.build_grid({**CENTER, **change})
        with self.assertRaises(grid.GridError):
            grid.build_grid({**CENTER, "extra": 1})
        with self.assertRaises(grid.GridError):
            grid.build_grid({**CENTER, "center_longitude": "179.99", "spacing_km": "10", "size": 7})

    def test_cost_estimate_is_points_times_price(self):
        self.assertEqual(grid.estimate_cost(25, "0.002")["estimated_total_usd"], "0.050000")
        for bad in (0, 50, True):
            with self.assertRaises(grid.GridError):
                grid.estimate_cost(bad, "0.002")
        with self.assertRaises(grid.GridError):
            grid.estimate_cost(9, "-1")


class GridScoringTests(SimpleTestCase):
    def test_rank_buckets_and_cap(self):
        places = grid.parse_point(payload([item(1, "A", "p1"), item(2, "B", "p2"), item(5, "Mine", "ChIJtarget")]), EXPECTED)
        point = grid.score_point(places, TARGET)
        self.assertEqual((point["rank"], point["bucket"], point["listed"]), (5, "average", True))
        self.assertEqual([c["title"] for c in point["competitors"]], ["A", "B"])
        beyond = grid.score_point(grid.parse_point(payload([item(30, "Mine", None, "www.example.com")]), EXPECTED), TARGET)
        self.assertEqual((beyond["rank"], beyond["reported_rank"], beyond["bucket"], beyond["listed"]), (21, 30, "poor", True))
        absent = grid.score_point(grid.parse_point(payload([item(1, "A", "p1")]), EXPECTED), TARGET)
        self.assertEqual((absent["rank"], absent["listed"], absent["bucket"]), (21, False, "poor"))
        self.assertEqual(grid.bucket_for(3), "good")
        self.assertEqual(grid.bucket_for(10), "average")
        self.assertEqual(grid.bucket_for(11), "poor")

    def test_paid_items_are_never_ranked_or_competitors(self):
        places = grid.parse_point(payload([item(1, "Ad", "pad", kind="maps_paid_item"), item(2, "Mine", "ChIJtarget")]), EXPECTED)
        self.assertEqual([place["rank"] for place in places], [2])

    def test_summary_average_failed_points_and_competitors(self):
        observations = [
            (0, grid.parse_point(payload([item(1, "Mine", "ChIJtarget"), item(2, "Rival", "r1", "rival.test", rating=4.5)]), EXPECTED)),
            (1, grid.parse_point(payload([item(1, "Rival", "r1", "rival.test"), item(2, "Other", "o1"), item(4, "Mine", "ChIJtarget")]), EXPECTED)),
            (2, grid.parse_point(payload([item(1, "Rival", "r1", "rival.test")]), EXPECTED)),
            (3, None),
        ]
        summary = grid.summarize(observations, TARGET)
        self.assertEqual((summary["points_scored"], summary["points_failed"], summary["listed_points"]), (3, 1, 2))
        # ranks: 1, 4, 21 -> 26/3 = 8.67
        self.assertEqual(summary["average_rank"], "8.67")
        self.assertEqual(summary["buckets"], {"good": 1, "average": 1, "poor": 1})
        self.assertEqual(summary["competitors"][0]["place_id"], "r1")
        self.assertEqual(summary["competitors"][0]["points"], 3)
        self.assertEqual(summary["competitors"][0]["average_rank"], "1.33")
        self.assertEqual(grid.summarize([(0, None)], TARGET)["average_rank"], None)

    def test_target_and_payload_validation(self):
        for bad in ({}, {"domain": ""}, {"place_ids": "x"}, {"place_ids": [], "domain": None}, {"other": 1}, {"domain": "a b"}):
            with self.assertRaises(grid.GridError, msg=bad):
                grid.validate_target(bad)
        wrong_echo = payload([item(1, "A", "p1")], echo={**EXPECTED, "location_coordinate": "0,0,15z"})
        for bad in (wrong_echo, {"status_code": 40000}, payload([item(0, "A", "p1")]), payload([{"type": "maps_search", "rank_absolute": "1"}])):
            with self.assertRaises(grid.GridError, msg=bad):
                grid.parse_point(bad, EXPECTED)
        mismatched = payload([item(1, "A", "p1")])
        mismatched["tasks"][0]["result"][0]["items_count"] = 2
        with self.assertRaises(grid.GridError):
            grid.parse_point(mismatched, EXPECTED)
        empty = {"status_code": 20000, "tasks": [{"status_code": 20000, "data": EXPECTED, "result": [{"items_count": 0, "items": None}]}]}
        self.assertEqual(grid.parse_point(empty, EXPECTED), [])
