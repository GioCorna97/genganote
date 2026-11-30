// Pagina "Calendar": riunioni del giorno (dal link ICS di Outlook), prep riunione, scadenze del giorno.
// Usa da panel.js: $, esc, api, S, itemHTML, setTab, tab, expanded, renderLists.
let CAL = null;
let calDay = null;            // giorno selezionato (YYYY-MM-DD)
const calOpen = new Set();    // riunioni espanse
const minOpen = new Set();    // minute espanse
let copied = null;            // feedback "copiata"
let deleting = null;          // evento in eliminazione
const CAL_WD = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab'];
const CAL_MESI = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];

const p2 = n => String(n).padStart(2, '0');
const localISO = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const hm = iso => { const d = new Date(iso); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const calToday = () => localISO(new Date());
const shiftDay = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return localISO(d); };
const dayLabel = iso => { const d = new Date(iso + 'T12:00:00'); return `${CAL_WD[d.getDay()]} ${d.getDate()} ${CAL_MESI[d.getMonth()]}`; };

// riunioni che toccano il giorno (gli eventi di più giorni compaiono in ogni giorno)
function eventsOn(day) {
  if (!CAL) return [];
  const a = new Date(day + 'T00:00:00').getTime(), b = a + 864e5;
  return CAL.events.filter(e => Date.parse(e.start) < b && Date.parse(e.end) > a && !(e.allDay && Date.parse(e.end) === a));
}
const isMeeting = e => !e.allDay && e.busy !== 'FREE';

function prepHTML(e) {
  const p = CAL.preps[e.id];
  const busy = CAL.preparing.includes(e.id);
  if (busy) return '<div class="prep busy"><span class="sparkle">✨ Gengar sta preparando la riunione…</span></div>';
  if (!p) return `<div class="prep"><button class="btn primary" data-cal="prep">✨ Prepara la riunione</button>
    <span class="sub">${e.lastCall ? 'Leggo l\'ultima call e i tuoi to-do' : 'Cerco la call precedente più pertinente'}</span></div>`;
  if (p.error) return `<div class="prep"><div class="sub err">⚠️ Prep non riuscita: ${esc(p.error)}</div><button class="btn" data-cal="redo">Riprova</button></div>`;
  const li = a => a.map(x => `<li>${esc(x)}</li>`).join('');
  const todos = p.daPortare.map(x => {
    const t = S && S.todos.find(y => y.id === x.todoId);
    if (!t) return '';
    return `<li class="ptodo" data-cal="todo" data-todo="${esc(t.id)}"><b>${t.status === 'waiting' ? '⏳ ' : ''}${esc(t.title)}</b>${x.nota ? `<div class="sub">${esc(x.nota)}</div>` : ''}</li>`;
  }).join('');
  return `<div class="prep">
    ${p.oneLiner ? `<div class="oneliner">${esc(p.oneLiner)}</div>` : ''}
    ${p.ultimaVolta.length ? `<h5>🔁 L'ultima volta${p.lastNote ? ` · <a data-cal="note" data-url="${esc(p.lastNote.url || '')}">${esc(p.lastNote.title)} (${esc(p.lastNote.date.slice(8, 10) + '/' + p.lastNote.date.slice(5, 7))}) ↗</a>` : ''}</h5><ul>${li(p.ultimaVolta)}</ul>` : '<h5>🔁 Nessuna call precedente trovata</h5>'}
    ${todos ? `<h5>📌 Da portare</h5><ul class="ptodos">${todos}</ul>` : ''}
    ${p.domande.length ? `<h5>❓ Da chiudere in call</h5><ul>${li(p.domande)}</ul>` : ''}
    <div class="prepfoot"><span class="sub">Preparata alle ${hm(p.at)}${p.lastNote?.how === 'scelta da Gengar' ? ' · call scelta da Gengar' : ''}</span><button class="btn" data-cal="redo">↻ Rifai</button></div>
  </div>`;
}

function eventHTML(e) {
  const now = Date.now(), s = Date.parse(e.start), en = Date.parse(e.end);
  const cls = [en < now ? 'past' : '', s <= now && en > now ? 'now' : '', e.busy === 'FREE' ? 'free' : '', e.busy === 'TENTATIVE' ? 'tent' : ''].join(' ');
  const open = calOpen.has(e.id);
  const prepped = CAL.preps[e.id] && !CAL.preps[e.id].error;
  const meta = [];
  if (e.src) meta.push(`<span class="src" title="Dal calendario ${esc(e.src)}">🗂 ${esc(e.src)}</span>`);
  if (e.local) meta.push('<span class="pending" title="Salvato in Outlook; il feed del calendario lo riporterà a breve">✍️ appena aggiunto</span>');
  if (e.busy === 'TENTATIVE') meta.push('<span class="chip">da confermare</span>');
  if (e.lastCall) {
    const d = e.lastCall.date;
    meta.push(`<span title="${esc(e.lastCall.title + ' · ' + e.lastCall.how)}">🔁 ultima call ${esc(d.slice(8, 10) + '/' + d.slice(5, 7))}</span>`);
  }
  const own = e.ownCall && CAL.minutes && CAL.minutes.notes.find(n => n.id === e.ownCall);
  if (own) meta.push(`<a class="minchip" data-cal="gomin" data-note="${esc(own.id)}">📝 minuta${own.minute ? '' : own.working ? ' in corso…' : ''}</a>`);
  if (prepped && Date.parse(e.end) > now) meta.push('<span class="ok">✨ prep pronta</span>');
  else if (CAL.preparing.includes(e.id)) meta.push('<span class="sparkle">✨ preparo…</span>');
  return `<div class="ev ${cls}" data-ev="${esc(e.id)}">
    <div class="evtime">${hm(e.start)}<span>${hm(e.end)}</span></div>
    <div class="evbody" data-cal="toggle">
      <div class="evtitle">${esc(e.title)}</div>
      ${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}
      ${open ? `<div class="evdetails" data-stop>${isMeeting(e) && !e.local ? prepHTML(e) : ''}${e.location ? `<div class="sub">📍 ${esc(e.location)}</div>` : ''}${e.desc ? `<details class="evdesc"><summary>${e.mine ? 'Note' : 'Invito'}</summary><div>${esc(e.desc)}</div></details>` : ''}${e.mine ? `<div class="evactions"><button class="btn danger" data-cal="del">${deleting === e.id ? 'Elimino…' : '🗑 Elimina dal calendario'}</button></div>` : ''}</div>` : ''}
    </div>
    ${e.joinUrl && en > now ? `<button class="join" data-cal="join" data-url="${esc(e.joinUrl)}" title="Partecipa su Teams">Entra</button>` : ''}
  </div>`;
}

// ---------- minute delle call ----------
function notesOn(day) {
  if (!CAL || !CAL.minutes) return [];
  return CAL.minutes.notes.filter(n => (n.date.length > 10 ? localISO(new Date(n.date)) : n.date) === day)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function minuteHTML(n) {
  if (n.working) return '<div class="prep busy"><span class="sparkle">✨ Gengar sta scrivendo la minuta…</span></div>';
  if (!n.minute) return `<div class="prep">${n.error ? `<div class="sub err">⚠️ ${esc(n.error)}</div>` : ''}
    <button class="btn primary" data-cal="mmake">📝 Scrivi la minuta</button></div>`;
  const m = n.minute;
  const c = k => copied === n.id + k;
  return `<div class="prep minute">
    <div class="msubj"><span class="sub">Oggetto</span> ${esc(m.subject)}</div>
    <div class="mbody">${m.html}</div>
    <div class="prepfoot">
      <div class="mbtns">
        <button class="btn primary" data-cal="mcopy">${c('t') ? '✅ Copiata' : '📋 Copia testo'}</button>
        <button class="btn" data-cal="mcopys">${c('s') ? '✅ Copiato' : 'Copia oggetto'}</button>
      </div>
      <button class="btn" data-cal="mredo" title="Rigenera la minuta">↻</button>
    </div>
  </div>`;
}

function callHTML(n) {
  const open = minOpen.has(n.id);
  const meta = [];
  if (n.minute) meta.push('<span class="ok">📝 minuta pronta</span>');
  else if (n.working) meta.push('<span class="sparkle">📝 scrivo la minuta…</span>');
  else if (n.error) meta.push('<span class="err">⚠️ minuta non riuscita</span>');
  if (n.url) meta.push(`<a data-cal="note" data-url="${esc(n.url)}">Granola ↗</a>`);
  return `<div class="ev call" data-note="${esc(n.id)}">
    <div class="evtime">${n.date.length > 10 ? hm(n.date) : '—'}</div>
    <div class="evbody" data-cal="mtoggle">
      <div class="evtitle">${esc(n.title)}</div>
      <div class="meta">${meta.join('')}</div>
      ${open ? `<div class="evdetails" data-stop>${minuteHTML(n)}</div>` : ''}
    </div>
  </div>`;
}

function renderCalStrip() {
  const today = calToday();
  const diff = Math.round((new Date(calDay + 'T12:00:00') - new Date(today + 'T12:00:00')) / 864e5);
  const start = shiftDay(today, Math.floor(diff / 7) * 7);
  let html = '';
  for (let i = 0; i < 7; i++) {
    const d = shiftDay(start, i), dt = new Date(d + 'T12:00:00');
    const n = eventsOn(d).filter(isMeeting).length;
    const due = S ? S.todos.filter(t => t.status !== 'done' && t.due === d).length : 0;
    html += `<button class="cd ${d === calDay ? 'on' : ''} ${d === today ? 'today' : ''} ${dt.getDay() % 6 === 0 ? 'we' : ''}" data-day="${d}">
      <span>${CAL_WD[dt.getDay()]}</span><b>${dt.getDate()}</b><i>${n ? '•'.repeat(Math.min(n, 5)) : ''}${due ? '<em>' + due + '</em>' : ''}</i></button>`;
  }
  $('#calStrip').innerHTML = html;
}

// riga "📓 Diario" del giorno: pronto (apri in Obsidian), in corso, oppure orario previsto / scrivi ora
function diaryHTML(day) {
  const D = CAL.diary;
  if (!D || !D.vault) return '';
  const st = D.days[day], today = calToday();
  if (day > today) return '';
  let txt, btn = '';
  if (D.working === day) txt = `<span class="sparkle">✍️ Gengar sta scrivendo il diario: ${esc(D.step || '…')}</span>`;
  else if (st && st.ok) {
    const c = st.counts || {};
    txt = `<b>Diario pronto</b><br><span class="sub">${[c.call && c.call + ' call', c.email && c.email + ' email', c.teams && c.teams + ' msg Teams', c.commit && c.commit + ' commit', st.projects?.length && st.projects.length + ' progetti', st.people?.length && st.people.length + ' persone'].filter(Boolean).join(' · ')}</span>`;
    btn = '<button class="btn primary" data-cal="dopen">Apri</button><button class="btn" data-cal="dmake" title="Riscrivi il diario">↻</button>';
  } else if (st && !st.ok) { txt = `<span class="err">⚠️ Diario non riuscito: ${esc(st.error || '')}</span>`; btn = '<button class="btn" data-cal="dmake">Riprova</button>'; }
  else { txt = day === today ? `Il diario si scrive da solo alle <b>${esc(D.diaryTime)}</b>` : 'Nessun diario per questo giorno'; btn = '<button class="btn" data-cal="dmake">✍️ Scrivi ora</button>'; }
  return `<div class="diary">📓 <div class="dtxt">${txt}</div>${btn}</div>`;
}

function renderCal() {
  if (!CAL || !S) return;
  if (!calDay) calDay = calToday();
  const today = calToday();
  $('#calDay').textContent = (calDay === today ? 'Oggi · ' : calDay === shiftDay(today, 1) ? 'Domani · ' : '') + dayLabel(calDay);
  $('#calRefresh').classList.toggle('spin', !!CAL.loading);
  const left = eventsOn(today).filter(e => isMeeting(e) && Date.parse(e.end) > Date.now()).length;
  $('#cCal').textContent = left || '';
  renderCalStrip();
  if (tab !== 'cal') return;
  // non ridisegnare mentre si legge/clicca dentro un to-do espanso
  const ae = document.activeElement;
  if (ae && ae.closest && ae.closest('#calList .details')) return;

  if (!CAL.configured) {
    $('#calList').innerHTML = `<div class="empty">Calendario non configurato.<br>Aggiungi <code>calendarIcsUrl</code> in <code>config.json</code> (link ICS pubblicato da Outlook web).</div>`;
    return;
  }
  const evs = eventsOn(calDay);
  const allDay = evs.filter(e => e.allDay);
  const timed = evs.filter(e => !e.allDay);
  let html = CAL.error ? `<div class="banner err">${esc(CAL.error)}</div>` : '';
  html += diaryHTML(calDay);
  if (allDay.length) html += `<div class="allday">${allDay.map(e => `<span class="chip">🗓 ${esc(e.title)}</span>`).join('')}</div>`;
  if (timed.length) {
    html += `<div class="group">Riunioni · ${timed.filter(isMeeting).length}</div>`;
    let nowShown = calDay !== today;
    for (const e of timed) {
      if (!nowShown && Date.parse(e.start) > Date.now()) { html += `<div class="nowline"><span>${hm(new Date().toISOString())}</span></div>`; nowShown = true; }
      html += eventHTML(e);
    }
    if (!nowShown) html += `<div class="nowline"><span>${hm(new Date().toISOString())}</span></div>`;
  } else {
    html += `<div class="empty small">${CAL.loading && !CAL.fetchedAt ? 'Leggo il calendario…' : 'Nessuna riunione 🎉'}</div>`;
  }
  const calls = notesOn(calDay);
  if (calls.length) html += `<div class="group">📝 Call registrate · ${calls.length}</div>` + calls.map(callHTML).join('');
  // scadenze del giorno (+ scaduti se è oggi)
  const due = S.todos.filter(t => t.status !== 'done' && t.due === calDay);
  const late = calDay === today ? S.todos.filter(t => t.status === 'open' && t.due && t.due < today) : [];
  if (due.length) html += `<div class="group">📌 Scadenze · ${due.length}</div>` + due.map(itemHTML).join('');
  if (late.length) html += `<div class="group fire">⌛ Già scaduti · ${late.length}</div>` + late.map(itemHTML).join('');
  if (!due.length && !late.length) html += `<div class="group">📌 Scadenze</div><div class="empty small">Niente in scadenza ${calDay === today ? 'oggi' : 'questo giorno'}.</div>`;
  $('#calList').innerHTML = html;
}

function setCalDay(d) { calDay = d; renderCal(); $('#calList').scrollTop = 0; }

// ---------- eventi ----------
$('#calPrev').onclick = () => setCalDay(shiftDay(calDay, -1));
$('#calNext').onclick = () => setCalDay(shiftDay(calDay, 1));
$('#calToday').onclick = () => setCalDay(calToday());
$('#calRefresh').onclick = () => api.invoke('cal:refresh');
$('#calStrip').addEventListener('click', e => { const b = e.target.closest('[data-day]'); if (b) setCalDay(b.dataset.day); });

document.getElementById('tab-cal').addEventListener('click', e => {
  const el = e.target.closest('[data-cal]');
  if (!el) return;
  if (e.target.closest('[data-stop]') && el.dataset.cal === 'toggle') return;
  const id = el.closest('.ev')?.dataset.ev;
  const nid = el.closest('.call')?.dataset.note || el.dataset.note;
  const act = el.dataset.cal;
  const nm = nid && CAL.minutes?.notes.find(n => n.id === nid);
  const flash = k => { copied = nid + k; renderCal(); setTimeout(() => { if (copied === nid + k) { copied = null; renderCal(); } }, 1600); };
  if (act === 'mtoggle') { minOpen.has(nid) ? minOpen.delete(nid) : minOpen.add(nid); if (minOpen.has(nid) && nm && !nm.minute && !nm.working && !nm.error) api.invoke('min:make', nid); renderCal(); return; }
  if (act === 'mmake' || act === 'mredo') { api.invoke('min:make', nid, act === 'mredo'); return; }
  if (act === 'mcopy' && nm?.minute) { api.invoke('clip:write', { text: nm.minute.text, html: nm.minute.html }); flash('t'); return; }
  if (act === 'mcopys' && nm?.minute) { api.invoke('clip:write', { text: nm.minute.subject }); flash('s'); return; }
  if (act === 'dmake') { api.invoke('diary:make', calDay); return; }
  if (act === 'dopen') { api.invoke('diary:open', calDay); return; }
  if (act === 'gomin') {
    e.stopPropagation(); minOpen.add(nid);
    if (nm && !nm.minute && !nm.working) api.invoke('min:make', nid);
    renderCal();
    setTimeout(() => document.querySelector(`.call[data-note="${CSS.escape(nid)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 30);
    return;
  }
  if (act === 'toggle') {
    calOpen.has(id) ? calOpen.delete(id) : calOpen.add(id);
    renderCal();
  } else if (act === 'del') {
    if (deleting) return;
    const ev = CAL.events.find(x => x.id === id);
    if (!ev || !confirm(`Eliminare "${ev.title}" dal calendario Outlook?`)) return;
    deleting = id; renderCal();
    api.invoke('cal:delete', id).then(r => { deleting = null; if (!r || !r.ok) alert('Eliminazione non riuscita: ' + (r?.error || '')); renderCal(); });
  } else if (act === 'prep' || act === 'redo') {
    api.invoke('cal:prep', id, act === 'redo');
  } else if (act === 'join' || act === 'note') {
    e.stopPropagation();
    if (el.dataset.url) api.invoke('open:url', el.dataset.url);
  } else if (act === 'todo') {
    // apre il to-do nella sua lista
    const t = S.todos.find(x => x.id === el.dataset.todo);
    if (!t) return;
    expanded.add(t.id);
    setTab('todo');
    setTimeout(() => document.querySelector(`.item[data-id="${t.id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
  }
});

// i to-do mostrati qui usano gli stessi handler di panel.js: ridisegno anche il calendario quando cambia la lista
const _renderLists = renderLists;
renderLists = function () { _renderLists(); renderCal(); };

const _setTabCal = setTab;
setTab = function (t) {
  _setTabCal(t);
  if (t === 'cal') { if (!calDay) calDay = calToday(); renderCal(); }
};

// ---------- nuovo evento (scritto nel calendario Outlook vero) ----------
const cn = id => document.getElementById(id);
function roundedNext() { const d = new Date(); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0); return d; }
function openNewEvent() {
  const f = cn('calNew');
  if (!f.hidden) { f.hidden = true; return; }
  const day = calDay || calToday();
  const s = day === calToday() ? roundedNext() : new Date(day + 'T09:00:00');
  const e = new Date(+s + 30 * 60000);
  cn('cnTitle').value = ''; cn('cnLoc').value = ''; cn('cnBody').value = ''; cn('cnAllDay').checked = false;
  cn('cnDate').value = localISO(s); cn('cnStart').value = hm(s.toISOString()); cn('cnEnd').value = hm(e.toISOString());
  cn('cnStart').disabled = cn('cnEnd').disabled = false;
  setMsg('Va nel tuo calendario Outlook. Nessun invito viene inviato.');
  f.hidden = false; cn('cnTitle').focus();
}
function setMsg(t, err) { const m = cn('cnMsg'); m.textContent = t; m.classList.toggle('err', !!err); }
let lastDur = 30 * 60000;
cn('cnStart').addEventListener('change', () => { // sposta la fine mantenendo la durata
  const [h, m] = cn('cnStart').value.split(':').map(Number);
  if (isNaN(h)) return;
  const s = new Date(2000, 0, 1, h, m), e = new Date(+s + lastDur);
  cn('cnEnd').value = e.getDate() === 1 ? hm(e.toISOString()) : '23:59';
});
cn('cnEnd').addEventListener('change', () => {
  const s = new Date('2000-01-01T' + cn('cnStart').value), e = new Date('2000-01-01T' + cn('cnEnd').value);
  if (e > s) lastDur = e - s;
});
cn('cnAllDay').addEventListener('change', () => { cn('cnStart').disabled = cn('cnEnd').disabled = cn('cnAllDay').checked; });
cn('cnCancel').onclick = () => { cn('calNew').hidden = true; };
cn('calNew').addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); cn('calNew').hidden = true; } });
cn('calNew').addEventListener('submit', async e => {
  e.preventDefault();
  const date = cn('cnDate').value, allDay = cn('cnAllDay').checked;
  const start = allDay ? new Date(date + 'T00:00:00') : new Date(date + 'T' + cn('cnStart').value);
  const end = allDay ? new Date(+start + 864e5) : new Date(date + 'T' + cn('cnEnd').value);
  if (!cn('cnTitle').value.trim()) return setMsg('Manca il titolo', true);
  if (!(end > start)) return setMsg('La fine deve essere dopo l\'inizio', true);
  cn('cnSave').disabled = true; setMsg('Salvo in Outlook…');
  const r = await api.invoke('cal:create', { title: cn('cnTitle').value, start: start.toISOString(), end: end.toISOString(), allDay,
    location: cn('cnLoc').value.trim(), body: cn('cnBody').value.trim() });
  cn('cnSave').disabled = false;
  if (!r || !r.ok) return setMsg('Non riuscito: ' + (r?.error || 'errore sconosciuto'), true);
  cn('calNew').hidden = true;
  setCalDay(date);
});
$('#calAdd').onclick = openNewEvent;

api.on('cal', c => { CAL = c; renderCal(); $('#calAdd').hidden = !(c && c.configured && c.canWrite); });
api.on('goto', g => {
  if (g.tab === 'cal') {
    const e = CAL && CAL.events.find(x => x.id === g.id);
    if (e) { calDay = localISO(new Date(e.start)); calOpen.add(e.id); }
    setTab('cal');
    setTimeout(() => document.querySelector(`.ev[data-ev="${CSS.escape(g.id)}"]`)?.scrollIntoView({ block: 'center' }), 60);
  }
});
api.invoke('cal:get').then(c => { CAL = c; renderCal(); });
setInterval(() => { if (CAL && tab === 'cal') renderCal(); else if (CAL) renderCalStrip(); }, 60000); // linea "adesso" e riunioni passate
