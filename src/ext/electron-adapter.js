/*
 * electron-adapter.js — Phase 2/3/4/13/15 runtime wiring for one session.
 *
 * Attaches the pure engine to an Electron session:
 *  - onBeforeRequest  → classify + policy → cancel (BLOCK) or redirectURL
 *                       (tracking-parameter cleanup on navigations)
 *  - onHeadersReceived → Set-Cookie policy (third-party / tracking /
 *                       persistent-by-mode cookies stripped)
 *  - setPermissionRequestHandler → Phase 15 defaults, ASK via dialog
 *  - setPermissionCheckHandler / setDevicePermissionHandler → the same
 *                       defaults for checks; devices are never pre-granted
 *  - will-download    → Phase 13 laboratory directory + metadata, never
 *                       auto-executed
 *
 * Handlers are installed once per session; counters are session-scoped.
 * Per-tab "this page" counts are the session delta across a navigation
 * (see main.js).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { dialog, webContents } = require('electron');

const { decideRequest, addReadOnlySandbox } = require('../engine/network-policy');
const { filterSetCookieHeaders } = require('../engine/cookie-policy');
const { cleanUrl } = require('../engine/url-cleaner');
const { permissionFor, permissionGrantKey, permissionCheckAllowed } = require('../engine/fingerprint');
const { MODES } = require('../engine/privacy-modes');
const settings = require('../engine/settings');
const allowlist = require('../engine/site-allowlist');
const { GENERIC_UA, clientHintPlatform, engineClientHints, sendsClientHints } = require('../engine/fingerprint-hardening');
const { progressPercent } = require('../engine/download-center');
const { httpsUpgradeTarget, createHttpsOnlyState } = require('../engine/https-only');

const DOWNLOADS_DIR = path.join(path.dirname(path.dirname(__dirname)), 'downloads');

// A referrer is supplied by the request, not proof of the tab that owns it.
// In particular, a main-frame request must be evaluated for its destination.
function owningPageUrl(details) {
  if (details.resourceType === 'mainFrame') return details.url;
  try {
    const owner = webContents.fromId(details.webContentsId);
    if (owner && !owner.isDestroyed() && owner.session === details.session) return owner.getURL();
  } catch {}
  return ''; // no verified owner: never inherit a referrer's exemption
}

/** Sanitize a download filename: no path separators, dots, or control chars. */
function safeFileName(name) {
  const base = String(name || 'download')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .slice(0, 180);
  return base || 'download';
}

// A warning label only. Whether a file may be opened is decided by the
// allowlist in download-center.js, never by this list.
const EXECUTABLE_RE = /\.(exe|msi|msix|appx|bat|cmd|com|scr|ps1|vbs|vbe|js|jse|wsf|wsh|hta|cpl|msc|scf|lnk|url|jar|apk|dmg|pkg|app|command|sh|run|bin|desktop|appimage|deb|rpm|py|pl|rb|pif|reg|cer|iso|svg)$/i;

const CLIENT_HINT_RE = /^sec-ch-ua(?:-mobile|-platform|-full-version-list)?$/i;

/**
 * Rewrite the identity headers of one request.
 *
 * Default: the brand list is the engine's own, learned at startup. Until it is
 * known, no brand hint is sent rather than a guessed one.
 *
 * settings.identifyAsChrome === true is an explicit compatibility switch: it
 * names Google Chrome in the brand list, which some sign-in pages require.
 * That contradicts navigator.userAgentData and is off by default.
 */
function rewriteIdentityHeaders(requestHeaders, url, currentSettings = {}, chromeVersion = process.versions.chrome || '') {
  const headers = {};
  const hadFullList = Object.keys(requestHeaders || {}).some((key) => /^sec-ch-ua-full-version-list$/i.test(key));
  for (const [key, value] of Object.entries(requestHeaders || {})) {
    if (CLIENT_HINT_RE.test(key)) continue; // rebuilt below, or deliberately omitted
    headers[key] = /^user-agent$/i.test(key) ? GENERIC_UA : value;
  }
  if (!sendsClientHints(url)) return headers;

  if (currentSettings.identifyAsChrome === true) {
    const major = chromeVersion.split('.')[0];
    headers['Sec-CH-UA'] = `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="99"`;
    headers['Sec-CH-UA-Full-Version-List'] =
      `"Chromium";v="${chromeVersion}", "Google Chrome";v="${chromeVersion}", "Not?A_Brand";v="99.0.0.0"`;
  } else {
    const engine = engineClientHints();
    if (!engine) return headers;
    headers['Sec-CH-UA'] = engine.brands;
    // A high-entropy hint: only answered when the site asked for it.
    if (hadFullList && engine.fullVersionList) headers['Sec-CH-UA-Full-Version-List'] = engine.fullVersionList;
  }
  headers['Sec-CH-UA-Mobile'] = '?0';
  // The real operating system: it must agree with what JavaScript exposes.
  headers['Sec-CH-UA-Platform'] = clientHintPlatform();
  return headers;
}

/** Electron's synchronous message box returns the selected button index. */
function permissionDialogAllowed(buttonIndex) {
  // 1 = allow (this session), 2 = always allow on this site.
  return buttonIndex === 1 || buttonIndex === 2;
}

/** Human-readable name for the approval dialog. */
function permissionLabel(permission, details = {}) {
  if (permission === 'media') {
    const types = Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    const wants = [types.includes('video') && 'Camera', types.includes('audio') && 'Microphone'].filter(Boolean);
    return wants.length ? wants.join(' and ') + ' access' : 'Camera or microphone access';
  }
  const names = { geolocation: 'Location access', notifications: 'Notifications', 'clipboard-read': 'Clipboard read access' };
  return names[permission] || `“${permission}” permission`;
}

class SessionAdapter {
  /**
   * @param {object} opts
   *  - session (Electron session)
   *  - engine (FilterEngine)
   *  - log (EventLog)
   *  - modeId
   *  - getChromeWindow: () => BrowserWindow (for approval dialogs)
   *  - onDownloadRecord: (record) => void
   *  - onBlock: maybe optional callback
   *  - readOnly: documents are only read, never used (see background-reader.js)
   */
  constructor(opts) {
    this.session = opts.session;
    this.engine = opts.engine;
    this.log = opts.log;
    this.modeId = opts.modeId;
    this.getChromeWindow = opts.getChromeWindow || (() => null);
    this.onDownloadRecord = opts.onDownloadRecord || (() => {});
    this.onSiteBlocked = opts.onSiteBlocked || (() => {});
    this.downloadsDir = opts.downloadsDir || DOWNLOADS_DIR;
    this.downloadItems = new Map();
    this.downloadSeq = 0;
    // HTTPS-only: upgrades in flight and hosts the human allowed over HTTP.
    this.httpsOnly = createHttpsOnlyState();
    this.treatHostAsPublic = opts.treatHostAsPublic || null; // tests only
    // Origins the user approved through the ASK dialog, for this session only.
    this.permissionGrants = new Set();
    // Remembered per-site decisions. Null for agent-owned sessions: an agent
    // tab never inherits, and never records, the human's site permissions.
    this.sitePermissions = opts.sitePermissions || null;
    this.readOnly = !!opts.readOnly;
    this.counters = { ads: 0, trackers: 0, analytics: 0, thirdParty: 0, params: 0, cookies: 0, allowed: 0 };
    this.snapshot = { ...this.counters };
    this.installed = false;
  }

  install() {
    if (this.installed) return;
    const { session, engine, log } = this;
    const self = this;

    // Request identity. Electron sends no Sec-CH-UA client hints, and puts
    // "Electron/<ver>" in the User-Agent. Every request gets the generic UA;
    // secure origins also get client hints that repeat what the engine reports
    // to JavaScript (navigator.userAgentData), so headers and page-visible
    // values never disagree.
    session.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, cb2) => {
      cb2({ requestHeaders: rewriteIdentityHeaders(details.requestHeaders, details.url, settings.all()) });
    });

    session.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
      const url = details.url;
      const tabUrl = self.pageUrl(details);
      const resourceType = details.resourceType || 'other';
      const S = settings.all();

      // HTTPS-only: retry a plain-HTTP navigation over HTTPS before anything
      // is sent in the clear. A failed secure attempt is handled in main.js,
      // which asks the human before any fallback.
      if (resourceType === 'mainFrame' && S.httpsOnly !== false) {
        const secure = httpsUpgradeTarget(url, {
          allowedHosts: self.httpsOnly.allowedHosts, treatAsPublic: self.treatHostAsPublic,
        });
        if (secure) {
          self.httpsOnly.noteUpgrade(url, secure);
          self.counters.httpsUpgrades = (self.counters.httpsUpgrades || 0) + 1;
          log.log('CLEAN', 'navigation upgraded to HTTPS', { from: url.slice(0, 200) });
          callback({ redirectURL: secure });
          return;
        }
      }

      // Phase 6: strip tracking parameters on main-frame navigations.
      if (resourceType === 'mainFrame') {
        if (S.stripTrackingParams !== false) {
          const cleaned = cleanUrl(url);
          if (cleaned.changed) {
            self.counters.params += cleaned.removed.length;
            log.log('CLEAN', 'tracking parameter removed', { url, removed: cleaned.removed.join(','), to: cleaned.url });
            callback({ redirectURL: cleaned.url });
            return;
          }
        }
      }

      // User toggle: ad/tracker blocking off → only classify for counters.
      const blockingEnabled = S.blockAds !== false;
      // Per-site allowlist: first-party tab host exempt from all filtering.
      let siteAllowed = false;
      try {
        const tabHost = new URL(tabUrl).hostname;
        siteAllowed = !blockingEnabled || (tabHost && allowlist.isAllowed(tabHost));
      } catch {}

      const decision = decideRequest({ url, tabUrl, resourceType, engine, modeId: self.modeId });
      const wouldBlock = decision.decision === 'BLOCK';
      // If user disabled blocking (or allowlisted the site), log honestly and pass.
      if (wouldBlock && (!blockingEnabled || siteAllowed)) {
        self.counters.allowed++;
        callback({});
        return;
      }
      if (wouldBlock) {
        const cat = decision.category;
        if (cat === 'ADVERTISING') self.counters.ads++;
        else if (cat === 'TRACKING') self.counters.trackers++;
        else if (cat === 'ANALYTICS') self.counters.analytics++;
        else if (cat === 'THIRD_PARTY') self.counters.thirdParty++;
        self.onSiteBlocked(details.webContentsId, cat);
        log.log('BLOCK', `${decision.reason} request blocked`, {
          url, category: cat, tab: tabUrl.slice(0, 200), type: resourceType,
        });
        // REDIRECT-RULE style (uBlock/Brave technique): instead of cancelling
        // the request outright — which some testers interpret as "file loaded
        // fine" because they can't measure a canceled response — serve a tiny
        // valid fake response. Scripts get an empty JS body; images get a 1px
        // transparent GIF; stylesheets an empty CSS. The page keeps working,
        // the tester sees a real (harmless) response that is NOT the original.
        const type = resourceType || 'other';
        if (/^(script|xhr|fetch)$/i.test(type)) {
          callback({ redirectURL: 'data:application/javascript,' });
          return;
        }
        if (/^image$/i.test(type)) {
          callback({ redirectURL: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' });
          return;
        }
        if (/^stylesheet$/i.test(type)) {
          callback({ redirectURL: 'data:text/css,' });
          return;
        }
        // subFrame/mainFrame and unknown types still cancel (a fake HTML doc
        // would render visible content).
        callback({ cancel: true });
        return;
      }
      self.counters.allowed++;
      callback({});
    });

    session.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
      const responseHeaders = details.responseHeaders || {};
      if (self.readOnly && /^(main|sub)Frame$/.test(details.resourceType)) addReadOnlySandbox(responseHeaders);
      const S = settings.all();
      if (S.blockThirdPartyCookies === false) {
        // User allowed third-party cookies: pass headers through untouched.
        callback({ responseHeaders });
        return;
      }
      const res = filterSetCookieHeaders(responseHeaders, {
        requestUrl: details.url,
        tabUrl: self.pageUrl(details),
        modeId: self.modeId,
      });
      if (res.blocked.length) {
        self.counters.cookies += res.blocked.length;
        for (const b of res.blocked) {
          log.log('BLOCK', `${b.reason} cookie`, { name: b.name, from: details.url.slice(0, 200) });
        }
      }
      callback({ responseHeaders: res.headers });
    });

    session.setPermissionRequestHandler((webContents, permission, callback, details) => {
      if (!permission) { callback(false); return; }
      details = details || {};
      const decision = permissionFor(permission, self.modeId);
      if (decision === 'DENY') {
        log.log('DENY', 'permission denied', { permission, from: details.requestingUrl || '' });
        callback(false);
        return;
      }
      if (decision === 'ASK') {
        let requester = details.requestingUrl;
        try { requester = requester || webContents.getURL(); } catch {}
        const grant = permissionGrantKey(requester, permission);
        // A remembered decision belongs to the site the user is visiting. An
        // embedded frame never inherits it and can never create one.
        const store = details.isMainFrame === true ? self.sitePermissions : null;
        const remembered = store ? store.get(requester, permission) : null;
        if (remembered === 'allow' || remembered === 'deny') {
          const allowed = remembered === 'allow';
          log.log(allowed ? 'ALLOW' : 'DENY', `${permission} permission ${allowed ? 'granted' : 'denied'} by remembered site decision`, {
            permission, from: requester || '',
          });
          callback(allowed);
          return;
        }
        const win = self.getChromeWindow();
        if (win) {
          const rememberable = !!store && store.isManaged(permission) && !!store.siteOrigin(requester);
          const selectedButton = dialog.showMessageBoxSync(win, {
            type: 'question',
            title: 'Forge Browser Lab — permission request',
            message: `${permissionLabel(permission, details)} requested by ${details.requestingUrl || 'a page'}`,
            detail: 'Granting exposes this capability to the website. Recommendation: Deny unless you trust the site.' +
              (rememberable ? ' A remembered choice can be changed from the site badge.' : ''),
            buttons: rememberable
              ? ['Deny', 'Allow this session', 'Always allow on this site', 'Never allow on this site']
              : ['Deny', 'Allow'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          // The two-button dialog has no "always" choice: only index 1 allows.
          const allowed = rememberable ? permissionDialogAllowed(selectedButton) : selectedButton === 1;
          log.log(allowed ? 'ALLOW' : 'DENY', `${permission} permission ${allowed ? 'granted' : 'denied'}`, {
            permission, from: details.requestingUrl || '',
          });
          if (grant) {
            if (allowed) self.permissionGrants.add(grant);
            else self.permissionGrants.delete(grant);
          }
          if (rememberable && (selectedButton === 2 || selectedButton === 3)) {
            const saved = store.set(requester, permission, selectedButton === 2 ? 'allow' : 'deny');
            // An unsaved choice still holds for this request; it is simply not remembered.
            log.log(saved.ok ? 'INFO' : 'ERROR', 'site permission ' + (saved.ok ? 'remembered' : 'not saved'), {
              permission, state: selectedButton === 2 ? 'allow' : 'deny', from: requester || '',
            });
          }
          callback(allowed);
          return;
        }
        callback(false); // no window to ask — fail closed
        return;
      }
      callback(true);
    });

    // Without a check handler Electron answers every permission check with
    // "granted", so navigator.permissions.query and check-only APIs (sensors,
    // idle detection, local fonts, Notification.permission) bypass the policy
    // above. Checks follow the same defaults; ASK is true only after approval
    // in this session or a remembered "allow" for the top-level site.
    session.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) => {
      const origin = requestingOrigin || (details && details.requestingUrl) || '';
      if (permissionFor(permission, self.modeId) === 'ASK' && self.sitePermissions &&
          details && details.isMainFrame === true) {
        const remembered = self.sitePermissions.get(origin, permission);
        if (remembered === 'allow') return true;
        if (remembered === 'deny') return false;
      }
      return permissionCheckAllowed(permission, self.modeId, origin, self.permissionGrants);
    });
    // Serial, HID and USB devices are never granted without a chooser.
    session.setDevicePermissionHandler(() => false);

    session.on('will-download', (event, item) => {
      const url = item.getURL();
      let origin = '';
      try { origin = new URL(url).hostname; } catch {}
      const filename = safeFileName(item.getFilename());
      // A page (including one clicked by an agent) may initiate a download.
      // Never infer consent from the click or Chromium's default save path.
      let approved = false;
      try {
        const win = self.getChromeWindow();
        if (win && !win.isDestroyed?.()) {
          approved = dialog.showMessageBoxSync(win, {
            type: 'question',
            title: 'ForgeOS Browser — download approval',
            message: `Download “${filename}” from ${origin || 'an unknown source'}?`,
            detail: 'A website requested this file. Save it only if you trust its source. Files are never opened automatically.',
            buttons: ['Cancel', 'Download'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          }) === 1;
        }
      } catch { /* No usable approval UI: deny. */ }
      if (!approved) {
        item.cancel();
        log.log('DENY', 'website download denied', { filename, source: origin });
        return;
      }

      // Chromium's setSavePath overwrites existing files without asking. A
      // freshly created, private directory per download avoids both existing
      // same-name files and concurrent same-name downloads. Refuse a symlinked
      // download root instead of silently following it outside our directory.
      let privateDir;
      let savePath;
      try {
        fs.mkdirSync(self.downloadsDir, { recursive: true });
        if (!fs.lstatSync(self.downloadsDir).isDirectory() ||
            fs.lstatSync(self.downloadsDir).isSymbolicLink()) {
          throw new Error('download root is not a regular directory');
        }
        privateDir = fs.mkdtempSync(path.join(self.downloadsDir, 'browser-'));
        savePath = path.join(privateDir, filename);
        let destinationExists = false;
        try { fs.lstatSync(savePath); destinationExists = true; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!fs.lstatSync(privateDir).isDirectory() || destinationExists) {
          throw new Error('download destination is not new');
        }
        item.setSavePath(savePath);
      } catch (error) {
        item.cancel();
        if (privateDir) { try { fs.rmdirSync(privateDir); } catch {} }
        log.log('ERROR', 'download destination unavailable', { filename, source: origin, error: String(error) });
        return;
      }
      const id = `browser-${Date.now()}-${++self.downloadSeq}`;
      self.downloadItems.set(id, item);

      const emitRecord = (state) => {
        const received = item.getReceivedBytes();
        const total = item.getTotalBytes();
        self.onDownloadRecord({
          id,
          kind: 'browser',
          filename,
          source_domain: origin,
          received,
          total,
          size: state === 'completed' ? received : total,
          pct: progressPercent(received, total),
          content_type: item.getMimeType() || '',
          time: new Date().toISOString(),
          state,
          path: savePath,
          executable: EXECUTABLE_RE.test(filename),
          cancellable: state === 'running' || state === 'paused',
          retryable: false,
        });
      };

      emitRecord('running');
      item.on('updated', (_e, state) => {
        if (state === 'progressing') emitRecord(item.isPaused() ? 'paused' : 'running');
        else if (state === 'interrupted') emitRecord('interrupted');
      });
      item.once('done', (_e, state) => {
        self.downloadItems.delete(id);
        emitRecord(state);
        const tag = state === 'completed' ? 'INFO' : 'ERROR';
        log.log(tag, `download ${state}`, {
          filename, source: origin, size: item.getReceivedBytes(),
          content_type: item.getMimeType() || 'unknown',
          executable: EXECUTABLE_RE.test(filename) ? 'YES' : 'no',
        });
      });
    });

    this.installed = true;
  }

  setMode(modeId) { this.modeId = modeId; }

  pageUrl(details) { return owningPageUrl({ ...details, session: this.session }); }

  cancelDownload(id) {
    const item = this.downloadItems.get(id);
    if (!item) return false;
    try { item.cancel(); return true; } catch { return false; }
  }

  clearPermissionGrants() { this.permissionGrants.clear(); }

  /** Forget this session's approval for one site, when the user resets or blocks it. */
  revokePermissionGrant(urlOrOrigin, permission) {
    const key = permissionGrantKey(urlOrOrigin, permission);
    return !!key && this.permissionGrants.delete(key);
  }

  resetCounters() { this.counters = { ads: 0, trackers: 0, analytics: 0, thirdParty: 0, params: 0, cookies: 0, allowed: 0 }; }

  /** Session totals (never reset until clear session). */
  sessionTotals() { return { ...this.counters }; }

  /** Per-page delta since last taken snapshot. */
  takeDelta() {
    const now = { ...this.counters };
    const delta = {
      ads: now.ads - this.snapshot.ads,
      trackers: now.trackers - this.snapshot.trackers,
      analytics: now.analytics - this.snapshot.analytics,
      thirdParty: now.thirdParty - this.snapshot.thirdParty,
      params: now.params - this.snapshot.params,
      cookies: now.cookies - this.snapshot.cookies,
    };
    this.snapshot = now;
    return delta;
  }
}

module.exports = { SessionAdapter, safeFileName, permissionDialogAllowed, permissionLabel, EXECUTABLE_RE, DOWNLOADS_DIR };
module.exports.rewriteIdentityHeaders = rewriteIdentityHeaders;
