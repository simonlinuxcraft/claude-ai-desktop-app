'use strict';
const { app, BrowserWindow, WebContentsView, shell, Menu, Tray, globalShortcut, nativeImage, nativeTheme, dialog, Notification, session, ipcMain, net, screen, clipboard, powerMonitor, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, execFileSync, spawn } = require('child_process');
const { version } = require('./package.json');
const { getFilteredNotes, RELEASE_TITLES } = require('./release-notes');
const { bugReportStrings } = require('./bug-report-strings');
const { alive, cleanTabTitle, safeJson, escapeHtml, filterNotifications, scaleWindow, UI_SCALE_FLOOR, isClaudeAiOrigin, isPaymentFrameDomain, looksLikeOAuthUrl, validateAccelerator, THEME_MODES, resolveThemeMode, DESIGN_STYLES, resolveDesignStyle } = require('./utils/pure');

// Electron "Object has been destroyed" Error-Dialog abfangen
const _origErrorBox = dialog.showErrorBox;
dialog.showErrorBox = (title, content) => {
  if (typeof content === 'string' && content.includes('Object has been destroyed')) return;
  _origErrorBox(title, content);
};

// stdout/stderr EPIPE schlucken. Im Snap ist die stdio-Pipe oft geschlossen; ein
// console.* (z.B. aus electron-updater) wirft dann "write EPIPE" als Uncaught
// Exception und Electron zeigt den Crash-Dialog. Logging darf nie crashen.
process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') return; });
process.stderr.on('error', (e) => { if (e && e.code === 'EPIPE') return; });

// Auffanglinie fuer verwaiste Promise-Rejections (z.B. ein openExternal das doch
// durchrutscht), damit sie nicht als Crash-Dialog hochkommen. Nur loggen.
process.on('unhandledRejection', (e) => { try { console.error('unhandledRejection:', (e && e.message) || e); } catch {} });

if (app.isPackaged) process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';

// Sandbox-Fallback
// Falls die App ohne Wrapper startet (quitAndInstall, Doppelklick): chrome-sandbox ist meist
// nicht setuid, ohne den Switch crasht der Renderer. Muss vor app.whenReady() stehen.
app.commandLine.appendSwitch('no-sandbox');

// Single Instance
// exit statt quit: quit ist asynchron, der Init lief bis dahin komplett durch (Fenster,
// Tray, claude.ai in den Tabs) und das will-quit danach nahm den globalen Hotkey mit.
// Nach "Neustart" im Update-Dialog startet electron-updater das neue AppImage, waehrend die alte
// Instanz noch herunterfaehrt und den Lock haelt: nur dann bis zu 10 s nachfassen.
let gotInstanceLock = app.requestSingleInstanceLock();
for (let i = 0; !gotInstanceLock && process.env.APPIMAGE_SILENT_INSTALL && i < 20; i++) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  gotInstanceLock = app.requestSingleInstanceLock();
}
delete process.env.APPIMAGE_SILENT_INSTALL;
if (!gotInstanceLock) { app.exit(0); }

// Konstanten

const isDev = !app.isPackaged;
// Chrome reduziert seit v107 die UA-Version auf <major>.0.0.0 (UA Reduction). Die volle
// Build-Version (z.B. 146.0.7680.216) im UA sendet KEIN echter Chrome mehr; nacktes Chromium
// kommt durch die CF-Verifizierung, die App mit voller Version blieb haengen. Volle Version
// gehoert nur in Sec-Ch-Ua-Full-Version-List, nicht in den UA-String.
const chromeUA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;

// Wayland erkennen: clientseitige Toplevel-Positionierung wird vom Compositor
// ignoriert (kein xdg_positioner fuer toplevel). Alle x/y-Constructor-Params und
// setPosition()-Aufrufe sind unter Wayland No-ops; statt absoluter Koordinaten
// nutzen wir parent+center:true und ueberlassen die Platzierung dem Compositor.
const isWayland = process.platform === 'linux'
  && (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY);
// Reverse-DNS-App-ID: Wayland-app_id, X11-Fensterklasse und Identitaet am Portal. Ohne sie
// und ohne gleichnamige .desktop-Datei bindet das GlobalShortcuts-Portal nichts (GNOME 50:
// "App info not found"). Der Snap behaelt seine Identitaet, dort haengt die Zuordnung der
// Benachrichtigungen an CHROME_DESKTOP.
const APP_ID = 'io.github.simonlinuxcraft.DesktopForClaude';
// Ein AppImage, das aus einem Snap-Terminal startet, erbt SNAP und SNAP_NAME. APPIMAGE setzt nur die AppImage-Laufzeit.
const isSnap = !process.env.APPIMAGE && !!(process.env.SNAP_NAME || process.env.SNAP);
if (!isSnap) app.setDesktopName(`${APP_ID}.desktop`);
// Einstellung "X11 erzwingen" (Abhilfe bei Grafikfehlern unter nativem Wayland). Wirkt nur ueber
// die Starter (electron-launch, AppImage-Wrapper): ein appendSwitch von hier erreicht nur die
// Kindprozesse, der Hauptprozess steht dann schon auf Wayland und der GPU-Prozess stuerzt ab.
let forceX11 = false;
// Nativ, ausser jemand startet ausdruecklich mit --ozone-platform=x11.
const nativeWayland = isWayland && app.commandLine.getSwitchValue('ozone-platform') !== 'x11'
  && app.commandLine.getSwitchValue('ozone-platform-hint') !== 'x11' && process.env.ELECTRON_OZONE_PLATFORM_HINT !== 'x11';
// Globale Hotkeys gibt es nativ unter Wayland nur ueber das Portal, in Electron 44.5 noch
// nicht standardmaessig an.
if (nativeWayland) app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal,GlobalShortcutsPortalPreferredTrigger');
// Mit dem Wayland-Farbmanagement rechnet Chromium sRGB auf Gamma 2.2 um und hebt dunkle Toene an
// (gemessen: #050306 -> rgb 13,11,14), OLED wirkte grau. Ohne bleibt es wie unter X11.
if (nativeWayland) app.commandLine.appendSwitch('disable-features', 'WaylandWpColorManagerV1');
// Chromium behandelt eine vollstaendig verdeckte View wie eine versteckte. Vorgeladene Tabs liegen
// unter dem aktiven und erledigten ihre erste Arbeit deshalb erst beim ersten Klick (gemessen: 550
// bis 700 ms Skript, mit dem Schalter rund 30 ms). Versteckte Tabs bleiben versteckt.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const TAB_BAR_HEIGHT = 40;
const WINDOW_BORDER = 1; // dezenter Fensterrahmen: 1px der Tab-Bar-Border scheint im View-Inset durch
// Eckradius, mit dem Electron 43+ rahmenlose Fenster unter Linux rundet (gemessen an 44.5: 8px).
const CORNER_RADIUS = 8;
const POOL_SIZE = 2;
const MAX_CRASH_RELOADS = 3;
const CRASH_WINDOW_MS = 60_000;
const ONLINE_CHECK_MS = 60_000;
// Solange etwas fehlt, oefter pruefen: mit 60 s stand die Offline-Seite bis zu einer Minute
// nach der Rueckkehr des Netzes. Die Frist faengt kurze WLAN-Aussetzer ab.
const OFFLINE_CHECK_MS = 2000;
const OFFLINE_GRACE_MS = 3000;
// Wiederholversuche einer Offline-Seite, die von einem Ladefehler kommt (DNS, VPN, Captive
// Portal). net.isOnline() bleibt dabei true, die Online-Flanke kommt also nie.
const OFFLINE_RETRY_MS = [3000, 8000, 20000, 60000];
const UPDATE_CHECK_MS = 3_600_000;
const DOMAIN_CACHE_MAX = 50;
// Nachfuellen des Tab-Pools: kurz nach einer Entnahme, laenger nach einem Theme-/Stilwechsel.
const POOL_REFILL_MS = 1200;
const POOL_REFILL_AFTER_SWITCH_MS = 3000;
const POOL_REFILL_FIRST_TAB_MS = 2000;
// Eine stundenlang vorgeladene View zeigt eine veraltete Seitenleiste und einen alten Build.
const POOL_MAX_AGE_MS = 30 * 60_000;
// Laengstes Prompt, das Quick-Prompt und Clipboard-Chat annehmen. Dieselbe Zahl steht in
// preload-quickprompt.js: der Preload laeuft mit sandbox:true und kann utils/ nicht requiren.
const MAX_PROMPT_CHARS = 8000;
// Wie viele weggeklickte Notification-IDs im State bleiben, bevor die aeltesten fallen.
const MAX_DISMISSED_IDS = 200;
// Groessen, die im hicolor-Icon-Theme gepflegt werden.
const ICON_THEME_SIZES = ['512x512', '256x256', '128x128', '64x64', '48x48', '32x32', '16x16'];

// Live-Notification-System (GitHub-hosted JSON)
const NOTIFICATIONS_URL = 'https://raw.githubusercontent.com/simonlinuxcraft/claude-ai-desktop-app/main/notifications.json';
const NOTIFICATIONS_FETCH_MS = 6 * 60 * 60 * 1000;        // alle 6h
const NOTIFICATIONS_FIRST_FETCH_DELAY_MS = 8 * 1000;       // nach App-Start 8s warten
const NOTIFICATION_BANNER_HEIGHT = 36;
const MAX_NOTIFICATIONS_VISIBLE = 1;                        // ein Banner gleichzeitig

// Injected Scripts (aus Dateien geladen)

const NOTIFY_SCRIPT = fs.readFileSync(path.join(__dirname, 'inject', 'notify.js'), 'utf8');
const VERIFY_SCRIPT = fs.readFileSync(path.join(__dirname, 'inject', 'verify-banner.js'), 'utf8');
// theme-static.js zuerst: definiert window.cdThemeStatic, das theme.js nutzt. Dieselbe
// Quelle liefert das statische Sheet auch fuer den document-start-Preload (buildStaticCSS unten).
const THEME_STATIC_SRC = fs.readFileSync(path.join(__dirname, 'inject', 'theme-static.js'), 'utf8');
const THEME_SCRIPT = THEME_STATIC_SRC + '\n' + fs.readFileSync(path.join(__dirname, 'inject', 'theme.js'), 'utf8');
const { buildStaticCSS: cdBuildStaticCSS } = require(path.join(__dirname, 'inject', 'theme-static.js'));

// State

let mainWindow = null;
let tabs = [];
// Die Tab-Leiste spricht Tabs ueber id an, nicht ueber die Position: die kann sich zwischen Klick und IPC aendern.
let tabSeq = 0;
let lastTabId = 0;
const closedTabs = [];
const liveNotifications = new Set();
let findOpen = false;
let activeTabIndex = 0;
let isOnline = true;
let themeMode = 'dark';        // aus THEME_MODES, Reihenfolge dort ist der Cycle der Tab-Leiste
let oledIntroSeen = false;
let designStyle = 'modern';   // aus DESIGN_STYLES

// Tab-Pool (vorgeladene Views)
const viewPool = [];

// Helpers

function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

function throttle(fn, ms) {
  let last = 0, timer;
  return (...args) => {
    const now = Date.now();
    clearTimeout(timer);
    if (now - last >= ms) { last = now; fn(...args); }
    else { timer = setTimeout(() => { last = Date.now(); fn(...args); }, ms - (now - last)); }
  };
}

// Wartet hoechstens ms, damit ein haengender Renderer oder GPU-Prozess keinen Ablauf blockiert.
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })])
    .finally(() => clearTimeout(timer));
}

// Seitenskripte koennen window.open ohne Klick ausloesen: hoechstens 5 externe Oeffnungen je 10 s.
let externalOpens = [];
// shell.openExternal liefert ein Promise, das unter Snap rejecten kann (Portal/
// xdg-open nicht erreichbar). Ohne .catch wuerde daraus eine unhandled rejection.
function openExternalSafe(url) {
  const now = Date.now();
  externalOpens = externalOpens.filter(ts => now - ts < 10000);
  if (externalOpens.length >= 5) { console.warn('[nav] openExternal gedrosselt:', url); return; }
  externalOpens.push(now);
  try { const p = shell.openExternal(url); if (p && p.catch) p.catch(() => {}); } catch {}
}

// Notification kann unter striktem Confinement werfen; ein Throw aus einem async
// Callback oder Event-Handler waere sonst ein Uncaught-Exception-Crash.
function notify(opts) {
  try { new Notification(opts).show(); } catch {}
}

// i18n (multi-language)

const sysLang = (() => {
  // Wie gettext: LANGUAGE (erster Eintrag), LC_ALL, LC_MESSAGES, LANG; "C"/"POSIX" zaehlt nicht als Sprache.
  const l = ([(process.env.LANGUAGE || '').split(':')[0], process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG]
    .find(v => v && !/^(c|posix)(\.|$)/i.test(v)) || '').toLowerCase();
  const c = l.slice(0, 2);
  const code = { nb: 'no', nn: 'no', ms: 'id' }[c] || c;
  return Object.hasOwn(bugReportStrings, code) ? code : 'en';
})();

// Sprachwahl nach Systemsprache: de/fr/it wenn vorhanden, sonst Englisch-Fallback.
// fr/it sind optional - fehlt die Uebersetzung an einem Aufruf, greift en statt undefined.
function t(de, en, fr, it) {
  if (sysLang === 'de') return de;
  if (sysLang === 'fr') return fr != null ? fr : en;
  if (sysLang === 'it') return it != null ? it : en;
  return en;
}
// Release-Notes-Strings sind { de, en, fr?, it? }. localize() waehlt nach Systemsprache
// und faellt auf en (sonst de) zurueck.
function localize(field) {
  if (sysLang === 'de') return field.de || field.en || '';
  if (sysLang === 'fr') return field.fr || field.en || field.de || '';
  if (sysLang === 'it') return field.it || field.en || field.de || '';
  return field.en || field.de || '';
}


// Window-State (persistiert Größe, Position, Theme)

const stateFile = path.join(app.getPath('userData'), 'window-state.json');
let windowState = {};
let lastSavedState = '';
let tray = null;
let isQuitting = false;
const MAX_TABS = 20;   // so viele werden auch gespeichert; mehr anzulegen ging beim Neustart still verloren
let settingsWindow = null;
let designWindow = null;
let quickPromptWindow = null;
let whatsNewWindow = null;
let aboutWindow = null;
let appMenuView = null;
let bugReportWindow = null;
let minimizeOnClose = false;
let trayMono = false;
let officialAppSeen = false;   // Punkt am Knopf zur offiziellen App, bis er einmal geoeffnet wurde
let roundedCorners = true;   // Einstellung, greift beim naechsten Start
let windowsRounded = true;   // was die Fenster dieser Sitzung tatsaechlich nutzen
let matrixRain = true;   // animierter Zeichenregen im Matrix-Theme
let currentHotkey = null;
let currentClipboardHotkey = null;
let promptTemplates = [];      // [{ id, name, prefix }]
let bgNotificationsEnabled = false;
let microphoneEnabled = false;
let microphoneConsentAsked = false;
let contentZoom = 0;           // Chromium-Zoomlevel fuer claude.ai, 0 = 100 %
// Modul-weiter Mutex fuer den Mic-Consent-Dialog. Verhindert Double-Modals
// (z.B. wenn Settings-Toggle und claude.ai-Mic-Click parallel triggern).
let consentInflight = null;
let updateCheckInterval = null;
let onlineCheckTimer = null;
let waitForFirstTabInterval = null;
let notificationsFetchInterval = null;
let activeNotifications = [];                    // gefilterte, aktuell sichtbare Notifications
let dismissedNotificationIds = [];                // persistiert in windowState

// Zentrales Schema fuer alle persistierten State-Felder. Eine Stelle definiert
// Default-Verhalten + Validierung. loadWindowState() liest, buildState() schreibt.
const persistableTabs = () => tabs.filter(tb => typeof tb.url === 'string' && isAllowedDomain(tb.url));
const STATE_SCHEMA = [
  // Lesen laeuft ueber resolveDesignStyle (kennt auch den alten Boolean), set ist No-op.
  { key: 'designStyle', get: () => designStyle, set: () => {} },
  // Legacy: 1.4.15 und aelter kennen nur den Boolean. Weiter mitschreiben, damit ein
  // Downgrade nicht im falschen Stil startet (Neon faellt dort auf Modern zurueck).
  { key: 'customDesign', get: () => designStyle !== 'classic', set: () => {} },
  // Lesen laeuft ueber resolveThemeMode (kennt auch den Alt-State), set ist darum No-op.
  { key: 'themeMode', get: () => themeMode, set: () => {} },
  // Legacy: 1.4.15 und aelter kennen nur diese beiden Booleans. Weiter mitschreiben, damit
  // ein Downgrade nicht im falschen Modus startet (midnight und matrix fallen dort auf oled zurueck).
  { key: 'isDarkMode', get: () => themeMode !== 'light', set: () => {} },
  { key: 'oledMode', get: () => themeMode === 'oled' || themeMode === 'midnight' || themeMode === 'matrix', set: () => {} },
  { key: 'oledIntroSeen', get: () => oledIntroSeen,
    set: v => { oledIntroSeen = v === true; } },
  { key: 'officialAppSeen', get: () => officialAppSeen,
    set: v => { officialAppSeen = v === true; } },
  { key: 'minimizeOnClose', get: () => minimizeOnClose,
    set: v => { minimizeOnClose = v === true; } },
  { key: 'trayMono', get: () => trayMono,
    set: v => { trayMono = v === true; } },
  { key: 'roundedCorners', get: () => roundedCorners,
    set: v => { roundedCorners = v !== false; } },
  { key: 'matrixRain', get: () => matrixRain,
    set: v => { matrixRain = v !== false; } },
  { key: 'hotkey', get: () => currentHotkey,
    set: v => { currentHotkey = (typeof v === 'string' && v.length > 0) ? v : null; } },
  { key: 'clipboardHotkey', get: () => currentClipboardHotkey,
    set: v => { currentClipboardHotkey = (typeof v === 'string' && v.length > 0) ? v : null; } },
  { key: 'promptTemplates', get: () => promptTemplates,
    set: v => {
      promptTemplates = Array.isArray(v)
        ? v.filter(tpl => tpl && typeof tpl.name === 'string' && typeof tpl.prefix === 'string').slice(0, 50)
        : [];
    } },
  { key: 'bgNotificationsEnabled', get: () => bgNotificationsEnabled,
    set: v => { bgNotificationsEnabled = v === true; } },
  { key: 'microphoneEnabled', get: () => microphoneEnabled,
    set: v => { microphoneEnabled = v === true; } },
  { key: 'microphoneConsentAsked', get: () => microphoneConsentAsked,
    set: v => { microphoneConsentAsked = v === true; } },
  { key: 'forceX11', get: () => forceX11, set: v => { forceX11 = v === true; } },
  { key: 'contentZoom', get: () => contentZoom,
    set: v => { contentZoom = Number.isFinite(v) ? Math.max(-3, Math.min(5, v)) : 0; } },
  { key: 'dismissedNotificationIds', get: () => dismissedNotificationIds,
    set: v => {
      dismissedNotificationIds = Array.isArray(v)
        ? v.filter(id => typeof id === 'string').slice(0, MAX_DISMISSED_IDS)
        : [];
    } },
  { key: 'lastSeenVersion', get: () => windowState.lastSeenVersion || null,
    set: () => { /* eigene Logik in What's-New, hier nur passthrough */ } },
  // Offene Tabs. Fallback auf den zuletzt gespeicherten Wert ist zwingend: der
  // closed-Handler leert `tabs` bevor before-quit synchron speichert, sonst wuerde
  // beim Schliessen ueber das Fenster-X eine leere Liste die Session ueberschreiben.
  // Restore liest windowState.tabs direkt, darum ist set ein Passthrough-No-op.
  { key: 'tabs',
    get: () => (tabs.length
      ? persistableTabs().map(tb => tb.url)
      : (Array.isArray(windowState.tabs) ? windowState.tabs : [])).slice(0, MAX_TABS),
    set: () => { /* Restore laeuft in createWindow, hier nur passthrough */ } },
  // Parallel zu 'tabs'. Ohne die Titel hiess nach dem Start jeder noch nicht geladene Tab "Neuer Chat".
  { key: 'tabTitles',
    get: () => (tabs.length
      ? persistableTabs().map(tb => tb.title)
      : (Array.isArray(windowState.tabTitles) ? windowState.tabTitles : [])).slice(0, MAX_TABS),
    set: () => {} },
  // Index in derselben gefilterten Liste wie 'tabs'. Ohne ihn lud der Start immer den ersten
  // Tab, der zuletzt benutzte stand dann leer und lud erst beim Anklicken.
  { key: 'activeTab',
    get: () => {
      if (!tabs.length) return Number.isInteger(windowState.activeTab) ? windowState.activeTab : 0;
      return Math.max(0, persistableTabs().slice(0, MAX_TABS).indexOf(tabs[activeTabIndex]));
    },
    set: () => { /* Restore liest windowState.activeTab direkt */ } }
];



function loadWindowState() {
  try {
    if (fs.existsSync(stateFile)) windowState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    // Defekte Datei nicht stumm mit Defaults ueberschreiben: Kopie behalten, Einstellungen bleiben rettbar.
    try { fs.copyFileSync(stateFile, stateFile + '.bak'); } catch {}
  }
  if (!windowState || typeof windowState !== 'object' || Array.isArray(windowState)) windowState = {};
  for (const f of STATE_SCHEMA) f.set(windowState[f.key]);

  themeMode = resolveThemeMode(windowState);
  designStyle = resolveDesignStyle(windowState);

  // Einmalige Intro-Aktivierung: OLED als Default beim ersten Start mit dem
  // OLED-Release. Bei bestehenden Nutzern bleibt der Stil (Modern/Classic/Neon)
  // wie vorher, nur der Modus wird auf OLED gesetzt. Sobald oledIntroSeen=true
  // persistiert ist, wird der Modus beim Folge-Start aus dem State gelesen.
  if (!oledIntroSeen) {
    themeMode = 'oled';
    oledIntroSeen = true;
    // Sofort persistieren, damit ein Hard-Crash vor dem ersten Save den User
    // nicht beim Folge-Start nochmal zwangsweise in OLED schickt.
    saveWindowStateSync();
  }

  // Startgroesse: ohne gespeicherten Wert 1200x800 proportional zum Schirm (auf einem
  // 1366er Laptop passten 800 Hoehe nie, auf einem 1440p-Schirm war es unnoetig klein).
  // Mit gespeichertem Wert diesen nehmen, aber gegen die aktuelle Arbeitsflaeche clampen:
  // eine an einem grossen Monitor gemerkte Groesse ragte am Laptop sonst aus dem Schirm.
  // Bewusst nur die Fenstergroesse, kein Zoom - der Inhalt ist claude.ai selbst.
  // Gegen den Monitor clampen, auf dem das Fenster zuletzt lag (nicht gegen den primaeren): ein am
  // groesseren Zweitmonitor gewaehltes Fenster schrumpfte sonst bei jedem Start.
  let wa = null;
  try {
    const hasPos = Number.isFinite(windowState.x) && Number.isFinite(windowState.y);
    wa = (hasPos
      ? screen.getDisplayMatching({ x: windowState.x, y: windowState.y, width: windowState.width || 1200, height: windowState.height || 800 })
      : screen.getPrimaryDisplay()).workArea;
  } catch {}
  const fallback = scaleWindow(1200, 800, wa);
  const maxW = wa ? wa.width : fallback.width;
  const maxH = wa ? wa.height : fallback.height;

  const result = {
    width: Math.min(windowState.width || fallback.width, maxW),
    height: Math.min(windowState.height || fallback.height, maxH),
    x: windowState.x, y: windowState.y, isMaximized: windowState.isMaximized || false
  };

  // Gespeicherte Position auf sichtbare Displays clampen
  if (result.x !== undefined && result.y !== undefined) {
    try {
      const displays = screen.getAllDisplays();
      // Die Oberkante (Tab-Leiste, einzige Bedienung des rahmenlosen Fensters) muss erreichbar sein.
      const onScreen = displays.some(d => {
        const wa = d.workArea;
        const overlapX = Math.min(result.x + result.width, wa.x + wa.width) - Math.max(result.x, wa.x);
        return overlapX >= 100 && result.y >= wa.y - 8 && result.y < wa.y + wa.height - 40;
      });
      if (!onScreen) {
        delete result.x;
        delete result.y;
      }
    } catch {}
  }

  return result;
}

function buildState() {
  const base = {};
  for (const f of STATE_SCHEMA) base[f.key] = f.get();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      // Maximiert liefert getBounds die Arbeitsflaeche, nach "Wiederherstellen" bliebe das Fenster so gross.
      const bounds = mainWindow.getNormalBounds();
      return { ...bounds, isMaximized: mainWindow.isMaximized(), ...base };
    } catch {}
  }
  const prev = windowState || {};
  return { width: prev.width, height: prev.height, x: prev.x, y: prev.y, isMaximized: prev.isMaximized === true, ...base };
}

// Atomar schreiben: tmp-Datei, dann rename. Ein Crash oder eine volle Platte mitten im
// Write hinterliess sonst eine halbe JSON-Datei. loadWindowState schluckt den Parse-Fehler
// und startet mit leerem State - der Nutzer verliert Hotkeys, Templates und Tabliste und
// landet ueber oledIntroSeen zwangsweise wieder in OLED.
const stateTmpFile = stateFile + '.tmp';
// Der synchrone Weg braucht eine eigene tmp-Datei und entwertet laufende asynchrone Writes. Mit
// gemeinsamer Datei schrieb der asynchrone Rest in die schon umbenannte Datei (gemessen: kaputtes JSON).
const stateTmpFileSync = stateFile + '.tmp-sync';
let stateGen = 0;

const saveWindowState = debounce(() => {
  try {
    const state = buildState();
    const json = JSON.stringify(state);
    if (json === lastSavedState) return;
    windowState = state;
    // Erst nach dem Rename merken: sonst gilt ein fehlgeschlagener Write als gespeichert
    // und der unveraenderte State wird nie wieder geschrieben.
    const gen = stateGen;
    fs.writeFile(stateTmpFile, json, (err) => {
      if (err || gen !== stateGen) return;
      try { fs.renameSync(stateTmpFile, stateFile); lastSavedState = json; } catch {}
    });
  } catch {}
}, 500);

function saveWindowStateSync() {
  try {
    const state = buildState();
    windowState = state;
    stateGen++;
    fs.writeFileSync(stateTmpFileSync, JSON.stringify(state));
    fs.renameSync(stateTmpFileSync, stateFile);
  } catch {}
}

// Domain-Validierung

const domainCache = new Map();

function isAllowedDomain(url) {
  let h;
  try { h = new URL(url).hostname; } catch { return false; }
  let r = domainCache.get(h);
  if (r !== undefined) return r;
  r = h === 'claude.ai' || h.endsWith('.claude.ai')
    || h === 'claudeusercontent.com' || h.endsWith('.claudeusercontent.com')
    || h === 'claudemcpcontent.com' || h.endsWith('.claudemcpcontent.com')
    || h === 'claudemcp.com' || h.endsWith('.claudemcp.com')
    || h === 'challenges.cloudflare.com';
  if (domainCache.size >= DOMAIN_CACHE_MAX) domainCache.delete(domainCache.keys().next().value);
  domainCache.set(h, r);
  return r;
}

function isOAuthDomain(url) {
  try {
    const h = new URL(url).hostname;
    return h === 'accounts.google.com' || h === 'oauth2.googleapis.com'
      || h === 'github.com' || h === 'www.github.com'
      || h === 'drive.google.com' || h === 'docs.google.com'
      || h === 'login.microsoftonline.com'
      || h === 'gitlab.com' || h === 'bitbucket.org'
      || h.endsWith('.auth0.com') || h.endsWith('.claude.ai')
      || h === 'higgsfield.ai' || h.endsWith('.higgsfield.ai');
  } catch { return false; }
}

// Theme & Design

const DESIGN_STYLE_LABEL = { modern: 'Modern', classic: 'Classic', neon: 'Neon', matrix: 'Matrix' };

const THEME = {
  dark:  { bg: '#262624', bgHover: '#333330', bgActive: '#3a3a37', text: '#9a9a96', textActive: '#e8e8e4', border: '#333330', frameHi: '#5c554b', frameLo: '#4a443b' },
  light: { bg: '#f5f2ef', bgHover: '#ede9e4', bgActive: '#faf8f6', text: '#8a7e72', textActive: '#2a2420', border: '#e8e4de', frameHi: '#cbc2b5', frameLo: '#b8ad9d' },
  oled:  { bg: '#050306', bgHover: '#121013', bgActive: '#1c181b', text: '#9a948f', textActive: '#e8e8e4', border: '#1a1719', frameHi: '#443a42', frameLo: '#332b32' },
  midnight: { bg: '#070c18', bgHover: '#0d1526', bgActive: '#151f36', text: '#8a9ab5', textActive: '#e9eff8', border: '#182238', frameHi: '#44608f', frameLo: '#34496e' },
  matrix: { bg: '#040806', bgHover: '#0b1610', bgActive: '#122017', text: '#8aab96', textActive: '#e6f2ea', border: '#16281c', frameHi: '#2f6b45', frameLo: '#24543a' }
};

// Akzent pro Stil. Kein Theme erzwingt einen eigenen: jede Kombination aus Farbthema und
// Stil ist waehlbar.
// brandHsl setzt claude.ais eigenes --accent-brand um, das den Sende-Pfeil und die
// Brand-Icons faerbt. Es MUSS als HSL-Komponenten geschrieben werden: die Seite konsumiert
// es als hsl(var(--accent-brand)), ein Hex-Wert macht die Deklaration ungueltig und die
// Icons fallen auf Grau zurueck. Ohne brandHsl bleibt claude.ais Original stehen.
const ACCENT = {
  modern:  { from: '#F26A3F', to: '#E83B6E', brandHsl: '1.2 76.9% 61%' },   // brandHsl = #E8524F, die Mitte des Verlaufs
  classic: { from: '#d4734c', to: '#d4734c' },
  neon:    { from: '#1B54BE', to: '#2A72E8', neonFrom: '#2F7FFF', neonTo: '#00E5FF', brandHsl: '217 100% 59%' },
  matrix:  { from: '#0E7A34', to: '#12833A', neonFrom: '#38C75C', neonTo: '#2EA34B', brandHsl: '135 56% 50%' },
  // Neon und Matrix fuehren zwei Paare: from/to liegt unter weissem Buttontext (4.5:1 bzw.
  // 6.9:1, Matrix 5.5:1 und 4.9:1), neonFrom/neonTo ist reine Deko (Composer-Rand,
  // Fokus-Ring) und wuerde als Buttonflaeche mit Weiss darauf auf 1.5:1 fallen.
};

// Warnfarbe pro Theme. Bernstein bleibt das Signal, der Ton folgt dem Untergrund: das warme
// Orange kippt auf tiefblauem Grund ins Schmutzige, auf Weiss braucht es mehr Deckung. k
// skaliert die Flaechen-Alphas, damit der Kasten in jedem Theme gleich praesent wirkt.
const WARN = {
  dark:     { rgb: '224,169,62', fg: '#e0a93e', title: '#e0a93e', k: 1 },
  oled:     { rgb: '224,169,62', fg: '#e0a93e', title: '#e0a93e', k: 1 },
  light:    { rgb: '224,150,40', fg: '#c97e1c', title: '#a86412', k: 1.2 },
  midnight: { rgb: '232,199,106', fg: '#e8c76a', title: '#e8c76a', k: 0.9 },
  matrix:   { rgb: '224,169,62', fg: '#e0a93e', title: '#e0a93e', k: 1 }
};
function warnColor() {
  const w = WARN[themeMode];
  return { fg: w.fg, title: w.title, a: v => `rgba(${w.rgb},${Math.round(v * w.k * 100) / 100})` };
}

// Beta-Build erkennen - eigene Icons (BETA-Badge) zur visuellen Unterscheidung von Stable
const isBeta = process.env.CLAUDE_BETA === '1'
            || (process.env.APPIMAGE || '').toLowerCase().includes('beta');

function theme()  { return THEME[themeMode]; }
function accent() { return ACCENT[designStyle]; }
function icon()   {
  const modern = designStyle !== 'classic';
  if (isBeta) return path.join(__dirname, modern ? 'icon-beta.png' : 'icon-original-beta.png');
  return path.join(__dirname, modern ? 'icon.png' : 'icon-original.png');
}
function trayIcon(mono = trayMono) {
  if (mono) return path.join(__dirname, 'icon-tray-mono.png');
  const modern = designStyle !== 'classic';
  if (isBeta) return path.join(__dirname, modern ? 'icon-tray-beta.png' : 'icon-original-tray-beta.png');
  return path.join(__dirname, modern ? 'icon-tray.png' : 'icon-original-tray.png');
}

const _iconDataUrlCache = {};
function iconDataUrl() {
  const p = icon();
  if (_iconDataUrlCache[p]) return _iconDataUrlCache[p];
  // Angezeigt wird es hoechstens 60px gross, 160px reicht auch fuer doppelte Pixeldichte.
  // Das Original (512px, rund 86 KB) landete sonst in jedem Fenster als Base64.
  try { _iconDataUrlCache[p] = nativeImage.createFromPath(p).resize({ width: 160 }).toDataURL(); } catch { _iconDataUrlCache[p] = ''; }
  return _iconDataUrlCache[p];
}

// Logo fuer die Fensterkoepfe: Modern und Classic wie in der Taskleiste, Neon und Matrix
// fuellen die Logoform mit ihrem hellen Deko-Verlauf.
function styledLogoHTML(cls) {
  const ac = accent();
  return ac.neonFrom
    ? `<span class="${cls}" style="display:block;background:linear-gradient(135deg,${ac.neonFrom},${ac.neonTo});-webkit-mask:url(${iconDataUrl()}) center/contain no-repeat"></span>`
    : `<img class="${cls}" src="${iconDataUrl()}" alt="">`;
}

// Tab-Bar HTML

let _tabBarCache = '';
let _tabBarKey = '';

function getTabBarHTML() {
  const key = `${themeMode}:${designStyle}:${officialAppSeen}`;
  if (key === _tabBarKey && _tabBarCache) return _tabBarCache;
  _tabBarKey = key;
  const th = theme();
  const a = accent();

  _tabBarCache = `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>
:root{--bg:${th.bg};--bgh:${th.bgHover};--bga:${th.bgActive};--t:${th.text};--ta:${th.textActive};--bd:${th.border};
  --frame-hi:${th.frameHi};--frame-lo:${th.frameLo};--ac-from:${a.from};--ac-to:${a.to}}
*{margin:0;padding:0;box-sizing:border-box}
html,body{height:100%}
body{background:var(--bg);font:500 12px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;
  color:var(--t);overflow:hidden;user-select:none;
  display:flex;flex-direction:column;contain:layout style;
  border:${WINDOW_BORDER}px solid var(--frame-lo);
  border-image:linear-gradient(180deg,var(--frame-hi),var(--frame-lo)) 1}
${roundFrameCSS('var(--frame-hi)', 'var(--frame-lo)')}
#notif-bar{display:flex;flex-direction:column;flex-shrink:0;-webkit-app-region:no-drag}
#notif-bar:empty{display:none}
.notif{display:flex;align-items:center;gap:10px;height:${NOTIFICATION_BANNER_HEIGHT}px;padding:0 6px 0 0;font-family:inherit;line-height:1.35;color:var(--ta);border-bottom:1px solid var(--bd);background:var(--bgh);position:relative}
.notif[data-sev="info"]{background:linear-gradient(90deg,color-mix(in srgb,var(--ac-from) 14%,var(--bgh)),var(--bgh))}
.notif[data-sev="warn"]{background:linear-gradient(90deg,color-mix(in srgb,${warnColor().fg} 22%,var(--bgh)),var(--bgh))}
.notif[data-sev="critical"]{background:linear-gradient(90deg,color-mix(in srgb,#e05e3e 28%,var(--bgh)),var(--bgh))}
.notif[data-sev="success"]{background:linear-gradient(90deg,color-mix(in srgb,#3fb96e 22%,var(--bgh)),var(--bgh))}
.notif-dot{flex:0 0 3px;align-self:stretch;background:var(--ac-from)}
.notif-ico{flex:0 0 auto;display:flex;color:var(--ac-from)}
.notif[data-sev="warn"] .notif-ico{color:${warnColor().fg}}
.notif[data-sev="critical"] .notif-ico{color:#e05e3e}
.notif[data-sev="success"] .notif-ico{color:#3fb96e}
.notif[data-sev="warn"] .notif-dot{background:${warnColor().fg}}
.notif[data-sev="critical"] .notif-dot{background:#e05e3e}
.notif[data-sev="success"] .notif-dot{background:#3fb96e}
.notif-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12.5px;color:var(--t);font-weight:400}
.notif-text strong{font-weight:600;color:var(--ta);margin-right:6px}
.notif-link{flex:0 0 auto;background:transparent;color:var(--ac-from);border:none;border-radius:7px;padding:5px 9px;font-size:12.5px;font-family:inherit;font-weight:600;cursor:pointer;white-space:nowrap;transition:background .12s ease}
.notif[data-sev="warn"] .notif-link{color:${warnColor().fg}}
.notif[data-sev="critical"] .notif-link{color:#e05e3e}
.notif[data-sev="success"] .notif-link{color:#3fb96e}
.notif-link:hover{background:color-mix(in srgb,currentColor 12%,transparent)}
.notif-x{flex:0 0 auto;width:26px;height:26px;border-radius:7px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:var(--t);font-size:18px;line-height:1;border:none;background:transparent;font-family:inherit;transition:background .12s ease}
.notif-x:hover{background:var(--bga);color:var(--ta)}
#tab-row{display:flex;align-items:flex-end;height:${TAB_BAR_HEIGHT}px;flex:0 0 ${TAB_BAR_HEIGHT}px;-webkit-app-region:drag}
.menu-btn{-webkit-app-region:no-drag;width:30px;height:30px;display:flex;align-items:center;justify-content:center;
  cursor:pointer;color:var(--ta);border-radius:8px;margin:0 2px 6px 6px;flex-shrink:0;
  transition:background .15s,color .15s,border-color .15s;border:1px solid transparent;opacity:.85}
.menu-btn:hover{background:color-mix(in srgb,var(--ac-from) 12%,transparent);
  border-color:color-mix(in srgb,var(--ac-from) 35%,transparent);color:var(--ac-from);opacity:1}
.menu-btn svg{width:16px;height:16px}
#tabs{display:flex;align-items:flex-end;height:100%;flex:0 1 auto;padding:0 0 0 4px;gap:2px;
  overflow-x:auto;min-width:0}
.spacer{flex:1;align-self:stretch}
#tabs::-webkit-scrollbar{height:0}
.tab{display:flex;align-items:center;height:34px;padding:0 14px;border-radius:11px 11px 0 0;
  cursor:pointer;white-space:nowrap;max-width:220px;min-width:60px;gap:8px;
  position:relative;color:var(--t);transition:background .15s,color .15s;contain:layout style;
  -webkit-app-region:no-drag}
.tab:hover{background:linear-gradient(180deg,transparent,var(--bgh));color:var(--ta)}
.tab.active{background:var(--bga);color:var(--ta);
  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ac-from) 28%,transparent)}
.tab.dragging{opacity:.55}
.tab.drop-before{box-shadow:inset 2px 0 0 var(--ac-from)}
.tab.drop-after{box-shadow:inset -2px 0 0 var(--ac-from)}
.tab.active::after{content:'';position:absolute;bottom:0;left:10px;right:10px;height:2.5px;
  background:linear-gradient(90deg,var(--ac-from),var(--ac-to));border-radius:2px 2px 0 0;
  box-shadow:0 0 8px color-mix(in srgb,var(--ac-from) 45%,transparent)}
.tab-title{flex:1;overflow:hidden;text-overflow:ellipsis}
/* Status: pulsiert, solange Claude antwortet, und bleibt stehen, wenn eine Antwort im Hintergrund fertig ist */
.tab-dot{display:none;width:7px;height:7px;border-radius:50%;background:var(--ac-from);flex:0 0 auto;margin-right:-1px}
.tab.busy .tab-dot,.tab.unread .tab-dot{display:block}
.tab.busy .tab-dot{animation:tabPulse 1.1s ease-in-out infinite}
.tab.unread .tab-title{color:var(--ac-from)}
@keyframes tabPulse{50%{opacity:.25;transform:scale(.75)}}
${REDUCED_MOTION_CSS}
.tab-close{width:18px;height:18px;border-radius:8px;display:flex;align-items:center;justify-content:center;
  font-size:15px;line-height:1;opacity:0;flex-shrink:0;transition:opacity .1s,background .1s}
.tab:hover .tab-close{opacity:.5}
.tab-close:hover{opacity:1!important;background:linear-gradient(135deg,var(--ac-from),var(--ac-to));color:#fff}
.controls{display:flex;align-items:center;gap:4px;padding:0 6px 6px;-webkit-app-region:no-drag}
.ctrl-btn{width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;
  cursor:pointer;color:var(--ta);font-size:16px;opacity:.85;transition:all .15s;border:1px solid transparent}
.ctrl-btn:hover{background:color-mix(in srgb,var(--ac-from) 12%,transparent);
  border-color:color-mix(in srgb,var(--ac-from) 35%,transparent);color:var(--ac-from);opacity:1}
.ctrl-btn svg{width:16px;height:16px}
#find{display:flex;align-items:center;gap:2px;height:30px;padding:0 3px 0 10px;margin-right:4px;border-radius:8px;
  border:1px solid color-mix(in srgb,var(--ac-from) 35%,transparent);background:var(--bga)}
#find[hidden]{display:none}
#find input{width:170px;background:none;border:none;outline:none;color:var(--ta);font-family:inherit;font-size:12.5px}
#find input::placeholder{color:var(--t);opacity:.7}
#find-count{min-width:40px;padding-right:4px;text-align:right;font-size:11px;color:var(--t);white-space:nowrap}
#find.none #find-count{color:#e05e3e}
#find .ctrl-btn{width:24px;height:24px;border-radius:6px}
#find .ctrl-btn svg{width:13px;height:13px}
/* Theme-Cycle und Modern/Classic-Pille sind ausgeblendet, seit das Design-Fenster beides
   uebernimmt. Buttons und IPC bleiben verdrahtet: display:none entfernen holt sie zurueck. */
#theme-toggle,#design-toggle{display:none}
#new-tab{-webkit-app-region:no-drag;flex:0 0 auto;width:26px;height:26px;margin:0 0 4px 6px;border-radius:8px;
  display:flex;align-items:center;justify-content:center;cursor:pointer;color:#fff;
  background:linear-gradient(135deg,var(--ac-from),var(--ac-to));
  box-shadow:0 2px 8px color-mix(in srgb,var(--ac-from) 35%,transparent);transition:filter .15s}
#new-tab:hover{filter:brightness(1.08)}
#new-tab svg{width:14px;height:14px}
.design-pill{padding:2px 11px;height:22px;border-radius:11px;font-size:10px;font-weight:600;
  letter-spacing:.4px;text-transform:uppercase;display:flex;align-items:center;cursor:pointer;
  background:var(--bgh);color:var(--t);transition:all .15s;-webkit-app-region:no-drag;margin-right:4px;
  border:1px solid var(--bd)}
.design-pill:hover{background:linear-gradient(135deg,var(--ac-from),var(--ac-to));color:#fff;border-color:transparent}
/* Dauerhafter Verweis auf Anthropics eigene Linux-App: nur das Symbol, der Text klappt beim
   Drueberfahren auf. Der Punkt verschwindet, sobald der Hinweis einmal geoeffnet wurde. */
.official{position:relative;display:flex;align-items:center;height:30px;max-width:30px;border-radius:8px;overflow:hidden;
  white-space:nowrap;cursor:pointer;color:var(--ta);opacity:.85;-webkit-app-region:no-drag;
  transition:max-width .25s ease,background .15s,color .15s}
.official .oi{flex:0 0 30px;display:flex;align-items:center;justify-content:center}
.official svg{width:16px;height:16px}
.official .lbl{font-size:11.5px;font-weight:600;padding-right:10px}
.official:hover{max-width:170px;opacity:1;color:var(--ac-from);background:color-mix(in srgb,var(--ac-from) 12%,transparent)}
.official::after{content:'';position:absolute;top:6px;left:19px;width:7px;height:7px;border-radius:50%;
  background:var(--ac-from);box-shadow:0 0 0 2px var(--bg)}
.official.seen::after{display:none}
.tool-sep{width:1px;height:18px;background:var(--bd);margin:0 3px}
/* Update: Ring um ein Download-Symbol waehrend des Downloads, danach ein Knopf zum Neustart */
#upd{position:relative;width:30px;height:30px;display:flex;align-items:center;justify-content:center;color:var(--ta)}
#upd svg.ring{position:absolute;inset:3px;width:24px;height:24px;transform:rotate(-90deg)}
#upd .ring-bg{stroke:var(--bd)}
#upd .ring-fg{stroke:var(--ac-from);transition:stroke-dashoffset .3s linear}
#upd .ui-ico{width:12px;height:12px}
#upd-ready{-webkit-app-region:no-drag;display:flex;align-items:center;gap:6px;height:26px;padding:0 11px 0 9px;margin-right:4px;border-radius:13px;
  border:none;font-family:inherit;font-size:11.5px;font-weight:600;color:#fff;cursor:pointer;white-space:nowrap;
  background:linear-gradient(135deg,var(--ac-from),var(--ac-to));transition:filter .15s}
#upd-ready:hover{filter:brightness(1.08)}
#upd-ready .ui-ico{width:13px;height:13px}
#upd[hidden],#upd-ready[hidden]{display:none}
.win-controls{display:flex;align-items:stretch;margin-left:6px;padding-right:2px;-webkit-app-region:no-drag;height:${TAB_BAR_HEIGHT}px}
.win-btn{width:38px;height:100%;border:none;background:transparent;color:var(--ta);
  cursor:pointer;display:flex;align-items:center;justify-content:center;
  transition:background .12s,color .12s;opacity:.78;font-family:inherit;padding:0}
.win-btn:hover{background:var(--bgh);opacity:1}
.win-btn svg{width:11px;height:11px;display:block}
#win-close:hover{background:linear-gradient(135deg,var(--ac-from),var(--ac-to));color:#fff}
</style></head><body>
<div id="notif-bar"></div>
<div id="tab-row">
<div class="menu-btn" id="app-menu" title="${t('Menü', 'Menu', 'Menu', 'Menu')}">
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
</div>
<div id="tabs"></div>
<div id="new-tab" title="${t('Neuer Tab', 'New Tab', 'Nouvel onglet', 'Nuova scheda')} (Ctrl+T)">
  <svg viewBox="0 0 16 16"><path d="M8 2v12M2 8h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/></svg>
</div>
<div class="spacer"></div>
<div class="controls">
  <div id="find" hidden>
    <input id="find-input" type="text" spellcheck="false" maxlength="200" placeholder="${t('Im Chat suchen', 'Find in chat', 'Rechercher dans la conversation', 'Cerca nella chat')}">
    <span id="find-count"></span>
    <div class="ctrl-btn" id="find-prev" title="${t('Vorheriger Treffer', 'Previous match', 'Résultat précédent', 'Risultato precedente')} (Shift+Enter)"><svg viewBox="0 0 16 16"><path d="M4 10l4-4 4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg></div>
    <div class="ctrl-btn" id="find-next" title="${t('Nächster Treffer', 'Next match', 'Résultat suivant', 'Risultato successivo')} (Enter)"><svg viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg></div>
    <div class="ctrl-btn" id="find-close" title="${t('Suche schließen', 'Close search', 'Fermer la recherche', 'Chiudi ricerca')} (Esc)"><svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/></svg></div>
  </div>
  <div id="upd" hidden><svg class="ring" viewBox="0 0 24 24"><circle class="ring-bg" cx="12" cy="12" r="11" fill="none" stroke-width="2"/><circle class="ring-fg" id="upd-ring" cx="12" cy="12" r="11" fill="none" stroke-width="2" stroke-linecap="round" stroke-dasharray="69.12" stroke-dashoffset="69.12"/></svg>${uiIcon('download', 12)}</div>
  <button id="upd-ready" hidden title="${t('Update installieren und die App neu starten', 'Install the update and restart the app', 'Installer la mise à jour et redémarrer l’app', 'Installa l’aggiornamento e riavvia l’app')}">${uiIcon('refresh', 13)}${t('Neu starten', 'Restart', 'Redémarrer', 'Riavvia')}</button>
  <div class="design-pill" id="design-toggle" title="${t('Design wechseln', 'Toggle design', 'Changer de design', 'Cambia design')}">${DESIGN_STYLE_LABEL[designStyle]}</div>
  <div class="official${officialAppSeen ? ' seen' : ''}" id="official-app" title="${t('Anthropic bietet eine eigene Claude-App für Linux an. Hier steht, wie sie installiert wird.', 'Anthropic ships its own Claude app for Linux. This explains how to install it.', 'Anthropic propose sa propre application Claude pour Linux. Voici comment l’installer.', 'Anthropic distribuisce una propria app Claude per Linux. Qui come installarla.')}">
    <span class="oi">${uiIcon('package', 16)}</span><span class="lbl">${t('Offizielle App', 'Official app', 'App officielle', 'App ufficiale')}</span>
  </div>
  <div class="ctrl-btn" id="support-btn" title="${t('App unterstützen', 'Support the app', 'Soutenir l’app', 'Sostieni l’app')}">${uiIcon('heart', 16)}</div>
  <span class="tool-sep"></span>
  <div class="ctrl-btn" id="export-btn" title="${t('Konversation als Markdown exportieren', 'Export conversation as Markdown', 'Exporter la conversation en Markdown', 'Esporta la conversazione in Markdown')}">${uiIcon('export', 16)}</div>
  <div class="ctrl-btn" id="bug-report" title="${bugReportStrings[sysLang].title}">${uiIcon('bug', 16)}</div>
  <div class="ctrl-btn" id="reset-verify" title="${t('claude.ai-Verifizierung zurücksetzen (bei hängender Sicherheitsprüfung)', 'Reset claude.ai verification (when the security check is stuck)', 'Réinitialiser la vérification claude.ai (si la vérification est bloquée)', 'Reimposta la verifica claude.ai (se il controllo è bloccato)')}">${uiIcon('shieldReset', 16)}</div>
  <div class="ctrl-btn" id="theme-toggle" title="${t('Theme wechseln', 'Toggle theme', 'Changer de thème', 'Cambia tema')}">
    <svg id="theme-icon-dark" viewBox="0 0 24 24"${themeMode === 'dark' ? '' : ' style="display:none"'}><path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>
    <svg id="theme-icon-light" viewBox="0 0 24 24"${themeMode === 'light' ? '' : ' style="display:none"'}><circle cx="12" cy="12" r="5" stroke="currentColor" stroke-width="2" fill="none"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg>
    <svg id="theme-icon-oled" viewBox="0 0 24 24"${themeMode === 'oled' ? '' : ' style="display:none"'}><path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" fill="currentColor"/></svg>
    <svg id="theme-icon-midnight" viewBox="0 0 24 24"${themeMode === 'midnight' ? '' : ' style="display:none"'}><path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z" fill="currentColor" opacity=".5"/><path d="M5.6 3l.75 2.05L8.4 5.8l-2.05.75L5.6 8.6l-.75-2.05L2.8 5.8l2.05-.75z" fill="currentColor"/></svg>
  </div>
</div>
<div class="win-controls">
  <button class="win-btn" id="win-min" title="${t('Minimieren', 'Minimize', 'Réduire', 'Riduci a icona')}" aria-label="Minimize">
    <svg viewBox="0 0 12 12"><rect x="2" y="5.5" width="8" height="1" fill="currentColor"/></svg>
  </button>
  <button class="win-btn" id="win-max" title="${t('Maximieren', 'Maximize', 'Agrandir', 'Ingrandisci')}" aria-label="Maximize">
    <svg id="win-max-icon" viewBox="0 0 12 12"><rect x="2.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1"/></svg>
    <svg id="win-restore-icon" viewBox="0 0 12 12" style="display:none"><rect x="2.5" y="4" width="5.5" height="5.5" fill="none" stroke="currentColor" stroke-width="1"/><path d="M4.5 4V2.5H10V8H8" fill="none" stroke="currentColor" stroke-width="1"/></svg>
  </button>
  <button class="win-btn" id="win-close" title="${t('Schließen', 'Close', 'Fermer', 'Chiudi')}" aria-label="Close">
    <svg viewBox="0 0 12 12"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
  </button>
</div>
</div>
<script>
const tabsEl=document.getElementById('tabs');
let tabEls=[];
document.getElementById('new-tab').addEventListener('click',()=>window.tabAPI.newTab());
document.getElementById('theme-toggle').addEventListener('click',()=>window.tabAPI.toggleTheme());
document.getElementById('design-toggle').addEventListener('click',()=>window.tabAPI.toggleDesign());
document.getElementById('official-app').addEventListener('click',()=>window.tabAPI.officialApp());
document.getElementById('bug-report').addEventListener('click',()=>window.tabAPI.bugReport());
document.getElementById('reset-verify').addEventListener('click',()=>window.tabAPI.resetVerification());
document.getElementById('export-btn').addEventListener('click',()=>window.tabAPI.exportConversation());
document.getElementById('support-btn').addEventListener('click',()=>window.tabAPI.support());
document.getElementById('app-menu').addEventListener('click',(e)=>{
  const r=e.currentTarget.getBoundingClientRect();
  window.tabAPI.openAppMenu(Math.round(r.left),Math.round(r.bottom));
});
document.getElementById('win-min').addEventListener('click',()=>window.tabAPI.winMinimize());
document.getElementById('win-max').addEventListener('click',()=>window.tabAPI.winToggleMaximize());
document.getElementById('win-close').addEventListener('click',()=>window.tabAPI.winClose());
window.tabAPI.onWindowStateUpdate(s=>{
  const m=!!(s&&s.maximized);
  document.getElementById('win-max-icon').style.display=m?'none':'';
  document.getElementById('win-restore-icon').style.display=m?'':'none';
});
window.tabAPI.requestWindowState();

const STYLE_LABEL=${JSON.stringify(DESIGN_STYLE_LABEL)};
window.tabAPI.onDesignUpdate(style=>{
  document.getElementById('design-toggle').textContent=STYLE_LABEL[style]||style;
});

const findEl=document.getElementById('find'),findIn=document.getElementById('find-input'),findCount=document.getElementById('find-count');
const findRun=(forward,follow)=>window.tabAPI.find(findIn.value,forward,follow);
window.tabAPI.onFindOpen(()=>{findEl.hidden=false;findIn.focus();findIn.select();if(findIn.value)findRun(true,false);});
window.tabAPI.onFindClose(()=>{findEl.hidden=true;findEl.classList.remove('none');findCount.textContent='';});
window.tabAPI.onFindResult(r=>{
  findCount.textContent=findIn.value?r.n+'/'+r.total:'';
  findEl.classList.toggle('none',!!findIn.value&&!r.total);
});
findIn.addEventListener('input',()=>findRun(true,false));
findIn.addEventListener('keydown',e=>{
  if(e.key==='Enter'){findRun(!e.shiftKey,true);e.preventDefault();}
  else if(e.key==='Escape')window.tabAPI.findClose();
});
document.getElementById('find-prev').addEventListener('click',()=>findRun(false,true));
document.getElementById('find-next').addEventListener('click',()=>findRun(true,true));
document.getElementById('find-close').addEventListener('click',()=>window.tabAPI.findClose());

// Mausrad scrollt die Tabs waagerecht, eine senkrechte Bewegung haette hier keine Wirkung.
tabsEl.addEventListener('wheel',e=>{
  if(!e.deltaY||tabsEl.scrollWidth<=tabsEl.clientWidth)return;
  tabsEl.scrollLeft+=e.deltaY;e.preventDefault();
},{passive:false});

// Umsortieren mit Pointer-Events statt HTML5-Drag: bleibt im Renderer, kein Drag-Protokoll von Wayland oder X11.
let drag=null,dragJustEnded=false;
function dropIndex(x){let i=0;for(const t of tabEls){const r=t.getBoundingClientRect();if(x>r.left+r.width/2)i++;}return i;}
function endDrag(x){
  if(!drag)return;
  const d=drag;drag=null;
  tabEls.forEach(t=>t.classList.remove('dragging','drop-before','drop-after'));
  if(!d.moved||x===null)return;
  // Der Klick nach dem Loslassen soll nicht noch den Tab wechseln.
  dragJustEnded=true;setTimeout(()=>{dragJustEnded=false;},0);
  // Die Slots sind positionsgebunden, der gezogene Tab kann inzwischen woanders liegen oder weg sein.
  const from=tabEls.findIndex(t=>t._id===d.id);
  if(from<0)return;
  let to=dropIndex(x);if(to>from)to--;
  if(to!==from)window.tabAPI.moveTab(d.id,to);
}

window.tabAPI.onTabsUpdate(data=>{
  const c=data.tabs.length;
  while(tabEls.length>c)tabsEl.removeChild(tabEls.pop());
  for(let i=0;i<c;i++){
    let el=tabEls[i];
    if(!el){
      el=document.createElement('div');el.className='tab';
      el.innerHTML='<span class="tab-dot"></span><span class="tab-title"></span><span class="tab-close">&times;</span>';
      el.addEventListener('click',e=>{
        if(dragJustEnded)return;
        if(e.target.classList.contains('tab-close'))window.tabAPI.closeTab(el._id);
        else window.tabAPI.switchTab(el._id);
      });
      el.addEventListener('auxclick',e=>{if(e.button===1)window.tabAPI.closeTab(el._id);});
      el.addEventListener('pointerdown',e=>{
        if(e.button!==0||e.target.classList.contains('tab-close'))return;
        drag={el,id:el._id,x:e.clientX,moved:false};
        el.setPointerCapture(e.pointerId);
      });
      el.addEventListener('pointermove',e=>{
        if(!drag||drag.el!==el)return;
        if(!drag.moved&&Math.abs(e.clientX-drag.x)<6)return;
        drag.moved=true;
        // Am Rand mitscrollen, damit ein Tab auch ueber den sichtbaren Bereich hinaus wandern kann.
        const box=tabsEl.getBoundingClientRect();
        if(e.clientX<box.left+24)tabsEl.scrollLeft-=12;else if(e.clientX>box.right-24)tabsEl.scrollLeft+=12;
        const to=dropIndex(e.clientX);
        tabEls.forEach(t=>t.classList.toggle('dragging',t._id===drag.id));
        tabEls.forEach((t,j)=>{t.classList.toggle('drop-before',j===to);t.classList.toggle('drop-after',to===tabEls.length&&j===to-1);});
      });
      el.addEventListener('pointerup',e=>endDrag(e.clientX));
      el.addEventListener('lostpointercapture',()=>endDrag(null));
      tabsEl.appendChild(el);tabEls.push(el);
    }
    const tab=data.tabs[i],ts=el.querySelector('.tab-title');
    el._id=tab.id;
    if(drag&&drag.moved)el.classList.toggle('dragging',tab.id===drag.id);
    if(ts.textContent!==tab.title)ts.textContent=tab.title;
    if(el.title!==tab.title)el.title=tab.title;
    const a=i===data.activeIndex;
    if(el.classList.contains('active')!==a){
      el.classList.toggle('active',a);
      // Bei vielen Tabs lag der aktive sonst ausserhalb der Leiste (Scrollbalken ist versteckt).
      if(a)el.scrollIntoView({block:'nearest',inline:'nearest'});
    }
    el.classList.toggle('busy',!!tab.busy);
    el.classList.toggle('unread',!!tab.unread&&!a);
    el.lastChild.style.display=c>1?'':'none';
  }
});

// Aus THEME erzeugt, damit die beiden Paletten nicht auseinanderlaufen.
const THEME_VARS=${JSON.stringify(Object.fromEntries(Object.entries(THEME).map(
  ([k, v]) => [k, [v.bg, v.bgHover, v.bgActive, v.text, v.textActive, v.border, v.frameHi, v.frameLo]])))};
window.tabAPI.onThemeUpdate(u=>{
  const m=THEME_VARS[u.mode]?u.mode:'dark';
  // Weicher Wechsel: bei echtem Moduswechsel (nicht beim ersten Aufruf) kurz eine
  // Farb-Transition einblenden, damit die Leiste mit dem Inhalt zusammen fadet statt
  // hart umzuspringen. Danach leeren, damit Hover etc. nicht dauerhaft mitanimieren.
  if(window.__tbMode!==undefined && window.__tbMode!==m){
    let ts=document.getElementById('tb-trans');
    if(!ts){ts=document.createElement('style');ts.id='tb-trans';document.head.appendChild(ts);}
    ts.textContent='*{transition:background-color .28s ease,color .28s ease,border-color .28s ease !important}';
    clearTimeout(window.__tbTransT);
    window.__tbTransT=setTimeout(()=>{const s=document.getElementById('tb-trans');if(s)s.textContent='';},360);
  }
  window.__tbMode=m;
  const v=THEME_VARS[m];
  const r=document.documentElement.style;
  r.setProperty('--bg',v[0]);r.setProperty('--bgh',v[1]);r.setProperty('--bga',v[2]);
  r.setProperty('--t',v[3]);r.setProperty('--ta',v[4]);r.setProperty('--bd',v[5]);
  r.setProperty('--frame-hi',v[6]);r.setProperty('--frame-lo',v[7]);
  // Der Akzent haengt am Stil, kommt aber mit, damit ein Stilwechsel Plus-Button und Hover umfaerbt.
  if(u.from)r.setProperty('--ac-from',u.from);
  if(u.to)r.setProperty('--ac-to',u.to);
  for(const k of Object.keys(THEME_VARS)){
    const el=document.getElementById('theme-icon-'+k);
    if(el)el.style.display=m===k?'':'none';
  }
});

const notifBar=document.getElementById('notif-bar');
// Laeuft im Renderer, kann utils/pure.js nicht requiren. Bewusst dieselbe Zeichenmenge
// wie escapeHtml dort, damit der Helfer auch in Attributwerten traegt.
function escTxt(s){return String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
window.tabAPI.onNotificationsUpdate(list=>{
  notifBar.innerHTML='';
  if(!Array.isArray(list)||list.length===0)return;
  for(const n of list){
    const row=document.createElement('div');
    row.className='notif';row.dataset.sev=n.severity||'info';
    row.innerHTML=
      '<span class="notif-dot"></span><span class="notif-ico">${uiIcon('info', 16)}</span>'+
      '<div class="notif-text" title="'+escTxt(n.title+(n.body?' '+n.body:''))+'"><strong>'+escTxt(n.title)+'</strong>'+escTxt(n.body)+'</div>'+
      (n.link?'<button class="notif-link" data-act="link">'+escTxt(n.linkLabel||'${t('Mehr', 'More', 'Plus', 'Altro')}')+'</button>':'')+
      (n.dismissible!==false?'<button class="notif-x" data-act="dismiss" title="${t('Schließen', 'Close', 'Fermer', 'Chiudi')}">×</button>':'');
    row.addEventListener('click',e=>{
      const a=e.target&&e.target.dataset?e.target.dataset.act:null;
      if(a==='link'&&n.link)window.tabAPI.openNotificationLink(n.id,n.link);
      else if(a==='dismiss')window.tabAPI.dismissNotification(n.id);
    });
    notifBar.appendChild(row);
  }
});
window.tabAPI.requestNotifications();

const upd=document.getElementById('upd'),updReady=document.getElementById('upd-ready'),updRing=document.getElementById('upd-ring');
const UPD_TIP=${JSON.stringify(t('Update wird geladen', 'Downloading update', 'Téléchargement de la mise à jour', 'Download dell’aggiornamento'))};
updReady.addEventListener('click',()=>window.tabAPI.installUpdate());
window.tabAPI.onUpdateState(u=>{
  const loading=!!u&&u.state==='downloading',ready=!!u&&u.state==='ready';
  upd.hidden=!loading;updReady.hidden=!ready;
  if(loading){const p=Math.max(0,Math.min(100,Number(u.percent)||0));updRing.style.strokeDashoffset=String(69.12*(1-p/100));upd.title=UPD_TIP+', '+Math.round(p)+' %';}
  if(ready&&u.version)updReady.title=updReady.title.split(' (v')[0]+' (v'+u.version+')';
});
window.tabAPI.requestUpdateState();
</script></body></html>`;
  return _tabBarCache;
}

// Tab-Bar Sync (IPC → Renderer)

const sendTabsUpdate = throttle(() => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('tabs-update', {
    tabs: tabs.map((tab, i) => ({ id: tab.id, title: tab.title || `Tab ${i + 1}`, busy: !!tab.busy, unread: !!tab.unread })),
    activeIndex: activeTabIndex
  });
}, 100);

function sendThemeUpdate() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const ac = accent();
  mainWindow.webContents.send('theme-update', { mode: themeMode, from: ac.from, to: ac.to });
}

function sendDesignUpdate() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('design-update', designStyle);
}

// Script-Injection

// Verify-Banner-Script mit lokalisierten Strings befüllen
function verifyScript() {
  const i18n = {
    msg: t(
      'Die Sicherheitsprüfung hängt in einer Schleife. „Zurücksetzen“ leert die claude.ai-Sitzung vollständig und behebt das in den meisten Fällen, du meldest dich danach neu an. Hilft das nicht, liegt es an deiner Netzwerk-Adresse: ein aktives VPN ist oft die Ursache (für claude.ai ausschalten), sonst hilft ein anderes Netzwerk.',
      'The security check is stuck in a loop. "Reset" fully clears the claude.ai session and fixes this in most cases; you sign in again afterwards. If that does not help, it is your network address: an active VPN is often the cause (turn it off for claude.ai), otherwise try a different network.',
      'La vérification de sécurité tourne en boucle. « Réinitialiser » efface entièrement la session claude.ai et résout le problème dans la plupart des cas ; vous vous reconnectez ensuite. Si cela ne suffit pas, cela vient de votre adresse réseau : un VPN actif en est souvent la cause (désactivez-le pour claude.ai), sinon essayez un autre réseau.',
      'Il controllo di sicurezza è bloccato in un ciclo. "Reimposta" cancella completamente la sessione di claude.ai e nella maggior parte dei casi risolve; dopodiché accedi di nuovo. Se non basta, dipende dal tuo indirizzo di rete: una VPN attiva è spesso la causa (disattivala per claude.ai), altrimenti prova una rete diversa.'
    ),
    reset: t('Zurücksetzen', 'Reset', 'Réinitialiser', 'Reimposta'),
    dismiss: t('Schließen', 'Dismiss', 'Ignorer', 'Ignora'),
    vpn: t(
      'Hinweis zu VPN: Mit aktivem VPN meldet claude.ai dich oft wieder ab oder die Sicherheitsprüfung bleibt hängen. Schalte das VPN für diese App aus oder nimm sie davon aus (Split-Tunneling).',
      'About VPNs: with a VPN active, claude.ai often signs you out again or the security check gets stuck. Turn the VPN off for this app or exclude it (split tunneling).',
      'À propos des VPN : avec un VPN actif, claude.ai vous déconnecte souvent ou la vérification de sécurité reste bloquée. Désactivez le VPN pour cette application ou excluez-la (split tunneling).',
      'Nota sulle VPN: con una VPN attiva, claude.ai spesso ti disconnette o il controllo di sicurezza si blocca. Disattiva la VPN per questa app o escludila (split tunneling).'
    ),
    ok: t('Verstanden', 'Got it', 'Compris', 'Ho capito')
  };
  return VERIFY_SCRIPT.replace('__VERIFY_I18N__', () => JSON.stringify(i18n));
}

// Theme-State fuer den Controller (inject/theme.js): mode + design + accent.
// mid (#E8524F) ist der Brand-Mittelton fuer das Orange->Brand-Recoloring (Modern).
function themeState() {
  const ac = accent();
  // Auf der Seite ist der Akzent nur Deko (Composer-Rand, Fokus-Ring, Sterne), da darf
  // das Neon-Paar ran. mid faerbt claude.ais eigenes Orange um und muss zum Theme passen.
  return {
    mode: themeMode,
    design: designStyle === 'classic' ? 'classic' : 'modern',
    accent: { from: ac.neonFrom || ac.from, to: ac.neonTo || ac.to, mid: ac.neonFrom || '#E8524F', brandHsl: ac.brandHsl || null },
    rain: matrixRain
  };
}
function themeScript() {
  return 'window._cdTheme=' + JSON.stringify(themeState()) + ';' + THEME_SCRIPT;
}

// Anti-FOUC: preload-content.js holt Theme-State + das volle statische Sheet synchron bei
// document-start, um das komplette OLED-Theme VOR dem ersten claude.ai-Paint zu setzen. Sonst
// rendert claude.ai ~1.7s mit eigenem Styling, bis der per executeJavaScript bei dom-ready
// eingereihte Controller hinter Reacts Hydration im Main-Thread endlich drankommt und alles
// sichtbar umspringt. staticCSS kommt aus derselben Quelle wie der Controller (theme-static.js).
ipcMain.on('cd-theme-mode', (e) => {
  const st = themeState();
  let staticCSS = '';
  try { staticCSS = cdBuildStaticCSS(st); } catch {}
  // ctl: derselbe Controller, den dom-ready spaeter injiziert. Der Preload setzt ihn schon
  // bei document-start als Script-Tag ein, weil executeJavaScript bei dom-ready hinter
  // Reacts Hydration in der Task-Queue landet (gemessen 2,3s, mit 6x CPU-Drossel 9,7s).
  // Bis dahin stehen claude.ais Originalfarben in Karten und Raendern.
  e.returnValue = Object.assign({}, st, { staticCSS, ctl: themeScript() });
});

// Ring und Regen stehen still, solange das Fenster keinen Fokus hat (data-cd-idle in theme-static.js).
function setViewIdle(view, idle) {
  if (!alive(view) || !isAllowedDomain(view.webContents.getURL())) return;
  view.webContents.executeJavaScript(`document.documentElement.toggleAttribute('data-cd-idle',${idle === true})`).catch(() => {});
}
// Massgeblich ist, ob irgendein Fenster der App den Fokus hat: wer im App-Theme-Fenster Stile
// ausprobiert, soll den Ring im Hauptfenster weiter laufen sehen.
function mainWindowIdle() {
  return !BrowserWindow.getFocusedWindow();
}
app.on('browser-window-focus', () => setViewIdle(tabs[activeTabIndex]?.view, false));
app.on('browser-window-blur', () => setTimeout(() => {
  if (mainWindowIdle()) setViewIdle(tabs[activeTabIndex]?.view, true);
}, 150));

function injectScripts(wc) {
  if (!alive(wc)) return;
  // Nur in claude.ai-Seiten injizieren, nie in OAuth-Provider-/Login-Seiten
  // (Google, Linear, ...), die waehrend eines Connector-Flows im View laufen.
  // Sonst werden fremde Login-Seiten umgefaerbt (unlesbar) und unsere
  // MutationObserver stoeren deren OAuth-JS ("Invalid flow state").
  if (!isAllowedDomain(wc.getURL())) return;
  wc.executeJavaScript(NOTIFY_SCRIPT).catch(() => {});
  wc.executeJavaScript(verifyScript()).catch(() => {});
  wc.executeJavaScript(themeScript()).catch(() => {});
  if (mainWindowIdle()) wc.executeJavaScript("document.documentElement.setAttribute('data-cd-idle','')").catch(() => {});
}

function reinjectScripts(wc) {
  if (!alive(wc)) return;
  if (!isAllowedDomain(wc.getURL())) return;
  // Notify-Script: idempotent
  wc.executeJavaScript('!!window._cdNotify').then(active => {
    if (!active) wc.executeJavaScript(NOTIFY_SCRIPT).catch(() => {});
  }).catch(() => {});
  // Theme-Controller bleibt bei SPA-Nav bestehen; falls weg neu injizieren, sonst State re-asserten
  wc.executeJavaScript('!!window._cdThemeCtl').then(active => {
    if (!active) wc.executeJavaScript(themeScript()).catch(() => {});
    else wc.executeJavaScript('window._cdSetTheme&&window._cdSetTheme(' + JSON.stringify(themeState()) + ')').catch(() => {});
  }).catch(() => {});
}

// Theme live auf alle offenen Views anwenden (kein Reload, kein Re-Inject):
// nur Attribute am <html> umschalten via window._cdSetTheme.
// Auch die vorgeladenen Views: frueher wurden sie bei jedem Theme- oder Stilwechsel verworfen
// und kurz darauf zwei claude.ai-Seiten neu geladen.
function applyThemeToAllViews() {
  const s = JSON.stringify(themeState());
  const bg = theme().bg;
  for (const view of [...tabs.map(tab => tab && tab.view), ...viewPool]) {
    if (!alive(view)) continue;
    if (viewPool.includes(view)) view.setBackgroundColor(bg);
    const wc = view.webContents;
    if (!isAllowedDomain(wc.getURL())) continue;
    wc.executeJavaScript('window._cdSetTheme&&window._cdSetTheme(' + s + ')').catch(() => {});
  }
}

// View Setup (Security + Events)

// Window-Open-Handler: OAuth/claude.ai in-app, Rest extern. Als Factory, damit das
// OAuth-Popup denselben Handler bekommt; Provider mit verschachteltem window.open
// (z.B. Microsoft) oeffnen sonst ein ungesteuertes Default-Fenster ohne Session.
function oauthWindowOpenHandler(getOpenerUrl) {
  return ({ url }) => {
    if (isOAuthDomain(url) || (isAllowedDomain(getOpenerUrl()) && looksLikeOAuthUrl(url))) {
      return { action: 'allow', overrideBrowserWindowOptions: {
        ...oauthPopupSize(), title: t('Anmeldung', 'Sign In', 'Connexion', 'Accesso'),
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: 'persist:claude' }
      }};
    }
    if (isAllowedDomain(url)) return { action: 'allow' };
    try {
      const p = new URL(url).protocol;
      if (p === 'https:' || p === 'http:' || p === 'mailto:') openExternalSafe(url);
    } catch {}
    return { action: 'deny' };
  };
}

function setupView(view) {
  const wc = view.webContents;

  // Window-Open: OAuth in-app, claude.ai erlaubt, Rest extern
  wc.setWindowOpenHandler(oauthWindowOpenHandler(() => wc.getURL()));

  // OAuth-Popup Lifecycle (nur wenn das neue Fenster wirklich OAuth ist)
  wc.on('did-create-window', (childWindow, details) => {
    const initialUrl = details && details.url ? details.url : '';
    try { childWindow.setMenu(null); } catch {}
    // Artefakt-/Preview-Fenster von claude.ai: kein OAuth-Lifecycle, aber sie erben
    // setBackgroundColor nicht (das gilt nur fuer createContentView) und blitzen im
    // OLED-Mode weiss auf. Nur die Hintergrundfarbe setzen, sonst nichts anfassen.
    if (isAllowedDomain(initialUrl) && !isOAuthDomain(initialUrl)) {
      try { childWindow.setBackgroundColor(theme().bg); } catch {}
      // Externe Links gehoeren in den Browser, nicht in ein weiteres Fenster mit claude.ai-Session.
      childWindow.webContents.on('will-navigate', (e, url) => {
        if (isAllowedDomain(url) || isOAuthDomain(url)) return;
        e.preventDefault();
        if (/^https?:/i.test(url)) openExternalSafe(url);
      });
      childWindow.webContents.setWindowOpenHandler(oauthWindowOpenHandler(() => childWindow.webContents.getURL()));
      return;
    }
    if (!isOAuthDomain(initialUrl) && !looksLikeOAuthUrl(initialUrl)) return;

    let closed = false;
    const cleanup = () => {
      if (closed || childWindow.isDestroyed()) return;
      closed = true;
      childWindow.webContents.off('will-navigate', onNav);
      childWindow.webContents.off('will-redirect', onRedirect);
      childWindow.webContents.off('did-navigate', onDidNav);
      childWindow.close();
    };
    const onNav = (event, navUrl) => {
      if (closed) return;
      if (!isOAuthDomain(navUrl) && !isAllowedDomain(navUrl)) {
        try { const p = new URL(navUrl).protocol; if (p !== 'https:' && p !== 'http:') event.preventDefault(); }
        catch { event.preventDefault(); }
      }
    };
    const onRedirect = (_event, navUrl) => { if (isAllowedDomain(navUrl)) cleanup(); };
    const onDidNav = (_event, navUrl) => { if (isAllowedDomain(navUrl)) cleanup(); };

    // Das Popup hat keine Adressleiste: der Host im Titel ist die einzige Gegenprobe gegen eine
    // untergeschobene Anmeldeseite. Der Seitentitel wird bewusst nicht uebernommen.
    const setHostTitle = (u) => {
      if (childWindow.isDestroyed()) return;
      let host = '';
      try { host = new URL(u).hostname; } catch {}
      childWindow.setTitle(host ? `${t('Anmeldung', 'Sign In', 'Connexion', 'Accesso')} - ${host}` : t('Anmeldung', 'Sign In', 'Connexion', 'Accesso'));
    };
    childWindow.webContents.on('page-title-updated', (e) => e.preventDefault());
    childWindow.webContents.on('did-navigate', (_e, u) => setHostTitle(u));
    setHostTitle(initialUrl);

    childWindow.webContents.on('will-navigate', onNav);
    childWindow.webContents.on('will-redirect', onRedirect);
    childWindow.webContents.on('did-navigate', onDidNav);

    // Verschachteltes window.open aus dem Popup (Provider-SSO) ebenfalls steuern.
    childWindow.webContents.setWindowOpenHandler(oauthWindowOpenHandler(() => {
      try { return childWindow.isDestroyed() ? '' : childWindow.webContents.getURL(); } catch { return ''; }
    }));
  });

  // Navigation Guards
  wc.on('will-navigate', (event, navUrl) => {
    // claude.ai/bekannte-OAuth/OAuth-Authorize immer zulassen. looksLikeOAuthUrl deckt
    // den Connector-Approve ab, der im selben Fenster zum Provider (Host nicht in der
    // Allowlist) navigiert; ohne das blockt der Guard still -> "Approve tut nichts".
    if (isAllowedDomain(navUrl) || isOAuthDomain(navUrl) || looksLikeOAuthUrl(navUrl)) return;
    // Mid-OAuth: sind wir bereits auf einer externen Provider-Seite (per OAuth dorthin
    // gelangt), dessen eigene Folge-Schritte (Login etc.) per https zulassen, bis es
    // zurueck auf claude.ai redirected. Startup (leer/about:blank) faellt nicht darunter.
    let onProvider = false;
    try { onProvider = new URL(wc.getURL()).protocol === 'https:' && !isAllowedDomain(wc.getURL()); } catch {}
    let proto = '';
    try { proto = new URL(navUrl).protocol; } catch {}
    // Mid-OAuth nur auf der gleichen Registrable-Domain wie die Provider-Seite
    // zulassen; fremde https-Hosts (Marketing-/Hilfe-Links der Provider-Seite)
    // gehen extern, damit die View kein offener Browser wird.
    let sameSite = false;
    try {
      const a = new URL(navUrl).hostname.split('.').slice(-2).join('.');
      const b = new URL(wc.getURL()).hostname.split('.').slice(-2).join('.');
      sameSite = !!a && a === b;
    } catch {}
    if (onProvider && proto === 'https:' && sameSite) return;
    event.preventDefault();
    if (proto === 'https:' || proto === 'http:' || proto === 'mailto:') openExternalSafe(navUrl);
  });

  wc.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return; // Hauptframe entscheidet will-navigate
    const navUrl = event.url;
    // Subframes enger: ein blosses looksLikeOAuthUrl reicht fuer ein eingebettetes
    // iframe nicht, nur zulassen wenn die Top-Level-Seite selbst claude.ai ist.
    const topAllowed = isAllowedDomain(wc.getURL());
    if (isAllowedDomain(navUrl) || isOAuthDomain(navUrl) || (topAllowed && looksLikeOAuthUrl(navUrl))) return;
    // Stripe rendert den Bezahlvorgang komplett in eigene iframes. Nur freigeben, wenn
    // die Seite darueber wirklich claude.ai ist, und bewusst nicht ueber isAllowedDomain:
    // Skript-Injection, Theme und window.open sollen dort weiterhin nicht greifen.
    if (topAllowed && isPaymentFrameDomain(navUrl)) return;
    // 3-D-Secure: Stripe laedt die Bestaetigungsseite der Bank in einen Unterframe seines eigenen
    // Frames. Alles, was innerhalb eines Stripe-Frames navigiert, gehoert zum Bezahlvorgang.
    if (topAllowed) {
      for (let f = event.frame && event.frame.parent; f; f = f.parent) {
        if (isPaymentFrameDomain(f.url)) return;
      }
    }
    // Electron cancelt hier ohne did-fail-load und ohne Konsolenmeldung. Ein fehlender
    // Host in der Allowlist sieht fuer den Nutzer deshalb aus wie "haengt einfach", zuletzt
    // beim Turnstile-iframe (1.3.11) und bei den Stripe-Frames. Diese Zeile macht den
    // naechsten Fall aus einem Terminal-Start heraus sofort sichtbar.
    console.warn('[nav] subframe blocked:', navUrl, '| top:', wc.getURL());
    event.preventDefault();
  });

  // Schliesst sich die Seite selbst (window.close() am Ende einer Anmeldung), bliebe ein toter Tab
  // stehen. closeTab entfernt die Listener vorher, hier kommt also nur das ungewollte Ende an.
  wc.once('destroyed', () => {
    if (!mainWindow || mainWindow.isDestroyed() || !tabs.some(tab => tab.view === view)) return;
    if (tabs.length === 1) createTab();
    // Nicht fuer Strg+Umschalt+T merken: die Seite hat sich absichtlich geschlossen.
    closeTab(tabs.findIndex(tab => tab.view === view), false);
  });

  wc.on('focus', () => { if (findOpen && tabs[activeTabIndex]?.view === view) closeFind(); });

  wc.on('found-in-page', (_e, r) => {
    if (findOpen && tabs[activeTabIndex]?.view === view && mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send('find-result', { n: r.activeMatchOrdinal, total: r.matches });
  });

  // Tab-Titel
  wc.on('page-title-updated', (e, title) => {
    e.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(`Desktop for Claude v${version}`);
    const idx = tabs.findIndex(tab => tab.view === view);
    if (idx >= 0) {
      const clean = cleanTabTitle(title) || t('Neuer Chat', 'New Chat', 'Nouvelle conversation', 'Nuova chat');
      if (tabs[idx].title !== clean) { tabs[idx].title = clean; sendTabsUpdate(); saveWindowState(); }
    }
  });

  // Theme-Controller schon bei dom-ready injizieren (vor dem ersten Content-Paint),
  // damit beim neuen Tab/Reload kein heller/grauer claude.ai-Frame aufblitzt.
  wc.on('dom-ready', () => {
    if (alive(wc) && isAllowedDomain(wc.getURL())) wc.executeJavaScript(themeScript()).catch(() => {});
  });
  const ownTab = () => tabs.find(tb => tb.view === view);
  // Restliche Skripte + Theme-Reassert bei vollem Load
  wc.on('did-finish-load', () => {
    updateTitle();
    injectScripts(wc);
    if (contentZoom) wc.setZoomLevel(contentZoom);
    const tab = ownTab();
    if (tab && !wc.getURL().startsWith('data:')) tab.offlineRetries = 0;
  });
  // Das Menue-Kuerzel CmdOrCtrl+Plus trifft auf Layouts ohne Shift-Plus (z.B. deutsch) nie,
  // darum hier per key statt keyCode. preventDefault unterdrueckt auch das Menue-Kuerzel.
  wc.on('before-input-event', (e, input) => {
    if (handleTabKeys(e, input)) return;
    if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return;
    const step = { '+': 0.5, '=': 0.5, '-': -0.5, '0': 0 }[input.key];
    if (step === undefined) return;
    e.preventDefault();
    zoomContent(step);
  });

  // Aktuelle URL am Tab mitfuehren, damit Offline-Restore und Session-Wiederherstellung
  // den echten Chat kennen. data: ausschliessen, sonst frisst die Offline-Seite die URL.
  const syncTabUrl = (url) => {
    const tab = ownTab();
    if (tab && url && !url.startsWith('data:') && tab.url !== url) { tab.url = url; saveWindowState(); }
  };
  wc.on('did-navigate', (_e, url) => syncTabUrl(url));
  // SPA-Navigation (Chat-Wechsel): Scripts re-injizieren
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame) { reinjectScripts(wc); syncTabUrl(url); }
  });

  // Neue Seite oder abgestuerzter Renderer: ein alter "antwortet"-Punkt wuerde sonst haengen.
  const clearBusy = () => {
    const tab = ownTab();
    if (tab && tab.busy) { tab.busy = false; sendTabsUpdate(); }
  };
  wc.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) clearBusy(); });

  // net.isOnline() sieht nur die Netzwerkschnittstellen. DNS-Fehler, ein weggebrochenes VPN oder ein
  // Captive Portal liessen den Tab sonst leer stehen. Hier gibt es die Offline-Seite mit Neu-laden-Knopf.
  wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
    if (!isMainFrame || !NET_ERROR_CODES.has(code)) return;
    const tab = ownTab();
    if (!tab) return;
    showOfflinePage(tab);
    // Die Seite verspricht eine automatische Wiederverbindung. Ohne Netz uebernimmt das die
    // Online-Flanke, hier geht es um Fehler bei bestehender Verbindung.
    const delay = OFFLINE_RETRY_MS[Math.min(tab.offlineRetries || 0, OFFLINE_RETRY_MS.length - 1)];
    tab.offlineRetries = (tab.offlineRetries || 0) + 1;
    clearTimeout(tab.offlineRetryTimer);
    tab.offlineRetryTimer = setTimeout(() => {
      if (isOnline && alive(view) && view.webContents.getURL().startsWith('data:')) view.webContents.loadURL(tab.url || 'https://claude.ai');
    }, delay);
  });

  // Ohne eigenes Menue tat ein Rechtsklick in claude.ai gar nichts. Seiten mit eigenem Kontextmenue
  // unterdruecken das Ereignis selbst.
  wc.on('context-menu', (_e, p) => {
    const items = [];
    if (p.linkURL && /^https?:/i.test(p.linkURL)) {
      items.push({ label: t('Link im Browser öffnen', 'Open link in browser', 'Ouvrir le lien dans le navigateur', 'Apri il link nel browser'), click: () => openExternalSafe(p.linkURL) });
      items.push({ label: t('Link kopieren', 'Copy link', 'Copier le lien', 'Copia link'), click: () => { clipboard.writeText(p.linkURL).catch(() => {}); } });
    }
    if (p.isEditable) {
      if (items.length) items.push({ type: 'separator' });
      items.push({ role: 'cut', label: t('Ausschneiden', 'Cut', 'Couper', 'Taglia'), enabled: p.editFlags.canCut });
      items.push({ role: 'copy', label: t('Kopieren', 'Copy', 'Copier', 'Copia'), enabled: p.editFlags.canCopy });
      items.push({ role: 'paste', label: t('Einfügen', 'Paste', 'Coller', 'Incolla'), enabled: p.editFlags.canPaste });
      items.push({ type: 'separator' });
      items.push({ role: 'selectAll', label: t('Alles auswählen', 'Select all', 'Tout sélectionner', 'Seleziona tutto') });
    } else if (p.selectionText && p.selectionText.trim()) {
      if (items.length) items.push({ type: 'separator' });
      items.push({ role: 'copy', label: t('Kopieren', 'Copy', 'Copier', 'Copia') });
    }
    if (items.length && mainWindow && !mainWindow.isDestroyed()) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });

  // Crash-Recovery
  wc.on('unresponsive', () => noteHang('tab unresponsive'));
  wc.on('responsive', () => noteHang('tab responsive'));
  wc.on('render-process-gone', (_, details) => {
    if (details.reason === 'clean-exit' || wc.isDestroyed()) return;
    noteHang(`tab gone ${details.reason} ${details.exitCode}`);
    clearBusy();
    const tab = ownTab();
    if (!tab) return;
    // Gemeint ist ein Schutz gegen Crash-Schleifen. Ohne Zeitfenster summierte der Zaehler
    // ueber Tage und der Tab blieb beim vierten Crash endgueltig leer.
    const crashAt = Date.now();
    if (crashAt - (tab.lastCrashAt || 0) > CRASH_WINDOW_MS) tab.crashCount = 0;
    tab.lastCrashAt = crashAt;
    tab.crashCount = (tab.crashCount || 0) + 1;
    if (tab.crashCount > MAX_CRASH_RELOADS) {
      console.error(`Tab crashed ${tab.crashCount}x (${details.reason}), giving up.`);
      return;
    }
    console.error(`Tab crashed (${details.reason}), reload ${tab.crashCount}/${MAX_CRASH_RELOADS}...`);
    setTimeout(() => { if (alive(wc)) wc.reload(); }, 300);
  });
}

// View-Erstellung + Pool

function createContentView() {
  const view = new WebContentsView({
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      partition: 'persist:claude',
      backgroundThrottling: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload-content.js')
    }
  });
  view.setBackgroundColor(theme().bg);
  // Die Ansicht liegt unten ueber dem Rahmen-Ring der Tab-Leiste; ohne eigene Rundung verdeckt sie ihn.
  if (windowsRounded) view.setBorderRadius(CORNER_RADIUS - WINDOW_BORDER);
  view.setVisible(false);
  view.webContents.setUserAgent(chromeUA);
  return view;
}

function drainPool() {
  while (viewPool.length > 0) {
    const v = viewPool.pop();
    if (alive(v)) v.webContents.close();
  }
}

// Erst nach dem ersten Tab nachfuellen: frueher mitgeladen bremste der Pool ihn um ~190 ms.
let poolArmed = false;

function fillPool() {
  poolArmed = true;
  // Offline geladen landen beide Views auf der Fehlerseite; die Online-Flanke fuellt nach.
  if (!mainWindow || mainWindow.isDestroyed() || !isOnline) return;
  while (viewPool.length < POOL_SIZE) {
    const view = createContentView();
    setupView(view);
    view.webContents.on('did-fail-load', (_e, code, _d, _u, isMainFrame) => { if (isMainFrame && code !== -3) view._cdFailed = true; });
    view.webContents.loadURL('https://claude.ai');
    view._cdBornAt = Date.now();
    viewPool.push(view);
  }
}

// Alte Views im Hintergrund ersetzen statt sie beim naechsten Strg+T zu zeigen. Laeuft
// am Fokus: dann ist die App ohnehin aktiv, und bis zum naechsten Tab ist die neue fertig.
function refreshStalePool() {
  const now = Date.now();
  const stale = viewPool.filter(v => now - (v._cdBornAt || now) > POOL_MAX_AGE_MS);
  if (!stale.length || !isOnline) return;
  for (const v of stale) {
    viewPool.splice(viewPool.indexOf(v), 1);
    if (alive(v)) v.webContents.close();
  }
  fillPool();
}

function getPooledView() {
  // Auch bei leerem Pool nachfuellen, sonst bliebe er nach drainPool() dauerhaft leer.
  if (poolArmed) setTimeout(fillPool, POOL_REFILL_MS);
  while (viewPool.length > 0) {
    const view = viewPool.shift();
    // Bei Dauerfokus kommt refreshStalePool nie dran: zu alt lieber frisch laden.
    if (Date.now() - (view._cdBornAt || 0) > POOL_MAX_AGE_MS) { if (alive(view)) view.webContents.close(); continue; }
    // Vorgeladen kann eine View abgestuerzt sein, offline auf der Fehlerseite stehen oder noch die
    // Anmeldeseite von vor dem Login zeigen. Dann lieber frisch laden.
    if (alive(view) && !view.webContents.isCrashed() && !view._cdFailed && !/^https:\/\/claude\.ai\/login/.test(view.webContents.getURL())) return view;
    if (alive(view)) view.webContents.close();
  }
  return null;
}


// Tab-Operationen

// defer: Tab anlegen ohne zu laden und ohne zu aktivieren. Geladen wird beim ersten
// Anklicken (pendingUrl in switchToTab). Fuer den Session-Restore, damit N Tabs nicht
// gleichzeitig claude.ai anfragen.
function createTab(url = 'https://claude.ai', defer = false, title = '') {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  if (tabs.length >= MAX_TABS) { if (!defer) notifyTabLimit(); return null; }
  closeAppMenu();   // sonst laege die neue View ueber dem offenen Menue (Strg+T)

  // Pool-Views laden https://claude.ai und landen damit ohnehin auf /new.
  let view = (!defer && /^https:\/\/claude\.ai(\/new)?\/?$/.test(url)) ? getPooledView() : null;
  if (!view) {
    view = createContentView();
    setupView(view);
    if (!defer) view.webContents.loadURL(url);
  }

  mainWindow.contentView.addChildView(view);
  tabs.push({ id: ++tabSeq, view, title: title || t('Neuer Chat', 'New Chat', 'Nouvelle conversation', 'Nuova chat'), url, crashCount: 0, pendingUrl: defer ? url : null });
  if (!defer) switchToTab(tabs.length - 1);
  else sendTabsUpdate();
  return tabs[tabs.length - 1];
}

// Die uebrigen Tabs der letzten Sitzung laden nach dem aktiven im Hintergrund, einer nach dem anderen,
// damit der erste Wechsel nicht auf das Laden wartet. Begrenzt, weil jeder geladene Tab rund 250 MB
// kostet (gemessen); der Rest laedt wie bisher beim Anklicken.
// Eine versteckt geladene View hat die Groesse 0x0 und zeichnet nie, der erste Wechsel baute die
// Seite dann sichtbar auf. Darum liegt sie beim Laden in voller Groesse sichtbar unter dem aktiven
// Tab und wird erst danach versteckt.
const PRELOAD_TABS = Math.min(5, Math.floor(os.totalmem() / 2 ** 32));
const PRELOAD_PAINT_MS = 1500;
function preloadNextTab(left = PRELOAD_TABS) {
  const tab = left > 0 && tabs.find(tb => tb.pendingUrl && alive(tb.view));
  const active = tabs[activeTabIndex];
  if (!tab || !active || !alive(active.view) || !mainWindow || mainWindow.isDestroyed()) return;
  const url = tab.pendingUrl;
  tab.pendingUrl = null;
  tab.preloadLeft = left;   // closeTab setzt die Kette fort, falls der Tab mitten im Laden geschlossen wird
  mainWindow.contentView.addChildView(tab.view, 0);
  tab.view.setBounds(active.view.getBounds());
  tab.view.setVisible(true);
  tab.view.webContents.once('did-stop-loading', () => {
    tab.preloadLeft = 0;   // ab hier traegt der Timer die Kette, er ueberlebt das Schliessen
    setTimeout(() => {
      if (tabs[activeTabIndex] !== tab && alive(tab.view)) tab.view.setVisible(false);
      preloadNextTab(left - 1);
    }, PRELOAD_PAINT_MS);
  });
  tab.view.webContents.loadURL(url);
}

function notifyTabLimit() {
  notify({ title: 'Desktop for Claude', body: t(
    `Mehr als ${MAX_TABS} Tabs gehen nicht. Schließe zuerst einen Tab.`,
    `No more than ${MAX_TABS} tabs. Close a tab first.`,
    `Pas plus de ${MAX_TABS} onglets. Fermez d’abord un onglet.`,
    `Non più di ${MAX_TABS} schede. Chiudi prima una scheda.`) });
}

let lastViewBounds = '';

// setBackgroundThrottling zur Laufzeit nicht anfassen: false pinnt disable_hidden_, der Renderer
// bekommt beim Wiederanzeigen kein WasShown und die Flaeche bleibt schwarz (gemessen, Electron 41).

// Beim Fenster-Fokus (z.B. Alt+Tab) landet der Tastaturfokus sonst im Tabbar
// (Top-Level-WebContents) auf dem ersten Button (win-min) statt im Chat-Inhalt,
// wodurch der erste Tastendruck das Fenster minimiert. Fokus auf die aktive View
// umlenken. Deferred, weil Electron den nativen Fokus nach dem Event restauriert.
function focusActiveView() {
  setImmediate(() => {
    // Offenes App-Menue behaelt den Tastaturfokus (Pfeiltasten, Enter, Escape), das Suchfeld ebenso.
    if (appMenuView || findOpen) return;
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) return;
    const active = tabs[activeTabIndex];
    if (!active || !alive(active.view)) return;
    try { active.view.webContents.focus(); } catch {}
  });
}

const resizeActiveView = throttle(() => {
  if (!mainWindow || mainWindow.isDestroyed() || !tabs[activeTabIndex]) return;
  // getBounds statt getContentBounds: rahmenlos sind beide gleich, aber unter X11 liefert
  // getContentBounds beim resize-Event noch die alte Groesse, beim Maximieren stand dann
  // 1-2 Frames ein Streifen ohne Inhalt. Nativ unter Wayland sind beide stets identisch.
  const b = mainWindow.getBounds();
  const nh = getNotificationBarHeight();
  const bw = WINDOW_BORDER;
  const topInset = TAB_BAR_HEIGHT + nh + bw;
  const key = `${b.width}:${b.height}:${nh}`;
  if (key === lastViewBounds) return;
  lastViewBounds = key;
  tabs[activeTabIndex].view.setBounds({ x: bw, y: topInset, width: Math.max(0, b.width - 2 * bw), height: Math.max(0, b.height - topInset - bw) });
}, 16);

// Nach einem Resize-Burst (Tiling/Half-Screen) ein letztes autoritatives Relayout.
// Auf X11 bleibt die WebContentsView nach dem Tiling sonst mit veralteten Bounds
// haengen: Inhalt verschoben oder Fensterrest schwarz/grau. Cache leeren + finales
// Relayout. Wenn das Fenster dieselben Bounds behaelt und nur die Compositor-Surface
// haengt, ist setBounds mit identischen Werten ein No-op und die Flaeche bleibt
// schwarz - darum zusaetzlich ein echter 1px-Delta (kurz verkleinern, zuruecksetzen),
// der eine Neukomposition erzwingt.
const settleActiveView = debounce(() => {
  if (!mainWindow || mainWindow.isDestroyed() || !tabs[activeTabIndex] || !alive(tabs[activeTabIndex].view)) return;
  // Nicht am unsichtbaren Fenster herumschieben: ein Bounds-Wechsel ohne Sichtbarkeit
  // hinterlaesst eine Surface-ID, auf deren Frame der Compositor dann wartet.
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) return;
  lastViewBounds = '';
  resizeActiveView();
  const view = tabs[activeTabIndex].view;
  try {
    const b = view.getBounds();
    view.setBounds({ x: b.x, y: b.y, width: b.width, height: Math.max(0, b.height - 1) });
    setImmediate(() => { if (alive(view)) view.setBounds(b); });
  } catch {}
}, 200);

// Manueller Repaint fuer den Fall, dass die Compositor-Surface leer bleibt. Bewusst
// dieselbe setVisible-Sequenz wie switchToTab, denn das Weg-und-zurueck-Wechseln ist
// der einzige nachweislich funktionierende Weg, die Surface neu anzuhaengen. Ueber
// switchToTab selbst geht es nicht: dort greift der Early-Return auf den aktiven Tab.
function repaintActiveView() {
  const a = tabs[activeTabIndex];
  if (!a || !alive(a.view)) return;
  try {
    a.view.setVisible(false);
    // Echte Verzoegerung statt setImmediate: das Verstecken muss einen Frame lang stehen,
    // sonst zieht der Compositor Hide und Show zu einem No-op zusammen.
    setTimeout(() => {
      if (!alive(a.view) || tabs[activeTabIndex] !== a) return;
      a.view.setVisible(true);
      lastViewBounds = '';
      resizeActiveView();
      focusActiveView();
    }, 50);
  } catch {}
}

// Letzte Eskalationsstufe: View neu nach oben haengen, ohne die Seite neu zu laden.
// Nur addChildView, kein removeChildView davor: bis Electron 44.5.1 blieb eine abgehaengte und wieder
// angehaengte View unter Linux dauerhaft auf "hidden" stehen (electron/electron#54626, mit 44.11.4
// als behoben gemessen). Genau das liess die claude.ai-Flaeche leer zurueck.
function reattachActiveView() {
  const a = tabs[activeTabIndex];
  if (!a || !alive(a.view) || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.contentView.addChildView(a.view);
    a.view.setVisible(true);
    lastViewBounds = '';
    resizeActiveView();
    focusActiveView();
  } catch {}
}

// Ausloeser-unabhaengiger Auffangpfad fuer die schwarze Flaeche. Haengt die Compositor-
// Surface, bekommt der Renderer keine BeginFrames mehr und requestAnimationFrame verstummt,
// waehrend IPC und Timer weiterlaufen. Genau das misst der Heartbeat. Nur die aktive View wird
// gepingt: Hintergrund-Tabs bekommen absichtlich keine Frames.
// Der Renderer antwortet zweimal: sofort ('alive', beweist nur dass er lebt) und aus
// requestAnimationFrame ('raf', kommt nur solange Frames laufen). Erst beide zusammen sind
// aussagekraeftig - lebendig plus stumm heisst haengende Surface, gar keine Antwort heisst
// nur beschaeftigter Renderer, dagegen hilft kein Repaint.
const FRAME_CHECK_MS = 4000, FRAME_MISS_LIMIT = 2;
let frameRaf = true, frameAlive = false, frameMisses = 0, repairStep = 0, surfaceRepairs = 0;

// Reparieren in Stufen. Hilft die billigste nicht, ist der naechste Durchlauf eine Stufe
// haerter, statt denselben wirkungslosen Repaint alle paar Sekunden zu wiederholen.
function repairSurface() {
  surfaceRepairs++;
  const step = repairStep++;
  console.warn(`Surface stumm, Reparatur Stufe ${step} (#${surfaceRepairs})`);
  if (step === 0) repaintActiveView();
  else if (step === 1) settleActiveView();
  else { reattachActiveView(); repairStep = 2; }
}

function startSurfaceWatchdog() {
  ipcMain.on('cd-frame-pong', (e, kind) => {
    const a = tabs[activeTabIndex];
    if (!a || !alive(a.view) || e.sender !== a.view.webContents) return;
    if (kind === 'raf') frameRaf = true; else frameAlive = true;
  });
  setInterval(() => {
    const a = tabs[activeTabIndex];
    // Nur bei Fokus: unter Wayland bekommt ein verdecktes Fenster keine Frames, ohne dass die Seite
    // davon weiss, und der Watchdog hielte das fuer eine haengende Flaeche. Die Rueckkehr zur App
    // gibt dem Fenster den Fokus, eine wirklich leere Flaeche faellt also weiter auf.
    const watchable = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
      && !mainWindow.isMinimized() && mainWindow.isFocused() && a && alive(a.view) && a.view.getVisible();
    if (!watchable) { frameRaf = true; frameMisses = 0; repairStep = 0; return; }
    if (frameRaf || !frameAlive) { frameMisses = 0; repairStep = 0; }
    else frameMisses++;
    frameRaf = false; frameAlive = false;
    try { a.view.webContents.send('cd-frame-ping'); } catch {}
    if (frameMisses >= FRAME_MISS_LIMIT) { frameMisses = 0; repairSurface(); }
  }, FRAME_CHECK_MS);
}

// force: der bisher aktive Tab ist schon weg (closeTab), der Kurzweg fuer "Klick auf den aktiven Tab" gilt dann nicht.
function switchToTab(index, force = false) {
  if (index < 0 || index >= tabs.length || !mainWindow || mainWindow.isDestroyed()) return;
  closeFind();   // Treffer und Zaehler gehoeren zum bisherigen Tab
  const target = tabs[index];
  if (!alive(target.view)) return;

  if (!force && index === activeTabIndex && target.view.getVisible()) {
    sendTabsUpdate();
    // Der Klick auf den schon aktiven Tab liess den Tastaturfokus in der Tab-Leiste.
    focusActiveView();
    return;
  }

  // Alten Tab verstecken
  const prev = tabs[activeTabIndex];
  if (prev && alive(prev.view)) prev.view.setVisible(false);
  if (prev && prev !== target) lastTabId = prev.id;

  activeTabIndex = index;
  target.unread = false;
  setViewIdle(target.view, mainWindowIdle());

  target.view.setVisible(true);
  if (target.pendingUrl) { const u = target.pendingUrl; target.pendingUrl = null; target.view.webContents.loadURL(u); }

  lastViewBounds = '';
  resizeActiveView();
  // Ohne Fokus ging Tippen direkt nach Strg+T oder einem Tab-Wechsel ins Leere.
  focusActiveView();
  updateTitle();
  sendTabsUpdate();
  saveWindowState();
}

function closeTab(index, remember = true) {
  if (tabs.length <= 1 || index < 0 || index >= tabs.length) return;
  const tab = tabs[index];
  clearTimeout(tab.offlineRetryTimer);
  if (remember && typeof tab.url === 'string' && isAllowedDomain(tab.url)) {
    closedTabs.push(tab.url);
    if (closedTabs.length > 10) closedTabs.shift();
  }
  mainWindow.contentView.removeChildView(tab.view);

  if (activeTabIndex === index) {
    const newIdx = index > 0 ? index - 1 : 0;
    tabs.splice(index, 1);
    activeTabIndex = Math.min(newIdx, tabs.length - 1);
    switchToTab(activeTabIndex, true);
  } else {
    tabs.splice(index, 1);
    if (activeTabIndex > index) activeTabIndex--;
    if (activeTabIndex >= tabs.length) activeTabIndex = tabs.length - 1;
  }

  setImmediate(() => {
    if (alive(tab.view)) {
      tab.view.webContents.removeAllListeners();
      tab.view.webContents.close();
    }
  });
  sendTabsUpdate();
  saveWindowState();
  if (tab.preloadLeft) preloadNextTab(tab.preloadLeft - 1);
}

function cycleTab(step) {
  if (tabs.length > 1) switchToTab((activeTabIndex + step + tabs.length) % tabs.length);
}

// Strg+Tab vor der Seite abfangen. Das Menue-Kuerzel greift nur, wenn die Seite die Taste nicht
// selbst behandelt und das Fenster als aktiv gilt (gemessen). preventDefault unterdrueckt es.
function handleTabKeys(e, input) {
  if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return false;
  const key = input.key.toLowerCase();
  if (key === 'tab') cycleTab(input.shift ? -1 : 1);
  else if (!input.shift && key === 'f') openFind();
  else if (input.shift && key === 't') reopenTab();
  else if (input.shift && key === 'a') toggleLastTab();
  else return false;
  e.preventDefault();
  return true;
}

// Suche im Chat: das Eingabefeld liegt in der Tab-Leiste, findInPage laeuft in der aktiven View.
function openFind() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  closeAppMenu();
  findOpen = true;
  mainWindow.webContents.focus();
  mainWindow.webContents.send('find-open');
}

function closeFind() {
  if (!findOpen) return;
  findOpen = false;
  const a = tabs[activeTabIndex];
  if (a && alive(a.view)) a.view.webContents.stopFindInPage('clearSelection');
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('find-close');
  focusActiveView();
}

function reopenTab() {
  const url = closedTabs.pop();
  if (url && !createTab(url)) closedTabs.push(url);
}

function toggleLastTab() {
  const i = tabIndexById(lastTabId);
  if (i >= 0) switchToTab(i);
}

function tabIndexById(id) {
  return tabs.findIndex(tab => tab.id === id);
}

// Der Fenster-State speichert die Tabs in Array-Reihenfolge, die neue Ordnung bleibt also erhalten.
function moveTab(id, to) {
  const from = tabIndexById(id);
  if (from < 0 || from === to || !Number.isInteger(to) || to < 0 || to >= tabs.length) return;
  const active = tabs[activeTabIndex];
  tabs.splice(to, 0, tabs.splice(from, 1)[0]);
  activeTabIndex = tabs.indexOf(active);
  sendTabsUpdate();
  saveWindowState();
  focusActiveView();
}

function updateTitle() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const title = `Desktop for Claude v${version}`;
  if (mainWindow.getTitle() !== title) mainWindow.setTitle(title);
}

// Theme-Wechsel

// Einziger Weg, den Farbmodus zu setzen: Tab-Leisten-Cycle und Design-Fenster laufen beide
// hier durch.
function setThemeMode(mode) {
  if (!THEME_MODES.includes(mode) || mode === themeMode) return;
  themeMode = mode;
  applyThemeToAllViews();

  const bg = theme().bg;
  const active = tabs[activeTabIndex]?.view;
  if (active && alive(active)) active.setBackgroundColor(bg);

  // claude.ai bleibt immer im dark-Modus; White entsteht per GPU-Invert im injizierten Theme
  // (data-cd-theme="light" -> filter:invert am Wurzelknoten, ~6ms statt ~480ms fuer claude.ais
  // prefers-color-scheme-Palettenwechsel). Deshalb kein Farbschema-Flip mehr.
  nativeTheme.themeSource = 'dark';
  sendThemeUpdate();

  for (const tab of tabs) {
    if (tab.view !== active && alive(tab.view)) tab.view.setBackgroundColor(bg);
  }

  setTimeout(fillPool, POOL_REFILL_AFTER_SWITCH_MS);
  saveWindowState();
}

// Icons dem gewaehlten Stil nachziehen: Fenster, Tray und die im Icon-Theme abgelegten
// Groessen, aus denen Dock und Taskleiste ihr angeheftetes Symbol lesen.
// Snap liefert sein Icon ueber die gebundelte .desktop, Schreiben in ~/ waere dort ein
// No-op und macht nur journalctl-Laerm.
function syncDesktopIcons() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(icon());
  refreshTrayImage();
  if (isSnap) return;

  if (process.platform !== 'linux') return;

  // Der Dateiname MUSS von Anthropics claude-desktop.png abweichen: das User-Icon-Theme
  // schlaegt /usr/share/icons, ein Stilwechsel hier wuerde sonst deren Menue-Icon mitfaerben.
  // Der Beta-Build schreibt nur sein eigenes Icon, nie das des Stable-Builds.
  const iconFile = isBeta ? 'desktop-for-claude-beta.png' : 'desktop-for-claude.png';
  const hicolor = path.join(app.getPath('home'), '.local', 'share', 'icons', 'hicolor');
  for (const sz of ICON_THEME_SIZES) {
    const target = path.join(hicolor, sz, 'apps', iconFile);
    try {
      if (fs.existsSync(target)) fs.copyFileSync(icon(), target);
    } catch {}
  }
  // execFile statt exec: der Pfad kommt aus $HOME und ginge sonst durch die Shell.
  execFile('gtk-update-icon-cache', ['-t', '-f', hicolor], () => {});
}

const syncDesktopIconsSoon = debounce(syncDesktopIcons, 800);

// Design-Toggle

function setDesignStyle(style) {
  if (!DESIGN_STYLES.includes(style) || style === designStyle) return;
  designStyle = style;

  // Live wie beim Farbmodus. Frueher lud das Tab-Leiste und aktiven Tab neu, im Hell-Modus
  // stand dabei kurz die dunkle Seite da, bis der Invert wieder griff.
  applyThemeToAllViews();
  sendThemeUpdate();
  sendDesignUpdate();
  // Icons kopieren und den Icon-Cache erneuern kostet 25-40 ms: erst nach dem sichtbaren
  // Wechsel und gebuendelt, wenn man im App-Theme-Fenster durch die Stile klickt.
  syncDesktopIconsSoon();

  setTimeout(fillPool, POOL_REFILL_AFTER_SWITCH_MS);
  saveWindowState();
}

// Bug-Report-Dialog

const BUG_EMAIL = 'simonlinuxcraft@pm.me';
const WEB3FORMS_ACCESS_KEY = 'f72095f3-b338-4fa5-8462-5ddee347eb32';
const WEB3FORMS_ENDPOINT = 'https://api.web3forms.com/submit';

// Solange das hier leer ist, geht der Report direkt an Web3Forms und der Access-Key liegt
// im Client, aus dem asar extrahierbar. cloudflare-worker/ haelt den Key als Secret und
// limitiert die Rate: nach `wrangler deploy` hier die Worker-URL (.../submit) eintragen,
// dann faellt der Key aus dem Client weg. Siehe cloudflare-worker/README.md.
const BUG_REPORT_PROXY = '';

const BUG_SUBMIT_URL = BUG_REPORT_PROXY || WEB3FORMS_ENDPOINT;

function getAppMode() {
  if (process.env.APPIMAGE) return 'AppImage';
  if (isSnap) return 'Snap';
  if (!app.isPackaged) return 'Development';
  return 'Packaged';
}

// Im Snap ist die os-release des Hosts ohne system-observe gesperrt, dort verraet /proc/version
// die Distro ueber Kernel- und Compiler-Kennung.
function hostSystemInfo() {
  let distro = '?';
  try {
    if (isSnap) {
      distro = fs.readFileSync('/proc/version', 'utf8').trim();
    } else {
      const m = fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]*)/m);
      if (m) distro = m[1];
    }
  } catch {}
  // Der Snap-Launcher setzt XDG_CURRENT_DESKTOP=Unity und reicht den echten Wert in CD_REAL_DESKTOP durch.
  const desktop = process.env.CD_REAL_DESKTOP || process.env.XDG_CURRENT_DESKTOP || process.env.XDG_SESSION_DESKTOP || '?';
  let displays = '?';
  try {
    displays = screen.getAllDisplays().map(d => `${d.size.width}x${d.size.height}@${d.scaleFactor}`).join(', ');
  } catch {}
  return { distro, desktop, displays };
}

// Wer einen Haenger meldet, hat die App meist vorher neu gestartet, darum in einer Datei.
const HANG_LOG_FILE = path.join(app.getPath('userData'), 'hang-log.json');
let hangLog = null;
function readHangLog() {
  if (!hangLog) {
    try { hangLog = JSON.parse(fs.readFileSync(HANG_LOG_FILE, 'utf8')); } catch {}
    if (!Array.isArray(hangLog)) hangLog = [];
  }
  return hangLog;
}
function noteHang(what) {
  const log = readHangLog();
  const d = new Date();
  log.push(`${d.toISOString().slice(5, 10)} ${d.toTimeString().slice(0, 8)} ${what}`);
  log.splice(0, log.length - 10);
  fs.writeFile(HANG_LOG_FILE, JSON.stringify(log), () => {});
}

let gpuSummary = '?';
function cacheGpuSummary() {
  withTimeout(app.getGPUInfo('complete'), 4000).then(g => {
    const devs = (g && g.gpuDevice) || [];
    const d = devs.find(x => x.active) || devs[0] || {};
    const a = (g && g.auxAttributes) || {};
    gpuSummary = `${a.glRenderer || '?'} | 0x${(d.vendorId || 0).toString(16)}:0x${(d.deviceId || 0).toString(16)} ${d.driverVendor || ''} ${d.driverVersion || ''}`.trim();
  }).catch(() => {});
}

function hangInfo() {
  let comp = '?';
  try { comp = app.getGPUFeatureStatus().gpu_compositing; } catch {}
  return {
    gpu: `${gpuSummary} | compositing=${comp}`,
    hangs: readHangLog().join('; ') || 'none',
    uptime: `${Math.round(process.uptime() / 60)} min`
  };
}

async function copyDiagnosticsInfo() {
  const lines = [];
  lines.push(`App: Desktop for Claude v${app.getVersion()}`);
  lines.push(`Mode: ${getAppMode()}`);
  lines.push(`Electron: ${process.versions.electron}  Chrome: ${process.versions.chrome}  Node: ${process.versions.node}`);
  lines.push(`OS: ${process.platform} ${process.arch}  Kernel: ${os.release()}`);
  lines.push(`Session: XDG_SESSION_TYPE=${process.env.XDG_SESSION_TYPE || '?'}  WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY || ''}  DISPLAY=${process.env.DISPLAY || ''}`);
  const sys = hostSystemInfo();
  lines.push(`Distro: ${sys.distro}`);
  lines.push(`Desktop: ${sys.desktop}`);
  lines.push(`Displays: ${sys.displays}`);
  lines.push(`Locale: ${app.getLocale()}  sysLang: ${sysLang}`);
  lines.push(`UA: ${chromeUA}`);
  lines.push(`Surface-Repairs: ${surfaceRepairs}  Stufe: ${repairStep}`);
  const hi = hangInfo();
  lines.push(`Uptime: ${hi.uptime}`);
  lines.push(`Hangs: ${hi.hangs}`);

  try {
    const features = app.getGPUFeatureStatus();
    lines.push(`GPU-Features: ${Object.keys(features).sort().map(k => `${k}=${features[k]}`).join(', ')}`);
  } catch (e) {
    lines.push(`GPU-Features: error (${e && e.message || e})`);
  }

  try {
    const gpuInfo = await withTimeout(app.getGPUInfo('complete'), 4000);
    if (gpuInfo && Array.isArray(gpuInfo.gpuDevice)) {
      gpuInfo.gpuDevice.forEach((d, i) => {
        lines.push(`GPU[${i}]: vendor=0x${(d.vendorId || 0).toString(16)} device=0x${(d.deviceId || 0).toString(16)} active=${d.active} driverVendor=${d.driverVendor || ''} driverVersion=${d.driverVersion || ''}`);
      });
    }
    const aux = gpuInfo && gpuInfo.auxAttributes;
    if (aux) {
      const glVendor = aux.glVendor || aux.gl_vendor || '';
      const glRenderer = aux.glRenderer || aux.gl_renderer || '';
      const glVersion = aux.glVersion || aux.gl_version || '';
      lines.push(`GL-Vendor: ${glVendor}`);
      lines.push(`GL-Renderer: ${glRenderer}`);
      lines.push(`GL-Version: ${glVersion}`);
    }
  } catch (e) {
    lines.push(`GPU-Info: error (${e && e.message || e})`);
  }

  const active = tabs[activeTabIndex];
  if (active && alive(active.view)) {
    try {
      const wgl = await withTimeout(active.view.webContents.executeJavaScript(`(()=>{try{const c=document.createElement('canvas');const gl=c.getContext('webgl2')||c.getContext('webgl');if(!gl)return{ok:false};const e=gl.getExtension('WEBGL_debug_renderer_info');return{ok:true,vendor:e?gl.getParameter(e.UNMASKED_VENDOR_WEBGL):'',renderer:e?gl.getParameter(e.UNMASKED_RENDERER_WEBGL):'',version:gl.getParameter(gl.VERSION),ua:navigator.userAgent};}catch(err){return{ok:false,err:String(err)};}})()`, true), 3000);
      if (wgl && wgl.ok) {
        lines.push(`WebGL-Vendor: ${wgl.vendor}`);
        lines.push(`WebGL-Renderer: ${wgl.renderer}`);
        lines.push(`WebGL-Version: ${wgl.version}`);
        lines.push(`navigator.userAgent: ${wgl.ua}`);
      } else {
        lines.push(`WebGL: not available (${wgl && wgl.err || ''})`);
      }
    } catch (e) {
      lines.push(`WebGL-Probe: error (${e && e.message || e})`);
    }
  }

  const text = lines.join('\n');
  try { await clipboard.writeText(text); } catch {}
  showCustomMessageBox({
    type: 'success',
    title: 'Desktop for Claude',
    heading: t('Diagnose-Infos kopiert', 'Diagnostics copied', 'Diagnostic copié', 'Diagnostica copiata'),
    message: t('Füge sie in deinen Fehlerbericht oder ein GitHub-Issue ein.', 'Paste them into your bug report or a GitHub issue.', 'Collez-le dans votre rapport de bug ou un ticket GitHub.', 'Incollala nella tua segnalazione o in una issue su GitHub.'),
    detail: text,
    width: 460
  });
}

// Immer nur ein Bestaetigungsdialog, auch wenn die Seite den Reset mehrfach anstoesst.
let resetDialogOpen = false;
async function resetClaudeVerification(targetTab) {
  if (resetDialogOpen) return;
  resetDialogOpen = true;
  const confirm = await showCustomMessageBox({
    type: 'warning',
    title: 'Desktop for Claude',
    danger: true,
    heading: t(
      'claude.ai-Cache und -Cookies zurücksetzen?',
      'Reset claude.ai cache and cookies?',
      'Réinitialiser le cache et les cookies de claude.ai ?',
      'Reimpostare cache e cookie di claude.ai?'
    ),
    message: t(
      'Du wirst danach erneut bei claude.ai angemeldet sein müssen. Hilft, wenn die Verifizierungs-Seite („Performing security verification") in einer Schleife hängt.',
      'You will need to sign in to claude.ai again afterwards. This helps when the verification page ("Performing security verification") gets stuck in a loop.',
      'Vous devrez ensuite vous reconnecter à claude.ai. Utile lorsque la page de vérification (« Performing security verification ») tourne en boucle.',
      'Dopodiché sarà necessario accedere di nuovo a claude.ai. Utile quando la pagina di verifica ("Performing security verification") rimane bloccata in un ciclo.'
    ),
    buttons: [t('Abbrechen', 'Cancel', 'Annuler', 'Annulla'), t('Zurücksetzen', 'Reset', 'Réinitialiser', 'Reimposta')],
    defaultId: 1,
    cancelId: 0
  });
  resetDialogOpen = false;
  if (!confirm || confirm.response !== 1) return;

  try {
    const ses = session.fromPartition('persist:claude');
    // Cloudflare bindet seinen Verdacht an Session-State (cf_clearance/__cf_bm, auch auf
    // challenges.cloudflare.com, plus Cache und Auth-Cache). Origin-gefiltertes Loeschen
    // liess davon genug stehen, dass die Partition CF-seitig "verbrannt" blieb und die
    // Verifizierung weiter in der Schleife hing. Empirisch verifiziert: nur ein vollstaendiges
    // Leeren der Partition (alle Origins, alle Caches) macht sie wieder durchlaessig.
    // Jeder Schritt einzeln gekapselt, damit ein fehlschlagender die restlichen nicht
    // verhindert. Aber nicht mehr stillschweigend: schlaegt hier etwas fehl, bleibt die
    // Partition CF-seitig verbrannt und der Nutzer erlebt nur "der Button tut nichts".
    const steps = [
      ['clearStorageData', () => ses.clearStorageData()],
      ['clearCache', () => ses.clearCache()],
      ['clearAuthCache', () => ses.clearAuthCache()],
      ['clearCodeCaches', () => ses.clearCodeCaches({})],
      ['clearHostResolverCache', () => ses.clearHostResolverCache()]
    ];
    const failed = [];
    for (const [name, run] of steps) {
      try { await run(); } catch (e) { failed.push(`${name}: ${(e && e.message) || e}`); }
    }
    domainCache.clear();
    if (failed.length) console.warn('resetClaudeVerification unvollstaendig:', failed.join(' | '));
  } catch (e) {
    console.error('resetClaudeVerification:', e);
  }

  // Vorgeladene Views gehoeren noch zur alten Sitzung.
  drainPool();
  const active = (targetTab && alive(targetTab.view)) ? targetTab : tabs[activeTabIndex];
  if (active && alive(active.view)) {
    active.view.webContents.loadURL('https://claude.ai');
  }
}

function showBugReportDialog() {
  if (bugReportWindow && !bugReportWindow.isDestroyed()) {
    bugReportWindow.focus();
    return;
  }
  const s = { ...bugReportStrings.en, ...(bugReportStrings[sysLang] || {}) };
  const th = theme();
  const ac = accent();
  const w = warnColor();
  const bg = th.bg;
  const fg = th.textActive;
  const sub = th.text;
  const inputBg = th.bgHover;
  const inputBorder = th.border;
  const btnBg = ac.from;
  const btnDisabled = th.bgActive;
  const successColor = '#3da66a';

  const sys = hostSystemInfo();
  const meta = {
    version: app.getVersion(),
    os: `${process.platform} ${process.arch} (${os.release()}) | ${sys.distro} | ${sys.desktop} ${process.env.XDG_SESSION_TYPE || '?'} | ${sys.displays}`,
    locale: app.getLocale() || sysLang || 'unknown',
    mode: getAppMode(),
    ...hangInfo()
  };

  // Startet in der Hoehe der Auswahl, danach passt die Seite die Hoehe je Schritt an.
  const brSize = fitToWorkArea(600, 380);
  const brPos = centerOnMainWindow(brSize.width, brSize.height);
  const win = new BrowserWindow({
    width: brSize.width, height: brSize.height, ...brPos, resizable: false, show: false,
    parent: mainWindow, modal: true,
    title: s.title, icon: icon(),
    backgroundColor: bg,
    autoHideMenuBar: true,
    frame: false, roundedCorners: windowsRounded,
    webPreferences: {
      preload: path.join(__dirname, 'preload-bugreport.js'),
      nodeIntegration: false, contextIsolation: true, sandbox: true
    }
  });
  bugReportWindow = win;
  applyUiScale(win, brSize.scale);
  revealWhenReady(win, true);
  win.setMenu(null);
  win.on('closed', () => { bugReportWindow = null; });

  const cfg = safeJson({
    bugEmail: BUG_EMAIL,
    submitUrl: BUG_SUBMIT_URL,
    // Ueber den Proxy braucht der Client keinen Key, der liegt dort als Worker-Secret.
    accessKey: BUG_REPORT_PROXY ? null : WEB3FORMS_ACCESS_KEY,
    meta,
    strings: s
  });

  const html = `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src ${new URL(BUG_SUBMIT_URL).origin};">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;font-size:13.5px;
  display:flex;flex-direction:column;height:100vh;overflow:hidden}
${customTitlebarCSS()}
.main{flex:1;padding:20px 24px 12px;overflow-y:auto;display:flex;flex-direction:column;min-height:0}
.main::-webkit-scrollbar{width:8px}
.main::-webkit-scrollbar-thumb{background:${inputBorder};border-radius:4px}
[hidden]{display:none!important}
/* Schritt 1: Weiche. Account-Fragen landen bei Anthropic, bevor jemand ein Formular ausfuellt. */
#choose-view{margin:auto 0}
h1{font-size:18px;font-weight:600;letter-spacing:-.2px;margin-bottom:5px}
.lead{color:${sub};font-size:12.5px;line-height:1.5;margin-bottom:16px}
.choice{display:flex;align-items:flex-start;gap:13px;width:100%;padding:14px;margin-bottom:10px;text-align:left;font:inherit;color:${fg};
  background:${inputBg};border:1.5px solid ${inputBorder};border-radius:11px;cursor:pointer;transition:border-color .15s,background .15s}
.choice:hover{border-color:${ac.from};background:${th.bgActive}}
.ci{flex:0 0 auto;width:40px;height:40px;border-radius:11px;display:flex;align-items:center;justify-content:center}
.ci.app{background:color-mix(in srgb,${ac.from} 15%,transparent);color:${ac.from}}
.ci.acc{background:${w.a(0.14)};color:${w.fg}}
.ct{display:block;font-weight:600;margin:2px 0 3px}
.cd{display:block;color:${sub};font-size:12px;line-height:1.45}
.chev{margin:auto 0 auto auto;color:${sub};flex:0 0 auto}
.center{margin:auto;text-align:center;max-width:420px;display:flex;flex-direction:column;align-items:center}
.center .ci{width:58px;height:58px;border-radius:16px;margin-bottom:16px}
.center h1{margin-bottom:8px}
.center .lead{font-size:13px;margin-bottom:20px}
/* Schritt 2: Formular */
.field{margin-bottom:12px;display:flex;flex-direction:column}
label.lbl{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:500;color:${fg};margin-bottom:6px}
label.lbl .ui-ico{color:${ac.from};flex:0 0 auto}
textarea,input[type=email]{background:${inputBg};color:${fg};border:1px solid ${inputBorder};
  border-radius:8px;padding:10px 12px;font-size:13.5px;font-family:inherit;outline:none;
  transition:border-color .15s,box-shadow .15s;resize:none}
textarea:focus,input[type=email]:focus{border-color:${ac.from};box-shadow:0 0 0 3px ${ac.from}22}
textarea.desc{min-height:110px;line-height:1.5}
textarea.errcodes{min-height:64px;line-height:1.45;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
.add{align-self:flex-start;display:inline-flex;align-items:center;gap:6px;margin:-2px 0 14px;padding:2px 0;background:none;border:none;
  color:${ac.from};font:inherit;font-size:12.5px;cursor:pointer}
.add:hover{text-decoration:underline}
.group{background:${inputBg};border:1px solid ${inputBorder};border-radius:10px;overflow:hidden}
.item{display:flex;align-items:center;gap:14px;padding:11px 14px;cursor:pointer}
.txt{display:flex;flex-direction:column;gap:3px;flex:1;min-width:0}
.ttl{font-weight:500}
.desc-s{color:${sub};font-size:12px;line-height:1.4}
.switch{appearance:none;-webkit-appearance:none;flex:0 0 auto;width:38px;height:22px;margin:0;border-radius:11px;background:${inputBorder};position:relative;cursor:pointer;transition:background .15s ease}
.switch::after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:${sub};transition:transform .15s ease,background .15s ease}
.switch:checked{background:linear-gradient(135deg,${ac.from},${ac.to})}
.switch:checked::after{transform:translateX(16px);background:#fff}
.nudge{display:none;gap:9px;align-items:flex-start;padding:10px 12px;margin:-2px 0 14px;
  background:${w.a(0.12)};border:1px solid ${w.a(0.5)};border-radius:8px;font-size:12.5px;line-height:1.45}
.nudge.show{display:flex}
.nudge .ico{flex:0 0 auto;color:${w.fg};line-height:0;margin-top:1px}
.nudge .t{flex:1;color:${fg}}
.nudge a{color:${ac.from};text-decoration:underline;cursor:pointer;font-weight:500}
.honeypot{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}
.footer{display:flex;align-items:center;gap:10px;padding:12px 24px 16px;border-top:1px solid ${inputBorder};flex-shrink:0}
.grow{flex:1}
button.primary,button.secondary{border:none;padding:9px 18px;border-radius:8px;font-size:13px;cursor:pointer;
  font-weight:500;font-family:inherit;transition:filter .15s,background .15s,color .15s}
button.primary{background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff}
button.primary:hover:not(:disabled){filter:brightness(1.08)}
button.primary:disabled{background:${btnDisabled};color:${sub};cursor:not-allowed}
button.secondary{background:transparent;color:${sub};border:1px solid ${inputBorder}}
button.secondary:hover{background:${inputBg};color:${fg}}
button:focus-visible{outline:2px solid ${ac.from};outline-offset:2px}
.choice:focus-visible{outline:none;border-color:${ac.from};box-shadow:0 0 0 3px ${ac.from}33}
.status{display:none;flex-direction:column;align-items:center;justify-content:center;margin:auto;text-align:center;padding:20px}
.status.visible{display:flex}
.status .icon{margin-bottom:14px;line-height:0;color:${sub}}
.status .icon svg{width:48px;height:48px}
.status h3{font-size:17px;font-weight:600;margin-bottom:8px}
.status p{color:${sub};font-size:13px;line-height:1.5;margin-bottom:18px;max-width:380px}
.status.success .icon{color:${successColor}}
.status .email{font-size:14px;font-weight:600;color:${fg};margin-bottom:14px;word-break:break-all;
  background:${inputBg};padding:8px 14px;border-radius:6px;border:1px solid ${inputBorder}}
.error-row{display:flex;gap:8px;justify-content:center;flex-wrap:wrap}
${REDUCED_MOTION_CSS}
</style></head><body>
${customTitlebarHTML(s.title)}
<div class="main">
<section id="choose-view">
  <h1>${s.chooseTitle}</h1>
  <p class="lead">${s.chooseSub}</p>
  <button class="choice" id="choose-app"><span class="ci app">${uiIcon('bug', 20)}</span><span><span class="ct">${s.choiceAppTitle}</span><span class="cd">${s.choiceAppHint}</span></span><span class="chev">${uiIcon('chevron', 16)}</span></button>
  <button class="choice" id="choose-acc"><span class="ci acc">${uiIcon('user', 20)}</span><span><span class="ct">${s.choiceAccTitle}</span><span class="cd">${s.choiceAccHint}</span></span><span class="chev">${uiIcon('chevron', 16)}</span></button>
</section>

<section id="acc-view" class="center" hidden>
  <span class="ci acc">${uiIcon('user', 28)}</span>
  <h1>${s.accTitle}</h1>
  <p class="lead">${s.accBody}</p>
  <button class="primary" id="acc-btn">${s.accBtn}</button>
</section>

<section id="form-view" hidden>
  <form id="bugform" novalidate>
    <div class="field">
      <label for="desc" class="lbl">${uiIcon('chat', 15)}${s.descLabel}</label>
      <textarea id="desc" class="desc" required maxlength="3000" placeholder="${s.descPlaceholder}"></textarea>
    </div>
    <div class="nudge" id="support-nudge" role="note">
      <span class="ico">${uiIcon('info', 17)}</span>
      <span class="t">${s.nudgeText} <a id="nudge-link" href="#" tabindex="0">${s.disclaimerLink}</a></span>
    </div>
    <button type="button" class="add" id="add-errors">${uiIcon('plus', 14)}${s.addErrors}</button>
    <div class="field" id="err-field" hidden>
      <label for="errcodes" class="lbl">${uiIcon('terminal', 15)}${s.errorLabel}</label>
      <textarea id="errcodes" class="errcodes" maxlength="800" placeholder="${s.errorPlaceholder}"></textarea>
    </div>
    <div class="field">
      <label for="email" class="lbl">${uiIcon('mail', 15)}${s.emailLabel}</label>
      <input type="email" id="email" maxlength="200" placeholder="${s.emailPlaceholder}" autocomplete="email">
    </div>
    <div class="group">
      <label class="item" for="autoinfo"><span class="txt"><span class="ttl">${s.autoInfoLabel}</span><span class="desc-s">${s.autoInfoHint}</span></span><input type="checkbox" class="switch" id="autoinfo" checked></label>
    </div>
    <input type="text" name="botcheck" id="botcheck" class="honeypot" tabindex="-1" autocomplete="off">
  </form>
</section>

<div class="status success" id="success-view">
  <div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="8 12 11 15 16 9"/></svg></div>
  <h3>${s.successTitle}</h3>
  <p>${s.successMsg}</p>
  <button class="primary" onclick="window.close()">${s.closeBtn}</button>
</div>

<div class="status" id="error-view">
  <div class="icon" style="color:${btnBg}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg></div>
  <h3>${s.errorTitle}</h3>
  <p>${s.errorHint}</p>
  <p id="err-detail" style="opacity:.7;font-size:12px" hidden></p>
  <div class="email" id="err-email"></div>
  <div class="error-row">
    <button class="secondary" id="err-back">${s.backBtn}</button>
    <button class="primary" id="copy-btn"></button>
  </div>
</div>
</div>
<div class="footer" id="footer">
  <button class="secondary" id="back-btn" hidden>${s.backBtn}</button>
  <span class="grow"></span>
  <button class="secondary" id="cancel-btn">${s.cancelBtn}</button>
  <button type="submit" form="bugform" class="primary" id="send-btn" hidden disabled>${s.sendBtn}</button>
</div>

<script>
(function(){
  const cfg = ${cfg};
  const $ = (id) => document.getElementById(id);
  const chooseView = $('choose-view'), accView = $('acc-view'), formView = $('form-view');
  const successView = $('success-view'), errorView = $('error-view'), footer = $('footer');
  const form = $('bugform'), sendBtn = $('send-btn'), cancelBtn = $('cancel-btn'), backBtn = $('back-btn');
  const desc = $('desc'), errcodes = $('errcodes'), emailInput = $('email');
  const autoInfoCheckbox = $('autoinfo'), botcheck = $('botcheck');
  const errEmail = $('err-email'), copyBtn = $('copy-btn');

  // Wunschhoehe = alles ausser dem Inhaltsbereich plus der Inhalt des sichtbaren Schritts.
  const main = document.querySelector('.main');
  function fit() {
    requestAnimationFrame(() => {
      const view = [chooseView, accView, formView, successView, errorView].find((v) => v.offsetHeight);
      if (!view) return;
      const cs = getComputedStyle(main);
      const need = document.body.offsetHeight - main.offsetHeight + view.offsetHeight + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      try { window.bugAPI.resize(Math.ceil(need)); } catch {}
    });
  }
  // Der UI-Zoom greift erst nach dem Laden und aendert die Hoehe des Inhalts.
  addEventListener('resize', () => fit());

  function showView(which) {
    chooseView.hidden = which !== 'choose';
    accView.hidden = which !== 'acc';
    formView.hidden = which !== 'form';
    successView.classList.toggle('visible', which === 'success');
    errorView.classList.toggle('visible', which === 'error');
    footer.hidden = which === 'success' || which === 'error';
    backBtn.hidden = which === 'choose';
    sendBtn.hidden = which !== 'form';
    cancelBtn.hidden = which === 'form';
    cancelBtn.textContent = which === 'acc' ? cfg.strings.closeBtn : cfg.strings.cancelBtn;
    if (which === 'acc') $('acc-btn').focus();
    else if (which === 'form') desc.focus();
    fit();
  }

  $('choose-app').addEventListener('click', () => showView('form'));
  $('choose-acc').addEventListener('click', () => showView('acc'));
  backBtn.addEventListener('click', () => showView('choose'));
  cancelBtn.addEventListener('click', () => window.close());
  // Esc schliesst nur, solange nichts getippt ist.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && ![...form.elements].some(f => (f.type === 'text' || f.type === 'email' || f.type === 'textarea') && f.value.trim())) window.close();
  });
  $('add-errors').addEventListener('click', (e) => {
    e.currentTarget.hidden = true;
    $('err-field').hidden = false;
    errcodes.focus();
    fit();
  });

  // Zurueck zum Formular: der getippte Bericht steht dort noch und kann erneut gesendet werden.
  $('err-back').addEventListener('click', () => showView('form'));
  errEmail.textContent = cfg.bugEmail;
  copyBtn.textContent = cfg.strings.copyBtn;
  copyBtn.addEventListener('click', () => {
    navigator.clipboard.writeText(cfg.bugEmail).then(() => {
      copyBtn.textContent = cfg.strings.copied;
      setTimeout(() => { copyBtn.textContent = cfg.strings.copyBtn; }, 1500);
    });
  });

  const syncSend = () => { sendBtn.disabled = !desc.value.trim(); };
  desc.addEventListener('input', syncSend);

  $('cd-titlebar-close').addEventListener('click', () => window.close());

  const openSupport = (e) => { if (e) e.preventDefault(); try { window.bugAPI.openSupport(); } catch {} };
  $('acc-btn').addEventListener('click', openSupport);
  const nudgeLink = $('nudge-link');
  nudgeLink.addEventListener('click', openSupport);
  nudgeLink.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') openSupport(e); });

  // Wenn die Beschreibung trotz Weiche nach Account/Login/Bezahlung klingt, dezent auf den
  // Anthropic-Support hinweisen.
  const supportNudge = $('support-nudge');
  const NUDGE_KW = ['log in','login','logg','anmeld','sign in','signin',
    'password','passwort','kennwort','mot de passe','contrase',
    'account','konto','cuenta','compte',
    'subscription','abonn','abbonamento','suscrip','abo-',
    'billing','rechnung','factura','fatturaz','invoice',
    'payment','paiement','bezahl','zahlung','pagamento',
    'refund','erstattung','remboursement','reembolso','rimborso','chargeback',
    'cancel','kündig','kundig','annuler','disdire',
    'credit card','kreditkarte','carte bancaire','tarjeta','carta di credito',
    'upgrade','downgrade'];
  const checkNudge = () => {
    const t = (desc.value + ' ' + errcodes.value).toLowerCase();
    const show = NUDGE_KW.some((k) => t.includes(k));
    if (show !== supportNudge.classList.contains('show')) { supportNudge.classList.toggle('show', show); fit(); }
  };
  desc.addEventListener('input', checkNudge);
  errcodes.addEventListener('input', checkNudge);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const description = desc.value.trim();
    if (!description) { desc.focus(); return; }
    if (botcheck.value) return;

    const userEmail = emailInput.value.trim();
    const errText = errcodes.value.trim();
    const includeAutoInfo = !!autoInfoCheckbox.checked;
    sendBtn.disabled = true;
    sendBtn.textContent = cfg.strings.sendingBtn;

    const meta = cfg.meta;
    let bodyMessage = description;
    if (errText) {
      bodyMessage += '\\n\\n--- Error Codes / Messages ---\\n' + errText;
    }
    if (includeAutoInfo) {
      bodyMessage +=
        '\\n\\n--- App-Info ---' +
        '\\nVersion: ' + meta.version +
        '\\nOS: ' + meta.os +
        '\\nLocale: ' + meta.locale +
        '\\nMode: ' + meta.mode +
        '\\nGPU: ' + meta.gpu +
        '\\nUptime: ' + meta.uptime +
        '\\nHangs: ' + meta.hangs;
    }
    bodyMessage += (userEmail ? '\\n\\nUser-Email: ' + userEmail : '\\n\\nUser-Email: (not provided)');

    const payload = {
      subject: 'Desktop for Claude Bug Report v' + meta.version,
      from_name: 'Desktop for Claude App',
      message: bodyMessage,
      botcheck: ''
    };
    if (cfg.accessKey) payload.access_key = cfg.accessKey;
    if (userEmail) payload.email = userEmail;

    // Ohne Zeitlimit stuende "Wird gesendet" bei haengender Verbindung fuer immer da.
    try {
      const res = await fetch(cfg.submitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000)
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        showView('success');
      } else {
        throw new Error(data.message || ('HTTP ' + res.status));
      }
    } catch (err) {
      console.error('Bug-report submit failed:', err);
      // Nur Ablehnungen des Servers (Error aus dem else-Zweig) zeigen, nicht Netz- oder Abbruchfehler.
      const det = document.getElementById('err-detail');
      det.textContent = err && err.name === 'Error' ? String(err.message).slice(0, 200) : '';
      det.hidden = !det.textContent;
      showView('error');
    } finally {
      sendBtn.textContent = cfg.strings.sendBtn;
      syncSend();
    }
  });

  setTimeout(() => showView('choose'), 50);
})();
</script>
</body></html>`;

  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
}

// Tray, Hintergrund-Modus, globaler Hotkey

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    // Unter nativem Wayland kann sich eine App nicht selbst wiederherstellen, restore() bleibt
    // dort wirkungslos. Aus- und wieder einblenden legt ein neues Fenster an, das der Compositor zeigt.
    if (nativeWayland) mainWindow.hide(); else mainWindow.restore();
  }
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) mainWindow.hide();
  else showMainWindow();
}

function openNewChatFromHotkey() {
  showMainWindow();
  createTab('https://claude.ai/new');
}

function getQuickPromptHTML() {
  const th = theme();
  const ac = accent();
  const glow = ac.neonFrom || ac.from;
  const glow2 = ac.neonTo || ac.to;
  const i18n = {
    placeholder: t('Frage an Claude…', 'Ask Claude…', 'Poser une question à Claude…', 'Chiedi a Claude…'),
    plain: t('Frei', 'Plain', 'Libre', 'Libero'),
    send: t('senden', 'send', 'envoyer', 'invia'),
    template: t('Vorlage', 'template', 'modèle', 'modello')
  };
  const tpls = safeJson(promptTemplates.map(t => ({ id: t.id, name: t.name, prefix: t.prefix })));
  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;background:transparent;color:${th.textActive};font-family:system-ui,-apple-system,sans-serif;font-size:14px;overflow:hidden}
/* Das Fenster ist durchsichtig. Schatten und Schein muessen ganz in diesen Rand passen,
   sonst schneidet die Fensterkante sie gerade ab. */
body{padding:18px}
/* Lichtkante: am Logo am hellsten, rundum weiter in der Akzentfarbe sichtbar. */
.frame{position:relative;height:100%;border-radius:18px;padding:1.5px;
  background:linear-gradient(140deg,${glow} 0%,color-mix(in srgb,${glow2} 75%,transparent) 22%,color-mix(in srgb,${glow} 34%,transparent) 55%,color-mix(in srgb,${glow2} 28%,transparent) 100%);
  box-shadow:0 0 0 1px rgba(0,0,0,.3),0 4px 13px rgba(0,0,0,.45),0 0 16px -6px color-mix(in srgb,${glow} 70%,transparent)}
/* Einmal beim Oeffnen laeuft ein Lichtstreif ueber die Kante, danach steht alles still. */
.frame::after{content:'';position:absolute;inset:0;border-radius:18px;padding:1.5px;pointer-events:none;
  background:linear-gradient(110deg,transparent 30%,rgba(255,255,255,.95) 50%,transparent 70%) 0 0/250% 100%;
  -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;
  animation:qpSweep 1.1s ease-out .1s both}
@keyframes qpSweep{from{background-position:120% 0;opacity:1}to{background-position:-30% 0;opacity:0}}
.inner{position:relative;height:100%;overflow:hidden;background:${th.bg};border-radius:16.5px;display:flex;flex-direction:column}
.inner::before{content:'';position:absolute;left:-60px;top:-80px;width:260px;height:240px;pointer-events:none;
  background:radial-gradient(closest-side,color-mix(in srgb,${glow} 28%,transparent),transparent)}
.top{position:relative;flex:1;min-height:0;display:flex;align-items:flex-start;gap:14px;padding:14px 16px 8px}
.ring{position:relative;width:46px;height:46px;flex:0 0 auto;border-radius:50%;display:flex;align-items:center;justify-content:center;
  background:${th.bg};border:1px solid color-mix(in srgb,${glow} 65%,transparent)}
.ring::after{content:'';position:absolute;inset:-7px;border-radius:50%;border:1px solid color-mix(in srgb,${glow} 28%,transparent)}
.logo-mark{width:28px;height:28px}
textarea{flex:1;height:100%;background:transparent;border:none;outline:none;resize:none;color:${th.textActive};font-family:inherit;font-size:16px;line-height:1.5;padding:9px 0 0}
textarea::placeholder{color:${th.text}}
.bar{position:relative;display:flex;align-items:center;gap:8px;padding:0 12px 0 76px;border-top:1px solid color-mix(in srgb,${th.textActive} 8%,transparent);flex-shrink:0;min-height:38px}
.tabs{display:flex;gap:2px;flex:1;min-width:0;overflow-x:auto;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 28px),transparent)}
.tabs::-webkit-scrollbar{height:0}
.tab{position:relative;flex:0 0 auto;padding:10px 10px 11px;font-size:12.5px;color:${th.text};cursor:pointer;white-space:nowrap;background:none;border:none;font-family:inherit}
.tab:hover{color:${th.textActive}}
.tab.on{color:${th.textActive}}
.tab.on::after{content:'';position:absolute;left:8px;right:8px;bottom:0;height:2px;border-radius:2px 2px 0 0;background:linear-gradient(90deg,${glow},${glow2})}
.keys{display:flex;align-items:center;gap:12px;margin-left:auto;font-size:11.5px;color:${th.text};white-space:nowrap}
kbd{font:600 10.5px/1 system-ui,-apple-system,sans-serif;color:${th.textActive};background:${th.bgHover};border:1px solid ${th.border};border-bottom-width:2px;border-radius:5px;padding:3px 6px;margin-right:4px}
@media (prefers-reduced-motion:reduce){.frame::after{animation:none;opacity:0}}
</style></head><body>
<div class="frame"><div class="inner">
  <div class="top">
    <span class="ring">${styledLogoHTML('logo-mark')}</span>
    <textarea id="q" placeholder="${i18n.placeholder}" autofocus></textarea>
  </div>
  <div class="bar">
    <div class="tabs" id="tabs"></div>
    <div class="keys"><span id="tabhint"><kbd>Tab</kbd>${i18n.template}</span><span><kbd>Enter</kbd>${i18n.send}</span></div>
  </div>
</div></div>
<script>
const api = window.quickPromptAPI;
const q = document.getElementById('q');
const tabsEl = document.getElementById('tabs');
const TEMPLATES = ${tpls};
const I = ${safeJson(i18n)};
let cur = -1;
// Obergrenze wie im Preload; die Vorlage zaehlt mit, sonst verwirft der Preload den Text still.
const limit = () => ${MAX_PROMPT_CHARS} - (TEMPLATES[cur] ? TEMPLATES[cur].prefix.trimEnd().length + 1 : 0);

function renderTabs() {
  q.maxLength = Math.max(1, limit());
  tabsEl.textContent = '';
  if (!TEMPLATES.length) { document.getElementById('tabhint').hidden = true; return; }
  [{ name: I.plain }].concat(TEMPLATES).forEach((tp, i) => {
    const b = document.createElement('button');
    b.className = 'tab' + (i - 1 === cur ? ' on' : '');
    b.textContent = tp.name;
    b.tabIndex = -1;
    b.addEventListener('mousedown', (e) => { e.preventDefault(); cur = i - 1; renderTabs(); q.focus(); });
    tabsEl.appendChild(b);
  });
  const on = tabsEl.querySelector('.on');
  if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
renderTabs();

q.focus();
q.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); api.cancel(); return; }
  if (e.key === 'Tab' && TEMPLATES.length) {
    e.preventDefault();
    const n = TEMPLATES.length + 1;
    cur = ((cur + 1 + (e.shiftKey ? -1 : 1)) % n + n) % n - 1;
    renderTabs();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const v = q.value.trim();
    if (v.length === 0) { api.cancel(); return; }
    if (v.length > limit()) { q.value = v.slice(0, limit()); return; }
    const tpl = TEMPLATES[cur];
    api.submit(tpl ? (tpl.prefix.trimEnd() + ' ' + v) : v);
  }
});
</script>
</body></html>`;
}

function openQuickPrompt() {
  if (quickPromptWindow && !quickPromptWindow.isDestroyed()) {
    quickPromptWindow.show();
    quickPromptWindow.focus();
    return;
  }
  const qpSize = fitToWorkArea(612, 168);
  // Unter Wayland ignoriert der Compositor x/y. Am sichtbaren Hauptfenster haengend setzt er den
  // Prompt mittig darueber, ohne Elternfenster landete er irgendwo.
  const qpParent = nativeWayland && mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() ? mainWindow : undefined;
  const qpBase = {
    width: qpSize.width, height: qpSize.height, parent: qpParent,
    frame: false, roundedCorners: windowsRounded, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, show: false,
    transparent: true, hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-quickprompt.js'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      spellcheck: false
    }
  };
  quickPromptWindow = new BrowserWindow({
    ...qpBase, ...centerOnMainDisplay(qpSize.width, qpSize.height)
  });
  quickPromptWindow.setMenu(null);
  applyUiScale(quickPromptWindow, qpSize.scale);
  quickPromptWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(getQuickPromptHTML()));
  quickPromptWindow.once('ready-to-show', () => {
    if (!quickPromptWindow || quickPromptWindow.isDestroyed()) return;
    quickPromptWindow.show();
    quickPromptWindow.focus();
  });
  quickPromptWindow.on('blur', () => {
    if (quickPromptWindow && !quickPromptWindow.isDestroyed()) quickPromptWindow.close();
  });
  quickPromptWindow.on('closed', () => { quickPromptWindow = null; });
}

// Quick-Prompt: Text in Eingabefeld einfügen und Cursor positionieren.
// Bewusst KEIN Auto-Submit: kein Button-Klick, kein synthetisches KeyboardEvent.
// User drückt selbst Enter zum Absenden - konsistent mit dem "passiver Wrapper"-Prinzip.
function submitQuickPrompt(text) {
  if (typeof text !== 'string') return;
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PROMPT_CHARS) return;
  showMainWindow();
  const tab = createTab('https://claude.ai/new');
  if (!tab || !alive(tab.view)) return;
  const wc = tab.view.webContents;
  const escaped = JSON.stringify(trimmed);
  const inject = () => wc.executeJavaScript(`new Promise(function(done){
      const prompt = ${escaped};
      let attempts = 0;
      const tryFill = () => {
        attempts++;
        if (attempts > 40) return done(false); // ~6s max
        const el = document.querySelector('div[contenteditable="true"].ProseMirror')
                || document.querySelector('div[contenteditable="true"]')
                || document.querySelector('.ProseMirror');
        if (!el) { setTimeout(tryFill, 150); return; }
        try {
          el.focus();
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand('insertText', false, prompt);
          // Cursor ans Ende setzen, damit Enter direkt sendet
          const end = document.createRange();
          end.selectNodeContents(el);
          end.collapse(false);
          sel.removeAllRanges();
          sel.addRange(end);
          done(true);
        } catch(e) { done(false); }
      };
      tryFill();
    })`).then(ok => ok === true).catch(() => false);
  // Eine Pruef- oder Anmeldeseite verbraucht das erste did-finish-load, darum bei jedem weiteren
  // Laden neu versuchen. Klappt es gar nicht, liegt der Text wenigstens in der Zwischenablage.
  let filled = false;
  const onLoad = () => inject().then(ok => {
    if (!ok || filled) return;
    filled = true;
    if (alive(wc)) wc.off('did-finish-load', onLoad);
  });
  wc.on('did-finish-load', onLoad);
  if (!wc.isLoading()) onLoad();
  setTimeout(() => {
    if (filled || !alive(wc)) return;
    wc.off('did-finish-load', onLoad);
    clipboard.writeText(trimmed).catch(() => {});
    notify({ title: 'Desktop for Claude', body: t('claude.ai war noch nicht bereit. Dein Text liegt in der Zwischenablage.', 'claude.ai wasn’t ready yet. Your text is on the clipboard.', 'claude.ai n’était pas encore prêt. Votre texte est dans le presse-papiers.', 'claude.ai non era ancora pronto. Il tuo testo è negli appunti.') });
  }, 30000);
}

// Runde Ecken: border-image kann keine Rundung, deshalb ein maskierter Ring ueber dem Fenster,
// der genau Electrons Eckradius folgt. Er ragt 1px ueber den Rand: so glaettet am Bogen nur
// Electrons Zuschnitt, sonst wird die Kante doppelt geglaettet und der Bogen blass.
// Ohne Rundung bleibt der eckige border-image-Rahmen.
function roundFrameCSS(hi, lo) {
  if (!windowsRounded) return '';
  return `body{border-image:none;border-color:transparent}
html::after{content:'';position:fixed;inset:-1px;border-radius:${CORNER_RADIUS + 1}px;padding:${WINDOW_BORDER + 1}px;
  background:linear-gradient(180deg,${hi},${lo});pointer-events:none;z-index:2147483647;
  -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude}`;
}

function customTitlebarCSS() {
  const th = theme();
  const ac = accent();
  // Fensterrahmen oben heller, unten dunkler, wie beim Hauptfenster.
  return `
body{border:${WINDOW_BORDER}px solid ${th.frameLo};border-image:linear-gradient(180deg,${th.frameHi},${th.frameLo}) ${WINDOW_BORDER}}
${roundFrameCSS(th.frameHi, th.frameLo)}
.cd-titlebar{height:36px;-webkit-app-region:drag;display:flex;align-items:center;
  padding:0 0 0 14px;background:transparent;color:${th.textActive};
  font-size:12.5px;flex-shrink:0;user-select:none}
.cd-titlebar-title{flex:1;font-weight:500;letter-spacing:.2px;color:${th.textActive};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:8px}
.cd-titlebar-controls{display:flex;-webkit-app-region:no-drag;height:100%}
.cd-titlebar-btn{width:38px;height:36px;display:flex;align-items:center;justify-content:center;
  cursor:pointer;color:${th.textActive};border:0;background:transparent;
  transition:background .12s,color .12s;opacity:.78;padding:0;font-family:inherit}
.cd-titlebar-btn:hover{background:${th.bgHover};opacity:1}
.cd-titlebar-btn.cd-close:hover{background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff}
.cd-titlebar-btn svg{width:11px;height:11px;display:block}`;
}

function customTitlebarHTML(titleText) {
  return `<div class="cd-titlebar">
    <span class="cd-titlebar-title">${titleText}</span>
    <div class="cd-titlebar-controls">
      <button class="cd-titlebar-btn cd-close" id="cd-titlebar-close" aria-label="Close">
        <svg viewBox="0 0 12 12"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
    </div>
  </div>`;
}

// Der Schirm, auf dem die App gerade laeuft.
function currentDisplay() {
  return (mainWindow && !mainWindow.isDestroyed())
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getPrimaryDisplay();
}

function centerOnMainDisplay(width, height) {
  try {
    const wa = currentDisplay().workArea;
    return {
      x: Math.round(wa.x + (wa.width - width) / 2),
      y: Math.round(wa.y + (wa.height - height) / 2)
    };
  } catch {
    return {};
  }
}

// Dialogmasse an die Arbeitsflaeche des Schirms anpassen, auf dem die App gerade laeuft.
// Die uebergebenen Werte sind Designmasse fuer 1920x1080; scaleWindow rechnet daraus
// Groesse und Zoom-Faktor (siehe utils/pure.js). Der Faktor gehoert per applyUiScale an
// den Fensterinhalt, sonst waechst nur der Rahmen und der Text bleibt klein.
function fitToWorkArea(width, height) {
  try {
    return scaleWindow(width, height, currentDisplay().workArea);
  } catch {
    return { width, height, scale: 1 };
  }
}

// Das OAuth-Popup zeigt fremde Anmeldeseiten. Die skalieren selbst responsiv, deshalb
// hier nur die Fenstergroesse anpassen und bewusst kein Zoom setzen.
function oauthPopupSize() {
  const { width, height } = fitToWorkArea(600, 750);
  return { width, height };
}

// Den Zoom erst nach did-finish-load setzen: vorher setzt Chromium ihn auf 1 zurueck oder
// zerstoert das Fenster gelegentlich (App-Menue ging mal auf, mal nicht). Aufrufer rufen
// das vor loadURL, das Event kommt also noch.
// Immer setzen, auch bei 1: Chromium merkt sich den Zoom pro Origin, und alle Dialoge teilen
// sich die data:-Herkunft. Sonst bliebe ein 1.6 vom 4K-Monitor am Laptop haengen.
function applyUiScale(win, scale) {
  win.webContents.on('did-finish-load', () => {
    try { if (!win.isDestroyed()) win.webContents.setZoomFactor(scale); } catch {}
  });
}

function centerOnMainWindow(width, height) {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) {
      return centerOnMainDisplay(width, height);
    }
    const b = mainWindow.getBounds();
    return {
      x: Math.round(b.x + (b.width - width) / 2),
      y: Math.round(b.y + (b.height - height) / 2)
    };
  } catch {
    return centerOnMainDisplay(width, height);
  }
}

// Erst zeigen, wenn der Inhalt gezeichnet ist: sofort sichtbar erzeugt stand jedes Fenster
// rund 90 ms als graue Flaeche da, Meldungen zusaetzlich in der Startgroesse. waitFit: das
// Fenster misst sich selbst (msgbox-fit, bug-report-resize) und erscheint erst danach. Der
// Fallback ist Pflicht, ein unsichtbares modales Fenster sperrt sonst das Hauptfenster.
function revealWhenReady(win, waitFit = false) {
  let shown = false;
  win._cdReveal = () => { if (shown || win.isDestroyed()) return; shown = true; win.show(); };
  if (!waitFit) win.once('ready-to-show', win._cdReveal);
  setTimeout(win._cdReveal, waitFit ? 800 : 1500);
}

// Gemeinsamer Setup fuer Modal-Dialoge (showCustomMessageBox, requestMicrophoneConsent):
// zentriert, parent+modal wenn das Hauptfenster sichtbar ist.
function createDialogWindow(opts) {
  const { width, height, scale } = fitToWorkArea(opts.width, opts.height);
  const pos = centerOnMainWindow(width, height);
  const parentWin = (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) ? mainWindow : undefined;
  const win = new BrowserWindow({
    width, height, ...pos, useContentSize: true, show: false,
    frame: false, roundedCorners: windowsRounded,
    parent: parentWin,
    modal: !!parentWin,
    resizable: false, minimizable: false, maximizable: false,
    title: opts.title || '',
    backgroundColor: theme().bg,
    icon: icon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, opts.preload || 'preload-messagebox.js'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      spellcheck: false
    }
  });
  win.setMenu(null);
  applyUiScale(win, scale);
  revealWhenReady(win, opts.waitFit === true);
  return win;
}

// Nicht-modale Nebenfenster (What's New, About, Einstellungen, Design).
function openSubWindow(width, height, title, preload, getHTML) {
  const size = fitToWorkArea(width, height);
  const win = new BrowserWindow({
    width: size.width, height: size.height, ...centerOnMainWindow(size.width, size.height),
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: false, resizable: false, minimizable: false, maximizable: false,
    title, backgroundColor: theme().bg, show: false,
    icon: icon(),
    autoHideMenuBar: true,
    frame: false, roundedCorners: windowsRounded,
    webPreferences: {
      preload: path.join(__dirname, preload),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      spellcheck: false
    }
  });
  revealWhenReady(win);
  win.setMenu(null);
  applyUiScale(win, size.scale);
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(getHTML()));
  return win;
}

function setupTray() {
  if (tray) return;
  try {
    const img = nativeImage.createFromPath(trayIcon());
    tray = new Tray(img.isEmpty() ? trayIcon() : img);
    if (!img.isEmpty()) tray.setImage(img);
    tray.setToolTip('Desktop for Claude');
    tray.on('click', toggleMainWindow);
    updateTrayMenu();
  } catch (e) {
    tray = null;
  }
}

// GNOME ohne AppIndicator-Erweiterung: new Tray wirft nicht, das Symbol bleibt aber unsichtbar und
// "In den Tray schliessen" waere ein Fenster ohne Rueckweg. Nur ein klares "false" zaehlt als fehlend.
function trayHostAvailable() {
  try {
    const out = execFileSync('gdbus', ['call', '--session', '--dest', 'org.freedesktop.DBus',
      '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner',
      'org.kde.StatusNotifierWatcher'], { timeout: 800, encoding: 'utf8' });
    return !/false/.test(out);
  } catch { return true; }
}

function refreshTrayImage() {
  if (!tray) return;
  try {
    const img = nativeImage.createFromPath(trayIcon());
    tray.setImage(img.isEmpty() ? trayIcon() : img);
  } catch {}
}

function updateTrayMenu() {
  if (!tray) return;
  try {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: t('\u00d6ffnen', 'Open', 'Ouvrir', 'Apri'), click: showMainWindow },
      { label: t('Neuer Chat', 'New Chat', 'Nouvelle conversation', 'Nuova chat'), click: openNewChatFromHotkey },
      { type: 'separator' },
      { label: t('App-Einstellungen\u2026', 'App Settings\u2026', 'Paramètres de l’application…', 'Impostazioni dell’app…'), click: () => openSettingsWindow() },
      { type: 'separator' },
      { label: t('Beenden', 'Quit', 'Quitter', 'Esci'), click: () => { isQuitting = true; app.quit(); } }
    ]));
  } catch {}
}

// Erst den neuen Hotkey registrieren, dann den alten freigeben: schlaegt der neue fehl, bleibt der
// alte aktiv, statt bis zum Neustart (und nach dem naechsten Speichern dauerhaft) zu fehlen.
function swapShortcut(prev, accel, handler) {
  if (!accel) {
    if (prev) { try { globalShortcut.unregister(prev); } catch {} }
    return { res: 'ok', current: null };
  }
  if (accel === prev) return { res: 'ok', current: prev };
  let ok = false;
  try { ok = globalShortcut.register(accel, handler); } catch {}
  if (!ok) return { res: isWayland ? 'failed-wayland' : 'failed', current: prev };
  if (prev) { try { globalShortcut.unregister(prev); } catch {} }
  return { res: 'ok', current: accel };
}

function registerHotkey(accel) {
  if (accel && accel === currentClipboardHotkey) return 'conflict';
  const r = swapShortcut(currentHotkey, accel || null, openQuickPrompt);
  currentHotkey = r.current;
  return r.res;
}

// Feature 6: Clipboard → Chat
async function openClipboardChat() {
  // Unter Wayland bekommt nur eine App mit Fokus die Zwischenablage. Erst das Fenster holen.
  if (nativeWayland && mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    showMainWindow();
    await new Promise((resolve) => {
      const fallback = setTimeout(resolve, 700);
      mainWindow.once('focus', () => { clearTimeout(fallback); setTimeout(resolve, 50); });
    });
  }
  let text = '';
  try { text = (await clipboard.readText()) || ''; } catch {}
  text = text.trim();
  if (!text) {
    // Screenshot liegt als Bild in der Zwischenablage, nicht als Text. Ein Bild
    // laesst sich von hier nicht in den claude.ai-Composer injizieren, daher Hinweis
    // auf direktes Einfuegen statt der irrefuehrenden "leer"-Meldung.
    let hasImage = false;
    try { hasImage = await clipboard.has('image/png'); } catch {}
    notify({
      title: 'Desktop for Claude',
      body: hasImage
        ? t('Bild in der Zwischenablage. Bitte direkt im Chat mit Strg+V einfügen.', 'Image in clipboard. Paste it directly in the chat with Ctrl+V.', 'Image dans le presse-papiers. Collez-la directement dans le chat avec Ctrl+V.', 'Immagine negli appunti. Incollala direttamente nella chat con Ctrl+V.')
        : t('Zwischenablage ist leer.', 'Clipboard is empty.', 'Le presse-papiers est vide.', 'Gli appunti sono vuoti.')
    });
    return;
  }
  text = text.slice(0, MAX_PROMPT_CHARS);
  submitQuickPrompt(text);
}

function registerClipboardHotkey(accel) {
  if (accel && accel === currentHotkey) return 'conflict';
  const r = swapShortcut(currentClipboardHotkey, accel || null, openClipboardChat);
  currentClipboardHotkey = r.current;
  return r.res;
}

// Feature 4: Markdown-Export
async function exportActiveConversation() {
  const tab = tabs[activeTabIndex];
  if (!tab || !alive(tab.view)) return;
  const wc = tab.view.webContents;
  const url = wc.getURL();
  if (!/^https:\/\/(?:[a-z0-9-]+\.)?claude\.ai\//i.test(url)) {
    showCustomMessageBox({
      type: 'info', title: 'Desktop for Claude',
      message: t('Export nur in claude.ai-Tabs verfügbar.', 'Export only available in claude.ai tabs.', 'Export disponible uniquement dans les onglets claude.ai.', 'Esportazione disponibile solo nelle schede claude.ai.')
    });
    return;
  }

  let payload = null;
  try {
    payload = await wc.executeJavaScript(`(function(){
      function clean(s){ return (s||'').replace(/\\u00a0/g,' ').replace(/[ \\t]+\\n/g,'\\n').replace(/\\n{3,}/g,'\\n\\n').trim(); }
      function nodeToMarkdown(root){
        const walk = (node) => {
          if(node.nodeType === 3) return node.textContent;
          if(node.nodeType !== 1) return '';
          const tag = node.tagName.toLowerCase();
          const inner = Array.from(node.childNodes).map(walk).join('');
          if(tag === 'br') return '\\n';
          if(tag === 'strong' || tag === 'b') return '**' + inner + '**';
          if(tag === 'em' || tag === 'i') return '*' + inner + '*';
          if(tag === 'code' && node.parentElement && node.parentElement.tagName.toLowerCase() !== 'pre') return '\`' + inner + '\`';
          if(tag === 'pre'){
            const code = node.querySelector('code');
            const lang = code && code.className ? (code.className.match(/language-([\\w-]+)/) || [])[1] || '' : '';
            return '\\n\\n\`\`\`' + lang + '\\n' + (code ? code.innerText : node.innerText) + '\\n\`\`\`\\n\\n';
          }
          if(tag === 'a'){
            const href = node.getAttribute('href') || '';
            return href ? '[' + inner + '](' + href + ')' : inner;
          }
          if(tag === 'li') return '- ' + inner.trim() + '\\n';
          if(tag === 'ul' || tag === 'ol') return '\\n' + inner + '\\n';
          if(/^h[1-4]$/.test(tag)) return '\\n' + '#'.repeat(+tag[1]) + ' ' + inner + '\\n\\n';
          if(tag === 'blockquote') return inner.split('\\n').map(l=>'> '+l).join('\\n') + '\\n\\n';
          if(tag === 'p' || tag === 'div') return inner + '\\n\\n';
          return inner;
        };
        return clean(walk(root));
      }
      const title = (document.title || 'Claude Chat').replace(/\\s*[-\\u2013]\\s*Claude$/, '').trim() || 'Claude Chat';
      const sels = [
        '[data-testid="user-message"]',
        '[data-testid="assistant-message"]',
        '[data-test-render-count]',
        'div.font-claude-message',
        'div.font-user-message'
      ];
      const found = new Map();
      for(const sel of sels){
        document.querySelectorAll(sel).forEach(el => {
          const r = el.getBoundingClientRect();
          const key = Math.round(window.scrollY + r.top) + ':' + Math.round(r.left);
          if(!found.has(key)) found.set(key, el);
        });
      }
      const parts = Array.from(found.values()).sort((a,b) => {
        const ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
        return ar.top - br.top;
      });
      const blocks = [];
      for(const el of parts){
        const isUser = !!(el.closest('[data-testid="user-message"]') || el.classList.contains('font-user-message'));
        const role = isUser ? 'User' : 'Claude';
        const md = nodeToMarkdown(el);
        if(md) blocks.push({ role, md });
      }
      return { title, url: location.href, blocks };
    })()`);
  } catch (e) {
    console.error('Export-Scrape fehlgeschlagen:', e);
  }
  if (!payload || !payload.blocks || !payload.blocks.length) {
    showCustomMessageBox({
      type: 'info', title: 'Desktop for Claude',
      message: t('Konnte keine Konversation finden.', 'Could not find a conversation on this page.', 'Impossible de trouver une conversation sur cette page.', 'Impossibile trovare una conversazione in questa pagina.'),
      detail: t('Stelle sicher, dass du in einem Chat bist (nicht auf der Übersicht).', 'Make sure you are inside a chat (not on the overview).', 'Assurez-vous d’être dans une conversation (pas sur la vue d’ensemble).', 'Assicurati di essere in una chat (non nella panoramica).')
    });
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  let md = `# ${payload.title}\n\n`;
  md += `_${t('Quelle', 'Source', 'Source', 'Fonte')}: ${payload.url}_\n`;
  md += `_${t('Exportiert', 'Exported', 'Exporté', 'Esportato')}: ${today}_\n\n---\n\n`;
  for (const b of payload.blocks) {
    md += `## ${b.role === 'User' ? t('Du', 'You', 'Vous', 'Tu') : 'Claude'}\n\n${b.md}\n\n---\n\n`;
  }

  const safeName = payload.title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 80) || 'claude-chat';
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(app.getPath('documents'), `${safeName}-${today}.md`),
    filters: [
      { name: 'Markdown', extensions: ['md'] },
      { name: t('Alle Dateien', 'All Files', 'Tous les fichiers', 'Tutti i file'), extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePath) return;
  fs.writeFile(result.filePath, md, 'utf8', (err) => {
    if (err) {
      showCustomMessageBox({
        type: 'error', title: t('Export fehlgeschlagen', 'Export failed', 'Échec de l’export', 'Esportazione non riuscita'),
        heading: t('Export fehlgeschlagen', 'Export failed', 'Échec de l’export', 'Esportazione non riuscita'),
        message: err.message || String(err)
      });
      return;
    }
    notify({
      title: t('Konversation exportiert', 'Conversation exported', 'Conversation exportée', 'Conversazione esportata'),
      body: path.basename(result.filePath)
    });
  });
}


function getSettingsHTML() {
  const th = theme();
  const ac = accent();
  const i18n = {
    secBackground: t('Hintergrund', 'Background', 'Arri\u00e8re-plan', 'Background'),
    secMicrophone: t('Mikrofon', 'Microphone', 'Microphone', 'Microfono'),
    secHotkeys: t('Globale Hotkeys', 'Global hotkeys', 'Raccourcis globaux', 'Scorciatoie globali'),
    secTemplates: t('Prompt-Templates', 'Prompt templates', 'Mod\u00e8les de prompt', 'Modelli di prompt'),
    minimizeLabel: t('Beim Schlie\u00dfen in den Hintergrund minimieren', 'Minimize to tray on close', 'R\u00e9duire dans la zone de notification \u00e0 la fermeture', 'Riduci nell\'area di notifica alla chiusura'),
    minimizeHint: t('Claude bleibt \u00fcber das Tray-Symbol und die Hotkeys erreichbar.', 'Claude stays reachable through the tray icon and the hotkeys.', 'Claude reste accessible en arri\u00e8re-plan, via l\'ic\u00f4ne de la zone de notification ou les raccourcis ci-dessous.', 'Claude resta accessibile in background, tramite l\'icona nell\'area di notifica o le scorciatoie qui sotto.'),
    autostartLabel: t('Beim Anmelden automatisch starten', 'Start automatically at login', 'Lancer automatiquement \u00e0 la connexion', 'Avvia automaticamente all\'accesso'),
    autostartHint: t('Claude startet beim Hochfahren des Systems automatisch.', 'Claude launches automatically when the system starts.', 'Claude se lance automatiquement au d\u00e9marrage du syst\u00e8me.', 'Claude si avvia automaticamente all\'avvio del sistema.'),
    autostartFailed: t('Autostart konnte nicht aktiviert werden.', 'Could not enable autostart.', 'Impossible d\'activer le d\u00e9marrage automatique.', 'Impossibile attivare l\'avvio automatico.'),
    bgNotifLabel: t('Antwort-Benachrichtigung f\u00fcr Hintergrund-Tabs', 'Notify when a background tab finishes a response', 'Notification de r\u00e9ponse pour les onglets en arri\u00e8re-plan', 'Notifica di risposta per le schede in background'),
    bgNotifHint: t('Native Notification, sobald Claude in einem nicht aktiven Tab fertig geantwortet hat.', 'Native notification once Claude finishes a response in a tab you\u2019re not currently looking at.', 'Notification native d\u00e8s que Claude a termin\u00e9 sa r\u00e9ponse dans un onglet que vous ne regardez pas.', 'Notifica nativa non appena Claude termina una risposta in una scheda che non stai guardando.'),
    x11Label: t('X11 statt Wayland verwenden', 'Use X11 instead of Wayland', 'Utiliser X11 au lieu de Wayland', 'Usa X11 invece di Wayland'),
    x11Hint: t('Hilft bei Flackern, Grafikfehlern oder einem einfrierenden Monitor. Wirkt nach einem Neustart der App, Text kann bei gebrochener Skalierung unschärfer sein.', 'Helps with flicker, graphics glitches or a freezing monitor. Takes effect after restarting the app, text may look softer with fractional scaling.', 'Aide en cas de scintillement, de défauts graphiques ou d\u2019un écran qui se fige. Prend effet après un redémarrage de l\u2019application, le texte peut être moins net avec une mise à l\u2019échelle fractionnaire.', 'Aiuta in caso di sfarfallio, difetti grafici o un monitor che si blocca. Ha effetto dopo il riavvio dell\u2019app, con il ridimensionamento frazionario il testo può apparire meno nitido.'),
    micLabel: t('Mikrofon-Zugriff erlauben', 'Allow microphone access', 'Autoriser l\'acc\u00e8s au microphone', 'Consenti l\'accesso al microfono'),
    micHint: t('Erlaubt Claude, dein Mikrofon f\u00fcr Spracheingaben zu nutzen. Beim ersten Klick auf das Mikrofon-Symbol fragt die App einmal nach, \u00e4ndern kannst du das hier jederzeit.', 'Lets Claude use your microphone for voice input. The app asks once the first time you click the microphone icon, you can change it here at any time.', 'Permet \u00e0 Claude d\'utiliser votre microphone pour la saisie vocale. Au premier clic sur l\'ic\u00f4ne du microphone, l\'application demande une fois, vous pouvez modifier ce choix ici \u00e0 tout moment.', 'Permette a Claude di usare il microfono per l\'input vocale. Al primo clic sull\'icona del microfono l\'app chiede una volta, puoi modificare questa scelta qui in qualsiasi momento.'),
    micSnapHint: t('Auf Snap muss das Mikrofon einmalig freigegeben werden. Entweder im Snap-Store \u00f6ffnen und \u201eAudio Record\u201c aktivieren oder den Befehl unten im Terminal ausf\u00fchren.', 'On Snap the microphone must be enabled once. Either open the Snap Store and enable \u201cAudio Record\u201d or run the command below in a terminal.', 'Sur Snap, le microphone doit \u00eatre autoris\u00e9 une fois. Ouvrez le Snap Store et activez \u00ab Audio Record \u00bb, ou ex\u00e9cutez la commande ci-dessous dans un terminal.', 'Su Snap il microfono deve essere autorizzato una volta. Apri lo Snap Store e attiva "Audio Record", oppure esegui il comando qui sotto in un terminale.'),
    micSnapButton: t('Im Snap-Store \u00f6ffnen', 'Open in Snap Store', 'Ouvrir dans le Snap Store', 'Apri nello Snap Store'),
    micSnapCmdLabel: t('Oder im Terminal:', 'Or in a terminal:', 'Ou dans un terminal :', 'Oppure in un terminale:'),
    micSnapCmdCopy: t('Befehl kopieren', 'Copy command', 'Copier la commande', 'Copia comando'),
    micSnapCmdCopied: t('Kopiert', 'Copied', 'Copi\u00e9', 'Copiato'),
    micResetLabel: t('Erneut fragen beim n\u00e4chsten Mikrofon-Klick', 'Ask again on next microphone click', 'Redemander au prochain clic sur le microphone', 'Chiedi di nuovo al prossimo clic sul microfono'),
    micResetDone: t('Erledigt. Der Dialog erscheint beim n\u00e4chsten Mikrofon-Klick wieder.', 'Done. The dialog appears again on the next microphone click.', 'Termin\u00e9, le dialogue r\u00e9appara\u00eetra au prochain clic sur le microphone.', 'Fatto, la finestra riapparir\u00e0 al prossimo clic sul microfono.'),
    micResetButton: t('Zur\u00fccksetzen', 'Reset', 'R\u00e9initialiser', 'Reimposta'),
    micResetHint: t('Verwirft die letzte Auswahl, sodass der Hinweis-Dialog beim n\u00e4chsten Mikrofon-Zugriff wieder erscheint.', 'Discards the last choice so the consent dialog appears again on the next microphone request.', 'Annule le dernier choix afin que le dialogue de consentement r\u00e9apparaisse lors du prochain acc\u00e8s au microphone.', 'Annulla l\'ultima scelta in modo che la finestra di consenso riappaia al prossimo accesso al microfono.'),
    micSnapStatusConnected: t('Snap: Audio-Record verbunden', 'Snap: audio-record connected', 'Snap : Audio Record connect\u00e9', 'Snap: Audio Record connesso'),
    micSnapStatusDisconnected: t('Snap: Audio-Record nicht verbunden', 'Snap: audio-record not connected', 'Snap : Audio Record non connect\u00e9', 'Snap: Audio Record non connesso'),
    micSnapStatusUnknown: t('Snap-Status wird gepr\u00fcft\u2026', 'Checking snap status\u2026', 'V\u00e9rification du statut Snap\u2026', 'Verifica dello stato Snap\u2026'),
    micToggleNeedsConsent: t('Bitte zuerst die Snap-Berechtigung freigeben.', 'Please enable the Snap permission first.', 'Veuillez d\'abord activer l\'autorisation Snap.', 'Attiva prima l\'autorizzazione Snap.'),
    hotkeyQp: t('Neuer Chat (Quick-Prompt)', 'New chat (Quick-Prompt)', 'Nouvelle conversation (Quick-Prompt)', 'Nuova chat (Quick-Prompt)'),
    hotkeyClip: t('Zwischenablage als Prompt einf\u00fcgen', 'Send clipboard text as new prompt', 'Envoyer le presse-papiers comme nouveau prompt', 'Invia gli appunti come nuovo prompt'),
    press: t('Kombination festlegen', 'Set shortcut', 'D\u00e9finir un raccourci', 'Imposta scorciatoia'),
    ctrlKey: t('Strg', 'Ctrl', 'Ctrl', 'Ctrl'),
    pressing: t('Dr\u00fccke die gew\u00fcnschte Tastenkombination\u2026', 'Press your key combination\u2026', 'Appuyez sur la combinaison souhait\u00e9e\u2026', 'Premi la combinazione desiderata\u2026'),
    clear: t('L\u00f6schen', 'Clear', 'Effacer', 'Cancella'),
    close: t('Schlie\u00dfen', 'Close', 'Fermer', 'Chiudi'),
    registered: t('Hotkey registriert.', 'Hotkey registered.', 'Raccourci enregistré.', 'Scorciatoia registrata.'),
    failed: t('Diese Kombination konnte nicht registriert werden, sie ist evtl. systemweit belegt.', 'Could not register this combination, it is likely already in use system-wide.', 'Impossible d\'enregistrer cette combinaison, elle est peut-être déjà utilisée au niveau du système.', 'Impossibile registrare questa combinazione, forse è già in uso a livello di sistema.'),
    failedWayland: t('Globaler Hotkey konnte unter Wayland nicht registriert werden, der Compositor erlaubt das nicht. Quick-Prompt funktioniert nur bei aktivem Fenster.', 'Could not register a global hotkey on Wayland, the compositor does not allow it. Quick-Prompt only works when the window is focused.', 'Impossible d\'enregistrer un raccourci global sous Wayland, le compositeur ne l\'autorise pas. Le Quick-Prompt ne fonctionne que lorsque la fenêtre est active.', 'Impossibile registrare una scorciatoia globale su Wayland, il compositor non lo consente. Il Quick-Prompt funziona solo quando la finestra è attiva.'),
    conflictQp: t('Diese Kombination ist bereits dem Quick-Prompt-Hotkey zugewiesen.', 'This combination is already assigned to the Quick-Prompt hotkey.', 'Cette combinaison est déjà attribuée au raccourci Quick-Prompt.', 'Questa combinazione è già assegnata alla scorciatoia Quick-Prompt.'),
    conflictClip: t('Diese Kombination ist bereits dem Clipboard-Hotkey zugewiesen.', 'This combination is already assigned to the Clipboard hotkey.', 'Cette combinaison est déjà attribuée au raccourci du presse-papiers.', 'Questa combinazione è già assegnata alla scorciatoia degli appunti.'),
    removed: t('Hotkey entfernt.', 'Hotkey removed.', 'Raccourci supprimé.', 'Scorciatoia rimossa.'),
    invalidKey: t('Diese Taste geht nicht als Hotkey. Nimm einen Buchstaben, eine Ziffer oder eine F-Taste.', 'This key can’t be used for a hotkey. Use a letter, a digit or a function key.', 'Cette touche ne peut pas servir de raccourci. Utilisez une lettre, un chiffre ou une touche de fonction.', 'Questo tasto non può essere usato come scorciatoia. Usa una lettera, una cifra o un tasto funzione.'),
    needMod: t('Bitte mindestens eine Modifikator-Taste (Strg/Alt/Shift) verwenden.', 'Please use at least one modifier key (Ctrl/Alt/Shift).', 'Veuillez utiliser au moins une touche de modification (Ctrl/Alt/Maj).', 'Usa almeno un tasto modificatore (Ctrl/Alt/Maiusc).'),
    waylandPortalHint: t('Hinweis: Unter Wayland vergibt das System globale Hotkeys. GNOME ab Version 48 und KDE fragen beim ersten Mal nach, ob die App die Tastenkombination nutzen darf, danach lässt sie sich in den Systemeinstellungen ändern. Ältere Desktops kennen das nicht, dort greift der Hotkey nicht.', 'Note: On Wayland the system hands out global hotkeys. GNOME 48 or newer and KDE ask once whether the app may use the shortcut, after that you can change it in the system settings. Older desktops lack this, the hotkey does not work there.', 'Remarque : sous Wayland, c\'est le système qui attribue les raccourcis globaux. GNOME 48 ou plus récent et KDE demandent une fois si l\'application peut utiliser le raccourci, ensuite il se modifie dans les paramètres du système. Les bureaux plus anciens ne le permettent pas, le raccourci n\'y fonctionne pas.', 'Nota: su Wayland è il sistema ad assegnare le scorciatoie globali. GNOME 48 o successivo e KDE chiedono una volta se l\'app può usare la scorciatoia, poi si può modificare nelle impostazioni di sistema. I desktop più vecchi non lo supportano, lì la scorciatoia non funziona.'),
    waylandHint: t('Hinweis: Auf Wayland werden globale Hotkeys vom Compositor begrenzt und können je nach Desktop (GNOME/KDE) nicht systemweit greifen. Wenn die Registrierung fehlschlägt, weicht die App still aus. Du kannst den Quick-Prompt dann nur bei aktivem Fenster auslösen.', 'Note: On Wayland, global hotkeys are gated by the compositor and may not work system-wide depending on the desktop (GNOME/KDE). If registration fails, the app silently skips it. The Quick-Prompt is then only reachable while the window is focused.', 'Remarque : sous Wayland, les raccourcis globaux sont limités par le compositeur et peuvent ne pas fonctionner au niveau du système selon le bureau (GNOME/KDE). Si l\'enregistrement échoue, l\'application l\'ignore silencieusement, le Quick-Prompt n\'est alors accessible que lorsque la fenêtre est active.', 'Nota: su Wayland le scorciatoie globali sono limitate dal compositor e potrebbero non funzionare a livello di sistema a seconda del desktop (GNOME/KDE). Se la registrazione fallisce, l\'app la ignora silenziosamente, il Quick-Prompt è quindi accessibile solo quando la finestra è attiva.'),
    tplEmpty: t('Noch keine Templates. F\u00fcgst du eines hinzu, erscheint es im Quick-Prompt-Fenster als Auswahl.', 'No templates yet. Once added, they appear as a picker in the Quick-Prompt window.', 'Aucun mod\u00e8le pour l\'instant. Lorsque vous en ajoutez un, il appara\u00eet comme choix dans la fen\u00eatre Quick-Prompt.', 'Ancora nessun modello. Quando ne aggiungi uno, appare come scelta nella finestra Quick-Prompt.'),
    tplName: t('Name (z.B. \u201e\u00dcbersetze\u201c)', 'Name (e.g. \u201cTranslate\u201d)', 'Nom (par ex. \u00ab Traduire \u00bb)', 'Nome (es. \u201cTraduci\u201d)'),
    tplPrefix: t('Prefix-Text (wird vor deinem Input eingef\u00fcgt)', 'Prefix text (prepended to your input)', 'Texte de pr\u00e9fixe (ajout\u00e9 avant votre saisie)', 'Testo prefisso (inserito prima del tuo input)'),
    tplAdd: t('Hinzuf\u00fcgen', 'Add', 'Ajouter', 'Aggiungi'),
    tplDelete: t('L\u00f6schen', 'Delete', 'Supprimer', 'Elimina'),
    tplLimit: t('Maximal 50 Templates.', 'Maximum 50 templates.', 'Maximum 50 mod\u00e8les.', 'Massimo 50 modelli.'),
    tplDup: t('Name existiert bereits.', 'A template with that name already exists.', 'Ce nom existe d\u00e9j\u00e0.', 'Esiste gi\u00e0 un modello con questo nome.')
  };
  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:${th.bg};color:${th.textActive};font-family:system-ui,-apple-system,sans-serif;font-size:13.5px;user-select:none;display:flex;flex-direction:column}
/* Gruppierte Listen wie in den GNOME-Einstellungen: links Titel und Beschreibung, rechts die
   Bedienung. Zwei Spalten, im schmalen Fenster eine. */
.scroll{flex:1;overflow-y:auto;padding:18px 22px 12px;display:grid;grid-template-columns:1fr 1fr;gap:22px;align-items:start}
@media (max-width:600px){.scroll{grid-template-columns:1fr}}
.scroll::-webkit-scrollbar{width:8px}
.scroll::-webkit-scrollbar-thumb{background:${th.border};border-radius:4px}
.col{display:flex;flex-direction:column;gap:20px;min-width:0}
h2{font-size:13px;font-weight:600;margin:0 0 8px 2px;color:${th.textActive}}
.group{background:${th.bgHover};border:1px solid ${th.border};border-radius:10px;overflow:hidden}
.item{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:11px 14px}
label.item{cursor:pointer}
.group > .item:not(:first-child){border-top:1px solid ${th.border}}
.txt{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.ico{flex:0 0 auto;width:32px;height:32px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:${th.bg};border:1px solid ${th.border};color:${ac.from}}
.ttl{font-weight:500;line-height:1.3}
.desc{color:${th.text};font-size:12px;line-height:1.45}
.switch{appearance:none;-webkit-appearance:none;flex:0 0 auto;width:38px;height:22px;margin:0;border-radius:11px;background:${th.border};position:relative;cursor:pointer;transition:background .15s ease}
.switch::after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:${th.text};transition:transform .15s ease,background .15s ease}
.switch:checked{background:linear-gradient(135deg,${ac.from},${ac.to})}
.switch:checked::after{transform:translateX(16px);background:#fff}
.switch:disabled{opacity:.5;cursor:default}
.hk{display:grid;grid-template-columns:auto 1fr auto;gap:8px 14px;align-items:center}
.hk .ico{grid-row:1 / span 2;align-self:start}
.hk .ttl{grid-column:2 / -1}
.hk .capture{grid-column:2}
.hk button{grid-column:3}
.capture{min-height:36px;display:flex;align-items:center;gap:5px;flex-wrap:wrap;padding:5px 8px;border-radius:7px;border:1px solid ${th.border};background:${th.bg};color:${th.text};font-size:12.5px;cursor:pointer;outline:none}
.capture.empty{border-style:dashed}
.capture kbd{font:600 11.5px/1 system-ui,-apple-system,sans-serif;color:${th.textActive};background:${th.bgHover};border:1px solid ${th.border};border-bottom-width:2px;border-radius:5px;padding:5px 7px;min-width:24px;text-align:center}
.capture.listening{border:1px solid ${ac.from};box-shadow:0 0 0 3px ${ac.from}33;color:${th.textActive}}
button{background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff;border:1px solid transparent;padding:7px 14px;border-radius:7px;cursor:pointer;font-size:12.5px;font-weight:500;font-family:inherit;white-space:nowrap;transition:filter .15s ease,background .15s ease,border-color .15s ease,color .15s ease}
button:hover{filter:brightness(1.08)}
button.secondary,button.quiet,button.danger{background:transparent;color:${th.textActive};border-color:${th.border};filter:none}
button.secondary:hover,button.quiet:hover{background:${th.bgActive}}
button.danger{color:${th.text};padding:5px 10px;font-size:11.5px}
button.danger:hover{color:#e05e3e;border-color:#e05e3e}
button:disabled{opacity:.5;cursor:not-allowed}
button:focus-visible,.capture:focus-visible,.switch:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid ${ac.from};outline-offset:2px}
.note{color:${th.text};font-size:11.5px;line-height:1.5;margin:8px 2px 0}
.status{color:${th.text};font-size:11.5px;line-height:1.4;margin:6px 2px 0}
.status:empty{display:none}
.extra > *{margin:0 14px 10px}
.extra .hint{color:${th.text};font-size:12px;line-height:1.45}
.snap-actions{display:flex;flex-direction:column;gap:6px;align-items:flex-start}
.snap-cmd-label{color:${th.text};font-size:11.5px}
.snap-cmd-row{display:flex;gap:6px;align-items:center;align-self:stretch}
.snap-cmd-text{flex:1;min-width:0;background:${th.bg};border:1px solid ${th.border};border-radius:6px;padding:6px 9px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;color:${th.textActive};user-select:text;-webkit-user-select:text;overflow-x:auto;white-space:nowrap}
.snap-cmd-copy-btn{padding:6px 10px!important;font-size:11.5px}
.snap-status-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:11.5px;border:1px solid ${th.border};background:${th.bg};color:${th.text}}
.snap-status-pill .dot{width:8px;height:8px;border-radius:50%;background:${th.text}}
.snap-status-pill[data-status="connected"]{background:rgba(46,160,67,.15);border-color:rgba(46,160,67,.4);color:#3aaf52}
.snap-status-pill[data-status="connected"] .dot{background:#3aaf52;box-shadow:0 0 0 0 rgba(58,175,82,.6);animation:dotpulse 2.4s infinite}
.snap-status-pill[data-status="disconnected"]{background:rgba(224,94,62,.15);border-color:rgba(224,94,62,.4);color:#e05e3e}
.snap-status-pill[data-status="disconnected"] .dot{background:#e05e3e}
@keyframes dotpulse{0%{box-shadow:0 0 0 0 rgba(58,175,82,.6)}70%{box-shadow:0 0 0 6px rgba(58,175,82,0)}100%{box-shadow:0 0 0 0 rgba(58,175,82,0)}}
.tpl-add{padding:10px;display:flex;flex-direction:column;gap:8px}
.tpl-row{display:flex;gap:8px;align-items:center}
input[type=text],textarea{flex:1;min-width:0;background:${th.bg};border:1px solid ${th.border};color:${th.textActive};border-radius:7px;padding:8px 10px;font:inherit;font-size:12.5px;outline:none}
textarea{resize:vertical;min-height:52px;line-height:1.4}
input[type=text]:focus,textarea:focus{border-color:${ac.from}}
.tpl-list{margin-top:8px}
.tpl-list:has(.tpl-item){background:${th.bgHover};border:1px solid ${th.border};border-radius:10px;overflow:hidden}
.tpl-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px}
.tpl-item + .tpl-item{border-top:1px solid ${th.border}}
.tpl-info{flex:1;min-width:0}
.tpl-name{font-weight:500;margin-bottom:2px}
.tpl-prefix{color:${th.text};font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tpl-empty{color:${th.text};font-size:12px;line-height:1.45;padding:0 2px}
.actions{padding:12px 22px;border-top:1px solid ${th.border};display:flex;justify-content:flex-end}
${REDUCED_MOTION_CSS}
${customTitlebarCSS()}
</style></head><body>
${customTitlebarHTML(t('Desktop for Claude - Einstellungen', 'Desktop for Claude - Settings', 'Desktop for Claude - Paramètres', 'Desktop for Claude - Impostazioni'))}
<div class="scroll">
  <div class="col">
    <section>
      <h2>${i18n.secBackground}</h2>
      <div class="group">
        <label class="item"><span class="ico">${uiIcon('tray', 17)}</span><span class="txt"><span class="ttl">${i18n.minimizeLabel}</span><span class="desc">${i18n.minimizeHint}</span></span><input type="checkbox" class="switch" id="mc"></label>
        <label class="item"><span class="ico">${uiIcon('power', 17)}</span><span class="txt"><span class="ttl">${i18n.autostartLabel}</span><span class="desc">${i18n.autostartHint}</span></span><input type="checkbox" class="switch" id="as"></label>
        <label class="item"><span class="ico">${uiIcon('bell', 17)}</span><span class="txt"><span class="ttl">${i18n.bgNotifLabel}</span><span class="desc">${i18n.bgNotifHint}</span></span><input type="checkbox" class="switch" id="bn"></label>
        ${isWayland ? `<label class="item"><span class="ico">${uiIcon('warn', 17)}</span><span class="txt"><span class="ttl">${i18n.x11Label}</span><span class="desc">${i18n.x11Hint}</span></span><input type="checkbox" class="switch" id="x11"></label>` : ''}
      </div>
      <div class="status" id="status-bg"></div>
    </section>
    <section>
      <h2>${i18n.secMicrophone}</h2>
      <div class="group">
        <label class="item"><span class="ico">${uiIcon('mic', 17)}</span><span class="txt"><span class="ttl">${i18n.micLabel}</span><span class="desc">${i18n.micHint}</span></span><input type="checkbox" class="switch" id="mic"></label>
        <div class="extra">
          <div class="snap-status-pill" id="mic-snap-status" style="display:none" data-status="unknown"><span class="dot"></span><span class="text">${i18n.micSnapStatusUnknown}</span></div>
          <div class="hint" id="mic-snap-hint" style="display:none">${i18n.micSnapHint}</div>
          <div id="mic-snap-actions" class="snap-actions" style="display:none">
            <button class="secondary" id="mic-snap-open">${i18n.micSnapButton}</button>
            <div class="snap-cmd-label">${i18n.micSnapCmdLabel}</div>
            <div class="snap-cmd-row">
              <code class="snap-cmd-text" id="mic-snap-cmd">sudo snap connect claude-ai-desktop:audio-record</code>
              <button class="secondary snap-cmd-copy-btn" id="mic-snap-copy">${i18n.micSnapCmdCopy}</button>
            </div>
          </div>
        </div>
        <div class="item"><span class="ico">${uiIcon('refresh', 17)}</span><span class="txt"><span class="ttl">${i18n.micResetLabel}</span><span class="desc">${i18n.micResetHint}</span></span><button class="quiet" id="mic-reset">${i18n.micResetButton}</button></div>
      </div>
      <div class="status" id="status-mic"></div>
    </section>
  </div>
  <div class="col">
    <section>
      <h2>${i18n.secHotkeys}</h2>
      <div class="group">
        <div class="item hk"><span class="ico">${uiIcon('chat', 17)}</span><span class="ttl">${i18n.hotkeyQp}</span><div class="capture empty" data-key="qp" tabindex="0"></div><button class="danger" data-clear="qp">${i18n.clear}</button></div>
        <div class="item hk"><span class="ico">${uiIcon('clip', 17)}</span><span class="ttl">${i18n.hotkeyClip}</span><div class="capture empty" data-key="clip" tabindex="0"></div><button class="danger" data-clear="clip">${i18n.clear}</button></div>
      </div>
      ${isWayland ? `<p class="note">${nativeWayland ? i18n.waylandPortalHint : i18n.waylandHint}</p>` : ''}
      <div class="status" id="status-hk"></div>
    </section>
    <section>
      <h2>${i18n.secTemplates}</h2>
      <div class="group tpl-add">
        <div class="tpl-row"><span class="ico">${uiIcon('file', 17)}</span><input type="text" id="tpl-name" maxlength="40" placeholder="${escapeHtml(i18n.tplName)}"><button id="tpl-add">${i18n.tplAdd}</button></div>
        <textarea id="tpl-prefix" maxlength="2000" placeholder="${escapeHtml(i18n.tplPrefix)}"></textarea>
      </div>
      <div class="tpl-list" id="tpl-list"></div>
      <div class="status" id="status-tpl"></div>
    </section>
  </div>
</div>

<div class="actions">
  <button id="close">${i18n.close}</button>
</div>

<script>
const I = ${safeJson(i18n)};
const api = window.settingsAPI;
const mc = document.getElementById('mc');
const as = document.getElementById('as');
const bn = document.getElementById('bn');
const mic = document.getElementById('mic');
const micReset = document.getElementById('mic-reset');
const micSnapHint = document.getElementById('mic-snap-hint');
const micSnapActions = document.getElementById('mic-snap-actions');
const micSnapStatusPill = document.getElementById('mic-snap-status');
const micSnapStatusText = micSnapStatusPill.querySelector('.text');
const micSnapOpen = document.getElementById('mic-snap-open');
const micSnapCopy = document.getElementById('mic-snap-copy');
let micSnapCopyTimer = null;
let micSnapPollHandle = null;
let isSnapInstall = false;
const closeBtn = document.getElementById('close');
const statusBg = document.getElementById('status-bg');
const statusHk = document.getElementById('status-hk');
const statusTpl = document.getElementById('status-tpl');
const statusMic = document.getElementById('status-mic');
let statusMicTimer = null;

const captures = { qp: null, clip: null };
const display = { qp: null, clip: null };
// Hotkey als Tastenkappen zeigen, leer als gestrichelter Platz zum Anklicken.
const KEYNAMES = { CommandOrControl: I.ctrlKey, Control: I.ctrlKey, Ctrl: I.ctrlKey };
function renderCapture(key) {
  const el = captures[key];
  el.replaceChildren();
  el.classList.toggle('empty', !display[key]);
  if (!display[key]) { el.textContent = I.press; return; }
  for (const part of display[key].split('+')) {
    const k = document.createElement('kbd');
    k.textContent = KEYNAMES[part] || part;
    el.appendChild(k);
  }
}
let listeningKey = null;

document.querySelectorAll('.capture').forEach(el => {
  const key = el.dataset.key;
  captures[key] = el;
  renderCapture(key);
  el.addEventListener('click', () => startListening(key));
  el.addEventListener('blur', () => { if (listeningKey === key) resetCapture(key); });
  el.addEventListener('keydown', (e) => onKeydown(e, key));
});
document.querySelectorAll('button[data-clear]').forEach(btn => {
  btn.addEventListener('click', () => clearHotkey(btn.dataset.clear));
});

function startListening(key) {
  if (listeningKey && listeningKey !== key) resetCapture(listeningKey);
  listeningKey = key;
  captures[key].classList.add('listening');
  captures[key].textContent = I.pressing;
  statusHk.textContent = '';
  captures[key].focus();
}

function resetCapture(key) {
  if (listeningKey === key) listeningKey = null;
  captures[key].classList.remove('listening');
  renderCapture(key);
}

const CODE_KEYS = { Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };
function codeToKey(code) {
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1];
  if ((m = /^Digit([0-9])$/.exec(code))) return m[1];
  if ((m = /^Numpad([0-9])$/.exec(code))) return 'num' + m[1];
  if ((m = /^F([1-9]|1[0-9]|20)$/.exec(code))) return 'F' + m[1];
  return CODE_KEYS[code] || null;
}

function onKeydown(e, key) {
  if (listeningKey !== key) return;
  e.preventDefault();
  const k = e.key;
  if (k === 'Escape') { resetCapture(key); return; }
  if (['Control','Shift','Alt','Meta','Dead','Unidentified'].includes(k)) return;
  const parts = [];
  if (e.ctrlKey) parts.push('CommandOrControl');
  if (e.metaKey) parts.push('Super');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  if (parts.length === 0) { statusHk.textContent = I.needMod; return; }
  // Buchstaben und Ziffern wie beschriftet (QWERTZ), alles andere ueber die physische Taste:
  // Shift+1 liefert in e.key "!", Electron braucht "1". Unbekanntes wie ö oder ß abweisen statt
  // einen ungueltigen Namen zu senden, den main als "Hotkey loeschen" verstand.
  const kk = /^[a-z0-9]$/i.test(k) ? k.toUpperCase() : codeToKey(e.code);
  if (!kk) { statusHk.textContent = I.invalidKey; return; }
  parts.push(kk);
  const accel = parts.join('+');
  applyHotkey(key, accel).then(res => {
    if (res === 'ok') statusHk.textContent = I.registered;
    else if (res === 'conflict') statusHk.textContent = key === 'qp' ? I.conflictClip : I.conflictQp;
    else if (res === 'failed-wayland') statusHk.textContent = I.failedWayland;
    else if (res === 'invalid') statusHk.textContent = I.invalidKey;
    else statusHk.textContent = I.failed;
    resetCapture(key);
  });
}

function applyHotkey(key, accel) {
  const fn = key === 'qp' ? api.setHotkey : api.setClipboardHotkey;
  return fn(accel).then(res => {
    if (res === 'ok') display[key] = accel;
    return res;
  });
}

function clearHotkey(key) {
  applyHotkey(key, null).then(() => {
    display[key] = null;
    renderCapture(key);
    statusHk.textContent = I.removed;
  });
}

mc.addEventListener('change', () => api.setMinimize(mc.checked));
as.addEventListener('change', async () => {
  const want = as.checked;
  as.disabled = true;
  try {
    const r = await api.setAutostart(want);
    if (r !== 'ok') { as.checked = !want; statusBg.textContent = I.autostartFailed; }
    else statusBg.textContent = '';
  } finally { as.disabled = false; }
});
bn.addEventListener('change', () => api.setBgNotifications(bn.checked));
const x11 = document.getElementById('x11');
if (x11) x11.addEventListener('change', () => api.setForceX11(x11.checked));
mic.addEventListener('change', async () => {
  const want = mic.checked;
  if (!isSnapInstall) {
    api.setMicrophone(want);
    return;
  }
  // Snap: Plug-Status pruefen + ggf. Consent-Dialog
  mic.disabled = true;
  try {
    const res = await api.setMicrophoneWithConsent(want);
    mic.checked = !!res.applied;
    updateSnapStatus(res.status);
    if (want && !res.applied && res.status === 'disconnected') {
      statusMic.textContent = I.micToggleNeedsConsent;
      if (statusMicTimer) clearTimeout(statusMicTimer);
      statusMicTimer = setTimeout(() => { statusMic.textContent = ''; }, 4000);
    }
  } catch {
    mic.checked = !want;
  } finally {
    mic.disabled = false;
  }
});

function updateSnapStatus(status) {
  micSnapStatusPill.dataset.status = status;
  if (status === 'connected') micSnapStatusText.textContent = I.micSnapStatusConnected;
  else if (status === 'disconnected') micSnapStatusText.textContent = I.micSnapStatusDisconnected;
  else micSnapStatusText.textContent = I.micSnapStatusUnknown;
}

async function refreshSnapStatus() {
  if (!isSnapInstall) return;
  try {
    const status = await api.getSnapMicStatus();
    updateSnapStatus(status);
  } catch {}
}
micReset.addEventListener('click', () => {
  api.resetMicrophoneConsent();
  mic.checked = false;
  statusMic.textContent = I.micResetDone;
  if (statusMicTimer) clearTimeout(statusMicTimer);
  statusMicTimer = setTimeout(() => { statusMic.textContent = ''; }, 2500);
});
micSnapOpen.addEventListener('click', () => api.openSnapPermissions());
micSnapCopy.addEventListener('click', () => {
  api.copySnapCmd();
  micSnapCopy.textContent = I.micSnapCmdCopied;
  if (micSnapCopyTimer) clearTimeout(micSnapCopyTimer);
  micSnapCopyTimer = setTimeout(() => { micSnapCopy.textContent = I.micSnapCmdCopy; }, 1800);
});

// Zustand steckt schon im HTML: per IPC kam er erst nach dem ersten Bild, die Schalter
// rutschten sichtbar von aus nach an und im Snap sprang die Mikrofonkarte.
Promise.resolve(${safeJson(settingsState())}).then(s => {
  mc.checked = !!s.minimizeOnClose;
  as.checked = !!s.autostart;
  bn.checked = !!s.bgNotifications;
  if (x11) x11.checked = !!s.forceX11;
  mic.checked = !!s.microphoneEnabled;
  isSnapInstall = !!s.isSnap;
  if (s.isSnap) {
    micSnapHint.style.display = '';
    micSnapActions.style.display = '';
    micSnapStatusPill.style.display = '';
    refreshSnapStatus();
    micSnapPollHandle = setInterval(refreshSnapStatus, 3000);
    window.addEventListener('beforeunload', () => {
      if (micSnapPollHandle) { clearInterval(micSnapPollHandle); micSnapPollHandle = null; }
    });
  }
  if (s.hotkey) display.qp = s.hotkey;
  if (s.clipboardHotkey) display.clip = s.clipboardHotkey;
  renderCapture('qp');
  renderCapture('clip');
  renderTemplates(s.templates || []);
});

const tplName = document.getElementById('tpl-name');
const tplPrefix = document.getElementById('tpl-prefix');
const tplAdd = document.getElementById('tpl-add');
const tplList = document.getElementById('tpl-list');

function renderTemplates(list) {
  tplList.innerHTML = '';
  if (!list.length) {
    const e = document.createElement('div');
    e.className = 'tpl-empty';
    e.textContent = I.tplEmpty;
    tplList.appendChild(e);
    return;
  }
  for (const t of list) {
    const item = document.createElement('div');
    item.className = 'tpl-item';
    const info = document.createElement('div'); info.className = 'tpl-info';
    const n = document.createElement('div'); n.className = 'tpl-name'; n.textContent = t.name;
    const p = document.createElement('div'); p.className = 'tpl-prefix'; p.textContent = t.prefix;
    info.appendChild(n); info.appendChild(p);
    const del = document.createElement('button'); del.className = 'danger'; del.textContent = I.tplDelete;
    del.addEventListener('click', () => api.deleteTemplate(t.id).then(res => renderTemplates(res.templates)));
    item.appendChild(info); item.appendChild(del);
    tplList.appendChild(item);
  }
}

tplAdd.addEventListener('click', () => {
  const name = tplName.value.trim();
  const prefix = tplPrefix.value;
  if (!name || !prefix.trim()) return;
  api.addTemplate({ name, prefix }).then(res => {
    if (res && Array.isArray(res.templates)) {
      tplName.value = '';
      tplPrefix.value = '';
      statusTpl.textContent = '';
      renderTemplates(res.templates);
    } else if (res && res.error === 'limit') statusTpl.textContent = I.tplLimit;
    else if (res && res.error === 'dup') statusTpl.textContent = I.tplDup;
  });
});

closeBtn.addEventListener('click', () => api.close());
document.getElementById('cd-titlebar-close').addEventListener('click', () => api.close());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !listeningKey && document.activeElement.tagName !== 'TEXTAREA' && document.activeElement.tagName !== 'INPUT') api.close();
});
</script>
</body></html>`;
}

function getWhatsNewHTML() {
  const th = theme();
  const ac = accent();
  // Neon und Matrix haben ein helles Deko-Paar, das hier Lichtschein, Ringe und Logo faerbt.
  const glow = ac.neonFrom || ac.from;
  const glow2 = ac.neonTo || ac.to;
  // Immer nur die Notes der aktuellen Version zeigen (alles seit dem letzten Release),
  // nie kumuliert ueber uebersprungene Versionen. force:true erzwingt versionsToShow=[version].
  const notes = getFilteredNotes(version, isSnap);
  // Aeltere Notes nennen das Zahnrad 'settings'; unbekannte Namen bekommen den Haken.
  const iconName = (n) => { const k = n.icon === 'settings' ? 'cog' : n.icon; return UI_ICONS[k] ? k : 'check'; };
  const relTitle = RELEASE_TITLES[version] ? localize(RELEASE_TITLES[version]) : '';
  const count = notes.length === 1
    ? t('1 Neuerung', '1 highlight', '1 nouveauté', '1 novità')
    : t(`${notes.length} Neuerungen`, `${notes.length} highlights`, `${notes.length} nouveautés`, `${notes.length} novità`);
  const headline = relTitle || t('Was ist neu in ' + version, 'What’s new in ' + version, 'Nouveautés de la version ' + version, 'Novità della versione ' + version);
  const sub = relTitle
    ? t(`Version ${version} mit ${count}`, `Version ${version} with ${count}`, `Version ${version}, ${count}`, `Versione ${version} con ${count}`)
    : t('Ein kurzer Überblick über die wichtigsten Änderungen', 'A quick look at the highlights', 'Un aperçu rapide des principales nouveautés', 'Una rapida panoramica sulle novità principali');
  const nextLbl = t('Weiter', 'Next', 'Suivant', 'Avanti');
  const backLbl = t('Zurück', 'Back', 'Retour', 'Indietro');
  const doneLbl = t('Los geht’s', 'Let’s go', 'C’est parti', 'Iniziamo');
  // Optionales Bild pro Note: 'image' ist eine data:-URL oder ein Pfad relativ zum
  // App-Verzeichnis, als String oder {de,en,fr,it}-Objekt (Screenshot pro Sprache).
  const imageSrc = (n) => {
    const src = n.image && (typeof n.image === 'string' ? n.image : localize(n.image));
    if (!src || src.startsWith('data:')) return src || '';
    // Das Fenster laeuft als data:-URL (opaque origin) und darf keine file://-Bilder laden.
    try {
      const buf = fs.readFileSync(path.join(__dirname, src));
      const ext = path.extname(src).slice(1).toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch { return ''; }
  };
  const slideMedia = (n) => {
    const src = imageSrc(n);
    return src ? `<img class="slide-img" src="${src}" alt="">` : `<div class="slide-ic">${uiIcon(iconName(n), 28)}</div>`;
  };
  const slides = notes.map((n, i) => `
    <div class="slide${n.image ? ' has-img' : ''}" hidden>
      ${slideMedia(n)}
      <div class="slide-title">${localize(n.title)}</div>
      <div class="slide-text">${localize(n.text)}</div>
      ${n.action === 'support' ? `<button class="slide-btn" data-action="support"><svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${KOFI_PATH}"/></svg>${t('Auf Ko-fi unterstützen', 'Support on Ko-fi', 'Soutenir sur Ko-fi', 'Sostieni su Ko-fi')}</button>`
        : n.action === 'mixpilot' ? `<button class="slide-btn" data-action="mixpilot">${uiIcon('external', 17)}${t('Im Snap Store ansehen', 'View on the Snap Store', 'Voir sur le Snap Store', 'Vedi nello Snap Store')}</button>` : ''}
    </div>`).join('');
  const dots = notes.map((_, i) => `<button class="dot" aria-label="${i + 1}"></button>`).join('');
  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;background:${th.bg};color:${th.textActive};font-family:system-ui,-apple-system,sans-serif;font-size:14px;user-select:none}
body{display:flex;flex-direction:column;overflow:hidden}
${customTitlebarCSS()}
.hero{position:relative;flex-shrink:0;overflow:hidden;padding:30px 32px 22px;text-align:center;border-bottom:1px solid ${th.border};
  background:radial-gradient(110% 100% at 50% 0%,color-mix(in srgb,${glow} 32%,transparent),color-mix(in srgb,${glow2} 9%,transparent) 55%,transparent 80%)}
/* Die Ringe wachsen beim Oeffnen einmal auf, danach steht der Kopf still. */
.ring{position:absolute;left:50%;top:72px;border-radius:50%;border:1px solid ${glow};transform:translate(-50%,-50%);animation:wnRing 1s cubic-bezier(.22,1,.36,1) both}
@keyframes wnRing{from{opacity:0;transform:translate(-50%,-50%) scale(.55)}}
.logo{position:relative;width:84px;height:84px;margin:0 auto 16px;border-radius:50%;display:flex;align-items:center;justify-content:center;
  background:${th.bg};border:1px solid color-mix(in srgb,${glow} 50%,transparent);animation:wnLogo .6s cubic-bezier(.34,1.56,.64,1) both}
@keyframes wnLogo{from{opacity:0;transform:scale(.7)}}
.logo-mark{width:60px;height:60px}
.hero-title{position:relative;font-size:25px;font-weight:600;letter-spacing:-.4px;line-height:1.2}
.hero-sub{position:relative;font-size:13px;color:${th.text};margin-top:6px}
.body{flex:1;overflow-y:auto;display:flex;padding:8px 24px}
.body::-webkit-scrollbar{width:8px}
.body::-webkit-scrollbar-thumb{background:${th.border};border-radius:4px}
.slide{margin:auto;display:flex;flex-direction:column;align-items:center;text-align:center;max-width:460px;padding:18px 0}
.slide[hidden]{display:none}
.slide.has-img{max-width:500px}
.slide > *{animation:wnIn .35s ease both}
.slide > :nth-child(2){animation-delay:.05s}
.slide > :nth-child(n+3){animation-delay:.1s}
@keyframes wnIn{from{opacity:0;transform:translateX(var(--dx,16px))}}
.slide-ic{width:60px;height:60px;border-radius:17px;display:flex;align-items:center;justify-content:center;margin-bottom:18px;color:#fff;
  background:linear-gradient(135deg,${glow},${ac.to});box-shadow:0 8px 24px color-mix(in srgb,${glow} 30%,transparent),inset 0 1px 0 rgba(255,255,255,.25)}
.slide-img{width:100%;max-width:460px;max-height:250px;object-fit:cover;border-radius:14px;border:1px solid ${th.border};margin-bottom:20px;box-shadow:0 10px 28px rgba(0,0,0,.28)}
.slide-title{font-weight:600;font-size:20px;letter-spacing:-.3px;line-height:1.25;margin-bottom:10px}
.slide-text{color:${th.text};line-height:1.65}
.slide-text b{color:${th.textActive};font-weight:600}
.slide-btn{margin-top:20px;display:inline-flex;align-items:center;gap:8px;font-family:inherit;font-size:13.5px;font-weight:600;cursor:pointer;
  border:none;border-radius:8px;padding:10px 22px;color:#fff;background:linear-gradient(135deg,${ac.from},${ac.to})}
.slide-btn:hover{filter:brightness(1.08)}
/* Nur fuer den Hinweis-Slide zur offiziellen App. */
.wn-box{margin-top:10px;padding:10px 13px;border-radius:11px;text-align:left;font-size:12.5px;line-height:1.5;background:${th.bgHover};border:1px solid ${th.border}}
.wn-box b{color:${th.textActive};font-weight:600}
.wn-thanks{margin-top:13px;padding-top:11px;border-top:1px solid ${th.border};color:${th.textActive};font-size:13.5px;line-height:1.5}
.footer{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;padding:12px 24px 16px;border-top:1px solid ${th.border};flex-shrink:0}
.dots{display:flex;gap:6px}
.dot{width:7px;height:7px;padding:0;border:0;border-radius:4px;background:${th.border};cursor:pointer;transition:width .2s,background .2s}
.dot[aria-current]{width:20px;background:${glow}}
.footer > button{font-family:inherit;cursor:pointer;border:none;border-radius:8px;font-size:12.5px;font-weight:600;transition:filter .15s,color .15s}
.secondary{justify-self:start;background:transparent;color:${th.text};padding:9px 2px}
.secondary:hover{color:${th.textActive}}
.primary{justify-self:end;background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff;padding:10px 24px}
.primary:hover{filter:brightness(1.08)}
button:focus-visible{outline:2px solid ${glow};outline-offset:2px}
${REDUCED_MOTION_CSS}
</style></head><body>
${customTitlebarHTML(t('Was ist neu', 'What’s new', 'Nouveautés', 'Novità'))}
<div class="hero">
  <div class="ring" style="width:130px;height:130px;opacity:.28;animation-delay:.08s"></div>
  <div class="ring" style="width:196px;height:196px;opacity:.15;animation-delay:.16s"></div>
  <div class="ring" style="width:280px;height:280px;opacity:.07;animation-delay:.24s"></div>
  <div class="logo">${styledLogoHTML('logo-mark')}</div>
  <div class="hero-title">${headline}</div>
  <div class="hero-sub">${sub}</div>
</div>
<div class="body" id="body">${slides}</div>
<div class="footer">
  <button class="secondary" id="back">${backLbl}</button>
  <div class="dots">${dots}</div>
  <button class="primary" id="next">${nextLbl}</button>
</div>
<script>
(function(){
  var slides=[].slice.call(document.querySelectorAll('.slide'));
  var dots=[].slice.call(document.querySelectorAll('.dot'));
  var body=document.getElementById('body'), back=document.getElementById('back'), next=document.getElementById('next');
  var total=slides.length, idx=-1;
  function show(i){
    i=Math.max(0,Math.min(total-1,i));
    if(i===idx) return;
    body.style.setProperty('--dx',(i<idx?-16:16)+'px');
    idx=i;
    slides.forEach(function(s,j){s.hidden=j!==idx;});
    dots.forEach(function(d,j){ if(j===idx) d.setAttribute('aria-current','true'); else d.removeAttribute('aria-current'); });
    body.scrollTop=0;
    back.style.visibility=idx===0?'hidden':'visible';
    next.textContent=idx>=total-1?${JSON.stringify(doneLbl)}:${JSON.stringify(nextLbl)};
  }
  function advance(){ if(idx>=total-1) window.whatsNewAPI.close(); else show(idx+1); }
  dots.forEach(function(d,j){d.addEventListener('click',function(){show(j);});});
  back.addEventListener('click',function(){show(idx-1);});
  next.addEventListener('click',advance);
  document.querySelectorAll('.slide-btn').forEach(function(b){b.addEventListener('click',function(){window.whatsNewAPI.openLink(b.dataset.action);});});
  document.addEventListener('keydown',function(e){
    var a=document.activeElement;
    if(e.key==='ArrowRight'){show(idx+1);}
    else if(e.key==='ArrowLeft'){show(idx-1);}
    else if(e.key==='Escape'){window.whatsNewAPI.close();}
    // Auf einem fokussierten Knopf loest Enter schon selbst einen Klick aus.
    else if(e.key==='Enter'&&!(a&&a.tagName==='BUTTON')){advance();}
  });
  document.getElementById('cd-titlebar-close').addEventListener('click',function(){window.whatsNewAPI.close();});
  if(total<=1) document.querySelector('.dots').style.visibility='hidden';
  show(0);
})();
</script>
</body></html>`;
}

function openWhatsNewWindow() {
  if (whatsNewWindow && !whatsNewWindow.isDestroyed()) return whatsNewWindow.focus();
  whatsNewWindow = openSubWindow(700, 720, t('Was ist neu', 'What\u2019s new', 'Nouveautés', 'Novità'), 'preload-whatsnew.js', getWhatsNewHTML);
  whatsNewWindow.on('closed', () => { whatsNewWindow = null; });
}

// About / Info-Fenster

function getAboutHTML() {
  const th = theme();
  const ac = accent();
  const glow = ac.neonFrom || ac.from;
  const glow2 = ac.neonTo || ac.to;
  const i18n = {
    tagline: t('Inoffizielle Desktop-App für claude.ai unter Linux', 'Unofficial desktop app for claude.ai on Linux', 'Application de bureau non officielle pour claude.ai sous Linux', 'App desktop non ufficiale per claude.ai su Linux'),
    aboutText: t(
      'Bringt claude.ai als eigene App auf Linux, mit Tabs, Tray, Quick-Prompt, Spracheingabe und mehr. Open Source unter MIT-Lizenz.',
      'Brings claude.ai to Linux as its own app, with tabs, tray, quick prompt, voice input and more. Open source under the MIT licence.',
      'Amène claude.ai sur Linux comme application à part entière, avec onglets, zone de notification, Quick-Prompt, saisie vocale et plus encore. Open source sous licence MIT.',
      'Porta claude.ai su Linux come app a sé, con schede, area di notifica, Quick-Prompt, input vocale e altro. Open source con licenza MIT.'
    ),
    repo: t('Quellcode und Fehlerberichte', 'Source code and issues', 'Code source et tickets', 'Codice sorgente e segnalazioni'),
    kofi: t('App unterstützen', 'Support the app', 'Soutenir l’app', 'Sostieni l’app'),
    kofiSub: t('Freiwillig über Ko-fi', 'Optional, through Ko-fi', 'Facultatif, via Ko-fi', 'Facoltativo, tramite Ko-fi'),
    support: t('Anthropic-Support', 'Anthropic Support', 'Support Anthropic', 'Supporto Anthropic'),
    supportSub: t('Account, Login, Abo und Bezahlung', 'Account, login, subscription and billing', 'Compte, connexion, abonnement et paiement', 'Account, accesso, abbonamento e pagamento'),
    legal: t(
      'Nicht mit Anthropic verbunden. „Claude“ und das Claude-Logo sind Marken von Anthropic PBC.',
      'Not affiliated with Anthropic. “Claude” and the Claude logo are trademarks of Anthropic PBC.',
      'Non affilié à Anthropic. « Claude » et le logo Claude sont des marques d’Anthropic PBC.',
      'Non affiliata ad Anthropic. «Claude» e il logo Claude sono marchi di Anthropic PBC.'
    ),
    btnWhatsNew: t('Was ist neu', 'What’s new', 'Nouveautés', 'Novità'),
    btnClose: t('Schließen', 'Close', 'Fermer', 'Chiudi')
  };
  const row = (href, ico, title, sub) => `<a class="row" data-href="${href}"><span class="ico">${ico}</span><span class="rt"><span class="rt-t">${title}</span><span class="rt-s">${sub}</span></span><span class="ext">${uiIcon('external', 15)}</span></a>`;
  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;background:${th.bg};color:${th.textActive};font-family:system-ui,-apple-system,sans-serif;font-size:13.5px;user-select:none}
body{display:flex;flex-direction:column;overflow:hidden}
/* Kopf wie im What's-New-Fenster: Logo im Kreis, Ringe wachsen beim Oeffnen einmal auf. */
.hero{position:relative;flex-shrink:0;overflow:hidden;padding:26px 28px 20px;text-align:center;border-bottom:1px solid ${th.border};
  background:radial-gradient(110% 100% at 50% 0%,color-mix(in srgb,${glow} 30%,transparent),color-mix(in srgb,${glow2} 8%,transparent) 55%,transparent 80%)}
.ring{position:absolute;left:50%;top:68px;border-radius:50%;border:1px solid ${glow};transform:translate(-50%,-50%);animation:abRing 1s cubic-bezier(.22,1,.36,1) both}
@keyframes abRing{from{opacity:0;transform:translate(-50%,-50%) scale(.55)}}
.logo{position:relative;width:84px;height:84px;margin:0 auto 14px;border-radius:50%;display:flex;align-items:center;justify-content:center;
  background:${th.bg};border:1px solid color-mix(in srgb,${glow} 50%,transparent);animation:abLogo .6s cubic-bezier(.34,1.56,.64,1) both}
@keyframes abLogo{from{opacity:0;transform:scale(.7)}}
.logo-mark{width:60px;height:60px}
.name{position:relative;font-size:21px;font-weight:600;letter-spacing:-.3px}
.ver{position:relative;display:inline-block;margin-top:8px;padding:3px 10px;border-radius:999px;font-size:11.5px;
  background:color-mix(in srgb,${glow} 12%,transparent);border:1px solid color-mix(in srgb,${glow} 30%,transparent)}
.tag{position:relative;font-size:12.5px;color:${th.text};margin-top:8px}
.body{flex:1;padding:16px 24px 10px;overflow-y:auto}
.body::-webkit-scrollbar{width:8px}
.body::-webkit-scrollbar-thumb{background:${th.border};border-radius:4px}
.about{font-size:12.5px;line-height:1.55;color:${th.text};margin-bottom:14px}
.group{background:${th.bgHover};border:1px solid ${th.border};border-radius:10px;overflow:hidden;margin-bottom:12px}
.row{display:flex;align-items:center;gap:12px;padding:9px 12px;color:${th.textActive};text-decoration:none;cursor:pointer;transition:background .12s}
.row + .row{border-top:1px solid ${th.border}}
.row:hover{background:${th.bgActive}}
.row:focus-visible{outline:2px solid ${ac.from};outline-offset:-2px}
.ico{flex:0 0 auto;width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:${th.bg};border:1px solid ${th.border};color:${ac.from}}
.rt{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.rt-t{font-weight:500}
.rt-s{font-size:11.5px;color:${th.text}}
.ext{color:${th.text};display:flex}
.legal{font-size:11px;line-height:1.5;color:${th.text}}
.footer{padding:12px 24px 16px;display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid ${th.border}}
button{background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff;border:none;padding:8px 18px;border-radius:7px;cursor:pointer;font-size:12.5px;font-weight:600;font-family:inherit;transition:filter .15s ease}
button.secondary{background:${th.bgHover};color:${th.textActive};border:1px solid ${th.border}}
button:hover{filter:brightness(1.08)}
button:focus-visible{outline:2px solid ${ac.from};outline-offset:2px}
${REDUCED_MOTION_CSS}
${customTitlebarCSS()}
</style></head><body>
${customTitlebarHTML(t('Über Desktop for Claude', 'About Desktop for Claude', 'À propos de Desktop for Claude', 'Informazioni su Desktop for Claude'))}
<div class="hero">
  <div class="ring" style="width:120px;height:120px;opacity:.28;animation-delay:.08s"></div>
  <div class="ring" style="width:180px;height:180px;opacity:.14;animation-delay:.16s"></div>
  <div class="ring" style="width:260px;height:260px;opacity:.06;animation-delay:.24s"></div>
  <div class="logo">${styledLogoHTML('logo-mark')}</div>
  <div class="name">Desktop for Claude</div>
  <div class="ver">${t('Version ', 'Version ', 'Version ', 'Versione ')}${version}</div>
  <div class="tag">${i18n.tagline}</div>
</div>
<div class="body">
  <div class="about">${i18n.aboutText}</div>
  <div class="group">
    ${row('https://github.com/simonlinuxcraft/claude-ai-desktop-app', uiIcon('github', 16), i18n.repo, 'github.com/simonlinuxcraft/claude-ai-desktop-app')}
    ${row(SUPPORT_URL, uiIcon('heart', 16), i18n.kofi, i18n.kofiSub)}
    ${row('https://support.anthropic.com', uiIcon('lifebuoy', 16), i18n.support, i18n.supportSub)}
  </div>
  <div class="legal">${i18n.legal}</div>
</div>
<div class="footer">
  <button class="secondary" id="whatsnew-btn">${i18n.btnWhatsNew}</button>
  <button id="close">${i18n.btnClose}</button>
</div>
<script>
const api = window.aboutAPI;
document.getElementById('close').addEventListener('click', () => api.close());
document.getElementById('cd-titlebar-close').addEventListener('click', () => api.close());
document.getElementById('whatsnew-btn').addEventListener('click', () => api.openWhatsNew());
document.querySelectorAll('a[data-href]').forEach(a => {
  a.tabIndex = 0;
  const open = (e) => { e.preventDefault(); api.openExternal(a.dataset.href); };
  a.addEventListener('click', open);
  a.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') api.close(); });
</script>
</body></html>`;
}

function openAboutWindow() {
  if (aboutWindow && !aboutWindow.isDestroyed()) return aboutWindow.focus();
  aboutWindow = openSubWindow(560, 610, t('Über Desktop for Claude', 'About Desktop for Claude', 'À propos de Desktop for Claude', 'Informazioni su Desktop for Claude'), 'preload-about.js', getAboutHTML);
  aboutWindow.on('closed', () => { aboutWindow = null; });
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) return settingsWindow.focus();
  settingsWindow = openSubWindow(820, 780, t('Desktop for Claude - Einstellungen', 'Desktop for Claude - Settings', 'Desktop for Claude - Paramètres', 'Desktop for Claude - Impostazioni'), 'preload-settings.js', getSettingsHTML);
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

// Design-Fenster (Farbthema + Stil)

// Wie die Seite im jeweiligen Modus wirklich aussieht. Die Chrome-Farben kommen aus THEME,
// hier stehen nur die Flaechen der claude.ai-Seite, damit die Vorschau nicht nur die
// Fensterleiste zeigt. dark und light entsprechen claude.ais eigener Palette bzw. dem
// Invert-Ergebnis, oled und midnight unseren Overrides in theme-static.js.
const PREVIEW_SURFACE = {
  dark:     { page: '#262624', card: '#30302e' },
  light:    { page: '#faf9f7', card: '#ffffff' },
  oled:     { page: '#050306', card: '#120f12' },
  midnight: { page: '#070c18', card: '#0d1526' },
  matrix:   { page: '#040806', card: '#0b1610' }
};

function getDesignHTML() {
  const th = theme();
  const ac = accent();
  // Themes ohne eigenen Akzent zeigen in der Vorschau den Ton des gewaehlten Stils. NICHT
  // accent(): das liefert im Mitternachtsblau-Modus dessen Blau und faerbte alle vier Karten.
  const styleAccent = ACCENT[designStyle];
  const mode = themeMode;
  const i18n = {
    secTheme: t('Farbthema', 'Colour theme', 'Thème de couleur', 'Tema colore'),
    secStyle: t('Stil', 'Style', 'Style', 'Stile'),
    styleNote: t(
      'Der Stil setzt die Akzentfarbe und passt zu jedem Farbthema. Classic lässt den Rand ums Eingabefeld weg.',
      'The style sets the accent colour and works with every colour theme. Classic leaves out the border around the input field.',
      'Le style définit la couleur d’accent et se combine avec chaque thème. Classic omet la bordure autour du champ de saisie.',
      'Lo stile imposta il colore d’accento e si combina con ogni tema. Classic omette il bordo attorno al campo di inserimento.'
    ),
    secMore: t('Weitere Optionen', 'More options', 'Autres options', 'Altre opzioni'),
    rainLabel: t('Zeichenregen', 'Character rain', 'Pluie de caractères', 'Pioggia di caratteri'),
    rainHint: t(
      'Nur im Matrix-Thema. Der Regen springt zeilenweise und braucht kaum Rechenleistung.',
      'Matrix theme only. The rain steps line by line and needs very little processing power.',
      'Thème Matrix uniquement. La pluie avance ligne par ligne et demande très peu de ressources.',
      'Solo nel tema Matrix. La pioggia avanza riga per riga e richiede pochissime risorse.'
    ),
    trayLabel: t('Monochromes Tray-Symbol', 'Monochrome tray icon', 'Icône de notification monochrome', 'Icona di notifica monocromatica'),
    trayHint: t('Weiß wie die Systemsymbole in der Leiste.', 'White like the system icons in the panel.', 'Blanche comme les icônes système du panneau.', 'Bianca come le icone di sistema nel pannello.'),
    cornersLabel: t('Runde Fensterecken', 'Rounded window corners', 'Coins de fenêtre arrondis', 'Angoli delle finestre arrotondati'),
    cornersHint: t('Experimentell. Wird beim nächsten Start der App übernommen.', 'Experimental. Takes effect the next time the app starts.', 'Expérimental. Pris en compte au prochain démarrage de l’app.', 'Sperimentale. Viene applicato al prossimo avvio dell’app.'),
    close: t('Schließen', 'Close', 'Fermer', 'Chiudi')
  };
  const THEME_LABELS = {
    dark: {
      name: t('Dunkel', 'Dark', 'Sombre', 'Scuro'),
      hint: t('claude.ais eigenes Dunkelgrau.', 'claude.ai’s own dark grey.', 'Le gris sombre d’origine de claude.ai.', 'Il grigio scuro originale di claude.ai.')
    },
    light: {
      name: t('Hell', 'White', 'Clair', 'Chiaro'),
      hint: t('Helle Oberfläche, warmes Papierweiß.', 'Light surface, warm paper white.', 'Surface claire, blanc papier chaud.', 'Superficie chiara, bianco carta caldo.')
    },
    oled: {
      name: 'OLED',
      hint: t('Tiefes Schwarz mit Sternenfeld, spart Strom auf OLED.', 'Deep black with a starfield, saves power on OLED.', 'Noir profond avec champ d’étoiles, économise la batterie sur OLED.', 'Nero profondo con campo di stelle, risparmia energia su OLED.')
    },
    midnight: {
      name: t('Mitternachtsblau', 'Midnight Blue', 'Bleu nuit', 'Blu notte'),
      hint: t('Tiefblau mit Neon-Akzent.', 'Deep blue with a neon accent.', 'Bleu profond avec accent néon.', 'Blu profondo con accento neon.')
    },
    matrix: {
      name: 'Matrix',
      hint: t('Zeichenregen auf fast Schwarz.', 'Character rain on near black.', 'Pluie de caractères sur noir profond.', 'Pioggia di caratteri su quasi nero.')
    }
  };
  const STYLE_LABELS = {
    modern: { name: 'Modern', hint: t('Warmes Orange.', 'Warm orange.', 'Orange chaud.', 'Arancione caldo.') },
    classic: { name: 'Classic', hint: t('Anthropics Original-Ton, eigenes Icon.', 'Anthropic’s original tone, its own icon.', 'Le ton d’origine d’Anthropic, icône propre.', 'Il tono originale di Anthropic, icona propria.') },
    neon: { name: 'Neon', hint: t('Blau, auch in den anderen Themes.', 'Blue, in the other themes too.', 'Bleu, aussi dans les autres thèmes.', 'Blu, anche negli altri temi.') },
    matrix: { name: 'Matrix', hint: t('Smaragdgrün, am stärksten auf OLED.', 'Emerald green, strongest on OLED.', 'Vert émeraude, plus intense en OLED.', 'Verde smeraldo, più intenso su OLED.') }
  };
  const tick = '<svg class="tick" viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 5" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const card = (m) => {
    const p = THEME[m], s = PREVIEW_SURFACE[m], a = styleAccent;
    const vars = [
      `--p:${s.page}`, `--s:${s.card}`, `--bar:${p.bg}`, `--bara:${p.bgActive}`,
      `--l:${p.border}`, `--tt:${p.text}`, `--ta:${p.textActive}`,
      `--cf:${a.neonFrom || a.from}`, `--ct:${a.neonTo || a.to}`
    ].join(';');
    const chrome = JSON.stringify({ bg: p.bg, bgHover: p.bgHover, bgActive: p.bgActive, text: p.text, textActive: p.textActive, border: p.border, frameHi: p.frameHi, frameLo: p.frameLo, from: a.from, to: a.to });
    return `<button class="card" data-mode="${m}" data-chrome='${chrome}' aria-pressed="${m === mode}" title="${escapeHtml(THEME_LABELS[m].hint)}">
  <span class="prev" style="${vars}">
    <span class="prev-bar"><i class="tab"></i><i class="tab dim"></i></span>
    <span class="prev-body">
      <span class="prev-side"><i></i><i></i><i></i></span>
      <span class="prev-main"><i class="ln w1"></i><i class="ln w2"></i><i class="ln w3"></i><span class="prev-comp"></span></span>
    </span>
  </span>
  <span class="card-name">${THEME_LABELS[m].name}${tick}</span>
</button>`;
  };

  const styleCard = (key) => {
    const a = ACCENT[key];
    return `<button class="card" data-design="${key}" data-from="${a.from}" data-to="${a.to}" data-cf="${a.neonFrom || a.from}" data-ct="${a.neonTo || a.to}" aria-pressed="${key === designStyle}" title="${escapeHtml(STYLE_LABELS[key].hint)}">
  <span class="bar" style="background:linear-gradient(135deg,${a.neonFrom || a.from},${a.neonTo || a.to})"></span>
  <span class="card-name">${STYLE_LABELS[key].name}${tick}</span>
</button>`;
  };

  // Die GNOME-Leiste ist schwarz, darum zeigt die Kachel das Tray-Symbol auf Schwarz.
  const trayImg = (mono) => {
    try { return nativeImage.createFromPath(trayIcon(mono)).resize({ width: 32 }).toDataURL(); } catch { return ''; }
  };
  const tray = { color: trayImg(false), mono: trayImg(true) };
  const row = (id, ico, label, hint, on) => `<label class="item"><span class="ico${id === 'tray' ? ' tray-ico' : ''}">${ico}</span><span class="txt"><span class="ttl">${label}</span><span class="desc">${hint}</span></span><input type="checkbox" class="switch" id="${id}"${on ? ' checked' : ''}></label>`;

  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--ta);font-family:system-ui,-apple-system,sans-serif;font-size:13.5px;
  user-select:none;display:flex;flex-direction:column;
  transition:background-color .2s ease,color .2s ease}
:root{--bg:${th.bg};--bgh:${th.bgHover};--bga:${th.bgActive};--tt:${th.text};--ta:${th.textActive};
  --bd:${th.border};--fhi:${th.frameHi};--flo:${th.frameLo};--ac-from:${ac.from};--ac-to:${ac.to}}
.scroll{flex:1;overflow-y:auto;padding:16px 22px 6px}
.scroll::-webkit-scrollbar{width:8px}
.scroll::-webkit-scrollbar-thumb{background:var(--bd);border-radius:4px}
.section{margin-bottom:18px}
.section h2{font-size:13px;font-weight:600;color:var(--ta);margin:0 0 10px;display:flex;align-items:center;gap:7px}
.section h2 .ui-ico{color:var(--ac-from);flex:0 0 auto}
.grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}
.grid-style{grid-template-columns:repeat(4,minmax(0,1fr))}
.card{font-family:inherit;text-align:left;cursor:pointer;padding:7px;border-radius:10px;min-width:0;
  background:var(--bgh);border:1.5px solid var(--bd);color:var(--ta);display:flex;flex-direction:column;gap:7px;
  transition:border-color .15s ease,background .15s ease}
.card:hover{background:var(--bga)}
.card[aria-pressed="true"]{border-color:var(--ac-from)}
.card:focus-visible,.switch:focus-visible{outline:2px solid var(--ac-from);outline-offset:2px}
.card-name{display:flex;align-items:center;gap:5px;font-weight:600;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tick{width:13px;height:13px;flex:0 0 auto;color:var(--ac-from);opacity:0}
[aria-pressed="true"] .tick{opacity:1}
/* Vorschau: Fensterleiste, Seitenleiste, Textzeilen und Eingabefeld in den echten Farben */
.prev{display:block;border-radius:6px;overflow:hidden;border:1px solid var(--l);background:var(--p);height:72px}
.prev-bar{display:flex;gap:3px;align-items:center;height:13px;padding:0 4px;background:var(--bar);border-bottom:1px solid var(--l)}
.prev-bar .tab{width:22px;height:7px;border-radius:2px;background:var(--bara);display:block}
.prev-bar .tab.dim{background:var(--l)}
.prev-body{display:flex;height:calc(100% - 13px)}
.prev-side{width:22px;flex:0 0 22px;padding:5px 3px;background:var(--bar);border-right:1px solid var(--l);display:flex;flex-direction:column;gap:4px}
.prev-side i{height:4px;border-radius:2px;background:var(--tt);opacity:.45;display:block}
.prev-main{flex:1;padding:6px 6px 0;display:flex;flex-direction:column;gap:4px}
.prev-main .ln{height:4px;border-radius:2px;background:var(--ta);opacity:.55;display:block}
.prev-main .w1{width:70%}.prev-main .w2{width:88%}.prev-main .w3{width:52%}
.prev-comp{margin-top:auto;margin-bottom:6px;height:17px;border-radius:5px;background:var(--s);
  border:1.5px solid transparent;background-image:linear-gradient(var(--s),var(--s)),linear-gradient(135deg,var(--cf),var(--ct));
  background-origin:border-box;background-clip:padding-box,border-box;display:block}
[data-style="classic"] .prev-comp{background-image:none;border-color:var(--l)}
.bar{display:block;height:24px;border-radius:6px}
.note{color:var(--tt);font-size:11.5px;line-height:1.5;margin-top:9px}
/* Gruppierte Liste mit Schaltern wie im Einstellungsfenster */
.group{background:var(--bgh);border:1px solid var(--bd);border-radius:10px;overflow:hidden}
.item{display:flex;align-items:center;gap:14px;padding:11px 14px;cursor:pointer}
.item + .item{border-top:1px solid var(--bd)}
.ico{flex:0 0 auto;width:32px;height:32px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:var(--bg);border:1px solid var(--bd);color:var(--ac-from)}
.tray-ico{background:#000}
.tray-ico img{width:18px;height:18px}
.txt{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.ttl{font-weight:500;line-height:1.3}
.desc{color:var(--tt);font-size:12px;line-height:1.45}
.switch{appearance:none;-webkit-appearance:none;flex:0 0 auto;width:38px;height:22px;margin:0;border-radius:11px;background:var(--bd);position:relative;cursor:pointer;transition:background .15s ease}
.switch::after{content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--tt);transition:transform .15s ease,background .15s ease}
.switch:checked{background:linear-gradient(135deg,var(--ac-from),var(--ac-to))}
.switch:checked::after{transform:translateX(16px);background:#fff}
.actions{padding:12px 22px;border-top:1px solid var(--bd);display:flex;justify-content:flex-end}
button.done{background:linear-gradient(135deg,var(--ac-from),var(--ac-to));color:#fff;border:none;
  padding:7px 14px;border-radius:6px;cursor:pointer;font-size:12.5px;font-weight:500;font-family:inherit}
button.done:hover{filter:brightness(1.08)}
${REDUCED_MOTION_CSS}
${customTitlebarCSS()}
/* customTitlebarCSS backt die Farben beim Oeffnen ein. Hier auf die Variablen umbiegen,
   sonst bleibt die Titelleiste beim Wechsel im alten Theme stehen. */
body{border:${WINDOW_BORDER}px solid var(--flo);border-image:linear-gradient(180deg,var(--fhi),var(--flo)) ${WINDOW_BORDER}}
${roundFrameCSS('var(--fhi)', 'var(--flo)')}
.cd-titlebar,.cd-titlebar-title,.cd-titlebar-btn{color:var(--ta)}
.cd-titlebar-btn:hover{background:var(--bgh)}
</style></head><body data-style="${designStyle}">
${customTitlebarHTML('Desktop for Claude - ' + t('App-Theme', 'App Theme', 'Thème de l’app', 'Tema dell’app'))}
<div class="scroll">
  <div class="section">
    <h2>${uiIcon('theme', 15)}${i18n.secTheme}</h2>
    <div class="grid">${THEME_MODES.map(card).join('')}</div>
  </div>
  <div class="section">
    <h2>${uiIcon('palette', 15)}${i18n.secStyle}</h2>
    <div class="grid grid-style">${['modern', 'classic', 'neon', 'matrix'].map(styleCard).join('')}</div>
    <div class="note">${i18n.styleNote}</div>
  </div>
  <div class="section">
    <h2>${uiIcon('cog', 15)}${i18n.secMore}</h2>
    <div class="group">
      ${row('rain', uiIcon('rain', 17), i18n.rainLabel, i18n.rainHint, matrixRain)}
      ${row('tray', `<img id="tray-img" src="${trayMono ? tray.mono : tray.color}" alt="">`, i18n.trayLabel, i18n.trayHint, trayMono)}
      ${row('corners', uiIcon('corner', 17), i18n.cornersLabel, i18n.cornersHint, roundedCorners)}
    </div>
  </div>
</div>
<div class="actions"><button class="done" id="done">${i18n.close}</button></div>
<script>
const r=document.documentElement.style;
const TRAY=${JSON.stringify(tray)};
function pick(list,el){for(const b of list)b.setAttribute('aria-pressed',String(b===el));}
const cards=[...document.querySelectorAll('[data-mode]')];
const styles=[...document.querySelectorAll('[data-design]')];
document.getElementById('rain').addEventListener('change',e=>window.designAPI.setMatrixRain(e.target.checked));
document.getElementById('corners').addEventListener('change',e=>window.designAPI.setRoundedCorners(e.target.checked));
document.getElementById('tray').addEventListener('change',e=>{
  document.getElementById('tray-img').src=e.target.checked?TRAY.mono:TRAY.color;
  window.designAPI.setTrayMono(e.target.checked);
});
// Das Fenster faerbt sich selbst sofort um, statt bis zum naechsten Oeffnen im alten
// Theme zu bleiben. Die Werte liegen schon in der Karte, es geht kein IPC-Roundtrip weg.
function applyChrome(c){
  r.setProperty('--bg',c.bg);r.setProperty('--bgh',c.bgHover);r.setProperty('--bga',c.bgActive);
  r.setProperty('--tt',c.text);r.setProperty('--ta',c.textActive);r.setProperty('--bd',c.border);
  r.setProperty('--fhi',c.frameHi);r.setProperty('--flo',c.frameLo);
  r.setProperty('--ac-from',c.from);r.setProperty('--ac-to',c.to);
}
for(const b of cards)b.addEventListener('click',()=>{
  pick(cards,b);
  applyChrome(JSON.parse(b.dataset.chrome));
  window.designAPI.setMode(b.dataset.mode);
});
for(const b of styles)b.addEventListener('click',()=>{
  if(b.getAttribute('aria-pressed')==='true')return;
  pick(styles,b);
  // Vorschau nachziehen: der Stil setzt den Akzent in jedem Farbthema.
  // --cf/--ct ist der Deko-Rand des Composers und nimmt das hellere Paar, --ac-*/chrome
  // liegt unter weissem Text und nimmt das kontrastfeste. Gleiche Trennung wie in card().
  const f=b.dataset.from,tc=b.dataset.to;
  for(const c of cards){
    const pv=c.querySelector('.prev');
    pv.style.setProperty('--cf',b.dataset.cf);pv.style.setProperty('--ct',b.dataset.ct);
    const ch=JSON.parse(c.dataset.chrome);ch.from=f;ch.to=tc;c.dataset.chrome=JSON.stringify(ch);
  }
  r.setProperty('--ac-from',f);r.setProperty('--ac-to',tc);
  document.body.dataset.style=b.dataset.design;
  window.designAPI.setDesign(b.dataset.design);
});
document.getElementById('done').addEventListener('click',()=>window.designAPI.close());
document.getElementById('cd-titlebar-close').addEventListener('click',()=>window.designAPI.close());
document.addEventListener('keydown',e=>{if(e.key==='Escape')window.designAPI.close();});
</script></body></html>`;
}

function openDesignWindow() {
  if (designWindow && !designWindow.isDestroyed()) return designWindow.focus();
  designWindow = openSubWindow(720, 660, 'Desktop for Claude - ' + t('App-Theme', 'App Theme', 'Thème de l’app', 'Tema dell’app'), 'preload-design.js', getDesignHTML);
  designWindow.on('closed', () => { designWindow = null; });
}

// Fester Hinweis auf Anthropics eigene Linux-App. Absichtlich nur der Link und keine
// apt-Befehle: Repo-Pfad, Key-Fingerprint und Distro-Liste stehen in ihrer Doku und
// koennen sich aendern, hardkodierte Befehle wuerden veralten und Support kosten.
const OFFICIAL_APP_DOCS = 'https://code.claude.com/docs/en/desktop-linux';

async function showOfficialAppInfo() {
  if (!officialAppSeen) {
    officialAppSeen = true;
    saveWindowState();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.executeJavaScript("document.getElementById('official-app').classList.add('seen')").catch(() => {});
  }
  const res = await showCustomMessageBox({
    title: t('Offizielle Claude-App', 'Official Claude app', 'Application Claude officielle', 'App Claude ufficiale'),
    width: 440,
    height: 558,
    cancelId: 1,
    html: getOfficialAppHTML
  });
  if (res.response === 0) openExternalSafe(OFFICIAL_APP_DOCS);
}

// Gemeinsames Geruest von Official-App- und Support-Dialog: Kreis-Symbol, Pillen, zwei Knoepfe.
const CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
function cardDialogCSS() {
  const th = theme();
  const ac = accent();
  return `${sharedDialogCSS()}
  body { overflow: hidden; }
  .badge { width: 60px; height: 60px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
    background: linear-gradient(135deg, ${ac.from}, ${ac.to}); color: #fff; box-shadow: 0 6px 20px ${ac.from}55; margin-bottom: 18px; }
  h1 { font-size: 19px; font-weight: 600; margin: 0 0 10px; letter-spacing: -.2px; }
  .pill { display: inline-flex; align-items: center; gap: 5px; padding: 5px 11px; border-radius: 999px; font-size: 12px;
    background: ${th.bgHover}; border: 1px solid ${th.border}; color: ${th.textActive}; }
  .pill svg { color: ${ac.from}; }
  .btn { width: 100%; padding: 10px 16px; font-size: 13.5px; border-radius: 8px; }
  .btn.primary { display: flex; align-items: center; justify-content: center; gap: 8px; }
  .btn.ghost { background: transparent; border-color: transparent; color: ${th.text}; }
  .btn.ghost:hover { background: ${th.bgHover}; color: ${th.textActive}; }`;
}
function cardDialogScript(channel) {
  return `<script>
(function(){
  const channel = ${JSON.stringify(channel)};
  const respond = (i) => { try { window.msgboxAPI.respond(channel, i); } catch (e) {} };
  document.querySelectorAll('.btn').forEach(b => b.addEventListener('click', () => respond(parseInt(b.dataset.idx, 10))));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); respond(1); } });
  document.getElementById('cd-titlebar-close').addEventListener('click', () => respond(1));
  setTimeout(() => document.querySelector('.btn.primary').focus(), 50);
})();
</script>`;
}

function getOfficialAppHTML(channel) {
  const th = theme();
  const pills = ['Ubuntu 22.04+', 'Debian 12+', 'amd64 / arm64'].map(p => `<span class="pill">${CHECK_SVG}${escapeHtml(p)}</span>`).join('');
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<title>${escapeHtml(t('Offizielle Claude-App', 'Official Claude app', 'Application Claude officielle', 'App Claude ufficiale'))}</title>
<style>
  ${cardDialogCSS()}
  .wrap { flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; text-align: center; padding: 28px 32px 22px; }
  .lead { color: ${th.text}; font-size: 13.5px; line-height: 1.55; margin: 0 0 16px; }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; margin-bottom: 16px; }
  .card { width: 100%; text-align: left; background: ${th.bgHover}; border: 1px solid ${th.border}; border-radius: 10px;
    padding: 10px 13px; font-size: 12.5px; line-height: 1.5; color: ${th.text}; }
  .card b { color: ${th.textActive}; font-weight: 600; }
  .actions { margin-top: auto; width: 100%; display: flex; flex-direction: column; gap: 8px; padding-top: 18px; }
  .note { color: ${th.text}; font-size: 11.5px; opacity: .8; margin-top: 12px; line-height: 1.45; }
</style>
</head>
<body>
${customTitlebarHTML(escapeHtml(t('Offizielle Claude-App', 'Official Claude app', 'Application Claude officielle', 'App Claude ufficiale')))}
<div class="wrap">
  <div class="badge"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg></div>
  <h1>${escapeHtml(t('Die offizielle Claude-App für Linux', 'The official Claude app for Linux', 'L’application Claude officielle pour Linux', 'L’app Claude ufficiale per Linux'))}</h1>
  <p class="lead">${escapeHtml(t(
    'Anthropic bietet seit dem 30. Juni 2026 eine eigene Claude-App für Linux an. Enthalten sind Chat, Cowork und Claude Code mit Terminal und Editor.',
    'Anthropic has shipped its own Claude app for Linux since 30 June 2026. It includes Chat, Cowork and Claude Code with a terminal and editor.',
    'Anthropic propose sa propre application Claude pour Linux depuis le 30 juin 2026. Elle inclut Chat, Cowork et Claude Code avec terminal et éditeur.',
    'Dal 30 giugno 2026 Anthropic distribuisce una propria app Claude per Linux. Include Chat, Cowork e Claude Code con terminale ed editor.'
  ))}</p>
  <div class="pills">${pills}</div>
  <div class="card">${escapeHtml(t(
    'Diese App hier ist nicht von Anthropic und wird nicht eingestellt. Updates und Fehlerbehebungen kommen weiter, neue Funktionen seltener als bisher.',
    'This app is not from Anthropic and is not being discontinued. Updates and fixes keep coming, new features less often than before.',
    'Cette application n’est pas d’Anthropic et n’est pas abandonnée. Les mises à jour et correctifs continuent, les nouvelles fonctions plus rarement qu’avant.',
    'Questa app non è di Anthropic e non viene abbandonata. Aggiornamenti e correzioni continuano, nuove funzioni più raramente di prima.'
  ))}</div>
  <div class="actions">
    <button class="btn primary" data-idx="0">${escapeHtml(t('Anleitung öffnen', 'Open install guide', 'Ouvrir le guide', 'Apri la guida'))}</button>
    <button class="btn ghost" data-idx="1">${escapeHtml(t('Schließen', 'Close', 'Fermer', 'Chiudi'))}</button>
  </div>
  <div class="note">${escapeHtml(t(
    'Installiert wird sie über Anthropics apt-Quelle. Auf Ubuntu 20.04 läuft sie nicht, und ein offizielles Snap gibt es nicht.',
    'It is installed through Anthropic’s apt repository. It does not run on Ubuntu 20.04, and there is no official snap.',
    'Elle s’installe via le dépôt apt d’Anthropic. Elle ne fonctionne pas sous Ubuntu 20.04 et il n’existe pas de snap officiel.',
    'Si installa tramite il repository apt di Anthropic. Su Ubuntu 20.04 non funziona e non esiste uno snap ufficiale.'
  ))}</div>
</div>
${cardDialogScript(channel)}
</body>
</html>`;
}

// Ko-fi statt PayPal-Knopf: _donations ist in Deutschland gemeinnuetzigen Organisationen vorbehalten,
// _xclick sieht aus wie ein Shop. Die Widget-Adresse zeigt nur das Bezahlfeld, ohne Profil und Feed.
const SUPPORT_URL = 'https://ko-fi.com/simonlinuxcraft';
const KOFI_PATH = 'M11.351 2.715c-2.7 0-4.986.025-6.83.26C2.078 3.285 0 5.154 0 8.61c0 3.506.182 6.13 1.585 8.493 1.584 2.701 4.233 4.182 7.662 4.182h.83c4.209 0 6.494-2.234 7.637-4a9.5 9.5 0 0 0 1.091-2.338C21.792 14.688 24 12.22 24 9.208v-.415c0-3.247-2.13-5.507-5.792-5.87-1.558-.156-2.65-.208-6.857-.208m0 1.947c4.208 0 5.09.052 6.571.182 2.624.311 4.13 1.584 4.13 4v.39c0 2.156-1.792 3.844-3.87 3.844h-.935l-.156.649c-.208 1.013-.597 1.818-1.039 2.546-.909 1.428-2.545 3.064-5.922 3.064h-.805c-2.571 0-4.831-.883-6.078-3.195-1.09-2-1.298-4.155-1.298-7.506 0-2.181.857-3.402 3.012-3.714 1.533-.233 3.559-.26 6.39-.26m6.547 2.287c-.416 0-.65.234-.65.546v2.935c0 .311.234.545.65.545 1.324 0 2.051-.754 2.051-2s-.727-2.026-2.052-2.026m-10.39.182c-1.818 0-3.013 1.48-3.013 3.142 0 1.533.858 2.857 1.949 3.897.727.701 1.87 1.429 2.649 1.896a1.47 1.47 0 0 0 1.507 0c.78-.467 1.922-1.195 2.623-1.896 1.117-1.039 1.974-2.364 1.974-3.897 0-1.662-1.247-3.142-3.039-3.142-1.065 0-1.792.545-2.338 1.298-.493-.753-1.246-1.298-2.312-1.298';

async function showSupportInfo() {
  const res = await showCustomMessageBox({
    title: t('App unterstützen', 'Support the app', 'Soutenir l’app', 'Sostieni l’app'),
    width: 420,
    height: 468,
    cancelId: 1,
    html: getSupportHTML
  });
  if (res.response === 0) openExternalSafe(SUPPORT_URL);
}

function getSupportHTML(channel) {
  const th = theme();
  const pills = [
    t('Kostenlos', 'Free', 'Gratuit', 'Gratuita'),
    t('Ohne Werbung', 'No ads', 'Sans publicité', 'Senza pubblicità'),
    t('Alle Funktionen', 'Every feature', 'Toutes les fonctions', 'Tutte le funzioni')
  ].map(p => `<span class="pill">${CHECK_SVG}${escapeHtml(p)}</span>`).join('');
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<title>${escapeHtml(t('App unterstützen', 'Support the app', 'Soutenir l’app', 'Sostieni l’app'))}</title>
<style>
  ${cardDialogCSS()}
  .wrap { flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; text-align: center; padding: 30px 32px 24px; }
  .lead { color: ${th.text}; font-size: 13.5px; line-height: 1.55; margin: 0 0 18px; }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; justify-content: center; margin-bottom: 22px; }
  .actions { margin-top: auto; width: 100%; display: flex; flex-direction: column; gap: 8px; }
  .note { color: ${th.text}; font-size: 11.5px; opacity: .8; margin-top: 12px; }
</style>
</head>
<body>
${customTitlebarHTML(escapeHtml(t('App unterstützen', 'Support the app', 'Soutenir l’app', 'Sostieni l’app')))}
<div class="wrap">
  <div class="badge"><svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/></svg></div>
  <h1>${escapeHtml(t('Desktop for Claude bleibt kostenlos', 'Desktop for Claude stays free', 'Desktop for Claude reste gratuit', 'Desktop for Claude resta gratuito'))}</h1>
  <p class="lead">${escapeHtml(t(
    'Die App entsteht in meiner Freizeit. Wenn sie dir hilft, kannst du die Entwicklungskosten mit einer freiwilligen Zahlung über Ko-fi unterstützen.',
    'I build this app in my spare time. If it helps you, you can support the development costs with a voluntary payment on Ko-fi.',
    'Je développe cette application sur mon temps libre. Si elle vous est utile, vous pouvez soutenir les frais de développement par un paiement volontaire sur Ko-fi.',
    'Sviluppo questa app nel tempo libero. Se ti è utile, puoi sostenere i costi di sviluppo con un pagamento volontario su Ko-fi.'
  ))}</p>
  <div class="pills">${pills}</div>
  <div class="actions">
    <button class="btn primary" data-idx="0"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${KOFI_PATH}"/></svg>${escapeHtml(t('Auf Ko-fi unterstützen', 'Support on Ko-fi', 'Soutenir sur Ko-fi', 'Sostieni su Ko-fi'))}</button>
    <button class="btn ghost" data-idx="1">${escapeHtml(t('Vielleicht später', 'Maybe later', 'Plus tard', 'Forse più tardi'))}</button>
  </div>
  <div class="note">${escapeHtml(t('Freiwillig. An der App ändert sich dadurch nichts.', 'Entirely optional. Nothing about the app changes.', 'Entièrement facultatif. Rien ne change dans l’application.', 'Del tutto facoltativo. Nell’app non cambia nulla.'))}</div>
</div>
${cardDialogScript(channel)}
</body>
</html>`;
}

// Custom App-Menü (HTML-Popup statt OS-nativ)

// Gemeinsames Symbolset fuer Menue und Fenster: 24er-Raster, 2px Linie, runde Enden.
const UI_ICONS = {
    search:  '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    plus:    '<path d="M12 5v14M5 12h14"/>',
    x:       '<path d="M18 6L6 18M6 6l12 12"/>',
    download:'<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
    refresh: '<path d="M3 12a9 9 0 0115-6.7L21 8M21 3v5h-5M21 12a9 9 0 01-15 6.7L3 16M3 21v-5h5"/>',
    palette: '<circle cx="12" cy="12" r="9"/><circle cx="7.5" cy="10.5" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="16.5" cy="10.5" r="1"/><circle cx="14.5" cy="15.5" r="1"/>',
    cog:     '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.6 1.6 0 00-1.8-.3 1.6 1.6 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.6 1.6 0 00-1-1.5 1.6 1.6 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.6 1.6 0 00.3-1.8 1.6 1.6 0 00-1.5-1H3a2 2 0 110-4h.1a1.6 1.6 0 001.5-1 1.6 1.6 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.6 1.6 0 001.8.3h0a1.6 1.6 0 001-1.5V3a2 2 0 114 0v.1a1.6 1.6 0 001 1.5 1.6 1.6 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.6 1.6 0 00-.3 1.8v0a1.6 1.6 0 001.5 1H21a2 2 0 110 4h-.1a1.6 1.6 0 00-1.5 1z"/>',
    bug:     '<rect x="8" y="6" width="8" height="14" rx="4"/><path d="M12 11v9M4 13h4M16 13h4M5 8l3 2M19 8l-3 2M5 19l3-2M19 19l-3-2M10 3.5l.8 2.3M14 3.5l-.8 2.3"/>',
    export:  '<path d="M13 3H7a2 2 0 00-2 2v14a2 2 0 002 2h7"/><path d="M13 3v5h5v3"/><path d="M14 17h7M18 14l3 3-3 3"/>',
    package: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
    shieldReset: '<path d="M12 21s7-3.5 7-9V5.5L12 3 5 5.5V12c0 5.5 7 9 7 9z"/><path d="M14.5 10.2A3 3 0 1012 15"/><path d="M14.8 7.8v2.6h-2.6"/>',
    info:    '<circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v5h1"/>',
    bolt:    '<polyline points="13 2 4 14 12 14 11 22 20 10 12 10 13 2"/>',
    check:   '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>',
    shield:  '<path d="M12 2L4 5v6c0 5 3.5 9.5 8 11 4.5-1.5 8-6 8-11V5l-8-3z"/><path d="M9 12l2 2 4-4"/>',
    power:   '<path d="M18.36 6.64a9 9 0 11-12.73 0M12 2v10"/>',
    heart:   '<path d="M20.84 4.61a5.5 5.5 0 00-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 00-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 000-7.78z"/>',
    tray:    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 14h5l1.5 2.5h5L16 14h5"/>',
    bell:    '<path d="M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 003.4 0"/>',
    mic:     '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0014 0M12 18v3M9 21h6"/>',
    chat:    '<path d="M5 4h14a2 2 0 012 2v9a2 2 0 01-2 2H9l-5 4V6a2 2 0 011-2z"/>',
    clip:    '<rect x="8" y="3" width="8" height="4" rx="1"/><path d="M16 5h2a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V7a2 2 0 012-2h2"/>',
    file:    '<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
    theme:   '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 010 18z" fill="currentColor"/>',
    rain:    '<path d="M7 4v5M12 3v9M17 5v4M7 13v7M12 15v6M17 12v6"/>',
    corner:  '<path d="M4 20v-9a7 7 0 017-7h9"/>',
    terminal:'<path d="M4 17l6-5-6-5M12 19h8"/>',
    mail:    '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
    user:    '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/>',
    chevron: '<path d="M9 6l6 6-6 6"/>',
    warn:    '<path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>',
    error:   '<circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/>',
    external:'<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5"/>',
    zoomIn:  '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6M11 8v6"/>',
    zoomOut: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3M8 11h6"/>',
    lifebuoy:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M15 15l3.4 3.4M9 15l-3.4 3.4M9 9L5.6 5.6M15 9l3.4-3.4"/>',
    github:  '<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 00-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0020 4.77 5.07 5.07 0 0019.91 1S18.73.65 16 2.48a13.38 13.38 0 00-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 005 4.77a5.44 5.44 0 00-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 009 18.13V22"/>'
};
function uiIcon(name, size = 16) {
  return `<svg class="ui-ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${UI_ICONS[name] || ''}</svg>`;
}

function getAppMenuItems() {
  return [
    { type: 'item', action: 'new-tab', label: t('Neuer Tab', 'New Tab', 'Nouvel onglet', 'Nuova scheda'), accel: 'Ctrl+T', icon: 'plus' },
    { type: 'item', action: 'close-tab', label: t('Tab schließen', 'Close Tab', 'Fermer l’onglet', 'Chiudi scheda'), accel: 'Ctrl+W', icon: 'x' },
    { type: 'item', action: 'reopen-tab', label: t('Geschlossenen Tab wiederherstellen', 'Reopen Closed Tab', 'Rouvrir l’onglet fermé', 'Riapri scheda chiusa'), accel: 'Ctrl+Shift+T', icon: 'refresh' },
    { type: 'sep' },
    { type: 'item', action: 'find', label: t('Im Chat suchen', 'Find in Chat', 'Rechercher dans la conversation', 'Cerca nella chat'), accel: 'Ctrl+F', icon: 'search' },
    { type: 'item', action: 'export', label: t('Konversation exportieren', 'Export conversation', 'Exporter la conversation', 'Esporta la conversazione'), accel: 'Ctrl+Shift+E', icon: 'export' },
    { type: 'item', action: 'reload', label: t('Neu laden', 'Reload', 'Recharger', 'Ricarica'), accel: 'Ctrl+R', icon: 'refresh' },
    { type: 'sep' },
    { type: 'item', action: 'zoom-in', label: t('Vergrößern', 'Zoom In', 'Zoom avant', 'Aumenta zoom'), accel: 'Ctrl++', icon: 'zoomIn' },
    { type: 'item', action: 'zoom-out', label: t('Verkleinern', 'Zoom Out', 'Zoom arrière', 'Riduci zoom'), accel: 'Ctrl+-', icon: 'zoomOut' },
    { type: 'item', action: 'zoom-reset', label: t('Zoom zurücksetzen', 'Reset Zoom', 'Réinitialiser le zoom', 'Reimposta zoom'), accel: 'Ctrl+0', icon: 'refresh' },
    { type: 'sep' },
    { type: 'item', action: 'design-open', label: t('App-Theme', 'App Theme', 'Thème de l’app', 'Tema dell’app'), icon: 'palette' },
    { type: 'item', action: 'settings', label: t('App-Einstellungen', 'App Settings', 'Paramètres de l\'application', 'Impostazioni dell\'app'), accel: 'Ctrl+,', icon: 'cog' },
    { type: 'sep' },
    { type: 'item', action: 'check-updates', label: t('Nach Updates suchen', 'Check for Updates', 'Rechercher des mises à jour', 'Controlla aggiornamenti'), icon: 'refresh' },
    { type: 'item', action: 'bug-report', label: bugReportStrings[sysLang].title, icon: 'bug' },
    { type: 'item', action: 'copy-diagnostics', label: t('Diagnose-Info kopieren', 'Copy diagnostics info', 'Copier les infos de diagnostic', 'Copia informazioni di diagnostica'), icon: 'info' },
    { type: 'item', action: 'reset-verification', label: t('claude.ai-Verifizierung zurücksetzen', 'Reset claude.ai verification', 'Réinitialiser la vérification claude.ai', 'Reimposta la verifica claude.ai'), icon: 'shieldReset' },
    { type: 'sep' },
    { type: 'item', action: 'official-app', label: t('Offizielle Claude-App', 'Official Claude app', 'Application Claude officielle', 'App Claude ufficiale'), icon: 'package' },
    { type: 'item', action: 'support', label: t('App unterstützen', 'Support the app', 'Soutenir l’app', 'Sostieni l’app'), icon: 'heart' },
    { type: 'item', action: 'whats-new', label: t('Was ist neu?', 'What’s New', 'Nouveautés', 'Novità'), icon: 'bolt' },
    { type: 'item', action: 'about', label: t('Über Desktop for Claude', 'About Desktop for Claude', 'À propos de Desktop for Claude', 'Informazioni su Desktop for Claude'), icon: 'info' },
    { type: 'sep' },
    { type: 'item', action: 'quit', label: t('Beenden', 'Quit', 'Quitter', 'Esci'), accel: 'Ctrl+Q', icon: 'power' }
  ];
}

function getAppMenuHTML(left, top) {
  const th = theme();
  const ac = accent();
  const dark = themeMode !== 'light';
  const items = getAppMenuItems();
  const ICONS = UI_ICONS;

  const renderItem = (it) => {
    if (it.type === 'sep') return '<div class="sep"></div>';
    const icon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[it.icon] || ''}</svg>`;
    const accel = it.accel ? `<span class="accel">${it.accel}</span>` : '';
    return `<button class="item" data-action="${it.action}"><span class="icon">${icon}</span><span class="label">${it.label}</span>${accel}</button>`;
  };

  return `<!DOCTYPE html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{height:100%;background:transparent;color:${th.textActive};
  font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',system-ui,sans-serif;font-size:13px;
  overflow:hidden;user-select:none}
.card{position:absolute;left:min(${left}px,100vw - 340px);top:${top}px;width:324px;margin:8px;
  max-height:calc(100vh - ${top}px - 16px);overflow-y:auto;scrollbar-width:thin;
  scrollbar-color:${th.border} transparent;
  background:${th.bg};border:1px solid ${th.border};border-radius:10px;
  box-shadow:0 6px 24px ${dark ? 'rgba(0,0,0,.45)' : 'rgba(0,0,0,.18)'},
    0 1px 3px ${dark ? 'rgba(0,0,0,.4)' : 'rgba(0,0,0,.08)'};
  padding:5px}
.head{display:flex;align-items:center;gap:11px;padding:8px 11px 9px;margin:-1px -1px 4px;
  border-bottom:1px solid ${th.border}}
.head .meta{display:flex;flex-direction:column;line-height:1.2;flex:1;min-width:0}
.head .name{font-weight:700;font-size:14px;color:${th.textActive};letter-spacing:.2px}
.head .ver{font-size:11px;color:${th.text};font-family:ui-monospace,Menlo,Consolas,monospace}
.item{display:flex;align-items:center;gap:11px;width:100%;height:30px;padding:0 9px;
  border:none;background:transparent;color:${th.textActive};
  border-radius:6px;cursor:pointer;font:inherit;font-size:13px;
  transition:background .08s ease,color .08s ease}
.item:hover,.item.focused{background:${th.bgHover}}
.item.focused{outline:none}
.item:active{background:${th.bgActive}}
.icon{display:flex;align-items:center;justify-content:center;width:16px;height:16px;color:${th.text};flex-shrink:0}
.icon svg{width:16px;height:16px}
.item:hover .icon,.item.focused .icon{color:${ac.from}}
.label{flex:1;text-align:left;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.accel{color:${th.text};font-size:11.5px;font-weight:500;letter-spacing:.2px;flex-shrink:0;
  font-family:ui-monospace,Menlo,Consolas,monospace}
.item:hover .accel,.item.focused .accel{color:${th.textActive}}
.sep{height:1px;background:${th.border};margin:5px 4px}
${REDUCED_MOTION_CSS}
</style></head><body>
<div class="card" id="card">
  <div class="head">
    <div class="meta">
      <div class="name">Claude</div>
      <div class="ver">v${version}</div>
    </div>
  </div>
  ${items.map(renderItem).join('')}
</div>
<script>
const api = window.appMenuAPI;
const card = document.getElementById('card');
// Alles ausserhalb der Karte ist Hintergrund: Druck darauf schliesst, wie bei nativen Menues.
document.addEventListener('mousedown', (e) => { if (!card.contains(e.target)) api.close(); });
const buttons = Array.from(card.querySelectorAll('.item'));
let focusIdx = -1;

function focusItem(i) {
  buttons.forEach(b => b.classList.remove('focused'));
  if (i >= 0 && i < buttons.length) {
    buttons[i].classList.add('focused');
    focusIdx = i;
  }
}

card.addEventListener('click', (e) => {
  const btn = e.target.closest('.item');
  if (!btn) return;
  api.action(btn.dataset.action);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); api.close(); return; }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    focusItem((focusIdx + 1) % buttons.length);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    focusItem((focusIdx - 1 + buttons.length) % buttons.length);
  } else if (e.key === 'Enter' && focusIdx >= 0) {
    e.preventDefault();
    api.action(buttons[focusIdx].dataset.action);
  }
});

</script>
</body></html>`;
}

// Das App-Menue ist eine transparente View ueber dem ganzen Hauptfenster, kein eigenes
// Fenster. Unter Wayland ignoriert der Compositor die x/y eines Toplevel-Fensters, das
// Menue landete dort irgendwo. Die View deckt auch die Tab-Leiste ab: ein Klick daneben
// trifft die View und schliesst, statt per blur-Timer zu raten.
function closeAppMenu() {
  const view = appMenuView;
  if (!view) return;
  appMenuView = null;
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(view); } catch {}
  // Kommt meist aus einem IPC-Handler dieser View, deshalb erst danach schliessen.
  setImmediate(() => { try { view.webContents.close(); } catch {} });
  focusActiveView();
}

function openAppMenu(rendererX, rendererY) {
  if (appMenuView) { closeAppMenu(); return; }
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;

  const items = getAppMenuItems();
  // Höhe: Header ~52px + Items 30px + Separators 11px + 18px card-padding/border + 16px Abstand
  const itemH = 30, sepH = 11, headerH = 52;
  let designHeight = 18 + 16 + headerH;
  for (const it of items) designHeight += (it.type === 'sep' ? sepH : itemH);
  const cb = mainWindow.getContentBounds();
  const x = Number.isFinite(rendererX) ? Math.round(rendererX) : 0;
  const y = Number.isFinite(rendererY) ? Math.round(rendererY) : TAB_BAR_HEIGHT;
  // Wie die Dialoge mit dem Bildschirm skalieren, aber unter dem Knopf ins Fenster passen.
  // Unter dem Lesbarkeits-Boden scrollt die Karte.
  const { scale } = fitToWorkArea(340, designHeight);
  const s = Math.max(UI_SCALE_FLOOR, Math.min(scale, (cb.height - y) / designHeight));

  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload-appmenu.js'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      spellcheck: false
    }
  });
  appMenuView = view;
  view.setBackgroundColor('#00000000');
  view.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
  // Haengt die Seite, laege eine unsichtbare View ueber dem Fenster und schluckte jeden Klick.
  view.webContents.once('did-fail-load', () => { if (appMenuView === view) closeAppMenu(); });
  view.webContents.once('render-process-gone', () => { if (appMenuView === view) closeAppMenu(); });
  // Zoom erst nach dem Laden setzen (siehe applyUiScale), dann einhaengen: so erscheint
  // das Menue gleich in seiner Groesse.
  view.webContents.once('did-finish-load', () => {
    if (appMenuView !== view || !mainWindow || mainWindow.isDestroyed()) return;
    try { view.webContents.setZoomFactor(s); } catch {}
    mainWindow.contentView.addChildView(view);
    view.webContents.focus();
  });
  view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(getAppMenuHTML(x / s, y / s)));
}

// Custom MessageBox - zentriert über der App statt GTK-nativ

let _msgboxCounter = 0;

function showCustomMessageBox(opts) {
  const id = ++_msgboxCounter;
  const channel = `msgbox-respond-${id}`;
  const type = opts.type || 'info';
  const title = opts.title || 'Claude';
  const message = opts.message || '';
  const detail = opts.detail || '';
  const buttons = (Array.isArray(opts.buttons) && opts.buttons.length) ? opts.buttons : ['OK'];
  const defaultId = typeof opts.defaultId === 'number' ? opts.defaultId : 0;
  const cancelId = typeof opts.cancelId === 'number' ? opts.cancelId : (buttons.length - 1);

  return new Promise((resolve) => {
    let settled = false;
    let ipcHandler;
    const finish = (index) => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener(channel, ipcHandler);
      resolve({ response: typeof index === 'number' ? index : cancelId });
    };

    // Eigene HTML-Dialoge bringen ihre Groesse mit, der Standarddialog misst sich selbst (msgbox-fit).
    const win = createDialogWindow({
      width: opts.width || 400,
      height: opts.height || 300,
      title,
      waitFit: !opts.html
    });

    ipcHandler = (event, index) => {
      if (win.isDestroyed() || event.sender !== win.webContents) return;
      finish(index);
      win.close();
    };
    ipcMain.on(channel, ipcHandler);

    win.on('closed', () => finish(cancelId));

    const html = opts.html ? opts.html(channel) : getMessageBoxHTML({ type, title, heading: opts.heading, message, detail, buttons, defaultId, cancelId, danger: opts.danger === true, channel });
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  });
}

// Aufbau wie der Ko-fi-Dialog: farbiges Rund oben, Ueberschrift, Text, Knoepfe untereinander.
// heading fehlt bei aelteren Aufrufen, dann wird message zur Ueberschrift und detail zum Text.
function getMessageBoxHTML({ type, heading, message, detail, buttons, defaultId, cancelId, danger, channel, title }) {
  const th = theme();
  const ac = accent();
  const w = warnColor();
  // Gefahr-Knopf: Modern/Classic behalten das Rotorange, Neon und Matrix folgen ihrem Stil.
  const dangerBg = `linear-gradient(135deg, ${ac.from}, ${ac.to})`;
  const look = {
    success: { icon: 'check', from: ac.from, to: ac.to },
    warning: { icon: 'warn', from: w.fg, to: w.fg },
    error:   { icon: 'error', from: '#e05e3e', to: '#c8402a' }
  }[type] || { icon: 'info', from: ac.from, to: ac.to };
  const head = heading || message;
  const body = heading ? message : '';
  // Mehrzeilige Details (Diagnose, Fehlermeldungen) als Kasten in Festbreitenschrift.
  const detailHtml = !detail ? ''
    : detail.includes('\n') ? `<pre class="box">${escapeHtml(detail)}</pre>`
    : `<p class="sub">${escapeHtml(detail)}</p>`;
  const order = [defaultId, ...buttons.map((_, i) => i).filter(i => i !== defaultId)];
  const buttonsHtml = order.map(i => {
    const cls = i === defaultId ? (danger ? 'danger' : 'primary') : 'ghost';
    return `<button class="btn ${cls}" data-idx="${i}">${escapeHtml(buttons[i])}</button>`;
  }).join('');
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<title>${escapeHtml(title)}</title>
<style>
  ${sharedDialogCSS()}
  body { overflow: hidden; }
  .wrap { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 28px 28px 22px; }
  .badge { width: 58px; height: 58px; border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #fff; margin-bottom: 16px;
    background: linear-gradient(135deg, ${look.from}, ${look.to}); box-shadow: 0 6px 20px color-mix(in srgb, ${look.from} 35%, transparent); }
  h1 { font-size: 17px; font-weight: 600; letter-spacing: -.2px; line-height: 1.3; margin: 0 0 8px; word-wrap: break-word; }
  .msg { color: ${th.text}; font-size: 13.5px; line-height: 1.55; margin: 0; word-wrap: break-word; }
  .sub { color: ${th.text}; font-size: 12.5px; line-height: 1.5; margin: 8px 0 0; word-wrap: break-word; }
  .box { width: 100%; margin: 14px 0 0; padding: 9px 11px; text-align: left; border-radius: 8px; background: ${th.bgHover}; border: 1px solid ${th.border};
    color: ${th.text}; font: 11.5px/1.55 ui-monospace, Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word; max-height: 170px; overflow-y: auto;
    user-select: text; -webkit-user-select: text; }
  .actions { width: 100%; display: flex; flex-direction: column; gap: 8px; margin-top: 20px; }
  .btn { width: 100%; padding: 10px 16px; font-size: 13.5px; border-radius: 8px; }
  .btn.danger { background: ${dangerBg}; color: #fff; border-color: transparent; font-weight: 500; }
  .btn.danger:hover { filter: brightness(1.08); }
  .btn.ghost { background: transparent; border-color: transparent; color: ${th.text}; }
  .btn.ghost:hover { background: ${th.bgHover}; color: ${th.textActive}; }
  .btn:focus { outline: none; }
  .btn:focus-visible { outline: 2px solid ${ac.from}; outline-offset: 2px; }
</style>
</head>
<body>
${customTitlebarHTML(escapeHtml(title))}
<div class="wrap" id="wrap">
  <div class="badge">${uiIcon(look.icon, 27)}</div>
  <h1>${escapeHtml(head)}</h1>
  ${body ? `<p class="msg">${escapeHtml(body)}</p>` : ''}
  ${detailHtml}
  <div class="actions">${buttonsHtml}</div>
</div>
<script>
(function(){
  const channel = ${JSON.stringify(channel)};
  const defaultIdx = ${defaultId};
  const cancelIdx = ${cancelId};
  const respond = (i) => { try { window.msgboxAPI.respond(channel, i); } catch (e) {} };
  document.querySelectorAll('.btn').forEach(b => {
    b.addEventListener('click', () => respond(parseInt(b.dataset.idx, 10)));
  });
  document.getElementById('cd-titlebar-close').addEventListener('click', () => respond(cancelIdx));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); respond(cancelIdx); }
    // Auf einem Knopf loest Enter dessen eigenen Klick aus, sonst traefe Tab auf Abbrechen + Enter
    // im Zuruecksetzen-Dialog trotzdem die destruktive Standardaktion.
    else if (e.key === 'Enter' && !(document.activeElement && document.activeElement.tagName === 'BUTTON')) { e.preventDefault(); respond(defaultIdx); }
  });
  // Fensterhoehe an den Inhalt anpassen. resize kommt auch, wenn der UI-Zoom erst nach dem
  // ersten Messen greift; gesendet wird nur bei geaenderter Hoehe.
  let lastFit = 0;
  const fit = () => requestAnimationFrame(() => {
    const h = Math.ceil(document.getElementById('wrap').getBoundingClientRect().bottom) + 1;
    if (h === lastFit) return;
    lastFit = h;
    try { window.msgboxAPI.fit(h); } catch (e) {}
  });
  addEventListener('resize', fit);
  fit();
})();
</script>
</body>
</html>`;
}

// Menü

// Die Menüleiste ist versteckt, das Menü liefert nur die Tastenkürzel. Darum einmal bauen:
// ein Neubau pro Tab-Aktion kostete 4-15 ms im Main-Prozess.
function buildAppMenu() {
  const tabItems = Array.from({ length: 9 }, (_, i) => ({
    label: `Tab ${i + 1}`,
    accelerator: `CmdOrCtrl+${i + 1}`,
    click: () => { if (i < tabs.length) switchToTab(i); }
  }));

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Claude', submenu: [
      { label: t('Neuer Tab', 'New Tab', 'Nouvel onglet', 'Nuova scheda'), accelerator: 'CmdOrCtrl+T', click: () => createTab() },
      { label: t('Tab schlie\u00dfen', 'Close Tab', 'Fermer l’onglet', 'Chiudi scheda'), accelerator: 'CmdOrCtrl+W', click: () => closeTab(activeTabIndex) },
      { type: 'separator' }, ...tabItems, { type: 'separator' },
      { label: t('Im Chat suchen', 'Find in Chat', 'Rechercher dans la conversation', 'Cerca nella chat'), accelerator: 'CmdOrCtrl+F', click: () => openFind() },
      { label: t('Konversation als Markdown exportieren\u2026', 'Export conversation as Markdown\u2026', 'Exporter la conversation en Markdown…', 'Esporta la conversazione in Markdown…'), accelerator: 'CmdOrCtrl+Shift+E', click: () => exportActiveConversation() },
      { type: 'separator' },
      { label: t('Einstellungen', 'Settings', 'Paramètres', 'Impostazioni'), click: () => {
        if (tabs[activeTabIndex] && alive(tabs[activeTabIndex].view))
          tabs[activeTabIndex].view.webContents.loadURL('https://claude.ai/settings');
      }},
      { label: t('App-Einstellungen\u2026', 'App Settings\u2026', 'Paramètres de l’application…', 'Impostazioni dell’app…'), accelerator: 'CmdOrCtrl+,', click: () => openSettingsWindow() },
      { type: 'separator' },
      { label: t('App-Theme', 'App Theme', 'Thème de l’app', 'Tema dell’app') + '\u2026', click: () => openDesignWindow() },
      { label: t('Nach Updates suchen\u2026', 'Check for Updates\u2026', 'Rechercher des mises à jour…', 'Controlla aggiornamenti…'), click: () => triggerManualUpdateCheck() },
      { label: bugReportStrings[sysLang].title, click: showBugReportDialog },
      { type: 'separator' },
      { role: 'quit', label: t('Beenden', 'Quit', 'Quitter', 'Esci') }
    ]},
    { label: t('Bearbeiten', 'Edit', 'Édition', 'Modifica'), submenu: [
      { role: 'undo', label: t('R\u00fcckg\u00e4ngig', 'Undo', 'Annuler', 'Annulla') },
      { role: 'redo', label: t('Wiederholen', 'Redo', 'Rétablir', 'Ripeti') },
      { type: 'separator' },
      { role: 'cut', label: t('Ausschneiden', 'Cut', 'Couper', 'Taglia') },
      { role: 'copy', label: t('Kopieren', 'Copy', 'Copier', 'Copia') },
      { role: 'paste', label: t('Einf\u00fcgen', 'Paste', 'Coller', 'Incolla') },
      { role: 'selectAll', label: t('Alles ausw\u00e4hlen', 'Select All', 'Tout sélectionner', 'Seleziona tutto') }
    ]},
    { label: t('Ansicht', 'View', 'Affichage', 'Visualizza'), submenu: [
      { label: t('Neu laden', 'Reload', 'Recharger', 'Ricarica'), accelerator: 'CmdOrCtrl+R', click: () => reloadActiveTab() },
      { label: t('Erzwungen neu laden', 'Force Reload', 'Recharger de force', 'Ricarica forzata'), accelerator: 'CmdOrCtrl+Shift+R', click: () => reloadActiveTab(true) },
      { label: t('Neu zeichnen', 'Redraw', 'Redessiner', 'Ridisegna'), accelerator: 'CmdOrCtrl+Alt+R', click: () => repaintActiveView() },
      { type: 'separator' },
      { accelerator: 'CmdOrCtrl+0', click: () => zoomContent(0), label: t('Zoom zur\u00fccksetzen', 'Reset Zoom', 'Réinitialiser le zoom', 'Reimposta zoom') },
      { accelerator: 'CmdOrCtrl+Plus', click: () => zoomContent(0.5), label: t('Vergr\u00f6\u00dfern', 'Zoom In', 'Zoom avant', 'Aumenta zoom') },
      { accelerator: 'CmdOrCtrl+-', click: () => zoomContent(-0.5), label: t('Verkleinern', 'Zoom Out', 'Zoom arrière', 'Riduci zoom') },
      { type: 'separator' },
      { role: 'togglefullscreen', label: t('Vollbild', 'Fullscreen', 'Plein écran', 'Schermo intero') },
      ...(isDev ? [{ type: 'separator' }, { label: 'DevTools', accelerator: 'F12', click: () => { if (tabs[activeTabIndex] && alive(tabs[activeTabIndex].view)) tabs[activeTabIndex].view.webContents.toggleDevTools(); } }] : [])
    ]},
    { label: 'Tabs', submenu: [
      { label: t('Neuer Tab', 'New Tab', 'Nouvel onglet', 'Nuova scheda'), accelerator: 'CmdOrCtrl+T', click: () => createTab() },
      { label: t('Tab schlie\u00dfen', 'Close Tab', 'Fermer l’onglet', 'Chiudi scheda'), accelerator: 'CmdOrCtrl+W', click: () => closeTab(activeTabIndex) },
      { label: t('Geschlossenen Tab wiederherstellen', 'Reopen Closed Tab', 'Rouvrir l’onglet fermé', 'Riapri scheda chiusa'), accelerator: 'CmdOrCtrl+Shift+T', click: () => reopenTab() },
      { type: 'separator' },
      { label: t('Zuletzt benutzter Tab', 'Last Used Tab', 'Dernier onglet utilisé', 'Ultima scheda usata'), accelerator: 'CmdOrCtrl+Shift+A', click: () => toggleLastTab() },
      { label: t('N\u00e4chster Tab', 'Next Tab', 'Onglet suivant', 'Scheda successiva'), accelerator: 'CmdOrCtrl+Tab', click: () => cycleTab(1) },
      { label: t('Vorheriger Tab', 'Previous Tab', 'Onglet précédent', 'Scheda precedente'), accelerator: 'CmdOrCtrl+Shift+Tab', click: () => cycleTab(-1) },
      { type: 'separator' }, ...tabItems
    ]},
    { label: t('Fenster', 'Window', 'Fenêtre', 'Finestra'), submenu: [
      { role: 'minimize', label: t('Minimieren', 'Minimize', 'Réduire', 'Riduci a icona') }
    ]}
  ]));
}

// Offline-Handling

let offlineSince = 0;
function checkOnline() {
  const online = net.isOnline();
  if (online) offlineSince = 0;
  else if (!offlineSince) offlineSince = Date.now();
  if (online || Date.now() - offlineSince >= OFFLINE_GRACE_MS) handleOnlineChange(online);
  clearTimeout(onlineCheckTimer);
  onlineCheckTimer = setTimeout(checkOnline, (online && isOnline) ? ONLINE_CHECK_MS : OFFLINE_CHECK_MS);
}

// Die Menue-Rollen zoomIn/zoomOut treffen das Fenster selbst (Tab-Leiste), nicht die
// claude.ai-View. Chromium haelt den Level pro Origin, alle Tabs ziehen also mit.
ipcMain.on('cd-zoom', (event, step) => {
  const tab = tabs[activeTabIndex];
  if (tab && alive(tab.view) && event.sender === tab.view.webContents && (step === 0.5 || step === -0.5)) zoomContent(step);
});

function zoomContent(delta) {
  const tab = tabs[activeTabIndex];
  if (!tab || !alive(tab.view)) return;
  contentZoom = delta ? Math.max(-3, Math.min(5, contentZoom + delta)) : 0;
  tab.view.webContents.setZoomLevel(contentZoom);
  saveWindowState();
}

// Auf der Offline-Seite laedt reload() nur die data:-Seite neu, nicht den Chat.
function reloadActiveTab(ignoreCache = false) {
  const tab = tabs[activeTabIndex];
  if (!tab || !alive(tab.view)) return;
  const wc = tab.view.webContents;
  if (wc.getURL().startsWith('data:')) wc.loadURL(tab.url || 'https://claude.ai');
  else if (ignoreCache) wc.reloadIgnoringCache();
  else wc.reload();
}

function handleOnlineChange(online) {
  if (online === isOnline) return;
  isOnline = online;
  updateTitle();
  if (!online) {
    // Die geladene Seite bleibt stehen: sie zu ersetzen kostete nach einem kurzen Ausfall (Standby,
    // WLAN-Wechsel) den getippten Entwurf. Scheitert ein Laden wirklich, zeigt did-fail-load die Offline-Seite.
    notify({ title: 'Desktop for Claude', body: t('Keine Internetverbindung.', 'No internet connection.', 'Pas de connexion Internet.', 'Nessuna connessione a Internet.') });
  } else {
    if (notificationsFetchFailed) refreshNotifications().catch(() => {});
    // Jeder Tab, der auf der Offline-Seite haengt, muss per loadURL zurueck auf seinen
    // echten Chat. reload() wuerde nur die data:-Seite neu laden.
    // Tabs, die nie offline waren, bleiben stehen: ein reload() traf frueher den aktiven Tab
    // auch dann, wenn man waehrend des Ausfalls auf ihn gewechselt hatte, mitten in eine Antwort.
    for (const tab of tabs) {
      if (alive(tab.view) && tab.view.webContents.getURL().startsWith('data:'))
        tab.view.webContents.loadURL(tab.url || 'https://claude.ai');
    }
    // Offline vorgeladene Pool-Views stehen auf einer Fehlerseite und waeren beim naechsten
    // Strg+T nutzlos. Offline verbrauchte Views fehlen ganz, darum in jedem Fall auffuellen.
    if (viewPool.some(v => v._cdFailed)) drainPool();
    if (poolArmed) fillPool();
    notify({ title: 'Desktop for Claude', body: t('Verbindung wiederhergestellt!', 'Connection restored!', 'Connexion rétablie !', 'Connessione ripristinata!') });
  }
}

// Chromium-Netzfehler: Verbindung, DNS, Zeitueberschreitung, Proxy, Netzwechsel.
const NET_ERROR_CODES = new Set([-21, -100, -101, -102, -104, -105, -106, -109, -118, -130, -137]);

function showOfflinePage(tab) {
  if (!tab || !alive(tab.view)) return;
  const th = theme();
  const ac = accent();
  tab.view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<!DOCTYPE html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
    <style>
    body{background:${th.bg};color:${th.textActive};font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0}
    h1{font-size:22px;font-weight:600;margin-bottom:8px}
    p{color:${th.text};font-size:14px;max-width:360px;text-align:center;line-height:1.6}
    button{margin-top:20px;background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff;border:none;padding:10px 28px;border-radius:10px;font-size:14px;cursor:pointer;font-weight:500}
    button:hover{filter:brightness(1.08)}
    .pulse{animation:p 2s ease-in-out infinite}@keyframes p{0%,100%{opacity:.3}50%{opacity:1}}${REDUCED_MOTION_CSS}
    </style></head><body>
    <h1>${t('Keine Verbindung', 'No Connection', 'Pas de connexion', 'Nessuna connessione')}</h1>
    <p>${t('Prüfe deine Netzwerkverbindung.', 'Check your network connection.', 'Vérifiez votre connexion réseau.', 'Controlla la connessione di rete.')}</p>
    <p class="pulse" style="font-size:12px">${t('Automatische Wiederverbindung\u2026', 'Reconnecting automatically\u2026', 'Reconnexion automatique…', 'Riconnessione automatica…')}</p>
    <button onclick="if(window.claudeDesktop&amp;&amp;claudeDesktop.offlineRetry)claudeDesktop.offlineRetry();else location.href='https://claude.ai'">${t('Erneut versuchen', 'Try Again', 'Réessayer', 'Riprova')}</button>
    </body></html>`
  ));
}

// Download-Manager

function setupDownloadManager() {
  // Echo-Schutz: claude.ai feuert manche Download-Links 2x. Das Duplikat bekommt einen
  // Temp-Pfad und wird abgebrochen, ohne Pfad oeffnete cancel() trotzdem den Speichern-Dialog.
  const activeKeys = new Set();
  const cooldownUntil = new Map();
  const COOLDOWN_MS = 3000;
  // Zwischendateien im privaten userData statt im geteilten /tmp (vorhersagbare Namen dort).
  const dlTmpDir = path.join(app.getPath('userData'), 'dl-tmp');
  try { fs.mkdirSync(dlTmpDir, { recursive: true, mode: 0o700 }); } catch {}
  // Nach Absturz oder Stromausfall bleiben Zwischendateien liegen, im Snap wandern sie in jede Revision mit.
  try { for (const f of fs.readdirSync(dlTmpDir)) if (f.startsWith('.cd-')) fs.unlinkSync(path.join(dlTmpDir, f)); } catch {}

  function dropKey(key) {
    activeKeys.delete(key);
    cooldownUntil.set(key, Date.now() + COOLDOWN_MS);
    setTimeout(() => {
      const u = cooldownUntil.get(key);
      if (u && Date.now() >= u) cooldownUntil.delete(key);
    }, COOLDOWN_MS + 500);
  }

  session.fromPartition('persist:claude').on('will-download', (event, item) => {
    const fileName = item.getFilename();
    const url = item.getURL();
    // Dateiname mit Groesse, damit zwei verschiedene Dateien gleichen Namens nicht als Echo zaehlen.
    const keys = [url, fileName && `${fileName}|${item.getTotalBytes()}`].filter(Boolean);
    const now = Date.now();

    // Echo-Filter: Duplikat → Temp-Pfad + cancel (Auto-Dialog wird unterdrückt)
    for (const k of keys) {
      const u = cooldownUntil.get(k);
      if (u && now < u) {
        try { item.setSavePath(path.join(dlTmpDir, '.cd-discard-' + now)); } catch {}
        try { item.cancel(); } catch {}
        return;
      }
      if (activeKeys.has(k)) {
        try { item.setSavePath(path.join(dlTmpDir, '.cd-discard-' + now)); } catch {}
        try { item.cancel(); } catch {}
        return;
      }
    }

    keys.forEach(k => activeKeys.add(k));

    // SYNCHRON: Temp-Pfad setzen - sonst öffnet Chromium parallel seinen eigenen Save-Dialog!
    const safeName = fileName.replace(/[^\w.-]+/g, '_');
    const tmpPath = path.join(dlTmpDir, '.cd-pending-' + now + '-' + safeName);
    try { item.setSavePath(tmpPath); } catch {}

    let chosenPath = null;
    let dialogDone = false;
    let downloadDone = false;
    let downloadState = '';
    let cancelledByDialog = false;
    let released = false;

    const finalize = () => {
      if (!dialogDone || !downloadDone) return;
      if (released) return;
      released = true;
      if (downloadState === 'completed' && chosenPath) {
        let ok = false;
        try { fs.renameSync(tmpPath, chosenPath); ok = true; }
        catch (_) {
          try { fs.copyFileSync(tmpPath, chosenPath); fs.unlinkSync(tmpPath); ok = true; }
          catch (e2) { console.error(`[DL] move failed: ${e2.message}`); try { fs.unlinkSync(tmpPath); } catch {} }
        }
        notify({
          title: ok ? t('Download fertig', 'Download complete', 'Téléchargement terminé', 'Download completato') : t('Download fehlgeschlagen', 'Download failed', 'Échec du téléchargement', 'Download non riuscito'),
          body: fileName
        });
      } else {
        try { fs.unlinkSync(tmpPath); } catch {}
        if (!cancelledByDialog && downloadState !== 'cancelled' && downloadState !== '') {
          notify({ title: t('Download fehlgeschlagen', 'Download failed', 'Échec du téléchargement', 'Download non riuscito'), body: fileName });
        }
      }
      keys.forEach(dropKey);
    };

    dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(app.getPath('downloads'), fileName),
      filters: [{ name: t('Alle Dateien', 'All Files', 'Tous les fichiers', 'Tutti i file'), extensions: ['*'] }]
    }).then(result => {
      dialogDone = true;
      if (result.canceled || !result.filePath) {
        cancelledByDialog = true;
        try { item.cancel(); } catch {}
      } else {
        chosenPath = result.filePath;
      }
      finalize();
    }).catch(() => {
      dialogDone = true;
      cancelledByDialog = true;
      try { item.cancel(); } catch {}
      finalize();
    });

    item.on('updated', (_, state) => {
      if (state === 'progressing' && !item.isPaused() && mainWindow && !mainWindow.isDestroyed()) {
        const total = item.getTotalBytes();
        if (total > 0) {
          const pct = Math.round((item.getReceivedBytes() / total) * 100);
          mainWindow.setTitle(`Desktop for Claude - Download ${pct}%`);
          mainWindow.setProgressBar(pct / 100);
        }
      }
    });

    item.once('done', (_, state) => {
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.setProgressBar(-1); updateTitle(); }
      downloadDone = true;
      downloadState = state;
      finalize();
    });
  });
}

// Auto-Updater

// Erst bei Bedarf laden: im Snap und im Dev-Modus laeuft der Updater nie, das require
// verzoegerte app-ready trotzdem um 35-73 ms.
let _autoUpdater = null;
function updater() {
  if (!_autoUpdater) {
    _autoUpdater = require('electron-updater').autoUpdater;
    _autoUpdater.autoDownload = true;
    _autoUpdater.autoInstallOnAppQuit = true;
  }
  return _autoUpdater;
}
let manualUpdateCheck = false;
// Stand fuer den Ring und den Neustart-Knopf in der Tab-Leiste.
let updateState = null;
function setUpdateState(st) {
  updateState = st;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-state', st);
}

// Manuelle "Nach Updates suchen"-Aktion. Im Snap laeuft der electron-updater nicht
// (setupAutoUpdater bricht ab, kein Handler registriert), darum hier eigene Rueckmeldung
// statt eines stummen checkForUpdates() ohne sichtbares Ergebnis.
function triggerManualUpdateCheck() {
  if (isDev) {
    showCustomMessageBox({ type: 'info', title: 'Desktop for Claude', message: t('Updates sind im Entwicklungsmodus deaktiviert.', 'Updates are disabled in development mode.', 'Les mises à jour sont désactivées en mode développement.', 'Gli aggiornamenti sono disattivati in modalità sviluppo.') });
    return;
  }
  if (isSnap) {
    showCustomMessageBox({ type: 'info', title: 'Desktop for Claude', heading: t('Updates über den Snap Store', 'Updates through the Snap Store', 'Mises à jour via le Snap Store', 'Aggiornamenti tramite lo Snap Store'), message: t('Updates werden über den Snap Store verwaltet und automatisch installiert.', 'Updates are managed by the Snap Store and installed automatically.', 'Les mises à jour sont gérées par le Snap Store et installées automatiquement.', 'Gli aggiornamenti sono gestiti dallo Snap Store e installati automaticamente.') });
    return;
  }
  if (!process.env.APPIMAGE) {
    // Ohne AppImage-Pfad liefert checkForUpdates() null ohne Ereignis, der Klick bliebe stumm.
    showCustomMessageBox({ type: 'info', title: 'Desktop for Claude', heading: t('Keine automatischen Updates', 'No automatic updates', 'Pas de mises à jour automatiques', 'Nessun aggiornamento automatico'), message: t('Diese Installation ist kein AppImage. Updates kommen über den Paketmanager oder die GitHub-Releases.', 'This installation is not an AppImage. Get updates through your package manager or the GitHub releases.', 'Cette installation n’est pas un AppImage. Les mises à jour viennent du gestionnaire de paquets ou des versions GitHub.', 'Questa installazione non è un AppImage. Gli aggiornamenti arrivano dal gestore di pacchetti o dalle release di GitHub.') });
    return;
  }
  manualUpdateCheck = true;
  updater().checkForUpdates().then(r => { if (!r) manualUpdateCheck = false; }).catch(() => { manualUpdateCheck = false; });
}

function setupAutoUpdater() {
  if (isDev) return;
  if (isSnap) return; // Snap aktualisiert sich ueber den Store; der AppImage-Updater laeuft hier ins Leere
  let failures = 0;

  const dialogParent = () => (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : null;

  updater().on('update-available', (info) => {
    failures = 0;
    if (isQuitting) return;
    // Der stuendliche Check meldet ein schon geladenes Update erneut. Dann keine "wird geladen"-Meldung.
    if (updateState && updateState.state === 'ready' && updateState.version === info.version) {
      if (manualUpdateCheck) { manualUpdateCheck = false; setUpdateState(updateState); }
      return;
    }
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      showCustomMessageBox({
        type: 'info', title: t('Update verf\u00fcgbar', 'Update available', 'Mise à jour disponible', 'Aggiornamento disponibile'),
        heading: t(`Version ${info.version} wird geladen`, `Downloading version ${info.version}`, `Téléchargement de la version ${info.version}`, `Download della versione ${info.version}`),
        message: t('Danach erscheint oben in der Tab-Leiste ein Knopf zum Neustarten.', 'A restart button then appears in the tab bar.', 'Un bouton de redémarrage apparaît ensuite dans la barre d’onglets.', 'Poi nella barra delle schede compare un pulsante per riavviare.')
      });
    } else {
      new Notification({ title: t('Update verf\u00fcgbar', 'Update available', 'Mise à jour disponible', 'Aggiornamento disponibile'), body: `v${info.version} ${t('wird geladen\u2026', 'downloading\u2026', 'téléchargement…', 'download…')}` }).show();
    }
  });

  updater().on('update-not-available', (info) => {
    failures = 0;
    if (isQuitting) return;
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      showCustomMessageBox({
        type: 'success', title: t('Kein Update', 'No Update', 'Aucune mise à jour', 'Nessun aggiornamento'),
        heading: t('Du bist auf dem neuesten Stand', 'You’re up to date', 'Vous êtes à jour', 'Sei aggiornato'),
        message: t(`Desktop for Claude ${app.getVersion()} ist die aktuelle Version.`, `Desktop for Claude ${app.getVersion()} is the latest version.`, `Desktop for Claude ${app.getVersion()} est la dernière version.`, `Desktop for Claude ${app.getVersion()} è la versione più recente.`)
      });
    }
  });

  // Beim Update auf einen neuen Dateinamen zeigten Menue-Starter, Autostart und Portal-Datei sonst
  // auf die geloeschte alte Datei. Nach "beim Beenden installieren" startet die App nicht selbst neu.
  updater().on('appimage-filename-updated', (newPath) => {
    if (typeof newPath === 'string' && newPath) selfHealDesktopFiles(newPath);
  });

  updater().on('download-progress', (p) => {
    if (isQuitting) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(`Desktop for Claude - Update ${Math.round(p.percent)}%`);
      mainWindow.setProgressBar(p.percent / 100);
    }
    setUpdateState({ state: 'downloading', percent: p.percent });
  });

  updater().on('update-downloaded', (info) => {
    if (isQuitting) return;
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.setTitle(`Desktop for Claude v${version}`); mainWindow.setProgressBar(-1); }
    // Kein Dialog mehr: der Knopf in der Tab-Leiste wartet, bis es passt. Ohne Klick
    // installiert autoInstallOnAppQuit das Update beim naechsten Beenden.
    setUpdateState({ state: 'ready', version: info.version });
  });

  updater().on('error', (err) => {
    failures++;
    if (updateState && updateState.state === 'downloading') {
      setUpdateState(null);
      if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.setProgressBar(-1); updateTitle(); }
    }
    if (isQuitting) return;
    if (manualUpdateCheck) {
      manualUpdateCheck = false;
      const short = (err.message || '').split('\n')[0].slice(0, 200);
      showCustomMessageBox({
        type: 'error', title: t('Update-Fehler', 'Update Error', 'Erreur de mise à jour', 'Errore di aggiornamento'),
        heading: t('Update-Prüfung fehlgeschlagen', 'Update check failed', 'Échec de la vérification', 'Controllo non riuscito'),
        message: t('Versuch es später noch einmal.', 'Try again later.', 'Réessayez plus tard.', 'Riprova più tardi.'),
        detail: short
      });
    }
  });

  updater().checkForUpdates().catch(() => {});
  updateCheckInterval = setInterval(() => {
    if (failures > 0) {
      const skip = (1 << Math.min(failures, 5)) - 1;
      if (Math.random() < skip / (skip + 1)) return;
    }
    updater().checkForUpdates().catch(() => {});
  }, UPDATE_CHECK_MS);
}

// Snap-Store und Mikrofon-Zugriff

// Snap-Befehl, den der User im Terminal ausführen kann, falls keine GUI greift.
const SNAP_CONNECT_CMD = 'sudo snap connect claude-ai-desktop:audio-record';

// Versucht in Reihenfolge: snap-store → gnome-software → plasma-discover → xdg-open.
// Umgeht den xdg-open-Chooser-Dialog auf Systemen mit mehreren snap://-Handlern.
function openSnapStorePage() {
  if (!isSnap) {
    openExternalSafe('snap://claude-ai-desktop');
    return;
  }
  const candidates = [
    { bin: 'snap-store',      args: ['snap://claude-ai-desktop'] },
    { bin: 'gnome-software',  args: ['--details=claude-ai-desktop'] },
    { bin: 'plasma-discover', args: ['snap://claude-ai-desktop'] }
  ];
  const tryNext = (i) => {
    if (i >= candidates.length) {
      openExternalSafe('snap://claude-ai-desktop');
      return;
    }
    const c = candidates[i];
    execFile('which', [c.bin], { timeout: 1500 }, (err) => {
      if (err) return tryNext(i + 1);
      try {
        const child = spawn(c.bin, c.args, { detached: true, stdio: 'ignore' });
        child.on('error', () => tryNext(i + 1));
        child.unref();
      } catch { tryNext(i + 1); }
    });
  };
  tryNext(0);
}

// Liefert 'connected' | 'disconnected' | 'unknown' asynchron via callback.
// snapctl liegt fix unter /usr/bin/snapctl im Snap-Confinement; Exit-Code 0 = connected.
// Asynchron damit das 1.5s-Polling den Main-Thread nicht blockiert.
function checkSnapAudioRecordStatus(cb) {
  if (!isSnap) return cb('connected');
  execFile('snapctl', ['is-connected', 'audio-record'], { timeout: 1500 }, (err) => {
    if (!err) return cb('connected');
    if (typeof err.code === 'number') return cb('disconnected');
    cb('unknown');
  });
}

// Gemeinsames CSS für Dialog-Fenster (showCustomMessageBox + requestMicrophoneConsent).
// Ein gemeinsamer Satz fuer alle eigenen Oberflaechen. Vorher schalteten manche nur
// Transitions ab, andere nur Animationen, manche gar nichts.
const REDUCED_MOTION_CSS = '@media (prefers-reduced-motion:reduce){*,::before,::after{animation:none!important;transition:none!important}}';

function sharedDialogCSS() {
  const th = theme();
  const ac = accent();
  return `
    *{box-sizing:border-box}
    html,body{height:100%;margin:0;padding:0}
    body{background:${th.bg};color:${th.textActive};font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-size:14px;user-select:none;-webkit-user-select:none}
    .btn{background:${th.bgHover};color:${th.textActive};border:1px solid ${th.border};border-radius:6px;padding:7px 16px;font-size:13px;cursor:pointer;font-family:inherit;min-width:80px}
    .btn:hover:not(:disabled){background:${th.bgActive}}
    .btn.primary{background:linear-gradient(135deg,${ac.from},${ac.to});color:#fff;border-color:transparent;font-weight:500}
    .btn.primary:hover:not(:disabled){filter:brightness(1.08)}
    .btn:focus{outline:2px solid ${ac.from};outline-offset:2px}
    .btn:disabled{opacity:.5;cursor:not-allowed}
    ${REDUCED_MOTION_CSS}
    ${customTitlebarCSS()}
    body{display:flex;flex-direction:column}
  `;
}

// Hol-oder-starte den Consent-Dialog. Mehrere parallele Aufrufer (Settings-Toggle
// + claude.ai-Mic-Click) bekommen denselben Promise; nur EIN Modal-Fenster oeffnet sich.
function getOrStartMicConsent() {
  if (consentInflight) return consentInflight;
  consentInflight = requestMicrophoneConsent()
    .finally(() => { consentInflight = null; });
  return consentInflight;
}

// Liefert 'granted' | 'denied' | 'dismissed'.
// 'dismissed' = User schloss Fenster ohne Klick → consentAsked NICHT setzen
// (d.h. nächste Mikrofon-Anfrage zeigt den Dialog wieder).
async function requestMicrophoneConsent() {
  const id = ++_msgboxCounter;
  const respondChannel = `msgbox-respond-${id}`;
  const snapOpenChannel = `mic-consent-open-snap-${id}`;
  const statusChannel = `mic-consent-status-${id}`;

  const copyCmdChannel = `mic-consent-copy-cmd-${id}`;

  return new Promise((resolve) => {
    let settled = false;
    let pollHandle = null;
    let respondHandler, snapOpenHandler, copyCmdHandler;

    const finish = (reason) => {
      if (settled) return;
      settled = true;
      if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
      ipcMain.removeListener(respondChannel, respondHandler);
      ipcMain.removeListener(snapOpenChannel, snapOpenHandler);
      ipcMain.removeListener(copyCmdChannel, copyCmdHandler);
      resolve(reason);
    };

    const win = createDialogWindow({
      width: 420,
      height: isSnap ? 560 : 330,
      title: t('Mikrofon-Zugriff', 'Microphone access', 'Accès au microphone', 'Accesso al microfono'),
      waitFit: true
    });

    const own = (event) => !win.isDestroyed() && event.sender === win.webContents;
    respondHandler = (event, idx) => {
      if (!own(event)) return;
      finish(idx === 0 ? 'granted' : 'denied');
      win.close();
    };
    snapOpenHandler = (event) => { if (own(event)) openSnapStorePage(); };
    copyCmdHandler = (event) => { if (own(event)) clipboard.writeText(SNAP_CONNECT_CMD).catch(() => {}); };
    ipcMain.on(respondChannel, respondHandler);
    ipcMain.on(snapOpenChannel, snapOpenHandler);
    ipcMain.on(copyCmdChannel, copyCmdHandler);

    win.on('closed', () => finish('dismissed'));

    const sendStatus = (s) => {
      if (win.isDestroyed()) return;
      try { win.webContents.send(statusChannel, s); } catch {}
    };

    if (isSnap) {
      // Sofort einmal asynchron prüfen, dann alle 1.5s pollen.
      checkSnapAudioRecordStatus(sendStatus);
      pollHandle = setInterval(() => {
        if (win.isDestroyed()) return;
        checkSnapAudioRecordStatus(sendStatus);
      }, 1500);
    }

    const html = getMicConsentHTML({
      respondChannel, snapOpenChannel, statusChannel, copyCmdChannel,
      showSnapPanel: isSnap
    });
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  });
}

function getMicConsentHTML({ respondChannel, snapOpenChannel, statusChannel, copyCmdChannel, showSnapPanel }) {
  const th = theme();
  const ac = accent();
  const i18n = {
    title: t('Mikrofon-Zugriff', 'Microphone access', 'Accès au microphone', 'Accesso al microfono'),
    heading: t('Mikrofon für Spracheingabe erlauben?', 'Allow the microphone for voice input?', 'Autoriser le microphone pour la saisie vocale ?', 'Consentire il microfono per l’input vocale?'),
    message: t(
      'Desktop for Claude braucht dafür Zugriff auf dein Mikrofon.',
      'Desktop for Claude needs access to your microphone for this.',
      'Desktop for Claude a besoin d’accéder à votre microphone pour cela.',
      'Desktop for Claude ha bisogno di accedere al microfono per questo.'
    ),
    hint: t(
      'Du kannst das jederzeit in den App-Einstellungen unter „Mikrofon“ ändern.',
      'You can change this anytime in the app settings under “Microphone”.',
      'Vous pouvez le modifier à tout moment dans les paramètres de l’application, sous « Microphone ».',
      'Puoi cambiarlo in qualsiasi momento nelle impostazioni dell’app, alla voce «Microfono».'
    ),
    snapTitle: t('Snap-Berechtigung', 'Snap permission', 'Autorisation Snap', 'Autorizzazione Snap'),
    snapConnected: t('Verbunden', 'Connected', 'Connecté', 'Connesso'),
    snapDisconnected: t('Nicht verbunden', 'Not connected', 'Non connecté', 'Non connesso'),
    snapUnknown: t('Status wird geprüft…', 'Checking status…', 'Vérification du statut…', 'Verifica dello stato…'),
    snapButton: t('Im Snap Store öffnen', 'Open in Snap Store', 'Ouvrir dans le Snap Store', 'Apri nello Snap Store'),
    snapButtonHint: t(
      'Dort unter „Permissions“ den Schalter „Audio Record“ einschalten. Dieser Dialog erkennt das von selbst.',
      'Turn on “Audio Record” under “Permissions” there. This dialog notices it by itself.',
      'Activez-y « Audio Record » sous « Permissions ». Cette fenêtre le détecte d’elle-même.',
      'Lì attiva «Audio Record» sotto «Permissions». Questa finestra se ne accorge da sola.'
    ),
    snapOrCmd: t('Oder im Terminal:', 'Or in a terminal:', 'Ou dans un terminal :', 'Oppure in un terminale:'),
    snapCmdCopy: t('Kopieren', 'Copy', 'Copier', 'Copia'),
    snapCmdCopied: t('Kopiert', 'Copied', 'Copié', 'Copiato'),
    snapNeedConnect: t('Schalte zuerst die Snap-Berechtigung ein, dann lässt sich der Zugriff erlauben.', 'Turn on the Snap permission first, then you can allow access.', 'Activez d’abord l’autorisation Snap, vous pourrez ensuite autoriser l’accès.', 'Attiva prima l’autorizzazione Snap, poi potrai consentire l’accesso.'),
    allow: t('Erlauben', 'Allow', 'Autoriser', 'Consenti'),
    deny: t('Ablehnen', 'Deny', 'Refuser', 'Rifiuta')
  };
  const snapPanel = showSnapPanel ? `
  <div class="snap" id="snap-panel" data-status="unknown">
    <div class="snap-head"><span class="dot"></span><span class="snap-title">${i18n.snapTitle}</span><span class="snap-status" id="snap-status-text"></span></div>
    <div class="snap-body">
      <button class="btn-snap" id="open-snap">${uiIcon('external', 14)}${i18n.snapButton}</button>
      <div class="snap-hint">${i18n.snapButtonHint}</div>
      <div class="snap-or">${i18n.snapOrCmd}</div>
      <div class="snap-cmd-row">
        <code class="snap-cmd">${escapeHtml(SNAP_CONNECT_CMD)}</code>
        <button class="btn-snap snap-cmd-copy" id="snap-cmd-copy">${i18n.snapCmdCopy}</button>
      </div>
    </div>
  </div>
  <div class="allow-blocker">${i18n.snapNeedConnect}</div>` : '';

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;"><title>${escapeHtml(i18n.title)}</title>
<style>
${sharedDialogCSS()}
body{overflow:hidden}
/* Aufbau wie die anderen Dialoge: farbiges Rund, Ueberschrift, Knoepfe untereinander. */
.wrap{display:flex;flex-direction:column;align-items:center;text-align:center;padding:28px 28px 22px}
.badge{width:58px;height:58px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;margin-bottom:16px;
  background:linear-gradient(135deg,${ac.from},${ac.to});box-shadow:0 6px 20px color-mix(in srgb,${ac.from} 35%,transparent)}
h1{font-size:17px;font-weight:600;letter-spacing:-.2px;line-height:1.3;margin:0 0 8px}
.msg{color:${th.text};font-size:13.5px;line-height:1.55;margin:0}
.hint{color:${th.text};font-size:12px;line-height:1.5;margin:6px 0 0;opacity:.85}
.snap{width:100%;margin-top:16px;text-align:left;background:${th.bgHover};border:1px solid ${th.border};border-radius:10px;padding:11px 13px;display:flex;flex-direction:column;gap:8px}
.snap-head{display:flex;align-items:center;gap:8px}
.snap-body{display:flex;flex-direction:column;gap:7px}
.snap[data-status="connected"] .snap-body{display:none}
.dot{width:9px;height:9px;border-radius:50%;background:${th.text};flex:0 0 auto;transition:background .2s}
.snap[data-status="connected"] .dot{background:#3fb96e}
.snap[data-status="disconnected"] .dot{background:#e05e3e}
.snap[data-status="unknown"] .dot{background:${warnColor().fg}}
.snap-title{font-weight:600;font-size:12.5px}
.snap-status{color:${th.text};font-size:12px;flex:1;text-align:right}
.btn-snap{display:inline-flex;align-items:center;gap:6px;background:${th.bg};color:${th.textActive};border:1px solid ${th.border};border-radius:7px;padding:7px 12px;font-size:12.5px;font-family:inherit;cursor:pointer;font-weight:500;align-self:flex-start}
.btn-snap:hover{background:${th.bgActive}}
.btn-snap .ui-ico{color:${ac.from}}
.snap-hint,.snap-or{color:${th.text};font-size:11.5px;line-height:1.45}
.snap-or{margin-top:2px;font-weight:500}
.snap-cmd-row{display:flex;gap:6px;align-items:center}
.snap-cmd{flex:1;min-width:0;background:${th.bg};border:1px solid ${th.border};border-radius:7px;padding:6px 9px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.45;color:${th.textActive};user-select:text;-webkit-user-select:text;word-break:break-all}
.snap-cmd-copy{padding:6px 10px;font-size:11.5px;flex:0 0 auto}
.allow-blocker{width:100%;color:${warnColor().fg};font-size:12px;line-height:1.45;margin-top:10px;display:none}
.snap[data-status="disconnected"] ~ .allow-blocker,.snap[data-status="unknown"] ~ .allow-blocker{display:block}
.actions{width:100%;display:flex;flex-direction:column;gap:8px;margin-top:20px}
.btn{width:100%;padding:10px 16px;font-size:13.5px;border-radius:8px}
.btn.ghost{background:transparent;border-color:transparent;color:${th.text}}
.btn.ghost:hover{background:${th.bgHover};color:${th.textActive}}
.btn:focus{outline:none}
.btn:focus-visible{outline:2px solid ${ac.from};outline-offset:2px}
.btn.pulse{animation:btnpulse 1.6s ease-in-out 3}
@keyframes btnpulse{0%{box-shadow:0 0 0 0 color-mix(in srgb,${ac.from} 55%,transparent)}50%{box-shadow:0 0 0 10px transparent}100%{box-shadow:0 0 0 0 transparent}}
</style></head><body>
${customTitlebarHTML(escapeHtml(i18n.title))}
<div class="wrap" id="wrap">
  <div class="badge">${uiIcon('mic', 27)}</div>
  <h1>${i18n.heading}</h1>
  <p class="msg">${i18n.message}</p>
  <p class="hint">${i18n.hint}</p>
  ${snapPanel}
  <div class="actions">
    <button class="btn primary" id="allow">${i18n.allow}</button>
    <button class="btn ghost" id="deny">${i18n.deny}</button>
  </div>
</div>
<script>
(function(){
  const respondChannel = ${safeJson(respondChannel)};
  const snapOpenChannel = ${safeJson(snapOpenChannel)};
  const statusChannel = ${safeJson(statusChannel)};
  const copyCmdChannel = ${safeJson(copyCmdChannel)};
  const respond = (i) => { try { window.msgboxAPI.respond(respondChannel, i); } catch {} };
  document.getElementById('cd-titlebar-close').addEventListener('click', () => respond(1));
  let lastFit = 0;
  const fit = () => requestAnimationFrame(() => {
    const h = Math.ceil(document.getElementById('wrap').getBoundingClientRect().bottom) + 1;
    if (h === lastFit) return;
    lastFit = h;
    try { window.msgboxAPI.fit(h); } catch {}
  });
  addEventListener('resize', fit);
  const allowBtn = document.getElementById('allow');
  let allowEnabled = ${showSnapPanel ? 'false' : 'true'};
  const setAllowEnabled = (v) => { allowEnabled = !!v; allowBtn.disabled = !allowEnabled; };
  setAllowEnabled(allowEnabled);

  allowBtn.addEventListener('click', () => { if (allowEnabled) respond(0); });
  document.getElementById('deny').addEventListener('click', () => respond(1));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); window.close(); }
    else if (e.key === 'Enter' && allowEnabled && !(document.activeElement && document.activeElement.tagName === 'BUTTON')) { e.preventDefault(); respond(0); }
  });

  const snapPanel = document.getElementById('snap-panel');
  if (snapPanel) {
    const statusText = document.getElementById('snap-status-text');
    const labels = ${safeJson({ connected: i18n.snapConnected, disconnected: i18n.snapDisconnected, unknown: i18n.snapUnknown })};
    let lastStatus = snapPanel.dataset.status;
    let pulseTimer = null;
    const apply = (s) => {
      snapPanel.dataset.status = s;
      statusText.textContent = labels[s] || labels.unknown;
      setAllowEnabled(s === 'connected');
      if (s === 'connected' && lastStatus !== 'connected') {
        allowBtn.classList.add('pulse');
        clearTimeout(pulseTimer);
        pulseTimer = setTimeout(() => allowBtn.classList.remove('pulse'), 5000);
      }
      if (s !== lastStatus) fit();
      lastStatus = s;
    };
    apply(lastStatus);
    document.getElementById('open-snap').addEventListener('click', () => {
      try { window.msgboxAPI.openSnapPermissions(snapOpenChannel); } catch {}
    });
    const copyBtn = document.getElementById('snap-cmd-copy');
    const copyLabels = ${safeJson({ idle: i18n.snapCmdCopy, done: i18n.snapCmdCopied })};
    let copyResetTimer = null;
    copyBtn.addEventListener('click', () => {
      try { window.msgboxAPI.copySnapCmd(copyCmdChannel); } catch {}
      copyBtn.textContent = copyLabels.done;
      clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => { copyBtn.textContent = copyLabels.idle; }, 1800);
    });
    window.msgboxAPI.onStatusUpdate(statusChannel, (s) => apply(s));
  }
  fit();
})();
</script>
</body></html>`;
}

// Live Notifications (GitHub-hosted JSON, polled + on-demand)

// Test-Override-Pfad für lokale Entwicklung. Hat Vorrang vor dem GitHub-Fetch.
// Setze CLAUDE_NOTIFICATIONS_OVERRIDE auf einen absoluten Pfad zu einer JSON-Datei.
// In dev (npm start, !app.isPackaged) wird zusätzlich automatisch ./notifications.dev.json
// (gitignored) im Projektroot probiert, falls die ENV-Var nicht gesetzt ist. Die getrackte
// notifications.json ist die Live-Datei, die alle Nutzer abrufen, und wird nicht zum Testen benutzt.
function getNotificationsOverridePath() {
  if (process.env.CLAUDE_NOTIFICATIONS_OVERRIDE) return process.env.CLAUDE_NOTIFICATIONS_OVERRIDE;
  if (!app.isPackaged) {
    const local = path.join(__dirname, 'notifications.dev.json');
    if (fs.existsSync(local)) return local;
  }
  return null;
}

function fetchNotificationsRemote() {
  return new Promise((resolve) => {
    const req = net.request({ method: 'GET', url: NOTIFICATIONS_URL, redirect: 'follow', cache: 'no-cache' });
    let body = '';
    let aborted = false;
    const timeout = setTimeout(() => { aborted = true; try { req.abort(); } catch {}; resolve(null); }, 10000);
    req.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        clearTimeout(timeout);
        try { req.abort(); } catch {}
        return resolve(null);
      }
      res.on('data', (chunk) => { body += chunk.toString('utf8'); if (body.length > 256 * 1024) { try { req.abort(); } catch {}; } });
      res.on('end', () => {
        clearTimeout(timeout);
        if (aborted) return resolve(null);
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
      res.on('error', () => { clearTimeout(timeout); resolve(null); });
    });
    req.on('error', () => { clearTimeout(timeout); resolve(null); });
    req.end();
  });
}

function loadNotificationsLocal(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}


function pushNotificationsToTabBar() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('notifications-update', activeNotifications.slice(0, MAX_NOTIFICATIONS_VISIBLE));
  } catch {}
  // View neu positionieren, da der Banner-Bereich Höhe geändert haben könnte.
  lastViewBounds = '';
  resizeActiveView();
}

function getNotificationBarHeight() {
  return NOTIFICATION_BANNER_HEIGHT * Math.min(activeNotifications.length, MAX_NOTIFICATIONS_VISIBLE);
}

async function refreshNotifications() {
  const override = getNotificationsOverridePath();
  const payload = override ? loadNotificationsLocal(override) : await fetchNotificationsRemote();
  // Ein Netzfehler loescht keine sichtbaren Hinweise, sie bleiben bis zum naechsten erfolgreichen Abruf.
  notificationsFetchFailed = !payload;
  if (!payload) return;
  activeNotifications = filterNotifications(payload, { appVersion: version, isSnap, dismissedIds: dismissedNotificationIds, lang: sysLang });
  pushNotificationsToTabBar();
}
let notificationsFetchFailed = false;

function setupNotifications() {
  // Override (Dev / lokale Datei): kürzer warten, Banner soll beim Testen schnell erscheinen.
  const delay = getNotificationsOverridePath() ? 1500 : NOTIFICATIONS_FIRST_FETCH_DELAY_MS;
  setTimeout(() => { refreshNotifications().catch(() => {}); }, delay);
  notificationsFetchInterval = setInterval(() => {
    refreshNotifications().catch(() => {});
  }, NOTIFICATIONS_FETCH_MS);
}

function dismissNotification(id) {
  if (typeof id !== 'string' || !id) return;
  if (!dismissedNotificationIds.includes(id)) {
    dismissedNotificationIds.push(id);
    if (dismissedNotificationIds.length > MAX_DISMISSED_IDS) dismissedNotificationIds = dismissedNotificationIds.slice(-MAX_DISMISSED_IDS);
    saveWindowState();
  }
  activeNotifications = activeNotifications.filter(n => n.id !== id);
  pushNotificationsToTabBar();
}

function setupSession() {
  const ses = session.fromPartition('persist:claude');
  const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);
  const CLAUDE_ONLY_PERMS = new Set(['clipboard-read', 'notifications']);

  ses.setPermissionRequestHandler((_, perm, cb, details) => {
    if (perm === 'display-capture') return cb(isClaudeAiOrigin(details && details.requestingUrl));
    if (perm === 'media') {
      // getDisplayMedia ("Screenshot erstellen") kommt mit leerem mediaTypes, die Quelle
      // waehlt setDisplayMediaRequestHandler unten.
      if (details && Array.isArray(details.mediaTypes) && details.mediaTypes.length === 0) {
        return cb(isClaudeAiOrigin(details.requestingUrl));
      }
      // Mikrofon nur für claude.ai zulassen - claudeusercontent.com (Artifact-iframes)
      // explizit ausschließen, damit User-generierter Code keinen Mic-Zugriff erbt.
      if (!isClaudeAiOrigin(details && details.requestingUrl)) return cb(false);
      const wantsAudio = !details || !details.mediaTypes || details.mediaTypes.includes('audio');
      if (!wantsAudio) return cb(false);
      // Zustimmung und Einstellung gelten nur dem Mikrofon, eine Anfrage mit Kamera geht nicht durch.
      if (details && Array.isArray(details.mediaTypes) && details.mediaTypes.includes('video')) return cb(false);
      if (microphoneEnabled) return cb(true);
      if (microphoneConsentAsked) return cb(false);
      getOrStartMicConsent().then(reason => {
        if (reason !== 'dismissed') {
          microphoneConsentAsked = true;
          microphoneEnabled = reason === 'granted';
          saveWindowState();
        }
        cb(reason === 'granted');
      }).catch(() => cb(false));
      return;
    }
    // Zwischenablage lesen und Benachrichtigungen nur fuer claude.ai selbst. Artefakt-Code,
    // OAuth- und MCP-Anmeldeseiten laufen in derselben Session und bekaemen sie sonst still.
    if (CLAUDE_ONLY_PERMS.has(perm)) return cb(isClaudeAiOrigin(details && details.requestingUrl));
    cb(allowed.has(perm));
  });
  ses.setPermissionCheckHandler((_, perm, requestingOrigin) => {
    if (perm === 'media') {
      if (!isClaudeAiOrigin(requestingOrigin)) return false;
      return microphoneEnabled;
    }
    if (CLAUDE_ONLY_PERMS.has(perm)) return isClaudeAiOrigin(requestingOrigin);
    return allowed.has(perm);
  });

  // Unter Wayland zeigt getSources den Auswahldialog des Portals. X11 hat keinen Picker,
  // dort nehmen wir den Bildschirm, auf dem das App-Fenster liegt.
  ses.setDisplayMediaRequestHandler((req, cb) => {
    // Ablehnen heisst cb(null). Ein leeres Objekt wirft "Video was requested, but no video stream
    // was provided", dann bekommt die Seite nie eine Antwort und getDisplayMedia haengt.
    if (!isClaudeAiOrigin(req.securityOrigin)) return cb(null);
    desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
      const disp = mainWindow && !mainWindow.isDestroyed() ? screen.getDisplayMatching(mainWindow.getBounds()) : null;
      const src = sources.find(x => disp && x.display_id === String(disp.id)) || sources[0];
      cb(src ? { video: src } : null);
    }).catch(() => cb(null));
  });

  ses.setUserAgent(chromeUA);

  // Keine eigenen Sec-Ch-Ua-Header: Chromium setzt sie passend zu navigator.userAgentData.
  // Feste Werte liefen bei jedem Electron-Update auseinander (die GREASE-Marke haengt an
  // der Hauptversion), und dieser Widerspruch ist ein CF-Turnstile-Bot-Signal.

  // Preconnect (mehr Sockets für schnellere erste Requests)
  ses.preconnect({ url: 'https://claude.ai', numSockets: 6 });
  ses.preconnect({ url: 'https://cdn.claude.ai', numSockets: 2 });
  ses.preconnect({ url: 'https://api.claude.ai', numSockets: 2 });
}

// Autostart

// Linux Autostart: schreibt eine .desktop-Datei.
// AppImage: ~/.config/autostart/claude-ai-desktop.desktop (echtes Home).
// Snap: $SNAP_USER_DATA/.config/autostart/claude-ai-desktop.desktop. snapd-userd
// liest die Datei beim Login und startet die App über den command-wrapper aus
// snapcraft.yaml (autostart-Direktive). Kein personal-files-Plug nötig.
// SNAP_USER_DATA fehlt in exotischen Confinement-Setups; ohne Fallback wirft path.join
// schon beim Modul-Load und die App startet gar nicht erst.
const AUTOSTART_BASE = isSnap
  ? (process.env.SNAP_USER_DATA || app.getPath('userData'))
  : app.getPath('home');
const AUTOSTART_DIR = path.join(AUTOSTART_BASE, '.config', 'autostart');
const AUTOSTART_FILE = path.join(AUTOSTART_DIR, 'claude-ai-desktop.desktop');

function getAutostartExec() {
  if (process.env.APPIMAGE) return `${execQuote(process.env.APPIMAGE)} --no-sandbox`;
  if (isSnap) return '/snap/bin/claude-ai-desktop';
  return null;
}

function getAutostart() {
  if (process.platform !== 'linux') {
    try { return !!app.getLoginItemSettings().openAtLogin; } catch { return false; }
  }
  return fs.existsSync(AUTOSTART_FILE);
}

// Liefert eine der Konstanten:
//   'ok'       - Autostart-Status erfolgreich gesetzt
//   'denied'   - Schreibzugriff verweigert (sollte unter normalen Bedingungen nicht passieren)
//   'failed'   - sonstiger Fehler
function setAutostart(enabled) {
  enabled = !!enabled;
  if (process.platform !== 'linux') {
    try { app.setLoginItemSettings({ openAtLogin: enabled }); return 'ok'; }
    catch { return 'failed'; }
  }
  try {
    if (enabled) {
      const exec = getAutostartExec();
      if (!exec) return 'failed';
      fs.mkdirSync(path.dirname(AUTOSTART_FILE), { recursive: true });
      fs.writeFileSync(AUTOSTART_FILE,
`[Desktop Entry]
Type=Application
Name=Desktop for Claude
Comment=Unofficial desktop app for Claude AI
Exec=${exec}
Icon=claude-ai-desktop
Terminal=false
X-GNOME-Autostart-enabled=true
`, { mode: 0o644 });
    } else {
      try { fs.unlinkSync(AUTOSTART_FILE); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return 'ok';
  } catch (e) {
    if (e && (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS')) return 'denied';
    return 'failed';
  }
}

// Exec-Argument nach der Desktop-Entry-Spec: in Anfuehrungszeichen " ` $ \ escapen, % verdoppeln,
// danach gilt fuer den Wert noch das String-Escaping (\ wird \\).
function execQuote(p) {
  return ('"' + p.replace(/[\\"`$]/g, (m) => '\\' + m).replace(/%/g, '%%') + '"').replace(/\\/g, '\\\\');
}

// electron-updater legt das AppImage unter neuem Dateinamen ab, die .desktop-Dateien zeigen
// danach ins Leere. Bei jedem Start Exec= gegen APPIMAGE pruefen und betroffene Starter
// (Menue, Autostart, Fremd-Starter, Portal-ID) umschreiben.
function selfHealDesktopFiles(appImagePath = process.env.APPIMAGE) {
  if (process.platform !== 'linux') return;
  if (isSnap) return;
  if (!appImagePath) return;

  // Zwei Kandidaten: der aktuelle Dateiname und der aus Builds vor der Umbenennung.
  // Bestandsnutzer haben claude-desktop.desktop integriert und wuerden sonst nach dem
  // ersten Auto-Update ins Leere starten.
  const appsDir = path.join(app.getPath('home'), '.local', 'share', 'applications');
  const desktopCandidates = ['desktop-for-claude.desktop', 'claude-desktop.desktop']
    .map((f) => path.join(appsDir, f));
  let appsChanged = false;

  for (const file of desktopCandidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      const updated = content
        .replace(/^Exec=.*$/m, () => `Exec=${execQuote(appImagePath)} --no-sandbox %U`)
        .replace(/^X-AppImage-Version=.*$/m, () => `X-AppImage-Version=${version}`)
        .replace(/^StartupWMClass=.*$/m, () => `StartupWMClass=${APP_ID}`);
      if (updated !== content) {
        fs.writeFileSync(file, updated);
        appsChanged = true;
      }
    } catch (_) {}
  }

  // Starter mit fremdem Namen (AppImageLauncher, Gear Lever) erkennt man am Exec. Dort nur die
  // Fensterzuordnung nachziehen, ihr Exec gehoert dem Werkzeug.
  try {
    for (const f of fs.readdirSync(appsDir)) {
      const file = path.join(appsDir, f);
      if (!f.endsWith('.desktop') || desktopCandidates.includes(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (!content.includes(appImagePath)) continue;
      const updated = content.replace(/^StartupWMClass=.*$/m, () => `StartupWMClass=${APP_ID}`);
      if (updated !== content) { fs.writeFileSync(file, updated); appsChanged = true; }
    }
  } catch (_) {}

  // Das Wayland-Portal sucht eine .desktop-Datei, die genau wie die App-ID heisst. Versteckt und
  // ohne StartupWMClass, damit ein angehefteter Starter von oben die Fensterzuordnung behaelt.
  const idFile = path.join(appsDir, `${APP_ID}.desktop`);
  const idEntry = ['[Desktop Entry]', 'Type=Application', 'Name=Desktop for Claude',
    `Exec=${execQuote(appImagePath)} --no-sandbox %U`, `Icon=${isBeta ? 'desktop-for-claude-beta' : 'desktop-for-claude'}`,
    'NoDisplay=true', ''].join('\n');
  try {
    if (!fs.existsSync(idFile) || fs.readFileSync(idFile, 'utf8') !== idEntry) {
      fs.mkdirSync(appsDir, { recursive: true });
      fs.writeFileSync(idFile, idEntry, { mode: 0o644 });
      appsChanged = true;
    }
  } catch (_) {}

  try {
    if (fs.existsSync(AUTOSTART_FILE)) {
      const content = fs.readFileSync(AUTOSTART_FILE, 'utf8');
      const updated = content.replace(/^Exec=.*$/m, () => `Exec=${execQuote(appImagePath)} --no-sandbox`);
      if (updated !== content) fs.writeFileSync(AUTOSTART_FILE, updated, { mode: 0o644 });
    }
  } catch (_) {}

  if (appsChanged) {
    execFile('update-desktop-database', [appsDir], { timeout: 5000 }, () => {});
  }
}

function settingsState() {
  return {
    minimizeOnClose,
    hotkey: currentHotkey,
    clipboardHotkey: currentClipboardHotkey,
    bgNotifications: bgNotificationsEnabled,
    forceX11,
    microphoneEnabled,
    isSnap,
    templates: promptTemplates.map(t => ({ id: t.id, name: t.name, prefix: t.prefix })),
    autostart: getAutostart()
  };
}
ipcMain.on('settings-minimize', (_, v) => {
  minimizeOnClose = v === true;
  saveWindowState();
});
ipcMain.handle('settings-autostart', (_, v) => setAutostart(v === true));

ipcMain.handle('settings-hotkey', (_, accel) => {
  const value = validateAccelerator(accel);
  if (accel && !value) return 'invalid';
  const res = registerHotkey(value);
  if (res === 'ok') saveWindowState();
  return res;
});
ipcMain.handle('settings-clipboard-hotkey', (_, accel) => {
  const value = validateAccelerator(accel);
  if (accel && !value) return 'invalid';
  const res = registerClipboardHotkey(value);
  if (res === 'ok') saveWindowState();
  return res;
});
ipcMain.on('settings-force-x11', (_, v) => {
  forceX11 = v === true;
  saveWindowState();
});
ipcMain.on('settings-bg-notifications', (_, v) => {
  bgNotificationsEnabled = v === true;
  saveWindowState();
});

function setMicrophone(on) {
  microphoneEnabled = on;
  microphoneConsentAsked = true;
  saveWindowState();
}

ipcMain.on('settings-microphone', (_, v) => setMicrophone(v === true));

// Snap-aware Mic-Toggle: bei ON auf Snap mit disconnected Plug zeigt
// requestMicrophoneConsent() den Wizard. Bei !isSnap oder bereits connected
// verhaelt es sich wie der direkte Toggle.
ipcMain.handle('settings-microphone-with-consent', async (_, v) => {
  const want = v === true;
  if (!want) {
    setMicrophone(false);
    return { applied: false, status: 'connected' };
  }
  // Ohne Snap meldet checkSnapAudioRecordStatus sofort 'connected'.
  const status = await new Promise(resolve => checkSnapAudioRecordStatus(resolve));
  if (status === 'connected') {
    setMicrophone(true);
    return { applied: true, status };
  }
  // Plug nicht verbunden -> Consent-Dialog mit Snap-Wizard.
  // Geht ueber den Modul-weiten Mutex, damit ein paralleler claude.ai-Mic-Trigger
  // nicht ein zweites Modal aufmacht.
  const reason = await getOrStartMicConsent();
  if (reason !== 'dismissed') microphoneConsentAsked = true;
  microphoneEnabled = reason === 'granted';
  saveWindowState();
  const newStatus = await new Promise(resolve => checkSnapAudioRecordStatus(resolve));
  return { applied: microphoneEnabled, status: newStatus };
});

ipcMain.handle('settings-mic-snap-status', () => new Promise(resolve => checkSnapAudioRecordStatus(resolve)));

ipcMain.on('settings-microphone-reset', () => {
  microphoneEnabled = false;
  microphoneConsentAsked = false;
  saveWindowState();
});
ipcMain.on('settings-open-snap-permissions', () => openSnapStorePage());
ipcMain.on('settings-copy-snap-cmd', () => { clipboard.writeText(SNAP_CONNECT_CMD).catch(() => {}); });

// Live-Notifications (Tab-Bar-Banner)
ipcMain.on('notification-dismiss', (_, id) => dismissNotification(id));
ipcMain.on('notification-link', (_, payload) => {
  // Den Link aus dem eigenen Hinweis nehmen, nicht die URL, die der Renderer mitschickt.
  const n = payload && typeof payload === 'object' && activeNotifications.find(x => x.id === payload.id);
  if (n && n.link) openExternalSafe(n.link);
});
ipcMain.on('notifications-request', () => pushNotificationsToTabBar());

ipcMain.handle('settings-add-template', (_, tpl) => {
  if (!tpl || typeof tpl.name !== 'string' || typeof tpl.prefix !== 'string') return { error: 'invalid' };
  const name = tpl.name.trim().slice(0, 40);
  const prefix = tpl.prefix.slice(0, 2000);
  if (!name || !prefix.trim()) return { error: 'invalid' };
  if (promptTemplates.length >= 50) return { error: 'limit' };
  if (promptTemplates.some(t => t.name.toLowerCase() === name.toLowerCase())) return { error: 'dup' };
  const id = 'tpl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  promptTemplates.push({ id, name, prefix });
  saveWindowState();
  return { templates: promptTemplates.slice() };
});
ipcMain.handle('settings-delete-template', (_, id) => {
  if (typeof id === 'string') {
    promptTemplates = promptTemplates.filter(t => t.id !== id);
    saveWindowState();
  }
  return { templates: promptTemplates.slice() };
});

ipcMain.on('design-set-mode', (event, mode) => {
  if (!fromWindow(designWindow, event)) return;
  setThemeMode(mode);
});
ipcMain.on('design-set-design', (event, style) => {
  if (!fromWindow(designWindow, event)) return;
  setDesignStyle(style);
});
ipcMain.on('design-set-matrix-rain', (event, on) => {
  if (!fromWindow(designWindow, event)) return;
  matrixRain = on === true;
  applyThemeToAllViews();
  saveWindowState();
});
ipcMain.on('design-set-tray-mono', (event, on) => {
  if (!fromWindow(designWindow, event)) return;
  trayMono = on === true;
  refreshTrayImage();
  saveWindowState();
});
ipcMain.on('design-set-rounded-corners', (event, on) => {
  if (!fromWindow(designWindow, event)) return;
  roundedCorners = on === true;
  saveWindowState();
});
ipcMain.on('design-close', (event) => {
  if (fromWindow(designWindow, event)) designWindow.close();
});

ipcMain.on('settings-close', () => {
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
});

// Status-Punkt im Tab: notify.js meldet jeden Wechsel zwischen "antwortet" und "fertig".
// window.claudeDesktop ist auch auf fremden Seiten im Tab erreichbar (OAuth, MCP-Anmeldung).
function fromClaudePage(event) {
  return !!(event.senderFrame && isClaudeAiOrigin(event.senderFrame.url));
}

ipcMain.on('claude-generating', (event, on) => {
  if (!fromClaudePage(event)) return;
  const tab = tabFromSender(event.sender);
  if (!tab || !!tab.busy === (on === true)) return;
  tab.busy = on === true;
  sendTabsUpdate();
});

// Background-Notification von der claude.ai-Seite (via preload-content.js)
ipcMain.on('claude-response-done', (event, payload) => {
  if (!fromClaudePage(event)) return;
  // Senderview ermitteln
  const senderWc = event.sender;
  const idx = tabs.indexOf(tabFromSender(senderWc));
  if (idx < 0) return;
  if (idx !== activeTabIndex) { tabs[idx].unread = true; sendTabsUpdate(); }
  if (!bgNotificationsEnabled) return;
  // Nur Notification, wenn Tab nicht aktiv ODER Hauptfenster nicht sichtbar/fokussiert
  const mainVisible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && mainWindow.isFocused() && !mainWindow.isMinimized();
  if (idx === activeTabIndex && mainVisible) return;
  const tab = tabs[idx];
  const title = (tab.title || 'Claude').slice(0, 80);
  const body = typeof payload === 'object' && payload && typeof payload.preview === 'string'
    ? payload.preview.slice(0, 140)
    : t('Antwort fertig', 'Response ready', 'Réponse prête', 'Risposta pronta');
  try {
    const n = new Notification({ title, body, silent: false });
    // Ohne Referenz kann der GC das Objekt vor einem spaeten Klick abraeumen.
    liveNotifications.add(n);
    n.on('close', () => liveNotifications.delete(n));
    n.on('click', () => {
      liveNotifications.delete(n);
      showMainWindow();
      // Den Tab selbst suchen: wurde inzwischen ein anderer geschlossen, zeigt idx daneben.
      const now = tabs.indexOf(tab);
      if (now >= 0) switchToTab(now);
    });
    n.show();
  } catch {}
});

ipcMain.on('cd-offline-retry', (event) => {
  // Zurueck auf den Chat dieses Tabs, nicht auf einen neuen. Sender-Lookup, weil der
  // Nutzer waehrend der Offline-Seite den Tab gewechselt haben kann.
  const fromTab = tabFromSender(event.sender);
  if (!fromTab || !alive(fromTab.view) || !fromTab.view.webContents.getURL().startsWith('data:')) return;
  fromTab.view.webContents.loadURL(fromTab.url || 'https://claude.ai');
});

ipcMain.on('claude-reset-verification', (event) => {
  if (!fromClaudePage(event)) return;
  // Nur aus einer echten Tab-View akzeptieren; den Reset auf genau diesen Tab anwenden,
  // nicht auf den aktiven (der Nutzer kann waehrend des Bestaetigungsdialogs wechseln).
  const fromTab = tabFromSender(event.sender);
  if (!fromTab) return;
  resetClaudeVerification(fromTab);
});

// Reset-Button in der Tab-Bar-Toolbar (eigener Kanal, da die Tab-Bar-View nicht in `tabs`
// steht und der Handler oben sie sonst verwirft). Wirkt auf den aktiven Tab.
ipcMain.on('tabbar-reset-verification', () => resetClaudeVerification());

ipcMain.on('quickprompt-submit', (event, text) => {
  if (!fromWindow(quickPromptWindow, event)) return;
  // Erst das Hauptfenster holen, solange der Prompt noch den Fokus hat: unter Wayland darf eine
  // App nur nach vorne, wenn die Anfrage von einer eigenen Oberflaeche mit Fokus kommt.
  // Bei voller Tab-Leiste bleibt der Prompt offen, sonst waere der Text weg.
  if (tabs.length >= MAX_TABS) { notifyTabLimit(); return; }
  if (typeof text === 'string' && text.length <= MAX_PROMPT_CHARS) submitQuickPrompt(text);
  if (quickPromptWindow && !quickPromptWindow.isDestroyed()) quickPromptWindow.close();
});
ipcMain.on('quickprompt-cancel', (event) => {
  if (!fromWindow(quickPromptWindow, event)) return;
  quickPromptWindow.close();
});

ipcMain.on('whatsnew-close', () => {
  if (whatsNewWindow && !whatsNewWindow.isDestroyed()) whatsNewWindow.close();
});
const WHATSNEW_LINKS = { support: SUPPORT_URL, mixpilot: 'https://snapcraft.io/mixpilot' };
ipcMain.on('whatsnew-open-link', (event, key) => {
  if (Object.hasOwn(WHATSNEW_LINKS, key)) openExternalSafe(WHATSNEW_LINKS[key]);
});
// Erst das neue Fenster, das alte schliesst, sobald das neue steht. Andersherum lag
// dazwischen 60-90 ms eine leere Flaeche.
function handOverWindow(oldWin, newWin) {
  if (!oldWin || oldWin.isDestroyed()) return;
  const close = () => { if (!oldWin.isDestroyed()) oldWin.close(); };
  if (!newWin || newWin.isDestroyed() || newWin.isVisible()) return close();
  newWin.once('show', close);
  setTimeout(close, 2000);
}

ipcMain.on('about-close', () => {
  if (aboutWindow && !aboutWindow.isDestroyed()) aboutWindow.close();
});
ipcMain.on('about-open-whatsnew', () => {
  const old = aboutWindow;
  openWhatsNewWindow();
  handOverWindow(old, whatsNewWindow);
});
const ABOUT_LINKS = new Set(['https://github.com/simonlinuxcraft/claude-ai-desktop-app', SUPPORT_URL, 'https://support.anthropic.com']);
ipcMain.on('about-open-external', (_event, url) => {
  if (ABOUT_LINKS.has(url)) openExternalSafe(url);
});

function sendWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('win-state', { maximized: mainWindow.isMaximized() });
  } catch (_) {}
}
function fromWindow(win, event) {
  return !!win && !win.isDestroyed() && event.sender === win.webContents;
}
function fromMainWindow(event) {
  return fromWindow(mainWindow, event);
}
function tabFromSender(wc) {
  return tabs.find(tb => tb.view && tb.view.webContents === wc);
}
ipcMain.on('win-minimize', (event) => { if (fromMainWindow(event)) mainWindow.minimize(); });
ipcMain.on('win-toggle-maximize', (event) => {
  if (!fromMainWindow(event)) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('win-close', (event) => { if (fromMainWindow(event)) mainWindow.close(); });
ipcMain.on('msgbox-fit', (event, cssHeight) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || win === mainWindow) return;
  const h = Math.max(160, Math.min(900, Number(cssHeight) || 0));
  const work = screen.getDisplayMatching(win.getBounds()).workArea;
  const [w] = win.getContentSize();
  win.setContentSize(w, Math.min(Math.round(h * event.sender.getZoomFactor()), work.height - 60));
  if (win._cdReveal) win._cdReveal();
});
ipcMain.on('win-state-request', (event) => { if (fromMainWindow(event)) sendWindowState(); });
ipcMain.on('update-state-request', (event) => { if (fromMainWindow(event) && updateState) event.sender.send('update-state', updateState); });
ipcMain.on('update-install', (event) => {
  if (fromMainWindow(event) && updateState && updateState.state === 'ready' && !isQuitting) updater().quitAndInstall();
});

ipcMain.on('tab-new', () => createTab());
ipcMain.on('tab-switch', (_, id) => switchToTab(tabIndexById(id)));
ipcMain.on('tab-close', (_, id) => closeTab(tabIndexById(id)));
ipcMain.on('tab-move', (_, id, to) => moveTab(id, to));
// Die (ausgeblendete) Pille in der Tab-Leiste schaltet weiter im Kreis.
ipcMain.on('design-toggle', () => {
  const i = DESIGN_STYLES.indexOf(designStyle);
  setDesignStyle(DESIGN_STYLES[(i + 1) % DESIGN_STYLES.length]);
});
ipcMain.on('official-app-info', () => showOfficialAppInfo());
ipcMain.on('tabbar-support', () => showSupportInfo());
ipcMain.on('bug-report', showBugReportDialog);
ipcMain.on('export-conversation', () => exportActiveConversation());
// follow: true fuer "naechster/vorheriger Treffer" derselben Suche, false fuer einen neuen Suchtext.
ipcMain.on('find', (event, text, forward, follow) => {
  const a = tabs[activeTabIndex];
  if (!fromMainWindow(event) || !findOpen || !a || !alive(a.view)) return;
  if (typeof text !== 'string' || !text) {
    a.view.webContents.stopFindInPage('clearSelection');
    event.sender.send('find-result', { n: 0, total: 0 });
    return;
  }
  a.view.webContents.findInPage(text.slice(0, 200), { forward: forward !== false, findNext: !follow });
});
ipcMain.on('find-close', (event) => { if (fromMainWindow(event)) closeFind(); });
ipcMain.on('app-menu-popup', (_event, x, y) => openAppMenu(x, y));
ipcMain.on('appmenu-action', (event, name) => {
  if (!appMenuView || event.sender !== appMenuView.webContents) return;
  closeAppMenu();
  switch (name) {
    case 'new-tab': createTab(); break;
    case 'close-tab': closeTab(activeTabIndex); break;
    case 'reopen-tab': reopenTab(); break;
    case 'export': exportActiveConversation(); break;
    case 'find': openFind(); break;
    case 'reload': reloadActiveTab(); break;
    case 'zoom-in': zoomContent(0.5); break;
    case 'zoom-out': zoomContent(-0.5); break;
    case 'zoom-reset': zoomContent(0); break;
    case 'design-open': openDesignWindow(); break;
    case 'official-app': showOfficialAppInfo(); break;
    case 'support': showSupportInfo(); break;
    case 'settings': openSettingsWindow(); break;
    case 'check-updates':
      triggerManualUpdateCheck();
      break;
    case 'bug-report': showBugReportDialog(); break;
    case 'copy-diagnostics': copyDiagnosticsInfo(); break;
    case 'reset-verification': resetClaudeVerification(); break;
    case 'whats-new': openWhatsNewWindow(); break;
    case 'about': openAboutWindow(); break;
    case 'quit': isQuitting = true; app.quit(); break;
  }
});
ipcMain.on('appmenu-close', (event) => {
  if (appMenuView && event.sender === appMenuView.webContents) closeAppMenu();
});
ipcMain.on('theme-toggle', () => {
  const i = THEME_MODES.indexOf(themeMode);
  setThemeMode(THEME_MODES[(i + 1) % THEME_MODES.length]);
});

// Fenster erstellen

function createWindow() {
  const state = loadWindowState();
  // Immer dark: White laeuft ueber den Invert-Filter im injizierten Theme, nicht ueber
  // claude.ais prefers-color-scheme (siehe theme-toggle).
  nativeTheme.themeSource = 'dark';

  // Runde Ecken nur fuer diese Sitzung festlegen: roundedCorners geht nur im Konstruktor, und Rahmen-CSS
  // und Fenster muessen zusammenpassen. Eine Aenderung im App-Theme-Fenster greift beim naechsten Start.
  windowsRounded = roundedCorners;
  mainWindow = new BrowserWindow({
    width: state.width, height: state.height, x: state.x, y: state.y,
    // Mindestmasse gegen die Arbeitsflaeche deckeln: auf einem 1024x600-Netbook liesse
    // sich das Fenster mit starren 600 sonst nie unter Schirmhoehe verkleinern.
    minWidth: Math.min(480, state.width), minHeight: Math.min(600, state.height),
    title: `Desktop for Claude v${version}`,
    icon: icon(),
    backgroundColor: theme().bg,
    autoHideMenuBar: true,
    frame: false, roundedCorners: windowsRounded,
    show: false,
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      preload: path.join(__dirname, 'preload-tabbar.js'),
      backgroundThrottling: false,
      spellcheck: false,
    }
  });
  mainWindow.setMenuBarVisibility(false);

  if (state.isMaximized) mainWindow.maximize();

  mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(getTabBarHTML()));
  mainWindow.setTitle(`Desktop for Claude v${version}`);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  }, 3000);

  mainWindow.on('resize', () => { saveWindowState(); resizeActiveView(); settleActiveView(); });
  // Das Menue sitzt im Fenster: bei Groessenwechsel stimmt die Lage nicht mehr, und wie ein
  // natives Menue geht es beim Wechsel in eine andere App zu.
  for (const ev of ['resize', 'blur', 'hide', 'minimize']) mainWindow.on(ev, closeAppMenu);
  // Auf X11 bleibt die Compositor-Surface der WebContentsView gelegentlich schwarz stehen,
  // waehrend die Tab-Bar (eigenes WebContents) weiter rendert. Das Bounds-Delta in
  // settleActiveView haengt sie wieder an. Auf 'move' noetig, weil das Ziehen auf einen
  // anderen Monitor kein resize ausloest, solange die Fenstergroesse gleich bleibt.
  mainWindow.on('move', () => { saveWindowState(); settleActiveView(); });
  for (const ev of ['maximize', 'unmaximize']) mainWindow.on(ev, () => { saveWindowState(); lastViewBounds = ''; resizeActiveView(); sendWindowState(); });
  for (const ev of ['enter-full-screen', 'leave-full-screen']) mainWindow.on(ev, () => { lastViewBounds = ''; resizeActiveView(); });
  // settleActiveView auch hier: nach Restore/Show haelt die Compositor-Surface auf X11
  // gern veralteten Inhalt fest, und resizeActiveView allein ist bei gleicher Fenstergroesse
  // ein No-op. Debounced, kostet also nichts.
  mainWindow.on('show', () => { lastViewBounds = ''; resizeActiveView(); settleActiveView(); });
  mainWindow.on('restore', () => { focusActiveView(); settleActiveView(); });
  // Online-Status beim Zurueckwechseln sofort pruefen statt auf den Poll zu warten.
  // handleOnlineChange ist flankengeguarded, also idempotent.
  // settleActiveView auch hier: wird die Flaeche schwarz waehrend die App im Hintergrund
  // liegt, faellt es dem Nutzer erst beim Zurueckkommen auf. Debounced, kein Flackern.
  mainWindow.on('focus', () => { focusActiveView(); settleActiveView(); checkOnline(); refreshStalePool(); });

  mainWindow.on('close', (e) => {
    if (!isQuitting && minimizeOnClose && tray && trayHostAvailable()) {
      e.preventDefault();
      mainWindow.hide();
      return;
    }
    // Jetzt sind die Tabs noch da. 'closed' leert die Liste, danach speicherte before-quit nur noch
    // den Stand vom letzten Groessenwechsel, und beim Neustart kamen alte Tabs zurueck.
    saveWindowStateSync();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    tabs.forEach(tab => {
      if (alive(tab.view)) tab.view.webContents.close();
    });
    tabs = [];
    drainPool();
  });

  // Stirbt der Renderer der Tab-Leiste (z.B. OOM-Kill), fehlen Tabs, Fensterknoepfe und Menue des
  // rahmenlosen Fensters. Neu laden und den Stand nachreichen; der Zeitstempel verhindert eine Schleife.
  mainWindow.webContents.on('before-input-event', handleTabKeys);
  // Eine neu geladene Tab-Leiste zeigt kein Suchfeld mehr; ohne Reset bliebe der Fokus fuer den Chat gesperrt.
  mainWindow.webContents.on('did-finish-load', () => { findOpen = false; });
  let lastTabBarCrash = 0;
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    const now = Date.now();
    if (isQuitting || details.reason === 'clean-exit' || now - lastTabBarCrash < 5000) return;
    lastTabBarCrash = now;
    console.warn('[tabbar] renderer gone:', details.reason);
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.webContents.once('did-finish-load', () => {
        sendTabsUpdate(); sendThemeUpdate(); sendDesignUpdate(); sendWindowState();
      });
      mainWindow.webContents.reload();
    }, 300);
  });

  // Erster Tab + Pool verzögert füllen. Weitere Tabs der letzten Sitzung werden
  // deferred angelegt und laden erst beim Anklicken.
  mainWindow.webContents.once('did-finish-load', () => {
    // Allowlist statt blossem https: stand die App beim Beenden auf einer OAuth-Provider-
    // Seite, wuerde dieser Fremd-Host sonst beim Start automatisch in die claude.ai-
    // Partition geladen.
    const titles = Array.isArray(windowState.tabTitles) ? windowState.tabTitles : [];
    const restored = Array.isArray(windowState.tabs)
      ? windowState.tabs.map((u, i) => ({ u, title: typeof titles[i] === 'string' ? titles[i].slice(0, 200) : '' }))
        .filter(r => typeof r.u === 'string' && isAllowedDomain(r.u)).slice(0, MAX_TABS)
      : [];
    const ai = Number.isInteger(windowState.activeTab) && windowState.activeTab >= 0 && windowState.activeTab < restored.length ? windowState.activeTab : 0;
    let tab = null;
    restored.forEach((r, i) => { const tb = createTab(r.u, i !== ai, r.title); if (i === ai) tab = tb; });
    if (!restored.length) tab = createTab('https://claude.ai');
    if (tab) {
      tab.view.webContents.once('did-finish-load', () => {
        lastViewBounds = '';
        resizeActiveView();
        setTimeout(fillPool, POOL_REFILL_FIRST_TAB_MS);
        preloadNextTab();
      });
    }
  });
}

// App Lifecycle

app.on('second-instance', () => { if (!isQuitting) showMainWindow(); });

// Webview-Tags blockieren (Security)
app.on('web-contents-created', (_, wc) => {
  wc.on('will-attach-webview', (event) => event.preventDefault());
  // Interne Fenster (data:-URLs) bleiben, wo sie sind. Ein hineingezogener Link haette sonst eine
  // fremde Seite geladen, die die Preload-API des Fensters erbt (Einstellungen, Mikrofon, Vorlagen).
  wc.on('will-navigate', (event) => { if (wc.getURL().startsWith('data:')) event.preventDefault(); });
  wc.setWindowOpenHandler(() => (wc.getURL().startsWith('data:') ? { action: 'deny' } : { action: 'allow' }));
});

ipcMain.on('bug-report-open-support', () => {
  openExternalSafe('https://support.anthropic.com');
});

// Der Fehlerbericht waechst und schrumpft mit dem Schritt. Unter Wayland setzt der
// Compositor die Position, dort wirkt nur die Hoehe.
ipcMain.on('bug-report-resize', (event, cssHeight) => {
  const win = bugReportWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
  const h = Math.max(240, Math.min(1000, Number(cssHeight) || 0));
  const work = screen.getDisplayMatching(win.getBounds()).workArea;
  const b = win.getBounds();
  const height = Math.min(Math.round(h * event.sender.getZoomFactor()), work.height);
  // Obere Kante halten statt neu zu zentrieren: beim Schrittwechsel rutschte der Dialog sonst
  // um die halbe Hoehendifferenz nach oben. Nur wenn er unten aus dem Schirm ragt, hoch.
  if (height !== b.height) {
    const y = Math.max(work.y, Math.min(b.y, work.y + work.height - height));
    win.setBounds({ x: b.x, y, width: b.width, height });
  }
  if (win._cdReveal) win._cdReveal();
});

// Web3Forms erkennt Origin: null (unser data:-URL-Renderer) als "server-side"
// und antwortet mit 403/Pro-required. Mit einem echten Origin-Header laeuft der
// Submit als regulaerer Client-Call durch. localhost ist im Web3Forms-Dashboard
// als erlaubte Domain registriert.
function setupWeb3FormsHeaderRewrite() {
  try {
    session.defaultSession.webRequest.onBeforeSendHeaders(
      { urls: ['https://api.web3forms.com/*'] },
      (details, callback) => {
        const headers = { ...details.requestHeaders };
        headers['Origin'] = 'https://localhost';
        headers['Referer'] = 'https://localhost/';
        callback({ requestHeaders: headers });
      }
    );
  } catch (_) {}
}

app.whenReady().then(() => {
  selfHealDesktopFiles();
  setupSession();
  setupWeb3FormsHeaderRewrite();
  createWindow();
  // Gleiche Ursache wie der 'move'-Handler: Monitorwechsel, geaenderte Skalierung und ein
  // aufgewachter Bildschirm (DPMS/Sperrbildschirm) lassen die Surface leer zurueck, ohne
  // dass ein Fenster-Event feuert. Einmalig registriert, createWindow kann wiederkehren.
  for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) screen.on(ev, () => settleActiveView());
  for (const ev of ['resume', 'unlock-screen']) powerMonitor.on(ev, () => settleActiveView());
  startSurfaceWatchdog();
  cacheGpuSummary();
  app.on('child-process-gone', (_, d) => {
    if (d.reason !== 'clean-exit') noteHang(`${d.type} gone ${d.reason} ${d.exitCode}`);
  });
  buildAppMenu();
  setupDownloadManager();
  setupAutoUpdater();
  setupNotifications();
  setupTray();
  // Scheitert die Anmeldung (Taste belegt, Wayland ohne Portal), bleibt die Einstellung gespeichert,
  // statt beim naechsten saveWindowState still als leer zu landen.
  const hk = currentHotkey, clip = currentClipboardHotkey;
  // Noch nichts registriert: ohne das hielte registerHotkey die gespeicherte Taste fuer schon aktiv.
  currentHotkey = null; currentClipboardHotkey = null;
  if (hk && registerHotkey(hk) !== 'ok') currentHotkey = hk;
  if (clip && registerClipboardHotkey(clip) !== 'ok') currentClipboardHotkey = clip;
  checkOnline();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

  // Sonst behalten Dock und Taskleiste nach einem Update mit neuem Icon das alte bis zum
  // naechsten Stilwechsel.
  if (windowState.lastSeenVersion !== version) syncDesktopIcons();

  // Das Fenster zeigt nur die Notes der aktuellen Version, also auch nur danach entscheiden.
  if (windowState.lastSeenVersion !== version && getFilteredNotes(version, isSnap).length > 0) {
    const showWhatsNew = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      openWhatsNewWindow();
      windowState.lastSeenVersion = version;
      saveWindowStateSync();
    };
    waitForFirstTabInterval = setInterval(() => {
      // Der aktive Tab, nicht tabs[0]: wiederhergestellte Nebentabs laden erst beim Anklicken.
      const firstTab = tabs[activeTabIndex];
      if (firstTab && alive(firstTab.view)) {
        clearInterval(waitForFirstTabInterval);
        waitForFirstTabInterval = null;
        firstTab.view.webContents.once('did-finish-load', () => setTimeout(showWhatsNew, 600));
      }
    }, 100);
    setTimeout(() => {
      if (waitForFirstTabInterval) { clearInterval(waitForFirstTabInterval); waitForFirstTabInterval = null; }
    }, 15000);
  }
}).catch((e) => {
  // Ohne Fenster bliebe ein unsichtbarer Prozess, der den Single-Instance-Lock haelt.
  console.error('[startup]', e);
  if (!mainWindow || mainWindow.isDestroyed()) app.exit(1);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (updateCheckInterval) { clearInterval(updateCheckInterval); updateCheckInterval = null; }
  if (onlineCheckTimer) { clearTimeout(onlineCheckTimer); onlineCheckTimer = null; }
  if (waitForFirstTabInterval) { clearInterval(waitForFirstTabInterval); waitForFirstTabInterval = null; }
  if (notificationsFetchInterval) { clearInterval(notificationsFetchInterval); notificationsFetchInterval = null; }
  saveWindowStateSync();
});

app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch {}
  if (tray) { try { tray.destroy(); } catch {} tray = null; }
});