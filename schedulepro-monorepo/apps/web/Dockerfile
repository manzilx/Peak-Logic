FROM node:20-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /app

# ── Install deps ───────────────────────────────
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/domain/package.json packages/domain/
COPY packages/sdk/package.json packages/sdk/
COPY packages/ui/package.json packages/ui/
COPY packages/config/package.json packages/config/
RUN pnpm install --frozen-lockfile --filter @schedulepro/web...

# ── Build ──────────────────────────────────────
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/config packages/config
COPY packages/contracts packages/contracts
COPY packages/domain packages/domain
COPY packages/sdk packages/sdk
COPY packages/ui packages/ui
COPY apps/web apps/web

# Next.js inlines NEXT_PUBLIC_* at build time (including tldraw license)
ARG NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ARG NEXT_PUBLIC_ENGINE_URL
ENV NEXT_PUBLIC_ENGINE_URL=${NEXT_PUBLIC_ENGINE_URL}
ARG NEXT_PUBLIC_TLDRAW_LICENSE_KEY
ENV NEXT_PUBLIC_TLDRAW_LICENSE_KEY=${NEXT_PUBLIC_TLDRAW_LICENSE_KEY}

ENV NODE_OPTIONS="--max-old-space-size=4096"
RUN pnpm --filter @schedulepro/web run build

# ── Runtime ────────────────────────────────────
FROM base AS runtime
ENV NODE_ENV=production
# Next.js standalone server.js reads HOSTNAME to decide what interface to
# bind. Default is the container hostname, which resolves only to the
# container's external IP — so an in-container healthcheck to
# 127.0.0.1:3000 is refused. Force bind-all so localhost healthchecks work.
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static

EXPOSE 3000
# Use 127.0.0.1 (not localhost) — busybox wget resolves "localhost" to ::1
# first and fails because Next.js standalone binds IPv4-only on 0.0.0.0.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/ || exit 1

CMD ["node", "apps/web/server.js"]
