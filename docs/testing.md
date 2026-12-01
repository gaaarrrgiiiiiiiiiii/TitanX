# TitanX testing guide

Use synthetic traffic and an isolated Redis namespace for automated tests. Keep manual browser runs separate from test runs. Record the commit, browser or runtime version, test ID, expected result, actual result, and evidence for any failure.

## Environments and commands

| Environment | Run |
| --- | --- |
| Node.js 22+ with no Redis | npm ci --prefix frontend, then npm test --prefix frontend |
| Node.js 22+ with Redis | Set TITANX_REDIS_URL, then npm test --prefix frontend |
| Browser acceptance | Start the full local stack, then open Job flow and Redis load lab |
| Vercel preview assets | node scripts/build-vercel.mjs |
| Existing Java reference engine | mvn -B -ntp -f matching-engine/pom.xml test with JDK 21 |
| Existing C++ reference engine | Configure and build backend with CMake, then run ctest --test-dir backend/build --output-on-failure |

The Node tests start their own API and, when configured, a worker pool with a unique Redis key prefix. The integration suite uses loopback port **4181** by default. Set **TITANX_TEST_PORT** if that port is occupied. Local dashboard checks use **4173** by default. A test Redis instance can be configured through **TITANX_REDIS_URL** in the shell.

## Black-box cases

These cases exercise public controls, page output, and HTTP responses. Browser cases can be run by hand using the steps below.

| ID | Setup and action | Expected result | Coverage |
| --- | --- | --- | --- |
| BB-01 | Request /, /load-lab, /style.css, /lucide.svg, and /health. | 200 with the expected media types, safety headers, and page or asset content. | HTTP test |
| BB-02 | Request an unknown page, POST to /, then HEAD /. | 404 for the unknown page, 405 for POST, and an empty HEAD body. | HTTP test |
| BB-03 | Launch the dashboard with no Redis URL. Request /api/load/snapshot. | 503 with an offline message. Job flow remains available. | HTTP test |
| BB-04 | Open Job flow. Press Step, Run scenario, Pause, and Reset. | Step advances the clock once. Run advances it automatically. Pause freezes it. Reset restores the seeded jobs. | Browser |
| BB-05 | In Job flow, send one extra storefront command. Step through the resulting chain. | Payment completes before stock reservation, then shipment, then confirmation. The queue describes dependencies. | Browser |
| BB-06 | With workers online, click Send one command in the Redis lab. | The new run admits one job, one worker shows its assignment, and the run completes with one successful job. | Redis integration and browser |
| BB-07 | Run Normal traffic. Wait for Run complete. | 12 offered, admitted, and completed, zero left waiting, and empty queue. p95 reflects these 12 completions. | Redis integration and browser |
| BB-08 | Start a flash sale and observe Live dispatch. | Four distinct jobs can appear on four distinct workers. A worker can finish one job and pick up a different job. | Redis integration and browser |
| BB-09 | Watch a flash sale through to completion. | Open jobs never exceed 48. Some commands wait for admission and subsequently retry. All 160 complete with no pending work. | Redis integration |
| BB-10 | While a flash sale is saturated, submit /api/load/command?source=storefront. | 429 with Retry-After set to 2 when the request reaches the full queue. | Redis integration |
| BB-11 | Submit a second preset before the current run drains. | UI preset buttons are disabled. A direct POST returns 409. | Redis integration and browser |
| BB-12 | After the flash sale, start a normal or one-command run. Reload during or after it. | Metrics and events show only that run. The sampled chart stays available across a browser reload while the API process lives. | Redis integration and browser |
| BB-13 | Send an unknown preset, unknown source, GET to the scenario route, and a scenario POST with an unrelated Origin. | 400, 400, 405, and 403 respectively. No run is started. | Redis integration |
| BB-14 | Keep replaying sample traffic while watching warehouse events. | A failed warehouse attempt appears as a retry and eventually completes. Worker cards retain the latest finished assignment from this run. | Redis integration and browser |
| BB-15 | Use the dashboard at 360px and on desktop. Navigate using Tab and Enter. | No horizontal page scrolling. Focus is visible. Skip link, view links, and controls work with the keyboard. | Browser |
| BB-16 | Open the Vercel preview and navigate between Job flow and Redis lab. | Job flow runs independently. The lab handoff links to its HTTPS host when configured or explains that it needs a separate host. | Build test and preview smoke |
| BB-17 | Stop workers in an isolated local stack with Redis still running. Refresh after the worker heartbeat expires. | Worker cards report Offline, new presets are disabled in the dashboard, and the UI explains how to restore dispatch. | Manual resilience |
| BB-18 | Stop Redis in an isolated local stack. Wait for polling or reload. Restore Redis and workers. | The load lab surfaces unavailability. Job flow stays usable. The lab resumes polling after services recover. Record any interrupted run. | Manual resilience |

To test overload through HTTP, start the flash sale in the browser. When open jobs reach the cap, submit the following against the **local** lab. The response varies if a worker frees a slot between observation and submission.

~~~bash
curl -i -X POST 'http://127.0.0.1:4173/api/load/command?source=storefront'
~~~

## White-box cases

These use implementation details to choose branches or invariants. Where coverage is automated, run the relevant Node test file directly or run the full suite.

| ID | Unit or branch | Inputs and assertions | Coverage |
| --- | --- | --- | --- |
| WB-01 | Dependency gating in scheduler.advance | A checkout starts with payment ready and downstream jobs blocked. Their first attempt timestamps respect predecessor completion order. | Scheduler unit |
| WB-02 | Retry scheduling in scheduler.finish | A warehouse timeout schedules the next attempt at the expected tick. Stock changes once after success. | Scheduler unit |
| WB-03 | Priority, worker eligibility, and per-agent capacity | Submit all sources in reverse order. Assert eligible workers handle high priority jobs first and final outcomes match the simulated effects. | Scheduler unit |
| WB-04 | Command state separation | Submit repeated checkout and support commands. Assert distinct targets and exact shipment, email, and refund counts. | Scheduler unit |
| WB-05 | Input and capacity guards | Reject an invalid source, accept exactly 100 jobs, reject an additional checkout, and check that job IDs and counters remain consistent. | Scheduler unit |
| WB-06 | Snapshot isolation | Mutate a returned job object and verify that subsequent snapshots retain the scheduler state. | Scheduler unit |
| WB-07 | Serialized admission and retry | Each observed snapshot stays within 48 open jobs and satisfies offered = admitted + awaiting admission for the run. At capacity, the direct route returns 429. | Redis integration |
| WB-08 | Worker concurrency and assignment metadata | Assert four distinct active worker names under load, one job per active worker, and multiple pickup IDs per worker over time. | Redis integration |
| WB-09 | Run ID filtering and independent latency | After normal, burst, and single runs, assert unique run IDs, correctly scoped events, and independent counts and p95 values. | Redis integration |
| WB-10 | Static build allowlist and configuration validation | Build with a missing lab URL, an HTTPS URL, and an HTTP URL. Assert the exact static file set, correct handoff copy, and rejection of the invalid URL. | Build test |
| WB-11 | Recovery in the C++ reference backend | Run the CI smoke check with test PostgreSQL and Redis, stop the test API, restart it, and verify recovered book state. | C++ CI smoke |
| WB-12 | Terminal dependency failure in the browser scheduler | Add an injectable low-stock fixture before automating this branch. A failed reservation should skip shipment and confirmation with no external effect. | Future fixture |

## Release acceptance

1. Search the test output for failures and skipped Redis coverage. Run the Redis suite explicitly for release.
2. Verify the GitHub Actions scheduler, C++, and Java jobs for the release commit.
3. Open all three README screenshots from the rendered GitHub page.
4. Smoke-test the new Vercel URL on desktop and mobile. If a lab host is configured, follow the link and run one command through to completion.
5. Record any open failures, especially around worker recovery or overlapping traffic, before sharing a preview.
