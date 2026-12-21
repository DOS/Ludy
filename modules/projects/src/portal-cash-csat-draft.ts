// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35A Slice 3 (#10913): Read-only, client-safe source query for metered @Vy
// Client Portal Payment-Nudge, CSAT Recovery & Testimonial Drafter
// ('projects.portal.cash_csat_vy_source').
//
// Hard Negative Boundary:
// - Manager-only RBAC gate (access: WRITERS + assertCanManage + assertNotArchived) BEFORE
//   reading any billing, bank, or CSAT records.
// - Reads ONLY client-safe allowlisted facts from ludy_projects.{project, project_milestone,
//   portal_link, portal_csat_rating, portal_feedback, portal_task, project_handover_pack}.
// - NEVER selects internal cost, margin, labor rate, project_expense, retro_* notes,
//   snapshot_json internal fields, raw portal token_hash, allowed_emails, submitter_email_hash,
//   internal recovery_note, or unshared private tasks.
// - Bank account lookup goes exclusively through caller-RLS ctx.query('finance.bank_account_number.list')
//   gated on Finance installed/enabled + owner/admin role (degrades cleanly to null).
import { sql } from 'kysely';
import {
  zProjectPortalCashCsatVyDraftInput,
  type PaymentCollectionIntentView,
  type ProjectBudgetCurrency,
  type ProjectPortalCashCsatChannel,
  type ProjectPortalCashCsatDraftMode,
  type ProjectPortalCashCsatLocale,
  type ProjectPortalCsatTargetKind,
} from '@ludy/kernel-contract';
import { Decimal, VIETQR_MEMO_PATTERN, bankByCode, money, toMoney, vietQrBinOf } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  WRITERS,
  assertCanManage,
  assertNotArchived,
  loadProject,
  userOf,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const DELIVERABLES_LIMIT = 20;
const TITLE_MAX = 180;
const NOTE_MAX = 1000;

export interface ProjectPortalCashCsatPaymentSource {
  milestoneId: string;
  milestoneName: string;
  invoiceRef: string | null;
  currency: ProjectBudgetCurrency;
  billedAmount: string;
  collectedAmount: string;
  remainingAmount: string;
  dueOn: string | null;
  bankName: string | null;
  bankCode: string | null;
  bankAccountNumber: string | null;
  transferMemo: string | null;
}

export interface ProjectPortalCashCsatTargetSource {
  ratingId: string;
  portalLinkId: string;
  rating: number;
  targetKind: ProjectPortalCsatTargetKind;
  targetLabel: string | null;
  authorName: string;
  note: string | null;
  allowTestimonialUse: boolean;
  recoveryStatus: string;
  openFeedbackCount: number;
  completedMilestoneCount: number;
  approvedDeliverableCount: number;
  deliverableTitles: string[];
}

export interface ProjectPortalCashCsatVySource {
  projectId: string;
  projectName: string;
  todayVn: string;
  mode: ProjectPortalCashCsatDraftMode;
  channel: ProjectPortalCashCsatChannel;
  locale: ProjectPortalCashCsatLocale;
  payment: ProjectPortalCashCsatPaymentSource | null;
  csat: ProjectPortalCashCsatTargetSource | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function clampSingleLine(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, max);
}

function clampMultiLine(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  return raw.replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function toBudgetCurrency(raw: string | null | undefined): ProjectBudgetCurrency {
  if (raw === 'USD' || raw === 'EUR') return raw;
  return 'VND';
}

function normalizeIsoDate(raw: Date | string | null | undefined): string | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    return raw.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1]! : null;
}

/**
 * Matches buildPortalVietQrMemo in apps/kernel/src/projects-portal.ts so the
 * transfer memo quoted by Vy matches the client portal VietQR strip verbatim.
 */
function buildPaymentTransferMemo(invoiceRef: string | null, milestoneId: string): string {
  const refCleaned = (invoiceRef ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (refCleaned.length > 0) {
    const candidate = refCleaned.startsWith('LDY')
      ? refCleaned.slice(0, 25)
      : `LDY${refCleaned.slice(0, 22)}`;
    if (VIETQR_MEMO_PATTERN.test(candidate)) return candidate;
  }
  const idClean = milestoneId.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const idPart = idClean.slice(-12);
  return `LDY${idPart || 'PAY'}`;
}

async function resolveAllowlistedPortalBank(
  ctx: QueryContext,
  bankAccountId: string,
): Promise<{ bankCode: string | null; bankName: string | null; accountNumber: string } | null> {
  if (!ctx.installed('finance')) return null;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return null;
  // finance.bank_account_number.list is manager-only (owner/admin) and caller le_scope-filtered.
  if (ctx.role !== 'owner' && ctx.role !== 'admin') return null;

  try {
    const res = await ctx.query('finance.bank_account_number.list', {});
    if (res.status !== 'ok' || !Array.isArray(res.value)) return null;
    for (const row of res.value as ReadonlyArray<{
      id?: unknown;
      accountNumber?: unknown;
      bankCode?: unknown;
    }>) {
      if (row.id !== bankAccountId || typeof row.accountNumber !== 'string') continue;
      const acct = row.accountNumber.trim();
      if (!acct) return null;
      const code =
        typeof row.bankCode === 'string' && row.bankCode.trim().length > 0
          ? row.bankCode.trim().toUpperCase()
          : null;
      const vnBank = code ? bankByCode(code) : undefined;
      return {
        bankCode: code,
        bankName: vnBank?.shortName ?? null,
        accountNumber: acct,
      };
    }
    return null;
  } catch (err: unknown) {
    if (
      err instanceof DomainError &&
      (err.status === 403 || err.status === 404 || err.code === 'MODULE_OFF')
    ) {
      return null;
    }
    throw err;
  }
}

async function resolveLivePaymentIntent(
  ctx: QueryContext,
  paymentIntentId: string,
  referenceCandidates: readonly string[],
): Promise<Pick<PaymentCollectionIntentView, 'status' | 'currency' | 'paidAmount'> | null> {
  if (!ctx.installed('finance')) return null;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return null;

  try {
    if (referenceCandidates.length > 0) {
      const res = await ctx.query<PaymentCollectionIntentView[]>(
        'finance.payment_collection.list_intents',
        { referenceIds: [...referenceCandidates], limit: 100 },
      );
      if (res.status === 'ok' && Array.isArray(res.value)) {
        const found = res.value.find((row) => row.id === paymentIntentId);
        if (found) return found;
      }
    }
    const fallback = await ctx.query<PaymentCollectionIntentView[]>(
      'finance.payment_collection.list_intents',
      { limit: 100 },
    );
    if (fallback.status === 'ok' && Array.isArray(fallback.value)) {
      const found = fallback.value.find((row) => row.id === paymentIntentId);
      if (found) return found;
    }
    return null;
  } catch (err: unknown) {
    if (
      err instanceof DomainError &&
      (err.status === 403 || err.status === 404 || err.code === 'MODULE_OFF')
    ) {
      return null;
    }
    throw err;
  }
}

export const projectPortalCashCsatVySource = defineQuery({
  name: 'projects.portal.cash_csat_vy_source',
  input: zProjectPortalCashCsatVyDraftInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectPortalCashCsatVySource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const channel: ProjectPortalCashCsatChannel = input.channel ?? 'email';
    const locale: ProjectPortalCashCsatLocale = input.locale ?? 'vi';

    if (input.portalLinkId) {
      const linkCheck = await ctx.trx
        .selectFrom('ludy_projects.portal_link')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.portalLinkId)
        .executeTakeFirst();
      if (!linkCheck) {
        throw new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');
      }
    }

    const [vyAccess, aiMeta] = await Promise.all([
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    const base: ProjectPortalCashCsatVySource = {
      projectId: project.id,
      projectName: clampSingleLine(project.name, TITLE_MAX),
      todayVn: aiMeta.todayVn,
      mode: input.mode,
      channel,
      locale,
      payment: null,
      csat: null,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };

    // Short-circuit BEFORE loading any milestone, bank, or CSAT prompt facts when
    // the caller is denied vy.use or their member Vy agent is inactive.
    if (!aiAllowed) {
      return base;
    }

    if (input.mode === 'payment_nudge') {
      const ms = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select([
          'id',
          'name',
          'status',
          'billable_amount',
          'billing_currency',
          'billing_status',
          'billing_due_on',
          'finance_draft_id',
          'payment_intent_id',
          'invoice_ref',
          'billed_amount',
          'collected_amount',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.milestoneId!)
        .executeTakeFirst();

      if (!ms) {
        throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc dự án');
      }

      if (ms.billing_status !== 'invoiced' && ms.billing_status !== 'partially_collected') {
        return base;
      }

      const currency = toBudgetCurrency(ms.billing_currency);
      const billedDec = money(ms.billed_amount ?? ms.billable_amount ?? '0');
      let collectedDec = money(ms.collected_amount ?? '0');
      let intentPaidSameCurrency = false;

      // Reconcile Finance payment_collection_intent paid_amount and paid status ahead of async
      // projects.milestone.sync_collection_from_event so Vy never drafts a nudge for an already-paid balance.
      if (ms.payment_intent_id) {
        const refCandidates = [ms.finance_draft_id, ms.invoice_ref].filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 128,
        );
        const liveIntent = await resolveLivePaymentIntent(ctx, ms.payment_intent_id, refCandidates);
        if (liveIntent) {
          const intentCurrency = liveIntent.currency.trim().toUpperCase();
          if (intentCurrency === currency) {
            if (typeof liveIntent.paidAmount === 'string' && liveIntent.paidAmount.trim().length > 0) {
              const intentPaidDec = money(liveIntent.paidAmount);
              if (intentPaidDec.gt(collectedDec)) {
                collectedDec = intentPaidDec;
              }
            }
            if (liveIntent.status === 'paid') {
              intentPaidSameCurrency = true;
              if (billedDec.gt(collectedDec)) {
                collectedDec = billedDec;
              }
            }
          }
        }
      }

      const diff = billedDec.minus(collectedDec);
      const remainingDec = intentPaidSameCurrency || !diff.gt(0) ? new Decimal(0) : diff;
      if (!remainingDec.gt(0)) {
        return base;
      }

      const invoiceRef = ms.invoice_ref ? clampSingleLine(ms.invoice_ref, 120) || null : null;

      // Select ONLY allowlisted payment strip config from an active portal link (never token_hash/allowed_emails).
      const linkQuery = input.portalLinkId
        ? sql<{ id: string; show_payment_strip: boolean; payment_bank_account_id: string | null }>`
            SELECT pl.id, pl.show_payment_strip, pl.payment_bank_account_id
            FROM ludy_projects.portal_link pl
            WHERE pl.org_id = ${ctx.orgId}::uuid
              AND pl.project_id = ${project.id}::uuid
              AND pl.id = ${input.portalLinkId}::uuid
              AND pl.revoked_at IS NULL
              AND pl.expires_at > pg_catalog.now()
            LIMIT 1`
        : sql<{ id: string; show_payment_strip: boolean; payment_bank_account_id: string | null }>`
            SELECT pl.id, pl.show_payment_strip, pl.payment_bank_account_id
            FROM ludy_projects.portal_link pl
            WHERE pl.org_id = ${ctx.orgId}::uuid
              AND pl.project_id = ${project.id}::uuid
              AND pl.revoked_at IS NULL
              AND pl.expires_at > pg_catalog.now()
              AND pl.show_payment_strip = true
              AND pl.payment_bank_account_id IS NOT NULL
            ORDER BY pl.updated_at DESC, pl.id DESC
            LIMIT 1`;
      const linkRes = await linkQuery.execute(ctx.trx);
      const activeLink = linkRes.rows[0] ?? null;

      let bankName: string | null = null;
      let bankCode: string | null = null;
      let bankAccountNumber: string | null = null;
      let transferMemo: string | null = null;

      if (activeLink?.show_payment_strip && activeLink.payment_bank_account_id) {
        const resolved = await resolveAllowlistedPortalBank(ctx, activeLink.payment_bank_account_id);
        if (resolved) {
          bankName = resolved.bankName;
          bankCode = resolved.bankCode;
          bankAccountNumber = resolved.accountNumber;
          if (
            currency === 'VND' &&
            remainingDec.isInteger() &&
            resolved.bankCode &&
            vietQrBinOf(resolved.bankCode) !== undefined
          ) {
            transferMemo = buildPaymentTransferMemo(invoiceRef, ms.id);
          }
        }
      }

      base.payment = {
        milestoneId: ms.id,
        milestoneName: clampSingleLine(ms.name, TITLE_MAX),
        invoiceRef,
        currency,
        billedAmount: toMoney(billedDec),
        collectedAmount: toMoney(collectedDec),
        remainingAmount: toMoney(remainingDec),
        dueOn: normalizeIsoDate(ms.billing_due_on),
        bankName,
        bankCode,
        bankAccountNumber,
        transferMemo,
      };
      return base;
    }

    // Modes: csat_recovery (1..3) and testimonial_request (4..5).
    // Strictly exclude submitter_email_hash and internal recovery_note.
    let ratingQuery = ctx.trx
      .selectFrom('ludy_projects.portal_csat_rating')
      .select([
        'id',
        'portal_link_id',
        'target_kind',
        'target_id',
        'rating',
        'author_name',
        'note',
        'allow_testimonial_use',
        'recovery_status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.ratingId!);

    if (input.portalLinkId) {
      ratingQuery = ratingQuery.where('portal_link_id', '=', input.portalLinkId);
    }

    const csatRow = await ratingQuery.executeTakeFirst();
    if (!csatRow) {
      throw new DomainError('PORTAL_CSAT_NOT_FOUND', 404, 'Không tìm thấy đánh giá khách hàng');
    }

    const ratingVal = Number(csatRow.rating);
    if (input.mode === 'csat_recovery' && ratingVal > 3) {
      return base;
    }
    if (input.mode === 'testimonial_request' && ratingVal < 4) {
      return base;
    }

    const targetKind = csatRow.target_kind as ProjectPortalCsatTargetKind;
    let targetLabel: string | null = base.projectName;
    if (targetKind === 'milestone') {
      const msRow = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', csatRow.target_id)
        .executeTakeFirst();
      if (msRow?.name) {
        targetLabel = clampSingleLine(msRow.name, TITLE_MAX);
      }
    } else if (targetKind === 'handover_pack') {
      const packRow = await ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select(['kind'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', csatRow.target_id)
        .executeTakeFirst();
      if (packRow?.kind === 'retainer_end') {
        targetLabel = locale === 'en' ? 'Retainer Cycle Handover' : 'Bàn giao chu kỳ Retainer';
      } else {
        targetLabel = locale === 'en' ? 'Project Handover' : 'Bàn giao dự án';
      }
    }

    const [openFeedbackRes, completedMsRes, approvedDeliverablesRes] = await Promise.all([
      sql<{ cnt: number }>`
        SELECT pg_catalog.count(*)::int AS cnt
        FROM ludy_projects.portal_feedback pf
        WHERE pf.org_id = ${ctx.orgId}::uuid
          AND pf.project_id = ${project.id}::uuid
          AND pf.portal_link_id = ${csatRow.portal_link_id}::uuid
          AND pf.resolution_status = 'open'`.execute(ctx.trx),
      sql<{ cnt: number }>`
        SELECT pg_catalog.count(*)::int AS cnt
        FROM ludy_projects.project_milestone pm
        WHERE pm.org_id = ${ctx.orgId}::uuid
          AND pm.project_id = ${project.id}::uuid
          AND pm.status = 'completed'`.execute(ctx.trx),
      sql<{ client_title: string | null }>`
        SELECT pt.client_title
        FROM ludy_projects.portal_task pt
        INNER JOIN LATERAL (
          SELECT pf.verdict
          FROM ludy_projects.portal_feedback pf
          WHERE pf.org_id = pt.org_id
            AND pf.portal_task_id = pt.id
            AND pf.verdict IN ('approved', 'changes_requested')
          ORDER BY pf.created_at DESC, pf.id DESC
          LIMIT 1
        ) latest_fb ON latest_fb.verdict = 'approved'
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND pt.portal_link_id = ${csatRow.portal_link_id}::uuid
        ORDER BY pt.sort_order ASC, pt.id ASC
        LIMIT ${DELIVERABLES_LIMIT}`.execute(ctx.trx),
    ]);

    const deliverableTitles = approvedDeliverablesRes.rows
      .map((r) => clampSingleLine(r.client_title, 140))
      .filter((t) => t.length > 0);

    base.csat = {
      ratingId: csatRow.id,
      portalLinkId: csatRow.portal_link_id,
      rating: ratingVal,
      targetKind,
      targetLabel,
      authorName: clampSingleLine(csatRow.author_name, 120),
      note: csatRow.note ? clampMultiLine(csatRow.note, NOTE_MAX) : null,
      allowTestimonialUse: Boolean(csatRow.allow_testimonial_use),
      recoveryStatus: csatRow.recovery_status,
      openFeedbackCount: Number(openFeedbackRes.rows[0]?.cnt ?? 0),
      completedMilestoneCount: Number(completedMsRes.rows[0]?.cnt ?? 0),
      approvedDeliverableCount: approvedDeliverablesRes.rows.length,
      deliverableTitles,
    };
    return base;
  },
});

export const projectPortalCashCsatDraftQueries = [projectPortalCashCsatVySource] as const;
