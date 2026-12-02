# Running TitanX locally

## Quick start

The local dashboard is served by the C++ executable. From the repository root, build the scheduler with CMake and a C++17 compiler, with Asio and hiredis installed.

~~~bash
cmake -S backend -B backend/build-scheduler -DTITANX_BUILD_SERVER=OFF -DBUILD_TESTING=OFF
cmake --build backend/build-scheduler --target titanx_scheduler
./backend/build-scheduler/titanx_scheduler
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

To run the same binary with a local Redis service, set **TITANX_REDIS_URL** in two terminals. From the repository root, run the API and workers separately.

~~~bash
export TITANX_REDIS_URL=redis://127.0.0.1:6379
./backend/build-scheduler/titanx_scheduler
# In the second terminal with the same environment:
./backend/build-scheduler/titanx_scheduler worker
~~~

In PowerShell set the URL with `$env:TITANX_REDIS_URL = 'redis://127.0.0.1:6379'`. Use a private Redis network. Redis authentication can be set through **TITANX_REDIS_PASSWORD** and optionally **TITANX_REDIS_USERNAME**.

## How scheduling works

~~~mermaid
flowchart LR
  A[Traffic preset] --> B[C++ HTTP API]
  B --> C{Admission below 48 open jobs?}
  C -->|Yes| D[(Redis queue)]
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

The browser simulation assigns eligible jobs by priority and arrival order once their prerequisites succeed. The Redis load lab uses a separate execution path. A C++ process runs four named workers on separate threads, each processing one job at a time. The queue also enforces a global limit of four active workers. When a worker finishes an attempt, it can pull the next eligible job.

The lab caps the combined number of ready, active, delayed, and other unfinished jobs at 48. When the cap is reached, the preset generator holds deferred commands in the versioned Redis state and retries every two seconds for up to two minutes after the initial burst. Direct API submissions at capacity receive **HTTP 429** with **Retry-After: 2**. A synthetic warehouse timeout also exercises job-level retry with exponential backoff after admission.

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
- Starting a new run replaces the visible stats and chart. The current run summary and chart samples remain in Redis until the next run.

### API contracts

| Method | Path | Expected behavior |
| --- | --- | --- |
| GET | /health | 200 for the dashboard process. |
| GET | /api/load/snapshot | 200 with queue, worker, and run data. 503 if the broker is unavailable. |
| POST | /api/load/scenario?preset=normal | 202 for single, normal, or burst. 400 for an unknown preset. 409 during another run. |
| POST | /api/load/command?source=storefront | 202 when admitted. 400 for an unknown source. 429 with Retry-After at capacity. |
