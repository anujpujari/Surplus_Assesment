#!/usr/bin/env bash
# Several slow events: both worker containers process different events at the same time.
source "$(dirname "$0")/lib.sh"

say "Sending 6 events with simulate=slow:8"
for i in 1 2 3 4 5 6; do post "evt_par_${RUN}_$i" "slow:8" >/dev/null; done
sleep 3
say "While they run: who holds which event?"
sql -c "SELECT event_id, status, locked_by, lease_token, to_char(lease_expires_at,'HH24:MI:SS') AS lease_until
        FROM webhook_events WHERE event_id LIKE 'evt_par_${RUN}_%' ORDER BY event_id"
for i in 1 2 3 4 5 6; do wait_for_status "evt_par_${RUN}_$i" 'SUCCEEDED' 60 >/dev/null; done
say "Attempt history: overlapping start/finish times on different workers"
show_attempts "evt_par_${RUN}_%"
sql -c "SELECT worker_id, count(*) AS events, min(started_at)::time(0) AS first_start, max(finished_at)::time(0) AS last_finish
        FROM processing_attempts a JOIN webhook_events e ON e.id = a.webhook_event_id
        WHERE e.event_id LIKE 'evt_par_${RUN}_%' GROUP BY worker_id"
