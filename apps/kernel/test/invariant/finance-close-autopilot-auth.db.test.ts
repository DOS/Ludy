// SPDX-License-Identifier: AGPL-3.0-only
// Authorization and legal-entity isolation invariants for Wave 31-1 Ly Auto-Close Autopilot (#13374):
// - finance.close.autopilot_prepare rejects viewer and ordinary member actors (FORBIDDEN).
// - A finance.entity_chief_accountant holder may prepare only its assigned legal entity, never another.
// - A cross-org caller cannot prepare another organization's entity.
// - Preparing creates zero posted journal entries (requires human R3 approval).
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CLOSE_AUTOPILOT_PREPARE_COMMAND,
  CLOSE_AUTOPILOT_PREVIEW_COMMAND,
  type FinanceCloseAutopilotPrepareResult,
  type FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import {
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.close.autopilot authorization & entity scope invariants (#13374)', () => {
  const dbName = `ludy_inv_close_autopilot_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${name}-${randomUUID().slice(0, 8)}@autopilot-inv.test`,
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

  it('rejects viewer/member, scopes entity chief accountant to assigned entity, and isolates cross-org callers', async () => {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `InvA ${randomUUID().slice(0, 6)}`);
    const accountant = await person('acct');
    const member = await person('member');
    const viewer = await person('viewer');
    const otherOwner = await person('other');
    const { orgId: otherOrgId } = await createOrg(
      rt,
      asUser(otherOwner),
      `InvB ${randomUUID().slice(0, 6)}`,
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
        ).rows[0]?.id as string,
    );
    const branchEntity = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch Inv', 'branch', $2) RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]?.id as string,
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

    const prepare = (userId: string, targetOrg: string, legalEntityId: string) =>
      rt.execute<FinanceCloseAutopilotPrepareResult>(
        CLOSE_AUTOPILOT_PREPARE_COMMAND,
        { month: '2026-09', legalEntityId },
        { actor: asUser(userId), orgId: targetOrg, idempotencyKey: randomUUID() },
      );

    await expect(prepare(viewer, orgId, defaultEntity)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(prepare(member, orgId, defaultEntity)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Entity-scoped chief accountant cannot prepare an unassigned entity.
    await expect(prepare(accountant, orgId, defaultEntity)).rejects.toMatchObject({
      status: 403,
      code: 'LEGAL_ENTITY_NOT_ALLOWED',
    });
    // Assigned entity succeeds with zero posted journal entries.
    const branchRun = await prepare(accountant, orgId, branchEntity);
    expect(branchRun.postedEntriesCreated).toBe(0);
    expect(branchRun.requiresHumanApproval).toBe(true);

    // Cross-org caller cannot preview or prepare orgA's entities.
    await expect(
      rt.execute<FinanceCloseAutopilotPreviewResult>(
        CLOSE_AUTOPILOT_PREVIEW_COMMAND,
        { month: '2026-09', legalEntityId: branchEntity },
        { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toBeDefined();
    await expect(prepare(otherOwner, otherOrgId, branchEntity)).rejects.toBeDefined();
  });
});
