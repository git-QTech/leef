import { app, BrowserWindow, session, ipcMain, Menu, MenuItem, clipboard, nativeImage, shell, webContents, screen, nativeTheme } from 'electron';
// webContents is explicitly imported for fromId lookups (v0.5.0)

// Force light mode across the entire app and all webviews
// since Leef Browser currently only has a light theme UI.
nativeTheme.themeSource = 'light';

import updater from 'electron-updater';
const { autoUpdater } = updater;

import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { ElectronBlocker } from '@ghostery/adblocker-electron';
import fetch from 'cross-fetch';
import { exec, execSync, spawn } from 'child_process';
import https from 'https';

// Prevent EPIPE crashes when stdout/stderr streams are closed (e.g. GUI launchers on Linux)
if (process.stdout) {
  process.stdout.on('error', (err) => {
    if (err.code === 'EPIPE') return;
  });
}
if (process.stderr) {
  process.stderr.on('error', (err) => {
    if (err.code === 'EPIPE') return;
  });
}

// SET IDENTITY AS EARLY AS POSSIBLE (Critical for Windows Taskbar)
app.name = 'Leef Browser';
app.setName('Leef Browser'); // Reinforce name for jump lists
if (process.platform === 'win32') {
  app.setAppUserModelId('com.quinn.leefbrowser');
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── TZDATA 2026 PERMANENT-OFFSET ALIGNMENT ────────────────────────────────
// Electron 41 bundles ICU tzdata from early 2026 (prior to tzdata 2026b–2026f),
// before British Columbia, Alberta, Northwest Territories, Manitoba, NW Ontario,
// Cuba, and Morocco/Western Sahara discontinued or altered their 2026 DST shifts.
function resolveTzData2026Zone(tz, nowMs = Date.now()) {
  if (!tz || typeof tz !== 'string') return tz;
  const trimmed = tz.trim();
  // British Columbia (tzdata 2026b): permanent UTC-07:00 after 2026-03-08
  if ((trimmed === 'America/Vancouver' || trimmed === 'Canada/Pacific') && nowMs >= Date.UTC(2026, 2, 8, 10, 0, 0)) {
    return 'America/Dawson_Creek';
  }
  // Alberta & Northwest Territories (tzdata 2026c / 2026d): permanent UTC-06:00 after 2026-03-08
  if ((trimmed === 'America/Edmonton' || trimmed === 'America/Yellowknife' || trimmed === 'Canada/Mountain' || trimmed === 'America/Inuvik') && nowMs >= Date.UTC(2026, 2, 8, 9, 0, 0)) {
    return 'America/Regina';
  }
  // Manitoba & Northwestern Ontario (tzdata 2026e / 2026f): permanent UTC-05:00 after 2026-03-08
  if ((trimmed === 'America/Winnipeg' || trimmed === 'America/Rainy_River' || trimmed === 'Canada/Central') && nowMs >= Date.UTC(2026, 2, 8, 8, 0, 0)) {
    return 'America/Coral_Harbour';
  }
  // Cuba (tzdata 2026f): cancelled 2026-11-01 fall-back, stays on UTC-04:00 until 2027-11-07
  if ((trimmed === 'America/Havana' || trimmed === 'Cuba') && nowMs >= Date.UTC(2026, 2, 8, 5, 0, 0) && nowMs < Date.UTC(2027, 10, 7, 4, 0, 0)) {
    return 'America/Puerto_Rico';
  }
  // Morocco & Western Sahara (tzdata 2026c): permanent UTC+00:00 from 2026-09-20
  if ((trimmed === 'Africa/Casablanca' || trimmed === 'Africa/El_Aaiun') && nowMs >= Date.UTC(2026, 8, 20, 1, 0, 0)) {
    return 'UTC';
  }
  return trimmed;
}

try {
  const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const alignedTz = resolveTzData2026Zone(hostTz);
  if (alignedTz && alignedTz !== hostTz) {
    process.env.TZ = alignedTz;
  }
} catch (e) { }

// ─── WIDEVINE CDM AUTO-DETECTION ───────────────────────────────────────────
// Must be set before app.whenReady() for the switch to take effect.
// Searches Edge and Chrome installations for the CDM DLL and its version.
function findWidevineCdm() {
  if (process.platform === 'win32') {
    const bases = [
      path.join('C:\\Program Files (x86)\\Microsoft\\Edge\\Application'),
      path.join('C:\\Program Files\\Microsoft\\Edge\\Application'),
      path.join('C:\\Program Files (x86)\\Google\\Chrome\\Application'),
      path.join('C:\\Program Files\\Google\\Chrome\\Application'),
    ];
    for (const base of bases) {
      if (!fs.existsSync(base)) continue;
      // Each browser version is a subdirectory; sort descending to pick newest
      let versions = [];
      try { versions = fs.readdirSync(base).sort().reverse(); } catch (e) { continue; }
      for (const ver of versions) {
        const cdmDir = path.join(base, ver, 'WidevineCdm');
        const dllPath = path.join(cdmDir, '_platform_specific', 'win_x64', 'widevinecdm.dll');
        const manifestPath = path.join(cdmDir, 'manifest.json');
        if (fs.existsSync(dllPath) && fs.existsSync(manifestPath)) {
          try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            return { dllPath, version: manifest.version };
          } catch (e) { /* malformed manifest, try next */ }
        }
      }
    }
  } else if (process.platform === 'darwin') {
    const bases = [
      '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions',
      '/Applications/Microsoft Edge.app/Contents/Frameworks/Microsoft Edge Framework.framework/Versions',
    ];
    for (const base of bases) {
      if (!fs.existsSync(base)) continue;
      let versions = [];
      try { versions = fs.readdirSync(base).sort().reverse(); } catch (e) { continue; }
      for (const ver of versions) {
        const cdmPath = path.join(base, ver, 'Libraries', 'WidevineCdm', '_platform_specific', 'mac_x64', 'libwidevinecdm.dylib');
        const manifestPath = path.join(base, ver, 'Libraries', 'WidevineCdm', 'manifest.json');
        if (fs.existsSync(cdmPath) && fs.existsSync(manifestPath)) {
          try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            return { dllPath: cdmPath, version: manifest.version };
          } catch (e) { }
        }
      }
    }
  } else if (process.platform === 'linux') {
    const candidates = [
      '/opt/google/chrome/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
      '/usr/lib/chromium-browser/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
      '/usr/lib64/chromium/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so',
    ];
    for (const c of candidates) {
      const manifestPath = path.join(path.dirname(path.dirname(path.dirname(c))), 'manifest.json');
      if (fs.existsSync(c) && fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          return { dllPath: c, version: manifest.version };
        } catch (e) { }
      }
    }
  }
  return null;
}

const widevineCdm = findWidevineCdm();
if (widevineCdm) {
  app.commandLine.appendSwitch('widevine-cdm-path', widevineCdm.dllPath);
  app.commandLine.appendSwitch('widevine-cdm-version', widevineCdm.version);
  console.log(`Leef Browser: Widevine CDM loaded v${widevineCdm.version} from ${widevineCdm.dllPath}`);
} else {
  console.warn('Leef Browser: Widevine CDM not found. DRM content (Netflix, etc.) may not play.');
}
// ───────────────────────────────────────────────────────────────────────────

// Disable Chromium's window/tab occlusion tracking to prevent rendering freezes/blank screens when tabbing back in
const disabledFeatures = [
  'MacWebContentsOcclusion',
  'CalculateNativeWinOcclusion',
  // Disable Google AI / Optimization background model downloads
  'OptimizationGuideModelDownloading',
  'OptimizationHintsFetching',
  'OptimizationTargetPrediction',
  'OptimizationGuideModelExecution',
  // Disable Media Router (UDP broadcasts)
  'MediaRouter'
];
if (process.platform === 'win32') {
  disabledFeatures.push('MediaFoundationVideoDecoder', 'DirectCompositionVideoOverlays');
}
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','));
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

// Disable Google Telemetry and Built-in Backdoors
// NOTE: --disable-background-networking is intentionally NOT used here.
// Despite its name, it also kills Chromium's local storage write-back queue,
// meaning localStorage is never flushed to disk and all data resets on every launch.
// The flags below cover all actual Google telemetry without that side effect.
app.commandLine.appendSwitch('disable-metrics');
app.commandLine.appendSwitch('disable-metrics-system');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-client-side-phishing-detection');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('no-pings');
// Additional telemetry blocks based on Ungoogled-Chromium
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-crash-reporter');
app.commandLine.appendSwitch('disable-field-trial-config');
app.commandLine.appendSwitch('disable-variations-seed-fetch');
app.commandLine.appendSwitch('no-service-autorun');
app.commandLine.appendSwitch('no-default-browser-check');
app.commandLine.appendSwitch('no-first-run');

if (process.platform === 'win32') {
  app.commandLine.appendSwitch('use-angle', 'd3d9');
  app.commandLine.appendSwitch('force-color-profile', 'srgb');
}

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-transparent-visuals');
  app.commandLine.appendSwitch('enable-blink-features', 'MiddleClickAutoscroll');
}

// Suppress noisy internal Chromium logs (e.g. VA-API/GPU decoding failures)
app.commandLine.appendSwitch('log-level', '3');

const isDev = !app.isPackaged || process.env.NODE_ENV === 'development';
console.log('Leef Browser: isDev =', isDev, '| app.isPackaged =', app.isPackaged);

// DATA ISOLATION: Prevent dev data from mixing with prod data
if (isDev) {
  const devPath = path.join(app.getPath('userData'), '..', 'Leef-Dev');
  app.setPath('userData', devPath);
  console.log('Dev Mode: Data isolated to', devPath);
}

let allowedPopupDomains = new Set();
let blockedPopupDomains = new Set();




let mainWindow;
let blocker;
const permissionCallbacks = Object.create(null);
let permReqId = 0;
let globalSettings = {};
let adblockerEnabled = false;
let adblockerLoading = false;
const activeDownloads = new Map();
const knownDownloadedFiles = new Set();
let closedTabsCount = 0;

function isTrustedSender(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents);
}

function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function isPrivateOrLocalHost(hostname) {
  if (!hostname) return true;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '::' || h.endsWith('.localhost') || h.endsWith('.local')) {
    return true;
  }
  if (h.startsWith('::ffff:')) {
    return true;
  }
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) {
    return true;
  }
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
    return true;
  }
  return false;
}

function isAllowedInCriticalMode(urlStr) {
  try {
    const url = new URL(urlStr);
    const hostname = url.hostname.toLowerCase();
    const protocol = url.protocol.toLowerCase();
    if (protocol === 'about:' || protocol === 'file:' || protocol === 'data:' || protocol === 'blob:') {
      return true;
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
      return false;
    }
    return hostname === 'github.com' ||
      hostname.endsWith('.github.com') ||
      hostname.endsWith('.githubusercontent.com') ||
      hostname.endsWith('.githubassets.com') ||
      hostname.endsWith('.github.io');
  } catch (e) {
    return false;
  }
}

function safeSend(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

function extractHostnameFast(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx > 0 && rawUrl.indexOf(':') === schemeIdx) {
    const start = schemeIdx + 3;
    let end = rawUrl.length;
    const slashIdx = rawUrl.indexOf('/', start);
    if (slashIdx !== -1 && slashIdx < end) end = slashIdx;
    const queryIdx = rawUrl.indexOf('?', start);
    if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
    const hashIdx = rawUrl.indexOf('#', start);
    if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
    const hostPort = rawUrl.slice(start, end);
    if (!hostPort.includes('@') && !hostPort.includes('[')) {
      const colonIdx = hostPort.indexOf(':');
      return (colonIdx !== -1 ? hostPort.slice(0, colonIdx) : hostPort).toLowerCase();
    }
  }
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

function matchesDomainSet(host, domainSet) {
  if (!host) return false;
  let candidate = host;
  while (candidate) {
    if (domainSet.has(candidate)) return true;
    const dotIdx = candidate.indexOf('.');
    if (dotIdx === -1) break;
    candidate = candidate.slice(dotIdx + 1);
  }
  return false;
}

function registerUnifiedBeforeRequest(sess) {
  if (!sess) return;
  sess.webRequest.onBeforeRequest(null);
  sess.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    if (isCriticalMode || (globalSettings && globalSettings.criticalMode)) {
      if (!isAllowedInCriticalMode(details.url)) {
        console.warn('Leef Browser: Blocked in Critical Mode:', details.url);
        return callback({ cancel: true });
      }
    }

    const settings = globalSettings || {};
    if (settings.adBlockerMode === 'basic' || settings.tracking === 'strict') {
      const blockSet = settings.tracking === 'strict' ? AD_DOMAINS_STRICT_SET : AD_DOMAINS_STANDARD_SET;
      const host = extractHostnameFast(details.url);
      if (matchesDomainSet(host, blockSet)) {
        return callback({ cancel: true });
      }
    }

    if (adblockerEnabled && blocker && typeof blocker.onBeforeRequest === 'function') {
      return blocker.onBeforeRequest(details, callback);
    }

    callback({ cancel: false });
  });
}

function setupPermissionHandler(sess, settings = globalSettings || {}) {
  if (!sess) return;
  sess.setPermissionRequestHandler((webContents, permission, callback, details) => {
    let origin = '';
    let protocol = '';
    try {
      const parsed = new URL(details.requestingUrl);
      origin = parsed.origin;
      protocol = parsed.protocol;
    } catch (e) { }

    if (protocol !== 'https:' && protocol !== 'http:') {
      return callback(false);
    }

    if (permission === 'notifications') {
      const hostPerms = settings.sitePermissions && Object.prototype.hasOwnProperty.call(settings.sitePermissions, origin)
        ? settings.sitePermissions[origin]
        : undefined;
      if (hostPerms && Object.prototype.hasOwnProperty.call(hostPerms, 'notifications') && hostPerms.notifications !== undefined) {
        return callback(Boolean(hostPerms.notifications));
      }
      return callback(settings.allowNotifications === true);
    }

    if (permission === 'media' || permission === 'geolocation') {
      const hostPerms = settings.sitePermissions && Object.prototype.hasOwnProperty.call(settings.sitePermissions, origin)
        ? settings.sitePermissions[origin]
        : undefined;
      if (hostPerms && Object.prototype.hasOwnProperty.call(hostPerms, permission) && hostPerms[permission] !== undefined) {
        return callback(Boolean(hostPerms[permission]));
      }

      // Dynamic Prompt with 30s expiry to prevent memory leaks
      const reqId = ++permReqId;
      const timeout = setTimeout(() => {
        if (Object.prototype.hasOwnProperty.call(permissionCallbacks, reqId)) {
          permissionCallbacks[reqId](false);
          delete permissionCallbacks[reqId];
          console.log(`Permission request ${reqId} timed out.`);
        }
      }, 30000);

      permissionCallbacks[reqId] = (granted) => {
        clearTimeout(timeout);
        callback(Boolean(granted));
      };

      if (mainWindow && !mainWindow.isDestroyed()) {
        safeSend('permission-request', {
          id: reqId,
          permission,
          origin
        });
      } else {
        if (Object.prototype.hasOwnProperty.call(permissionCallbacks, reqId)) {
          permissionCallbacks[reqId](false);
        }
      }
      return;
    }

    if (permission === 'fullscreen') {
      return callback(true);
    }

    if (permission === 'mediaKeySystem') {
      return callback(!(settings.labs && settings.labs.block_drm));
    }

    // Default-deny all other permissions
    callback(false);
  });
}

async function initAdBlocker(enabled = false) {
  const sess = session.fromPartition('persist:leef-session');

  if (!enabled) {
    if (blocker && adblockerEnabled) {
      blocker.disableBlockingInSession(sess);
      adblockerEnabled = false;
    }
    registerUnifiedBeforeRequest(sess);
    return;
  }

  if (adblockerEnabled || adblockerLoading) return; // Already setup or in progress
  adblockerLoading = true;

  const cachePath = path.normalize(path.join(app.getPath('userData'), 'adblock-engine-v3.bin'));

  try {
    if (fs.existsSync(cachePath)) {
      blocker = await ElectronBlocker.deserialize(fs.readFileSync(cachePath));
      console.log('AdBlocker loaded from cache.');
    } else {
      safeSend('adblock-status', 'syncing');
      const fetchWithTimeout = (url, timeout = 15000) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
      };

      const lists = [
        'https://easylist.to/easylist/easylist.txt',
        'https://easylist.to/easylist/easyprivacy.txt',
        'https://secure.fanboy.co.nz/fanboy-annoyance.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/filters.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/annoyances.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/unbreak.txt',
        'https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/badware.txt',
      ];

      console.log('AdBlocker: Downloading filter lists...');
      blocker = await ElectronBlocker.fromLists(fetchWithTimeout, lists);
      console.log('AdBlocker: Engine compiled successfully with', lists.length, 'lists.');

      fs.writeFileSync(cachePath, blocker.serialize());
      safeSend('adblock-status', 'updated');
    }

    // Enable cosmetic filtering and IPC handlers (Once)
    blocker.enableBlockingInSession(sess);
    // IPC Batching: Throttled updates to reduce CPU usage (v0.5.0)
    const pendingBlocks = new Map(); // tabId -> { ads, trackers, lastUrl }
    blocker.on('request-blocked', (request) => {
      const tabId = request.tabId;
      const stats = pendingBlocks.get(tabId) || { ads: 0, trackers: 0, lastUrl: '', domains: new Set() };
      const type = request.type || '';
      if (['script', 'xmlhttprequest', 'ping', 'beacon', 'websocket'].includes(type.toLowerCase())) {
        stats.trackers++;
        try {
          const urlObj = new URL(request.url);
          if (stats.domains.size < 50) {
            stats.domains.add(urlObj.hostname);
          }
        } catch (e) { }
      } else {
        stats.ads++;
      }
      stats.lastUrl = request.url;
      pendingBlocks.set(tabId, stats);
    });

    // Perf fix: Guard against duplicate intervals if initAdBlocker is called multiple times
    if (global.adblockBatchInterval) clearInterval(global.adblockBatchInterval);
    global.adblockBatchInterval = setInterval(() => {
      if (pendingBlocks.size > 0) {
        pendingBlocks.forEach((stats, tabId) => {
          safeSend('adblock-items-blocked-batch', {
            tabId,
            ads: stats.ads,
            trackers: stats.trackers,
            url: stats.lastUrl,
            domains: Array.from(stats.domains)
          });
        });
        pendingBlocks.clear();
      }
    }, 1000);

    adblockerEnabled = true;
    registerUnifiedBeforeRequest(sess);
  } catch (err) {
    console.error('AdBlocker error:', err);
    safeSend('adblock-status', 'error');
  } finally {
    adblockerLoading = false;
  }
}

// --- AUTO UPDATER & NATIVE MACOS UPDATE ENGINE ---
const updateState = {
  status: 'idle', // 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error'
  version: null,
  tag: null,
  releaseNotes: null,
  percent: 0,
  assetUrl: null,
  assetName: null,
  stagedAppPath: null,
  stagedInstallerPath: null,
  downloadedViaAutoUpdater: false
};

function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '').split('-')[0];
}

function compareVersions(a, b) {
  const pa = normalizeVersion(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

function getPendingUpdateDir() {
  return path.join(app.getPath('userData'), 'pending-update');
}

function getPendingUpdateStateFile() {
  return path.join(getPendingUpdateDir(), 'update-state.json');
}

function savePendingUpdateState(data) {
  try {
    const dir = getPendingUpdateDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getPendingUpdateStateFile(), JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.warn('Leef Updater: Failed to persist update state:', e.message);
  }
}

function clearPendingUpdateDir() {
  try {
    const dir = getPendingUpdateDir();
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (e) {
    console.warn('Leef Updater: Failed to clean pending-update dir:', e.message);
  }
}

function hasValidStagedUpdate(expectedVersion = null) {
  if (updateState.status !== 'downloaded') return false;
  if (expectedVersion && normalizeVersion(updateState.version) !== normalizeVersion(expectedVersion)) {
    return false;
  }
  if (process.platform === 'darwin') {
    return Boolean(updateState.stagedAppPath && fs.existsSync(updateState.stagedAppPath));
  }
  if (updateState.downloadedViaAutoUpdater) return true;
  if (updateState.stagedInstallerPath && fs.existsSync(updateState.stagedInstallerPath)) return true;
  return false;
}

function getPublicUpdateState() {
  return {
    status: updateState.status,
    version: updateState.version,
    tag: updateState.tag || (updateState.version ? `v${ normalizeVersion(updateState.version) }` : null),
    releaseNotes: updateState.releaseNotes || '',
    percent: updateState.percent || 0
  };
}

function broadcastUpdateState() {
  safeSend('update-state', getPublicUpdateState());
}

function cleanupAndRestoreUpdateState() {
  const currentVersion = app.getVersion();

  // 1. Check our own pending-update directory
  try {
    const stateFile = getPendingUpdateStateFile();
    if (fs.existsSync(stateFile)) {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const savedVer = normalizeVersion(saved?.version);
      if (!savedVer || compareVersions(savedVer, currentVersion) <= 0) {
        // Already updated or older than running version — silently clean up disk space
        clearPendingUpdateDir();
      } else if (process.platform === 'darwin' && saved.appPath && fs.existsSync(saved.appPath)) {
        updateState.status = 'downloaded';
        updateState.version = savedVer;
        updateState.tag = saved.tag || `v${savedVer}`;
        updateState.releaseNotes = saved.releaseNotes || '';
        updateState.percent = 100;
        updateState.stagedAppPath = saved.appPath;
      } else if (process.platform !== 'darwin' && saved.installerPath && fs.existsSync(saved.installerPath)) {
        updateState.status = 'downloaded';
        updateState.version = savedVer;
        updateState.tag = saved.tag || `v${savedVer}`;
        updateState.releaseNotes = saved.releaseNotes || '';
        updateState.percent = 100;
        updateState.stagedInstallerPath = saved.installerPath;
      } else {
        clearPendingUpdateDir();
      }
    } else if (fs.existsSync(getPendingUpdateDir())) {
      // Incomplete download from a previous session — wipe it cleanly
      clearPendingUpdateDir();
    }
  } catch (e) {
    clearPendingUpdateDir();
  }

  // 2. Clean or restore electron-updater's cache directory on Windows/Linux
  if (process.platform !== 'darwin') {
    const baseLocal = process.env.LOCALAPPDATA || path.join(app.getPath('userData'), '..');
    const updaterDirs = [
      path.join(baseLocal, 'private-browser-updater', 'pending'),
      path.join(baseLocal, 'leef-browser-updater', 'pending'),
      path.join(app.getPath('userData'), '..', 'private-browser-updater', 'pending')
    ];
    for (const pendingDir of updaterDirs) {
      try {
        if (!fs.existsSync(pendingDir)) continue;
        const infoPath = path.join(pendingDir, 'update-info.json');
        let activeFileName = null;
        let cachedVer = null;

        if (fs.existsSync(infoPath)) {
          try {
            const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
            activeFileName = info?.fileName || null;
            const verMatch = activeFileName && activeFileName.match(/(\d+\.\d+\.\d+)/);
            cachedVer = normalizeVersion(info?.version || (verMatch ? verMatch[1] : ''));
          } catch (e) { }
        }

        if (cachedVer && compareVersions(cachedVer, currentVersion) <= 0) {
          // Stale installer from current or older version — delete all files in pending/
          fs.rmSync(pendingDir, { recursive: true, force: true });
          continue;
        }

        // Remove any orphaned/duplicate installer files in pendingDir
        const entries = fs.readdirSync(pendingDir);
        for (const entry of entries) {
          if (entry === 'update-info.json') continue;
          if (activeFileName && entry === activeFileName && cachedVer && compareVersions(cachedVer, currentVersion) > 0) {
            const fullInstaller = path.join(pendingDir, entry);
            if (updateState.status !== 'downloaded' && fs.existsSync(fullInstaller)) {
              updateState.status = 'downloaded';
              updateState.version = cachedVer;
              updateState.tag = `v${cachedVer}`;
              updateState.percent = 100;
              updateState.stagedInstallerPath = fullInstaller;
            }
          } else {
            // Delete duplicate/partial/unreferenced installer binaries
            try { fs.rmSync(path.join(pendingDir, entry), { recursive: true, force: true }); } catch (e) { }
          }
        }
      } catch (e) { }
    }
  }
}

function findAppBundleInDir(dir, depth = 0) {
  if (depth > 2 || !fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith('.app') && !entry.name.startsWith('.')) {
      return path.join(dir, entry.name);
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '__MACOSX') {
      const found = findAppBundleInDir(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function streamDownloadToFile(urlStr, destPath, onProgress, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 8) {
      return reject(new Error('Too many redirects while downloading update'));
    }
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      return reject(new Error('Invalid update download URL'));
    }
    if (parsed.protocol !== 'https:') {
      return reject(new Error('Update download requires HTTPS'));
    }

    const req = https.get(urlStr, {
      headers: {
        'User-Agent': `Leef-Browser/${app.getVersion()}`,
        'Accept': '*/*'
      }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, urlStr).href;
        return resolve(streamDownloadToFile(nextUrl, destPath, onProgress, redirectCount + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Update download failed with HTTP ${res.statusCode}`));
      }

      const totalBytes = parseInt(res.headers['content-length'] || '0', 10) || 0;
      let receivedBytes = 0;
      let lastEmit = 0;

      const fileStream = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastEmit >= 80 || (totalBytes > 0 && receivedBytes === totalBytes))) {
          lastEmit = now;
          const rawPct = totalBytes > 0 ? (receivedBytes / totalBytes) * 95 : 50;
          onProgress({
            percent: Math.min(95, Math.max(1, rawPct)),
            transferred: receivedBytes,
            total: totalBytes
          });
        }
      });

      res.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close(() => resolve());
      });

      fileStream.on('error', (err) => {
        res.destroy();
        try { fs.rmSync(destPath, { force: true }); } catch (e) { }
        reject(err);
      });
    });

    req.on('error', (err) => {
      try { fs.rmSync(destPath, { force: true }); } catch (e) { }
      reject(err);
    });
  });
}

async function fetchLatestMacReleaseInfo() {
  // Primary: GitHub Releases API
  try {
    const res = await fetch('https://api.github.com/repos/git-QTech/leef/releases/latest', {
      headers: {
        'User-Agent': `Leef-Browser/${app.getVersion()}`,
        'Accept': 'application/vnd.github+json'
      }
    });
    if (res.ok) {
      const data = await res.json();
      const rawTag = String(data.tag_name || '').trim();
      const version = normalizeVersion(rawTag || data.name);
      const tag = rawTag || `v${version}`;
      const assets = Array.isArray(data.assets) ? data.assets : [];

      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const zipAssets = assets.filter(a => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.zip') && !a.name.toLowerCase().includes('win') && !a.name.toLowerCase().includes('linux'));
      const dmgAssets = assets.filter(a => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.dmg'));

      const chosenAsset =
        zipAssets.find(a => a.name.toLowerCase().includes(arch)) ||
        zipAssets.find(a => a.name.toLowerCase().includes('universal')) ||
        zipAssets.find(a => a.name.toLowerCase().includes('mac')) ||
        zipAssets[0] ||
        dmgAssets.find(a => a.name.toLowerCase().includes(arch)) ||
        dmgAssets.find(a => a.name.toLowerCase().includes('universal')) ||
        dmgAssets[0];

      if (version && chosenAsset && chosenAsset.browser_download_url) {
        return {
          version,
          tag,
          releaseNotes: data.body || '',
          assetUrl: chosenAsset.browser_download_url,
          assetName: chosenAsset.name
        };
      }
    }
  } catch (e) {
    console.warn('Leef macOS Updater: GitHub API check failed, trying latest-mac.yml fallback:', e.message);
  }

  // Fallback: latest-mac.yml from GitHub Releases (no API rate limit)
  const ymlRes = await fetch('https://github.com/git-QTech/leef/releases/latest/download/latest-mac.yml', {
    headers: { 'User-Agent': `Leef-Browser/${app.getVersion()}` }
  });
  if (!ymlRes.ok) {
    throw new Error(`Could not fetch latest-mac.yml (HTTP ${ymlRes.status})`);
  }
  const ymlText = await ymlRes.text();
  const verMatch = ymlText.match(/^version:\s*['"]?([^\s'"]+)['"]?/m);
  const pathMatch = ymlText.match(/^path:\s*['"]?([^\r\n'"]+)['"]?/m);
  if (!verMatch || !pathMatch) {
    throw new Error('Invalid latest-mac.yml format');
  }
  const version = normalizeVersion(verMatch[1]);
  const fileName = pathMatch[1].trim();
  const tag = `v${version}`;
  const assetUrl = `https://github.com/git-QTech/leef/releases/download/${tag}/${encodeURIComponent(fileName).replace(/%2F/g, '/')}`;
  return {
    version,
    tag,
    releaseNotes: '',
    assetUrl,
    assetName: fileName
  };
}

async function downloadMacUpdate() {
  if (hasValidStagedUpdate()) {
    safeSend('update-downloaded', getPublicUpdateState());
    broadcastUpdateState();
    return;
  }
  if (updateState.status === 'downloading') {
    safeSend('update-download-progress', getPublicUpdateState());
    broadcastUpdateState();
    return;
  }

  try {
    if (!updateState.assetUrl || !updateState.version) {
      const info = await fetchLatestMacReleaseInfo();
      if (compareVersions(info.version, app.getVersion()) <= 0) {
        updateState.status = 'idle';
        safeSend('update-available', 'none');
        broadcastUpdateState();
        return;
      }
      updateState.version = info.version;
      updateState.tag = info.tag;
      updateState.releaseNotes = info.releaseNotes;
      updateState.assetUrl = info.assetUrl;
      updateState.assetName = info.assetName;
    }

    // Wipe any previous staged files before downloading so disk space never accumulates
    clearPendingUpdateDir();
    const stageDir = getPendingUpdateDir();
    fs.mkdirSync(stageDir, { recursive: true });

    updateState.status = 'downloading';
    updateState.percent = 1;
    safeSend('update-download-progress', getPublicUpdateState());
    broadcastUpdateState();

    const isDmg = String(updateState.assetName || updateState.assetUrl).toLowerCase().endsWith('.dmg');
    const archivePath = path.join(stageDir, isDmg ? 'update.dmg' : 'update.zip');
    const extractDir = path.join(stageDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });

    await streamDownloadToFile(updateState.assetUrl, archivePath, (prog) => {
      updateState.percent = Math.round(prog.percent);
      safeSend('update-download-progress', {
        ...getPublicUpdateState(),
        percent: updateState.percent,
        transferred: prog.transferred,
        total: prog.total
      });
    });

    updateState.percent = 97;
    safeSend('update-download-progress', getPublicUpdateState());

    if (isDmg) {
      const mntDir = path.join(stageDir, 'mnt');
      fs.mkdirSync(mntDir, { recursive: true });
      try {
        await execAsync(`/usr/bin/hdiutil attach -nobrowse -readonly -mountpoint "${mntDir}" "${archivePath}"`, { timeout: 60000 });
        const mountedApp = findAppBundleInDir(mntDir);
        if (!mountedApp) {
          throw new Error('No .app bundle found inside downloaded DMG');
        }
        const destApp = path.join(extractDir, path.basename(mountedApp));
        await execAsync(`/usr/bin/ditto "${mountedApp}" "${destApp}"`, { timeout: 120000 });
      } finally {
        await execAsync(`/usr/bin/hdiutil detach "${mntDir}" -force`, { timeout: 30000 }).catch(() => { });
        try { fs.rmSync(mntDir, { recursive: true, force: true }); } catch (e) { }
      }
    } else {
      await execAsync(`/usr/bin/ditto -xk "${archivePath}" "${extractDir}"`, { timeout: 120000 });
    }

    // Delete the downloaded archive immediately after extraction to free disk space
    try { fs.rmSync(archivePath, { force: true }); } catch (e) { }

    const stagedAppPath = findAppBundleInDir(extractDir);
    if (!stagedAppPath || !fs.existsSync(stagedAppPath)) {
      throw new Error('Extracted update did not contain a valid macOS .app bundle');
    }

    // Strip macOS Gatekeeper quarantine attributes so unsigned updates launch without warnings
    await execAsync(`/usr/bin/xattr -cr "${stagedAppPath}"`, { timeout: 30000 }).catch(() => { });

    updateState.stagedAppPath = stagedAppPath;
    updateState.status = 'downloaded';
    updateState.percent = 100;

    savePendingUpdateState({
      version: updateState.version,
      tag: updateState.tag,
      releaseNotes: updateState.releaseNotes,
      appPath: stagedAppPath
    });

    safeSend('update-downloaded', getPublicUpdateState());
    broadcastUpdateState();
  } catch (err) {
    console.error('Leef macOS Updater download error:', err);
    clearPendingUpdateDir();
    updateState.status = 'error';
    updateState.percent = 0;
    safeSend('update-available', 'error');
    broadcastUpdateState();
  }
}

let macQuitInstallTriggered = false;

function installMacUpdateAndRestart(relaunch = true) {
  if (macQuitInstallTriggered) return true;
  if (!updateState.stagedAppPath || !fs.existsSync(updateState.stagedAppPath)) {
    return false;
  }
  macQuitInstallTriggered = true;

  const exePath = app.getPath('exe');
  const appMarker = '.app/Contents/MacOS/';
  const markerIdx = exePath.indexOf(appMarker);
  let targetAppPath = markerIdx !== -1
    ? exePath.slice(0, markerIdx + 4)
    : '/Applications/Leef Browser.app';

  // If running from a mounted read-only DMG volume, install into /Applications
  if (targetAppPath.startsWith('/Volumes/')) {
    targetAppPath = '/Applications/Leef Browser.app';
  }

  const stageDir = getPendingUpdateDir();
  const scriptPath = path.join(os.tmpdir(), `leef-mac-updater-${process.pid}.sh`);
  const helperPath = path.join(os.tmpdir(), `leef-mac-privileged-${process.pid}.sh`);

  const helperScript = [
    '#!/bin/sh',
    'set -e',
    'STAGED_APP="$1"',
    'TARGET_APP="$2"',
    'rm -rf "$TARGET_APP"',
    'if ! mv -f "$STAGED_APP" "$TARGET_APP" 2>/dev/null; then',
    '  /usr/bin/ditto "$STAGED_APP" "$TARGET_APP"',
    '  rm -rf "$STAGED_APP"',
    'fi',
    '/usr/bin/xattr -cr "$TARGET_APP" 2>/dev/null || true'
  ].join('\n') + '\n';

  const mainScript = [
    '#!/bin/sh',
    'PID="$1"',
    'STAGED_APP="$2"',
    'TARGET_APP="$3"',
    'STAGE_DIR="$4"',
    'RELAUNCH="$5"',
    'HELPER_SH="$6"',
    'i=0',
    'while kill -0 "$PID" 2>/dev/null && [ $i -lt 75 ]; do',
    '  sleep 0.2',
    '  i=$((i + 1))',
    'done',
    'if ! /bin/sh "$HELPER_SH" "$STAGED_APP" "$TARGET_APP" 2>/dev/null; then',
    '  /usr/bin/osascript -e "do shell script \\"/bin/sh \'$HELPER_SH\' \'$STAGED_APP\' \'$TARGET_APP\'\\" with administrator privileges" >/dev/null 2>&1 || true',
    'fi',
    'rm -rf "$STAGE_DIR" "$HELPER_SH" 2>/dev/null || true',
    'if [ "$RELAUNCH" = "1" ]; then',
    '  open -n "$TARGET_APP" >/dev/null 2>&1 || open "$TARGET_APP" >/dev/null 2>&1',
    'fi',
    'rm -f "$0" 2>/dev/null || true'
  ].join('\n') + '\n';

  try {
    fs.writeFileSync(helperPath, helperScript, { mode: 0o755 });
    fs.writeFileSync(scriptPath, mainScript, { mode: 0o755 });
    const child = spawn('/bin/sh', [
      scriptPath,
      String(process.pid),
      updateState.stagedAppPath,
      targetAppPath,
      stageDir,
      relaunch ? '1' : '0',
      helperPath
    ], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    if (relaunch) {
      app.exit(0);
    }
    return true;
  } catch (err) {
    console.error('Leef macOS Updater install error:', err);
    return false;
  }
}

if (!isDev && process.platform !== 'darwin') {
  autoUpdater.autoDownload = false; // Don't download automatically
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    console.log('Checking for update...');
    if (updateState.status !== 'downloading' && updateState.status !== 'downloaded') {
      updateState.status = 'checking';
      broadcastUpdateState();
    }
  });

  autoUpdater.on('update-available', (info) => {
    const ver = normalizeVersion(info?.version);
    const tag = String(info?.version || '').startsWith('v') ? info.version : `v${ver}`;
    console.log('Update available:', ver);

    // If this version is already downloaded on disk, never ask the user to download it again!
    if (hasValidStagedUpdate(ver)) {
      updateState.status = 'downloaded';
      updateState.percent = 100;
      safeSend('update-downloaded', getPublicUpdateState());
      broadcastUpdateState();
      return;
    }

    updateState.status = 'available';
    updateState.version = ver;
    updateState.tag = tag;
    updateState.releaseNotes = info?.releaseNotes || '';
    updateState.percent = 0;

    safeSend('update-available', getPublicUpdateState());
    broadcastUpdateState();
  });

  autoUpdater.on('update-not-available', () => {
    console.log('Update not available.');
    if (!hasValidStagedUpdate() && updateState.status !== 'downloading') {
      updateState.status = 'idle';
      safeSend('update-available', 'none');
      broadcastUpdateState();
    }
  });

  autoUpdater.on('error', (err) => {
    console.error('Auto-updater error:', err);
    if (hasValidStagedUpdate()) {
      // Preserve ready-to-restart state even if a background check fails
      safeSend('update-downloaded', getPublicUpdateState());
      broadcastUpdateState();
      return;
    }
    updateState.status = 'error';
    safeSend('update-available', 'error');
    broadcastUpdateState();
  });

  autoUpdater.on('download-progress', (progressObj) => {
    updateState.status = 'downloading';
    updateState.percent = Math.min(100, Math.max(0, Math.round(Number(progressObj?.percent) || 0)));
    safeSend('update-download-progress', {
      ...progressObj,
      ...getPublicUpdateState(),
      percent: updateState.percent
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    const ver = normalizeVersion(info?.version || updateState.version);
    console.log('Update downloaded; will install on quit:', ver);
    updateState.status = 'downloaded';
    if (ver) {
      updateState.version = ver;
      updateState.tag = `v${ver}`;
    }
    updateState.percent = 100;
    updateState.downloadedViaAutoUpdater = true;
    if (info?.downloadedFile && fs.existsSync(info.downloadedFile)) {
      updateState.stagedInstallerPath = info.downloadedFile;
    }
    savePendingUpdateState({
      version: updateState.version,
      tag: updateState.tag,
      releaseNotes: updateState.releaseNotes,
      installerPath: updateState.stagedInstallerPath || null
    });
    safeSend('update-downloaded', getPublicUpdateState());
    broadcastUpdateState();
  });
}

async function checkForUpdates(manual = false) {
  // Never reset UI or re-download if an update is already downloaded or currently downloading
  if (hasValidStagedUpdate()) {
    safeSend('update-downloaded', getPublicUpdateState());
    broadcastUpdateState();
    return;
  }
  if (updateState.status === 'downloading') {
    safeSend('update-download-progress', getPublicUpdateState());
    broadcastUpdateState();
    return;
  }

  if (isDev) {
    console.log('Leef Browser: Bypassing real update check (Dev Mode).');
    if (manual) {
      updateState.status = 'checking';
      broadcastUpdateState();
      await new Promise(resolve => setTimeout(resolve, 600));
      updateState.status = 'idle';
      safeSend('update-available', 'none');
      broadcastUpdateState();
    }
    return;
  }

  if (process.platform === 'darwin') {
    try {
      updateState.status = 'checking';
      broadcastUpdateState();
      const info = await fetchLatestMacReleaseInfo();
      if (compareVersions(info.version, app.getVersion()) <= 0) {
        updateState.status = 'idle';
        safeSend('update-available', 'none');
        broadcastUpdateState();
        return;
      }
      if (hasValidStagedUpdate(info.version)) {
        updateState.status = 'downloaded';
        updateState.percent = 100;
        safeSend('update-downloaded', getPublicUpdateState());
        broadcastUpdateState();
        return;
      }
      updateState.status = 'available';
      updateState.version = info.version;
      updateState.tag = info.tag;
      updateState.releaseNotes = info.releaseNotes;
      updateState.assetUrl = info.assetUrl;
      updateState.assetName = info.assetName;
      updateState.percent = 0;
      safeSend('update-available', getPublicUpdateState());
      broadcastUpdateState();
    } catch (err) {
      console.error('macOS Update check failed:', err);
      updateState.status = 'error';
      if (manual) safeSend('update-available', 'error');
      broadcastUpdateState();
    }
    return;
  }

  try {
    await autoUpdater.checkForUpdates();
  } catch (err) {
    console.error('Update check failed:', err);
    updateState.status = 'error';
    if (manual) safeSend('update-available', 'error');
    broadcastUpdateState();
  }
}

ipcMain.on('get-update-state', (event) => {
  if (!isTrustedSender(event)) { event.returnValue = { status: 'idle' }; return; }
  event.returnValue = getPublicUpdateState();
});

ipcMain.on('get-app-version', (event) => {
  if (!isTrustedSender(event)) { event.returnValue = ''; return; }
  event.returnValue = app.getVersion();
});

ipcMain.on('get-repo-slug', (event) => {
  if (!isTrustedSender(event)) { event.returnValue = ''; return; }
  event.returnValue = 'git-QTech/leef';
});

ipcMain.on('get-memory-usage', (event) => {
  if (!isTrustedSender(event)) { event.returnValue = 0; return; }
  event.returnValue = process.memoryUsage().rss;
});

ipcMain.on('get-offline-path', (event) => {
  if (!isTrustedSender(event)) { event.returnValue = ''; return; }
  event.returnValue = path.join(__dirname, 'offline.html');
});

ipcMain.on('exit-app', (event) => {
  if (!isTrustedSender(event)) return;
  app.quit();
});

ipcMain.on('window-minimize', (event) => {
  if (!isTrustedSender(event)) return;
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-maximize', (event) => {
  if (!isTrustedSender(event)) return;
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.on('window-close', (event) => {
  if (!isTrustedSender(event)) return;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

let isCriticalMode = false;
ipcMain.on('set-critical-mode', (event, active) => {
  if (!isTrustedSender(event)) return;
  isCriticalMode = Boolean(active);
  if (isCriticalMode) {
    console.log('Leef Browser: CRITICAL MODE ACTIVE. DevTools and External Navigation restricted.');
    if (mainWindow && mainWindow.webContents.isDevToolsOpened()) {
      mainWindow.webContents.closeDevTools();
    }
  }
  registerUnifiedBeforeRequest(session.fromPartition('persist:leef-session'));
});

ipcMain.handle('fetch-autocomplete', async (event, query) => {
  if (!isTrustedSender(event)) return [];
  try {
    const fetchUrl = 'https://suggestqueries.google.com/complete/search?client=chrome&q=' + encodeURIComponent(query);
    const response = await fetch(fetchUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
    });
    if (!response.ok) return [];
    const data = await response.json();
    return data[1] || [];
  } catch (err) {
    console.error('Autocomplete fetch failed:', err);
    return [];
  }
});

ipcMain.handle('fetch-rss', async (event, url) => {
  if (!isTrustedSender(event)) throw new Error('Untrusted sender');
  if (isCriticalMode || !isSafeHttpUrl(url)) throw new Error('Invalid or blocked URL');
  const parsed = new URL(url);
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error('Blocked private or local address');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(parsed.href, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/xml, text/xml, application/atom+xml, */*;q=0.8'
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    if (response.url) {
      const finalUrl = new URL(response.url);
      if ((finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') || isPrivateOrLocalHost(finalUrl.hostname)) {
        throw new Error('Blocked redirect to unsafe address');
      }
    }
    const text = await response.text();
    if (text.length > 2 * 1024 * 1024) {
      throw new Error('Feed too large');
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('fetch-espn', async (event, url) => {
  if (!isTrustedSender(event)) throw new Error('Untrusted sender');
  if (isCriticalMode) throw new Error('Blocked in Critical Mode');
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'site.api.espn.com') {
    throw new Error('Blocked: Disallowed ESPN URL');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(parsed.href, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'application/json'
      }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
});


function getOSFriendlyName() {
  if (process.platform === 'linux') {
    try {
      if (fs.existsSync('/etc/os-release')) {
        const content = fs.readFileSync('/etc/os-release', 'utf8');
        const lines = content.split('\n');
        const releaseData = Object.create(null);
        for (const line of lines) {
          const [key, value] = line.split('=');
          if (key && value) {
            releaseData[key] = value.replace(/^"|"$/g, '');
          }
        }
        return releaseData.PRETTY_NAME || releaseData.NAME || 'Linux';
      }
    } catch (e) { }
    return 'Linux';
  } else if (process.platform === 'win32') {
    return `Windows ${os.release()}`;
  } else if (process.platform === 'darwin') {
    return `macOS ${os.release()}`;
  }
  return process.platform;
}

let isRecoveryMode = false;
let startupError = 'None';

async function generateDiagnosticLog(error = 'None') {
  const userData = app.getPath('userData');
  const logPath = path.normalize(path.join(userData, 'leef-diagnostic.txt'));

  const scrub = (str) => {
    if (!str) return '';
    const home = os.homedir();
    const escapedHome = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return str.replace(new RegExp(escapedHome, 'g'), '<User>');
  };

  let gpuInfo = {};
  try { gpuInfo = await app.getGPUInfo('basic'); } catch (e) { gpuInfo = { error: 'Failed to fetch' }; }

  const fileChecks = {
    'index.html': fs.existsSync(path.normalize(path.join(__dirname, 'index.html'))),
    'renderer.js': fs.existsSync(path.normalize(path.join(__dirname, 'renderer.js'))),
    'style.css': fs.existsSync(path.normalize(path.join(__dirname, 'style.css'))),
    'package.json': fs.existsSync(path.normalize(path.join(__dirname, 'package.json'))),
    'Recovery UI': fs.existsSync(path.normalize(path.join(__dirname, 'recovery.html')))
  };

  const logContent = [
    `Leef Browser Diagnostic Log - ${new Date().toISOString()}`,
    `----------------------------------------------------`,
    `PRIVACY DISCLAIMER: This log does NOT contain any PII`,
    `(Personally Identifiable Information). IP addresses,`,
    `user credentials, and browsing history are NOT stored.`,
    `All local system paths have been anonymized.`,
    `----------------------------------------------------`,
    `App Version: ${app.isPackaged ? app.getVersion() : '1.0.0'}`,


    `Electron Version: ${process.versions.electron}`,
    `Chrome Version: ${process.versions.chrome}`,
    `Node Version: ${process.versions.node}`,
    `Platform: ${getOSFriendlyName()} (${process.arch})`,
    `Arch: ${process.arch}`,
    `Process Memory: ${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB`,
    `----------------------------------------------------`,
    `Integrity Check:`,
    Object.entries(fileChecks).map(([f, exists]) => ` - ${f}: ${exists ? 'OK' : 'MISSING'}`).join('\n'),
    `----------------------------------------------------`,
    `GPU Information:`,
    JSON.stringify(gpuInfo, null, 2),
    `----------------------------------------------------`,
    `Recovery Triggered: ${isRecoveryMode ? 'Yes' : 'No'}`,
    `Last Error Stack:`,
    scrub(error),
    `----------------------------------------------------`,
    `Arguments: ${scrub(process.argv.join(' '))}`
  ].join('\n');

  fs.writeFileSync(path.normalize(logPath), logContent);
  knownDownloadedFiles.add(path.resolve(logPath));
}

function execAsync(cmd, options = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { encoding: 'utf8', windowsHide: true, ...options }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout || '');
    });
  });
}

async function runKeyCheck() {
  if (isRecoveryMode || process.argv.includes('--recovery')) {
    isRecoveryMode = true;
    return;
  }

  if (process.platform === 'darwin') {
    try {
      const cmd = 'osascript -l JavaScript -e "ObjC.import(\'Cocoa\'); ($.NSEvent.modifierFlags & $.NSEventModifierFlagShift) > 0"';
      const output = (await execAsync(cmd, { timeout: 2000 })).trim();
      if (output === 'true') {
        isRecoveryMode = true;
        console.log('Leef Browser: Recovery Mode activated via Shift key (macOS).');
      }
    } catch (e) {
      console.error('Leef Browser: Shift key check failed on macOS:', e.message);
      isRecoveryMode = false;
    }
  } else if (process.platform === 'win32') {
    try {
      // Fast check using partial assembly loading, overlapped with Chromium startup
      const cmd = 'powershell -NoProfile -NonInteractive -Command "[Reflection.Assembly]::LoadWithPartialName(\'System.Windows.Forms\') | Out-Null; [System.Windows.Forms.Control]::ModifierKeys"';
      const output = (await execAsync(cmd, { timeout: 2000 })).trim();
      if (output && output !== 'None' && output.includes('Shift')) {
        isRecoveryMode = true;
        console.log('Leef Browser: Recovery Mode activated via Shift key.');
      }
    } catch (e) {
      console.error('Leef Browser: Shift key check failed:', e.message);
      isRecoveryMode = false;
    }
  } else if (process.platform === 'linux') {
    try {
      const listOutput = await execAsync('xinput --list', { timeout: 2000 });
      const ids = [];
      const lines = listOutput.split('\n');
      for (const line of lines) {
        if (/keyboard/i.test(line)) {
          const match = line.match(/id=(\d+)/);
          if (match) {
            ids.push(match[1]);
          }
        }
      }
      for (const id of ids) {
        try {
          const queryOutput = await execAsync(`xinput query-state ${id}`, { timeout: 1000 });
          if (queryOutput.includes('key[50]=down') || queryOutput.includes('key[62]=down')) {
            isRecoveryMode = true;
            console.log('Leef Browser: Recovery Mode activated via Shift key (Linux).');
            break;
          }
        } catch (e) {
          // Ignore failures for specific devices and try next
        }
      }
    } catch (e) {
      console.error('Leef Browser: Shift key check failed on Linux:', e.message);
      isRecoveryMode = false;
    }
  }
}

// Start Shift-key check immediately in parallel with Electron/Chromium initialization
const keyCheckPromise = runKeyCheck();

let webContentsListenerRegistered = false;



function createWindow() {

  // Use persistent partition for webviews
  const sess = session.fromPartition('persist:leef-session');

  // Register unified onBeforeRequest and default-deny permission handlers on startup
  registerUnifiedBeforeRequest(sess);
  setupPermissionHandler(sess, globalSettings);
  setupPermissionHandler(session.defaultSession, globalSettings);

  if (process.platform === 'darwin') {
    const template = [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' }
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { role: 'selectAll' }
        ]
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      {
        label: 'Window',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          { role: 'front' },
          { type: 'separator' },
          { role: 'window' }
        ]
      }
    ];
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
  } else {
    Menu.setApplicationMenu(null);
  }

  const isLinux = process.platform === 'linux';
  mainWindow = new BrowserWindow({
    width: isRecoveryMode ? 900 : 1200,
    height: isRecoveryMode ? 550 : 800,
    minWidth: 800,
    minHeight: 500,
    resizable: !isRecoveryMode,
    center: true,
    frame: !isLinux,
    transparent: isLinux,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: path.join(__dirname, 'preload.cjs'),
      webviewTag: true,
      webSecurity: true,
      backgroundThrottling: false
      // NOTE: Do NOT set session here. The main window UI (localStorage for bookmarks,
      // settings, etc.) must use Electron's default session to persist correctly.
      // file:// URL localStorage in a named partition does not flush to disk in Electron.
      // Webviews set partition="persist:leef-session" independently via setAttribute().
    },
    titleBarStyle: isLinux ? undefined : 'hidden',
    titleBarOverlay: process.platform === 'win32' ? {
      color: '#5aef7e', // matches --topbar-bg in style.css exactly
      symbolColor: '#000000'
    } : false,
    ...(process.platform === 'darwin' ? {
      trafficLightPosition: { x: 12, y: 16 }
    } : {}),
    ...(!isLinux ? {
      backgroundColor: isRecoveryMode ? '#121212' : '#ebfbeb'
    } : {}),
    icon: path.join(__dirname, 'images/icon.png')
  });

  // Window state change handlers across all platforms
  mainWindow.on('maximize', () => {
    safeSend('window-state-changed', 'maximized');
  });
  mainWindow.on('unmaximize', () => {
    safeSend('window-state-changed', 'normal');
  });
  mainWindow.on('enter-full-screen', () => {
    if (!isLinux && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor('#000000'); // Fixes "see-through" gaps in fullscreen (v0.6.0)
    }
    safeSend('window-state-changed', 'fullscreen');
  });
  mainWindow.on('leave-full-screen', () => {
    if (!isLinux && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(isRecoveryMode ? '#121212' : '#ebfbeb');
    }
    safeSend('window-state-changed', mainWindow.isMaximized() ? 'maximized' : 'normal');
    safeSend('leave-fullscreen-force');

    // Workaround for macOS layout bug where hidden titleBarStyle causes the window bounds
    // to shift or hide the HTML tab bar upon exiting fullscreen. Forcing a resize reflow fixes it.
    if (process.platform === 'darwin') {
      const bounds = mainWindow.getBounds();
      mainWindow.setBounds({ ...bounds, height: bounds.height + 1 });
      setTimeout(() => {
        if (!mainWindow.isDestroyed()) {
          mainWindow.setBounds(bounds);
        }
      }, 50);
    }
  });

  // Decide if we are in dev or prod
  // For simplicity, we just load Vite's default dev server if running "npm run dev"
  // but if we are just running electron . we should load index.html
  if (isRecoveryMode) {
    mainWindow.loadFile('recovery.html');
  } else {
    mainWindow.loadFile('index.html');
  }

  mainWindow.webContents.setMaxListeners(30);

  // Handle fullscreen requests from webviews (e.g. YouTube fullscreen button)
  let wasMaximized = false;
  let normalBounds = null;

  // Handle fullscreen requests from webviews (e.g. YouTube fullscreen button)
  // Using webContents events directly is the most reliable approach
  mainWindow.webContents.on('enter-html-full-screen', () => {
    wasMaximized = mainWindow.isMaximized();
    try {
      normalBounds = mainWindow.getNormalBounds();
    } catch (e) {
      normalBounds = mainWindow.getBounds();
    }

    if (process.platform === 'win32') {
      mainWindow.setMenuBarVisibility(false);
      // Kill the "alpha bug" see-through borders by disabling resizing (v0.6.0)
      mainWindow.setResizable(false);
    }
    if (!isLinux && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor('#000000');
    }
    mainWindow.setFullScreen(true);
    safeSend('window-state-changed', 'fullscreen');
  });
  mainWindow.webContents.on('leave-html-full-screen', () => {
    mainWindow.setFullScreen(false);
    if (!isLinux && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(isRecoveryMode ? '#121212' : '#ebfbeb');
    }
    if (process.platform === 'win32') {
      mainWindow.setMenuBarVisibility(true);
      mainWindow.setResizable(true);

      if (wasMaximized) {
        mainWindow.maximize();
      } else if (normalBounds) {
        mainWindow.setBounds(normalBounds);
      }
      // Clean up to prevent memory "ghosting" (v0.6.0)
      normalBounds = null;
      wasMaximized = false;
    }
    safeSend('window-state-changed', mainWindow.isMaximized() ? 'maximized' : 'normal');
    safeSend('leave-fullscreen-force');
  });

  // Block DevTools in Critical Mode
  mainWindow.webContents.on('devtools-opened', () => {
    if (isCriticalMode) mainWindow.webContents.closeDevTools();
  });

  // Consolidated global shortcut handler for all webContents (v0.3.5)
  if (!webContentsListenerRegistered) {
    webContentsListenerRegistered = true;
    app.on('web-contents-created', (event, contents) => {
    contents.setMaxListeners(100);

    // Perf fix: Forcibly clear all listeners when the webview/contents is destroyed
    // Prevents "ghost" webContents from leaking memory if Electron's GC is delayed
    contents.once('destroyed', () => {
      contents.removeAllListeners();
    });

    contents.on('devtools-opened', () => {
      if (isCriticalMode) contents.closeDevTools();
    });

    // Webview HTML fullscreen synchronization
    contents.on('enter-html-full-screen', () => {
      if (mainWindow && !mainWindow.isFullScreen()) {
        mainWindow.setFullScreen(true);
      }
      safeSend('window-state-changed', 'fullscreen');
    });

    contents.on('leave-html-full-screen', () => {
      if (mainWindow && mainWindow.isFullScreen()) {
        mainWindow.setFullScreen(false);
      }
      safeSend('window-state-changed', mainWindow && mainWindow.isMaximized() ? 'maximized' : 'normal');
      safeSend('leave-fullscreen-force');
    });

    contents.on('before-input-event', (e, input) => {
      // Fullscreen Escape handling
      if (input.key === 'Escape' && input.type === 'keyDown') {
        if (mainWindow && mainWindow.isFullScreen()) {
          contents.executeJavaScript('if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); }').catch(() => { });
          mainWindow.setFullScreen(false);
          safeSend('leave-fullscreen-force');
        }
      }

      // Find in Page: Ctrl + F or F3
      if (((input.control && !input.shift && input.key.toLowerCase() === 'f') || input.key.toLowerCase() === 'f3') && input.type === 'keyDown') {
        if (isCriticalMode) { e.preventDefault(); return; }
        safeSend('trigger-find-in-page');
        e.preventDefault();
      }

      // Block all shortcuts in Critical Mode (except update-related if needed)
      if (isCriticalMode) {
        // Allow basic window controls if not handled here, but mostly lock down
        const allowedKeys = ['c', 'v', 'a', 'x']; // Copy paste
        if (input.control && !allowedKeys.includes(input.key.toLowerCase())) {
          e.preventDefault();
        }
      }

      // Offline Game: Ctrl + Shift + O
      if (input.control && input.shift && input.key.toLowerCase() === 'o' && input.type === 'keyDown') {
        safeSend('trigger-offline-game');
        e.preventDefault();
      }
    });

    // Navigation Restriction in Critical Mode
    contents.on('will-navigate', (event, navigationUrl) => {
      if (isCriticalMode) {
        try {
          const url = new URL(navigationUrl);
          if (!isAllowedInCriticalMode(navigationUrl)) {
            console.warn('Leef Browser: will-navigate blocked in Critical Mode:', navigationUrl);
            event.preventDefault();
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('critical-mode-blocked-nav');
          }
        } catch (e) {
          // If URL is invalid (e.g. some internal scheme), just block it in critical mode to be safe
          event.preventDefault();
        }
      }
    });


    // CSS Exorcist (Labs): Strip tracking pixels
    contents.on('did-stop-loading', () => {
      if (globalSettings.labs?.css_exorcist) {
        const exorcistCSS = `
          img[width="1"][height="1"], 
          img[style*="width: 1px"][style*="height: 1px"],
          img[style*="width:1px"][style*="height:1px"],
          iframe[width="1"][height="1"],
          iframe[style*="display: none"],
          [style*="opacity: 0"][style*="pointer-events: none"],
          [style*="opacity:0"][style*="pointer-events:none"] {
            display: none !important;
            visibility: hidden !important;
            width: 0 !important;
            height: 0 !important;
          }
        `;
        contents.insertCSS(exorcistCSS).catch(() => { });
      }
    });

    // DRM Detection: Triggered when Widevine/CDM is requested
    contents.on('select-key-system', (e, keySystem) => {
      if (globalSettings.labs?.block_drm) {
        // Block DRM is enabled — notify renderer to show warning, suppress DRM
        safeSend('drm-blocked', { webContentsId: contents.id, keySystem });
      } else {
        safeSend('drm-detected', { webContentsId: contents.id });
      }
    });
    });
  }
}

// Tracking domain lists
const AD_DOMAINS_STANDARD = [
  'doubleclick.net', 'google-analytics.com', 'googlesyndication.com',
  'facebook.net', 'analytics.twitter.com'
];
const AD_DOMAINS_STRICT = [
  ...AD_DOMAINS_STANDARD,
  'scorecardresearch.com', 'quantserve.com', 'taboola.com', 'outbrain.com',
  'adnxs.com', 'rubiconproject.com', 'openx.net', 'pubmatic.com',
  'criteo.com', 'amazon-adsystem.com', 'media.net', 'smartadserver.com',
  'hotjar.com', 'mouseflow.com', 'fullstory.com', 'mixpanel.com',
  'segment.com', 'heap.io', 'amplitude.com', 'intercom.io',
  'moatads.com', 'adsafeprotected.com', 'lijit.com', 'sovrn.com',
  'yimg.com', 'advertising.com', 'yieldmo.com', 'bounceexchange.com',
  'bluekai.com', 'exelator.com', 'tapad.com', 'liveramp.com'
];
const AD_DOMAINS_STANDARD_SET = new Set(AD_DOMAINS_STANDARD);
const AD_DOMAINS_STRICT_SET = new Set(AD_DOMAINS_STRICT);

ipcMain.on('apply-settings', async (event, settings) => {
  if (!isTrustedSender(event)) return;
  if (isRecoveryMode || !settings || typeof settings !== 'object') return;
  globalSettings = settings;

  const sess = session.fromPartition('persist:leef-session');

  let acceptLang = 'en-US,en';
  if (settings.language === 'en-gb') acceptLang = 'en-GB,en;q=0.9';
  if (settings.language === 'en-ca') acceptLang = 'en-CA,en;q=0.9';
  if (settings.language === 'fr') acceptLang = 'fr-FR,fr,en;q=0.9';
  if (settings.language === 'es') acceptLang = 'es-ES,es,en;q=0.9';
  if (settings.language === 'nl') acceptLang = 'nl-NL,nl,en;q=0.9';
  if (settings.language === 'it') acceptLang = 'it-IT,it,en;q=0.9';

  // Custom User Agent & Language
  const DEFAULT_UA = sess.getUserAgent().replace(/Leef\s?Browser\/[0-9.]+\s?/gi, '').replace(/Electron\/[0-9.]+\s/g, '');
  let ua = settings.customUa || DEFAULT_UA;

  if (!settings.customUa && !(settings.labs?.fingerprint_master && settings.labs?.stealth_ua)) {
    ua = `${DEFAULT_UA} Leef Browser/${app.getVersion()}`;
  }

  console.log('Applying User Agent:', ua);
  sess.setUserAgent(ua, acceptLang);

  // Initialize Ghostery if Comprehensive mode is selected
  if (settings.adBlockerMode === 'comprehensive') {
    await initAdBlocker(true).catch(err => console.error('Background AdBlocker init failed:', err));
  } else {
    await initAdBlocker(false).catch(err => console.error('Background AdBlocker disable failed:', err));
  }

  // Always register our unified onBeforeRequest handler so Critical Mode and
  // domain boundary checks are enforced even when Comprehensive AdBlocker is enabled.
  registerUnifiedBeforeRequest(sess);

  // HTTPS-Only + AI Blocking via onBeforeSendHeaders — works alongside Ghostery
  sess.webRequest.onBeforeSendHeaders(null);
  sess.webRequest.onBeforeSendHeaders((details, callback) => {
    const url = details.url || '';

    if (isCriticalMode || settings.criticalMode) {
      if (!isAllowedInCriticalMode(url)) {
        return callback({ cancel: true });
      }
    }

    if (url.startsWith('about:') || url.startsWith('file:') || url.startsWith('data:') || url.startsWith('blob:')) {
      return callback({ cancel: false });
    }

    const headers = details.requestHeaders || {};
    delete headers['X-SafeSearch-Enforced'];
    delete headers['X-Google-SafeSearch'];
    delete headers['X-Youtube-Edu-Filter'];
    delete headers['YouTube-Restrict'];
    delete headers['Accept-Language'];

    // Strip Google Telemetry Headers (X-Client-Data)
    if (headers['X-Client-Data']) delete headers['X-Client-Data'];
    if (headers['x-client-data']) delete headers['x-client-data'];
    headers['Accept-Language'] = acceptLang;

    // Stealth User Agent (Header Fallback)
    if (settings.labs?.fingerprint_master && settings.labs?.stealth_ua && headers['User-Agent']) {
      headers['User-Agent'] = headers['User-Agent'].replace(/Leef\s?Browser\/[0-9.]+\s?/gi, '');
    }

    // DNT Header (Labs)
    if (settings.labs?.fingerprint_master && settings.labs?.dnt_header) {
      headers['DNT'] = '1';
    }

    // Global Privacy Control (GPC)
    if (settings.gpc !== false && (url.startsWith('http:') || url.startsWith('https:'))) {
      headers['Sec-GPC'] = '1';
    }

    callback({ requestHeaders: headers });
  });

  // HTTPS-Only redirect + AI blocking via onBeforeRequest complement
  const isBlockAI = settings.blockAIOverview === 'deep' || settings.blockAIOverview === 'hide' || settings.blockAIOverview === true;
  if (settings.httpsOnly || isBlockAI || settings.labs?.force_safe_off) {
    if (mainWindow) {
      safeSend('apply-url-rules', {
        httpsOnly: settings.httpsOnly,
        blockAIOverview: settings.blockAIOverview,
        forceSafeOff: settings.labs?.force_safe_off
      });
    }
  }

  // Unified Permission Request Handler (Default-Deny)
  setupPermissionHandler(sess, settings);
  setupPermissionHandler(session.defaultSession, settings);

  // Proxy Settings
  if (settings.proxyUrl) {
    sess.setProxy({ proxyRules: settings.proxyUrl });
  } else {
    sess.setProxy({ proxyRules: 'direct://' });
  }

  // DNS over HTTPS (DoH) using Cloudflare (1.1.1.1)
  try {
    if (settings.dohToggle) {
      app.configureHostResolver({
        secureDnsMode: 'secure',
        secureDnsServers: [settings.dohServer || 'https://cloudflare-dns.com/dns-query']
      });
    } else {
      app.configureHostResolver({
        secureDnsMode: 'automatic'
      });
    }
  } catch (e) {
    console.error('Failed to configure Host Resolver for DoH:', e);
  }
});

ipcMain.on('set-dns', (event, url) => {
  if (!isTrustedSender(event)) return;
  try {
    if (url) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') return;
      app.configureHostResolver({
        secureDnsMode: 'secure',
        secureDnsServers: [parsed.href]
      });
    } else {
      app.configureHostResolver({
        secureDnsMode: 'automatic'
      });
    }
  } catch (e) {
    console.error('Failed to configure custom DNS from plugin:', e);
  }
});

ipcMain.on('refresh-adblock', async (event) => {
  if (!isTrustedSender(event)) return;
  // Force re-download by deleting cache and re-initializing
  const cachePath = path.normalize(path.join(app.getPath('userData'), 'adblock-engine-v3.bin'));
  if (fs.existsSync(cachePath)) fs.unlinkSync(cachePath);
  adblockerEnabled = false;
  adblockerLoading = false;
  if (blocker) {
    try { blocker.disableBlockingInSession(session.fromPartition('persist:leef-session')); } catch (e) { }
    blocker = null;
  }
  safeSend('adblock-status', 'syncing');
  await initAdBlocker(true);
  safeSend('adblock-status', 'updated');
});

ipcMain.on('manual-update-check', (event) => {
  if (!isTrustedSender(event)) return;
  checkForUpdates(true);
});

ipcMain.on('restart-to-update', (event) => {
  if (!isTrustedSender(event)) return;
  if (process.platform === 'darwin') {
    installMacUpdateAndRestart(true);
    return;
  }
  clearPendingUpdateDir();
  if (updateState.downloadedViaAutoUpdater) {
    autoUpdater.quitAndInstall(false, true);
  } else if (updateState.stagedInstallerPath && fs.existsSync(updateState.stagedInstallerPath)) {
    const child = spawn(updateState.stagedInstallerPath, ['--updated'], {
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    app.quit();
  } else {
    autoUpdater.quitAndInstall(false, true);
  }
});

ipcMain.on('relaunch-app', (event) => {
  if (!isTrustedSender(event)) return;
  app.relaunch();
  app.exit();
});

ipcMain.on('start-download', async (event) => {
  if (!isTrustedSender(event)) return;
  if (hasValidStagedUpdate()) {
    safeSend('update-downloaded', getPublicUpdateState());
    broadcastUpdateState();
    return;
  }
  if (updateState.status === 'downloading') {
    safeSend('update-download-progress', getPublicUpdateState());
    broadcastUpdateState();
    return;
  }
  if (process.platform === 'darwin') {
    await downloadMacUpdate();
    return;
  }
  try {
    updateState.status = 'downloading';
    updateState.percent = 0;
    broadcastUpdateState();
    await autoUpdater.downloadUpdate();
  } catch (err) {
    console.error('Update download failed:', err);
    updateState.status = 'error';
    safeSend('update-available', 'error');
    broadcastUpdateState();
  }
});

ipcMain.on('permission-response', (event, data) => {
  if (!isTrustedSender(event)) return;
  if (data && data.id && Object.prototype.hasOwnProperty.call(permissionCallbacks, data.id)) {
    permissionCallbacks[data.id](Boolean(data.granted));
    delete permissionCallbacks[data.id];
  }
});

ipcMain.on('update-closed-tabs-count', (event, count) => {
  if (!isTrustedSender(event)) return;
  closedTabsCount = Number(count) || 0;
});

ipcMain.on('recovery-action', async (event, action) => {
  if (!isTrustedSender(event)) return;
  if (!mainWindow) return;

  switch (action) {
    case 'reset-config':
      const sess = session.fromPartition('persist:leef-session');
      await sess.clearStorageData({ storages: ['localstorage'] });
      await session.defaultSession.clearStorageData({ storages: ['localstorage'] });
      app.relaunch();
      app.exit();
      break;

    case 'rebuild-appdata':
      const fullSess = session.fromPartition('persist:leef-session');
      await fullSess.clearStorageData();
      await fullSess.clearCache();
      await session.defaultSession.clearStorageData();
      await session.defaultSession.clearCache();
      app.relaunch();
      app.exit();
      break;

    case 'reset-window':
      mainWindow.center();
      break;

    case 'expand-window':
      mainWindow.setSize(900, 750, true);
      break;

    case 'open-appdata':
      shell.openPath(app.getPath('userData'));
      break;

    case 'save-diagnostic-log':
      await generateDiagnosticLog(startupError);
      break;

    case 'show-diagnostic-log':
      const logFile = path.normalize(path.join(app.getPath('userData'), 'leef-diagnostic.txt'));
      if (fs.existsSync(logFile)) {
        shell.showItemInFolder(logFile);
      }
      break;

    case 'open-github':
      const githubUrl = 'https://github.com/git-QTech/leef/issues';
      if (process.platform === 'win32') {
        try {
          execSync(`powershell -Command "Start-Process 'msedge.exe' -ArgumentList '${githubUrl}'"`);
        } catch (e) {
          shell.openExternal(githubUrl);
        }
      } else {
        shell.openExternal(githubUrl);
      }
      break;

    case 'continue':
      app.relaunch();
      app.exit();
      break;
  }
});

// Dynamic Localization for Main Process Context Menus (loaded lazily per language)
const MAIN_LOCALES = {};
const LOCALES_DIR = path.join(__dirname, 'locales');

function ensureMainLocale(lang) {
  const code = (lang || 'en').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MAIN_LOCALES, code)) {
    return MAIN_LOCALES[code];
  }
  const baseCode = code.includes('-') ? code.split('-')[0] : code;
  for (const candidate of [code, baseCode]) {
    if (Object.prototype.hasOwnProperty.call(MAIN_LOCALES, candidate)) {
      if (candidate === code) return MAIN_LOCALES[candidate];
      continue;
    }
    const filePath = path.join(LOCALES_DIR, `${candidate}.json`);
    try {
      if (fs.existsSync(filePath)) {
        MAIN_LOCALES[candidate] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (candidate === code) return MAIN_LOCALES[candidate];
      } else {
        MAIN_LOCALES[candidate] = null;
      }
    } catch (e) {
      MAIN_LOCALES[candidate] = null;
    }
  }
  return MAIN_LOCALES[code] || MAIN_LOCALES[baseCode] || null;
}

function tMain(key, lang = 'en', params = null) {
  if (!key) return '';
  const l = (lang || 'en').toLowerCase();

  // Extract emoji prefix if present (e.g. "⬅️ Back" -> prefix "⬅️ ", searchKey "Back")
  const emojiMatch = key.match(/^([\p{Extended_Pictographic}\u2600-\u27BF\uFE0F\s]+)(.+)$/u);
  const prefix = emojiMatch ? emojiMatch[1] : '';
  const searchKey = emojiMatch ? emojiMatch[2].trim() : key;

  let trans = null;
  const targetLocale = ensureMainLocale(l);
  if (targetLocale) {
    trans = targetLocale[key] || targetLocale[searchKey];
  }
  if (!trans && l !== 'en') {
    const enLocale = ensureMainLocale('en');
    if (enLocale) {
      trans = enLocale[key] || enLocale[searchKey];
    }
  }

  let finalStr = trans || key;
  if (prefix && trans && !trans.startsWith(prefix.trim())) {
    finalStr = prefix + trans;
  }

  if (params && typeof params === 'object') {
    for (const [pKey, pVal] of Object.entries(params)) {
      finalStr = finalStr.replace(new RegExp(`\\{${pKey}\\}`, 'g'), pVal);
    }
  }

  return finalStr;
}

ipcMain.on('show-context-menu', (event, params) => {
  if (!isTrustedSender(event) || !params || typeof params !== 'object') return;
  const lang = params.lang || 'en';
  const targetLang = lang.split('-')[0];
  const menu = new Menu();

  // Navigation Group
  if (!params.isBrowserUI) {
    menu.append(new MenuItem({
      label: tMain('⬅️ Back', lang),
      accelerator: 'Alt+Left',
      enabled: (params.editFlags && params.editFlags.canGoBack) || params.canGoBack,
      click: () => event.sender.send('context-menu-command', { command: 'go-back' })
    }));
    menu.append(new MenuItem({
      label: tMain('➡️ Forward', lang),
      accelerator: 'Alt+Right',
      enabled: (params.editFlags && params.editFlags.canGoForward) || params.canGoForward,
      click: () => event.sender.send('context-menu-command', { command: 'go-forward' })
    }));
    menu.append(new MenuItem({
      label: tMain('🔄 Reload', lang),
      accelerator: 'CmdOrCtrl+R',
      click: () => event.sender.send('context-menu-command', { command: 'reload' })
    }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  // Link actions
  if (params.linkURL && isSafeHttpUrl(params.linkURL)) {
    menu.append(new MenuItem({
      label: tMain('🔗 Open Link in New Tab', lang),
      click: () => event.sender.send('context-menu-command', { command: 'create-tab', url: params.linkURL })
    }));
    menu.append(new MenuItem({
      label: tMain('📋 Copy Link Address', lang),
      click: () => clipboard.writeText(params.linkURL)
    }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  // Image actions
  if ((params.hasImageContents || params.mediaType === 'image') && isSafeHttpUrl(params.srcURL)) {
    menu.append(new MenuItem({
      label: tMain('🖼️ Open Image in New Tab', lang),
      click: () => event.sender.send('context-menu-command', { command: 'create-tab', url: params.srcURL })
    }));
    menu.append(new MenuItem({
      label: tMain('💾 Save Image As...', lang),
      click: () => {
        if (mainWindow && isSafeHttpUrl(params.srcURL)) mainWindow.webContents.downloadURL(params.srcURL);
      }
    }));
    menu.append(new MenuItem({
      label: tMain('🔍 Search Image on Google', lang),
      click: () => {
        const searchUrl = `https://www.google.com/searchbyimage?image_url=${encodeURIComponent(params.srcURL)}`;
        event.sender.send('context-menu-command', { command: 'create-tab', url: searchUrl });
      }
    }));
    menu.append(new MenuItem({
      label: tMain('📋 Copy Image', lang),
      click: () => event.sender.send('context-menu-command', { command: 'copy-image', x: params.x, y: params.y })
    }));
    menu.append(new MenuItem({
      label: tMain('🔗 Copy Image Address', lang),
      click: () => clipboard.writeText(params.srcURL)
    }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  // Text selection actions
  if (params.selectionText) {
    const cleanText = params.selectionText.trim();
    const displaySelection = cleanText.length > 15 ? cleanText.substring(0, 15) + '...' : cleanText;

    menu.append(new MenuItem({
      label: tMain('🔍 Search Google for "{query}"', lang, { query: displaySelection }),
      click: () => event.sender.send('context-menu-command', { command: 'search-google', text: cleanText })
    }));

    const translateLabel = targetLang === 'nl' ? '🌐 Vertalen naar het Nederlands' :
      (targetLang === 'de' ? '🌐 Auf Deutsch übersetzen' :
        (targetLang === 'fr' ? '🌐 Traduire en français' :
          (targetLang === 'es' ? '🌐 Traducir al español' :
            tMain('🌐 Translate to English', lang))));

    menu.append(new MenuItem({
      label: translateLabel,
      click: () => {
        const translateUrl = `https://translate.google.com/?sl=auto&tl=${encodeURIComponent(targetLang)}&text=${encodeURIComponent(cleanText)}&op=translate`;
        event.sender.send('context-menu-command', { command: 'create-tab', url: translateUrl });
      }
    }));

    // AI Analysis (Labs)
    if (globalSettings.labs?.slop_scanner) {
      menu.append(new MenuItem({
        label: tMain('✨ Analyze AI Heuristics', lang),
        click: () => event.sender.send('context-menu-command', { command: 'check-slop', text: cleanText })
      }));
    }

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({ label: tMain('📋 Copy', lang), role: 'copy' }));
    menu.append(new MenuItem({
      label: tMain('📝 Raw Copy (No formatting)', lang),
      click: () => clipboard.writeText(cleanText)
    }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  // Input actions (if editable)
  if (params.isEditable) {
    menu.append(new MenuItem({ label: tMain('✂️ Cut', lang), role: 'cut' }));
    menu.append(new MenuItem({ label: tMain('📋 Copy', lang), role: 'copy' }));
    menu.append(new MenuItem({ label: tMain('📥 Paste', lang), role: 'paste' }));
    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({ label: tMain('✅ Select All', lang), role: 'selectAll' }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  // Page Global Actions
  if (!params.selectionText && !params.linkURL && !params.mediaType && !params.isBrowserUI) {
    menu.append(new MenuItem({
      label: tMain('💾 Save Page As...', lang),
      accelerator: 'CmdOrCtrl+S',
      click: () => event.sender.send('context-menu-command', { command: 'save-page' })
    }));
    menu.append(new MenuItem({
      label: tMain('🖨️ Print...', lang),
      accelerator: 'CmdOrCtrl+P',
      click: () => event.sender.send('context-menu-command', { command: 'print' })
    }));
    menu.append(new MenuItem({ type: 'separator' }));
    menu.append(new MenuItem({
      label: tMain('📄 View Page Source', lang),
      accelerator: 'CmdOrCtrl+U',
      click: () => event.sender.send('context-menu-command', { command: 'view-source' })
    }));
  }

  if (!isCriticalMode && (!params.isBrowserUI || isDev)) {
    menu.append(new MenuItem({
      label: tMain('🛠️ Inspect Element', lang),
      accelerator: 'F12',
      click: () => {
        const targetContents = params.webContentsId ? webContents.fromId(params.webContentsId) : event.sender;
        if (targetContents) {
          targetContents.inspectElement(params.x, params.y);
          if (targetContents.isDevToolsOpened()) {
            targetContents.devToolsWebContents.focus();
          }
        }
      }
    }));
  }

  const win = BrowserWindow.fromWebContents(event.sender);
  menu.popup({ window: win });
});

ipcMain.on('show-tab-context-menu', (event, data) => {
  if (!isTrustedSender(event) || !data || typeof data !== 'object') return;
  const lang = data.lang || 'en';
  const menu = new Menu();

  if (data.tabId) {
    menu.append(new MenuItem({
      label: tMain('🔄 Reload Tab', lang),
      click: () => event.sender.send('tab-command', { command: 'reload', tabId: data.tabId })
    }));

    menu.append(new MenuItem({
      label: tMain('📑 Duplicate Tab', lang),
      click: () => event.sender.send('tab-command', { command: 'duplicate', tabId: data.tabId })
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: data.isPinned ? tMain('📍 Unpin Tab', lang) : tMain('📌 Pin Tab', lang),
      click: () => event.sender.send('tab-command', { command: 'toggle-pin', tabId: data.tabId })
    }));

    menu.append(new MenuItem({
      label: data.isMuted ? tMain('🔊 Unmute Tab', lang) : tMain('🔇 Mute Tab', lang),
      click: () => event.sender.send('tab-command', { command: 'toggle-mute', tabId: data.tabId })
    }));

    menu.append(new MenuItem({ type: 'separator' }));

    menu.append(new MenuItem({
      label: tMain('❌ Close Tab', lang),
      accelerator: 'CmdOrCtrl+W',
      click: () => event.sender.send('tab-command', { command: 'close', tabId: data.tabId })
    }));

    menu.append(new MenuItem({
      label: tMain('🚫 Close Other Tabs', lang),
      click: () => event.sender.send('tab-command', { command: 'close-others', tabId: data.tabId })
    }));

    menu.append(new MenuItem({
      label: tMain('➡️ Close Tabs to the Right', lang),
      click: () => event.sender.send('tab-command', { command: 'close-right', tabId: data.tabId })
    }));

    menu.append(new MenuItem({ type: 'separator' }));
  } else {
    menu.append(new MenuItem({
      label: tMain('➕ New Tab', lang),
      accelerator: 'CmdOrCtrl+T',
      click: () => event.sender.send('tab-command', { command: 'new-tab' })
    }));
    menu.append(new MenuItem({ type: 'separator' }));
  }

  menu.append(new MenuItem({
    label: tMain('🕒 Reopen Closed Tab', lang),
    enabled: closedTabsCount > 0,
    accelerator: 'CmdOrCtrl+Shift+T',
    click: () => event.sender.send('reopen-closed-tab')
  }));

  const win = BrowserWindow.fromWebContents(event.sender);
  menu.popup({ window: win });
});

ipcMain.on('show-item-in-folder', (event, targetPath) => {
  if (!isTrustedSender(event)) return;
  if (typeof targetPath !== 'string' || !targetPath) return;
  const resolved = path.resolve(targetPath);
  if (knownDownloadedFiles.has(resolved) && fs.existsSync(resolved)) {
    shell.showItemInFolder(resolved);
  } else {
    console.warn('Leef Security: Blocked show-item-in-folder for untracked path:', targetPath);
  }
});

ipcMain.on('pause-download', (event, id) => {
  if (!isTrustedSender(event)) return;
  const item = activeDownloads.get(id);
  if (item && !item.isPaused()) item.pause();
});

ipcMain.on('resume-download', (event, id) => {
  if (!isTrustedSender(event)) return;
  const item = activeDownloads.get(id);
  if (item && item.canResume()) item.resume();
});

ipcMain.on('cancel-download', (event, id) => {
  if (!isTrustedSender(event)) return;
  const item = activeDownloads.get(id);
  if (item) item.cancel();
});

ipcMain.on('retry-download', (event, url) => {
  if (!isTrustedSender(event)) return;
  if (mainWindow && !mainWindow.isDestroyed() && isSafeHttpUrl(url)) {
    mainWindow.webContents.downloadURL(url);
  }
});

ipcMain.on('clear-data', async (event) => {
  if (!isTrustedSender(event)) return;
  const sess = session.fromPartition('persist:leef-session');
  await sess.clearStorageData();
  await sess.clearCache();
});

ipcMain.on('clear-site-data', async (event, domain) => {
  if (!isTrustedSender(event)) return;
  if (!domain || typeof domain !== 'string') return;
  const sess = session.fromPartition('persist:leef-session');
  try {
    const baseDomain = domain.startsWith('www.') ? domain.slice(4) : domain;

    // Clear modern storage data (LocalStorage, IndexedDB, Cache, ServiceWorkers, etc)
    await sess.clearStorageData({ origin: 'https://' + domain });
    await sess.clearStorageData({ origin: 'http://' + domain });
    if (baseDomain !== domain) {
      await sess.clearStorageData({ origin: 'https://' + baseDomain });
      await sess.clearStorageData({ origin: 'http://' + baseDomain });
    }

    // Force clear all cookies that match the base domain (catches .domain.com subdomains)
    const cookies = await sess.cookies.get({ domain: baseDomain });
    for (const cookie of cookies) {
      let url = (cookie.secure ? 'https://' : 'http://') + cookie.domain + cookie.path;
      url = url.replace(/:\/\/\./, '://');
      await sess.cookies.remove(url, cookie.name);
    }

    // Flush the cookie store to disk to ensure immediate deletion
    await sess.cookies.flushStore();
  } catch (e) {
    console.error('Failed to clear site data:', e);
  }
});

ipcMain.on('generate-bug-log', (event, data = {}) => {
  if (!isTrustedSender(event)) return;
  const settings = (data && data.settings) || {};
  const labs = (data && data.labs) || {};
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `leef-diagnostics-${timestamp}.txt`;
    const downloadsPath = app.getPath('downloads');
    const filePath = path.normalize(path.join(downloadsPath, filename));

    const cpuInfo = os.cpus();
    const cpuModel = cpuInfo.length > 0 ? cpuInfo[0].model : 'Unknown CPU';
    const cpuCores = cpuInfo.length;

    const logContent = `--------------------------------------------------
LEEF BROWSER DIAGNOSTICS LOG
Generated: ${new Date().toLocaleString()}
--------------------------------------------------

IMPORTANT SECURITY WARNING:
Do not share this file with anyone except the official bug report form:
https://forms.gle/upGc1dvPYaoBw4o96
or email it directly to: contact.qtech@proton.me

This file contains your browser settings and system configuration.
It DOES NOT contain your history, passwords, or personal data.

--------------------------------------------------
APPLICATION INFO
--------------------------------------------------
Leef Version: ${app.getVersion()}
Chrome: ${process.versions.chrome}
Electron: ${process.versions.electron}
Node: ${process.versions.node}
Platform: ${getOSFriendlyName()} (${process.arch})

--------------------------------------------------
SYSTEM INFO
--------------------------------------------------
OS: ${getOSFriendlyName()} (${os.release()})
Total Memory: ${(os.totalmem() / (1024 * 1024 * 1024)).toFixed(2)} GB
Free Memory: ${(os.freemem() / (1024 * 1024 * 1024)).toFixed(2)} GB
CPU: ${cpuModel} (${cpuCores} cores)

--------------------------------------------------
BROWSER SETTINGS
--------------------------------------------------
${JSON.stringify(settings, null, 2)}

--------------------------------------------------
LABS / EXPERIMENTAL FLAGS
--------------------------------------------------
${JSON.stringify(labs, null, 2)}

--------------------------------------------------
END OF LOG
--------------------------------------------------`;

    fs.writeFileSync(path.normalize(filePath), logContent, 'utf8');
    knownDownloadedFiles.add(path.resolve(filePath));
    event.sender.send('bug-log-generated', { success: true, filename });
  } catch (error) {
    console.error('Failed to generate bug log:', error);
    event.sender.send('bug-log-generated', { success: false, error: error.message });
  }
});

ipcMain.on('set-cpu-throttle', (event, data) => {
  if (!isTrustedSender(event) || !data || typeof data !== 'object') return;
  const { webContentsId, factor } = data;
  if (factor < 1.0) console.log(`Leef Limiter: Setting CPU throttle for ${webContentsId} to ${factor}`);
  if (webContentsId) {
    const contents = webContents.fromId(webContentsId);
    if (contents && (!mainWindow || contents !== mainWindow.webContents)) {
      try {
        if (typeof contents.setBackgroundThrottling === 'function') {
          contents.setBackgroundThrottling(factor < 1.0);
        }
      } catch (e) {
        console.error('Failed to set background throttling:', e);
      }
    }
  }
});

ipcMain.on('capture-page', async (event, data) => {
  if (!isTrustedSender(event)) return;
  if (!mainWindow) return;
  try {
    const rect = data && data.rect ? data.rect : undefined;
    const image = await mainWindow.webContents.capturePage(rect);

    // Copy to clipboard
    clipboard.writeImage(image);

    const buffer = image.toPNG();
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `Leef_Screenshot_${timestamp}.png`;
    const filePath = path.normalize(path.join(app.getPath('downloads'), filename));

    const dlId = 'screenshot-' + Date.now();
    const size = buffer.length;

    safeSend('download-status', {
      id: dlId,
      name: filename,
      url: 'leef://screenshot',
      status: 'started',
      total: size
    });

    fs.writeFileSync(path.normalize(filePath), buffer);
    knownDownloadedFiles.add(path.resolve(filePath));

    safeSend('download-status', {
      id: dlId,
      status: 'completed',
      path: filePath,
      received: size,
      total: size
    });

    event.sender.send('screenshot-captured', { success: true, filePath, filename });
  } catch (error) {
    console.error('Failed to capture page:', error);
    event.sender.send('screenshot-captured', { success: false, error: error.message });
  }
});


ipcMain.on('set-default-browser', (event) => {
  if (!isTrustedSender(event)) return;
  app.setAsDefaultProtocolClient('http');
  app.setAsDefaultProtocolClient('https');
});

app.on('web-contents-created', (event, contents) => {
  const handleWindowOpen = ({ url, features, disposition }) => {
    if (!isSafeHttpUrl(url)) {
      console.warn('Blocking window.open for non-HTTP(S) URL:', url);
      return { action: 'deny' };
    }

    let requesterHost = '';
    let targetHost = '';
    try { requesterHost = new URL(contents.getURL()).hostname; } catch (e) { }
    try { targetHost = new URL(url).hostname; } catch (e) { }

    if (!requesterHost && targetHost) {
      requesterHost = targetHost;
    }

    // Check blocklist first
    if (blockedPopupDomains.has(requesterHost) || (targetHost && blockedPopupDomains.has(targetHost))) {
      console.log('Silently blocking popup due to blocklist:', url);
      return { action: 'deny' };
    }

    // Check allowlist
    const isAllowed = allowedPopupDomains.has(requesterHost) || (targetHost && allowedPopupDomains.has(targetHost));

    // 1. Detect if this is a legitimate popup (typical for Login/OAuth)
    const isPopup = (features && features.length > 0);

    const lowerUrl = url.toLowerCase();
    const isAuth = lowerUrl.includes('accounts.google.com') ||
      lowerUrl.includes('auth.services.adobe.com') ||
      lowerUrl.includes('oauth') ||
      lowerUrl.includes('authorize') ||
      lowerUrl.includes('login') ||
      lowerUrl.includes('signin') ||
      lowerUrl.includes('signup');

    if (isPopup) {
      if (isAllowed || isAuth) {
        console.log('Allowing popup for:', url);
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            backgroundColor: '#1c1c1c',
            icon: path.join(__dirname, 'images/icon.png'),
            webPreferences: {
              partition: 'persist:leef-session',
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              webSecurity: true
            }
          }
        };
      } else {
        console.log('Blocking popup attempt for:', url, 'from requester:', requesterHost);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('popup-blocked', { url, requester: requesterHost });
        }
        return { action: 'deny' };
      }
    }

    // 2. Default: Treat as a standard link and open in a Leef Tab
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('open-new-tab', url);
    }
    return { action: 'deny' };
  };

  contents.setWindowOpenHandler(handleWindowOpen);

  contents.on('before-input-event', (event, input) => {
    const isReload = ((input.control || input.meta) && input.key.toLowerCase() === 'r') || input.key === 'F5';
    if (isReload) {
      event.preventDefault();
      if (input.type === 'keyDown' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('context-menu-command', { command: 'reload' });
      }
    }
  });


  // Enforce strict security preferences on all attached <webview> guests
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    delete webPreferences.preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInWorker = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.plugins = false;
    webPreferences.webSecurity = true;

    if (params && params.src) {
      try {
        const parsed = new URL(params.src);
        const proto = parsed.protocol.toLowerCase();
        if (proto === 'file:') {
          const expectedOffline = '/' + path.join(__dirname, 'offline.html').replace(/\\/g, '/').replace(/^\/+/, '');
          const actualPath = decodeURIComponent(parsed.pathname).replace(/\\/g, '/');
          if (actualPath.toLowerCase() !== expectedOffline.toLowerCase()) {
            event.preventDefault();
          }
        } else if (proto !== 'http:' && proto !== 'https:' && proto !== 'about:' && proto !== 'view-source:') {
          event.preventDefault();
        }
      } catch (e) {
        event.preventDefault();
      }
    }
  });

  // Explicitly enforce tab redirection on Webviews (Electron 30+ strict requirement)
  contents.on('did-attach-webview', (e, webContents) => {
    webContents.setWindowOpenHandler(handleWindowOpen);
  });
});


app.whenReady().then(async () => {
  try {
    await keyCheckPromise;
    cleanupAndRestoreUpdateState();
    createWindow();
    setImmediate(() => ensureMainLocale(globalSettings.language || 'en'));

    // Unified Download Manager (v0.1.5) - Initialized once on boot

    session.fromPartition('persist:leef-session').on('will-download', (event, item) => {
      const filename = item.getFilename() || 'Downloading file...';
      const totalBytes = item.getTotalBytes();

      if (globalSettings.askDownload) {
        item.setSaveDialogOptions({
          title: 'Save File',
          defaultPath: filename,
          buttonLabel: 'Save'
        });
      }

      const dlId = String(item.getStartTime());
      activeDownloads.set(dlId, item);

      // Send initial "started" event
      safeSend('download-status', {
        id: dlId,
        name: filename,
        url: item.getURL(),
        status: 'started',
        total: totalBytes
      });


      let lastProgressSent = 0;

      item.on('updated', (event, state) => {
        if (state === 'interrupted') {
          safeSend('download-status', { id: dlId, status: 'interrupted' });
        } else if (state === 'progressing') {
          if (item.isPaused()) {
            safeSend('download-status', { id: dlId, status: 'paused' });
          } else {
            // Throttle progress IPC updates to once per 80ms to avoid flooding renderer
            const received = item.getReceivedBytes();
            const total = item.getTotalBytes();
            const now = Date.now();
            if ((total > 0 && received === total) || now - lastProgressSent >= 80) {
              lastProgressSent = now;
              safeSend('download-status', {
                id: dlId,
                received,
                total,
                status: 'progressing',
                state: state
              });
            }
          }
        }
      });


      item.once('done', (event, state) => {
        activeDownloads.delete(dlId);
        if (state === 'completed') {
          const savePath = item.getSavePath();
          if (savePath) {
            knownDownloadedFiles.add(path.resolve(savePath));
          }
          safeSend('download-status', {
            id: dlId,
            status: 'completed',
            path: savePath
          });
        } else {
          safeSend('download-status', { id: dlId, status: state === 'cancelled' ? 'cancelled' : 'failed' });
        }

      });


    });

    // Load initial adblocker if enabled in local storage (simplified for main process)
    // We'll wait for the renderer to apply-settings on boot, but we can check for updates
    if (!isRecoveryMode) {
      setTimeout(() => {
        if (hasValidStagedUpdate()) {
          safeSend('update-downloaded', getPublicUpdateState());
          broadcastUpdateState();
        } else if (globalSettings.autoCheckUpdates !== false) {
          checkForUpdates();
        }
      }, 3000);
    }
  } catch (err) {
    console.error('CRITICAL STARTUP ERROR:', err);
    isRecoveryMode = true;
    startupError = err.stack || err.message;
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      mainWindow.loadFile('recovery.html');
    }
  }

  if (process.platform === 'darwin') {
    app.on('before-quit', () => {
      if (hasValidStagedUpdate() && !macQuitInstallTriggered) {
        installMacUpdateAndRestart(false);
      }
    });
  }

  app.on('activate', function () {

    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('second-instance', (event, commandLine, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('update-popup-rules', (event, data) => {
  if (!isTrustedSender(event) || !data || typeof data !== 'object') return;
  const { allowed, blocked } = data;
  allowedPopupDomains = new Set(Array.isArray(allowed) ? allowed : []);
  blockedPopupDomains = new Set(Array.isArray(blocked) ? blocked : []);
  console.log('Main Process: Updated popup rules. Allowed:', allowedPopupDomains.size, 'Blocked:', blockedPopupDomains.size);
});

ipcMain.on('open-popup-window', (event, url) => {
  if (!isTrustedSender(event)) return;
  if (!isSafeHttpUrl(url)) {
    console.warn('Main Process: Blocked popup window for non-HTTP(S) URL:', url);
    return;
  }
  console.log('Main Process: Explicitly opening popup window for:', url);
  const popupWin = new BrowserWindow({
    width: 800,
    height: 600,
    backgroundColor: '#1c1c1c',
    icon: path.join(__dirname, 'images/icon.png'),
    webPreferences: {
      partition: 'persist:leef-session',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  popupWin.webContents.setWindowOpenHandler(({ url: nestedUrl, features }) => {
    if (!isSafeHttpUrl(nestedUrl)) {
      return { action: 'deny' };
    }
    const isPopup = (features && features.length > 0);
    if (isPopup) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        let requesterHost = '';
        try { requesterHost = new URL(popupWin.webContents.getURL()).hostname; } catch (e) { }
        mainWindow.webContents.send('popup-blocked', { url: nestedUrl, requester: requesterHost });
      }
      return { action: 'deny' };
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('open-new-tab', nestedUrl);
    }
    return { action: 'deny' };
  });

  popupWin.loadURL(url);
});

ipcMain.on('exit-html-fullscreen', (event) => {
  if (!isTrustedSender(event)) return;
  if (mainWindow && mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false);
  }
  safeSend('leave-fullscreen-force');
});
