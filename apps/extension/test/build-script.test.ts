// SPDX-License-Identifier: AGPL-3.0-only
// Ensures build.mjs refuses dangerous --out paths (repo root, extension root, source/input dirs, filesystem root)
// before calling rmSync so build inputs and repository files can never be wiped.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(extRoot, '..', '..');
const buildScript = resolve(extRoot, 'scripts', 'build.mjs');

describe('extension build script --out safety guard', () => {
  it('refuses --out . from repo root and leaves existing files intact', () => {
    const result = spawnSync(process.execPath, [buildScript, '--out', '.'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing to write build output into');
    expect(existsSync(resolve(repoRoot, 'package.json'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'manifest.json'))).toBe(true);
  });

  it('refuses --out pointing at the extension root and leaves existing files intact', () => {
    const result = spawnSync(process.execPath, [buildScript, '--out', extRoot], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing to write build output into');
    expect(existsSync(resolve(extRoot, 'package.json'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'src', 'popup.ts'))).toBe(true);
  });
});
