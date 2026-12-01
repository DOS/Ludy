// SPDX-License-Identifier: AGPL-3.0-only
// Release-age policy check for pnpm-workspace.yaml and .npmrc files (audit SEC-03, issues #3976, #4595).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MIN_RELEASE_AGE_MINUTES = 1440;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const WORKTREE_PARENTS = new Set(['.agents', '.claude', '.codex', '.cursor']);
const POLICY_KEYS = new Set([
  'minimumReleaseAge',
  'minimumReleaseAgeStrict',
  'minimumReleaseAgeExcludePrune',
  'minimumReleaseAgeIgnoreMissingTime',
  'minimumReleaseAgeExclude',
]);

function splitYamlComment(line: string): { code: string; comment: string } {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
      return {
        code: line.slice(0, i).trimEnd(),
        comment: line.slice(i + 1).trim(),
      };
    }
  }
  return { code: line.trimEnd(), comment: '' };
}

/**
 * Validate pnpm-workspace.yaml release-age settings and exclusion-list hygiene.
 * @returns List of human-readable policy violations (empty when compliant).
 */
function checkWorkspaceReleaseAgePolicy(yamlText: string): string[] {
  const violations: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  const seenPolicyKeys = new Set<string>();

  let minimumReleaseAge: string | undefined;
  let minimumReleaseAgeStrict: string | undefined;
  let minimumReleaseAgeExcludePrune: string | undefined;
  let minimumReleaseAgeIgnoreMissingTime: string | undefined;

  let inExcludeBlock = false;
  let excludeReason: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const { code, comment } = splitYamlComment(raw);
    const trimmed = code.trim();

    if (inExcludeBlock) {
      if (trimmed === '') {
        excludeReason = comment || undefined;
        continue;
      }
      // Sequence items in YAML are valid at column 0 or indented; check list item before column-0 key exit.
      if (/^[ \t]*-(?:\s|$)/.test(code)) {
        const entry = trimmed.slice(1).trim();
        const reason = comment || excludeReason;
        if (!entry) {
          violations.push(`line ${i + 1}: minimumReleaseAgeExclude entry must be a non-empty package specifier`);
        } else if (!reason) {
          violations.push(`line ${i + 1}: minimumReleaseAgeExclude entry ${entry} has no written reason comment`);
        }
        excludeReason = undefined;
        continue;
      }
      if (/^\S/.test(code)) {
        inExcludeBlock = false;
        excludeReason = undefined;
      } else {
        violations.push(`line ${i + 1}: unexpected non-list content inside minimumReleaseAgeExclude: ${trimmed}`);
        excludeReason = undefined;
        continue;
      }
    }

    if (trimmed === '') continue;

    // Reject unusual top-level YAML constructs that would bypass line-based key matching.
    if (/^\?(?:\s|$)/.test(code)) {
      violations.push(`line ${i + 1}: explicit YAML mapping key (?) is not allowed at top level`);
      continue;
    }
    if (/^(?:<<|(['"])<<\1)\s*:/.test(code)) {
      violations.push(`line ${i + 1}: YAML merge key (<<:) is not allowed at top level`);
      continue;
    }
    if (/^"(?:[^"\\]|\\.)*\\.(?:[^"\\]|\\.)*"\s*:/.test(code) || /^"(?:[^"\\]|\\.)*\\$/.test(code)) {
      violations.push(`line ${i + 1}: backslash escape in double-quoted YAML key is not allowed`);
      continue;
    }

    const topKeyMatch = /^(['"]?)([A-Za-z0-9_]+)\1\s*:\s*(.*)$/.exec(code);
    if (!topKeyMatch) continue;
    const [, , key = '', rest = ''] = topKeyMatch;
    const value = rest.trim();

    if (POLICY_KEYS.has(key)) {
      if (seenPolicyKeys.has(key)) {
        violations.push(`line ${i + 1}: duplicate ${key} key`);
        continue;
      }
      seenPolicyKeys.add(key);
    }

    if (key === 'minimumReleaseAge') {
      minimumReleaseAge = value;
    } else if (key === 'minimumReleaseAgeStrict') {
      minimumReleaseAgeStrict = value;
    } else if (key === 'minimumReleaseAgeExcludePrune') {
      minimumReleaseAgeExcludePrune = value;
    } else if (key === 'minimumReleaseAgeIgnoreMissingTime') {
      minimumReleaseAgeIgnoreMissingTime = value;
    } else if (key === 'minimumReleaseAgeExclude') {
      if (value === '' || /^\[\s*\]$/.test(value)) {
        inExcludeBlock = value === '';
        excludeReason = undefined;
      } else {
        violations.push(`line ${i + 1}: minimumReleaseAgeExclude must be empty or use block list items with per-entry reason comments`);
      }
    }
  }

  if (minimumReleaseAge === undefined) {
    violations.push(`minimumReleaseAge must be set explicitly (>= ${MIN_RELEASE_AGE_MINUTES})`);
  } else if (!/^\d+$/.test(minimumReleaseAge) || Number(minimumReleaseAge) < MIN_RELEASE_AGE_MINUTES) {
    violations.push(`minimumReleaseAge must be an integer >= ${MIN_RELEASE_AGE_MINUTES} (got ${minimumReleaseAge})`);
  }

  if (minimumReleaseAgeStrict !== 'true') {
    violations.push(
      minimumReleaseAgeStrict === undefined
        ? 'minimumReleaseAgeStrict must be set explicitly to true'
        : `minimumReleaseAgeStrict must be true (got ${minimumReleaseAgeStrict})`,
    );
  }

  if (minimumReleaseAgeExcludePrune !== 'true') {
    violations.push('minimumReleaseAgeExcludePrune must be set to true');
  }

  if (minimumReleaseAgeIgnoreMissingTime !== undefined && minimumReleaseAgeIgnoreMissingTime !== 'false') {
    violations.push(
      `minimumReleaseAgeIgnoreMissingTime must not be ${minimumReleaseAgeIgnoreMissingTime}; keep it omitted or false`,
    );
  }

  return violations;
}

function findNpmrcFiles(rootDir: string): string[] {
  const found: string[] = [];

  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (entry.name === 'worktrees' && WORKTREE_PARENTS.has(relative(rootDir, dir))) continue;
        walk(fullPath);
      } else if (entry.name === '.npmrc' && (entry.isFile() || entry.isSymbolicLink())) {
        found.push(fullPath);
      }
    }
  }

  walk(rootDir);
  return found.sort();
}

function normalizeNpmrcKey(rawKey: string): string {
  let key = rawKey.trim();
  if (key.endsWith('[]')) {
    key = key.slice(0, -2).trim();
  }
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1);
  }
  return key.replace(/[-_]/g, '').toLowerCase();
}

/**
 * Ensure an .npmrc file does not override pnpm minimum-release-age* settings
 * in kebab-case, snake_case, or camelCase forms.
 * @returns List of human-readable policy violations (empty when compliant).
 */
function checkNpmrcReleaseAgePolicy(npmrcText: string, fileLabel = '.npmrc'): string[] {
  const violations: string[] = [];
  const lines = npmrcText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    const rawKey = eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex);
    if (normalizeNpmrcKey(rawKey).startsWith('minimumreleaseage')) {
      violations.push(`${fileLabel} line ${i + 1}: must not override ${rawKey.trim()}`);
    }
  }

  return violations;
}

describe('pnpm-workspace.yaml release age policy (SEC-03, #3976, #4595)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces explicit minimumReleaseAge >= 1440, strict mode, pruning, and documented exclusions on the repo manifest', () => {
    const workspaceYaml = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
    expect(checkWorkspaceReleaseAgePolicy(workspaceYaml)).toEqual([]);
  });

  it('asserts no .npmrc file in the repository overrides minimum-release-age*', () => {
    const violations = findNpmrcFiles(ROOT).flatMap((filePath) =>
      checkNpmrcReleaseAgePolicy(readFileSync(filePath, 'utf8'), relative(ROOT, filePath)),
    );
    expect(violations).toEqual([]);
  });

  it('rejects omitting minimumReleaseAge or minimumReleaseAgeStrict', () => {
    expect(
      checkWorkspaceReleaseAgePolicy([
        'packages:',
        "  - 'apps/*'",
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
      ].join('\n')),
    ).toEqual(['minimumReleaseAge must be set explicitly (>= 1440)']);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'packages:',
        "  - 'apps/*'",
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeExcludePrune: true',
      ].join('\n')),
    ).toEqual(['minimumReleaseAgeStrict must be set explicitly to true']);
  });

  it('rejects lowering minimumReleaseAge below 1440, disabling strict mode, or ignoring missing publish time', () => {
    const violations = checkWorkspaceReleaseAgePolicy([
      'minimumReleaseAge: 60',
      'minimumReleaseAgeStrict: false',
      'minimumReleaseAgeExcludePrune: false',
      'minimumReleaseAgeIgnoreMissingTime: true',
    ].join('\n'));
    expect(violations).toEqual([
      'minimumReleaseAge must be an integer >= 1440 (got 60)',
      'minimumReleaseAgeStrict must be true (got false)',
      'minimumReleaseAgeExcludePrune must be set to true',
      'minimumReleaseAgeIgnoreMissingTime must not be true; keep it omitted or false',
    ]);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        'minimumReleaseAgeIgnoreMissingTime: false',
      ].join('\n')),
    ).toEqual([]);
  });

  it('requires a written reason comment for every minimumReleaseAgeExclude entry, including column-0 items and after blank lines', () => {
    const violations = checkWorkspaceReleaseAgePolicy([
      '# Section header comment must not excuse entries',
      'minimumReleaseAge: 1440',
      'minimumReleaseAgeStrict: true',
      'minimumReleaseAgeExcludePrune: true',
      'minimumReleaseAgeExclude:',
      '  # CVE-2026-0001 security patch < 24h old',
      "  - 'pkg-a@1.2.3'",
      "  - 'pkg-b@4.5.6'",
      '  # comment separated by a blank line must not count',
      '',
      "- 'pkg-c@7.8.9'",
      "  - 'pkg-d@1.0.0' # urgent fix",
    ].join('\n'));
    expect(violations).toEqual([
      "line 8: minimumReleaseAgeExclude entry 'pkg-b@4.5.6' has no written reason comment",
      "line 11: minimumReleaseAgeExclude entry 'pkg-c@7.8.9' has no written reason comment",
    ]);
  });

  it('rejects flow syntax, indented non-list content, quoted bypass keys, and duplicate policy keys', () => {
    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        'minimumReleaseAgeExclude: [pkg-a@1.0.0]',
      ].join('\n')),
    ).toHaveLength(1);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        'minimumReleaseAgeExclude:',
        '  [pkg-a@1.0.0]',
      ].join('\n')),
    ).toEqual([
      'line 5: unexpected non-list content inside minimumReleaseAgeExclude: [pkg-a@1.0.0]',
    ]);

    expect(
      checkWorkspaceReleaseAgePolicy([
        "'minimumReleaseAge': 0",
        '"minimumReleaseAgeStrict": false',
        'minimumReleaseAgeExcludePrune: true',
        '"minimumReleaseAgeIgnoreMissingTime": true',
      ].join('\n')),
    ).toEqual([
      'minimumReleaseAge must be an integer >= 1440 (got 0)',
      'minimumReleaseAgeStrict must be true (got false)',
      'minimumReleaseAgeIgnoreMissingTime must not be true; keep it omitted or false',
    ]);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAge: 0',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
      ].join('\n')),
    ).toEqual([
      'line 2: duplicate minimumReleaseAge key',
    ]);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        'minimumReleaseAgeExclude: [ ]',
      ].join('\n')),
    ).toEqual([]);
  });

  it('rejects unusual top-level YAML constructs (?, <<:, and backslash escapes in double-quoted keys)', () => {
    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        '? minimumReleaseAgeStrict',
        ': false',
      ].join('\n')),
    ).toEqual(['line 4: explicit YAML mapping key (?) is not allowed at top level']);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        '<<: *bypassOverrides',
      ].join('\n')),
    ).toEqual(['line 4: YAML merge key (<<:) is not allowed at top level']);

    expect(
      checkWorkspaceReleaseAgePolicy([
        'minimumReleaseAge: 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        '"minimumReleaseAge\\x53trict": false',
        '"minimumReleaseAge\\u0053trict": false',
        '"minimumReleaseAge\\\\": 0',
        '"minimumReleaseAge\\',
        'Strict": false',
      ].join('\n')),
    ).toEqual([
      'line 4: backslash escape in double-quoted YAML key is not allowed',
      'line 5: backslash escape in double-quoted YAML key is not allowed',
      'line 6: backslash escape in double-quoted YAML key is not allowed',
      'line 7: backslash escape in double-quoted YAML key is not allowed',
    ]);

    expect(
      checkWorkspaceReleaseAgePolicy([
        '"minimumReleaseAge": 1440',
        'minimumReleaseAgeStrict: true',
        'minimumReleaseAgeExcludePrune: true',
        '"note": "escaped\\\\value"',
      ].join('\n')),
    ).toEqual([]);
  });

  it('rejects .npmrc overrides across kebab-case, snake_case, and camelCase and finds nested .npmrc files', () => {
    expect(
      checkNpmrcReleaseAgePolicy(
        [
          '# comment must be ignored',
          '; semicolon comment must be ignored',
          'registry=https://registry.npmjs.org/',
          'minimum-release-age=0',
          'minimum-release-age-strict = false',
          'minimum-release-age-exclude[]=evil-pkg',
          'minimum_release_age_ignore_missing_time=true',
          'minimumReleaseAge = 60',
          'minimumReleaseAgeStrict=false',
          '"minimumReleaseAgeIgnoreMissingTime"',
        ].join('\n'),
        'apps/app/.npmrc',
      ),
    ).toEqual([
      'apps/app/.npmrc line 4: must not override minimum-release-age',
      'apps/app/.npmrc line 5: must not override minimum-release-age-strict',
      'apps/app/.npmrc line 6: must not override minimum-release-age-exclude[]',
      'apps/app/.npmrc line 7: must not override minimum_release_age_ignore_missing_time',
      'apps/app/.npmrc line 8: must not override minimumReleaseAge',
      'apps/app/.npmrc line 9: must not override minimumReleaseAgeStrict',
      'apps/app/.npmrc line 10: must not override "minimumReleaseAgeIgnoreMissingTime"',
    ]);

    const dir = mkdtempSync(join(tmpdir(), 'ludy-npmrc-scan-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'apps', 'web'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(dir, '.agents', 'worktrees', 'other'), { recursive: true });
    writeFileSync(join(dir, '.npmrc'), 'registry=https://registry.npmjs.org/\n');
    writeFileSync(join(dir, 'apps', 'web', '.npmrc'), 'minimum-release-age=0\n');
    writeFileSync(join(dir, 'node_modules', 'pkg', '.npmrc'), 'minimum-release-age=0\n');
    writeFileSync(join(dir, '.agents', 'worktrees', 'other', '.npmrc'), 'minimum-release-age=0\n');

    expect(findNpmrcFiles(dir).map((p) => relative(dir, p))).toEqual(['.npmrc', 'apps/web/.npmrc']);
  });
});
