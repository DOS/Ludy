#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Points the runner's Docker daemon at a Docker Hub pull-through mirror (#9467). Anonymous pulls from Docker Hub on GitHub's
# shared runner addresses fail with `429 Too Many Requests` / `authentication required`, which stopped every job that builds an
# image or starts the compose stack. The daemon tries the mirror first and falls back to Docker Hub on its own, so a miss on the
# mirror never fails a pull that Docker Hub would serve. Images stay pinned by digest: a digest names the same bytes on any
# registry, so the mirror cannot change what runs.
# Run it before the job's first docker command and never in a job with `services:` (restarting the daemon stops their containers).
# Usage: tools/ci/docker-hub-mirror.sh [mirror URL]
set -euo pipefail

MIRROR="${1:-https://mirror.gcr.io}"
CONF=/etc/docker/daemon.json

current='{}'
if sudo test -s "$CONF"; then current="$(sudo cat "$CONF")"; fi
printf '%s' "$current" | jq --arg m "$MIRROR" '."registry-mirrors" = [$m]' | sudo tee "$CONF" > /dev/null
sudo systemctl restart docker

for _ in $(seq 1 30); do
  if docker info > /dev/null 2>&1; then break; fi
  sleep 1
done
mirrors="$(docker info --format '{{json .RegistryConfig.Mirrors}}')"
case "$mirrors" in
  *"${MIRROR%/}"*) echo "Docker Hub mirror: $mirrors" ;;
  *) echo "docker-hub-mirror: the daemon did not take the mirror ($mirrors)" >&2; exit 1 ;;
esac
