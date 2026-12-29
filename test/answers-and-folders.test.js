'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NotesVault } = require('../src/notes-vault');
const { answerBlocks, answerActions } = require('../src/renderer/answer-blocks');

const json = '[{"op":"done","id":"demo"}]';
const action = '<actions>' + json + '</actions>';

test('Gli esempi di codice non modificano i to-do', () => {
  const example = 'Esempio\r\n```html\r\n  ' + action + '\r\n\r\n```';
  const fragment = answerBlocks(example)[1];
  assert.equal(fragment.lang, 'html');
  assert.equal(fragment.text, '  ' + action + '\r\n\r\n');
  assert.equal(answerActions(example), null);
  assert.equal(answerActions('`' + action + '`'), null);
  assert.equal(answerActions('``' + action + '``'), null);
  assert.deepEqual(answerActions(example + '\n' + action), { json, answer: example });
});

test('Il codice interrotto rimane codice fino alla fine della risposta', () => {
  const example = '~~~txt\n```\n' + action;
  assert.equal(answerActions(example), null);
  assert.equal(answerBlocks(example)[0].text, '```\n' + action);
  assert.equal(answerActions('Testo\n' + action).answer, 'Testo');
});

test('Il menu riusa la struttura delle cartelle e può ignorare i file delle note', t => {
  const vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'genganote-folders-'));
  const vault = new NotesVault({ vaultPath, notesFolder: 'Notes' });
  const dir = path.join(vault.root(), 'Demo');
  const note = path.join(dir, 'Test.md');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(note, 'Demo');
  t.after(() => {
    fs.unlinkSync(note);
    fs.rmdirSync(dir);
    fs.rmdirSync(vault.root());
    fs.rmdirSync(vaultPath);
  });
  const extra = ['Virtual'];
  const tree = vault.tree(extra);
  assert.equal(tree.folders[0].notes.length, 1);
  assert.equal(vault.tree(extra, { includeNotes: false }).folders[0].notes.length, 0);
  assert.deepEqual(vault.folderPaths(extra), ['Demo', 'Virtual']);
  vault.tree = () => assert.fail('Lettura ripetuta del vault');
  assert.deepEqual(vault.folderPaths(extra, tree), ['Demo', 'Virtual']);
});
