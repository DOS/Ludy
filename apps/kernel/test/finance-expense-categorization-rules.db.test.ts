// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for Ly self-learning expense categorization & costObject rules (Wave 31-2, Refs #13375).
// Pins: pending_approval-only detection, DB approval CHECK, RBAC/human gate, cross-regime rejection (TT133/TT99/US GAAP),
// deterministic preview_apply (never posting), cross-org RLS isolation, legal_entity_id scope, and ludy_kernel.org_purge cleanup.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

suite('Ly self-learning expense categorization & costObject rules (#13375)', () => {
  const dbName = `ludy_test_expense_cat_rules_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';
  let entityTT133 = '';
  let entityTT99 = '';
  let entityUsGaap = '';
  let vendorA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function asApp<T>(userId: string, orgId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  async function makeUser(email: string): Promise<string> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      const { rows } = await c.query<{ id: string }>('SELECT ludy_kernel.identity_resolve($1, $2, $3) AS id', ['test', randomUUID(), email]);
      return String(rows[0]?.id);
    } finally {
      await c.end();
    }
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (u: string, p: string) => {
      const url = new URL(adminUrl);
      url.username = u;
      url.password = p;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');

    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    ownerA = await makeUser('owner-a@exp-cat.test');
    memberA = await makeUser('member-a@exp-cat.test');
    viewerA = await makeUser('viewer-a@exp-cat.test');
    ownerB = await makeUser('owner-b@exp-cat.test');

    const createdA = await runtime.execute<{ orgId: string }>('kernel.org.create', { name: 'Org A Rules' }, { actor: asUser(ownerA), idempotencyKey: randomUUID() });
    orgA = createdA.orgId;
    const createdB = await runtime.execute<{ orgId: string }>('kernel.org.create', { name: 'Org B Rules' }, { actor: asUser(ownerB), idempotencyKey: randomUUID() });
    orgB = createdB.orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgA, memberA, viewerA],
      );
      entityTT133 = String(
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgA])).rows[0]?.id,
      );
      entityTT99 = String(
        (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch TT99', 'company', $2) RETURNING id`, [orgA, ownerA])).rows[0]?.id,
      );
      entityUsGaap = String(
        (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch US GAAP', 'company', $2) RETURNING id`, [orgA, ownerA])).rows[0]?.id,
      );
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01'), ($1, $3, 'us_gaap', '2026.1', '2026-01-01')`,
        [orgA, entityTT99, entityUsGaap],
      );
      vendorA = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'EVN HCMC')`, [orgA, vendorA]);
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('detects repeated corrections into pending_approval only, skips conflicts, approves via human owner, and previews without posting', async () => {
    // Viewer cannot run detect_candidates.
    await expect(
      runtime.execute(
        'finance.expense_cat_rule.detect_candidates',
        {
          legalEntityId: entityTT133,
          date: '2026-12-01',
          samples: [
            { vendorPartyId: vendorA, description: 'TT dien luc thang 10', expenseAccountCode: '6422', vatRateCode: '10' },
            { vendorPartyId: vendorA, description: 'TT dien luc thang 11', expenseAccountCode: '6422', vatRateCode: '10' },
          ],
        },
        { actor: asUser(viewerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();

    // Member can propose pending_approval candidates.
    const detected = await runtime.execute<{
      created: Array<{ id: string; expenseAccountCode: string; evidenceCount: number }>;
      skipped: Array<{ reason: string }>;
    }>(
      'finance.expense_cat_rule.detect_candidates',
      {
        legalEntityId: entityTT133,
        date: '2026-12-01',
        minOccurrences: 2,
        samples: [
          {
            vendorPartyId: vendorA,
            payee: 'EVN HCMC',
            description: 'CK TT tien dien luc T10 2026',
            expenseAccountCode: '6422',
            vatRateCode: '10',
            costObject: { kind: 'department', code: 'ops' },
            sourceRef: 'bill-10',
          },
          {
            vendorPartyId: vendorA,
            payee: 'EVN HCMC',
            description: 'CK TT tien dien luc T11 2026',
            expenseAccountCode: '6422',
            vatRateCode: '10',
            costObject: { kind: 'department', code: 'OPS' },
            sourceRef: 'bill-11',
          },
          { description: 'Phi quang cao T10', expenseAccountCode: '6421', vatRateCode: '10' },
          { description: 'Phi quang cao T11', expenseAccountCode: '6422', vatRateCode: '10' },
        ],
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    expect(detected.created).toHaveLength(1);
    expect(detected.skipped.some((s) => s.reason === 'conflicting_override')).toBe(true);
    const ruleId = detected.created[0]?.id as string;

    // Unapproved pending_approval rule never matches preview_apply.
    const beforeApproval = await runtime.query<{ matchedCount: number }>(
      'finance.expense_cat_rules.preview_apply',
      {
        legalEntityId: entityTT133,
        date: '2026-12-01',
        lines: [{ lineNo: 1, vendorPartyId: vendorA, payee: 'EVN HCMC', description: 'Tien dien luc T12' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(beforeApproval.matchedCount).toBe(0);

    // Member cannot approve; owner must approve.
    await expect(
      runtime.execute('finance.expense_cat_rule.approve', { id: ruleId, date: '2026-12-01' }, { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() }),
    ).rejects.toThrow();

    await expect(
      runtime.execute('finance.expense_cat_rule.set_enabled', { id: ruleId, enabled: true, date: '2026-12-01' }, { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() }),
    ).rejects.toThrow(/RULE_APPROVAL_REQUIRED|chờ duyệt/);

    const approved = await runtime.execute<{ status: string }>(
      'finance.expense_cat_rule.approve',
      { id: ruleId, date: '2026-12-01' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(approved.status).toBe('active');

    // Now preview_apply deterministically pre-fills expenseAccountCode, vatRateCode, and costObject without posting.
    const entriesBefore = await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])).rows[0]?.n);
    const afterApproval = await runtime.query<{
      matchedCount: number;
      lines: Array<{ matched: boolean; expenseAccountCode: string | null; vatRateCode: string | null; costObject: { kind: string; code: string } | null }>;
    }>(
      'finance.expense_cat_rules.preview_apply',
      {
        legalEntityId: entityTT133,
        date: '2026-12-01',
        lines: [{ lineNo: 1, vendorPartyId: vendorA, payee: 'EVN HCMC', description: 'Tien dien luc T12' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterApproval.matchedCount).toBe(1);
    expect(afterApproval.lines[0]).toMatchObject({
      matched: true,
      expenseAccountCode: '6422',
      vatRateCode: '10',
      costObject: { kind: 'department', code: 'OPS' },
    });
    const entriesAfter = await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])).rows[0]?.n);
    expect(entriesAfter).toBe(entriesBefore);

    // Disabling immediately stops matching.
    await runtime.execute(
      'finance.expense_cat_rule.set_enabled',
      { id: ruleId, enabled: false },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterDisable = await runtime.query<{ matchedCount: number }>(
      'finance.expense_cat_rules.preview_apply',
      {
        legalEntityId: entityTT133,
        date: '2026-12-01',
        lines: [{ lineNo: 1, vendorPartyId: vendorA, payee: 'EVN HCMC', description: 'Tien dien luc T12' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterDisable.matchedCount).toBe(0);
  });

  it('rejects cross-regime accounts across TT133, TT99, and US GAAP and blocks revenue accounts', async () => {
    // US GAAP account refused on TT133 entity.
    await expect(
      runtime.execute(
        'finance.expense_cat_rule.create',
        { legalEntityId: entityTT133, keyword: 'cloud hosting', expenseAccountCode: '6200', date: '2026-12-01' },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();

    // TT133 account refused on US GAAP entity.
    await expect(
      runtime.execute(
        'finance.expense_cat_rule.create',
        { legalEntityId: entityUsGaap, keyword: 'cloud hosting', expenseAccountCode: '6422', date: '2026-12-01' },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();

    // Valid US GAAP account succeeds on US GAAP entity.
    const usRule = await runtime.execute<{ id: string }>(
      'finance.expense_cat_rule.create',
      { legalEntityId: entityUsGaap, keyword: 'cloud hosting', expenseAccountCode: '6200', date: '2026-12-01', approveNow: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(usRule.id).toBeTruthy();

    // TT99 selling expense 6417 valid on TT99 entity, rejected on TT133 entity.
    await expect(
      runtime.execute(
        'finance.expense_cat_rule.create',
        { legalEntityId: entityTT133, keyword: 'quang cao', expenseAccountCode: '6417', date: '2026-12-01' },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();
    const tt99Rule = await runtime.execute<{ id: string }>(
      'finance.expense_cat_rule.create',
      { legalEntityId: entityTT99, keyword: 'quang cao', expenseAccountCode: '6417', date: '2026-12-01' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(tt99Rule.id).toBeTruthy();

    // Revenue account refused on expense rule.
    await expect(
      runtime.execute(
        'finance.expense_cat_rule.create',
        { legalEntityId: entityTT133, keyword: 'ban hang', expenseAccountCode: '5111', date: '2026-12-01' },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow();
  });

  it('enforces DB approval CHECK, cross-org RLS isolation, and org_purge cleanup', async () => {
    // DB CHECK refuses status='active' without approved_by and approved_at.
    await expect(
      asApp(ownerA, orgA, (c) =>
        c.query(
          `INSERT INTO ludy_finance.expense_categorization_rule
             (org_id, keyword, regime, expense_account_code, status, created_by)
           VALUES ($1, 'bypass test', 'tt133', '6422', 'active', $2)`,
          [orgA, ownerA],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Org B cannot see Org A rules under RLS.
    const visibleToB = await asApp(ownerB, orgB, async (c) => {
      const { rows } = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.expense_categorization_rule WHERE org_id = $1', [orgA]);
      return Number(rows[0]?.n ?? '0');
    });
    expect(visibleToB).toBe(0);

    // Purge includes ludy_finance.expense_categorization_rule in function definition.
    const hasPurge = await admin(async (c) => {
      const { rows } = await c.query<{ ok: boolean }>(
        `SELECT pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::regprocedure) LIKE '%ludy_finance.expense_categorization_rule%' AS ok`,
      );
      return Boolean(rows[0]?.ok);
    });
    expect(hasPurge).toBe(true);

    // Verify worker org_purge actually deletes rows for an offboarded org (with retention 0).
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_finance.expense_categorization_rule (org_id, keyword, regime, expense_account_code, status, created_by) VALUES ($1, 'purge me', 'tt133', '6422', 'pending_approval', $2)`, [orgB, ownerB]);
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding', offboarding_at = pg_catalog.now() - interval '60 days' WHERE org_id = $1`, [orgB]);
    });
    const wc = new pg.Client({ connectionString: workerUrl });
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid, $2::text)', [orgB, 'org_purge']);
      const purged = await wc.query<{ outcome: string }>('SELECT outcome FROM ludy_kernel.org_purge(30)');
      expect(purged.rows[0]?.outcome).toBe('purged');
      await wc.query('COMMIT');
    } finally {
      await wc.end();
    }
    const left = await admin(async (c) => {
      const { rows } = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.expense_categorization_rule WHERE org_id = $1', [orgB]);
      return Number(rows[0]?.n ?? '0');
    });
    expect(left).toBe(0);
  });
});
