# SchedulePro Monorepo

Starter monorepo scaffold for the TypeScript platform migration.

## Included

- `apps/web`: Next.js product UI
- `apps/api`: NestJS API
- `apps/worker`: NestJS worker shell for async jobs
- `services/scheduler-engine`: Python FastAPI compute service
- `packages/*`: shared contracts, domain logic, db, ui, sdk, and testing helpers

## Requirements

- Node.js 24+
- Python 3.12+
- pnpm 10.14.0 via Corepack

## Bootstrap

```bash
./scripts/bootstrap.sh
```

This uses Corepack directly and does not require a global `pnpm` install.
If `.env` does not exist, bootstrap creates it from `.env.example`.

Install the Python engine dependencies separately:

```bash
corepack pnpm bootstrap:engine
```

## Development

Start the platform apps:

```bash
corepack pnpm dev
```

This starts the web app, API, and worker without file-watch reload for the TS
backend processes so they boot more reliably.

Start the Python scheduler engine separately:

```bash
corepack pnpm dev:engine
```

Set `SCHEDULER_ENGINE_TOKEN` in the monorepo `.env` to the output of
`openssl rand -hex 32` before running CPM or TIA. The web server and Python
engine share this server credential. The engine limits Postgres compute to
`SCHEDULER_ENGINE_ORGANIZATION_ID` (defaults to `demo-org`).

For local use, bind the web and API servers to loopback and set
`SCHEDULER_LOCAL_ACCESS=true`. For remote use, leave it disabled and set
`SCHEDULER_WEB_PROXY_TOKEN` to a separate secret generated the same way.
The trusted proxy must strip incoming `X-Scheduler-Access` headers and add
its own with this secret on web and API requests only for users allowed to
run schedules. The app currently has a shared demo identity.

Apply the Prisma schema update with the existing `corepack pnpm db:push` workflow. New baselines also store a full schedule snapshot (`Baseline.scheduleSnapshot`). Time Impact Analysis does not read it yet: a baseline run overlays the baseline's durations on the live network and re-derives the dates as-planned. Select the current schedule in Delay Events to analyze the live schedule.

The container serves Postgres schedules by default. CPM and TIA always run on the Postgres engine; numeric legacy project ids are rejected with HTTP 400. Legacy compute remains for Monte Carlo, optioneering, resource leveling and the optimizer only: set `SCHEDULER_ENGINE_ENABLE_LEGACY=true` and call the engine directly with its server credential. For a custom container, provide the legacy source tree and SQLite database via `LEGACY_PROJECT_ROOT` and `LEGACY_DATABASE_PATH` and install the legacy engine's Python dependencies.

If you specifically want hot reload for the Python service, use:

```bash
corepack pnpm dev:engine:reload
```

## Key Rules

- `apps/web` never talks directly to the database or Python service.
- `apps/api` owns auth, tenancy, orchestration, and domain APIs.
- `apps/worker` owns long-running job execution.
- `services/scheduler-engine` owns algorithm execution and parity safety.
- Shared contracts live in `packages/contracts`.

## Next Steps

1. Run `./scripts/bootstrap.sh`
2. Run `corepack pnpm bootstrap:engine`
3. Configure env vars from `.env.example`
4. Start Docker Desktop
5. Start local Postgres and Redis with `corepack pnpm docker:up`
  6. Push the Prisma schema with `corepack pnpm db:push`
7. Seed demo data with `corepack pnpm db:seed`
8. Start the apps with `corepack pnpm dev`
9. Start the scheduler engine with `corepack pnpm dev:engine`
