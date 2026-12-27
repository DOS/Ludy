// SPDX-License-Identifier: AGPL-3.0-only
// Open-core seat ceiling enforcement on PostgreSQL 17 (Issue #12738, Slice 1C, Section 4.3).
// Verifies kernel.member.invite.create and kernel.member.invite.accept against quotas.seats.hard, including
// re-sending a pending invite at ceiling, plan-downgrade behavior, concurrent accept serialization, non-blocking
// member management operations, and self_host / unavailable / null bypasses.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  acceptInviteWithSeatCeiling,
  buildKernelCommands,
  createOrg,
  kernelQueries,
  lookupInviteOrgId,
  newInviteToken,
  upsertIdentity,
  type SeatCeilingSnapshotReader,
  type SeatCeilingSnapshotResult,
} from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

interface CreatedInvite {
  inviteId: string;
  email: string;
  role: 'admin' | 'member' | 'viewer';
  expiresAt: string;
  acceptPath: string;
}

suite('billing seat ceiling enforcement on PostgreSQL (#12738 Slice 1C)', () => {
  const dbName = `ludy_test_seat_ceiling_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const snapshotsByOrg = new Map<string, SeatCeilingSnapshotResult>();
  let snapshotObserver: ((orgId: string) => Promise<void> | void) | null = null;
  const billingSnapshot: SeatCeilingSnapshotReader = async (orgId) => {
    await snapshotObserver?.(orgId);
    return snapshotsByOrg.get(orgId) ?? { kind: 'self_host' };
  };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: '3c1f0b7e-5a2d-4e9f-8b61-0d4c2a7e9f15',
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'seat-ceiling-test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    const email = `${name}-${randomUUID().slice(0, 8)}@seats.test`;
    const id = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email, name: null });
    return { id, email };
  }

  async function orgOf(owner: { id: string }, snapshot: SeatCeilingSnapshotResult) {
    const { orgId } = await createOrg(runtime, asUser(owner.id), `Org ${randomUUID().slice(0, 6)}`);
    snapshotsByOrg.set(orgId, snapshot);
    return orgId;
  }

  const freshLimit = (hard: number | null): SeatCeilingSnapshotResult => ({
    kind: 'fresh',
    snapshot: { quotas: { seats: { hard } } },
  });

  const staleLimit = (hard: number | null): SeatCeilingSnapshotResult => ({
    kind: 'stale',
    snapshot: { quotas: { seats: { hard } } },
  });

  const invite = (orgId: string, inviter: string, email: string, role: 'admin' | 'member' | 'viewer' = 'member') =>
    runtime.execute<CreatedInvite>('kernel.member.invite.create', { email, role }, { actor: asMfa(inviter), orgId });

  const tokenOf = (created: CreatedInvite) => created.acceptPath.slice(created.acceptPath.indexOf('#') + 1);

  const accept = (token: string, userId: string) =>
    acceptInviteWithSeatCeiling(runtime, asUser(userId), token, billingSnapshot);

  async function memberCount(orgId: string): Promise<number> {
    return admin(
      async (c) =>
        (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_kernel.tenant_member WHERE org_id = $1', [orgId])).rows[0]
          ?.n ?? 0,
    );
  }

  async function inviteStatus(orgId: string, inviteId: string): Promise<string | null> {
    return admin(
      async (c) =>
        (await c.query<{ status: string }>('SELECT status FROM ludy_kernel.member_invite WHERE org_id = $1 AND id = $2', [orgId, inviteId]))
          .rows[0]?.status ?? null,
    );
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 16 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    db = createDb(pool);
    const queries = kernelQueries({ inboundDomain: null });
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: buildKernelCommands({
        billingSnapshot,
      }),
      queries,
    });
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: buildKernelCommands({
        billingSnapshot,
      }),
      queries,
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('blocks new invites at seat ceiling, allows re-sending an existing pending invite, and allows accepting within ceiling', async () => {
    const owner = await person('owner');
    const alice = await person('alice');
    const bob = await person('bob');
    const orgId = await orgOf(owner, freshLimit(2));

    // 1 active member + 1 pending invite = 2 (at ceiling).
    const first = await invite(orgId, owner.id, alice.email);

    // Inviting a new email fails with 403 QUOTA_EXCEEDED.
    await expect(invite(orgId, owner.id, bob.email)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 2, current: 2 },
    });

    // Re-sending to the same normalized email replaces the existing pending invite and still succeeds at ceiling.
    const resent = await invite(orgId, owner.id, alice.email.toUpperCase());
    expect(resent.inviteId).not.toBe(first.inviteId);
    expect(await inviteStatus(orgId, first.inviteId)).toBe('revoked');

    // Accepting the valid pending invite converts 1 pending into 1 active (total active = 2 <= 2) and succeeds.
    const accepted = await accept(tokenOf(resent), alice.id);
    expect(accepted.orgId).toBe(orgId);
    expect(await memberCount(orgId)).toBe(2);

    // With 2 active members, inviting a new email still fails with 403 QUOTA_EXCEEDED.
    await expect(invite(orgId, owner.id, bob.email)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 2, current: 2 },
    });
  });

  it('excludes expired pending invitations when counting seats', async () => {
    const owner = await person('owner');
    const expiredInvitee = await person('expired');
    const carol = await person('carol');
    const orgId = await orgOf(owner, freshLimit(2));

    // Insert an already-expired pending invitation directly.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.member_invite (org_id, email, role, token_sha256, invited_by, status, created_at, expires_at)
         VALUES ($1::uuid, $2, 'member', encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'), $3::uuid, 'pending',
                 now() - interval '10 days', now() - interval '3 days')`,
        [orgId, expiredInvitee.email, owner.id],
      ),
    );

    // 1 active member + 0 unexpired pending = 1 < 2 -> inviting Carol succeeds.
    const created = await invite(orgId, owner.id, carol.email);
    expect(created.email).toBe(carol.email);
  });

  it('blocks new invites and over-limit accepts after plan downgrade while never blocking removal, deactivation, role downgrade, or owner access', async () => {
    const owner = await person('owner');
    const member1 = await person('member1');
    const member2 = await person('member2');
    const pending1 = await person('pending1');
    const pending2 = await person('pending2');
    const newcomer = await person('newcomer');
    const orgId = await orgOf(owner, freshLimit(5));

    // Populate 3 active members (owner, member1 as admin, member2 as member) + 2 pending invites.
    const inv1 = await invite(orgId, owner.id, member1.email, 'admin');
    await accept(tokenOf(inv1), member1.id);
    const inv2 = await invite(orgId, owner.id, member2.email, 'member');
    await accept(tokenOf(inv2), member2.id);
    const pend1 = await invite(orgId, owner.id, pending1.email, 'member');
    const pend2 = await invite(orgId, owner.id, pending2.email, 'member');
    expect(await memberCount(orgId)).toBe(3);

    // Plan downgrade to hard ceiling of 2 (org is now over seat ceiling: 3 active > 2).
    snapshotsByOrg.set(orgId, freshLimit(2));

    // New invite is refused (3 active + 2 unexpired pending = 5 >= 2).
    await expect(invite(orgId, owner.id, newcomer.email)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 2, current: 5 },
    });

    // Re-sending pending1 is also refused because even excluding pending1, 3 active + 1 other pending = 4 >= 2.
    await expect(invite(orgId, owner.id, pending1.email)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 2, current: 4 },
    });

    // Accepting pending1 is refused with 403 QUOTA_EXCEEDED and rolls back completely.
    await expect(accept(tokenOf(pend1), pending1.id)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 2, current: 3 },
    });
    expect(await memberCount(orgId)).toBe(3);
    expect(await inviteStatus(orgId, pend1.inviteId)).toBe('pending');

    // Owner read / login access stays unrestricted while over ceiling.
    const orgView = await runtime.query<{ orgId: string }>('kernel.org.get', {}, { actor: asUser(owner.id), orgId });
    expect(orgView.orgId).toBe(orgId);

    // Role downgrade stays unrestricted while over ceiling.
    await runtime.execute(
      'kernel.member.change_role',
      { userId: member1.id, role: 'viewer' },
      { actor: asMfa(owner.id), orgId },
    );

    // User deactivation audit stays unrestricted while over ceiling.
    await workerRuntime.execute(
      'kernel.user.status_note',
      { userId: member1.id, disabled: true, changed: true, code: 'request' },
      { actor: asSystem, orgId },
    );

    // Member removal stays unrestricted while over ceiling.
    await runtime.execute('kernel.member.remove', { userId: member2.id }, { actor: asMfa(owner.id), orgId });
    expect(await memberCount(orgId)).toBe(2);
    await runtime.execute('kernel.member.remove', { userId: member1.id }, { actor: asMfa(owner.id), orgId });
    expect(await memberCount(orgId)).toBe(1);

    // Revoking pending2 and accepting pending1 now succeeds (2 active <= 2).
    await runtime.execute('kernel.member.invite.revoke', { inviteId: pend2.inviteId }, { actor: asUser(owner.id), orgId });
    const accepted = await accept(tokenOf(pend1), pending1.id);
    expect(accepted.orgId).toBe(orgId);
    expect(await memberCount(orgId)).toBe(2);
  });

  it('serializes concurrent invite.accept calls after a plan downgrade so active members never exceed quotas.seats.hard', async () => {
    const owner = await person('owner');
    const alice = await person('alice');
    const bob = await person('bob');
    const orgId = await orgOf(owner, freshLimit(5));

    const invAlice = await invite(orgId, owner.id, alice.email);
    const invBob = await invite(orgId, owner.id, bob.email);

    // Downgrade to 2 seats while 1 owner + 2 pending invites exist.
    snapshotsByOrg.set(orgId, freshLimit(2));

    const results = await Promise.allSettled([accept(tokenOf(invAlice), alice.id), accept(tokenOf(invBob), bob.id)]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 2, current: 2 },
    });
    expect(await memberCount(orgId)).toBe(2);
  });

  it('skips enforcement on self_host, unavailable, and null hard ceiling, while enforcing stale snapshots and isolating orgs', async () => {
    const owner = await person('owner');

    const selfHostOrg = await orgOf(owner, { kind: 'self_host' });
    const unavailableOrg = await orgOf(owner, { kind: 'unavailable' });
    const unboundedOrg = await orgOf(owner, freshLimit(null));
    const staleCappedOrg = await orgOf(owner, staleLimit(1));
    const generousOrg = await orgOf(owner, freshLimit(5));

    // self_host, unavailable, and null ceiling all allow inviting beyond 1 seat.
    for (const orgId of [selfHostOrg, unavailableOrg, unboundedOrg]) {
      const a = await person('allowed-a');
      const b = await person('allowed-b');
      await invite(orgId, owner.id, a.email);
      await invite(orgId, owner.id, b.email);
    }

    // stale snapshot still enforces quotas.seats.hard = 1 (owner already occupies 1 seat).
    const blocked = await person('blocked');
    await expect(invite(staleCappedOrg, owner.id, blocked.email)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 403,
      details: { resource: 'seats', limit: 1, current: 1 },
    });

    // Cross-org isolation: generousOrg is unaffected by staleCappedOrg's ceiling.
    const ok = await person('ok');
    const created = await invite(generousOrg, owner.id, ok.email);
    expect(created.email).toBe(ok.email);
  });

  it('allows an already-existing member to accept an unscoped invite even when the org is at or over seat ceiling', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const orgId = await orgOf(owner, freshLimit(5));

    // Member joins first, then a pending unscoped invite row exists for their email (e.g., race or pre-existing link),
    // and the org downgrades to 1 seat (over ceiling: 2 active > 1).
    const first = await invite(orgId, owner.id, member.email, 'member');
    await accept(tokenOf(first), member.id);
    expect(await memberCount(orgId)).toBe(2);

    const extraToken = newInviteToken();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.member_invite (org_id, email, role, token_sha256, invited_by, status, created_at, expires_at)
         VALUES ($1::uuid, $2, 'member', encode(sha256(convert_to($3::text, 'UTF8')), 'hex'), $4::uuid, 'pending',
                 now(), now() + interval '7 days')`,
        [orgId, member.email, extraToken, owner.id],
      ),
    );

    snapshotsByOrg.set(orgId, freshLimit(1));
    const accepted = await accept(extraToken, member.id);
    expect(accepted.orgId).toBe(orgId);
    expect(await memberCount(orgId)).toBe(2);
  });

  it('resolves billing snapshot strictly before invite_accept acquires DB locks and invite_org_id returns NULL on invalid/mismatched/expired tokens', async () => {
    const owner = await person('owner');
    const alice = await person('alice');
    const other = await person('other');
    const orgId = await orgOf(owner, freshLimit(3));

    const created = await invite(orgId, owner.id, alice.email, 'member');
    const token = tokenOf(created);

    // Valid pending invite for Alice returns orgId without locking; invalid token or mismatched email returns NULL.
    expect(await runtime.forUser(asUser(alice.id), (tx) => lookupInviteOrgId(tx, alice.id, token, { upstream: false }))).toBe(orgId);
    expect(await runtime.forUser(asUser(other.id), (tx) => lookupInviteOrgId(tx, other.id, token, { upstream: false }))).toBeNull();
    expect(
      await runtime.forUser(asUser(alice.id), (tx) => lookupInviteOrgId(tx, alice.id, newInviteToken(), { upstream: false })),
    ).toBeNull();

    // Expired pending invite returns NULL (never leaks org_id).
    const expiredToken = newInviteToken();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.member_invite (org_id, email, role, token_sha256, invited_by, status, created_at, expires_at)
         VALUES ($1::uuid, $2, 'member', encode(sha256(convert_to($3::text, 'UTF8')), 'hex'), $4::uuid, 'pending',
                 now() - interval '10 days', now() - interval '3 days')`,
        [orgId, other.email, expiredToken, owner.id],
      ),
    );
    expect(await runtime.forUser(asUser(other.id), (tx) => lookupInviteOrgId(tx, other.id, expiredToken, { upstream: false }))).toBeNull();

    // During acceptInviteWithSeatCeiling, billingSnapshot is called exactly once BEFORE invite_accept writes
    // tenant_member or marks the invite accepted (and is never called again inside ctx.trx).
    const observations: Array<{ orgId: string; status: string | null; members: number }> = [];
    snapshotObserver = async (requestedOrgId) => {
      observations.push({
        orgId: requestedOrgId,
        status: await inviteStatus(orgId, created.inviteId),
        members: await memberCount(orgId),
      });
    };
    try {
      const accepted = await accept(token, alice.id);
      expect(accepted.orgId).toBe(orgId);
    } finally {
      snapshotObserver = null;
    }

    expect(observations).toEqual([{ orgId, status: 'pending', members: 1 }]);
    expect(await inviteStatus(orgId, created.inviteId)).toBe('accepted');
    expect(await memberCount(orgId)).toBe(2);

    // Already-used invite returns NULL from invite_org_id.
    expect(await runtime.forUser(asUser(alice.id), (tx) => lookupInviteOrgId(tx, alice.id, token, { upstream: false }))).toBeNull();
  });
});
