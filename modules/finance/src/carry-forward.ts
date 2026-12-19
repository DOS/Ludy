// SPDX-License-Identifier: AGPL-3.0-only
// Month-End Open-Item Carry-Forward (#8732, BRIEF-1; Refs #8572):
// - snapshotPeriodCarryForward: called inside finance.period.lock tx after lock_period() to snapshot
//   up to 200 PII-free open items (unresolved high/medium tax-risk findings, unmatched portal invoices,
//   and unbooked bank lines) into ludy_finance.period_carry_forward for shiftMonth(month, 1).
// - dismissPeriodCarryForward: called inside finance.period.unlock tx after unlock_period() to
//   dismiss still-open carry-forward rows from that month so a later relock re-snapshots cleanly.
// - finance.carry_forward.list (read-only, ALL roles): lists carried-forward items for a target month.
// - finance.carry_forward.resolve (R1, owner/admin, user-only): marks an open item resolved or dismissed.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PERIOD_CARRY_FORWARD_STATUSES,
  type MemberRole,
  type PeriodCarryForwardItemKind,
  type PeriodCarryForwardStatus,
} from '@ludy/db';
import { zId, zMonth, type VatFilingPeriod } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { normalizeNumber } from '@ludy/l10n-vn';
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { monthBounds, portalPeriods } from './domain/month-close.ts';
import { invoiceSymbol, type PortalRow } from './domain/portal-reconcile.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { reconcilePeriod } from './portal-list.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const RESOLVERS: readonly MemberRole[] = ['owner', 'admin'];
export const CARRY_FORWARD_CAP = 200;

interface CarryForwardDraft {
  itemKind: PeriodCarryForwardItemKind;
  sourceRef: string;
  summaryCode: string;
  metadata: Record<string, unknown>;
}

function nextMonthOf(month: string): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  const index = year * 12 + (m - 1) + 1;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

function sanitizeCode(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/\p{Cc}/gu, ' ').trim();
  if (cleaned.length === 0) return 'unknown';
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen).trim();
}

function parseMetadata(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

async function readFilingPeriod(ctx: QueryContext): Promise<VatFilingPeriod | null> {
  const org = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('vat_filing_period')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return (org?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
}

function isPeriodTooLargeError(err: unknown): boolean {
  return err instanceof DomainError && err.code === 'PERIOD_TOO_LARGE';
}

// Stable opaque sourceRef for a missing portal invoice (#8817): preserves reconciliation's
// sellerTaxCode + normalized template + normalized series + normalized number distinctions
// without storing seller tax codes or templates in clear text, while deduplicating identical rows.
export function portalInvoiceCarryForwardSourceRef(
  direction: 'purchase' | 'sale',
  period: string,
  portal: Pick<PortalRow, 'sellerTaxCode' | 'template' | 'series' | 'number'>,
): string {
  const symbol = invoiceSymbol(portal.template, portal.series);
  const normalizedTaxCode = typeof portal.sellerTaxCode === 'string' ? portal.sellerTaxCode.trim().toUpperCase() : '';
  const normalizedNum = normalizeNumber(portal.number);
  const payload = JSON.stringify({
    v: 1,
    direction,
    period,
    sellerTaxCode: normalizedTaxCode,
    template: symbol.template ?? '',
    series: symbol.series,
    number: normalizedNum,
  });
  const digest = createHash('sha256').update(payload).digest('hex').slice(0, 24);
  return sanitizeCode(`${direction}:${period}:${digest}`, 160);
}

export interface CarryForwardSnapshotDeps {
  auditPeriod?: typeof financeTaxRiskAuditPeriod;
  reconcile?: typeof reconcilePeriod;
}

export interface CarryForwardSnapshotResult {
  count: number;
  incomplete: boolean;
  incompleteStages: string[];
}

async function lockCarryForwardEntity(ctx: CommandContext, legalEntityId: string): Promise<void> {
  const lockKey = `finance.period_carry_forward:${ctx.orgId}:${legalEntityId}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
}

export async function snapshotPeriodCarryForward(
  ctx: CommandContext,
  legalEntityId: string,
  fromMonth: string,
  deps?: CarryForwardSnapshotDeps,
): Promise<CarryForwardSnapshotResult> {
  await lockCarryForwardEntity(ctx, legalEntityId);
  const auditPeriod = deps?.auditPeriod ?? financeTaxRiskAuditPeriod;
  const reconcile = deps?.reconcile ?? reconcilePeriod;
  const toMonth = nextMonthOf(fromMonth);
  const b = monthBounds(fromMonth);
  const drafts: CarryForwardDraft[] = [];
  const incompleteStages: string[] = [];
  const completedIncompletePatterns: string[] = [];

  // 1. Unresolved high/medium tax-risk findings (never block period lock on PERIOD_TOO_LARGE; #8817)
  try {
    const audit = await auditPeriod(ctx, { month: fromMonth, legalEntityId });
    completedIncompletePatterns.push(`snapshot_incomplete:tax_risk_audit:${fromMonth}`);
    for (const finding of audit.findings) {
      if (drafts.length >= CARRY_FORWARD_CAP) break;
      if (finding.severity !== 'high' && finding.severity !== 'medium') continue;
      if (finding.explanationState === 'explained') continue;
      drafts.push({
        itemKind: 'unresolved_finding',
        sourceRef: sanitizeCode(finding.findingKey ?? `${finding.pair}:${finding.code}`, 160),
        summaryCode: sanitizeCode(finding.code, 80),
        metadata: {
          pair: finding.pair,
          severity: finding.severity,
          hardBlocker: finding.hardBlocker,
          count: finding.count,
          amount: finding.amount,
        },
      });
    }
  } catch (err) {
    if (!isPeriodTooLargeError(err)) throw err;
    incompleteStages.push('tax_risk_audit');
    drafts.push({
      itemKind: 'unresolved_finding',
      sourceRef: sanitizeCode(`snapshot_incomplete:tax_risk_audit:${fromMonth}`, 160),
      summaryCode: 'carry_forward_snapshot_incomplete',
      metadata: {
        incomplete: true,
        reason: 'PERIOD_TOO_LARGE',
        stage: 'tax_risk_audit',
        fromMonth,
        retryable: true,
      },
    });
  }

  // 2. Unmatched portal invoices (purchase + sale), PII-free metadata & opaque identity ref (#8817)
  if (drafts.length < CARRY_FORWARD_CAP) {
    const filingPeriod = await readFilingPeriod(ctx);
    const preference = portalPeriods(fromMonth, filingPeriod);
    const lists = await ctx.trx
      .selectFrom('ludy_finance.portal_invoice_list')
      .select(['period', 'direction'])
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period', 'in', preference)
      .where('status', '=', 'done')
      .where('removed_at', 'is', null)
      .execute();

    for (const direction of ['purchase', 'sale'] as const) {
      if (drafts.length >= CARRY_FORWARD_CAP) break;
      const period = preference.find((p) => lists.some((l) => l.period === p && l.direction === direction));
      if (period === undefined) {
        completedIncompletePatterns.push(`snapshot_incomplete:portal_${direction}:%`);
        continue;
      }
      try {
        const { reconciliation } = await reconcile(ctx, period, legalEntityId, direction);
        completedIncompletePatterns.push(`snapshot_incomplete:portal_${direction}:%`);
        for (const item of reconciliation.items) {
          if (drafts.length >= CARRY_FORWARD_CAP) break;
          if (item.outcome !== 'missing' || item.portal === null) continue;
          drafts.push({
            itemKind: 'missing_invoice',
            sourceRef: portalInvoiceCarryForwardSourceRef(direction, period, item.portal),
            summaryCode: `missing_portal_${direction}`,
            metadata: {
              direction,
              period,
              issueDate: item.portal.issueDate,
              total: item.portal.total,
            },
          });
        }
      } catch (err) {
        if (!isPeriodTooLargeError(err)) throw err;
        incompleteStages.push(`portal_${direction}`);
        if (drafts.length < CARRY_FORWARD_CAP) {
          drafts.push({
            itemKind: 'missing_invoice',
            sourceRef: sanitizeCode(`snapshot_incomplete:portal_${direction}:${period}`, 160),
            summaryCode: 'portal_reconcile_limit_exceeded',
            metadata: {
              incomplete: true,
              reason: 'PERIOD_TOO_LARGE',
              stage: 'portal_reconcile',
              direction,
              period,
              fromMonth,
              retryable: true,
            },
          });
        }
      }
    }
  }

  // 3. Unbooked bank lines in the locked month, PII-free metadata only
  if (drafts.length < CARRY_FORWARD_CAP) {
    const remaining = CARRY_FORWARD_CAP - drafts.length;
    const bankLines = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select(['l.id', 'l.value_date', 'l.amount'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.value_date', '>=', b.from)
      .where('l.value_date', '<', b.next)
      .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
      .orderBy('l.value_date', 'asc')
      .orderBy('l.id', 'asc')
      .limit(remaining)
      .execute();

    for (const line of bankLines) {
      if (drafts.length >= CARRY_FORWARD_CAP) break;
      drafts.push({
        itemKind: 'unlinked_bank_line',
        sourceRef: sanitizeCode(line.id, 160),
        summaryCode: 'unbooked_bank_line',
        metadata: {
          valueDate: String(line.value_date).slice(0, 10),
          amount: line.amount,
        },
      });
    }
  }

  // Dismiss any open incomplete-snapshot markers for stages that completed cleanly on this run.
  if (completedIncompletePatterns.length > 0) {
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    for (const pattern of completedIncompletePatterns) {
      let dismissQuery = ctx.trx
        .updateTable('ludy_finance.period_carry_forward')
        .set({
          status: 'dismissed',
          metadata: sql`ludy_finance.period_carry_forward.metadata || '{"resolvedByRetry":true}'::jsonb`,
          resolved_at: sql`pg_catalog.clock_timestamp()`,
          resolved_by: actorUserId,
        })
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('from_month', '=', fromMonth)
        .where('status', '=', 'open');
      if (pattern.endsWith('%')) {
        const escaped = pattern.slice(0, -1).replaceAll('\\', '\\\\').replaceAll('_', '\\_').replaceAll('%', '\\%') + '%';
        dismissQuery = dismissQuery.where(sql<boolean>`source_ref LIKE ${escaped} ESCAPE '\\'`);
      } else {
        dismissQuery = dismissQuery.where('source_ref', '=', pattern);
      }
      await dismissQuery.execute();
    }
  }

  // Deduplicate by (itemKind, sourceRef) so batch ON CONFLICT never hits two identical keys in one statement.
  const seen = new Set<string>();
  const uniqueDrafts: CarryForwardDraft[] = [];
  for (const draft of drafts) {
    const key = `${draft.itemKind}\0${draft.sourceRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueDrafts.push(draft);
  }

  if (uniqueDrafts.length === 0) {
    return { count: 0, incomplete: incompleteStages.length > 0, incompleteStages };
  }

  await ctx.trx
    .insertInto('ludy_finance.period_carry_forward')
    .values(
      uniqueDrafts.map((d) => ({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        from_month: fromMonth,
        to_month: toMonth,
        item_kind: d.itemKind,
        source_ref: d.sourceRef,
        summary_code: d.summaryCode,
        metadata: JSON.stringify(d.metadata),
        status: 'open' as const,
        resolved_at: null,
        resolved_by: null,
      })),
    )
    .onConflict((oc) =>
      oc
        .columns(['org_id', 'legal_entity_id', 'from_month', 'item_kind', 'source_ref'])
        .doUpdateSet({
          to_month: sql`excluded.to_month`,
          summary_code: sql`excluded.summary_code`,
          metadata: sql`excluded.metadata`,
          status: 'open',
          resolved_at: null,
          resolved_by: null,
        })
        .where(
          sql<boolean>`ludy_finance.period_carry_forward.status = 'open' OR (ludy_finance.period_carry_forward.status = 'dismissed' AND (COALESCE((ludy_finance.period_carry_forward.metadata ->> 'supersededByUnlock')::boolean, false) = true OR (COALESCE((ludy_finance.period_carry_forward.metadata ->> 'resolvedByRetry')::boolean, false) = true AND ludy_finance.period_carry_forward.source_ref LIKE 'snapshot\\_incomplete:%' ESCAPE '\\')))`,
        ),
    )
    .execute();

  return {
    count: uniqueDrafts.length,
    incomplete: incompleteStages.length > 0,
    incompleteStages,
  };
}

export async function dismissPeriodCarryForward(
  ctx: CommandContext,
  legalEntityId: string,
  fromMonth: string,
): Promise<number> {
  await lockCarryForwardEntity(ctx, legalEntityId);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const rows = await ctx.trx
    .updateTable('ludy_finance.period_carry_forward')
    .set({
      status: 'dismissed',
      metadata: sql`ludy_finance.period_carry_forward.metadata || '{"supersededByUnlock":true}'::jsonb`,
      resolved_at: sql`pg_catalog.clock_timestamp()`,
      resolved_by: actorUserId,
    })
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('from_month', '=', fromMonth)
    .where('status', '=', 'open')
    .returning('id')
    .execute();
  return rows.length;
}

export const zCarryForwardListInput = z.object({
  toMonth: zMonth,
  legalEntityId: zId.optional(),
  status: z.enum(PERIOD_CARRY_FORWARD_STATUSES).optional(),
  after: zId.optional(),
  limit: z.number().int().min(1).max(CARRY_FORWARD_CAP).optional(),
});
export type CarryForwardListInput = z.infer<typeof zCarryForwardListInput>;

export interface CarryForwardItemView {
  id: string;
  legalEntityId: string;
  fromMonth: string;
  toMonth: string;
  itemKind: PeriodCarryForwardItemKind;
  sourceRef: string;
  summaryCode: string;
  metadata: Record<string, unknown>;
  status: PeriodCarryForwardStatus;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
}

export interface CarryForwardListResult {
  legalEntityId: string;
  toMonth: string;
  counts: {
    open: number;
    resolved: number;
    dismissed: number;
  };
  items: CarryForwardItemView[];
  truncated: boolean;
  nextCursor: string | null;
}

export const carryForwardList = defineQuery({
  name: 'finance.carry_forward.list',
  input: zCarryForwardListInput,
  access: ALL,
  handler: async (ctx, input): Promise<CarryForwardListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const pageLimit = input.limit ?? CARRY_FORWARD_CAP;

    if (input.after !== undefined) {
      const found = await ctx.trx
        .selectFrom('ludy_finance.period_carry_forward')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('to_month', '=', input.toMonth)
        .where('id', '=', input.after)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('CARRY_FORWARD_CURSOR_NOT_FOUND', 404, 'Không tìm thấy mục chuyển tiếp để đọc tiếp');
      }
    }

    const countRows = await ctx.trx
      .selectFrom('ludy_finance.period_carry_forward')
      .select(['status', sql<string>`pg_catalog.count(*)::text`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('to_month', '=', input.toMonth)
      .groupBy('status')
      .execute();

    const counts = { open: 0, resolved: 0, dismissed: 0 };
    for (const row of countRows) {
      counts[row.status] = Number(row.n);
    }

    let query = ctx.trx
      .selectFrom('ludy_finance.period_carry_forward')
      .select([
        'id',
        'legal_entity_id',
        'from_month',
        'to_month',
        'item_kind',
        'source_ref',
        'summary_code',
        'metadata',
        'status',
        'created_at',
        'resolved_at',
        'resolved_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('to_month', '=', input.toMonth);

    if (input.status !== undefined) {
      query = query.where('status', '=', input.status);
    }

    if (input.after !== undefined) {
      query = query.where(
        sql<boolean>`(created_at, id) > (
          SELECT c.created_at, c.id
          FROM ludy_finance.period_carry_forward c
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.legal_entity_id = ${legalEntityId}::uuid
            AND c.to_month = ${input.toMonth}
            AND c.id = ${input.after}::uuid
        )`,
      );
    }

    const fetched = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(pageLimit + 1)
      .execute();

    const truncated = fetched.length > pageLimit;
    const rows = truncated ? fetched.slice(0, pageLimit) : fetched;
    const nextCursor = truncated ? (rows[rows.length - 1]?.id ?? null) : null;

    const uniqueUserIds = [...new Set(rows.map((r) => r.resolved_by).filter((u): u is string => u !== null))];
    const nameByUserId = new Map<string, string | null>();
    if (uniqueUserIds.length > 0) {
      const { rows: profiles } = await sql<{ user_id: string; email: string; display_name: string | null }>`
        SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${uniqueUserIds}::uuid[])`.execute(ctx.trx);
      for (const p of profiles) {
        nameByUserId.set(p.user_id, p.display_name ?? p.email);
      }
    }

    return {
      legalEntityId,
      toMonth: input.toMonth,
      counts,
      items: rows.map((r) => ({
        id: r.id,
        legalEntityId: r.legal_entity_id,
        fromMonth: r.from_month,
        toMonth: r.to_month,
        itemKind: r.item_kind,
        sourceRef: r.source_ref,
        summaryCode: r.summary_code,
        metadata: parseMetadata(r.metadata),
        status: r.status,
        createdAt: r.created_at.toISOString(),
        resolvedAt: r.resolved_at ? r.resolved_at.toISOString() : null,
        resolvedBy: r.resolved_by,
        resolvedByName: r.resolved_by ? (nameByUserId.get(r.resolved_by) ?? null) : null,
      })),
      truncated,
      nextCursor,
    };
  },
});

export const zCarryForwardResolveInput = z.object({
  id: zId,
  legalEntityId: zId.optional(),
  status: z.enum(['resolved', 'dismissed']).default('resolved'),
});
export type CarryForwardResolveInput = z.infer<typeof zCarryForwardResolveInput>;

export interface CarryForwardResolveResult {
  id: string;
  legalEntityId: string;
  fromMonth: string;
  toMonth: string;
  itemKind: PeriodCarryForwardItemKind;
  sourceRef: string;
  summaryCode: string;
  status: 'resolved' | 'dismissed';
  resolvedAt: string;
  resolvedBy: string;
}

export const carryForwardResolve = defineCommand({
  name: 'finance.carry_forward.resolve',
  input: zCarryForwardResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: RESOLVERS,
  handler: async (ctx, input): Promise<CarryForwardResolveResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới được xử lý mục chuyển tiếp kỳ sau');
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    const existing = await ctx.trx
      .selectFrom('ludy_finance.period_carry_forward')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', '=', input.id)
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy mục chuyển tiếp kỳ sau');
    }
    if (existing.status !== 'open') {
      throw new DomainError('CARRY_FORWARD_ALREADY_CLOSED', 409, 'Mục chuyển tiếp này đã được xử lý trước đó', {
        status: existing.status,
      });
    }

    const updated = await ctx.trx
      .updateTable('ludy_finance.period_carry_forward')
      .set({
        status: input.status,
        resolved_at: sql`pg_catalog.clock_timestamp()`,
        resolved_by: ctx.actor.userId,
      })
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', '=', input.id)
      .where('status', '=', 'open')
      .returning(['id', 'legal_entity_id', 'from_month', 'to_month', 'item_kind', 'source_ref', 'summary_code', 'status', 'resolved_at', 'resolved_by'])
      .executeTakeFirst();

    if (!updated || !updated.resolved_at || !updated.resolved_by) {
      throw new DomainError('CARRY_FORWARD_ALREADY_CLOSED', 409, 'Mục chuyển tiếp này đã được xử lý trước đó');
    }

    ctx.audit({
      carryForwardId: updated.id,
      legal_entity_id: legalEntityId,
      from_month: updated.from_month,
      to_month: updated.to_month,
      item_kind: updated.item_kind,
      status: updated.status,
    });

    return {
      id: updated.id,
      legalEntityId: updated.legal_entity_id,
      fromMonth: updated.from_month,
      toMonth: updated.to_month,
      itemKind: updated.item_kind,
      sourceRef: updated.source_ref,
      summaryCode: updated.summary_code,
      status: input.status,
      resolvedAt: updated.resolved_at.toISOString(),
      resolvedBy: updated.resolved_by,
    };
  },
});

export const zCarryForwardRetryInput = z.object({
  fromMonth: zMonth,
  legalEntityId: zId.optional(),
});
export type CarryForwardRetryInput = z.infer<typeof zCarryForwardRetryInput>;

export interface CarryForwardRetryResult {
  legalEntityId: string;
  fromMonth: string;
  toMonth: string;
  snapshotted: number;
  incomplete: boolean;
  incompleteStages: string[];
}

export const carryForwardRetry = defineCommand({
  name: 'finance.carry_forward.retry',
  input: zCarryForwardRetryInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: RESOLVERS,
  handler: async (ctx, input): Promise<CarryForwardRetryResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới được chạy lại chuyển tiếp kỳ sau');
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await lockCarryForwardEntity(ctx, legalEntityId);
    const lockRow = await ctx.trx
      .selectFrom('ludy_finance.period_lock')
      .select('locked_through')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .executeTakeFirst();

    const bounds = monthBounds(input.fromMonth);
    if (!lockRow?.locked_through || lockRow.locked_through < bounds.last) {
      throw new DomainError(
        'PERIOD_NOT_LOCKED',
        409,
        'Tháng này chưa khóa sổ nên chưa thể chạy lại chuyển tiếp kỳ sau',
        { fromMonth: input.fromMonth, lockedThrough: lockRow?.locked_through ?? null },
      );
    }

    const toMonth = nextMonthOf(input.fromMonth);
    const result = await snapshotPeriodCarryForward(ctx, legalEntityId, input.fromMonth);

    ctx.audit({
      legal_entity_id: legalEntityId,
      from_month: input.fromMonth,
      to_month: toMonth,
      snapshotted: result.count,
      incomplete: result.incomplete,
      incomplete_stages: result.incompleteStages,
    });

    return {
      legalEntityId,
      fromMonth: input.fromMonth,
      toMonth,
      snapshotted: result.count,
      incomplete: result.incomplete,
      incompleteStages: result.incompleteStages,
    };
  },
});

export const carryForwardCommands = [carryForwardResolve, carryForwardRetry] as const;
export const carryForwardQueries = [carryForwardList] as const;
