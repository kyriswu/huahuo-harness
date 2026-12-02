ARG NODE_IMAGE=node:26-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9

FROM ${NODE_IMAGE} AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY tsconfig.json ./
COPY scripts/cloud.mjs ./scripts/
COPY src ./src
RUN npm run build \
    && test -f .mastra/output/index.mjs \
    && test -f .mastra/output/node_modules/pdfjs-dist/legacy/build/pdf.mjs

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends aapt && rm -rf /var/lib/apt/lists/*
ENV HARNESS_AAPT2_PATH=/usr/bin/aapt

ENV NODE_ENV=production \
    MASTRA_SKIP_DOTENV=true \
    MASTRA_TELEMETRY_DISABLED=true \
    HARNESS_PROJECT_ROOT=/app \
    HARNESS_BIND_HOST=0.0.0.0 \
    HARNESS_PORT=4111 \
    HARNESS_DB_PATH=/data/cloud.sqlite \
    HARNESS_CHAT_DB_PATH=/data/chat.sqlite \
    HARNESS_APK_DIR=/data/apks \
    HARNESS_REPORT_DIR=/data/reports

COPY --from=build /app/.mastra/output ./.mastra/output
RUN install -d -o node -g node -m 0750 /data

USER 1000:1000
EXPOSE 4111
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.HARNESS_PORT + '/healthz', { signal: AbortSignal.timeout(4000) }).then(response => { process.exitCode = response.ok ? 0 : 1; }, () => { process.exitCode = 1; })"]

CMD ["node", ".mastra/output/index.mjs"]
