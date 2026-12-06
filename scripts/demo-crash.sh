#!/usr/bin/env bash
# docker kill the worker that is processing a slow event; the other worker recovers it.
source "$(dirname "$0")/lib.sh"
EVT="evt_crash_$RUN"

say "Sending $EVT with simulate=slow:20 (longer than LEASE_TIMEOUT_MS=15s)"
post "$EVT" "slow:20"; echo
wait_for_status "$EVT" 'PROCESSING' 30 >/dev/null
OWNER="$(sqlv "SELECT locked_by FROM webhook_events WHERE event_id = '$EVT'")"
sql -c "SELECT event_id, status, locked_by, lease_token, lease_expires_at FROM webhook_events WHERE event_id = '$EVT'"

say "docker kill rwp-$OWNER  (SIGKILL: no cleanup, heartbeats simply stop)"
docker kill "rwp-$OWNER" >/dev/null
KILLED_AT=$(date +%s)

echo "Waiting for the lease to expire and another worker to reclaim it..."
wait_for_status "$EVT" 'SUCCEEDED|FAILED' 120
echo "Recovered and finished $(( $(date +%s) - KILLED_AT ))s after the kill."
show_attempts "$EVT"
show_events "$EVT"

say "Restarting rwp-$OWNER"
docker compose up -d "$OWNER" >/dev/null 2>&1 && echo "restarted"
