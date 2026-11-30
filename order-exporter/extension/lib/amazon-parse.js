/*
 * Parsers for Amazon order pages. Pure functions over a Document/Element so
 * they can run on pages fetched with fetch()+DOMParser and in tests.
 *
 * Amazon's markup changes often, so these lean on things that are stable —
 * order-number format, product links (/dp/ASIN), and the visible labels
 * ("Order placed", "Total", "Grand Total") — rather than on class names.
 * Class names are only used as hints.
 */
(function (root) {
  'use strict';
  const OX = root.OX;
  const AZ = OX.amazon || (OX.amazon = {});

  AZ.ORDER_ID_RE = /\b(?:\d{3}-\d{7}-\d{7}|D\d{2}-\d{7}-\d{7})\b/g;
  AZ.ASIN_HREF_RE = /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?:[/?#]|$)/;

  const CARD_SELECTORS = '.order-card, .js-order-card, .order, [class*="order-card"], [data-component="orderCard"]';
  const NOISE_SELECTORS = '[class*="carousel"], [id*="carousel"], [class*="recommend"], [id*="rhf"], [class*="sims"], [id*="sims"], [class*="buy-it-again"], [id*="buy-it-again"], [class*="a-popover"]';
  const NOT_TITLES = /^(buy it again|view your item|view item|write a (product )?review|track package|return( or replace)? items?|get product support|leave seller feedback|ask product question|share gift receipt|archive order|view order details|view invoice|invoice|order details|problem with order|see all|add to cart|view|details)$/i;
  const STATUS_RE = /^(Delivered|Arriving|Arrived|Shipped|Out for delivery|Refunded|Refund|Return|Replacement|Cancell?ed|Payment|Not yet shipped|Preparing|Delayed|Order received|Undeliverable|Package was|Your package|Purchased at|Picked up|Ready for pickup)/i;

  const ids = (text) => [...new Set(text.match(AZ.ORDER_ID_RE) || [])];
  const textOf = (el) => el.textContent || '';

  function absUrl(href, base) {
    try { return new URL(href, base).href; } catch (e) { return null; }
  }

  const ORDER_SCOPES = '.order-card, .js-order-card, [data-component="purchasedItems"], [data-component="shipments"], [data-component="orderCard"]';

  /**
   * True for links in recommendation widgets. A carousel *inside* an order
   * is how Amazon lays out multi-item orders, so that one is not noise.
   */
  function inNoise(el) {
    const noise = el.closest && el.closest(NOISE_SELECTORS);
    if (!noise) return false;
    const order = el.closest(ORDER_SCOPES);
    return !(order && order !== noise && order.contains(noise));
  }

  /** Product links in `scope`, grouped by ASIN: [{asin, title, url, anchors}] */
  AZ.productLinks = function productLinks(scope, base) {
    const byAsin = new Map();
    for (const a of scope.querySelectorAll('a[href]')) {
      if (inNoise(a)) continue;
      const m = a.getAttribute('href').match(AZ.ASIN_HREF_RE);
      if (!m) continue;
      const asin = m[1];
      let title = OX.cleanText(textOf(a));
      if (!title || NOT_TITLES.test(title)) {
        const img = a.querySelector('img[alt]');
        title = img ? OX.cleanText(img.getAttribute('alt')) : '';
      }
      if (NOT_TITLES.test(title)) title = '';
      const entry = byAsin.get(asin) || { asin, title: '', url: absUrl(`/dp/${asin}`, base), anchors: [] };
      entry.anchors.push(a);
      if (title.length > entry.title.length) entry.title = title;
      byAsin.set(asin, entry);
    }
    return [...byAsin.values()];
  };

  function quantityIn(row, lines) {
    for (const el of row.querySelectorAll('[data-component="quantity"], [class*="qty" i], [class*="quantity" i]')) {
      const m = OX.cleanText(textOf(el)).match(/^(?:qty:?\s*|quantity:?\s*)?(\d{1,3})$/i);
      if (m) return +m[1];
    }
    const v = OX.valueAfter(lines, /\b(?:Qty|Quantity)\s*:?/i, /\d{1,3}/, 0);
    if (v) return +v;
    const of = lines.map((l) => l.match(/^(\d{1,3})\s+of:/i)).find(Boolean);
    return of ? +of[1] : 1;
  }

  function priceIn(row, lines) {
    const pref = row.querySelector('.a-price .a-offscreen, [data-component="unitPrice"] .a-offscreen, [data-component="unitPrice"], .a-color-price, [class*="item-price" i], [class*="unit-price" i]');
    if (pref) {
      const m = OX.cleanText(textOf(pref)).match(OX.MONEY_RE);
      if (m) return OX.parseMoney(m[0]);
    }
    for (const l of lines) {
      if (/return|refund|window|eligible|save|coupon|was:/i.test(l)) continue;
      const m = l.match(OX.MONEY_RE);
      if (m) return OX.parseMoney(m[0]);
    }
    return null;
  }

  /**
   * Climb from a product link to the largest ancestor that is still about
   * this one item (contains no other product and no order summary).
   */
  function itemRow(anchor, asin, stopAt) {
    let row = anchor;
    let el = anchor.parentElement;
    while (el && el !== stopAt) {
      const others = [...el.querySelectorAll('a[href]')].some((a) => {
        if (inNoise(a)) return false;
        const m = a.getAttribute('href').match(AZ.ASIN_HREF_RE);
        return m && m[1] !== asin;
      });
      if (others) break;
      if (/Grand Total|Order Summary|Item\(s\) Subtotal/i.test(textOf(el))) break;
      if (ids(textOf(el)).length > 1) break;
      row = el;
      el = el.parentElement;
    }
    return row;
  }

  AZ.parseItems = function parseItems(scope, base) {
    const items = [];
    for (const link of AZ.productLinks(scope, base)) {
      if (!link.title) continue;
      const row = itemRow(link.anchors[0], link.asin, scope);
      const lines = OX.textLines(row);
      const sellerLine = OX.valueAfter(lines, /Sold by:?/i, /[^\n]+/, 0);
      items.push({
        title: link.title,
        quantity: quantityIn(row, lines),
        unit_price: priceIn(row, lines),
        total_price: null,
        seller: sellerLine ? OX.cleanText(sellerLine.replace(/\(seller profile\)/i, '')) : null,
        product_id: link.asin,
        url: link.url,
        category_hint: null,
      });
    }
    return items;
  };

  /** Order cards on an order-history page. */
  AZ.findOrderCards = function findOrderCards(doc) {
    // 1) Class-based cards: keep the outermost element per order id.
    const best = new Map();
    for (const el of doc.querySelectorAll(CARD_SELECTORS)) {
      const found = ids(textOf(el));
      if (found.length !== 1) continue;
      const prev = best.get(found[0]);
      if (!prev || el.contains(prev)) best.set(found[0], el);
    }
    if (best.size) return [...best.entries()].map(([id, el]) => ({ id, el }));

    // 2) Fallback: climb from each order number to the largest ancestor that
    //    mentions only that order.
    const stop = doc.querySelector('#ordersContainer, .your-orders-content-container, main') || doc.body;
    const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
    const cards = new Map();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const found = ids(n.nodeValue);
      if (found.length !== 1 || cards.has(found[0])) continue;
      let el = n.parentElement;
      while (el.parentElement && el.parentElement !== stop && el.parentElement !== doc.body &&
             ids(textOf(el.parentElement)).length === 1) el = el.parentElement;
      cards.set(found[0], el);
    }
    return [...cards.entries()].map(([id, el]) => ({ id, el }));
  };

  /** Parse an order-history page. Returns {orders, hasNext, signedOut}. */
  AZ.parseOrderList = function parseOrderList(doc, base) {
    const orders = [];
    for (const { id, el } of AZ.findOrderCards(doc)) {
      const lines = OX.textLines(el);
      const date = OX.valueAfter(lines, /order placed/i, OX.TEXT_DATE_RE) ||
        OX.valueAfter(lines, /ordered on/i, OX.TEXT_DATE_RE);
      const total = OX.valueAfter(lines, /(?:^|\s)total\b(?!\s*before)/i, OX.MONEY_RE, 2);
      const status = lines.find((l) => STATUS_RE.test(l)) || null;
      const detailsA = el.querySelector('a[href*="order-details"], a[href*="orderID="], a[href*="orderId="]');
      // Whole Foods / Amazon Fresh store purchases show up as orders too.
      const store = lines.map((l) => l.match(/^Purchased at (.+)$/i)).find(Boolean);
      const items = AZ.parseItems(el, base).map((i) => ({
        ...i,
        unit_price: null,
        category_hint: store && /whole foods|fresh/i.test(store[1]) ? `Grocery (${store[1]})` : i.category_hint,
      }));
      orders.push({
        retailer: 'amazon',
        order_id: id,
        order_date: OX.parseDate(date),
        channel: id.startsWith('D') ? 'digital' : store ? 'in_store' : 'online',
        status: status ? status.slice(0, 120) : null,
        total: total ? OX.parseMoney(total) : null,
        subtotal: null, tax: null, shipping: null, discounts: null,
        url: detailsA ? absUrl(detailsA.getAttribute('href'), base) : absUrl(`/gp/your-account/order-details?orderID=${id}`, base),
        items,
        details_fetched: false,
      });
    }
    const next = doc.querySelector('.a-pagination .a-last:not(.a-disabled) a[href], a[aria-label*="Next" i][href]');
    const nextHref = next && next.getAttribute('href');
    const hasPagination = Boolean(doc.querySelector('.a-pagination'));
    // "70 orders placed in 2026": lets the caller check it got them all.
    const count = (doc.body.textContent.match(/(\d[\d,]*)\s+orders?\s+placed\s+in/i) || [])[1];
    return {
      orders,
      hasNext: Boolean(next) || (!hasPagination && orders.length >= 10),
      nextUrl: nextHref && nextHref !== '#' ? absUrl(nextHref, base) : null,
      totalCount: count ? parseInt(count.replace(/,/g, ''), 10) : null,
    };
  };

  function summaryValue(lines, labelRe) {
    const v = OX.valueAfter(lines, labelRe, OX.MONEY_RE, 1);
    return v ? OX.parseMoney(v) : null;
  }

  /** Parse an order-details page (or invoice) into a partial order; null if the page is for a different order. */
  AZ.parseOrderDetails = function parseOrderDetails(doc, base, orderId) {
    const lines = OX.textLines(doc.body);
    const pageIds = ids(lines.join('\n'));
    // Never attach another order's items (redirects, mixed-up pages).
    if (orderId && pageIds.length && !pageIds.includes(orderId)) return null;
    const id = orderId || pageIds[0] || null;
    const date = OX.valueAfter(lines, /(order placed|ordered on|order date)/i, OX.TEXT_DATE_RE, 2);

    let items = AZ.parseItems(doc.body, base);
    if (!items.length || items.every((i) => i.unit_price === null)) {
      const inv = AZ.parseInvoiceItems(lines);
      if (inv.length) items = inv;
    }

    const promos = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^(Promotion Applied|Your Coupon Savings|Subscribe & Save|Discount|Lightning Deal)/i.test(lines[i])) {
        const v = `${lines[i]}\n${lines[i + 1] || ''}`.match(OX.MONEY_RE);
        if (v) promos.push(-Math.abs(OX.parseMoney(v[0])));
      }
    }
    const order = {
      retailer: 'amazon',
      order_id: id,
      order_date: OX.parseDate(date),
      subtotal: summaryValue(lines, /^Item\(s\) Subtotal/i),
      shipping: summaryValue(lines, /^Shipping\s*(&|and)\s*Handling/i),
      tax: summaryValue(lines, /^(Estimated )?tax( to be collected)?:?/i),
      discounts: promos.length ? OX.round2(promos.reduce((a, b) => a + b, 0)) : null,
      total: summaryValue(lines, /^Grand Total/i),
      refund_total: summaryValue(lines, /^Refund Total/i),
      items,
      details_fetched: true,
    };
    if (order.total === null) order.total = summaryValue(lines, /^(Order Total|Total for this order|Total)\b(?!\s*before)/i);
    return order;
  };

  /** Invoice layout: "2 of: Product title" followed by a price. */
  AZ.parseInvoiceItems = function parseInvoiceItems(lines) {
    const items = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\d{1,3})\s+of:\s*(.+)$/i);
      if (!m) continue;
      let title = m[2];
      let price = null;
      const inline = title.match(OX.MONEY_RE);
      if (inline) { price = OX.parseMoney(inline[0]); title = title.slice(0, inline.index); }
      let seller = null;
      for (let j = i + 1; j < Math.min(lines.length, i + 6) && (price === null || !seller); j++) {
        if (/^\d{1,3}\s+of:/i.test(lines[j])) break;
        const s = lines[j].match(/Sold by:?\s*(.+)/i);
        if (s) seller = OX.cleanText(s[1].replace(/\(seller profile\)/i, ''));
        const p = lines[j].match(OX.MONEY_RE);
        if (p && price === null) price = OX.parseMoney(p[0]);
      }
      const qty = +m[1];
      items.push({
        title: OX.cleanText(title),
        quantity: qty,
        unit_price: price,
        total_price: null,
        seller,
        product_id: null,
        url: null,
        category_hint: null,
      });
    }
    return items;
  };

  AZ.isSignInPage = (doc, url) => /\/ap\/signin/.test(url || '') || Boolean(doc.querySelector('form[name="signIn"], #ap_email'));
  AZ.isCaptchaPage = (doc) => Boolean(doc.querySelector('form[action*="validateCaptcha"], #captchacharacters'));

  if (typeof module !== 'undefined' && module.exports) module.exports = AZ;
})(typeof globalThis !== 'undefined' ? globalThis : this);
