// SPDX-License-Identifier: AGPL-3.0-only
// Defends CI and deploy checkouts against hung git fetches (#13592). Low-speed curl limits alone do not fire
// during TCP connect, TLS handshake, or libcurl HTTP/2 stalls (seen on PR #13593 job 162067135208 and
// deploy-vercel-prebuilt job 162118412623). Every protected workflow therefore pairs HTTP/1.1 + low-speed env
// defaults with a hard step timeout, workspace-scoped orphan/credential cleanup, and a fail-closed retry step.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKFLOWS = ['ci.yml', 'e2e.yml', 'protected.yml', 'deploy-vercel-prebuilt.yml'] as const;

const readWorkflow = (file: string): string => readFileSync(`${ROOT}.github/workflows/${file}`, 'utf8').replaceAll('\r\n', '\n');

// The lines of the workflow's own `env:` block (two spaces deep), not a job's or a step's.
function workflowEnv(text: string, file: string): Record<string, string> {
  const lines = text.split('\n');
  const start = lines.indexOf('env:');
  expect(start, `${file} has a workflow-level env`).toBeGreaterThan(-1);
  const env: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    const entry = /^ {2}([A-Z0-9_]+): '([^']*)'$/.exec(line);
    if (!entry) break;
    const key = entry[1];
    const value = entry[2];
    if (key !== undefined && value !== undefined) env[key] = value;
  }
  return env;
}

function jobBlocks(text: string): Array<{ id: string; body: string }> {
  const jobsStart = text.indexOf('\njobs:\n');
  expect(jobsStart, 'jobs: block must exist').toBeGreaterThan(-1);
  const section = text.slice(jobsStart + '\njobs:\n'.length);
  const matches = [...section.matchAll(/^ {2}([A-Za-z][\w-]*):\n/gm)];
  return matches.map((m, idx) => {
    const start = m.index;
    const end = matches[idx + 1]?.index ?? section.length;
    return { id: m[1] ?? '', body: section.slice(start, end) };
  });
}

function jobSteps(jobBody: string): string[] {
  const stepsMatch = /\n( +)steps:\n/.exec(jobBody);
  if (!stepsMatch?.[1]) return [];
  const stepsKeyIndent = stepsMatch[1].length;
  const lines = jobBody.slice(stepsMatch.index + stepsMatch[0].length).split('\n');
  const steps: string[] = [];
  let stepIndent: number | null = null;
  let current: string[] = [];

  for (const line of lines) {
    if (line.trim() !== '') {
      const indent = /^\s*/.exec(line)?.[0]?.length ?? 0;
      if (indent <= stepsKeyIndent) break;
      if (stepIndent === null && /^\s*-\s+/.test(line)) stepIndent = indent;
      if (stepIndent !== null && indent === stepIndent && line.slice(stepIndent).startsWith('- ')) {
        if (current.length > 0) steps.push(current.join('\n'));
        current = [line];
        continue;
      }
    }
    if (current.length > 0) current.push(line);
  }
  if (current.length > 0) steps.push(current.join('\n'));
  return steps;
}

function withBlock(step: string): string {
  const lines = step.split('\n');
  const start = lines.findIndex((line) => /^ {8}with:\s*$/.test(line));
  expect(start, `step must contain with:\n${step}`).toBeGreaterThan(-1);
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') break;
    if (/^ {10}/.test(line)) {
      if (!line.trimStart().startsWith('#')) out.push(line);
      continue;
    }
    break;
  }
  return out.join('\n');
}

describe('a stalled git fetch fails, cleans up, and is retried (#13592)', () => {
  // dev-ci.yml calls ci.yml and e2e.yml; a called workflow does not inherit the caller's env, so each file sets its own.
  for (const file of WORKFLOWS) {
    it(`${file} forces HTTP/1.1 and sets git's low-speed limit for every job`, () => {
      const text = readWorkflow(file);
      expect(workflowEnv(text, file)).toMatchObject({
        GIT_HTTP_LOW_SPEED_LIMIT: '1000',
        GIT_HTTP_LOW_SPEED_TIME: '60',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.version',
        GIT_CONFIG_VALUE_0: 'HTTP/1.1',
      });
      // Set once at workflow level: no job or step overrides it.
      expect(text.match(/GIT_HTTP_LOW_SPEED_/g)).toHaveLength(2);
      expect(text.match(/GIT_CONFIG_COUNT/g)).toHaveLength(1);
      expect(text.match(/http\.version/g)).toHaveLength(1);
    });

    it(`${file} bounds every checkout with a 2-minute timeout, scoped cleanup, and fail-closed retry`, () => {
      const text = readWorkflow(file);
      let checkedJobs = 0;

      for (const job of jobBlocks(text)) {
        const steps = jobSteps(job.body);
        const checkoutIndices = steps
          .map((step, idx) => (/^\s*(?:-\s+)?uses:\s*actions\/checkout@[0-9a-f]{40}\b/m.test(step) ? idx : -1))
          .filter((idx) => idx !== -1);

        if (checkoutIndices.length === 0) continue;
        checkedJobs += 1;

        expect(checkoutIndices, `${file} job ${job.id} must have Checkout + Clean up + Retry checkout`).toEqual([0, 2]);

        const primary = steps[0] ?? '';
        const cleanup = steps[1] ?? '';
        const retry = steps[2] ?? '';

        expect(primary, `${file} ${job.id} primary checkout`).toContain('id: checkout\n');
        expect(primary, `${file} ${job.id} primary checkout`).toContain('timeout-minutes: 2\n');
        expect(primary, `${file} ${job.id} primary checkout`).toContain('continue-on-error: true\n');
        expect(primary, `${file} ${job.id} primary checkout`).toMatch(/^\s+persist-credentials:\s*false\b/m);

        expect(cleanup, `${file} ${job.id} cleanup step`).toContain("if: steps.checkout.outcome != 'success'\n");
        expect(cleanup, `${file} ${job.id} cleanup step`).toContain('$GITHUB_WORKSPACE');
        expect(cleanup, `${file} ${job.id} cleanup step`).toContain('git|git-remote-http*');
        expect(cleanup, `${file} ${job.id} cleanup step`).toContain('rm -f "$RUNNER_TEMP"/git-credentials-*.config');
        expect(cleanup, `${file} ${job.id} cleanup step`).not.toContain('${{');

        expect(retry, `${file} ${job.id} retry checkout`).toContain("if: steps.checkout.outcome != 'success'\n");
        expect(retry, `${file} ${job.id} retry checkout`).toContain('timeout-minutes: 2\n');
        expect(retry, `${file} ${job.id} retry checkout`).not.toContain('continue-on-error');
        expect(retry, `${file} ${job.id} retry checkout`).toMatch(/^\s+persist-credentials:\s*false\b/m);

        const primaryUses = /^\s*(?:-\s+)?uses:\s*([^\n]+)$/m.exec(primary)?.[1];
        const retryUses = /^\s*(?:-\s+)?uses:\s*([^\n]+)$/m.exec(retry)?.[1];
        expect(retryUses, `${file} ${job.id} retry must pin the same checkout SHA`).toBe(primaryUses);
        expect(withBlock(retry), `${file} ${job.id} retry must keep the same checkout inputs`).toBe(withBlock(primary));
      }

      expect(checkedJobs, `${file} must have checked at least one job`).toBeGreaterThanOrEqual(3);
    });
  }

  it('deploy-vercel-prebuilt.yml bounds its raw base-commit git fetch with timeout', () => {
    const text = readWorkflow('deploy-vercel-prebuilt.yml');
    expect(text).toContain('timeout --kill-after=10 60 git fetch --no-tags --depth=1 origin "$BEFORE" || true');
  });
});
