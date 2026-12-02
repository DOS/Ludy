// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant (#5977): ludy_kernel.calendar_connection.url_hash is classified as sensitive in kernelManifest
// and hashed in PERSONAL_DATA_COLUMNS, and calendar/connectCaldav computes an org-scoped keyed HMAC-SHA256
// (never unsalted SHA-256), producing distinct hashes across orgs, supporting key rotation, and handling valid
// Unicode URLs whose percent-encoded form exceeds 4096 bytes.
// Self-contained under test/invariant/: imports only the app source and workspace packages.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { CalDavAdapter } from '@ludy/channel';
import { PERSONAL_DATA_COLUMNS, kernelManifest } from '@ludy/kernel';
import { CredentialVault, keyedHash, parseVaultKey, sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';

const ORG_A = '01900000-0000-7000-8000-000000000011';
const ORG_B = '01900000-0000-7000-8000-000000000012';
const USER_ID = '01900000-0000-7000-8000-000000000020';
const CONNECTION_ID = '01900000-0000-7000-8000-000000000030';

describe('CalDAV url_hash classification and org-scoped keyed HMAC invariant (#5977)', () => {
  it('classifies ludy_kernel.calendar_connection.url_hash as sensitive in manifest and hashed in personal-data registry', () => {
    expect(kernelManifest.tables.ludy_kernel.calendar_connection.url_hash).toBe('sensitive');
    expect(PERSONAL_DATA_COLUMNS['ludy_kernel.calendar_connection.url_hash']).toMatchObject({
      kind: 'other',
      handling: 'hashed',
    });
  });

  it('keys CalDAV urlHash per org, accepts rotated keys and legacy SHA-256 in urlHashMatches, and hashes long Unicode URLs', async () => {
    const oldKey = parseVaultKey(randomBytes(32).toString('base64'));
    const newKey = parseVaultKey(randomBytes(32).toString('base64'));
    const vault = new CredentialVault([newKey, oldKey]);
    const caldavAdapter = new CalDavAdapter(
      async () =>
        new Response(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VFREEBUSY', 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n'), {
          status: 200,
          headers: { 'content-type': 'text/calendar' },
        }),
    );

    const makeApp = (orgId: string, slug: string) => {
      const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
      const fakeDb = {
        getExecutor: () => ({
          transformQuery: (node: unknown) => node,
          compileQuery: () => ({ query: {}, sql: '', parameters: [] }),
          executeQuery: async () => ({ rows: [{ org_id: orgId, slug, name: slug, role: 'member' }] }),
        }),
      };
      const runtime = {
        installed: () => true,
        modules: () => ['kernel'],
        forUser: async <T>(_actor: unknown, fn: (db: never) => Promise<T>) => fn(fakeDb as never),
        execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
          calls.push({ name, input });
          return { connectionId: CONNECTION_ID, reconnected: false };
        }),
      } as unknown as Runtime;
      const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
      const app = createHttpApp({
        config,
        runtime,
        store: {} as BlobStore,
        authenticate: async () => ({ userId: USER_ID, email: 'member@example.com', name: 'Member', aal: 'aal1', sessionId: 'sess-1', mfaAt: null }),
        pool: {} as pg.Pool,
        aiEnabled: false,
        channels: {
          broker: vault,
          sandbox: false,
          publicUrl: 'https://app.example.test',
          calendars: { caldav: caldavAdapter },
        },
      });
      return { app, calls };
    };

    const serverUrl = 'https://cal.example.test/dav/calendars/lan/personal/';
    const unsalted = sha256Hex(serverUrl);
    const [newRoot, oldRoot] = vault.deriveKeys('crove.keyed-hash.root.v1');
    const expectedNewA = keyedHash(newRoot!.key, ORG_A, 'calendar_connection.url', unsalted);
    const expectedOldA = keyedHash(oldRoot!.key, ORG_A, 'calendar_connection.url', unsalted);
    const expectedNewB = keyedHash(newRoot!.key, ORG_B, 'calendar_connection.url', unsalted);
    newRoot!.key.fill(0);
    oldRoot!.key.fill(0);

    const appA = makeApp(ORG_A, 'org-a');
    const resA = await appA.app.request('/api/rpc/calendar/connectCaldav', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'x-ludy-org': 'org-a', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { serverUrl, username: 'lan', password: 'app-password-1' } }),
    });
    expect(resA.status).toBe(200);
    const connectA = appA.calls.find((c) => c.name === 'kernel.calendar.connect');
    expect(connectA?.input.urlHash).toBe(expectedNewA);
    expect(connectA?.input.urlHash).not.toBe(unsalted);
    expect(connectA?.input.urlHashMatches).toEqual([expectedNewA, expectedOldA, unsalted]);

    const appB = makeApp(ORG_B, 'org-b');
    const resB = await appB.app.request('/api/rpc/calendar/connectCaldav', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'x-ludy-org': 'org-b', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { serverUrl, username: 'lan', password: 'app-password-1' } }),
    });
    expect(resB.status).toBe(200);
    const connectB = appB.calls.find((c) => c.name === 'kernel.calendar.connect');
    expect(connectB?.input.urlHash).toBe(expectedNewB);
    expect(connectB?.input.urlHash).not.toBe(expectedNewA);

    // Unicode URL <= 500 chars whose percent-encoded normalized form exceeds 4096 bytes (#5977).
    const longUnicodeUrl = `https://cal.example.test/${'ấ'.repeat(460)}/`;
    expect(longUnicodeUrl.length).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(new URL(longUnicodeUrl).toString(), 'utf8')).toBeGreaterThan(4096);
    const resUnicode = await appA.app.request('/api/rpc/calendar/connectCaldav', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'x-ludy-org': 'org-a', 'content-type': 'application/json' },
      body: JSON.stringify({ json: { serverUrl: longUnicodeUrl, username: 'lan', password: 'app-password-1' } }),
    });
    expect(resUnicode.status).toBe(200);
    const connectUnicode = appA.calls.at(-1);
    expect(String(connectUnicode?.input.urlHash)).toMatch(/^[0-9a-f]{64}$/);
  });
});
