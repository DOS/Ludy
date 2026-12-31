// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 38-4 (#13797):
//   - Scheduled trigger sign.installment.due (overdue/d0/d3/d7 buckets, idempotency per
//     (flow_id, installment_id, due_date, bucket), decimal.js formatting, strict exclusions)
//   - Starter template sign_installment_due_followup (zero-setup R1 internal review task,
//     AI-off deterministic, zero auto-send emails/proposals)
//   - Vy Routine domain read sign_ops_pulse expanded with sign_overdue_installments and
//     sign_stuck_viewed_48h while preserving sign_upcoming_renewals and sign_pending_post_seal
//   - Strict exclusion of hr_contract, meeting_minutes, retained_org_visible = false,
//     cross-org isolation, and branch-scope fail-closed behavior
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FlowAiDraftRequest, FlowAiRunner } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  FLOW_STARTER_TEMPLATE_BY_KEY,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
  type VyRoutineDomainReadResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  VY_ROUTINE_DOMAIN_READS,
  type FlowDryRunResult,
  type FlowTemplateView,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };

suite('Wave 38-4 sign installment due trigger, template and sign_ops_pulse (#13797)', () => {
  const dbName = `ludy_test_sign_inst_384_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;

  let ownerA = '';
  let ownerB = '';
  let branchMemberA = '';
  let orgA = '';
  let orgB = '';
  let defaultEntityA = '';
  let branchEntityA = '';

  let envCompletedA = '';
  let envSentA = '';
  let envDraftA = '';
  let envVoidedA = '';
  let envHrA = '';
  let envMinPrivA = '';
  let envCompletedB = '';

  let instOverdueCompleted = '';
  let instDueTodayCompleted = '';
  let instDueD3Completed = '';
  let instDueD7Completed = '';
  let instDueD8Completed = '';
  let instPaidOverdue = '';
  let instWaivedOverdue = '';
  let instOverdueSent = '';
  let instOverdueDraft = '';
  let instOverdueVoided = '';
  let instOverdueHr = '';
  let instOverdueMin = '';
  let instOverdueB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedPdfFile(
    targetOrgId: string,
    userId: string,
    tag: string,
  ): Promise<{ id: string; storageKey: string; generation: string; sha256: string }> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'b').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const row = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (
           org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
         ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
         RETURNING id`,
        [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
      );
      return res.rows[0]!;
    });
    return { id: row.id, storageKey, generation, sha256 };
  }

  async function seedEnvelope(
    c: pg.Client,
    opts: {
      orgId: string;
      userId: string;
      title: string;
      status: 'draft' | 'sent' | 'in_progress' | 'completed' | 'voided';
      sourceKind: string;
      file: { id: string; storageKey: string; generation: string; sha256: string };
      retainedOrgVisible?: boolean | null;
      sealStatus?: 'sealed' | null;
    },
  ): Promise<string> {
    const isMinutes = opts.sourceKind === 'meeting_minutes';
    const isCompletedMinutes = isMinutes && opts.status === 'completed';
    const isSealed = opts.status === 'completed' && (opts.sealStatus ?? 'sealed') === 'sealed';
    const id = (
      await c.query<{ id: string }>(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
           sealed_sha256, retained_org_visible, retained_reader_ids, sent_at, completed_at, created_by
         ) VALUES (
           $1, $2, $3, 'sequential', $4, $5, $6,
           $7, $8, $9, 'passed', $10,
           $11, $12, $13, $14, $15, $16
         )
         RETURNING id`,
        [
          opts.orgId,
          opts.title,
          opts.status,
          opts.sourceKind,
          isMinutes ? randomUUID() : null,
          opts.file.id,
          opts.file.storageKey,
          opts.file.generation,
          opts.file.sha256,
          isSealed ? 'sealed' : null,
          isSealed ? randomUUID().replaceAll('-', '').padEnd(64, 'd').slice(0, 64) : null,
          isCompletedMinutes ? (opts.retainedOrgVisible ?? false) : null,
          isCompletedMinutes ? [opts.userId] : null,
          opts.status === 'draft' ? null : new Date(),
          opts.status === 'completed' ? new Date() : null,
          opts.userId,
        ],
      )
    ).rows[0]!.id;
    return id;
  }

  async function seedInstallment(
    c: pg.Client,
    opts: {
      orgId: string;
      envelopeId: string;
      seq: number;
      label: string;
      amount: string;
      offsetDays: number;
      status?: 'pending' | 'paid' | 'waived';
      memoToken: string;
      userId: string;
    },
  ): Promise<string> {
    const res = await c.query<{ id: string }>(
      `INSERT INTO ludy_sign.envelope_installment (
         org_id, envelope_id, seq, label, amount, currency, due_date, memo_token, status, paid_at, created_by, updated_by
       ) VALUES (
         $1, $2, $3, $4, $5::numeric, 'VND',
         (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $6::int,
         $7, $8, $9, $10, $10
       )
       RETURNING id`,
      [
        opts.orgId,
        opts.envelopeId,
        opts.seq,
        opts.label,
        opts.amount,
        opts.offsetDays,
        opts.memoToken,
        opts.status ?? 'pending',
        opts.status === 'paid' ? new Date() : null,
        opts.userId,
      ],
    );
    return res.rows[0]!.id;
  }

  async function seedSigner(
    c: pg.Client,
    opts: {
      orgId: string;
      envelopeId: string;
      name: string;
      signerRole?: 'signer' | 'approver' | 'cc';
      status: 'waiting' | 'pending' | 'viewed' | 'signed';
      viewedHoursAgo?: number | null;
      routingOrder?: number;
    },
  ): Promise<void> {
    await c.query(
      `INSERT INTO ludy_sign.signer (
         org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
         delivery_mode, status, viewed_at, signed_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'Bên B', $6, $7,
         'email', $8,
         CASE WHEN $9::int IS NULL THEN NULL ELSE pg_catalog.now() - ($9::int || ' hours')::interval END,
         CASE WHEN $8 = 'signed' THEN pg_catalog.now() ELSE NULL END
       )`,
      [
        opts.orgId,
        opts.envelopeId,
        `r${opts.routingOrder ?? 1}`,
        opts.routingOrder ?? 1,
        opts.signerRole ?? 'signer',
        opts.name,
        `${randomUUID().slice(0, 8)}@counterparty.example.test`,
        opts.status,
        opts.viewedHoursAgo ?? null,
      ],
    );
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
        commands: [...kernelCommands, ...crmCommands, ...signCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...signQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-inst-384-test',
      subject: randomUUID(),
      email: 'owner-a@inst384.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-inst-384-test',
      subject: randomUUID(),
      email: 'owner-b@inst384.test',
      name: 'Owner B',
    });
    branchMemberA = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-inst-384-test',
      subject: randomUUID(),
      email: 'branch-a@inst384.test',
      name: 'Branch Member A',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Installment Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Installment Org B'));

    await admin(async (c) => {
      defaultEntityA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;

      branchEntityA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhánh HCM', 'branch', $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA, branchMemberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA, branchMemberA, branchEntityA, ownerA],
      );

      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'crm']::text[]))
         WHERE org_id = ANY($1::uuid[])`,
        [[orgA, orgB]],
      );
    });

    const fA = await seedPdfFile(orgA, ownerA, 'inst-a');
    const fHr = await seedPdfFile(orgA, ownerA, 'hr-secret');
    const fMin = await seedPdfFile(orgA, ownerA, 'min-secret');
    const fB = await seedPdfFile(orgB, ownerB, 'inst-b');

    await admin(async (c) => {
      envCompletedA = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'HĐ dịch vụ A',
        status: 'completed',
        sourceKind: 'standalone',
        file: fA,
      });
      envSentA = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'HĐ đang chờ ký A',
        status: 'sent',
        sourceKind: 'standalone',
        file: fA,
      });
      envDraftA = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'HĐ nháp A',
        status: 'draft',
        sourceKind: 'standalone',
        file: fA,
      });
      envVoidedA = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'HĐ đã hủy A',
        status: 'voided',
        sourceKind: 'standalone',
        file: fA,
      });
      envHrA = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-CONTRACT',
        status: 'completed',
        sourceKind: 'hr_contract',
        file: fHr,
      });
      envMinPrivA = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-MEETING-MINUTES',
        status: 'completed',
        sourceKind: 'meeting_minutes',
        file: fMin,
        retainedOrgVisible: false,
      });
      // Note: envelope_retained_scope_check enforces retained_org_visible IS NULL unless
      // source_kind = 'meeting_minutes' AND status = 'completed'; envMinPrivA covers retained_org_visible = false.
      envCompletedB = await seedEnvelope(c, {
        orgId: orgB,
        userId: ownerB,
        title: 'HĐ Org B',
        status: 'completed',
        sourceKind: 'standalone',
        file: fB,
      });

      // Eligible pending installments on completed envelope A (decimal string check included).
      instOverdueCompleted = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 1,
        label: 'Đợt 1 quá hạn',
        amount: '123456789012.0000',
        offsetDays: -5,
        memoToken: 'CK-INST0001',
        userId: ownerA,
      });
      instDueTodayCompleted = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 2,
        label: 'Đợt 2 đến hạn hôm nay',
        amount: '5000000.0000',
        offsetDays: 0,
        memoToken: 'CK-INST0002',
        userId: ownerA,
      });
      instDueD3Completed = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 3,
        label: 'Đợt 3 còn 3 ngày',
        amount: '3000000.0000',
        offsetDays: 3,
        memoToken: 'CK-INST0003',
        userId: ownerA,
      });
      instDueD7Completed = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 4,
        label: 'Đợt 4 còn 7 ngày',
        amount: '2000000.0000',
        offsetDays: 7,
        memoToken: 'CK-INST0004',
        userId: ownerA,
      });
      instDueD8Completed = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 5,
        label: 'Đợt 5 ngoài cửa sổ 7 ngày',
        amount: '1000000.0000',
        offsetDays: 8,
        memoToken: 'CK-INST0005',
        userId: ownerA,
      });

      // Settled installments (excluded from both trigger and pulse).
      instPaidOverdue = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 6,
        label: 'Đợt đã trả',
        amount: '4000000.0000',
        offsetDays: -3,
        status: 'paid',
        memoToken: 'CK-INST0006',
        userId: ownerA,
      });
      instWaivedOverdue = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envCompletedA,
        seq: 7,
        label: 'Đợt miễn giảm',
        amount: '500000.0000',
        offsetDays: -2,
        status: 'waived',
        memoToken: 'CK-INST0007',
        userId: ownerA,
      });

      // Pending overdue installment on sent envelope: eligible for trigger, NOT counted in
      // sign_ops_pulse.sign_overdue_installments (which counts signed/completed contracts only).
      instOverdueSent = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envSentA,
        seq: 1,
        label: 'Đợt đặt cọc chờ ký',
        amount: '2500000.0000',
        offsetDays: -1,
        memoToken: 'CK-INST0008',
        userId: ownerA,
      });

      // Excluded envelope statuses / confidential categories.
      instOverdueDraft = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envDraftA,
        seq: 1,
        label: 'Draft overdue',
        amount: '1000000.0000',
        offsetDays: -4,
        memoToken: 'CK-INST0009',
        userId: ownerA,
      });
      instOverdueVoided = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envVoidedA,
        seq: 1,
        label: 'Voided overdue',
        amount: '1000000.0000',
        offsetDays: -4,
        memoToken: 'CK-INST0010',
        userId: ownerA,
      });
      instOverdueHr = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envHrA,
        seq: 1,
        label: 'SECRET-HR-INST',
        amount: '9000000.0000',
        offsetDays: -4,
        memoToken: 'CK-INST0011',
        userId: ownerA,
      });
      instOverdueMin = await seedInstallment(c, {
        orgId: orgA,
        envelopeId: envMinPrivA,
        seq: 1,
        label: 'SECRET-MIN-INST',
        amount: '8000000.0000',
        offsetDays: -4,
        memoToken: 'CK-INST0012',
        userId: ownerA,
      });

      // Org B overdue installment on completed envelope (cross-org isolation).
      instOverdueB = await seedInstallment(c, {
        orgId: orgB,
        envelopeId: envCompletedB,
        seq: 1,
        label: 'Org B overdue',
        amount: '6000000.0000',
        offsetDays: -2,
        memoToken: 'CK-INSTB001',
        userId: ownerB,
      });

      // Seed stuck-viewed >48h test envelopes for sign_ops_pulse.
      const envStuck49h = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Stuck 49h',
        status: 'sent',
        sourceKind: 'standalone',
        file: fA,
      });
      await seedSigner(c, {
        orgId: orgA,
        envelopeId: envStuck49h,
        name: 'PII-STUCK-SIGNER',
        status: 'viewed',
        viewedHoursAgo: 49,
      });

      const envStuckInProg = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Stuck in progress 72h',
        status: 'in_progress',
        sourceKind: 'standalone',
        file: fA,
      });
      await seedSigner(c, {
        orgId: orgA,
        envelopeId: envStuckInProg,
        name: 'PII-STUCK-2',
        status: 'viewed',
        viewedHoursAgo: 72,
      });

      // Not stuck: viewed 47h ago (< 48h boundary).
      const envViewed47h = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Viewed 47h ago',
        status: 'sent',
        sourceKind: 'standalone',
        file: fA,
      });
      await seedSigner(c, {
        orgId: orgA,
        envelopeId: envViewed47h,
        name: 'Fresh viewer',
        status: 'viewed',
        viewedHoursAgo: 47,
      });

      // Not stuck: CC recipient viewed 60h ago.
      const envCcViewed = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'CC viewed 60h ago',
        status: 'sent',
        sourceKind: 'standalone',
        file: fA,
      });
      await seedSigner(c, {
        orgId: orgA,
        envelopeId: envCcViewed,
        name: 'CC Viewer',
        signerRole: 'cc',
        status: 'viewed',
        viewedHoursAgo: 60,
      });

      // Excluded from pulse: confidential hr_contract / meeting_minutes / retained_org_visible=false viewed 60h ago.
      const envHrStuck = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-STUCK',
        status: 'sent',
        sourceKind: 'hr_contract',
        file: fHr,
      });
      await seedSigner(c, {
        orgId: orgA,
        envelopeId: envHrStuck,
        name: 'HR Secret Signer',
        status: 'viewed',
        viewedHoursAgo: 60,
      });

      const envMinStuck = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-MIN-STUCK',
        status: 'sent',
        sourceKind: 'meeting_minutes',
        file: fMin,
      });
      await seedSigner(c, {
        orgId: orgA,
        envelopeId: envMinStuck,
        name: 'Minutes Secret Signer',
        status: 'viewed',
        viewedHoursAgo: 60,
      });


      // Also add 1 upcoming renewal in Org A to verify sign_upcoming_renewals & sign_pending_post_seal preservation.
      await c.query(
        `INSERT INTO ludy_sign.envelope_obligation (
           org_id, envelope_id, counterparty_name, expiry_date, renewal_notice_days, auto_renew, status, confirmed_by, confirmed_at
         ) VALUES (
           $1, $2, 'PII-OBLIGATION', (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 10, 30, false, 'confirmed', $3, now()
         )`,
        [orgA, envCompletedA, ownerA],
      );

      // Org B stuck envelope (cross-org isolation).
      const envStuckB = await seedEnvelope(c, {
        orgId: orgB,
        userId: ownerB,
        title: 'Org B Stuck',
        status: 'sent',
        sourceKind: 'standalone',
        file: fB,
      });
      await seedSigner(c, {
        orgId: orgB,
        envelopeId: envStuckB,
        name: 'Org B Viewer',
        status: 'viewed',
        viewedHoursAgo: 55,
      });
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('installs sign_installment_due_followup in one click with optional ai.draft step and no auto-send', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('sign.installment.due');
    expect(VY_ROUTINE_DOMAIN_READS).toContain('sign_ops_pulse');

    const spec = FLOW_STARTER_TEMPLATE_BY_KEY.get('sign_installment_due_followup');
    expect(spec).toBeDefined();
    expect(spec!.hasAiStep).toBe(true);

    const templates = await app.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const entry = templates.find((t) => t.templateKey === 'sign_installment_due_followup');
    expect(entry).toBeDefined();
    expect(entry!.readyForOrg).toBe(true);
    expect(entry!.maxRisk).toBe('R1');
    expect(entry!.hasAiStep).toBe(true);
    expect(entry!.triggerEvent).toBe('sign.installment.due');
    expect(entry!.proposalActionCount).toBe(0);

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'sign_installment_due_followup',
        enable: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('sign.installment.due');
    expect(flow.maxRisk).toBe('R1');
    expect(flow.legalEntityId).toBeNull();
    expect(flow.steps[0]?.actionType).toBe('ai.draft');
    expect(flow.steps[0]?.config.purpose).toBe('sign_installment_reminder');
  });

  it('sweeps eligible installments idempotently, excludes confidential/settled/closed rows, and creates R1 task only', async () => {
    const flows = await app.query<FlowView[]>(
      'kernel.flow.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const flow = flows.find((f) => f.templateKey === 'sign_installment_due_followup')!;

    const firstSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );

    const candidateIds = firstSweep.candidates.map((c) => c.rawPayload.installmentId);
    expect(candidateIds).toContain(instOverdueCompleted);
    expect(candidateIds).toContain(instDueTodayCompleted);
    expect(candidateIds).toContain(instDueD3Completed);
    expect(candidateIds).toContain(instDueD7Completed);
    expect(candidateIds).toContain(instOverdueSent);

    // Strictly excluded rows.
    expect(candidateIds).not.toContain(instDueD8Completed);
    expect(candidateIds).not.toContain(instPaidOverdue);
    expect(candidateIds).not.toContain(instWaivedOverdue);
    expect(candidateIds).not.toContain(instOverdueDraft);
    expect(candidateIds).not.toContain(instOverdueVoided);
    expect(candidateIds).not.toContain(instOverdueHr);
    expect(candidateIds).not.toContain(instOverdueMin);
    expect(candidateIds).not.toContain(instOverdueB);

    const serialized = JSON.stringify(firstSweep.candidates);
    expect(serialized).not.toContain('CK-INST');
    expect(serialized).not.toContain('SECRET-');

    // Verify exact decimal string formatting (no trailing zeros, no JS floats).
    const overdueCandidate = firstSweep.candidates.find(
      (c) => c.rawPayload.installmentId === instOverdueCompleted,
    )!;
    expect(overdueCandidate.rawPayload.amount).toBe('123456789012');
    expect(overdueCandidate.rawPayload.bucket).toBe('overdue');
    expect(overdueCandidate.rawPayload.overdueDays).toBe(5);
    expect(overdueCandidate.rawPayload.daysUntilDue).toBe(-5);

    const d0Candidate = firstSweep.candidates.find(
      (c) => c.rawPayload.installmentId === instDueTodayCompleted,
    )!;
    expect(d0Candidate.rawPayload.amount).toBe('5000000');
    expect(d0Candidate.rawPayload.bucket).toBe('d0');
    expect(d0Candidate.rawPayload.overdueDays).toBe(0);

    const d3Candidate = firstSweep.candidates.find(
      (c) => c.rawPayload.installmentId === instDueD3Completed,
    )!;
    expect(d3Candidate.rawPayload.bucket).toBe('d3');

    const d7Candidate = firstSweep.candidates.find(
      (c) => c.rawPayload.installmentId === instDueD7Completed,
    )!;
    expect(d7Candidate.rawPayload.bucket).toBe('d7');

    // Dispatch all candidates once through waiting_ai -> ai.draft (AI-off fallback or stubbed AI) -> resume.
    // Verify internal review task includes Vietnamese reminder draft and ZERO mail/proposals are sent.
    const capturedDraftReqs: FlowAiDraftRequest[] = [];
    const stubDraftRunner: FlowAiRunner = {
      executeStep: async (req) => {
        if (req.kind === 'ai.draft') capturedDraftReqs.push(req);
        return {
          mode: 'ai_executed',
          tainted: true,
          output: {
            subject: 'Nhắc thanh toán đợt 1 (bản nháp AI)',
            body: 'Chào anh/chị, xin phép nhắc thanh toán 5.000.000 VND theo hợp đồng eSign (chờ kiểm tra thủ công).',
          },
          tokensIn: 30,
          tokensOut: 22,
          reasonCode: null,
        };
      },
    };
    const meter = systemMeter(worker, { defaultMonthlyBudget: '100' });
    for (const cand of firstSweep.candidates) {
      const firstPass = await runAutomationFlowJob(
        { runtime: worker },
        {
          orgId: orgA,
          flowId: flow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'sign.installment.due',
          rawPayload: cand.rawPayload,
          idempotencyKey: cand.idempotencyKey,
        },
      );
      expect(firstPass.status).toBe('waiting_ai');
      expect(firstPass.runId).toBeTruthy();

      const useStubAi = cand.rawPayload.installmentId === instDueTodayCompleted;
      const aiRes = await runAutomationFlowAiJob(
        {
          runtime: worker,
          flowAiRunner: useStubAi ? stubDraftRunner : null,
          aiMeter: meter,
        },
        {
          orgId: orgA,
          flowId: flow.id,
          runId: firstPass.runId!,
          stepIndex: 0,
          idempotencyKey: cand.idempotencyKey,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'sign.installment.due',
          rawPayload: cand.rawPayload,
        },
      );
      expect(aiRes.resume).toBe(true);
      expect(aiRes.executionMode).toBe(useStubAi ? 'ai_executed' : 'ai_fallback');
      expect(aiRes.dispatchJob).toBeDefined();

      const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
      expect(resumed.status).toBe('succeeded');
      expect(resumed.proposalsEnqueued).toHaveLength(0);
    }

    expect(capturedDraftReqs).toHaveLength(1);
    expect(capturedDraftReqs[0]?.purpose).toBe('sign_installment_reminder');
    expect(capturedDraftReqs[0]?.facts['installment.amount']).toBe('5000000');
    expect(capturedDraftReqs[0]?.facts['envelope.status']).toBe('completed');
    expect(capturedDraftReqs[0]?.sourceText).toContain('Signed contract installment');
    expect(JSON.stringify(capturedDraftReqs[0])).not.toContain('CK-INST');
    expect(JSON.stringify(capturedDraftReqs[0])).not.toContain('SECRET-');

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task
         WHERE org_id = $1 AND title LIKE 'Rà soát đợt thanh toán #%'`,
        [orgA],
      );
      expect(tasks.rows.length).toBe(5);
      const overdueTask = tasks.rows.find((t) => t.description.includes('123456789012 VND'));
      expect(overdueTask).toBeDefined();
      expect(overdueTask!.description).toContain('số ngày quá hạn: 5');
      expect(overdueTask!.description).toContain('Bản nháp nhắc thanh toán');
      expect(overdueTask!.description).toContain('KHÔNG tự động gửi');
      expect(overdueTask!.description).toContain('123.456.789.012 VND');
      expect(overdueTask!.description).toContain('Chúng tôi xin phép');
      expect(overdueTask!.description).not.toContain('Ludy xin phép');
      expect(overdueTask!.description).not.toContain('CK-INST');

      const aiDraftedTask = tasks.rows.find((t) => t.description.includes('bản nháp AI'));
      expect(aiDraftedTask).toBeDefined();

      const mailCount = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
        [orgA],
      );
      expect(Number(mailCount.rows[0]!.cnt)).toBe(0);
    });

    // Re-running sweep in the same window returns zero duplicate candidates.
    const secondSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(secondSweep.candidates).toHaveLength(0);

    // Direct dispatch of confidential/settled/closed installments is blocked cleanly.
    for (const [label, instId, envId] of [
      ['hr_contract', instOverdueHr, envHrA],
      ['meeting_minutes_private', instOverdueMin, envMinPrivA],
      ['paid', instPaidOverdue, envCompletedA],
      ['waived', instWaivedOverdue, envCompletedA],
      ['draft', instOverdueDraft, envDraftA],
      ['voided', instOverdueVoided, envVoidedA],
      ['cross_org', instOverdueB, envCompletedB],
    ] as const) {
      const blocked = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.installment.due',
          rawPayload: { installmentId: instId, envelopeId: envId },
          idempotencyKey: `direct-blocked:${label}:${randomUUID()}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(blocked.status, label).toBe('blocked');
      expect(blocked.reasonCode, label).toBe('RECORD_UNREADABLE');
    }

    // Dry run returns only the 5 eligible Org A installments for whole-org admin, zero PII.
    const orgDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'sign.installment.due', limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(orgDryRun.checked).toBe(5);
    expect(orgDryRun.matched).toBe(5);
    expect(JSON.stringify(orgDryRun.samples)).not.toContain('CK-INST');
    expect(JSON.stringify(orgDryRun.samples)).not.toContain('SECRET-');

    // Entity-scoped dry run and branch-scoped flow fail closed.
    const entityDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'sign.installment.due',
        legalEntityId: defaultEntityA,
        limit: 20,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(entityDryRun.checked).toBe(0);
    expect(entityDryRun.samples).toEqual([]);

    const scopedFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Scoped installment flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.installment.due',
        legalEntityId: branchEntityA,
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: scopedFlow.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const scopedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: scopedFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(scopedSweep.candidates).toEqual([]);
  });

  it('expands sign_ops_pulse with sign_overdue_installments and sign_stuck_viewed_48h, enforces exclusions and branch-scope fail-closed', async () => {
    const pulseA = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pulseA.privateRead).toBe(false);
    // Preserved Wave 37-5 metrics: 1 upcoming renewal (envCompletedA), 1 pending post-seal (envCompletedA).
    expect(pulseA.counts.sign_upcoming_renewals).toBe(1);
    expect(pulseA.counts.sign_pending_post_seal).toBe(1);
    // New Wave 38-4 metrics:
    // - overdue signed-contract installments: instOverdueCompleted only (excludes due-today, sent,
    //   draft, voided, paid, waived, hr_contract, meeting_minutes, retained_org_visible=false, Org B).
    expect(pulseA.counts.sign_overdue_installments).toBe(1);
    // - stuck viewed >48h: envStuck49h + envStuckInProg only (excludes 47h, CC, hr_contract,
    //   meeting_minutes, retained_org_visible=false, Org B).
    expect(pulseA.counts.sign_stuck_viewed_48h).toBe(2);
    expect(pulseA.recordsReadCount).toBe(5);
    expect(pulseA.summary).not.toMatch(/[\u2013\u2014]/);
    expect(pulseA.summary).not.toContain('PII-');
    expect(pulseA.summary).not.toContain('SECRET-');
    expect(pulseA.summary).not.toContain('CK-INST');

    // System worker read matches owner read.
    const pulseSysA = await worker.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: ownerA, domainRead: 'sign_ops_pulse' },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(pulseSysA.counts).toEqual(pulseA.counts);

    // Explicit legalEntityId fails closed.
    const pulseEntityScoped = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse', legalEntityId: branchEntityA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pulseEntityScoped.counts).toEqual({
      sign_upcoming_renewals: 0,
      sign_pending_post_seal: 0,
      sign_overdue_installments: 0,
      sign_stuck_viewed_48h: 0,
    });
    expect(pulseEntityScoped.recordsReadCount).toBe(0);

    // Branch-scoped member caller fails closed (both direct and system read).
    const pulseBranchMember = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(branchMemberA), orgId: orgA },
    );
    expect(pulseBranchMember.counts).toEqual({
      sign_upcoming_renewals: 0,
      sign_pending_post_seal: 0,
      sign_overdue_installments: 0,
      sign_stuck_viewed_48h: 0,
    });
    expect(pulseBranchMember.recordsReadCount).toBe(0);

    await expect(
      worker.query<VyRoutineDomainReadResult>(
        'kernel.vy.routine.domain_read_system',
        { ownerUserId: branchMemberA, domainRead: 'sign_ops_pulse' },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'ROUTINE_OWNER_INELIGIBLE' });

    const pulseBranchSys = await worker.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: branchMemberA, domainRead: 'sign_ops_pulse', legalEntityId: branchEntityA },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(pulseBranchSys.counts).toEqual({
      sign_upcoming_renewals: 0,
      sign_pending_post_seal: 0,
      sign_overdue_installments: 0,
      sign_stuck_viewed_48h: 0,
    });
    expect(pulseBranchSys.recordsReadCount).toBe(0);

    // Org B sees only its own 1 overdue installment and 1 stuck envelope.
    const pulseB = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(pulseB.counts).toEqual({
      sign_upcoming_renewals: 0,
      sign_pending_post_seal: 1,
      sign_overdue_installments: 1,
      sign_stuck_viewed_48h: 1,
    });
    expect(pulseB.recordsReadCount).toBe(3);

    // Disabled sign app returns zeros cleanly.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
        [orgB],
      );
    });
    const pulseBOff = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(pulseBOff.counts).toEqual({
      sign_upcoming_renewals: 0,
      sign_pending_post_seal: 0,
      sign_overdue_installments: 0,
      sign_stuck_viewed_48h: 0,
    });
    expect(pulseBOff.recordsReadCount).toBe(0);
  });

  it('installs sign_envelope_expiring_soon_review with confidentiality exclusions and branch-scope fail-closed (#13967)', async () => {
    const fQuote = await seedPdfFile(orgA, ownerA, 'exp-quote');
    const fHrExp = await seedPdfFile(orgA, ownerA, 'exp-hr');
    const fMinExp = await seedPdfFile(orgA, ownerA, 'exp-minutes');
    const soonIso = new Date(Date.now() + 2 * 86_400_000).toISOString();

    let expNormalId = '';
    let expHrId = '';
    let expMinutesId = '';
    await admin(async (c) => {
      // Note: envelope_retained_scope_check requires retained_org_visible/retained_reader_ids to be NULL
      // for status = 'sent'; the SQL filter `retained_org_visible IS DISTINCT FROM false` is defense-in-depth.
      expNormalId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Expiring quote envelope',
        status: 'sent',
        sourceKind: 'crm_quote',
        file: fQuote,
      });
      expHrId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-EXPIRING',
        status: 'sent',
        sourceKind: 'hr_contract',
        file: fHrExp,
      });
      expMinutesId = await seedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-MINUTES-EXPIRING',
        status: 'sent',
        sourceKind: 'meeting_minutes',
        file: fMinExp,
      });
      await c.query(
        `UPDATE ludy_sign.envelope
         SET expires_at = $2::timestamptz
         WHERE org_id = $1 AND id = ANY($3::uuid[])`,
        [orgA, soonIso, [expNormalId, expHrId, expMinutesId]],
      );
    });

    const expFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'sign_envelope_expiring_soon_review', enable: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(expFlow.status).toBe('enabled');
    expect(expFlow.triggerEvent).toBe('sign.envelope.expiring_soon');
    expect(expFlow.maxRisk).toBe('R1');

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: expFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const ids = sweep.candidates.map((c) => c.rawPayload.envelopeId);
    expect(ids).toContain(expNormalId);
    expect(ids).not.toContain(expHrId);
    expect(ids).not.toContain(expMinutesId);

    const normalCand = sweep.candidates.find((c) => c.rawPayload.envelopeId === expNormalId)!;
    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: expFlow.id,
        triggerEventId: normalCand.triggerEventId,
        triggerEventType: 'sign.envelope.expiring_soon',
        rawPayload: normalCand.rawPayload,
        idempotencyKey: normalCand.idempotencyKey,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatched.status).toBe('succeeded');
    expect(dispatched.proposalsEnqueued).toHaveLength(0);

    // Direct dispatch of hr_contract and meeting_minutes is rejected.
    for (const badId of [expHrId, expMinutesId]) {
      const blocked = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: expFlow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.expiring_soon',
          rawPayload: { envelopeId: badId, daysUntilExpiry: 2 },
          idempotencyKey: `exp-blocked:${badId}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(blocked.status).toBe('blocked');
      expect(blocked.reasonCode).toBe('RECORD_UNREADABLE');
    }

    // Second sweep deduplicates cleanly.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: expFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweep2.candidates.filter((c) => c.rawPayload.envelopeId === expNormalId)).toHaveLength(0);

    // Dry run returns only non-confidential expiring envelopes for whole-org admin, failing closed for entity scope.
    const expDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: expFlow.id, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(expDryRun.samples.map((s) => s.summary.envelopeId)).toContain(expNormalId);
    expect(expDryRun.samples.map((s) => s.summary.envelopeId)).not.toContain(expHrId);
    expect(expDryRun.samples.map((s) => s.summary.envelopeId)).not.toContain(expMinutesId);

    const expEntityDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.expiring_soon',
        legalEntityId: branchEntityA,
        limit: 20,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(expEntityDryRun.checked).toBe(0);
    expect(expEntityDryRun.samples).toEqual([]);

    // Branch/entity-scoped expiring_soon flow fails closed.
    const scopedExpFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Scoped expiring flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.envelope.expiring_soon',
        legalEntityId: branchEntityA,
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await app.execute('kernel.flow.enable', { flowId: scopedExpFlow.id }, { actor: asUser(ownerA), orgId: orgA });
    const scopedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: scopedExpFlow.id, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(scopedSweep.candidates).toEqual([]);
  });
});
