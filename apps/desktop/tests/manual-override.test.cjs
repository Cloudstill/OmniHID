const assert = require('node:assert/strict');
const test = require('node:test');
const { createManualOverride } = require('../dist-electron/manual-override.js');

test('failed manual change does not leave automation paused', () => {
  const override = createManualOverride();
  const finish = override.begin('mouse');
  assert.equal(override.isBlocked('mouse'), true);
  finish(false);
  assert.equal(override.isBlocked('mouse'), false);
});

test('an old success cannot suppress the new scene or erase another pending operation', () => {
  const override = createManualOverride();
  const old = override.begin('mouse');
  override.reset();
  const next = override.begin('mouse');
  old(true);
  assert.equal(override.isBlocked('mouse'), true);
  next(false);
  assert.equal(override.isBlocked('mouse'), false);
  override.begin('mouse')(true);
  assert.equal(override.isBlocked('mouse'), true);
  override.reset();
  assert.equal(override.isBlocked('mouse'), false);
});
