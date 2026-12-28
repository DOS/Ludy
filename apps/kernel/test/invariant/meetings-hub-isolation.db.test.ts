// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Meetings Hub Slice 2 on PostgreSQL 17 (Epic #13354, Refs #13501):
// - Meeting platform connections are strictly isolated by (org_id, user_id): teammates in the same
//   org and owners in other orgs cannot enumerate another member's connections.
// - Non-user actors (agent and system) are rejected with 403 FORBIDDEN on all three Meetings Hub
//   commands (meetings.hub.start_instant, meetings.hub.schedule, meetings.hub.join_by_link).
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  MEETING_HUB_WRITE_SCOPES,
  meetingPlatformBinding,
  type MeetingPlatformConnectionView,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'meetings-hub-isolation-invariant' };

suite('Meetings Hub credential isolation and human-only actor invariants on PostgreSQL (#13501)', () => {
  const dbName = `ludy_test_mhub_iso_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'hub-iso-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@example.com`,
      name,
    });

  async function makeOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org Hub Iso ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const teammate = await person('teammate');
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
        [orgId, member, teammate],
      ),
    );
    const exec = <T>(user: string, command: string, input: unknown) =>
      api.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, name: string, input: unknown) =>
      api.query<T>(name, input, { actor: asUser(user), orgId });
    return { orgId, owner, member, teammate, exec, query };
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
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    appDb = createDb(appPool);
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('isolates meeting platform connections strictly by (org_id, user_id) and refuses agent/system actors on all Meetings Hub commands', async () => {
    const org1 = await makeOrg();
    const org2 = await makeOrg();

    const acct = `${randomUUID().slice(0, 8)}@example.com`;
    const sealed = vault.seal(
      JSON.stringify({ accessToken: 'iso-zoom-secret-123' }),
      meetingPlatformBinding(org1.orgId, 'zoom', acct),
    );
    const conn = await org1.exec<{ connectionId: string }>(org1.member, 'kernel.meeting_platform.connect', {
      provider: 'zoom',
      externalAccount: acct,
      displayName: 'Member Zoom',
      scopes: [MEETING_HUB_WRITE_SCOPES.zoom],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });

    // Strict member & org isolation: teammate in org1 and owner in org2 cannot see member's connection
    const ownConns = await org1.query<MeetingPlatformConnectionView[]>(org1.member, 'kernel.meeting_platform.connections', {});
    const peerConns = await org1.query<MeetingPlatformConnectionView[]>(org1.teammate, 'kernel.meeting_platform.connections', {});
    const crossOrgConns = await org2.query<MeetingPlatformConnectionView[]>(org2.owner, 'kernel.meeting_platform.connections', {});
    expect(ownConns.some((c) => c.id === conn.connectionId && c.canCreateMeetings === true)).toBe(true);
    expect(peerConns).toEqual([]);
    expect(crossOrgConns).toEqual([]);

    // Human-only guard: non-user actors (agent & system) are rejected on all 3 Meetings Hub commands
    const agentActor = { type: 'agent' as const, agentId: randomUUID(), runId: randomUUID(), onBehalfOfUserId: org1.member };
    for (const actor of [agentActor, SYSTEM] as const) {
      await expect(
        api.execute(
          'meetings.hub.start_instant',
          { title: 'Blocked agent', provider: 'manual' },
          { actor, orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        api.execute(
          'meetings.hub.schedule',
          {
            title: 'Blocked agent schedule',
            startsAt: '2027-06-20T09:00:00.000Z',
            endsAt: '2027-06-20T10:00:00.000Z',
            provider: 'manual',
          },
          { actor, orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      await expect(
        api.execute(
          'meetings.hub.join_by_link',
          { joinUrl: 'https://meet.google.com/abc-defg-hij' },
          { actor, orgId: org1.orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }
  });
});
