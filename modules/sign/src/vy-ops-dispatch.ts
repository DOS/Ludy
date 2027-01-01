// SPDX-License-Identifier: AGPL-3.0-only
// Wave 41-2 Vy -> eSign non-confidential operational dispatch v1 (#14017).
// Security & confidentiality invariants:
// - Strictly whole-org human owner/admin callers: agent (member_vy_sealed_closed), MCP (mcp_sealed_closed),
//   branch-scoped actors (branch_scope_sealed_closed), and non-admin roles are rejected with 403.
// - Mirrors hr.vy_ops.* cross-admin (403) and NULL-owner (409 ROUTINE_OWNER_INELIGIBLE) checks.
// - Zero migrations, zero shared-core edits, zero new tables.
// - Excludes hr_contract, meeting_minutes, and retained_org_visible = false in SQL AND JS on every pack.
// - Returns ONLY aggregate counts, closed enums, currency-grouped decimal totals (decimal.js),
//   ephemeral aliases (S1..Sn), and day buckets. Zero envelope IDs, titles, signer names, emails, or clauses.
// - Reuses modules/sign/src/pulse.ts, modules/sign/src/post-seal.ts, and modules/sign/src/flow-draft.ts
//   confidentiality constants/helpers.
// - Optional stageTasks: true creates ONLY one generic zero-count, zero-ID, zero-title, zero-amount
//   review reminder via ctx.run('kernel.task.create', ...).
// - Zero auto-send, zero auto-sign, zero signing-token minting.
import { sql } from 'kysely';
import { Decimal, money } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import {
  SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
  SIGN_VY_OPS_ALERTS_MAX,
  SIGN_VY_OPS_DISPATCH_KINDS,
  vietnamToday,
  zSignVyOpsDispatchInput,
  zSignVyOpsDispatchResult,
  zSignVyOpsReadinessInput,
  zSignVyOpsReadinessResult,
  type SignVyOpsAlertKind,
  type SignVyOpsBulkVelocityAndDepositHealthPack,
  type SignVyOpsCurrencyTotals,
  type SignVyOpsDayBucket,
  type SignVyOpsDayBucketCounts,
  type SignVyOpsDepositCurrencyTotals,
  type SignVyOpsDispatchInput,
  type SignVyOpsDispatchResult,
  type SignVyOpsDraftTaskSpec,
  type SignVyOpsObligationCurrencyTotals,
  type SignVyOpsObligationsAndMilestonesPack,
  type SignVyOpsPackPayload,
  type SignVyOpsPostSealHandoffPack,
  type SignVyOpsReadinessInput,
  type SignVyOpsReadinessResult,
  type SignVyOpsRenewalAlertItem,
  type SignVyOpsRenewalExpiryPack,
  type SignVyOpsStuckAndInstallmentsPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { computeSignAnalyticsSummary } from './analytics.ts';
import { trimDepositDecimalString } from './deposit.ts';
import { assertAllowedFlowSourceKind } from './flow-draft.ts';
import { addDaysIso, dayEpochDays, parseStoredObligationItems, parseStoredProposal } from './obligations.ts';
import { inferDeterministicContractDirection } from './post-seal.ts';
import {
  SIGN_STUCK_VIEWED_HOURS,
  SIGN_STUCK_VIEWED_MS,
  computeConversionRatePct,
  computeTurnaroundMetrics,
} from './pulse.ts';
import type { SignCommandList, SignQueryList } from './shared.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const CONFIDENTIAL_SOURCE_KIND_SET: ReadonlySet<string> = new Set(
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
);
const ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST = [
  ...SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  'external_archived',
] as const;
const ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS: ReadonlySet<string> = new Set(
  ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
);

const EXPIRING_SOON_URGENT_HOURS = 72;
const RENEWAL_SCAN_LIMIT = 500;
const EXPIRING_SCAN_LIMIT = 500;
const POST_SEAL_SCAN_LIMIT = 500;
const PULSE_METRICS_SCAN_LIMIT = 2000;
const STUCK_SCAN_LIMIT = 500;
const INSTALLMENT_SCAN_LIMIT = 500;
const OBLIGATIONS_SCAN_LIMIT = 500;
const BULK_VELOCITY_SCAN_LIMIT = 2000;
const DEPOSIT_SCAN_LIMIT = 500;
const CURRENCY_TOTALS_MAX = 8;

const SIGN_READINESS_HINT_ACTIVE_VI =
  'Vy sẵn sàng tổng hợp 5 gói vận hành eSign không mật; loại trừ hợp đồng lao động, biên bản họp và hồ sơ riêng tư.';
const SIGN_READINESS_HINT_ACTIVE_EN =
  'Vy is ready to prepare 5 non-confidential eSign operations packs; HR contracts, meeting minutes, and private retained envelopes are excluded.';
const SIGN_READINESS_HINT_OFF_VI =
  'Ứng dụng Ký kết (eSign) hiện đang tắt cho tổ chức này. Quản trị viên có thể bật lại trong Cài đặt -> Ứng dụng.';
const SIGN_READINESS_HINT_OFF_EN =
  'The eSign app is currently disabled for this organization. An admin can re-enable it in Settings -> Apps.';

// Generic zero-count, zero-ID, zero-title, zero-amount reminder for org-visible ludy_kernel.task rows.
const SHARED_TASK_TITLE_VI = 'Kiểm tra gói vận hành Ký kết (chỉ quản trị viên)';
const SHARED_TASK_TITLE_EN = 'Review eSign operations pack (admin only)';
const SHARED_TASK_DESC_VI =
  'Có hạng mục vận hành Ký kết không mật cần chủ sở hữu hoặc quản trị viên rà soát trong ứng dụng Ký kết. Chi tiết, mã hồ sơ và số tiền được ẩn khỏi đầu việc dùng chung.';
const SHARED_TASK_DESC_EN =
  'A non-confidential eSign operations pack is ready for owner or admin review inside the eSign app. Envelope IDs, titles, counts, and amounts are omitted from shared tasks.';

type DecimalInstance = InstanceType<typeof Decimal>;

function isConfidentialEnvelopeRow(row: {
  source_kind: string;
  retained_org_visible: boolean | null;
}): boolean {
  if (CONFIDENTIAL_SOURCE_KIND_SET.has(row.source_kind)) return true;
  if (row.retained_org_visible === false) return true;
  if (!ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS.has(row.source_kind)) return true;
  try {
    if (row.source_kind !== 'external_archived') {
      assertAllowedFlowSourceKind(row.source_kind);
    }
  } catch {
    return true;
  }
  return false;
}

function assertSignVyOpsHumanManager(
  ctx: Pick<QueryContext | CommandContext, 'actor' | 'role'>,
  expectedOwnerUserId?: string | null,
): string {
  if (ctx.actor.type === 'agent') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đăng nhập trực tiếp mới được điều phối tác vụ ký kết',
      { rule: 'member_vy_sealed_closed' },
    );
  }
  if (ctx.actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới được điều phối tác vụ ký kết',
    );
  }
  if (ctx.actor.mcp) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Kết nối MCP không được phép điều phối tác vụ vận hành ký kết',
      { rule: 'mcp_sealed_closed' },
    );
  }
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới xem và điều phối được gói vận hành ký kết này',
    );
  }
  if (expectedOwnerUserId === null) {
    throw new DomainError(
      'ROUTINE_OWNER_INELIGIBLE',
      409,
      'Chủ sở hữu tác vụ ký kết không còn hợp lệ',
      { haltReason: 'owner_removed' },
    );
  }
  if (
    expectedOwnerUserId !== undefined &&
    expectedOwnerUserId.toLowerCase() !== ctx.actor.userId.toLowerCase()
  ) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người phụ trách mới có thể chạy tác vụ ký kết này',
    );
  }
  return ctx.actor.userId;
}

async function assertWholeOrgScope(
  ctx: Pick<QueryContext | CommandContext, 'trx'>,
): Promise<void> {
  // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for branch-scoped actors,
  // matching sign_ops_pulse and sign.envelope.expiring_soon (#13986).
  const { rows } = await sql<{ whole_org: boolean }>`
    SELECT coalesce('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) AS whole_org
  `.execute(ctx.trx);
  if (rows[0]?.whole_org !== true) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Tài khoản giới hạn theo chi nhánh không được xem gói vận hành ký kết toàn công ty',
      { rule: 'branch_scope_sealed_closed' },
    );
  }
}

async function readSignVyOpsAiMeta(
  ctx: Pick<QueryContext | CommandContext, 'trx' | 'orgId'>,
): Promise<{ aiStopped: boolean; aiBudgetSpent: boolean }> {
  const { rows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
    SELECT
      (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'sign'))
        )
      ) AS ai_stopped,
      ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'sign', NULL::uuid) AS budget_spent
  `.execute(ctx.trx);
  return {
    aiStopped: rows[0]?.ai_stopped === true,
    aiBudgetSpent: rows[0]?.budget_spent === true,
  };
}

async function isSignAppEnabled(
  ctx: Pick<QueryContext | CommandContext, 'trx' | 'orgId'> &
    Partial<Pick<QueryContext | CommandContext, 'appEnabled' | 'installed'>>,
): Promise<boolean> {
  if (typeof ctx.appEnabled === 'function') {
    return ctx.appEnabled('sign');
  }
  const { rows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled
  `.execute(ctx.trx);
  return rows[0]?.enabled === true;
}

function dayBucketOf(daysRemaining: number): SignVyOpsDayBucket {
  if (daysRemaining < 0) return 'overdue';
  if (daysRemaining <= 7) return 'd0_7';
  if (daysRemaining <= 14) return 'd8_14';
  if (daysRemaining <= 30) return 'd15_30';
  if (daysRemaining <= 90) return 'd31_90';
  return 'd91_plus';
}

function dateYmdOf(raw: Date | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : vietnamToday(d);
  }
  return Number.isNaN(raw.getTime()) ? null : vietnamToday(raw);
}

async function buildRenewalAndExpiryPack(
  ctx: CommandContext,
  asOf: string,
  horizonDays: number,
  now: Date,
): Promise<SignVyOpsRenewalExpiryPack> {
  const todayEpoch = dayEpochDays(asOf);
  const horizonEndYmd = addDaysIso(asOf, horizonDays);
  const urgentExpiryCutoff = new Date(now.getTime() + EXPIRING_SOON_URGENT_HOURS * 3_600_000);
  const horizonExpiryCutoff = new Date(now.getTime() + horizonDays * 86_400_000);
  const expiringScanCutoff = new Date(
    Math.max(urgentExpiryCutoff.getTime(), horizonExpiryCutoff.getTime()),
  );

  const [obligationRows, expiringRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .select([
        'o.expiry_date',
        'o.renewal_notice_days',
        'e.source_kind',
        'e.retained_org_visible',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(o.org_id, 'sign')`)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('o.expiry_date', 'is not', null)
      .where('e.status', '=', 'completed')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where(
        sql<boolean>`(o.expiry_date <= ${horizonEndYmd}::date OR (o.renewal_notice_days IS NOT NULL AND (o.expiry_date - o.renewal_notice_days) <= ${asOf}::date))`,
      )
      .orderBy('o.expiry_date', 'asc')
      .limit(RENEWAL_SCAN_LIMIT + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select(['e.expires_at', 'e.source_kind', 'e.retained_org_visible'])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', 'in', ['sent', 'in_progress'])
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where('e.expires_at', 'is not', null)
      .where('e.expires_at', '>', now)
      .where('e.expires_at', '<=', expiringScanCutoff)
      .orderBy('e.expires_at', 'asc')
      .limit(EXPIRING_SCAN_LIMIT + 1)
      .execute(),
  ]);

  let truncated = obligationRows.length > RENEWAL_SCAN_LIMIT || expiringRows.length > EXPIRING_SCAN_LIMIT;
  let upcomingRenewalsCount = 0;
  let overdueRenewalsCount = 0;
  let noticeWindowDueCount = 0;
  let noticeWindowBeyondHorizonCount = 0;
  let expiringSoonSentCount = 0;
  let expiringSoonHorizonCount = 0;

  const rawAlerts: Array<{ kind: SignVyOpsAlertKind; daysRemaining: number }> = [];

  for (const row of obligationRows.slice(0, RENEWAL_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    const expiryYmd = dateYmdOf(row.expiry_date);
    if (!expiryYmd) continue;
    const daysRemaining = dayEpochDays(expiryYmd) - todayEpoch;
    const noticeDays =
      typeof row.renewal_notice_days === 'number' && Number.isFinite(row.renewal_notice_days)
        ? Math.max(0, Math.floor(row.renewal_notice_days))
        : null;
    if (daysRemaining < 0) {
      overdueRenewalsCount += 1;
      rawAlerts.push({ kind: 'renewal_overdue', daysRemaining });
    } else {
      const inNoticeWindow = noticeDays !== null && daysRemaining <= noticeDays;
      if (daysRemaining <= horizonDays) {
        upcomingRenewalsCount += 1;
      }
      if (inNoticeWindow) {
        noticeWindowDueCount += 1;
        if (daysRemaining > horizonDays) {
          noticeWindowBeyondHorizonCount += 1;
        }
        rawAlerts.push({ kind: 'renewal_notice_due', daysRemaining });
      } else if (daysRemaining <= horizonDays) {
        rawAlerts.push({ kind: 'renewal_upcoming', daysRemaining });
      }
    }
  }

  for (const row of expiringRows.slice(0, EXPIRING_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row) || row.expires_at === null) continue;
    const expiresMs = new Date(row.expires_at).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) continue;
    if (expiresMs <= horizonExpiryCutoff.getTime()) {
      expiringSoonHorizonCount += 1;
    }
    if (expiresMs <= urgentExpiryCutoff.getTime()) {
      expiringSoonSentCount += 1;
    }
    const daysRemaining = Math.max(0, Math.floor((expiresMs - now.getTime()) / 86_400_000));
    rawAlerts.push({ kind: 'envelope_expiring_soon', daysRemaining });
  }

  const priorityOrder: Readonly<Record<SignVyOpsAlertKind, number>> = {
    renewal_overdue: 0,
    renewal_notice_due: 1,
    envelope_expiring_soon: 2,
    renewal_upcoming: 3,
  };
  rawAlerts.sort((a, b) => {
    const pCmp = priorityOrder[a.kind] - priorityOrder[b.kind];
    if (pCmp !== 0) return pCmp;
    return a.daysRemaining - b.daysRemaining;
  });

  if (rawAlerts.length > SIGN_VY_OPS_ALERTS_MAX) {
    truncated = true;
  }

  const alerts: SignVyOpsRenewalAlertItem[] = rawAlerts
    .slice(0, SIGN_VY_OPS_ALERTS_MAX)
    .map((item, idx) => ({
      alias: `S${idx + 1}`,
      kind: item.kind,
      dayBucket: dayBucketOf(item.daysRemaining),
    }));

  return {
    kind: 'renewal_and_expiry_pack',
    horizonDays,
    counts: {
      upcomingRenewalsCount,
      overdueRenewalsCount,
      noticeWindowDueCount,
      noticeWindowBeyondHorizonCount,
      expiringSoonSentCount,
      expiringSoonHorizonCount,
    },
    alerts,
    truncated,
  };
}

async function buildPostSealHandoffPack(
  ctx: CommandContext,
): Promise<SignVyOpsPostSealHandoffPack> {
  const [pendingRows, skippedCountRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .leftJoin('ludy_sign.envelope_post_seal_state as s', (join) =>
        join.onRef('s.org_id', '=', 'e.org_id').onRef('s.envelope_id', '=', 'e.id'),
      )
      .select([
        'e.title',
        'e.source_kind',
        'e.retained_org_visible',
        's.contract_direction',
        's.sales_invoice_draft_id',
        's.expense_bill_ref_id',
        's.project_id',
        's.crm_synced_at',
        's.ops_status',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', '=', 'completed')
      .where('e.seal_status', '=', 'sealed')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where((eb) =>
        eb.or([
          eb('s.ops_status', 'is', null),
          eb('s.ops_status', '=', 'pending'),
        ]),
      )
      .orderBy(sql`e.completed_at DESC NULLS LAST`)
      .orderBy('e.id', 'desc')
      .limit(POST_SEAL_SCAN_LIMIT + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .innerJoin('ludy_sign.envelope_post_seal_state as s', (join) =>
        join.onRef('s.org_id', '=', 'e.org_id').onRef('s.envelope_id', '=', 'e.id'),
      )
      .select(sql<string>`pg_catalog.count(*)::text`.as('cnt'))
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', '=', 'completed')
      .where('e.seal_status', '=', 'sealed')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where('s.ops_status', '=', 'skipped')
      .executeTakeFirst(),
  ]);

  const truncated = pendingRows.length > POST_SEAL_SCAN_LIMIT;
  let totalPending = 0;
  let revenuePending = 0;
  let expensePending = 0;
  let internalPending = 0;
  let missingInvoiceDraftCount = 0;
  let missingExpenseRefCount = 0;
  let missingProjectKickoffCount = 0;
  let missingCrmSyncCount = 0;
  const skippedCount = Number(skippedCountRow?.cnt ?? 0);

  for (const row of pendingRows.slice(0, POST_SEAL_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    totalPending += 1;
    // Reuse modules/sign/src/post-seal.ts deterministic direction inference (never exposes title).
    const effectiveDirection =
      row.contract_direction ??
      inferDeterministicContractDirection({
        sourceKind: row.source_kind,
        title: row.title,
      });
    if (effectiveDirection === 'revenue') {
      revenuePending += 1;
      if (row.sales_invoice_draft_id === null) missingInvoiceDraftCount += 1;
      if (row.project_id === null) missingProjectKickoffCount += 1;
      if (row.crm_synced_at === null) missingCrmSyncCount += 1;
    } else if (effectiveDirection === 'expense') {
      expensePending += 1;
      if (row.expense_bill_ref_id === null) missingExpenseRefCount += 1;
    } else {
      internalPending += 1;
    }
  }

  return {
    kind: 'post_seal_handoff_pack',
    counts: {
      totalPending,
      revenuePending,
      expensePending,
      internalPending,
      missingInvoiceDraftCount,
      missingExpenseRefCount,
      missingProjectKickoffCount,
      missingCrmSyncCount,
      skippedCount,
    },
    truncated,
  };
}

async function buildStuckSignersAndInstallmentsPack(
  ctx: CommandContext,
  asOf: string,
  windowDays: 30 | 90,
  horizonDays: number,
  now: Date,
): Promise<SignVyOpsStuckAndInstallmentsPack> {
  const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
  const stuckCutoff = new Date(now.getTime() - SIGN_STUCK_VIEWED_MS);
  const dueSoon7dYmd = addDaysIso(asOf, 7);
  const horizonEndYmd = addDaysIso(asOf, horizonDays);
  const installmentScanEndYmd = addDaysIso(asOf, Math.max(horizonDays, 7));

  const [windowedRows, stuckCountRow, stuckRows, installmentRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select(['e.status', 'e.sent_at', 'e.completed_at', 'e.source_kind', 'e.retained_org_visible'])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.sent_at', 'is not', null)
      .where('e.sent_at', '>=', windowStart)
      .where('e.status', '!=', 'draft')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .orderBy('e.sent_at', 'desc')
      .limit(PULSE_METRICS_SCAN_LIMIT + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select(sql<string>`pg_catalog.count(*)::text`.as('cnt'))
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', 'in', ['sent', 'in_progress'])
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_sign.signer as st')
            .select(sql`1`.as('one'))
            .where('st.org_id', '=', ctx.orgId)
            .whereRef('st.envelope_id', '=', 'e.id')
            .where('st.signer_role', '!=', 'cc')
            .where('st.status', '=', 'viewed')
            .where('st.viewed_at', 'is not', null)
            .where('st.viewed_at', '<=', stuckCutoff),
        ),
      )
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .innerJoin('ludy_sign.signer as st', (join) =>
        join.onRef('st.org_id', '=', 'e.org_id').onRef('st.envelope_id', '=', 'e.id'),
      )
      .select([
        'e.id',
        'e.source_kind',
        'e.retained_org_visible',
        sql<Date>`pg_catalog.min(st.viewed_at)`.as('oldest_viewed_at'),
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', 'in', ['sent', 'in_progress'])
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where('st.signer_role', '!=', 'cc')
      .where('st.status', '=', 'viewed')
      .where('st.viewed_at', 'is not', null)
      .where('st.viewed_at', '<=', stuckCutoff)
      .groupBy(['e.id', 'e.source_kind', 'e.retained_org_visible'])
      .orderBy(sql`pg_catalog.min(st.viewed_at) ASC`)
      .limit(STUCK_SCAN_LIMIT + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_installment as ei')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'ei.org_id').onRef('e.id', '=', 'ei.envelope_id'),
      )
      .select([
        'ei.amount',
        'ei.currency',
        'ei.due_date',
        'ei.auto_remind_enabled',
        'e.source_kind',
        'e.retained_org_visible',
      ])
      .where('ei.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(ei.org_id, 'sign')`)
      .where('ei.status', '=', 'pending')
      .where('ei.due_date', 'is not', null)
      .where('ei.due_date', '<=', installmentScanEndYmd)
      .where('e.status', 'in', ['sent', 'in_progress', 'completed'])
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .orderBy('ei.due_date', 'asc')
      .limit(INSTALLMENT_SCAN_LIMIT + 1)
      .execute(),
  ]);

  const pulseTruncated =
    windowedRows.length > PULSE_METRICS_SCAN_LIMIT || stuckRows.length > STUCK_SCAN_LIMIT;
  let sentCount = 0;
  let completedCount = 0;
  const turnaroundHours: DecimalInstance[] = [];
  for (const row of windowedRows.slice(0, PULSE_METRICS_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    sentCount += 1;
    if (row.status === 'completed') {
      completedCount += 1;
      if (row.sent_at !== null && row.completed_at !== null) {
        const diffMs = new Date(row.completed_at).getTime() - new Date(row.sent_at).getTime();
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          turnaroundHours.push(new Decimal(diffMs).div(3_600_000));
        }
      }
    }
  }

  const stuckViewed48hCount = Number(stuckCountRow?.cnt ?? 0);
  let stuckHoursMax: number | null = null;
  for (const row of stuckRows.slice(0, STUCK_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    if (row.oldest_viewed_at !== null) {
      const oldestMs = new Date(row.oldest_viewed_at).getTime();
      if (Number.isFinite(oldestMs)) {
        const hours = Math.max(SIGN_STUCK_VIEWED_HOURS, Math.floor((now.getTime() - oldestMs) / 3_600_000));
        if (stuckHoursMax === null || hours > stuckHoursMax) {
          stuckHoursMax = hours;
        }
      }
    }
  }

  const conversionRatePct = computeConversionRatePct(sentCount, completedCount);
  const { medianTurnaroundHours, avgTurnaroundHours } = computeTurnaroundMetrics(turnaroundHours);

  let installmentsTruncated = installmentRows.length > INSTALLMENT_SCAN_LIMIT;
  let overdueCount = 0;
  let dueSoon7dCount = 0;
  let dueInHorizonCount = 0;
  let autoRemindEnabledCount = 0;

  const totalsMap = new Map<string, { overdue: DecimalInstance; dueSoon7d: DecimalInstance }>();

  for (const row of installmentRows.slice(0, INSTALLMENT_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    const dueYmd = dateYmdOf(row.due_date);
    if (!dueYmd) continue;

    const currency = /^[A-Z]{3}$/.test((row.currency ?? '').trim().toUpperCase())
      ? row.currency.trim().toUpperCase()
      : 'VND';
    let amt: DecimalInstance;
    try {
      amt = money(row.amount);
      if (!amt.isFinite() || amt.isNegative()) amt = new Decimal(0);
    } catch {
      amt = new Decimal(0);
    }

    if (row.auto_remind_enabled && (dueYmd < asOf || dueYmd <= horizonEndYmd)) {
      autoRemindEnabledCount += 1;
    }

    if (dueYmd < asOf) {
      overdueCount += 1;
      let bucket = totalsMap.get(currency);
      if (!bucket) {
        bucket = { overdue: new Decimal(0), dueSoon7d: new Decimal(0) };
        totalsMap.set(currency, bucket);
      }
      bucket.overdue = bucket.overdue.plus(amt);
    } else {
      if (dueYmd <= horizonEndYmd) {
        dueInHorizonCount += 1;
      }
      if (dueYmd <= dueSoon7dYmd) {
        dueSoon7dCount += 1;
        let bucket = totalsMap.get(currency);
        if (!bucket) {
          bucket = { overdue: new Decimal(0), dueSoon7d: new Decimal(0) };
          totalsMap.set(currency, bucket);
        }
        bucket.dueSoon7d = bucket.dueSoon7d.plus(amt);
      }
    }
  }

  if (totalsMap.size > CURRENCY_TOTALS_MAX) {
    installmentsTruncated = true;
  }

  const totalsByCurrency: SignVyOpsCurrencyTotals[] = [...totalsMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, CURRENCY_TOTALS_MAX)
    .map(([currency, sums]) => ({
      currency,
      overdueTotal: trimDepositDecimalString(sums.overdue.toFixed()),
      dueSoon7dTotal: trimDepositDecimalString(sums.dueSoon7d.toFixed()),
    }));

  return {
    kind: 'stuck_signers_and_installments_pack',
    windowDays,
    horizonDays,
    pulse: {
      sentCount,
      completedCount,
      conversionRatePct,
      medianTurnaroundHours,
      avgTurnaroundHours,
      stuckViewed48hCount,
      stuckHoursMax,
      truncated: pulseTruncated,
    },
    installments: {
      overdueCount,
      dueSoon7dCount,
      dueInHorizonCount,
      autoRemindEnabledCount,
      totalsByCurrency,
      truncated: installmentsTruncated,
    },
  };
}

function normalizeCurrencyCode(raw: string | null | undefined): string {
  const normalized = (raw ?? '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : 'VND';
}

function safeNonNegativeDecimal(raw: string | null | undefined): DecimalInstance | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  try {
    const amt = money(trimmed);
    if (!amt.isFinite() || amt.isNegative()) return null;
    return amt;
  } catch {
    return null;
  }
}

async function buildObligationsAndMilestonesPack(
  ctx: CommandContext,
  asOf: string,
  horizonDays: number,
): Promise<SignVyOpsObligationsAndMilestonesPack> {
  const todayEpoch = dayEpochDays(asOf);

  const [proposedRows, milestoneRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .select([
        'o.proposal_json',
        'o.contract_value',
        'o.currency',
        'o.obligations_json',
        'e.source_kind',
        'e.retained_org_visible',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(o.org_id, 'sign')`)
      .where('o.status', '=', 'proposed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('e.status', '=', 'completed')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .orderBy('o.updated_at', 'desc')
      .orderBy('o.id', 'asc')
      .limit(OBLIGATIONS_SCAN_LIMIT + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .select([
        'o.obligations_json',
        'o.contract_value',
        'o.currency',
        'e.source_kind',
        'e.retained_org_visible',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(o.org_id, 'sign')`)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('e.status', '=', 'completed')
      .where(sql<boolean>`o.obligations_json @> '[{"status":"pending"}]'::jsonb`)
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .orderBy(sql`o.next_pending_due_date ASC NULLS LAST`)
      .orderBy('o.updated_at', 'desc')
      .orderBy('o.id', 'asc')
      .limit(OBLIGATIONS_SCAN_LIMIT + 1)
      .execute(),
  ]);

  let truncated =
    proposedRows.length > OBLIGATIONS_SCAN_LIMIT ||
    milestoneRows.length > OBLIGATIONS_SCAN_LIMIT;

  let pendingProposalsCount = 0;
  let proposedMilestonesCount = 0;
  let envelopesWithDueMilestonesCount = 0;
  let overdueMilestonesCount = 0;
  let dueSoon7dMilestonesCount = 0;
  let dueInHorizonMilestonesCount = 0;
  let undatedPendingMilestonesCount = 0;

  const dayBuckets: SignVyOpsDayBucketCounts = {
    overdue: 0,
    d0_7: 0,
    d8_14: 0,
    d15_30: 0,
    d31_90: 0,
    d91_plus: 0,
  };

  const totalsMap = new Map<string, { proposed: DecimalInstance; dueMilestone: DecimalInstance }>();
  const ensureBucket = (currency: string) => {
    let bucket = totalsMap.get(currency);
    if (!bucket) {
      bucket = { proposed: new Decimal(0), dueMilestone: new Decimal(0) };
      totalsMap.set(currency, bucket);
    }
    return bucket;
  };

  for (const row of proposedRows.slice(0, OBLIGATIONS_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    pendingProposalsCount += 1;

    const proposal = parseStoredProposal(row.proposal_json);
    const storedItems = parseStoredObligationItems(row.obligations_json);
    proposedMilestonesCount +=
      proposal && proposal.obligations.length > 0 ? proposal.obligations.length : storedItems.length;

    const proposalValue = proposal?.contractValue ?? null;
    const rawValue = proposalValue ?? row.contract_value;
    const rawCurrency =
      proposal !== null && proposal.contractValue !== null ? proposal.currency : row.currency;
    const amt = safeNonNegativeDecimal(rawValue);
    if (amt !== null) {
      const bucket = ensureBucket(normalizeCurrencyCode(rawCurrency));
      bucket.proposed = bucket.proposed.plus(amt);
    }
  }

  for (const row of milestoneRows.slice(0, OBLIGATIONS_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    const items = parseStoredObligationItems(row.obligations_json);
    let hasDueOrOverdue = false;

    for (const item of items) {
      if (item.status !== 'pending') continue;
      if (!item.dueDate) {
        undatedPendingMilestonesCount += 1;
        continue;
      }
      const dueEpoch = dayEpochDays(item.dueDate);
      if (!Number.isFinite(dueEpoch)) {
        undatedPendingMilestonesCount += 1;
        continue;
      }
      const daysRemaining = dueEpoch - todayEpoch;
      dayBuckets[dayBucketOf(daysRemaining)] += 1;

      if (daysRemaining < 0) {
        overdueMilestonesCount += 1;
        hasDueOrOverdue = true;
      } else {
        if (daysRemaining <= 7) {
          dueSoon7dMilestonesCount += 1;
        }
        if (daysRemaining <= horizonDays) {
          dueInHorizonMilestonesCount += 1;
          hasDueOrOverdue = true;
        }
      }
    }

    if (hasDueOrOverdue) {
      envelopesWithDueMilestonesCount += 1;
      const amt = safeNonNegativeDecimal(row.contract_value);
      if (amt !== null) {
        const currency = normalizeCurrencyCode(row.currency);
        const bucket = ensureBucket(currency);
        bucket.dueMilestone = bucket.dueMilestone.plus(amt);
      }
    }
  }

  if (totalsMap.size > CURRENCY_TOTALS_MAX) {
    truncated = true;
  }

  const totalsByCurrency: SignVyOpsObligationCurrencyTotals[] = [...totalsMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, CURRENCY_TOTALS_MAX)
    .map(([currency, sums]) => ({
      currency,
      proposedTotal: trimDepositDecimalString(sums.proposed.toFixed()),
      dueMilestoneContractTotal: trimDepositDecimalString(sums.dueMilestone.toFixed()),
    }));

  return {
    kind: 'obligations_and_milestones_pack',
    horizonDays,
    counts: {
      pendingProposalsCount,
      proposedMilestonesCount,
      envelopesWithDueMilestonesCount,
      overdueMilestonesCount,
      dueSoon7dMilestonesCount,
      dueInHorizonMilestonesCount,
      undatedPendingMilestonesCount,
    },
    dayBuckets,
    totalsByCurrency,
    truncated,
  };
}

async function buildBulkVelocityAndDepositHealthPack(
  ctx: CommandContext,
  asOf: string,
  windowDays: 30 | 90,
  horizonDays: number,
  now: Date,
): Promise<SignVyOpsBulkVelocityAndDepositHealthPack> {
  const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
  const todayEpoch = dayEpochDays(asOf);

  const [analytics, bulkRows, depositRows] = await Promise.all([
    computeSignAnalyticsSummary(ctx, windowDays, now, {
      excludeConfidential: true,
      allowedSourceKinds: ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
      skipBreakdowns: true,
    }),
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select(['e.status', 'e.sent_at', 'e.completed_at', 'e.source_kind', 'e.retained_org_visible'])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.bulk_send_id', 'is not', null)
      .where('e.sent_at', 'is not', null)
      .where('e.sent_at', '>=', windowStart)
      .where('e.status', '!=', 'draft')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .orderBy('e.sent_at', 'desc')
      .orderBy('e.id', 'desc')
      .limit(BULK_VELOCITY_SCAN_LIMIT + 1)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_deposit as ed')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
      )
      .select([
        'ed.envelope_id',
        'ed.amount',
        'ed.currency',
        'ed.memo_token',
        'ed.due_days',
        'ed.snapshot_frozen_at',
        'ed.signer_notice_at',
        'ed.signer_proof_file_id',
        'e.completed_at',
        'e.source_kind',
        'e.retained_org_visible',
      ])
      .where('ed.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(ed.org_id, 'sign')`)
      .where('ed.snapshot_frozen_at', 'is not', null)
      .where('ed.amount', 'is not', null)
      .where('e.status', '=', 'completed')
      .where('e.completed_at', 'is not', null)
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .orderBy('e.completed_at', 'desc')
      .orderBy('e.id', 'desc')
      .limit(DEPOSIT_SCAN_LIMIT + 1)
      .execute(),
  ]);

  const velocityTruncated = analytics.truncated || bulkRows.length > BULK_VELOCITY_SCAN_LIMIT;
  let bulkSentCount = 0;
  let bulkCompletedCount = 0;
  let bulkInProgressCount = 0;
  const bulkTurnaroundHours: DecimalInstance[] = [];

  for (const row of bulkRows.slice(0, BULK_VELOCITY_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    bulkSentCount += 1;
    if (row.status === 'completed') {
      bulkCompletedCount += 1;
      if (row.sent_at !== null && row.completed_at !== null) {
        const diffMs = new Date(row.completed_at).getTime() - new Date(row.sent_at).getTime();
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          bulkTurnaroundHours.push(new Decimal(diffMs).div(3_600_000));
        }
      }
    } else if (row.status === 'sent' || row.status === 'in_progress') {
      bulkInProgressCount += 1;
    }
  }

  const bulkConversionRatePct = computeConversionRatePct(bulkSentCount, bulkCompletedCount);
  const bulkTurnaround = computeTurnaroundMetrics(bulkTurnaroundHours);

  let depositsTruncated = depositRows.length > DEPOSIT_SCAN_LIMIT;
  const safeDepositRows = depositRows
    .slice(0, DEPOSIT_SCAN_LIMIT)
    .filter((row) => !isConfidentialEnvelopeRow(row));

  const depositEnvelopeIds = Array.from(new Set(safeDepositRows.map((row) => row.envelope_id)));
  const settledDepositKeys = new Set<string>();
  if (depositEnvelopeIds.length > 0) {
    const settledInstallments = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment as ei')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'ei.org_id').onRef('e.id', '=', 'ei.envelope_id'),
      )
      .select(['ei.envelope_id', 'ei.memo_token', 'e.source_kind', 'e.retained_org_visible'])
      .where('ei.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(ei.org_id, 'sign')`)
      .where('ei.envelope_id', 'in', depositEnvelopeIds)
      .where('ei.status', 'in', ['paid', 'waived'])
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .execute();

    for (const row of settledInstallments) {
      if (isConfidentialEnvelopeRow(row)) continue;
      const memo = typeof row.memo_token === 'string' ? row.memo_token.trim().toUpperCase() : '';
      if (memo) {
        settledDepositKeys.add(`${row.envelope_id}:${memo}`);
      }
    }
  }

  let frozenUnmatchedCount = 0;
  let overdueCount = 0;
  let dueSoon7dCount = 0;
  let dueInHorizonCount = 0;
  let undatedCount = 0;
  let signerNoticedCount = 0;
  let withProofCount = 0;

  const dayBuckets: SignVyOpsDayBucketCounts = {
    overdue: 0,
    d0_7: 0,
    d8_14: 0,
    d15_30: 0,
    d31_90: 0,
    d91_plus: 0,
  };

  const totalsMap = new Map<
    string,
    { frozenUnmatched: DecimalInstance; overdue: DecimalInstance; dueSoon7d: DecimalInstance }
  >();
  const ensureBucket = (currency: string) => {
    let bucket = totalsMap.get(currency);
    if (!bucket) {
      bucket = {
        frozenUnmatched: new Decimal(0),
        overdue: new Decimal(0),
        dueSoon7d: new Decimal(0),
      };
      totalsMap.set(currency, bucket);
    }
    return bucket;
  };

  for (const row of safeDepositRows) {
    const memo = typeof row.memo_token === 'string' ? row.memo_token.trim().toUpperCase() : '';
    if (memo && settledDepositKeys.has(`${row.envelope_id}:${memo}`)) continue;

    const amt = safeNonNegativeDecimal(row.amount);
    if (amt === null) continue;

    frozenUnmatchedCount += 1;
    if (row.signer_notice_at !== null) signerNoticedCount += 1;
    if (row.signer_proof_file_id !== null) withProofCount += 1;

    const bucket = ensureBucket(normalizeCurrencyCode(row.currency));
    bucket.frozenUnmatched = bucket.frozenUnmatched.plus(amt);

    const baseYmd = dateYmdOf(row.completed_at ?? row.snapshot_frozen_at);
    if (
      baseYmd === null ||
      row.due_days === null ||
      !Number.isFinite(row.due_days)
    ) {
      undatedCount += 1;
      continue;
    }

    const dueDate = addDaysIso(baseYmd, Math.max(0, Math.floor(row.due_days)));
    const daysUntilDue = dayEpochDays(dueDate) - todayEpoch;
    dayBuckets[dayBucketOf(daysUntilDue)] += 1;

    if (daysUntilDue < 0) {
      overdueCount += 1;
      bucket.overdue = bucket.overdue.plus(amt);
    } else {
      if (daysUntilDue <= 7) {
        dueSoon7dCount += 1;
        bucket.dueSoon7d = bucket.dueSoon7d.plus(amt);
      }
      if (daysUntilDue <= horizonDays) {
        dueInHorizonCount += 1;
      }
    }
  }

  if (totalsMap.size > CURRENCY_TOTALS_MAX) {
    depositsTruncated = true;
  }

  const totalsByCurrency: SignVyOpsDepositCurrencyTotals[] = [...totalsMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, CURRENCY_TOTALS_MAX)
    .map(([currency, sums]) => ({
      currency,
      frozenUnmatchedTotal: trimDepositDecimalString(sums.frozenUnmatched.toFixed()),
      overdueTotal: trimDepositDecimalString(sums.overdue.toFixed()),
      dueSoon7dTotal: trimDepositDecimalString(sums.dueSoon7d.toFixed()),
    }));

  return {
    kind: 'bulk_velocity_and_deposit_health_pack',
    windowDays,
    horizonDays,
    velocity: {
      sentCount: analytics.overall.sentCount,
      completedCount: analytics.overall.completedCount,
      inProgressCount: analytics.overall.inProgressCount,
      declinedCount: analytics.overall.declinedCount,
      expiredCount: analytics.overall.expiredCount,
      completionRatePct: analytics.overall.completionRatePct,
      avgTurnaroundHours: analytics.overall.avgTurnaroundHours,
      medianTurnaroundHours: analytics.overall.medianTurnaroundHours,
      bulkSentCount,
      bulkCompletedCount,
      bulkInProgressCount,
      bulkConversionRatePct,
      bulkMedianTurnaroundHours: bulkTurnaround.medianTurnaroundHours,
      bulkAvgTurnaroundHours: bulkTurnaround.avgTurnaroundHours,
      truncated: velocityTruncated,
    },
    deposits: {
      frozenUnmatchedCount,
      overdueCount,
      dueSoon7dCount,
      dueInHorizonCount,
      undatedCount,
      signerNoticedCount,
      withProofCount,
      dayBuckets,
      totalsByCurrency,
      truncated: depositsTruncated,
    },
    truncated: velocityTruncated || depositsTruncated,
  };
}

function draftTasksForPack(pack: SignVyOpsPackPayload): SignVyOpsDraftTaskSpec[] {
  switch (pack.kind) {
    case 'renewal_and_expiry_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      const renewalTotal =
        pack.counts.overdueRenewalsCount +
        pack.counts.upcomingRenewalsCount +
        pack.counts.noticeWindowBeyondHorizonCount;
      if (renewalTotal > 0) {
        tasks.push({
          key: 'sign.renewals_review',
          titleVi: `Rà soát ${renewalTotal} hợp đồng cần gia hạn (${pack.counts.noticeWindowDueCount} đã đến kỳ báo trước)`,
          titleEn: `Review ${renewalTotal} contract renewals (${pack.counts.noticeWindowDueCount} in notice window)`,
          priority: pack.counts.overdueRenewalsCount > 0 || pack.counts.noticeWindowDueCount > 0 ? 'high' : 'medium',
          count: renewalTotal,
        });
      }
      const expiringTotal = Math.max(
        pack.counts.expiringSoonHorizonCount,
        pack.counts.expiringSoonSentCount,
      );
      if (expiringTotal > 0) {
        tasks.push({
          key: 'sign.expiring_envelopes_review',
          titleVi: `Theo dõi ${expiringTotal} hồ sơ đang gửi sắp hết hạn ký (${pack.counts.expiringSoonSentCount} trong 72h)`,
          titleEn: `Follow up on ${expiringTotal} expiring sent envelopes (${pack.counts.expiringSoonSentCount} within 72h)`,
          priority: pack.counts.expiringSoonSentCount > 0 ? 'high' : 'medium',
          count: expiringTotal,
        });
      }
      return tasks;
    }
    case 'post_seal_handoff_pack': {
      if (pack.counts.totalPending === 0) return [];
      return [
        {
          key: 'sign.post_seal_handoff_review',
          titleVi: `Hoàn tất bàn giao sau niêm phong (${pack.counts.totalPending} hồ sơ đang chờ)`,
          titleEn: `Complete post-seal handoffs (${pack.counts.totalPending} pending envelopes)`,
          priority: pack.counts.missingInvoiceDraftCount > 0 || pack.counts.missingExpenseRefCount > 0 ? 'high' : 'medium',
          count: pack.counts.totalPending,
        },
      ];
    }
    case 'stuck_signers_and_installments_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      if (pack.pulse.stuckViewed48hCount > 0) {
        tasks.push({
          key: 'sign.stuck_signers_review',
          titleVi: `Rà soát ${pack.pulse.stuckViewed48hCount} hồ sơ đã xem chưa ký quá 48 giờ`,
          titleEn: `Review ${pack.pulse.stuckViewed48hCount} envelopes viewed over 48h without signing`,
          priority: 'high',
          count: pack.pulse.stuckViewed48hCount,
        });
      }
      const instTotal = pack.installments.overdueCount + pack.installments.dueInHorizonCount;
      if (instTotal > 0) {
        tasks.push({
          key: 'sign.installments_review',
          titleVi: `Nhắc thanh toán đợt hợp đồng (${pack.installments.overdueCount} quá hạn, ${pack.installments.dueInHorizonCount} trong ${pack.horizonDays} ngày)`,
          titleEn: `Review contract installment reminders (${pack.installments.overdueCount} overdue, ${pack.installments.dueInHorizonCount} due in ${pack.horizonDays}d)`,
          priority: pack.installments.overdueCount > 0 ? 'high' : 'medium',
          count: instTotal,
        });
      }
      return tasks;
    }
    case 'obligations_and_milestones_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      if (pack.counts.pendingProposalsCount > 0) {
        tasks.push({
          key: 'sign.obligation_proposals_review',
          titleVi: `Duyệt ${pack.counts.pendingProposalsCount} đề xuất nghĩa vụ hợp đồng đang chờ`,
          titleEn: `Review ${pack.counts.pendingProposalsCount} pending obligation proposal(s)`,
          priority: 'medium',
          count: pack.counts.pendingProposalsCount,
        });
      }
      const dueTotal = pack.counts.overdueMilestonesCount + pack.counts.dueInHorizonMilestonesCount;
      if (dueTotal > 0) {
        tasks.push({
          key: 'sign.obligation_milestones_review',
          titleVi: `Rà soát mốc nghĩa vụ hợp đồng (${pack.counts.overdueMilestonesCount} quá hạn, ${pack.counts.dueInHorizonMilestonesCount} trong ${pack.horizonDays} ngày)`,
          titleEn: `Review contract obligation milestones (${pack.counts.overdueMilestonesCount} overdue, ${pack.counts.dueInHorizonMilestonesCount} due in ${pack.horizonDays}d)`,
          priority: pack.counts.overdueMilestonesCount > 0 ? 'high' : 'medium',
          count: dueTotal,
        });
      }
      return tasks;
    }
    case 'bulk_velocity_and_deposit_health_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      const depositDueTotal = pack.deposits.overdueCount + pack.deposits.dueInHorizonCount;
      const depositTaskCount = depositDueTotal > 0 ? depositDueTotal : pack.deposits.frozenUnmatchedCount;
      if (depositTaskCount > 0) {
        tasks.push({
          key: 'sign.deposit_health_review',
          titleVi:
            depositDueTotal > 0
              ? `Đối soát tiền cọc VietQR (${pack.deposits.overdueCount} quá hạn, ${pack.deposits.dueInHorizonCount} trong ${pack.horizonDays} ngày)`
              : `Đối soát ${pack.deposits.frozenUnmatchedCount} khoản cọc VietQR chưa khớp`,
          titleEn:
            depositDueTotal > 0
              ? `Reconcile VietQR deposits (${pack.deposits.overdueCount} overdue, ${pack.deposits.dueInHorizonCount} due in ${pack.horizonDays}d)`
              : `Reconcile ${pack.deposits.frozenUnmatchedCount} unmatched frozen VietQR deposit(s)`,
          priority: pack.deposits.overdueCount > 0 ? 'high' : 'medium',
          count: depositTaskCount,
        });
      }
      const frictionCount = pack.velocity.declinedCount + pack.velocity.expiredCount;
      if (frictionCount > 0) {
        tasks.push({
          key: 'sign.velocity_bottleneck_review',
          titleVi: `Rà soát ${frictionCount} hồ sơ bị từ chối hoặc hết hạn trong ${pack.windowDays} ngày`,
          titleEn: `Review ${frictionCount} declined or expired envelopes in ${pack.windowDays}d`,
          priority: 'medium',
          count: frictionCount,
        });
      }
      return tasks;
    }
  }
}

function summarizePack(pack: SignVyOpsPackPayload): { summaryVi: string; summaryEn: string } {
  switch (pack.kind) {
    case 'renewal_and_expiry_pack':
      return {
        summaryVi: `Gia hạn & hết hạn (${pack.horizonDays} ngày): ${pack.counts.overdueRenewalsCount} quá hạn, ${pack.counts.upcomingRenewalsCount} sắp đến hạn, ${pack.counts.noticeWindowDueCount} đã đến kỳ báo trước (${pack.counts.noticeWindowBeyondHorizonCount} ngoài ${pack.horizonDays} ngày), ${pack.counts.expiringSoonHorizonCount} hồ sơ đang gửi sắp hết hạn (${pack.counts.expiringSoonSentCount} trong 72h).`,
        summaryEn: `Renewals & expiry (${pack.horizonDays}d): ${pack.counts.overdueRenewalsCount} overdue, ${pack.counts.upcomingRenewalsCount} upcoming, ${pack.counts.noticeWindowDueCount} in notice window (${pack.counts.noticeWindowBeyondHorizonCount} beyond ${pack.horizonDays}d), ${pack.counts.expiringSoonHorizonCount} sent envelopes expiring (${pack.counts.expiringSoonSentCount} within 72h).`,
      };
    case 'post_seal_handoff_pack':
      return {
        summaryVi: `Bàn giao sau niêm phong: ${pack.counts.totalPending} hồ sơ đang chờ (doanh thu ${pack.counts.revenuePending}, chi phí ${pack.counts.expensePending}, nội bộ ${pack.counts.internalPending}); thiếu nháp hóa đơn ${pack.counts.missingInvoiceDraftCount}, thiếu tham chiếu chi phí ${pack.counts.missingExpenseRefCount}, thiếu dự án ${pack.counts.missingProjectKickoffCount}.`,
        summaryEn: `Post-seal handoffs: ${pack.counts.totalPending} pending (revenue ${pack.counts.revenuePending}, expense ${pack.counts.expensePending}, internal ${pack.counts.internalPending}); missing invoice drafts ${pack.counts.missingInvoiceDraftCount}, missing expense refs ${pack.counts.missingExpenseRefCount}, missing project kickoff ${pack.counts.missingProjectKickoffCount}.`,
      };
    case 'stuck_signers_and_installments_pack': {
      const convVi = pack.pulse.conversionRatePct !== null ? `${pack.pulse.conversionRatePct}%` : 'chưa có';
      const convEn = pack.pulse.conversionRatePct !== null ? `${pack.pulse.conversionRatePct}%` : 'n/a';
      const dueWindowSuffixVi =
        pack.horizonDays === 7 ? '' : `; ${pack.installments.dueSoon7dCount} trong 7 ngày`;
      const dueWindowSuffixEn =
        pack.horizonDays === 7 ? '' : ` (${pack.installments.dueSoon7dCount} within 7d)`;
      return {
        summaryVi: `Người ký kẹt & đợt thanh toán (${pack.windowDays} ngày): ${pack.pulse.completedCount}/${pack.pulse.sentCount} hoàn tất (${convVi}), ${pack.pulse.stuckViewed48hCount} hồ sơ đã xem chưa ký quá 48h, ${pack.installments.overdueCount} đợt quá hạn và ${pack.installments.dueInHorizonCount} đợt sắp đến hạn (${pack.horizonDays} ngày${dueWindowSuffixVi}).`,
        summaryEn: `Stuck signers & installments (${pack.windowDays}d): ${pack.pulse.completedCount}/${pack.pulse.sentCount} completed (${convEn}), ${pack.pulse.stuckViewed48hCount} stuck viewed >48h, ${pack.installments.overdueCount} overdue installments and ${pack.installments.dueInHorizonCount} due in ${pack.horizonDays}d${dueWindowSuffixEn}.`,
      };
    }
    case 'obligations_and_milestones_pack': {
      const dueWindowSuffixVi =
        pack.horizonDays === 7 ? '' : `; ${pack.counts.dueSoon7dMilestonesCount} trong 7 ngày`;
      const dueWindowSuffixEn =
        pack.horizonDays === 7 ? '' : ` (${pack.counts.dueSoon7dMilestonesCount} within 7d)`;
      return {
        summaryVi: `Nghĩa vụ & mốc hợp đồng (${pack.horizonDays} ngày): ${pack.counts.pendingProposalsCount} đề xuất chờ duyệt (${pack.counts.proposedMilestonesCount} mốc gợi ý), ${pack.counts.overdueMilestonesCount} mốc quá hạn và ${pack.counts.dueInHorizonMilestonesCount} mốc sắp đến hạn (${pack.horizonDays} ngày${dueWindowSuffixVi}) trên ${pack.counts.envelopesWithDueMilestonesCount} hồ sơ.`,
        summaryEn: `Obligations & milestones (${pack.horizonDays}d): ${pack.counts.pendingProposalsCount} pending proposals (${pack.counts.proposedMilestonesCount} suggested milestones), ${pack.counts.overdueMilestonesCount} overdue and ${pack.counts.dueInHorizonMilestonesCount} due in ${pack.horizonDays}d${dueWindowSuffixEn} across ${pack.counts.envelopesWithDueMilestonesCount} envelopes.`,
      };
    }
    case 'bulk_velocity_and_deposit_health_pack': {
      const rateVi = pack.velocity.completionRatePct !== null ? `${pack.velocity.completionRatePct}%` : 'chưa có';
      const rateEn = pack.velocity.completionRatePct !== null ? `${pack.velocity.completionRatePct}%` : 'n/a';
      const medVi = pack.velocity.medianTurnaroundHours !== null ? `${pack.velocity.medianTurnaroundHours}h` : 'chưa có';
      const medEn = pack.velocity.medianTurnaroundHours !== null ? `${pack.velocity.medianTurnaroundHours}h` : 'n/a';
      return {
        summaryVi: `Tốc độ ký & cọc VietQR (${pack.windowDays} ngày): ${pack.velocity.completedCount}/${pack.velocity.sentCount} hoàn tất (${rateVi}, trung vị ${medVi}; lô hàng loạt ${pack.velocity.bulkCompletedCount}/${pack.velocity.bulkSentCount}); ${pack.deposits.frozenUnmatchedCount} khoản cọc chưa khớp (${pack.deposits.overdueCount} quá hạn, ${pack.deposits.dueSoon7dCount} trong 7 ngày, ${pack.deposits.withProofCount} có chứng từ).`,
        summaryEn: `Signing velocity & VietQR deposits (${pack.windowDays}d): ${pack.velocity.completedCount}/${pack.velocity.sentCount} completed (${rateEn}, median ${medEn}; bulk ${pack.velocity.bulkCompletedCount}/${pack.velocity.bulkSentCount}); ${pack.deposits.frozenUnmatchedCount} unmatched frozen deposits (${pack.deposits.overdueCount} overdue, ${pack.deposits.dueSoon7dCount} due in 7d, ${pack.deposits.withProofCount} with proof).`,
      };
    }
  }
}

export const signVyOpsReadiness = defineQuery({
  name: 'sign.vy_ops.readiness',
  input: zSignVyOpsReadinessInput,
  access: MANAGERS,
  handler: async (ctx, input: SignVyOpsReadinessInput): Promise<SignVyOpsReadinessResult> => {
    assertSignVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    await assertWholeOrgScope(ctx);

    const [appEnabled, meta] = await Promise.all([
      isSignAppEnabled(ctx),
      readSignVyOpsAiMeta(ctx),
    ]);

    return zSignVyOpsReadinessResult.parse({
      coworkerKey: 'gm',
      appEnabled,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      supportedPacks: [...SIGN_VY_OPS_DISPATCH_KINDS],
      actionHintVi: appEnabled ? SIGN_READINESS_HINT_ACTIVE_VI : SIGN_READINESS_HINT_OFF_VI,
      actionHintEn: appEnabled ? SIGN_READINESS_HINT_ACTIVE_EN : SIGN_READINESS_HINT_OFF_EN,
    });
  },
});

export const signVyOpsDispatch = defineCommand({
  name: 'sign.vy_ops.dispatch',
  input: zSignVyOpsDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  // Delegates optional generic admin-only reminder creation via ctx.run('kernel.task.create', ...), so omits `writes`.
  handler: async (ctx, rawInput: SignVyOpsDispatchInput): Promise<SignVyOpsDispatchResult> => {
    const input = zSignVyOpsDispatchInput.parse(rawInput);
    assertSignVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    await assertWholeOrgScope(ctx);

    const appEnabled = await isSignAppEnabled(ctx);
    if (!appEnabled) {
      throw new DomainError('MODULE_OFF', 404, SIGN_READINESS_HINT_OFF_VI);
    }

    const now = new Date();
    const asOf = vietnamToday(now);

    let pack: SignVyOpsPackPayload;
    switch (input.kind) {
      case 'renewal_and_expiry_pack':
        pack = await buildRenewalAndExpiryPack(ctx, asOf, input.horizonDays, now);
        break;
      case 'post_seal_handoff_pack':
        pack = await buildPostSealHandoffPack(ctx);
        break;
      case 'stuck_signers_and_installments_pack':
        pack = await buildStuckSignersAndInstallmentsPack(ctx, asOf, input.windowDays, input.horizonDays, now);
        break;
      case 'obligations_and_milestones_pack':
        pack = await buildObligationsAndMilestonesPack(ctx, asOf, input.horizonDays);
        break;
      case 'bulk_velocity_and_deposit_health_pack':
        pack = await buildBulkVelocityAndDepositHealthPack(ctx, asOf, input.windowDays, input.horizonDays, now);
        break;
    }

    const draftTasks = draftTasksForPack(pack);
    const { summaryVi, summaryEn } = summarizePack(pack);
    const stagedTaskIds: string[] = [];

    if (input.stageTasks && draftTasks.length > 0) {
      // Stage strictly ONE generic zero-count, zero-ID, zero-title, zero-amount reminder so org-visible
      // ludy_kernel.task never leaks eSign envelope details or counts to members/viewers.
      const created = await ctx.run<{ taskId: string }>('kernel.task.create', {
        title: input.language === 'en' ? SHARED_TASK_TITLE_EN : SHARED_TASK_TITLE_VI,
        description: input.language === 'en' ? SHARED_TASK_DESC_EN : SHARED_TASK_DESC_VI,
        assigneePositionId: null,
      });
      stagedTaskIds.push(created.taskId);
    }

    ctx.audit({
      dispatch_kind: input.kind,
      as_of: asOf,
      draft_task_count: draftTasks.length,
      staged_task_count: stagedTaskIds.length,
      auto_sent: 0,
      auto_signed: 0,
      tokens_minted: 0,
      tainted: Boolean(input.taintedAiInput),
    });

    return zSignVyOpsDispatchResult.parse({
      kind: input.kind,
      asOf,
      pack,
      draftTasks,
      stagedTaskIds,
      summaryVi,
      summaryEn,
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: Boolean(input.taintedAiInput),
      requiresHumanApproval: true,
      autoSent: 0,
      autoSigned: 0,
      tokensMinted: 0,
    });
  },
});

export const signVyOpsDispatchCommands: SignCommandList = [signVyOpsDispatch];
export const signVyOpsDispatchQueries: SignQueryList = [signVyOpsReadiness];
