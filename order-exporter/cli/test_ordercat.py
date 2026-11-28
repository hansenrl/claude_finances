"""Tests for ordercat. Run: python3 -m unittest discover -s cli  (or npm run test:cli)"""
import csv
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent))
import ordercat  # noqa: E402

SAMPLE = Path(__file__).parent.parent / "tests" / "fixtures" / "sample-export.json"


class FakeClient:
    """Stands in for anthropic.Anthropic(); records requests, answers with a fixed category."""

    def __init__(self, category):
        self.requests = []
        self.category = category
        self.beta = SimpleNamespace(messages=SimpleNamespace(create=self._create))

    def _create(self, **kw):
        self.requests.append(kw)
        lines = kw["messages"][0]["content"].split("\n")[1:]
        items = [{"id": json.loads(l)["id"], "category": self.category} for l in lines]
        return SimpleNamespace(stop_reason="end_turn",
                               content=[SimpleNamespace(type="text", text=json.dumps({"items": items}))])


class OrdercatTest(unittest.TestCase):
    def setUp(self):
        self.rules = ordercat.Rules(ordercat.DEFAULT_RULES)
        self.orders = ordercat.load_orders([str(SAMPLE)])

    def rows(self):
        return [r for o in self.orders for r in ordercat.allocate(o)]

    def test_allocation_sums_to_order_totals(self):
        for o in self.orders:
            rows = ordercat.allocate(o)
            self.assertAlmostEqual(sum(r["allocated_total"] for r in rows), o["total"], places=2, msg=o["order_id"])

    def test_rules_categorize_sample(self):
        rows = ordercat.categorize_rows(self.rows(), self.rules, [], {}, None)
        cats = {r["item"]["title"]: r["category"] for r in rows}
        self.assertEqual(cats["Purina ONE Dry Dog Food, Lamb and Rice, 16.5 lb"], "Pets")
        self.assertEqual(cats["Good & Gather Organic Bananas - 2lb"], "Groceries & Food")
        self.assertEqual(cats["Tide Pods Laundry Detergent 42ct"], "Household Supplies")

    def test_override_beats_rules(self):
        ov = [(ordercat.re.compile("purina", ordercat.re.I), "Gifts, Party & Seasonal")]
        rows = ordercat.categorize_rows(self.rows(), self.rules, ov, {}, None)
        r = next(r for r in rows if "Purina" in r["item"]["title"])
        self.assertEqual((r["category"], r["category_source"]), ("Gifts, Party & Seasonal", "override"))

    def test_ai_only_for_unmatched_and_cached(self):
        with tempfile.TemporaryDirectory() as d:
            cache_path = Path(d) / "ai-categories.json"
            cache = {}
            client = FakeClient("Home & Kitchen")
            ai_fn = ordercat.make_ai_fn(self.rules, cache, cache_path, "claude-opus-5-5", client=client)
            rows = self.rows()
            rows[0]["item"] = {**rows[0]["item"], "title": "Mystery Widget 3000"}
            ordercat.categorize_rows(rows, self.rules, [], cache, "unmatched", ai_fn)
            self.assertEqual(len(client.requests), 1)
            sent = client.requests[0]["messages"][0]["content"]
            self.assertIn("Mystery Widget 3000", sent)
            self.assertNotIn("Purina", sent, "rule-matched items are not sent")
            self.assertNotIn("41.27", sent, "no prices are sent")
            self.assertEqual(rows[0]["category"], "Home & Kitchen")
            self.assertEqual(rows[0]["category_source"], "ai")
            schema = client.requests[0]["output_config"]["format"]["schema"]
            self.assertIn("Other", schema["properties"]["items"]["items"]["properties"]["category"]["enum"])
            self.assertEqual(json.loads(cache_path.read_text()), {"mystery widget 3000": "Home & Kitchen"})

            # Second run: served from cache, no API call.
            client2 = FakeClient("Pets")
            ai_fn2 = ordercat.make_ai_fn(self.rules, cache, cache_path, "claude-opus-5-5", client=client2)
            rows2 = self.rows()
            rows2[0]["item"] = {**rows2[0]["item"], "title": "Mystery Widget 3000"}
            ordercat.categorize_rows(rows2, self.rules, [], ordercat.load_cache(cache_path), "unmatched", ai_fn2)
            self.assertEqual(client2.requests, [])
            self.assertEqual(rows2[0]["category_source"], "ai-cache")

    def test_cli_writes_outputs(self):
        with tempfile.TemporaryDirectory() as d:
            ordercat.main([str(SAMPLE), "-o", d, "--quiet"])
            for f in ["items_categorized.csv", "orders_categorized.json", "monthly_by_category.csv",
                      "budget_tracker.csv", "summary.md"]:
                self.assertTrue((Path(d) / f).exists(), f)
            with open(Path(d) / "budget_tracker.csv", newline="") as f:
                bt = list(csv.reader(f))
            self.assertEqual(bt[0], ["Trans. Date", "Post Date", "Description", "Amount", "Category"])
            total = sum(float(r[3]) for r in bt[1:])
            self.assertAlmostEqual(total, sum(o["total"] for o in self.orders), places=2)


if __name__ == "__main__":
    unittest.main()
