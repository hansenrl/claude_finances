/*
 * Turns JSON from Target's (undocumented) order APIs into normalized orders.
 *
 * Target.com loads order history from api.target.com as JSON. Field names
 * are not documented and change over time, so this walks the response
 * looking for order-like and line-item-like objects and reads each field
 * from a list of candidate names. If Target renames something, add the new
 * name to the relevant list below.
 */
(function (root) {
  'use strict';
  const OX = root.OX;
  const TG = OX.target || (OX.target = {});

  const F = {
    orderId: ['order_number', 'orderNumber', 'order_id', 'orderId', 'receipt_id', 'receiptId', 'store_receipt_id',
      'receipt_number', 'transaction_id', 'transactionId'],
    date: ['placed_date', 'order_date', 'placedDate', 'orderDate', 'order_placed_date', 'purchase_date', 'purchaseDate',
      'transaction_date', 'transactionDate', 'created_date', 'createdDate', 'order_created_date', 'date',
      'summary.placed_date', 'summary.order_date'],
    total: ['summary.grand_total', 'grand_total', 'grandTotal', 'summary.order_total', 'order_total', 'orderTotal',
      'summary.total', 'totals.grand_total', 'order_summary.grand_total', 'payment_summary.grand_total',
      'total_amount', 'totalAmount', 'total', 'amount'],
    subtotal: ['summary.sub_total', 'summary.subtotal', 'sub_total', 'subtotal', 'subTotal', 'merchandise_subtotal',
      'summary.merchandise_subtotal', 'totals.sub_total'],
    tax: ['summary.total_tax', 'summary.tax', 'summary.sales_tax', 'total_tax', 'totalTax', 'tax', 'sales_tax', 'totals.tax'],
    shipping: ['summary.total_shipping', 'summary.shipping', 'summary.shipping_fee', 'summary.delivery_fee',
      'total_shipping', 'shipping_fee', 'shipping', 'delivery_fee'],
    discounts: ['summary.total_discount', 'summary.discount', 'summary.total_savings', 'total_discount', 'discount', 'total_savings'],
    status: ['status.display', 'status.name', 'order_status', 'orderStatus', 'summary.status', 'fulfillment_status', 'status'],
    purpose: ['order_purpose', 'orderPurpose', 'purchase_type', 'channel', 'order_type', 'orderType'],
    storeHints: ['store_id', 'storeId', 'store_name', 'store', 'receipt_id', 'store_receipt_id', 'register'],

    lineTitle: ['item.description', 'item.title', 'item.product_description.title', 'item.product_name', 'item.name',
      'product.description', 'product.title', 'product.item.product_description.title', 'description', 'title',
      'product_name', 'productName', 'item_description', 'itemDescription', 'name'],
    lineId: ['item.tcin', 'tcin', 'product.tcin', 'item.dpci', 'dpci', 'item_id', 'itemId', 'product_id', 'productId'],
    lineQty: ['original_quantity', 'ordered_quantity', 'quantity', 'qty', 'item.quantity', 'fulfilled_quantity', 'quantity_ordered'],
    lineUnit: ['unit_price', 'unitPrice', 'item.unit_price', 'unit_selling_price', 'selling_price', 'sale_price', 'list_price',
      'item.list_price', 'price.current_retail', 'price.unit_price', 'price', 'item.price', 'current_price', 'retail_price'],
    lineTotal: ['total_price', 'totalPrice', 'line_total', 'lineTotal', 'extended_price', 'extendedPrice', 'item_total',
      'line_price', 'net_price', 'amount_paid'],
    lineHint: ['item.product_classification.item_type_name', 'item.product_classification.product_type_name',
      'item.product_classification.merchandise_type_name', 'item.department_name', 'item.merchandise_classification.department_name',
      'product.item.product_classification.item_type.name', 'department_name', 'departmentName', 'department',
      'item_type_name', 'product_type', 'category', 'class_name'],
    lineUrl: ['item.buy_url', 'item.enrichment.buy_url', 'buy_url', 'product.item.enrichment.buy_url', 'url'],
    totalPages: ['total_pages', 'totalPages', 'metadata.total_pages', 'paging.total_pages', 'page_info.total_pages', 'meta.total_pages'],
  };
  TG.FIELDS = F;

  function get(obj, path) {
    let cur = obj;
    for (const k of path.split('.')) {
      if (cur === null || typeof cur !== 'object' || !(k in cur)) return undefined;
      cur = cur[k];
    }
    return cur;
  }

  function pick(obj, paths, accept = (v) => v !== undefined && v !== null && v !== '') {
    for (const p of paths) {
      const v = get(obj, p);
      if (accept(v)) return v;
    }
    return undefined;
  }

  const scalar = (v) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number';
  const moneyish = (v) => OX.parseMoney(v) !== null && (typeof v !== 'object' || v === null || !Array.isArray(v));
  const money = (obj, paths) => {
    const v = pick(obj, paths, moneyish);
    return v === undefined ? null : OX.parseMoney(v);
  };

  function isLineLike(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    const title = pick(o, F.lineTitle, (v) => typeof v === 'string' && v.trim().length > 1);
    if (!title) return false;
    return pick(o, F.lineId, scalar) !== undefined || pick(o, F.lineQty, scalar) !== undefined ||
      pick(o, F.lineUnit, moneyish) !== undefined || pick(o, F.lineTotal, moneyish) !== undefined;
  }

  function isOrderLike(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (pick(o, ['tcin', 'item.tcin'], scalar) !== undefined) return false;
    const id = pick(o, F.orderId, scalar);
    if (id === undefined) return false;
    const date = pick(o, F.date, (v) => OX.parseDate(v) !== null);
    return date !== undefined || findLines(o).length > 0;
  }

  /** All line-item-like objects nested under `o` (not descending into lines). */
  function findLines(o, depth = 0, out = []) {
    if (!o || typeof o !== 'object' || depth > 8) return out;
    if (Array.isArray(o)) {
      for (const x of o) findLines(x, depth + 1, out);
      return out;
    }
    for (const v of Object.values(o)) {
      if (Array.isArray(v)) {
        for (const x of v) {
          if (isLineLike(x)) out.push(x);
          else findLines(x, depth + 1, out);
        }
      } else if (v && typeof v === 'object') {
        if (isLineLike(v) && depth > 0) out.push(v);
        else findLines(v, depth + 1, out);
      }
    }
    return out;
  }

  function normalizeLine(l) {
    const qtyRaw = pick(l, F.lineQty, scalar);
    const qty = qtyRaw === undefined ? 1 : Math.max(1, parseInt(qtyRaw, 10) || 1);
    const unit = money(l, F.lineUnit);
    let total = money(l, F.lineTotal);
    const hint = pick(l, F.lineHint, (v) => typeof v === 'string' && v.trim() !== '');
    const id = pick(l, F.lineId, scalar);
    const url = pick(l, F.lineUrl, (v) => typeof v === 'string' && /^https?:\/\//.test(v));
    if (total !== null && unit !== null && total === unit && qty > 1) total = OX.round2(unit * qty);
    return {
      title: OX.cleanText(pick(l, F.lineTitle, (v) => typeof v === 'string' && v.trim().length > 1)),
      quantity: qty,
      unit_price: unit,
      total_price: total,
      seller: null,
      product_id: id === undefined ? null : String(id),
      url: url || (id !== undefined && /^\d+$/.test(String(id)) ? `https://www.target.com/p/-/A-${id}` : null),
      category_hint: hint ? OX.cleanText(hint) : null,
    };
  }

  function dedupeLines(lines) {
    const seen = new Map();
    for (const l of lines) {
      const key = `${l.product_id || ''}|${l.title}`;
      const prev = seen.get(key);
      if (!prev) seen.set(key, l);
      else if (OX.pricedCount([l]) > OX.pricedCount([prev])) seen.set(key, l);
    }
    return [...seen.values()];
  }

  function channelOf(o, url) {
    const purpose = String(pick(o, F.purpose, scalar) || '');
    if (/store/i.test(purpose)) return 'in_store';
    if (/online|ship|pickup|delivery/i.test(purpose)) return 'online';
    if (/IN_STORE|store_order|store_receipt/i.test(url || '')) return 'in_store';
    if (pick(o, F.storeHints, scalar) !== undefined && pick(o, ['order_number', 'orderNumber'], scalar) === undefined) return 'in_store';
    return 'online';
  }

  function normalizeOrder(o, url) {
    const lines = dedupeLines(findLines(o).map(normalizeLine).filter((l) => l.title));
    const id = String(pick(o, F.orderId, scalar));
    const status = pick(o, F.status, scalar);
    const order = {
      retailer: 'target',
      order_id: id,
      order_date: OX.parseDate(pick(o, F.date, (v) => OX.parseDate(v) !== null)),
      channel: channelOf(o, url),
      status: status === undefined ? null : OX.cleanText(status),
      total: money(o, F.total),
      subtotal: money(o, F.subtotal),
      tax: money(o, F.tax),
      shipping: money(o, F.shipping),
      discounts: money(o, F.discounts),
      url: null,
      items: lines,
      details_fetched: lines.length > 0 && OX.pricedCount(lines) === lines.length,
    };
    if (order.discounts !== null) order.discounts = -Math.abs(order.discounts);
    order.url = order.channel === 'in_store'
      ? `https://www.target.com/orders/stores/${encodeURIComponent(id)}`
      : `https://www.target.com/orders/${encodeURIComponent(id)}`;
    return order;
  }

  /** Normalize any captured Target API response. Returns {orders, totalPages}. */
  TG.normalizeResponse = function normalizeResponse(json, url) {
    const found = [];
    const walk = (v, depth) => {
      if (!v || typeof v !== 'object' || depth > 10) return;
      if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
      if (isOrderLike(v)) { found.push(v); return; }
      Object.values(v).forEach((x) => walk(x, depth + 1));
    };
    walk(json, 0);
    const byId = new Map();
    for (const raw of found) {
      const o = normalizeOrder(raw, url);
      byId.set(o.order_id, OX.mergeOrder(byId.get(o.order_id), o));
    }
    const tp = json && typeof json === 'object' ? pick(json, F.totalPages, scalar) : undefined;
    return { orders: [...byId.values()], totalPages: tp === undefined ? null : parseInt(tp, 10) };
  };

  TG.isOrderApiUrl = (url) => /target\.com\/.*(guest_order_aggregations|order_history|order_details|store_order|orders?\b|receipts?\b)/i.test(url || '');

  if (typeof module !== 'undefined' && module.exports) module.exports = TG;
})(typeof globalThis !== 'undefined' ? globalThis : this);
