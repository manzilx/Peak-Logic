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
