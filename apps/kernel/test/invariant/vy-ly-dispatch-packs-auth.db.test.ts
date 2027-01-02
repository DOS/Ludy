// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained authorization, hiring-gate, RBAC, entity-scope, non-user actor, cross-org
// isolation, and zero-side-effect invariant suite for ALL Finance Vy -> Ly Packs #2-#14 (#14521).
// Additive sibling to vy-ly-dispatch-auth.db.test.ts (which covers Pack #1 fully and Packs #2-#3
// partially). Covers every pack kind in VY_LY_DISPATCH_KINDS beyond month_end_close_pack:
//   2. ar_reminder_drafts
//   3. ap_payout_batch_draft
//   4. tax_risk_audit_brief
//   5. recurring_expense_draft_pack
//   6. vat_tie_audit_brief
//   7. bank_unmatched_triage_pack
//   8. books_health_and_unusual_entries_pack
//   9. bad_debt_and_cash_forecast_pack
//  10. cit_evidence_and_expense_variance_pack
//  11. working_capital_and_inventory_health_pack
//  12. tax_filing_and_purchase_reconcile_pack
//  13. close_intelligence_and_cap_guard_pack
//  14. reconciliation_requests_and_sync_health_pack
// Verifies under real PostgreSQL ludy_app / ludy_worker:
// - Un-hired Ly blocks dispatch with 403 LY_NOT_HIRED even for owner.
// - Disabled Ly blocks dispatch with 403 LY_DISABLED even for owner.
// - Ordinary member and viewer are rejected with 403 FORBIDDEN.
// - Entity-scoped finance.entity_chief_accountant is rejected across Packs #2-#14
//   (403 LEGAL_ENTITY_NOT_ALLOWED on unassigned default entity, 403 FORBIDDEN on assigned branch;
//   Pack #1 month_end_close_pack remains allowed on the assigned branch).
// - Non-user and restricted actors are rejected with 403 FORBIDDEN: system actor (workerRt),
//   real member_vy agent run (memberVyRuntime), company and member MCP grants, extension token,
//   partner grant, and meeting bot facet.
// - Cross-org callers cannot dispatch into another org's default or branch legal entity
//   (403 LEGAL_ENTITY_NOT_ALLOWED).
// - Zero posted entries, outbound sends, bank transfers, review marks, filing/sync rows across
//   all denied calls and all owner/admin baseline dispatches; denied calls create zero proposals.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own DB.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  VY_LY_DISPATCH_COMMAND,
  VY_LY_DISPATCH_KINDS,
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  type VyLyDispatchInput,
  type VyLyDispatchResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  memberVyRuntime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const PACK_MONTH = '2026-09';
const PACK_AS_OF = '2026-09-15';

type Pack2To14Kind = Exclude<(typeof VY_LY_DISPATCH_KINDS)[number], 'month_end_close_pack'>;

interface PackSpec {
  readonly num: number;
  readonly kind: Pack2To14Kind;
  readonly buildInput: (legalEntityId: string, idempotencyKey: string) => VyLyDispatchInput;
}

const PACKS_2_TO_14: readonly PackSpec[] = [
  {
    num: 2,
    kind: 'ar_reminder_drafts',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'ar_reminder_drafts',
      stage: 'overdue',
      asOfDate: PACK_AS_OF,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 3,
    kind: 'ap_payout_batch_draft',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'ap_payout_batch_draft',
      asOfDate: PACK_AS_OF,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 4,
    kind: 'tax_risk_audit_brief',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'tax_risk_audit_brief',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 5,
    kind: 'recurring_expense_draft_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'recurring_expense_draft_pack',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 6,
    kind: 'vat_tie_audit_brief',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'vat_tie_audit_brief',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 7,
    kind: 'bank_unmatched_triage_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'bank_unmatched_triage_pack',
      asOfDate: PACK_AS_OF,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 8,
    kind: 'books_health_and_unusual_entries_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'books_health_and_unusual_entries_pack',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 9,
    kind: 'bad_debt_and_cash_forecast_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'bad_debt_and_cash_forecast_pack',
      asOfDate: PACK_AS_OF,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 10,
    kind: 'cit_evidence_and_expense_variance_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'cit_evidence_and_expense_variance_pack',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 11,
    kind: 'working_capital_and_inventory_health_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'working_capital_and_inventory_health_pack',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 12,
    kind: 'tax_filing_and_purchase_reconcile_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      period: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 13,
    kind: 'close_intelligence_and_cap_guard_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'close_intelligence_and_cap_guard_pack',
      month: PACK_MONTH,
      legalEntityId,
      idempotencyKey,
    }),
  },
  {
    num: 14,
    kind: 'reconciliation_requests_and_sync_health_pack',
    buildInput: (legalEntityId, idempotencyKey) => ({
      kind: 'reconciliation_requests_and_sync_health_pack',
      legalEntityId,
      idempotencyKey,
    }),
  },
];

const SIDE_EFFECT_TABLES = [
  'ludy_finance.journal_entry',
  'ludy_finance.cash_voucher',
  'ludy_finance.payment_reminder_log',
  'ludy_finance.disbursement_batch',
  'ludy_finance.disbursement_batch_item',
  'ludy_finance.entry_review_mark',
  'ludy_finance.balance_confirmation_request',
  'ludy_finance.document_request',
  'ludy_finance.tax_filing_receipt',
  'ludy_finance.vat_return_filed',
  'ludy_finance.misa_amis_push',
] as const;

type SideEffectSnapshot = Record<string, number>;

suite('finance.vy_ly.dispatch Packs #2-#14 auth, actor, and tenancy invariants (#14521)', () => {
  const dbName = `ludy_inv_vy_ly_packs_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Vy MCP Test',
      scopes: ['ludy.read'],
      kind: 'company',
    },
  });
  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Member MCP Test',
      scopes: ['ludy.read'],
      kind: 'member',
    },
  });
  const extensionActor = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    extension: {
      tokenId: randomUUID(),
      scopes: ['meetings.record'],
      client: 'extension',
    },
  });
  const partnerActor = (userId: string, orgId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    partner: {
      grantId: randomUUID(),
      orgId,
      clientId: 'partner-client-test',
      scopes: ['finance:partner:read'],
    },
  });
  const botActor = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    bot: {
      sessionId: randomUUID(),
      meetingId: randomUUID(),
    },
  });

  const mkKey = (tag: string, packNum: number): string =>
    `inv14521-p${packNum}-${tag}-${randomUUID().slice(0, 8)}`;

  async function expectRefused(
    promise: Promise<unknown>,
    status: number,
    code?: string,
    label?: string,
  ): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err, label).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status, label).toBe(status);
      if (code !== undefined) {
        expect(de.code, label).toBe(code);
      }
      return de;
    }
    throw new Error(
      `Expected DomainError(${status}${code ? `, ${code}` : ''}) for ${label ?? 'call'} but resolved`,
    );
  }

  async function snapshotTables(
    orgId: string,
    includeProposals: boolean,
  ): Promise<SideEffectSnapshot> {
    const tables: readonly string[] = includeProposals
      ? [...SIDE_EFFECT_TABLES, 'ludy_kernel.proposal']
      : SIDE_EFFECT_TABLES;
    const snap: SideEffectSnapshot = {};
    for (const table of tables) {
      const res = await adminPool.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ${table} WHERE org_id = $1`,
        [orgId],
      );
      snap[table] = Number(res.rows[0]?.cnt ?? '0');
    }
    return snap;
  }

  const person = (name: string) =>
    upsertIdentity(createDb(appPool), {
      issuer: 'inv-vy-ly-packs-14521',
      subject: `${name}-${randomUUID()}`,
      email: `${name}-${randomUUID().slice(0, 8)}@vy-ly-packs-inv.test`,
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
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, dbIds);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    await dropTestDatabase(ADMIN as string, dbName);
  });

  it('covers all 13 Finance Vy -> Ly packs beyond month_end_close_pack', () => {
    expect(PACKS_2_TO_14).toHaveLength(13);
    const covered = new Set<string>(['month_end_close_pack', ...PACKS_2_TO_14.map((p) => p.kind)]);
    expect(covered).toEqual(new Set(VY_LY_DISPATCH_KINDS));
  });

  it('enforces hiring gate, RBAC, entity scope, non-user actors, cross-org isolation, and zero side effects across Packs #2-#14', async () => {
    // Fresh owners keep each user strictly under org_create_per_day = 5.
    const owner = await person('owner-a');
    const admin = await person('admin-a');
    const accountant = await person('acct-a');
    const member = await person('member-a');
    const viewer = await person('viewer-a');
    const otherOwner = await person('owner-b');

    const { orgId } = await createOrg(rt, asUser(owner), `VyLyPacksA ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(
      rt,
      asUser(otherOwner),
      `VyLyPacksB ${randomUUID().slice(0, 6)}`,
    );

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, accountant, member, viewer],
    );

    const defaultEntity = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgId],
      )
    ).rows[0]!.id;

    const branchEntity = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Branch VyLy Packs Inv', 'branch', $2) RETURNING id`,
        [orgId, owner],
      )
    ).rows[0]!.id;

    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: accountant,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntity,
      },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`,
      [orgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP Test', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP Test', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [orgId, memberGrantId, owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );

    const startedVyRun = await workerRt.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: owner, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId },
    );
    const vyRt = memberVyRuntime(workerRt, orgId, {
      agentId: startedVyRun.agentId,
      runId: startedVyRun.runId,
    });

    const beforeDeniedOrgA = await snapshotTables(orgId, true);
    const beforeDeniedOrgB = await snapshotTables(otherOrgId, true);

    // 1. Un-hired Ly blocks all Packs #2-#14 even for owner.
    for (const pack of PACKS_2_TO_14) {
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('unhired', pack.num)),
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'LY_NOT_HIRED',
        `Pack #${pack.num} (${pack.kind}) unhired owner`,
      );
    }

    // 2. Disabled Ly blocks all Packs #2-#14 even for owner.
    await adminPool.query(
      `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, billing_entitled)
       VALUES ($1, 'finance', 'paused', true), ($2, 'finance', 'active', true)`,
      [orgId, otherOrgId],
    );
    for (const pack of PACKS_2_TO_14) {
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('disabled', pack.num)),
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'LY_DISABLED',
        `Pack #${pack.num} (${pack.kind}) disabled owner`,
      );
    }

    // Activate Ly for orgA as well.
    await adminPool.query(
      `UPDATE ludy_kernel.org_coworker_entitlement
       SET status = 'active'
       WHERE org_id = $1 AND coworker_key = 'finance'`,
      [orgId],
    );

    // 3. Denied roles, entity-scoped accountant, non-user/restricted actors, and cross-org callers.
    for (const pack of PACKS_2_TO_14) {
      // Viewer & ordinary member rejected.
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('viewer', pack.num)),
          { actor: asUser(viewer), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) viewer`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('member', pack.num)),
          { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) member`,
      );

      // Entity-scoped chief accountant rejected on both unassigned default and assigned branch.
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('acct-def', pack.num)),
          { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'LEGAL_ENTITY_NOT_ALLOWED',
        `Pack #${pack.num} (${pack.kind}) accountant unassigned default entity`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(branchEntity, mkKey('acct-br', pack.num)),
          { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) accountant assigned branch entity`,
      );

      // Non-user and restricted actors rejected.
      await expectRefused(
        workerRt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('sys', pack.num)),
          { actor: { type: 'system', component: 'vy-ly-inv-test' }, orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) system actor`,
      );
      await expectRefused(
        vyRt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('mvy', pack.num)),
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) member_vy agent actor`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('cmcp', pack.num)),
          { actor: companyMcp(owner, companyGrantId), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) company MCP actor`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('mmcp', pack.num)),
          { actor: memberMcp(owner, memberGrantId), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) member MCP actor`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('ext', pack.num)),
          { actor: extensionActor(owner), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) extension token actor`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('partner', pack.num)),
          { actor: partnerActor(owner, orgId), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) partner grant actor`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('bot', pack.num)),
          { actor: botActor(owner), orgId, idempotencyKey: randomUUID() },
        ),
        403,
        'FORBIDDEN',
        `Pack #${pack.num} (${pack.kind}) bot facet actor`,
      );

      // Cross-org isolation: otherOwner cannot dispatch into orgA's default or branch entity.
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(defaultEntity, mkKey('xorg-def', pack.num)),
          { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: randomUUID() },
        ),
        403,
        'LEGAL_ENTITY_NOT_ALLOWED',
        `Pack #${pack.num} (${pack.kind}) cross-org default entity`,
      );
      await expectRefused(
        rt.execute(
          VY_LY_DISPATCH_COMMAND,
          pack.buildInput(branchEntity, mkKey('xorg-br', pack.num)),
          { actor: asUser(otherOwner), orgId: otherOrgId, idempotencyKey: randomUUID() },
        ),
        403,
        'LEGAL_ENTITY_NOT_ALLOWED',
        `Pack #${pack.num} (${pack.kind}) cross-org branch entity`,
      );
    }

    // All denied calls must leave zero side effects and zero proposals in either org.
    expect(await snapshotTables(orgId, true)).toEqual(beforeDeniedOrgA);
    expect(await snapshotTables(otherOrgId, true)).toEqual(beforeDeniedOrgB);

    // Confirm entity-scoped accountant remains allowed for Pack #1 on assigned branch only.
    const pack1Branch = await rt.execute<VyLyDispatchResult>(
      VY_LY_DISPATCH_COMMAND,
      {
        kind: 'month_end_close_pack',
        month: PACK_MONTH,
        legalEntityId: branchEntity,
        idempotencyKey: mkKey('acct-p1', 1),
      },
      { actor: asUser(accountant), orgId, idempotencyKey: randomUUID() },
    );
    expect(pack1Branch.postedEntriesCreated).toBe(0);
    expect(pack1Branch.outboundSendsCreated).toBe(0);
    expect(pack1Branch.bankTransfersCreated).toBe(0);

    // 4. Positive baseline: owner (defaultEntity) and admin (branchEntity) succeed with draft-only
    //    semantics and zero posted/sent/transferred side effects across Packs #2-#14.
    const beforeBaselineOrgA = await snapshotTables(orgId, false);
    const beforeBaselineOrgB = await snapshotTables(otherOrgId, true);
    const createdProposalIds: string[] = [];

    for (const pack of PACKS_2_TO_14) {
      const ownerRes = await rt.execute<VyLyDispatchResult>(
        VY_LY_DISPATCH_COMMAND,
        pack.buildInput(defaultEntity, mkKey('owner-ok', pack.num)),
        { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      expect(ownerRes.kind).toBe(pack.kind);
      expect(ownerRes.legalEntityId).toBe(defaultEntity);
      expect(['prepared', 'empty']).toContain(ownerRes.status);
      expect(ownerRes.postedEntriesCreated).toBe(0);
      expect(ownerRes.outboundSendsCreated).toBe(0);
      expect(ownerRes.bankTransfersCreated).toBe(0);
      expect(ownerRes.requiresHumanApproval).toBe(true);
      expect(ownerRes.tainted).toBe(true);
      createdProposalIds.push(...ownerRes.createdProposalIds);

      const adminRes = await rt.execute<VyLyDispatchResult>(
        VY_LY_DISPATCH_COMMAND,
        pack.buildInput(branchEntity, mkKey('admin-ok', pack.num)),
        { actor: asUser(admin), orgId, idempotencyKey: randomUUID() },
      );
      expect(adminRes.kind).toBe(pack.kind);
      expect(adminRes.legalEntityId).toBe(branchEntity);
      expect(['prepared', 'empty']).toContain(adminRes.status);
      expect(adminRes.postedEntriesCreated).toBe(0);
      expect(adminRes.outboundSendsCreated).toBe(0);
      expect(adminRes.bankTransfersCreated).toBe(0);
      expect(adminRes.requiresHumanApproval).toBe(true);
      expect(adminRes.tainted).toBe(true);
      createdProposalIds.push(...adminRes.createdProposalIds);
    }

    // Zero writes to any posting, outbound send, transfer, review mark, filing, or sync table.
    expect(await snapshotTables(orgId, false)).toEqual(beforeBaselineOrgA);
    expect(await snapshotTables(otherOrgId, true)).toEqual(beforeBaselineOrgB);

    // Any created proposals are strictly tainted, pending draft acknowledgments in orgA.
    if (createdProposalIds.length > 0) {
      const proposals = await adminPool.query<{
        id: string;
        org_id: string;
        kind: string;
        command: string;
        status: string;
        tainted: boolean;
      }>(
        `SELECT id, org_id, kind, command, status, tainted
         FROM ludy_kernel.proposal
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, createdProposalIds],
      );
      expect(proposals.rows).toHaveLength(createdProposalIds.length);
      for (const row of proposals.rows) {
        expect(row.org_id).toBe(orgId);
        expect(row.kind).toBe(VY_LY_DRAFT_PROPOSAL_KIND);
        expect(row.command).toBe(VY_LY_DRAFT_ACK_COMMAND);
        expect(row.status).toBe('pending');
        expect(row.tainted).toBe(true);
      }
    }
  });
});
