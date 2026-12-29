# syntax=docker/dockerfile:1.20
ARG PYTHON_VERSION=3.13
FROM mcr.microsoft.com/devcontainers/python:1-${PYTHON_VERSION}-bookworm

# Keep the development image aligned with the runtime image for Node 24 + pnpm + ffmpeg.
RUN rm -f /etc/apt/sources.list.d/yarn.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g pnpm@10.19.0 \
    && rm -rf /root/.npm /var/lib/apt/lists/*

# Same pin as the runtime image; Dependabot proposes updates.
COPY --link --from=ghcr.io/astral-sh/uv:0.13.10@sha256:a3ea1357342c1a4bf9a0c53a3deb1b55379aefa037338d8113d5771efa01774f \
    /uv /uvx /usr/local/bin/

# The workspace is a bind mount on another filesystem. Left to its default, pnpm
# keeps a separate `.pnpm-store` inside the checkout for the remote user and
# never reads the store warmed below.
ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_LINK_MODE=copy \
    PATH="/opt/venv/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    HF_HOME=/home/vscode/.cache/huggingface \
    COWORKER_CHROMA_BIN=/opt/venv/bin/chroma \
    COWORKER_EMBED_PYTHON=/opt/venv/bin/python \
    npm_config_store_dir=/opt/pnpm-store

# Cache optional Chroma Python dependencies and Chromium browser deps in separate
# layers so lockfile changes in one ecosystem do not invalidate the other.
WORKDIR /tmp/coworker-dependencies
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,id=coworker-uv,target=/root/.cache/uv \
    UV_PYTHON_DOWNLOADS=never uv sync --frozen --no-install-project --extra chroma \
    && chown -R vscode:vscode /opt/venv

# Every workspace manifest is present so the filtered pnpm install can resolve
# the full `workspace:*` dependency graph of `plugin-tool-browser`.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/*/package.json plugins/*/package.json ./
RUN pnpm --filter @coworker/plugin-tool-browser install --frozen-lockfile \
    && pnpm run browser:install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && chown -R vscode:vscode /opt/ms-playwright /opt/pnpm-store
