// SPDX-License-Identifier: AGPL-3.0-only
// Ensures build.mjs refuses dangerous --out paths (repo root, extension root, source/input dirs, symlinks,
// filesystem root) before calling rmSync, and stamps $ replacement sequences literally into ludy-address.js.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(extRoot, '..', '..');
const buildScript = resolve(extRoot, 'scripts', 'build.mjs');

// build.mjs is a Node script: it needs stripTypeScriptTypes of node:module, which Bun (the nightly canary, #2872) lacks.
const describeOnNode = describe.skipIf(Boolean(process.versions.bun));

function runBuild(args: string[], cwd = repoRoot) {
  return spawnSync(process.execPath, [buildScript, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

describeOnNode('extension build script --out safety guard', () => {
  it('refuses --out . from repo root and leaves existing files intact', () => {
    const result = runBuild(['--out', '.']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing to write build output into');
    expect(existsSync(resolve(repoRoot, 'package.json'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'manifest.json'))).toBe(true);
  });

  it('refuses --out pointing at the extension root and leaves existing files intact', () => {
    const result = runBuild(['--out', extRoot]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing to write build output into');
    expect(existsSync(resolve(extRoot, 'package.json'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'src', 'popup.ts'))).toBe(true);
  });

  it('refuses --out targeting _locales, manifest/package files, or nested inside _locales, src, icons, or scripts', () => {
    const dangerousTargets = [
      resolve(extRoot, '_locales'),
      resolve(extRoot, '_locales', 'en'),
      resolve(extRoot, 'src', 'nested'),
      resolve(extRoot, 'src', '..nested'),
      resolve(extRoot, 'icons', 'nested'),
      resolve(extRoot, 'scripts'),
      resolve(extRoot, 'scripts', 'nested'),
      resolve(extRoot, 'manifest.json'),
      resolve(extRoot, 'package.json'),
    ];
    for (const target of dangerousTargets) {
      const result = runBuild(['--out', target]);
      expect({ target, refused: result.status !== 0 }).toEqual({ target, refused: true });
      expect(result.stderr).toContain('Refusing to write build output into');
    }
    expect(existsSync(resolve(extRoot, '_locales', 'en', 'messages.json'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'src', 'popup.ts'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'icons', 'icon-16.png'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'scripts', 'build.mjs'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'manifest.json'))).toBe(true);
    expect(existsSync(resolve(extRoot, 'package.json'))).toBe(true);
  });

  it('refuses case-mismatched --out paths on case-insensitive filesystems (macOS APFS / Windows)', () => {
    // Only run the uppercase SRC probe when the underlying filesystem resolves SRC to the existing src directory.
    if (!existsSync(resolve(extRoot, 'SRC'))) return;
    for (const target of [resolve(extRoot, 'SRC'), resolve(extRoot, 'SRC', 'nested')]) {
      const result = runBuild(['--out', target]);
      expect({ target, refused: result.status !== 0 }).toEqual({ target, refused: true });
      expect(result.stderr).toContain('Refusing to write build output into');
    }
    expect(existsSync(resolve(extRoot, 'src', 'popup.ts'))).toBe(true);
  });

  it('refuses symlink --out paths pointing into protected targets or non-existent descendants inside them', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ludy-ext-guard-sym-'));
    try {
      const linkToSrc = join(tempDir, 'src-link');
      const linkToLocales = join(tempDir, 'locales-link');
      symlinkSync(resolve(extRoot, 'src'), linkToSrc, 'dir');
      symlinkSync(resolve(extRoot, '_locales'), linkToLocales, 'dir');

      const directLocales = runBuild(['--out', linkToLocales]);
      expect(directLocales.status).not.toBe(0);
      expect(directLocales.stderr).toContain('Refusing to write build output into');

      const nestedUnderSrc = runBuild(['--out', join(linkToSrc, 'new-dist')]);
      expect(nestedUnderSrc.status).not.toBe(0);
      expect(nestedUnderSrc.stderr).toContain('Refusing to write build output into');
      expect(existsSync(resolve(extRoot, 'src', 'new-dist'))).toBe(false);
      expect(existsSync(resolve(extRoot, 'src', 'popup.ts'))).toBe(true);
      expect(existsSync(resolve(extRoot, '_locales', 'en', 'messages.json'))).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('allows valid --out under the extension root outside protected input subtrees', () => {
    const tempDist = mkdtempSync(join(extRoot, 'dist-guard-check-'));
    try {
      const result = runBuild(['--out', tempDist]);
      expect(result.status).toBe(0);
      expect(existsSync(join(tempDist, 'manifest.json'))).toBe(true);
      expect(existsSync(join(tempDist, 'ludy-address.js'))).toBe(true);
    } finally {
      rmSync(tempDist, { recursive: true, force: true });
    }
  });
});

describeOnNode('extension build script stampAddresses', () => {
  it('preserves $ replacement patterns in --app-origin and --api-origin hostnames literally', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ludy-ext-stamp-'));
    const outDir = join(tempDir, 'dist');
    const appOrigin = "https://app$'.example.com";
    const apiOrigin = 'https://api$&$1$$$`.example.com';
    try {
      const result = runBuild(['--app-origin', appOrigin, '--api-origin', apiOrigin, '--out', outDir]);
      expect(result.status).toBe(0);

      const addressJs = readFileSync(join(outDir, 'ludy-address.js'), 'utf8');
      expect(addressJs).toContain(`export const DEFAULT_APP_ADDRESS = ${JSON.stringify(appOrigin)};`);
      expect(addressJs).toContain(`export const DEFAULT_API_ADDRESS = ${JSON.stringify(apiOrigin)};`);
      // Ensure the surrounding module code was not duplicated or corrupted by $' / $& / $1 expansion.
      expect(addressJs.match(/export const DEFAULT_APP_ADDRESS =/g)).toHaveLength(1);
      expect(addressJs.match(/export const DEFAULT_API_ADDRESS =/g)).toHaveLength(1);
      expect(addressJs).toContain('export function parseAddress(');

      const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as {
        host_permissions: string[];
        web_accessible_resources: Array<{ matches: string[] }>;
      };
      expect(manifest.host_permissions).toEqual([`${apiOrigin}/*`]);
      expect(manifest.web_accessible_resources[0]?.matches).toEqual([`${appOrigin}/*`]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
