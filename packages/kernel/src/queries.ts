import { z } from 'zod';
import { sql } from 'kysely';
import {
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_KIND,
  ANOMALY_CHECK_PREFIX,
  DEPRECIATION_COMMAND,
  EXPENSE_CLAIM_KIND,
  JOURNAL_VOUCHER_KIND,
  MARKETPLACE_SETTLEMENT_COMMAND,
  NAMED_COWORKER_KEYS,
  SUPPLIER_PAYMENT_KIND,
  VOUCHER_KIND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_DRAFT_REDACTED_TITLE,
  isRedactedVyLyDraft as isRedactedVyLyDraftForRole,
  isVyLyDraftAdmin,
  zAdvanceRefundProposalPayload,
  zAdvanceRequestProposalPayload,
  zCashVoucherProposal,
  zCostObjectSummary,
  zDepreciationProposal,
  zExpenseClaimProposalPayload,
  zJournalVoucherProposal,
  zMarketplaceSettlementProposal,
  zSupplierPaymentPayload,
  zVyLyDraftAckPayload,
  zId,
  plainLine,
  INBOX_COST_OBJECTS_MAX,
  LEARNED_RULE_IDS_MAX,
  STAGED_STATEMENTS_LIMIT,
  zFilesStagedInput,
  zJournalReversal,
  zLocalDate,
  zMoney,
  zProposalSignature,
  zProposalStatus,
  UNCLASSIFIED_ACCOUNT_CODE,
  zPurchaseProposal,
  zSignatureStatus,
  zVoucherCode,
  type AdvanceRequestProposalPayload,
  type AiPriceCurrency,
  type CashVoucherProposal,
  type CostObjectSummary,
  type ExpenseClaimProposalPayload,
  type FileStatus,
  type InboxJournalVoucherProposal,
  type InboxVyLyDraftPreview,
  type JournalReversal,
  type NamedCoworkerKey,
  type PurchaseProposal,
  type SignatureStatus,
  type StagedStatementsPage,
  type SupplierPaymentPayload,
  type VyLyDraftAckPayload,
  isEngageCardKind,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import {
  evaluateProposalConfidence,
  type ProposalLineRuleSource,
  type RuleOverrideStats,
} from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { engageAboutOf, engageExtraFieldsOf, engageViewOf } from './engage-view.ts';
import { EDITOR_ROLES, decideApproval, proposalEditable } from './approval.ts';
import { withRecurringTemplateCoAuthors } from './recurring-template-editors.ts';
import { MAX_EXTRACTION_VERSIONS, executedButVoided, extractionCreatedAtIso, latestExtraction, voidedProposals } from './extraction.ts';
import { archiveQueries } from './archives.ts';
import { userAvatarQueries } from './user-avatar.ts';
import { orgAppsQuery, proposalOfApp, type OrgAppsOptions } from './org-apps.ts';
import { countStagedStatements, fileStatuses, seesEveryEntity as unscoped, stagedFileStatuses } from './file-status.ts';
import { buildAgentQueries } from './agents.ts';
import { buildAgentProfileQueries } from './agent-profile.ts';
import { channelQueries } from './channels.ts';
import { extensionQueries } from './extension.ts';
import { mcpQueries } from './mcp.ts';
import { partnerConnectQueries } from './partner-connect.ts';
import { buildConversationQueries, conversationQueries } from './conversations.ts';
import { inviteQueries } from './invites.ts';
import { mailQueries } from './mail.ts';
import { timelineQueries } from './timeline.ts';
import { auditLogQueries } from './audit-log.ts';
import { notificationQueries } from './notifications.ts';
import { pushQueries } from './push.ts';
import { nativePushQueries } from './native-push.ts';
import { inboxItemQueries } from './inbox-items.ts';
import { savedViewQueries } from './saved-views.ts';
import { todayMailQueries } from './today-mail.ts';
import { offboardingQueries } from './offboarding.ts';
import { memberProfiles } from './profiles.ts';
import { orgOverviewQuery, RECENT_FILES, type OverviewContribution } from './overview.ts';
import { conversationSignalsQueries } from './conversation-signals.ts';
import { engageWakeQueries } from './engage-wake.ts';
import { zaloBroadcastQueries } from './zalo-broadcast.ts';
import { zaloShareInfoQueries } from './zalo-share-info.ts';
import { contactAttentionQuery, conversationUnansweredQuery, dealWithoutInvoiceQuery, receivableWithOpenDealQuery, supplierBankChangedQuery } from './signals.ts';
import { taxLookupQueries } from './tax-lookup.ts';
import { todayQuery } from './today.ts';
import { todayWeeklyQuery } from './today-weekly.ts';
import { sinceYesterdayQuery } from './today-since.ts';
import { proposalReminderQueries } from './proposal-reminders.ts';
import { mayResubmit, resubmitSource } from './proposal-resubmit.ts';
import { taxCalendarQueries } from './tax-calendar.ts';
import { legalEntityQueries } from './legal-entities.ts';
import { numberingQueries } from './numbering.ts';
import { buildMemberVyQueries } from './member-vy.ts';
import { myPermissions, roleQueries } from './roles.ts';
import {
  buildCalendarQueries,
  type CalendarHolidayOverridesProvider,
  type CalendarLayerProvider,
  type ManagedCalendarEventsResolver,
} from './calendar.ts';
import { meetingPlatformQueries } from './meeting-platform.ts';
import { partyQueries } from './parties.ts';
import { buildAiBudgetQueries, type BillingSnapshotPort } from './ai-budget.ts';
import { usageQueries } from './usage-limits.ts';
import { homeLayoutQueries, type HomeLayoutAppsOptions } from './home-layout.ts';
import { memberNavPrefsQueries } from './member-nav-prefs.ts';
import { hrMinutesAttachQueries } from './hr-minutes-attach.ts';
import { assertCanUploadHrSelfDocument } from './files.ts';
import { orgApiKeyQueries } from './api-keys.ts';
import { buildCoworkerChatQueries } from './coworker-chat.ts';
import { externalConnectorQueries } from './external-connectors.ts';
import { externalMcpQueries } from './external-mcp.ts';
import { automationFlowQueries } from './automation-flows.ts';
import { vyActivityQueries } from './vy-activity.ts';
import { vyChannelQueries } from './vy-channels.ts';
import { vyRoutineQueries } from './vy-routines.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export interface OrgDetailOptions {
  inboundDomain: string | null;
}

export function orgDetailQuery(options: OrgDetailOptions) {
  return defineQuery({
    name: 'kernel.org.get',
    input: z.object({}),
    access: ALL,
    handler: async (ctx) => {
      const tenant = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['org_id', 'slug', 'name', 'country_code', 'localization_pack', 'base_currency', 'inbound_token', 'conversation_token', 'tax_code', 'vat_filing_period', 'address', 'contact_email', 'approval_preset', 'approval_policy_version'])
        .select([
          sql<boolean>`'*' = ANY (ludy_kernel.ctx_le_scope()::text[])`.as('whole_org_scope'),
          sql<boolean>`EXISTS (SELECT 1 FROM ludy_kernel.org_external_link l WHERE l.org_id = ludy_kernel.tenant.org_id)`.as('externally_synced'),
        ])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow();
      const memberRows = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role', 'avatar_file_id'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at')
        .execute();
      // Names and emails come from the control plane through a definer (plan §3.6, #169), never a join.
      const profiles = await memberProfiles(ctx.trx, memberRows.map((m) => m.user_id));
      const members = memberRows.flatMap((m) => {
        const profile = profiles.get(m.user_id);
        return profile ? [{ user_id: m.user_id, email: profile.email, display_name: profile.displayName, role: m.role, avatar_file_id: m.avatar_file_id }] : [];
      });
      // Owners and admins see the inbound address, and how many messages to the org's addresses retired in the last
      // 30 days were dropped (#139).
      const seesInbound = Boolean(options.inboundDomain) && (ctx.role === 'owner' || ctx.role === 'admin');
      let inboundDroppedCount: number | null = null;
      if (seesInbound) {
        const { rows } = await sql<{ n: string }>`SELECT ludy_kernel.inbound_drop_count() AS n`.execute(ctx.trx);
        inboundDroppedCount = Number(rows[0]?.n ?? 0);
      }
      return {
        orgId: tenant.org_id,
        slug: tenant.slug,
        name: tenant.name,
        role: ctx.role ?? 'viewer',
        countryCode: tenant.country_code,
        localizationPack: tenant.localization_pack,
        baseCurrency: tenant.base_currency,
        taxCode: tenant.tax_code,
        vatFilingPeriod: tenant.vat_filing_period,
        address: tenant.address,
        contactEmail: tenant.contact_email,
        inboundAddress: seesInbound ? `${tenant.inbound_token}@${options.inboundDomain}` : null,
        // The Inbox's own address (#2439), issued the first time an owner or admin opens the Inbox; null until then.
        conversationAddress: seesInbound && tenant.conversation_token ? `${tenant.conversation_token}@${options.inboundDomain}` : null,
        inboundDroppedCount,
        members: members.map((m) => ({
          userId: m.user_id,
          email: m.email,
          displayName: m.display_name,
          role: m.role,
          // Omit avatarFileId when null so existing member-profile exact-shape invariants stay intact (#13783).
          ...(m.avatar_file_id ? { avatarFileId: m.avatar_file_id } : {}),
        })),
        // What the signed-in member holds through org-wide role assignments (#1279).
        permissions: await myPermissions(ctx),
        approvalPreset: tenant.approval_preset,
        approvalPolicyVersion: tenant.approval_policy_version,
        wholeOrgScope: tenant.whole_org_scope === true,
        externallySynced: tenant.externally_synced === true,
      };
    },
  });
}

function countChecks(checks: ReadonlyArray<{ status: string }>, status: 'fail' | 'warn'): number {
  return checks.filter((c) => c.status === status).length;
}

// The lines of an invoice proposal still waiting for an account because no rule matched them (#2091): marked by the
// suggestion, or carrying the placeholder account.
function countUnclassified(payload: PurchaseProposal | null, raw?: unknown): number {
  if (payload) {
    return payload.lines.filter((l) => {
      const acct = (l as { account?: string; debitAccount?: string }).account ?? (l as { debitAccount?: string }).debitAccount;
      return l.accountRule?.source === 'unclassified' || acct === UNCLASSIFIED_ACCOUNT_CODE;
    }).length;
  }
  const lines = (raw as { lines?: unknown } | null)?.lines;
  if (!Array.isArray(lines)) return 0;
  return lines.filter((item) => {
    const l = item as { account?: unknown; debitAccount?: unknown; accountRule?: { source?: unknown } } | null;
    return l?.accountRule?.source === 'unclassified' || (l?.account ?? l?.debitAccount) === UNCLASSIFIED_ACCOUNT_CODE;
  }).length;
}

// Payloads are parsed by the proposal's kind: a purchase read from a file, or a reversal a user asked for (#138).
const PURCHASE_KIND = 'finance.purchase';
const REVERSAL_KIND = 'finance.journal_reversal';

function parsePayload(kind: string, raw: unknown): PurchaseProposal | null {
  if (kind !== PURCHASE_KIND) return null;
  const result = zPurchaseProposal.safeParse(raw);
  return result.success ? result.data : null;
}

function parseReversal(kind: string, raw: unknown): JournalReversal | null {
  if (kind !== REVERSAL_KIND) return null;
  const result = zJournalReversal.safeParse(raw);
  return result.success ? result.data : null;
}

// A cash or bank voucher entered by hand (#327).
function parseVoucher(kind: string, raw: unknown): CashVoucherProposal | null {
  if (kind !== VOUCHER_KIND) return null;
  const result = zCashVoucherProposal.safeParse(raw);
  return result.success ? result.data : null;
}

function parseSupplierPayment(kind: string, raw: unknown): SupplierPaymentPayload | null {
  if (kind !== SUPPLIER_PAYMENT_KIND) return null;
  const result = zSupplierPaymentPayload.safeParse(raw);
  return result.success ? result.data : null;
}

function parseAdvanceRequest(kind: string, raw: unknown): AdvanceRequestProposalPayload | null {
  if (kind !== ADVANCE_REQUEST_KIND) return null;
  const result = zAdvanceRequestProposalPayload.safeParse(raw);
  return result.success ? result.data : null;
}

function parseAdvanceRefund(kind: string, raw: unknown) {
  if (kind !== ADVANCE_REFUND_KIND) return null;
  const result = zAdvanceRefundProposalPayload.safeParse(raw);
  return result.success ? result.data : null;
}

function parseExpenseClaim(kind: string, raw: unknown): ExpenseClaimProposalPayload | null {
  if (kind !== EXPENSE_CLAIM_KIND) return null;
  const result = zExpenseClaimProposalPayload.safeParse(raw);
  return result.success ? result.data : null;
}

function parseVyLyDraft(kind: string, raw: unknown): VyLyDraftAckPayload | null {
  if (kind !== VY_LY_DRAFT_PROPOSAL_KIND) return null;
  const result = zVyLyDraftAckPayload.safeParse(raw);
  return result.success ? result.data : null;
}

// The stored signature status of an invoice proposal (#674), or null when it has none or holds anything else.
function signatureStatusOf(value: string | null): SignatureStatus | null {
  const parsed = zSignatureStatus.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// A general journal voucher entered by hand (#888), or a multi-month marketplace settlement proposal (#4341).
function parseJournalVoucher(kind: string, command: string | null, raw: unknown): InboxJournalVoucherProposal | null {
  if (kind !== JOURNAL_VOUCHER_KIND) return null;
  if (command === MARKETPLACE_SETTLEMENT_COMMAND) {
    const result = zMarketplaceSettlementProposal.safeParse(raw);
    if (!result.success) return null;
    const d = result.data;
    return {
      date: d.date,
      description: d.description,
      lines: d.lines,
      total: d.total,
      ...(d.legalEntityId === undefined ? {} : { legalEntityId: d.legalEntityId }),
      ...(d.surplusCountId === undefined ? {} : { surplusCountId: d.surplusCountId }),
    };
  }
  if (command === DEPRECIATION_COMMAND) {
    const result = zDepreciationProposal.safeParse(raw);
    if (result.success) {
      const d = result.data;
      return {
        date: d.date,
        description: d.description,
        lines: d.lines,
        total: d.total,
        ...(d.legalEntityId === undefined ? {} : { legalEntityId: d.legalEntityId }),
        ...(d.surplusCountId === undefined ? {} : { surplusCountId: d.surplusCountId }),
        ...(d.regime === undefined ? {} : { regime: d.regime }),
        ...(d.chartVersion === undefined ? {} : { chartVersion: d.chartVersion }),
        ...(d.heldBack && d.heldBack.length > 0 ? { heldBack: d.heldBack } : {}),
      };
    }
  }
  const result = zJournalVoucherProposal.safeParse(raw);
  return result.success ? result.data : null;
}

// The kinds whose revision names the legal entity it posts to (#1543): an invoice, a cash voucher, a general journal
// voucher, an employee advance request, and an expense claim. No other kind's payload is read for it.
const ENTITY_NAMING_KINDS: ReadonlySet<string> = new Set([
  PURCHASE_KIND,
  VOUCHER_KIND,
  JOURNAL_VOUCHER_KIND,
  ADVANCE_REQUEST_KIND,
  ADVANCE_REFUND_KIND,
  EXPENSE_CLAIM_KIND,
]);

// The legal entity a proposal shows, the same in kernel.inbox.list and kernel.inbox.get (#1625): the one its revision
// names (`named`, the payload's legalEntityId) when its kind names one and the value is an id, else the proposal's own
// (#1538), the entity row security scopes it by, which an edit never moves (#1764). Shown only: who sees the proposal
// is decided by its own entity, never by this.
export function revisionLegalEntity(kind: string, named: unknown, own: string): string {
  if (ENTITY_NAMING_KINDS.has(kind) && typeof named === 'string') {
    const id = zId.safeParse(named);
    if (id.success) return id.data.toLowerCase();
  }
  return own;
}

// A top-level key of a stored payload, whatever the rest of it holds.
function payloadKey(payload: unknown, key: string): unknown {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>)[key] : undefined;
}

const ISO_CURRENCY_CODE = /^[A-Z]{3}$/;

const PAYLOAD_CURRENCY_KINDS: ReadonlySet<string> = new Set([
  SUPPLIER_PAYMENT_KIND,
  ADVANCE_REQUEST_KIND,
  ADVANCE_REFUND_KIND,
]);

function normalizeCurrencyCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return ISO_CURRENCY_CODE.test(code) ? code : null;
}

// Resolves the ISO-4217 currency in which a proposal's `total` is denominated for evaluateProposalConfidence (#12750):
// - Converted foreign invoices (`invoice.foreign` present) store `invoice.total` in the org's book currency.
// - Unconverted foreign invoices (no `invoice.foreign`) store `invoice.total` in `invoice.currency`.
// - Supplier payments and employee advance request/refund proposals carry their own top-level `currency`.
// - All other kinds (cash/bank vouchers, journal vouchers, expense claims, etc.) use the org's book currency.
export function resolveProposalConfidenceCurrency(input: {
  kind: string;
  orgBookCurrency: string | null | undefined;
  payloadCurrency?: string | null | undefined;
  hasConvertedForeign?: boolean | undefined;
}): string {
  const orgCurrency = normalizeCurrencyCode(input.orgBookCurrency) ?? 'VND';
  if (input.kind === PURCHASE_KIND) {
    if (input.hasConvertedForeign) return orgCurrency;
    return normalizeCurrencyCode(input.payloadCurrency) ?? orgCurrency;
  }
  if (PAYLOAD_CURRENCY_KINDS.has(input.kind)) {
    return normalizeCurrencyCode(input.payloadCurrency) ?? orgCurrency;
  }
  return orgCurrency;
}

function proposalPayloadCurrencyMeta(
  kind: string,
  raw: unknown,
): { payloadCurrency: string | null; hasConvertedForeign: boolean } {
  if (kind === PURCHASE_KIND) {
    const invoice = payloadKey(raw, 'invoice');
    if (invoice !== null && typeof invoice === 'object' && !Array.isArray(invoice)) {
      const rec = invoice as Record<string, unknown>;
      return {
        payloadCurrency: typeof rec.currency === 'string' ? rec.currency : null,
        hasConvertedForeign: rec.foreign !== null && typeof rec.foreign === 'object' && !Array.isArray(rec.foreign),
      };
    }
    return { payloadCurrency: null, hasConvertedForeign: false };
  }
  if (PAYLOAD_CURRENCY_KINDS.has(kind)) {
    const currency = payloadKey(raw, 'currency');
    return {
      payloadCurrency: typeof currency === 'string' ? currency : null,
      hasConvertedForeign: false,
    };
  }
  return { payloadCurrency: null, hasConvertedForeign: false };
}

async function readOrgBookCurrency(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<string> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('base_currency')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return normalizeCurrencyCode(tenant?.base_currency) ?? 'VND';
}

// The item the list and the detail share. `voided` is not here: the finance module answers it, for a page in the list and
// for the one proposal in the detail, which each add it.
function toInboxItem(row: {
  id: string;
  kind: string;
  command?: string | null;
  status: z.infer<typeof zProposalStatus>;
  title: string;
  payload: unknown;
  duplicate_of: string | null;
  created_at: Date;
  decided_at: Date | null;
  superseded_by?: string | null;
  extraction_id: string | null;
  requested_by_agent: string | null;
  requested_by_grant?: string | null;
  mcp_client_name?: string | null;
  mcp_client_host?: string | null;
  mcp_coworker?: string | null;
  source_flow_id?: string | null;
  source_flow_run_id?: string | null;
  legal_entity_id: string;
}, agentName: string | null, parsedJournalVoucher?: InboxJournalVoucherProposal | null, sourceFlowName?: string | null, options?: { isAdmin?: boolean }) {
  const isAdmin = options?.isAdmin === true;
  const isRedactedVyLyDraft = row.kind === VY_LY_DRAFT_PROPOSAL_KIND && !isAdmin;
  const payload = parsePayload(row.kind, row.payload);
  const cashVoucher = parseVoucher(row.kind, row.payload);
  const supplierPayment = parseSupplierPayment(row.kind, row.payload);
  const advanceRequest = parseAdvanceRequest(row.kind, row.payload);
  const advanceRefund = parseAdvanceRefund(row.kind, row.payload);
  const expenseClaim = parseExpenseClaim(row.kind, row.payload);
  const vyLyDraft = isRedactedVyLyDraft ? null : parseVyLyDraft(row.kind, row.payload);
  const voucher = cashVoucher ?? (parsedJournalVoucher !== undefined ? parsedJournalVoucher : parseJournalVoucher(row.kind, row.command ?? null, row.payload));
  // An invoice's checks, or the warnings a payment voucher carries (#2419).
  const checks = payload?.checks ?? cashVoucher?.checks ?? [];
  const direction = payload ? (payload.direction ?? 'purchase') : null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: isRedactedVyLyDraft ? VY_LY_DRAFT_REDACTED_TITLE : row.title,
    direction,
    sellerName: payload?.seller.name ?? null,
    buyerName: direction === 'sale' ? (payload?.buyer.name ?? null) : null,
    // The legal entity the revision names (#1543), else the proposal's own (#1764), as the list gives it (#1625).
    legalEntityId: revisionLegalEntity(row.kind, payloadKey(row.payload, 'legalEntityId'), row.legal_entity_id),
    total: isRedactedVyLyDraft ? null : (payload?.invoice.total ?? voucher?.total ?? supplierPayment?.amount ?? advanceRequest?.total ?? advanceRefund?.total ?? expenseClaim?.total ?? vyLyDraft?.totalAmount ?? null),
    issueDate: isRedactedVyLyDraft ? null : (payload?.invoice.issueDate ?? voucher?.date ?? advanceRequest?.date ?? advanceRefund?.date ?? expenseClaim?.date ?? vyLyDraft?.asOfDate ?? null),
    failedChecks: countChecks(checks, 'fail'),
    warnChecks: countChecks(checks, 'warn'),
    anomalyChecks: checks.filter((c) => c.id.startsWith(ANOMALY_CHECK_PREFIX)).length,
    unclassifiedLines: countUnclassified(payload, row.kind === PURCHASE_KIND ? row.payload : null),
    ...ruleFields(payload),
    // As the approval decides: an invoice read from XML whose signature is not verified is unverified (#674).
    signatureStatus: payload
      ? payload.extractionMethod === 'einvoice_xml' && payload.signature?.status !== 'verified'
        ? 'unverified'
        : (payload.signature?.status ?? null)
      : null,
    duplicateOf: row.duplicate_of,
    createdAt: row.created_at.toISOString(),
    expiredAfterDays: expiredAfterDays(row),
    supersededBy: row.superseded_by ?? null,
    ...(row.source_flow_id
      ? {
          sourceFlowId: row.source_flow_id,
          sourceFlowRunId: row.source_flow_run_id ?? null,
          sourceFlowName: sourceFlowName ?? null,
        }
      : {}),
    ...agentFields(row, agentName),
  };
}

// The learned rules that set an invoice's line accounts and how many lines no learned rule set (#2379), from a parsed
// payload (kernel.inbox.get) as the list's SQL reads them.
function ruleFields(payload: PurchaseProposal | null) {
  const lines = payload?.lines ?? [];
  return listedRuleFields(
    lines.flatMap((l) => (l.accountRule?.source === 'learned' && l.accountRule.ruleId ? [l.accountRule.ruleId] : [])),
    String(lines.filter((l) => l.accountRule?.source !== 'learned').length),
  );
}

function listedRuleFields(ids: readonly string[], otherLines: string) {
  const learned = [...new Set(ids.map((id) => id.toLowerCase()).filter((id) => zId.safeParse(id).success))].sort();
  // At most LEARNED_RULE_IDS_MAX rules are listed; an invoice naming more is grouped by the first of them.
  return { learnedRuleIds: learned.slice(0, LEARNED_RULE_IDS_MAX), otherRuleLines: Number(otherLines) };
}

// The distinct cost tags of a proposal's lines (#13204), from the tags as stored: kind and code only, in code order, so a row reads the
// same each time. A stored value that is no tag is left out.
export function costObjectFields(raw: unknown): { costObjects?: CostObjectSummary[] } {
  if (!Array.isArray(raw)) return {};
  const byKey = new Map<string, CostObjectSummary>();
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue;
    const { kind, code } = value as { kind?: unknown; code?: unknown };
    const tag = zCostObjectSummary.safeParse({ kind, code });
    if (tag.success) byKey.set(`${tag.data.kind}:${tag.data.code}`, tag.data);
  }
  if (byKey.size === 0) return {};
  const keys = [...byKey.keys()].sort();
  return { costObjects: keys.slice(0, INBOX_COST_OBJECTS_MAX).flatMap((key) => byKey.get(key) ?? []) };
}

const VALID_RULE_SOURCES: ReadonlySet<string> = new Set(['learned', 'vendor_default', 'builtin', 'user', 'unclassified']);

function parseLineRuleSources(raw: unknown): ProposalLineRuleSource[] {
  if (!Array.isArray(raw)) return [];
  const out: ProposalLineRuleSource[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { source?: unknown; ruleId?: unknown; scope?: unknown; matchKind?: unknown };
    if (typeof obj.source !== 'string' || !VALID_RULE_SOURCES.has(obj.source)) continue;
    out.push({
      source: obj.source as ProposalLineRuleSource['source'],
      ruleId: typeof obj.ruleId === 'string' && zId.safeParse(obj.ruleId).success ? obj.ruleId.toLowerCase() : null,
      scope: obj.scope === 'vendor' || obj.scope === 'org' ? obj.scope : null,
      matchKind: obj.matchKind === 'description' || obj.matchKind === 'keyword' ? obj.matchKind : null,
    });
  }
  return out;
}

function payloadRuleSources(payload: PurchaseProposal | null): ProposalLineRuleSource[] {
  if (!payload) return [];
  const out: ProposalLineRuleSource[] = [];
  for (const line of payload.lines) {
    const r = line.accountRule;
    if (!r) continue;
    out.push({
      source: r.source,
      ruleId: r.ruleId ? r.ruleId.toLowerCase() : null,
      scope: r.scope ?? null,
      matchKind: r.matchKind ?? null,
    });
  }
  return out;
}

// Loads historical confirmation and override counts for all referenced learnedRuleIds on the page in ONE single batched
// query scoped by org_id and legal_entity_id (#8837, zero N+1 queries).
async function loadRuleOverrideStats(
  ctx: QueryContext,
  entries: ReadonlyArray<{ legalEntityId: string; ruleIds: readonly string[] }>,
): Promise<Map<string, Record<string, RuleOverrideStats>>> {
  const result = new Map<string, Record<string, RuleOverrideStats>>();
  const entitySet = new Set<string>();
  const ruleSet = new Set<string>();
  for (const entry of entries) {
    if (entry.ruleIds.length === 0) continue;
    if (!zId.safeParse(entry.legalEntityId).success) continue;
    entitySet.add(entry.legalEntityId.toLowerCase());
    for (const id of entry.ruleIds) {
      if (zId.safeParse(id).success) ruleSet.add(id.toLowerCase());
    }
  }
  if (entitySet.size === 0 || ruleSet.size === 0) return result;
  const entityIds = [...entitySet];
  const ruleIds = [...ruleSet];
  const { rows } = await sql<{ legal_entity_id: string; rule_id: string; confirmed: string; overridden: string }>`
    WITH recent_proposals AS (
      SELECT payload, legal_entity_id
      FROM (
        SELECT payload, legal_entity_id,
          ROW_NUMBER() OVER (PARTITION BY legal_entity_id ORDER BY created_at DESC) as rn
        FROM ludy_kernel.proposal
        WHERE org_id = ${ctx.orgId}
          AND legal_entity_id = ANY(${entityIds}::uuid[])
          AND command = 'finance.purchase.record'
          AND status = 'executed'
          AND created_at >= NOW() - INTERVAL '180 days'
          AND jsonb_typeof(payload -> 'lines') = 'array'
      ) ranked
      WHERE rn <= 1000
    )
    SELECT
      p.legal_entity_id::text AS legal_entity_id,
      lower(COALESCE(l #>> '{accountRule,correctedRuleId}', l #>> '{accountRule,ruleId}')) AS rule_id,
      count(*) FILTER (WHERE l #>> '{accountRule,source}' = 'learned' AND lower(l #>> '{accountRule,ruleId}') = ANY(${ruleIds}::text[])) AS confirmed,
      count(*) FILTER (WHERE lower(l #>> '{accountRule,correctedRuleId}') = ANY(${ruleIds}::text[])) AS overridden
    FROM recent_proposals p
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(p.payload -> 'lines') = 'array' THEN p.payload -> 'lines' ELSE '[]'::jsonb END
    ) l
    WHERE (
        (l #>> '{accountRule,source}' = 'learned' AND lower(l #>> '{accountRule,ruleId}') = ANY(${ruleIds}::text[]))
        OR lower(l #>> '{accountRule,correctedRuleId}') = ANY(${ruleIds}::text[])
      )
    GROUP BY p.legal_entity_id, 2`.execute(ctx.trx);
  for (const row of rows) {
    if (!row.rule_id) continue;
    const entityKey = row.legal_entity_id.toLowerCase();
    let byRule = result.get(entityKey);
    if (!byRule) {
      byRule = {};
      result.set(entityKey, byRule);
    }
    byRule[row.rule_id.toLowerCase()] = {
      confirmed: Number(row.confirmed),
      overridden: Number(row.overridden),
    };
  }
  return result;
}

// How many whole days an expired proposal waited before it expired by org timeout (#876), the reason the Inbox shows;
// null when it was superseded by a newer proposal (#8317) or is not expired.
function expiredAfterDays(row: { status: string; created_at: Date; decided_at: Date | null; superseded_by?: string | null }): number | null {
  if (row.status !== 'expired' || !row.decided_at || row.superseded_by) return null;
  return Math.max(0, Math.floor((row.decided_at.getTime() - row.created_at.getTime()) / 86_400_000));
}

// Whether an AI agent asked for the proposal and whether an extraction run read it (#435). An agent's proposal has no
// extraction, so no invoice checks ran and the Inbox must not show it as matched.
const isNamedCoworkerKey = (value: string | null | undefined): value is NamedCoworkerKey =>
  typeof value === 'string' && (NAMED_COWORKER_KEYS as readonly string[]).includes(value);

function agentFields(
  row: { extraction_id: string | null; requested_by_agent: string | null; requested_by_grant?: string | null; mcp_client_name?: string | null; mcp_client_host?: string | null; mcp_coworker?: string | null },
  agentName: string | null,
) {
  const coworker = isNamedCoworkerKey(row.mcp_coworker) ? row.mcp_coworker : null;
  return {
    requestedByAgent: row.requested_by_agent ? { id: row.requested_by_agent, name: agentName ?? '' } : null,
    // An outside AI app connected over MCP asked for it (ADR-0051 decision 10): the client's self-declared name and the host it returns to, both stamped from the grant by the database, plus the owner/admin-linked org coworker key when set (#8293).
    requestedByMcp: row.requested_by_grant && row.mcp_client_name
      ? {
          client: plainLine(row.mcp_client_name, 120),
          host: plainLine(row.mcp_client_host ?? '', 253),
          ...(coworker !== null ? { coworker } : {}),
        }
      : null,
    extracted: row.extraction_id !== null,
  };
}

export const inboxList = defineQuery({
  name: 'kernel.inbox.list',
  input: z.object({
    status: zProposalStatus.optional(),
    sourceFlowId: zId.optional(),
    fromFlowOnly: z.boolean().optional(),
    ids: z.array(zId).max(200).optional(),
  }),
  access: ALL,
  handler: async (ctx, input) => {
    const countChecksSql = (status: 'fail' | 'warn') =>
      sql<string>`(SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload -> 'checks') = 'array' THEN payload -> 'checks' ELSE '[]'::jsonb END) c WHERE c ->> 'status' = ${status})`;
    let query = ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'kind', 'status', 'title', 'revision', 'duplicate_of', 'created_at', 'decided_at', 'superseded_by', 'extraction_id', 'requested_by_agent', 'requested_by_grant', 'mcp_client_name', 'mcp_client_host', 'mcp_coworker', 'source_flow_id', 'source_flow_run_id'])
      .select([
        sql<string | null>`(SELECT f.name FROM ludy_kernel.automation_flow f WHERE f.org_id = ludy_kernel.proposal.org_id AND f.id = ludy_kernel.proposal.source_flow_id)`.as('source_flow_name'),
        sql<string | null>`left(payload #>> '{seller,name}', 500)`.as('seller_name'),
        sql<boolean>`coalesce(payload ->> 'direction' = 'sale', false)`.as('is_sale'),
        sql<string | null>`left(payload #>> '{buyer,name}', 500)`.as('buyer_name'),
        // The legal entity the revision names (#1543), read as kernel.inbox.get reads it (revisionLegalEntity, #1625),
        // and the proposal's own (#1538): the entity of its reading or of its request, which an edit never moves (#1764).
        // Cut at 64 characters, which no longer value can make a uuid of.
        sql<string | null>`left(payload ->> 'legalEntityId', 64)`.as('named_entity'),
        'legal_entity_id',
        // A voucher (#327), general journal voucher (#888), employee advance request, and expense claim (#10103) keep their total and date at the top of their payload; a supplier payment keeps its amount at the top too (#5121).
        sql<string | null>`left(CASE WHEN kind IN (${VOUCHER_KIND}, ${JOURNAL_VOUCHER_KIND}, ${ADVANCE_REQUEST_KIND}, ${ADVANCE_REFUND_KIND}, ${EXPENSE_CLAIM_KIND}) THEN payload ->> 'total' WHEN kind = ${SUPPLIER_PAYMENT_KIND} THEN payload ->> 'amount' ELSE payload #>> '{invoice,total}' END, 30)`.as('total'),
        sql<string | null>`left(CASE WHEN kind IN (${VOUCHER_KIND}, ${JOURNAL_VOUCHER_KIND}, ${ADVANCE_REQUEST_KIND}, ${ADVANCE_REFUND_KIND}, ${EXPENSE_CLAIM_KIND}) THEN payload ->> 'date' ELSE payload #>> '{invoice,issueDate}' END, 10)`.as('issue_date'),
        // The requesting agent's name, read in the same org under the agent table's own row security (no cross-org read).
        sql<string | null>`(SELECT a.display_name FROM ludy_kernel.agent a WHERE a.org_id = ludy_kernel.proposal.org_id AND a.id = ludy_kernel.proposal.requested_by_agent)`.as('agent_name'),
        countChecksSql('fail').as('failed_checks'),
        countChecksSql('warn').as('warn_checks'),
        // The anomaly flags among them (#2380).
        sql<string>`(SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload -> 'checks') = 'array' THEN payload -> 'checks' ELSE '[]'::jsonb END) c WHERE c ->> 'id' LIKE ${ANOMALY_CHECK_PREFIX + '%'})`.as('anomaly_checks'),
        // The lines of an invoice proposal no rule matched (#2091), counted as countUnclassified counts them.
        sql<string>`(SELECT count(*) FROM jsonb_array_elements(CASE WHEN kind = ${PURCHASE_KIND} AND jsonb_typeof(payload -> 'lines') = 'array' THEN payload -> 'lines' ELSE '[]'::jsonb END) l WHERE l #>> '{accountRule,source}' = 'unclassified' OR COALESCE(l ->> 'account', l ->> 'debitAccount') = ${UNCLASSIFIED_ACCOUNT_CODE})`.as('unclassified_lines'),
        // The learned rules behind the lines' accounts and the lines no learned rule set (#2379), as ruleFields reads them.
        sql<string[]>`(SELECT coalesce(array_agg(DISTINCT l #>> '{accountRule,ruleId}'), '{}') FROM jsonb_array_elements(CASE WHEN kind = ${PURCHASE_KIND} AND jsonb_typeof(payload -> 'lines') = 'array' THEN payload -> 'lines' ELSE '[]'::jsonb END) l WHERE l #>> '{accountRule,source}' = 'learned' AND l #>> '{accountRule,ruleId}' IS NOT NULL)`.as('learned_rule_ids'),
        sql<string>`(SELECT count(*) FROM jsonb_array_elements(CASE WHEN kind = ${PURCHASE_KIND} AND jsonb_typeof(payload -> 'lines') = 'array' THEN payload -> 'lines' ELSE '[]'::jsonb END) l WHERE l #>> '{accountRule,source}' IS DISTINCT FROM 'learned')`.as('other_rule_lines'),
        // The cost tags the approval would post (#13204): a cash or bank voucher's line takes the voucher's own tag unless it names one or
        // opts out with null, as finance.voucher.record reads it; an invoice's or a journal voucher's line has only its own.
        sql<unknown>`(SELECT jsonb_agg(DISTINCT jsonb_build_object('kind', x.tag ->> 'kind', 'code', left(x.tag ->> 'code', 200))) FROM (SELECT CASE WHEN kind = ${VOUCHER_KIND} AND NOT (l ? 'costObject') THEN payload -> 'costObject' ELSE l -> 'costObject' END AS tag FROM jsonb_array_elements(CASE WHEN kind IN (${PURCHASE_KIND}, ${VOUCHER_KIND}, ${JOURNAL_VOUCHER_KIND}) AND jsonb_typeof(payload -> 'lines') = 'array' THEN payload -> 'lines' ELSE '[]'::jsonb END) l WHERE jsonb_typeof(l) = 'object') x WHERE jsonb_typeof(x.tag) = 'object')`.as('cost_objects'),
        // As the approval decides (kernel.proposal.approve): an invoice read from XML whose signature is not verified is
        // unverified, one read before #674 (no verification stored) included.
        sql<string | null>`left(CASE WHEN payload ->> 'extractionMethod' = 'einvoice_xml' AND coalesce(payload #>> '{signature,status}', '') <> 'verified' THEN 'unverified' ELSE payload #>> '{signature,status}' END, 20)`.as('signature_status'),
        // Extraction method and line rule provenance for deterministic confidence tiering (#8837).
        sql<string | null>`left(payload ->> 'extractionMethod', 30)`.as('extraction_method'),
        sql<unknown>`(SELECT coalesce(jsonb_agg(jsonb_build_object('source', l #>> '{accountRule,source}', 'ruleId', l #>> '{accountRule,ruleId}', 'scope', l #>> '{accountRule,scope}', 'matchKind', l #>> '{accountRule,matchKind}')), '[]'::jsonb) FROM jsonb_array_elements(CASE WHEN kind = ${PURCHASE_KIND} AND jsonb_typeof(payload -> 'lines') = 'array' THEN payload -> 'lines' ELSE '[]'::jsonb END) l WHERE l -> 'accountRule' IS NOT NULL)`.as('rule_sources'),
        // Currency context for deterministic high-value confidence caps (#12750): converted foreign invoices already hold
        // `invoice.total` in the org's book currency, while unconverted foreign invoices, supplier payments, and employee
        // advance proposals carry their own currency on the payload.
        sql<string | null>`left(btrim(CASE WHEN kind IN (${SUPPLIER_PAYMENT_KIND}, ${ADVANCE_REQUEST_KIND}, ${ADVANCE_REFUND_KIND}) THEN payload ->> 'currency' WHEN kind = ${PURCHASE_KIND} THEN payload #>> '{invoice,currency}' ELSE NULL END), 10)`.as('payload_currency'),
        sql<boolean>`coalesce(kind = ${PURCHASE_KIND} AND jsonb_typeof(payload #> '{invoice,foreign}') = 'object', false)`.as('has_converted_foreign'),
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .limit(200);
    // Read the org's disabled apps (ADR-0053 section 4) and immutable book currency (#12750) in one single
    // primary-key tenant lookup scoped by ctx.orgId (zero extra queries, zero N+1).
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['apps_off', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const off = tenant?.apps_off ?? [];
    const orgBookCurrency = normalizeCurrencyCode(tenant?.base_currency) ?? 'VND';
    if (off.length > 0) query = query.where(sql<boolean>`NOT (${proposalOfApp(off)})`);
    if (input.status) query = query.where('status', '=', input.status);
    if (input.ids !== undefined) {
      if (input.ids.length === 0) return [];
      query = query.where('id', 'in', input.ids);
    }
    if (input.sourceFlowId) query = query.where('source_flow_id', '=', input.sourceFlowId);
    else if (input.fromFlowOnly) query = query.where('source_flow_id', 'is not', null);
    const rows = await query.execute();
    // The posted ones whose recorded document a reversal voided (#165), asked of the finance module once for the page
    // (#2054), as kernel.inbox.get asks for one: the list must not show them as posted. The page holds at most 200 rows,
    // within the query's 1000 ids.
    const voided = await voidedProposals(
      ctx,
      rows.filter((row) => row.status === 'executed').map((row) => row.id),
    );
    const preparedRules = rows.map((row) => listedRuleFields(row.learned_rule_ids, row.other_rule_lines));
    const overrideStatsByEntity = await loadRuleOverrideStats(
      ctx,
      rows.map((row, idx) => ({
        legalEntityId: row.legal_entity_id,
        ruleIds: preparedRules[idx]?.learnedRuleIds ?? [],
      })),
    );
    return rows.map((row, idx) => {
      const isRedactedVyLyDraft = isRedactedVyLyDraftForRole(row.kind, ctx.role);
      const ruleInfo = preparedRules[idx] ?? { learnedRuleIds: [], otherRuleLines: 0 };
      const title = isRedactedVyLyDraft ? VY_LY_DRAFT_REDACTED_TITLE : row.title;
      const total = isRedactedVyLyDraft ? null : (row.total && zMoney.safeParse(row.total).success ? row.total : null);
      const issueDate = isRedactedVyLyDraft ? null : (row.issue_date && zLocalDate.safeParse(row.issue_date).success ? row.issue_date : null);
      const signatureStatus = row.kind === PURCHASE_KIND ? signatureStatusOf(row.signature_status) : null;
      const failedChecks = Number(row.failed_checks);
      const warnChecks = Number(row.warn_checks);
      const anomalyChecks = Number(row.anomaly_checks);
      const unclassifiedLines = Number(row.unclassified_lines);
      const agentInfo = agentFields(row, row.agent_name);
      const bookCurrency = resolveProposalConfidenceCurrency({
        kind: row.kind,
        orgBookCurrency,
        payloadCurrency: row.payload_currency,
        hasConvertedForeign: row.has_converted_foreign,
      });
      const confidence = evaluateProposalConfidence({
        kind: row.kind,
        extractionMethod: row.kind === PURCHASE_KIND ? row.extraction_method : null,
        signatureStatus,
        total,
        bookCurrency,
        failedChecks,
        warnChecks,
        anomalyChecks,
        unclassifiedLines,
        duplicateOf: row.duplicate_of,
        ruleSources: row.kind === PURCHASE_KIND ? parseLineRuleSources(row.rule_sources) : undefined,
        learnedRuleIds: ruleInfo.learnedRuleIds,
        otherRuleLines: ruleInfo.otherRuleLines,
        ruleOverrideStats: overrideStatsByEntity.get(row.legal_entity_id.toLowerCase()),
        extracted: agentInfo.extracted,
        requestedByAgent: agentInfo.requestedByAgent !== null,
        requestedByMcp: agentInfo.requestedByMcp !== null,
      });
      return {
        id: row.id,
        kind: row.kind,
        status: row.status,
        title,
        direction: row.kind === PURCHASE_KIND ? (row.is_sale ? ('sale' as const) : ('purchase' as const)) : null,
        // The revision the list shows, which a bulk approval names (it refuses a proposal edited since: STALE_REVISION).
        revision: row.revision,
        sellerName: row.seller_name,
        buyerName: row.kind === PURCHASE_KIND && row.is_sale ? row.buyer_name : null,
        legalEntityId: revisionLegalEntity(row.kind, row.named_entity, row.legal_entity_id),
        total,
        issueDate,
        failedChecks,
        warnChecks,
        anomalyChecks,
        unclassifiedLines,
        ...ruleInfo,
        ...costObjectFields(row.cost_objects),
        signatureStatus,
        duplicateOf: row.duplicate_of,
        createdAt: row.created_at.toISOString(),
        expiredAfterDays: expiredAfterDays(row),
        supersededBy: row.superseded_by ?? null,
        voided: voided.has(row.id),
        confidenceTier: confidence.tier,
        confidenceScore: confidence.score,
        confidenceReasons: confidence.reasons,
        ...(row.source_flow_id
          ? {
              sourceFlowId: row.source_flow_id,
              sourceFlowRunId: row.source_flow_run_id ?? null,
              sourceFlowName: row.source_flow_name ?? null,
            }
          : {}),
        ...agentInfo,
      };
    });
  },
});

async function readInboxFile(ctx: QueryContext, fileId: string) {
  const f = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select(['id', 'filename', 'content_type', 'size_bytes'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', fileId)
    .executeTakeFirst();
  return f ? { id: f.id, filename: f.filename, contentType: f.content_type, sizeBytes: f.size_bytes } : null;
}

export const inboxGet = defineQuery({
  name: 'kernel.inbox.get',
  input: z.object({ id: zId }),
  access: ALL,
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .selectAll()
      .select(sql<string | null>`pg_catalog.to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('decided_at_iso'))
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
    const file = row.source_file_id ? await readInboxFile(ctx, row.source_file_id) : null;
    const result = row.result as {
      documentId?: string;
      journalEntryId?: string;
      postingDate?: unknown;
      reversedEntryId?: string;
      voidedDocumentId?: string;
      voucherId?: string;
      code?: unknown;
    } | null;
    // The same decision kernel.proposal.approve (and finance.voucher.record for recurring template editors) makes
    // (without its locks), so the Inbox shows Approve only to users the server will accept.
    const effectiveRow = await withRecurringTemplateCoAuthors(ctx.trx, ctx.orgId, row.id, row);
    const approval = await decideApproval(ctx.trx, ctx.orgId, ctx.actor, effectiveRow, { lock: false });
    const editor = ctx.actor.type === 'user' && ctx.role !== null && EDITOR_ROLES.includes(ctx.role);
    // The file's newest extraction run, and the run this revision was read from (issue #40). While a re-extraction
    // is in flight, approve, edit and reject are refused (EXTRACTION_PENDING), so they are not offered.
    const latest = file ? await latestExtraction(ctx, file.id) : undefined;
    const own = row.extraction_id
      ? await ctx.trx
          .selectFrom('ludy_kernel.extraction')
          .select(['version', 'file_id', extractionCreatedAtIso.as('created_at_iso')])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.extraction_id)
          .executeTakeFirst()
      : undefined;
    // The revision was read from another file than the source file: the original XML of an invoice first read from a PDF
    // took the proposal's place (#2269). That file's re-reading holds decisions too, and reading the source file again is
    // refused, so it is not offered.
    const readElsewhere = own !== undefined && file !== null && own.file_id !== file.id;
    const readFromFile = readElsewhere ? await readInboxFile(ctx, own.file_id) : null;
    const originalRun = readElsewhere ? await latestExtraction(ctx, own.file_id) : undefined;
    const reading = latest?.inFlight === true || originalRun?.inFlight === true;
    // The run the screen reports: the latest run of the file the current revision was read from (the original XML
    // after a PDF->XML upgrade #2269, else the source file), so `version` and `proposalVersion` always belong to the
    // same file (#2326). Once an upgraded proposal has been decided, re-reading its initial PDF is allowed again: if
    // that post-decision PDF re-read is in flight, went stale, or failed (while no XML re-read is in flight), surface
    // it with `proposalVersion: null`, while keeping any earlier pre-upgrade PDF failure hidden behind `originalRun`.
    const latestFailedOrStale =
      latest !== undefined && (latest.status === 'failed' || (latest.status === 'pending' && !latest.inFlight));
    const pdfAfterDecision =
      readElsewhere &&
      row.status !== 'pending' &&
      latest !== undefined &&
      (latest.inFlight ||
        (latestFailedOrStale &&
          originalRun?.inFlight !== true &&
          own !== undefined &&
          latest.createdAtIso > own.created_at_iso &&
          (row.decided_at_iso === null || latest.createdAtIso >= row.decided_at_iso) &&
          (originalRun === undefined || latest.createdAtIso > originalRun.createdAtIso)));
    const shown = readElsewhere ? (pdfAfterDecision ? latest : originalRun) : latest;
    const proposalVersion = readElsewhere && pdfAfterDecision ? null : (own?.version ?? null);
    // Reading the source file again is refused only while the proposal waits for a decision; once decided, a new reading of
    // it is allowed as for any proposal.
    const originalHolds = readElsewhere && row.status === 'pending';
    // kernel.file.reextract acts on the file's newest proposal, so only that one offers it.
    const newest = file
      ? await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('source_file_id', '=', file.id)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst()
      : undefined;
    const agent = row.requested_by_agent
      ? await ctx.trx.selectFrom('ludy_kernel.agent').select('display_name').where('org_id', '=', ctx.orgId).where('id', '=', row.requested_by_agent).executeTakeFirst()
      : undefined;
    const canChange = row.status === 'pending' && editor && !reading;
    // An expired proposal (#876): the one asked for again from it, if any, and whether the caller may ask for it again,
    // by the same checks kernel.proposal.resubmit makes.
    const resubmittedAs =
      row.status === 'expired' && row.superseded_by === null
        ? ((await ctx.trx.selectFrom('ludy_kernel.proposal').select('id').where('org_id', '=', ctx.orgId).where('resubmitted_from', '=', row.id).executeTakeFirst())?.id ?? null)
        : null;
    const recurringSuperseded =
      row.status === 'expired' && row.superseded_by === null && row.command === 'finance.voucher.record' && resubmittedAs === null
        ? Boolean(
            (
              await sql<{ proposal_id: string }>`
                SELECT g2.proposal_id
                FROM ludy_finance.recurring_expense_generation g1
                INNER JOIN ludy_finance.recurring_expense_generation g2
                  ON g2.org_id = g1.org_id
                 AND g2.legal_entity_id = g1.legal_entity_id
                 AND g2.template_id = g1.template_id
                 AND g2.period_ym = g1.period_ym
                INNER JOIN ludy_kernel.proposal pr
                  ON pr.org_id = g2.org_id AND pr.id = g2.proposal_id
                WHERE g1.org_id = ${ctx.orgId}::uuid
                  AND g1.proposal_id = ${row.id}::uuid
                  AND g1.template_id IS NOT NULL
                  AND pr.status IN ('pending', 'approved', 'executed')
                LIMIT 1`.execute(ctx.trx)
            ).rows[0],
          )
        : false;
    const source = resubmitSource(row);
    const canResubmit =
      row.status === 'expired' &&
      editor &&
      ctx.actor.type === 'user' &&
      resubmittedAs === null &&
      !recurringSuperseded &&
      source !== null &&
      mayResubmit(row, ctx.actor.userId) &&
      (source === 'request' || (newest?.id === row.id && !reading));
    // The purchase this proposal recorded was voided by a reversal (#165); its file may then be read again.
    const voided = await executedButVoided(ctx, row);
    const newestReopened = newest?.id === row.id ? voided : await executedButVoided(ctx, newest);
    // The originals (XML) that arrived after this invoice was posted (#2320): the runs that name it as the proposal they
    // are the evidence of, newest first, with the seal result their run kept (read defensively).
    const originalRuns =
      row.status === 'executed'
        ? await ctx.trx
            .selectFrom('ludy_kernel.extraction as x')
            .innerJoin('ludy_kernel.file as of', (join) => join.onRef('of.org_id', '=', 'x.org_id').onRef('of.id', '=', 'x.file_id'))
            .select(['of.id as file_id', 'of.filename', 'x.created_at', 'x.original_differs', sql<unknown>`x.result -> 'signature'`.as('signature')])
            .where('x.org_id', '=', ctx.orgId)
            .where('x.original_of_proposal_id', '=', row.id)
            // The ones that differ first, so a flood of matching files cannot push the warning off the screen.
            .orderBy('x.original_differs', 'desc')
            .orderBy('x.created_at', 'desc')
            .orderBy('x.id', 'desc')
            .limit(20)
            .execute()
        : [];
    const engage =
      (ctx.role === 'owner' || ctx.role === 'admin') && isEngageCardKind(row.kind)
        ? engageViewOf(
            row.kind,
            row.command,
            row.payload,
            await engageAboutOf(ctx.trx, ctx.orgId, row.command, row.payload, ctx.query, row.status),
            await engageExtraFieldsOf(ctx.trx, ctx.orgId, row.command, row.payload),
          )
        : null;
    const journalVoucher = parseJournalVoucher(row.kind, row.command, row.payload);
    // Supplier bank account metadata is strictly owner/admin only (matching engage), never exposed to member or viewer roles.
    const parsedSupplierPayment = ctx.role === 'owner' || ctx.role === 'admin' ? parseSupplierPayment(row.kind, row.payload) : null;
    const supplierParty = parsedSupplierPayment
      ? await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select('name')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', parsedSupplierPayment.partyId.toLowerCase())
          .executeTakeFirst()
      : undefined;
    // Vy -> Ly draft action proposals expose itemized party names, amounts, and titles strictly to owner/admin reviewers (#13376, #14310).
    const isAdmin = isVyLyDraftAdmin(ctx.role);
    const parsedVyLyDraft = isAdmin ? parseVyLyDraft(row.kind, row.payload) : null;
    let vyLyDraftPreview: InboxVyLyDraftPreview | null = null;
    if (parsedVyLyDraft) {
      if (parsedVyLyDraft.draftType === 'ar_reminder_drafts') {
        const partyIds = [...new Set(parsedVyLyDraft.items.map((item) => item.partyId.toLowerCase()))];
        const partyRows =
          partyIds.length > 0
            ? await ctx.trx
                .selectFrom('ludy_kernel.party')
                .select(['id', 'name'])
                .where('org_id', '=', ctx.orgId)
                .where(sql<boolean>`id = ANY(${sql.val(partyIds)}::uuid[])`)
                .execute()
            : [];
        const partyNameById = new Map(partyRows.map((p) => [p.id.toLowerCase(), p.name]));
        vyLyDraftPreview = {
          draftType: 'ar_reminder_drafts',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          stage: parsedVyLyDraft.stage,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            partyId: item.partyId.toLowerCase(),
            partyName: partyNameById.get(item.partyId.toLowerCase()) ?? null,
            stage: item.stage,
            level: item.level,
            invoiceCount: item.invoiceCount,
            total: item.total,
            currency: item.currency,
            note: item.note,
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'ap_payout_batch_draft') {
        const partyIds = [...new Set(parsedVyLyDraft.items.map((item) => item.partyId.toLowerCase()))];
        const partyRows =
          partyIds.length > 0
            ? await ctx.trx
                .selectFrom('ludy_kernel.party')
                .select(['id', 'name'])
                .where('org_id', '=', ctx.orgId)
                .where(sql<boolean>`id = ANY(${sql.val(partyIds)}::uuid[])`)
                .execute()
            : [];
        const partyNameById = new Map(partyRows.map((p) => [p.id.toLowerCase(), p.name]));
        vyLyDraftPreview = {
          draftType: 'ap_payout_batch_draft',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            supplierPaymentId: item.supplierPaymentId.toLowerCase(),
            purchaseDocumentId: item.purchaseDocumentId.toLowerCase(),
            partyId: item.partyId.toLowerCase(),
            partyName: partyNameById.get(item.partyId.toLowerCase()) ?? null,
            invoiceNumber: item.invoiceNumber,
            dueDate: item.dueDate,
            amount: item.amount,
            currency: item.currency,
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'tax_risk_audit_brief') {
        vyLyDraftPreview = {
          draftType: 'tax_risk_audit_brief',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          month: parsedVyLyDraft.month,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          hasData: parsedVyLyDraft.hasData,
          score: parsedVyLyDraft.score,
          riskBand: parsedVyLyDraft.riskBand,
          highCount: parsedVyLyDraft.highCount,
          mediumCount: parsedVyLyDraft.mediumCount,
          lowCount: parsedVyLyDraft.lowCount,
          hardBlockers: parsedVyLyDraft.hardBlockers,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            pair: item.pair,
            code: item.code,
            severity: item.severity,
            hardBlocker: item.hardBlocker,
            count: item.count,
            amount: item.amount,
            explanationDraft: item.explanationDraft,
            checklist: item.checklist,
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'recurring_expense_draft_pack') {
        vyLyDraftPreview = {
          draftType: 'recurring_expense_draft_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          month: parsedVyLyDraft.month,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          missingBillCount: parsedVyLyDraft.missingBillCount,
          priceSpikeCount: parsedVyLyDraft.priceSpikeCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            templateId: item.templateId.toLowerCase(),
            expenseAccount: item.expenseAccount,
            cashAccount: item.cashAccount,
            voucherType: item.voucherType,
            voucherDate: item.voucherDate,
            expectedAmount: item.expectedAmount,
            postedAmount: item.postedAmount,
            varianceAmount: item.varianceAmount,
            varianceStatus: item.varianceStatus,
            generationStatus: item.generationStatus,
            currency: item.currency,
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'vat_tie_audit_brief') {
        vyLyDraftPreview = {
          draftType: 'vat_tie_audit_brief',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          period: parsedVyLyDraft.period,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          hasData: parsedVyLyDraft.hasData,
          indicator22: parsedVyLyDraft.indicator22,
          indicator24: parsedVyLyDraft.indicator24,
          indicator35: parsedVyLyDraft.indicator35,
          inputTie: {
            working: parsedVyLyDraft.inputTie.working,
            ledger: parsedVyLyDraft.inputTie.ledger,
            difference: parsedVyLyDraft.inputTie.difference,
          },
          outputTie: {
            working: parsedVyLyDraft.outputTie.working,
            ledger: parsedVyLyDraft.outputTie.ledger,
            difference: parsedVyLyDraft.outputTie.difference,
          },
          hasMismatch: parsedVyLyDraft.hasMismatch,
          inputInvoiceCount: parsedVyLyDraft.inputInvoiceCount,
          outputInvoiceCount: parsedVyLyDraft.outputInvoiceCount,
          flaggedCount: parsedVyLyDraft.flaggedCount,
          lateSalesCount: parsedVyLyDraft.lateSalesCount,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            documentId: item.documentId.toLowerCase(),
            direction: item.direction,
            series: item.series,
            number: item.number,
            issueDate: item.issueDate,
            vatAmount: item.vatAmount,
            warnings: [...item.warnings],
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'bank_unmatched_triage_pack') {
        vyLyDraftPreview = {
          draftType: 'bank_unmatched_triage_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          bankAccount: parsedVyLyDraft.bankAccount,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          totalOpenCount: parsedVyLyDraft.totalOpenCount,
          suggestedCount: parsedVyLyDraft.suggestedCount,
          ambiguousCount: parsedVyLyDraft.ambiguousCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            bankLineId: item.bankLineId.toLowerCase(),
            bankAccount: item.bankAccount,
            date: item.date,
            direction: item.direction,
            amount: item.amount,
            currency: item.currency,
            ambiguous: item.ambiguous,
            regime: item.regime,
            suggestionSource: item.suggestionSource,
            suggestedAccountCode: item.suggestedAccountCode,
            suggestedAccountName: item.suggestedAccountName,
            confidenceTier: item.confidenceTier,
            confidenceScore: item.confidenceScore,
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'books_health_and_unusual_entries_pack') {
        vyLyDraftPreview = {
          draftType: 'books_health_and_unusual_entries_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          month: parsedVyLyDraft.month,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          localizationPack: parsedVyLyDraft.localizationPack,
          hasData: parsedVyLyDraft.hasData,
          score: parsedVyLyDraft.score,
          band: parsedVyLyDraft.band,
          priorityHintCode: parsedVyLyDraft.priorityHintCode,
          priorityHintText: parsedVyLyDraft.priorityHintText,
          receivedPendingReview: parsedVyLyDraft.receivedPendingReview,
          overdueCount: parsedVyLyDraft.overdueCount,
          checks: parsedVyLyDraft.checks.map((check) => ({
            key: check.key,
            count: check.count,
            severity: check.severity,
            weightDeducted: check.weightDeducted,
            maxWeight: check.maxWeight,
            recoverablePoints: check.recoverablePoints,
          })),
          unusualMoreHits: parsedVyLyDraft.unusualMoreHits,
          unusualReviewedCount: parsedVyLyDraft.unusualReviewedCount,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
          items: parsedVyLyDraft.items.map((item) => ({
            rule: item.rule,
            entryId: item.entryId.toLowerCase(),
            entryDate: item.entryDate,
            sourceKind: item.sourceKind,
            amount: item.amount,
            accountCode: item.accountCode,
            accountName: item.accountName,
            groupAmount: item.groupAmount,
            usual: item.usual,
            historyCount: item.historyCount,
            ratio: item.ratio,
            direction: item.direction,
            basis: item.basis,
            day: item.day,
            control: item.control,
            otherEntryId: item.otherEntryId ? item.otherEntryId.toLowerCase() : null,
            otherEntryDate: item.otherEntryDate,
          })),
        };
      } else if (parsedVyLyDraft.draftType === 'bad_debt_and_cash_forecast_pack') {
        vyLyDraftPreview = {
          draftType: 'bad_debt_and_cash_forecast_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          regime: parsedVyLyDraft.regime,
          badDebt: {
            expenseAccount: parsedVyLyDraft.badDebt.expenseAccount,
            provisionAccount: parsedVyLyDraft.badDebt.provisionAccount,
            ruleSource: parsedVyLyDraft.badDebt.ruleSource,
            ruleExpired: parsedVyLyDraft.badDebt.ruleExpired,
            overdueTotal: parsedVyLyDraft.badDebt.overdueTotal,
            undatedReceivables: parsedVyLyDraft.badDebt.undatedReceivables,
            requiredProvision: parsedVyLyDraft.badDebt.requiredProvision,
            bookedProvision: parsedVyLyDraft.badDebt.bookedProvision,
            provisionDifference: parsedVyLyDraft.badDebt.provisionDifference,
            provisionKind: parsedVyLyDraft.badDebt.provisionKind,
            truncated: parsedVyLyDraft.badDebt.truncated,
            buckets: parsedVyLyDraft.badDebt.buckets.map((bucket) => ({
              band: bucket.band,
              invoiceCount: bucket.invoiceCount,
              amountDue: bucket.amountDue,
              referencePercent: bucket.referencePercent,
              requiredProvision: bucket.requiredProvision,
            })),
          },
          cashForecast: {
            openingCash: parsedVyLyDraft.cashForecast.openingCash,
            day30Balance: parsedVyLyDraft.cashForecast.day30Balance,
            day60Balance: parsedVyLyDraft.cashForecast.day60Balance,
            day90Balance: parsedVyLyDraft.cashForecast.day90Balance,
            lowDate: parsedVyLyDraft.cashForecast.lowDate,
            lowBalance: parsedVyLyDraft.cashForecast.lowBalance,
            shortfallAmount: parsedVyLyDraft.cashForecast.shortfallAmount,
            overdueReceiptsNotCounted: parsedVyLyDraft.cashForecast.overdueReceiptsNotCounted,
            unlinkedReceivablesNotCounted: parsedVyLyDraft.cashForecast.unlinkedReceivablesNotCounted,
            includeTaxEstimates: parsedVyLyDraft.cashForecast.includeTaxEstimates,
            hasDipAlert: parsedVyLyDraft.cashForecast.hasDipAlert,
            truncated: parsedVyLyDraft.cashForecast.truncated,
            shortfallWeeks: parsedVyLyDraft.cashForecast.shortfallWeeks.map((week) => ({
              week: week.week,
              startDate: week.startDate,
              endDate: week.endDate,
              minBalance: week.minBalance,
              minDate: week.minDate,
              shortfall: week.shortfall,
            })),
          },
          reviewBrief: parsedVyLyDraft.reviewBrief,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
        };
      } else if (parsedVyLyDraft.draftType === 'cit_evidence_and_expense_variance_pack') {
        vyLyDraftPreview = {
          draftType: 'cit_evidence_and_expense_variance_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          period: parsedVyLyDraft.period,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          regime: parsedVyLyDraft.regime,
          citEvidence: {
            monthsCovered: [...parsedVyLyDraft.citEvidence.monthsCovered],
            scannedDocumentCount: parsedVyLyDraft.citEvidence.scannedDocumentCount,
            flaggedInvoiceCount: parsedVyLyDraft.citEvidence.flaggedInvoiceCount,
            completeInvoiceCount: parsedVyLyDraft.citEvidence.completeInvoiceCount,
            pendingReviewInvoiceCount: parsedVyLyDraft.citEvidence.pendingReviewInvoiceCount,
            waitingClientInvoiceCount: parsedVyLyDraft.citEvidence.waitingClientInvoiceCount,
            incompleteInvoiceCount: parsedVyLyDraft.citEvidence.incompleteInvoiceCount,
            totalRequiredItems: parsedVyLyDraft.citEvidence.totalRequiredItems,
            uploadedItemCount: parsedVyLyDraft.citEvidence.uploadedItemCount,
            receivedPendingReviewItemCount: parsedVyLyDraft.citEvidence.receivedPendingReviewItemCount,
            waitingClientItemCount: parsedVyLyDraft.citEvidence.waitingClientItemCount,
            missingItemCount: parsedVyLyDraft.citEvidence.missingItemCount,
            totalCitExposure: parsedVyLyDraft.citEvidence.totalCitExposure,
            citRate: parsedVyLyDraft.citEvidence.citRate,
            sourceTruncated: parsedVyLyDraft.citEvidence.sourceTruncated,
            categories: parsedVyLyDraft.citEvidence.categories.map((cat) => ({
              category: cat.category,
              invoiceCount: cat.invoiceCount,
            })),
          },
          expenseVariance: {
            month: parsedVyLyDraft.expenseVariance.month,
            previousMonth: parsedVyLyDraft.expenseVariance.previousMonth,
            thresholdAmount: parsedVyLyDraft.expenseVariance.thresholdAmount,
            thresholdPercent: parsedVyLyDraft.expenseVariance.thresholdPercent,
            missingPrevious: parsedVyLyDraft.expenseVariance.missingPrevious,
            missingAverage: parsedVyLyDraft.expenseVariance.missingAverage,
            moreFlagged: parsedVyLyDraft.expenseVariance.moreFlagged,
            lines: parsedVyLyDraft.expenseVariance.lines.map((line) => ({
              accountCode: line.accountCode,
              accountName: line.accountName,
              amount: line.amount,
              basisAmount: line.basisAmount,
              changeAmount: line.changeAmount,
              percent: line.percent,
              direction: line.direction,
              against: line.against,
              isNew: line.isNew,
              vouchers: line.vouchers,
            })),
          },
          reviewBrief: parsedVyLyDraft.reviewBrief,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
        };
      } else if (parsedVyLyDraft.draftType === 'working_capital_and_inventory_health_pack') {
        vyLyDraftPreview = {
          draftType: 'working_capital_and_inventory_health_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          period: parsedVyLyDraft.period,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          regime: parsedVyLyDraft.regime,
          workingCapital: {
            periodDays: parsedVyLyDraft.workingCapital.periodDays,
            dsoDays: parsedVyLyDraft.workingCapital.dsoDays,
            dpoDays: parsedVyLyDraft.workingCapital.dpoDays,
            dioDays: parsedVyLyDraft.workingCapital.dioDays,
            netWorkingCapitalGapDays: parsedVyLyDraft.workingCapital.netWorkingCapitalGapDays,
            cashConversionCycleDays: parsedVyLyDraft.workingCapital.cashConversionCycleDays,
            cccIncludesInventory: parsedVyLyDraft.workingCapital.cccIncludesInventory,
            dpoDenominatorSource: parsedVyLyDraft.workingCapital.dpoDenominatorSource,
            closingAr: parsedVyLyDraft.workingCapital.closingAr,
            closingAp: parsedVyLyDraft.workingCapital.closingAp,
            arOverdueTotal: parsedVyLyDraft.workingCapital.arOverdueTotal,
            arOverdueSharePct: parsedVyLyDraft.workingCapital.arOverdueSharePct,
            apOverdueTotal: parsedVyLyDraft.workingCapital.apOverdueTotal,
            apOverdueSharePct: parsedVyLyDraft.workingCapital.apOverdueSharePct,
            concentration: {
              customerArTop1SharePct: parsedVyLyDraft.workingCapital.concentration.customerArTop1SharePct,
              customerArTop3SharePct: parsedVyLyDraft.workingCapital.concentration.customerArTop3SharePct,
              customerArFlagReason: parsedVyLyDraft.workingCapital.concentration.customerArFlagReason,
              customerArPartyCount: parsedVyLyDraft.workingCapital.concentration.customerArPartyCount,
              customerRevenueTop1SharePct: parsedVyLyDraft.workingCapital.concentration.customerRevenueTop1SharePct,
              customerRevenueTop3SharePct: parsedVyLyDraft.workingCapital.concentration.customerRevenueTop3SharePct,
              customerRevenueFlagReason: parsedVyLyDraft.workingCapital.concentration.customerRevenueFlagReason,
              customerRevenuePartyCount: parsedVyLyDraft.workingCapital.concentration.customerRevenuePartyCount,
              supplierApTop1SharePct: parsedVyLyDraft.workingCapital.concentration.supplierApTop1SharePct,
              supplierApTop3SharePct: parsedVyLyDraft.workingCapital.concentration.supplierApTop3SharePct,
              supplierApFlagReason: parsedVyLyDraft.workingCapital.concentration.supplierApFlagReason,
              supplierApPartyCount: parsedVyLyDraft.workingCapital.concentration.supplierApPartyCount,
              anyHighConcentration: parsedVyLyDraft.workingCapital.concentration.anyHighConcentration,
            },
            watchlist: {
              totalCount: parsedVyLyDraft.workingCapital.watchlist.totalCount,
              criticalCount: parsedVyLyDraft.workingCapital.watchlist.criticalCount,
              marginPressureCount: parsedVyLyDraft.workingCapital.watchlist.marginPressureCount,
              totalOverdue: parsedVyLyDraft.workingCapital.watchlist.totalOverdue,
              truncated: parsedVyLyDraft.workingCapital.watchlist.truncated,
            },
            truncated: parsedVyLyDraft.workingCapital.truncated,
          },
          inventoryHealth: {
            costingMethod: parsedVyLyDraft.inventoryHealth.costingMethod,
            glInventoryGross: parsedVyLyDraft.inventoryHealth.glInventoryGross,
            glInventoryNet: parsedVyLyDraft.inventoryHealth.glInventoryNet,
            existingProvision: parsedVyLyDraft.inventoryHealth.existingProvision,
            negative2294Anomaly: parsedVyLyDraft.inventoryHealth.negative2294Anomaly,
            glSubledgerMismatch: parsedVyLyDraft.inventoryHealth.glSubledgerMismatch,
            reconciliationGap156: parsedVyLyDraft.inventoryHealth.reconciliationGap156,
            waitingShortage1381: parsedVyLyDraft.inventoryHealth.waitingShortage1381,
            dioDays: parsedVyLyDraft.inventoryHealth.dioDays,
            positiveSkuCount: parsedVyLyDraft.inventoryHealth.positiveSkuCount,
            positiveStockValue: parsedVyLyDraft.inventoryHealth.positiveStockValue,
            slowDeadTotalCount: parsedVyLyDraft.inventoryHealth.slowDeadTotalCount,
            slowDeadTotalValue: parsedVyLyDraft.inventoryHealth.slowDeadTotalValue,
            stagnantAndDeadValue: parsedVyLyDraft.inventoryHealth.stagnantAndDeadValue,
            dead180PlusValue: parsedVyLyDraft.inventoryHealth.dead180PlusValue,
            neverSoldCount: parsedVyLyDraft.inventoryHealth.neverSoldCount,
            neverSoldValue: parsedVyLyDraft.inventoryHealth.neverSoldValue,
            slow6089Count: parsedVyLyDraft.inventoryHealth.slow6089Count,
            slow6089Value: parsedVyLyDraft.inventoryHealth.slow6089Value,
            stagnant90179Count: parsedVyLyDraft.inventoryHealth.stagnant90179Count,
            stagnant90179Value: parsedVyLyDraft.inventoryHealth.stagnant90179Value,
            dead180PlusCount: parsedVyLyDraft.inventoryHealth.dead180PlusCount,
            cogsHealthStatus: parsedVyLyDraft.inventoryHealth.cogsHealthStatus,
            negativeStockCount: parsedVyLyDraft.inventoryHealth.negativeStockCount,
            unpricedCount: parsedVyLyDraft.inventoryHealth.unpricedCount,
            estimatedUnderstatedCogs: parsedVyLyDraft.inventoryHealth.estimatedUnderstatedCogs,
            unpostedProvisionalCogs: parsedVyLyDraft.inventoryHealth.unpostedProvisionalCogs,
            unclosedMonthCount: parsedVyLyDraft.inventoryHealth.unclosedMonthCount,
            provision: {
              legalCitationId: parsedVyLyDraft.inventoryHealth.provision.legalCitationId,
              proposalTag: parsedVyLyDraft.inventoryHealth.provision.proposalTag,
              hasPendingProposal: parsedVyLyDraft.inventoryHealth.provision.hasPendingProposal,
              expenseAccount: parsedVyLyDraft.inventoryHealth.provision.expenseAccount,
              provisionAccount: parsedVyLyDraft.inventoryHealth.provision.provisionAccount,
              existingBalance: parsedVyLyDraft.inventoryHealth.provision.existingBalance,
              stagnantAndDeadValue: parsedVyLyDraft.inventoryHealth.provision.stagnantAndDeadValue,
              dead180PlusValue: parsedVyLyDraft.inventoryHealth.provision.dead180PlusValue,
              readyForProposal: parsedVyLyDraft.inventoryHealth.provision.readyForProposal,
              periodLockedForAsOf: parsedVyLyDraft.inventoryHealth.provision.periodLockedForAsOf,
              hasNegativeStock: parsedVyLyDraft.inventoryHealth.provision.hasNegativeStock,
              hasUnpricedMoves: parsedVyLyDraft.inventoryHealth.provision.hasUnpricedMoves,
              hasUnclosedPriorPeriods: parsedVyLyDraft.inventoryHealth.provision.hasUnclosedPriorPeriods,
              hasWaitingShortage1381: parsedVyLyDraft.inventoryHealth.provision.hasWaitingShortage1381,
              negative2294Anomaly: parsedVyLyDraft.inventoryHealth.provision.negative2294Anomaly,
            },
            itemsScanned: parsedVyLyDraft.inventoryHealth.itemsScanned,
            itemsTruncated: parsedVyLyDraft.inventoryHealth.itemsTruncated,
          },
          reviewBrief: parsedVyLyDraft.reviewBrief,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
        };
      } else if (parsedVyLyDraft.draftType === 'tax_filing_and_purchase_reconcile_pack') {
        vyLyDraftPreview = {
          draftType: 'tax_filing_and_purchase_reconcile_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          period: parsedVyLyDraft.period,
          citQuarter: parsedVyLyDraft.citQuarter,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          localizationPack: parsedVyLyDraft.localizationPack,
          regime: parsedVyLyDraft.regime,
          vnTaxScanSkipped: parsedVyLyDraft.vnTaxScanSkipped,
          missingInvoices: {
            skippedReason: parsedVyLyDraft.missingInvoices.skippedReason,
            periodsScanned: parsedVyLyDraft.missingInvoices.periodsScanned,
            periodsSkippedTooLarge: parsedVyLyDraft.missingInvoices.periodsSkippedTooLarge,
            listDoneCount: parsedVyLyDraft.missingInvoices.listDoneCount,
            missingCount: parsedVyLyDraft.missingInvoices.missingCount,
            missingTotal: parsedVyLyDraft.missingInvoices.missingTotal,
            missingTotalUnknownCount: parsedVyLyDraft.missingInvoices.missingTotalUnknownCount,
          },
          citEstimate: {
            skippedReason: parsedVyLyDraft.citEstimate.skippedReason,
            quarterEnded: parsedVyLyDraft.citEstimate.quarterEnded,
            profitYtd: parsedVyLyDraft.citEstimate.profitYtd,
            profitQuarter: parsedVyLyDraft.citEstimate.profitQuarter,
            ratePercent: parsedVyLyDraft.citEstimate.ratePercent,
            estimateYtd: parsedVyLyDraft.citEstimate.estimateYtd,
            estimateQuarter: parsedVyLyDraft.citEstimate.estimateQuarter,
            booked3334YearCredit: parsedVyLyDraft.citEstimate.booked3334YearCredit,
            booked3334Balance: parsedVyLyDraft.citEstimate.booked3334Balance,
            priorYearTrueUps: parsedVyLyDraft.citEstimate.priorYearTrueUps,
            toBook: parsedVyLyDraft.citEstimate.toBook,
          },
          fct: {
            skippedReason: parsedVyLyDraft.fct.skippedReason,
            draftCount: parsedVyLyDraft.fct.draftCount,
            postedCount: parsedVyLyDraft.fct.postedCount,
            voidedCount: parsedVyLyDraft.fct.voidedCount,
            assessedTaxTotal: parsedVyLyDraft.fct.assessedTaxTotal,
            assessedCitTotal: parsedVyLyDraft.fct.assessedCitTotal,
            assessedVatTotal: parsedVyLyDraft.fct.assessedVatTotal,
            unassessedCandidateCount: parsedVyLyDraft.fct.unassessedCandidateCount,
            unassessedCandidateTotal: parsedVyLyDraft.fct.unassessedCandidateTotal,
            filingStatus: parsedVyLyDraft.fct.filingStatus,
          },
          receipts: {
            storedKindCount: parsedVyLyDraft.receipts.storedKindCount,
            totalKindCount: 7,
            statuses: parsedVyLyDraft.receipts.statuses.map((s) => ({
              returnKind: s.returnKind,
              basisPeriod: s.basisPeriod,
              status: s.status,
              receiptCount: s.receiptCount,
              latestSubmittedOn: s.latestSubmittedOn,
            })),
          },
          reviewBrief: parsedVyLyDraft.reviewBrief,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
        };
      } else if (parsedVyLyDraft.draftType === 'close_intelligence_and_cap_guard_pack') {
        vyLyDraftPreview = {
          draftType: 'close_intelligence_and_cap_guard_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          month: parsedVyLyDraft.month,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          localizationPack: parsedVyLyDraft.localizationPack,
          regime: parsedVyLyDraft.regime,
          varianceMemo: {
            status: parsedVyLyDraft.varianceMemo.status,
            hasData: parsedVyLyDraft.varianceMemo.hasData,
            skippedReason: parsedVyLyDraft.varianceMemo.skippedReason,
            materialCount: parsedVyLyDraft.varianceMemo.materialCount,
            moderateCount: parsedVyLyDraft.varianceMemo.moderateCount,
            alignedCount: parsedVyLyDraft.varianceMemo.alignedCount,
            zeroBaselineCount: parsedVyLyDraft.varianceMemo.zeroBaselineCount,
            missingSourceCount: parsedVyLyDraft.varianceMemo.missingSourceCount,
            totalCount: parsedVyLyDraft.varianceMemo.totalCount,
            maxAbsDeltaAmount: parsedVyLyDraft.varianceMemo.maxAbsDeltaAmount,
            flaggedItems: parsedVyLyDraft.varianceMemo.flaggedItems.map((item) => ({
              lineKey: item.lineKey,
              category: item.category,
              materiality: item.materiality,
              sourceStatus: item.sourceStatus,
              taxOrBaselineAmount: item.taxOrBaselineAmount,
              glOrCurrentAmount: item.glOrCurrentAmount,
              deltaAmount: item.deltaAmount,
              deltaPct: item.deltaPct,
            })),
          },
          cashflowTaxTrends: {
            status: parsedVyLyDraft.cashflowTaxTrends.status,
            hasData: parsedVyLyDraft.cashflowTaxTrends.hasData,
            lookbackMonths: parsedVyLyDraft.cashflowTaxTrends.lookbackMonths,
            windowStartPeriod: parsedVyLyDraft.cashflowTaxTrends.windowStartPeriod,
            windowEndPeriod: parsedVyLyDraft.cashflowTaxTrends.windowEndPeriod,
            periodsInWindow: parsedVyLyDraft.cashflowTaxTrends.periodsInWindow,
            periodsWithData: parsedVyLyDraft.cashflowTaxTrends.periodsWithData,
            highCount: parsedVyLyDraft.cashflowTaxTrends.highCount,
            mediumCount: parsedVyLyDraft.cashflowTaxTrends.mediumCount,
            lowCount: parsedVyLyDraft.cashflowTaxTrends.lowCount,
            totalAlertCount: parsedVyLyDraft.cashflowTaxTrends.totalAlertCount,
            maxNegativeNetStreak: parsedVyLyDraft.cashflowTaxTrends.maxNegativeNetStreak,
            currentNegativeNetStreak: parsedVyLyDraft.cashflowTaxTrends.currentNegativeNetStreak,
            latestEndingCash: parsedVyLyDraft.cashflowTaxTrends.latestEndingCash,
            totalNetCashflow: parsedVyLyDraft.cashflowTaxTrends.totalNetCashflow,
            totalVatPayable: parsedVyLyDraft.cashflowTaxTrends.totalVatPayable,
            latestDsoDays: parsedVyLyDraft.cashflowTaxTrends.latestDsoDays,
            latestDpoDays: parsedVyLyDraft.cashflowTaxTrends.latestDpoDays,
            alertCodes: [...parsedVyLyDraft.cashflowTaxTrends.alertCodes],
          },
          closeSummary: {
            dataCompleteness: parsedVyLyDraft.closeSummary.dataCompleteness,
            skippedReason: parsedVyLyDraft.closeSummary.skippedReason,
            revenueTotal: parsedVyLyDraft.closeSummary.revenueTotal,
            otherIncomeTotal: parsedVyLyDraft.closeSummary.otherIncomeTotal,
            cogsOrExpenseTotal: parsedVyLyDraft.closeSummary.cogsOrExpenseTotal,
            interimProfitLoss: parsedVyLyDraft.closeSummary.interimProfitLoss,
            vatPayable: parsedVyLyDraft.closeSummary.vatPayable,
            vatCreditCarriedForward: parsedVyLyDraft.closeSummary.vatCreditCarriedForward,
            pitPayable: parsedVyLyDraft.closeSummary.pitPayable,
            citPayable: parsedVyLyDraft.closeSummary.citPayable,
            fctPayable: parsedVyLyDraft.closeSummary.fctPayable,
            totalTaxPayable: parsedVyLyDraft.closeSummary.totalTaxPayable,
            periodLocked: parsedVyLyDraft.closeSummary.periodLocked,
            riskBand: parsedVyLyDraft.closeSummary.riskBand,
            hardBlockers: parsedVyLyDraft.closeSummary.hardBlockers,
            highCount: parsedVyLyDraft.closeSummary.highCount,
            mediumCount: parsedVyLyDraft.closeSummary.mediumCount,
            filingStatus: parsedVyLyDraft.closeSummary.filingStatus,
            missingSourceCount: parsedVyLyDraft.closeSummary.missingSourceCount,
            internalWarningCount: parsedVyLyDraft.closeSummary.internalWarningCount,
            draftSha256: parsedVyLyDraft.closeSummary.draftSha256,
          },
          capitalizationGuard: {
            totalCandidates: parsedVyLyDraft.capitalizationGuard.totalCandidates,
            tscdCount: parsedVyLyDraft.capitalizationGuard.tscdCount,
            prepaidCount: parsedVyLyDraft.capitalizationGuard.prepaidCount,
            totalAtRisk: parsedVyLyDraft.capitalizationGuard.totalAtRisk,
            tscdExposure: parsedVyLyDraft.capitalizationGuard.tscdExposure,
            prepaidExposure: parsedVyLyDraft.capitalizationGuard.prepaidExposure,
            tscdThreshold: parsedVyLyDraft.capitalizationGuard.tscdThreshold,
            prepaidMinThreshold: parsedVyLyDraft.capitalizationGuard.prepaidMinThreshold,
            truncated: parsedVyLyDraft.capitalizationGuard.truncated,
          },
          tbRollForward: {
            trackedAccountCount: parsedVyLyDraft.tbRollForward.trackedAccountCount,
            completeCount: parsedVyLyDraft.tbRollForward.completeCount,
            carriedForwardCount: parsedVyLyDraft.tbRollForward.carriedForwardCount,
            needsEvidenceCount: parsedVyLyDraft.tbRollForward.needsEvidenceCount,
            needsNewEvidenceCount: parsedVyLyDraft.tbRollForward.needsNewEvidenceCount,
            partialSettlementCheckCount: parsedVyLyDraft.tbRollForward.partialSettlementCheckCount,
            settledCount: parsedVyLyDraft.tbRollForward.settledCount,
            noBalanceCount: parsedVyLyDraft.tbRollForward.noBalanceCount,
            attentionRequiredCount: parsedVyLyDraft.tbRollForward.attentionRequiredCount,
            totalEvidenceCount: parsedVyLyDraft.tbRollForward.totalEvidenceCount,
            anyTruncated: parsedVyLyDraft.tbRollForward.anyTruncated,
            attentionAccounts: parsedVyLyDraft.tbRollForward.attentionAccounts.map((acc) => ({
              accountCode: acc.accountCode,
              displayAccountCode: acc.displayAccountCode,
              folderStatus: acc.folderStatus,
              balanceChange: acc.balanceChange,
              currentClosingNet: acc.currentClosingNet,
              deltaNet: acc.deltaNet,
            })),
          },
          stockClose1381: {
            balance1381: parsedVyLyDraft.stockClose1381.balance1381,
            applies: parsedVyLyDraft.stockClose1381.applies,
          },
          reviewBrief: parsedVyLyDraft.reviewBrief,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
        };
      } else if (parsedVyLyDraft.draftType === 'reconciliation_requests_and_sync_health_pack') {
        vyLyDraftPreview = {
          draftType: 'reconciliation_requests_and_sync_health_pack',
          legalEntityId: parsedVyLyDraft.legalEntityId.toLowerCase(),
          dispatchKey: parsedVyLyDraft.dispatchKey,
          asOfDate: parsedVyLyDraft.asOfDate,
          currency: parsedVyLyDraft.currency,
          localizationPack: parsedVyLyDraft.localizationPack,
          regime: parsedVyLyDraft.regime,
          balanceConfirmations: {
            totalCount: parsedVyLyDraft.balanceConfirmations.totalCount,
            draftCount: parsedVyLyDraft.balanceConfirmations.draftCount,
            sentCount: parsedVyLyDraft.balanceConfirmations.sentCount,
            viewedCount: parsedVyLyDraft.balanceConfirmations.viewedCount,
            confirmedCount: parsedVyLyDraft.balanceConfirmations.confirmedCount,
            disputedCount: parsedVyLyDraft.balanceConfirmations.disputedCount,
            cancelledCount: parsedVyLyDraft.balanceConfirmations.cancelledCount,
            triageNoneCount: parsedVyLyDraft.balanceConfirmations.triageNoneCount,
            triagePendingCount: parsedVyLyDraft.balanceConfirmations.triagePendingCount,
            triageCompletedCount: parsedVyLyDraft.balanceConfirmations.triageCompletedCount,
            triageFailedCount: parsedVyLyDraft.balanceConfirmations.triageFailedCount,
            agedOver7dCount: parsedVyLyDraft.balanceConfirmations.agedOver7dCount,
          },
          documentRequests: {
            totalCount: parsedVyLyDraft.documentRequests.totalCount,
            openCount: parsedVyLyDraft.documentRequests.openCount,
            overdueCount: parsedVyLyDraft.documentRequests.overdueCount,
            reminderDueCount: parsedVyLyDraft.documentRequests.reminderDueCount,
            completedCount: parsedVyLyDraft.documentRequests.completedCount,
            cancelledCount: parsedVyLyDraft.documentRequests.cancelledCount,
            totalItemCount: parsedVyLyDraft.documentRequests.totalItemCount,
            pendingItemCount: parsedVyLyDraft.documentRequests.pendingItemCount,
            receivedPendingReviewCount: parsedVyLyDraft.documentRequests.receivedPendingReviewCount,
            matchedItemCount: parsedVyLyDraft.documentRequests.matchedItemCount,
            waivedItemCount: parsedVyLyDraft.documentRequests.waivedItemCount,
          },
          einvoiceNotices: {
            applies: parsedVyLyDraft.einvoiceNotices.applies,
            totalCount: parsedVyLyDraft.einvoiceNotices.totalCount,
            pendingAnyCount: parsedVyLyDraft.einvoiceNotices.pendingAnyCount,
            buyerNoticeTodoCount: parsedVyLyDraft.einvoiceNotices.buyerNoticeTodoCount,
            formTodoCount: parsedVyLyDraft.einvoiceNotices.formTodoCount,
            completedCount: parsedVyLyDraft.einvoiceNotices.completedCount,
          },
          misaAmisSync: {
            totalCount: parsedVyLyDraft.misaAmisSync.totalCount,
            queuedCount: parsedVyLyDraft.misaAmisSync.queuedCount,
            sendingCount: parsedVyLyDraft.misaAmisSync.sendingCount,
            sentCount: parsedVyLyDraft.misaAmisSync.sentCount,
            acceptedCount: parsedVyLyDraft.misaAmisSync.acceptedCount,
            refusedCount: parsedVyLyDraft.misaAmisSync.refusedCount,
            ambiguousCount: parsedVyLyDraft.misaAmisSync.ambiguousCount,
            failedCount: parsedVyLyDraft.misaAmisSync.failedCount,
            agedAmbiguousOver3dCount: parsedVyLyDraft.misaAmisSync.agedAmbiguousOver3dCount,
          },
          reviewBrief: parsedVyLyDraft.reviewBrief,
          totalAmount: parsedVyLyDraft.totalAmount,
          itemCount: parsedVyLyDraft.itemCount,
          taintedAiInput: parsedVyLyDraft.taintedAiInput,
        };
      }
    }
    const sourceFlow = row.source_flow_id
      ? await ctx.trx
          .selectFrom('ludy_kernel.automation_flow')
          .select('name')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.source_flow_id)
          .executeTakeFirst()
      : undefined;
    const baseItem = toInboxItem(row, agent?.display_name ?? null, journalVoucher, sourceFlow?.name ?? null, { isAdmin });
    const parsedPurchasePayload = parsePayload(row.kind, row.payload);
    const detailOverrideStats =
      baseItem.learnedRuleIds.length > 0
        ? await loadRuleOverrideStats(ctx, [{ legalEntityId: row.legal_entity_id, ruleIds: baseItem.learnedRuleIds }])
        : new Map<string, Record<string, RuleOverrideStats>>();
    const orgBookCurrency = await readOrgBookCurrency(ctx);
    const detailBookCurrency = resolveProposalConfidenceCurrency({
      kind: baseItem.kind,
      orgBookCurrency,
      ...proposalPayloadCurrencyMeta(row.kind, row.payload),
    });
    const detailConfidence = evaluateProposalConfidence({
      kind: baseItem.kind,
      extractionMethod: parsedPurchasePayload?.extractionMethod ?? null,
      signatureStatus: baseItem.signatureStatus,
      total: baseItem.total,
      bookCurrency: detailBookCurrency,
      failedChecks: baseItem.failedChecks,
      warnChecks: baseItem.warnChecks,
      anomalyChecks: baseItem.anomalyChecks,
      unclassifiedLines: baseItem.unclassifiedLines,
      duplicateOf: baseItem.duplicateOf,
      ruleSources: payloadRuleSources(parsedPurchasePayload),
      learnedRuleIds: baseItem.learnedRuleIds,
      otherRuleLines: baseItem.otherRuleLines,
      ruleOverrideStats: detailOverrideStats.get(row.legal_entity_id.toLowerCase()),
      extracted: baseItem.extracted,
      requestedByAgent: baseItem.requestedByAgent !== null,
      requestedByMcp: baseItem.requestedByMcp !== null,
    });
    return {
      ...baseItem,
      confidenceTier: detailConfidence.tier,
      confidenceScore: detailConfidence.score,
      confidenceReasons: detailConfidence.reasons,
      revision: row.revision,
      payload: parsedPurchasePayload,
      reversal: parseReversal(row.kind, row.payload),
      voucher: parseVoucher(row.kind, row.payload),
      journalVoucher,
      supplierPayment: parsedSupplierPayment
        ? {
            purchaseDocumentId: parsedSupplierPayment.purchaseDocumentId.toLowerCase(),
            partyId: parsedSupplierPayment.partyId.toLowerCase(),
            partyName: supplierParty?.name ?? null,
            bankName: parsedSupplierPayment.bankName,
            last4: parsedSupplierPayment.last4,
            accountAddedOn: parsedSupplierPayment.accountAddedOn,
            amount: parsedSupplierPayment.amount,
            currency: parsedSupplierPayment.currency,
          }
        : null,
      advanceRequest: parseAdvanceRequest(row.kind, row.payload),
      advanceRefund: parseAdvanceRefund(row.kind, row.payload),
      expenseClaim: parseExpenseClaim(row.kind, row.payload),
      vyLyDraft: vyLyDraftPreview,
      // The text an AI coworker proposes may be a reply in a thread this reader may not read (a private message, an email): only the people who approve it, owners and admins, who read every thread, see it.
      engage: engage,
      error: null,
      file,
      readFromFile,
      decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
      decisionNote: row.decision_note,
      result: result?.journalEntryId
        ? {
            journalEntryId: result.journalEntryId,
            ...(result.documentId ? { documentId: result.documentId } : {}),
            // A purchase posted later than its invoice date, in an open month (#478): the date its entry is on.
            ...(result.documentId && typeof result.postingDate === 'string' && zLocalDate.safeParse(result.postingDate).success
              ? { postingDate: result.postingDate }
              : {}),
            ...(result.reversedEntryId ? { reversedEntryId: result.reversedEntryId } : {}),
            ...(result.voidedDocumentId ? { voidedDocumentId: result.voidedDocumentId } : {}),
            ...(result.voucherId ? { voucherId: result.voucherId } : {}),
            // The code finance.voucher.record gave the voucher (it returns it with the voucher's id); a number never
            // changes once given, so the stored result stays true.
            ...(result.voucherId && zVoucherCode.safeParse(result.code).success ? { voucherCode: result.code as string } : {}),
          }
        : null,
      voided,
      canApprove: approval.reason === 'ok' && !reading,
      approveReason: approval.reason,
      coAuthor: ctx.actor.type === 'user' && (effectiveRow.co_authors ?? []).includes(ctx.actor.userId),
      // The same checks kernel.proposal.edit makes before it edits (NOT_EDITABLE otherwise).
      canEdit: canChange && proposalEditable(ctx, row),
      canReject: canChange,
      canResubmit,
      resubmittedAs,
      resubmittedFrom: row.resubmitted_from,
      extraction: shown
        ? { version: shown.version, status: shown.status, error: shown.error, inFlight: reading, proposalVersion }
        : null,
      // The same checks kernel.file.reextract makes. An expired file proposal offers both ways back (#876): reading the
      // file again (a new reading, as after a rejection) and asking for it again from the same reading (canResubmit).
      canReextract:
        editor &&
        latest !== undefined &&
        !reading &&
        !originalHolds &&
        newest?.id === row.id &&
        (newest.status !== 'executed' || newestReopened) &&
        latest.version < MAX_EXTRACTION_VERSIONS,
      originals: originalRuns.map((o) => {
        const signature = zProposalSignature.safeParse(o.signature);
        return {
          fileId: o.file_id,
          filename: o.filename,
          receivedAt: new Date(o.created_at).toISOString(),
          differs: o.original_differs === true,
          signature: signature.success ? signature.data : null,
        };
      }),
    };
  },
});

// The bank statements read from files that wait for a member to import or skip them (#2142, #2187), however many files came since:
// the Inbox lists them apart from the recent files, which show only the newest. Callers omitting cursor, limit and
// countOnly receive the legacy array of at most 100 items; countOnly: true returns totalCount with an empty page
// without hydrating rows; passing cursor or limit returns a keyset page with nextCursor and totalCount.
export { STAGED_STATEMENTS_LIMIT };
export const filesStaged = defineQuery({
  name: 'kernel.files.staged',
  input: zFilesStagedInput.optional().default({}),
  access: ALL,
  handler: async (ctx, input): Promise<FileStatus[] | StagedStatementsPage> => {
    if (input.countOnly === true) {
      return {
        items: [],
        nextCursor: null,
        totalCount: await countStagedStatements(ctx),
      };
    }
    if (input.cursor === undefined && input.limit === undefined) {
      return (await fileStatuses(ctx, { staged: STAGED_STATEMENTS_LIMIT })).map((row) => row.status);
    }
    const page = await stagedFileStatuses(ctx, {
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      limit: input.limit ?? STAGED_STATEMENTS_LIMIT,
    });
    return {
      items: page.rows.map((row) => row.status),
      nextCursor: page.nextCursor,
      totalCount: page.totalCount,
    };
  },
});

export const filesRecent = defineQuery({
  name: 'kernel.files.recent',
  input: z.object({}),
  access: ALL,
  handler: async (ctx) => (await fileStatuses(ctx, { recent: RECENT_FILES })).map((row) => row.status),
});

// Mails forwarded to the org's inbound address (#779), newest first, for the Inbox's *Soạn bài đăng từ thư này*: who
// sent it, its subject, when it came, whether its text was kept and how many attachments it had. Those who write posts
// only (owners, admins, members), as the AI draft is theirs, and only in a context that sees every legal entity: a
// mail has no entity, so a member limited to some entities (an external accountant) gets no mail and no mail's text.
const MAIL_READERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const RECENT_MAILS = 20;
// `unscoped`: the caller's context sees every legal entity (file-status.ts).
export const inboundRecent = defineQuery({
  name: 'kernel.inbound.recent',
  input: z.object({}),
  access: MAIL_READERS,
  handler: async (ctx) => {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.inbound_message')
      .select(['id', 'from_address', 'subject', 'attachment_count', 'received_at', sql<boolean>`body_text IS NOT NULL`.as('has_text')])
      .where('org_id', '=', ctx.orgId)
      .where(unscoped)
      .orderBy('received_at', 'desc')
      .orderBy('id', 'desc')
      .limit(RECENT_MAILS)
      .execute();
    return rows.map((r) => ({ id: r.id, from: r.from_address, subject: r.subject, attachmentCount: r.attachment_count, receivedAt: r.received_at.toISOString(), hasText: r.has_text }));
  },
});

// One mail's subject and text (#779), for an AI draft started from it; NOT_FOUND for a mail of another org, none, or a
// caller limited to some legal entities.
export const inboundText = defineQuery({
  name: 'kernel.inbound.text',
  input: z.object({ id: zId }),
  access: MAIL_READERS,
  handler: async (ctx, input) => {
    const row = await ctx.trx.selectFrom('ludy_kernel.inbound_message').select(['subject', 'body_text']).where('org_id', '=', ctx.orgId).where('id', '=', input.id).where(unscoped).executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy thư này');
    return { subject: row.subject, text: row.body_text };
  },
});

const SIGN_FILE_SOURCES: ReadonlySet<string> = new Set([
  'sign_document',
  'sign_sealed',
  'sign_certificate',
  'sign_attachment',
  'sign_deposit_qr',
  'sign_template_docx',
]);

export function isSignFileSource(source: string): boolean {
  return SIGN_FILE_SOURCES.has(source);
}

export function isHrEvidenceFileSource(source: string): boolean {
  return source === 'hr_evidence';
}

export function isUserAvatarFileSource(source: string): boolean {
  return source === 'user_avatar';
}

async function canReadUserAvatarFile(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  file: Pick<AccessibleOrgFile, 'id' | 'created_by'>,
): Promise<boolean> {
  const { rows: ctxRows } = await sql<{ actor_type: string | null; user_id: string | null }>`
    SELECT ludy_kernel.ctx_actor_type() AS actor_type,
           ludy_kernel.ctx_user_id()::text AS user_id
  `.execute(ctx.trx);
  const actorType = ctxRows[0]?.actor_type ?? null;
  const userId = ctxRows[0]?.user_id ?? null;
  if (actorType === 'system') return true;
  if (actorType !== 'user' || !userId) return false;
  if (file.created_by === userId) return true;
  const active = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('avatar_file_id', '=', file.id)
    .limit(1)
    .executeTakeFirst();
  return active !== undefined;
}

async function canReadHrEvidenceFile(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  file: Pick<AccessibleOrgFile, 'id' | 'created_by' | 'upload_entity_id'>,
): Promise<boolean> {
  const { rows: ctxRows } = await sql<{
    actor_type: string | null;
    user_id: string | null;
    le_scope: string[] | null;
    kind: string | null;
  }>`
    SELECT ludy_kernel.ctx_actor_type() AS actor_type,
           ludy_kernel.ctx_user_id()::text AS user_id,
           ludy_kernel.ctx_le_scope()::text[] AS le_scope,
           (ludy_kernel.ctx_verified()) ->> 'kind' AS kind
  `.execute(ctx.trx);
  const actorType = ctxRows[0]?.actor_type ?? null;
  const userId = ctxRows[0]?.user_id ?? null;
  const leScope = ctxRows[0]?.le_scope ?? [];
  const kind = ctxRows[0]?.kind ?? '';
  if (actorType === 'system') return true;
  if (actorType !== 'user' || !userId) return false;
  if (kind.startsWith('mcp_') || kind === 'member_vy') return false;

  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!member || member.role === 'viewer') return false;

  // Attached evidence: rely on ludy_hr.employee_certificate and ludy_hr.employee_document RLS
  // (owner/admin in le_scope, or member linked to that exact employee via ludy_hr.is_self_employee),
  // plus an explicit defense-in-depth le_scope check on legal_entity_id. For members, employee_document
  // self-read also requires the HR app to be enabled for the org (ADR-0053).
  const isMember = member.role === 'member';
  const attached = await sql<{ ok: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1
          FROM ludy_hr.employee_certificate c
         WHERE c.org_id = ${ctx.orgId}::uuid
           AND c.file_id = ${file.id}::uuid
           AND ('*' = ANY (${leScope}::text[]) OR c.legal_entity_id::text = ANY (${leScope}::text[]))
      )
      OR (
        (${!isMember}::boolean OR ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr'))
        AND EXISTS (
          SELECT 1
            FROM ludy_hr.employee_document d
           WHERE d.org_id = ${ctx.orgId}::uuid
             AND d.file_id = ${file.id}::uuid
             AND d.erased_at IS NULL
             AND ('*' = ANY (${leScope}::text[]) OR d.legal_entity_id::text = ANY (${leScope}::text[]))
        )
      )
    ) AS ok
  `.execute(ctx.trx);
  if (attached.rows[0]?.ok === true) return true;

  // Unattached upload/detached evidence:
  // - Whole-org owner/admin ('*' in le_scope) may preview and attach any unattached hr_evidence file so
  //   deduplicated re-uploads by another HR manager never brick the file (#13235).
  // - Entity-scoped owner/admin may preview and attach an unattached hr_evidence file they uploaded
  //   themselves when upload_entity_id is pinned inside their allowed le_scope (#13285). Database trigger
  //   hr_certificate_file_entity_guard forbids attaching an entity-pinned hr_evidence file to any other
  //   legal entity, so zero visible rows guarantees it is not hidden in another entity by le_scope RLS.
  if (member.role === 'owner' || member.role === 'admin') {
    if (leScope.includes('*')) return true;
    if (
      file.created_by === userId &&
      file.upload_entity_id !== null &&
      leScope.includes(file.upload_entity_id)
    ) {
      return true;
    }
    return false;
  }

  // Linked active employee self-upload preview/attach (#14515 Option B):
  // Only the uploading member's own entity-pinned upload may be read before attachment, and ONLY when
  // ludy_hr.is_file_attached_to_other_employee confirms it is not currently or historically attached
  // to another (or erased) employee row (blocking downgraded ex-admin leaks hidden by RLS/le_scope).
  if (
    member.role === 'member' &&
    file.created_by === userId &&
    file.upload_entity_id !== null &&
    (leScope.includes('*') || leScope.includes(file.upload_entity_id))
  ) {
    const appRows = await sql<{ enabled: boolean }>`
      SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'hr') AS enabled
    `.execute(ctx.trx);
    if (!appRows.rows[0]?.enabled) return false;
    const empRows = await sql<{ legal_entity_id: string }>`
      SELECT e.legal_entity_id::text AS legal_entity_id
        FROM ludy_hr.payroll_employee e
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND e.user_id = ${userId}::uuid
         AND e.status = 'active'
         AND e.erased_at IS NULL
       LIMIT 1
    `.execute(ctx.trx);
    if (empRows.rows[0]?.legal_entity_id !== file.upload_entity_id) return false;
    const otherAttached = await sql<{ attached: boolean }>`
      SELECT ludy_hr.is_file_attached_to_other_employee(${file.id}::uuid) AS attached
    `.execute(ctx.trx);
    return otherAttached.rows[0]?.attached === false;
  }
  return false;
}

export const hrSelfDocumentUploadCheck = defineQuery({
  name: 'kernel.hr_self_document.can_upload',
  input: z.object({}),
  access: ['owner', 'admin', 'member'],
  handler: async (ctx) => assertCanUploadHrSelfDocument(ctx),
});

export interface AccessibleOrgFile {
  id: string;
  filename: string;
  content_type: string;
  storage_key: string;
  generation: string | null;
  sha256: string;
  size_bytes: string;
  source: string;
  created_by: string | null;
  upload_entity_id: string | null;
}

// Shared org file access gate matching kernel.file.get: verifies org ownership, runs ludy_sign.can_read_sign_file
// for confidential eSign artifacts (404 non-existence parity), and rejects files whose original bytes were deleted.
export async function readAccessibleOrgFile(ctx: Pick<QueryContext, 'trx' | 'orgId'>, fileId: string): Promise<AccessibleOrgFile> {
  const file = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select([
      'id',
      'filename',
      'content_type',
      'storage_key',
      'generation',
      'sha256',
      'size_bytes',
      'source',
      'created_by',
      'upload_entity_id',
      'original_deleted_at',
      'erased_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', fileId)
    .executeTakeFirst();
  if (!file) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
  // Confidential eSign artifacts (such as source_kind = 'hr_contract' PDFs, certificates, signer attachments, and deposit QR images, #3553/#3818/#4723) are gated by
  // ludy_sign.can_read_sign_file so unauthorized workspace members receive the same 404 as a missing file.
  if (isSignFileSource(file.source)) {
    const { rows } = await sql<{ allowed: boolean }>`SELECT ludy_sign.can_read_sign_file(${file.id}::uuid) AS allowed`.execute(ctx.trx);
    if (!rows[0]?.allowed) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
  }
  // HR evidence files (#13235, #13285) return 404 permanently once PDPL-erased (even for owner/admin/system),
  // and are otherwise readable only by HR managers within legal-entity scope, the linked employee via
  // ludy_hr.employee_certificate RLS, a whole-org owner/admin when unattached, or the uploading entity-scoped
  // owner/admin when pinned to an allowed legal entity.
  if (isHrEvidenceFileSource(file.source)) {
    if (file.erased_at !== null) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
    if (!(await canReadHrEvidenceFile(ctx, file))) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
  }
  // User profile avatars (#13783): erased rows and unattached/replaced avatars of other users return 404.
  if (isUserAvatarFileSource(file.source)) {
    if (file.erased_at !== null) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
    if (!(await canReadUserAvatarFile(ctx, file))) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
  }
  // Read-only POS reconciliation previews (#13957) are org-wide (no legal_entity_id column);
  // mirror posPreviewRef by returning 404 to members whose ctx_le_scope() does not cover '*'.
  // Matches durable server-set filename pattern so the gate stays closed even after disconnect, expiry, or reconnect.
  if (file.source === 'import' && file.content_type === 'application/json') {
    const isPosFilename = /^pos-preview-pos_(?:kiotviet|sapo|haravan)-/.test(file.filename);
    const { rows: posRef } = await sql<{ is_pos: boolean; whole: boolean }>`
      SELECT
        (
          ${isPosFilename}::boolean
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.channel_connection c
            WHERE c.org_id = ${ctx.orgId}::uuid
              AND c.provider IN ('pos_kiotviet', 'pos_sapo', 'pos_haravan')
              AND c.status = 'active'
              AND c.status_reason LIKE '%' || ${file.sha256}::text || '%'
          )
        ) AS is_pos,
        coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole
    `.execute(ctx.trx);
    if (posRef[0]?.is_pos && !posRef[0].whole) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp');
    }
  }
  // The original of a marketplace report is deleted 90 days after the decision (#2516, ADR-0045 point 8): the row and its hash stay, the bytes do not.
  if (file.original_deleted_at) throw new DomainError('FILE_ORIGINAL_DELETED', 409, 'Tệp gốc của báo cáo này đã được xóa sau 90 ngày kể từ khi bạn quyết định; chỉ còn bản tóm tắt');
  const { original_deleted_at: _deleted, erased_at: _erased, ...rest } = file;
  return rest;
}

export const fileGet = defineQuery({
  name: 'kernel.file.get',
  input: z.object({ id: zId }),
  access: ALL,
  handler: async (ctx, input) => {
    const file = await readAccessibleOrgFile(ctx, input.id);
    return {
      id: file.id,
      filename: file.filename,
      content_type: file.content_type,
      storage_key: file.storage_key,
      generation: file.generation,
      sha256: file.sha256,
      size_bytes: file.size_bytes,
      source: file.source,
    };
  },
});

// Sessions of a user (ADR-0028), for the revoke-device screen: the user's own sessions, or for the org owner the
// member's sessions seen in that org only. Enforced by the definer, with the same rule as kernel.session.revoke.
export const sessionsList = defineQuery({
  name: 'kernel.sessions.list',
  input: z.object({ userId: zId }),
  access: ALL,
  handler: async (ctx, input) => {
    const { rows } = await sql<{
      session_id: string;
      status: 'active' | 'revoked';
      first_seen_at: Date;
      last_seen_at: Date;
      revoked_at: Date | null;
    }>`SELECT session_id, status, first_seen_at, last_seen_at, revoked_at FROM ludy_kernel.session_list(${input.userId}::uuid)`.execute(ctx.trx);
    return rows.map((r) => ({
      sessionId: r.session_id,
      status: r.status,
      firstSeenAt: r.first_seen_at.toISOString(),
      lastSeenAt: r.last_seen_at.toISOString(),
      revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
    }));
  },
});

// The legal entities a stream may hear about (#1692): '*' for every entity of the org, else the ids its context's
// le_scope names (none for an empty or missing scope, which is deny, never "everything").
export type StreamLegalEntities = '*' | string[];

// The re-check of an open invalidation stream (issue #69): the same session check (for the org), context entry and
// membership as every other read, returning the caller's role and the legal-entity scope of its sealed context, by
// which the API drops the hints of entity-scoped rows outside it (#1692), and whether the caller reads the org's shared
// notes, by which it drops the hints of other members' shared notes (#1753). Runs every STREAM_RECHECK_SECONDS per
// stream.
export const streamCheck = defineQuery({
  name: 'kernel.stream.check',
  input: z.object({}),
  access: ALL,
  handler: async (ctx) => {
    // shared_notes is note_read's rule for a shared note of another author (20261103130000_crove_notes_core.sql):
    // owners, admins and members whose scope is the whole org, as the policy reads tenant_member in this context. A
    // migration that changes note_read changes this too: stream-notes-audience.db.test.ts compares the two for each
    // role and for a member limited to one entity, and fails when they drift apart.
    // conversation_direct / conversation_channels mirror conversation_access(..., false) (20270516080000_ludy_kernel_conversation_lead.sql):
    // owners and admins see every conversation kind and channel; members and viewers see direct/email/lead only with
    // kernel.conversation.direct.read, and only their channel_access list when any rows exist (#8202).
    const { rows } = await sql<{
      scope: string[] | null;
      shared_notes: boolean | null;
      conversation_direct: boolean | null;
      conversation_channels: string[] | null;
    }>`
      SELECT ludy_kernel.ctx_le_scope() AS scope,
             '*' = ANY (ludy_kernel.ctx_le_scope()::text[]) AND EXISTS (
               SELECT 1 FROM ludy_kernel.tenant_member m
               WHERE m.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_user_id()
                 AND m.role IN ('owner', 'admin', 'member')) AS shared_notes,
             COALESCE((
               SELECT m.role IN ('owner', 'admin')
                 OR ludy_kernel.ctx_has_permission('kernel.conversation.direct.read')
               FROM ludy_kernel.tenant_member m
               WHERE ludy_kernel.ctx_actor_type() = 'user'
                 AND m.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_user_id()
             ), false) AS conversation_direct,
             CASE
               WHEN ludy_kernel.ctx_actor_type() <> 'user' OR NOT EXISTS (
                 SELECT 1 FROM ludy_kernel.tenant_member m
                 WHERE m.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_user_id()
               ) THEN ARRAY[]::text[]
               WHEN EXISTS (
                 SELECT 1 FROM ludy_kernel.tenant_member m
                 WHERE m.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_user_id()
                   AND m.role IN ('owner', 'admin')
               ) THEN NULL
               ELSE (
                 SELECT pg_catalog.array_agg(a.channel_connection_id::text ORDER BY a.channel_connection_id)
                 FROM ludy_kernel.channel_access a
                 WHERE a.org_id = ludy_kernel.ctx_org_id() AND a.user_id = ludy_kernel.ctx_user_id()
               )
             END AS conversation_channels`.execute(ctx.trx);
    // As stored by enter_context (uuid::text); the API refuses anything that is not an id (streamScopeOf).
    const scope = rows[0]?.scope ?? [];
    const legalEntities: StreamLegalEntities = scope.includes('*') ? '*' : scope;
    const rawChannels = rows[0]?.conversation_channels ?? null;
    const conversations = {
      direct: rows[0]?.conversation_direct === true,
      channels: rawChannels === null ? ('*' as const) : rawChannels,
    };
    return { role: ctx.role, legalEntities, sharedNotes: rows[0]?.shared_notes === true, conversations };
  },
});

// overview: the home screen's figures of the modules this deployment enables (#1261), from the composition root.
// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() and keeps packages/kernel tsconfig.dts.json under the tsc RSS cap.
export function kernelQueries(
  options: OrgDetailOptions & {
    overview?: readonly OverviewContribution[];
    calendarLayers?: readonly CalendarLayerProvider[] | undefined;
    calendarHolidayOverrides?: CalendarHolidayOverridesProvider | undefined;
    calendarManagedEvents?: readonly ManagedCalendarEventsResolver[] | undefined;
    apps?: OrgAppsOptions & Pick<HomeLayoutAppsOptions, 'entitlementsReader'>;
    // Optional clock injection for time-sensitive queries such as kernel.conversation.youtube_comments (#3149).
    now?: (() => Date) | undefined;
    // Per-org daily Google/YouTube Data API quota cap across all of an org's YouTube channels (#3149).
    youtubeOrgDailyBudget?: number | undefined;
    // Server-side Billing snapshot port for commercial AI budget caps (#12738 Slice 1B).
    billingSnapshot?: BillingSnapshotPort | undefined;
    // Resolved currency unit of AI_PRICE_* and org AI budgets (#7351).
    aiPriceCurrency?: AiPriceCurrency | null | undefined;
  },
): QueryDef<any, any>[] {
  const convQueries =
    options.now !== undefined || options.youtubeOrgDailyBudget !== undefined
      ? buildConversationQueries({
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.youtubeOrgDailyBudget !== undefined ? { youtubeOrgDailyBudget: options.youtubeOrgDailyBudget } : {}),
        })
      : conversationQueries;
  const calQueries = buildCalendarQueries({
    ...(options.calendarLayers !== undefined ? { providers: options.calendarLayers } : {}),
    ...(options.calendarHolidayOverrides !== undefined ? { holidayOverrides: options.calendarHolidayOverrides } : {}),
    ...(options.calendarManagedEvents !== undefined ? { managedEvents: options.calendarManagedEvents } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const agentQs = buildAgentQueries({ aiPriceCurrency: options.aiPriceCurrency });
  const agentProfileQs = buildAgentProfileQueries({
    billingSnapshot: options.billingSnapshot,
    aiPriceCurrency: options.aiPriceCurrency,
  });
  const aiQueries = buildAiBudgetQueries({
    billingSnapshot: options.billingSnapshot,
    aiPriceCurrency: options.aiPriceCurrency,
  });
  const vyQueries = buildMemberVyQueries({ billingSnapshot: options.billingSnapshot });
  const cwQueries = buildCoworkerChatQueries({ billingSnapshot: options.billingSnapshot });
  return [orgDetailQuery(options), ...userAvatarQueries, orgAppsQuery(options.apps ?? { shipped: [], deployment: [], entitlements: async () => ['full'] }), orgOverviewQuery({ contributions: options.overview ?? [] }), todayQuery(), todayWeeklyQuery(), sinceYesterdayQuery(), dealWithoutInvoiceQuery(), receivableWithOpenDealQuery(), supplierBankChangedQuery(), conversationUnansweredQuery(), contactAttentionQuery(), ...conversationSignalsQueries, streamCheck, inboxList, inboxGet, filesRecent, filesStaged, inboundRecent, inboundText, fileGet, hrSelfDocumentUploadCheck, ...archiveQueries, sessionsList, ...inviteQueries, ...offboardingQueries, ...agentQs, ...agentProfileQs, ...channelQueries, ...extensionQueries, ...mcpQueries, ...partnerConnectQueries, ...convQueries, ...engageWakeQueries, ...zaloBroadcastQueries, ...zaloShareInfoQueries, ...mailQueries, ...proposalReminderQueries, ...taxCalendarQueries, ...legalEntityQueries, ...numberingQueries, ...roleQueries, ...calQueries, ...meetingPlatformQueries, ...timelineQueries, ...auditLogQueries, ...partyQueries, ...taxLookupQueries, ...notificationQueries, ...pushQueries, ...nativePushQueries, ...inboxItemQueries, ...savedViewQueries, ...todayMailQueries, ...homeLayoutQueries(options.apps ? { apps: options.apps } : {}), ...memberNavPrefsQueries, ...usageQueries, ...aiQueries, ...vyQueries, ...hrMinutesAttachQueries, ...orgApiKeyQueries, ...cwQueries, ...externalConnectorQueries, ...externalMcpQueries, ...automationFlowQueries, ...vyActivityQueries, ...vyChannelQueries, ...vyRoutineQueries];
}
