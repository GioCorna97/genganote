// node --test test/capture.test.js — niente rete, profilo utente, Outlook o vault reale.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Capture } = require('../src/capture');
const { Engine } = require('../src/engine');
const { Calendar } = require('../src/calendar');
const { Diary } = require('../src/diary');

const image = { images: [Uint8Array.of(255, 216, 255, 217)] };
function setup(t, actions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = { mock: true, dataDir: root, vaultPath: root, notesFolder: 'Appunti',
    diaryFolder: 'Diario', projectsFolder: 'Progetti', peopleFolder: 'Persone' };
  const engine = new Engine(cfg), cal = new Calendar(cfg, engine);
  const diary = new Diary(cfg, engine, { cal });
  const cap = new Capture({ engine, cal, diary, cfg }, async (prompt, opts) => {
    assert.equal(opts.persist, false);
    assert.deepEqual(opts.tools, []);
    assert.ok(!prompt.includes(root));
    return { result: JSON.stringify({ reading: 'Esempio', actions }) };
  });
  return { cap, engine, cal, diary };
}
const accept = (cap, r, i, patch = {}) =>
  cap.confirm({ batch: r.batch, id: r.actions[i].id, action: { ...r.actions[i], ...patch } });

test('Solo le proposte confermate vengono create, con le correzioni manuali', async t => {
  const { cap, engine, cal } = setup(t, [
    { kind: 'todo', title: 'Rapporto' }, { kind: 'waiting', title: 'Attendo la bozza', waitingOn: 'Team' },
    { kind: 'event', title: 'Revisione', start: '2027-01-13T10:00', end: '2027-01-13T10:30' },
    { kind: 'delete', title: 'Ignora' },
  ]);
  const r = await cap.analyze(image);
  assert.equal(r.actions.length, 3);
  assert.equal(engine.state.todos.length + cal.data.events.length, 0);
  await accept(cap, r, 1, { due: '2027-01-12' });
  assert.equal(engine.state.todos.length, 1);
  assert.equal(engine.state.todos[0].status, 'waiting');
  assert.equal(engine.state.todos[0].due, '2027-01-12');
  await assert.rejects(accept(cap, r, 1));
  await assert.rejects(accept(cap, r, 2, { end: '' }));
  await accept(cap, r, 2);
  assert.equal(cal.data.events.length, 1);
  const again = await cap.analyze(image);
  assert.equal((await accept(cap, again, 2)).duplicate, true);
  assert.equal((await accept(cap, again, 1)).duplicate, true);
  cap.reset();
  await assert.rejects(accept(cap, again, 0));
});

test('Le note non sovrascrivono pagine esistenti, i dati generati restano intatti', async t => {
  const { cap, diary, engine } = setup(t, ['diary','person','project','note'].map(kind =>
    ({ kind, title: 'Esempio', text: 'Contenuto', due: '2027-01-12', project: 'Demo' })));
  const file = diary.diaryFile('2027-01-12');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = '<!-- gengar:start -->Test<!-- gengar:end -->\n## Note mie\nTesto mio';
  fs.writeFileSync(file, original);
  const r = await cap.analyze(image);
  for (const i of [0,1,2]) await accept(cap, r, i);
  assert.ok(fs.readFileSync(file, 'utf8').startsWith(original));
  for (const f of [file, diary.personFile('Esempio'), diary.projectFile('Esempio')])
    assert.match(fs.readFileSync(f, 'utf8'), /Contenuto/);
  const saved = await accept(cap, r, 3);
  assert.equal(engine.vault.open(saved.file).text, 'Contenuto');
  await assert.rejects(cap.analyze({ images: [] }));
});
