# Playwright 1.57.0 Noble pins the Chromium headless shell and system fonts.
FROM mcr.microsoft.com/playwright@sha256:3bed4b1a12f2338642f3d8cba28e291deef3c66bd4a964bbeb3e57bbff511dbd
WORKDIR /work
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/studio/package.json packages/studio/
RUN corepack pnpm@10.28.1 --filter @locus/studio install --frozen-lockfile
WORKDIR /work/packages/studio
CMD ["node_modules/.bin/vitest", "run", "--config", "stories/vitest.config.mjs"]
