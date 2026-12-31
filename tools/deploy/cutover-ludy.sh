#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Cuts a deployed Ludy pilot compose stack over from legacy crove_* Docker volumes and CROVE_* env vars
# to ludy_* / COMPOSE_PROJECT_NAME=ludy without losing data (#3972, ADR-0054).
#
#   cutover-ludy.sh inspect           [--dir <abs>] [--env-file <abs>] [--overlay-dir <abs>]
#   cutover-ludy.sh cutover-stack     [--dir <abs>] [--env-file <abs>] --overlay-dir <abs> [--smoke-url <url>]
#   cutover-ludy.sh switch-wal        [--dir <abs>] [--env-file <abs>] --overlay-dir <abs>
#   cutover-ludy.sh prune-old-volumes [--dir <abs>] [--env-file <abs>] [--overlay-dir <abs>]
#   cutover-ludy.sh rewrite-env       <input-env> <output-env>
#
# Security & compatibility rules:
# - Must parse and run on both Bash 3.2 (macOS tests) and Bash 4+/5+ (Ubuntu pilot host): no declare -A or mapfile.
# - Never prints secret values (DB passwords, keys, full DATABASE_URLs with credentials).
# - Acquires $DEPLOY_DIR/.deploy/lock (shared with deploy.sh) for any mutating host operation.
set -euo pipefail

readonly EXIT_FAILED=1 EXIT_USAGE=2
# Matches postgres:17 pin in docker-compose.yml and tools/wal/Dockerfile.
readonly VOLUME_COPY_IMAGE='postgres:17@sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3'

export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
unset LUDY_CONTEXT_TOKEN_KEY CROVE_CONTEXT_TOKEN_KEY

DEPLOY_DIR="${LUDY_DEPLOY_DIR:-${CROVE_DEPLOY_DIR:-/opt/crove}}"
ENV_FILE="${LUDY_ENV_FILE:-${CROVE_ENV_FILE:-}}"
OVERLAY_DIR=''
SMOKE_URL=''
WAIT_TIMEOUT="${LUDY_WAIT_TIMEOUT:-${CROVE_WAIT_TIMEOUT:-600}}"
READY_TIMEOUT="${LUDY_READY_TIMEOUT:-${CROVE_READY_TIMEOUT:-300}}"
WORKER_SETTLE="${LUDY_WORKER_SETTLE:-${CROVE_WORKER_SETTLE:-15}}"

log() { printf '[cutover] %s\n' "$*" 2>/dev/null || true; }
err() { printf '[cutover] ERROR: %s\n' "$*" >&2 2>/dev/null || true; }
die() {
  err "$2"
  exit "$1"
}

valid_abs_path() {
  local re='^(/[A-Za-z0-9._/@+-]*|[A-Za-z]:/[A-Za-z0-9._/@+-]*)$'
  [ -n "$1" ] || return 1
  [[ "$1" != *..* ]] || return 1
  [[ "$1" =~ $re ]]
}

valid_smoke_url() {
  local re='^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9._~/-]*)?$'
  [[ "$1" =~ $re ]]
}

OPT_SHIFT=0
parse_common_option() {
  case "$1" in
    --dir | --env-file | --overlay-dir | --smoke-url)
      (($# >= 2)) || die "$EXIT_USAGE" "$1 requires a value"
      OPT_SHIFT=2
      case "$1" in
        --dir) DEPLOY_DIR="$2" ;;
        --env-file) ENV_FILE="$2" ;;
        --overlay-dir) OVERLAY_DIR="$2" ;;
        --smoke-url) SMOKE_URL="$2" ;;
      esac
      ;;
    *) OPT_SHIFT=0 ;;
  esac
}

require_paths() {
  local need_overlay="${1:-0}"
  valid_abs_path "$DEPLOY_DIR" || die "$EXIT_USAGE" "--dir must be a clean absolute path: '$DEPLOY_DIR'"
  [ -n "$ENV_FILE" ] || ENV_FILE="$DEPLOY_DIR/.env"
  valid_abs_path "$ENV_FILE" || die "$EXIT_USAGE" "--env-file must be a clean absolute path: '$ENV_FILE'"
  if [ "$need_overlay" = 1 ]; then
    valid_abs_path "$OVERLAY_DIR" || die "$EXIT_USAGE" "--overlay-dir must be a clean absolute path: '$OVERLAY_DIR'"
  elif [ -n "$OVERLAY_DIR" ]; then
    valid_abs_path "$OVERLAY_DIR" || die "$EXIT_USAGE" "--overlay-dir must be a clean absolute path: '$OVERLAY_DIR'"
  fi
  if [ -n "$SMOKE_URL" ]; then
    valid_smoke_url "$SMOKE_URL" || die "$EXIT_USAGE" "--smoke-url must be an http(s) URL: '$SMOKE_URL'"
  fi
  [ -f "$ENV_FILE" ] || die "$EXIT_USAGE" "env file not found: $ENV_FILE"
  if [ "$need_overlay" = 1 ]; then
    [ -d "$OVERLAY_DIR" ] || die "$EXIT_USAGE" "--overlay-dir not found: $OVERLAY_DIR"
  fi
}

require_docker_compose() {
  command -v docker >/dev/null || die "$EXIT_USAGE" 'docker is not installed'
  command -v curl >/dev/null || die "$EXIT_USAGE" 'curl is not installed'
  local v major minor num_re='^[0-9]+$'
  v="$(docker compose version --short 2>/dev/null)" || die "$EXIT_USAGE" 'docker compose plugin is required'
  v="${v#v}"
  major="${v%%.*}"
  minor="${v#*.}"
  minor="${minor%%.*}"
  [[ "$major" =~ $num_re && "$minor" =~ $num_re ]] || die "$EXIT_USAGE" "unexpected docker compose version: $v"
  ((major > 2 || (major == 2 && minor >= 24))) || die "$EXIT_USAGE" "docker compose v2.24 or newer is required (found $v)"
}

state_dir() { printf '%s/.deploy' "$DEPLOY_DIR"; }

LOCK_HELD=0
READY_URL=''
CREATED_LUDY_VOLUMES=()
LUDY_VOLUMES_COMMITTED=0
STAGE_DIR=''
ROLLBACK_ARMED=0
ROLLBACK_BACKUP_DIR=''
ROLLBACK_OLD_PROJECT='crove'
WAL_ROLLBACK_ARMED=0
WAL_ROLLBACK_ENV=''
WAL_ROLLBACK_COMPOSE=''
WAL_ROLLBACK_PROJECT=''
WAL_ROLLBACK_STANZA=''
TEMP_FILES=()

cleanup() {
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "${ROLLBACK_ARMED:-0}" = 1 ]; then
    rollback_cutover_stack || true
  fi
  if [ "$rc" -ne 0 ] && [ "${WAL_ROLLBACK_ARMED:-0}" = 1 ]; then
    rollback_switch_wal || true
  fi
  local f
  for f in "${TEMP_FILES[@]+"${TEMP_FILES[@]}"}"; do
    if [ -n "$f" ] && [ -f "$f" ]; then rm -f "$f"; fi
  done
  if [ -n "${STAGE_DIR:-}" ] && [ -d "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR"; fi
  if [ "$LOCK_HELD" = 1 ]; then rm -rf "$(state_dir)/lock"; fi
}
trap cleanup EXIT

stage_overlays() {
  local stamp="$1"
  STAGE_DIR="$(state_dir)/cutover-stage-$stamp"
  (
    umask 077
    rm -rf "$STAGE_DIR"
    mkdir -p "$STAGE_DIR"
    if [ -f "$OVERLAY_DIR/deploy.sh" ]; then cp "$OVERLAY_DIR/deploy.sh" "$STAGE_DIR/deploy.sh"; fi
    if [ -d "$OVERLAY_DIR/caddy" ]; then cp -R "$OVERLAY_DIR/caddy" "$STAGE_DIR/caddy"; fi
    if [ -d "$OVERLAY_DIR/backup" ]; then cp -R "$OVERLAY_DIR/backup" "$STAGE_DIR/backup"; fi
    if [ -d "$OVERLAY_DIR/wal" ]; then cp -R "$OVERLAY_DIR/wal" "$STAGE_DIR/wal"; fi
  )
  chmod 700 "$STAGE_DIR"
}

acquire_lock() {
  (umask 077 && mkdir -p "$(state_dir)") && chmod 700 "$(state_dir)"
  local lock pid
  lock="$(state_dir)/lock"
  if ! mkdir "$lock" 2>/dev/null; then
    pid="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      die "$EXIT_USAGE" "another deploy or cutover (pid $pid) is running"
    fi
    if [ -z "$pid" ] && [ -z "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
      die "$EXIT_USAGE" 'another deploy or cutover is starting'
    fi
    log "removing stale lock left by pid ${pid:-unknown}"
    rm -rf "$lock"
    mkdir "$lock" || die "$EXIT_USAGE" "cannot acquire lock $lock"
  fi
  printf '%s\n' "$$" >"$lock/pid"
  LOCK_HELD=1
}

# Parses multiline quoted values reliably across .env scanning passes (#3972).
CUTOVER_OPEN_QUOTE=''
dotenv_rhs_open_quote() {
  local value="${1#"${1%%[![:space:]]*}"}"
  local q='' len=0 i=1 c='' bs=''
  CUTOVER_OPEN_QUOTE=''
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
  CUTOVER_OPEN_QUOTE="$q"
  return 0
}

dotenv_line_closes_quote() {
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

# Reads the effective last non-comment assignment for an environment variable key (names allowlisted only).
env_last_value() {
  local key="$1" file="${2:-$ENV_FILE}" line raw val='' in_quote=''
  local assign_re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$'
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ -n "$in_quote" ]; then
      if dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; fi
      continue
    fi
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ $assign_re ]]; then
      if [ "${BASH_REMATCH[2]}" = "$key" ]; then
        raw="${BASH_REMATCH[3]}"
        raw="${raw#"${raw%%[![:space:]]*}"}"
        if dotenv_rhs_open_quote "$raw"; then
          in_quote="$CUTOVER_OPEN_QUOTE"
          continue
        fi
        case "$raw" in
          \'*) raw="${raw#\'}"; val="${raw%%\'*}" ;;
          \"*) raw="${raw#\"}"; val="${raw%%\"*}" ;;
          *)
            raw="${raw%%[[:space:]]#*}"
            val="${raw%"${raw##*[![:space:]]}"}"
            ;;
        esac
      elif dotenv_rhs_open_quote "${BASH_REMATCH[3]}"; then
        in_quote="$CUTOVER_OPEN_QUOTE"
      fi
    fi
  done <"$file"
  printf '%s' "$val"
}

env_or_default() {
  local v
  v="$(env_last_value "$1")"
  printf '%s' "${v:-$2}"
}

COMPOSE_FILE_ITEMS=()
COMPOSE_FILE_RAW=''

# Parses COMPOSE_FILE and COMPOSE_PATH_SEPARATOR from $ENV_FILE via eval_dotenv_key (#3972).
# Returns 0 on success (populating COMPOSE_FILE_RAW and COMPOSE_FILE_ITEMS), or 2 on dotenv parse error.
parse_compose_file_items() {
  local cf='' sep='' rest='' item='' done_split=0
  COMPOSE_FILE_ITEMS=()
  COMPOSE_FILE_RAW=''
  if ! cf="$(eval_dotenv_key "$ENV_FILE" COMPOSE_FILE 1 2>/dev/null)"; then
    return 2
  fi
  COMPOSE_FILE_RAW="$cf"
  if ! sep="$(eval_dotenv_key "$ENV_FILE" COMPOSE_PATH_SEPARATOR 1 2>/dev/null)"; then
    return 2
  fi
  [ -n "$sep" ] || sep="${COMPOSE_PATH_SEPARATOR:-:}"
  [ -n "$cf" ] || return 0
  rest="$cf"
  while ((done_split == 0)); do
    case "$rest" in
      *"$sep"*)
        item="${rest%%"$sep"*}"
        rest="${rest#*"$sep"}"
        ;;
      *)
        item="$rest"
        done_split=1
        ;;
    esac
    item="${item#"${item%%[![:space:]]*}"}"
    item="${item%"${item##*[![:space:]]}"}"
    [ -n "$item" ] || continue
    COMPOSE_FILE_ITEMS+=("$item")
  done
  return 0
}

env_compose_file_lists() {
  local base="$1" item=''
  parse_compose_file_items || return 1
  [ -n "$COMPOSE_FILE_RAW" ] || return 1
  for item in "${COMPOSE_FILE_ITEMS[@]+"${COMPOSE_FILE_ITEMS[@]}"}"; do
    if [ "$item" = "$base" ] || [[ "$item" == */"$base" ]]; then
      return 0
    fi
  done
  return 1
}

pilot_layout() {
  env_compose_file_lists compose.pilot.yml
}

# Normalizes a Compose file path item against $DEPLOY_DIR without collapsing subdirectories into basenames (#3972).
cutover_norm_compose_path() {
  local item="$1" dir_norm="${DEPLOY_DIR%/}" p=''
  [ -n "$dir_norm" ] || dir_norm='/'
  if [[ "$item" == /* ]]; then p="$item"; else p="$dir_norm/$item"; fi
  while [[ "$p" == */./* ]]; do p="${p//\/.\///}"; done
  while [[ "$p" == */. ]]; do p="${p%/.}"; done
  while [[ "$p" == *//* ]]; do p="${p//\/\///}"; done
  [ -n "$p" ] || p='/'
  printf '%s' "$p"
}

# Resolves an overlay compose file (such as compose.pilot.yml or compose.wal.yml) from COMPOSE_FILE in $ENV_FILE
# or optionally falls back to $DEPLOY_DIR/<basename>. Returns 1 if not active, or 2 if COMPOSE_FILE parse fails /
# names it and the resolved file does not exist on disk.
resolve_compose_overlay() {
  local base="$1" fallback="${2:-fallback}" item='' resolved='' rc=0
  parse_compose_file_items || rc=$?
  if ((rc == 2)); then
    return 2
  fi
  if [ -n "$COMPOSE_FILE_RAW" ]; then
    for item in "${COMPOSE_FILE_ITEMS[@]+"${COMPOSE_FILE_ITEMS[@]}"}"; do
      resolved="$(cutover_norm_compose_path "$item")"
      if [ "$item" = "$base" ] || [ "${resolved##*/}" = "$base" ]; then
        [ -f "$resolved" ] || return 2
        printf '%s' "$resolved"
        return 0
      fi
    done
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

resolve_pilot_compose_file() {
  resolve_compose_overlay compose.pilot.yml fallback
}

# Exports release image variables from the active release so compose.host.yml references resolve identically to deploy.sh.
RELEASE_BUILD=''
export_release_images() {
  local current='' rel_file
  if [ -f "$(state_dir)/current" ]; then
    current="$(cat "$(state_dir)/current" 2>/dev/null || true)"
  fi
  [ -n "$current" ] || return 0
  rel_file="$DEPLOY_DIR/releases/$current/release.env"
  [ -f "$rel_file" ] || return 0
  local img ext med bld
  img="$(sed -n 's/^IMAGE=//p' "$rel_file" | head -n 1)"
  ext="$(sed -n 's/^EXTRACT_IMAGE=//p' "$rel_file" | head -n 1)"
  med="$(sed -n 's/^MEDIA_IMAGE=//p' "$rel_file" | head -n 1)"
  bld="$(sed -n 's/^BUILD=//p' "$rel_file" | head -n 1)"
  RELEASE_BUILD="$bld"
  if [ -n "$img" ]; then export LUDY_IMAGE="$img" CROVE_IMAGE="$img"; fi
  if [ -n "$ext" ]; then export LUDY_EXTRACT_IMAGE="$ext" CROVE_EXTRACT_IMAGE="$ext"; fi
  if [ -n "$med" ]; then export LUDY_MEDIA_IMAGE="$med" CROVE_MEDIA_IMAGE="$med"; fi
}

DC_COMPOSE_FILES=()
COMPOSE_FILES_ERR=''

# Inserts $new_path at 0-based index $ins_idx inside DC_COMPOSE_FILES (appends if $ins_idx >= length). Bash 3.2-safe.
insert_dc_compose_file_at() {
  local ins_idx="$1" new_path="$2" i inserted=0
  local updated=()
  for ((i = 0; i < ${#DC_COMPOSE_FILES[@]}; i++)); do
    if ((inserted == 0 && i == ins_idx)); then
      updated+=("$new_path")
      inserted=1
    fi
    updated+=("${DC_COMPOSE_FILES[$i]}")
  done
  if ((inserted == 0)); then
    updated+=("$new_path")
  fi
  DC_COMPOSE_FILES=("${updated[@]}")
}

# Resolves the ordered Compose file list matching Docker Compose semantics (`COMPOSE_FILE` or standard defaults) (#3972).
# Returns 0 on success (populating DC_COMPOSE_FILES), or 2 with COMPOSE_FILES_ERR describing the missing/invalid file.
build_compose_file_args() {
  local item='' resolved='' base='' has_override=0 has_wal=0 pilot_idx=-1 host_idx=-1 idx=0 ins_idx=0
  DC_COMPOSE_FILES=()
  COMPOSE_FILES_ERR=''
  if ! parse_compose_file_items; then
    COMPOSE_FILES_ERR="cannot parse $ENV_FILE while resolving COMPOSE_FILE"
    return 2
  fi
  if [ -n "$COMPOSE_FILE_RAW" ]; then
    for item in "${COMPOSE_FILE_ITEMS[@]+"${COMPOSE_FILE_ITEMS[@]}"}"; do
      resolved="$(cutover_norm_compose_path "$item")"
      base="${resolved##*/}"
      if [ ! -f "$resolved" ]; then
        if [ "$base" = compose.pilot.yml ]; then
          COMPOSE_FILES_ERR="COMPOSE_FILE lists compose.pilot.yml but the file does not exist under $DEPLOY_DIR"
        elif [ "$base" = compose.wal.yml ]; then
          COMPOSE_FILES_ERR="COMPOSE_FILE references compose.wal.yml but the file does not exist under $DEPLOY_DIR"
        elif [ "$base" = compose.host.yml ]; then
          COMPOSE_FILES_ERR="COMPOSE_FILE references compose.host.yml but the file does not exist under $DEPLOY_DIR"
        else
          COMPOSE_FILES_ERR="COMPOSE_FILE references $item but the file does not exist ($resolved)"
        fi
        return 2
      fi
      DC_COMPOSE_FILES+=("$resolved")
      if [ "$base" = docker-compose.override.yml ]; then
        has_override=1
      elif [ "$base" = compose.wal.yml ]; then
        has_wal=1
      elif [ "$base" = compose.pilot.yml ]; then
        pilot_idx="$idx"
      elif [ "$base" = compose.host.yml ]; then
        host_idx="$idx"
      fi
      idx=$((idx + 1))
    done
    if ((${#DC_COMPOSE_FILES[@]} == 0)); then
      COMPOSE_FILES_ERR="COMPOSE_FILE in $ENV_FILE resolved to an empty file list"
      return 2
    fi
    if ((has_override == 0)) && [ -f "$DEPLOY_DIR/docker-compose.override.yml" ] && grep -q 'Generated by tools/deploy/deploy.sh' "$DEPLOY_DIR/docker-compose.override.yml" 2>/dev/null; then
      if ((pilot_idx >= 0)); then ins_idx=$((pilot_idx + 1)); else ins_idx=1; fi
      insert_dc_compose_file_at "$ins_idx" "$DEPLOY_DIR/docker-compose.override.yml"
      if ((host_idx >= 0 && host_idx >= ins_idx)); then host_idx=$((host_idx + 1)); fi
    fi
    if ((has_wal == 0)) && [ -f "$DEPLOY_DIR/compose.wal.yml" ]; then
      if ((host_idx >= 0)); then
        insert_dc_compose_file_at "$host_idx" "$DEPLOY_DIR/compose.wal.yml"
      else
        DC_COMPOSE_FILES+=("$DEPLOY_DIR/compose.wal.yml")
      fi
    fi
    return 0
  fi

  if [ ! -f "$DEPLOY_DIR/docker-compose.yml" ]; then
    COMPOSE_FILES_ERR="missing $DEPLOY_DIR/docker-compose.yml"
    return 2
  fi
  DC_COMPOSE_FILES+=("$DEPLOY_DIR/docker-compose.yml")
  if [ -f "$DEPLOY_DIR/docker-compose.override.yml" ]; then DC_COMPOSE_FILES+=("$DEPLOY_DIR/docker-compose.override.yml"); fi
  if [ -f "$DEPLOY_DIR/compose.wal.yml" ]; then DC_COMPOSE_FILES+=("$DEPLOY_DIR/compose.wal.yml"); fi
  if [ -f "$DEPLOY_DIR/compose.host.yml" ]; then DC_COMPOSE_FILES+=("$DEPLOY_DIR/compose.host.yml"); fi
  return 0
}

dc_proj() {
  local proj="$1" f
  shift
  build_compose_file_args || {
    err "$COMPOSE_FILES_ERR"
    return 1
  }
  local args=(compose --project-name "$proj" --project-directory "$DEPLOY_DIR" --env-file "$ENV_FILE")
  for f in "${DC_COMPOSE_FILES[@]}"; do
    args+=(-f "$f")
  done
  docker "${args[@]}" "$@"
}

# Fixed mapping from legacy CROVE_* variables to LUDY_*. Keep parallel arrays for Bash 3.2 compatibility.
readonly CROVE_OLD_KEYS=(
  CROVE_DOMAIN
  CROVE_UPSTREAM
  CROVE_MODULES
  CROVE_APP_DB_PASSWORD
  CROVE_WORKER_DB_PASSWORD
  CROVE_PROBER_DB_PASSWORD
  CROVE_REPORTER_DB_PASSWORD
  CROVE_CONTEXT_TOKEN_KEY
  CROVE_SHARED_DATABASE
  CROVE_ALLOW_ALL_IN_ONE
  CROVE_DIR
  CROVE_DEPLOY_DIR
  CROVE_ENV_FILE
  CROVE_KEEP_RELEASES
  CROVE_KEEP_ENV_BACKUPS
  CROVE_WORKER_SETTLE
  CROVE_READY_TIMEOUT
  CROVE_WAIT_TIMEOUT
  CROVE_SMOKE_POLL_SECONDS
  CROVE_SMOKE_URL
  CROVE_APP_BUILD_POLL
  CROVE_APP_BUILD_TIMEOUT
  CROVE_IMAGE
  CROVE_EXTRACT_IMAGE
  CROVE_MEDIA_IMAGE
)

readonly CROVE_NEW_KEYS=(
  LUDY_DOMAIN
  LUDY_UPSTREAM
  LUDY_MODULES
  LUDY_APP_DB_PASSWORD
  LUDY_WORKER_DB_PASSWORD
  LUDY_PROBER_DB_PASSWORD
  LUDY_REPORTER_DB_PASSWORD
  LUDY_CONTEXT_TOKEN_KEY
  LUDY_SHARED_DATABASE
  LUDY_ALLOW_ALL_IN_ONE
  LUDY_DIR
  LUDY_DEPLOY_DIR
  LUDY_ENV_FILE
  LUDY_KEEP_RELEASES
  LUDY_KEEP_ENV_BACKUPS
  LUDY_WORKER_SETTLE
  LUDY_READY_TIMEOUT
  LUDY_WAIT_TIMEOUT
  LUDY_SMOKE_POLL_SECONDS
  LUDY_SMOKE_URL
  LUDY_APP_BUILD_POLL
  LUDY_APP_BUILD_TIMEOUT
  LUDY_IMAGE
  LUDY_EXTRACT_IMAGE
  LUDY_MEDIA_IMAGE
)

key_map_index() {
  local needle="$1" i
  for ((i = 0; i < ${#CROVE_OLD_KEYS[@]}; i++)); do
    if [ "${CROVE_OLD_KEYS[$i]}" = "$needle" ]; then
      printf '%s' "$i"
      return 0
    fi
  done
  return 1
}

target_map_index() {
  local needle="$1" i
  for ((i = 0; i < ${#CROVE_NEW_KEYS[@]}; i++)); do
    if [ "${CROVE_NEW_KEYS[$i]}" = "$needle" ]; then
      printf '%s' "$i"
      return 0
    fi
  done
  return 1
}

# Rewrites crove_<role>: in DB URLs and retired internal service hostnames (crove-media / crove-extract) without altering external URLs or secrets.
rewrite_legacy_url_rhs() {
  local key="$1" rhs="$2" lead='' trimmed scheme role svc rest
  local db_url_re='^(["'\'']?(postgres|postgresql)://)crove_(app|worker|prober|reporter|tenant|admin):(.*)$'
  local svc_dq_re='^("https?://)crove-(media|extract)((:[0-9]+)?([/?][^"]*)?"([[:space:]]+#.*)?[[:space:]]*)$'
  local svc_sq_re="^('https?://)crove-(media|extract)((:[0-9]+)?([/?][^']*)?'([[:space:]]+#.*)?[[:space:]]*)$"
  local svc_uq_re='^(https?://)crove-(media|extract)((:[0-9]+)?([/?][^[:space:]]*)?([[:space:]]+#.*)?[[:space:]]*)$'
  lead="${rhs%%[![:space:]]*}"
  trimmed="${rhs#"$lead"}"
  case "$key" in
    DATABASE_URL | WORKER_DATABASE_URL | PROBER_DATABASE_URL | REPORTER_DATABASE_URL)
      if [[ "$trimmed" =~ $db_url_re ]]; then
        scheme="${BASH_REMATCH[1]}"
        role="${BASH_REMATCH[3]}"
        rest="${BASH_REMATCH[4]}"
        printf '%s%sludy_%s:%s' "$lead" "$scheme" "$role" "$rest"
        return 0
      fi
      ;;
    MEDIA_URL | EXTRACT_URL)
      local want_svc=''
      if [ "$key" = MEDIA_URL ]; then want_svc=media; else want_svc=extract; fi
      if [[ "$trimmed" =~ $svc_dq_re ]] || [[ "$trimmed" =~ $svc_sq_re ]] || [[ "$trimmed" =~ $svc_uq_re ]]; then
        scheme="${BASH_REMATCH[1]}"
        svc="${BASH_REMATCH[2]}"
        rest="${BASH_REMATCH[3]}"
        if [ "$svc" = "$want_svc" ]; then
          printf '%s%sludy-%s%s' "$lead" "$scheme" "$svc" "$rest"
          return 0
        fi
      fi
      ;;
  esac
  printf '%s' "$rhs"
}

rewrite_db_url_rhs() {
  rewrite_legacy_url_rhs "$1" "$2"
}

# Normalizes a raw PGDATA path to a validated relative subdir under /var/lib/postgresql/data (empty = mount root) (#3972).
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
      case "/$sub/" in
        */../* | */./* | *//* | *[!A-Za-z0-9._/-]*)
          return 1
          ;;
      esac
      printf '%s' "$sub"
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

HASH_BIN=''
hash_stdin_sha256() {
  if [ -z "$HASH_BIN" ]; then
    if command -v sha256sum >/dev/null 2>&1; then
      HASH_BIN=sha256sum
    elif command -v shasum >/dev/null 2>&1; then
      HASH_BIN='shasum -a 256'
    else
      die "$EXIT_FAILED" 'sha256sum or shasum is required to verify env rewrite safely'
    fi
  fi
  if [ "$HASH_BIN" = sha256sum ]; then
    sha256sum | cut -d' ' -f1
  else
    shasum -a 256 | cut -d' ' -f1
  fi
}

dotenv_lookup() {
  local name="$1"
  local set_ref="__DE_S_${name}" val_ref="__DE_V_${name}"
  if [ "$name" != COMPOSE_PROJECT_NAME ]; then
    case $'\n'"${__DE_EXPORTED_NAMES:-}"$'\n' in
      *$'\n'"$name"$'\n'*)
        DOTENV_LOOKUP_SET=1
        DOTENV_LOOKUP_VAL="${!name-}"
        return 0
        ;;
    esac
  fi
  if [ "${!set_ref-0}" = 1 ]; then
    DOTENV_LOOKUP_SET=1
    DOTENV_LOOKUP_VAL="${!val_ref-}"
    return 0
  fi
  DOTENV_LOOKUP_SET=0
  DOTENV_LOOKUP_VAL=''
}

dotenv_interpolate() {
  local s="$1" file="$2" lineno="$3" cur_key="$4"
  local out='' i=0 len="${#1}" rest name op word val depth j body rlen is_set
  while [ "$i" -lt "$len" ]; do
    if [ "${s:i:1}" != '$' ]; then
      out="${out}${s:i:1}"
      i=$((i + 1))
      continue
    fi
    rest="${s:i+1}"
    if [[ "$rest" == '$'* ]]; then
      out="${out}\$"
      i=$((i + 2))
    elif [[ "$rest" =~ ^([A-Za-z_][A-Za-z0-9_]*) ]]; then
      name="${BASH_REMATCH[1]}"
      dotenv_lookup "$name"
      out="${out}${DOTENV_LOOKUP_VAL}"
      i=$((i + 1 + ${#name}))
    elif [[ "$rest" != '{'* ]]; then
      out="${out}\$"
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
      if [ "$depth" -ne 0 ]; then
        err "$file line $lineno ($cur_key): unclosed \${ interpolation"
        return 1
      fi
      body="${rest:1:j-1}"
      local ref_re='^([A-Za-z_][A-Za-z0-9_]*)((:?[-+?])(.*))?$'
      if ! [[ "$body" =~ $ref_re ]]; then
        err "$file line $lineno ($cur_key): invalid variable interpolation"
        return 1
      fi
      name="${BASH_REMATCH[1]}"
      op="${BASH_REMATCH[3]-}"
      word="${BASH_REMATCH[4]-}"
      dotenv_lookup "$name"
      val="$DOTENV_LOOKUP_VAL"
      is_set="$DOTENV_LOOKUP_SET"
      case "$op" in
        ':-') [ -n "$val" ] || { dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DOTENV_REPLY"; } ;;
        '-') [ "$is_set" = 1 ] || { dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DOTENV_REPLY"; } ;;
        ':+') if [ -n "$val" ]; then dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DOTENV_REPLY"; fi ;;
        '+') if [ "$is_set" = 1 ]; then dotenv_interpolate "$word" "$file" "$lineno" "$cur_key" || return 1; val="$DOTENV_REPLY"; else val=''; fi ;;
        ':?')
          if [ -z "$val" ]; then
            err "$file line $lineno ($cur_key): required variable $name is unset or empty"
            return 1
          fi
          ;;
        '?')
          if [ "$is_set" != 1 ]; then
            err "$file line $lineno ($cur_key): required variable $name is unset"
            return 1
          fi
          ;;
      esac
      out="${out}${val}"
      i=$((i + 2 + j))
    fi
  done
  DOTENV_REPLY="$out"
}

dotenv_parse_rhs() {
  local raw="$1" file="$2" lineno="$3" cur_key="$4"
  local value rest trail='' out='' i c nc len bs=''
  printf -v bs '%b' '\134'
  value="${raw#"${raw%%[![:space:]]*}"}"
  case "$value" in
    \'*)
      len="${#value}"
      out=''
      for ((i = 1; i < len; i++)); do
        c="${value:i:1}"
        if [ "$c" = "$bs" ]; then
          if [ $((i + 1)) -lt "$len" ]; then
            i=$((i + 1))
            nc="${value:i:1}"
            if [ "$nc" = "'" ]; then
              out="${out}'"
            else
              out="${out}${bs}${nc}"
            fi
          else
            out="${out}${bs}"
          fi
        elif [ "$c" = "'" ]; then
          trail="${value:i+1}"
          break
        else
          out="${out}${c}"
        fi
      done
      if [ "$i" -ge "$len" ]; then
        return 2
      fi
      ;;
    \"*)
      len="${#value}"
      out=''
      for ((i = 1; i < len; i++)); do
        c="${value:i:1}"
        if [ "$c" = "$bs" ]; then
          i=$((i + 1))
          [ "$i" -lt "$len" ] || break
          nc="${value:i:1}"
          case "$nc" in
            n) out="${out}"$'\n' ;;
            t) out="${out}"$'\t' ;;
            r) out="${out}"$'\r' ;;
            '"') out="${out}\"" ;;
            '$') out="${out}\$\$" ;;
            *)
              if [ "$nc" = "$bs" ]; then
                out="${out}${bs}"
              else
                out="${out}${bs}${nc}"
              fi
              ;;
          esac
        elif [ "$c" = '"' ]; then
          trail="${value:i+1}"
          break
        else
          out="${out}${c}"
        fi
      done
      if [ "$i" -ge "$len" ]; then
        return 2
      fi
      dotenv_interpolate "$out" "$file" "$lineno" "$cur_key" || return 1
      out="$DOTENV_REPLY"
      ;;
    *)
      value="${value%%[[:space:]]#*}"
      value="${value%"${value##*[![:space:]]}"}"
      dotenv_interpolate "$value" "$file" "$lineno" "$cur_key" || return 1
      out="$DOTENV_REPLY"
      trail=''
      ;;
  esac
  if ! [[ "$trail" =~ ^([[:space:]]+#.*|[[:space:]]*)$ ]]; then
    err "$file line $lineno ($cur_key): unexpected trailing text after closing quote"
    return 1
  fi
  DOTENV_REPLY="$out"
}

# Evaluates dotenv assignments top-to-bottom and outputs hashed state summaries (never plaintext values) (#3972).
# When $use_os_env=0, ignores caller OS environment variables (simulating a clean `docker compose up` from dotenv only).
# When $ignore_legacy=1, evaluates effective values under post-cutover Stage 7 Compose (which ignores retired CROVE_*).
eval_dotenv_state() {
  local src_path="$1" normalize_urls="${2:-0}" use_os_env="${3:-1}" ignore_legacy="${4:-0}"
  (
    set -euo pipefail
    local assign_re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$'
    local lineno=0 start_lineno=0 parse_rc=0 line next_line key rhs seen_keys='' i
    [ -r "$1" ] || exit 1
    if [ "$use_os_env" = 1 ]; then
      __DE_EXPORTED_NAMES="$(env | sed -n -E 's/^([A-Za-z_][A-Za-z0-9_]*)=.*/\1/p')" || exit 1
    else
      __DE_EXPORTED_NAMES=''
    fi
    while IFS= read -r line || [ -n "$line" ]; do
      lineno=$((lineno + 1))
      line="${line%$'\r'}"
      [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
      [[ "$line" =~ $assign_re ]] || continue
      start_lineno="$lineno"
      key="${BASH_REMATCH[2]}"
      rhs="${BASH_REMATCH[3]}"
      while :; do
        parse_rc=0
        dotenv_parse_rhs "$rhs" "$src_path" "$start_lineno" "$key" || parse_rc=$?
        if ((parse_rc == 0)); then
          break
        elif ((parse_rc == 2)); then
          if ! IFS= read -r next_line && [ -z "$next_line" ]; then
            err "$src_path line $start_lineno ($key): unclosed quoted value"
            exit 1
          fi
          lineno=$((lineno + 1))
          next_line="${next_line%$'\r'}"
          rhs="${rhs}"$'\n'"${next_line}"
        else
          exit 1
        fi
      done
      printf -v "__DE_S_${key}" '%s' 1 || exit 1
      printf -v "__DE_V_${key}" '%s' "$DOTENV_REPLY" || exit 1
      if [ "$key" != COMPOSE_PROJECT_NAME ] && ! key_map_index "$key" >/dev/null && ! target_map_index "$key" >/dev/null; then
        case $'\n'"$seen_keys"$'\n' in
          *$'\n'"$key"$'\n'*) ;;
          *) seen_keys="${seen_keys:+$seen_keys$'\n'}$key" ;;
        esac
      fi
    done <"$1"

    for ((i = 0; i < ${#CROVE_NEW_KEYS[@]}; i++)); do
      local new_k="${CROVE_NEW_KEYS[$i]}" old_k="${CROVE_OLD_KEYS[$i]}"
      local os_ref="__DE_S_${old_k}" ov_ref="__DE_V_${old_k}"
      local n_val='' o_val='' n_eff=0 o_eff=0 o_file_eff=0 eff_nonempty=0 eff_val='' eff_hash=''
      DOTENV_LOOKUP_SET=0
      DOTENV_LOOKUP_VAL=''
      dotenv_lookup "$new_k"
      n_val="$DOTENV_LOOKUP_VAL"
      if [ -n "$n_val" ]; then n_eff=1; fi
      if [ "${!os_ref-0}" = 1 ] && [ -n "${!ov_ref-}" ]; then o_file_eff=1; fi
      if ((ignore_legacy == 0)); then
        DOTENV_LOOKUP_SET=0
        DOTENV_LOOKUP_VAL=''
        dotenv_lookup "$old_k"
        o_val="$DOTENV_LOOKUP_VAL"
        if [ -n "$o_val" ]; then o_eff=1; fi
      fi
      if ((n_eff)); then
        eff_val="$n_val"
        eff_nonempty=1
      elif ((o_eff)); then
        eff_val="$o_val"
        eff_nonempty=1
      fi
      eff_hash="$(printf '%s' "$eff_val" | hash_stdin_sha256)" || exit 1
      [ -n "$eff_hash" ] || exit 1
      printf 'P|%s|%s|%s|%s|%s\n' "$i" "$n_eff" "$o_file_eff" "$eff_nonempty" "$eff_hash"
    done

    while IFS= read -r key; do
      [ -n "$key" ] || continue
      local val='' norm_val='' hash=''
      DOTENV_LOOKUP_SET=0
      DOTENV_LOOKUP_VAL=''
      dotenv_lookup "$key"
      val="$DOTENV_LOOKUP_VAL"
      norm_val="$val"
      if ((normalize_urls)); then
        norm_val="$(rewrite_db_url_rhs "$key" "$val")" || exit 1
      fi
      hash="$(printf '%s' "$norm_val" | hash_stdin_sha256)" || exit 1
      [ -n "$hash" ] || exit 1
      printf 'K|%s|%s\n' "$key" "$hash"
    done <<<"$seen_keys"
  )
}

# Evaluates the effective Compose dotenv value of $target_key in $src_path (after quotes and ${...} expansion) (#3972).
# When $ignore_os_target=1, unsets $target_key in the subshell so caller env does not shadow the file assignment.
# When $use_os_env=0, evaluates purely from $src_path without caller OS environment variables.
eval_dotenv_key() {
  local src_path="$1" target_key="$2" ignore_os_target="${3:-0}" use_os_env="${4:-1}"
  (
    set -euo pipefail
    local assign_re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*[=:](.*)$'
    local lineno=0 start_lineno=0 parse_rc=0 line next_line key rhs
    [ -r "$1" ] || exit 1
    if [ "$ignore_os_target" = 1 ]; then
      unset "$target_key" 2>/dev/null || true
    fi
    if [ "$use_os_env" = 1 ]; then
      __DE_EXPORTED_NAMES="$(env | sed -n -E 's/^([A-Za-z_][A-Za-z0-9_]*)=.*/\1/p')" || exit 1
    else
      __DE_EXPORTED_NAMES=''
    fi
    while IFS= read -r line || [ -n "$line" ]; do
      lineno=$((lineno + 1))
      line="${line%$'\r'}"
      [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
      [[ "$line" =~ $assign_re ]] || continue
      start_lineno="$lineno"
      key="${BASH_REMATCH[2]}"
      rhs="${BASH_REMATCH[3]}"
      while :; do
        parse_rc=0
        dotenv_parse_rhs "$rhs" "$src_path" "$start_lineno" "$key" || parse_rc=$?
        if ((parse_rc == 0)); then
          break
        elif ((parse_rc == 2)); then
          if ! IFS= read -r next_line && [ -z "$next_line" ]; then
            err "$src_path line $start_lineno ($key): unclosed quoted value"
            exit 1
          fi
          lineno=$((lineno + 1))
          next_line="${next_line%$'\r'}"
          rhs="${rhs}"$'\n'"${next_line}"
        else
          exit 1
        fi
      done
      printf -v "__DE_S_${key}" '%s' 1 || exit 1
      printf -v "__DE_V_${key}" '%s' "$DOTENV_REPLY" || exit 1
    done <"$1"
    DOTENV_LOOKUP_SET=0
    DOTENV_LOOKUP_VAL=''
    dotenv_lookup "$target_key"
    printf '%s' "$DOTENV_LOOKUP_VAL"
  )
}

# Pure-bash env rewriter: renames CROVE_* -> LUDY_* preserving Compose `:-` effective values after variable
# interpolation, sets COMPOSE_PROJECT_NAME=ludy once, rewrites crove_<role>: DB URLs, and verifies zero semantic drift.
rewrite_env_file() {
  local src="$1" dst="$2"
  local split_re='^([[:space:]]*(export[[:space:]]+)?)([A-Za-z_][A-Za-z0-9_]*)([[:space:]]*[=:])(.*)$'
  [ -f "$src" ] || die "$EXIT_USAGE" "env source not found: $src"
  local pre_state='' pre_clean='' post_state='' post_clean=''
  pre_state="$(eval_dotenv_state "$src" 1 1 0)" || die "$EXIT_FAILED" "cannot safely evaluate $src for CROVE_* -> LUDY_* env rewrite"
  pre_clean="$(eval_dotenv_state "$src" 1 0 0)" || die "$EXIT_FAILED" "cannot safely evaluate $src in a clean environment without shell-only overrides"

  local ludy_last=() ludy_effective=() crove_last=() crove_effective=() pre_eff_nonempty=() pre_pair_hash=()
  local pre_clean_eff_nonempty=() pre_clean_pair_hash=()
  local i lineno=0 line line_cr cr_seen=0 lf_seen=0 last_compose=0
  for ((i = 0; i < ${#CROVE_NEW_KEYS[@]}; i++)); do
    ludy_last[i]=0
    ludy_effective[i]=0
    crove_last[i]=0
    crove_effective[i]=0
    pre_eff_nonempty[i]=0
    pre_pair_hash[i]=''
    pre_clean_eff_nonempty[i]=0
    pre_clean_pair_hash[i]=''
  done

  local s_kind s_f1 s_f2 s_f3 s_f4 s_f5 pre_other_keys=() pre_other_hashes=() pre_clean_other_keys=() pre_clean_other_hashes=()
  while IFS='|' read -r s_kind s_f1 s_f2 s_f3 s_f4 s_f5; do
    case "$s_kind" in
      P)
        pre_eff_nonempty[s_f1]="$s_f4"
        pre_pair_hash[s_f1]="$s_f5"
        ;;
      K)
        pre_other_keys+=("$s_f1")
        pre_other_hashes+=("$s_f2")
        ;;
    esac
  done <<<"$pre_state"
  while IFS='|' read -r s_kind s_f1 s_f2 s_f3 s_f4 s_f5; do
    case "$s_kind" in
      P)
        ludy_effective[s_f1]="$s_f2"
        crove_effective[s_f1]="$s_f3"
        pre_clean_eff_nonempty[s_f1]="$s_f4"
        pre_clean_pair_hash[s_f1]="$s_f5"
        ;;
      K)
        pre_clean_other_keys+=("$s_f1")
        pre_clean_other_hashes+=("$s_f2")
        ;;
    esac
  done <<<"$pre_clean"

  local in_quote=''
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    if [[ "$line" == *$'\r' ]]; then
      line="${line%$'\r'}"
      cr_seen=$((cr_seen + 1))
    else
      lf_seen=$((lf_seen + 1))
    fi
    if [ -n "$in_quote" ]; then
      if dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; fi
      continue
    fi
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ $split_re ]]; then
      local key="${BASH_REMATCH[3]}" rhs="${BASH_REMATCH[5]}" idx
      if dotenv_rhs_open_quote "$rhs"; then
        in_quote="$CUTOVER_OPEN_QUOTE"
      fi
      if [ "$key" = COMPOSE_PROJECT_NAME ]; then
        last_compose=$lineno
      elif idx="$(target_map_index "$key")"; then
        ludy_last[idx]=$lineno
      elif idx="$(key_map_index "$key")"; then
        crove_last[idx]=$lineno
      fi
    fi
  done <"$src"

  local default_cr=''
  if ((cr_seen > 0 && lf_seen == 0)); then default_cr=$'\r'; fi

  lineno=0
  local wrote_compose=0 skip_cont=0
  in_quote=''
  : >"$dst"
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    if [[ "$line" == *$'\r' ]]; then
      line="${line%$'\r'}"
      line_cr=$'\r'
    else
      line_cr=''
    fi
    if [ -n "$in_quote" ]; then
      if ((skip_cont == 0)); then
        printf '%s%s\n' "$line" "$line_cr" >>"$dst"
      fi
      if dotenv_line_closes_quote "$in_quote" "$line"; then
        in_quote=''
        skip_cont=0
      fi
      continue
    fi
    if [[ ! "$line" =~ ^[[:space:]]*(#.*)?$ ]] && [[ "$line" =~ $split_re ]]; then
      local prefix="${BASH_REMATCH[1]}" key="${BASH_REMATCH[3]}" sep="${BASH_REMATCH[4]}" rhs="${BASH_REMATCH[5]}" idx
      local opens_q=''
      if dotenv_rhs_open_quote "$rhs"; then opens_q="$CUTOVER_OPEN_QUOTE"; fi
      if [ "$key" = COMPOSE_PROJECT_NAME ]; then
        if ((lineno == last_compose)); then
          printf '%sCOMPOSE_PROJECT_NAME=ludy%s\n' "$prefix" "$line_cr" >>"$dst"
          wrote_compose=1
        fi
        if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
        continue
      fi
      if idx="$(target_map_index "$key")"; then
        if ((ludy_effective[idx] == 0 && crove_effective[idx] == 1)); then
          if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
          continue
        fi
      fi
      if idx="$(key_map_index "$key")"; then
        if ((ludy_effective[idx] == 1)); then
          if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
          continue
        elif ((crove_effective[idx] == 1)); then
          if ((lineno != crove_last[idx])); then
            if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
            continue
          fi
        elif ((ludy_last[idx] > 0)) || ((lineno != crove_last[idx])); then
          if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
          continue
        fi
        printf '%s%s%s%s%s\n' "$prefix" "${CROVE_NEW_KEYS[$idx]}" "$sep" "$rhs" "$line_cr" >>"$dst"
        if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=0; fi
        continue
      fi
      local new_rhs
      new_rhs="$(rewrite_db_url_rhs "$key" "$rhs")"
      printf '%s%s%s%s%s\n' "$prefix" "$key" "$sep" "$new_rhs" "$line_cr" >>"$dst"
      if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=0; fi
    else
      printf '%s%s\n' "$line" "$line_cr" >>"$dst"
    fi
  done <"$src"

  if ((wrote_compose == 0)); then
    printf 'COMPOSE_PROJECT_NAME=ludy%s\n' "$default_cr" >>"$dst"
  fi

  post_state="$(eval_dotenv_state "$dst" 0 1 1)" || die "$EXIT_FAILED" "rewritten env file failed validation (check references to retired CROVE_* variables)"
  while IFS='|' read -r s_kind s_f1 s_f2 s_f3 s_f4 s_f5; do
    case "$s_kind" in
      P)
        if ((s_f4 != pre_eff_nonempty[s_f1])) || ((s_f3 != 0)) || [ "$s_f5" != "${pre_pair_hash[$s_f1]}" ]; then
          die "$EXIT_FAILED" "env rewrite would alter effective Compose value for ${CROVE_NEW_KEYS[$s_f1]} under the active shell environment (unset conflicting exported ${CROVE_OLD_KEYS[$s_f1]}/${CROVE_NEW_KEYS[$s_f1]} overrides or persist them in $src before running cutover-stack)"
        fi
        ;;
      K)
        local j
        for ((j = 0; j < ${#pre_other_keys[@]}; j++)); do
          if [ "${pre_other_keys[$j]}" = "$s_f1" ] && [ "${pre_other_hashes[$j]}" != "$s_f2" ]; then
            die "$EXIT_FAILED" "env rewrite would alter effective Compose value for $s_f1 (remove references to retired CROVE_* variables before running cutover-stack)"
          fi
        done
        ;;
    esac
  done <<<"$post_state"

  post_clean="$(eval_dotenv_state "$dst" 0 0 1)" || die "$EXIT_FAILED" "rewritten env file failed clean-environment validation (check references to retired CROVE_* variables or shell-only overrides)"
  while IFS='|' read -r s_kind s_f1 s_f2 s_f3 s_f4 s_f5; do
    case "$s_kind" in
      P)
        if ((s_f4 != pre_clean_eff_nonempty[s_f1])) || ((s_f3 != 0)) || [ "$s_f5" != "${pre_clean_pair_hash[$s_f1]}" ]; then
          die "$EXIT_FAILED" "env rewrite would alter effective Compose value for ${CROVE_NEW_KEYS[$s_f1]} in a clean environment without shell-only overrides; persist the value in $src before running cutover-stack"
        fi
        ;;
      K)
        local j
        for ((j = 0; j < ${#pre_clean_other_keys[@]}; j++)); do
          if [ "${pre_clean_other_keys[$j]}" = "$s_f1" ] && [ "${pre_clean_other_hashes[$j]}" != "$s_f2" ]; then
            die "$EXIT_FAILED" "env rewrite would alter effective Compose value for $s_f1 in a clean environment without shell-only overrides; remove references to retired CROVE_* variables or persist dependencies in $src before running cutover-stack"
          fi
        done
        ;;
    esac
  done <<<"$post_clean"
}

write_env_in_place() {
  local new_content_file="$1"
  [ -w "$ENV_FILE" ] || die "$EXIT_USAGE" "$ENV_FILE must be writable"
  cat "$new_content_file" >"$ENV_FILE" && cmp -s "$new_content_file" "$ENV_FILE"
}

upsert_env_kv_file() {
  local src="$1" dst="$2" k1="${3:-}" v1="${4:-}" k2="${5:-}" v2="${6:-}" k3="${7:-}" v3="${8:-}"
  local split_re='^([[:space:]]*(export[[:space:]]+)?)([A-Za-z_][A-Za-z0-9_]*)([[:space:]]*[=:])(.*)$'
  local line line_cr cr_seen=0 lf_seen=0 s1=0 s2=0 s3=0 in_quote='' skip_cont=0 opens_q=''
  : >"$dst"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *$'\r' ]]; then line="${line%$'\r'}"; line_cr=$'\r'; cr_seen=$((cr_seen + 1)); else line_cr=''; lf_seen=$((lf_seen + 1)); fi
    if [ -n "$in_quote" ]; then
      if ((skip_cont == 0)); then printf '%s%s\n' "$line" "$line_cr" >>"$dst"; fi
      if dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; skip_cont=0; fi
      continue
    fi
    if [[ ! "$line" =~ ^[[:space:]]*(#.*)?$ ]] && [[ "$line" =~ $split_re ]]; then
      local key="${BASH_REMATCH[3]}" prefix="${BASH_REMATCH[1]}" rhs="${BASH_REMATCH[5]}"
      opens_q=''
      if dotenv_rhs_open_quote "$rhs"; then opens_q="$CUTOVER_OPEN_QUOTE"; fi
      if [ -n "$k1" ] && [ "$key" = "$k1" ]; then
        if ((s1 == 0)); then printf '%s%s=%s%s\n' "$prefix" "$k1" "$v1" "$line_cr" >>"$dst"; s1=1; fi
        if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
        continue
      elif [ -n "$k2" ] && [ "$key" = "$k2" ]; then
        if ((s2 == 0)); then printf '%s%s=%s%s\n' "$prefix" "$k2" "$v2" "$line_cr" >>"$dst"; s2=1; fi
        if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
        continue
      elif [ -n "$k3" ] && [ "$key" = "$k3" ]; then
        if ((s3 == 0)); then printf '%s%s=%s%s\n' "$prefix" "$k3" "$v3" "$line_cr" >>"$dst"; s3=1; fi
        if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=1; fi
        continue
      fi
      if [ -n "$opens_q" ]; then in_quote="$opens_q"; skip_cont=0; fi
    fi
    printf '%s%s\n' "$line" "$line_cr" >>"$dst"
  done <"$src"
  local dcr=''
  if ((cr_seen > 0 && lf_seen == 0)); then dcr=$'\r'; fi
  if [ -n "$k1" ] && ((s1 == 0)); then printf '%s=%s%s\n' "$k1" "$v1" "$dcr" >>"$dst"; fi
  if [ -n "$k2" ] && ((s2 == 0)); then printf '%s=%s%s\n' "$k2" "$v2" "$dcr" >>"$dst"; fi
  if [ -n "$k3" ] && ((s3 == 0)); then printf '%s=%s%s\n' "$k3" "$v3" "$dcr" >>"$dst"; fi
}

# Ensures BACKUP_S3_PREFIX evaluates non-empty in clean env by preserving simple ${VAR:-} expressions (updating their
# default to $fallback) rather than overwriting the dynamic expression with a static literal (#3972).
preserve_s3_prefix_default() {
  local src="$1" dst="$2" fallback="$3"
  local split_re='^([[:space:]]*(export[[:space:]]+)?)([A-Za-z_][A-Za-z0-9_]*)([[:space:]]*[=:])(.*)$'
  local lineno=0 last_line=0 line cr_seen=0 lf_seen=0 line_cr='' in_quote=''
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    if [[ "$line" == *$'\r' ]]; then line="${line%$'\r'}"; cr_seen=$((cr_seen + 1)); else lf_seen=$((lf_seen + 1)); fi
    if [ -n "$in_quote" ]; then
      if dotenv_line_closes_quote "$in_quote" "$line"; then in_quote=''; fi
      continue
    fi
    [[ "$line" =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [[ "$line" =~ $split_re ]]; then
      if [ "${BASH_REMATCH[3]}" = BACKUP_S3_PREFIX ]; then
        last_line="$lineno"
      fi
      if dotenv_rhs_open_quote "${BASH_REMATCH[5]}"; then in_quote="$CUTOVER_OPEN_QUOTE"; fi
    fi
  done <"$src"

  if ((last_line == 0)); then
    upsert_env_kv_file "$src" "$dst" BACKUP_S3_PREFIX "$fallback"
    return 0
  fi

  local dq_re='^"([^"]*)"([[:space:]]*#.*|[[:space:]]*)$'
  local sq_re="^'([^']*)'([[:space:]]*#.*|[[:space:]]*)$"
  local var_brace_re='^\$\{([A-Za-z_][A-Za-z0-9_]*)((:-|-)([[:space:]]*))?\}$'
  # shellcheck disable=SC2016
  local var_plain_re='^\$([A-Za-z_][A-Za-z0-9_]*)$'
  local prefix='' sep='=' rhs='' trimmed='' quote='' body='' comment='' new_rhs='' verify=''

  lineno=0
  : >"$dst"
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    if [[ "$line" == *$'\r' ]]; then line="${line%$'\r'}"; line_cr=$'\r'; else line_cr=''; fi
    if ((lineno == last_line)) && [[ "$line" =~ $split_re ]] && [ "${BASH_REMATCH[3]}" = BACKUP_S3_PREFIX ]; then
      prefix="${BASH_REMATCH[1]}"
      sep="${BASH_REMATCH[4]}"
      rhs="${BASH_REMATCH[5]}"
      trimmed="${rhs#"${rhs%%[![:space:]]*}"}"
      quote=''; body=''; comment=''
      if [[ "$trimmed" =~ $dq_re ]]; then
        quote='"'
        body="${BASH_REMATCH[1]}"
        comment="${BASH_REMATCH[2]}"
      elif [[ "$trimmed" =~ $sq_re ]]; then
        quote="'"
        body="${BASH_REMATCH[1]}"
        comment="${BASH_REMATCH[2]}"
      else
        if [[ "$trimmed" =~ ^([[:space:]]*#.*)$ ]]; then
          body=''
          comment=" ${trimmed#"${trimmed%%[![:space:]]*}"}"
        else
          local no_c="${trimmed%%[[:space:]]#*}"
          if [ "$no_c" != "$trimmed" ]; then
            comment="${trimmed#"$no_c"}"
          fi
          body="${no_c%"${no_c##*[![:space:]]}"}"
        fi
      fi
      if [ -z "$body" ]; then
        new_rhs="${fallback}${comment}"
      elif [ "$quote" != "'" ] && [[ "$body" =~ $var_brace_re ]]; then
        new_rhs="${quote}\${${BASH_REMATCH[1]}:-${fallback}}${quote}${comment}"
      elif [ "$quote" != "'" ] && [[ "$body" =~ $var_plain_re ]]; then
        new_rhs="${quote}\${${BASH_REMATCH[1]}:-${fallback}}${quote}${comment}"
      else
        die "$EXIT_FAILED" "BACKUP_S3_PREFIX in $ENV_FILE uses a dynamic expression that evaluates empty in a clean environment; set an explicit fallback (such as \${VAR:-$fallback}) before running cutover-stack"
      fi
      printf '%sBACKUP_S3_PREFIX%s%s%s\n' "$prefix" "$sep" "$new_rhs" "$line_cr" >>"$dst"
      continue
    fi
    printf '%s%s\n' "$line" "$line_cr" >>"$dst"
  done <"$src"

  verify="$(eval_dotenv_key "$dst" BACKUP_S3_PREFIX 1 0 2>/dev/null || true)"
  [ "$verify" = "$fallback" ] || die "$EXIT_FAILED" "cannot preserve safe non-empty default for BACKUP_S3_PREFIX in $dst"
}

detect_active_project() {
  local proj=''
  if proj="$(eval_dotenv_key "$ENV_FILE" COMPOSE_PROJECT_NAME 1 2>/dev/null)"; then
    :
  else
    proj="$(env_last_value COMPOSE_PROJECT_NAME)"
  fi
  if [ -n "$proj" ]; then
    printf '%s' "$proj"
    return 0
  fi
  if grep -q -E '^name:[[:space:]]*ludy[[:space:]]*$' "$DEPLOY_DIR/docker-compose.yml" 2>/dev/null; then
    printf 'ludy'
  else
    printf 'crove'
  fi
}

check_expected_schemas() {
  local proj="$1" schemas non_ludy count
  schemas="$(dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
    "SELECT nspname FROM pg_namespace WHERE nspname ~ '^(crove|ludy)_' ORDER BY 1;")"
  non_ludy="$(printf '%s\n' "$schemas" | grep -E '^crove_' || true)"
  if [ -n "$non_ludy" ]; then
    err "unexpected legacy crove_* schemas remain (deploy v0.3.10 / #3971 first): $non_ludy"
    return 1
  fi
  count="$(printf '%s\n' "$schemas" | grep -cE '^ludy_(ads|crm|finance|hr|jobs|kernel|meetings|meta|notes|projects|sign|social)$' || true)"
  if [ "$count" != 12 ]; then
    err "expected all 12 ludy_* schemas, found $count: $schemas"
    return 1
  fi
  local mig
  mig="$(dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
    "SELECT count(*) FROM ludy_meta.schema_migrations WHERE version = '20270316140000';")"
  [ "$mig" = 1 ] || {
    err 'migration 20270316140000 is not applied yet'
    return 1
  }
}

# Replaces an operator overlay file in $DEPLOY_DIR atomically so root-owned 0644 files can be updated whenever
# $DEPLOY_DIR itself is writable by DEPLOY_USER (matching deploy.sh activate).
copy_into_deploy_dir() {
  local src="$1" dst="$2" dir tmp
  dir="$(dirname "$dst")"
  tmp="$(mktemp "$dir/.cutover-file-tmp-XXXXXX")" || return 1
  TEMP_FILES+=("$tmp")
  cat "$src" >"$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$dst"
}

detect_api_service() {
  local proj="$1" services svc
  services="$(dc_proj "$proj" config --services 2>/dev/null || true)"
  for svc in api ludy crove; do
    if grep -qx "$svc" <<<"$services"; then
      printf '%s' "$svc"
      return 0
    fi
  done
  if pilot_layout; then printf 'api'; else printf 'ludy'; fi
}

is_loopback_url() {
  local url="$1" host_port host
  host_port="${url#*://}"
  host_port="${host_port%%/*}"
  host_port="${host_port%%[?#]*}"
  case "$host_port" in
    \[::1\] | \[::1\]:*) return 0 ;;
  esac
  host="${host_port%%:*}"
  host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
  case "$host" in
    127.0.0.1 | localhost) return 0 ;;
    *) return 1 ;;
  esac
}

wait_local_ready() {
  local proj="$1" force_loopback="${2:-0}" api_svc mapped port url deadline=$((SECONDS + READY_TIMEOUT)) num_re='^[0-9]+$'
  READY_URL=''
  if [ "$force_loopback" != 1 ] && [ -n "$SMOKE_URL" ]; then
    url="${SMOKE_URL%/}"
  else
    api_svc="$(detect_api_service "$proj")"
    mapped="$(dc_proj "$proj" port "$api_svc" 8080 | head -n 1)" || return 1
    port="${mapped##*:}"
    [[ "$port" =~ $num_re ]] || return 1
    url="http://127.0.0.1:$port"
  fi
  log "waiting for $url/readyz (up to ${READY_TIMEOUT}s)"
  while :; do
    if curl --silent --show-error --fail --max-time 5 "$url/readyz" 2>/dev/null | grep -F '"ready":true' >/dev/null; then
      READY_URL="$url"
      return 0
    fi
    ((SECONDS < deadline)) || break
    sleep 3
  done
  err "timed out waiting for $url/readyz"
  return 1
}

wait_db_ready() {
  local proj="$1" i
  for i in $(seq 1 90); do
    if dc_proj "$proj" exec -T db pg_isready -q -U postgres -h /var/run/postgresql 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  err 'db did not become ready'
  return 1
}

bring_up_stack() {
  local proj="$1" start_caddy="${2:-1}" expected_cluster_id="${3:-}" expected_prev_proj="${4:-}" services svc has_auth=0 has_grants=0 has_worker=0 has_api=0 has_ludy=0 has_crove=0 has_prober=0 has_caddy=0
  local infra=()
  services="$(dc_proj "$proj" config --services)" || return 1
  while IFS= read -r svc; do
    case "$svc" in
      auth) has_auth=1; infra+=("$svc") ;;
      auth-grants) has_grants=1 ;;
      worker) has_worker=1 ;;
      api) has_api=1 ;;
      ludy) has_ludy=1 ;;
      crove) has_crove=1 ;;
      prober) has_prober=1 ;;
      caddy)
        has_caddy=1
        if ((start_caddy)); then infra+=("$svc"); fi
        ;;
      db | migrate | usage | '') ;;
      *) infra+=("$svc") ;;
    esac
  done <<<"$services"

  log "starting database on project $proj"
  dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" db || return 1
  wait_db_ready "$proj" || return 1
  if [ -n "$expected_cluster_id" ]; then
    local post_cluster_id=''
    post_cluster_id="$(dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
      'SELECT system_identifier FROM pg_control_system();' | tr -d '\r\n')"
    if [ -z "$post_cluster_id" ] || [ "$post_cluster_id" != "$expected_cluster_id" ]; then
      err "refusing to open traffic: $proj db cluster system_identifier ('${post_cluster_id:-unknown}') does not match pre-cutover ${expected_prev_proj:-previous} cluster ('$expected_cluster_id'); stopping db before migrations or services"
      dc_proj "$proj" stop db >/dev/null 2>&1 || true
      return 1
    fi
  fi

  log "verifying migrations on project $proj"
  dc_proj "$proj" run --rm --no-TTY --no-deps migrate || return 1

  if ((has_auth)); then
    log "starting Supabase Auth on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" auth || return 1
  fi
  if ((has_grants)); then
    log "running auth-grants on project $proj"
    dc_proj "$proj" run --rm --no-TTY --no-deps auth-grants || return 1
  fi
  local rest=()
  for svc in "${infra[@]+"${infra[@]}"}"; do
    [ "$svc" = auth ] || rest+=("$svc")
  done
  if ((${#rest[@]} > 0)); then
    log "starting ${rest[*]} on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" "${rest[@]}" || return 1
  fi
  if ((has_caddy && start_caddy)); then
    log 'restarting caddy so reloaded Caddyfile applies with admin off'
    dc_proj "$proj" restart caddy || return 1
  fi

  if ((has_worker && has_api)); then
    log "starting worker on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" worker || return 1
    sleep "$WORKER_SETTLE"
    dc_proj "$proj" ps --status running --services | grep -x worker >/dev/null || {
      err "worker is not running on project $proj"
      return 1
    }
    log "starting api on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" api || return 1
  elif ((has_ludy)); then
    log "starting all-in-one ludy service on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" ludy || return 1
  elif ((has_crove)); then
    log "starting all-in-one crove service on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" crove || return 1
  fi

  if ((has_prober)); then
    log "starting prober on project $proj"
    dc_proj "$proj" up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" prober || return 1
  fi
}

do_inspect() {
  require_paths 0
  require_docker_compose
  local proj
  proj="$(detect_active_project)"
  export_release_images

  # Public workflow log hygiene (L2): avoid echoing raw DEPLOY_DIR, ENV_FILE, BACKUP_DIR, or domain hostnames.
  log "active_project=$proj env_file_present=yes"
  log "COMPOSE_FILE=$([ -n "$(env_last_value COMPOSE_FILE)" ] && echo '(set)' || echo '(unset)')"
  log "COMPOSE_PROJECT_NAME=$(env_or_default COMPOSE_PROJECT_NAME '(unset)')"
  log "LUDY_DOMAIN=$([ -n "$(env_last_value LUDY_DOMAIN)" ] && echo '(set)' || echo '(unset)') CROVE_DOMAIN=$([ -n "$(env_last_value CROVE_DOMAIN)" ] && echo '(set)' || echo '(unset)')"
  log "LUDY_MODULES=$(env_or_default LUDY_MODULES '(unset)') CROVE_MODULES=$(env_or_default CROVE_MODULES '(unset)')"
  log "WAL_STANZA=$(env_or_default WAL_STANZA '(default: crove)') BACKUP_S3_PREFIX=$(env_or_default BACKUP_S3_PREFIX '(default: crove)') WAL_DB_IMAGE=$(env_or_default WAL_DB_IMAGE '(default: crove-db:local)')"
  log "BACKUP_DIR=$([ -n "$(env_last_value BACKUP_DIR)" ] && echo '(set)' || echo '(unset)')"
  if [ -f "$(state_dir)/current" ]; then log "release_current=$(cat "$(state_dir)/current")"; fi
  if [ -f "$(state_dir)/previous" ]; then log "release_previous=$(cat "$(state_dir)/previous")"; fi

  # Report ONLY legacy CROVE_* key names present in .env, never values.
  local found_crove='' line key crove_re='^[[:space:]]*(export[[:space:]]+)?(CROVE_[A-Za-z0-9_]+)[[:space:]]*[=:]'
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $crove_re ]]; then
      key="${BASH_REMATCH[2]}"
      case " $found_crove " in *" $key "*) ;; *) found_crove+="${found_crove:+ }$key" ;; esac
    fi
  done <"$ENV_FILE"
  log "legacy CROVE_* keys in env: ${found_crove:-none}"

  local url_key val db_user_re='^(postgres|postgresql)://([A-Za-z0-9_.-]+)[:@]'
  for url_key in DATABASE_URL WORKER_DATABASE_URL PROBER_DATABASE_URL REPORTER_DATABASE_URL; do
    val="$(env_last_value "$url_key")"
    if [ -n "$val" ]; then
      if [[ "$val" =~ $db_user_re ]]; then
        log "$url_key user=${BASH_REMATCH[2]}"
      else
        log "$url_key user=(unparsed)"
      fi
    fi
  done

  log "overlay files present: caddy=$([ -f "$DEPLOY_DIR/compose.host.yml" ] && echo yes || echo no) wal=$([ -f "$DEPLOY_DIR/compose.wal.yml" ] && echo yes || echo no)"
  if [ -f "$DEPLOY_DIR/compose.host.yml" ]; then
    log "compose.host.yml uses LUDY_DOMAIN: $(grep -q 'LUDY_DOMAIN' "$DEPLOY_DIR/compose.host.yml" && echo yes || echo no)"
  fi
  if [ -f "$DEPLOY_DIR/compose.wal.yml" ]; then
    log "compose.wal.yml supports WAL_STANZA: $(grep -q 'WAL_STANZA' "$DEPLOY_DIR/compose.wal.yml" && echo yes || echo no)"
  fi
  if [ -n "$OVERLAY_DIR" ] && [ -d "$OVERLAY_DIR" ]; then
    local pair host_rel overlay_rel cmp_status legacy_keys
    for pair in \
      'Caddyfile:caddy/Caddyfile' \
      'compose.host.yml:caddy/compose.host.yml' \
      'compose.wal.yml:backup/compose.wal.yml'; do
      host_rel="${pair%%:*}"
      overlay_rel="${pair#*:}"
      if [ -f "$DEPLOY_DIR/$host_rel" ]; then
        if [ -f "$OVERLAY_DIR/$overlay_rel" ]; then
          if cmp -s "$DEPLOY_DIR/$host_rel" "$OVERLAY_DIR/$overlay_rel"; then cmp_status='matches'; else cmp_status='differs'; fi
        else
          cmp_status='no-template'
        fi
        legacy_keys="$(grep -oE 'CROVE_[A-Z0-9_]+' "$DEPLOY_DIR/$host_rel" 2>/dev/null | sort -u | tr '\n' ',' || true)"
        legacy_keys="${legacy_keys%,}"
        log "overlay $host_rel: template=$cmp_status legacy_keys=${legacy_keys:-none}"
      fi
    done
  fi

  log 'Docker volumes matching ^(crove|ludy)_:'
  docker volume ls --format '{{.Name}}' | grep -E '^(crove|ludy)_' | sort | sed 's/^/  /' || log '  (none)'

  log 'Docker db images local:'
  docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(crove|ludy)-db:' | sed 's/^/  /' || log '  (none)'

  log "Compose services status (project=$proj):"
  dc_proj "$proj" ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' || true

  if dc_proj "$proj" ps --status running --services | grep -x db >/dev/null; then
    log 'PostgreSQL schemas:'
    dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
      "SELECT nspname FROM pg_namespace WHERE nspname ~ '^(crove|ludy)_' ORDER BY 1;" | sed 's/^/  /'
    local has_mig_tbl
    has_mig_tbl="$(dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
      "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'ludy_meta' AND c.relname = 'schema_migrations';" || true)"
    if [ "$has_mig_tbl" = 1 ]; then
      log 'PostgreSQL migration 20270316140000 present:'
      dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
        "SELECT version || ' (' || applied_at || ')' FROM ludy_meta.schema_migrations WHERE version = '20270316140000';" | sed 's/^/  /'
    else
      log 'PostgreSQL migration 20270316140000 present: (ludy_meta.schema_migrations not created yet)'
    fi
    log 'Active crove_* sessions:'
    dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
      "SELECT coalesce(nullif(string_agg(usename || ':' || count::text, ', '), ''), 'none') FROM (SELECT usename, count(*) FROM pg_stat_activity WHERE usename LIKE 'crove_%' GROUP BY 1) s;" | sed 's/^/  /'
  else
    log 'db container is not running under active project'
  fi
}

check_host_compose_safe() {
  local file="$1" line in_services=0 svc_indent=''
  local top_services_re='^services:[[:space:]]*(#.*)?$'
  local top_other_re='^[^[:space:]#]'
  local kv_re='^([[:space:]]+)([A-Za-z0-9_.-]+):[[:space:]]*(\{\}[[:space:]]*)?(#.*)?$'
  [ -f "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "${line#"${line%%[![:space:]]*}"}" in '' | \#*) continue ;; esac
    if ((in_services == 0)); then
      if [[ "$line" =~ $top_services_re ]]; then
        in_services=1
      fi
      continue
    fi
    if [[ "$line" =~ $top_other_re ]]; then
      break
    fi
    if [[ "$line" =~ $kv_re ]]; then
      local indent="${BASH_REMATCH[1]}" svc="${BASH_REMATCH[2]}"
      if [ -z "$svc_indent" ]; then
        svc_indent="$indent"
      fi
      if [ "$indent" = "$svc_indent" ]; then
        case "$svc" in
          caddy | mailpit) ;;
          *)
            err "refusing to overwrite $file: contains unexpected custom service '$svc' (expected only caddy and mailpit)"
            return 1
            ;;
        esac
      fi
    fi
  done <"$file"
}

# Refuses to overwrite a Caddyfile that carries host customizations outside the bundled Caddy templates (#3972).
check_caddyfile_safe() {
  local file="$1" canon=''
  [ -f "$file" ] || return 0
  canon="$(sed -E '/^[[:space:]]*#/d' "$file" | tr '\r\n\t' '   ' | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//')"
  # shellcheck disable=SC2016
  case "$canon" in
    '{ admin off } {$CROVE_DOMAIN} { reverse_proxy {$CROVE_UPSTREAM:127.0.0.1:8080} }' | \
    '{ admin off } {$CROVE_DOMAIN} { reverse_proxy 127.0.0.1:8080 }' | \
    '{ admin off } {$LUDY_DOMAIN} { reverse_proxy {$LUDY_UPSTREAM:127.0.0.1:8080} }' | \
    '{ admin off } {$LUDY_DOMAIN} { reverse_proxy {$LUDY_UPSTREAM:127.0.0.1:8080} { lb_policy first health_uri /readyz health_interval 2s health_timeout 2s health_fails 3 lb_try_duration 10s lb_try_interval 250ms fail_duration 5s } }' | \
    '{ admin off } {$LUDY_DOMAIN} { reverse_proxy 127.0.0.1:8080 }')
      return 0
      ;;
    *)
      err "refusing to overwrite customized $file: back up and migrate custom Caddyfile directives manually (or use the in-place upgrade path in docs/self-host/README.md) before running cutover-stack"
      return 1
      ;;
  esac
}

cutover_unquote_scalar() {
  local line="$1" dq_re sq_re
  dq_re='^"([^"]*)"[[:space:]]*(#.*)?$'
  sq_re="^'([^']*)'[[:space:]]*(#.*)?$"
  line="${line#"${line%%[![:space:]]*}"}"
  if [[ "$line" =~ $dq_re ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  elif [[ "$line" =~ $sq_re ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    line="${line%%[[:space:]]#*}"
    line="${line%"${line##*[![:space:]]}"}"
    printf '%s' "$line"
  fi
}

cutover_norm_bind_path() {
  local p="$1"
  if [[ "$p" != /* ]]; then
    if [ "$p" = . ]; then
      p="$DEPLOY_DIR"
    else
      p="$DEPLOY_DIR/${p#./}"
    fi
  fi
  while [[ "$p" == */ && "$p" != / ]]; do p="${p%/}"; done
  if [ -d "$p" ]; then
    p="$(cd -P "$p" 2>/dev/null && pwd -P || printf '%s' "$p")"
  fi
  printf '%s' "$p"
}

cutover_compose_service_enabled() {
  local config_out="$1" target_svc="$2" env_path="${3:-$ENV_FILE}"
  local line section='' found=0 in_svc=0 in_prof=0 has_prof=0 item='' active_csv='' active_p='' prof_rest='' inner=''
  local -a svc_profs=() active_profs=()
  local top_re='^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$'
  local svc_re='^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$'
  local prof_re='^[[:space:]]{4}profiles:[[:space:]]*(.*)$'
  local prop_re='^[[:space:]]{4}[a-zA-Z0-9._-]+:'
  local arr_re='^\[(.*)\]$'
  local list_re='^[[:space:]]*-[[:space:]]*(.+)$'
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $top_re ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0; in_prof=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ $svc_re ]]; then
        if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then found=1; in_svc=1; else in_svc=0; fi
        in_prof=0
        continue
      fi
      if ((in_svc)); then
        if [[ "$line" =~ $prof_re ]]; then
          prof_rest="${BASH_REMATCH[1]}"
          prof_rest="${prof_rest%%#*}"
          prof_rest="${prof_rest#"${prof_rest%%[![:space:]]*}"}"
          prof_rest="${prof_rest%"${prof_rest##*[![:space:]]}"}"
          has_prof=1
          if [ -z "$prof_rest" ]; then
            in_prof=1
          elif [ "$prof_rest" = '[]' ]; then
            return 0
          elif [[ "$prof_rest" =~ $arr_re ]]; then
            inner="${BASH_REMATCH[1]}"
            IFS=',' read -ra svc_profs <<<"$inner"
            in_prof=0
          fi
          continue
        elif [[ "$line" =~ $prop_re ]]; then
          in_prof=0
          continue
        fi
        if ((in_prof)) && [[ "$line" =~ $list_re ]]; then
          svc_profs+=("${BASH_REMATCH[1]}")
        fi
      fi
    fi
  done <<<"$config_out"

  ((found)) || return 1
  ((has_prof)) || return 0
  ((${#svc_profs[@]} > 0)) || return 0
  active_csv="${COMPOSE_PROFILES:-}"
  if [ -z "$active_csv" ]; then
    active_csv="$(eval_dotenv_key "$env_path" COMPOSE_PROFILES 1 2>/dev/null || true)"
  fi
  [ -n "$active_csv" ] || return 1
  IFS=',' read -ra active_profs <<<"$active_csv"
  for item in "${svc_profs[@]+"${svc_profs[@]}"}"; do
    item="$(cutover_unquote_scalar "$item")"
    for active_p in "${active_profs[@]+"${active_profs[@]}"}"; do
      active_p="${active_p#"${active_p%%[![:space:]]*}"}"
      active_p="${active_p%"${active_p##*[![:space:]]}"}"
      if [ -n "$active_p" ] && { [ "$active_p" = '*' ] || [ "$active_p" = "$item" ]; }; then
        return 0
      fi
    done
  done
  return 1
}

cutover_compose_volume_name() {
  local config_out="$1" proj="$2" vol_key="$3"
  local line section='' vol_match=0 resolved='' is_ext=0 ext_val=''
  local top_re='^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$'
  local vol_re='^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*.*)?$'
  local name_re='^[[:space:]]{4}name:[[:space:]]*(.+)$'
  local ext_re='^[[:space:]]{4}external:[[:space:]]*(.+)$'
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $top_re ]]; then
      section="${BASH_REMATCH[1]}"
      vol_match=0
      continue
    fi
    if [ "$section" = volumes ]; then
      if [[ "$line" =~ $vol_re ]]; then
        if [ "${BASH_REMATCH[1]}" = "$vol_key" ]; then
          vol_match=1; resolved=''; is_ext=0
        else
          if ((vol_match)); then break; fi
          vol_match=0
        fi
        continue
      fi
      if ((vol_match)); then
        if [[ "$line" =~ $name_re ]]; then
          resolved="$(cutover_unquote_scalar "${BASH_REMATCH[1]}")"
          break
        elif [[ "$line" =~ $ext_re ]]; then
          ext_val="$(cutover_unquote_scalar "${BASH_REMATCH[1]}")"
          if [ "$ext_val" = true ]; then is_ext=1; fi
        fi
      fi
    fi
  done <<<"$config_out"
  if [ -n "$resolved" ] && [ "$resolved" != null ]; then
    printf '%s' "$resolved"
  elif ((is_ext)); then
    printf '%s' "$vol_key"
  else
    printf '%s_%s' "$proj" "$vol_key"
  fi
}

cutover_emit_compose_mount() {
  local config_out="$1" proj="$2" svc="$3" cur_type="$4" cur_src="$5" cur_tgt="$6" cur_sub="$7"
  local resolved_vol='' spec=''
  [ -n "$svc" ] && [ -n "$cur_tgt" ] || return 0
  while [[ "$cur_tgt" == */ && "$cur_tgt" != / ]]; do cur_tgt="${cur_tgt%/}"; done
  case "$cur_type" in
    tmpfs | npipe | cluster) return 0 ;;
  esac
  if [ "$svc" = db ] && [[ "$cur_tgt" == /var/lib/postgresql/data/* ]]; then
    printf 'NESTED_DB|%s\n' "$cur_tgt"
    return 0
  fi
  if [ "$cur_type" = bind ] || { [ -z "$cur_type" ] && [[ "$cur_src" == /* || "$cur_src" == .* ]]; }; then
    [ -n "$cur_src" ] || return 0
    if [[ "$cur_src" != /* ]]; then
      if [ "$cur_src" = . ]; then
        cur_src="$DEPLOY_DIR"
      else
        cur_src="$DEPLOY_DIR/${cur_src#./}"
      fi
    fi
    while [[ "$cur_src" == */ && "$cur_src" != / ]]; do cur_src="${cur_src%/}"; done
    printf '%s|%s|bind:%s\n' "$svc" "$cur_tgt" "$cur_src"
    return 0
  fi
  if [ -z "$cur_src" ]; then
    printf '%s|%s|anonymous:\n' "$svc" "$cur_tgt"
    return 0
  fi
  resolved_vol="$(cutover_compose_volume_name "$config_out" "$proj" "$cur_src")"
  cur_sub="${cur_sub#/}"
  cur_sub="${cur_sub%/}"
  if [ -n "$cur_sub" ]; then
    spec="volume:${resolved_vol}:${cur_sub}"
  else
    spec="volume:${resolved_vol}"
  fi
  printf '%s|%s|%s\n' "$svc" "$cur_tgt" "$spec"
}

# Lists `<service>|<target>|<spec>` storage mounts (or `NESTED_DB|<target>`) across enabled services in Compose config (#3972).
cutover_compose_storage_mounts() {
  local config_out="$1" proj="$2" env_path="${3:-$ENV_FILE}"
  local line section='' cur_svc='' svc_enabled=0 in_vols=0
  local cur_type='' cur_src='' cur_tgt='' cur_sub=''
  local top_re='^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$'
  local svc_re='^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$'
  local vols_re='^[[:space:]]{4}volumes:[[:space:]]*(\[\][[:space:]]*)?(#.*)?$'
  local prop_re='^[[:space:]]{4}[a-zA-Z0-9._-]+:'
  local item_re='^[[:space:]]*-[[:space:]]+(.*)$'
  local item_kv_re='^(type|source|target|read_only|consistency|bind|volume|tmpfs|subpath):[[:space:]]*(.*)$'
  local short_re='^([^:]+):([^:]+)(:[^:]*)?$'
  local sub_kv_re='^[[:space:]]+(type|source|target|subpath):[[:space:]]*(.*)$'
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $top_re ]]; then
      if ((svc_enabled && in_vols)) && [ -n "$cur_tgt" ]; then
        cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" "$cur_type" "$cur_src" "$cur_tgt" "$cur_sub"
      fi
      section="${BASH_REMATCH[1]}"
      cur_svc=''; svc_enabled=0; in_vols=0
      cur_type=''; cur_src=''; cur_tgt=''; cur_sub=''
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ $svc_re ]]; then
        if ((svc_enabled && in_vols)) && [ -n "$cur_tgt" ]; then
          cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" "$cur_type" "$cur_src" "$cur_tgt" "$cur_sub"
        fi
        cur_svc="${BASH_REMATCH[1]}"
        in_vols=0
        cur_type=''; cur_src=''; cur_tgt=''; cur_sub=''
        if cutover_compose_service_enabled "$config_out" "$cur_svc" "$env_path"; then
          svc_enabled=1
        else
          svc_enabled=0
        fi
        continue
      fi
      if ((svc_enabled)); then
        if [[ "$line" =~ $vols_re ]]; then
          if ((in_vols)) && [ -n "$cur_tgt" ]; then
            cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" "$cur_type" "$cur_src" "$cur_tgt" "$cur_sub"
          fi
          cur_type=''; cur_src=''; cur_tgt=''; cur_sub=''
          if [ -n "${BASH_REMATCH[1]}" ]; then in_vols=0; else in_vols=1; fi
          continue
        elif [[ "$line" =~ $prop_re ]]; then
          if ((in_vols)) && [ -n "$cur_tgt" ]; then
            cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" "$cur_type" "$cur_src" "$cur_tgt" "$cur_sub"
          fi
          in_vols=0
          cur_type=''; cur_src=''; cur_tgt=''; cur_sub=''
          continue
        fi
        if ((in_vols)); then
          if [[ "$line" =~ $item_re ]]; then
            local item="${BASH_REMATCH[1]}" item_uq=''
            if [ -n "$cur_tgt" ]; then
              cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" "$cur_type" "$cur_src" "$cur_tgt" "$cur_sub"
            fi
            cur_type=''; cur_src=''; cur_tgt=''; cur_sub=''
            if [[ "$item" =~ $item_kv_re ]]; then
              local k="${BASH_REMATCH[1]}" v="${BASH_REMATCH[2]}"
              case "$k" in
                type) cur_type="$(cutover_unquote_scalar "$v")" ;;
                source) cur_src="$(cutover_unquote_scalar "$v")" ;;
                target) cur_tgt="$(cutover_unquote_scalar "$v")" ;;
                subpath) cur_sub="$(cutover_unquote_scalar "$v")" ;;
              esac
            else
              item_uq="$(cutover_unquote_scalar "$item")"
              if [[ "$item_uq" =~ $short_re ]]; then
                cur_src="${BASH_REMATCH[1]}"
                cur_tgt="${BASH_REMATCH[2]}"
                cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" '' "$cur_src" "$cur_tgt" ''
                cur_type=''; cur_src=''; cur_tgt=''; cur_sub=''
              elif [[ "$item_uq" == /* ]]; then
                cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" volume '' "$item_uq" ''
              fi
            fi
          elif [[ "$line" =~ $sub_kv_re ]]; then
            local k="${BASH_REMATCH[1]}" v="${BASH_REMATCH[2]}"
            case "$k" in
              type) cur_type="$(cutover_unquote_scalar "$v")" ;;
              source) cur_src="$(cutover_unquote_scalar "$v")" ;;
              target) cur_tgt="$(cutover_unquote_scalar "$v")" ;;
              subpath) cur_sub="$(cutover_unquote_scalar "$v")" ;;
            esac
          fi
        fi
      fi
    fi
  done <<<"$config_out"
  if ((svc_enabled && in_vols)) && [ -n "$cur_tgt" ]; then
    cutover_emit_compose_mount "$config_out" "$proj" "$cur_svc" "$cur_type" "$cur_src" "$cur_tgt" "$cur_sub"
  fi
}

cutover_parse_hostconfig_subpath_mounts() {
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

cutover_compose_service_env_value() {
  local config_out="$1" target_svc="$2" target_var="$3"
  local line section='' in_svc=0 in_env=0 k='' raw=''
  local top_re='^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$'
  local svc_re='^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$'
  local env_re='^[[:space:]]{4}environment:[[:space:]]*(\{\}[[:space:]]*|\[\][[:space:]]*)?$'
  local prop_re='^[[:space:]]{4}[a-zA-Z0-9._-]+:'
  local map_re='^[[:space:]]{6}([A-Za-z_][A-Za-z0-9_]*):[[:space:]]*(.*)$'
  local list_re='^[[:space:]]*-[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)=(.*)$'
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $top_re ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0; in_env=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ $svc_re ]]; then
        if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then in_svc=1; else in_svc=0; fi
        in_env=0
        continue
      fi
      if ((in_svc)); then
        if [[ "$line" =~ $env_re ]]; then
          if [ -n "${BASH_REMATCH[1]}" ]; then in_env=0; else in_env=1; fi
          continue
        elif [[ "$line" =~ $prop_re ]]; then
          in_env=0
          continue
        fi
        if ((in_env)); then
          if [[ "$line" =~ $map_re ]]; then
            k="${BASH_REMATCH[1]}"
            raw="${BASH_REMATCH[2]}"
          elif [[ "$line" =~ $list_re ]]; then
            k="${BASH_REMATCH[1]}"
            raw="${BASH_REMATCH[2]}"
          else
            continue
          fi
          if [ "$k" = "$target_var" ]; then
            raw="$(cutover_unquote_scalar "$raw")"
            if [ "$raw" = null ]; then raw=''; fi
            printf '%s' "$raw"
            return 0
          fi
        fi
      fi
    fi
  done <<<"$config_out"
  return 1
}

cutover_compose_service_image() {
  local config_out="$1" target_svc="$2" line section='' in_svc=0 raw=''
  local top_re='^([a-zA-Z0-9_-]+):([[:space:]]*.*)?$'
  local svc_re='^[[:space:]]{2}([a-zA-Z0-9._-]+):([[:space:]]*(#.*)?)?$'
  local img_re='^[[:space:]]{4}image:[[:space:]]*(.+)$'
  while IFS= read -r line; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $top_re ]]; then
      section="${BASH_REMATCH[1]}"
      in_svc=0
      continue
    fi
    if [ "$section" = services ]; then
      if [[ "$line" =~ $svc_re ]]; then
        if [ "${BASH_REMATCH[1]}" = "$target_svc" ]; then in_svc=1; else in_svc=0; fi
        continue
      fi
      if ((in_svc)) && [[ "$line" =~ $img_re ]]; then
        raw="$(cutover_unquote_scalar "${BASH_REMATCH[1]}")"
        if [ -n "$raw" ] && [ "$raw" != null ]; then
          printf '%s' "$raw"
          return 0
        fi
      fi
    fi
  done <<<"$config_out"
  return 1
}

# Inspects local image metadata for default ENV PGDATA: 0 = found, 1 = no PGDATA, 2 = inspect failed.
cutover_image_env_pgdata() {
  local img="$1" env_out='' line='' found=0 raw=''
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

# Verifies effective object-storage/S3 config parity between $proj and ludy before stopping any container (#3972).
check_cutover_object_storage() {
  local src_cfg="$1" dst_cfg="$2" proj="$3" env_tmp="$4" pair='' s_svc='' d_svc='' keys='' k='' s_val='' d_val=''
  for pair in api:api worker:worker crove:ludy ludy:ludy prober:prober; do
    s_svc="${pair%%:*}"
    d_svc="${pair#*:}"
    cutover_compose_service_enabled "$src_cfg" "$s_svc" "$ENV_FILE" || continue
    cutover_compose_service_enabled "$dst_cfg" "$d_svc" "$env_tmp" || continue
    if [ "$d_svc" = prober ]; then
      keys='ARCHIVE_STORE ARCHIVE_S3_BUCKET S3_ENDPOINT S3_REGION S3_FORCE_PATH_STYLE'
    else
      keys='STORAGE S3_ENDPOINT S3_BUCKET S3_REGION S3_PUBLIC_ENDPOINT S3_FORCE_PATH_STYLE ARCHIVE_STORE ARCHIVE_S3_BUCKET'
    fi
    for k in $keys; do
      s_val="$(cutover_compose_service_env_value "$src_cfg" "$s_svc" "$k" 2>/dev/null || true)"
      d_val="$(cutover_compose_service_env_value "$dst_cfg" "$d_svc" "$k" 2>/dev/null || true)"
      if [ "$k" = STORAGE ]; then
        [ -n "$s_val" ] || s_val='local'
        [ -n "$d_val" ] || d_val='local'
      elif [ "$k" = S3_FORCE_PATH_STYLE ]; then
        [ -n "$s_val" ] || s_val='false'
        [ -n "$d_val" ] || d_val='false'
      fi
      if [ "$s_val" != "$d_val" ]; then
        die "$EXIT_FAILED" "cutover-stack cannot change $k on service $d_svc from '${s_val:-<unset>}' ($proj) to '${d_val:-<unset>}' (ludy); keep a project-independent object storage configuration (or migrate bucket data explicitly) before running cutover-stack"
      fi
    done
  done
}

# Ensures all containers of Compose project $target_proj belong to $DEPLOY_DIR (Bash 3.2-safe) (#3972).
CUTOVER_CONFLICT_WDIR='' CUTOVER_CONFLICT_CID=''
check_cutover_project_ownership() {
  local target_proj="$1" deploy_dir_norm='' canon_deploy_dir='' ps_out='' cid='' c_wdir='' c_wdir_canon='' still_exists=''
  CUTOVER_CONFLICT_WDIR=''
  CUTOVER_CONFLICT_CID=''
  [ -n "$target_proj" ] || return 0
  deploy_dir_norm="$(cutover_norm_bind_path "$DEPLOY_DIR")"
  canon_deploy_dir="$(cutover_norm_bind_path "$deploy_dir_norm")"
  ps_out="$(docker ps -a -q --filter "label=com.docker.compose.project=$target_proj" 2>/dev/null)" || return 2
  [ -n "$ps_out" ] || return 0
  while IFS= read -r cid; do
    cid="${cid%$'\r'}"
    [ -n "$cid" ] || continue
    if ! c_wdir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$cid" 2>/dev/null)"; then
      still_exists="$(docker ps -a -q --filter "id=$cid" 2>/dev/null)" || return 2
      [ -z "$still_exists" ] || return 2
      continue
    fi
    c_wdir="${c_wdir%$'\r'}"
    if [ -n "$c_wdir" ]; then
      c_wdir="${c_wdir%/}"
      [ -n "$c_wdir" ] || c_wdir='/'
      c_wdir_canon="$(cutover_norm_bind_path "$c_wdir")"
      if [ "$c_wdir" = "$deploy_dir_norm" ] || [ "$c_wdir" = "$canon_deploy_dir" ] || [ "$c_wdir_canon" = "$canon_deploy_dir" ]; then
        continue
      fi
    fi
    CUTOVER_CONFLICT_WDIR="${c_wdir:-unknown}"
    CUTOVER_CONFLICT_CID="$cid"
    return 1
  done <<<"$ps_out"
  return 0
}

# Refuses cutover-stack BEFORE stopping containers if any bind mount, external volume, non-${proj}_* volume,
# live HostConfig.Mounts subpath, or effective db PGDATA path changes across COMPOSE_PROJECT_NAME=$proj -> ludy (#3972).
check_cutover_storage_mounts() {
  local proj="$1" env_tmp="$2"
  shift 2
  local src_vols=("$@")
  local f src_cfg='' dst_cfg='' src_mounts='' dst_mounts=''
  build_compose_file_args || die "$EXIT_USAGE" "$COMPOSE_FILES_ERR"
  local src_args=(compose --project-name "$proj" --project-directory "$DEPLOY_DIR" --env-file "$ENV_FILE")
  local dst_args=(compose --project-name ludy --project-directory "$DEPLOY_DIR" --env-file "$env_tmp")
  local dir_norm="${DEPLOY_DIR%/}" f_norm=''
  [ -n "$dir_norm" ] || dir_norm='/'
  for f in "${DC_COMPOSE_FILES[@]}"; do
    src_args+=(-f "$f")
    f_norm="$(cutover_norm_compose_path "$f")"
    if [ "$f_norm" = "$dir_norm/compose.host.yml" ] || { [ -f "$DEPLOY_DIR/compose.host.yml" ] && [ "$f" -ef "$DEPLOY_DIR/compose.host.yml" ]; }; then
      dst_args+=(-f "$STAGE_DIR/caddy/compose.host.yml")
    elif [ "$f_norm" = "$dir_norm/compose.wal.yml" ] || { [ -f "$DEPLOY_DIR/compose.wal.yml" ] && [ "$f" -ef "$DEPLOY_DIR/compose.wal.yml" ]; }; then
      dst_args+=(-f "$STAGE_DIR/backup/compose.wal.yml")
    else
      dst_args+=(-f "$f")
    fi
  done
  src_cfg="$(env -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE docker "${src_args[@]}" config)" \
    || die "$EXIT_FAILED" "cannot inspect merged compose configuration for project $proj before cutover"
  dst_cfg="$(env -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE docker "${dst_args[@]}" config)" \
    || die "$EXIT_FAILED" "cannot inspect merged compose configuration for target project ludy before cutover"

  local live_pgdata='' live_pg_sub='' src_pg_raw='' src_pg_set=0 src_pg_sub='' dst_pg_raw='' dst_pg_set=0 dst_pg_sub=''
  local dst_db_img='' eff_src_pg_sub='' eff_dst_pg_sub='' img_pg='' img_rc=0
  live_pgdata="$(dc_proj "$proj" exec -T db printenv PGDATA 2>/dev/null | tr -d '\r\n' || true)"
  live_pg_sub="$(normalize_pgdata_subpath "$live_pgdata")" \
    || die "$EXIT_FAILED" "running $proj db container sets unsupported PGDATA path '$live_pgdata'"
  if src_pg_raw="$(cutover_compose_service_env_value "$src_cfg" db PGDATA)"; then
    src_pg_set=1
    src_pg_sub="$(normalize_pgdata_subpath "$src_pg_raw")" \
      || die "$EXIT_FAILED" "source compose configuration ($proj) sets unsupported db PGDATA path '$src_pg_raw'"
  fi
  if dst_pg_raw="$(cutover_compose_service_env_value "$dst_cfg" db PGDATA)"; then
    dst_pg_set=1
    dst_pg_sub="$(normalize_pgdata_subpath "$dst_pg_raw")" \
      || die "$EXIT_FAILED" "target compose configuration (ludy) sets unsupported db PGDATA path '$dst_pg_raw'"
  fi
  dst_db_img="$(cutover_compose_service_image "$dst_cfg" db 2>/dev/null || true)"
  if ((src_pg_set)); then
    eff_src_pg_sub="$src_pg_sub"
  else
    eff_src_pg_sub="$live_pg_sub"
  fi
  if ((dst_pg_set)); then
    eff_dst_pg_sub="$dst_pg_sub"
  elif [ -z "$dst_db_img" ]; then
    if [ -n "$live_pg_sub" ]; then
      die "$EXIT_FAILED" "target compose configuration (ludy) omits both db image and PGDATA while running $proj db uses /var/lib/postgresql/data/$live_pg_sub; set db image or PGDATA explicitly before running cutover-stack"
    fi
    eff_dst_pg_sub=''
  else
    img_rc=0
    img_pg="$(cutover_image_env_pgdata "$dst_db_img" 2>/dev/null)" || img_rc=$?
    if ((img_rc == 2)); then
      die "$EXIT_FAILED" "cannot inspect target db image ($dst_db_img) PGDATA metadata before cutover"
    elif ((img_rc == 1)); then
      img_pg=''
    fi
    eff_dst_pg_sub="$(normalize_pgdata_subpath "$img_pg")" \
      || die "$EXIT_FAILED" "target db image ($dst_db_img) sets unsupported PGDATA path '$img_pg'"
  fi
  if [ "$eff_dst_pg_sub" != "$live_pg_sub" ] || [ "$eff_dst_pg_sub" != "$eff_src_pg_sub" ]; then
    die "$EXIT_FAILED" "cutover-stack cannot switch db PGDATA from /var/lib/postgresql/data${live_pg_sub:+/$live_pg_sub} (source config: /var/lib/postgresql/data${eff_src_pg_sub:+/$eff_src_pg_sub}) to /var/lib/postgresql/data${eff_dst_pg_sub:+/$eff_dst_pg_sub}; keep a project-independent PGDATA path before running cutover-stack"
  fi

  check_cutover_object_storage "$src_cfg" "$dst_cfg" "$proj" "$env_tmp"
  src_mounts="$(cutover_compose_storage_mounts "$src_cfg" "$proj" "$ENV_FILE")"
  dst_mounts="$(cutover_compose_storage_mounts "$dst_cfg" ludy "$env_tmp")"

  local svc ps_lines='' cid='' oneoff='' m_lines hc_json='' hc_subpaths='' h_tgt='' h_src='' h_sub='' m_dst m_type m_name m_src live_spec entry
  for svc in db crove ludy api worker; do
    ps_lines="$(docker ps -a \
      --filter "label=com.docker.compose.project=$proj" \
      --filter "label=com.docker.compose.service=$svc" \
      --format '{{.ID}} {{.Label "com.docker.compose.oneoff"}}')" \
      || die "$EXIT_FAILED" "cannot inspect existing $svc containers for project $proj before cutover"
    [ -n "$ps_lines" ] || continue
    while read -r cid oneoff; do
      cid="${cid%$'\r'}"
      oneoff="${oneoff%$'\r'}"
      [ -n "$cid" ] || continue
      case "$oneoff" in
        [Tt][Rr][Uu][Ee]) continue ;;
      esac
      hc_json="$(docker inspect --format '{{json .HostConfig.Mounts}}' "$cid" 2>/dev/null)" \
        || die "$EXIT_FAILED" "cannot inspect HostConfig.Mounts of existing $svc container ($cid) before cutover"
      hc_subpaths="$(cutover_parse_hostconfig_subpath_mounts <<<"$hc_json")" \
        || die "$EXIT_FAILED" "cannot parse HostConfig.Mounts of existing $svc container ($cid) before cutover"
      if [ -n "$hc_subpaths" ]; then
        while IFS='|' read -r h_tgt _ h_src h_sub; do
          [ -n "$h_tgt" ] || continue
          while [[ "$h_tgt" == */ && "$h_tgt" != / ]]; do h_tgt="${h_tgt%/}"; done
          die "$EXIT_FAILED" "existing $svc container ($cid) mounts unsupported volume subpath ${h_src}:${h_sub} at $h_tgt; consolidate onto a dedicated volume or bind mount before running cutover-stack"
        done <<<"$hc_subpaths"
      fi
      m_lines="$(docker inspect --format '{{range .Mounts}}{{.Destination}}|{{.Type}}|{{.Name}}|{{.Source}}{{"\n"}}{{end}}' "$cid")" \
        || die "$EXIT_FAILED" "cannot inspect mounts of existing $svc container ($cid) before cutover"
      while IFS='|' read -r m_dst m_type m_name m_src; do
        [ -n "$m_dst" ] || continue
        while [[ "$m_dst" == */ && "$m_dst" != / ]]; do m_dst="${m_dst%/}"; done
        if [ "$svc" = db ] && [[ "$m_dst" == /var/lib/postgresql/data/* ]]; then
          die "$EXIT_FAILED" "existing db container ($cid) has unsupported nested mount at $m_dst under /var/lib/postgresql/data; consolidate onto one /var/lib/postgresql/data mount before cutover"
        fi
        case "$m_dst" in
          /var/lib/postgresql/data | /data/files | /data/keys | /data/archive) ;;
          *) continue ;;
        esac
        case "$m_type" in
          volume)
            [ -n "$m_name" ] || continue
            live_spec="volume:$m_name"
            ;;
          bind)
            [ -n "$m_src" ] || continue
            while [[ "$m_src" == */ && "$m_src" != / ]]; do m_src="${m_src%/}"; done
            live_spec="bind:$m_src"
            ;;
          *) continue ;;
        esac
        entry="${svc}|${m_dst}|${live_spec}"
        case $'\n'"$src_mounts"$'\n' in
          *$'\n'"$entry"$'\n'*) ;;
          *) src_mounts="${src_mounts:+$src_mounts$'\n'}$entry" ;;
        esac
      done <<<"$m_lines"
    done <<<"$ps_lines"
  done

  local own_p='' own_rc=0
  for own_p in "$proj" ludy; do
    own_rc=0
    check_cutover_project_ownership "$own_p" || own_rc=$?
    if ((own_rc == 1)); then
      die "$EXIT_FAILED" "refusing cutover-stack: Compose project '$own_p' is already owned by another installation at $CUTOVER_CONFLICT_WDIR (container $CUTOVER_CONFLICT_CID); target that directory or choose a distinct project"
    elif ((own_rc != 0)); then
      die "$EXIT_FAILED" "cannot inspect existing containers for Compose project '$own_p' before cutover"
    fi
  done

  local d_svc='' d_tgt='' d_spec='' dst_has_db=0
  while IFS='|' read -r d_svc d_tgt d_spec; do
    [ -n "$d_svc" ] || continue
    if [ "$d_svc" = NESTED_DB ]; then
      die "$EXIT_FAILED" "target compose configuration (ludy) has unsupported nested mount at $d_tgt under /var/lib/postgresql/data"
    fi
    if [ "$d_svc" = db ] && [ "$d_tgt" = /var/lib/postgresql/data ] && [ "$d_spec" != anonymous: ]; then
      dst_has_db=1
    fi
    case "$d_tgt" in
      /var/lib/postgresql/data | /data/files | /data/keys | /data/archive)
        case "$d_spec" in
          volume:*:*)
            die "$EXIT_FAILED" "target compose configuration (ludy) uses unsupported volume subpath mount on $d_tgt (${d_spec#volume:})"
            ;;
        esac
        ;;
    esac
  done <<<"$dst_mounts"
  ((dst_has_db == 1)) || die "$EXIT_FAILED" 'target compose configuration (ludy) defines no persistent mount at /var/lib/postgresql/data'

  local s_svc='' s_tgt='' s_spec='' dst_cands='' dst_summary='' match_found=0
  while IFS='|' read -r s_svc s_tgt s_spec; do
    [ -n "$s_svc" ] || continue
    if [ "$s_svc" = NESTED_DB ]; then
      die "$EXIT_FAILED" "source compose configuration ($proj) has unsupported nested mount at $s_tgt under /var/lib/postgresql/data"
    fi
    case "$s_tgt" in
      /var/lib/postgresql/data | /data/files | /data/keys | /data/archive)
        case "$s_spec" in
          volume:*:*)
            die "$EXIT_FAILED" "source compose configuration ($proj) uses unsupported volume subpath mount on $s_tgt (${s_spec#volume:})"
            ;;
        esac
        ;;
    esac
    case "$s_spec" in
      '' | anonymous:) continue ;;
    esac

    dst_cands=''
    dst_summary=''
    while IFS='|' read -r d_svc d_tgt d_spec; do
      [ -n "$d_svc" ] || continue
      [ "$d_svc" != NESTED_DB ] || continue
      [ "$d_tgt" = "$s_tgt" ] || continue
      if [ "$d_svc" != "$s_svc" ]; then
        if ! { [ "$s_svc" = crove ] && [ "$d_svc" = ludy ]; } && ! { [ "$s_svc" = ludy ] && [ "$d_svc" = crove ]; }; then
          continue
        fi
      fi
      case $'\n'"$dst_cands"$'\n' in
        *$'\n'"$d_spec"$'\n'*) ;;
        *)
          dst_cands="${dst_cands:+$dst_cands$'\n'}$d_spec"
          dst_summary="${dst_summary:+${dst_summary}, }$d_spec"
          ;;
      esac
    done <<<"$dst_mounts"

    match_found=0
    while IFS= read -r d_spec; do
      [ -n "$d_spec" ] || continue
      if [ "$s_spec" = "$d_spec" ]; then
        match_found=1
        break
      fi
      case "$s_spec" in
        bind:*)
          if [[ "$d_spec" == bind:* ]]; then
            local s_bind='' d_bind=''
            s_bind="$(cutover_norm_bind_path "${s_spec#bind:}")"
            d_bind="$(cutover_norm_bind_path "${d_spec#bind:}")"
            if [ "$s_bind" = "$d_bind" ]; then
              match_found=1
              break
            fi
          fi
          ;;
        "volume:${proj}_"*)
          local vol_name='' suffix='' expected_dst='' v='' copied=0
          vol_name="${s_spec#volume:}"
          suffix="${vol_name#"${proj}_"}"
          if [ "$suffix" = media-scratch ]; then
            case "$s_tgt" in
              /var/lib/postgresql/data | /data/files | /data/keys | /data/archive) ;;
              *)
                match_found=1
                break
                ;;
            esac
          fi
          expected_dst="volume:ludy_${suffix}"
          if [ "$d_spec" = "$expected_dst" ]; then
            for v in "${src_vols[@]+"${src_vols[@]}"}"; do
              if [ "$v" = "$vol_name" ]; then
                copied=1
                break
              fi
            done
            if ((copied == 1)) || ! docker volume inspect "$vol_name" >/dev/null 2>&1; then
              match_found=1
              break
            fi
          fi
          ;;
      esac
    done <<<"$dst_cands"

    if ((match_found == 0)); then
      die "$EXIT_FAILED" "cutover-stack cannot automatically migrate $s_tgt mount on service $s_svc from $s_spec to ${dst_summary:-unmounted} (only ${proj}_* -> ludy_* Docker volumes are copied); keep a project-independent mount path or migrate $s_tgt manually before running cutover-stack"
    fi
  done <<<"$src_mounts"
}

rollback_cutover_stack() {
  [ "${ROLLBACK_ARMED:-0}" = 1 ] || return 0
  ROLLBACK_ARMED=0
  if [ "${LUDY_VOLUMES_COMMITTED:-0}" = 1 ]; then
    err "cutover-stack failed AFTER project ludy started; preserving ludy_* volumes and pre-cutover backups without deleting data or restarting $ROLLBACK_OLD_PROJECT"
    return 0
  fi
  err "cutover-stack failed before project ludy started; rolling back to project $ROLLBACK_OLD_PROJECT"
  dc_proj ludy down --remove-orphans >/dev/null 2>&1 || true
  if ((${#CREATED_LUDY_VOLUMES[@]} > 0)); then
    docker volume rm "${CREATED_LUDY_VOLUMES[@]}" >/dev/null 2>&1 || true
  fi
  if [ -n "$ROLLBACK_BACKUP_DIR" ] && [ -f "$ROLLBACK_BACKUP_DIR/env.pre-cutover" ]; then
    write_env_in_place "$ROLLBACK_BACKUP_DIR/env.pre-cutover" || err 'failed to restore env file!'
    local f
    for f in Caddyfile compose.host.yml compose.wal.yml; do
      if [ -f "$ROLLBACK_BACKUP_DIR/$f" ]; then
        copy_into_deploy_dir "$ROLLBACK_BACKUP_DIR/$f" "$DEPLOY_DIR/$f" || true
      fi
    done
  fi
  bring_up_stack "$ROLLBACK_OLD_PROJECT" || err "AUTOMATIC ROLLBACK FAILED: restore manually using $ROLLBACK_BACKUP_DIR"
}

do_cutover_stack() {
  require_paths 1
  require_docker_compose
  [ -w "$ENV_FILE" ] && [ -w "$DEPLOY_DIR" ] || die "$EXIT_USAGE" "$ENV_FILE and $DEPLOY_DIR must be writable"
  [ -f "$OVERLAY_DIR/deploy.sh" ] || die "$EXIT_USAGE" "missing $OVERLAY_DIR/deploy.sh"
  [ -f "$OVERLAY_DIR/caddy/Caddyfile" ] && [ -f "$OVERLAY_DIR/caddy/compose.host.yml" ] || die "$EXIT_USAGE" "missing caddy overlays in $OVERLAY_DIR/caddy"
  build_compose_file_args || die "$EXIT_USAGE" "$COMPOSE_FILES_ERR"
  local wal_file='' wal_rc=0
  wal_file="$(resolve_wal_compose_file)" || wal_rc=$?
  if ((wal_rc == 2)); then
    die "$EXIT_USAGE" "COMPOSE_FILE references compose.wal.yml but the file does not exist under $DEPLOY_DIR"
  fi
  if [ -n "$wal_file" ]; then
    [ -f "$OVERLAY_DIR/backup/compose.wal.yml" ] || die "$EXIT_USAGE" "missing $OVERLAY_DIR/backup/compose.wal.yml"
  fi
  if [ -f "$DEPLOY_DIR/compose.host.yml" ]; then
    check_host_compose_safe "$DEPLOY_DIR/compose.host.yml" || exit "$EXIT_FAILED"
    check_caddyfile_safe "$DEPLOY_DIR/Caddyfile" || exit "$EXIT_FAILED"
  fi

  acquire_lock
  trap '' HUP PIPE
  export_release_images

  local proj
  proj="$(detect_active_project)"
  if [ "$proj" = ludy ]; then
    die "$EXIT_USAGE" 'active COMPOSE_PROJECT_NAME is already ludy; run inspect to verify status'
  fi
  ROLLBACK_OLD_PROJECT="$proj"

  dc_proj "$proj" ps --status running --services | grep -x db >/dev/null || die "$EXIT_FAILED" "db is not running under project $proj"
  check_expected_schemas "$proj" || exit "$EXIT_FAILED"
  local pre_cluster_id='' post_cluster_id='' cid_re='^[0-9]+$'
  pre_cluster_id="$(dc_proj "$proj" exec -T db psql -U postgres -d postgres -Atc \
    'SELECT system_identifier FROM pg_control_system();' | tr -d '\r\n')"
  [[ "$pre_cluster_id" =~ $cid_re ]] || die "$EXIT_FAILED" "cannot read PostgreSQL cluster system_identifier from running $proj db container"

  local live_wal_img='' live_wal_stanza='' live_s3_prefix=''
  if [ -n "$wal_file" ]; then
    local db_cid live_repo1_path=''
    db_cid="$(dc_proj "$proj" ps -q db 2>/dev/null | head -n 1 | tr -d '\r\n')"
    [ -n "$db_cid" ] || die "$EXIT_FAILED" "cannot find running db container id for project $proj to capture WAL configuration"
    live_wal_img="$(docker inspect --format '{{.Config.Image}}' "$db_cid" 2>/dev/null | tr -d '\r\n')"
    live_wal_stanza="$(dc_proj "$proj" exec -T db printenv PGBACKREST_STANZA 2>/dev/null | tr -d '\r\n' || true)"
    live_repo1_path="$(dc_proj "$proj" exec -T db printenv PGBACKREST_REPO1_PATH 2>/dev/null | tr -d '\r\n' || true)"
    local cand_prefix=''
    case "$live_repo1_path" in
      /*/wal) cand_prefix="${live_repo1_path#/}"; cand_prefix="${cand_prefix%/wal}" ;;
      /*/wal/) cand_prefix="${live_repo1_path#/}"; cand_prefix="${cand_prefix%/wal/}" ;;
    esac
    if [[ "$cand_prefix" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] \
      && [[ "/$cand_prefix/" != */./* ]] && [[ "/$cand_prefix/" != */../* ]]; then
      live_s3_prefix="$cand_prefix"
    fi
    if [ -z "$live_wal_img" ] || [ -z "$live_wal_stanza" ] || [ -z "$live_s3_prefix" ]; then
      die "$EXIT_FAILED" "cannot inspect active WAL configuration on running db container ($proj): image='${live_wal_img}', PGBACKREST_STANZA='${live_wal_stanza}', PGBACKREST_REPO1_PATH='${live_repo1_path}'"
    fi
  fi

  local src_vols=() vol
  while IFS= read -r vol; do
    [ -n "$vol" ] || continue
    case "$vol" in
      "${proj}_media-scratch") log "skipping ephemeral volume $vol" ;;
      *) src_vols+=("$vol") ;;
    esac
  done < <(docker volume ls --format '{{.Name}}' | grep -E "^${proj}_" | sort || true)

  ((${#src_vols[@]} > 0)) || die "$EXIT_FAILED" "no Docker volumes found matching ${proj}_*"
  printf '%s\n' "${src_vols[@]}" | grep -x "${proj}_db-data" >/dev/null || die "$EXIT_FAILED" "missing required ${proj}_db-data volume"

  local stamp env_tmp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  stage_overlays "$stamp"
  env_tmp="$(umask 077 && mktemp "$(state_dir)/.env.cutover-tmp-XXXXXX")"
  TEMP_FILES+=("$env_tmp")
  rewrite_env_file "$ENV_FILE" "$env_tmp"
  local eff_svc_url_clean='' eff_svc_url_live='' svc_url_k='' svc_re='' target_svc='' retired_svc=''
  local media_host_re='^https?://crove-media(:[0-9]+)?([/?].*)?$'
  local extract_host_re='^https?://crove-extract(:[0-9]+)?([/?].*)?$'
  for svc_url_k in MEDIA_URL EXTRACT_URL; do
    eff_svc_url_clean="$(eval_dotenv_key "$env_tmp" "$svc_url_k" 1 0)" || die "$EXIT_FAILED" "cannot evaluate $svc_url_k in $env_tmp"
    eff_svc_url_live="$(eval_dotenv_key "$env_tmp" "$svc_url_k" 0 1)" || die "$EXIT_FAILED" "cannot evaluate $svc_url_k in $env_tmp"
    if [ "$svc_url_k" = MEDIA_URL ]; then
      svc_re="$media_host_re"; retired_svc='crove-media'; target_svc='http://ludy-media:8095'
    else
      svc_re="$extract_host_re"; retired_svc='crove-extract'; target_svc='http://ludy-extract:8090'
    fi
    if [[ "$eff_svc_url_clean" =~ $svc_re ]] || [[ "$eff_svc_url_live" =~ $svc_re ]]; then
      die "$EXIT_FAILED" "refusing cutover-stack: effective $svc_url_k still points to retired internal host $retired_svc; update $svc_url_k to $target_svc (or unset conflicting shell exports) before running cutover-stack"
    fi
  done
  # Keep live pre-switch WAL/S3 settings pinned until `switch-wal` (or operator S3 migration) completes (#3972).
  if [ -n "$wal_file" ]; then
    local cur_s3_clean='' cur_s3_live='' bad_s3='' eff_wal_stanza='' eff_wal_img='' eff_s3_live='' wal_tmp='' s3_tmp=''
    cur_s3_clean="$(eval_dotenv_key "$env_tmp" BACKUP_S3_PREFIX 1 0)" || die "$EXIT_FAILED" "cannot evaluate BACKUP_S3_PREFIX in $env_tmp"
    cur_s3_live="$(eval_dotenv_key "$env_tmp" BACKUP_S3_PREFIX 0 1)" || die "$EXIT_FAILED" "cannot evaluate BACKUP_S3_PREFIX in $env_tmp"
    if [ -n "$cur_s3_clean" ] && [ "$cur_s3_clean" != "$live_s3_prefix" ]; then
      bad_s3="$cur_s3_clean"
    elif [ -n "$cur_s3_live" ] && [ "$cur_s3_live" != "$live_s3_prefix" ]; then
      bad_s3="$cur_s3_live"
    fi
    if [ -n "$bad_s3" ]; then
      die "$EXIT_FAILED" "refusing cutover-stack: $ENV_FILE / shell configures BACKUP_S3_PREFIX='$bad_s3' for nightly backups while running db container archives WAL under '/$live_s3_prefix/wal'; align BACKUP_S3_PREFIX (and unset conflicting shell exports) before running cutover-stack"
    fi
    wal_tmp="$(umask 077 && mktemp "$(state_dir)/.env.cutover-wal-XXXXXX")"
    TEMP_FILES+=("$wal_tmp")
    upsert_env_kv_file "$env_tmp" "$wal_tmp" WAL_DB_IMAGE "$live_wal_img" WAL_STANZA "$live_wal_stanza"
    mv -f "$wal_tmp" "$env_tmp"
    if [ -z "$cur_s3_clean" ]; then
      s3_tmp="$(umask 077 && mktemp "$(state_dir)/.env.cutover-s3-XXXXXX")"
      TEMP_FILES+=("$s3_tmp")
      preserve_s3_prefix_default "$env_tmp" "$s3_tmp" "$live_s3_prefix"
      mv -f "$s3_tmp" "$env_tmp"
    fi
    eff_wal_stanza="$(eval_dotenv_key "$env_tmp" WAL_STANZA 0 1)" || die "$EXIT_FAILED" "cannot evaluate effective WAL_STANZA in $env_tmp"
    eff_wal_img="$(eval_dotenv_key "$env_tmp" WAL_DB_IMAGE 0 1)" || die "$EXIT_FAILED" "cannot evaluate effective WAL_DB_IMAGE in $env_tmp"
    eff_s3_live="$(eval_dotenv_key "$env_tmp" BACKUP_S3_PREFIX 0 1)" || die "$EXIT_FAILED" "cannot evaluate effective BACKUP_S3_PREFIX in $env_tmp"
    if [ "$eff_wal_stanza" != "$live_wal_stanza" ] || [ "$eff_wal_img" != "$live_wal_img" ] || [ "$eff_s3_live" != "$live_s3_prefix" ]; then
      die "$EXIT_FAILED" "refusing cutover-stack: active shell environment overrides WAL_STANZA, WAL_DB_IMAGE, or BACKUP_S3_PREFIX (effective stanza='$eff_wal_stanza', image='$eff_wal_img', s3_prefix='$eff_s3_live'; expected '$live_wal_stanza', '$live_wal_img', '$live_s3_prefix'); unset conflicting environment exports before running cutover-stack"
    fi
  else
    # Preserve dynamic BACKUP_S3_PREFIX expressions (updating empty defaults to `crove`), or pin literal `crove` (#3972).
    local cur_s3_prefix=''
    cur_s3_prefix="$(eval_dotenv_key "$env_tmp" BACKUP_S3_PREFIX 1 0)" || die "$EXIT_FAILED" "cannot evaluate BACKUP_S3_PREFIX in $env_tmp"
    if [ -z "$cur_s3_prefix" ]; then
      local s3_tmp=''
      s3_tmp="$(umask 077 && mktemp "$(state_dir)/.env.cutover-s3-XXXXXX")"
      TEMP_FILES+=("$s3_tmp")
      preserve_s3_prefix_default "$env_tmp" "$s3_tmp" crove
      mv -f "$s3_tmp" "$env_tmp"
    fi
  fi

  check_cutover_storage_mounts "$proj" "$env_tmp" "${src_vols[@]}"

  log "pulling helper copy image $VOLUME_COPY_IMAGE if needed"
  docker pull --quiet "$VOLUME_COPY_IMAGE" >/dev/null

  # Fail closed BEFORE mutating anything if any target ludy_* volume is already populated.
  for vol in "${src_vols[@]}"; do
    local suffix="${vol#"${proj}_"}"
    local dst="ludy_$suffix"
    if docker volume inspect "$dst" >/dev/null 2>&1; then
      local existing
      existing="$(docker run --rm --network none -v "${dst}:/dst:ro" --entrypoint sh "$VOLUME_COPY_IMAGE" -c 'find /dst -mindepth 1 -maxdepth 1 -print -quit')"
      if [ -n "$existing" ]; then
        die "$EXIT_FAILED" "target volume $dst already exists and is non-empty; refusing to overwrite"
      fi
    fi
  done

  local backup_dir f
  backup_dir="$(state_dir)/cutover-backup-$stamp"
  (
    umask 077
    mkdir -p "$backup_dir"
    cp "$ENV_FILE" "$backup_dir/env.pre-cutover"
    chmod 0600 "$backup_dir/env.pre-cutover"
    for f in Caddyfile compose.host.yml compose.wal.yml; do
      if [ -f "$DEPLOY_DIR/$f" ]; then cp "$DEPLOY_DIR/$f" "$backup_dir/$f"; fi
    done
  )
  ROLLBACK_BACKUP_DIR="$backup_dir"

  log 'taking logical PostgreSQL backup before stopping stack'
  (
    umask 077
    dc_proj "$proj" exec -T db pg_dump -U postgres -d postgres --format=custom --exclude-table-data=ludy_kernel.context_key --exclude-table-data=crove_kernel.context_key >"$backup_dir/db.dump"
    [ -s "$backup_dir/db.dump" ]
  )
  dc_proj "$proj" exec -T db pg_restore --list <"$backup_dir/db.dump" >/dev/null

  # Arm EXIT-based rollback before stopping services or copying volumes.
  LUDY_VOLUMES_COMMITTED=0
  ROLLBACK_ARMED=1

  log "stopping running $proj services cleanly for offline volume copy"
  local stop_list=() s
  while IFS= read -r s; do
    [ -n "$s" ] && [ "$s" != db ] && stop_list+=("$s")
  done < <(dc_proj "$proj" ps --status running --services || true)
  if ((${#stop_list[@]} > 0)); then
    dc_proj "$proj" stop "${stop_list[@]}"
  fi
  dc_proj "$proj" stop -t 60 db

  for vol in "${src_vols[@]}"; do
    local suffix="${vol#"${proj}_"}"
    local dst="ludy_$suffix"
    if ! docker volume inspect "$dst" >/dev/null 2>&1; then
      docker volume create \
        --label com.docker.compose.project=ludy \
        --label "com.docker.compose.volume=$suffix" \
        --label com.docker.compose.version=2 \
        "$dst" >/dev/null
      CREATED_LUDY_VOLUMES+=("$dst")
    fi
    log "copying Docker volume $vol -> $dst"
    docker run --rm --network none \
      -v "${vol}:/src:ro" \
      -v "${dst}:/dst" \
      --entrypoint bash "$VOLUME_COPY_IMAGE" -c '
        set -euo pipefail
        tar -C /src --numeric-owner -cpf - . | tar -C /dst --numeric-owner -xpf -
        src_count="$(find /src -mindepth 1 | wc -l | tr -d " ")"
        dst_count="$(find /dst -mindepth 1 | wc -l | tr -d " ")"
        [ "$src_count" -eq "$dst_count" ] || { echo "volume count mismatch for $1 -> $2: $src_count != $dst_count" >&2; exit 1; }
        if [ -f /src/PG_VERSION ]; then
          [ -f /dst/PG_VERSION ] && [ -f /dst/global/pg_control ] || { echo "missing PostgreSQL control files in $2" >&2; exit 1; }
        fi
        printf "verified %s -> %s (%s entries)\n" "$1" "$2" "$dst_count"
      ' _ "$vol" "$dst"
  done

  log "removing stopped containers/networks of $proj (preserving ${proj}_* volumes)"
  dc_proj "$proj" down --remove-orphans

  if [ -f "$DEPLOY_DIR/compose.host.yml" ]; then
    check_host_compose_safe "$DEPLOY_DIR/compose.host.yml" || return 1
    check_caddyfile_safe "$DEPLOY_DIR/Caddyfile" || return 1
    log 'updating Caddyfile and compose.host.yml from staged overlays'
    copy_into_deploy_dir "$STAGE_DIR/caddy/Caddyfile" "$DEPLOY_DIR/Caddyfile"
    copy_into_deploy_dir "$STAGE_DIR/caddy/compose.host.yml" "$DEPLOY_DIR/compose.host.yml"
  fi
  if [ -f "$DEPLOY_DIR/compose.wal.yml" ]; then
    [ -f "$STAGE_DIR/backup/compose.wal.yml" ] || die "$EXIT_FAILED" 'missing staged backup/compose.wal.yml'
    log 'updating compose.wal.yml from staged overlay'
    copy_into_deploy_dir "$STAGE_DIR/backup/compose.wal.yml" "$DEPLOY_DIR/compose.wal.yml"
  fi

  log 'rewriting env file with LUDY_* and COMPOSE_PROJECT_NAME=ludy'
  write_env_in_place "$env_tmp"
  rm -f "$env_tmp"

  dc_proj ludy config --quiet

  # Point of no return (B1): once project ludy starts containers against ludy_* volumes, rollback must NEVER
  # delete CREATED_LUDY_VOLUMES or restart stale crove volumes. Keep caddy offline until checks pass.
  LUDY_VOLUMES_COMMITTED=1
  bring_up_stack ludy 0 "$pre_cluster_id" "$proj"

  local has_caddy=0 defer_smoke_url=0 ludy_services=''
  ludy_services="$(dc_proj ludy config --services)" || \
    die "$EXIT_FAILED" 'cannot list compose services for project ludy'
  [ -n "$ludy_services" ] || \
    die "$EXIT_FAILED" 'compose config --services returned an empty service list for project ludy'
  if printf '%s\n' "$ludy_services" | grep -qx caddy; then
    has_caddy=1
  fi
  if ((has_caddy)) && [ -n "$SMOKE_URL" ] && ! is_loopback_url "$SMOKE_URL"; then
    defer_smoke_url=1
  fi

  if ((defer_smoke_url)); then
    wait_local_ready ludy 1
  else
    wait_local_ready ludy
  fi
  log 'running loopback smoke check on local API'
  LUDY_DEPLOY_DIR="$DEPLOY_DIR" LUDY_ENV_FILE="$ENV_FILE" \
    bash "$STAGE_DIR/deploy.sh" smoke "$READY_URL" ${RELEASE_BUILD:+"$RELEASE_BUILD"}

  check_expected_schemas ludy
  post_cluster_id="$(dc_proj ludy exec -T db psql -U postgres -d postgres -Atc \
    'SELECT system_identifier FROM pg_control_system();' | tr -d '\r\n')"
  if [ -z "$post_cluster_id" ] || [ "$post_cluster_id" != "$pre_cluster_id" ]; then
    err "refusing to open traffic: ludy db cluster system_identifier ('${post_cluster_id:-unknown}') does not match pre-cutover $proj cluster ('$pre_cluster_id')"
    return 1
  fi
  local legacy_sessions
  legacy_sessions="$(dc_proj ludy exec -T db psql -U postgres -d postgres -Atc \
    "SELECT count(*) FROM pg_stat_activity WHERE usename LIKE 'crove_%';")"
  if [ "$legacy_sessions" != 0 ]; then
    err "found $legacy_sessions active crove_* sessions after cutover"
    return 1
  fi

  if ((has_caddy)); then
    log 'starting caddy on project ludy after checks passed'
    dc_proj ludy up -d --no-build --no-deps --wait --wait-timeout "$WAIT_TIMEOUT" caddy
    dc_proj ludy restart caddy
  fi

  if ((defer_smoke_url)); then
    wait_local_ready ludy
    log "running smoke check against --smoke-url ($READY_URL) after caddy start"
    LUDY_DEPLOY_DIR="$DEPLOY_DIR" LUDY_ENV_FILE="$ENV_FILE" \
      bash "$STAGE_DIR/deploy.sh" smoke "$READY_URL" ${RELEASE_BUILD:+"$RELEASE_BUILD"}
  fi

  local mounts_content='' db_mount_seen=0 svc cid m_lines m_dst m_type m_name m_src spec seen_mount_lines=''
  for svc in db crove ludy api worker; do
    cid="$(dc_proj ludy ps -q "$svc" 2>/dev/null | head -n 1 || true)"
    [ -n "$cid" ] || continue
    m_lines="$(docker inspect --format '{{range .Mounts}}{{.Destination}}|{{.Type}}|{{.Name}}|{{.Source}}{{"\n"}}{{end}}' "$cid")" || die "$EXIT_FAILED" "cannot inspect mounts of running $svc container ($cid)"
    while IFS='|' read -r m_dst m_type m_name m_src; do
      [ -n "$m_dst" ] || continue
      m_dst="${m_dst%/}"
      case "$m_dst" in
        /var/lib/postgresql/data | /data/files | /data/keys | /data/archive) ;;
        *) continue ;;
      esac
      case "$m_type" in
        volume)
          [ -n "$m_name" ] || continue
          spec="volume:$m_name"
          ;;
        bind)
          [ -n "$m_src" ] || continue
          m_src="${m_src%/}"
          [ -n "$m_src" ] || m_src='/'
          spec="bind:$m_src"
          ;;
        *) continue ;;
      esac
      local entry="${m_dst}=${spec}"
      case $'\n'"$seen_mount_lines"$'\n' in
        *$'\n'"$entry"$'\n'*) continue ;;
      esac
      seen_mount_lines="${seen_mount_lines:+$seen_mount_lines$'\n'}$entry"
      mounts_content="${mounts_content:+$mounts_content$'\n'}$entry"
      if [ "$m_dst" = /var/lib/postgresql/data ]; then db_mount_seen=1; fi
    done <<<"$m_lines"
  done
  ((db_mount_seen == 1)) || die "$EXIT_FAILED" 'could not inspect /var/lib/postgresql/data mount on running ludy db container'
  local live_pgdata='' live_pg_sub=''
  live_pgdata="$(dc_proj ludy exec -T db printenv PGDATA 2>/dev/null | tr -d '\r\n' || true)"
  live_pg_sub="$(normalize_pgdata_subpath "$live_pgdata")" || die "$EXIT_FAILED" "unsupported live db PGDATA path '$live_pgdata'"
  mounts_content+=$'\nPGDATA_SUB='"$live_pg_sub"
  (
    umask 077
    mkdir -p "$(state_dir)"
    printf 'ludy\n' >"$(state_dir)/project.tmp" && mv -f "$(state_dir)/project.tmp" "$(state_dir)/project"
    printf '%s\n' "$mounts_content" >"$(state_dir)/mounts.tmp" && mv -f "$(state_dir)/mounts.tmp" "$(state_dir)/mounts"
  )
  ROLLBACK_ARMED=0
  log "cutover-stack SUCCEEDED: project=ludy running cleanly; old ${proj}_* volumes retained until prune-old-volumes"
}

rollback_switch_wal() {
  [ "${WAL_ROLLBACK_ARMED:-0}" = 1 ] || return 0
  WAL_ROLLBACK_ARMED=0
  err "switch-wal failed; restoring previous .env, compose.wal.yml, and prior pgBackRest stanza (${WAL_ROLLBACK_STANZA:-crove})"
  if [ -n "$WAL_ROLLBACK_ENV" ] && [ -f "$WAL_ROLLBACK_ENV" ]; then
    write_env_in_place "$WAL_ROLLBACK_ENV" || true
  fi
  if [ -n "$WAL_ROLLBACK_COMPOSE" ] && [ -f "$WAL_ROLLBACK_COMPOSE" ]; then
    copy_into_deploy_dir "$WAL_ROLLBACK_COMPOSE" "$DEPLOY_DIR/compose.wal.yml" || true
  fi
  dc_proj "$WAL_ROLLBACK_PROJECT" up -d --no-build --no-deps db || true
  wait_db_ready "$WAL_ROLLBACK_PROJECT" || true
  local restore_stanza="${WAL_ROLLBACK_STANZA:-crove}"
  if ! env -u BACKUP_S3_PREFIX -u WAL_DB_IMAGE -u COMPOSE_PROJECT_NAME \
    WAL_STANZA="$restore_stanza" LUDY_DIR="$DEPLOY_DIR" CROVE_DIR="$DEPLOY_DIR" \
    bash "$STAGE_DIR/backup/wal.sh" setup || \
    ! env -u BACKUP_S3_PREFIX -u WAL_DB_IMAGE -u COMPOSE_PROJECT_NAME \
    WAL_STANZA="$restore_stanza" LUDY_DIR="$DEPLOY_DIR" CROVE_DIR="$DEPLOY_DIR" \
    bash "$STAGE_DIR/backup/wal.sh" check; then
    err "AUTOMATIC WAL ROLLBACK FAILED: restore WAL_STANZA=$restore_stanza manually with wal.sh setup and wal.sh check"
  fi
}

do_switch_wal() {
  require_paths 1
  require_docker_compose
  [ "$ENV_FILE" = "$DEPLOY_DIR/.env" ] || die "$EXIT_USAGE" "switch-wal requires --env-file to be $DEPLOY_DIR/.env (wal.sh reads LUDY_DIR/.env)"
  [ -w "$ENV_FILE" ] && [ -w "$DEPLOY_DIR" ] || die "$EXIT_USAGE" "$ENV_FILE and $DEPLOY_DIR must be writable"
  build_compose_file_args || die "$EXIT_USAGE" "$COMPOSE_FILES_ERR"
  env_compose_file_lists compose.wal.yml || die "$EXIT_USAGE" "COMPOSE_FILE in $ENV_FILE does not list compose.wal.yml"
  local wal_file=''
  wal_file="$(resolve_wal_compose_file)" || die "$EXIT_USAGE" "compose.wal.yml listed in $ENV_FILE does not exist under $DEPLOY_DIR"
  [ -f "$OVERLAY_DIR/wal/Dockerfile" ] || die "$EXIT_USAGE" "missing $OVERLAY_DIR/wal/Dockerfile"
  [ -f "$OVERLAY_DIR/backup/compose.wal.yml" ] && [ -f "$OVERLAY_DIR/backup/wal.sh" ] || die "$EXIT_USAGE" "missing backup scripts in $OVERLAY_DIR/backup"

  acquire_lock
  trap '' HUP PIPE
  export_release_images

  local proj stamp backup_env backup_compose env_tmp info_out backup_count pre_stanza=''
  proj="$(detect_active_project)"
  pre_stanza="$(dc_proj "$proj" exec -T db printenv PGBACKREST_STANZA 2>/dev/null | tr -d '\r\n' || true)"
  if [ -z "$pre_stanza" ]; then
    pre_stanza="$(eval_dotenv_key "$ENV_FILE" WAL_STANZA 1)" || die "$EXIT_FAILED" "cannot evaluate WAL_STANZA in $ENV_FILE"
    [ -n "$pre_stanza" ] || pre_stanza='crove'
  fi
  WAL_ROLLBACK_STANZA="$pre_stanza"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_env="$(state_dir)/env.pre-switch-wal-$stamp"
  backup_compose="$(state_dir)/compose.wal.pre-switch-wal-$stamp"
  (
    umask 077
    cp "$ENV_FILE" "$backup_env"
    chmod 0600 "$backup_env"
    cp "$wal_file" "$backup_compose"
  )
  stage_overlays "$stamp"

  WAL_ROLLBACK_ENV="$backup_env"
  if [ "$wal_file" = "$DEPLOY_DIR/compose.wal.yml" ]; then
    WAL_ROLLBACK_COMPOSE="$backup_compose"
  else
    WAL_ROLLBACK_COMPOSE=''
  fi
  WAL_ROLLBACK_PROJECT="$proj"
  WAL_ROLLBACK_ARMED=1

  if [ "$wal_file" = "$DEPLOY_DIR/compose.wal.yml" ]; then
    log 'syncing latest compose.wal.yml and building ludy-db:local'
    copy_into_deploy_dir "$STAGE_DIR/backup/compose.wal.yml" "$DEPLOY_DIR/compose.wal.yml"
  else
    log "building ludy-db:local (keeping checkout compose file $wal_file)"
  fi
  docker build -t ludy-db:local "$STAGE_DIR/wal"

  env_tmp="$(umask 077 && mktemp "$(state_dir)/.env.wal-tmp-XXXXXX")"
  TEMP_FILES+=("$env_tmp")
  upsert_env_kv_file "$ENV_FILE" "$env_tmp" WAL_STANZA ludy BACKUP_S3_PREFIX ludy WAL_DB_IMAGE 'ludy-db:local'

  write_env_in_place "$env_tmp"
  rm -f "$env_tmp"

  log 'recreating db with WAL_STANZA=ludy and image ludy-db:local'
  dc_proj "$proj" up -d --no-build --no-deps db
  wait_db_ready "$proj"

  log 'running wal.sh setup, check, and info for stanza ludy'
  env -u WAL_STANZA -u BACKUP_S3_PREFIX -u WAL_DB_IMAGE -u COMPOSE_PROJECT_NAME \
    LUDY_DIR="$DEPLOY_DIR" CROVE_DIR="$DEPLOY_DIR" bash "$STAGE_DIR/backup/wal.sh" setup
  env -u WAL_STANZA -u BACKUP_S3_PREFIX -u WAL_DB_IMAGE -u COMPOSE_PROJECT_NAME \
    LUDY_DIR="$DEPLOY_DIR" CROVE_DIR="$DEPLOY_DIR" bash "$STAGE_DIR/backup/wal.sh" check
  info_out="$(env -u WAL_STANZA -u BACKUP_S3_PREFIX -u WAL_DB_IMAGE -u COMPOSE_PROJECT_NAME \
    LUDY_DIR="$DEPLOY_DIR" CROVE_DIR="$DEPLOY_DIR" bash "$STAGE_DIR/backup/wal.sh" info)"
  # Log only redacted summary to keep S3 bucket/endpoint details out of public CI logs (L2).
  printf '%s\n' "$info_out" | grep -F 'stanza: ludy' >/dev/null || {
    err 'wal.sh info did not report stanza: ludy'
    return 1
  }
  printf '%s\n' "$info_out" | grep -F 'status: ok' >/dev/null || {
    err 'wal.sh info did not report status: ok'
    return 1
  }
  backup_count="$(printf '%s\n' "$info_out" | grep -cE '(full|diff|incr) backup:' || true)"
  log "wal.sh info verified (stanza=ludy status=ok backups=$backup_count)"

  WAL_ROLLBACK_ARMED=0
  log 'switch-wal SUCCEEDED: stanza ludy is active and checked'
}

# Verifies a completed cold/logical backup.sh run for project ludy in BACKUP_DIR (non-WAL safety gate).
COLD_BACKUP_RUN_ID=''
verify_cold_ludy_backup() {
  local backup_dir='' last_success='' line='' run_id='' run_dir=''
  local run_id_re='^RUN_ID=([0-9]{8}T[0-9]{6}Z)$'
  local sha_re='^([0-9a-f]{64})[[:space:]]+(\./)?db\.dump$'
  local expected_sha='' actual_sha=''

  COLD_BACKUP_RUN_ID=''
  backup_dir="$(eval_dotenv_key "$ENV_FILE" BACKUP_DIR 0 1 2>/dev/null)" || return 1
  [ -n "$backup_dir" ] || backup_dir="$DEPLOY_DIR/.data/backups"
  if [[ "$backup_dir" != /* ]]; then
    backup_dir="$DEPLOY_DIR/$backup_dir"
  fi
  [[ "$backup_dir" != *..* ]] || return 1

  last_success="$backup_dir/last-success"
  [ ! -L "$last_success" ] && [ -f "$last_success" ] && [ -r "$last_success" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $run_id_re ]]; then
      run_id="${BASH_REMATCH[1]}"
      break
    fi
  done <"$last_success"
  [ -n "$run_id" ] || return 1

  run_dir="$backup_dir/$run_id"
  [ ! -L "$run_dir" ] && [ -d "$run_dir" ] || return 1
  [ ! -L "$run_dir/meta.env" ] && [ -f "$run_dir/meta.env" ] && [ -r "$run_dir/meta.env" ] || return 1
  [ ! -L "$run_dir/SHA256SUMS" ] && [ -f "$run_dir/SHA256SUMS" ] && [ -r "$run_dir/SHA256SUMS" ] || return 1
  [ ! -L "$run_dir/db.dump" ] && [ -f "$run_dir/db.dump" ] && [ -s "$run_dir/db.dump" ] || return 1

  grep -Fx 'COMPOSE_PROJECT=ludy' "$run_dir/meta.env" >/dev/null || return 1
  grep -Fx "RUN_ID=$run_id" "$run_dir/meta.env" >/dev/null || return 1

  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ $sha_re ]]; then
      expected_sha="${BASH_REMATCH[1]}"
      break
    fi
  done <"$run_dir/SHA256SUMS"
  [ -n "$expected_sha" ] || return 1

  actual_sha="$(hash_stdin_sha256 <"$run_dir/db.dump")" || return 1
  [ "$actual_sha" = "$expected_sha" ] || return 1

  dc_proj ludy exec -T db pg_restore --list <"$run_dir/db.dump" >/dev/null 2>&1 || return 1
  COLD_BACKUP_RUN_ID="$run_id"
  return 0
}

do_prune_old_volumes() {
  require_paths 0
  require_docker_compose
  build_compose_file_args || die "$EXIT_USAGE" "$COMPOSE_FILES_ERR"
  acquire_lock
  trap '' HUP PIPE
  export_release_images

  local proj
  proj="$(detect_active_project)"
  [ "$proj" = ludy ] || die "$EXIT_USAGE" "COMPOSE_PROJECT_NAME must be ludy before pruning crove_* volumes (currently $proj)"

  dc_proj ludy ps --status running --services | grep -x db >/dev/null || die "$EXIT_FAILED" 'db is not running under project ludy'
  wait_local_ready ludy || die "$EXIT_FAILED" 'ludy API /readyz is not ready'

  local ids ids_arr=() mounted='' cid
  ids="$(docker ps -aq)"
  while IFS= read -r cid; do
    [ -n "$cid" ] && ids_arr+=("$cid")
  done <<<"$ids"
  if ((${#ids_arr[@]} > 0)); then
    local inspect_mounts=''
    if ! inspect_mounts="$(docker inspect -f '{{range .Mounts}}{{println .Name}}{{end}}' "${ids_arr[@]}")"; then
      die "$EXIT_FAILED" 'refusing to prune: cannot inspect container mounts'
    fi
    mounted="$(printf '%s\n' "$inspect_mounts" | grep -E '^crove_' | sort -u || true)"
  fi
  if [ -n "$mounted" ]; then
    die "$EXIT_FAILED" "refusing to prune: container(s) still reference crove_* volume(s): $mounted"
  fi

  local old_vols=() v need_copy_probe=0
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    old_vols+=("$v")
    case "$v" in
      crove_media-scratch) ;;
      *) need_copy_probe=1 ;;
    esac
  done < <(docker volume ls --format '{{.Name}}' | grep -E '^crove_' | sort || true)

  # L1: Verify every non-ephemeral crove_<suffix> has a valid ludy_<suffix> replacement BEFORE pruning.
  # Always require ludy_db-data to be non-empty; for other volumes (e.g. crove_files on an S3 pilot),
  # allow empty -> empty when crove_<suffix> itself is empty, and refuse if source had data.
  if ((need_copy_probe)); then
    docker pull --quiet "$VOLUME_COPY_IMAGE" >/dev/null
    for v in "${old_vols[@]}"; do
      case "$v" in
        crove_media-scratch) continue ;;
      esac
      local suffix="${v#crove_}" dst="ludy_${v#crove_}" existing src_existing
      docker volume inspect "$dst" >/dev/null 2>&1 || die "$EXIT_FAILED" "refusing to prune $v: matching replacement volume $dst does not exist"
      existing="$(docker run --rm --network none -v "${dst}:/dst:ro" --entrypoint sh "$VOLUME_COPY_IMAGE" -c 'find /dst -mindepth 1 -maxdepth 1 -print -quit')"
      if [ "$suffix" = db-data ]; then
        [ -n "$existing" ] || die "$EXIT_FAILED" "refusing to prune $v: matching replacement volume $dst ($suffix) is empty"
        local pg_data='' pg_sub=''
        pg_data="$(dc_proj ludy exec -T db printenv PGDATA 2>/dev/null | tr -d '\r\n' || true)"
        pg_sub="$(normalize_pgdata_subpath "$pg_data")" || die "$EXIT_FAILED" "refusing to prune $v: unsupported db PGDATA path '$pg_data'"
        docker run --rm --network none --user 0:0 \
          -e "PG_SUBDIR=$pg_sub" \
          -v "${v}:/src:ro" -v "${dst}:/dst:ro" \
          --entrypoint sh "$VOLUME_COPY_IMAGE" -c '
            set -eu
            src_dir="/src${PG_SUBDIR:+/$PG_SUBDIR}"
            dst_dir="/dst${PG_SUBDIR:+/$PG_SUBDIR}"
            [ -f "$src_dir/PG_VERSION" ] && [ -f "$dst_dir/PG_VERSION" ] || exit 1
            src_id="$(pg_controldata "$src_dir" | sed -n "s/^Database system identifier:[[:space:]]*//p" | head -n 1)"
            dst_id="$(pg_controldata "$dst_dir" | sed -n "s/^Database system identifier:[[:space:]]*//p" | head -n 1)"
            [ -n "$src_id" ] && [ "$src_id" = "$dst_id" ]
          ' >/dev/null 2>&1 || die "$EXIT_FAILED" "refusing to prune $v: $dst does not match $v PostgreSQL cluster system identifier"
      elif [ -z "$existing" ]; then
        src_existing="$(docker run --rm --network none -v "${v}:/dst:ro" --entrypoint sh "$VOLUME_COPY_IMAGE" -c 'find /dst -mindepth 1 -maxdepth 1 -print -quit')"
        if [ -n "$src_existing" ]; then
          die "$EXIT_FAILED" "refusing to prune $v: source volume was non-empty but replacement volume $dst ($suffix) is empty"
        fi
      fi
    done
  fi

  # L1: When WAL archiving is active, refuse to prune without a verified healthy backup under stanza ludy.
  # When WAL archiving is off, check for a verified cold backup.sh run before deleting temporary db.dump files.
  local wal_probe='' wal_probe_rc=0 wal_active=0 cold_backup_ok=0
  wal_probe="$(resolve_wal_compose_file)" || wal_probe_rc=$?
  if ((wal_probe_rc == 2)); then
    die "$EXIT_FAILED" "cannot resolve compose.wal.yml from $ENV_FILE; refusing to prune crove_* volumes while WAL configuration is unreadable or missing"
  fi
  if [ -n "$wal_probe" ] || env_compose_file_lists compose.wal.yml; then
    wal_active=1
    [ "$ENV_FILE" = "$DEPLOY_DIR/.env" ] || die "$EXIT_USAGE" "prune-old-volumes with WAL requires --env-file to be $DEPLOY_DIR/.env (wal.sh reads LUDY_DIR/.env)"
    [ -n "$OVERLAY_DIR" ] && [ -f "$OVERLAY_DIR/backup/wal.sh" ] || die "$EXIT_USAGE" 'prune-old-volumes requires --overlay-dir with backup/wal.sh when compose.wal.yml is active'
    local stanza wal_info wal_backups
    stanza="$(eval_dotenv_key "$ENV_FILE" WAL_STANZA 1)" || die "$EXIT_FAILED" "cannot evaluate WAL_STANZA in $ENV_FILE"
    [ "$stanza" = ludy ] || die "$EXIT_FAILED" "refusing to prune: WAL_STANZA must be ludy before removing crove_* volumes (currently ${stanza:-crove})"
    wal_info="$(env -u WAL_STANZA -u BACKUP_S3_PREFIX -u WAL_DB_IMAGE -u COMPOSE_PROJECT_NAME \
      LUDY_DIR="$DEPLOY_DIR" CROVE_DIR="$DEPLOY_DIR" bash "$OVERLAY_DIR/backup/wal.sh" info)" || die "$EXIT_FAILED" 'wal.sh info failed on stanza ludy'
    printf '%s\n' "$wal_info" | grep -F 'stanza: ludy' >/dev/null || die "$EXIT_FAILED" 'refusing to prune: wal.sh info did not report stanza: ludy'
    printf '%s\n' "$wal_info" | grep -F 'status: ok' >/dev/null || die "$EXIT_FAILED" 'refusing to prune: stanza ludy status is not ok'
    wal_backups="$(printf '%s\n' "$wal_info" | grep -cE '(full|diff|incr) backup:' || true)"
    ((wal_backups > 0)) || die "$EXIT_FAILED" 'refusing to prune: no verified backup exists on stanza ludy yet'
    log "WAL backup gate passed (stanza=ludy status=ok backups=$wal_backups)"
  elif verify_cold_ludy_backup; then
    cold_backup_ok=1
    log "cold backup check passed (run=$COLD_BACKUP_RUN_ID project=ludy)"
  fi

  if ((${#old_vols[@]} > 0)); then
    log "removing old Docker volumes: ${old_vols[*]}"
    docker volume rm "${old_vols[@]}"
  else
    log 'no crove_* volumes left to remove'
  fi

  if docker image inspect crove-db:local >/dev/null 2>&1; then
    local used_by
    used_by="$(docker ps -a --filter ancestor=crove-db:local -q || true)"
    if [ -z "$used_by" ]; then
      log 'removing unused crove-db:local image'
      docker image rm crove-db:local || true
    fi
  fi

  # L2: Remove temporary unencrypted logical dumps only once a verified post-cutover backup exists
  # (WAL stanza ludy backup when WAL is active, or verified cold backup.sh run when WAL is off).
  local dump dumps_removed=0 dumps_retained=0
  for dump in "$(state_dir)"/cutover-backup-*/db.dump; do
    [ -f "$dump" ] || continue
    if ((wal_active == 1)) || ((cold_backup_ok == 1)); then
      rm -f "$dump"
      dumps_removed=$((dumps_removed + 1))
    else
      chmod 0600 "$dump" 2>/dev/null || true
      dumps_retained=$((dumps_retained + 1))
    fi
  done
  if ((wal_active == 1)) || ((cold_backup_ok == 1)); then
    log "removed $dumps_removed temporary cutover db.dump file(s)"
  elif ((dumps_retained > 0)); then
    log "retained $dumps_retained cutover db.dump file(s): WAL archiving is off and no verified ludy cold backup exists in BACKUP_DIR; run backup.sh and verify before removing manually"
  else
    log 'no temporary cutover db.dump file(s) to remove'
  fi

  log 'prune-old-volumes SUCCEEDED'
}

do_rewrite_env_cmd() {
  (($# == 2)) || die "$EXIT_USAGE" 'usage: cutover-ludy.sh rewrite-env <input> <output>'
  rewrite_env_file "$1" "$2"
}

main() {
  local cmd="${1:-}"
  shift || true
  if [ "$cmd" = rewrite-env ]; then
    do_rewrite_env_cmd "$@"
    return 0
  fi
  while (($# > 0)); do
    parse_common_option "$@"
    ((OPT_SHIFT > 0)) || die "$EXIT_USAGE" "unknown option $1"
    shift "$OPT_SHIFT"
  done
  case "$cmd" in
    inspect) do_inspect ;;
    cutover-stack) do_cutover_stack ;;
    switch-wal) do_switch_wal ;;
    prune-old-volumes) do_prune_old_volumes ;;
    *) die "$EXIT_USAGE" 'usage: cutover-ludy.sh inspect|cutover-stack|switch-wal|prune-old-volumes|rewrite-env ...' ;;
  esac
}

main "$@"
