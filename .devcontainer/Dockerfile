ARG PYTHON_VERSION=3.13
FROM mcr.microsoft.com/devcontainers/python:1-${PYTHON_VERSION}-bookworm

# Keep the development image aligned with the runtime image for Node 24 + pnpm + ffmpeg.
RUN rm -f /etc/apt/sources.list.d/yarn.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g pnpm@10.19.0 \
    && rm -rf /var/lib/apt/lists/*

# Same pin as the runtime image; Dependabot proposes updates.
COPY --from=ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f \
    /uv /uvx /usr/local/bin/

# The workspace is a bind mount on another filesystem. Left to its default, pnpm
# keeps a separate `.pnpm-store` inside the checkout for the remote user and
# never reads the store warmed below.
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    PATH="/opt/venv/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    HF_HOME=/home/vscode/.cache/huggingface \
    COWORKER_CHROMA_BIN=/opt/venv/bin/chroma \
    COWORKER_EMBED_PYTHON=/opt/venv/bin/python \
    npm_config_store_dir=/opt/pnpm-store

# Cache optional Chroma/mem0 Python dependencies and Chromium browser deps.
# Every workspace manifest is present so the filtered pnpm install can resolve
# the full `workspace:*` dependency graph of `plugin-tool-browser`.
WORKDIR /tmp/coworker-dependencies
COPY pyproject.toml uv.lock package.json pnpm-lock.yaml pnpm-workspace.yaml ./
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
COPY plugins/channel-wecom/package.json plugins/channel-wecom/
COPY plugins/channel-weixin/package.json plugins/channel-weixin/
COPY plugins/im/package.json plugins/im/
COPY plugins/net-relay/package.json plugins/net-relay/
COPY plugins/net-tailscale/package.json plugins/net-tailscale/
COPY plugins/net-tunnel/package.json plugins/net-tunnel/
COPY plugins/tool-browser/package.json plugins/tool-browser/
COPY plugins/tool-code-exec/package.json plugins/tool-code-exec/
COPY plugins/tool-web-search/package.json plugins/tool-web-search/
RUN uv sync --frozen --no-install-project --extra chroma \
    && pnpm --filter @coworker/plugin-tool-browser install --frozen-lockfile \
    && pnpm run browser:install --with-deps chromium \
    && chown -R vscode:vscode /opt/venv /opt/ms-playwright /opt/pnpm-store
