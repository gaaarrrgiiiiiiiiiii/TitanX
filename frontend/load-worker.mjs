import { Worker } from 'bullmq';
import Redis from 'ioredis';
import { setTimeout as wait } from 'node:timers/promises';
import { connection, createQueue, key, prefix, queueName, recordEvent, slots, sources, workerNames } from './load-queue.mjs';

const { queue, client: setupClient } = createQueue();
queue.on('error', error => console.error('TitanX worker queue:', error.message));
await queue.waitUntilReady();
await queue.setGlobalConcurrency(slots);
await queue.close();
await setupClient.quit();

const client = new Redis(connection(true));
async function perform(job) {
  const source = sources[job.name];
  if (!source) throw new Error('Unknown synthetic job type.');
  await wait(source.duration);
  if (job.name === 'warehouse' && job.attemptsMade === 0)
    throw new Error('Simulated warehouse timeout.');
  return { result: source.label + ' completed.' };
}

async function log(worker, job, status, message, counters) {
  try {
    await recordEvent(client, { status, source: job.name, id: job.id, worker, runId: job.data.runId, message }, counters);
  } catch (error) {
    console.error('TitanX worker telemetry:', error.message);
  }
}

const workers = workerNames.map(name => {
  const worker = new Worker(queueName, perform, { prefix, connection: client, concurrency: 1, name });
  worker.on('error', error => console.error(name + ':', error.message));
  worker.on('active', job => void log(name, job, 'running', `Picked up attempt ${job.attemptsMade + 1}.`));
  worker.on('completed', (job, result) => void log(name, job, 'completed', result.result, ['completed']));
  worker.on('failed', (job, error) => {
    if (!job) return;
    const retry = job.attemptsMade < (job.opts.attempts || 1);
    void log(name, job, retry ? 'retry' : 'failed', error.message, [retry ? 'retried' : 'failed']);
  });
  return worker;
});

async function heartbeat() {
  try { await client.set(key('workers-online'), '1', 'EX', 7); }
  catch (error) { console.error('TitanX worker heartbeat:', error.message); }
}

await Promise.all(workers.map(worker => worker.waitUntilReady()));
await heartbeat();
const keepAlive = setInterval(heartbeat, 2500);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    clearInterval(keepAlive);
    await Promise.all(workers.map(worker => worker.close()));
    await client.quit();
  });
}
console.log(`TitanX workers connected to Redis. ${slots} workers with one slot each.`);
