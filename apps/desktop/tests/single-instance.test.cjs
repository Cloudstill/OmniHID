const { test } = require('node:test');
const assert = require('node:assert/strict');
const { claimDesktopInstance } = require('../dist-electron/single-instance.js');

test('a secondary instance exits instead of starting tray and native processes', () => {
  let quit = 0;
  assert.equal(claimDesktopInstance({
    requestSingleInstanceLock: () => false,
    quit: () => quit++,
    on: () => assert.fail('secondary instance registered handlers'),
  }, () => assert.fail('secondary instance opened a window')), false);
  assert.equal(quit, 1);
});

test('a relaunch reveals the primary window only after Electron is ready', () => {
  let ready = false;
  let reveals = 0;
  let relaunch;
  assert.equal(claimDesktopInstance({
    requestSingleInstanceLock: () => true,
    quit: () => assert.fail('primary instance quit'),
    isReady: () => ready,
    on: (event, fn) => { assert.equal(event, 'second-instance'); relaunch = fn; },
  }, () => reveals++), true);
  relaunch();
  assert.equal(reveals, 0);
  ready = true;
  relaunch();
  assert.equal(reveals, 1);
});
