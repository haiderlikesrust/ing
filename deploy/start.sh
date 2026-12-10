#!/bin/sh
# Container entrypoint. Node runs as PID 1 (exec), so it receives SIGTERM and can hand over cleanly.
set -e
if [ "$ROLE" = "keeper" ]; then
  exec node apps/keeper/src/index.ts
fi
node deploy/publish-static.mjs
exec node apps/server/src/index.ts
