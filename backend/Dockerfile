FROM ubuntu:24.04 AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates cmake g++ ninja-build libasio-dev libssl-dev libpq-dev libhiredis-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /titanx
COPY backend/ backend/
RUN cmake -S backend -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
    && cmake --build build --parallel 2 \
    && ctest --test-dir build --output-on-failure

FROM ubuntu:24.04 AS server
RUN apt-get update && apt-get install -y --no-install-recommends libpq5 libhiredis1.1.0 libssl3t64 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /titanx/build/titanx_server /usr/local/bin/titanx_server
USER 65532:65532
EXPOSE 8081
ENTRYPOINT ["/usr/local/bin/titanx_server"]

FROM ubuntu:24.04 AS scheduler-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates cmake g++ ninja-build libasio-dev libhiredis-dev pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /titanx
COPY backend/ backend/
RUN cmake -S backend -B build -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DTITANX_BUILD_SERVER=OFF -DBUILD_TESTING=OFF \
    && cmake --build build --target titanx_scheduler --parallel 2

FROM ubuntu:24.04 AS dashboard
RUN apt-get update && apt-get install -y --no-install-recommends libhiredis1.1.0 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=scheduler-builder /titanx/build/titanx_scheduler /usr/local/bin/titanx_scheduler
COPY backend/src/scheduler/queue.lua backend/src/scheduler/queue.lua
COPY frontend/ frontend/
ENV TITANX_DASHBOARD_HOST=0.0.0.0
USER 65532:65532
EXPOSE 4173
ENTRYPOINT ["titanx_scheduler"]
