/*
 * Runs in the page's own JavaScript world on target.com (manifest
 * "world": "MAIN"). Wraps fetch and XMLHttpRequest so that when Target's
 * own code loads order data from api.target.com, a copy of the JSON (and the
 * request URL/headers needed to ask for more pages) is posted to the
 * extension's content script. Nothing is sent anywhere else.
 */
(function () {
  'use strict';
  if (window.__oxTargetHook) return;
  window.__oxTargetHook = true;

  const MATCH = /target\.com\/.*(guest_order_aggregations|order_history|order_details|store_order|orders?\b|receipts?\b)/i;
  const SKIP_HEADERS = /^(content-length|cookie|host|origin|referer|user-agent|accept-encoding|connection)$/i;

  function headersToObject(h) {
    const out = {};
    if (!h) return out;
    try {
      if (typeof Headers !== 'undefined' && h instanceof Headers) h.forEach((v, k) => { out[k] = v; });
      else if (Array.isArray(h)) h.forEach(([k, v]) => { out[k] = v; });
      else Object.entries(h).forEach(([k, v]) => { out[k] = String(v); });
    } catch (e) { /* ignore */ }
    for (const k of Object.keys(out)) if (SKIP_HEADERS.test(k)) delete out[k];
    return out;
  }

  function post(url, method, headers, body) {
    try {
      window.postMessage({ __ox: 'target-capture', url, method, headers, body }, location.origin);
    } catch (e) { /* body not cloneable; ignore */ }
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const p = origFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || String(input);
      if (MATCH.test(url)) {
        const method = (init && init.method) || (input && input.method) || 'GET';
        const headers = { ...headersToObject(input && input.headers), ...headersToObject(init && init.headers) };
        p.then((res) => res.clone().json().then((body) => post(url, method, headers, body))).catch(() => {});
      }
    } catch (e) { /* never break the page */ }
    return p;
  };

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSetHeader = XHR.setRequestHeader, origSend = XHR.send;
  XHR.open = function (method, url) {
    this.__ox = { method, url: String(url), headers: {} };
    return origOpen.apply(this, arguments);
  };
  XHR.setRequestHeader = function (k, v) {
    if (this.__ox && !SKIP_HEADERS.test(k)) this.__ox.headers[k] = v;
    return origSetHeader.apply(this, arguments);
  };
  XHR.send = function () {
    const meta = this.__ox;
    if (meta && MATCH.test(meta.url)) {
      this.addEventListener('load', () => {
        try {
          let body = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
          post(new URL(meta.url, location.href).href, meta.method, meta.headers, body);
        } catch (e) { /* not JSON */ }
      });
    }
    return origSend.apply(this, arguments);
  };
})();
