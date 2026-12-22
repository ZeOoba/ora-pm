#!/usr/bin/env bash
# Daily trigger for POST /api/cron/maintenance-schedules: creates the work orders that recurring
# maintenance has made due. Invoked by .github/workflows/maintenance-schedules.yml; tested by
# scripts/maintenance-schedules.test.sh (CURL_BIN stub, no network). Same rules as
# scripts/delinquency-backup.sh.
#
# Safe to run any number of times a day: each due date of a schedule creates one work order, ever
# (0047), so a second run creates 0. A missed day is caught up by the next run. It contacts no tenant
# and no vendor: the endpoint only writes work orders, which staff see in the app.
#
# The response body is never printed (this repo is public, so is the log). Only the counter is.
set -uo pipefail

: "${BASE_URL:=https://ora-pm.pages.dev}"
: "${CURL_BIN:=curl}"

if [ -z "${CRON_SECRET:-}" ]; then
  echo "::error::ORA_PM_CRON_SECRET repo secret is not set -- refusing to run"
  exit 1
fi

resp=$("$CURL_BIN" -sS --max-time 280 -X POST "${BASE_URL}/api/cron/maintenance-schedules" \
         -H "Authorization: Bearer ${CRON_SECRET}" \
         -H "Content-Type: application/json" \
         -w '\n%{http_code}') || { echo "::error::curl transport failure (exit $?) -- outcome unknown, check the Worker log. Running it again is safe."; exit 1; }

code=$(printf '%s' "$resp" | tail -n1)
body=$(printf '%s' "$resp" | sed '$d')

case "$code" in
  2[0-9][0-9]) ;;
  *)
    echo "::error::maintenance-schedules -> HTTP $code (body withheld)"
    # Fixed texts chosen by the status code and by silent matches on the body, never the body itself.
    # Here-strings, not pipes, feed `grep -q` so pipefail cannot turn an early-exit match into a miss.
    if [ "$code" = 404 ]; then
      echo "::error::HTTP 404 = the production app has no maintenance-schedules endpoint. Deploy the version that adds it (main), after applying migration 0047."
    elif [ "$code" = 401 ]; then
      echo "::error::HTTP 401 = the repo secret ORA_PM_CRON_SECRET differs from the CRON_SECRET of the production app (README, Rotating CRON_SECRET)."
    elif grep -qF 'Failed to create scheduled maintenance' <<< "$body"; then
      # The route's own message for any database error it does not explain, a missing function included.
      echo "::error::The app ran but the database refused. If this is the first run, apply migration 0047 (supabase/migrations/0047_work_orders.sql). Otherwise read the Pages Functions log and check that the Supabase project is not paused."
    fi
    cf=$(grep -oE 'error code: 1[0-9]{3}([^0-9.]|$)' <<< "$body" | head -n1 | grep -oE '1[0-9]{3}' || true)
    if [ -n "$cf" ]; then
      echo "::error::Cloudflare error $cf in the response: an edge or Worker-runtime error, failing layer not identified. Check the Pages Functions log and the Supabase project status."
    fi
    exit 1 ;;
esac

# Strict shape check, as in delinquency-backup.sh: a 2xx that is not {"created": <whole number>} (a login
# page, `{}`, a renamed field) is a FAILURE. The final grep admits only digits, so nothing but the count
# can reach the log (tests/unit/workflow-log-egress.test.ts enforces this).
created=$(printf '%s' "$body" | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    let j; try { j = JSON.parse(s) } catch { process.exit(1) }
    if (j === null || typeof j !== "object" || !Number.isFinite(j.created)) process.exit(1)
    process.stdout.write(`${j.created}`)
  })' | grep -oE '^[0-9]+$') || { echo "::error::maintenance-schedules -> HTTP $code but body is not the response shape (need a whole number in created). An HTML page here usually means the production app does not have this endpoint yet."; exit 1; }

echo "maintenance-schedules: HTTP $code created=$created"
