ARG PILOT_DEPS=base
ARG PILOT_MEDIA=media
FROM node:24-bookworm-slim AS base
WORKDIR /pilot
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@11.25.0 --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --fetch-timeout=1500000 --ignore-scripts
FROM node:24-bookworm-slim AS media
WORKDIR /pilot
COPY infra/docker/preload.ts /tmp/preload.ts
RUN set -eu; packages="ffmpeg chromium-headless-shell fonts-noto-cjk espeak-ng ca-certificates"; apt-get update; node /tmp/preload.ts $packages; apt-get install -y --no-install-recommends $packages; rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium-headless-shell
FROM ${PILOT_DEPS} AS installed
FROM ${PILOT_MEDIA} AS runtime
COPY --from=installed /pilot/ /pilot/
COPY . .
RUN mkdir -p /pilot/.runtime/files && chown -R node:node /pilot/.runtime
USER node
CMD ["node","--import","tsx","apps/api/main.ts"]
FROM installed AS web
ARG API_ORIGIN=http://api:3411
ARG NEXT_PUBLIC_PILOT_BASE=
ARG NEXT_PUBLIC_PLATFORM_SESSION=0
ENV API_ORIGIN=$API_ORIGIN NEXT_PUBLIC_PILOT_BASE=$NEXT_PUBLIC_PILOT_BASE NEXT_PUBLIC_PLATFORM_SESSION=$NEXT_PUBLIC_PLATFORM_SESSION
COPY . .
RUN node node_modules/next/dist/bin/next build apps/web --webpack && chown -R node:node apps/web/.next
USER node
CMD ["node","node_modules/next/dist/bin/next","start","apps/web","-H","0.0.0.0","-p","3410"]
