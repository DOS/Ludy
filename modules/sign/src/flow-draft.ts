// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Flows x eSign proposal-only draft contract action (#13686):
// - sign.flow.propose_draft (access: 'system', R0): twin of finance.flow.prepare_voucher.
//   Deterministically resolves template merge prefills / non-confidential source envelopes / CRM deal context
//   (100% functional with AI off) and returns a strict proposal payload.
// - sign.envelope_draft.create_approved (access: 'proposal', R2): twin of finance.einvoice_draft.create_approved.
//   Creates a DRAFT eSign envelope ONLY after single-card human approval.
//   NEVER auto-sends, NEVER auto-signs, NEVER mints signing tokens, NEVER modifies sealed envelopes.
// - CRITICAL CONFIDENTIALITY INVARIANT: NEVER reads, prefills, copies, or proposes drafts from
//   hr_contract, meeting_minutes, or private retained (retained_org_visible = false) envelopes.
import { sql } from 'kysely';
import {
  SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
  SIGN_FLOW_DRAFT_COMMAND,
  SIGN_FLOW_DRAFT_PROPOSAL_KIND,
  SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
  SIGN_MAX_SIGNERS,
  zApprovedCall,
  zSignEnvelopeDraftCreateApprovedPayload,
  zSignFlowProposeDraftInput,
  tableWrite,
  type SignEnvelopeDraftCreateApprovedPayload,
  type SignFlowAllowedSourceKind,
  type SignFlowDraftRecipient,
  type SignFlowProposeDraftPayload,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  type CommandContext,
} from '@ludy/kernel-runtime';
import {
  assertCanUseProjectAcceptanceSource,
  insertEnvelopeGuardingProjectAcceptance,
} from './acceptance.ts';
import { appendSigningEvent } from './events.ts';
import { signManifest } from './manifest.ts';
import {
  envelopeCadenceColumnsOf,
  readOrgReminderDefaults,
  resolveDefaultEnvelopeExpiry,
} from './reminders.ts';
import {
  SIGNING_EVENT_WRITE,
  actorLabelOfCtx,
  assertEsignQuotaForCreate,
  assertSignSourceFileConfidentiality,
  assertValidEnvelopeExpiry,
  getContextEsignQuota,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  parseSharedSummary,
  requireSignSourceFile,
  rethrowSignInvalidSigner,
  serializeFieldCondition,
  serializeFieldFormula,
  serializeFieldOptionsForType,
  serializeFieldValidation,
  userIdOf,
  type SignCommandList,
} from './shared.ts';

const CONFIDENTIAL_SOURCE_KIND_SET: ReadonlySet<string> = new Set(
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
);
const ALLOWED_SOURCE_KIND_SET: ReadonlySet<string> = new Set(
  SIGN_FLOW_ALLOWED_SOURCE_KINDS,
);

const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const HTML_TAG_RE = /<\/?[a-z!][^>]*>/gi;
const RENEWAL_BRIEF_MAX = 600;
const MERGE_VALUE_MAX = 2000;

function stripControlChars(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      code === 0xfeff
    ) {
      continue;
    }
    out += ch;
  }
  return out;
}

export function sanitizeRenewalBrief(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(raw)
    .normalize('NFC')
    .replace(HTML_TAG_RE, '')
    .replace(URL_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, RENEWAL_BRIEF_MAX);
  return cleaned.length > 0 ? cleaned : null;
}

function cleanSingleLine(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlChars(raw)
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

export function assertAllowedFlowSourceKind(
  sourceKind: string | null | undefined,
): SignFlowAllowedSourceKind {
  const kind = sourceKind ?? 'standalone';
  if (CONFIDENTIAL_SOURCE_KIND_SET.has(kind)) {
    throw new DomainError(
      'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
      403,
      'Confidential hr_contract and meeting_minutes envelopes cannot be used in Ludy Flows draft proposals',
    );
  }
  if (!ALLOWED_SOURCE_KIND_SET.has(kind)) {
    throw new DomainError(
      'SIGN_INVALID_SOURCE',
      422,
      `Source kind '${kind}' is not supported for Ludy Flows eSign draft proposals`,
    );
  }
  return kind as SignFlowAllowedSourceKind;
}

function assertNonConfidentialFlowEnvelopeRow(row: {
  source_kind: string;
  retained_org_visible: boolean | null;
}): void {
  if (CONFIDENTIAL_SOURCE_KIND_SET.has(row.source_kind) || row.retained_org_visible === false) {
    throw new DomainError(
      'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
      403,
      'Confidential hr_contract, meeting_minutes, or private retained envelopes cannot be read or used to propose flow drafts',
    );
  }
}

async function assertNonConfidentialFlowFile(
  ctx: CommandContext,
  fileId: string,
  storageKey?: string | null,
): Promise<void> {
  const key = storageKey ?? null;
  const { rows } = await sql<{ restricted: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_sign.envelope e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND (e.source_kind IN ('hr_contract', 'meeting_minutes') OR e.retained_org_visible = false)
          AND (
            e.source_file_id = ${fileId}::uuid
            OR (${key}::text IS NOT NULL AND e.source_storage_key = ${key}::text)
          )
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_document ed
        JOIN ludy_sign.envelope e
          ON e.org_id = ed.org_id
         AND e.id = ed.envelope_id
        WHERE ed.org_id = ${ctx.orgId}::uuid
          AND (
            ed.file_id = ${fileId}::uuid
            OR (${key}::text IS NOT NULL AND ed.storage_key = ${key}::text)
          )
          AND (e.source_kind IN ('hr_contract', 'meeting_minutes') OR e.retained_org_visible = false)
      )
    ) AS restricted
  `.execute(ctx.trx);
  if (rows[0]?.restricted) {
    throw new DomainError(
      'SIGN_CONFIDENTIAL_FLOW_BLOCKED',
      403,
      'Files belonging to confidential hr_contract, meeting_minutes, or private retained envelopes cannot be used in Ludy Flows draft proposals',
    );
  }
}

function parseMergeVars(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function formatDecimalAmountSafe(rawAmount: string | null | undefined): string | null {
  if (typeof rawAmount !== 'string' || rawAmount.trim().length === 0) return null;
  try {
    const d = money(rawAmount.trim());
    if (!d.isFinite() || d.isNegative()) return null;
    return d.toFixed();
  } catch {
    return null;
  }
}

export interface DeterministicSignFlowDraftFacts {
  readonly payload: SignFlowProposeDraftPayload;
  readonly templateTitle?: string | null;
  readonly templateRoutingMode?: 'sequential' | 'parallel';
  readonly templateAllowDelegation?: boolean;
  readonly templateSubject?: string | null;
  readonly templateMessage?: string | null;
  readonly templateMergeVariables?: readonly string[];
  readonly sourceEnvelopeTitle?: string | null;
  readonly sourceEnvelopeStatus?: string | null;
  readonly sourceEnvelopeSourceKind?: string | null;
  readonly sourceEnvelopeSourceId?: string | null;
  readonly sourceEnvelopeFileId?: string | null;
  readonly sourceEnvelopeRoutingMode?: 'sequential' | 'parallel';
  readonly sourceEnvelopeAllowDelegation?: boolean;
  readonly sourceEnvelopeRecipients?: readonly SignFlowDraftRecipient[];
  readonly party?: {
    readonly id: string;
    readonly name: string;
    readonly taxCode: string | null;
    readonly address: string | null;
    readonly email: string | null;
    readonly phone: string | null;
  } | null;
  readonly dealAmount?: string | null;
  readonly dealCurrency?: string | null;
  readonly quoteTotal?: string | null;
  readonly quoteCurrency?: string | null;
}

// Pure deterministic draft prefill builder (100% functional with AI off).
// Money values are strictly processed as decimal strings via decimal.js (money()).
export function buildDeterministicSignFlowDraftPayload(
  facts: DeterministicSignFlowDraftFacts,
): SignEnvelopeDraftCreateApprovedPayload {
  const { payload } = facts;

  // Fail closed on any confidential sourceKind or sourceEnvelopeSourceKind.
  if (payload.sourceKind !== undefined) {
    assertAllowedFlowSourceKind(payload.sourceKind);
  }
  if (facts.sourceEnvelopeSourceKind !== undefined && facts.sourceEnvelopeSourceKind !== null) {
    assertAllowedFlowSourceKind(facts.sourceEnvelopeSourceKind);
  }

  const effectiveSourceKind: SignFlowAllowedSourceKind =
    payload.sourceKind !== undefined
      ? assertAllowedFlowSourceKind(payload.sourceKind)
      : facts.sourceEnvelopeSourceKind
        ? assertAllowedFlowSourceKind(facts.sourceEnvelopeSourceKind)
        : facts.payload.quoteId
          ? 'crm_quote'
          : facts.payload.salesOrderId
            ? 'crm_order'
            : 'standalone';

  const rawSourceId =
    payload.sourceId !== undefined
      ? payload.sourceId
      : effectiveSourceKind === 'crm_quote' && payload.quoteId
        ? payload.quoteId
        : effectiveSourceKind === 'crm_order' && payload.salesOrderId
          ? payload.salesOrderId
          : effectiveSourceKind === facts.sourceEnvelopeSourceKind
            ? (facts.sourceEnvelopeSourceId ?? null)
            : null;
  const effectiveSourceId = effectiveSourceKind === 'standalone' ? null : (rawSourceId ?? null);

  const contractValue =
    formatDecimalAmountSafe(facts.quoteTotal) ??
    formatDecimalAmountSafe(facts.dealAmount) ??
    null;
  const currencyRaw = facts.quoteCurrency ?? facts.dealCurrency ?? null;
  const currency =
    typeof currencyRaw === 'string' && /^[A-Za-z]{3}$/.test(currencyRaw.trim())
      ? currencyRaw.trim().toUpperCase()
      : contractValue
        ? 'VND'
        : null;

  const renewalBrief = sanitizeRenewalBrief(payload.renewalBrief);
  const partyName = cleanSingleLine(facts.party?.name, 200);

  const defaultTitle = payload.title
    ? cleanSingleLine(payload.title, 300)
    : facts.sourceEnvelopeTitle
      ? cleanSingleLine(`Gia hạn: ${facts.sourceEnvelopeTitle}`, 300)
      : facts.templateTitle
        ? cleanSingleLine(
            partyName ? `${facts.templateTitle} - ${partyName}` : facts.templateTitle,
            300,
          )
        : partyName
          ? cleanSingleLine(`Hợp đồng nháp - ${partyName}`, 300)
          : 'Hợp đồng nháp từ quy trình tự động';

  const baseMessage =
    payload.message !== undefined
      ? payload.message
      : facts.templateMessage ?? null;
  const mergedMessage = renewalBrief
    ? baseMessage
      ? `${baseMessage}\n\nTóm tắt gia hạn: ${renewalBrief}`.slice(0, 5000)
      : `Tóm tắt gia hạn: ${renewalBrief}`.slice(0, 5000)
    : baseMessage
      ? baseMessage.slice(0, 5000)
      : null;

  // Merge variables: explicit caller values win; deterministic defaults fill known template keys only.
  const allowedMergeVars = new Set(facts.templateMergeVariables ?? []);
  const candidateDefaults: Record<string, string | null> = {
    party_name: partyName,
    customer_name: partyName,
    counterparty_name: partyName,
    party_tax_code: cleanSingleLine(facts.party?.taxCode, 32),
    tax_code: cleanSingleLine(facts.party?.taxCode, 32),
    party_address: cleanSingleLine(facts.party?.address, 300),
    address: cleanSingleLine(facts.party?.address, 300),
    party_email: cleanSingleLine(facts.party?.email, 254),
    party_phone: cleanSingleLine(facts.party?.phone, 32),
    contract_value: contractValue,
    amount: contractValue,
    currency,
    renewal_brief: renewalBrief,
  };

  let mergeValues: Record<string, string> | undefined;
  if (allowedMergeVars.size > 0 || (payload.mergeValues && Object.keys(payload.mergeValues).length > 0)) {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(candidateDefaults)) {
      if (v !== null && allowedMergeVars.has(k)) {
        merged[k] = v.slice(0, MERGE_VALUE_MAX);
      }
    }
    if (payload.mergeValues) {
      for (const [k, v] of Object.entries(payload.mergeValues)) {
        merged[k] = stripControlChars(v).slice(0, MERGE_VALUE_MAX);
      }
    }
    if (Object.keys(merged).length > 0) {
      mergeValues = merged;
    }
  }

  let recipients: SignFlowDraftRecipient[] = [];
  if (payload.recipients && payload.recipients.length > 0) {
    recipients = payload.recipients.slice(0, SIGN_MAX_SIGNERS);
  } else if (facts.sourceEnvelopeRecipients && facts.sourceEnvelopeRecipients.length > 0) {
    recipients = facts.sourceEnvelopeRecipients.slice(0, SIGN_MAX_SIGNERS);
  } else if (facts.party && partyName) {
    const cleanEmail = cleanSingleLine(facts.party.email, 254);
    const hasValidEmail = Boolean(cleanEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail));
    recipients = [
      {
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: 'Bên ký',
        routingOrder: 1,
        name: partyName,
        email: hasValidEmail ? cleanEmail!.toLowerCase() : null,
        phone: null,
        deliveryMode: hasValidEmail ? 'email' : 'link',
        requireEmailOtp: false,
      },
    ];
  }

  const effectiveRelationship =
    payload.relationshipKind !== undefined
      ? payload.relationshipKind
      : facts.sourceEnvelopeStatus === 'completed'
        ? 'renewal'
        : null;

  const built: SignEnvelopeDraftCreateApprovedPayload = {
    templateId: payload.templateId ?? null,
    sourceEnvelopeId: payload.sourceEnvelopeId ?? null,
    sourceFileId: payload.sourceFileId ?? (payload.templateId ? null : (facts.sourceEnvelopeFileId ?? null)),
    sourceKind: effectiveSourceKind,
    sourceId: effectiveSourceId,
    title: defaultTitle || 'Hợp đồng nháp từ quy trình tự động',
    subject: payload.subject === undefined ? (facts.templateSubject ?? null) : payload.subject,
    message: mergedMessage,
    renewalBrief,
    relationshipKind: effectiveRelationship,
    expiresAt: payload.expiresAt ?? null,
    routingMode: facts.templateRoutingMode ?? facts.sourceEnvelopeRoutingMode ?? 'sequential',
    allowDelegation: facts.templateAllowDelegation ?? facts.sourceEnvelopeAllowDelegation ?? false,
    recipients,
    ...(mergeValues ? { mergeValues } : {}),
    partyId: facts.party?.id ?? payload.partyId ?? null,
    dealId: payload.dealId ?? null,
    contractValue,
    currency,
  };

  return zSignEnvelopeDraftCreateApprovedPayload.parse(built);
}

async function assertActiveFlowActor(ctx: CommandContext, actingUserId: string): Promise<void> {
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member as m')
    .innerJoin('ludy_kernel.user_account as u', 'u.id', 'm.user_id')
    .select(['m.role', 'u.disabled_at'])
    .where('m.org_id', '=', ctx.orgId)
    .where('m.user_id', '=', actingUserId)
    .executeTakeFirst();
  if (!member || member.disabled_at !== null || member.role === 'viewer') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Acting user must be an active non-viewer organization member',
    );
  }
}

async function assertSignAppEnabled(ctx: CommandContext): Promise<void> {
  const { rows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled
  `.execute(ctx.trx);
  if (!rows[0]?.enabled) {
    throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Ký kết (eSign) chưa được bật cho công ty này', {
      module: 'sign',
    });
  }
}

// System-actor preparer command: exact twin of finance.flow.prepare_voucher.
// Validates confidentiality invariants, resolves deterministic template merge prefills, and returns
// a strict proposal payload for sign.envelope_draft.create_approved.
export const signFlowProposeDraft = defineCommand({
  name: SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
  input: zSignFlowProposeDraftInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may prepare eSign flow draft proposals');
    }
    await assertSignAppEnabled(ctx);
    await assertActiveFlowActor(ctx, input.actingUserId);

    const p = input.payload;
    if (p.sourceKind !== undefined) {
      assertAllowedFlowSourceKind(p.sourceKind);
    }

    if (!p.templateId && !p.sourceEnvelopeId && !p.sourceFileId) {
      throw new DomainError(
        'VALIDATION',
        422,
        'eSign flow draft proposal requires at least one of templateId, sourceEnvelopeId, or sourceFileId',
      );
    }

    // 1. Check source envelope confidentiality BEFORE reading any title, document, or signer data.
    let sourceEnvMeta: {
      id: string;
      status: string;
      source_kind: string;
      source_id: string | null;
      source_file_id: string;
      source_storage_key: string;
      routing_mode: 'sequential' | 'parallel';
      allow_delegation: boolean;
      title: string;
    } | null = null;
    let sourceEnvelopeRecipients: SignFlowDraftRecipient[] = [];

    if (p.sourceEnvelopeId) {
      const guardRow = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['id', 'source_kind', 'retained_org_visible'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', p.sourceEnvelopeId)
        .executeTakeFirst();
      if (!guardRow) {
        throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Source envelope not found');
      }
      assertNonConfidentialFlowEnvelopeRow(guardRow);

      const envRow = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select([
          'id',
          'status',
          'source_kind',
          'source_id',
          'source_file_id',
          'source_storage_key',
          'routing_mode',
          'allow_delegation',
          'title',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', p.sourceEnvelopeId)
        .executeTakeFirstOrThrow();

      assertAllowedFlowSourceKind(envRow.source_kind);
      await assertNonConfidentialFlowFile(ctx, envRow.source_file_id, envRow.source_storage_key);
      sourceEnvMeta = envRow;

      if (!p.recipients || p.recipients.length === 0) {
        const signerRows = await ctx.trx
          .selectFrom('ludy_sign.signer')
          .select([
            'role_key',
            'signer_role',
            'role_label',
            'routing_order',
            'name',
            'email',
            'phone',
            'delivery_mode',
            'require_email_otp',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', envRow.id)
          .orderBy('routing_order', 'asc')
          .orderBy('id', 'asc')
          .limit(SIGN_MAX_SIGNERS)
          .execute();
        sourceEnvelopeRecipients = signerRows.map((s, idx) => ({
          roleKey: s.role_key || `r${idx + 1}`,
          signerRole: s.signer_role,
          roleLabel: s.role_label,
          routingOrder: s.routing_order,
          name: s.name,
          email: s.email,
          phone: s.phone,
          deliveryMode: s.delivery_mode,
          requireEmailOtp: s.signer_role === 'cc' ? false : s.require_email_otp,
        }));
      }
    }

    // 2. Validate template & check all template document files are non-confidential.
    let tplMeta: {
      id: string;
      title: string;
      routing_mode: 'sequential' | 'parallel';
      allow_delegation: boolean;
      subject: string | null;
      message: string | null;
      mergeVariables: string[];
    } | null = null;

    if (p.templateId) {
      const tpl = await ctx.trx
        .selectFrom('ludy_sign.template')
        .select([
          'id',
          'title',
          'status',
          'inspect_status',
          'routing_mode',
          'allow_delegation',
          'subject',
          'message',
          'source_file_id',
          'source_storage_key',
          'merge_variables_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', p.templateId)
        .executeTakeFirst();
      if (!tpl) {
        throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
      }
      if (tpl.status === 'archived') {
        throw new DomainError('SIGN_TEMPLATE_ARCHIVED', 409, 'Archived templates cannot create flow draft proposals');
      }
      if (tpl.inspect_status === 'failed') {
        throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template PDF failed inspection');
      }
      await assertNonConfidentialFlowFile(ctx, tpl.source_file_id, tpl.source_storage_key);

      const tdDocs = await ctx.trx
        .selectFrom('ludy_sign.template_document')
        .select(['file_id', 'storage_key', 'merge_variables_json', 'inspect_status'])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', tpl.id)
        .execute();
      const mergeSet = new Set(parseMergeVars(tpl.merge_variables_json));
      for (const td of tdDocs) {
        if (td.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template document PDF failed inspection');
        }
        await assertNonConfidentialFlowFile(ctx, td.file_id, td.storage_key);
        for (const v of parseMergeVars(td.merge_variables_json)) mergeSet.add(v);
      }

      tplMeta = {
        id: tpl.id,
        title: tpl.title,
        routing_mode: tpl.routing_mode,
        allow_delegation: tpl.allow_delegation,
        subject: tpl.subject,
        message: tpl.message,
        mergeVariables: [...mergeSet],
      };
    }

    // 3. Validate explicit sourceFileId (if provided).
    if (p.sourceFileId) {
      const file = await requireSignSourceFile(ctx, p.sourceFileId);
      await assertNonConfidentialFlowFile(ctx, file.id, file.storage_key);
    }

    // 4. Deterministic CRM context prefill (strictly org-scoped, works 100% with AI off).
    let partyId: string | null = p.partyId ?? null;
    let dealAmount: string | null = null;
    let dealCurrency: string | null = null;
    let quoteTotal: string | null = null;
    let quoteCurrency: string | null = null;

    if (p.dealId) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['party_id', 'amount', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', p.dealId)
        .executeTakeFirst();
      if (deal) {
        if (!partyId) partyId = deal.party_id;
        dealAmount = deal.amount;
        dealCurrency = deal.currency;
      }
    }

    const effectiveQuoteId =
      p.quoteId ?? (sourceEnvMeta?.source_kind === 'crm_quote' ? sourceEnvMeta.source_id : null);
    if (effectiveQuoteId) {
      const quote = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['party_id', 'total', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', effectiveQuoteId)
        .executeTakeFirst();
      if (quote) {
        if (!partyId) partyId = quote.party_id;
        quoteTotal = quote.total;
        quoteCurrency = quote.currency;
      }
    }

    const effectiveOrderId =
      p.salesOrderId ?? (sourceEnvMeta?.source_kind === 'crm_order' ? sourceEnvMeta.source_id : null);
    if (!partyId && effectiveOrderId) {
      const order = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', effectiveOrderId)
        .executeTakeFirst();
      if (order) partyId = order.party_id;
    }

    const partyRow = partyId
      ? await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'name', 'tax_code', 'address', 'email', 'phone'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', partyId)
          .executeTakeFirst()
      : undefined;

    const preparedPayload = buildDeterministicSignFlowDraftPayload({
      payload: p,
      templateTitle: tplMeta?.title ?? null,
      templateRoutingMode: tplMeta?.routing_mode,
      templateAllowDelegation: tplMeta?.allow_delegation,
      templateSubject: tplMeta?.subject ?? null,
      templateMessage: tplMeta?.message ?? null,
      templateMergeVariables: tplMeta?.mergeVariables ?? [],
      sourceEnvelopeTitle: sourceEnvMeta?.title ?? null,
      sourceEnvelopeStatus: sourceEnvMeta?.status ?? null,
      sourceEnvelopeSourceKind: sourceEnvMeta?.source_kind ?? null,
      sourceEnvelopeSourceId: sourceEnvMeta?.source_id ?? null,
      sourceEnvelopeFileId: sourceEnvMeta?.source_file_id ?? null,
      sourceEnvelopeRoutingMode: sourceEnvMeta?.routing_mode,
      sourceEnvelopeAllowDelegation: sourceEnvMeta?.allow_delegation,
      sourceEnvelopeRecipients,
      party: partyRow
        ? {
            id: partyRow.id,
            name: partyRow.name,
            taxCode: partyRow.tax_code,
            address: partyRow.address,
            email: partyRow.email,
            phone: partyRow.phone,
          }
        : null,
      dealAmount,
      dealCurrency,
      quoteTotal,
      quoteCurrency,
    });

    if (preparedPayload.sourceKind !== 'standalone' && !preparedPayload.sourceId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Linked draft envelopes require sourceId',
      );
    }

    return {
      kind: SIGN_FLOW_DRAFT_PROPOSAL_KIND,
      command: SIGN_FLOW_DRAFT_COMMAND,
      title: input.title ?? `Đề xuất tạo hợp đồng nháp: ${preparedPayload.title}`.slice(0, 200),
      payload: preparedPayload,
    };
  },
});

// Proposal-only execution twin: exact mirror of finance.einvoice_draft.create_approved.
// Single-card approval ONLY (registered in SINGLE_APPROVAL_COMMANDS).
// Strictly creates a DRAFT envelope (`status = 'draft'`, `sent_at = null`, zero signing tokens,
// zero emails sent, never modifies source/sealed envelopes).
export const signEnvelopeDraftCreateApproved = defineCommand({
  name: SIGN_FLOW_DRAFT_COMMAND,
  input: zApprovedCall(zSignEnvelopeDraftCreateApprovedPayload),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: SIGN_FLOW_DRAFT_PROPOSAL_KIND,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'subject',
      'message',
      'status',
      'routing_mode',
      'approval_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'parent_envelope_id',
      'relationship_kind',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'share_summary_with_signers',
      'shared_summary_json',
      'pending_merge_values_json',
      'expires_at',
      'auto_remind_before_expiry',
      'auto_remind_cadence_enabled',
      'reminder_first_days',
      'reminder_repeat_days',
      'reminder_max_count',
      'reminder_custom_note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_document', [
      'org_id',
      'envelope_id',
      'doc_index',
      'title',
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'inspect_status',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
      'org_id',
      'envelope_id',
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
      'status',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'field', [
      'org_id',
      'envelope_id',
      'document_id',
      'signer_id',
      'field_type',
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'label',
      'required',
      'proposed_by_ai',
      'font_size_pt',
      'options_json',
      'field_key',
      'condition_json',
      'formula_json',
      'validation_json',
      'created_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input): Promise<{ envelopeId: string; status: 'draft'; version: number }> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || !ctx.proposalId) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chạy được qua đề xuất đã được người có thẩm quyền duyệt',
      );
    }
    const userId = userIdOf(ctx);
    await assertSignAppEnabled(ctx);
    await assertEsignQuotaForCreate(ctx, getContextEsignQuota(ctx));

    const p = input.payload;
    const sourceKind = assertAllowedFlowSourceKind(p.sourceKind);
    const sourceId = p.sourceId ?? null;
    if (sourceKind === 'standalone' && sourceId !== null) {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Standalone envelopes cannot specify sourceId');
    }
    if (sourceKind !== 'standalone' && sourceId === null) {
      throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Linked envelopes require sourceId');
    }
    await assertCanUseProjectAcceptanceSource(ctx, sourceKind, sourceId);

    // Re-verify source envelope confidentiality at approval time (defense-in-depth).
    let parentEnvelopeId: string | null = null;
    let relationshipKind: 'renewal' | 'addendum' | 'termination' | null = p.relationshipKind ?? null;
    let fallbackSourceFileId: string | null = p.sourceFileId ?? null;

    if (p.sourceEnvelopeId) {
      const guardRow = await ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select(['id', 'status', 'source_kind', 'source_file_id', 'source_storage_key', 'retained_org_visible'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', p.sourceEnvelopeId)
        .executeTakeFirst();
      if (!guardRow) {
        throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Source envelope not found');
      }
      assertNonConfidentialFlowEnvelopeRow(guardRow);
      assertAllowedFlowSourceKind(guardRow.source_kind);
      await assertNonConfidentialFlowFile(ctx, guardRow.source_file_id, guardRow.source_storage_key);
      if (guardRow.status === 'completed') {
        parentEnvelopeId = guardRow.id;
        relationshipKind = relationshipKind ?? 'renewal';
      } else {
        relationshipKind = null;
      }
      if (!p.templateId && !fallbackSourceFileId) {
        fallbackSourceFileId = guardRow.source_file_id;
      }
    } else {
      relationshipKind = null;
    }

    const reminderDefaults = await readOrgReminderDefaults(ctx.trx, ctx.orgId);
    const expiresAt = resolveDefaultEnvelopeExpiry(
      p.expiresAt,
      reminderDefaults.default_expiry_days,
      ctx.now,
    );
    assertValidEnvelopeExpiry(expiresAt, ctx.now);

    if (p.templateId) {
      const tpl = await ctx.trx
        .selectFrom('ludy_sign.template')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', p.templateId)
        .forShare()
        .executeTakeFirst();
      if (!tpl) {
        throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
      }
      if (tpl.status === 'archived') {
        throw new DomainError('SIGN_TEMPLATE_ARCHIVED', 409, 'Archived templates cannot instantiate envelopes');
      }
      if (tpl.inspect_status === 'failed') {
        throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template PDF failed inspection');
      }
      await assertNonConfidentialFlowFile(ctx, tpl.source_file_id, tpl.source_storage_key);

      const tdRows = await ctx.trx
        .selectFrom('ludy_sign.template_document')
        .select([
          'doc_index',
          'title',
          'file_id',
          'storage_key',
          'generation',
          'source_sha256',
          'source_docx_file_id',
          'merge_variables_json',
          'inspect_status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', tpl.id)
        .orderBy('doc_index', 'asc')
        .orderBy('id', 'asc')
        .execute();

      const docs =
        tdRows.length > 0
          ? tdRows
          : [
              {
                doc_index: 1,
                title: tpl.title,
                file_id: tpl.source_file_id,
                storage_key: tpl.source_storage_key,
                generation: tpl.source_generation,
                source_sha256: tpl.source_sha256,
                source_docx_file_id: tpl.source_docx_file_id,
                merge_variables_json: tpl.merge_variables_json,
                inspect_status: tpl.inspect_status,
              },
            ];

      for (const d of docs) {
        if (d.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template document PDF failed inspection');
        }
        await assertNonConfidentialFlowFile(ctx, d.file_id, d.storage_key);
      }

      const firstDoc = docs[0]!;
      const inheritedSummary = parseSharedSummary(tpl.shared_summary_json, tpl.page_count);
      const inheritedShareFlag = Boolean(tpl.share_summary_with_signers && inheritedSummary !== null);
      const hasDocxSource = docs.some((d) => d.source_docx_file_id !== null);
      const pendingMerge =
        hasDocxSource && p.mergeValues && Object.keys(p.mergeValues).length > 0
          ? JSON.stringify(p.mergeValues)
          : null;

      // Always creates status = 'draft' only. Never sets sent_at, never mints signing tokens.
      const env = await insertEnvelopeGuardingProjectAcceptance(sourceKind, () =>
        ctx.trx
          .insertInto('ludy_sign.envelope')
          .values({
            org_id: ctx.orgId,
            title: p.title,
            subject: p.subject === undefined ? tpl.subject : p.subject,
            message: p.message === undefined ? tpl.message : p.message,
            status: 'draft',
            routing_mode: tpl.routing_mode,
            approval_mode: tpl.approval_mode,
            allow_delegation: p.allowDelegation ?? tpl.allow_delegation,
            source_kind: sourceKind,
            source_id: sourceId,
            parent_envelope_id: parentEnvelopeId,
            relationship_kind: relationshipKind,
            source_file_id: firstDoc.file_id,
            source_storage_key: firstDoc.storage_key,
            source_generation: firstDoc.generation,
            source_sha256: firstDoc.source_sha256,
            inspect_status: 'pending',
            share_summary_with_signers: inheritedShareFlag,
            shared_summary_json: inheritedSummary ? JSON.stringify(inheritedSummary) : null,
            pending_merge_values_json: pendingMerge,
            expires_at: expiresAt,
            auto_remind_before_expiry: reminderDefaults.auto_remind_before_expiry_default,
            ...envelopeCadenceColumnsOf(reminderDefaults),
            created_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning(['id', 'status', 'version', 'source_sha256'])
          .executeTakeFirstOrThrow(),
      );

      const insertedDocs = await ctx.trx
        .insertInto('ludy_sign.envelope_document')
        .values(
          docs.map((d) => ({
            org_id: ctx.orgId,
            envelope_id: env.id,
            doc_index: d.doc_index,
            title: docs.length === 1 ? p.title : d.title,
            file_id: d.file_id,
            storage_key: d.storage_key,
            generation: d.generation,
            source_sha256: d.source_sha256,
            inspect_status: 'pending' as const,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .returning(['id', 'doc_index'])
        .execute();
      const docIdByIndex = new Map(insertedDocs.map((d) => [d.doc_index, d.id]));

      const tplRoles = await ctx.trx
        .selectFrom('ludy_sign.template_role')
        .select([
          'id',
          'role_key',
          'signer_role',
          'role_label',
          'routing_order',
          'delivery_mode',
          'require_email_otp',
          'fixed_user_id',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', tpl.id)
        .orderBy('routing_order', 'asc')
        .orderBy('id', 'asc')
        .execute();

      const recByKey = new Map(p.recipients.map((r) => [r.roleKey, r]));
      const signerIdByTplRoleId = new Map<string, string>();
      const signerRowsToInsert = tplRoles.flatMap((role) => {
        const matched = recByKey.get(role.role_key);
        if (!matched) return [];
        const email = matched.email ? matched.email.trim().toLowerCase() : null;
        return [
          {
            tplRoleId: role.id,
            row: {
              org_id: ctx.orgId,
              envelope_id: env.id,
              role_key: role.role_key,
              routing_order: role.routing_order,
              signer_role: role.signer_role,
              role_label: role.role_label,
              name: matched.name,
              email,
              phone: matched.phone ?? null,
              delivery_mode: email ? matched.deliveryMode : 'link',
              require_email_otp: role.signer_role === 'cc' ? false : matched.requireEmailOtp,
              user_id: null,
              status: 'waiting' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            },
          },
        ];
      });

      if (signerRowsToInsert.length > 0) {
        try {
          const inserted = await ctx.trx
            .insertInto('ludy_sign.signer')
            .values(signerRowsToInsert.map((s) => s.row))
            .returning(['id'])
            .execute();
          signerRowsToInsert.forEach((s, idx) => {
            if (inserted[idx]) signerIdByTplRoleId.set(s.tplRoleId, inserted[idx]!.id);
          });
        } catch (err) {
          rethrowSignInvalidSigner(err);
        }
      }

      const tplFields = await ctx.trx
        .selectFrom('ludy_sign.template_field')
        .select([
          'template_role_id',
          'doc_index',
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
          'field_key',
          'condition_json',
          'formula_json',
          'validation_json',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', tpl.id)
        .orderBy('doc_index', 'asc')
        .orderBy('page_number', 'asc')
        .orderBy('id', 'asc')
        .execute();

      const fieldsToInsert = tplFields.flatMap((f) => {
        const signerId = signerIdByTplRoleId.get(f.template_role_id);
        if (!signerId) return [];
        const docId = docIdByIndex.get(f.doc_index ?? 1) ?? docIdByIndex.get(1) ?? null;
        return [
          {
            org_id: ctx.orgId,
            envelope_id: env.id,
            document_id: docId,
            signer_id: signerId,
            field_type: f.field_type,
            page_number: f.page_number,
            x_norm: f.x_norm,
            y_norm: f.y_norm,
            w_norm: f.w_norm,
            h_norm: f.h_norm,
            label: f.label,
            required: f.required,
            proposed_by_ai: false,
            font_size_pt: f.font_size_pt,
            options_json: serializeFieldOptionsForType(f.field_type, parseFieldOptions(f.options_json)),
            field_key: f.field_key,
            condition_json: serializeFieldCondition(parseFieldCondition(f.condition_json)),
            formula_json: serializeFieldFormula(parseFieldFormula(f.formula_json)),
            validation_json: serializeFieldValidation(parseFieldValidation(f.validation_json)),
            created_at: ctx.now,
            updated_at: ctx.now,
          },
        ];
      });
      if (fieldsToInsert.length > 0) {
        await ctx.trx.insertInto('ludy_sign.field').values(fieldsToInsert).execute();
      }

      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: env.id,
        eventType: 'envelope_created',
        actorType: 'user',
        actorId: userId,
        actorLabel: actorLabelOfCtx(ctx),
        documentSha256: env.source_sha256,
        payloadJson: {
          routingMode: tpl.routing_mode,
          sourceKind,
          ...(sourceId ? { sourceId } : {}),
          templateId: tpl.id,
          ...(parentEnvelopeId ? { parentEnvelopeId, relationshipKind } : {}),
          proposalId: ctx.proposalId,
          flowDraftOnly: true,
        },
        occurredAt: ctx.now,
      });

      await ctx.emit('sign.envelope.inspect_queued', { envelopeId: env.id });
      ctx.audit({
        envelopeId: env.id,
        templateId: tpl.id,
        proposalId: ctx.proposalId,
        sourceKind,
        parentEnvelopeId,
        relationshipKind,
        flowDraftOnly: true,
      });
      return { envelopeId: env.id, status: 'draft', version: env.version };
    }

    // Non-template draft creation (from non-confidential sourceFileId or sourceEnvelopeId).
    if (!fallbackSourceFileId) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Draft creation requires either templateId, sourceFileId, or a non-confidential sourceEnvelopeId',
      );
    }
    const file = await requireSignSourceFile(ctx, fallbackSourceFileId);
    await assertNonConfidentialFlowFile(ctx, file.id, file.storage_key);
    await assertSignSourceFileConfidentiality(ctx, {
      fileId: file.id,
      storageKey: file.storage_key,
      sourceKind,
      sourceId,
      envelopeCreatedAt: ctx.now,
      allowTemplate: false,
    });

    const env = await insertEnvelopeGuardingProjectAcceptance(sourceKind, () =>
      ctx.trx
        .insertInto('ludy_sign.envelope')
        .values({
          org_id: ctx.orgId,
          title: p.title,
          subject: p.subject ?? null,
          message: p.message ?? null,
          status: 'draft',
          routing_mode: p.routingMode,
          allow_delegation: p.allowDelegation,
          source_kind: sourceKind,
          source_id: sourceId,
          parent_envelope_id: parentEnvelopeId,
          relationship_kind: relationshipKind,
          source_file_id: file.id,
          source_storage_key: file.storage_key,
          source_generation: file.generation,
          source_sha256: file.sha256,
          inspect_status: 'pending',
          expires_at: expiresAt,
          auto_remind_before_expiry: reminderDefaults.auto_remind_before_expiry_default,
          ...envelopeCadenceColumnsOf(reminderDefaults),
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'status', 'version', 'source_sha256'])
        .executeTakeFirstOrThrow(),
    );

    if (p.recipients.length > 0) {
      try {
        await ctx.trx
          .insertInto('ludy_sign.signer')
          .values(
            p.recipients.map((r, idx) => {
              const email = r.email ? r.email.trim().toLowerCase() : null;
              return {
                org_id: ctx.orgId,
                envelope_id: env.id,
                role_key: r.roleKey,
                routing_order: r.routingOrder ?? idx + 1,
                signer_role: r.signerRole,
                role_label: r.roleLabel ?? (r.signerRole === 'cc' ? 'CC' : `Bên ký ${idx + 1}`),
                name: r.name,
                email,
                phone: r.phone ?? null,
                delivery_mode: email ? r.deliveryMode : 'link',
                require_email_otp: r.signerRole === 'cc' ? false : r.requireEmailOtp,
                user_id: null,
                status: 'waiting' as const,
                created_at: ctx.now,
                updated_at: ctx.now,
              };
            }),
          )
          .execute();
      } catch (err) {
        rethrowSignInvalidSigner(err);
      }
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: env.source_sha256,
      payloadJson: {
        routingMode: p.routingMode,
        sourceKind,
        ...(sourceId ? { sourceId } : {}),
        ...(parentEnvelopeId ? { parentEnvelopeId, relationshipKind } : {}),
        proposalId: ctx.proposalId,
        flowDraftOnly: true,
      },
      occurredAt: ctx.now,
    });

    await ctx.emit('sign.envelope.inspect_queued', { envelopeId: env.id });
    ctx.audit({
      envelopeId: env.id,
      sourceFileId: file.id,
      proposalId: ctx.proposalId,
      sourceKind,
      parentEnvelopeId,
      relationshipKind,
      flowDraftOnly: true,
    });
    return { envelopeId: env.id, status: 'draft', version: env.version };
  },
});

export const signFlowDraftCommands: SignCommandList = [
  signFlowProposeDraft,
  signEnvelopeDraftCreateApproved,
];
