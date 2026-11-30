// "Procedi": Gengar porta avanti un task direttamente sul PC.
// 1) piano  → Opus (fase decisionale) legge il task e scrive cosa farà, passo per passo, in JSON
// 2) conferma → il pannello mostra il piano in un pop-up di Gengar: Esegui / Annulla (si può aggiungere un'indicazione)
// 3) esecuzione → Claude CLI con il server "pc" (src/bot/pc-mcp.js: schermo, mouse, tastiera, Outlook/Excel/PowerPoint)
//    più gli strumenti normali (PowerShell, file). Si vede tutto: il bottino segue il cursore e racconta cosa fa,
//    la pillola in alto ha Pausa e STOP. STOP = flag letto dal server prima di ogni azione + kill del processo.
// Modelli: Opus per il piano; per l'esecuzione Haiku se basta COM/file, Opus se deve guardare lo schermo e cliccare.
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { spawn, execFile } = require('child_process');
const { runClaude, extractJSON } = require('./claude');

const MODELS = { haiku: 'claude-haiku-5-5', opus: 'claude-opus-5-5' };
const quote = a => '"' + String(a).replace(/"/g, '\\"') + '"';

function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT; delete env.CLAUDE_CODE_SSE_PORT;
  return env;
}
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else child.kill('SIGKILL');
}

class Actions extends EventEmitter {
  constructor(cfg, engine) {
    super();
    this.cfg = cfg; this.engine = engine;
    this.dir = path.join(cfg.dataDir, 'bot');
    fs.mkdirSync(this.dir, { recursive: true });
    this.run = null;   // { todoId, plan, phase: 'planning'|'ready'|'running'|'paused'|'done'|'error'|'stopped', log: [], child }
  }

  snapshot() {
    const r = this.run;
    return r ? { todoId: r.todoId, phase: r.phase, plan: r.plan, error: r.error || null, log: r.log.slice(-40), result: r.result || null } : null;
  }
  _set(patch) { Object.assign(this.run, patch); this.emit('change', this.snapshot()); }
  _log(text, kind = 'info') { if (!this.run) return; this.run.log.push({ t: Date.now(), kind, text: String(text).slice(0, 600) }); this.emit('change', this.snapshot()); }

  _todo(id) { return (this.engine.state.todos || []).find(t => t.id === id); }

  // ---------- 1. piano (Opus) ----------
  async plan(todoId, hint = '') {
    if (this.run && ['planning', 'running', 'paused'].includes(this.run.phase)) return { ok: false, error: 'Sto già lavorando a un altro task.' };
    const t = this._todo(todoId);
    if (!t) return { ok: false, error: 'Task non trovato' };
    this.run = { todoId, phase: 'planning', plan: null, log: [], hint };
    this.emit('change', this.snapshot());
    const prompt = `Sei Gengar, l'assistente di ${this.cfg.userName || 'User'} su un PC Windows 11 (Outlook classico, Excel, PowerPoint, Teams, browser).
Devi preparare un PIANO per portare avanti questo task direttamente sul suo PC. Non eseguire nulla: solo il piano.

TASK: ${t.title}
Dettaglio: ${t.detail || '-'}
Prossimo passo: ${t.nextStep || '-'}
Progetto: ${t.project || '-'} · Persone: ${(t.people || []).join(', ') || '-'} · Scadenza: ${t.due || '-'}
${t.target ? 'File/percorso già indicato per questo task: ' + t.target : ''}
${hint ? 'Indicazione di ' + (this.cfg.userName || 'User') + ': ' + hint : ''}

Puoi leggere file (Read/Glob/Grep) per capire meglio, se serve un percorso.
Rispondi SOLO con JSON:
{"summary":"una frase su cosa farai","steps":["passo concreto 1","passo 2",...],
 "email":{"to":"...","cc":"","subject":"...","body":"testo completo"} | null   (le email restano SEMPRE bozze: le invia l'utente),
 "files":[{"path":"percorso assoluto","change":"cosa cambierai"}],
 "needsScreen": true se dovrai guardare lo schermo e usare mouse/tastiera (app senza COM, siti web, Teams), false se bastano Outlook/Excel/PowerPoint via COM e file,
 "missing":["informazioni che mancano e che devo chiedere prima (es. percorso del file)"]}
Passi brevi, in italiano, in seconda persona verso l'utente ("Apro…", "Scrivo…", "Invio…"). Se manca qualcosa di essenziale mettilo in "missing" invece di inventare.`;
    try {
      const addDirs = [this.cfg.vaultPath, path.join(require('os').homedir(), 'Documents'), path.join(require('os').homedir(), 'Desktop'), ...(this.cfg.botDirs || [])].filter(d => d && fs.existsSync(d));
      const { result } = await runClaude(prompt, { model: MODELS.opus, cmd: this.cfg.claudeCmd, cwd: this.cfg.dataDir, tools: ['Read', 'Glob', 'Grep'], addDirs, timeoutMs: 180000 });
      const plan = extractJSON(result);
      if (!plan || !Array.isArray(plan.steps)) throw new Error('piano non valido');
      this._set({ phase: 'ready', plan });
      return { ok: true, plan };
    } catch (e) {
      this._set({ phase: 'error', error: e.message });
      return { ok: false, error: e.message };
    }
  }

  // ---------- 2/3. esecuzione ----------
  execute(extra = '') {
    const r = this.run;
    if (!r || r.phase !== 'ready') return { ok: false, error: 'Nessun piano pronto' };
    const t = this._todo(r.todoId) || { title: '?' };
    for (const f of ['stop', 'pause']) try { fs.unlinkSync(path.join(this.dir, f)); } catch {}
    const mcpFile = path.join(this.dir, 'mcp.json');
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { pc: {
      type: 'stdio', command: process.platform === 'win32' ? 'node' : 'node',
      args: [path.join(__dirname, 'bot', 'pc-mcp.js')], env: { GENGA_BOT_DIR: this.dir },
    } } }));
    const model = r.plan.needsScreen ? MODELS.opus : MODELS.haiku;
    const prompt = `Sei Gengar e stai lavorando DAL VIVO sul PC Windows di ${this.cfg.userName || 'User'}, che ti guarda e ha approvato questo piano.
TASK: ${t.title}
PIANO APPROVATO:
${JSON.stringify(r.plan, null, 1)}
${extra ? 'Indicazione aggiuntiva: ' + extra : ''}

Regole:
- Esegui il piano fino in fondo. Preferisci gli strumenti mcp__pc__outlook_*/excel_*/ppt_* (affidabili) al clic sullo schermo; usa screenshot + mouse/tastiera per tutto il resto. Dopo ogni azione a schermo fai uno screenshot per verificare.
- Prima di ogni passo scrivi UNA riga breve in italiano su cosa stai per fare (la vede l'utente nel fumetto).
- EMAIL: non inviarle MAI. Preparale con mcp__pc__outlook_mail / mcp__pc__outlook_reply (bozza aperta a schermo) e lasciale lì: le invia ${this.cfg.userName || 'User'}. Non premere Invia in Outlook o Outlook web e non spedire posta con PowerShell. Tutto il resto (file, app, messaggi, siti) puoi farlo fino in fondo.
- Se uno strumento risponde "Fermato dall'utente", fermati subito e non fare altro.
- Se qualcosa non va come previsto e non puoi rimediare in sicurezza, fermati e spiega.
- Alla fine rispondi con un riepilogo di 1-3 righe di cosa hai fatto (file toccati, email inviate, backup creati).`;
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model,
      '--mcp-config', mcpFile, '--strict-mcp-config', '--setting-sources', '',
      '--allowedTools', 'mcp__pc,Bash,PowerShell,Read,Write,Edit,Glob,Grep',
      '--no-session-persistence'];
    const cmd = this.cfg.claudeCmd || 'claude';
    const opts = { cwd: this.dir, env: cleanEnv({ GENGA_BOT_DIR: this.dir }), windowsHide: true };
    const child = process.platform === 'win32' ? spawn([cmd, ...args.map(quote)].join(' '), { ...opts, shell: true }) : spawn(cmd, args, opts);
    this._set({ phase: 'running', child: undefined, model, startedAt: Date.now() });
    r.child = child;
    this._log('Parto (' + (model === MODELS.opus ? 'Opus, uso lo schermo' : 'Haiku, via Office') + ')');
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) this._onStream(line); }
    });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    child.stdin.end(prompt, 'utf8');
    const timer = setTimeout(() => { this._log('Tempo scaduto (20 min): mi fermo', 'error'); this.stop(); }, 20 * 60 * 1000);
    child.on('close', code => {
      clearTimeout(timer);
      if (!this.run || this.run !== r) return;
      if (r.phase === 'stopped') return;
      if (r.result) this._set({ phase: 'done' });
      else this._set({ phase: 'error', error: (err || 'terminato senza risultato (codice ' + code + ')').slice(0, 400) });
      this._finish();
    });
    return { ok: true };
  }

  _onStream(line) {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) {
      for (const c of m.message.content) {
        if (c.type === 'text' && c.text.trim()) { this._log(c.text.trim(), 'say'); this.emit('say', c.text.trim().split('\n')[0]); }
        if (c.type === 'tool_use') this._log(c.name.replace(/^mcp__pc__/, '') + ' ' + JSON.stringify(c.input || {}).slice(0, 200), 'tool');
      }
    } else if (m.type === 'result') {
      this.run.result = m.result || '';
      if (m.is_error) this.run.error = m.result || m.subtype;
    }
  }

  _finish() {
    const r = this.run;
    try {
      fs.appendFileSync(path.join(this.dir, 'runs.log'), JSON.stringify({ t: new Date().toISOString(), todoId: r.todoId, phase: r.phase, summary: r.plan && r.plan.summary, result: r.result, error: r.error }) + '\n');
    } catch {}
    // traccia sul task: cosa ha fatto Gengar (il task resta aperto, lo chiude l'utente)
    if (r.phase === 'done' && r.result) try { this.engine.update(r.todoId, { botNote: r.result.slice(0, 600), botAt: new Date().toISOString() }); } catch {}
  }

  pause(on) {
    const r = this.run; if (!r || !['running', 'paused'].includes(r.phase)) return;
    const f = path.join(this.dir, 'pause');
    if (on) fs.writeFileSync(f, '1'); else try { fs.unlinkSync(f); } catch {}
    this._set({ phase: on ? 'paused' : 'running' });
    this._log(on ? 'In pausa' : 'Riprendo');
  }

  stop() {
    const r = this.run; if (!r) return;
    try { fs.writeFileSync(path.join(this.dir, 'stop'), '1'); } catch {}
    try { fs.unlinkSync(path.join(this.dir, 'pause')); } catch {}
    killTree(r.child);
    if (['planning', 'ready', 'running', 'paused'].includes(r.phase)) { this._set({ phase: 'stopped' }); this._log('Fermato da te', 'error'); this._finish(); }
  }

  dismiss() { if (this.run && !['running', 'paused', 'planning'].includes(this.run.phase)) { this.run = null; this.emit('change', null); } }

  setTarget(todoId, target) { return this.engine.update(todoId, { target: String(target || '').trim() || null }); }
}

module.exports = { Actions };
