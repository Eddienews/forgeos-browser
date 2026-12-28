/*
 * background-reader.js — reads a short list of public pages for an external
 * agent, off screen, and returns their text.
 *
 * The human approves the whole list once, in the trusted dialog. After that
 * nothing here can act: there is no click, no typing and no navigation the
 * caller can ask for. The reader reuses the agent tab's isolation:
 *
 *   - a fresh non-persistent session per list, behind its own agent proxy, so
 *     no cookie of the user's is sent and private networks stay unreachable;
 *   - the same request filter as every tab, with no window to ask: permission
 *     requests and downloads are denied without a dialog;
 *   - a `sandbox` policy on every document, so a page cannot open a dialog, a
 *     window or submit a form;
 *   - a page may redirect only within the site the human approved;
 *   - text goes through the same redaction and injection filter as /snapshot.
 */
'use strict';

const { IN_PAGE_SCRIPT, analyzeAgentView } = require('../engine/agent-view');
const { filterObservation } = require('../engine/snapshot-filter');
const { matchesCredentialHost } = require('../engine/credential-policy');
const { createPageWebPreferences } = require('../page-web-preferences');

const CONCURRENCY = 3;
const PAGE_TIMEOUT_MS = 20 * 1000;
const EXTRACT_TIMEOUT_MS = 8 * 1000;
const SETTLE_MS = 1500;       // scripts that fill the page right after load
const MAX_TEXT = 12000;       // what IN_PAGE_SCRIPT collects
const MAX_LINKS = 60;

const hostOf = (url) => {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/^www\./, '') : null;
  } catch { return null; }
};

/** The approved host, or one that contains it or is contained by it. */
function sameSite(approvedUrl, nextUrl) {
  const a = hostOf(approvedUrl), b = hostOf(nextUrl);
  if (!a || !b) return false;
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function within(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * An off-screen page with the same security contract as a tab. It belongs to
 * no window. Chromium slows the timers of a page nobody sees, which would hide
 * text a site writes a moment after loading, so that is turned off here.
 */
function openReaderPage(WebContentsView, lease) {
  const view = new WebContentsView({
    webPreferences: { ...createPageWebPreferences({ partition: lease.partition }), backgroundThrottling: false },
  });
  view.setBounds({ x: 0, y: 0, width: 1280, height: 900 });
  const wc = view.webContents;
  // Nothing else holds the view: without it here, garbage collection destroys
  // the page in the middle of a reading.
  return { view, wc, close: () => { if (!wc.isDestroyed()) wc.close(); } };
}

/** The agent-facing result of one page. Everything textual is filtered. */
function pageResult(requested, raw, { complete, modeId }) {
  const view = analyzeAgentView(raw, { modeId });
  const page = filterObservation({ title: view.title, text: raw.bodyText || '' }, { maxText: MAX_TEXT });
  const links = view.content.links
    .filter((l) => l.href && l.text && filterObservation({ text: l.text }).safe)
    .slice(0, MAX_LINKS);
  return {
    requested, url: view.url, ok: true, title: page.title, text: page.text, links,
    // false: the page was still loading when its time ran out.
    complete,
    truncated: String(raw.bodyText || '').length >= MAX_TEXT,
    filter: { removed: page.removed, injections: page.injections.length, redactions: [...new Set(page.redactions)] },
  };
}

/**
 * @param {object} ctx
 *   - createLease: () => Promise<lease>       agent session (own proxy, no cookies)
 *   - openPage: (lease) => { wc, close }      an off-screen page in that session
 *   - endLease: (lease) => Promise<void>      wipe and stop
 *   - logger, getModeId
 */
function createBackgroundReader(ctx) {
  const log = ctx.logger;
  const { createLease, openPage, endLease, getModeId } = ctx;
  const { pageTimeoutMs = PAGE_TIMEOUT_MS, settleMs = SETTLE_MS } = ctx;
  let busy = false;
  let stopped = false;
  const open = new Set();

  async function readOne(lease, requested) {
    if (stopped) return { requested, ok: false, error: 'browser is closing' };
    const page = openPage(lease);
    const { wc } = page;
    open.add(page);
    let refused = null;
    const guard = (event, url) => {
      if (matchesCredentialHost(url)) refused = 'the page leads to a sign-in service';
      else if (!sameSite(requested, url)) refused = `the page redirects to another site (${hostOf(url) || 'unknown'}), which was not approved`;
      else return;
      event.preventDefault();
    };
    try {
      wc.setAudioMuted(true);
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (event, url) => guard(event, url));
      wc.on('will-redirect', (event, url, _inPlace, isMainFrame) => { if (isMainFrame) guard(event, url); });

      let status = null; // of the document; null until one arrives
      wc.on('did-navigate', (_event, _url, httpCode) => { status = httpCode; });
      let complete = true;
      try {
        await within(wc.loadURL(requested), pageTimeoutMs, 'timeout');
        await pause(settleMs);
      } catch (error) {
        if (refused) throw new Error(refused);
        if (error.message !== 'timeout') throw new Error(`could not load the page (${error.code || 'error'})`);
        if (status === null) throw new Error('the page took too long to load');
        // A page kept busy by a slow script is read as it stands. Electron runs
        // no script in a page that is still loading, so the loading stops here.
        wc.stop();
        complete = false;
      }
      if (refused) throw new Error(refused);
      if (status >= 400) throw new Error(`the site answered with error ${status}`);
      const raw = await within(wc.executeJavaScript(IN_PAGE_SCRIPT, true), EXTRACT_TIMEOUT_MS, 'the page did not answer');
      // A script may have moved the page while it settled.
      if (refused || !sameSite(requested, wc.getURL())) throw new Error(refused || 'the page moved to another site');
      return pageResult(requested, raw, { complete, modeId: getModeId() });
    } catch (error) {
      return { requested, ok: false, error: stopped ? 'browser is closing' : String(error.message || error).slice(0, 200) };
    } finally {
      open.delete(page);
      page.close();
    }
  }

  /** Read an already approved list. One list at a time. */
  async function readPages(urls) {
    if (stopped) throw new Error('browser is closing');
    if (busy) throw new Error('another background reading is in progress');
    busy = true;
    let lease = null;
    try {
      lease = await createLease();
      const results = new Array(urls.length);
      let next = 0;
      const worker = async () => { while (next < urls.length) { const i = next++; results[i] = await readOne(lease, urls[i]); } };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker));
      log.log('INFO', 'background reading finished', {
        pages: urls.length, read: results.filter((r) => r.ok).length,
        injections: results.reduce((n, r) => n + (r.filter ? r.filter.injections : 0), 0),
      });
      return results;
    } finally {
      busy = false;
      if (lease) await endLease(lease).catch(() => {});
    }
  }

  function stop() {
    stopped = true;
    for (const page of open) page.close();
  }

  return { readPages, stop };
}

module.exports = { createBackgroundReader, openReaderPage, sameSite };
