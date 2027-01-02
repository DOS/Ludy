// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #4063 (follow-up to #4023): both PR CI and the nightly typescript@next canary
// must run tsc one workspace package at a time so concurrent tsc processes do not OOM a 16 GB runner.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function jobBlock(workflow: string, id: string): string {
  const normalized = workflow.replaceAll('\r\n', '\n');
  const marker = `\n  ${id}:\n`;
  const start = normalized.indexOf(marker);
  expect(start, `job ${id} must exist`).toBeGreaterThan(-1);
  const rest = normalized.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][\w-]*:\n/);
  return (next === -1 ? rest : rest.slice(0, next + 1))
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

describe('CI and nightly typecheck concurrency (#4063)', () => {
  it('runs the nightly typescript@next canary with --workspace-concurrency=1', () => {
    const workflow = readFileSync(`${ROOT}.github/workflows/nightly-canaries.yml`, 'utf8');
    const job = jobBlock(workflow, 'typescript-next');
    const step = /-\s+name:\s+Typecheck every package with typescript@next[\s\S]*?run:\s*([^\n]+)/.exec(job);
    expect(step).not.toBeNull();
    const runCmd = step?.[1] ?? '';
    expect(runCmd).toContain('--noEmit');
    expect(runCmd).toMatch(/(?:^|\s)--workspace-concurrency=1(?:\s|$)/);
  });

  it('keeps --workspace-concurrency=1 in the root typecheck script used by PR CI', () => {
    const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const rootTypecheck = pkg.scripts?.typecheck ?? '';
    expect(rootTypecheck).toMatch(/\bpnpm\s+-r\s+--workspace-concurrency=1\s+typecheck\b/);
  });

  // #9387: PR CI runs the root script's work in five parallel parts, each on its own runner.
  it('splits PR CI typecheck into kernel, app, kernel-pkg, modules and rest parts that together cover the root script', () => {
    const pkg = JSON.parse(readFileSync(`${ROOT}package.json`, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const rootTypecheck = pkg.scripts?.typecheck ?? '';
    // The rest part reproduces the root script's tools/ step; a new root step must be added there too.
    expect(rootTypecheck).toContain('tsc --noEmit -p tools/tsconfig.json');

    const ci = readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8');
    const staticJob = jobBlock(ci, 'static');
    expect(staticJob).not.toMatch(/pnpm typecheck/);

    const job = jobBlock(ci, 'typecheck');
    expect(job).toMatch(/part:\s*\[kernel, app, kernel-pkg, modules, rest\]/);
    expect(job).toMatch(/fail-fast:\s*false/);
    expect(job).toContain('kernel) pnpm --filter=@ludy/kernel-server typecheck ;;');
    expect(job).toContain('app) pnpm --filter=@ludy/app typecheck ;;');
    expect(job).toContain('kernel-pkg) pnpm --filter=@ludy/kernel typecheck ;;');

    const modulesCmd = /modules\)\s+(pnpm -r [^\n]+)/.exec(job)?.[1] ?? '';
    expect(modulesCmd).toMatch(/(?:^|\s)--workspace-concurrency=1(?:\s|$)/);
    const modulesFilters = [...modulesCmd.matchAll(/--filter=(\S+)/g)].map((m) => m[1]);
    expect(modulesFilters).toEqual(["'./modules/*'"]);
    expect(modulesCmd).toMatch(/\btypecheck\s*;;$/);

    const restSection = /rest\)\n([\s\S]*?)\n\s*;;/.exec(job)?.[1] ?? '';
    const rest = /\s*(pnpm -r [^\n]+)/.exec(restSection)?.[1] ?? '';
    expect(rest).toMatch(/(?:^|\s)--workspace-concurrency=1(?:\s|$)/);
    // Only exclusions, so every other workspace package (a new one too) is typechecked in the rest part.
    const filters = [...rest.matchAll(/--filter=(\S+)/g)].map((m) => m[1]);
    expect(filters.sort()).toEqual([
      "'!./modules/*'",
      "'!@ludy/app'",
      "'!@ludy/kernel'",
      "'!@ludy/kernel-server'",
      "'!ludy-monorepo'",
    ]);
    expect(rest).toMatch(/\btypecheck$/);
    expect(restSection).toContain('pnpm exec tsc --noEmit -p tools/tsconfig.json');

    const check = jobBlock(ci, 'check');
    expect(check).toMatch(/needs:\s*\[[^\]]*\btypecheck\b/);
    expect(check).toContain('"$TYPECHECK"');
  });
});
