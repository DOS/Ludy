// SPDX-License-Identifier: AGPL-3.0-only
// Fail-closed CI path scoping classifier and workflow wiring (#13169).
// Verifies that push/non-PR events, PRs targeting main/release, PRs from protected head branches, protected-path
// files, DB-test-imported app/e2e files, T12-sensitive app public/build files, symlinks/submodules, and
// empty/malformed/unknown/mixed file lists always fail closed to full CI, and that ci.yml and e2e.yml run
// HEAD^1's copy of ci-scope.mjs and preserve their required status check contracts.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DB_TEST_SCOPED_DEPS,
  changedPaths,
  classifyCiScope,
  decide,
  formatGithubOutputs,
  isSafeScopedPath,
  parseRawDiffZ,
} from '../ci/ci-scope.mjs';
import { decide as decideDocsOnly, isDocPath } from '../ci/docs-only.mjs';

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

function resolveRelativeTsTarget(fromFile: string, specifier: string): string | null {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
  ];
  for (const candidate of candidates) {
    if (existsSync(`${ROOT}${candidate}`)) return candidate;
  }
  return null;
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

  it('always runs full CI on PRs from protected, empty, or omitted head branches', () => {
    for (const headRef of ['dev', 'main', 'release', 'release/2026-12', '', undefined]) {
      const res = classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef,
        files: ['apps/web/src/app/(en)/en/page.tsx'],
      });
      expect(res.scope, String(headRef)).toBe('full');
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
      headRef: 'feat/web-pricing',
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

  it('classifies strictly apps/app/{src,test}/** and e2e/{tests,tests-ai,lib}/** non-protected changes as app_ui_only', () => {
    const res = classifyCiScope({
      eventName: 'pull_request',
      baseRef: 'dev',
      headRef: 'feat/app-shell',
      files: [
        'apps/app/src/routes/portal.$token.tsx',
        'apps/app/src/components/Shell.tsx',
        'apps/app/test/shell.test.tsx',
        'e2e/tests/inbox.spec.ts',
        'e2e/tests-ai/vy.spec.ts',
        'e2e/lib/helpers.ts',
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

  it('fails closed to full CI for DB-test deps, T12-sensitive app files, e2e infra, docs read by code, mixed scopes, Dockerfiles, binaries, or malformed lists', () => {
    const cases: Array<[string, unknown, string[] | undefined]> = [
      ['DB test dep: bank-statement.ts', ['apps/app/src/lib/bank-statement.ts'], undefined],
      ['DB test dep: social-import.ts', ['apps/app/src/lib/social-import.ts'], undefined],
      ['DB test dep: xlsx.ts', ['apps/app/src/lib/xlsx.ts'], undefined],
      ['DB test dep: e2e/fake-tax-portal', ['e2e/fake-tax-portal/server.ts'], undefined],
      ['T12 kernel-image: apps/app/public binary', ['apps/app/public/engine.bin'], undefined],
      ['T12 kernel-image: apps/app/src binary (?url)', ['apps/app/src/engine.bin'], undefined],
      ['T12 kernel-image: apps/app/public/test', ['apps/app/public/test/x.js'], undefined],
      ['T12 kernel-image: apps/app/vite.config.ts', ['apps/app/vite.config.ts'], undefined],
      ['T12 kernel-image: apps/app/vite-csp.ts', ['apps/app/vite-csp.ts'], undefined],
      ['apps/app/index.html', ['apps/app/index.html'], undefined],
      ['e2e compose file', ['e2e/compose.yml'], undefined],
      ['e2e fake-model server', ['e2e/fake-model/server.ts'], undefined],
      ['doc read by code', ['docs/assets/readme/README.md'], ['docs/assets/readme']],
      ['DESIGN.md', ['DESIGN.md'], undefined],
      ['mixed apps/app + apps/kernel', ['apps/app/src/main.tsx', 'apps/kernel/src/routes.ts'], undefined],
      ['mixed apps/app + apps/web', ['apps/app/src/main.tsx', 'apps/web/src/app/(vi)/page.tsx'], undefined],
      ['mixed apps/app + docs', ['apps/app/src/main.tsx', 'docs/plan/vy.md'], undefined],
      ['backend module', ['modules/finance/src/index.ts'], undefined],
      ['shared package', ['packages/ui/src/components/button.tsx'], undefined],
      ['apps/web Dockerfile', ['apps/web/Dockerfile'], undefined],
      ['apps/web suffix Dockerfile', ['apps/web/prod.Dockerfile'], undefined],
      ['wasm binary in apps/app/src', ['apps/app/src/parser.wasm'], undefined],
      ['native addon in apps/app/src', ['apps/app/src/native.node'], undefined],
      ['node_modules segment', ['apps/app/src/node_modules/pkg/index.js'], undefined],
      ['unknown top-level file', ['custom-script.sh'], undefined],
      ['empty file list', [], undefined],
      ['non-array files', undefined, undefined],
      ['path traversal', ['apps/app/src/../../kernel/src/http.ts'], undefined],
      ['control char / workflow command', ['apps/app/src/a\n::error::x.tsx'], undefined],
      ['whitespace in path', ['apps/app/src/a b.tsx'], undefined],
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

  it('never skips db shards for any file under apps/app, apps/web, or e2e imported (directly or transitively) by *.db.test.ts', () => {
    expect(DB_TEST_SCOPED_DEPS.length).toBeGreaterThan(0);
    const dbTests = execFileSync('git', ['ls-files', '-z', '--', '*.db.test.ts'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    expect(dbTests.length).toBeGreaterThan(0);

    const importRe = /(?:from|import|require)\s*\(?\s*['"](\.[^'"]+)['"]/g;
    const directTargets = new Map<string, string>();
    for (const testFile of dbTests) {
      const content = readFileSync(`${ROOT}${testFile}`, 'utf8');
      for (const match of content.matchAll(importRe)) {
        const spec = match[1];
        if (!spec) continue;
        const resolved = resolveRelativeTsTarget(testFile, spec);
        if (
          resolved &&
          (resolved.startsWith('apps/app/') || resolved.startsWith('apps/web/') || resolved.startsWith('e2e/'))
        ) {
          if (!directTargets.has(resolved)) directTargets.set(resolved, testFile);
        }
      }
    }

    // Sanity check: the scan finds the known cross-boundary DB test imports.
    expect([...directTargets.keys()]).toEqual(
      expect.arrayContaining([
        'apps/app/src/lib/bank-statement.ts',
        'apps/app/src/lib/social-import.ts',
        'e2e/fake-tax-portal/server.ts',
      ]),
    );

    // Walk transitive imports inside apps/app, apps/web, and e2e.
    const allTargets = new Map(directTargets);
    const queue = [...directTargets.keys()];
    while (queue.length > 0) {
      const current = queue.pop();
      if (!current) continue;
      const origin = allTargets.get(current) ?? current;
      const content = readFileSync(`${ROOT}${current}`, 'utf8');
      for (const match of content.matchAll(importRe)) {
        const spec = match[1];
        if (!spec) continue;
        const resolved = resolveRelativeTsTarget(current, spec);
        if (
          resolved &&
          (resolved.startsWith('apps/app/') || resolved.startsWith('apps/web/') || resolved.startsWith('e2e/')) &&
          !allTargets.has(resolved)
        ) {
          allTargets.set(resolved, origin);
          queue.push(resolved);
        }
      }
    }

    const uncovered = [...allTargets.entries()]
      .filter(([target]) => {
        const res = classifyCiScope({
          eventName: 'pull_request',
          baseRef: 'dev',
          headRef: 'feat/test',
          files: [target],
        });
        return res.scope !== 'full' || !res.run_db;
      })
      .map(([target, origin]) => `${target} (imported by ${origin}): add to DB_TEST_SCOPED_DEPS in tools/ci/ci-scope.mjs`);

    expect(uncovered).toEqual([]);
  }, 30_000);

  it('keeps docs-only.mjs and ci-scope.mjs in 100% parity on protected heads and protected Markdown paths', () => {
    const protectedMarkdowns = [
      'AGENTS.md',
      'CLAUDE.md',
      'CLA.md',
      'GEMINI.md',
      'docs/product-owner-config.md',
      'docs/agent-autonomy.md',
      'docs/security/invariant-suite.md',
      'docs/auth/overview.md',
      'docs/plan/auth/oauth.md',
      'docs/test/invariant/rules.md',
      'docs/node_modules/pkg.md',
    ];
    for (const md of protectedMarkdowns) {
      expect(isDocPath(md), md).toBe(false);
      const docsRes = decideDocsOnly('pull_request', 'docs/update', () => [md], () => []);
      const scopeRes = classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef: 'docs/update',
        files: [md],
        codeReadPrefixes: [],
      });
      expect(docsRes.docsOnly, md).toBe(false);
      expect(scopeRes.docs_only, md).toBe(false);
      expect(scopeRes.scope, md).toBe('full');
    }

    for (const headRef of ['dev', 'main', 'release', 'release/v1']) {
      const docsRes = decideDocsOnly('pull_request', headRef, () => ['docs/plan/vy.md'], () => []);
      const scopeRes = classifyCiScope({
        eventName: 'pull_request',
        baseRef: 'dev',
        headRef,
        files: ['docs/plan/vy.md'],
        codeReadPrefixes: [],
      });
      expect(docsRes.docsOnly, headRef).toBe(false);
      expect(scopeRes.docs_only, headRef).toBe(false);
      expect(scopeRes.scope, headRef).toBe('full');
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
        headRef: 'feat/ui',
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

describe('parseRawDiffZ and decide CLI helper fail closed (#13169)', () => {
  it('parses normal raw diff entries and rejects symlinks, submodules, renames, or malformed records', () => {
    const valid =
      ':100644 100644 aaaaaaa bbbbbbb M\0apps/web/src/app/(vi)/page.tsx\0' +
      ':000000 100755 0000000 ccccccc A\0apps/app/src/main.tsx\0';
    expect(parseRawDiffZ(valid)).toEqual(['apps/web/src/app/(vi)/page.tsx', 'apps/app/src/main.tsx']);
    expect(parseRawDiffZ('')).toEqual([]);

    // Symlink (120000) added or deleted must fail closed.
    expect(() =>
      parseRawDiffZ(':000000 120000 0000000 ddddddd A\0apps/app/src/escape.ts\0'),
    ).toThrow(/symlink|gitlink/);
    expect(() =>
      parseRawDiffZ(':120000 000000 ddddddd 0000000 D\0apps/web/src/link.ts\0'),
    ).toThrow(/symlink|gitlink/);

    // Submodule / gitlink (160000) must fail closed.
    expect(() =>
      parseRawDiffZ(':000000 160000 0000000 eeeeeee A\0apps/app/src/sub\0'),
    ).toThrow(/symlink|gitlink/);

    // Unexpected rename record or malformed output must fail closed.
    expect(() =>
      parseRawDiffZ(':100644 100644 aaaaaaa bbbbbbb R100\0apps/app/src/a.ts\0'),
    ).toThrow(/rename/);
    expect(() => parseRawDiffZ('not-a-raw-diff\0apps/app/src/a.ts\0')).toThrow(/metadata/);
    expect(() => parseRawDiffZ(':100644 100644 aaaaaaa bbbbbbb M\0apps/app/src/a.ts')).toThrow(/unterminated/);
  });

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
    expect(check).toContain('test "$RUN_WEB" = true\n              test "$SKIP_WEB" = false');
    expect(check).toContain('for result in "$STATIC" "$TYPECHECK" "$UNIT" "$KNIP"; do');
    expect(check).toContain('require_if "$RUN_DB" "$DB"');
    expect(check).toContain('require_if "$RUN_DOCKER" "$KERNEL"');
  });

  it('ci.yml and e2e.yml: executing the extracted required gate scripts under bash rejects inconsistent flags', () => {
    const extractRunScript = (jobText: string): string => {
      const idx = jobText.indexOf('run: |\n');
      expect(idx).toBeGreaterThan(-1);
      return jobText
        .slice(idx + 'run: |\n'.length)
        .split('\n')
        .map((line) => line.replace(/^ {10}/, ''))
        .join('\n');
    };

    const ciScript = extractRunScript(jobBlock(read('ci.yml'), 'check'));
    const baseCiEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      CHANGES: 'success',
      DOCS_ONLY: 'false',
      SKIP_WEB: 'false',
      SCOPE: 'full',
      RUN_DB: 'true',
      RUN_BACKEND: 'true',
      RUN_APP: 'true',
      RUN_WEB: 'true',
      RUN_E2E: 'true',
      RUN_DOCKER: 'true',
      STATIC: 'success',
      TYPECHECK: 'success',
      UNIT: 'success',
      KNIP: 'success',
      WEB: 'success',
      DB: 'success',
      MEDIA: 'success',
      BOT: 'success',
      EXTENSION: 'success',
      SHARED: 'success',
      SUPABASE: 'success',
      KERNEL: 'success',
      EXTRACT: 'success',
      SPLIT: 'success',
      BACKUP: 'success',
      MCP: 'success',
    };

    const runGate = (script: string, env: Record<string, string>): number | null =>
      spawnSync('bash', ['-c', script], { env, encoding: 'utf8' }).status;

    // Valid profiles pass.
    expect(runGate(ciScript, baseCiEnv)).toBe(0);
    expect(
      runGate(ciScript, {
        ...baseCiEnv,
        SCOPE: 'web_only',
        RUN_DB: 'false',
        RUN_BACKEND: 'false',
        RUN_APP: 'false',
        RUN_E2E: 'false',
        RUN_DOCKER: 'false',
        DB: 'skipped',
        SHARED: 'skipped',
        SUPABASE: 'skipped',
        EXTENSION: 'skipped',
        KERNEL: 'skipped',
        EXTRACT: 'skipped',
        MEDIA: 'skipped',
        BOT: 'skipped',
        SPLIT: 'skipped',
        BACKUP: 'skipped',
        MCP: 'skipped',
      }),
    ).toBe(0);
    expect(
      runGate(ciScript, {
        ...baseCiEnv,
        SCOPE: 'app_ui_only',
        SKIP_WEB: 'true',
        RUN_DB: 'false',
        RUN_BACKEND: 'false',
        RUN_WEB: 'false',
        RUN_DOCKER: 'false',
        WEB: 'skipped',
        DB: 'skipped',
        SHARED: 'skipped',
        SUPABASE: 'skipped',
        EXTENSION: 'skipped',
        KERNEL: 'skipped',
        EXTRACT: 'skipped',
        MEDIA: 'skipped',
        BOT: 'skipped',
        SPLIT: 'skipped',
        BACKUP: 'skipped',
        MCP: 'skipped',
      }),
    ).toBe(0);

    // Inconsistent flags MUST fail non-zero under bash set -euo pipefail (guards against `&&` under set -e).
    expect(runGate(ciScript, { ...baseCiEnv, SCOPE: 'full', RUN_DB: 'false', DB: 'skipped' })).not.toBe(0);
    expect(runGate(ciScript, { ...baseCiEnv, SCOPE: 'full', RUN_BACKEND: 'false', EXTENSION: 'skipped' })).not.toBe(0);
    expect(runGate(ciScript, { ...baseCiEnv, SCOPE: 'full', RUN_WEB: 'false', WEB: 'skipped' })).not.toBe(0);
    expect(
      runGate(ciScript, {
        ...baseCiEnv,
        SCOPE: 'web_only',
        RUN_WEB: 'false',
        RUN_DB: 'false',
        RUN_BACKEND: 'false',
        RUN_APP: 'false',
        RUN_E2E: 'false',
        RUN_DOCKER: 'false',
        WEB: 'skipped',
      }),
    ).not.toBe(0);
    expect(
      runGate(ciScript, {
        ...baseCiEnv,
        SCOPE: 'web_only',
        SKIP_WEB: 'true',
        RUN_DB: 'false',
        RUN_BACKEND: 'false',
        RUN_APP: 'false',
        RUN_E2E: 'false',
        RUN_DOCKER: 'false',
        WEB: 'skipped',
      }),
    ).not.toBe(0);
    expect(runGate(ciScript, { ...baseCiEnv, DOCS_ONLY: 'true', SCOPE: 'full' })).not.toBe(0);

    const e2eScript = extractRunScript(jobBlock(read('e2e.yml'), 'inbox'));
    const baseE2eEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      CHANGES: 'success',
      DOCS_ONLY: 'false',
      INVARIANT_ONLY: 'false',
      SCOPE: 'full',
      RUN_E2E: 'true',
      SHARDS: 'success',
      AI: 'success',
    };
    expect(runGate(e2eScript, baseE2eEnv)).toBe(0);
    expect(runGate(e2eScript, { ...baseE2eEnv, SCOPE: 'web_only', RUN_E2E: 'false', SHARDS: 'skipped', AI: 'skipped' })).toBe(0);
    expect(runGate(e2eScript, { ...baseE2eEnv, SCOPE: 'full', RUN_E2E: 'false', SHARDS: 'skipped', AI: 'skipped' })).not.toBe(0);
    expect(runGate(e2eScript, { ...baseE2eEnv, SCOPE: 'app_ui_only', RUN_E2E: 'false', SHARDS: 'skipped', AI: 'skipped' })).not.toBe(0);
    expect(runGate(e2eScript, { ...baseE2eEnv, DOCS_ONLY: 'true', SCOPE: 'full' })).not.toBe(0);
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
