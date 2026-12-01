import assert from 'node:assert/strict';
import test from 'node:test';
import { createScheduler, sources } from './scheduler.mjs';

function complete(scheduler) {
  let more = true;
  for (let step = 0; more && step < 60; step++) more = scheduler.advance();
  assert.equal(more, false, 'The scenario should finish in fewer than 60 ticks.');
  return scheduler.snapshot();
}

test('storefront commands wait for payment, inventory, and shipment in order', () => {
  const scheduler = createScheduler();
  scheduler.receive('storefront');
  assert.deepEqual(scheduler.snapshot().jobs.map(job => job.status),
    ['queued', 'blocked', 'blocked', 'blocked']);
  const result = complete(scheduler);
  assert.deepEqual(result.jobs.map(job => job.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  for (let i = 1; i < result.jobs.length; i++)
    assert.ok(result.jobs[i].attempts[0].startedAt >= result.jobs[i - 1].attempts[0].finishedAt);
  assert.equal(result.totals.shipments, 1);
  assert.equal(result.totals.notifications, 1);
});

test('warehouse retry waits for backoff and applies the stock change once', () => {
  const scheduler = createScheduler();
  scheduler.receive('warehouse');
  for (let i = 0; i < 4; i++) scheduler.advance();
  let job = scheduler.snapshot().jobs[0];
  assert.equal(job.status, 'retry');
  assert.equal(job.availableAt, 6);
  scheduler.advance();
  assert.equal(scheduler.snapshot().totals.stock, 52);
  const result = complete(scheduler);
  job = result.jobs[0];
  assert.equal(job.status, 'succeeded');
  assert.deepEqual(job.attempts.map(attempt => attempt.startedAt), [1, 6]);
  assert.equal(result.totals.stock, 58);
});

test('dispatch prioritizes eligible work and keeps assignments within capacity', () => {
  const scheduler = createScheduler();
  for (const source of [...sources].reverse()) scheduler.receive(source.id);
  scheduler.advance();
  const first = scheduler.snapshot().jobs.filter(job => job.status === 'running');
  assert.deepEqual(first.map(job => [job.type, job.worker]), [
    ['refund', 'service'], ['inventory', 'inventory'], ['payment', 'orders'],
  ]);
  const result = complete(scheduler);
  assert.deepEqual(result.stats, { waiting: 0, running: 0, succeeded: 7, attention: 0 });
  assert.deepEqual(result.totals, { stock: 56, shipments: 1, refunds: 1, notifications: 1, catalogVersion: 2 });
  assert.equal(result.history.at(-1).succeeded, 7);
});

test('commands from the same source produce separate orders and outcomes', () => {
  const scheduler = createScheduler();
  scheduler.receive('storefront');
  scheduler.receive('storefront');
  for (let i = 0; i < 6; i++) scheduler.receive('support');
  const result = complete(scheduler);
  assert.equal(result.totals.shipments, 2);
  assert.equal(result.totals.refunds, 6);
  assert.equal(result.totals.notifications, 2);
  assert.equal(new Set(result.jobs.map(job => job.target)).size, 8);
});

test('white box: invalid sources and job limits leave state intact, and snapshots are isolated', () => {
  const scheduler = createScheduler();
  assert.throws(() => scheduler.receive('invalid'), /Unknown command source/);
  for (let i = 0; i < 25; i++) scheduler.receive('storefront');
  assert.throws(() => scheduler.receive('storefront'), /Reset the demo/);
  const state = scheduler.snapshot();
  assert.equal(state.jobs.length, 100);
  assert.equal(state.counts.storefront, 25);
  assert.equal(new Set(state.jobs.map(job => job.id)).size, 100);
  state.jobs[0].status = 'failed';
  assert.equal(scheduler.snapshot().jobs[0].status, 'queued');
});
