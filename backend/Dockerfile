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

FROM node:22-bookworm-slim AS dashboard
WORKDIR /app
COPY frontend/package*.json frontend/
RUN npm ci --prefix frontend --omit=dev
COPY frontend/ frontend/
ENV TITANX_DASHBOARD_HOST=0.0.0.0
USER node
EXPOSE 4173
CMD ["node", "frontend/server.mjs"]
