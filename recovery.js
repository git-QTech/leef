import { TRANSLATIONS, t, applyLocalization } from './translations.js';

let lang = 'en';
try {
    const settings = JSON.parse(localStorage.getItem('leef_settings'));
    if (settings && settings.language) {
        lang = settings.language;
    }
} catch (e) {}

function translate(key, params) {
    if (t) return t(key, params, lang);
    if (lang !== 'en' && TRANSLATIONS[lang] && TRANSLATIONS[lang][key]) {
        return TRANSLATIONS[lang][key];
    }
    return key;
}

window.t = translate;

if (applyLocalization) {
    applyLocalization(document, lang);
}

// Translate card data-desc attributes safely
document.querySelectorAll('.card').forEach(card => {
    const desc = card.getAttribute('data-desc');
    if (desc) {
        if (desc.includes('NUCLEAR OPTION')) {
            const rawNuclear = "NUCLEAR OPTION: Clears EVERYTHING (Cache, Cookies, Sessions). Use only if nothing else works.";
            const trans = translate(rawNuclear);
            card.setAttribute('data-desc', trans);
            card.setAttribute('data-is-nuclear', 'true');
        } else {
            card.setAttribute('data-desc', translate(desc));
        }
    }
});

const ipcRenderer = (window.leefAPI && window.leefAPI.ipc)
    ? window.leefAPI.ipc
    : { send: () => {} };

const descEl = document.getElementById('action-desc');
const defaultDesc = () => translate('Hover over an option to see what it does');

document.querySelectorAll('.card').forEach(card => {
    card.addEventListener('mouseenter', () => {
        const desc = card.getAttribute('data-desc') || '';
        if (card.getAttribute('data-is-nuclear') === 'true' && desc.includes(':')) {
            descEl.textContent = '';
            const span = document.createElement('span');
            span.style.color = '#ff4444';
            span.style.fontWeight = 'bold';
            span.textContent = desc.split(':')[0] + ':';
            descEl.appendChild(span);
            descEl.appendChild(document.createTextNode(desc.substring(desc.indexOf(':') + 1)));
        } else {
            descEl.textContent = desc;
        }
    });
    card.addEventListener('mouseleave', () => {
        descEl.textContent = defaultDesc();
    });
});

document.getElementById('btn-reset-config').addEventListener('click', () => {
    const msg = translate('Are you sure? This will reset all settings and bookmarks.');
    if (confirm(msg)) {
        ipcRenderer.send('recovery-action', 'reset-config');
    }
});

document.getElementById('btn-rebuild-appdata').addEventListener('click', () => {
    const msg = translate('This will perform a full factory reset. All data will be lost. Continue?');
    if (confirm(msg)) {
        ipcRenderer.send('recovery-action', 'rebuild-appdata');
    }
});

document.getElementById('btn-reset-window').addEventListener('click', () => {
    ipcRenderer.send('recovery-action', 'reset-window');
    alert(translate('Window position reset! The browser will return to its default 1200x800 size on the next launch.'));
});

document.getElementById('btn-open-appdata').addEventListener('click', () => {
    ipcRenderer.send('recovery-action', 'open-appdata');
});

document.getElementById('btn-report-bug').addEventListener('click', () => {
    document.getElementById('bug-reporting').style.display = 'block';
    document.getElementById('btn-report-bug').style.borderColor = 'var(--accent-color)';
    ipcRenderer.send('recovery-action', 'expand-window');
});

document.getElementById('btn-save-log').addEventListener('click', () => {
    ipcRenderer.send('recovery-action', 'save-diagnostic-log');
    alert(translate('Diagnostic log saved to your AppData folder as leef-diagnostic.txt'));
    document.getElementById('bug-step-2').style.opacity = '1';
    document.getElementById('bug-step-2').style.pointerEvents = 'auto';
    document.getElementById('btn-save-log').innerText = translate('Log Saved ✓');
    document.getElementById('btn-save-log').style.background = 'rgba(76, 175, 80, 0.1)';

    // Enable Show in Folder
    document.getElementById('btn-show-log').style.opacity = '1';
    document.getElementById('btn-show-log').style.pointerEvents = 'auto';
});

document.getElementById('btn-show-log').addEventListener('click', () => {
    ipcRenderer.send('recovery-action', 'show-diagnostic-log');
});

const isWin = (window.leefAPI && window.leefAPI.platform === 'win32');
if (!isWin) {
    document.getElementById('btn-open-github').innerText = translate('Open GitHub');
}

document.getElementById('btn-open-github').addEventListener('click', () => {
    ipcRenderer.send('recovery-action', 'open-github');
});

document.getElementById('btn-copy-link').addEventListener('click', () => {
    const el = document.createElement('textarea');
    el.value = 'https://github.com/git-QTech/leef/issues';
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    document.body.removeChild(el);
    alert(translate('URL copied to clipboard!'));
});

document.getElementById('btn-continue').addEventListener('click', () => {
    ipcRenderer.send('recovery-action', 'continue');
});

