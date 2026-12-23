import assert from 'node:assert/strict';
import test from 'node:test';

import { createConnectionMonitor, createVersionWatch, showsUpdateBanner } from '../src/lib/app/app-status.js';

// The tab's connection watch and version check (src/lib/app/app-status.js).

function fakeTimers() {
  const pending = [];
  return { pending, clear: (id) => { const at = pending.indexOf(id); if (at >= 0) pending.splice(at, 1); }, set: (callback) => { const id = { callback }; pending.push(id); return id; } };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a dropped stream checks the backend; while it is down it checks again, and says when it is back', async () => {
  const timers = fakeTimers();
  const answers = [false, false, true];
  const events = [];
  const monitor = createConnectionMonitor({
    checkHealth: async () => { if (!answers.shift()) throw new Error('down'); return { startedAt: 'b' }; },
    onBack: (detail) => events.push(['back', detail.restarted]),
    onDown: () => events.push(['down']),
    timers,
  });
  monitor.suspect();
  await settle();
  assert.deepEqual(events, [['down']]);
  monitor.suspect();
  assert.equal(timers.pending.length, 1, 'one check waits at a time');
  timers.pending.shift().callback();
  await settle();
  timers.pending.shift().callback();
  await settle();
  assert.deepEqual(events, [['down'], ['back', false]]);
  assert.equal(monitor.down, false);
});

test('a backend that answers with a new start time restarted, even without being seen down', async () => {
  const starts = ['a', 'b'];
  const events = [];
  const monitor = createConnectionMonitor({ checkHealth: async () => ({ startedAt: starts.shift() }), onBack: (detail) => events.push(detail.restarted), onDown: () => events.push('down'), timers: fakeTimers() });
  await monitor.prime();
  monitor.suspect();
  await settle();
  assert.deepEqual(events, [true]);
});

test('the version check offers a newer build, skips a development build, and waits between checks', async () => {
  let clock = 0;
  const newer = [];
  const watch = createVersionWatch({ current: 'build-1', fetchLatest: async () => 'build-2', minGapMs: 1000, now: () => clock, onNewer: (build) => newer.push(build) });
  assert.equal(await watch.check({ force: true }), 'build-2');
  assert.equal(await watch.check(), null, 'too soon');
  clock = 2000;
  await watch.check();
  assert.deepEqual(newer, ['build-2', 'build-2']);
  const dev = createVersionWatch({ current: 'dev', fetchLatest: async () => 'build-2', onNewer: () => assert.fail('a development build never asks') });
  assert.equal(await dev.check({ force: true }), null);
  assert.equal(showsUpdateBanner({ dismissedBuild: null, newerBuild: 'build-2' }), true);
  assert.equal(showsUpdateBanner({ dismissedBuild: 'build-2', newerBuild: 'build-2' }), false);
  assert.equal(showsUpdateBanner({ dismissedBuild: 'build-2', newerBuild: 'build-3' }), true, 'Later lasts until the next build');
});
