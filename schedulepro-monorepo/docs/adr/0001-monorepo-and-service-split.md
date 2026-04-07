# ADR 0001: Monorepo And Product/Compute Split

## Status

Accepted

## Context

The current SchedulePro application is a Python monolith that mixes UI, persistence, and compute-heavy scheduling logic in one process.

The migration target requires:

- a TypeScript product platform
- better ownership boundaries
- a safe path that does not force immediate algorithm rewrites

## Decision

Use a monorepo with:

- `apps/web` for the Next.js UI
- `apps/api` for the NestJS API
- `apps/worker` for async jobs
- `services/scheduler-engine` for the Python compute service
- `packages/*` for shared TS code with strict boundaries

## Consequences

- platform and compute can evolve independently
- auth and tenancy stay out of the compute service
- scheduling algorithms can be migrated later, not during platform rebuild
