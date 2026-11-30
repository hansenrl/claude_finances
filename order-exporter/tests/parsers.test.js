'use strict';
// Run with: npm test   (node --test)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ext = path.join(__dirname, '..', 'extension');
const OX = require(path.join(ext, 'lib/core.js'));
require(path.join(ext, 'lib/amazon-parse.js'));
require(path.join(ext, 'lib/target-normalize.js'));

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const doc = (f) => new JSDOM(fixture(f)).window.document;
const BASE = 'https://www.amazon.com/your-orders/orders';
const rules = OX.compileRules(JSON.parse(fs.readFileSync(path.join(ext, 'rules/category-rules.json'), 'utf8')));

test('parseMoney handles common formats', () => {
  assert.equal(OX.parseMoney('$1,234.56'), 1234.56);
  assert.equal(OX.parseMoney('-$5.00'), -5);
  assert.equal(OX.parseMoney('($5.00)'), -5);
  assert.equal(OX.parseMoney('12.5'), 12.5);
  assert.equal(OX.parseMoney({ amount: 23.45 }), 23.45);
  assert.equal(OX.parseMoney('$14.99$14.99'), 14.99);
  assert.equal(OX.parseMoney('n/a'), null);
  assert.equal(OX.parseMoney(null), null);
});

test('parseDate handles text, ISO and US formats', () => {
  assert.equal(OX.parseDate('March 3, 2025'), '2025-03-03');
  assert.equal(OX.parseDate('Ordered on Sept 30, 2024'), '2024-09-30');
  assert.equal(OX.parseDate('3 Mar 2025'), '2025-03-03');
  assert.equal(OX.parseDate('2025-04-02'), '2025-04-02');
  assert.equal(OX.parseDate('04/02/2025'), '2025-04-02');
  assert.equal(OX.parseDate('February 30, 2025'), null);
  assert.equal(OX.parseDate('soon'), null);
});

test('Amazon order list: cards, dates, totals, items, pagination', () => {
  const { orders, hasNext } = OX.amazon.parseOrderList(doc('amazon-order-list.html'), BASE);
  assert.equal(orders.length, 4);
  const [a, b] = orders;
  assert.equal(a.order_id, '112-1234567-7654321');
  assert.equal(a.order_date, '2025-03-03');
  assert.equal(a.total, 41.27);
  assert.match(a.status, /^Delivered/);
  assert.equal(a.url, 'https://www.amazon.com/gp/your-account/order-details?orderID=112-1234567-7654321&ref=ppx_yo2ov');
  assert.deepEqual(a.items.map((i) => i.product_id), ['B07XJ8C8F5', 'B08N5WRWNW']);
  assert.equal(a.items[0].title, 'Purina ONE Dry Dog Food, Lamb and Rice, 16.5 lb');
  assert.ok(!a.items.some((i) => /deal of the day|recommended/i.test(i.title)));
  assert.equal(b.order_id, '113-7777777-1111111');
  assert.equal(b.order_date, '2025-02-14');
  assert.equal(b.total, 19.99);
  assert.equal(b.items[0].title, 'Project Hail Mary: A Novel');
  assert.equal(hasNext, true);
  const parsed = OX.amazon.parseOrderList(doc('amazon-order-list.html'), BASE);
  assert.equal(parsed.nextUrl, 'https://www.amazon.com/your-orders/orders?timeFilter=year-2025&page=1&ref_=ppx_yo2ov_dt_b_pagination_1_2', 'follows Amazon\'s own Next link');
  assert.equal(parsed.totalCount, 4, 'reads "N orders placed in"');
});

test('Amazon order list: falls back when card classes are unknown', () => {
  const html = fixture('amazon-order-list.html').replace(/order-card|js-order-card/g, 'xyz-box');
  const { orders } = OX.amazon.parseOrderList(new JSDOM(html).window.document, BASE);
  assert.deepEqual(orders.map((o) => o.order_id), ['112-1234567-7654321', '113-7777777-1111111', '112-5555555-6666666', '113-8888888-9999999']);
  assert.equal(orders[0].total, 41.27);
});

test('Amazon order list: multi-item carousels and Whole Foods purchases', () => {
  const { orders } = OX.amazon.parseOrderList(doc('amazon-order-list.html'), BASE);
  const multi = orders.find((o) => o.order_id === '112-5555555-6666666');
  assert.deepEqual(multi.items.map((i) => i.product_id), ['B086CGZQT9', 'B00076TOUO'], 'carousel inside an order is not a recommendation strip');
  const wf = orders.find((o) => o.order_id === '113-8888888-9999999');
  assert.equal(wf.channel, 'in_store');
  assert.equal(wf.status, 'Purchased at Whole Foods Market');
  assert.deepEqual(wf.items.map((i) => i.title), ['Mandarin Clementine, 3 Lb Bag', 'PREPARED FOODS Hot Bar']);
  assert.ok(wf.items.every((i) => OX.categorize(i, rules, wf) === 'Groceries & Food'));
  assert.equal(OX.categorize(multi.items[0], rules, multi), 'Health & Personal Care', 'throat drops are not food');
});

test('Amazon order details: item prices, quantities, sellers and summary', () => {
  const o = OX.amazon.parseOrderDetails(doc('amazon-order-details.html'), BASE);
  assert.equal(o.order_id, '112-1234567-7654321');
  assert.equal(o.order_date, '2025-03-03');
  assert.equal(o.items.length, 2, 'carousel items are ignored');
  assert.deepEqual(o.items.map((i) => [i.product_id, i.quantity, i.unit_price, i.seller]), [
    ['B07XJ8C8F5', 2, 14.99, 'Amazon.com Services, Inc'],
    ['B08N5WRWNW', 1, 8.99, 'AnkerDirect'],
  ]);
  assert.equal(o.subtotal, 38.97);
  assert.equal(o.shipping, 0);
  assert.equal(o.tax, 2.3);
  assert.equal(o.total, 41.27);
});

test('Amazon order details: refuses a page for a different order', () => {
  assert.equal(OX.amazon.parseOrderDetails(doc('amazon-order-details.html'), BASE, '113-7777777-1111111'), null);
  assert.equal(OX.amazon.parseOrderDetails(doc('amazon-order-details.html'), BASE, '112-1234567-7654321').total, 41.27);
});

test('Amazon invoice layout', () => {
  const o = OX.amazon.parseOrderDetails(doc('amazon-invoice.html'), BASE);
  assert.equal(o.order_id, '114-2222222-3333333');
  assert.equal(o.order_date, '2024-01-09');
  assert.deepEqual(o.items.map((i) => [i.title, i.quantity, i.unit_price, i.seller]), [
    ['Bounty Paper Towels, 6 Double Rolls', 3, 6.5, 'Amazon.com Services, Inc'],
    ["Hanes Men's Crew T-Shirts, Pack of 6, Large", 1, 22, 'Hanes'],
  ]);
  assert.equal(o.total, 44.82);
  assert.equal(o.tax, 3.32);
});

test('merging list + details keeps priced items and list-only fields', () => {
  const list = OX.amazon.parseOrderList(doc('amazon-order-list.html'), BASE).orders[0];
  const det = OX.amazon.parseOrderDetails(doc('amazon-order-details.html'), BASE);
  const merged = OX.mergeOrder(list, det);
  assert.equal(merged.status, list.status);
  assert.equal(merged.items[0].unit_price, 14.99);
  assert.equal(merged.details_fetched, true);
  assert.ok(OX.isComplete(merged));
  // A later list-page view must not wipe the prices again.
  const again = OX.mergeOrder(merged, list);
  assert.equal(again.items[0].unit_price, 14.99);
  assert.equal(again.details_fetched, true);
});

test('Target history: online + in-store orders, entities decoded, paging', () => {
  const { orders, totalPages } = OX.target.normalizeResponse(JSON.parse(fixture('target-history.json')),
    'https://api.target.com/guest_order_aggregations/v1/order_history?page_number=1&order_purpose=ONLINE');
  assert.equal(totalPages, 2);
  assert.equal(orders.length, 2);
  const [online, store] = orders;
  assert.equal(online.order_id, '912001234567890');
  assert.equal(online.channel, 'online');
  assert.equal(online.total, 52.18);
  assert.equal(online.status, 'Delivered');
  assert.equal(online.items[0].title, 'Good & Gather Organic Bananas - 2lb');
  assert.equal(online.items[0].quantity, 2);
  assert.equal(online.items[0].category_hint, 'Bananas');
  assert.equal(online.items[1].title, "Women's Short Sleeve T-Shirt - Universal Thread™ White M");
  assert.equal(online.details_fetched, false, 'history has no prices yet');
  assert.equal(store.order_id, '4029-0012-0345-1201');
  assert.equal(store.channel, 'in_store');
  assert.equal(store.order_date, '2025-04-02');
  assert.equal(store.total, 23.45);
  assert.deepEqual(store.items.map((i) => i.unit_price), [13.99, 8.49]);
});

test('Target order details merge adds prices and totals', () => {
  const hist = OX.target.normalizeResponse(JSON.parse(fixture('target-history.json')), '').orders[0];
  const det = OX.target.normalizeResponse(JSON.parse(fixture('target-order-details.json')), '').orders;
  assert.equal(det.length, 1);
  const merged = OX.mergeOrder(hist, det[0]);
  assert.deepEqual(merged.items.map((i) => [i.unit_price, i.total_price]), [[1.24, 2.48], [46, 46]]);
  assert.equal(merged.tax, 3.7);
  assert.equal(merged.subtotal, 48.48);
  assert.equal(merged.items[0].category_hint, 'Bananas');
  assert.ok(OX.isComplete(merged));
});

test('keyword categories', () => {
  const cat = (title, hint, channel) => OX.categorize({ title, category_hint: hint }, rules, { channel });
  assert.equal(cat('Purina ONE Dry Dog Food, Lamb and Rice, 16.5 lb'), 'Pets');
  assert.equal(cat('Anker USB C Charger 20W'), 'Electronics & Tech');
  assert.equal(cat('Good & Gather Organic Bananas - 2lb'), 'Groceries & Food');
  assert.equal(cat('Mr. Coffee 12-Cup Coffee Maker'), 'Home & Kitchen');
  assert.equal(cat('Starbucks Pike Place Ground Coffee 12oz'), 'Groceries & Food');
  assert.equal(cat("Hanes Men's Crew T-Shirts, Pack of 6, Large"), 'Clothing, Shoes & Accessories');
  assert.equal(cat('Bounty Paper Towels, 6 Double Rolls'), 'Household Supplies');
  assert.equal(cat('Project Hail Mary: A Novel'), 'Books & Media');
  assert.equal(cat('Pampers Swaddlers Diapers Size 1'), 'Baby & Kids');
  assert.equal(cat('Some Movie (Prime Video)', null, 'digital'), 'Digital & Subscriptions');
  assert.equal(cat('Mystery Widget 3000'), 'Other');
  assert.equal(cat('Mystery Widget', 'Grocery'), 'Groceries & Food');
});

test('CSV exports escape values and keep orders summing to their totals', () => {
  const list = OX.amazon.parseOrderList(doc('amazon-order-list.html'), BASE).orders;
  const det = OX.amazon.parseOrderDetails(doc('amazon-order-details.html'), BASE);
  const orders = [OX.mergeOrder(list[0], det), list[1]];
  const categorizer = (i, o) => OX.categorize(i, rules, o);

  const items = OX.itemsCSV(orders, categorizer).trim().split('\r\n');
  assert.equal(items[0].split(',')[0], 'retailer');
  assert.equal(items.length, 1 + 3);
  assert.match(items[1], /^amazon,112-1234567-7654321,2025-03-03,online,.*,"Purina ONE Dry Dog Food, Lamb and Rice, 16.5 lb",2,14.99,29.98,Pets,/);

  const bt = OX.budgetTrackerCSV(orders, categorizer).trim().split('\r\n');
  assert.equal(bt[0], 'Trans. Date,Post Date,Description,Amount,Category');
  const first = bt.slice(1).filter((r) => r.startsWith('03/03/2025'));
  const sum = first.reduce((s, r) => s + parseFloat(r.split(',').slice(-2, -1)[0]), 0);
  assert.equal(Math.round(sum * 100) / 100, 41.27, 'items + tax row = grand total');
  assert.ok(bt.some((r) => r.startsWith('02/14/2025') && r.includes('19.99')), 'unpriced order exported as one row');

  const json = JSON.parse(OX.exportJSON(orders));
  assert.equal(json.schema, 'retail-orders/v1');
  assert.equal(json.orders.length, 2);
});
