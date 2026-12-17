// SPDX-License-Identifier: AGPL-3.0-only
// The layer cache of the E2E shards' and AI job's images (#9387): Buildx builds the compose stack's images once per shard from a GitHub Actions
// cache, and only shard 1 of a push to dev or main writes that cache (merged code, one writer). A pull request only reads it, the
// buildx binary and the BuildKit image are pinned, and the stack then starts without building, so every image it runs must be one
// the bake step built.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string): string => readFileSync(`${ROOT}${file}`, 'utf8');
const withoutComments = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

// A job's text, from its key to the next job's.
function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

// A step's text, from its `- name:` line to the next step.
function step(text: string, name: string): string {
  const start = text.indexOf(`      - name: ${name}\n`);
  expect(start, `step ${name}`).toBeGreaterThan(-1);
  const rest = text.slice(start);
  const next = rest.slice(1).search(/\n {6}- /);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

// The services of a compose file with their own keys: name -> the service's block.
function services(compose: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = compose.slice(compose.indexOf('\nservices:\n') + '\nservices:\n'.length);
  const end = body.search(/\n[A-Za-z]/);
  const block = end === -1 ? body : body.slice(0, end);
  const parts = block.split(/\n(?= {2}[a-z][\w-]*:\n)/);
  for (const part of parts) {
    const m = /^ {2}([a-z][\w-]*):\n/.exec(part.startsWith('\n') ? part.slice(1) : part);
    if (m?.[1]) out.set(m[1], part);
  }
  return out;
}

const shard = withoutComments(job(read('.github/workflows/e2e.yml'), 'shard'));
const READ_ONLY = 'Build the images (reads the layer cache)';
const READ_WRITE = 'Build the images (reads and writes the layer cache)';
const TARGETS = ['ludy', 'ludy-extract', 'ludy-media'];

describe('the layer cache of the E2E shard images (#9387)', () => {
  it('pins the actions by commit, buildx by version and BuildKit by digest, and never caches the buildx binary', () => {
    expect(shard.match(/uses: docker\/setup-buildx-action@[0-9a-f]{40} # v\d+\.\d+\.\d+/g)).toHaveLength(1);
    expect(shard.match(/uses: docker\/bake-action@[0-9a-f]{40} # v\d+\.\d+\.\d+/g)).toHaveLength(2);
    expect(shard).not.toMatch(/uses: docker\/[\w-]+@(?![0-9a-f]{40} )/);
    expect(shard).toMatch(/\n {10}version: v\d+\.\d+\.\d+\n/);
    expect(shard).toMatch(/driver-opts: image=moby\/buildkit:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}\n/);
    expect(shard).toContain('cache-binary: false');
  });

  it('writes the cache only from shard 1 of a push, and every other run only reads it', () => {
    const readOnly = step(shard, READ_ONLY);
    const readWrite = step(shard, READ_WRITE);
    expect(readOnly).toMatch(/\n {8}if: github\.event_name != 'push' \|\| matrix\.shard != '1'\n/);
    expect(readWrite).toMatch(/\n {8}if: github\.event_name == 'push' && matrix\.shard == '1'\n/);
    expect(readOnly).not.toContain('cache-to');
    // The only cache-to lines of the job are the three of the push step.
    expect(shard.match(/cache-to=/g)).toHaveLength(TARGETS.length);
    for (const t of TARGETS) {
      expect(readOnly).toContain(`\n            ${t}.cache-from=type=gha,scope=e2e-${t}\n`);
      expect(readWrite).toContain(`\n            ${t}.cache-from=type=gha,scope=e2e-${t}\n`);
      expect(readWrite).toContain(`\n            ${t}.cache-to=type=gha,scope=e2e-${t},mode=max,ignore-error=true\n`);
    }
    for (const s of [readOnly, readWrite]) {
      expect(s).toContain('source: .\n');
      expect(s).toContain(`targets: ${TARGETS.join(',')}\n`);
      expect(s).toContain('load: true\n');
      expect(s).toMatch(/files: \|\n {12}docker-compose\.yml\n {12}e2e\/compose\.e2e\.yml\n/);
    }
  });

  it('keeps the shard job without a secret, without permissions of its own, and without restore-keys', () => {
    expect(shard).not.toMatch(/secrets\./);
    expect(shard).not.toMatch(/^ {4}permissions:/m);
    expect(shard).not.toContain('restore-keys');
  });

  it('starts the stack from the built images without building them again, after the build', () => {
    const start = step(shard, 'Start the stack');
    expect(start).toContain('run: docker compose -p ludy-e2e -f docker-compose.yml -f e2e/compose.e2e.yml up -d --no-build\n');
    expect(shard).not.toContain('stack:up\n');
    const order = ['uses: docker/setup-buildx-action@', READ_ONLY, READ_WRITE, '- name: Start the stack', '- name: Playwright\n'].map((n) => shard.indexOf(n));
    expect(order.every((at) => at > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('builds every image the stack starts: the bake targets cover each built service outside a profile', () => {
    const base = services(read('docker-compose.yml'));
    const e2e = services(read('e2e/compose.e2e.yml'));
    // The e2e override adds no build of its own.
    for (const block of e2e.values()) expect(block).not.toMatch(/\n {4}build:/);
    const imageOf = (block: string): string | undefined => /\n {4}image: (\S+)\n/.exec(block)?.[1];
    const started = new Set<string>();
    for (const block of base.values()) {
      if (!/\n {4}build:/.test(block) || /\n {4}profiles:/.test(block)) continue;
      const image = imageOf(block);
      expect(image, block.split('\n')[0]).toBeDefined();
      started.add(image as string);
    }
    const built = new Set(TARGETS.map((t) => imageOf(base.get(t) ?? '')));
    expect([...started].sort()).toEqual([...built].sort());
  });

  it('builds the AI job\'s images from the same cache, which it only reads, and starts its stack without building (#9387)', () => {
    const ai = withoutComments(job(read('.github/workflows/e2e.yml'), 'ai'));
    expect(ai.match(/uses: docker\/setup-buildx-action@[0-9a-f]{40} # v\d+\.\d+\.\d+/g)).toHaveLength(1);
    expect(ai.match(/uses: docker\/bake-action@[0-9a-f]{40} # v\d+\.\d+\.\d+/g)).toHaveLength(1);
    expect(ai).not.toMatch(/uses: docker\/[\w-]+@(?![0-9a-f]{40} )/);
    expect(ai).toContain('cache-binary: false');
    // The same pinned buildx and BuildKit as the shards.
    for (const pin of [/\n {10}version: (v\d+\.\d+\.\d+)\n/, /driver-opts: (image=moby\/buildkit:\S+)\n/]) expect(pin.exec(ai)?.[1]).toBe(pin.exec(shard)?.[1]);
    // It never writes the cache, on any event: shard 1 of a push stays the one writer.
    expect(ai).not.toContain('cache-to');
    const build = step(ai, READ_ONLY);
    expect(build).not.toMatch(/\n {8}if:/);
    for (const t of TARGETS) expect(build).toContain(`\n            ${t}.cache-from=type=gha,scope=e2e-${t}\n`);
    expect(build).toContain(`targets: ${TARGETS.join(',')}\n`);
    expect(build).toContain('load: true\n');
    expect(build).toMatch(/files: \|\n {12}docker-compose\.yml\n {12}e2e\/compose\.e2e\.yml\n/);
    const start = step(ai, 'Start the stack with the fake model');
    expect(start).toContain('run: docker compose -p ludy-e2e -f docker-compose.yml -f e2e/compose.e2e.yml -f e2e/compose.ai.yml up -d --no-build\n');
    expect(ai).not.toContain('stack:up:ai');
    expect(ai).not.toMatch(/secrets\./);
    expect(ai).not.toContain('restore-keys');
    const order = ['uses: docker/setup-buildx-action@', READ_ONLY, '- name: Start the stack with the fake model', '- name: Playwright (AI specs)'].map((n) => ai.indexOf(n));
    expect(order.every((at) => at > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The same stack as the package scripts that start it locally, read its logs and take it down (run from e2e/, so their paths start one level up).
    const files = (cmd: string): string[] => [...cmd.matchAll(/ -f (\S+)/g)].map((m) => m[1] as string);
    const scripts = (JSON.parse(read('e2e/package.json')) as { scripts: Record<string, string> }).scripts;
    for (const name of ['stack:up:ai', 'stack:logs:ai', 'stack:down:ai']) {
      const fromE2e = files(scripts[name] ?? '').map((f) => (f.startsWith('../') ? f.slice(3) : `e2e/${f}`));
      expect(fromE2e, name).toEqual(files(start));
      expect(scripts[name], name).toContain('-p ludy-e2e ');
    }
    // The AI override builds nothing: its only extra service runs a pinned image.
    const extra = services(read('e2e/compose.ai.yml'));
    for (const block of extra.values()) expect(block).not.toMatch(/\n {4}build:/);
    expect(extra.get('fake-model')).toMatch(/\n {4}image: node:[\w.-]+@sha256:[0-9a-f]{64}\n/);
  });

  it('fetches the dependencies from the lockfile before the source in each image, so a source change keeps that layer', () => {
    for (const file of ['Dockerfile', 'apps/extract/Dockerfile', 'apps/media/Dockerfile']) {
      const text = withoutComments(read(file));
      const order = ['COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./\n', 'COPY patches ./patches\n', 'RUN pnpm fetch && rm -rf node_modules\n', 'COPY . .\n'].map((n) => text.indexOf(n));
      expect(order.every((at) => at > -1), file).toBe(true);
      expect(order, file).toEqual([...order].sort((a, b) => a - b));
      expect(text.match(/COPY \. \.\n/g), file).toHaveLength(1);
      // Every install reads the fetched store first and still fails on a lockfile that does not match.
      const installs = text.match(/pnpm install [^\n]*/g) ?? [];
      expect(installs.length, file).toBeGreaterThan(0);
      for (const install of installs) expect(install, file).toMatch(/^pnpm install --frozen-lockfile --prefer-offline /);
    }
  });
});
