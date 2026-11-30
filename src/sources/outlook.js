// Email del giorno da Outlook classico (COM via PowerShell, sola lettura). Nessun permesso IT o Graph:
// usa il profilo Outlook già configurato sul PC. Se Outlook classico non c'è, restituisce [].
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const OUTLOOK_EXE = [
  'C:\\Program Files\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE',
  'C:\\Program Files (x86)\\Microsoft Office\\root\\Office16\\OUTLOOK.EXE',
];

class OutlookSource {
  constructor(cfg) { this.cfg = cfg; }

  available() { return OUTLOOK_EXE.some(p => fs.existsSync(p)); }

  mailsOn(day) {
    if (!this.available()) return Promise.resolve({ ok: false, error: 'Outlook classico non installato', mails: [] });
    const out = path.join(this.cfg.dataDir, 'cache', `mail-${day}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const ps1 = path.join(__dirname, 'outlook.ps1');
    return new Promise(resolve => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Day', day, '-Out', out],
        { timeout: 240000, windowsHide: true }, err => {
          let j = null;
          try { j = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')); } catch {}
          if (!j) return resolve({ ok: false, error: err ? err.message : 'nessun output', mails: [] });
          resolve({ ok: !!j.ok, error: j.error || null, mails: Array.isArray(j.mails) ? j.mails : j.mails ? [j.mails] : [] });
        });
    });
  }
}

module.exports = { OutlookSource };
