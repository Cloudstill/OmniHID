const assert = require('node:assert/strict');
const test = require('node:test');
const { createNativeQueue } = require('../dist-electron/native-queue.js');

test('serializes snapshot mutations and their subsequent reader', async () => {
  const queue = createNativeQueue();
  let stored = { dpi: 0, rate: 0 };
  const history = [];
  const update = (key, value) => queue.run(async () => {
    history.push('start:' + key);
    const copy = { ...stored };
    await Promise.resolve(); // Concurrent children would read the same old snapshot.
    copy[key] = value;
    stored = copy;
    history.push('end:' + key);
  });
  const rate = update('rate', 1000);
  const dpi = update('dpi', 800);
  assert.equal(queue.busy, true);
  const snapshot = queue.run(async () => ({ ...stored }));
  await Promise.all([rate, dpi]);
  assert.deepEqual(await snapshot, { dpi: 800, rate: 1000 });
  assert.deepEqual(history, ['start:rate', 'end:rate', 'start:dpi', 'end:dpi']);
  assert.equal(queue.busy, false);
});

test('a failed command does not wedge the queue or clear busy too early', async () => {
  const queue = createNativeQueue();
  let release;
  const failed = queue.run(async () => { throw new Error('operation failed'); });
  const next = queue.run(() => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(failed, /operation failed/);
  assert.equal(queue.busy, true);
  while (!release) await Promise.resolve();
  release('recovered');
  assert.equal(await next, 'recovered');
  assert.equal(queue.busy, false);
});

test('a newer foreground arriving behind an active probe cancels the old queued write', async () => {
  const { createProfileScheduler } = require('../dist-electron/profile-scheduler.js');
  const queue = createNativeQueue();
  const writes = [];
  let release;
  const activeProbe = queue.run(() => new Promise((resolve) => { release = resolve; }));
  const scheduler = createProfileScheduler({
    setPolling: (_id, rate, isCurrent) => queue.runIfCurrent(async () => { writes.push(rate); }, isCurrent),
    setDpi: async () => assert.fail('unexpected DPI write'),
    onApplied: () => {},
    onFailure: assert.fail,
  });
  const intent = (rate) => ({ exe: rate + '.exe', rule: { deviceId: 'mouse', id: '' + rate, pollingRateHz: rate } });
  const old = scheduler.request(intent(1000));
  await Promise.resolve(); // The first rule is now queued behind the probe.
  const newest = scheduler.request(intent(2000));
  release();
  await Promise.all([activeProbe, old, newest]);
  assert.deepEqual(writes, [2000]);
});
