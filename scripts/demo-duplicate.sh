#!/usr/bin/env bash
# Same eventId delivered 25 times simultaneously (with differing payloads) + 5 more afterwards.
source "$(dirname "$0")/lib.sh"
EVT="evt_dup_$RUN"

say "Sending $EVT 25 times concurrently, each with a different payload"
for i in $(seq 1 25); do ( post "$EVT" "ok" "ORD-DUP-$RUN" ",\"delivery\":$i"; echo ) & done | sort | uniq -c | sed "s/^/  responses: /"
wait
say "Sending it 5 more times sequentially"
for i in $(seq 26 30); do printf '%s ' "$(post "$EVT" "ok" "ORD-DUP-$RUN" ",\"delivery\":$i")"; done; echo

wait_for_status "$EVT" 'SUCCEEDED|FAILED' 30 >/dev/null
say "Result: one webhook_events row, one processed_orders row"
sql -c "SELECT count(*) AS webhook_events_rows, payload->'data'->>'delivery' AS stored_delivery
        FROM webhook_events WHERE event_id = '$EVT' GROUP BY 2"
sql -c "SELECT order_id, event_id, processed_at FROM processed_orders WHERE event_id = '$EVT'"
