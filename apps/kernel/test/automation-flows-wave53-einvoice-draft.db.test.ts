// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 53-1 (#14457):
//   - Scheduled trigger finance.einvoice_draft.stuck_or_failed and starter template
//     einvoice_draft_attention_review (51 -> 52 templates)
//   - Reuses ludy_finance.einvoice_draft (existing indexes: einvoice_draft_entity_idx,
//     einvoice_draft_check_idx, einvoice_draft_eod_pending_idx, einvoice_draft_entity_date_id_idx)
//     via read-only finance.flow.einvoice_draft_health_eval query
//   - Covers state IN ('failed', 'rejected'), state = 'draft' AND error_code IS NOT NULL
//     (matching releaseDraft reset behavior), stuck state IN ('submitting', 'pending') >30m,
//     and state = 'issued' missing signed XML >6h (pdf: null alone is excluded; missingPdfCount is informational)
//   - VN-only gating: global orgs (localization_pack = 'global') return [] and block on dispatch
//   - Zero nested R0 audit_event writes from finance.flow.einvoice_draft_health_eval (#14104)
//   - Strictly returns non-PII aggregate counts by escalation bucket and state only
//     (zero buyer tax codes, names, emails, addresses, amounts, error codes/messages,
//     issued numbers, provider refs, or draft/series/file/entity UUIDs in outbound LLM context)
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates
//     failed_or_rejected -> stuck_submitting_or_pending -> issued_missing_files
//   - Rejects stale preferredBucket on dispatch (never runs under a mismatched bucket dedup key)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-issue,
//     zero auto-retry (zero mail_message rows, zero journal_entry rows, unchanged einvoice_draft rows),
//     and fallbackTainted parity
//   - Midnight Vietnam-time rollover protection for yesterday asOfDate
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED), module-off, and cross-org dispatch isolation
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactEinvoiceDraftHealthRunKey,
  financeCommands,
  financeQueries,
  type FlowEinvoiceDraftHealthCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 53-1 finance.einvoice_draft.stuck_or_failed (#14457)', () => {
  const dbName = `ludy_test_flows_w53_einvdraft_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let orgOff = '';
  let orgGlobal = '';
  let orgCond = '';
  let orgRollover = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let ownerOff = '';
  let ownerGlobal = '';
  let ownerCond = '';
  let ownerRollover = '';
  let swapOwner = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let entityOff1 = '';
  let entityGlobal1 = '';
  let entityCond1 = '';
  let entityRollover1 = '';
  let todayIso = '';
  let periodYm = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedFile(orgId: string, filename: string, contentType: string): Promise<string> {
    const id = randomUUID();
    const sha = createHash('sha256').update(`${orgId}:${id}:${filename}`).digest('hex');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source
         ) VALUES ($1, $2, $3, $4, $5, $6, 128, 'upload')`,
        [orgId, id, sha, `org/${orgId}/${sha}`, filename, contentType],
      );
    });
    return id;
  }

  async function seedDraft(opts: {
    orgId: string;
    legalEntityId: string;
    createdBy: string;
    state: 'draft' | 'submitting' | 'pending' | 'issued' | 'rejected' | 'failed';
    currency?: string;
    buyerTaxCode?: string;
    buyerName?: string;
    buyerAddress?: string;
    buyerEmail?: string;
    total?: string;
    errorCode?: string | null;
    providerRef?: string | null;
    issuedNumber?: string | null;
    signedFileId?: string | null;
    pdfFileId?: string | null;
    submittedAtSql?: string | null;
    issuedAtSql?: string | null;
    updatedAtSql?: string | null;
  }): Promise<{ id: string; providerRef: string | null; issuedNumber: string | null }> {
    const id = randomUUID();
    const total = opts.total ?? '1100000';
    const subtotal = opts.total ? opts.total : '1000000';
    const vatAmount = opts.total ? '0' : '100000';
    const providerRef =
      opts.providerRef !== undefined
        ? opts.providerRef
        : opts.state === 'pending' || opts.state === 'issued'
          ? `PROV-${id.slice(0, 8)}`
          : null;
    const issuedNumber =
      opts.issuedNumber !== undefined
        ? opts.issuedNumber
        : opts.state === 'issued'
          ? `000${id.slice(0, 4).toUpperCase()}`
          : null;
    const submittedExpr =
      opts.submittedAtSql !== undefined
        ? opts.submittedAtSql
        : opts.state === 'draft' || opts.state === 'rejected'
          ? 'NULL'
          : 'pg_catalog.now()';
    const issuedExpr =
      opts.issuedAtSql !== undefined
        ? opts.issuedAtSql
        : opts.state === 'issued'
          ? 'pg_catalog.now()'
          : 'NULL';
    const updatedExpr = opts.updatedAtSql ?? 'pg_catalog.now()';

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        // einvoice_draft_guard() rejects non-draft inserts and draft error_code inserts even for superuser.
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft (
             org_id, id, legal_entity_id, state, invoice_date, currency, buyer_kind,
             buyer_tax_code, buyer_name, buyer_address, buyer_email,
             subtotal, vat_amount, total, provider_ref, issued_number,
             signed_file_id, pdf_file_id, error_code,
             submitted_at, issued_at, created_by, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, $5, 'business',
             $6, $7, $8, $9,
             $10::numeric, $11::numeric, $12::numeric, $13, $14,
             $15, $16, $17,
             ${submittedExpr ?? 'NULL'}, ${issuedExpr ?? 'NULL'}, $18, ${updatedExpr}, ${updatedExpr}
           )`,
          [
            opts.orgId,
            id,
            opts.legalEntityId,
            opts.state,
            opts.currency ?? 'VND',
            opts.buyerTaxCode ?? '0319999888',
            opts.buyerName ?? 'SECRET BUYER CORP W53',
            opts.buyerAddress ?? '99 Secret Street HCMC',
            opts.buyerEmail ?? 'buyer@secret-w53.test',
            subtotal,
            vatAmount,
            total,
            providerRef,
            issuedNumber,
            opts.signedFileId ?? null,
            opts.pdfFileId ?? null,
            opts.errorCode ?? null,
            opts.createdBy,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return { id, providerRef, issuedNumber };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    const mkOwner = (tag: string) =>
      upsertIdentity(appBuilt.db, {
        issuer: 'flows-w53-einvdraft-test',
        subject: randomUUID(),
        email: `einvdraft-owner-${tag}@example.com`,
        name: `Owner ${tag}`,
      });

    // Fresh owner user per org to respect org_create_per_day = 5 limit.
    ownerA = await mkOwner('a');
    ownerB = await mkOwner('b');
    ownerMany = await mkOwner('many');
    ownerOff = await mkOwner('off');
    ownerGlobal = await mkOwner('global');
    ownerCond = await mkOwner('cond');
    ownerRollover = await mkOwner('rollover');
    swapOwner = await mkOwner('swap');

    orgA = (await createOrg(app, asUser(ownerA), 'EInvoice Draft Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'EInvoice Draft Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'EInvoice Draft Many Entities Org')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'EInvoice Draft Finance Off Org')).orgId;
    orgGlobal = (await createOrg(app, asUser(ownerGlobal), 'EInvoice Draft Global Org')).orgId;
    orgCond = (await createOrg(app, asUser(ownerCond), 'EInvoice Draft Cond Org')).orgId;
    orgRollover = (await createOrg(app, asUser(ownerRollover), 'EInvoice Draft Rollover Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      const defaultEntity = async (orgId: string) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [orgId],
          )
        ).rows[0]!.id;

      entityA1 = await defaultEntity(orgA);
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'EInvoice Draft Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = await defaultEntity(orgB);
      entityOff1 = await defaultEntity(orgOff);
      entityGlobal1 = await defaultEntity(orgGlobal);
      entityCond1 = await defaultEntity(orgCond);
      entityRollover1 = await defaultEntity(orgRollover);

      await c.query(
        `UPDATE ludy_kernel.tenant
         SET localization_pack = 'global', country_code = 'US', base_currency = 'USD'
         WHERE org_id = $1`,
        [orgGlobal],
      );
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid)
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('registers finance.einvoice_draft.stuck_or_failed, handles releaseDraft + missing XML/PDF + VN-only gating, enforces zero nested R0 audit writes, zero PII, AI-off fallback, zero auto-issue, escalation, per-bucket condition eval, module-off guard, rollover, and keyset pagination past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.einvoice_draft.stuck_or_failed');

    // Non-system access forbidden; cross-org entity rejected.
    await expect(
      app.query(
        'finance.flow.einvoice_draft_health_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      worker.query(
        'finance.flow.einvoice_draft_health_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    const xmlFileA = await seedFile(orgA, 'signed-ok.xml', 'application/xml');
    const pdfFileA = await seedFile(orgA, 'invoice-ok.pdf', 'application/pdf');

    // Non-attention rows in orgA entityA1 (ALL must be excluded).
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'draft',
      errorCode: null,
      updatedAtSql: "pg_catalog.now() - interval '5 days'",
    });
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'submitting',
      submittedAtSql: "pg_catalog.now() - interval '5 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '5 minutes'",
    });
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'pending',
      submittedAtSql: "pg_catalog.now() - interval '10 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '10 minutes'",
    });
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'issued',
      signedFileId: null,
      pdfFileId: null,
      submittedAtSql: "pg_catalog.now() - interval '3 hours'",
      issuedAtSql: "pg_catalog.now() - interval '2 hours'",
      updatedAtSql: "pg_catalog.now() - interval '2 hours'",
    });
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'issued',
      signedFileId: xmlFileA,
      pdfFileId: pdfFileA,
      submittedAtSql: "pg_catalog.now() - interval '3 days'",
      issuedAtSql: "pg_catalog.now() - interval '3 days'",
      updatedAtSql: "pg_catalog.now() - interval '3 days'",
    });
    // Issued invoice with signed XML present and pdf_file_id NULL is valid (no PDF refetch path) and MUST be excluded.
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'issued',
      signedFileId: xmlFileA,
      pdfFileId: null,
      issuedNumber: '0009002',
      submittedAtSql: "pg_catalog.now() - interval '2 days'",
      issuedAtSql: "pg_catalog.now() - interval '2 days'",
      updatedAtSql: "pg_catalog.now() - interval '2 days'",
    });

    // Cross-org draft in orgB (must never leak into orgA).
    await seedDraft({
      orgId: orgB,
      legalEntityId: entityB1,
      createdBy: ownerB,
      state: 'failed',
      errorCode: 'STATUS_UNKNOWN',
      buyerName: 'ORG_B_SECRET_BUYER_999',
      buyerTaxCode: '0399998888',
    });

    // Seed 7 attention rows across all 3 buckets and all branches in orgA entityA1.
    const rFailed = await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'failed',
      errorCode: 'STATUS_UNKNOWN',
      buyerTaxCode: '0311112222',
      buyerName: 'SECRET FAILED BUYER ALPHA',
      buyerEmail: 'failed-alpha@secret.test',
      buyerAddress: '11 Secret Failed Rd',
      total: '987654321',
      submittedAtSql: "pg_catalog.now() - interval '4 days'",
      updatedAtSql: "pg_catalog.now() - interval '4 days'",
    });
    const rRejected = await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'rejected',
      errorCode: 'REJECTED_BY_TAX_AUTHORITY',
      buyerTaxCode: '0109998887',
      buyerName: 'SECRET REJECTED BUYER BETA',
      buyerEmail: 'rejected-beta@secret.test',
      total: '555666777',
      updatedAtSql: "pg_catalog.now() - interval '2 days'",
    });
    const rReleased = await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'draft',
      errorCode: 'PROVIDER_NOT_READY',
      buyerName: 'SECRET RELEASED BUYER GAMMA',
      buyerEmail: 'released-gamma@secret.test',
      total: '333222111',
      updatedAtSql: "pg_catalog.now() - interval '1 day'",
    });
    const rStuckSubmitting = await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'submitting',
      submittedAtSql: "pg_catalog.now() - interval '2 hours'",
      updatedAtSql: "pg_catalog.now() - interval '1 minute'",
    });
    const rStuckPending = await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'pending',
      submittedAtSql: "pg_catalog.now() - interval '1 day'",
      updatedAtSql: "pg_catalog.now() - interval '2 minutes'",
    });
    const rMissingXml = await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'issued',
      signedFileId: null,
      pdfFileId: pdfFileA,
      issuedNumber: '0009001',
      submittedAtSql: "pg_catalog.now() - interval '2 days'",
      issuedAtSql: "pg_catalog.now() - interval '2 days'",
      updatedAtSql: "pg_catalog.now() - interval '2 days'",
    });
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'issued',
      signedFileId: null,
      pdfFileId: null,
      issuedNumber: '0009003',
      submittedAtSql: "pg_catalog.now() - interval '2 days'",
      issuedAtSql: "pg_catalog.now() - interval '2 days'",
      updatedAtSql: "pg_catalog.now() - interval '2 days'",
    });

    // Entity A2 has only one rejected draft (verifies entity scoping).
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA2,
      createdBy: ownerA,
      state: 'rejected',
      errorCode: 'REJECTED_BY_PROVIDER',
      buyerName: 'BRANCH_2_SECRET_BUYER',
    });

    // 1. Verify read-only eval writes ZERO nested R0 audit_event rows (#14104).
    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRows = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditAfter).toBe(auditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.legalEntityId).toBe(entityA1);
    expect(c0.bucket).toBe('failed_or_rejected');
    expect(c0.matchingBuckets).toEqual([
      'failed_or_rejected',
      'stuck_submitting_or_pending',
      'issued_missing_files',
    ]);
    expect(c0.attentionTotalCount).toBe(7);
    expect(c0.failedOrRejectedCount).toBe(3);
    expect(c0.failedCount).toBe(1);
    expect(c0.rejectedCount).toBe(1);
    expect(c0.releasedWithErrorCount).toBe(1);
    expect(c0.stuckSubmittingOrPendingCount).toBe(2);
    expect(c0.stuckSubmittingCount).toBe(1);
    expect(c0.stuckPendingCount).toBe(1);
    expect(c0.issuedMissingFilesCount).toBe(2);
    expect(c0.missingXmlCount).toBe(2);
    expect(c0.missingPdfCount).toBe(1);
    expect(c0.maxDaysPending).toBeGreaterThanOrEqual(3);
    const failedRunKey = c0.matchingEntries.find((e) => e.bucket === 'failed_or_rejected')!.runKey;
    const stuckRunKey = c0.matchingEntries.find((e) => e.bucket === 'stuck_submitting_or_pending')!.runKey;
    const missingRunKey = c0.matchingEntries.find((e) => e.bucket === 'issued_missing_files')!.runKey;
    const failedSuffix = failedRunKey.split(':').at(-1)!;
    expect(c0.runKey).toBe(
      compactEinvoiceDraftHealthRunKey(entityA1, 'failed_or_rejected', periodYm, failedSuffix),
    );
    expect(c0.runKey).toMatch(
      new RegExp(`^${entityA1.replace(/-/g, '').toLowerCase()}:failed_or_rejected:${periodYm}:[0-9a-f]{12}$`),
    );

    // Ensure zero PII / error codes / amounts / draft UUIDs leak in eval output.
    const evalJson = JSON.stringify(c0);
    for (const secret of [
      rFailed.id,
      rRejected.id,
      rReleased.id,
      rStuckSubmitting.id,
      rStuckPending.id,
      rMissingXml.id,
      rMissingXml.issuedNumber!,
      rMissingXml.providerRef!,
      xmlFileA,
      pdfFileA,
      '0311112222',
      '0109998887',
      'SECRET FAILED BUYER ALPHA',
      'failed-alpha@secret.test',
      '11 Secret Failed Rd',
      '987654321',
      '555666777',
      '333222111',
      'STATUS_UNKNOWN',
      'REJECTED_BY_TAX_AUTHORITY',
      'PROVIDER_NOT_READY',
      'ORG_B_SECRET_BUYER_999',
      'BRANCH_2_SECRET_BUYER',
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 2. Install & enable starter template scoped to entityA1.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'einvoice_draft_attention_review', enable: false },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update_draft',
      { flowId: installed.id, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const mailCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    // 3. Schedule sweep emits highest-urgency bucket (failed_or_rejected).
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(':einvdraft:');
    expect(cand.idempotencyKey).toContain(`:failed_or_rejected:${periodYm}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'failed_or_rejected',
    });

    // 4. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.einvoice_draft.stuck_or_failed',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          buyerName: 'SPOOFED_BUYER',
          buyerTaxCode: '0300000001',
          errorCode: 'SPOOFED_ERROR',
          errorMessage: 'SPOOFED_MESSAGE',
          attentionTotalCount: 987654,
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          buyerEmail: 'spoofed@secret.test',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    const facts = preflight.request.facts;
    expect(Object.keys(facts)).not.toContain('einvoiceDraft.legalEntityId');
    expect(Object.keys(facts)).not.toContain('einvoiceDraft.runKey');
    expect(facts['einvoiceDraft.bucket']).toBe('failed_or_rejected');
    expect(facts['einvoiceDraft.attentionTotalCount']).toBe(7);
    expect(facts['einvoiceDraft.failedOrRejectedCount']).toBe(3);
    expect(facts['einvoiceDraft.releasedWithErrorCount']).toBe(1);
    expect(facts['einvoiceDraft.stuckSubmittingOrPendingCount']).toBe(2);
    expect(facts['einvoiceDraft.issuedMissingFilesCount']).toBe(2);
    expect(facts['einvoiceDraft.missingXmlCount']).toBe(2);
    expect(facts['einvoiceDraft.missingPdfCount']).toBe(1);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      c0.runKey,
      rFailed.id,
      rRejected.id,
      rReleased.id,
      rMissingXml.issuedNumber!,
      xmlFileA,
      pdfFileA,
      '0311112222',
      'SECRET FAILED BUYER ALPHA',
      'failed-alpha@secret.test',
      '987654321',
      'STATUS_UNKNOWN',
      'SPOOFED_BUYER',
      '0300000001',
      'SPOOFED_ERROR',
      'SPOOFED_MESSAGE',
      'spoofed@secret.test',
      '987654',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Lỗi, từ chối hoặc trả về kèm mã lỗi');
    expect(preflight.request.fallbackText).toContain('tổng 7 cần rà soát');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    // zero mail, zero JE, zero mutation/retry on ludy_finance.einvoice_draft.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_draft.stuck_or_failed',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:einvdraft:ai-off-fallback-${periodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain('Lỗi, từ chối hoặc trả về kèm mã lỗi');
    expect(tasks[0]!.description).toContain('không tự động phát hành hay thử lại');

    const mailCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);

    const draftStateAfter = await admin(async (c) =>
      (
        await c.query<{ state: string; error_code: string | null }>(
          `SELECT state, error_code FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2`,
          [orgA, rReleased.id],
        )
      ).rows[0]!,
    );
    expect(draftStateAfter).toEqual({ state: 'draft', error_code: 'PROVIDER_NOT_READY' });

    // 6. excludeRunKeys escalates: failed_or_rejected -> stuck_submitting_or_pending -> issued_missing_files -> [].
    const esc1 = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [failedRunKey],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(esc1).toHaveLength(1);
    expect(esc1[0]!.bucket).toBe('stuck_submitting_or_pending');

    const esc2 = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [failedRunKey, stuckRunKey],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(esc2).toHaveLength(1);
    expect(esc2[0]!.bucket).toBe('issued_missing_files');

    const esc3 = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [failedRunKey, stuckRunKey, missingRunKey],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(esc3).toEqual([]);

    // 6b. A brand-new failure entering failed_or_rejected on the SAME VN day produces a fresh runKey
    // so an older permanently failed STATUS_UNKNOWN draft never silences later failures in the same day/month,
    // while editing a released draft (bumping updated_at) keeps the exact same runKey (zero duplicate alert).
    await seedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      state: 'rejected',
      errorCode: 'REJECTED_BY_PROVIDER',
    });
    const sameDayAfterNew = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [failedRunKey],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(sameDayAfterNew).toHaveLength(1);
    expect(sameDayAfterNew[0]!.bucket).toBe('failed_or_rejected');
    const sameDayRunKey = sameDayAfterNew[0]!.runKey;
    expect(sameDayRunKey).not.toBe(failedRunKey);

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `UPDATE ludy_finance.einvoice_draft
           SET updated_at = pg_catalog.now() + interval '1 hour'
           WHERE org_id = $1 AND id = $2`,
          [orgA, rReleased.id],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const afterReleasedEdit = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [sameDayRunKey],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterReleasedEdit).toHaveLength(1);
    expect(afterReleasedEdit[0]!.bucket).toBe('stuck_submitting_or_pending');

    // 6c. Re-failure of the same draft with rotated idempotency_key (matching rejected>draft / failed>draft)
    // produces a brand-new runKey so a single draft failing twice in one month is never silenced.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `UPDATE ludy_finance.einvoice_draft
           SET idempotency_key = pg_catalog.gen_random_uuid()
           WHERE org_id = $1 AND id = $2`,
          [orgA, rReleased.id],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const afterRefail = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      {
        legalEntityId: entityA1,
        excludeRunKeys: [sameDayRunKey],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterRefail).toHaveLength(1);
    expect(afterRefail[0]!.bucket).toBe('failed_or_rejected');
    expect(afterRefail[0]!.runKey).not.toBe(sameDayRunKey);

    // 6d. Middle-member swap ({A, B, D} -> {A, C, D}, keeping count, min(id), and max(id) identical)
    // produces a brand-new runKey with full-set ordered hashing.
    const swapOrg = (await createOrg(app, asUser(swapOwner), 'EInvoice Draft Swap Org')).orgId;
    const swapEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [swapOrg],
        )
      ).rows[0]!.id,
    );
    const idA = '00000000-0000-4000-8000-000000000001';
    const idB = '00000000-0000-4000-8000-000000000002';
    const idC = '00000000-0000-4000-8000-000000000003';
    const idD = '00000000-0000-4000-8000-000000000004';
    const insertFixedFailed = async (fixedId: string) => {
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query("SET LOCAL session_replication_role = 'replica'");
          await c.query(
            `INSERT INTO ludy_finance.einvoice_draft (
               org_id, id, legal_entity_id, state, invoice_date, currency, buyer_kind,
               subtotal, vat_amount, total, error_code, submitted_at, created_by
             ) VALUES (
               $1, $2, $3, 'failed', (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'VND', 'business',
               1000000, 100000, 1100000, 'STATUS_UNKNOWN', pg_catalog.now(), $4
             )`,
            [swapOrg, fixedId, swapEntity, swapOwner],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
    };
    await insertFixedFailed(idA);
    await insertFixedFailed(idB);
    await insertFixedFailed(idD);
    const setABD = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      { legalEntityId: swapEntity },
      { orgId: swapOrg, actor: asSystem },
    );
    expect(setABD).toHaveLength(1);
    const keyABD = setABD[0]!.runKey;
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `DELETE FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2`,
          [swapOrg, idB],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await insertFixedFailed(idC);
    const setACD = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      { legalEntityId: swapEntity, excludeRunKeys: [keyABD] },
      { orgId: swapOrg, actor: asSystem },
    );
    expect(setACD).toHaveLength(1);
    expect(setACD[0]!.bucket).toBe('failed_or_rejected');
    expect(setACD[0]!.runKey).not.toBe(keyABD);

    // 7. Per-bucket condition evaluation does not mask lower-priority match.
    await seedDraft({
      orgId: orgCond,
      legalEntityId: entityCond1,
      createdBy: ownerCond,
      state: 'failed',
      errorCode: 'STATUS_UNKNOWN',
    });
    await seedDraft({
      orgId: orgCond,
      legalEntityId: entityCond1,
      createdBy: ownerCond,
      state: 'issued',
      signedFileId: null,
      pdfFileId: null,
      issuedAtSql: "pg_catalog.now() - interval '10 hours'",
      submittedAtSql: "pg_catalog.now() - interval '11 hours'",
    });
    const condInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'einvoice_draft_attention_review', enable: false },
      { orgId: orgCond, actor: asUser(ownerCond) },
    );
    await app.execute(
      'kernel.flow.update_draft',
      {
        flowId: condInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [
            {
              kind: 'rule',
              field: 'einvoiceDraft.bucket',
              op: 'eq',
              value: 'issued_missing_files',
            },
          ],
        },
      },
      { orgId: orgCond, actor: asUser(ownerCond) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: condInstalled.id },
      { orgId: orgCond, actor: asUser(ownerCond) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: orgCond, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.idempotencyKey).toContain(
      `:issued_missing_files:${periodYm}`,
    );

    // 8. Stale preferredBucket rejected on dispatch.
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_draft.stuck_or_failed',
        idempotencyKey: `sched:${condFlow.id}:einvdraft:stale-bucket-test`,
        rawPayload: {
          legalEntityId: entityCond1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'stuck_submitting_or_pending',
        },
      },
      { orgId: orgCond, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');

    // 9. Cross-org dispatch returns blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_draft.stuck_or_failed',
        idempotencyKey: `sched:${flow.id}:einvdraft:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'failed_or_rejected',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. VN-only gating: global localization_pack org returns [] and blocks on dispatch.
    await seedDraft({
      orgId: orgGlobal,
      legalEntityId: entityGlobal1,
      createdBy: ownerGlobal,
      state: 'failed',
      currency: 'USD',
      errorCode: 'STATUS_UNKNOWN',
    });
    const globalEval = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      { legalEntityId: entityGlobal1 },
      { orgId: orgGlobal, actor: asSystem },
    );
    expect(globalEval).toEqual([]);

    const globalInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'einvoice_draft_attention_review', enable: false },
      { orgId: orgGlobal, actor: asUser(ownerGlobal) },
    );
    const globalFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: globalInstalled.id },
      { orgId: orgGlobal, actor: asUser(ownerGlobal) },
    );
    const globalDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: globalFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_draft.stuck_or_failed',
        idempotencyKey: `sched:${globalFlow.id}:einvdraft:global-block-test`,
        rawPayload: {
          legalEntityId: entityGlobal1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'failed_or_rejected',
        },
      },
      { orgId: orgGlobal, actor: asSystem },
    );
    expect(globalDispatch.status).toBe('blocked');
    expect(globalDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    // 11. Finance app disabled -> Runtime refuses eval with MODULE_OFF (404).
    await seedDraft({
      orgId: orgOff,
      legalEntityId: entityOff1,
      createdBy: ownerOff,
      state: 'failed',
      errorCode: 'STATUS_UNKNOWN',
    });
    await app.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await expect(
      worker.query<FlowEinvoiceDraftHealthCandidate[]>(
        'finance.flow.einvoice_draft_health_eval',
        { legalEntityId: entityOff1 },
        { orgId: orgOff, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // 12. Midnight Vietnam-time rollover protection with explicit yesterday asOfDate.
    const yesterdayIso = await admin(async (c) =>
      (
        await c.query<{ d: string }>(
          `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1, 'YYYY-MM-DD') AS d`,
        )
      ).rows[0]!.d,
    );
    await seedDraft({
      orgId: orgRollover,
      legalEntityId: entityRollover1,
      createdBy: ownerRollover,
      state: 'pending',
      submittedAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
      updatedAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
    });
    const rolloverEval = await worker.query<FlowEinvoiceDraftHealthCandidate[]>(
      'finance.flow.einvoice_draft_health_eval',
      { legalEntityId: entityRollover1, asOfDate: yesterdayIso },
      { orgId: orgRollover, actor: asSystem },
    );
    expect(rolloverEval).toHaveLength(1);
    expect(rolloverEval[0]!.bucket).toBe('stuck_submitting_or_pending');
    expect(rolloverEval[0]!.stuckPendingCount).toBe(1);

    // 13. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty EInvoice Draft Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active EInvoice Draft Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedDraft({
      orgId: orgMany,
      legalEntityId: activeEntity,
      createdBy: ownerMany,
      state: 'draft',
      errorCode: 'TAX_CODE_NEEDED',
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'einvoice_draft_attention_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'failed_or_rejected',
    });
  });
});
