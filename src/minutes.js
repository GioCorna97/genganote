// Minuta di ogni call (Granola) pronta da incollare in un'email: argomenti discussi, decisioni, open points.
// Haiku produce i contenuti in JSON; la formattazione (testo + HTML per Outlook) è fatta qui, sempre uguale.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { runClaude, extractJSON } = require('./claude');
const { notesIndex } = require('./notes-index');

const BACKFILL_DAYS = 3;
const sha1 = s => crypto.createHash('sha1').update(s).digest('hex');
const pad = n => String(n).padStart(2, '0');
const escHtml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

class Minutes extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.file = path.join(cfg.dataDir, 'minutes.json');
    try { this.store = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.store = {}; }
    this.working = new Set();
    this.queue = Promise.resolve();   // una generazione alla volta
  }

  _save() {
    try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.store)); fs.renameSync(this.file + '.tmp', this.file); }
    catch (e) { console.error('[minutes]', e.message); }
  }

  // in coda; force = rigenera anche se esiste ed è aggiornata
  request(noteId, { force = false } = {}) {
    if (this.working.has(noteId)) return this.queue;
    this.working.add(noteId); this.emit('change');
    this.queue = this.queue.then(() => this._generate(noteId, force)).catch(() => {}).finally(() => { this.working.delete(noteId); this.emit('change'); });
    return this.queue;
  }

  // minute mancanti/obsolete delle call degli ultimi giorni (chiamato all'avvio e dopo ogni sync)
  backfill() {
    const since = Date.now() - BACKFILL_DAYS * 864e5;
    for (const n of notesIndex(this.cfg.dataDir)) {
      if (Date.parse(n.date) < since) continue;
      if (!this._fresh(n)) this.request(n.id);
    }
  }

  _fresh(n) {
    const m = this.store[n.id];
    if (!m || m.error) return false;
    try { return m.hash === sha1(fs.readFileSync(n.path, 'utf8')); } catch { return true; }
  }

  async _generate(noteId, force) {
    const n = notesIndex(this.cfg.dataDir).find(x => x.id === noteId);
    if (!n) return;
    const body = fs.readFileSync(n.path, 'utf8');
    const hash = sha1(body);
    if (!force && this.store[noteId]?.hash === hash && !this.store[noteId]?.error) return;
    const prompt = `Scrivi la minuta di una call di lavoro di ${this.cfg.userName} (consulente), da mandare via email ai partecipanti.
Usa SOLO le informazioni della nota qui sotto (riassunto Granola + appunti privati). Niente invenzioni.
Gli "appunti privati" servono solo come contesto: non riportare opinioni personali, giudizi su persone o cose riservate.
Stile: professionale, asciutto, frasi brevi e concrete. Scrivi nella lingua in cui si è svolta la call (di solito italiano).

NOTA DELLA CALL:
"""
${body.slice(0, 14000)}
"""

Rispondi SOLO con un oggetto JSON:
{"oggetto": "oggetto dell'email, breve, senza la data",
 "discussi": ["4-8 punti: argomenti discussi, ognuno una frase"],
 "decisioni": ["decisioni prese, lista vuota se nessuna"],
 "openPoints": [{"cosa": "azione o questione aperta", "chi": "responsabile oppure null", "entro": "scadenza in parole (es. 'venerdì 21/11') oppure null"}]}`;
    try {
      const { result } = await runClaude(prompt, { model: this.cfg.model, cmd: this.cfg.claudeCmd, cwd: this.cfg.dataDir, timeoutMs: 150000 });
      const j = extractJSON(result);
      if (!j || !Array.isArray(j.discussi)) throw new Error('risposta non valida');
      const arr = a => (Array.isArray(a) ? a : []).map(x => String(x).trim()).filter(Boolean);
      this.store[noteId] = {
        noteId, title: n.title, date: n.date, url: n.url, hash, at: new Date().toISOString(), model: this.cfg.model,
        oggetto: String(j.oggetto || n.title).trim(),
        discussi: arr(j.discussi), decisioni: arr(j.decisioni),
        openPoints: (Array.isArray(j.openPoints) ? j.openPoints : []).filter(o => o && o.cosa)
          .map(o => ({ cosa: String(o.cosa).trim(), chi: o.chi ? String(o.chi).trim() : null, entro: o.entro ? String(o.entro).trim() : null })),
      };
    } catch (e) {
      console.error('[minutes]', n.title, e.message);
      this.store[noteId] = { noteId, title: n.title, date: n.date, hash, at: new Date().toISOString(), error: e.message };
    }
    this._save();
  }

  // testo e HTML pronti per l'email
  render(noteId) {
    const m = this.store[noteId];
    if (!m || m.error) return null;
    const d = new Date(m.date.length > 10 ? m.date : m.date + 'T12:00:00');
    const dd = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
    const isToday = d.toDateString() === new Date().toDateString();
    const subject = `Minuta – ${m.oggetto} – ${dd}`;
    const intro = `grazie per la call ${isToday ? 'di oggi' : `del ${dd}`}. Di seguito un breve riepilogo.`;
    const op = o => o.cosa + [o.chi, o.entro && `entro ${o.entro.replace(/^entro\s+/i, '')}`].filter(Boolean).map((x, i) => (i === 0 ? ' — ' : ', ') + x).join('');
    const sections = [
      ['Argomenti discussi', m.discussi],
      ['Decisioni', m.decisioni],
      ['Open points', m.openPoints.map(op)],
    ].filter(([, l]) => l.length);
    const sign = `Un saluto,\n${this.cfg.userName}`;
    const text = `Ciao a tutti,\n\n${intro}\n\n`
      + sections.map(([h, l]) => `${h}\n${l.map(x => `• ${x}`).join('\n')}`).join('\n\n')
      + `\n\n${sign}`;
    const font = 'font-family:Aptos,Calibri,Arial,sans-serif;font-size:11pt';
    const html = `<div style="${font}"><p>Ciao a tutti,</p><p>${escHtml(intro)}</p>`
      + sections.map(([h, l]) => `<p style="margin-bottom:2pt"><b>${escHtml(h)}</b></p><ul style="margin-top:0">${l.map(x => `<li>${escHtml(x)}</li>`).join('')}</ul>`).join('')
      + `<p>${escHtml(sign).replace('\n', '<br>')}</p></div>`;
    return { subject, text, html };
  }

  // per la UI: note del periodo con stato della minuta
  snapshot() {
    const since = Date.now() - 20 * 864e5;
    const notes = notesIndex(this.cfg.dataDir).filter(n => Date.parse(n.date.length > 10 ? n.date : n.date + 'T12:00:00') >= since);
    return {
      notes: notes.map(n => {
        const m = this.store[n.id];
        return { id: n.id, title: n.title, date: n.date, url: n.url,
          working: this.working.has(n.id), error: m?.error || null, minute: m && !m.error ? { ...m, ...this.render(n.id) } : null };
      }),
    };
  }
}

module.exports = { Minutes };
