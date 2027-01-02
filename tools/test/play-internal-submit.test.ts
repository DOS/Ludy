// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for keyless Google Play Internal Testing submit script and workflow (#14151).
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_PACKAGE_NAME,
  buildPlayRequests,
  downloadAndVerifyAab,
  isAllowedArtifactHost,
  parseAabManifestPackage,
  parseArgs,
  readRedactedPlayError,
  submitAabToPlayInternal,
  validateArtifactUrl,
  validateEasBuildMetadata,
  validateReleaseName,
  validateReleaseStatus,
  validateTrack,
  validateUuid,
  verifyAabBuffer,
} from '../ci/play-internal-submit.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VALID_BUILD_ID = '11111111-2222-3333-4444-555555555555';
const VALID_PROJECT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLenField(fieldNumber: number, payload: Buffer): Buffer {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  return Buffer.concat([tag, encodeVarint(payload.length), payload]);
}

function buildProtoManifest(pkg: string, opts?: { namespaceUri?: string; rootName?: string; duplicatePkg?: boolean }): Buffer {
  const attr = Buffer.concat([
    ...(opts?.namespaceUri ? [encodeLenField(1, Buffer.from(opts.namespaceUri, 'utf8'))] : []),
    encodeLenField(2, Buffer.from('package', 'utf8')),
    encodeLenField(3, Buffer.from(pkg, 'utf8')),
  ]);
  const element = Buffer.concat([
    encodeLenField(3, Buffer.from(opts?.rootName ?? 'manifest', 'utf8')),
    encodeLenField(4, attr),
    ...(opts?.duplicatePkg ? [encodeLenField(4, attr)] : []),
  ]);
  return encodeLenField(1, element);
}

function buildZip(entries: Array<{ name: string; data: Buffer; method?: 0 | 8 }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('play-internal-submit validation guards (#14151)', () => {
  it('validates canonical UUIDs and rejects non-UUID values', () => {
    expect(validateUuid(VALID_BUILD_ID.toUpperCase())).toBe(VALID_BUILD_ID);
    expect(() => validateUuid('')).toThrow(/UUID/);
    expect(() => validateUuid('not-a-uuid')).toThrow(/UUID/);
    expect(() => validateUuid(`${VALID_BUILD_ID}; rm -rf /`)).toThrow(/UUID/);
    expect(() => validateUuid('11111111-2222-3333-4444-55555555555g')).toThrow(/UUID/);
  });

  it('strictly enforces the internal track only', () => {
    expect(validateTrack('internal')).toBe('internal');
    expect(() => validateTrack('alpha')).toThrow(/internal/);
    expect(() => validateTrack('beta')).toThrow(/internal/);
    expect(() => validateTrack('production')).toThrow(/internal/);
    expect(() => validateTrack('')).toThrow(/internal/);
    expect(() => buildPlayRequests({ track: 'production', status: 'draft' })).toThrow(/internal/);
    expect(() => buildPlayRequests({ packageName: 'com.other.app', track: 'internal', status: 'draft' })).toThrow(
      EXPECTED_PACKAGE_NAME,
    );
  });

  it('validates release status and optional release label', () => {
    expect(validateReleaseStatus('draft')).toBe('draft');
    expect(validateReleaseStatus('completed')).toBe('completed');
    expect(() => validateReleaseStatus('inProgress')).toThrow(/draft/);
    expect(validateReleaseName('')).toBeUndefined();
    expect(validateReleaseName('  0.1.0-internal  ')).toBe('0.1.0-internal');
    expect(() => validateReleaseName('x'.repeat(51))).toThrow(/50/);
    expect(() => validateReleaseName('bad\nlabel')).toThrow(/control/);
  });

  it('blocks SSRF via strict HTTPS EAS artifact host allowlist', () => {
    expect(isAllowedArtifactHost('storage.googleapis.com')).toBe(true);
    expect(isAllowedArtifactHost('expo.dev')).toBe(true);
    expect(isAllowedArtifactHost('api.expo.dev')).toBe(true);
    expect(isAllowedArtifactHost('sub.api.expo.dev')).toBe(true);
    expect(isAllowedArtifactHost('.expo.dev')).toBe(false);
    expect(isAllowedArtifactHost('..expo.dev')).toBe(false);
    expect(isAllowedArtifactHost('.api.expo.dev')).toBe(false);
    expect(isAllowedArtifactHost('foo..expo.dev')).toBe(false);
    expect(isAllowedArtifactHost('api.expo.dev.')).toBe(false);
    expect(isAllowedArtifactHost('evil-expo.dev')).toBe(false);
    expect(isAllowedArtifactHost('expo.dev.evil.example')).toBe(false);
    expect(isAllowedArtifactHost('169.254.169.254')).toBe(false);
    expect(isAllowedArtifactHost('127.0.0.1')).toBe(false);
    expect(isAllowedArtifactHost('localhost')).toBe(false);
    expect(isAllowedArtifactHost('storage.googleapis.com.')).toBe(false);

    expect(validateArtifactUrl('https://storage.googleapis.com/eas-artifacts/build.aab?sig=abc').hostname).toBe(
      'storage.googleapis.com',
    );
    expect(() => validateArtifactUrl('http://storage.googleapis.com/build.aab')).toThrow(/https:/);
    expect(() => validateArtifactUrl('https://user:pass@storage.googleapis.com/build.aab')).toThrow(/credentials/);
    expect(() => validateArtifactUrl('https://storage.googleapis.com:8443/build.aab')).toThrow(/port/);
    expect(() => validateArtifactUrl('https://storage.googleapis.com/build.aab#frag')).toThrow(/fragment/);
    expect(() => validateArtifactUrl('https://.expo.dev/build.aab')).toThrow(/allowlist/);
    expect(() => validateArtifactUrl('https://.api.expo.dev/build.aab')).toThrow(/allowlist/);
    expect(() => validateArtifactUrl('https://foo..expo.dev/build.aab')).toThrow(/allowlist/);
    expect(() => validateArtifactUrl('https://169.254.169.254/latest/meta-data/')).toThrow(/allowlist/);
    expect(() => validateArtifactUrl('https://attacker.example/app.aab')).toThrow(/allowlist/);
  });

  it('validates EAS build metadata id, app.id, platform, status, buildProfile, distribution, and artifact host', () => {
    const valid = {
      id: VALID_BUILD_ID,
      platform: 'ANDROID',
      status: 'FINISHED',
      buildProfile: 'production',
      distribution: 'STORE',
      app: { id: VALID_PROJECT_ID },
      artifacts: { buildUrl: 'https://storage.googleapis.com/eas-bucket/ludy.aab' },
      appVersion: '0.1.0',
    };
    const parsed = validateEasBuildMetadata(valid, {
      expectedBuildId: VALID_BUILD_ID,
      expectedProjectId: VALID_PROJECT_ID,
    });
    expect(parsed.buildId).toBe(VALID_BUILD_ID);
    expect(parsed.artifactUrl.hostname).toBe('storage.googleapis.com');

    expect(() =>
      validateEasBuildMetadata({ ...valid, id: VALID_PROJECT_ID }, { expectedBuildId: VALID_BUILD_ID }),
    ).toThrow(/id/);
    expect(() =>
      validateEasBuildMetadata({ ...valid, platform: 'IOS' }, { expectedBuildId: VALID_BUILD_ID }),
    ).toThrow(/ANDROID/);
    expect(() =>
      validateEasBuildMetadata({ ...valid, status: 'IN_PROGRESS' }, { expectedBuildId: VALID_BUILD_ID }),
    ).toThrow(/FINISHED/);
    expect(() =>
      validateEasBuildMetadata(
        { ...valid, app: { id: VALID_BUILD_ID } },
        { expectedBuildId: VALID_BUILD_ID, expectedProjectId: VALID_PROJECT_ID },
      ),
    ).toThrow(/app\.id/);
    expect(() =>
      validateEasBuildMetadata(
        { ...valid, project: { id: VALID_PROJECT_ID }, app: undefined },
        { expectedBuildId: VALID_BUILD_ID, expectedProjectId: VALID_PROJECT_ID },
      ),
    ).toThrow(/app\.id/);
    expect(() =>
      validateEasBuildMetadata({ ...valid, buildProfile: 'preview' }, { expectedBuildId: VALID_BUILD_ID }),
    ).toThrow(/production/);
    expect(() =>
      validateEasBuildMetadata({ ...valid, distribution: 'INTERNAL' }, { expectedBuildId: VALID_BUILD_ID }),
    ).toThrow(/STORE/);
    expect(() =>
      validateEasBuildMetadata(
        { ...valid, artifacts: { buildUrl: 'https://evil.example/ludy.aab' } },
        { expectedBuildId: VALID_BUILD_ID },
      ),
    ).toThrow(/allowlist/);
  });
});

describe('play-internal-submit AAB verification and request construction', () => {
  it('verifies AAB ZIP structure, BundleConfig.pb, and exact AndroidManifest package name', () => {
    const goodManifest = buildProtoManifest(EXPECTED_PACKAGE_NAME);
    expect(parseAabManifestPackage(goodManifest)).toBe(EXPECTED_PACKAGE_NAME);

    const aab = buildZip([
      { name: 'BundleConfig.pb', data: Buffer.from('cfg', 'utf8'), method: 0 },
      { name: 'base/manifest/AndroidManifest.xml', data: goodManifest, method: 8 },
    ]);
    const verified = verifyAabBuffer(aab, { minBytes: 32 });
    expect(verified.packageName).toBe(EXPECTED_PACKAGE_NAME);
    expect(verified.hasBundleConfig).toBe(true);

    const wrongPkgAab = buildZip([
      { name: 'BundleConfig.pb', data: Buffer.from('cfg', 'utf8'), method: 0 },
      { name: 'base/manifest/AndroidManifest.xml', data: buildProtoManifest('vn.ludy.app.evil'), method: 8 },
    ]);
    expect(() => verifyAabBuffer(wrongPkgAab, { minBytes: 32 })).toThrow(/mismatch/);

    const noBundleConfig = buildZip([
      { name: 'base/manifest/AndroidManifest.xml', data: goodManifest, method: 8 },
    ]);
    expect(() => verifyAabBuffer(noBundleConfig, { minBytes: 32 })).toThrow(/BundleConfig\.pb/);

    const dupManifest = buildZip([
      { name: 'BundleConfig.pb', data: Buffer.from('cfg', 'utf8'), method: 0 },
      { name: 'base/manifest/AndroidManifest.xml', data: goodManifest, method: 8 },
      { name: 'base/manifest/AndroidManifest.xml', data: buildProtoManifest('com.other.app'), method: 8 },
    ]);
    expect(() => verifyAabBuffer(dupManifest, { minBytes: 32 })).toThrow(/duplicate/);

    expect(() => verifyAabBuffer(Buffer.from('not a zip file at all'), { minBytes: 4 })).toThrow(/ZIP/);
    expect(() => parseAabManifestPackage(buildProtoManifest(EXPECTED_PACKAGE_NAME, { duplicatePkg: true }))).toThrow(
      /exactly one/,
    );
    expect(() => parseAabManifestPackage(buildProtoManifest(EXPECTED_PACKAGE_NAME, { rootName: 'other' }))).toThrow(
      /manifest/,
    );
  });

  it('builds Google Play v3 internal-track request plan and dry-run CLI args', () => {
    const args = parseArgs([
      '--dry-run',
      '--eas-build-id',
      VALID_BUILD_ID,
      '--track',
      'internal',
      '--status',
      'draft',
      '--release-name',
      'v0.1.0 internal',
    ]);
    expect(args.dryRun).toBe(true);
    expect(args.track).toBe('internal');

    const plan = buildPlayRequests({
      track: args.track,
      status: args.status,
      releaseName: args.releaseName,
      editId: 'edit-123',
      versionCode: '42',
    });
    expect(plan.insertEdit.url).toBe('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/vn.ludy.app/edits');
    expect(plan.uploadBundle.url).toBe(
      'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/vn.ludy.app/edits/edit-123/bundles?uploadType=media',
    );
    expect(plan.updateTrack.url).toBe(
      'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/vn.ludy.app/edits/edit-123/tracks/internal',
    );
    expect(plan.updateTrack.body).toEqual({
      track: 'internal',
      releases: [{ status: 'draft', versionCodes: ['42'], name: 'v0.1.0 internal' }],
    });
    expect(plan.commitEdit.url).toBe(
      'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/vn.ludy.app/edits/edit-123:commit',
    );
  });

  it('executes Play v3 edits sequence and cleans up edit on failure', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/edits') && method === 'POST') {
        return new Response(JSON.stringify({ id: '99' }), { status: 200 });
      }
      if (url.includes('/bundles?uploadType=media')) {
        return new Response(JSON.stringify({ versionCode: 7 }), { status: 200 });
      }
      if (url.includes('/tracks/internal')) {
        return new Response(JSON.stringify({ track: 'internal' }), { status: 200 });
      }
      if (url.endsWith(':commit')) {
        return new Response(JSON.stringify({ id: '99' }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const result = await submitAabToPlayInternal({
      aabBuffer: Buffer.from('fake-aab-bytes'),
      accessToken: 'synthetic-token',
      track: 'internal',
      status: 'draft',
      fetchImpl: okFetch,
    });
    expect(result).toEqual({ editId: '99', versionCode: '7', track: 'internal', status: 'draft' });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'PUT', 'POST']);

    const failCalls: Array<{ url: string; method: string }> = [];
    const failFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      failCalls.push({ url, method });
      if (url.endsWith('/edits') && method === 'POST') {
        return new Response(JSON.stringify({ id: '100' }), { status: 200 });
      }
      if (url.includes('/bundles?uploadType=media')) {
        return new Response('boom', { status: 500 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    await expect(
      submitAabToPlayInternal({
        aabBuffer: Buffer.from('fake-aab-bytes'),
        accessToken: 'synthetic-token',
        track: 'internal',
        status: 'draft',
        fetchImpl: failFetch,
      }),
    ).rejects.toThrow(/upload failed/);
    expect(failCalls.at(-1)).toEqual({
      url: 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/vn.ludy.app/edits/100',
      method: 'DELETE',
    });

    // Duplicate versionCode error surfaces redacted status/message while still deleting edit.
    const dupVersionCalls: Array<{ url: string; method: string }> = [];
    const dupVersionFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      dupVersionCalls.push({ url, method });
      if (url.endsWith('/edits') && method === 'POST') {
        return new Response(JSON.stringify({ id: '101' }), { status: 200 });
      }
      if (url.includes('/bundles?uploadType=media')) {
        return new Response(
          JSON.stringify({
            error: {
              status: 'PERMISSION_DENIED',
              message:
                'Version code 42 has already been used by sa@example.com with token super-secret-tok',
            },
          }),
          { status: 403, headers: { 'content-type': 'application/json; charset=UTF-8' } },
        );
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    await expect(
      submitAabToPlayInternal({
        aabBuffer: Buffer.from('fake-aab-bytes'),
        accessToken: 'super-secret-tok',
        track: 'internal',
        status: 'draft',
        fetchImpl: dupVersionFetch,
      }),
    ).rejects.toThrow(
      'Google Play edits.bundles.upload failed with HTTP 403 (PERMISSION_DENIED: Version code 42 has already been used by [REDACTED_EMAIL] with token [REDACTED])',
    );
    expect(dupVersionCalls.at(-1)).toEqual({
      url: 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/vn.ludy.app/edits/101',
      method: 'DELETE',
    });
  });

  it('redacts Play API error payloads and cancels unconsumed or oversized error response bodies', async () => {
    const redacted = await readRedactedPlayError(
      new Response(
        JSON.stringify({
          error: {
            status: 'INVALID_ARGUMENT',
            message:
              'Bad\nrequest Bearer abc.def ya29.tok123 eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.sig https://evil.example/x?a=1 projects/12345/locations/global/workloadIdentityPools/p/providers/q user@example.com exact-secret',
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
      'exact-secret',
    );
    expect(redacted).toBe(
      ' (INVALID_ARGUMENT: Bad request Bearer [REDACTED] [REDACTED] [REDACTED] [REDACTED_URL] projects/[REDACTED] [REDACTED_EMAIL] [REDACTED])',
    );

    const projectProse = await readRedactedPlayError(
      new Response(
        JSON.stringify({
          error: {
            status: 'PERMISSION_DENIED',
            message: 'Android Publisher API has not been used in project 123456789012 before or it is disabled.',
          },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(projectProse).toBe(
      ' (PERMISSION_DENIED: Android Publisher API has not been used in project [REDACTED] before or it is disabled.)',
    );

    const invalidStatus = await readRedactedPlayError(
      new Response(
        JSON.stringify({ error: { status: 'bad-status', message: 'A'.repeat(250) } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(invalidStatus).toBe(` (${'A'.repeat(200)}...)`);

    const rawText = await readRedactedPlayError(
      new Response('sensitive raw stack trace', { status: 500, headers: { 'content-type': 'text/plain' } }),
    );
    expect(rawText).toBe('');

    let htmlCancelled = false;
    const htmlRes = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<html>error</html>'));
        },
        cancel() {
          htmlCancelled = true;
        },
      }),
      { status: 502, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
    expect(await readRedactedPlayError(htmlRes)).toBe('');
    expect(htmlCancelled).toBe(true);

    let oversizedHeaderCancelled = false;
    const oversizedHeaderRes = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
        },
        cancel() {
          oversizedHeaderCancelled = true;
        },
      }),
      { status: 500, headers: { 'content-type': 'application/json', 'content-length': '65536' } },
    );
    expect(await readRedactedPlayError(oversizedHeaderRes)).toBe('');
    expect(oversizedHeaderCancelled).toBe(true);

    let streamOverflowCancelled = false;
    const streamOverflowRes = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(10 * 1024));
          controller.enqueue(new Uint8Array(10 * 1024));
          // Keep stream open so reader.cancel() triggers the source cancel callback.
        },
        cancel() {
          streamOverflowCancelled = true;
        },
      }),
      { status: 500, headers: { 'content-type': 'application/json' } },
    );
    expect(await readRedactedPlayError(streamOverflowRes)).toBe('');
    expect(streamOverflowCancelled).toBe(true);
  });

  it('downloads via allowlisted redirects, redacts query strings, blocks SSRF redirects, and cleans up on size overflow', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ludy-play-aab-'));
    const outPath = join(dir, 'app.aab');
    try {
      const aab = buildZip([
        { name: 'BundleConfig.pb', data: Buffer.from('cfg', 'utf8'), method: 0 },
        { name: 'base/manifest/AndroidManifest.xml', data: buildProtoManifest(EXPECTED_PACKAGE_NAME), method: 8 },
      ]);

      let call = 0;
      const redirectOkFetch = (async () => {
        call += 1;
        if (call === 1) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://storage.googleapis.com/eas-artifacts/app.aab?X-Goog-Signature=secret' },
          });
        }
        return new Response(new Uint8Array(aab.buffer, aab.byteOffset, aab.byteLength), {
          status: 200,
          headers: { 'content-length': String(aab.length) },
        });
      }) as typeof fetch;

      const downloaded = await downloadAndVerifyAab('https://api.expo.dev/v2/artifacts/1', outPath, {
        fetchImpl: redirectOkFetch,
        minBytes: 32,
      });
      expect(downloaded.packageName).toBe(EXPECTED_PACKAGE_NAME);
      expect(downloaded.finalUrlRedacted).toBe('https://storage.googleapis.com/eas-artifacts/app.aab');

      const ssrfRedirectFetch = (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        })) as typeof fetch;
      await expect(
        downloadAndVerifyAab('https://api.expo.dev/v2/artifacts/2', outPath, {
          fetchImpl: ssrfRedirectFetch,
          minBytes: 32,
        }),
      ).rejects.toThrow(/https:/);

      const loopRedirectFetch = (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://expo.dev/loop' },
        })) as typeof fetch;
      await expect(
        downloadAndVerifyAab('https://expo.dev/start', outPath, {
          fetchImpl: loopRedirectFetch,
          minBytes: 32,
        }),
      ).rejects.toThrow(/3 redirects/);

      const overflowPath = join(dir, 'overflow.aab');
      const overflowFetch = (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(64));
              controller.enqueue(new Uint8Array(64));
              controller.close();
            },
          }),
          { status: 200 },
        )) as typeof fetch;
      await expect(
        downloadAndVerifyAab('https://storage.googleapis.com/eas-artifacts/big.aab', overflowPath, {
          fetchImpl: overflowFetch,
          maxBytes: 100,
          minBytes: 32,
        }),
      ).rejects.toThrow(/max allowed size/);
      expect(existsSync(overflowPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates eas-cli from id-token: write and locks mobile-play-internal-submit.yml to keyless WIF, main-only, internal-only, and SHA-pinned actions', () => {
    const workflow = readFileSync(`${ROOT}.github/workflows/mobile-play-internal-submit.yml`, 'utf8').replaceAll('\r\n', '\n');
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(workflow).not.toMatch(/^\s*(?:push|pull_request|pull_request_target|schedule)\s*:/m);
    expect(workflow).toContain("REF\" != 'refs/heads/main'");
    expect(workflow).toContain('environment: mobile-release');
    expect(workflow).toContain('secrets.GCP_WORKLOAD_IDENTITY_PROVIDER');
    expect(workflow).toContain('secrets.GCP_PLAY_SERVICE_ACCOUNT');
    expect(workflow).toContain('create_credentials_file: false');
    expect(workflow).toContain('export_environment_variables: false');
    expect(workflow).toContain('--track internal');
    expect(workflow).not.toContain('--non-interactive');
    expect(workflow).not.toContain('service_account_key');

    // `fetch-aab` runs eas-cli without OIDC permissions; `submit` runs with id-token: write and zero npm/eas-cli;
    // `cleanup-artifact` deletes the short-lived AAB artifact with actions: write isolated from OIDC.
    const fetchStart = workflow.indexOf('\n  fetch-aab:\n');
    const submitStart = workflow.indexOf('\n  submit:\n');
    const cleanupStart = workflow.indexOf('\n  cleanup-artifact:\n');
    expect(fetchStart).toBeGreaterThan(-1);
    expect(submitStart).toBeGreaterThan(fetchStart);
    expect(cleanupStart).toBeGreaterThan(submitStart);
    const fetchJob = workflow.slice(fetchStart, submitStart);
    const submitJob = workflow.slice(submitStart, cleanupStart);
    const cleanupJob = workflow.slice(cleanupStart);
    expect(fetchJob).not.toContain('id-token: write');
    expect(fetchJob).toContain('working-directory: apps/mobile');
    expect(fetchJob).toContain('EXPO_PUBLIC_EAS_PROJECT_ID');
    expect(submitJob).toContain('id-token: write');
    expect(submitJob).not.toContain('actions: write');
    expect(submitJob).toContain('export_environment_variables: false');
    expect(submitJob).toContain("inputs.dry_run != true");
    expect(submitJob).not.toMatch(/\b(?:npx|npm|pnpm|eas-cli)\b/);
    expect(submitJob).toContain('sha256sum');
    expect(cleanupJob).toContain('needs: [fetch-aab, submit]');
    expect(cleanupJob).toContain('always()');
    expect(cleanupJob).toContain("needs.fetch-aab.result != 'skipped'");
    expect(cleanupJob).toContain("inputs.dry_run != true");
    expect(cleanupJob).toContain("github.event_name == 'workflow_dispatch'");
    expect(cleanupJob).toContain("github.ref == 'refs/heads/main'");
    expect(cleanupJob).toContain('actions: write');
    expect(cleanupJob).not.toContain('id-token: write');
    expect(cleanupJob).not.toContain('environment:');
    expect(cleanupJob).toContain('verified-play-internal-aab');
    expect(cleanupJob).toContain('actions/github-script@');

    const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThanOrEqual(9);
    for (const ref of uses) {
      expect(ref, `action must be pinned to 40-char SHA: ${ref}`).toMatch(/@[0-9a-f]{40}$/);
    }

    const checkoutMatches = workflow.match(/actions\/checkout@/g) ?? [];
    const persistFalseMatches = workflow.match(/persist-credentials:\s*false/g) ?? [];
    expect(checkoutMatches.length).toBe(3);
    expect(persistFalseMatches.length).toBe(checkoutMatches.length);

    // Ensure no `${{ ... }}` expression is interpolated directly inside any `run:` block.
    const lines = workflow.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i] ?? '');
      if (!m) continue;
      const baseIndent = (m[1]?.length ?? 0) + ((lines[i] ?? '').trimStart().startsWith('- ') ? 2 : 0);
      const header = (m[2] ?? '').trim();
      if (header !== '' && !/^[|>][+-]?$/.test(header)) {
        expect(header, `inline run: must not interpolate \${{ }} at line ${i + 1}`).not.toContain('${{');
        continue;
      }
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j] ?? '';
        if (line.trim() === '') continue;
        const indent = /^\s*/.exec(line)?.[0]?.length ?? 0;
        if (indent <= baseIndent) break;
        expect(line, `run: block must not interpolate \${{ }} at line ${j + 1}`).not.toContain('${{');
      }
    }
  });
});
