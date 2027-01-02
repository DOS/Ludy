// SPDX-License-Identifier: AGPL-3.0-only
// Wave 5B-1 (#9888, parent #9885): Online Balance Confirmation requests, public capability links,
// and autonomous Ly discrepancy triage (100% deterministic core + optional PII-shielded metered AI summary,
// zero auto-booking).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { createPiiShield } from '@ludy/agent';
import type { MemberRole } from '@ludy/db';
import {
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_DRAFT_REDACTED_TITLE,
  isVyLyDraftAdmin,
  zBalanceConfirmationCancelInput,
  zBalanceConfirmationCreateInput,
  zBalanceConfirmationGetInput,
  zBalanceConfirmationLinkRevokeInput,
  zBalanceConfirmationLinkRotateInput,
  zBalanceConfirmationListInput,
  zBalanceConfirmationMarkSentInput,
  zBalanceConfirmationMarkTriageFailedInput,
  zBalanceConfirmationOpenInvoiceSnapshot,
  zBalanceConfirmationTriageDisputeInput,
  zBalanceConfirmationTriageResult,
  type AccountingRegime,
  type BalanceConfirmationCreateResult,
  type BalanceConfirmationLinkRevokeResult,
  type BalanceConfirmationLinkRotateResult,
  type BalanceConfirmationOpenInvoiceSnapshot,
  type BalanceConfirmationRow,
  type BalanceConfirmationTriageMatch,
  type BalanceConfirmationTriageResult,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { minorUnitStep, orgLocale } from './book-currency.ts';
import { isInternationalRegime } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import { resolveDisplayAccountCode } from './domain/party-balance-confirmation.ts';
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { legalEntityError, resolveLegalEntity } from './legal-entity.ts';
import { computePartyBalanceConfirmationSnapshot } from './party-balance-confirmation.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DAY_MS = 86_400_000;
const DEFAULT_LINK_EXPIRY_DAYS = 30;
const MAX_TRIAGE_CANDIDATES = 25;
const TRIAGE_BANK_LINE_LOOKBACK_DAYS = 90;
type DecimalValue = InstanceType<typeof Decimal>;
const DEFAULT_DELTA_TOLERANCE = new Decimal('1');

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + deltaDays)).toISOString().slice(0, 10);
}

function canonicalStr(value: string): string {
  return canonical(new Decimal(value));
}

function mintConfirmToken(): string {
  return randomBytes(32).toString('base64url');
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function computeLinkExpiresAt(days = DEFAULT_LINK_EXPIRY_DAYS, now = new Date()): Date {
  return new Date(now.getTime() + days * DAY_MS);
}

function computeHasActiveLink(
  row: {
    has_token: boolean;
    link_revoked_at: Date | string | null;
    link_expires_at: Date | string | null;
    status: string;
  },
  nowMs = Date.now(),
): boolean {
  if (!row.has_token || row.link_revoked_at !== null || !row.link_expires_at) return false;
  if (row.status === 'cancelled') return false;
  const expMs = row.link_expires_at instanceof Date ? row.link_expires_at.getTime() : Date.parse(String(row.link_expires_at));
  return Number.isFinite(expMs) && expMs > nowMs;
}

function parseOpenInvoices(raw: unknown): BalanceConfirmationOpenInvoiceSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: BalanceConfirmationOpenInvoiceSnapshot[] = [];
  for (const item of raw) {
    const parsed = zBalanceConfirmationOpenInvoiceSnapshot.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

function parseTriageResult(raw: unknown): BalanceConfirmationTriageResult | null {
  if (raw == null) return null;
  const parsed = zBalanceConfirmationTriageResult.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

interface RawBalanceConfirmationSelect {
  id: string;
  legal_entity_id: string;
  party_id: string;
  direction: '131' | '331';
  from_date: string;
  as_of_date: string;
  currency: string;
  entity_name: string;
  entity_tax_code: string | null;
  party_name: string;
  party_tax_code: string | null;
  opening_balance: string;
  period_debit: string;
  period_credit: string;
  closing_balance: string;
  unlinked_balance: string;
  open_invoices: unknown;
  status: 'draft' | 'sent' | 'viewed' | 'confirmed' | 'disputed' | 'cancelled';
  has_token: boolean;
  link_expires_at: Date | string | null;
  link_revoked_at: Date | string | null;
  viewed_at: Date | string | null;
  responded_at: Date | string | null;
  responder_name: string | null;
  dispute_note: string | null;
  dispute_claimed_amount: string | null;
  triage_status: 'none' | 'pending' | 'completed' | 'failed';
  triage_result: unknown;
  triaged_at: Date | string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapRow(
  row: RawBalanceConfirmationSelect,
  triageResult: BalanceConfirmationTriageResult | null,
): BalanceConfirmationRow {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    partyId: row.party_id,
    direction: row.direction,
    fromDate: row.from_date,
    asOfDate: row.as_of_date,
    currency: row.currency,
    entityName: row.entity_name,
    entityTaxCode: row.entity_tax_code,
    partyName: row.party_name,
    partyTaxCode: row.party_tax_code,
    openingBalance: canonicalStr(row.opening_balance),
    periodDebit: canonicalStr(row.period_debit),
    periodCredit: canonicalStr(row.period_credit),
    closingBalance: canonicalStr(row.closing_balance),
    unlinkedBalance: canonicalStr(row.unlinked_balance),
    openInvoices: parseOpenInvoices(row.open_invoices),
    status: row.status,
    hasActiveLink: computeHasActiveLink(row),
    linkExpiresAt: toIsoStringOrNull(row.link_expires_at),
    linkRevokedAt: toIsoStringOrNull(row.link_revoked_at),
    viewedAt: toIsoStringOrNull(row.viewed_at),
    respondedAt: toIsoStringOrNull(row.responded_at),
    responderName: row.responder_name,
    disputeNote: row.dispute_note,
    disputeClaimedAmount: row.dispute_claimed_amount !== null ? canonicalStr(row.dispute_claimed_amount) : null,
    triageStatus: row.triage_status,
    triageResult,
    triagedAt: toIsoStringOrNull(row.triaged_at),
    note: row.note,
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

// Fail closed on pre-existing saved triage_result rows (#14310, #14384): non-owner/non-admin callers
// never see Vy -> Ly draft proposal metadata, missing/inaccessible/cross-entity proposals, or aiSummary.
async function mapRowsForCaller(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'role'>,
  rows: readonly RawBalanceConfirmationSelect[],
): Promise<BalanceConfirmationRow[]> {
  if (rows.length === 0) return [];
  const parsedResults = rows.map((row) => parseTriageResult(row.triage_result));
  if (isVyLyDraftAdmin(ctx.role)) {
    return rows.map((row, idx) => mapRow(row, parsedResults[idx] ?? null));
  }

  const proposalIdSet = new Set<string>();
  for (const parsed of parsedResults) {
    if (!parsed) continue;
    for (const match of parsed.matches) {
      if (match.source === 'proposal') {
        proposalIdSet.add(match.id.toLowerCase());
      }
    }
  }

  const accessibleProposalKeys = new Set<string>();
  if (proposalIdSet.size > 0) {
    const proposalRows = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '<>', VY_LY_DRAFT_PROPOSAL_KIND)
      .where('id', 'in', [...proposalIdSet])
      .execute();
    for (const prop of proposalRows) {
      if (prop.legal_entity_id) {
        accessibleProposalKeys.add(`${prop.legal_entity_id}:${prop.id.toLowerCase()}`);
      }
    }
  }

  return rows.map((row, idx) => {
    const parsed = parsedResults[idx] ?? null;
    if (!parsed) return mapRow(row, null);
    let changed = parsed.aiSummary !== null || parsed.aiUsed;
    const matches = parsed.matches.map((match) => {
      if (match.source !== 'proposal') return match;
      if (accessibleProposalKeys.has(`${row.legal_entity_id}:${match.id.toLowerCase()}`)) return match;
      changed = true;
      return {
        ...match,
        date: null,
        amount: null,
        label: VY_LY_DRAFT_REDACTED_TITLE,
      };
    });
    const redacted: BalanceConfirmationTriageResult = changed
      ? {
          ...parsed,
          matches,
          aiSummary: null,
          aiUsed: false,
        }
      : parsed;
    return mapRow(row, redacted);
  });
}

function extractInvoiceTokens(note: string | null, openInvoices: readonly BalanceConfirmationOpenInvoiceSnapshot[]): string[] {
  const tokens = new Set<string>();
  for (const inv of openInvoices) {
    const num = inv.number.trim();
    if (num.length >= 3) tokens.add(num.toLowerCase());
  }
  if (note) {
    const matches = note.match(/\b[A-Za-z0-9]{1,8}[-/]?\d{4,10}\b|\b\d{5,10}\b/g) ?? [];
    for (const m of matches) {
      if (m.length >= 4) tokens.add(m.toLowerCase());
    }
  }
  return [...tokens].slice(0, 20);
}

function normalizePartyTokens(partyName: string): string[] {
  return partyName
    .toLowerCase()
    .replace(
      /công ty|cong ty|tnhh|cổ phần|co phan|cp|mtv|thương mại|thuong mai|dịch vụ|dich vu|sản xuất|san xuat|\b(?:limited|corp|corporation|gmbh|company|incorporated)\b/gi,
      ' ',
    )
    .split(/[^a-z0-9\p{L}]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4)
    .slice(0, 6);
}

function amountMatchesDelta(
  candidate: string | null | undefined,
  absDelta: DecimalValue | null,
  tolerance: DecimalValue = DEFAULT_DELTA_TOLERANCE,
): boolean {
  if (!candidate || !absDelta || absDelta.isZero()) return false;
  try {
    const d = new Decimal(candidate).abs();
    return d.minus(absDelta).abs().lessThanOrEqualTo(tolerance);
  } catch {
    return false;
  }
}

function textMatchesAny(haystack: string, needles: readonly string[]): boolean {
  if (!haystack || needles.length === 0) return false;
  const lower = haystack.toLowerCase();
  return needles.some((n) => lower.includes(n));
}

function extractNumericAmountsFromJson(value: unknown): string[] {
  const out: string[] = [];
  if (!value || typeof value !== 'object') return out;
  const record = value as Record<string, unknown>;
  for (const key of ['amount', 'total', 'total_amount', 'grand_total', 'grandTotal', 'paymentAmount']) {
    const v = record[key];
    if (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
      out.push(v.trim());
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out.push(String(v));
    }
  }
  return out;
}

export function buildDeterministicTriageSummary(args: {
  bookClosingBalance: string;
  claimedAmount: string | null;
  delta: string | null;
  matches: readonly BalanceConfirmationTriageMatch[];
  localizationPack?: LocalizationPack | undefined;
  regime?: AccountingRegime | undefined;
  locale?: 'vi' | 'en' | undefined;
}): string {
  const isGlobal =
    args.localizationPack === 'global' || (args.regime !== undefined && isInternationalRegime(args.regime));
  const useEnglish = isGlobal || args.locale === 'en';

  if (useEnglish) {
    const deltaPart =
      args.claimedAmount !== null && args.delta !== null
        ? `Balance discrepancy: book balance ${args.bookClosingBalance}, counterparty reported ${args.claimedAmount} (delta ${args.delta}).`
        : `Counterparty reported a balance discrepancy (book balance ${args.bookClosingBalance}, no specific claimed amount provided).`;

    if (args.matches.length === 0) {
      return `${deltaPart} Ly found no matching unbooked bank lines, pending intake documents, or pending proposals. Please review source documents and reconcile manually with the counterparty.`;
    }

    const bankCount = args.matches.filter((m) => m.source === 'bank_line').length;
    const intakeCount = args.matches.filter((m) => m.source === 'intake_item').length;
    const proposalCount = args.matches.filter((m) => m.source === 'proposal').length;
    const parts: string[] = [];
    if (bankCount > 0) parts.push(`${bankCount} unbooked bank ${bankCount === 1 ? 'line' : 'lines'}`);
    if (intakeCount > 0) parts.push(`${intakeCount} pending intake ${intakeCount === 1 ? 'document' : 'documents'}`);
    if (proposalCount > 0) parts.push(`${proposalCount} pending ${proposalCount === 1 ? 'proposal' : 'proposals'}`);

    return `${deltaPart} Ly found ${parts.join(', ')} that may explain the discrepancy. No automatic booking was made; please review and handle manually.`;
  }

  const deltaPart =
    args.claimedAmount !== null && args.delta !== null
      ? `Chênh lệch công nợ: sổ sách ${args.bookClosingBalance}, đối tác báo ${args.claimedAmount} (lệch ${args.delta}).`
      : `Đối tác báo chênh lệch công nợ (số dư sổ sách ${args.bookClosingBalance}, chưa ghi số tiền cụ thể).`;

  if (args.matches.length === 0) {
    return `${deltaPart} Ly chưa tìm thấy dòng sao kê chưa hạch toán, chứng từ chờ phân loại hoặc đề xuất chờ duyệt trùng khớp. Kế toán vui lòng kiểm tra đối chiếu chứng từ gốc với đối tác.`;
  }

  const bankCount = args.matches.filter((m) => m.source === 'bank_line').length;
  const intakeCount = args.matches.filter((m) => m.source === 'intake_item').length;
  const proposalCount = args.matches.filter((m) => m.source === 'proposal').length;
  const parts: string[] = [];
  if (bankCount > 0) parts.push(`${bankCount} dòng sao kê chưa hạch toán`);
  if (intakeCount > 0) parts.push(`${intakeCount} chứng từ chờ phân loại`);
  if (proposalCount > 0) parts.push(`${proposalCount} đề xuất đang chờ duyệt`);

  return `${deltaPart} Ly tìm thấy ${parts.join(', ')} có thể giải thích khoản chênh lệch. Không tự động hạch toán; kế toán vui lòng xem và xử lý thủ công.`;
}

// Optional PII-shielded metered AI summary helper: called OUTSIDE DB transactions when AI is enabled.
// Scrubs party/entity names and tax codes through createPiiShield() before invoking the model and
// restores placeholders afterward; falls back cleanly to null when AI is disabled or unavailable.
export async function summarizeBalanceDisputeWithAi(
  input: {
    entityName: string;
    entityTaxCode: string | null;
    partyName: string;
    partyTaxCode: string | null;
    direction: '131' | '331';
    bookClosingBalance: string;
    claimedAmount: string | null;
    delta: string | null;
    disputeNote: string | null;
    deterministicSummary: string;
    matches: readonly BalanceConfirmationTriageMatch[];
    localizationPack?: LocalizationPack | undefined;
    regime?: AccountingRegime | undefined;
    locale?: 'vi' | 'en' | undefined;
  },
  complete?: (prompt: string) => Promise<string | null>,
): Promise<string | null> {
  if (!complete) return null;
  const shield = createPiiShield({
    parties: [input.entityName, input.partyName],
    taxCodes: [input.entityTaxCode, input.partyTaxCode],
  });
  const isGlobal =
    input.localizationPack === 'global' || (input.regime !== undefined && isInternationalRegime(input.regime));
  const useEnglish = isGlobal || input.locale === 'en';
  const displayAccount = resolveDisplayAccountCode(input.direction, {
    localizationPack: input.localizationPack,
    regime: input.regime,
  });

  const promptLines = useEnglish
    ? [
        `Account: Account ${displayAccount} (${input.direction === '131' ? 'Accounts Receivable' : 'Accounts Payable'})`,
        `Issuing entity: ${input.entityName}${input.entityTaxCode ? ` (Tax ID: ${input.entityTaxCode})` : ''}`,
        `Counterparty: ${input.partyName}${input.partyTaxCode ? ` (Tax ID: ${input.partyTaxCode})` : ''}`,
        `Book closing balance: ${input.bookClosingBalance}`,
        `Counterparty reported: ${input.claimedAmount ?? 'not provided'} (delta: ${input.delta ?? 'unknown'})`,
        `Discrepancy note: ${(input.disputeNote ?? '').slice(0, 600)}`,
        `Deterministic scan summary: ${input.deterministicSummary}`,
        `Candidate matches (${input.matches.length}): ${input.matches
          .slice(0, 5)
          .map((m) => `[${m.source}/${m.matchReason}] ${m.label} (${m.amount ?? 'n/a'})`)
          .join('; ')}`,
        'Write a concise English summary (at most 3 sentences) for the accountant explaining likely causes and the next verification step. Do not auto-book or suggest automatic posting.',
      ]
    : [
        `Loại công nợ: TK ${displayAccount}`,
        `Đơn vị: ${input.entityName}${input.entityTaxCode ? ` (MST: ${input.entityTaxCode})` : ''}`,
        `Đối tác: ${input.partyName}${input.partyTaxCode ? ` (MST: ${input.partyTaxCode})` : ''}`,
        `Số dư sổ sách: ${input.bookClosingBalance}`,
        `Đối tác báo: ${input.claimedAmount ?? 'không nêu'} (lệch: ${input.delta ?? 'chưa xác định'})`,
        `Ghi chú chênh lệch: ${(input.disputeNote ?? '').slice(0, 600)}`,
        `Kết quả quét tự động: ${input.deterministicSummary}`,
        `Ứng viên khớp (${input.matches.length}): ${input.matches
          .slice(0, 5)
          .map((m) => `[${m.source}/${m.matchReason}] ${m.label} (${m.amount ?? 'n/a'})`)
          .join('; ')}`,
        'Hãy viết 1 đoạn tóm tắt tiếng Việt ngắn gọn (tối đa 3 câu) cho kế toán về nguyên nhân khả dĩ và bước kiểm tra tiếp theo. Không tự ý hạch toán.',
      ];

  const maskedPrompt = shield.maskText(promptLines.join('\n'));
  try {
    const raw = await complete(maskedPrompt);
    if (!raw || !raw.trim()) return null;
    return shield.unmaskText(raw.trim()).slice(0, 2000);
  } catch {
    return null;
  }
}

export const balanceConfirmationCreate = defineCommand({
  name: 'finance.balance_confirmation.create',
  input: zBalanceConfirmationCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  noIdempotency: true,
  handler: async (ctx, input): Promise<BalanceConfirmationCreateResult> => {
    const snapshot = await computePartyBalanceConfirmationSnapshot(ctx, {
      legalEntityId: input.legalEntityId,
      partyId: input.partyId,
      accountCode: input.direction,
      fromDate: input.fromDate,
      asOfDate: input.asOfDate,
    });

    const confirmToken = mintConfirmToken();
    const linkTokenHash = sha256Hex(confirmToken);
    const linkExpiresAt = computeLinkExpiresAt(input.expiresInDays ?? DEFAULT_LINK_EXPIRY_DAYS);
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;

    const frozenInvoices: BalanceConfirmationOpenInvoiceSnapshot[] = snapshot.openInvoices.map((inv) => ({
      series: inv.series,
      number: inv.number,
      date: inv.date,
      dueDate: inv.dueDate,
      dueDateEstimated: inv.dueDateEstimated,
      currency: inv.currency,
      total: inv.total,
      settled: inv.settled,
      remaining: inv.remaining,
    }));

    try {
      const inserted = await ctx.trx
        .insertInto('ludy_finance.balance_confirmation_request')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: snapshot.legalEntityId,
          party_id: snapshot.party.id,
          direction: snapshot.accountCode,
          from_date: snapshot.fromDate,
          as_of_date: snapshot.asOfDate,
          currency: snapshot.currency,
          entity_name: snapshot.entity.name,
          entity_tax_code: snapshot.entity.taxCode,
          party_name: snapshot.party.name,
          party_tax_code: snapshot.party.taxCode,
          opening_balance: snapshot.summary.openingBalance,
          period_debit: snapshot.summary.periodDebit,
          period_credit: snapshot.summary.periodCredit,
          closing_balance: snapshot.summary.closingBalance,
          unlinked_balance: snapshot.summary.unlinkedBalance,
          open_invoices: JSON.stringify(frozenInvoices),
          status: 'draft',
          link_token_hash: linkTokenHash,
          link_expires_at: linkExpiresAt,
          link_revoked_at: null,
          link_issued_by: actorUserId,
          note: input.note ?? null,
          created_by: actorUserId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const { closingBalance } = snapshot.summary;
      ctx.audit({
        requestId: inserted.id,
        legalEntityId: snapshot.legalEntityId,
        partyId: snapshot.party.id,
        direction: snapshot.accountCode,
        fromDate: snapshot.fromDate,
        asOfDate: snapshot.asOfDate,
        closingBalance,
        openInvoiceCount: frozenInvoices.length,
      });

      return {
        id: inserted.id,
        confirmToken,
        linkExpiresAt: linkExpiresAt.toISOString(),
      };
    } catch (error) {
      const leErr = legalEntityError(error);
      if (leErr) throw leErr;
      throw error;
    }
  },
});

export const balanceConfirmationLinkRotate = defineCommand({
  name: 'finance.balance_confirmation.link_rotate',
  input: zBalanceConfirmationLinkRotateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  noIdempotency: true,
  handler: async (ctx, input): Promise<BalanceConfirmationLinkRotateResult> => {
    const now = new Date();
    const confirmToken = mintConfirmToken();
    const linkTokenHash = sha256Hex(confirmToken);
    const linkExpiresAt = computeLinkExpiresAt(input.expiresInDays ?? DEFAULT_LINK_EXPIRY_DAYS, now);
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;

    const updated = await ctx.trx
      .updateTable('ludy_finance.balance_confirmation_request')
      .set({
        link_token_hash: linkTokenHash,
        link_expires_at: linkExpiresAt,
        link_revoked_at: null,
        link_issued_by: actorUserId,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', 'in', ['draft', 'sent', 'viewed'])
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError(
        'BALANCE_CONFIRMATION_NOT_ACTIVE',
        404,
        'Không tìm thấy biên bản đối chiếu công nợ đang mở để tạo lại liên kết',
      );
    }

    ctx.audit({
      requestId: updated.id,
      legalEntityId: updated.legal_entity_id,
      linkExpiresAt: linkExpiresAt.toISOString(),
    });

    return {
      requestId: updated.id,
      confirmToken,
      linkExpiresAt: linkExpiresAt.toISOString(),
    };
  },
});

export const balanceConfirmationLinkRevoke = defineCommand({
  name: 'finance.balance_confirmation.link_revoke',
  input: zBalanceConfirmationLinkRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<BalanceConfirmationLinkRevokeResult> => {
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_finance.balance_confirmation_request')
      .set({
        link_token_hash: null,
        link_revoked_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy biên bản đối chiếu công nợ');
    }

    ctx.audit({
      requestId: updated.id,
      legalEntityId: updated.legal_entity_id,
    });

    return {
      requestId: updated.id,
      revoked: true,
      linkRevokedAt: now.toISOString(),
    };
  },
});

export const balanceConfirmationCancel = defineCommand({
  name: 'finance.balance_confirmation.cancel',
  input: zBalanceConfirmationCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_finance.balance_confirmation_request')
      .set({
        status: 'cancelled',
        link_token_hash: null,
        link_revoked_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', 'in', ['draft', 'sent', 'viewed'])
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError(
        'BALANCE_CONFIRMATION_NOT_ACTIVE',
        404,
        'Biên bản đối chiếu công nợ không tồn tại hoặc không thể hủy',
      );
    }

    ctx.audit({
      requestId: updated.id,
      legalEntityId: updated.legal_entity_id,
    });

    return { success: true };
  },
});

export const balanceConfirmationMarkSent = defineCommand({
  name: 'finance.balance_confirmation.mark_sent',
  input: zBalanceConfirmationMarkSentInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_finance.balance_confirmation_request')
      .set({
        status: sql<'draft' | 'sent' | 'viewed' | 'confirmed' | 'disputed' | 'cancelled'>`CASE WHEN status = 'draft' THEN 'sent' ELSE status END`,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', 'in', ['draft', 'sent', 'viewed'])
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError(
        'BALANCE_CONFIRMATION_NOT_ACTIVE',
        404,
        'Biên bản đối chiếu công nợ không ở trạng thái nháp hoặc đã gửi',
      );
    }

    ctx.audit({
      requestId: updated.id,
      legalEntityId: updated.legal_entity_id,
    });

    return { success: true };
  },
});

export const balanceConfirmationTriageDispute = defineCommand({
  name: 'finance.balance_confirmation.triage_dispute',
  input: zBalanceConfirmationTriageDisputeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<BalanceConfirmationTriageResult> => {
    const req = await ctx.trx
      .selectFrom('ludy_finance.balance_confirmation_request')
      .select([
        'id',
        'legal_entity_id',
        'party_id',
        'direction',
        'from_date',
        'as_of_date',
        'currency',
        'party_name',
        'closing_balance',
        'open_invoices',
        'status',
        'dispute_note',
        'dispute_claimed_amount',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();

    if (!req) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy biên bản đối chiếu công nợ');
    }
    if (req.status !== 'disputed') {
      throw new DomainError(
        'BALANCE_CONFIRMATION_NOT_DISPUTED',
        422,
        'Chỉ có thể phân tích chênh lệch cho biên bản ở trạng thái báo chênh lệch',
      );
    }

    const org = await orgLocale(ctx);
    const { regime } = await effectiveBooksRegime(ctx, req.legal_entity_id, req.as_of_date);
    const deltaTolerance = new Decimal(minorUnitStep(org.baseCurrency));
    const bookClosing = canonicalStr(req.closing_balance);
    const claimed = req.dispute_claimed_amount !== null ? canonicalStr(req.dispute_claimed_amount) : null;
    const deltaDec = claimed !== null ? new Decimal(claimed).minus(bookClosing) : null;
    const delta = deltaDec !== null ? canonical(deltaDec) : null;
    const absDelta = deltaDec !== null ? deltaDec.abs() : null;

    const openInvoices = parseOpenInvoices(req.open_invoices);
    const invoiceTokens = extractInvoiceTokens(req.dispute_note, openInvoices);
    const partyTokens = normalizePartyTokens(req.party_name);

    const matches: BalanceConfirmationTriageMatch[] = [];

    // 1. Scan open unbooked bank_line rows for this legal entity (bounded by value_date and row limit).
    const bankLineSince = shiftIsoDate(req.from_date, -TRIAGE_BANK_LINE_LOOKBACK_DAYS);
    const bankLines = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select(['l.id', 'l.value_date', 'l.amount', 'l.description'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', req.legal_entity_id)
      .where('l.value_date', '>=', bankLineSince)
      .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
      .orderBy('l.value_date', 'desc')
      .orderBy('l.id', 'desc')
      .limit(200)
      .execute();

    for (const line of bankLines) {
      if (matches.length >= MAX_TRIAGE_CANDIDATES) break;
      let matchReason: BalanceConfirmationTriageMatch['matchReason'] | null = null;
      if (amountMatchesDelta(line.amount, absDelta, deltaTolerance)) {
        matchReason = 'exact_delta';
      } else if (textMatchesAny(line.description, invoiceTokens)) {
        matchReason = 'invoice_number';
      } else if (textMatchesAny(line.description, partyTokens)) {
        matchReason = 'party_name';
      }
      if (matchReason) {
        matches.push({
          source: 'bank_line',
          id: line.id,
          matchReason,
          date: line.value_date,
          amount: canonicalStr(line.amount),
          label: line.description.slice(0, 160),
        });
      }
    }

    // 2. Scan pending/classified intake_item rows for this legal entity (bounded).
    const intakeItems = await ctx.trx
      .selectFrom('ludy_finance.intake_item')
      .select(['id', 'filename', 'extracted_preview', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', req.legal_entity_id)
      .where('status', 'in', ['pending', 'classified'])
      .orderBy('created_at', 'desc')
      .limit(100)
      .execute();

    for (const item of intakeItems) {
      if (matches.length >= MAX_TRIAGE_CANDIDATES) break;
      const previewStr = item.extracted_preview ? JSON.stringify(item.extracted_preview) : '';
      const amounts = extractNumericAmountsFromJson(item.extracted_preview);
      const matchedAmt = amounts.find((a) => amountMatchesDelta(a, absDelta, deltaTolerance)) ?? null;
      let matchReason: BalanceConfirmationTriageMatch['matchReason'] | null = null;
      if (matchedAmt) {
        matchReason = 'exact_delta';
      } else if (textMatchesAny(`${item.filename} ${previewStr}`, invoiceTokens)) {
        matchReason = 'invoice_number';
      } else if (textMatchesAny(`${item.filename} ${previewStr}`, partyTokens)) {
        matchReason = 'party_name';
      }
      if (matchReason) {
        matches.push({
          source: 'intake_item',
          id: item.id,
          matchReason,
          date: toIsoString(item.created_at).slice(0, 10),
          amount: matchedAmt ? canonicalStr(matchedAmt) : (amounts[0] ? canonicalStr(amounts[0]) : null),
          label: item.filename.slice(0, 160),
        });
      }
    }

    // 3. Scan pending finance proposals for this legal entity (bounded).
    const proposals = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'title', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', req.legal_entity_id)
      .where('status', '=', 'pending')
      .where('command', 'like', 'finance.%')
      .where('kind', '<>', VY_LY_DRAFT_PROPOSAL_KIND)
      .orderBy('created_at', 'desc')
      .limit(100)
      .execute();

    for (const prop of proposals) {
      if (matches.length >= MAX_TRIAGE_CANDIDATES) break;
      const payloadStr = prop.payload ? JSON.stringify(prop.payload) : '';
      const amounts = extractNumericAmountsFromJson(prop.payload);
      const matchedAmt = amounts.find((a) => amountMatchesDelta(a, absDelta, deltaTolerance)) ?? null;
      let matchReason: BalanceConfirmationTriageMatch['matchReason'] | null = null;
      if (matchedAmt) {
        matchReason = 'exact_delta';
      } else if (textMatchesAny(`${prop.title} ${payloadStr}`, invoiceTokens)) {
        matchReason = 'invoice_number';
      } else if (textMatchesAny(`${prop.title} ${payloadStr}`, partyTokens)) {
        matchReason = 'party_name';
      }
      if (matchReason) {
        matches.push({
          source: 'proposal',
          id: prop.id,
          matchReason,
          date: toIsoString(prop.created_at).slice(0, 10),
          amount: matchedAmt ? canonicalStr(matchedAmt) : (amounts[0] ? canonicalStr(amounts[0]) : null),
          label: prop.title.slice(0, 160),
        });
      }
    }

    const now = new Date();
    const deterministicSummary = buildDeterministicTriageSummary({
      bookClosingBalance: bookClosing,
      claimedAmount: claimed,
      delta,
      matches,
      localizationPack: org.localizationPack,
      regime,
    });
    const aiSummary =
      ctx.actor.type === 'system' && input.aiSummary && input.aiSummary.trim().length > 0
        ? input.aiSummary.trim().slice(0, 2000)
        : null;
    const result: BalanceConfirmationTriageResult = {
      bookClosingBalance: bookClosing,
      claimedAmount: claimed,
      delta,
      matches,
      deterministicSummary,
      aiSummary,
      aiUsed: aiSummary !== null,
      triagedAt: now.toISOString(),
    };

    await ctx.trx
      .updateTable('ludy_finance.balance_confirmation_request')
      .set({
        triage_status: 'completed',
        triage_result: JSON.stringify(result),
        triaged_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', req.id)
      .execute();

    ctx.audit({
      requestId: req.id,
      legalEntityId: req.legal_entity_id,
      matchCount: matches.length,
      aiUsed: result.aiUsed,
    });

    return result;
  },
});

export const balanceConfirmationMarkTriageFailed = defineCommand({
  name: 'finance.balance_confirmation.mark_triage_failed',
  input: zBalanceConfirmationMarkTriageFailedInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ marked: boolean }> => {
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_finance.balance_confirmation_request')
      .set({
        triage_status: 'failed',
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', '=', 'disputed')
      .where('triage_status', 'in', ['none', 'pending'])
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!updated) {
      return { marked: false };
    }

    ctx.audit({
      requestId: updated.id,
      legalEntityId: updated.legal_entity_id,
      triageStatus: 'failed',
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
    });

    return { marked: true };
  },
});

export const balanceConfirmationList = defineQuery({
  name: 'finance.balance_confirmation.list',
  input: zBalanceConfirmationListInput,
  access: READERS,
  handler: async (ctx, input): Promise<BalanceConfirmationRow[]> => {
    const legalEntityId = input.legalEntityId ? await resolveLegalEntity(ctx, input.legalEntityId) : null;
    let query = ctx.trx
      .selectFrom('ludy_finance.balance_confirmation_request')
      .select([
        'id',
        'legal_entity_id',
        'party_id',
        'direction',
        'from_date',
        'as_of_date',
        'currency',
        'entity_name',
        'entity_tax_code',
        'party_name',
        'party_tax_code',
        'opening_balance',
        'period_debit',
        'period_credit',
        'closing_balance',
        'unlinked_balance',
        'open_invoices',
        'status',
        sql<boolean>`(link_token_hash IS NOT NULL)`.as('has_token'),
        'link_expires_at',
        'link_revoked_at',
        'viewed_at',
        'responded_at',
        'responder_name',
        'dispute_note',
        'dispute_claimed_amount',
        'triage_status',
        'triage_result',
        'triaged_at',
        'note',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    if (legalEntityId) query = query.where('legal_entity_id', '=', legalEntityId);
    if (input.partyId) query = query.where('party_id', '=', input.partyId);
    if (input.direction) query = query.where('direction', '=', input.direction);
    if (input.status) query = query.where('status', '=', input.status);

    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit ?? 100)
      .execute();

    return mapRowsForCaller(ctx, rows as unknown as RawBalanceConfirmationSelect[]);
  },
});

export const balanceConfirmationGet = defineQuery({
  name: 'finance.balance_confirmation.get',
  input: zBalanceConfirmationGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<BalanceConfirmationRow> => {
    const row = await ctx.trx
      .selectFrom('ludy_finance.balance_confirmation_request')
      .select([
        'id',
        'legal_entity_id',
        'party_id',
        'direction',
        'from_date',
        'as_of_date',
        'currency',
        'entity_name',
        'entity_tax_code',
        'party_name',
        'party_tax_code',
        'opening_balance',
        'period_debit',
        'period_credit',
        'closing_balance',
        'unlinked_balance',
        'open_invoices',
        'status',
        sql<boolean>`(link_token_hash IS NOT NULL)`.as('has_token'),
        'link_expires_at',
        'link_revoked_at',
        'viewed_at',
        'responded_at',
        'responder_name',
        'dispute_note',
        'dispute_claimed_amount',
        'triage_status',
        'triage_result',
        'triaged_at',
        'note',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy biên bản đối chiếu công nợ');
    }

    const [mapped] = await mapRowsForCaller(ctx, [row as unknown as RawBalanceConfirmationSelect]);
    return mapped!;
  },
});

export const balanceConfirmationCommands = [
  balanceConfirmationCreate,
  balanceConfirmationLinkRotate,
  balanceConfirmationLinkRevoke,
  balanceConfirmationCancel,
  balanceConfirmationMarkSent,
  balanceConfirmationTriageDispute,
  balanceConfirmationMarkTriageFailed,
];

export const balanceConfirmationQueries = [
  balanceConfirmationList,
  balanceConfirmationGet,
];
