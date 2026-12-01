import { createScheduler, sources } from './scheduler.mjs';

const $ = id => document.getElementById(id);
const statuses = {
  queued: 'Queued', blocked: 'Blocked', running: 'Running', retry: 'Retry scheduled',
  succeeded: 'Completed', failed: 'Failed', skipped: 'Skipped', idle: 'Idle',
};
const ranks = { queued: 0, retry: 1, blocked: 2 };
const chart = $('chart');
const play = $('play');
const svgNS = 'http://www.w3.org/2000/svg';
let scheduler;
let current;
let timer;
const sourceLabels = new Map(sources.map(source => [source.id, source.label]));
const sourceCounters = new Map();

function make(tag, content = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = content;
  if (className) element.className = className;
  return element;
}

function makeIcon(name) {
  const icon = document.createElementNS(svgNS, 'svg');
  icon.setAttribute('class', 'icon');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  const use = document.createElementNS(svgNS, 'use');
  use.setAttribute('href', '/lucide.svg#' + name);
  icon.append(use);
  return icon;
}

function updatePlayback(playing) {
  play.querySelector('span').textContent = playing ? 'Pause' : 'Run scenario';
  play.querySelector('use').setAttribute('href', playing ? '/lucide.svg#pause' : '/lucide.svg#play');
}

function createBadge(status) {
  return make('span', statuses[status], 'pill ' + status);
}

function detail(title, description) {
  const element = document.createElement('div');
  element.append(make('strong', title), make('span', description, 'quiet'));
  return element;
}

function draw() {
  if (!current) return;
  const bounds = chart.getBoundingClientRect();
  const scale = Math.max(1, devicePixelRatio);
  chart.width = Math.round(bounds.width * scale);
  chart.height = Math.round(bounds.height * scale);
  const ctx = chart.getContext('2d');
  ctx.scale(scale, scale);
  const points = current.history;
  const height = bounds.height - 35;
  const width = bounds.width - 44;
  if (width <= 0) return;
  const highest = Math.max(2, ...points.flatMap(point => [point.waiting, point.running, point.succeeded]));
  const step = Math.max(1, Math.ceil(highest / 4));
  const top = step * 4;
  const start = points[0].time;
  const end = Math.max(start + 1, points.at(-1).time);
  const x = time => 30 + width * (time - start) / (end - start);
  const y = count => 11 + height * (1 - count / top);
  ctx.font = '11px system-ui';
  ctx.textBaseline = 'middle';
  for (let value = 0; value <= top; value += step) {
    ctx.fillStyle = '#5b6475';
    ctx.fillText(String(value), 3, y(value));
    ctx.strokeStyle = '#e1e4ec';
    ctx.beginPath();
    ctx.moveTo(30, y(value));
    ctx.lineTo(30 + width, y(value));
    ctx.stroke();
  }
  ctx.fillText(`${start}s`, 30, bounds.height - 8);
  ctx.textAlign = 'right';
  if (points.length > 1) ctx.fillText(`${points.at(-1).time}s`, 30 + width, bounds.height - 8);
  for (const [field, color] of [['waiting', '#516da6'], ['running', '#a4772e'], ['succeeded', '#397765']]) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x(start), y(points[0][field]));
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(x(points[i].time), y(points[i - 1][field]));
      ctx.lineTo(x(points[i].time), y(points[i][field]));
    }
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x(points.at(-1).time), y(points.at(-1)[field]), 2.4, 0, Math.PI * 2);
    ctx.fill();
  }
}

function render() {
  current = scheduler.snapshot();
  const { clock, jobs, workers, counts, totals, stats } = current;
  const byId = new Map(jobs.map(job => [job.id, job]));
  $('clock').textContent = `${clock}s`;
  for (const field of ['waiting', 'running', 'succeeded', 'attention']) $(field).textContent = stats[field];
  for (const [id, counter] of sourceCounters) counter.textContent = counts[id];
  const waiting = jobs.filter(job => Object.hasOwn(ranks, job.status))
    .sort((a, b) => ranks[a.status] - ranks[b.status] || a.priority - b.priority || a.createdAt - b.createdAt);
  $('queue').replaceChildren(...(waiting.length ? waiting.map(job => {
    const element = make('li', '', 'job');
    let explanation = `Priority ${job.priority} · ${sourceLabels.get(job.source)}`;
    if (job.status === 'blocked') {
      const pending = job.dependsOn.map(id => byId.get(id)).filter(item => item.status !== 'succeeded');
      explanation = 'Depends on ' + pending.map(item => item.label).join(', ');
    } else if (job.status === 'retry') {
      explanation = `Next attempt at ${job.availableAt}s · ${job.target}`;
    }
    element.append(detail(`${job.label} · ${job.target}`, explanation), createBadge(job.status));
    return element;
  }) : [make('li', 'Queue is clear.', 'quiet')]));
  $('workers').replaceChildren(...workers.map(worker => {
    const running = jobs.find(job => job.worker === worker.id && job.status === 'running');
    const text = running ? `${running.label} · ${running.target} · attempt ${running.attempt}` :
      worker.capabilities.map(capability => capability[0].toUpperCase() + capability.slice(1)).join(' · ');
    const element = make('li', '', 'worker');
    element.append(detail(worker.label, text), createBadge(running ? 'running' : 'idle'));
    return element;
  }));
  $('activity').replaceChildren(...current.events.slice(-60).reverse().map(event => {
    const element = document.createElement('li');
    const timestamp = make('time', `${event.time}s`);
    timestamp.dateTime = `PT${event.time}S`;
    const title = `${event.label} · ${event.target} · ${statuses[event.status]}`;
    const description = `${event.message} ${sourceLabels.get(event.source)} · ${event.command}`;
    element.append(timestamp, detail(title, description));
    return element;
  }));
  const outcomeLabels = { stock: 'Units in stock', shipments: 'Shipments', refunds: 'Refunds',
    notifications: 'Emails sent', catalogVersion: 'Catalog version' };
  $('outcomes').replaceChildren(...Object.entries(outcomeLabels).map(([field, label]) => {
    const element = document.createElement('div');
    element.append(make('dt', label), make('dd', totals[field]));
    return element;
  }));
  chart.setAttribute('aria-label', `At ${clock} seconds, ${stats.waiting} waiting, ${stats.running} running, and ${stats.succeeded} completed.`);
  const hasWork = stats.waiting + stats.running > 0;
  $('play').disabled = !hasWork;
  $('step').disabled = !hasWork;
  draw();
}

function pause() {
  clearInterval(timer);
  timer = undefined;
  updatePlayback(false);
}

function step() {
  const more = scheduler.advance();
  if (!more) pause();
  render();
}

function reset() {
  pause();
  scheduler = createScheduler();
  for (const source of sources) scheduler.receive(source.id);
  $('feedback').textContent = '';
  scheduler.advance();
  render();
}

for (const source of sources) {
  const button = make('button', '', 'source');
  button.type = 'button';
  button.setAttribute('aria-label', `Send command from ${source.label}`);
  const icon = make('span', '', `source-icon tone-${source.tone}`);
  icon.append(makeIcon(source.icon));
  const text = document.createElement('span');
  text.append(make('strong', source.label), make('span', source.description, 'source-desc'));
  const count = make('span', '0', 'source-count');
  sourceCounters.set(source.id, count);
  button.append(icon, text, count);
  button.addEventListener('click', () => {
    try {
      scheduler.receive(source.id);
      $('feedback').textContent = `Command received from ${source.label}.`;
      render();
    } catch (error) {
      $('feedback').textContent = error.message;
    }
  });
  $('sources').append(button);
}

$('play').addEventListener('click', () => {
  if (timer !== undefined) { pause(); return; }
  updatePlayback(true);
  timer = setInterval(step, 800);
});
$('step').addEventListener('click', () => { pause(); step(); });
$('reset').addEventListener('click', reset);
new ResizeObserver(draw).observe(chart);
reset();
