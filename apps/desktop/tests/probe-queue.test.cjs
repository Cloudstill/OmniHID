const assert = require('node:assert/strict');
const test = require('node:test');
const { createProbeQueue } = require('../dist-electron/probe-queue.js');

function fixture() {
  const calls = [];
  const request = createProbeQueue((handshake) => new Promise((resolve, reject) => {
    calls.push({ handshake, resolve, reject });
  }));
  return { calls, request };
}

test('simultaneous refreshes share one compatible native probe', async () => {
  const { calls, request } = fixture();
  const first = request(true);
  assert.equal(request(true), first);
  assert.equal(request(false), first);
  assert.equal(calls.length, 1);
  calls[0].resolve('report');
  assert.equal(await first, 'report');
});

test('a hotplug during a probe triggers one follow-up, upgraded by a full refresh', async () => {
  const { calls, request } = fixture();
  const first = request(false);
  const followUp = request(false, true);
  assert.notEqual(first, followUp);
  assert.equal(request(false, true), followUp);
  assert.equal(request(true), followUp);
  assert.deepEqual(calls.map((call) => call.handshake), [false]);
  calls[0].resolve('previous');
  assert.equal(await first, 'previous');
  assert.deepEqual(calls.map((call) => call.handshake), [false, true]);
  calls[1].resolve('new devices');
  assert.equal(await followUp, 'new devices');
});

test('a full refresh never shares an enumeration-only result', async () => {
  const { calls, request } = fixture();
  const first = request();
  const full = request(true);
  assert.notEqual(first, full);
  calls[0].resolve('enumeration');
  await first;
  assert.equal(calls[1].handshake, true);
  calls[1].resolve('handshake');
  assert.equal(await full, 'handshake');
});

test('errors reach the caller without blocking newer probes', async () => {
  const { calls, request } = fixture();
  const first = request();
  const later = request(false, true);
  const failure = assert.rejects(first, /CLI not found/);
  calls[0].reject(new Error('CLI not found'));
  await failure;
  calls[1].resolve('recovered');
  assert.equal(await later, 'recovered');
});
