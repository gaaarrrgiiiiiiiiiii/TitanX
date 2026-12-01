export const sources = [
  { id: 'storefront', label: 'Storefront', description: 'Checkout webhook', icon: 'store', tone: 'blue' },
  { id: 'warehouse', label: 'Warehouse', description: 'Inventory webhook', icon: 'package', tone: 'mint' },
  { id: 'support', label: 'Support inbox', description: 'Refund request', icon: 'inbox', tone: 'amber' },
  { id: 'timer', label: 'Scheduled tasks', description: 'Catalog refresh', icon: 'calendar-clock', tone: 'violet' },
];

const workers = [
  { id: 'orders', label: 'Order agent', capabilities: ['payment', 'reserve', 'ship', 'notify'] },
  { id: 'inventory', label: 'Inventory agent', capabilities: ['inventory', 'reserve', 'catalog'] },
  { id: 'service', label: 'Support agent', capabilities: ['refund', 'notify'] },
];

const definitions = {
  payment: { label: 'Verify payment', priority: 1, duration: 2 },
  reserve: { label: 'Reserve stock', priority: 1, duration: 2 },
  ship: { label: 'Create shipment', priority: 1, duration: 3 },
  notify: { label: 'Send confirmation', priority: 2, duration: 1 },
  inventory: { label: 'Sync stock levels', priority: 2, duration: 3, maxAttempts: 3 },
  refund: { label: 'Issue refund', priority: 1, duration: 2 },
  catalog: { label: 'Refresh catalog', priority: 3, duration: 4 },
};

const waiting = status => status === 'queued' || status === 'blocked' || status === 'retry';
const settled = status => ['succeeded', 'failed', 'skipped'].includes(status);

export function createScheduler() {
  let clock = 0;
  let nextCommand = 0;
  const jobs = [];
  const byId = new Map();
  const events = [];
  const orders = new Map();
  const totals = { stock: 52, shipments: 0, refunds: 0, notifications: 0, catalogVersion: 1 };
  const counts = Object.fromEntries(sources.map(source => [source.id, 0]));
  const history = [];
  const sourceById = new Map(sources.map(source => [source.id, source]));

  function log(job, status, message) {
    events.push({ time: clock, jobId: job.id, label: job.label, status, message,
      source: job.source, target: job.target, command: job.command });
  }

  function add(source, command, type, target, dependsOn = []) {
    const job = {
      ...definitions[type], id: `JB-${String(jobs.length + 1).padStart(3, '0')}`,
      type, source, command, target, dependsOn, createdAt: clock,
      status: dependsOn.length ? 'blocked' : 'queued', attempt: 0,
      worker: null, attempts: [], availableAt: clock, finishAt: null, result: '',
    };
    jobs.push(job);
    byId.set(job.id, job);
    log(job, job.status, dependsOn.length ? 'Waiting for an upstream job.' : 'Added to the queue.');
    return job.id;
  }

  function receive(source) {
    if (!sourceById.has(source)) throw new RangeError('Unknown command source.');
    if (jobs.length + (source === 'storefront' ? 4 : 1) > 100)
      throw new RangeError('Reset the demo before sending more commands.');
    const command = `CMD-${String(++nextCommand).padStart(3, '0')}`;
    counts[source]++;
    if (source === 'storefront') {
      const target = `ORD-${1041 + counts[source]}`;
      orders.set(target, { paid: false, reserved: false, shipped: false, refunded: false });
      const payment = add(source, command, 'payment', target);
      const reserve = add(source, command, 'reserve', target, [payment]);
      const shipment = add(source, command, 'ship', target, [reserve]);
      add(source, command, 'notify', target, [shipment]);
    } else if (source === 'warehouse') {
      add(source, command, 'inventory', 'SKU-204');
    } else if (source === 'support') {
      const target = `ORD-${8999 + counts[source]}`;
      orders.set(target, { paid: true, reserved: true, shipped: true, refunded: false });
      add(source, command, 'refund', target);
    } else {
      add(source, command, 'catalog', 'Store catalog');
    }
    saveHistory();
  }

  function execute(job) {
    const order = orders.get(job.target);
    switch (job.type) {
      case 'payment':
        order.paid = true;
        return 'Payment verified.';
      case 'reserve':
        if (!order.paid || totals.stock < 2) throw new Error('Insufficient stock.');
        totals.stock -= 2;
        order.reserved = true;
        return 'Reserved 2 units.';
      case 'ship':
        if (!order.reserved) throw new Error('Inventory reservation missing.');
        order.shipped = true;
        totals.shipments++;
        return `Shipment SHP-${2000 + totals.shipments} created.`;
      case 'notify':
        if (!order.shipped) throw new Error('Shipment missing.');
        totals.notifications++;
        return 'Shipment confirmation sent.';
      case 'inventory':
        if (job.attempt === 1) return null;
        totals.stock += 6;
        return 'Warehouse stock updated by 6 units.';
      case 'refund':
        if (!order.paid || order.refunded) throw new Error('Order cannot be refunded.');
        order.refunded = true;
        totals.refunds++;
        return 'Refund recorded for $49.00.';
      case 'catalog':
        totals.catalogVersion++;
        return `Catalog version ${totals.catalogVersion} published.`;
    }
  }

  function finish(job) {
    let result;
    let error;
    try {
      result = execute(job);
      if (result === null) error = 'Warehouse endpoint timed out.';
    } catch (failure) {
      error = failure.message;
    }
    const attempt = job.attempts.at(-1);
    attempt.finishedAt = clock;
    job.finishAt = null;
    if (!error) {
      job.status = 'succeeded';
      job.result = result;
    } else if (result === null && job.attempt < job.maxAttempts) {
      job.status = 'retry';
      job.availableAt = clock + 2 ** job.attempt;
      job.result = `${error} Retries at ${job.availableAt}s.`;
    } else {
      job.status = 'failed';
      job.result = error;
    }
    attempt.status = job.status;
    log(job, job.status, job.result);
  }

  function advance() {
    if (!jobs.some(job => !settled(job.status))) return false;
    clock++;
    for (const job of jobs) {
      if (job.status === 'running' && job.finishAt <= clock) finish(job);
      if (job.status !== 'blocked') continue;
      const predecessors = job.dependsOn.map(id => byId.get(id));
      if (predecessors.some(item => item.status === 'failed' || item.status === 'skipped')) {
        job.status = 'skipped';
        job.result = 'Upstream job failed.';
        log(job, job.status, job.result);
      } else if (predecessors.every(item => item.status === 'succeeded')) {
        job.status = 'queued';
        log(job, job.status, 'Dependencies complete. Ready for an agent.');
      }
    }
    const ready = jobs.filter(job => (job.status === 'queued' || job.status === 'retry') && job.availableAt <= clock);
    ready.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    // Assign each runnable job to an eligible idle agent in queue order.
    const idle = workers.filter(worker => !jobs.some(job => job.status === 'running' && job.worker === worker.id));
    for (const job of ready) {
      const index = idle.findIndex(worker => worker.capabilities.includes(job.type));
      if (index < 0) continue;
      const [worker] = idle.splice(index, 1);
      job.attempt++;
      job.status = 'running';
      job.worker = worker.id;
      job.finishAt = clock + job.duration;
      job.attempts.push({ worker: worker.id, startedAt: clock, status: 'running' });
      log(job, job.status, `${worker.label} started attempt ${job.attempt}.`);
    }
    saveHistory();
    return jobs.some(job => !settled(job.status));
  }

  function counters() {
    return {
      waiting: jobs.filter(job => waiting(job.status)).length,
      running: jobs.filter(job => job.status === 'running').length,
      succeeded: jobs.filter(job => job.status === 'succeeded').length,
      attention: jobs.filter(job => job.status === 'retry' || job.status === 'failed' || job.status === 'skipped').length,
    };
  }

  function saveHistory() {
    const point = { time: clock, ...counters() };
    if (history.at(-1)?.time === clock) history[history.length - 1] = point;
    else history.push(point);
    if (history.length > 80) history.shift();
  }

  function snapshot() {
    return structuredClone({ clock, jobs, workers, events, totals, counts, history, stats: counters() });
  }

  saveHistory();
  return { receive, advance, snapshot };
}
