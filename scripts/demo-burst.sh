#!/usr/bin/env bash
# 500 events at once (mixed simulations). The API stays responsive; all reach a terminal state.
source "$(dirname "$0")/lib.sh"
N="${N:-500}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

for i in $(seq 1 "$N"); do
  case $(( i % 20 )) in
    0) sim="always_fail" ;; 1|2) sim="fail_then_succeed:1" ;; 3) sim="slow:1" ;; *) sim="ok" ;;
  esac
  echo "evt_burst_${RUN}_$i $sim"
done > "$TMP/events"

say "Submitting $N events with 50 concurrent connections"
# Probe API latency while the burst is in flight.
( for _ in $(seq 1 10); do curl -s -o /dev/null -w '%{time_total}\n' "$API/health"; sleep 0.3; done > "$TMP/latency" ) &
SECONDS=0
export API
xargs -P 50 -L 1 sh -c 'curl -s -o /dev/null -w "%{http_code}\n" -X POST "$API/webhooks" -H "content-type: application/json" \
  -d "{\"eventId\":\"$0\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-$0\",\"simulate\":\"$1\"}}"' \
  < "$TMP/events" | sort | uniq -c
wait
echo "All $N requests answered in ~${SECONDS}s"
echo "GET /health latency during the burst (s): $(sort -n "$TMP/latency" | tr '\n' ' ')"

say "Waiting for every event to reach SUCCEEDED or FAILED"
for _ in $(seq 1 180); do
  OPEN=$(sqlv "SELECT count(*) FROM webhook_events WHERE event_id LIKE 'evt_burst_${RUN}_%' AND status NOT IN ('SUCCEEDED','FAILED')")
  printf '\r  non-terminal: %-5s' "$OPEN"
  [ "$OPEN" = "0" ] && break
  sleep 1
done; echo
sql -c "SELECT status, count(*) FROM webhook_events WHERE event_id LIKE 'evt_burst_${RUN}_%' GROUP BY status"
sql -c "SELECT count(*) AS processed_orders,
               count(DISTINCT p.event_id) AS distinct_events
        FROM processed_orders p WHERE p.event_id LIKE 'evt_burst_${RUN}_%'"
sql -c "SELECT a.worker_id, count(*) AS attempts FROM processing_attempts a
        JOIN webhook_events e ON e.id = a.webhook_event_id
        WHERE e.event_id LIKE 'evt_burst_${RUN}_%' GROUP BY a.worker_id"
