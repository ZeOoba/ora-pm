#!/usr/bin/env bash
# Tests for scripts/maintenance-schedules.sh. No network: CURL_BIN points at a stub that prints a canned
# body + HTTP code, exactly as `curl -w '\n%{http_code}'`.
# Run: bash scripts/maintenance-schedules.test.sh   (exit 0 = all pass)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fails=0

stub() { # $1 body, $2 http code, $3 curl exit code
  printf '%s\n%s' "$1" "$2" > "$tmp/reply"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" > "%s/args"\ncat "%s/reply"\nexit %s\n' "$tmp" "$tmp" "${3:-0}" > "$tmp/curl"
  chmod +x "$tmp/curl"
}
expect() { # $1 name, $2 expected exit (0|nonzero), $3 text the log must hold, $4 secret (default: secret)
  out=$(CURL_BIN="$tmp/curl" CRON_SECRET="${4-secret}" BASE_URL="https://example.invalid" bash "$here/maintenance-schedules.sh" 2>&1); rc=$?
  ok=1
  if [ "$2" = 0 ]; then [ "$rc" -eq 0 ] || ok=0; else [ "$rc" -ne 0 ] || ok=0; grep -q '^::error::' <<< "$out" || ok=0; fi
  grep -qF -- "$3" <<< "$out" || ok=0
  # Whatever the endpoint answers, neither its text nor the secret may reach the public log.
  if grep -qE 'BODY_MARKER|SECRET_MARKER' <<< "$out"; then ok=0; fi
  if [ "$ok" = 1 ]; then echo "PASS $1"; else echo "FAIL $1 (rc=$rc)"; echo "$out" | sed 's/^/    /'; fails=$((fails+1)); fi
}

stub '{"created":3}' 200
expect "work orders created -> success" 0 "maintenance-schedules: HTTP 200 created=3" SECRET_MARKER
if grep -qx 'https://example.invalid/api/cron/maintenance-schedules' "$tmp/args" && grep -qx 'POST' "$tmp/args" \
   && grep -qx 'Authorization: Bearer SECRET_MARKER' "$tmp/args"; then echo "PASS posts to the endpoint with the secret"; else echo "FAIL request"; fails=$((fails+1)); fi

stub '{"created":0}' 200
expect "a second run the same day creates 0 -> success" 0 "created=0"

rm -f "$tmp/args"
expect "missing secret refuses to run" nonzero "ORA_PM_CRON_SECRET repo secret is not set" ""
if [ -e "$tmp/args" ]; then echo "FAIL called the endpoint without a secret"; fails=$((fails+1)); else echo "PASS no call without a secret"; fi

# Not deployed, or deployed before its migration.
stub '{"error":"BODY_MARKER"}' 404
expect "endpoint not deployed yet (404) fails and says so" nonzero "has no maintenance-schedules endpoint"
stub '<!doctype html><title>BODY_MARKER</title>' 200
expect "the app page instead of the endpoint (200 HTML) fails and says so" nonzero "does not have this endpoint yet"
stub '{"error":"Failed to create scheduled maintenance"}' 500
expect "migration not applied (500) fails and names it" nonzero "apply migration 0047"

stub '{"error":"BODY_MARKER"}' 401
expect "wrong secret (401) fails and names it" nonzero "ORA_PM_CRON_SECRET differs"
stub '{"error":"BODY_MARKER"}' 500
expect "HTTP 500 is a failure" nonzero "HTTP 500 (body withheld)"
stub '{"error":"Too many cron requests"}' 429
expect "HTTP 429 is a failure" nonzero "HTTP 429"
stub '' 000 28
expect "curl transport error is a failure" nonzero "curl transport failure"
stub '{"error":"error code: 1016 BODY_MARKER"}' 500
expect "a Cloudflare code is named, the rest of the body is not" nonzero "Cloudflare error 1016"

stub '{}' 200
expect "empty 2xx object is a failure, not a zero" nonzero "not the response shape"
stub 'null' 200
expect "null is a failure" nonzero "not the response shape"
stub '{"created":null}' 200
expect "a null count is a failure" nonzero "not the response shape"
stub '{"created":"3"}' 200
expect "a count sent as text is a failure" nonzero "not the response shape"
stub '{"created":1e400}' 200
expect "non-finite count is a failure" nonzero "not the response shape"
stub '{"created":-1}' 200
expect "negative count is a failure" nonzero "not the response shape"
stub '{"created":1.5}' 200
expect "fractional count is a failure" nonzero "not the response shape"

echo "---"; [ "$fails" -eq 0 ] && echo "ALL PASS" || echo "$fails FAILED"
exit "$fails"
