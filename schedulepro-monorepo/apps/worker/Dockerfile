FROM node:20-alpine
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /app

# ── Install deps ───────────────────────────────
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/worker/package.json apps/worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/config/package.json packages/config/
COPY packages/storage/package.json packages/storage/
RUN pnpm install --frozen-lockfile --filter @schedulepro/worker...

# ── Copy source + prisma generate ──────────────
COPY tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY packages/storage packages/storage
COPY apps/worker apps/worker
RUN pnpm --filter @schedulepro/db exec prisma generate

# ── Run ────────────────────────────────────────
ENV NODE_ENV=production

WORKDIR /app/apps/worker
CMD ["node", "--loader", "ts-node/esm", "--require", "reflect-metadata", "src/main.ts"]
