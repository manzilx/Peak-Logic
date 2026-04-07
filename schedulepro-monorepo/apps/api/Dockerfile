FROM node:20-alpine AS base
RUN corepack enable && corepack prepare pnpm@9 --activate
WORKDIR /app

# ── Install deps ───────────────────────────────
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/config/package.json packages/config/
RUN pnpm install --frozen-lockfile --filter @schedulepro/api...

# ── Build (prisma generate + copy source) ──────
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY apps/api apps/api
RUN pnpm --filter @schedulepro/db exec prisma generate

# ── Runtime (ts-node) ──────────────────────────
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app ./

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://localhost:4000/health || exit 1

CMD ["node", "--loader", "ts-node/esm", "--require", "reflect-metadata", "apps/api/src/main.ts"]
