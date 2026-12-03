#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The crove-bot image as the worker would run it (#6100, ADR-0052): read-only root, no capabilities, no network, the grant on standard input.
# Usage: tools/ci/bot-image-check.sh <image>
# Every check is an explicit `if ...; then fail` or `|| fail`, so none depends on `set -e`: a `! cmd` or a `test` inside a `set +e` block does not stop a `bash -e` script, which is how a check silently passes.
# No `set -e`: the exit code of the container is the thing under test, so it is read, never left to abort the script.
set -u
set +e

IMAGE="${1:?usage: bot-image-check.sh <image>}"
OUT=''
CODE=0

fail() {
  echo "bot-image-check FAILED: $*" >&2
  exit 1
}

run_bot() {
  docker run -i --rm --read-only --tmpfs /tmp:size=8m,noexec,nosuid --cap-drop ALL --security-opt no-new-privileges:true --network none --memory 128m --pids-limit 64 "$@" "$IMAGE"
}

# run <want-exit-code> <stdin> [extra docker run flags...]: sets OUT (stdout and stderr) and CODE, and fails when the exit code is not the wanted one.
run() {
  local want="$1" input="$2"
  shift 2
  CODE=0
  OUT="$(printf '%s' "$input" | run_bot "$@" 2>&1)" || CODE=$?
  printf '%s\n' "$OUT"
  if [ "$CODE" != "$want" ]; then fail "expected exit $want, got $CODE"; fi
}

must_say() {
  if ! grep -qF -- "$1" <<<"$OUT"; then fail "the output does not say $1"; fi
}

must_not_say() {
  if grep -qiF -- "$1" <<<"$OUT"; then fail "the output contains $1"; fi
}

echo '== a grant that is not valid stops it with 64 and prints nothing of the input'
run 64 '{"version":1,"canary":"CANARY-MALFORMED-GRANT-1234567890"}'
must_say 'GRANT_MALFORMED'
must_not_say 'CANARY-MALFORMED'
run 64 ''
run 64 'not json CANARY-NOT-JSON-123456'
must_not_say 'CANARY-NOT-JSON'

echo '== a valid grant with no chunk endpoint stops it with 78 before any connection, and nothing of it is printed'
expires=$(((($(date +%s)) + 3600) * 1000))
grant="{\"version\":1,\"stream\":{\"serverUrl\":\"wss://rtms.zoom.us/stream\",\"meetingUuid\":\"CANARY-MEETING-UUID-123\",\"streamId\":\"CANARY-STREAM-ID-456\",\"signature\":\"CANARY-SIGNATURE-0123456789abcdef\"},\"sinkToken\":\"CANARY-SINK-TOKEN-0123456789abcdef\",\"expiresAtMs\":$expires,\"maxSeconds\":600}"
run 78 "$grant"
must_say 'SINK_NOT_WIRED'
must_not_say 'CANARY'
must_not_say 'rtms.zoom.us'

echo '== an address outside the allowlist is refused as malformed input (64)'
run 64 "${grant//rtms.zoom.us/evil.example}"
must_not_say 'CANARY'
must_not_say 'evil.example'

echo '== an allowlist entry that would allow a whole registry stops it at start (64)'
run 64 "$grant" -e BOT_ALLOWED_HOSTS=.com
must_not_say 'CANARY'

echo '== no database client, no kernel code, no database driver anywhere under /app, no credential variable'
if ! docker run --rm --read-only --cap-drop ALL --entrypoint sh "$IMAGE" -c '
  for path in /app/apps/kernel /app/apps/app /app/packages /app/modules /app/supabase /app/apps/bot/test; do
    if [ -e "$path" ]; then echo "unexpected in the image: $path"; exit 1; fi
  done
  hits="$(find /app /usr/local/lib/node_modules /usr/local/bin /usr/bin /usr/local/sbin \( -name pg -o -name "pg-*" -o -name postgres -o -name "postgres*" -o -name kysely -o -name "@supabase" -o -name psql -o -name pg_dump -o -name pg_isready \) 2>/dev/null | head -5)"
  if [ -n "$hits" ]; then echo "database client or driver in the image:"; echo "$hits"; exit 1; fi
  if grep -rIlE "(from|import|require)[ (]*[[:punct:]](pg|postgres|kysely|@supabase/)" /app 2>/dev/null | head -1 | grep -q .; then echo "a source file under /app imports a database driver"; exit 1; fi
  if env | grep -Eq "^(DATABASE_URL|PG|POSTGRES|AUTH_|AI_|CREDENTIAL_|ZOOM_|S3_|AWS_)"; then echo "a credential variable is set in the image"; exit 1; fi
  exit 0
'; then fail 'the image holds a database client, kernel code or a credential'; fi

echo '== it declares no port and does not run as root'
ports="$(docker inspect --format '{{json .Config.ExposedPorts}}' "$IMAGE")" || fail 'docker inspect failed'
echo "exposed ports: $ports"
if [ "$ports" != 'null' ]; then fail "the image declares a port: $ports"; fi
user="$(docker inspect --format '{{.Config.User}}' "$IMAGE")" || fail 'docker inspect failed'
if [ "$user" != 'node' ]; then fail "the image runs as '$user', not node"; fi

echo 'bot-image-check OK'
