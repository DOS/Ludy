// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 4B Slice 30 (#7840, Refs #3318, #3319, #7829):
// Multi-installment payment schedules per envelope with per-milestone EMVCo NAPAS 247 VietQR
// codes (CK-<code>), decimal.js arithmetic, and human-approved mark-paid / waive flows.
import { randomInt } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  SIGN_DEPOSIT_MEMO_TOKEN_PATTERN,
  SIGN_INSTALLMENT_MAX_ITEMS,
  SIGN_INSTALLMENT_PORTFOLIO_DEFAULT_LIMIT,
  tableWrite,
  zId,
  zSignInstallmentListInput,
  zSignInstallmentMarkPaidInput,
  zSignInstallmentPortfolioListInput,
  zSignInstallmentRemindSweepInput,
  zSignInstallmentReplaceInput,
  zSignInstallmentSendReminderInput,
  zSignInstallmentSetAutoRemindInput,
  zSignInstallmentWaiveInput,
  type SignEnvelopeInstallmentRecordContract,
  type SignInstallmentBankSummaryContract,
  type SignInstallmentDraftItemInput,
  type SignInstallmentListResult,
  type SignInstallmentPortfolioItem,
  type SignInstallmentPortfolioListResult,
  type SignInstallmentPortfolioQuarter,
  type SignInstallmentPreset,
  type SignInstallmentRemindSweepResult,
  type SignInstallmentRowBucket,
  type SignInstallmentSendReminderResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { Decimal, bankByCode, vietQrBinOf } from '@ludy/l10n-vn';
import {
  buildVietQrEmvcoPayload,
  parseDepositAmountDecimal,
  trimDepositDecimalString,
} from './deposit.ts';
import { isSignAiStoppedOnTrx } from './ai.ts';
import { canAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import { canAccessMeetingMinutesEnvelopeRow } from './meeting-visibility.ts';
import { MAIL_MESSAGE_WRITE, assertSystemCommand, type SignCommandList, type SignQueryList } from './shared.ts';
import {
  SIGN_INSTALLMENT_REMIND_SWEEP_MAIL_SOURCE,
  SIGN_INSTALLMENT_SEND_REMINDER_MAIL_SOURCE,
  queueSignInstallmentRemindEmail,
} from './sign-mail.ts';

const MEMBER_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MEMO_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MEMO_CODE_LEN = 8;
const MEMO_MAX_ATTEMPTS = 16;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const INSTALLMENT_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope_installment', [
  'org_id',
  'envelope_id',
  'seq',
  'label',
  'amount',
  'currency',
  'percent',
  'due_date',
  'due_trigger',
  'memo_token',
  'status',
  'paid_at',
  'paid_by',
  'paid_note',
  'auto_remind_enabled',
  'pre_due_reminded_at',
  'overdue_reminded_at',
  'last_reminded_at',
  'reminder_count',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
]);

interface InstallmentRow {
  org_id: string;
  id: string;
  envelope_id: string;
  seq: number;
  label: string;
  amount: string;
  currency: string;
  percent: string | null;
  due_date: Date | string | null;
  due_trigger: string | null;
  memo_token: string;
  status: 'pending' | 'paid' | 'waived';
  paid_at: Date | string | null;
  paid_by: string | null;
  paid_note: string | null;
  auto_remind_enabled: boolean;
  pre_due_reminded_at: Date | string | null;
  overdue_reminded_at: Date | string | null;
  last_reminded_at: Date | string | null;
  reminder_count: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface DefaultBankProfile {
  bank_code: string;
  bank_name: string;
  account_number: string;
  account_holder: string;
  finance_bank_account: string | null;
}

function actorUserId(ctx: Pick<CommandContext, 'actor'>): string | null {
  return ctx.actor.type === 'user' ? ctx.actor.userId : null;
}

function isoString(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function isoOrNull(value: Date | string | null): string | null {
  return value ? isoString(value) : null;
}

function dateYmdOrNull(value: Date | string | null): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    return value.slice(0, 10);
  }
  const y = value.getUTCFullYear();
  const m = String(value.getUTCMonth() + 1).padStart(2, '0');
  const d = String(value.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function validateYmdDate(raw: string): string {
  const trimmed = raw.trim();
  const match = YMD_RE.exec(trimmed);
  if (!match) {
    throw new DomainError('SIGN_INSTALLMENT_INVALID_DATE', 422, 'Due date must be YYYY-MM-DD');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new DomainError('SIGN_INSTALLMENT_INVALID_DATE', 422, 'Due date is not a valid calendar date');
  }
  return trimmed;
}

function parsePercentDecimalOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const d = new Decimal(trimmed);
  if (!d.isFinite() || d.lte(0) || d.gt(100)) {
    throw new DomainError('SIGN_INSTALLMENT_INVALID_PERCENT', 422, 'Percent must be between 0.01 and 100');
  }
  return trimDepositDecimalString(d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
}

function cleanText(raw: string, fieldName: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > maxLen || hasControlChar(trimmed)) {
    throw new DomainError('SIGN_INSTALLMENT_INVALID_TEXT', 422, `Invalid ${fieldName}`);
  }
  return trimmed;
}

function cleanOptionalText(raw: string | null | undefined, fieldName: string, maxLen: number): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen || hasControlChar(trimmed)) {
    throw new DomainError('SIGN_INSTALLMENT_INVALID_TEXT', 422, `Invalid ${fieldName}`);
  }
  return trimmed;
}

function computeEmvcoForInstallment(
  bank: DefaultBankProfile | null,
  amount: string,
  memoToken: string,
  status: string,
): string | null {
  if (!bank || status !== 'pending') return null;
  const normalizedCode = bank.bank_code.trim().toUpperCase();
  const bankInfo = bankByCode(normalizedCode);
  return buildVietQrEmvcoPayload({
    bankCode: bank.bank_code,
    accountNumber: bank.account_number,
    amount: trimDepositDecimalString(amount),
    memoToken,
    napasBin: bankInfo?.napasBin ?? vietQrBinOf(normalizedCode) ?? null,
  });
}

export function formatInstallmentRow(
  row: InstallmentRow,
  bank: DefaultBankProfile | null,
): SignEnvelopeInstallmentRecordContract {
  const amount = trimDepositDecimalString(row.amount);
  return {
    id: row.id,
    orgId: row.org_id,
    envelopeId: row.envelope_id,
    seq: row.seq,
    label: row.label,
    amount,
    currency: 'VND',
    percent: row.percent !== null ? trimDepositDecimalString(row.percent) : null,
    dueDate: dateYmdOrNull(row.due_date),
    dueTrigger: row.due_trigger,
    paymentCode: row.memo_token,
    status: row.status,
    paidAt: isoOrNull(row.paid_at),
    paidBy: row.paid_by,
    paidNote: row.paid_note,
    autoRemindEnabled: Boolean(row.auto_remind_enabled),
    preDueRemindedAt: isoOrNull(row.pre_due_reminded_at),
    overdueRemindedAt: isoOrNull(row.overdue_reminded_at),
    lastRemindedAt: isoOrNull(row.last_reminded_at),
    reminderCount: Number(row.reminder_count ?? 0),
    emvcoPayload: computeEmvcoForInstallment(bank, amount, row.memo_token, row.status),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: isoString(row.created_at),
    updatedAt: isoString(row.updated_at),
  };
}

export function buildInstallmentPresetItems(
  preset: SignInstallmentPreset,
  totalAmountRaw: string,
): SignInstallmentDraftItemInput[] {
  const totalStr = parseDepositAmountDecimal(totalAmountRaw);
  const total = new Decimal(totalStr);

  const specs: ReadonlyArray<{ label: string; percent: number; dueTrigger: string }> =
    preset === '50_50'
      ? [
          { label: 'Dot 1 - Dat coc 50%', percent: 50, dueTrigger: 'Khi ky hop dong' },
          { label: 'Dot 2 - Thanh toan 50%', percent: 50, dueTrigger: 'Khi nghiem thu ban giao' },
        ]
      : preset === '30_40_30'
        ? [
            { label: 'Dot 1 - Dat coc 30%', percent: 30, dueTrigger: 'Khi ky hop dong' },
            { label: 'Dot 2 - Ban giao 40%', percent: 40, dueTrigger: 'Khi ban giao san pham' },
            { label: 'Dot 3 - Nghiem thu 30%', percent: 30, dueTrigger: 'Khi nghiem thu thanh ly' },
          ]
        : [
            { label: 'Dot 1 - Dat coc 30%', percent: 30, dueTrigger: 'Khi ky hop dong' },
            { label: 'Dot 2 - Thanh toan 70%', percent: 70, dueTrigger: 'Khi hoan thanh ban giao' },
          ];

  if (total.lt(specs.length)) {
    throw new DomainError(
      'SIGN_DEPOSIT_INVALID_AMOUNT',
      422,
      'Total amount is too small to split across installments',
    );
  }

  let running = new Decimal(0);
  const items: SignInstallmentDraftItemInput[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const isLast = i === specs.length - 1;
    let part = isLast
      ? total.minus(running)
      : total.mul(spec.percent).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    if (part.lte(0)) {
      part = new Decimal(1);
    }
    running = running.plus(part);
    items.push({
      label: spec.label,
      amount: part.toFixed(0),
      percent: String(spec.percent),
      dueDate: null,
      dueTrigger: spec.dueTrigger,
    });
  }
  return items;
}

function generateMemoCandidate(): string {
  let code = '';
  for (let i = 0; i < MEMO_CODE_LEN; i += 1) {
    code += MEMO_ALPHABET[randomInt(0, MEMO_ALPHABET.length)]!;
  }
  return `CK-${code}`;
}

export async function generateUniqueInstallmentMemoToken(
  ctx: CommandContext,
  usedInBatch: Set<string>,
): Promise<string> {
  for (let attempt = 0; attempt < MEMO_MAX_ATTEMPTS; attempt += 1) {
    const candidate = generateMemoCandidate();
    if (usedInBatch.has(candidate)) continue;
    const [existingInst, existingDep] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_installment')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('memo_token', '=', candidate)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_sign.envelope_deposit')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('memo_token', '=', candidate)
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (!existingInst && !existingDep) {
      usedInBatch.add(candidate);
      return candidate;
    }
  }
  throw new DomainError(
    'SIGN_INSTALLMENT_MEMO_CONFLICT',
    409,
    'Could not allocate unique installment transfer memo token',
  );
}

async function loadDefaultBankProfile(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<DefaultBankProfile | null> {
  const row = await ctx.trx
    .selectFrom('ludy_sign.deposit_profile')
    .select(['bank_code', 'bank_name', 'account_number', 'account_holder', 'finance_bank_account'])
    .where('org_id', '=', ctx.orgId)
    .where('is_default', '=', true)
    .executeTakeFirst();
  return row ?? null;
}

function toBankSummary(bank: DefaultBankProfile | null): SignInstallmentBankSummaryContract | null {
  if (!bank) return null;
  return {
    bankCode: bank.bank_code,
    bankName: bank.bank_name,
    accountNumber: bank.account_number,
    accountHolder: bank.account_holder,
    financeBankAccount: bank.finance_bank_account,
  };
}

function summarizeInstallments(
  envelopeId: string,
  rows: readonly InstallmentRow[],
  bank: DefaultBankProfile | null,
): SignInstallmentListResult {
  let total = new Decimal(0);
  let paid = new Decimal(0);
  let pending = new Decimal(0);
  let waived = new Decimal(0);

  const items = rows.map((row) => {
    const formatted = formatInstallmentRow(row, bank);
    const amt = new Decimal(formatted.amount);
    total = total.plus(amt);
    if (formatted.status === 'paid') {
      paid = paid.plus(amt);
    } else if (formatted.status === 'waived') {
      waived = waived.plus(amt);
    } else {
      pending = pending.plus(amt);
    }
    return formatted;
  });

  return {
    envelopeId,
    items,
    bank: toBankSummary(bank),
    totalAmount: total.toFixed(0),
    paidAmount: paid.toFixed(0),
    pendingAmount: pending.toFixed(0),
    waivedAmount: waived.toFixed(0),
  };
}

const signInstallmentList = defineQuery({
  name: 'sign.installment.list',
  input: zSignInstallmentListInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignInstallmentListResult> => {
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'source_kind',
        'source_id',
        'created_by',
        'status',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }

    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      return {
        envelopeId: env.id,
        items: [],
        bank: null,
        totalAmount: '0',
        paidAmount: '0',
        pendingAmount: '0',
        waivedAmount: '0',
      };
    }

    const [rows, bank] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_installment')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('seq', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      loadDefaultBankProfile(ctx),
    ]);

    return summarizeInstallments(env.id, rows as InstallmentRow[], bank);
  },
});

const signInstallmentReplace = defineCommand({
  name: 'sign.installment.replace',
  input: zSignInstallmentReplaceInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  writes: [INSTALLMENT_WRITE],
  handler: async (ctx, input): Promise<SignInstallmentListResult> => {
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
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment schedules are not permitted on HR contract or meeting minutes envelopes',
      );
    }
    if (env.status === 'voided' || env.status === 'declined' || env.status === 'expired') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ENVELOPE_CLOSED',
        409,
        'Installment schedule cannot be modified on a voided, declined, or expired envelope',
      );
    }

    const existingRows = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .select(['id', 'memo_token', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .forUpdate()
      .execute();

    if (existingRows.some((r) => r.status === 'paid')) {
      throw new DomainError(
        'SIGN_INSTALLMENT_HAS_PAID_ROWS',
        409,
        'Cannot replace an installment schedule that already has paid milestones',
      );
    }

    const draftItems = input.preset
      ? buildInstallmentPresetItems(input.preset, input.totalAmount ?? '0')
      : (input.items ?? []);

    if (draftItems.length > SIGN_INSTALLMENT_MAX_ITEMS) {
      throw new DomainError(
        'SIGN_INSTALLMENT_TOO_MANY',
        422,
        `At most ${SIGN_INSTALLMENT_MAX_ITEMS} installments are supported per envelope`,
      );
    }

    const existingTokensOnEnvelope = new Set(existingRows.map((r) => r.memo_token));

    await ctx.trx
      .deleteFrom('ludy_sign.envelope_installment')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();

    const userId = actorUserId(ctx);
    const usedInBatch = new Set<string>();
    const inserted: InstallmentRow[] = [];

    for (let i = 0; i < draftItems.length; i += 1) {
      const item = draftItems[i]!;
      const label = cleanText(item.label, 'label', 200);
      const amount = parseDepositAmountDecimal(item.amount);
      const percent = parsePercentDecimalOrNull(item.percent);
      const dueDate = item.dueDate ? validateYmdDate(item.dueDate) : null;
      const dueTrigger = cleanOptionalText(item.dueTrigger, 'dueTrigger', 200);

      let memoToken: string;
      if (item.paymentCode) {
        const normalized = item.paymentCode.trim().toUpperCase();
        if (!SIGN_DEPOSIT_MEMO_TOKEN_PATTERN.test(normalized)) {
          throw new DomainError('SIGN_INSTALLMENT_INVALID_CODE', 422, 'Payment code must match CK-<6-12 chars>');
        }
        if (usedInBatch.has(normalized)) {
          throw new DomainError('SIGN_INSTALLMENT_MEMO_CONFLICT', 409, 'Duplicate payment code in schedule');
        }
        if (!existingTokensOnEnvelope.has(normalized)) {
          const [conflictInst, conflictDep] = await Promise.all([
            ctx.trx
              .selectFrom('ludy_sign.envelope_installment')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('memo_token', '=', normalized)
              .limit(1)
              .executeTakeFirst(),
            ctx.trx
              .selectFrom('ludy_sign.envelope_deposit')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('memo_token', '=', normalized)
              .limit(1)
              .executeTakeFirst(),
          ]);
          if (conflictInst || conflictDep) {
            throw new DomainError('SIGN_INSTALLMENT_MEMO_CONFLICT', 409, 'Payment code is already in use');
          }
        }
        usedInBatch.add(normalized);
        memoToken = normalized;
      } else {
        memoToken = await generateUniqueInstallmentMemoToken(ctx, usedInBatch);
      }

      const row = await ctx.trx
        .insertInto('ludy_sign.envelope_installment')
        .values({
          org_id: ctx.orgId,
          envelope_id: env.id,
          seq: i + 1,
          label,
          amount,
          currency: 'VND',
          percent,
          due_date: dueDate,
          due_trigger: dueTrigger,
          memo_token: memoToken,
          status: 'pending',
          auto_remind_enabled: Boolean(item.autoRemindEnabled),
          created_by: userId,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      inserted.push(row as InstallmentRow);
    }

    const bank = await loadDefaultBankProfile(ctx);
    const result = summarizeInstallments(env.id, inserted, bank);

    ctx.audit({
      envelope_id: env.id,
      preset: input.preset ?? null,
      count: result.items.length,
      total_amount: result.totalAmount,
    });

    await ctx.activity(
      'sign.envelope',
      env.id,
      'sign.installment.replaced',
      `Updated installment payment schedule (${result.items.length} milestones)`,
    );

    return result;
  },
});

const signInstallmentMarkPaid = defineCommand({
  name: 'sign.installment.mark_paid',
  input: zSignInstallmentMarkPaidInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  writes: [INSTALLMENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeInstallmentRecordContract> => {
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
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment schedules are not permitted on HR contract or meeting minutes envelopes',
      );
    }

    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.installmentId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('SIGN_INSTALLMENT_NOT_FOUND', 404, 'Installment not found');
    }
    if (row.status !== 'pending') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ALREADY_SETTLED',
        409,
        'Installment is already paid or waived',
      );
    }

    const userId = actorUserId(ctx);
    const paidAt = input.paidAt ? new Date(input.paidAt) : ctx.now;
    const paidNote = cleanOptionalText(input.paidNote, 'paidNote', 300);

    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope_installment')
      .set({
        status: 'paid',
        paid_at: paidAt,
        paid_by: userId,
        paid_note: paidNote,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      envelope_id: env.id,
      installment_id: updated.id,
      seq: updated.seq,
      amount: trimDepositDecimalString(updated.amount),
      memo_token: updated.memo_token,
      status: 'paid',
    });

    await ctx.activity(
      'sign.envelope',
      env.id,
      'sign.installment.marked_paid',
      `Marked installment #${updated.seq} as paid`,
    );

    const bank = await loadDefaultBankProfile(ctx);
    return formatInstallmentRow(updated as InstallmentRow, bank);
  },
});

const signInstallmentWaive = defineCommand({
  name: 'sign.installment.waive',
  input: zSignInstallmentWaiveInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  writes: [INSTALLMENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeInstallmentRecordContract> => {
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
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment schedules are not permitted on HR contract or meeting minutes envelopes',
      );
    }

    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.installmentId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('SIGN_INSTALLMENT_NOT_FOUND', 404, 'Installment not found');
    }
    if (row.status !== 'pending') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ALREADY_SETTLED',
        409,
        'Installment is already paid or waived',
      );
    }

    const userId = actorUserId(ctx);
    const paidNote = cleanOptionalText(input.paidNote, 'paidNote', 300);

    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope_installment')
      .set({
        status: 'waived',
        paid_at: null,
        paid_by: userId,
        paid_note: paidNote,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      envelope_id: env.id,
      installment_id: updated.id,
      seq: updated.seq,
      amount: trimDepositDecimalString(updated.amount),
      memo_token: updated.memo_token,
      status: 'waived',
    });

    await ctx.activity(
      'sign.envelope',
      env.id,
      'sign.installment.waived',
      `Waived installment #${updated.seq}`,
    );

    const bank = await loadDefaultBankProfile(ctx);
    return formatInstallmentRow(updated as InstallmentRow, bank);
  },
});

export interface SignInstallmentExtractSource {
  envelopeId: string;
  title: string;
  contractText: string;
  aiStopped: boolean;
}

const signInstallmentExtractSource = defineQuery({
  name: 'sign.installment.extract_source',
  input: zSignInstallmentListInput,
  access: MEMBER_ROLES,
  handler: async (ctx, input): Promise<SignInstallmentExtractSource> => {
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'source_kind',
        'source_id',
        'created_by',
        'status',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment extraction is not permitted on HR contract or meeting minutes envelopes',
      );
    }

    const [pageRows, aiStopped] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_page_text')
        .select(['page_text'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('global_page_number', 'asc')
        .limit(40)
        .execute(),
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    ]);

    const contractText = pageRows
      .map((r) => r.page_text)
      .join('\n')
      .slice(0, 12_000);

    return {
      envelopeId: env.id,
      title: env.title,
      contractText,
      aiStopped,
    };
  },
});

const VN_TZ_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const INSTALLMENT_PRE_DUE_DAYS = 3;
const INSTALLMENT_SWEEP_BATCH = 100;

function vnTodayYmd(date: Date): string {
  return new Date(date.getTime() + VN_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!) + days * DAY_MS);
  return dt.toISOString().slice(0, 10);
}

async function loadPrimaryCounterpartySignersByEnvelope(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  envelopeIds: readonly string[],
): Promise<Map<string, { name: string | null; email: string | null } | null>> {
  const out = new Map<string, { name: string | null; email: string | null } | null>();
  if (envelopeIds.length === 0) return out;
  const signers = await ctx.trx
    .selectFrom('ludy_sign.signer')
    .select(['envelope_id', 'name', 'email', 'signer_role', 'routing_order', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('envelope_id', 'in', envelopeIds)
    .where('signer_role', '<>', 'cc')
    .orderBy('envelope_id', 'asc')
    .orderBy('routing_order', 'asc')
    .orderBy('created_at', 'asc')
    .execute();
  const byEnvelope = new Map<string, typeof signers>();
  for (const s of signers) {
    let list = byEnvelope.get(s.envelope_id);
    if (!list) {
      list = [];
      byEnvelope.set(s.envelope_id, list);
    }
    list.push(s);
  }
  for (const envId of envelopeIds) {
    const list = byEnvelope.get(envId) ?? [];
    const withEmail = list.find((s) => typeof s.email === 'string' && s.email.trim().length > 0);
    if (withEmail) {
      out.set(envId, { name: withEmail.name?.trim() || null, email: withEmail.email!.trim() });
    } else {
      const first = list[0];
      out.set(envId, first ? { name: first.name?.trim() || null, email: null } : null);
    }
  }
  return out;
}

async function loadPrimaryCounterpartySigner(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  envelopeId: string,
): Promise<{ name: string | null; email: string | null } | null> {
  const map = await loadPrimaryCounterpartySignersByEnvelope(ctx, [envelopeId]);
  return map.get(envelopeId) ?? null;
}

async function loadOrgName(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<string> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return tenant?.name?.trim() || 'Ludy';
}

const signInstallmentSetAutoRemind = defineCommand({
  name: 'sign.installment.set_auto_remind',
  input: zSignInstallmentSetAutoRemindInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MEMBER_ROLES,
  writes: [INSTALLMENT_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeInstallmentRecordContract> => {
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
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment schedules are not permitted on HR contract or meeting minutes envelopes',
      );
    }
    if (env.status === 'voided' || env.status === 'declined' || env.status === 'expired') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ENVELOPE_CLOSED',
        409,
        'Installment reminders cannot be changed on a voided, declined, or expired envelope',
      );
    }

    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.installmentId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('SIGN_INSTALLMENT_NOT_FOUND', 404, 'Installment not found');
    }
    if (row.status !== 'pending') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ALREADY_SETTLED',
        409,
        'Installment is already paid or waived',
      );
    }

    const userId = actorUserId(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope_installment')
      .set({
        auto_remind_enabled: input.autoRemindEnabled,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      envelope_id: env.id,
      installment_id: updated.id,
      seq: updated.seq,
      auto_remind_enabled: updated.auto_remind_enabled,
    });

    await ctx.activity(
      'sign.envelope',
      env.id,
      'sign.installment.auto_remind_updated',
      `${updated.auto_remind_enabled ? 'Enabled' : 'Disabled'} automated payment reminders for installment #${updated.seq}`,
    );

    const bank = await loadDefaultBankProfile(ctx);
    return formatInstallmentRow(updated as InstallmentRow, bank);
  },
});

const signInstallmentSendReminder = defineCommand({
  name: 'sign.installment.send_reminder',
  input: zSignInstallmentSendReminderInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBER_ROLES,
  writes: [INSTALLMENT_WRITE, MAIL_MESSAGE_WRITE],
  handler: async (ctx, input): Promise<SignInstallmentSendReminderResult> => {
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment reminders are not permitted on HR contract or meeting minutes envelopes',
      );
    }
    if (env.status === 'voided' || env.status === 'declined' || env.status === 'expired') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ENVELOPE_CLOSED',
        409,
        'Installment reminders cannot be sent on a voided, declined, or expired envelope',
      );
    }

    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.installmentId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('SIGN_INSTALLMENT_NOT_FOUND', 404, 'Installment not found');
    }
    if (row.status !== 'pending') {
      throw new DomainError(
        'SIGN_INSTALLMENT_ALREADY_SETTLED',
        409,
        'Installment is already paid or waived',
      );
    }

    const [bank, primarySigner] = await Promise.all([
      loadDefaultBankProfile(ctx),
      loadPrimaryCounterpartySigner(ctx, env.id),
    ]);

    const resolvedRecipientEmail =
      input.recipientEmail?.trim() || primarySigner?.email || null;
    const resolvedRecipientName =
      input.recipientName?.trim() || primarySigner?.name || null;

    let mailId: string | null = null;
    let mailStatus: 'sending' | 'queued' | 'suppressed' | null = null;

    if (input.channel === 'email') {
      if (!resolvedRecipientEmail) {
        throw new DomainError(
          'SIGN_INSTALLMENT_NO_RECIPIENT_EMAIL',
          422,
          'Recipient email is required to send an installment payment reminder email',
        );
      }
      const orgName = await loadOrgName(ctx);
      const dueDate = dateYmdOrNull(row.due_date);
      const todayYmd = vnTodayYmd(ctx.now);
      const mailKind = dueDate && dueDate < todayYmd ? 'overdue' : 'manual';
      const queued = await queueSignInstallmentRemindEmail(ctx, {
        source: SIGN_INSTALLMENT_SEND_REMINDER_MAIL_SOURCE,
        lang: input.language ?? 'vi',
        orgName,
        envelopeId: env.id,
        installmentId: row.id,
        to: resolvedRecipientEmail,
        docTitle: env.title,
        installmentSeq: row.seq,
        installmentLabel: row.label,
        amount: row.amount,
        dueDate,
        kind: mailKind,
        paymentCode: row.memo_token,
        recipientName: resolvedRecipientName,
        subject: input.subject ?? null,
        customMessage: input.message ?? null,
        bankName: bank?.bank_name ?? null,
        bankCode: bank?.bank_code ?? null,
        accountNumber: bank?.account_number ?? null,
        accountHolder: bank?.account_holder ?? null,
      });
      mailId = queued.id;
      mailStatus = queued.status;
    }

    const userId = actorUserId(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_sign.envelope_installment')
      .set({
        last_reminded_at: ctx.now,
        reminder_count: Number(row.reminder_count ?? 0) + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      envelope_id: env.id,
      installment_id: updated.id,
      seq: updated.seq,
      channel: input.channel,
      mail_id: mailId,
      mail_status: mailStatus,
      reminder_count: updated.reminder_count,
    });

    await ctx.activity(
      'sign.envelope',
      env.id,
      'sign.installment.reminder_sent',
      `Sent installment #${updated.seq} payment reminder (${input.channel})`,
    );

    return {
      installment: formatInstallmentRow(updated as InstallmentRow, bank),
      channel: input.channel,
      mailId,
      mailStatus,
      recipientEmail: input.channel === 'email' ? resolvedRecipientEmail : null,
    };
  },
});

// Zero-AI automated cron sweep: sends at most one 3-day pre-due email and one overdue email
// per opted-in pending installment with a due date and a valid counterparty email.
const signInstallmentRemindSweep = defineCommand({
  name: 'sign.installment.remind_sweep',
  input: zSignInstallmentRemindSweepInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: [INSTALLMENT_WRITE, MAIL_MESSAGE_WRITE],
  handler: async (ctx, input): Promise<SignInstallmentRemindSweepResult> => {
    assertSystemCommand(ctx);
    const sweepNow = input.now ? new Date(input.now) : ctx.now;
    const todayYmd = vnTodayYmd(sweepNow);
    const preDueCutoffYmd = addDaysYmd(todayYmd, INSTALLMENT_PRE_DUE_DAYS);

    const candidates = await ctx.trx
      .selectFrom('ludy_sign.envelope_installment as ei')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'ei.org_id').onRef('e.id', '=', 'ei.envelope_id'),
      )
      .select([
        'ei.id',
        'ei.envelope_id',
        'ei.seq',
        'ei.label',
        'ei.amount',
        'ei.due_date',
        'ei.memo_token',
        'ei.pre_due_reminded_at',
        'ei.overdue_reminded_at',
        'ei.reminder_count',
        'e.title as envelope_title',
      ])
      .where('ei.org_id', '=', ctx.orgId)
      .where('ei.auto_remind_enabled', '=', true)
      .where('ei.status', '=', 'pending')
      .where('ei.due_date', 'is not', null)
      .where('e.status', 'in', ['sent', 'in_progress', 'completed'])
      .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
      .where(
        sql<boolean>`(
          (ei.due_date >= ${todayYmd}::date AND ei.due_date <= ${preDueCutoffYmd}::date AND ei.pre_due_reminded_at IS NULL)
          OR (ei.due_date < ${todayYmd}::date AND ei.overdue_reminded_at IS NULL)
        )`,
      )
      .orderBy('ei.due_date', 'asc')
      .orderBy('ei.seq', 'asc')
      .limit(INSTALLMENT_SWEEP_BATCH)
      .execute();

    if (candidates.length === 0) {
      return {
        installmentsReminded: 0,
        preDueSent: 0,
        overdueSent: 0,
        queuedEmails: 0,
        suppressedEmails: 0,
      };
    }

    const candidateIds = candidates.map((c) => c.id);
    const candidateTitleById = new Map(candidates.map((c) => [c.id, c.envelope_title]));

    const [orgName, bank, lockedResult] = await Promise.all([
      loadOrgName(ctx),
      loadDefaultBankProfile(ctx),
      sql<{
        id: string;
        envelope_id: string;
        seq: number;
        label: string;
        amount: string;
        due_date: Date | string | null;
        memo_token: string;
        status: string;
        auto_remind_enabled: boolean;
        pre_due_reminded_at: Date | string | null;
        overdue_reminded_at: Date | string | null;
        reminder_count: number;
      }>`
        SELECT
          id,
          envelope_id,
          seq,
          label,
          amount,
          due_date,
          memo_token,
          status,
          auto_remind_enabled,
          pre_due_reminded_at,
          overdue_reminded_at,
          reminder_count
        FROM ludy_sign.envelope_installment
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ANY(${candidateIds}::uuid[])
        ORDER BY due_date ASC, seq ASC, id ASC
        FOR UPDATE SKIP LOCKED
      `.execute(ctx.trx),
    ]);

    const eligible: Array<{
      locked: (typeof lockedResult.rows)[number];
      dueDate: string;
      kind: 'overdue' | 'pre_due';
      envelopeTitle: string;
    }> = [];

    for (const locked of lockedResult.rows) {
      if (locked.status !== 'pending' || !locked.auto_remind_enabled) {
        continue;
      }
      const dueDate = dateYmdOrNull(locked.due_date);
      if (!dueDate) continue;

      const isOverdue = dueDate < todayYmd;
      const isPreDue = !isOverdue && dueDate <= preDueCutoffYmd;

      if (isOverdue && locked.overdue_reminded_at !== null) continue;
      if (isPreDue && locked.pre_due_reminded_at !== null) continue;
      if (!isOverdue && !isPreDue) continue;

      const envelopeTitle = candidateTitleById.get(locked.id);
      if (envelopeTitle === undefined) continue;

      eligible.push({
        locked,
        dueDate,
        kind: isOverdue ? 'overdue' : 'pre_due',
        envelopeTitle,
      });
    }

    const eligibleEnvelopeIds = Array.from(new Set(eligible.map((item) => item.locked.envelope_id)));
    const signerByEnvelope = await loadPrimaryCounterpartySignersByEnvelope(ctx, eligibleEnvelopeIds);

    let installmentsReminded = 0;
    let preDueSent = 0;
    let overdueSent = 0;
    let queuedEmails = 0;
    let suppressedEmails = 0;

    for (const { locked, dueDate, kind, envelopeTitle } of eligible) {
      const primarySigner = signerByEnvelope.get(locked.envelope_id) ?? null;
      if (!primarySigner?.email) continue;

      const queued = await queueSignInstallmentRemindEmail(ctx, {
        source: SIGN_INSTALLMENT_REMIND_SWEEP_MAIL_SOURCE,
        lang: 'vi',
        orgName,
        envelopeId: locked.envelope_id,
        installmentId: locked.id,
        to: primarySigner.email,
        docTitle: envelopeTitle,
        installmentSeq: locked.seq,
        installmentLabel: locked.label,
        amount: locked.amount,
        dueDate,
        kind,
        paymentCode: locked.memo_token,
        recipientName: primarySigner.name,
        bankName: bank?.bank_name ?? null,
        bankCode: bank?.bank_code ?? null,
        accountNumber: bank?.account_number ?? null,
        accountHolder: bank?.account_holder ?? null,
      });

      await ctx.trx
        .updateTable('ludy_sign.envelope_installment')
        .set({
          ...(kind === 'overdue' ? { overdue_reminded_at: sweepNow } : { pre_due_reminded_at: sweepNow }),
          last_reminded_at: sweepNow,
          reminder_count: Number(locked.reminder_count ?? 0) + 1,
          updated_at: sweepNow,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', locked.id)
        .execute();

      await ctx.activity(
        'sign.envelope',
        locked.envelope_id,
        'sign.installment.auto_reminded',
        `Queued automated ${kind === 'overdue' ? 'overdue' : 'pre-due'} payment reminder for installment #${locked.seq}`,
      );

      installmentsReminded += 1;
      if (kind === 'overdue') overdueSent += 1;
      else preDueSent += 1;
      if (queued.status === 'suppressed') suppressedEmails += 1;
      else queuedEmails += 1;
    }

    if (installmentsReminded > 0) {
      ctx.audit({
        installments_reminded: installmentsReminded,
        pre_due_sent: preDueSent,
        overdue_sent: overdueSent,
        queued_emails: queuedEmails,
        suppressed_emails: suppressedEmails,
      });
    }

    return {
      installmentsReminded,
      preDueSent,
      overdueSent,
      queuedEmails,
      suppressedEmails,
    };
  },
});

export interface SignInstallmentReminderDraftSource {
  envelopeId: string;
  installmentId: string;
  orgName: string;
  title: string;
  recipientName: string | null;
  recipientEmail: string | null;
  seq: number;
  label: string;
  amount: string;
  dueDate: string | null;
  dueTrigger: string | null;
  paymentCode: string;
  status: 'pending' | 'paid' | 'waived';
  bank: SignInstallmentBankSummaryContract | null;
  aiStopped: boolean;
}

const signInstallmentReminderDraftSource = defineQuery({
  name: 'sign.installment.reminder_draft_source',
  input: z.strictObject({
    envelopeId: zId,
    installmentId: zId,
  }),
  access: MEMBER_ROLES,
  handler: async (ctx, input): Promise<SignInstallmentReminderDraftSource> => {
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'title',
        'source_kind',
        'source_id',
        'created_by',
        'status',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();

    if (!env || !canAccessEnvelopeRow(ctx, env)) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, env))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_INSTALLMENT_FORBIDDEN',
        403,
        'Installment reminders are not permitted on HR contract or meeting minutes envelopes',
      );
    }

    const [row, bank, primarySigner, orgName, aiStopped] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_installment')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('id', '=', input.installmentId)
        .executeTakeFirst(),
      loadDefaultBankProfile(ctx),
      loadPrimaryCounterpartySigner(ctx, env.id),
      loadOrgName(ctx),
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    ]);

    if (!row) {
      throw new DomainError('SIGN_INSTALLMENT_NOT_FOUND', 404, 'Installment not found');
    }

    return {
      envelopeId: env.id,
      installmentId: row.id,
      orgName,
      title: env.title,
      recipientName: primarySigner?.name ?? null,
      recipientEmail: primarySigner?.email ?? null,
      seq: row.seq,
      label: row.label,
      amount: trimDepositDecimalString(row.amount),
      dueDate: dateYmdOrNull(row.due_date),
      dueTrigger: row.due_trigger,
      paymentCode: row.memo_token,
      status: row.status as 'pending' | 'paid' | 'waived',
      bank: toBankSummary(bank),
      aiStopped,
    };
  },
});

export const signInstallmentCommands: SignCommandList = [
  signInstallmentReplace,
  signInstallmentMarkPaid,
  signInstallmentWaive,
  signInstallmentSetAutoRemind,
  signInstallmentSendReminder,
  signInstallmentRemindSweep,
];

const PORTFOLIO_DUE_SOON_DAYS = 7;
const PORTFOLIO_SCAN_LIMIT = 2000;
const PORTFOLIO_BUCKET_RANK: Record<SignInstallmentRowBucket, number> = {
  overdue: 0,
  due_soon: 1,
  pending: 2,
  paid: 3,
  waived: 4,
};

function classifyInstallmentBucket(
  status: 'pending' | 'paid' | 'waived',
  dueDate: string | null,
  todayYmd: string,
  dueSoonCutoffYmd: string,
): SignInstallmentRowBucket {
  if (status === 'paid') return 'paid';
  if (status === 'waived') return 'waived';
  if (dueDate !== null && dueDate < todayYmd) return 'overdue';
  if (dueDate !== null && dueDate >= todayYmd && dueDate <= dueSoonCutoffYmd) return 'due_soon';
  return 'pending';
}

function vnYmdFromTimestamp(value: Date | string | null): string | null {
  if (!value) return null;
  return vnTodayYmd(value instanceof Date ? value : new Date(value));
}

function resolvePortfolioPeriodRange(
  quarter: SignInstallmentPortfolioQuarter | undefined,
  year: number | undefined,
  todayYmd: string,
): { startYmd: string; endYmd: string } | null {
  if (quarter === undefined && year === undefined) return null;
  const resolvedYear = year ?? Number(todayYmd.slice(0, 4));
  if (!quarter) {
    return { startYmd: `${resolvedYear}-01-01`, endYmd: `${resolvedYear}-12-31` };
  }
  switch (quarter) {
    case 'Q1':
      return { startYmd: `${resolvedYear}-01-01`, endYmd: `${resolvedYear}-03-31` };
    case 'Q2':
      return { startYmd: `${resolvedYear}-04-01`, endYmd: `${resolvedYear}-06-30` };
    case 'Q3':
      return { startYmd: `${resolvedYear}-07-01`, endYmd: `${resolvedYear}-09-30` };
    case 'Q4':
      return { startYmd: `${resolvedYear}-10-01`, endYmd: `${resolvedYear}-12-31` };
  }
}

function matchesPortfolioPeriodRange(
  row: {
    due_date: Date | string | null;
    paid_at: Date | string | null;
    envelope_completed_at: Date | string | null;
    envelope_created_at: Date | string;
  },
  range: { startYmd: string; endYmd: string },
): boolean {
  const dueYmd = dateYmdOrNull(row.due_date);
  const paidYmd = vnYmdFromTimestamp(row.paid_at);
  if (dueYmd !== null || paidYmd !== null) {
    const dueMatches = dueYmd !== null && dueYmd >= range.startYmd && dueYmd <= range.endYmd;
    const paidMatches = paidYmd !== null && paidYmd >= range.startYmd && paidYmd <= range.endYmd;
    return dueMatches || paidMatches;
  }
  const envelopeYmd =
    vnYmdFromTimestamp(row.envelope_completed_at) ??
    vnYmdFromTimestamp(row.envelope_created_at);
  return (
    envelopeYmd !== null && envelopeYmd >= range.startYmd && envelopeYmd <= range.endYmd
  );
}

const signInstallmentPortfolioList = defineQuery({
  name: 'sign.installment.portfolio_list',
  input: zSignInstallmentPortfolioListInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignInstallmentPortfolioListResult> => {
    const todayYmd = vnTodayYmd(new Date());
    const dueSoonCutoffYmd = addDaysYmd(todayYmd, PORTFOLIO_DUE_SOON_DAYS);
    const periodRange = resolvePortfolioPeriodRange(input.quarter, input.year, todayYmd);

    const [rawRows, orgName] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_installment as ei')
        .innerJoin('ludy_sign.envelope as e', (join) =>
          join.onRef('e.org_id', '=', 'ei.org_id').onRef('e.id', '=', 'ei.envelope_id'),
        )
        .select([
          'ei.id',
          'ei.envelope_id',
          'ei.seq',
          'ei.label',
          'ei.amount',
          'ei.percent',
          'ei.due_date',
          'ei.due_trigger',
          'ei.memo_token',
          'ei.status',
          'ei.paid_at',
          'ei.paid_note',
          'ei.auto_remind_enabled',
          'ei.last_reminded_at',
          'ei.reminder_count',
          'e.title as envelope_title',
          'e.status as envelope_status',
          'e.source_kind',
          'e.source_id',
          'e.created_by as envelope_created_by',
          'e.created_at as envelope_created_at',
          'e.completed_at as envelope_completed_at',
          'e.retained_org_visible',
          'e.retained_reader_ids',
        ])
        .where('ei.org_id', '=', ctx.orgId)
        .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
        .orderBy('ei.status', 'asc')
        .orderBy('ei.due_date', 'asc')
        .orderBy('ei.seq', 'asc')
        .limit(PORTFOLIO_SCAN_LIMIT)
        .execute(),
      loadOrgName(ctx),
    ]);

    const accessibleRows: typeof rawRows = [];
    for (const row of rawRows) {
      if (row.source_kind === 'hr_contract' || row.source_kind === 'meeting_minutes') {
        continue;
      }
      const envVis = {
        source_kind: row.source_kind,
        source_id: row.source_id,
        created_by: row.envelope_created_by,
        status: row.envelope_status,
        retained_org_visible: row.retained_org_visible,
        retained_reader_ids: row.retained_reader_ids,
      };
      if (!canAccessEnvelopeRow(ctx, envVis)) continue;
      if (!(await canAccessMeetingMinutesEnvelopeRow(ctx, envVis))) continue;
      accessibleRows.push(row);
    }

    const periodRows = periodRange
      ? accessibleRows.filter((row) => matchesPortfolioPeriodRange(row, periodRange))
      : accessibleRows;

    const envelopeIds = [...new Set(periodRows.map((r) => r.envelope_id))];
    const signerByEnvelopeId = new Map<string, { name: string | null; email: string | null }>();
    if (envelopeIds.length > 0) {
      const signers = await ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['envelope_id', 'name', 'email', 'routing_order', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', envelopeIds)
        .where('signer_role', '<>', 'cc')
        .orderBy('routing_order', 'asc')
        .orderBy('created_at', 'asc')
        .execute();

      for (const s of signers) {
        const current = signerByEnvelopeId.get(s.envelope_id);
        const trimmedEmail = typeof s.email === 'string' && s.email.trim().length > 0 ? s.email.trim() : null;
        const trimmedName = s.name?.trim() || null;
        if (!current) {
          signerByEnvelopeId.set(s.envelope_id, { name: trimmedName, email: trimmedEmail });
        } else if (!current.email && trimmedEmail) {
          signerByEnvelopeId.set(s.envelope_id, { name: trimmedName, email: trimmedEmail });
        }
      }
    }

    let overdueTotal = new Decimal(0);
    let overdueCount = 0;
    let dueSoonTotal = new Decimal(0);
    let dueSoonCount = 0;
    let pendingTotal = new Decimal(0);
    let pendingCount = 0;
    let paidTotal = new Decimal(0);
    let paidCount = 0;
    let waivedTotal = new Decimal(0);
    let waivedCount = 0;
    const distinctContractIds = new Set<string>();
    const signedContractIds = new Set<string>();

    const allItems: SignInstallmentPortfolioItem[] = periodRows.map((row) => {
      const amount = trimDepositDecimalString(row.amount);
      const dueDate = dateYmdOrNull(row.due_date);
      const status = row.status as 'pending' | 'paid' | 'waived';
      const bucket = classifyInstallmentBucket(status, dueDate, todayYmd, dueSoonCutoffYmd);
      const amt = new Decimal(amount);

      distinctContractIds.add(row.envelope_id);
      if (row.envelope_status === 'completed') {
        signedContractIds.add(row.envelope_id);
      }

      if (bucket === 'overdue') {
        overdueTotal = overdueTotal.plus(amt);
        overdueCount += 1;
      } else if (bucket === 'due_soon') {
        dueSoonTotal = dueSoonTotal.plus(amt);
        dueSoonCount += 1;
      } else if (bucket === 'pending') {
        pendingTotal = pendingTotal.plus(amt);
        pendingCount += 1;
      } else if (bucket === 'paid') {
        paidTotal = paidTotal.plus(amt);
        paidCount += 1;
      } else {
        waivedTotal = waivedTotal.plus(amt);
        waivedCount += 1;
      }

      const signer = signerByEnvelopeId.get(row.envelope_id) ?? null;
      return {
        id: row.id,
        envelopeId: row.envelope_id,
        envelopeTitle: row.envelope_title,
        envelopeStatus: row.envelope_status as SignInstallmentPortfolioItem['envelopeStatus'],
        seq: row.seq,
        label: row.label,
        amount,
        currency: 'VND',
        percent: row.percent !== null ? trimDepositDecimalString(row.percent) : null,
        dueDate,
        dueTrigger: row.due_trigger,
        paymentCode: row.memo_token,
        status,
        bucket,
        paidAt: isoOrNull(row.paid_at),
        paidNote: row.paid_note,
        autoRemindEnabled: Boolean(row.auto_remind_enabled),
        lastRemindedAt: isoOrNull(row.last_reminded_at),
        reminderCount: Number(row.reminder_count ?? 0),
        signerName: signer?.name ?? null,
        signerEmail: signer?.email ?? null,
      };
    });

    const totalContractValue = overdueTotal
      .plus(dueSoonTotal)
      .plus(pendingTotal)
      .plus(paidTotal);

    const bucketFilter = input.bucket && input.bucket !== 'all' ? input.bucket : null;
    const searchNeedle = input.search ? input.search.trim().toLowerCase() : '';

    const filtered = allItems.filter((item) => {
      if (bucketFilter && item.bucket !== bucketFilter) return false;
      if (searchNeedle.length > 0) {
        const hay = [
          item.envelopeTitle,
          item.label,
          item.paymentCode,
          item.signerName ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(searchNeedle)) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const rankDiff = PORTFOLIO_BUCKET_RANK[a.bucket] - PORTFOLIO_BUCKET_RANK[b.bucket];
      if (rankDiff !== 0) return rankDiff;
      if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
        return a.dueDate < b.dueDate ? -1 : 1;
      }
      if (a.dueDate && !b.dueDate) return -1;
      if (!a.dueDate && b.dueDate) return 1;
      if (a.seq !== b.seq) return a.seq - b.seq;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const limit = input.limit ?? SIGN_INSTALLMENT_PORTFOLIO_DEFAULT_LIMIT;
    return {
      items: filtered.slice(0, limit),
      totalMatched: filtered.length,
      summary: {
        overdueTotal: overdueTotal.toFixed(0),
        overdueCount,
        dueSoonTotal: dueSoonTotal.toFixed(0),
        dueSoonCount,
        pendingTotal: pendingTotal.toFixed(0),
        pendingCount,
        paidTotal: paidTotal.toFixed(0),
        paidCount,
        waivedTotal: waivedTotal.toFixed(0),
        waivedCount,
      },
      contractSummary: {
        distinctContracts: distinctContractIds.size,
        signedContracts: signedContractIds.size,
        totalContractValueVnd: totalContractValue.toFixed(0),
      },
      orgName,
      todayYmd,
    };
  },
});

export const signInstallmentQueries: SignQueryList = [
  signInstallmentList,
  signInstallmentPortfolioList,
  signInstallmentExtractSource,
  signInstallmentReminderDraftSource,
];
