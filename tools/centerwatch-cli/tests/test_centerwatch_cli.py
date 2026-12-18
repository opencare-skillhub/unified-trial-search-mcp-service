"""Unit tests (and optional live smoke test) for centerwatch-cli."""

from __future__ import annotations

import io
import json
import os
import unittest
import urllib.error
from unittest.mock import patch

from centerwatch_cli.cli import main as cli_main
from centerwatch_cli.client import CenterWatchClient, CenterWatchError, MAX_PAGES_CAP, SearchParams, build_search_body
from centerwatch_cli.formatters import format_detail_output, format_search_output


class _FakeResponse:
    def __init__(self, payload: dict) -> None:
        self._bytes = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._bytes

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *args: object) -> None:
        return None


class TestCenterWatchCLI(unittest.TestCase):
    def test_build_search_body_filters(self) -> None:
        body = build_search_body(
            SearchParams(
                query="KRAS",
                condition_id=35,
                phases=["2", "3"],
                actively_recruiting=True,
                min_age=18,
                max_age=75,
                gender="female",
                country="China",
                lat=31.23,
                lon=121.47,
                distance="50mi",
                featured_only=True,
                page=2,
                size=15,
            )
        )
        self.assertEqual(body["from"], 15)
        self.assertEqual(body["size"], 15)
        q = body["query"]["bool"]
        self.assertEqual(q["must"]["multi_match"]["query"], "KRAS")
        filters = q["filter"]
        self.assertIn({"term": {"ctls_conditions.condition_id": 35}}, filters)
        self.assertIn({"term": {"featured_trial": True}}, filters)
        phase_filter = next(f for f in filters if "bool" in f and "should" in f["bool"] and any("phase" in s.get("match", {}) for s in f["bool"]["should"]))
        phases = [s["match"]["phase"]["query"] for s in phase_filter["bool"]["should"]]
        self.assertEqual(phases, ["2", "1/2", "2/3", "3", "3/4"])

    def test_search_caps_max_pages_and_paginates(self) -> None:
        calls: list[dict] = []

        def fake_open(req, timeout=20.0):
            body = json.loads(req.data.decode("utf-8"))
            calls.append(body)
            return _FakeResponse(
                {
                    "hits": {
                        "total": {"value": 100},
                        "hits": [{"_source": {"nct_id": f"NCT0000000{len(calls)}", "brief_title": "Test"}}],
                    }
                }
            )

        client = CenterWatchClient(delay_sec=0.0, opener=fake_open, sleep_fn=lambda _: None)
        res = client.search(SearchParams(condition_id=35, size=1, max_pages=10))
        self.assertEqual(len(calls), MAX_PAGES_CAP)
        self.assertTrue(res["cap_applied"])
        self.assertTrue(res["truncated"])
        self.assertEqual(res["returned"], MAX_PAGES_CAP)

        # Unclamped size=100, page=0 must clamp to size=50, page=1 so page 2 still runs when total=75
        calls.clear()

        def fake_open_clamped(req, timeout=20.0):
            body = json.loads(req.data.decode("utf-8"))
            calls.append(body)
            return _FakeResponse(
                {
                    "hits": {
                        "total": {"value": 75},
                        "hits": [{"_source": {"nct_id": f"NCT0000001{len(calls)}", "brief_title": "Test"}}],
                    }
                }
            )

        client2 = CenterWatchClient(delay_sec=0.0, opener=fake_open_clamped, sleep_fn=lambda _: None)
        res2 = client2.search(SearchParams(condition_id=35, page=0, size=100, max_pages=2))
        self.assertEqual(res2["page"], 1)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["from"], 0)
        self.assertEqual(calls[1]["from"], 50)

    def test_retry_on_429_then_succeed(self) -> None:
        attempts = {"n": 0}
        sleeps: list[float] = []

        def fake_open(req, timeout=20.0):
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", {}, None)
            return _FakeResponse({"_source": {"nct_id": "NCT05547074", "brief_title": "PDAC Study"}})

        client = CenterWatchClient(delay_sec=0.0, opener=fake_open, sleep_fn=sleeps.append)
        detail = client.get_detail("NCT05547074")
        self.assertEqual(detail["nct_id"], "NCT05547074")
        self.assertEqual(attempts["n"], 2)
        self.assertEqual(len(sleeps), 1)

    def test_formatters_and_cli_smoke(self) -> None:
        def fake_open(req, timeout=20.0):
            if req.full_url.endswith("/search"):
                return _FakeResponse(
                    {
                        "hits": {
                            "total": {"value": 1},
                            "hits": [
                                {
                                    "_source": {
                                        "nct_id": "NCT05547074",
                                        "brief_title": "PDAC Score",
                                        "overall_status": "Completed",
                                        "phase": "N/A",
                                        "lead_sponsor": "Zhejiang University",
                                        "last_update_posted": "2022-09-01",
                                        "facilities": [{"country": "China"}],
                                    }
                                }
                            ],
                        }
                    }
                )
            return _FakeResponse({"_source": {"nct_id": "NCT05547074", "brief_title": "PDAC Score"}})

        client = CenterWatchClient(delay_sec=0.0, opener=fake_open, sleep_fn=lambda _: None)
        buf = io.StringIO()
        with patch("sys.stdout", buf):
            rc = cli_main(["search", "--condition-id", "35", "--format", "csv"], client=client)
        self.assertEqual(rc, 0)
        self.assertIn("NCT05547074", buf.getvalue())

        md = format_detail_output({"nct_id": "NCT05547074", "brief_title": "PDAC Score", "inclusion_criteria": "Age >= 18"}, "md")
        self.assertIn("Inclusion Criteria", md)
        self.assertIn("NCT05547074", format_search_output({"results": [{"nct_id": "NCT05547074"}], "total_results": 1, "returned": 1}, "json"))

    def test_missing_condition_raises(self) -> None:
        def fake_open(req, timeout=20.0):
            return _FakeResponse({"hits": {"hits": []}})

        client = CenterWatchClient(delay_sec=0.0, opener=fake_open, sleep_fn=lambda _: None)
        with self.assertRaises(CenterWatchError):
            client.resolve_condition_id("nonexistent-condition-xyz")

    @unittest.skipUnless(os.environ.get("CENTERWATCH_LIVE_TEST") == "1", "Set CENTERWATCH_LIVE_TEST=1 for live smoke check")
    def test_live_pancreatic_smoke(self) -> None:
        client = CenterWatchClient(delay_sec=0.5)
        res = client.search(SearchParams(condition_id=35, actively_recruiting=True, size=2, max_pages=1))
        self.assertGreater(res["total_results"], 0)
        self.assertEqual(len(res["results"]), 2)


if __name__ == "__main__":
    unittest.main()
