'use strict';

const $ = (id) => document.getElementById(id);
const SITES = {
  amazon: { match: ['https://www.amazon.com/*'], open: 'https://www.amazon.com/your-orders/orders' },
  target: { match: ['https://www.target.com/*'], open: 'https://www.target.com/orders' },
};

let rulesPromise = null;
function loadRules() {
  rulesPromise = rulesPromise || fetch(chrome.runtime.getURL('rules/category-rules.json')).then((r) => r.json()).then(OX.compileRules);
  return rulesPromise;
}

async function getOrders() {
  const { orders = {} } = await chrome.storage.local.get('orders');
  return Object.values(orders);
}

async function renderStats() {
  const orders = await getOrders();
  const parts = ['amazon', 'target'].map((r) => {
    const os = orders.filter((o) => o.retailer === r);
    const items = os.reduce((n, o) => n + (o.items || []).length, 0);
    const dates = os.map((o) => o.order_date).filter(Boolean).sort();
    const range = dates.length ? ` · ${dates[0]} → ${dates[dates.length - 1]}` : '';
    return `${r === 'amazon' ? 'Amazon' : 'Target'}: ${os.length} orders, ${items} items${range}`;
  });
  $('stats').textContent = `Saved on this computer — ${parts.join(' | ')}`;
}

async function renderStatus() {
  const data = await chrome.storage.local.get(['status_amazon', 'status_target']);
  for (const [r, prefix] of [['amazon', 'az'], ['target', 'tg']]) {
    const s = data[`status_${r}`];
    const el = $(`${prefix}-status`);
    el.className = `status ${s ? s.state : ''}`;
    el.textContent = s ? s.message : '';
    const running = s && s.state === 'running' && Date.now() - s.at < 120000;
    $(`${prefix}-start`).disabled = Boolean(running);
    $(`${prefix}-cancel`).hidden = !running;
  }
}

chrome.storage.onChanged.addListener((changes) => {
  if (changes.orders) renderStats();
  if (changes.status_amazon || changes.status_target) renderStatus();
});

function setStatus(retailer, state, message) {
  return chrome.storage.local.set({ [`status_${retailer}`]: { retailer, state, message, at: Date.now() } });
}

async function start(retailer) {
  const prefix = retailer === 'amazon' ? 'az' : 'tg';
  const options = retailer === 'amazon'
    ? { fromYear: +$('az-from').value, toYear: +$('az-to').value, fetchDetails: $('az-details').checked }
    : { fetchDetails: $('tg-details').checked };
  if (retailer === 'amazon' && !(options.fromYear <= options.toYear)) {
    await setStatus(retailer, 'error', 'The "from" year must be before the "to" year.');
    return;
  }
  localStorage.setItem('ox-az-from', $('az-from').value);
  $(`${prefix}-start`).disabled = true;
  // The background worker opens/finds the tab: this popup closes as soon as
  // another tab takes focus, so it can't drive that itself.
  chrome.runtime.sendMessage({ type: 'startRun', retailer, options });
}

async function cancel(retailer) {
  const tabs = await chrome.tabs.query({ url: SITES[retailer].match });
  for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'cancel' }).catch(() => {});
  await setStatus(retailer, 'stopped', 'Cancelled.');
}

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  chrome.downloads.download({ url, filename, saveAs: true }, () => setTimeout(() => URL.revokeObjectURL(url), 60000));
}

async function exportAs(kind) {
  const retailer = $('ex-retailer').value;
  const from = $('ex-from').value, to = $('ex-to').value;
  const orders = (await getOrders()).filter((o) =>
    (retailer === 'all' || o.retailer === retailer) &&
    (!from || (o.order_date && o.order_date >= from)) &&
    (!to || (o.order_date && o.order_date <= to)));
  if (!orders.length) { alert('No saved orders match. Fetch some orders first.'); return; }
  let categorizer = null;
  if ($('ex-categorize').checked) {
    const rules = await loadRules();
    categorizer = (item, order) => OX.categorize(item, rules, order);
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const name = `orders-${retailer}-${stamp}`;
  if (kind === 'json') {
    const withCats = categorizer
      ? orders.map((o) => ({ ...o, items: (o.items || []).map((i) => ({ ...i, category: categorizer(i, o) })) }))
      : orders;
    download(`${name}.json`, OX.exportJSON(withCats, { filters: { retailer, from: from || null, to: to || null } }), 'application/json');
  } else if (kind === 'items') {
    download(`${name}-items.csv`, OX.itemsCSV(orders, categorizer), 'text/csv');
  } else if (kind === 'orders') {
    download(`${name}-orders.csv`, OX.ordersCSV(orders), 'text/csv');
  } else if (kind === 'budget') {
    download(`${name}-budget-tracker.csv`, OX.budgetTrackerCSV(orders, categorizer), 'text/csv');
  }
}

async function downloadDebug() {
  const { debug = {} } = await chrome.storage.local.get('debug');
  const tpl = await chrome.storage.local.get('target_detail_templates');
  download(`order-exporter-debug-${Date.now()}.json`, JSON.stringify({ ...debug, ...tpl }, null, 2), 'application/json');
}

async function clearAll() {
  if (!confirm('Delete all saved orders from this browser? Exported files are not affected.')) return;
  await chrome.storage.local.remove(['orders', 'debug', 'status_amazon', 'status_target']);
  renderStats();
  renderStatus();
}

function init() {
  const year = new Date().getFullYear();
  $('az-to').value = year;
  $('az-from').value = localStorage.getItem('ox-az-from') || year - 1;
  $('az-start').addEventListener('click', () => start('amazon'));
  $('tg-start').addEventListener('click', () => start('target'));
  $('az-cancel').addEventListener('click', () => cancel('amazon'));
  $('tg-cancel').addEventListener('click', () => cancel('target'));
  document.querySelectorAll('[data-export]').forEach((b) => b.addEventListener('click', () => exportAs(b.dataset.export)));
  $('debug').addEventListener('click', downloadDebug);
  $('clear').addEventListener('click', clearAll);
  renderStats();
  renderStatus();
}

init();
