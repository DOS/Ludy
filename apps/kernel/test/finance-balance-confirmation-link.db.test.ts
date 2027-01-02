// SPDX-License-Identifier: AGPL-3.0-only
// Wave 5B-1 (#9888, parent #9885): DB + HTTP edge + CORS + Audit R7 le_scope issuer revocation
// + autonomous deterministic Ly discrepancy triage tests for Online Balance Confirmation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  BALANCE_CONFIRMATION_TOKEN_PATTERN,
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_DRAFT_REDACTED_TITLE,
  type BalanceConfirmationRow,
} from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, summarizeBalanceDisputeWithAi } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { BALANCE_CONFIRM_TOKEN_HEADER } from '../src/balance-confirm-link.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-balance-confirm-link-0123456789';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const suite = ADMIN ? describe : describe.skip;

suite('finance online balance confirmation link & Ly triage (#9888)', () => {
  const dbName = `ludy_balconfirm_${randomUUID().slice(0, 8)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let store: MemoryStore;
  let app: ReturnType<typeof createHttpApp>;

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

  async function setupOrg(label: string): Promise<{ orgId: string; ownerId: string; legalEntityId: string; partyId: string }> {
    const ownerId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@test.local`,
      name: label,
    });
    const { orgId } = await createOrg(rt, asUser(ownerId), `Org ${label} ${randomUUID().slice(0, 6)}`);
    const { legalEntityId, partyId } = await admin(async (c) => {
      const le = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
        [orgId],
      );
      const entityId = le.rows[0]!.id;
      const party = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code)
         VALUES ($1, 'organization', $2, '0109998887')
         RETURNING id`,
        [orgId, `Cong ty Doi Tac ${label}`],
      );
      const pId = party.rows[0]!.id;
      // Seed an AR 131 journal entry inside one transaction so deferred balance check sees both lines
      await c.query('BEGIN');
      try {
        const je = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, '2026-10-10', 'Ban hang HD001', 'finance.purchase_document', $3)
           RETURNING id`,
          [orgId, entityId, randomUUID()],
        );
        const jeId = je.rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, party_id, debit, credit)
           VALUES
             ($1, $2, $3, 1, '131', $4, '10000000', '0'),
             ($1, $2, $3, 2, '5111', NULL, '0', '10000000')`,
          [orgId, entityId, jeId, pId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
      return { legalEntityId: entityId, partyId: pId };
    });
    return { orgId, ownerId, legalEntityId, partyId };
  }

  async function postView(body: unknown, query = '') {
    return app.request(`/api/finance/balance-confirm/view${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function postRespond(params: { token?: string; body: unknown; omitHeader?: boolean }) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (!params.omitHeader && params.token !== undefined) {
      headers[BALANCE_CONFIRM_TOKEN_HEADER] = params.token;
    }
    return app.request('/api/finance/balance-confirm/respond', {
      method: 'POST',
      headers,
      body: JSON.stringify(params.body),
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const u = new URL(ADMIN as string);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 5 });
    db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 5 });

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    store = new MemoryStore();
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      CORS_ALLOWED_ORIGINS: 'https://app.example.test',
    });
    const authenticate = createAuthenticator(config, db);
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate,
      pool,
      aiEnabled: false,
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => {});
    await workerPool?.end().catch(() => {});
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      try {
        await root.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await root.end();
      }
    }
  });

  it('creates frozen snapshot, serves /view with security headers, confirms once, and blocks replay (409)', async () => {
    const { orgId, ownerId, legalEntityId, partyId } = await setupOrg('confirm');

    const created = await rt.execute<{ id: string; confirmToken: string; linkExpiresAt: string }>(
      'finance.balance_confirmation.create',
      {
        legalEntityId,
        partyId,
        direction: '131',
        fromDate: '2026-10-01',
        asOfDate: '2026-10-31',
        note: 'Vui long xac nhan so du cuoi thang 10',
      },
      { actor: asUser(ownerId), orgId },
    );

    expect(created.confirmToken).toMatch(BALANCE_CONFIRMATION_TOKEN_PATTERN);

    // list and get must never return link_token_hash
    const listed = await rt.query<Array<Record<string, unknown>>>(
      'finance.balance_confirmation.list',
      { legalEntityId },
      { actor: asUser(ownerId), orgId },
    );
    expect(listed.length).toBe(1);
    expect(listed[0]).not.toHaveProperty('link_token_hash');
    expect(listed[0]).not.toHaveProperty('linkTokenHash');
    expect(listed[0]!.closingBalance).toBe('10000000');

    // mark_sent transitions draft -> sent
    await rt.execute('finance.balance_confirmation.mark_sent', { requestId: created.id }, { actor: asUser(ownerId), orgId });

    // Query-string token must be refused with opaque 404
    const qsRes = await postView({ token: created.confirmToken }, `?token=${created.confirmToken}`);
    expect(qsRes.status).toBe(404);

    // Valid /view returns 200, security headers, zero internal IDs, transitions to viewed
    const viewRes = await postView({ token: created.confirmToken });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(viewRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const viewBody = (await viewRes.json()) as Record<string, unknown>;
    expect(viewBody.status).toBe('viewed');
    expect(viewBody.closingBalance).toBe('10000000');
    expect(viewBody.direction).toBe('131');
    expect(viewBody).not.toHaveProperty('id');
    expect(viewBody).not.toHaveProperty('orgId');
    expect(viewBody).not.toHaveProperty('partyId');
    expect(viewBody).not.toHaveProperty('legalEntityId');
    expect(viewBody).not.toHaveProperty('link_token_hash');

    // Missing header token on /respond -> opaque 404
    const noHeaderRes = await postRespond({
      omitHeader: true,
      body: { decision: 'confirmed', responderName: 'Nguyen Van A' },
    });
    expect(noHeaderRes.status).toBe(404);

    // Valid confirm -> 200
    const confirmRes = await postRespond({
      token: created.confirmToken,
      body: { decision: 'confirmed', responderName: 'Nguyen Van A' },
    });
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as { recorded: boolean; status: string };
    expect(confirmBody.recorded).toBe(true);
    expect(confirmBody.status).toBe('confirmed');

    // Audit event recorded with actor_type='system', actor_id=NULL
    const auditRow = await admin(async (c) => {
      const r = await c.query<{ actor_type: string; actor_id: string | null }>(
        `SELECT actor_type, actor_id FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.balance_confirmation.public_respond' AND target_id = $2`,
        [orgId, created.id],
      );
      return r.rows[0];
    });
    expect(auditRow?.actor_type).toBe('system');
    expect(auditRow?.actor_id).toBeNull();

    // Replay -> 409 BALANCE_CONFIRMATION_ALREADY_RESPONDED
    const replayRes = await postRespond({
      token: created.confirmToken,
      body: { decision: 'confirmed', responderName: 'Nguyen Van B' },
    });
    expect(replayRes.status).toBe(409);
    const replayBody = (await replayRes.json()) as { code: string };
    expect(replayBody.code).toBe('BALANCE_CONFIRMATION_ALREADY_RESPONDED');
  });

  it('handles dispute flow, emits outbox event, and runs deterministic Ly triage with zero auto-booking', async () => {
    const { orgId, ownerId, legalEntityId, partyId } = await setupOrg('dispute');

    // Seed an open unbooked bank_line matching the 2,500,000 VND delta
    const bankLineId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
         VALUES ($1, $2, '1121', $3, 1, '2026-10-28', '2500000', 'CK thanh toan mot phan HD001')
         RETURNING id`,
        [orgId, legalEntityId, randomUUID()],
      );
      return r.rows[0]!.id;
    });

    const created = await rt.execute<{ id: string; confirmToken: string }>(
      'finance.balance_confirmation.create',
      {
        legalEntityId,
        partyId,
        direction: '131',
        fromDate: '2026-10-01',
        asOfDate: '2026-10-31',
      },
      { actor: asUser(ownerId), orgId },
    );

    // Dispute without note -> 422
    const noNoteRes = await postRespond({
      token: created.confirmToken,
      body: { decision: 'disputed', responderName: 'Tran Thi B', disputeClaimedAmount: '7500000' },
    });
    expect(noNoteRes.status).toBe(422);

    // Valid dispute -> 200 + outbox event
    const disputeRes = await postRespond({
      token: created.confirmToken,
      body: {
        decision: 'disputed',
        responderName: 'Tran Thi B',
        disputeNote: 'Chung toi da chuyen khoan 2,500,000 ngay 28/10 cho HD001',
        disputeClaimedAmount: '7500000',
      },
    });
    expect(disputeRes.status).toBe(200);

    // Outbox event 'finance.balance_confirmation.disputed' must exist
    const outboxRow = await admin(async (c) => {
      const r = await c.query<{ type: string; payload: { requestId: string } }>(
        `SELECT type, payload FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'finance.balance_confirmation.disputed'`,
        [orgId],
      );
      return r.rows[0];
    });
    expect(outboxRow?.type).toBe('finance.balance_confirmation.disputed');
    expect(outboxRow?.payload.requestId).toBe(created.id);

    // Run deterministic Ly triage as system actor (AI off)
    const jeBefore = await admin(async (c) => {
      const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`, [orgId]);
      return Number(r.rows[0]!.n);
    });

    const triage = await workerRt.execute<{
      delta: string | null;
      matches: Array<{ source: string; id: string; matchReason: string }>;
      deterministicSummary: string;
      aiUsed: boolean;
    }>(
      'finance.balance_confirmation.triage_dispute',
      { requestId: created.id },
      { actor: { type: 'system', component: 'finance.balance_confirmation' }, orgId },
    );

    expect(triage.delta).toBe('-2500000');
    expect(triage.aiUsed).toBe(false);
    expect(triage.matches.some((m) => m.source === 'bank_line' && m.id === bankLineId && m.matchReason === 'exact_delta')).toBe(true);
    expect(triage.deterministicSummary).toContain('Không tự động hạch toán');

    // Vy -> Ly draft proposals must never be scanned or surfaced in dispute triage (#14310).
    const vyLyPropId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors, legal_entity_id)
         VALUES ($1, $2, $3, $4, 'pending', 'Vy -> Ly: Nhap nhac no SECRET 2500000 VND', $5::jsonb, ARRAY[$6]::uuid[], '[]'::jsonb, $7)`,
        [
          orgId,
          vyLyPropId,
          VY_LY_DRAFT_PROPOSAL_KIND,
          VY_LY_DRAFT_ACK_COMMAND,
          JSON.stringify({ totalAmount: '2500000' }),
          ownerId,
          legalEntityId,
        ],
      ),
    );
    const triageWithDraft = await workerRt.execute<{
      matches: Array<{ source: string; id: string; matchReason: string }>;
      deterministicSummary: string;
    }>(
      'finance.balance_confirmation.triage_dispute',
      { requestId: created.id },
      { actor: { type: 'system', component: 'finance.balance_confirmation' }, orgId },
    );
    expect(triageWithDraft.matches.some((m) => m.id === vyLyPropId)).toBe(false);
    expect(triageWithDraft.deterministicSummary).not.toContain('SECRET');

    // Verify zero auto-booking
    const jeAfter = await admin(async (c) => {
      const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`, [orgId]);
      return Number(r.rows[0]!.n);
    });
    expect(jeAfter).toBe(jeBefore);

    // Verify optional PII-shielded AI summary helper masks & restores cleanly
    let seenPrompt = '';
    const aiText = await summarizeBalanceDisputeWithAi(
      {
        entityName: 'Cong ty A',
        entityTaxCode: '0101234567',
        partyName: 'Cong ty Doi Tac dispute',
        partyTaxCode: '0109998887',
        direction: '131',
        bookClosingBalance: '10000000',
        claimedAmount: '7500000',
        delta: '-2500000',
        disputeNote: 'Da thanh toan 2,500,000',
        deterministicSummary: triage.deterministicSummary,
        matches: [],
      },
      async (prompt) => {
        seenPrompt = prompt;
        return 'Kế toán kiểm tra sao kê ngày 28/10 và xác nhận với đối tác.';
      },
    );
    expect(seenPrompt).not.toContain('0109998887');
    expect(seenPrompt).not.toContain('Cong ty A');
    expect(seenPrompt).not.toContain('Cong ty Doi Tac dispute');
    expect(aiText).toContain('Kế toán kiểm tra');
  });

  it('enforces Audit R7 role_assignment le_scope issuer revocation, link rotate/revoke, and CORS preflight', async () => {
    const { orgId, ownerId, legalEntityId, partyId } = await setupOrg('lescope');

    // Create a second legal entity and a scoped member assigned to legalEntityId
    const { memberId, entity2Id } = await admin(async (c) => {
      const u = await upsertIdentity(db, {
        issuer: ISSUER,
        subject: randomUUID(),
        email: `member-le-${randomUUID().slice(0, 8)}@test.local`,
        name: 'Scoped Member',
      });
      const le2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Entity 2', 'branch', $2)
         RETURNING id`,
        [orgId, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgId, u],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, u, legalEntityId, ownerId],
      );
      return { memberId: u, entity2Id: le2.rows[0]!.id };
    });

    const created = await rt.execute<{ id: string; confirmToken: string }>(
      'finance.balance_confirmation.create',
      {
        legalEntityId,
        partyId,
        direction: '131',
        fromDate: '2026-10-01',
        asOfDate: '2026-10-31',
      },
      { actor: asUser(memberId), orgId },
    );

    // Works while member has le_scope on legalEntityId
    expect((await postView({ token: created.confirmToken })).status).toBe(200);

    // Revoke member's le_scope on legalEntityId by moving assignment to entity2Id
    await admin(async (c) => {
      await c.query(
        `DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2`,
        [orgId, memberId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, memberId, entity2Id, ownerId],
      );
    });

    // Both /view and /respond must immediately return opaque 404
    expect((await postView({ token: created.confirmToken })).status).toBe(404);
    expect(
      (
        await postRespond({
          token: created.confirmToken,
          body: { decision: 'confirmed', responderName: 'Tester' },
        })
      ).status,
    ).toBe(404);

    // CORS preflight allows x-balance-confirm-token
    const preflight = await app.request('/api/finance/balance-confirm/respond', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': `content-type, ${BALANCE_CONFIRM_TOKEN_HEADER}`,
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
    expect((preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase()).toContain(BALANCE_CONFIRM_TOKEN_HEADER);
  });

  it('bounds triage_dispute bank_line scan by value_date and applies openBankLine reversal, counter-line, and payout predicates (#9985)', async () => {
    const { orgId, ownerId, legalEntityId, partyId } = await setupOrg('triage-r8');

    const { staleLineId, counterLineId, payoutLineId, reversedVoucherLineId } = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const importId = randomUUID();
        const insertLine = async (pos: number, valueDate: string, desc: string): Promise<string> => {
          const r = await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
             VALUES ($1, $2, '1121', $3, $4, $5::date, '2500000', $6)
             RETURNING id`,
            [orgId, legalEntityId, importId, pos, valueDate, desc],
          );
          return r.rows[0]!.id;
        };

        // 1. Stale bank line older than from_date (2026-10-01) - 90 days -> must be excluded by lower bound
        const staleId = await insertLine(1, '2026-06-01', 'CK cu ngoai cua so 90 ngay');

        // 2. Counter bank line of an unreversed cash_voucher -> must be excluded by openBankLine
        const ownLineForPair = await insertLine(2, '2026-10-12', 'Chuyen noi bo goc');
        const counterId = await insertLine(3, '2026-10-12', 'Chuyen noi bo doi ung');
        const pairVoucherId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, bank_line_id, counter_bank_line_id)
           VALUES ($1, $2, $3, 'bank_debit', 1, '2026-10-12', '1121', 'Chuyen noi bo', '2500000', $4, $5)`,
          [orgId, pairVoucherId, legalEntityId, ownLineForPair, counterId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-10-12', 'Chuyen noi bo', 'finance.cash_voucher', $4)`,
          [orgId, randomUUID(), legalEntityId, pairVoucherId],
        );

        // 3. Bank line settled by an unreversed marketplace payout journal_voucher -> must be excluded
        const payoutId = await insertLine(4, '2026-10-14', 'Thanh toan san TMDD');
        const payoutJvId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_voucher (org_id, id, legal_entity_id, number, voucher_date, description, payout_bank_line_id, payout_settlement_id, proposal_id)
           VALUES ($1, $2, $3, 1, '2026-10-14', 'Doi soat san', $4, $5, $6)`,
          [orgId, payoutJvId, legalEntityId, payoutId, randomUUID(), randomUUID()],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-10-14', 'Doi soat san', 'finance.journal_voucher', $4)`,
          [orgId, randomUUID(), legalEntityId, payoutJvId],
        );

        // 4. Bank line whose cash_voucher journal entry WAS reversed -> line is open again and MUST match
        const reversedId = await insertLine(5, '2026-10-20', 'CK da dao phieu thu can doi chieu');
        const revVoucherId = randomUUID();
        const revOrigEntryId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, id, legal_entity_id, voucher_type, number, voucher_date, cash_account, description, amount, bank_line_id)
           VALUES ($1, $2, $3, 'bank_credit', 2, '2026-10-20', '1121', 'Phieu thu bi dao', '2500000', $4)`,
          [orgId, revVoucherId, legalEntityId, reversedId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, '2026-10-20', 'Phieu thu bi dao', 'finance.cash_voucher', $4)`,
          [orgId, revOrigEntryId, legalEntityId, revVoucherId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id, reverses_entry_id)
           VALUES ($1, $2, $3, '2026-10-21', 'Dao phieu thu', 'finance.cash_voucher', $4, $5)`,
          [orgId, randomUUID(), legalEntityId, randomUUID(), revOrigEntryId],
        );

        await c.query('COMMIT');
        return {
          staleLineId: staleId,
          counterLineId: counterId,
          payoutLineId: payoutId,
          reversedVoucherLineId: reversedId,
        };
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const created = await rt.execute<{ id: string; confirmToken: string }>(
      'finance.balance_confirmation.create',
      {
        legalEntityId,
        partyId,
        direction: '131',
        fromDate: '2026-10-01',
        asOfDate: '2026-10-31',
      },
      { actor: asUser(ownerId), orgId },
    );

    const disputeRes = await postRespond({
      token: created.confirmToken,
      body: {
        decision: 'disputed',
        responderName: 'Tester R8',
        disputeNote: 'Da thanh toan 2,500,000',
        disputeClaimedAmount: '7500000',
      },
    });
    expect(disputeRes.status).toBe(200);

    const triage = await workerRt.execute<{
      matches: Array<{ source: string; id: string; matchReason: string }>;
    }>(
      'finance.balance_confirmation.triage_dispute',
      { requestId: created.id },
      { actor: { type: 'system', component: 'finance.balance_confirmation' }, orgId },
    );

    const matchedIds = triage.matches.filter((m) => m.source === 'bank_line').map((m) => m.id);
    expect(matchedIds).toContain(reversedVoucherLineId);
    expect(matchedIds).not.toContain(staleLineId);
    expect(matchedIds).not.toContain(counterLineId);
    expect(matchedIds).not.toContain(payoutLineId);
  });

  it('redacts pre-existing saved triage_result proposal labels, amounts, dates, and aiSummary for non-admins in list and get (#14384)', async () => {
    const { orgId, ownerId, legalEntityId, partyId } = await setupOrg('redact-hist');

    const { adminId, memberId, viewerId, entity2Id } = await admin(async (c) => {
      const addMember = async (role: 'admin' | 'member' | 'viewer') => {
        const uid = await upsertIdentity(db, {
          issuer: ISSUER,
          subject: randomUUID(),
          email: `${role}-bc-${randomUUID().slice(0, 8)}@test.local`,
          name: `User ${role}`,
        });
        await c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
           VALUES ($1, $2, $3)`,
          [orgId, uid, role],
        );
        return uid;
      };
      const le2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Entity 2 Redact', 'branch', $2)
         RETURNING id`,
        [orgId, ownerId],
      );
      return {
        adminId: await addMember('admin'),
        memberId: await addMember('member'),
        viewerId: await addMember('viewer'),
        entity2Id: le2.rows[0]!.id,
      };
    });

    const bankLineId = randomUUID();
    const draftPropId = randomUUID();
    const normalPropId = randomUUID();
    const otherEntityPropId = randomUUID();
    const missingPropId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors, legal_entity_id)
         VALUES
           ($1, $2, $3, $4, 'pending', 'Vy -> Ly: DRAFT_SECRET 2500000', '{}'::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, $6),
           ($1, $7, 'finance.purchase_document.record', 'finance.purchase_document.record', 'pending', 'Normal Invoice Proposal HD001', '{}'::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, $6),
           ($1, $8, 'finance.purchase_document.record', 'finance.purchase_document.record', 'pending', 'Other Entity Secret Proposal', '{}'::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, $9)`,
        [
          orgId,
          draftPropId,
          VY_LY_DRAFT_PROPOSAL_KIND,
          VY_LY_DRAFT_ACK_COMMAND,
          ownerId,
          legalEntityId,
          normalPropId,
          otherEntityPropId,
          entity2Id,
        ],
      );
    });

    const mixedCreated = await rt.execute<{ id: string }>(
      'finance.balance_confirmation.create',
      {
        legalEntityId,
        partyId,
        direction: '131',
        fromDate: '2026-10-01',
        asOfDate: '2026-10-31',
      },
      { actor: asUser(ownerId), orgId },
    );

    const bankOnlyCreated = await rt.execute<{ id: string }>(
      'finance.balance_confirmation.create',
      {
        legalEntityId,
        partyId,
        direction: '131',
        fromDate: '2026-10-01',
        asOfDate: '2026-10-31',
      },
      { actor: asUser(ownerId), orgId },
    );

    const mixedTriage = {
      bookClosingBalance: '10000000',
      claimedAmount: '7500000',
      delta: '-2500000',
      matches: [
        {
          source: 'bank_line',
          id: bankLineId,
          matchReason: 'exact_delta',
          date: '2026-10-28',
          amount: '2500000',
          label: 'CK thanh toan HD001',
        },
        {
          source: 'proposal',
          id: normalPropId,
          matchReason: 'invoice_number',
          date: '2026-10-27',
          amount: '2500000',
          label: 'Normal Invoice Proposal HD001',
        },
        {
          source: 'proposal',
          id: draftPropId,
          matchReason: 'exact_delta',
          date: '2026-10-29',
          amount: '2500000',
          label: 'Vy -> Ly: DRAFT_SECRET 2500000',
        },
        {
          source: 'proposal',
          id: missingPropId,
          matchReason: 'party_name',
          date: '2026-10-26',
          amount: '1500000',
          label: 'Deleted Proposal SECRET_MISSING',
        },
        {
          source: 'proposal',
          id: otherEntityPropId,
          matchReason: 'party_name',
          date: '2026-10-25',
          amount: '900000',
          label: 'Other Entity Secret Proposal',
        },
      ],
      deterministicSummary: 'Ly tim thay 1 dong sao ke va 4 de xuat dang cho duyet.',
      aiSummary: 'AI summary mentioning DRAFT_SECRET 2500000 and Other Entity Secret Proposal.',
      aiUsed: true,
      triagedAt: '2026-10-30T08:00:00.000Z',
    };

    const bankOnlyTriage = {
      bookClosingBalance: '10000000',
      claimedAmount: '7500000',
      delta: '-2500000',
      matches: [
        {
          source: 'bank_line',
          id: bankLineId,
          matchReason: 'exact_delta',
          date: '2026-10-28',
          amount: '2500000',
          label: 'CK bank only HD002',
        },
      ],
      deterministicSummary: 'Ly tim thay 1 dong sao ke chua hach toan.',
      aiSummary: 'AI summary bank-only SECRET_AI_BANK_ONLY.',
      aiUsed: true,
      triagedAt: '2026-10-30T09:00:00.000Z',
    };

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.balance_confirmation_request
         SET status = 'disputed', triage_status = 'completed', triage_result = $3::jsonb, triaged_at = '2026-10-30T08:00:00.000Z'
         WHERE org_id = $1 AND id = $2`,
        [orgId, mixedCreated.id, JSON.stringify(mixedTriage)],
      );
      await c.query(
        `UPDATE ludy_finance.balance_confirmation_request
         SET status = 'disputed', triage_status = 'completed', triage_result = $3::jsonb, triaged_at = '2026-10-30T09:00:00.000Z'
         WHERE org_id = $1 AND id = $2`,
        [orgId, bankOnlyCreated.id, JSON.stringify(bankOnlyTriage)],
      );
    });

    const assertPrivilegedRow = (row: BalanceConfirmationRow) => {
      const tr = row.triageResult!;
      expect(tr.aiSummary).toContain('DRAFT_SECRET');
      expect(tr.aiUsed).toBe(true);
      const draftMatch = tr.matches.find((m) => m.id === draftPropId);
      expect(draftMatch?.label).toBe('Vy -> Ly: DRAFT_SECRET 2500000');
      expect(draftMatch?.amount).toBe('2500000');
      expect(draftMatch?.date).toBe('2026-10-29');
      const missingMatch = tr.matches.find((m) => m.id === missingPropId);
      expect(missingMatch?.label).toBe('Deleted Proposal SECRET_MISSING');
      const otherEntityMatch = tr.matches.find((m) => m.id === otherEntityPropId);
      expect(otherEntityMatch?.label).toBe('Other Entity Secret Proposal');
    };

    const assertRedactedMixedRow = (row: BalanceConfirmationRow) => {
      const tr = row.triageResult!;
      expect(tr.aiSummary).toBeNull();
      expect(tr.aiUsed).toBe(false);
      expect(tr.deterministicSummary).toBe(mixedTriage.deterministicSummary);

      const bankMatch = tr.matches.find((m) => m.id === bankLineId);
      expect(bankMatch?.label).toBe('CK thanh toan HD001');
      expect(bankMatch?.amount).toBe('2500000');
      expect(bankMatch?.date).toBe('2026-10-28');

      const normalMatch = tr.matches.find((m) => m.id === normalPropId);
      expect(normalMatch?.label).toBe('Normal Invoice Proposal HD001');
      expect(normalMatch?.amount).toBe('2500000');
      expect(normalMatch?.date).toBe('2026-10-27');

      for (const hiddenId of [draftPropId, missingPropId, otherEntityPropId]) {
        const redactedMatch = tr.matches.find((m) => m.id === hiddenId);
        expect(redactedMatch?.label).toBe(VY_LY_DRAFT_REDACTED_TITLE);
        expect(redactedMatch?.amount).toBeNull();
        expect(redactedMatch?.date).toBeNull();
      }
    };

    for (const privUserId of [ownerId, adminId]) {
      const listed = await rt.query<BalanceConfirmationRow[]>(
        'finance.balance_confirmation.list',
        { legalEntityId },
        { actor: asUser(privUserId), orgId },
      );
      assertPrivilegedRow(listed.find((r) => r.id === mixedCreated.id)!);
      expect(listed.find((r) => r.id === bankOnlyCreated.id)!.triageResult?.aiSummary).toContain('SECRET_AI_BANK_ONLY');

      const fetched = await rt.query<BalanceConfirmationRow>(
        'finance.balance_confirmation.get',
        { requestId: mixedCreated.id },
        { actor: asUser(privUserId), orgId },
      );
      assertPrivilegedRow(fetched);
    }

    for (const nonAdminUserId of [memberId, viewerId]) {
      const listed = await rt.query<BalanceConfirmationRow[]>(
        'finance.balance_confirmation.list',
        { legalEntityId },
        { actor: asUser(nonAdminUserId), orgId },
      );
      assertRedactedMixedRow(listed.find((r) => r.id === mixedCreated.id)!);
      const listedBankOnly = listed.find((r) => r.id === bankOnlyCreated.id)!;
      expect(listedBankOnly.triageResult?.aiSummary).toBeNull();
      expect(listedBankOnly.triageResult?.aiUsed).toBe(false);

      const fetchedMixed = await rt.query<BalanceConfirmationRow>(
        'finance.balance_confirmation.get',
        { requestId: mixedCreated.id },
        { actor: asUser(nonAdminUserId), orgId },
      );
      assertRedactedMixedRow(fetchedMixed);

      const fetchedBankOnly = await rt.query<BalanceConfirmationRow>(
        'finance.balance_confirmation.get',
        { requestId: bankOnlyCreated.id },
        { actor: asUser(nonAdminUserId), orgId },
      );
      expect(fetchedBankOnly.triageResult?.aiSummary).toBeNull();
      expect(fetchedBankOnly.triageResult?.aiUsed).toBe(false);
    }
  });

  it('marks triage_status=failed only for system actor on disputed none/pending rows, emits zero-PII audit, and classifies triage_failed (#14429)', async () => {
    const { orgId, ownerId, legalEntityId, partyId } = await setupOrg('triagefail');
    const { orgId: otherOrgId } = await setupOrg('triagefail-other');
    const adminId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `triagefail-admin-${randomUUID().slice(0, 8)}@test.local`,
      name: 'Admin Triage',
    });
    const memberId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `triagefail-member-${randomUUID().slice(0, 8)}@test.local`,
      name: 'Member Triage',
    });
    const viewerId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `triagefail-viewer-${randomUUID().slice(0, 8)}@test.local`,
      name: 'Viewer Triage',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES
           ($1, $2, 'admin'),
           ($1, $3, 'member'),
           ($1, $4, 'viewer')`,
        [orgId, adminId, memberId, viewerId],
      );
    });

    const createReq = async () =>
      rt.execute<{ id: string }>(
        'finance.balance_confirmation.create',
        {
          legalEntityId,
          partyId,
          direction: '131',
          fromDate: '2026-10-01',
          asOfDate: '2026-10-31',
        },
        { actor: asUser(ownerId), orgId },
      );

    const disputedPending = await createReq();
    const disputedNone = await createReq();
    const disputedCompleted = await createReq();
    const sentRow = await createReq();

    const secretNote = 'SECRET_DISPUTE_NOTE_987654';
    const secretResponder = 'SECRET_RESPONDER_NAME';
    const secretClaimed = '7123456';
    const completedTriageResult = {
      bookClosingBalance: '10000000',
      claimedAmount: secretClaimed,
      delta: '-2876544',
      matches: [],
      deterministicSummary: 'Completed triage summary.',
      aiSummary: null,
      aiUsed: false,
      triagedAt: '2026-10-30T10:00:00.000Z',
    };

    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.balance_confirmation_request
         SET status = 'disputed', triage_status = 'pending', responded_at = pg_catalog.now(),
             responder_name = $3, dispute_note = $4, dispute_claimed_amount = $5
         WHERE org_id = $1 AND id = $2`,
        [orgId, disputedPending.id, secretResponder, secretNote, secretClaimed],
      );
      await c.query(
        `UPDATE ludy_finance.balance_confirmation_request
         SET status = 'disputed', triage_status = 'none', responded_at = pg_catalog.now(),
             responder_name = $3, dispute_note = $4, dispute_claimed_amount = $5
         WHERE org_id = $1 AND id = $2`,
        [orgId, disputedNone.id, secretResponder, secretNote, secretClaimed],
      );
      await c.query(
        `UPDATE ludy_finance.balance_confirmation_request
         SET status = 'disputed', triage_status = 'completed', triage_result = $3::jsonb,
             responded_at = pg_catalog.now(), responder_name = $4, dispute_note = $5, dispute_claimed_amount = $6
         WHERE org_id = $1 AND id = $2`,
        [orgId, disputedCompleted.id, JSON.stringify(completedTriageResult), secretResponder, secretNote, secretClaimed],
      );
      await c.query(
        `UPDATE ludy_finance.balance_confirmation_request
         SET status = 'sent', triage_status = 'none'
         WHERE org_id = $1 AND id = $2`,
        [orgId, sentRow.id],
      );
    });

    const systemActor = { type: 'system' as const, component: 'finance.balance_confirmation' };

    // Non-system callers must be refused.
    for (const userId of [ownerId, adminId, memberId, viewerId]) {
      await expect(
        rt.execute(
          'finance.balance_confirmation.mark_triage_failed',
          { requestId: disputedPending.id, errorCode: 'TRIAGE_FAILED' },
          { actor: asUser(userId), orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }

    // Cross-org system call must not touch orgId's row.
    const crossOrg = await workerRt.execute<{ marked: boolean }>(
      'finance.balance_confirmation.mark_triage_failed',
      { requestId: disputedPending.id, errorCode: 'TRIAGE_FAILED' },
      { actor: systemActor, orgId: otherOrgId },
    );
    expect(crossOrg).toEqual({ marked: false });

    // Before marking failed, fresh disputed/pending rows are NOT classified as triage_failed.
    const beforeEval = await workerRt.query<Array<{ bucket: string; triageFailedCount: number }>>(
      'finance.flow.balance_confirmation_disputed_eval',
      { legalEntityId },
      { actor: systemActor, orgId },
    );
    expect(beforeEval).toHaveLength(0);

    // disputed + pending -> failed
    const markPending = await workerRt.execute<{ marked: boolean }>(
      'finance.balance_confirmation.mark_triage_failed',
      { requestId: disputedPending.id, errorCode: 'TRIAGE_FAILED' },
      { actor: systemActor, orgId },
    );
    expect(markPending).toEqual({ marked: true });

    // Repeat on already failed -> no-op
    const markPendingAgain = await workerRt.execute<{ marked: boolean }>(
      'finance.balance_confirmation.mark_triage_failed',
      { requestId: disputedPending.id, errorCode: 'TRIAGE_FAILED' },
      { actor: systemActor, orgId },
    );
    expect(markPendingAgain).toEqual({ marked: false });

    // disputed + none -> failed
    const markNone = await workerRt.execute<{ marked: boolean }>(
      'finance.balance_confirmation.mark_triage_failed',
      { requestId: disputedNone.id, errorCode: 'VALIDATION' },
      { actor: systemActor, orgId },
    );
    expect(markNone).toEqual({ marked: true });

    // disputed + completed -> untouched
    const markCompleted = await workerRt.execute<{ marked: boolean }>(
      'finance.balance_confirmation.mark_triage_failed',
      { requestId: disputedCompleted.id, errorCode: 'TRIAGE_FAILED' },
      { actor: systemActor, orgId },
    );
    expect(markCompleted).toEqual({ marked: false });

    // non-disputed (sent) -> untouched
    const markSent = await workerRt.execute<{ marked: boolean }>(
      'finance.balance_confirmation.mark_triage_failed',
      { requestId: sentRow.id, errorCode: 'TRIAGE_FAILED' },
      { actor: systemActor, orgId },
    );
    expect(markSent).toEqual({ marked: false });

    // Verify DB states directly.
    const states = await admin(async (c) => {
      const r = await c.query<{ id: string; status: string; triage_status: string; has_result: boolean }>(
        `SELECT id, status, triage_status, (triage_result IS NOT NULL) AS has_result
         FROM ludy_finance.balance_confirmation_request
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [disputedPending.id, disputedNone.id, disputedCompleted.id, sentRow.id]],
      );
      return new Map(r.rows.map((row) => [row.id, row]));
    });
    expect(states.get(disputedPending.id)?.triage_status).toBe('failed');
    expect(states.get(disputedNone.id)?.triage_status).toBe('failed');
    expect(states.get(disputedCompleted.id)?.triage_status).toBe('completed');
    expect(states.get(disputedCompleted.id)?.has_result).toBe(true);
    expect(states.get(sentRow.id)?.triage_status).toBe('none');

    // Runtime.runInTx writes one outcome='ok' audit row per command call (5 total),
    // while only the 2 actual state transitions include detail.triageStatus='failed'.
    // All 5 rows must carry zero PII.
    const audits = await admin(async (c) => {
      const r = await c.query<{ target_id: string | null; detail: Record<string, unknown> | null; actor_type: string }>(
        `SELECT target_id, detail, actor_type
         FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.balance_confirmation.mark_triage_failed' AND outcome = 'ok'`,
        [orgId],
      );
      return r.rows;
    });
    expect(audits).toHaveLength(5);
    const transitionAudits = audits.filter((a) => a.detail?.triageStatus === 'failed');
    expect(transitionAudits).toHaveLength(2);
    expect(new Set(transitionAudits.map((a) => a.detail?.requestId))).toEqual(
      new Set([disputedPending.id, disputedNone.id]),
    );
    for (const audit of audits) {
      expect(audit.actor_type).toBe('system');
      const serialized = JSON.stringify(audit.detail ?? {});
      for (const secret of [
        secretNote,
        secretResponder,
        secretClaimed,
        'Cong ty Doi Tac triagefail',
        '0109998887',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }

    // Flow eval immediately classifies the marked-failed rows as triage_failed.
    const afterEval = await workerRt.query<Array<{ bucket: string; triageFailedCount: number }>>(
      'finance.flow.balance_confirmation_disputed_eval',
      { legalEntityId },
      { actor: systemActor, orgId },
    );
    expect(afterEval).toHaveLength(1);
    expect(afterEval[0]!.bucket).toBe('triage_failed');
    expect(afterEval[0]!.triageFailedCount).toBe(2);
  });
});
