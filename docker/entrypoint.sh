#!/usr/bin/env bash
# Runs database migrations, then starts the requested process(es).
#   RUN_MIGRATIONS=false  skip `prisma migrate deploy` (default: run it)
#   command: all | api | worker | video-worker
set -euo pipefail

mode="${1:-all}"

if [[ "${RUN_MIGRATIONS:-true}" == "true" && ( "$mode" == "all" || "$mode" == "api" ) ]]; then
  if [[ -z "${DATABASE_URL:-}" ]]; then
    echo "DATABASE_URL is not set; cannot run migrations." >&2
    exit 1
  fi
  # Safe with several replicas: Prisma takes a Postgres advisory lock.
  node node_modules/prisma/build/index.js migrate deploy
fi

case "$mode" in
  api)          exec node dist/server.js ;;
  worker)       exec node dist/emails/worker.js ;;
  video-worker) exec node dist/modules/course/video.worker.js ;;
  all)
    pids=()
    node dist/server.js & pids+=($!)
    node dist/emails/worker.js & pids+=($!)
    node dist/modules/course/video.worker.js & pids+=($!)

    shutdown() { kill -TERM "${pids[@]}" 2>/dev/null || true; }
    trap shutdown TERM INT

    # If any process exits, stop the others so the container restarts as a whole.
    status=0
    wait -n "${pids[@]}" || status=$?
    shutdown
    wait || true
    exit "$status"
    ;;
  *)
    exec "$@"
    ;;
esac
