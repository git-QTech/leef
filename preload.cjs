const { contextBridge, ipcRenderer } = require('electron');

// Security: IPC channel allowlists prevent a compromised renderer from
// invoking arbitrary main-process handlers. Every new channel MUST be
// explicitly added here.
const SEND_ALLOWLIST = [
  'apply-settings', 'manual-update-check', 'start-download', 'restart-to-update',
  'refresh-adblock', 'exit-app', 'set-critical-mode', 'permission-response',
  'show-context-menu', 'show-tab-context-menu', 'show-item-in-folder',
  'pause-download', 'resume-download', 'cancel-download', 'retry-download',
  'clear-data', 'clear-site-data', 'generate-bug-log', 'set-cpu-throttle',
  'capture-page', 'set-default-browser', 'recovery-action',
  'update-closed-tabs-count', 'open-downloaded-file',
  'update-popup-rules', 'open-popup-window', 'set-dns',
  'relaunch-app', 'window-minimize', 'window-maximize', 'window-close',
  'exit-html-fullscreen'
];

const ON_ALLOWLIST = [
  'update-available', 'update-download-progress', 'update-downloaded', 'update-state',
  'adblock-status', 'adblock-items-blocked-batch', 'download-status',
  'open-new-tab', 'context-menu-command', 'tab-command', 'reopen-closed-tab',
  'permission-request', 'drm-detected', 'drm-blocked', 'trigger-find-in-page',
  'trigger-offline-game', 'apply-url-rules', 'screenshot-captured',
  'bug-log-generated', 'critical-mode-blocked-nav', 'open-external-url',
  'focus-address-bar', 'popup-blocked', 'window-state-changed',
  'leave-fullscreen-force'
];

const INVOKE_ALLOWLIST = [
  'fetch-autocomplete', 'fetch-rss', 'fetch-espn'
];

const SEND_SYNC_ALLOWLIST = [
  'get-app-version', 'get-repo-slug', 'get-memory-usage', 'get-offline-path',
  'get-initial-url', 'get-update-state'
];

function isSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function isPrivilegedAppPage() {
  if (typeof window === 'undefined' || !window.location) return false;
  if (window.location.protocol !== 'file:') return false;
  const pathname = decodeURIComponent(window.location.pathname || '').replace(/\\/g, '/');
  return /(?:^|\/)(?:index|recovery)\.html$/i.test(pathname);
}

// Security: Only expose privileged leefAPI on local application UI pages (index.html / recovery.html)
if (isPrivilegedAppPage()) {
  contextBridge.exposeInMainWorld('leefAPI', {
    platform: process.platform,
    arch: process.arch,
    versions: {
      chrome: process.versions.chrome || '',
      electron: process.versions.electron || '',
      node: process.versions.node || ''
    },
    ipc: {
      send: (channel, ...args) => {
        if (SEND_ALLOWLIST.includes(channel)) {
          ipcRenderer.send(channel, ...args);
        } else {
          console.warn('Leef Security: Blocked IPC send on disallowed channel:', channel);
        }
      },
      on: (channel, callback) => {
        if (!ON_ALLOWLIST.includes(channel)) {
          console.warn('Leef Security: Blocked IPC on for disallowed channel:', channel);
          return () => { };
        }
        const sub = (_event, ...args) => callback({}, ...args);
        ipcRenderer.on(channel, sub);
        return () => ipcRenderer.removeListener(channel, sub);
      },
      invoke: (channel, ...args) => {
        if (INVOKE_ALLOWLIST.includes(channel)) {
          return ipcRenderer.invoke(channel, ...args);
        }
        console.warn('Leef Security: Blocked IPC invoke on disallowed channel:', channel);
        return Promise.reject(new Error('Disallowed channel'));
      },
      sendSync: (channel, ...args) => {
        if (SEND_SYNC_ALLOWLIST.includes(channel)) {
          return ipcRenderer.sendSync(channel, ...args);
        }
        console.warn('Leef Security: Blocked IPC sendSync on disallowed channel:', channel);
        return undefined;
      }
    },

    getMemoryUsage: () => {
      try {
        const rss = ipcRenderer.sendSync('get-memory-usage');
        if (typeof rss === 'number' && rss > 0) return rss;
        return process.memoryUsage().rss;
      } catch (e) {
        try { return process.memoryUsage().rss; } catch (_) { return 0; }
      }
    },

    getOfflinePath: () => {
      try {
        return ipcRenderer.sendSync('get-offline-path') || '';
      } catch (e) {
        return '';
      }
    },

    fetchRSS: (url, options) => {
      if (!isSafeHttpUrl(url)) {
        return Promise.reject(new Error('Blocked: Invalid or non-HTTP(S) URL'));
      }
      return ipcRenderer.invoke('fetch-rss', url, options);
    },

    fetchESPN: (url) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'site.api.espn.com') {
          return Promise.reject(new Error('Blocked: URL host not allowed for ESPN API'));
        }
      } catch (e) {
        return Promise.reject(new Error('Blocked: Invalid URL'));
      }
      return ipcRenderer.invoke('fetch-espn', url);
    }
  });
}
