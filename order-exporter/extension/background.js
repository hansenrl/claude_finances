/*
 * Service worker: the single writer for stored orders, so saves coming from
 * several pages never overwrite each other. Everything stays in
 * chrome.storage.local on this computer.
 */
importScripts('lib/core.js');

let queue = Promise.resolve();
const serialize = (fn) => (queue = queue.then(fn, fn));

async function saveOrders(incoming) {
  const { orders = {} } = await chrome.storage.local.get('orders');
  let added = 0;
  for (const o of incoming || []) {
    if (!o || !o.order_id || !o.retailer) continue;
    const key = OX.orderKey(o);
    if (!orders[key]) added++;
    orders[key] = OX.mergeOrder(orders[key], { ...o, updated_at: new Date().toISOString() });
  }
  await chrome.storage.local.set({ orders });
  return { added, total: Object.keys(orders).length };
}

async function knownComplete(retailer) {
  const { orders = {} } = await chrome.storage.local.get('orders');
  return Object.entries(orders).filter(([k, o]) => k.startsWith(`${retailer}:`) && OX.isComplete(o)).map(([k]) => k);
}

async function saveDebug(key, value) {
  const { debug = {} } = await chrome.storage.local.get('debug');
  debug[key] = { at: new Date().toISOString(), value };
  await chrome.storage.local.set({ debug });
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const handle = {
    saveOrders: () => serialize(() => saveOrders(msg.orders)),
    knownComplete: () => knownComplete(msg.retailer),
    status: () => chrome.storage.local.set({ [`status_${msg.status.retailer}`]: { ...msg.status, at: Date.now() } }),
    debug: () => serialize(() => saveDebug(msg.key, msg.value)),
  }[msg.type];
  if (!handle) return false;
  handle().then(reply, (e) => reply({ error: String(e) }));
  return true; // async reply
});

// ---------------------------------------------------------------- runs

const SITES = {
  amazon: { match: ['https://www.amazon.com/*'], prefix: 'https://www.amazon.com/', open: 'https://www.amazon.com/your-orders/orders' },
  target: { match: ['https://www.target.com/*'], prefix: 'https://www.target.com/', open: 'https://www.target.com/orders' },
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const setStatus = (retailer, state, message) =>
  chrome.storage.local.set({ [`status_${retailer}`]: { retailer, state, message, at: Date.now() } });

async function ping(tabId) {
  try { return await chrome.tabs.sendMessage(tabId, { type: 'ping' }); } catch (e) { return null; }
}

/** Find (or open) a tab on the retailer's site with our content script running. */
async function siteTab(retailer) {
  const site = SITES[retailer];
  const needHistory = retailer === 'target'; // Target reveals its order API only when /orders loads
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  let tab = active && (active.url || '').startsWith(site.prefix) ? active : (await chrome.tabs.query({ url: site.match }))[0];
  let navigated = false;
  if (!tab) {
    tab = await chrome.tabs.create({ url: site.open, active: true });
    navigated = true;
  } else if (needHistory && !/\/orders/.test(tab.url || '')) {
    await chrome.tabs.update(tab.id, { url: site.open, active: true });
    navigated = true;
  }
  for (let i = 0; i < 60; i++) {
    const p = await ping(tab.id);
    if (p && (!needHistory || p.sawHistory)) return tab;
    // Tabs opened before the extension was installed have no content script,
    // and an already-loaded Target page won't repeat its order request.
    if (i === 2 && !navigated) { await chrome.tabs.reload(tab.id); navigated = true; }
    await wait(500);
  }
  return tab; // let the content script report what's missing
}

async function startRun(retailer, options) {
  await setStatus(retailer, 'running', `Opening ${retailer === 'amazon' ? 'Amazon' : 'Target'}…`);
  try {
    const tab = await siteTab(retailer);
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'start', retailer, options });
    if (!res || !res.ok) await setStatus(retailer, 'error', (res && res.error) || 'Could not start.');
  } catch (e) {
    await setStatus(retailer, 'error', `Could not reach the ${retailer} tab. Make sure you are signed in, reload the page and try again. (${e.message})`);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'startRun') startRun(msg.retailer, msg.options || {});
  return false;
});
