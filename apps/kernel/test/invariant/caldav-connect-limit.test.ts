// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant (#5521 item 2): calendar/connectCaldav enforces a per-member (5/min) rate limit BEFORE the
// deployment-wide (30/min) cap, refusing excess requests with 429 CALDAV_CONNECT_LIMIT before any outbound network call
// and preventing a rate-limited member from exhausting the deployment's budget.
// Self-contained under test/invariant/: imports only the app source and workspace packages.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { CalDavAdapter } from '@ludy/channel';
import { CredentialVault, parseVaultKey, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const ORG_SLUG = 'caldav-limit-invariant';
const memberUuid = (index: number) => `00000000-0000-4000-8000-00000000010${index}`;

describe('CalDAV connect rate limits: per-member 5/min and deployment-wide 30/min (#5521)', () => {
  it('blocks excess attempts with 429 CALDAV_CONNECT_LIMIT before outbound fetch and prevents one member spending deployment quota', async () => {
    let clock = 2_000_000;
    let outboundCalls = 0;
    const adapter = new CalDavAdapter(async () => {
      outboundCalls += 1;
      return new Response('<error/>', { status: 401, headers: { 'content-type': 'application/xml' } });
    });
    const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const runtime = {
      installed: () => true,
      modules: () => ['kernel'],
      forUser: async () => [{ orgId: ORG_ID, slug: ORG_SLUG, name: 'Org', role: 'member' }],
    } as unknown as Runtime;
    const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
    const http = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: (async (authorization: string | undefined) => {
        const userId = authorization?.replace(/^Bearer\s+/i, '').trim() || memberUuid(0);
        return { userId, email: `${userId}@caldav-limit.test`, name: null, aal: 'aal1', sessionId: 'sess', mfaAt: null };
      }) as never,
      pool: {} as pg.Pool,
      aiEnabled: false,
      channels: {
        broker: vault,
        publicUrl: 'https://app.example.test',
        calendars: { caldav: adapter },
        connectClock: () => clock,
      } as never,
    });

    const connectAttempt = async (memberId: string) => {
      const response = await http.request('/api/rpc/calendar/connectCaldav', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${memberId}`,
          'content-type': 'application/json',
          'x-ludy-org': ORG_SLUG,
        },
        body: JSON.stringify({
          json: {
            serverUrl: 'https://cal.example.test/dav/calendars/lan/',
            username: 'lan',
            password: 'wrong-password',
          },
        }),
      });
      const raw = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
      return { status: response.status, body: (raw && 'json' in raw ? raw.json : raw) as Record<string, unknown> | null };
    };

    // Member 0 spends their 5/min allowance; subsequent attempts by member 0 fail with 429 and zero outbound calls.
    for (let i = 0; i < 5; i += 1) expect((await connectAttempt(memberUuid(0))).status).toBe(422);
    for (let i = 0; i < 3; i += 1) {
      expect(await connectAttempt(memberUuid(0))).toMatchObject({ status: 429, body: { code: 'CALDAV_CONNECT_LIMIT' } });
    }
    expect(outboundCalls).toBe(5);

    // Five more members spend 5 attempts each (6 * 5 = 30 total deployment calls).
    for (let m = 1; m <= 5; m += 1) {
      for (let i = 0; i < 5; i += 1) expect((await connectAttempt(memberUuid(m))).status).toBe(422);
    }
    expect(outboundCalls).toBe(30);

    // Member 6 has made 0 attempts yet, but is blocked at 429 by the 30/min deployment cap with zero outbound calls.
    expect(await connectAttempt(memberUuid(6))).toMatchObject({ status: 429, body: { code: 'CALDAV_CONNECT_LIMIT' } });
    expect(outboundCalls).toBe(30);

    // Advancing past 1 minute refills both buckets.
    clock += 61_000;
    expect((await connectAttempt(memberUuid(6))).status).toBe(422);
    expect(outboundCalls).toBe(31);
  });
});
