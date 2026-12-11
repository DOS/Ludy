// SPDX-License-Identifier: AGPL-3.0-only
// Builds the app folder Electron runs: src/**/*.ts with their types stripped (no bundler, no transpiler dependency) into
// out/stage/dist/*.js, stamps BUILD_DEFAULT_LUDY_URL (defaulting to https://app.ludy.vn, or --default-ludy-url <url|none>)
// and BUILD_DEFAULT_LUDY_API_URL (defaulting to https://api.ludy.vn for Ludy Cloud, or --default-ludy-api-url <url|none>),
// copies non-TS local UI/preload assets (.cjs, .html, .css) plus out/native/*.exe when built on win32, and writes a
// minimal runtime package.json with zero external dependencies.
//   node scripts/build.mjs [--version X.Y.Z] [--default-ludy-url <https://...|none>] [--default-ludy-api-url <https://...|none>]
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGED_DEFAULT_LUDY_API_URL, PACKAGED_DEFAULT_LUDY_URL, parseLudyUrl } from '../src/config.ts';
import { isMainEntry } from './build-native.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const stage = join(root, 'out', 'stage');
const nativeHelper = join(root, 'out', 'native', 'ludy-wasapi-loopback.exe');
const ASSET_EXTS = new Set(['.cjs', '.html', '.css']);

export function resolveDefaultLudyUrlArg(raw) {
  if (raw === undefined) return PACKAGED_DEFAULT_LUDY_URL;
  if (raw === null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'none') return null;
  const checked = parseLudyUrl(trimmed);
  if (!checked.ok) {
    throw new Error(`Invalid --default-ludy-url "${raw}": ${checked.reason}`);
  }
  return checked.url;
}

export function resolveDefaultLudyApiUrlArg(raw, defaultLudyUrl = PACKAGED_DEFAULT_LUDY_URL) {
  if (raw === undefined) {
    if (defaultLudyUrl === null) return null;
    return defaultLudyUrl === PACKAGED_DEFAULT_LUDY_URL ? PACKAGED_DEFAULT_LUDY_API_URL : defaultLudyUrl;
  }
  if (raw === null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'none') return null;
  const checked = parseLudyUrl(trimmed);
  if (!checked.ok) {
    throw new Error(`Invalid --default-ludy-api-url "${raw}": ${checked.reason}`);
  }
  return checked.url;
}

export function stampDefaultLudyUrl(jsCode, defaultLudyUrl) {
  const re = /^(export const BUILD_DEFAULT_LUDY_URL\s*=\s*)null;$/m;
  if (!re.test(jsCode)) {
    throw new Error('Could not stamp BUILD_DEFAULT_LUDY_URL in dist/config.js');
  }
  return jsCode.replace(re, (_match, prefix) => `${prefix}${JSON.stringify(defaultLudyUrl)};`);
}

export function stampDefaultLudyApiUrl(jsCode, defaultLudyApiUrl) {
  const re = /^(export const BUILD_DEFAULT_LUDY_API_URL\s*=\s*)null;$/m;
  if (!re.test(jsCode)) {
    throw new Error('Could not stamp BUILD_DEFAULT_LUDY_API_URL in dist/config.js');
  }
  return jsCode.replace(re, (_match, prefix) => `${prefix}${JSON.stringify(defaultLudyApiUrl)};`);
}

export function parseBuildArgs(argv = process.argv.slice(2)) {
  let version;
  let defaultLudyUrl;
  let defaultLudyApiUrl;
  let hasDefaultLudyApiUrl = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version') {
      if (version !== undefined) throw new Error('--version specified multiple times');
      const next = argv[++i];
      if (next === undefined || !/^\d+\.\d+\.\d+$/.test(next)) {
        throw new Error('--version must be X.Y.Z');
      }
      version = next;
    } else if (arg === '--default-ludy-url') {
      if (defaultLudyUrl !== undefined) throw new Error('--default-ludy-url specified multiple times');
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --default-ludy-url');
      }
      defaultLudyUrl = resolveDefaultLudyUrlArg(next);
    } else if (arg === '--default-ludy-api-url') {
      if (hasDefaultLudyApiUrl) throw new Error('--default-ludy-api-url specified multiple times');
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --default-ludy-api-url');
      }
      defaultLudyApiUrl = resolveDefaultLudyApiUrlArg(next);
      hasDefaultLudyApiUrl = true;
    } else {
      throw new Error(`Unknown argument for build.mjs: ${arg}`);
    }
  }
  return { version, defaultLudyUrl, ...(hasDefaultLudyApiUrl ? { defaultLudyApiUrl } : {}) };
}

async function walkFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walkFiles(path)));
    else out.push(path);
  }
  return out;
}

export async function build(versionOrOptions) {
  const opts = typeof versionOrOptions === 'string' || versionOrOptions == null ? { version: versionOrOptions ?? undefined } : versionOrOptions;
  const version = opts.version;
  const defaultLudyUrl = opts.defaultLudyUrl === undefined ? PACKAGED_DEFAULT_LUDY_URL : resolveDefaultLudyUrlArg(opts.defaultLudyUrl);
  const macNativeHelper = opts.macNativeHelper ?? null;
  const defaultLudyApiUrl = resolveDefaultLudyApiUrlArg(opts.defaultLudyApiUrl, defaultLudyUrl);
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  await rm(stage, { recursive: true, force: true });
  let stampedConfig = false;
  for (const file of await walkFiles(join(root, 'src'))) {
    const rel = relative(join(root, 'src'), file);
    if (file.endsWith('.ts')) {
      const code = stripTypeScriptTypes(await readFile(file, 'utf8'), { mode: 'strip' });
      // Relative imports name their .ts file in the source; the built file is .js.
      let js = code.replace(/(\bfrom\s+|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g, '$1$2$3.js$2');
      if (rel === 'config.ts') {
        js = stampDefaultLudyUrl(js, defaultLudyUrl);
        js = stampDefaultLudyApiUrl(js, defaultLudyApiUrl);
        stampedConfig = true;
      }
      const target = join(stage, 'dist', rel.replace(/\.ts$/, '.js'));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, js);
    } else if (ASSET_EXTS.has(extname(file))) {
      const target = join(stage, 'dist', rel);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(file, target);
    }
  }
  if (!stampedConfig) {
    throw new Error('Expected src/config.ts to be stamped during build');
  }
  if (existsSync(nativeHelper)) {
    const binDir = join(stage, 'bin');
    await mkdir(binDir, { recursive: true });
    await copyFile(nativeHelper, join(binDir, 'ludy-wasapi-loopback.exe'));
  }
  if (macNativeHelper) {
    if (!existsSync(macNativeHelper)) {
      throw new Error(`Expected macOS native helper at ${macNativeHelper}`);
    }
    const binDir = join(stage, 'bin');
    await mkdir(binDir, { recursive: true });
    const target = join(binDir, 'ludy-coreaudio-tap');
    await copyFile(macNativeHelper, target);
    await chmod(target, 0o755);
  }
  await writeFile(
    join(stage, 'package.json'),
    `${JSON.stringify({ name: 'ludy-desktop', productName: 'Ludy Desktop', version: version ?? pkg.version, description: pkg.description, author: 'Ludy', main: 'dist/main.js', type: 'module', license: pkg.license }, null, 2)}\n`,
  );
  return { stage, version: version ?? pkg.version, defaultLudyUrl, defaultLudyApiUrl };
}

if (isMainEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  const { version, defaultLudyUrl, defaultLudyApiUrl } = parseBuildArgs();
  const done = await build({ version, defaultLudyUrl, defaultLudyApiUrl });
  console.log(
    `built ${done.version} into ${done.stage} (defaultLudyUrl=${done.defaultLudyUrl ?? 'none'}, defaultLudyApiUrl=${done.defaultLudyApiUrl ?? 'none'})`,
  );
}
