// SPDX-License-Identifier: AGPL-3.0-only
// The kernel's channel list and Social's attention inbox read the ONE list of other modules' provider prefixes (OTHER_MODULE_PROVIDER_PREFIXES in @ludy/kernel-contract, #6687): a connection of every
// prefix on the list is left out of both, and a Social channel is in both. What the channel list does for the Inbox's email connection, the messaging-only WhatsApp channel and an ad account is unchanged.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { AD_PROVIDERS, OTHER_MODULE_PROVIDER_PREFIXES } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the one list of other modules\' provider prefixes, read by the channel list and Social (#6687)', () => {
  const dbName = `ludy_test_channel_prefixes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function org() {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@prefix.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  // A connection of the given provider; `expired` makes it one Social's attention inbox would list if it were a Social channel.
  async function connection(o: { orgId: string; owner: string }, provider: string): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by, status) VALUES ($1, $2, $3, $4, 'Kết nối thử', $5, 'expired')`, [
        o.orgId,
        id,
        provider,
        `acct-${id.slice(0, 8)}`,
        o.owner,
      ]),
    );
    return id;
  }

  type Listed = Array<{ id: string; provider: string }>;
  const list = (o: { orgId: string; owner: string }, input: Record<string, boolean> = {}) => rt.query<Listed>('kernel.channel.list', { includeRevoked: false, ...input }, { actor: asUser(o.owner), orgId: o.orgId });
  const providersOf = async (o: { orgId: string; owner: string }, input?: Record<string, boolean>) => (await list(o, input)).map((c) => c.provider).sort();
  const attention = (o: { orgId: string; owner: string }) => rt.query<{ channels: Array<{ connectionId: string }> }>('social.attention.inbox', {}, { actor: asUser(o.owner), orgId: o.orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('leaves out of both the connection of every prefix on the shared list, and keeps a Social channel in both', async () => {
    const o = await org();
    const social = await connection(o, 'facebook_page');
    for (const prefix of OTHER_MODULE_PROVIDER_PREFIXES) await connection(o, `${prefix}sandbox`);
    // A Social provider that only starts with the same letters as a prefix, with no underscore, is a Social channel.
    const lookalike = await connection(o, 'bankruptcy');
    expect(await providersOf(o)).toEqual(['bankruptcy', 'facebook_page']);
    expect((await attention(o)).channels.map((c) => c.connectionId).sort()).toEqual([social, lookalike].sort());
  });

  it('does for the Inbox\'s email connection, the messaging-only WhatsApp channel and an ad account what it did before the list was shared', async () => {
    const o = await org();
    await connection(o, 'facebook_page');
    await connection(o, 'email');
    await connection(o, 'whatsapp');
    await connection(o, AD_PROVIDERS[0]);
    // By default: Social channels only. The Inbox's email connection comes with includeEmail, WhatsApp with includeMessaging (and with includeEmail); an ad account never.
    expect(await providersOf(o)).toEqual(['facebook_page']);
    expect(await providersOf(o, { includeEmail: true })).toEqual(['email', 'facebook_page', 'whatsapp']);
    expect(await providersOf(o, { includeMessaging: true })).toEqual(['facebook_page', 'whatsapp']);
    // The shared prefixes stay out whichever of those is asked for.
    for (const prefix of OTHER_MODULE_PROVIDER_PREFIXES) await connection(o, `${prefix}sandbox`);
    expect(await providersOf(o, { includeEmail: true })).toEqual(['email', 'facebook_page', 'whatsapp']);
    expect(await providersOf(o, { includeMessaging: true })).toEqual(['facebook_page', 'whatsapp']);
  });
});
