// SPDX-License-Identifier: AGPL-3.0-only
// CI pulls Docker Hub images through a mirror (#9467): anonymous Docker Hub pulls from shared runner addresses fail with 429.
// Service containers and `docker run` name the mirror directly (a daemon restart would stop service containers), jobs that build
// or start the compose stack point the daemon at the mirror before their first docker command, and BuildKit gets it too.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string): string => readFileSync(`${ROOT}${file}`, 'utf8');
const MIRROR_STEP = 'run: bash tools/ci/docker-hub-mirror.sh\n';

function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe('Docker Hub mirror in CI (#9467)', () => {
  const ci = read('.github/workflows/ci.yml');
  const e2e = read('.github/workflows/e2e.yml');
  const workflows = [ci, e2e, read('.github/workflows/protected.yml')];

  it('names the mirror on every service image and docker run of a Docker Hub image', () => {
    for (const w of workflows) {
      expect(w).not.toMatch(/^\s+image: (postgres|supabase\/postgres|pgsty\/minio):/m);
      expect(w).not.toMatch(/^\s+pgsty\/minio:/m);
      for (const ref of w.match(/mirror\.gcr\.io\/\S+/g) ?? []) expect(ref).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
  });

  it('points the daemon at the mirror before the first docker command, only in jobs without services', () => {
    const jobs: [string, string][] = [
      ...['web', 'kernel-image', 'extract-image', 'media-image', 'bot-image', 'split-stack', 'mcp-conformance'].map((n): [string, string] => [n, job(ci, n)]),
      ...['shard', 'ai'].map((n): [string, string] => [n, job(e2e, n)]),
    ];
    for (const [name, whole] of jobs) {
      expect(whole, name).not.toMatch(/^ {4}services:/m);
      const text = whole
        .slice(whole.indexOf('\n    steps:\n'))
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      const at = text.indexOf(MIRROR_STEP);
      expect(at, name).toBeGreaterThan(-1);
      const firstDocker = text.search(/docker (build|run|compose)|\$COMPOSE|setup-buildx-action|stack:up/);
      expect(firstDocker, name).toBeGreaterThan(at);
    }
  });

  it('gives BuildKit the mirror for its own base image pulls', () => {
    expect(job(e2e, 'shard')).toContain('buildkitd-config-inline: |\n            [registry."docker.io"]\n              mirrors = ["mirror.gcr.io"]\n');
  });

  it('keeps the script failing closed when the daemon does not take the mirror', () => {
    const script = read('tools/ci/docker-hub-mirror.sh');
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('."registry-mirrors" = [$m]');
    expect(script).toMatch(/exit 1/);
  });
});
