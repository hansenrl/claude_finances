#!/usr/bin/env python3
"""ordercat: categorize and summarize Amazon/Target order exports.

Reads the JSON files the Order History Exporter extension downloads, assigns
every item a spending category, spreads each order's tax/shipping/discounts
across its items (so category totals add up to what you were charged), and
writes:

  items_categorized.csv     one row per item, with category and allocated cost
  orders_categorized.json   the orders, with item.category / item.allocated_total
  monthly_by_category.csv   month x category totals (for spreadsheets/charts)
  budget_tracker.csv        import into budget-tracker/ (Discover CSV layout)
  summary.md                spending report (also printed to the terminal)

Categories come from, in order of precedence:
  1. your overrides file (regex -> category), e.g. {"kirkland.*towel": "Household Supplies"}
  2. the AI cache (<out>/ai-categories.json: title -> category; hand-editable)
  3. the keyword rules shared with the extension (extension/rules/category-rules.json)
  4. Claude, for items the rules couldn't place (--ai) or for every item (--ai-all)

The standard library is enough for everything except --ai, which needs
`pip install anthropic` and an API key (ANTHROPIC_API_KEY or `ant auth login`).
With --ai only item titles, retailer names and retailer category hints are
sent to the Claude API: no prices, dates, order numbers or addresses.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sys
import time
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_RULES = HERE.parent / "extension" / "rules" / "category-rules.json"
DEFAULT_MODEL = "claude-opus-5-5"
AI_BATCH = 50


# ----------------------------------------------------------------- loading

def load_orders(paths: list[str]) -> list[dict]:
    """Load one or more extension exports and de-duplicate orders across them."""
    by_key: dict[str, dict] = {}
    for p in paths:
        with open(p, encoding="utf-8") as f:
            data = json.load(f)
        orders = data.get("orders") if isinstance(data, dict) else data
        if not isinstance(orders, list):
            raise SystemExit(f"{p}: not an Order History Exporter JSON export (no 'orders' list)")
        for o in orders:
            if not o.get("order_id"):
                continue
            key = f"{o.get('retailer')}:{o['order_id']}"
            prev = by_key.get(key)
            if prev is None or priced(o.get("items")) > priced(prev.get("items")):
                by_key[key] = o
    return sorted(by_key.values(), key=lambda o: (o.get("order_date") or "", str(o["order_id"])))


def priced(items) -> int:
    return sum(1 for i in items or [] if item_total(i) is not None)


def item_total(item: dict):
    if item.get("total_price") is not None:
        return float(item["total_price"])
    if item.get("unit_price") is not None:
        return round(float(item["unit_price"]) * (item.get("quantity") or 1), 2)
    return None


# ----------------------------------------------------------------- allocation

def allocate(order: dict) -> list[dict]:
    """Rows for an order's items with `allocated_total`: the item's share of
    what the order actually cost (tax, shipping and discounts included)."""
    items = order.get("items") or []
    total = order.get("total")
    rows = []
    if not items:
        items = [{"title": "(no item details)", "quantity": 1}]
    amounts = [item_total(i) for i in items]
    known = [a for a in amounts if a is not None]
    if total is not None and len(known) == len(items) and sum(known) > 0:
        factor = float(total) / sum(known)
        alloc = [round(a * factor, 2) for a in amounts]
        # put the rounding residue on the largest line so the order sums exactly
        residue = round(float(total) - sum(alloc), 2)
        if residue:
            i = max(range(len(alloc)), key=lambda k: abs(amounts[k]))
            alloc[i] = round(alloc[i] + residue, 2)
        estimated = False
    elif total is not None:
        # No (or partial) item prices: split evenly and flag it.
        share = round(float(total) / len(items), 2)
        alloc = [share] * len(items)
        alloc[-1] = round(float(total) - share * (len(items) - 1), 2)
        estimated = len(items) > 1  # a lone item is exactly the order total
    else:
        alloc = amounts
        estimated = any(a is None for a in amounts)
    for item, amount, a in zip(items, amounts, alloc):
        rows.append({"order": order, "item": item, "item_total": amount,
                     "allocated_total": a, "estimated": estimated})
    return rows


# ----------------------------------------------------------------- categories

class Rules:
    def __init__(self, path: Path):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        self.default = data.get("default_category", "Other")
        self.categories = [(c["name"], c.get("description", ""),
                            [re.compile(p, re.I) for p in c.get("patterns", [])])
                           for c in data.get("categories", [])]
        self.names = [c[0] for c in self.categories] + [self.default]

    def match(self, text: str):
        for name, _desc, pats in self.categories:
            if any(p.search(text) for p in pats):
                return name
        return None


def category_text(item: dict, order: dict) -> str:
    """Same text the extension matches against (see OX.categoryText)."""
    parts = [item.get("title") or ""]
    if item.get("category_hint"):
        parts.append(f"[{item['category_hint']}]")
    if order.get("channel"):
        parts.append(f"[channel:{order['channel']}]")
    return " ".join(p for p in parts if p).strip()


def norm_title(t: str) -> str:
    return re.sub(r"\s+", " ", (t or "").strip().lower())


def load_overrides(path: str | None) -> list[tuple[re.Pattern, str]]:
    if not path:
        return []
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    return [(re.compile(k, re.I), v) for k, v in data.items()]


def categorize_rows(rows, rules: Rules, overrides, cache: dict, ai_mode: str | None, ai_fn=None):
    """Fill row['category'] and row['category_source']. Calls ai_fn(items) for
    the rows that need Claude; it returns {norm_title: category}."""
    pending: dict[str, dict] = {}
    for r in rows:
        item, order = r["item"], r["order"]
        text = category_text(item, order)
        key = norm_title(item.get("title"))
        ov = next((c for p, c in overrides if p.search(text)), None)
        if ov:
            r["category"], r["category_source"] = ov, "override"
        elif key in cache:
            r["category"], r["category_source"] = cache[key], "ai-cache"
        else:
            hit = rules.match(text)
            r["category"], r["category_source"] = (hit, "rules") if hit else (rules.default, "default")
            if ai_mode == "all" or (ai_mode == "unmatched" and not hit):
                if item.get("title") and not item["title"].startswith("(no item"):
                    pending.setdefault(key, {"title": item["title"], "retailer": order.get("retailer"),
                                             "hint": item.get("category_hint")})
    if pending and ai_fn:
        results = ai_fn(list(pending.items()))
        for r in rows:
            key = norm_title(r["item"].get("title"))
            if r["category_source"] in ("rules", "default") and key in results:
                r["category"], r["category_source"] = results[key], "ai"
    return rows


# ----------------------------------------------------------------- Claude

def make_ai_fn(rules: Rules, cache: dict, cache_path: Path, model: str, client=None):
    """Returns ai_fn(pending) that classifies titles with Claude in batches and
    writes each batch to the cache as it goes (so an interrupted run resumes)."""
    if client is None:
        try:
            import anthropic
        except ImportError:
            raise SystemExit("--ai needs the Anthropic SDK: pip install anthropic")
        client = anthropic.Anthropic()

    names = rules.names
    cat_lines = "\n".join(f"- {n}: {d}" for n, d, _ in rules.categories) + \
        f"\n- {rules.default}: anything that fits none of the above"
    system = (
        "You sort items from a person's Amazon and Target order history into budget categories "
        "so they can understand where their money goes. Pick the single best category for each "
        "item based on what the product is and how a household would budget for it. Item titles "
        "are often long marketing strings; focus on the product itself. A bracketed hint is the "
        "retailer's own department name when available. Use the catch-all category only when "
        f"nothing else fits.\n\nCategories:\n{cat_lines}"
    )
    schema = {
        "type": "object",
        "properties": {"items": {"type": "array", "items": {
            "type": "object",
            "properties": {"id": {"type": "integer"}, "category": {"type": "string", "enum": names}},
            "required": ["id", "category"], "additionalProperties": False}}},
        "required": ["items"], "additionalProperties": False,
    }

    def classify(batch):
        lines = []
        for i, (_key, info) in enumerate(batch):
            entry = {"id": i, "title": info["title"][:300], "retailer": info["retailer"]}
            if info.get("hint"):
                entry["hint"] = info["hint"]
            lines.append(json.dumps(entry, ensure_ascii=False))
        resp = client.beta.messages.create(
            model=model,
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",  # retry on another model if a safety classifier declines
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": schema}},
            system=system,
            messages=[{"role": "user", "content":
                       "Categorize each of these items (one JSON object per line):\n" + "\n".join(lines)}],
        )
        if resp.stop_reason == "refusal":
            print(f"  ! Claude declined a batch of {len(batch)} items; leaving them as rule-based.", file=sys.stderr)
            return {}
        if resp.stop_reason == "max_tokens" and len(batch) > 1:
            mid = len(batch) // 2
            return {**classify(batch[:mid]), **classify(batch[mid:])}
        text = next((b.text for b in resp.content if b.type == "text"), "")
        out = {}
        for row in json.loads(text).get("items", []):
            i, cat = row.get("id"), row.get("category")
            if isinstance(i, int) and 0 <= i < len(batch) and cat in names:
                out[batch[i][0]] = cat
        return out

    def classify_with_retry(batch):
        """The SDK already retries 429/5xx twice; on a rate limit that still
        fails, wait once more before giving up on the AI pass."""
        try:
            import anthropic
        except ImportError:  # a test double was passed in as `client`
            return classify(batch)
        stop = "Keeping rule-based categories for the remaining items."
        for attempt in range(2):
            try:
                return classify(batch)
            except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as e:
                raise SystemExit(f"Claude API rejected the credentials ({e}). Set ANTHROPIC_API_KEY or run "
                                 "`ant auth login`, then re-run (finished batches are cached).")
            except anthropic.RateLimitError as e:
                if attempt == 0:
                    print("  ! rate limited; waiting 60 s…", file=sys.stderr)
                    time.sleep(60)
                    continue
                print(f"  ! still rate limited ({e}). {stop}", file=sys.stderr)
            except anthropic.APIStatusError as e:
                print(f"  ! Claude API error {e.status_code}: {e.message}. {stop}", file=sys.stderr)
            except anthropic.APIConnectionError as e:
                print(f"  ! could not reach the Claude API ({e}). {stop}", file=sys.stderr)
            return None

    def ai_fn(pending):
        results = {}
        total = len(pending)
        for start in range(0, total, AI_BATCH):
            batch = pending[start:start + AI_BATCH]
            print(f"  Claude: categorizing items {start + 1}-{start + len(batch)} of {total}…", file=sys.stderr)
            got = classify_with_retry(batch)
            if got is None:
                break
            results.update(got)
            cache.update(got)
            save_cache(cache_path, cache)
        return results

    return ai_fn


def load_cache(path: Path) -> dict:
    if path.exists():
        with open(path, encoding="utf-8") as f:
            return {norm_title(k): v for k, v in json.load(f).items()}
    return {}


def save_cache(path: Path, cache: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(dict(sorted(cache.items())), f, indent=2, ensure_ascii=False)
    os.replace(tmp, path)


# ----------------------------------------------------------------- outputs

def money(x) -> str:
    return "" if x is None else f"{x:.2f}"


def write_items_csv(rows, path: Path):
    cols = ["retailer", "order_id", "order_date", "month", "channel", "item_title", "quantity", "unit_price",
            "item_total", "allocated_total", "price_estimated", "category", "category_source", "category_hint",
            "product_id", "order_total", "item_url"]
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(cols)
        for r in rows:
            o, i = r["order"], r["item"]
            d = o.get("order_date") or ""
            w.writerow([o.get("retailer"), o.get("order_id"), d, d[:7], o.get("channel"), i.get("title"),
                        i.get("quantity"), money(i.get("unit_price")), money(r["item_total"]),
                        money(r["allocated_total"]), "yes" if r["estimated"] else "", r["category"],
                        r["category_source"], i.get("category_hint"), i.get("product_id"),
                        money(o.get("total")), i.get("url")])


def write_orders_json(rows, path: Path):
    orders = {}
    for r in rows:
        o = r["order"]
        key = f"{o.get('retailer')}:{o.get('order_id')}"
        if key not in orders:
            orders[key] = {**o, "items": []}
        orders[key]["items"].append({**r["item"], "category": r["category"],
                                     "category_source": r["category_source"],
                                     "allocated_total": r["allocated_total"]})
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"schema": "retail-orders/v1+categorized", "orders": list(orders.values())}, f, indent=2,
                  ensure_ascii=False)


def write_budget_tracker_csv(rows, path: Path):
    """Discover-style CSV that budget-tracker/ imports. Amounts are allocated
    (tax/shipping included) so each order sums to its charge."""
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["Trans. Date", "Post Date", "Description", "Amount", "Category"])
        for r in rows:
            o, i = r["order"], r["item"]
            d = o.get("order_date")
            if not d or r["allocated_total"] is None:
                continue
            mdy = f"{d[5:7]}/{d[8:10]}/{d[:4]}"
            desc = f"{(o.get('retailer') or '').upper()}: {(i.get('title') or '')[:150]}"
            w.writerow([mdy, mdy, desc, money(r["allocated_total"]), r["category"]])


def summarize(rows, names: list[str]):
    spend = lambda rs: round(sum(r["allocated_total"] or 0 for r in rs), 2)
    by_cat, by_month, by_retailer = defaultdict(list), defaultdict(lambda: defaultdict(float)), defaultdict(list)
    for r in rows:
        by_cat[r["category"]].append(r)
        by_retailer[r["order"].get("retailer")].append(r)
        month = (r["order"].get("order_date") or "unknown")[:7]
        by_month[month][r["category"]] += r["allocated_total"] or 0
    return spend, by_cat, by_month, by_retailer


def write_monthly_csv(by_month, names, path: Path):
    cats = [n for n in names if any(by_month[m].get(n) for m in by_month)]
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["month", *cats, "total"])
        for m in sorted(by_month):
            vals = [round(by_month[m].get(c, 0), 2) for c in cats]
            w.writerow([m, *[f"{v:.2f}" for v in vals], f"{sum(vals):.2f}"])


def report_md(rows, orders, names) -> str:
    spend, by_cat, by_month, by_retailer = summarize(rows, names)
    total = spend(rows)
    dates = sorted(o["order_date"] for o in orders if o.get("order_date"))
    est = sum(1 for r in rows if r["estimated"])
    out = ["# Purchase summary", ""]
    out.append(f"{len(orders)} orders, {len(rows)} items"
               + (f", {dates[0]} to {dates[-1]}" if dates else "") + f". **Total: ${total:,.2f}**")
    if est:
        out.append(f"\n{est} items had no price in the export, so their order total was split evenly "
                   "(marked `price_estimated` in the CSV).")
    out += ["", "## By category", "", "| Category | Spent | Share | Items |", "|---|---:|---:|---:|"]
    for cat, rs in sorted(by_cat.items(), key=lambda kv: -spend(kv[1])):
        s = spend(rs)
        out.append(f"| {cat} | ${s:,.2f} | {(s / total * 100 if total else 0):.1f}% | {len(rs)} |")
    out += ["", "## By retailer", "", "| Retailer | Spent | Items |", "|---|---:|---:|"]
    for ret, rs in sorted(by_retailer.items(), key=lambda kv: -spend(kv[1])):
        out.append(f"| {(ret or '?').title()} | ${spend(rs):,.2f} | {len(rs)} |")
    out += ["", "## By month", "", "| Month | Spent | Biggest category |", "|---|---:|---|"]
    for m in sorted(by_month):
        cats = by_month[m]
        top = max(cats.items(), key=lambda kv: kv[1])
        out.append(f"| {m} | ${sum(cats.values()):,.2f} | {top[0]} (${top[1]:,.2f}) |")
    out += ["", "## Biggest purchases", "", "| Date | Item | Category | Cost |", "|---|---|---|---:|"]
    for r in sorted(rows, key=lambda r: -(r["allocated_total"] or 0))[:15]:
        title = (r["item"].get("title") or "").replace("|", "/")[:80]
        out.append(f"| {r['order'].get('order_date')} | {title} | {r['category']} | ${r['allocated_total'] or 0:,.2f} |")
    other = [r for r in rows if r["category_source"] == "default"]
    if other:
        out += ["", f"## Not categorized ({len(other)} items)", "",
                "Run with `--ai` to have Claude categorize these, or add patterns to an overrides file.", ""]
        for r in other[:20]:
            out.append(f"- {(r['item'].get('title') or '')[:100]}")
    src = defaultdict(int)
    for r in rows:
        src[r["category_source"]] += 1
    out += ["", "Category sources: " + ", ".join(f"{k} {v}" for k, v in sorted(src.items())), ""]
    return "\n".join(out)


# ----------------------------------------------------------------- main

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0],
                                 formatter_class=argparse.RawDescriptionHelpFormatter,
                                 epilog="Example: python3 cli/ordercat.py ~/Downloads/orders-all-2026-11-28.json --ai")
    ap.add_argument("exports", nargs="+", help="JSON file(s) from the extension's 'JSON (full)' export")
    ap.add_argument("-o", "--out", default="out", help="output directory (default: ./out)")
    ap.add_argument("--rules", default=str(DEFAULT_RULES), help="keyword rules JSON (default: the extension's)")
    ap.add_argument("--overrides", help='JSON of {"regex": "Category"} that beats every other source')
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--ai", action="store_true", help="ask Claude about items the keyword rules couldn't place")
    g.add_argument("--ai-all", action="store_true", help="ask Claude about every item not already in the AI cache")
    ap.add_argument("--model", default=DEFAULT_MODEL, help=f"Claude model (default: {DEFAULT_MODEL})")
    ap.add_argument("--since", help="only orders on/after YYYY-MM-DD")
    ap.add_argument("--until", help="only orders on/before YYYY-MM-DD")
    ap.add_argument("--retailer", choices=["amazon", "target"], help="only this retailer")
    ap.add_argument("--quiet", action="store_true", help="don't print the summary")
    args = ap.parse_args(argv)

    orders = [o for o in load_orders(args.exports)
              if (not args.retailer or o.get("retailer") == args.retailer)
              and (not args.since or (o.get("order_date") or "") >= args.since)
              and (not args.until or (o.get("order_date") or "9999") <= args.until)]
    if not orders:
        raise SystemExit("No orders matched.")

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    rules = Rules(Path(args.rules))
    cache_path = out / "ai-categories.json"
    cache = load_cache(cache_path)
    for v in set(cache.values()) - set(rules.names):
        print(f"  note: AI cache uses category '{v}', which isn't in the rules file", file=sys.stderr)

    ai_mode = "all" if args.ai_all else "unmatched" if args.ai else None
    ai_fn = make_ai_fn(rules, cache, cache_path, args.model) if ai_mode else None

    rows = [r for o in orders for r in allocate(o)]
    categorize_rows(rows, rules, load_overrides(args.overrides), cache, ai_mode, ai_fn)

    write_items_csv(rows, out / "items_categorized.csv")
    write_orders_json(rows, out / "orders_categorized.json")
    write_budget_tracker_csv(rows, out / "budget_tracker.csv")
    _, _, by_month, _ = summarize(rows, rules.names)
    write_monthly_csv(by_month, rules.names, out / "monthly_by_category.csv")
    md = report_md(rows, orders, rules.names)
    (out / "summary.md").write_text(md, encoding="utf-8")
    if not args.quiet:
        print(md)
    print(f"Wrote {out}/items_categorized.csv, orders_categorized.json, monthly_by_category.csv, "
          f"budget_tracker.csv, summary.md", file=sys.stderr)


if __name__ == "__main__":
    main()
