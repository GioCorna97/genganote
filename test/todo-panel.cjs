// Run from the repository root with: electron test/todo-panel.cjs
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const src = path.resolve('src');
const { Engine } = require(path.join(src, 'engine'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'genganote-panel-'));
app.setPath('userData', temp);
app.disableHardwareAcceleration();

async function run() {
  // Exercise addManual and disk persistence without opening a vault or starting AI.
  const todos = Array.from({ length: 275 }, (_, i) => ({
    id: String(i), title: i ? 'Gamma ' + i : 'Alfa beta', project: i ? 'B' : 'A',
    status: i === 274 ? 'done' : 'open', priority: 'alta', due: '2026-03-01',
  }));
  const file = path.join(temp, 'state.json');
  const engine = Object.assign(Object.create(Engine.prototype), {
    state: { todos }, file, _scheduleVaultMirror() {}, _enrich() {},
  });
  const state = () => ({
    mode: 'official', todos, hasGranola: true, enriching: [], stats: {}, today: '2026-03-01', folders: [], draft: {},
  });
  const win = new BrowserWindow({
    width: 430, height: 660, frame: false, show: false, transparent: true,
    webPreferences: {
      preload: path.join(src, 'preload.js'), contextIsolation: true, sandbox: true,
      offscreen: true, backgroundThrottling: false,
    },
  });
  const page = win.webContents;
  const js = code => page.executeJavaScript(code);
  async function until(condition) {
    const end = Date.now() + 4000;
    while (!(await js(condition))) {
      if (Date.now() >= end) assert.fail('Timed out waiting for ' + condition);
      await wait(25);
    }
  }
  const errors = [];
  page.on('console-message', (_, level, message) => { if (level >= 3) errors.push(message); });
  ipcMain.handle('panel:size', () => 1);
  ipcMain.handle('state:get', state);
  ipcMain.handle('ask:get', () => ({ list: [], active: {}, clusters: [] }));
  ipcMain.handle('act:get', () => null);
  ipcMain.handle('cal:get', () => ({ configured: true, events: [], preps: {}, preparing: [] }));
  let attempts = 0;
  ipcMain.handle('todo:add', async (_, text) => {
    attempts++;
    await wait(35);
    let saved;
    try { saved = engine.addManual(text); }
    catch (err) {
      if (err.code === 'ENOENT' && engine.file !== file) return null;
      throw err;
    }
    if (attempts === 1) setTimeout(() => page.send('state', state()), 50);
    else page.send('state', state());
    return saved;
  });
  await win.loadFile(path.join(src, 'renderer', 'panel.html'));
  await until("document.querySelectorAll('#todoList .item').length === 274");
  page.send('panel-shown', { ox: 472, oy: 614 });
  await until("document.activeElement.id === 'addInput'");
  const rows = () => js("document.querySelectorAll('#todoList .item').length");
  await js(`
    window.queryField = document.querySelector('#fSearch');
    window.newTask = document.querySelector('#addInput');
    window.project = document.querySelector('#fProject');
    window.searchFor = value => {
      queryField.focus();
      queryField.value = value;
      queryField.dispatchEvent(new Event('input'));
    };
    window.addButton = document.querySelector('#addForm [type=submit]');
    true;
  `);
  assert.equal(await rows(), 274);
  assert.equal(await js("document.activeElement.id"), 'addInput');
  // Un aggiornamento della bozza non deve ricreare gli elementi o riempire schede nascoste.
  await js("window.firstRow = document.querySelector('#todoList .item'); true");
  page.send('state', { ...state(), draft: { text: 'Una bozza' } });
  await until("S.draft.text === 'Una bozza'");
  assert.ok(await js("firstRow === document.querySelector('#todoList .item')"));
  assert.equal(await js("document.querySelectorAll('#doneList .item, #calStrip button').length"), 0);
  assert.deepEqual(await js(`openGroups([
    { id: 'late', status: 'open', due: '2026-02-26' },
    { id: 'recent', status: 'open', due: '2026-02-27' },
    { id: 'tomorrow', status: 'open', due: '2026-03-02' },
    { id: 'week', status: 'open', due: '2026-03-08' },
    { id: 'later', status: 'open', due: '2026-03-09' },
    { id: 'waiting', status: 'waiting', due: '2026-03-01' },
  ]).map(([, list]) => list.map(t => t.id)).filter(group => group.length)`),
  [['recent', 'tomorrow'], ['week'], ['later'], ['late'], ['waiting']]);
  assert.equal(await js("newTask.getBoundingClientRect().top < queryField.getBoundingClientRect().top"), true);
  await js("searchFor('alfa ')");
  await wait(200);
  assert.equal(await js('queryField.value'), 'alfa ');
  await js("searchFor(queryField.value + 'beta'); queryField.setSelectionRange(2, 2)");
  await wait(200);
  assert.equal(await js('queryField.selectionStart'), 2);
  assert.equal(await rows(), 1);
  await js("project.value='B'; project.dispatchEvent(new Event('change'))");
  assert.equal(await rows(), 0);

  await js('newTask.focus()');
  await page.insertText('Nuova ');
  await wait(200);
  await page.insertText('attività');
  assert.equal(await js('newTask.value'), 'Nuova attività');
  for (const type of ['keyDown', 'char', 'keyUp']) page.sendInputEvent({ type, keyCode: 'Enter' });
  await until("document.querySelectorAll('#todoList .item').length === 275 && !!document.querySelector('#todoList .just-added')");
  assert.equal(attempts, 1, 'Enter submits once');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).todos[0].title, 'Nuova attività');
  assert.deepEqual(await js('[newTask.value, queryField.value, project.value]'), ['', '', '']);
  assert.equal(await rows(), 275);
  assert.ok(await js("document.querySelector('#todoList .group').textContent.includes('Appena aggiunti')"));
  assert.deepEqual(await js(`(() => {
    const recent = new Date().toISOString();
    return openGroups([
      { id: 'old', status: 'open', createdAt: new Date(Date.now() - 4 * 3600000).toISOString() },
      { id: 'meeting', status: 'open', source: { type: 'granola' }, createdAt: recent },
      { id: 'new', status: 'open', source: { type: 'manual' }, createdAt: recent },
      { id: 'wait', status: 'waiting', createdAt: recent },
    ])[0][1].map(t => t.id);
  })()`), ['new']);
  assert.ok(await js(`(() => {
    const rect = document.querySelector('#todoList .just-added').getBoundingClientRect();
    return rect.top >= document.querySelector('#todoList').getBoundingClientRect().top - 1 && rect.top < innerHeight;
  })()`));

  engine.file = path.join(temp, 'missing', 'state.json');
  await js("newTask.value='Test due'; addButton.click(); addButton.click()");
  await until("document.querySelector('#addError').offsetHeight > 0");
  assert.equal(attempts, 2);
  assert.equal(todos.length, 276, 'Failed write rolled back');
  assert.equal(await js('newTask.value'), 'Test due');
  assert.ok(await js("document.querySelector('#addError').offsetHeight > 0"));
  engine.file = file;
  await js("addButton.click(); newTask.value='Altra bozza'");
  await until("!addButton.disabled && document.querySelectorAll('#todoList .item').length === 276");
  assert.equal(await js('newTask.value'), 'Altra bozza');
  assert.equal(await rows(), 276);
  await js("searchFor('Dalla ricerca')");
  await wait(200);
  await js("document.querySelector('#todoList [data-act=add-search]').click()");
  await until("!addButton.disabled && document.querySelectorAll('#todoList .item').length === 277");
  assert.equal(await rows(), 277);
  assert.equal(await js('newTask.value'), 'Altra bozza');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).todos[0].title, 'Dalla ricerca');
  await js("searchFor('Zero risultati')");
  await wait(220);
  assert.equal(await rows(), 0);
  page.send('panel-closing', { ox: 472, oy: 614 });
  await wait(300);
  page.send('panel-shown', { ox: 472, oy: 614 });
  await wait(300);
  assert.equal(await rows(), 277);
  assert.equal(await js('newTask.value'), 'Altra bozza');
  await js("document.querySelector('button[data-tab=done]').click()");
  assert.equal(await js('newTask.offsetHeight'), 0);
  assert.equal(await js("document.querySelectorAll('#doneList .item').length"), 1);
  // Aggiorna i dati in background. Alla riapertura il calendario e la lista devono essere coerenti.
  await js("setTab('ask'); window.hiddenRow = document.querySelector('#todoList .item'); true");
  todos[0].title = 'Nuovo titolo sincronizzato';
  todos[0].due = '2026-04-04';
  page.send('state', state());
  await until("S.todos[0].title === 'Nuovo titolo sincronizzato'");
  assert.ok(await js("hiddenRow === document.querySelector('#todoList .item')"));
  assert.ok(await js("!document.querySelector('#todoList').textContent.includes('Nuovo titolo sincronizzato')"));
  await js("calDay='2026-04-04'; setTab('cal')");
  assert.equal(await js("document.querySelectorAll('#calStrip button').length"), 7);
  assert.ok(await js("document.querySelector('#calList').textContent.includes('Nuovo titolo sincronizzato')"));
  await js("setTab('todo')");
  assert.ok(await js("document.querySelector('#todoList').textContent.includes('Nuovo titolo sincronizzato')"));
  assert.equal(await js("newTask.value"), 'Altra bozza');

  for (let seq = 1; seq <= 8; seq++) {
    page.send('panel-closing', { ox: 472, oy: 614, seq });
    page.send('panel-shown', { ox: 472, oy: 614 });
  }
  await wait(450);
  assert.ok(await js("document.querySelector('.app').classList.contains('open')"));
  assert.equal(await rows(), 277);
  // Scrittura lenta, modifica concorrente, errore e nuovo tentativo prima di cambiare pagina.
  const writes = [];
  ipcMain.handle('notes:draft', () => {});
  ipcMain.handle('notes:write', async (_, note) => {
    writes.push(note);
    await wait(55);
    if (writes.length === 2) return { ok: false, error: 'Errore simulato' };
    return { ok: true, path: note.path, mtime: writes.length + 1 };
  });
  await js(`
    cur = { path: 'Demo/Uno.md', mtime: 1, editable: true };
    folderPaths = ['Demo'];
    fillFolders('Demo');
    $('#noteText').value = 'Testo iniziale';
    saveNow();
    $('#noteText').value = 'Testo aggiornato';
    pending = true;
    newPage('Demo');
  `);
  assert.equal(await js("cur.path"), 'Demo/Uno.md');
  assert.equal(await js("$('#noteText').value"), 'Testo aggiornato');
  assert.deepEqual(writes.map(n => [n.text, n.baseMtime]), [['Testo iniziale', 1], ['Testo aggiornato', 2]]);
  await js("newPage('Demo')");
  assert.equal(writes.length, 3);
  assert.equal(writes[2].text, 'Testo aggiornato');
  assert.equal(await js("cur.path"), null);
  // La clipboard è simulata per non sovrascrivere gli appunti del sistema.
  const copied = [];
  ipcMain.handle('clip:write', (_, data) => { copied.push(data.text); return true; });
  const code = '  <b>test</b>\n';
  const reply = "Esempio\n~~~html\n" + code + "~~~";
  await js("document.querySelector('#askLog').innerHTML = renderAnswer(" + JSON.stringify(reply) + ")");
  assert.equal(await js("document.querySelector('#askLog code b')"), null);
  await js("document.querySelector('#askLog .copy-code').click()");
  await until("document.querySelector('#askLog .copy-code').textContent === 'Copiato'");
  assert.deepEqual(copied, [code]);
  assert.deepEqual(errors, []);
  console.log('PASS todo panel');
}
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
