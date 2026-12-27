// SPDX-License-Identifier: AGPL-3.0-only
// Base-controlled path fast-paths of ci.yml and e2e.yml (#11457): Marketing site skip on non-web PRs and Playwright
// skip on Step 0 invariant-test-only PRs, both failing closed on pushes, protected head branches, empty/failed diffs,
// or malformed paths, and running the base branch's copy of the classifier (HEAD^1).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { affectsWeb, canSkipWeb, decide, isInvariantOnly, isInvariantTestPath } from '../ci/path-fast-paths.mjs';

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

describe('marketing site path classifier (#11457)', () => {
  it('treats apps/web/**, root workspace manifests, Dockerfile inputs and marketing CI files as web-affecting', () => {
    for (const path of [
      'apps/web/src/app/(en)/layout.tsx',
      'apps/web/Dockerfile',
      'apps/web/package.json',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      '.dockerignore',
      'tsconfig.base.json',
      '.gitattributes',
      'apps/.gitattributes',
      'patches/exceljs.patch',
      'tools/install-git-hooks.mjs',
      '.github/workflows/ci.yml',
      'tools/ci/docker-hub-mirror.sh',
      'tools/ci/path-fast-paths.mjs',
      'tools/ci/docs-only.mjs',
      'tools/ci/ci-scope.mjs',
    ]) {
      expect(affectsWeb(path), path).toBe(true);
    }
  });

  it('fails closed on malformed, traversal, whitespace or control-character paths', () => {
    for (const path of [
      '',
      '/apps/app/src/main.tsx',
      'apps/app/../web/src/page.tsx',
      'apps//app/src/main.tsx',
      './apps/app/src/main.tsx',
      'apps/app/src/a b.tsx',
      'apps/app/src/a\n::error::x.tsx',
      'apps\\app\\src\\main.tsx',
    ]) {
      expect(affectsWeb(path), JSON.stringify(path)).toBe(true);
    }
    expect(affectsWeb(undefined)).toBe(true);
  });

  it('allows skipping web for kernel, app, module, package and migration PRs', () => {
    for (const path of [
      'apps/kernel/src/http.ts',
      'apps/app/src/routes/portal.$token.tsx',
      'modules/finance/src/index.ts',
      'packages/db/src/client.ts',
      'supabase/migrations/20261221000000_ludy_test.sql',
      'apps/kernel/test/invariant/rls-matrix.db.test.ts',
    ]) {
      expect(affectsWeb(path), path).toBe(false);
    }
    expect(canSkipWeb(['apps/kernel/src/http.ts', 'apps/app/src/routes/portal.$token.tsx'])).toBe(true);
    expect(canSkipWeb(['apps/kernel/src/http.ts', 'apps/web/src/app/(vi)/page.tsx'])).toBe(false);
    expect(canSkipWeb(['apps/kernel/src/http.ts', 'pnpm-lock.yaml'])).toBe(false);
    expect(canSkipWeb([])).toBe(false);
    expect(canSkipWeb(undefined)).toBe(false);
  });
});

describe('invariant-test-only path classifier (#11457)', () => {
  it('accepts only plain paths under workspace or root test/invariant/ directories', () => {
    for (const path of [
      'apps/kernel/test/invariant/rls-matrix.db.test.ts',
      'apps/desktop/test/invariant/signing-security.test.ts',
      'packages/kernel-runtime/test/invariant/runtime-guard.test.ts',
      'modules/finance/test/invariant/ledger-balance.db.test.ts',
      'test/invariant/root-check.test.ts',
    ]) {
      expect(isInvariantTestPath(path), path).toBe(true);
    }
  });

  it('refuses non-invariant paths, e2e paths, agent policy files and malformed paths', () => {
    for (const path of [
      'apps/kernel/src/http.ts',
      'apps/kernel/test/auth.db.test.ts',
      'apps/kernel/test/invariant/AGENTS.md',
      'apps/kernel/test/invariant/AGENTS.override.md',
      'apps/kernel/test/invariant/CLAUDE.md',
      'apps/kernel/test/invariant/GEMINI.md',
      'apps/kernel/test/invariant/README.MD',
      'e2e/test/invariant/fake.spec.ts',
      'supabase/migrations/20261221000000_ludy_x.sql',
      'tools/ci/path-fast-paths.mjs',
      'apps/kernel/test/invariant/../http.ts',
      'apps/kernel/test/invariant/a b.test.ts',
      'apps/kernel/test/invariant/a\nx.test.ts',
      '',
    ]) {
      expect(isInvariantTestPath(path), JSON.stringify(path)).toBe(false);
    }
    expect(isInvariantOnly(['apps/kernel/test/invariant/a.db.test.ts'])).toBe(true);
    expect(isInvariantOnly(['apps/kernel/test/invariant/a.db.test.ts', 'apps/kernel/src/http.ts'])).toBe(false);
    expect(isInvariantOnly([])).toBe(false);
    expect(isInvariantOnly(undefined)).toBe(false);
  });
});

describe('path fast-paths fail closed (#11457)', () => {
  const inv = () => ['apps/kernel/test/invariant/rls-matrix.db.test.ts'];

  it('runs the full matrix on push or any non-PR event', () => {
    for (const event of ['push', 'workflow_dispatch', 'merge_group', '']) {
      const result = decide(event, 'feat/step0', inv);
      expect(result.skipWeb, event).toBe(false);
      expect(result.invariantOnly, event).toBe(false);
    }
  });

  it('runs the full matrix for pull requests from dev, main, release or with no head branch', () => {
    for (const head of ['dev', 'main', 'release', '', undefined]) {
      const result = decide('pull_request', head, inv);
      expect(result.skipWeb, String(head)).toBe(false);
      expect(result.invariantOnly, String(head)).toBe(false);
    }
  });

  it('runs the full matrix when diff fails or returns empty', () => {
    const err = decide('pull_request', 'feat/x', () => {
      throw new Error('HEAD is not a two-parent merge commit (1 parents)');
    });
    expect(err.skipWeb).toBe(false);
    expect(err.invariantOnly).toBe(false);

    const empty = decide('pull_request', 'feat/x', () => []);
    expect(empty.skipWeb).toBe(false);
    expect(empty.invariantOnly).toBe(false);
  });

  it('skips web only on non-web PRs and skips Playwright only on invariant-only PRs, without printing paths', () => {
    const kernelPr = decide('pull_request', 'feat/kernel', () => ['apps/kernel/src/http.ts', 'apps/kernel/test/http.db.test.ts']);
    expect(kernelPr.skipWeb).toBe(true);
    expect(kernelPr.invariantOnly).toBe(false);
    expect(kernelPr.webReason).not.toContain('http.ts');
    expect(kernelPr.invariantReason).not.toContain('http.ts');

    const webPr = decide('pull_request', 'feat/web', () => ['apps/web/src/app/(vi)/page.tsx']);
    expect(webPr.skipWeb).toBe(false);
    expect(webPr.invariantOnly).toBe(false);

    const step0Pr = decide('pull_request', 'feat/step0', inv);
    expect(step0Pr.skipWeb).toBe(true);
    expect(step0Pr.invariantOnly).toBe(true);
    expect(step0Pr.invariantReason).not.toContain('rls-matrix');
  });
});

describe('workflow wiring for path fast-paths (#11457)', () => {
  for (const [file, outputName] of [
    ['ci.yml', 'skip_web'],
    ['e2e.yml', 'invariant_only'],
  ] as const) {
    const workflow = read(file);

    it(`${file}: runs the base branch classifier (HEAD^1) and never the PR copy`, () => {
      const job = jobBlock(workflow, 'changes');
      expect(job).toContain(`${outputName}: \${{ steps.paths.outputs.${outputName} }}`);
      expect(job).toContain("git show 'HEAD^1:tools/ci/path-fast-paths.mjs' > \"$RUNNER_TEMP/path-fast-paths.mjs\"");
      expect(job).toContain('node "$RUNNER_TEMP/path-fast-paths.mjs"');
      expect(job).not.toMatch(/node tools\/ci\/path-fast-paths\.mjs/);
      expect(job).toContain('echo "skip_web=false" >> "$GITHUB_OUTPUT"');
      expect(job).toContain('echo "invariant_only=false" >> "$GITHUB_OUTPUT"');
    });
  }

  it('ci.yml: scales Unit tests to 8 shards and gates Marketing site skip safely in Lint, typecheck, test', () => {
    const workflow = read('ci.yml');
    const unit = jobBlock(workflow, 'unit');
    expect(unit).toContain('name: Unit tests (shard ${{ matrix.shard }} of 8)');
    expect(unit).toContain('shard: [1, 2, 3, 4, 5, 6, 7, 8]');
    expect(unit).toContain('--shard="$SHARD/8"');

    const web = jobBlock(workflow, 'web');
    expect(web).toContain("if: needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.skip_web != 'true'");

    const check = jobBlock(workflow, 'check');
    expect(check).toContain('name: Lint, typecheck, test');
    expect(check).toContain('SKIP_WEB: ${{ needs.changes.outputs.skip_web }}');
    const run = check.slice(check.indexOf('run: |'));
    expect(run.indexOf('test "$CHANGES" = success')).toBeLessThan(run.indexOf('if [ "$SKIP_WEB" = true ]; then'));
    expect(run).toContain('test "$WEB" = skipped || test "$WEB" = success');
  });

  it('e2e.yml: gates invariant_only skip after changes success in Playwright on docker compose', () => {
    const workflow = read('e2e.yml');
    const shard = jobBlock(workflow, 'shard');
    const ai = jobBlock(workflow, 'ai');
    expect(shard).toContain("if: needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.invariant_only != 'true'");
    expect(ai).toContain("if: needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.invariant_only != 'true'");

    const gate = jobBlock(workflow, 'inbox');
    expect(gate).toContain('name: Playwright on docker compose');
    expect(gate).toContain('INVARIANT_ONLY: ${{ needs.changes.outputs.invariant_only }}');
    const run = gate.slice(gate.indexOf('run: |'));
    expect(run.indexOf('test "$CHANGES" = success')).toBeLessThan(run.indexOf('if [ "$INVARIANT_ONLY" = true ]; then'));
    expect(run).toContain('if [ "$INVARIANT_ONLY" = true ]; then');
    expect(run).toContain('test "$SHARDS" = skipped || test "$SHARDS" = success');
    expect(run).toContain('test "$AI" = skipped || test "$AI" = success');
  });
});
