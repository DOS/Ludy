// SPDX-License-Identifier: AGPL-3.0-only
// The macOS build (issue #4885): packs Ludy Desktop for darwin-arm64 and darwin-x64 with @electron/packager,
// optionally signs with Developer ID Application + Hardened Runtime + minimal entitlements + Apple timestamp,
// notarizes and staples both the .app (inside .zip for Squirrel.Mac) and .dmg, verifies Gatekeeper acceptance,
// and emits release-manifest.json and SHA256SUMS.txt. Runs on macOS only.
//   node scripts/package-mac.mjs [--version X.Y.Z] [--arch arm64|x64|all] [--skip-native] [--sign]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import {
  APPLE_BUNDLE_ID,
  MAC_APP_BUNDLE_NAME,
  verifyMacAppBundle,
  verifyMacDmgPackage,
  verifyMacSignedPackage,
} from '../src/codesign.ts';
import { build, resolveDefaultLudyApiUrlArg, resolveDefaultLudyUrlArg } from './build.mjs';
import { isMainEntry } from './build-native.mjs';
import { buildNativeMac, macNativeOutputPath, verifyMachOBinary } from './build-native-mac.mjs';
import { buildDesktopFusesAfterExtract, verifyDesktopFuses } from './fuses.mjs';
import {
  APPLE_HELPER_BUNDLE_ID,
  buildMacExtendInfo,
  buildMacPackagerOsxSign,
  buildNotaryLogArgs,
  buildNotarySubmitArgs,
  createMacReleaseArtifacts,
  parseNotaryToolSubmitResult,
  resolveMacSigningConfig,
  SUPPORTED_MAC_ARCHES,
  withEphemeralMacKeychain,
} from './macos-signing.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

export function parseMacPackageArgs(argv = process.argv.slice(2)) {
  let version;
  let archArg;
  let sign = false;
  let skipNative = false;
  let defaultLudyUrl;
  let hasDefaultLudyUrl = false;
  let defaultLudyApiUrl;
  let hasDefaultLudyApiUrl = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--sign') {
      sign = true;
    } else if (arg === '--skip-native') {
      skipNative = true;
    } else if (arg === '--version') {
      if (version !== undefined) throw new Error('--version specified multiple times');
      const next = argv[++i];
      if (next === undefined || !/^\d+\.\d+\.\d+$/.test(next)) {
        throw new Error('--version must be X.Y.Z');
      }
      version = next;
    } else if (arg === '--arch') {
      if (archArg !== undefined) throw new Error('--arch specified multiple times');
      const next = argv[++i];
      if (next !== 'arm64' && next !== 'x64' && next !== 'all') {
        throw new Error('--arch must be arm64, x64, or all');
      }
      archArg = next;
    } else if (arg === '--default-ludy-url') {
      if (hasDefaultLudyUrl) throw new Error('--default-ludy-url specified multiple times');
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --default-ludy-url');
      }
      defaultLudyUrl = resolveDefaultLudyUrlArg(next);
      hasDefaultLudyUrl = true;
    } else if (arg === '--default-ludy-api-url') {
      if (hasDefaultLudyApiUrl) throw new Error('--default-ludy-api-url specified multiple times');
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Missing value for --default-ludy-api-url');
      }
      defaultLudyApiUrl = resolveDefaultLudyApiUrlArg(next);
      hasDefaultLudyApiUrl = true;
    } else {
      throw new Error(`Unknown argument for package-mac.mjs: ${arg}`);
    }
  }
  const arches = archArg === undefined || archArg === 'all' ? [...SUPPORTED_MAC_ARCHES] : [archArg];
  return {
    version,
    arches,
    sign,
    ...(skipNative ? { skipNative: true } : {}),
    ...(hasDefaultLudyUrl ? { defaultLudyUrl } : {}),
    ...(hasDefaultLudyApiUrl ? { defaultLudyApiUrl } : {}),
  };
}

function runCommand(file, args, options = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
}

function createZipFromApp(appPath, zipPath) {
  rmSync(zipPath, { force: true });
  runCommand('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', MAC_APP_BUNDLE_NAME, zipPath], {
    cwd: dirname(appPath),
  });
}

function buildMacIcnsFromPng(pngPath, stagingParent) {
  if (!existsSync(pngPath)) return null;
  const workDir = mkdtempSync(join(stagingParent, 'icns-stage-'));
  try {
    const iconsetDir = join(workDir, 'LudyDesktop.iconset');
    mkdirSync(iconsetDir, { recursive: true });
    const at = '@';
    for (const base of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const px = base * scale;
        const suffix = scale === 2 ? `${at}2x` : '';
        const name = `icon_${base}x${base}${suffix}.png`;
        runCommand('sips', ['-z', String(px), String(px), pngPath, '--out', join(iconsetDir, name)]);
      }
    }
    const icnsPath = join(workDir, 'LudyDesktop.icns');
    runCommand('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath]);
    return { icnsPath, workDir };
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

function createDmgFromApp(appPath, dmgPath, stagingParent) {
  const stageDir = mkdtempSync(join(stagingParent, 'dmg-stage-'));
  try {
    const stagedApp = join(stageDir, MAC_APP_BUNDLE_NAME);
    runCommand('ditto', [appPath, stagedApp]);
    symlinkSync('/Applications', join(stageDir, 'Applications'));
    rmSync(dmgPath, { force: true });
    runCommand('hdiutil', ['create', '-volname', 'Ludy Desktop', '-srcfolder', stageDir, '-ov', '-format', 'UDZO', dmgPath]);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function notarizeAndWait({ targetPath, signing, notaryKeychainPath, notaryProfile }) {
  const submitArgs = buildNotarySubmitArgs({ targetPath, signing, notaryKeychainPath, notaryProfile });
  const res = spawnSync('xcrun', submitArgs, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const rawOut = (res.stdout || '').trim();
  const rawErr = (res.stderr || '').trim();
  let parsed = null;
  if (rawOut) {
    try {
      parsed = parseNotaryToolSubmitResult(rawOut);
    } catch {
      parsed = null;
    }
  }

  if (res.status === 0 && parsed?.status === 'Accepted') {
    return parsed;
  }

  let logDetail = '';
  if (parsed?.id) {
    const logRes = spawnSync('xcrun', buildNotaryLogArgs({ submissionId: parsed.id, signing, notaryKeychainPath, notaryProfile }), {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const combinedLog = (logRes.stdout || logRes.stderr || '').trim();
    if (combinedLog) logDetail = `\nNotary log (${parsed.id}): ${combinedLog.slice(0, 4000)}`;
  }
  const detail = rawErr || rawOut || `exit ${String(res.status)}`;
  throw new Error(`Apple notarization failed for ${targetPath}: ${detail}${logDetail}`);
}

function stapleAndValidate(targetPath) {
  runCommand('xcrun', ['stapler', 'staple', targetPath]);
  runCommand('xcrun', ['stapler', 'validate', targetPath]);
}

async function verifySignedDmg(dmgPath, expectedTeamId) {
  runCommand('xcrun', ['stapler', 'validate', dmgPath]);
  await verifyMacDmgPackage(dmgPath, expectedTeamId);
}

if (isMainEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  const { version, arches, sign, skipNative, defaultLudyUrl, defaultLudyApiUrl } = parseMacPackageArgs();
  if (process.platform !== 'darwin') {
    console.error('package-mac.mjs builds macOS .dmg and .zip artifacts and runs on macOS only.');
    process.exit(1);
  }

  // Fail closed immediately when --sign is requested without complete Apple credentials.
  const signing = resolveMacSigningConfig({ sign });
  const helperByArch = {};
  if (skipNative) {
    for (const arch of arches) {
      const prebuilt = macNativeOutputPath(arch);
      verifyMachOBinary(prebuilt, arch);
      helperByArch[arch] = prebuilt;
    }
  } else {
    const builtNative = await buildNativeMac({ arches, requireDarwin: true });
    Object.assign(helperByArch, builtNative.outputs);
  }
  const req = createRequire(import.meta.url);
  const electronVersion = req('electron/package.json').version;

  const outRoot = join(root, 'out');
  const packedRoot = join(outRoot, 'pkg-mac');
  const macOutRoot = join(outRoot, 'mac');
  await rm(packedRoot, { recursive: true, force: true });
  await rm(macOutRoot, { recursive: true, force: true });
  await mkdir(macOutRoot, { recursive: true });

  const brandIconPng = join(root, '..', 'web', 'public', 'brand', 'ludy-icon-512.png');
  const generatedIcon = buildMacIcnsFromPng(brandIconPng, outRoot);

  const packageAll = async (ctx) => {
    // Strip raw credential passwords from process.env before spawning Electron Packager / codesign / hdiutil.
    delete process.env.APPLE_CERT_P12_PASSWORD;
    delete process.env.APPLE_APP_SPECIFIC_PASSWORD;

    const osxSign = signing.enabled
      ? buildMacPackagerOsxSign({ identity: ctx.identity, keychainPath: ctx.keychainPath })
      : undefined;

    for (const arch of arches) {
      const built = await build({
        version,
        ...(defaultLudyUrl !== undefined ? { defaultLudyUrl } : {}),
        ...(defaultLudyApiUrl !== undefined ? { defaultLudyApiUrl } : {}),
        macNativeHelper: helperByArch[arch],
      });
      const [appDirectory] = await packager({
        dir: built.stage,
        out: join(packedRoot, arch),
        name: 'Ludy Desktop',
        executableName: 'Ludy Desktop',
        platform: 'darwin',
        arch,
        electronVersion,
        asar: { unpackDir: 'bin' },
        afterExtract: buildDesktopFusesAfterExtract(),
        overwrite: true,
        appBundleId: APPLE_BUNDLE_ID,
        helperBundleId: APPLE_HELPER_BUNDLE_ID,
        appCategoryType: 'public.app-category.productivity',
        appVersion: built.version,
        buildVersion: built.version,
        appCopyright: 'AGPL-3.0-only',
        darwinDarkModeSupport: true,
        extendInfo: buildMacExtendInfo(),
        ...(generatedIcon ? { icon: generatedIcon.icnsPath } : {}),
        ...(osxSign ? { osxSign } : {}),
      });

      const appPath = join(appDirectory, MAC_APP_BUNDLE_NAME);
      if (!existsSync(appPath)) {
        throw new Error(`Expected packed macOS app at ${appPath}`);
      }
      await verifyDesktopFuses(appPath);
      const packedHelperPath = join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
      verifyMachOBinary(packedHelperPath, arch);
      if ((statSync(packedHelperPath).mode & 0o111) === 0) {
        throw new Error(`Expected executable bit on packed macOS helper at ${packedHelperPath}`);
      }

      const archDir = join(macOutRoot, `darwin-${arch}`);
      mkdirSync(archDir, { recursive: true });
      const dmgPath = join(archDir, `LudyDesktop-${built.version}-darwin-${arch}.dmg`);
      const zipPath = join(archDir, `LudyDesktop-${built.version}-darwin-${arch}.zip`);

      if (signing.enabled) {
        await verifyMacAppBundle(appPath, {
          expectedTeamId: signing.teamId,
          expectedVersion: built.version,
          expectedArch: arch,
          requireGatekeeper: false,
        });
        runCommand('codesign', ['--verify', '--strict', '--verbose=2', packedHelperPath]);

        const tempAppZip = join(archDir, `.notarize-${arch}.zip`);
        try {
          createZipFromApp(appPath, tempAppZip);
          notarizeAndWait({
            targetPath: tempAppZip,
            signing,
            notaryKeychainPath: ctx.notaryKeychainPath ?? null,
            notaryProfile: ctx.notaryProfile,
          });
        } finally {
          rmSync(tempAppZip, { force: true });
        }

        stapleAndValidate(appPath);
        createZipFromApp(appPath, zipPath);

        createDmgFromApp(appPath, dmgPath, outRoot);
        const dmgSignArgs = ['--force', '--sign', ctx.identity, '--timestamp'];
        if (ctx.keychainPath) dmgSignArgs.push('--keychain', ctx.keychainPath);
        dmgSignArgs.push(dmgPath);
        runCommand('codesign', dmgSignArgs);

        notarizeAndWait({
          targetPath: dmgPath,
          signing,
          notaryKeychainPath: ctx.notaryKeychainPath ?? null,
          notaryProfile: ctx.notaryProfile,
        });
        stapleAndValidate(dmgPath);

        await verifyMacAppBundle(appPath, {
          expectedTeamId: signing.teamId,
          expectedVersion: built.version,
          expectedArch: arch,
          requireGatekeeper: true,
        });
        await verifySignedDmg(dmgPath, signing.teamId);
        await verifyMacSignedPackage(zipPath, signing.teamId, {
          expectedVersion: built.version,
          expectedArch: arch,
        });
      } else {
        createZipFromApp(appPath, zipPath);
        createDmgFromApp(appPath, dmgPath, outRoot);
      }

      createMacReleaseArtifacts({
        archDir,
        arch,
        version: built.version,
        signed: signing.enabled,
        teamId: signing.enabled ? signing.teamId : null,
        bundleId: APPLE_BUNDLE_ID,
        hardenedRuntime: signing.enabled,
        notarized: signing.enabled,
      });
      console.log(`${signing.enabled ? 'signed+notarized' : 'unsigned'} macOS (${arch}) build ${built.version}: ${archDir}`);
    }
  };

  try {
    if (signing.enabled) {
      await withEphemeralMacKeychain({ signing, run: packageAll });
    } else {
      await packageAll({ identity: null, keychainPath: null, notaryKeychainPath: null, notaryProfile: null });
    }
  } finally {
    if (generatedIcon) rmSync(generatedIcon.workDir, { recursive: true, force: true });
  }
}
