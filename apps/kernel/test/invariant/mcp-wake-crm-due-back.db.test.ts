// SPDX-License-Identifier: AGPL-3.0-only
// Projection, isolation, refusal, and CHECK-constraint invariants for `crm.wake.due_back` (#8179; ADR-0051 decision 13):
// - a company grant of an org reads only its own org's due-back customer ids and Vietnam dueOn day, and never another org's;
// - the same grant asked in another org is refused (401 MCP_GRANT_INVALID);
// - member-bound grants and browser user sessions (owner and member) are refused (403);
// - `crm.wake.due_back` answers strictly `{ items: [{ partyId, eventTypeId, lastBookingId, dueOn }] }` with zero customer
//   names, emails, phones, booking notes, or event type titles;
// - `ludy_crm.event_type.due_back_days` CHECK constraint refuses <= 0 and > 365 and accepts NULL, 1, and 365.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeCrmDueBack } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY_NAME = 'Nguyen Van DueBack Canary 8179';
const CANARY_EMAIL = 'dueback-canary-8179@example.test';
const CANARY_NOTE = 'CANARY-8179-PRIVATE-BOOKING-NOTE';
const CANARY_TYPE_TITLE = 'Canary Haircut Deluxe 8179';
const SCOPES = ['ludy.read', 'ludy.engage.write'];
const DAY_MS = 86_400_000;

function vnNoonIso(daysAgo: number): { iso: string; endIso: string; day: string } {
  const day = new Date(Date.now() - daysAgo * DAY_MS + 7 * 3_600_000).toISOString().slice(0, 10);
  return {
    day,
    iso: `${day}T12:00:00+07:00`,
    endIso: `${day}T12:30:00+07:00`,
  };
}

suite('who reaches crm.wake.due_back and what it gives back (#8179)', () => {
  const dbName = `ludy_test_wake_due_back_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function setupOrg(label: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@dueback-inv.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${label}-${randomUUID().slice(0, 8)}@dueback-inv.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);

    const partyId = randomUUID();
    const eventTypeId = randomUUID();
    const booking1Id = randomUUID();
    const booking2Id = randomUUID();

    await rows(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email) VALUES ($1, $2, 'person', $3, $4)`,
      [orgId, partyId, `${CANARY_NAME} ${label}`, CANARY_EMAIL],
    );
    await rows(
      `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, created_by)
       VALUES ($1, $2, $3, $4, 30, $5, $5)`,
      [orgId, eventTypeId, `cut-${label.toLowerCase()}`, `${CANARY_TYPE_TITLE} ${label}`, owner],
    );

    // Day 0 = 63 days ago, Day 28 = 35 days ago -> gap 28 + 7 = 35 -> due today (0 days ago).
    const first = vnNoonIso(63);
    const second = vnNoonIso(35);
    const expectedDueOn = vnNoonIso(0).day;
    const cal1Id = randomUUID();
    const cal2Id = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, kind, created_by)
       VALUES
         ($1, $2, $4, $5::timestamptz, $6::timestamptz, 'Asia/Ho_Chi_Minh', 'booking', $4),
         ($1, $3, $4, $7::timestamptz, $8::timestamptz, 'Asia/Ho_Chi_Minh', 'booking', $4)`,
      [orgId, cal1Id, cal2Id, owner, first.iso, first.endIso, second.iso, second.endIso],
    );
    await rows(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, party_id, party_unverified, visitor_name, email, note, time_zone, decided_at)
       VALUES
         ($1, $2, $4, $13, $5::timestamptz, $6::timestamptz, 'confirmed', $9, false, $10, $11, $12, 'Asia/Ho_Chi_Minh', $5::timestamptz),
         ($1, $3, $4, $14, $7::timestamptz, $8::timestamptz, 'confirmed', $9, false, $10, $11, $12, 'Asia/Ho_Chi_Minh', $7::timestamptz)`,
      [orgId, booking1Id, booking2Id, eventTypeId, first.iso, first.endIso, second.iso, second.endIso, partyId, `${CANARY_NAME} ${label}`, CANARY_EMAIL, CANARY_NOTE, cal1Id, cal2Id],
    );

    const grant = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };
    const actor = (grantId: string, kind?: 'member'): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes: SCOPES, ...(kind ? { kind } : {}) },
    });

    return { orgId, owner, member, partyId, eventTypeId, lastBookingId: booking2Id, expectedDueOn, grant, actor };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('isolates orgs, pins exact projection keys with zero canary leakage, refuses cross-org/member/browser callers, and enforces due_back_days CHECK', async () => {
    const a = await setupOrg('A');
    const b = await setupOrg('B');
    const grantA = await a.grant(SCOPES);
    const asA = a.actor(grantA);

    const wakeRes = await worker.query<EngageWakeCrmDueBack>('crm.wake.due_back', {}, { actor: asA, orgId: a.orgId });
    expect(Object.keys(wakeRes)).toEqual(['items']);
    expect(wakeRes.items).toHaveLength(1);
    expect(Object.keys(wakeRes.items[0]!).sort()).toEqual(['dueOn', 'eventTypeId', 'lastBookingId', 'partyId']);
    expect(wakeRes.items[0]).toEqual({
      partyId: a.partyId,
      eventTypeId: a.eventTypeId,
      lastBookingId: a.lastBookingId,
      dueOn: a.expectedDueOn,
    });

    const wakeJson = JSON.stringify(wakeRes);
    for (const forbidden of [b.partyId, b.eventTypeId, b.lastBookingId, CANARY_NAME, CANARY_EMAIL, CANARY_NOTE, CANARY_TYPE_TITLE, 'Haircut']) {
      expect(wakeJson, forbidden).not.toContain(forbidden);
    }

    // Cross-org refusal (401 MCP_GRANT_INVALID).
    await expect(worker.query('crm.wake.due_back', {}, { actor: asA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Member-bound grant refusal (403).
    const memberGrant = await a.grant(['ludy.read'], 'member');
    await expect(rt.query('crm.wake.due_back', {}, { actor: a.actor(memberGrant, 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Browser sessions (owner and member) refused (403).
    await expect(rt.query('crm.wake.due_back', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('crm.wake.due_back', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Database CHECK constraint on ludy_crm.event_type.due_back_days refuses <= 0 and > 365 and accepts NULL, 1, and 365.
    for (const bad of [0, -5, 366]) {
      await expect(
        rows(
          `INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by, due_back_days)
           VALUES ($1, $2, 'Bad Due Back', 30, $3, $3, $4)`,
          [a.orgId, `bad-due-${bad}`, a.owner, bad],
        ),
        `due_back_days = ${bad}`,
      ).rejects.toThrow(/event_type_due_back_days_check/);
    }
    for (const good of [null, 1, 365]) {
      await expect(
        rows(
          `INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by, due_back_days)
           VALUES ($1, $2, 'Good Due Back', 30, $3, $3, $4)`,
          [a.orgId, `good-due-${good ?? 'null'}`, a.owner, good],
        ),
        `due_back_days = ${good}`,
      ).resolves.toBeDefined();
    }
  });
});
