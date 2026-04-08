#!/bin/sh
set -e

echo "=== Waiting for database ==="
for i in 1 2 3 4 5 6 7 8 9 10; do
  if cd /app && pnpm --filter @schedulepro/db exec prisma db push --skip-generate 2>/dev/null; then
    echo "=== Prisma db push complete ==="
    break
  fi
  echo "DB not ready, retrying in 2s... ($i/10)"
  sleep 2
done

echo "=== Starting API ==="
cd /app/apps/api
exec node --loader ts-node/esm --require reflect-metadata src/main.ts
