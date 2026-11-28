/*
 * Shared helpers for the order exporter: money/date parsing, DOM text
 * extraction, order merging, CSV/JSON export and rule-based categorization.
 *
 * Loaded as a classic script in content scripts, the popup and the service
 * worker (all share the global `OX` namespace), and via require() in tests.
 */
(function (root) {
  'use strict';
  const OX = root.OX || (root.OX = {});

  OX.SCHEMA = 'retail-orders/v1';

  // ---------------------------------------------------------------- money

  const round2 = (n) => Math.round(n * 100) / 100;
  OX.round2 = round2;

  /**
   * Parse a money value. Accepts numbers, "$1,234.56", "-$5.00", "($5.00)",
   * "12.5", or objects like {amount: 12.5} / {value: "12.50"}.
   * Returns a number rounded to cents, or null.
   */
  OX.parseMoney = function parseMoney(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? round2(v) : null;
    if (typeof v === 'object') {
      for (const k of ['amount', 'value', 'price', 'display_price', 'formatted', 'display']) {
        if (k in v) {
          const r = parseMoney(v[k]);
          if (r !== null) return r;
        }
      }
      return null;
    }
    const s = String(v).replace(/ /g, ' ').trim();
    const m = s.match(/(\()?\s*(-|−)?\s*(?:[$£€]|USD|CAD)?\s*(-|−)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/);
    if (!m) return null;
    const whole = m[4].replace(/,/g, '');
    const frac = m[5] ? m[5].padEnd(2, '0') : '00';
    let n = parseFloat(`${whole}.${frac}`);
    if (m[1] || m[2] || m[3]) n = -n;
    return round2(n);
  };

  // Money with an explicit currency symbol, for scanning free page text.
  OX.MONEY_RE = /\(?-?\s?[$£€]\s?-?\d[\d,]*(?:\.\d{2})?\)?/;

  // ---------------------------------------------------------------- dates

  const MONTHS = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  };
  const MONTH_NAME = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
  OX.TEXT_DATE_RE = new RegExp(`${MONTH_NAME}\\.?\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+${MONTH_NAME}\\.?,?\\s+\\d{4}`, 'i');

  const pad = (n) => String(n).padStart(2, '0');

  function validYmd(y, m, d) {
    if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCMonth() !== m - 1) return null;
    return `${y}-${pad(m)}-${pad(d)}`;
  }

  /**
   * Normalize a date to "YYYY-MM-DD". Accepts "March 3, 2025", "3 Mar 2025",
   * "2025-03-03", "2025-03-03T18:22:00Z" (converted to the local calendar
   * day), "03/03/2025", or epoch milliseconds.
   */
  OX.parseDate = function parseDate(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') {
      const dt = new Date(v > 1e12 ? v : v * 1000);
      return isNaN(dt) ? null : `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
    }
    const s = String(v).trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ](.*))/);
    if (m) {
      const rest = m[4] || '';
      // A timestamp with a zone is an instant: report the local calendar day.
      if (/(Z|[+-]\d{2}:?\d{2})$/.test(rest)) {
        const dt = new Date(s);
        if (!isNaN(dt)) return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
      }
      return validYmd(+m[1], +m[2], +m[3]);
    }
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) return validYmd(+m[3], +m[1], +m[2]);
    m = s.match(new RegExp(`${MONTH_NAME}\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})`, 'i'));
    if (m) return validYmd(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]);
    m = s.match(new RegExp(`(\\d{1,2})\\s+${MONTH_NAME}\\.?,?\\s+(\\d{4})`, 'i'));
    if (m) return validYmd(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
    return null;
  };

  // ---------------------------------------------------------------- text

  OX.decodeEntities = function decodeEntities(s) {
    if (s === null || s === undefined) return s;
    return String(s)
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
      .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
      .replace(/&reg;/g, '®').replace(/&trade;/g, '™').replace(/&amp;/g, '&');
  };

  OX.cleanText = (s) => (s === null || s === undefined ? '' : OX.decodeEntities(String(s)).replace(/\s+/g, ' ').trim());

  const INLINE_TAGS = new Set(['A', 'SPAN', 'B', 'I', 'STRONG', 'EM', 'SMALL', 'SUP', 'SUB', 'LABEL', 'ABBR', 'BDI', 'BDO', 'FONT', 'U', 'S', 'MARK', 'TIME']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME']);

  /**
   * Visible-ish text of an element as an array of lines, one per block
   * element. Works on documents from DOMParser, which have no layout (so
   * innerText is unavailable).
   */
  OX.textLines = function textLines(el) {
    const out = [];
    let cur = '';
    const flush = () => {
      const t = cur.replace(/\s+/g, ' ').trim();
      if (t) out.push(t);
      cur = '';
    };
    const walk = (n) => {
      if (n.nodeType === 3) { cur += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      const tag = n.tagName.toUpperCase();
      if (SKIP_TAGS.has(tag)) return;
      if (tag === 'BR') { flush(); return; }
      // Amazon renders prices twice: a screen-reader copy (.a-offscreen) and
      // a split visual copy. Keep the screen-reader one, drop the visual one.
      if (n.getAttribute && n.getAttribute('aria-hidden') === 'true' && n.parentElement &&
          n.parentElement.classList && n.parentElement.classList.contains('a-price')) return;
      const block = !INLINE_TAGS.has(tag);
      if (block) flush();
      for (const c of n.childNodes) walk(c);
      if (block) flush();
    };
    walk(el);
    flush();
    return out;
  };

  /**
   * Find `labelRe` in `lines` and return the first `valueRe` match in the
   * rest of that line or the next `lookahead` lines.
   */
  OX.valueAfter = function valueAfter(lines, labelRe, valueRe, lookahead = 3) {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(labelRe);
      if (!m) continue;
      const rest = [lines[i].slice(m.index + m[0].length), ...lines.slice(i + 1, i + 1 + lookahead)].join('\n');
      const v = rest.match(valueRe);
      if (v) return v[0];
    }
    return null;
  };

  // ---------------------------------------------------------------- orders

  OX.orderKey = (o) => `${o.retailer}:${o.order_id}`;

  const isEmpty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
  const pricedCount = (items) => (items || []).filter((i) => i.unit_price !== null && i.unit_price !== undefined || i.total_price !== null && i.total_price !== undefined).length;
  OX.pricedCount = pricedCount;

  /** Merge a newer partial view of an order into an older one. */
  OX.mergeOrder = function mergeOrder(a, b) {
    if (!a) return b;
    if (!b) return a;
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) {
      if (k === 'items' || k === 'details_fetched') continue;
      if (!isEmpty(v)) out[k] = v;
    }
    out.details_fetched = Boolean(a.details_fetched || b.details_fetched);
    const ai = a.items || [], bi = b.items || [];
    if (pricedCount(bi) > pricedCount(ai)) out.items = bi;
    else if (pricedCount(bi) === pricedCount(ai) && bi.length > ai.length) out.items = bi;
    else out.items = ai;
    // Carry category hints across views that lacked them.
    if (out.items !== bi && bi.length) {
      for (const item of out.items) {
        if (item.category_hint) continue;
        const other = bi.find((x) => (x.product_id && x.product_id === item.product_id) || x.title === item.title);
        if (other && other.category_hint) item.category_hint = other.category_hint;
      }
    }
    return out;
  };

  /** An order is complete when every item has a price (or there are none to price). */
  OX.isComplete = (o) => Boolean(o && o.details_fetched && (o.items || []).length > 0 && pricedCount(o.items) === o.items.length);

  OX.itemTotal = function itemTotal(item) {
    if (item.total_price !== null && item.total_price !== undefined) return item.total_price;
    if (item.unit_price !== null && item.unit_price !== undefined) return round2(item.unit_price * (item.quantity || 1));
    return null;
  };

  OX.sortOrders = (orders) => orders.slice().sort((x, y) =>
    (y.order_date || '').localeCompare(x.order_date || '') || String(x.order_id).localeCompare(String(y.order_id)));

  // ---------------------------------------------------------------- categorize

  OX.compileRules = function compileRules(rules) {
    return {
      defaultCategory: rules.default_category || 'Other',
      categories: (rules.categories || []).map((c) => ({
        name: c.name,
        res: (c.patterns || []).map((p) => new RegExp(p, 'i')),
      })),
    };
  };

  /** Text the rules are matched against: title, [retailer hint], [channel:x]. */
  OX.categoryText = (item, order) => [item.title || '',
    item.category_hint ? `[${item.category_hint}]` : '',
    order && order.channel ? `[channel:${order.channel}]` : ''].join(' ').trim();

  /** First category whose pattern matches the item title (+ retailer category hint). */
  OX.categorize = function categorize(item, compiled, order) {
    const text = OX.categoryText(item, order);
    for (const c of compiled.categories) {
      if (c.res.some((re) => re.test(text))) return c.name;
    }
    return compiled.defaultCategory;
  };

  // ---------------------------------------------------------------- export

  OX.csvEscape = function csvEscape(v) {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  OX.toCSV = (header, rows) => [header, ...rows].map((r) => r.map(OX.csvEscape).join(',')).join('\r\n') + '\r\n';

  const ITEM_HEADER = ['retailer', 'order_id', 'order_date', 'channel', 'status', 'item_title', 'quantity',
    'unit_price', 'item_total', 'category', 'category_hint', 'seller', 'product_id', 'item_url',
    'order_subtotal', 'order_tax', 'order_shipping', 'order_discounts', 'order_total', 'order_url'];

  OX.itemsCSV = function itemsCSV(orders, categorizer) {
    const rows = [];
    for (const o of OX.sortOrders(orders)) {
      const items = o.items && o.items.length ? o.items : [{ title: '(no item details)' }];
      for (const it of items) {
        rows.push([o.retailer, o.order_id, o.order_date, o.channel, o.status, it.title, it.quantity ?? '',
          it.unit_price ?? '', OX.itemTotal(it) ?? '', categorizer ? categorizer(it, o) : '', it.category_hint,
          it.seller, it.product_id, it.url, o.subtotal ?? '', o.tax ?? '', o.shipping ?? '', o.discounts ?? '',
          o.total ?? '', o.url]);
      }
    }
    return OX.toCSV(ITEM_HEADER, rows);
  };

  OX.ordersCSV = function ordersCSV(orders) {
    const header = ['retailer', 'order_id', 'order_date', 'channel', 'status', 'item_count', 'items',
      'subtotal', 'tax', 'shipping', 'discounts', 'total', 'url'];
    const rows = OX.sortOrders(orders).map((o) => [o.retailer, o.order_id, o.order_date, o.channel, o.status,
      (o.items || []).length, (o.items || []).map((i) => i.title).join(' | '), o.subtotal ?? '', o.tax ?? '',
      o.shipping ?? '', o.discounts ?? '', o.total ?? '', o.url]);
    return OX.toCSV(header, rows);
  };

  /**
   * CSV in the Discover layout that budget-tracker/ already imports
   * (Trans. Date, Post Date, Description, Amount, Category; positive =
   * charge). One row per item, plus a row for tax/shipping/discounts so each
   * order still sums to what was charged.
   */
  OX.budgetTrackerCSV = function budgetTrackerCSV(orders, categorizer) {
    const header = ['Trans. Date', 'Post Date', 'Description', 'Amount', 'Category'];
    const rows = [];
    const mdy = (d) => (d ? `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}` : '');
    for (const o of OX.sortOrders(orders)) {
      if (!o.order_date) continue;
      const date = mdy(o.order_date);
      const prefix = (o.retailer || '').toUpperCase();
      const items = o.items || [];
      const priced = items.filter((i) => OX.itemTotal(i) !== null);
      if (priced.length && priced.length === items.length) {
        let sum = 0;
        for (const it of items) {
          const amt = OX.itemTotal(it);
          sum += amt;
          rows.push([date, date, `${prefix}: ${(it.title || '').slice(0, 150)}`, amt.toFixed(2), categorizer ? categorizer(it, o) : '']);
        }
        if (o.total !== null && o.total !== undefined) {
          const rest = round2(o.total - sum);
          if (Math.abs(rest) >= 0.01) rows.push([date, date, `${prefix}: tax/shipping/discounts order ${o.order_id}`, rest.toFixed(2), 'Fees & Adjustments']);
        }
      } else if (o.total !== null && o.total !== undefined) {
        const titles = items.map((i) => i.title).join('; ').slice(0, 150);
        const cat = items.length === 1 && categorizer ? categorizer(items[0], o) : 'Shopping';
        rows.push([date, date, `${prefix} order ${o.order_id}${titles ? `: ${titles}` : ''}`, o.total.toFixed(2), cat]);
      }
    }
    return OX.toCSV(header, rows);
  };

  OX.exportJSON = (orders, extra = {}) => JSON.stringify({
    schema: OX.SCHEMA,
    exported_at: new Date().toISOString(),
    ...extra,
    orders: OX.sortOrders(orders),
  }, null, 2);

  OX.sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  if (typeof module !== 'undefined' && module.exports) module.exports = OX;
})(typeof globalThis !== 'undefined' ? globalThis : this);
