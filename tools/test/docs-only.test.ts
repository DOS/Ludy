// SPDX-License-Identifier: AGPL-3.0-only
// The docs-only fast path of ci.yml and e2e.yml (#9454): which pull requests may skip the heavy jobs, that it fails closed, that
// no Markdown a check reads can take it, and that the two required gate jobs keep their names and still fail on anything else.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decide, isDocPath, isDocsOnly, markdownReadsByCode } from '../ci/docs-only.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string): string => readFileSync(`${ROOT}.github/workflows/${file}`, 'utf8').replaceAll('\r\n', '\n');

function jobBlock(workflow: string, id: string): string {
  const marker = `\n  ${id}:\n`;
  const start = workflow.indexOf(marker);
  expect(start, `job ${id} must exist`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

function jobIds(workflow: string): string[] {
  const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));
  return [...jobs.matchAll(/\n {2}([A-Za-z][\w-]*):\n/g)].map((m) => m[1] as string);
}

describe('which paths are docs (#9454)', () => {
  it('takes Markdown at the root and under docs/', () => {
    for (const path of ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'docs/plan/vy.md', 'docs/runbooks/deploy.md']) {
      expect(isDocPath(path), path).toBe(true);
    }
  });

  it('refuses code, config, workflows, Markdown outside docs/ and anything that only looks like docs', () => {
    for (const path of [
      '.github/workflows/ci.yml',
      'package.json',
      'pnpm-lock.yaml',
      'docs/assets/readme/hero.png',
      'docs/plan/vy.md.ts',
      'docs/plan/vy.MD',
      'apps/web/README.md',
      'apps/web/src/content/post.md',
      'supabase/migrations/README.md',
      '.claude/agents/reviewer.md',
      'e2e/notes.md',
      'docs/../apps/kernel/src/http.md',
      'docs//plan.md',
      './README.md',
      'docs/a b.md',
      'docs/a\n::error::x.md',
      '',
    ]) {
      expect(isDocPath(path), JSON.stringify(path)).toBe(false);
    }
  });

  it('refuses the Markdown a check reads, and agent policy', () => {
    for (const path of [
      'AGENTS.md',
      'CLAUDE.md',
      'CLA.md',
      'GEMINI.md',
      'docs/agent-autonomy.md',
      'docs/auth/overview.md',
      'docs/plan/auth/oauth.md',
      'docs/test/invariant/rules.md',
      'docs/node_modules/pkg.md',
      'docs/product-owner-config.md',
      'docs/security/invariant-suite.md',
      'DESIGN.md',
      'docs/generated/agent-autonomy.md',
      'docs/adr/0028-identity.md',
      'docs/runbooks/meetings-eval-scripts/01-hop-ban-hang-tuan.md',
      'docs/runbooks/mcp-wake-webhook.md',
      'docs/research/vietqr-bin-2026-12-06.md',
    ]) {
      expect(isDocPath(path), path).toBe(false);
    }
  });

  it('keeps every Markdown file the code reads off the fast path, so a new read cannot slip by', () => {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
    const reads = markdownReadsByCode(ROOT) as Map<string, string>;
    // The scan finds the reads this file pins by hand, so it is not silently finding nothing.
    expect([...reads.keys()]).toEqual(expect.arrayContaining(['DESIGN.md', 'docs/generated/agent-autonomy.md', 'docs/runbooks/mcp-wake-webhook.md']));
    const open = [...reads.entries()].flatMap(([prefix, file]) =>
      tracked.filter((md) => md === prefix || md.startsWith(prefix)).filter((md) => isDocPath(md)).map((md) => `${md} (read by ${file}): add it to READ_BY_CODE in tools/ci/docs-only.mjs`),
    );
    expect(open).toEqual([]);
    // The scan reads every tracked source file (about 2 to 3 s locally), past Vitest's 5 s default on a busy shard.
  }, 30_000);

  it('is docs-only only for a non-empty list of docs paths', () => {
    expect(isDocsOnly(['docs/plan/vy.md', 'README.md'])).toBe(true);
    expect(isDocsOnly(['docs/plan/vy.md', 'apps/app/src/main.tsx'])).toBe(false);
    expect(isDocsOnly([])).toBe(false);
    expect(isDocsOnly(undefined)).toBe(false);
  });
});

describe('the decision fails closed (#9454)', () => {
  const docs = () => ['docs/plan/vy.md'];
  const none = () => [];

  it('runs the full matrix on a push or any event but a pull request', () => {
    for (const event of ['push', 'workflow_dispatch', 'merge_group', '']) expect(decide(event, 'docs/x', docs, none).docsOnly, event).toBe(false);
  });

  it('runs the full matrix for a pull request from dev, main or release, or with no head branch', () => {
    // A protected branch's head is a commit deploy.yml checks the required gates on: a fast run must never stand in for the full one.
    for (const head of ['dev', 'main', 'release', 'release/v1', '', undefined]) expect(decide('pull_request', head, docs, none).docsOnly, String(head)).toBe(false);
  });

  it('runs the full matrix when the changed files or the code reads cannot be listed, or there are no changed files', () => {
    expect(decide('pull_request', 'docs/x', () => { throw new Error('HEAD is not a two-parent merge commit (1 parents)'); }, none).docsOnly).toBe(false);
    expect(decide('pull_request', 'docs/x', docs, () => { throw new Error('git ls-files failed'); }).docsOnly).toBe(false);
    expect(decide('pull_request', 'docs/x', () => [], none).docsOnly).toBe(false);
  });

  it('runs the full matrix when one file is not docs', () => {
    const result = decide('pull_request', 'docs/x', () => ['docs/plan/vy.md', 'tools/ci/docs-only.mjs'], none);
    expect(result).toEqual({ docsOnly: false, reason: '1 of 2 changed file(s) are not docs' });
  });

  it('runs the full matrix for Markdown under a path the code reads, even one READ_BY_CODE does not name yet', () => {
    const result = decide('pull_request', 'docs/x', () => ['docs/plan/vy.md', 'docs/assets/readme/README.md'], () => ['docs/assets/readme']);
    expect(result).toEqual({ docsOnly: false, reason: '1 of 2 changed file(s) are not docs' });
  });

  it('runs the full matrix for docs under docs/security/ (e.g. invariant-suite.md)', () => {
    const result = decide('pull_request', 'docs/x', () => ['docs/security/invariant-suite.md'], none);
    expect(result).toEqual({ docsOnly: false, reason: '1 of 1 changed file(s) are not docs' });
  });

  it('takes the fast path for a pull request of docs only, and never puts a path in its reason', () => {
    const result = decide('pull_request', 'docs/x', () => ['docs/plan/vy.md', 'README.md'], none);
    expect(result).toEqual({ docsOnly: true, reason: 'all 2 changed file(s) are docs' });
  });
});

describe('the workflows (#9454)', () => {
  for (const [file, gate, gateName, heavy] of [
    ['ci.yml', 'check', 'Lint, typecheck, test', 'every other job'],
    ['e2e.yml', 'inbox', 'Playwright on docker compose', 'the shards and the AI stack'],
  ] as const) {
    const workflow = read(file);

    it(`${file}: the changes job runs the base branch's classifier on the merge commit, without credentials`, () => {
      const job = jobBlock(workflow, 'changes');
      expect(job).toContain('fetch-depth: 2');
      expect(job).toContain('persist-credentials: false');
      // Never the PR's own copy (it could widen the fast path for itself), and without a base copy the full matrix runs.
      expect(job).toContain("git show 'HEAD^1:tools/ci/docs-only.mjs' > \"$RUNNER_TEMP/docs-only.mjs\"");
      expect(job).toContain('node "$RUNNER_TEMP/docs-only.mjs"');
      expect(job).not.toMatch(/node tools\/ci\/docs-only\.mjs/);
      expect(job).toContain('echo "docs_only=false" >> "$GITHUB_OUTPUT"');
      expect(job).toContain('HEAD_REF: ${{ github.head_ref }}');
      expect(job).toContain('docs_only: ${{ steps.docs.outputs.docs_only }}');
      expect(job).not.toMatch(/\n {4}if:/);
    });

    it(`${file}: ${heavy} wait for the changes job and skip only on docs_only == 'true' (or its declared path fast-path)`, () => {
      const extraFastPath: Record<string, Record<string, string>> = {
        'ci.yml': {
          web: " && needs.changes.outputs.skip_web != 'true' && needs.changes.outputs.run_web != 'false'",
          extension: " && needs.changes.outputs.run_backend != 'false'",
          db: " && needs.changes.outputs.run_db != 'false'",
          'shared-mode-invariants': " && needs.changes.outputs.run_db != 'false'",
          'supabase-stack': " && needs.changes.outputs.run_db != 'false'",
          'kernel-image': " && needs.changes.outputs.run_docker != 'false'",
          'extract-image': " && needs.changes.outputs.run_docker != 'false'",
          'media-image': " && needs.changes.outputs.run_docker != 'false'",
          'bot-image': " && needs.changes.outputs.run_docker != 'false'",
          'split-stack': " && needs.changes.outputs.run_docker != 'false'",
          'mcp-conformance': " && needs.changes.outputs.run_docker != 'false'",
          'backup-drill': " && needs.changes.outputs.run_docker != 'false'",
        },
        'e2e.yml': {
          shard: " && needs.changes.outputs.invariant_only != 'true' && needs.changes.outputs.run_e2e != 'false'",
          ai: " && needs.changes.outputs.invariant_only != 'true' && needs.changes.outputs.run_e2e != 'false'",
        },
      };
      for (const id of jobIds(workflow).filter((j) => j !== 'changes' && j !== gate)) {
        const job = jobBlock(workflow, id);
        const suffix = extraFastPath[file]?.[id] ?? '';
        expect(job, id).toContain('    needs: [changes]\n');
        expect(job, id).toContain(`    if: needs.changes.outputs.docs_only != 'true'${suffix}\n`);
      }
    });

    it(`${file}: the required "${gateName}" gate always runs, needs the changes job and fails unless it passed`, () => {
      const job = jobBlock(workflow, gate);
      expect(job).toContain(`name: ${gateName}`);
      expect(job).toContain('    if: always()\n');
      expect(job).toMatch(/\n {4}needs: \[changes, /);
      expect(job).toContain('CHANGES: ${{ needs.changes.result }}');
      expect(job).toContain('DOCS_ONLY: ${{ needs.changes.outputs.docs_only }}');
      expect(job).toContain('set -euo pipefail');
      // The changes job must have passed before docs_only can pass the gate; only the exact string true skips the rest.
      const run = job.slice(job.indexOf('run: |'));
      expect(run.indexOf('test "$CHANGES" = success')).toBeGreaterThan(-1);
      expect(run.indexOf('test "$CHANGES" = success')).toBeLessThan(run.indexOf('if [ "$DOCS_ONLY" = true ]; then'));
      expect(run).toMatch(/if \[ "\$DOCS_ONLY" = true \]; then\n\s+echo "[^"\n]*"\n\s+exit 0\n\s+fi\n/);
    });
  }

  it('ci.yml: the gate still names every heavy job, so a skipped or failed one fails a pull request that is not docs-only', () => {
    const workflow = read('ci.yml');
    const needs = /\n {4}needs: \[([^\]]+)\]/.exec(jobBlock(workflow, 'check'))?.[1]?.split(', ') ?? [];
    expect([...needs].sort()).toEqual(jobIds(workflow).filter((j) => j !== 'check').sort());
  });
});
