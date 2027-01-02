FROM node:20-bookworm-slim AS node20
FROM node:22-bookworm-slim AS node22
FROM node:26-bookworm-slim AS node26
FROM node:24-bookworm-slim AS node24
FROM rust:1.91.1-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation jq xvfb xauth \
    && mkdir -p /opt/google/chrome && ln -s /usr/bin/chromium /opt/google/chrome/chrome \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node24 /usr/local/ /usr/local/
RUN npm install -g pnpm@10.28.1 --no-fund --no-audit
COPY --from=node20 /usr/local/ /opt/node20/
COPY --from=node22 /usr/local/ /opt/node22/
COPY --from=node26 /usr/local/ /opt/node26/
RUN useradd -m runner && mkdir /work && chown runner /work
ENV CARGO_HOME=/home/runner/.cargo CI=true CARGO_BUILD_JOBS=4
USER runner
WORKDIR /work
