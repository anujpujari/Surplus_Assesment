# Shared helpers for the demo scripts. Requires only curl and docker.
set -euo pipefail
cd "$(dirname "$0")/.."

API="${API_URL:-http://localhost:3000}"
RUN="${RUN:-$(date +%s)}"   # suffix so every demo run uses fresh eventIds

sql() { docker compose exec -T db psql -U webhooks -d webhooks -P pager=off "$@"; }
sqlv() { sql -tAc "$1"; }

post() { # post <eventId> <simulate|""> [orderId] [extra-json-for-data]
  local sim="" ; [ -n "${2:-}" ] && sim=",\"simulate\":\"$2\""
  curl -s -o /dev/null -w '%{http_code}' -X POST "$API/webhooks" -H 'content-type: application/json' \
    -d "{\"eventId\":\"$1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"${3:-ORD-$1}\",\"customerId\":\"CUS-42\"$sim${4:-}}}"
}

status_of() { sqlv "SELECT status FROM webhook_events WHERE event_id = '$1'"; }

wait_for_status() { # wait_for_status <eventId> <regex> <timeoutSeconds>
  local deadline=$(( $(date +%s) + $3 )) s=""
  while [ "$(date +%s)" -lt "$deadline" ]; do
    s="$(status_of "$1")"
    if [[ "$s" =~ $2 ]]; then echo "$s"; return 0; fi
    sleep 1
  done
  echo "timeout waiting for $1 (last status: ${s:-none})" >&2; return 1
}

show_attempts() { # show_attempts <eventId pattern for LIKE>
  sql -c "SELECT e.event_id, a.attempt_number AS \"#\", a.retry_generation AS gen, a.worker_id, a.lease_token AS token,
                 to_char(a.started_at,'HH24:MI:SS.MS') AS started, to_char(a.finished_at,'HH24:MI:SS.MS') AS finished,
                 a.result, left(a.error, 70) AS error
          FROM processing_attempts a JOIN webhook_events e ON e.id = a.webhook_event_id
          WHERE e.event_id LIKE '$1' ORDER BY e.event_id, a.attempt_number"
}

show_events() {
  sql -c "SELECT e.event_id, e.status, e.attempt_count AS total_attempts, e.attempts_in_cycle || '/' || e.max_attempts AS budget,
                 (SELECT count(*) FROM processed_orders p WHERE p.event_id = e.event_id) AS processed_orders
          FROM webhook_events e WHERE e.event_id LIKE '$1' ORDER BY e.event_id"
}

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
