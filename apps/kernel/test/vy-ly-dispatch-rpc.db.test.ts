// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 end-to-end tests for Wave 40-1 live oRPC routes:
// financeVyLy.readiness -> financeVyLy.dispatch -> financeVyLy.dispatchLookup -> Inbox draft review (#13966).
// Verifies unhired fail-closed state, #13707 empty-org no_data semantics, AI-off deterministic fallback,
// cross-org isolation, viewer refusal, and zero auto-posting/sending.
// (Member refusal and entity-scoped chief accountant access remain covered in apps/kernel/test/invariant/vy-ly-dispatch-auth.db.test.ts.)
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { InboxDetail, VyLyDispatchRpcOutcome } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 40-1 financeVyLy oRPC end-to-end DB tests (#13966)', () => {
  const dbName = `ludy_test_vy_ly_rpc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let handler: ReturnType<typeof createRpcHandler>;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-vy-ly-rpc', key: randomBytes(32) };

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (label: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@vy-ly-rpc.test`,
      name: `User ${label}`,
    });

  function ctxFor(slug: string, userId: string, email: string): RpcContext {
    return {
      orgSlug: slug,
      user: {
        userId,
        email,
        name: email,
        aal: 'aal1',
        sessionId: randomUUID(),
        mfaAt: null,
      },
    };
  }

  async function callRpc<T = unknown>(
    context: RpcContext,
    path: string,
    input: unknown,
  ): Promise<{ status: number; json: T }> {
    const req = new Request(`http://localhost/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context });
    if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
    const body = (await matched.response.json()) as { json: T };
    return { status: matched.response.status, json: body.json };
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

    const appUrlObj = new URL(adminUrl);
    appUrlObj.username = 'ludy_app';
    appUrlObj.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrlObj.toString(), max: 4 });
    db = createDb(pool);

    const vault = new CredentialVault([rootKey]);
    const subjectVault = new SubjectVault(vault.deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
      subjectVault,
      keyedHashRoots: [hashRoot],
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    handler = createRpcHandler(rt);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('wires readiness -> dispatch -> dispatchLookup -> Inbox draft review with AI off and strict isolation', async () => {
    const owner = await person('owner');
    const viewer = await person('viewer');
    const otherOwner = await person('other');

    const { orgId, slug } = await createOrg(rt, asMfa(owner), `VyLyRpcA ${randomUUID().slice(0, 6)}`);
    const { orgId: otherOrgId } = await createOrg(rt, asMfa(otherOwner), `VyLyRpcB ${randomUUID().slice(0, 6)}`);

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
        [orgId, viewer],
      ),
    );

    const entityA = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [orgId],
          )
        ).rows[0]!.id,
    );
    const entityOther = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [otherOrgId],
          )
        ).rows[0]!.id,
    );

    const ownerCtx = ctxFor(slug, owner, 'owner@vy-ly-rpc.test');
    const viewerCtx = ctxFor(slug, viewer, 'viewer@vy-ly-rpc.test');

    // 1. Un-hired Ly reports unhired and blocks dispatch cleanly.
    const r0 = await callRpc(ownerCtx, 'financeVyLy/readiness', {});
    expect(r0.status).toBe(200);
    expect(r0.json).toMatchObject({ coworkerKey: 'finance', readiness: 'unhired' });

    const d0 = await callRpc<VyLyDispatchRpcOutcome>(ownerCtx, 'financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'e2e-unhired-01',
    });
    expect(d0.status).toBe(200);
    expect(d0.json).toMatchObject({ status: 'unhired', dispatched: false, ai: 'off' });

    // 2. Hire Ly for Org A.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, billing_entitled)
         VALUES ($1, 'finance', 'active', true)
         ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = 'active', billing_entitled = true`,
        [orgId],
      ),
    );

    const r1 = await callRpc(ownerCtx, 'financeVyLy/readiness', {});
    expect(r1.status).toBe(200);
    expect(r1.json).toMatchObject({ coworkerKey: 'finance', readiness: 'active' });

    // 3. Viewer is denied with 403.
    const dv = await callRpc(viewerCtx, 'financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      idempotencyKey: 'e2e-viewer-01',
    });
    expect(dv.status).toBe(403);

    // 4. Cross-org legal entity is refused cleanly.
    const dx = await callRpc(ownerCtx, 'financeVyLy/dispatch', {
      taskText: 'Chot so thang 2026-10',
      legalEntityId: entityOther,
      idempotencyKey: 'e2e-cross-org-01',
    });
    expect([403, 404]).toContain(dx.status);

    // 5. Empty org preserves #13707 no_data semantics (no fake clean audit proposals).
    const emptyVat = await callRpc<VyLyDispatchRpcOutcome>(ownerCtx, 'financeVyLy/dispatch', {
      taskText: '',
      idempotencyKey: 'e2e-empty-vat-01',
      legalEntityId: entityA,
      explicitRequest: {
        kind: 'vat_tie_audit_brief',
        period: '2026-10',
        legalEntityId: entityA,
        idempotencyKey: 'e2e-empty-vat-01',
      },
    });
    expect(emptyVat.status).toBe(200);
    expect(emptyVat.json).toMatchObject({
      status: 'empty',
      dispatched: true,
      ai: 'off',
      result: {
        kind: 'vat_tie_audit_brief',
        itemCount: 0,
        postedEntriesCreated: 0,
        outboundSendsCreated: 0,
        bankTransfersCreated: 0,
        requiresHumanApproval: true,
      },
    });

    // 6. Seed an overdue AR receivable and dispatch ar_reminder_drafts with AI off -> staged Inbox draft only.
    const partyId = randomUUID();
    const docId = randomUUID();
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1, $2, 'organization', 'KH E2E RPC', 'kh-rpc@example.test')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', 'AR-RPC-01', '2026-08-01', 'VND', 2500000::numeric, 0, 2500000::numeric, 'sale', $4)`,
        [orgId, docId, partyId, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-01', 'AR seed RPC', 'finance.purchase_document', $3, $4)`,
        [orgId, entryId, docId, entityA],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, 1, '131', 2500000::numeric, 0, $3, $4),
                ($1, $2, 2, '511', 0, 2500000::numeric, NULL, $4)`,
        [orgId, entryId, partyId, entityA],
      );
      await c.query('COMMIT');
    });

    const arRes = await callRpc<VyLyDispatchRpcOutcome>(ownerCtx, 'financeVyLy/dispatch', {
      taskText: 'Nhac thu no qua han',
      idempotencyKey: 'e2e-ar-draft-01',
      todayIso: '2026-10-15',
      defaultMonth: '2026-10',
      legalEntityId: entityA,
    });
    expect(arRes.status).toBe(200);
    expect(arRes.json.status).toBe('prepared');
    expect(arRes.json.dispatched).toBe(true);
    if (!arRes.json.dispatched) return;
    expect(arRes.json.result.postedEntriesCreated).toBe(0);
    expect(arRes.json.result.outboundSendsCreated).toBe(0);
    expect(arRes.json.result.bankTransfersCreated).toBe(0);
    expect(arRes.json.result.totalAmount).toBe('2500000');
    const proposalId = arRes.json.result.createdProposalIds[0]!;
    expect(proposalId).toBeTruthy();

    // 7. dispatchLookup returns the stored result verbatim.
    const lookup = await callRpc(ownerCtx, 'financeVyLy/dispatchLookup', {
      idempotencyKey: 'e2e-ar-draft-01',
      legalEntityId: entityA,
    });
    expect(lookup.status).toBe(200);
    expect(lookup.json).toMatchObject({
      kind: 'ar_reminder_drafts',
      idempotencyKey: 'e2e-ar-draft-01',
      totalAmount: '2500000',
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
    });

    // 8. Inbox detail exposes the staged R3 draft card preview to owner.
    const detail = await rt.query<InboxDetail>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asMfa(owner), orgId },
    );
    expect(detail.kind).toBe('finance.vy_ly_action_draft');
    expect(detail.vyLyDraft?.draftType).toBe('ar_reminder_drafts');

    // 9. Zero side effects: no payment reminder log or extra journal entries created.
    const counts = await admin(async (c) => {
      const reminders = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_finance.payment_reminder_log WHERE org_id = $1`,
        [orgId],
      );
      const entries = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
        [orgId],
      );
      return {
        reminders: Number(reminders.rows[0]?.cnt ?? '0'),
        entries: Number(entries.rows[0]?.cnt ?? '0'),
      };
    });
    expect(counts.reminders).toBe(0);
    expect(counts.entries).toBe(1);
  });
});
