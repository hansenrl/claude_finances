# Order Exporter: Amazon + Target purchase history

Two pieces that work together:

| Piece | What it does |
|---|---|
| **`extension/`**: Chrome extension | Reads your Amazon and Target order history while you're signed in, keeps a copy in the browser, and exports **JSON**, **items CSV**, **orders CSV**, or a **Budget Tracker CSV**. It can add a category column using keyword rules. |
| **`cli/ordercat.py`**: categorizer and report | Takes the JSON export, categorizes every item (keyword rules, your overrides, and optionally Claude), spreads tax and shipping across items, and writes spreadsheets plus a spending summary. |

**Why two pieces?** The extension only has to read data from pages you're already signed in to. It needs no API keys and has no settings to configure. Smarter categorization and reporting change more often, and the AI step needs an API key, so they live in a small script you can rerun and tweak. Both use the same rules file, `extension/rules/category-rules.json`, so the extension's category column and the CLI agree.

Everything stays on your computer. The extension sends nothing anywhere: it reads pages with your own session and saves to `chrome.storage.local`. The CLI sends item titles to the Claude API only when you pass `--ai`.

---

## 1. Install the extension

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `order-exporter/extension` folder.
3. Pin "Order History Exporter" to the toolbar.

You need Chrome 111 or newer (Edge and Brave work too). The extension covers **amazon.com** and **target.com** (US).

## 2. Fetch your orders

**Amazon**
1. Sign in to amazon.com in that browser.
2. Open the extension, choose a year range, and click **Fetch Amazon orders**. The extension opens or reuses an Amazon tab. Keep that tab open while it runs; you can close the popup.
3. With **Fetch item prices** on, the extension opens each order's details page, about one per second, because Amazon's order list doesn't show per-item prices. A few hundred orders take a few minutes. Orders that already have prices are skipped on later runs, so rerunning is quick and only picks up new orders.
4. If Amazon shows a CAPTCHA or asks you to sign in, the status line tells you. Solve it in the tab and click Fetch again. Nothing already fetched is lost.

**Target**
1. Sign in to target.com.
2. Click **Fetch Target orders**. The extension opens `target.com/orders`, watches the order request that page makes to Target's API, and then repeats that request for every page of **online** orders and **in-store** purchases.
3. For item prices it asks for each order's details. Target's details endpoint isn't documented, so the extension tries likely URLs. If the status line says orders are missing item prices, open **one online order** and **one in-store receipt** on target.com and click Fetch again. The extension learns the exact request from watching the page.

## 3. Export

Pick the retailer and date range, then:

- **JSON (full)**: everything, nested as orders → items. This is the input for the CLI and the best format for other tools or AI.
- **Items CSV**: one row per item: date, title, quantity, unit price, item total, category, the retailer's own category hint, seller, product ID, order subtotal, tax, shipping and total.
- **Orders CSV**: one row per order.
- **Budget Tracker CSV**: the Discover CSV layout that `../budget-tracker` already imports. Each item is a row, plus one *tax/shipping/discounts* row per order, so the rows add up to what you were charged.

> **Avoid double counting in the Budget Tracker.** If you also import the credit-card statement that paid for these orders, every Amazon/Target purchase appears twice: once as one card charge and once as its items. Either exclude the `AMAZON*` / `TARGET` card charges in the Budget Tracker, or import only the item-level file for those months.

JSON shape (`schema: "retail-orders/v1"`):

```json
{
  "schema": "retail-orders/v1",
  "exported_at": "2026-11-28T21:00:00.000Z",
  "orders": [{
    "retailer": "amazon", "order_id": "112-1234567-7654321", "order_date": "2025-03-03",
    "channel": "online", "status": "Delivered March 5",
    "subtotal": 38.97, "shipping": 0, "tax": 2.3, "discounts": null, "total": 41.27,
    "url": "https://www.amazon.com/gp/your-account/order-details?orderID=…",
    "details_fetched": true,
    "items": [{
      "title": "Purina ONE Dry Dog Food, Lamb and Rice, 16.5 lb", "quantity": 2,
      "unit_price": 14.99, "total_price": null, "seller": "Amazon.com Services, Inc",
      "product_id": "B07XJ8C8F5", "url": "https://www.amazon.com/dp/B07XJ8C8F5",
      "category_hint": null, "category": "Pets"
    }]
  }]
}
```

`channel` is `online`, `in_store` (Target receipts) or `digital` (Amazon `D01-…` orders). `category_hint` holds the retailer's own product type when Target provides one. Amounts are dollars. A field the page didn't show is `null`.

## 4. Categorize and summarize (CLI)

The standard library is enough (Python 3.9+):

```bash
cd order-exporter
python3 cli/ordercat.py ~/Downloads/orders-all-2026-11-28.json
```

You can pass several exports at once, such as an Amazon file and a Target file. Duplicate orders are merged. Filter with `--since 2025-01-01 --until 2025-12-31 --retailer amazon`.

It prints a summary and writes these files to `./out/` (change with `-o`):

| File | Contents |
|---|---|
| `items_categorized.csv` | One row per item with `category`, `category_source`, and `allocated_total`: the item's share of the order total, including tax, shipping and discounts. |
| `monthly_by_category.csv` | Month × category grid, ready for a pivot chart. |
| `orders_categorized.json` | The export with categories added to every item. |
| `budget_tracker.csv` | Importable by `../budget-tracker`, with allocated amounts. |
| `summary.md` | Totals by category, retailer and month, the biggest purchases, and what's still uncategorized. |

### Let Claude categorize what the rules miss

```bash
pip install anthropic
export ANTHROPIC_API_KEY=…        # or: ant auth login
python3 cli/ordercat.py orders.json --ai        # only items the keyword rules couldn't place
python3 cli/ordercat.py orders.json --ai-all    # every item not already cached
```

- Only **item titles**, the retailer name and the retailer's category hint are sent: no prices, dates, order numbers or addresses. Items go 50 per request, using `claude-opus-5-5` at low effort (`--model` to change). If a request is declined, the API retries it on a fallback model.
- Answers are saved to `out/ai-categories.json` (title → category). Reruns don't call the API for items already in it, and you can edit the file by hand to correct a category.

### Precedence and customizing

Each item's category comes from the first source that has one:

1. `--overrides my-overrides.json`: `{"regex": "Category"}`, e.g. `{"kirkland.*towel": "Household Supplies", "^lego": "Gifts, Party & Seasonal"}`
2. the AI cache (`out/ai-categories.json`)
3. keyword rules (`extension/rules/category-rules.json`)
4. Claude (`--ai` / `--ai-all`)
5. `Other`

To add or rename categories, edit `extension/rules/category-rules.json`. Categories are checked top to bottom, so specific ones come first (Pets before Groceries means "dog food" isn't food). Patterns are case-insensitive regular expressions that have to work in both JavaScript and Python. The same file drives the extension's category column after you click the reload icon on `chrome://extensions`, and it's the category list Claude chooses from.

---

## Limits and caveats

- **Built against reconstructed pages, not live accounts.** The parsers were developed and tested against synthetic copies of Amazon's order list, order details and invoice pages, and against Target-API-shaped JSON (see `tests/fixtures/`). They rely on stable cues (order-number format, `/dp/ASIN` product links, visible labels like "Order placed" and "Grand Total") rather than CSS class names, but real pages will differ in places. Check your first export. If something's off, use **Troubleshooting → Download debug snapshot**: it saves the raw page HTML and API JSON the extension saw, which is what's needed to fix a parser. It contains your order data, so keep it private.
- **Target's API is undocumented** and can change without notice. Field names are matched from candidate lists in `extension/lib/target-normalize.js`, so a rename usually means adding one string there.
- **Refunds and returns are not subtracted.** The order status (for example "Refunded") is exported so you can filter. Amazon's `Refund Total`, when shown, is kept in the JSON as `refund_total`.
- Gift-card and points payments still count toward the order total, since that's what the item cost.
- Scraping your own account data may sit outside the retailers' terms of use. The extension paces its requests (about one per second) and only does what you'd do by clicking through your order pages, but use it at your own discretion.

## Development

```bash
cd order-exporter
npm install          # jsdom, for parser tests
npm test             # extension parser/export tests (node --test)
npm run test:cli     # CLI tests (python unittest)
node tests/make-sample-export.js   # rebuild tests/fixtures/sample-export.json
```

Layout:

```
extension/
  manifest.json            MV3; content scripts for amazon.com and target.com
  background.js            single writer for stored orders; opens/finds retailer tabs
  lib/core.js              money/date parsing, order merging, CSV/JSON export, rule categorizer
  lib/amazon-parse.js      Amazon order list / details / invoice parsers (pure functions)
  lib/target-normalize.js  Target API JSON → orders (tolerant field lookup)
  content/amazon.js        walks Amazon order pages with fetch() + DOMParser
  content/target-hook.js   page-world fetch/XHR tap for Target's order API responses
  content/target.js        saves captured orders, pages through history, fetches details
  popup/                   the toolbar UI
  rules/category-rules.json  categories shared with the CLI
cli/ordercat.py            categorizer + reports
tests/                     fixtures and tests
```
