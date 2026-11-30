'use strict';
// Overlay "bot" mentre un agente controlla mouse e tastiera.
// - finestra "bot": piccola, trasparente, click-through, segue il cursore
// - finestra "pill": barra in alto al centro (primary workArea) con narrazione, timer, Pausa e STOP
// Entrambe caricano la stessa pagina renderer/bot.html (modalità via ?mode=bot|pill).

const path = require('path');
const { BrowserWindow, ipcMain, screen } = require('electron');

const PAGE = path.join(__dirname, '..', 'renderer', 'bot.html');

const BOT_W = 320;
const BOT_H = 120;
const BOT_SIZE = 44;
const BUBBLE_W = 260;
const BUBBLE_H = 72;
const OFFSET = 18;        // distanza del bot dal cursore
const TICK_MS = 16;
const PILL_W = 360;
const PILL_H = 52;
const PILL_TOP = 8;
const DONE_HIDE_MS = 2500;
const STATES = ['working', 'paused', 'done', 'error'];

// webContents.id -> istanza, per instradare i pulsanti della pill senza ambiguità
const instances = new Map();
let ipcInstalled = false;

function installIpc() {
  if (ipcInstalled || ipcMain.listenerCount('bot:stop') > 0) { ipcInstalled = true; return; }
  ipcInstalled = true;
  ipcMain.on('bot:pause', (e, paused) => {
    const inst = instances.get(e.sender.id);
    if (inst) inst._pause(!!paused);
  });
  ipcMain.on('bot:stop', (e) => {
    const inst = instances.get(e.sender.id);
    if (inst) inst._stop();
  });
}

// Posizione della finestra "bot" data la posizione del cursore (DIP) e la workArea del display.
// Il bot sta a destra/sotto del cursore; si gira a sinistra vicino al bordo destro, sopra vicino al bordo
// inferiore. Il fumetto sta sopra il bot se c'è spazio, altrimenti sotto.
function layoutFor(cursor, wa) {
  const flipX = cursor.x + OFFSET + BUBBLE_W > wa.x + wa.width;
  const flipY = cursor.y + OFFSET + BOT_SIZE > wa.y + wa.height;
  const botLeft = flipX ? cursor.x - OFFSET - BOT_SIZE : cursor.x + OFFSET;
  const botTop = flipY ? cursor.y - OFFSET - BOT_SIZE : cursor.y + OFFSET;
  const bubbleUp = botTop - BUBBLE_H - 4 >= wa.y;
  // posizione del bot dentro la finestra
  const botWinX = flipX ? BOT_W - BOT_SIZE : 0;
  const botWinY = bubbleUp ? BOT_H - BOT_SIZE : 4;
  return {
    x: Math.round(botLeft - botWinX),
    y: Math.round(botTop - botWinY),
    flipX,
    bubbleUp,
  };
}

// Su Windows con DPI misti setBounds può essere riscalato: si riprova finché la geometria torna.
function setBoundsExact(win, r) {
  for (let i = 0; i < 3; i++) {
    win.setBounds(r);
    const b = win.getBounds();
    if (b.x === r.x && b.y === r.y && b.width === r.width && b.height === r.height) return;
  }
}

function makeOverlay({ preloadPath, onStop, onPause }) {
  let botWin = null;
  let pillWin = null;
  let botLoaded = false;
  let pillLoaded = false;
  let followTimer = null;
  let doneTimer = null;
  let destroyed = false;
  let startedAt = null;
  let lastText = '';
  let lastState = 'working';
  let lastLayout = { flipX: false, bubbleUp: false };
  let lastPos = null;

  const self = {
    show,
    hide,
    say,
    setState,
    clickPulse,
    destroy,
    _pause,
    _stop,
  };

  function webPrefs() {
    return { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true };
  }

  function send(win, loaded, ch, payload) {
    if (!win || win.isDestroyed() || !loaded) return;
    win.webContents.send(ch, payload);
  }

  function pushSnapshot(win, isBot) {
    if (startedAt != null) send(win, true, 'bot:show', { startedAt });
    send(win, true, 'bot:state', { state: lastState });
    if (lastText) send(win, true, 'bot:say', { text: lastText });
    if (isBot) send(win, true, 'bot:layout', lastLayout);
  }

  function pillPlace() {
    if (!pillWin || pillWin.isDestroyed()) return;
    const wa = screen.getPrimaryDisplay().workArea;
    const r = {
      x: wa.x + Math.round((wa.width - PILL_W) / 2),
      y: wa.y + PILL_TOP,
      width: PILL_W,
      height: PILL_H,
    };
    setBoundsExact(pillWin, r);
  }

  function ensureWindows() {
    if (!botWin || botWin.isDestroyed()) {
      botWin = new BrowserWindow({
        width: BOT_W,
        height: BOT_H,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        focusable: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        show: false,
        webPreferences: webPrefs(),
      });
      botWin.setAlwaysOnTop(true, 'screen-saver');
      botWin.setIgnoreMouseEvents(true);
      botLoaded = false;
      const id = botWin.webContents.id;
      instances.set(id, self);
      botWin.on('closed', () => { instances.delete(id); botWin = null; botLoaded = false; });
      botWin.webContents.on('did-finish-load', () => { botLoaded = true; pushSnapshot(botWin, true); });
      botWin.loadFile(PAGE, { query: { mode: 'bot' } });
    }
    if (!pillWin || pillWin.isDestroyed()) {
      pillWin = new BrowserWindow({
        width: PILL_W,
        height: PILL_H,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        focusable: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        closable: false,
        show: false,
        webPreferences: webPrefs(),
      });
      pillWin.setAlwaysOnTop(true, 'screen-saver');
      pillLoaded = false;
      const id = pillWin.webContents.id;
      instances.set(id, self);
      pillWin.on('closed', () => { instances.delete(id); pillWin = null; pillLoaded = false; });
      pillWin.webContents.on('did-finish-load', () => { pillLoaded = true; pushSnapshot(pillWin, false); });
      pillWin.loadFile(PAGE, { query: { mode: 'pill' } });
    }
  }

  function followTick() {
    if (!botWin || botWin.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const wa = screen.getDisplayNearestPoint(cursor).workArea;
    const L = layoutFor(cursor, wa);
    if (L.flipX !== lastLayout.flipX || L.bubbleUp !== lastLayout.bubbleUp) {
      lastLayout = { flipX: L.flipX, bubbleUp: L.bubbleUp };
      send(botWin, botLoaded, 'bot:layout', lastLayout);
    }
    if (!lastPos || lastPos.x !== L.x || lastPos.y !== L.y) {
      lastPos = { x: L.x, y: L.y };
      setBoundsExact(botWin, { x: L.x, y: L.y, width: BOT_W, height: BOT_H });
    }
  }

  function startFollow() {
    if (followTimer) return;
    lastPos = null;
    followTimer = setInterval(followTick, TICK_MS);
    followTick();
  }

  function stopFollow() {
    if (followTimer) clearInterval(followTimer);
    followTimer = null;
  }

  function show() {
    if (destroyed) return;
    installIpc();
    if (lastState === 'done') { lastState = 'working'; }
    if (startedAt == null) startedAt = Date.now();
    ensureWindows();
    pillPlace();
    if (botWin && !botWin.isDestroyed()) botWin.showInactive();
    if (pillWin && !pillWin.isDestroyed()) pillWin.showInactive();
    send(pillWin, pillLoaded, 'bot:show', { startedAt });
    send(botWin, botLoaded, 'bot:show', { startedAt });
    startFollow();
  }

  function hide() {
    stopFollow();
    if (doneTimer) clearTimeout(doneTimer);
    doneTimer = null;
    if (botWin && !botWin.isDestroyed()) botWin.hide();
    if (pillWin && !pillWin.isDestroyed()) pillWin.hide();
  }

  function say(text) {
    if (destroyed) return;
    lastText = String(text == null ? '' : text).slice(0, 300);
    send(botWin, botLoaded, 'bot:say', { text: lastText });
    send(pillWin, pillLoaded, 'bot:say', { text: lastText });
  }

  function setState(state) {
    if (destroyed || !STATES.includes(state)) return;
    lastState = state;
    if (doneTimer) clearTimeout(doneTimer);
    doneTimer = null;
    send(botWin, botLoaded, 'bot:state', { state });
    send(pillWin, pillLoaded, 'bot:state', { state });
    if (state === 'done') {
      doneTimer = setTimeout(() => { doneTimer = null; hide(); }, DONE_HIDE_MS);
    }
  }

  function clickPulse() {
    if (destroyed) return;
    send(botWin, botLoaded, 'bot:click', {});
  }

  function _pause(paused) {
    setState(paused ? 'paused' : 'working');
    if (typeof onPause === 'function') onPause(paused);
  }

  function _stop() {
    if (typeof onStop === 'function') onStop();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopFollow();
    if (doneTimer) clearTimeout(doneTimer);
    doneTimer = null;
    for (const w of [botWin, pillWin]) {
      if (w && !w.isDestroyed()) {
        instances.delete(w.webContents.id);
        w.destroy();
      }
    }
    botWin = null;
    pillWin = null;
    startedAt = null;
  }

  return self;
}

function createBotOverlay(opts = {}) {
  return makeOverlay(opts);
}

module.exports = { createBotOverlay };
