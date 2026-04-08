FROM node:20-alpine
RUN corepack enable && corepack prepare pnpm@9 --activate
WORKDIR /app

# ── Install deps ───────────────────────────────
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/config/package.json packages/config/
RUN pnpm install --frozen-lockfile --filter @schedulepro/api...

# ── Copy source + prisma generate ──────────────
COPY tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY apps/api apps/api
RUN pnpm --filter @schedulepro/db exec prisma generate

# ── Run ────────────────────────────────────────
ENV NODE_ENV=production
EXPOSE 4000

WORKDIR /app/apps/api
CMD sh -c "cd /app && pnpm --filter @schedulepro/db exec prisma db push --skip-generate && cd /app/apps/api && node --loader ts-node/esm --require reflect-metadata src/main.ts"
