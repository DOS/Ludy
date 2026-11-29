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

    const ci = readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8');
    const staticJob = jobBlock(ci, 'static');
    const step = /-\s+name:\s+Typecheck[\s\S]*?run:\s*([^\n]+)/.exec(staticJob);
    expect(step).not.toBeNull();
    expect(step?.[1]?.trim()).toBe('pnpm typecheck');
  });
});
