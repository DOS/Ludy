// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32A Slice 1 (#10249, per docs/plan/cross-app-deep-linking.md section 6 Wave 2A):
// CRM Quote/Deal -> Project Kickoff Engine.
// Strictly follows cross-app isolation: zero cross-schema SQL and zero cross-module source imports.
// Reads CRM quotes, sales orders, and eSign envelopes exclusively through caller-scoped ctx.query gated by module enablement.
import { sql } from 'kysely';
import {
  CURRENCY_MINOR_UNITS,
  DEFAULT_TIME_ZONE,
  PROJECT_BUDGET_CURRENCIES,
  PROJECT_BUDGET_LINES_ACTIVE_MAX,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
  PROJECT_BUDGET_LINE_AMOUNT_MAX,
  PROJECT_BUDGET_LINE_CODE_MAX,
  PROJECT_BUDGET_LINE_NAME_MAX,
  PROJECT_BUDGET_LINE_UNIT_MAX,
  PROJECT_MILESTONE_DESCRIPTION_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_MILESTONES_ACTIVE_MAX,
  PROJECT_NAME_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
  PROJECT_PORTAL_LABEL_MAX,
  auditValue,
  spreadKeys,
  todoDueInstant,
  zProjectByCrmSourceInput,
  zProjectCreateFromCrmQuoteInput,
  zonedDate,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectBudgetLineCategoryContract,
  type ProjectByCrmSourceItem,
  type ProjectByCrmSourceResult,
  type ProjectCreateFromCrmQuoteResult,
  type ProjectPortalLinkMutateResult,
  type ProjectStatus,
  type ProjectTemplateMilestoneSpec,
  type ProjectTemplateTaskItem,
  type ProjectVisibility,
  type Quote,
  type QuoteLine,
  type SalesOrder,
  type SalesOrderSummary,
  type SignEnvelopeBySourceItem,
  type SopPlaybookRunNowResult,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { insertProjectColumns, resolveTaskColumnId, type DefaultColumnSpec } from './columns.ts';
import { projectsManifest } from './manifest.ts';
import { STARTER_TEMPLATES } from './playbook-catalog.ts';
import { addLocalDays } from './recurring.ts';
import {
  READERS,
  WRITERS,
  assertCanSetPrivateVisibility,
  assertClientPartyExists,
  assertOrgMembers,
  assertValidProjectDateRange,
  descriptionOf,
  normalizeBudgetAmountInput,
  normalizeMilestoneBillableAmountInput,
  resolveCreateMemberIds,
  userOf,
} from './shared.ts';
import { parseStoredTemplateTasks, starterProjectTemplates } from './templates.ts';

const TABLES = projectsManifest.tables;
const PROJECT = TABLES.ludy_projects.project;
const CRM_SOURCE_PROJECT_LIST_LIMIT = 200;
const BUDGET_LINE_AMOUNT_MAX_DEC = new Decimal(PROJECT_BUDGET_LINE_AMOUNT_MAX);
const BUDGET_LINE_QTY_MAX_DEC = new Decimal('99999999999999.999999');

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

async function isModuleActive(
  ctx: Pick<CommandContext, 'installed' | 'appEnabled'> | Pick<QueryContext, 'installed' | 'appEnabled'>,
  mod: 'crm' | 'sign',
): Promise<boolean> {
  if (!ctx.installed(mod)) return false;
  if (!ctx.appEnabled) return true;
  return ctx.appEnabled(mod);
}

function isPgUniqueViolation(error: unknown, constraintName: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const pg = error as { code?: unknown; constraint?: unknown };
  return pg.code === '23505' && pg.constraint === constraintName;
}

function sanitizeProjectName(raw: string, fallback: string): string {
  const cleaned = raw.replaceAll('\u0000', '').trim().slice(0, PROJECT_NAME_MAX).trim();
  if (cleaned.length > 0) return cleaned;
  const fb = fallback.replaceAll('\u0000', '').trim().slice(0, PROJECT_NAME_MAX).trim();
  return fb.length > 0 ? fb : 'Dự án từ báo giá CRM';
}

function dedupeMilestoneName(raw: string, lineNo: number, usedLower: Set<string>): string {
  const cleaned = raw.replaceAll('\u0000', '').trim();
  const base = (cleaned.length > 0 ? cleaned : `Hạng mục #${lineNo}`)
    .slice(0, PROJECT_MILESTONE_NAME_MAX)
    .trim();
  const fallbackBase = base.length > 0 ? base : `Hạng mục #${lineNo}`;
  if (!usedLower.has(fallbackBase.toLowerCase())) {
    usedLower.add(fallbackBase.toLowerCase());
    return fallbackBase;
  }
  const lineSuffix = ` (#${lineNo})`;
  const withLine = `${fallbackBase.slice(0, Math.max(0, PROJECT_MILESTONE_NAME_MAX - lineSuffix.length)).trim()}${lineSuffix}`;
  if (!usedLower.has(withLine.toLowerCase())) {
    usedLower.add(withLine.toLowerCase());
    return withLine;
  }
  for (let n = 2; n <= 999; n++) {
    const suffix = ` (${n})`;
    const candidate = `${fallbackBase.slice(0, Math.max(0, PROJECT_MILESTONE_NAME_MAX - suffix.length)).trim()}${suffix}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new DomainError(
    'PROJECT_MILESTONE_NAME_CONFLICT',
    409,
    'Không thể tạo tên cột mốc duy nhất từ danh sách hạng mục báo giá',
  );
}

interface PendingMilestone {
  name: string;
  description: string | null;
  targetOn: string | null;
  billableAmount: string | null;
  billingCurrency: ProjectBudgetCurrency;
  sourceQuoteLineNo: number | null;
}

interface PendingBudgetLine {
  code: string;
  name: string;
  category: ProjectBudgetLineCategoryContract;
  unit: string | null;
  plannedQuantity: string | null;
  plannedUnitRate: string | null;
  plannedAmount: string;
  revisedAmount: string;
  sourceQuoteLineNo: number;
}

function dedupeBudgetLineCode(lineNo: number, usedLower: Set<string>): string {
  const base = `BOQ-${String(lineNo).padStart(2, '0')}`.slice(0, PROJECT_BUDGET_LINE_CODE_MAX);
  if (!usedLower.has(base.toLowerCase())) {
    usedLower.add(base.toLowerCase());
    return base;
  }
  for (let n = 2; n <= 999; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, Math.max(1, PROJECT_BUDGET_LINE_CODE_MAX - suffix.length))}${suffix}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  throw new DomainError(
    'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
    409,
    'Không thể tạo mã hạng mục dự toán duy nhất từ báo giá',
  );
}

function normalizeQuoteLineBudgetLine(
  line: QuoteLine,
  usedLowerCodes: Set<string>,
  amountOverride?: string,
): PendingBudgetLine {
  let amountDec: ReturnType<typeof money>;
  try {
    amountDec = money(amountOverride ?? line.amount);
  } catch {
    throw new DomainError(
      'PROJECT_CRM_QUOTE_INVALID_AMOUNT',
      422,
      'Giá trị hạng mục trên báo giá không hợp lệ',
    );
  }
  if (!amountDec.isFinite() || amountDec.isNegative()) {
    throw new DomainError(
      'PROJECT_CRM_QUOTE_INVALID_AMOUNT',
      422,
      'Giá trị hạng mục dự toán trên báo giá không được âm',
    );
  }
  const roundedAmount = amountDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  if (roundedAmount.greaterThan(BUDGET_LINE_AMOUNT_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_CRM_QUOTE_INVALID_AMOUNT',
      422,
      'Giá trị hạng mục dự toán trên báo giá vượt quá giới hạn cho phép',
    );
  }
  const plannedAmount = roundedAmount.toFixed(4);

  let plannedQuantity: string | null = null;
  if (typeof line.quantity === 'string' && line.quantity.trim().length > 0) {
    try {
      const qtyDec = money(line.quantity.trim());
      if (qtyDec.isFinite() && qtyDec.greaterThan(0)) {
        const roundedQty = qtyDec.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
        if (roundedQty.greaterThan(0) && roundedQty.lessThanOrEqualTo(BUDGET_LINE_QTY_MAX_DEC)) {
          plannedQuantity = roundedQty.toFixed(6);
        }
      }
    } catch {
      plannedQuantity = null;
    }
  }

  let plannedUnitRate: string | null = null;
  if (typeof line.unitPrice === 'string' && line.unitPrice.trim().length > 0) {
    try {
      const rateDec = money(line.unitPrice.trim());
      if (rateDec.isFinite() && rateDec.greaterThanOrEqualTo(0)) {
        const roundedRate = rateDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        if (roundedRate.lessThanOrEqualTo(BUDGET_LINE_AMOUNT_MAX_DEC)) {
          plannedUnitRate = roundedRate.toFixed(4);
        }
      }
    } catch {
      plannedUnitRate = null;
    }
  }

  const cleanedName = sliceUtf16Safe(
    line.description.replaceAll('\u0000', '').trim(),
    PROJECT_BUDGET_LINE_NAME_MAX,
  ).trim();
  const name = cleanedName.length > 0 ? cleanedName : `Hạng mục #${line.lineNo}`;
  const cleanedUnit =
    typeof line.unit === 'string'
      ? sliceUtf16Safe(line.unit.replaceAll('\u0000', '').trim(), PROJECT_BUDGET_LINE_UNIT_MAX).trim()
      : '';
  const unit = cleanedUnit.length > 0 ? cleanedUnit : null;
  const category: ProjectBudgetLineCategoryContract = line.stockItemId ? 'materials' : 'other';

  return {
    code: dedupeBudgetLineCode(line.lineNo, usedLowerCodes),
    name,
    category,
    unit,
    plannedQuantity,
    plannedUnitRate,
    plannedAmount,
    revisedAmount: plannedAmount,
    sourceQuoteLineNo: line.lineNo,
  };
}

function selectQuoteItemLines(quote: Quote, selectedLineNos?: readonly number[]): QuoteLine[] {
  const itemLines = quote.lines.filter((line) => line.kind === 'item');
  if (selectedLineNos !== undefined) {
    const uniqueRequested = [...new Set(selectedLineNos)];
    const byLineNo = new Map(itemLines.map((line) => [line.lineNo, line]));
    const missing = uniqueRequested.filter((n) => !byLineNo.has(n));
    if (missing.length > 0) {
      throw new DomainError(
        'PROJECT_CRM_QUOTE_LINE_NOT_FOUND',
        422,
        'Một số dòng hạng mục được chọn không tồn tại trong báo giá',
        { missingLineNos: missing },
      );
    }
    const requestedSet = new Set(uniqueRequested);
    return itemLines.filter((line) => requestedSet.has(line.lineNo));
  }
  if (quote.acceptedLineNos && quote.acceptedLineNos.length > 0) {
    const acceptedSet = new Set(quote.acceptedLineNos);
    return itemLines.filter((line) => acceptedSet.has(line.lineNo));
  }
  return itemLines.filter((line) => line.selected !== false);
}

function normalizeQuoteLineBillableAmount(rawAmount: string): string | null {
  let parsed: ReturnType<typeof money>;
  try {
    parsed = money(rawAmount);
  } catch {
    throw new DomainError(
      'PROJECT_CRM_QUOTE_INVALID_AMOUNT',
      422,
      'Giá trị hạng mục trên báo giá không hợp lệ',
    );
  }
  if (parsed.lte(0)) return null;
  return normalizeMilestoneBillableAmountInput(parsed.toFixed(4)) ?? null;
}

function resolveQuoteBudgetAmount(quote: Quote): string | null {
  if (typeof quote.subtotal === 'string' && quote.subtotal.trim().length > 0) {
    const sub = money(quote.subtotal.trim());
    const discount =
      typeof quote.promoDiscountAmount === 'string' && quote.promoDiscountAmount.trim().length > 0
        ? money(quote.promoDiscountAmount.trim())
        : money('0');
    const net = sub.minus(discount);
    return normalizeBudgetAmountInput((net.lt(0) ? money('0') : net).toFixed()) ?? null;
  }
  const candidate =
    typeof quote.total === 'string' && quote.total.trim().length > 0 ? quote.total.trim() : null;
  if (candidate === null) return null;
  return normalizeBudgetAmountInput(candidate) ?? null;
}

// Allocates a quote-level promo discount proportionally across selected item lines using decimal.js,
// placing any rounding remainder on the last positive-amount line so net line amounts sum cleanly.
function allocatePromoDiscountAcrossLines(
  lines: readonly QuoteLine[],
  rawDiscount: string | undefined,
  currency: string,
): Map<number, string> {
  const result = new Map<number, string>();
  const discount =
    typeof rawDiscount === 'string' && rawDiscount.trim().length > 0 ? money(rawDiscount.trim()) : money('0');
  if (!discount.isFinite() || discount.lte(0) || lines.length === 0) {
    for (const line of lines) result.set(line.lineNo, line.amount);
    return result;
  }
  const minorUnits =
    CURRENCY_MINOR_UNITS[currency as keyof typeof CURRENCY_MINOR_UNITS] ?? (currency === 'VND' ? 0 : 2);
  const amounts = lines.map((line) => {
    const dec = money(line.amount);
    return { lineNo: line.lineNo, gross: dec.isFinite() && dec.gt(0) ? dec : money('0'), raw: line.amount };
  });
  const grossSum = amounts.reduce((acc, item) => acc.plus(item.gross), money('0'));
  if (grossSum.lte(0)) {
    for (const line of lines) result.set(line.lineNo, line.amount);
    return result;
  }
  const effectiveDiscount = Decimal.min(discount, grossSum).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  const positiveIndices = amounts
    .map((item, idx) => (item.gross.gt(0) ? idx : -1))
    .filter((idx) => idx >= 0);
  const lineDiscounts = amounts.map(() => money('0'));
  let allocated = money('0');

  for (let i = 0; i < positiveIndices.length; i += 1) {
    const idx = positiveIndices[i]!;
    const item = amounts[idx]!;
    const remaining = Decimal.max(money('0'), effectiveDiscount.minus(allocated));
    if (i === positiveIndices.length - 1) {
      const applied = Decimal.min(remaining, item.gross);
      lineDiscounts[idx] = applied;
      allocated = allocated.plus(applied);
    } else {
      // ROUND_DOWN guarantees intermediate proportional shares never overshoot effectiveDiscount before remainder distribution.
      const share = effectiveDiscount.times(item.gross).div(grossSum).toDecimalPlaces(minorUnits, Decimal.ROUND_DOWN);
      const applied = Decimal.min(share.lt(0) ? money('0') : share, remaining, item.gross);
      lineDiscounts[idx] = applied;
      allocated = allocated.plus(applied);
    }
  }

  // If clamping the last line left a small unallocated remainder, carry it backward over earlier positive lines.
  let leftover = effectiveDiscount.minus(allocated);
  for (let i = positiveIndices.length - 2; i >= 0 && leftover.gt(0); i -= 1) {
    const idx = positiveIndices[i]!;
    const room = amounts[idx]!.gross.minus(lineDiscounts[idx]!);
    if (room.gt(0)) {
      const add = Decimal.min(leftover, room);
      lineDiscounts[idx] = lineDiscounts[idx]!.plus(add);
      leftover = leftover.minus(add);
    }
  }

  for (let idx = 0; idx < amounts.length; idx += 1) {
    const item = amounts[idx]!;
    const net = item.gross.minus(lineDiscounts[idx]!);
    result.set(item.lineNo, (net.lt(0) ? money('0') : net).toFixed());
  }
  return result;
}

async function resolveCrmSalesOrderId(
  ctx: CommandContext,
  quote: Quote,
  requestedSalesOrderId?: string,
): Promise<string | null> {
  if (requestedSalesOrderId !== undefined) {
    const orderLookup = await ctx.query<SalesOrder>('crm.sales_order.get', { orderId: requestedSalesOrderId });
    if (orderLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt nên không thể kiểm tra đơn hàng', {
        module: 'crm',
      });
    }
    const order = orderLookup.value;
    if (order.quoteId !== quote.id || order.dealId !== quote.dealId || order.status !== 'confirmed') {
      throw new DomainError(
        'PROJECT_CRM_SALES_ORDER_MISMATCH',
        422,
        'Đơn hàng không khớp với báo giá hoặc đã bị hủy',
      );
    }
    return order.id;
  }
  if (quote.status !== 'accepted') return null;
  try {
    const dealOrdersLookup = await ctx.query<SalesOrderSummary[]>('crm.deal.sales_orders', { dealId: quote.dealId });
    if (dealOrdersLookup.status !== 'ok') return null;
    const match = dealOrdersLookup.value.find((o) => o.quoteId === quote.id && o.status === 'confirmed');
    return match?.id ?? null;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'QUERY_NOT_FOUND') {
      return null;
    }
    throw error;
  }
}

export const projectCreateFromCrmQuote = defineCommand({
  name: 'projects.project.create_from_crm_quote',
  input: zProjectCreateFromCrmQuoteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Runs nested kernel.task.create_from_template, projects.sop_playbook.run_now, and projects.portal.link.create
  // inside the same transaction, so omits writes (human-only).
  handler: async (ctx, input): Promise<ProjectCreateFromCrmQuoteResult> => {
    const userId = userOf(ctx.actor);
    const tz = input.timeZone ?? DEFAULT_TIME_ZONE;
    const language = input.language ?? 'vi';

    const ownerUserId = input.ownerUserId ?? userId;
    const visibility: ProjectVisibility = input.visibility ?? 'org';
    assertCanSetPrivateVisibility(ctx, ownerUserId, userId, visibility);
    if (input.enableClientPortal === true && visibility === 'private') {
      throw new DomainError(
        'PROJECT_PORTAL_PRIVATE_FORBIDDEN',
        422,
        'Dự án riêng tư không hỗ trợ tạo liên kết cổng khách hàng',
      );
    }
    assertValidProjectDateRange(input.startOn ?? null, input.targetOn ?? null);

    const memberIds = resolveCreateMemberIds(visibility, input.memberUserIds, userId, ownerUserId);
    const checkIds = [...new Set([ownerUserId, ...memberIds])];
    const orgRoles = await assertOrgMembers(ctx.trx, ctx.orgId, checkIds);
    if (orgRoles.get(ownerUserId) === 'viewer') {
      throw new DomainError('PROJECT_OWNER_FORBIDDEN', 422, 'Người chỉ có quyền xem không thể phụ trách dự án');
    }

    if (!(await isModuleActive(ctx, 'crm'))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt nên không thể tạo dự án từ báo giá', {
        module: 'crm',
      });
    }

    const quoteLookup = await ctx.query<Quote>('crm.quote.get', { quoteId: input.quoteId });
    if (quoteLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt nên không thể tạo dự án từ báo giá', {
        module: 'crm',
      });
    }
    const quote = quoteLookup.value;

    if (quote.status === 'draft' || quote.status === 'declined' || quote.status === 'superseded') {
      throw new DomainError(
        'PROJECT_CRM_QUOTE_INVALID_STATUS',
        409,
        'Chỉ có thể tạo dự án từ báo giá đã được chấp nhận hoặc đã ký số',
        { quoteStatus: quote.status },
      );
    }

    let kickoffApproved = quote.status === 'accepted';
    let approvedViaAllowSentQuote = false;
    if (!kickoffApproved && quote.status === 'sent') {
      if (await isModuleActive(ctx, 'sign')) {
        const envelopesLookup = await ctx.query<{ items: SignEnvelopeBySourceItem[] }>('sign.envelope.by_source', {
          sourceKind: 'crm_quote',
          sourceIds: [quote.id],
        });
        const sentAtMs = quote.sentAt !== null ? Date.parse(quote.sentAt) : Number.NaN;
        kickoffApproved =
          envelopesLookup.status === 'ok' &&
          envelopesLookup.value.items.some((item) => {
            if (item.sourceId !== quote.id || item.status !== 'completed' || item.stale === true) {
              return false;
            }
            if (quote.sentAt !== null) {
              const createdAtMs = Date.parse(item.createdAt);
              if (!Number.isFinite(sentAtMs) || !Number.isFinite(createdAtMs) || createdAtMs < sentAtMs) {
                return false;
              }
            }
            return true;
          });
      }
      if (!kickoffApproved && input.allowSentQuote === true) {
        if (quote.expired === true) {
          throw new DomainError(
            'PROJECT_CRM_QUOTE_INVALID_STATUS',
            409,
            'Báo giá đã hết hiệu lực nên không thể tạo dự án',
            { quoteStatus: quote.status, expired: true },
          );
        }
        kickoffApproved = true;
        approvedViaAllowSentQuote = true;
      }
    }
    if (!kickoffApproved) {
      throw new DomainError(
        'PROJECT_CRM_QUOTE_INVALID_STATUS',
        409,
        'Báo giá chưa được khách hàng chấp nhận hoặc hoàn tất ký số',
        { quoteStatus: quote.status },
      );
    }

    await assertClientPartyExists(ctx.trx, ctx.orgId, quote.partyId);

    const crmSalesOrderId = await resolveCrmSalesOrderId(ctx, quote, input.salesOrderId);
    const budgetAmount = resolveQuoteBudgetAmount(quote);
    const rawQuoteCurrency = (quote.currency ?? 'VND').trim().toUpperCase();
    if (!(PROJECT_BUDGET_CURRENCIES as readonly string[]).includes(rawQuoteCurrency)) {
      throw new DomainError(
        'PROJECT_BUDGET_CURRENCY_UNSUPPORTED',
        422,
        `Dự án hiện chỉ hỗ trợ ngân sách bằng ${PROJECT_BUDGET_CURRENCIES.join(', ')}`,
        { currency: rawQuoteCurrency },
      );
    }
    const budgetCurrency = rawQuoteCurrency as ProjectBudgetCurrency;
    const billingMode: ProjectBillingMode = input.billingMode ?? 'fixed_fee';

    // Pre-check caller-visible duplicate before creating any kernel tasks to fail fast cleanly.
    const existingVisible = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('crm_quote_id', '=', quote.id)
      .where('is_template', '=', false)
      .limit(1)
      .executeTakeFirst();
    if (existingVisible) {
      throw new DomainError(
        'PROJECT_CRM_QUOTE_ALREADY_LINKED',
        409,
        'Báo giá này đã được tạo dự án trước đó',
        { existingProjectId: existingVisible.id },
      );
    }

    // Resolve optional project template (builtin or custom) before touching kernel tasks.
    let templateDescription: string | null = null;
    let templateItems: ProjectTemplateTaskItem[] = [];
    let starterColumnSpecs: ReadonlyArray<DefaultColumnSpec> | undefined;
    let starterMilestones: ReadonlyArray<ProjectTemplateMilestoneSpec> = [];

    if (input.builtinKey !== undefined) {
      const entry = STARTER_TEMPLATES.find((t) => t.key === input.builtinKey);
      const starter = starterProjectTemplates(language).find((t) => t.builtinKey === input.builtinKey);
      if (!starter || !entry) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
      }
      templateDescription = starter.description;
      templateItems = starter.tasks;
      starterColumnSpecs = entry.defaultColumns;
      starterMilestones = starter.defaultMilestones ?? [];
    } else if (input.templateId !== undefined) {
      const row = await ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name', 'description', 'status', 'template_tasks'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.templateId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (!row) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án này');
      }
      if (row.status === 'archived') {
        throw new DomainError('PROJECT_TEMPLATE_ARCHIVED', 409, 'Mẫu dự án này đã được lưu trữ');
      }
      templateDescription = row.description;
      templateItems = parseStoredTemplateTasks(row.template_tasks);
    }

    const startDate = input.startOn ?? zonedDate(tz, ctx.now.getTime());
    const usedMilestoneNames = new Set<string>();
    const pendingMilestones: PendingMilestone[] = [];

    for (const [idx, ms] of starterMilestones.entries()) {
      const msName = dedupeMilestoneName(ms.name, idx + 1, usedMilestoneNames);
      pendingMilestones.push({
        name: msName,
        description: null,
        targetOn: addLocalDays(startDate, ms.dueOffsetDays),
        billableAmount: null,
        billingCurrency: budgetCurrency,
        sourceQuoteLineNo: null,
      });
    }

    const selectedQuoteLines =
      input.createMilestonesFromLines === true || input.createBudgetLinesFromQuote === true
        ? selectQuoteItemLines(quote, input.selectedLineNos)
        : [];
    const netLineAmounts =
      selectedQuoteLines.length > 0
        ? allocatePromoDiscountAcrossLines(selectQuoteItemLines(quote), quote.promoDiscountAmount, budgetCurrency)
        : new Map<number, string>();

    if (input.createMilestonesFromLines === true) {
      for (const line of selectedQuoteLines) {
        const msName = dedupeMilestoneName(line.description, line.lineNo, usedMilestoneNames);
        const trimmedDesc = line.description.replaceAll('\u0000', '').trim();
        const msDescription =
          trimmedDesc.length > PROJECT_MILESTONE_NAME_MAX
            ? trimmedDesc.slice(0, PROJECT_MILESTONE_DESCRIPTION_MAX)
            : null;
        pendingMilestones.push({
          name: msName,
          description: msDescription,
          targetOn: input.targetOn ?? null,
          billableAmount: normalizeQuoteLineBillableAmount(netLineAmounts.get(line.lineNo) ?? line.amount),
          billingCurrency: budgetCurrency,
          sourceQuoteLineNo: line.lineNo,
        });
      }
    }

    const pendingBudgetLines: PendingBudgetLine[] = [];
    if (input.createBudgetLinesFromQuote === true) {
      if (selectedQuoteLines.length > PROJECT_BUDGET_LINES_ACTIVE_MAX) {
        throw new DomainError(
          'PROJECT_BUDGET_LINES_MAX',
          422,
          `Dự án chỉ hỗ trợ tối đa ${PROJECT_BUDGET_LINES_ACTIVE_MAX} hạng mục dự toán đang hoạt động`,
        );
      }
      const usedBudgetCodes = new Set<string>();
      for (const line of selectedQuoteLines) {
        pendingBudgetLines.push(
          normalizeQuoteLineBudgetLine(line, usedBudgetCodes, netLineAmounts.get(line.lineNo) ?? line.amount),
        );
      }
    }

    const maxPrePlaybookMilestones =
      input.playbookId !== undefined ? PROJECT_MILESTONES_ACTIVE_MAX - 1 : PROJECT_MILESTONES_ACTIVE_MAX;
    if (pendingMilestones.length > maxPrePlaybookMilestones) {
      throw new DomainError(
        'PROJECT_MILESTONE_LIMIT_EXCEEDED',
        422,
        `Dự án chỉ hỗ trợ tối đa ${PROJECT_MILESTONES_ACTIVE_MAX} cột mốc đang mở`,
      );
    }

    const projectName = sanitizeProjectName(
      input.name ?? quote.dealTitle ?? quote.number ?? '',
      quote.number ?? '',
    );
    const projectDescription =
      input.description !== undefined
        ? descriptionOf(input.description)
        : descriptionOf(templateDescription);
    const quoteTainted = quote.tainted === true;

    // Create kernel tasks before inserting project/project_task so position -> project lock order stays consistent.
    const templateTaskIds: string[] = [];
    for (const item of templateItems) {
      const dueDate =
        item.dueOffsetDays !== undefined && item.dueOffsetDays !== null
          ? addLocalDays(startDate, item.dueOffsetDays)
          : null;
      const due = dueDate ? new Date(todoDueInstant(dueDate, '23:59', tz)).toISOString() : undefined;
      const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_template', {
        templateId: input.templateId ?? null,
        title: item.title,
        description: item.description ?? null,
        due: due ?? null,
        tainted: item.tainted === true || quoteTainted,
      });
      templateTaskIds.push(taskId);
    }

    // Insert project guarded by SAVEPOINT so a 23505 race on project_crm_quote_uq can check caller-visible
    // RLS without leaking hidden private project IDs, while still rolling back the outer tx completely.
    let created: { id: string };
    await sql`SAVEPOINT crm_quote_project_insert`.execute(ctx.trx);
    try {
      created = await ctx.trx
        .insertInto('ludy_projects.project')
        .values({
          org_id: ctx.orgId,
          name: projectName,
          description: projectDescription,
          owner_user_id: ownerUserId,
          status: 'active',
          visibility,
          billing_mode: billingMode,
          budget_amount: budgetAmount,
          budget_currency: budgetCurrency,
          client_party_id: quote.partyId,
          crm_quote_id: quote.id,
          crm_deal_id: quote.dealId,
          crm_sales_order_id: crmSalesOrderId,
          start_on: input.startOn ?? null,
          target_on: input.targetOn ?? null,
          is_template: false,
          template_tasks: '[]',
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await sql`RELEASE SAVEPOINT crm_quote_project_insert`.execute(ctx.trx);
    } catch (error) {
      if (isPgUniqueViolation(error, 'project_crm_quote_uq')) {
        await sql`ROLLBACK TO SAVEPOINT crm_quote_project_insert`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT crm_quote_project_insert`.execute(ctx.trx);
        const visibleAfterRace = await ctx.trx
          .selectFrom('ludy_projects.project')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('crm_quote_id', '=', quote.id)
          .where('is_template', '=', false)
          .limit(1)
          .executeTakeFirst();
        throw new DomainError(
          'PROJECT_CRM_QUOTE_ALREADY_LINKED',
          409,
          'Báo giá này đã được tạo dự án trước đó',
          visibleAfterRace ? { existingProjectId: visibleAfterRace.id } : undefined,
        );
      }
      throw error;
    }

    if (memberIds.length > 0) {
      await ctx.trx
        .insertInto('ludy_projects.project_member')
        .values(
          memberIds.map((uid) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            user_id: uid,
            created_at: ctx.now,
          })),
        )
        .execute();
    }

    const createdColumns =
      starterColumnSpecs && starterColumnSpecs.length > 0
        ? await insertProjectColumns(ctx, created.id, starterColumnSpecs, language)
        : [];
    const defaultTodoColumnId = resolveTaskColumnId(createdColumns, null, 'todo');

    const milestoneIdByQuoteLineNo = new Map<number, string>();
    if (pendingMilestones.length > 0) {
      const milestoneKeys = spreadKeys(pendingMilestones.length);
      const insertedMilestones = await ctx.trx
        .insertInto('ludy_projects.project_milestone')
        .values(
          pendingMilestones.map((ms, i) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            name: ms.name,
            description: ms.description,
            target_on: ms.targetOn,
            status: 'open',
            sort_key: milestoneKeys[i]!,
            billable_amount: ms.billableAmount,
            billing_currency: ms.billingCurrency,
            created_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .returning('id')
        .execute();
      for (let i = 0; i < pendingMilestones.length; i += 1) {
        const lineNo = pendingMilestones[i]?.sourceQuoteLineNo;
        const msId = insertedMilestones[i]?.id;
        if (lineNo !== null && lineNo !== undefined && msId) {
          milestoneIdByQuoteLineNo.set(lineNo, msId);
        }
      }
    }

    if (pendingBudgetLines.length > 0) {
      await ctx.trx
        .insertInto('ludy_projects.project_budget_line')
        .values(
          pendingBudgetLines.map((bl, idx) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            code: bl.code,
            name: bl.name,
            category: bl.category,
            unit: bl.unit,
            planned_quantity: bl.plannedQuantity,
            planned_unit_rate: bl.plannedUnitRate,
            planned_amount: bl.plannedAmount,
            revised_amount: bl.revisedAmount,
            currency: budgetCurrency,
            milestone_id: milestoneIdByQuoteLineNo.get(bl.sourceQuoteLineNo) ?? null,
            change_order_id: null,
            source_kind: 'crm_quote',
            source_quote_line_no: bl.sourceQuoteLineNo,
            alert_threshold_pct: PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
            status: 'active',
            sort_order: idx,
            note: null,
            created_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
    }

    if (templateTaskIds.length > 0) {
      const keys = spreadKeys(templateTaskIds.length);
      await ctx.trx
        .insertInto('ludy_projects.project_task')
        .values(
          templateTaskIds.map((taskId, i) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            task_id: taskId,
            column_id: defaultTodoColumnId,
            sort_key: keys[i] ?? null,
            added_by: userId,
            created_at: ctx.now,
          })),
        )
        .execute();
    }

    let playbookRunId: string | null = null;
    let playbookTaskIds: string[] = [];
    let playbookCreatedMilestone = false;
    if (input.playbookId !== undefined) {
      const playbookRunKey = `crm_quote:${quote.id}`;
      const playbookRes = await ctx.run<SopPlaybookRunNowResult>('projects.sop_playbook.run_now', {
        playbookId: input.playbookId,
        targetProjectId: created.id,
        runKey: playbookRunKey,
        ...(input.startOn !== undefined ? { baseDateOn: input.startOn } : {}),
      });
      if (playbookRes.targetProjectId !== created.id) {
        throw new DomainError(
          'PROJECT_SOP_PLAYBOOK_RUN_CONFLICT',
          409,
          'Khóa chạy SOP Playbook của báo giá này đã được sử dụng cho một dự án khác',
        );
      }
      const persistedRun = await ctx.trx
        .selectFrom('ludy_projects.sop_playbook_run')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('playbook_id', '=', input.playbookId)
        .where('run_key', '=', playbookRunKey)
        .executeTakeFirst();
      playbookRunId = persistedRun?.id ?? null;
      playbookTaskIds = playbookRes.taskIds;
      playbookCreatedMilestone = playbookRes.milestoneId !== null;
    }

    let portalLinkId: string | null = null;
    if (input.enableClientPortal === true) {
      const tokenHash = input.portalTokenHash;
      if (!tokenHash) {
        throw new DomainError(
          'PROJECT_PORTAL_TOKEN_HASH_REQUIRED',
          422,
          'Thiếu mã băm liên kết cổng khách hàng',
        );
      }
      const rawPortalLabel = input.portalLabel ?? `Cổng khách hàng - ${projectName}`;
      const portalLabel =
        rawPortalLabel.replaceAll('\u0000', '').trim().slice(0, PROJECT_PORTAL_LABEL_MAX).trim() ||
        'Cổng khách hàng';
      const portalRes = await ctx.run<ProjectPortalLinkMutateResult>('projects.portal.link.create', {
        projectId: created.id,
        label: portalLabel,
        allowClientFeedback: true,
        showDueDate: true,
        expiresInDays: PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
        tokenHash,
      });
      portalLinkId = portalRes.link.id;
    }

    const allTaskIds = [...templateTaskIds, ...playbookTaskIds];
    const totalMilestonesCount = pendingMilestones.length + (playbookCreatedMilestone ? 1 : 0);

    ctx.audit({
      projectId: created.id,
      name: auditValue(PROJECT, 'name', projectName),
      description: auditValue(PROJECT, 'description', projectDescription),
      crmQuoteId: quote.id,
      crmDealId: quote.dealId,
      crmSalesOrderId,
      clientPartyId: quote.partyId,
      billingMode,
      budgetCurrency,
      hasBudgetAmount: budgetAmount !== null,
      visibility,
      allowSentQuote: approvedViaAllowSentQuote,
      templateId: input.templateId ?? null,
      builtinKey: input.builtinKey ?? null,
      playbookId: input.playbookId ?? null,
      playbookRunId,
      taskCount: allTaskIds.length,
      milestoneCount: totalMilestonesCount,
      budgetLinesCount: pendingBudgetLines.length,
      portalLinkId,
      tainted: quoteTainted,
    });
    await ctx.emit('projects.project.created', {
      projectId: created.id,
      ownerUserId,
      crmQuoteId: quote.id,
      crmDealId: quote.dealId,
    });
    await ctx.activity('projects.project', created.id, 'projects.project.created', 'Tạo dự án từ báo giá CRM');

    return {
      projectId: created.id,
      name: projectName,
      crmQuoteId: quote.id,
      crmDealId: quote.dealId,
      crmSalesOrderId,
      clientPartyId: quote.partyId,
      budgetAmount,
      budgetCurrency,
      taskIds: allTaskIds,
      createdMilestonesCount: totalMilestonesCount,
      createdBudgetLinesCount: pendingBudgetLines.length,
      playbookRunId,
      playbookTasksCreatedCount: playbookTaskIds.length,
      portalLinkId,
    };
  },
});

export const projectByCrmSource = defineQuery({
  name: 'projects.project.by_crm_source',
  input: zProjectByCrmSourceInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectByCrmSourceResult> => {
    const quoteIds = [...new Set(input.quoteIds ?? [])];
    const dealIds = [...new Set(input.dealIds ?? [])];
    if (quoteIds.length === 0 && dealIds.length === 0) {
      return { projects: [] };
    }

    let q = ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'name', 'status', 'crm_quote_id', 'crm_deal_id', 'crm_sales_order_id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('is_template', '=', false);

    if (quoteIds.length > 0 && dealIds.length > 0) {
      q = q.where((eb) =>
        eb.or([
          eb('crm_quote_id', 'in', quoteIds),
          eb('crm_deal_id', 'in', dealIds),
        ]),
      );
    } else if (quoteIds.length > 0) {
      q = q.where('crm_quote_id', 'in', quoteIds);
    } else {
      q = q.where('crm_deal_id', 'in', dealIds);
    }

    const rows = await q
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(CRM_SOURCE_PROJECT_LIST_LIMIT)
      .execute();

    const projects: ProjectByCrmSourceItem[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status as ProjectStatus,
      crmQuoteId: row.crm_quote_id,
      crmDealId: row.crm_deal_id,
      crmSalesOrderId: row.crm_sales_order_id,
      createdAt: new Date(row.created_at).toISOString(),
    }));

    return { projects };
  },
});

export const projectCrmKickoffCommands = [projectCreateFromCrmQuote] as const;
export const projectCrmKickoffQueries = [projectByCrmSource] as const;
