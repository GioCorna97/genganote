// Condivide allegati e selezione del modello con Ask, senza inviare un messaggio.
(() => {
  const box = $('#capture'), status = $('#capStatus'), go = $('#capGo'), back = $('#capBack');
  const source = $('#capSource'), review = $('#capReview'), cards = $('#capCards');
  const names = { todo: 'Da fare', waiting: 'In attesa', event: 'Evento Outlook', note: 'Appunto',
    diary: 'Diario', person: 'Scheda persona', project: 'Scheda progetto' };
  let files = [], urls = [], rows = [], batch = null, mode, version = 0, busy = false, writing = false;

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('cap-error', error);
  }
  function update() {
    const n = rows.filter(r => !r.done && r.selected.checked).length;
    const complete = batch && rows.length && rows.every(r => r.done);
    go.textContent = busy ? (writing ? 'Salvataggio…' : 'Lettura in corso…')
      : complete ? 'Fine' : batch ? (rows.length ? 'Conferma (' + n + ')' : 'Chiudi') : 'Analizza';
    go.disabled = busy || (!batch ? !files.length : !!rows.length && !complete && !n);
    back.hidden = !batch || rows.some(r => r.done);
    $('#capClose').disabled = writing;
    for (const el of [source, review, back]) el.inert = busy;
  }
  function previews() {
    urls.forEach(u => URL.revokeObjectURL(u));
    urls = files.map(f => URL.createObjectURL(f));
    $('#capImages').replaceChildren(...urls.map((url, i) => {
      const holder = document.createElement('div'), img = document.createElement('img'), remove = document.createElement('button');
      img.src = url; img.alt = 'Immagine ' + (i + 1);
      img.title = 'Ingrandisci o riduci'; img.tabIndex = 0;
      img.onclick = () => holder.classList.toggle('zoom');
      img.onkeydown = e => { if (e.key === 'Enter') img.click(); };
      remove.textContent = '✕'; remove.title = 'Rimuovi immagine ' + (i + 1);
      remove.onclick = () => { files.splice(i, 1); previews(); message(''); };
      holder.append(img, remove);
      return holder;
    }));
    update();
  }
  function close() {
    if (!box.open) return;
    version++;
    box.close();
    // Dopo la conferma non lasciare le stesse foto pronte per l'invio in chat.
    if (rows.some(r => r.done)) {
      askFiles = askFiles.filter(f => {
        if (!files.includes(f)) return true;
        if (f._url) URL.revokeObjectURL(f._url);
        return false;
      });
      renderAskFiles();
    }
    api.invoke('capture:reset', { mode }).catch(() => {});
    files = []; rows = []; batch = null; busy = writing = false;
    $('#capHint').value = ''; $('#capRead p').textContent = ''; cards.replaceChildren();
    source.hidden = false; review.hidden = true;
    message(''); previews();
  }
  function open(list = []) {
    if (!box.open) {
      mode = S?.mode || 'official';
      const choice = $('#askModel').value;
      $('#capModel').value = choice === 'auto' ? 'sonnet' : choice;
      box.showModal();
    }
    if (busy || batch) return;
    let warning = '';
    for (const f of list) {
      if (!isImg(f) || !f.size) { warning = 'Scegli una foto o uno screenshot.'; continue; }
      if (f.size > 25 * 1024 * 1024) { warning = 'Immagine oltre i 25 MB. Ritagliala e riprova.'; continue; }
      if (files.includes(f)) continue;
      if (files.length === 4) { warning = 'Puoi analizzare 4 immagini per volta.'; break; }
      files.push(f);
    }
    message(warning, !!warning); previews();
  }
  // Il canvas corregge l'orientamento della foto e scarta EXIF e nome originale.
  async function jpeg(file) {
    const image = await createImageBitmap(file);
    try {
      const scale = Math.min(1, 2400 / Math.max(image.width, image.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(image.width * scale));
      c.height = Math.max(1, Math.round(image.height * scale));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(image, 0, 0, c.width, c.height);
      const blob = await new Promise(resolve => c.toBlob(resolve, 'image/jpeg', .88));
      return new Uint8Array(await blob.arrayBuffer());
    } finally { image.close(); }
  }

  function select(options, value, label) {
    const el = document.createElement('select');
    el.setAttribute('aria-label', label);
    for (const [k,v] of Object.entries(options)) el.add(new Option(v, k));
    el.value = value;
    return el;
  }

  function card(a) {
    const el = document.createElement('article');
    el.innerHTML = '<div class="cap-row"><input type="checkbox" checked></div><div class="fields"></div><small></small><small class="cap-error"></small>';
    const selected = el.querySelector('input'), type = select(names, a.kind, 'Destinazione');
    selected.checked = !a.check;
    const fields = el.querySelector('.fields'), error = el.querySelector('.cap-error');
    const row = { a, el, selected, error, done: false, duplicate: false };
    selected.setAttribute('aria-label', 'Conferma ' + a.title);
    selected.onchange = update;
    el.querySelector('.cap-row').append(type);
    el.querySelector('small').textContent = a.check;
    function field(key, label, kind = 'text') {
      const wrap = document.createElement('label');
      if (key === 'priority' || (key === 'due' && a.kind !== 'diary')) wrap.className = 'half';
      const input = kind === 'priority' ? select({ alta: 'Alta', media: 'Media', bassa: 'Bassa' }, a.priority, label)
        : document.createElement(kind === 'textarea' ? 'textarea' : 'input');
      if (input.tagName === 'INPUT') input.type = kind;
      input.name = key; input.maxLength = key === 'text' ? 5000 : key === 'title' ? 160 : 90;
      input.value = a[key] || '';
      input.oninput = () => { a[key] = input.value; row.duplicate = false; error.textContent = ''; };
      wrap.append(label, input); fields.append(wrap);
    }
    function build() {
      a.kind = type.value;
      row.duplicate = false; fields.replaceChildren(); error.textContent = '';
      field('title', ['person','project'].includes(a.kind) ? 'Nome della scheda' : 'Titolo');
      if (a.kind === 'event') {
        field('start', 'Inizio · ora locale', 'datetime-local'); field('end', 'Fine', 'datetime-local');
        el.querySelector('small').textContent = [a.check, 'Nessun invito verrà inviato.'].filter(Boolean).join(' ');
      } else {
        el.querySelector('small').textContent = a.check;
        if (a.kind === 'todo' || a.kind === 'waiting') {
          if (a.kind === 'waiting') field('waitingOn', 'In attesa di');
          field('due', 'Scadenza', 'date'); field('priority', 'Priorità', 'priority'); field('project', 'Progetto');
        }
        if (a.kind === 'note') {
          field('project', 'Cartella in Appunti');
          const input = fields.querySelector('[name=project]');
          input.placeholder = 'Generale'; input.setAttribute('list', 'capFolders');
        }
        if (a.kind === 'diary') field('due', 'Pagina del giorno', 'date');
      }
      field('text', 'Dettagli', 'textarea');
    }
    type.onchange = build; build(); cards.append(el);
    return row;
  }

  async function analyze() {
    const v = ++version;
    busy = true; update(); message('Preparo le immagini…');
    try {
      const images = [];
      for (const file of files) {
        images.push(await jpeg(file));
        if (version !== v) return;
      }
      message('Claude sta leggendo le immagini. Nessuna azione è stata eseguita.');
      const result = await api.invoke('capture:analyze', { mode, images, context: $('#capHint').value, model: $('#capModel').value });
      if (v !== version) return;
      if (result.error) { message(result.error, true); return; }
      batch = result.batch;
      $('#capRead p').textContent = result.reading || 'Nessun testo rilevato.';
      $('#capRead').open = !result.actions.length;
      const folders = document.createElement('datalist');
      folders.id = 'capFolders';
      for (const f of S?.folderPaths || []) folders.append(new Option(f, f));
      cards.replaceChildren(folders);
      rows = result.actions.map(card);
      review.hidden = false; source.hidden = true;
      box.querySelector('.cap-scroll').scrollTop = 0;
      message(!rows.length ? 'Nessuna azione rilevata. Puoi aggiungere contesto e riprovare.'
        : rows.some(r => r.a.check) ? 'Le proposte incerte sono deselezionate. Controllale prima di includerle.'
        : 'Controlla i dati e deseleziona le azioni che non vuoi salvare.');
    } catch {
      if (v === version) message('Non riesco a leggere la foto. Prova con un JPG o PNG.', true);
    } finally {
      if (v === version) { busy = false; update(); }
    }
  }

  async function confirmRows() {
    const v = version;
    const chosen = rows.filter(r => !r.done && r.selected.checked);
    if (!chosen.length) return close();
    busy = writing = true; update();
    let failed = 0;
    for (const r of chosen) {
      if (v !== version) return;
      if (r.duplicate && !window.confirm('Creare comunque una copia di “' + r.a.title + '”?')) { failed++; continue; }
      message('Salvo ' + r.a.title + '…');
      const result = await api.invoke('capture:confirm', { mode, batch, id: r.a.id, action: r.a, allowDuplicate: r.duplicate })
        .catch(() => ({ error: 'Esito sconosciuto. Controlla la destinazione prima di riprovare.' }));
      if (v !== version) return;
      if (result.error) {
        failed++; r.duplicate = !!result.duplicate;
        r.error.textContent = result.error + (r.duplicate ? ' Conferma di nuovo per creare una copia.' : '');
        continue;
      }
      r.done = true;
      r.el.classList.add('done');
      r.el.textContent = '✓ ' + names[r.a.kind] + ' · ' + (result.file || r.a.title);
      if (r.a.kind === 'note' && notesInit) refreshTree();
    }
    busy = writing = false;
    message(failed ? 'Controlla le proposte evidenziate. Le azioni già salvate sono escluse dal nuovo tentativo.'
      : 'Azioni salvate: ' + rows.filter(r => r.done).length + (mode === 'mock' ? ' · Mock' : ''), !!failed);
    update();
    if (failed) rows.find(r => !r.done && r.selected.checked)?.el.scrollIntoView({ block: 'nearest' });
  }

  $('#captureOpen').onclick = () => open();
  $('#captureFromChat').onclick = () => open(askFiles.filter(isImg));
  $('#capPick').onclick = () => $('#capFile').click();
  $('#capFile').onchange = e => { open([...e.target.files]); e.target.value = ''; };
  $('#capPaste').onclick = async () => {
    const v = version;
    const bytes = await api.invoke('capture:paste');
    if (!box.open || v !== version) return;
    if (bytes) open([new File([bytes], 'screen.png', { type: 'image/png' })]);
    else message('Copia prima una foto o uno screenshot.', true);
  };
  $('#capClose').onclick = close;
  box.oncancel = e => { e.preventDefault(); if (!writing) close(); };
  back.onclick = () => {
    batch = null; rows = []; cards.replaceChildren();
    review.hidden = true; source.hidden = false; message(''); update();
  };
  go.onclick = () => batch ? confirmRows() : analyze();
  box.addEventListener('keydown', e => {
    if (!box.open) return;
    if (e.key === 'Escape') { e.preventDefault(); if (!writing) close(); }
    e.stopPropagation();
  });
  function importImages(e, list) {
    if (!box.open && tab === 'ask') return; // il normale flusso di Ask resta invariato
    const images = list.filter(isImg);
    if (!images.length) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (!busy && !batch) open(images);
  }
  window.addEventListener('paste', e => importImages(e, [...e.clipboardData.files]), true);
  window.addEventListener('drop', e => importImages(e, [...e.dataTransfer.files]), true);
  api.on('state', s => { if (box.open && s.mode !== mode) close(); });
})();
