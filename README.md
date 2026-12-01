# TitanX Job Scheduler

TitanX shows how an e-commerce system schedules work when requests arrive faster than workers can handle them. The dashboard lets you step through job dependencies, then run the same kinds of commands through Redis and watch four workers pick up jobs in real time.

| View | What you can demonstrate |
| --- | --- |
| **Job flow** | Step through a deterministic checkout, see why jobs wait for prerequisites, and watch eligible agents pick them up. |
| **Redis load lab** | Compare normal traffic with a flash-sale burst. Follow the queue, individual worker assignments, retry backoff, and per-run latency. |

The store events and job effects are synthetic. BullMQ, Redis admission, job dispatch, worker concurrency, and retry scheduling are live in the load lab.

## Screenshots

### Job flow

![TitanX Job flow dashboard showing queue metrics, command sources, agent assignments, and job activity](docs/screenshots/job-flow.png)

### Live Redis dispatch

![TitanX during a flash sale with 42 ready jobs and four workers processing four distinct jobs](docs/screenshots/redis-live-dispatch.png)

<details>
<summary>Mobile layout</summary>

<img src="docs/screenshots/mobile-job-flow.png" alt="TitanX Job flow dashboard on a mobile screen" width="390">

</details>

## Quick start

Use Node.js 22 or later. From the repository root, start the browser simulation with:

~~~bash
node frontend/server.mjs
~~~

Open [Job flow](http://localhost:4173/). **Step** advances one tick. **Run scenario** advances automatically. **Reset** restores the starting state. To add work, select a source.

| Source | Scheduled work |
| --- | --- |
| Storefront checkout | Verify payment → reserve stock → create shipment → send confirmation |
| Warehouse webhook | Sync inventory. The first attempt times out and the job retries after a delay. |
| Support inbox | Record a refund for a fulfilled order. |
| Scheduled task | Refresh the store catalog. |

### Start the full Redis lab

With Docker and Compose:

~~~bash
docker compose -f infra/scheduler-compose.yml up --build
~~~

Open [Redis load lab](http://localhost:4173/load-lab). Compose starts Redis, the dashboard API, and the worker process. It binds the dashboard to loopback, keeps Redis on the internal network, and uses a Redis volume with append-only persistence.

You can also connect a local Redis instance manually. Install dependencies with:

~~~bash
npm ci --prefix frontend
~~~

Set the same Redis URL in two terminals. In the first terminal run the dashboard:

~~~bash
export TITANX_REDIS_URL=redis://127.0.0.1:6379
node frontend/server.mjs
~~~

In the second terminal run the workers:

~~~bash
export TITANX_REDIS_URL=redis://127.0.0.1:6379
node frontend/load-worker.mjs
~~~

In PowerShell, replace each export line with:

~~~powershell
$env:TITANX_REDIS_URL = 'redis://127.0.0.1:6379'
~~~

## How scheduling works

~~~mermaid
flowchart LR
  A[Traffic preset] --> B[Node HTTP API]
  B --> C{Admission below 48 open jobs?}
  C -->|Yes| D[(Redis / BullMQ)]
  C -->|Preset deferred| E[Generator waits two seconds]
  E --> B
  C -->|Single API command deferred| F[HTTP 429 with Retry-After]
  D --> W1[Worker 1]
  D --> W2[Worker 2]
  D --> W3[Worker 3]
  D --> W4[Worker 4]
  W1 --> H[Per-run metrics and events]
  W2 --> H
  W3 --> H
  W4 --> H
~~~

The browser simulation assigns eligible jobs by priority and arrival order once their prerequisites succeed. The Redis load lab uses a separate execution path. A Node.js process runs four named BullMQ workers, each with concurrency one. The queue also enforces a global limit of four active workers. When a worker finishes an attempt, it can pull the next eligible job.

The lab caps the combined number of ready, active, delayed, and other unfinished jobs at 48. When the cap is reached, the preset generator holds deferred commands in API memory and retries every two seconds for up to two minutes after the initial burst. Direct API submissions at capacity receive **HTTP 429** with **Retry-After: 2**. A synthetic warehouse timeout also exercises job-level retry with exponential backoff after admission.

| Preset | Commands | What to look for |
| --- | ---: | --- |
| Send one command | 1 | Follow one storefront job from admission to pickup and completion. |
| Normal traffic | 12 | Watch workers stay mostly available and compare the run p95 with the burst. |
| Start flash sale | 160 | Watch four active workers, a growing backlog, deferred admission, and the final drain. |

### Read the dashboard

- **Live dispatch** lists the upcoming ready jobs. Four worker cards show current assignments, idle workers, and recent completions.
- **Open jobs** includes active jobs and jobs in retry backoff. **Awaiting admission** counts commands held outside Redis.
- **Completed this run** counts successful jobs for the visible run. **Run p95** measures Redis admission to successful completion, including queue time and any job-level retries. Time spent waiting outside Redis is excluded.
- **Queue pressure** plots samples collected while a dashboard polls the API. The observed peak is the highest sample for the run.
- **Run events** shows admissions, worker pickups, retries, completions, and deferrals for the visible run.
- Starting a new run replaces the visible stats and chart. Run summaries and chart samples live in the API process until the next run or a restart.

### API contracts

| Method | Path | Expected behavior |
| --- | --- | --- |
| GET | /health | 200 for the dashboard process. |
| GET | /api/load/snapshot | 200 with queue, worker, and run data. 503 if the broker is unavailable. |
| POST | /api/load/scenario?preset=normal | 202 for single, normal, or burst. 400 for an unknown preset. 409 during another run. |
| POST | /api/load/command?source=storefront | 202 when admitted. 400 for an unknown source. 429 with Retry-After at capacity. |

## Testing

From the repository root, run:

~~~bash
npm ci --prefix frontend
npm test --prefix frontend
~~~

Set **TITANX_REDIS_URL** to a reachable test Redis instance before running the command to include the full overload, handoff, retry, and run-isolation test. Without Redis configured, that one test is reported as skipped. The test starts its own dashboard and workers using an isolated Redis key prefix.

The [testing guide](docs/testing.md) contains black-box and white-box cases, reproducible steps, expected outcomes, and deployment acceptance checks. GitHub Actions runs the scheduler suites with a Redis service, checks the Vercel build, and runs the C++ and Java reference checks separately.

## Deploy the Vercel preview

Vercel serves the **Job flow** simulator as static assets. The **live Redis load lab** runs on a separate host that can keep the Node API and four BullMQ workers running and reach Redis. The Vercel project configuration builds an explicit static asset list.

1. Import this repository into Vercel. Use the repository root, Node.js 22 or later, and the checked-in Vercel configuration.
2. Deploy a preview and verify that **Job flow** can step, run, and reset on desktop and mobile.
3. To link the live lab, run the API, worker process, and Redis on a persistent host. Give the lab an HTTPS address, then set **TITANX_PUBLIC_LAB_URL** in Vercel to its full URL ending in **/load-lab** and redeploy. The deployment shows a handoff page for the lab until that address is configured.
4. Put the live lab behind access control before allowing remote mutations. Keep the Redis endpoint and credentials private. The Vercel environment variable contains only a public lab URL.

Build the Vercel assets locally with:

~~~bash
node scripts/build-vercel.mjs
~~~

The output directory is **dist/titanx-vercel**. See [Vercel project configuration](https://vercel.com/docs/project-configuration/vercel-json) and [Vercel Functions duration limits](https://vercel.com/docs/functions/configuring-functions/duration).

## Repository map

| Path | Purpose |
| --- | --- |
| [frontend](frontend/) | Browser simulator, dashboard, HTTP server, queue admission, and worker process. |
| [infra/scheduler-compose.yml](infra/scheduler-compose.yml) | Dashboard, worker, and Redis services. |
| [docs/testing.md](docs/testing.md) | Test procedures and acceptance criteria. |
| [backend](backend/), [api-gateway](api-gateway/), [matching-engine](matching-engine/) | Earlier C++ and Java reference modules. They run independently of the scheduler UI. |
| [.github/workflows/ci.yml](.github/workflows/ci.yml) | Scheduler, C++, and Java checks. |

## Scope and limits

The dashboard demonstrates bounded admission and observable worker dispatch with one API process. For multiple API replicas, the admission limit needs an atomic shared implementation. Production store integrations also need idempotent effects, durable run state, recovery and replay procedures, authentication, and operational monitoring. Icons are [Lucide](https://lucide.dev/) and distributed with their [license](frontend/lucide-LICENSE.txt).
