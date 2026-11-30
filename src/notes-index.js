// Indice delle note Granola copiate in locale (data/notes/*.md, scritte dal sync): titolo, data, link, id.
const fs = require('fs');
const path = require('path');

function notesIndex(dataDir) {
  const dir = path.join(dataDir, 'notes');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md')); } catch { return []; }
  return files.map(file => {
    let head = '';
    try {
      const fd = fs.openSync(path.join(dir, file), 'r');
      const b = Buffer.alloc(1200); const n = fs.readSync(fd, b, 0, 1200, 0); fs.closeSync(fd);
      head = b.slice(0, n).toString('utf8');
    } catch {}
    const title = (head.match(/^#\s+(.+)$/m) || [])[1] || file.replace(/^\d{4}-\d{2}-\d{2} - /, '').replace(/\.md$/, '');
    const date = (head.match(/^- Data:\s*(\S+)/m) || [])[1] || (head.match(/^(\d{4}-\d{2}-\d{2})\s*$/m) || [])[1] || file.slice(0, 10);
    const url = (head.match(/^- Granola:\s*(\S+)/m) || [])[1] || null;
    const id = (head.match(/^- id:\s*(\S+)/m) || [])[1] || file; // le note mock non hanno id: uso il nome file
    const people = (head.match(/^- Partecipanti:\s*(.+)$/m) || [])[1] || null;
    return { id, file, path: path.join(dir, file), title: title.trim(), date, url, people };
  }).sort((a, b) => b.date.localeCompare(a.date));
}

module.exports = { notesIndex };
