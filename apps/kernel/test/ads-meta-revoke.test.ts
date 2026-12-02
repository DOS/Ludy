// SPDX-License-Identifier: AGPL-3.0-only
// Verifies how `runAdsRevoke` handles a closed `meta_ads` connection's shared user token: skips `DELETE /me/permissions`
// with `shared_grant` while another live connection of the grant exists, and calls `DELETE /me/permissions` when the
// last connection from that grant closes (#2276).
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MetaAdWriter, revokerOf } from '@ludy/ad-platform';
import type { Fetch } from '@ludy/channel';
import type { Db } from '@ludy/db';
import type { CredentialBroker, Runtime } from '@ludy/kernel-runtime';
import { runAdsRevoke } from '../src/ads-revoke.ts';

const ORG = '0198a3b4-0000-7000-8000-000000000001';
const REVOKE_ID = '0198a3b4-0000-7000-8000-0000000000aa';
const LEASE_TOKEN = '0198a3b4-0000-7000-8000-0000000000bb';
const APP_SECRET = 'meta-read-app-secret';
const TOKEN = 'EAAB-shared-meta-user-token';

function setup(shared: boolean) {
  const calls: Array<{ method: string; url: URL; authorization: string | null }> = [];
  const recorded: unknown[] = [];

  const fetchImpl: Fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: new URL(input),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  let dueClaimed = false;
  const workerDb = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: JSON.stringify(node), parameters: [], query: node }),
      executeQuery: async (compiled: { sql: string }) => {
        if (compiled.sql.includes('token_revoke_expire')) return { rows: [{ n: 0 }] };
        if (compiled.sql.includes('write_orphans')) return { rows: [] };
        if (compiled.sql.includes('token_revoke_due')) {
          if (dueClaimed) return { rows: [] };
          dueClaimed = true;
          return { rows: [{ org_id: ORG, id: REVOKE_ID, provider: 'meta_ads', lease_token: LEASE_TOKEN }] };
        }
        if (compiled.sql.includes('token_grant_shared')) return { rows: [{ shared }] };
        if (compiled.sql.includes('token_seal_get')) {
          return {
            rows: [
              {
                key_id: 'k1',
                envelope: Buffer.from('sealed'),
                provider: 'meta_ads',
                external_account_id: 'act_1001',
              },
            ],
          };
        }
        throw new Error(`Unexpected SQL in test: ${compiled.sql}`);
      },
      withPlugins: () => workerDb.getExecutor(),
    }),
  } as unknown as Db;

  const runtime = {
    query: vi.fn(async (name: string) => {
      if (name === 'ads.pause.pending') return { launches: [], blocked: false, lastChance: false };
      throw new Error(`Unexpected query: ${name}`);
    }),
    execute: vi.fn(async (name: string, input: { outcome?: unknown }) => {
      if (name === 'ads.token_revoke.record') {
        recorded.push(input.outcome);
        return { state: 'done', recorded: true };
      }
      throw new Error(`Unexpected execute: ${name}`);
    }),
  } as unknown as Runtime;

  const broker = {
    id: 'k1',
    open: vi.fn(() => JSON.stringify({ accessToken: TOKEN })),
  } as unknown as CredentialBroker;

  const revokers = {
    meta_ads: revokerOf(new MetaAdWriter({ appSecret: APP_SECRET, graphVersion: 'v24.0', fetch: fetchImpl })),
  };

  return {
    run: () => runAdsRevoke({ runtime, workerDb, broker, revokers }),
    calls,
    recorded,
  };
}

describe('runAdsRevoke for meta_ads shared user tokens', () => {
  it('records shared_grant without calling DELETE /me/permissions while another live connection of the grant remains', async () => {
    const t = setup(true);
    const result = await t.run();
    expect(result).toEqual({ expired: 0, closed: 0, tried: 1, done: 1 });
    expect(t.calls).toEqual([]);
    expect(t.recorded).toEqual([{ kind: 'done', how: 'shared_grant' }]);
  });

  it('calls DELETE /me/permissions when the last connection from the grant closes', async () => {
    const t = setup(false);
    const result = await t.run();
    expect(result).toEqual({ expired: 0, closed: 0, tried: 1, done: 1 });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.method).toBe('DELETE');
    expect(t.calls[0]?.url.origin).toBe('https://graph.facebook.com');
    expect(t.calls[0]?.url.pathname).toBe('/v24.0/me/permissions');
    expect(t.calls[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(t.calls[0]?.url.searchParams.get('appsecret_proof')).toBe(createHmac('sha256', APP_SECRET).update(TOKEN).digest('hex'));
    expect(t.recorded).toEqual([{ kind: 'done', how: 'revoked' }]);
  });
});
