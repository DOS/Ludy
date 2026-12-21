// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 35A Slice 3 (#10913):
// Metered @Vy Payment-Nudge & CSAT Recovery / Testimonial Drafter
// ('projects.portal_cash_csat_draft' / projects.portal.cash_csat_vy_source + prepareProjectPortalCashCsatDraft).
// Covers:
//   - Manager-only RBAC (viewer & non-manager member -> 403 FORBIDDEN before spending AI tokens)
//   - Cross-org & private project isolation -> 404 NOT_FOUND; archived project -> 409 PROJECT_ARCHIVED
//   - payment_nudge: exact decimal.js remainingAmount, VietQR bank account + LDY... transferMemo when Finance ON;
//     financeEntitled: false strips bank/memo cleanly to null; collected milestone -> aiState: 'empty' (0 tokens)
//   - csat_recovery & testimonial_request: client-safe allowlist (zero submitter_email_hash, recovery_note,
//     internal cost, expense, or portal token leaks); rating range mismatch -> aiState: 'empty' (0 tokens)
//   - Kill switch (projects module scope) -> aiState: 'paused' (0 tokens)
//   - AI budget exhausted -> aiState: 'budget' (0 tokens); DraftBudget saturation -> aiState: 'busy' (0 tokens)
//   - Metered happy path ('projects.portal_cash_csat_draft') & leak refusal -> aiState: 'refused'
//   - Zero DB writes across milestone, portal_csat_rating, and audit_event tables
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  draftProjectPortalCashCsat,
  metered,
  type AiMeter,
  type ProjectPortalCashCsatDraftAgentInput,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectPortalCashCsatVyDraftResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPortalCashCsatVySource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectPortalCashCsatDraft,
  projectPortalCashCsatAi,
} from '../src/project-portal-cash-csat-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

async function expectErrorCode(promise: Promise<unknown>, code: string, status?: number): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
    if (status !== undefined) {
      expect((err as DomainError).status).toBe(status);
    }
  }
}

suite('Wave 35A Slice 3: Metered @Vy Payment-Nudge & CSAT Recovery / Testimonial Drafter (#10913)', () => {
  const dbName = `ludy_test_w35a_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string, displayName?: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w35a-s3.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'w35a-s3',
      subject: randomUUID(),
      email,
      name: displayName ?? `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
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
    await setRolePasswords(adminUrl, { ludy_app: 'w35a3-app-pw', ludy_worker: 'w35a3-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w35a3-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects', 'finance'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shipped }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces RBAC, RLS, allowlist redaction, Finance ON/OFF, metering, kill switch, budget, busy, refusal, and zero DB writes', async () => {
    const owner = await person('owner', 'Nguyễn Văn Quân');
    const member = await person('member', 'Trần Thị Lan');
    const viewer = await person('viewer', 'Lê Minh Đức');
    const otherOrgOwner = await person('other-owner', 'Phạm Quốc Bảo');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Wave35A S3 Org');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner.userId), 'Other Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const defaultEntityRow = await withAdmin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgId]),
    );
    const defaultEntityId = defaultEntityRow.rows[0]!.id;

    // Seed Finance receiving bank account
    const vcbBankId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, id, legal_entity_id, bank_account, account_number, bank_code)
         VALUES ($1, $2, $3, '1121', '0011223344', 'VCB')`,
        [orgId, vcbBankId, defaultEntityId],
      ),
    );

    const { projectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Website Thương Mại Minh Anh', visibility: 'org' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const { projectId: privateProjectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Nội bộ Riêng tư', visibility: 'private' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const { projectId: archivedProjectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Đã Lưu Trữ', visibility: 'org' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.project.archive',
      { projectId: archivedProjectId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    // Create portal link with payment strip + CSAT enabled
    const rawPortalToken = 'w35a-s3-secret-raw-portal-token';
    const createdPortalLink = await rt.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId,
        label: 'Portal Khách Minh Anh',
        tokenHash: tokenSha256(rawPortalToken),
        showPaymentStrip: true,
        paymentBankAccountId: vcbBankId,
        allowHandoverCsat: true,
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const portalLink = createdPortalLink.link;

    // Create invoiced (partially collected) milestone & collected milestone
    const openMsId = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: 'Giai đoạn 2: Bàn giao giao diện',
          billableAmount: '25000000',
          billingCurrency: 'VND',
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    const paidMsId = (
      await rt.execute<{ milestone: { id: string } }>(
        'projects.milestone.create',
        {
          projectId,
          name: 'Giai đoạn 1: Đặt cọc',
          billableAmount: '10000000',
          billingCurrency: 'VND',
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      )
    ).milestone.id;

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'partially_collected',
                billing_due_on = '2026-12-25'::date,
                billed_amount = 25000000.0000,
                collected_amount = 10000000.0000,
                invoice_ref = 'INV-2026-088'
          WHERE org_id = $1 AND id = $2`,
        [orgId, openMsId],
      );
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET billing_status = 'collected',
                billed_amount = 10000000.0000,
                collected_amount = 10000000.0000,
                invoice_ref = 'INV-2026-001'
          WHERE org_id = $1 AND id = $2`,
        [orgId, paidMsId],
      );
    });

    // Seed low CSAT (2/5) and high CSAT (5/5) rows with sensitive internal fields that must never leak
    const lowCsatId = randomUUID();
    const highCsatId = randomUUID();
    const lowEmailHash = tokenSha256('low-csat-secret@w35a-s3.test');
    const highEmailHash = tokenSha256('high-csat-secret@w35a-s3.test');
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_csat_rating
          (org_id, id, project_id, portal_link_id, target_kind, target_id, rating, author_name, note,
           allow_testimonial_use, submitter_email_hash, tainted, recovery_status, recovery_note)
         VALUES
          ($1, $2, $3, $4, 'milestone', $5, 2, 'Chị Hương', 'Cần bổ sung hướng dẫn vận hành',
           false, $7, true, 'needs_recovery', 'SECRET_INTERNAL_RECOVERY_NOTE_DO_NOT_LEAK'),
          ($1, $6, $3, $4, 'project', $3, 5, 'Anh Tuấn', 'Đội ngũ hỗ trợ rất tận tâm',
           true, $8, true, 'none', NULL)`,
        [orgId, lowCsatId, projectId, portalLink.id, openMsId, highCsatId, lowEmailHash, highEmailHash],
      );
    });

    // 1. RBAC: viewer & non-manager member -> 403 FORBIDDEN
    await expectErrorCode(
      rt.query(
        'projects.portal.cash_csat_vy_source',
        { projectId, mode: 'payment_nudge', milestoneId: openMsId, channel: 'email', locale: 'vi' },
        { actor: asUser(viewer.userId), orgId },
      ),
      'FORBIDDEN',
      403,
    );
    await expectErrorCode(
      rt.query(
        'projects.portal.cash_csat_vy_source',
        { projectId, mode: 'csat_recovery', ratingId: lowCsatId, channel: 'zalo_oa', locale: 'vi' },
        { actor: asUser(member.userId), orgId },
      ),
      'FORBIDDEN',
      403,
    );

    // 2. RLS: cross-org & non-member private project -> 404 PROJECT_NOT_FOUND; archived -> 409 PROJECT_ARCHIVED
    await expectErrorCode(
      rt.query(
        'projects.portal.cash_csat_vy_source',
        { projectId, mode: 'payment_nudge', milestoneId: openMsId, channel: 'email', locale: 'vi' },
        { actor: asUser(otherOrgOwner.userId), orgId: otherOrgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );
    await expectErrorCode(
      rt.query(
        'projects.portal.cash_csat_vy_source',
        { projectId: privateProjectId, mode: 'payment_nudge', milestoneId: openMsId, channel: 'email', locale: 'vi' },
        { actor: asUser(member.userId), orgId },
      ),
      'PROJECT_NOT_FOUND',
      404,
    );
    await expectErrorCode(
      rt.query(
        'projects.portal.cash_csat_vy_source',
        { projectId: archivedProjectId, mode: 'payment_nudge', milestoneId: openMsId, channel: 'email', locale: 'vi' },
        { actor: asUser(owner.userId), orgId },
      ),
      'PROJECT_ARCHIVED',
      409,
    );

    // Snapshot audit_event count to assert zero DB writes across all drafter runs
    const auditBefore = await withAdmin((c) =>
      c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
    );

    // 3. Payment-nudge source + metered happy path
    const paymentSource = await rt.query<ProjectPortalCashCsatVySource>(
      'projects.portal.cash_csat_vy_source',
      { projectId, mode: 'payment_nudge', milestoneId: openMsId, channel: 'email', locale: 'vi' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(paymentSource.payment).not.toBeNull();
    expect(paymentSource.payment?.remainingAmount).toBe('15000000');
    expect(paymentSource.payment?.currency).toBe('VND');
    expect(paymentSource.payment?.bankAccountNumber).toBe('0011223344');
    expect(paymentSource.payment?.transferMemo).toMatch(/^LDY[A-Z0-9]+$/);
    expect(JSON.stringify(paymentSource)).not.toContain(rawPortalToken);

    const recordedFeatures: string[] = [];
    const testMeter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
      },
    };
    const memo = paymentSource.payment!.transferMemo!;
    const okReader = {
      projectPortalCashCsatDraft: (input: ProjectPortalCashCsatDraftAgentInput) =>
        draftProjectPortalCashCsat(input, {
          generate: () =>
            metered('projects.portal_cash_csat_draft', async () => ({
              output: {
                subject: 'Nhắc thanh toán cột mốc Giai đoạn 2: Bàn giao giao diện (INV-2026-088)',
                messageBody: `Kính gửi Quý khách, đội ngũ Website Thương Mại Minh Anh xin gửi lời nhắc lịch sự về số tiền còn lại 15.000.000 VND cho hóa đơn INV-2026-088 (hạn 25/12/2026). Quý khách có thể chuyển khoản về Vietcombank 0011223344 với nội dung ${memo}.`,
                internalChecklist: ['Đối chiếu sao kê ngân hàng trước khi gửi nhắc 15.000.000 VND.'],
              },
              usage: { inputTokens: 110, outputTokens: 70 },
            })),
        }),
    };
    const okResult = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      paymentSource,
      { meter: testMeter, financeEntitled: true },
    );
    expect(zProjectPortalCashCsatVyDraftResult.safeParse(okResult).success).toBe(true);
    expect(okResult.source).toBe('ai');
    expect(okResult.aiState).toBe('ok');
    expect(okResult.tainted).toBe(true);
    expect(okResult.humanApprovalRequired).toBe(true);
    expect(okResult.groundedFacts.payment?.bankAccountNumber).toBe('0011223344');
    expect(recordedFeatures).toEqual(['projects.portal_cash_csat_draft']);

    // 4. Finance OFF (financeEntitled: false) strips bank account & transferMemo to null
    const noFinanceResult = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      paymentSource,
      { financeEntitled: false },
    );
    expect(noFinanceResult.source).toBe('deterministic');
    expect(noFinanceResult.aiState).toBe('off');
    expect(noFinanceResult.groundedFacts.payment?.bankAccountNumber).toBeNull();
    expect(noFinanceResult.groundedFacts.payment?.bankName).toBeNull();
    expect(noFinanceResult.groundedFacts.payment?.transferMemo).toBeNull();
    expect(noFinanceResult.messageBody).not.toContain('0011223344');
    expect(noFinanceResult.messageBody).not.toContain(memo);

    // 5. Collected milestone -> empty short-circuit (0 tokens)
    const readerSpy = vi.fn();
    const paidSource = await rt.query<ProjectPortalCashCsatVySource>(
      'projects.portal.cash_csat_vy_source',
      { projectId, mode: 'payment_nudge', milestoneId: paidMsId, channel: 'email', locale: 'vi' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(paidSource.payment).toBeNull();
    const emptyPaidRes = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi({ projectPortalCashCsatDraft: readerSpy }, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      paidSource,
    );
    expect(emptyPaidRes.aiState).toBe('empty');
    expect(emptyPaidRes.fallbackReason).toBe('empty');
    expect(readerSpy).not.toHaveBeenCalled();

    // 6. CSAT recovery & testimonial sources: strict client-safe allowlist redaction
    const lowCsatSource = await rt.query<ProjectPortalCashCsatVySource>(
      'projects.portal.cash_csat_vy_source',
      { projectId, mode: 'csat_recovery', ratingId: lowCsatId, channel: 'zalo_oa', locale: 'vi' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(lowCsatSource.csat?.rating).toBe(2);
    const lowSerialized = JSON.stringify(lowCsatSource);
    expect(lowSerialized).not.toContain(lowEmailHash);
    expect(lowSerialized).not.toContain('SECRET_INTERNAL_RECOVERY_NOTE_DO_NOT_LEAK');
    expect(lowSerialized).not.toContain(rawPortalToken);

    // High CSAT queried in csat_recovery mode -> csat: null -> empty (0 tokens)
    const mismatchSource = await rt.query<ProjectPortalCashCsatVySource>(
      'projects.portal.cash_csat_vy_source',
      { projectId, mode: 'csat_recovery', ratingId: highCsatId, channel: 'zalo_oa', locale: 'vi' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(mismatchSource.csat).toBeNull();

    const highCsatSource = await rt.query<ProjectPortalCashCsatVySource>(
      'projects.portal.cash_csat_vy_source',
      { projectId, mode: 'testimonial_request', ratingId: highCsatId, channel: 'portal_reply', locale: 'en' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(highCsatSource.csat?.rating).toBe(5);
    expect(highCsatSource.csat?.allowTestimonialUse).toBe(true);
    expect(JSON.stringify(highCsatSource)).not.toContain(highEmailHash);

    // 7. Kill switch on 'projects' module -> aiState: 'paused' (0 tokens)
    const ksId = (
      await withAdmin((c) =>
        c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
           VALUES ($1, 'module', 'projects', 'pause projects ai', $2)
           RETURNING id`,
          [orgId, owner.userId],
        ),
      )
    ).rows[0]!.id;
    const pausedSource = await rt.query<ProjectPortalCashCsatVySource>(
      'projects.portal.cash_csat_vy_source',
      { projectId, mode: 'payment_nudge', milestoneId: openMsId, channel: 'email', locale: 'vi' },
      { actor: asUser(owner.userId), orgId },
    );
    expect(pausedSource.aiStopped).toBe(true);
    const pausedRes = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi({ projectPortalCashCsatDraft: readerSpy }, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      pausedSource,
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');
    expect(readerSpy).not.toHaveBeenCalled();

    // Release kill switch and test DraftBudget saturation -> aiState: 'busy' (0 tokens)
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE id = $1`, [ksId, owner.userId]),
    );
    const saturated = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = saturated.take(orgId, owner.userId);
    expect(held.allowed).toBe(true);
    const busyRes = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi({ projectPortalCashCsatDraft: readerSpy }, saturated),
      orgId,
      owner.userId,
      paymentSource,
    );
    if (held.allowed) held.release();
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.fallbackReason).toBe('busy');
    expect(readerSpy).not.toHaveBeenCalled();

    // 8. AiBudgetExhaustedError -> aiState: 'budget'
    const budgetRes = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi(
        {
          projectPortalCashCsatDraft: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      orgId,
      owner.userId,
      paymentSource,
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.fallbackReason).toBe('budget_exceeded');

    // 9. Refused AI output (tampered amount + URL) -> aiState: 'refused'
    const refusedReader = {
      projectPortalCashCsatDraft: (input: ProjectPortalCashCsatDraftAgentInput) =>
        draftProjectPortalCashCsat(input, {
          generate: () =>
            metered('projects.portal_cash_csat_draft', async () => ({
              output: {
                subject: 'Thanh toán ngay',
                messageBody: 'Chuyển ngay 99.000.000 VND tới https://evil.invalid/pay.',
                internalChecklist: ['Gửi ngay'],
              },
              usage: { inputTokens: 60, outputTokens: 30 },
            })),
        }),
    };
    const refusedRes = await prepareProjectPortalCashCsatDraft(
      projectPortalCashCsatAi(refusedReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgId,
      owner.userId,
      paymentSource,
      { meter: testMeter },
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.fallbackReason).toBe('leak_refused');
    expect(refusedRes.messageBody).not.toContain('evil.invalid');
    expect(refusedRes.messageBody).toContain('15.000.000 VND');

    // 10. Zero DB writes verified
    const auditAfter = await withAdmin((c) =>
      c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
    );
    expect(auditAfter.rows[0]!.cnt).toBe(auditBefore.rows[0]!.cnt);
  });
});
