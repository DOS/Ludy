// SPDX-License-Identifier: AGPL-3.0-only
// Credential reseal after a key rotation, for outside calendar credentials (#2134, #776) on PostgreSQL 17:
// resealCredentials seals every usable calendar credential still under the previous key with the current one, once,
// skips dormant/expired ones and counts them apart, reseals disconnecting and offboarding connections, and reports
// usable credentials sealed under an unopenable key by key id and count only.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type SealedCalendarCredential } from '@ludy/kernel';
import { calendarBinding, type CalendarProvider } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { resealCredentials, unopenableKeysLog } from '../src/credential-reseal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('calendar credential reseal after a key rotation on PostgreSQL (#2134)', () => {
  const dbName = `ludy_test_calendar_reseal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const oldKey = parseVaultKey(randomBytes(32).toString('base64'));
  const newKey = parseVaultKey(randomBytes(32).toString('base64'));
  const beforeRotation = new CredentialVault([oldKey]);
  const rotated = new CredentialVault([newKey, oldKey]);
  const after = new CredentialVault([newKey]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'calendar-reseal-test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@calreseal.test`, name: null });

  async function org(withMembers = 0) {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const members: string[] = [];
    for (let i = 0; i < withMembers; i += 1) {
      const m = await person(`member${i}`);
      await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, m]));
      members.push(m);
    }
    return { orgId, owner, members };
  }

  async function connect(
    orgId: string,
    userId: string,
    provider: CalendarProvider,
    secret: string,
    account = `${randomUUID().slice(0, 8)}@calreseal.test`,
  ) {
    const sealed = beforeRotation.seal(secret, calendarBinding(orgId, provider, account));
    const { connectionId } = await api.execute<{ connectionId: string }>(
      'kernel.calendar.connect',
      {
        provider,
        externalAccount: account,
        displayName: account,
        scopes: provider === 'google' ? ['https://www.googleapis.com/auth/calendar.freebusy'] : provider === 'microsoft' ? ['Calendars.ReadBasic'] : ['caldav'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(userId), orgId },
    );
    return { connectionId, account };
  }

  const keyOf = (connectionId: string) =>
    admin(async (c) => (await c.query<{ key_id: string }>('SELECT key_id FROM ludy_kernel.calendar_credential WHERE id = $1', [connectionId])).rows[0]?.key_id);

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
    const as = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: as('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: as('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const defs = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reseals active calendar credentials across providers once, preserves updated_at, and leaves dormant ones counted apart', async () => {
    const o = await org(3);
    const [m1, m2, m3] = o.members as [string, string, string];
    const google = await connect(o.orgId, o.owner, 'google', JSON.stringify({ accessToken: 'ga-1', refreshToken: 'gr-1' }));
    const outlook = await connect(o.orgId, m1, 'microsoft', JSON.stringify({ accessToken: 'ma-1', refreshToken: 'mr-1' }));
    const caldav = await connect(o.orgId, m2, 'caldav', JSON.stringify({ url: 'https://cal.example.test/dav/u/', username: 'u', password: 'pw-1' }));
    const orphan = await connect(o.orgId, m3, 'google', JSON.stringify({ accessToken: 'oa-1', refreshToken: 'or-1' }));

    // Orphan sealed earlier so cursor pagination proves it steps past the dormant row to usable ones.
    await admin((c) => c.query("UPDATE ludy_kernel.calendar_credential SET sealed_at = now() - interval '1 day' WHERE id = $1", [orphan.connectionId]));
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, m3]));
    const googleVersion = await admin(async (c) =>
      (await c.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.calendar_connection WHERE id = $1', [google.connectionId])).rows[0]?.updated_at,
    );

    const first = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(first).toMatchObject({ resealed: 3, failed: 0, leftActive: 0, skipped: false });
    expect(first.leftInactive).toBeGreaterThanOrEqual(1);
    expect(await keyOf(google.connectionId)).toBe(newKey.id);
    expect(await keyOf(outlook.connectionId)).toBe(newKey.id);
    expect(await keyOf(caldav.connectionId)).toBe(newKey.id);
    expect(await keyOf(orphan.connectionId)).toBe(oldKey.id);
    expect(
      await admin(async (c) => (await c.query<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.calendar_connection WHERE id = $1', [google.connectionId])).rows[0]?.updated_at),
    ).toEqual(googleVersion);

    const sGoogle = await worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: google.connectionId }, { actor: system, orgId: o.orgId });
    expect(after.open({ keyId: sGoogle.keyId, envelope: Buffer.from(sGoogle.envelope, 'base64') }, calendarBinding(o.orgId, 'google', google.account))).toBe(
      JSON.stringify({ accessToken: 'ga-1', refreshToken: 'gr-1' }),
    );
    const sCaldav = await worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: caldav.connectionId }, { actor: system, orgId: o.orgId });
    expect(after.open({ keyId: sCaldav.keyId, envelope: Buffer.from(sCaldav.envelope, 'base64') }, calendarBinding(o.orgId, 'caldav', caldav.account))).toBe(
      JSON.stringify({ url: 'https://cal.example.test/dav/u/', username: 'u', password: 'pw-1' }),
    );

    // Second pass has nothing left to reseal; orphan stays counted as inactive.
    const second = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(second).toMatchObject({ resealed: 0, failed: 0, leftActive: 0 });
    expect(second.leftInactive).toBeGreaterThanOrEqual(1);

    // Audit rows name key ids only, never tokens or passwords.
    const audits = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.calendar.reseal'", [o.orgId])).rows,
    );
    expect(audits).toHaveLength(3);
    expect(audits[0]?.detail).toMatchObject({ from_key_id: oldKey.id, key_id: newKey.id });
    expect(JSON.stringify(audits)).not.toMatch(/ga-1|gr-1|ma-1|mr-1|pw-1/);
  });

  it('reseals disconnecting connections and offboarding org calendar credentials', async () => {
    const o = await org(1);
    const m = o.members[0] as string;
    const disc = await connect(o.orgId, m, 'google', JSON.stringify({ accessToken: 'da-1', refreshToken: 'dr-1' }));
    await api.execute('kernel.calendar.disconnect', { connectionId: disc.connectionId }, { actor: asUser(m), orgId: o.orgId });
    const discState = await worker.query<{ updatedAt: string }>('kernel.calendar.connection_state', { connectionId: disc.connectionId }, { actor: system, orgId: o.orgId });

    const off = await org(0);
    const offConn = await connect(off.orgId, off.owner, 'google', JSON.stringify({ accessToken: 'off-1', refreshToken: 'off-r1' }));
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [off.orgId]);
      await c.query('COMMIT');
    });

    const done = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(done).toMatchObject({ resealed: 2, failed: 0, leftActive: 0 });
    expect(await keyOf(disc.connectionId)).toBe(newKey.id);
    expect(await keyOf(offConn.connectionId)).toBe(newKey.id);

    // ifVersion on the disconnecting connection was preserved by the reseal, so finish_disconnect still works.
    expect(
      await worker.execute('kernel.calendar.finish_disconnect', { connectionId: disc.connectionId, revoked: true, ifVersion: discState.updatedAt }, { actor: system, orgId: o.orgId }),
    ).toEqual({ connectionId: disc.connectionId, finished: true });
  });

  it('reports usable calendar credentials under an unopenable key by key id and count, and reseals once the key returns (#1888)', async () => {
    const o = await org(1);
    const dormantMember = o.members[0] as string;
    const lost = await connect(o.orgId, o.owner, 'google', JSON.stringify({ accessToken: 'lost-access', refreshToken: 'lost-refresh' }));
    const dormant = await connect(o.orgId, dormantMember, 'google', JSON.stringify({ accessToken: 'dormant-access', refreshToken: 'dormant-refresh' }));
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, dormantMember]));

    const done = await resealCredentials({ runtime: worker, broker: after, workerDb });
    expect(await keyOf(lost.connectionId)).toBe(oldKey.id);
    expect(done.failed).toBeGreaterThanOrEqual(1);
    expect(done.leftActive).toBe(1);
    expect(done.unopenable).toEqual([{ keyId: oldKey.id, active: 1, waiting: 0 }]);
    const logs = unopenableKeysLog(done.unopenable);
    expect(logs.map((l) => l.level)).toEqual(['error']);
    expect(JSON.stringify(logs)).not.toContain('lost-access');
    expect(JSON.stringify(logs)).not.toContain('lost-refresh');

    const back = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(back.unopenable).toEqual([]);
    expect(back.leftActive).toBe(0);
    expect(await keyOf(lost.connectionId)).toBe(newKey.id);
    expect(await keyOf(dormant.connectionId)).toBe(oldKey.id);
  });
});
