// Modalità 2: il pannello occupa il terzo destro e la finestra che c'è sotto viene affiancata nei 2/3 a sinistra.
// Electron non può spostare finestre di altre app: uso un processo PowerShell persistente con Win32 (snap.ps1),
// avviato al primo uso (la compilazione costa ~1 s una volta sola). Tutto fallisce in modo morbido.
const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

class Snapper {
  constructor() { this.proc = null; this.waiting = new Map(); this.seq = 0; this.state = null; this.chain = Promise.resolve(); }

  _start() {
    if (this.proc) return;
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'snap.ps1')], { windowsHide: true });
    this.proc = p;
    readline.createInterface({ input: p.stdout }).on('line', l => {
      const i = l.indexOf('|'); if (i < 0) return;
      const w = this.waiting.get(l.slice(0, i)); if (w) { this.waiting.delete(l.slice(0, i)); w(l.slice(i + 1)); }
    });
    p.stderr.on('data', d => console.error('[snap]', String(d).trim()));
    p.on('exit', () => { if (this.proc === p) this.proc = null; for (const w of this.waiting.values()) w('ERR exit'); this.waiting.clear(); });
    p.on('error', () => {});
  }

  _call(...args) {
    this._start();
    const id = String(++this.seq);
    return new Promise(res => {
      const t = setTimeout(() => { this.waiting.delete(id); res('ERR timeout'); }, 15000);
      this.waiting.set(id, r => { clearTimeout(t); res(r); });
      try { this.proc.stdin.write([id, ...args].join('|') + '\n'); } catch { res('ERR write'); }
    });
  }

  _queue(fn) { this.chain = this.chain.then(fn).catch(e => console.error('[snap]', e.message)); return this.chain; }

  // physLeft/physY = bordo sinistro e centro verticale del pannello in pixel fisici
  dock(physLeft, physY) {
    if (process.platform !== 'win32') return;
    return this._queue(async () => {
      if (this.state) return; // già affiancata
      const r = await this._call('dock', Math.round(physLeft), Math.round(physY), process.pid);
      if (/^\d+,/.test(r)) this.state = r; else if (r !== 'NONE') console.error('[snap] dock', r);
    });
  }

  restore() {
    return this._queue(async () => {
      if (!this.state) return;
      const s = this.state; this.state = null;
      const r = await this._call('restore', s);
      if (/^ERR/.test(r)) console.error('[snap] restore', r);
    });
  }

  stop() { try { this.proc && this.proc.kill(); } catch {} this.proc = null; }
}

module.exports = { Snapper };
