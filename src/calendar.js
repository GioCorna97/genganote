// Calendario Outlook (link ICS pubblicato, più eventuali calendari extra, es. quello del cliente) + prep riunione.
// Scrittura: i nuovi eventi vanno nel calendario Outlook vero tramite Outlook classico (COM, src/sources/outlook-cal.ps1);
// finché il feed ICS non li riporta restano visibili come eventi "locali".
// - scarica il feed ogni 10 min, espande le ricorrenze, salva in data/calendar.json
// - aggancia ogni riunione all'ultima call Granola: stessa serie/titolo nel calendario + nota Granola creata in quella fascia oraria
// - "prep": Haiku legge l'ultima call e i to-do e prepara cosa vi siete detti / cosa portare / domande aperte
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const ical = require('node-ical');
const { execFile } = require('child_process');
const { runClaude, extractJSON } = require('./claude');
const { notesIndex } = require('./notes-index');

const MIN = 60 * 1000, DAY = 24 * 60 * MIN;
const REFRESH_MS = 10 * MIN;
const WINDOW_PAST = 60, WINDOW_FUTURE = 30;   // giorni tenuti in cache (il passato serve ad agganciare le call)
const PREP_LEAD = 15 * MIN;                   // la prep parte 15 min prima
const NOTIFY_LEAD = 10 * MIN;                 // notifica ~10 min prima

const pad = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const STOP = new Set(['con', 'per', 'del', 'della', 'dei', 'delle', 'the', 'and', 'for', 'meeting', 'call', 'riunione', 'teams', 'microsoft', 'sync', 'weekly', 'follow', 'up']);

function cleanTitle(s) {
  return String(s || '').replace(/^\s*((fw|fwd|i|r|re|rif|inoltro|canceled|cancelled|annullato|cancellato)\s*:\s*)+/i, '').trim();
}
function tokens(s) {
  return new Set(cleanTitle(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.has(w)));
}
function similarity(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / (A.size + B.size - n); // Jaccard: riunioni diverse dello stesso programma non devono combaciare
}

// offset (ms) del fuso tz all'istante d
function tzOffset(d, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - d.getTime();
}
// rrule restituisce le occorrenze come "ora locale scritta in UTC": la riporto all'istante vero nel fuso dell'evento
function wallToInstant(occ, tz) {
  if (!tz || /^(etc\/)?utc$/i.test(tz)) return occ;
  try {
    const guess = occ.getTime();
    let t = guess - tzOffset(new Date(guess), tz);
    const off2 = tzOffset(new Date(t), tz);
    t = guess - off2;
    return new Date(t);
  } catch { return occ; }
}

function joinUrl(desc) {
  const m = String(desc || '').match(/https:\/\/(?:teams\.microsoft\.com\/(?:meet|l\/meetup-join)\/[^\s<>"]+|[\w.-]*zoom\.us\/j\/[^\s<>"]+|meet\.google\.com\/[^\s<>"]+)/);
  return m ? m[0] : null;
}
function cleanDesc(desc) {
  const s = String(desc || '').split(/_{6,}/)[0].replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return s.slice(0, 800) || null;
}

class Calendar extends EventEmitter {
  constructor(cfg, engine) {
    super();
    this.cfg = cfg;
    this.engine = engine;
    this.file = path.join(cfg.dataDir, 'calendar.json');
    this.prepFile = path.join(cfg.dataDir, 'prep.json');
    this.data = this._read(this.file, { fetchedAt: null, events: [], feedEvents: null, created: [] });
    if (!this.data.feedEvents) this.data.feedEvents = this.data.events.filter(e => !e.local);
    this.preps = this._read(this.prepFile, {});
    this.loading = false;
    this.error = null;
    this.preparing = new Set();
    this.notified = new Set();
  }

  _read(f, def) { try { return { ...def, ...JSON.parse(fs.readFileSync(f, 'utf8')) }; } catch { return def; } }
  _write(f, o) { try { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); } catch (e) { console.error('[calendar]', e.message); } }

  // calendario principale + calendari extra ({label, url} in config.calendarFeeds)
  feeds() {
    const extra = (Array.isArray(this.cfg.calendarFeeds) ? this.cfg.calendarFeeds : []).filter(f => f && f.url)
      .map((f, i) => ({ label: String(f.label || 'Calendario ' + (i + 2)), url: f.url }));
    return [...(this.cfg.calendarIcsUrl ? [{ label: null, url: this.cfg.calendarIcsUrl }] : []), ...extra];
  }
  configured() { return !!(this.feeds().length || this.cfg.mock); }
  canWrite() { return !!this.cfg.mock || process.platform === 'win32'; }

  // eventi creati da GengaNote: finché il feed non li contiene li mostro io; quando compaiono li riconosco (per poterli eliminare)
  _merge() {
    const same = (a, b) => cleanTitle(a.title) === cleanTitle(b.title) && Math.abs(Date.parse(a.start) - Date.parse(b.start)) < 60000;
    const feed = this.data.feedEvents.map(e => {
      const c = !e.src && this.data.created.find(x => same(x, e));
      return c ? { ...e, entryId: c.entryId || null, mine: true } : e;
    });
    const pending = this.data.created.filter(c => !feed.some(e => !e.src && same(c, e)))
      .map(c => ({ id: 'local|' + c.key, uid: 'local|' + c.key, title: c.title, start: c.start, end: c.end, allDay: !!c.allDay,
        location: c.location || null, joinUrl: null, desc: c.body || null, busy: 'BUSY', local: true, mine: true, entryId: c.entryId || null }));
    this.data.events = [...feed, ...pending].sort((a, b) => a.start.localeCompare(b.start));
  }

  // nuovo evento nel calendario Outlook (nessun invitato: non parte nessuna email)
  async create(ev) {
    const title = String(ev.title || '').trim();
    const start = new Date(ev.start), end = new Date(ev.end);
    if (!title) return { ok: false, error: 'Manca il titolo' };
    if (isNaN(start) || isNaN(end) || end <= start) return { ok: false, error: 'Orari non validi' };
    const loc = d => `${isoDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const item = { title, start: loc(start), end: loc(end), allDay: !!ev.allDay, location: ev.location ? String(ev.location) : '', body: ev.body ? String(ev.body) : '', reminder: ev.reminder ?? 15 };
    let r = { ok: true, entryId: null };
    if (!this.cfg.mock) r = await this._outlook(['-In', this._tmp('cal-new.json', item)]);
    if (!r.ok) return r;
    this.data.created.push({ key: Date.now().toString(36), entryId: r.entryId || null, title, start: start.toISOString(), end: end.toISOString(),
      allDay: item.allDay, location: item.location || null, body: item.body || null, at: new Date().toISOString() });
    this._merge(); this._write(this.file, this.data); this.emit('change');
    return { ok: true };
  }

  async remove(id) {
    const ev = this.data.events.find(e => e.id === id);
    if (!ev || !ev.mine) return { ok: false, error: 'Si possono eliminare solo gli eventi creati da GengaNote' };
    if (!this.cfg.mock && ev.entryId) { const r = await this._outlook(['-DeleteId', ev.entryId]); if (!r.ok) return r; }
    const same = c => cleanTitle(c.title) === cleanTitle(ev.title) && Math.abs(Date.parse(c.start) - Date.parse(ev.start)) < 60000;
    this.data.created = this.data.created.filter(c => !same(c));
    this.data.feedEvents = this.data.feedEvents.filter(e => e.id !== id);
    this._merge(); this._write(this.file, this.data); this.emit('change');
    return { ok: true };
  }

  _tmp(name, obj) {
    const f = path.join(this.cfg.dataDir, 'cache', name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(obj));
    return f;
  }
  _outlook(args) {
    if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'Serve Outlook classico su Windows' });
    const out = path.join(this.cfg.dataDir, 'cache', 'cal-result.json');
    try { fs.unlinkSync(out); } catch {}
    const ps1 = path.join(__dirname, 'sources', 'outlook-cal.ps1');
    return new Promise(resolve => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, ...args, '-Out', out],
        { timeout: 120000, windowsHide: true }, err => {
          let j = null;
          try { j = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')); } catch {}
          resolve(j || { ok: false, error: err ? err.message : 'Outlook non ha risposto' });
        });
    });
  }

  // ---------- feed ----------
  async refresh() {
    if (!this.configured() || this.loading) return;
    this.loading = true; this.emit('change');
    try {
      const { events, errors } = this.cfg.mock ? { events: this._mockEvents(), errors: [] } : await this._fetchAll();
      // gli eventi creati da qui li tengo 60 giorni (servono a riconoscerli nel feed per poterli eliminare)
      const keep = Date.now() - WINDOW_PAST * DAY;
      this.data = { ...this.data, fetchedAt: new Date().toISOString(), feedEvents: events, created: (this.data.created || []).filter(c => Date.parse(c.end) > keep) };
      this._merge();
      this._write(this.file, this.data);
      this.error = errors.length ? errors.join(' · ') : null;
      // tolgo le prep di eventi passati da più di 7 giorni
      const cut = Date.now() - 7 * DAY;
      for (const [id, p] of Object.entries(this.preps)) if (Date.parse(p.eventStart || p.at) < cut) delete this.preps[id];
      this._write(this.prepFile, this.preps);
    } catch (e) {
      console.error('[calendar] refresh', e.message);
      this.error = 'Calendario non raggiungibile: ' + e.message;
    } finally {
      this.loading = false; this.emit('change');
    }
  }

  // tutti i calendari; uno irraggiungibile non blocca gli altri. Le riunioni presenti in più calendari compaiono una volta sola
  // (vince il calendario principale, che è il primo).
  async _fetchAll() {
    const feeds = this.feeds(), errors = [];
    const lists = await Promise.all(feeds.map(f => this._fetch(f).catch(e => { errors.push((f.label || 'Calendario') + ' non raggiungibile: ' + e.message); return []; })));
    if (errors.length === feeds.length) throw new Error(errors.join(' · '));
    const out = [], seen = new Set();
    const key = e => cleanTitle(e.title).toLowerCase() + '|' + e.start;
    for (const list of lists) {
      for (const e of list) {
        if (seen.has(e.uid + '|' + e.start) || seen.has(key(e))) continue;
        seen.add(e.uid + '|' + e.start); seen.add(key(e));
        out.push(e);
      }
    }
    return { events: out.sort((a, b) => a.start.localeCompare(b.start)), errors };
  }

  async _fetch(feed) {
    const raw = await ical.async.fromURL(feed.url);
    const from = new Date(Date.now() - WINDOW_PAST * DAY), to = new Date(Date.now() + WINDOW_FUTURE * DAY);
    const out = new Map();
    const push = (e, start, end) => {
      if (!start || end < from || start > to) return;
      if (e.status === 'CANCELLED') return;
      const title = String(e.summary?.val ?? e.summary ?? '(senza titolo)');
      if (/^\s*(canceled|cancelled|annullato|cancellato)\s*:/i.test(title)) return;
      const allDay = e.datetype === 'date';
      const ev = {
        id: (feed.label ? feed.label + '|' : '') + `${e.uid}|${start.toISOString()}`, uid: e.uid, src: feed.label, title: cleanTitle(title) || title,
        start: start.toISOString(), end: end.toISOString(), allDay,
        location: e.location ? String(e.location.val ?? e.location) : null,
        joinUrl: joinUrl(e.description), desc: cleanDesc(e.description),
        busy: e['MICROSOFT-CDO-BUSYSTATUS'] || (e.transparency === 'TRANSPARENT' ? 'FREE' : 'BUSY'),
      };
      out.set(ev.id, ev);
    };
    for (const e of Object.values(raw)) {
      if (!e || e.type !== 'VEVENT' || !e.start) continue;
      const dur = (e.end ? e.end - e.start : 30 * MIN);
      if (!e.rrule) { push(e, e.start, e.end || new Date(+e.start + dur)); continue; }
      const tz = e.start.tz;
      const occs = e.rrule.between(new Date(+from - DAY), new Date(+to + DAY), true);
      for (const occ of occs) {
        const key = occ.toISOString().slice(0, 10); // data "di calendario" dell'occorrenza
        if (e.exdate && (e.exdate[key] || Object.keys(e.exdate).some(k => k.startsWith(key)))) continue;
        const ov = e.recurrences && e.recurrences[key];
        if (ov) { push({ ...e, ...ov, uid: e.uid }, ov.start, ov.end || new Date(+ov.start + dur)); continue; }
        const start = e.datetype === 'date' ? occ : wallToInstant(occ, tz);
        push(e, start, new Date(+start + dur));
      }
    }
    return [...out.values()].sort((a, b) => a.start.localeCompare(b.start));
  }

  // dati finti per la modalità Mock: riunioni di oggi/domani + occorrenze passate agganciate alle note mock
  _mockEvents() {
    const notes = this._notesIndex();
    const at = (dayOffset, h, m, dur, title, extra = {}) => {
      const d = new Date(); d.setDate(d.getDate() + dayOffset); d.setHours(h, m, 0, 0);
      return { id: `mock-${dayOffset}-${h}${m}`, uid: 'mock-' + title, title, start: d.toISOString(), end: new Date(+d + dur * MIN).toISOString(),
        allDay: false, location: 'Riunione Microsoft Teams', joinUrl: null, desc: null, busy: 'BUSY', ...extra };
    };
    const past = notes.map(n => {
      const d = new Date(n.date.length > 10 ? n.date : n.date + 'T10:00:00');
      const title = n.title.replace(/\s+con\s+.*$/i, '');
      return { id: 'mock-past-' + n.file, uid: 'mock-' + title, title, start: d.toISOString(), end: new Date(+d + 60 * MIN).toISOString(), allDay: false, location: null, joinUrl: null, desc: null, busy: 'BUSY' };
    });
    return [...past,
      at(0, 9, 30, 30, 'Stato avanzamento Atlas'),
      at(0, 12, 30, 60, 'Pausa pranzo', { busy: 'FREE', location: null }),
      at(0, 14, 30, 45, 'Allineamento pricing Aurora Retail'),
      at(0, 16, 0, 60, 'Workshop KPI Helios Energy'),
      at(1, 10, 0, 30, 'Kickoff Progetto Atlas'),
      at(1, 15, 0, 60, 'One-to-one'),
    ].sort((a, b) => a.start.localeCompare(b.start));
  }

  // ---------- note Granola locali ----------
  _notesIndex() { return notesIndex(this.cfg.dataDir); }

  // ultima call Granola della stessa riunione (deterministico, niente LLM)
  lastCallFor(ev, notes = this._notesIndex()) {
    const start = Date.parse(ev.start);
    const before = this.data.events.filter(e => e.id !== ev.id && Date.parse(e.start) < start - 5 * MIN && Date.parse(e.start) > start - WINDOW_PAST * DAY);
    // prima la stessa serie ricorrente (stesso uid); solo se manca, riunioni con titolo quasi uguale
    const series = before.filter(e => e.uid === ev.uid);
    const prev = (series.length ? series : before.filter(e => similarity(e.title, ev.title) >= 0.8))
      .sort((a, b) => b.start.localeCompare(a.start));
    for (const p of prev) {
      const s = Date.parse(p.start), e = Date.parse(p.end);
      let best = null, bestGap = Infinity;
      for (const n of notes) {
        if (n.date.length <= 10) { // solo data (note mock): stesso giorno + titolo simile
          if (n.date === isoDate(new Date(s)) && similarity(n.title, ev.title) >= 0.5) { best = n; break; }
          continue;
        }
        const t = Date.parse(n.date);
        if (t >= s - 15 * MIN && t <= e + 5 * MIN && Math.abs(t - s) < bestGap) { best = n; bestGap = Math.abs(t - s); }
      }
      if (best) return { file: best.file, title: best.title, date: best.date, url: best.url, how: 'stessa riunione del ' + isoDate(new Date(s)) };
    }
    return null;
  }

  // nota Granola creata durante questa riunione (per mostrare la minuta sulla riunione)
  ownCallFor(ev, notes) {
    const s = Date.parse(ev.start), e = Date.parse(ev.end);
    if (s > Date.now()) return null;
    let best = null, gap = Infinity;
    for (const n of notes) {
      if (n.date.length <= 10) { if (n.date === isoDate(new Date(s)) && similarity(n.title, ev.title) >= 0.5) return n.id; continue; }
      const t = Date.parse(n.date);
      if (t >= s - 15 * MIN && t <= e + 5 * MIN && Math.abs(t - s) < gap) { best = n.id; gap = Math.abs(t - s); }
    }
    return best;
  }

  // ---------- prep riunione ----------
  async prep(id, { force = false } = {}) {
    const ev = this.data.events.find(e => e.id === id);
    if (!ev) return null;
    if (this.preps[id] && !force) return this.preps[id];
    if (this.preparing.has(id)) return null;
    this.preparing.add(id); this.emit('change');
    try {
      const notes = this._notesIndex();
      const last = this.lastCallFor(ev, notes);
      const recent = notes.filter(n => Date.parse(n.date.length > 10 ? n.date : n.date + 'T23:59:00') < Date.parse(ev.start)).slice(0, 40);
      const todos = this.engine.chatTodos().filter(t => t.status !== 'done')
        .map(({ id, title, status, project, people, waitingOn, due, nextStep }) => ({ id, title, status, project, people, waitingOn, due, nextStep }));
      const when = new Date(ev.start);
      const prompt = `Sei Gengar, l'assistente di ${this.cfg.userName}. Tra poco ha questa riunione e devi prepararlo in 30 secondi di lettura.

RIUNIONE: "${ev.title}" — ${isoDate(when)} ore ${pad(when.getHours())}:${pad(when.getMinutes())}
${ev.desc ? `Descrizione dell'invito:\n${ev.desc}\n` : ''}
${last
  ? `ULTIMA CALL DELLA STESSA RIUNIONE (agganciata dal calendario, leggila con Read): "${last.file}" nella cartella delle note.`
  : `Nessuna occorrenza precedente agganciata con certezza. Tra le note qui sotto scegli la call precedente più pertinente (stesso progetto, persone o argomento) e leggila con Read. Se nessuna è davvero pertinente, lastNote = null: non forzare.`}
Cartella delle note Granola: "${path.join(this.cfg.dataDir, 'notes')}"
NOTE RECENTI (file | data | titolo):
${recent.map(n => `- ${n.file} | ${n.date.slice(0, 16)} | ${n.title}`).join('\n') || '(nessuna)'}

TO-DO APERTI E IN ATTESA (JSON):
${JSON.stringify(todos)}

Rispondi SOLO con un oggetto JSON, in italiano, conciso:
{"lastNote": "nome file della call letta oppure null",
 "oneLiner": "in una frase: di cosa si parla e cosa ti serve ottenere",
 "ultimaVolta": ["3-5 punti: cosa vi siete detti e deciso l'ultima volta, con chi ha promesso cosa"],
 "daPortare": [{"todoId": "id del to-do pertinente", "nota": "perché portarlo / cosa dire"}],
 "domande": ["domande aperte o cose da chiudere in questa call, max 4"]}
In "daPortare" metti SOLO to-do davvero legati a questa riunione (progetto, persone, argomento), anche quelli "waiting" da sollecitare. Lista vuota se nessuno.`;
      const { result } = await runClaude(prompt, {
        model: this.cfg.model, cmd: this.cfg.claudeCmd, cwd: this.cfg.dataDir, timeoutMs: 180000,
        tools: ['Read', 'Grep', 'Glob'], addDirs: [path.join(this.cfg.dataDir, 'notes')],
      });
      const j = extractJSON(result);
      if (!j) throw new Error('risposta non valida');
      const n = (j.lastNote && notes.find(x => x.file === j.lastNote || x.file === path.basename(String(j.lastNote)))) || (last && notes.find(x => x.file === last.file)) || null;
      const ids = new Set(todos.map(t => t.id));
      const p = {
        at: new Date().toISOString(), eventStart: ev.start,
        lastNote: n ? { title: n.title, date: n.date, url: n.url, how: last && last.file === n.file ? last.how : 'scelta da Gengar' } : null,
        oneLiner: j.oneLiner ? String(j.oneLiner) : '',
        ultimaVolta: (Array.isArray(j.ultimaVolta) ? j.ultimaVolta : []).map(String).slice(0, 6),
        daPortare: (Array.isArray(j.daPortare) ? j.daPortare : []).filter(x => x && ids.has(x.todoId)).map(x => ({ todoId: x.todoId, nota: String(x.nota || '') })).slice(0, 6),
        domande: (Array.isArray(j.domande) ? j.domande : []).map(String).slice(0, 4),
      };
      this.preps[id] = p;
      this._write(this.prepFile, this.preps);
      return p;
    } catch (e) {
      console.error('[prep]', e.message);
      this.preps[id] = { at: new Date().toISOString(), eventStart: ev.start, error: e.message };
      return this.preps[id];
    } finally {
      this.preparing.delete(id); this.emit('change');
    }
  }

  // chiamato ogni minuto dal processo principale. onNotify(ev, prep) per le notifiche.
  tick(onNotify) {
    if (!this.configured()) return;
    if (!this.loading && (!this.data.fetchedAt || Date.now() - Date.parse(this.data.fetchedAt) > REFRESH_MS)) this.refresh();
    const now = Date.now();
    for (const ev of this.data.events) {
      const s = Date.parse(ev.start);
      if (s < now || s - now > PREP_LEAD || ev.allDay || ev.busy === 'FREE' || ev.busy === 'OOF') continue;
      const p = this.preps[ev.id];
      if (!p && !this.preparing.has(ev.id)) this.prep(ev.id);
      const ready = p && !p.error;
      if (!this.notified.has(ev.id) && s - now <= NOTIFY_LEAD + MIN && (ready || p?.error || s - now <= 5 * MIN)) {
        this.notified.add(ev.id);
        onNotify && onNotify(ev, p || null);
      }
    }
  }

  snapshot() {
    const from = Date.now() - 2 * DAY, to = Date.now() + 15 * DAY;
    const notes = this._notesIndex();
    const events = this.data.events.filter(e => Date.parse(e.end) >= from && Date.parse(e.start) <= to)
      .map(e => ({ ...e, lastCall: e.allDay || e.busy === 'FREE' ? null : this.lastCallFor(e, notes), ownCall: e.allDay || e.busy === 'FREE' ? null : this.ownCallFor(e, notes) }));
    return {
      configured: this.configured(), canWrite: this.canWrite(), fetchedAt: this.data.fetchedAt, loading: this.loading, error: this.error,
      events, preps: this.preps, preparing: [...this.preparing],
    };
  }
}

module.exports = { Calendar, similarity, wallToInstant };
