// ESPERIMENTO: messaggi Teams del giorno letti dalla cache locale del nuovo Teams (IndexedDB = LevelDB).
// Il formato non è documentato e può cambiare con un aggiornamento di Teams: tutto fallisce in modo morbido
// (si restituisce [] e il diario va avanti senza Teams). Sola lettura, nessuna rete.
const fs = require('fs');
const path = require('path');
const os = require('os');

const DB_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Packages', 'MSTeams_8wekyb3d8bbwe', 'LocalCache', 'Microsoft', 'MSTeams', 'EBWebView', 'WV2Profile_tfw',
  'IndexedDB', 'https_teams.microsoft.com_0.indexeddb.leveldb');

// ---------- primitive LevelDB ----------
function varint(buf, pos) {
  let r = 0, shift = 0, b;
  do { if (pos >= buf.length) return [NaN, pos]; b = buf[pos++]; r += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80 && shift < 64);
  return [r, pos];
}

function snappy(src) {
  let [len, p] = varint(src, 0);
  if (!(len >= 0) || len > 64 << 20) throw new Error('snappy len');
  const out = Buffer.alloc(len); let o = 0;
  while (p < src.length) {
    const tag = src[p++], t = tag & 3;
    if (t === 0) {
      let l = tag >> 2;
      if (l >= 60) { const n = l - 59; l = 0; for (let i = 0; i < n; i++) l |= src[p++] << (8 * i); }
      l += 1; src.copy(out, o, p, p + l); o += l; p += l;
    } else {
      let l, off;
      if (t === 1) { l = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[p++]; }
      else if (t === 2) { l = (tag >> 2) + 1; off = src[p] | (src[p + 1] << 8); p += 2; }
      else { l = (tag >> 2) + 1; off = src.readUInt32LE(p); p += 4; }
      if (!off || off > o) throw new Error('snappy off');
      for (let i = 0; i < l; i++) out[o + i] = out[o - off + i];
      o += l;
    }
  }
  return out;
}

function blockEntries(block, onEntry) {
  if (block.length < 4) return;
  const nRestarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - nRestarts * 4;
  let p = 0, key = Buffer.alloc(0);
  while (p < end) {
    let shared, nonShared, vlen;
    [shared, p] = varint(block, p); [nonShared, p] = varint(block, p); [vlen, p] = varint(block, p);
    if (!(shared >= 0 && nonShared >= 0 && vlen >= 0) || p + nonShared + vlen > end) return;
    key = Buffer.concat([key.subarray(0, shared), block.subarray(p, p + nonShared)]); p += nonShared;
    onEntry(key, block.subarray(p, p + vlen)); p += vlen;
  }
}

function readBlock(buf, off, size) {
  const data = buf.subarray(off, off + size), type = buf[off + size];
  return type === 1 ? snappy(data) : data;
}

function readTable(file, onValue) {
  const buf = fs.readFileSync(file);
  if (buf.length < 48) return;
  let p = buf.length - 48;
  let mo, ms, io, is;
  [mo, p] = varint(buf, p); [ms, p] = varint(buf, p); [io, p] = varint(buf, p); [is, p] = varint(buf, p);
  const index = readBlock(buf, io, is);
  blockEntries(index, (_k, h) => {
    const [o, q] = varint(h, 0); const [s] = varint(h, q);
    try { blockEntries(readBlock(buf, o, s), (_k2, v) => onValue(v)); } catch {}
  });
}

function readLog(file, onValue) {
  const buf = fs.readFileSync(file);
  const BLOCK = 32768; let p = 0, rec = [];
  while (p + 7 <= buf.length) {
    const left = BLOCK - (p % BLOCK);
    if (left < 7) { p += left; continue; }
    const len = buf.readUInt16LE(p + 4), type = buf[p + 6];
    const data = buf.subarray(p + 7, p + 7 + len); p += 7 + len;
    if (type === 0 && len === 0) { p += BLOCK - (p % BLOCK); continue; }
    if (type === 1) batch(data); else if (type === 2) rec = [data]; else if (type === 3) rec.push(data); else if (type === 4) { rec.push(data); batch(Buffer.concat(rec)); rec = []; }
  }
  function batch(b) {
    let q = 12;
    while (q < b.length) {
      const tag = b[q++]; let kl, vl;
      [kl, q] = varint(b, q); q += kl;
      if (tag !== 1) continue;
      [vl, q] = varint(b, q);
      if (!(vl >= 0)) return;
      onValue(b.subarray(q, q + vl)); q += vl;
    }
  }
}

// ---------- valori IndexedDB: estraggo le coppie chiave→stringa del V8 serializer ----------
// tag '"' = stringa one-byte (latin1), 'c' = two-byte (UTF-16LE), 'S' = UTF-8; lunghezza varint.
const WANT = new Set(['content', 'imdisplayname', 'originalarrivaltime', 'conversationid', 'clientmessageid', 'messagetype', 'composetime', 'conversationId', 'topic', 'id', 'threadType', 'threadtype', 'displayName', 'title', 'conversationLink', 'sourceThreadType']);

function strAt(v, p) {
  const tag = v[p];
  if (tag !== 0x22 && tag !== 0x63 && tag !== 0x53) return null;
  const [len, q] = varint(v, p + 1);
  if (!(len >= 0) || q + len > v.length || len > 200000) return null;
  const raw = v.subarray(q, q + len);
  const s = tag === 0x63 ? (len % 2 ? null : raw.toString('utf16le')) : tag === 0x53 ? raw.toString('utf8') : raw.toString('latin1');
  return s == null ? null : { s, end: q + len };
}

function pairs(v) {
  const o = {};
  for (let p = 0; p < v.length; p++) {
    if (v[p] !== 0x22) continue;
    const k = strAt(v, p);
    if (!k || !WANT.has(k.s)) continue;
    let q = k.end;
    if (v[q] === 0x00 && (v[q + 1] === 0x22 || v[q + 1] === 0x63)) q++; // padding di allineamento prima delle stringhe two-byte
    const val = strAt(v, q);
    if (val && !(k.s in o)) { o[k.s] = val.s; p = val.end - 1; }
  }
  return o;
}

const htmlToText = h => String(h || '')
  .replace(/<(br|\/p|\/div|\/li)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\n{3,}/g, '\n\n').trim();

class TeamsSource {
  constructor(cfg) { this.cfg = cfg; this.dir = cfg.teamsDbDir || DB_DIR; }

  available() { return fs.existsSync(this.dir); }

  // messaggi di chat con originalarrivaltime nel giorno locale `day`
  messagesOn(day) {
    if (!this.available()) return { ok: false, error: 'cache Teams non trovata', messages: [] };
    const a = new Date(day + 'T00:00:00').getTime(), b = a + 864e5;
    const msgs = new Map(), topics = new Map();
    const take = v => {
      const o = pairs(v);
      const tp = o.topic || o.title || o.displayName; if (tp && o.id && /^19:/.test(o.id)) topics.set(o.id, tp);
      if (!o.clientmessageid || !o.originalarrivaltime || !o.content) return;
      if (o.threadtype === 'streamofnotifications' || o.sourceThreadType && o.threadtype !== 'chat' && o.threadtype !== 'space' && o.threadtype !== 'meeting' && !o.conversationLink) return; // feed attività (reazioni, menzioni)
      if (!/^(RichText\/Html|Text|RichText\/Media_Card)?$/.test(o.messagetype || '') || /^ThreadActivity|^Event/.test(o.messagetype || '')) return;
      const t = Date.parse(o.originalarrivaltime);
      if (!(t >= a && t < b)) return;
      const prev = msgs.get(o.clientmessageid);
      const text = htmlToText(o.content);
      if (!text) return;
      // più versioni dello stesso messaggio (modifiche): tengo la più lunga/recente
      if (!prev || text.length >= prev.text.length) {
        msgs.set(o.clientmessageid, { id: o.clientmessageid, time: new Date(t).toISOString(), from: o.imdisplayname || '?', conversation: o.conversationid || o.conversationId || (/^19:/.test(o.id || '') ? o.id : '') || ((o.conversationLink || '').match(/conversations?\/(19:[^;/?]+)/) || [])[1] || '', text: text.slice(0, 600), title: o.title || o.displayName || null });
      }
    };
    let files;
    try { files = fs.readdirSync(this.dir); } catch (e) { return { ok: false, error: e.message, messages: [] }; }
    for (const f of files) {
      const full = path.join(this.dir, f);
      try {
        if (f.endsWith('.ldb')) readTable(full, take);
        else if (f.endsWith('.log') && f !== 'LOG') readLog(full, take);
      } catch {}
    }
    const messages = [...msgs.values()].sort((x, y) => x.time.localeCompare(y.time))
      .map(({ title, ...m }) => ({ ...m, chat: topics.get(m.conversation) || title || null }));
    return { ok: true, messages };
  }
}

// Lettura in un thread separato: sul processo principale bloccava tutto per 2,5-4,5 s (misurato il 30/11),
// e in quei secondi Gengar non si poteva trascinare.
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
TeamsSource.prototype.messagesOnAsync = function (day) {
  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    let w;
    try { w = new Worker(__filename, { workerData: { teamsWorker: true, cfg: { teamsDbDir: this.dir }, day } }); }
    catch (e) { return finish({ ok: false, error: e.message, messages: [] }); }
    const timer = setTimeout(() => { w.terminate(); finish({ ok: false, error: 'Teams: lettura oltre 60 s', messages: [] }); }, 60000);
    w.once('message', r => { clearTimeout(timer); finish(r); w.terminate(); });
    w.once('error', e => { clearTimeout(timer); finish({ ok: false, error: e.message, messages: [] }); });
    w.once('exit', () => { clearTimeout(timer); finish({ ok: false, error: 'Teams: lettura interrotta', messages: [] }); });
  });
};
if (!isMainThread && workerData && workerData.teamsWorker) {
  let r;
  try { r = new TeamsSource(workerData.cfg).messagesOn(workerData.day); } catch (e) { r = { ok: false, error: e.message, messages: [] }; }
  parentPort.postMessage(r);
}

module.exports = { TeamsSource, _test: { snappy, pairs } };
