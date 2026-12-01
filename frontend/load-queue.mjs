import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { setTimeout as wait } from 'node:timers/promises';

export const queueName = 'store-jobs';
export const prefix = process.env.TITANX_QUEUE_PREFIX || 'titanx-load';
export const capacity = 48;
export const workerNames = ['Worker 1', 'Worker 2', 'Worker 3', 'Worker 4'];
export const slots = workerNames.length;
export const retryAfterSeconds = 2;
const scenarioRetryWindowMs = 120_000;
export const sources = {
  storefront: { label: 'Fulfill checkout', duration: 750, priority: 1 },
  warehouse: { label: 'Sync inventory', duration: 1050, priority: 2 },
  support: { label: 'Process refund', duration: 650, priority: 1 },
  catalog: { label: 'Refresh catalog', duration: 1250, priority: 3 },
};
export const presets = {
  single: { label: 'Single command', count: 1, batch: 1, interval: 0 },
  normal: { label: 'Normal traffic', count: 12, batch: 2, interval: 850 },
  burst: { label: 'Flash sale', count: 160, batch: 16, interval: 230 },
};
export const key = suffix => `${prefix}:lab:${suffix}`;

export function connection(worker = false) {
  const url = new URL(process.env.TITANX_REDIS_URL ?? 'redis://127.0.0.1:56380');
  if (!['redis:', 'rediss:'].includes(url.protocol)) throw new TypeError('Expected a Redis URL.');
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: Number(url.pathname.slice(1) || 0),
    tls: url.protocol === 'rediss:' ? {} : undefined,
    connectTimeout: 1800, maxRetriesPerRequest: worker ? null : 1,
    enableOfflineQueue: worker,
  };
}

export function createQueue() {
  const client = new Redis(connection());
  return { queue: new Queue(queueName, { connection: client, prefix }), client };
}

export async function recordEvent(client, event, counters = []) {
  const payload = JSON.stringify({ ...event, time: Date.now() });
  const batch = client.multi()
    .lpush(key('events'), payload)
    .ltrim(key('events'), 0, 74);
  if (event.runId) {
    const runEvents = key('events:' + event.runId);
    batch.lpush(runEvents, payload)
      .ltrim(runEvents, 0, 59).expire(runEvents, 86400);
  }
  for (const name of counters) batch.hincrby(key('counters'), name, 1);
  const result = await batch.exec();
  for (const [failure] of result ?? []) if (failure) throw failure;
}

const openStates = ['wait', 'prioritized', 'active', 'delayed', 'paused', 'waiting-children'];
const scenarioSummary = ({ jobs, samples, ...summary }) => summary;
const sum = (counts, names) => names.reduce((total, name) => total + (counts[name] || 0), 0);

export function createLoadLab() {
  const { queue, client } = createQueue();
  // A single ingress process serializes admission. BullMQ owns transitions after admission.
  let tail = Promise.resolve();
  let scenario = null;
  queue.on('error', error => console.error('TitanX queue:', error.message));

  async function attempt(source, admission, runId) {
    const info = sources[source];
    await queue.waitUntilReady();
    const open = sum(await queue.getJobCounts(...openStates), openStates);
    if (open >= capacity) {
      if (admission === 'manual')
        await recordEvent(client, { status: 'rejected', source, message: 'Queue at capacity. HTTP 429.' }, ['offered', 'httpRejected']);
      if (admission === 'initial')
        await recordEvent(client, { status: 'deferred', source, runId, message: 'Queue full. The traffic generator will retry.' }, ['offered']);
      return false;
    }
    const job = await queue.add(source, { runId }, {
      priority: info.priority, attempts: 3, backoff: { type: 'exponential', delay: 800 },
      removeOnComplete: { count: 500, age: 86400 }, removeOnFail: { count: 500, age: 86400 },
    });
    const counters = admission === 'retry' ? ['accepted'] : ['offered', 'accepted'];
    await recordEvent(client, { status: 'accepted', source, runId, id: job.id, message: info.label }, counters);
    return job.id;
  }

  function submit(source, admission = 'manual', runId) {
    const pending = tail.then(() => attempt(source, admission, runId));
    tail = pending.catch(() => {});
    return pending;
  }

  async function run(name) {
    const previous = scenario;
    if (previous?.sending || (previous && (await readRun(previous)).open > 0) || scenario !== previous)
      return false;
    const preset = presets[name];
    scenario = { id: randomUUID(), name, label: preset.label, startedAt: Date.now(),
      sending: true, sent: 0, total: preset.count, deferred: 0, pending: 0, accepted: 0, jobs: [], samples: [] };
    const active = scenario;
    const deferred = [];
    (async () => {
      try {
        const mix = Object.keys(sources);
        while (active.sent < preset.count) {
          const batch = Math.min(preset.batch, preset.count - active.sent);
          for (let i = 0; i < batch; i++) {
            const source = mix[active.sent % mix.length];
            const accepted = await submit(source, 'initial', active.id);
            active.sent++;
            if (accepted) {
              active.jobs.push(accepted);
              active.accepted++;
            } else {
              deferred.push(source);
              active.deferred++;
              active.pending++;
            }
          }
          if (active.sent < preset.count) await wait(preset.interval);
        }
        const deadline = Date.now() + scenarioRetryWindowMs;
        while (deferred.length && Date.now() < deadline) {
          await wait(retryAfterSeconds * 1000);
          while (deferred.length) {
            const accepted = await submit(deferred[0], 'retry', active.id);
            if (!accepted) break;
            active.jobs.push(accepted);
            deferred.shift();
            active.pending--;
            active.accepted++;
          }
        }
        if (active.pending) active.error = 'Admission retry window expired.';
      } catch (error) {
        console.error('TitanX scenario:', error.message);
        active.error = 'The broker became unavailable during the scenario.';
      } finally { active.sending = false; }
    })();
    return true;
  }

  async function readRun(current) {
    const { jobs: ids, samples, ...summary } = current;
    const batch = client.multi()
      .lrange(queue.toKey('active'), 0, -1)
      .zrange(queue.toKey('prioritized'), 0, -1)
      .lrange(queue.toKey('wait'), 0, -1)
      .zrange(queue.toKey('delayed'), 0, -1)
      .lrange(key('events:' + summary.id), 0, 49);
    for (const id of ids)
      batch.hmget(queue.toKey(id), 'name', 'timestamp', 'processedOn', 'pb', 'finishedOn', 'returnvalue');
    const results = await batch.exec();
    for (const [failure] of results) if (failure) throw failure;
    const [activeIds, priorityIds, waitingIds, delayedIds, eventRows, ...jobRows] = results.map(([, value]) => value);
    const jobs = new Map();
    const durations = [];
    let failed = 0;
    for (const [index, row] of jobRows.entries()) {
      const [source, timestamp, startedAt, worker, finishedAt, result] = row;
      const id = ids[index];
      if (!finishedAt) {
        jobs.set(id, { id, source, label: sources[source]?.label || source, startedAt: Number(startedAt || 0), worker });
      } else {
        if (result === null) failed++;
        else durations.push(Number(finishedAt) - Number(timestamp));
      }
    }
    durations.sort((a, b) => a - b);
    const inRun = ids => ids.filter(id => jobs.has(id)).map(id => jobs.get(id));
    // BullMQ takes the tail of the waiting list first, then considers priority scores.
    const waiting = inRun([...waitingIds.reverse(), ...priorityIds]);
    const active = inRun(activeIds);
    const delayed = inRun(delayedIds);
    const open = jobs.size;
    return {
      ...summary, waiting, active, delayed, open, failed, completed: durations.length,
      p95: durations.length ? durations[Math.ceil(durations.length * .95) - 1] : null,
      running: summary.sending || open > 0,
      events: eventRows.map(row => JSON.parse(row)),
    };
  }

  async function snapshot() {
    await queue.waitUntilReady();
    const current = scenario && { ...scenario, jobs: [...scenario.jobs] };
    const [counts, totals, events, completed, runView, workersOnline] = await Promise.all([
      queue.getJobCounts(...openStates, 'completed', 'failed'),
      client.hgetall(key('counters')), client.lrange(key('events'), 0, 24),
      queue.getJobs(['completed'], 0, 79, false),
      current && readRun(current), client.exists(key('workers-online')),
    ]);
    const durations = completed.filter(job => job.finishedOn).map(job => job.finishedOn - job.timestamp)
      .sort((a, b) => a - b);
    const now = Date.now();
    if (runView) {
      const samples = current.samples;
      const last = samples.at(-1);
      if (!last || (runView.running && now - last.time >= 300) || (!runView.running && last.running)) {
        samples.push({ open: runView.open, time: now, running: runView.running });
        if (samples.length > 450) samples.shift();
      }
      runView.history = samples;
    }
    return {
      capacity, slots, timestamp: now, workerNames, workersOnline: !!workersOnline,
      scenario: current && scenarioSummary(current), run: runView,
      open: sum(counts, openStates), waiting: sum(counts, ['wait', 'prioritized', 'paused', 'waiting-children']),
      active: counts.active, delayed: counts.delayed, failed: counts.failed,
      offered: Number(totals.offered || 0), accepted: Number(totals.accepted || 0),
      httpRejected: Number(totals.httpRejected || 0), completed: Number(totals.completed || 0),
      p95: durations.length ? durations[Math.ceil(durations.length * .95) - 1] : null,
      events: events.map(event => JSON.parse(event)),
    };
  }

  return { submit, run, snapshot };
}
