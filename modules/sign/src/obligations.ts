// SPDX-License-Identifier: AGPL-3.0-only
// Post-signature agreement terms, renewal notice windows, milestone obligations, and Vy Today surfacing (Slice 4e, #3821).
// Every write runs through Runtime.execute(); contract_value uses NUMERIC(20,4) and decimal.js (@ludy/l10n-vn) end to end;
// AI proposals remain tainted inside proposal_json until explicit human confirmation via sign.obligation.upsert;
// only confirmed obligations on completed envelopes surface on /sign/envelopes Renewals and Vy's Home (sign.obligations.today).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { type MemberRole, type SignObligationStatus } from '@ludy/db';
import {
  SIGN_MAX_PAGES,
  SIGN_OBLIGATION_CITATION_FIELDS,
  SIGN_OBLIGATION_ITEM_STATUSES,
  TODAY_ITEMS_MAX,
  tableWrite,
  vietnamToday,
  zId,
  zSignCurrencyCode,
  zSignDepositProposal,
  zSignObligationBatchConfirmInput,
  zSignObligationCompleteItemInput,
  zSignObligationDate,
  zSignObligationDismissInput,
  zSignObligationPendingProposalsListInput,
  zSignObligationRenewalsListInput,
  zSignObligationUpsertInput,
  zTodayItems,
  type SignDepositProposalContract,
  type SignEnvelopeObligationRecordContract,
  type SignMonthlyValueCurrencyBucket,
  type SignMonthlyValueRollupContract,
  type SignObligationBatchConfirmResult,
  type SignObligationCitationContract,
  type SignObligationItemContract,
  type SignObligationPendingProposalItem,
  type SignObligationPendingProposalsListResult,
  type SignObligationProposalContract,
  type SignObligationRenewalListItem,
  type SignObligationRenewalsListResult,
  type SignObligationRenewalsSummary,
  type SignRadarDepositItem,
  type TodayItem,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { Decimal, isValidCalendarDate, money, toMoney } from '@ludy/l10n-vn';
import {
  applyEnvelopeVisibilityFilter,
  assertCanAccessEnvelopeRow,
  canAccessEnvelopeRow,
  isHrPrivilegedRole,
} from './hr-visibility.ts';
import {
  applyMeetingMinutesVisibilityFilter,
  assertCanAccessMeetingMinutesEnvelopeRow,
  canAccessMeetingMinutesEnvelopeRow,
} from './meeting-visibility.ts';
import { trimDepositDecimalString } from './deposit.ts';
import { extractPricingTableDealValue } from './pulse.ts';
import { signManifest } from './manifest.ts';
import { resolvePrimaryEnvelopeDocMap, resolvePrimaryEnvelopeDocMeta, type SignCommandList, type SignQueryList } from './shared.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const RENEWAL_NOTICE_ALERT_WINDOW_DAYS = 30;
export const OBLIGATION_DUE_SOON_DAYS = 7;
export const MONTHLY_ROLLUP_PRICING_BATCH_SIZE = 100;
export const MONTHLY_ROLLUP_PRICING_MAX_ROWS = 2000;
const OBLIGATION_TODAY_ROW_LIMIT = 500;
const MAX_CONTRACT_DECIMAL = new Decimal('9999999999999999.9999');
const FORMAT_CONTROL_RE = /\p{Cf}+/gu;
const CITATION_FIELD_SET: ReadonlySet<string> = new Set(SIGN_OBLIGATION_CITATION_FIELDS);
const ITEM_STATUS_SET: ReadonlySet<string> = new Set(SIGN_OBLIGATION_ITEM_STATUSES);

const target = <T extends { envelopeId: string }>(input: T) => ({
  type: 'sign.envelope_obligation',
  id: input.envelopeId,
});

const OBLIGATION_PROPOSE_WRITE = tableWrite(
  signManifest.tables,
  'ludy_sign',
  'envelope_obligation',
  ['org_id', 'envelope_id', 'proposal_json', 'prompt_version', 'status', 'created_by', 'updated_at'],
);

const OBLIGATION_UPSERT_WRITE = tableWrite(
  signManifest.tables,
  'ludy_sign',
  'envelope_obligation',
  [
    'org_id',
    'envelope_id',
    'counterparty_name',
    'counterparty_tax_code',
    'effective_date',
    'expiry_date',
    'renewal_notice_days',
    'auto_renew',
    'contract_value',
    'currency',
    'obligations_json',
    'proposal_json',
    'status',
    'confirmed_by',
    'confirmed_at',
    'created_by',
    'updated_at',
  ],
);

const OBLIGATION_DISMISS_WRITE = tableWrite(
  signManifest.tables,
  'ludy_sign',
  'envelope_obligation',
  ['proposal_json', 'status', 'updated_at'],
);

const OBLIGATION_COMPLETE_ITEM_WRITE = tableWrite(
  signManifest.tables,
  'ludy_sign',
  'envelope_obligation',
  ['obligations_json', 'updated_at'],
);

export interface SignObligationSource {
  envelopeId: string;
  status: string;
  sourceKind?: string;
  inspectStatus: string;
  sourceSha256: string;
  sourceFileId: string;
  sourceStorageKey: string;
  sourceGeneration: string;
  title: string;
  pageCount: number | null;
  aiStopped: boolean;
}

export interface SignObligationTodayRow {
  envelopeId: string;
  sourceKind: string;
  createdBy: string;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
  obligations: readonly SignObligationItemContract[];
}

function stripFormatControl(value: string): string {
  return value.replace(FORMAT_CONTROL_RE, '');
}

function cleanLine(value: string, max: number): string {
  const one = stripFormatControl(value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(one);
  return points.length <= max ? one : points.slice(0, max).join('').trimEnd();
}

function normalizeSearchText(value: string): string {
  return stripFormatControl(value.normalize('NFKC'))
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .toLowerCase()
    .replace(/\s*%/g, '%')
    .replace(/\s+/g, ' ')
    .trim();
}

function assertUser(ctx: QueryContext | CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can perform this action');
  }
  return ctx.actor.userId;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

function dateOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const trimmed = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

export function validateIsoCalendarDate(raw: string | null | undefined, fieldLabel: string): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const cleaned = stripFormatControl(raw).trim();
  if (!isValidCalendarDate(cleaned)) {
    throw new DomainError('SIGN_OBLIGATION_INVALID_DATE', 422, `Invalid calendar date for ${fieldLabel}`);
  }
  return cleaned;
}

export function normalizeObligationTaxCode(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = stripFormatControl(raw).trim();
  if (!cleaned) return null;
  const digits = cleaned.replace(/[\s.\-\u2013\u2014]+/g, '');
  return /^\d{10}(\d{3})?$/.test(digits) ? digits : null;
}

export function parseObligationTaxCode(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = stripFormatControl(raw).trim();
  if (cleaned === '') return null;
  const normalized = normalizeObligationTaxCode(cleaned);
  if (normalized === null) {
    throw new DomainError(
      'SIGN_OBLIGATION_INVALID_TAX_CODE',
      422,
      'Counterparty tax code (MST) must be 10 or 13 digits',
    );
  }
  return normalized;
}

const MST_LABEL_RE =
  /(?:^|[^a-z0-9])(?:mst|ma\s*so\s*thue|ma\s*so\s*doanh\s*nghiep|msdn|tax\s*code|tax\s*id)(?:$|[^a-z0-9])/gi;
const MST_TIN_ACRONYM_RE = /(?:^|[^A-Za-z0-9])TIN(?:$|[^A-Za-z0-9])/g;
const NON_MST_LABEL_RE =
  /(?:^|[^a-z0-9])(?:dt|sdt|dien\s*thoai|di\s*dong|hotline|lien\s*he|tel|phone|fax|stk|so\s*tai\s*khoan|tai\s*khoan|cccd|cmnd)(?:$|[^a-z0-9])/gi;

function foldLabelPrefix(raw: string): string {
  return stripFormatControl(raw.normalize('NFKC'))
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
}

function hasTaxCodeLabelBefore(quote: string, matchIndex: number): boolean {
  const rawWindow = stripFormatControl(quote.slice(Math.max(0, matchIndex - 48), matchIndex));
  const window = foldLabelPrefix(rawWindow);
  let lastMstEnd = -1;
  for (const m of window.matchAll(MST_LABEL_RE)) {
    lastMstEnd = (m.index ?? 0) + m[0].length;
  }
  let rawTinEnd = -1;
  for (const m of rawWindow.matchAll(MST_TIN_ACRONYM_RE)) {
    rawTinEnd = (m.index ?? 0) + m[0].length;
  }
  if (lastMstEnd < 0 && rawTinEnd < 0) return false;
  const tail =
    rawTinEnd > lastMstEnd ? foldLabelPrefix(rawWindow.slice(rawTinEnd)) : window.slice(lastMstEnd);
  if (/\d/.test(tail)) return false;
  NON_MST_LABEL_RE.lastIndex = 0;
  return !NON_MST_LABEL_RE.test(tail);
}

function isTaxCodeGroundedInQuote(taxCode: string, quote: string): boolean {
  const cleanedQuote = stripFormatControl(quote);
  const patterns = [
    /(?<!\d)\d+(?:[.\-\u2013\u2014]+\d+)*(?!\d)/g,
    /(?<!\d)\d{10}(?:[\s.\-\u2013\u2014]+\d{3})?(?!(?:[.\-\u2013\u2014]+\d)|\d)/g,
    /(?<!\d)\d{4}\s\d{3}\s\d{3}(?:[\s.\-\u2013\u2014]+\d{3})?(?!(?:[.\-\u2013\u2014]+\d)|\d)/g,
  ];
  for (const re of patterns) {
    for (const m of cleanedQuote.matchAll(re)) {
      const candidate = m[0].replace(/[\s.\-\u2013\u2014]+/g, '');
      if (candidate !== taxCode) continue;
      const start = m.index ?? 0;
      const after = cleanedQuote.slice(start + m[0].length);
      if (taxCode.length === 10 && /^[\s.\-\u2013\u2014]+\d{3}(?!\d)/.test(after)) {
        continue;
      }
      if (hasTaxCodeLabelBefore(cleanedQuote, start)) {
        return true;
      }
    }
  }
  return false;
}

export function parseContractValueDecimal(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = stripFormatControl(raw).trim().replace(/\s+/g, '');
  if (cleaned === '') return null;
  if (!/^\d+(\.\d{1,4})?$/.test(cleaned)) {
    throw new DomainError(
      'SIGN_OBLIGATION_INVALID_VALUE',
      422,
      'Contract value must be a non-negative decimal string with up to 4 decimal places',
    );
  }
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = money(cleaned);
  } catch {
    throw new DomainError(
      'SIGN_OBLIGATION_INVALID_VALUE',
      422,
      'Contract value must be a valid decimal string',
    );
  }
  if (!dec.isFinite() || dec.isNegative() || dec.greaterThan(MAX_CONTRACT_DECIMAL)) {
    throw new DomainError(
      'SIGN_OBLIGATION_INVALID_VALUE',
      422,
      'Contract value exceeds allowed NUMERIC(20,4) bounds',
    );
  }
  return toMoney(dec);
}

function formatStoredContractDecimal(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  try {
    return toMoney(money(text));
  } catch {
    return null;
  }
}

export function dayEpochDays(ymd: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return Number.NaN;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export function addDaysIso(ymd: string, deltaDays: number): string {
  const epochDays = dayEpochDays(ymd);
  const dt = new Date(epochDays * 86_400_000 + deltaDays * 86_400_000);
  return dt.toISOString().slice(0, 10);
}

export function parseStoredObligationItems(raw: unknown): SignObligationItemContract[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: SignObligationItemContract[] = [];
  for (const [idx, entry] of list.entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? cleanLine(obj.title, 300) : '';
    if (!title) continue;
    const rawId = typeof obj.id === 'string' ? cleanLine(obj.id, 80) : '';
    const id = rawId || `item-${idx + 1}`;
    const rawDue = typeof obj.dueDate === 'string' ? obj.dueDate.trim() : null;
    const dueDate = rawDue && isValidCalendarDate(rawDue) ? rawDue : null;
    const rawStatus = typeof obj.status === 'string' ? obj.status.trim() : 'pending';
    const status = ITEM_STATUS_SET.has(rawStatus) ? (rawStatus as 'pending' | 'completed') : 'pending';
    const completedAt =
      status === 'completed' && typeof obj.completedAt === 'string' && obj.completedAt.trim()
        ? obj.completedAt.trim()
        : null;
    const pageNumber =
      typeof obj.pageNumber === 'number' &&
      Number.isInteger(obj.pageNumber) &&
      obj.pageNumber >= 1 &&
      obj.pageNumber <= SIGN_MAX_PAGES
        ? obj.pageNumber
        : null;
    const quoteExcerpt =
      typeof obj.quoteExcerpt === 'string' && obj.quoteExcerpt.trim().length > 0
        ? cleanLine(obj.quoteExcerpt, 1000)
        : null;
    const proposedByAi = obj.proposedByAi === true;
    out.push({
      id,
      title,
      dueDate,
      status,
      completedAt,
      pageNumber,
      quoteExcerpt,
      proposedByAi,
    });
  }
  return out;
}

export function parseStoredProposal(raw: unknown): SignObligationProposalContract | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const counterpartyName =
    typeof rec.counterpartyName === 'string' && rec.counterpartyName.trim().length > 0
      ? cleanLine(rec.counterpartyName, 300)
      : null;
  const counterpartyTaxCode =
    typeof rec.counterpartyTaxCode === 'string'
      ? normalizeObligationTaxCode(rec.counterpartyTaxCode)
      : null;
  const effectiveDate =
    typeof rec.effectiveDate === 'string' && isValidCalendarDate(rec.effectiveDate.trim())
      ? rec.effectiveDate.trim()
      : null;
  const expiryDate =
    typeof rec.expiryDate === 'string' && isValidCalendarDate(rec.expiryDate.trim())
      ? rec.expiryDate.trim()
      : null;
  const renewalNoticeDays =
    typeof rec.renewalNoticeDays === 'number' &&
    Number.isInteger(rec.renewalNoticeDays) &&
    rec.renewalNoticeDays >= 0 &&
    rec.renewalNoticeDays <= 365
      ? rec.renewalNoticeDays
      : null;
  const autoRenew = rec.autoRenew === true;
  const contractValue = formatStoredContractDecimal(rec.contractValue);
  const rawCurrency = typeof rec.currency === 'string' ? rec.currency.trim().toUpperCase() : '';
  const currency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND';

  const citations: SignObligationCitationContract[] = [];
  if (Array.isArray(rec.citations)) {
    for (const c of rec.citations) {
      if (!c || typeof c !== 'object') continue;
      const cite = c as Record<string, unknown>;
      const field = typeof cite.field === 'string' ? cite.field.trim() : '';
      const pageNumber = cite.pageNumber;
      const quoteExcerpt = typeof cite.quoteExcerpt === 'string' ? cleanLine(cite.quoteExcerpt, 1000) : '';
      if (
        CITATION_FIELD_SET.has(field) &&
        typeof pageNumber === 'number' &&
        Number.isInteger(pageNumber) &&
        pageNumber >= 1 &&
        pageNumber <= SIGN_MAX_PAGES &&
        quoteExcerpt.length > 0
      ) {
        citations.push({
          field: field as SignObligationCitationContract['field'],
          pageNumber,
          quoteExcerpt,
        });
      }
    }
  }

  const obligations: SignObligationProposalContract['obligations'] = [];
  if (Array.isArray(rec.obligations)) {
    for (const [idx, item] of rec.obligations.entries()) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      const title = typeof o.title === 'string' ? cleanLine(o.title, 300) : '';
      const pageNumber = o.pageNumber;
      const quoteExcerpt = typeof o.quoteExcerpt === 'string' ? cleanLine(o.quoteExcerpt, 1000) : '';
      if (
        !title ||
        typeof pageNumber !== 'number' ||
        !Number.isInteger(pageNumber) ||
        pageNumber < 1 ||
        pageNumber > SIGN_MAX_PAGES ||
        !quoteExcerpt
      ) {
        continue;
      }
      const dueDate =
        typeof o.dueDate === 'string' && isValidCalendarDate(o.dueDate.trim()) ? o.dueDate.trim() : null;
      const rawId = typeof o.id === 'string' ? cleanLine(o.id, 80) : '';
      obligations.push({
        id: rawId || `obl-${idx + 1}`,
        title,
        dueDate,
        status: o.status === 'completed' ? 'completed' : 'pending',
        pageNumber,
        quoteExcerpt,
        proposedByAi: true,
      });
    }
  }

  const depositParsed =
    rec.depositProposal && typeof rec.depositProposal === 'object'
      ? zSignDepositProposal.safeParse(rec.depositProposal)
      : null;
  const depositProposal = depositParsed?.success ? depositParsed.data : undefined;

  return {
    counterpartyName,
    counterpartyTaxCode,
    effectiveDate,
    expiryDate,
    renewalNoticeDays,
    autoRenew,
    contractValue,
    currency,
    citations,
    obligations,
    ...(depositProposal ? { depositProposal } : {}),
    proposedByAi: true,
  };
}

export interface ObligationDbRow {
  org_id: string;
  id: string;
  envelope_id: string;
  counterparty_name: string | null;
  counterparty_tax_code?: string | null;
  effective_date: Date | string | null;
  expiry_date: Date | string | null;
  renewal_notice_days: number | null;
  auto_renew: boolean;
  contract_value: string | null;
  currency: string;
  obligations_json: unknown;
  proposal_json: unknown;
  prompt_version: string | null;
  status: SignObligationStatus;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  superseded_by_envelope_id?: string | null;
  superseded_at?: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function toObligationRecord(
  row: ObligationDbRow,
  supersededByTitle: string | null = null,
): SignEnvelopeObligationRecordContract {
  const rawCurrency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : '';
  const visibleSupersededId =
    row.superseded_by_envelope_id && supersededByTitle !== null ? row.superseded_by_envelope_id : null;
  return {
    id: row.id,
    orgId: row.org_id,
    envelopeId: row.envelope_id,
    status: row.status,
    counterpartyName:
      typeof row.counterparty_name === 'string' && row.counterparty_name.trim().length > 0
        ? cleanLine(row.counterparty_name, 300)
        : null,
    counterpartyTaxCode: normalizeObligationTaxCode(row.counterparty_tax_code),
    effectiveDate: dateOrNull(row.effective_date),
    expiryDate: dateOrNull(row.expiry_date),
    renewalNoticeDays: row.renewal_notice_days ?? null,
    autoRenew: Boolean(row.auto_renew),
    contractValue: formatStoredContractDecimal(row.contract_value),
    currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND',
    obligations: parseStoredObligationItems(row.obligations_json),
    proposal: parseStoredProposal(row.proposal_json),
    promptVersion: row.prompt_version ? cleanLine(row.prompt_version, 32) : null,
    confirmedBy: row.confirmed_by ?? null,
    confirmedAt: isoOrNull(row.confirmed_at),
    supersededByEnvelopeId: visibleSupersededId,
    supersededByTitle: visibleSupersededId ? supersededByTitle : null,
    supersededAt: isoOrNull(row.superseded_at),
    createdBy: row.created_by ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function loadVisibleSupersedingTitle(
  ctx: Pick<QueryContext | CommandContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  supersededByEnvelopeId: string | null | undefined,
): Promise<string | null> {
  if (!supersededByEnvelopeId) return null;
  const supEnv = await ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select(['id', 'title', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', supersededByEnvelopeId)
    .executeTakeFirst();
  if (
    supEnv &&
    canAccessEnvelopeRow(ctx, supEnv) &&
    (await canAccessMeetingMinutesEnvelopeRow(ctx, supEnv))
  ) {
    return cleanLine(supEnv.title, 300);
  }
  return null;
}

async function isSignAiStoppedOnTrx(
  trx: QueryContext['trx'] | CommandContext['trx'],
  orgId: string,
): Promise<boolean> {
  const stopped = await trx
    .selectFrom('ludy_kernel.kill_switch')
    .select('id')
    .where('org_id', '=', orgId)
    .where('released_at', 'is', null)
    .where((eb) =>
      eb.or([eb('scope', '=', 'org'), eb.and([eb('scope', '=', 'module'), eb('target', '=', 'sign')])]),
    )
    .limit(1)
    .executeTakeFirst();
  const { rows: globalStopped } = await sql<{ on: boolean }>`
    SELECT ludy_kernel.global_kill_switch_on('ai') AS on
  `.execute(trx);
  return Boolean(stopped || globalStopped[0]?.on);
}

const zExtractedPage = z.strictObject({
  page: z.number().int().min(1).max(SIGN_MAX_PAGES),
  text: z.string().max(250_000),
});

const zIncomingProposalCitation = z.strictObject({
  field: z.string().min(1).max(64),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string().min(1).max(1000),
});

const zIncomingProposedObligation = z.strictObject({
  id: z.string().min(1).max(80).optional(),
  title: z.string().min(1).max(300),
  dueDate: zSignObligationDate.nullable().optional(),
  status: z.enum(SIGN_OBLIGATION_ITEM_STATUSES).optional(),
  pageNumber: z.number().int().min(1).max(SIGN_MAX_PAGES),
  quoteExcerpt: z.string().min(1).max(1000),
  proposedByAi: z.boolean().optional(),
});

const zObligationProposeCommandInput = z.strictObject({
  envelopeId: zId,
  promptVersion: z.string().trim().min(1).max(32).default('v1'),
  proposal: z.strictObject({
    counterpartyName: z.string().max(300).nullable().optional(),
    counterpartyTaxCode: z.string().max(32).nullable().optional(),
    effectiveDate: zSignObligationDate.nullable().optional(),
    expiryDate: zSignObligationDate.nullable().optional(),
    renewalNoticeDays: z.number().int().min(0).max(365).nullable().optional(),
    autoRenew: z.boolean().default(false),
    contractValue: z.string().max(64).nullable().optional(),
    currency: zSignCurrencyCode.default('VND'),
    citations: z.array(zIncomingProposalCitation).max(20).default([]),
    obligations: z.array(zIncomingProposedObligation).max(20).default([]),
    depositProposal: zSignDepositProposal.nullable().optional(),
    proposedByAi: z.boolean().optional(),
  }),
  extractedPages: z.array(zExtractedPage).max(SIGN_MAX_PAGES).optional(),
});

function sanitizeIncomingProposal(
  raw: z.infer<typeof zObligationProposeCommandInput>['proposal'],
  pageCount: number | null,
  extractedPages: readonly { page: number; text: string }[] | undefined,
): SignObligationProposalContract {
  const maxPage = pageCount ?? SIGN_MAX_PAGES;
  const pageNormMap =
    extractedPages && extractedPages.length > 0
      ? new Map(extractedPages.map((p) => [p.page, normalizeSearchText(p.text)]))
      : null;

  const citationsByField = new Map<SignObligationCitationContract['field'], SignObligationCitationContract>();
  for (const c of raw.citations) {
    const field = stripFormatControl(c.field).trim();
    if (!CITATION_FIELD_SET.has(field)) continue;
    const typedField = field as SignObligationCitationContract['field'];
    if (citationsByField.has(typedField)) continue;
    if (c.pageNumber < 1 || c.pageNumber > maxPage) continue;
    const quoteExcerpt = cleanLine(c.quoteExcerpt, 1000);
    const normQuote = normalizeSearchText(quoteExcerpt);
    if (normQuote.length < 4) continue;
    if (pageNormMap && !(pageNormMap.get(c.pageNumber) ?? '').includes(normQuote)) continue;
    citationsByField.set(typedField, { field: typedField, pageNumber: c.pageNumber, quoteExcerpt });
  }

  const keptCitations: SignObligationCitationContract[] = [];

  let counterpartyName: string | null = null;
  if (raw.counterpartyName && raw.counterpartyName.trim().length > 0) {
    const cleaned = cleanLine(raw.counterpartyName, 300);
    const cite = citationsByField.get('counterpartyName');
    if (cleaned && cite && normalizeSearchText(cite.quoteExcerpt).includes(normalizeSearchText(cleaned))) {
      counterpartyName = cleaned;
      keptCitations.push(cite);
    }
  }

  let counterpartyTaxCode: string | null = null;
  if (raw.counterpartyTaxCode && raw.counterpartyTaxCode.trim().length > 0) {
    const normalizedMst = normalizeObligationTaxCode(raw.counterpartyTaxCode);
    const cite = citationsByField.get('counterpartyTaxCode');
    if (normalizedMst && cite && isTaxCodeGroundedInQuote(normalizedMst, cite.quoteExcerpt)) {
      counterpartyTaxCode = normalizedMst;
      keptCitations.push(cite);
    }
  }

  let effectiveDate: string | null = null;
  if (raw.effectiveDate && isValidCalendarDate(raw.effectiveDate)) {
    const cite = citationsByField.get('effectiveDate');
    if (cite) {
      effectiveDate = raw.effectiveDate;
      keptCitations.push(cite);
    }
  }

  let expiryDate: string | null = null;
  if (
    raw.expiryDate &&
    isValidCalendarDate(raw.expiryDate) &&
    (effectiveDate === null || raw.expiryDate >= effectiveDate)
  ) {
    const cite = citationsByField.get('expiryDate');
    if (cite) {
      expiryDate = raw.expiryDate;
      keptCitations.push(cite);
    }
  }

  let renewalNoticeDays: number | null = null;
  if (raw.renewalNoticeDays !== null && raw.renewalNoticeDays !== undefined) {
    const cite = citationsByField.get('renewalNoticeDays');
    if (cite && raw.renewalNoticeDays >= 0 && raw.renewalNoticeDays <= 365) {
      renewalNoticeDays = raw.renewalNoticeDays;
      keptCitations.push(cite);
    }
  }

  let autoRenew = false;
  if (raw.autoRenew === true) {
    const cite = citationsByField.get('autoRenew');
    if (cite) {
      autoRenew = true;
      keptCitations.push(cite);
    }
  }

  let contractValue: string | null = null;
  if (raw.contractValue && raw.contractValue.trim().length > 0) {
    const cite = citationsByField.get('contractValue');
    if (cite) {
      try {
        const parsed = parseContractValueDecimal(raw.contractValue);
        if (parsed !== null) {
          contractValue = parsed;
          keptCitations.push(cite);
        }
      } catch {
        contractValue = null;
      }
    }
  }

  const obligations: SignObligationProposalContract['obligations'] = [];
  for (const [idx, item] of raw.obligations.entries()) {
    if (item.pageNumber < 1 || item.pageNumber > maxPage) continue;
    const title = cleanLine(item.title, 300);
    const quoteExcerpt = cleanLine(item.quoteExcerpt, 1000);
    const normQuote = normalizeSearchText(quoteExcerpt);
    if (!title || normQuote.length < 4) continue;
    if (pageNormMap && !(pageNormMap.get(item.pageNumber) ?? '').includes(normQuote)) continue;
    const dueDate = item.dueDate && isValidCalendarDate(item.dueDate) ? item.dueDate : null;
    const id = item.id ? cleanLine(item.id, 80) : `obl-${idx + 1}-p${item.pageNumber}`;
    obligations.push({
      id: id || `obl-${idx + 1}`,
      title,
      dueDate,
      status: 'pending',
      pageNumber: item.pageNumber,
      quoteExcerpt,
      proposedByAi: true,
    });
  }

  let depositProposal: SignDepositProposalContract | undefined;
  if (raw.depositProposal && raw.depositProposal.currency === 'VND') {
    const depPage = raw.depositProposal.pageNumber;
    const depQuote = cleanLine(raw.depositProposal.quoteExcerpt, 1000);
    const depNorm = normalizeSearchText(depQuote);
    if (
      depPage >= 1 &&
      depPage <= maxPage &&
      depNorm.length >= 4 &&
      (!pageNormMap || (pageNormMap.get(depPage) ?? '').includes(depNorm))
    ) {
      try {
        const depAmount = parseContractValueDecimal(raw.depositProposal.amount);
        const depDueDays =
          raw.depositProposal.dueDays !== null &&
          Number.isInteger(raw.depositProposal.dueDays) &&
          raw.depositProposal.dueDays >= 0 &&
          raw.depositProposal.dueDays <= 365
            ? raw.depositProposal.dueDays
            : null;
        const rawDepPct = raw.depositProposal.depositPercent;
        const depPercentGrounded =
          typeof rawDepPct === 'number' &&
          Number.isInteger(rawDepPct) &&
          rawDepPct >= 1 &&
          rawDepPct <= 100 &&
          isDepositPercentGroundedInObligationQuote(rawDepPct, depNorm)
            ? rawDepPct
            : null;
        if (depAmount !== null && new Decimal(depAmount).gt(0)) {
          depositProposal = {
            amount: depAmount,
            currency: 'VND',
            dueDays: depDueDays,
            ...(depPercentGrounded !== null ? { depositPercent: depPercentGrounded } : {}),
            pageNumber: depPage,
            quoteExcerpt: depQuote,
            proposedByAi: true,
          };
        }
      } catch {
        depositProposal = undefined;
      }
    }
  }

  return {
    counterpartyName,
    counterpartyTaxCode,
    effectiveDate,
    expiryDate,
    renewalNoticeDays,
    autoRenew,
    contractValue,
    currency: raw.currency,
    citations: keptCitations,
    obligations,
    ...(depositProposal ? { depositProposal } : {}),
    proposedByAi: true,
  };
}

const OBLIGATION_DEPOSIT_PERCENT_QUOTE_RE = /(?<![\p{L}\p{N}.,+\-\u2212])([1-9]\d{0,2})\s*%/gu;
const OBLIGATION_DEPOSIT_CLAUSE_SPLIT_RE = /[;。\n]|,(?!\d)|(?<!\d)\.(?!\d)/u;
const OBLIGATION_DEPOSIT_TERM_RE =
  /(?<![\p{L}\p{N}])(?:đặt\s+cọc|tạm\s+ứng|cọc|dat\s+coc|tam\s+ung|coc|advance\s+payment|deposit)(?![\p{L}\p{N}])/giu;
const OBLIGATION_NON_DEPOSIT_PERCENT_TERM_RE =
  /(?<![\p{L}\p{N}])(?:phạt|vi\s+phạm|bồi\s+thường|lãi(?:\s+suất)?|thuế|gtgt|vat|chiết\s+khấu|giảm(?:\s+giá)?|thanh\s+toán|còn\s+lại|quyết\s+toán|phat|vi\s+pham|boi\s+thuong|lai(?:\s+suat)?|thue|chiet\s+khau|giam(?:\s+gia)?|thanh\s+toan|con\s+lai|quyet\s+toan|penalty|penalties|interest|tax|discount|fine|late\s+fee|remaining|balance|final\s+payment|payment)(?![\p{L}\p{N}])/giu;
const OBLIGATION_IMMEDIATE_NON_DEPOSIT_AFTER_RE =
  /^\s*(?:phạt|vi\s+phạm|bồi\s+thường|lãi(?:\s+suất)?|thuế|gtgt|vat|chiết\s+khấu|giảm(?:\s+giá)?|thanh\s+toán|còn\s+lại|quyết\s+toán|phat|vi\s+pham|boi\s+thuong|lai(?:\s+suat)?|thue|chiet\s+khau|giam(?:\s+gia)?|thanh\s+toan|con\s+lai|quyet\s+toan|penalty|penalties|interest|tax|discount|fine|late\s+fee|remaining|balance|final\s+payment|payment)(?![\p{L}\p{N}])/iu;

function isDepositPercentGroundedInObligationQuote(percent: number, normalizedQuote: string): boolean {
  for (const clause of normalizedQuote.split(OBLIGATION_DEPOSIT_CLAUSE_SPLIT_RE)) {
    for (const m of clause.matchAll(OBLIGATION_DEPOSIT_PERCENT_QUOTE_RE)) {
      const parsed = Number.parseInt(m[1]!, 10);
      if (parsed !== percent) continue;
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const before = clause.slice(Math.max(0, start - 64), start);
      const after = clause.slice(end, Math.min(clause.length, end + 32));
      let lastDepositBefore = -1;
      for (const dm of before.matchAll(OBLIGATION_DEPOSIT_TERM_RE)) {
        lastDepositBefore = (dm.index ?? 0) + dm[0].length;
      }
      let lastNonDepositBefore = -1;
      for (const nm of before.matchAll(OBLIGATION_NON_DEPOSIT_PERCENT_TERM_RE)) {
        lastNonDepositBefore = (nm.index ?? 0) + nm[0].length;
      }
      if (OBLIGATION_IMMEDIATE_NON_DEPOSIT_AFTER_RE.test(after)) continue;
      if (lastNonDepositBefore > lastDepositBefore) continue;
      if (lastDepositBefore >= 0) {
        if (before.slice(lastDepositBefore).includes('%')) continue;
        return true;
      }
      let firstDepositAfter = Number.POSITIVE_INFINITY;
      for (const dm of after.matchAll(OBLIGATION_DEPOSIT_TERM_RE)) {
        firstDepositAfter = Math.min(firstDepositAfter, dm.index ?? 0);
      }
      let firstNonDepositAfter = Number.POSITIVE_INFINITY;
      for (const nm of after.matchAll(OBLIGATION_NON_DEPOSIT_PERCENT_TERM_RE)) {
        firstNonDepositAfter = Math.min(firstNonDepositAfter, nm.index ?? 0);
      }
      if (firstDepositAfter < firstNonDepositAfter && !after.slice(0, firstDepositAfter).includes('%')) return true;
    }
  }
  return false;
}

const obligationPropose = defineCommand({
  name: 'sign.obligation.propose',
  input: zObligationProposeCommandInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [OBLIGATION_PROPOSE_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeObligationRecordContract> => {
    if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only workspace members or system workers can store obligation proposals');
    }
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');
    if (env.status !== 'completed') {
      throw new DomainError(
        'SIGN_OBLIGATION_ENVELOPE_NOT_COMPLETED',
        409,
        'Post-signature obligations can only be proposed on completed envelopes',
      );
    }

    const primary = await resolvePrimaryEnvelopeDocMeta(ctx.trx, ctx.orgId, env);
    const sanitized = sanitizeIncomingProposal(input.proposal, primary.pageCount, input.extractedPages);
    const existing = await ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .forUpdate()
      .executeTakeFirst();

    const now = new Date();
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    let saved: ObligationDbRow | undefined;

    if (existing) {
      // Preserve human-confirmed status and confirmed terms until a human explicitly saves/confirms the new proposal.
      const nextStatus: SignObligationStatus = existing.status === 'confirmed' ? 'confirmed' : 'proposed';
      saved = await ctx.trx
        .updateTable('ludy_sign.envelope_obligation')
        .set({
          proposal_json: JSON.stringify(sanitized),
          prompt_version: cleanLine(input.promptVersion, 32) || 'v1',
          status: nextStatus,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirst();
    } else {
      saved = await ctx.trx
        .insertInto('ludy_sign.envelope_obligation')
        .values({
          org_id: ctx.orgId,
          envelope_id: env.id,
          proposal_json: JSON.stringify(sanitized),
          prompt_version: cleanLine(input.promptVersion, 32) || 'v1',
          status: 'proposed',
          created_by: actorUserId,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirst();
    }

    if (!saved) {
      throw new DomainError('INTERNAL', 500, 'Failed to persist obligation proposal');
    }
    ctx.audit({
      action: 'sign.obligation.propose',
      envelopeId: env.id,
      obligationStatus: saved.status,
      itemCount: sanitized.obligations.length,
    });
    const supersededByTitle = await loadVisibleSupersedingTitle(ctx, saved.superseded_by_envelope_id);
    return toObligationRecord(saved, supersededByTitle);
  },
});

const obligationUpsert = defineCommand({
  name: 'sign.obligation.upsert',
  input: zSignObligationUpsertInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [OBLIGATION_UPSERT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeObligationRecordContract> => {
    const userId = assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');
    if (env.status !== 'completed') {
      throw new DomainError(
        'SIGN_OBLIGATION_ENVELOPE_NOT_COMPLETED',
        409,
        'Post-signature obligations can only be saved on completed envelopes',
      );
    }

    const effectiveDate = validateIsoCalendarDate(input.effectiveDate, 'effectiveDate');
    const expiryDate = validateIsoCalendarDate(input.expiryDate, 'expiryDate');
    if (effectiveDate !== null && expiryDate !== null && expiryDate < effectiveDate) {
      throw new DomainError(
        'SIGN_OBLIGATION_DATE_ORDER',
        422,
        'Expiry date must be on or after the effective date',
      );
    }

    const contractValue = parseContractValueDecimal(input.contractValue);
    const counterpartyName =
      input.counterpartyName && input.counterpartyName.trim().length > 0
        ? cleanLine(input.counterpartyName, 300)
        : null;
    const hasCounterpartyTaxCode = input.counterpartyTaxCode !== undefined;
    const parsedCounterpartyTaxCode = hasCounterpartyTaxCode
      ? parseObligationTaxCode(input.counterpartyTaxCode)
      : undefined;
    const renewalNoticeDays = input.renewalNoticeDays ?? null;
    const currency = input.currency.toUpperCase();

    const existing = await ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .forUpdate()
      .executeTakeFirst();

    const existingCounterpartyName =
      typeof existing?.counterparty_name === 'string' && existing.counterparty_name.trim().length > 0
        ? cleanLine(existing.counterparty_name, 300)
        : null;
    const sameCounterparty =
      (existingCounterpartyName ? normalizeSearchText(existingCounterpartyName) : null) ===
      (counterpartyName ? normalizeSearchText(counterpartyName) : null);
    const counterpartyTaxCode = hasCounterpartyTaxCode
      ? (parsedCounterpartyTaxCode ?? null)
      : sameCounterparty
        ? (existing?.counterparty_tax_code ?? null)
        : null;

    const priorCompletedAtById = new Map<string, string | null>();
    if (existing) {
      for (const prev of parseStoredObligationItems(existing.obligations_json)) {
        priorCompletedAtById.set(prev.id, prev.completedAt);
      }
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const usedIds = new Set<string>();
    const primary = await resolvePrimaryEnvelopeDocMeta(ctx.trx, ctx.orgId, env);
    const maxPage = primary.pageCount ?? SIGN_MAX_PAGES;
    const obligations: SignObligationItemContract[] = input.obligations.map((item) => {
      let id = item.id ? cleanLine(item.id, 80) : '';
      if (!id || usedIds.has(id)) {
        id = `item-${randomUUID().slice(0, 8)}`;
      }
      usedIds.add(id);
      const dueDate = validateIsoCalendarDate(item.dueDate, 'dueDate');
      const status = item.status === 'completed' ? 'completed' : 'pending';
      const completedAt =
        status === 'completed' ? (priorCompletedAtById.get(id) ?? nowIso) : null;
      const pageNumber =
        item.pageNumber !== null &&
        item.pageNumber !== undefined &&
        item.pageNumber >= 1 &&
        item.pageNumber <= maxPage
          ? item.pageNumber
          : null;
      const quoteExcerpt =
        item.quoteExcerpt && item.quoteExcerpt.trim().length > 0
          ? cleanLine(item.quoteExcerpt, 1000)
          : null;
      return {
        id,
        title: cleanLine(item.title, 300),
        dueDate,
        status,
        completedAt,
        pageNumber,
        quoteExcerpt,
        proposedByAi: Boolean(item.proposedByAi),
      };
    });

    let saved: ObligationDbRow | undefined;
    if (existing) {
      saved = await ctx.trx
        .updateTable('ludy_sign.envelope_obligation')
        .set({
          counterparty_name: counterpartyName,
          counterparty_tax_code: counterpartyTaxCode,
          effective_date: effectiveDate,
          expiry_date: expiryDate,
          renewal_notice_days: renewalNoticeDays,
          auto_renew: input.autoRenew,
          contract_value: contractValue,
          currency,
          obligations_json: JSON.stringify(obligations),
          proposal_json: null,
          status: 'confirmed',
          confirmed_by: userId,
          confirmed_at: now,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirst();
    } else {
      saved = await ctx.trx
        .insertInto('ludy_sign.envelope_obligation')
        .values({
          org_id: ctx.orgId,
          envelope_id: env.id,
          counterparty_name: counterpartyName,
          counterparty_tax_code: counterpartyTaxCode,
          effective_date: effectiveDate,
          expiry_date: expiryDate,
          renewal_notice_days: renewalNoticeDays,
          auto_renew: input.autoRenew,
          contract_value: contractValue,
          currency,
          obligations_json: JSON.stringify(obligations),
          proposal_json: null,
          status: 'confirmed',
          confirmed_by: userId,
          confirmed_at: now,
          created_by: userId,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirst();
    }

    if (!saved) {
      throw new DomainError('INTERNAL', 500, 'Failed to save confirmed envelope obligations');
    }

    ctx.audit({
      action: 'sign.obligation.upsert',
      envelopeId: env.id,
      obligationStatus: 'confirmed',
      itemCount: obligations.length,
      autoRenew: input.autoRenew,
      hasContractValue: contractValue !== null,
      currency,
    });
    const supersededByTitle = await loadVisibleSupersedingTitle(ctx, saved.superseded_by_envelope_id);
    return toObligationRecord(saved, supersededByTitle);
  },
});

const obligationBatchConfirm = defineCommand({
  name: 'sign.obligation.batch_confirm',
  input: zSignObligationBatchConfirmInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({
    type: 'sign.envelope_obligation',
    id: input.items[0]?.envelopeId ?? 'batch',
  }),
  writes: [OBLIGATION_UPSERT_WRITE],
  handler: async (ctx, input): Promise<SignObligationBatchConfirmResult> => {
    const userId = assertUser(ctx);

    const seenEnvelopeIds = new Set<string>();
    const normalizedItems = input.items.map((item) => ({
      ...item,
      envelopeId: item.envelopeId.toLowerCase(),
    }));
    const envelopeIds: string[] = [];
    for (const item of normalizedItems) {
      if (seenEnvelopeIds.has(item.envelopeId)) {
        throw new DomainError(
          'SIGN_OBLIGATION_DUPLICATE_ENVELOPE',
          422,
          'Duplicate envelopeId in batch_confirm request',
        );
      }
      seenEnvelopeIds.add(item.envelopeId);
      envelopeIds.push(item.envelopeId);
    }

    const envRows = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
        'page_count',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', envelopeIds)
      .execute();

    const envById = new Map(envRows.map((e) => [e.id, e]));
    for (const envId of envelopeIds) {
      const env = envById.get(envId);
      if (!env) {
        throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
      }
      assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
      await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');
      if (env.status !== 'completed') {
        throw new DomainError(
          'SIGN_OBLIGATION_ENVELOPE_NOT_COMPLETED',
          409,
          'Post-signature obligations can only be confirmed on completed envelopes',
        );
      }
    }

    const [existingRows, primaryDocByEnvelope] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_obligation')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', envelopeIds)
        .orderBy('envelope_id', 'asc')
        .forUpdate()
        .execute(),
      resolvePrimaryEnvelopeDocMap(ctx.trx, ctx.orgId, envelopeIds),
    ]);
    const existingByEnvId = new Map(existingRows.map((row) => [row.envelope_id, row]));

    const now = new Date();
    const nowIso = now.toISOString();
    const savedByEnvId = new Map<string, ObligationDbRow>();

    // Write in deterministic sorted envelopeId order to avoid concurrent INSERT deadlocks (40P01).
    const sortedItems = [...normalizedItems].sort((a, b) =>
      a.envelopeId < b.envelopeId ? -1 : a.envelopeId > b.envelopeId ? 1 : 0,
    );

    for (const item of sortedItems) {
      const env = envById.get(item.envelopeId)!;
      const existing = existingByEnvId.get(env.id);
      if (existing?.status === 'confirmed') {
        throw new DomainError(
          'SIGN_OBLIGATION_ALREADY_CONFIRMED',
          409,
          'Envelope obligations are already confirmed; use sign.obligation.upsert to edit confirmed terms',
        );
      }
      if (existing && (existing.status !== 'proposed' || existing.superseded_by_envelope_id !== null)) {
        throw new DomainError(
          'SIGN_OBLIGATION_NOT_CONFIRMABLE',
          409,
          'Obligation proposal was dismissed or superseded and cannot be batch confirmed',
        );
      }

      const effectiveDate = validateIsoCalendarDate(item.effectiveDate, 'effectiveDate');
      const expiryDate = validateIsoCalendarDate(item.expiryDate, 'expiryDate');
      if (effectiveDate !== null && expiryDate !== null && expiryDate < effectiveDate) {
        throw new DomainError(
          'SIGN_OBLIGATION_DATE_ORDER',
          422,
          'Expiry date must be on or after the effective date',
        );
      }

      const contractValue = parseContractValueDecimal(item.contractValue);
      const counterpartyName =
        item.counterpartyName && item.counterpartyName.trim().length > 0
          ? cleanLine(item.counterpartyName, 300)
          : null;
      const counterpartyTaxCode = parseObligationTaxCode(item.counterpartyTaxCode);
      const renewalNoticeDays = item.renewalNoticeDays ?? null;
      const currency = item.currency.toUpperCase();

      const priorCompletedAtById = new Map<string, string | null>();
      if (existing) {
        for (const prev of parseStoredObligationItems(existing.obligations_json)) {
          priorCompletedAtById.set(prev.id, prev.completedAt);
        }
      }

      const primary = primaryDocByEnvelope.get(env.id);
      const maxPage = primary?.pageCount ?? env.page_count ?? SIGN_MAX_PAGES;
      const usedIds = new Set<string>();
      const obligations: SignObligationItemContract[] = item.obligations.map((oblItem) => {
        let id = oblItem.id ? cleanLine(oblItem.id, 80) : '';
        if (!id || usedIds.has(id)) {
          id = `item-${randomUUID().slice(0, 8)}`;
        }
        usedIds.add(id);
        const dueDate = validateIsoCalendarDate(oblItem.dueDate, 'dueDate');
        const status = oblItem.status === 'completed' ? 'completed' : 'pending';
        const completedAt =
          status === 'completed' ? (priorCompletedAtById.get(id) ?? nowIso) : null;
        const pageNumber =
          oblItem.pageNumber !== null &&
          oblItem.pageNumber !== undefined &&
          oblItem.pageNumber >= 1 &&
          oblItem.pageNumber <= maxPage
            ? oblItem.pageNumber
            : null;
        const quoteExcerpt =
          oblItem.quoteExcerpt && oblItem.quoteExcerpt.trim().length > 0
            ? cleanLine(oblItem.quoteExcerpt, 1000)
            : null;
        return {
          id,
          title: cleanLine(oblItem.title, 300),
          dueDate,
          status,
          completedAt,
          pageNumber,
          quoteExcerpt,
          proposedByAi: Boolean(oblItem.proposedByAi),
        };
      });

      let saved: ObligationDbRow | undefined;
      if (existing) {
        saved = await ctx.trx
          .updateTable('ludy_sign.envelope_obligation')
          .set({
            counterparty_name: counterpartyName,
            counterparty_tax_code: counterpartyTaxCode,
            effective_date: effectiveDate,
            expiry_date: expiryDate,
            renewal_notice_days: renewalNoticeDays,
            auto_renew: item.autoRenew,
            contract_value: contractValue,
            currency,
            obligations_json: JSON.stringify(obligations),
            proposal_json: null,
            status: 'confirmed',
            confirmed_by: userId,
            confirmed_at: now,
            updated_at: now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirst();
      } else {
        saved = await ctx.trx
          .insertInto('ludy_sign.envelope_obligation')
          .values({
            org_id: ctx.orgId,
            envelope_id: env.id,
            counterparty_name: counterpartyName,
            counterparty_tax_code: counterpartyTaxCode,
            effective_date: effectiveDate,
            expiry_date: expiryDate,
            renewal_notice_days: renewalNoticeDays,
            auto_renew: item.autoRenew,
            contract_value: contractValue,
            currency,
            obligations_json: JSON.stringify(obligations),
            proposal_json: null,
            status: 'confirmed',
            confirmed_by: userId,
            confirmed_at: now,
            created_by: userId,
            updated_at: now,
          })
          .returningAll()
          .executeTakeFirst();
      }

      if (!saved) {
        throw new DomainError('INTERNAL', 500, 'Failed to confirm envelope obligations in batch');
      }
      savedByEnvId.set(env.id, saved);
    }

    const obligations: SignEnvelopeObligationRecordContract[] = [];
    for (const envId of envelopeIds) {
      const saved = savedByEnvId.get(envId)!;
      const supersededByTitle = await loadVisibleSupersedingTitle(ctx, saved.superseded_by_envelope_id);
      obligations.push(toObligationRecord(saved, supersededByTitle));
    }

    ctx.audit({
      action: 'sign.obligation.batch_confirm',
      confirmedCount: obligations.length,
      envelopeIds,
    });

    return {
      confirmedCount: obligations.length,
      obligations,
    };
  },
});

const obligationPendingProposalsList = defineQuery({
  name: 'sign.obligation.pending_proposals.list',
  input: zSignObligationPendingProposalsListInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignObligationPendingProposalsListResult> => {
    const actorUserId = assertUser(ctx);
    const limit = input.limit ?? 50;

    let q = ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .selectAll('o')
      .select([
        'e.title as env_title',
        'e.status as env_status',
        'e.routing_mode as env_routing_mode',
        'e.source_kind as env_source_kind',
        'e.source_id as env_source_id',
        'e.source_file_id as env_source_file_id',
        'e.inspect_status as env_inspect_status',
        'e.seal_status as env_seal_status',
        'e.certificate_code as env_certificate_code',
        'e.page_count as env_page_count',
        'e.expires_at as env_expires_at',
        'e.sent_at as env_sent_at',
        'e.completed_at as env_completed_at',
        'e.voided_at as env_voided_at',
        'e.expired_at as env_expired_at',
        'e.version as env_version',
        'e.created_by as env_created_by',
        'e.created_at as env_created_at',
        'e.updated_at as env_updated_at',
        sql<string>`pg_catalog.count(*) OVER()::text`.as('total_matched'),
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'proposed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('e.status', '=', 'completed');

    if (input.sourceKind !== undefined) {
      q = q.where('e.source_kind', '=', input.sourceKind);
    }

    if (!isHrPrivilegedRole(ctx.role)) {
      q = q.where((eb) =>
        eb.or([eb('e.source_kind', '!=', 'hr_contract'), eb('e.created_by', '=', actorUserId)]),
      );
    }
    q = q.where((eb) =>
      eb.or([
        eb('e.source_kind', '!=', 'meeting_minutes'),
        sql<boolean>`ludy_sign.can_access_meeting_minutes_envelope_row(${eb.ref('e.org_id')}, ${eb.ref('e.source_id')}, ${eb.ref('e.created_by')}, ${eb.ref('e.status')}, ${eb.ref('e.retained_org_visible')}, ${eb.ref('e.retained_reader_ids')})`,
      ]),
    );

    const joinedRows = await q
      .orderBy('o.updated_at', 'desc')
      .orderBy('e.id', 'asc')
      .limit(limit)
      .execute();

    const accessibleRows = joinedRows.filter((r) =>
      canAccessEnvelopeRow(ctx, { source_kind: r.env_source_kind, created_by: r.env_created_by }),
    );
    if (accessibleRows.length === 0) {
      return { items: [], totalCount: 0 };
    }

    const rawTotal = Number.parseInt(joinedRows[0]?.total_matched ?? '0', 10);
    const filteredOutCount = joinedRows.length - accessibleRows.length;
    const adjustedTotal = Number.isFinite(rawTotal) ? Math.max(0, rawTotal - filteredOutCount) : accessibleRows.length;
    const totalCount = Math.max(accessibleRows.length, adjustedTotal);

    const accessibleIds = accessibleRows.map((r) => r.envelope_id);
    const [signerRows, primaryDocByEnvelope] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['envelope_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', accessibleIds)
        .where('signer_role', '!=', 'cc')
        .execute(),
      resolvePrimaryEnvelopeDocMap(ctx.trx, ctx.orgId, accessibleIds),
    ]);

    const summaryByEnvelope = new Map<string, { total: number; signed: number }>();
    for (const signer of signerRows) {
      let entry = summaryByEnvelope.get(signer.envelope_id);
      if (!entry) {
        entry = { total: 0, signed: 0 };
        summaryByEnvelope.set(signer.envelope_id, entry);
      }
      entry.total += 1;
      if (signer.status === 'signed') entry.signed += 1;
    }

    const items: SignObligationPendingProposalItem[] = accessibleRows.map((row) => {
      const counts = summaryByEnvelope.get(row.envelope_id);
      const primary = primaryDocByEnvelope.get(row.envelope_id);
      return {
        envelope: {
          id: row.envelope_id,
          title: row.env_title,
          status: row.env_status,
          routingMode: row.env_routing_mode,
          sourceKind: row.env_source_kind,
          sourceId: row.env_source_id,
          sourceFileId: primary?.fileId ?? row.env_source_file_id,
          inspectStatus: primary?.inspectStatus ?? row.env_inspect_status,
          sealStatus: row.env_seal_status,
          certificateCode: row.env_certificate_code,
          pageCount: primary?.pageCount ?? row.env_page_count,
          expiresAt: isoOrNull(row.env_expires_at),
          sentAt: isoOrNull(row.env_sent_at),
          completedAt: isoOrNull(row.env_completed_at),
          voidedAt: isoOrNull(row.env_voided_at),
          expiredAt: isoOrNull(row.env_expired_at),
          version: row.env_version,
          createdBy: row.env_created_by,
          createdAt: new Date(row.env_created_at).toISOString(),
          updatedAt: new Date(row.env_updated_at).toISOString(),
          signerSummary: {
            total: counts?.total ?? 0,
            signed: counts?.signed ?? 0,
            waitingForMe: false,
          },
        },
        obligation: toObligationRecord(row),
      };
    });

    return { items, totalCount };
  },
});

const obligationDismissProposal = defineCommand({
  name: 'sign.obligation.dismiss_proposal',
  input: zSignObligationDismissInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [OBLIGATION_DISMISS_WRITE],
  handler: async (ctx, input) => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');

    const existing = await ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      return { envelopeId: env.id, dismissed: false, obligation: null };
    }

    const nextStatus: SignObligationStatus = existing.status === 'confirmed' ? 'confirmed' : 'dismissed';
    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope_obligation')
      .set({
        proposal_json: null,
        status: nextStatus,
        updated_at: new Date(),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirst();

    ctx.audit({
      action: 'sign.obligation.dismiss_proposal',
      envelopeId: env.id,
      obligationStatus: nextStatus,
    });
    const supersededByTitle = updated
      ? await loadVisibleSupersedingTitle(ctx, updated.superseded_by_envelope_id)
      : null;
    return {
      envelopeId: env.id,
      dismissed: true,
      obligation: updated ? toObligationRecord(updated, supersededByTitle) : null,
    };
  },
});

const obligationCompleteItem = defineCommand({
  name: 'sign.obligation.complete_item',
  input: zSignObligationCompleteItemInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  writes: [OBLIGATION_COMPLETE_ITEM_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeObligationRecordContract> => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');

    const existing = await ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || existing.status !== 'confirmed') {
      throw new DomainError('SIGN_OBLIGATION_NOT_FOUND', 404, 'Confirmed envelope obligations not found');
    }

    const items = parseStoredObligationItems(existing.obligations_json);
    const targetIdx = items.findIndex((it) => it.id === input.itemId);
    if (targetIdx < 0) {
      throw new DomainError('SIGN_OBLIGATION_ITEM_NOT_FOUND', 404, 'Obligation item not found');
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const nextItems: SignObligationItemContract[] = items.map((it, idx) =>
      idx === targetIdx
        ? {
            ...it,
            status: input.completed ? 'completed' : 'pending',
            completedAt: input.completed ? nowIso : null,
          }
        : it,
    );

    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope_obligation')
      .set({
        obligations_json: JSON.stringify(nextItems),
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('INTERNAL', 500, 'Failed to update obligation item');
    }

    ctx.audit({
      action: 'sign.obligation.complete_item',
      envelopeId: env.id,
      itemId: input.itemId,
      completed: input.completed,
    });
    const supersededByTitle = await loadVisibleSupersedingTitle(ctx, updated.superseded_by_envelope_id);
    return toObligationRecord(updated, supersededByTitle);
  },
});

const obligationGet = defineQuery({
  name: 'sign.obligation.get',
  input: z.strictObject({ envelopeId: zId }),
  access: READERS,
  handler: async (ctx, input) => {
    assertUser(ctx);
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');

    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .executeTakeFirst();

    const supersededByTitle = row
      ? await loadVisibleSupersedingTitle(ctx, row.superseded_by_envelope_id)
      : null;

    return {
      obligation: row ? toObligationRecord(row, supersededByTitle) : null,
      canEdit: ctx.role === 'owner' || ctx.role === 'admin' || ctx.role === 'member',
    };
  },
});

export const obligationSource = defineQuery({
  name: 'sign.obligation.source',
  input: z.strictObject({ envelopeId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<SignObligationSource> => {
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
        'inspect_status',
        'source_sha256',
        'source_file_id',
        'source_storage_key',
        'source_generation',
        'title',
        'page_count',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');

    // Refresh Doc 1 file/hash/page metadata from envelope_document so removing the original Doc 1 in a draft packet
    // does not leave obligation extraction pinned to stale envelope.source_* columns (#4837).
    const doc1 = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['file_id', 'storage_key', 'generation', 'source_sha256', 'inspect_status', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .executeTakeFirst();

    if (!doc1 && (!env.source_file_id || !env.source_storage_key || !env.source_generation)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
    }

    return {
      envelopeId: env.id,
      status: env.status,
      sourceKind: env.source_kind,
      inspectStatus: doc1 ? doc1.inspect_status : env.inspect_status,
      sourceSha256: doc1 ? doc1.source_sha256 : env.source_sha256,
      sourceFileId: doc1 ? doc1.file_id : env.source_file_id!,
      sourceStorageKey: doc1 ? doc1.storage_key : env.source_storage_key!,
      sourceGeneration: doc1 ? doc1.generation : env.source_generation!,
      title: cleanLine(env.title, 300),
      pageCount: doc1 ? doc1.page_count : env.page_count,
      aiStopped: await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    };
  },
});

export function summarizeObligationUrgency(
  obligation: SignEnvelopeObligationRecordContract,
  todayVn: string,
): {
  renewalNoticeDate: string | null;
  daysUntilNotice: number | null;
  daysUntilExpiry: number | null;
  pendingObligationCount: number;
  overdueObligationCount: number;
  nextObligationDueDate: string | null;
  urgencyRank: number;
  urgencyDayEpoch: number;
} {
  const todayEpoch = dayEpochDays(todayVn);
  let renewalNoticeDate: string | null = null;
  let daysUntilNotice: number | null = null;
  let daysUntilExpiry: number | null = null;

  if (obligation.expiryDate !== null) {
    const noticeDays = obligation.renewalNoticeDays ?? 0;
    renewalNoticeDate = addDaysIso(obligation.expiryDate, -noticeDays);
    daysUntilNotice = dayEpochDays(renewalNoticeDate) - todayEpoch;
    daysUntilExpiry = dayEpochDays(obligation.expiryDate) - todayEpoch;
  }

  let pendingObligationCount = 0;
  let overdueObligationCount = 0;
  let nextObligationDueDate: string | null = null;
  let earliestPendingEpoch = Number.POSITIVE_INFINITY;

  for (const item of obligation.obligations) {
    if (item.status !== 'pending') continue;
    pendingObligationCount += 1;
    if (item.dueDate !== null) {
      const dueEpoch = dayEpochDays(item.dueDate);
      if (dueEpoch < todayEpoch) {
        overdueObligationCount += 1;
      }
      if (dueEpoch < earliestPendingEpoch) {
        earliestPendingEpoch = dueEpoch;
        nextObligationDueDate = item.dueDate;
      }
    }
  }

  let urgencyRank = 4;
  if (overdueObligationCount > 0 || (daysUntilExpiry !== null && daysUntilExpiry >= 0 && daysUntilNotice !== null && daysUntilNotice <= 0)) {
    urgencyRank = 0;
  } else if (
    (daysUntilExpiry !== null && daysUntilExpiry >= 0 && daysUntilNotice !== null && daysUntilNotice <= RENEWAL_NOTICE_ALERT_WINDOW_DAYS) ||
    (Number.isFinite(earliestPendingEpoch) && earliestPendingEpoch - todayEpoch <= OBLIGATION_DUE_SOON_DAYS)
  ) {
    urgencyRank = 1;
  } else if (pendingObligationCount > 0 || (daysUntilExpiry !== null && daysUntilExpiry >= 0)) {
    urgencyRank = 2;
  }

  const noticeEpoch = renewalNoticeDate !== null ? dayEpochDays(renewalNoticeDate) : Number.POSITIVE_INFINITY;
  const urgencyDayEpoch = Math.min(earliestPendingEpoch, noticeEpoch);

  return {
    renewalNoticeDate,
    daysUntilNotice,
    daysUntilExpiry,
    pendingObligationCount,
    overdueObligationCount,
    nextObligationDueDate,
    urgencyRank,
    urgencyDayEpoch,
  };
}

export async function loadRadarDeposits(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  todayVn: string,
  limit = 50,
): Promise<SignRadarDepositItem[]> {
  let envQ = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select(['id', 'title', 'completed_at', 'source_kind', 'created_by'])
    .where('org_id', '=', ctx.orgId)
    .where('status', 'in', ['sent', 'in_progress', 'completed'])
    .where('source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
    .where((eb) =>
      eb.or([
        eb.and([
          eb('status', '=', 'completed'),
          eb.exists(
            eb
              .selectFrom('ludy_sign.envelope_deposit as d')
              .select(sql`1`.as('one'))
              .whereRef('d.org_id', '=', 'ludy_sign.envelope.org_id')
              .whereRef('d.envelope_id', '=', 'ludy_sign.envelope.id')
              .where('d.snapshot_frozen_at', 'is not', null)
              .where('d.amount', 'is not', null)
              .where((deb) =>
                deb.not(
                  deb.exists(
                    deb
                      .selectFrom('ludy_sign.envelope_installment as sei')
                      .select(sql`1`.as('one'))
                      .whereRef('sei.org_id', '=', 'd.org_id')
                      .whereRef('sei.envelope_id', '=', 'd.envelope_id')
                      .where('sei.status', 'in', ['paid', 'waived'])
                      .where(
                        sql<boolean>`btrim(d.memo_token) <> '' and upper(btrim(sei.memo_token)) = upper(btrim(d.memo_token))`,
                      ),
                  ),
                ),
              ),
          ),
        ]),
        eb.exists(
          eb
            .selectFrom('ludy_sign.envelope_installment as ei')
            .select(sql`1`.as('one'))
            .whereRef('ei.org_id', '=', 'ludy_sign.envelope.org_id')
            .whereRef('ei.envelope_id', '=', 'ludy_sign.envelope.id')
            .where('ei.status', '=', 'pending'),
        ),
      ]),
    );
  envQ = applyEnvelopeVisibilityFilter(envQ, ctx);
  envQ = applyMeetingMinutesVisibilityFilter(envQ, ctx);

  const envRows = await envQ.orderBy('completed_at', 'desc').orderBy('id', 'desc').limit(200).execute();
  const visibleEnvs = envRows.filter((r) =>
    canAccessEnvelopeRow(ctx, { source_kind: r.source_kind, created_by: r.created_by }),
  );
  if (visibleEnvs.length === 0) return [];

  const envMap = new Map(visibleEnvs.map((e) => [e.id, e]));
  const envIds = visibleEnvs.map((e) => e.id);

  const [depositRows, installmentRows, settledInstallmentRows, defaultProfile, signerRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope_deposit')
      .select([
        'envelope_id',
        'amount',
        'currency',
        'memo_token',
        'due_days',
        'snapshot_frozen_at',
        'snapshot_finance_bank_account',
        'signer_notice_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .where('snapshot_frozen_at', 'is not', null)
      .where('amount', 'is not', null)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .select(['envelope_id', 'label', 'amount', 'currency', 'memo_token', 'due_date'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .where('status', '=', 'pending')
      .orderBy('due_date', 'asc')
      .orderBy('seq', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .select(['envelope_id', 'memo_token'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .where('status', 'in', ['paid', 'waived'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.deposit_profile')
      .select(['finance_bank_account'])
      .where('org_id', '=', ctx.orgId)
      .where('is_default', '=', true)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['envelope_id', 'name', 'routing_order'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envIds)
      .where('signer_role', '!=', 'cc')
      .orderBy('routing_order', 'asc')
      .orderBy('id', 'asc')
      .execute(),
  ]);

  const settledDepositKeys = new Set<string>();
  for (const row of settledInstallmentRows) {
    const memo = typeof row.memo_token === 'string' ? row.memo_token.trim().toUpperCase() : '';
    if (memo) {
      settledDepositKeys.add(`${row.envelope_id}:${memo}`);
    }
  }

  const firstSignerByEnv = new Map<string, string>();
  for (const s of signerRows) {
    if (!firstSignerByEnv.has(s.envelope_id)) {
      firstSignerByEnv.set(s.envelope_id, cleanLine(s.name, 200));
    }
  }

  const todayEpoch = dayEpochDays(todayVn);
  const items: SignRadarDepositItem[] = [];

  for (const d of depositRows) {
    if (d.amount === null) continue;
    const depositMemo = typeof d.memo_token === 'string' ? d.memo_token.trim().toUpperCase() : '';
    if (depositMemo && settledDepositKeys.has(`${d.envelope_id}:${depositMemo}`)) continue;
    const env = envMap.get(d.envelope_id);
    if (!env) continue;
    const baseTs = env.completed_at ?? d.snapshot_frozen_at;
    let dueDate: string | null = null;
    let daysUntilDue: number | null = null;
    if (baseTs !== null && d.due_days !== null) {
      const baseYmd = vietnamToday(new Date(baseTs));
      dueDate = addDaysIso(baseYmd, d.due_days);
      daysUntilDue = dayEpochDays(dueDate) - todayEpoch;
    }
    const rawCurrency = typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : '';
    items.push({
      envelopeId: d.envelope_id,
      title: cleanLine(env.title, 300),
      amount: trimDepositDecimalString(String(d.amount)),
      currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND',
      memoToken: d.memo_token,
      dueDays: d.due_days ?? null,
      dueDate,
      daysUntilDue,
      completedAt: isoOrNull(env.completed_at),
      signerNoticeAt: isoOrNull(d.signer_notice_at),
      financeBankAccount: d.snapshot_finance_bank_account ?? null,
      signerName: firstSignerByEnv.get(d.envelope_id) ?? null,
    });
  }

  const defaultFinanceAccount = defaultProfile?.finance_bank_account ?? null;
  for (const inst of installmentRows) {
    const env = envMap.get(inst.envelope_id);
    if (!env) continue;
    let dueDate: string | null = null;
    let daysUntilDue: number | null = null;
    if (inst.due_date !== null) {
      const dueYmd =
        typeof inst.due_date === 'string'
          ? inst.due_date.slice(0, 10)
          : vietnamToday(new Date(inst.due_date));
      dueDate = dueYmd;
      daysUntilDue = dayEpochDays(dueYmd) - todayEpoch;
    }
    const rawCurrency = typeof inst.currency === 'string' ? inst.currency.trim().toUpperCase() : '';
    items.push({
      envelopeId: inst.envelope_id,
      title: cleanLine(`${env.title} - ${inst.label}`, 300),
      amount: trimDepositDecimalString(String(inst.amount)),
      currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND',
      memoToken: inst.memo_token,
      dueDays: null,
      dueDate,
      daysUntilDue,
      completedAt: isoOrNull(env.completed_at),
      signerNoticeAt: null,
      financeBankAccount: defaultFinanceAccount,
      signerName: firstSignerByEnv.get(inst.envelope_id) ?? null,
    });
  }

  items.sort((a, b) => {
    const aOverdue = a.daysUntilDue !== null && a.daysUntilDue < 0 && a.signerNoticeAt === null ? 0 : 1;
    const bOverdue = b.daysUntilDue !== null && b.daysUntilDue < 0 && b.signerNoticeAt === null ? 0 : 1;
    if (aOverdue !== bOverdue) return aOverdue - bOverdue;
    const aDue = a.daysUntilDue ?? Number.POSITIVE_INFINITY;
    const bDue = b.daysUntilDue ?? Number.POSITIVE_INFINITY;
    if (aDue !== bDue) return aDue - bDue;
    const aComp = a.completedAt ?? '';
    const bComp = b.completedAt ?? '';
    if (aComp !== bComp) return aComp > bComp ? -1 : 1;
    return a.envelopeId < b.envelopeId ? -1 : a.envelopeId > b.envelopeId ? 1 : 0;
  });

  return items.slice(0, limit);
}

export function computeRadarSummary(
  items: readonly SignObligationRenewalListItem[],
  deposits: readonly SignRadarDepositItem[],
): SignObligationRenewalsSummary {
  let expiringCount = 0;
  let obligationCount = 0;
  for (const item of items) {
    if (
      item.daysUntilExpiry !== null &&
      item.daysUntilExpiry >= 0 &&
      item.daysUntilNotice !== null &&
      item.daysUntilNotice <= RENEWAL_NOTICE_ALERT_WINDOW_DAYS
    ) {
      expiringCount += 1;
    }
    obligationCount += item.pendingObligationCount;
  }

  let overdueDepositCount = 0;
  let totalDeposit = new Decimal(0);
  for (const dep of deposits) {
    if (dep.daysUntilDue !== null && dep.daysUntilDue < 0 && dep.signerNoticeAt === null) {
      overdueDepositCount += 1;
    }
    try {
      totalDeposit = totalDeposit.plus(new Decimal(dep.amount));
    } catch {
      // Ignore malformed decimal strings defensively.
    }
  }

  return {
    expiringCount,
    obligationCount,
    depositCount: deposits.length,
    overdueDepositCount,
    totalDepositAmount: trimDepositDecimalString(totalDeposit.toFixed()),
  };
}

const MONTHLY_VALUE_CURRENCY_PRIORITY: Readonly<Record<string, number>> = {
  VND: 0,
  USD: 1,
  EUR: 2,
};

function normalizeMonthlyCurrency(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(trimmed) ? trimmed : 'VND';
}

function finalizeMonthlyBuckets(
  map: Map<string, { sum: InstanceType<typeof Decimal>; count: number }>,
): SignMonthlyValueCurrencyBucket[] {
  return [...map.entries()]
    .sort(([a], [b]) => {
      const pa = MONTHLY_VALUE_CURRENCY_PRIORITY[a] ?? 99;
      const pb = MONTHLY_VALUE_CURRENCY_PRIORITY[b] ?? 99;
      if (pa !== pb) return pa - pb;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([currency, entry]) => ({
      currency,
      total: trimDepositDecimalString(entry.sum.toFixed()),
      count: entry.count,
    }));
}

function addMonthlyBucket(
  map: Map<string, { sum: InstanceType<typeof Decimal>; count: number }>,
  currency: string,
  amount: InstanceType<typeof Decimal>,
  countDelta = 1,
): void {
  const existing = map.get(currency);
  if (existing) {
    existing.sum = existing.sum.plus(amount);
    existing.count += countDelta;
  } else {
    map.set(currency, { sum: amount, count: countDelta });
  }
}

async function loadBoundedAwaitingPricingMaxByEnvelope(
  ctx: QueryContext,
  batchSize = MONTHLY_ROLLUP_PRICING_BATCH_SIZE,
  maxRows = MONTHLY_ROLLUP_PRICING_MAX_ROWS,
): Promise<Map<string, InstanceType<typeof Decimal>>> {
  const pricingMaxByEnvelope = new Map<string, InstanceType<typeof Decimal>>();

  // 1. Aggregate already-computed pricing_table value_text totals directly in SQL without touching options_json
  //    and without any row-count truncation cap.
  const computedRows = await ctx.trx
    .selectFrom('ludy_sign.field as f')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'f.org_id').onRef('e.id', '=', 'f.envelope_id'),
    )
    .select([
      'f.envelope_id',
      sql<string | null>`pg_catalog.max(
        CASE WHEN f.value_text IS JSON OBJECT THEN
          CASE WHEN (f.value_text::jsonb ->> 'grandTotal') ~ '^[0-9]+(\\.[0-9]+)?$'
            THEN (f.value_text::jsonb ->> 'grandTotal')::numeric
            ELSE NULL
          END
        ELSE NULL END
      )::text`.as('max_total'),
    ])
    .where('f.org_id', '=', ctx.orgId)
    .where('f.field_type', '=', 'pricing_table')
    .where('f.value_text', 'is not', null)
    .where(sql<boolean>`f.value_text IS JSON OBJECT`)
    .where('e.status', 'in', ['sent', 'in_progress'])
    .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
    .where(
      sql<boolean>`NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_installment AS si
        WHERE si.org_id = f.org_id
          AND si.envelope_id = f.envelope_id
          AND si.status IN ('pending', 'paid')
          AND si.amount > 0
      )`,
    )
    .groupBy('f.envelope_id')
    .execute();

  for (const row of computedRows) {
    if (!row.max_total) continue;
    try {
      const dec = new Decimal(row.max_total);
      if (dec.isFinite() && dec.gt(0)) {
        pricingMaxByEnvelope.set(row.envelope_id, dec);
      }
    } catch {
      // Ignore malformed or overflowing values defensively.
    }
  }

  // 2. Bounded keyset-batched fallback ONLY for unfilled pricing_table fields (value_text NULL or non-JSON)
  //    that still need options_json evaluated for default package selection.
  let scannedRows = 0;
  let cursorEnvelopeId: string | null = null;
  let cursorFieldId: string | null = null;

  while (scannedRows < maxRows) {
    const remaining = maxRows - scannedRows;
    const pageLimit = Math.min(batchSize, remaining);
    let q = ctx.trx
      .selectFrom('ludy_sign.field as f')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'f.org_id').onRef('e.id', '=', 'f.envelope_id'),
      )
      .select(['f.id', 'f.envelope_id', 'f.value_text', 'f.options_json'])
      .where('f.org_id', '=', ctx.orgId)
      .where('f.field_type', '=', 'pricing_table')
      .where(sql<boolean>`(f.value_text IS NULL OR NOT (f.value_text IS JSON OBJECT))`)
      .where('e.status', 'in', ['sent', 'in_progress'])
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM ludy_sign.envelope_installment AS si
          WHERE si.org_id = f.org_id
            AND si.envelope_id = f.envelope_id
            AND si.status IN ('pending', 'paid')
            AND si.amount > 0
        )`,
      )
      .orderBy('f.envelope_id', 'asc')
      .orderBy('f.id', 'asc')
      .limit(pageLimit);

    if (cursorEnvelopeId !== null && cursorFieldId !== null) {
      q = q.where(
        sql<boolean>`(f.envelope_id, f.id) > (${cursorEnvelopeId}::uuid, ${cursorFieldId}::uuid)`,
      );
    }

    const batch = await q.execute();
    if (batch.length === 0) break;

    for (const row of batch) {
      try {
        const val = extractPricingTableDealValue(row.value_text, row.options_json);
        if (!val) continue;
        const dec = new Decimal(val);
        if (!dec.isFinite() || dec.lte(0)) continue;
        const prev = pricingMaxByEnvelope.get(row.envelope_id);
        if (!prev || dec.gt(prev)) {
          pricingMaxByEnvelope.set(row.envelope_id, dec);
        }
      } catch {
        // Ignore malformed or overflowing pricing tables defensively.
      }
    }

    scannedRows += batch.length;
    if (batch.length < pageLimit) break;
    const last = batch[batch.length - 1]!;
    cursorEnvelopeId = last.envelope_id;
    cursorFieldId = last.id;
  }

  return pricingMaxByEnvelope;
}

async function loadMonthlyValueRollup(
  ctx: QueryContext,
  actorUserId: string,
  todayVn: string,
): Promise<SignMonthlyValueRollupContract> {
  const monthKey = todayVn.slice(0, 7);
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const monthStartDate = new Date(`${year}-${String(month).padStart(2, '0')}-01T00:00:00+07:00`);
  const nextMonthStartDate = new Date(`${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+07:00`);

  let excludedHrQuery = ctx.trx
    .selectFrom('ludy_sign.envelope_obligation as o')
    .innerJoin('ludy_sign.envelope as e', (join) =>
      join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
    )
    .select(sql<string>`pg_catalog.count(DISTINCT o.envelope_id)::text`.as('cnt'))
    .where('o.org_id', '=', ctx.orgId)
    .where('o.status', '=', 'confirmed')
    .where('o.superseded_by_envelope_id', 'is', null)
    .where('o.contract_value', 'is not', null)
    .where(sql<boolean>`o.contract_value > 0`)
    .where('e.status', '=', 'completed')
    .where('e.source_kind', '=', 'hr_contract')
    .where('e.completed_at', '>=', monthStartDate)
    .where('e.completed_at', '<', nextMonthStartDate);

  if (!isHrPrivilegedRole(ctx.role)) {
    excludedHrQuery = excludedHrQuery.where('e.created_by', '=', actorUserId);
  }

  const [
    signedRows,
    awaitingInstallmentRows,
    pendingDepositRows,
    pendingInstallmentRows,
    excludedHrRow,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .select([
        sql<string>`COALESCE(NULLIF(UPPER(TRIM(o.currency)), ''), 'VND')`.as('currency'),
        sql<string>`pg_catalog.sum(o.contract_value)::text`.as('total'),
        sql<string>`pg_catalog.count(*)::text`.as('cnt'),
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('o.contract_value', 'is not', null)
      .where(sql<boolean>`o.contract_value > 0`)
      .where('e.status', '=', 'completed')
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .where('e.completed_at', '>=', monthStartDate)
      .where('e.completed_at', '<', nextMonthStartDate)
      .groupBy(sql`COALESCE(NULLIF(UPPER(TRIM(o.currency)), ''), 'VND')`)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_installment as i')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'i.org_id').onRef('e.id', '=', 'i.envelope_id'),
      )
      .select([
        sql<string>`COALESCE(NULLIF(UPPER(TRIM(i.currency)), ''), 'VND')`.as('currency'),
        sql<string>`pg_catalog.sum(i.amount)::text`.as('total'),
        sql<string>`pg_catalog.count(DISTINCT i.envelope_id)::text`.as('cnt'),
      ])
      .where('i.org_id', '=', ctx.orgId)
      .where('i.status', 'in', ['pending', 'paid'])
      .where(sql<boolean>`i.amount > 0`)
      .where('e.status', 'in', ['sent', 'in_progress'])
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .groupBy(sql`COALESCE(NULLIF(UPPER(TRIM(i.currency)), ''), 'VND')`)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_deposit as d')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'd.org_id').onRef('e.id', '=', 'd.envelope_id'),
      )
      .select([
        sql<string>`COALESCE(NULLIF(UPPER(TRIM(d.currency)), ''), 'VND')`.as('currency'),
        sql<string>`pg_catalog.sum(d.amount)::text`.as('total'),
        sql<string>`pg_catalog.count(*)::text`.as('cnt'),
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.snapshot_frozen_at', 'is not', null)
      .where('d.amount', 'is not', null)
      .where(sql<boolean>`d.amount > 0`)
      .where('e.status', '=', 'completed')
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM ludy_sign.envelope_installment AS si
          WHERE si.org_id = d.org_id
            AND si.envelope_id = d.envelope_id
            AND si.status IN ('paid', 'waived')
            AND UPPER(TRIM(si.memo_token)) = UPPER(TRIM(d.memo_token))
        )`,
      )
      .groupBy(sql`COALESCE(NULLIF(UPPER(TRIM(d.currency)), ''), 'VND')`)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_installment as i')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'i.org_id').onRef('e.id', '=', 'i.envelope_id'),
      )
      .select([
        sql<string>`COALESCE(NULLIF(UPPER(TRIM(i.currency)), ''), 'VND')`.as('currency'),
        sql<string>`pg_catalog.sum(i.amount)::text`.as('total'),
        sql<string>`pg_catalog.count(*)::text`.as('cnt'),
      ])
      .where('i.org_id', '=', ctx.orgId)
      .where('i.status', '=', 'pending')
      .where(sql<boolean>`i.amount > 0`)
      .where('e.status', '=', 'completed')
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM ludy_sign.envelope_deposit AS sd
          WHERE sd.org_id = i.org_id
            AND sd.envelope_id = i.envelope_id
            AND sd.snapshot_frozen_at IS NOT NULL
            AND sd.amount IS NOT NULL
            AND sd.amount > 0
            AND UPPER(TRIM(sd.memo_token)) = UPPER(TRIM(i.memo_token))
        )`,
      )
      .groupBy(sql`COALESCE(NULLIF(UPPER(TRIM(i.currency)), ''), 'VND')`)
      .execute(),
    excludedHrQuery.executeTakeFirst(),
  ]);

  const pricingMaxByEnvelope = await loadBoundedAwaitingPricingMaxByEnvelope(ctx);

  const signedMap = new Map<string, { sum: InstanceType<typeof Decimal>; count: number }>();
  let signedThisMonthCount = 0;
  for (const row of signedRows) {
    if (!row.total) continue;
    try {
      const dec = new Decimal(row.total);
      const cnt = Number.parseInt(row.cnt, 10);
      if (dec.gt(0) && Number.isFinite(cnt) && cnt > 0) {
        addMonthlyBucket(signedMap, normalizeMonthlyCurrency(row.currency), dec, cnt);
        signedThisMonthCount += cnt;
      }
    } catch {
      // Ignore malformed rows defensively.
    }
  }

  const awaitingMap = new Map<string, { sum: InstanceType<typeof Decimal>; count: number }>();
  let awaitingSignatureCount = 0;
  for (const row of awaitingInstallmentRows) {
    if (!row.total) continue;
    try {
      const dec = new Decimal(row.total);
      const cnt = Number.parseInt(row.cnt, 10);
      if (dec.gt(0) && Number.isFinite(cnt) && cnt > 0) {
        addMonthlyBucket(awaitingMap, normalizeMonthlyCurrency(row.currency), dec, cnt);
        awaitingSignatureCount += cnt;
      }
    } catch {
      // Ignore malformed rows defensively.
    }
  }
  for (const dec of pricingMaxByEnvelope.values()) {
    addMonthlyBucket(awaitingMap, 'VND', dec, 1);
    awaitingSignatureCount += 1;
  }

  const depositMap = new Map<string, { sum: InstanceType<typeof Decimal>; count: number }>();
  let pendingDepositCount = 0;
  for (const row of [...pendingDepositRows, ...pendingInstallmentRows]) {
    if (!row.total) continue;
    try {
      const dec = new Decimal(row.total);
      const cnt = Number.parseInt(row.cnt, 10);
      if (dec.gt(0) && Number.isFinite(cnt) && cnt > 0) {
        addMonthlyBucket(depositMap, normalizeMonthlyCurrency(row.currency), dec, cnt);
        pendingDepositCount += cnt;
      }
    } catch {
      // Ignore malformed rows defensively.
    }
  }

  const signedThisMonth = finalizeMonthlyBuckets(signedMap);
  const awaitingSignature = finalizeMonthlyBuckets(awaitingMap);
  const pendingDeposit = finalizeMonthlyBuckets(depositMap);
  const excludedHrContractCount = excludedHrRow?.cnt ? Number.parseInt(excludedHrRow.cnt, 10) || 0 : 0;

  return {
    monthKey,
    timeZone: 'Asia/Ho_Chi_Minh',
    signedThisMonth,
    awaitingSignature,
    pendingDeposit,
    signedThisMonthCount,
    awaitingSignatureCount,
    pendingDepositCount,
    excludedHrContractCount,
    excludedMeetingMinutesCount: 0,
    hasAnyValue: signedThisMonth.length > 0 || awaitingSignature.length > 0 || pendingDeposit.length > 0,
  };
}

const obligationRenewalsList = defineQuery({
  name: 'sign.obligation.renewals_list',
  input: zSignObligationRenewalsListInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignObligationRenewalsListResult> => {
    const actorUserId = assertUser(ctx);
    const limit = input.limit ?? 50;
    const todayVn = vietnamToday(new Date());

    let q = ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .selectAll('o')
      .select([
        'e.title as env_title',
        'e.status as env_status',
        'e.routing_mode as env_routing_mode',
        'e.source_kind as env_source_kind',
        'e.source_id as env_source_id',
        'e.source_file_id as env_source_file_id',
        'e.inspect_status as env_inspect_status',
        'e.seal_status as env_seal_status',
        'e.certificate_code as env_certificate_code',
        'e.page_count as env_page_count',
        'e.expires_at as env_expires_at',
        'e.sent_at as env_sent_at',
        'e.completed_at as env_completed_at',
        'e.voided_at as env_voided_at',
        'e.expired_at as env_expired_at',
        'e.version as env_version',
        'e.created_by as env_created_by',
        'e.created_at as env_created_at',
        'e.updated_at as env_updated_at',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('e.status', '=', 'completed');

    if (!isHrPrivilegedRole(ctx.role)) {
      q = q.where((eb) =>
        eb.or([eb('e.source_kind', '!=', 'hr_contract'), eb('e.created_by', '=', actorUserId)]),
      );
    }
    q = q.where((eb) =>
      eb.or([
        eb('e.source_kind', '!=', 'meeting_minutes'),
        sql<boolean>`ludy_sign.can_access_meeting_minutes_envelope_row(${eb.ref('e.org_id')}, ${eb.ref('e.source_id')}, ${eb.ref('e.created_by')}, ${eb.ref('e.status')}, ${eb.ref('e.retained_org_visible')}, ${eb.ref('e.retained_reader_ids')})`,
      ]),
    );

    const [joinedRows, deposits, monthlyValue] = await Promise.all([
      q
        .orderBy(
          sql`CASE
          WHEN o.obligations_json @> '[{"status":"pending"}]'::jsonb THEN 0
          WHEN o.expiry_date IS NOT NULL AND o.expiry_date >= ${todayVn}::date THEN 1
          ELSE 2
        END`,
          'asc',
        )
        .orderBy(sql`(o.expiry_date - COALESCE(o.renewal_notice_days, 0)) ASC NULLS FIRST`)
        .orderBy('o.updated_at', 'desc')
        .orderBy('e.id', 'asc')
        .limit(200)
        .execute(),
      loadRadarDeposits(ctx, todayVn, limit),
      loadMonthlyValueRollup(ctx, actorUserId, todayVn),
    ]);

    const accessibleRows = joinedRows.filter((r) =>
      canAccessEnvelopeRow(ctx, { source_kind: r.env_source_kind, created_by: r.env_created_by }),
    );
    if (accessibleRows.length === 0) {
      return {
        items: [],
        deposits,
        summary: computeRadarSummary([], deposits),
        monthlyValue,
      };
    }

    const accessibleIds = accessibleRows.map((r) => r.envelope_id);
    const [signerRows, primaryDocByEnvelope] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['envelope_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', accessibleIds)
        .where('signer_role', '!=', 'cc')
        .execute(),
      resolvePrimaryEnvelopeDocMap(ctx.trx, ctx.orgId, accessibleIds),
    ]);

    const summaryByEnvelope = new Map<string, { total: number; signed: number }>();
    for (const signer of signerRows) {
      let entry = summaryByEnvelope.get(signer.envelope_id);
      if (!entry) {
        entry = { total: 0, signed: 0 };
        summaryByEnvelope.set(signer.envelope_id, entry);
      }
      entry.total += 1;
      if (signer.status === 'signed') entry.signed += 1;
    }

    const ranked: Array<{ rank: number; dayEpoch: number; item: SignObligationRenewalListItem }> = [];
    for (const row of accessibleRows) {
      const obligation = toObligationRecord(row);
      const summary = summarizeObligationUrgency(obligation, todayVn);
      const counts = summaryByEnvelope.get(row.envelope_id);
      const primary = primaryDocByEnvelope.get(row.envelope_id);
      ranked.push({
        rank: summary.urgencyRank,
        dayEpoch: summary.urgencyDayEpoch,
        item: {
          envelope: {
            id: row.envelope_id,
            title: row.env_title,
            status: row.env_status,
            routingMode: row.env_routing_mode,
            sourceKind: row.env_source_kind,
            sourceId: row.env_source_id,
            sourceFileId: primary?.fileId ?? row.env_source_file_id,
            inspectStatus: primary?.inspectStatus ?? row.env_inspect_status,
            sealStatus: row.env_seal_status,
            certificateCode: row.env_certificate_code,
            pageCount: primary?.pageCount ?? row.env_page_count,
            expiresAt: isoOrNull(row.env_expires_at),
            sentAt: isoOrNull(row.env_sent_at),
            completedAt: isoOrNull(row.env_completed_at),
            voidedAt: isoOrNull(row.env_voided_at),
            expiredAt: isoOrNull(row.env_expired_at),
            version: row.env_version,
            createdBy: row.env_created_by,
            createdAt: new Date(row.env_created_at).toISOString(),
            updatedAt: new Date(row.env_updated_at).toISOString(),
            signerSummary: {
              total: counts?.total ?? 0,
              signed: counts?.signed ?? 0,
              waitingForMe: false,
            },
          },
          obligation,
          renewalNoticeDate: summary.renewalNoticeDate,
          daysUntilNotice: summary.daysUntilNotice,
          daysUntilExpiry: summary.daysUntilExpiry,
          pendingObligationCount: summary.pendingObligationCount,
          overdueObligationCount: summary.overdueObligationCount,
          nextObligationDueDate: summary.nextObligationDueDate,
        },
      });
    }

    ranked.sort(
      (a, b) =>
        a.rank - b.rank ||
        (a.dayEpoch === b.dayEpoch ? 0 : a.dayEpoch < b.dayEpoch ? -1 : 1) ||
        (a.item.envelope.id < b.item.envelope.id ? -1 : a.item.envelope.id > b.item.envelope.id ? 1 : 0),
    );

    const slicedItems = ranked.slice(0, limit).map((r) => r.item);
    return {
      items: slicedItems,
      deposits,
      summary: computeRadarSummary(slicedItems, deposits),
      monthlyValue,
    };
  },
});

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Pure deterministic projection of human-confirmed completed-envelope obligations into Home TodayItems.
 * Emits zero free text in title params (numeric days/count only) so no contract text reaches Vy's Home brief prompt.
 * Viewers cannot mutate obligations and receive no actionable items.
 */
export function signObligationsTodayItemsOf(
  rows: readonly SignObligationTodayRow[],
  options: {
    role: MemberRole | null;
    now: Date;
    totalCount?: number | undefined;
    pendingPostSealCount?: number | undefined;
  },
): TodayItem[] {
  if (options.role === null || options.role === 'viewer') return [];
  const todayVn = vietnamToday(options.now);
  const todayEpoch = dayEpochDays(todayVn);

  interface PrioritizedSignItem {
    priority: number;
    dayEpoch: number;
    envelopeId: string;
    item: TodayItem;
  }

  const prioritized: PrioritizedSignItem[] = [];
  const pendingPostSealCount =
    typeof options.pendingPostSealCount === 'number' &&
    Number.isInteger(options.pendingPostSealCount) &&
    options.pendingPostSealCount > 0
      ? options.pendingPostSealCount
      : 0;

  if (pendingPostSealCount > 0) {
    prioritized.push({
      priority: 2,
      dayEpoch: todayEpoch,
      envelopeId: '00000000-0000-0000-0000-000000000000',
      item: {
        kind: 'proposal',
        app: 'sign',
        id: 'post-seal:pending',
        title: { key: 'sign.postSealPendingCount', params: { count: pendingPostSealCount } },
        count: pendingPostSealCount,
        severity: 'info',
        href: '/sign/envelopes?smartView=pending_post_seal',
      },
    });
  }

  for (const row of rows) {
    const href = `/sign/envelopes/${row.envelopeId}`;
    const amountFields =
      row.contractValue !== null
        ? { amount: toMoney(money(row.contractValue)), currency: row.currency }
        : {};

    if (row.expiryDate !== null && isValidCalendarDate(row.expiryDate)) {
      const noticeDays = row.renewalNoticeDays ?? 0;
      const noticeDate = addDaysIso(row.expiryDate, -noticeDays);
      const noticeEpoch = dayEpochDays(noticeDate);
      const expiryEpoch = dayEpochDays(row.expiryDate);
      const daysUntilNotice = noticeEpoch - todayEpoch;
      const daysUntilExpiry = expiryEpoch - todayEpoch;

      if (daysUntilExpiry >= 0 && daysUntilNotice <= RENEWAL_NOTICE_ALERT_WINDOW_DAYS) {
        if (daysUntilNotice <= 0) {
          prioritized.push({
            priority: 1,
            dayEpoch: expiryEpoch,
            envelopeId: row.envelopeId,
            item: {
              kind: 'flag',
              app: 'sign',
              id: `obligation-renewal:${row.envelopeId}`,
              title:
                daysUntilExpiry === 0
                  ? { key: 'sign.obligationExpiryToday', params: {} }
                  : { key: 'sign.obligationRenewalWindowOpen', params: { days: daysUntilExpiry } },
              severity: 'warn',
              dueAt: `${row.expiryDate}T09:00:00+07:00`,
              ...amountFields,
              href,
            },
          });
        } else {
          prioritized.push({
            priority: 4,
            dayEpoch: noticeEpoch,
            envelopeId: row.envelopeId,
            item: {
              kind: 'deadline',
              app: 'sign',
              id: `obligation-renewal:${row.envelopeId}`,
              title: { key: 'sign.obligationRenewalSoon', params: { days: daysUntilNotice } },
              severity: daysUntilNotice <= 7 ? 'warn' : 'info',
              dueAt: `${noticeDate}T09:00:00+07:00`,
              ...amountFields,
              href,
            },
          });
        }
      }
    }

    for (const item of row.obligations) {
      if (item.status !== 'pending' || item.dueDate === null || !isValidCalendarDate(item.dueDate)) {
        continue;
      }
      const dueEpoch = dayEpochDays(item.dueDate);
      const daysUntilDue = dueEpoch - todayEpoch;
      const dueAt = `${item.dueDate}T09:00:00+07:00`;

      if (daysUntilDue < 0) {
        prioritized.push({
          priority: 0,
          dayEpoch: dueEpoch,
          envelopeId: row.envelopeId,
          item: {
            kind: 'flag',
            app: 'sign',
            id: `obligation-item:${row.envelopeId}:${item.id}`,
            title: { key: 'sign.obligationOverdueDays', params: { days: -daysUntilDue } },
            severity: 'warn',
            dueAt,
            href,
          },
        });
      } else if (daysUntilDue === 0) {
        prioritized.push({
          priority: 2,
          dayEpoch: dueEpoch,
          envelopeId: row.envelopeId,
          item: {
            kind: 'deadline',
            app: 'sign',
            id: `obligation-item:${row.envelopeId}:${item.id}`,
            title: { key: 'sign.obligationDueToday', params: {} },
            severity: 'warn',
            dueAt,
            href,
          },
        });
      } else if (daysUntilDue <= OBLIGATION_DUE_SOON_DAYS) {
        prioritized.push({
          priority: 3,
          dayEpoch: dueEpoch,
          envelopeId: row.envelopeId,
          item: {
            kind: 'deadline',
            app: 'sign',
            id: `obligation-item:${row.envelopeId}:${item.id}`,
            title: { key: 'sign.obligationDueSoon', params: { days: daysUntilDue } },
            severity: 'info',
            dueAt,
            href,
          },
        });
      }
    }
  }

  prioritized.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.dayEpoch - b.dayEpoch ||
      byText(a.envelopeId, b.envelopeId) ||
      byText(a.item.id, b.item.id),
  );

  const items = prioritized.map((p) => p.item);
  const totalCount = Math.max(items.length, options.totalCount ?? 0);
  if (totalCount <= TODAY_ITEMS_MAX) {
    return zTodayItems.parse(items);
  }

  const head = items.slice(0, TODAY_ITEMS_MAX - 1);
  const overflow = totalCount - head.length;
  return zTodayItems.parse([
    ...head,
    {
      kind: 'flag',
      app: 'sign',
      id: 'obligations:more',
      title: { key: 'sign.obligationMore', params: { count: overflow } },
      count: overflow,
      severity: 'warn',
      href: '/sign/envelopes',
    },
  ]);
}

const signObligationsToday = defineQuery({
  name: 'sign.obligations.today',
  input: z.object({ now: z.iso.datetime({ offset: true }).optional() }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') return [];
    const userId = ctx.actor.userId;
    const now = input.now ? new Date(input.now) : new Date();
    const todayVn = vietnamToday(now);
    const noticeHorizonVn = addDaysIso(todayVn, RENEWAL_NOTICE_ALERT_WINDOW_DAYS);

    let q = ctx.trx
      .selectFrom('ludy_sign.envelope_obligation as o')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'o.org_id').onRef('e.id', '=', 'o.envelope_id'),
      )
      .select([
        'e.id as envelopeId',
        'e.source_kind as sourceKind',
        'e.created_by as createdBy',
        'o.expiry_date as expiryDate',
        'o.renewal_notice_days as renewalNoticeDays',
        'o.auto_renew as autoRenew',
        'o.contract_value as contractValue',
        'o.currency as currency',
        'o.obligations_json as obligationsJson',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .where('e.status', '=', 'completed')
      .where((eb) =>
        eb.or([
          sql<boolean>`(o.expiry_date >= ${todayVn}::date AND (o.expiry_date - COALESCE(o.renewal_notice_days, 0)) <= ${noticeHorizonVn}::date)`,
          sql<boolean>`o.obligations_json @> '[{"status":"pending"}]'::jsonb`,
        ]),
      );

    if (!isHrPrivilegedRole(ctx.role)) {
      q = q.where((eb) =>
        eb.or([eb('e.source_kind', '!=', 'hr_contract'), eb('e.created_by', '=', userId)]),
      );
    }
    q = q.where((eb) =>
      eb.or([
        eb('e.source_kind', '!=', 'meeting_minutes'),
        sql<boolean>`ludy_sign.can_access_meeting_minutes_envelope_row(${eb.ref('e.org_id')}, ${eb.ref('e.source_id')}, ${eb.ref('e.created_by')}, ${eb.ref('e.status')}, ${eb.ref('e.retained_org_visible')}, ${eb.ref('e.retained_reader_ids')})`,
      ]),
    );

    const rows = await q
      .orderBy(
        sql`CASE WHEN o.obligations_json @> '[{"status":"pending"}]'::jsonb THEN 0 ELSE 1 END`,
        'asc',
      )
      .orderBy(sql`(o.expiry_date - COALESCE(o.renewal_notice_days, 0)) ASC NULLS FIRST`)
      .orderBy('o.updated_at', 'desc')
      .orderBy('e.id', 'asc')
      .limit(OBLIGATION_TODAY_ROW_LIMIT)
      .execute();

    // Content-free count of sealed commercial contracts still awaiting post-seal ops (Wave 54C, #13041).
    // Strictly excludes hr_contract and meeting_minutes so confidential records never surface in Vy Home Today.
    const pendingPostSealRow = await ctx.trx
      .selectFrom('ludy_sign.envelope as e')
      .leftJoin('ludy_sign.envelope_post_seal_state as s', (join) =>
        join.onRef('s.org_id', '=', 'e.org_id').onRef('s.envelope_id', '=', 'e.id'),
      )
      .select(sql<string>`pg_catalog.count(*)::text`.as('total'))
      .where('e.org_id', '=', ctx.orgId)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', '=', 'completed')
      .where('e.seal_status', '=', 'sealed')
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .where((eb) =>
        eb.or([eb('s.ops_status', 'is', null), eb('s.ops_status', '=', 'pending')]),
      )
      .executeTakeFirst();
    const pendingPostSealCount = Math.max(0, Number.parseInt(pendingPostSealRow?.total ?? '0', 10) || 0);

    if (rows.length === 0 && pendingPostSealCount === 0) return [];

    let totalCount: number | undefined;
    if (rows.length === OBLIGATION_TODAY_ROW_LIMIT) {
      const dueHorizonVn = addDaysIso(todayVn, OBLIGATION_DUE_SOON_DAYS);
      const countRow = await q
        .clearSelect()
        .select(
          sql<string>`COALESCE(SUM(
            (CASE WHEN o.expiry_date >= ${todayVn}::date AND (o.expiry_date - COALESCE(o.renewal_notice_days, 0)) <= ${noticeHorizonVn}::date THEN 1 ELSE 0 END)
            + COALESCE((
              SELECT pg_catalog.count(*)::int
              FROM pg_catalog.jsonb_array_elements(o.obligations_json) AS elem
              WHERE elem->>'status' = 'pending'
                AND CASE
                  WHEN elem->>'dueDate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
                  THEN CASE
                    WHEN pg_catalog.substring(elem->>'dueDate', 1, 4)::int >= 1
                    THEN CASE
                      WHEN pg_catalog.substring(elem->>'dueDate', 6, 2)::int IN (1, 3, 5, 7, 8, 10, 12)
                        AND pg_catalog.substring(elem->>'dueDate', 9, 2)::int BETWEEN 1 AND 31
                        THEN (elem->>'dueDate')::date <= ${dueHorizonVn}::date
                      WHEN pg_catalog.substring(elem->>'dueDate', 6, 2)::int IN (4, 6, 9, 11)
                        AND pg_catalog.substring(elem->>'dueDate', 9, 2)::int BETWEEN 1 AND 30
                        THEN (elem->>'dueDate')::date <= ${dueHorizonVn}::date
                      WHEN pg_catalog.substring(elem->>'dueDate', 6, 2)::int = 2
                        AND pg_catalog.substring(elem->>'dueDate', 9, 2)::int BETWEEN 1 AND (
                          CASE
                            WHEN (pg_catalog.substring(elem->>'dueDate', 1, 4)::int % 4 = 0 AND pg_catalog.substring(elem->>'dueDate', 1, 4)::int % 100 <> 0)
                              OR (pg_catalog.substring(elem->>'dueDate', 1, 4)::int % 400 = 0)
                            THEN 29
                            ELSE 28
                          END
                        )
                        THEN (elem->>'dueDate')::date <= ${dueHorizonVn}::date
                      ELSE false
                    END
                    ELSE false
                  END
                  ELSE false
                END
            ), 0)
          ), 0)::text`.as('total'),
        )
        .executeTakeFirst();
      totalCount = Number(countRow?.total ?? 0) + (pendingPostSealCount > 0 ? 1 : 0);
    }

    const todayRows: SignObligationTodayRow[] = [];
    for (const r of rows) {
      if (!canAccessEnvelopeRow(ctx, { source_kind: r.sourceKind, created_by: r.createdBy })) {
        continue;
      }
      const rawCurrency = typeof r.currency === 'string' ? r.currency.trim().toUpperCase() : '';
      todayRows.push({
        envelopeId: r.envelopeId,
        sourceKind: r.sourceKind,
        createdBy: r.createdBy,
        expiryDate: dateOrNull(r.expiryDate),
        renewalNoticeDays: r.renewalNoticeDays ?? null,
        autoRenew: Boolean(r.autoRenew),
        contractValue: formatStoredContractDecimal(r.contractValue),
        currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND',
        obligations: parseStoredObligationItems(r.obligationsJson),
      });
    }

    return signObligationsTodayItemsOf(todayRows, {
      role: ctx.role,
      now,
      pendingPostSealCount,
      ...(totalCount === undefined ? {} : { totalCount }),
    });
  },
});

export function resolveSealedContractValueFromFields(
  fields: ReadonlyArray<{
    fieldKey: string | null;
    fieldType: string;
    label: string | null;
    formulaCurrency: string | null;
    valueText: string | null;
    filledAt: Date | string | null;
  }>,
  preferredFormulaFieldKey: string | null | undefined,
): { contractValue: string; currency: string } | null {
  const hasTotalHint = (fieldKey: string | null, label: string | null): boolean => {
    const raw = `${fieldKey ?? ''} ${label ?? ''}`
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\u0111/g, 'd')
      .replace(/\u0110/g, 'D')
      .toLowerCase()
      .replace(/[\s_-]+/g, '_');
    return /(?:^|_)(?:total|grand_total|contract_value|tong|tong_tien|gia_tri|thanh_tien)(?:$|_)/.test(raw);
  };

  const valid: Array<{
    fieldKey: string | null;
    fieldType: 'formula' | 'number';
    label: string | null;
    currency: string | null;
    value: string;
  }> = [];

  for (const field of fields) {
    if (!field.filledAt || (field.fieldType !== 'formula' && field.fieldType !== 'number')) continue;
    if (!field.valueText) continue;
    let parsed: string | null = null;
    try {
      parsed = parseContractValueDecimal(field.valueText);
    } catch {
      parsed = null;
    }
    if (!parsed || new Decimal(parsed).lte(0)) continue;
    valid.push({
      fieldKey: field.fieldKey,
      fieldType: field.fieldType,
      label: field.label,
      currency: field.formulaCurrency ? field.formulaCurrency.trim().toUpperCase() : null,
      value: parsed,
    });
  }

  if (valid.length === 0) return null;

  const normalizeObligationCurrency = (raw: string | null): 'VND' | 'USD' =>
    raw === 'USD' ? 'USD' : 'VND';

  if (preferredFormulaFieldKey) {
    const preferred = valid.find((c) => c.fieldKey === preferredFormulaFieldKey);
    if (preferred) {
      return {
        contractValue: preferred.value,
        currency: normalizeObligationCurrency(preferred.currency),
      };
    }
  }

  const totalVndFormula = [...valid]
    .reverse()
    .find(
      (c) =>
        c.fieldType === 'formula' &&
        (c.currency === 'VND' || c.currency === 'NONE' || c.currency === null) &&
        hasTotalHint(c.fieldKey, c.label),
    );
  if (totalVndFormula) {
    return { contractValue: totalVndFormula.value, currency: 'VND' };
  }

  const totalUsdFormula = [...valid]
    .reverse()
    .find((c) => c.fieldType === 'formula' && c.currency === 'USD' && hasTotalHint(c.fieldKey, c.label));
  if (totalUsdFormula) {
    return { contractValue: totalUsdFormula.value, currency: 'USD' };
  }

  const totalNumber = [...valid]
    .reverse()
    .find((c) => c.fieldType === 'number' && hasTotalHint(c.fieldKey, c.label));
  if (totalNumber) {
    return { contractValue: totalNumber.value, currency: 'VND' };
  }

  return null;
}

export const signObligationCommands: SignCommandList = [
  obligationPropose,
  obligationUpsert,
  obligationBatchConfirm,
  obligationDismissProposal,
  obligationCompleteItem,
];

export const signObligationQueries: SignQueryList = [
  obligationGet,
  obligationSource,
  obligationRenewalsList,
  obligationPendingProposalsList,
  signObligationsToday,
];
