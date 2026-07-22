FROM node:20-alpine
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /app

# ── Install deps ───────────────────────────────
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/config/package.json packages/config/
COPY packages/storage/package.json packages/storage/
RUN pnpm install --frozen-lockfile --filter @schedulepro/api...

# ── Copy source + prisma generate ──────────────
COPY tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY packages/domain packages/domain
COPY packages/storage packages/storage
COPY apps/api apps/api
RUN pnpm --filter @schedulepro/db exec prisma generate

# ── Run ────────────────────────────────────────
RUN mkdir -p /app/apps/api/uploads

ENV NODE_ENV=production
EXPOSE 4000

RUN chmod +x /app/apps/api/entrypoint.sh

CMD ["/app/apps/api/entrypoint.sh"]
