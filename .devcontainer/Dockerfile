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

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/

ENV UV_PROJECT_ENVIRONMENT=/opt/venv \
    PATH="/opt/venv/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    HF_HOME=/home/vscode/.cache/huggingface \
    COWORKER_CHROMA_BIN=/opt/venv/bin/chroma

# Cache optional Chroma/mem0 Python dependencies and Chromium browser deps.
WORKDIR /tmp/coworker-dependencies
COPY pyproject.toml uv.lock package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
RUN uv sync --frozen --no-install-project --extra chroma \
    && pnpm --filter @coworker/core install --frozen-lockfile \
    && pnpm --filter @coworker/core exec playwright install --with-deps chromium \
    && chown -R vscode:vscode /opt/venv /opt/ms-playwright
