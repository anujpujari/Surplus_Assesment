#!/usr/bin/env bash
# always_fail -> MAX_ATTEMPTS failures, then FAILED and retries stop. Then a manual retry.
source "$(dirname "$0")/lib.sh"
EVT="evt_perm_$RUN"
OVER="evt_over_$RUN"

say "Sending $EVT (always_fail) and $OVER (fail_then_succeed:50, far above the retry cap)"
post "$EVT" "always_fail"; echo
post "$OVER" "fail_then_succeed:50"; echo
echo "Waiting for the retry budget to be used up (backoff 2s,4s,8s,16s with MAX_ATTEMPTS=5)..."
wait_for_status "$EVT" 'FAILED' 120
wait_for_status "$OVER" 'FAILED' 120
show_attempts "evt_%_$RUN"
show_events "evt_%_$RUN"

say "Retries have stopped: attempt count is unchanged 10s later"
sleep 10
show_events "evt_%_$RUN"

say "Manual retry of $EVT: fresh budget, attempt numbers continue"
curl -s -X POST "$API/events/$EVT/retry" -o /dev/null -w 'HTTP %{http_code}\n'
wait_for_status "$EVT" 'FAILED' 120
show_attempts "$EVT"
say "Only FAILED events can be retried: a SUCCEEDED event is rejected with 409"
OK="evt_ok_$RUN"; post "$OK" "ok" >/dev/null; wait_for_status "$OK" 'SUCCEEDED' 30 >/dev/null
curl -s -X POST "$API/events/$OK/retry" -w '\nHTTP %{http_code}\n'
