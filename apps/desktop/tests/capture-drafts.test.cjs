const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { registerCaptureDraftIpc } = require('../dist-electron/capture-drafts.js');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omnihid-capture-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let invoke;
  const trustedSender = {};
  registerCaptureDraftIpc({ handle(channel, callback) {
    assert.equal(channel, 'omnihid:save-yaml-draft');
    invoke = callback;
  } }, event => event === trustedSender, () => path.join(root, 'user'));
  return { root, invoke, trustedSender };
}

test('saving two captures for one device preserves both and never installs them', async (t) => {
  const { root, invoke, trustedSender } = await fixture(t);
  const name = 'captured-373e-0021.yaml';
  const db = path.join(root, 'device-db', 'devices');
  await fs.mkdir(db, { recursive: true });
  await fs.writeFile(path.join(db, name), 'registered definition');
  const saves = await Promise.all(['first capture', 'second capture'].map(content => invoke(trustedSender, name, content)));
  assert.notEqual(saves[0].path, saves[1].path);
  for (const { ok, path: filename } of saves) {
    assert.equal(ok, true);
    assert.equal(path.dirname(filename), path.join(root, 'user', 'drafts'));
  }
  assert.deepEqual(await Promise.all(saves.map(save => fs.readFile(save.path, 'utf8'))), ['first capture', 'second capture']);
  assert.equal(await fs.readFile(path.join(db, name), 'utf8'), 'registered definition');
  assert.deepEqual(await fs.readdir(db), [name]);
});

test('invalid or untrusted save requests touch no files and unavailable storage reports failure', async (t) => {
  const { root, invoke, trustedSender } = await fixture(t);
  await assert.rejects(invoke({}, 'captured-draft.yaml', 'data'), /主窗口/);
  for (const [name, content] of [['other.yaml','draft'], ['captured-draft.yaml','  '],
    ['captured-draft.yaml','中'.repeat(400_000)]]) await assert.rejects(invoke(trustedSender, name, content), /无效/);
  assert.deepEqual(await fs.readdir(root), []);
  await fs.writeFile(path.join(root, 'user'), 'not a directory');
  await assert.rejects(invoke(trustedSender, 'captured-draft.yaml', 'new capture'), /ENOTDIR|EEXIST/);
  assert.equal(await fs.readFile(path.join(root, 'user'), 'utf8'), 'not a directory');
});
