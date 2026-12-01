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

test('malformed file cannot arm hardware rules; save validates unique IDs and round-trips', (t) => {
  const { target, store } = fixture(t);
  fs.writeFileSync(target, '{"autoSwitchEnabled":true,"rules":{}}');
  assert.deepEqual(store.get(), { autoSwitchEnabled: false, rules: [] });
  const rule = { id: 'one', name: 'Game', deviceId: 'mouse', enabled: true, exe: 'game.exe', dpi: 800 };
  const next = { autoSwitchEnabled: true, rules: [rule] };
  assert.throws(() => store.save({ ...next, rules: [rule, rule] }), /格式/);
  store.save(next);
  assert.deepEqual(createProfileStore(target, assert.fail).get(), next);
  next.rules[0].dpi = 1600;
  assert.equal(store.get().rules[0].dpi, 800);
});

test('filesystem failure leaves the prior in-memory configuration and cleans staging', (t) => {
  const { target, dir, store } = fixture(t);
  const original = store.get();
  fs.mkdirSync(target); // Force rename failure on Windows and Linux; no permissions tricks.
  assert.throws(() => store.save({ autoSwitchEnabled: true, rules: [] }));
  assert.deepEqual(store.get(), original);
  assert.deepEqual(fs.readdirSync(dir), ['profiles.json']);
});
