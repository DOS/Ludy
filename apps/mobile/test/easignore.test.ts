// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = new URL('../../../', import.meta.url);
const EASIGNORE_URL = new URL('.easignore', REPO_ROOT);
const ROOT_PACKAGE_URL = new URL('package.json', REPO_ROOT);
const PNPM_WORKSPACE_URL = new URL('pnpm-workspace.yaml', REPO_ROOT);
const MOBILE_TSCONFIG_URL = new URL('apps/mobile/tsconfig.json', REPO_ROOT);

interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  regex: RegExp;
}

function escapeRegexChar(ch: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegex(pattern: string, anchored: boolean): RegExp {
  let out = anchored ? '^' : '(?:^|/)';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] ?? '';
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i += 1;
    } else {
      out += escapeRegexChar(ch);
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith('#')) continue;
    let body = line;
    const negated = body.startsWith('!');
    if (negated) body = body.slice(1);
    const dirOnly = body.endsWith('/');
    if (dirOnly) body = body.slice(0, -1);
    if (!body) continue;
    const anchored = body.startsWith('/') || body.includes('/');
    if (body.startsWith('/')) body = body.slice(1);
    rules.push({
      negated,
      dirOnly,
      regex: globToRegex(body, anchored),
    });
  }
  return rules;
}

function matchesRules(rules: IgnoreRule[], relPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(relPath)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

// Faithful gitignore check: if any ancestor directory is ignored, descendants stay ignored
// even if a later `!` rule matches the descendant path directly.
function isIgnored(rules: IgnoreRule[], inputPath: string, isDir = false): boolean {
  const normalized = inputPath.replace(/^\/+|\/+$/g, '');
  const parts = normalized.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const ancestor = parts.slice(0, i).join('/');
    if (matchesRules(rules, ancestor, true)) {
      return true;
    }
  }
  return matchesRules(rules, normalized, isDir);
}

function extractPatchedDependencyPaths(workspaceYaml: string): string[] {
  const paths: string[] = [];
  let inSection = false;
  for (const rawLine of workspaceYaml.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (/^patchedDependencies:\s*$/.test(line)) {
      inSection = true;
      continue;
    }
    if (inSection) {
      if (line.trim() === '') continue;
      if (!/^\s+/.test(line)) break;
      const match = /^\s+[^:]+:\s*(\S+)\s*$/.exec(line);
      if (match?.[1]) {
        paths.push(match[1].replace(/^['"]|['"]$/g, ''));
      }
    }
  }
  return paths;
}

function extractNodeScriptTarget(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  const match = /^\s*node\s+(?:--\S+\s+)*(\S+)/.exec(command);
  return match?.[1] ?? null;
}

describe('.easignore', () => {
  const rules = parseGitignore(readFileSync(EASIGNORE_URL, 'utf8'));

  it('keeps root configs, workspace manifests, mobile sources, and mobile workspace deps', () => {
    const rootPkg = JSON.parse(readFileSync(ROOT_PACKAGE_URL, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const workspaceYaml = readFileSync(PNPM_WORKSPACE_URL, 'utf8');
    const mobileTsconfig = JSON.parse(readFileSync(MOBILE_TSCONFIG_URL, 'utf8')) as {
      extends?: string;
    };

    const requiredFiles = [
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      '.gitattributes',
      'LICENSE',
      'tsconfig.base.json',
      'tsconfig.lib.json',
      'apps/mobile/package.json',
      'apps/mobile/app.config.ts',
      'apps/mobile/eas.json',
      'apps/mobile/index.ts',
      'apps/mobile/tsconfig.json',
      'apps/mobile/src/App.tsx',
      'apps/mobile/assets/icon.png',
      'packages/client/package.json',
      'packages/client/tsconfig.json',
      'packages/client/src/index.ts',
      'packages/kernel-contract/package.json',
      'packages/kernel-contract/tsconfig.json',
      'packages/kernel-contract/src/index.ts',
      // Representative non-mobile workspace manifests kept for `pnpm install --frozen-lockfile`.
      'apps/app/package.json',
      'apps/web/package.json',
      'apps/kernel/package.json',
      'packages/db/package.json',
      'modules/finance/package.json',
      'e2e/package.json',
      // Non-dot source file names must not collide with `.env*`.
      'apps/mobile/src/env.ts',
    ];

    for (const lifecycle of ['prepare', 'postinstall'] as const) {
      const target = extractNodeScriptTarget(rootPkg.scripts?.[lifecycle]);
      if (target) requiredFiles.push(target);
    }

    for (const patchPath of extractPatchedDependencyPaths(workspaceYaml)) {
      requiredFiles.push(patchPath);
    }

    if (mobileTsconfig.extends) {
      requiredFiles.push(posix.normalize(posix.join(dirname('apps/mobile/tsconfig.json'), mobileTsconfig.extends)));
    }

    const unexpectedlyIgnored = requiredFiles.filter((filePath) => isIgnored(rules, filePath));
    expect(unexpectedlyIgnored).toEqual([]);
  });

  it('excludes secrets, dependencies, VCS/worktrees, binaries, tests, and unrelated monorepo code', () => {
    const mustIgnore: Array<[string, boolean]> = [
      // Environment files and local credentials (at root and inside kept workspaces)
      ['.env', false],
      ['.env.local', false],
      ['.env.production', false],
      ['.env.example', false],
      ['apps/mobile/.env', false],
      ['apps/mobile/.env.local', false],
      ['packages/client/.env.production', false],
      ['apps/mobile/credentials.json', false],
      ['google-services.json', false],
      ['GoogleService-Info.plist', false],
      ['AuthKey.p8', false],
      ['cert.p12', false],
      ['upload.jks', false],
      ['release.keystore', false],
      ['profile.mobileprovision', false],
      ['server.pem', false],
      ['private.key', false],
      // VCS and agent worktrees
      ['.git/config', false],
      ['.agents/worktrees/x/foo.ts', false],
      ['.claude/settings.json', false],
      ['.codex/foo.ts', false],
      ['.cursor/foo.ts', false],
      ['.qwen/foo.ts', false],
      ['.github/workflows/ci.yml', false],
      // Dependencies, build outputs, logs, and binaries
      ['node_modules/foo/index.js', false],
      ['apps/mobile/node_modules/expo/package.json', false],
      ['packages/client/node_modules/zod/package.json', false],
      ['apps/mobile/dist/index.js', false],
      ['apps/mobile/build/output.js', false],
      ['apps/mobile/coverage/lcov.info', false],
      ['apps/mobile/.expo/devices.json', false],
      ['apps/mobile/ios/Podfile', false],
      ['apps/mobile/android/build.gradle', false],
      ['build.apk', false],
      ['app.aab', false],
      ['app.ipa', false],
      ['debug.log', false],
      ['apps/mobile/build.log', false],
      ['.DS_Store', false],
      ['apps/mobile/tsconfig.tsbuildinfo', false],
      // Tests inside kept workspaces
      ['apps/mobile/test/easignore.test.ts', false],
      ['packages/client/test/client.test.ts', false],
      ['packages/kernel-contract/test/contract.test.ts', false],
      // Unrelated monorepo code and bulk directories
      ['apps/app/src/main.tsx', false],
      ['apps/app/vite.config.ts', false],
      ['apps/web/src/app/page.tsx', false],
      ['apps/kernel/src/main.ts', false],
      ['apps/extract/src/index.ts', false],
      ['apps/media/src/index.ts', false],
      ['apps/desktop/src/main.ts', false],
      ['apps/extension/src/index.ts', false],
      ['modules/finance/src/index.ts', false],
      ['packages/db/src/index.ts', false],
      ['docs/README.md', false],
      ['docs', true],
      ['e2e/tests/a.spec.ts', false],
      ['supabase/migrations/foo.sql', false],
      ['tools/ci/spdx-header.mjs', false],
      ['AGENTS.md', false],
      ['.gitignore', false],
    ];

    const unexpectedlyKept = mustIgnore.filter(([filePath, isDir]) => !isIgnored(rules, filePath, isDir));
    expect(unexpectedlyKept).toEqual([]);
  });
});
