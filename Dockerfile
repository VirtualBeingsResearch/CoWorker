ARG COWORKER_BUNDLE_REPOSITORY_URL=https://github.com/VirtualBeingsResearch/CoWorker.git
ARG COWORKER_BUNDLE_REPOSITORY_REF=
ARG COWORKER_IMAGE_REVISION=
# Standard images install the mem0 optional dependency; the lite-offline image
# builds with WITH_MEM0=false so it only ships the file memory backend.
ARG WITH_MEM0=true

FROM python:3.14-bookworm AS repository-bundle

ARG COWORKER_BUNDLE_REPOSITORY_URL
ARG COWORKER_BUNDLE_REPOSITORY_REF
ARG COWORKER_IMAGE_REVISION

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN git clone --bare "$COWORKER_BUNDLE_REPOSITORY_URL" /repository.git \
    && requested_ref="$COWORKER_BUNDLE_REPOSITORY_REF" \
    && if [ -z "$requested_ref" ]; then requested_ref="$COWORKER_IMAGE_REVISION"; fi \
    && if [ -z "$requested_ref" ]; then requested_ref=HEAD; fi \
    && git --git-dir=/repository.git rev-parse "$requested_ref^{commit}" \
       > /repository.revision \
    && if [ -z "$COWORKER_BUNDLE_REPOSITORY_REF" ]; then \
         git --git-dir=/repository.git symbolic-ref --short HEAD \
           > /repository.branch; \
       else \
         : > /repository.branch; \
       fi \
    && git --git-dir=/repository.git bundle create /repository.bundle --all

FROM python:3.14-bookworm AS base

ARG COWORKER_BUNDLE_REPOSITORY_URL
ARG COWORKER_BUNDLE_REPOSITORY_REF
ARG WITH_MEM0=true

# Bundled Cloudflare Tunnel connector. Pinned by version and digest so an image
# never ships a binary that was not the one reviewed here.
ARG TARGETARCH=amd64
ARG CLOUDFLARED_VERSION=2026.10.3
ARG CLOUDFLARED_SHA256_AMD64=053b80b0a23031a038fdbf3c073f59f82b8f1f152aa67971d7383ffafc0dbab0
ARG CLOUDFLARED_SHA256_ARM64=89297ebfb9e8c99c0dc013a1140601453cf3798d8306c5591651f4a3f5210be8
ARG CLOUDFLARED_SHA256_ARM=76f35faae119881ddf766b61baa9e27803aea6bea7111ed4170ed1b7a5c8637e

# Install system deps, lightweight workspace tools, Node.js 24 via NodeSource, and pnpm.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl ffmpeg git gnupg jq less nano openssh-client ripgrep \
    tzdata vim-tiny \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
       | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" \
       > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g pnpm@10.19.0 \
    && node -e "const major=Number(process.versions.node.split('.')[0]); if (major < 24) { console.error('Expected Node >= 24, got', process.version); process.exit(1); } console.log('Node:', process.version);" \
    && pnpm --version \
    && ln -s /usr/bin/vim.tiny /usr/local/bin/vim \
    && rm -rf /var/lib/apt/lists/*

# Install the pinned cloudflared binary and verify its digest. The application
# only supervises this binary; it never downloads or updates it at runtime.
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
    mkdir -p /usr/share/doc/cloudflared; \
    curl -fsSL -o /usr/share/doc/cloudflared/LICENSE \
      "https://github.com/cloudflare/cloudflared/raw/${CLOUDFLARED_VERSION}/LICENSE"; \
    cloudflared --version

# Pinned by version and multi-arch index digest so image builds stay
# reproducible; Dependabot proposes updates.
COPY --from=ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f \
    /uv /usr/local/bin/uv

WORKDIR /app

ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_LINK_MODE=copy \
    PATH="/opt/venv/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    HF_HOME=/opt/huggingface \
    MEMORY_DEFAULT_BACKEND=mem0 \
    COWORKER_CHROMA_BIN=/opt/venv/bin/chroma \
    COWORKER_EMBED_PYTHON=/opt/venv/bin/python \
    COWORKER_BUNDLED_REPOSITORY_URL=${COWORKER_BUNDLE_REPOSITORY_URL} \
    COWORKER_BUNDLED_REPOSITORY_REF=${COWORKER_BUNDLE_REPOSITORY_REF} \
    COWORKER_WORKSPACE_PATH=/app \
    COWORKER_STATE_PATH=/var/lib/coworker

# Install Python/Chroma dependencies only when WITH_MEM0=true (cached unless lock
# changes). The uv cache is a BuildKit cache mount rather than an image layer, so a
# wheel that fails on an unreliable network is retried on its own instead of
# downloading the whole Python stack again.
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,id=coworker-uv,target=/root/.cache/uv \
    if [ "$WITH_MEM0" = "true" ]; then \
      uv sync --frozen --no-install-project --extra mem0; \
    else \
      uv sync --frozen --no-install-project; \
    fi

# Install TypeScript workspace dependencies and Playwright Chromium + system deps (cached)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/channels/package.json packages/channels/
COPY packages/conformance/package.json packages/conformance/
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/dsh-plugin/package.json packages/dsh-plugin/
COPY packages/i18n/package.json packages/i18n/
COPY packages/im-proto/package.json packages/im-proto/
COPY packages/im-runtime/package.json packages/im-runtime/
COPY packages/logging/package.json packages/logging/
COPY packages/memory/package.json packages/memory/
COPY packages/migrate/package.json packages/migrate/
COPY packages/plugin-host/package.json packages/plugin-host/
COPY packages/plugin-sdk/package.json packages/plugin-sdk/
COPY packages/server-contracts/package.json packages/server-contracts/
COPY packages/server/package.json packages/server/
COPY packages/ui/package.json packages/ui/
COPY plugins/channel-openai-compat/package.json plugins/channel-openai-compat/
COPY plugins/channel-telegram/package.json plugins/channel-telegram/
COPY plugins/channel-weixin/package.json plugins/channel-weixin/
COPY plugins/net-relay/package.json plugins/net-relay/
COPY plugins/net-tailscale/package.json plugins/net-tailscale/
COPY plugins/net-tunnel/package.json plugins/net-tunnel/
COPY plugins/channel-wecom/package.json plugins/channel-wecom/
COPY plugins/im/package.json plugins/im/
COPY plugins/tool-browser/package.json plugins/tool-browser/
COPY plugins/tool-code-exec/package.json plugins/tool-code-exec/
COPY plugins/tool-web-search/package.json plugins/tool-web-search/
RUN pnpm install --frozen-lockfile --filter "./packages/*" --filter "./plugins/*" \
    && pnpm run browser:install --with-deps chromium

# The store just populated lives in the image, outside the /app volume. Left to
# its default, pnpm sees the workspace on another filesystem, silently creates
# an empty `.pnpm-store` inside the Agent's Git workspace, and downloads every
# package again when the entrypoint rebuilds. Pinning the store keeps that
# rebuild offline, fast, and the workspace clean for later fast-forwards.
ENV npm_config_store_dir=/root/.local/share/pnpm/store

# Copy source and build TypeScript packages
COPY . .
RUN pnpm run build
COPY --from=repository-bundle /repository.bundle /opt/coworker/repository.bundle
COPY --from=repository-bundle /repository.revision /opt/coworker/repository.revision
COPY --from=repository-bundle /repository.branch /opt/coworker/repository.branch
RUN chmod +x /app/scripts/container-entrypoint.sh \
    && cp /opt/coworker/repository.revision /app/.coworker-image-workspace

# /app is the workspace volume. On an in-place upgrade it still holds the previous
# release's entrypoint, which knows nothing about the newer image, so Docker has to
# run the copy that belongs to this image.
COPY --chmod=0755 scripts/container-entrypoint.sh /usr/local/bin/coworker-container-entrypoint

# Runtime state and model data live outside the Git workspace.
RUN mkdir -p "$HF_HOME" "$COWORKER_STATE_PATH"

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8000/status || exit 1

ENTRYPOINT ["/usr/local/bin/coworker-container-entrypoint"]
# The runtime executes compiled output. Source maps make an uncaught error name
# the TypeScript line it was compiled from, so a logged stack reads `src/*.ts`
# instead of `dist/*.js`. A command that replaces this CMD keeps the option.
CMD ["node", "--enable-source-maps", "/app/packages/server/dist/cli.js"]

# Optional release target. Build it with:
#   docker build --target with-embedder -t coworker:with-embedder .
# The default final target below deliberately stays lightweight and downloads this
# model lazily into the persistent Hugging Face cache on first use.
FROM base AS with-embedder

ARG EMBEDDER_MODEL=sentence-transformers/paraphrase-multilingual-mpnet-base-v2
ENV COWORKER_PRELOADED_EMBEDDER_MODEL=${EMBEDDER_MODEL}
RUN /opt/venv/bin/python -c "import os; from sentence_transformers import SentenceTransformer; SentenceTransformer(os.environ['COWORKER_PRELOADED_EMBEDDER_MODEL'])"
VOLUME ["/app", "/var/lib/coworker", "/opt/huggingface"]

# Strict Hugging Face offline variant. Set this only after the model download above:
# a cache miss must fail instead of attempting a runtime network request.
FROM with-embedder AS offline
ENV HF_HUB_OFFLINE=1 \
    COWORKER_REPOSITORY_OFFLINE=1

# Lightweight strict-offline variant: no mem0 extra (file backend only) and no
# preloaded embedding model. Build it with `--build-arg WITH_MEM0=false` so the
# base stage skips the mem0 optional dependency. The default memory backend is
# switched to file via MEMORY_DEFAULT_BACKEND so a fresh startup needs no model
# provider download and still passes --check without the mem0 dependency installed.
FROM base AS lite-offline
ENV HF_HUB_OFFLINE=1 \
    COWORKER_REPOSITORY_OFFLINE=1 \
    MEMORY_DEFAULT_BACKEND=file
VOLUME ["/app", "/var/lib/coworker", "/opt/huggingface"]

# Keep the standard image as Docker's default build target.
FROM base AS runtime
VOLUME ["/app", "/var/lib/coworker", "/opt/huggingface"]
