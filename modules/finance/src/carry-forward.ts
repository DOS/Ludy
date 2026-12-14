// SPDX-License-Identifier: AGPL-3.0-only
// Month-End Open-Item Carry-Forward (#8732, BRIEF-1; Refs #8572):
// - snapshotPeriodCarryForward: called inside finance.period.lock tx after lock_period() to snapshot
//   up to 200 PII-free open items (unresolved high/medium tax-risk findings, unmatched portal invoices,
//   and unbooked bank lines) into ludy_finance.period_carry_forward for shiftMonth(month, 1).
// - dismissPeriodCarryForward: called inside finance.period.unlock tx after unlock_period() to
//   dismiss still-open carry-forward rows from that month so a later relock re-snapshots cleanly.
// - finance.carry_forward.list (read-only, ALL roles): lists carried-forward items for a target month.
// - finance.carry_forward.resolve (R1, owner/admin, user-only): marks an open item resolved or dismissed.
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
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { monthBounds, portalPeriods } from './domain/month-close.ts';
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

export async function snapshotPeriodCarryForward(
  ctx: CommandContext,
  legalEntityId: string,
  fromMonth: string,
): Promise<number> {
  const toMonth = nextMonthOf(fromMonth);
  const b = monthBounds(fromMonth);
  const drafts: CarryForwardDraft[] = [];

  // 1. Unresolved high/medium tax-risk findings
  const audit = await financeTaxRiskAuditPeriod(ctx, { month: fromMonth, legalEntityId });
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

  // 2. Unmatched portal invoices (purchase + sale), PII-free metadata only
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
      if (period === undefined) continue;
      const { reconciliation } = await reconcilePeriod(ctx, period, legalEntityId, direction);
      for (const item of reconciliation.items) {
        if (drafts.length >= CARRY_FORWARD_CAP) break;
        if (item.outcome !== 'missing' || item.portal === null) continue;
        drafts.push({
          itemKind: 'missing_invoice',
          sourceRef: sanitizeCode(`${direction}:${period}:${item.portal.series}:${item.portal.number}`, 160),
          summaryCode: `missing_portal_${direction}`,
          metadata: {
            direction,
            period,
            issueDate: item.portal.issueDate,
            total: item.portal.total,
          },
        });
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

  // Deduplicate by (itemKind, sourceRef) so batch ON CONFLICT never hits two identical keys in one statement.
  const seen = new Set<string>();
  const uniqueDrafts: CarryForwardDraft[] = [];
  for (const draft of drafts) {
    const key = `${draft.itemKind}\0${draft.sourceRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueDrafts.push(draft);
  }

  if (uniqueDrafts.length === 0) return 0;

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
          sql<boolean>`ludy_finance.period_carry_forward.status = 'open' OR (ludy_finance.period_carry_forward.status = 'dismissed' AND COALESCE((ludy_finance.period_carry_forward.metadata ->> 'supersededByUnlock')::boolean, false) = true)`,
        ),
    )
    .execute();

  return uniqueDrafts.length;
}

export async function dismissPeriodCarryForward(
  ctx: CommandContext,
  legalEntityId: string,
  fromMonth: string,
): Promise<number> {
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
}

export const carryForwardList = defineQuery({
  name: 'finance.carry_forward.list',
  input: zCarryForwardListInput,
  access: ALL,
  handler: async (ctx, input): Promise<CarryForwardListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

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

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(CARRY_FORWARD_CAP)
      .execute();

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

export const carryForwardCommands = [carryForwardResolve] as const;
export const carryForwardQueries = [carryForwardList] as const;
