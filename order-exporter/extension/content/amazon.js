/*
 * Amazon content script. Runs on amazon.com pages and, when the popup asks,
 * walks the order history with same-origin fetch() requests (your normal
 * signed-in session), parses each page and hands orders to the background
 * worker for storage.
 */
(function () {
  'use strict';
  if (window.__oxAmazonLoaded) return;
  window.__oxAmazonLoaded = true;

  const AZ = OX.amazon;
  const ORIGIN = location.origin;
  const DEBUG_MAX = 2000000; // chars of page HTML kept for the debug snapshot
  let running = false;
  let cancelled = false;

  const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => undefined);
  const status = (state, message, progress) => send({ type: 'status', status: { retailer: 'amazon', state, message, progress: progress || null } });

  class StopError extends Error {}

  async function fetchDoc(url) {
    const res = await fetch(url, { credentials: 'include' });
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (AZ.isSignInPage(doc, res.url)) throw new StopError('Amazon wants you to sign in again. Sign in on this tab, then run the export again.');
    if (AZ.isCaptchaPage(doc)) throw new StopError('Amazon is showing a CAPTCHA. Open any Amazon page in this tab, solve it, then run the export again (already-fetched orders are kept).');
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return { doc, html, url: res.url };
  }

  function listUrls(year, startIndex) {
    return [
      `${ORIGIN}/your-orders/orders?timeFilter=year-${year}&startIndex=${startIndex}`,
      `${ORIGIN}/gp/your-account/order-history?orderFilter=year-${year}&startIndex=${startIndex}`,
    ];
  }

  async function fetchListPage(year, startIndex) {
    let last = null;
    for (const url of listUrls(year, startIndex)) {
      const page = await fetchDoc(url);
      last = { ...page, parsed: AZ.parseOrderList(page.doc, page.url) };
      if (last.parsed.orders.length) return last;
    }
    return last;
  }

  async function run({ fromYear, toYear, fetchDetails, refetch, delayMs }) {
    running = true;
    cancelled = false;
    const delay = Math.max(300, delayMs || 1000);
    const known = new Set((await send({ type: 'knownComplete', retailer: 'amazon' })) || []);
    let seen = 0, detailed = 0, savedDebug = false, savedUnpriced = false, savedInvoice = false;
    try {
      for (let year = toYear; year >= fromYear; year--) {
        for (let start = 0, page = 1; page <= 100; start += 10, page++) {
          if (cancelled) throw new StopError('Cancelled.');
          status('running', `${year}: reading order list page ${page}…`, { seen, detailed });
          const list = await fetchListPage(year, start);
          if (!savedDebug) {
            send({ type: 'debug', key: 'amazon_list_page', value: list.html.slice(0, DEBUG_MAX) });
            savedDebug = true;
          }
          const orders = list.parsed.orders;
          if (!orders.length) break;
          seen += orders.length;
          await send({ type: 'saveOrders', orders });

          if (fetchDetails) {
            for (const o of orders) {
              if (cancelled) throw new StopError('Cancelled.');
              if (!refetch && known.has(`amazon:${o.order_id}`)) continue;
              status('running', `${year}: item prices for order ${o.order_id}…`, { seen, detailed });
              try {
                await OX.sleep(delay);
                const det = await fetchDoc(o.url);
                if (detailed === 0) send({ type: 'debug', key: 'amazon_details_page', value: det.html.slice(0, DEBUG_MAX) });
                let parsed = AZ.parseOrderDetails(det.doc, det.url, o.order_id);
                if (!parsed) { console.warn('[order-exporter] details page was for another order', o.order_id); continue; }
                if (!parsed.items.length || parsed.items.some((i) => i.unit_price === null)) {
                  // Some order types (e.g. Whole Foods / Fresh) have a different
                  // details page; the printable invoice usually lists prices.
                  if (!savedUnpriced) {
                    send({ type: 'debug', key: 'amazon_details_unpriced', value: det.html.slice(0, DEBUG_MAX) });
                    savedUnpriced = true;
                  }
                  await OX.sleep(delay);
                  const inv = await fetchDoc(`${ORIGIN}/gp/css/summary/print.html?orderID=${encodeURIComponent(o.order_id)}`);
                  const fromInvoice = AZ.parseOrderDetails(inv.doc, inv.url, o.order_id);
                  if (fromInvoice && OX.pricedCount(fromInvoice.items) > OX.pricedCount(parsed.items)) parsed = OX.mergeOrder(parsed, fromInvoice);
                  else if (!savedInvoice) {
                    send({ type: 'debug', key: 'amazon_invoice_unpriced', value: inv.html.slice(0, DEBUG_MAX) });
                    savedInvoice = true;
                  }
                }
                await send({ type: 'saveOrders', orders: [parsed] });
                detailed++;
              } catch (e) {
                if (e instanceof StopError) throw e;
                console.warn('[order-exporter] details failed', o.order_id, e);
              }
            }
          }
          if (!list.parsed.hasNext) break;
          await OX.sleep(delay);
        }
      }
      status('done', `Done: ${seen} Amazon orders read${fetchDetails ? `, ${detailed} with item prices fetched` : ''}.`, { seen, detailed });
    } catch (e) {
      status(e instanceof StopError ? 'stopped' : 'error', `${e.message} (${seen} orders read so far were saved.)`, { seen, detailed });
    } finally {
      running = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.type === 'ping') { reply({ ok: true, retailer: 'amazon', running }); return; }
    if (msg.type === 'start' && msg.retailer === 'amazon') {
      if (running) { reply({ ok: false, error: 'Already running.' }); return; }
      run(msg.options || {});
      reply({ ok: true });
      return;
    }
    if (msg.type === 'cancel') { cancelled = true; reply({ ok: true }); }
  });
})();
