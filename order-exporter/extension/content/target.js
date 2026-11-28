/*
 * Target content script (isolated world). Receives the order API responses
 * that content/target-hook.js copies from the page, saves the orders they
 * contain, and — when the popup asks — replays the page's own order-history
 * request page by page (online and in-store) and fetches per-order details.
 */
(function () {
  'use strict';
  if (window.__oxTargetLoaded) return;
  window.__oxTargetLoaded = true;

  const TG = OX.target;
  const PAGE_PARAMS = ['page_number', 'page', 'pageNumber'];
  const PURPOSE_PARAMS = ['order_purpose', 'orderPurpose'];

  // Learned from the page's own requests.
  const history = new Map(); // purpose -> {url, headers}
  let lastHeaders = {};
  let running = false;
  let cancelled = false;
  let debugCount = 0;

  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => undefined);
  const status = (state, message, progress) => send({ type: 'status', status: { retailer: 'target', state, message, progress: progress || null } });

  function paramOf(url, names) {
    for (const n of names) if (url.searchParams.has(n)) return n;
    return null;
  }

  async function loadTemplates() {
    const { target_detail_templates: t } = await chrome.storage.local.get('target_detail_templates');
    return t || {};
  }

  async function learnDetailTemplate(url, order) {
    if (!order.items.length || !url.includes(order.order_id)) return;
    const templates = await loadTemplates();
    const tpl = url.split(order.order_id).join('{id}');
    if (templates[order.channel] === tpl) return;
    templates[order.channel] = tpl;
    await chrome.storage.local.set({ target_detail_templates: templates });
  }

  function onCapture({ url, method, headers, body }) {
    if (!url || !body) return;
    if (debugCount < 25) {
      debugCount++;
      send({ type: 'debug', key: `target_response_${debugCount}`, value: { url, body } });
    }
    if (headers && Object.keys(headers).length) lastHeaders = headers;
    const { orders } = TG.normalizeResponse(body, url);
    if (/order_history/i.test(url) && String(method || 'GET').toUpperCase() === 'GET') {
      const u = new URL(url);
      const pp = paramOf(u, PURPOSE_PARAMS);
      history.set(pp ? u.searchParams.get(pp) : 'default', { url, headers: headers || {} });
      chrome.storage.local.set({ target_seen_history: Date.now() });
    } else if (orders.length === 1) {
      learnDetailTemplate(url, orders[0]);
    }
    if (orders.length) send({ type: 'saveOrders', orders });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__ox !== 'target-capture') return;
    try { onCapture(ev.data); } catch (e) { console.warn('[order-exporter] capture failed', e); }
  });

  async function getJSON(url, headers) {
    const res = await fetch(url, { credentials: 'include', headers: headers || lastHeaders });
    if (res.status === 401 || res.status === 403) throw new Error('Target rejected the request (signed out or session expired). Reload target.com/orders and try again.');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /** History request templates to page through: one per purpose (online, in-store). */
  function historyTemplates() {
    const out = new Map(history);
    for (const tpl of history.values()) {
      const u = new URL(tpl.url);
      const pp = paramOf(u, PURPOSE_PARAMS);
      if (!pp) continue;
      for (const purpose of ['ONLINE', 'IN_STORE']) {
        if (out.has(purpose)) continue;
        const v = new URL(u);
        v.searchParams.set(pp, purpose);
        out.set(purpose, { url: v.href, headers: tpl.headers });
      }
    }
    return out;
  }

  function guessDetailUrls(channel, id) {
    const any = [...history.values()][0];
    if (!any) return [];
    const u = new URL(any.url);
    const keep = new URLSearchParams();
    for (const k of ['key', 'api_key', 'apikey']) if (u.searchParams.has(k)) keep.set(k, u.searchParams.get(k));
    const qs = keep.toString() ? `?${keep}` : '';
    const base = u.origin + u.pathname.replace(/\/order_history.*$/, '');
    const e = encodeURIComponent(id);
    return channel === 'in_store'
      ? [`${base}/${e}/store_order_details${qs}`, `${base}/store_order_details/${e}${qs}`, `${base}/${e}${qs}`]
      : [`${base}/${e}${qs}`, `${base}/${e}/order_details${qs}`, `${base}/order_details/${e}${qs}`];
  }

  async function fetchDetails(order, templates) {
    const candidates = templates[order.channel]
      ? [templates[order.channel].split('{id}').join(encodeURIComponent(order.order_id))]
      : guessDetailUrls(order.channel, order.order_id);
    for (const url of candidates) {
      try {
        const json = await getJSON(url);
        const { orders } = TG.normalizeResponse(json, url);
        const match = orders.find((o) => o.order_id === order.order_id) || (orders.length === 1 ? orders[0] : null);
        if (match && match.items.length) {
          match.order_id = order.order_id;
          match.channel = order.channel;
          match.details_fetched = true;
          if (!templates[order.channel]) {
            templates[order.channel] = url.split(encodeURIComponent(order.order_id)).join('{id}');
            await chrome.storage.local.set({ target_detail_templates: templates });
          }
          return match;
        }
      } catch (e) {
        if (/rejected/.test(e.message)) throw e;
      }
    }
    return null;
  }

  async function run({ fetchDetails: wantDetails, refetch, delayMs }) {
    running = true;
    cancelled = false;
    const delay = Math.max(300, delayMs || 800);
    let seen = 0, detailed = 0, missing = 0;
    const collected = new Map();
    try {
      if (!history.size) {
        throw new Error('Haven\'t seen Target load your order history yet. Open target.com/orders in this tab (reload it if it is already open), wait for orders to appear, then click Fetch again.');
      }
      for (const [purpose, tpl] of historyTemplates()) {
        const u = new URL(tpl.url);
        const pageParam = paramOf(u, PAGE_PARAMS) || 'page_number';
        const first = u.searchParams.get(pageParam) === '0' ? 0 : 1; // 0- or 1-based paging
        for (let page = first; page < first + 200; page++) {
          if (cancelled) throw new Error('Cancelled.');
          status('running', `${purpose === 'IN_STORE' ? 'In-store' : purpose === 'ONLINE' ? 'Online' : 'Orders'}: page ${page - first + 1}…`, { seen, detailed });
          u.searchParams.set(pageParam, String(page));
          let json;
          try { json = await getJSON(u.href, tpl.headers); } catch (e) {
            if (/rejected/.test(e.message)) throw e;
            break; // e.g. this purpose isn't supported for the account
          }
          const res = TG.normalizeResponse(json, u.href);
          const fresh = res.orders.filter((o) => !collected.has(o.order_id));
          if (!fresh.length) break;
          fresh.forEach((o) => collected.set(o.order_id, o));
          seen += fresh.length;
          await send({ type: 'saveOrders', orders: fresh });
          if (res.totalPages && page - first + 1 >= res.totalPages) break;
          await OX.sleep(delay);
        }
      }

      if (wantDetails) {
        const known = new Set((await send({ type: 'knownComplete', retailer: 'target' })) || []);
        const templates = await loadTemplates();
        for (const o of collected.values()) {
          if (cancelled) throw new Error('Cancelled.');
          if (!refetch && (o.details_fetched || known.has(`target:${o.order_id}`))) continue;
          status('running', `Item details for order ${o.order_id}…`, { seen, detailed });
          await OX.sleep(delay);
          const det = await fetchDetails(o, templates);
          if (det) { detailed++; await send({ type: 'saveOrders', orders: [det] }); } else missing++;
        }
      }
      let msg = `Done: ${seen} Target orders read, ${detailed} with item details fetched.`;
      if (missing) msg += ` ${missing} orders have no item prices — open one online order and one in-store receipt on target.com once so the extension learns those requests, then fetch again.`;
      status('done', msg, { seen, detailed });
    } catch (e) {
      status('error', `${e.message}${seen ? ` (${seen} orders read so far were saved.)` : ''}`, { seen, detailed });
    } finally {
      running = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type === 'ping') { reply({ ok: true, retailer: 'target', running, sawHistory: history.size > 0 }); return; }
    if (msg.type === 'start' && msg.retailer === 'target') {
      if (running) { reply({ ok: false, error: 'Already running.' }); return; }
      run(msg.options || {});
      reply({ ok: true });
      return;
    }
    if (msg.type === 'cancel') { cancelled = true; reply({ ok: true }); }
  });
})();
