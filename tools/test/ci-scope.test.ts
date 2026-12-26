// SPDX-License-Identifier: AGPL-3.0-only
// Fail-closed CI path scoping classifier and workflow wiring (#13169).
// Verifies that push/non-PR events, PRs targeting main/release, PRs from protected head branches, protected-path
// files, empty/malformed/unknown/mixed file lists always fail closed to full CI, and that ci.yml and e2e.yml run
// HEAD^1's copy of ci-scope.mjs and preserve their required status check contracts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  changedPaths,
  classifyCiScope,
  decide,
  formatGithubOutputs,
  isSafeScopedPath,
} from '../ci/ci-scope.mjs';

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

describe('classifyCiScope fail-closed rules (#13169)', () => {
  it('always runs full CI on push and other non-pull_request events', () => {
    for (const eventName of ['push', 'merge_group', 'workflow_dispatch', 'schedule', 'workflow_call', '', undefined]) {
      const res = classifyCiScope({
        eventName,
        baseRef: 'dev',
        headRef: 'feat/web-copy',
        files: ['apps/web/src/app/(vi)/page.tsx'],
      });
      expect(res.scope, String(eventName)).toBe('full');
      expect(res.docs_only).toBe(false);
      expect(res.run_db).toBe(true);
      expect(res.run_backend).toBe(true);
      expect(res.run_app).toBe(true);
      expect(res.run_web).toBe(true);
      expect(res.run_e2e).toBe(true);
      expect(res.run_docker).toBe(true);
    }
  });

  it('always runs full CI on PRs targeting main, release, release/*, or an empty baseRef', () => {
    for (const baseRef of ['main', 'release', 'release/v1', '', undefined]) {
      const res = classifyCiScope({
        eventName: 'pull_request',
        baseRef,
        headRef: 'feat/ui-polish',
        files: ['apps/app/src/routes/portal.$token.tsx'],
      });
      expect(res.scope, String(baseRef)).toBe('full');
      expect(res.run_db).toBe(true);
      expect(res.run_docker).toBe(true);
      expect(res.run_e2e).toBe(true);
    }
  });

  it('always runs full CI on PRs from protected head branches', () => {
    for (const headRef of ['dev', 'main', 'release', 'release/2026-12', '']) {
      const res = classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef,
        files: ['apps/web/src/app/(en)/en/page.tsx'],
      });
      expect(res.scope, headRef).toBe('full');
      expect(res.run_db).toBe(true);
      expect(res.run_docker).toBe(true);
    }
  });

  it('always runs full CI on protected-path files even inside apps/web, apps/app, e2e, or docs', () => {
    const protectedFiles = [
      '.github/workflows/ci.yml',
      'tools/ci/ci-scope.mjs',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'apps/web/package.json',
      'apps/web/playwright.config.ts',
      'apps/app/package.json',
      'apps/app/src/lib/extension-connect.ts',
      'apps/app/src/auth/session.ts',
      'apps/app/test/invariant/ui-guard.test.ts',
      'e2e/package.json',
      'e2e/playwright.config.ts',
      'e2e/global-setup.ts',
      'supabase/migrations/20261226000000_ludy_test.sql',
      'AGENTS.md',
      'GEMINI.md',
      'docs/product-owner-config.md',
    ];
    for (const file of protectedFiles) {
      const res = classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef: 'feat/test',
        files: [file],
      });
      expect(res.scope, file).toBe('full');
      expect(res.run_db).toBe(true);
      expect(res.run_backend).toBe(true);
      expect(res.run_docker).toBe(true);
      expect(res.reason).not.toContain(file);
    }
  });

  it('classifies strictly apps/web/** non-protected changes as web_only', () => {
    const res = classifyCiScope({
      eventName: 'pull_request',
      baseRef: 'dev',
      files: [
        'apps/web/src/app/(vi)/page.tsx',
        'apps/web/src/app/(en)/en/pricing/page.tsx',
        'apps/web/test/pricing.test.ts',
      ],
    });
    expect(res.scope).toBe('web_only');
    expect(res.docs_only).toBe(false);
    expect(res.run_web).toBe(true);
    expect(res.run_app).toBe(false);
    expect(res.run_db).toBe(false);
    expect(res.run_backend).toBe(false);
    expect(res.run_e2e).toBe(false);
    expect(res.run_docker).toBe(false);
    expect(res.reason).not.toContain('pricing.test.ts');
  });

  it('classifies strictly apps/app/** and e2e/** non-protected changes as app_ui_only', () => {
    const res = classifyCiScope({
      eventName: 'pull_request',
      baseRef: 'dev',
      files: [
        'apps/app/src/routes/portal.$token.tsx',
        'apps/app/src/components/Shell.tsx',
        'apps/app/test/shell.test.tsx',
        'e2e/tests/inbox.spec.ts',
      ],
    });
    expect(res.scope).toBe('app_ui_only');
    expect(res.docs_only).toBe(false);
    expect(res.run_app).toBe(true);
    expect(res.run_e2e).toBe(true);
    expect(res.run_web).toBe(false);
    expect(res.run_db).toBe(false);
    expect(res.run_backend).toBe(false);
    expect(res.run_docker).toBe(false);
    expect(res.reason).not.toContain('portal.$token.tsx');
  });

  it('classifies plain docs not read by code as docs_only', () => {
    const res = classifyCiScope({
      eventName: 'pull_request',
      baseRef: 'dev',
      headRef: 'docs/guide',
      files: ['README.md', 'docs/plan/vy.md'],
      codeReadPrefixes: ['docs/assets/readme'],
    });
    expect(res.scope).toBe('docs_only');
    expect(res.docs_only).toBe(true);
    expect(res.run_db).toBe(false);
    expect(res.run_backend).toBe(false);
    expect(res.run_app).toBe(false);
    expect(res.run_web).toBe(false);
    expect(res.run_e2e).toBe(false);
    expect(res.run_docker).toBe(false);
  });

  it('fails closed to full CI for docs read by code, mixed scopes, backend paths, Dockerfiles, binaries, unknown top-level files, or empty/malformed lists', () => {
    const cases: Array<[string, unknown, string[]?]> = [
      ['doc read by code', ['docs/assets/readme/README.md'], ['docs/assets/readme']],
      ['DESIGN.md', ['DESIGN.md']],
      ['mixed apps/app + apps/kernel', ['apps/app/src/main.tsx', 'apps/kernel/src/routes.ts']],
      ['mixed apps/app + apps/web', ['apps/app/src/main.tsx', 'apps/web/src/app/(vi)/page.tsx']],
      ['mixed apps/app + docs', ['apps/app/src/main.tsx', 'docs/plan/vy.md']],
      ['backend module', ['modules/finance/src/index.ts']],
      ['shared package', ['packages/ui/src/components/button.tsx']],
      ['apps/web Dockerfile', ['apps/web/Dockerfile']],
      ['wasm binary in apps/app', ['apps/app/public/parser.wasm']],
      ['native addon in apps/app', ['apps/app/src/native.node']],
      ['node_modules segment', ['apps/app/node_modules/pkg/index.js']],
      ['unknown top-level file', ['custom-script.sh']],
      ['empty file list', []],
      ['non-array files', undefined],
      ['path traversal', ['apps/app/../kernel/src/http.ts']],
      ['control char / workflow command', ['apps/app/src/a\n::error::x.tsx']],
      ['whitespace in path', ['apps/app/src/a b.tsx']],
    ];
    for (const [label, files, codeReadPrefixes] of cases) {
      const res = classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef: 'feat/x',
        files,
        codeReadPrefixes,
      });
      expect(res.scope, label).toBe('full');
      expect(res.run_db, label).toBe(true);
      expect(res.run_backend, label).toBe(true);
      expect(res.run_app, label).toBe(true);
      expect(res.run_web, label).toBe(true);
      expect(res.run_e2e, label).toBe(true);
      expect(res.run_docker, label).toBe(true);
    }
  });

  it('validates safe scoped paths and formats GitHub Action outputs', () => {
    expect(isSafeScopedPath('apps/web/src/app/(vi)/[slug]/page.tsx')).toBe(true);
    expect(isSafeScopedPath('apps/app/src/routes/portal.$token.tsx')).toBe(true);
    expect(isSafeScopedPath('apps/app/node_modules/x.js')).toBe(false);
    expect(isSafeScopedPath('apps/app/../web/x.tsx')).toBe(false);
    expect(isSafeScopedPath('')).toBe(false);

    const out = formatGithubOutputs(
      classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        files: ['apps/app/src/main.tsx'],
      }),
    );
    expect(out).toBe(
      [
        'scope=app_ui_only',
        'docs_only=false',
        'run_db=false',
        'run_backend=false',
        'run_app=true',
        'run_web=false',
        'run_e2e=true',
        'run_docker=false',
        '',
      ].join('\n'),
    );
  });
});

describe('decide CLI helper fails closed (#13169)', () => {
  it('exposes changedPaths and fails closed when headRef is missing or git/reads throw', () => {
    expect(typeof changedPaths).toBe('function');

    expect(
      decide({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef: '',
        list: () => ['apps/web/src/app/(vi)/page.tsx'],
        reads: () => [],
      }).scope,
    ).toBe('full');

    expect(
      decide({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef: 'feat/web',
        list: () => {
          throw new Error('HEAD is not a two-parent merge commit');
        },
        reads: () => [],
      }).scope,
    ).toBe('full');

    expect(
      decide({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef: 'docs/x',
        list: () => ['docs/plan/vy.md'],
        reads: () => {
          throw new Error('git ls-files failed');
        },
      }).scope,
    ).toBe('full');

    const ok = decide({
      eventName: 'pull_request',
      baseRef: 'dev',
      headRef: 'feat/ui',
      list: () => ['apps/app/src/main.tsx'],
      reads: () => {
        throw new Error('reads should not run for non-doc files');
      },
    });
    expect(ok.scope).toBe('app_ui_only');
  });
});

describe('workflow wiring for ci-scope (#13169)', () => {
  for (const file of ['ci.yml', 'e2e.yml'] as const) {
    const workflow = read(file);

    it(`${file}: runs HEAD^1 ci-scope.mjs alongside HEAD^1 docs-only.mjs and protected-paths.mjs, never the PR copy`, () => {
      const changes = jobBlock(workflow, 'changes');
      expect(changes).toContain('scope: ${{ steps.scope.outputs.scope }}');
      expect(changes).toContain('run_e2e: ${{ steps.scope.outputs.run_e2e }}');
      expect(changes).toContain('BASE_REF: ${{ github.base_ref }}');
      expect(changes).toContain("git show 'HEAD^1:tools/ci/ci-scope.mjs' > \"$RUNNER_TEMP/ci-scope/ci-scope.mjs\"");
      expect(changes).toContain("git show 'HEAD^1:tools/ci/docs-only.mjs' > \"$RUNNER_TEMP/ci-scope/docs-only.mjs\"");
      expect(changes).toContain("git show 'HEAD^1:tools/ci/protected-paths.mjs' > \"$RUNNER_TEMP/ci-scope/protected-paths.mjs\"");
      expect(changes).toContain('node "$RUNNER_TEMP/ci-scope/ci-scope.mjs"');
      expect(changes).not.toMatch(/node tools\/ci\/ci-scope\.mjs/);
      expect(changes).toContain('echo "scope=full"');
      expect(changes).toContain('echo "run_db=true"');
      expect(changes).toContain('echo "run_e2e=true"');
    });
  }

  it('ci.yml: keeps Lint, typecheck, test required gate fail-closed across all scope flags', () => {
    const ci = read('ci.yml');
    const check = jobBlock(ci, 'check');
    expect(check).toContain('name: Lint, typecheck, test');
    expect(check).toContain('SCOPE: ${{ needs.changes.outputs.scope }}');
    expect(check).toContain('RUN_DB: ${{ needs.changes.outputs.run_db }}');
    expect(check).toContain('RUN_BACKEND: ${{ needs.changes.outputs.run_backend }}');
    expect(check).toContain('RUN_APP: ${{ needs.changes.outputs.run_app }}');
    expect(check).toContain('RUN_WEB: ${{ needs.changes.outputs.run_web }}');
    expect(check).toContain('RUN_E2E: ${{ needs.changes.outputs.run_e2e }}');
    expect(check).toContain('RUN_DOCKER: ${{ needs.changes.outputs.run_docker }}');
    expect(check).toContain('test "$DOCS_ONLY" = false || test "$SCOPE" = docs_only');
    expect(check).toContain('for result in "$STATIC" "$TYPECHECK" "$UNIT" "$KNIP"; do');
    expect(check).toContain('require_if "$RUN_DB" "$DB"');
    expect(check).toContain('require_if "$RUN_DOCKER" "$KERNEL"');
  });

  it('e2e.yml: allows Playwright skip only for docs_only, invariant_only, or web_only scope after changes succeeds', () => {
    const e2e = read('e2e.yml');
    const inbox = jobBlock(e2e, 'inbox');
    expect(inbox).toContain('name: Playwright on docker compose');
    expect(inbox).toContain('SCOPE: ${{ needs.changes.outputs.scope }}');
    expect(inbox).toContain('RUN_E2E: ${{ needs.changes.outputs.run_e2e }}');
    expect(inbox).toContain('test "$DOCS_ONLY" = false || test "$SCOPE" = docs_only');
    expect(inbox).toContain('if [ "$RUN_E2E" = false ]; then');
    expect(inbox).toContain('test "$SCOPE" = web_only');
    expect(inbox).toContain('test "$RUN_E2E" = true');
  });
});
