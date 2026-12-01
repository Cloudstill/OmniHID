const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProfileStore } = require('../dist-electron/profile-store.js');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnihid-profiles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'profiles.json');
  return { target, dir, store: createProfileStore(target, () => {}) };
}

test('malformed file cannot arm rules or be overwritten; retry reads the repaired file', (t) => {
  const { target, store } = fixture(t);
  const damaged = '{"autoSwitchEnabled":true,"rules":{}}';
  fs.writeFileSync(target, damaged);
  assert.deepEqual(store.get(), { autoSwitchEnabled: false, rules: [] });
  assert.throws(() => store.getForEditing(), /保留原文件/);
  const rule = { id: 'one', name: 'Game', deviceId: 'mouse', enabled: true, exe: 'game.exe', dpi: 800 };
  const next = { autoSwitchEnabled: true, rules: [rule] };
  assert.throws(() => store.save(next), /保留原文件/);
  assert.equal(fs.readFileSync(target, 'utf8'), damaged);
  fs.writeFileSync(target, JSON.stringify(next));
  assert.deepEqual(store.getForEditing(), next);
  assert.deepEqual(store.get(), next);
  assert.throws(() => store.save({ ...next, rules: [rule, rule] }), /格式/);
  store.save(next);
  assert.deepEqual(createProfileStore(target, assert.fail).getForEditing(), next);
  next.rules[0].dpi = 1600;
  assert.equal(store.get().rules[0].dpi, 800);
});

test('save before load checks existing bytes; manually moving the bad file permits a fresh start', (t) => {
  const { target, store } = fixture(t);
  const defaults = { autoSwitchEnabled: false, rules: [] };
  fs.writeFileSync(target, '{');
  assert.throws(() => store.save(defaults), /无法读取/);
  fs.renameSync(target, target + '.saved');
  assert.deepEqual(store.getForEditing(), defaults);
  store.save(defaults);
  assert.equal(fs.readFileSync(target + '.saved', 'utf8'), '{');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), defaults);
});

test('filesystem failure leaves the prior in-memory configuration and cleans staging', (t) => {
  const { target, dir, store } = fixture(t);
  const original = store.get();
  fs.mkdirSync(target); // Force rename failure on Windows and Linux; no permissions tricks.
  assert.throws(() => store.save({ autoSwitchEnabled: true, rules: [] }));
  assert.deepEqual(store.get(), original);
  assert.deepEqual(fs.readdirSync(dir), ['profiles.json']);
});
