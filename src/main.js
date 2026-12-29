// Processo principale Electron: bolla 🧠 sempre in primo piano + pannello to-do/chat.
const { app, BrowserWindow, ipcMain, screen, Menu, shell, globalShortcut, powerMonitor, Notification, clipboard } = require('electron');
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./config');
const { Engine } = require('./engine');
const { AskGengar } = require('./ask');
const { Capture } = require('./capture');
const { Calendar } = require('./calendar');
const { Minutes } = require('./minutes');
const { Diary } = require('./diary');
const { Snapper } = require('./sources/snap');
const { Actions } = require('./actions');
const snapper = new Snapper();
const { ensureMockData } = require('./mock');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

app.setName('GengaNote');
// rendering software: evita che Gengar "sparisca" quando la GPU perde i livelli delle finestre trasparenti
app.disableHardwareAcceleration();
if (process.platform === 'win32') app.setAppUserModelId('local.brain-todo');

const cfg = loadConfig();
// Due ambienti: "official" (dati veri) e "mock" (dati sintetici in data-mock/, per screenshot e video).
// Tutte le pagine leggono dall'ambiente attivo; all'avvio si parte sempre da "official".
const mockCfg = {
  ...cfg, dataDir: path.join(cfg.root, 'data-mock'), vaultPath: path.join(cfg.root, 'data-mock', 'vault'),
  granolaApiKey: 'mock', userName: 'Alex', vaultTodoFile: 'To-Do Assistente.md', mock: true,
};
const envs = {};
let mode = 'official';
let bTimer = null;
function makeEnv(name, c) {
  const engine = new Engine(c);
  engine.on('change', () => { if (name === mode) { clearTimeout(bTimer); bTimer = setTimeout(broadcast, 50); } });
  const cal = new Calendar(c, engine);
  let cTimer = null;
  cal.on('change', () => { if (name === mode) { clearTimeout(cTimer); cTimer = setTimeout(broadcastCal, 80); } });
  const minutes = new Minutes(c);
  minutes.on('change', () => { if (name === mode) { clearTimeout(cTimer); cTimer = setTimeout(broadcastCal, 80); } });
  const diary = new Diary(c, engine, { cal, minutes });
  diary.on('change', () => { if (name === mode) { clearTimeout(cTimer); cTimer = setTimeout(broadcastCal, 80); } });
  const actions = new Actions(c, engine);
  actions.on('change', snap => { if (name === mode) { sendPanel('act', snap); onBotChange(snap); } });
  actions.on('say', text => { if (name === mode && bot) bot.say(text); });
  envs[name] = { cfg: c, engine, ask: new AskGengar(c, engine), cal, minutes, diary, actions };
}
makeEnv('official', cfg);
const E = () => envs[mode].engine;      // motore dell'ambiente attivo
const A = () => envs[mode].ask;         // Ask Gengar dell'ambiente attivo
const C = () => envs[mode].cal;         // calendario dell'ambiente attivo
const M = () => envs[mode].minutes;     // minute delle call dell'ambiente attivo
const D = () => envs[mode].diary;       // diario + schede persona dell'ambiente attivo
const X = () => envs[mode].actions;     // "Procedi": Gengar lavora sul PC
const calSnap = () => ({ ...C().snapshot(), minutes: M().snapshot(), diary: D().snapshot() });
const engine = envs.official.engine;   // il sync in background riguarda sempre i dati veri

function setMode(m) {
  m = m === 'mock' ? 'mock' : 'official';
  if (m === 'mock' && (ensureMockData(mockCfg) || !envs.mock)) makeEnv('mock', mockCfg);
  if (mode !== m) envs[mode].capture?.reset();
  mode = m;
  broadcast();
  if (m === 'mock' && !C().data.fetchedAt) C().refresh(); else broadcastCal();
  return mode;
}
const uiFile = path.join(cfg.dataDir, 'ui.json');
const BUBBLE = 80; // finestra della bolla: il personaggio è ~64px, il resto è margine per le scintille
const PANEL = { w: 430, h: 660 };

let bubble = null, panel = null, syncTimer = null;
let panelSize = 1; // 1 = compatto vicino a Gengar · 2 = 1/3 dello schermo · 3 = tutto lo schermo
let panelOpen = false, closeTimer = null, activeHotkey = null, activeHideHotkey = null;
let panelReady = false, panelSequence = 0, pendingMeeting = null;
// visibilità di Gengar: 'float' = in giro sullo schermo · 'peek' = sbircia dall'angolo sopra la taskbar ·
// 'gone' = sparito del tutto (l'app resta attiva e le scorciatoie funzionano, ma a schermo non c'è niente)
let vis = 'float', modeTimer = null, entryAnim = null;
const isHidden = () => vis !== 'float';
const PEEK = { w: 62, h: 60 }; // Gengar che sbircia dall'angolo, appoggiato sulla taskbar

function peekBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - PEEK.w, y: wa.y + wa.height - PEEK.h, width: PEEK.w, height: PEEK.h };
}
function floatBounds() {
  const saved = readUI().bubble;
  const p = validPos(saved) ? saved : defaultBubblePos();
  return { x: p.x, y: p.y, width: BUBBLE, height: BUBBLE };
}

function readVis() {
  const u = readUI();
  return ['float', 'peek', 'gone'].includes(u.vis) ? u.vis : (u.hidden ? 'peek' : 'float');
}

// Cambio di visibilità. Ogni volta che Gengar ricompare (in giro o nell'angolo) la finestra viene RICREATA
// da zero: è un file locale, quindi istantaneo, e così qualsiasi stato rotto (finestra vuota che lascia
// passare i clic, trascinamento incastrato) sparisce con un semplice "nascondi e rimetti".
function setVis(v) {
  if (v === vis || !bubble || bubble.isDestroyed()) return;
  const prev = vis;
  vis = v;
  lastTransition = Date.now();
  writeUI({ vis: v, hidden: v !== 'float' });
  clearTimeout(modeTimer);
  stopDragTimer(); drag = null;
  logEvt({ ev: 'vis', from: prev, to: v });
  if (v !== 'float' && panelOpen) togglePanel(false);
  if (v === 'gone') {
    // via con lo sbuffo se era in giro, altrimenti subito
    if (prev === 'float') bubble.webContents.send('mode', 'leaving');
    modeTimer = setTimeout(() => { if (vis === 'gone' && bubble && !bubble.isDestroyed()) bubble.hide(); }, prev === 'float' ? 420 : 0);
    return;
  }
  const target = v === 'peek' ? peekBounds() : floatBounds();
  if (prev === 'gone') { entryAnim = v; recreateBubble(target); return; }
  bubble.webContents.send('mode', v === 'peek' ? 'leaving' : 'unpeeking'); // tuffo via / sprofonda sotto la taskbar
  modeTimer = setTimeout(() => { if (vis === v) { entryAnim = v; recreateBubble(target); } }, v === 'peek' ? 420 : 300);
}
const setHidden = h => setVis(h ? 'peek' : 'float');

// Scorciatoie:
//   Alt+G            → apri/chiudi il pannello; se Gengar è nell'angolo o sparito, lo ritira fuori
//   Ctrl+Alt+G       → in giro ↔ nell'angolo (da sparito: nell'angolo)
//   Ctrl+Alt+G, G    → (subito dopo, Alt+G oppure di nuovo Ctrl+Alt+G) sparisce del tutto
// globalShortcut non conosce gli accordi: la "seconda G" è una qualsiasi delle due entro CHORD_MS.
const CHORD_MS = 900;
let chordAt = 0;
const inChord = () => Date.now() - chordAt < CHORD_MS;
function onMainHotkey() {
  if (inChord()) { chordAt = 0; return setVis('gone'); }
  if (isHidden()) setVis('float'); else togglePanel();
}
function onHideHotkey() {
  if (inChord()) { chordAt = 0; return setVis('gone'); }
  chordAt = Date.now();
  setVis(vis === 'float' ? 'peek' : vis === 'peek' ? 'float' : 'peek');
}

const readUI = () => { try { return JSON.parse(fs.readFileSync(uiFile, 'utf8')); } catch { return {}; } };
const writeUI = o => { try { fs.writeFileSync(uiFile, JSON.stringify({ ...readUI(), ...o })); } catch {} };

// ---------- registro diagnostico sempre attivo (data/gengar.log) ----------
// Se Gengar si blocca, qui resta l'impronta: blocchi del processo principale (con cosa stava girando),
// ricreazioni, riparazioni del cane da guardia, cambi di visibilità.
const evtLog = path.join(cfg.dataDir, 'gengar.log');
function logEvt(o) {
  try {
    if (fs.existsSync(evtLog) && fs.statSync(evtLog).size > 300 * 1024) fs.renameSync(evtLog, evtLog + '.old');
    fs.appendFileSync(evtLog, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');
  } catch {}
}
function busyNow() {
  try {
    const e = envs.official;
    return [e.engine.syncing && 'sync', e.cal.loading && 'calendar', e.diary.working && 'diary', e.minutes.working && e.minutes.working.size && 'minutes', drag && 'drag'].filter(Boolean).join(',') || null;
  } catch { return null; }
}
let lagLast = Date.now();
setInterval(() => {
  const now = Date.now(), lag = now - lagLast - 100;
  lagLast = now;
  if (lag > 250) logEvt({ ev: 'main-blocked', ms: lag, busy: busyNow() });
}, 100);

// Con monitor a scale diverse (portatile 200%, esterno 100%) Windows, spostando una finestra sull'altro
// schermo, riscala anche la dimensione richiesta: il pannello finiva a metà (215x330 invece di 430x660).
// Verificato sui monitor reali: un secondo setBounds la rimette giusta.
function setBoundsExact(win, r) {
  for (let i = 0; i < 3; i++) {
    win.setBounds(r);
    const b = win.getBounds();
    if (b.x === r.x && b.y === r.y && b.width === r.width && b.height === r.height) return;
  }
}

function webPrefs() {
  return { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true };
}

function defaultBubblePos() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - BUBBLE - 16, y: wa.y + wa.height - BUBBLE - 120 };
}

function validPos(p) {
  if (!p || typeof p.x !== 'number') return false;
  return screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return p.x >= a.x - 10 && p.y >= a.y - 10 && p.x + BUBBLE <= a.x + a.width + 10 && p.y + BUBBLE <= a.y + a.height + 10;
  });
}

// Nota (30/11): setContentProtection NON nasconde le finestre trasparenti alle catture (provato su Electron 33,
// la cattura dello schermo le vede uguale). Per le condivisioni si usa "Fai sparire" (Ctrl+Alt+G, G).

function createBubble(at) {
  if (!bubble) vis = readVis(); // solo al primo avvio; le ricreazioni tengono lo stato corrente
  const pos = at || (vis === 'peek' ? peekBounds() : floatBounds());
  bubble = new BrowserWindow({
    x: pos.x, y: pos.y, width: pos.width, height: pos.height,
    frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, focusable: false, show: false,
    webPreferences: { ...webPrefs(), backgroundThrottling: false }, // il disegno di Gengar non va mai rallentato/sospeso
  });
  const win = bubble;
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  win.loadFile(path.join(__dirname, 'renderer', 'bubble.html'));
  const show = () => { if (!win.isDestroyed() && vis !== 'gone' && !win.isVisible()) win.showInactive(); };
  win.once('ready-to-show', show);
  setTimeout(show, 3000); // se ready-to-show non arriva
  win.webContents.on('render-process-gone', (_e, d) => { logEvt({ ev: 'render-gone', reason: d && d.reason }); if (!win.isDestroyed()) win.reload(); });
  win.on('unresponsive', () => { logEvt({ ev: 'unresponsive' }); if (!win.isDestroyed()) win.reload(); });
  win.webContents.on('did-fail-load', () => setTimeout(() => { if (!win.isDestroyed()) win.reload(); }, 2000));
  win.webContents.on('did-finish-load', () => {
    if (win !== bubble) return;
    bubbleScale = bubbleDisplayScale(); lastTransition = Date.now(); broadcast();
    if (entryAnim === 'float' && vis === 'float') win.webContents.send('mode', 'float'); // rientro con lo sbuffo
    entryAnim = null;
  });
}

// ---------- cane da guardia: Gengar si vede DAVVERO? ----------
// Ogni pochi secondi fotografa la bolla e conta i pixel opachi. Se c'è solo il badge (o niente),
// ripara da solo: prima ricarica la pagina, poi ricrea la finestra da zero.
let lastTransition = Date.now(), blankCount = 0, repairs = 0, lastRepair = 0, watching = false;
const MIN_SOLID = 0.12; // Gengar copre ~25-50% della finestra; badge + ombra da soli < 8%
async function bubbleSolidRatio() {
  const img = await bubble.webContents.capturePage();
  const buf = img.toBitmap();
  if (!buf.length) return null;
  let solid = 0;
  for (let i = 3; i < buf.length; i += 4) if (buf[i] > 128) solid++;
  return solid / (buf.length / 4);
}
function recreateBubble(at) {
  const old = bubble;
  logEvt({ ev: 'recreate', vis, at: at || null });
  stopDragTimer(); drag = null;
  createBubble(at);
  try { old.destroy(); } catch {}
}
async function watchBubble() {
  if (watching || !bubble || bubble.isDestroyed() || drag || vis === 'gone') return;
  if (Date.now() - lastTransition < 3000) return; // animazione in corso: non giudicare
  if (!bubble.isVisible()) return healBubble();
  watching = true;
  try {
    const win = bubble, ratio = await bubbleSolidRatio();
    if (win !== bubble || ratio === null || vis === 'gone' || Date.now() - lastTransition < 3000) return;
    if (ratio >= MIN_SOLID) { blankCount = 0; repairs = 0; return; }
    if (++blankCount < 2) return; // due controlli di fila prima di intervenire
    blankCount = 0;
    if (repairs >= 4 && Date.now() - lastRepair < 5 * 60 * 1000) return; // niente cicli infiniti
    repairs++; lastRepair = Date.now(); lastTransition = Date.now();
    console.log('[bubble] Gengar non visibile (' + (ratio * 100).toFixed(1) + '% opaco): riparazione n.', repairs);
    logEvt({ ev: 'watchdog-repair', ratio: +ratio.toFixed(3), n: repairs });
    if (repairs === 1) bubble.webContents.reload(); else recreateBubble();
  } catch {} finally { watching = false; }
}

// Se Gengar passa su un monitor con scala diversa (es. esterno -> portatile 200%), la finestra trasparente
// smette di disegnarsi: resta vuota e lascia passare i clic (Gengar "bloccato", riprodotto il 19/11).
// Ricaricare la pagina non basta: ricreo la finestra da zero nello stesso punto (file locale, istantaneo).
let bubbleScale = null;
function bubbleDisplayScale() { return screen.getDisplayMatching(bubble.getBounds()).scaleFactor; }
function checkBubbleScale() {
  if (!bubble || bubble.isDestroyed()) return;
  const s = bubbleDisplayScale();
  if (bubbleScale !== null && s !== bubbleScale) {
    bubbleScale = s;
    const b = bubble.getBounds();
    lastTransition = Date.now();
    recreateBubble(vis === 'peek' ? peekBounds() : { x: b.x, y: b.y, width: BUBBLE, height: BUBBLE });
  }
}

function createPanel() {
  panel = new BrowserWindow({
    width: PANEL.w, height: PANEL.h, frame: false, transparent: true, resizable: false,
    alwaysOnTop: true, skipTaskbar: true, show: false, hasShadow: true,
    webPreferences: webPrefs(),
  });
  panel.setAlwaysOnTop(true, 'floating');
  panel.webContents.on('did-start-loading', () => { panelReady = false; });
  panel.webContents.on('did-finish-load', () => {
    panelReady = true;
    if (panelOpen) showPanel();
  });
  panel.on('close', e => {
    if (app.isQuitting) return;
    e.preventDefault();
    togglePanel(false); // anche Alt+F4 deve aggiornare bolla, appunti e finestra affiancata
  });
  panel.loadFile(path.join(__dirname, 'renderer', 'panel.html'));
}

// dimensioni del pannello (funzione pura, testabile):
// 1 → accanto a Gengar · 2 → terzo destro dello schermo (la finestra sotto va nei 2/3 a sinistra) · 3 → tutta l'area di lavoro
function panelBoundsFor(size, b, wa) {
  const r = o => ({ x: Math.round(o.x), y: Math.round(o.y), width: Math.round(o.width), height: Math.round(o.height) });
  if (size === 3) return r(wa);
  if (size === 2) {
    const w = Math.max(PANEL.w, wa.width / 3);
    return r({ x: wa.x + wa.width - w, y: wa.y, width: w, height: wa.height });
  }
  const gap = 8;
  let x = b.x + b.width / 2 > wa.x + wa.width / 2 ? b.x - PANEL.w - gap : b.x + b.width + gap;
  let y = b.y + b.height / 2 > wa.y + wa.height / 2 ? b.y + b.height - PANEL.h : b.y;
  x = Math.max(wa.x + gap, Math.min(x, wa.x + wa.width - PANEL.w - gap));
  y = Math.max(wa.y + gap, Math.min(y, wa.y + wa.height - PANEL.h - gap));
  return r({ x, y, width: PANEL.w, height: PANEL.h });
}

function placePanel() {
  const b = bubble.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const target = panelBoundsFor(panelSize, b, wa), current = panel.getBounds();
  // Evita di cambiare lo stile della finestra nativa a ogni riapertura nello stesso punto.
  if (Object.keys(target).some(k => target[k] !== current[k])) {
    panel.setResizable(true); // con resizable:false Windows può ignorare il cambio di dimensione
    try { setBoundsExact(panel, target); } finally { panel.setResizable(false); }
  }
  panel.webContents.send('panel-size', panelSize);
  syncSnap();
}

// modalità 2: affianca la finestra sotto nei 2/3 a sinistra; uscendo dalla 2 (o chiudendo) la rimette com'era
function syncSnap() {
  if (!panelOpen || panelSize !== 2 || envs[mode].cfg.snapWindow === false) { snapper.restore(); return; }
  const p = screen.dipToScreenRect(panel, panel.getBounds());
  snapper.dock(p.x, p.y + p.height / 2);
}

function setPanelSize(n) {
  n = [1, 2, 3].includes(+n) ? +n : 1;
  panelSize = n;
  if (panelOpen) { placePanel(); panel.focus(); }
  return panelSize;
}

// da dove "esce" il pannello: centro della bolla, in coordinate relative alla card del pannello (inset 6px)
function panelOrigin() {
  const b = bubble.getBounds(), p = panel.getBounds();
  return { ox: Math.round(b.x + b.width / 2 - p.x - 6), oy: Math.round(b.y + b.height / 2 - p.y - 6) };
}

function showPanel() {
  placePanel();
  if (!panel.isVisible()) panel.show();
  panel.focus();
  panel.webContents.send('panel-shown', panelOrigin());
  if (pendingMeeting !== null) {
    panel.webContents.send('goto', { tab: 'cal', id: pendingMeeting });
    pendingMeeting = null;
  }
}

function finishPanelClose(seq) {
  // La chiusura precedente può finire dopo una riapertura o una seconda chiusura.
  if (panelOpen || seq !== panelSequence || closeTimer === null) return;
  clearTimeout(closeTimer);
  closeTimer = null;
  if (!panel.isDestroyed()) panel.hide();
}

function togglePanel(force) {
  const show = force !== undefined ? force : !panelOpen;
  if (show === panelOpen) { if (show && panelReady) panel.focus(); return; }
  panelOpen = show;
  const seq = ++panelSequence;
  lastTransition = Date.now();
  clearTimeout(closeTimer);
  closeTimer = null;
  bubble?.webContents.send('panel-open', show);
  if (show) {
    panelSize = 1; // da compatto si apre sempre in modalità 1
    if (panelReady) showPanel();
  } else {
    pendingMeeting = null;
    snapper.restore();
    if (!panelReady) { panel?.hide(); return; }
    // Il renderer conferma la fine della transizione. Il timer copre un renderer bloccato.
    closeTimer = setTimeout(() => finishPanelClose(seq), 400);
    panel.webContents.send('panel-closing', { ...panelOrigin(), seq });
  }
}

function sendPanel(ch, data) { if (panel && !panel.isDestroyed()) panel.webContents.send(ch, data); }

// ---------- "Procedi": bottino visibile + STOP ----------
// Mentre Gengar lavora sul PC un piccolo bot segue il cursore e racconta cosa fa; in alto c'è la pillola
// con Pausa/STOP. Ctrl+Alt+Q ferma tutto in qualsiasi momento (registrata solo durante il lavoro).
let bot = null;
const STOP_HOTKEY = 'Control+Alt+Q';
function onBotChange(snap) {
  const active = snap && ['running', 'paused'].includes(snap.phase);
  if (active && !bot) {
    try {
      const { createBotOverlay } = require('./bot/overlay');
      bot = createBotOverlay({ preloadPath: path.join(__dirname, 'preload.js'), onStop: () => X().stop(), onPause: on => X().pause(!!on) });
      bot.show();
    } catch (e) { console.error('[bot] overlay', e.message); }
    try { globalShortcut.register(STOP_HOTKEY, () => X().stop()); } catch {}
    if (panelOpen) togglePanel(false); // lascia lo schermo libero: si guarda il bot
  }
  if (bot && snap) bot.setState(snap.phase === 'paused' ? 'paused' : snap.phase === 'done' ? 'done' : ['error', 'stopped'].includes(snap.phase) ? 'error' : 'working');
  if (!active && bot) {
    try { globalShortcut.unregister(STOP_HOTKEY); } catch {}
    const b = bot; bot = null;
    setTimeout(() => { try { b.destroy(); } catch {} }, 2600);
    if (snap && ['done', 'error', 'stopped'].includes(snap.phase)) { if (isHidden()) setVis('float'); togglePanel(true); } // mostra l'esito
  }
}

function broadcastCal() {
  if (panel && !panel.isDestroyed()) panel.webContents.send('cal', calSnap());
}

// notifica Windows prima di una riunione; il clic apre il pannello sulla riunione nel Calendar
function notifyMeeting(ev, prep) {
  if (!Notification.isSupported()) return;
  const t = new Date(ev.start);
  const hhmm = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  const mins = Math.max(1, Math.round((t - Date.now()) / 60000));
  const body = prep && !prep.error
    ? [prep.oneLiner, prep.lastNote ? '🔁 Ultima call: ' + prep.lastNote.title : null].filter(Boolean).join('\n')
    : 'Apri GengaNote per la preparazione.';
  const n = new Notification({ title: `📅 Tra ${mins} min (${hhmm}): ${ev.title}`, body, silent: false });
  n.on('click', () => openOnMeeting(ev.id));
  n.show();
}
function openOnMeeting(id) {
  if (isHidden()) setVis('float');
  togglePanel(true);
  if (panelReady) panel.webContents.send('goto', { tab: 'cal', id });
  else pendingMeeting = id;
}

function broadcast() {
  const s = { ...E().snapshot(), mode };
  for (const w of [bubble, panel]) if (w && !w.isDestroyed()) w.webContents.send('state', s);
}

// Su Windows Electron scrive la voce "Run" senza virgolette: con spazi nel percorso
// (es. "OneDrive - Azienda") all'accesso il comando si spezza e l'app non parte. Le mettiamo noi.
const q = s => `"${s}"`;
const LOGIN = () => ({ path: q(process.execPath), args: [q(path.resolve(cfg.root))] });
function autoStartEnabled() {
  return app.getLoginItemSettings(LOGIN()).openAtLogin;
}
function setAutoStart(on) {
  app.setLoginItemSettings({ openAtLogin: on, ...LOGIN(), name: 'GengaNote' });
}

function bubbleMenu() {
  return Menu.buildFromTemplate([
    { label: 'Apri / chiudi pannello' + (activeHotkey ? '   (' + activeHotkey.replace('Control', 'Ctrl') + ')' : ''), click: () => togglePanel() },
    { label: E().syncing ? 'Sync in corso…' : 'Sincronizza Granola ora', enabled: !E().syncing, click: () => E().sync() },
    { label: (isHidden() ? 'Fai tornare Gengar' : "Nascondi Gengar nell'angolo") + (activeHideHotkey ? '   (' + activeHideHotkey.replace('Control', 'Ctrl') + ')' : ''), click: () => setHidden(!isHidden()) },
    { label: 'Fai sparire Gengar' + (activeHideHotkey ? '   (' + activeHideHotkey.replace('Control', 'Ctrl') + ', G)' : ''), click: () => setVis('gone') },
    { type: 'separator' },
    { label: 'Modalità Mock (dati finti per screenshot)', type: 'checkbox', checked: mode === 'mock', click: mi => setMode(mi.checked ? 'mock' : 'official') },
    { label: 'Apri cartella dati', click: () => shell.openPath(envs[mode].cfg.dataDir) },
    ...(envs[mode].cfg.vaultPath && envs[mode].cfg.vaultTodoFile ? [{ label: 'Apri To-Do nel vault', click: () => shell.openPath(path.join(envs[mode].cfg.vaultPath, envs[mode].cfg.vaultTodoFile)) }] : []),
    { label: 'Avvia con Windows', type: 'checkbox', checked: autoStartEnabled(), click: mi => setAutoStart(mi.checked) },
    { label: 'Riposiziona bolla', click: () => { const p = defaultBubblePos(); writeUI({ bubble: p }); if (isHidden()) setVis('float'); else { setBoundsExact(bubble, { ...p, width: BUBBLE, height: BUBBLE }); checkBubbleScale(); } } },
    { type: 'separator' },
    { label: 'Esci', click: () => { app.isQuitting = true; app.quit(); } },
  ]);
}

// ---------- IPC ----------
// Trascinamento seguito qui, leggendo il cursore reale ~60 volte al secondo: non dipende dal fatto
// che la pagina riceva ogni singolo movimento del mouse (con la finestra trasparente che si sposta
// sotto il cursore gli eventi a volte si perdono).
let drag = null;
function stopDragTimer() { if (drag) { clearInterval(drag.timer); clearTimeout(drag.safety); } }
ipcMain.handle('bubble:mode', () => (vis === 'peek' ? 'peek' : 'float'));
ipcMain.on('bubble:drag-start', () => {
  if (vis !== 'float' || !bubble || bubble.isDestroyed()) return;
  stopDragTimer();
  const [x, y] = bubble.getPosition(), c = screen.getCursorScreenPoint();
  drag = { x, y, cx: c.x, cy: c.y, moved: false };
  if (process.env.GENGA_DRAGLOG) logDrag({ start: true, x, y, cursor: c });
  drag.timer = setInterval(() => {
    if (!drag || !bubble || bubble.isDestroyed()) return;
    const p = screen.getCursorScreenPoint(), dx = p.x - drag.cx, dy = p.y - drag.cy;
    if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
    // setBounds con dimensione fissa (non setPosition): tra monitor con scala diversa Electron
    // altrimenti "gonfia" la finestra e il contenuto si rompe
    if (drag.moved) setBoundsExact(bubble, { x: Math.round(drag.x + dx), y: Math.round(drag.y + dy), width: BUBBLE, height: BUBBLE });
  }, 16);
  drag.safety = setTimeout(() => endDrag(true, 'safety-60s'), 60000); // se il rilascio non arriva mai
});
// diagnosi "Gengar non si sposta": registra i trascinamenti chiusi da eventi diversi dal normale rilascio
const dragLog = path.join(cfg.dataDir, 'drag.log');
function logDrag(o) {
  try {
    if (fs.existsSync(dragLog) && fs.statSync(dragLog).size > 200 * 1024) fs.renameSync(dragLog, dragLog + '.old');
    fs.appendFileSync(dragLog, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');
  } catch {}
}
function endDrag(cancelled, reason = 'main', ms = null, pageDist = null) {
  if (!drag) return;
  stopDragTimer();
  // se il processo era occupato (sync, diario) il timer può non aver visto il movimento:
  // decido click/trascinamento anche dalla posizione finale del cursore, così Gengar si sposta comunque
  const p = screen.getCursorScreenPoint(), dx = p.x - drag.cx, dy = p.y - drag.cy;
  // il timer non ha visto movimento: mi fido della posizione finale solo se anche la pagina ha visto il
  // puntatore muoversi col tasto premuto (altrimenti è un click letto in ritardo)
  const moved = drag.moved || (Math.hypot(dx, dy) > 4 && (pageDist === null || pageDist > 4));
  if (process.env.GENGA_DRAGLOG || reason !== 'pointerup' || (moved && !drag.moved)) logDrag({ reason, ms, pageDist, cancelled, timerSawMove: drag.moved, dx, dy, from: [drag.x, drag.y], bounds: bubble && !bubble.isDestroyed() ? bubble.getBounds() : null });
  if (moved && !drag.moved && bubble && !bubble.isDestroyed()) setBoundsExact(bubble, { x: Math.round(drag.x + dx), y: Math.round(drag.y + dy), width: BUBBLE, height: BUBBLE });
  drag = null;
  if (!bubble || bubble.isDestroyed()) return;
  if (moved) {
    const [x, y] = bubble.getPosition();
    writeUI({ bubble: { x, y } });
    if (panelOpen) placePanel();
    checkBubbleScale();
  } else if (!cancelled) {
    togglePanel(); // cursore rimasto fermo: era un click
  }
}
// diagnosi: cosa vede la pagina di Gengar (scala, dimensioni, tipo di puntatore) rispetto allo schermo reale
ipcMain.on('bubble:dbg', (_e, o) => { if (process.env.GENGA_DRAGLOG && bubble && !bubble.isDestroyed()) logDrag({ page: o, scale: screen.getDisplayMatching(bubble.getBounds()).scaleFactor, bounds: bubble.getBounds() }); });
ipcMain.on('bubble:drag-end', (_e, cancelled, reason, ms, pageDist) => endDrag(!!cancelled, String(reason || '?'), ms, Number.isFinite(pageDist) ? pageDist : null));
ipcMain.handle('bubble:panel-open', () => panelOpen); // dopo un ricaricamento la bolla riprende lo stato senza animazione
ipcMain.on('bubble:click', () => { if (isHidden()) setVis('float'); else togglePanel(); });
ipcMain.on('bubble:menu', () => bubbleMenu().popup({ window: bubble }));
ipcMain.on('panel:hide', () => togglePanel(false));
ipcMain.on('panel:closed', (e, seq) => {
  if (e.sender === panel.webContents) finishPanelClose(seq);
});
ipcMain.handle('panel:size', (_e, n) => (n === undefined ? panelSize : setPanelSize(n)));

ipcMain.handle('state:get', () => ({ ...E().snapshot(), mode }));
ipcMain.handle('mode:set', (_e, m) => setMode(m));
ipcMain.handle('todo:add', (_e, text) => E().addManual(text));
ipcMain.handle('todo:update', (_e, id, patch) => E().update(id, patch));
ipcMain.handle('todo:toggle', (_e, id) => E().toggle(id));
ipcMain.handle('todo:remove', (_e, id) => E().remove(id));
ipcMain.handle('todo:reorder', (_e, ids) => E().setRanks(ids));
ipcMain.handle('sync:now', () => E().sync());
ipcMain.handle('capture:paste', () => {
  const image = clipboard.readImage();
  return image.isEmpty() ? null : image.toPNG();
});
for (const op of ['analyze', 'confirm', 'reset']) {
  ipcMain.handle('capture:' + op, async (_e, input) => {
    if (input?.mode !== mode) return { error: 'La modalità è cambiata. Riapri la schermata.' };
    const env = envs[mode];
    env.capture ??= new Capture(env);
    try { return await env.capture[op](input); }
    catch (err) { return { error: err.code ? 'Scrittura non riuscita. Controlla la cartella di destinazione.' : err.message }; }
  });
}
ipcMain.handle('ask:get', () => A().snapshot());
ipcMain.handle('ask:send', (_e, text, model, files) => A().ask(text, model, files));
ipcMain.handle('ask:new', () => A().newChat());
ipcMain.handle('ask:open', (_e, id) => A().openChat(id));
ipcMain.handle('ask:pin', (_e, id, on) => A().setPinned(id, on));
ipcMain.handle('ask:cluster', (_e, id, cluster) => A().setCluster(id, cluster));
ipcMain.handle('ask:dismiss', (_e, id) => A().dismissSuggestion(id));
ipcMain.handle('notes:suggest', (_e, text) => E().suggestFolder(text).catch(() => null));
ipcMain.handle('notes:save', (_e, n) => { try { return { ok: true, path: E().saveNote(n) }; } catch (e) { return { ok: false, error: e.message }; } });
ipcMain.handle('notes:draft', (_e, d) => E().setDraft(d));
// albero degli appunti stile Notion + autosalvataggio sulla stessa pagina
const notesTry = fn => { try { return fn(); } catch (e) { return { ok: false, error: e.message }; } };
ipcMain.handle('notes:tree', () => notesTry(() => {
  const tree = E().notesTree();
  return { ok: true, tree, folders: E().folderPaths(tree) };
}));
ipcMain.handle('notes:open', (_e, rel) => notesTry(() => ({ ok: true, note: E().vault.open(rel) })));
ipcMain.handle('notes:write', (_e, n) => notesTry(() => E().vault.write(n)));
ipcMain.handle('notes:mkdir', (_e, { parent, name }) => notesTry(() => ({ ok: true, path: E().vault.mkdir(parent, name) })));
ipcMain.handle('notes:reveal', (_e, rel) => notesTry(() => {
  const c = E().cfg, file = E().vault.abs(rel || '');
  shell.openExternal('obsidian://open?vault=' + encodeURIComponent(path.basename(c.vaultPath)) + '&file=' + encodeURIComponent(path.relative(c.vaultPath, file).split(path.sep).join('/')));
  return { ok: true };
}));
ipcMain.handle('cal:get', () => calSnap());
ipcMain.handle('diary:make', (_e, day) => { D().request(day, { force: true }); });
ipcMain.handle('diary:open', (_e, day) => { const f = D().diaryFile(day); if (f && fs.existsSync(f)) shell.openPath(f); });
ipcMain.handle('min:make', (_e, id, force) => { M().request(id, { force: !!force }); });
ipcMain.handle('clip:write', (_e, o) => { clipboard.write({ text: String(o?.text || ''), html: o?.html ? String(o.html) : undefined }); return true; });
ipcMain.handle('cal:refresh', () => C().refresh());
ipcMain.handle('cal:create', (_e, ev) => C().create(ev || {}).catch(e => ({ ok: false, error: e.message })));
ipcMain.handle('cal:delete', (_e, id) => C().remove(id).catch(e => ({ ok: false, error: e.message })));
ipcMain.handle('cal:prep', (_e, id, force) => C().prep(id, { force: !!force }));
ipcMain.handle('act:get', () => X().snapshot());
ipcMain.handle('act:plan', (_e, id, hint) => X().plan(id, hint || ''));
ipcMain.handle('act:execute', (_e, extra) => X().execute(extra || ''));
ipcMain.handle('act:stop', () => X().stop());
ipcMain.handle('act:pause', (_e, on) => X().pause(!!on));
ipcMain.handle('act:dismiss', () => X().dismiss());
ipcMain.handle('act:target', (_e, id, target) => X().setTarget(id, target));
ipcMain.handle('open:url', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });

// ---------- avvio ----------
app.whenReady().then(() => {
  createBubble();
  createPanel();

  // v3: riscrive una volta la voce di avvio (virgolette + nuovo nome GengaNote, toglie la vecchia
  // "Brain To-Do"); dopo rispetta la scelta dal menu
  if (readUI().autoStartConfigured !== 3) {
    app.setLoginItemSettings({ openAtLogin: false, ...LOGIN(), name: 'Brain To-Do' });
    if (cfg.autoStart) setAutoStart(true);
    writeUI({ autoStartConfigured: 3 });
  }

  // scorciatoia globale apri/chiudi (fallback se già occupata da un'altra app)
  for (const k of [cfg.hotkey, 'Alt+G', 'Control+Alt+B']) {
    try { if (globalShortcut.register(k, onMainHotkey)) { activeHotkey = k; break; } } catch {}
  }
  for (const k of [cfg.hideHotkey, 'Control+Alt+G', 'Control+Alt+H']) {
    if (!k || k === activeHotkey) continue;
    try { if (globalShortcut.register(k, onHideHotkey)) { activeHideHotkey = k; break; } } catch {}
  }
  console.log('[hotkey] pannello:', activeHotkey || 'nessuna', '| nascondi:', activeHideHotkey || 'nessuna');

  setTimeout(() => engine.sync(), 5000);
  syncTimer = setInterval(() => engine.sync(), cfg.syncMinutes * 60 * 1000);
  setInterval(broadcast, 60 * 1000); // aggiorna "x min fa" e urgenze al cambio giorno
  // calendario: il controllo prep/notifiche riguarda sempre i dati veri
  const cal = envs.official.cal;
  setTimeout(() => cal.refresh(), 3000);
  setInterval(() => cal.tick(notifyMeeting), 60 * 1000);
  // minute: quelle mancanti degli ultimi giorni all'avvio, poi dopo ogni sync Granola (Haiku, una alla volta)
  const minutes = envs.official.minutes;
  setTimeout(() => minutes.backfill(), 20000);
  engine.on('synced', () => minutes.backfill());
  // diario delle diaryTime (default 17:30): prima un sync Granola e le minute, poi Haiku scrive diario e schede persona
  const diary = envs.official.diary;
  const beforeDiary = async () => { await engine.sync(); minutes.backfill(); await minutes.queue; };
  setTimeout(() => diary.tick(beforeDiary), 60000);
  setInterval(() => diary.tick(beforeDiary), 60 * 1000);
});

// dopo standby / sblocco / cambio monitor: rimetti la bolla in primo piano, al posto giusto, e ridisegnala
function healBubble() {
  if (!bubble || bubble.isDestroyed() || drag) return;
  if (vis === 'gone') { if (bubble.isVisible()) bubble.hide(); return; } // sparito resta sparito
  clearTimeout(modeTimer); // se un cambio modalità era a metà, lo completiamo qui sotto
  lastTransition = Date.now();
  bubble.setAlwaysOnTop(true, 'screen-saver');
  setBoundsExact(bubble, vis === 'peek' ? peekBounds() : floatBounds());
  if (!bubble.isVisible()) bubble.showInactive();
  bubble.webContents.invalidate();
  bubble.webContents.send('heal', vis === 'peek' ? 'peek' : 'float'); // riallinea la modalità senza animazioni
  checkBubbleScale();
}
app.whenReady().then(() => {
  for (const ev of ['resume', 'unlock-screen']) powerMonitor.on(ev, () => setTimeout(healBubble, 1500));
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, () => setTimeout(healBubble, 500));
  setInterval(() => {
    if (!bubble || bubble.isDestroyed()) return recreateBubble();
    if (drag || vis === 'gone') return;
    bubble.setAlwaysOnTop(true, 'screen-saver'); // Windows a volte toglie il "sempre in primo piano"
    watchBubble();
  }, 5000);
});

// rilanciare l'app (npm start / icona) la fa sempre ricomparire: via d'uscita anche se le scorciatoie non funzionano
app.on('second-instance', () => { if (isHidden()) setVis('float'); togglePanel(true); });
app.on('before-quit', () => {
  app.isQuitting = true;
  for (const env of Object.values(envs)) { try { env.engine.flushVaultMirror(); } catch {} }
});
app.on('will-quit', () => {
  for (const env of Object.values(envs)) { try { env.actions.stop(); } catch {} } globalShortcut.unregisterAll(); clearInterval(syncTimer); snapper.stop(); });
app.on('window-all-closed', e => e.preventDefault());
