'use strict';
// Builds tests/fixtures/sample-export.json from the synthetic page fixtures,
// exactly as the extension would: parse -> merge -> export JSON.
// Usage: node tests/make-sample-export.js
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const ext = path.join(__dirname, '..', 'extension');
const OX = require(path.join(ext, 'lib/core.js'));
require(path.join(ext, 'lib/amazon-parse.js'));
require(path.join(ext, 'lib/target-normalize.js'));

const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const doc = (f) => new JSDOM(fx(f)).window.document;
const BASE = 'https://www.amazon.com/your-orders/orders';

const store = new Map();
const save = (orders) => orders.forEach((o) => store.set(OX.orderKey(o), OX.mergeOrder(store.get(OX.orderKey(o)), o)));
save(OX.amazon.parseOrderList(doc('amazon-order-list.html'), BASE).orders);
save([OX.amazon.parseOrderDetails(doc('amazon-order-details.html'), BASE)]);
save([OX.amazon.parseOrderDetails(doc('amazon-invoice.html'), BASE)]);
save(OX.target.normalizeResponse(JSON.parse(fx('target-history.json')), '').orders);
save(OX.target.normalizeResponse(JSON.parse(fx('target-order-details.json')), '').orders);

const out = JSON.parse(OX.exportJSON([...store.values()]));
out.exported_at = '2026-01-01T00:00:00.000Z'; // stable fixture
fs.writeFileSync(path.join(__dirname, 'fixtures', 'sample-export.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`wrote ${out.orders.length} orders`);
