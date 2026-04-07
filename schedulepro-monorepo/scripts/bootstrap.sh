#!/usr/bin/env bash
set -euo pipefail

if [[ ! -f .env && -f .env.example ]]; then
  cp .env.example .env
  echo "Created .env from .env.example"
fi

corepack pnpm install --no-frozen-lockfile
./scripts/run-with-env.sh corepack pnpm --filter @schedulepro/db exec prisma generate
