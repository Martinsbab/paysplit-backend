#!/bin/sh
set -e

# Apply pending, additive migrations before starting the API.
echo "Applying database migrations..."
npx prisma migrate deploy

echo "Starting PaySplit API..."
exec node dist/server.js
