const assert = require('node:assert/strict');
const test = require('node:test');
const { createProfileScheduler, selectProfile } = require('../dist-electron/profile-scheduler.js');

const rule = (id, exe, rate, dpi) => ({
  id, name: id, deviceId: 'mouse', exe, enabled: true, pollingRateHz: rate, dpi,
});
const intent = (rule) => ({ rule, exe: rule.exe });

test('exact enabled rule matches without case/space sensitivity; disabled settings fall back', () => {
  const fallback = rule('fallback', ' * ', 1000);
  const game = rule('game', ' Game.EXE ', 2000);
  const config = { autoSwitchEnabled: true, rules: [fallback, game] };
  assert.equal(selectProfile(config, ' game.exe '), game);
  assert.equal(selectProfile(config, 'other.exe'), fallback);
  assert.equal(selectProfile({ ...config, autoSwitchEnabled: false }, 'game.exe'), undefined);
  assert.equal(selectProfile({ ...config, rules: [{ ...game, enabled: false }, fallback] }, 'game.exe'), fallback);
});

test('new foreground skips pending stale command, with only the latest profile notified', async () => {
  const calls = [];
  let resolve;
  let entered;
  const firstEntered = new Promise((done) => { entered = done; });
  const applied = [];
  const scheduler = createProfileScheduler({
    setPolling: async (_id, rate) => {
      calls.push('rate:' + rate);
      if (rate === 1000) await new Promise((done) => { resolve = done; entered(); });
    },
    setDpi: async (_id, dpi) => { calls.push('dpi:' + dpi); },
    onApplied: ({ rule }) => applied.push(rule.id),
    onFailure: assert.fail,
  });
  const first = scheduler.request(intent(rule('old', 'old.exe', 1000, 800)));
  await firstEntered;
  const replacement = scheduler.request(intent(rule('new', 'new.exe', 2000, 1600)));
  resolve();
  await Promise.all([first, replacement]);
  assert.deepEqual(calls, ['rate:1000', 'rate:2000', 'dpi:1600']);
  assert.deepEqual(applied, ['new']);
});

test('failure retries only on a new signal; duplicate success merges until device invalidation', async () => {
  let count = 0;
  let failures = 0;
  const scheduler = createProfileScheduler({
    setPolling: async () => { if (++count === 1) throw new Error('unplugged'); },
    setDpi: async () => {},
    onApplied: () => {},
    onFailure: () => { failures++; },
  });
  const target = intent(rule('one', 'one.exe', 1000));
  await scheduler.request(target);
  assert.equal(count, 1);
  assert.equal(failures, 1);
  await scheduler.request(target);
  await scheduler.request(target);
  assert.equal(count, 2);
  scheduler.invalidateDevice('mouse');
  await scheduler.request(target);
  assert.equal(count, 3);
});
