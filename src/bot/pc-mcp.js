#!/usr/bin/env node
// pc-mcp.js - server MCP (stdio, JSON-RPC 2.0, un messaggio JSON per riga) per far operare il PC
// all'agente in modo VISIBILE. Solo moduli Node built-in. Log solo su stderr.
// Helper: gui.ps1 (host persistente per mouse/tastiera/finestre), office.ps1 (COM per Outlook/Excel/PowerPoint).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'pc', version: '1.0.0' };
const BOT_DIR = path.resolve(process.env.GENGA_BOT_DIR || path.join(os.homedir(), '.genganote-bot'));
const STOP_FLAG = path.join(BOT_DIR, 'stop');
const PAUSE_FLAG = path.join(BOT_DIR, 'pause');
const LOG_FILE = path.join(BOT_DIR, 'actions.log');
const STATUS_FILE = path.join(BOT_DIR, 'status.json');
const BACKUP_DIR = path.join(BOT_DIR, 'backups');
const TMP_DIR = path.join(BOT_DIR, 'tmp');
const STOP_MSG = "Fermato dall'utente: interrompi subito il lavoro.";
const PAUSE_MAX_MS = 10 * 60 * 1000;
const SHOT_MAX_SIDE = 1366;
const PS_BASE_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

for (const d of [BOT_DIR, BACKUP_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------- utilita' ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => process.stderr.write(`[pc-mcp] ${a.join(' ')}\n`);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const textResult = (text) => ({ content: [{ type: 'text', text }] });
const errResult = (text) => ({ content: [{ type: 'text', text }], isError: true });
const jsonResult = (obj) => textResult(JSON.stringify(obj, null, 2));

function num(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Parametro "${name}" mancante o non numerico`);
  return Math.round(v);
}
function str(v, name) {
  if (typeof v !== 'string' || v === '') throw new Error(`Parametro "${name}" mancante o vuoto`);
  return v;
}
function bool(v) { return v === true; }
function joinList(v) { return Array.isArray(v) ? v.join('; ') : v; }
function existingFile(p) {
  const abs = path.resolve(str(p, 'path'));
  if (!fs.existsSync(abs)) throw new Error(`File non trovato: ${abs}`);
  return abs;
}
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
// Copia di sicurezza prima di ogni modifica a un file. Ritorna il percorso della copia.
function backupFile(abs) {
  let dest = path.join(BACKUP_DIR, `${stamp()}-${path.basename(abs)}`);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(BACKUP_DIR, `${stamp()}-${i}-${path.basename(abs)}`);
  fs.copyFileSync(abs, dest);
  return dest;
}

// ---------- stato visibile e log ----------
function writeStatus(tool, say) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ t: new Date().toISOString(), tool, say }));
  } catch (e) { log('status:', e.message); }
}
function appendLog(tool, args, ok, err) {
  try {
    const entry = { t: new Date().toISOString(), tool, args: JSON.stringify(args ?? {}).slice(0, 300), ok };
    if (!ok) entry.error = String(err).slice(0, 300);
    fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
  } catch (e) { log('log:', e.message); }
}

// Controllo prima di ogni chiamata: stop = blocco immediato; pause = attesa (max 10 min).
async function checkFlags() {
  if (fs.existsSync(STOP_FLAG)) return STOP_MSG;
  if (fs.existsSync(PAUSE_FLAG)) {
    const t0 = Date.now();
    while (fs.existsSync(PAUSE_FLAG)) {
      if (fs.existsSync(STOP_FLAG)) return STOP_MSG;
      if (Date.now() - t0 > PAUSE_MAX_MS) {
        return "Pausa troppo lunga (oltre 10 minuti): chiamata annullata. Riprova quando l'utente riprende.";
      }
      await sleep(300);
    }
    if (fs.existsSync(STOP_FLAG)) return STOP_MSG;
  }
  return null;
}

// ---------- host GUI persistente (gui.ps1) ----------
const gui = { proc: null, buf: '', seq: 0, pending: new Map() };

function guiProc() {
  if (gui.proc && gui.proc.exitCode === null && !gui.proc.killed) return gui.proc;
  const proc = spawn('powershell.exe', [...PS_BASE_ARGS, '-File', path.join(__dirname, 'gui.ps1')], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  gui.proc = proc;
  gui.buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    gui.buf += chunk;
    let nl;
    while ((nl = gui.buf.indexOf('\n')) >= 0) {
      const line = gui.buf.slice(0, nl).trim();
      gui.buf = gui.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log('gui (non JSON):', line.slice(0, 200)); continue; }
      const cb = gui.pending.get(msg.id);
      if (cb) { gui.pending.delete(msg.id); cb(msg); }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => log('gui:', String(d).trim().slice(0, 500)));
  proc.stdin.on('error', (e) => log('gui stdin:', e.message));
  proc.on('error', (e) => log('gui spawn:', e.message));
  proc.on('exit', (code) => {
    log('host GUI terminato, codice', code);
    if (gui.proc === proc) gui.proc = null;
    for (const [id, cb] of gui.pending) cb({ id, ok: false, error: 'Host GUI terminato inaspettatamente' });
    gui.pending.clear();
  });
  return proc;
}

function guiCall(op, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const proc = guiProc();
    const id = ++gui.seq;
    const timer = setTimeout(() => {
      gui.pending.delete(id);
      reject(new Error(`Timeout (${op}) dopo ${Math.round(timeoutMs / 1000)} s`));
      try { proc.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    gui.pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error || 'Errore GUI'));
    });
    try {
      proc.stdin.write(JSON.stringify({ id, op, ...params }) + '\n');
    } catch (e) {
      clearTimeout(timer);
      gui.pending.delete(id);
      reject(e);
    }
  });
}

// ---------- operazioni Office (office.ps1, una invocazione per chiamata) ----------
function officeCall(op, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomBytes(6).toString('hex');
    const argsFile = path.join(TMP_DIR, `off-${id}.json`);
    const resFile = path.join(TMP_DIR, `off-${id}.res.json`);
    const cleanup = () => { for (const f of [argsFile, resFile]) { try { fs.unlinkSync(f); } catch { /* ignore */ } } };
    let done = false;
    let timer = null;
    const finish = (fn) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    fs.writeFileSync(argsFile, JSON.stringify({ ...args, op, resultFile: resFile }), 'utf8');
    const ps = spawn('powershell.exe', [...PS_BASE_ARGS, '-STA', '-File', path.join(__dirname, 'office.ps1'), '-ArgsFile', argsFile], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    ps.stderr.setEncoding('utf8');
    ps.stderr.on('data', (d) => { stderr += d; });
    timer = setTimeout(() => {
      try { ps.kill(); } catch { /* ignore */ }
      finish(() => { cleanup(); reject(new Error(`Timeout (${op}) dopo ${Math.round(timeoutMs / 1000)} s: Office potrebbe essere bloccato da una finestra di dialogo.`)); });
    }, timeoutMs);
    ps.on('error', (e) => finish(() => { cleanup(); reject(e); }));
    ps.on('close', () => finish(() => {
      let res = null;
      try { res = JSON.parse(fs.readFileSync(resFile, 'utf8').replace(/^﻿/, '')); } catch { /* nessun risultato */ }
      cleanup();
      if (!res) return reject(new Error(`Nessun risultato da office.ps1 (${op}). ${stderr.trim().slice(0, 500)}`));
      if (res.ok) resolve(res.result);
      else reject(new Error(res.error || 'Errore Office'));
    }));
  });
}

// ---------- coordinate: screenshot -> pixel fisici ----------
// lastShot = rect fisico del monitor e dimensioni dello screenshot dell'ultima cattura.
let lastShot = null;
function toPhys(x, y) {
  if (!lastShot) return { x: Math.round(x), y: Math.round(y) };
  return {
    x: lastShot.x + Math.round((x * lastShot.w) / lastShot.sw),
    y: lastShot.y + Math.round((y * lastShot.h) / lastShot.sh),
  };
}
function physPoint(a, xk = 'x', yk = 'y') {
  const p = toPhys(num(a[xk], xk), num(a[yk], yk));
  return p;
}

// ---------- tool ----------
const TOOLS = [
  {
    name: 'screenshot',
    description: 'Cattura un monitor (default: quello con il cursore) e restituisce l\'immagine. Le coordinate di click, move, drag e scroll successive vanno espresse in PIXEL DI QUESTO SCREENSHOT. Il testo di risposta indica indice monitor, rettangolo fisico e fattore di scala.',
    inputSchema: {
      type: 'object',
      properties: { monitor: { type: 'integer', minimum: 0, description: 'Indice del monitor (vedi list_monitors)' } },
      additionalProperties: false,
    },
    say: (a) => `Screenshot${a.monitor != null ? ` del monitor ${a.monitor}` : ''}`,
    run: async (a) => {
      const r = await guiCall('screenshot', a.monitor != null ? { monitor: num(a.monitor, 'monitor') } : {});
      lastShot = { x: r.rect.x, y: r.rect.y, w: r.rect.w, h: r.rect.h, sw: r.sw, sh: r.sh };
      const scale = (r.rect.w / r.sw).toFixed(3);
      const c = r.cursor;
      const curText = c.inside
        ? `Cursore a (${Math.round(((c.x - r.rect.x) * r.sw) / r.rect.w)}, ${Math.round(((c.y - r.rect.y) * r.sh) / r.rect.h)}) in pixel screenshot.`
        : 'Cursore su un altro monitor.';
      const text = `Monitor ${r.mon}${r.primary ? ' (primario)' : ''}: rettangolo fisico x=${r.rect.x} y=${r.rect.y} ${r.rect.w}x${r.rect.h}. ` +
        `Screenshot ${r.sw}x${r.sh} px; 1 px screenshot = ${scale} px fisici (fattore di scala). ` +
        `Le coordinate dei tool sono in pixel dello screenshot. ${curText}`;
      return { content: [{ type: 'image', data: r.png, mimeType: 'image/png' }, { type: 'text', text }] };
    },
  },
  {
    name: 'list_monitors',
    description: 'Elenca i monitor: indice, rettangolo fisico (x, y, w, h) e se e\' il primario.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    say: () => 'Elenco dei monitor',
    run: async () => jsonResult(await guiCall('monitors')),
  },
  {
    name: 'move_mouse',
    description: 'Sposta il mouse in modo animato (circa 350 ms) fino al punto (coordinate dello screenshot). Non clicca.',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'number', description: 'X in pixel dello screenshot' }, y: { type: 'number', description: 'Y in pixel dello screenshot' } },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    say: (a) => `Sposto il mouse su (${a.x}, ${a.y})`,
    run: async (a) => {
      const p = physPoint(a);
      await guiCall('move', p, 10000);
      return textResult(`Mouse spostato in (${a.x}, ${a.y}) [fisico ${p.x}, ${p.y}]`);
    },
  },
  {
    name: 'click',
    description: 'Sposta il mouse in modo animato sul punto e clicca (sinistro di default). Coordinate in pixel dello screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X in pixel dello screenshot' },
        y: { type: 'number', description: 'Y in pixel dello screenshot' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Pulsante (default left)' },
        double: { type: 'boolean', description: 'Doppio clic' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
    say: (a) => `Clic${a.button === 'right' ? ' destro' : a.button === 'middle' ? ' centrale' : ''}${a.double ? ' doppio' : ''} su (${a.x}, ${a.y})`,
    run: async (a) => {
      const p = physPoint(a);
      const button = ['left', 'right', 'middle'].includes(a.button) ? a.button : 'left';
      await guiCall('click', { ...p, button, double: bool(a.double) }, 15000);
      return textResult(`Clic ${button}${a.double ? ' doppio' : ''} su (${a.x}, ${a.y})`);
    },
  },
  {
    name: 'drag',
    description: 'Trascina con il pulsante sinistro da un punto a un altro (movimento animato). Coordinate in pixel dello screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
      additionalProperties: false,
    },
    say: (a) => `Trascino da (${a.x1}, ${a.y1}) a (${a.x2}, ${a.y2})`,
    run: async (a) => {
      const s = toPhys(num(a.x1, 'x1'), num(a.y1, 'y1'));
      const e = toPhys(num(a.x2, 'x2'), num(a.y2, 'y2'));
      await guiCall('drag', { x1: s.x, y1: s.y, x2: e.x, y2: e.y }, 20000);
      return textResult(`Trascinato da (${a.x1}, ${a.y1}) a (${a.x2}, ${a.y2})`);
    },
  },
  {
    name: 'scroll',
    description: 'Rotella del mouse nel punto indicato. amount = numero di tacche: positivo verso l\'alto, negativo verso il basso.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' }, y: { type: 'number' },
        amount: { type: 'integer', description: 'Tacche: negativo = giu\'' },
      },
      required: ['x', 'y', 'amount'],
      additionalProperties: false,
    },
    say: (a) => `Scorro ${a.amount < 0 ? 'giu\'' : 'su'} in (${a.x}, ${a.y})`,
    run: async (a) => {
      const p = physPoint(a);
      await guiCall('scroll', { ...p, amount: num(a.amount, 'amount') }, 15000);
      return textResult(`Scorso di ${a.amount} tacche in (${a.x}, ${a.y})`);
    },
  },
  {
    name: 'type_text',
    description: 'Digita del testo nella finestra che ha il focus (carattere per carattere, accenti inclusi; \\n preme Invio).',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Testo da digitare' } },
      required: ['text'],
      additionalProperties: false,
    },
    say: (a) => {
      const t = String(a.text ?? '').replace(/\s+/g, ' ');
      return `Scrivo: ${t.slice(0, 40)}${t.length > 40 ? '...' : ''}`;
    },
    run: async (a) => {
      if (typeof a.text !== 'string') throw new Error('Parametro "text" mancante');
      await guiCall('type', { text: a.text, delay: 8 }, Math.max(30000, a.text.length * 25 + 10000));
      return textResult(`Digitati ${a.text.length} caratteri`);
    },
  },
  {
    name: 'key',
    description: 'Preme una combinazione di tasti, es. "ctrl+s", "alt+tab", "enter", "win+r", "ctrl+shift+esc", "f2".',
    inputSchema: {
      type: 'object',
      properties: { combo: { type: 'string', description: 'Combinazione, tasti separati da +' } },
      required: ['combo'],
      additionalProperties: false,
    },
    say: (a) => `Premo ${a.combo}`,
    run: async (a) => {
      await guiCall('key', { combo: str(a.combo, 'combo') });
      return textResult(`Premuto ${a.combo}`);
    },
  },
  {
    name: 'wait',
    description: 'Attende un numero di millisecondi (max 10000).',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 0, maximum: 10000 } },
      required: ['ms'],
      additionalProperties: false,
    },
    say: (a) => `Attendo ${a.ms} ms`,
    run: async (a) => {
      const ms = num(a.ms, 'ms');
      if (ms < 0 || ms > 10000) throw new Error('ms deve essere tra 0 e 10000');
      await sleep(ms);
      return textResult(`Atteso ${ms} ms`);
    },
  },
  {
    name: 'open_path',
    description: 'Apre un file, una cartella o un URL con l\'applicazione predefinita (Start-Process). Ritorna dopo 1.5 s.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Percorso file, cartella o URL' } },
      required: ['path'],
      additionalProperties: false,
    },
    say: (a) => `Apro ${path.basename(String(a.path ?? ''))}`,
    run: async (a) => {
      const p = str(a.path, 'path');
      await guiCall('open', { path: p });
      await sleep(1500);
      return textResult(`Aperto: ${p}`);
    },
  },
  {
    name: 'list_windows',
    description: 'Elenca le finestre visibili: titolo, processo, hwnd, rettangolo fisico e stato minimizzato.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    say: () => 'Elenco delle finestre',
    run: async () => jsonResult(await guiCall('windows')),
  },
  {
    name: 'focus_window',
    description: 'Porta in primo piano una finestra (ripristinandola se minimizzata), per hwnd oppure per parte del titolo.',
    inputSchema: {
      type: 'object',
      properties: {
        hwnd: { type: 'integer', description: 'hwnd ottenuto da list_windows' },
        title_contains: { type: 'string', description: 'Parte del titolo della finestra' },
      },
      additionalProperties: false,
    },
    say: (a) => `Porto in primo piano: ${a.title_contains ?? `finestra ${a.hwnd}`}`,
    run: async (a) => {
      if (a.hwnd == null && !a.title_contains) throw new Error('Serve hwnd oppure title_contains');
      const r = await guiCall('focus', { hwnd: a.hwnd ?? null, title_contains: a.title_contains ?? null });
      return jsonResult(r);
    },
  },
  {
    name: 'outlook_mail',
    description: 'Prepara un\'email in Outlook come BOZZA aperta a schermo. Non invia mai: l\'invio lo fa sempre l\'utente.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { description: 'Destinatari (stringa separata da ; oppure array)', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        cc: { description: 'Copia conoscenza', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        subject: { type: 'string' },
        body: { type: 'string' },
        html: { type: 'boolean', description: 'Il corpo e\' HTML' },
        attachments: { type: 'array', items: { type: 'string' }, description: 'Percorsi dei file da allegare' },
      },
      required: ['to', 'subject', 'body'],
      additionalProperties: false,
    },
    say: (a) => `Preparo la bozza per ${joinList(a.to)}`,
    run: async (a) => {
      const attachments = (a.attachments || []).map((p) => existingFile(p));
      const r = await officeCall('outlook_mail', {
        to: str(joinList(a.to), 'to'), cc: a.cc ? joinList(a.cc) : undefined,
        subject: String(a.subject ?? ''), body: String(a.body ?? ''), html: bool(a.html),
        attachments, send: false, // MAI inviare: bozza aperta, l'invio lo fa l'utente
      });
      return jsonResult(r);
    },
  },
  {
    name: 'outlook_find_mail',
    description: 'Cerca nella posta in arrivo (sola lettura) per oggetto o mittente, negli ultimi N giorni. Ritorna entryId, mittente, oggetto, data e primi 500 caratteri del corpo.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Testo da cercare in oggetto o mittente' },
        days: { type: 'number', description: 'Giorni indietro (default 7)' },
        max: { type: 'integer', minimum: 1, description: 'Numero massimo di risultati (default 10)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    say: (a) => `Cerco nelle email: ${a.query}`,
    run: async (a) => jsonResult(await officeCall('outlook_find_mail', {
      query: String(a.query ?? ''), days: a.days ?? 7, max: a.max ?? 10,
    })),
  },
  {
    name: 'outlook_reply',
    description: 'Risponde a un\'email trovata con outlook_find_mail (entryId). Il testo viene inserito in cima alla risposta. Crea sempre una BOZZA aperta a schermo, non invia mai.',
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string' },
        body: { type: 'string', description: 'Testo della risposta (plain text)' },
        replyAll: { type: 'boolean' },
      },
      required: ['entryId', 'body'],
      additionalProperties: false,
    },
    say: () => 'Preparo la bozza di risposta',
    run: async (a) => {
      return jsonResult(await officeCall('outlook_reply', {
        entryId: str(a.entryId, 'entryId'), body: String(a.body ?? ''), replyAll: bool(a.replyAll), send: false,
      }));
    },
  },
  {
    name: 'excel_read',
    description: 'Legge valori da un foglio Excel (apre il file visibile se non e\' gia\' aperto). Max 2000 celle. Ritorna matrice di valori, nomi dei fogli e used range.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Percorso .xlsx/.xlsm' },
        sheet: { description: 'Nome o indice (1-based) del foglio; default foglio attivo', oneOf: [{ type: 'string' }, { type: 'integer' }] },
        range: { type: 'string', description: 'Intervallo es. "A1:D20"; default used range' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    say: (a) => `Apro Excel: ${path.basename(String(a.path ?? ''))}`,
    run: async (a) => jsonResult(await officeCall('excel_read', {
      path: existingFile(a.path), sheet: a.sheet, range: a.range,
    })),
  },
  {
    name: 'excel_write',
    description: 'Scrive celle in un foglio Excel (valori o formule che iniziano con "="), salva e ritorna il percorso del backup. Il file viene mostrato aperto.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        sheet: { description: 'Nome o indice del foglio; default foglio attivo', oneOf: [{ type: 'string' }, { type: 'integer' }] },
        cells: {
          type: 'object',
          description: 'Mappa indirizzo -> valore, es. {"B4": "=SUM(A1:A3)", "C2": 42, "D1": "testo"}',
          additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] },
        },
      },
      required: ['path', 'cells'],
      additionalProperties: false,
    },
    say: (a) => `Scrivo in Excel: ${path.basename(String(a.path ?? ''))}`,
    run: async (a) => {
      if (!a.cells || typeof a.cells !== 'object' || Array.isArray(a.cells)) throw new Error('Parametro "cells" deve essere un oggetto');
      const abs = existingFile(a.path);
      const backup = backupFile(abs);
      const r = await officeCall('excel_write', { path: abs, sheet: a.sheet, cells: a.cells });
      return jsonResult({ backup, ...r });
    },
  },
  {
    name: 'ppt_read',
    description: 'Legge una presentazione PowerPoint: per slide titolo, shape (nome e testo, troncato) e note.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Percorso .pptx/.pptm' } },
      required: ['path'],
      additionalProperties: false,
    },
    say: (a) => `Leggo PowerPoint: ${path.basename(String(a.path ?? ''))}`,
    run: async (a) => jsonResult(await officeCall('ppt_read', { path: existingFile(a.path) })),
  },
  {
    name: 'ppt_replace_text',
    description: 'Sostituisce un testo in tutte le shape con testo (anche tabelle e gruppi) di una slide o di tutte. Distingue maiuscole/minuscole. Salva e ritorna il backup.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        slide: { type: 'integer', minimum: 1, description: 'Numero slide (1-based); se omesso tutte' },
        find: { type: 'string' },
        replace: { type: 'string' },
      },
      required: ['path', 'find', 'replace'],
      additionalProperties: false,
    },
    say: (a) => `Sostituisco testo in PowerPoint: ${path.basename(String(a.path ?? ''))}`,
    run: async (a) => {
      const abs = existingFile(a.path);
      const backup = backupFile(abs);
      const r = await officeCall('ppt_replace_text', {
        path: abs, slide: a.slide ?? null, find: str(a.find, 'find'), replace: String(a.replace ?? ''),
      });
      return jsonResult({ backup, ...r });
    },
  },
  {
    name: 'ppt_set_shape_text',
    description: 'Imposta il testo di una shape (per nome o indice 1-based) di una slide. Salva e ritorna il backup.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        slide: { type: 'integer', minimum: 1 },
        shape: { description: 'Nome della shape o indice 1-based', oneOf: [{ type: 'string' }, { type: 'integer' }] },
        text: { type: 'string' },
      },
      required: ['path', 'slide', 'shape', 'text'],
      additionalProperties: false,
    },
    say: (a) => `Scrivo nella slide ${a.slide}: ${path.basename(String(a.path ?? ''))}`,
    run: async (a) => {
      const abs = existingFile(a.path);
      const backup = backupFile(abs);
      const r = await officeCall('ppt_set_shape_text', {
        path: abs, slide: num(a.slide, 'slide'), shape: a.shape, text: String(a.text ?? ''),
      });
      return jsonResult({ backup, ...r });
    },
  },
];
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// ---------- esecuzione con controlli stop/pausa, log e status ----------
async function runTool(name, args) {
  const tool = TOOL_BY_NAME.get(name);
  const blocked = await checkFlags();
  if (blocked) {
    appendLog(name, args, false, blocked);
    return errResult(blocked);
  }
  let say = name;
  try { say = tool.say(args); } catch { /* usa il nome */ }
  writeStatus(name, say);
  try {
    const res = await tool.run(args);
    appendLog(name, args, true);
    return res;
  } catch (e) {
    appendLog(name, args, false, e.message);
    return errResult(`Errore in ${name}: ${e.message}`);
  }
}

// Le chiamate sono serializzate: GUI e Office non devono sovrapporsi.
let queue = Promise.resolve();
function enqueue(task) {
  const p = queue.then(task);
  queue = p.catch(() => {});
  return p;
}

// ---------- JSON-RPC ----------
async function onMessage(line) {
  let msg;
  try { msg = JSON.parse(line); } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return; // risposta del client: ignorata
  const isRequest = msg.id !== undefined && msg.id !== null;
  const reply = (result) => { if (isRequest) send({ jsonrpc: '2.0', id: msg.id, result }); };
  const fail = (code, message) => { if (isRequest) send({ jsonrpc: '2.0', id: msg.id, error: { code, message } }); };

  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });
    case 'notifications/initialized':
      return;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const p = msg.params || {};
      if (!TOOL_BY_NAME.has(p.name)) return fail(-32602, `Tool sconosciuto: ${p.name}`);
      const result = await enqueue(() => runTool(p.name, p.arguments && typeof p.arguments === 'object' ? p.arguments : {}));
      return reply(result);
    }
    default:
      if (msg.method.startsWith('notifications/')) return;
      return fail(-32601, `Metodo non supportato: ${msg.method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  onMessage(line).catch((e) => log('errore messaggio:', e.message));
});

function shutdown() {
  try { if (gui.proc) gui.proc.kill(); } catch { /* ignore */ }
  process.exit(0);
}
rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
log(`pronto. BOT_DIR=${BOT_DIR}`);
