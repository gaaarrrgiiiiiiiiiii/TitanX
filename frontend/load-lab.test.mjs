import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const redisUrl = process.env.TITANX_REDIS_URL;
const port = Number(process.env.TITANX_TEST_PORT || 4181);
const url = `http://127.0.0.1:${port}`;

async function until(check, description, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await wait(120);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('real Redis retries deferred flash-sale commands and drains all admitted work', {
  skip: !redisUrl, timeout: 135_000,
}, async t => {
  const env = { ...process.env, TITANX_DASHBOARD_HOST: '127.0.0.1', TITANX_DASHBOARD_PORT: String(port),
    TITANX_QUEUE_PREFIX: `titanx-test-${randomUUID()}` };
  const children = ['server.mjs', 'load-worker.mjs'].map(file =>
    spawn(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], {
      env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    }));
  let errors = '';
  for (const child of children) child.stderr.on('data', data => { errors += data; });
  t.after(() => { for (const child of children) child.kill(); if (errors) t.diagnostic(errors.trim()); });
  async function request(path, method = 'GET') {
    return fetch(url + path, { method, signal: AbortSignal.timeout(4000) });
  }
  async function snapshot() {
    const response = await request('/api/load/snapshot');
    assert.equal(response.status, 200);
    return response.json();
  }
  await until(async () => {
    try { return (await snapshot()).workersOnline; } catch { return false; }
  }, 'Redis readiness');

  assert.equal((await request('/api/load/scenario?preset=missing', 'POST')).status, 400);
  assert.equal((await request('/api/load/command?source=missing', 'POST')).status, 400);
  assert.equal((await request('/api/load/scenario?preset=normal')).status, 405);
  const crossSite = await fetch(url + '/api/load/scenario?preset=normal', {
    method: 'POST', headers: { Origin: 'https://client.example' }, signal: AbortSignal.timeout(4000),
  });
  assert.equal(crossSite.status, 403);
  assert.equal((await snapshot()).run, null);
  assert.equal((await request('/api/load/scenario?preset=normal', 'POST')).status, 202);
  const normal = await until(async () => {
    const data = await snapshot();
    return data.scenario?.sent === 12 && data.completed === 12 && data.open === 0 && data;
  }, 'normal traffic to drain');
  assert.equal(normal.run.completed, 12);
  assert.equal(normal.run.failed, 0);
  assert.equal(normal.run.running, false);
  assert.equal(normal.run.history.at(-1).open, 0);
  assert.equal(normal.scenario.deferred, 0);
  assert.equal(normal.scenario.pending, 0);
  assert.ok(normal.events.some(event => event.status === 'retry' && event.source === 'warehouse'));
  assert.equal((await request('/api/load/scenario?preset=burst', 'POST')).status, 202);
  let peak = 0;
  let rejectedResponse;
  let manualAccepted = 0;
  let sawPending = false;
  let sawFourWorkers = false;
  let checkedOverlap = false;
  const pickups = new Map();
  const burst = await until(async () => {
    const data = await snapshot();
    peak = Math.max(peak, data.open);
    if (data.scenario?.pending > 0) sawPending = true;
    if (data.run) {
      assert.notEqual(data.run.id, normal.run.id);
      const names = data.run.active.map(job => job.worker);
      assert.equal(new Set(names).size, names.length);
      assert.ok(names.every(name => data.workerNames.includes(name)));
      if (names.length === 4) sawFourWorkers = true;
      for (const event of data.run.events) {
        assert.equal(event.runId, data.run.id);
        if (event.status === 'running') {
          const jobs = pickups.get(event.worker) ?? new Set();
          jobs.add(event.id);
          pickups.set(event.worker, jobs);
        }
      }
      if (!checkedOverlap && !data.run.sending && data.run.open > 0) {
        checkedOverlap = true;
        assert.equal((await request('/api/load/scenario?preset=single', 'POST')).status, 409);
      }
    }
    if (data.scenario)
      assert.equal(data.scenario.accepted + data.scenario.pending, data.scenario.sent);
    assert.ok(data.open <= data.capacity, 'Admission exceeded capacity.');
    assert.ok(data.active <= data.slots, 'Worker pool exceeded capacity.');
    if (data.open === data.capacity && !rejectedResponse) {
      const manual = await request('/api/load/command?source=storefront', 'POST');
      if (manual.status === 429) rejectedResponse = manual;
      else {
        assert.equal(manual.status, 202);
        manualAccepted++;
      }
    }
    assert.ok(!data.scenario?.error, data.scenario?.error);
    return data.scenario?.accepted === 160 && !data.scenario.sending &&
      data.open === 0 && data.completed === 172 + manualAccepted && data;
  }, 'flash-sale traffic to drain', 100_000);
  assert.ok(rejectedResponse, 'The full queue did not emit HTTP 429.');
  assert.equal(rejectedResponse.headers.get('Retry-After'), '2');
  assert.ok(sawPending);
  assert.ok(sawFourWorkers);
  assert.ok(checkedOverlap);
  assert.equal(pickups.size, 4);
  assert.ok([...pickups.values()].every(jobs => jobs.size > 1));
  assert.equal(burst.run.completed, 160);
  assert.equal(burst.run.failed, 0);
  assert.equal(burst.run.open, 0);
  assert.ok(burst.run.p95 > normal.run.p95);
  assert.ok(burst.run.history.every(point => point.time >= burst.run.startedAt));
  assert.equal((await request('/api/load/scenario?preset=single', 'POST')).status, 202);
  const single = await until(async () => {
    const data = await snapshot();
    return data.run?.name === 'single' && data.run.completed === 1 && data;
  }, 'single command run');
  assert.notEqual(single.run.id, burst.run.id);
  assert.equal(single.run.failed, 0);
  assert.ok(single.run.events.every(event => event.runId === single.run.id));
  assert.ok(single.run.p95 < burst.run.p95);
  assert.ok(burst.scenario.deferred > 0);
  assert.equal(burst.scenario.pending, 0);
  assert.equal(burst.httpRejected, 1);
  assert.equal(burst.accepted, burst.completed);
  assert.equal(burst.offered, burst.completed + 1);
  assert.equal(peak, burst.capacity);
  assert.ok(burst.p95 > normal.p95);
  t.diagnostic(JSON.stringify({
    normal: { accepted: normal.scenario.accepted, deferred: normal.scenario.deferred, p95Ms: normal.run.p95 },
    burst: { accepted: burst.scenario.accepted, deferred: burst.scenario.deferred, p95Ms: burst.run.p95, peak },
  }));
});
