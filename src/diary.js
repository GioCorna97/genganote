// Diario del giorno + schede persona, scritti nel vault Obsidian.
// Fonti: calendario, call Granola (+ minute), to-do, commit git, email (Outlook classico), Teams (cache locale).
// Tutto su Haiku, una cosa alla volta. Il testo generato sta tra i marcatori gengar:start/end:
// quello che l'utente scrive fuori dai marcatori non viene mai toccato.
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { runClaude, extractJSON } = require('./claude');
const { notesIndex } = require('./notes-index');
const { GitSource } = require('./sources/git');
const { OutlookSource } = require('./sources/outlook');
const { TeamsSource } = require('./sources/teams');

const START = '<!-- gengar:start -->', END = '<!-- gengar:end -->';
const GIORNI = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const pad = n => String(n).padStart(2, '0');
const localISO = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = iso => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const safeName = s => String(s).replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 80) || 'Senza nome';
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

// sostituisce solo la parte generata; crea il file se non c'è
function writeManaged(file, header, body, footer = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let cur = null;
  try { cur = fs.readFileSync(file, 'utf8'); } catch {}
  const block = `${START}\n${body.trim()}\n${END}`;
  let out;
  if (cur && cur.includes(START) && cur.includes(END)) out = cur.slice(0, cur.indexOf(START)) + block + cur.slice(cur.indexOf(END) + END.length);
  else if (cur) out = cur.trimEnd() + '\n\n' + block + '\n';
  else out = `${header}${block}\n${footer}`;
  fs.writeFileSync(file + '.tmp', out); fs.renameSync(file + '.tmp', file);
}

class Diary extends EventEmitter {
  constructor(cfg, engine, { cal, minutes } = {}) {
    super();
    this.cfg = cfg; this.engine = engine; this.cal = cal; this.minutes = minutes;
    this.dir = path.join(cfg.dataDir, 'diary');
    this.stateFile = path.join(this.dir, 'state.json');
    this.peopleFile = path.join(cfg.dataDir, 'people.json');
    try { this.state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { this.state = {}; }
    try { this.people = JSON.parse(fs.readFileSync(this.peopleFile, 'utf8')); } catch { this.people = {}; }
    this.projectsFile = path.join(cfg.dataDir, 'projects.json');
    try { this.projects = JSON.parse(fs.readFileSync(this.projectsFile, 'utf8')); } catch { this.projects = {}; }
    this.git = new GitSource(cfg); this.outlook = new OutlookSource(cfg); this.teams = new TeamsSource(cfg);
    this.working = null; this.step = null;
    this.queue = Promise.resolve();
  }

  _saveState() { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 1)); }
  _savePeople() { fs.writeFileSync(this.peopleFile + '.tmp', JSON.stringify(this.people, null, 1)); fs.renameSync(this.peopleFile + '.tmp', this.peopleFile); }
  _setStep(s) { this.step = s; this.emit('change'); }

  diaryFile(day) { return this.cfg.vaultPath && path.join(this.cfg.vaultPath, this.cfg.diaryFolder, `${day}.md`); }
  personFile(name) { return path.join(this.cfg.vaultPath, this.cfg.peopleFolder, `${safeName(name)}.md`); }

  // ---------- raccolta ----------
  async collect(day) {
    const a = new Date(day + 'T00:00:00').getTime(), b = a + 864e5;
    const inDay = iso => { const t = Date.parse(iso); return t >= a && t < b; };
    const errors = {};

    const events = (this.cal?.data?.events || [])
      .filter(e => !e.allDay && e.busy !== 'FREE' && Date.parse(e.start) < b && Date.parse(e.end) > a)
      .sort((x, y) => x.start.localeCompare(y.start))
      .map(e => ({ ora: `${hm(e.start)}-${hm(e.end)}`, titolo: e.title }));

    const calls = notesIndex(this.cfg.dataDir).filter(n => n.date.slice(0, 10) === day || (n.date.length > 10 && inDay(n.date))).map(n => {
      const m = this.minutes?.store?.[n.id];
      const base = { titolo: n.title, ora: n.date.length > 10 ? hm(n.date) : null, partecipanti: n.people, link: n.url };
      if (m && !m.error) return { ...base, oggetto: m.oggetto, discussi: m.discussi, decisioni: m.decisioni, openPoints: m.openPoints };
      let txt = ''; try { txt = fs.readFileSync(n.path, 'utf8'); } catch {}
      return { ...base, nota: txt.slice(0, 2500) };
    });

    const T = this.engine.state.todos;
    const todo = {
      creati: T.filter(t => inDay(t.createdAt)).map(t => ({ titolo: t.title, progetto: t.project, persone: t.people, attesa: t.waitingOn })),
      chiusi: T.filter(t => t.status === 'done' && t.doneAt && inDay(t.doneAt)).map(t => ({ titolo: t.title, progetto: t.project })),
      perDomani: T.filter(t => t.status !== 'done' && t.due && t.due <= localISO(new Date(b))).map(t => ({ titolo: t.title, scadenza: t.due, progetto: t.project, stato: t.status })),
    };

    let commits = [];
    try { commits = await this.git.commitsOn(day); } catch (e) { errors.git = e.message; }

    let mails = [];
    if (this.cfg.emailEnabled && !this.cfg.mock) {
      const r = await this.outlook.mailsOn(day);
      if (r.ok) mails = r.mails.map(m => ({ ...m, body: (m.body || '').slice(0, 500) })); else errors.email = r.error;
    }

    let teams = [];
    if (this.cfg.teamsEnabled && !this.cfg.mock) {
      try { const r = await this.teams.messagesOnAsync(day); if (r.ok) teams = r.messages.slice(-200); else errors.teams = r.error; } catch (e) { errors.teams = e.message; }
    }

    const bundle = { day, events, calls, todo, commits, mails, teams, errors };
    fs.mkdirSync(path.join(this.dir, 'bundles'), { recursive: true });
    fs.writeFileSync(path.join(this.dir, 'bundles', `${day}.json`), JSON.stringify(bundle, null, 1));
    return bundle;
  }

  // ---------- run ----------
  request(day, { force = false } = {}) {
    if (this.working === day) return this.queue;
    this.queue = this.queue.then(() => this._run(day, force)).catch(e => console.error('[diary]', e.message));
    return this.queue;
  }

  async _run(day, force) {
    if (!this.cfg.vaultPath) return;
    if (!force && this.state[day]?.ok) return;
    this.working = day; this._setStep('raccolgo le fonti');
    try {
      const bundle = await this.collect(day);
      // prima le persone, così il diario usa gli stessi nomi delle schede
      this._setStep('aggiorno le schede persona');
      let people = [];
      try { people = await this._updatePeople(day, bundle); } catch (e) { console.error('[diary] persone', e.message); }
      this._setStep('aggiorno le schede progetto');
      let projects = [];
      try { projects = await this._updateProjects(day, bundle, people); } catch (e) { console.error('[diary] progetti', e.message); }
      this._setStep('scrivo il diario');
      const diary = await this._writeDiary(day, bundle, people, projects);
      const counts = { call: bundle.calls.length, eventi: bundle.events.length, commit: bundle.commits.length, email: bundle.mails.length, teams: bundle.teams.length };
      this.state[day] = { ok: true, at: new Date().toISOString(), file: diary, people, projects, counts, errors: bundle.errors };
    } catch (e) {
      this.state[day] = { ok: false, at: new Date().toISOString(), error: e.message };
    }
    this.working = null; this.step = null;
    this._saveState(); this.emit('change');
  }

  async _writeDiary(day, bundle, people = [], projects = []) {
    const d = new Date(day + 'T12:00:00');
    const titolo = `${GIORNI[d.getDay()]} ${d.getDate()} ${MESI[d.getMonth()]} ${d.getFullYear()}`;
    const prompt = `Sei l'assistente di ${this.cfg.userName}, consulente. Scrivi il suo DIARIO DI LAVORO di ${titolo} in markdown per Obsidian, in italiano.
Usa SOLO i dati del JSON qui sotto. Niente invenzioni, niente giudizi su persone, niente opinioni personali: solo fatti, richieste, decisioni, consegne.
Ignora newsletter, notifiche automatiche, inviti e messaggi senza contenuto. Le email/Teams di lavoro contano solo se dicono qualcosa di utile.
Le chat personali (amici, sport, cene, famiglia) NON vanno nelle sezioni di lavoro: mettile nella sezione "Personale".
Raggruppa per progetto/cliente quando possibile. Frasi brevi. Non ripetere la stessa cosa in più sezioni.

Struttura (ometti una sezione se è vuota, NON scrivere il titolo principale):
## In breve
2-4 righe: su cosa è andata la giornata.
## Call e riunioni
- **HH:MM Titolo** — 1-2 righe sull'esito (decisioni, prossimi passi). Se c'è il link Granola usa [↗](link).
## Fatto oggi
To-do chiusi e lavoro sul codice (commit riassunti per repo in 1 riga ciascuno, non elencare ogni commit).
## Email e Teams
Solo le cose rilevanti: richieste ricevute, risposte date, informazioni nuove, con chi.
## Personale
Chat e messaggi personali della giornata (impegni, appuntamenti, cosa ci si è detti), in breve.
## Aperto per domani
Cose da fare/seguire che emergono dalla giornata e scadenze di domani.

I messaggi scritti da ${this.cfg.userName} sono suoi: scrivi "ho scritto/ho chiesto", non "${this.cfg.userName} ha scritto".
Non usare link [[...]].${people.length ? `\nPer le persone usa ESATTAMENTE questi nomi: ${people.join(', ')}` : ''}

DATI DEL GIORNO (JSON):
${JSON.stringify(bundle).slice(0, 90000)}

Rispondi solo con il markdown delle sezioni.`;
    const { result } = await runClaude(prompt, { model: this.cfg.model, cmd: this.cfg.claudeCmd, cwd: this.cfg.dataDir, timeoutMs: 240000 });
    let md = String(result || '').trim().replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/, '').trim();
    if (!/##\s/.test(md)) throw new Error('diario vuoto');
    // i link [[Nome]] puntano alla cartella delle schede persona
    md = md.replace(/\[\[([^\]|#]+)(\|[^\]]*)?\]\]/g, '$1');
    if (projects.length) md += `\n\n## Progetti toccati\n${projects.map(n => `[[${this.cfg.projectsFolder}/${safeName(n)}|${n}]]`).join(' · ')}`;
    if (people.length) md += `\n\n## Persone sentite\n${people.map(n => `[[${this.cfg.peopleFolder}/${safeName(n)}|${n}]]`).join(' · ')}`;
    const c = bundle;
    const fonti = [`${c.calls.length} call`, `${c.events.length} riunioni`, `${c.commits.length} commit`,
      this.cfg.emailEnabled ? `${c.mails.length} email` : null, this.cfg.teamsEnabled ? `${c.teams.length} msg Teams` : null].filter(Boolean).join(' · ');
    const file = this.diaryFile(day);
    writeManaged(file,
      `---\ntipo: diario\ndata: ${day}\n---\n# 📓 ${titolo[0].toUpperCase() + titolo.slice(1)}\n\n`,
      `${md}\n\n<small>Generato da GengaNote alle ${hm(new Date().toISOString())} · fonti: ${fonti}</small>`,
      `\n## Note mie\n\n`);
    return file;
  }

  // ---------- schede persona ----------
  _resolve(name) {
    const n = norm(name);
    if (!n) return null;
    for (const [k, p] of Object.entries(this.people)) if (norm(p.name) === n || (p.aliases || []).some(a => norm(a) === n)) return k;
    return null;
  }

  async _updatePeople(day, bundle) {
    const known = Object.values(this.people).map(p => ({ nome: p.name, alias: p.aliases || [], ruolo: p.ruolo || null, azienda: p.azienda || null }));
    const prompt = `Dai dati della giornata di lavoro di ${this.cfg.userName} estrai le PERSONE con cui ha avuto un'interazione reale (call, email scritte da/a persone, chat Teams).
Includi anche i contatti delle chat personali (azienda: null, progetti: []). Escludi ${this.cfg.userName} stesso, persone di cui non conosci il cognome, mittenti automatici, newsletter, liste di distribuzione e persone solo in copia senza contenuto.
Includi SEMPRE chi ha partecipato attivamente alle call o ha un open point/to-do assegnato (anche se non scrive email o chat).
Solo FATTI verificabili dai dati: ruolo, azienda, progetti, cosa è stato detto/chiesto/promesso. NESSUN giudizio o opinione sulle persone.
Se una persona esiste già nell'elenco "noti" (anche con nome scritto diversamente, es. "Falabella Antonio" = "Antonio Falabella"), usa ESATTAMENTE il suo "nome" noto.
Usa il formato "Nome Cognome".

NOTI: ${JSON.stringify(known).slice(0, 20000)}

DATI DEL GIORNO (JSON):
${JSON.stringify(bundle).slice(0, 80000)}

Rispondi SOLO con JSON:
{"persone":[{"nome":"Nome Cognome","alias":["altri modi in cui compare"],"ruolo":"ruolo o null","azienda":"azienda/cliente o null",
 "progetti":["progetti in cui è coinvolta"],"oggi":["1-3 fatti di oggi, frasi brevi, con il canale (call/email/Teams)"],
 "gliDevo":["cose che ${this.cfg.userName} deve a questa persona, emerse oggi"],"miDeve":["cose che questa persona deve a ${this.cfg.userName}, emerse oggi"]}]}`;
    const { result } = await runClaude(prompt, { model: this.cfg.model, cmd: this.cfg.claudeCmd, cwd: this.cfg.dataDir, timeoutMs: 240000 });
    const j = extractJSON(result);
    if (!j || !Array.isArray(j.persone)) throw new Error('risposta non valida');
    const arr = a => (Array.isArray(a) ? a : []).map(x => String(x).trim()).filter(Boolean);
    const me = norm(this.cfg.userName);
    const touched = [];
    for (const x of j.persone) {
      const name = String(x.nome || '').trim();
      if (!name || norm(name) === me || norm(name).split(' ').length < 2 || /[()]|n\.d\.|sconosciut|unknown/i.test(name)) continue;
      let key = this._resolve(name);
      for (const al of arr(x.alias)) key = key || this._resolve(al);
      if (!key) { key = norm(name).replace(/ /g, '-'); this.people[key] = { name, aliases: [], progetti: [], interazioni: [], created: day }; }
      const p = this.people[key];
      p.aliases = [...new Set([...(p.aliases || []), ...arr(x.alias)].filter(a => norm(a) !== norm(p.name)))];
      if (x.ruolo) p.ruolo = String(x.ruolo).trim();
      if (x.azienda) p.azienda = String(x.azienda).trim();
      p.progetti = [...new Set([...(p.progetti || []), ...arr(x.progetti)])].slice(-12);
      p.interazioni = (p.interazioni || []).filter(i => i.date !== day);
      for (const f of arr(x.oggi)) p.interazioni.push({ date: day, text: f });
      p.interazioni = p.interazioni.slice(-60);
      p.gliDevo = { date: day, items: arr(x.gliDevo) };
      p.miDeve = { date: day, items: arr(x.miDeve) };
      p.lastSeen = day;
      touched.push(key);
    }
    this._savePeople();
    for (const k of touched) { try { this._writePerson(k); } catch (e) { console.error('[diary] scheda', k, e.message); } }
    return touched.map(k => this.people[k].name);
  }

  _writePerson(key) {
    const p = this.people[key];
    const n = norm(p.name), names = [p.name, ...(p.aliases || [])].map(norm);
    const mentions = t => [...(t.people || []), t.waitingOn].filter(Boolean).some(x => names.includes(norm(x)) || norm(x).includes(n));
    const open = this.engine.state.todos.filter(t => t.status !== 'done' && mentions(t));
    const waitingFrom = open.filter(t => t.status === 'waiting');
    const mine = open.filter(t => t.status !== 'waiting');
    const li = a => a.map(x => `- ${x}`).join('\n');
    const byDate = {};
    for (const i of [...(p.interazioni || [])].reverse()) (byDate[i.date] ||= []).push(i.text);
    const parts = [
      `**Ruolo:** ${p.ruolo || '—'}  \n**Azienda:** ${p.azienda || '—'}${p.progetti?.length ? `  \n**Progetti:** ${p.progetti.map(n => this._projectLink(n)).join(', ')}` : ''}`,
      mine.length || p.gliDevo?.items?.length ? `## Gli devo\n${li([...mine.map(t => `${t.title}${t.due ? ` (entro ${t.due})` : ''} — to-do`), ...(p.gliDevo?.items || []).map(x => `${x} _(${p.gliDevo.date})_`)])}` : '',
      waitingFrom.length || p.miDeve?.items?.length ? `## Mi deve\n${li([...waitingFrom.map(t => `${t.title} — in attesa`), ...(p.miDeve?.items || []).map(x => `${x} _(${p.miDeve.date})_`)])}` : '',
      `## Interazioni\n${Object.entries(byDate).map(([d, l]) => `- [[${this.cfg.diaryFolder}/${d}|${d}]]\n${l.map(x => `  - ${x}`).join('\n')}`).join('\n')}`,
      `<small>Aggiornata da GengaNote · ultima interazione ${p.lastSeen}</small>`,
    ].filter(Boolean);
    writeManaged(this.personFile(p.name),
      `---\ntipo: persona\n${p.aliases?.length ? `aliases: [${p.aliases.map(a => JSON.stringify(a)).join(', ')}]\n` : ''}---\n# ${p.name}\n\n`,
      parts.join('\n\n'), `\n## Note mie\n\n`);
  }

  // ---------- schede progetto ----------
  projectFile(name) { return path.join(this.cfg.vaultPath, this.cfg.projectsFolder, `${safeName(name)}.md`); }
  _saveProjects() { fs.writeFileSync(this.projectsFile + '.tmp', JSON.stringify(this.projects, null, 1)); fs.renameSync(this.projectsFile + '.tmp', this.projectsFile); }

  _resolveProject(name) {
    const n = norm(name);
    if (!n) return null;
    for (const [k, p] of Object.entries(this.projects)) if (norm(p.name) === n || (p.aliases || []).some(a => norm(a) === n)) return k;
    return null;
  }

  // to-do aperti del progetto (match sul campo progetto del to-do con nome o alias)
  _projectTodos(p) {
    const names = [p.name, ...(p.aliases || [])].map(norm);
    return this.engine.state.todos.filter(t => t.status !== 'done' && t.project && names.includes(norm(t.project)));
  }

  async _updateProjects(day, bundle, people = []) {
    const todoProjects = [...new Set(this.engine.state.todos.filter(t => t.project).map(t => t.project))];
    const known = Object.values(this.projects).map(p => ({ nome: p.name, alias: p.aliases || [], cliente: p.cliente || null }));
    const prompt = `Dai dati della giornata di lavoro di ${this.cfg.userName} (consulente) estrai i PROGETTI su cui c'è stata attività oggi (call, email, Teams, commit, to-do).
Un progetto è un'iniziativa di lavoro con un nome (es. un cliente + un tema). NON creare progetti per cose personali, generiche o una tantum.
Se un progetto esiste già (in "noti" o tra i progetti dei to-do), usa ESATTAMENTE quel nome; mettile varianti in "alias" (es. "QI360", "Quality Intelligence 360").
Solo FATTI dai dati, niente invenzioni né giudizi su persone.
Per le persone usa questi nomi quando possibile: ${people.join(', ') || '—'}.

NOTI: ${JSON.stringify(known).slice(0, 15000)}
PROGETTI DEI TO-DO: ${JSON.stringify(todoProjects)}

DATI DEL GIORNO (JSON):
${JSON.stringify(bundle).slice(0, 80000)}

Rispondi SOLO con JSON:
{"progetti":[{"nome":"...","alias":["..."],"cliente":"cliente o null","stato":"una frase: a che punto è il progetto dopo oggi",
 "oggi":["1-4 fatti di oggi, frasi brevi"],"decisioni":["decisioni prese oggi"],
 "openPoints":[{"cosa":"...","chi":"responsabile o null","entro":"scadenza o null"}],
 "persone":["Nome Cognome coinvolti"],"repo":["nomi dei repo git dei commit di oggi che riguardano il progetto"]}]}`;
    const { result } = await runClaude(prompt, { model: this.cfg.model, cmd: this.cfg.claudeCmd, cwd: this.cfg.dataDir, timeoutMs: 240000 });
    const j = extractJSON(result);
    if (!j || !Array.isArray(j.progetti)) throw new Error('risposta non valida');
    const arr = a => (Array.isArray(a) ? a : []).map(x => String(x).trim()).filter(Boolean);
    const touched = [];
    for (const x of j.progetti) {
      const name = String(x.nome || '').trim();
      if (!name) continue;
      let key = this._resolveProject(name);
      for (const al of arr(x.alias)) key = key || this._resolveProject(al);
      if (!key) {
        // se coincide con un progetto dei to-do uso quel nome come canonico
        const canon = todoProjects.find(t => norm(t) === norm(name) || arr(x.alias).some(a => norm(a) === norm(t))) || name;
        key = norm(canon).replace(/ /g, '-');
        this.projects[key] = { name: canon, aliases: [], persone: [], repo: [], decisioni: [], cronologia: [], created: day };
      }
      const p = this.projects[key];
      p.aliases = [...new Set([...(p.aliases || []), ...arr(x.alias), name].filter(a => norm(a) !== norm(p.name)))];
      if (x.cliente) p.cliente = String(x.cliente).trim();
      if (x.stato) p.stato = { date: day, text: String(x.stato).trim() };
      p.persone = [...new Set([...(p.persone || []), ...arr(x.persone)])].slice(-30);
      p.repo = [...new Set([...(p.repo || []), ...arr(x.repo)])];
      p.decisioni = (p.decisioni || []).filter(d => d.date !== day).concat(arr(x.decisioni).map(text => ({ date: day, text }))).slice(-80);
      p.cronologia = (p.cronologia || []).filter(d => d.date !== day).concat(arr(x.oggi).map(text => ({ date: day, text }))).slice(-150);
      const ops = (Array.isArray(x.openPoints) ? x.openPoints : []).filter(o => o && o.cosa)
        .map(o => ({ cosa: String(o.cosa).trim(), chi: o.chi ? String(o.chi).trim() : null, entro: o.entro ? String(o.entro).trim() : null }));
      if (ops.length) p.openPoints = { date: day, items: ops };
      p.lastSeen = day;
      touched.push(key);
    }
    this._saveProjects();
    for (const k of touched) { try { this._writeProject(k); } catch (e) { console.error('[diary] progetto', k, e.message); } }
    // le schede persona di oggi linkano i progetti
    for (const k of Object.keys(this.people)) if (this.people[k].lastSeen === day) { try { this._writePerson(k); } catch {} }
    return touched.map(k => this.projects[k].name);
  }

  _personLink(name) {
    const k = this._resolve(name);
    return k ? `[[${this.cfg.peopleFolder}/${safeName(this.people[k].name)}|${this.people[k].name}]]` : name;
  }

  _projectLink(name) {
    const k = this._resolveProject(name);
    return k ? `[[${this.cfg.projectsFolder}/${safeName(this.projects[k].name)}|${this.projects[k].name}]]` : name;
  }

  _writeProject(key) {
    const p = this.projects[key];
    const todos = this._projectTodos(p);
    const dl = d => `[[${this.cfg.diaryFolder}/${d}|${d.slice(8, 10)}/${d.slice(5, 7)}]]`;
    const group = list => {
      const by = {};
      for (const i of [...list].reverse()) (by[i.date] ||= []).push(i.text);
      return Object.entries(by).map(([d, l]) => `- ${dl(d)}\n${l.map(x => `  - ${x}`).join('\n')}`).join('\n');
    };
    const head = [
      p.cliente && `**Cliente:** ${p.cliente}`,
      p.stato && `**Stato:** ${p.stato.text} _(${p.stato.date.slice(8, 10)}/${p.stato.date.slice(5, 7)})_`,
      p.persone?.length && `**Persone:** ${p.persone.map(n => this._personLink(n)).join(' · ')}`,
      p.repo?.length && `**Repo:** ${p.repo.join(', ')}`,
    ].filter(Boolean).join('  \n');
    const op = o => `${o.cosa}${o.chi ? ` — ${o.chi}` : ''}${o.entro ? `, entro ${o.entro.replace(/^entro\s+/i, '')}` : ''}`;
    const parts = [
      head,
      todos.length ? `## To-do aperti\n${todos.map(t => `- ${t.status === 'waiting' ? '⏳ ' : ''}${t.title}${t.due ? ` (entro ${t.due})` : ''}${t.waitingOn ? ` — aspetto ${t.waitingOn}` : ''}`).join('\n')}` : '',
      p.openPoints?.items?.length ? `## Open points _(aggiornati al ${p.openPoints.date.slice(8, 10)}/${p.openPoints.date.slice(5, 7)})_\n${p.openPoints.items.map(o => `- ${op(o)}`).join('\n')}` : '',
      p.decisioni?.length ? `## Decisioni\n${group(p.decisioni)}` : '',
      p.cronologia?.length ? `## Cronologia\n${group(p.cronologia)}` : '',
      `<small>Aggiornata da GengaNote · ultima attività ${p.lastSeen}</small>`,
    ].filter(Boolean);
    writeManaged(this.projectFile(p.name),
      `---\ntipo: progetto\n${p.aliases?.length ? `aliases: [${p.aliases.map(a => JSON.stringify(a)).join(', ')}]\n` : ''}---\n# ${p.name}\n\n`,
      parts.join('\n\n'), `\n## Note mie\n\n`);
  }

  // ---------- pianificazione ----------
  // chiamato ogni minuto: alle diaryTime scrive il diario di oggi; all'avvio recupera quello di ieri se manca
  tick(beforeRun) {
    if (this.cfg.mock || !this.cfg.vaultPath || this.working) return;
    const now = new Date(), today = localISO(now);
    const [h, m] = String(this.cfg.diaryTime).split(':').map(Number);
    const due = now.getHours() * 60 + now.getMinutes() >= h * 60 + (m || 0);
    const y = new Date(now); y.setDate(y.getDate() - 1); const yesterday = localISO(y);
    const isWorkday = d => { const g = new Date(d + 'T12:00:00').getDay(); return g !== 0 && g !== 6; };
    let day = null;
    if (due && !this.state[today] && isWorkday(today)) day = today;
    else if (!this.state[yesterday] && isWorkday(yesterday) && this.state._since && this.state._since < yesterday) day = yesterday;
    if (!this.state._since) { this.state._since = today; this._saveState(); } // niente recuperi per i giorni prima dell'installazione
    if (!day) return;
    this.working = day; this._setStep('aspetto il sync di Granola');
    Promise.resolve(beforeRun && beforeRun()).catch(() => {}).finally(() => { this.working = null; this.request(day); });
  }

  snapshot() {
    return { working: this.working, step: this.step, days: Object.fromEntries(Object.entries(this.state).filter(([k]) => !k.startsWith('_'))), diaryTime: this.cfg.diaryTime, vault: this.cfg.vaultPath ? path.basename(this.cfg.vaultPath) : null, diaryFolder: this.cfg.diaryFolder };
  }
}

module.exports = { Diary, writeManaged, safeName };
