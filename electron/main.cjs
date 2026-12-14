'use strict';

const { app, BrowserWindow, WebContentsView, webContents, session, ipcMain, dialog, Menu, shell, nativeImage, clipboard, desktopCapturer, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { navigationURL, normalizeRules, normalizeHost, isWebURL } = require('./policy.cjs');
const { FaviconController, createImageDecoder } = require('./favicon.cjs');
const { makeCookieExport, parseCookieExportText, cookieSetDetails, cookieDomainInScope, MAX_FILE_BYTES } = require('./cookies.cjs');
const { NetworkMonitor } = require('./network.cjs');
const { FocusController, getChromeUserAgent, SPOOF_PLATFORMS, SPOOF_BROWSERS, getSpoofProfile } = require('./focus.cjs');
const { DEFAULT_PREFERENCES, SEARCH_ENGINES, normalizeGeneral, normalizeTheme, normalizeShortcuts, parseShortcut, matchesShortcut, normalizeSearch, normalizeProxy, publicProxyConfig, normalizeTyping, normalizeSpoof, SUPPORTED_SPOOF_BROWSERS } = require('./preferences.cjs');
const { ProxyController } = require('./proxy.cjs');
const { AdblockController, normalizeAdblockSettings } = require('./adblock.cjs');
const { ClipboardTyping } = require('./clipboard-typing.cjs');
const { handleDisplayMediaSelection } = require('./screenshare.cjs');
const { getSystemCursorInfo } = require('./cursor-theme.cjs');
const { resetCaptureCursorOverlay, runSharedResize } = require('./cast-sync.cjs');
const { resolveWorkdir, applyWorkdirPaths } = require('./workdir.cjs');

app.setName('Prism Browser');
if (process.platform === 'linux') app.setDesktopName('prism-browser.desktop');
try {
  const workdir = resolveWorkdir();
  if (workdir.path) applyWorkdirPaths(app, workdir.path);
} catch (error) {
  console.error(error?.message || error);
  app.exit(1);
}
if (!app.requestSingleInstanceLock()) app.exit(0);
app.enableSandbox();
const profile = app.getPath('userData');
const stateFile = path.join(profile, 'browser-state.json');
const shellFile = path.join(__dirname, '../renderer/index.html');
let win, browserSession, proxy, adblock, favicons, connectionError = '', activeTabId, viewport = { x: 220, y: 100, width: 900, height: 650, visible: true };
let pendingScreenshare = null, sharedTabId = null;
let saveTimer, stateTimer, closing = false, flushed = false, proxyChangesInFlight = 0;
let faviconDecoderView, faviconDecoderReady, faviconDecoderShutdown = false;
let data = { rules: [], bookmarks: [], history: [], tabs: [], activeIndex: 0,
  general: { ...DEFAULT_PREFERENCES.general },
  theme: { ...DEFAULT_PREFERENCES.theme },
  shortcuts: { ...DEFAULT_PREFERENCES.shortcuts },
  search: { ...DEFAULT_PREFERENCES.search }, typing: { ...DEFAULT_PREFERENCES.typing },
  spoof: { ...DEFAULT_PREFERENCES.spoof },
  proxy: publicProxyConfig(DEFAULT_PREFERENCES.proxy),
  adblock: { enabled: true, allowlist: [], blocklist: [] } };
const tabs = new Map();
const downloads = new Map();
const grants = new Set();
const emit = (event, value) => { if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(`prism:${event}`, value); };
const toast = message => emit('toast', { message });
const clipboardTyping = new ClipboardTyping({
  readText: () => clipboard.readText(), notify: toast, getSpeed: () => data.typing.speed,
  getShortcut: () => data.shortcuts?.typing || 'Ctrl+9',
  canType: wc => Boolean(win && !win.isDestroyed() && win.isFocused() && !wc.isDestroyed() && wc.isFocused()
    && (wc === win.webContents || (active()?.view.webContents === wc && viewport.visible)))
});
const monitor = new NetworkMonitor({ getRules: () => data.rules, emit: (event, value) => { emit(event, value); scheduleState(); } });
let lockedFullscreenResolution = null;
let calibrationPromise = null;

async function calibrateFullscreenResolution() {
  if (calibrationPromise) return calibrationPromise;
  calibrationPromise = (async () => {
    if (!win || win.isDestroyed()) return { width: 1920, height: 1080 };
    const wasFullScreen = win.isFullScreen();
    if (!wasFullScreen) {
      win.setFullScreen(true);
      await new Promise(r => setTimeout(r, 60));
    }
    try {
      const disp = screen.getDisplayMatching(win.getBounds());
      const bounds = disp?.bounds || win.getBounds();
      lockedFullscreenResolution = {
        width: bounds.width || 1920,
        height: bounds.height || 1080
      };
    } catch {
      lockedFullscreenResolution = { width: 1920, height: 1080 };
    }
    if (!wasFullScreen) {
      win.setFullScreen(false);
      await new Promise(r => setTimeout(r, 60));
    }
    return lockedFullscreenResolution;
  })().catch(err => {
    console.warn('Fullscreen calibration error:', err?.message || err);
    return lockedFullscreenResolution || { width: 1920, height: 1080 };
  }).finally(() => {
    calibrationPromise = null;
  });
  return calibrationPromise;
}

function getFullscreenResolution() {
  if (lockedFullscreenResolution && lockedFullscreenResolution.width > 0 && lockedFullscreenResolution.height > 0) {
    return lockedFullscreenResolution;
  }
  try {
    if (win && !win.isDestroyed()) {
      const disp = screen.getDisplayMatching(win.getBounds());
      if (disp?.bounds?.width && disp?.bounds?.height) {
        return { width: disp.bounds.width, height: disp.bounds.height };
      }
    }
  } catch {}
  return { width: 1920, height: 1080 };
}

// The page (or iframe) that called getDisplayMedia for the current tab share.
// Its screencast transformer reads the crop scale and the resize hold.
let castRequestFrame = null;
let castRequestTabId = null;
// Only spoof-mode requesters run the crop transformer that honors the hold.
let castRequestSpoofed = false;

function displayScaleFactor() {
  try {
    if (win && !win.isDestroyed()) return screen.getDisplayMatching(win.getBounds())?.scaleFactor || 1;
  } catch {}
  return 1;
}

function currentSystemCursor(forceRefresh = false) {
  return getSystemCursorInfo({ scaleFactor: displayScaleFactor(), forceRefresh });
}

// Emulated CSS pixels per screen DIP for a tab: the fullscreen lock scales the
// page down to fit the view, and page zoom scales it up.
function tabCssPerDip(tab) {
  let scale = 1;
  if (tab.spoofOnLoad && data.spoof?.fullscreen !== false && focus?.computeScale) {
    scale = focus.computeScale(tab.id, getFullscreenResolution()) || 1;
  }
  let zoom = 1;
  try { zoom = tab.view.webContents.getZoomFactor() || 1; } catch {}
  return 1 / (scale * zoom);
}

// Shared-tab pointer tracking, driven by the tab's own native mouse events
// (before-mouse-event sees the mouseLeave Chromium forwards when the pointer
// exits the view). Polling screen.getCursorScreenPoint() does not work on
// Wayland: outside the app's windows it keeps returning the last in-window
// position, so leaving the tab was never noticed, and after a fullscreen
// toggle that stale point could pin the parked cursor in place.
function sharedCursorEnabled(tab) {
  return Boolean(tab && tab.spoofOnLoad && tab.url !== 'about:blank' && data.spoof?.screenshareCursor !== false);
}

function sendSharedCursorStuck(tab, stuck, mouse = null) {
  if (!sharedCursorEnabled(tab) || tab.view.webContents.isDestroyed()) return Promise.resolve(null);
  const cssPerDip = tabCssPerDip(tab);
  // before-mouse-event positions are view DIPs; the page works in CSS px.
  const coord = value => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * cssPerDip) : 'null');
  return tab.view.webContents.executeJavaScript(
    '(() => { try { return window.__prism_set_cursor_stuck?.(' + stuck + ', ' + coord(mouse?.x) + ', ' + coord(mouse?.y) + ', ' + JSON.stringify(currentSystemCursor()) + ', ' + cssPerDip + ') || null; } catch { return null; } })()'
  ).catch(() => null);
}

// While the pointer is outside the shared tab, the site is told it sits at the
// parked cursor: a trusted mouse move there keeps :hover and the reported
// pointer position on the fake cursor. It only reaches the renderer, so the
// OS pointer and the captured Chromium pointer are unaffected.
function moveSharedPageMouse(tab, cssPoint) {
  const wc = tab.view.webContents;
  if (!cssPoint || wc.isDestroyed() || tab.id !== sharedTabId || !tab.pointerOutside) return;
  const cssPerDip = tabCssPerDip(tab);
  const x = Math.round(cssPoint.x / cssPerDip);
  const y = Math.round(cssPoint.y / cssPerDip);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  tab.injectedMove = { x, y };
  try { wc.sendInputEvent({ type: 'mouseMove', x, y }); } catch {}
}

// Tells the shared page which pointer images and scale to use, and whether to
// draw the pointer itself. Chromium positions its captured pointer relative to
// the view, while under the fullscreen lock the captured surface is the larger
// emulated screen, so outside real fullscreen the captured pointer is
// misplaced. The page then hides the OS pointer (removing it from the capture)
// and draws one in the right place.
function pushSharedCursorConfig() {
  const tab = sharedTabId ? tabs.get(sharedTabId) : null;
  if (!tab || tab.view.webContents.isDestroyed() || !sharedCursorEnabled(tab)) return;
  let scale = 1;
  if (data.spoof?.fullscreen !== false && focus?.computeScale) scale = focus.computeScale(tab.id, getFullscreenResolution()) || 1;
  const config = { cursor: currentSystemCursor(), cssPerDip: tabCssPerDip(tab), live: scale < 0.999 };
  tab.view.webContents.executeJavaScript(
    // Also re-marks the page as shared: a document loaded during the share
    // (reload, navigation) starts without that flag.
    `try { window.__prism_tab_scale = ${scale}; if (window.__prism_tab_cast_active !== true) { window.__prism_tab_cast_active = true; window.dispatchEvent(new CustomEvent('__prism_tab_cast_change__', { detail: { active: true } })); } window.__prism_cast_cursor_update?.(${JSON.stringify(config)}); } catch {} void 0;`
  ).catch(() => {});
}

function trySharedOverlayReset(tab) {
  if (!tab.pendingOverlayReset || tab.id !== sharedTabId || !win || win.isDestroyed()) return;
  if (resetCaptureCursorOverlay(tab, {
    windowFocused: win.isFocused(),
    focusSpoofed: Boolean(tab.spoofOnLoad && data.spoof?.focusVisibility !== false)
  })) tab.pendingOverlayReset = false;
}

function onSharedTabMouse(event, tab, mouse) {
  if (!mouse || tab.id !== sharedTabId) return;
  // Our own move to the parked cursor is not the user re-entering.
  if (tab.injectedMove && mouse.type === 'mouseMove' && mouse.x === tab.injectedMove.x && mouse.y === tab.injectedMove.y) {
    tab.injectedMove = null;
    return;
  }
  const fakeCursor = sharedCursorEnabled(tab);
  if (mouse.type === 'mouseLeave') {
    // With the fake cursor active the site must never see the pointer leave:
    // the leave is not forwarded, so hover state and position stay put.
    if (fakeCursor) event?.preventDefault?.();
    if (tab.pointerOutside) return;
    tab.pointerOutside = true;
    tab.pendingOverlayReset = true;
    // Let Chromium finish dispatching the exit before touching the view.
    setImmediate(() => trySharedOverlayReset(tab));
    void sendSharedCursorStuck(tab, true, mouse).then(point => { if (fakeCursor) moveSharedPageMouse(tab, point); });
    return;
  }
  if (mouse.type === 'mouseUp' && tab.pendingOverlayReset) setImmediate(() => trySharedOverlayReset(tab));
  if (!tab.pointerOutside || mouse.type === 'mouseUp') return;
  // A drag that left the view keeps sending moves from outside it.
  const b = tab.view.getBounds();
  if (!(mouse.x >= 0 && mouse.y >= 0 && mouse.x < b.width && mouse.y < b.height)) return;
  tab.pointerOutside = false;
  tab.pendingOverlayReset = false;
  sendSharedCursorStuck(tab, false);
}

function resetSharedPointerState(tab) {
  if (!tab) return;
  tab.pointerOutside = false;
  tab.pendingOverlayReset = false;
  tab.injectedMove = null;
}


// Runs a small script in the page/frame that requested the current tab share,
// where the screencast crop transformer lives.
function runInCastRequester(script, timeoutMs = 0) {
  const code = `try { ${script} } catch {} void 0;`;
  let run = null;
  try {
    if (castRequestFrame && !castRequestFrame.isDestroyed?.()) run = castRequestFrame.executeJavaScript(code);
    else {
      const tab = castRequestTabId ? tabs.get(castRequestTabId) : null;
      if (tab && !tab.view.webContents.isDestroyed()) run = tab.view.webContents.executeJavaScript(code);
    }
  } catch {}
  const done = Promise.resolve(run).catch(() => {});
  return timeoutMs ? Promise.race([done, new Promise(r => setTimeout(r, timeoutMs))]) : done;
}

function broadcastTabScale(scale) {
  const scaleScript = `try { window.__prism_tab_scale = ${scale}; window.dispatchEvent(new CustomEvent('__prism_tab_scale_change__', { detail: { scale: ${scale} } })); } catch {} void 0;`;
  for (const tab of tabs.values()) {
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.executeJavaScript(scaleScript).catch(() => {});
    }
  }
  // An iframe requester has its own window; main-frame broadcasts miss it.
  if (castRequestFrame && !castRequestFrame.isDestroyed?.() && castRequestFrame.parent) {
    castRequestFrame.executeJavaScript(scaleScript).catch(() => {});
  }
}

function applyTabBounds(tab, bounds) {
  const fullscreenLocked = Boolean(tab.spoofOnLoad && data.spoof?.fullscreen !== false);
  const current = tab.view.getBounds();
  const sizeChanged = current.width !== bounds.width || current.height !== bounds.height;
  if (fullscreenLocked && tab.id === sharedTabId && (sizeChanged || tab.resizeRunning)) {
    tab.pendingBounds = bounds;
    void runSharedResize(tab, {
      // Safety expiry: the hold always ends, even if the release never arrives.
      hold: () => castRequestSpoofed ? runInCastRequester('window.__prism_tab_scale_hold_until = performance.now() + 1500;', 60) : Promise.resolve(),
      // The short tail covers frames already in flight.
      release: () => { if (castRequestSpoofed) void runInCastRequester('window.__prism_tab_scale_hold_until = performance.now() + 80;'); },
      isAlive: t => tabs.get(t.id) === t && !t.view.webContents.isDestroyed(),
      updateMetrics: id => focus.updateMetrics(id),
    });
    return;
  }
  tab.view.setBounds(bounds);
  if (fullscreenLocked) focus.updateMetrics(tab.id);
}


const focus = new FocusController({ getRules: () => data.rules,
  getTargetResolution: () => getFullscreenResolution(),
  getSystemCursor: () => currentSystemCursor(),
  getSharedTabId: () => sharedTabId,
  getViewBounds: id => {
    const tab = tabs.get(id);
    if (!tab || !tab.view) return { width: 0, height: 0 };
    return tab.view.getBounds();
  },
  onScaleApplied: (tabId, scale) => {
    if (tabId === sharedTabId) {
      const sharedTab = tabs.get(sharedTabId);
      const isSharedSpoofed = Boolean(sharedTab && sharedTab.spoofOnLoad && data.spoof?.fullscreen !== false);
      const effectiveScale = isSharedSpoofed ? scale : 1;
      if (lastBroadcastScale !== effectiveScale) {
        lastBroadcastScale = effectiveScale;
        broadcastTabScale(effectiveScale);
      }
      pushSharedCursorConfig();
    }
  },
  getSpoofOptions: () => data.spoof,
  getFrameSessions: id => monitor.getFrameSessions(id),
  onError: (error, id) => { const tab = tabs.get(id); if (tab) { tab.focusError = error.message; scheduleState(); } },
  onStatus: (status, id) => {
    const tab = tabs.get(id);
    if (tab) { tab.focusStatus = status; tab.focusError = status.error || ''; scheduleState(); }
    // A (re)installed page script starts without the share's cursor settings.
    if (id === sharedTabId && status.status === 'active') pushSharedCursorConfig();
  }
});
app.on('second-instance', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } });

function readState() {
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    data.rules = normalizeRules(saved.rules || []);
    data.bookmarks = (saved.bookmarks || []).filter(x => isWebURL(x.url)).slice(0, 500);
    data.history = (saved.history || []).filter(x => isWebURL(x.url)).slice(0, 1000);
    data.tabs = (saved.tabs || []).filter(x => x === 'about:blank' || isWebURL(x)).slice(0, 30);
    data.activeIndex = Math.max(0, Number(saved.activeIndex) || 0);
    try { data.general = normalizeGeneral(saved.general); } catch { /* Keep default general settings. */ }
    try { data.theme = normalizeTheme(saved.theme); } catch { /* Keep default theme settings. */ }
    try { data.shortcuts = normalizeShortcuts(saved.shortcuts); } catch { /* Keep default shortcuts. */ }
    try { data.search = normalizeSearch(saved.search); } catch { /* Keep defaults for invalid legacy preferences. */ }
    try { data.typing = normalizeTyping(saved.typing); } catch { /* Keep normal speed for invalid saved preferences. */ }
    try { data.spoof = normalizeSpoof(saved.spoof); } catch { /* Keep default spoof settings. */ }
    try { data.proxy = publicProxyConfig(normalizeProxy({ ...saved.proxy, username: '', password: '' })); } catch { /* Keep direct defaults for malformed settings. */ }
    try { data.adblock = normalizeAdblockSettings(saved.adblock || data.adblock); } catch { /* Keep default filter settings. */ }
  } catch (error) { if (error.code !== 'ENOENT') console.warn('Could not restore browser state:', error.message); }
}
function saveState() {
  clearTimeout(saveTimer);
  if (!closing) {
    data.tabs = [...tabs.values()].map(t => t.url);
    data.activeIndex = [...tabs.keys()].indexOf(activeTabId);
  }
  try {
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${stateFile}.tmp`, stateFile);
  } catch (error) { toast(`Could not save your profile: ${error.message}`); }
}
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveState, 350); }
function active() { return tabs.get(activeTabId); }
function tabState(t) {
  const wc = t.view.webContents;
  const focusStatus = !wc.isDestroyed() && (t.devtoolsRequested || wc.isDevToolsOpened())
    ? { status: 'suspended', error: 'Close Developer Tools to resume spoof mode.' }
    : t.focusStatus || { status: 'unavailable', error: 'Page controls are not connected. Retry to reconnect.' };
  return { id: t.id, url: t.url, title: t.title, loading: t.loading, error: t.error, favicon: t.favicon || '',
    canGoBack: !wc.isDestroyed() && wc.navigationHistory.canGoBack(), canGoForward: !wc.isDestroyed() && wc.navigationHistory.canGoForward(),
    zoom: wc.isDestroyed() ? 1 : wc.getZoomFactor(), focusStatus, focusError: t.focusError || '', inspectorError: t.inspectorError || '' };
}
function snapshot() {
  const active = tabs.get(activeTabId);
  const isFull = Boolean((win && !win.isDestroyed() && win.isFullScreen()) || active?.isHtmlFullScreen);
  return { tabs: [...tabs.values()].map(tabState), activeTabId, bookmarks: data.bookmarks, history: data.history,
    rules: data.rules, downloads: [...downloads.values()].map(({ item, ...entry }) => entry), profilePath: profile,
    networkPaused: monitor.paused, networkCount: monitor.entries.size,
    isFullscreen: isFull,
    general: data.general,
    theme: data.theme,
    shortcuts: data.shortcuts,
    search: data.search, searchEngines: SEARCH_ENGINES, typing: data.typing,
    spoof: { ...data.spoof },
    proxy: { ...data.proxy, ...proxy?.snapshot(), applying: proxyChangesInFlight > 0, hasCredentials: Boolean(proxy?.getConfig().username || proxy?.getConfig().password), ...(connectionError ? { error: connectionError } : {}) },
    adblock: adblock?.getState() || { ...data.adblock, ready: false, blockedCount: 0 } };
}
function getTabUserAgent(isSpoof) {
  if (!isSpoof) return browserSession.getUserAgent();
  const spoofOptions = data.spoof || {};
  const optOsPlatform = spoofOptions.osPlatform !== false;
  const optBrowserIdentity = spoofOptions.browserIdentity !== false;
  if (!optOsPlatform && !optBrowserIdentity) {
    return browserSession.getUserAgent();
  }
  const hostPlat = process.platform === 'win32' ? 'win64' : process.platform === 'darwin' ? 'macos64' : 'linux64';
  const targetPlat = optOsPlatform ? (spoofOptions.platform || 'win64') : hostPlat;
  const targetBrow = optBrowserIdentity ? (spoofOptions.browser || 'chrome') : 'chrome';
  const profile = getSpoofProfile(targetBrow, targetPlat);
  return profile.ua;
}

function checkTabSpoof(url) {
  if (!url || !isWebURL(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
    const rules = (Array.isArray(data.rules) ? data.rules : []).filter(r => r && r.focus === true && typeof r.host === 'string');
    return rules.some(r => {
      const ruleHost = r.host.toLowerCase().replace(/\.$/, '');
      return host === ruleHost || (r.includeSubdomains && host.endsWith(`.${ruleHost}`));
    });
  } catch { return false; }
}

function sendState() { clearTimeout(stateTimer); stateTimer = null; emit('state', snapshot()); }
function scheduleState() { if (!stateTimer) stateTimer = setTimeout(() => { stateTimer = null; sendState(); }, 100); }

function exitHtmlFullScreen() {
  for (const tab of tabs.values()) {
    tab.isHtmlFullScreen = false;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      tab.view.webContents.executeJavaScript(
        "try { if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); } else if (document.webkitFullscreenElement) { document.webkitExitFullscreen().catch(() => {}); } } catch {} void 0;"
      ).catch(() => {});
    }
  }
}

function updateFullscreenState() {
  const active = tabs.get(activeTabId);
  const isFull = Boolean((win && !win.isDestroyed() && win.isFullScreen()) || active?.isHtmlFullScreen);
  emit("fullscreen-change", isFull);
  layout();
  scheduleState();
  setTimeout(layout, 50);
  setTimeout(layout, 150);
  setTimeout(layout, 300);
  setTimeout(layout, 600);
}

let lastBroadcastScale = null;

function layout() {
  if (!win || win.isDestroyed()) return;
  const [width, height] = win.getContentSize();
  const active = tabs.get(activeTabId);
  const isWindowFull = win.isFullScreen();
  for (const tab of tabs.values()) {
    const isShared = (tab.id === sharedTabId);
    const show = viewport.visible && ((tab.id === activeTabId && tab.url !== 'about:blank' && !tab.error) || isShared);
    tab.view.setVisible(Boolean(show));
    if (show) {
      const isFull = (Boolean(tab.isHtmlFullScreen) || isWindowFull) && (tab.id === activeTabId);
      let bounds;
      if (isFull) {
        bounds = { x: 0, y: 0, width, height };
      } else {
        const availX = Math.max(0, Math.round(viewport.x));
        const availY = Math.max(0, Math.round(viewport.y));
        const maxAvailW = width > availX ? width - availX : Math.round(viewport.width);
        const maxAvailH = height > availY ? height - availY : Math.round(viewport.height);
        const availW = Math.max(0, Math.min(maxAvailW, Math.round(viewport.width)));
        const availH = Math.max(0, Math.min(maxAvailH, Math.round(viewport.height)));
        const shouldFitAspect = Boolean(tab.spoofOnLoad && data.spoof?.fullscreen !== false);
        if (shouldFitAspect) {
          const targetRes = getFullscreenResolution();
          const targetW = targetRes?.width || 1920;
          const targetH = targetRes?.height || 1080;
          const scale = Math.min(availW / targetW, availH / targetH);
          const fitW = Math.max(1, Math.round(targetW * scale));
          const fitH = Math.max(1, Math.round(targetH * scale));
          const offsetX = Math.round((availW - fitW) / 2);
          const offsetY = Math.round((availH - fitH) / 2);
          bounds = { x: availX + offsetX, y: availY + offsetY, width: fitW, height: fitH };
        } else {
          bounds = { x: availX, y: availY, width: availW, height: availH };
        }
      }
      applyTabBounds(tab, bounds);
    }
  }
  if (active && win.contentView.children.includes(active.view) && viewport.visible) {
    win.contentView.addChildView(active.view);
  }
  if (!viewport.visible && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.focus();
  }
  if (!sharedTabId) {
    lastBroadcastScale = null;
  }
}
function visit(tab) {
  if (!isWebURL(tab.url)) return;
  data.history = [{ url: tab.url, title: tab.title, visitedAt: new Date().toISOString() }, ...data.history.filter(h => h.url !== tab.url)].slice(0, 1000);
  scheduleSave();
}
async function instrument(tab) {
  if (tab.instrumenting) return tab.instrumenting;
  const pending = (async () => {
    try {
      // A disconnected debugger can leave a monitor entry behind. Reconnect it
      // before attaching page controls, rather than treating that entry as ready.
      if (!tab.view.webContents.debugger.isAttached()) monitor.detach(tab.id);
      await monitor.attach(tab.view.webContents, tab.id);
      await focus.attach(tab.view.webContents, tab.id);
      tab.inspectorError = '';
    } catch (error) {
      tab.inspectorError = error.message;
      tab.focusStatus = { status: 'error', error: error.message };
      tab.focusError = error.message;
      scheduleState();
    }
  })();
  tab.instrumenting = pending;
  try { await pending; } finally { if (tab.instrumenting === pending) tab.instrumenting = null; }
}
async function refreshPageTools(tab) {
  const wc = tab.view.webContents;
  if (wc.isDestroyed()) return;
  tab.spoofOnLoad = checkTabSpoof(tab.url);
  if (tab.spoofOnLoad && data.spoof?.fullscreen !== false) {
    await calibrateFullscreenResolution();
  }
  wc.setUserAgent(getTabUserAgent(tab.spoofOnLoad));
  if (tab.devtoolsRequested || wc.isDevToolsOpened()) {
    tab.focusStatus = { status: 'suspended', error: 'Close Developer Tools to resume spoof mode.' };
    scheduleState();
    return;
  }
  try {
    if (!focus.tabs.has(tab.id) || !wc.debugger.isAttached()) await instrument(tab);
    else await focus.refresh(tab.id);
  } catch (error) {
    tab.focusStatus = { status: 'error', error: error.message };
    tab.focusError = error.message;
    scheduleState();
  }
}
async function createTab(url = 'about:blank', activate = true) {
  if (tabs.size >= 30) throw new Error('Close a tab before opening another (30-tab limit).');
  if (activate) clipboardTyping.stop();
  const target = navigationURL(url, data.search);
  if (target !== 'about:blank' && connectionError) throw new Error(connectionError);
  if (target === 'about:blank' && activate) {
    // Move native keyboard focus before the async guest/CDP setup so early
    // typing after Ctrl+T is held by the shell's pending search field.
    win.webContents.focus();
    emit('shortcut', 'prepare-new-tab-search');
  }
  const id = randomUUID();
  const view = new WebContentsView({ webPreferences: {
    session: browserSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false, navigateOnDragDrop: false, spellcheck: true,
    backgroundThrottling: true
  } });
  const wc = view.webContents;
  const isSpoof = checkTabSpoof(target);
  wc.setUserAgent(getTabUserAgent(isSpoof));
  clipboardTyping.attach(wc);
  const tab = { id, view, url: 'about:blank', title: 'New tab', loading: false, error: '', favicon: '', spoofOnLoad: isSpoof, isHtmlFullScreen: false };
  tabs.set(id, tab);
  adblock?.attach(wc);
  favicons?.attach(wc, id);
  win.contentView.addChildView(view);
  view.setVisible(false);
  const update = () => { scheduleState(); scheduleSave(); };
  // Tracks held buttons so the capture-cursor reset never cancels a drag.
  wc.on('before-mouse-event', (event, mouse) => {
    // Spoof mode: the site never learns the pointer left the page. The leave
    // is not forwarded, so :hover and the last reported position stay put
    // (on the parked fake cursor while the tab is shared).
    if (mouse?.type === 'mouseLeave' && tab.spoofOnLoad && data.spoof?.focusVisibility !== false) event.preventDefault();
    onSharedTabMouse(event, tab, mouse);
    if (mouse?.type === 'mouseDown') tab.mouseButtonDown = true;
    else if (mouse?.type === 'mouseUp') tab.mouseButtonDown = false;
    else if (mouse?.type === 'mouseMove' || mouse?.type === 'mouseLeave') {
      tab.mouseButtonDown = Array.isArray(mouse.modifiers) && mouse.modifiers.some(m => /buttondown$/i.test(m));
    }
  });
  wc.on('did-start-loading', () => { tab.loading = true; update(); });
  wc.on('did-stop-loading', () => { tab.loading = false; update(); });
  wc.on('page-title-updated', (_event, title) => { tab.title = title || 'Untitled'; const visit = data.history.find(h => h.url === tab.url); if (visit) visit.title = tab.title; update(); });
  wc.on('did-navigate', (_event, next) => { tab.url = next; tab.error = ''; tab.isHtmlFullScreen = false; visit(tab); layout(); update(); });
  wc.on('did-navigate-in-page', (_event, next, mainFrame) => { if (mainFrame) { tab.url = next; visit(tab); update(); } });
  wc.on('enter-html-full-screen', () => {
    tab.isHtmlFullScreen = true;
    if (win && !win.isDestroyed() && !win.isFullScreen()) {
      win.setFullScreen(true);
    }
    updateFullscreenState();
  });
  wc.on('leave-html-full-screen', () => {
    tab.isHtmlFullScreen = false;
    if (win && !win.isDestroyed() && win.isFullScreen() && ![...tabs.values()].some(t => t.isHtmlFullScreen)) {
      exitHtmlFullScreen();
      win.setFullScreen(false);
    }
    updateFullscreenState();
  });
  wc.on('did-fail-load', (_event, code, description, failedURL, mainFrame) => {
    if (!mainFrame || code === -3) return;
    tab.url = failedURL || tab.url; tab.error = `${description} (${code})`; tab.loading = false; layout(); update();
  });
  wc.on('render-process-gone', (_event, details) => { tab.error = `Page stopped: ${details.reason}. Reload to try again.`; layout(); update(); });
  wc.on('will-navigate', (event, next) => { if (!isWebURL(next) && next !== 'about:blank') event.preventDefault(); });
  wc.on('will-frame-navigate', (event) => { if (!/^(https?:|about:|blob:)/i.test(event.url)) event.preventDefault(); });
  wc.on('will-attach-webview', event => event.preventDefault());
  wc.setWindowOpenHandler(({ url: next }) => {
    if (isWebURL(next)) void createTab(next).catch(error => toast(error.message));
    else toast('This link uses an unsupported address type.');
    return { action: 'deny' };
  });
  wc.on('found-in-page', (_event, result) => emit('find-result', result));
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase(), mod = input.control || input.meta;
    const fullscreenShortcut = data.shortcuts?.fullscreen || 'Ctrl+F';
    const isFullscreenTrigger = key === 'f11' || matchesShortcut(parseShortcut(fullscreenShortcut), input);
    if (isFullscreenTrigger) {
      event.preventDefault();
      const willBeFull = !win.isFullScreen();
      if (!willBeFull) exitHtmlFullScreen();
      win.setFullScreen(willBeFull);
      return;
    }
    if (key === 'escape' && win.isFullScreen()) {
      event.preventDefault();
      exitHtmlFullScreen();
      win.setFullScreen(false);
      return;
    }
    if (mod && ['l','t','w','r','+','=','-','0'].includes(key)) {
      event.preventDefault();
      if (key === 'l') { win.webContents.focus(); emit('shortcut', 'address'); }
      else if (key === 't') void createTab().catch(error => toast(error.message));
      else if (key === 'w') void closeTab(id);
      else if (key === 'r') wc.reload();
      else wc.setZoomFactor(key === '0' ? 1 : Math.min(3, Math.max(0.5, wc.getZoomFactor() + (key === '-' ? -0.1 : 0.1))));
      sendState();
    } else if (input.alt && ['arrowleft','arrowright'].includes(key)) {
      event.preventDefault();
      const h = wc.navigationHistory;
      if (key === 'arrowleft' && h.canGoBack()) h.goBack();
      if (key === 'arrowright' && h.canGoForward()) h.goForward();
    }
  });
  wc.on('context-menu', (_event, params) => {
    const template = [];
    if (isWebURL(params.linkURL)) template.push({ label: 'Open link in new tab', click: () => void createTab(params.linkURL).catch(e => toast(e.message)) });
    if (params.isEditable) template.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    else if (params.selectionText) template.push({ role: 'copy' });
    template.push({ type: 'separator' }, { label: 'Reload', click: () => wc.reload() });
    Menu.buildFromTemplate(template).popup({ window: win });
  });
  wc.on('devtools-opened', () => { tab.devtoolsRequested = true; sendState(); });
  wc.on('devtools-closed', () => { tab.devtoolsRequested = false; tab.focusStatus = { status: 'applying', error: '' }; sendState(); void instrument(tab); });
  // Give CDP a live target before setup, then install tools before real navigation.
  await wc.loadURL('about:blank');
  await instrument(tab);
  if (activate || !activeTabId) activeTabId = id;
  if (target !== 'about:blank') void navigate(tab, target);
  layout(); sendState(); scheduleSave();
  if (target === 'about:blank' && activate && activeTabId === id) {
    win.webContents.focus();
    emit('shortcut', { action: 'new-tab-search', tabId: id });
  }
  return id;
}
async function navigate(tab, value) {
  if (!tab) return;
  const url = navigationURL(value, data.search);
  if (url !== 'about:blank' && connectionError) { toast(connectionError); return; }
  // Publish a consistent URL/icon pair before loadURL emits its navigation
  // events. Otherwise the shell could cache the old icon under the new origin.
  const previousOrigin = isWebURL(tab.url) ? new URL(tab.url).origin : '';
  const nextOrigin = isWebURL(url) ? new URL(url).origin : '';
  if (previousOrigin !== nextOrigin || !nextOrigin) tab.favicon = '';
  tab.url = url; tab.error = ''; tab.title = url === 'about:blank' ? 'New tab' : new URL(url).hostname;
  tab.spoofOnLoad = checkTabSpoof(url);
  if (tab.spoofOnLoad && data.spoof?.fullscreen !== false) {
    await calibrateFullscreenResolution();
  }
  tab.view.webContents.setUserAgent(getTabUserAgent(tab.spoofOnLoad));
  layout(); sendState();
  try { await tab.view.webContents.loadURL(url); } catch (error) { if (error.code !== 'ERR_ABORTED') { tab.error ||= error.message; layout(); sendState(); } }
  scheduleSave();
}
async function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;
  if (clipboardTyping.run?.wc === tab.view.webContents) clipboardTyping.stop();
  await focus.detach(id);
  if (tabs.get(id) !== tab) return;
  monitor.detach(id);
  adblock?.detach(tab.view.webContents.id);
  favicons?.detach(id);
  win.contentView.removeChildView(tab.view);
  tab.view.webContents.close();
  const orderedIds = [...tabs.keys()], index = orderedIds.indexOf(id);
  tabs.delete(id);
  if (activeTabId === id) activeTabId = orderedIds[index + 1] || orderedIds[index - 1];
  if (win && !win.isDestroyed() && win.isFullScreen() && ![...tabs.values()].some(t => t.isHtmlFullScreen)) {
    win.setFullScreen(false);
  }
  if (!tabs.size && !closing) await createTab();
  layout(); sendState(); scheduleSave();
}
function reorderTab(id, beforeId) {
  if (typeof id !== 'string' || !id || (beforeId !== null && (typeof beforeId !== 'string' || !beforeId))) {
    throw new Error('Invalid tab order.');
  }
  // A tab can close while a drag is in progress. Validate both ends before
  // changing the Map so stale drops cannot remove or accidentally move a tab.
  if (!tabs.has(id) || (beforeId !== null && !tabs.has(beforeId)) || id === beforeId) return;
  const entries = [...tabs.entries()], previousIndex = entries.findIndex(([key]) => key === id);
  const [entry] = entries.splice(previousIndex, 1);
  const nextIndex = beforeId === null ? entries.length : entries.findIndex(([key]) => key === beforeId);
  if (previousIndex === nextIndex) return;
  entries.splice(nextIndex, 0, entry);
  tabs.clear();
  for (const [key, tab] of entries) tabs.set(key, tab);
  scheduleSave();
}
async function getFaviconDecoderContents() {
  if (faviconDecoderShutdown || !win || win.isDestroyed()) throw new Error('Favicon decoder unavailable.');
  if (faviconDecoderView && !faviconDecoderView.webContents.isDestroyed()) return faviconDecoderReady;
  const decoderSession = session.fromPartition(`prism-favicon-decoder-${randomUUID()}`, { cache: false });
  decoderSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(?:data:|about:)/i.test(details.url) }));
  decoderSession.setPermissionCheckHandler(() => false);
  decoderSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  decoderSession.on('will-download', event => event.preventDefault());
  // An unparented view provides a Chromium image decoder without creating a
  // hidden application window or sharing the website's session/CSP.
  const view = new WebContentsView({ webPreferences: {
    session: decoderSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false, navigateOnDragDrop: false,
    backgroundThrottling: false
  } });
  faviconDecoderView = view;
  view.setVisible(false);
  const wc = view.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', event => event.preventDefault());
  wc.on('will-frame-navigate', event => event.preventDefault());
  wc.on('will-attach-webview', event => event.preventDefault());
  const document = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:"><title>Prism favicon decoder</title>';
  faviconDecoderReady = wc.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(document)}`).then(() => {
    if (faviconDecoderShutdown || !win || win.isDestroyed() || wc.isDestroyed()) throw new Error('Favicon decoder closed.');
    return wc;
  }).catch(error => {
    if (faviconDecoderView === view) { faviconDecoderView = null; faviconDecoderReady = null; }
    if (!wc.isDestroyed()) wc.close();
    throw error;
  });
  return faviconDecoderReady;
}
function closeFaviconDecoder() {
  favicons?.cancelAll();
  const view = faviconDecoderView;
  faviconDecoderView = null; faviconDecoderReady = null;
  if (view && !view.webContents.isDestroyed()) view.webContents.close();
}

async function configureSession() {
  browserSession = session.fromPartition('persist:prism-default', { cache: true });

  browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = details.requestHeaders || {};
    const tab = [...tabs.values()].find(t => t.view.webContents.id === details.webContentsId);
    const shouldSpoof = tab ? Boolean(tab.spoofOnLoad) : checkTabSpoof(details.url);

    if (shouldSpoof) {
      const spoofOptions = data.spoof || {};
      const platKey = spoofOptions.osPlatform !== false ? (spoofOptions.platform || 'win64') : (process.platform === 'win32' ? 'win64' : process.platform === 'darwin' ? 'macos64' : 'linux64');
      const browKey = spoofOptions.browserIdentity !== false ? (spoofOptions.browser || 'chrome') : 'chrome';
      const profile = getSpoofProfile(browKey, platKey);

      for (const key of Object.keys(requestHeaders)) {
        if (typeof requestHeaders[key] === 'string' && (requestHeaders[key].includes('Electron/') || requestHeaders[key].includes('PrismBrowser/'))) {
          requestHeaders[key] = profile.ua;
        }
      }
      const uaKey = Object.keys(requestHeaders).find(k => k.toLowerCase() === 'user-agent') || 'User-Agent';
      requestHeaders[uaKey] = profile.ua;

      const chUaKey = Object.keys(requestHeaders).find(k => k.toLowerCase() === 'sec-ch-ua');
      const chFullKey = Object.keys(requestHeaders).find(k => k.toLowerCase() === 'sec-ch-ua-full-version-list');
      const chPlatformKey = Object.keys(requestHeaders).find(k => k.toLowerCase() === 'sec-ch-ua-platform');
      const chPlatformVersionKey = Object.keys(requestHeaders).find(k => k.toLowerCase() === 'sec-ch-ua-platform-version');

      if (profile.hasUad) {
        requestHeaders[chUaKey || 'sec-ch-ua'] = profile.chUa;
        requestHeaders[chFullKey || 'sec-ch-ua-full-version-list'] = profile.chFull;
        requestHeaders[chPlatformKey || 'sec-ch-ua-platform'] = '"' + profile.uadPlatform + '"';
        requestHeaders[chPlatformVersionKey || 'sec-ch-ua-platform-version'] = '"' + profile.platformVersion + '"';
      } else {
        if (chUaKey) delete requestHeaders[chUaKey];
        if (chFullKey) delete requestHeaders[chFullKey];
        if (chPlatformKey) delete requestHeaders[chPlatformKey];
        if (chPlatformVersionKey) delete requestHeaders[chPlatformVersionKey];
      }
    }
    callback({ requestHeaders });
  });
  proxy = new ProxyController({ session: browserSession });
  try { await proxy.apply(data.proxy); } catch (error) {
    connectionError = `Proxy setup failed. Open proxy settings before browsing. ${error.message}`;
    browserSession.enableNetworkEmulation({ offline: true });
  }
  adblock = new AdblockController({ settings: data.adblock, emit: () => scheduleState(), shouldBlockRequest: () => Boolean(connectionError || proxyChangesInFlight) });
  await adblock.initialize(browserSession);
  favicons = new FaviconController({ session: browserSession, decode: createImageDecoder(nativeImage, getFaviconDecoderContents),
    canFetch: () => !connectionError && !proxyChangesInFlight,
    onChange: (id, icon) => { const tab = tabs.get(id); if (tab) { tab.favicon = icon; scheduleState(); } } });
  browserSession.setPermissionCheckHandler((_wc, permission, origin) => {
    if (permission === 'display-capture' || permission === 'fullscreen' || permission === 'pointerLock') return true;
    return grants.has(`${origin}|${permission}`);
  });
  browserSession.setPermissionRequestHandler(async (wc, permission, callback, details) => {
    const tab = [...tabs.values()].find(t => t.view.webContents === wc);
    const requesting = details.requestingUrl || details.requestingOrigin || wc.getURL();
    const supported = ['media','geolocation','notifications','clipboard-read','fullscreen','pointerLock','display-capture'];
    if (!tab || !isWebURL(requesting) || !supported.includes(permission)) return callback(false);
    if (permission === 'display-capture' || permission === 'fullscreen' || permission === 'pointerLock') return callback(true);
    const origin = new URL(requesting).origin;
    if (grants.has(`${origin}|${permission}`)) return callback(true);
    try {
      const { response } = await dialog.showMessageBox(win, { type: 'question', title: 'Site permission', message: `${origin} wants ${permission} access.`, detail: 'Allow access for this browser session?', buttons: ['Block', 'Allow'], defaultId: 0, cancelId: 0, noLink: true });
      if (response === 1) grants.add(`${origin}|${permission}`);
      callback(response === 1);
    } catch { callback(false); }
  });
  browserSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (!win || win.isDestroyed() || closing) return callback(null);

      if (pendingScreenshare) {
        pendingScreenshare.callback(null);
        pendingScreenshare = null;
      }
      sharedTabId = null;
      viewport.visible = false;
      layout();
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.focus();
      }

      let rawScreens = [];
      try {
        rawScreens = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 320, height: 180 } });
      } catch (err) {
        console.error('Failed to get screen sources:', err);
      }

      const screens = rawScreens.map(s => ({
        id: s.id,
        name: s.name || 'Entire screen',
        thumbnail: s.thumbnail ? s.thumbnail.toDataURL() : ''
      }));

      const availableTabs = [...tabs.values()].filter(t => !t.view.webContents.isDestroyed() && t.view.webContents.mainFrame);
      const tabItems = availableTabs.map(t => ({
        id: t.id,
        title: t.title || 'Untitled',
        url: t.url || 'about:blank',
        favicon: t.favicon || '',
        isActive: t.id === activeTabId
      }));

      if (!screens.length && !availableTabs.length) {
        return callback(null);
      }

      const requestingOrigin = request.securityOrigin || '';
      const requestingFrame = request.frame;
      // WebFrameMain has no webContents property; resolve the owning tab.
      let requestingContents = null;
      try { requestingContents = requestingFrame ? webContents.fromFrame(requestingFrame) : null; } catch {}
      const requestingTab = [...tabs.values()].find(t =>
        requestingContents && t.view && !t.view.webContents.isDestroyed() && t.view.webContents.id === requestingContents.id
      );
      const isSpoofActive = requestingTab ? Boolean(requestingTab.spoofOnLoad) : checkTabSpoof(requestingOrigin);
      const requestId = randomUUID();

      const selectionPromise = new Promise(resolve => {
        pendingScreenshare = { requestId, resolve, callback };
      });

      win.webContents.send('prism:screenshare-request', {
        requestId,
        requestingOrigin,
        audioRequested: Boolean(request.audioRequested),
        spoofActive: isSpoofActive,
        screens,
        tabs: tabItems
      });

      let selection;
      try {
        selection = await selectionPromise;
      } finally {
        viewport.visible = true;
        layout();
      }
      if (!selection) {
        sharedTabId = null;
        viewport.visible = true;
        layout();
        return callback(null);
      }
      const streams = handleDisplayMediaSelection(selection, screens, availableTabs, request, win, viewport);

      if (streams) {
        let targetSurface = null;
        if (isSpoofActive && selection?.reportAs) {
          targetSurface = (selection.reportAs === 'screen') ? 'monitor' : 'browser';
        } else if (!isSpoofActive && selection) {
          targetSurface = (selection.type === 'screen') ? 'monitor' : 'browser';
        }
        if (targetSurface) {
          const code = `window.__prism_report_display_surface = ${JSON.stringify(targetSurface)}; void 0;`;
          if (requestingFrame && typeof requestingFrame.executeJavaScript === 'function' && !requestingFrame.isDestroyed?.()) {
            await requestingFrame.executeJavaScript(code).catch(() => {});
          } else if (requestingTab?.view?.webContents && !requestingTab.view.webContents.isDestroyed()) {
            await requestingTab.view.webContents.executeJavaScript(code).catch(() => {});
          }
        }

        if (selection.type === 'tab') {
          sharedTabId = selection.id;
          castRequestFrame = requestingFrame || null;
          castRequestTabId = requestingTab?.id ?? null;
          castRequestSpoofed = Boolean(isSpoofActive);
          // Pick up cursor theme/size changes made since the last share.
          currentSystemCursor(true);
          layout();
          const chosen = availableTabs.find(t => t.id === selection.id);
          resetSharedPointerState(chosen);
          const isChosenSpoofed = Boolean(chosen && chosen.spoofOnLoad && data.spoof?.fullscreen !== false);
          if (isChosenSpoofed && focus && typeof focus.updateMetrics === 'function') {
            focus.updateMetrics(selection.id);
          }
          const targetRes = getFullscreenResolution();
          const tabScale = (isChosenSpoofed && focus && typeof focus.computeScale === 'function') ? focus.computeScale(selection.id, targetRes) : 1;
          const scaleCode = `try { window.__prism_tab_scale = ${tabScale}; window.dispatchEvent(new CustomEvent('__prism_tab_scale_change__', { detail: { scale: ${tabScale} } })); } catch {} void 0;`;
          if (requestingFrame && typeof requestingFrame.executeJavaScript === 'function' && !requestingFrame.isDestroyed?.()) {
            await requestingFrame.executeJavaScript(scaleCode).catch(() => {});
          } else if (requestingTab?.view?.webContents && !requestingTab.view.webContents.isDestroyed()) {
            await requestingTab.view.webContents.executeJavaScript(scaleCode).catch(() => {});
          }
          const setCastState = (active) => {
            const script = `try { window.__prism_tab_cast_active = ${active}; window.dispatchEvent(new CustomEvent('__prism_tab_cast_change__', { detail: { active: ${active} } })); } catch {} void 0;`;
            if (chosen && !chosen.view.webContents.isDestroyed()) {
              chosen.view.webContents.executeJavaScript(script).catch(() => {});
            }
            if (requestingTab && requestingTab !== chosen && !requestingTab.view.webContents.isDestroyed()) {
              requestingTab.view.webContents.executeJavaScript(script).catch(() => {});
            }
          };
          setCastState(true);
          pushSharedCursorConfig();
          const disposers = [];
          const listen = (wc, name, handler) => {
            wc.on(name, handler);
            disposers.push(() => { if (!wc.isDestroyed()) wc.removeListener(name, handler); });
          };
          const cleanup = () => {
            for (const dispose of disposers.splice(0)) dispose();
            if (sharedTabId === selection.id) {
              const endedSharedId = sharedTabId;
              sharedTabId = null;
              resetSharedPointerState(tabs.get(endedSharedId));
              setCastState(false);
              const resetScript = `try { window.__prism_tab_scale = 1; window.__prism_tab_cast_active = false; window.dispatchEvent(new CustomEvent('__prism_tab_scale_change__', { detail: { scale: 1 } })); window.dispatchEvent(new CustomEvent('__prism_tab_cast_change__', { detail: { active: false } })); } catch {} void 0;`;
              for (const tab of tabs.values()) {
                if (tab.view && !tab.view.webContents.isDestroyed()) {
                  tab.view.webContents.executeJavaScript(resetScript).catch(() => {});
                }
              }
              if (castRequestSpoofed) void runInCastRequester('window.__prism_tab_scale_hold_until = 0;');
              castRequestFrame = null;
              castRequestTabId = null;
              castRequestSpoofed = false;
              layout();
              const endedTab = tabs.get(endedSharedId);
              if (endedTab?.spoofOnLoad && data.spoof?.fullscreen !== false && focus && typeof focus.updateMetrics === 'function') {
                focus.updateMetrics(endedSharedId);
              }
            }
          };
          // A tab capture follows the shared tab across its own navigations, so
          // only its destruction ends the share. Previously any navigation
          // event, including iframe and same-document ones, dropped the share
          // state while the stream kept running.
          if (chosen && !chosen.view.webContents.isDestroyed()) {
            listen(chosen.view.webContents, 'destroyed', cleanup);
          }
          if (requestingTab && !requestingTab.view.webContents.isDestroyed()) {
            const requesterWc = requestingTab.view.webContents;
            listen(requesterWc, 'destroyed', cleanup);
            // Only a new top-level document in the requester ends its stream.
            listen(requesterWc, 'did-start-navigation', details => {
              if (details?.isMainFrame && !details?.isSameDocument) cleanup();
            });
            listen(requesterWc, 'console-message', (details, _lvl, msg) => {
              if ((details?.message ?? msg) === '__prism_screenshare_ended__') cleanup();
            });
          }
          toast(`Sharing tab "${chosen?.title || 'Tab'}" with ${requestingOrigin || 'site'}.`);
        } else if (selection.type === 'screen') {
          sharedTabId = null;
          const resetCode = `try { window.__prism_tab_scale = 1; window.dispatchEvent(new CustomEvent('__prism_tab_scale_change__', { detail: { scale: 1 } })); } catch {} void 0;`;
          if (requestingFrame && typeof requestingFrame.executeJavaScript === 'function' && !requestingFrame.isDestroyed?.()) {
            await requestingFrame.executeJavaScript(resetCode).catch(() => {});
          } else if (requestingTab?.view?.webContents && !requestingTab.view.webContents.isDestroyed()) {
            await requestingTab.view.webContents.executeJavaScript(resetCode).catch(() => {});
          }
          layout();
          const chosenScreen = screens.find(s => s.id === selection.id) || screens[0];
          toast(`Sharing screen "${chosenScreen?.name || 'Screen'}" with ${requestingOrigin || 'site'}.`);
        }
        callback(streams);
      } else {
        sharedTabId = null;
        layout();
        callback(null);
      }
    } catch (err) {
      console.error('Screenshare handler error:', err);
      if (pendingScreenshare) {
        pendingScreenshare = null;
      }
      viewport.visible = true;
      layout();
      callback(null);
    }
  });
  browserSession.on('will-download', (_event, item) => {
    const id = randomUUID();
    const entry = { id, item, name: item.getFilename(), receivedBytes: 0, totalBytes: item.getTotalBytes(), state: 'progressing', path: '' };
    downloads.set(id, entry);
    item.on('updated', (_e, state) => { entry.state = state; entry.receivedBytes = item.getReceivedBytes(); entry.totalBytes = item.getTotalBytes(); scheduleState(); });
    item.once('done', (_e, state) => { entry.state = state; entry.path = item.getSavePath(); entry.receivedBytes = item.getReceivedBytes(); entry.item = null; sendState(); });
    sendState();
  });
}

function cookieExportFilename(host) {
  const safe = String(host || 'all').replace(/[^a-z\d.-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'all';
  return `prism-cookies-${safe}.json`;
}

async function exportCookies(host = '') {
  const siteHost = host ? normalizeHost(host) : '';
  const all = await browserSession.cookies.get({});
  const cookies = siteHost
    ? all.filter(cookie => cookieDomainInScope(cookie.domain || siteHost, siteHost))
    : all;
  const payload = makeCookieExport(cookies, siteHost ? { host: siteHost } : {});
  const result = await dialog.showSaveDialog(win, {
    title: siteHost ? `Export cookies for ${siteHost}` : 'Export all cookies',
    defaultPath: path.join(profile, cookieExportFilename(siteHost)),
    filters: [{ name: 'Prism cookie export', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true, count: 0 };
  await fs.promises.writeFile(result.filePath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  await fs.promises.chmod(result.filePath, 0o600).catch(() => {});
  toast(`Exported ${payload.cookies.length} ${payload.cookies.length === 1 ? 'cookie' : 'cookies'}${siteHost ? ` for ${siteHost}` : ''}.`);
  return { ok: true, count: payload.cookies.length, scope: payload.scope, host: payload.host || '' };
}

async function importCookies(host = '') {
  const siteHost = host ? normalizeHost(host) : '';
  const result = await dialog.showOpenDialog(win, {
    title: siteHost ? `Import cookies for ${siteHost}` : 'Import cookies',
    properties: ['openFile'],
    filters: [{ name: 'Prism cookie export', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths?.[0]) return { ok: false, canceled: true, imported: 0, failed: 0 };
  const filename = result.filePaths[0];
  const stat = await fs.promises.stat(filename);
  if (stat.size > MAX_FILE_BYTES) throw new Error('Cookie export is too large.');
  const parsed = parseCookieExportText(await fs.promises.readFile(filename, 'utf8'));
  if (siteHost && parsed.host && !cookieDomainInScope(parsed.host, siteHost) && !cookieDomainInScope(siteHost, parsed.host)) {
    throw new Error(`This cookie export is for ${parsed.host}, not ${siteHost}.`);
  }
  const cookies = siteHost
    ? parsed.cookies.filter(cookie => cookieDomainInScope(cookie.domain || siteHost, siteHost))
    : parsed.cookies;
  let imported = 0;
  let failed = 0;
  for (const cookie of cookies) {
    try {
      await browserSession.cookies.set(cookieSetDetails(cookie));
      imported++;
    } catch (error) {
      failed++;
      console.warn(`Could not import cookie ${cookie.name}:`, error.message);
    }
  }
  await browserSession.cookies.flushStore();
  const summary = `${imported} ${imported === 1 ? 'cookie' : 'cookies'} imported${failed ? `, ${failed} skipped` : ''}${siteHost ? ` for ${siteHost}` : ''}.`;
  toast(summary);
  return { ok: failed === 0, imported, failed, scope: parsed.scope, host: siteHost || parsed.host || '' };
}

async function action(name, payload = {}) {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid request.');
  const tab = active(), wc = tab?.view.webContents;
  switch (name) {
    case 'get-state': return snapshot();
    case 'general-save': data.general = normalizeGeneral(payload.general); saveState(); break;
    case 'theme-save': data.theme = normalizeTheme(payload.theme); saveState(); break;
    case 'shortcuts-save': data.shortcuts = normalizeShortcuts(payload.shortcuts); saveState(); break;
    case 'search-save': data.search = normalizeSearch(payload.search); saveState(); break;
    case 'typing-save': data.typing = normalizeTyping(payload.typing); saveState(); break;
    case 'spoof-save': {
      data.spoof = normalizeSpoof(payload.spoof);
      saveState();
      const hasSpoof = [...tabs.values()].some(t => checkTabSpoof(t.url));
      if (hasSpoof && data.spoof?.fullscreen !== false) {
        await calibrateFullscreenResolution();
      }
      const updates = [];
      for (const t of tabs.values()) {
        const isSpoofed = checkTabSpoof(t.url);
        t.spoofOnLoad = isSpoofed;
        const wc = t.view?.webContents;
        if (wc && !wc.isDestroyed()) {
          wc.setUserAgent(getTabUserAgent(isSpoofed));
          if (isSpoofed) {
            updates.push((async () => {
              try {
                await refreshPageTools(t);
                t.error = '';
                wc.reload();
              } catch (e) {
                console.warn('Could not refresh/reload spoofed tab:', e.message);
              }
            })());
          } else {
            updates.push(refreshPageTools(t));
          }
        }
      }
      await Promise.allSettled(updates);
      layout();
      sendState();
      break;
    }
    case 'proxy-save': {
      proxyChangesInFlight++;
      favicons?.cancelAll();
      try {
        // Suspend the session while pooled connections and authentication are replaced.
        // Keep it offline after a failed rollback until a successful explicit save.
        browserSession.enableNetworkEmulation({ offline: true });
        sendState();
        await proxy.apply(payload.proxy);
        data.proxy = publicProxyConfig(proxy.getConfig()); connectionError = ''; saveState();
      } catch (error) {
        if (proxy.snapshot().error?.includes('Restart')) {
          connectionError = proxy.snapshot().error;
          for (const t of tabs.values()) t.view.webContents.stop();
          for (const entry of downloads.values()) entry.item?.cancel();
        }
        sendState(); throw error;
      } finally {
        proxyChangesInFlight--;
        if (!connectionError && !proxyChangesInFlight) browserSession.disableNetworkEmulation();
        scheduleState();
      }
      toast(data.proxy.enabled ? 'Proxy settings applied. Reload open pages to reconnect.' : 'Proxy disabled. New connections are direct.'); break;
    }
    case 'adblock-save': await adblock.apply(payload.adblock); data.adblock = normalizeAdblockSettings(payload.adblock); saveState(); break;
    case 'tab-new': await createTab(payload.url); break;
    case 'tab-close': await closeTab(payload.id); break;
    case 'tab-activate': if (tabs.has(payload.id)) { clipboardTyping.stop(); activeTabId = payload.id; layout(); scheduleSave(); } break;
    case 'tab-reorder': reorderTab(payload.id, payload.beforeId); break;
    case 'navigate': { const url = navigationURL(payload.url, data.search); if (url !== 'about:blank' && connectionError) throw new Error(connectionError); void navigate(tab, url); break; }
    case 'back': if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break;
    case 'forward': if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break;
    case 'reload': if (tab) { tab.error = ''; layout(); wc.reload(); } break;
    case 'stop': wc?.stop(); break;
    case 'viewport': {
      if (!['x','y','width','height'].every(k => Number.isFinite(payload[k]) && payload[k] >= 0 && payload[k] <= 20000)) throw new Error('Invalid viewport.');
      viewport = { ...payload, visible: payload.visible !== false }; layout(); return { ok: true };
    }
    case 'bookmark-toggle':
      if (tab && isWebURL(tab.url)) { const exists = data.bookmarks.some(b => b.url === tab.url); data.bookmarks = exists ? data.bookmarks.filter(b => b.url !== tab.url) : [...data.bookmarks, { url: tab.url, title: tab.title }].slice(-500); scheduleSave(); }
      break;
    case 'history-clear': data.history = []; scheduleSave(); break;
    case 'rules-save': {
      data.rules = normalizeRules(payload.rules); saveState();
      const hasSpoof = [...tabs.values()].some(t => checkTabSpoof(t.url));
      if (hasSpoof && data.spoof?.fullscreen !== false) {
        await calibrateFullscreenResolution();
      }
      const updates = new Map();
      for (const candidate of tabs.values()) {
        candidate.focusStatus = { status: 'applying', error: '' };
        updates.set(candidate.id, refreshPageTools(candidate));
      }
      // Show the saved preference immediately. An unrelated blocked/background
      // renderer must not hold the active tab's toolbar request open.
      sendState();
      await updates.get(tab?.id);
      layout();
      break;
    }
    case 'focus-retry': {
      const requested = payload.id ? tabs.get(payload.id) : tab;
      if (!requested) throw new Error('This tab is no longer open.');
      if (!isWebURL(requested.url)) throw new Error('Open a website before retrying its page controls.');
      requested.focusStatus = { status: 'applying', error: '' }; sendState();
      await refreshPageTools(requested);
      break;
    }
    case 'network-list': return monitor.getEntries();
    case 'network-detail': return monitor.getEntry(payload.id);
    case 'network-clear': monitor.clear(); break;
    case 'network-pause': monitor.setPaused(payload.paused); break;
    case 'network-export': {
      const { canceled, filePath } = await dialog.showSaveDialog(win, { title: 'Export captured traffic', defaultPath: path.join(profile, `prism-network-${Date.now()}.har`), filters: [{ name: 'HTTP Archive', extensions: ['har'] }] });
      if (!canceled && filePath) { await fs.promises.writeFile(filePath, JSON.stringify(monitor.exportHAR(), null, 2), { mode: 0o600 }); toast('Network capture exported.'); }
      return { ok: !canceled };
    }
    case 'cookies-list': return browserSession.cookies.get(payload.url && isWebURL(payload.url) ? { url: payload.url } : {});
    case 'cookies-export': return exportCookies(payload.host || '');
    case 'cookies-import': return importCookies(payload.host || '');
    case 'site-data-clear': {
      const host = normalizeHost(payload.host);
      const cookies = await browserSession.cookies.get({ domain: host });
      for (const cookie of cookies) {
        const domain = cookie.domain.replace(/^\./, '');
        if (domain === host) await browserSession.cookies.remove(`${cookie.secure ? 'https' : 'http'}://${domain}${cookie.path}`, cookie.name);
      }
      const origins = new Set([`https://${host}`, `http://${host}`]);
      for (const t of tabs.values()) if (isWebURL(t.url) && new URL(t.url).hostname === host) origins.add(new URL(t.url).origin);
      for (const origin of origins) await browserSession.clearStorageData({ origin, storages: ['filesystem','indexdb','localstorage','serviceworkers','cachestorage'] });
      await browserSession.cookies.flushStore(); toast(`Stored data cleared for ${host}.`); break;
    }
    case 'downloads-list': return snapshot().downloads;
    case 'download-cancel': downloads.get(payload.id)?.item?.cancel(); break;
    case 'download-show': { const entry = downloads.get(payload.id); if (entry?.path && entry.state === 'completed') shell.showItemInFolder(entry.path); break; }
    case 'find': if (wc && typeof payload.text === 'string' && payload.text.trim()) return wc.findInPage(payload.text.slice(0, 1000), { forward: payload.forward !== false, findNext: true }); wc?.stopFindInPage('clearSelection'); return { ok: true };
    case 'find-stop': wc?.stopFindInPage('clearSelection'); break;
    case 'zoom': if (wc) { wc.setZoomFactor(Math.max(0.5, Math.min(3, wc.getZoomFactor() + (Number(payload.delta) || 0)))); if (tab?.id === sharedTabId) pushSharedCursorConfig(); } break;
    case 'devtools': if (wc) {
      tab.devtoolsRequested = true; sendState();
      await focus.detach(tab.id); monitor.detach(tab.id);
      if (wc.debugger.isAttached()) wc.debugger.detach();
      emit('network-status', { tabId: tab.id, attached: false, reason: 'Full Developer Tools is open.' });
      try { wc.openDevTools({ mode: 'detach' }); }
      catch (error) { tab.devtoolsRequested = false; await instrument(tab); throw error; }
      toast('Capture and focus controls resume when Developer Tools closes.');
    } break;
    case 'window-minimize': win.minimize(); break;
    case 'window-maximize': win.isMaximized() ? win.unmaximize() : win.maximize(); break;
    case 'window-fullscreen-toggle': {
      if (win && !win.isDestroyed()) {
        const willBeFull = !win.isFullScreen();
        if (!willBeFull) exitHtmlFullScreen();
        win.setFullScreen(willBeFull);
        return { ok: true, isFullScreen: win.isFullScreen() };
      }
      return { ok: false };
    }
    case 'window-fullscreen-exit': {
      if (win && !win.isDestroyed()) {
        if (win.isFullScreen()) {
          exitHtmlFullScreen();
          win.setFullScreen(false);
        }
        return { ok: true, isFullScreen: win.isFullScreen() };
      }
      return { ok: false };
    }
    case 'screenshare-select': {
      if (pendingScreenshare && pendingScreenshare.requestId === payload?.requestId) {
        const resolve = pendingScreenshare.resolve;
        pendingScreenshare = null;
        resolve(payload?.selection || null);
      }
      return { ok: true };
    }
    case 'window-close': win.close(); return { ok: true };
    default: throw new Error('Unsupported browser action.');
  }
  sendState();
  return snapshot();
}

async function createWindow() {
  closing = false;
  win = new BrowserWindow({ width: 1440, height: 940, minWidth: 1000, minHeight: 680, backgroundColor: '#111318', frame: false, title: 'Prism Browser', icon: path.join(__dirname, '../build/icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false } });
  win.webContents.on('will-navigate', event => event.preventDefault());
  clipboardTyping.attach(win.webContents);
  win.on('blur', () => clipboardTyping.stop());
  win.on('close', () => clipboardTyping.stop());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('resize', layout);
  win.on('enter-full-screen', () => {
    const active = tabs.get(activeTabId);
    if (active) active.isHtmlFullScreen = true;
    updateFullscreenState();
  });
  win.on('enter-html-full-screen', () => {
    const active = tabs.get(activeTabId);
    if (active) active.isHtmlFullScreen = true;
    updateFullscreenState();
  });
  win.on('leave-full-screen', () => {
    exitHtmlFullScreen();
    updateFullscreenState();
  });
  win.on('leave-html-full-screen', () => {
    exitHtmlFullScreen();
    updateFullscreenState();
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase(), mod = input.control || input.meta;
    const fullscreenShortcut = data.shortcuts?.fullscreen || 'Ctrl+F';
    const isFullscreenTrigger = key === 'f11' || matchesShortcut(parseShortcut(fullscreenShortcut), input);
    if (isFullscreenTrigger) {
      event.preventDefault();
      const willBeFull = !win.isFullScreen();
      if (!willBeFull) exitHtmlFullScreen();
      win.setFullScreen(willBeFull);
      return;
    }
    if (key === 'escape' && win.isFullScreen()) {
      event.preventDefault();
      exitHtmlFullScreen();
      win.setFullScreen(false);
      return;
    }
  });
  win.on('close', () => { saveState(); closing = true; clearTimeout(saveTimer); });
  win.on('closed', () => { if (pendingScreenshare) { pendingScreenshare.callback(null); pendingScreenshare = null; } sharedTabId = null; closeFaviconDecoder(); for (const tab of tabs.values()) { monitor.detach(tab.id); adblock?.detach(tab.view.webContents.id); void focus.detach(tab.id); if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close(); } tabs.clear(); win = null; });
  await win.loadFile(shellFile);
  const shouldRestore = data.general?.restoreTabs !== false;
  const restore = !connectionError && shouldRestore && data.tabs.length ? [...data.tabs] : ['about:blank'];
  const selected = shouldRestore ? data.activeIndex : 0;
  for (const url of restore) await createTab(url, false);
  activeTabId = [...tabs.keys()][Math.min(selected, tabs.size - 1)];
  layout(); sendState();
}

ipcMain.handle('prism:action', (event, name, payload) => {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== pathToFileURL(shellFile).href) throw new Error('Untrusted browser request.');
  return action(name, payload);
});

app.on('web-contents-created', (_event, contents) => {
  contents.on('enter-html-full-screen', () => {
    const active = tabs.get(activeTabId);
    if (active) active.isHtmlFullScreen = true;
    if (win && !win.isDestroyed() && !win.isFullScreen()) win.setFullScreen(true);
    updateFullscreenState();
  });
  contents.on('leave-html-full-screen', () => {
    const active = tabs.get(activeTabId);
    if (active) active.isHtmlFullScreen = false;
    if (win && !win.isDestroyed() && win.isFullScreen() && ![...tabs.values()].some(t => t.isHtmlFullScreen)) {
      exitHtmlFullScreen();
      win.setFullScreen(false);
    }
    updateFullscreenState();
  });
});
app.whenReady().then(async () => {
  readState(); await configureSession(); Menu.setApplicationMenu(null); await createWindow();
  app.on('activate', () => { if (!win) void createWindow(); });
}).catch(error => { console.error(error); app.quit(); });
app.on('login', (event, wc, details, authInfo, callback) => {
  if (wc?.session === browserSession && proxy?.handleLogin(event, authInfo, callback, details)) sendState();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', event => {
  faviconDecoderShutdown = true;
  closeFaviconDecoder();
  if (flushed || !browserSession) return;
  event.preventDefault();
  browserSession.cookies.flushStore().catch(() => {}).finally(() => { browserSession.flushStorageData(); flushed = true; app.quit(); });
});
