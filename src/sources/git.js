// Commit del giorno in tutti i repo git dell'utente (per diario e schede persona).
// Elenco repo in cache (data/repos.json, riscansione settimanale); filtro per autore e per data AUTORE
// (--since usa la data del committer: commit vecchi ribasati ricomparirebbero).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const RESCAN_DAYS = 7;
const SKIP = /node_modules|\$RECYCLE|AppData|\.venv|site-packages/i;

function git(cwd, args, timeout = 20000) {
  return new Promise(resolve => {
    execFile('git', ['-C', cwd, ...args], { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (err, out) => resolve(err ? null : out));
  });
}

// cerca le cartelle .git fino a `depth` livelli sotto le radici (async, non blocca l'app)
async function scan(roots, depth = 6) {
  const found = [];
  async function walk(dir, d) {
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (ents.some(e => e.name === '.git')) found.push(dir);
    if (d >= depth) return;
    for (const e of ents) {
      if (!e.isDirectory() || e.name === '.git' || e.name.startsWith('.') || SKIP.test(e.name)) continue;
      await walk(path.join(dir, e.name), d + 1);
    }
  }
  for (const r of roots) if (fs.existsSync(r)) await walk(r, 0);
  return found;
}

class GitSource {
  constructor(cfg) {
    this.cfg = cfg;
    this.file = path.join(cfg.dataDir, 'repos.json');
    this.author = new RegExp(cfg.gitAuthor, 'i');
  }

  async repos() {
    let c = null;
    try { c = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
    if (c && Date.now() - Date.parse(c.at) < RESCAN_DAYS * 864e5 && JSON.stringify(c.roots) === JSON.stringify(this.cfg.repoRoots)) return c.repos;
    const repos = await scan(this.cfg.repoRoots);
    try { fs.writeFileSync(this.file, JSON.stringify({ at: new Date().toISOString(), roots: this.cfg.repoRoots, repos }, null, 1)); } catch {}
    return repos;
  }

  // commit dell'utente con data autore nel giorno `day` (YYYY-MM-DD, ora locale)
  async commitsOn(day) {
    const a = new Date(day + 'T00:00:00'), b = new Date(a.getTime() + 864e5);
    const since = new Date(a.getTime() - 864e5).toISOString();
    const seen = new Set(), out = [];
    for (const repo of await this.repos()) {
      const log = await git(repo, ['log', '--all', `--since=${since}`, '--no-merges', '--format=%x1e%H%x1f%an%x1f%ae%x1f%aI%x1f%s', '--shortstat']);
      if (!log) continue;
      for (const rec of log.split('\x1e').slice(1)) {
        const [head, ...rest] = rec.split('\n');
        const [hash, an, ae, aI, subject] = head.split('\x1f');
        const t = Date.parse(aI);
        if (!(t >= a.getTime() && t < b.getTime()) || !this.author.test(`${an} ${ae}`) || seen.has(hash)) continue;
        seen.add(hash);
        const stat = rest.join(' ').trim().replace(/\s+/g, ' ');
        out.push({ repo: path.basename(repo), repoPath: repo, hash: hash.slice(0, 8), time: aI, subject, stat });
      }
    }
    return out.sort((x, y) => x.time.localeCompare(y.time));
  }
}

module.exports = { GitSource, scan };
