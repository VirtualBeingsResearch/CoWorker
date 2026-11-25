# Multi-stage production Dockerfile for CoWorker TypeScript Runtime (Server Profile)
# Build from repository root:
#   docker build -f ts/Dockerfile -t coworker-ts:server .

FROM node:24-slim AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@10.19.0 --activate

# Single source of truth for i18n catalogs
COPY src/coworker/i18n/catalogs ./src/coworker/i18n/catalogs
COPY ts/package.json ts/pnpm-lock.yaml ts/pnpm-workspace.yaml ts/tsconfig.base.json ./ts/
COPY ts/packages ./ts/packages

WORKDIR /repo/ts
RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM node:24-slim AS runtime
WORKDIR /app/ts
ENV NODE_ENV=production \
    COWORKER_PROFILE=server \
    COWORKER_DATA_DIR=/var/lib/coworker \
    API__HOST=0.0.0.0 \
    API__PORT=8000

COPY --from=builder /repo/ts/package.json /repo/ts/pnpm-lock.yaml /repo/ts/pnpm-workspace.yaml ./
COPY --from=builder /repo/ts/node_modules ./node_modules
COPY --from=builder /repo/ts/packages ./packages

RUN mkdir -p /var/lib/coworker && chown -R node:node /var/lib/coworker /app
USER node

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "packages/server/dist/cli.js", "--profile", "server"]
