#!/bin/sh
set -e

echo "=== Running Prisma db push ==="
cd /app
pnpm --filter @schedulepro/db exec prisma db push --skip-generate
echo "=== Prisma db push complete ==="

echo "=== Starting API ==="
cd /app/apps/api
exec node --loader ts-node/esm --require reflect-metadata src/main.ts
