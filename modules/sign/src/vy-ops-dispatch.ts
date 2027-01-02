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
  SIGN_SEAL_MODES,
  SIGN_VY_OPS_ALERTS_MAX,
  SIGN_VY_OPS_DISPATCH_KINDS,
  vietnamToday,
  zSignVyOpsDispatchInput,
  zSignVyOpsDispatchResult,
  zSignVyOpsReadinessInput,
  zSignVyOpsReadinessResult,
  type SignDossierEnvelopeReadiness,
  type SignDossierTaxAuditPiece,
  type SignPlaybookSeverityContract,
  type SignSealMode,
  type SignVyOpsAlertKind,
  type SignVyOpsApiKeysTemplatesAndMessagingHealthPack,
  type SignVyOpsApiKeysTemplatesMessagingHealthFlag,
  type SignVyOpsApprovalsRedlinesAndKycPack,
  type SignVyOpsBulkVelocityAndDepositHealthPack,
  type SignVyOpsCaWebhookHealthFlag,
  type SignVyOpsCaWebhooksAndTurnaroundHealthPack,
  type SignVyOpsCurrencyTotals,
  type SignVyOpsDayBucket,
  type SignVyOpsDayBucketCounts,
  type SignVyOpsDepositCurrencyTotals,
  type SignVyOpsDispatchInput,
  type SignVyOpsDispatchResult,
  type SignVyOpsDossierAlertItem,
  type SignVyOpsDossierReadinessAndPlaybookPack,
  type SignVyOpsDossierSeverity,
  type SignVyOpsDraftTaskSpec,
  type SignVyOpsObligationCurrencyTotals,
  type SignVyOpsObligationsAndMilestonesPack,
  type SignVyOpsPackPayload,
  type SignVyOpsPostSealHandoffPack,
  type SignVyOpsPreSendAgeBucket,
  type SignVyOpsPreSendAlertItem,
  type SignVyOpsPreSendBlockerKind,
  type SignVyOpsReadinessInput,
  type SignVyOpsReadinessResult,
  type SignVyOpsRenewalAlertItem,
  type SignVyOpsRenewalExpiryPack,
  type SignVyOpsStuckAndInstallmentsPack,
  type SignVyOpsVaultSealAndScheduledSendHealthPack,
  type SignVyOpsVaultSealHealthFlag,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { computeSignAnalyticsSummary } from './analytics.ts';
import { isSignLiveCaEnabled } from './ca.ts';
import { trimDepositDecimalString } from './deposit.ts';
import {
  CONTRACT_TITLE_PREFIX_RE,
  classifyTaxAttachmentEvidence,
  computeDossierReadiness,
  computeTaxAuditMatrix,
  filterReadableSignFileIds,
  isAcceptanceEnvelopeTitle,
  normalizeLabelText,
} from './dossier.ts';
import { assertAllowedFlowSourceKind } from './flow-draft.ts';
import { addDaysIso, dayEpochDays, parseStoredObligationItems, parseStoredProposal } from './obligations.ts';
import { listActivePlaybookRuleSpecsOnTrx, loadFreshPlaybookFindingsByEnvelope } from './playbook.ts';
import { inferDeterministicContractDirection } from './post-seal.ts';
import {
  SIGN_STUCK_VIEWED_HOURS,
  SIGN_STUCK_VIEWED_MS,
  computeConversionRatePct,
  computeTurnaroundMetrics,
} from './pulse.ts';
import { isScheduleMissed } from './scheduled-send.ts';
import { signMessagingMonthKey } from './messaging.ts';
import { classifySealCertExpiry } from './seal-config.ts';
import { buildVaultPortfolioSummary } from './vault.ts';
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
const DOSSIER_SCAN_LIMIT = 500;
const APPROVAL_SCAN_LIMIT = 500;
const APPROVAL_STEP_SCAN_LIMIT = 2500;
const REDLINE_SCAN_LIMIT = 1000;
const KYC_SCAN_LIMIT = 1000;
const CA_REQUEST_SCAN_LIMIT = 1000;
const WEBHOOK_DELIVERY_SCAN_LIMIT = 100;
const SCHEDULED_SEND_SCAN_LIMIT = 500;
const CURRENCY_TOTALS_MAX = 8;

const SIGN_READINESS_HINT_ACTIVE_VI =
  'Vy sẵn sàng tổng hợp 10 gói vận hành eSign không mật; loại trừ hợp đồng lao động, biên bản họp và hồ sơ riêng tư.';
const SIGN_READINESS_HINT_ACTIVE_EN =
  'Vy is ready to prepare 10 non-confidential eSign operations packs; HR contracts, meeting minutes, and private retained envelopes are excluded.';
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

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const obligationRows = await ctx.trx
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
    .execute();

  const expiringRows = await ctx.trx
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
    .execute();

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
  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const pendingRows = await ctx.trx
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
    .execute();

  const skippedCountRow = await ctx.trx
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
    .executeTakeFirst();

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

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const windowedRows = await ctx.trx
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
    .execute();

  const stuckCountRow = await ctx.trx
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
    .executeTakeFirst();

  const stuckRows = await ctx.trx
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
    .execute();

  const installmentRows = await ctx.trx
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
    .execute();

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

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const proposedRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_obligation as o')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
    )
    .select([
      'o.status',
      'o.proposal_json',
      'o.contract_value',
      'o.currency',
      'o.obligations_json',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('o.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(o.org_id, 'sign')`)
    .where((eb) =>
      eb.or([
        eb('o.status', '=', 'proposed'),
        eb.and([
          eb('o.status', '=', 'confirmed'),
          eb('o.proposal_json', 'is not', null),
        ]),
      ]),
    )
    .where('o.superseded_by_envelope_id', 'is', null)
    .where('e.status', '=', 'completed')
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('o.updated_at', 'desc')
    .orderBy('o.id', 'asc')
    .limit(OBLIGATIONS_SCAN_LIMIT + 1)
    .execute();

  const milestoneRows = await ctx.trx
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
    .execute();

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
    // Defense-in-depth: skip confirmed records that have no valid pending re-proposal payload.
    const isConfirmedReproposal = row.status === 'confirmed';
    const proposal = parseStoredProposal(row.proposal_json);
    if (isConfirmedReproposal && proposal === null) continue;
    pendingProposalsCount += 1;

    const storedItems = parseStoredObligationItems(row.obligations_json);
    proposedMilestonesCount +=
      proposal && proposal.obligations.length > 0
        ? proposal.obligations.length
        : isConfirmedReproposal
          ? 0
          : storedItems.length;

    const proposalValue = proposal?.contractValue ?? null;
    const rawValue = proposalValue ?? (isConfirmedReproposal ? null : row.contract_value);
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

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const analytics = await computeSignAnalyticsSummary(ctx, windowDays, now, {
    excludeConfidential: true,
    allowedSourceKinds: ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
    skipBreakdowns: true,
  });

  const bulkRows = await ctx.trx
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
    .execute();

  const depositRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_deposit as ed')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
    )
    .select([
      'ed.amount',
      'ed.currency',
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
    // Exclude settled deposits in SQL before LIMIT (matching obligations.ts:2366-2375)
    // so old unpaid deposits are never displaced by >500 settled rows.
    // Scope note: cross-module finance payment collection settlement is intentionally not queried here.
    .where(
      sql<boolean>`NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_installment AS si
        WHERE si.org_id = ed.org_id
          AND si.envelope_id = ed.envelope_id
          AND si.status IN ('paid', 'waived')
          AND pg_catalog.upper(pg_catalog.btrim(si.memo_token)) = pg_catalog.upper(pg_catalog.btrim(ed.memo_token))
      )`,
    )
    .orderBy('e.completed_at', 'desc')
    .orderBy('e.id', 'desc')
    .limit(DEPOSIT_SCAN_LIMIT + 1)
    .execute();

  // Note: analytics and bulkRows use independent LIMIT 2001 scans; when >2000 envelopes exist in the window,
  // velocityTruncated is true and bulk counts reflect the newest 2000 bulk-sent envelopes.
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

function toIsoOrNull(raw: Date | string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const PLAYBOOK_SEVERITY_RANK: Readonly<Record<SignVyOpsDossierSeverity, number>> = {
  critical: 0,
  warn: 1,
  info: 2,
  none: 3,
};

const READINESS_STATUS_RANK: Readonly<Record<'attention' | 'incomplete' | 'ready', number>> = {
  attention: 0,
  incomplete: 1,
  ready: 2,
};

async function buildDossierReadinessAndPlaybookPack(
  ctx: CommandContext,
  asOf: string,
  windowDays: 30 | 90,
): Promise<SignVyOpsDossierReadinessAndPlaybookPack> {
  const windowStartYmd = addDaysIso(asOf, -windowDays);

  const rawEnvRows = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select([
      'e.id',
      'e.title',
      'e.status',
      'e.seal_status',
      'e.source_kind',
      'e.source_file_id',
      'e.sealed_file_id',
      'e.certificate_file_id',
      'e.source_sha256',
      'e.parent_envelope_id',
      'e.relationship_kind',
      'e.sent_at',
      'e.completed_at',
      'e.retained_org_visible',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', 'in', ['sent', 'in_progress', 'completed'])
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .where(
      sql<boolean>`(COALESCE(e.completed_at, e.sent_at, e.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= ${windowStartYmd}::date`,
    )
    .orderBy(sql`COALESCE(e.completed_at, e.sent_at, e.created_at) DESC`)
    .orderBy('e.id', 'asc')
    .limit(DOSSIER_SCAN_LIMIT + 1)
    .execute();

  const envScanTruncated = rawEnvRows.length > DOSSIER_SCAN_LIMIT;
  let dossierTruncated = envScanTruncated;
  const safeEnvRows = rawEnvRows
    .slice(0, DOSSIER_SCAN_LIMIT)
    .filter((row) => !isConfidentialEnvelopeRow(row));

  const emptyMissingPieces = {
    contract: 0,
    acceptance: 0,
    invoice: 0,
    bankProof: 0,
  };
  const emptyIssues = {
    notCompleted: 0,
    notSealed: 0,
    missingContractValue: 0,
    formulaValueMismatch: 0,
    kycMissing: 0,
    kycPending: 0,
    kycMismatch: 0,
    kycNeedsReview: 0,
    missingFollowupTermination: 0,
    depositMissingProof: 0,
    coreEvidenceRestricted: 0,
  };
  const emptyPlaybook = {
    checkedFreshEnvelopesCount: 0,
    envelopesWithRiskFindingsCount: 0,
    riskFindingCounts: {
      critical: 0,
      warn: 0,
      info: 0,
    },
    failFindingCount: 0,
    warnFindingCount: 0,
    unknownFindingCount: 0,
    truncated: false,
  };

  if (safeEnvRows.length === 0) {
    return {
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays,
      dossier: {
        scannedCount: 0,
        readyCount: 0,
        incompleteCount: 0,
        attentionCount: 0,
        taxMatrixApplicableCount: 0,
        taxMatrixCompleteCount: 0,
        missingPieceCounts: emptyMissingPieces,
        issueCounts: emptyIssues,
        attentionAliases: [],
        truncated: dossierTruncated,
      },
      playbook: emptyPlaybook,
      truncated: dossierTruncated,
    };
  }

  const safeEnvIds = safeEnvRows.map((row) => row.id);
  const safeEnvIdSet = new Set(safeEnvIds);
  const parentIdsToCheck = [
    ...new Set(
      safeEnvRows
        .filter((row) => Boolean(row.parent_envelope_id))
        .map((row) => row.parent_envelope_id!),
    ),
  ];

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const obligationRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_obligation as o')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
    )
    .select([
      'o.envelope_id',
      'o.status',
      'o.counterparty_tax_code',
      'o.contract_value',
      'o.currency',
      'o.effective_date',
      'o.expiry_date',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('o.org_id', '=', ctx.orgId)
    .where('o.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .execute();

  const fieldRows = await ctx.trx
    .selectFrom('ludy_sign.field as f')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'f.org_id').onRef('e.id', '=', 'f.envelope_id'),
    )
    .select([
      'f.id',
      'f.envelope_id',
      'f.field_type',
      'f.field_key',
      'f.label',
      'f.value_text',
      'f.attachment_file_id',
      'f.attachment_filename',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('f.org_id', '=', ctx.orgId)
    .where('f.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('f.page_number', 'asc')
    .orderBy('f.created_at', 'asc')
    .orderBy('f.id', 'asc')
    .execute();

  const kycRows = await ctx.trx
    .selectFrom('ludy_sign.kyc_check as kc')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'kc.org_id').onRef('e.id', '=', 'kc.envelope_id'),
    )
    .select([
      'kc.envelope_id',
      'kc.field_id',
      'kc.file_id',
      'kc.status',
      'kc.findings_json',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('kc.org_id', '=', ctx.orgId)
    .where('kc.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .execute();

  const childFollowupRows = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select([
      'e.id',
      'e.parent_envelope_id',
      'e.relationship_kind',
      'e.status',
      'e.seal_status',
      'e.title',
      'e.source_kind',
      'e.retained_org_visible',
      'e.source_file_id',
      'e.sealed_file_id',
      'e.certificate_file_id',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.parent_envelope_id', 'in', safeEnvIds)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .where((eb) =>
      eb.or([
        eb.and([
          eb('e.relationship_kind', '=', 'termination'),
          eb('e.status', '=', 'completed'),
        ]),
        eb('e.relationship_kind', '=', 'addendum'),
      ]),
    )
    .execute();

  const parentEnvelopeRows =
    parentIdsToCheck.length > 0
      ? await ctx.trx
          .selectFrom('ludy_sign.envelope as e')
          .select([
            'e.id',
            'e.parent_envelope_id',
            'e.relationship_kind',
            'e.status',
            'e.seal_status',
            'e.source_kind',
            'e.retained_org_visible',
            'e.source_file_id',
            'e.sealed_file_id',
            'e.certificate_file_id',
          ])
          .where('e.org_id', '=', ctx.orgId)
          .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
          .where('e.id', 'in', parentIdsToCheck)
          .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
          .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
          .execute()
      : [];

  const parentDocRows =
    parentIdsToCheck.length > 0
      ? await ctx.trx
          .selectFrom('ludy_sign.envelope_document as ed')
          .innerJoin('ludy_sign.envelope as e', (join) =>
            join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
          )
          .select(['ed.envelope_id', 'ed.file_id', 'e.source_kind', 'e.retained_org_visible'])
          .where('ed.org_id', '=', ctx.orgId)
          .where('ed.envelope_id', 'in', parentIdsToCheck)
          .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
          .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
          .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
          .execute()
      : [];

  const depositRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_deposit as ed')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
    )
    .select([
      'ed.envelope_id',
      'ed.amount',
      'ed.currency',
      'ed.signer_proof_file_id',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('ed.org_id', '=', ctx.orgId)
    .where('ed.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .execute();

  const postSealRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_post_seal_state as ps')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'ps.org_id').onRef('e.id', '=', 'ps.envelope_id'),
    )
    .select([
      'ps.envelope_id',
      'ps.sales_invoice_draft_id',
      'ps.expense_bill_ref_id',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('ps.org_id', '=', ctx.orgId)
    .where('ps.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .execute();

  const paidInstallmentRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_installment as ei')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'ei.org_id').onRef('e.id', '=', 'ei.envelope_id'),
    )
    .select(['ei.envelope_id', 'e.source_kind', 'e.retained_org_visible'])
    .where('ei.org_id', '=', ctx.orgId)
    .where('ei.envelope_id', 'in', safeEnvIds)
    .where('ei.status', '=', 'paid')
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .execute();

  const docRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_document as ed')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
    )
    .select([
      'ed.envelope_id',
      'ed.doc_index',
      'ed.file_id',
      'ed.source_sha256',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('ed.org_id', '=', ctx.orgId)
    .where('ed.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('ed.doc_index', 'asc')
    .orderBy('ed.id', 'asc')
    .execute();

  const playbookRows = await ctx.trx
    .selectFrom('ludy_sign.playbook_check as pc')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'pc.org_id').onRef('e.id', '=', 'pc.envelope_id'),
    )
    .select([
      'pc.envelope_id',
      'pc.source_sha256',
      'pc.findings_json',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('pc.org_id', '=', ctx.orgId)
    .where('pc.envelope_id', 'in', safeEnvIds)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('pc.updated_at', 'desc')
    .orderBy('pc.id', 'asc')
    .execute();

  const safeObligations = obligationRows.filter((row) => !isConfidentialEnvelopeRow(row));
  const obligationByEnv = new Map(safeObligations.map((row) => [row.envelope_id, row]));

  const safeFields = fieldRows.filter((row) => !isConfidentialEnvelopeRow(row));
  const fieldsByEnv = new Map<string, typeof safeFields>();
  const currentAttachmentByFieldId = new Map<string, string>();
  for (const f of safeFields) {
    const arr = fieldsByEnv.get(f.envelope_id) ?? [];
    arr.push(f);
    fieldsByEnv.set(f.envelope_id, arr);
    if (f.field_type === 'attachment' && f.attachment_file_id) {
      currentAttachmentByFieldId.set(f.id, f.attachment_file_id);
    }
  }

  const activeKycChecks = kycRows.filter(
    (k) => !isConfidentialEnvelopeRow(k) && currentAttachmentByFieldId.get(k.field_id) === k.file_id,
  );

  const followupParents = new Set<string>();
  const childAcceptanceCandidates: Array<{
    rootParentId: string;
    id: string;
    source_file_id: string | null;
    sealed_file_id: string | null;
    certificate_file_id: string | null;
  }> = [];
  const revisionSeedParentById = new Map<string, string>();

  for (const child of childFollowupRows) {
    if (isConfidentialEnvelopeRow(child)) continue;
    if (!child.parent_envelope_id || !safeEnvIdSet.has(child.parent_envelope_id)) continue;
    const isSealedChild =
      child.source_kind === 'external_archived' || child.seal_status === 'sealed';
    if (child.relationship_kind === 'termination') {
      followupParents.add(child.parent_envelope_id);
      if (isSealedChild) {
        childAcceptanceCandidates.push({
          rootParentId: child.parent_envelope_id,
          id: child.id,
          source_file_id: child.source_file_id,
          sealed_file_id: child.sealed_file_id,
          certificate_file_id: child.certificate_file_id,
        });
      }
    } else if (
      child.relationship_kind === 'addendum' &&
      !CONTRACT_TITLE_PREFIX_RE.test(normalizeLabelText(child.title)) &&
      isAcceptanceEnvelopeTitle(child.title)
    ) {
      if (child.status === 'completed' && isSealedChild) {
        childAcceptanceCandidates.push({
          rootParentId: child.parent_envelope_id,
          id: child.id,
          source_file_id: child.source_file_id,
          sealed_file_id: child.sealed_file_id,
          certificate_file_id: child.certificate_file_id,
        });
      }
      revisionSeedParentById.set(child.id, child.parent_envelope_id);
    }
  }

  // Follow up to 3 bounded non-confidential revision hops from acceptance addenda.
  let revFrontier = new Map(revisionSeedParentById);
  const seenRevIds = new Set(revFrontier.keys());
  for (let depth = 0; depth < 3 && revFrontier.size > 0; depth += 1) {
    const revRows = await ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select([
        'e.id',
        'e.parent_envelope_id',
        'e.status',
        'e.seal_status',
        'e.title',
        'e.source_kind',
        'e.retained_org_visible',
        'e.source_file_id',
        'e.sealed_file_id',
        'e.certificate_file_id',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.parent_envelope_id', 'in', [...revFrontier.keys()])
      .where('e.relationship_kind', '=', 'revision')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .execute();
    const nextFrontier = new Map<string, string>();
    for (const rev of revRows) {
      if (isConfidentialEnvelopeRow(rev)) continue;
      if (!rev.parent_envelope_id || seenRevIds.has(rev.id)) continue;
      const rootParentId = revFrontier.get(rev.parent_envelope_id);
      if (!rootParentId) continue;
      seenRevIds.add(rev.id);
      if (
        rev.status === 'completed' &&
        (rev.source_kind === 'external_archived' || rev.seal_status === 'sealed') &&
        !CONTRACT_TITLE_PREFIX_RE.test(normalizeLabelText(rev.title)) &&
        isAcceptanceEnvelopeTitle(rev.title)
      ) {
        childAcceptanceCandidates.push({
          rootParentId,
          id: rev.id,
          source_file_id: rev.source_file_id,
          sealed_file_id: rev.sealed_file_id,
          certificate_file_id: rev.certificate_file_id,
        });
      }
      nextFrontier.set(rev.id, rootParentId);
    }
    revFrontier = nextFrontier;
  }

  const childAcceptanceIds = childAcceptanceCandidates.map((c) => c.id);
  const childDocs =
    childAcceptanceIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_sign.envelope_document as ed')
          .innerJoin('ludy_sign.envelope as e', (join) =>
            join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
          )
          .select(['ed.envelope_id', 'ed.file_id', 'e.source_kind', 'e.retained_org_visible'])
          .where('ed.org_id', '=', ctx.orgId)
          .where('ed.envelope_id', 'in', childAcceptanceIds)
          .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
          .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
          .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
          .execute()
      : [];
  const childDocsByEnv = new Map<string, string[]>();
  for (const cd of childDocs) {
    if (isConfidentialEnvelopeRow(cd)) continue;
    const arr = childDocsByEnv.get(cd.envelope_id) ?? [];
    arr.push(cd.file_id);
    childDocsByEnv.set(cd.envelope_id, arr);
  }

  const safeParents = parentEnvelopeRows.filter((row) => !isConfidentialEnvelopeRow(row));
  const allParentRows = new Map(safeParents.map((p) => [p.id, p]));
  let ancestorFrontier = new Set<string>();
  for (const p of safeParents) {
    if (
      (p.relationship_kind === 'revision' || p.relationship_kind === 'addendum') &&
      p.parent_envelope_id &&
      !allParentRows.has(p.parent_envelope_id)
    ) {
      ancestorFrontier.add(p.parent_envelope_id);
    }
  }
  const extraParentDocs: Array<{
    envelope_id: string;
    file_id: string;
    source_kind: string;
    retained_org_visible: boolean | null;
  }> = [];
  for (let depth = 0; depth < 3 && ancestorFrontier.size > 0; depth += 1) {
    const ancestorIds = [...ancestorFrontier];
    // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
    const ancRows = await ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select([
        'e.id',
        'e.parent_envelope_id',
        'e.relationship_kind',
        'e.status',
        'e.seal_status',
        'e.source_kind',
        'e.retained_org_visible',
        'e.source_file_id',
        'e.sealed_file_id',
        'e.certificate_file_id',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.id', 'in', ancestorIds)
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .execute();

    const ancDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document as ed')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'ed.org_id').onRef('e.id', '=', 'ed.envelope_id'),
      )
      .select(['ed.envelope_id', 'ed.file_id', 'e.source_kind', 'e.retained_org_visible'])
      .where('ed.org_id', '=', ctx.orgId)
      .where('ed.envelope_id', 'in', ancestorIds)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .execute();
    extraParentDocs.push(...ancDocs);
    const nextAncestorFrontier = new Set<string>();
    for (const anc of ancRows) {
      if (isConfidentialEnvelopeRow(anc)) continue;
      allParentRows.set(anc.id, anc);
      if (
        (anc.relationship_kind === 'revision' || anc.relationship_kind === 'addendum') &&
        anc.parent_envelope_id &&
        !allParentRows.has(anc.parent_envelope_id)
      ) {
        nextAncestorFrontier.add(anc.parent_envelope_id);
      }
    }
    ancestorFrontier = nextAncestorFrontier;
  }

  // Deduplicate and batch ludy_sign.can_read_sign_file in one unnest query via filterReadableSignFileIds,
  // checking only files that can affect readiness, tax-audit matrix, KYC, or parent/child lineage.
  // We never skip can_read_sign_file for owners/admins because erased meeting minutes, orphaned
  // attachments, and files shared with confidential envelopes remain blocked inside the SQL guard.
  const completedSealedParentIds = new Set<string>();
  for (const parent of allParentRows.values()) {
    if (
      parent.status === 'completed' &&
      (parent.source_kind === 'external_archived' || parent.seal_status === 'sealed')
    ) {
      completedSealedParentIds.add(parent.id);
    }
  }
  const parentDocsByEnv = new Map<string, string[]>();
  const collectedIds: string[] = [];
  for (const pd of [...parentDocRows, ...extraParentDocs]) {
    if (isConfidentialEnvelopeRow(pd) || !allParentRows.has(pd.envelope_id)) continue;
    const arr = parentDocsByEnv.get(pd.envelope_id) ?? [];
    arr.push(pd.file_id);
    parentDocsByEnv.set(pd.envelope_id, arr);
    if (completedSealedParentIds.has(pd.envelope_id)) {
      collectedIds.push(pd.file_id);
    }
  }
  for (const parent of allParentRows.values()) {
    if (!completedSealedParentIds.has(parent.id)) continue;
    const pDocs = parentDocsByEnv.get(parent.id) ?? [];
    if (pDocs.length === 0 && parent.source_file_id) collectedIds.push(parent.source_file_id);
    if (parent.sealed_file_id) collectedIds.push(parent.sealed_file_id);
    if (parent.certificate_file_id) collectedIds.push(parent.certificate_file_id);
  }

  const depositByEnv = new Map(
    depositRows.filter((row) => !isConfidentialEnvelopeRow(row)).map((row) => [row.envelope_id, row]),
  );
  const postSealByEnv = new Map(
    postSealRows.filter((row) => !isConfidentialEnvelopeRow(row)).map((row) => [row.envelope_id, row]),
  );
  const paidInstallmentEnvs = new Set(
    paidInstallmentRows
      .filter((row) => !isConfidentialEnvelopeRow(row))
      .map((row) => row.envelope_id),
  );
  const safeDocs = docRows.filter((row) => !isConfidentialEnvelopeRow(row));
  const docsByEnv = new Map<string, typeof safeDocs>();
  const primaryDocShaByEnv = new Map<string, string>();
  for (const d of safeDocs) {
    const arr = docsByEnv.get(d.envelope_id) ?? [];
    arr.push(d);
    docsByEnv.set(d.envelope_id, arr);
    if (!primaryDocShaByEnv.has(d.envelope_id) && d.source_sha256) {
      primaryDocShaByEnv.set(d.envelope_id, d.source_sha256);
    }
  }

  for (const env of safeEnvRows) {
    const envDocs = docsByEnv.get(env.id) ?? [];
    if (envDocs.length === 0 && env.source_file_id) collectedIds.push(env.source_file_id);
    if (env.sealed_file_id) collectedIds.push(env.sealed_file_id);
    if (env.certificate_file_id) collectedIds.push(env.certificate_file_id);
    for (const doc of envDocs) {
      collectedIds.push(doc.file_id);
    }
    const dep = depositByEnv.get(env.id);
    if (dep?.signer_proof_file_id) collectedIds.push(dep.signer_proof_file_id);
    for (const fld of fieldsByEnv.get(env.id) ?? []) {
      if (fld.field_type === 'attachment' && fld.attachment_file_id) {
        const cls = classifyTaxAttachmentEvidence(fld.label, fld.attachment_filename);
        if (cls.isInvoice || cls.isBankProof) {
          collectedIds.push(fld.attachment_file_id);
        }
      }
    }
  }
  for (const k of activeKycChecks) {
    collectedIds.push(k.file_id);
  }
  for (const cd of childDocs) {
    if (isConfidentialEnvelopeRow(cd)) continue;
    collectedIds.push(cd.file_id);
  }
  for (const child of childAcceptanceCandidates) {
    const cDocs = childDocsByEnv.get(child.id) ?? [];
    if (cDocs.length === 0 && child.source_file_id) collectedIds.push(child.source_file_id);
    if (child.sealed_file_id) collectedIds.push(child.sealed_file_id);
    if (child.certificate_file_id) collectedIds.push(child.certificate_file_id);
  }

  const uniqueFileIds = [...new Set(collectedIds.filter(Boolean))];
  const readableIds =
    uniqueFileIds.length > 0 ? await filterReadableSignFileIds(ctx.trx, uniqueFileIds) : new Set<string>();
  let ownedReadableIds = readableIds;
  if (readableIds.size > 0) {
    const ownedFileRows = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...readableIds])
      .execute();
    ownedReadableIds = new Set(ownedFileRows.map((row) => row.id));
  }

  const signedSealedParentIds = new Set<string>();
  for (const parent of allParentRows.values()) {
    const isCompletedSealed =
      parent.status === 'completed' &&
      (parent.source_kind === 'external_archived' || parent.seal_status === 'sealed');
    if (!isCompletedSealed) continue;
    const pDocs = parentDocsByEnv.get(parent.id) ?? [];
    const pCoreIds = [
      ...(parent.sealed_file_id ? [parent.sealed_file_id] : []),
      ...(parent.certificate_file_id ? [parent.certificate_file_id] : []),
      ...(pDocs.length > 0 ? pDocs : parent.source_file_id ? [parent.source_file_id] : []),
    ];
    const hasMissingParentSource = pDocs.length === 0 && !parent.source_file_id;
    if (!hasMissingParentSource && pCoreIds.every((id) => ownedReadableIds.has(id))) {
      signedSealedParentIds.add(parent.id);
    }
  }

  const resolveRootContractId = (startParentId: string): string => {
    let currId = startParentId;
    const visited = new Set<string>();
    for (let group = 0; group < 2; group += 1) {
      let firstCompletedInRun: string | null = null;
      let runOriginId = currId;
      while (!visited.has(currId) && visited.size < 6) {
        visited.add(currId);
        runOriginId = currId;
        const row = allParentRows.get(currId);
        if (!row) return currId;
        if (firstCompletedInRun === null && row.status === 'completed') {
          firstCompletedInRun = row.id;
        }
        if (row.relationship_kind === 'revision' && row.parent_envelope_id) {
          currId = row.parent_envelope_id;
          continue;
        }
        break;
      }
      const originRow = allParentRows.get(runOriginId);
      if (
        originRow &&
        originRow.relationship_kind === 'addendum' &&
        originRow.parent_envelope_id
      ) {
        currId = originRow.parent_envelope_id;
        continue;
      }
      return firstCompletedInRun ?? runOriginId;
    }
    return currId;
  };

  const acceptanceParents = new Set<string>();
  for (const child of childAcceptanceCandidates) {
    const cDocs = childDocsByEnv.get(child.id) ?? [];
    const cCoreIds = [
      ...(child.sealed_file_id ? [child.sealed_file_id] : []),
      ...(child.certificate_file_id ? [child.certificate_file_id] : []),
      ...(cDocs.length > 0 ? cDocs : child.source_file_id ? [child.source_file_id] : []),
    ];
    const hasMissingChildSource = cDocs.length === 0 && !child.source_file_id;
    if (!hasMissingChildSource && cCoreIds.every((id) => ownedReadableIds.has(id))) {
      acceptanceParents.add(child.rootParentId);
    }
  }

  const kycByEnv = new Map<string, typeof activeKycChecks>();
  for (const k of activeKycChecks) {
    if (!ownedReadableIds.has(k.file_id)) continue;
    const arr = kycByEnv.get(k.envelope_id) ?? [];
    arr.push(k);
    kycByEnv.set(k.envelope_id, arr);
  }

  // Deduplicate playbook checks to the newest row per safe envelope and verify active rule freshness.
  const sourceShaByEnv = new Map(
    safeEnvRows.map((env) => [env.id, primaryDocShaByEnv.get(env.id) ?? env.source_sha256]),
  );
  const playbookChecksInput: Array<{
    envelope_id: string;
    source_sha256: string;
    findings_json: unknown;
    current_sha256: string;
  }> = [];
  const seenPlaybookEnvIds = new Set<string>();
  for (const row of playbookRows) {
    if (isConfidentialEnvelopeRow(row)) continue;
    if (!safeEnvIdSet.has(row.envelope_id) || seenPlaybookEnvIds.has(row.envelope_id)) continue;
    seenPlaybookEnvIds.add(row.envelope_id);
    playbookChecksInput.push({
      envelope_id: row.envelope_id,
      source_sha256: row.source_sha256,
      findings_json: row.findings_json,
      current_sha256: sourceShaByEnv.get(row.envelope_id) ?? '',
    });
  }
  const freshPlaybookByEnv = await loadFreshPlaybookFindingsByEnvelope(
    ctx.trx,
    ctx.orgId,
    playbookChecksInput,
  );

  let checkedFreshEnvelopesCount = 0;
  let envelopesWithRiskFindingsCount = 0;
  const riskFindingCounts: Record<SignPlaybookSeverityContract, number> = {
    critical: 0,
    warn: 0,
    info: 0,
  };
  let failFindingCount = 0;
  let warnFindingCount = 0;
  let unknownFindingCount = 0;
  const highestSeverityByEnv = new Map<string, SignVyOpsDossierSeverity>();

  for (const [envId, findings] of freshPlaybookByEnv.entries()) {
    checkedFreshEnvelopesCount += 1;
    let hasRisk = false;
    let highest: SignVyOpsDossierSeverity = 'none';
    for (const f of findings) {
      if (f.verdict === 'fail') {
        failFindingCount += 1;
        hasRisk = true;
        riskFindingCounts[f.severity] += 1;
        if (PLAYBOOK_SEVERITY_RANK[f.severity] < PLAYBOOK_SEVERITY_RANK[highest]) {
          highest = f.severity;
        }
      } else if (f.verdict === 'warn') {
        warnFindingCount += 1;
        hasRisk = true;
        riskFindingCounts[f.severity] += 1;
        if (PLAYBOOK_SEVERITY_RANK[f.severity] < PLAYBOOK_SEVERITY_RANK[highest]) {
          highest = f.severity;
        }
      } else if (f.verdict === 'unknown') {
        unknownFindingCount += 1;
      }
    }
    if (hasRisk) {
      envelopesWithRiskFindingsCount += 1;
    }
    highestSeverityByEnv.set(envId, highest);
  }

  let readyCount = 0;
  let incompleteCount = 0;
  let attentionCount = 0;
  let taxMatrixApplicableCount = 0;
  let taxMatrixCompleteCount = 0;
  const missingPieceCounts = { ...emptyMissingPieces };
  const issueCounts = { ...emptyIssues };

  const rawAlerts: Array<{
    readinessStatus: 'ready' | 'incomplete' | 'attention';
    missingPieces: SignDossierTaxAuditPiece[];
    highestPlaybookSeverity: SignVyOpsDossierSeverity;
  }> = [];

  for (const env of safeEnvRows) {
    const envFields = fieldsByEnv.get(env.id) ?? [];
    const ob = obligationByEnv.get(env.id);
    const dep = depositByEnv.get(env.id);
    const postSeal = postSealByEnv.get(env.id);
    const docs = docsByEnv.get(env.id) ?? [];

    const readableAttachments = envFields.filter(
      (f) =>
        f.field_type === 'attachment' &&
        Boolean(f.attachment_file_id) &&
        ownedReadableIds.has(f.attachment_file_id!),
    );
    const hasReadableInvoiceAttachment = readableAttachments.some(
      (f) => classifyTaxAttachmentEvidence(f.label, f.attachment_filename).isInvoice,
    );
    const hasReadableBankProofAttachment = readableAttachments.some(
      (f) => classifyTaxAttachmentEvidence(f.label, f.attachment_filename).isBankProof,
    );
    const hasReadableDepositProof = Boolean(
      dep?.signer_proof_file_id && ownedReadableIds.has(dep.signer_proof_file_id),
    );

    const hasMissingCoreSource = docs.length === 0 && !env.source_file_id;
    const coreFileIds = [
      ...(env.sealed_file_id ? [env.sealed_file_id] : []),
      ...(env.certificate_file_id ? [env.certificate_file_id] : []),
      ...(docs.length > 0 ? docs.map((d) => d.file_id) : env.source_file_id ? [env.source_file_id] : []),
    ];
    const restrictedCoreFiles =
      hasMissingCoreSource || coreFileIds.some((id) => !ownedReadableIds.has(id));

    const envStatus = env.status as SignDossierEnvelopeReadiness['status'];
    const envSealStatus = env.seal_status as SignDossierEnvelopeReadiness['sealStatus'];
    const hasChildFollowup = followupParents.has(env.id);
    const hasChildAcceptance = acceptanceParents.has(env.id);
    const hasSignedSealedParent = env.parent_envelope_id
      ? signedSealedParentIds.has(resolveRootContractId(env.parent_envelope_id))
      : false;
    const postSealState = postSeal
      ? {
          salesInvoiceDraftId: postSeal.sales_invoice_draft_id,
          expenseBillRefId: postSeal.expense_bill_ref_id,
        }
      : null;
    const hasPaidInstallment = paidInstallmentEnvs.has(env.id);

    const readiness = computeDossierReadiness({
      envelopeId: env.id,
      title: env.title,
      status: envStatus,
      sealStatus: envSealStatus,
      certificateCode: null,
      sourceKind: env.source_kind,
      parentEnvelopeId: env.parent_envelope_id,
      relationshipKind: env.relationship_kind,
      sentAt: toIsoOrNull(env.sent_at),
      completedAt: toIsoOrNull(env.completed_at),
      obligation: ob
        ? {
            status: ob.status,
            counterpartyName: null,
            counterpartyTaxCode: ob.counterparty_tax_code,
            contractValue:
              ob.contract_value !== null && ob.contract_value !== undefined
                ? String(ob.contract_value)
                : null,
            currency: ob.currency,
            effectiveDate: dateYmdOf(ob.effective_date),
            expiryDate: dateYmdOf(ob.expiry_date),
          }
        : null,
      formulaFields: envFields
        .filter((f) => f.field_type === 'formula')
        .map((f) => ({ fieldKey: f.field_key, label: f.label, valueText: f.value_text })),
      taxCodeFields: envFields
        .filter((f) => f.field_type === 'text' || f.field_type === 'number')
        .map((f) => ({ fieldKey: f.field_key, label: f.label, valueText: f.value_text })),
      kycChecks: (kycByEnv.get(env.id) ?? []).map((k) => ({
        status: k.status,
        findingsJson: k.findings_json,
      })),
      hasChildFollowup,
      hasChildAcceptance,
      hasSignedSealedParent,
      postSealState,
      hasReadableInvoiceAttachment,
      hasReadableDepositProof,
      hasPaidInstallment,
      hasReadableBankProofAttachment,
      deposit: dep
        ? {
            memoToken: '',
            amount: dep.amount !== null && dep.amount !== undefined ? String(dep.amount) : null,
            currency: dep.currency,
            signerProofFileId: dep.signer_proof_file_id,
          }
        : null,
      restrictedCoreFiles,
    });

    const taxMatrix =
      readiness.taxAuditMatrix ??
      computeTaxAuditMatrix({
        sourceKind: env.source_kind,
        title: env.title,
        status: envStatus,
        sealStatus: envSealStatus,
        restrictedCoreFiles,
        parentEnvelopeId: env.parent_envelope_id,
        hasSignedSealedParent,
        relationshipKind: env.relationship_kind,
        hasChildAcceptance,
        postSealState,
        hasReadableInvoiceAttachment,
        hasReadableDepositProof,
        hasPaidInstallment,
        hasReadableBankProofAttachment,
      });

    if (readiness.readinessStatus === 'ready') readyCount += 1;
    else if (readiness.readinessStatus === 'attention') attentionCount += 1;
    else incompleteCount += 1;

    if (taxMatrix.applicable) {
      taxMatrixApplicableCount += 1;
      if (taxMatrix.isComplete) taxMatrixCompleteCount += 1;
      for (const piece of taxMatrix.missingPieces) {
        if (piece === 'contract') missingPieceCounts.contract += 1;
        else if (piece === 'acceptance') missingPieceCounts.acceptance += 1;
        else if (piece === 'invoice') missingPieceCounts.invoice += 1;
        else if (piece === 'bank_proof') missingPieceCounts.bankProof += 1;
      }
    }

    for (const issue of readiness.issues) {
      switch (issue.code) {
        case 'not_completed':
          issueCounts.notCompleted += 1;
          break;
        case 'not_sealed':
          issueCounts.notSealed += 1;
          break;
        case 'missing_contract_value':
          issueCounts.missingContractValue += 1;
          break;
        case 'formula_value_mismatch':
          issueCounts.formulaValueMismatch += 1;
          break;
        case 'kyc_missing':
          issueCounts.kycMissing += 1;
          break;
        case 'kyc_pending':
          issueCounts.kycPending += 1;
          break;
        case 'kyc_mismatch':
          issueCounts.kycMismatch += 1;
          break;
        case 'kyc_needs_review':
          issueCounts.kycNeedsReview += 1;
          break;
        case 'missing_followup_termination':
          issueCounts.missingFollowupTermination += 1;
          break;
        case 'deposit_missing_proof':
          issueCounts.depositMissingProof += 1;
          break;
        case 'core_evidence_restricted':
          issueCounts.coreEvidenceRestricted += 1;
          break;
      }
    }

    const highestPlaybookSeverity = highestSeverityByEnv.get(env.id) ?? 'none';
    if (readiness.readinessStatus !== 'ready' || highestPlaybookSeverity !== 'none') {
      rawAlerts.push({
        readinessStatus: readiness.readinessStatus,
        missingPieces: taxMatrix.applicable ? [...taxMatrix.missingPieces] : [],
        highestPlaybookSeverity,
      });
    }
  }

  rawAlerts.sort((a, b) => {
    const rCmp = READINESS_STATUS_RANK[a.readinessStatus] - READINESS_STATUS_RANK[b.readinessStatus];
    if (rCmp !== 0) return rCmp;
    const sCmp =
      PLAYBOOK_SEVERITY_RANK[a.highestPlaybookSeverity] -
      PLAYBOOK_SEVERITY_RANK[b.highestPlaybookSeverity];
    if (sCmp !== 0) return sCmp;
    return b.missingPieces.length - a.missingPieces.length;
  });

  if (rawAlerts.length > SIGN_VY_OPS_ALERTS_MAX) {
    dossierTruncated = true;
  }

  const attentionAliases: SignVyOpsDossierAlertItem[] = rawAlerts
    .slice(0, SIGN_VY_OPS_ALERTS_MAX)
    .map((item, idx) => ({
      alias: `S${idx + 1}`,
      readinessStatus: item.readinessStatus,
      missingPieces: item.missingPieces,
      highestPlaybookSeverity: item.highestPlaybookSeverity,
    }));

  const playbookTruncated = envScanTruncated;

  return {
    kind: 'dossier_readiness_and_playbook_pack',
    windowDays,
    dossier: {
      scannedCount: safeEnvRows.length,
      readyCount,
      incompleteCount,
      attentionCount,
      taxMatrixApplicableCount,
      taxMatrixCompleteCount,
      missingPieceCounts,
      issueCounts,
      attentionAliases,
      truncated: dossierTruncated,
    },
    playbook: {
      checkedFreshEnvelopesCount,
      envelopesWithRiskFindingsCount,
      riskFindingCounts,
      failFindingCount,
      warnFindingCount,
      unknownFindingCount,
      truncated: playbookTruncated,
    },
    truncated: dossierTruncated || playbookTruncated,
  };
}

const PRE_SEND_BLOCKER_RANK: Readonly<Record<SignVyOpsPreSendBlockerKind, number>> = {
  kyc_mismatch: 0,
  approval_changes_requested: 1,
  approval_pending_stalled: 2,
  redlines_open: 3,
  kyc_needs_review: 4,
  kyc_pending: 5,
};

function preSendAgeBucketOf(ageHours: number): SignVyOpsPreSendAgeBucket {
  if (ageHours < 24) return 'lt_24h';
  if (ageHours < SIGN_STUCK_VIEWED_HOURS) return 'h24_48';
  if (ageHours < EXPIRING_SOON_URGENT_HOURS) return 'h48_72';
  if (ageHours < 24 * 8) return 'd3_7';
  return 'd8_plus';
}

function ageHoursSince(raw: Date | string | null | undefined, nowMs: number): number {
  if (raw === null || raw === undefined) return 0;
  const ms = new Date(raw).getTime();
  if (!Number.isFinite(ms) || ms >= nowMs) return 0;
  return Math.floor((nowMs - ms) / 3_600_000);
}

async function buildApprovalsRedlinesAndKycPack(
  ctx: CommandContext,
  windowDays: 30 | 90,
  now: Date,
): Promise<SignVyOpsApprovalsRedlinesAndKycPack> {
  const nowMs = now.getTime();
  const windowStart = new Date(nowMs - windowDays * 86_400_000);

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const approvalEnvRows = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select([
      'e.id',
      'e.approval_status',
      'e.approval_round',
      'e.approval_requested_at',
      'e.approval_decided_at',
      'e.created_at',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '=', 'draft')
    .where('e.approval_status', 'in', ['pending', 'changes_requested'])
    .where('e.approval_round', '>', 0)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy(sql`COALESCE(e.approval_requested_at, e.created_at) ASC`)
    .orderBy('e.id', 'asc')
    .limit(APPROVAL_SCAN_LIMIT + 1)
    .execute();

  const redlineOpenRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_change_request as r')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.envelope_id'),
    )
    .select([
      'r.envelope_id',
      'r.status',
      'r.created_at',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('r.status', '=', 'open')
    .where('e.status', 'in', ['draft', 'sent', 'in_progress'])
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('r.created_at', 'asc')
    .orderBy('r.id', 'asc')
    .limit(REDLINE_SCAN_LIMIT + 1)
    .execute();

  const redlineResolvedCountRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_change_request as r')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.envelope_id'),
    )
    .select([
      'r.status',
      'e.source_kind',
      'e.retained_org_visible',
      sql<string>`pg_catalog.count(*)::text`.as('cnt'),
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('r.status', 'in', ['addressed', 'dismissed'])
    .where(sql<boolean>`COALESCE(r.resolved_at, r.updated_at) >= ${windowStart}`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .groupBy(['r.status', 'e.source_kind', 'e.retained_org_visible'])
    .execute();

  const kycOpenRows = await ctx.trx
    .selectFrom('ludy_sign.kyc_check as kc')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'kc.org_id').onRef('e.id', '=', 'kc.envelope_id'),
    )
    .innerJoin('ludy_sign.field as f', (join) =>
      join
        .onRef('f.org_id', '=', 'kc.org_id')
        .onRef('f.envelope_id', '=', 'kc.envelope_id')
        .onRef('f.id', '=', 'kc.field_id')
        .on('f.field_type', '=', 'attachment')
        .onRef('f.attachment_file_id', '=', 'kc.file_id')
        .onRef('f.attachment_sha256', '=', 'kc.file_sha256'),
    )
    .select([
      'kc.envelope_id',
      'kc.status',
      'kc.checked_at',
      'kc.updated_at',
      'kc.created_at',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('kc.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('kc.status', 'in', ['pending', 'mismatch', 'needs_review'])
    .where('e.status', 'in', ['draft', 'sent', 'in_progress'])
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy(sql`COALESCE(kc.checked_at, kc.updated_at, kc.created_at) ASC`)
    .orderBy('kc.id', 'asc')
    .limit(KYC_SCAN_LIMIT + 1)
    .execute();

  const kycMatchedCountRows = await ctx.trx
    .selectFrom('ludy_sign.kyc_check as kc')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'kc.org_id').onRef('e.id', '=', 'kc.envelope_id'),
    )
    .innerJoin('ludy_sign.field as f', (join) =>
      join
        .onRef('f.org_id', '=', 'kc.org_id')
        .onRef('f.envelope_id', '=', 'kc.envelope_id')
        .onRef('f.id', '=', 'kc.field_id')
        .on('f.field_type', '=', 'attachment')
        .onRef('f.attachment_file_id', '=', 'kc.file_id')
        .onRef('f.attachment_sha256', '=', 'kc.file_sha256'),
    )
    .select([
      'e.source_kind',
      'e.retained_org_visible',
      sql<string>`pg_catalog.count(*)::text`.as('cnt'),
    ])
    .where('kc.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('kc.status', '=', 'matched')
    .where(sql<boolean>`COALESCE(kc.checked_at, kc.updated_at) >= ${windowStart}`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .groupBy(['e.source_kind', 'e.retained_org_visible'])
    .execute();

  let approvalsTruncated = approvalEnvRows.length > APPROVAL_SCAN_LIMIT;
  const safeApprovalEnvs = approvalEnvRows
    .slice(0, APPROVAL_SCAN_LIMIT)
    .filter((row) => !isConfidentialEnvelopeRow(row));
  const safeApprovalEnvByRound = new Map<string, number>();
  for (const row of safeApprovalEnvs) {
    safeApprovalEnvByRound.set(row.id, row.approval_round);
  }

  const pendingApprovalEnvIds = safeApprovalEnvs
    .filter((row) => row.approval_status === 'pending')
    .map((row) => row.id);
  let approvalStepsTruncated = false;
  let pendingStepsCount = 0;
  let waitingStepsCount = 0;
  const oldestPendingStepAtByEnv = new Map<string, number>();
  if (pendingApprovalEnvIds.length > 0) {
    const stepRows = await ctx.trx
      .selectFrom('ludy_sign.envelope_approval_step as s')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 's.org_id').onRef('e.id', '=', 's.envelope_id'),
      )
      .select([
        's.envelope_id',
        's.round',
        's.status',
        's.updated_at',
        'e.approval_round',
        'e.source_kind',
        'e.retained_org_visible',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('s.envelope_id', 'in', pendingApprovalEnvIds)
      .where('s.round', '>', 0)
      .where(sql<boolean>`s.round = e.approval_round`)
      .where('s.status', 'in', ['pending', 'waiting'])
      .where('e.status', '=', 'draft')
      .where('e.approval_status', '=', 'pending')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .limit(APPROVAL_STEP_SCAN_LIMIT + 1)
      .execute();
    approvalStepsTruncated = stepRows.length > APPROVAL_STEP_SCAN_LIMIT;
    for (const step of stepRows.slice(0, APPROVAL_STEP_SCAN_LIMIT)) {
      if (isConfidentialEnvelopeRow(step)) continue;
      if (safeApprovalEnvByRound.get(step.envelope_id) !== step.round) continue;
      if (step.status === 'pending') {
        pendingStepsCount += 1;
        const stepMs = new Date(step.updated_at).getTime();
        if (Number.isFinite(stepMs)) {
          const prev = oldestPendingStepAtByEnv.get(step.envelope_id);
          if (prev === undefined || stepMs < prev) {
            oldestPendingStepAtByEnv.set(step.envelope_id, stepMs);
          }
        }
      } else if (step.status === 'waiting') {
        waitingStepsCount += 1;
      }
    }
  }
  approvalsTruncated = approvalsTruncated || approvalStepsTruncated;

  const blockersByEnv = new Map<
    string,
    { blockers: Set<SignVyOpsPreSendBlockerKind>; maxAgeHours: number }
  >();
  const recordBlocker = (
    envId: string,
    blocker: SignVyOpsPreSendBlockerKind,
    ageHours: number,
  ): void => {
    const existing = blockersByEnv.get(envId);
    if (existing) {
      existing.blockers.add(blocker);
      if (ageHours > existing.maxAgeHours) existing.maxAgeHours = ageHours;
    } else {
      blockersByEnv.set(envId, { blockers: new Set([blocker]), maxAgeHours: ageHours });
    }
  };

  let pendingEnvelopesCount = 0;
  let changesRequestedEnvelopesCount = 0;
  let stalledOver48hEnvelopesCount = 0;
  let stalledOver72hEnvelopesCount = 0;
  let maxPendingHours: number | null = null;

  for (const row of safeApprovalEnvs) {
    if (row.approval_status === 'pending') {
      const activeStepMs = oldestPendingStepAtByEnv.get(row.id);
      const ageHours =
        activeStepMs !== undefined
          ? ageHoursSince(new Date(activeStepMs), nowMs)
          : ageHoursSince(row.approval_requested_at ?? row.created_at, nowMs);
      pendingEnvelopesCount += 1;
      if (maxPendingHours === null || ageHours > maxPendingHours) {
        maxPendingHours = ageHours;
      }
      if (ageHours >= SIGN_STUCK_VIEWED_HOURS) {
        stalledOver48hEnvelopesCount += 1;
        recordBlocker(row.id, 'approval_pending_stalled', ageHours);
      }
      if (ageHours >= EXPIRING_SOON_URGENT_HOURS) {
        stalledOver72hEnvelopesCount += 1;
      }
    } else if (row.approval_status === 'changes_requested') {
      const ageHours = ageHoursSince(
        row.approval_decided_at ?? row.approval_requested_at ?? row.created_at,
        nowMs,
      );
      changesRequestedEnvelopesCount += 1;
      recordBlocker(row.id, 'approval_changes_requested', ageHours);
    }
  }

  const redlinesTruncated = redlineOpenRows.length > REDLINE_SCAN_LIMIT;
  const openRedlineEnvIds = new Set<string>();
  let openRequestsCount = 0;
  let oldestOpenHours: number | null = null;
  for (const row of redlineOpenRows.slice(0, REDLINE_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    openRequestsCount += 1;
    openRedlineEnvIds.add(row.envelope_id);
    const ageHours = ageHoursSince(row.created_at, nowMs);
    if (oldestOpenHours === null || ageHours > oldestOpenHours) {
      oldestOpenHours = ageHours;
    }
    recordBlocker(row.envelope_id, 'redlines_open', ageHours);
  }

  let addressedRequestsCount = 0;
  let dismissedRequestsCount = 0;
  for (const row of redlineResolvedCountRows) {
    if (isConfidentialEnvelopeRow(row)) continue;
    const cnt = Number(row.cnt ?? 0);
    if (!Number.isFinite(cnt) || cnt < 0) continue;
    if (row.status === 'addressed') addressedRequestsCount += cnt;
    else if (row.status === 'dismissed') dismissedRequestsCount += cnt;
  }

  const kycTruncated = kycOpenRows.length > KYC_SCAN_LIMIT;
  const openKycEnvIds = new Set<string>();
  let pendingChecksCount = 0;
  let mismatchChecksCount = 0;
  let needsReviewChecksCount = 0;
  for (const row of kycOpenRows.slice(0, KYC_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    openKycEnvIds.add(row.envelope_id);
    const ageHours = ageHoursSince(row.checked_at ?? row.updated_at ?? row.created_at, nowMs);
    if (row.status === 'mismatch') {
      mismatchChecksCount += 1;
      recordBlocker(row.envelope_id, 'kyc_mismatch', ageHours);
    } else if (row.status === 'needs_review') {
      needsReviewChecksCount += 1;
      recordBlocker(row.envelope_id, 'kyc_needs_review', ageHours);
    } else if (row.status === 'pending') {
      pendingChecksCount += 1;
      recordBlocker(row.envelope_id, 'kyc_pending', ageHours);
    }
  }

  let matchedChecksCount = 0;
  for (const row of kycMatchedCountRows) {
    if (isConfidentialEnvelopeRow(row)) continue;
    const cnt = Number(row.cnt ?? 0);
    if (Number.isFinite(cnt) && cnt > 0) matchedChecksCount += cnt;
  }

  const rawAlerts = [...blockersByEnv.values()].map((entry) => {
    const blockers = [...entry.blockers].sort(
      (a, b) => PRE_SEND_BLOCKER_RANK[a] - PRE_SEND_BLOCKER_RANK[b],
    );
    return {
      blockers,
      bestRank: PRE_SEND_BLOCKER_RANK[blockers[0]!],
      maxAgeHours: entry.maxAgeHours,
    };
  });
  rawAlerts.sort((a, b) => {
    if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
    if (b.maxAgeHours !== a.maxAgeHours) return b.maxAgeHours - a.maxAgeHours;
    return b.blockers.length - a.blockers.length;
  });

  const alertsTruncated = rawAlerts.length > SIGN_VY_OPS_ALERTS_MAX;
  const attentionAliases: SignVyOpsPreSendAlertItem[] = rawAlerts
    .slice(0, SIGN_VY_OPS_ALERTS_MAX)
    .map((item, idx) => ({
      alias: `S${idx + 1}`,
      blockers: item.blockers,
      ageBucket: preSendAgeBucketOf(item.maxAgeHours),
    }));

  const anyTruncated = approvalsTruncated || redlinesTruncated || kycTruncated || alertsTruncated;

  return {
    kind: 'approvals_redlines_and_kyc_pack',
    windowDays,
    approvals: {
      pendingEnvelopesCount,
      changesRequestedEnvelopesCount,
      pendingStepsCount,
      waitingStepsCount,
      stalledOver48hEnvelopesCount,
      stalledOver72hEnvelopesCount,
      maxPendingHours,
      truncated: approvalsTruncated,
    },
    redlines: {
      envelopesWithOpenRedlinesCount: openRedlineEnvIds.size,
      openRequestsCount,
      addressedRequestsCount,
      dismissedRequestsCount,
      oldestOpenHours,
      truncated: redlinesTruncated,
    },
    kyc: {
      envelopesWithOpenKycCount: openKycEnvIds.size,
      pendingChecksCount,
      matchedChecksCount,
      mismatchChecksCount,
      needsReviewChecksCount,
      truncated: kycTruncated,
    },
    attentionAliases,
    truncated: anyTruncated,
  };
}

async function buildCaWebhooksAndTurnaroundHealthPack(
  ctx: CommandContext,
  windowDays: 30 | 90,
  now: Date,
): Promise<SignVyOpsCaWebhooksAndTurnaroundHealthPack> {
  const nowMs = now.getTime();
  const windowStart = new Date(nowMs - windowDays * 86_400_000);
  // webhook_record prunes settled deliveries older than 30 days, so webhook delivery aggregation is capped at 30d.
  const webhookWindowStart = new Date(nowMs - Math.min(windowDays, 30) * 86_400_000);
  const stuckCutoff = new Date(nowMs - SIGN_STUCK_VIEWED_MS);
  const liveCaEnabled = isSignLiveCaEnabled();

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  // Project strictly closed non-secret scalars from ludy_sign.ca_connection_list() in SQL
  // so connection IDs, labels, cert refs, and creator IDs never enter JS memory.
  const caConnRowsResult = await sql<{
    provider: string | null;
    status: string | null;
    last_test_state: string | null;
  }>`
    SELECT
      (c ->> 'provider') AS provider,
      (c ->> 'status') AS status,
      (c ->> 'lastTestState') AS last_test_state
    FROM pg_catalog.jsonb_array_elements(
      COALESCE(ludy_sign.ca_connection_list(), '[]'::jsonb)
    ) AS c
  `.execute(ctx.trx);

  const caRequestRows = await ctx.trx
    .selectFrom('ludy_sign.ca_signing_request as cr')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'cr.org_id').onRef('e.id', '=', 'cr.envelope_id'),
    )
    .select([
      'cr.status',
      'cr.created_at',
      'cr.updated_at',
      'cr.signed_at',
      'e.source_kind',
      'e.retained_org_visible',
    ])
    .where('cr.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .where((eb) =>
      eb.or([
        eb('cr.status', '=', 'pending'),
        eb(sql<Date>`COALESCE(cr.signed_at, cr.updated_at, cr.created_at)`, '>=', windowStart),
      ]),
    )
    .orderBy(sql`(cr.status = 'pending')`, 'desc')
    .orderBy(sql`CASE WHEN cr.status = 'pending' THEN cr.created_at END`, 'asc')
    .orderBy('cr.created_at', 'desc')
    .orderBy('cr.id', 'desc')
    .limit(CA_REQUEST_SCAN_LIMIT + 1)
    .execute();

  // Project strictly non-URL, non-secret, non-ID health scalars from ludy_sign.webhook_list() in SQL.
  const webhookRowsResult = await sql<{
    enabled: boolean | null;
    paused_reason: string | null;
    consecutive_failures: number | null;
  }>`
    SELECT
      COALESCE((w ->> 'enabled')::boolean, false) AS enabled,
      (w ->> 'pausedReason') AS paused_reason,
      COALESCE(NULLIF(w ->> 'consecutiveFailures', '')::int, 0) AS consecutive_failures
    FROM pg_catalog.jsonb_array_elements(
      COALESCE(ludy_sign.webhook_list(), '[]'::jsonb)
    ) AS w
  `.execute(ctx.trx);

  // Never read payload_json, envelopeId, webhookId, or delivery id into JS memory.
  // ludy_sign.webhook_deliveries_list caps rows at 100 (LEAST(COALESCE(p_limit, 50), 100)).
  const webhookDeliveryRowsResult = await sql<{
    status: string | null;
    last_code: number | null;
    created_at: string | null;
  }>`
    SELECT
      (d ->> 'status') AS status,
      NULLIF(d ->> 'lastCode', '')::int AS last_code,
      (d ->> 'createdAt') AS created_at
    FROM pg_catalog.jsonb_array_elements(
      COALESCE(ludy_sign.webhook_deliveries_list(NULL::uuid, ${WEBHOOK_DELIVERY_SCAN_LIMIT}::int), '[]'::jsonb)
    ) AS d
  `.execute(ctx.trx);

  const analytics30 = await computeSignAnalyticsSummary(ctx, 30, now, {
    excludeConfidential: true,
    allowedSourceKinds: ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
    skipBreakdowns: true,
  });

  const analytics90 = await computeSignAnalyticsSummary(ctx, 90, now, {
    excludeConfidential: true,
    allowedSourceKinds: ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
    skipBreakdowns: true,
  });

  const stuckCountRow = await ctx.trx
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
    .executeTakeFirst();

  const byProvider = {
    sandbox: 0,
    vnpt_smartca: 0,
    viettel_mysign: 0,
    misa_wesign: 0,
  };
  const testStateCounts = {
    works: 0,
    wrong_credentials: 0,
    api_not_enabled: 0,
    ip_not_allowed: 0,
    unreachable: 0,
    signing_needs_person: 0,
    usb_token_unsupported: 0,
  };

  let caTotalCount = 0;
  let caActiveCount = 0;
  let caDisabledCount = 0;
  let caSandboxCount = 0;
  let caLiveProviderCount = 0;
  let caLiveCaGatedCount = 0;
  let caTestedWorksCount = 0;
  let caFailingTestCount = 0;
  let caUntestedCount = 0;

  for (const row of caConnRowsResult.rows) {
    caTotalCount += 1;
    if (row.status === 'active') caActiveCount += 1;
    else if (row.status === 'disabled') caDisabledCount += 1;

    switch (row.provider) {
      case 'sandbox':
        byProvider.sandbox += 1;
        caSandboxCount += 1;
        break;
      case 'vnpt_smartca':
        byProvider.vnpt_smartca += 1;
        caLiveProviderCount += 1;
        if (!liveCaEnabled) caLiveCaGatedCount += 1;
        break;
      case 'viettel_mysign':
        byProvider.viettel_mysign += 1;
        caLiveProviderCount += 1;
        if (!liveCaEnabled) caLiveCaGatedCount += 1;
        break;
      case 'misa_wesign':
        byProvider.misa_wesign += 1;
        caLiveProviderCount += 1;
        if (!liveCaEnabled) caLiveCaGatedCount += 1;
        break;
      default:
        break;
    }

    if (row.last_test_state === null || row.last_test_state === undefined) {
      caUntestedCount += 1;
    } else if (row.last_test_state === 'works') {
      testStateCounts.works += 1;
      caTestedWorksCount += 1;
    } else if (row.last_test_state in testStateCounts) {
      testStateCounts[row.last_test_state as keyof typeof testStateCounts] += 1;
      caFailingTestCount += 1;
    }
  }

  const caRequestsTruncated = caRequestRows.length > CA_REQUEST_SCAN_LIMIT;
  let caPendingCount = 0;
  let caStalledOver48hCount = 0;
  let caSignedCount = 0;
  let caRejectedCount = 0;
  let caExpiredCount = 0;
  let caFailedCount = 0;
  let caMaxPendingHours: number | null = null;

  for (const row of caRequestRows.slice(0, CA_REQUEST_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    if (row.status === 'pending') {
      caPendingCount += 1;
      // Measure stall age from created_at because lost_answer polling updates updated_at on every retry.
      const ageHours = ageHoursSince(row.created_at, nowMs);
      if (caMaxPendingHours === null || ageHours > caMaxPendingHours) {
        caMaxPendingHours = ageHours;
      }
      if (ageHours >= SIGN_STUCK_VIEWED_HOURS) {
        caStalledOver48hCount += 1;
      }
    } else {
      const ts = new Date(row.signed_at ?? row.updated_at ?? row.created_at).getTime();
      if (!Number.isFinite(ts) || ts < windowStart.getTime()) continue;
      if (row.status === 'signed') caSignedCount += 1;
      else if (row.status === 'rejected') caRejectedCount += 1;
      else if (row.status === 'expired') caExpiredCount += 1;
      else if (row.status === 'failed') caFailedCount += 1;
    }
  }

  let totalEndpointsCount = 0;
  let enabledEndpointsCount = 0;
  let disabledEndpointsCount = 0;
  let pausedFailingEndpointsCount = 0;
  let endpointsWithFailuresCount = 0;
  let maxConsecutiveFailures = 0;

  for (const row of webhookRowsResult.rows) {
    totalEndpointsCount += 1;
    if (row.enabled === true) enabledEndpointsCount += 1;
    else disabledEndpointsCount += 1;
    if (row.paused_reason === 'failing') pausedFailingEndpointsCount += 1;
    const cf = Number(row.consecutive_failures ?? 0);
    if (Number.isFinite(cf) && cf > 0) {
      endpointsWithFailuresCount += 1;
      if (cf > maxConsecutiveFailures) maxConsecutiveFailures = Math.floor(cf);
    }
  }

  const oldestDeliveryMs = webhookDeliveryRowsResult.rows.reduce<number | null>((min, row) => {
    const ms = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
    if (!Number.isFinite(ms)) return min;
    return min === null || ms < min ? ms : min;
  }, null);
  const deliveriesTruncated =
    webhookDeliveryRowsResult.rows.length >= WEBHOOK_DELIVERY_SCAN_LIMIT &&
    (oldestDeliveryMs === null || oldestDeliveryMs >= webhookWindowStart.getTime());
  let queuedCount = 0;
  let sentCount = 0;
  let failedCount = 0;
  let droppedCount = 0;
  const httpStatusBuckets = {
    s4xx: 0,
    s429: 0,
    s5xx: 0,
    otherOrNetwork: 0,
  };

  for (const row of webhookDeliveryRowsResult.rows) {
    if (row.status === 'queued') {
      queuedCount += 1;
      continue;
    }
    const createdMs = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
    if (!Number.isFinite(createdMs) || createdMs < webhookWindowStart.getTime()) continue;
    if (row.status === 'sent') {
      sentCount += 1;
    } else if (row.status === 'dropped') {
      droppedCount += 1;
    } else if (row.status === 'failed') {
      failedCount += 1;
      const code = typeof row.last_code === 'number' && Number.isFinite(row.last_code)
        ? Math.floor(row.last_code)
        : null;
      if (code === 429) {
        httpStatusBuckets.s429 += 1;
      } else if (code !== null && code >= 400 && code < 500) {
        httpStatusBuckets.s4xx += 1;
      } else if (code !== null && code >= 500 && code < 600) {
        httpStatusBuckets.s5xx += 1;
      } else {
        httpStatusBuckets.otherOrNetwork += 1;
      }
    }
  }

  const sampledDeliveriesCount = queuedCount + sentCount + failedCount + droppedCount;
  const failureRatePct = computeConversionRatePct(sentCount + failedCount, failedCount);
  const stuckViewed48hCount = Number(stuckCountRow?.cnt ?? 0);

  const healthFlags: SignVyOpsCaWebhookHealthFlag[] = [];
  if (caLiveCaGatedCount > 0) healthFlags.push('ca_live_gated');
  if (caFailingTestCount > 0) healthFlags.push('ca_test_failing');
  if (caStalledOver48hCount > 0) healthFlags.push('ca_request_stalled_48h');
  if (caFailedCount > 0) healthFlags.push('ca_request_failed');
  if (pausedFailingEndpointsCount > 0) healthFlags.push('webhook_endpoint_paused');
  if (endpointsWithFailuresCount > 0) healthFlags.push('webhook_failing_consecutive');
  if (httpStatusBuckets.s429 > 0) healthFlags.push('webhook_http_429');
  if (httpStatusBuckets.s5xx > 0) healthFlags.push('webhook_http_5xx');
  if (httpStatusBuckets.s4xx > 0) healthFlags.push('webhook_http_4xx');
  if (httpStatusBuckets.otherOrNetwork > 0) healthFlags.push('webhook_network_error');
  if (stuckViewed48hCount > 0) healthFlags.push('turnaround_stuck_viewed_48h');

  return {
    kind: 'ca_webhooks_and_turnaround_health_pack',
    windowDays,
    ca: {
      liveCaEnabled,
      connections: {
        totalCount: caTotalCount,
        activeCount: caActiveCount,
        disabledCount: caDisabledCount,
        sandboxCount: caSandboxCount,
        liveProviderCount: caLiveProviderCount,
        liveCaGatedCount: caLiveCaGatedCount,
        testedWorksCount: caTestedWorksCount,
        failingTestCount: caFailingTestCount,
        untestedCount: caUntestedCount,
        byProvider,
        testStateCounts,
      },
      requests: {
        pendingCount: caPendingCount,
        stalledOver48hCount: caStalledOver48hCount,
        signedCount: caSignedCount,
        rejectedCount: caRejectedCount,
        expiredCount: caExpiredCount,
        failedCount: caFailedCount,
        maxPendingHours: caMaxPendingHours,
        truncated: caRequestsTruncated,
      },
    },
    webhooks: {
      totalEndpointsCount,
      enabledEndpointsCount,
      disabledEndpointsCount,
      pausedFailingEndpointsCount,
      endpointsWithFailuresCount,
      maxConsecutiveFailures,
      sampledDeliveriesCount,
      queuedCount,
      sentCount,
      failedCount,
      droppedCount,
      failureRatePct,
      httpStatusBuckets,
      deliveriesTruncated,
    },
    turnaround: {
      window30d: {
        windowDays: 30,
        sentCount: analytics30.overall.sentCount,
        completedCount: analytics30.overall.completedCount,
        inProgressCount: analytics30.overall.inProgressCount,
        declinedCount: analytics30.overall.declinedCount,
        expiredCount: analytics30.overall.expiredCount,
        completionRatePct: analytics30.overall.completionRatePct,
        medianTurnaroundHours: analytics30.overall.medianTurnaroundHours,
        avgTurnaroundHours: analytics30.overall.avgTurnaroundHours,
        truncated: analytics30.truncated,
      },
      window90d: {
        windowDays: 90,
        sentCount: analytics90.overall.sentCount,
        completedCount: analytics90.overall.completedCount,
        inProgressCount: analytics90.overall.inProgressCount,
        declinedCount: analytics90.overall.declinedCount,
        expiredCount: analytics90.overall.expiredCount,
        completionRatePct: analytics90.overall.completionRatePct,
        medianTurnaroundHours: analytics90.overall.medianTurnaroundHours,
        avgTurnaroundHours: analytics90.overall.avgTurnaroundHours,
        truncated: analytics90.truncated,
      },
      stuckViewed48hCount,
    },
    healthFlags,
    truncated:
      caRequestsTruncated ||
      deliveriesTruncated ||
      analytics30.truncated ||
      analytics90.truncated,
  };
}

function normalizeNonNegativeMoneyStr(raw: string | null | undefined): string {
  const dec = safeNonNegativeDecimal(raw);
  return dec ? trimDepositDecimalString(dec.toFixed()) : '0';
}

async function buildVaultSealAndScheduledSendHealthPack(
  ctx: CommandContext,
  asOf: string,
  now: Date,
): Promise<SignVyOpsVaultSealAndScheduledSendHealthPack> {
  const nowMs = now.getTime();
  const failedWindowStart = new Date(nowMs - 30 * 86_400_000);
  const d30 = addDaysIso(asOf, 30);
  const d60 = addDaysIso(asOf, 60);
  const d90 = addDaysIso(asOf, 90);

  // Never call vaultPortfolioSummary handler directly: applyVaultAccessibilitySql does not exclude
  // hr_contract or retained_org_visible = false for owners/admins. All queries below enforce explicit
  // non-confidential source_kind allowlisting and retained_org_visible IS DISTINCT FROM false in both
  // SQL and JS defense-in-depth before passing pre-filtered aggregates into buildVaultPortfolioSummary.
  const baseNonConfVaultQuery = () =>
    ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .select(['e.org_id', 'e.id', 'e.source_sha256', 'e.source_kind', 'e.retained_org_visible'])
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', '!=', 'voided')
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`);

  const activeRuleSpecs = await listActivePlaybookRuleSpecsOnTrx(ctx.trx, ctx.orgId);
  const expectedRuleCount = activeRuleSpecs.length;
  const expectedRulesJson = JSON.stringify(
    activeRuleSpecs.map((r) => ({
      rule_id: r.ruleId,
      revision: r.revision,
      title: r.title,
      severity: r.severity,
    })),
  );

  const latestFailedScheduledBase = () =>
    ctx.trx
      .selectFrom('ludy_sign.signing_event as se')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'se.org_id').onRef('e.id', '=', 'se.envelope_id'),
      )
      .distinctOn('se.envelope_id')
      .select([
        'e.source_kind',
        'e.retained_org_visible',
        'se.occurred_at',
        sql<string | null>`se.payload_json ->> 'errorCode'`.as('error_code'),
        sql<string | null>`se.payload_json ->> 'scheduledFor'`.as('scheduled_for'),
      ])
      .where('se.org_id', '=', ctx.orgId)
      .where('se.event_type', '=', 'scheduled_send_failed')
      .where('se.occurred_at', '>=', failedWindowStart)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', '=', 'draft')
      .where('e.scheduled_send_at', 'is', null)
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM ludy_sign.signing_event AS se_later
          WHERE se_later.org_id = se.org_id
            AND se_later.envelope_id = se.envelope_id
            AND se_later.event_type IN ('send_scheduled', 'send_schedule_cancelled')
            AND se_later.seq > se.seq
        )`,
      )
      .orderBy('se.envelope_id', 'asc')
      .orderBy('se.seq', 'desc');

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  const statusRes = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select([
      'e.status',
      'e.source_kind',
      'e.retained_org_visible',
      sql<string>`pg_catalog.count(*)::text`.as('count'),
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '!=', 'voided')
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .groupBy(['e.status', 'e.source_kind', 'e.retained_org_visible'])
    .execute();

  const obligationValueRes = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .innerJoin('ludy_sign.envelope_obligation as o', (join) =>
      join.onRef('o.org_id', '=', 'e.org_id').onRef('o.envelope_id', '=', 'e.id'),
    )
    .select([
      'e.status',
      'o.currency',
      'e.source_kind',
      'e.retained_org_visible',
      sql<string | null>`pg_catalog.sum(CASE WHEN o.contract_value >= 0 THEN o.contract_value ELSE 0 END)::text`.as('sum_value'),
      sql<string>`pg_catalog.count(*)::text`.as('contract_count'),
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '!=', 'voided')
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .where('o.status', '=', 'confirmed')
    .where('o.superseded_by_envelope_id', 'is', null)
    .where('o.contract_value', 'is not', null)
    .groupBy(['e.status', 'o.currency', 'e.source_kind', 'e.retained_org_visible'])
    .execute();

  const expiryRes = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .innerJoin('ludy_sign.envelope_obligation as o', (join) =>
      join.onRef('o.org_id', '=', 'e.org_id').onRef('o.envelope_id', '=', 'e.id'),
    )
    .select([
      sql<'overdue' | 'within30' | 'within60' | 'within90'>`CASE
        WHEN o.expiry_date < ${asOf}::date THEN 'overdue'
        WHEN o.expiry_date <= ${d30}::date THEN 'within30'
        WHEN o.expiry_date <= ${d60}::date THEN 'within60'
        ELSE 'within90'
      END`.as('bucket'),
      'o.currency',
      'e.source_kind',
      'e.retained_org_visible',
      sql<string | null>`pg_catalog.sum(CASE WHEN o.contract_value >= 0 THEN o.contract_value ELSE 0 END)::text`.as('sum_value'),
      sql<string>`pg_catalog.count(*)::text`.as('contract_count'),
      sql<string>`pg_catalog.count(o.contract_value)::text`.as('valued_count'),
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '=', 'completed')
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .where('o.status', '=', 'confirmed')
    .where('o.superseded_by_envelope_id', 'is', null)
    .where('o.expiry_date', 'is not', null)
    .where(sql<boolean>`o.expiry_date <= ${d90}::date`)
    .groupBy([sql`1`, 'o.currency', 'e.source_kind', 'e.retained_org_visible'])
    .execute();

  const playbookRiskRes =
    expectedRuleCount === 0
      ? {
          rows: [] as Array<{
            source_kind: string;
            retained_org_visible: boolean | null;
            open_risk_envelopes: string;
            fail_findings: string;
            warn_findings: string;
          }>,
        }
      : await sql<{
          source_kind: string;
          retained_org_visible: boolean | null;
          open_risk_envelopes: string;
          fail_findings: string;
          warn_findings: string;
        }>`
          WITH non_conf_env AS (${baseNonConfVaultQuery()}),
          expected_rules AS (
            SELECT er.rule_id, er.revision, er.title, er.severity
            FROM pg_catalog.jsonb_to_recordset(${expectedRulesJson}::jsonb)
              AS er(rule_id text, revision text, title text, severity text)
          )
          SELECT
            a.source_kind,
            a.retained_org_visible,
            pg_catalog.count(*)::text AS open_risk_envelopes,
            COALESCE(pg_catalog.sum(agg.fail_count), 0)::text AS fail_findings,
            COALESCE(pg_catalog.sum(agg.warn_count), 0)::text AS warn_findings
          FROM non_conf_env AS a
          INNER JOIN ludy_sign.playbook_check AS pc
            ON pc.org_id = a.org_id
           AND pc.envelope_id = a.id
          LEFT JOIN ludy_sign.envelope_document AS ed
            ON ed.org_id = a.org_id
           AND ed.envelope_id = a.id
           AND ed.doc_index = 1
          CROSS JOIN LATERAL (
            SELECT
              pg_catalog.count(*) FILTER (
                WHERE v.is_valid
              ) AS valid_count,
              pg_catalog.count(DISTINCT v.rule_id) FILTER (
                WHERE v.is_valid
              ) AS distinct_rule_count,
              pg_catalog.count(DISTINCT er.rule_id) FILTER (
                WHERE v.is_valid
                  AND er.rule_id IS NOT NULL
                  AND (
                    (v.rule_revision IS NOT NULL AND v.rule_revision = er.revision)
                    OR (
                      v.rule_revision IS NULL
                      AND v.rule_title = er.title
                      AND v.severity = er.severity
                    )
                  )
              ) AS matched_rule_count,
              pg_catalog.count(*) FILTER (
                WHERE v.is_valid AND v.verdict = 'fail'
              ) AS fail_count,
              pg_catalog.count(*) FILTER (
                WHERE v.is_valid AND v.verdict = 'warn'
              ) AS warn_count
            FROM pg_catalog.jsonb_array_elements(
              CASE
                WHEN pg_catalog.jsonb_typeof(pc.findings_json) = 'array' THEN pc.findings_json
                ELSE '[]'::jsonb
              END
            ) AS elem
            CROSS JOIN LATERAL (
              SELECT
                pg_catalog.jsonb_typeof(elem) = 'object'
                  AND COALESCE(elem->>'ruleId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  AND pg_catalog.length(pg_catalog.btrim(COALESCE(elem->>'ruleTitle', ''))) > 0
                  AND pg_catalog.length(pg_catalog.btrim(COALESCE(elem->>'rationale', ''))) > 0 AS is_valid,
                elem->>'ruleId' AS rule_id,
                pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(elem->>'ruleTitle', ''), '\\s+', ' ', 'g')) AS rule_title,
                CASE
                  WHEN elem->>'severity' IN ('info', 'warn', 'critical') THEN elem->>'severity'
                  ELSE 'warn'
                END AS severity,
                CASE
                  WHEN elem->>'verdict' IN ('pass', 'warn', 'fail', 'unknown') THEN elem->>'verdict'
                  ELSE 'unknown'
                END AS verdict,
                CASE
                  WHEN COALESCE(elem->>'ruleRevision', '') ~ '^[0-9a-f]{64}$' THEN elem->>'ruleRevision'
                  ELSE NULL
                END AS rule_revision
            ) AS v
            LEFT JOIN expected_rules AS er
              ON er.rule_id = v.rule_id
          ) AS agg
          WHERE pc.source_sha256 = COALESCE(ed.source_sha256, a.source_sha256)
            AND agg.valid_count = ${expectedRuleCount}
            AND agg.distinct_rule_count = ${expectedRuleCount}
            AND agg.matched_rule_count = ${expectedRuleCount}
            AND (agg.fail_count > 0 OR agg.warn_count > 0)
          GROUP BY a.source_kind, a.retained_org_visible
        `.execute(ctx.trx);

  const kycRes = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .innerJoin('ludy_sign.kyc_check as kc', (join) =>
      join.onRef('kc.org_id', '=', 'e.org_id').onRef('kc.envelope_id', '=', 'e.id'),
    )
    .innerJoin('ludy_sign.field as f', (join) =>
      join
        .onRef('f.org_id', '=', 'kc.org_id')
        .onRef('f.id', '=', 'kc.field_id')
        .onRef('f.attachment_file_id', '=', 'kc.file_id'),
    )
    .select([
      'kc.status',
      'e.source_kind',
      'e.retained_org_visible',
      sql<string>`pg_catalog.count(*)::text`.as('count'),
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '!=', 'voided')
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .where(sql<boolean>`ludy_sign.can_read_sign_file(kc.file_id)`)
    .groupBy(['kc.status', 'e.source_kind', 'e.retained_org_visible'])
    .execute();

  // Select strictly non-secret BYO seal status columns: never read cert serials, subjects, issuers,
  // labels, CSC URLs, credential IDs, hints, or ciphertext into JS memory.
  const sealConfigRow = await ctx.trx
    .selectFrom('ludy_sign.org_seal_config')
    .select(['mode', 'enabled', 'cert_valid_until'])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(org_id, 'sign')`)
    .executeTakeFirst();

  // Zero envelope IDs, titles, scheduled_by user IDs, or signer emails are selected.
  const scheduledSendRows = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select(['e.scheduled_send_at', 'e.source_kind', 'e.retained_org_visible'])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '=', 'draft')
    .where('e.scheduled_send_at', 'is not', null)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('e.scheduled_send_at', 'asc')
    .limit(SCHEDULED_SEND_SCAN_LIMIT + 1)
    .execute();

  // Also count recent (30d) scheduled_send_failed events on still-draft unscheduled envelopes so
  // missed/refused sends cleared by the worker sweep (scheduled_send_fail) remain visible.
  const scheduledFailedRows = await ctx.trx
    .with('latest_failed', latestFailedScheduledBase)
    .selectFrom('latest_failed')
    .selectAll()
    .orderBy('occurred_at', 'asc')
    .limit(SCHEDULED_SEND_SCAN_LIMIT + 1)
    .execute();

  const safeStatusRows = statusRes
    .filter((row) => !isConfidentialEnvelopeRow(row))
    .map((row) => ({ status: row.status, count: row.count }));
  const safeObligationValueRows = obligationValueRes
    .filter((row) => !isConfidentialEnvelopeRow(row))
    .map((row) => ({
      status: row.status,
      currency: normalizeCurrencyCode(row.currency),
      sumValue: safeNonNegativeDecimal(row.sum_value)?.toFixed() ?? null,
      contractCount: row.contract_count,
    }));
  const safeExpiryRows = expiryRes
    .filter((row) => !isConfidentialEnvelopeRow(row))
    .map((row) => ({
      bucket: row.bucket,
      currency: row.currency ? normalizeCurrencyCode(row.currency) : null,
      sumValue: safeNonNegativeDecimal(row.sum_value)?.toFixed() ?? null,
      contractCount: row.contract_count,
      valuedCount: row.valued_count,
    }));

  let openRiskEnvelopes = 0;
  let failFindings = 0;
  let warnFindings = 0;
  for (const row of playbookRiskRes.rows) {
    if (isConfidentialEnvelopeRow(row)) continue;
    openRiskEnvelopes += Number(row.open_risk_envelopes) || 0;
    failFindings += Number(row.fail_findings) || 0;
    warnFindings += Number(row.warn_findings) || 0;
  }

  const safeKycStatusRows = kycRes
    .filter((row) => !isConfidentialEnvelopeRow(row))
    .map((row) => ({ status: row.status, count: row.count }));

  const vaultRaw = buildVaultPortfolioSummary({
    asOfDate: asOf,
    statusRows: safeStatusRows,
    obligationValueRows: safeObligationValueRows,
    expiryRows: safeExpiryRows,
    playbookRisks: {
      openRiskEnvelopes,
      failFindings,
      warnFindings,
    },
    kycStatusRows: safeKycStatusRows,
  });

  let vaultTruncated = vaultRaw.currencyTotals.length > CURRENCY_TOTALS_MAX;
  const clampBucket = (bucket: (typeof vaultRaw.expiring)['overdueExpired']) => {
    if (bucket.valuesByCurrency.length > CURRENCY_TOTALS_MAX) {
      vaultTruncated = true;
    }
    return {
      count: bucket.count,
      valuesByCurrency: bucket.valuesByCurrency.slice(0, CURRENCY_TOTALS_MAX).map((v) => ({
        currency: normalizeCurrencyCode(v.currency),
        amount: normalizeNonNegativeMoneyStr(v.amount),
        contractCount: v.contractCount,
      })),
    };
  };

  const vault = {
    asOfDate: vaultRaw.asOfDate,
    totalEnvelopes: vaultRaw.totalEnvelopes,
    statusCounts: vaultRaw.statusCounts,
    currencyTotals: vaultRaw.currencyTotals.slice(0, CURRENCY_TOTALS_MAX).map((v) => ({
      currency: normalizeCurrencyCode(v.currency),
      totalValue: normalizeNonNegativeMoneyStr(v.totalValue),
      activeValue: normalizeNonNegativeMoneyStr(v.activeValue),
      completedValue: normalizeNonNegativeMoneyStr(v.completedValue),
      totalCount: v.totalCount,
      activeCount: v.activeCount,
      completedCount: v.completedCount,
    })),
    expiring: {
      overdueExpired: clampBucket(vaultRaw.expiring.overdueExpired),
      within30Days: clampBucket(vaultRaw.expiring.within30Days),
      within60Days: clampBucket(vaultRaw.expiring.within60Days),
      within90Days: clampBucket(vaultRaw.expiring.within90Days),
    },
    risks: vaultRaw.risks,
    truncated: vaultTruncated,
  };

  const sealMode: SignSealMode =
    sealConfigRow && (SIGN_SEAL_MODES as readonly string[]).includes(sealConfigRow.mode)
      ? (sealConfigRow.mode as SignSealMode)
      : 'self_signed';
  const sealEnabled = sealConfigRow?.enabled === true;
  const expiryInfo = classifySealCertExpiry(sealConfigRow?.cert_valid_until ?? null, now);
  const seal = {
    mode: sealMode,
    enabled: sealEnabled,
    expiryStatus: expiryInfo.expiryStatus,
    daysUntilExpiry:
      expiryInfo.daysUntilExpiry !== null ? Math.max(0, expiryInfo.daysUntilExpiry) : null,
  };

  const scheduledTruncated =
    scheduledSendRows.length > SCHEDULED_SEND_SCAN_LIMIT ||
    scheduledFailedRows.length > SCHEDULED_SEND_SCAN_LIMIT;
  let totalScheduledCount = 0;
  let dueNowCount = 0;
  let missedCount = 0;
  let failedOtherCount = 0;
  let upcomingCount = 0;
  let oldestMissedHours: number | null = null;
  const ageBuckets = {
    missed: 0,
    dueNow: 0,
    d0_7: 0,
    d8_14: 0,
    d15_30: 0,
    d31_plus: 0,
  };

  for (const row of scheduledSendRows.slice(0, SCHEDULED_SEND_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row) || row.scheduled_send_at === null) continue;
    const scheduledAt = new Date(row.scheduled_send_at);
    if (Number.isNaN(scheduledAt.getTime())) continue;
    totalScheduledCount += 1;
    if (isScheduleMissed(scheduledAt, now)) {
      missedCount += 1;
      ageBuckets.missed += 1;
      const ageHours = ageHoursSince(scheduledAt, nowMs);
      if (oldestMissedHours === null || ageHours > oldestMissedHours) {
        oldestMissedHours = ageHours;
      }
    } else if (scheduledAt.getTime() <= nowMs) {
      dueNowCount += 1;
      ageBuckets.dueNow += 1;
    } else {
      upcomingCount += 1;
      const daysAhead = Math.floor((scheduledAt.getTime() - nowMs) / 86_400_000);
      if (daysAhead < 7) ageBuckets.d0_7 += 1;
      else if (daysAhead < 14) ageBuckets.d8_14 += 1;
      else if (daysAhead < 30) ageBuckets.d15_30 += 1;
      else ageBuckets.d31_plus += 1;
    }
  }

  for (const row of scheduledFailedRows.slice(0, SCHEDULED_SEND_SCAN_LIMIT)) {
    if (isConfidentialEnvelopeRow(row)) continue;
    if (row.error_code === 'SIGN_SCHEDULE_MISSED') {
      totalScheduledCount += 1;
      missedCount += 1;
      ageBuckets.missed += 1;
      const parsedFor = row.scheduled_for ? new Date(row.scheduled_for) : null;
      const refDate = parsedFor && !Number.isNaN(parsedFor.getTime()) ? parsedFor : row.occurred_at;
      const ageHours = ageHoursSince(refDate, nowMs);
      if (oldestMissedHours === null || ageHours > oldestMissedHours) {
        oldestMissedHours = ageHours;
      }
    } else {
      failedOtherCount += 1;
    }
  }

  const healthFlags: SignVyOpsVaultSealHealthFlag[] = [];
  if (vault.expiring.overdueExpired.count > 0) healthFlags.push('vault_expiring_overdue');
  if (vault.expiring.within30Days.count > 0) healthFlags.push('vault_expiring_30d');
  if (vault.risks.playbookOpenRiskEnvelopes > 0) healthFlags.push('vault_playbook_risks');
  if (vault.risks.kycMismatchCount > 0) healthFlags.push('vault_kyc_mismatch');
  if (vault.risks.kycNeedsReviewCount > 0) healthFlags.push('vault_kyc_needs_review');
  if (seal.enabled && seal.mode !== 'self_signed') {
    if (seal.expiryStatus === 'expired') healthFlags.push('seal_cert_expired');
    else if (seal.expiryStatus === 'expiring_soon') healthFlags.push('seal_cert_expiring_soon');
  } else {
    healthFlags.push('seal_byo_disabled_self_signed');
  }
  if (missedCount > 0) healthFlags.push('scheduled_send_missed');
  if (failedOtherCount > 0) healthFlags.push('scheduled_send_failed');
  if (dueNowCount > 0) healthFlags.push('scheduled_send_due_now');

  return {
    kind: 'vault_seal_and_scheduled_send_health_pack',
    vault,
    seal,
    scheduledSend: {
      totalScheduledCount,
      dueNowCount,
      missedCount,
      failedOtherCount,
      upcomingCount,
      oldestMissedHours,
      ageBuckets,
      truncated: scheduledTruncated,
    },
    healthFlags,
    truncated: vault.truncated || scheduledTruncated,
  };
}

function formatVnd4NonNeg(dec: DecimalInstance): string {
  const safe = dec.isFinite() && !dec.isNegative() ? dec : money('0');
  return safe.toDecimalPlaces(4).toFixed(4);
}

function parseFiniteTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : null;
}

async function buildApiKeysTemplatesAndMessagingHealthPack(
  ctx: CommandContext,
  now: Date,
): Promise<SignVyOpsApiKeysTemplatesAndMessagingHealthPack> {
  const nowMs = now.getTime();
  const d30Ms = nowMs + 30 * 86_400_000;
  const staleCutoffMs = nowMs - 90 * 86_400_000;
  const monthKey = signMessagingMonthKey(now);

  // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
  // 1. Project strictly non-identifying scalars from ludy_sign.api_key_list() in SQL so key IDs,
  //    names, prefixes, hashes, and creator UUIDs never enter JS memory.
  const apiKeyRowsResult = await sql<{
    has_draft_scope: boolean | null;
    has_send_scope: boolean | null;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
    created_at: string | null;
  }>`
    SELECT
      CASE
        WHEN pg_catalog.jsonb_typeof(k -> 'scopes') = 'array'
          THEN (k -> 'scopes') ? 'sign:draft'
        ELSE false
      END AS has_draft_scope,
      CASE
        WHEN pg_catalog.jsonb_typeof(k -> 'scopes') = 'array'
          THEN (k -> 'scopes') ? 'sign:send'
        ELSE false
      END AS has_send_scope,
      (k ->> 'expiresAt') AS expires_at,
      (k ->> 'revokedAt') AS revoked_at,
      (k ->> 'lastUsedAt') AS last_used_at,
      (k ->> 'createdAt') AS created_at
    FROM pg_catalog.jsonb_array_elements(
      COALESCE(ludy_sign.api_key_list(), '[]'::jsonb)
    ) AS k
  `.execute(ctx.trx);

  // 2. Aggregate template status/inspect counts and direct-link readiness in SQL.
  //    Zero titles, links, file IDs, or template UUIDs leave Postgres.
  const templateAggResult = await sql<{
    active_count: number;
    draft_count: number;
    archived_count: number;
    pending_inspect_count: number;
    failed_inspect_count: number;
    direct_link_enabled_count: number;
  }>`
    SELECT
      pg_catalog.count(*) FILTER (WHERE t.status = 'active')::int AS active_count,
      pg_catalog.count(*) FILTER (WHERE t.status = 'draft')::int AS draft_count,
      pg_catalog.count(*) FILTER (WHERE t.status = 'archived')::int AS archived_count,
      pg_catalog.count(*) FILTER (
        WHERE t.status IN ('draft', 'active') AND t.inspect_status = 'pending'
      )::int AS pending_inspect_count,
      pg_catalog.count(*) FILTER (
        WHERE t.status IN ('draft', 'active') AND t.inspect_status = 'failed'
      )::int AS failed_inspect_count,
      pg_catalog.count(*) FILTER (
        WHERE CASE
          WHEN t.status = 'active' THEN ludy_sign.template_direct_link_enabled(t.id)
          ELSE false
        END
      )::int AS direct_link_enabled_count
    FROM ludy_sign.template AS t
    WHERE t.org_id = ${ctx.orgId}::uuid
      AND ludy_kernel.org_app_on(t.org_id, 'sign')
  `.execute(ctx.trx);

  // 3. Aggregate external template catalog source counts in SQL.
  //    Zero names, base URLs, credential hints, key IDs, or ciphertexts are selected.
  const catalogAggResult = await sql<{
    total_count: number;
    enabled_count: number;
    disabled_count: number;
    missing_credential_count: number;
  }>`
    SELECT
      pg_catalog.count(*)::int AS total_count,
      pg_catalog.count(*) FILTER (WHERE s.enabled = true)::int AS enabled_count,
      pg_catalog.count(*) FILTER (WHERE s.enabled = false)::int AS disabled_count,
      pg_catalog.count(*) FILTER (
        WHERE s.enabled = true
          AND (s.credential_key_id IS NULL OR s.credential_ciphertext IS NULL)
      )::int AS missing_credential_count
    FROM ludy_sign.template_catalog_source AS s
    WHERE s.org_id = ${ctx.orgId}::uuid
      AND ludy_kernel.org_app_on(s.org_id, 'sign')
  `.execute(ctx.trx);

  // 4. Select strictly non-secret messaging settings scalars (no webhook URL, templates, hints, or ciphertext).
  const msgSettingsRow = await ctx.trx
    .selectFrom('ludy_sign.messaging_settings')
    .select(['zns_enabled', 'sms_enabled', 'zns_monthly_cap_vnd', 'sms_monthly_cap'])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(org_id, 'sign')`)
    .executeTakeFirst();

  // 5. Aggregate messaging deliveries strictly joined to non-confidential envelopes
  //    (hr_contract, meeting_minutes, and retained_org_visible = false excluded in SQL and JS;
  //    normal non-confidential envelopes have retained_org_visible IS NULL).
  //    Zero phone numbers, provider_msg_id, error_code, envelope IDs, or signer IDs are selected.
  const msgDeliveryRows = await ctx.trx
    .selectFrom('ludy_sign.messaging_delivery as md')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'md.org_id').onRef('e.id', '=', 'md.envelope_id'),
    )
    .select([
      'md.channel',
      'md.status',
      'e.source_kind',
      'e.retained_org_visible',
      sql<string>`pg_catalog.count(*)::text`.as('cnt'),
      sql<string>`COALESCE(pg_catalog.sum(CASE WHEN md.cost_vnd >= 0 THEN md.cost_vnd ELSE 0 END), 0)::text`.as('cost_sum'),
    ])
    .where('md.org_id', '=', ctx.orgId)
    .where('md.month_key', '=', monthKey)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .groupBy(['md.channel', 'md.status', 'e.source_kind', 'e.retained_org_visible'])
    .execute();

  let activeCount = 0;
  let expiringWithin30dCount = 0;
  let expiredNotRevokedCount = 0;
  let staleUnused90dCount = 0;
  let revokedCount = 0;
  let draftScopeEnabledCount = 0;
  let sendScopeEnabledCount = 0;

  for (const row of apiKeyRowsResult.rows) {
    if (row.revoked_at !== null) {
      revokedCount += 1;
      continue;
    }
    const expiresMs = parseFiniteTimestampMs(row.expires_at);
    if (expiresMs !== null && expiresMs <= nowMs) {
      expiredNotRevokedCount += 1;
      continue;
    }
    activeCount += 1;
    if (expiresMs !== null && expiresMs <= d30Ms) {
      expiringWithin30dCount += 1;
    }
    const refMs =
      parseFiniteTimestampMs(row.last_used_at) ?? parseFiniteTimestampMs(row.created_at);
    if (refMs !== null && refMs <= staleCutoffMs) {
      staleUnused90dCount += 1;
    }
    if (row.has_draft_scope === true) {
      draftScopeEnabledCount += 1;
    }
    if (row.has_send_scope === true) {
      sendScopeEnabledCount += 1;
    }
  }

  const tmpl = templateAggResult.rows[0];
  const templates = {
    activeCount: Number(tmpl?.active_count ?? 0),
    draftCount: Number(tmpl?.draft_count ?? 0),
    archivedCount: Number(tmpl?.archived_count ?? 0),
    pendingInspectCount: Number(tmpl?.pending_inspect_count ?? 0),
    failedInspectCount: Number(tmpl?.failed_inspect_count ?? 0),
    directLinkEnabledCount: Number(tmpl?.direct_link_enabled_count ?? 0),
  };

  const cat = catalogAggResult.rows[0];
  const templateCatalog = {
    totalCount: Number(cat?.total_count ?? 0),
    enabledCount: Number(cat?.enabled_count ?? 0),
    disabledCount: Number(cat?.disabled_count ?? 0),
    missingCredentialCount: Number(cat?.missing_credential_count ?? 0),
  };

  const makeChannelAcc = () => ({
    totalCount: 0,
    statusCounts: {
      queued: 0,
      claimed: 0,
      sent: 0,
      failed: 0,
      unknown: 0,
    },
    totalCost: money('0'),
    spentCost: money('0'),
  });
  const znsAcc = makeChannelAcc();
  const smsAcc = makeChannelAcc();

  for (const row of msgDeliveryRows) {
    if (isConfidentialEnvelopeRow(row)) continue;
    const acc = row.channel === 'zns' ? znsAcc : row.channel === 'sms' ? smsAcc : null;
    if (!acc) continue;
    const cnt = Number(row.cnt ?? 0);
    if (!Number.isFinite(cnt) || cnt < 0) continue;
    const status = row.status;
    if (
      status !== 'queued' &&
      status !== 'claimed' &&
      status !== 'sent' &&
      status !== 'failed' &&
      status !== 'unknown'
    ) {
      continue;
    }
    const costDec = safeNonNegativeDecimal(row.cost_sum) ?? money('0');
    acc.totalCount += cnt;
    acc.statusCounts[status] += cnt;
    acc.totalCost = acc.totalCost.plus(costDec);
    if (status === 'queued' || status === 'claimed' || status === 'sent' || status === 'unknown') {
      acc.spentCost = acc.spentCost.plus(costDec);
    }
  }

  const znsEnabled = msgSettingsRow?.zns_enabled === true;
  const smsEnabled = msgSettingsRow?.sms_enabled === true;
  const znsMonthlyCapVnd = formatVnd4NonNeg(
    safeNonNegativeDecimal(msgSettingsRow?.zns_monthly_cap_vnd) ?? money('0'),
  );
  const smsMonthlyCap = Math.max(0, Math.floor(Number(msgSettingsRow?.sms_monthly_cap ?? 0) || 0));
  const totalDeliveriesCount = znsAcc.totalCount + smsAcc.totalCount;
  const totalCostVnd = formatVnd4NonNeg(znsAcc.totalCost.plus(smsAcc.totalCost));
  const spentCostVnd = formatVnd4NonNeg(znsAcc.spentCost.plus(smsAcc.spentCost));

  const apiKeys = {
    activeCount,
    expiringWithin30dCount,
    expiredNotRevokedCount,
    staleUnused90dCount,
    revokedCount,
    draftScopeEnabledCount,
    sendScopeEnabledCount,
  };

  // Note: templateCatalog.missingCredentialCount is strictly informational because keyless public
  // catalogs are supported (optional Bearer key), so it does not emit a warning flag or draft task.
  const healthFlags: SignVyOpsApiKeysTemplatesMessagingHealthFlag[] = [];
  if (apiKeys.expiredNotRevokedCount > 0) healthFlags.push('api_key_expired_not_revoked');
  if (apiKeys.expiringWithin30dCount > 0) healthFlags.push('api_key_expiring_30d');
  if (apiKeys.staleUnused90dCount > 0) healthFlags.push('api_key_stale_unused_90d');
  if (templates.failedInspectCount > 0) healthFlags.push('template_failed_inspect');
  if (templates.pendingInspectCount > 0) healthFlags.push('template_pending_inspect');
  if (znsEnabled) healthFlags.push('messaging_zns_enabled');
  if (smsEnabled) healthFlags.push('messaging_sms_enabled');
  if (znsAcc.statusCounts.failed + smsAcc.statusCounts.failed > 0) {
    healthFlags.push('messaging_delivery_failed');
  }
  if (znsAcc.statusCounts.unknown + smsAcc.statusCounts.unknown > 0) {
    healthFlags.push('messaging_delivery_unknown');
  }

  return {
    kind: 'api_keys_templates_and_messaging_health_pack',
    apiKeys,
    templates,
    templateCatalog,
    messaging: {
      monthKey,
      znsEnabled,
      smsEnabled,
      znsMonthlyCapVnd,
      smsMonthlyCap,
      totalDeliveriesCount,
      totalCostVnd,
      spentCostVnd,
      zns: {
        totalCount: znsAcc.totalCount,
        statusCounts: znsAcc.statusCounts,
        totalCostVnd: formatVnd4NonNeg(znsAcc.totalCost),
        spentCostVnd: formatVnd4NonNeg(znsAcc.spentCost),
      },
      sms: {
        totalCount: smsAcc.totalCount,
        statusCounts: smsAcc.statusCounts,
        totalCostVnd: formatVnd4NonNeg(smsAcc.totalCost),
        spentCostVnd: formatVnd4NonNeg(smsAcc.spentCost),
      },
    },
    healthFlags,
    truncated: false,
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
    case 'dossier_readiness_and_playbook_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      if (pack.playbook.envelopesWithRiskFindingsCount > 0) {
        tasks.push({
          key: 'sign.playbook_risk_review',
          titleVi: `Rà soát ${pack.playbook.envelopesWithRiskFindingsCount} hồ sơ có cảnh báo Playbook (${pack.playbook.riskFindingCounts.critical} nghiêm trọng, ${pack.playbook.riskFindingCounts.warn} cảnh báo)`,
          titleEn: `Review ${pack.playbook.envelopesWithRiskFindingsCount} envelope(s) with Playbook risk findings (${pack.playbook.riskFindingCounts.critical} critical, ${pack.playbook.riskFindingCounts.warn} warn)`,
          priority: pack.playbook.riskFindingCounts.critical > 0 ? 'high' : 'medium',
          count: pack.playbook.envelopesWithRiskFindingsCount,
        });
      }
      const dossierGapCount = pack.dossier.attentionCount + pack.dossier.incompleteCount;
      if (dossierGapCount > 0) {
        tasks.push({
          key: 'sign.dossier_readiness_review',
          titleVi: `Bổ sung bộ chứng từ kiểm toán thuế (${dossierGapCount} hồ sơ chưa đủ trong ${pack.windowDays} ngày)`,
          titleEn: `Complete tax audit dossier evidence (${dossierGapCount} incomplete envelope(s) in ${pack.windowDays}d)`,
          priority:
            pack.dossier.attentionCount > 0 ||
            pack.dossier.issueCounts.formulaValueMismatch > 0 ||
            pack.dossier.issueCounts.kycMismatch > 0
              ? 'high'
              : 'medium',
          count: dossierGapCount,
        });
      }
      return tasks;
    }
    case 'approvals_redlines_and_kyc_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      const approvalBlockerCount =
        pack.approvals.stalledOver48hEnvelopesCount + pack.approvals.changesRequestedEnvelopesCount;
      if (approvalBlockerCount > 0) {
        tasks.push({
          key: 'sign.approvals_review',
          titleVi: `Xử lý ${approvalBlockerCount} hồ sơ phê duyệt nội bộ kẹt hoặc cần chỉnh sửa`,
          titleEn: `Review ${approvalBlockerCount} stalled or changes-requested internal approval(s)`,
          priority:
            pack.approvals.changesRequestedEnvelopesCount > 0 ||
            pack.approvals.stalledOver72hEnvelopesCount > 0
              ? 'high'
              : 'medium',
          count: approvalBlockerCount,
        });
      }
      if (pack.redlines.envelopesWithOpenRedlinesCount > 0) {
        tasks.push({
          key: 'sign.redlines_review',
          titleVi: `Giải quyết ${pack.redlines.openRequestsCount} yêu cầu sửa điều khoản đang mở (${pack.redlines.envelopesWithOpenRedlinesCount} hồ sơ)`,
          titleEn: `Resolve ${pack.redlines.openRequestsCount} open clause redline(s) across ${pack.redlines.envelopesWithOpenRedlinesCount} envelope(s)`,
          priority:
            pack.redlines.oldestOpenHours !== null &&
            pack.redlines.oldestOpenHours >= SIGN_STUCK_VIEWED_HOURS
              ? 'high'
              : 'medium',
          count: pack.redlines.openRequestsCount,
        });
      }
      const kycOpenCount =
        pack.kyc.mismatchChecksCount + pack.kyc.needsReviewChecksCount + pack.kyc.pendingChecksCount;
      if (kycOpenCount > 0) {
        tasks.push({
          key: 'sign.kyc_checks_review',
          titleVi: `Đối soát ${kycOpenCount} kiểm tra KYC (${pack.kyc.mismatchChecksCount} lệch, ${pack.kyc.needsReviewChecksCount} cần xem, ${pack.kyc.pendingChecksCount} chờ)`,
          titleEn: `Review ${kycOpenCount} KYC check(s) (${pack.kyc.mismatchChecksCount} mismatch, ${pack.kyc.needsReviewChecksCount} needs review, ${pack.kyc.pendingChecksCount} pending)`,
          priority: pack.kyc.mismatchChecksCount > 0 ? 'high' : 'medium',
          count: kycOpenCount,
        });
      }
      return tasks;
    }
    case 'ca_webhooks_and_turnaround_health_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      const caIssueCount =
        pack.ca.connections.failingTestCount +
        pack.ca.requests.stalledOver48hCount +
        pack.ca.requests.failedCount;
      if (caIssueCount > 0) {
        tasks.push({
          key: 'sign.ca_health_review',
          titleVi: `Kiểm tra sức khỏe CA (${pack.ca.connections.failingTestCount} kết nối lỗi test, ${pack.ca.requests.stalledOver48hCount} yêu cầu kẹt >48h, ${pack.ca.requests.failedCount} lỗi)`,
          titleEn: `Review CA health (${pack.ca.connections.failingTestCount} failing connection test(s), ${pack.ca.requests.stalledOver48hCount} stalled >48h, ${pack.ca.requests.failedCount} failed)`,
          priority: 'high',
          count: caIssueCount,
        });
      }
      const whIssueCount =
        pack.webhooks.pausedFailingEndpointsCount +
        pack.webhooks.failedCount +
        (pack.webhooks.pausedFailingEndpointsCount === 0 && pack.webhooks.failedCount === 0
          ? pack.webhooks.endpointsWithFailuresCount
          : 0);
      if (whIssueCount > 0) {
        const onlyConsecutiveFailures =
          pack.webhooks.pausedFailingEndpointsCount === 0 && pack.webhooks.failedCount === 0;
        tasks.push({
          key: 'sign.webhook_failures_review',
          titleVi: onlyConsecutiveFailures
            ? `Rà soát lỗi webhook (${pack.webhooks.endpointsWithFailuresCount} endpoint có lỗi liên tiếp)`
            : `Rà soát lỗi webhook (${pack.webhooks.pausedFailingEndpointsCount} endpoint tạm dừng, ${pack.webhooks.failedCount} lượt giao lỗi trong 30 ngày)`,
          titleEn: onlyConsecutiveFailures
            ? `Review webhook failures (${pack.webhooks.endpointsWithFailuresCount} endpoint(s) with consecutive failures)`
            : `Review webhook failures (${pack.webhooks.pausedFailingEndpointsCount} paused endpoint(s), ${pack.webhooks.failedCount} failed deliveries in 30d)`,
          priority:
            pack.webhooks.pausedFailingEndpointsCount > 0 || pack.webhooks.httpStatusBuckets.s5xx > 0
              ? 'high'
              : 'medium',
          count: whIssueCount,
        });
      }
      if (pack.turnaround.stuckViewed48hCount > 0) {
        tasks.push({
          key: 'sign.turnaround_bottleneck_review',
          titleVi: `Rà soát ${pack.turnaround.stuckViewed48hCount} hồ sơ đã xem chưa ký quá 48 giờ`,
          titleEn: `Review ${pack.turnaround.stuckViewed48hCount} envelope(s) viewed over 48h without signing`,
          priority: 'medium',
          count: pack.turnaround.stuckViewed48hCount,
        });
      }
      return tasks;
    }
    case 'vault_seal_and_scheduled_send_health_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      if (
        pack.seal.enabled &&
        pack.seal.mode !== 'self_signed' &&
        (pack.seal.expiryStatus === 'expired' || pack.seal.expiryStatus === 'expiring_soon')
      ) {
        tasks.push({
          key: 'sign.seal_cert_renewal_review',
          titleVi:
            pack.seal.expiryStatus === 'expired'
              ? 'Chứng thư niêm phong PDF BYO đã hết hạn, cần gia hạn'
              : `Chứng thư niêm phong PDF BYO sắp hết hạn (${pack.seal.daysUntilExpiry ?? 0} ngày)`,
          titleEn:
            pack.seal.expiryStatus === 'expired'
              ? 'BYO PDF sealing certificate has expired; renewal required'
              : `BYO PDF sealing certificate expires in ${pack.seal.daysUntilExpiry ?? 0} day(s)`,
          priority: pack.seal.expiryStatus === 'expired' ? 'high' : 'medium',
          count: 1,
        });
      }
      const scheduledIssueCount =
        pack.scheduledSend.missedCount + pack.scheduledSend.failedOtherCount;
      if (scheduledIssueCount > 0) {
        tasks.push({
          key: 'sign.scheduled_send_missed_review',
          titleVi: `Kiểm tra ${scheduledIssueCount} lịch gửi bị bỏ lỡ hoặc lỗi (${pack.scheduledSend.missedCount} lỡ, ${pack.scheduledSend.failedOtherCount} lỗi khác)`,
          titleEn: `Review ${scheduledIssueCount} missed or failed scheduled-send draft(s) (${pack.scheduledSend.missedCount} missed, ${pack.scheduledSend.failedOtherCount} other failed)`,
          priority: 'high',
          count: scheduledIssueCount,
        });
      }
      const vaultRiskCount =
        pack.vault.expiring.overdueExpired.count +
        pack.vault.risks.playbookOpenRiskEnvelopes +
        pack.vault.risks.kycMismatchCount;
      if (vaultRiskCount > 0) {
        tasks.push({
          key: 'sign.vault_risk_review',
          titleVi: `Rà soát kho hợp đồng (${pack.vault.expiring.overdueExpired.count} quá hạn, ${pack.vault.risks.playbookOpenRiskEnvelopes} rủi ro Playbook, ${pack.vault.risks.kycMismatchCount} KYC lệch)`,
          titleEn: `Review Vault risks (${pack.vault.expiring.overdueExpired.count} overdue, ${pack.vault.risks.playbookOpenRiskEnvelopes} Playbook risk(s), ${pack.vault.risks.kycMismatchCount} KYC mismatch(es))`,
          priority:
            pack.vault.expiring.overdueExpired.count > 0 || pack.vault.risks.kycMismatchCount > 0
              ? 'high'
              : 'medium',
          count: vaultRiskCount,
        });
      }
      return tasks;
    }
    case 'api_keys_templates_and_messaging_health_pack': {
      const tasks: SignVyOpsDraftTaskSpec[] = [];
      const keyIssueCount =
        pack.apiKeys.expiredNotRevokedCount +
        pack.apiKeys.expiringWithin30dCount +
        pack.apiKeys.staleUnused90dCount;
      if (keyIssueCount > 0) {
        tasks.push({
          key: 'sign.api_keys_hygiene_review',
          titleVi: `Rà soát khóa API eSign (${pack.apiKeys.expiredNotRevokedCount} hết hạn chưa thu hồi, ${pack.apiKeys.expiringWithin30dCount} sắp hết hạn 30n, ${pack.apiKeys.staleUnused90dCount} bỏ không >90n)`,
          titleEn: `Review eSign API key hygiene (${pack.apiKeys.expiredNotRevokedCount} expired not revoked, ${pack.apiKeys.expiringWithin30dCount} expiring <=30d, ${pack.apiKeys.staleUnused90dCount} unused >90d)`,
          priority: pack.apiKeys.expiredNotRevokedCount > 0 ? 'high' : 'medium',
          count: keyIssueCount,
        });
      }
      const tmplIssueCount =
        pack.templates.failedInspectCount + pack.templates.pendingInspectCount;
      if (tmplIssueCount > 0) {
        tasks.push({
          key: 'sign.templates_catalog_review',
          titleVi: `Kiểm tra mẫu PDF (${pack.templates.failedInspectCount} lỗi kiểm tra, ${pack.templates.pendingInspectCount} chờ kiểm tra)`,
          titleEn: `Review PDF templates (${pack.templates.failedInspectCount} failed inspect, ${pack.templates.pendingInspectCount} pending inspect)`,
          priority: pack.templates.failedInspectCount > 0 ? 'high' : 'medium',
          count: tmplIssueCount,
        });
      }
      const failedMsgCount = pack.messaging.zns.statusCounts.failed + pack.messaging.sms.statusCounts.failed;
      const unknownMsgCount = pack.messaging.zns.statusCounts.unknown + pack.messaging.sms.statusCounts.unknown;
      const msgIssueCount = failedMsgCount + unknownMsgCount;
      if (msgIssueCount > 0) {
        tasks.push({
          key: 'sign.messaging_delivery_review',
          titleVi: `Kiểm tra giao nhận ZNS/SMS tháng ${pack.messaging.monthKey} (${failedMsgCount} lỗi, ${unknownMsgCount} chưa rõ)`,
          titleEn: `Review ZNS/SMS deliveries for ${pack.messaging.monthKey} (${failedMsgCount} failed, ${unknownMsgCount} unknown)`,
          priority: unknownMsgCount > 0 ? 'high' : 'medium',
          count: msgIssueCount,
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
    case 'dossier_readiness_and_playbook_pack': {
      const m = pack.dossier.missingPieceCounts;
      const r = pack.playbook.riskFindingCounts;
      return {
        summaryVi: `Hồ sơ kiểm toán & Playbook (${pack.windowDays} ngày): ${pack.dossier.taxMatrixCompleteCount}/${pack.dossier.taxMatrixApplicableCount} đủ 4 chứng từ (thiếu HĐ ${m.contract}, nghiệm thu ${m.acceptance}, hóa đơn ${m.invoice} [cần đối chiếu thủ công], UNC/CK ${m.bankProof}); Playbook ${pack.playbook.checkedFreshEnvelopesCount} hồ sơ còn hiệu lực, ${pack.playbook.envelopesWithRiskFindingsCount} hồ sơ có rủi ro (${r.critical} nghiêm trọng, ${r.warn} cảnh báo, ${r.info} thông tin).`,
        summaryEn: `Audit dossier & Playbook (${pack.windowDays}d): ${pack.dossier.taxMatrixCompleteCount}/${pack.dossier.taxMatrixApplicableCount} complete 4-piece dossiers (missing contract ${m.contract}, acceptance ${m.acceptance}, invoice ${m.invoice} [manual verification required], bank proof ${m.bankProof}); Playbook ${pack.playbook.checkedFreshEnvelopesCount} fresh-checked, ${pack.playbook.envelopesWithRiskFindingsCount} with risks (${r.critical} critical, ${r.warn} warn, ${r.info} info).`,
      };
    }
    case 'approvals_redlines_and_kyc_pack': {
      const a = pack.approvals;
      const r = pack.redlines;
      const k = pack.kyc;
      return {
        summaryVi: `Duyệt nội bộ, sửa điều khoản & KYC (${pack.windowDays} ngày): ${a.pendingEnvelopesCount} hồ sơ chờ duyệt (${a.stalledOver48hEnvelopesCount} kẹt >48h, ${a.changesRequestedEnvelopesCount} cần sửa); ${r.openRequestsCount} yêu cầu sửa điều khoản đang mở (${r.envelopesWithOpenRedlinesCount} hồ sơ); KYC ${k.mismatchChecksCount} lệch, ${k.needsReviewChecksCount} cần xem, ${k.pendingChecksCount} chờ.`,
        summaryEn: `Approvals, redlines & KYC (${pack.windowDays}d): ${a.pendingEnvelopesCount} pending approvals (${a.stalledOver48hEnvelopesCount} stalled >48h, ${a.changesRequestedEnvelopesCount} changes requested); ${r.openRequestsCount} open redlines (${r.envelopesWithOpenRedlinesCount} envelopes); KYC ${k.mismatchChecksCount} mismatch, ${k.needsReviewChecksCount} needs review, ${k.pendingChecksCount} pending.`,
      };
    }
    case 'ca_webhooks_and_turnaround_health_pack': {
      const ca = pack.ca;
      const wh = pack.webhooks;
      const b = wh.httpStatusBuckets;
      const t30 = pack.turnaround.window30d;
      const t90 = pack.turnaround.window90d;
      const r30Vi = t30.completionRatePct !== null ? `${t30.completionRatePct}%` : 'chưa có';
      const r30En = t30.completionRatePct !== null ? `${t30.completionRatePct}%` : 'n/a';
      const r90Vi = t90.completionRatePct !== null ? `${t90.completionRatePct}%` : 'chưa có';
      const r90En = t90.completionRatePct !== null ? `${t90.completionRatePct}%` : 'n/a';
      const m30Vi = t30.medianTurnaroundHours !== null ? `${t30.medianTurnaroundHours}h` : 'chưa có';
      const m30En = t30.medianTurnaroundHours !== null ? `${t30.medianTurnaroundHours}h` : 'n/a';
      const m90Vi = t90.medianTurnaroundHours !== null ? `${t90.medianTurnaroundHours}h` : 'chưa có';
      const m90En = t90.medianTurnaroundHours !== null ? `${t90.medianTurnaroundHours}h` : 'n/a';
      const gateVi = ca.liveCaEnabled ? 'CA công khai mở' : 'CA công khai chờ #62';
      const gateEn = ca.liveCaEnabled ? 'live CA open' : 'live CA gated #62';
      return {
        summaryVi: `CA, webhook & tốc độ ký (CA ${pack.windowDays}n, WH 30n): CA ${ca.connections.activeCount}/${ca.connections.totalCount} hoạt động (${ca.connections.failingTestCount} lỗi test, ${ca.requests.pendingCount} chờ/${ca.requests.stalledOver48hCount} >48h, ${gateVi}); Webhook 30n ${wh.failedCount} lỗi (4xx:${b.s4xx}, 429:${b.s429}, 5xx:${b.s5xx}, mạng:${b.otherOrNetwork}; ${wh.pausedFailingEndpointsCount} tạm dừng); Hoàn tất 30n ${r30Vi} (${m30Vi}), 90n ${r90Vi} (${m90Vi}).`,
        summaryEn: `CA, webhooks & turnaround (CA ${pack.windowDays}d, WH 30d): CA ${ca.connections.activeCount}/${ca.connections.totalCount} active (${ca.connections.failingTestCount} failing test, ${ca.requests.pendingCount} pending/${ca.requests.stalledOver48hCount} >48h, ${gateEn}); Webhooks 30d ${wh.failedCount} failed (4xx:${b.s4xx}, 429:${b.s429}, 5xx:${b.s5xx}, net:${b.otherOrNetwork}; ${wh.pausedFailingEndpointsCount} paused); Completion 30d ${r30En} (${m30En}), 90d ${r90En} (${m90En}).`,
      };
    }
    case 'vault_seal_and_scheduled_send_health_pack': {
      const v = pack.vault;
      const s = pack.seal;
      const q = pack.scheduledSend;
      const sealVi = !s.enabled || s.mode === 'self_signed'
        ? 'tự ký 0đ'
        : `${s.mode} (${s.expiryStatus}${s.daysUntilExpiry !== null ? `, còn ${s.daysUntilExpiry}n` : ''})`;
      const sealEn = !s.enabled || s.mode === 'self_signed'
        ? 'self-signed $0'
        : `${s.mode} (${s.expiryStatus}${s.daysUntilExpiry !== null ? `, ${s.daysUntilExpiry}d left` : ''})`;
      return {
        summaryVi: `Kho hợp đồng, niêm phong & hẹn giờ gửi: ${v.totalEnvelopes} hồ sơ (${v.statusCounts.activeCount} đang ký, ${v.statusCounts.completedCount} hoàn tất; quá hạn ${v.expiring.overdueExpired.count}, 30n ${v.expiring.within30Days.count}, rủi ro Playbook ${v.risks.playbookOpenRiskEnvelopes}, KYC lệch ${v.risks.kycMismatchCount}); Niêm phong: ${sealVi}; Hẹn giờ gửi: ${q.totalScheduledCount} lịch (${q.missedCount} lỡ, ${q.dueNowCount} đến hạn, ${q.upcomingCount} sắp tới; ${q.failedOtherCount} lỗi khác).`,
        summaryEn: `Vault, seal & scheduled send: ${v.totalEnvelopes} envelopes (${v.statusCounts.activeCount} active, ${v.statusCounts.completedCount} completed; overdue ${v.expiring.overdueExpired.count}, 30d ${v.expiring.within30Days.count}, Playbook risks ${v.risks.playbookOpenRiskEnvelopes}, KYC mismatch ${v.risks.kycMismatchCount}); Seal: ${sealEn}; Scheduled send: ${q.totalScheduledCount} tracked (${q.missedCount} missed, ${q.dueNowCount} due now, ${q.upcomingCount} upcoming; ${q.failedOtherCount} other failed).`,
      };
    }
    case 'api_keys_templates_and_messaging_health_pack': {
      const k = pack.apiKeys;
      const t = pack.templates;
      const c = pack.templateCatalog;
      const m = pack.messaging;
      const znsStateVi = m.znsEnabled ? 'bật' : 'tắt';
      const smsStateVi = m.smsEnabled ? 'bật' : 'tắt';
      const znsStateEn = m.znsEnabled ? 'on' : 'off';
      const smsStateEn = m.smsEnabled ? 'on' : 'off';
      return {
        summaryVi: `API key, mẫu & nhắn tin (${m.monthKey}): ${k.activeCount} khóa hoạt động (${k.expiringWithin30dCount} sắp hết hạn 30n, ${k.expiredNotRevokedCount} hết hạn chưa thu hồi, ${k.staleUnused90dCount} bỏ không >90n, ${k.draftScopeEnabledCount} draft, ${k.sendScopeEnabledCount} send); Mẫu ${t.activeCount} hoạt động/${t.draftCount} nháp/${t.archivedCount} lưu trữ (${t.pendingInspectCount} chờ KT, ${t.failedInspectCount} lỗi KT, ${t.directLinkEnabledCount} link trực tiếp), danh mục ${c.enabledCount}/${c.totalCount} bật (${c.missingCredentialCount} không API key); ZNS ${znsStateVi}/SMS ${smsStateVi}: ${m.totalDeliveriesCount} lượt (chi ${m.spentCostVnd} VND, tổng ${m.totalCostVnd} VND).`,
        summaryEn: `API keys, templates & messaging (${m.monthKey}): ${k.activeCount} active keys (${k.expiringWithin30dCount} expiring <=30d, ${k.expiredNotRevokedCount} expired not revoked, ${k.staleUnused90dCount} unused >90d, ${k.draftScopeEnabledCount} draft, ${k.sendScopeEnabledCount} send); Templates ${t.activeCount} active/${t.draftCount} draft/${t.archivedCount} archived (${t.pendingInspectCount} pending inspect, ${t.failedInspectCount} failed inspect, ${t.directLinkEnabledCount} direct link), catalog ${c.enabledCount}/${c.totalCount} enabled (${c.missingCredentialCount} without API key); ZNS ${znsStateEn}/SMS ${smsStateEn}: ${m.totalDeliveriesCount} deliveries (spent ${m.spentCostVnd} VND, total ${m.totalCostVnd} VND).`,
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

    // Run queries sequentially on the shared transaction connection to avoid concurrent ctx.trx access.
    const appEnabled = await isSignAppEnabled(ctx);

    const meta = await readSignVyOpsAiMeta(ctx);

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
    const windowDays: 30 | 90 =
      input.windowDays ?? (input.kind === 'dossier_readiness_and_playbook_pack' ? 90 : 30);

    let pack: SignVyOpsPackPayload;
    switch (input.kind) {
      case 'renewal_and_expiry_pack':
        pack = await buildRenewalAndExpiryPack(ctx, asOf, input.horizonDays, now);
        break;
      case 'post_seal_handoff_pack':
        pack = await buildPostSealHandoffPack(ctx);
        break;
      case 'stuck_signers_and_installments_pack':
        pack = await buildStuckSignersAndInstallmentsPack(ctx, asOf, windowDays, input.horizonDays, now);
        break;
      case 'obligations_and_milestones_pack':
        pack = await buildObligationsAndMilestonesPack(ctx, asOf, input.horizonDays);
        break;
      case 'bulk_velocity_and_deposit_health_pack':
        pack = await buildBulkVelocityAndDepositHealthPack(ctx, asOf, windowDays, input.horizonDays, now);
        break;
      case 'dossier_readiness_and_playbook_pack':
        pack = await buildDossierReadinessAndPlaybookPack(ctx, asOf, windowDays);
        break;
      case 'approvals_redlines_and_kyc_pack':
        pack = await buildApprovalsRedlinesAndKycPack(ctx, windowDays, now);
        break;
      case 'ca_webhooks_and_turnaround_health_pack':
        pack = await buildCaWebhooksAndTurnaroundHealthPack(ctx, windowDays, now);
        break;
      case 'vault_seal_and_scheduled_send_health_pack':
        pack = await buildVaultSealAndScheduledSendHealthPack(ctx, asOf, now);
        break;
      case 'api_keys_templates_and_messaging_health_pack':
        pack = await buildApiKeysTemplatesAndMessagingHealthPack(ctx, now);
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
