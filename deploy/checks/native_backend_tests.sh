#!/usr/bin/env bash
# Per-push backend tests outside the images (D469): one group of N, two workers, against the
# job's Postgres/Redis services. Usage: native_backend_tests.sh GROUPS (shard from BACKEND_CHECK_SHARD).
set -euo pipefail
groups="$1"
python3 deploy/checks/create_check_env.py backend/.env.ci
# Exactly the api container's environment, pointed at the services on loopback.
eval "$(docker compose --env-file backend/.env.ci config --format json | python3 -c '
import json, os, shlex, sys
env = json.load(sys.stdin)["services"]["api"]["environment"]
env.update(POSTGRES_HOST="127.0.0.1", POSTGRES_PORT="5432", DJANGO_CACHE_URL="redis://127.0.0.1:6379/1",
           CELERY_BROKER_URL="redis://127.0.0.1:6379/0", ARTIFACT_LOCAL_ROOT=os.environ["RUNNER_TEMP"] + "/artifacts")
print("\n".join(f"export {key}={shlex.quote(str(value))}" for key, value in env.items()))')"
mkdir -p -m 700 "$ARTIFACT_LOCAL_ROOT"
# Throwaway CI database: skip WAL flushes (tests commit thousands of small transactions).
docker exec "$POSTGRES_CONTAINER" psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c 'ALTER SYSTEM SET fsync = off' -c 'ALTER SYSTEM SET synchronous_commit = off' \
  -c 'ALTER SYSTEM SET full_page_writes = off' -c 'SELECT pg_reload_conf()'
cd backend
# The image collects static files at build time; admin pages render through the manifest.
python manage.py collectstatic --noinput --verbosity 0
python manage.py test accounts config tenancy jobs providers integrations --noinput --durations 20 --timing \
  --parallel 2 --testrunner config.sharded_test_runner.ShardedDiscoverRunner \
  --shards "$groups" --shard "$BACKEND_CHECK_SHARD"
