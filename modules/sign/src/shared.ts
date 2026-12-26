// SPDX-License-Identifier: AGPL-3.0-only
// Shared validation, coordinate normalization, file lookup, and envelope send helpers for @ludy/mod-sign.
import { sql } from 'kysely';
import { z } from 'zod';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberRole, SignInspectStatus } from '@ludy/db';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  SIGN_QUOTA_SOFT_REACHED_EVENT,
  acquireAdvisoryXactLock,
  advisoryLockKey,
  emitQuotaSoftWarning,
  esignQuotaExceededError,
  kernelManifest,
  vietnamMonthBounds,
  type SoftHardQuota,
} from '@ludy/kernel';
import {
  SIGN_MAX_DETECTED_TAGS,
  SIGN_MAX_PACKET_DOCS,
  SIGN_MAX_PAGES,
  SIGN_NORM_SCALE,
  SIGN_SHARED_KEY_TERMS_MAX,
  SIGN_SHARED_SUMMARY_MAX_CHARS,
  SIGN_UNCONDITIONAL_FIELD_TYPES,
  buildDefaultSignPricingTableSelection,
  evaluateSignPricingTable,
  parseSignPricingTableComputed,
  tableWrite,
  validateSignFieldLogicGraph,
  zSignDetectedTag,
  zSignEnvelopePageDimension,
  zSignFieldCondition,
  zSignFieldFormula,
  zSignFieldOptions,
  zSignFieldOptionsValue,
  zSignFieldValidation,
  zSignPricingTableConfig,
  zSignSharedSummary,
  type SignDetectedTag,
  type SignFieldCondition,
  type SignFieldFormula,
  type SignFieldOptionsValue,
  type SignFieldValidation,
  type SignSharedKeyTerm,
  type SignSharedSummary,
} from '@ludy/kernel-contract';
import {
  DomainError,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import {
  ENVELOPE_DEPOSIT_FREEZE_WRITE,
  freezeEnvelopeDepositSnapshot,
  trimDepositDecimalString,
} from './deposit.ts';
import { appendSigningEvent, canonicalJson, sha256Hex } from './events.ts';
import { signManifest } from './manifest.ts';
import { generateRawSigningToken, hashSigningToken } from './sealing.ts';
import { SIGN_INVITE_MAIL_SOURCE, SIGN_INVITE_MAIL_TEMPLATE, queueSignInviteEmail } from './sign-mail.ts';
import { WEBHOOK_DELIVERY_ENQUEUE_WRITE, enqueueSignWebhookEvent } from './webhooks.ts';

export { ENVELOPE_DEPOSIT_FREEZE_WRITE, WEBHOOK_DELIVERY_ENQUEUE_WRITE };

// oxlint-disable-next-line typescript/no-explicit-any -- collapses union explosion in @ludy/mod-sign .d.ts emit (#4062).
export type SignCommandList = CommandDef<any, any>[];
// oxlint-disable-next-line typescript/no-explicit-any -- collapses union explosion in @ludy/mod-sign .d.ts emit (#4062).
export type SignQueryList = QueryDef<any, any>[];

export const SIGN_WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const SIGN_READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
export const SIGN_MAX_LINK_HOURS = 30 * 24;
export const SIGN_MAX_LINK_TTL_MS = SIGN_MAX_LINK_HOURS * 3_600_000;

export function assertEnvelopeDraftUnlocked(row: {
  status: string;
  approval_status?: string | null | undefined;
}): void {
  if (row.status !== 'draft') {
    throw new DomainError('SIGN_ENVELOPE_NOT_DRAFT', 409, 'Envelope can no longer be edited once sent');
  }
  if (row.approval_status === 'pending' || row.approval_status === 'approved') {
    throw new DomainError(
      'ENVELOPE_APPROVAL_LOCKED',
      409,
      'Draft envelope is locked while internal approval is pending or approved',
    );
  }
}

export async function computeEnvelopeApprovalContentHash(
  trx: CommandContext['trx'] | QueryContext['trx'],
  orgId: string,
  envelopeId: string,
): Promise<string> {
  const env = await trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'title',
      'subject',
      'message',
      'routing_mode',
      'allow_delegation',
      'expires_at',
      'auto_remind_before_expiry',
      'share_summary_with_signers',
      'shared_summary_json',
      'seller_contact_json',
      'source_file_id',
      'source_sha256',
      'parent_envelope_id',
      'relationship_kind',
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', envelopeId)
    .executeTakeFirstOrThrow();

  const documents = await trx
    .selectFrom('ludy_sign.envelope_document')
    .select(['id', 'doc_index', 'title', 'file_id', 'source_sha256', 'packet_role'])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .orderBy('doc_index', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const signers = await trx
    .selectFrom('ludy_sign.signer')
    .select([
      'id',
      'role_key',
      'routing_order',
      'signer_role',
      'role_label',
      'name',
      'email',
      'phone',
      'delivery_mode',
      'require_email_otp',
      'user_id',
    ])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .orderBy('routing_order', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const fields = await trx
    .selectFrom('ludy_sign.field')
    .select([
      'id',
      'document_id',
      'signer_id',
      'field_key',
      'field_type',
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'label',
      'required',
      'font_size_pt',
      'options_json',
      'condition_json',
      'formula_json',
    ])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .orderBy('document_id', 'asc')
    .orderBy('page_number', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const deposit = await trx
    .selectFrom('ludy_sign.envelope_deposit')
    .select([
      'amount_mode',
      'amount',
      'formula_field_key',
      'deposit_percent',
      'currency',
      'memo_token',
      'due_days',
      'deposit_profile_id',
      'note',
    ])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .executeTakeFirst();

  const installments = await trx
    .selectFrom('ludy_sign.envelope_installment')
    .select([
      'id',
      'seq',
      'label',
      'amount',
      'currency',
      'percent',
      'due_date',
      'due_trigger',
      'memo_token',
    ])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .orderBy('seq', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return sha256Hex(
    canonicalJson({
      envelope: {
        title: env.title,
        subject: env.subject,
        message: env.message,
        routing_mode: env.routing_mode,
        allow_delegation: Boolean(env.allow_delegation),
        expires_at: env.expires_at ? new Date(env.expires_at).toISOString() : null,
        auto_remind_before_expiry: Boolean(env.auto_remind_before_expiry),
        share_summary_with_signers: Boolean(env.share_summary_with_signers),
        shared_summary_json: env.shared_summary_json,
        ...(env.seller_contact_json !== null && env.seller_contact_json !== undefined
          ? { seller_contact_json: env.seller_contact_json }
          : {}),
        source_file_id: env.source_file_id,
        source_sha256: env.source_sha256,
        parent_envelope_id: env.parent_envelope_id,
        relationship_kind: env.relationship_kind,
      },
      documents: documents.map((d) => ({
        id: d.id,
        doc_index: d.doc_index,
        title: d.title,
        file_id: d.file_id,
        source_sha256: d.source_sha256,
        ...(d.packet_role !== 'contract' ? { packet_role: d.packet_role } : {}),
      })),
      signers: signers.map((s) => ({
        id: s.id,
        role_key: s.role_key,
        routing_order: s.routing_order,
        signer_role: s.signer_role,
        role_label: s.role_label,
        name: s.name,
        email: s.email,
        phone: s.phone,
        delivery_mode: s.delivery_mode,
        require_email_otp: Boolean(s.require_email_otp),
        user_id: s.user_id,
      })),
      fields: fields.map((f) => ({
        id: f.id,
        document_id: f.document_id,
        signer_id: f.signer_id,
        field_key: f.field_key,
        field_type: f.field_type,
        page_number: f.page_number,
        x_norm: Number(f.x_norm),
        y_norm: Number(f.y_norm),
        w_norm: Number(f.w_norm),
        h_norm: Number(f.h_norm),
        label: f.label,
        required: Boolean(f.required),
        font_size_pt: f.font_size_pt,
        options_json: f.options_json,
        condition_json: f.condition_json,
        formula_json: f.formula_json,
      })),
      deposit: deposit
        ? {
            amount_mode: deposit.amount_mode,
            amount: deposit.amount,
            formula_field_key: deposit.formula_field_key,
            deposit_percent: deposit.deposit_percent,
            currency: deposit.currency,
            memo_token: deposit.memo_token,
            due_days: deposit.due_days,
            deposit_profile_id: deposit.deposit_profile_id,
            note: deposit.note,
          }
        : null,
      installments: installments.map((inst) => ({
        id: inst.id,
        seq: inst.seq,
        label: inst.label,
        amount: inst.amount,
        currency: inst.currency,
        percent: inst.percent,
        due_date: inst.due_date ? String(inst.due_date) : null,
        due_trigger: inst.due_trigger,
        memo_token: inst.memo_token,
      })),
    }),
  );
}

type DecimalInstance = InstanceType<typeof Decimal>;

function parsePositiveVndDecimal(raw: string | null | undefined): DecimalInstance | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.lte(0)) return null;
    return dec;
  } catch {
    return null;
  }
}

function extractVndPricingTableValue(valueText: string | null, rawOptions: unknown): DecimalInstance | null {
  const parsedOptions = parseFieldOptions(rawOptions);
  const cfg = zSignPricingTableConfig.safeParse(parsedOptions);
  const cfgCurrency = cfg.success ? cfg.data.currency : 'VND';
  if (cfgCurrency !== 'VND') return null;
  const computed = parseSignPricingTableComputed(valueText);
  if (computed) {
    return parsePositiveVndDecimal(computed.grandTotal);
  }
  if (!cfg.success || cfg.data.packages.length === 0) return null;
  const fallbackSelection = buildDefaultSignPricingTableSelection(cfg.data, { fallbackToFirstPackage: true });
  if (!fallbackSelection) return null;
  const evaluated = evaluateSignPricingTable(cfg.data, fallbackSelection, Decimal);
  if (!evaluated.ok) return null;
  return parsePositiveVndDecimal(evaluated.result.grandTotal);
}

/**
 * Deterministically computes the envelope's VND monetary value using Decimal arithmetic
 * across installments (sum), obligation contract_value, pricing_table grand total, and deposit amount.
 * Taking the maximum VND candidate prevents bypassing org approval thresholds via any monetary rail.
 */
export async function computeEnvelopeContractValueVnd(
  trx: CommandContext['trx'] | QueryContext['trx'],
  orgId: string,
  envelopeId: string,
): Promise<string | null> {
  const [installmentRows, obligationRow, depositRow, pricingFieldRows] = await Promise.all([
    trx
      .selectFrom('ludy_sign.envelope_installment')
      .select(['amount', 'currency'])
      .where('org_id', '=', orgId)
      .where('envelope_id', '=', envelopeId)
      .execute(),
    trx
      .selectFrom('ludy_sign.envelope_obligation')
      .select(['contract_value', 'currency'])
      .where('org_id', '=', orgId)
      .where('envelope_id', '=', envelopeId)
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_sign.envelope_deposit')
      .select(['amount', 'currency'])
      .where('org_id', '=', orgId)
      .where('envelope_id', '=', envelopeId)
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_sign.field')
      .select(['value_text', 'options_json'])
      .where('org_id', '=', orgId)
      .where('envelope_id', '=', envelopeId)
      .where('field_type', '=', 'pricing_table')
      .execute(),
  ]);

  let maxDec: DecimalInstance | null = null;
  const consider = (candidate: DecimalInstance | null) => {
    if (!candidate || candidate.lte(0)) return;
    if (!maxDec || candidate.gt(maxDec)) {
      maxDec = candidate;
    }
  };

  let installmentSum = new Decimal(0);
  for (const inst of installmentRows) {
    if ((inst.currency || 'VND').toUpperCase() !== 'VND') continue;
    const dec = parsePositiveVndDecimal(inst.amount);
    if (dec) {
      installmentSum = installmentSum.plus(dec);
    }
  }
  if (installmentSum.gt(0)) {
    consider(installmentSum);
  }

  if (obligationRow && (obligationRow.currency || 'VND').toUpperCase() === 'VND') {
    consider(parsePositiveVndDecimal(obligationRow.contract_value));
  }

  if (depositRow && (depositRow.currency || 'VND').toUpperCase() === 'VND') {
    consider(parsePositiveVndDecimal(depositRow.amount));
  }

  for (const pf of pricingFieldRows) {
    consider(extractVndPricingTableValue(pf.value_text, pf.options_json));
  }

  return maxDec ? trimDepositDecimalString((maxDec as DecimalInstance).toFixed()) : null;
}

export interface EnvelopeApprovalThresholdEvaluation {
  thresholdRequired: boolean;
  thresholdVnd: string | null;
  contractValueVnd: string | null;
  ownerAdminApproved: boolean;
}

export async function evaluateEnvelopeApprovalThreshold(
  trx: CommandContext['trx'] | QueryContext['trx'],
  orgId: string,
  env: {
    id: string;
    approval_status: string;
    approval_round: number;
    approval_content_hash: string | null;
  },
  precomputedLiveHash?: string,
): Promise<EnvelopeApprovalThresholdEvaluation> {
  const [settingsRow, contractValueVnd] = await Promise.all([
    trx
      .selectFrom('ludy_sign.reminder_settings')
      .select(['approval_threshold_enabled', 'approval_threshold_vnd'])
      .where('org_id', '=', orgId)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .executeTakeFirst(),
    computeEnvelopeContractValueVnd(trx, orgId, env.id),
  ]);

  const thresholdDec =
    settingsRow?.approval_threshold_vnd != null
      ? parsePositiveVndDecimal(settingsRow.approval_threshold_vnd)
      : null;
  const thresholdVnd = thresholdDec ? trimDepositDecimalString(thresholdDec.toFixed()) : null;
  const thresholdRequired = Boolean(
    settingsRow?.approval_threshold_enabled &&
      thresholdDec !== null &&
      contractValueVnd !== null &&
      new Decimal(contractValueVnd).gte(thresholdDec),
  );

  let ownerAdminApproved = false;
  if (
    env.approval_status === 'approved' &&
    env.approval_round > 0 &&
    env.approval_content_hash !== null
  ) {
    const liveHash =
      precomputedLiveHash ?? (await computeEnvelopeApprovalContentHash(trx, orgId, env.id));
    if (liveHash === env.approval_content_hash) {
      const approvedSteps = await trx
        .selectFrom('ludy_sign.envelope_approval_step')
        .select(['decided_by', 'approver_user_id'])
        .where('org_id', '=', orgId)
        .where('envelope_id', '=', env.id)
        .where('round', '=', env.approval_round)
        .where('status', '=', 'approved')
        .execute();
      const approverIds = Array.from(
        new Set(
          approvedSteps
            .map((s) => s.decided_by ?? s.approver_user_id)
            .filter((id): id is string => Boolean(id)),
        ),
      );
      if (approverIds.length > 0) {
        const ownerAdminMember = await trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id'])
          .where('org_id', '=', orgId)
          .where('user_id', 'in', approverIds)
          .where('role', 'in', ['owner', 'admin'])
          .limit(1)
          .executeTakeFirst();
        ownerAdminApproved = Boolean(ownerAdminMember);
      }
    }
  }

  return {
    thresholdRequired,
    thresholdVnd,
    contractValueVnd,
    ownerAdminApproved,
  };
}

export function assertValidEnvelopeExpiry(expiresAt: Date | null, now: Date): void {
  if (expiresAt === null) return;
  const nowMs = now.getTime();
  const expMs = expiresAt.getTime();
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    throw new DomainError('SIGN_INVALID_EXPIRY', 422, 'expiresAt must be in the future');
  }
  if (expMs > nowMs + SIGN_MAX_LINK_TTL_MS) {
    throw new DomainError('SIGN_INVALID_EXPIRY', 422, 'expiresAt cannot exceed 30 days (720 hours)');
  }
}

export interface PrimaryEnvelopeDocMeta {
  fileId: string;
  sourceSha256: string;
  inspectStatus: SignInspectStatus;
  pageCount: number | null;
}

/**
 * Resolves live Doc 1 metadata (doc_index = 1) for an envelope packet,
 * falling back to top-level envelope columns if envelope_document rows are absent.
 */
export async function resolvePrimaryEnvelopeDocMeta(
  trx: CommandContext['trx'],
  orgId: string,
  env: {
    id: string;
    source_file_id?: string | null;
    source_sha256?: string | null;
    inspect_status?: SignInspectStatus | null;
    page_count?: number | null;
  },
): Promise<PrimaryEnvelopeDocMeta> {
  const doc1 = await trx
    .selectFrom('ludy_sign.envelope_document')
    .select(['file_id', 'source_sha256', 'inspect_status', 'page_count'])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', env.id)
    .orderBy('doc_index', 'asc')
    .orderBy('id', 'asc')
    .executeTakeFirst();
  if (doc1) {
    return {
      fileId: doc1.file_id,
      sourceSha256: doc1.source_sha256,
      inspectStatus: doc1.inspect_status,
      pageCount: doc1.page_count,
    };
  }
  return {
    fileId: env.source_file_id ?? '',
    sourceSha256: env.source_sha256 ?? '',
    inspectStatus: env.inspect_status ?? 'pending',
    pageCount: env.page_count ?? null,
  };
}

/**
 * Batch-resolves active Doc 1 metadata across a set of envelope IDs in one indexed query.
 */
export async function resolvePrimaryEnvelopeDocMap(
  trx: CommandContext['trx'],
  orgId: string,
  envelopeIds: readonly string[],
): Promise<Map<string, PrimaryEnvelopeDocMeta>> {
  const result = new Map<string, PrimaryEnvelopeDocMeta>();
  if (envelopeIds.length === 0) return result;
  const rows = await trx
    .selectFrom('ludy_sign.envelope_document')
    .select(['envelope_id', 'file_id', 'source_sha256', 'inspect_status', 'page_count'])
    .where('org_id', '=', orgId)
    .where('envelope_id', 'in', envelopeIds)
    .orderBy('doc_index', 'asc')
    .orderBy('id', 'asc')
    .execute();
  for (const row of rows) {
    if (!result.has(row.envelope_id)) {
      result.set(row.envelope_id, {
        fileId: row.file_id,
        sourceSha256: row.source_sha256,
        inspectStatus: row.inspect_status,
        pageCount: row.page_count,
      });
    }
  }
  return result;
}

export interface IssuedSigningLink {
  signerId: string;
  tokenId: string;
  token: string;
  expiresAt: string;
}

export const ENVELOPE_VERSION_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope', ['version', 'updated_at']);

export const SIGNING_EVENT_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'signing_event', [
  'org_id',
  'envelope_id',
  'signer_id',
  'host_user_id',
  'seq',
  'event_type',
  'actor_type',
  'actor_id',
  'actor_label',
  'document_sha256',
  'prev_event_hash',
  'event_hash',
  'payload_json',
  'ip_hash',
  'user_agent',
  'occurred_at',
]);

export const SIGNING_TOKEN_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'signing_token', [
  'org_id',
  'envelope_id',
  'signer_id',
  'token_sha256',
  'expires_at',
  'revoked_at',
  'revoked_by',
  'in_person_host_user_id',
  'created_by',
  'created_at',
]);

export const SIGNING_OTP_INVALIDATE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'signing_otp', ['invalidated_at']);

export const MAIL_MESSAGE_WRITE = tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
  'org_id',
  'stream',
  'source',
  'source_id',
  'template_key',
  'to_address',
  'to_hash',
  'subject',
  'payload',
  'message_id_header',
  'status',
  'error_code',
  'created_by',
]);

export function userIdOf(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'User context required');
  return ctx.actor.userId;
}

export function assertSystemCommand(ctx: CommandContext): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'System actor context required');
  }
}

export function assertUserQuery(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'User context required');
}

export function assertSystemQuery(ctx: QueryContext): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'System actor context required');
  }
}

export function actorLabelOfCtx(ctx: CommandContext): string {
  if (ctx.actor.type === 'user') return `user:${ctx.actor.userId}`;
  if (ctx.actor.type === 'system') return 'system';
  return `${ctx.actor.type}:${ctx.actor.agentId}`;
}

export function toSignMicroNorm(value: number): number {
  return Math.round(value * SIGN_NORM_SCALE);
}

export function formatSignMicroNorm(micro: number): string {
  return (micro / SIGN_NORM_SCALE).toFixed(6);
}

export function normalizeNormalizedFieldBoxes<
  T extends { xNorm: number; yNorm: number; wNorm: number; hNorm: number; pageNumber: number },
>(fields: readonly T[], pageCount: number | null): Array<T & { xStr: string; yStr: string; wStr: string; hStr: string }> {
  return fields.map((f) => {
    const x = toSignMicroNorm(f.xNorm);
    const y = toSignMicroNorm(f.yNorm);
    const w = toSignMicroNorm(f.wNorm);
    const h = toSignMicroNorm(f.hNorm);
    if (x < 0 || x >= SIGN_NORM_SCALE || y < 0 || y >= SIGN_NORM_SCALE) {
      throw new DomainError('SIGN_INVALID_FIELD', 422, 'Field normalized coordinates must stay in [0, 1)');
    }
    if (w < 1 || w > SIGN_NORM_SCALE || h < 1 || h > SIGN_NORM_SCALE) {
      throw new DomainError('SIGN_INVALID_FIELD', 422, 'Field normalized dimensions must stay in (0, 1]');
    }
    if (x + w > SIGN_NORM_SCALE || y + h > SIGN_NORM_SCALE) {
      throw new DomainError('SIGN_FIELD_OUT_OF_BOUNDS', 422, 'Normalized field exceeds page bounds [0, 1]');
    }
    if (pageCount !== null && f.pageNumber > pageCount) {
      throw new DomainError(
        'SIGN_FIELD_OUT_OF_BOUNDS',
        422,
        `Field pageNumber ${f.pageNumber} exceeds document page count ${pageCount}`,
      );
    }
    return {
      ...f,
      xStr: formatSignMicroNorm(x),
      yStr: formatSignMicroNorm(y),
      wStr: formatSignMicroNorm(w),
      hStr: formatSignMicroNorm(h),
    };
  });
}

export interface SignSourceFileRow {
  id: string;
  storage_key: string;
  generation: string;
  sha256: string;
  sizeBytes: number;
  filename: string;
}

// The title the envelope guard accepts for a minutes envelope that was erased (its meeting was deleted, or an erasure voided it): ludy_sign.envelope_guard knows only this value for the erased state.
export const ERASED_MINUTES_TITLE = '[Erased meeting minutes]';

// An envelope is an erased minutes envelope only with that title AND an unsigned end state (voided, expired or declined, never sealed): the title alone is not enough, a member can set it on a draft (#6129).
export function assertEnvelopeTakesAiRead(
  env: { source_kind: string | null; title: string | null; status: string; sealed_file_id?: string | null },
  voidedMessage: string,
): void {
  if (isErasedMinutesEnvelope(env)) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
  if (env.status === 'voided') throw new DomainError('SIGN_ENVELOPE_NOT_ACTIVE', 409, voidedMessage);
}

export function isErasedMinutesEnvelope(env: { source_kind: string | null; title: string | null; status: string; sealed_file_id?: string | null }): boolean {
  return (
    env.source_kind === 'meeting_minutes' &&
    env.title === ERASED_MINUTES_TITLE &&
    (env.status === 'voided' || env.status === 'expired' || env.status === 'declined') &&
    (env.sealed_file_id ?? null) === null
  );
}

// Whether a file belongs only to minutes envelopes that were erased (#6129): the erase cannot remove their files yet, so such a file is refused wherever a file is taken for a new use. A file that a live
// envelope (or a document of one) or a template (or a document of one) still uses is not refused. Runs as the caller: a member's row security may hide the erased envelope, so for a member the definer ludy_sign.can_read_sign_file decides (it
// refuses the same files); for the system actor, which sees every row, this check is the one that applies.
export async function signFileOfErasedMinutesOnly(ctx: CommandContext, fileId: string): Promise<boolean> {
  const { rows } = await sql<{ blocked: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_sign.envelope x
        WHERE x.org_id = ${ctx.orgId}::uuid AND x.source_kind = 'meeting_minutes' AND x.title = ${ERASED_MINUTES_TITLE}
          AND x.status IN ('voided', 'expired', 'declined') AND x.sealed_file_id IS NULL
          AND (x.source_file_id = ${fileId}::uuid OR x.sealed_file_id = ${fileId}::uuid OR x.certificate_file_id = ${fileId}::uuid)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.envelope l
        WHERE l.org_id = ${ctx.orgId}::uuid AND NOT (l.source_kind = 'meeting_minutes' AND l.title = ${ERASED_MINUTES_TITLE} AND l.status IN ('voided', 'expired', 'declined') AND l.sealed_file_id IS NULL)
          AND (l.source_file_id = ${fileId}::uuid OR l.sealed_file_id = ${fileId}::uuid OR l.certificate_file_id = ${fileId}::uuid)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.envelope_document ld
        JOIN ludy_sign.envelope le ON le.org_id = ld.org_id AND le.id = ld.envelope_id
        WHERE ld.org_id = ${ctx.orgId}::uuid AND ld.file_id = ${fileId}::uuid
          AND NOT (le.source_kind = 'meeting_minutes' AND le.title = ${ERASED_MINUTES_TITLE} AND le.status IN ('voided', 'expired', 'declined') AND le.sealed_file_id IS NULL)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template tp
        WHERE tp.org_id = ${ctx.orgId}::uuid AND (tp.source_file_id = ${fileId}::uuid OR tp.source_docx_file_id = ${fileId}::uuid)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template_document td
        WHERE td.org_id = ${ctx.orgId}::uuid AND (td.file_id = ${fileId}::uuid OR td.source_docx_file_id = ${fileId}::uuid)
      )
    ) AS blocked
  `.execute(ctx.trx);
  return rows[0]?.blocked === true;
}

export async function requireSignSourceFile(ctx: CommandContext, sourceFileId: string): Promise<SignSourceFileRow> {
  const file = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select(['id', 'source', 'content_type', 'storage_key', 'generation', 'sha256', 'size_bytes', 'filename'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', sourceFileId)
    .executeTakeFirst();
  if (!file) throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Source file not found');
  if (await signFileOfErasedMinutesOnly(ctx, file.id)) throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Source file not found');
  if (
    (file.source === 'sign_document' ||
      file.source === 'sign_sealed' ||
      file.source === 'sign_certificate' ||
      file.source === 'sign_attachment') &&
    ctx.actor.type !== 'system'
  ) {
    const { rows } = await sql<{ allowed: boolean }>`
      SELECT ludy_sign.can_read_sign_file(${file.id}::uuid) AS allowed
    `.execute(ctx.trx);
    if (!rows[0]?.allowed) {
      throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Source file not found');
    }
  }
  if (file.source !== 'sign_document') {
    throw new DomainError('SIGN_INVALID_SOURCE_FILE', 422, 'Source file must have source sign_document');
  }
  if (file.content_type !== 'application/pdf') {
    throw new DomainError('SIGN_INVALID_FILE_TYPE', 422, 'Source file must be application/pdf');
  }
  if (!file.generation) {
    throw new DomainError('SIGN_INVALID_SOURCE_FILE', 422, 'Source file is missing storage generation');
  }
  const sizeBytes = Number(file.size_bytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 1 || sizeBytes > EXTRACT_LIMITS.maxFileBytes) {
    throw new DomainError('SIGN_PACKET_SIZE_LIMIT', 422, 'Source file exceeds 25 MiB limit');
  }
  return {
    id: file.id,
    storage_key: file.storage_key,
    generation: file.generation,
    sha256: file.sha256,
    sizeBytes,
    filename: file.filename,
  };
}

export function assertDraftEnvelopeStatus(status: string): void {
  if (status !== 'draft') {
    throw new DomainError('SIGN_ENVELOPE_NOT_DRAFT', 409, 'Envelope can no longer be edited once sent');
  }
}

export async function assertSignSourceFileConfidentiality(
  ctx: CommandContext,
  params: {
    fileId: string;
    storageKey?: string;
    sourceKind: string;
    sourceId: string | null;
    envelopeCreatedAt: Date | string;
    allowTemplate: boolean;
  },
): Promise<void> {
  if (params.sourceKind === 'hr_contract' || params.sourceKind === 'meeting_minutes') {
    const { rows: attachCheck } = await sql<{ allowed: boolean }>`
      SELECT ludy_sign.can_attach_confidential_source_file(
        ${ctx.orgId}::uuid,
        ${params.fileId}::uuid,
        ${params.sourceKind},
        ${params.sourceId}::uuid,
        ${params.envelopeCreatedAt}::timestamptz,
        ${params.allowTemplate}::boolean
      ) AS allowed
    `.execute(ctx.trx);
    if (!attachCheck[0]?.allowed) {
      throw new DomainError(
        'SIGN_FORBIDDEN',
        403,
        'Existing template or non-matching envelope source files cannot be reused on confidential envelopes',
      );
    }
    return;
  }

  const storageKey = params.storageKey ?? null;
  const { rows: confidentialRefs } = await sql<{ restricted: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_sign.envelope e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.source_kind IN ('hr_contract', 'meeting_minutes')
        AND (
          (
            (
              e.source_file_id = ${params.fileId}::uuid
              OR (${storageKey}::text IS NOT NULL AND e.source_storage_key = ${storageKey}::text)
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template t
              WHERE t.org_id = e.org_id
                AND t.status <> 'archived'
                AND t.source_file_id = e.source_file_id
                AND t.source_storage_key = e.source_storage_key
                AND t.created_at <= e.created_at
            )
          )
          OR EXISTS (
            SELECT 1 FROM ludy_sign.envelope_document ed
            WHERE ed.org_id = e.org_id
              AND ed.envelope_id = e.id
              AND (
                ed.file_id = ${params.fileId}::uuid
                OR (${storageKey}::text IS NOT NULL AND ed.storage_key = ${storageKey}::text)
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_sign.template t
                WHERE t.org_id = e.org_id
                  AND t.status <> 'archived'
                  AND t.source_file_id = ed.file_id
                  AND t.source_storage_key = ed.storage_key
                  AND t.created_at <= e.created_at
              )
          )
        )
    ) AS restricted
  `.execute(ctx.trx);
  if (confidentialRefs[0]?.restricted) {
    throw new DomainError(
      'SIGN_FORBIDDEN',
      403,
      'Confidential HR contract or meeting minutes source files cannot be reused on non-confidential envelopes',
    );
  }
}

export const zSignInspectPageDimensions = z
  .array(
    z.strictObject({
      page: z.number().int().min(1).max(SIGN_MAX_PAGES),
      widthPt: z.number().positive(),
      heightPt: z.number().positive(),
      rotation: z.number().int().default(0),
    }),
  )
  .min(1)
  .max(SIGN_MAX_PAGES);

export function parsePageDimensions(raw: unknown): Array<{ page: number; widthPt: number; heightPt: number; rotation: number }> | null {
  const schema = z.array(zSignEnvelopePageDimension).min(1).max(SIGN_MAX_PAGES);
  if (Array.isArray(raw)) {
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }
  if (typeof raw === 'string') {
    try {
      const json = JSON.parse(raw) as unknown;
      const parsed = schema.safeParse(json);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
  return null;
}

export const zSignInspectDetectedTags = z.array(zSignDetectedTag).max(SIGN_MAX_DETECTED_TAGS).default([]);

export function parseDetectedTags(raw: unknown, pageCount?: number | null): SignDetectedTag[] {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(candidate) || candidate.length === 0) return [];
  const out: SignDetectedTag[] = [];
  for (const entry of candidate) {
    if (out.length >= SIGN_MAX_DETECTED_TAGS) break;
    const parsed = zSignDetectedTag.safeParse(entry);
    if (!parsed.success) continue;
    if (typeof pageCount === 'number' && parsed.data.pageNumber > pageCount) continue;
    out.push(parsed.data);
  }
  return out;
}

const SHARED_SUMMARY_CONTROL_RE = /\p{Cf}+/gu;

function cleanSummaryText(raw: string, max: number, singleLine: boolean): string {
  const base = raw
    .replace(SHARED_SUMMARY_CONTROL_RE, '')
    .replace(/(?![\t\n\r])\p{Cc}/gu, ' ')
    .replace(/[\u2013\u2014]/g, '-');
  const collapsed = singleLine ? base.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ') : base;
  const trimmed = collapsed.trim();
  if (trimmed.length <= max) return trimmed;
  return Array.from(trimmed).slice(0, max).join('').trimEnd();
}

export function sanitizeSharedSummaryForWrite(
  raw: SignSharedSummary | null | undefined,
  pageCount: number | null,
): SignSharedSummary | null {
  if (!raw) return null;
  const summaryTextRaw = typeof raw.summaryText === 'string' ? cleanSummaryText(raw.summaryText, SIGN_SHARED_SUMMARY_MAX_CHARS, false) : '';
  const summaryText = summaryTextRaw.length > 0 ? summaryTextRaw : null;

  const keyTerms: SignSharedKeyTerm[] = [];
  for (const item of raw.keyTerms.slice(0, SIGN_SHARED_KEY_TERMS_MAX)) {
    const label = cleanSummaryText(item.label, 160, true);
    const value = cleanSummaryText(item.value, 600, true);
    if (!label || !value) continue;
    const pageNumber = item.pageNumber ?? null;
    if (pageNumber !== null) {
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > SIGN_MAX_PAGES) {
        throw new DomainError('SIGN_FIELD_OUT_OF_BOUNDS', 422, 'Summary key term pageNumber must stay in 1..200');
      }
      if (pageCount !== null && pageNumber > pageCount) {
        throw new DomainError(
          'SIGN_FIELD_OUT_OF_BOUNDS',
          422,
          `Summary key term pageNumber ${pageNumber} exceeds document page count ${pageCount}`,
        );
      }
    }
    const quoteRaw = typeof item.quoteExcerpt === 'string' ? cleanSummaryText(item.quoteExcerpt, 1000, false) : '';
    keyTerms.push({
      label,
      value,
      pageNumber,
      quoteExcerpt: quoteRaw.length > 0 ? quoteRaw : null,
    });
  }

  if (summaryText === null && keyTerms.length === 0) {
    return null;
  }
  return { summaryText, keyTerms };
}

export function parseSharedSummary(raw: unknown, pageCount?: number | null): SignSharedSummary | null {
  if (raw === null || raw === undefined) return null;
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = zSignSharedSummary.safeParse(candidate);
  if (!parsed.success) return null;
  const summaryTextRaw = parsed.data.summaryText
    ? cleanSummaryText(parsed.data.summaryText, SIGN_SHARED_SUMMARY_MAX_CHARS, false)
    : '';
  const summaryText = summaryTextRaw.length > 0 ? summaryTextRaw : null;
  const keyTerms: SignSharedKeyTerm[] = [];
  for (const item of parsed.data.keyTerms.slice(0, SIGN_SHARED_KEY_TERMS_MAX)) {
    const label = cleanSummaryText(item.label, 160, true);
    const value = cleanSummaryText(item.value, 600, true);
    if (!label || !value) continue;
    let pageNumber = item.pageNumber ?? null;
    if (pageNumber !== null && typeof pageCount === 'number' && pageCount >= 1 && pageNumber > pageCount) {
      pageNumber = null;
    }
    const quoteRaw = item.quoteExcerpt ? cleanSummaryText(item.quoteExcerpt, 1000, false) : '';
    keyTerms.push({
      label,
      value,
      pageNumber,
      quoteExcerpt: quoteRaw.length > 0 ? quoteRaw : null,
    });
  }
  if (summaryText === null && keyTerms.length === 0) return null;
  return { summaryText, keyTerms };
}

export function parseFieldOptions(raw: unknown): SignFieldOptionsValue | null {
  let candidate: unknown = raw;
  if (candidate === null || candidate === undefined) return null;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = zSignFieldOptionsValue.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function serializeFieldOptionsForType(
  fieldType: string,
  options: SignFieldOptionsValue | readonly string[] | null | undefined,
): string | null {
  const isChoice = fieldType === 'dropdown' || fieldType === 'radio';
  if (fieldType === 'pricing_table') {
    const parsed = zSignPricingTableConfig.safeParse(options);
    if (!parsed.success) {
      throw new DomainError(
        'SIGN_INVALID_FIELD',
        422,
        parsed.error.issues[0]?.message ?? 'Pricing table fields require a valid pricing table configuration',
      );
    }
    return JSON.stringify(parsed.data);
  }
  if (!isChoice) {
    if (options !== undefined && options !== null) {
      throw new DomainError(
        'SIGN_INVALID_FIELD',
        422,
        'Field options are only supported on dropdown, radio, and pricing_table fields',
      );
    }
    return null;
  }
  const parsed = zSignFieldOptions.safeParse(options);
  if (!parsed.success) {
    throw new DomainError(
      'SIGN_INVALID_FIELD',
      422,
      parsed.error.issues[0]?.message ?? 'Dropdown and radio fields require between 1 and 50 unique options',
    );
  }
  return JSON.stringify(parsed.data);
}

export function parseFieldCondition(raw: unknown): SignFieldCondition | null {
  let candidate: unknown = raw;
  if (candidate === null || candidate === undefined) return null;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = zSignFieldCondition.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function parseFieldFormula(raw: unknown): SignFieldFormula | null {
  let candidate: unknown = raw;
  if (candidate === null || candidate === undefined) return null;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = zSignFieldFormula.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function serializeFieldCondition(
  fieldType: string,
  condition: SignFieldCondition | null | undefined,
): string | null {
  if (condition === undefined || condition === null) return null;
  if (SIGN_UNCONDITIONAL_FIELD_TYPES.has(fieldType)) {
    throw new DomainError(
      'SIGN_INVALID_FIELD',
      422,
      'Conditional visibility is not permitted on signature, stamp, or initials fields',
    );
  }
  const parsed = zSignFieldCondition.safeParse(condition);
  if (!parsed.success) {
    throw new DomainError('SIGN_INVALID_FIELD', 422, parsed.error.issues[0]?.message ?? 'Invalid field condition');
  }
  return JSON.stringify(parsed.data);
}

export function serializeFieldFormula(
  fieldType: string,
  formula: SignFieldFormula | null | undefined,
): string | null {
  if (fieldType !== 'formula') {
    if (formula !== undefined && formula !== null) {
      throw new DomainError('SIGN_INVALID_FIELD', 422, 'Formula definitions are only allowed on formula fields');
    }
    return null;
  }
  const parsed = zSignFieldFormula.safeParse(formula);
  if (!parsed.success) {
    throw new DomainError('SIGN_INVALID_FIELD', 422, parsed.error.issues[0]?.message ?? 'Invalid field formula');
  }
  return JSON.stringify(parsed.data);
}

export function parseFieldValidation(raw: unknown): SignFieldValidation | null {
  let candidate: unknown = raw;
  if (candidate === null || candidate === undefined) return null;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  const parsed = zSignFieldValidation.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function serializeFieldValidation(
  fieldType: string,
  validation: SignFieldValidation | null | undefined,
): string | null {
  if (validation === undefined || validation === null) return null;
  if (fieldType !== 'text') {
    throw new DomainError('SIGN_INVALID_FIELD', 422, 'Text validation is only allowed on text fields');
  }
  const parsed = zSignFieldValidation.safeParse(validation);
  if (!parsed.success) {
    throw new DomainError('SIGN_INVALID_FIELD', 422, parsed.error.issues[0]?.message ?? 'Invalid text field validation');
  }
  const cleanedHint = parsed.data.hint ? parsed.data.hint.trim() : null;
  const normalized: SignFieldValidation = {
    preset: parsed.data.preset,
    ...(parsed.data.minLength !== undefined && parsed.data.minLength !== null ? { minLength: parsed.data.minLength } : {}),
    ...(parsed.data.maxLength !== undefined && parsed.data.maxLength !== null ? { maxLength: parsed.data.maxLength } : {}),
    ...(cleanedHint ? { hint: cleanedHint } : {}),
  };
  return JSON.stringify(normalized);
}

// An envelope of a quote puts it before the customer as a send does, so a draft discounted above the org's threshold waits for an owner's or an admin's approval here too (#11936). The CRM
// answers where the draft stands (null: nothing to hold). `userId` is the member the envelope goes out for: a scheduled send runs as the system, with the role that member has now. Answers the discount facts the send's audit keeps.
export async function assertQuoteDiscountApproved(ctx: CommandContext, quoteId: string, userId: string): Promise<Record<string, string | boolean>> {
  const discount = await ctx.query<{ percent: string; thresholdPercent: string; state: string } | null>('crm.quote.discount_check', { quoteId });
  if (discount.status !== 'ok' || !discount.value) return {};
  const facts = { discountPercent: discount.value.percent, discountThresholdPercent: discount.value.thresholdPercent, discountApproved: discount.value.state === 'approved' };
  if (facts.discountApproved) return facts;
  const role =
    ctx.actor.type === 'user'
      ? ctx.role
      : (await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst())?.role;
  if (role === 'owner' || role === 'admin') return facts;
  throw new DomainError('QUOTE_DISCOUNT_APPROVAL_REQUIRED', 403, 'Giảm giá của báo giá vượt ngưỡng; cần chủ sở hữu hoặc quản trị viên duyệt trước khi gửi');
}

export async function sendDraftEnvelope(
  ctx: CommandContext,
  input: {
    envelope: {
      id: string;
      title: string;
      subject: string | null;
      source_kind?: string | undefined;
      source_id?: string | null | undefined;
      created_by?: string | null | undefined;
      routing_mode: string;
      inspect_status: string;
      page_count: number | null;
      expires_at: Date | string | null;
      source_sha256: string;
      version: number;
    };
    signers: ReadonlyArray<{
      id: string;
      routing_order: number;
      signer_role: string;
      role_label: string;
      email: string | null;
      delivery_mode: string;
      user_id?: string | null;
      created_at: Date | string;
    }>;
    fields: ReadonlyArray<{
      id: string;
      document_id?: string | null;
      signer_id: string;
      field_key?: string | null;
      field_type: string;
      page_number: number;
      condition_json?: unknown;
      formula_json?: unknown;
    }>;
    userId: string;
    actorType?: 'user' | 'system';
    actorId?: string | null;
    skipLinkTokenMint?: boolean;
    extraEventPayload?: Record<string, unknown>;
    esignQuota?: SoftHardQuota | null | undefined;
  },
): Promise<{
  envelopeId: string;
  status: 'sent';
  version: number;
  links: IssuedSigningLink[];
}> {
  const { envelope: row, signers, fields, userId } = input;
  let discountFacts: Record<string, string | boolean> = {};
  if (row.source_kind === 'crm_quote') {
    const sourceId =
      row.source_id !== undefined
        ? row.source_id
        : (
            await ctx.trx
              .selectFrom('ludy_sign.envelope')
              .select('source_id')
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', row.id)
              .executeTakeFirst()
          )?.source_id ?? null;
    if (sourceId) discountFacts = await assertQuoteDiscountApproved(ctx, sourceId, userId);
  }
  if (row.inspect_status !== 'passed' || row.page_count === null) {
    throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'Document must pass PDF inspection before sending');
  }
  if (row.expires_at !== null && new Date(row.expires_at).getTime() <= ctx.now.getTime()) {
    throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope expiry timestamp is already in the past');
  }

  const docRows = await ctx.trx
    .selectFrom('ludy_sign.envelope_document as ed')
    .innerJoin('ludy_kernel.file as f', (join) =>
      join.onRef('f.org_id', '=', 'ed.org_id').onRef('f.id', '=', 'ed.file_id'),
    )
    .select([
      'ed.id',
      'ed.doc_index',
      'ed.inspect_status',
      'ed.page_count',
      'ed.packet_role',
      'f.size_bytes',
    ])
    .where('ed.org_id', '=', ctx.orgId)
    .where('ed.envelope_id', '=', row.id)
    .orderBy('ed.doc_index', 'asc')
    .orderBy('ed.id', 'asc')
    .forShare('ed')
    .execute();

  if (docRows.length > SIGN_MAX_PACKET_DOCS) {
    throw new DomainError('SIGN_PACKET_DOC_LIMIT', 422, 'A signing packet can contain at most 5 documents');
  }

  const docsById = new Map(docRows.map((d) => [d.id, d]));
  const doc1 = docRows[0] ?? null;
  if (docRows.length > 0) {
    let totalPacketPages = 0;
    let totalPacketBytes = 0;
    for (const doc of docRows) {
      if (doc.inspect_status !== 'passed' || doc.page_count === null) {
        throw new DomainError('SIGN_DOCUMENT_NOT_INSPECTED', 409, 'All packet documents must pass PDF inspection before sending');
      }
      totalPacketPages += doc.page_count;
      totalPacketBytes += Number(doc.size_bytes);
    }
    if (totalPacketPages > EXTRACT_LIMITS.maxPdfSignPages) {
      throw new DomainError('SIGN_PACKET_PAGE_LIMIT', 422, 'Total pages across packet documents exceed 200');
    }
    if (totalPacketBytes > EXTRACT_LIMITS.maxFileBytes) {
      throw new DomainError('SIGN_PACKET_SIZE_LIMIT', 422, 'Total PDF size across packet documents exceeds 25 MiB');
    }
    const introDocIds = new Set(docRows.filter((d) => d.packet_role === 'intro_deck').map((d) => d.id));
    if (introDocIds.size > 0) {
      const doc1IsIntro = docRows[0]?.packet_role === 'intro_deck';
      if (
        fields.some((f) => {
          const docId = f.document_id ?? null;
          return docId !== null ? introDocIds.has(docId) : doc1IsIntro;
        })
      ) {
        throw new DomainError(
          'SIGN_INVALID_FIELD',
          422,
          'Read-only intro deck documents cannot hold signer fields',
        );
      }
    }
  }

  const activeRoleSigners = signers.filter((s) => s.signer_role !== 'cc');
  if (activeRoleSigners.length === 0) {
    throw new DomainError('SIGN_NO_SIGNERS', 409, 'Envelope requires at least one signer or approver before sending');
  }

  if (row.source_kind === 'hr_contract' || row.source_kind === 'meeting_minutes') {
    const linkCreatorId = row.created_by ?? userId;
    const linkAssignedOthers = Array.from(
      new Set(
        activeRoleSigners
          .filter((s) => s.user_id && s.delivery_mode !== 'email' && s.user_id !== linkCreatorId)
          .map((s) => s.user_id!),
      ),
    );
    if (linkAssignedOthers.length > 0) {
      const roleRows = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id', 'role'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', linkAssignedOthers)
        .execute();
      const roleByUid = new Map(roleRows.map((m) => [m.user_id, m.role]));
      for (const uid of linkAssignedOthers) {
        const mRole = roleByUid.get(uid);
        if (mRole !== 'owner' && mRole !== 'admin') {
          throw new DomainError(
            'SIGN_INVALID_SIGNER',
            422,
            'Link-delivery countersigning on confidential envelopes requires an owner, admin, or the envelope creator',
          );
        }
      }
    }
  }

  const sigCountBySigner = new Map<string, number>();
  for (const f of fields) {
    const targetDocId = f.document_id ?? null;
    if (docRows.length > 0) {
      const targetDoc = targetDocId ? docsById.get(targetDocId) : doc1;
      if (!targetDoc) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, `Field ${f.id} references unknown packet document`);
      }
      if (targetDoc.page_count !== null && f.page_number > targetDoc.page_count) {
        throw new DomainError(
          'SIGN_FIELD_OUT_OF_BOUNDS',
          409,
          `Field ${f.id} references page ${f.page_number}, exceeding document page count ${targetDoc.page_count}`,
        );
      }
    } else {
      if (targetDocId !== null) {
        throw new DomainError('SIGN_DOCUMENT_NOT_FOUND', 404, `Field ${f.id} references unknown packet document`);
      }
      if (f.page_number > row.page_count) {
        throw new DomainError(
          'SIGN_FIELD_OUT_OF_BOUNDS',
          409,
          `Field ${f.id} references page ${f.page_number}, exceeding document page count ${row.page_count}`,
        );
      }
    }
    if (f.field_type === 'signature' || f.field_type === 'stamp') {
      sigCountBySigner.set(f.signer_id, (sigCountBySigner.get(f.signer_id) ?? 0) + 1);
    }
  }
  for (const s of activeRoleSigners) {
    if (s.signer_role === 'signer' && (sigCountBySigner.get(s.id) ?? 0) < 1) {
      throw new DomainError('SIGN_SIGNATURE_FIELD_REQUIRED', 409, `Signer ${s.id} requires at least one signature or stamp field`);
    }
  }

  if (
    fields.some(
      (f) =>
        Boolean(f.field_key) ||
        f.field_type === 'formula' ||
        (f.condition_json !== undefined && f.condition_json !== null) ||
        (f.formula_json !== undefined && f.formula_json !== null),
    )
  ) {
    const orderBySigner = new Map(signers.map((s) => [s.id, s.routing_order]));
    const logicCheck = validateSignFieldLogicGraph(
      fields.map((f) => ({
        id: f.id,
        fieldKey: f.field_key ?? null,
        fieldType: f.field_type,
        ownerId: f.signer_id,
        routingOrder: orderBySigner.get(f.signer_id) ?? 1,
        condition: parseFieldCondition(f.condition_json),
        formula: parseFieldFormula(f.formula_json),
      })),
      { routingMode: row.routing_mode },
    );
    if (!logicCheck.ok) {
      throw new DomainError('SIGN_INVALID_FIELD', 422, logicCheck.errors[0] ?? 'Invalid conditional or formula field logic');
    }
  }

  const sortedActive = [...activeRoleSigners].sort((a, b) => {
    if (a.routing_order !== b.routing_order) return a.routing_order - b.routing_order;
    const timeDiff = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
  const minOrder = sortedActive[0]!.routing_order;
  const dueNow = row.routing_mode === 'parallel' ? sortedActive : sortedActive.filter((s) => s.routing_order === minOrder);
  const dueIds = dueNow.map((s) => s.id);

  const approvalMeta = await ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select(['approval_status', 'approval_round', 'approval_content_hash'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow();

  let precomputedLiveHash: string | undefined;
  if (approvalMeta.approval_status === 'pending' || approvalMeta.approval_status === 'changes_requested') {
    throw new DomainError(
      'SIGN_APPROVAL_NOT_APPROVED',
      409,
      'Envelope must finish internal approval before sending',
    );
  }
  if (approvalMeta.approval_status === 'none') {
    const configuredStep = await ctx.trx
      .selectFrom('ludy_sign.envelope_approval_step')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('round', '=', 0)
      .where('status', '=', 'configured')
      .limit(1)
      .executeTakeFirst();
    if (configuredStep) {
      throw new DomainError(
        'SIGN_APPROVAL_NOT_APPROVED',
        409,
        'Configured pre-send approvers must approve this envelope before sending',
      );
    }
  } else if (approvalMeta.approval_status === 'approved') {
    precomputedLiveHash = await computeEnvelopeApprovalContentHash(ctx.trx, ctx.orgId, row.id);
    if (!approvalMeta.approval_content_hash || approvalMeta.approval_content_hash !== precomputedLiveHash) {
      throw new DomainError(
        'SIGN_APPROVAL_STALE',
        409,
        'Envelope content changed after approval; re-request internal approval before sending',
      );
    }
  }

  const thresholdEval = await evaluateEnvelopeApprovalThreshold(
    ctx.trx,
    ctx.orgId,
    {
      id: row.id,
      approval_status: approvalMeta.approval_status,
      approval_round: approvalMeta.approval_round,
      approval_content_hash: approvalMeta.approval_content_hash,
    },
    precomputedLiveHash,
  );
  if (thresholdEval.thresholdRequired && !thresholdEval.ownerAdminApproved) {
    throw new DomainError(
      'SIGN_APPROVAL_THRESHOLD_REQUIRED',
      409,
      'Envelope contract value meets or exceeds the organization approval threshold and requires Owner or Admin approval before sending',
    );
  }

  // Commercial monthly eSign envelope hard/soft quota (Issue #12738 Slice 1E, Section 4.4).
  // Serialized per org under an advisory transaction lock so concurrent sends cannot race past the hard limit.
  const effectiveQuota = input.esignQuota ?? getContextEsignQuota(ctx);
  const quotaCheck = effectiveQuota ? await enforceEsignQuotaForSend(ctx, effectiveQuota) : null;

  const nextVersion = row.version + 1;
  await ctx.trx
    .updateTable('ludy_sign.envelope')
    .set({
      status: 'sent',
      sent_at: ctx.now,
      version: nextVersion,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', row.id)
    .execute();

  if (quotaCheck && quotaCheck.soft !== null && quotaCheck.sentBefore + 1 >= quotaCheck.soft) {
    await emitQuotaSoftWarning(ctx, {
      resource: 'esign_envelopes',
      period: quotaCheck.period,
      limit: quotaCheck.soft,
      current: quotaCheck.sentBefore + 1,
      before: quotaCheck.sentBefore,
      eventName: SIGN_QUOTA_SOFT_REACHED_EVENT,
    });
  }

  const depositFreeze = await freezeEnvelopeDepositSnapshot(ctx, {
    envelopeId: row.id,
    sourceKind: row.source_kind,
    userId: input.userId,
  });

  await ctx.trx
    .updateTable('ludy_sign.signer')
    .set({ status: 'pending', updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('envelope_id', '=', row.id)
    .where('id', 'in', dueIds)
    .execute();

  const defaultExpiry = new Date(ctx.now.getTime() + SIGN_MAX_LINK_TTL_MS);
  const tokenExpiresAt = row.expires_at
    ? new Date(Math.min(new Date(row.expires_at).getTime(), defaultExpiry.getTime()))
    : defaultExpiry;

  const links: IssuedSigningLink[] = [];
  let orgName: string | null = null;
  for (const signer of dueNow) {
    if (signer.delivery_mode === 'email' && signer.email) {
      if (orgName === null) {
        const tenant = await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select('name')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirstOrThrow();
        orgName = tenant.name;
      }
      await queueSignInviteEmail(ctx, {
        source: SIGN_INVITE_MAIL_SOURCE,
        templateKey: SIGN_INVITE_MAIL_TEMPLATE,
        orgName,
        envelopeId: row.id,
        signerId: signer.id,
        signerRole: signer.signer_role === 'approver' ? 'approver' : 'signer',
        to: signer.email,
        // Forward envelope.subject on app-dispatched invites; SQL-triggered sequential/delegation invites
        // are tracked for a separate migration follow-up outside zero-migration UI slices.
        ...(row.subject ? { subject: row.subject } : {}),
        docTitle: row.title,
        roleLabel: signer.role_label,
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      });
      continue;
    }
    if (signer.user_id && signer.user_id !== userId) {
      continue;
    }
    if (input.skipLinkTokenMint) {
      continue;
    }
    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const { rows: minted } = await sql<{ id: string }>`
      SELECT ludy_sign.mint_signing_token(
        ${row.id}::uuid,
        ${signer.id}::uuid,
        ${tokenHash},
        ${tokenExpiresAt}::timestamptz
      ) AS id
    `.execute(ctx.trx);
    const tokenId = minted[0]?.id;
    if (!tokenId) throw new Error('mint_signing_token returned no id');
    links.push({
      signerId: signer.id,
      tokenId,
      token: rawToken,
      expiresAt: tokenExpiresAt.toISOString(),
    });
  }

  const eventActorType = input.actorType ?? (ctx.actor.type === 'system' ? 'system' : 'user');
  const eventActorId =
    input.actorId !== undefined ? input.actorId : eventActorType === 'system' ? null : userId;
  await appendSigningEvent(ctx.trx, {
    orgId: ctx.orgId,
    envelopeId: row.id,
    eventType: 'envelope_sent',
    actorType: eventActorType,
    actorId: eventActorId,
    actorLabel: actorLabelOfCtx(ctx),
    documentSha256: row.source_sha256,
    payloadJson: {
      routingMode: row.routing_mode,
      activeSignerIds: dueIds,
      ...input.extraEventPayload,
    },
    occurredAt: ctx.now,
  });
  await enqueueSignWebhookEvent(ctx, {
    envelopeId: row.id,
    eventType: 'sign.envelope.sent',
    status: 'sent',
    occurredAt: ctx.now,
  });
  ctx.audit({
    envelopeId: row.id,
    routingMode: row.routing_mode,
    mintedCount: links.length,
    ...discountFacts,
    ...(depositFreeze.frozen
      ? {
          depositMemoToken: depositFreeze.memoToken,
          depositAmountMode: depositFreeze.amountMode,
          ...(depositFreeze.amount !== null ? { depositAmount: depositFreeze.amount } : {}),
        }
      : {}),
  });
  return {
    envelopeId: row.id,
    status: 'sent' as const,
    version: nextVersion,
    links,
  };
}

export function rethrowSignInvalidSigner(err: unknown): never {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: unknown }).code === '22023' &&
    String((err as { message?: unknown }).message ?? '').includes('SIGN_INVALID_SIGNER')
  ) {
    throw new DomainError(
      'SIGN_INVALID_SIGNER',
      422,
      'Assigned internal countersigner must be an active non-disabled writer in this organization',
    );
  }
  throw err;
}

export async function isDirectLinkEnvelopeInTrx(
  trx: CommandContext['trx'] | QueryContext['trx'],
  orgId: string,
  envelopeId: string,
  directLinkId: string | null | undefined,
): Promise<boolean> {
  if (directLinkId != null) return true;
  // Fall back to the immutable genesis event in case sign.org.cleanup pruned a revoked template_direct_link.
  const originEvent = await trx
    .selectFrom('ludy_sign.signing_event')
    .select(['actor_label'])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .where('seq', '=', 1)
    .executeTakeFirst();
  return originEvent?.actor_label === 'system:sign-direct-link';
}

export async function expireEnvelopeInTrx(
  ctx: CommandContext,
  input: {
    envelopeId: string;
    nextVersion: number;
    sourceSha256: string;
    actorLabel: string;
    eventPayload?: Record<string, unknown>;
  },
): Promise<void> {
  await ctx.trx
    .updateTable('ludy_sign.envelope')
    .set({
      status: 'expired',
      expired_at: ctx.now,
      version: input.nextVersion,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.envelopeId)
    .execute();

  await ctx.trx
    .updateTable('ludy_sign.signer')
    .set({ status: 'expired', updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('envelope_id', '=', input.envelopeId)
    .where('status', 'in', ['waiting', 'pending', 'viewed'])
    .execute();

  await sql`SELECT ludy_sign.revoke_envelope_tokens(${input.envelopeId}::uuid)`.execute(ctx.trx);

  await appendSigningEvent(ctx.trx, {
    orgId: ctx.orgId,
    envelopeId: input.envelopeId,
    eventType: 'envelope_expired',
    actorType: 'system',
    actorLabel: input.actorLabel,
    documentSha256: input.sourceSha256,
    payloadJson: input.eventPayload ?? {},
    occurredAt: ctx.now,
  });

  await enqueueSignWebhookEvent(ctx, {
    envelopeId: input.envelopeId,
    eventType: 'sign.envelope.expired',
    status: 'expired',
    occurredAt: ctx.now,
  });
}

// Per-invocation WeakMap carrying pre-resolved commercial eSign quota into command handlers without holding
// DB locks during network fetches, avoiding global mutable state and AsyncLocalStorage.
const contextEsignQuotas = new WeakMap<CommandContext, SoftHardQuota | null>();

export function setContextEsignQuota(ctx: CommandContext, quota: SoftHardQuota | null): void {
  contextEsignQuotas.set(ctx, quota);
}

export function getContextEsignQuota(ctx: CommandContext): SoftHardQuota | null {
  return contextEsignQuotas.get(ctx) ?? null;
}

// Counts eSign envelopes sent in the current Vietnam calendar month (Asia/Ho_Chi_Minh), plus non-failed preparing
// direct-link envelopes accepted this month via sealed-context STABLE SECURITY DEFINER function
// ludy_sign.org_monthly_sent_envelopes(start, nextStart) so plain members cannot bypass caps via hidden hr_contract
// or meeting_minutes rows.
export async function countMonthlySentEnvelopes(
  trx: CommandContext['trx'],
  _orgId: string,
  now: Date,
): Promise<number> {
  const { start, nextStart } = vietnamMonthBounds(now);
  const { rows } = await sql<{ cnt: number }>`
    SELECT COALESCE(ludy_sign.org_monthly_sent_envelopes(${start}::timestamptz, ${nextStart}::timestamptz), 0)::int AS cnt
  `.execute(trx);
  return Number(rows[0]?.cnt ?? 0);
}

// Upfront hard-limit refusal on envelope creation (draft/followup/duplicate/revision/template instantiate) once
// the org has already reached its monthly sent envelope hard ceiling.
export async function assertEsignQuotaForCreate(
  ctx: CommandContext,
  quota: SoftHardQuota | null,
): Promise<void> {
  if (!quota || quota.hard === null) return;
  const sentCount = await countMonthlySentEnvelopes(ctx.trx, ctx.orgId, ctx.now);
  if (sentCount >= quota.hard) {
    throw esignQuotaExceededError(quota.hard, sentCount);
  }
}

// Lock-serialized monthly eSign envelope quota check on send transitions.
export async function enforceEsignQuotaForSend(
  ctx: CommandContext,
  quota: SoftHardQuota,
): Promise<{ readonly period: string; readonly sentBefore: number; readonly soft: number | null }> {
  await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('ludy.esign_quota', ctx.orgId.toLowerCase()));
  const { period } = vietnamMonthBounds(ctx.now);
  const sentBefore = await countMonthlySentEnvelopes(ctx.trx, ctx.orgId, ctx.now);
  if (quota.hard !== null && sentBefore >= quota.hard) {
    throw esignQuotaExceededError(quota.hard, sentBefore);
  }
  return { period, sentBefore, soft: quota.soft };
}
