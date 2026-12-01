const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { superviseWatcher, foregroundReader } = require('../dist-electron/watcher.js');

function scheduler() {
  let now = 0, pending;
  return {
    now: () => now,
    after(fn, ms) { assert.equal(pending, undefined); pending = { fn, ms }; return () => { pending = undefined; }; },
    get delay() { return pending?.ms; },
    advance() { const job = pending; pending = undefined; now += job.ms; job.fn(); },
    runFor(ms) { now += ms; },
  };
}

test('an interrupted foreground stream is cleared and stale/partial records cannot cross restarts', async t => {
  const timer = scheduler();
  const changes = [];
  let launches = 0, finish;
  const lost = () => new Promise(resolve => { finish = resolve; });
  const firstLost = lost();
  // Normal tiny processes, not mocked stdout: emit one real record, an unfinished
  // line, and exit. Second process must parse its own first record independently.
  const stop = superviseWatcher({
    launch() {
      const exe = ++launches === 1 ? '模拟.exe' : 'editor.exe';
      return spawn(process.execPath, ['-e', 'process.stdout.write(' + JSON.stringify(JSON.stringify({exe}) + '\n{"partial"') + ')']);
    },
    consume: () => foregroundReader(exe => changes.push(exe)),
    lost() { changes.push(null); finish(); },
  }, timer);
  t.after(stop);
  await firstLost;
  assert.deepEqual(changes, ['模拟.exe', null]);
  assert.equal(timer.delay, 1000);
  const nextLost = lost();
  timer.advance();
  await nextLost;
  assert.deepEqual(changes, ['模拟.exe', null, 'editor.exe', null]);
  assert.equal(timer.delay, 2000);
  stop();
  assert.equal(timer.delay, undefined);
});

test('spawn failure and exit schedule one capped retry; a healthy run resets the backoff', () => {
  const timer = scheduler(), children = [], data = [];
  let lost = 0, reconnected = 0, killed = 0;
  const stop = superviseWatcher({
    launch() { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => { killed++; }; children.push(c); return c; },
    consume: () => c => data.push(c),
    lost() { lost++; },
    reconnected() { reconnected++; },
  }, timer);
  for (const ms of [1000,2000,4000,8000,16000,32000,60000,60000]) {
    const c = children.at(-1);
    c.emit('error', new Error('unavailable'));
    c.emit('exit', 1, null);
    c.stdout.emit('data', 'late'); c.emit('spawn');
    assert.equal(timer.delay,ms);
    timer.advance();
  }
  assert.deepEqual([lost,reconnected,data.length],[8,0,0]);
  children.at(-1).emit('spawn');
  timer.runFor(90_000);
  children.at(-1).emit('exit',0,null);
  assert.equal(timer.delay,1000);
  timer.advance();
  assert.equal(reconnected,1);
  stop(); stop();
  children.at(-1).emit('exit',null,'SIGTERM');
  assert.deepEqual([timer.delay,lost,killed],[undefined,9,1]);
});
