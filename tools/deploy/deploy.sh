#!/usr/bin/env bash
# Deploys a Ludy release to a single docker compose host, and rolls it back (issue #56, docs/runbooks/deploy.md).
# Runs on the host. The deploy workflow (.github/workflows/deploy.yml) uploads it with the release's
# docker-compose.yml and runs it over SSH; it also installs itself as <dir>/.deploy/deploy.sh, so an operator can
# roll back from a shell on the host with one command.
#
#   deploy.sh deploy --release <id> --image <repo@sha256:...> --extract-image <repo@sha256:...>
#                    --media-image <repo@sha256:...> --compose <file>
#                    [--build <id>] [--auth-settings <file>] [--modules <list>] [--meetings-ai-settings <file>] [--mcp-oauth-settings <file>] [--agent-gateway-settings <file>] [--external-org-sync-settings <file>] [--legal-settings <file>]
#                    [--dir <dir>] [--env-file <file>]
#                    [--registry <host> --registry-user <user> --registry-password-stdin]
#   deploy.sh rollback [--dir <dir>] [--env-file <file>]
#   deploy.sh reload-api [--dir <dir>] [--env-file <file>]
#   deploy.sh status   [--dir <dir>]
#   deploy.sh smoke <base url> [build id]
#   deploy.sh check-app-build <app url> <expected build> [api url]
#   deploy.sh check-auth-settings <file>
#   deploy.sh check-modules <list>
#   deploy.sh check-meetings-ai <file>
#   deploy.sh check-mcp-oauth <file>
#   deploy.sh check-agent-gateway <file>
#   deploy.sh check-external-org-sync <file>
#   deploy.sh check-legal-settings <file>
#
# compose.pilot.yml (the pilot's split API and worker, #2133) is taken from the directory of the --compose file and
# staged with the release; the host chooses the layout by listing it in COMPOSE_FILE of the env file. A --compose file
# with no sibling falls back to the copy on the host, or stops before pulling when there is none.
#
# --auth-settings (#2704, "The pilot's identity provider settings" below): writes the pilot's remote identity provider settings
# into the env file, after a dated private copy of it, and puts that copy back when the deploy fails or the release is
# rolled back. --modules (#3531): writes LUDY_MODULES=<list> into the env file with the same single dated backup and
# rollback behavior. --meetings-ai-settings (#7037): writes the allowlisted meetings AI settings (MEETINGS_SUMMARY,
# MEETINGS_TRANSCRIBE, TRANSCRIBE_BASE_URL, TRANSCRIBE_MODEL, TRANSCRIBE_API_MODE, AI_PRICE_AUDIO_PER_MIN, and optional
# TRANSCRIBE_API_KEY) into the env file, composing into the same single dated backup and rollback behavior. Without them
# the env file is never edited (apart from the context token key).
#
# Smoke: the checks a user needs to sign in (health, readiness, config, Supabase Auth, the sign-in page), and, with
# SMOKE_EMAIL, SMOKE_PASSWORD and SMOKE_ORG set, an account step that signs in and uploads one synthetic e-invoice
# (see smoke_account). Without them it says the account step is skipped. With a build id (#892: the git SHA the image
# was built from, its LUDY_BUILD) it also checks that /version reports that build and no missing migration, so an
# old container that still answers fails the test. A deploy given --build checks the same, and so does a rollback to
# a release that was deployed with one; a release without a build id (deployed before /version) skips that step.
#
# Deploy: pull the three images by digest, start the database, make the context token key when the env file has none and
# count the plain idempotency rows (#3282), run `migrate`, start Supabase Auth and run `auth-grants`,
# start the other services, then the app: the worker before the API when they run as separate services (`worker`
# and `api`), else the all-in-one `ludy` service. It waits for /readyz (every committed migration in the ledger,
# Supabase Auth grants in place) and runs the smoke test. When anything after the migration fails, it rolls back to
# the release that ran before and exits 1.
#
# Rollback restores images and compose files only. Migrations are forward only: the schema stays where the newer
# release left it, so every migration must keep the previous release working (expand, then contract in a later
# release; plan §3.5).
#
# Order of separate services (plan §3.5, #1965): toward a newer build the worker before the API, toward an older one
# the API before the worker, so a newer API does not serve beside an older worker (whose work it may not know; its
# /readyz answers 503 worker_build then, #1952). A build is older by the build time its image carries
# (LUDY_BUILD_TIME, the commit's date, recorded as BUILD_EPOCH in release.env), so a deploy of an older tag rolls the
# API first and the rollback from it the worker first; between releases without one (images from before #1952), by
# the time each was deployed (STAGED_AT).
#
# Exit codes: 0 done; 1 the deploy failed and the previous release runs again (or nothing was changed); 2 bad usage
# or configuration; 3 the deploy failed and so did the rollback: the instance needs an operator.
#
# Needs bash 4+, curl and docker with the compose plugin (v2.24 or newer, for `!reset`).
set -euo pipefail

readonly EXIT_FAILED=1 EXIT_USAGE=2 EXIT_ROLLBACK_FAILED=3

# Git Bash on Windows (the tests) rewrites arguments that look like paths; Linux ignores these.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

# The env file is the one source of the context token key (#3282): a variable of the SSH session would win over the file in
# compose's interpolation, and `migrate` would install a key the file does not hold.
unset LUDY_CONTEXT_TOKEN_KEY CROVE_CONTEXT_TOKEN_KEY

DIR_FROM_CLI=0
ENV_FROM_CLI=0
DEPLOY_DIR="${LUDY_DEPLOY_DIR:-/opt/ludy}"
ENV_FILE="${LUDY_ENV_FILE:-}"
# Seconds: `docker compose up --wait` per step (Supabase Auth may migrate for minutes on an upgrade), /readyz, and
# how long a separate worker must stay running before the API is rolled.
WAIT_TIMEOUT="${LUDY_WAIT_TIMEOUT:-600}"
READY_TIMEOUT="${LUDY_READY_TIMEOUT:-300}"
WORKER_SETTLE="${LUDY_WORKER_SETTLE:-15}"
# Seconds to wait after /readyz turns 200 during zero-downtime API reloads so Caddy's fail_duration (5s) and active
# health check (2s interval) both clear before the peer container is recreated or stopped (#14109). Read from shell or
# ENV_FILE via setting_value_nonempty inside roll_api_rolling().
CADDY_HEALTH_SETTLE_DEFAULT=7
# Release directories kept on the host (the current and previous ones are never removed).
KEEP_RELEASES="${LUDY_KEEP_RELEASES:-5}"
# Dated copies of the env file kept next to it (the newest, and the one a rollback needs).
KEEP_ENV_BACKUPS="${LUDY_KEEP_ENV_BACKUPS:-5}"
# Base URL of the smoke test on the host; default: the loopback port the API service publishes.
SMOKE_URL="${LUDY_SMOKE_URL:-}"
# Seconds the account step of the smoke test waits for the worker to turn its upload into a proposal.
SMOKE_POLL_SECONDS="${LUDY_SMOKE_POLL_SECONDS:-120}"
# Seconds check-app-build waits for the static web host to serve the bundle matching /version (#3580).
APP_BUILD_TIMEOUT="${LUDY_APP_BUILD_TIMEOUT:-600}"
APP_BUILD_POLL="${LUDY_APP_BUILD_POLL:-15}"

# Output may go to an SSH session that has dropped (see the signal traps in main): a failed write never stops a
# deploy halfway.
log() { printf '[deploy] %s\n' "$*" 2>/dev/null || true; }
err() { printf '[deploy] ERROR: %s\n' "$*" >&2 2>/dev/null || true; }
die() {
  err "$2"
  exit "$1"
}

# A release id becomes a directory name and a log field: letters, digits, dot, dash and underscore only.
valid_release() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; }
# An image pinned by digest: registry/name@sha256:<64 hex>, with an optional tag before the digest.
valid_image() { [[ "$1" =~ ^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$ ]]; }
# Allowed db image when compose.wal.yml is active (#2156): local build (ludy-db:local, or legacy crove-db:local)
# or pinned by digest; any other tag would be pulled by `up --no-build` when missing.
valid_wal_db_image() { [ "$1" = ludy-db:local ] || [ "$1" = crove-db:local ] || valid_image "$1"; }
# A build id (#892): the git SHA the image was built from, or another id of letters, digits, dot, dash and underscore.
valid_build() { [[ "$1" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; }
# An absolute path with no spaces or shell characters (it is written into generated files and the history log).
valid_path() { [[ "$1" =~ ^/[A-Za-z0-9._/@+-]*$ || "$1" =~ ^[A-Za-z]:/[A-Za-z0-9._/@+-]*$ ]]; }

# Available modules (must match AVAILABLE_MODULES in apps/kernel/src/config.ts).
AVAILABLE_MODULES=(kernel finance social ads crm notes hr meetings projects sign email analytics messenger mail)
MODULES_RE='^[a-z][a-z0-9_]{0,31}(,[a-z][a-z0-9_]{0,31}){0,13}$'

# modules_validate <list>: checks a comma-separated list of 1 to 14 unique module names using shell builtins only.
modules_validate() {
  local LC_ALL=C raw="${1-}" rest item known seen='' avail
  if [ -z "$raw" ] || [ "${#raw}" -gt 420 ]; then
    err 'module list must be 1 to 14 comma-separated lowercase module names'
    return 1
  fi
  case "$raw" in
    *$'\n'* | *$'\r'* | ,* | *, | *,,*)
      err 'module list must be 1 to 14 comma-separated lowercase module names with no spaces, line breaks or empty entries'
      return 1
      ;;
  esac
  if [[ "$raw" =~ [[:space:]] ]] || [[ ! "$raw" =~ $MODULES_RE ]]; then
    err 'module list must be 1 to 14 comma-separated lowercase module names (no spaces, quotes or shell characters)'
    return 1
  fi
  rest="$raw"
  while :; do
    item="${rest%%,*}"
    known=0
    for avail in "${AVAILABLE_MODULES[@]}"; do
      if [ "$item" = "$avail" ]; then
        known=1
        break
      fi
    done
    if ((known == 0)); then
      err "unknown module '$item' (available: ${AVAILABLE_MODULES[*]})"
      return 1
    fi
    case ",$seen," in
      *",$item,"*)
        err "duplicate module '$item' in module list"
        return 1
        ;;
    esac
    seen+="${seen:+,}$item"
    [ "$rest" != "$item" ] || break
    rest="${rest#*,}"
  done
}

# ---------------------------------------------------------------------------------------------------------------
# Smoke test: what a user needs to sign in. Used on the host (loopback) and by the workflow (public URL).

# smoke_get <url>: prints the body; fails on a connection error, a timeout or a status of 400 or more.
smoke_get() { curl --silent --show-error --fail --location --max-time 15 "$1"; }

# smoke_body <url> <text>: the answer is a success and contains <text>.
smoke_body() {
  local body
  body="$(smoke_get "$1")" || return 1
  [[ "$body" == *"$2"* ]]
}

# The sign-in page: the app shell, and the first script bundle it loads.
smoke_login() {
  local base="$1" page asset
  page="$(smoke_get "$base/login")" || return 1
  [[ "$page" == *'id="root"'* ]] || return 1
  asset="$(grep -o 'src="/assets/[^"]*\.js"' <<<"$page" | head -n 1 | sed 's/^src="//; s/"$//')"
  [ -n "$asset" ] && smoke_get "$base$asset" >/dev/null
}

# The account step (#690): sign in with a password, upload one synthetic e-invoice into the smoke org, wait until the
# worker extracts it into a proposal, then reject that proposal so the smoke org's inbox stays empty. It runs only
# where SMOKE_EMAIL and SMOKE_PASSWORD are set: the workflow's public smoke test, from the environment's secrets
# (docs/runbooks/deploy.md, "Smoke account"). SMOKE_ORG is the smoke org's slug. Needs jq.
#
# Neither the password nor the access token is ever on a command line: the sign-in body is built by jq from the
# environment and piped to curl, and the token goes to curl in a header file only this user can read.

# The synthetic e-invoice: a fixed fake seller and buyer (tax codes that fail the checksum, so they belong to nobody)
# and a number from the clock, so each run files a new document instead of a duplicate of the last one.
smoke_invoice() {
  local number="$1" day="$2"
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<HDon>
  <DLHDon Id="data">
    <TTChung>
      <PBan>2.1.0</PBan><THDon>HÓA ĐƠN GIÁ TRỊ GIA TĂNG</THDon><KHMSHDon>1</KHMSHDon><KHHDon>C26SMK</KHHDon>
      <SHDon>$number</SHDon><NLap>$day</NLap><DVTTe>VND</DVTTe><TGia>1</TGia><HTTToan>TM/CK</HTTToan>
    </TTChung>
    <NDHDon>
      <NBan><Ten>CÔNG TY KIỂM THỬ TRIỂN KHAI</Ten><MST>0101234564</MST><DChi>1 Đường Mẫu, Hà Nội</DChi></NBan>
      <NMua><Ten>TỔ CHỨC KIỂM THỬ LUDY</Ten><MST>0309876546</MST><DChi>2 Đường Thử, TP Hồ Chí Minh</DChi></NMua>
      <DSHHDVu>
        <HHDVu>
          <TChat>1</TChat><STT>1</STT><THHDVu>Kiểm thử sau triển khai</THHDVu><DVTinh>Lần</DVTinh>
          <SLuong>1</SLuong><DGia>100000</DGia><ThTien>100000</ThTien><TSuat>10%</TSuat>
        </HHDVu>
      </DSHHDVu>
      <TToan>
        <THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>100000</ThTien><TThue>10000</TThue></LTSuat></THTTLTSuat>
        <TgTCThue>100000</TgTCThue><TgTThue>10000</TgTThue><TgTTTBSo>110000</TgTTTBSo>
        <TgTTTBChu>Một trăm mười nghìn đồng</TgTTTBChu>
      </TToan>
    </NDHDon>
  </DLHDon>
</HDon>
EOF
}

# smoke_version <base> <build>: /version reports this build and no committed migration missing from the ledger.
smoke_version() {
  local body
  body="$(smoke_get "$1/version")" || return 1
  if [[ "$body" != *"\"build\":\"$2\""* || "$body" != *'"migrationsMissing":[]'* ]]; then
    err "smoke: expected build $2 with no missing migration; /version answered: ${body:0:500}"
    return 1
  fi
}

smoke_get_nocache() {
  curl -q --silent --show-error --fail --globoff --location --max-redirs 0 --proto '=http,https' --proto-redir '=http,https' --max-time 15 \
    --header 'Cache-Control: no-cache' --header 'Pragma: no-cache' -- "$1"
}

CHECK_APP_OBSERVED='none'
check_app_build_probe() {
  local app_url="$1" expected="$2" work="$3"
  local page raw_assets asset jsfile count=0 seen='' queued='' boot_seen=0 found_key='' found_val='' chunk_refs='' ref=''
  CHECK_APP_OBSERVED='none'
  rm -f "$work"/*.js

  page="$(smoke_get_nocache "$app_url/login")" || {
    CHECK_APP_OBSERVED='request failed'
    return 1
  }
  if [[ "$page" != *'id="root"'* ]]; then
    CHECK_APP_OBSERVED='missing root shell'
    return 1
  fi

  raw_assets="$(printf '%s' "$page" | grep -oE '(src|href)=["'\'']/assets/(h/)?[A-Za-z0-9._-]+\.js["'\'']' | sed -E 's/^(src|href)=["'\'']//; s/["'\'']$//' || true)"
  if [ -z "$raw_assets" ]; then
    CHECK_APP_OBSERVED='no script bundle in HTML'
    return 1
  fi

  while IFS= read -r asset; do
    [ -n "$asset" ] || continue
    [[ "$asset" =~ ^/assets/(h/)?[A-Za-z0-9._-]+\.js$ ]] && [[ "$asset" != *..* ]] || continue
    if [ "$asset" = '/assets/theme-boot.js' ]; then
      boot_seen=1
      continue
    fi
    case " $queued " in *" $asset "*) ;; *) queued="${queued:+$queued }$asset" ;; esac
  done <<<"$raw_assets"
  if ((boot_seen)) && [ -z "$queued" ]; then
    queued='/assets/theme-boot.js'
  fi
  if [ -z "$queued" ]; then
    CHECK_APP_OBSERVED='no script bundle in HTML'
    return 1
  fi

  local key_re='VITE_BUILD["'\''`]?[[:space:]]*[:=][[:space:]]*["'\''`][^"'\''`]{0,64}["'\''`]'
  while [ -n "$queued" ] && ((count < 50)); do
    asset="${queued%% *}"
    if [ "$asset" = "$queued" ]; then queued=''; else queued="${queued#* }"; fi
    [[ "$asset" =~ ^/assets/(h/)?[A-Za-z0-9._-]+\.js$ ]] && [[ "$asset" != *..* ]] || continue
    case " $seen " in *" $asset "*) continue ;; esac
    seen="${seen:+$seen }$asset"
    count=$((count + 1))

    jsfile="$work/asset-$count.js"
    if ! smoke_get_nocache "$app_url$asset" >"$jsfile"; then
      if [ "$CHECK_APP_OBSERVED" = none ]; then CHECK_APP_OBSERVED="asset fetch failed ($asset)"; fi
      continue
    fi

    found_key="$(grep -oE "$key_re" "$jsfile" | head -n 1 || true)"
    if [ -n "$found_key" ]; then
      found_val="${found_key#*[:=]}"
      found_val="${found_val#"${found_val%%[![:space:]]*}"}"
      found_val="${found_val#?}"
      found_val="${found_val%?}"
      if [ "$found_val" = "$expected" ]; then
        return 0
      fi
      CHECK_APP_OBSERVED="${found_val:-(empty)}"
      return 1
    fi

    chunk_refs="$(grep -oE '(/|\./)?assets/(h/)?[A-Za-z0-9._-]+\.js' "$jsfile" || true)"
    if [ -n "$chunk_refs" ]; then
      while IFS= read -r ref; do
        [ -n "$ref" ] || continue
        ref="${ref#./}"
        ref="/${ref#/}"
        [[ "$ref" =~ ^/assets/(h/)?[A-Za-z0-9._-]+\.js$ ]] && [[ "$ref" != *..* ]] || continue
        case " $seen $queued " in *" $ref "*) ;; *) queued="${queued:+$queued }$ref" ;; esac
      done <<<"$chunk_refs"
    fi
  done

  return 1
}

# check_app_build <app url> <expected build> [api url]: verifies that the static web app at <app url> serves a JS
# bundle whose VITE_BUILD matches <expected build> (and, when <api url> is given, that <api url>/version reports it).
check_app_build() {
  local app_url="${1%/}" expected="$2" api_url="${3:-}"
  api_url="${api_url%/}"
  [[ "$app_url" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || die "$EXIT_USAGE" "app url must be an http(s) origin: '$1'"
  valid_build "$expected" || die "$EXIT_USAGE" "the build id must match [A-Za-z0-9._-]{1,64}: '$expected'"
  if [ -n "$api_url" ]; then
    [[ "$api_url" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || die "$EXIT_USAGE" "api url must be an http(s) origin: '$3'"
  fi
  [[ "$APP_BUILD_TIMEOUT" =~ ^[0-9]+$ && "$APP_BUILD_POLL" =~ ^[0-9]+$ ]] || die "$EXIT_USAGE" 'LUDY_APP_BUILD_TIMEOUT and LUDY_APP_BUILD_POLL must be non-negative integers'
  local app_build_timeout=$((10#$APP_BUILD_TIMEOUT)) app_build_poll=$((10#$APP_BUILD_POLL))

  if [ -n "$api_url" ]; then
    smoke_version "$api_url" "$expected" || die "$EXIT_FAILED" "API at $api_url/version does not report build $expected"
  fi

  local rc=1 deadline=$((SECONDS + app_build_timeout))
  APP_BUILD_WORK="$(mktemp -d)" || die "$EXIT_FAILED" 'cannot make a temporary directory to check the web bundle'
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  while :; do
    if check_app_build_probe "$app_url" "$expected" "$APP_BUILD_WORK"; then
      if [ -n "$api_url" ] && ! smoke_version "$api_url" "$expected"; then
        err "API at $api_url/version drifted away from build $expected"
        rc=1
        break
      fi
      log "web app ok: $app_url bundle VITE_BUILD matches ${api_url:+$api_url/version (}$expected${api_url:+)}"
      rc=0
      break
    fi
    if ((SECONDS >= deadline)); then
      err "web app at $app_url does not serve bundle build $expected (observed: $CHECK_APP_OBSERVED)${api_url:+ matching $api_url/version}"
      rc=1
      break
    fi
    log "waiting for web app at $app_url to serve build $expected (observed: $CHECK_APP_OBSERVED)"
    if ((app_build_poll > 0)); then sleep "$app_build_poll"; fi
  done
  rm -rf "$APP_BUILD_WORK"
  APP_BUILD_WORK=''
  trap - EXIT INT TERM
  return "$rc"
}

# smoke_api <headers file> <url> [curl args...]: like smoke_get, as the signed-in user, without following redirects.
smoke_api() {
  local headers="$1" url="$2"
  shift 2
  curl --silent --show-error --fail --max-time 30 --header "@$headers" "$@" "$url"
}

# smoke_rpc <headers file> <base> <procedure> [input json]: the web app's oRPC call, POST /api/rpc/<procedure>.
smoke_rpc() {
  local body='{}'
  if [ -n "${4:-}" ]; then body="{\"json\":$4}"; fi
  smoke_api "$1" "$2/api/rpc/$3" --request POST --header 'content-type: application/json' --data-binary "$body"
}

smoke_account() {
  local base="$1" work token headers number answer file_id status proposal error deadline rc=1
  command -v jq >/dev/null || {
    err 'the account step needs jq'
    return 1
  }
  # The password never travels in clear text.
  [[ "$base" == https://* || "$base" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]] || {
    err 'the account step signs in only over https'
    return 1
  }
  [[ "${SMOKE_ORG:-}" =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || {
    err 'SMOKE_ORG must be the smoke org'"'"'s slug (lowercase letters, digits and dashes)'
    return 1
  }
  work="$(mktemp -d)" || return 1
  (
    umask 077
    headers="$work/headers"
    answer="$(jq -n '{email: env.SMOKE_EMAIL, password: env.SMOKE_PASSWORD}' |
      curl --silent --show-error --fail --max-time 15 --request POST --header 'content-type: application/json' \
        --data-binary @- "$base/auth/v1/token?grant_type=password")" || {
      err 'smoke: signing in with SMOKE_EMAIL and SMOKE_PASSWORD failed'
      exit 1
    }
    token="$(jq -r '.access_token // empty' <<<"$answer")"
    # A JWT: written into the header file below, so nothing else (no line break) may come with it.
    [[ "$token" =~ ^[A-Za-z0-9._-]+$ ]] || {
      err 'smoke: sign-in answered without an access token'
      exit 1
    }
    printf 'authorization: Bearer %s\nx-ludy-org: %s\n' "$token" "$SMOKE_ORG" >"$headers"

    number="$(date -u +%s)"
    smoke_invoice "$number" "$(date -u +%F)" >"$work/ludy-smoke-$number.xml"
    answer="$(smoke_api "$headers" "$base/api/files" --form "file=@$work/ludy-smoke-$number.xml;type=application/xml")" || {
      err "smoke: uploading the synthetic e-invoice to org $SMOKE_ORG failed"
      exit 1
    }
    file_id="$(jq -r '.files[0].fileId // empty' <<<"$answer")"
    [ -n "$file_id" ] || {
      err 'smoke: the upload answered without a file id'
      exit 1
    }

    deadline=$((SECONDS + SMOKE_POLL_SECONDS))
    while :; do
      answer="$(smoke_rpc "$headers" "$base" files/recent)" || {
        err 'smoke: listing the recent files failed'
        exit 1
      }
      # One field per line, so an empty field stays empty (a whitespace IFS would merge it with the next one); line
      # breaks in the error text become spaces, so it stays one log line.
      {
        IFS= read -r status
        IFS= read -r proposal
        IFS= read -r error
      } < <(jq -r --arg id "$file_id" 'first(.json[]? | select(.id == $id)) // {} | (.status // ""), (.proposalId // ""), (.error // "" | gsub("[\r\n]"; " "))' <<<"$answer")
      if [ "$status" = proposed ] && [ -n "$proposal" ]; then break; fi
      if [ "$status" = failed ]; then
        err "smoke: the worker could not extract the synthetic e-invoice: $error"
        exit 1
      fi
      if ((SECONDS >= deadline)); then
        err "smoke: no proposal after ${SMOKE_POLL_SECONDS}s (file ${status:-not listed})"
        exit 1
      fi
      sleep 2
    done

    smoke_rpc "$headers" "$base" inbox/reject "$(jq -cn --arg id "$proposal" '{id: $id, reason: "Kiểm thử sau triển khai"}')" >/dev/null || {
      err "smoke: rejecting the smoke proposal $proposal failed"
      exit 1
    }
  ) && rc=0
  rm -rf "$work"
  return "$rc"
}

# Whether the env file says there is no bundled /auth/v1 proxy (#2704): AUTH_UPSTREAM_URL is set to empty (the last assignment counts).
# Only the host's own smoke test has an env file; the public one reads /api/config (smoke below).
smoke_env_has_no_proxy() {
  local v
  { [ -n "${ENV_FILE:-}" ] && [ -f "$ENV_FILE" ]; } || return 1
  v="$(sed -n -E 's/\r$//; s/^[[:space:]]*(export[[:space:]]+)?AUTH_UPSTREAM_URL[[:space:]]*[=:][[:space:]]*(.*)$/v=\2/p' "$ENV_FILE" | tail -n 1)"
  [ -n "$v" ] || return 1
  v="${v#v=}"
  v="$(sed -E 's/^(""|'"''"')[[:space:]]*(#.*)?$//; s/[[:space:]]+#.*$//; s/[[:space:]]+$//' <<<"$v")"
  [ -z "$v" ]
}

# smoke_auth_url <base>: the authUrl /api/config of the running API reports (the address the app signs in at).
smoke_auth_url() {
  local body
  body="$(smoke_get "$1/api/config")" || return 1
  [[ "$body" =~ \"authUrl\":\"([^\"]*)\" ]] || return 1
  printf '%s' "${BASH_REMATCH[1]}"
}

# smoke_host <address>: its host and port, lower case, without the scheme, a default port or the path.
smoke_host() {
  local rest="${1#*://}"
  rest="${rest%%/*}"
  rest="${rest,,}"
  printf '%s' "${rest%:443}"
}

# The Auth URL the identity provider settings of this deploy name; set by do_deploy, or by the workflow's public smoke test through its
# environment (SMOKE_EXPECT_AUTH_URL). When set, /api/config must report exactly that address, so settings that did not take (an old
# container, a stale env line) fail the smoke test instead of passing on the proxy checks being skipped.
SMOKE_EXPECT_AUTH_URL="${SMOKE_EXPECT_AUTH_URL:-}"
# The module list configured for this deploy (#3531); set by do_deploy, or by the workflow's public smoke test through
# SMOKE_EXPECT_MODULES. When set, /api/config's "modules" JSON array must match {kernel} U <given modules>.
SMOKE_EXPECT_MODULES="${SMOKE_EXPECT_MODULES:-}"
# The legal URLs configured for this deploy (#13185); set by do_deploy, or by the workflow's public smoke test through
# SMOKE_EXPECT_TERMS_URL and SMOKE_EXPECT_PRIVACY_URL. When set to an https: address, /api/config must report that
# exact address; when set to "null", /api/config must report null for that field.
SMOKE_EXPECT_TERMS_URL="${SMOKE_EXPECT_TERMS_URL:-}"
SMOKE_EXPECT_PRIVACY_URL="${SMOKE_EXPECT_PRIVACY_URL:-}"

# smoke_config_field <base> <key>: extracts a string field from /api/config without jq.
smoke_config_field() {
  local body key="$2" re
  body="$(smoke_get "$1/api/config")" || return 1
  re='(^|[,{])[[:space:]]*"'"$key"'"[[:space:]]*:[[:space:]]*"([^"]*)"'
  [[ "$body" =~ $re ]] || return 1
  printf '%s' "${BASH_REMATCH[2]}"
}

smoke_config_equals() {
  local actual
  actual="$(smoke_config_field "$1" "$2" 2>/dev/null)" || return 1
  [ "$actual" = "$3" ]
}

smoke_config_is_null() {
  local body key="$2" re
  body="$(smoke_get "$1/api/config")" || return 1
  re='(^|[,{])[[:space:]]*"'"$key"'"[[:space:]]*:[[:space:]]*null([[:space:]]*[,}]|$)'
  [[ "$body" =~ $re ]]
}

_sort_join_items() {
  local LC_ALL=C i j tmp out=''
  local -a items=("$@")
  for ((i = 0; i < ${#items[@]}; i++)); do
    for ((j = i + 1; j < ${#items[@]}; j++)); do
      if [[ "${items[j]}" < "${items[i]}" ]]; then
        tmp="${items[i]}"
        items[i]="${items[j]}"
        items[j]="$tmp"
      fi
    done
  done
  for tmp in "${items[@]}"; do
    out+="${out:+,}$tmp"
  done
  printf '%s' "$out"
}

# smoke_modules <base> <expected csv>: /api/config reports "modules" matching {kernel} U <expected>. Pure bash + curl.
smoke_modules() {
  local LC_ALL=C base="$1" expect_raw="$2" body raw_arr rest item has_kernel=0 expected_joined actual_joined
  local -a expected_items=() actual_items=()
  local arr_re='(^|[,{])[[:space:]]*"modules"[[:space:]]*:[[:space:]]*\[([^]]*)\]'
  local item_re='^"([a-z][a-z0-9_]{0,31})"$'
  modules_validate "$expect_raw" || return 1
  rest="$expect_raw"
  while :; do
    item="${rest%%,*}"
    expected_items+=("$item")
    if [ "$item" = kernel ]; then has_kernel=1; fi
    [[ "$rest" == *,* ]] || break
    rest="${rest#*,}"
  done
  if ((has_kernel == 0)); then expected_items+=(kernel); fi
  expected_joined="$(_sort_join_items "${expected_items[@]}")"

  body="$(smoke_get "$base/api/config")" || return 1
  if [[ ! "$body" =~ $arr_re ]]; then
    err 'smoke: /api/config did not report a modules array'
    return 1
  fi
  raw_arr="${BASH_REMATCH[2]}"
  raw_arr="${raw_arr#"${raw_arr%%[![:space:]]*}"}"
  raw_arr="${raw_arr%"${raw_arr##*[![:space:]]}"}"
  if [ -z "$raw_arr" ]; then
    err "smoke: expected modules [$expected_joined] in /api/config; got [empty]"
    return 1
  fi
  case "$raw_arr" in
    ,* | *, | *,,*)
      err "smoke: /api/config reported malformed modules array"
      return 1
      ;;
  esac
  rest="$raw_arr"
  while :; do
    item="${rest%%,*}"
    item="${item#"${item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    if [[ ! "$item" =~ $item_re ]]; then
      err "smoke: /api/config reported invalid module token in modules array"
      return 1
    fi
    actual_items+=("${BASH_REMATCH[1]}")
    [[ "$rest" == *,* ]] || break
    rest="${rest#*,}"
  done
  actual_joined="$(_sort_join_items "${actual_items[@]}")"
  if [ "$actual_joined" != "$expected_joined" ]; then
    err "smoke: expected modules [$expected_joined] in /api/config; got [$actual_joined]"
    return 1
  fi
}

# smoke <base url> [account] [build]: with "account" (the `smoke` command), the account step runs too when its settings
# are there. The deploy's own smoke test on the host never runs it: the workflow's public smoke test does, and a
# rollback must not depend on the smoke account, or a broken account would fail the rollback too. With a build id,
# /version must report it (#892).
smoke() {
  local base="${1%/}" account="${2:-}" build="${3:-}" failed=0 remote=0 auth_url=''
  smoke_check() {
    local name="$1"
    shift
    if "$@"; then log "smoke ok: $name"; else
      err "smoke failed: $name"
      failed=1
    fi
  }
  smoke_check '/healthz answers ok' smoke_body "$base/healthz" '"ok":true'
  # Every committed migration is in the ledger, and the session check can read Supabase Auth's tables.
  smoke_check '/readyz answers ready' smoke_body "$base/readyz" '"ready":true'
  if [ -n "$build" ]; then
    smoke_check "/version answers build $build with every migration applied" smoke_version "$base" "$build"
  fi
  smoke_check '/api/config answers' smoke_body "$base/api/config" '"authUrl"'
  # A remote identity provider has no /auth/v1 proxy here. The host's smoke test knows it from the env file; the public one (no env file)
  # from /api/config, whose authUrl is then not this API's own /auth/v1.
  auth_url="$(smoke_auth_url "$base" 2>/dev/null)" || auth_url=''
  if smoke_env_has_no_proxy; then remote=1
  elif [ -z "${ENV_FILE:-}" ] && [ -n "$auth_url" ] && [ "$auth_url" != "$base/auth/v1" ] && [ "$(smoke_host "$auth_url")" != "$(smoke_host "$base")" ] &&
    ! smoke_body "$base/auth/v1/health" 'GoTrue'; then
    # Another host, and no proxy answering here (the app's own page answers 200 to any GET: the answer must be GoTrue's): a remote identity provider. (The address only differing in case, scheme or a default port,
    # or a proxy that answers, is the bundled Auth as before.)
    remote=1
  fi
  if [ -n "$SMOKE_EXPECT_AUTH_URL" ]; then
    remote=1
    smoke_check '/api/config names the configured Auth URL (PUBLIC_AUTH_URL)' test "$auth_url" = "$SMOKE_EXPECT_AUTH_URL"
  fi
  if [ -n "$SMOKE_EXPECT_MODULES" ]; then
    smoke_check '/api/config lists the expected modules' smoke_modules "$base" "$SMOKE_EXPECT_MODULES"
  fi
  if [ "$SMOKE_EXPECT_TERMS_URL" = null ]; then
    smoke_check '/api/config clears the terms URL (TERMS_URL)' smoke_config_is_null "$base" termsUrl
  elif [ -n "$SMOKE_EXPECT_TERMS_URL" ]; then
    smoke_check '/api/config names the configured terms URL (TERMS_URL)' smoke_config_equals "$base" termsUrl "$SMOKE_EXPECT_TERMS_URL"
  fi
  if [ "$SMOKE_EXPECT_PRIVACY_URL" = null ]; then
    smoke_check '/api/config clears the privacy URL (PRIVACY_URL)' smoke_config_is_null "$base" privacyUrl
  elif [ -n "$SMOKE_EXPECT_PRIVACY_URL" ]; then
    smoke_check '/api/config names the configured privacy URL (PRIVACY_URL)' smoke_config_equals "$base" privacyUrl "$SMOKE_EXPECT_PRIVACY_URL"
  fi
  # Supabase Auth through the kernel's /auth/v1 proxy, the way signing in goes. A remote provider has no proxy here.
  if ((remote)); then
    log 'smoke skipped: /auth/v1/health (Supabase Auth is a remote provider; the prober watches it)'
  else
    smoke_check '/auth/v1/health answers (Supabase Auth through the proxy)' smoke_body "$base/auth/v1/health" ''
  fi
  smoke_check '/login loads the app shell and its script bundle' smoke_login "$base"
  if [ "$account" = account ] && ((remote)); then
    log 'smoke skipped: sign-in and upload (the smoke account signs in through the proxy, which a remote provider does not have)'
  elif [ "$account" = account ]; then
    if [ -n "${SMOKE_EMAIL:-}" ] && [ -n "${SMOKE_PASSWORD:-}" ]; then
      smoke_check "signs in, uploads a synthetic e-invoice to org ${SMOKE_ORG:-?} and gets a proposal" smoke_account "$base"
    else
      log 'smoke skipped: sign-in and upload (SMOKE_EMAIL and SMOKE_PASSWORD are not set)'
    fi
  fi
  return "$failed"
}

# ---------------------------------------------------------------------------------------------------------------
# State on the host, under $DEPLOY_DIR:
#   .env                         the instance's settings and secrets (owner managed; or --env-file)
#   compose.host.yml             optional owner managed override (reverse proxy, split roles, profiles)
#   compose.pilot.yml            the split API and worker with the finance module only (tools/deploy/compose.pilot.yml), copied
#                                from the active release when the env file's COMPOSE_FILE lists it; unused otherwise
#   docker-compose.yml           the running release's compose file
#   docker-compose.override.yml  the running release's image pins (generated), so plain `docker compose` in this
#                                directory (and tools/backup) sees the same stack
#   releases/<id>-<digest12>/    each deployed release: docker-compose.yml, docker-compose.override.yml, release.env
#   .deploy/current, previous    the release directory names that run now and ran before
#   .deploy/history.log          one line per deploy and rollback
#   .deploy/deploy.sh            this script, for a manual rollback

state_dir() { printf '%s/.deploy' "$DEPLOY_DIR"; }
read_state() { if [ -f "$(state_dir)/$1" ]; then cat "$(state_dir)/$1"; fi; }
write_state() { printf '%s\n' "$2" >"$(state_dir)/$1.tmp" && mv -f "$(state_dir)/$1.tmp" "$(state_dir)/$1"; }
record() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$(state_dir)/history.log"; }

LOCK_HELD=0
acquire_lock() {
  local lock pid
  lock="$(state_dir)/lock"
  if ! mkdir "$lock" 2>/dev/null; then
    pid="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then die "$EXIT_USAGE" "another deploy (pid $pid) is running"; fi
    # No pid yet: another run may have just taken the lock. Only a lock older than a minute is stale.
    if [ -z "$pid" ] && [ -z "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
      die "$EXIT_USAGE" 'another deploy is starting'
    fi
    log "removing a stale lock left by pid ${pid:-unknown}"
    rm -rf "$lock"
    mkdir "$lock" || die "$EXIT_USAGE" "cannot take the lock $lock"
  fi
  printf '%s\n' "$$" >"$lock/pid"
  LOCK_HELD=1
}
release_lock() { if [ "$LOCK_HELD" = 1 ]; then rm -rf "$(state_dir)/lock"; fi; }

# The registry login's throwaway Docker config (pull_images), standby api-rolling state, and pre-activate host snapshot; removed on every exit.
PULL_CONFIG='' APP_BUILD_WORK='' PRE_ACTIVATE_SNAP='' PRE_ACTIVATE_ACTIVE=0 PRE_ACTIVATE_RESTORE_REL='' PRE_ACTIVATE_KEEP_SNAP=0 ROLLING_API_STARTED=0 ROLLING_PRIMARY_TOUCHED=0 ROLLING_STANDBY_SERVING=0 ROLLING_RECOVERY=0
clear_pre_activate_snap() {
  PRE_ACTIVATE_ACTIVE=0
  PRE_ACTIVATE_KEEP_SNAP=0
  PRE_ACTIVATE_RESTORE_REL=''
  if [ -n "${PRE_ACTIVATE_SNAP:-}" ]; then
    rm -rf "$PRE_ACTIVATE_SNAP"
    PRE_ACTIVATE_SNAP=''
  fi
}

cleanup() {
  if [ "${ROLLING_API_STARTED:-0}" = 1 ]; then
    if [ "${ROLLING_PRIMARY_TOUCHED:-0}" = 1 ]; then
      err 'leaving standby api-rolling running because primary api recreate is in progress or unready'
    else
      stop_api_rolling || true
    fi
  fi
  if [ -n "$PULL_CONFIG" ]; then rm -rf "$PULL_CONFIG"; fi
  if [ -n "${APP_BUILD_WORK:-}" ]; then rm -rf "$APP_BUILD_WORK"; fi
  if [ "${PRE_ACTIVATE_KEEP_SNAP:-0}" = 1 ]; then
    :
  elif [ -n "${PRE_ACTIVATE_SNAP:-}" ] && [ -d "$PRE_ACTIVATE_SNAP" ]; then
    if [ "${PRE_ACTIVATE_ACTIVE:-0}" = 1 ]; then
      if restore_pre_activate "${PRE_ACTIVATE_RESTORE_REL:-}"; then
        log 'restored pre-deploy compose files after early exit'
      else
        err "pre-deploy compose snapshot kept at $PRE_ACTIVATE_SNAP"
      fi
      if [ -n "${ENV_UNDO:-}" ]; then
        undo_env_restore || true
      fi
    else
      clear_pre_activate_snap
    fi
  fi
  # The copies of the env file made while the context token key is written hold that key (and the old file). Stopped while
  # the env file itself is being overwritten, they are the way back: kept, and named.
  if [ "${KEY_WRITING:-0}" = 1 ]; then
    err "stopped while writing the context token key into $ENV_FILE: the file may be incomplete. The old file is at ${KEY_BAK:-?} and the new one at ${KEY_TMP:-?} (both mode 600): copy the old one over $ENV_FILE and delete both"
  else
    if [ -n "${KEY_TMP:-}" ]; then rm -f "$KEY_TMP"; fi
    if [ -n "${KEY_BAK:-}" ]; then rm -f "$KEY_BAK"; fi
  fi
  # The new env file of the deploy settings holds them. Stopped while the env file itself is being overwritten, the
  # dated copy is the way back: kept, and named.
  if [ "${ENV_WRITING:-0}" = 1 ]; then
    err "stopped while writing ${ENV_CHANGE_LABEL:-the settings} into $ENV_FILE: the file may be incomplete. The old file is at ${ENV_BACKUP:-?} (mode 600): copy it over $ENV_FILE"
  fi
  if [ -n "${ENV_TMP:-}" ]; then rm -f "$ENV_TMP"; fi
  release_lock
}

# What runs in a deploy or rollback, for the history log when it is stopped.
CURRENT_WORK=''
on_signal() {
  record "${CURRENT_WORK:-run} interrupted by a signal; check the stack (deploy.sh status, docker compose ps)$([ "${ENV_CHANGED:-0}" = 1 ] && echo "; the env file was replaced, the dated copy is $ENV_BACKUP")"
  if [ "${PRE_ACTIVATE_ACTIVE:-0}" = 1 ] && [ -n "${PRE_ACTIVATE_SNAP:-}" ]; then
    err 'interrupted before starting services; restoring pre-deploy compose files'
  else
    err 'interrupted; the stack may be half rolled'
  fi
  exit 143
}

# Called once the lock is held. A dropped SSH session (a cancelled job, a network blip) must not stop a deploy
# halfway: hangups and writes to the closed connection are ignored, and the run finishes and records its result.
# An explicit stop (TERM, INT) is recorded in the history log.
guard_run() {
  CURRENT_WORK="$1"
  trap cleanup EXIT
  trap '' HUP PIPE
  trap on_signal TERM INT
}

# Normalizes a Compose file path item against $DEPLOY_DIR without collapsing subdirectories into basenames (#3972).
deploy_norm_compose_path() {
  local item="$1" dir_norm="${DEPLOY_DIR%/}" p=''
  [ -n "$dir_norm" ] || dir_norm='/'
  if [[ "$item" == /* ]]; then p="$item"; else p="$dir_norm/$item"; fi
  while [[ "$p" == */./* ]]; do
    p="${p//\/.\///}"
  done
  while [[ "$p" == */. ]]; do
    p="${p%/.}"
  done
  while [[ "$p" == *//* ]]; do
    p="${p//\/\///}"
  done
  [ -n "$p" ] || p='/'
  printf '%s' "$p"
}

DEPLOY_DC_FILES=()
deploy_insert_compose_file_at() {
  local ins_idx="$1" new_path="$2" i=0 inserted=0
  local -a updated=()
  for ((i = 0; i < ${#DEPLOY_DC_FILES[@]}; i++)); do
    if ((inserted == 0 && i == ins_idx)); then
      updated+=("$new_path")
      inserted=1
    fi
    updated+=("${DEPLOY_DC_FILES[$i]}")
  done
  if ((inserted == 0)); then
    updated+=("$new_path")
  fi
  DEPLOY_DC_FILES=("${updated[@]}")
}

# Builds the ordered -f Compose file list matching Docker Compose COMPOSE_FILE semantics without reordering host overrides (#3972).
# mode: active (uses $DEPLOY_DIR/docker-compose.yml and requires active override/pilot files) | prev (inspects prior stack config).
deploy_build_compose_files() {
  local mode="$1" base_compose="${2:-$DEPLOY_DIR/docker-compose.yml}" target_env="${3:-$ENV_FILE}"
  local dir_norm="${DEPLOY_DIR%/}" rel_dir='' item='' resolved='' base='' ov_path='' ins_idx=0
  local has_base=0 has_override=0 has_wal=0 has_host=0 base_idx=0 pilot_idx=-1 host_idx=-1 idx=0
  [ -n "$dir_norm" ] || dir_norm='/'
  DEPLOY_DC_FILES=()
  deploy_parse_compose_file_items "$target_env" || return 1
  if [ "$base_compose" != "$dir_norm/docker-compose.yml" ] && [ "$base_compose" != "$DEPLOY_DIR/docker-compose.yml" ]; then
    rel_dir="$(dirname "$base_compose")"
  fi

  if [ -z "$DEPLOY_COMPOSE_FILE_RAW" ]; then
    DEPLOY_DC_FILES+=("$base_compose")
    if [ "$mode" = active ]; then
      DEPLOY_DC_FILES+=("$dir_norm/docker-compose.override.yml")
    elif [ -f "$dir_norm/docker-compose.override.yml" ]; then
      DEPLOY_DC_FILES+=("$dir_norm/docker-compose.override.yml")
    elif [ -n "$rel_dir" ] && [ -f "$rel_dir/docker-compose.override.yml" ]; then
      DEPLOY_DC_FILES+=("$rel_dir/docker-compose.override.yml")
    fi
    if [ -f "$dir_norm/compose.wal.yml" ]; then DEPLOY_DC_FILES+=("$dir_norm/compose.wal.yml"); fi
    if [ -f "$dir_norm/compose.host.yml" ]; then DEPLOY_DC_FILES+=("$dir_norm/compose.host.yml"); fi
    return 0
  fi

  for item in "${DEPLOY_COMPOSE_FILE_ITEMS[@]+"${DEPLOY_COMPOSE_FILE_ITEMS[@]}"}"; do
    resolved="$(deploy_norm_compose_path "$item")"
    base="${resolved##*/}"
    if [ "$resolved" = "$dir_norm/docker-compose.yml" ]; then
      DEPLOY_DC_FILES+=("$base_compose")
      if ((has_base == 0)); then base_idx="$idx"; fi
      has_base=1
      idx=$((idx + 1))
    elif [ "$resolved" = "$dir_norm/compose.pilot.yml" ]; then
      if [ "$mode" = active ]; then
        [ -f "$resolved" ] || return 1
        DEPLOY_DC_FILES+=("$resolved")
        pilot_idx="$idx"
        idx=$((idx + 1))
      else
        if [ -f "$resolved" ]; then
          DEPLOY_DC_FILES+=("$resolved")
          pilot_idx="$idx"
          idx=$((idx + 1))
        elif [ -n "$rel_dir" ] && [ -f "$rel_dir/compose.pilot.yml" ]; then
          DEPLOY_DC_FILES+=("$rel_dir/compose.pilot.yml")
          pilot_idx="$idx"
          idx=$((idx + 1))
        fi
      fi
    elif [ "$resolved" = "$dir_norm/docker-compose.override.yml" ]; then
      if [ "$mode" = active ]; then
        DEPLOY_DC_FILES+=("$resolved")
        has_override=1
        idx=$((idx + 1))
      elif [ -f "$resolved" ]; then
        DEPLOY_DC_FILES+=("$resolved")
        has_override=1
        idx=$((idx + 1))
      elif [ -n "$rel_dir" ] && [ -f "$rel_dir/docker-compose.override.yml" ]; then
        DEPLOY_DC_FILES+=("$rel_dir/docker-compose.override.yml")
        has_override=1
        idx=$((idx + 1))
      fi
    elif [ "$resolved" = "$dir_norm/compose.host.yml" ]; then
      has_host=1
      if [ -f "$resolved" ]; then
        DEPLOY_DC_FILES+=("$resolved")
        host_idx="$idx"
        idx=$((idx + 1))
      fi
    else
      [ -f "$resolved" ] || return 1
      DEPLOY_DC_FILES+=("$resolved")
      if [ "$base" = compose.pilot.yml ]; then
        pilot_idx="$idx"
      elif [ "$base" = compose.wal.yml ]; then
        has_wal=1
      elif [ "$base" = compose.host.yml ]; then
        has_host=1
        host_idx="$idx"
      fi
      idx=$((idx + 1))
    fi
  done

  if ((${#DEPLOY_DC_FILES[@]} == 0)); then
    return 1
  fi
  if ((has_base == 0)); then
    deploy_insert_compose_file_at 0 "$base_compose"
    base_idx=0
    if ((pilot_idx >= 0)); then pilot_idx=$((pilot_idx + 1)); fi
    if ((host_idx >= 0)); then host_idx=$((host_idx + 1)); fi
  fi
  if ((has_override == 0)); then
    ov_path=''
    if [ "$mode" = active ]; then
      ov_path="$dir_norm/docker-compose.override.yml"
    elif [ -f "$dir_norm/docker-compose.override.yml" ]; then
      ov_path="$dir_norm/docker-compose.override.yml"
    elif [ -n "$rel_dir" ] && [ -f "$rel_dir/docker-compose.override.yml" ]; then
      ov_path="$rel_dir/docker-compose.override.yml"
    fi
    if [ -n "$ov_path" ]; then
      if ((pilot_idx >= 0)); then ins_idx=$((pilot_idx + 1)); else ins_idx=$((base_idx + 1)); fi
      deploy_insert_compose_file_at "$ins_idx" "$ov_path"
      if ((host_idx >= 0 && host_idx >= ins_idx)); then host_idx=$((host_idx + 1)); fi
    fi
  fi
  if ((has_wal == 0)) && [ -f "$dir_norm/compose.wal.yml" ]; then
    if ((host_idx >= 0)); then
      deploy_insert_compose_file_at "$host_idx" "$dir_norm/compose.wal.yml"
    else
      DEPLOY_DC_FILES+=("$dir_norm/compose.wal.yml")
    fi
  fi
  if ((has_host == 0)) && [ -f "$dir_norm/compose.host.yml" ]; then
    DEPLOY_DC_FILES+=("$dir_norm/compose.host.yml")
  fi
  return 0
}

# docker compose for the active files in $DEPLOY_DIR. The project name comes from the compose file (`ludy`) or
# COMPOSE_PROJECT_NAME in the env file, so volumes stay the same from release to release.
DC_PREFIX=()
COMPOSE_PROJECT_OVERRIDE=''
dc() {
  local args=(compose) f=''
  deploy_build_compose_files active "$DEPLOY_DIR/docker-compose.yml" "$ENV_FILE" || return 1
  if [ -n "$COMPOSE_PROJECT_OVERRIDE" ]; then args+=(-p "$COMPOSE_PROJECT_OVERRIDE"); fi
  args+=(--project-directory "$DEPLOY_DIR" --env-file "$ENV_FILE")
  for f in "${DEPLOY_DC_FILES[@]}"; do
    args+=(-f "$f")
  done
  # DC_PREFIX: a command to run docker under (the count of plain idempotency rows runs under `timeout`).
  ${DC_PREFIX[@]+"${DC_PREFIX[@]}"} docker "${args[@]}" "$@"
}

# Same as dc(), with the opt-in `rolling` profile enabled so standby `api-rolling` can be inspected, started, and removed (#14109).
dc_rolling() {
  local args=(compose) f=''
  deploy_build_compose_files active "$DEPLOY_DIR/docker-compose.yml" "$ENV_FILE" || return 1
  if [ -n "$COMPOSE_PROJECT_OVERRIDE" ]; then args+=(-p "$COMPOSE_PROJECT_OVERRIDE"); fi
  args+=(--project-directory "$DEPLOY_DIR" --env-file "$ENV_FILE")
  for f in "${DEPLOY_DC_FILES[@]}"; do
    args+=(-f "$f")
  done
  args+=(--profile rolling)
  ${DC_PREFIX[@]+"${DC_PREFIX[@]}"} docker "${args[@]}" "$@"
}

# Resolves the pre-deploy host Compose config (from $base_compose or $DEPLOY_DIR/docker-compose.yml before activate),
# passing only Compose files that currently exist on disk (supporting manual checkouts without docker-compose.override.yml
# or recovery from a staged release directory when $DEPLOY_DIR/docker-compose.yml was removed).
# Optional $1 overrides the Compose project name (-p) when inspecting an earlier stack after .env changed.
dc_prev_config() {
  local proj_override="${1:-}" base_compose="${2:-$DEPLOY_DIR/docker-compose.yml}" f=''
  [ -f "$base_compose" ] || return 1
  deploy_build_compose_files prev "$base_compose" "$ENV_FILE" || return 1
  local args=(compose)
  if [ -n "$proj_override" ]; then args+=(-p "$proj_override"); fi
  args+=(--project-directory "$DEPLOY_DIR" --env-file "$ENV_FILE")
  for f in "${DEPLOY_DC_FILES[@]}"; do
    args+=(-f "$f")
  done
  ${DC_PREFIX[@]+"${DC_PREFIX[@]}"} docker "${args[@]}" config 2>/dev/null
}

# Detects the previous Compose project belonging to $DEPLOY_DIR from existing Docker containers (whose labels capture
# the project that actually created them, even if .env was already edited to ludy) or saved state_dir/project (#3972).
# Prints project name (possibly empty on fresh checkout) and returns 0, or returns 1 if Docker inspection fails.
detect_prev_project() {
  local saved_proj wdir canon_dir filter_svc ps_out cid c_proj still_exists
  local -a dirs=("$DEPLOY_DIR") cids=()
  saved_proj="$(read_state project)"
  if [ -n "$saved_proj" ]; then
    printf '%s' "$saved_proj"
    return 0
  fi
  canon_dir="$(cd -P "$DEPLOY_DIR" 2>/dev/null && pwd -P || true)"
  if [ -n "$canon_dir" ] && [ "$canon_dir" != "$DEPLOY_DIR" ]; then
    dirs+=("$canon_dir")
  fi
  for wdir in "${dirs[@]}"; do
    for filter_svc in 'label=com.docker.compose.service=db' ''; do
      if [ -n "$filter_svc" ]; then
        ps_out="$(docker ps -a -q --filter "label=com.docker.compose.project.working_dir=$wdir" --filter "$filter_svc" 2>/dev/null)" || return 1
      else
        ps_out="$(docker ps -a -q --filter "label=com.docker.compose.project.working_dir=$wdir" 2>/dev/null)" || return 1
      fi
      [ -n "$ps_out" ] || continue
      mapfile -t cids <<<"$ps_out"
      for cid in "${cids[@]}"; do
        [ -n "$cid" ] || continue
        if ! c_proj="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$cid" 2>/dev/null)"; then
          still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 1
          [ -z "$still_exists" ] || return 1
          continue
        fi
        case "$c_proj" in
          '' | *-restore-test | crove-restore-* | ludy-restore-*) continue ;;
        esac
        printf '%s' "$c_proj"
        return 0
      done
    done
  done
  return 0
}

# Inspects existing Compose config with prior release images exported in this call only (#3972).
dc_prev_config_for_release() {
  local current_rel="$1" proj_override="${2:-}" base_compose="${3:-$DEPLOY_DIR/docker-compose.yml}" prev_img prev_ext prev_med
  (
    if [ -n "$current_rel" ] && [ -f "$DEPLOY_DIR/releases/$current_rel/release.env" ]; then
      prev_img="$(release_field "$current_rel" IMAGE || true)"
      prev_ext="$(release_field "$current_rel" EXTRACT_IMAGE || true)"
      prev_med="$(release_field "$current_rel" MEDIA_IMAGE || true)"
      if [ -n "$prev_img" ]; then export LUDY_IMAGE="$prev_img" CROVE_IMAGE="$prev_img"; fi
      if [ -n "$prev_ext" ]; then export LUDY_EXTRACT_IMAGE="$prev_ext" CROVE_EXTRACT_IMAGE="$prev_ext"; fi
      if [ -n "$prev_med" ]; then export LUDY_MEDIA_IMAGE="$prev_med" CROVE_MEDIA_IMAGE="$prev_med"; fi
    fi
    dc_prev_config "$proj_override" "$base_compose"
  )
}

# Image pins of a release. The images are exported too, so compose.host.yml can use ${LUDY_IMAGE} for services it
# adds (`api` and `worker` with split roles).
write_override() {
  local image="$1" extract="$2" media="$3"
  cat <<EOF
# Generated by tools/deploy/deploy.sh: the release's images by digest. Do not edit; put local changes in
# compose.host.yml.
services:
  migrate: { image: '$image', build: !reset null }
  auth-grants: { image: '$image', build: !reset null }
  ludy: { image: '$image', build: !reset null }
  prober: { image: '$image', build: !reset null }
  usage: { image: '$image', build: !reset null }
  ludy-extract: { image: '$extract', build: !reset null }
  ludy-media: { image: '$media', build: !reset null }
EOF
}

# Whether the host runs the pilot's split API and worker: its env file lists compose.pilot.yml in COMPOSE_FILE (the same
# line `pnpm pilot:check` reads). Read each time, so taking the file out of COMPOSE_FILE is all it takes to go back to one
# container (#2133).
pilot_layout() {
  env_compose_file_lists compose.pilot.yml
}

# Pure-bash dotenv interpolation helpers matching Compose dotenv semantics for COMPOSE_FILE & COMPOSE_PATH_SEPARATOR (#3972).
DEPLOY_DOTENV_REPLY=''
DEPLOY_DOTENV_LOOKUP_SET=0
DEPLOY_DOTENV_LOOKUP_VAL=''
__DEPLOY_DE_EXPORTED_NAMES=''

deploy_dotenv_lookup() {
  local name="$1"
  local set_ref="__DEPLOY_DE_S_${name}" val_ref="__DEPLOY_DE_V_${name}"
  if [ "$name" != COMPOSE_PROJECT_NAME ]; then
    case $'\n'"${__DEPLOY_DE_EXPORTED_NAMES:-}"$'\n' in
      *$'\n'"$name"$'\n'*)
        DEPLOY_DOTENV_LOOKUP_SET=1
        DEPLOY_DOTENV_LOOKUP_VAL="${!name-}"
        return 0
        ;;
    esac
  fi
  if [ "${!set_ref-0}" = 1 ]; then
    DEPLOY_DOTENV_LOOKUP_SET=1
    DEPLOY_DOTENV_LOOKUP_VAL="${!val_ref-}"
    return 0
  fi
  DEPLOY_DOTENV_LOOKUP_SET=0
  DEPLOY_DOTENV_LOOKUP_VAL=''
}

deploy_dotenv_interpolate() {
  local s="$1" file="$2" lineno="$3" cur_key="$4"
  local out='' i=0 len="${#1}" rest='' name='' op='' word='' val='' depth=0 j=0 body='' rlen=0 is_set=0
  local name_re='^([A-Za-z_][A-Za-z0-9_]*)'
  local ref_re='^([A-Za-z_][A-Za-z0-9_]*)((:?[-+?])(.*))?$'
  while [ "$i" -lt "$len" ]; do
    if [ "${s:i:1}" != '$' ]; then
      out+="${s:i:1}"
      i=$((i + 1))
      continue
    fi
    rest="${s:i+1}"
    if [[ "$rest" == '$'* ]]; then
      out+='$'
      i=$((i + 2))
    elif [[ "$rest" =~ $name_re ]]; then
      name="${BASH_REMATCH[1]}"
      deploy_dotenv_lookup "$name"
      out+="$DEPLOY_DOTENV_LOOKUP_VAL"
      i=$((i + 1 + ${#name}))
    elif [[ "$rest" != '{'* ]]; then
      out+='$'
      i=$((i + 1))
    else
      depth=0
      rlen="${#rest}"
      for ((j = 0; j < rlen; j++)); do
        case "${rest:j:1}" in
          '{') depth=$((depth + 1)) ;;
          '}') depth=$((depth - 1)); [ "$depth" -eq 0 ] && break ;;
        esac
      done
      [ "$depth" -eq 0 ] || return 1
      body="${rest:1:j-1}"
      [[ "$body" =~ $ref_re ]] || return 1
      name="${BASH_REMATCH[1]}"
      op="${BASH_REMATCH[3]-}"
      word="${BASH_REMATCH[4]-}"
      deploy_dotenv_lookup "$name"
      val="$DEPLOY_DOTENV_LOOKUP_VAL"
      is_set="$DEPLOY_DOTENV_LOOKUP_SET"
      case "$op" in
        ':-') [ -n "$val" ] || { deploy_dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DEPLOY_DOTENV_REPLY"; } ;;
        '-') [ "$is_set" = 1 ] || { deploy_dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DEPLOY_DOTENV_REPLY"; } ;;
        ':+') if [ -n "$val" ]; then deploy_dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DEPLOY_DOTENV_REPLY"; fi ;;
        '+') if [ "$is_set" = 1 ]; then deploy_dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DEPLOY_DOTENV_REPLY"; else val=''; fi ;;
        ':?') [ -n "$val" ] || return 1 ;;
        '?') [ "$is_set" = 1 ] || return 1 ;;
      esac
      out+="$val"
      i=$((i + 2 + j))
    fi
  done
  DEPLOY_DOTENV_REPLY="$out"
}

# Multiline quote tracking helpers for dotenv scanning passes (#3972).
DEPLOY_OPEN_QUOTE=''
deploy_dotenv_rhs_open_quote() {
  local value="${1#"${1%%[![:space:]]*}"}" q='' len=0 i=1 c='' bs=''
  DEPLOY_OPEN_QUOTE=''
  case "$value" in
    \'*) q="'" ;;
    \"*) q='"' ;;
    *) return 1 ;;
  esac
  printf -v bs '%b' '\134'
  len="${#value}"
  while ((i < len)); do
    c="${value:i:1}"
    if [ "$c" = "$bs" ]; then
      i=$((i + 2))
      continue
    elif [ "$c" = "$q" ]; then
      return 1
    fi
    i=$((i + 1))
  done
  DEPLOY_OPEN_QUOTE="$q"
  return 0
}

deploy_dotenv_line_closes_quote() {
  local q="$1" line="$2" len="${#2}" i=0 c='' bs=''
  printf -v bs '%b' '\134'
  while ((i < len)); do
    c="${line:i:1}"
    if [ "$c" = "$bs" ]; then
      i=$((i + 2))
      continue
    elif [ "$c" = "$q" ]; then
      return 0
    fi
    i=$((i + 1))
  done
  return 1
}

deploy_dotenv_parse_rhs() {
  local raw="$1" file="$2" lineno="$3" cur_key="$4"
  local value='' trail='' out='' i=0 c='' nc='' len=0 bs=''
  local trail_re='^([[:space:]]*#.*|[[:space:]]*)$'
  printf -v bs '%b' '\134'
  value="${raw#"${raw%%[![:space:]]*}"}"
  case "$value" in
    \'*)
      len="${#value}"
      for ((i = 1; i < len; i++)); do
        c="${value:i:1}"
        if [ "$c" = "$bs" ]; then
          if [ $((i + 1)) -lt "$len" ]; then
            i=$((i + 1))
            nc="${value:i:1}"
            if [ "$nc" = "'" ]; then out+="'"; else out+="${bs}${nc}"; fi
          else
            out+="$bs"
          fi
        elif [ "$c" = "'" ]; then
          trail="${value:i+1}"
          break
        else
          out+="$c"
        fi
      done
      [ "$i" -lt "$len" ] || return 2
      ;;
    \"*)
      len="${#value}"
      for ((i = 1; i < len; i++)); do
        c="${value:i:1}"
        if [ "$c" = "$bs" ]; then
          i=$((i + 1))
          [ "$i" -lt "$len" ] || break
          nc="${value:i:1}"
          case "$nc" in
            n) out+=$'\n' ;;
            t) out+=$'\t' ;;
            r) out+=$'\r' ;;
            '"') out+='"' ;;
            '$') out+='$$' ;;
            *)
              if [ "$nc" = "$bs" ]; then out+="$bs"; else out+="${bs}${nc}"; fi
              ;;
          esac
        elif [ "$c" = '"' ]; then
          trail="${value:i+1}"
          break
        else
          out+="$c"
        fi
      done
      [ "$i" -lt "$len" ] || return 2
      deploy_dotenv_interpolate "$out" "$file" "$lineno" "$cur_key" || return 1
      out="$DEPLOY_DOTENV_REPLY"
      ;;
    *)
      value="${value%%[[:space:]]#*}"
      value="${value%"${value##*[![:space:]]}"}"
      deploy_dotenv_interpolate "$value" "$file" "$lineno" "$cur_key" || return 1
      out="$DEPLOY_DOTENV_REPLY"
      trail=''
      ;;
  esac
  [[ "$trail" =~ $trail_re ]] || return 1
  DEPLOY_DOTENV_REPLY="$out"
}

deploy_dotenv_eval_key() {
  local src_path="$1" target_key="$2" ignore_os_target="${3:-0}"
  (
    set -euo pipefail
    local assign_re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$'
    local blank_re='^[[:space:]]*(#.*)?$'
    local lineno=0 start_lineno=0 parse_rc=0 line='' next_line='' key='' rhs=''
    [ -r "$1" ] || exit 1
    if [ "$ignore_os_target" = 1 ]; then
      unset "$target_key" 2>/dev/null || true
    fi
    __DEPLOY_DE_EXPORTED_NAMES="$(env | sed -n -E 's/^([A-Za-z_][A-Za-z0-9_]*)=.*/\1/p')" || exit 1
    while IFS= read -r line || [ -n "$line" ]; do
      lineno=$((lineno + 1))
      line="${line%$'\r'}"
      [[ "$line" =~ $blank_re ]] && continue
      [[ "$line" =~ $assign_re ]] || continue
      start_lineno="$lineno"
      key="${BASH_REMATCH[2]}"
      rhs="${BASH_REMATCH[3]}"
      while :; do
        parse_rc=0
        deploy_dotenv_parse_rhs "$rhs" "$src_path" "$start_lineno" "$key" || parse_rc=$?
        if ((parse_rc == 0)); then
          break
        elif ((parse_rc == 2)); then
          if ! IFS= read -r next_line && [ -z "$next_line" ]; then
            exit 1
          fi
          lineno=$((lineno + 1))
          next_line="${next_line%$'\r'}"
          rhs="${rhs}"$'\n'"${next_line}"
        else
          exit 1
        fi
      done
      printf -v "__DEPLOY_DE_S_${key}" '%s' 1 || exit 1
      printf -v "__DEPLOY_DE_V_${key}" '%s' "$DEPLOY_DOTENV_REPLY" || exit 1
    done <"$1"
    DEPLOY_DOTENV_LOOKUP_SET=0
    DEPLOY_DOTENV_LOOKUP_VAL=''
    deploy_dotenv_lookup "$target_key"
    printf '%s' "$DEPLOY_DOTENV_LOOKUP_VAL"
  )
}

DEPLOY_COMPOSE_FILE_ITEMS=()
DEPLOY_COMPOSE_FILE_RAW=''
deploy_parse_compose_file_items() {
  local target_env="${1:-$ENV_FILE}" cf='' sep='' rest_cf='' item='' done_split=0
  DEPLOY_COMPOSE_FILE_ITEMS=()
  DEPLOY_COMPOSE_FILE_RAW=''
  [ -n "$target_env" ] && [ -f "$target_env" ] || return 0
  if ! cf="$(deploy_dotenv_eval_key "$target_env" COMPOSE_FILE 1 2>/dev/null)"; then
    return 2
  fi
  DEPLOY_COMPOSE_FILE_RAW="$cf"
  if ! sep="$(deploy_dotenv_eval_key "$target_env" COMPOSE_PATH_SEPARATOR 1 2>/dev/null)"; then
    return 2
  fi
  [ -n "$sep" ] || sep="${COMPOSE_PATH_SEPARATOR:-:}"
  [ -n "$cf" ] || return 0
  rest_cf="$cf"
  while ((done_split == 0)); do
    case "$rest_cf" in
      *"$sep"*)
        item="${rest_cf%%"$sep"*}"
        rest_cf="${rest_cf#*"$sep"}"
        ;;
      *)
        item="$rest_cf"
        done_split=1
        ;;
    esac
    item="${item#"${item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    [ -n "$item" ] || continue
    DEPLOY_COMPOSE_FILE_ITEMS+=("$item")
  done
  return 0
}

# Resolved COMPOSE_FILE assignment in $target_env (default $ENV_FILE), trimmed and interpolated matching dotenv/compose semantics.
env_compose_file_value() {
  local target_env="${1:-$ENV_FILE}"
  deploy_parse_compose_file_items "$target_env" || return 1
  printf '%s' "$DEPLOY_COMPOSE_FILE_RAW"
}

# Whether the env file's COMPOSE_FILE lists a compose file basename (matching exact entry or */basename after
# variable interpolation and COMPOSE_PATH_SEPARATOR splitting) (#2162, #3972).
env_compose_file_lists() {
  local base="$1" target_env="${2:-$ENV_FILE}" item=''
  deploy_parse_compose_file_items "$target_env" || return 1
  [ -n "$DEPLOY_COMPOSE_FILE_RAW" ] || return 1
  for item in "${DEPLOY_COMPOSE_FILE_ITEMS[@]+"${DEPLOY_COMPOSE_FILE_ITEMS[@]}"}"; do
    if [ "$item" = "$base" ] || [[ "$item" == */"$base" ]]; then
      return 0
    fi
  done
  return 1
}

# Resolves an overlay compose file (such as compose.pilot.yml or compose.wal.yml) from COMPOSE_FILE in $ENV_FILE,
# or falls back to $DEPLOY_DIR/<basename> when fallback=fallback and COMPOSE_FILE does not name it (#3972).
# Returns 1 when absent/inactive, or 2 when COMPOSE_FILE cannot be parsed or names a missing file.
resolve_compose_overlay() {
  local base="$1" fallback="${2:-fallback}" item='' resolved='' cand='' listed=0 rc=0
  deploy_parse_compose_file_items || rc=$?
  if ((rc == 2)); then
    return 2
  fi
  if [ -n "$DEPLOY_COMPOSE_FILE_RAW" ]; then
    for item in "${DEPLOY_COMPOSE_FILE_ITEMS[@]+"${DEPLOY_COMPOSE_FILE_ITEMS[@]}"}"; do
      if [ "$item" = "$base" ] || [[ "$item" == */"$base" ]]; then
        listed=1
        cand="$(deploy_norm_compose_path "$item")"
        [ -f "$cand" ] || return 2
        resolved="$cand"
      fi
    done
  fi
  if ((listed)); then
    printf '%s' "$resolved"
    return 0
  fi
  if [ "$fallback" = fallback ] && [ -f "$DEPLOY_DIR/$base" ]; then
    printf '%s' "$DEPLOY_DIR/$base"
    return 0
  fi
  return 1
}

resolve_wal_compose_file() {
  resolve_compose_overlay compose.wal.yml fallback
}

# In the pilot layout, the same image pins for `api` and `worker` (and `api-rolling` only when the target
# compose.pilot.yml defines it), so a plain `docker compose` in the stack directory runs the release's digest, not
# ludy:local. Emitting an `api-rolling` pin for a legacy compose.pilot.yml would synthesize a bare unprofiled service.
pilot_pins() {
  local img="$1" pilot_file="${2:-}"
  pilot_layout || return 0
  printf "  api: { image: '%s', build: !reset null }\n" "$img"
  if [ -n "$pilot_file" ] && [ -f "$pilot_file" ] && compose_file_has_service "$pilot_file" api-rolling; then
    printf "  api-rolling: { image: '%s', build: !reset null }\n" "$img"
  fi
  printf "  worker: { image: '%s', build: !reset null }\n" "$img"
}

# Whether the host's compose.pilot.yml is, byte for byte, the copy of a release staged on this host (an earlier deploy put it there).
host_pilot_file_is_a_release_copy() {
  local f
  for f in "$DEPLOY_DIR"/releases/*/compose.pilot.yml; do
    if [ -f "$f" ] && cmp -s "$f" "$DEPLOY_DIR/compose.pilot.yml"; then return 0; fi
  done
  return 1
}

# Makes a release directory the active files and exports its images.
ACTIVE_BUILD=''
activate() {
  local rel="$DEPLOY_DIR/releases/$1"
  [ -f "$rel/release.env" ] || die "$EXIT_USAGE" "release directory $rel is incomplete"
  rm -f "$DEPLOY_DIR/compose.pilot.yml.tmp"
  cp -f "$rel/docker-compose.yml" "$DEPLOY_DIR/docker-compose.yml.tmp"
  cp -f "$rel/docker-compose.override.yml" "$DEPLOY_DIR/docker-compose.override.yml.tmp"
  LUDY_IMAGE="$(release_field "$1" IMAGE)"
  LUDY_EXTRACT_IMAGE="$(release_field "$1" EXTRACT_IMAGE)"
  # Empty for a release staged before ludy-media was published (a rollback to it): nothing is pulled for it and its override pins none; its
  # own compose files decide whether media runs (a release from before #2988 keeps it behind the `media` profile).
  LUDY_MEDIA_IMAGE="$(release_field "$1" MEDIA_IMAGE)"
  # The pins of `api` and `worker` follow the layout of now, whatever the release was staged under: taken out of a release
  # staged in the pilot layout when the host has gone back to one container (they would define bare services), put in
  # one staged before (#2133).
  { grep -v -E '^(name:|  (api|api-rolling|worker): \{ image:)' "$DEPLOY_DIR/docker-compose.override.yml.tmp" || true; } >"$DEPLOY_DIR/docker-compose.override.yml.pins"
  if [ -n "$COMPOSE_PROJECT_OVERRIDE" ]; then
    {
      printf 'name: %s\n' "$COMPOSE_PROJECT_OVERRIDE"
      cat "$DEPLOY_DIR/docker-compose.override.yml.pins"
    } >"$DEPLOY_DIR/docker-compose.override.yml.tmp"
    rm -f "$DEPLOY_DIR/docker-compose.override.yml.pins"
  else
    mv -f "$DEPLOY_DIR/docker-compose.override.yml.pins" "$DEPLOY_DIR/docker-compose.override.yml.tmp"
  fi
  local target_pilot=''
  if pilot_layout; then
    if [ -f "$rel/compose.pilot.yml" ]; then
      target_pilot="$rel/compose.pilot.yml"
    elif [ -f "$DEPLOY_DIR/compose.pilot.yml" ]; then
      target_pilot="$DEPLOY_DIR/compose.pilot.yml"
    fi
  fi
  pilot_pins "$LUDY_IMAGE" "$target_pilot" >>"$DEPLOY_DIR/docker-compose.override.yml.tmp"
  # The pilot file ships with the release. A release staged before that (a rollback to it) keeps the host's copy.
  if pilot_layout; then
    if [ -f "$rel/compose.pilot.yml" ]; then
      # The release's copy replaces the host's. Say so when the host's matches no release this host staged, that is when it was edited by hand
      # (#2162); the line names the file, never its content. The host's copy of an earlier release, or of one a failed deploy left, is no edit.
      if [ -f "$DEPLOY_DIR/compose.pilot.yml" ] && ! host_pilot_file_is_a_release_copy; then
        log "replacing $DEPLOY_DIR/compose.pilot.yml with the copy of release $1: the host's copy matches no staged release, so it was edited by hand and that edit is lost (keep host settings in compose.host.yml)"
      fi
      cp -f "$rel/compose.pilot.yml" "$DEPLOY_DIR/compose.pilot.yml.tmp"
    elif [ ! -f "$DEPLOY_DIR/compose.pilot.yml" ]; then
      die "$EXIT_USAGE" "COMPOSE_FILE in $ENV_FILE lists compose.pilot.yml but release $1 does not carry it and $DEPLOY_DIR has none (docs/runbooks/deploy.md, \"The pilot layout\")"
    fi
  fi
  # The three files are moved in a row, so a plain `docker compose` (the backup cron) sees them together as nearly as it can.
  if [ -n "$COMPOSE_PROJECT_OVERRIDE" ] && { plain_compose_omits_override_and_project "$ENV_FILE" || { [ -f "$DEPLOY_DIR/.env" ] && ! [ "$ENV_FILE" -ef "$DEPLOY_DIR/.env" ] && plain_compose_omits_override_and_project "$DEPLOY_DIR/.env"; }; }; then
    local base_yaml_name=''
    base_yaml_name="$(compose_file_yaml_name "$DEPLOY_DIR/docker-compose.yml.tmp")"
    if [ "$base_yaml_name" != "$COMPOSE_PROJECT_OVERRIDE" ]; then
      {
        printf 'name: %s\n' "$COMPOSE_PROJECT_OVERRIDE"
        grep -v -E '^name:' "$DEPLOY_DIR/docker-compose.yml.tmp" || true
      } >"$DEPLOY_DIR/docker-compose.yml.proj"
      mv -f "$DEPLOY_DIR/docker-compose.yml.proj" "$DEPLOY_DIR/docker-compose.yml.tmp"
    fi
  fi
  if [ -n "${PRE_ACTIVATE_SNAP:-}" ]; then PRE_ACTIVATE_ACTIVE=1; fi
  if [ -f "$DEPLOY_DIR/compose.pilot.yml.tmp" ]; then mv -f "$DEPLOY_DIR/compose.pilot.yml.tmp" "$DEPLOY_DIR/compose.pilot.yml"; fi
  mv -f "$DEPLOY_DIR/docker-compose.yml.tmp" "$DEPLOY_DIR/docker-compose.yml"
  mv -f "$DEPLOY_DIR/docker-compose.override.yml.tmp" "$DEPLOY_DIR/docker-compose.override.yml"
  export LUDY_IMAGE LUDY_EXTRACT_IMAGE LUDY_MEDIA_IMAGE
  # The build the release's image reports on /version; empty for a release deployed without --build.
  ACTIVE_BUILD="$(release_field "$1" BUILD)"
}

# Snapshots pre-existing host Compose files before activate so aborted pre-up-db deploys restore them verbatim (#3972).
snapshot_pre_activate() {
  local current_rel="${1:-}" f
  clear_pre_activate_snap
  PRE_ACTIVATE_SNAP="$(mktemp -d)" || return 1
  PRE_ACTIVATE_RESTORE_REL="$current_rel"
  PRE_ACTIVATE_ACTIVE=0
  for f in docker-compose.yml docker-compose.override.yml compose.pilot.yml; do
    if [ -f "$DEPLOY_DIR/$f" ]; then
      cp -f "$DEPLOY_DIR/$f" "$PRE_ACTIVATE_SNAP/$f" || { rm -rf "$PRE_ACTIVATE_SNAP"; PRE_ACTIVATE_SNAP=''; PRE_ACTIVATE_RESTORE_REL=''; return 1; }
      printf '1\n' >"$PRE_ACTIVATE_SNAP/$f.present" || { rm -rf "$PRE_ACTIVATE_SNAP"; PRE_ACTIVATE_SNAP=''; PRE_ACTIVATE_RESTORE_REL=''; return 1; }
    else
      printf '0\n' >"$PRE_ACTIVATE_SNAP/$f.present" || { rm -rf "$PRE_ACTIVATE_SNAP"; PRE_ACTIVATE_SNAP=''; PRE_ACTIVATE_RESTORE_REL=''; return 1; }
    fi
  done
}

restore_pre_activate() {
  local current_rel="${1:-}" f restore_ok=1
  rm -f "$DEPLOY_DIR/docker-compose.yml.tmp" "$DEPLOY_DIR/docker-compose.yml.proj" \
    "$DEPLOY_DIR/docker-compose.override.yml.tmp" "$DEPLOY_DIR/docker-compose.override.yml.pins" \
    "$DEPLOY_DIR/compose.pilot.yml.tmp" 2>/dev/null || true
  if [ -n "${PRE_ACTIVATE_SNAP:-}" ] && [ -d "$PRE_ACTIVATE_SNAP" ]; then
    for f in docker-compose.yml docker-compose.override.yml compose.pilot.yml; do
      if [ "$(cat "$PRE_ACTIVATE_SNAP/$f.present" 2>/dev/null || echo 0)" = 1 ] && [ -f "$PRE_ACTIVATE_SNAP/$f" ]; then
        if cp -f "$PRE_ACTIVATE_SNAP/$f" "$DEPLOY_DIR/$f.restore.tmp" && mv -f "$DEPLOY_DIR/$f.restore.tmp" "$DEPLOY_DIR/$f"; then
          :
        else
          rm -f "$DEPLOY_DIR/$f.restore.tmp" 2>/dev/null || true
          restore_ok=0
        fi
      else
        if ! rm -f "$DEPLOY_DIR/$f"; then
          restore_ok=0
        fi
      fi
    done
    if ((restore_ok == 1)); then
      clear_pre_activate_snap
      return 0
    fi
    PRE_ACTIVATE_ACTIVE=0
    PRE_ACTIVATE_KEEP_SNAP=1
    err "could not restore pre-deploy compose files into $DEPLOY_DIR; snapshot kept at $PRE_ACTIVATE_SNAP"
    return 1
  fi
  PRE_ACTIVATE_ACTIVE=0
  if [ -n "$current_rel" ]; then
    activate "$current_rel"
  fi
}

release_field() { sed -n "s/^$2=//p" "$DEPLOY_DIR/releases/$1/release.env" | head -n 1; }

# Services by role, from the active files and the profiles enabled in the env file (COMPOSE_PROFILES).
SERVICES=()
load_services() {
  local out
  out="$(dc config --services)" || return 1
  mapfile -t SERVICES <<<"$out"
}
has_service() {
  local s
  for s in "${SERVICES[@]}"; do [ "$s" = "$1" ] && return 0; done
  return 1
}
# One-shot jobs and the app are rolled by name; everything else (Supabase Auth, ludy-extract, ludy-media, a reverse proxy from
# compose.host.yml) is infrastructure and starts before the app. Both `ludy` and `crove` are excluded so rolling back to an older
# release keeps working (#3972). The prober starts last.
infra_services() {
  local s
  for s in "${SERVICES[@]}"; do
    case "$s" in db | migrate | auth-grants | usage | ludy | crove | api | api-rolling | worker | prober | '') ;; *) printf '%s\n' "$s" ;; esac
  done
}

# The app's HTTP service and the loopback URL the smoke test uses (tolerating older releases named `crove`).
api_service() {
  if has_service api; then echo api; elif has_service ludy; then echo ludy; else echo crove; fi
}

unquote_compose_scalar() {
  local line="$1"
  line="${line#"${line%%[![:space:]]*}"}"
  if [[ "$line" =~ ^\"([^\"]*)\"[[:space:]]*(#.*)?$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ "$line" =~ ^\'([^\']*)\'[[:space:]]*(#.*)?$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    line="${line%%[[:space:]]#*}"
    line="${line%"${line##*[![:space:]]}"}"
    printf '%s' "$line"
  fi
}

# Normalizes a Docker Compose project name to match Compose rules and validates non-empty format (#3972).
normalize_project_name() {
  local raw="$1"
  raw="${raw,,}"
  raw="${raw//[^a-z0-9_-]/}"
  [[ "$raw" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || return 1
  printf '%s' "$raw"
}

# Extracts the normalized project name from captured `docker compose config` YAML output.
compose_project_from_yaml() {
  local config_out="$1" line raw=''
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^name:[[:space:]]*(.+)$ ]]; then
      raw="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
      break
    fi
  done <<<"$config_out"
  normalize_project_name "$raw"
}

# Resolved project name from the merged Compose configuration (honoring COMPOSE_PROJECT_NAME, .env, docker-compose.yml,
# and overrides such as compose.host.yml). Fails closed if the project name cannot be determined.
compose_project() {
  local config_out
  config_out="$(dc config 2>/dev/null)" || return 1
  compose_project_from_yaml "$config_out"
}

# Prints `volume:<docker_volume>` or `bind:<host_path>` mounted at <target_path> on the first matching service
# (<service_regex>) in captured `docker compose config` YAML, or empty if no matching service defines that target.
compose_target_mount() {
  local config_out="$1" proj="$2" target_path="$3" svc_re="$4"
  local line section='' in_svc=0 in_vols=0 cur_type='' cur_src='' cur_tgt='' cur_subpath='' mount_type='' mount_src='' mount_subpath='' matched_cur=0
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0
      in_vols=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
        if [[ "${BASH_REMATCH[1]}" =~ ^($svc_re)$ ]]; then in_svc=1; else in_svc=0; fi
        in_vols=0
        continue
      fi
      if ((in_svc)); then
        if [[ "$line" =~ ^[[:space:]]{4}volumes:[[:space:]]*(\[\][[:space:]]*)?$ ]]; then
          in_vols=1
          cur_type=''; cur_src=''; cur_tgt=''; cur_subpath=''; matched_cur=0
          continue
        elif [[ "$line" =~ ^[[:space:]]{4}[a-zA-Z0-9._-]+: ]]; then
          in_vols=0
          continue
        fi
        if ((in_vols)); then
          if [[ "$line" =~ ^[[:space:]]*-[[:space:]]+(.*)$ ]]; then
            local item="${BASH_REMATCH[1]}"
            cur_type=''; cur_src=''; cur_tgt=''; cur_subpath=''; matched_cur=0
            if [[ "$item" =~ ^type:[[:space:]]*(.+)$ ]]; then
              cur_type="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
            elif [[ "$item" =~ ^source:[[:space:]]*(.+)$ ]]; then
              cur_src="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
            elif [[ "$item" =~ ^target:[[:space:]]*(.+)$ ]]; then
              cur_tgt="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
            elif [[ "$item" =~ ^subpath:[[:space:]]*(.+)$ ]]; then
              cur_subpath="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
              cur_subpath="${cur_subpath#/}"; cur_subpath="${cur_subpath%/}"
            elif [[ "$item" =~ ^([^:]+):([^:]+)(:[^:]*)?$ ]]; then
              local s_raw t_raw
              s_raw="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
              t_raw="$(unquote_compose_scalar "${BASH_REMATCH[2]}")"
              if [ "$t_raw" = "$target_path" ]; then
                mount_src="$s_raw"
                mount_subpath=''
                if [[ "$s_raw" == /* || "$s_raw" == .* ]]; then mount_type=bind; else mount_type=volume; fi
                break
              fi
            fi
          elif [[ "$line" =~ ^[[:space:]]+type:[[:space:]]*(.+)$ ]]; then
            cur_type="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
          elif [[ "$line" =~ ^[[:space:]]+source:[[:space:]]*(.+)$ ]]; then
            cur_src="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
          elif [[ "$line" =~ ^[[:space:]]+target:[[:space:]]*(.+)$ ]]; then
            cur_tgt="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
          elif [[ "$line" =~ ^[[:space:]]+subpath:[[:space:]]*(.+)$ ]]; then
            cur_subpath="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
            cur_subpath="${cur_subpath#/}"; cur_subpath="${cur_subpath%/}"
            if ((matched_cur)); then mount_subpath="$cur_subpath"; fi
          fi
          if [ "$cur_tgt" = "$target_path" ] && [ -n "$cur_src" ]; then
            mount_type="${cur_type:-volume}"
            mount_src="$cur_src"
            mount_subpath="$cur_subpath"
            matched_cur=1
          fi
        fi
      fi
    fi
  done <<<"$config_out"

  [ -n "$mount_src" ] || return 0
  if [ "$mount_type" = bind ] || [[ "$mount_src" == /* || "$mount_src" == .* ]]; then
    if [[ "$mount_src" == /* ]]; then
      printf 'bind:%s' "$mount_src"
    else
      printf 'bind:%s/%s' "$DEPLOY_DIR" "${mount_src#./}"
    fi
    return 0
  fi

  section=''
  local vol_key_match=0 resolved_name=''
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      vol_key_match=0
      continue
    fi
    if [ "$section" = volumes ]; then
      if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*.*)?$ ]]; then
        if [ "${BASH_REMATCH[1]}" = "$mount_src" ]; then vol_key_match=1; else vol_key_match=0; fi
        continue
      fi
      if ((vol_key_match)) && [[ "$line" =~ ^[[:space:]]{4}name:[[:space:]]*(.+)$ ]]; then
        resolved_name="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
        break
      fi
    fi
  done <<<"$config_out"

  if [ -n "$mount_subpath" ]; then
    printf 'volume:%s:%s' "${resolved_name:-${proj}_${mount_src}}" "$mount_subpath"
  else
    printf 'volume:%s' "${resolved_name:-${proj}_${mount_src}}"
  fi
}

# Appends $item to newline-separated list $cur_lines only when $item is non-empty and not already present.
append_unique_line() {
  local cur="$1" item="$2" line
  [ -n "$item" ] || { printf '%s' "$cur"; return 0; }
  while IFS= read -r line; do
    if [ "$line" = "$item" ]; then
      printf '%s' "$cur"
      return 0
    fi
  done <<<"$cur"
  if [ -n "$cur" ]; then
    printf '%s\n%s' "$cur" "$item"
  else
    printf '%s' "$item"
  fi
}

# Appends all unique non-empty lines from $add onto newline-separated list $cur.
append_unique_lines() {
  local cur="$1" add="$2" line=''
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    cur="$(append_unique_line "$cur" "$line")"
  done <<<"$add"
  printf '%s' "$cur"
}

# Reads the last effective assignment for $target in $file (default $ENV_FILE), trimmed and unquoted like dotenv.
env_var_last_value() {
  local target="$1" file="${2:-$ENV_FILE}" line raw val='' found=0 in_quote=''
  [ -n "$file" ] && [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ -n "$in_quote" ]; then
      if deploy_dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; fi
      continue
    fi
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$ ]]; then
      if [ "${BASH_REMATCH[2]}" = "$target" ]; then
        raw="${BASH_REMATCH[3]}"
        found=1
        if deploy_dotenv_rhs_open_quote "$raw"; then
          in_quote="$DEPLOY_OPEN_QUOTE"
          continue
        fi
        if [[ "$raw" =~ ^[[:space:]]+# ]]; then
          val=''
        else
          val="${raw#"${raw%%[![:space:]]*}"}"
          if [[ "$val" =~ ^(\"\"|\'\')[[:space:]]*(#.*)?$ ]]; then
            val=''
          else
            val="${val%%[[:space:]]#*}"
            val="${val%"${val##*[![:space:]]}"}"
            case "$val" in
              \"*\") val="${val#\"}"; val="${val%\"}" ;;
              \'*\') val="${val#\'}"; val="${val%\'}" ;;
            esac
          fi
        fi
      elif deploy_dotenv_rhs_open_quote "${BASH_REMATCH[3]}"; then
        in_quote="$DEPLOY_OPEN_QUOTE"
      fi
    fi
  done <"$file"
  ((found)) || return 1
  printf '%s' "$val"
}

# Returns 0 if resolved Compose config YAML defines service $svc under top-level services.
compose_has_service() {
  local config_out="$1" target_svc="$2" line section=''
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      continue
    fi
    if [ "$section" = services ] && [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
      if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then return 0; fi
    fi
  done <<<"$config_out"
  return 1
}

# Returns 0 if $svc exists in $config_out and is not gated out by inactive Compose profiles.
compose_service_is_enabled() {
  local config_out="$1" target_svc="$2" line section='' in_svc=0 in_prof=0 has_prof=0 item p active_csv active_p
  local -a svc_profs=() active_profs=()
  compose_has_service "$config_out" "$target_svc" || return 1
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0; in_prof=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
        if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then in_svc=1; else in_svc=0; fi
        in_prof=0
        continue
      fi
      if ((in_svc)); then
        if [[ "$line" =~ ^[[:space:]]{4}profiles:[[:space:]]*(.*)$ ]]; then
          local rest="${BASH_REMATCH[1]}"
          rest="${rest%%#*}"
          rest="${rest#"${rest%%[![:space:]]*}"}"
          rest="${rest%"${rest##*[![:space:]]}"}"
          has_prof=1
          if [ -z "$rest" ]; then
            in_prof=1
          elif [ "$rest" = '[]' ]; then
            return 0
          elif [[ "$rest" =~ ^\[(.*)\]$ ]]; then
            local inner="${BASH_REMATCH[1]}"
            IFS=',' read -ra svc_profs <<<"$inner"
            in_prof=0
          fi
          continue
        elif [[ "$line" =~ ^[[:space:]]{4}[a-zA-Z0-9._-]+: ]]; then
          in_prof=0
          continue
        fi
        if ((in_prof)) && [[ "$line" =~ ^[[:space:]]*-[[:space:]]*(.+)$ ]]; then
          svc_profs+=("${BASH_REMATCH[1]}")
        fi
      fi
    fi
  done <<<"$config_out"

  ((has_prof)) || return 0
  ((${#svc_profs[@]} > 0)) || return 0
  active_csv="${COMPOSE_PROFILES:-}"
  if [ -z "$active_csv" ]; then
    active_csv="$(env_var_last_value COMPOSE_PROFILES || true)"
  fi
  [ -n "$active_csv" ] || return 1
  IFS=',' read -ra active_profs <<<"$active_csv"
  for item in "${svc_profs[@]}"; do
    item="$(unquote_compose_scalar "$item")"
    for active_p in "${active_profs[@]}"; do
      active_p="${active_p#"${active_p%%[![:space:]]*}"}"
      active_p="${active_p%"${active_p##*[![:space:]]}"}"
      if [ -n "$active_p" ] && { [ "$active_p" = '*' ] || [ "$active_p" = "$item" ]; }; then
        return 0
      fi
    done
  done
  return 1
}

# Reads resolved environment variable $var from service $svc in Compose config YAML.
compose_service_env_value() {
  local config_out="$1" target_svc="$2" target_var="$3" line section='' in_svc=0 in_env=0 k raw
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0; in_env=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
        if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then in_svc=1; else in_svc=0; fi
        in_env=0
        continue
      fi
      if ((in_svc)); then
        if [[ "$line" =~ ^[[:space:]]{4}environment:[[:space:]]*(\{\}[[:space:]]*|\[\][[:space:]]*)?$ ]]; then
          in_env=1
          continue
        elif [[ "$line" =~ ^[[:space:]]{4}[a-zA-Z0-9._-]+: ]]; then
          in_env=0
          continue
        fi
        if ((in_env)); then
          if [[ "$line" =~ ^[[:space:]]{6}([A-Za-z_][A-Za-z0-9_]*):[[:space:]]*(.*)$ ]]; then
            k="${BASH_REMATCH[1]}"
            raw="${BASH_REMATCH[2]}"
          elif [[ "$line" =~ ^[[:space:]]*-[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
            k="${BASH_REMATCH[1]}"
            raw="${BASH_REMATCH[2]}"
          else
            continue
          fi
          if [ "$k" = "$target_var" ]; then
            raw="$(unquote_compose_scalar "$raw")"
            if [ "$raw" = 'null' ]; then raw=''; fi
            printf '%s' "$raw"
            return 0
          fi
        fi
      fi
    fi
  done <<<"$config_out"
  return 1
}

# Returns 0 when configured storage backend is local (default when STORAGE is unset/empty).
storage_is_local() {
  local config_out="$1" svc val=''
  for svc in api worker ludy crove; do
    compose_service_is_enabled "$config_out" "$svc" || continue
    if val="$(compose_service_env_value "$config_out" "$svc" STORAGE 2>/dev/null)" && [ -n "$val" ]; then
      [ "$val" = local ]
      return $?
    fi
  done
  val="${STORAGE:-}"
  if [ -z "$val" ]; then
    val="$(env_var_last_value STORAGE || true)"
  fi
  [ -z "$val" ] || [ "$val" = local ]
}

# Validates a PGDATA relative subdirectory under /var/lib/postgresql/data (empty = mount root).
validate_pgdata_subpath() {
  local sub="$1"
  [ -n "$sub" ] || return 0
  [[ "$sub" =~ ^[A-Za-z0-9._/-]+$ ]] || return 1
  case "/$sub/" in
    */../* | */./* | *//* ) return 1 ;;
  esac
  return 0
}

# Normalizes a raw PGDATA path to a validated relative subdir under /var/lib/postgresql/data (empty = root) (#3972).
normalize_pgdata_subpath() {
  local pg="$1" sub=''
  while [[ "$pg" == */ && "$pg" != / ]]; do pg="${pg%/}"; done
  if [ -z "$pg" ] || [ "$pg" = /var/lib/postgresql/data ]; then
    return 0
  fi
  case "$pg" in
    /var/lib/postgresql/data/*)
      sub="${pg#/var/lib/postgresql/data/}"
      while [[ "$sub" == */ ]]; do sub="${sub%/}"; done
      validate_pgdata_subpath "$sub" || return 1
      printf '%s' "$sub"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Reads the top-level `name:` scalar from a compose YAML file (trimmed/unquoted, empty if absent).
compose_file_yaml_name() {
  local file="$1" val=''
  [ -f "$file" ] || return 0
  val="$(sed -n -E 's/\r$//; s/[[:space:]]+#.*$//; s/^name:[[:space:]]*//p' "$file" | head -n 1 || true)"
  unquote_compose_scalar "$val"
}

# Returns 0 when COMPOSE_FILE omits docker-compose.override.yml and $target_env defines no COMPOSE_PROJECT_NAME (#3972).
plain_compose_omits_override_and_project() {
  local target_env="${1:-$ENV_FILE}" dir_norm="${DEPLOY_DIR%/}" item='' has_ov=0
  [ -n "$dir_norm" ] || dir_norm='/'
  deploy_parse_compose_file_items "$target_env" || return 1
  [ -n "$DEPLOY_COMPOSE_FILE_RAW" ] || return 1
  for item in "${DEPLOY_COMPOSE_FILE_ITEMS[@]+"${DEPLOY_COMPOSE_FILE_ITEMS[@]}"}"; do
    if [ "$(deploy_norm_compose_path "$item")" = "$dir_norm/docker-compose.override.yml" ]; then
      has_ov=1
      break
    fi
  done
  ((has_ov == 0)) && ! env_var_is_set COMPOSE_PROJECT_NAME "$target_env"
}

# Checks whether plain `docker compose` after rollback to $previous_name stays on $rollback_proj (#3972).
ROLLBACK_PROJ_ERR=''
check_rollback_plain_project() {
  local rollback_proj="$1" release_compose="$2" previous_name="$3" check_env="${4:-$ENV_FILE}"
  local env_proj='' norm_env_proj='' resolved_name='' norm_yaml='' item='' resolved='' n='' dir_norm="${DEPLOY_DIR%/}"
  [ -n "$dir_norm" ] || dir_norm='/'
  ROLLBACK_PROJ_ERR=''
  [ -n "$rollback_proj" ] || return 0
  if ! env_proj="$(deploy_dotenv_eval_key "$check_env" COMPOSE_PROJECT_NAME 1 2>/dev/null)"; then
    ROLLBACK_PROJ_ERR="cannot roll back to $previous_name on project $rollback_proj: cannot parse COMPOSE_PROJECT_NAME in $check_env"
    return 1
  fi
  if [ -n "$env_proj" ]; then
    norm_env_proj="$(normalize_project_name "$env_proj" || true)"
    if [ "$norm_env_proj" != "$rollback_proj" ]; then
      ROLLBACK_PROJ_ERR="cannot roll back to $previous_name on project $rollback_proj: $check_env sets COMPOSE_PROJECT_NAME=$env_proj, so plain docker compose would target a different project; update COMPOSE_PROJECT_NAME=$rollback_proj in $check_env first"
      return 1
    fi
    return 0
  fi
  if plain_compose_omits_override_and_project "$check_env"; then
    if [ "$(compose_file_yaml_name "$release_compose")" != "$rollback_proj" ]; then
      ROLLBACK_PROJ_ERR="cannot roll back to $previous_name on project $rollback_proj: COMPOSE_FILE in $check_env omits docker-compose.override.yml and defines no COMPOSE_PROJECT_NAME, so plain docker compose would switch projects after rollback; add docker-compose.override.yml to COMPOSE_FILE or set COMPOSE_PROJECT_NAME=$rollback_proj in $check_env first"
      return 1
    fi
  fi
  if ! deploy_parse_compose_file_items "$check_env"; then
    ROLLBACK_PROJ_ERR="cannot roll back to $previous_name on project $rollback_proj: cannot parse COMPOSE_FILE or COMPOSE_PATH_SEPARATOR in $check_env"
    return 1
  fi
  if [ -n "$DEPLOY_COMPOSE_FILE_RAW" ]; then
    for item in "${DEPLOY_COMPOSE_FILE_ITEMS[@]+"${DEPLOY_COMPOSE_FILE_ITEMS[@]}"}"; do
      resolved="$(deploy_norm_compose_path "$item")"
      if [ "$resolved" = "$dir_norm/docker-compose.yml" ]; then
        n="$(compose_file_yaml_name "$release_compose")"
        if [ -n "$n" ]; then resolved_name="$n"; fi
      elif [ "$resolved" = "$dir_norm/docker-compose.override.yml" ]; then
        resolved_name="$rollback_proj"
      else
        if [ -f "$resolved" ]; then
          n="$(compose_file_yaml_name "$resolved")"
          if [ -n "$n" ]; then resolved_name="$n"; fi
        fi
      fi
    done
    if [ -n "$resolved_name" ] && [[ "$resolved_name" != *\$* ]]; then
      norm_yaml="$(normalize_project_name "$resolved_name" || true)"
      if [ "$norm_yaml" != "$rollback_proj" ]; then
        ROLLBACK_PROJ_ERR="cannot roll back to $previous_name on project $rollback_proj: COMPOSE_FILE in $check_env resolves plain docker compose to project '$resolved_name'; set COMPOSE_PROJECT_NAME=$rollback_proj in $check_env first"
        return 1
      fi
    fi
  fi
  return 0
}

# Resolves merged Compose configuration as plain `docker compose` (no -p override) loads it in $DEPLOY_DIR.
# When $1 is empty, omits --env-file so Compose reads $DEPLOY_DIR/.env identically to tools/backup/lib.sh (#3972).
plain_compose_config() {
  local env_opt="${1:-}"
  local -a env_args=()
  if [ -n "$env_opt" ]; then
    env_args=(--env-file "$env_opt")
  fi
  (
    cd "$DEPLOY_DIR" && \
    env -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u COMPOSE_PATH_SEPARATOR \
      ${DC_PREFIX[@]+"${DC_PREFIX[@]}"} docker compose \
      --project-directory "$DEPLOY_DIR" "${env_args[@]+"${env_args[@]}"}" config 2>/dev/null
  )
}

# Reads resolved image reference for service $svc from Compose config YAML.
compose_service_image() {
  local config_out="$1" target_svc="$2" line section='' in_svc=0 raw=''
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
        if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then in_svc=1; else in_svc=0; fi
        continue
      fi
      if ((in_svc)) && [[ "$line" =~ ^[[:space:]]{4}image:[[:space:]]*(.+)$ ]]; then
        raw="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
        if [ -n "$raw" ] && [ "$raw" != 'null' ]; then
          printf '%s' "$raw"
          return 0
        fi
      fi
    fi
  done <<<"$config_out"
  return 1
}

# Inspects local image metadata for default ENV PGDATA.
# Returns: 0 = ENV PGDATA found (prints value), 1 = image inspected without ENV PGDATA, 2 = inspect failed or image absent (#3972).
image_env_pgdata() {
  local img="$1" env_out line found=0 raw=''
  [ -n "$img" ] || return 2
  env_out="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$img" 2>/dev/null)" || return 2
  while IFS= read -r line; do
    line="${line%$'\r'}"
    case "$line" in
      PGDATA=*) found=1; raw="${line#PGDATA=}" ;;
    esac
  done <<<"$env_out"
  ((found)) || return 1
  printf '%s' "$raw"
}

# Pulls a compose service image into temporary credentials (when configured) so ENV PGDATA can be inspected (#3972).
pull_image_for_inspect() {
  local img="$1" rc=0
  [ -n "$img" ] || return 1
  if [ -n "${REGISTRY_PASSWORD:-}" ] && [ -n "${REGISTRY:-}" ] && [[ "$img" == "$REGISTRY"/* ]]; then
    PULL_CONFIG="$(mktemp -d)" || return 1
    if ! printf '%s' "$REGISTRY_PASSWORD" | DOCKER_CONFIG="$PULL_CONFIG" docker login --username "$REGISTRY_USER" --password-stdin "$REGISTRY" >/dev/null 2>&1; then
      rc=1
    elif ! DOCKER_CONFIG="$PULL_CONFIG" docker pull --quiet "$img" >/dev/null 2>&1; then
      rc=1
    fi
    rm -rf "$PULL_CONFIG"
    PULL_CONFIG=''
    return "$rc"
  fi
  docker pull --quiet "$img" >/dev/null 2>&1
}

# Returns 0 with the first nested target path under /var/lib/postgresql/data/* mounted on service db (#3972).
compose_nested_db_mount() {
  local config_out="$1" line section='' in_db=0 in_vols=0 tgt=''
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      in_db=0; in_vols=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
        if [ "${BASH_REMATCH[1]}" = db ]; then in_db=1; else in_db=0; fi
        in_vols=0
        continue
      fi
      if ((in_db)); then
        if [[ "$line" =~ ^[[:space:]]{4}volumes:[[:space:]]*(\[\][[:space:]]*)?$ ]]; then
          in_vols=1
          continue
        elif [[ "$line" =~ ^[[:space:]]{4}[a-zA-Z0-9._-]+: ]]; then
          in_vols=0
          continue
        fi
        if ((in_vols)); then
          tgt=''
          if [[ "$line" =~ ^[[:space:]]*-[[:space:]]+target:[[:space:]]*(.+)$ ]] || [[ "$line" =~ ^[[:space:]]+target:[[:space:]]*(.+)$ ]]; then
            tgt="$(unquote_compose_scalar "${BASH_REMATCH[1]}")"
          elif [[ "$line" =~ ^[[:space:]]*-[[:space:]]+([^:]+):([^:]+)(:[^:]*)?$ ]]; then
            tgt="$(unquote_compose_scalar "${BASH_REMATCH[2]}")"
          fi
          tgt="${tgt%/}"
          if [[ "$tgt" == /var/lib/postgresql/data/* ]]; then
            printf '%s' "$tgt"
            return 0
          fi
        fi
      fi
    fi
  done <<<"$config_out"
  return 1
}

# Resolves normalized PGDATA subpath under /var/lib/postgresql/data from service $svc (or its image ENV PGDATA).
# Returns 0 on valid path, 1 on invalid PGDATA path outside /var/lib/postgresql/data, 2 when image metadata cannot be inspected (#3972).
compose_service_pgdata_subpath() {
  local config_out="$1" svc="$2" allow_pull="${3:-0}" pg='' img='' rc=0
  pg="$(compose_service_env_value "$config_out" "$svc" PGDATA 2>/dev/null || true)"
  if [ -z "$pg" ]; then
    if img="$(compose_service_image "$config_out" "$svc" 2>/dev/null)" && [ -n "$img" ]; then
      rc=0
      pg="$(image_env_pgdata "$img" 2>/dev/null)" || rc=$?
      if ((rc == 2)) && [ "$allow_pull" = 1 ]; then
        if pull_image_for_inspect "$img"; then
          rc=0
          pg="$(image_env_pgdata "$img" 2>/dev/null)" || rc=$?
        fi
      fi
      if ((rc == 2)); then
        return 2
      elif ((rc == 1)); then
        pg=''
      fi
    fi
  fi
  normalize_pgdata_subpath "$pg" || return 1
}

# Returns 0 if a compose YAML file defines service $svc under top-level services.
compose_file_has_service() {
  local file="$1" target_svc="$2" line in_services=0 indent=''
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*(#.*|\{\}[[:space:]]*)?)?$ ]]; then
      if [ "${BASH_REMATCH[1]}" = services ]; then in_services=1; indent=''; else in_services=0; fi
      continue
    fi
    if ((in_services)) && [[ "$line" =~ ^([[:space:]]+)([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
      local cur_indent="${BASH_REMATCH[1]}" cur_svc="${BASH_REMATCH[2]}"
      if [ -z "$indent" ]; then indent="$cur_indent"; fi
      if [ "$cur_indent" = "$indent" ] && [ "$cur_svc" = "$target_svc" ]; then
        return 0
      fi
    fi
  done <"$file"
  return 1
}

# Rejects pre-Stage-7 --compose files that define crove / crove-extract / crove-media without Stage 7 replacements (#3972).
check_release_compose_services() {
  local compose_file="$1" pair old_svc new_svc
  for pair in crove:ludy crove-extract:ludy-extract crove-media:ludy-media; do
    old_svc="${pair%%:*}"
    new_svc="${pair#*:}"
    if compose_file_has_service "$compose_file" "$old_svc" && ! compose_file_has_service "$compose_file" "$new_svc"; then
      die "$EXIT_USAGE" "--compose file $compose_file defines pre-Stage-7 service '$old_svc' without '$new_svc'; deploy with a Stage 7 docker-compose.yml (#3972)"
    fi
  done
}

# Parses `docker inspect --format '{{json .HostConfig.Mounts}}'` and emits `<Target>|<Type>|<Source>|<Subpath>` lines
# for mounts with non-empty VolumeOptions.Subpath (#3972).
parse_hostconfig_subpath_mounts() {
  awk '
  BEGIN {
    s = ""
    while ((getline line) > 0) s = s "\n" line
    gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
    if (s == "" || s == "null" || s == "[]") exit 0
    n = length(s)
    if (substr(s, 1, 1) != "[" || substr(s, n, 1) != "]") exit 1
    in_str = 0; esc = 0; str_val = ""
    depth = 0; arr_depth = 0; expect_key = 0; expect_val = 0
    cur_key = ""; d2_key = ""
    m_type = ""; m_src = ""; m_tgt = ""; m_sub = ""
    in_elem = 0
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (in_str) {
        if (esc) {
          if (c == "n") str_val = str_val "\n"
          else if (c == "r") str_val = str_val "\r"
          else if (c == "t") str_val = str_val "\t"
          else str_val = str_val c
          esc = 0
        } else if (c == "\\") {
          esc = 1
        } else if (c == "\"") {
          in_str = 0
          if (depth == 1 && arr_depth == 1 && expect_key) {
            cur_key = str_val
            expect_key = 0
          } else if (depth == 1 && arr_depth == 1 && expect_val) {
            if (cur_key == "Type") m_type = str_val
            else if (cur_key == "Source") m_src = str_val
            else if (cur_key == "Target") m_tgt = str_val
            expect_val = 0
          } else if (depth == 2 && arr_depth == 1 && cur_key == "VolumeOptions") {
            if (expect_key) {
              d2_key = str_val
              expect_key = 0
            } else if (expect_val) {
              if (d2_key == "Subpath") m_sub = str_val
              expect_val = 0
            }
          }
        } else {
          str_val = str_val c
        }
        continue
      }
      if (c == "\"") {
        in_str = 1; esc = 0; str_val = ""
        continue
      }
      if (c ~ /[[:space:]]/) continue
      if (c == "{") {
        depth++
        if (depth == 1 && arr_depth == 1) {
          in_elem = 1
          m_type = ""; m_src = ""; m_tgt = ""; m_sub = ""
          cur_key = ""; d2_key = ""; expect_key = 1; expect_val = 0
        } else if (depth == 2 && arr_depth == 1) {
          d2_key = ""; expect_key = (cur_key == "VolumeOptions") ? 1 : 0; expect_val = 0
        } else {
          expect_key = 0; expect_val = 0
        }
      } else if (c == "}") {
        if (depth <= 0) exit 1
        if (depth == 1 && in_elem) {
          gsub(/^\/+|\/+$/, "", m_sub)
          if (m_sub != "" && m_tgt != "" && m_type != "" && m_src != "") {
            printf "%s|%s|%s|%s\n", m_tgt, m_type, m_src, m_sub
          }
          in_elem = 0; cur_key = ""; expect_key = 0; expect_val = 0
        } else if (depth == 2) {
          d2_key = ""; expect_val = 0
        }
        depth--
      } else if (c == "[") {
        arr_depth++
        expect_val = 0
      } else if (c == "]") {
        if (arr_depth <= 0) exit 1
        arr_depth--
      } else if (c == ":") {
        if ((depth == 1 || (depth == 2 && cur_key == "VolumeOptions")) && arr_depth == 1) expect_val = 1
      } else if (c == ",") {
        if (depth == 1 && arr_depth == 1) { expect_key = 1; expect_val = 0; cur_key = "" }
        else if (depth == 2 && arr_depth == 1 && cur_key == "VolumeOptions") { expect_key = 1; expect_val = 0; d2_key = "" }
      } else {
        expect_val = 0
      }
    }
    if (in_str || depth != 0 || arr_depth != 0) exit 1
  }'
}

# Refuses unsupported Compose volume subpath mounts that share one underlying Docker volume (#3972).
reject_volume_subpath() {
  local spec="$1" target="$2" name="$3" current="$4"
  case "$spec" in
    volume:*:*)
      restore_pre_activate "$current"
      record "deploy $name failed: unsupported volume subpath on $target (${spec#volume:})"
      die "$EXIT_FAILED" "unsupported volume subpath mount on $target (${spec#volume:}); use a dedicated volume or bind mount before deploying"
      ;;
  esac
}

# Checks whether a volume or bind directory exists.
# Returns: 0 = exists, 1 = confirmed absent, 2 = Docker inspect error or non-directory path (#3972).
mount_exists() {
  local err p
  case "$1" in
    volume:*)
      if err="$(docker volume inspect "${1#volume:}" 2>&1 >/dev/null)"; then
        return 0
      fi
      case "$err" in
        *'No such volume'* | *'no such volume'* | *'not found'*) return 1 ;;
        *) return 2 ;;
      esac
      ;;
    bind:*)
      p="${1#bind:}"
      if [ -d "$p" ]; then return 0; fi
      if [ ! -e "$p" ] && [ ! -L "$p" ]; then return 1; fi
      return 2
      ;;
    *) return 2 ;;
  esac
}

# Resolves a Docker volume's host Mountpoint path.
# Returns: 0 = printed mountpoint (may be empty), 1 = confirmed absent, 2 = Docker inspect error (#3972).
volume_mountpoint() {
  local vol="$1" out='' rc=0
  out="$(docker volume inspect --format '{{.Mountpoint}}' "$vol" 2>&1)" || rc=$?
  if ((rc == 0)); then
    out="${out%$'\r'}"
    out="${out%%$'\n'*}"
    if [ -n "$out" ]; then
      out="${out%/}"
      [ -n "$out" ] || out='/'
    fi
    printf '%s' "$out"
    return 0
  fi
  case "$out" in
    *'No such volume'* | *'no such volume'* | *'not found'*) return 1 ;;
    *) return 2 ;;
  esac
}

mount_docker_source() {
  case "$1" in
    volume:*) printf '%s' "${1#volume:}" ;;
    bind:*) printf '%s' "${1#bind:}" ;;
    *) printf '%s' "$1" ;;
  esac
}

mount_label() {
  mount_docker_source "$1"
}

# Returns 0 if mount is confirmed absent or contains zero entries; 1 if non-empty or inspect failed (#3972).
mount_is_empty() {
  local src_spec="$1" probe_image="$2" src_m rc=0
  mount_exists "$src_spec" || rc=$?
  if ((rc == 1)); then return 0; fi
  if ((rc != 0)); then return 1; fi
  src_m="$(mount_docker_source "$src_spec")"
  docker run --rm --network none --user 0:0 \
    -v "${src_m}:/src:ro" \
    --entrypoint node "$probe_image" -e '
      const fs = require("node:fs");
      process.exit(fs.readdirSync("/src").length === 0 ? 0 : 1);
    ' >/dev/null 2>&1
}

# Emits shared Node helpers verifying exact directory, symlink, and streaming 64 KiB file-content parity (#3972).
# When exact=true, extra entries present only in dstRoot (e.g. standby.signal) also fail validation.
node_tree_parity_js() {
  cat <<'EOF'
const fs = require("node:fs");
const path = require("node:path");
function readExact(fd, buf, len, pos) {
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, pos + off);
    if (n <= 0) return false;
    off += n;
  }
  return true;
}
function filesEqual(a, b, size) {
  if (size === 0) return true;
  const fdA = fs.openSync(a, "r");
  const fdB = fs.openSync(b, "r");
  try {
    const bufA = Buffer.allocUnsafe(Math.min(size, 65536));
    const bufB = Buffer.allocUnsafe(bufA.length);
    let pos = 0;
    while (pos < size) {
      const toRead = Math.min(bufA.length, size - pos);
      if (!readExact(fdA, bufA, toRead, pos) || !readExact(fdB, bufB, toRead, pos)) return false;
      if (!bufA.subarray(0, toRead).equals(bufB.subarray(0, toRead))) return false;
      pos += toRead;
    }
    return true;
  } finally {
    fs.closeSync(fdA);
    fs.closeSync(fdB);
  }
}
function checkTree(srcRoot, dstRoot, rel, exact) {
  const srcPath = rel ? path.join(srcRoot, rel) : srcRoot;
  const dstPath = rel ? path.join(dstRoot, rel) : dstRoot;
  const entries = fs.readdirSync(srcPath, { withFileTypes: true });
  if (exact) {
    const dstEntries = fs.readdirSync(dstPath, { withFileTypes: true });
    if (dstEntries.length !== entries.length) return false;
    const srcNames = new Set(entries.map((e) => e.name));
    for (const de of dstEntries) {
      if (!srcNames.has(de.name)) return false;
    }
  }
  for (const ent of entries) {
    const childRel = rel ? path.join(rel, ent.name) : ent.name;
    const s = path.join(srcRoot, childRel);
    const d = path.join(dstRoot, childRel);
    let ss, ds;
    try {
      ss = fs.lstatSync(s);
      ds = fs.lstatSync(d);
    } catch {
      return false;
    }
    if (ss.isDirectory()) {
      if (!ds.isDirectory() || !checkTree(srcRoot, dstRoot, childRel, exact)) return false;
    } else if (ss.isSymbolicLink()) {
      if (!ds.isSymbolicLink() || fs.readlinkSync(s) !== fs.readlinkSync(d)) return false;
    } else if (ss.isFile()) {
      if (!ds.isFile() || ss.size !== ds.size || !filesEqual(s, d, ss.size)) return false;
    } else {
      return false;
    }
  }
  return true;
}
EOF
}

# Collects unique active target mounts across enabled services matching space-separated list $svcs (#3972).
compose_active_target_mounts() {
  local config_out="$1" proj="$2" target="$3" svcs="$4" svc m out=''
  for svc in $svcs; do
    if compose_service_is_enabled "$config_out" "$svc"; then
      m="$(compose_target_mount "$config_out" "$proj" "$target" "$svc")"
      out="$(append_unique_line "$out" "$m")"
    fi
  done
  printf '%s' "$out"
}

# Returns 0 if source mount has no PG data OR destination mount holds a complete, cleanly-stopped copy
# (no postmaster.pid, matching PG_VERSION, full global/pg_control equality, and symmetric exact PGDATA parity).
mounts_match_pg_cluster() {
  local src_spec="$1" dst_spec="$2" probe_image="$3" src_sub="${4:-}" dst_sub="${5:-}" src_m dst_m js src_rc=0 dst_rc=0
  validate_pgdata_subpath "$src_sub" || return 1
  validate_pgdata_subpath "$dst_sub" || return 1
  mount_exists "$src_spec" || src_rc=$?
  if ((src_rc == 1)); then return 0; fi
  if ((src_rc != 0)); then return 1; fi
  src_m="$(mount_docker_source "$src_spec")"
  mount_exists "$dst_spec" || dst_rc=$?
  if ((dst_rc == 1)); then
    mount_is_empty "$src_spec" "$probe_image"
    return $?
  elif ((dst_rc != 0)); then
    return 1
  fi
  dst_m="$(mount_docker_source "$dst_spec")"
  js="$(node_tree_parity_js)"
  js+=$'\nconst srcSub = process.env.SRC_PGDATA_SUB || "";\n'
  js+=$'const dstSub = process.env.DST_PGDATA_SUB || "";\n'
  js+=$'const srcPg = srcSub ? "/src/" + srcSub : "/src";\n'
  js+=$'const dstPg = dstSub ? "/dst/" + dstSub : "/dst";\n'
  js+=$'if (fs.readdirSync("/src").length === 0) process.exit(0);\n'
  js+=$'if (srcSub && !fs.existsSync(srcPg)) {\n  if (fs.existsSync("/src/PG_VERSION")) process.exit(1);\n  process.exit(0);\n}\n'
  js+=$'if (srcSub && fs.readdirSync(srcPg).length === 0 && !fs.existsSync("/src/PG_VERSION")) process.exit(0);\n'
  js+=$'if (!fs.existsSync(dstPg)) process.exit(1);\n'
  js+=$'if (fs.existsSync(srcPg + "/postmaster.pid") || fs.existsSync(dstPg + "/postmaster.pid")) process.exit(1);\n'
  js+=$'for (const d of [srcPg, dstPg]) {\n  if (!fs.existsSync(d + "/PG_VERSION") || !fs.existsSync(d + "/global/pg_control")) process.exit(1);\n}\n'
  js+=$'if (!fs.readFileSync(srcPg + "/PG_VERSION").equals(fs.readFileSync(dstPg + "/PG_VERSION"))) process.exit(1);\n'
  js+=$'const a = fs.readFileSync(srcPg + "/global/pg_control");\n'
  js+=$'const b = fs.readFileSync(dstPg + "/global/pg_control");\n'
  js+=$'if (a.length < 8 || a.subarray(0, 8).every((x) => x === 0) || !a.equals(b)) process.exit(1);\n'
  js+=$'if (!checkTree(srcPg, dstPg, "", true)) process.exit(1);\n'
  js+=$'process.exit(0);\n'
  docker run --rm --network none --user 0:0 \
    -e "SRC_PGDATA_SUB=$src_sub" -e "DST_PGDATA_SUB=$dst_sub" \
    -v "${src_m}:/src:ro" -v "${dst_m}:/dst:ro" \
    --entrypoint node "$probe_image" -e "$js" >/dev/null 2>&1
}

# Canonicalizes an absolute bind path, resolving ancestor symlinks even when leaf directories do not exist yet (#3972).
canonicalize_bind_path() {
  local p="${1%/}" suffix='' cur='' parent='' base=''
  [ -n "$p" ] || { printf '/'; return 0; }
  cur="$p"
  while [ ! -d "$cur" ] && [ "$cur" != '/' ] && [ -n "$cur" ]; do
    base="$(basename -- "$cur")"
    suffix="${base}${suffix:+/$suffix}"
    parent="$(dirname -- "$cur")"
    [ "$parent" != "$cur" ] || break
    cur="$parent"
  done
  if [ -d "$cur" ]; then
    cur="$(cd -P "$cur" 2>/dev/null && pwd -P || printf '%s' "$cur")"
  fi
  cur="${cur%/}"
  if [ -z "$cur" ]; then
    printf '/%s' "$suffix"
  elif [ -n "$suffix" ]; then
    printf '%s/%s' "$cur" "$suffix"
  else
    printf '%s' "$cur"
  fi
}

# Returns 0 when two normalized absolute paths are equal or one is a directory ancestor of the other (#3972).
bind_paths_overlap() {
  local a="${1%/}" b="${2%/}"
  [ -n "$a" ] || a='/'
  [ -n "$b" ] || b='/'
  [ "$a" = "$b" ] && return 0
  if [ "$a" = '/' ] || [ "$b" = '/' ]; then return 0; fi
  case "$a" in "$b"/*) return 0 ;; esac
  case "$b" in "$a"/*) return 0 ;; esac
  return 1
}

# Checks that no running, paused, or restarting container outside $allowed_proj (or any active container when
# $allowed_proj is empty) currently mounts $dst_spec. Returns: 0 = verified free, 1 = held by conflicting container,
# 2 = inspect failed (#3972).
check_storage_free() {
  local dst_spec="$1" allowed_proj="${2:-}" dst_type dst_src dst_canon dst_mp='' dst_mp_canon='' mp_rc=0 ps_out cid c_proj c_wdir c_wdir_canon deploy_dir_norm canon_deploy_dir mounts_out still_running m_type m_name m_src m_path m_canon m_mp_rc=0
  local -a cids=()
  case "$dst_spec" in
    volume:*) dst_type='volume'; dst_src="${dst_spec#volume:}" ;;
    bind:*) dst_type='bind'; dst_src="${dst_spec#bind:}" ;;
    *) return 2 ;;
  esac
  dst_src="${dst_src%/}"
  [ -n "$dst_src" ] || dst_src='/'
  dst_canon="$dst_src"
  if [ "$dst_type" = 'bind' ]; then
    dst_canon="$(canonicalize_bind_path "$dst_src")"
  fi
  deploy_dir_norm="${DEPLOY_DIR%/}"
  [ -n "$deploy_dir_norm" ] || deploy_dir_norm='/'
  canon_deploy_dir="$(canonicalize_bind_path "$deploy_dir_norm")"
  ps_out="$(docker ps -q --filter status=running --filter status=paused --filter status=restarting 2>/dev/null)" || return 2
  [ -n "$ps_out" ] || return 0
  if [ "$dst_type" = 'volume' ]; then
    dst_mp="$(volume_mountpoint "$dst_src")" || mp_rc=$?
    if ((mp_rc == 2)); then
      return 2
    elif ((mp_rc == 0)) && [ -n "$dst_mp" ]; then
      dst_mp_canon="$(canonicalize_bind_path "$dst_mp")"
    else
      dst_mp=''
    fi
  fi
  mapfile -t cids <<<"$ps_out"
  for cid in "${cids[@]}"; do
    [ -n "$cid" ] || continue
    if ! c_proj="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$cid" 2>/dev/null)"; then
      still_running="$(docker ps -q --filter status=running --filter status=paused --filter status=restarting --filter "id=$cid" 2>/dev/null)" || return 2
      [ -z "$still_running" ] || return 2
      continue
    fi
    if [ -n "$allowed_proj" ] && [ "$c_proj" = "$allowed_proj" ]; then
      if ! c_wdir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid" 2>/dev/null)"; then
        still_running="$(docker ps -q --filter status=running --filter status=paused --filter status=restarting --filter "id=$cid" 2>/dev/null)" || return 2
        [ -z "$still_running" ] || return 2
        continue
      fi
      if [ -n "$c_wdir" ]; then
        c_wdir="${c_wdir%/}"
        [ -n "$c_wdir" ] || c_wdir='/'
        c_wdir_canon="$(canonicalize_bind_path "$c_wdir")"
        if [ "$c_wdir" = "$deploy_dir_norm" ] || [ "$c_wdir" = "$canon_deploy_dir" ] || [ "$c_wdir_canon" = "$canon_deploy_dir" ]; then
          continue
        fi
      fi
      if [ "$PROJECT_STALE_PROJ" = "$allowed_proj" ] && stale_cid_admitted "$cid"; then
        continue
      fi
    fi
    if ! mounts_out="$(docker inspect --format '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}{{"\n"}}{{end}}' "$cid" 2>/dev/null)"; then
      still_running="$(docker ps -q --filter status=running --filter status=paused --filter status=restarting --filter "id=$cid" 2>/dev/null)" || return 2
      [ -z "$still_running" ] || return 2
      continue
    fi
    while IFS='|' read -r m_type m_name m_src; do
      [ -n "$m_type" ] || continue
      m_path=''
      if [ -n "$m_src" ]; then
        m_path="${m_src%/}"
        [ -n "$m_path" ] || m_path='/'
      elif [ "$m_type" = 'volume' ] && [ -n "$m_name" ]; then
        m_mp_rc=0
        m_path="$(volume_mountpoint "$m_name")" || m_mp_rc=$?
        if ((m_mp_rc == 2)); then
          return 2
        elif ((m_mp_rc != 0)); then
          m_path=''
        fi
      fi
      m_canon=''
      if [ -n "$m_path" ]; then
        m_canon="$(canonicalize_bind_path "$m_path")"
      fi
      if [ "$dst_type" = 'volume' ] && [ "$m_type" = 'volume' ] && [ "$m_name" = "$dst_src" ]; then
        return 1
      fi
      if [ "$dst_type" = 'volume' ] && [ -n "$dst_mp" ] && [ -n "$m_path" ]; then
        if bind_paths_overlap "$m_path" "$dst_mp" || bind_paths_overlap "$m_canon" "$dst_mp_canon"; then
          return 1
        fi
      elif [ "$dst_type" = 'bind' ] && [ -n "$m_path" ]; then
        if bind_paths_overlap "$m_path" "$dst_src" || bind_paths_overlap "$m_canon" "$dst_canon"; then
          return 1
        fi
      fi
    done <<<"$mounts_out"
  done
  return 0
}

# Checks that no existing container (running, paused, restarting, or stopped) uses Compose project name $target_proj
# from another working directory than $DEPLOY_DIR, while admitting stale pre-rename containers whose old
# working_dir no longer exists on disk when $DEPLOY_DIR already holds an active release and at least one owned
# container. Returns: 0 = owned cleanly (or stale services recorded for recreation), 1 = foreign project collision,
# 2 = inspect error (#3972).
PROJECT_CONFLICT_WDIR=''
PROJECT_CONFLICT_CID=''
PROJECT_STALE_PROJ=''
PROJECT_STALE_CIDS=''
PROJECT_STALE_SERVICES=''

# Returns 0 when container ID $1 was admitted as a stale pre-rename container in the current check_project_ownership pass (#3972).
stale_cid_admitted() {
  local cid="${1:-}"
  [ -n "$cid" ] && [ -n "$PROJECT_STALE_CIDS" ] || return 1
  printf '%s\n' "$PROJECT_STALE_CIDS" | grep -qx -F -- "$cid"
}

# Returns 0 when service $1 has an admitted stale pre-rename container in the active Compose project (#3972).
is_stale_ownership_service() {
  local svc="${1:-}" cur_proj=''
  [ -n "$svc" ] && [ -n "$PROJECT_STALE_PROJ" ] && [ -n "$PROJECT_STALE_SERVICES" ] || return 1
  cur_proj="$(compose_project 2>/dev/null || true)"
  [ -n "$cur_proj" ] && [ "$PROJECT_STALE_PROJ" = "$cur_proj" ] || return 1
  printf '%s\n' "$PROJECT_STALE_SERVICES" | grep -qx -F -- "$svc"
}

# Drops service $1 from PROJECT_STALE_SERVICES after recreation, clearing stale ownership state once empty (#3972).
clear_stale_ownership_service() {
  local svc="${1:-}" kept='' line=''
  [ -n "$svc" ] && [ -n "$PROJECT_STALE_SERVICES" ] || return 0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [ "$line" = "$svc" ] && continue
    kept="$(append_unique_line "$kept" "$line")"
  done <<<"$PROJECT_STALE_SERVICES"
  PROJECT_STALE_SERVICES="$kept"
  if [ -z "$PROJECT_STALE_SERVICES" ]; then
    PROJECT_STALE_PROJ=''
    PROJECT_STALE_CIDS=''
  fi
}

# Returns 0 when $1 does not exist on disk and its nearest existing ancestor is a searchable directory (not a dangling symlink, non-directory, or EACCES-masked directory) (#3972).
removed_path_ancestor_searchable() {
  local p="${1:-}" anc='' parent=''
  [ -n "$p" ] && [[ "$p" == /* ]] && [ "$p" != '/' ] || return 1
  [ ! -e "$p" ] && [ ! -L "$p" ] || return 1
  anc="$(dirname -- "$p")"
  while [ -n "$anc" ]; do
    if [ -L "$anc" ] && [ ! -d "$anc" ]; then
      return 1
    fi
    if [ -e "$anc" ]; then
      [ -d "$anc" ] && [ -x "$anc" ] && return 0
      return 1
    fi
    [ "$anc" != '/' ] || return 1
    parent="$(dirname -- "$anc")"
    [ "$parent" != "$anc" ] || return 1
    anc="$parent"
  done
  return 1
}

# Returns 0 iff normalized working_dir $1 (canonicalized $2) is a removed non-root absolute path whose nearest existing ancestor is a searchable directory, rejecting traversal, dangling symlinks, non-directory ancestors, and EACCES-masked directories (#3972).
is_removed_pre_rename_wdir() {
  local c_wdir="${1:-}" c_wdir_canon="${2:-}"
  [ -n "$c_wdir" ] || return 1
  [[ "$c_wdir" == /* ]] || return 1
  [ "$c_wdir" != '/' ] && [ "$c_wdir_canon" != '/' ] || return 1
  case "/$c_wdir/" in
    */../* | */./*) return 1 ;;
  esac
  case "/$c_wdir_canon/" in
    */../* | */./*) return 1 ;;
  esac
  removed_path_ancestor_searchable "$c_wdir" && removed_path_ancestor_searchable "$c_wdir_canon"
}

# Inspects service/oneoff/running labels of stale container $1. Sets STALE_META_SVC and STALE_META_ONEOFF.
# Returns: 0 = valid (non-oneoff or stopped oneoff), 1 = invalid service or running oneoff, 2 = inspect error, 3 = vanished (#3972).
STALE_META_SVC=''
STALE_META_ONEOFF=0
inspect_stale_container_meta() {
  local cid="$1" svc_out='' c_svc='' c_oneoff='' c_running='' c_extra='' still_exists=''
  STALE_META_SVC=''
  STALE_META_ONEOFF=0
  if ! svc_out="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.oneoff"}}|{{.State.Running}}' "$cid" 2>/dev/null)"; then
    still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 2
    [ -z "$still_exists" ] || return 2
    return 3
  fi
  [[ "$svc_out" != *$'\n'* ]] || return 1
  svc_out="${svc_out%$'\r'}"
  [[ "$svc_out" != *$'\r'* ]] || return 1
  [[ "$svc_out" == *'|'*'|'* ]] && [[ "$svc_out" != *'|'*'|'*'|'* ]] || return 1
  IFS='|' read -r c_svc c_oneoff c_running c_extra <<<"$svc_out"
  [ -z "$c_extra" ] || return 1
  c_svc="${c_svc%$'\r'}"
  c_oneoff="${c_oneoff%$'\r'}"
  c_running="${c_running%$'\r'}"
  [[ "$c_svc" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || return 1
  case "${c_oneoff,,}" in
    '' | false | true) ;;
    *) return 1 ;;
  esac
  case "${c_running,,}" in
    true | false) ;;
    *) return 1 ;;
  esac
  if [ "${c_oneoff,,}" = true ]; then
    [ "${c_running,,}" = false ] || return 1
    STALE_META_ONEOFF=1
  fi
  STALE_META_SVC="$c_svc"
  return 0
}

check_project_ownership() {
  local target_proj="$1" deploy_dir_norm='' canon_deploy_dir='' ps_out='' cid='' c_wdir='' c_wdir_canon='' still_exists=''
  local owned_count=0 idx=0 meta_rc=0
  local -a cids=() stale_cids=() stale_wdirs=()
  PROJECT_CONFLICT_WDIR=''
  PROJECT_CONFLICT_CID=''
  PROJECT_STALE_PROJ=''
  PROJECT_STALE_CIDS=''
  PROJECT_STALE_SERVICES=''
  [ -n "$target_proj" ] || return 0
  deploy_dir_norm="${DEPLOY_DIR%/}"
  [ -n "$deploy_dir_norm" ] || deploy_dir_norm='/'
  canon_deploy_dir="$(canonicalize_bind_path "$deploy_dir_norm")"
  ps_out="$(docker ps -a -q --filter "label=com.docker.compose.project=$target_proj" 2>/dev/null)" || return 2
  [ -n "$ps_out" ] || return 0
  mapfile -t cids <<<"$ps_out"
  for cid in "${cids[@]}"; do
    [ -n "$cid" ] || continue
    c_wdir=''
    c_wdir_canon=''
    if ! c_wdir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid" 2>/dev/null)"; then
      still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 2
      [ -z "$still_exists" ] || return 2
      continue
    fi
    c_wdir="${c_wdir%$'\r'}"
    if [ -n "$c_wdir" ]; then
      c_wdir="${c_wdir%/}"
      [ -n "$c_wdir" ] || c_wdir='/'
      c_wdir_canon="$(canonicalize_bind_path "$c_wdir")"
      if [ "$c_wdir" = "$deploy_dir_norm" ] || [ "$c_wdir" = "$canon_deploy_dir" ] || [ "$c_wdir_canon" = "$canon_deploy_dir" ]; then
        owned_count=$((owned_count + 1))
        continue
      fi
    fi
    if ! is_removed_pre_rename_wdir "$c_wdir" "$c_wdir_canon"; then
      PROJECT_CONFLICT_WDIR="${c_wdir:-unknown}"
      PROJECT_CONFLICT_CID="$cid"
      return 1
    fi
    stale_cids+=("$cid")
    stale_wdirs+=("$c_wdir")
  done
  if ((${#stale_cids[@]} == 0)); then
    return 0
  fi
  if [ -z "$(read_state current)" ] || ((owned_count == 0)); then
    PROJECT_CONFLICT_WDIR="${stale_wdirs[0]}"
    PROJECT_CONFLICT_CID="${stale_cids[0]}"
    return 1
  fi
  for idx in "${!stale_cids[@]}"; do
    cid="${stale_cids[$idx]}"
    c_wdir="${stale_wdirs[$idx]}"
    meta_rc=0
    inspect_stale_container_meta "$cid" || meta_rc=$?
    if ((meta_rc == 2)); then
      PROJECT_STALE_CIDS=''
      PROJECT_STALE_SERVICES=''
      return 2
    elif ((meta_rc == 3)); then
      continue
    elif ((meta_rc != 0)); then
      PROJECT_CONFLICT_WDIR="$c_wdir"
      PROJECT_CONFLICT_CID="$cid"
      PROJECT_STALE_CIDS=''
      PROJECT_STALE_SERVICES=''
      return 1
    fi
    if ((STALE_META_ONEOFF)); then
      log "ignoring stopped one-off container $cid ($STALE_META_SVC) left from removed directory $c_wdir"
    else
      PROJECT_STALE_CIDS="$(append_unique_line "$PROJECT_STALE_CIDS" "$cid")"
      PROJECT_STALE_SERVICES="$(append_unique_line "$PROJECT_STALE_SERVICES" "$STALE_META_SVC")"
      log "admitting stale pre-rename container $cid (service $STALE_META_SVC, old working_dir $c_wdir) for recreation under $DEPLOY_DIR"
    fi
  done
  if [ -n "$PROJECT_STALE_CIDS" ]; then
    PROJECT_STALE_PROJ="$target_proj"
  fi
  return 0
}

# Returns 0 if source mount has no entries OR destination mount exists with full recursive directory/symlink/byte parity (#3972).
mount_data_migrated() {
  local src_spec="$1" dst_spec="$2" probe_image="$3" src_m dst_m js src_rc=0 dst_rc=0
  mount_exists "$src_spec" || src_rc=$?
  if ((src_rc == 1)); then return 0; fi
  if ((src_rc != 0)); then return 1; fi
  src_m="$(mount_docker_source "$src_spec")"
  mount_exists "$dst_spec" || dst_rc=$?
  if ((dst_rc == 1)); then
    mount_is_empty "$src_spec" "$probe_image"
    return $?
  elif ((dst_rc != 0)); then
    return 1
  fi
  dst_m="$(mount_docker_source "$dst_spec")"
  js="$(node_tree_parity_js)"
  js+=$'\nprocess.exit(checkTree("/src", "/dst", "", false) ? 0 : 1);\n'
  docker run --rm --network none --user 0:0 \
    -v "${src_m}:/src:ro" -v "${dst_m}:/dst:ro" \
    --entrypoint node "$probe_image" -e "$js" >/dev/null 2>&1
}

# Inspects existing Docker containers belonging to $DEPLOY_DIR (scoped to $target_proj when given) and captures their actual mounted sources and PGDATA (#3972).
PREV_CTR_DB='' PREV_CTR_FILES='' PREV_CTR_KEYS='' PREV_CTR_ARCHIVE='' PREV_CTR_PGDATA='' PREV_CTR_PGDATA_SET=0 PREV_CTR_NESTED_DB=''
detect_prev_container_mounts() {
  local target_proj="${1:-}" wdir canon_dir deploy_dir_norm='' canon_deploy_dir='' ps_out cid c_proj c_wdir c_wdir_canon mounts_out hc_json hc_subpaths env_out env_line still_exists m_dst m_type m_name m_src spec subpath h_tgt h_type h_src h_sub seen_specs seen_cids='' has_db_mount found_pg raw_pg norm_pg proj_owned=0 stale_ok=1 meta_rc=0
  local -a dirs=("$DEPLOY_DIR") cids=() inspect_cids=() stale_cand_cids=()
  PREV_CTR_DB='' PREV_CTR_FILES='' PREV_CTR_KEYS='' PREV_CTR_ARCHIVE='' PREV_CTR_PGDATA='' PREV_CTR_PGDATA_SET=0 PREV_CTR_NESTED_DB=''
  deploy_dir_norm="${DEPLOY_DIR%/}"
  [ -n "$deploy_dir_norm" ] || deploy_dir_norm='/'
  canon_deploy_dir="$(canonicalize_bind_path "$deploy_dir_norm")"
  canon_dir="$(cd -P "$DEPLOY_DIR" 2>/dev/null && pwd -P || true)"
  if [ -n "$canon_dir" ] && [ "$canon_dir" != "$DEPLOY_DIR" ]; then
    dirs+=("$canon_dir")
  fi
  for wdir in "${dirs[@]}"; do
    ps_out="$(docker ps -a -q --filter "label=com.docker.compose.project.working_dir=$wdir" 2>/dev/null)" || return 1
    [ -n "$ps_out" ] || continue
    mapfile -t cids <<<"$ps_out"
    for cid in "${cids[@]}"; do
      [ -n "$cid" ] || continue
      if [ -n "$seen_cids" ] && printf '%s\n' "$seen_cids" | grep -qx -F -- "$cid"; then
        continue
      fi
      seen_cids="$(append_unique_line "$seen_cids" "$cid")"
      if ! c_proj="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$cid" 2>/dev/null)"; then
        still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 1
        [ -z "$still_exists" ] || return 1
        continue
      fi
      case "$c_proj" in
        *-restore-test | crove-restore-* | ludy-restore-*) continue ;;
      esac
      if [ -n "$target_proj" ] && [ "$c_proj" != "$target_proj" ]; then
        continue
      fi
      inspect_cids+=("$cid")
    done
  done
  case "$target_proj" in
    '' | *-restore-test | crove-restore-* | ludy-restore-*) ;;
    *)
      if [ -n "$(read_state current)" ]; then
        ps_out="$(docker ps -a -q --filter "label=com.docker.compose.project=$target_proj" 2>/dev/null)" || return 1
        if [ -n "$ps_out" ]; then
          mapfile -t cids <<<"$ps_out"
          for cid in "${cids[@]}"; do
            [ -n "$cid" ] || continue
            c_wdir=''
            c_wdir_canon=''
            if ! c_wdir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid" 2>/dev/null)"; then
              still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 1
              [ -z "$still_exists" ] || return 1
              continue
            fi
            c_wdir="${c_wdir%$'\r'}"
            if [ -n "$c_wdir" ]; then
              c_wdir="${c_wdir%/}"
              [ -n "$c_wdir" ] || c_wdir='/'
              c_wdir_canon="$(canonicalize_bind_path "$c_wdir")"
              if [ "$c_wdir" = "$deploy_dir_norm" ] || [ "$c_wdir" = "$canon_deploy_dir" ] || [ "$c_wdir_canon" = "$canon_deploy_dir" ]; then
                proj_owned=1
                continue
              fi
            fi
            if ! is_removed_pre_rename_wdir "$c_wdir" "$c_wdir_canon"; then
              stale_ok=0
              break
            fi
            meta_rc=0
            inspect_stale_container_meta "$cid" || meta_rc=$?
            if ((meta_rc == 2)); then
              return 1
            elif ((meta_rc == 3)); then
              continue
            elif ((meta_rc != 0)); then
              stale_ok=0
              break
            fi
            if ((STALE_META_ONEOFF == 0)); then
              stale_cand_cids+=("$cid")
            fi
          done
          if ((proj_owned)) && ((stale_ok)) && ((${#stale_cand_cids[@]} > 0)); then
            for cid in "${stale_cand_cids[@]}"; do
              if [ -n "$seen_cids" ] && printf '%s\n' "$seen_cids" | grep -qx -F -- "$cid"; then
                continue
              fi
              seen_cids="$(append_unique_line "$seen_cids" "$cid")"
              inspect_cids+=("$cid")
            done
          fi
        fi
      fi
      ;;
  esac
  if ((${#inspect_cids[@]} == 0)); then
    return 0
  fi
  for cid in "${inspect_cids[@]}"; do
      if ! mounts_out="$(docker inspect --format '{{range .Mounts}}{{.Destination}}|{{.Type}}|{{.Name}}|{{.Source}}{{"\n"}}{{end}}' "$cid" 2>/dev/null)"; then
        still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 1
        [ -z "$still_exists" ] || return 1
        continue
      fi
      if ! hc_json="$(docker inspect --format '{{json .HostConfig.Mounts}}' "$cid" 2>/dev/null)"; then
        still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 1
        [ -z "$still_exists" ] || return 1
        continue
      fi
      hc_subpaths="$(parse_hostconfig_subpath_mounts <<<"$hc_json")" || return 1
      seen_specs=''
      has_db_mount=0
      while IFS='|' read -r m_dst m_type m_name m_src; do
        [ -n "$m_dst" ] || continue
        m_dst="${m_dst%/}"
        subpath=''
        if [ -n "$hc_subpaths" ]; then
          while IFS='|' read -r h_tgt h_type h_src h_sub; do
            [ -n "$h_tgt" ] || continue
            h_tgt="${h_tgt%/}"
            if [ "$h_tgt" = "$m_dst" ] && [ "$h_type" = "$m_type" ] && { [ "$m_type" = volume ] && [ "$h_src" = "$m_name" ] || [ "$h_src" = "$m_src" ]; }; then
              subpath="$h_sub"
              break
            fi
          done <<<"$hc_subpaths"
        fi
        case "$m_type" in
          volume)
            [ -n "$m_name" ] || continue
            if [ -n "$subpath" ]; then
              spec="volume:$m_name:$subpath"
            else
              spec="volume:$m_name"
            fi
            ;;
          bind)
            [ -n "$m_src" ] || continue
            m_src="${m_src%/}"
            [ -n "$m_src" ] || m_src='/'
            spec="bind:$m_src"
            ;;
          *) continue ;;
        esac
        seen_specs="$(append_unique_line "$seen_specs" "${m_dst}|${spec}")"
        case "$m_dst" in
          /var/lib/postgresql/data) PREV_CTR_DB="$(append_unique_line "$PREV_CTR_DB" "$spec")"; has_db_mount=1 ;;
          /var/lib/postgresql/data/*) if [ -z "$PREV_CTR_NESTED_DB" ]; then PREV_CTR_NESTED_DB="$m_dst"; fi ;;
          /data/files) PREV_CTR_FILES="$(append_unique_line "$PREV_CTR_FILES" "$spec")" ;;
          /data/keys) PREV_CTR_KEYS="$(append_unique_line "$PREV_CTR_KEYS" "$spec")" ;;
          /data/archive) PREV_CTR_ARCHIVE="$(append_unique_line "$PREV_CTR_ARCHIVE" "$spec")" ;;
        esac
      done <<<"$mounts_out"
      if [ -n "$hc_subpaths" ]; then
        while IFS='|' read -r h_tgt h_type h_src h_sub; do
          [ -n "$h_tgt" ] && [ "$h_type" = volume ] && [ -n "$h_src" ] && [ -n "$h_sub" ] || continue
          h_tgt="${h_tgt%/}"
          spec="volume:${h_src}:${h_sub}"
          if ! printf '%s\n' "$seen_specs" | grep -qx -F -- "${h_tgt}|${spec}"; then
            case "$h_tgt" in
              /var/lib/postgresql/data) PREV_CTR_DB="$(append_unique_line "$PREV_CTR_DB" "$spec")"; has_db_mount=1 ;;
              /var/lib/postgresql/data/*) if [ -z "$PREV_CTR_NESTED_DB" ]; then PREV_CTR_NESTED_DB="$h_tgt"; fi ;;
              /data/files) PREV_CTR_FILES="$(append_unique_line "$PREV_CTR_FILES" "$spec")" ;;
              /data/keys) PREV_CTR_KEYS="$(append_unique_line "$PREV_CTR_KEYS" "$spec")" ;;
              /data/archive) PREV_CTR_ARCHIVE="$(append_unique_line "$PREV_CTR_ARCHIVE" "$spec")" ;;
            esac
          fi
        done <<<"$hc_subpaths"
      fi
      if ((has_db_mount)) && [[ "$PREV_CTR_PGDATA" != __invalid__:* ]]; then
        if ! env_out="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$cid" 2>/dev/null)"; then
          still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 1
          [ -z "$still_exists" ] || return 1
          continue
        fi
        found_pg=0; raw_pg=''
        while IFS= read -r env_line; do
          env_line="${env_line%$'\r'}"
          case "$env_line" in
            PGDATA=*) found_pg=1; raw_pg="${env_line#PGDATA=}" ;;
          esac
        done <<<"$env_out"
        if ((found_pg)); then
          if norm_pg="$(normalize_pgdata_subpath "$raw_pg")"; then
            if ((PREV_CTR_PGDATA_SET == 0)); then
              PREV_CTR_PGDATA="$norm_pg"
              PREV_CTR_PGDATA_SET=1
            elif [ "$norm_pg" != "$PREV_CTR_PGDATA" ]; then
              PREV_CTR_PGDATA="__invalid__:conflicting PGDATA (${PREV_CTR_PGDATA:-default} vs ${norm_pg:-default})"
            fi
          else
            PREV_CTR_PGDATA="__invalid__:$raw_pg"
            PREV_CTR_PGDATA_SET=1
          fi
        fi
      fi
  done
  return 0
}

saved_mount_for() {
  local target="$1"
  [ -f "$(state_dir)/mounts" ] || return 0
  sed -n -E "s|^${target}=||p" "$(state_dir)/mounts" | grep -v '^$' || true
}

saved_pgdata_sub() {
  local raw=''
  [ -f "$(state_dir)/mounts" ] || return 1
  grep -q '^PGDATA_SUB=' "$(state_dir)/mounts" 2>/dev/null || return 1
  raw="$(sed -n -E 's|^PGDATA_SUB=||p' "$(state_dir)/mounts" | head -n 1)"
  printf '%s' "$raw"
}

write_saved_mounts() {
  local db_spec="$1" files_spec="$2" keys_spec="$3" archive_spec="$4" pgdata_sub="${5:-}" out='' pair t specs line
  for pair in "/var/lib/postgresql/data:$db_spec" "/data/files:$files_spec" "/data/keys:$keys_spec" "/data/archive:$archive_spec"; do
    t="${pair%%:*}"
    specs="${pair#*:}"
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      if [ -n "$out" ]; then out+=$'\n'; fi
      out+="${t}=${line}"
    done <<<"$specs"
  done
  if [ -n "$out" ]; then out+=$'\n'; fi
  out+="PGDATA_SUB=${pgdata_sub}"
  write_state mounts "$out"
}

# Resolves prior PGDATA subpath using container env -> persisted .deploy/mounts -> compose YAML (#3972).
resolve_prev_pgdata_sub() {
  local prev_config="$1" use_overrides="${2:-1}" saved_pg=''
  if [ "$use_overrides" = 1 ]; then
    if ((PREV_CTR_PGDATA_SET)); then
      case "$PREV_CTR_PGDATA" in
        __invalid__:*) return 1 ;;
      esac
      printf '%s' "$PREV_CTR_PGDATA"
      return 0
    fi
    if saved_pg="$(saved_pgdata_sub)"; then
      validate_pgdata_subpath "$saved_pg" || return 1
      printf '%s' "$saved_pg"
      return 0
    fi
  fi
  compose_service_pgdata_subpath "$prev_config" db 0
}

# Resolves prior mount spec(s) using runtime/persisted overrides (when $use_overrides=1) before per-service compose inspection (#3972).
resolve_prev_mount_specs() {
  local prev_config="$1" prev_proj="$2" target="$3" svcs="$4" use_overrides="${5:-1}" ctr_val='' saved_val=''
  if [ "$use_overrides" = 1 ]; then
    case "$target" in
      /var/lib/postgresql/data) ctr_val="$PREV_CTR_DB" ;;
      /data/files) ctr_val="$PREV_CTR_FILES" ;;
      /data/keys) ctr_val="$PREV_CTR_KEYS" ;;
      /data/archive) ctr_val="$PREV_CTR_ARCHIVE" ;;
    esac
    if [ -n "$ctr_val" ]; then
      printf '%s' "$ctr_val"
      return 0
    fi
    saved_val="$(saved_mount_for "$target")"
    if [ -n "$saved_val" ]; then
      printf '%s' "$saved_val"
      return 0
    fi
  fi
  compose_active_target_mounts "$prev_config" "$prev_proj" "$target" "$svcs"
}

# Validates target Compose layout constraints (no nested PGDATA mounts, valid/inspectable PGDATA, no subpaths, aligned api/worker mounts) (#3972).
# Returns 0 (setting VALIDATED_PGDATA_SUB) or 1 with STORAGE_LAYOUT_ERR and STORAGE_LAYOUT_SUMMARY on failure.
VALIDATED_PGDATA_SUB='' STORAGE_LAYOUT_ERR='' STORAGE_LAYOUT_SUMMARY=''
check_target_storage_layout() {
  local config_out="$1" proj="$2" db_spec="$3" allow_pull="${4:-1}" nested_db='' pgdata_sub='' pg_rc=0 target svc m api_has worker_has api_m worker_m is_local=0
  VALIDATED_PGDATA_SUB=''
  STORAGE_LAYOUT_ERR=''
  STORAGE_LAYOUT_SUMMARY=''
  if nested_db="$(compose_nested_db_mount "$config_out")"; then
    STORAGE_LAYOUT_SUMMARY="nested mount under /var/lib/postgresql/data ($nested_db)"
    STORAGE_LAYOUT_ERR="unsupported nested mount at $nested_db under /var/lib/postgresql/data; mount a single volume or bind path at /var/lib/postgresql/data before deploying"
    return 1
  fi
  pgdata_sub="$(compose_service_pgdata_subpath "$config_out" db "$allow_pull")" || pg_rc=$?
  if ((pg_rc == 2)); then
    STORAGE_LAYOUT_SUMMARY='cannot inspect target db image PGDATA'
    STORAGE_LAYOUT_ERR="cannot inspect target db image metadata to determine PGDATA in project $proj; pull the db image or set PGDATA explicitly in compose before deploying"
    return 1
  elif ((pg_rc != 0)); then
    STORAGE_LAYOUT_SUMMARY='invalid db PGDATA path'
    STORAGE_LAYOUT_ERR="service db sets an unsupported PGDATA path outside /var/lib/postgresql/data in project $proj"
    return 1
  fi
  case "$db_spec" in
    volume:*:*)
      STORAGE_LAYOUT_SUMMARY="unsupported volume subpath on /var/lib/postgresql/data (${db_spec#volume:})"
      STORAGE_LAYOUT_ERR="unsupported volume subpath mount on /var/lib/postgresql/data (${db_spec#volume:}); use a dedicated volume or bind mount before deploying"
      return 1
      ;;
  esac
  if storage_is_local "$config_out"; then is_local=1; fi
  for target in /data/files /data/keys /data/archive; do
    api_has=0; worker_has=0; api_m=''; worker_m=''
    for svc in ludy crove api worker; do
      compose_service_is_enabled "$config_out" "$svc" || continue
      m="$(compose_target_mount "$config_out" "$proj" "$target" "$svc")"
      case "$m" in
        volume:*:*)
          STORAGE_LAYOUT_SUMMARY="unsupported volume subpath on $target (${m#volume:})"
          STORAGE_LAYOUT_ERR="unsupported volume subpath mount on $target (${m#volume:}); use a dedicated volume or bind mount before deploying"
          return 1
          ;;
      esac
      if [ "$svc" = api ]; then api_has=1; api_m="$m"; fi
      if [ "$svc" = worker ]; then worker_has=1; worker_m="$m"; fi
    done
    if [ -n "$api_m" ] && [ -n "$worker_m" ] && [ "$api_m" != "$worker_m" ]; then
      if [ "$target" != /data/files ] || ((is_local)); then
        STORAGE_LAYOUT_SUMMARY="api and worker mount different $target storage ($(mount_label "$api_m") vs $(mount_label "$worker_m"))"
        STORAGE_LAYOUT_ERR="services api and worker mount different $target storage ($(mount_label "$api_m") vs $(mount_label "$worker_m")) in project $proj; align both services before deploying"
        return 1
      fi
    elif ((api_has && worker_has)) && [ "$target" != /data/archive ] && { [ "$target" = /data/keys ] || ((is_local)); } && [ -n "${api_m}${worker_m}" ] && [ "$api_m" != "$worker_m" ]; then
      STORAGE_LAYOUT_SUMMARY="asymmetric $target mount between api and worker"
      STORAGE_LAYOUT_ERR="services api and worker must share the same persistent $target mount in project $proj; refusing to leave one service unmounted"
      return 1
    fi
  done
  VALIDATED_PGDATA_SUB="$pgdata_sub"
}

# Verifies new Compose layout constraints (no nested PGDATA mounts, valid PGDATA, no subpaths, aligned api/worker mounts) (#3972).
check_new_storage_layout() {
  local new_config="$1" active_proj="$2" new_db="$3" name="$4" current="$5"
  if ! check_target_storage_layout "$new_config" "$active_proj" "$new_db" 1; then
    restore_pre_activate "$current"
    record "deploy $name failed: $STORAGE_LAYOUT_SUMMARY"
    die "$EXIT_FAILED" "$STORAGE_LAYOUT_ERR"
  fi
}

# Aborts rollback cleanly: restores host Compose snapshot and .env undo state before failing closed (#3972).
abort_rollback_pre_services() {
  local previous="$1" current="$2" summary="$3" msg="$4" code="${5:-$EXIT_FAILED}"
  restore_pre_activate "$current" || true
  if ! undo_env_restore; then
    record "rollback to $previous failed: $summary, and putting $ENV_FILE back failed"
    die "$EXIT_ROLLBACK_FAILED" "$msg, and putting $ENV_FILE back failed: the instance needs an operator"
  fi
  record "rollback to $previous failed: $summary"
  die "$code" "$msg"
}

# Checks rollback target preserves DB mount / PGDATA and persistent /data/* continuity without exiting on failure (#3972).
# Sets RB_DB, RB_PGDATA_SUB, RB_FILES, RB_KEYS, RB_ARCHIVE and ROLLBACK_STORAGE_SUMMARY / ROLLBACK_STORAGE_ERR.
RB_DB='' RB_PGDATA_SUB='' RB_FILES='' RB_KEYS='' RB_ARCHIVE=''
ROLLBACK_STORAGE_SUMMARY='' ROLLBACK_STORAGE_ERR=''
check_rollback_storage_continuity() {
  local rb_config="$1" rb_proj="$2" prev_img="$3" target_label="$4" cur_db_specs="$5" cur_pgdata_sub="$6" cur_files_specs="$7" cur_keys_specs="$8" cur_archive_specs="$9"
  local rb_db='' rb_pgdata_sub='' cur_db='' target='' cur_specs='' cur_m='' rb_specs='' rb_m='' src_rc=0 dst_rc=0 free_rc=0 migrated=0 dst_labels=''
  ROLLBACK_STORAGE_SUMMARY=''
  ROLLBACK_STORAGE_ERR=''
  rb_db="$(compose_target_mount "$rb_config" "$rb_proj" /var/lib/postgresql/data 'db')"
  if ! check_target_storage_layout "$rb_config" "$rb_proj" "$rb_db" 1; then
    ROLLBACK_STORAGE_SUMMARY="$STORAGE_LAYOUT_SUMMARY"
    ROLLBACK_STORAGE_ERR="cannot roll back to $target_label: $STORAGE_LAYOUT_ERR"
    return 1
  fi
  rb_pgdata_sub="$VALIDATED_PGDATA_SUB"
  while IFS= read -r cur_db; do
    [ -n "$cur_db" ] || continue
    if [ -z "$rb_db" ] || [ "$cur_db" != "$rb_db" ] || [ "$cur_pgdata_sub" != "$rb_pgdata_sub" ]; then
      ROLLBACK_STORAGE_SUMMARY="db storage/PGDATA mismatch ($(mount_label "$cur_db") vs ${rb_db:+$(mount_label "$rb_db")}${rb_db:-none})"
      ROLLBACK_STORAGE_ERR="cannot roll back to $target_label safely: active database uses $(mount_label "$cur_db") (PGDATA /var/lib/postgresql/data${cur_pgdata_sub:+/$cur_pgdata_sub}) while release $target_label mounts ${rb_db:+$(mount_label "$rb_db")}${rb_db:-no persistent volume} (PGDATA /var/lib/postgresql/data${rb_pgdata_sub:+/$rb_pgdata_sub})"
      return 1
    fi
  done <<<"$cur_db_specs"
  RB_DB="$rb_db"
  RB_PGDATA_SUB="$rb_pgdata_sub"
  RB_FILES="$(compose_active_target_mounts "$rb_config" "$rb_proj" /data/files 'ludy crove api worker')"
  RB_KEYS="$(compose_active_target_mounts "$rb_config" "$rb_proj" /data/keys 'ludy crove api worker')"
  RB_ARCHIVE="$(compose_active_target_mounts "$rb_config" "$rb_proj" /data/archive 'ludy crove api worker')"
  for target in /data/files /data/keys /data/archive; do
    case "$target" in
      /data/files) cur_specs="$cur_files_specs"; rb_specs="$RB_FILES" ;;
      /data/keys) cur_specs="$cur_keys_specs"; rb_specs="$RB_KEYS" ;;
      /data/archive) cur_specs="$cur_archive_specs"; rb_specs="$RB_ARCHIVE" ;;
    esac
    while IFS= read -r cur_m; do
      [ -n "$cur_m" ] || continue
      if [ -n "$rb_specs" ] && printf '%s\n' "$rb_specs" | grep -qx -F -- "$cur_m"; then
        continue
      fi
      src_rc=0
      mount_exists "$cur_m" || src_rc=$?
      if ((src_rc == 2)); then
        ROLLBACK_STORAGE_SUMMARY="cannot inspect active $target storage $(mount_label "$cur_m")"
        ROLLBACK_STORAGE_ERR="cannot inspect active $target storage $(mount_label "$cur_m") before rolling back to $target_label; nothing running was changed"
        return 1
      fi
      ((src_rc == 0)) || continue
      free_rc=0
      check_storage_free "$cur_m" "" || free_rc=$?
      if ((free_rc == 1)); then
        ROLLBACK_STORAGE_SUMMARY="active $target storage $(mount_label "$cur_m") held by running container"
        ROLLBACK_STORAGE_ERR="cannot roll back to $target_label safely: active $target storage $(mount_label "$cur_m") is still mounted by a running, paused, or restarting container; stop the stack and sync data before switching storage mounts on rollback"
        return 1
      elif ((free_rc != 0)); then
        ROLLBACK_STORAGE_SUMMARY="cannot inspect containers for $(mount_label "$cur_m")"
        ROLLBACK_STORAGE_ERR="cannot inspect active containers to verify $target storage $(mount_label "$cur_m") before rolling back to $target_label; nothing running was changed"
        return 1
      fi
      if [ -z "$rb_specs" ]; then
        if ! mount_is_empty "$cur_m" "$prev_img"; then
          ROLLBACK_STORAGE_SUMMARY="rollback drops $target storage $(mount_label "$cur_m")"
          ROLLBACK_STORAGE_ERR="cannot roll back to $target_label safely: active non-empty $target storage $(mount_label "$cur_m") has no mount in release $target_label"
          return 1
        fi
        continue
      fi
      migrated=0
      dst_labels=''
      while IFS= read -r rb_m; do
        [ -n "$rb_m" ] || continue
        dst_labels="${dst_labels:+${dst_labels}, }$(mount_label "$rb_m")"
        dst_rc=0
        mount_exists "$rb_m" || dst_rc=$?
        if ((dst_rc == 2)); then
          ROLLBACK_STORAGE_SUMMARY="cannot inspect rollback $target storage $(mount_label "$rb_m")"
          ROLLBACK_STORAGE_ERR="cannot inspect rollback $target storage $(mount_label "$rb_m") before rolling back to $target_label; nothing running was changed"
          return 1
        fi
        if mount_data_migrated "$cur_m" "$rb_m" "$prev_img"; then
          migrated=1
        fi
      done <<<"$rb_specs"
      if ((migrated == 0)); then
        ROLLBACK_STORAGE_SUMMARY="rollback $target storage $(mount_label "$cur_m") != $dst_labels"
        ROLLBACK_STORAGE_ERR="cannot roll back to $target_label safely: active $target storage $(mount_label "$cur_m") does not match rollback target $dst_labels (rollback would revert to stale data)"
        return 1
      fi
    done <<<"$cur_specs"
  done
  return 0
}

# Verifies rollback target preserves DB mount / PGDATA and persistent /data/* continuity (#3972).
verify_rollback_storage() {
  local rb_config="$1" rb_proj="$2" prev_img="$3" previous="$4" current="$5" cur_db_specs="$6" cur_pgdata_sub="$7" cur_files_specs="$8" cur_keys_specs="$9" cur_archive_specs="${10}"
  if ! check_rollback_storage_continuity "$rb_config" "$rb_proj" "$prev_img" "$previous" "$cur_db_specs" "$cur_pgdata_sub" "$cur_files_specs" "$cur_keys_specs" "$cur_archive_specs"; then
    abort_rollback_pre_services "$previous" "$current" "$ROLLBACK_STORAGE_SUMMARY" "$ROLLBACK_STORAGE_ERR"
  fi
}

# Verifies prior DB isolation, cluster parity, and persistent mount parity before starting new DB (#3972).
verify_storage_cutover() {
  local prev_config="$1" prev_proj="$2" new_config="$3" active_proj="$4" new_db="$5" image="$6" name="$7" current="$8" use_overrides="${9:-1}"
  local nested_prev_db='' prev_pgdata_sub='' new_pgdata_sub='' prev_pg_rc=0 new_pg_rc=0 cfg_prev_db='' prev_db_specs='' prev_db='' src_rc=0 dst_rc=0 free_rc=0 target svc cfg_prev_m prev_specs prev_m new_specs new_m
  if nested_prev_db="$(compose_nested_db_mount "$prev_config")"; then
    restore_pre_activate "$current"
    record "deploy $name failed: prior nested mount under /var/lib/postgresql/data ($nested_prev_db)"
    die "$EXIT_FAILED" "unsupported nested mount at $nested_prev_db under /var/lib/postgresql/data in prior stack ($prev_proj); consolidate onto a single /var/lib/postgresql/data mount before deploying"
  fi
  if [ "$use_overrides" = 1 ] && [ -n "$PREV_CTR_NESTED_DB" ]; then
    restore_pre_activate "$current"
    record "deploy $name failed: running container has nested mount under /var/lib/postgresql/data ($PREV_CTR_NESTED_DB)"
    die "$EXIT_FAILED" "unsupported nested mount at $PREV_CTR_NESTED_DB under /var/lib/postgresql/data on existing container; consolidate onto a single /var/lib/postgresql/data mount before deploying"
  fi
  prev_pgdata_sub="$(resolve_prev_pgdata_sub "$prev_config" "$use_overrides")" || prev_pg_rc=$?
  if ((prev_pg_rc == 2)); then
    restore_pre_activate "$current"
    record "deploy $name failed: cannot inspect prior db image PGDATA"
    die "$EXIT_FAILED" "cannot inspect prior db image metadata to determine PGDATA in project $prev_proj; pull the db image or set PGDATA explicitly in compose before deploying"
  elif ((prev_pg_rc != 0)); then
    restore_pre_activate "$current"
    record "deploy $name failed: invalid prior db PGDATA path"
    die "$EXIT_FAILED" "prior db service sets an unsupported PGDATA path outside /var/lib/postgresql/data in project $prev_proj"
  fi
  new_pgdata_sub="$(compose_service_pgdata_subpath "$new_config" db 0)" || new_pg_rc=$?
  if ((new_pg_rc == 2)); then
    restore_pre_activate "$current"
    record "deploy $name failed: cannot inspect target db image PGDATA"
    die "$EXIT_FAILED" "cannot inspect target db image metadata to determine PGDATA in project $active_proj; pull the db image or set PGDATA explicitly in compose before deploying"
  elif ((new_pg_rc != 0)); then
    restore_pre_activate "$current"
    record "deploy $name failed: invalid new db PGDATA path"
    die "$EXIT_FAILED" "service db sets an unsupported PGDATA path outside /var/lib/postgresql/data in project $active_proj"
  fi
  cfg_prev_db="$(compose_target_mount "$prev_config" "$prev_proj" /var/lib/postgresql/data 'db')"
  reject_volume_subpath "$cfg_prev_db" /var/lib/postgresql/data "$name" "$current"
  reject_volume_subpath "$new_db" /var/lib/postgresql/data "$name" "$current"
  prev_db_specs="$(resolve_prev_mount_specs "$prev_config" "$prev_proj" /var/lib/postgresql/data 'db' "$use_overrides")"
  while IFS= read -r prev_db; do
    [ -n "$prev_db" ] || continue
    reject_volume_subpath "$prev_db" /var/lib/postgresql/data "$name" "$current"
    if [ -z "$new_db" ] || [ "$prev_db" != "$new_db" ] || [ "$prev_pgdata_sub" != "$new_pgdata_sub" ]; then
      src_rc=0
      mount_exists "$prev_db" || src_rc=$?
      if ((src_rc == 2)); then
        restore_pre_activate "$current"
        record "deploy $name failed: cannot inspect prior db storage $(mount_label "$prev_db")"
        die "$EXIT_FAILED" "cannot inspect prior database storage $(mount_label "$prev_db"); nothing running was changed"
      fi
      if ((src_rc == 0)); then
        free_rc=0
        check_storage_free "$prev_db" "" || free_rc=$?
        if ((free_rc == 1)); then
          restore_pre_activate "$current"
          record "deploy $name failed: prior db storage $(mount_label "$prev_db") held by running container"
          die "$EXIT_FAILED" "prior database storage $(mount_label "$prev_db") is still mounted by a running container; stop the old stack and cut over volumes before deploying Stage 7"
        elif ((free_rc != 0)); then
          restore_pre_activate "$current"
          record "deploy $name failed: cannot inspect running containers for $(mount_label "$prev_db")"
          die "$EXIT_FAILED" "cannot inspect running containers to verify prior database storage $(mount_label "$prev_db"); nothing running was changed"
        fi
        if [ -z "$new_db" ]; then
          restore_pre_activate "$current"
          record "deploy $name failed: no persistent /var/lib/postgresql/data mount in new config"
          die "$EXIT_FAILED" "found prior database storage $(mount_label "$prev_db") but the new compose configuration defines no persistent mount at /var/lib/postgresql/data; refusing to start db on an anonymous volume"
        fi
        dst_rc=0
        mount_exists "$new_db" || dst_rc=$?
        if ((dst_rc == 2)); then
          restore_pre_activate "$current"
          record "deploy $name failed: cannot inspect destination db storage $(mount_label "$new_db")"
          die "$EXIT_FAILED" "cannot inspect destination database storage $(mount_label "$new_db"); nothing running was changed"
        fi
        if ! mounts_match_pg_cluster "$prev_db" "$new_db" "$image" "$prev_pgdata_sub" "$new_pgdata_sub"; then
          restore_pre_activate "$current"
          record "deploy $name failed: db storage $(mount_label "$prev_db") not cut over"
          if [ "$prev_db" = "$new_db" ] && [ "$prev_pgdata_sub" != "$new_pgdata_sub" ]; then
            die "$EXIT_FAILED" "prior PostgreSQL cluster in $(mount_label "$prev_db") uses PGDATA /var/lib/postgresql/data${prev_pgdata_sub:+/$prev_pgdata_sub} while new config uses /var/lib/postgresql/data${new_pgdata_sub:+/$new_pgdata_sub} without a matching cluster copy"
          fi
          die "$EXIT_FAILED" "found prior database storage $(mount_label "$prev_db") without a matching copied PostgreSQL cluster in $(mount_label "$new_db") for project $active_proj; run tools/deploy/cutover-ludy.sh cutover-stack (or keep COMPOSE_PROJECT_NAME=$prev_proj / mount $(mount_label "$prev_db") in $ENV_FILE) before deploying Stage 7"
        fi
      fi
    fi
  done <<<"$prev_db_specs"
  for target in /data/files /data/keys /data/archive; do
    for svc in ludy crove api worker; do
      compose_service_is_enabled "$prev_config" "$svc" || continue
      cfg_prev_m="$(compose_target_mount "$prev_config" "$prev_proj" "$target" "$svc")"
      reject_volume_subpath "$cfg_prev_m" "$target" "$name" "$current"
    done
    prev_specs="$(resolve_prev_mount_specs "$prev_config" "$prev_proj" "$target" 'ludy crove api worker' "$use_overrides")"
    new_specs="$(compose_active_target_mounts "$new_config" "$active_proj" "$target" 'ludy crove api worker')"
    while IFS= read -r prev_m; do
      [ -n "$prev_m" ] || continue
      reject_volume_subpath "$prev_m" "$target" "$name" "$current"
      if [ -n "$new_specs" ] && printf '%s\n' "$new_specs" | grep -qx -F -- "$prev_m"; then
        continue
      fi
      src_rc=0
      mount_exists "$prev_m" || src_rc=$?
      if ((src_rc == 2)); then
        restore_pre_activate "$current"
        record "deploy $name failed: cannot inspect prior $target storage $(mount_label "$prev_m")"
        die "$EXIT_FAILED" "cannot inspect prior $target storage $(mount_label "$prev_m"); nothing running was changed"
      fi
      ((src_rc == 0)) || continue
      free_rc=0
      check_storage_free "$prev_m" "" || free_rc=$?
      if ((free_rc == 1)); then
        restore_pre_activate "$current"
        record "deploy $name failed: prior $target storage $(mount_label "$prev_m") held by running container"
        die "$EXIT_FAILED" "prior $target storage $(mount_label "$prev_m") is still mounted by a running container; stop the old stack and cut over persistent storage before deploying Stage 7"
      elif ((free_rc != 0)); then
        restore_pre_activate "$current"
        record "deploy $name failed: cannot inspect running containers for $(mount_label "$prev_m")"
        die "$EXIT_FAILED" "cannot inspect running containers to verify prior $target storage $(mount_label "$prev_m"); nothing running was changed"
      fi
      if [ -z "$new_specs" ]; then
        if ! mount_is_empty "$prev_m" "$image"; then
          restore_pre_activate "$current"
          record "deploy $name failed: no persistent $target mount in new config"
          die "$EXIT_FAILED" "found non-empty prior $target storage $(mount_label "$prev_m") but the new compose configuration defines no persistent mount at $target; refusing to drop persistent storage"
        fi
        continue
      fi
      local migrated=0 dst_labels=''
      while IFS= read -r new_m; do
        [ -n "$new_m" ] || continue
        reject_volume_subpath "$new_m" "$target" "$name" "$current"
        dst_labels="${dst_labels:+${dst_labels}, }$(mount_label "$new_m")"
        dst_rc=0
        mount_exists "$new_m" || dst_rc=$?
        if ((dst_rc == 2)); then
          restore_pre_activate "$current"
          record "deploy $name failed: cannot inspect destination $target storage $(mount_label "$new_m")"
          die "$EXIT_FAILED" "cannot inspect destination $target storage $(mount_label "$new_m"); nothing running was changed"
        fi
        if mount_data_migrated "$prev_m" "$new_m" "$image"; then
          migrated=1
        fi
      done <<<"$new_specs"
      if ((migrated == 0)); then
        restore_pre_activate "$current"
        record "deploy $name failed: $target storage $(mount_label "$prev_m") not cut over"
        die "$EXIT_FAILED" "found non-empty prior $target storage $(mount_label "$prev_m") while destination $dst_labels does not contain all migrated data; cut over persistent volumes/paths before deploying Stage 7"
      fi
    done <<<"$prev_specs"
  done
}

# Gracefully stops and removes containers belonging to a renamed service from a prior release (e.g., crove-extract ->
# ludy-extract across v0.3.12 -> Stage 7), strictly scoped by this stack's merged Compose project label and excluding
# oneoff `docker compose run` containers. Fails closed if project discovery, listing, stopping, or removal fails.
remove_orphan_service() {
  local svc="$1" proj ps_out id oneoff=''
  local -a ids=()
  if ! proj="$(compose_project)"; then
    err "cannot determine Compose project name before removing old $svc container(s)"
    return 1
  fi
  if ! ps_out="$(docker ps -a \
    --filter "label=com.docker.compose.project=$proj" \
    --filter "label=com.docker.compose.service=$svc" \
    --format '{{.ID}} {{.Label "com.docker.compose.oneoff"}}')"; then
    err "cannot inspect containers for service $svc in project $proj"
    return 1
  fi
  while read -r id oneoff; do
    [ "${oneoff,,}" = true ] && continue
    if [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then ids+=("$id"); fi
  done <<<"$ps_out"
  ((${#ids[@]} > 0)) || return 0
  log "stopping and removing old $svc container(s) from project $proj"
  if ! docker stop --time 30 "${ids[@]}" >&2; then
    err "failed to stop old $svc container(s) in project $proj"
    return 1
  fi
  if ! docker rm "${ids[@]}" >&2; then
    err "failed to remove old $svc container(s) in project $proj"
    return 1
  fi
}

local_url() {
  local mapped port
  if [ -n "$SMOKE_URL" ]; then
    echo "${SMOKE_URL%/}"
    return
  fi
  mapped="$(dc port "$(api_service)" 8080 | head -n 1)" || return 1
  port="${mapped##*:}"
  [[ "$port" =~ ^[0-9]+$ ]] || return 1
  echo "http://127.0.0.1:$port"
}

# Asks at least once before it looks at the clock: SECONDS counts whole seconds, so with a short timeout the deadline
# can pass before the first question, and an instance that is ready would be taken for one that never got ready (#1841).
wait_ready() {
  local url="$1" deadline=$((SECONDS + READY_TIMEOUT))
  log "waiting for $url/readyz (up to ${READY_TIMEOUT}s)"
  while :; do
    if smoke_body "$url/readyz" '"ready":true' 2>/dev/null; then
      log 'ready: every committed migration is applied'
      return 0
    fi
    ((SECONDS < deadline)) || break
    sleep 3
  done
  err "not ready after ${READY_TIMEOUT}s: $(curl --silent --max-time 5 "$url/readyz" 2>/dev/null || echo 'no answer')"
  return 1
}

up() {
  local arg='' s=''
  local -a stale_svcs=() normal_svcs=()
  for arg in "$@"; do
    if [[ "$arg" != -* ]] && is_stale_ownership_service "$arg"; then
      stale_svcs+=("$arg")
    else
      normal_svcs+=("$arg")
    fi
  done
  if ((${#stale_svcs[@]} > 0)); then
    log "recreating stale pre-rename service(s) under $DEPLOY_DIR: ${stale_svcs[*]}"
    dc up --detach --no-build --no-deps --force-recreate --wait --wait-timeout "$WAIT_TIMEOUT" "${stale_svcs[@]}" || return 1
    for s in "${stale_svcs[@]}"; do
      clear_stale_ownership_service "$s"
    done
  fi
  if ((${#normal_svcs[@]} > 0)); then
    dc up --detach --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" "${normal_svcs[@]}" || return 1
  fi
}

# The build time an image carries (LUDY_BUILD_TIME, #1952), in seconds since the epoch; nothing when it has none or
# the image is not on the host.
image_build_epoch() {
  local t
  t="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | sed -n -e 's/^LUDY_BUILD_TIME=//p' | head -n 1)" || true
  [ -n "$t" ] || return 0
  date -u -d "$t" +%s 2>/dev/null || true
}

# direction_to <release> <from release>: forward when the release's build is not older than the one it replaces, back
# when it is. By BUILD_EPOCH when both have one, else by STAGED_AT; forward when nothing runs.
direction_to() {
  local to="$1" from="$2" a b
  if [ -z "$from" ]; then
    echo forward
    return
  fi
  a="$(release_field "$to" BUILD_EPOCH)"
  b="$(release_field "$from" BUILD_EPOCH)"
  if [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ ]]; then
    if ((a < b)); then echo back; else echo forward; fi
    return
  fi
  if [[ "$(release_field "$to" STAGED_AT)" < "$(release_field "$from" STAGED_AT)" ]]; then echo back; else echo forward; fi
}

# Whether the env file assigns a non-empty AUTH_ALLOWED_EMAILS (names a setting only; nothing of the file is printed).
env_lists_allowed_emails() {
  local val=''
  val="$(env_var_last_value AUTH_ALLOWED_EMAILS "$ENV_FILE" 2>/dev/null || true)"
  [ -n "$val" ]
}

# Rolls the worker of the active release when it runs as its own service, and checks it stays up.
roll_worker() {
  log 'rolling the worker'
  if is_stale_ownership_service worker; then
    log "recreating stale pre-rename service worker under $DEPLOY_DIR"
    dc up --detach --no-build --no-deps --force-recreate worker || return 1
    clear_stale_ownership_service worker
  else
    dc up --detach --no-build --no-deps worker || return 1
  fi
  sleep "$WORKER_SETTLE"
  if ! dc ps --status running --services | grep -qx worker; then
    err 'the worker is not running'
    # Not while the env file lists who may sign in: a worker that refuses a bad entry names it in its log, and this output may be a public
    # CI log (a secret is masked there only as a whole). The names are enough to find it on the host.
    if env_lists_allowed_emails; then
      err 'the worker log is not shown here because the env file sets AUTH_ALLOWED_EMAILS (read it on the host: docker compose logs worker)'
    else
      dc logs --tail 50 worker >&2 || true
    fi
    return 1
  fi
}

# Zero-downtime rolling reload helpers for `api` via the opt-in `api-rolling` standby slot (#14109).
valid_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && ((10#$1 >= 1 && 10#$1 <= 65535))
}

# Reads a setting from the current shell environment if explicitly set, otherwise from $ENV_FILE, else default.
setting_value() {
  local name="$1" default="${2:-}" val=''
  if [ -n "${!name+x}" ]; then
    printf '%s' "${!name}"
    return 0
  fi
  if val="$(env_var_last_value "$name" "$ENV_FILE" 2>/dev/null)"; then
    printf '%s' "$val"
    return 0
  fi
  printf '%s' "$default"
}

# Same as setting_value, but treats empty strings as unset (matching Compose `${VAR:-default}` semantics).
setting_value_nonempty() {
  local val=''
  val="$(setting_value "$1" '')"
  if [ -n "$val" ]; then printf '%s' "$val"; else printf '%s' "${2:-}"; fi
}

zero_downtime_upstream_includes_port() {
  local upstream="$1" port="$2" tok='' matched=0
  local -a toks=()
  [[ "$upstream" != *$'\n'* && "$upstream" != *$'\r'* ]] || return 1
  [[ "$port" =~ ^[0-9]+$ ]] || return 1
  port=$((10#$port))
  read -ra toks <<<"$upstream"
  for tok in "${toks[@]+"${toks[@]}"}"; do
    tok="${tok#http://}"
    case "$tok" in
      "127.0.0.1:$port") matched=1 ;;
      "localhost:$port" | "[::1]:$port" | "0.0.0.0:$port" | "[::]:$port") return 1 ;;
    esac
  done
  ((matched == 1))
}

# Enforces IPv4 loopback address parity with docker-compose.yml / compose.pilot.yml bindings and deploy.sh probes (#14147):
# every token in LUDY_UPSTREAM must be canonical `127.0.0.1:<port>` (optional `http://` prefix) matching either primary
# or standby port, and both distinct ports must appear. Rejects newlines/CRs so `read -ra` cannot truncate trailing entries.
zero_downtime_upstream_valid() {
  local upstream="$1" primary_port="$2" rolling_port="$3" tok='' hp_port='' p_num r_num
  local -a toks=()
  [ -n "$upstream" ] || return 1
  [[ "$upstream" != *$'\n'* && "$upstream" != *$'\r'* ]] || return 1
  valid_port "$primary_port" || return 1
  valid_port "$rolling_port" || return 1
  p_num=$((10#$primary_port))
  r_num=$((10#$rolling_port))
  ((p_num != r_num)) || return 1
  read -ra toks <<<"$upstream"
  ((${#toks[@]} > 0)) || return 1
  for tok in "${toks[@]}"; do
    tok="${tok#http://}"
    if [[ ! "$tok" =~ ^127\.0\.0\.1:([1-9][0-9]{0,4})$ ]]; then
      return 1
    fi
    hp_port="${BASH_REMATCH[1]}"
    valid_port "$hp_port" || return 1
    ((hp_port == p_num || hp_port == r_num)) || return 1
  done
  zero_downtime_upstream_includes_port "$upstream" "$p_num" &&
    zero_downtime_upstream_includes_port "$upstream" "$r_num"
}

# Returns 0 when LUDY_UPSTREAM is empty or a single canonical IPv4 loopback token for primary_port (#14240).
# Whitespace-only values are rejected because Compose `${LUDY_UPSTREAM:-...}` substitutes defaults only when unset/empty.
single_primary_upstream_valid() {
  local upstream="$1" primary_port="$2" tok=''
  local -a toks=()
  [ -n "$upstream" ] || return 0
  [[ "$upstream" != *$'\n'* && "$upstream" != *$'\r'* ]] || return 1
  valid_port "$primary_port" || return 1
  read -ra toks <<<"$upstream"
  ((${#toks[@]} == 1)) || return 1
  tok="${toks[0]#http://}"
  [ "$tok" = "127.0.0.1:$((10#$primary_port))" ]
}

LUDY_UPSTREAM_VALUE=''
# Reads LUDY_UPSTREAM with shell-env precedence and full Compose dotenv parsing (multiline quotes, quoted '#',
# variable interpolation, and preserved trailing newlines). Sets LUDY_UPSTREAM_VALUE and returns:
#   0 = parsed (empty or non-empty)
#   1 = failed to parse $ENV_FILE (caller must fail closed instead of treating as unset)
read_ludy_upstream() {
  local raw='' rc=0
  LUDY_UPSTREAM_VALUE=''
  if [ -n "${LUDY_UPSTREAM+x}" ]; then
    LUDY_UPSTREAM_VALUE="$LUDY_UPSTREAM"
    return 0
  fi
  if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then
    raw="$(deploy_dotenv_eval_key "$ENV_FILE" LUDY_UPSTREAM 1 2>/dev/null && printf x)" || rc=$?
    if ((rc != 0)); then
      return 1
    fi
    LUDY_UPSTREAM_VALUE="${raw%x}"
  fi
  return 0
}

rolling_upstream_configured() {
  local upstream='' tok='' allowed_re=''
  local -a toks=()
  allowed_re='^[A-Za-z0-9.:/_'$' \t''-]+$'
  read_ludy_upstream || return 0
  upstream="$LUDY_UPSTREAM_VALUE"
  [ -n "$upstream" ] || return 1
  # Reject control/Unicode whitespace (e.g. \n, \r, \v, \f, U+00A0) that Caddy splits on even when bash IFS does not (#14240).
  if [[ "$upstream" == *[$'\n\r\v\f']* ]] || ! LC_ALL=C bash -c '[[ "$1" =~ $2 ]]' _ "$upstream" "$allowed_re"; then
    return 0
  fi
  read -ra toks <<<"$upstream"
  ((${#toks[@]} > 1)) && return 0
  for tok in "${toks[@]+"${toks[@]}"}"; do
    # Caddy expands port ranges (e.g. 127.0.0.1:8080-8081) into multiple upstreams from one token.
    if [[ "$tok" =~ :[0-9]+-[0-9]+([^0-9]|$) ]]; then
      return 0
    fi
  done
  return 1
}

# Returns 0 when an unprivileged host-local process cannot bind the given loopback port (#14147),
# 1 when Linux exposes net.ipv4.ip_unprivileged_port_start <= port (unreserved, even for port < 1024 since Linux
# allows lowering the threshold to 0), and 2 when the threshold cannot be determined.
# Note: net.ipv4.ip_local_reserved_ports only blocks ephemeral allocation, not explicit bind().
standby_port_is_reserved() {
  local port="$1" start=''
  valid_port "$port" || return 1
  port=$((10#$port))
  if command -v sysctl >/dev/null 2>&1; then
    start="$(sysctl -n net.ipv4.ip_unprivileged_port_start 2>/dev/null || true)"
    if [[ "$start" =~ ^[0-9]+$ ]]; then
      ((10#$start > port))
      return $?
    fi
  fi
  if [ -r /proc/sys/net/ipv4/ip_unprivileged_port_start ]; then
    read -r start </proc/sys/net/ipv4/ip_unprivileged_port_start || return 2
    if [[ "$start" =~ ^[0-9]+$ ]]; then
      ((10#$start > port))
      return $?
    fi
  fi
  return 2
}

# Verifies both primary and standby loopback ports are reserved against unprivileged host-local binds (#14147).
# Fails closed on Linux when unreserved OR when net.ipv4.ip_unprivileged_port_start cannot be read.
check_rolling_ports_reserved() {
  local primary_port="$1" rolling_port="$2" p_num r_num max_port need_start port rc label
  valid_port "$primary_port" || {
    err 'PORT must be a port between 1 and 65535'
    return 1
  }
  valid_port "$rolling_port" || {
    err 'API_ROLLING_PORT must be a port between 1 and 65535'
    return 1
  }
  p_num=$((10#$primary_port))
  r_num=$((10#$rolling_port))
  max_port=$((p_num > r_num ? p_num : r_num))
  need_start=$((max_port + 1))
  for label in "primary:$p_num" "standby:$r_num"; do
    port="${label#*:}"
    label="${label%%:*}"
    rc=0
    standby_port_is_reserved "$port" || rc=$?
    if ((rc == 1)); then
      if ((max_port >= 65535)); then
        err "$label port 127.0.0.1:$port is not reserved against unprivileged host-local binds (net.ipv4.ip_unprivileged_port_start <= $port); port 65535 cannot be reserved with net.ipv4.ip_unprivileged_port_start (max 65535), so choose PORT and API_ROLLING_PORT below 65535"
      else
        err "$label port 127.0.0.1:$port is not reserved against unprivileged host-local binds (net.ipv4.ip_unprivileged_port_start <= $port); reserve both ports with net.ipv4.ip_unprivileged_port_start=$need_start in /etc/sysctl.d/90-ludy-loopback.conf and run 'sudo sysctl --system'"
      fi
      return 1
    elif ((rc == 2)) && [ "$(uname -s 2>/dev/null || true)" = Linux ]; then
      err "cannot verify net.ipv4.ip_unprivileged_port_start for $label port 127.0.0.1:$port on Linux; failing closed until sysctl / procfs is readable"
      return 1
    fi
  done
  return 0
}

# Tri-state check for whether an `api-rolling` container is currently running (#14147):
#   0 = confirmed running, 1 = confirmed not running, 2 = cannot verify (Docker error).
# Falls back to Docker Compose labels when the active release's compose files do not define api-rolling (e.g. during
# recovery back to a legacy release after primary api failed).
rolling_standby_running() {
  local running_svcs='' proj='' ps_out='' id='' oneoff=''
  if has_rolling_service; then
    running_svcs="$(dc_rolling ps --status running --services 2>/dev/null)" || return 2
    grep -qx api-rolling <<<"$running_svcs"
    return $?
  fi
  proj="$(compose_project 2>/dev/null)" || return 2
  [ -n "$proj" ] || return 2
  ps_out="$(docker ps \
    --filter status=running \
    --filter "label=com.docker.compose.project=$proj" \
    --filter label=com.docker.compose.service=api-rolling \
    --format '{{.ID}} {{.Label "com.docker.compose.oneoff"}}' 2>/dev/null)" || return 2
  while read -r id oneoff; do
    [ "${oneoff,,}" = true ] && continue
    if [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
      return 0
    fi
  done <<<"$ps_out"
  return 1
}

zero_downtime_enabled() {
  local cfg="${1:-}" flag='' upstream='' rolling_port='' primary_port=''
  flag="$(setting_value LUDY_ZERO_DOWNTIME '')"
  case "${flag,,}" in
    1 | true | yes | on) return 0 ;;
    0 | false | no | off) return 1 ;;
  esac
  read_ludy_upstream || return 1
  upstream="$LUDY_UPSTREAM_VALUE"
  [ -n "$upstream" ] || return 1
  rolling_port="$(setting_value_nonempty API_ROLLING_PORT 8081)"
  if [ -n "$cfg" ]; then
    primary_port="$(target_primary_api_port "$cfg")"
  else
    primary_port="$(primary_api_port)"
  fi
  zero_downtime_upstream_valid "$upstream" "$primary_port" "$rolling_port"
}

has_rolling_service() {
  local pilot_file='' svcs=''
  pilot_file="$(resolve_compose_overlay compose.pilot.yml fallback 2>/dev/null || true)"
  if [ -n "$pilot_file" ] && [ -f "$pilot_file" ]; then
    compose_file_has_service "$pilot_file" api-rolling || return 1
  fi
  svcs="$(dc_rolling config --services 2>/dev/null)" || return 1
  grep -qx api-rolling <<<"$svcs"
}

# Extracts the published host port targeting container port $target_port for service $target_svc from resolved Compose YAML.
compose_service_published_port() {
  local cfg="$1" target_svc="$2" target_port="${3:-8080}"
  local line='' section='' cur_svc='' in_ports=0 item_published='' item_target='' pub='' tgt=''
  local short_re='^[[:space:]]*-[[:space:]]*["'\'']?([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\]|localhost)?:?([0-9]+):([0-9]+)(/[a-z]+)?["'\'']?[[:space:]]*$'
  local pub_re='^[[:space:]]*published:[[:space:]]*["'\'']?([0-9]+)["'\'']?[[:space:]]*$'
  local tgt_re='^[[:space:]]*target:[[:space:]]*["'\'']?([0-9]+)["'\'']?[[:space:]]*$'
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      if [ "$in_ports" = 1 ] && [ -n "$item_published" ] && [ "$item_target" = "$target_port" ] && valid_port "$item_published"; then
        printf '%s' "$item_published"
        return 0
      fi
      section="${BASH_REMATCH[1]}"
      cur_svc=''; in_ports=0; item_published=''; item_target=''
      continue
    fi
    [ "$section" = services ] || continue
    if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9_.-]+):[[:space:]]*$ ]]; then
      if [ "$in_ports" = 1 ] && [ -n "$item_published" ] && [ "$item_target" = "$target_port" ] && valid_port "$item_published"; then
        printf '%s' "$item_published"
        return 0
      fi
      cur_svc="${BASH_REMATCH[1]}"
      in_ports=0; item_published=''; item_target=''
      continue
    fi
    [ "$cur_svc" = "$target_svc" ] || continue
    if [[ "$line" =~ ^[[:space:]]{4}ports:[[:space:]]*$ ]]; then
      in_ports=1; item_published=''; item_target=''
      continue
    elif [[ "$line" =~ ^[[:space:]]{4}[a-zA-Z0-9_-]+: ]]; then
      if [ "$in_ports" = 1 ] && [ -n "$item_published" ] && [ "$item_target" = "$target_port" ] && valid_port "$item_published"; then
        printf '%s' "$item_published"
        return 0
      fi
      in_ports=0; item_published=''; item_target=''
      continue
    fi
    [ "$in_ports" = 1 ] || continue
    if [[ "$line" =~ $short_re ]]; then
      pub="${BASH_REMATCH[2]}"
      tgt="${BASH_REMATCH[3]}"
      if [ "$tgt" = "$target_port" ] && valid_port "$pub"; then
        printf '%s' "$pub"
        return 0
      fi
      continue
    fi
    if [[ "$line" =~ ^[[:space:]]*-[[:space:]]*(.*)$ ]]; then
      if [ -n "$item_published" ] && [ "$item_target" = "$target_port" ] && valid_port "$item_published"; then
        printf '%s' "$item_published"
        return 0
      fi
      item_published=''; item_target=''
      line="${BASH_REMATCH[1]}"
    fi
    if [[ "$line" =~ $pub_re ]]; then
      item_published="${BASH_REMATCH[1]}"
    elif [[ "$line" =~ $tgt_re ]]; then
      item_target="${BASH_REMATCH[1]}"
    fi
  done <<<"$cfg"
  if [ "$in_ports" = 1 ] && [ -n "$item_published" ] && [ "$item_target" = "$target_port" ] && valid_port "$item_published"; then
    printf '%s' "$item_published"
    return 0
  fi
  return 1
}

# Resolves the target release's primary API host port from PORT or resolved Compose YAML (never from the old container).
target_primary_api_port() {
  local cfg="${1:-}" p=''
  p="$(setting_value_nonempty PORT '')"
  if [ -n "$p" ]; then
    printf '%s' "$p"
    return 0
  fi
  if [ -n "$cfg" ] && p="$(compose_service_published_port "$cfg" api 8080)" && valid_port "$p"; then
    printf '%s' "$p"
    return 0
  fi
  printf '8080'
}

primary_api_port() {
  local p='' mapped=''
  p="$(setting_value_nonempty PORT '')"
  if [ -n "$p" ]; then
    printf '%s' "$p"
    return 0
  fi
  if mapped="$(dc port api 8080 2>/dev/null | head -n 1)" && [ -n "$mapped" ]; then
    p="${mapped##*:}"
    if valid_port "$p"; then
      printf '%s' "$p"
      return 0
    fi
  fi
  printf '8080'
}

stop_api_rolling() {
  ROLLING_API_STARTED=0
  ROLLING_PRIMARY_TOUCHED=0
  ROLLING_STANDBY_SERVING=0
  log 'stopping and removing standby api-rolling'
  if has_rolling_service; then
    if ! dc_rolling rm --stop --force api-rolling; then
      err 'could not stop or remove standby api-rolling (check docker compose --profile rolling ps)'
      return 1
    fi
  else
    remove_orphan_service api-rolling || {
      err 'could not stop or remove orphan standby api-rolling'
      return 1
    }
  fi
}

# Prints sorted environment key names that differ between two services in resolved Compose YAML (values are never logged).
compose_service_env_diff_keys() {
  local cfg="$1" svc_a="$2" svc_b="$3" line section='' cur_svc='' in_env=0 cur_key='' k=''
  local -A env_a=() env_b=() keys=()
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$ ]]; then
      section="${BASH_REMATCH[1]}"
      cur_svc=''; in_env=0; cur_key=''
      continue
    fi
    if [ "$section" != services ]; then continue; fi
    if [[ "$line" =~ ^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$ ]]; then
      cur_svc="${BASH_REMATCH[1]}"
      in_env=0; cur_key=''
      continue
    fi
    if [ "$cur_svc" != "$svc_a" ] && [ "$cur_svc" != "$svc_b" ]; then continue; fi
    if [[ "$line" =~ ^[[:space:]]{4}environment:([[:space:]]*(#.*|\{\})?)?$ ]]; then
      in_env=1; cur_key=''
      continue
    elif [[ "$line" =~ ^[[:space:]]{4}[a-zA-Z0-9._-]+: ]]; then
      in_env=0; cur_key=''
      continue
    fi
    if ((in_env)); then
      if [[ "$line" =~ ^[[:space:]]{6}([A-Za-z_][A-Za-z0-9_]*):[[:space:]]*(.*)$ ]]; then
        cur_key="${BASH_REMATCH[1]}"
        keys["$cur_key"]=1
        if [ "$cur_svc" = "$svc_a" ]; then env_a["$cur_key"]="${BASH_REMATCH[2]}"; else env_b["$cur_key"]="${BASH_REMATCH[2]}"; fi
      elif [ -n "$cur_key" ] && [[ "$line" =~ ^[[:space:]]{8,} ]]; then
        if [ "$cur_svc" = "$svc_a" ]; then env_a["$cur_key"]+=$'\n'"$line"; else env_b["$cur_key"]+=$'\n'"$line"; fi
      fi
    fi
  done <<<"$cfg"
  local -a diff=()
  for k in "${!keys[@]}"; do
    if [ "${env_a[$k]+x}" != "${env_b[$k]+x}" ] || [ "${env_a[$k]-}" != "${env_b[$k]-}" ]; then
      diff+=("$k")
    fi
  done
  ((${#diff[@]} > 0)) || return 0
  printf '%s\n' "${diff[@]}" | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//'
}

# Verifies api and api-rolling resolve to the same pinned image, identical /data/files and /data/keys mounts, and
# identical environment before routing live traffic to api-rolling (Compose resolves `extends` before merging compose.host.yml overrides).
verify_rolling_parity() {
  local cfg="$1" expected_image="${2:-}" proj="${3:-ludy}"
  local api_img='' roll_img='' target='' api_m='' roll_m='' env_diff=''
  api_img="$(compose_service_image "$cfg" api 2>/dev/null || true)"
  roll_img="$(compose_service_image "$cfg" api-rolling 2>/dev/null || true)"
  if [ -z "$api_img" ] || [ -z "$roll_img" ]; then
    err 'cannot determine resolved image for api and api-rolling'
    return 1
  fi
  if [ "$api_img" != "$roll_img" ]; then
    err "image mismatch between api ($api_img) and api-rolling ($roll_img)"
    return 1
  fi
  if [ -n "$expected_image" ] && [ "$api_img" != "$expected_image" ]; then
    err "active api/api-rolling image ($api_img) does not match pinned release image ($expected_image)"
    return 1
  fi
  for target in /data/files /data/keys; do
    api_m="$(compose_target_mount "$cfg" "$proj" "$target" api)"
    roll_m="$(compose_target_mount "$cfg" "$proj" "$target" api-rolling)"
    if [ -z "$api_m" ] || [ -z "$roll_m" ] || [ "$api_m" != "$roll_m" ]; then
      err "mount mismatch on $target between api and api-rolling (mirror compose.host.yml overrides onto api-rolling)"
      return 1
    fi
  done
  env_diff="$(compose_service_env_diff_keys "$cfg" api api-rolling)"
  if [ -n "$env_diff" ]; then
    err "environment mismatch between api and api-rolling on key(s): $env_diff (mirror compose.host.yml overrides onto api-rolling)"
    return 1
  fi
}

# Replaces primary `api` without downtime by bringing up standby `api-rolling`, waiting for its /readyz and Caddy's
# active health check settle, recreating `api`, waiting for primary /readyz and settle, then stopping `api-rolling`.
# Probes loopback ports directly (never SMOKE_URL) so Caddy failover cannot mask an unready primary container.
# Once primary recreate starts, a healthy standby is intentionally left running on failure or signal so traffic keeps serving.
# On retry while primary is unready and standby is already ready, preserves the existing standby and heals primary first.
roll_api_rolling() {
  local expected_image="${1:-${LUDY_IMAGE:-}}" cfg="${2:-}" proj="${3:-${COMPOSE_PROJECT_OVERRIDE:-}}"
  local rolling_port='' primary_port='' settle='' upstream='' reuse_standby=0
  rolling_port="$(setting_value_nonempty API_ROLLING_PORT 8081)"
  valid_port "$rolling_port" || {
    err 'API_ROLLING_PORT must be a port between 1 and 65535'
    return 1
  }
  if [ -n "$cfg" ]; then
    primary_port="$(target_primary_api_port "$cfg")"
  else
    primary_port="$(primary_api_port)"
  fi
  valid_port "$primary_port" || {
    err 'PORT must be a port between 1 and 65535'
    return 1
  }
  if ((10#$rolling_port == 10#$primary_port)); then
    err "API_ROLLING_PORT ($((10#$rolling_port))) must differ from primary API PORT ($((10#$primary_port)))"
    return 1
  fi
  settle="$(setting_value_nonempty LUDY_CADDY_HEALTH_SETTLE "$CADDY_HEALTH_SETTLE_DEFAULT")"
  [[ "$settle" =~ ^[0-9]+$ ]] || {
    err 'LUDY_CADDY_HEALTH_SETTLE must be a non-negative integer'
    return 1
  }
  settle=$((10#$settle))
  if [ -z "$cfg" ]; then
    if ! cfg="$(dc_rolling config 2>/dev/null)"; then
      err 'cannot resolve compose configuration for api and api-rolling'
      return 1
    fi
  fi
  if [ -z "$proj" ]; then
    proj="$(compose_project_from_yaml "$cfg" 2>/dev/null || true)"
  fi
  verify_rolling_parity "$cfg" "$expected_image" "${proj:-ludy}" || return 1
  check_rolling_ports_reserved "$primary_port" "$rolling_port" || return 1
  if ! read_ludy_upstream; then
    err "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation)"
    return 1
  fi
  upstream="$LUDY_UPSTREAM_VALUE"
  if ! zero_downtime_upstream_valid "$upstream" "$primary_port" "$rolling_port"; then
    err "LUDY_UPSTREAM must contain only IPv4 loopback 127.0.0.1:$((10#$primary_port)) and 127.0.0.1:$((10#$rolling_port)); refusing zero-downtime reload"
    return 1
  fi
  local rolling_url="http://127.0.0.1:$((10#$rolling_port))"
  local primary_url="http://127.0.0.1:$((10#$primary_port))"

  # Helper invoked when primary `api` fails /readyz while standby is healthy: Caddy probes /healthz with
  # `lb_policy first`, so stop the unready-but-listening primary so Caddy actually routes to the healthy standby.
  # Never trust /readyz on the standby port unless the api-rolling container itself is running (#14147).
  _keep_standby_serving_primary_failed() {
    local msg="$1" standby_rc=0
    rolling_standby_running || standby_rc=$?
    if ((standby_rc == 0)) && smoke_body "$rolling_url/readyz" '"ready":true' 2>/dev/null; then
      dc stop api >/dev/null 2>&1 || true
      err "$msg; stopped unready primary api and left healthy standby api-rolling running so live traffic keeps serving"
      ROLLING_STANDBY_SERVING=1
    elif ((standby_rc == 2)); then
      err "$msg; could not verify standby api-rolling container state (left both untouched for operator inspection)"
      ROLLING_STANDBY_SERVING=0
    else
      err "$msg; standby api-rolling is also unready (left both untouched for operator inspection)"
      ROLLING_STANDBY_SERVING=0
    fi
    ROLLING_API_STARTED=0
    ROLLING_PRIMARY_TOUCHED=0
  }

  local reuse_rc=0
  rolling_standby_running || reuse_rc=$?
  if ((reuse_rc == 2)); then
    err 'cannot verify running status of standby api-rolling; aborting before touching primary api'
    return 1
  fi
  if ((reuse_rc == 0)) && ! smoke_body "$primary_url/readyz" '"ready":true' 2>/dev/null && smoke_body "$rolling_url/readyz" '"ready":true' 2>/dev/null; then
    reuse_standby=1
    log "zero-downtime API reload: primary $primary_url is unready while standby $rolling_url is ready; preserving standby and recreating primary first"
  fi

  if ((reuse_standby == 0)); then
    log "zero-downtime API reload: starting standby api-rolling on $rolling_url"
    ROLLING_API_STARTED=1
    ROLLING_PRIMARY_TOUCHED=0
    ROLLING_STANDBY_SERVING=0
    if ! dc_rolling up --detach --no-build --force-recreate --no-deps api-rolling; then
      err 'failed to start standby api-rolling'
      stop_api_rolling || true
      return 1
    fi
    if ! wait_ready "$rolling_url"; then
      err 'standby api-rolling did not become ready; primary api was left untouched'
      stop_api_rolling || true
      return 1
    fi
    if ((settle > 0)); then
      log "waiting ${settle}s for Caddy active health checks to promote standby api-rolling"
      sleep "$settle"
    fi
  fi

  log "recreating primary api on $primary_url while api-rolling serves live traffic"
  ROLLING_PRIMARY_TOUCHED=1
  if ! dc up --detach --no-build --force-recreate --no-deps api; then
    _keep_standby_serving_primary_failed 'failed to recreate primary api'
    return 1
  fi
  if is_stale_ownership_service api; then
    clear_stale_ownership_service api
  fi
  if ! wait_ready "$primary_url"; then
    _keep_standby_serving_primary_failed 'primary api did not become ready'
    return 1
  fi
  ROLLING_PRIMARY_TOUCHED=0
  if ((settle > 0)); then
    log "waiting ${settle}s for Caddy active health checks to re-promote primary api"
    sleep "$settle"
  fi

  stop_api_rolling || return 1
  log 'zero-downtime API reload complete'
}

roll_api() {
  local direction="${1:-forward}" target_cfg="${2:-}"
  if [ "${ROLLING_STANDBY_SERVING:-0}" = 1 ]; then
    log 'rolling primary api while existing standby api-rolling continues serving live traffic'
    up api || return 1
    # Always verify direct loopback primary /readyz (never SMOKE_URL / Caddy), settle, and stop the standby BEFORE
    # roll_worker runs on rollback, so an older worker never causes worker_build 503 on the newer standby.
    local rec_primary_port='' rec_primary_url='' rec_rolling_port='' rec_rolling_url='' settle=''
    rec_primary_port="$(primary_api_port)"
    if ! valid_port "$rec_primary_port"; then
      err 'cannot determine primary API port; leaving healthy standby api-rolling running'
      return 1
    fi
    rec_primary_url="http://127.0.0.1:$((10#$rec_primary_port))"
    if ! wait_ready "$rec_primary_url"; then
      rec_rolling_port="$(setting_value_nonempty API_ROLLING_PORT 8081)"
      rec_rolling_url="http://127.0.0.1:$((10#$rec_rolling_port))"
      local rec_standby_rc=0
      rolling_standby_running || rec_standby_rc=$?
      if valid_port "$rec_rolling_port" && ((rec_standby_rc == 0)) && smoke_body "$rec_rolling_url/readyz" '"ready":true' 2>/dev/null; then
        dc stop api >/dev/null 2>&1 || true
        err 'recovered primary api did not become ready on loopback; stopped unready primary api and left healthy standby api-rolling running'
      elif ((rec_standby_rc == 2)); then
        err 'recovered primary api did not become ready on loopback; could not verify standby api-rolling container state (left both untouched for operator inspection)'
      else
        err 'recovered primary api did not become ready on loopback; standby api-rolling is also unready (left both untouched for operator inspection)'
      fi
      return 1
    fi
    settle="$(setting_value_nonempty LUDY_CADDY_HEALTH_SETTLE "$CADDY_HEALTH_SETTLE_DEFAULT")"
    if [[ "$settle" =~ ^[0-9]+$ ]] && ((10#$settle > 0)); then
      log "waiting $((10#$settle))s for Caddy to re-promote recovered primary api before stopping standby"
      sleep "$((10#$settle))"
    fi
    stop_api_rolling || return 1
    return 0
  fi
  if zero_downtime_enabled "$target_cfg"; then
    local z_upstream='' z_primary='' z_rolling=''
    if ! read_ludy_upstream; then
      err "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation)"
      return 1
    fi
    z_upstream="$LUDY_UPSTREAM_VALUE"
    if [ -n "$target_cfg" ]; then
      z_primary="$(target_primary_api_port "$target_cfg")"
    else
      z_primary="$(primary_api_port)"
    fi
    z_rolling="$(setting_value_nonempty API_ROLLING_PORT 8081)"
    if ! zero_downtime_upstream_valid "$z_upstream" "$z_primary" "$z_rolling"; then
      if [ "${ROLLING_RECOVERY:-0}" != 1 ]; then
        if rolling_upstream_configured; then
          valid_port "$z_primary" || { err 'PORT must be a port between 1 and 65535'; return 1; }
          valid_port "$z_rolling" || { err 'API_ROLLING_PORT must be a port between 1 and 65535'; return 1; }
          if ((10#$z_primary == 10#$z_rolling)); then
            err 'API_ROLLING_PORT must differ from primary API PORT'
            return 1
          fi
          err "refusing to restart api with invalid multi-upstream LUDY_UPSTREAM (must contain only IPv4 loopback 127.0.0.1:$((10#$z_primary)) and 127.0.0.1:$((10#$z_rolling)))"
          return 1
        fi
        valid_port "$z_primary" || { err 'PORT must be a port between 1 and 65535'; return 1; }
        if ! single_primary_upstream_valid "$z_upstream" "$z_primary"; then
          err "refusing to restart api with unexpected LUDY_UPSTREAM (must be unset, 127.0.0.1:$((10#$z_primary)), or IPv4 loopback 127.0.0.1:$((10#$z_primary)) and API_ROLLING_PORT)"
          return 1
        fi
      fi
      log 'zero-downtime requested, but LUDY_UPSTREAM does not match IPv4 loopback primary and standby ports only (127.0.0.1:<PORT> and 127.0.0.1:<API_ROLLING_PORT>); falling back to standard api restart (brief downtime)'
      up api
      return $?
    fi
    if has_rolling_service; then
      if roll_api_rolling "${LUDY_IMAGE:-}" "$target_cfg"; then
        return 0
      fi
      if [ "${ROLLING_RECOVERY:-0}" = 1 ] && [ "${ROLLING_STANDBY_SERVING:-0}" != 1 ]; then
        local fb_primary='' fb_rolling='' fb_standby_rc=0
        if [ -n "$target_cfg" ]; then
          fb_primary="$(target_primary_api_port "$target_cfg")"
        else
          fb_primary="$(primary_api_port)"
        fi
        fb_rolling="$(setting_value_nonempty API_ROLLING_PORT 8081)"
        rolling_standby_running || fb_standby_rc=$?
        if ((fb_standby_rc == 2)); then
          err 'recovery fallback: cannot verify standby api-rolling container state; refusing to force-recreate or stop standby'
          return 1
        fi
        if valid_port "$fb_primary" && valid_port "$fb_rolling" &&
          ((fb_standby_rc == 0)) &&
          ! smoke_body "http://127.0.0.1:$((10#$fb_primary))/readyz" '"ready":true' 2>/dev/null &&
          smoke_body "http://127.0.0.1:$((10#$fb_rolling))/readyz" '"ready":true' 2>/dev/null; then
          log 'recovery fallback: primary is unready while standby is ready; keeping standby running until recovered primary passes loopback /readyz'
          ROLLING_STANDBY_SERVING=1
          roll_api "$direction"
          return $?
        fi
        log 'standby rolling failed during recovery before primary was touched; falling back to standard api restart (brief downtime) so recovery completes'
        stop_api_rolling || true
        up api
        return $?
      fi
      return 1
    fi
    log 'zero-downtime requested, but active compose files do not define api-rolling; falling back to standard api restart'
  fi
  up api
}

# roll_services [forward|back]: rolls the active release's services. The database and the migration are deploy only
# (step "migrate" in do_deploy); a rollback starts here with the older release's files. forward (toward a newer build,
# the default) rolls a separate worker before the API, back (toward an older one) the API before the worker (see the
# header and direction_to).
roll_services() {
  local direction="${1:-forward}" infra=() rest=() url s all_in_one=ludy other_all_in_one=crove
  if [ -f "$DEPLOY_DIR/docker-compose.yml" ] && grep -q -E '^  crove:[[:space:]]*$' "$DEPLOY_DIR/docker-compose.yml" && ! grep -q -E '^  ludy:[[:space:]]*$' "$DEPLOY_DIR/docker-compose.yml"; then
    all_in_one=crove
    other_all_in_one=ludy
  fi
  local target_cfg=''
  load_services || return 1
  # Fail before starting auth, running auth-grants, removing sandboxes, or recreating Caddy if ports are unreserved (#14147).
  if [ "${ROLLING_RECOVERY:-0}" = 1 ]; then
    # Resolve the restored release's config best-effort so roll_api reads target_primary_api_port instead of a stale/missing container port (#14240).
    target_cfg="$(dc_rolling config 2>/dev/null || true)"
  else
    if ! target_cfg="$(dc_rolling config 2>/dev/null)"; then
      err 'cannot resolve compose configuration (rolling profile) before rolling services'
      return 1
    fi
    if zero_downtime_enabled "$target_cfg" || rolling_upstream_configured; then
      local pre_primary='' pre_rolling='' pre_upstream=''
      pre_primary="$(target_primary_api_port "$target_cfg")"
      pre_rolling="$(setting_value_nonempty API_ROLLING_PORT 8081)"
      if ! read_ludy_upstream; then
        err "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation)"
        return 1
      fi
      pre_upstream="$LUDY_UPSTREAM_VALUE"
      if rolling_upstream_configured; then
        valid_port "$pre_primary" || {
          err 'PORT must be a port between 1 and 65535'
          return 1
        }
        valid_port "$pre_rolling" || {
          err 'API_ROLLING_PORT must be a port between 1 and 65535'
          return 1
        }
        if ((10#$pre_primary == 10#$pre_rolling)); then
          err 'API_ROLLING_PORT must differ from primary API PORT'
          return 1
        fi
        if ! zero_downtime_upstream_valid "$pre_upstream" "$pre_primary" "$pre_rolling"; then
          err "refusing to roll services with invalid multi-upstream LUDY_UPSTREAM (must contain only IPv4 loopback 127.0.0.1:$((10#$pre_primary)) and 127.0.0.1:$((10#$pre_rolling)))"
          return 1
        fi
      elif ! valid_port "$pre_primary"; then
        err 'PORT must be a port between 1 and 65535'
        return 1
      elif ! single_primary_upstream_valid "$pre_upstream" "$pre_primary"; then
        err "refusing to roll services with unexpected LUDY_UPSTREAM (must be unset, 127.0.0.1:$((10#$pre_primary)), or IPv4 loopback 127.0.0.1:$((10#$pre_primary)) and API_ROLLING_PORT)"
        return 1
      fi
      check_rolling_ports_reserved "$pre_primary" "$pre_rolling" || return 1
    fi
  fi
  mapfile -t infra < <(infra_services)
  if has_service auth; then
    log 'starting Supabase Auth (it migrates its own schema before it is healthy)'
    up auth || return 1
  fi
  if has_service auth-grants; then
    log 'running auth-grants'
    dc run --rm --no-TTY --no-deps auth-grants || return 1
  fi
  # Clean up renamed sandbox containers across v0.3.12 <-> Stage 7 deploy/rollback transitions before starting replacements.
  if has_service ludy-extract && ! has_service crove-extract; then remove_orphan_service crove-extract || return 1; fi
  if has_service ludy-media && ! has_service crove-media; then remove_orphan_service crove-media || return 1; fi
  if has_service crove-extract && ! has_service ludy-extract; then remove_orphan_service ludy-extract || return 1; fi
  if has_service crove-media && ! has_service ludy-media; then remove_orphan_service ludy-media || return 1; fi
  for s in "${infra[@]}"; do if [ "$s" != auth ]; then rest+=("$s"); fi; done
  if ((${#rest[@]} > 0)); then
    log "starting ${rest[*]}"
    up "${rest[@]}" || return 1
  fi
  if has_service worker && has_service api; then
    # The first deploy of the pilot layout on a host that ran the all-in-one container: that container would keep the API's
    # port and run the worker's jobs beside the new one (#2118). Nothing to remove on a later deploy.
    local removed
    if ! removed="$(dc rm --stop --force "$all_in_one" 2>&1)"; then log "could not remove the old $all_in_one container (the deploy goes on): ${removed:0:300}"; fi
    remove_orphan_service "$other_all_in_one" || return 1
    if [ "$direction" = back ]; then
      log 'rolling the API (toward an older build: the API before the worker)'
      roll_api back "$target_cfg" || return 1
      roll_worker || return 1
    else
      roll_worker || return 1
      log 'rolling the API'
      roll_api forward "$target_cfg" || return 1
    fi
    if [ "${ROLLING_STANDBY_SERVING:-0}" != 1 ]; then
      remove_orphan_service api-rolling || return 1
    fi
  else
    # Going back from the pilot split layout to one container (#2162): `api`, `api-rolling` and `worker` leave
    # COMPOSE_FILE with compose.pilot.yml, so remove any leftover split containers by their Compose project/service
    # labels before rolling the all-in-one service (otherwise `api` keeps the API port and `worker` keeps running jobs).
    local target=crove other=ludy
    if has_service ludy; then
      target=ludy
      other=crove
    fi
    remove_orphan_service "$other" || return 1
    if ! has_service api; then remove_orphan_service api || return 1; fi
    if ! has_service api-rolling; then
      remove_orphan_service api-rolling || return 1
      ROLLING_STANDBY_SERVING=0
    fi
    if ! has_service worker; then remove_orphan_service worker || return 1; fi
    log "rolling $target (api and worker in one container)"
    up "$target" || return 1
  fi
  url="$(local_url)" || {
    err 'cannot find the API port'
    return 1
  }
  wait_ready "$url" || return 1
  if has_service prober; then up prober || return 1; fi
  log "smoke test on $url"
  smoke "$url" '' "$ACTIVE_BUILD"
}

pull_images() {
  local image="$1" extract="$2" media="$3" registry="$4" user="$5" password="$6" rc=0
  # A throwaway Docker config for the registry login, removed right after the pull (and by cleanup on any exit): no
  # credential stays on the host. Only the plain `docker pull` uses it (compose may live in the default config's
  # cli-plugins).
  PULL_CONFIG="$(mktemp -d)"
  if [ -n "$password" ]; then
    printf '%s' "$password" | DOCKER_CONFIG="$PULL_CONFIG" docker login --username "$user" --password-stdin "$registry" >/dev/null || rc=$?
  fi
  if [ "$rc" = 0 ]; then
    log "pulling $image"
    DOCKER_CONFIG="$PULL_CONFIG" docker pull --quiet "$image" >/dev/null || rc=$?
  fi
  if [ "$rc" = 0 ]; then
    log "pulling $extract"
    DOCKER_CONFIG="$PULL_CONFIG" docker pull --quiet "$extract" >/dev/null || rc=$?
  fi
  # A release staged before ludy-media was published has no media image to pull (a rollback to it).
  if [ "$rc" = 0 ] && [ -n "$media" ]; then
    log "pulling $media"
    DOCKER_CONFIG="$PULL_CONFIG" docker pull --quiet "$media" >/dev/null || rc=$?
  fi
  rm -rf "$PULL_CONFIG"
  PULL_CONFIG=''
  return "$rc"
}

compose_version_ok() {
  local v major minor
  v="$(docker compose version --short 2>/dev/null)" || return 1
  v="${v#v}"
  major="${v%%.*}"
  minor="${v#*.}"
  minor="${minor%%.*}"
  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  ((major > 2 || (major == 2 && minor >= 24)))
}

# Refuses retired CROVE_DEPLOY_DIR / CROVE_ENV_FILE CLI environment variables unless replaced or overridden (#3972).
reject_retired_cli_env() {
  local check_env="${1:-1}"
  if [ -n "${CROVE_DEPLOY_DIR:-}" ] && [ -z "${LUDY_DEPLOY_DIR:-}" ] && ((DIR_FROM_CLI == 0)); then
    die "$EXIT_USAGE" 'CROVE_DEPLOY_DIR is retired; use LUDY_DEPLOY_DIR or --dir (#3972)'
  fi
  if ((check_env)) && [ -n "${CROVE_ENV_FILE:-}" ] && [ -z "${LUDY_ENV_FILE:-}" ] && ((ENV_FROM_CLI == 0)); then
    die "$EXIT_USAGE" 'CROVE_ENV_FILE is retired; use LUDY_ENV_FILE or --env-file (#3972)'
  fi
}

preflight() {
  reject_retired_cli_env 1
  valid_path "$DEPLOY_DIR" || die "$EXIT_USAGE" "--dir must be an absolute path without spaces: $DEPLOY_DIR"
  [ -n "$ENV_FILE" ] || ENV_FILE="$DEPLOY_DIR/.env"
  valid_path "$ENV_FILE" || die "$EXIT_USAGE" "--env-file must be an absolute path without spaces: $ENV_FILE"
  [ -f "$ENV_FILE" ] || die "$EXIT_USAGE" "env file $ENV_FILE not found (copy .env.example there and change every secret)"
  # The WAL archiving overlay (#2120) stays the host's own file: without it the deploy would recreate `db` on the plain PostgreSQL image,
  # while the volume still tells PostgreSQL to push every WAL segment with a command that image does not have.
  deploy_parse_compose_file_items || die "$EXIT_USAGE" "cannot parse COMPOSE_FILE or COMPOSE_PATH_SEPARATOR in $ENV_FILE"
  local wal_rc=0 dir_norm="${DEPLOY_DIR%/}" extra_item='' extra_resolved=''
  [ -n "$dir_norm" ] || dir_norm='/'
  resolve_wal_compose_file >/dev/null || wal_rc=$?
  if ((wal_rc == 2)); then
    die "$EXIT_USAGE" "COMPOSE_FILE in $ENV_FILE lists compose.wal.yml but the referenced file does not exist under $DEPLOY_DIR: copy tools/backup/compose.wal.yml there (docs/runbooks/backup-and-restore.md, \"Point in time recovery\")"
  fi
  if ((wal_rc == 0)); then
    local wal_db_image=''
    if [ -n "${WAL_DB_IMAGE+x}" ]; then
      wal_db_image="$WAL_DB_IMAGE"
    else
      wal_db_image="$(env_var_last_value WAL_DB_IMAGE "$ENV_FILE" 2>/dev/null || true)"
    fi
    if [ -n "$wal_db_image" ] && ! valid_wal_db_image "$wal_db_image"; then
      die "$EXIT_USAGE" "WAL_DB_IMAGE must be ludy-db:local, crove-db:local, or pinned by digest (name@sha256:...): '$wal_db_image'"
    fi
  fi
  for extra_item in "${DEPLOY_COMPOSE_FILE_ITEMS[@]+"${DEPLOY_COMPOSE_FILE_ITEMS[@]}"}"; do
    extra_resolved="$(deploy_norm_compose_path "$extra_item")"
    case "$extra_resolved" in
      "$dir_norm/docker-compose.yml" | "$dir_norm/compose.pilot.yml" | "$dir_norm/docker-compose.override.yml" | "$dir_norm/compose.host.yml") continue ;;
    esac
    if [ "${extra_resolved##*/}" = compose.wal.yml ]; then continue; fi
    [ -f "$extra_resolved" ] || die "$EXIT_USAGE" "COMPOSE_FILE in $ENV_FILE lists $extra_item but the file does not exist ($extra_resolved)"
  done
  command -v docker >/dev/null || die "$EXIT_USAGE" 'docker is not installed'
  command -v curl >/dev/null || die "$EXIT_USAGE" 'curl is not installed'
  compose_version_ok || die "$EXIT_USAGE" 'docker compose v2.24 or newer is required'
  mkdir -p "$(state_dir)" "$DEPLOY_DIR/releases"
}

# ---------------------------------------------------------------------------------------------------------------
# Production steps of a deploy (#3282, docs/runbooks/deploy.md, "Steps for the context token key and plain
# idempotency rows"). They run on the host, after the database is up and before `migrate`, so the key never leaves it.

# The line numbers of the last LUDY_CONTEXT_TOKEN_KEY assignment in the env file, and whether its value is set. Read like a
# dotenv file, the last assignment wins: `export` and spaces around `=` (or `:`, which the dotenv parser of compose accepts too) are allowed, a ` # comment` is not part of the value, `""` and
# `''` are empty, and a commented-out line is not an assignment. When a value is in doubt (`KEY=#x`) it counts as set: a key that
# is there is never replaced, and a deploy that wrongly takes a key for missing would destroy one.
# Sets KEY_LINE (0: no assignment) and KEY_SET (1: the effective value is not empty). Builtins only: the value is never
# an argument or an environment variable of another process, and it is never printed.
KEY_LINE=0 KEY_SET=0 LEGACY_KEY_SET=0
env_var_effective() {
  local raw="$1" value="$1"
  if [[ "$raw" =~ ^[[:space:]]+# ]]; then
    value=''
  else
    value="${value#"${value%%[![:space:]]*}"}"
    # Empty quotes end the value, whatever follows them (a comment); else a comment starts at the first ` #`.
    if [[ "$value" =~ ^(\"\"|\'\')[[:space:]]*(#.*)?$ ]]; then
      value=''
    else
      value="${value%%[[:space:]]#*}"
      value="${value%"${value##*[![:space:]]}"}"
    fi
  fi
  [ -n "$value" ]
}

env_var_is_set() {
  local target="$1" file="${2:-$ENV_FILE}" line set_flag=0 in_quote='' raw=''
  [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ -n "$in_quote" ]; then
      if deploy_dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; fi
      continue
    fi
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$ ]]; then
      raw="${BASH_REMATCH[3]}"
      if [ "${BASH_REMATCH[2]}" = "$target" ]; then
        if env_var_effective "$raw"; then set_flag=1; else set_flag=0; fi
      fi
      if deploy_dotenv_rhs_open_quote "$raw"; then
        in_quote="$DEPLOY_OPEN_QUOTE"
        if [ "${BASH_REMATCH[2]}" = "$target" ]; then set_flag=1; fi
      fi
    fi
  done <"$file"
  ((set_flag == 1))
}

# Refuses to start if retired CROVE_* variables sit in $ENV_FILE without their LUDY_* replacement, so compose defaults
# cannot overwrite real DB passwords, trigger unintended context key rotation, or re-enable all modules (#3972).
retired_env_preflight() {
  local pair old new missing=()
  for pair in \
    CROVE_APP_DB_PASSWORD:LUDY_APP_DB_PASSWORD \
    CROVE_WORKER_DB_PASSWORD:LUDY_WORKER_DB_PASSWORD \
    CROVE_PROBER_DB_PASSWORD:LUDY_PROBER_DB_PASSWORD \
    CROVE_REPORTER_DB_PASSWORD:LUDY_REPORTER_DB_PASSWORD \
    CROVE_CONTEXT_TOKEN_KEY:LUDY_CONTEXT_TOKEN_KEY \
    CROVE_MODULES:LUDY_MODULES
  do
    old="${pair%%:*}"
    new="${pair#*:}"
    if env_var_is_set "$old" && ! env_var_is_set "$new"; then
      missing+=("$old->$new")
    fi
  done
  if ((${#missing[@]} > 0)); then
    die "$EXIT_USAGE" "$ENV_FILE sets retired CROVE_* variable(s) without their LUDY_* replacement (${missing[*]}); rename them (keeping their existing values) before deploying (#3972)"
  fi
}

env_key_scan() {
  local file="${1:-$ENV_FILE}" line n=0 val_set=0 legacy_set=0 in_quote='' raw=''
  KEY_LINE=0 KEY_SET=0 LEGACY_KEY_SET=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line="${line%$'\r'}"
    if [ -n "$in_quote" ]; then
      if deploy_dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; fi
      continue
    fi
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$ ]]; then
      raw="${BASH_REMATCH[3]}"
      if [ "${BASH_REMATCH[2]}" = LUDY_CONTEXT_TOKEN_KEY ]; then
        if env_var_effective "$raw"; then val_set=1; else val_set=0; fi
        KEY_LINE=$n
        KEY_SET=$val_set
      elif [ "${BASH_REMATCH[2]}" = CROVE_CONTEXT_TOKEN_KEY ]; then
        if env_var_effective "$raw"; then legacy_set=1; else legacy_set=0; fi
        LEGACY_KEY_SET=$legacy_set
      fi
      if deploy_dotenv_rhs_open_quote "$raw"; then in_quote="$DEPLOY_OPEN_QUOTE"; fi
    fi
  done <"$file"
}

# Before anything changes: when the env file has no context token key, the deploy must be able to make one.
context_token_key_preflight() {
  env_key_scan
  ((KEY_SET)) && return 0
  if ((LEGACY_KEY_SET)); then
    die "$EXIT_USAGE" "$ENV_FILE sets retired CROVE_CONTEXT_TOKEN_KEY without LUDY_CONTEXT_TOKEN_KEY; rename it to LUDY_CONTEXT_TOKEN_KEY (keeping its existing value) before deploying (#3972)"
  fi
  command -v openssl >/dev/null || die "$EXIT_USAGE" "$ENV_FILE has no LUDY_CONTEXT_TOKEN_KEY and openssl is not installed to make one (docs/runbooks/context-token-key.md)"
  [ -w "$ENV_FILE" ] || die "$EXIT_USAGE" "$ENV_FILE has no LUDY_CONTEXT_TOKEN_KEY and the deploy user cannot write to the file (docs/runbooks/context-token-key.md)"
}

# The temporary files while the key is written: the new env file (it holds the key) and a copy of the old one. Removed on
# every exit, except while the env file itself is being overwritten (KEY_WRITING=1): a stop then keeps both and names them.
KEY_TMP='' KEY_BAK='' KEY_WRITING=0

# ensure_context_token_key: when the env file has no context token key, makes one with `openssl rand -base64 32` and writes it
# into the file (#1822, docs/runbooks/context-token-key.md section 1); an existing key is never replaced, rotation stays a
# manual step. The key is never printed, logged, passed as an argument or exported: it lives in one shell variable, goes to
# a 0600 copy of the file by `printf` (a builtin) and from there into the file with `cat >`, which keeps the file's inode,
# owner and mode. The new copy is checked before the file is touched (every line of the old file, the key line, nothing
# cut short by a full disk), and the old file is kept in a second 0600 copy so a failed or interrupted overwrite is put
# back. The log says only `context token key generated` or `present`. Returns 1 when the key could not be written.
ensure_context_token_key() {
  # Never traced: a `set -x` of a caller would print the key.
  { set +x; } 2>/dev/null
  local key line n=0 cr='' lines bad=0
  env_key_scan
  if ((KEY_SET)); then
    log 'context token key present'
    return 0
  fi
  if ((LEGACY_KEY_SET)); then
    err "$ENV_FILE sets retired CROVE_CONTEXT_TOKEN_KEY without LUDY_CONTEXT_TOKEN_KEY; rename it to LUDY_CONTEXT_TOKEN_KEY (keeping its existing value) before deploying (#3972)"
    return 1
  fi
  KEY_TMP="$(mktemp "$(state_dir)/env-key.XXXXXX")" || {
    err 'cannot make a temporary file for the context token key'
    KEY_TMP=''
    return 1
  }
  KEY_BAK="$(mktemp "$(state_dir)/env-old.XXXXXX")" || {
    err 'cannot make a temporary file for the context token key'
    KEY_BAK=''
    return 1
  }
  key="$(openssl rand -base64 32 </dev/null)" || key=''
  # 32 bytes in base64: 43 characters and one `=`.
  if [[ ! "$key" =~ ^[A-Za-z0-9+/]{43}=$ ]]; then
    err 'openssl did not make a 32 byte key'
    key=''
    return 1
  fi
  {
    while IFS= read -r line || [ -n "$line" ]; do
      n=$((n + 1))
      if [ "$n" = "$KEY_LINE" ]; then
        # Keep a line break of CRLF as it was; the replaced line loses `export`, which compose does not need.
        if [ "${line: -1}" = $'\r' ]; then cr=$'\r'; fi
        printf 'LUDY_CONTEXT_TOKEN_KEY=%s%s\n' "$key" "$cr" || bad=1
      else
        printf '%s\n' "$line" || bad=1
      fi
    done <"$ENV_FILE"
    if [ "$KEY_LINE" = 0 ]; then printf 'LUDY_CONTEXT_TOKEN_KEY=%s\n' "$key" || bad=1; fi
  } >"$KEY_TMP" || bad=1
  if ((bad)); then
    err 'writing the new env file failed (is the disk full?); the env file was not touched'
    key=''
    return 1
  fi
  key=''
  # The new copy must hold every line of the old file (and the key line, added if there was none) and the key.
  lines=$(($(wc -l <"$KEY_TMP")))
  if [ "$KEY_LINE" = 0 ]; then n=$((n + 1)); fi
  env_key_scan "$KEY_TMP"
  if [ "$lines" != "$n" ] || ((KEY_SET == 0)); then
    err 'the new env file is incomplete (is the disk full?); the env file was not touched'
    return 1
  fi
  if ! { cat "$ENV_FILE" >"$KEY_BAK" && cmp -s "$ENV_FILE" "$KEY_BAK"; }; then
    err 'cannot keep a copy of the env file; the env file was not touched'
    return 1
  fi
  # Into the file itself, not a rename: the owner, the mode and the inode of the env file stay. A write that fails or is
  # cut off is put back from the old copy; if that fails too, both copies are kept and named.
  KEY_WRITING=1
  if ! { cat "$KEY_TMP" >"$ENV_FILE" && cmp -s "$KEY_TMP" "$ENV_FILE"; }; then
    if { cat "$KEY_BAK" >"$ENV_FILE" && cmp -s "$KEY_BAK" "$ENV_FILE"; }; then
      KEY_WRITING=0
      err "writing the context token key into $ENV_FILE failed; the file was put back as it was"
    else
      err "writing the context token key into $ENV_FILE failed and so did putting it back: the file may be incomplete. The old file is at $KEY_BAK and the new one at $KEY_TMP (both mode 600): copy the old one over $ENV_FILE and delete both"
      # Kept for the operator: the cleanup must not remove them, nor name them again with no path.
      KEY_TMP='' KEY_BAK='' KEY_WRITING=0
    fi
    return 1
  fi
  KEY_WRITING=0
  rm -f "$KEY_TMP" "$KEY_BAK"
  KEY_TMP='' KEY_BAK=''
  env_key_scan
  ((KEY_SET)) || {
    err "the context token key is not in $ENV_FILE after writing it"
    return 1
  }
  log 'context token key generated'
  log "person step: copy LUDY_CONTEXT_TOKEN_KEY from $ENV_FILE on the host into the secret store (open the file in an editor; never print it into a shared log), docs/runbooks/context-token-key.md"
  record 'context token key generated' || true
}

# count_plain_idempotency_rows: the read-only count of idempotency rows that still hold a plain SHA-256 (#1750 step 2 may not
# merge while there are any): the query as the superuser inside the database container (the table is under row-level
# security, so only a role that bypasses it counts every org), in a session that is read only and times out. It writes
# `plain idempotency rows: <n>` to the log and never fails the deploy: a count that did not run says so and the deploy goes on.
PLAIN_IDEMPOTENCY_SQL="SELECT count(*) FROM ludy_kernel.idempotency_key WHERE NOT starts_with(request_sha256, 'k1:')"
count_plain_idempotency_rows() {
  local n='' why='' errfile
  errfile="$(mktemp "$(state_dir)/count-err.XXXXXX" 2>/dev/null)" || errfile=/dev/null
  # A wall-clock bound besides the session's timeouts, where `timeout` exists: a stuck `docker compose exec` ends as a count that did not run.
  DC_PREFIX=()
  if command -v timeout >/dev/null; then DC_PREFIX=(timeout -k 5 60); fi
  if n="$(dc exec -T -e 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=30000 -c lock_timeout=5000' db \
    psql -X -q -t -A -v ON_ERROR_STOP=1 -U postgres -d postgres -c "$PLAIN_IDEMPOTENCY_SQL" 2>"$errfile" </dev/null)" && [[ "$n" =~ ^[0-9]+$ ]]; then
    log "plain idempotency rows: $n"
  else
    why="$(head -c 300 "$errfile" 2>/dev/null | tr '\r\n' '  ')" || why=''
    log "plain idempotency rows: unknown (the count did not run; the deploy goes on): ${why:-no answer}"
  fi
  DC_PREFIX=()
  if [ "$errfile" != /dev/null ]; then rm -f "$errfile"; fi
  return 0
}

# ---------------------------------------------------------------------------------------------------------------
# The pilot's identity provider settings (#2704, docs/runbooks/pilot-sign-in-remote-idp.md, steps 1 and 5). Opt-in: a deploy
# given --auth-settings <file> writes exactly those lines into the host's env file, so no one needs a shell on the host. The
# workflow builds the file from the GitHub environment's variables and secret and uploads it with the release; this script
# checks it again (it is the one that edits the host). Without the option nothing here runs.
#
# The file holds NAME=value lines, no quotes, one per name, from AUTH_SETTING_NAMES. Every value is checked against a short
# allow-list of characters, so a value can neither start another line nor reach a shell, compose's interpolation or a
# comment; a value that fails is named in the error, never shown. What goes into the env file: the lines of the file that have
# a value, AUTH_SESSION_CHECK=jwt and an empty AUTH_UPSTREAM_URL (no bundled proxy). What leaves it: every assignment of
# those names and of AUTH_SIGNUP_POLICY, AUTH_SIGNUP_ALLOWED_DOMAINS and PROBER_AUTH_URL (the kernel refuses a sign-up policy that
# needs the bundled proxy; the prober then follows PUBLIC_AUTH_URL). Every other line stays as it is, AUTH_JWT_SECRET included.
#
# The four OAuth App settings (#4713, #12672: AUTH_OAUTH_CLIENT_ID, AUTH_SIGN_IN, AUTH_OAUTH_NAME, AUTH_POST_LOGOUT_URL, AUTH_SETTING_CARRIED) follow a different
# rule, "carried": a line the settings file gives (with a value) replaces every assignment of that name in the env file, as above;
# a line it does not give leaves the env file's own assignment of that name alone, so a deploy that sets the other settings never
# drops an OAuth App sign-in that is already there (the pilot's was set by hand before this existed). The reverse holds as well: the
# file is not the whole truth for these four, so a deploy cannot clear one (remove the variable and the line stays; to go back
# to the form set AUTH_SIGN_IN=form, which the kernel reads as its default; clearing the client id or the words needs the host or a
# later change). Their values are checked here (a UUID, form or oauth, the button's words), and the combination is checked against
# what the env file would hold once written (auth_oauth_check): AUTH_SIGN_IN=oauth needs a client id and none of
# AUTH_OAUTH_PROVIDERS and AUTH_HOSTED_LOGIN_URL, as the kernel's boot demands, so a deploy that the kernel would refuse stops before
# anything is pulled or written.

AUTH_SETTING_NAMES=(AUTH_ISSUER AUTH_JWKS_URL PUBLIC_AUTH_URL PUBLIC_AUTH_ANON_KEY AUTH_ALLOWED_EMAILS AUTH_OAUTH_PROVIDERS AUTH_HOSTED_LOGIN_URL AUTH_HOSTED_LOGIN_TOKEN_URL AUTH_HOSTED_LOGIN_NAME AUTH_OAUTH_CLIENT_ID AUTH_SIGN_IN AUTH_OAUTH_NAME AUTH_POST_LOGOUT_URL)
AUTH_SETTING_REQUIRED=(AUTH_ISSUER AUTH_JWKS_URL PUBLIC_AUTH_URL PUBLIC_AUTH_ANON_KEY AUTH_ALLOWED_EMAILS)
AUTH_SETTING_CARRIED=(AUTH_OAUTH_CLIENT_ID AUTH_SIGN_IN AUTH_OAUTH_NAME AUTH_POST_LOGOUT_URL)
AUTH_SETTING_DROPPED=(AUTH_SIGNUP_POLICY AUTH_SIGNUP_ALLOWED_DOMAINS PROBER_AUTH_URL)
# The result of auth_settings_load: the values by name (an associative array, declared there so that the other commands, smoke
# included, still load under bash 3), and the lines to write.
AUTH_LINES=()

# An https address of a host name (no IP address, no localhost), an optional port and a plain path: no user, query or fragment.
# (The last label starts with a letter and, like every label, does not end in a dash: the kernel's own rule, so an address that passes
# here cannot stop the worker from booting.)
AUTH_URL_RE='^https://(([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9]))(:([0-9]{1,5}))?(/[A-Za-z0-9._~/-]*)?$'
AUTH_DOMAIN_RE='([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9])'
# (A repetition count above 255 is refused by the regex library, so the length is checked apart.)
AUTH_KEY_RE='^[A-Za-z0-9._-]+$'
AUTH_PROVIDER_RE='^[a-z][a-z0-9_]{0,31}$'
AUTH_UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

auth_url_ok() {
  [ "${#1}" -le 2048 ] && [[ "$1" =~ $AUTH_URL_RE ]] || return 1
  [[ "$1" != *..* ]] || return 1
  # localhost and *.localhost are this machine, whatever the scheme.
  local host="${1#https://}"
  host="${host%%[/:]*}"
  host="${host,,}"
  [[ "$host" != localhost && "$host" != *.localhost ]] || return 1
  [ -z "${BASH_REMATCH[6]}" ] || ((10#${BASH_REMATCH[6]} >= 1 && 10#${BASH_REMATCH[6]} <= 65535))
}

# The scheme and host (and port) of an address that passed auth_url_ok, in lower case.
auth_origin() {
  local hostpart="${1#https://}" origin
  origin="https://${hostpart%%/*}"
  origin="${origin,,}"
  printf '%s' "${origin%:443}"
}

# A button label: at most 40 characters (the kernel's limit, in UTF-16 units; bytes on a host without a UTF-8 locale), no control character, no quote, backslash, dollar, backtick,
# `#`, `=` or other character a shell, a comment or compose's interpolation could act on, and no space at either end.
auth_name_ok() {
  # Bytes, whatever the host's locale (an SSH session may have none): characters are the bytes that are not UTF-8 continuation bytes.
  local LC_ALL=C value="$1" bad=$'\'"\\$`#<>;&|(){}!*?~%=[]' i chars wide
  chars="${value//[$'\x80'-$'\xbf']/}"
  # The kernel counts UTF-16 units (JavaScript's length): a character of four UTF-8 bytes (an emoji) is two.
  wide="${value//[^$'\xf0'-$'\xf7']/}"
  [ -n "$value" ] && [ $((${#chars} + ${#wide})) -le 40 ] && [ "${#value}" -le 160 ] || return 1
  [[ ! "$value" =~ [[:cntrl:]] ]] || return 1
  [[ "$value" != [[:space:]]* && "$value" != *[[:space:]] ]] || return 1
  for ((i = 0; i < ${#bad}; i++)); do
    [[ "$value" != *"${bad:i:1}"* ]] || return 1
  done
}

# Splits a list into AUTH_ITEMS on commas and white space, as the kernel does: at least one item and at most $2.
AUTH_ITEMS=()
auth_split() {
  local raw="${1//,/ }" max="$2"
  AUTH_ITEMS=()
  [ "${#1}" -le 4096 ] || return 1
  # Through a pipe, not a here-string: an older bash writes a here-string to a temporary file, and the list may be the secret.
  read -r -a AUTH_ITEMS < <(printf '%s\n' "$raw") || true
  ((${#AUTH_ITEMS[@]} > 0 && ${#AUTH_ITEMS[@]} <= max))
}

# Addresses and @domain entries, comma separated; on success the list without spaces is AUTH_SET[AUTH_ALLOWED_EMAILS].
auth_emails_ok() {
  local entry out=''
  auth_split "$1" 200 || return 1
  for entry in "${AUTH_ITEMS[@]}"; do
    # (254 characters at most, as the kernel allows, for an @domain entry too.)
    [ "${#entry}" -le 254 ] || return 1
    if [[ "$entry" =~ ^@${AUTH_DOMAIN_RE}$ ]]; then :
    elif [[ "$entry" =~ ^[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@${AUTH_DOMAIN_RE}$ && "${entry%@*}" != *..* ]]; then :
    else return 1
    fi
    out+="${out:+,}$entry"
  done
  AUTH_SET[AUTH_ALLOWED_EMAILS]="$out"
}

auth_providers_ok() {
  local entry out=''
  auth_split "$1" 12 || return 1
  for entry in "${AUTH_ITEMS[@]}"; do
    [[ "$entry" =~ $AUTH_PROVIDER_RE ]] || return 1
    out+="${out:+,}$entry"
  done
  AUTH_SET[AUTH_OAUTH_PROVIDERS]="$out"
}

# auth_settings_load <file>: checks the file and builds AUTH_LINES. Prints the names that fail, never a value. Returns 1 when
# anything fails (every failure is reported, not only the first).
auth_settings_load() {
  local file="$1" line key value name known bad=0
  declare -gA AUTH_SET=()
  AUTH_LINES=()
  if ! [ -f "$file" ] || ! [ -r "$file" ]; then
    err "the identity provider settings file is not readable: $file"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    if ! [[ "$line" =~ ^([A-Z][A-Z0-9_]{0,63})=(.*)$ ]]; then
      err 'a line of the identity provider settings is not NAME=value'
      bad=1
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    known=0
    for name in "${AUTH_SETTING_NAMES[@]}"; do
      if [ "$name" = "$key" ]; then known=1; fi
    done
    if ((known == 0)); then
      err "unknown identity provider setting $key"
      bad=1
    elif [ -n "${AUTH_SET[$key]+x}" ]; then
      err "identity provider setting $key is given twice"
      bad=1
    else
      AUTH_SET[$key]="$value"
    fi
  done <"$file"
  ((bad == 0)) || return 1

  for name in "${AUTH_SETTING_REQUIRED[@]}"; do
    if [ -z "${AUTH_SET[$name]:-}" ]; then
      err "$name is required when any identity provider setting is given"
      bad=1
    fi
  done
  for name in AUTH_ISSUER AUTH_JWKS_URL PUBLIC_AUTH_URL AUTH_HOSTED_LOGIN_URL AUTH_HOSTED_LOGIN_TOKEN_URL AUTH_POST_LOGOUT_URL; do
    if [ -n "${AUTH_SET[$name]:-}" ] && ! auth_url_ok "${AUTH_SET[$name]}"; then
      err "$name must be an https address of a host name, with a plain path and no query, fragment or user"
      bad=1
      AUTH_SET[$name]=''
    fi
  done
  # The provider's keys are served from its own origin: an issuer that names one origin and keys from another is a typo or a swap.
  if [ -n "${AUTH_SET[AUTH_ISSUER]:-}" ] && [ -n "${AUTH_SET[AUTH_JWKS_URL]:-}" ] && [ "$(auth_origin "${AUTH_SET[AUTH_ISSUER]}")" != "$(auth_origin "${AUTH_SET[AUTH_JWKS_URL]}")" ]; then
    err 'AUTH_ISSUER and AUTH_JWKS_URL must have the same origin'
    bad=1
  fi
  if [ -n "${AUTH_SET[PUBLIC_AUTH_ANON_KEY]:-}" ] && { [ "${#AUTH_SET[PUBLIC_AUTH_ANON_KEY]}" -lt 16 ] || [ "${#AUTH_SET[PUBLIC_AUTH_ANON_KEY]}" -gt 2048 ] || ! [[ "${AUTH_SET[PUBLIC_AUTH_ANON_KEY]}" =~ $AUTH_KEY_RE ]]; }; then
    err 'PUBLIC_AUTH_ANON_KEY must be 16 to 2048 characters of letters, digits, dot, dash and underscore'
    bad=1
  fi
  if [ -n "${AUTH_SET[AUTH_ALLOWED_EMAILS]:-}" ] && ! auth_emails_ok "${AUTH_SET[AUTH_ALLOWED_EMAILS]}"; then
    err 'AUTH_ALLOWED_EMAILS must be at most 200 email addresses or @domain entries, comma separated'
    bad=1
  fi
  if [ -n "${AUTH_SET[AUTH_OAUTH_PROVIDERS]:-}" ] && ! auth_providers_ok "${AUTH_SET[AUTH_OAUTH_PROVIDERS]}"; then
    err 'AUTH_OAUTH_PROVIDERS must be at most 12 provider ids of lower-case letters, digits and _, comma separated'
    bad=1
  fi
  if [ -n "${AUTH_SET[AUTH_HOSTED_LOGIN_URL]:-}" ] || [ -n "${AUTH_SET[AUTH_HOSTED_LOGIN_TOKEN_URL]:-}" ]; then
    if [ -z "${AUTH_SET[AUTH_HOSTED_LOGIN_URL]:-}" ] || [ -z "${AUTH_SET[AUTH_HOSTED_LOGIN_TOKEN_URL]:-}" ]; then
      err 'set both AUTH_HOSTED_LOGIN_URL and AUTH_HOSTED_LOGIN_TOKEN_URL, or neither'
      bad=1
    fi
  elif [ -n "${AUTH_SET[AUTH_HOSTED_LOGIN_NAME]:-}" ]; then
    err 'AUTH_HOSTED_LOGIN_NAME needs AUTH_HOSTED_LOGIN_URL and AUTH_HOSTED_LOGIN_TOKEN_URL'
    bad=1
  fi
  if [ -n "${AUTH_SET[AUTH_HOSTED_LOGIN_NAME]:-}" ] && ! auth_name_ok "${AUTH_SET[AUTH_HOSTED_LOGIN_NAME]}"; then
    err 'AUTH_HOSTED_LOGIN_NAME must be at most 40 characters of plain text: no quote, backslash, dollar, backtick, #, = or other shell or dotenv character'
    bad=1
  fi
  # The OAuth App settings (#4713).
  if [ -n "${AUTH_SET[AUTH_OAUTH_CLIENT_ID]:-}" ] && ! [[ "${AUTH_SET[AUTH_OAUTH_CLIENT_ID]}" =~ $AUTH_UUID_RE ]]; then
    err 'AUTH_OAUTH_CLIENT_ID must be a UUID, the client id of the OAuth App the identity provider registered'
    bad=1
  fi
  if [ -n "${AUTH_SET[AUTH_SIGN_IN]:-}" ] && [ "${AUTH_SET[AUTH_SIGN_IN]}" != form ] && [ "${AUTH_SET[AUTH_SIGN_IN]}" != oauth ]; then
    err 'AUTH_SIGN_IN must be form or oauth'
    bad=1
  fi
  if [ -n "${AUTH_SET[AUTH_OAUTH_NAME]:-}" ] && ! auth_name_ok "${AUTH_SET[AUTH_OAUTH_NAME]}"; then
    err 'AUTH_OAUTH_NAME must be at most 40 characters of plain text: no quote, backslash, dollar, backtick, #, = or other shell or dotenv character'
    bad=1
  fi
  if [ "${AUTH_SET[AUTH_SIGN_IN]:-}" = oauth ]; then
    auth_oauth_conflicts_ok || bad=1
  fi
  ((bad == 0)) || return 1

  for name in "${AUTH_SETTING_NAMES[@]}"; do
    value="${AUTH_SET[$name]:-}"
    [ -n "$value" ] || continue
    # The only values that may hold a space are the labels, and they are single quoted (they hold no single quote).
    if [ "$name" = AUTH_HOSTED_LOGIN_NAME ] || [ "$name" = AUTH_OAUTH_NAME ]; then AUTH_LINES+=("$name='$value'"); else AUTH_LINES+=("$name=$value"); fi
  done
  AUTH_LINES+=('AUTH_SESSION_CHECK=jwt' 'AUTH_UPSTREAM_URL=')
}

# The names a settings file would set, for the log.
auth_set_names() {
  local line out=''
  for line in "${AUTH_LINES[@]}"; do out+="${out:+ }${line%%=*}"; done
  printf '%s' "$out"
}

# Whether a name is one of AUTH_SETTING_CARRIED (#4713).
auth_is_carried() {
  local c
  for c in "${AUTH_SETTING_CARRIED[@]}"; do
    if [ "$c" = "$1" ]; then return 0; fi
  done
  return 1
}

# AUTH_SIGN_IN=oauth and the settings the kernel refuses it with (its boot check, auth-oauth.ts): the buttons and the hosted login page,
# when the file gives them. Reports each by name. Returns 1 when one is given.
auth_oauth_conflicts_ok() {
  local ok=1
  if [ -n "${AUTH_SET[AUTH_OAUTH_PROVIDERS]:-}" ]; then
    err 'AUTH_SIGN_IN=oauth cannot be combined with AUTH_OAUTH_PROVIDERS: the only button is the OAuth App'"'"'s'
    ok=0
  fi
  if [ -n "${AUTH_SET[AUTH_HOSTED_LOGIN_URL]:-}" ]; then
    err 'AUTH_SIGN_IN=oauth cannot be combined with AUTH_HOSTED_LOGIN_URL: one way to sign in, not two'
    ok=0
  fi
  ((ok))
}

# auth_oauth_check: after auth_settings_load, with the env file in hand: the sign-in mode and the client id as the env file will hold
# them once written (the file's own value, else the env file's, for the carried names), and AUTH_SIGN_IN=oauth needs the client id.
# A mode carried from the env file is also checked against the buttons and the hosted login page the file gives. Names only.
auth_oauth_check() {
  local mode="${AUTH_SET[AUTH_SIGN_IN]:-}" client="${AUTH_SET[AUTH_OAUTH_CLIENT_ID]:-}" ok=1 envf="${ENV_FILE:-$DEPLOY_DIR/.env}"
  # (A missing env file is the preflight's to refuse, with its own message.)
  [ -f "$envf" ] || return 0
  if [ -z "$mode" ]; then mode="$(env_var_last_value AUTH_SIGN_IN "$envf" 2>/dev/null || true)"; fi
  if [ -z "$client" ]; then client="$(env_var_last_value AUTH_OAUTH_CLIENT_ID "$envf" 2>/dev/null || true)"; fi
  # A value the env file carries is judged as the kernel will read it at boot: a carried client id is a UUID, a carried mode is
  # form or oauth (anything else, a compose expression such as ${X:-oauth} included, cannot be judged here), a carried name passes the
  # same check as a given one. A bad one stops the deploy now, not at the kernel's boot after the migration ran.
  if [ -z "${AUTH_SET[AUTH_OAUTH_CLIENT_ID]:-}" ] && [ -n "$client" ] && ! [[ "$client" =~ $AUTH_UUID_RE ]]; then
    err 'AUTH_OAUTH_CLIENT_ID in the env file must be a UUID (a plain value, not a compose expression)'
    ok=0
  fi
  if [ -z "${AUTH_SET[AUTH_SIGN_IN]:-}" ] && [ -n "$mode" ] && [ "$mode" != form ] && [ "$mode" != oauth ]; then
    err 'AUTH_SIGN_IN in the env file must be form or oauth (a plain value, not a compose expression)'
    ok=0
  fi
  if [ -z "${AUTH_SET[AUTH_OAUTH_NAME]:-}" ]; then
    local carried_name
    carried_name="$(env_var_last_value AUTH_OAUTH_NAME "$envf" 2>/dev/null || true)"
    if [ -n "$carried_name" ] && ! auth_name_ok "$carried_name"; then
      err 'AUTH_OAUTH_NAME in the env file must be at most 40 characters of plain text'
      ok=0
    fi
  fi
  if [ -z "${AUTH_SET[AUTH_POST_LOGOUT_URL]:-}" ]; then
    local carried_post_logout
    carried_post_logout="$(env_var_last_value AUTH_POST_LOGOUT_URL "$envf" 2>/dev/null || true)"
    if [ -n "$carried_post_logout" ] && ! auth_url_ok "$carried_post_logout"; then
      err 'AUTH_POST_LOGOUT_URL in the env file must be an https address of a host name, with a plain path and no query, fragment or user'
      ok=0
    fi
  fi
  if [ "$mode" = oauth ]; then
    if [ -z "$client" ]; then
      err 'AUTH_SIGN_IN=oauth needs AUTH_OAUTH_CLIENT_ID (in these settings or already in the env file)'
      ok=0
    fi
    if [ -z "${AUTH_SET[AUTH_SIGN_IN]:-}" ]; then auth_oauth_conflicts_ok || ok=0; fi
  fi
  ((ok))
}

# ---------------------------------------------------------------------------------------------------------------
# Opt-in meetings AI settings (#7037, docs/runbooks/meetings-ai.md). Writes the allowlisted meetings AI settings
# into the host's env file via --meetings-ai-settings <file> using the same single dated backup and rollback path
# as --auth-settings and --modules. Every error names the setting, never its value.
MEETINGS_AI_SETTING_NAMES=(MEETINGS_SUMMARY MEETINGS_TRANSCRIBE TRANSCRIBE_BASE_URL TRANSCRIBE_MODEL TRANSCRIBE_API_MODE AI_PRICE_AUDIO_PER_MIN TRANSCRIBE_API_KEY)
MEETINGS_AI_NON_SECRET_NAMES=(MEETINGS_SUMMARY MEETINGS_TRANSCRIBE TRANSCRIBE_BASE_URL TRANSCRIBE_MODEL TRANSCRIBE_API_MODE AI_PRICE_AUDIO_PER_MIN)
MEETINGS_AI_LINES=()
MEETINGS_AI_MODEL_RE='^[A-Za-z0-9._:/-]{1,128}$'
MEETINGS_AI_PRICE_RE='^[0-9]{1,6}(\.[0-9]{1,6})?$'

# 1..512 printable ASCII non-whitespace chars without quotes, backslash, or shell/dotenv chars.
meetings_ai_api_key_ok() {
  local LC_ALL=C value="$1" bad=$'\'"\\$`#<>;&|(){}*?' i
  [ "${#value}" -ge 1 ] && [ "${#value}" -le 512 ] || return 1
  [[ "$value" =~ ^[!-~]+$ ]] || return 1
  for ((i = 0; i < ${#bad}; i++)); do
    [[ "$value" != *"${bad:i:1}"* ]] || return 1
  done
}

# meetings_ai_settings_load <file>: checks the file with shell builtins only and builds MEETINGS_AI_LINES.
# Prints the names that fail, never a value. Returns 1 when anything fails.
meetings_ai_settings_load() {
  local LC_ALL=C file="$1" line key value name known bad=0 seen_count=0
  declare -gA MEETINGS_AI_SET=()
  MEETINGS_AI_LINES=()
  if [ -L "$file" ] || ! [ -f "$file" ] || ! [ -r "$file" ]; then
    err "the meetings AI settings file is not a readable regular file: $file"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    if ! [[ "$line" =~ ^([A-Z][A-Z0-9_]{0,63})=(.*)$ ]]; then
      err 'a line of the meetings AI settings is not NAME=value'
      bad=1
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    known=0
    for name in "${MEETINGS_AI_SETTING_NAMES[@]}"; do
      if [ "$name" = "$key" ]; then known=1; fi
    done
    if ((known == 0)); then
      err "unknown meetings AI setting $key"
      bad=1
    elif [ -n "${MEETINGS_AI_SET[$key]+x}" ]; then
      err "meetings AI setting $key is given twice"
      bad=1
    else
      MEETINGS_AI_SET[$key]="$value"
      seen_count=$((seen_count + 1))
    fi
  done <"$file"
  if ((seen_count == 0)) && ((bad == 0)); then
    err 'the meetings AI settings file is empty'
    return 1
  fi
  ((bad == 0)) || return 1

  if [ -z "${MEETINGS_AI_SET[MEETINGS_SUMMARY]+x}" ]; then MEETINGS_AI_SET[MEETINGS_SUMMARY]='off'; fi
  if [ -z "${MEETINGS_AI_SET[MEETINGS_TRANSCRIBE]+x}" ]; then MEETINGS_AI_SET[MEETINGS_TRANSCRIBE]='off'; fi
  if [ -z "${MEETINGS_AI_SET[TRANSCRIBE_BASE_URL]+x}" ]; then MEETINGS_AI_SET[TRANSCRIBE_BASE_URL]=''; fi
  if [ -z "${MEETINGS_AI_SET[TRANSCRIBE_MODEL]+x}" ]; then MEETINGS_AI_SET[TRANSCRIBE_MODEL]=''; fi
  if [ -z "${MEETINGS_AI_SET[TRANSCRIBE_API_MODE]+x}" ]; then MEETINGS_AI_SET[TRANSCRIBE_API_MODE]='audio_transcriptions'; fi
  if [ -z "${MEETINGS_AI_SET[AI_PRICE_AUDIO_PER_MIN]+x}" ]; then MEETINGS_AI_SET[AI_PRICE_AUDIO_PER_MIN]='0'; fi

  if [ "${MEETINGS_AI_SET[MEETINGS_SUMMARY]}" != on ] && [ "${MEETINGS_AI_SET[MEETINGS_SUMMARY]}" != off ]; then
    err 'MEETINGS_SUMMARY must be on or off'
    bad=1
  fi
  if [ "${MEETINGS_AI_SET[MEETINGS_TRANSCRIBE]}" != on ] && [ "${MEETINGS_AI_SET[MEETINGS_TRANSCRIBE]}" != off ]; then
    err 'MEETINGS_TRANSCRIBE must be on or off'
    bad=1
  fi
  if [ "${MEETINGS_AI_SET[TRANSCRIBE_API_MODE]}" != audio_transcriptions ] && [ "${MEETINGS_AI_SET[TRANSCRIBE_API_MODE]}" != chat_input_audio ]; then
    err 'TRANSCRIBE_API_MODE must be audio_transcriptions or chat_input_audio'
    bad=1
  fi
  if [ -n "${MEETINGS_AI_SET[TRANSCRIBE_BASE_URL]}" ] && ! auth_url_ok "${MEETINGS_AI_SET[TRANSCRIBE_BASE_URL]}"; then
    err 'TRANSCRIBE_BASE_URL must be an https address of a public host name, with a plain path and no query, fragment or user'
    bad=1
  fi
  if [ -n "${MEETINGS_AI_SET[TRANSCRIBE_MODEL]}" ] && ! [[ "${MEETINGS_AI_SET[TRANSCRIBE_MODEL]}" =~ $MEETINGS_AI_MODEL_RE ]]; then
    err 'TRANSCRIBE_MODEL must be 1 to 128 characters of letters, digits, dot, underscore, colon, slash and dash'
    bad=1
  fi
  if ! [[ "${MEETINGS_AI_SET[AI_PRICE_AUDIO_PER_MIN]}" =~ $MEETINGS_AI_PRICE_RE ]]; then
    err 'AI_PRICE_AUDIO_PER_MIN must be a non-negative decimal (up to 6 integer and 6 fractional digits)'
    bad=1
  fi
  if [ -n "${MEETINGS_AI_SET[TRANSCRIBE_API_KEY]:-}" ] && ! meetings_ai_api_key_ok "${MEETINGS_AI_SET[TRANSCRIBE_API_KEY]}"; then
    err 'TRANSCRIBE_API_KEY must be 1 to 512 printable ASCII non-whitespace characters with no quotes, backslash or shell characters'
    bad=1
  fi
  if [ "${MEETINGS_AI_SET[MEETINGS_TRANSCRIBE]}" = on ]; then
    if [ -z "${MEETINGS_AI_SET[TRANSCRIBE_BASE_URL]}" ]; then
      err 'TRANSCRIBE_BASE_URL is required when MEETINGS_TRANSCRIBE is on'
      bad=1
    fi
    if [ -z "${MEETINGS_AI_SET[TRANSCRIBE_MODEL]}" ]; then
      err 'TRANSCRIBE_MODEL is required when MEETINGS_TRANSCRIBE is on'
      bad=1
    fi
    if ! [[ "${MEETINGS_AI_SET[AI_PRICE_AUDIO_PER_MIN]}" =~ $MEETINGS_AI_PRICE_RE ]] || ! [[ "${MEETINGS_AI_SET[AI_PRICE_AUDIO_PER_MIN]}" =~ [1-9] ]]; then
      err 'AI_PRICE_AUDIO_PER_MIN must be a positive decimal when MEETINGS_TRANSCRIBE is on'
      bad=1
    fi
  fi
  ((bad == 0)) || return 1

  for name in "${MEETINGS_AI_NON_SECRET_NAMES[@]}"; do
    MEETINGS_AI_LINES+=("$name=${MEETINGS_AI_SET[$name]}")
  done
  if [ -n "${MEETINGS_AI_SET[TRANSCRIBE_API_KEY]:-}" ]; then
    MEETINGS_AI_LINES+=("TRANSCRIBE_API_KEY=${MEETINGS_AI_SET[TRANSCRIBE_API_KEY]}")
  fi
}

# The names a meetings AI settings file would set, for the log (never values).
meetings_ai_set_names() {
  local line out=''
  for line in "${MEETINGS_AI_LINES[@]}"; do out+="${out:+ }${line%%=*}"; done
  printf '%s' "$out"
}

# The dated copy of the env file, and whether this run replaced the file. Set by apply_env_settings; restore_env puts the copy back.
# ---------------------------------------------------------------------------------------------------------------
# Opt-in MCP OAuth settings (#9505). Writes the allowlisted MCP OAuth settings
# into the host's env file via --mcp-oauth-settings <file> using the same single dated backup and rollback path.
MCP_OAUTH_SETTING_NAMES=(OAUTH_SERVER OAUTH_JWKS OAUTH_COOKIE_KEYS OPENAI_APPS_CHALLENGE_TOKEN)
MCP_OAUTH_LINES=()

# mcp_oauth_settings_load <file>: validates the file and builds MCP_OAUTH_LINES.
# Prints the names that fail, never a value. Returns 1 when anything fails.
mcp_oauth_settings_load() {
  local LC_ALL=C file="$1" line key value name known bad=0 seen_count=0
  declare -gA MCP_OAUTH_SET=()
  MCP_OAUTH_LINES=()
  if [ -L "$file" ] || ! [ -f "$file" ] || ! [ -r "$file" ]; then
    err "the MCP OAuth settings file is not a readable regular file: $file"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    if [[ "$line" == *$'\r'* ]]; then
      err 'a line of the MCP OAuth settings contains a carriage return'
      bad=1
      continue
    fi
    if ! [[ "$line" =~ ^([A-Z][A-Z0-9_]{0,63})=(.*)$ ]]; then
      err 'a line of the MCP OAuth settings is not NAME=value'
      bad=1
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    known=0
    for name in "${MCP_OAUTH_SETTING_NAMES[@]}"; do
      if [ "$name" = "$key" ]; then known=1; fi
    done
    if ((known == 0)); then
      err "unknown MCP OAuth setting $key"
      bad=1
    elif [ -n "${MCP_OAUTH_SET[$key]+x}" ]; then
      err "MCP OAuth setting $key is given twice"
      bad=1
    else
      MCP_OAUTH_SET[$key]="$value"
      seen_count=$((seen_count + 1))
    fi
  done <"$file"
  if ((seen_count == 0)) && ((bad == 0)); then
    err 'the MCP OAuth settings file is empty'
    return 1
  fi
  ((bad == 0)) || return 1

  if [ -n "${MCP_OAUTH_SET[OAUTH_SERVER]+x}" ] && [ "${MCP_OAUTH_SET[OAUTH_SERVER]}" != on ] && [ "${MCP_OAUTH_SET[OAUTH_SERVER]}" != off ]; then
    err 'OAUTH_SERVER must be on or off'
    bad=1
  fi

  if [ -n "${MCP_OAUTH_SET[OAUTH_JWKS]:-}" ]; then
    if ! command -v jq >/dev/null; then
      err 'jq is required to validate OAUTH_JWKS'
      bad=1
    elif [[ "${MCP_OAUTH_SET[OAUTH_JWKS]}" == *'$'* ]] || ! jq -e 'type == "object" and (.keys | type == "array" and length > 0 and all(.[]; type == "object" and .crv == "P-256" and .kty == "EC" and (.kid | type == "string" and length > 0) and (.d | type == "string" and length > 0)))' <<<"${MCP_OAUTH_SET[OAUTH_JWKS]}" >/dev/null 2>&1; then
      err 'OAUTH_JWKS must be a valid JSON JWKS with an EC P-256 key, including non-empty string kid and d'
      bad=1
    fi
  elif [ "${MCP_OAUTH_SET[OAUTH_SERVER]:-}" = on ]; then
    err 'OAUTH_JWKS is required when OAUTH_SERVER is on'
    bad=1
  fi

  if [ -n "${MCP_OAUTH_SET[OAUTH_COOKIE_KEYS]:-}" ]; then
    if ! [[ "${MCP_OAUTH_SET[OAUTH_COOKIE_KEYS]}" =~ ^[A-Za-z0-9+/=]{32,}(,[A-Za-z0-9+/=]{32,})*$ ]]; then
      err 'OAUTH_COOKIE_KEYS must be a comma-separated list of base64 strings (each at least 32 chars)'
      bad=1
    fi
  elif [ "${MCP_OAUTH_SET[OAUTH_SERVER]:-}" = on ]; then
    err 'OAUTH_COOKIE_KEYS is required when OAUTH_SERVER is on'
    bad=1
  fi

  if [ -n "${MCP_OAUTH_SET[OPENAI_APPS_CHALLENGE_TOKEN]:-}" ]; then
    local challenge_re='^[A-Za-z0-9._:+/=-]+$'
    if ((${#MCP_OAUTH_SET[OPENAI_APPS_CHALLENGE_TOKEN]} > 4096)) || ! [[ "${MCP_OAUTH_SET[OPENAI_APPS_CHALLENGE_TOKEN]}" =~ $challenge_re ]]; then
      err 'OPENAI_APPS_CHALLENGE_TOKEN must be a safe dotenv token (1-4096 chars of A-Za-z0-9._:+/=-)'
      bad=1
    fi
  fi

  ((bad == 0)) || return 1

  # Commit only keys that are explicitly configured (never append empty secret placeholders).
  if [ -n "${MCP_OAUTH_SET[OAUTH_SERVER]+x}" ]; then
    MCP_OAUTH_LINES+=("OAUTH_SERVER=${MCP_OAUTH_SET[OAUTH_SERVER]}")
  fi
  if [ -n "${MCP_OAUTH_SET[OAUTH_JWKS]:-}" ]; then
    MCP_OAUTH_LINES+=("OAUTH_JWKS=${MCP_OAUTH_SET[OAUTH_JWKS]}")
  fi
  if [ -n "${MCP_OAUTH_SET[OAUTH_COOKIE_KEYS]:-}" ]; then
    MCP_OAUTH_LINES+=("OAUTH_COOKIE_KEYS=${MCP_OAUTH_SET[OAUTH_COOKIE_KEYS]}")
  fi
  if [ -n "${MCP_OAUTH_SET[OPENAI_APPS_CHALLENGE_TOKEN]+x}" ]; then
    MCP_OAUTH_LINES+=("OPENAI_APPS_CHALLENGE_TOKEN=${MCP_OAUTH_SET[OPENAI_APPS_CHALLENGE_TOKEN]}")
  fi
  if ((${#MCP_OAUTH_LINES[@]} == 0)); then
    err 'the MCP OAuth settings file sets no values'
    return 1
  fi
  return 0
}

mcp_oauth_settings_summary() {
  local line out=''
  for line in "${MCP_OAUTH_LINES[@]}"; do out+="${out:+ }${line%%=*}"; done
  printf '%s' "$out"
}

# ---------------------------------------------------------------------------------------------------------------
# Opt-in Agent Gateway settings (#9656). Writes the allowlisted AGENT_GATEWAY_* settings
# into the host's env file via --agent-gateway-settings <file> using the same single dated backup and rollback path.
AGENT_GATEWAY_SETTING_NAMES=(AGENT_GATEWAY_URL AGENT_GATEWAY_CLIENT_ID AGENT_GATEWAY_KEY_ID AGENT_GATEWAY_PRIVATE_KEY_PEM)
AGENT_GATEWAY_LINES=()

# agent_gateway_settings_load <file>: validates the file with shell builtins only and builds AGENT_GATEWAY_LINES.
# Prints the names that fail, never a value. Returns 1 when anything fails.
agent_gateway_settings_load() {
  # Never traced: a `set -x` of a caller would print the private key value.
  { set +x; } 2>/dev/null
  local LC_ALL=C file="$1" line key value name known bad=0 seen_count=0
  declare -gA AGENT_GATEWAY_SET=()
  AGENT_GATEWAY_LINES=()
  if [ -L "$file" ] || ! [ -f "$file" ] || ! [ -r "$file" ]; then
    err "the Agent Gateway settings file is not a readable regular file: $file"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    if [[ "$line" == *$'\r'* ]]; then
      err 'a line of the Agent Gateway settings contains a carriage return'
      bad=1
      continue
    fi
    if ! [[ "$line" =~ ^([A-Z][A-Z0-9_]{0,63})=(.*)$ ]]; then
      err 'a line of the Agent Gateway settings is not NAME=value'
      bad=1
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    known=0
    for name in "${AGENT_GATEWAY_SETTING_NAMES[@]}"; do
      if [ "$name" = "$key" ]; then known=1; fi
    done
    if ((known == 0)); then
      err "unknown Agent Gateway setting $key"
      bad=1
    elif [ -n "${AGENT_GATEWAY_SET[$key]+x}" ]; then
      err "Agent Gateway setting $key is given twice"
      bad=1
    else
      AGENT_GATEWAY_SET[$key]="$value"
      seen_count=$((seen_count + 1))
    fi
  done <"$file"
  if ((seen_count == 0)) && ((bad == 0)); then
    err 'the Agent Gateway settings file is empty'
    return 1
  fi
  ((bad == 0)) || return 1

  for name in "${AGENT_GATEWAY_SETTING_NAMES[@]}"; do
    if [ -z "${AGENT_GATEWAY_SET[$name]:-}" ]; then
      err "$name is required and must not be empty"
      bad=1
    fi
  done

  if [ -n "${AGENT_GATEWAY_SET[AGENT_GATEWAY_URL]:-}" ] && ! auth_url_ok "${AGENT_GATEWAY_SET[AGENT_GATEWAY_URL]}"; then
    err 'AGENT_GATEWAY_URL must be an https address of a public host name (non-localhost), with a plain path and no query, fragment or user'
    bad=1
  fi

  local ag_id_re='^[A-Za-z0-9._:/-]+$'
  if [ -n "${AGENT_GATEWAY_SET[AGENT_GATEWAY_CLIENT_ID]:-}" ]; then
    if ((${#AGENT_GATEWAY_SET[AGENT_GATEWAY_CLIENT_ID]} > 256)) || ! [[ "${AGENT_GATEWAY_SET[AGENT_GATEWAY_CLIENT_ID]}" =~ $ag_id_re ]]; then
      err 'AGENT_GATEWAY_CLIENT_ID must be a safe single-line identifier (1-256 chars of A-Za-z0-9._:/-)'
      bad=1
    fi
  fi

  if [ -n "${AGENT_GATEWAY_SET[AGENT_GATEWAY_KEY_ID]:-}" ]; then
    if ((${#AGENT_GATEWAY_SET[AGENT_GATEWAY_KEY_ID]} > 256)) || ! [[ "${AGENT_GATEWAY_SET[AGENT_GATEWAY_KEY_ID]}" =~ $ag_id_re ]]; then
      err 'AGENT_GATEWAY_KEY_ID must be a safe single-line identifier (1-256 chars of A-Za-z0-9._:/-)'
      bad=1
    fi
  fi

  if [ -n "${AGENT_GATEWAY_SET[AGENT_GATEWAY_PRIVATE_KEY_PEM]:-}" ]; then
    local pem="${AGENT_GATEWAY_SET[AGENT_GATEWAY_PRIVATE_KEY_PEM]}"
    local pem_begin='-----BEGIN ' pem_end='-----END ' pem_key='PRIVATE KEY-----' pem_ec_key='EC PRIVATE KEY-----'
    local pem_body='\\n[A-Za-z0-9+/=][A-Za-z0-9+/=\\n]*\\n'
    local pem_pkcs8_re="^${pem_begin}${pem_key}${pem_body}${pem_end}${pem_key}(\\\\n)?$"
    local pem_ec_re="^${pem_begin}${pem_ec_key}${pem_body}${pem_end}${pem_ec_key}(\\\\n)?$"
    if ((${#pem} > 16384)) || { ! [[ "$pem" =~ $pem_pkcs8_re ]] && ! [[ "$pem" =~ $pem_ec_re ]]; }; then
      err 'AGENT_GATEWAY_PRIVATE_KEY_PEM must be a single-line PEM (BEGIN PRIVATE KEY or BEGIN EC PRIVATE KEY, escaped with \n and no shell/dotenv metacharacters)'
      bad=1
    fi
  fi

  ((bad == 0)) || return 1

  for name in "${AGENT_GATEWAY_SETTING_NAMES[@]}"; do
    AGENT_GATEWAY_LINES+=("$name=${AGENT_GATEWAY_SET[$name]}")
  done
  return 0
}

agent_gateway_settings_summary() {
  local line out=''
  for line in "${AGENT_GATEWAY_LINES[@]}"; do out+="${out:+ }${line%%=*}"; done
  printf '%s' "$out"
}

# ---------------------------------------------------------------------------------------------------------------
# Opt-in External Org Sync settings (ADR-0068, #9821). Writes the allowlisted EXTERNAL_ORG_SYNC_MODE setting
# into the host's env file via --external-org-sync-settings <file> using the same single dated backup and rollback path.
EXTERNAL_ORG_SYNC_SETTING_NAMES=(EXTERNAL_ORG_SYNC_MODE)
EXTERNAL_ORG_SYNC_LINES=()

# external_org_sync_settings_load <file>: validates the file with shell builtins only and builds EXTERNAL_ORG_SYNC_LINES.
# Prints the names that fail, never a value. Returns 1 when anything fails.
external_org_sync_settings_load() {
  # Never traced: keep parity with all settings loaders.
  { set +x; } 2>/dev/null
  local LC_ALL=C file="$1" line key value name known bad=0 seen_count=0
  local -A EXTERNAL_ORG_SYNC_SET=()
  EXTERNAL_ORG_SYNC_LINES=()
  if [ -L "$file" ] || ! [ -f "$file" ] || ! [ -r "$file" ]; then
    err "the External Org Sync settings file is not a readable regular file: $file"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    if [[ "$line" == *$'\r'* ]]; then
      err 'a line of the External Org Sync settings contains a carriage return'
      bad=1
      continue
    fi
    if ! [[ "$line" =~ ^([A-Z][A-Z0-9_]{0,63})=(.*)$ ]]; then
      err 'a line of the External Org Sync settings is not NAME=value'
      bad=1
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    known=0
    for name in "${EXTERNAL_ORG_SYNC_SETTING_NAMES[@]}"; do
      if [ "$name" = "$key" ]; then known=1; fi
    done
    if ((known == 0)); then
      err "unknown External Org Sync setting $key"
      bad=1
    elif [ -n "${EXTERNAL_ORG_SYNC_SET[$key]+x}" ]; then
      err "External Org Sync setting $key is given twice"
      bad=1
    else
      EXTERNAL_ORG_SYNC_SET[$key]="$value"
      seen_count=$((seen_count + 1))
    fi
  done <"$file"
  if ((seen_count == 0)) && ((bad == 0)); then
    err 'the External Org Sync settings file is empty'
    return 1
  fi
  ((bad == 0)) || return 1

  if [ -z "${EXTERNAL_ORG_SYNC_SET[EXTERNAL_ORG_SYNC_MODE]:-}" ]; then
    err 'EXTERNAL_ORG_SYNC_MODE is required and must not be empty'
    return 1
  fi

  case "${EXTERNAL_ORG_SYNC_SET[EXTERNAL_ORG_SYNC_MODE]}" in
    off | jwt) ;;
    *)
      err 'EXTERNAL_ORG_SYNC_MODE must be off or jwt'
      return 1
      ;;
  esac

  for name in "${EXTERNAL_ORG_SYNC_SETTING_NAMES[@]}"; do
    EXTERNAL_ORG_SYNC_LINES+=("$name=${EXTERNAL_ORG_SYNC_SET[$name]}")
  done
  return 0
}

external_org_sync_settings_summary() {
  local line out=''
  for line in "${EXTERNAL_ORG_SYNC_LINES[@]}"; do out+="${out:+ }${line%%=*}"; done
  printf '%s' "$out"
}

# ---------------------------------------------------------------------------------------------------------------
# Opt-in legal URL settings (#13185). Writes the allowlisted TERMS_URL and PRIVACY_URL settings
# into the host's env file via --legal-settings <file> using the same single dated backup and rollback path.
LEGAL_SETTING_NAMES=(TERMS_URL PRIVACY_URL)
LEGAL_LINES=()
LEGAL_TERMS_URL=''
LEGAL_PRIVACY_URL=''

# legal_settings_load <file>: validates the file with shell builtins only and builds LEGAL_LINES.
# Prints the names that fail, never a value. Returns 1 when anything fails.
legal_settings_load() {
  # Never traced: keep parity with all settings loaders.
  { set +x; } 2>/dev/null
  local LC_ALL=C file="$1" line key value name known bad=0 seen_count=0
  local -A LEGAL_SET=()
  LEGAL_LINES=()
  LEGAL_TERMS_URL=''
  LEGAL_PRIVACY_URL=''
  if [ -L "$file" ] || ! [ -f "$file" ] || ! [ -r "$file" ]; then
    err "the legal settings file is not a readable regular file: $file"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    if [[ "$line" == *$'\r'* ]]; then
      err 'a line of the legal settings contains a carriage return'
      bad=1
      continue
    fi
    if ! [[ "$line" =~ ^([A-Z][A-Z0-9_]{0,63})=(.*)$ ]]; then
      err 'a line of the legal settings is not NAME=value'
      bad=1
      continue
    fi
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    known=0
    for name in "${LEGAL_SETTING_NAMES[@]}"; do
      if [ "$name" = "$key" ]; then known=1; fi
    done
    if ((known == 0)); then
      err "unknown legal setting $key"
      bad=1
    elif [ -n "${LEGAL_SET[$key]+x}" ]; then
      err "legal setting $key is given twice"
      bad=1
    else
      LEGAL_SET[$key]="$value"
      seen_count=$((seen_count + 1))
    fi
  done <"$file"
  if ((seen_count == 0)) && ((bad == 0)); then
    err 'the legal settings file is empty'
    return 1
  fi
  ((bad == 0)) || return 1

  for name in "${LEGAL_SETTING_NAMES[@]}"; do
    if [ -n "${LEGAL_SET[$name]+x}" ]; then
      if [ -z "${LEGAL_SET[$name]}" ]; then
        err "$name must not be empty"
        bad=1
      elif ! auth_url_ok "${LEGAL_SET[$name]}"; then
        err "$name must be an https address of a public host name (non-localhost), with a plain path and no query, fragment or user"
        bad=1
      fi
    fi
  done
  ((bad == 0)) || return 1

  for name in "${LEGAL_SETTING_NAMES[@]}"; do
    if [ -n "${LEGAL_SET[$name]:-}" ]; then
      LEGAL_LINES+=("$name=${LEGAL_SET[$name]}")
    fi
  done
  LEGAL_TERMS_URL="${LEGAL_SET[TERMS_URL]:-}"
  LEGAL_PRIVACY_URL="${LEGAL_SET[PRIVACY_URL]:-}"
  return 0
}

legal_settings_summary() {
  local line out=''
  for line in "${LEGAL_LINES[@]}"; do out+="${out:+ }${line%%=*}"; done
  printf '%s' "$out"
}

ENV_BACKUP='' ENV_CHANGED=0 ENV_WRITING=0 ENV_TMP='' ENV_WRITTEN_DIGEST='' ENV_UNDO='' ENV_UNDO_KIND='' ENV_RECORD='' ENV_PRE_DIGEST='' ENV_CHANGE_LABEL='the identity provider settings'

# env_digest <file>: a checksum of the file's content, read from stdin so that nothing of it is an argument. It tells a rollback whether
# the env file is still what the deploy wrote.
env_digest() {
  if command -v sha256sum >/dev/null; then sha256sum <"$1" | cut -d' ' -f1; else cksum <"$1" | tr ' ' '-'; fi
}

# restore_env: puts the copy made by apply_env_settings back over the env file (into the file itself, so its owner, mode and inode stay).
# Nothing to do when this run changed nothing. Returns 1 when the copy could not be put back; its path is in the message.
restore_env() {
  [ "$ENV_CHANGED" = 1 ] || return 0
  if { cat "$ENV_BACKUP" >"$ENV_FILE" && cmp -s "$ENV_BACKUP" "$ENV_FILE"; }; then
    log "restored $ENV_FILE from $ENV_BACKUP (the file as it was before ${ENV_CHANGE_LABEL:-the identity provider settings})"
    ENV_CHANGED=0
    return 0
  fi
  err "putting $ENV_FILE back from $ENV_BACKUP failed: copy that file (mode 600) over the env file by hand"
  return 1
}

# restore_env_of <release>: a rollback from a release whose deploy replaced the env file puts the dated copy back first, so the older
# release runs with the settings it ran with. A deploy that left the file alone (or an older one) leaves no record for it. Only a file
# that is still what that deploy wrote is replaced: edits made since (a rotated password, a new setting) are never overwritten, and the
# message says so. The file as it is now is kept in ENV_UNDO until the rollback has worked, so a rollback that fails (recover) puts it back.
restore_env_of() {
  local rel='' path='' digest='' stamp kind=''
  read -r rel path digest < <(read_state env-backup) || true
  [ -n "$rel" ] && [ "$rel" = "$1" ] || return 0
  kind="$(read_state env-backup-kind)"
  case "$kind" in
    module) ENV_CHANGE_LABEL='the module settings' ;;
    meetings-ai) ENV_CHANGE_LABEL='the meetings AI settings' ;;
    mcp-oauth) ENV_CHANGE_LABEL='the MCP OAuth settings' ;;
    agent-gateway) ENV_CHANGE_LABEL='the Agent Gateway settings' ;;
    external-org-sync) ENV_CHANGE_LABEL='the External Org Sync settings' ;;
    legal) ENV_CHANGE_LABEL='the legal URL settings' ;;
    *) ENV_CHANGE_LABEL='the identity provider settings' ;;
  esac
  ENV_UNDO_KIND="$kind"
  ENV_RECORD="$rel $path $digest"
  rm -f "$(state_dir)/env-backup" "$(state_dir)/env-backup-kind"
  if ! { valid_path "$path" && [ -f "$path" ]; }; then
    err "the dated copy of the env file that release $rel replaced is gone; the env file stays as it is"
    return 0
  fi
  if [ -z "$digest" ] || [ "$(env_digest "$ENV_FILE")" != "$digest" ]; then
    err "$ENV_FILE was edited after release $rel wrote $ENV_CHANGE_LABEL, so it is left as it is (the copy from before them is $path; take what you need from it by hand)"
    return 0
  fi
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  ENV_UNDO="$(mktemp "$ENV_FILE.bak-$stamp-XXXXXX")" || {
    err "cannot keep a copy of $ENV_FILE before putting the old settings back; the env file stays as it is"
    ENV_UNDO=''
    return 0
  }
  if ! { cat "$ENV_FILE" >"$ENV_UNDO" && cmp -s "$ENV_FILE" "$ENV_UNDO"; }; then
    err "cannot keep a copy of $ENV_FILE before putting the old settings back; the env file stays as it is"
    rm -f "$ENV_UNDO"
    ENV_UNDO=''
    return 0
  fi
  ENV_BACKUP="$path"
  ENV_CHANGED=1
  restore_env || die "$EXIT_ROLLBACK_FAILED" "the env file could not be put back from $path: the instance needs an operator (the file as it was is $ENV_UNDO)"
}

# undo_env_restore: a rollback that failed goes back to the release it left, with the settings that release ran with.
undo_env_restore() {
  [ -n "$ENV_UNDO" ] || return 0
  if { cat "$ENV_UNDO" >"$ENV_FILE" && cmp -s "$ENV_UNDO" "$ENV_FILE"; }; then
    log "put $ENV_CHANGE_LABEL back in $ENV_FILE (the rollback failed)"
    (umask 077; write_state env-backup "$ENV_RECORD")
    if [ -n "$ENV_UNDO_KIND" ]; then (umask 077; write_state env-backup-kind "$ENV_UNDO_KIND"); fi
    rm -f "$ENV_UNDO"
  else
    err "the rollback failed and the env file could not be put back as it was: the settings are in $ENV_UNDO (mode 600); copy that file over $ENV_FILE"
    return 1
  fi
  ENV_UNDO='' ENV_UNDO_KIND=''
}

# prune_env_backups: the dated copies of the env file next to it (apply_env_settings) are kept for the newest KEEP_ENV_BACKUPS, and
# the one the rollback record points to. They hold the old secrets, so they do not pile up.
prune_env_backups() {
  local keep f i n=0
  local -a copies=()
  keep="$(read_state env-backup | cut -d' ' -f2)"
  for f in "$ENV_FILE".bak-[0-9]*Z-*; do
    if [ -f "$f" ]; then copies+=("$f"); fi
  done
  # The time is in the name, so the glob lists them oldest first.
  for ((i = ${#copies[@]} - 1; i >= 0; i--)); do
    n=$((n + 1))
    if ((n > KEEP_ENV_BACKUPS)) && [ "${copies[i]}" != "$keep" ]; then
      log "removing old env file copy ${copies[i]}"
      rm -f "${copies[i]}"
    fi
  done
}

# probe_get <url> [headers file]: prints the body of an answer 200 from an https address, with no redirect followed (a redirect could
# leave https or reach another host) and no other scheme.
probe_get() {
  local url="$1" headers="${2:-}" out code
  # -q first: a ~/.curlrc of the host (a proxy, a redirect setting) is not read.
  local -a args=(-q --silent --show-error --max-time 15 --proto "=https" --proto-redir "=https" --write-out '%{http_code}')
  [ -z "$headers" ] || args+=(--header "@$headers")
  out="$(curl "${args[@]}" "$url")" || return 1
  code="${out: -3}"
  [ "$code" = 200 ] || return 1
  printf '%s' "${out%???}"
}

# auth_settings_probe: before anything changes, the provider answers: its keys (a JWKS with "keys") and its Auth URL's /health with the
# publishable key. Well-formed but wrong values (the project URL without /auth/v1, a typo in the keys path) would otherwise pass every
# check, boot, and lock everyone out. The key goes to curl in a header file, not as an argument (the two addresses are public).
auth_settings_probe() {
  local headers keys_url="${AUTH_SET[AUTH_JWKS_URL]}" auth_url="${AUTH_SET[PUBLIC_AUTH_URL]}" body ok=1
  headers="$(mktemp "$(state_dir)/probe.XXXXXX")" || {
    err 'cannot make a temporary file to check the identity provider'
    return 1
  }
  printf 'apikey: %s\n' "${AUTH_SET[PUBLIC_AUTH_ANON_KEY]}" >"$headers"
  # At least one key, and one the kernel verifies with (ES256 or RS256: an EC or RSA key); a set with no key, or with shared (oct) keys only,
  # would boot and then refuse every token.
  if body="$(probe_get "$keys_url")" && [[ "$body" =~ \"keys\"[[:space:]]*:[[:space:]]*\[[[:space:]]*\{ ]] && [[ "$body" =~ \"kty\"[[:space:]]*:[[:space:]]*\"(EC|RSA)\" ]]; then log 'identity provider: AUTH_JWKS_URL answers with an ES256 or RS256 key'; else
    err 'identity provider: AUTH_JWKS_URL does not answer 200 with a JSON Web Key Set that holds an EC or RSA key (a redirect is not followed)'
    ok=0
  fi
  # GoTrue's health answer says so: the app's own page (this API's address by mistake) also answers 200 to any GET.
  if body="$(probe_get "${auth_url%/}/health" "$headers")" && [[ "$body" == *GoTrue* ]]; then log 'identity provider: PUBLIC_AUTH_URL answers /health'; else
    err 'identity provider: PUBLIC_AUTH_URL/health does not answer 200 with the Auth service (is it the Auth URL, ending /auth/v1, and the publishable key right? a redirect is not followed)'
    ok=0
  fi
  rm -f "$headers"
  ((ok))
}

# apply_env_settings <has_auth 0|1> <has_modules 0|1> <modules_list> [has_meetings_ai 0|1] [has_mcp_oauth 0|1] [has_agent_gateway 0|1] [has_external_org_sync 0|1] [has_legal 0|1]: writes AUTH_LINES,
# LUDY_MODULES=<list>, MEETINGS_AI_LINES, MCP_OAUTH_LINES, AGENT_GATEWAY_LINES, EXTERNAL_ORG_SYNC_LINES, and/or LEGAL_LINES into $ENV_FILE in one atomic pass, after keeping a single dated copy
# next to it (mode 600).
# Returns 0 (done, or the file already had exactly these settings: then no copy is made), 1 (nothing changed) or 2 (the write
# failed and the file could not be put back: the copy is kept and named).
apply_env_settings() {
  # Never traced: a `set -x` of a caller would print the values.
  { set +x; } 2>/dev/null
  local has_auth="$1" has_modules="$2" modules_list="${3:-}" has_meetings_ai="${4:-0}" has_mcp_oauth="${5:-0}" has_agent_gateway="${6:-0}" has_external_org_sync="${7:-0}" has_legal="${8:-0}"
  local line key cr='' lines stamp removed='' name found written_count=0 mod_line=0 n=0 mod_seen=0
  local -A managed=() dropped=() kept=()
  local -a gone=() written=()
  ENV_TMP="$(mktemp "$(state_dir)/env-next.XXXXXX")" || {
    err "cannot make a temporary file for $ENV_CHANGE_LABEL; the env file was not touched"
    ENV_TMP=''
    return 1
  }
  if ((has_auth)); then
    # The carried names (#4713) are managed only when the settings file gives them: otherwise the env file's own lines stay.
    for key in "${AUTH_SETTING_NAMES[@]}"; do
      if auth_is_carried "$key" && [ -z "${AUTH_SET[$key]:-}" ]; then continue; fi
      managed[$key]=1
    done
    for key in AUTH_SESSION_CHECK AUTH_UPSTREAM_URL "${AUTH_SETTING_DROPPED[@]}"; do managed[$key]=1; done
    for key in "${AUTH_SETTING_DROPPED[@]}"; do dropped[$key]=1; done
  fi
  if ((has_meetings_ai)); then
    for key in "${MEETINGS_AI_NON_SECRET_NAMES[@]}"; do
      managed[$key]=1
    done
    if [ -n "${MEETINGS_AI_SET[TRANSCRIBE_API_KEY]:-}" ]; then
      managed[TRANSCRIBE_API_KEY]=1
    fi
  fi
  if ((has_mcp_oauth)); then
    for line in "${MCP_OAUTH_LINES[@]}"; do
      managed[${line%%=*}]=1
    done
  fi
  if ((has_agent_gateway)); then
    for line in "${AGENT_GATEWAY_LINES[@]}"; do
      managed[${line%%=*}]=1
    done
  fi
  if ((has_external_org_sync)); then
    for line in "${EXTERNAL_ORG_SYNC_LINES[@]}"; do
      managed[${line%%=*}]=1
    done
  fi
  if ((has_legal)); then
    for key in "${LEGAL_SETTING_NAMES[@]}"; do
      managed[$key]=1
    done
  fi


  # Pre-scan for CRLF endings across the whole file and the last LUDY_MODULES assignment line.
  local in_quote='' skip_cont=0 opens_q='' rhs_raw=''
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    if [ "${line: -1}" = $'\r' ]; then cr=$'\r'; fi
    local clean_l="${line%$'\r'}"
    if [ -n "$in_quote" ]; then
      if deploy_dotenv_line_closes_quote "$in_quote" "$clean_l"; then in_quote=''; fi
      continue
    fi
    [[ "$clean_l" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$clean_l" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$ ]]; then
      if ((has_modules)) && [ "${BASH_REMATCH[2]}" = LUDY_MODULES ]; then
        mod_line=$n
      fi
      if deploy_dotenv_rhs_open_quote "${BASH_REMATCH[3]}"; then in_quote="$DEPLOY_OPEN_QUOTE"; fi
    fi
  done <"$ENV_FILE"
  n=0
  in_quote=''
  skip_cont=0
  {
    while IFS= read -r line || [ -n "$line" ]; do
      n=$((n + 1))
      local clean_w="${line%$'\r'}"
      if [ -n "$in_quote" ]; then
        if ((skip_cont == 0)); then
          printf '%s\n' "$line"
          written_count=$((written_count + 1))
        fi
        if deploy_dotenv_line_closes_quote "$in_quote" "$clean_w"; then
          in_quote=''
          skip_cont=0
        fi
        continue
      fi
      if [[ ! "$clean_w" =~ ^[[:space:]]*(#.*)?$ ]] && [[ "$clean_w" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$ ]]; then
        key="${BASH_REMATCH[2]}"
        rhs_raw="${BASH_REMATCH[3]}"
        opens_q=''
        if deploy_dotenv_rhs_open_quote "$rhs_raw"; then opens_q="$DEPLOY_OPEN_QUOTE"; fi
        if { ((has_auth)) || ((has_meetings_ai)) || ((has_mcp_oauth)) || ((has_agent_gateway)) || ((has_external_org_sync)) || ((has_legal)); } && [ -n "${managed[$key]:-}" ]; then
          if [ -n "${dropped[$key]:-}" ]; then gone+=("$key"); fi
          if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
          continue
        fi
        if ((has_modules)) && [ "$key" = LUDY_MODULES ]; then
          if [ "$n" = "$mod_line" ]; then
            printf 'LUDY_MODULES=%s%s\n' "$modules_list" "$cr"
            written_count=$((written_count + 1))
          fi
          if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
          continue
        fi
        if ((has_auth)) && auth_is_carried "$key" && [ -z "${managed[$key]:-}" ]; then kept[$key]=1; fi
        if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=0; fi
      fi
      printf '%s\n' "$line"
      written_count=$((written_count + 1))
    done <"$ENV_FILE"
    if ((has_modules && mod_line == 0)); then
      printf 'LUDY_MODULES=%s%s\n' "$modules_list" "$cr"
      written_count=$((written_count + 1))
    fi
    # Lines added to a file with Windows line breaks get them too.
    if ((has_auth)); then
      for line in "${AUTH_LINES[@]}"; do
        printf '%s%s\n' "$line" "$cr"
        written_count=$((written_count + 1))
      done
    fi
    if ((has_meetings_ai)); then
      for line in "${MEETINGS_AI_LINES[@]}"; do
        printf '%s%s\n' "$line" "$cr"
        written_count=$((written_count + 1))
      done
    fi
    if ((has_mcp_oauth)); then
      for line in "${MCP_OAUTH_LINES[@]}"; do
        printf '%s%s\n' "$line" "$cr"
        written_count=$((written_count + 1))
      done
    fi
    if ((has_agent_gateway)); then
      for line in "${AGENT_GATEWAY_LINES[@]}"; do
        printf '%s%s\n' "$line" "$cr"
        written_count=$((written_count + 1))
      done
    fi
    if ((has_external_org_sync)); then
      for line in "${EXTERNAL_ORG_SYNC_LINES[@]}"; do
        printf '%s%s\n' "$line" "$cr"
        written_count=$((written_count + 1))
      done
    fi
    if ((has_legal)); then
      for line in "${LEGAL_LINES[@]}"; do
        printf '%s%s\n' "$line" "$cr"
        written_count=$((written_count + 1))
      done
    fi

  } >"$ENV_TMP" || {
    err 'writing the new env file failed (is the disk full?); the env file was not touched'
    return 1
  }
  lines=$(($(wc -l <"$ENV_TMP")))
  if [ "$lines" != "$written_count" ]; then
    err 'the new env file is incomplete (is the disk full?); the env file was not touched'
    return 1
  fi

  # With builtins only: a settings line (the allowed addresses are a secret) is never an argument of another process.
  mapfile -t written <"$ENV_TMP"
  if ((has_modules)); then
    local chk_q=''
    for key in "${written[@]}"; do
      local key_c="${key%$'\r'}"
      if [ -n "$chk_q" ]; then
        if deploy_dotenv_line_closes_quote "$chk_q" "$key_c"; then chk_q=''; fi
        continue
      fi
      if [ "$key" = "LUDY_MODULES=$modules_list$cr" ]; then
        mod_seen=$((mod_seen + 1))
      elif [[ "$key_c" =~ ^[[:space:]]*(export[[:space:]]+)?LUDY_MODULES[[:space:]]*[=:] ]]; then
        err 'the new env file has an unexpected LUDY_MODULES line; the env file was not touched'
        return 1
      elif [[ ! "$key_c" =~ ^[[:space:]]*(#.*)?$ ]] && [[ "$key_c" =~ ^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*[=:](.*)$ ]]; then
        if deploy_dotenv_rhs_open_quote "${BASH_REMATCH[2]}"; then chk_q="$DEPLOY_OPEN_QUOTE"; fi
      fi
    done
    if [ "$mod_seen" != 1 ]; then
      err 'the new env file is incomplete; the env file was not touched'
      return 1
    fi
  fi
  if ((has_auth)); then
    for line in "${AUTH_LINES[@]}"; do
      found=0
      for key in "${written[@]}"; do
        if [ "$key" = "$line$cr" ]; then
          found=1
          break
        fi
      done
      if ((found == 0)); then
        err 'the new env file is incomplete; the env file was not touched'
        return 1
      fi
    done
  fi
  if ((has_meetings_ai)); then
    for line in "${MEETINGS_AI_LINES[@]}"; do
      found=0
      for key in "${written[@]}"; do
        if [ "$key" = "$line$cr" ]; then
          found=1
          break
        fi
      done
      if ((found == 0)); then
        err 'the new env file is incomplete; the env file was not touched'
        return 1
      fi
    done
  fi
  if ((has_mcp_oauth)); then
    for line in "${MCP_OAUTH_LINES[@]}"; do
      found=0
      for key in "${written[@]}"; do
        if [ "$key" = "$line$cr" ]; then
          found=1
          break
        fi
      done
      if ((found == 0)); then
        err 'the new env file is incomplete; the env file was not touched'
        return 1
      fi
    done
  fi
  if ((has_agent_gateway)); then
    for line in "${AGENT_GATEWAY_LINES[@]}"; do
      found=0
      for key in "${written[@]}"; do
        if [ "$key" = "$line$cr" ]; then
          found=1
          break
        fi
      done
      if ((found == 0)); then
        err 'the new env file is incomplete; the env file was not touched'
        return 1
      fi
    done
  fi
  if ((has_external_org_sync)); then
    for line in "${EXTERNAL_ORG_SYNC_LINES[@]}"; do
      found=0
      for key in "${written[@]}"; do
        if [ "$key" = "$line$cr" ]; then
          found=1
          break
        fi
      done
      if ((found == 0)); then
        err 'the new env file is incomplete; the env file was not touched'
        return 1
      fi
    done
  fi
  if ((has_legal)); then
    for line in "${LEGAL_LINES[@]}"; do
      found=0
      for key in "${written[@]}"; do
        if [ "$key" = "$line$cr" ]; then
          found=1
          break
        fi
      done
      if ((found == 0)); then
        err 'the new env file is incomplete; the env file was not touched'
        return 1
      fi
    done
  fi
  if cmp -s "$ENV_TMP" "$ENV_FILE"; then
    if ((has_auth)); then log "identity provider settings already in $ENV_FILE: nothing to write"; fi
    if ((has_modules)); then log "module settings already in $ENV_FILE: nothing to write"; fi
    if ((has_meetings_ai)); then log "meetings AI settings already in $ENV_FILE: nothing to write"; fi
    if ((has_mcp_oauth)); then log "MCP OAuth settings already in $ENV_FILE: nothing to write"; fi
    if ((has_agent_gateway)); then log "Agent Gateway settings already in $ENV_FILE: nothing to write"; fi
    if ((has_external_org_sync)); then log "External Org Sync settings already in $ENV_FILE: nothing to write"; fi
    if ((has_legal)); then log "legal URL settings already in $ENV_FILE: nothing to write"; fi
    rm -f "$ENV_TMP"
    ENV_TMP=''
    return 0
  fi

  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  ENV_PRE_DIGEST="$(env_digest "$ENV_FILE")"
  ENV_BACKUP="$(mktemp "$ENV_FILE.bak-$stamp-XXXXXX")" || {
    err "cannot keep a dated copy of $ENV_FILE next to it (mode 600); the env file was not touched"
    ENV_BACKUP=''
    return 1
  }
  if ! { cat "$ENV_FILE" >"$ENV_BACKUP" && cmp -s "$ENV_FILE" "$ENV_BACKUP"; }; then
    err "cannot keep a dated copy of $ENV_FILE next to it; the env file was not touched"
    rm -f "$ENV_BACKUP"
    ENV_BACKUP=''
    return 1
  fi
  # Into the file itself, not a rename: the owner, the mode and the inode of the env file stay. A write that fails or is cut off
  # is put back from the copy; if that fails too, the copy is kept and named.
  ENV_WRITING=1
  if ! { cat "$ENV_TMP" >"$ENV_FILE" && cmp -s "$ENV_TMP" "$ENV_FILE"; }; then
    ENV_CHANGED=1
    if restore_env; then
      ENV_WRITING=0
      err "writing $ENV_CHANGE_LABEL into $ENV_FILE failed; the file was put back as it was"
      return 1
    fi

    ENV_WRITING=0
    ENV_CHANGED=0
    return 2
  fi
  ENV_WRITING=0
  ENV_CHANGED=1
  ENV_WRITTEN_DIGEST="$(env_digest "$ENV_FILE")"
  rm -f "$ENV_TMP"
  ENV_TMP=''
  if ((has_auth)); then
    # Names only, never a value.
    for name in "${gone[@]+"${gone[@]}"}"; do
      case " $removed " in *" $name "*) ;; *) removed+="${removed:+ }$name" ;; esac
    done
    local kept_names='' carried
    for carried in "${AUTH_SETTING_CARRIED[@]}"; do
      if [ -n "${kept[$carried]:-}" ]; then kept_names+="${kept_names:+ }$carried"; fi
    done
    log "identity provider settings written to $ENV_FILE; set: $(auth_set_names); removed: ${removed:-none}${kept_names:+; kept as they were: $kept_names}; the previous file is $ENV_BACKUP (mode 600)"
  fi
  if ((has_modules)); then
    log "module settings written to $ENV_FILE: LUDY_MODULES=$modules_list; the previous file is $ENV_BACKUP (mode 600)"
  fi
  if ((has_meetings_ai)); then
    log "meetings AI settings written to $ENV_FILE; set: $(meetings_ai_set_names); the previous file is $ENV_BACKUP (mode 600)"
  fi
  if ((has_mcp_oauth)); then
    log "MCP OAuth settings written to $ENV_FILE; set: $(mcp_oauth_settings_summary); the previous file is $ENV_BACKUP (mode 600)"
  fi
  if ((has_agent_gateway)); then
    log "Agent Gateway settings written to $ENV_FILE; set: $(agent_gateway_settings_summary); the previous file is $ENV_BACKUP (mode 600)"
  fi
  if ((has_external_org_sync)); then
    log "External Org Sync settings written to $ENV_FILE; set: $(external_org_sync_settings_summary); the previous file is $ENV_BACKUP (mode 600)"
  fi
  if ((has_legal)); then
    log "legal URL settings written to $ENV_FILE; set: $(legal_settings_summary); the previous file is $ENV_BACKUP (mode 600)"
  fi
}

# Installs this script on the host for manual rollbacks (when it is not already that copy).
install_self() {
  local self target
  self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
  target="$(state_dir)/deploy.sh"
  [ "$self" != "$target" ] || return 0
  if ! { cp -f "$self" "$target.tmp" && chmod 0755 "$target.tmp" && mv -f "$target.tmp" "$target"; }; then
    err "could not install $target; a manual rollback needs a copy of this script"
  fi
}

prune_releases() {
  local current previous keep=0 d name
  current="$(read_state current)"
  previous="$(read_state previous)"
  # Newest first, by the time each release was staged (recorded in its release.env).
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    name="$(basename "$d")"
    keep=$((keep + 1))
    if ((keep > KEEP_RELEASES)) && [ "$name" != "$current" ] && [ "$name" != "$previous" ]; then
      log "removing old release $name"
      rm -rf "$d"
    fi

  done < <(for d in "$DEPLOY_DIR"/releases/*/; do if [ -f "$d/release.env" ]; then printf '%s %s\n' "$(sed -n 's/^STAGED_AT=//p' "$d/release.env")" "${d%/}"; fi; done | sort -r | cut -d' ' -f2-)
}

# Prunes truly dangling images (<none>:<none>@<none>) and unreferenced images from the repositories
# deployed in this $DEPLOY_DIR after a healthy deploy (#10568).
# Strictly preserves every image referenced by any existing container or any retained release.env
# so active containers and offline/credential-free rollbacks keep working. Never calls
# `docker image prune` (which treats unused digest-pinned images without RepoTags as dangling),
# never touches Docker volumes, networks, or containers, and never fails an already-healthy release.
prune_images() {
  local -A protected_ids=()
  local -A protected_refs=()
  local -A seen_refs=()
  local -A managed_repos=()
  local -A removed_targets=()
  local rel_env line ref repo_part last_seg digest_part img_id inspect_out ps_out images_out
  local id repo tag digest target
  local pruned=0 err_out=''

  # (a) Collect all image references and managed repositories from retained release.env files
  # (IMAGE=, EXTRACT_IMAGE=, MEDIA_IMAGE=, and any other *_IMAGE= fields).
  for rel_env in "$DEPLOY_DIR"/releases/*/release.env; do
    [ -f "$rel_env" ] || continue
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line%$'\r'}"
      if [[ "$line" =~ ^([A-Za-z0-9_]*_)?IMAGE=(.+)$ ]]; then
        ref="${BASH_REMATCH[2]}"
        [ -n "$ref" ] || continue
        seen_refs["$ref"]=1
        protected_refs["$ref"]=1
        repo_part="${ref%%@*}"
        last_seg="${repo_part##*/}"
        if [[ "$last_seg" == *:* ]]; then
          repo_part="${repo_part%:*}"
        fi
        if [ -n "$repo_part" ]; then
          managed_repos["$repo_part"]=1
          if [[ "$ref" == *@* ]]; then
            digest_part="${ref#*@}"
            protected_refs["${repo_part}@${digest_part}"]=1
          fi
        fi
      fi
    done <"$rel_env"
  done

  # (b) Collect all image references from existing containers (running, paused, restarting, stopped).
  # If listing containers fails, abort pruning rather than risking an incomplete protected set.
  if ! ps_out="$(docker ps -a --format '{{.Image}}' 2>/dev/null)"; then
    log 'WARNING: image prune skipped (could not list containers)'
    return 0
  fi
  while IFS= read -r ref; do
    ref="${ref%$'\r'}"
    [ -n "$ref" ] || continue
    seen_refs["$ref"]=1
    protected_refs["$ref"]=1
    if [[ "$ref" == sha256:* ]]; then
      protected_ids["$ref"]=1
    elif [[ "$ref" == *@* ]]; then
      repo_part="${ref%%@*}"
      last_seg="${repo_part##*/}"
      if [[ "$last_seg" == *:* ]]; then
        repo_part="${repo_part%:*}"
      fi
      if [ -n "$repo_part" ]; then
        protected_refs["${repo_part}@${ref#*@}"]=1
      fi
    fi
  done <<<"$ps_out"

  # Resolve every protected reference to its canonical image ID so active and rollback digests are never removed.
  # A daemon error (anything other than "No such image" / "No such object") aborts pruning safely.
  if ((${#seen_refs[@]} > 0)); then
    for ref in "${!seen_refs[@]}"; do
      if inspect_out="$(docker image inspect --format '{{.Id}}' -- "$ref" 2>&1)"; then
        img_id="${inspect_out%%$'\n'*}"
        img_id="${img_id%$'\r'}"
        if [ -n "$img_id" ]; then
          protected_ids["$img_id"]=1
        fi
      else
        case "$inspect_out" in
          *'No such image'* | *'No such object'*) ;;
          *)
            log "WARNING: image prune skipped (could not inspect protected image $ref: ${inspect_out%%$'\n'*})"
            return 0
            ;;
        esac
      fi
    done
  fi

  # List local images and remove only:
  # 1. Unreferenced images belonging to repositories deployed by this $DEPLOY_DIR, and
  # 2. Truly dangling images (<none> repository, <none> tag, <none> digest) not in protected_ids.
  if ! images_out="$(docker images --no-trunc --digests --format '{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Digest}}' 2>/dev/null)"; then
    log 'WARNING: image prune skipped (could not list local images)'
    return 0
  fi

  while IFS='|' read -r id repo tag digest; do
    digest="${digest%$'\r'}"
    [ -n "$id" ] || continue

    if [ -n "${protected_ids["$id"]+x}" ]; then continue; fi

    if [ "$repo" = '<none>' ] && [ "$tag" = '<none>' ] && [ "$digest" = '<none>' ]; then
      target="$id"
    else
      if [ -z "${managed_repos["$repo"]+x}" ]; then continue; fi
      if [ -n "$digest" ] && [ "$digest" != '<none>' ] && [ -n "${protected_refs["${repo}@${digest}"]+x}" ]; then
        continue
      fi
      if [ -n "$tag" ] && [ "$tag" != '<none>' ] && [ -n "${protected_refs["${repo}:${tag}"]+x}" ]; then
        continue
      fi
      if [ -n "$tag" ] && [ "$tag" != '<none>' ]; then
        target="${repo}:${tag}"
      elif [ -n "$digest" ] && [ "$digest" != '<none>' ]; then
        target="${repo}@${digest}"
      else
        target="$id"
      fi
    fi

    if [ -n "${removed_targets["$target"]+x}" ]; then continue; fi
    removed_targets["$target"]=1

    if err_out="$(docker rmi -- "$target" 2>&1)"; then
      pruned=$((pruned + 1))
    else
      case "$err_out" in
        *'being used'* | *'is in use'* | *'No such image'*) ;;
        *) log "WARNING: could not remove old image $target: ${err_out%%$'\n'*}" ;;
      esac
    fi
  done <<<"$images_out"

  log "pruned $pruned old image(s)"
  return 0
}

# recover <release> <what> <failed release> [mode=services] [failed_proj] [failed_db] [prev_db]:
# rolls back safely after a failed deploy or rollback (restarting old db when mode=after_db_fail and verifying
# storage continuity when mode=services). Exit 1 when serving again, 3 when rollback is unsafe or fails.
RECOVER_FAILED_CONFIG=''
recover() {
  local target="$1" what="$2" failed="$3" mode="${4:-services}" failed_proj="${5:-}" failed_db="${6:-}" prev_db="${7:-}" prev_pgdata="${8:-}"
  local failed_cfg="${RECOVER_FAILED_CONFIG:-}"
  RECOVER_FAILED_CONFIG=''
  if [ -z "$failed_cfg" ] && [ "$mode" = services ]; then
    failed_cfg="$(dc config 2>/dev/null || true)"
  fi
  # The settings of this deploy go out first, so the older release runs with the env file it ran with.
  if ! restore_env; then
    record "$what failed, and so did putting the env file back"
    die "$EXIT_ROLLBACK_FAILED" "$what failed and the env file could not be put back: the instance needs an operator"
  fi
  SMOKE_EXPECT_AUTH_URL=''
  SMOKE_EXPECT_MODULES=''
  SMOKE_EXPECT_TERMS_URL=''
  SMOKE_EXPECT_PRIVACY_URL=''
  if ! undo_env_restore; then
    record "$what failed, and so did putting the env file back"
    die "$EXIT_ROLLBACK_FAILED" "$what failed and the env file could not be put back: the instance needs an operator"
  fi
  if [ -z "$target" ]; then
    record "$what failed, nothing to roll back to"
    die "$EXIT_FAILED" "$what failed and there is no earlier release to roll back to; the failed release is left as it is"
  fi

  local rec_config='' rec_proj='' rec_db='' target_img=''
  if [ "$mode" = after_db_fail ]; then
    if [ -n "$failed_db" ]; then
      local allowed_failed_db_proj='' failed_free_rc=0
      if [ -n "$COMPOSE_PROJECT_OVERRIDE" ] && [ "$COMPOSE_PROJECT_OVERRIDE" = "$failed_proj" ] && [ -n "$prev_db" ] && [ "$prev_db" = "$failed_db" ]; then
        allowed_failed_db_proj="$COMPOSE_PROJECT_OVERRIDE"
      fi
      check_storage_free "$failed_db" "$allowed_failed_db_proj" || failed_free_rc=$?
      if ((failed_free_rc == 1)); then
        record "$what failed, automatic rollback to $target refused: failed db storage $(mount_label "$failed_db") still held"
        die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused because failed database storage $(mount_label "$failed_db") is still mounted by a running, paused, or restarting container: the instance needs an operator"
      elif ((failed_free_rc != 0)); then
        record "$what failed, automatic rollback to $target refused: cannot inspect containers for $(mount_label "$failed_db")"
        die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused because container storage for $(mount_label "$failed_db") could not be verified: the instance needs an operator"
      fi
    fi
    log "rolling back to $target (restarting previous database)"
    snapshot_pre_activate "$failed" || {
      record "$what failed, rollback to $target FAILED (snapshot)"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and pre-recovery snapshot failed: the instance needs an operator"
    }
    activate "$target"
    if ! rec_config="$(dc config 2>/dev/null)"; then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: compose config"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback compose config for $target could not be loaded: the instance needs an operator"
    fi
    rec_proj="$COMPOSE_PROJECT_OVERRIDE"
    if [ -z "$rec_proj" ]; then
      rec_proj="$(compose_project_from_yaml "$rec_config" 2>/dev/null || true)"
    fi
    local rec_own_rc=0 rec_db_free_rc=0
    check_project_ownership "${rec_proj:-ludy}" || rec_own_rc=$?
    if ((rec_own_rc != 0)); then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: project ownership (${rec_proj:-ludy})"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused due to project ownership check on '${rec_proj:-ludy}': the instance needs an operator"
    fi
    rec_db="$(compose_target_mount "$rec_config" "${rec_proj:-ludy}" /var/lib/postgresql/data 'db')"
    if ! check_target_storage_layout "$rec_config" "${rec_proj:-ludy}" "$rec_db" 1; then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: $STORAGE_LAYOUT_SUMMARY"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused ($STORAGE_LAYOUT_ERR): the instance needs an operator"
    fi
    if [ -z "$prev_db" ] || [ -z "$rec_db" ] || [ "$rec_db" != "$prev_db" ] || [ "$VALIDATED_PGDATA_SUB" != "$prev_pgdata" ]; then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: previous db storage/PGDATA mismatch (${rec_db:+$(mount_label "$rec_db")}${rec_db:-none} vs ${prev_db:+$(mount_label "$prev_db")}${prev_db:-none})"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused because rollback database storage (${rec_db:+$(mount_label "$rec_db")}${rec_db:-none}, PGDATA /var/lib/postgresql/data${VALIDATED_PGDATA_SUB:+/$VALIDATED_PGDATA_SUB}) does not match pre-deploy database storage (${prev_db:+$(mount_label "$prev_db")}${prev_db:-none}, PGDATA /var/lib/postgresql/data${prev_pgdata:+/$prev_pgdata}): the instance needs an operator"
    fi
    if [ -n "$rec_db" ]; then
      check_storage_free "$rec_db" "${rec_proj:-ludy}" || rec_db_free_rc=$?
      if ((rec_db_free_rc != 0)); then
        restore_pre_activate "$failed" || true
        record "$what failed, automatic rollback to $target refused: previous db storage $(mount_label "$rec_db") unavailable"
        die "$EXIT_ROLLBACK_FAILED" "$what failed and previous database storage $(mount_label "$rec_db") could not be verified free for $target: the instance needs an operator"
      fi
    fi
    clear_pre_activate_snap
    log "starting previous database for $target"
    if ! up db; then
      record "$what failed, rollback to $target FAILED (database)"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and starting the previous database for $target failed too: the instance needs an operator"
    fi
  else
    local cur_p="${failed_proj:-${COMPOSE_PROJECT_OVERRIDE:-}}" cur_pgdata_sub='' cur_pg_rc=0
    local cur_db_specs='' cur_files_specs='' cur_keys_specs='' cur_archive_specs='' cfg_specs=''
    if [ -z "$cur_p" ] && [ -n "$failed_cfg" ]; then
      cur_p="$(compose_project_from_yaml "$failed_cfg" 2>/dev/null || true)"
    fi
    if ! detect_prev_container_mounts "$cur_p"; then
      record "$what failed, automatic rollback to $target refused: container mount inspection"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and active container mounts could not be inspected before rolling back to $target: the instance needs an operator"
    fi
    if [ -n "$PREV_CTR_NESTED_DB" ]; then
      record "$what failed, automatic rollback to $target refused: nested db mount ($PREV_CTR_NESTED_DB)"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and container has unsupported nested mount at $PREV_CTR_NESTED_DB before rolling back to $target: the instance needs an operator"
    fi
    if ((PREV_CTR_PGDATA_SET)); then
      case "$PREV_CTR_PGDATA" in
        __invalid__:*)
          record "$what failed, automatic rollback to $target refused: invalid container PGDATA"
          die "$EXIT_ROLLBACK_FAILED" "$what failed and running container sets unsupported PGDATA before rolling back to $target: the instance needs an operator"
          ;;
      esac
      cur_pgdata_sub="$PREV_CTR_PGDATA"
    elif [ -n "$failed_cfg" ]; then
      cur_pgdata_sub="$(compose_service_pgdata_subpath "$failed_cfg" db 0)" || cur_pg_rc=$?
      if ((cur_pg_rc != 0)); then
        record "$what failed, automatic rollback to $target refused: cannot verify PGDATA"
        die "$EXIT_ROLLBACK_FAILED" "$what failed and active PGDATA could not be verified before rolling back to $target: the instance needs an operator"
      fi
    fi
    cur_db_specs="$PREV_CTR_DB"
    cur_files_specs="$PREV_CTR_FILES"
    cur_keys_specs="$PREV_CTR_KEYS"
    cur_archive_specs="$PREV_CTR_ARCHIVE"
    if [ -n "$failed_cfg" ]; then
      cfg_specs="$(compose_active_target_mounts "$failed_cfg" "${cur_p:-ludy}" /var/lib/postgresql/data 'db')"
      cur_db_specs="$(append_unique_lines "$cur_db_specs" "$cfg_specs")"
      cfg_specs="$(compose_active_target_mounts "$failed_cfg" "${cur_p:-ludy}" /data/files 'ludy crove api worker')"
      cur_files_specs="$(append_unique_lines "$cur_files_specs" "$cfg_specs")"
      cfg_specs="$(compose_active_target_mounts "$failed_cfg" "${cur_p:-ludy}" /data/keys 'ludy crove api worker')"
      cur_keys_specs="$(append_unique_lines "$cur_keys_specs" "$cfg_specs")"
      cfg_specs="$(compose_active_target_mounts "$failed_cfg" "${cur_p:-ludy}" /data/archive 'ludy crove api worker')"
      cur_archive_specs="$(append_unique_lines "$cur_archive_specs" "$cfg_specs")"
    fi

    log "rolling back to $target"
    snapshot_pre_activate "$failed" || {
      record "$what failed, rollback to $target FAILED (snapshot)"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and pre-recovery snapshot failed: the instance needs an operator"
    }
    activate "$target"
    if ! rec_config="$(dc config 2>/dev/null)"; then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: compose config"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback compose config for $target could not be loaded: the instance needs an operator"
    fi
    rec_proj="$COMPOSE_PROJECT_OVERRIDE"
    if [ -z "$rec_proj" ]; then
      rec_proj="$(compose_project_from_yaml "$rec_config" 2>/dev/null || true)"
    fi
    local rec_own_rc=0
    check_project_ownership "${rec_proj:-ludy}" || rec_own_rc=$?
    if ((rec_own_rc != 0)); then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: project ownership (${rec_proj:-ludy})"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused due to project ownership check on '${rec_proj:-ludy}': the instance needs an operator"
    fi
    target_img="$(release_field "$target" IMAGE)"
    if ! check_rollback_storage_continuity "$rec_config" "${rec_proj:-ludy}" "$target_img" "$target" \
      "$cur_db_specs" "$cur_pgdata_sub" "$cur_files_specs" "$cur_keys_specs" "$cur_archive_specs"; then
      restore_pre_activate "$failed" || true
      record "$what failed, automatic rollback to $target refused: $ROLLBACK_STORAGE_SUMMARY"
      die "$EXIT_ROLLBACK_FAILED" "$what failed and automatic rollback to $target was refused ($ROLLBACK_STORAGE_ERR): the instance needs an operator"
    fi
    clear_pre_activate_snap
  fi

  ROLLING_RECOVERY=1
  if roll_services "$(direction_to "$target" "$failed")"; then
    ROLLING_RECOVERY=0
    if [ -n "$COMPOSE_PROJECT_OVERRIDE" ]; then write_state project "$COMPOSE_PROJECT_OVERRIDE"; fi
    record "$what failed, rolled back to $target"
    die "$EXIT_FAILED" "$what failed; rolled back to $target, which serves again"
  fi
  ROLLING_RECOVERY=0
  record "$what failed, rollback to $target FAILED"
  die "$EXIT_ROLLBACK_FAILED" "$what failed and the rollback to $target failed too: the instance needs an operator"
}

# Reverts a just-written .env change and reactivates $current when post-write Compose or storage validation fails (#3972).
abort_post_env_change() {
  local name="$1" current="$2" active_proj="$3" summary="$4" msg="$5"
  if ! restore_env; then
    if [ -n "$current" ]; then activate "$current"; fi
    if [ -n "$active_proj" ]; then write_state project "$active_proj"; fi
    record "deploy $name failed: $summary, and the env file could not be put back"
    die "$EXIT_ROLLBACK_FAILED" "$msg and the env file could not be put back: the instance needs an operator"
  fi
  if [ -n "$current" ]; then activate "$current"; fi
  if [ -n "$active_proj" ]; then write_state project "$active_proj"; fi
  record "deploy $name failed: $summary"
  die "$EXIT_FAILED" "$msg; the env file was put back and nothing running was changed"
}

# Options both deploy and rollback take. Sets OPT_SHIFT to the number of arguments used (0: not one of these).
REGISTRY='' REGISTRY_USER='' REGISTRY_PASSWORD='' READ_PASSWORD=0 OPT_SHIFT=0
common_option() {
  OPT_SHIFT=2
  case "$1" in
    --dir) DEPLOY_DIR="${2:-}"; DIR_FROM_CLI=1 ;;
    --env-file) ENV_FILE="${2:-}"; ENV_FROM_CLI=1 ;;
    --registry) REGISTRY="${2:-}" ;;
    --registry-user) REGISTRY_USER="${2:-}" ;;
    --registry-password-stdin) READ_PASSWORD=1 OPT_SHIFT=1 ;;
    *) OPT_SHIFT=0 ;;
  esac
}

# Reads the registry password from stdin (one line) when asked to; never from an argument or the environment.
read_registry_password() {
  ((READ_PASSWORD)) || return 0
  [[ "$REGISTRY" =~ ^[a-z0-9.-]+(:[0-9]+)?$ ]] || die "$EXIT_USAGE" "--registry must be a host name: '$REGISTRY'"
  [[ "$REGISTRY_USER" =~ ^[A-Za-z0-9._-]+(\[bot\])?$ ]] || die "$EXIT_USAGE" "--registry-user is required with --registry-password-stdin"
  IFS= read -r REGISTRY_PASSWORD || true
  [ -n "$REGISTRY_PASSWORD" ] || die "$EXIT_USAGE" 'no registry password on stdin'
}

do_deploy() {
  local release="" image="" extract="" media="" compose="" build="" build_given=0 auth_settings="" modules_list="" modules_given=0 meetings_ai_settings="" meetings_ai_given=0 mcp_oauth_settings="" mcp_oauth_given=0 agent_gateway_settings="" agent_gateway_given=0 external_org_sync_settings="" external_org_sync_given=0 legal_settings="" legal_given=0
  while (($# > 0)); do
    case "$1" in
      --release) release="${2:-}"; shift 2 ;;
      --image) image="${2:-}"; shift 2 ;;
      --extract-image) extract="${2:-}"; shift 2 ;;
      --media-image) media="${2:-}"; shift 2 ;;
      --compose) compose="${2:-}"; shift 2 ;;
      --build) build="${2:-}"; build_given=1; shift 2 ;;
      --auth-settings) auth_settings="${2:-}"; shift 2 ;;
      --meetings-ai-settings)
        (($# >= 2)) || die "$EXIT_USAGE" '--meetings-ai-settings requires a file path'
        meetings_ai_settings="$2"
        meetings_ai_given=1
        shift 2
        ;;
      --mcp-oauth-settings)
        (($# >= 2)) || die "$EXIT_USAGE" '--mcp-oauth-settings requires a file path'
        mcp_oauth_settings="$2"
        mcp_oauth_given=1
        shift 2
        ;;
      --agent-gateway-settings)
        (($# >= 2)) || die "$EXIT_USAGE" '--agent-gateway-settings requires a file path'
        agent_gateway_settings="$2"
        agent_gateway_given=1
        shift 2
        ;;
      --external-org-sync-settings)
        (($# >= 2)) || die "$EXIT_USAGE" '--external-org-sync-settings requires a file path'
        external_org_sync_settings="$2"
        external_org_sync_given=1
        shift 2
        ;;
      --legal-settings)
        (($# >= 2)) || die "$EXIT_USAGE" '--legal-settings requires a file path'
        legal_settings="$2"
        legal_given=1
        shift 2
        ;;
      --modules)
        (($# >= 2)) || die "$EXIT_USAGE" '--modules requires a comma-separated module list'
        modules_list="$2"
        modules_given=1
        shift 2
        ;;
      *)
        common_option "$@"
        ((OPT_SHIFT > 0)) || die "$EXIT_USAGE" "unknown option $1"
        shift "$OPT_SHIFT"
        ;;
    esac
  done
  valid_release "$release" || die "$EXIT_USAGE" "--release must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}: '$release'"
  valid_image "$image" || die "$EXIT_USAGE" "--image must be pinned by digest (name@sha256:...): '$image'"
  valid_image "$extract" || die "$EXIT_USAGE" "--extract-image must be pinned by digest (name@sha256:...): '$extract'"
  valid_image "$media" || die "$EXIT_USAGE" "--media-image must be pinned by digest (name@sha256:...): '$media'"
  [ -f "$compose" ] || die "$EXIT_USAGE" "--compose file not found: '$compose'"
  check_release_compose_services "$compose"
  ((build_given == 0)) || valid_build "$build" || die "$EXIT_USAGE" "--build must match [A-Za-z0-9._-]{1,64}: '$build'"
  if ((modules_given)); then
    modules_validate "$modules_list" || die "$EXIT_USAGE" '--modules is not valid (see above); nothing was changed'
  fi
  # The identity provider settings are checked before anything is pulled or changed (#2704): a bad value stops the deploy here.
  if [ -n "$auth_settings" ]; then
    valid_path "$auth_settings" || die "$EXIT_USAGE" "--auth-settings must be an absolute path without spaces: '$auth_settings'"
    # Never the env file or the compose file by mistake (it would be read as settings, and removed below).
    if [ "$auth_settings" -ef "${ENV_FILE:-$DEPLOY_DIR/.env}" ] || [ "$auth_settings" -ef "$compose" ]; then
      die "$EXIT_USAGE" '--auth-settings is the settings file the workflow uploads, not the env file or the compose file; nothing was changed'
    fi
    # The file the workflow uploaded (in its private incoming directory) is read once and removed whatever the outcome: the secret in it
    # need not stay on the host. Any other file named here is read and left alone.
    # (Only <dir>/.deploy/incoming/<run>/auth-settings.env, as a regular file that is not a link, with no `..` in the run's name.)
    local incoming=0 under="${auth_settings#"$DEPLOY_DIR"/.deploy/incoming/}"
    if [ "$under" != "$auth_settings" ] && [[ "$under" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/auth-settings\.env$ ]] && [ -f "$auth_settings" ] && [ ! -L "$auth_settings" ]; then incoming=1; fi
    if ! auth_settings_load "$auth_settings"; then
      if ((incoming)); then rm -f "$auth_settings"; fi
      die "$EXIT_USAGE" 'the identity provider settings are not valid (see above); nothing was changed'
    fi
    if ((incoming)); then rm -f "$auth_settings"; fi
    # The OAuth App settings as the env file would hold them (#4713), the carried ones included: refused before anything is pulled.
    auth_oauth_check || die "$EXIT_USAGE" 'the identity provider settings do not fit the env file (see above); nothing was changed'
  fi
  # The meetings AI settings are checked before anything is pulled or changed (#7037): a bad value stops the deploy here.
  if ((meetings_ai_given)); then
    valid_path "$meetings_ai_settings" || die "$EXIT_USAGE" "--meetings-ai-settings must be an absolute path without spaces: '$meetings_ai_settings'"
    case "/$meetings_ai_settings/" in
      */../*) die "$EXIT_USAGE" "--meetings-ai-settings must not contain '..': '$meetings_ai_settings'" ;;
    esac
    if [ "$meetings_ai_settings" -ef "${ENV_FILE:-$DEPLOY_DIR/.env}" ] || [ "$meetings_ai_settings" -ef "$compose" ]; then
      die "$EXIT_USAGE" '--meetings-ai-settings is the settings file the workflow uploads, not the env file or the compose file; nothing was changed'
    fi
    local meetings_incoming=0 meetings_under="${meetings_ai_settings#"$DEPLOY_DIR"/.deploy/incoming/}"
    if [ "$meetings_under" != "$meetings_ai_settings" ] && [[ "$meetings_under" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/meetings-ai-settings\.env$ ]] && [[ "$meetings_under" != *..* ]] && [ -f "$meetings_ai_settings" ] && [ ! -L "$meetings_ai_settings" ]; then meetings_incoming=1; fi
    if ! meetings_ai_settings_load "$meetings_ai_settings"; then
      if ((meetings_incoming)); then rm -f "$meetings_ai_settings"; fi
      die "$EXIT_USAGE" 'the meetings AI settings are not valid (see above); nothing was changed'
    fi
    if ((meetings_incoming)); then rm -f "$meetings_ai_settings"; fi
  fi
  if ((mcp_oauth_given)); then
    valid_path "$mcp_oauth_settings" || die "$EXIT_USAGE" "--mcp-oauth-settings must be an absolute path without spaces: '$mcp_oauth_settings'"
    case "/$mcp_oauth_settings/" in
      */../*) die "$EXIT_USAGE" "--mcp-oauth-settings must not contain '..': '$mcp_oauth_settings'" ;;
    esac
    if [ "$mcp_oauth_settings" -ef "${ENV_FILE:-$DEPLOY_DIR/.env}" ] || [ "$mcp_oauth_settings" -ef "$compose" ]; then
      die "$EXIT_USAGE" "--mcp-oauth-settings is the settings file the workflow uploads, not the env file or the compose file; nothing was changed"
    fi
    local mcp_incoming=0 mcp_under="${mcp_oauth_settings#"$DEPLOY_DIR"/.deploy/incoming/}"
    if [ "$mcp_under" != "$mcp_oauth_settings" ] && [[ "$mcp_under" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/mcp-oauth-settings\.env$ ]] && [[ "$mcp_under" != *..* ]] && [ -f "$mcp_oauth_settings" ] && [ ! -L "$mcp_oauth_settings" ]; then mcp_incoming=1; fi
    if ! mcp_oauth_settings_load "$mcp_oauth_settings"; then
      if ((mcp_incoming)); then rm -f "$mcp_oauth_settings"; fi
      die "$EXIT_USAGE" "the MCP OAuth settings are not valid (see above); nothing was changed"
    fi
    if ((mcp_incoming)); then rm -f "$mcp_oauth_settings"; fi
  fi
  if ((agent_gateway_given)); then
    valid_path "$agent_gateway_settings" || die "$EXIT_USAGE" "--agent-gateway-settings must be an absolute path without spaces: '$agent_gateway_settings'"
    case "/$agent_gateway_settings/" in
      */../*) die "$EXIT_USAGE" "--agent-gateway-settings must not contain '..': '$agent_gateway_settings'" ;;
    esac
    if [ "$agent_gateway_settings" -ef "${ENV_FILE:-$DEPLOY_DIR/.env}" ] || [ "$agent_gateway_settings" -ef "$compose" ]; then
      die "$EXIT_USAGE" '--agent-gateway-settings is the settings file the workflow uploads, not the env file or the compose file; nothing was changed'
    fi
    local ag_incoming=0 ag_under="${agent_gateway_settings#"$DEPLOY_DIR"/.deploy/incoming/}"
    if [ "$ag_under" != "$agent_gateway_settings" ] && [[ "$ag_under" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/agent-gateway\.env$ ]] && [[ "$ag_under" != *..* ]] && [ -f "$agent_gateway_settings" ] && [ ! -L "$agent_gateway_settings" ]; then ag_incoming=1; fi
    if ! agent_gateway_settings_load "$agent_gateway_settings"; then
      if ((ag_incoming)); then rm -f "$agent_gateway_settings"; fi
      die "$EXIT_USAGE" 'the Agent Gateway settings are not valid (see above); nothing was changed'
    fi
    if ((ag_incoming)); then rm -f "$agent_gateway_settings"; fi
  fi
  if ((external_org_sync_given)); then
    valid_path "$external_org_sync_settings" || die "$EXIT_USAGE" "--external-org-sync-settings must be an absolute path without spaces: '$external_org_sync_settings'"
    case "/$external_org_sync_settings/" in
      */../*) die "$EXIT_USAGE" "--external-org-sync-settings must not contain '..': '$external_org_sync_settings'" ;;
    esac
    if [ "$external_org_sync_settings" -ef "${ENV_FILE:-$DEPLOY_DIR/.env}" ] || [ "$external_org_sync_settings" -ef "$compose" ]; then
      die "$EXIT_USAGE" '--external-org-sync-settings is the settings file the workflow uploads, not the env file or the compose file; nothing was changed'
    fi
    local eos_incoming=0 eos_under="${external_org_sync_settings#"$DEPLOY_DIR"/.deploy/incoming/}"
    if [ "$eos_under" != "$external_org_sync_settings" ] && [[ "$eos_under" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/external-org-sync\.env$ ]] && [[ "$eos_under" != *..* ]] && [ -f "$external_org_sync_settings" ] && [ ! -L "$external_org_sync_settings" ]; then eos_incoming=1; fi
    if ! external_org_sync_settings_load "$external_org_sync_settings"; then
      if ((eos_incoming)); then rm -f "$external_org_sync_settings"; fi
      die "$EXIT_USAGE" 'the External Org Sync settings are not valid (see above); nothing was changed'
    fi
    if ((eos_incoming)); then rm -f "$external_org_sync_settings"; fi
  fi
  if ((legal_given)); then
    valid_path "$legal_settings" || die "$EXIT_USAGE" "--legal-settings must be an absolute path without spaces: '$legal_settings'"
    case "/$legal_settings/" in
      */../*) die "$EXIT_USAGE" "--legal-settings must not contain '..': '$legal_settings'" ;;
    esac
    if [ "$legal_settings" -ef "${ENV_FILE:-$DEPLOY_DIR/.env}" ] || [ "$legal_settings" -ef "$compose" ]; then
      die "$EXIT_USAGE" '--legal-settings is the settings file the workflow uploads, not the env file or the compose file; nothing was changed'
    fi
    local legal_incoming=0 legal_under="${legal_settings#"$DEPLOY_DIR"/.deploy/incoming/}"
    if [ "$legal_under" != "$legal_settings" ] && [[ "$legal_under" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*/legal-settings\.env$ ]] && [[ "$legal_under" != *..* ]] && [ -f "$legal_settings" ] && [ ! -L "$legal_settings" ]; then legal_incoming=1; fi
    if ! legal_settings_load "$legal_settings"; then
      if ((legal_incoming)); then rm -f "$legal_settings"; fi
      die "$EXIT_USAGE" 'the legal URL settings are not valid (see above); nothing was changed'
    fi
    if ((legal_incoming)); then rm -f "$legal_settings"; fi
  fi
  if [ -n "$auth_settings" ]; then
    ENV_CHANGE_LABEL='the identity provider settings'
  elif ((modules_given)); then
    ENV_CHANGE_LABEL='the module settings'
  elif [ -n "$meetings_ai_settings" ]; then
    ENV_CHANGE_LABEL='the meetings AI settings'
  elif [ -n "$mcp_oauth_settings" ]; then
    ENV_CHANGE_LABEL='the MCP OAuth settings'
  elif [ -n "$agent_gateway_settings" ]; then
    ENV_CHANGE_LABEL='the Agent Gateway settings'
  elif [ -n "$external_org_sync_settings" ]; then
    ENV_CHANGE_LABEL='the External Org Sync settings'
  elif [ -n "$legal_settings" ]; then
    ENV_CHANGE_LABEL='the legal URL settings'
  fi
  read_registry_password
  preflight
  retired_env_preflight
  if [ -n "$auth_settings" ] || ((modules_given)) || [ -n "$meetings_ai_settings" ] || [ -n "$mcp_oauth_settings" ] || [ -n "$agent_gateway_settings" ] || [ -n "$external_org_sync_settings" ] || [ -n "$legal_settings" ]; then
    # Found out now: a write that fails halfway is the one thing that can leave the env file broken.
    { [ -w "$ENV_FILE" ] && [ -w "$(dirname "$ENV_FILE")" ]; } || die "$EXIT_USAGE" "$ENV_CHANGE_LABEL need $ENV_FILE and its directory writable by the deploy user (the dated copy goes next to it); nothing was changed"
  fi
  if [ -n "$auth_settings" ]; then
    auth_settings_probe || die "$EXIT_FAILED" 'the identity provider does not answer as these settings say; nothing was changed'
  fi
  context_token_key_preflight
  acquire_lock
  # Again under the lock: a rollback that held it may have put the env file back since the first look (#4713).
  if [ -n "$auth_settings" ]; then
    auth_oauth_check || die "$EXIT_USAGE" 'the identity provider settings do not fit the env file (see above); nothing was changed'
  fi

  local digest name dir current
  digest="${image##*@sha256:}"
  name="$release-${digest:0:12}"
  dir="$DEPLOY_DIR/releases/$name"
  guard_run "deploy $name"
  install_self
  current="$(read_state current)"
  log "deploying $release ($name); running now: ${current:-nothing}"
  if [ -n "$auth_settings" ]; then
    log "identity provider settings given: $(auth_set_names)"
    # The smoke test of this deploy must see the Auth URL it was given (and recover, for the release before, must not).
    SMOKE_EXPECT_AUTH_URL="${AUTH_SET[PUBLIC_AUTH_URL]}"
  else
    SMOKE_EXPECT_AUTH_URL=''
  fi
  if ((modules_given)); then
    log "module settings given: LUDY_MODULES=$modules_list"
    SMOKE_EXPECT_MODULES="$modules_list"
  else
    SMOKE_EXPECT_MODULES=''
  fi
  if [ -n "$meetings_ai_settings" ]; then
    log "meetings AI settings given: $(meetings_ai_set_names)"
  fi
  if [ -n "$mcp_oauth_settings" ]; then
    log "MCP OAuth settings given: $(mcp_oauth_settings_summary)"
  fi
  if [ -n "$agent_gateway_settings" ]; then
    log "Agent Gateway settings given: $(agent_gateway_settings_summary)"
  fi
  if [ -n "$external_org_sync_settings" ]; then
    log "External Org Sync settings given: $(external_org_sync_settings_summary)"
  fi
  if [ -n "$legal_settings" ]; then
    log "legal URL settings given: $(legal_settings_summary)"
    SMOKE_EXPECT_TERMS_URL="${LEGAL_TERMS_URL:-null}"
    SMOKE_EXPECT_PRIVACY_URL="${LEGAL_PRIVACY_URL:-null}"
  else
    SMOKE_EXPECT_TERMS_URL=''
    SMOKE_EXPECT_PRIVACY_URL=''
  fi

  # Stage the release (before anything changes, so a failure here leaves the running stack alone).
  mkdir -p "$dir"
  cp -f "$compose" "$dir/docker-compose.yml"
  # The pilot's compose file travels with the release, from the directory of its compose file.
  if [ -f "$(dirname "$compose")/compose.pilot.yml" ]; then cp -f "$(dirname "$compose")/compose.pilot.yml" "$dir/compose.pilot.yml"; fi
  write_override "$image" "$extract" "$media" >"$dir/docker-compose.override.yml"
  # In the pilot layout the release, or at least the host, must have the file: found out now, before anything is pulled or changed.
  if pilot_layout && [ ! -f "$dir/compose.pilot.yml" ] && [ ! -f "$DEPLOY_DIR/compose.pilot.yml" ]; then
    die "$EXIT_USAGE" "COMPOSE_FILE in $ENV_FILE lists compose.pilot.yml but this release does not carry it (it ships tools/deploy/compose.pilot.yml next to its compose file) and $DEPLOY_DIR has none"
  fi
  printf 'RELEASE=%s\nIMAGE=%s\nEXTRACT_IMAGE=%s\nMEDIA_IMAGE=%s\nBUILD=%s\nSTAGED_AT=%s\n' "$release" "$image" "$extract" "$media" "$build" "$(date -u +%Y%m%dT%H%M%S.%NZ)" >"$dir/release.env"

  if ! pull_images "$image" "$extract" "$media" "$REGISTRY" "$REGISTRY_USER" "$REGISTRY_PASSWORD"; then
    record "deploy $name failed: pull"
    die "$EXIT_FAILED" 'pulling the images failed; nothing was changed'
  fi
  # The build time the image carries, which orders the rolls (#1965).
  printf 'BUILD_EPOCH=%s\n' "$(image_build_epoch "$image")" >>"$dir/release.env"

  local prev_config='' prev_proj='' prev_proj_override='' prev_yaml_name='' alt_prev_config='' prev_compose_file='' have_prev_storage=0
  if [ -f "$DEPLOY_DIR/docker-compose.yml" ]; then
    prev_compose_file="$DEPLOY_DIR/docker-compose.yml"
  elif [ -n "$current" ] && [ -f "$DEPLOY_DIR/releases/$current/docker-compose.yml" ]; then
    prev_compose_file="$DEPLOY_DIR/releases/$current/docker-compose.yml"
  fi
  if ! prev_proj_override="$(detect_prev_project)"; then
    record "deploy $name failed: pre-deploy container inspection"
    die "$EXIT_FAILED" "cannot inspect existing Docker containers for $DEPLOY_DIR before activating $release; nothing was changed"
  fi
  if [ -n "$prev_compose_file" ]; then
    if ! prev_config="$(dc_prev_config_for_release "$current" "$prev_proj_override" "$prev_compose_file")" || [ -z "$prev_config" ]; then
      record "deploy $name failed: pre-deploy compose config"
      die "$EXIT_FAILED" "cannot inspect existing compose configuration in $DEPLOY_DIR before activating $release; nothing was changed"
    fi
    if ! prev_proj="$(compose_project_from_yaml "$prev_config")" || [ -z "$prev_proj" ]; then
      record "deploy $name failed: pre-deploy compose project"
      die "$EXIT_FAILED" "cannot determine existing compose project name in $DEPLOY_DIR before activating $release; nothing was changed"
    fi
    if ! detect_prev_container_mounts "$prev_proj"; then
      record "deploy $name failed: pre-deploy mount inspection"
      die "$EXIT_FAILED" "cannot inspect mounts on existing Docker containers for $DEPLOY_DIR before activating $release; nothing was changed"
    fi
    have_prev_storage=1
    if [ -z "$prev_proj_override" ]; then
      prev_yaml_name="$(compose_file_yaml_name "$prev_compose_file")"
      [[ "$prev_yaml_name" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || prev_yaml_name=''
      if [ -n "$prev_yaml_name" ] && [ "$prev_yaml_name" != "$prev_proj" ]; then
        if ! alt_prev_config="$(dc_prev_config_for_release "$current" "$prev_yaml_name" "$prev_compose_file")" || [ -z "$alt_prev_config" ]; then
          record "deploy $name failed: pre-deploy compose config ($prev_yaml_name)"
          die "$EXIT_FAILED" "cannot inspect existing compose configuration for project $prev_yaml_name in $DEPLOY_DIR before activating $release; nothing was changed"
        fi
      else
        prev_yaml_name=''
      fi
    fi
  else
    if ! detect_prev_container_mounts "$prev_proj_override"; then
      record "deploy $name failed: pre-deploy mount inspection"
      die "$EXIT_FAILED" "cannot inspect mounts on existing Docker containers for $DEPLOY_DIR before activating $release; nothing was changed"
    fi
    if [ -n "$current" ] || [ -n "$prev_proj_override" ] || [ -s "$(state_dir)/mounts" ] || [ -n "$PREV_CTR_DB$PREV_CTR_FILES$PREV_CTR_KEYS$PREV_CTR_ARCHIVE$PREV_CTR_NESTED_DB" ]; then
      if [ -n "$PREV_CTR_NESTED_DB" ]; then
        record "deploy $name failed: running container has nested mount under /var/lib/postgresql/data ($PREV_CTR_NESTED_DB)"
        die "$EXIT_FAILED" "unsupported nested mount at $PREV_CTR_NESTED_DB under /var/lib/postgresql/data on existing container; consolidate onto a single /var/lib/postgresql/data mount before deploying"
      elif [ -n "$PREV_CTR_DB" ] || [ -n "$(saved_mount_for /var/lib/postgresql/data)" ]; then
        prev_proj="$prev_proj_override"
        have_prev_storage=1
      else
        record "deploy $name failed: missing docker-compose.yml with prior deploy state"
        die "$EXIT_FAILED" "found prior deploy state in $DEPLOY_DIR without docker-compose.yml or recorded database storage mounts; restore docker-compose.yml before deploying"
      fi
    fi
  fi
  snapshot_pre_activate "$current" || {
    record "deploy $name failed: snapshot"
    die "$EXIT_FAILED" 'cannot snapshot pre-deploy compose files; nothing was changed'
  }

  activate "$name"
  # Check the merged files before touching any container.
  if ! dc config --quiet; then
    restore_pre_activate "$current"
    record "deploy $name failed: compose config"
    die "$EXIT_FAILED" 'the compose files do not load with this env file; nothing was changed'
  fi
  local new_config='' active_proj=''
  if ! new_config="$(dc config 2>/dev/null)" || ! active_proj="$(compose_project_from_yaml "$new_config")"; then
    restore_pre_activate "$current"
    record "deploy $name failed: compose project"
    die "$EXIT_FAILED" 'cannot determine the compose project name; nothing was changed'
  fi
  local own_rc=0
  check_project_ownership "$active_proj" || own_rc=$?
  if ((own_rc == 1)); then
    restore_pre_activate "$current"
    record "deploy $name failed: project $active_proj owned by $PROJECT_CONFLICT_WDIR"
    die "$EXIT_FAILED" "Compose project '$active_proj' is already owned by another installation at $PROJECT_CONFLICT_WDIR (container $PROJECT_CONFLICT_CID); choose a distinct COMPOSE_PROJECT_NAME in $ENV_FILE before deploying"
  elif ((own_rc != 0)); then
    restore_pre_activate "$current"
    record "deploy $name failed: cannot inspect project ownership ($active_proj)"
    die "$EXIT_FAILED" "cannot inspect existing containers for project '$active_proj'; nothing was changed"
  fi
  local new_db='' new_db_free_rc=0 new_db_exists_rc=0 new_pgdata_sub_pre=''
  local new_files_pre='' new_keys_pre='' new_archive_pre=''
  local prev_files_all='' prev_keys_all='' prev_archive_all=''
  local check_files_base='' check_keys_base='' check_archive_base=''
  new_db="$(compose_target_mount "$new_config" "$active_proj" /var/lib/postgresql/data 'db')"
  check_new_storage_layout "$new_config" "$active_proj" "$new_db" "$name" "$current"
  new_pgdata_sub_pre="$VALIDATED_PGDATA_SUB"
  new_files_pre="$(compose_active_target_mounts "$new_config" "$active_proj" /data/files 'ludy crove api worker')"
  new_keys_pre="$(compose_active_target_mounts "$new_config" "$active_proj" /data/keys 'ludy crove api worker')"
  new_archive_pre="$(compose_active_target_mounts "$new_config" "$active_proj" /data/archive 'ludy crove api worker')"
  if ((have_prev_storage)); then
    verify_storage_cutover "$prev_config" "${prev_proj:-unknown}" "$new_config" "$active_proj" "$new_db" "$image" "$name" "$current" 1
    prev_files_all="$(resolve_prev_mount_specs "$prev_config" "${prev_proj:-}" /data/files 'ludy crove api worker' 1)"
    prev_keys_all="$(resolve_prev_mount_specs "$prev_config" "${prev_proj:-}" /data/keys 'ludy crove api worker' 1)"
    prev_archive_all="$(resolve_prev_mount_specs "$prev_config" "${prev_proj:-}" /data/archive 'ludy crove api worker' 1)"
  fi
  if [ -n "$alt_prev_config" ] && [ -n "$prev_yaml_name" ]; then
    verify_storage_cutover "$alt_prev_config" "$prev_yaml_name" "$new_config" "$active_proj" "$new_db" "$image" "$name" "$current" 0
    prev_files_all="$(append_unique_lines "$prev_files_all" "$(resolve_prev_mount_specs "$alt_prev_config" "$prev_yaml_name" /data/files 'ludy crove api worker' 0)")"
    prev_keys_all="$(append_unique_lines "$prev_keys_all" "$(resolve_prev_mount_specs "$alt_prev_config" "$prev_yaml_name" /data/keys 'ludy crove api worker' 0)")"
    prev_archive_all="$(append_unique_lines "$prev_archive_all" "$(resolve_prev_mount_specs "$alt_prev_config" "$prev_yaml_name" /data/archive 'ludy crove api worker' 0)")"
  fi
  check_files_base="$(append_unique_lines "$new_files_pre" "$prev_files_all")"
  check_keys_base="$(append_unique_lines "$new_keys_pre" "$prev_keys_all")"
  check_archive_base="$(append_unique_lines "$new_archive_pre" "$prev_archive_all")"
  if [ -n "$current" ] && [ -f "$DEPLOY_DIR/releases/$current/docker-compose.yml" ] && [ -n "$active_proj" ]; then
    if { plain_compose_omits_override_and_project "$ENV_FILE" || { [ -f "$DEPLOY_DIR/.env" ] && ! [ "$ENV_FILE" -ef "$DEPLOY_DIR/.env" ] && plain_compose_omits_override_and_project "$DEPLOY_DIR/.env"; }; } \
      && [ "$(compose_file_yaml_name "$DEPLOY_DIR/releases/$current/docker-compose.yml")" != "$active_proj" ]; then
      restore_pre_activate "$current"
      record "deploy $name failed: COMPOSE_FILE omits docker-compose.override.yml without COMPOSE_PROJECT_NAME"
      die "$EXIT_USAGE" "cannot deploy $release safely while previous release $current uses another project name: COMPOSE_FILE omits docker-compose.override.yml and defines no COMPOSE_PROJECT_NAME, so recovery would switch projects; add docker-compose.override.yml to COMPOSE_FILE or set COMPOSE_PROJECT_NAME=$active_proj first"
    fi
  fi
  local prev_db_primary='' prev_pgdata_primary='' prev_pg_primary_rc=0
  if ((have_prev_storage)); then
    prev_db_primary="$(resolve_prev_mount_specs "$prev_config" "${prev_proj:-}" /var/lib/postgresql/data 'db' 1 | head -n 1 || true)"
    prev_pgdata_primary="$(resolve_prev_pgdata_sub "$prev_config" 1)" || prev_pg_primary_rc=$?
    if ((prev_pg_primary_rc != 0)); then prev_pgdata_primary='__unverified__'; fi
  fi
  if [ -n "$new_db" ]; then
    mount_exists "$new_db" || new_db_exists_rc=$?
    if ((new_db_exists_rc == 2)); then
      restore_pre_activate "$current"
      record "deploy $name failed: cannot inspect database storage $(mount_label "$new_db")"
      die "$EXIT_FAILED" "cannot inspect destination database storage $(mount_label "$new_db"); nothing running was changed"
    fi
    check_storage_free "$new_db" "$active_proj" || new_db_free_rc=$?
    if ((new_db_free_rc == 1)); then
      restore_pre_activate "$current"
      record "deploy $name failed: db storage $(mount_label "$new_db") held by another project"
      die "$EXIT_FAILED" "database storage $(mount_label "$new_db") is still mounted by a running container outside project $active_proj ($DEPLOY_DIR); stop the old stack before deploying Stage 7"
    elif ((new_db_free_rc != 0)); then
      restore_pre_activate "$current"
      record "deploy $name failed: cannot inspect running containers for $(mount_label "$new_db")"
      die "$EXIT_FAILED" "cannot inspect running containers to verify database storage $(mount_label "$new_db"); nothing running was changed"
    fi
  fi
  local app_target='' app_specs='' app_m='' app_exists_rc=0 app_free_rc=0
  for app_target in /data/files /data/keys /data/archive; do
    case "$app_target" in
      /data/files) app_specs="$new_files_pre" ;;
      /data/keys) app_specs="$new_keys_pre" ;;
      /data/archive) app_specs="$new_archive_pre" ;;
    esac
    while IFS= read -r app_m; do
      [ -n "$app_m" ] || continue
      app_exists_rc=0
      mount_exists "$app_m" || app_exists_rc=$?
      if ((app_exists_rc == 2)); then
        restore_pre_activate "$current"
        record "deploy $name failed: cannot inspect $app_target storage $(mount_label "$app_m")"
        die "$EXIT_FAILED" "cannot inspect destination $app_target storage $(mount_label "$app_m"); nothing running was changed"
      fi
      if ((app_exists_rc == 0)); then
        app_free_rc=0
        check_storage_free "$app_m" "$active_proj" || app_free_rc=$?
        if ((app_free_rc == 1)); then
          restore_pre_activate "$current"
          record "deploy $name failed: $app_target storage $(mount_label "$app_m") held by another project"
          die "$EXIT_FAILED" "$app_target storage $(mount_label "$app_m") is still mounted by a running container outside project $active_proj ($DEPLOY_DIR); stop the conflicting stack before deploying"
        elif ((app_free_rc != 0)); then
          restore_pre_activate "$current"
          record "deploy $name failed: cannot inspect running containers for $(mount_label "$app_m")"
          die "$EXIT_FAILED" "cannot inspect running containers to verify $app_target storage $(mount_label "$app_m"); nothing running was changed"
        fi
      fi
    done <<<"$app_specs"
  done

  # Validate multi-upstream LUDY_UPSTREAM and check loopback port reservation BEFORE starting db, running migrations, or recreating Caddy (#14147).
  if zero_downtime_enabled "$new_config" || rolling_upstream_configured; then
    local deploy_primary='' deploy_rolling='' deploy_upstream=''
    deploy_primary="$(target_primary_api_port "$new_config")"
    deploy_rolling="$(setting_value_nonempty API_ROLLING_PORT 8081)"
    if rolling_upstream_configured; then
      if ! read_ludy_upstream; then
        restore_pre_activate "$current"
        record "deploy $name failed: unparseable LUDY_UPSTREAM"
        die "$EXIT_USAGE" "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation); nothing running was changed"
      fi
      deploy_upstream="$LUDY_UPSTREAM_VALUE"
      if ! valid_port "$deploy_primary"; then
        restore_pre_activate "$current"
        record "deploy $name failed: invalid PORT"
        die "$EXIT_USAGE" 'PORT must be a port between 1 and 65535; nothing running was changed'
      fi
      if ! valid_port "$deploy_rolling"; then
        restore_pre_activate "$current"
        record "deploy $name failed: invalid API_ROLLING_PORT"
        die "$EXIT_USAGE" 'API_ROLLING_PORT must be a port between 1 and 65535; nothing running was changed'
      fi
      if ((10#$deploy_primary == 10#$deploy_rolling)); then
        restore_pre_activate "$current"
        record "deploy $name failed: PORT equals API_ROLLING_PORT"
        die "$EXIT_USAGE" 'API_ROLLING_PORT must differ from primary API PORT; nothing running was changed'
      fi
      if ! zero_downtime_upstream_valid "$deploy_upstream" "$deploy_primary" "$deploy_rolling"; then
        restore_pre_activate "$current"
        record "deploy $name failed: invalid multi-upstream LUDY_UPSTREAM"
        die "$EXIT_USAGE" "deploy requires LUDY_UPSTREAM to contain only IPv4 loopback upstreams 127.0.0.1:$((10#$deploy_primary)) and 127.0.0.1:$((10#$deploy_rolling)) (IPv6 [::1] and localhost are rejected; update .env and recreate Caddy first); nothing running was changed"
      fi
    else
      if ! read_ludy_upstream; then
        restore_pre_activate "$current"
        record "deploy $name failed: unparseable LUDY_UPSTREAM"
        die "$EXIT_USAGE" "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation); nothing running was changed"
      fi
      deploy_upstream="$LUDY_UPSTREAM_VALUE"
      if ! valid_port "$deploy_primary"; then
        restore_pre_activate "$current"
        record "deploy $name failed: invalid PORT"
        die "$EXIT_USAGE" 'PORT must be a port between 1 and 65535; nothing running was changed'
      fi
      if ! single_primary_upstream_valid "$deploy_upstream" "$deploy_primary"; then
        restore_pre_activate "$current"
        record "deploy $name failed: invalid LUDY_UPSTREAM"
        die "$EXIT_USAGE" "deploy with LUDY_ZERO_DOWNTIME=1 requires LUDY_UPSTREAM to be unset, 127.0.0.1:$((10#$deploy_primary)), or only IPv4 loopback upstreams 127.0.0.1:$((10#$deploy_primary)) and API_ROLLING_PORT (update .env and recreate Caddy first); nothing running was changed"
      fi
    fi
    if ! check_rolling_ports_reserved "$deploy_primary" "$deploy_rolling"; then
      restore_pre_activate "$current"
      record "deploy $name failed: loopback upstream ports not reserved"
      die "$EXIT_USAGE" 'cannot deploy with multi-upstream LUDY_UPSTREAM or LUDY_ZERO_DOWNTIME=1 until both PORT and API_ROLLING_PORT are reserved (see above); nothing running was changed'
    fi
  fi

  clear_pre_activate_snap
  log 'starting the database'
  if ! up db; then
    RECOVER_FAILED_CONFIG="$new_config"
    if [ -n "$prev_proj" ]; then COMPOSE_PROJECT_OVERRIDE="$prev_proj"; fi
    recover "$current" "deploy $name (database)" "$name" after_db_fail "$active_proj" "$new_db" "$prev_db_primary" "$prev_pgdata_primary"
  fi
  COMPOSE_PROJECT_OVERRIDE="$active_proj"
  # The production steps of #1822 and #1750 (docs/runbooks/deploy.md), on the host, with the database up and before
  # `migrate`, which installs the key: make the context token key when the env file has none, and count the plain
  # idempotency rows (this one never fails the deploy).
  if ! ensure_context_token_key; then
    if [ -n "$current" ]; then activate "$current"; fi
    if [ -n "$active_proj" ]; then write_state project "$active_proj"; fi
    record "deploy $name failed: context token key"
    die "$EXIT_FAILED" "the context token key could not be written into $ENV_FILE; the services were not changed${current:+ ($current still runs)}"
  fi
  count_plain_idempotency_rows
  # Migrations first, with the new image. They are forward only: the running release keeps working on the new
  # schema (expand and contract), so a failure here needs no rollback of the services.
  log 'running migrations'
  if ! dc run --rm --no-TTY --no-deps migrate; then
    if [ -n "$current" ]; then activate "$current"; fi
    if [ -n "$active_proj" ]; then write_state project "$active_proj"; fi
    record "deploy $name failed: migrate"
    die "$EXIT_FAILED" "migrations failed; the services were not changed${current:+ ($current still runs)}. Fix forward with a new migration"
  fi

  # The identity provider, module, and meetings AI settings go into the env file now, after the migration (forward only, it needs none of them) and right
  # before the services are recreated with them. Anything that fails from here puts the dated copy back (recover).
  if [ -n "$auth_settings" ] || ((modules_given)) || [ -n "$meetings_ai_settings" ] || [ -n "$mcp_oauth_settings" ] || [ -n "$agent_gateway_settings" ] || [ -n "$external_org_sync_settings" ] || [ -n "$legal_settings" ]; then
    local applied=0 has_auth=0 has_meetings_ai=0 has_mcp_oauth=0 has_agent_gateway=0 has_external_org_sync=0 has_legal=0
    if [ -n "$auth_settings" ]; then has_auth=1; fi
    if [ -n "$meetings_ai_settings" ]; then has_meetings_ai=1; fi
    if [ -n "$mcp_oauth_settings" ]; then has_mcp_oauth=1; fi
    if [ -n "$agent_gateway_settings" ]; then has_agent_gateway=1; fi
    if [ -n "$external_org_sync_settings" ]; then has_external_org_sync=1; fi
    if [ -n "$legal_settings" ]; then has_legal=1; fi

    apply_env_settings "$has_auth" "$modules_given" "$modules_list" "$has_meetings_ai" "$has_mcp_oauth" "$has_agent_gateway" "$has_external_org_sync" "$has_legal" || applied=$?
    if ((applied == 2)); then
      if [ -n "$current" ]; then activate "$current"; fi
      if [ -n "$active_proj" ]; then write_state project "$active_proj"; fi
      record "deploy $name failed: $ENV_CHANGE_LABEL, and the env file could not be put back"
      die "$EXIT_ROLLBACK_FAILED" "writing $ENV_CHANGE_LABEL failed and the env file could not be put back: the instance needs an operator"
    fi
    if ((applied != 0)); then
      if [ -n "$current" ]; then activate "$current"; fi
      if [ -n "$active_proj" ]; then write_state project "$active_proj"; fi
      record "deploy $name failed: $ENV_CHANGE_LABEL"
      die "$EXIT_FAILED" "$ENV_CHANGE_LABEL could not be written into $ENV_FILE; the services were not changed${current:+ ($current still runs)}"
    fi
    if [ "$ENV_CHANGED" = 1 ]; then
      if ! dc config --quiet; then
        abort_post_env_change "$name" "$current" "$active_proj" "compose config with $ENV_CHANGE_LABEL" "the compose files do not load with $ENV_CHANGE_LABEL"
      fi
      local post_env_config='' post_env_proj='' post_target='' post_base='' post_list='' post_m='' post_m_rc=0 post_free_rc=0
      if ! post_env_config="$(dc config 2>/dev/null)" || ! post_env_proj="$(compose_project_from_yaml "$post_env_config")" || [ -z "$post_env_proj" ]; then
        abort_post_env_change "$name" "$current" "$active_proj" "post-env compose inspection ($ENV_CHANGE_LABEL)" "cannot inspect compose configuration after writing $ENV_CHANGE_LABEL"
      fi
      if [ "$post_env_proj" != "$active_proj" ]; then
        abort_post_env_change "$name" "$current" "$active_proj" "post-env compose project drift ($post_env_proj != $active_proj)" "$ENV_CHANGE_LABEL switched Compose project from '$active_proj' to '$post_env_proj'"
      fi
      if ! check_rollback_storage_continuity "$post_env_config" "$active_proj" "$image" "$name" \
        "$new_db" "$new_pgdata_sub_pre" "$check_files_base" "$check_keys_base" "$check_archive_base"; then
        abort_post_env_change "$name" "$current" "$active_proj" "post-env $ROLLBACK_STORAGE_SUMMARY" "storage changed incompatibly after writing $ENV_CHANGE_LABEL ($ROLLBACK_STORAGE_ERR)"
      fi
      for post_target in /data/files /data/keys /data/archive; do
        case "$post_target" in
          /data/files) post_base="$check_files_base"; post_list="$RB_FILES" ;;
          /data/keys) post_base="$check_keys_base"; post_list="$RB_KEYS" ;;
          /data/archive) post_base="$check_archive_base"; post_list="$RB_ARCHIVE" ;;
        esac
        while IFS= read -r post_m; do
          [ -n "$post_m" ] || continue
          if [ -n "$post_base" ] && printf '%s\n' "$post_base" | grep -qx -F -- "$post_m"; then
            continue
          fi
          post_m_rc=0
          mount_exists "$post_m" || post_m_rc=$?
          if ((post_m_rc == 2)); then
            abort_post_env_change "$name" "$current" "$active_proj" "cannot inspect post-env $post_target storage $(mount_label "$post_m")" "cannot inspect $post_target storage $(mount_label "$post_m") selected after writing $ENV_CHANGE_LABEL"
          elif ((post_m_rc == 0)); then
            post_free_rc=0
            check_storage_free "$post_m" "$active_proj" || post_free_rc=$?
            if ((post_free_rc == 1)); then
              abort_post_env_change "$name" "$current" "$active_proj" "post-env $post_target storage $(mount_label "$post_m") held by another project" "$post_target storage $(mount_label "$post_m") selected after writing $ENV_CHANGE_LABEL is mounted by another project"
            elif ((post_free_rc != 0)); then
              abort_post_env_change "$name" "$current" "$active_proj" "cannot inspect containers for post-env $(mount_label "$post_m")" "cannot inspect running containers for $post_target storage $(mount_label "$post_m") selected after writing $ENV_CHANGE_LABEL"
            fi
          fi
        done <<<"$post_list"
      done
      new_config="$post_env_config"
      new_db="$RB_DB"
    fi
  fi

  if ! roll_services "$(direction_to "$name" "$current")"; then
    RECOVER_FAILED_CONFIG="$new_config"
    recover "$current" "deploy $name" "$name" services "$active_proj"
  fi

  if [ "$current" != "$name" ]; then
    if [ -n "$current" ]; then write_state previous "$current"; fi
    write_state current "$name"
  fi
  write_state project "$active_proj"
  local saved_files='' saved_keys='' saved_archive='' new_pgdata_sub=''
  saved_files="$(compose_active_target_mounts "$new_config" "$active_proj" /data/files 'ludy crove api worker')"
  saved_keys="$(compose_active_target_mounts "$new_config" "$active_proj" /data/keys 'ludy crove api worker')"
  saved_archive="$(compose_active_target_mounts "$new_config" "$active_proj" /data/archive 'ludy crove api worker')"
  new_pgdata_sub="$(compose_service_pgdata_subpath "$new_config" db 0 || true)"
  write_saved_mounts "$new_db" "$saved_files" "$saved_keys" "$saved_archive" "$new_pgdata_sub"
  # A rollback from this release puts the env file back only when this deploy is the one that changed it.
  # (A deploy of the same release again, that changed nothing, keeps the record: that release is still the one that wrote them.)
  if [ "$ENV_CHANGED" = 1 ]; then
    # The same release deployed again with other settings keeps the copy from before its first deploy: that is the one a rollback needs.
    # Only while the file is still what that first deploy wrote: edits made since are in the new copy, which is then the one a rollback restores
    # (the earlier one would put the old values over them).
    local first_rel='' first_path='' first_digest=''
    read -r first_rel first_path first_digest < <(read_state env-backup) || true
    if [ "$first_rel" != "$name" ]; then
      (umask 077; write_state env-backup "$name $ENV_BACKUP $ENV_WRITTEN_DIGEST")
      if [ -n "$auth_settings" ]; then rm -f "$(state_dir)/env-backup-kind"
      elif ((modules_given)); then (umask 077; write_state env-backup-kind module)
      elif [ -n "$meetings_ai_settings" ]; then (umask 077; write_state env-backup-kind meetings-ai)
      elif [ -n "$mcp_oauth_settings" ]; then (umask 077; write_state env-backup-kind mcp-oauth)
      elif [ -n "$agent_gateway_settings" ]; then (umask 077; write_state env-backup-kind agent-gateway)
      elif [ -n "$external_org_sync_settings" ]; then (umask 077; write_state env-backup-kind external-org-sync)
      elif [ -n "$legal_settings" ]; then (umask 077; write_state env-backup-kind legal)
      fi
    elif [ "$first_digest" = "$ENV_PRE_DIGEST" ] && valid_path "$first_path" && [ -f "$first_path" ]; then
      (umask 077; write_state env-backup "$name $first_path $ENV_WRITTEN_DIGEST")
      if [ -n "$auth_settings" ]; then rm -f "$(state_dir)/env-backup-kind"; fi
    else
      # Edited in between: neither copy can be put back without losing either those edits or the settings of the first deploy. A rollback
      # leaves the file as it is, as it does for any edited file.
      rm -f "$(state_dir)/env-backup" "$(state_dir)/env-backup-kind"
      log "$ENV_FILE was edited after release $name first wrote $ENV_CHANGE_LABEL: a rollback will leave it as it is (the copy from before them is $first_path)"
    fi
  elif [ "$(read_state env-backup | cut -d' ' -f1)" != "$name" ]; then
    rm -f "$(state_dir)/env-backup" "$(state_dir)/env-backup-kind"
  fi
  record "deploy $name ok image=$image extract=$extract media=$media$([ "$ENV_CHANGED" = 1 ] && echo ' env=changed')"
  prune_releases
  prune_images
  if [ "$ENV_CHANGED" = 1 ] || [ -n "$auth_settings" ] || ((modules_given)) || [ -n "$meetings_ai_settings" ] || [ -n "$mcp_oauth_settings" ] || [ -n "$agent_gateway_settings" ] || [ -n "$external_org_sync_settings" ] || [ -n "$legal_settings" ]; then prune_env_backups; fi
  log "deployed $release ($name)"
}

do_rollback() {
  # A rollback goes back to settings without the remote provider, deploy-time module, or legal URL expectations: none are demanded of it.
  SMOKE_EXPECT_AUTH_URL=''
  SMOKE_EXPECT_MODULES=''
  SMOKE_EXPECT_TERMS_URL=''
  SMOKE_EXPECT_PRIVACY_URL=''
  while (($# > 0)); do
    common_option "$@"
    ((OPT_SHIFT > 0)) || die "$EXIT_USAGE" "unknown option $1"
    shift "$OPT_SHIFT"
  done
  read_registry_password
  preflight
  acquire_lock
  local current previous
  current="$(read_state current)"
  previous="$(read_state previous)"
  guard_run "rollback to ${previous:-nothing}"
  install_self
  [ -n "$previous" ] || die "$EXIT_USAGE" 'no previous release is recorded; deploy a release instead'
  [ -f "$DEPLOY_DIR/releases/$previous/release.env" ] || die "$EXIT_USAGE" "the previous release $previous is no longer on the host"
  log "rolling back from ${current:-nothing} to $previous (images and compose files only; the schema stays)"
  local rollback_proj=''
  rollback_proj="$(read_state project)"
  if [ -z "$rollback_proj" ]; then
    if ! rollback_proj="$(detect_prev_project)"; then
      record "rollback to $previous failed: container inspection"
      die "$EXIT_FAILED" "cannot inspect existing Docker containers for $DEPLOY_DIR before rolling back to $previous"
    fi
  fi
  if [ -n "$rollback_proj" ]; then COMPOSE_PROJECT_OVERRIDE="$rollback_proj"; fi
  if [ -n "$rollback_proj" ]; then
    if ! check_rollback_plain_project "$rollback_proj" "$DEPLOY_DIR/releases/$previous/docker-compose.yml" "$previous" "$ENV_FILE"; then
      die "$EXIT_USAGE" "$ROLLBACK_PROJ_ERR"
    fi
    if [ -f "$DEPLOY_DIR/.env" ] && ! [ "$ENV_FILE" -ef "$DEPLOY_DIR/.env" ] \
      && ! check_rollback_plain_project "$rollback_proj" "$DEPLOY_DIR/releases/$previous/docker-compose.yml" "$previous" "$DEPLOY_DIR/.env"; then
      die "$EXIT_USAGE" "$ROLLBACK_PROJ_ERR"
    fi
  fi
  local cur_compose_file='' cur_config='' cur_proj='' cur_pgdata_sub='' cur_pg_rc=0 cur_db_specs='' cur_files_specs='' cur_keys_specs='' cur_archive_specs='' prev_img=''
  if [ -f "$DEPLOY_DIR/docker-compose.yml" ]; then
    cur_compose_file="$DEPLOY_DIR/docker-compose.yml"
  elif [ -n "$current" ] && [ -f "$DEPLOY_DIR/releases/$current/docker-compose.yml" ]; then
    cur_compose_file="$DEPLOY_DIR/releases/$current/docker-compose.yml"
  fi
  if [ -n "$cur_compose_file" ]; then
    cur_config="$(dc_prev_config_for_release "$current" "$rollback_proj" "$cur_compose_file" 2>/dev/null || true)"
  fi
  if ! detect_prev_container_mounts "$rollback_proj"; then
    record "rollback to $previous failed: container mount inspection"
    die "$EXIT_FAILED" "cannot inspect mounts on existing Docker containers for $DEPLOY_DIR before rolling back to $previous"
  fi
  if [ -n "$PREV_CTR_NESTED_DB" ]; then
    record "rollback to $previous failed: running container has nested mount under /var/lib/postgresql/data ($PREV_CTR_NESTED_DB)"
    die "$EXIT_FAILED" "unsupported nested mount at $PREV_CTR_NESTED_DB under /var/lib/postgresql/data on existing container; consolidate onto a single /var/lib/postgresql/data mount before rolling back"
  fi
  cur_proj="${rollback_proj:-ludy}"
  cur_pgdata_sub="$(resolve_prev_pgdata_sub "$cur_config" 1)" || cur_pg_rc=$?
  if ((cur_pg_rc == 2)); then
    record "rollback to $previous failed: cannot inspect active db image PGDATA"
    die "$EXIT_FAILED" "cannot inspect current db image metadata to determine PGDATA in project $cur_proj; pull the db image or set PGDATA explicitly in compose before rolling back"
  elif ((cur_pg_rc != 0)); then
    record "rollback to $previous failed: invalid active db PGDATA path"
    die "$EXIT_FAILED" "current db service sets an unsupported PGDATA path outside /var/lib/postgresql/data in project $cur_proj"
  fi
  cur_db_specs="$(resolve_prev_mount_specs "$cur_config" "$cur_proj" /var/lib/postgresql/data 'db' 1)"
  cur_files_specs="$(resolve_prev_mount_specs "$cur_config" "$cur_proj" /data/files 'ludy crove api worker' 1)"
  cur_keys_specs="$(resolve_prev_mount_specs "$cur_config" "$cur_proj" /data/keys 'ludy crove api worker' 1)"
  cur_archive_specs="$(resolve_prev_mount_specs "$cur_config" "$cur_proj" /data/archive 'ludy crove api worker' 1)"

  restore_env_of "$current"
  if [ -n "$rollback_proj" ]; then
    local plain_pre_ok=1
    if ! check_rollback_plain_project "$rollback_proj" "$DEPLOY_DIR/releases/$previous/docker-compose.yml" "$previous" "$ENV_FILE"; then
      plain_pre_ok=0
    elif [ -f "$DEPLOY_DIR/.env" ] && ! [ "$ENV_FILE" -ef "$DEPLOY_DIR/.env" ] \
      && ! check_rollback_plain_project "$rollback_proj" "$DEPLOY_DIR/releases/$previous/docker-compose.yml" "$previous" "$DEPLOY_DIR/.env"; then
      plain_pre_ok=0
    fi
    if ((plain_pre_ok == 0)); then
      if ! undo_env_restore; then
        record "rollback to $previous failed: restored env project mismatch, and putting $ENV_FILE back failed"
        die "$EXIT_ROLLBACK_FAILED" "restored $ENV_FILE conflicts with rollback project $rollback_proj and putting $ENV_FILE back failed: the instance needs an operator"
      fi
      die "$EXIT_USAGE" "$ROLLBACK_PROJ_ERR"
    fi
  fi
  prev_img="$(release_field "$previous" IMAGE)"
  # The images are normally still on the host. Pull them again (by digest, so nothing else can arrive) in case
  # they were pruned; without registry credentials a private image that is gone cannot come back.
  if ! pull_images "$prev_img" "$(release_field "$previous" EXTRACT_IMAGE)" "$(release_field "$previous" MEDIA_IMAGE)" "$REGISTRY" "$REGISTRY_USER" "$REGISTRY_PASSWORD"; then
    log 'pulling the previous images failed; trying with the images on the host'
  fi
  snapshot_pre_activate "$current" || {
    undo_env_restore || die "$EXIT_ROLLBACK_FAILED" "cannot snapshot pre-rollback compose files and putting $ENV_FILE back failed: the instance needs an operator"
    record "rollback to $previous failed: snapshot"
    die "$EXIT_FAILED" 'cannot snapshot pre-rollback compose files; nothing running was changed'
  }
  # Usually toward an older build, the API first; back to a newer one (a second rollback), the worker first (#1965).
  activate "$previous"
  if [ -n "$rollback_proj" ]; then
    local plain_cfg='' plain_proj='' env_plain_cfg='' env_plain_proj=''
    if ! plain_cfg="$(plain_compose_config)" || ! plain_proj="$(compose_project_from_yaml "$plain_cfg")" || [ "$plain_proj" != "$rollback_proj" ]; then
      restore_pre_activate "$current" || true
      if ! undo_env_restore; then
        record "rollback to $previous failed: plain project mismatch (${plain_proj:-unknown}), and putting $ENV_FILE back failed"
        die "$EXIT_ROLLBACK_FAILED" "plain docker compose resolves to '${plain_proj:-unknown}' instead of $rollback_proj and putting $ENV_FILE back failed: the instance needs an operator"
      fi
      record "rollback to $previous failed: plain docker compose project '${plain_proj:-unknown}' != '$rollback_proj'"
      die "$EXIT_USAGE" "cannot roll back to $previous on project $rollback_proj: plain docker compose in $DEPLOY_DIR resolves to project '${plain_proj:-unknown}' after activating $previous; align COMPOSE_PROJECT_NAME and COMPOSE_FILE in $DEPLOY_DIR/.env first"
    fi
    if ! [ "$ENV_FILE" -ef "$DEPLOY_DIR/.env" ]; then
      if ! env_plain_cfg="$(plain_compose_config "$ENV_FILE")" || ! env_plain_proj="$(compose_project_from_yaml "$env_plain_cfg")" || [ "$env_plain_proj" != "$rollback_proj" ]; then
        restore_pre_activate "$current" || true
        if ! undo_env_restore; then
          record "rollback to $previous failed: plain project mismatch for $ENV_FILE (${env_plain_proj:-unknown}), and putting $ENV_FILE back failed"
          die "$EXIT_ROLLBACK_FAILED" "plain docker compose with $ENV_FILE resolves to '${env_plain_proj:-unknown}' instead of $rollback_proj and putting $ENV_FILE back failed: the instance needs an operator"
        fi
        record "rollback to $previous failed: plain docker compose ($ENV_FILE) project '${env_plain_proj:-unknown}' != '$rollback_proj'"
        die "$EXIT_USAGE" "cannot roll back to $previous on project $rollback_proj: plain docker compose with $ENV_FILE resolves to project '${env_plain_proj:-unknown}' after activating $previous; align COMPOSE_PROJECT_NAME and COMPOSE_FILE in $ENV_FILE first"
      fi
    fi
  fi
  local rb_config='' rb_proj=''
  if ! rb_config="$(dc config 2>/dev/null)"; then
    abort_rollback_pre_services "$previous" "$current" 'compose config' 'cannot load compose configuration for previous release; nothing running was changed'
  fi
  rb_proj="$rollback_proj"
  if [ -z "$rb_proj" ]; then
    rb_proj="$(compose_project_from_yaml "$rb_config" 2>/dev/null || true)"
  fi
  local rb_own_rc=0
  check_project_ownership "${rb_proj:-ludy}" || rb_own_rc=$?
  if ((rb_own_rc == 1)); then
    abort_rollback_pre_services "$previous" "$current" \
      "project ${rb_proj:-ludy} owned by $PROJECT_CONFLICT_WDIR" \
      "cannot roll back to $previous safely: Compose project '${rb_proj:-ludy}' is already owned by another installation at $PROJECT_CONFLICT_WDIR (container $PROJECT_CONFLICT_CID)"
  elif ((rb_own_rc != 0)); then
    abort_rollback_pre_services "$previous" "$current" \
      "cannot inspect project ownership (${rb_proj:-ludy})" \
      "cannot inspect existing containers for project '${rb_proj:-ludy}' before rolling back to $previous; nothing running was changed"
  fi
  verify_rollback_storage "$rb_config" "${rb_proj:-ludy}" "$prev_img" "$previous" "$current" \
    "$cur_db_specs" "$cur_pgdata_sub" "$cur_files_specs" "$cur_keys_specs" "$cur_archive_specs"
  # Validate multi-upstream LUDY_UPSTREAM and fail before clearing pre-activate snapshot or touching auth/sandboxes/Caddy if loopback ports are unreserved (#14147).
  if zero_downtime_enabled "$rb_config" || rolling_upstream_configured; then
    local rb_primary='' rb_rolling='' rb_upstream=''
    rb_primary="$(target_primary_api_port "$rb_config")"
    rb_rolling="$(setting_value_nonempty API_ROLLING_PORT 8081)"
    if rolling_upstream_configured; then
      if ! read_ludy_upstream; then
        abort_rollback_pre_services "$previous" "$current" \
          'unparseable LUDY_UPSTREAM' \
          "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation); nothing running was changed" \
          "$EXIT_USAGE"
      fi
      rb_upstream="$LUDY_UPSTREAM_VALUE"
      if ! valid_port "$rb_primary"; then
        abort_rollback_pre_services "$previous" "$current" \
          'invalid PORT' \
          'PORT must be a port between 1 and 65535; nothing running was changed' \
          "$EXIT_USAGE"
      fi
      if ! valid_port "$rb_rolling"; then
        abort_rollback_pre_services "$previous" "$current" \
          'invalid API_ROLLING_PORT' \
          'API_ROLLING_PORT must be a port between 1 and 65535; nothing running was changed' \
          "$EXIT_USAGE"
      fi
      if ((10#$rb_primary == 10#$rb_rolling)); then
        abort_rollback_pre_services "$previous" "$current" \
          'PORT equals API_ROLLING_PORT' \
          'API_ROLLING_PORT must differ from primary API PORT; nothing running was changed' \
          "$EXIT_USAGE"
      fi
      if ! zero_downtime_upstream_valid "$rb_upstream" "$rb_primary" "$rb_rolling"; then
        abort_rollback_pre_services "$previous" "$current" \
          'invalid multi-upstream LUDY_UPSTREAM' \
          "rollback to $previous requires LUDY_UPSTREAM to contain only IPv4 loopback upstreams 127.0.0.1:$((10#$rb_primary)) and 127.0.0.1:$((10#$rb_rolling)) (IPv6 [::1] and localhost are rejected; update .env and recreate Caddy first); nothing running was changed" \
          "$EXIT_USAGE"
      fi
    else
      if ! read_ludy_upstream; then
        abort_rollback_pre_services "$previous" "$current" \
          'unparseable LUDY_UPSTREAM' \
          "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation); nothing running was changed" \
          "$EXIT_USAGE"
      fi
      rb_upstream="$LUDY_UPSTREAM_VALUE"
      if ! valid_port "$rb_primary"; then
        abort_rollback_pre_services "$previous" "$current" \
          'invalid PORT' \
          'PORT must be a port between 1 and 65535; nothing running was changed' \
          "$EXIT_USAGE"
      fi
      if ! single_primary_upstream_valid "$rb_upstream" "$rb_primary"; then
        abort_rollback_pre_services "$previous" "$current" \
          'invalid LUDY_UPSTREAM' \
          "rollback to $previous with LUDY_ZERO_DOWNTIME=1 requires LUDY_UPSTREAM to be unset, 127.0.0.1:$((10#$rb_primary)), or only IPv4 loopback upstreams 127.0.0.1:$((10#$rb_primary)) and API_ROLLING_PORT (update .env and recreate Caddy first); nothing running was changed" \
          "$EXIT_USAGE"
      fi
    fi
    if ! check_rolling_ports_reserved "$rb_primary" "$rb_rolling"; then
      abort_rollback_pre_services "$previous" "$current" \
        'loopback upstream ports not reserved' \
        "cannot roll back to $previous with multi-upstream LUDY_UPSTREAM or LUDY_ZERO_DOWNTIME=1 until both PORT and API_ROLLING_PORT are reserved (see above); nothing running was changed" \
        "$EXIT_USAGE"
    fi
  fi
  clear_pre_activate_snap
  if ! roll_services "$(direction_to "$previous" "$current")"; then
    RECOVER_FAILED_CONFIG="$rb_config"
    recover "$current" "rollback to $previous" "$previous" services "${rb_proj:-ludy}"
  fi
  # Swap, so a second rollback returns to the release just left.
  write_state previous "$current"
  write_state current "$previous"
  if [ -n "$rollback_proj" ]; then write_state project "$rollback_proj"; fi
  write_saved_mounts "$RB_DB" "$RB_FILES" "$RB_KEYS" "$RB_ARCHIVE" "$RB_PGDATA_SUB"
  # The settings it put back worked: the copy of the file as it was is no longer needed.
  if [ -n "$ENV_UNDO" ]; then rm -f "$ENV_UNDO"; ENV_UNDO=''; ENV_UNDO_KIND=''; fi
  record "rollback to $previous ok"
  log "rolled back to $previous"
}


do_reload_api() {
  while (($# > 0)); do
    common_option "$@"
    ((OPT_SHIFT > 0)) || die "$EXIT_USAGE" "unknown option $1"
    shift "$OPT_SHIFT"
  done
  preflight
  acquire_lock
  guard_run 'reload-api'
  local current='' rel='' primary_port='' url='' reload_proj='' reload_cfg='' own_rc=0
  current="$(read_state current)"
  [ -n "$current" ] || die "$EXIT_USAGE" 'no active release recorded; deploy a release before running reload-api'
  rel="$DEPLOY_DIR/releases/$current"
  [ -f "$rel/release.env" ] || die "$EXIT_USAGE" "active release metadata missing ($rel/release.env); deploy a release first"
  LUDY_IMAGE="$(release_field "$current" IMAGE)"
  LUDY_EXTRACT_IMAGE="$(release_field "$current" EXTRACT_IMAGE)"
  LUDY_MEDIA_IMAGE="$(release_field "$current" MEDIA_IMAGE)"
  export LUDY_IMAGE LUDY_EXTRACT_IMAGE LUDY_MEDIA_IMAGE
  ACTIVE_BUILD="$(release_field "$current" BUILD)"
  reload_proj="$(read_state project)"
  if [ -z "$reload_proj" ]; then
    reload_proj="$(detect_prev_project 2>/dev/null || true)"
  fi
  if [ -n "$reload_proj" ]; then COMPOSE_PROJECT_OVERRIDE="$reload_proj"; fi
  load_services || die "$EXIT_FAILED" 'cannot load compose services'
  has_service api || die "$EXIT_USAGE" 'reload-api requires the split pilot layout with an api service (compose.pilot.yml)'
  has_rolling_service || die "$EXIT_USAGE" 'reload-api requires api-rolling in the active compose files (update compose.pilot.yml first)'
  if ! reload_cfg="$(dc_rolling config 2>/dev/null)"; then
    die "$EXIT_FAILED" 'cannot resolve compose configuration for api and api-rolling'
  fi
  if [ -z "$reload_proj" ]; then
    reload_proj="$(compose_project_from_yaml "$reload_cfg" 2>/dev/null || true)"
  fi
  check_project_ownership "${reload_proj:-ludy}" || own_rc=$?
  if ((own_rc == 1)); then
    die "$EXIT_USAGE" "cannot run reload-api safely: Compose project '${reload_proj:-ludy}' is already owned by another installation at $PROJECT_CONFLICT_WDIR (container $PROJECT_CONFLICT_CID)"
  elif ((own_rc != 0)); then
    die "$EXIT_FAILED" "cannot inspect existing containers for project '${reload_proj:-ludy}' before running reload-api"
  fi
  verify_rolling_parity "$reload_cfg" "$LUDY_IMAGE" "${reload_proj:-ludy}" || die "$EXIT_USAGE" 'api and api-rolling image/mount/env parity check failed (see above)'
  local reload_primary='' reload_rolling='' reload_upstream=''
  reload_primary="$(target_primary_api_port "$reload_cfg")"
  reload_rolling="$(setting_value_nonempty API_ROLLING_PORT 8081)"
  valid_port "$reload_primary" || die "$EXIT_USAGE" 'PORT must be a port between 1 and 65535'
  valid_port "$reload_rolling" || die "$EXIT_USAGE" 'API_ROLLING_PORT must be a port between 1 and 65535'
  ((10#$reload_primary != 10#$reload_rolling)) || die "$EXIT_USAGE" 'API_ROLLING_PORT must differ from primary API PORT'
  read_ludy_upstream || die "$EXIT_USAGE" "cannot parse LUDY_UPSTREAM from $ENV_FILE (check quoting and interpolation)"
  reload_upstream="$LUDY_UPSTREAM_VALUE"
  if ! zero_downtime_upstream_valid "$reload_upstream" "$reload_primary" "$reload_rolling"; then
    die "$EXIT_USAGE" "reload-api requires LUDY_UPSTREAM to contain only IPv4 loopback upstreams 127.0.0.1:$((10#$reload_primary)) and 127.0.0.1:$((10#$reload_rolling)) (IPv6 [::1] and localhost are rejected; update .env and recreate Caddy first)"
  fi
  check_rolling_ports_reserved "$reload_primary" "$reload_rolling" || die "$EXIT_USAGE" 'loopback upstream port reservation check failed (see above)'
  if ! roll_api_rolling "$LUDY_IMAGE" "$reload_cfg" "${reload_proj:-ludy}"; then
    record 'reload-api failed'
    if [ "${ROLLING_STANDBY_SERVING:-0}" = 1 ]; then
      die "$EXIT_FAILED" 'zero-downtime api reload failed on primary api; standby api-rolling was left running to keep serving traffic'
    fi
    die "$EXIT_FAILED" 'zero-downtime api reload failed'
  fi
  primary_port="$reload_primary"
  url="http://127.0.0.1:$((10#$primary_port))"
  if ! smoke "$url" '' "$ACTIVE_BUILD"; then
    record 'reload-api smoke failed'
    die "$EXIT_FAILED" "smoke test failed on $url after zero-downtime api reload"
  fi
  record 'reload-api ok'
  log 'reloaded api without downtime (worker was not restarted; recreate worker if worker env settings changed)'
}

do_status() {
  while (($# > 0)); do
    case "$1" in
      --dir) DEPLOY_DIR="${2:-}"; DIR_FROM_CLI=1; shift 2 ;;
      *) die "$EXIT_USAGE" "unknown option $1" ;;
    esac
  done
  reject_retired_cli_env 0
  printf 'current:  %s\nprevious: %s\n' "$(read_state current)" "$(read_state previous)"
  if [ -f "$(state_dir)/history.log" ]; then tail -n 10 "$(state_dir)/history.log"; fi
}

main() {
  local cmd="${1:-}"
  shift || true
  case "$cmd" in
    deploy) do_deploy "$@" ;;
    rollback) do_rollback "$@" ;;
    reload-api) do_reload_api "$@" ;;
    status) do_status "$@" ;;
    check-auth-settings)
      [ -n "${1:-}" ] || die "$EXIT_USAGE" 'usage: deploy.sh check-auth-settings <file>'
      auth_settings_load "$1" || die "$EXIT_USAGE" 'the identity provider settings are not valid (see above)'
      log "identity provider settings ok; they set: $(auth_set_names)"
      ;;
    check-modules)
      (($# == 1)) || die "$EXIT_USAGE" 'usage: deploy.sh check-modules <list>'
      modules_validate "$1" || die "$EXIT_USAGE" 'the module list is not valid (see above)'
      log "module settings ok: LUDY_MODULES=$1"
      ;;
    check-mcp-oauth)
      (($# == 1)) || die "$EXIT_USAGE" 'usage: deploy.sh check-mcp-oauth <file>'
      valid_path "$1" || die "$EXIT_USAGE" "check-mcp-oauth file must be an absolute path without spaces: '$1'"
      mcp_oauth_settings_load "$1" || die "$EXIT_USAGE" 'the MCP OAuth settings are not valid (see above)'
      log "MCP OAuth settings ok; they set: $(mcp_oauth_settings_summary)"
      ;;
    check-agent-gateway)
      (($# == 1)) || die "$EXIT_USAGE" 'usage: deploy.sh check-agent-gateway <file>'
      valid_path "$1" || die "$EXIT_USAGE" "check-agent-gateway file must be an absolute path without spaces: '$1'"
      agent_gateway_settings_load "$1" || die "$EXIT_USAGE" 'the Agent Gateway settings are not valid (see above)'
      log "Agent Gateway settings ok; they set: $(agent_gateway_settings_summary)"
      ;;
    check-external-org-sync)
      (($# == 1)) || die "$EXIT_USAGE" 'usage: deploy.sh check-external-org-sync <file>'
      valid_path "$1" || die "$EXIT_USAGE" "check-external-org-sync file must be an absolute path without spaces: '$1'"
      external_org_sync_settings_load "$1" || die "$EXIT_USAGE" 'the External Org Sync settings are not valid (see above)'
      log "External Org Sync settings ok; they set: $(external_org_sync_settings_summary)"
      ;;
    check-legal-settings)
      (($# == 1)) || die "$EXIT_USAGE" 'usage: deploy.sh check-legal-settings <file>'
      valid_path "$1" || die "$EXIT_USAGE" "check-legal-settings file must be an absolute path without spaces: '$1'"
      legal_settings_load "$1" || die "$EXIT_USAGE" 'the legal URL settings are not valid (see above)'
      log "legal URL settings ok; they set: $(legal_settings_summary)"
      ;;

    check-meetings-ai)
      (($# == 1)) || die "$EXIT_USAGE" 'usage: deploy.sh check-meetings-ai <file>'
      meetings_ai_settings_load "$1" || die "$EXIT_USAGE" 'the meetings AI settings are not valid (see above)'
      log "meetings AI settings ok; they set: $(meetings_ai_set_names)"
      ;;
    smoke)
      [ -n "${1:-}" ] || die "$EXIT_USAGE" 'usage: deploy.sh smoke <base url> [build id]'
      [ -z "${2:-}" ] || valid_build "$2" || die "$EXIT_USAGE" "the build id must match [A-Za-z0-9._-]{1,64}: '$2'"
      smoke "$1" account "${2:-}" || die "$EXIT_FAILED" "smoke test failed on $1"
      ;;
    check-app-build)
      (($# >= 2 && $# <= 3)) || die "$EXIT_USAGE" 'usage: deploy.sh check-app-build <app url> <expected build> [api url]'
      check_app_build "$1" "$2" "${3:-}" || exit "$EXIT_FAILED"
      ;;
    *) die "$EXIT_USAGE" 'usage: deploy.sh deploy|rollback|reload-api|status|smoke|check-app-build|check-auth-settings|check-modules|check-meetings-ai|check-mcp-oauth|check-agent-gateway|check-external-org-sync|check-legal-settings (see the header of this file)' ;;
  esac
}

main "$@"
