const $ = s => document.querySelector(s);
const PRIO = { alta: 0, media: 1, bassa: 2 };
const WD = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab'];
let S = null;
const expanded = new Set();
let tab = 'todo';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
// Soglie calcolate una volta al cambio di giorno, anche per le scadenze in calendario.
let deadlines;
const isUrgent = t => t.status === 'open' && t.due && t.due <= deadlines.tomorrow && t.due >= deadlines.recent;

function dueInfo(due) {
  if (!due) return null;
  const diff = Math.round((new Date(due + 'T12:00:00') - new Date(S.today + 'T12:00:00')) / 864e5);
  if (diff < 0) return { label: `scaduto da ${-diff} g`, cls: 'overdue' };
  if (diff === 0) return { label: 'oggi', cls: 'today' };
  if (diff === 1) return { label: 'domani', cls: 'today' };
  const d = new Date(due + 'T12:00:00');
  if (diff < 7) return { label: `${WD[d.getDay()]} ${d.getDate()}`, cls: '' };
  return { label: `${d.getDate()}/${d.getMonth() + 1}`, cls: '' };
}

function ago(iso) {
  if (!iso) return 'mai';
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return 'adesso';
  if (m < 60) return `${m} min fa`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h fa` : `${Math.round(h / 24)} g fa`;
}

// ordine: urgenti prima; poi i to-do senza posizione manuale (nuovi, ordinati in automatico); poi quelli spostati a mano (rank)
function rankCmp(a, b) {
  const ra = a.rank != null, rb = b.rank != null;
  if (ra && rb) return a.rank - b.rank;
  if (ra !== rb) return ra ? 1 : -1;
  return 0;
}
const compareTodos = (a, b) => rankCmp(a, b) || (PRIO[a.priority] - PRIO[b.priority])
  || (a.due || '9999').localeCompare(b.due || '9999') || (b.createdAt || '').localeCompare(a.createdAt || '');
let groupsOrder = []; // ids ordinati per ogni gruppo visibile (serve a spostare su/giù)

// ---------- filtro progetto + ricerca ----------
const NOPROJ = '__none__';
let fq = '', fproj = '';
const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const filtering = () => !!(fq || fproj);
let searchTerms = [], highlightPattern = null;
function prepareSearch(query) {
  fq = query;
  searchTerms = norm(query).split(/\s+/).filter(Boolean);
  // Il testo da evidenziare è già passato da esc().
  const words = fq.split(/\s+/).filter(w => w.length > 1).map(w => esc(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  highlightPattern = words.length ? new RegExp(`(${words.join('|')})(?![^<]*>)`, 'gi') : null;
}
function matches(t) {
  if (fproj === NOPROJ ? t.project : fproj && t.project !== fproj) return false;
  if (!searchTerms.length) return true;
  const hay = norm([t.title, t.nextStep, t.detail, t.project, t.waitingOn, ...(t.people || []), t.source?.title].join(' '));
  return searchTerms.every(word => hay.includes(word));
}
function hl(escaped) {
  return highlightPattern && tab !== 'cal' ? escaped.replace(highlightPattern, '<mark>$1</mark>') : escaped;
}
function fillProjects() {
  const sel = $('#fProject');
  const counts = new Map();
  let none = 0;
  for (const t of S.todos) if (t.status !== 'done') { if (t.project) counts.set(t.project, (counts.get(t.project) || 0) + 1); else none++; }
  const all = [...new Set([...counts.keys(), ...S.todos.map(t => t.project).filter(Boolean)])]
    .sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b, 'it'));
  if (fproj && fproj !== NOPROJ && !all.includes(fproj)) fproj = '';
  const html = '<option value="">Tutti i progetti</option>'
    + all.map(p => `<option value="${esc(p)}">${esc(p)}${counts.get(p) ? ` (${counts.get(p)})` : ''}</option>`).join('')
    + `<option value="${NOPROJ}">Senza progetto${none ? ` (${none})` : ''}</option>`;
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; } // non richiudo la tendina se non è cambiata
  sel.value = fproj;
  sel.classList.toggle('on', !!fproj);
}
function setFilter(q = fq, p = fproj) {
  // Normalizza solo il filtro. Riscrivere il campo durante la digitazione elimina spazi e sposta il cursore.
  const query = q.trim();
  if (query === fq && p === fproj) return;
  if (query !== fq) prepareSearch(query);
  fproj = p;
  renderLists();
}

function itemHTML(t) {
  const di = dueInfo(t.due);
  const enriching = S.enriching.includes(t.id);
  const open = expanded.has(t.id);
  const meta = [];
  if (di) meta.push(`<span class="due ${di.cls}">📅 ${di.label}</span>`);
  if (t.project) meta.push(`<span class="chip" data-act="proj" data-proj="${esc(t.project)}" title="Mostra solo ${esc(t.project)}">${hl(esc(t.project))}</span>`);
  if (t.waitingOn) meta.push(`<span>⏳ ${hl(esc(t.waitingOn))}</span>`);
  else if (t.people?.length) meta.push(`<span>👥 ${hl(esc(t.people.slice(0, 3).join(', ')))}</span>`);
  if (enriching) meta.push(`<span class="sparkle">✨ sto analizzando…</span>`);
  const src = t.source?.type === 'granola' ? `📞 ${esc(t.source.title)}` : t.source?.type === 'chat' ? '💬 da chat' : '✍️ aggiunto a mano';

  return `<div class="item p-${t.priority} ${isUrgent(t) ? 'urgent' : ''} ${t.status === 'done' ? 'done' : ''}" data-id="${t.id}">
    <button class="check" data-act="toggle" title="${t.status === 'done' ? 'Riapri' : 'Fatto'}">${t.status === 'done' ? '✓' : ''}</button>
    <div class="body" data-act="expand">
      <div class="title">${hl(esc(t.title))}</div>
      ${t.status !== 'done' ? `<button class="proceed" data-act="proceed" title="Il bot valuta il task, ti propone i passaggi e parte solo se accetti">▶ Avvia bot</button>` : ''}
      ${t.botNote ? `<div class="botnote" title="Ultimo lavoro di Gengar sul PC">🤖 ${esc(t.botNote.split('\n')[0])}</div>` : ''}
      ${t.nextStep && t.status !== 'done' ? `<div class="next">→ ${hl(esc(t.nextStep))}</div>` : ''}
      ${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}
      ${open ? `<div class="details" data-stop>
        ${t.detail ? `<div class="detail">${esc(t.detail)}</div>` : ''}
        <div class="row"><label>Titolo</label><input data-field="title" value="${esc(t.title)}"></div>
        <div class="row"><label>Next step</label><input data-field="nextStep" value="${esc(t.nextStep || '')}"></div>
        <div class="row"><label>File</label><input data-field="target" placeholder="Percorso del file o cartella per Procedi (facoltativo)" value="${esc(t.target || '')}"></div>
        <div class="row"><label>Scadenza</label><input type="date" data-field="due" value="${t.due || ''}">
          <select data-field="priority">${['alta', 'media', 'bassa'].map(p => `<option ${p === t.priority ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
        <div class="row"><label>Stato</label><select data-field="status">
          ${[['open', 'Da fare'], ['waiting', 'In attesa di altri'], ['done', 'Fatto']].map(([v, l]) => `<option value="${v}" ${v === t.status ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="actions">
          ${t.source?.url ? `<button class="link" data-act="open" data-url="${esc(t.source.url)}">${src} ↗</button>` : `<span class="meta">${src}</span>`}
          <button class="btn danger" data-act="remove">Elimina</button>
        </div>
      </div>` : ''}
    </div>
    ${tab === 'todo' && t.status !== 'done' && !filtering() ? `<div class="grip" data-act="grip" title="Tieni premuto e trascina per riordinare">${'<i></i>'.repeat(9)}</div>` : ''}
  </div>`;
}

function groupHTML(title, list, cls = '') {
  return list.length ? `<div class="group ${cls}">${title} · ${list.length}</div>${list.map(itemHTML).join('')}` : '';
}

function openGroups(todos) {
  const urgent = [], week = [], rest = [], stale = [], waiting = [];
  const fresh = [], cutoff = Date.now() - 3 * 3600 * 1000;
  for (const t of todos) {
    if (t.status === 'waiting') waiting.push(t);
    else if (t.source?.type !== 'granola' && Date.parse(t.createdAt) > cutoff) fresh.push(t);
    else if (isUrgent(t)) urgent.push(t);
    else if (t.due && t.due < deadlines.recent) stale.push(t);
    else if (t.due && t.due <= deadlines.week) week.push(t);
    else rest.push(t);
  }
  fresh.sort((a, b) => rankCmp(a, b) || (b.createdAt || '').localeCompare(a.createdAt || ''));
  for (const group of [urgent, week, rest, stale, waiting]) group.sort(compareTodos);
  return [
    ['✨ Appena aggiunti', fresh],
    ['⚠️ Urgenti', urgent, 'fire'], ['📆 Questa settimana', week],
    ['📌 Da fare', rest], ['⌛ Scaduti — ancora da fare?', stale], ['⏳ In attesa di altri', waiting],
  ];
}

// Mantieni i nodi esistenti quando cambia solo lo stato di altre parti del pannello.
const listMarkup = new WeakMap();
function updateList(list, html) {
  if (listMarkup.get(list) === html) return;
  list.innerHTML = html;
  listMarkup.set(list, html);
}

function renderLists() {
  if (!S) return;
  if (tab === 'cal') { renderCal(); return; }
  if (tab !== 'todo' && tab !== 'done') return;
  fillProjects();
  const completed = tab === 'done';
  const all = S.todos.filter(t => (t.status === 'done') === completed);
  const visible = filtering() ? all.filter(matches) : all;
  $('#fCount').textContent = filtering() ? visible.length + ' di ' + all.length : '';
  const noMatch = '<div class="empty">Nessun to-do corrisponde ai filtri.<div class="filter-actions">'
    + '<button type="button" class="btn primary" data-act="clear-filters">Mostra tutti</button>'
    + (tab === 'todo' && fq ? '<button type="button" class="btn" data-act="add-search">Crea to-do dalla ricerca</button>' : '')
    + '</div></div>';

  if (completed) {
    const done = visible.sort((a, b) => (b.doneAt || '').localeCompare(a.doneAt || '')).slice(0, filtering() ? 300 : 80);
    updateList($('#doneList'), done.length ? done.map(itemHTML).join('') : filtering() ? noMatch : '<div class="empty">Ancora niente di completato.</div>');
    return;
  }

  const groups = openGroups(visible);
  // Il riordino deve seguire gli stessi gruppi mostrati, senza trascinare voci nascoste.
  groupsOrder = filtering() ? [] : groups.map(([, items]) => items.map(t => t.id));
  const empty = S.syncing ? 'Sto leggendo le tue chiamate… 🧠' : 'Niente da fare. Goditela ☕';
  updateList($('#todoList'), visible.length ? groups.map(args => groupHTML(...args)).join('')
    : filtering() ? noMatch : '<div class="empty">' + empty + '</div>');
  revealAddedTodo();
}

function renderHeader() {
  $('#cTodo').textContent = S.stats.open || '';
  $('#cTodo').classList.toggle('fire', S.stats.urgent > 0);
  document.querySelectorAll('#modeSw button').forEach(b => b.classList.toggle('on', b.dataset.mode === (S.mode || 'official')));
  const lbl = $('#syncLabel');
  lbl.classList.toggle('err', !!S.lastError);
  lbl.textContent = S.syncing ? (S.syncProgress || 'Sync in corso…')
    : S.lastError ? `⚠️ ${S.lastError}`
    : `Aggiornato ${ago(S.lastSync)} · ogni ${S.syncMinutes} min`;
  $('#syncBtn').classList.toggle('spin', !!S.syncing);
  $('#syncBtn').disabled = !!S.syncing;
  const b = $('#banner');
  if (!S.hasGranola) { b.textContent = 'API key Granola non trovata: aggiungila in config.json (granolaApiKey).'; b.className = 'banner err'; }
  else b.className = 'banner hidden';
}

// --- mini markdown (sicuro: escape prima) ---
function md(src) {
  const lines = esc(src).split(/\r?\n/);
  let html = '', list = null;
  const inline = s => s.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<i>$2</i>').replace(/(^|\s)_([^_]+)_/g, '$1<i>$2</i>');
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const l of lines) {
    let m;
    if ((m = l.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = l.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = l.match(/^#{1,4}\s+(.*)/))) { close(); html += `<h4>${inline(m[1])}</h4>`; }
    else if (!l.trim()) { close(); }
    else { close(); html += `<p>${inline(l)}</p>`; }
  }
  close();
  return html;
}

let lastMode = null;
function render(s) {
  const modeChanged = lastMode !== null && s.mode !== lastMode;
  lastMode = s.mode;
  if (S?.today !== s.today) {
    deadlines = { recent: addDays(s.today, -2), tomorrow: addDays(s.today, 1), week: addDays(s.today, 7) };
  }
  S = s;
  if (modeChanged) onModeChange();
  renderHeader();
  // non ridisegnare la lista mentre l'utente sta scrivendo in un campo dei dettagli (tranne al cambio Mock/Official)
  const ae = document.activeElement;
  if (modeChanged || (!(ae && ae.closest && ae.closest('.details')) && !drag)) renderLists();
}

function setTab(t) {
  tab = t;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('.tab').forEach(s => s.classList.toggle('active', s.id === 'tab-' + t));
  $('#quickAdd').classList.toggle('hidden', t !== 'todo');
  $('#filterbar').classList.toggle('hidden', !['todo', 'done'].includes(t));
  if (S) renderLists(); // aggiorna il contatore "x di y" per la scheda attiva
  if (t === 'ask') setTimeout(() => $('#askInput').focus(), 0);
  if (t === 'todo') setTimeout(() => $('#addInput').focus(), 0);
}

// --- eventi ---
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));
$('#closeBtn').onclick = () => api.send('panel:hide');
$('#syncBtn').onclick = () => api.invoke('sync:now');
document.addEventListener('keydown', e => { if (e.key === 'Escape') api.send('panel:hide'); });

// La notifica dello stato può arrivare prima o dopo la risposta a todo:add.
let addedId = null;
function revealAddedTodo() {
  if (!addedId || tab !== 'todo') return;
  const item = $('#todoList .item[data-id="' + CSS.escape(addedId) + '"]');
  if (!item) return;
  addedId = null;
  item.scrollIntoView({ block: 'nearest' });
  item.classList.add('just-added');
  setTimeout(() => item.classList.remove('just-added'), 1800);
}

async function addTodoFrom(input) {
  const submit = $('#addForm [type="submit"]');
  const error = $('#addError');
  const draft = input.value;
  if (!draft.trim() || submit.disabled || !S) return;
  const seq = modeSeq;
  const search = $('#fSearch').value, project = fproj;
  submit.disabled = true;
  error.classList.add('hidden');
  let saved;
  try {
    saved = await api.invoke('todo:add', draft.trim());
    if (!saved?.id) throw new Error('Missing to-do');
  } catch {
    if (seq === modeSeq) {
      error.textContent = 'Salvataggio non riuscito. Il testo è ancora nel campo. Riprova.';
      error.classList.remove('hidden');
    }
    return;
  } finally {
    if (seq === modeSeq) submit.disabled = false;
  }
  if (seq !== modeSeq) return;
  if (input === $('#addInput') && input.value === draft) input.value = '';
  addedId = saved.id;
  if (tab === 'todo' && $('#fSearch').value === search && fproj === project) clearFilters();
  revealAddedTodo();
  if (tab === 'todo' && (document.activeElement === document.body || document.activeElement === submit)) $('#addInput').focus();
}

$('#addForm').addEventListener('submit', e => {
  e.preventDefault();
  addTodoFrom($('#addInput'));
});

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  if (e.target.closest('[data-stop]') && el.dataset.act === 'expand') return;
  const id = el.closest('.item')?.dataset.id;
  const act = el.dataset.act;
  if (act === 'toggle') api.invoke('todo:toggle', id);
  else if (act === 'expand') { expanded.has(id) ? expanded.delete(id) : expanded.add(id); renderLists(); }
  else if (act === 'remove') { if (confirm('Eliminare questo to-do?')) api.invoke('todo:remove', id); }
  else if (act === 'open') api.invoke('open:url', el.dataset.url);
  else if (act === 'proceed') { e.stopPropagation(); window.actStart && window.actStart(id); }
  else if (act === 'clear-filters') clearFilters();
  else if (act === 'add-search') addTodoFrom($('#fSearch'));
  else if (act === 'proj') { e.stopPropagation(); setFilter(undefined, fproj === el.dataset.proj ? '' : el.dataset.proj); }
});

let fTimer = null;
function clearFilters() {
  clearTimeout(fTimer);
  $('#fSearch').value = '';
  setFilter('', '');
}
$('#fSearch').addEventListener('input', e => {
  clearTimeout(fTimer);
  fTimer = setTimeout(() => setFilter(e.target.value), 120);
});
$('#fSearch').addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (e.isComposing) { e.stopPropagation(); return; }
  if (!e.target.value && !filtering()) return;
  e.preventDefault();
  e.stopPropagation();
  clearFilters();
});
$('#fProject').addEventListener('change', e => setFilter(undefined, e.target.value));
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && ['todo', 'done'].includes(tab)) { e.preventDefault(); $('#fSearch').focus(); $('#fSearch').select(); }
});

document.addEventListener('change', e => {
  const f = e.target.dataset?.field;
  if (!f) return;
  const id = e.target.closest('.item').dataset.id;
  api.invoke('todo:update', id, { [f]: e.target.value || null });
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.dataset?.field && e.target.tagName === 'INPUT') e.target.blur();
});
document.addEventListener('focusout', e => {
  if (!e.target.closest?.('.details')) return;
  // I valori editati possono differire dal markup anche se il salvataggio è stato rifiutato.
  listMarkup.delete(e.target.closest('.list'));
  setTimeout(() => {
    if (S && !drag && !document.activeElement?.closest('.details')) renderLists();
  }, 0);
});

api.on('state', render);
api.invoke('state:get').then(render);
setInterval(() => S && renderHeader(), 30000);

// ---------- appunti (stile Notion: progetti/sottocartelle a sinistra, pagina a destra, autosalvataggio) ----------
const NEW = '__new__';
let sug = null, sugSeq = 0, sugTimer = null, sugText = '', picked = false, notesInit = false, draftTimer = null;
let cur = { path: null, mtime: null, editable: true }; // pagina aperta (path = già salvata nel vault)
let pending = false, saving = null, saveTimer = null, treeData = null, folderPaths = null;
const openFolders = new Set();
const AUTOSAVE_MS = 1500;

const hhmm = () => { const d = new Date(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const fLabel = p => p.split('/').join(' › ');
function setStatus(t, cls) { const st = $('#noteStatus'); st.className = 'sub' + (cls ? ' ' + cls : ''); st.textContent = t || ''; }

function fillFolders(keep) {
  const sel = $('#folderSel');
  const cur0 = keep ?? sel.value;
  const list = folderPaths || S.folderPaths || S.folders || [];
  sel.innerHTML = '<option value="">✨ Cartella: decide l\'AI…</option>'
    + list.map(f => '<option value="' + esc(f) + '">' + esc(fLabel(f)) + '</option>').join('')
    + '<option value="' + NEW + '">➕ Nuova cartella…</option>';
  sel.value = [...sel.options].some(o => o.value === cur0) ? cur0 : '';
  $('#newFolder').classList.toggle('hidden', sel.value !== NEW);
}

const currentFolder = () => $('#folderSel').value === NEW ? $('#newFolder').value.trim() : $('#folderSel').value;
const folderKnown = () => !!currentFolder() && (!!cur.path || picked || !!sug);

function showSuggestion() {
  const el = $('#suggest');
  el.classList.remove('busy');
  if (!sug) { el.textContent = '📁 Nessun suggerimento: scegli tu la cartella.'; return; }
  if (sug.folder) el.innerHTML = '📁 Cartella consigliata: <b>' + esc(fLabel(sug.folder)) + '</b> <span class="pct">' + sug.confidence + '%</span>';
  else el.innerHTML = '📁 Nessuna cartella adatta. Nuova consigliata: <b>' + esc(sug.newFolder || '—') + '</b>';
}

function applySuggestion() {
  showSuggestion();
  if (!sug) return;
  if (!picked && !cur.path) {
    if (sug.folder) { fillFolders(sug.folder); }
    else if (sug.newFolder) { $('#folderSel').value = NEW; $('#newFolder').value = sug.newFolder; }
    $('#newFolder').classList.toggle('hidden', $('#folderSel').value !== NEW);
  }
  if (sug.title && !$('#noteTitle').dataset.touched) $('#noteTitle').value = sug.title;
  scheduleSave(200); // ora la cartella è nota: la pagina va nel vault
}

async function runSuggest() {
  if (cur.path || picked) return; // pagina già archiviata o cartella scelta a mano
  const text = $('#noteText').value.trim();
  if (text.length < 15 || text === sugText) return;
  sugText = text;
  const seq = ++sugSeq;
  $('#suggest').classList.add('busy');
  $('#suggest').textContent = '📁 Sto cercando la cartella giusta…';
  const r = await api.invoke('notes:suggest', text);
  if (seq !== sugSeq) return;
  sug = r; applySuggestion();
}

// bozza locale (sopravvive a chiusura e riavvio, anche prima che la pagina sia nel vault)
function saveDraft() {
  clearTimeout(draftTimer);
  if (!cur.editable) return; // le pagine in sola lettura non diventano mai bozza
  const d = { text: $('#noteText').value, title: $('#noteTitle').value, folder: currentFolder() || null, path: cur.path, mtime: cur.mtime };
  draftTimer = setTimeout(() => api.invoke('notes:draft', d), 400);
}

function scheduleSave(ms = AUTOSAVE_MS) { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, ms); }

// autosalvataggio: crea la pagina la prima volta, poi riscrive sempre lo stesso file
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (saving) { pending = true; return saving; }
  const page = cur;
  const task = writeNote(page).catch(() => {
    if (page === cur) {
      pending = true;
      setStatus('Salvataggio non riuscito. Riprova con Ctrl+Invio.', 'warn');
    }
    return false;
  }).finally(() => { if (saving === task) saving = null; });
  saving = task;
  return task;
}

async function writeNote(page) {
  if (!cur.editable) return;
  const text = $('#noteText').value;
  if (!text.trim()) { pending = false; return; }
  if (!folderKnown()) {
    setStatus(sug === null && $('#suggest').classList.contains('busy') ? '✍️ Bozza al sicuro · salvo su Obsidian appena trovo la cartella' : '✍️ Bozza al sicuro · scegli la cartella e la salvo su Obsidian');
    saveDraft(); return false;
  }
  pending = false;
  const folder = currentFolder(), wasPath = page.path;
  const r = await api.invoke('notes:write', { path: page.path, folder, title: $('#noteTitle').value.trim(), text, baseMtime: page.mtime });
  if (page !== cur) return false;
  if (r.conflict) { loadNote(r.note); setStatus('↻ Modificata in Obsidian: ho caricato la versione del vault', 'warn'); refreshTree(); return false; }
  if (!r.ok) { pending = true; setStatus('⚠️ ' + r.error, 'warn'); return false; }
  cur.path = r.path; cur.mtime = r.mtime; picked = true;
  setStatus('✓ Salvato su Obsidian · ' + hhmm(), 'ok');
  $('#noteObs').classList.remove('hidden');
  saveDraft();
  if (!wasPath || wasPath !== r.path) { // pagina nuova, rinominata o spostata
    const f = r.path.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : '';
    revealFolder(f);
    await refreshTree();
    if (page !== cur) return false;
    if (currentFolder() === folder) fillFolders(f);
  } else markActive();
  if (pending) scheduleSave(300);
}

// Attendi la scrittura in corso, poi salva eventuali modifiche arrivate nel frattempo.
async function flushNote() {
  const page = cur;
  if (saving && (await saving) === false) return false;
  if (page !== cur) return false;
  if ((pending || saveTimer) && (await saveNow()) === false) return false;
  return page === cur && !pending;
}

function loadNote(n) {
  clearTimeout(saveTimer); saveTimer = null; clearTimeout(sugTimer); clearTimeout(draftTimer); pending = false; sugSeq++;
  resetHist(); // annulla non passa da una pagina all'altra
  cur = { path: n.path, mtime: n.mtime, editable: n.editable };
  $('#noteTitle').value = n.title || ''; $('#noteTitle').dataset.touched = '1';
  $('#noteText').value = n.text || '';
  $('#noteText').readOnly = $('#noteTitle').readOnly = !n.editable;
  $('#folderSel').disabled = !n.editable;
  $('#noteRO').classList.toggle('hidden', n.editable);
  $('#noteObs').classList.toggle('hidden', !n.editable);
  sug = null; sugText = (n.text || '').trim(); picked = true;
  fillFolders(n.folder);
  $('#suggest').className = 'suggest';
  $('#suggest').textContent = '📁 ' + (n.folder ? fLabel(n.folder) : 'Appunti');
  setStatus(n.editable ? 'Si salva da solo mentre scrivi' : '');
  revealFolder(n.folder); renderTree();
  if (n.editable) saveDraft();
  setNoteView(pickView());
}

async function openNote(rel) {
  if (rel === cur.path) return closeSideOverlay();
  const page = cur;
  if (!await flushNote() || page !== cur) return;
  const r = await api.invoke('notes:open', rel);
  if (page !== cur || pending || saving) return;
  if (!r.ok) { setStatus('⚠️ ' + r.error, 'warn'); refreshTree(); return; }
  loadNote(r.note);
  closeSideOverlay();
  if (r.note.editable) focusNote();
}

async function newPage(folder) {
  const page = cur;
  if (!await flushNote() || page !== cur) return;
  clearTimeout(sugTimer); sugSeq++;
  cur = { path: null, mtime: null, editable: true };
  resetHist();
  sug = null; sugText = ''; picked = !!folder; pending = false;
  $('#noteText').value = ''; $('#noteTitle').value = ''; $('#noteTitle').dataset.touched = '';
  $('#noteText').readOnly = $('#noteTitle').readOnly = false; $('#folderSel').disabled = false;
  $('#noteRO').classList.add('hidden'); $('#noteObs').classList.add('hidden');
  $('#newFolder').value = '';
  fillFolders(folder || '');
  $('#suggest').className = 'suggest';
  $('#suggest').textContent = folder ? '📁 Nuova pagina in ' + fLabel(folder) : '📁 Pagina bianca: scrivi e ti suggerisco la cartella…';
  setStatus('');
  saveDraft(); renderTree(); closeSideOverlay();
  setNoteView(pickView());
  focusNote();
}

// ---- albero a sinistra ----
function revealFolder(f) { if (!f) return; const parts = f.split('/'); for (let i = 1; i <= parts.length; i++) openFolders.add(parts.slice(0, i).join('/')); }
const countNotes = f => f.notes.length + f.folders.reduce((n, c) => n + countNotes(c), 0);

function treeHTML(node, depth) {
  let h = '';
  for (const f of node.folders) {
    const open = openFolders.has(f.path);
    h += '<div class="trow folder' + (open ? ' open' : '') + (f.virtual ? ' virtual' : '') + '" data-nact="toggle" data-path="' + esc(f.path) + '" style="--d:' + depth + '">'
      + '<span class="caret">›</span><span class="ticon">' + (open ? '📂' : '📁') + '</span><span class="tname">' + esc(f.name) + '</span>'
      + '<span class="tcount">' + (countNotes(f) || '') + '</span>'
      + '<button class="tbtn" data-nact="newpage" title="Nuova pagina qui">＋</button>'
      + '<button class="tbtn" data-nact="newsub" title="Nuova sottocartella">📁</button></div>';
    if (open) {
      h += '<div class="tkids" data-parent="' + esc(f.path) + '">' + treeHTML(f, depth + 1);
      if (!f.folders.length && !f.notes.length) h += '<div class="tempty" style="--d:' + (depth + 1) + '">Vuota</div>';
      h += '</div>';
    }
  }
  for (const n of node.notes) {
    h += '<div class="trow note' + (n.path === cur.path ? ' active' : '') + '" data-nact="open" data-path="' + esc(n.path) + '" style="--d:' + depth + '" title="' + esc(n.name) + '">'
      + '<span class="caret"></span><span class="ticon">📄</span><span class="tname">' + esc(n.title) + '</span></div>';
  }
  return h;
}

function renderTree() {
  const el = $('#noteTree');
  if (!treeData) { el.innerHTML = '<div class="tempty">…</div>'; return; }
  el.innerHTML = treeData.folders.length || treeData.notes.length ? treeHTML(treeData, 0) : '<div class="tempty">Nessun progetto ancora: scrivi una pagina o crea una cartella.</div>';
}
function markActive() { document.querySelectorAll('#noteTree .trow.note').forEach(r => r.classList.toggle('active', r.dataset.path === cur.path)); }

async function refreshTree() {
  const seq = modeSeq;
  const r = await api.invoke('notes:tree');
  if (seq !== modeSeq || !r || !r.ok) return;
  treeData = r.tree; folderPaths = r.folders;
  renderTree();
  const keep = $('#folderSel').value;
  fillFolders(keep);
}

// nuova cartella: campo inline nell'albero (Electron non supporta prompt())
function askFolderName(parent) {
  document.querySelectorAll('#noteTree .tnewrow').forEach(x => x.remove());
  if (parent) { openFolders.add(parent); renderTree(); }
  const host = parent ? document.querySelector('#noteTree .tkids[data-parent="' + CSS.escape(parent) + '"]') : $('#noteTree');
  if (!host) return;
  const depth = parent ? parent.split('/').length : 0;
  const row = document.createElement('div');
  row.className = 'tnewrow'; row.style.setProperty('--d', depth);
  row.innerHTML = '<span class="ticon">📁</span><input placeholder="' + (parent ? 'Nome sottocartella' : 'Nome progetto') + '" autocomplete="off">';
  host.prepend(row);
  const inp = row.querySelector('input');
  let done = false;
  const finish = async ok => {
    if (done) return; done = true;
    const name = inp.value.trim(); row.remove();
    if (!ok || !name) return;
    const r = await api.invoke('notes:mkdir', { parent: parent || '', name });
    if (!r.ok) { setStatus('⚠️ ' + r.error, 'warn'); return; }
    revealFolder(r.path); await refreshTree();
  };
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
  inp.addEventListener('blur', () => finish(true));
  inp.focus();
}

$('#noteTree').addEventListener('click', e => {
  const b = e.target.closest('[data-nact]');
  if (!b) return;
  const row = b.closest('.trow'), p = row && row.dataset.path;
  const act = b.dataset.nact;
  if (act === 'newpage') { e.stopPropagation(); newPage(p); }
  else if (act === 'newsub') { e.stopPropagation(); askFolderName(p); }
  else if (act === 'toggle') { openFolders.has(p) ? openFolders.delete(p) : openFolders.add(p); renderTree(); }
  else if (act === 'open') openNote(p);
});
$('#sideNewFolder').onclick = () => askFolderName('');
$('#noteNew').onclick = () => newPage(cur.path ? currentFolder() : '');
$('#noteReveal').onclick = $('#noteObs').onclick = async () => { await flushNote(); if (cur.path) api.invoke('notes:reveal', cur.path); };

// in modalità 1 (pannello stretto) l'albero è a scomparsa sopra la pagina; in 2 e 3 sta fisso a sinistra
function closeSideOverlay() { $('#tab-notes').classList.remove('side-open'); }
$('#sideClose').onclick = closeSideOverlay;
// clic fuori dal menu o Esc lo richiudono (Esc non chiude il pannello finché il menu è aperto)
$('#tab-notes').addEventListener('mousedown', e => {
  if ($('#tab-notes').classList.contains('side-open') && !e.target.closest('#noteSide') && !e.target.closest('#sideToggle')) closeSideOverlay();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && tab === 'notes' && $('#tab-notes').classList.contains('side-open') && !(e.target.closest && e.target.closest('.tnewrow'))) { e.stopImmediatePropagation(); closeSideOverlay(); }
}, true);
$('#sideToggle').onclick = () => { $('#tab-notes').classList.toggle('side-open'); if ($('#tab-notes').classList.contains('side-open')) refreshTree(); };

function initNotes() {
  if (!S) return;
  if (!notesInit) {
    notesInit = true;
    const d = S.draft || {};
    if (d.text || d.path) {
      $('#noteText').value = d.text || '';
      $('#noteTitle').value = d.title || '';
      if (d.title) $('#noteTitle').dataset.touched = '1';
      cur = { path: d.path || null, mtime: d.mtime || null, editable: true };
      if (cur.path) { $('#noteObs').classList.remove('hidden'); setStatus('Si salva da solo mentre scrivi'); }
    }
    fillFolders(d.folder || '');
    if (d.folder) { picked = true; revealFolder(d.folder); }
    if (d.text && !cur.path && !picked) runSuggest();
    else if (d.text && folderKnown()) scheduleSave(500); // bozza non ancora scritta nel vault
    setNoteView(pickView());
  } else fillFolders();
  refreshTree();
}

$('#noteText').addEventListener('input', () => {
  pending = true;
  clearTimeout(sugTimer);
  if (!cur.path && !picked) sugTimer = setTimeout(runSuggest, 1500);
  saveDraft(); scheduleSave();
});
$('#noteTitle').addEventListener('input', e => { e.target.dataset.touched = e.target.value ? '1' : ''; pending = true; saveDraft(); scheduleSave(); });
$('#folderSel').addEventListener('change', e => {
  picked = true;
  $('#newFolder').classList.toggle('hidden', e.target.value !== NEW);
  if (e.target.value === NEW) { $('#newFolder').focus(); return; }
  if (e.target.value) { pending = true; scheduleSave(200); } // sposta la pagina (o la crea) nella cartella scelta
  saveDraft();
});
// nuova cartella dal menu: la creo solo a nome finito (Invio o uscita dal campo), non a ogni lettera
$('#newFolder').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); picked = true; pending = true; saveNow(); focusNote(); } });
$('#newFolder').addEventListener('change', () => { picked = true; pending = true; scheduleSave(200); });
document.addEventListener('keydown', e => {
  if (tab !== 'notes') return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && (e.target === live || e.target.id === 'noteText')) { e.preventDefault(); pending = true; saveNow(); }
  if ((e.key === 'n' || e.key === 'N') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); newPage(cur.path ? currentFolder() : ''); }
});
// salvataggio periodico di sicurezza + albero aggiornato con le modifiche fatte in Obsidian
setInterval(() => { if (pending && !saving) saveNow(); }, 20000);
setInterval(() => { if (tab === 'notes' && notesInit && !document.hidden) refreshTree(); }, 30000);
api.on('panel-closing', () => { if (notesInit) flushNote(); });

// ---------- editor: barra di formattazione, Scrivi / Leggi, scorciatoie ----------
// La textarea resta la fonte: il testo salvato è markdown puro. Ogni modifica passa da editText(),
// che usa execCommand('insertText') (resta nello stack di Ctrl+Z) e fa partire l'evento input (autosalvataggio).
let viewMode = 'write'; // 'write' | 'read' nella pagina aperta
const userMode = { w: null, r: null }; // ultima scelta Scrivi/Leggi per la sessione: per pagine modificabili (w) e di sola lettura (r)

// ---------- editor live (Scrivi): il DOM è la vista, la textarea nascosta è il modello (testo = markdown puro) ----------
// Ogni riga è <div class="ln">: il textContent della riga è il markdown grezzo, quindi il testo = righe unite da \n.
// Il cursore è un offset nel testo (come quello della textarea): così le operazioni di formattazione lavorano sulla stringa.
const live = $('#noteLive');
const hist = { undo: [], redo: [], last: null, t: 0 };
let liveComposing = false;

const ESC = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const INL = /`([^`\n]+)`|\[\[([^\]\n]+)\]\]|\[([^\]\n]+)\]\(([^)\s\n]+)\)|\*\*([^*\n]+?)\*\*|~~([^~\n]+?)~~|(?<![*\w])\*([^*\s][^*\n]*?)\*(?!\*)|(?<![\w])_([^_\s][^_\n]*?)_(?!\w)/g;
// inline: ogni pezzo grezzo finisce nell'HTML (il testo non cambia), i delimitatori stanno in span.mk
function inlineLive(s) {
  let out = '', last = 0, m;
  INL.lastIndex = 0;
  while ((m = INL.exec(s))) {
    out += ESC(s.slice(last, m.index));
    if (m[1] != null) out += `<span class="ic"><span class="mk">\`</span>${ESC(m[1])}<span class="mk">\`</span></span>`;
    else if (m[2] != null) out += `<span class="wl"><span class="mk">[[</span>${ESC(m[2])}<span class="mk">]]</span></span>`;
    else if (m[3] != null) out += `<span class="lk"><span class="mk">[</span>${ESC(m[3])}<span class="mk">](${ESC(m[4])})</span></span>`;
    else if (m[5] != null) out += `<span class="bd"><span class="mk">**</span>${ESC(m[5])}<span class="mk">**</span></span>`;
    else if (m[6] != null) out += `<span class="st"><span class="mk">~~</span>${ESC(m[6])}<span class="mk">~~</span></span>`;
    else if (m[7] != null) out += `<span class="it"><span class="mk">*</span>${ESC(m[7])}<span class="mk">*</span></span>`;
    else out += `<span class="it"><span class="mk">_</span>${ESC(m[8])}<span class="mk">_</span></span>`;
    last = INL.lastIndex;
  }
  return out + ESC(s.slice(last));
}
// una riga -> <div class="ln ..."> (solo markup: il testo resta identico al sorgente)
function lineOuter(raw, active) {
  let cls = '', ind = '', mk = '', num = '', m;
  if ((m = raw.match(/^(#{1,6}) /))) { cls = ' h' + Math.min(m[1].length, 3); mk = m[0]; }
  else if ((m = raw.match(/^([ \t]*)([-*+]) \[([ xX])\] /))) { ind = m[1]; mk = m[0].slice(ind.length); cls = ' li task' + (m[3] !== ' ' ? ' done' : ''); }
  else if ((m = raw.match(/^([ \t]*)([-*+]) /))) { ind = m[1]; mk = m[0].slice(ind.length); cls = ' li'; }
  else if ((m = raw.match(/^([ \t]*)(\d+)[.)] /))) { ind = m[1]; mk = m[0].slice(ind.length); cls = ' li ol'; num = m[2]; }
  else if ((m = raw.match(/^([ \t]*)> ?/))) { ind = m[1]; mk = m[0].slice(ind.length); cls = ' quote'; }
  const d = Math.floor(ind.replace(/\t/g, '  ').length / 2);
  const body = raw.slice(ind.length + mk.length);
  const inner = (ind ? `<span class="ind">${ESC(ind)}</span>` : '') + (mk ? `<span class="mk">${ESC(mk)}</span>` : '') + inlineLive(body);
  return `<div class="ln${cls}${active ? ' active' : ''}"${cls.includes('li') ? ` style="--d:${d}"` : ''}${num ? ` data-n="${num}"` : ''}>${inner || '<br>'}</div>`;
}
// testo dal DOM: una riga per figlio (con DOM normale è sempre una riga per div.ln)
const serializeLive = () => [...live.childNodes].map(n => n.textContent).join('\n');
// offset globale (nel testo) di un punto del DOM
function offsetOf(node, off) {
  const kids = [...live.children];
  let base = 0;
  if (node === live) {
    for (let i = 0; i < off && i < kids.length; i++) base += kids[i].textContent.length + 1;
    return Math.min(base, serializeLive().length);
  }
  const ln = (node.nodeType === 1 ? node : node.parentNode).closest('.ln');
  if (!ln) return 0;
  for (const k of kids) { if (k === ln) break; base += k.textContent.length + 1; }
  const r = document.createRange();
  r.selectNodeContents(ln); r.setEnd(node, off);
  return base + r.toString().length;
}
// offset globale -> punto del DOM (dentro la riga, nel nodo di testo giusto)
function posAt(off) {
  const kids = [...live.children];
  if (!kids.length) return { node: live, off: 0 };
  let acc = 0;
  for (let i = 0; i < kids.length; i++) {
    const len = kids[i].textContent.length;
    if (off <= acc + len || i === kids.length - 1) {
      const local = Math.min(Math.max(off - acc, 0), len);
      const w = document.createTreeWalker(kids[i], NodeFilter.SHOW_TEXT);
      let a = 0, n, last = null;
      while ((n = w.nextNode())) { last = n; if (local <= a + n.length) return { node: n, off: local - a }; a += n.length; }
      return last ? { node: last, off: last.length } : { node: kids[i], off: 0 };
    }
    acc += len + 1;
  }
  return { node: live, off: 0 };
}
function curSel() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!live.contains(r.startContainer) || !live.contains(r.endContainer)) return null;
  return { s: offsetOf(r.startContainer, r.startOffset), e: offsetOf(r.endContainer, r.endOffset) };
}
function setLiveSel(s, e = s) {
  const a = posAt(s), b = posAt(e);
  const r = document.createRange();
  r.setStart(a.node, a.off); r.setEnd(b.node, b.off);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
}
// la textarea (modello) prende la selezione del DOM: così le operazioni di formattazione la leggono
function syncSel() {
  const s = curSel(), ta = $('#noteText');
  if (s && ta.value.length >= s.e) ta.setSelectionRange(s.s, s.e);
}
// riga attiva = quella del cursore: lì i marcatori si vedono
function updateActive() {
  const kids = [...live.children], sel = window.getSelection();
  let idx = -1;
  if (document.activeElement === live && sel && sel.focusNode && live.contains(sel.focusNode)) {
    const n = sel.focusNode;
    const ln = n === live ? (kids[sel.focusOffset] || kids[kids.length - 1]) : (n.nodeType === 1 ? n : n.parentNode).closest('.ln');
    idx = kids.indexOf(ln);
  }
  kids.forEach((k, i) => k.classList.toggle('active', i === idx));
}
// ridisegna tutto dal modello (textarea) e rimette il cursore
function paint(s, e) {
  const ta = $('#noteText');
  live.contentEditable = ta.readOnly ? 'false' : 'plaintext-only';
  setEmptyFlag(ta.value);
  live.innerHTML = ta.value.split('\n').map(l => lineOuter(l, false)).join('');
  if (s != null) setLiveSel(s, e ?? s);
  updateActive();
}
// scrive il nuovo testo nel modello: textarea + disegno + evento input (autosalvataggio)
function commitModel(text, s, e) {
  const ta = $('#noteText');
  ta.value = text; ta.setSelectionRange(s, e);
  hist.last = { text, s, e };
  paint(s, e);
  ta.dispatchEvent(new Event('input'));
}
function setEmptyFlag(text) { if (text) delete live.dataset.empty; else live.dataset.empty = '1'; }
function pushUndo() { hist.undo.push(hist.last); if (hist.undo.length > 300) hist.undo.shift(); hist.redo = []; }
function resetHist() { hist.undo = []; hist.redo = []; hist.last = null; hist.t = 0; }
// caricamento da fuori (pagina aperta, cambio modalità): ricostruisce solo se il testo è cambiato
function syncExternal() {
  const ta = $('#noteText');
  if (!hist.last || hist.last.text !== ta.value) { resetHist(); hist.last = { text: ta.value, s: ta.selectionStart, e: ta.selectionEnd }; }
  paint(ta.selectionStart, ta.selectionEnd);
}
function applyState(st) { hist.t = 0; commitModel(st.text, st.s, st.e); }
function undo() { if (!hist.undo.length) return; hist.redo.push(hist.last); applyState(hist.undo.pop()); }
function redo() { if (!hist.redo.length) return; hist.undo.push(hist.last); applyState(hist.redo.pop()); }
function focusNote() { if (viewMode === 'write') live.focus({ preventScroll: true }); }

// modifica dal DOM (digitazione, cancellazione): se la riga è normale si ridisegna solo quella, altrimenti tutto
function onLiveInput(e) {
  if (liveComposing || (e && e.isComposing)) return;
  const ta = $('#noteText');
  const s0 = curSel();
  if (!s0) return;
  const now = Date.now();
  if (now - hist.t > 500) pushUndo(); // digitazione raggruppata: una voce di annulla ogni 500 ms di pausa
  hist.t = now;
  const text = serializeLive();
  const kids = [...live.childNodes];
  const canon = kids.length > 0 && kids.every(n => n.nodeType === 1 && n.classList.contains('ln'));
  if (canon) {
    const idx = text.slice(0, s0.s).split('\n').length - 1;
    const el = live.children[idx];
    el.outerHTML = lineOuter(text.split('\n')[idx], false);
  } else live.innerHTML = text.split('\n').map(l => lineOuter(l, false)).join('');
  setEmptyFlag(text);
  setLiveSel(s0.s, s0.e);
  updateActive();
  hist.last = { text, s: s0.s, e: s0.e };
  ta.value = text; ta.setSelectionRange(s0.s, s0.e);
  ta.dispatchEvent(new Event('input'));
}

function editText(a, b, text, selA, selB) {
  const ta = $('#noteText');
  if (ta.readOnly) return;
  pushUndo(); hist.t = 0;
  const nv = ta.value.slice(0, a) + text + ta.value.slice(b);
  const p = a + text.length;
  commitModel(nv, selA ?? p, selB ?? selA ?? p);
}

const lineStartAt = (v, p) => p <= 0 ? 0 : v.lastIndexOf('\n', p - 1) + 1;
const lineEndAt = (v, p) => { const i = v.indexOf('\n', p); return i < 0 ? v.length : i; };
// righe coperte dalla selezione (se finisce a inizio riga, quella riga non conta)
function blockBounds(v, s, e) {
  const endPos = e > s && v[e - 1] === '\n' ? e - 1 : e;
  return [lineStartAt(v, s), lineEndAt(v, endPos)];
}

const LINE_MK = { h1: '# ', h2: '## ', h3: '### ', ul: '- ', ol: '1. ', task: '- [ ] ', quote: '> ' };
const MARK_RE = /^(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )/;
function markKind(m) {
  if (m === '# ') return 'h1';
  if (m === '## ') return 'h2';
  if (m === '### ') return 'h3';
  if (/^[-*+] \[[ xX]\] $/.test(m)) return 'task';
  if (/^[-*+] $/.test(m)) return 'ul';
  if (/^\d+[.)] $/.test(m)) return 'ol';
  if (m === '> ') return 'quote';
  return '';
}

// stile inline: racchiude la selezione; se è già racchiusa la toglie; senza selezione inserisce i marcatori
function wrapInline(open, close) {
  const ta = $('#noteText'); if (ta.readOnly) return;
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd, sel = v.slice(s, e);
  const L = open.length, R = close.length;
  const star = open === '*' && (v[s - 2] === '*' || v[e + 1] === '*'); // "*" dentro "**" non è corsivo
  if (!star && v.slice(s - L, s) === open && v.slice(e, e + R) === close && s >= L) return editText(s - L, e + R, sel, s - L, e - L);
  if (sel.length >= L + R && sel.startsWith(open) && sel.endsWith(close)) {
    const inner = sel.slice(L, sel.length - R);
    return editText(s, e, inner, s, s + inner.length);
  }
  if (!sel) return editText(s, s, open + close, s + L, s + L);
  editText(s, e, open + sel + close, s + L, e + L);
}

// stile di riga: applica a ogni riga selezionata; se tutte l'hanno già, lo toglie; sostituisce titolo/elenco diverso
function applyLine(kind) {
  const ta = $('#noteText'); if (ta.readOnly) return;
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
  const [ls, le] = blockBounds(v, s, e);
  const parsed = v.slice(ls, le).split('\n').map(l => {
    const ind = l.match(/^[ \t]*/)[0], rest = l.slice(ind.length);
    const mk = (rest.match(MARK_RE) || [''])[0];
    return { ind, body: rest.slice(mk.length), k: markKind(mk) };
  });
  const add = !!LINE_MK[kind] && !parsed.every(p => p.k === kind);
  const out = parsed.map((p, i) => p.ind + (add ? (kind === 'ol' ? `${i + 1}. ` : LINE_MK[kind]) : '') + p.body);
  const block = out.join('\n');
  if (block === v.slice(ls, le)) return;
  const caret = ls + out[0].length;
  editText(ls, le, block, s === e ? caret : ls, s === e ? caret : ls + block.length);
}

function insertLink() {
  const ta = $('#noteText'); if (ta.readOnly) return;
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd, sel = v.slice(s, e);
  if (/^https?:\/\/\S+$/.test(sel)) return editText(s, e, `[link](${sel})`, s + 1, s + 5);
  if (sel) return editText(s, e, `[${sel}](url)`, s + sel.length + 3, s + sel.length + 6);
  editText(s, s, '[testo](url)', s + 1, s + 6);
}

function runFmt(f) {
  if (viewMode === 'write') { focusNote(); syncSel(); }
  if (f === 'bold') wrapInline('**', '**');
  else if (f === 'italic') wrapInline('*', '*');
  else if (f === 'strike') wrapInline('~~', '~~');
  else if (f === 'link') insertLink();
  else applyLine(f);
}

// Enter dentro un elenco: continua l'elenco; su una voce vuota toglie il marcatore
const LIST_RE = /^([ \t]*)(- \[[ xX]\] |[-*+] |\d+[.)] |> )(.*)$/;
function listEnter(v, s) {
  const ls = lineStartAt(v, s), le = lineEndAt(v, s);
  const m = v.slice(ls, le).match(LIST_RE);
  if (!m) return false;
  const [, ind, mk, body] = m;
  // voce vuota: via il marcatore e si va a capo, così la riga vuota separa l'elenco dal resto
  if (!body.trim()) { editText(ls, le, '\n'); return true; }
  let next = mk;
  const num = mk.match(/^(\d+)([.)] )$/);
  if (num) next = (+num[1] + 1) + num[2];
  if (/\[[xX]\]/.test(mk)) next = mk.replace(/\[[xX]\]/, '[ ]');
  editText(s, s, '\n' + ind + next);
  return true;
}

// Tab / Shift+Tab: su righe di elenco o selezione multi-riga indenta di 2 spazi, altrove inserisce 2 spazi
function indentLines(shift) {
  const ta = $('#noteText');
  const v = ta.value, s = ta.selectionStart, e = ta.selectionEnd;
  const [ls, le] = blockBounds(v, s, e);
  const lines = v.slice(ls, le).split('\n');
  const changed = lines.map(l => shift ? l.replace(/^( {1,2}|\t)/, '') : '  ' + l);
  const block = changed.join('\n');
  const delta0 = changed[0].length - lines[0].length;
  const multi = s !== e && v.slice(s, e).includes('\n');
  editText(ls, le, block, multi ? ls : Math.max(ls, s + delta0), multi ? ls + block.length : Math.max(ls, e + delta0));
}

live.addEventListener('keydown', e => {
  if (e.isComposing || liveComposing) return;
  syncSel();
  const ta = $('#noteText');
  if (ta.readOnly) return;
  const mod = e.ctrlKey || e.metaKey;
  const v = ta.value, s = ta.selectionStart, en = ta.selectionEnd;
  if (mod && !e.altKey && (e.code === 'KeyZ' || e.code === 'KeyY')) { // annulla / ripeti: li gestisce la pagina (il DOM riscritto rompe quelli nativi)
    e.preventDefault();
    if (e.code === 'KeyY' || e.shiftKey) redo(); else undo();
    return;
  }
  if (e.key === 'Enter') { // Invio: sempre gestito qui (continua elenco / Maiusc+Invio a capo semplice)
    e.preventDefault();
    if (mod) return; // Ctrl+Invio = salva (handler del documento)
    if (!e.shiftKey && s === en && listEnter(v, s)) return;
    editText(s, en, '\n');
    return;
  }
  if (e.key === 'Backspace' && !mod && !e.altKey && s === en) {
    const ls = lineStartAt(v, s);
    const mk = (v.slice(ls, lineEndAt(v, s)).match(/^([ \t]*)(#{1,6} |[-*+] \[[ xX]\] |[-*+] |\d+[.)] |> )/) || [])[0];
    const ind = mk && mk.match(/^[ \t]*/)[0].length;
    if (mk && s === ls + mk.length) { e.preventDefault(); return editText(ls + ind, s, ''); } // dopo il marcatore: prima via il marcatore
    if (s === ls && s > 0) { e.preventDefault(); return editText(s - 1, s, ''); } // inizio riga: unisce alla riga sopra
  }
  if ((e.key === 'Backspace' || e.key === 'Delete' || (e.key.length === 1 && !mod)) && s !== en && v.slice(s, en).includes('\n')) {
    e.preventDefault(); // selezione su più righe: sostituzione fatta sul testo, non sul DOM
    return editText(s, en, e.key.length === 1 ? e.key : '');
  }
  if (mod && !e.altKey) {
    const c = e.code, sh = e.shiftKey;
    let done = true;
    if (!sh && c === 'KeyB') wrapInline('**', '**');
    else if (!sh && c === 'KeyI') wrapInline('*', '*');
    else if (sh && c === 'KeyX') wrapInline('~~', '~~');
    else if (!sh && c === 'KeyK') insertLink();
    else if (!sh && /^Digit[123]$/.test(c)) { e.stopPropagation(); applyLine(['h1', 'h2', 'h3'][+c.slice(5) - 1]); } // in pagina Ctrl+1/2/3 sono titoli, non la dimensione finestra
    else if (!sh && c === 'Digit0') applyLine(null);
    else if (sh && c === 'Digit8') applyLine('ul');
    else if (sh && c === 'Digit7') applyLine('ol');
    else if (sh && c === 'Digit9') applyLine('task');
    else done = false;
    if (done) e.preventDefault();
    return;
  }
  if (e.key === 'Tab' && !mod && !e.altKey) {
    e.preventDefault(); // Tab resta nell'editor: indenta (elenchi / selezione) o inserisce 2 spazi
    const inList = LIST_RE.test(v.slice(lineStartAt(v, s), lineEndAt(v, s)));
    const multi = v.slice(s, en).includes('\n');
    if (!inList && !multi) { if (!e.shiftKey) editText(s, en, '  '); return; }
    indentLines(e.shiftKey);
  }
});
// il cursore si muove: aggiorna riga attiva e copia la selezione nel modello
document.addEventListener('selectionchange', () => {
  if (document.activeElement !== live) return;
  updateActive(); syncSel();
});
live.addEventListener('blur', () => [...live.children].forEach(k => k.classList.remove('active')));
live.addEventListener('input', onLiveInput);
live.addEventListener('compositionstart', () => { liveComposing = true; });
live.addEventListener('compositionend', () => { liveComposing = false; onLiveInput(); });
// incolla / taglia / trascina: sempre come testo semplice, su più righe, passando dal modello
live.addEventListener('paste', e => {
  e.preventDefault();
  const t = (e.clipboardData.getData('text/plain') || '').replace(/\r\n?/g, '\n');
  syncSel(); const s = curSel(); if (s) editText(s.s, s.e, t);
});
live.addEventListener('cut', e => {
  const s = curSel(); e.preventDefault();
  if (!s || s.s === s.e) return;
  e.clipboardData.setData('text/plain', $('#noteText').value.slice(s.s, s.e));
  editText(s.s, s.e, '');
});
live.addEventListener('drop', e => e.preventDefault());
live.addEventListener('dragover', e => e.preventDefault());
// l'annulla nativo del browser non va usato: lo gestisce la pagina (Ctrl+Z sopra)
live.addEventListener('beforeinput', e => { if (e.inputType.startsWith('history') || e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') e.preventDefault(); });
// clic sulla casella di una checklist (nella rientranza a sinistra): spunta / togli nel testo
live.addEventListener('mousedown', e => {
  const ln = e.target.closest && e.target.closest('.ln.task');
  if (!ln || !cur.editable) return;
  const pad = parseFloat(getComputedStyle(ln).paddingLeft);
  if (e.clientX - ln.getBoundingClientRect().left > pad) return;
  e.preventDefault();
  const ta = $('#noteText'); if (ta.readOnly) return;
  const idx = [...live.children].indexOf(ln);
  const lines = ta.value.split('\n');
  const mm = lines[idx] && lines[idx].match(/^([ \t]*[-*+] \[)([ xX])\]/);
  if (!mm) return;
  const off = lines.slice(0, idx).reduce((n, l) => n + l.length + 1, 0);
  const cs = curSel() || { s: 0, e: 0 };
  editText(off + mm[1].length, off + mm[1].length + 1, mm[2] === ' ' ? 'x' : ' ', cs.s, cs.e);
});

function renderNoteView() {
  $('#noteView').innerHTML = mdNote($('#noteText').value) || '<p class="empty">Pagina vuota</p>';
}

// Scrivi (editor live) / Leggi (pagina renderizzata)
function setNoteView(mode, remember) {
  if (remember) userMode[cur.editable ? 'w' : 'r'] = mode;
  viewMode = mode;
  const read = mode === 'read';
  $('#noteText').classList.add('hidden');
  live.classList.toggle('hidden', read);
  syncExternal();
  $('#fmtBar').classList.toggle('hidden', read);
  const rv = $('#noteView');
  rv.classList.toggle('hidden', !read);
  rv.classList.toggle('ro', !cur.editable);
  if (read) renderNoteView();
  $('#fmtBar').querySelectorAll('button').forEach(b => { b.disabled = !cur.editable; });
  $('#noteMode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.m === mode));
}

// vista iniziale: pagina vuota -> Scrivi; poi l'ultima scelta della sessione (per tipo di pagina); di default
// le pagine modificabili partono in Scrivi e quelle di sola lettura in Leggi
function pickView() {
  const ro = !cur.editable;
  if (!ro && !$('#noteText').value.trim()) return 'write';
  return userMode[ro ? 'r' : 'w'] || (ro ? 'read' : 'write');
}

$('#fmtBar').addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); }); // tiene il focus nella textarea
$('#fmtBar').addEventListener('click', e => { const b = e.target.closest('button[data-f]'); if (b && !b.disabled) runFmt(b.dataset.f); });
$('#noteMode').addEventListener('mousedown', e => e.preventDefault());
$('#noteMode').addEventListener('click', e => {
  const b = e.target.closest('button[data-m]');
  if (!b) return;
  setNoteView(b.dataset.m, true);
  if (b.dataset.m === 'write') focusNote();
});
document.addEventListener('keydown', e => {
  if (tab !== 'notes' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== 'KeyE') return;
  e.preventDefault();
  setNoteView(viewMode === 'read' ? 'write' : 'read', true);
  if (viewMode === 'write') focusNote();
});

// Leggi: clic sul quadratino spunta/togli la voce nel testo (solo pagine modificabili) e salva
function toggleTask(ln) {
  const ta = $('#noteText'); if (ta.readOnly) return;
  const lines = ta.value.split('\n');
  const m = lines[ln] && lines[ln].match(/^(\s*[-*+] \[)([ xX])\]/);
  if (!m) return;
  const off = lines.slice(0, ln).reduce((n, l) => n + l.length + 1, 0);
  const a = off + m[1].length;
  editText(a, a + 1, m[2] === ' ' ? 'x' : ' ');
  scheduleSave(300);
  renderNoteView();
}
$('#noteView').addEventListener('click', e => {
  const lnk = e.target.closest('.lnk');
  if (lnk) return api.invoke('open:url', lnk.dataset.url);
  const cb = e.target.closest('.cb');
  if (cb && cur.editable) toggleTask(+cb.dataset.ln);
});

// markdown -> HTML per la lettura. Prima si escapa tutto (niente HTML dal testo); frontmatter YAML nascosto.
function mdNote(src) {
  const lines = String(src || '').split('\n');
  const hide = new Set();
  if (lines[0] && lines[0].trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end > 0) for (let i = 0; i <= end; i++) hide.add(i);
  }
  let html = '', para = [], code = null;
  const flush = () => { if (para.length) { html += `<p>${para.join('<br>')}</p>`; para = []; } };
  lines.forEach((raw, i) => {
    if (hide.has(i)) return;
    const l = esc(raw.replace(/\r$/, ''));
    if (/^\s*```/.test(raw)) { // blocco di codice
      if (code) { html += `<pre><code>${code.join('\n')}</code></pre>`; code = null; } else { flush(); code = []; }
      return;
    }
    if (code) { code.push(l); return; }
    if (!l.trim()) { flush(); return; }
    let m;
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { flush(); const n = Math.min(m[1].length, 4); html += `<h${n}>${inlineNote(m[2])}</h${n}>`; }
    else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { flush(); html += '<hr>'; }
    else if ((m = l.match(/^(\s*)[-*+] \[([ xX])\]\s?(.*)$/))) {
      flush(); const on = m[2] !== ' ';
      html += `<div class="li${on ? ' done' : ''}" style="--d:${m[1].length >> 1}"><span class="cb" role="checkbox" aria-checked="${on}" data-ln="${i}">${on ? '☑' : '☐'}</span><span class="lt">${inlineNote(m[3])}</span></div>`;
    }
    else if ((m = l.match(/^(\s*)[-*+]\s+(.*)$/))) { flush(); html += `<div class="li" style="--d:${m[1].length >> 1}"><span class="mk">•</span><span class="lt">${inlineNote(m[2])}</span></div>`; }
    else if ((m = l.match(/^(\s*)(\d+)[.)]\s+(.*)$/))) { flush(); html += `<div class="li" style="--d:${m[1].length >> 1}"><span class="mk">${m[2]}.</span><span class="lt">${inlineNote(m[3])}</span></div>`; }
    else if ((m = l.match(/^\s*>\s?(.*)$/))) { flush(); html += `<blockquote>${inlineNote(m[1])}</blockquote>`; }
    else para.push(inlineNote(l));
  });
  flush();
  if (code) html += `<pre><code>${code.join('\n')}</code></pre>`;
  return html;
}

// inline: il codice resta intatto; link, [[wikilink]] e URL vanno in "slot" così i marcatori non li alterano
function inlineNote(s) {
  const slots = [];
  const keep = h => { slots.push(h); return `\u0000${slots.length - 1}\u0000`; };
  const out = s.split(/(`[^`]+`)/).map((part, i) => {
    if (i % 2) return keep(`<code>${part.slice(1, -1)}</code>`);
    return part
      .replace(/\[\[([^\]]+)\]\]/g, (_, t) => keep(`<span class="wl">${t.split('|').pop()}</span>`))
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => /^https?:\/\//i.test(u) ? keep(`<span class="lnk" data-url="${u}">${t}</span>`) : t)
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/~~([^~]+)~~/g, '<s>$1</s>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
      .replace(/(^|[^\w])_([^_\s][^_]*)_(?!\w)/g, '$1<i>$2</i>');
  }).join('');
  return out.replace(/\u0000(\d+)\u0000/g, (_, n) => slots[+n]);
}

// cambio Mock/Official: svuota tutto ciò che è rimasto a schermo dall'altro ambiente (bozze, campi, timer)
let modeSeq = 0;
function onModeChange() {
  saving = null;  modeSeq++; resetHist();
  clearTimeout(draftTimer); clearTimeout(sugTimer); clearTimeout(saveTimer); saveTimer = null;
  sug = null; sugSeq++; sugText = ''; picked = false; notesInit = false; pending = false;
  cur = { path: null, mtime: null, editable: true }; treeData = null; folderPaths = null; openFolders.clear();
  $('#noteText').value = ''; $('#noteTitle').value = ''; $('#noteTitle').dataset.touched = '';
  $('#noteText').readOnly = $('#noteTitle').readOnly = false; $('#folderSel').disabled = false;
  $('#noteRO').classList.add('hidden'); $('#noteObs').classList.add('hidden');
  setStatus('');
  $('#suggest').className = 'suggest';
  $('#suggest').textContent = '📁 Scrivi qualcosa e ti suggerisco la cartella…';
  closeSideOverlay(); renderTree();
  addedId = null;
  $('#addForm [type="submit"]').disabled = false;
  $('#addError').classList.add('hidden');
  $('#addInput').value = '';
  clearTimeout(fTimer);
  prepareSearch(''); fproj = ''; $('#fSearch').value = ''; // Mock ha altri progetti
  expanded.clear();
  groupsOrder = [];
  for (const list of [$('#todoList'), $('#doneList'), $('#calList')]) {
    listMarkup.delete(list);
    list.replaceChildren();
  }
  $('#fProject').replaceChildren();
  delete $('#fProject').dataset.html;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  if (tab === 'notes') initNotes();
}
document.querySelectorAll('#modeSw button').forEach(b => b.addEventListener('click', () => api.invoke('mode:set', b.dataset.mode)));

const _setTab = setTab;
setTab = function (t) {
  if (tab === 'notes' && t !== 'notes' && notesInit) flushNote();
  _setTab(t);
  if (t === 'notes') { initNotes(); setTimeout(() => { if (cur.editable) focusNote(); }, 0); }
};

// ---------- animazione apertura/chiusura ----------
const appEl = document.querySelector('.app');
function setOrigin(o) {
  if (!o) return;
  appEl.style.setProperty('--ox', o.ox + 'px');
  appEl.style.setProperty('--oy', o.oy + 'px');
}
api.on('panel-shown', o => {
  // Una ricerca senza risultati non deve lasciare una lista vuota alla riapertura.
  if (filtering() && $('.tab.active .filter-actions') && $('#addError').classList.contains('hidden')) clearFilters();
  setOrigin(o);
  appEl.classList.add('open');
  // La finestra nascosta conserva la scheda e i suoi campi. Non ricostruire le liste.
  if (tab === 'notes') {
    if (!notesInit) initNotes();
    else if (document.body.dataset.size !== '1' || $('#tab-notes').classList.contains('side-open')) refreshTree();
    if (cur.editable) focusNote();
  } else if (tab === 'ask') $('#askInput').focus({ preventScroll: true });
  else if (tab === 'todo' && !document.activeElement?.closest('.details')) $('#addInput').focus({ preventScroll: true });
});
api.on('panel-closing', async o => {
  setOrigin(o);
  appEl.classList.remove('open');
  // Anche con animazioni ridotte o invertite prima del primo frame si arriva alla conferma.
  const transitions = appEl.getAnimations().map(anim => anim.finished);
  await Promise.allSettled(transitions);
  if (!appEl.classList.contains('open')) api.send('panel:closed', o.seq);
});

// ---------- 9 quadratini: tieni premuto e trascina su/giù ----------
let drag = null;

function groupOf(id) { return groupsOrder.find(ids => ids.includes(id)) || null; }

document.addEventListener('pointerdown', e => {
  const grip = e.target.closest && e.target.closest('.grip');
  if (!grip || e.button !== 0) return;
  e.preventDefault();
  const item = grip.closest('.item');
  const id = item.dataset.id;
  const g = groupOf(id);
  if (!g) return;
  const els = g.map(gid => document.querySelector('.item[data-id="' + gid + '"]')).filter(Boolean);
  const rects = els.map(el => el.getBoundingClientRect());
  const from = g.indexOf(id);
  drag = { id, g, els, rects, from, to: from, item, startY: e.clientY, list: item.closest('.list'), scrollTop0: item.closest('.list').scrollTop, lastY: e.clientY };
  grip.setPointerCapture(e.pointerId);
  item.classList.add('dragging');
  document.body.classList.add('is-dragging');
  els.forEach(el => { if (el !== item) el.style.transition = 'transform .18s cubic-bezier(.2,.9,.3,1)'; });
  drag.raf = requestAnimationFrame(dragTick);
});

function dragLayout() {
  const d = drag;
  const scrollDelta = d.list.scrollTop - d.scrollTop0;
  const dy = d.lastY - d.startY + scrollDelta;
  d.item.style.transform = 'translateY(' + dy + 'px) scale(1.02)';
  // centro della voce trascinata (in coordinate "originali") -> nuova posizione
  const r = d.rects[d.from];
  const center = r.top + r.height / 2 + dy;
  let to = 0;
  for (let k = 0; k < d.rects.length; k++) {
    if (k === d.from) continue;
    const rk = d.rects[k];
    if (center > rk.top + rk.height / 2) to = k < d.from ? k + 1 : k;
  }
  // indice finale: quante voci (esclusa la trascinata) stanno sopra al centro
  let above = 0;
  for (let k = 0; k < d.rects.length; k++) if (k !== d.from && center > d.rects[k].top + d.rects[k].height / 2) above++;
  to = above;
  if (to !== d.to && navigator.vibrate) {}
  d.to = to;
  const h = r.height + 0; // spazio da liberare
  d.els.forEach((el, k) => {
    if (k === d.from) return;
    let shift = 0;
    if (d.from < to && k > d.from && k <= to) shift = -h;
    if (d.from > to && k >= to && k < d.from) shift = h;
    el.style.transform = shift ? 'translateY(' + shift + 'px)' : '';
  });
}

function dragTick() {
  if (!drag) return;
  // auto-scroll vicino ai bordi della lista
  const lr = drag.list.getBoundingClientRect();
  if (drag.lastY < lr.top + 40) drag.list.scrollTop -= Math.ceil((lr.top + 40 - drag.lastY) / 4);
  else if (drag.lastY > lr.bottom - 40) drag.list.scrollTop += Math.ceil((drag.lastY - (lr.bottom - 40)) / 4);
  dragLayout();
  drag.raf = requestAnimationFrame(dragTick);
}

document.addEventListener('pointermove', e => { if (drag) drag.lastY = e.clientY; });

function endDrag() {
  if (!drag) return;
  const d = drag; drag = null;
  cancelAnimationFrame(d.raf);
  document.body.classList.remove('is-dragging');
  const ids = [...d.g];
  ids.splice(d.from, 1);
  ids.splice(d.to, 0, d.id);
  if (d.to === d.from) {
    // nessuno spostamento: torna a posto con un rimbalzo
    d.item.animate([{ transform: d.item.style.transform }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,1.4,.4,1)' });
    d.els.forEach(el => { el.style.transform = ''; el.style.transition = ''; });
    d.item.classList.remove('dragging');
    return;
  }
  // FLIP: ricostruisco la lista nel nuovo ordine e animo dal punto in cui ho lasciato la voce
  const first = new Map(d.els.map(el => [el.dataset.id, el.getBoundingClientRect().top]));
  ids.forEach((tid, k) => { const t = S.todos.find(x => x.id === tid); if (t) t.rank = (k + 1) * 10; });
  listMarkup.delete(d.list); // rimuovi anche le trasformazioni del trascinamento
  renderLists();
  ids.forEach(tid => {
    const n = document.querySelector('.item[data-id="' + tid + '"]');
    if (!n) return;
    const dy = (first.get(tid) ?? 0) - n.getBoundingClientRect().top;
    if (dy) n.animate([{ transform: 'translateY(' + dy + 'px)' + (tid === d.id ? ' scale(1.02)' : '') }, { transform: 'none' }],
      { duration: tid === d.id ? 260 : 180, easing: 'cubic-bezier(.2,1.2,.4,1)' });
  });
  const moved = document.querySelector('.item[data-id="' + d.id + '"]');
  if (moved) moved.animate([{ boxShadow: '0 0 0 2px var(--accent)' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 700 });
  api.invoke('todo:reorder', ids);
}
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && drag) { drag.to = drag.from; endDrag(); e.stopPropagation(); } }, true);

// ---------- dimensione finestra: 1 compatta · 2 un terzo dello schermo · 3 tutto lo schermo ----------
function applySize(n) {
  document.body.dataset.size = n;
  document.querySelectorAll('#sizeSw button').forEach(b => b.classList.toggle('on', +b.dataset.size === n));
}
document.querySelectorAll('#sizeSw button').forEach(b => b.addEventListener('click', () => api.invoke('panel:size', +b.dataset.size).then(applySize)));
document.addEventListener('keydown', e => {
  if (e.ctrlKey && !e.altKey && ['1', '2', '3'].includes(e.key)) { e.preventDefault(); api.invoke('panel:size', +e.key).then(applySize); }
});
api.on('panel-size', applySize);
api.invoke('panel:size').then(applySize);
