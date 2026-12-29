// Appunti nel vault Obsidian, stile Notion: albero <vault>/<notesFolder>/<progetto>/<sottocartelle…>/<pagina>.md
// - ogni pagina aperta ha un path fisso: l'autosalvataggio sovrascrive lo stesso file (niente duplicati),
//   un cambio di titolo/cartella rinomina/sposta il file;
// - se il file è stato modificato fuori (Obsidian) dopo l'ultima scrittura, non lo sovrascrivo: lo ricarico;
// - solo le pagine con "fonte: GengaNote" sono modificabili qui, le altre (es. chat archiviate) sono in sola lettura;
// - tutti i path arrivano dal renderer come relativi a <notesFolder> e vengono verificati (niente "..").
const fs = require('fs');
const path = require('path');

const pad = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const safeName = s => String(s || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 90);
// "A / B/ C" -> "A/B/C" (ogni segmento ripulito)
const safeRel = s => String(s || '').split(/[\\/]+/).map(safeName).filter(Boolean).join('/');

class NotesVault {
  constructor(cfg) { this.cfg = cfg; }

  root() { return this.cfg.vaultPath ? path.join(this.cfg.vaultPath, this.cfg.notesFolder) : null; }

  // path relativo (con "/") -> assoluto, solo se resta dentro <notesFolder>
  abs(rel) {
    const root = this.root();
    if (!root) throw new Error('Vault Obsidian non trovato');
    const p = path.resolve(root, String(rel || '').replace(/\//g, path.sep));
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error('Percorso non valido');
    return p;
  }
  rel(abs) { return path.relative(this.root(), abs).split(path.sep).join('/'); }

  // albero completo: [{name, path, folders:[…], notes:[{name, title, path, mtime}]}]
  // `extra` = cartelle (Granola) non ancora presenti su disco, mostrate vuote al primo livello
  tree(extra = [], { includeNotes = true } = {}) {
    const root = this.root();
    const walk = (dir, depth) => {
      const node = { folders: [], notes: [] };
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return node; }
      for (const e of ents) {
        if (e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory() && depth < 6) {
          node.folders.push({ name: e.name, path: this.rel(full), ...walk(full, depth + 1) });
        } else if (includeNotes && e.isFile() && e.name.toLowerCase().endsWith('.md')) {
          let mtime = 0; try { mtime = fs.statSync(full).mtimeMs; } catch {}
          node.notes.push({ name: e.name, title: e.name.replace(/\.md$/i, '').replace(/^\d{4}-\d{2}-\d{2}( \d{4})? - /, ''), path: this.rel(full), mtime });
        }
      }
      node.folders.sort((a, b) => a.name.localeCompare(b.name, 'it'));
      node.notes.sort((a, b) => b.name.localeCompare(a.name)); // più recenti in alto (il nome inizia con la data)
      return node;
    };
    const t = root ? walk(root, 0) : { folders: [], notes: [] };
    const have = new Set(t.folders.map(f => f.name.toLowerCase()));
    for (const n of extra) {
      if (n && !have.has(n.toLowerCase())) { have.add(n.toLowerCase()); t.folders.push({ name: n, path: safeRel(n), folders: [], notes: [], virtual: true }); }
    }
    t.folders.sort((a, b) => a.name.localeCompare(b.name, 'it'));
    return t;
  }

  // tutte le cartelle come path "Progetto/Sotto" (per il menu a tendina e per il suggerimento AI)
  folderPaths(extra = [], tree = this.tree(extra, { includeNotes: false })) {
    const out = [];
    const rec = f => { out.push(f.path); f.folders.forEach(rec); };
    tree.folders.forEach(rec);
    return out;
  }

  _parse(raw) {
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    const fm = m ? m[1] : null;
    let body = m ? raw.slice(m[0].length) : raw;
    let title = null;
    const h = body.match(/^\s*#\s+(.+)\r?\n?/);
    if (h) { title = h[1].trim(); body = body.slice(h[0].length).replace(/^\r?\n/, ''); }
    return { fm, title, body: body.replace(/\s+$/, ''), editable: !!fm && /^fonte:\s*"?(GengaNote|Brain To-Do)"?\s*$/m.test(fm) }; // "Brain To-Do" = vecchio nome dell'app
  }

  open(rel) {
    const file = this.abs(rel);
    const raw = fs.readFileSync(file, 'utf8');
    const p = this._parse(raw);
    const r = this.rel(file);
    return {
      path: r, folder: r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '',
      title: p.title || path.basename(file, '.md').replace(/^\d{4}-\d{2}-\d{2}( \d{4})? - /, ''),
      text: p.body, editable: p.editable, mtime: fs.statSync(file).mtimeMs, abs: file,
    };
  }

  mkdir(parent, name) {
    const rel = safeRel([parent, name].filter(Boolean).join('/'));
    if (!rel) throw new Error('Nome cartella vuoto');
    fs.mkdirSync(this.abs(rel), { recursive: true });
    return rel;
  }

  // crea o aggiorna una pagina. {path?, folder, title, text, baseMtime?}
  // -> {ok, path, mtime} | {conflict: true, note}
  write({ path: rel, folder, title, text, baseMtime }) {
    text = String(text || '').replace(/\s+$/, '');
    folder = safeRel(folder) || 'Generale';
    title = safeName(title) || safeName(text.split(/\r?\n/).find(l => l.trim()) || '').slice(0, 50) || 'Appunto';
    const now = new Date();
    let fm = null, prefix = `${isoDate(now)} ${pad(now.getHours())}${pad(now.getMinutes())}`;
    let cur = null;
    if (rel) {
      cur = this.abs(rel);
      if (fs.existsSync(cur)) {
        const st = fs.statSync(cur);
        if (baseMtime && Math.abs(st.mtimeMs - baseMtime) > 1) return { conflict: true, note: this.open(rel) }; // modificato in Obsidian
        const p = this._parse(fs.readFileSync(cur, 'utf8'));
        if (!p.editable) throw new Error('Pagina in sola lettura');
        fm = p.fm;
        prefix = (path.basename(cur).match(/^(\d{4}-\d{2}-\d{2}(?: \d{4})?) - /) || [])[1] || prefix;
      } else cur = null; // cancellato fuori: lo ricreo
    }
    // frontmatter: conservo quello esistente (tag/campi aggiunti in Obsidian), aggiorno solo "cartella"
    if (fm) fm = /^cartella:/m.test(fm) ? fm.replace(/^cartella:.*$/m, `cartella: "${folder}"`) : fm + `\ncartella: "${folder}"`;
    else fm = `tags: [appunto]\ncartella: "${folder}"\ncreato: ${isoDate(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}\nfonte: GengaNote`;
    const md = `---\n${fm}\n---\n# ${title}\n\n${text}\n`;

    const dir = this.abs(folder);
    fs.mkdirSync(dir, { recursive: true });
    const base = `${prefix} - ${title}`;
    let file = path.join(dir, base + '.md');
    if (!cur || path.resolve(file).toLowerCase() !== path.resolve(cur).toLowerCase()) {
      for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base} (${i}).md`);
      if (cur) fs.renameSync(cur, file); // titolo o cartella cambiati: sposto la pagina
    } else file = cur;
    fs.writeFileSync(file, md);
    return { ok: true, path: this.rel(file), mtime: fs.statSync(file).mtimeMs };
  }
}

module.exports = { NotesVault, safeRel };
