// "▶ Procedi" sui task: pop-up con il piano (Opus), poi Esegui → il bot lavora sul PC sotto i tuoi occhi.
(() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let snap = null;

  const box = document.createElement('div');
  box.id = 'actModal';
  box.hidden = true;
  document.body.appendChild(box);

  const css = document.createElement('style');
  css.textContent = `
#actModal { position: fixed; inset: 6px; z-index: 50; display: flex; align-items: flex-end; justify-content: center; background: rgba(0,0,0,.28); border-radius: 18px; }
#actModal[hidden] { display: none; }
#actModal .sheet { width: 100%; max-height: 92%; overflow: auto; background: var(--card); border-radius: 16px; padding: 14px 14px 12px; box-shadow: var(--shadow); animation: actIn .28s var(--spring); }
@keyframes actIn { from { transform: translateY(24px); opacity: 0; } }
#actModal .hd { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; }
#actModal .orb { width: 34px; height: 34px; border-radius: 50%; flex: none; background: radial-gradient(circle at 35% 35%, #8ff0d0, #6b5bd6); box-shadow: 0 0 0 3px var(--accent-soft); }
#actModal .orb.busy { animation: actPulse 1.1s ease-in-out infinite; }
@keyframes actPulse { 50% { transform: scale(.88); box-shadow: 0 0 0 7px var(--accent-soft); } }
#actModal h3 { margin: 0; font-size: 14px; }
#actModal .sub { color: var(--muted); font-size: 12px; }
#actModal ol { margin: 6px 0 8px; padding-left: 20px; }
#actModal li { margin: 3px 0; }
#actModal .card { background: var(--fill2); border-radius: 10px; padding: 8px 10px; margin: 6px 0; font-size: 12px; white-space: pre-wrap; }
#actModal .card b { display: block; margin-bottom: 2px; }
#actModal .warn { background: var(--fire-soft); }
#actModal textarea { width: 100%; box-sizing: border-box; border: 0; background: var(--fill); border-radius: 8px; padding: 6px 8px; font: inherit; resize: vertical; min-height: 34px; color: var(--text); }
#actModal .row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 10px; }
#actModal .log { max-height: 180px; overflow: auto; font-size: 12px; }
#actModal .log div { padding: 2px 0; border-bottom: 1px solid var(--line); }
#actModal .log .tool { color: var(--muted); font-family: ui-monospace, Consolas, monospace; font-size: 11px; }
#actModal .log .error { color: var(--fire); }
.item .proceed { margin-top: 5px; border: 0; background: var(--accent-soft); color: var(--accent); border-radius: 999px; padding: 3px 11px; font-size: 11.5px; font-weight: 600; cursor: pointer; }
.item .proceed:hover { background: var(--accent); color: #fff; }
.item .botnote { margin-top: 3px; font-size: 11.5px; color: var(--muted); }
`;
  document.head.appendChild(css);

  function render() {
    const s = snap;
    if (!s) { box.hidden = true; return; }
    box.hidden = false;
    const p = s.plan || {};
    const head = (title, sub, busy) => `<div class="hd"><div class="orb ${busy ? 'busy' : ''}"></div><div><h3>${esc(title)}</h3><div class="sub">${esc(sub || '')}</div></div></div>`;
    let h = '';
    if (s.phase === 'planning') {
      h = head('Ci penso un attimo…', 'Preparo il piano (Opus)', true) + `<div class="row"><button class="btn" data-a="stop">Annulla</button></div>`;
    } else if (s.phase === 'ready') {
      const missing = (p.missing || []).filter(Boolean);
      h = head('Ecco cosa farò sul tuo PC', p.summary, false)
        + `<ol>${(p.steps || []).map(x => `<li>${esc(x)}</li>`).join('')}</ol>`
        + (p.email ? `<div class="card"><b>✉️ Bozza email (la invii tu)</b>A: ${esc(p.email.to)}${p.email.cc ? '\nCc: ' + esc(p.email.cc) : ''}\nOggetto: ${esc(p.email.subject)}\n\n${esc(p.email.body)}</div>` : '')
        + ((p.files || []).length ? `<div class="card"><b>📄 File che tocco (prima faccio un backup)</b>${p.files.map(f => esc(f.path) + ' — ' + esc(f.change)).join('\n')}</div>` : '')
        + (missing.length ? `<div class="card warn"><b>Mi manca</b>${missing.map(esc).join('\n')}</div>` : '')
        + `<div class="sub">${p.needsScreen ? '🖱️ Userò mouse e tastiera: guarda il bot vicino al cursore.' : '⚙️ Lavoro via Outlook/Excel/PowerPoint.'} Fermi tutto con ■ STOP o Ctrl+Alt+Q.</div>`
        + `<textarea id="actExtra" placeholder="${missing.length ? 'Rispondi qui a cosa manca, poi Rifai il piano' : 'Vuoi cambiare qualcosa? Scrivilo qui (facoltativo)'}"></textarea>`
        + `<div class="row"><button class="btn" data-a="dismiss">Rifiuta</button><button class="btn" data-a="replan">Rifai il piano</button><button class="btn primary" data-a="run" ${missing.length ? 'title="Mancano informazioni: meglio rifare il piano"' : ''}>✓ Accetta e parti</button></div>`;
    } else if (s.phase === 'running' || s.phase === 'paused') {
      h = head(s.phase === 'paused' ? 'In pausa' : 'Sto lavorando…', p.summary, s.phase === 'running') + logHTML(s)
        + `<div class="row"><button class="btn" data-a="pause">${s.phase === 'paused' ? '▶ Riprendi' : '⏸ Pausa'}</button><button class="btn danger" data-a="stop">■ STOP</button></div>`;
    } else {
      const title = s.phase === 'done' ? 'Fatto ✓' : s.phase === 'stopped' ? 'Fermato' : 'Qualcosa non è andato';
      h = head(title, p.summary, false)
        + (s.result ? `<div class="card">${esc(s.result)}</div>` : '')
        + (s.error && s.phase !== 'done' ? `<div class="card warn">${esc(s.error)}</div>` : '')
        + logHTML(s)
        + `<div class="row"><button class="btn primary" data-a="dismiss">Chiudi</button></div>`;
    }
    box.innerHTML = `<div class="sheet">${h}</div>`;
    const lg = box.querySelector('.log'); if (lg) lg.scrollTop = lg.scrollHeight;
  }
  const logHTML = s => (s.log || []).length ? `<div class="log">${s.log.map(l => `<div class="${l.kind}">${esc(l.text)}</div>`).join('')}</div>` : '';

  box.addEventListener('click', async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    const extra = (box.querySelector('#actExtra')?.value || '').trim();
    if (a === 'run') api.invoke('act:execute', extra);
    else if (a === 'replan') { const id = snap.todoId; await api.invoke('act:dismiss'); api.invoke('act:plan', id, extra); }
    else if (a === 'stop') api.invoke('act:stop');
    else if (a === 'pause') api.invoke('act:pause', snap.phase !== 'paused');
    else if (a === 'dismiss') { await api.invoke('act:dismiss'); }
  });
  box.addEventListener('keydown', e => { if (e.key === 'Escape' && snap && ['ready', 'done', 'error', 'stopped'].includes(snap.phase)) { e.stopPropagation(); api.invoke('act:dismiss'); } });

  window.actStart = async id => {
    const r = await api.invoke('act:plan', id, '');
    if (r && !r.ok && r.error) alert(r.error);
  };
  api.on('act', s => { snap = s; render(); });
  api.invoke('act:get').then(s => { snap = s; render(); });
})();
