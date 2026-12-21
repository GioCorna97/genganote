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
  await wait(200);
  page.send('panel-shown', { ox: 472, oy: 614 });
  await wait(350);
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
  await wait(400);
  assert.equal(attempts, 1, 'Enter submits once');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).todos[0].title, 'Nuova attività');
  assert.deepEqual(await js('[newTask.value, queryField.value, project.value]'), ['', '', '']);
  assert.equal(await rows(), 275);
  assert.ok(await js(`(() => {
    const rect = document.querySelector('#todoList .just-added').getBoundingClientRect();
    return rect.top >= document.querySelector('#todoList').getBoundingClientRect().top - 1 && rect.top < innerHeight;
  })()`));

  engine.file = path.join(temp, 'missing', 'state.json');
  await js("newTask.value='Test due'; addButton.click(); addButton.click()");
  await wait(200);
  assert.equal(attempts, 2);
  assert.equal(todos.length, 276, 'Failed write rolled back');
  assert.equal(await js('newTask.value'), 'Test due');
  assert.ok(await js("document.querySelector('#addError').offsetHeight > 0"));
  engine.file = file;
  await js("addButton.click(); newTask.value='Altra bozza'");
  await wait(250);
  assert.equal(await js('newTask.value'), 'Altra bozza');
  assert.equal(await rows(), 276);
  await js("searchFor('Dalla ricerca')");
  await wait(200);
  await js("document.querySelector('#todoList [data-act=add-search]').click()");
  await wait(250);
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
  assert.deepEqual(errors, []);
  console.log('PASS todo panel');
}
app.whenReady().then(run).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
