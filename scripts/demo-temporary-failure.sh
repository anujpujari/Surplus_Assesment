#!/usr/bin/env bash
# fail_then_succeed:2 -> two failed attempts with exponential backoff, then success.
source "$(dirname "$0")/lib.sh"
EVT="evt_temp_$RUN"

say "Sending $EVT with simulate=fail_then_succeed:2"
post "$EVT" "fail_then_succeed:2"; echo
wait_for_status "$EVT" 'SUCCEEDED|FAILED' 60
show_attempts "$EVT"
show_events "$EVT"
echo "Note the growing gap between attempts (exponential backoff with jitter)."
