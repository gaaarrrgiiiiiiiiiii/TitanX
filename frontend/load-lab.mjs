const $ = id => document.getElementById(id);
const canvas = $('pressure');
let points = [];
const sourceNames = { storefront: 'Storefront', warehouse: 'Warehouse', support: 'Support inbox', catalog: 'Scheduled tasks' };
let state;
let acting = false;
const workerCards = new Map();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const runButtons = [...document.querySelectorAll('[data-run]')];

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function workerCard(name) {
  if (workerCards.has(name)) return workerCards.get(name);
  const card = element('li', '', 'dispatch-worker');
  const header = element('div', '', 'dispatch-worker-head');
  const status = element('span', '', 'pill');
  header.append(element('h3', name), status);
  const current = element('strong', '', 'dispatch-worker-current');
  const last = element('p', '', 'dispatch-worker-last');
  card.append(header, current, last);
  $('dispatch-workers').append(card);
  const refs = { card, status, current, last, jobId: null };
  workerCards.set(name, refs);
  return refs;
}

function dispatch(snapshot, run) {
  const waiting = run?.waiting ?? [];
  const delayed = run?.delayed.length ?? 0;
  $('dispatch-count').textContent = run
    ? `${waiting.length} ready · ${delayed} in retry backoff`
    : 'Start a run to see jobs here.';
  const ready = waiting.slice(0, 4).map(job => {
    const row = element('li', '', 'dispatch-job');
    row.append(element('strong', job.label), element('small', 'Job ' + job.id));
    return row;
  });
  if (waiting.length > ready.length) ready.push(element('li', `+${waiting.length - ready.length} more ready`, 'quiet'));
  $('dispatch-jobs').replaceChildren(...ready);

  for (const name of snapshot.workerNames) {
    const refs = workerCard(name);
    const job = run?.active.find(item => item.worker === name);
    const last = run?.events.find(event => event.worker === name && event.status === 'completed');
    const status = !snapshot.workersOnline ? 'offline' : job ? 'working' : 'idle';
    refs.card.dataset.status = status;
    refs.status.textContent = { offline: 'Offline', working: 'Processing', idle: 'Idle' }[status];
    refs.current.textContent = job ? `${job.label} · #${job.id}` : 'No active job';
    refs.last.textContent = last ? `Last finished · #${last.id} · ${sourceNames[last.source]}` : '';
    if (job && refs.jobId !== job.id && !reducedMotion.matches)
      refs.card.animate([{ transform: 'translateY(3px)', opacity: .72 }, { transform: 'translateY(0)', opacity: 1 }], { duration: 260 });
    refs.jobId = job?.id;
  }
}

function chart() {
  if (!state) return;
  const { width, height } = canvas.getBoundingClientRect();
  const scale = Math.max(1, devicePixelRatio);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  const left = 29;
  const right = width - 12;
  const top = 12;
  const bottom = height - 24;
  if (right <= left) return;
  const start = state.run?.startedAt ?? 0;
  const elapsed = Math.max(1, (points.at(-1)?.time ?? start) - start);
  const x = point => left + (right - left) * (point.time - start) / elapsed;
  const y = count => bottom - (bottom - top) * count / state.capacity;
  ctx.font = '11px system-ui';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const value = state.capacity * i / 4;
    ctx.strokeStyle = i === 4 ? '#a4772e' : '#e1e4ec';
    ctx.setLineDash(i === 4 ? [5, 4] : []);
    ctx.fillStyle = '#5b6475';
    ctx.fillText(String(value), 3, y(value));
    ctx.beginPath();
    ctx.moveTo(left, y(value));
    ctx.lineTo(right, y(value));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  if (points.length > 1) {
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, '#a8bce680');
    gradient.addColorStop(1, '#a8bce610');
    ctx.beginPath();
    ctx.moveTo(left, bottom);
    points.forEach(point => ctx.lineTo(x(point), y(point.open)));
    ctx.lineTo(right, bottom);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();
  }
  ctx.beginPath();
  ctx.strokeStyle = '#516da6';
  ctx.lineWidth = 2.5;
  points.forEach((point, index) => index ? ctx.lineTo(x(point), y(point.open)) : ctx.moveTo(x(point), y(point.open)));
  ctx.stroke();
  ctx.fillStyle = '#5b6475';
  if (points.length) ctx.fillText('0s', left, height - 8);
  ctx.textAlign = 'right';
  if (points.length) ctx.fillText(`${(elapsed / 1000).toFixed(1)}s`, right, height - 8);
}

function render(next) {
  state = next;
  const run = next.run;
  points = run?.history ?? [];
  $('capacity').textContent = run ? `${run.open} / ${next.capacity}` : '—';
  $('active').textContent = run ? `${run.active.length} / ${next.slots}` : '—';
  $('completed').textContent = run?.completed ?? '—';
  $('pending').textContent = run?.pending ?? '—';
  $('queue-detail').textContent = run ? `${run.waiting.length} ready · ${run.delayed.length} delayed` : '';
  $('deferred-detail').textContent = run ? `${run.deferred} initially deferred` : '';
  $('latency-detail').textContent = `Run p95: ${run?.p95 == null ? '—' : (run.p95 / 1000).toFixed(2) + 's'}`;

  let phase = 'Ready';
  let prompt = 'Choose a traffic preset to start a run.';
  if (!next.workersOnline) {
    phase = 'Workers offline';
    prompt = 'Redis is reachable. Start the worker process to dispatch jobs.';
  } else if (run?.error) {
    phase = 'Admission interrupted';
    prompt = run.error;
  } else if (run && !run.running) {
    phase = 'Run complete';
    prompt = `${run.completed} completed · ${run.failed} failed`;
  } else if (run?.pending) {
    phase = 'Backpressure';
    prompt = 'Deferred commands retry every two seconds as Redis frees capacity.';
  } else if (run && !run.sending) {
    phase = 'Draining';
    prompt = 'Workers are finishing the remaining jobs.';
  } else if (run) {
    phase = 'Sending commands';
    prompt = 'Ready jobs are dispatched to the next available worker.';
  }
  $('phase-title').textContent = phase;
  $('phase-message').textContent = prompt;
  $('scenario-title').textContent = run?.label || 'No traffic scenario yet';
  $('scenario-progress').textContent = run
    ? `${run.sent}/${run.total} offered · ${run.accepted} admitted to Redis`
    : 'Compare normal traffic with a flash sale.';
  runButtons.forEach(button => { button.disabled = acting || !!run?.running || !next.workersOnline; });
  $('pressure-summary').textContent = points.length
    ? `Run peak observed: ${Math.max(...points.map(point => point.open))} open jobs.`
    : 'Start a run to collect queue samples.';
  canvas.setAttribute('aria-label', run
    ? `${run.open} open jobs in this run against a Redis limit of ${next.capacity}.`
    : 'Queue pressure for the current run.');
  dispatch(next, run);
  const events = (run?.events ?? []).map(event => {
    const row = document.createElement('li');
    const time = document.createElement('time');
    time.dateTime = new Date(event.time).toISOString();
    time.textContent = new Date(event.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const body = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${event.status[0].toUpperCase() + event.status.slice(1)} · ${sourceNames[event.source] || 'Queue'}${event.id ? ' · Job ' + event.id : ''}${event.worker ? ' · ' + event.worker : ''}`;
    const description = document.createElement('p');
    description.textContent = event.message;
    body.append(title, description);
    row.append(time, body);
    return row;
  });
  if (!events.length) {
    const empty = document.createElement('li');
    empty.className = 'empty-events quiet';
    empty.textContent = 'Send a command to see queue events.';
    events.push(empty);
  }
  $('load-events').replaceChildren(...events);
  chart();
}

async function refresh() {
  try {
    const response = await fetch('/api/load/snapshot', { signal: AbortSignal.timeout(6500) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    render(data);
  } catch (error) {
    $('phase-title').textContent = 'Redis unavailable';
    $('phase-message').textContent = error.message;
    for (const id of ['capacity', 'active', 'completed', 'pending']) $(id).textContent = '—';
    for (const id of ['queue-detail', 'latency-detail', 'deferred-detail']) $(id).textContent = '';
    $('dispatch-count').textContent = 'Queue status unavailable.';
    $('dispatch-jobs').replaceChildren();
    for (const refs of workerCards.values()) {
      refs.card.dataset.status = 'offline';
      refs.status.textContent = 'Unavailable';
      refs.current.textContent = 'Assignment unavailable';
      refs.jobId = null;
    }
    $('pressure-summary').textContent = 'Queue chart paused until Redis reconnects.';
    canvas.setAttribute('aria-label', 'Last observed queue pressure. Live data unavailable.');
    runButtons.forEach(button => { button.disabled = true; });
  }
}

async function send(path) {
  if (acting) return;
  acting = true;
  try {
    const response = await fetch(path, { method: 'POST', signal: AbortSignal.timeout(6500) });
    const data = await response.json();
    const retry = response.headers.get('Retry-After');
    $('load-feedback').textContent = response.ok ? `HTTP ${response.status} · ${data.status}`
      : `HTTP ${response.status} · ${data.error}${retry ? ' Retry after ' + retry + ' seconds.' : ''}`;
  } catch (error) {
    $('load-feedback').textContent = error.message;
  } finally {
    acting = false;
    await refresh();
  }
}

runButtons.forEach(button => {
  button.addEventListener('click', () => send('/api/load/scenario?preset=' + button.dataset.run));
});
new ResizeObserver(chart).observe(canvas);
async function poll() {
  await refresh();
  setTimeout(poll, 320);
}
void poll();
