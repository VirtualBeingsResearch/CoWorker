# Multi-stage drop-in Docker image for CoWorker TypeScript Runtime.
# Designed for in-place image upgrade from existing Python CoWorker containers:
# - Same ports (8000), volumes (/app, /var/lib/coworker, /opt/huggingface), and /status healthcheck
# - Built-in workspace tools (ffmpeg, git, ripgrep, jq, vim, nano), pinned cloudflared, and web SPA
# - Targets:
#     runtime-lite   : minimal Node 24 + SQLite (FTS5/vector), no Chroma/Chromium
#     runtime-chroma : default drop-in server image with built-in standalone Chroma binary (zero Python)
#     runtime-full   : runtime-chroma + Playwright Chromium for browser_* tools
#
# Build from repository root:
#   docker build -f ts/Dockerfile -t coworker-ts:latest .
#   docker build -f ts/Dockerfile --target runtime-lite -t coworker-ts:lite .
#   docker build -f ts/Dockerfile --target runtime-full -t coworker-ts:full .

FROM node:24-slim AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@10.19.0 --activate

# Single source of truth for i18n catalogs & built web SPA
COPY src/coworker/i18n/catalogs ./src/coworker/i18n/catalogs
COPY src/coworker/web ./src/coworker/web
COPY ts/package.json ts/pnpm-lock.yaml ts/pnpm-workspace.yaml ts/tsconfig.base.json ./ts/
COPY ts/packages ./ts/packages
COPY ts/scripts ./ts/scripts

WORKDIR /repo/ts
RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM chromadb/chroma:latest AS chroma-bin

# ---------------------------------------------------------------------------
# Minimal runtime (SQLite default, smallest footprint)
# ---------------------------------------------------------------------------
FROM node:24-slim AS runtime-lite
WORKDIR /app

ENV NODE_ENV=production \
    COWORKER_PROFILE=server \
    COWORKER_WORKSPACE_PATH=/app \
    COWORKER_STATE_PATH=/var/lib/coworker \
    COWORKER_DATA_DIR=/var/lib/coworker \
    COWORKER_WEB_DIR=/opt/coworker-ts/web \
    HF_HOME=/opt/huggingface \
    API__HOST=0.0.0.0 \
    API__PORT=8000 \
    MEMORY__STORE=sqlite

COPY --from=builder /repo/ts/package.json /repo/ts/pnpm-lock.yaml /repo/ts/pnpm-workspace.yaml /opt/coworker-ts/
COPY --from=builder /repo/ts/node_modules /opt/coworker-ts/node_modules
COPY --from=builder /repo/ts/packages /opt/coworker-ts/packages
COPY --from=builder /repo/src/coworker/web /opt/coworker-ts/web
COPY --from=builder /repo/ts/scripts/container-entrypoint.sh /usr/local/bin/coworker-entrypoint.sh
RUN chmod +x /usr/local/bin/coworker-entrypoint.sh \
    && mkdir -p /app /var/lib/coworker /opt/huggingface

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8000/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

VOLUME ["/app", "/var/lib/coworker", "/opt/huggingface"]
ENTRYPOINT ["/usr/local/bin/coworker-entrypoint.sh"]
CMD ["node", "/opt/coworker-ts/packages/server/dist/cli.js", "--profile", "server"]

# ---------------------------------------------------------------------------
# Standard drop-in server image: workspace tools + cloudflared + built-in Chroma
# ---------------------------------------------------------------------------
FROM runtime-lite AS runtime-chroma

ARG TARGETARCH=amd64
ARG CLOUDFLARED_VERSION=2026.10.3
ARG CLOUDFLARED_SHA256_AMD64=053b80b0a23031a038fdbf3c073f59f82b8f1f152aa67971d7383ffafc0dbab0
ARG CLOUDFLARED_SHA256_ARM64=89297ebfb9e8c99c0dc013a1140601453cf3798d8306c5591651f4a3f5210be8
ARG CLOUDFLARED_SHA256_ARM=76f35faae119881ddf766b61baa9e27803aea6bea7111ed4170ed1b7a5c8637e

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl ffmpeg git gnupg jq less nano openssh-client ripgrep \
    tzdata vim-tiny \
    && ln -sf /usr/bin/vim.tiny /usr/local/bin/vim \
    && rm -rf /var/lib/apt/lists/*

# Pinned cloudflared binary (same version & SHA-256 verification as root Dockerfile)
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) asset="cloudflared-linux-amd64"; digest="${CLOUDFLARED_SHA256_AMD64}" ;; \
      arm64) asset="cloudflared-linux-arm64"; digest="${CLOUDFLARED_SHA256_ARM64}" ;; \
      arm) asset="cloudflared-linux-arm"; digest="${CLOUDFLARED_SHA256_ARM}" ;; \
      *) echo "unsupported TARGETARCH for cloudflared: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /usr/local/bin/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${asset}"; \
    echo "${digest}  /usr/local/bin/cloudflared" | sha256sum -c -; \
    chmod 0755 /usr/local/bin/cloudflared; \
    cloudflared --version

# Built-in standalone Chroma binary (auto-managed by TS ManagedChromaProcess when MEMORY__STORE=chroma)
COPY --from=chroma-bin /chroma/chroma /usr/local/bin/chroma
RUN chmod 0755 /usr/local/bin/chroma

ENV MEMORY__STORE=chroma \
    COWORKER_CHROMA_BIN=/usr/local/bin/chroma

# ---------------------------------------------------------------------------
# Full server image: adds Playwright Chromium for browser_* tools
# ---------------------------------------------------------------------------
FROM runtime-chroma AS runtime-full
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npx --yes playwright@latest install --with-deps chromium

# Default build target: standard drop-in server image with built-in Chroma & tools
FROM runtime-chroma AS runtime
