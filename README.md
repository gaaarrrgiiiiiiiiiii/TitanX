# TitanX

TitanX is an e-commerce job scheduler that shows what happens when work arrives faster than workers can process it. The dashboard lets you step through a checkout workflow or run a flash sale through Redis and watch four workers pick up jobs in real time.

## Why I built it

I built TitanX to understand how a scheduler coordinates dependent jobs, handles traffic spikes, and recovers when jobs or workers fail. The store example makes those decisions visible through live assignments, queue depth, retries, and per-run latency.

## Tech stack

- **C++17, Crow, and CMake** for the HTTP API and worker process.
- **Redis, hiredis, and Lua** for the queue, atomic job transitions, and retry state.
- **HTML, CSS, JavaScript, and Lucide** for the dashboard and interactive simulation.
- **Docker Compose and GitHub Actions** for the local stack and continuous integration.

## Vercel Deployment

[Open TitanX Job Flow](https://titanx-scheduler.vercel.app/)
