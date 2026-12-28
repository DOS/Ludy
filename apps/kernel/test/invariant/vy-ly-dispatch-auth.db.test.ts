// SPDX-License-Identifier: AGPL-3.0-only
// Authorization, hiring gate, entity-scope, and cross-org invariants for Wave 31-3 Vy -> Ly dispatch (#13376):
// - Un-hired Ly blocks dispatch (403 LY_NOT_HIRED).
// - Ordinary member and viewer are rejected (403 FORBIDDEN).
// - Entity-scoped finance.entity_chief_accountant may dispatch month_end_close_pack only on assigned entity,
//   and is rejected for AR reminder / AP payout batch drafts (403 FORBIDDEN).
// - Cross-org callers cannot dispatch into another org's legal entity.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { VY_LY_DISPATCH_COMMAND, type VyLyDispatchResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.vy_ly.dispatch authorization & hiring invariants (#13376)', () => {
  const dbName = `ludy_inv_vy_ly_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@vy-ly-inv.test`,
      name: null,
    });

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

    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces hired Ly gate, RBAC, entity scope, and cross-org isolation', async () => {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `VyLyInvA ${randomUUID().slice(0, 6)}`);
    const accountant = await person('acct');
    const member = await person('member');
    const viewer = await person('viewer');
    const otherOwner = await person('other');
    const { orgId: otherOrgId } = await createOrg(
      rt,
      asUser(otherOwner),
      `VyLyInvB ${randomUUID().slice(0, 6)}`,
    );

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, accountant, member, viewer],
      ),
    );
    const defaultEntity = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [orgId],
          )
        ).rows[0]!.id,
    );
    const branchEntity = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch VyLy Inv', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id,
    );

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntity,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Un-hired Ly blocks dispatch even for owner.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'month_end_close_pack',
          month: '2026-09',
          legalEntityId: defaultEntity,
          idempotencyKey: 'inv-unhired-close-01',
        },
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LY_NOT_HIRED', status: 403 });

    // Hire Ly for both orgs.
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, billing_entitled)
         VALUES ($1, 'finance', 'active', true), ($2, 'finance', 'active', true)`,
        [orgId, otherOrgId],
      ),
    );

    // Ordinary member and viewer rejected.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'month_end_close_pack',
          month: '2026-09',
          legalEntityId: defaultEntity,
          idempotencyKey: 'inv-viewer-close-01',
        },
        { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'month_end_close_pack',
          month: '2026-09',
          legalEntityId: defaultEntity,
          idempotencyKey: 'inv-member-close-01',
        },
        { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Entity chief accountant allowed on assigned entity for month_end_close_pack only.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'month_end_close_pack',
          month: '2026-09',
          legalEntityId: defaultEntity,
          idempotencyKey: 'inv-acct-wrong-entity',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    const branchClose = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'month_end_close_pack',
        month: '2026-09',
        legalEntityId: branchEntity,
        idempotencyKey: 'inv-acct-branch-close',
      },
      { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
    );
    expect(branchClose.postedEntriesCreated).toBe(0);
    expect(branchClose.outboundSendsCreated).toBe(0);
    expect(branchClose.bankTransfersCreated).toBe(0);

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ar_reminder_drafts',
          legalEntityId: branchEntity,
          stage: 'overdue',
          idempotencyKey: 'inv-acct-ar-blocked',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'ap_payout_batch_draft',
          legalEntityId: branchEntity,
          idempotencyKey: 'inv-acct-ap-blocked',
        },
        { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org caller cannot dispatch into orgA's branch entity.
    await expect(
      rt.execute(
        VY_LY_DISPATCH_COMMAND,
        {
          kind: 'month_end_close_pack',
          month: '2026-09',
          legalEntityId: branchEntity,
          idempotencyKey: 'inv-cross-org-entity',
        },
        { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toBeDefined();
  });
});
