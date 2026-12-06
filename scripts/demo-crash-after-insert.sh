#!/usr/bin/env bash
# The brief's hardest case: a worker dies AFTER writing processed_orders but BEFORE marking the
# event complete. A chaos worker (CHAOS_EXIT_AFTER_BUSINESS_INSERT=1) calls process.exit inside
# the success transaction, right after the INSERT. Postgres rolls the INSERT back; recovery
# later writes exactly one row.
source "$(dirname "$0")/lib.sh"
EVT="evt_chaos_$RUN"
cleanup() { docker rm -f rwp-chaos-worker >/dev/null 2>&1 || true; docker compose start worker-1 worker-2 >/dev/null 2>&1 || true; }
trap cleanup EXIT

say "Stopping the normal workers and starting a chaos worker"
docker compose stop worker-1 worker-2 >/dev/null 2>&1
docker compose run -d --no-deps --name rwp-chaos-worker \
  -e WORKER_ID=chaos-worker -e CHAOS_EXIT_AFTER_BUSINESS_INSERT=1 worker-1 >/dev/null

post "$EVT" "ok" >/dev/null
echo "Chaos worker exit code: $(docker wait rwp-chaos-worker)"
docker logs rwp-chaos-worker 2>&1 | grep -E 'CHAOS' | tail -1

say "State right after the crash: no business row was committed"
show_events "$EVT"
sql -c "SELECT locked_by, lease_token, lease_expires_at FROM webhook_events WHERE event_id = '$EVT'"

say "Starting the normal workers; they reap the expired lease and finish the event"
docker compose start worker-1 worker-2 >/dev/null 2>&1
wait_for_status "$EVT" 'SUCCEEDED|FAILED' 90
show_attempts "$EVT"
show_events "$EVT"
