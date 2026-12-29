// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Flows x eSign proposal-only draft contract action (#13686):
// - sign.flow.propose_draft (access: 'system', R0): twin of finance.flow.prepare_voucher.
//   Deterministically resolves template merge prefills / non-confidential source envelopes / CRM deal context
//   (100% functional with AI off) and returns a strict proposal payload.
// - sign.envelope_draft.create_approved (access: 'proposal', R2): twin of finance.einvoice_draft.create_approved.
//   Creates a DRAFT eSign envelope ONLY after single-card human approval.
//   NEVER auto-sends, NEVER auto-signs, NEVER mints signing tokens, NEVER modifies sealed envelopes.
// - CRITICAL CONFIDENTIALITY INVARIANT: NEVER reads, prefills, copies, or proposes drafts from
//   hr_contract, meeting_minutes, or private retained (retained_org_visible = false) envelopes or their files
//   (source, document, sealed, or certificate PDFs).
import { sql } from 'kysely';
import { z } from 'zod';
import { assertAutomationActor } from '@ludy/kernel';
import {
  SIGN_DOCX_MAX_VAR_VALUE_CHARS,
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
  SIGN_MAX_LINK_HOURS,
  actorLabelOfCtx,
  assertEsignQuotaForCreate,
  assertSignSourceFileConfidentiality,
  assertValidEnvelopeExpiry,
  getContextEsignQuota,
  parseDetectedTags,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  parseSharedSummary,
  requireSignSourceFile,
  rethrowSignInvalidSigner,
  serializeFieldCondition,
  serializeFieldFormula,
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

// Rejects any file (source, document, sealed, or certificate PDF) that belongs to an
// hr_contract, meeting_minutes, or private retained envelope in the org.
// Delegates to SECURITY DEFINER ludy_sign.is_confidential_flow_file() so caller RLS
// (meeting_minutes_select) cannot hide a private envelope link from a non-reader admin.
async function assertNonConfidentialFlowFile(
  ctx: CommandContext,
  fileId: string | null,
  storageKey?: string | null,
): Promise<void> {
  if (!fileId && !storageKey) return;
  const fid = fileId ?? null;
  const key = storageKey ?? null;
  const { rows } = await sql<{ restricted: boolean }>`
    SELECT ludy_sign.is_confidential_flow_file(
      ${ctx.orgId}::uuid,
      ${fid}::uuid,
      ${key}::text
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

export interface SignFlowSourceSignerCandidate {
  readonly roleKey: string | null;
  readonly signerRole: 'signer' | 'approver' | 'cc';
  readonly roleLabel: string;
  readonly routingOrder: number;
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly deliveryMode: 'email' | 'link';
  readonly requireEmailOtp: boolean;
}

export interface DeterministicSignFlowDraftFacts {
  readonly payload: SignFlowProposeDraftPayload;
  readonly templateTitle?: string | null | undefined;
  readonly templateRoutingMode?: 'sequential' | 'parallel' | undefined;
  readonly templateAllowDelegation?: boolean | undefined;
  readonly templateSubject?: string | null | undefined;
  readonly templateMessage?: string | null | undefined;
  readonly templateMergeVariables?: readonly string[] | undefined;
  readonly templateRoles?: ReadonlyArray<{
    readonly roleKey: string;
    readonly signerRole: 'signer' | 'approver' | 'cc';
    readonly roleLabel: string;
    readonly routingOrder: number;
    readonly deliveryMode: 'email' | 'link';
    readonly requireEmailOtp: boolean;
    readonly fixedUserId: string | null;
  }> | undefined;
  readonly sourceEnvelopeTitle?: string | null | undefined;
  readonly sourceEnvelopeStatus?: string | null | undefined;
  readonly sourceEnvelopeSourceKind?: string | null | undefined;
  readonly sourceEnvelopeSourceId?: string | null | undefined;
  readonly sourceEnvelopeFileId?: string | null | undefined;
  readonly sourceEnvelopeRoutingMode?: 'sequential' | 'parallel' | undefined;
  readonly sourceEnvelopeAllowDelegation?: boolean | undefined;
  readonly sourceEnvelopeRecipients?: readonly SignFlowDraftRecipient[] | undefined;
  readonly sourceEnvelopeSigners?: readonly SignFlowSourceSignerCandidate[] | undefined;
  readonly party?: {
    readonly id: string;
    readonly name: string;
    readonly taxCode: string | null;
    readonly address: string | null;
    readonly email: string | null;
    readonly phone: string | null;
  } | null | undefined;
  readonly dealAmount?: string | null | undefined;
  readonly dealCurrency?: string | null | undefined;
  readonly quoteTotal?: string | null | undefined;
  readonly quoteCurrency?: string | null | undefined;
  readonly quoteIsExplicit?: boolean | undefined;
}

// Pure deterministic draft prefill builder (100% functional with AI off).
// Money values are strictly processed as decimal strings via decimal.js (money()).
// Internal renewalBrief stays strictly on the proposal / Approval Inbox card and is NEVER
// appended to envelope.message (which is sent externally to signers).
export function buildDeterministicSignFlowDraftPayload(
  facts: DeterministicSignFlowDraftFacts,
): SignEnvelopeDraftCreateApprovedPayload {
  const { payload } = facts;

  if (payload.sourceKind !== undefined) {
    assertAllowedFlowSourceKind(payload.sourceKind);
  }
  if (facts.sourceEnvelopeSourceKind !== undefined && facts.sourceEnvelopeSourceKind !== null) {
    assertAllowedFlowSourceKind(facts.sourceEnvelopeSourceKind);
  }

  // Renewals default to standalone/null (lineage is preserved via parent_envelope_id), matching
  // sign.envelope.create_followup unless the flow step explicitly sets a source.
  const effectiveSourceKind: SignFlowAllowedSourceKind =
    payload.sourceKind !== undefined
      ? assertAllowedFlowSourceKind(payload.sourceKind)
      : payload.quoteId
        ? 'crm_quote'
        : payload.salesOrderId
          ? 'crm_order'
          : 'standalone';

  if (effectiveSourceKind === 'crm_quote') {
    if (payload.salesOrderId != null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'salesOrderId cannot be combined with crm_quote draft proposal',
      );
    }
    if (payload.sourceId === null && payload.quoteId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Explicit null sourceId conflicts with quoteId for crm_quote draft proposal',
      );
    }
    if (
      payload.quoteId &&
      payload.sourceId &&
      payload.quoteId.toLowerCase() !== payload.sourceId.toLowerCase()
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Conflicting quoteId and sourceId for crm_quote draft proposal',
      );
    }
  } else if (effectiveSourceKind === 'crm_order') {
    if (payload.quoteId != null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'quoteId cannot be combined with crm_order draft proposal',
      );
    }
    if (payload.sourceId === null && payload.salesOrderId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Explicit null sourceId conflicts with salesOrderId for crm_order draft proposal',
      );
    }
    if (
      payload.salesOrderId &&
      payload.sourceId &&
      payload.salesOrderId.toLowerCase() !== payload.sourceId.toLowerCase()
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Conflicting salesOrderId and sourceId for crm_order draft proposal',
      );
    }
  } else if (effectiveSourceKind === 'standalone') {
    if (
      payload.sourceId != null ||
      payload.quoteId != null ||
      payload.salesOrderId != null
    ) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Standalone draft proposals cannot specify sourceId, quoteId, or salesOrderId',
      );
    }
  } else if (effectiveSourceKind === 'project_acceptance') {
    if (payload.quoteId != null || payload.salesOrderId != null) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'project_acceptance draft proposals cannot specify quoteId or salesOrderId',
      );
    }
  }

  const rawSourceId =
    effectiveSourceKind === 'crm_quote'
      ? (payload.quoteId ?? payload.sourceId ?? null)
      : effectiveSourceKind === 'crm_order'
        ? (payload.salesOrderId ?? payload.sourceId ?? null)
        : (payload.sourceId ?? null);
  const effectiveSourceId =
    effectiveSourceKind === 'standalone'
      ? null
      : (rawSourceId ? rawSourceId.toLowerCase() : null);

  if (!payload.templateId && payload.mergeValues && Object.keys(payload.mergeValues).length > 0) {
    throw new DomainError(
      'SIGN_MERGE_NO_SOURCE_DOCX',
      422,
      'mergeValues is only supported for template-based draft proposals with a source Word (.docx) document',
    );
  }

  // Price precedence: (1) explicit quote, (2) explicit deal, (3) inferred quote from source envelope
  // (only when sourceKind was not explicitly set and no other source kind was selected).
  // Always pair currency with whichever record supplied the amount.
  const quoteVal = formatDecimalAmountSafe(facts.quoteTotal);
  const dealVal = formatDecimalAmountSafe(facts.dealAmount);
  const quoteIsExplicit =
    effectiveSourceKind === 'crm_quote'
      ? (facts.quoteIsExplicit ?? Boolean(payload.quoteId || payload.sourceId))
      : false;
  const allowInferredQuote =
    payload.sourceKind === undefined && effectiveSourceKind === 'standalone';
  let contractValue: string | null = null;
  let currencyRaw: string | null = null;
  if (quoteIsExplicit && quoteVal !== null) {
    contractValue = quoteVal;
    currencyRaw = facts.quoteCurrency ?? null;
  } else if (dealVal !== null) {
    contractValue = dealVal;
    currencyRaw = facts.dealCurrency ?? null;
  } else if (allowInferredQuote && quoteVal !== null) {
    contractValue = quoteVal;
    currencyRaw = facts.quoteCurrency ?? null;
  }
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

  // Keep envelope.message strictly external-safe (template or explicit message only; never internal renewalBrief).
  const baseMessage =
    payload.message !== undefined
      ? payload.message
      : facts.templateMessage ?? null;
  const cleanMessage = baseMessage ? baseMessage.slice(0, 5000) : null;

  // Merge variables: explicit caller values win; deterministic defaults fill known template keys only,
  // strictly capped at SIGN_DOCX_MAX_VAR_VALUE_CHARS (500).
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
  };

  let mergeValues: Record<string, string> | undefined;
  if (allowedMergeVars.size > 0 || (payload.mergeValues && Object.keys(payload.mergeValues).length > 0)) {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(candidateDefaults)) {
      if (v !== null && allowedMergeVars.has(k)) {
        merged[k] = v.slice(0, SIGN_DOCX_MAX_VAR_VALUE_CHARS);
      }
    }
    if (payload.mergeValues) {
      for (const [k, v] of Object.entries(payload.mergeValues)) {
        merged[k] = stripControlChars(v).slice(0, SIGN_DOCX_MAX_VAR_VALUE_CHARS);
      }
    }
    if (Object.keys(merged).length > 0) {
      mergeValues = merged;
    }
  }

  let recipients: SignFlowDraftRecipient[] = [];
  if (payload.recipients && payload.recipients.length > 0) {
    recipients = payload.recipients.slice(0, SIGN_MAX_SIGNERS);
  } else if (facts.sourceEnvelopeSigners && facts.sourceEnvelopeSigners.length > 0) {
    const srcSigners = facts.sourceEnvelopeSigners.slice(0, SIGN_MAX_SIGNERS);
    if (payload.templateId && facts.templateRoles && facts.templateRoles.length > 0) {
      // Never invent positional role keys against a template (prevents mapping customer into fixed Bên A role).
      const tplRoleByKey = new Map(facts.templateRoles.map((r) => [r.roleKey, r]));
      const usedRoleKeys = new Set<string>();
      const matched: SignFlowDraftRecipient[] = [];
      const unmatched: SignFlowSourceSignerCandidate[] = [];
      for (const s of srcSigners) {
        const storedKey = s.roleKey && s.roleKey.trim().length > 0 ? s.roleKey.trim() : null;
        const tplRole = storedKey ? tplRoleByKey.get(storedKey) : undefined;
        if (tplRole && tplRole.signerRole === s.signerRole && !usedRoleKeys.has(tplRole.roleKey)) {
          usedRoleKeys.add(tplRole.roleKey);
          matched.push({
            roleKey: tplRole.roleKey,
            signerRole: s.signerRole,
            roleLabel: tplRole.roleLabel,
            routingOrder: tplRole.routingOrder,
            name: s.name,
            email: s.email,
            phone: s.phone,
            deliveryMode: s.deliveryMode,
            requireEmailOtp: s.signerRole === 'cc' ? false : Boolean(s.requireEmailOtp || tplRole.requireEmailOtp),
          });
        } else {
          unmatched.push(s);
        }
      }
      const openUnmatchedRoles = facts.templateRoles.filter(
        (r) => !usedRoleKeys.has(r.roleKey) && r.signerRole !== 'cc' && r.fixedUserId === null,
      );
      if (unmatched.length === 1 && openUnmatchedRoles.length === 1 && unmatched[0]!.signerRole === openUnmatchedRoles[0]!.signerRole) {
        const s = unmatched[0]!;
        const r = openUnmatchedRoles[0]!;
        matched.push({
          roleKey: r.roleKey,
          signerRole: r.signerRole,
          roleLabel: r.roleLabel,
          routingOrder: r.routingOrder,
          name: s.name,
          email: s.email,
          phone: s.phone,
          deliveryMode: s.deliveryMode,
          requireEmailOtp: Boolean(s.requireEmailOtp || r.requireEmailOtp),
        });
      } else if (unmatched.length > 0) {
        throw new DomainError(
          'SIGN_RECIPIENT_MAPPING_AMBIGUOUS',
          422,
          'Source envelope signers do not unambiguously match template roles; specify recipients explicitly',
        );
      }
      recipients = matched;
    } else if (payload.templateId && facts.templateRoles && facts.templateRoles.length === 0) {
      // Zero-role template: keep recipients empty instead of inventing positional role keys (e.g. r1).
      recipients = [];
    } else {
      // Non-template renewal: keep stored keys, invent collision-free keys only for null keys.
      const usedKeys = new Set<string>();
      for (const s of srcSigners) {
        if (s.roleKey && s.roleKey.trim().length > 0) usedKeys.add(s.roleKey.trim());
      }
      let nextIdx = 1;
      const allocateKey = (): string => {
        while (usedKeys.has(`r${nextIdx}`)) nextIdx += 1;
        const key = `r${nextIdx}`;
        usedKeys.add(key);
        nextIdx += 1;
        return key;
      };
      recipients = srcSigners.map((s) => ({
        roleKey: s.roleKey && s.roleKey.trim().length > 0 ? s.roleKey.trim() : allocateKey(),
        signerRole: s.signerRole,
        roleLabel: s.roleLabel,
        routingOrder: s.routingOrder,
        name: s.name,
        email: s.email,
        phone: s.phone,
        deliveryMode: s.deliveryMode,
        requireEmailOtp: s.signerRole === 'cc' ? false : s.requireEmailOtp,
      }));
    }
  } else if (facts.sourceEnvelopeRecipients && facts.sourceEnvelopeRecipients.length > 0) {
    recipients = facts.sourceEnvelopeRecipients.slice(0, SIGN_MAX_SIGNERS);
  } else if (facts.party && partyName) {
    const cleanEmail = cleanSingleLine(facts.party.email, 254);
    const emailCheck = cleanEmail ? z.email().max(254).safeParse(cleanEmail.toLowerCase()) : null;
    const validEmail = emailCheck?.success ? emailCheck.data : null;
    const openRoles = (facts.templateRoles ?? []).filter(
      (r) => r.signerRole !== 'cc' && r.fixedUserId === null,
    );
    if (facts.templateRoles && openRoles.length !== 1) {
      if (openRoles.length > 1) {
        throw new DomainError(
          'SIGN_RECIPIENT_MAPPING_AMBIGUOUS',
          422,
          'Template has multiple open signer roles; specify recipients explicitly',
        );
      }
      // Zero-role templates and templates with no open non-CC role keep recipients empty
      // rather than synthesizing an invalid 'r1' roleKey.
      recipients = [];
    } else {
      const targetRole = openRoles[0];
      const deliveryMode =
        targetRole?.deliveryMode === 'link' ? 'link' : validEmail ? 'email' : 'link';
      recipients = [
        {
          roleKey: targetRole?.roleKey ?? 'r1',
          signerRole: targetRole?.signerRole ?? 'signer',
          roleLabel: targetRole?.roleLabel ?? 'Bên ký',
          routingOrder: targetRole?.routingOrder ?? 1,
          name: partyName,
          email: validEmail,
          phone: null,
          deliveryMode,
          requireEmailOtp: Boolean(targetRole?.requireEmailOtp),
        },
      ];
    }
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
    message: cleanMessage,
    renewalBrief,
    relationshipKind: effectiveRelationship,
    // Preserve undefined when omitted so template expires_in_hours / org default_expiry_days apply.
    ...(payload.expiresAt !== undefined ? { expiresAt: payload.expiresAt } : {}),
    routingMode: facts.templateRoutingMode ?? facts.sourceEnvelopeRoutingMode ?? 'sequential',
    allowDelegation: facts.templateAllowDelegation ?? facts.sourceEnvelopeAllowDelegation ?? false,
    recipients,
    ...(mergeValues ? { mergeValues } : {}),
    partyId: facts.party?.id ?? null,
    dealId: payload.dealId ?? null,
    contractValue,
    currency,
  };

  const parsed = zSignEnvelopeDraftCreateApprovedPayload.safeParse(built);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Invalid eSign draft proposal payload');
  }
  return parsed.data;
}

async function assertAppEnabled(ctx: CommandContext, appKey: 'sign' | 'crm'): Promise<boolean> {
  const { rows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, ${appKey}) AS enabled
  `.execute(ctx.trx);
  return Boolean(rows[0]?.enabled);
}

async function assertSignAppEnabled(ctx: CommandContext): Promise<void> {
  if (!(await assertAppEnabled(ctx, 'sign'))) {
    throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Ký kết (eSign) chưa được bật cho công ty này', {
      module: 'sign',
    });
  }
}

interface TemplateRoleRow {
  readonly id: string;
  readonly role_key: string;
  readonly signer_role: 'signer' | 'approver' | 'cc';
  readonly role_label: string;
  readonly routing_order: number;
  readonly delivery_mode: 'email' | 'link';
  readonly require_email_otp: boolean;
  readonly fixed_user_id: string | null;
}

interface ResolvedTemplateRole {
  readonly templateRoleId: string;
  readonly roleKey: string;
  readonly routingOrder: number;
  readonly signerRole: 'signer' | 'approver' | 'cc';
  readonly roleLabel: string;
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly deliveryMode: 'email' | 'link';
  readonly requireEmailOtp: boolean;
  readonly userId: string | null;
}

// Indexes non-CC recipients by normalized email, excluding any email shared by
// multiple non-CC recipients so fallback lookup never binds an ambiguous signer.
export function buildUnambiguousSignerEmailMap(
  recipients: readonly SignFlowDraftRecipient[],
): Map<string, SignFlowDraftRecipient> {
  const byEmail = new Map<string, SignFlowDraftRecipient>();
  const ambiguous = new Set<string>();
  for (const r of recipients) {
    if (r.signerRole === 'cc') continue;
    const email = r.email ? r.email.trim().toLowerCase() : '';
    if (!email) continue;
    if (ambiguous.has(email)) continue;
    if (byEmail.has(email)) {
      byEmail.delete(email);
      ambiguous.add(email);
      continue;
    }
    byEmail.set(email, r);
  }
  return byEmail;
}

// Mirrors sign.template.instantiate role resolution: keeps fixed_user_id member bindings,
// template delivery_mode, require_email_otp, and refuses missing non-CC roles.
async function resolveTemplateRolesStrict(
  ctx: CommandContext,
  roles: readonly TemplateRoleRow[],
  recipients: readonly SignFlowDraftRecipient[],
): Promise<ResolvedTemplateRole[]> {
  const roleByKey = new Map(roles.map((r) => [r.role_key, r]));
  const recipientByKey = new Map<string, SignFlowDraftRecipient>();
  for (const rec of recipients) {
    if (!roleByKey.has(rec.roleKey)) {
      throw new DomainError('SIGN_UNKNOWN_ROLE_KEY', 422, `Unknown template roleKey ${rec.roleKey}`);
    }
    if (recipientByKey.has(rec.roleKey)) {
      throw new DomainError('SIGN_DUPLICATE_ROLE_KEY', 422, `Duplicate recipient for roleKey ${rec.roleKey}`);
    }
    recipientByKey.set(rec.roleKey, rec);
  }

  const fixedUserIds = Array.from(
    new Set(roles.filter((r) => r.signer_role !== 'cc' && r.fixed_user_id).map((r) => r.fixed_user_id!)),
  );
  const fixedProfiles = new Map<string, { displayName: string | null; email: string | null }>();
  if (fixedUserIds.length > 0) {
    const activeWriters = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'in', fixedUserIds)
      .where('role', 'in', ['owner', 'admin', 'member'])
      .execute();
    const activeSet = new Set(activeWriters.map((m) => m.user_id));
    if (ctx.actor.type === 'system') {
      const { rows: emailRows } = await sql<{ user_id: string; email: string | null }>`
        SELECT user_id, email FROM ludy_kernel.member_emails(${fixedUserIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of emailRows) {
        if (activeSet.has(p.user_id)) {
          fixedProfiles.set(p.user_id, {
            displayName: null,
            email: p.email ? p.email.trim().toLowerCase() : null,
          });
        }
      }
    } else {
      const { rows: profileRows } = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
        SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${fixedUserIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of profileRows) {
        if (activeSet.has(p.user_id)) {
          fixedProfiles.set(p.user_id, {
            displayName: p.display_name ? p.display_name.trim() : null,
            email: p.email ? p.email.trim().toLowerCase() : null,
          });
        }
      }
    }
    for (const uid of fixedUserIds) {
      if (!fixedProfiles.has(uid)) {
        throw new DomainError(
          'SIGN_INVALID_SIGNER',
          422,
          `Assigned member ${uid} is no longer an active writer in this organization`,
        );
      }
    }
  }

  return roles.flatMap((role): ResolvedTemplateRole[] => {
    const fixedProfile =
      role.signer_role !== 'cc' && role.fixed_user_id
        ? fixedProfiles.get(role.fixed_user_id)
        : undefined;
    const rec = recipientByKey.get(role.role_key);
    if (!rec && !fixedProfile) {
      if (role.signer_role !== 'cc') {
        throw new DomainError(
          'SIGN_RECIPIENT_REQUIRED',
          422,
          `Recipient is required for role ${role.role_label} (${role.role_key})`,
        );
      }
      return [];
    }
    const deliveryMode = rec?.deliveryMode ?? role.delivery_mode;
    const requireEmailOtp =
      role.signer_role === 'cc' ? false : Boolean(role.require_email_otp || rec?.requireEmailOtp);
    if (fixedProfile) {
      const suppliedEmail = rec?.email ? rec.email.trim().toLowerCase() : null;
      if (suppliedEmail && fixedProfile.email && suppliedEmail !== fixedProfile.email) {
        throw new DomainError(
          'SIGN_INVALID_SIGNER',
          422,
          `Recipient email does not match assigned member for role ${role.role_label}`,
        );
      }
      const boundEmail = fixedProfile.email ?? null;
      if ((deliveryMode === 'email' || requireEmailOtp) && !boundEmail) {
        throw new DomainError(
          'SIGN_EMAIL_REQUIRED',
          422,
          `Email address is required for role ${role.role_label}`,
        );
      }
      const boundName =
        fixedProfile.displayName ||
        role.role_label.trim() ||
        (boundEmail ? boundEmail.split('@')[0] : null) ||
        'Signer';
      return [
        {
          templateRoleId: role.id,
          roleKey: role.role_key,
          routingOrder: role.routing_order,
          signerRole: role.signer_role,
          roleLabel: role.role_label,
          name: boundName.slice(0, 200),
          email: boundEmail,
          phone: null,
          deliveryMode,
          requireEmailOtp,
          userId: role.fixed_user_id!,
        },
      ];
    }
    const email = rec!.email ? rec!.email.trim().toLowerCase() : null;
    if ((deliveryMode === 'email' || requireEmailOtp) && !email) {
      throw new DomainError(
        'SIGN_EMAIL_REQUIRED',
        422,
        `Email address is required for role ${role.role_label}`,
      );
    }
    return [
      {
        templateRoleId: role.id,
        roleKey: role.role_key,
        routingOrder: role.routing_order,
        signerRole: role.signer_role,
        roleLabel: role.role_label,
        name: rec!.name,
        email,
        phone: rec!.phone ?? null,
        deliveryMode,
        requireEmailOtp,
        userId: null,
      },
    ];
  });
}

// System-actor preparer command: exact twin of finance.flow.prepare_voucher.
// Validates confidentiality invariants, checks required template roles & DOCX provenance,
// resolves deterministic template merge prefills, and returns a strict proposal payload.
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
    // Uses kernel's worker/system-safe actor check (never reads user_account directly from tenant role).
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin', 'member']);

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
      source_file_id: string | null;
      source_storage_key: string | null;
      routing_mode: 'sequential' | 'parallel';
      allow_delegation: boolean;
      title: string;
    } | null = null;
    let sourceEnvelopeSigners: SignFlowSourceSignerCandidate[] = [];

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
      if (envRow.source_file_id || envRow.source_storage_key) {
        await assertNonConfidentialFlowFile(ctx, envRow.source_file_id, envRow.source_storage_key);
      }
      if (!p.templateId) {
        const extraDocs = await ctx.trx
          .selectFrom('ludy_sign.envelope_document')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', envRow.id)
          .limit(2)
          .execute();
        if (extraDocs.length > 1) {
          throw new DomainError(
            'SIGN_MULTIDOC_RENEWAL_REQUIRES_TEMPLATE',
            422,
            'Multi-document source envelopes require a template for flow draft renewal so no documents are dropped',
          );
        }
      }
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
        sourceEnvelopeSigners = signerRows.map((s) => ({
          roleKey: s.role_key ?? null,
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
      hasSourceDocx: boolean;
      roles: TemplateRoleRow[];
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
          'source_docx_file_id',
          'source_docx_storage_key',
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
      await assertNonConfidentialFlowFile(ctx, tpl.source_docx_file_id, tpl.source_docx_storage_key);

      const tdDocs = await ctx.trx
        .selectFrom('ludy_sign.template_document')
        .select([
          'file_id',
          'storage_key',
          'source_docx_file_id',
          'source_docx_storage_key',
          'merge_variables_json',
          'inspect_status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', tpl.id)
        .execute();
      const mergeSet = new Set(parseMergeVars(tpl.merge_variables_json));
      let hasSourceDocx = tpl.source_docx_file_id !== null;
      for (const td of tdDocs) {
        if (td.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template document PDF failed inspection');
        }
        await assertNonConfidentialFlowFile(ctx, td.file_id, td.storage_key);
        await assertNonConfidentialFlowFile(ctx, td.source_docx_file_id, td.source_docx_storage_key);
        if (td.source_docx_file_id !== null) hasSourceDocx = true;
        for (const v of parseMergeVars(td.merge_variables_json)) mergeSet.add(v);
      }

      if (p.mergeValues && Object.keys(p.mergeValues).length > 0 && !hasSourceDocx) {
        throw new DomainError(
          'SIGN_MERGE_NO_SOURCE_DOCX',
          422,
          'Template does not retain a source Word (.docx) document for merge rendering',
        );
      }
      if (p.mergeValues) {
        for (const varKey of Object.keys(p.mergeValues)) {
          if (!mergeSet.has(varKey)) {
            throw new DomainError(
              'SIGN_INVALID_MERGE_VARIABLE',
              422,
              `Unknown merge variable key: ${varKey}`,
            );
          }
        }
      }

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

      tplMeta = {
        id: tpl.id,
        title: tpl.title,
        routing_mode: tpl.routing_mode,
        allow_delegation: tpl.allow_delegation,
        subject: tpl.subject,
        message: tpl.message,
        mergeVariables: [...mergeSet],
        hasSourceDocx,
        roles: tplRoles,
      };
    }

    // 3. Validate explicit sourceFileId (if provided).
    if (p.sourceFileId) {
      const file = await requireSignSourceFile(ctx, p.sourceFileId);
      await assertNonConfidentialFlowFile(ctx, file.id, file.storage_key);
    }

    // 4. Read kernel-resolved CRM context (no direct cross-module ludy_crm SQL in modules/sign).
    const crmCtx = input.crmContext;
    const partyId: string | null = crmCtx?.partyId ?? p.partyId ?? null;
    const dealAmount: string | null = crmCtx?.dealAmount ?? null;
    const dealCurrency: string | null = crmCtx?.dealCurrency ?? null;
    const quoteTotal: string | null = crmCtx?.quoteTotal ?? null;
    const quoteCurrency: string | null = crmCtx?.quoteCurrency ?? null;
    const quoteIsExplicit: boolean =
      crmCtx?.quoteIsExplicit ?? Boolean(p.quoteId || (p.sourceKind === 'crm_quote' && p.sourceId));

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
      templateRoles: tplMeta?.roles.map((r) => ({
        roleKey: r.role_key,
        signerRole: r.signer_role,
        roleLabel: r.role_label,
        routingOrder: r.routing_order,
        deliveryMode: r.delivery_mode,
        requireEmailOtp: r.require_email_otp,
        fixedUserId: r.fixed_user_id,
      })),
      sourceEnvelopeTitle: sourceEnvMeta?.title ?? null,
      sourceEnvelopeStatus: sourceEnvMeta?.status ?? null,
      sourceEnvelopeSourceKind: sourceEnvMeta?.source_kind ?? null,
      sourceEnvelopeSourceId: sourceEnvMeta?.source_id ?? null,
      sourceEnvelopeFileId: sourceEnvMeta?.source_file_id ?? null,
      sourceEnvelopeRoutingMode: sourceEnvMeta?.routing_mode,
      sourceEnvelopeAllowDelegation: sourceEnvMeta?.allow_delegation,
      sourceEnvelopeSigners,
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
      quoteIsExplicit,
    });

    if (preparedPayload.sourceKind !== 'standalone' && !preparedPayload.sourceId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Linked draft envelopes require sourceId',
      );
    }

    // Validate template role bindings strictly at proposal time so broken proposals are never queued.
    if (tplMeta) {
      await resolveTemplateRolesStrict(ctx, tplMeta.roles, preparedPayload.recipients);
    } else if (!preparedPayload.sourceFileId) {
      throw new DomainError(
        'SIGN_INVALID_SOURCE',
        422,
        'Non-template draft requires a source file',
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
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', [
      'org_id',
      'envelope_id',
      'round',
      'step_order',
      'approver_user_id',
      'status',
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
      if (guardRow.source_file_id || guardRow.source_storage_key) {
        await assertNonConfidentialFlowFile(ctx, guardRow.source_file_id, guardRow.source_storage_key);
      }
      if (guardRow.status === 'completed') {
        parentEnvelopeId = guardRow.id;
        relationshipKind = relationshipKind ?? 'renewal';
      } else {
        relationshipKind = null;
      }
      if (!p.templateId && !fallbackSourceFileId) {
        const extraDocs = await ctx.trx
          .selectFrom('ludy_sign.envelope_document')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', guardRow.id)
          .limit(2)
          .execute();
        if (extraDocs.length > 1) {
          throw new DomainError(
            'SIGN_MULTIDOC_RENEWAL_REQUIRES_TEMPLATE',
            422,
            'Multi-document source envelopes require a template for flow draft renewal so no documents are dropped',
          );
        }
        fallbackSourceFileId = guardRow.source_file_id;
      }
    } else {
      relationshipKind = null;
    }

    const reminderDefaults = await readOrgReminderDefaults(ctx.trx, ctx.orgId);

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
      await assertNonConfidentialFlowFile(ctx, tpl.source_docx_file_id, tpl.source_docx_storage_key);

      const expiresAt =
        p.expiresAt !== undefined
          ? p.expiresAt
            ? new Date(p.expiresAt)
            : null
          : tpl.expires_in_hours
            ? new Date(ctx.now.getTime() + Math.min(tpl.expires_in_hours, SIGN_MAX_LINK_HOURS) * 3_600_000)
            : resolveDefaultEnvelopeExpiry(undefined, reminderDefaults.default_expiry_days, ctx.now);
      if (p.expiresAt !== undefined) {
        assertValidEnvelopeExpiry(expiresAt, ctx.now);
      }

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
          'source_docx_storage_key',
          'source_docx_generation',
          'source_docx_sha256',
          'merge_variables_json',
          'detected_tags_json',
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
                source_docx_storage_key: tpl.source_docx_storage_key,
                source_docx_generation: tpl.source_docx_generation,
                source_docx_sha256: tpl.source_docx_sha256,
                merge_variables_json: tpl.merge_variables_json,
                detected_tags_json: tpl.detected_tags_json,
                inspect_status: tpl.inspect_status,
              },
            ];

      for (const d of docs) {
        if (d.inspect_status === 'failed') {
          throw new DomainError('SIGN_INSPECT_FAILED', 409, 'Template document PDF failed inspection');
        }
        await assertNonConfidentialFlowFile(ctx, d.file_id, d.storage_key);
        await assertNonConfidentialFlowFile(ctx, d.source_docx_file_id, d.source_docx_storage_key);
      }

      const mergeEntries = p.mergeValues ? Object.entries(p.mergeValues) : [];
      const anySourceDocx = docs.some((d) => d.source_docx_file_id !== null);
      if (mergeEntries.length > 0 && !anySourceDocx) {
        throw new DomainError(
          'SIGN_MERGE_NO_SOURCE_DOCX',
          422,
          'Template does not retain a source Word (.docx) document for merge rendering',
        );
      }
      if (mergeEntries.length > 0) {
        const validMergeVars = new Set<string>(parseMergeVars(tpl.merge_variables_json));
        for (const d of docs) {
          for (const v of parseMergeVars(d.merge_variables_json)) validMergeVars.add(v);
        }
        for (const [varKey] of mergeEntries) {
          if (!validMergeVars.has(varKey)) {
            throw new DomainError(
              'SIGN_INVALID_MERGE_VARIABLE',
              422,
              `Unknown merge variable key: ${varKey}`,
            );
          }
        }
      }

      const docSpecs = docs.map((d) => {
        const docVars = parseMergeVars(d.merge_variables_json);
        const detectedTags = parseDetectedTags(d.detected_tags_json, null);
        const needsDocxMerge = Boolean(
          d.source_docx_file_id &&
            d.source_docx_storage_key &&
            d.source_docx_generation &&
            d.source_docx_sha256 &&
            (docVars.length > 0 || (docs.length === 1 && mergeEntries.length > 0)),
        );
        return { ...d, detectedTags, needsDocxMerge };
      });
      const anyNeedsDocxMerge = docSpecs.some((d) => d.needsDocxMerge);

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

      const resolvedRoles = await resolveTemplateRolesStrict(ctx, tplRoles, p.recipients);

      const defaultApprovers = await ctx.trx
        .selectFrom('ludy_sign.template_approver')
        .select(['step_order', 'approver_user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('template_id', '=', tpl.id)
        .orderBy('step_order', 'asc')
        .execute();

      const firstDoc = docSpecs[0]!;
      const inheritedSummary = parseSharedSummary(tpl.shared_summary_json, tpl.page_count);
      const inheritedShareFlag = Boolean(tpl.share_summary_with_signers && inheritedSummary !== null);
      const pendingMerge = anyNeedsDocxMerge ? JSON.stringify(p.mergeValues ?? {}) : null;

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
          docSpecs.map((d) => ({
            org_id: ctx.orgId,
            envelope_id: env.id,
            doc_index: d.doc_index,
            title: docSpecs.length === 1 ? p.title : d.title,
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

      const pendingDocxMergeDocs = docSpecs
        .filter((d) => d.needsDocxMerge)
        .flatMap((d) => {
          const documentId = docIdByIndex.get(d.doc_index);
          if (!documentId) return [];
          return [
            {
              documentId,
              docIndex: d.doc_index,
              sourceDocxFileId: d.source_docx_file_id!,
              sourceDocxStorageKey: d.source_docx_storage_key!,
              sourceDocxGeneration: d.source_docx_generation!,
              sourceDocxSha256: d.source_docx_sha256!,
            },
          ];
        });
      const pendingDocxMergeDocIds = pendingDocxMergeDocs.map((d) => d.documentId);

      const signerIdByTplRoleId = new Map<string, string>();
      if (resolvedRoles.length > 0) {
        try {
          const inserted = await ctx.trx
            .insertInto('ludy_sign.signer')
            .values(
              resolvedRoles.map((r) => ({
                org_id: ctx.orgId,
                envelope_id: env.id,
                role_key: r.roleKey,
                routing_order: r.routingOrder,
                signer_role: r.signerRole,
                role_label: r.roleLabel,
                name: r.name,
                email: r.email,
                phone: r.phone,
                delivery_mode: r.deliveryMode,
                require_email_otp: r.requireEmailOtp,
                user_id: r.userId,
                status: 'waiting' as const,
                created_at: ctx.now,
                updated_at: ctx.now,
              })),
            )
            .returning(['id'])
            .execute();
          resolvedRoles.forEach((r, idx) => {
            if (inserted[idx]) signerIdByTplRoleId.set(r.templateRoleId, inserted[idx]!.id);
          });
        } catch (err) {
          rethrowSignInvalidSigner(err);
        }
      }

      // Preserve mandatory round-0 internal pre-send approvers configured on the template.
      if (defaultApprovers.length > 0) {
        const approverIds = defaultApprovers.map((a) => a.approver_user_id);
        const { rows: activeMembers } = await sql<{ user_id: string; role: string }>`
          SELECT user_id, role
          FROM ludy_sign.active_member_roles_for_users(${ctx.orgId}::uuid, ${approverIds}::uuid[])
        `.execute(ctx.trx);
        const memberRoleMap = new Map(activeMembers.map((m) => [m.user_id, m.role]));
        for (const a of defaultApprovers) {
          if (!memberRoleMap.has(a.approver_user_id)) {
            throw new DomainError(
              'SIGN_APPROVAL_INVALID_APPROVER',
              422,
              'Default template approver is no longer an active non-viewer organization member',
            );
          }
        }
        await ctx.trx
          .insertInto('ludy_sign.envelope_approval_step')
          .values(
            defaultApprovers.map((a) => ({
              org_id: ctx.orgId,
              envelope_id: env.id,
              round: 0,
              step_order: a.step_order,
              approver_user_id: a.approver_user_id,
              status: 'configured' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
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
            options_json: parseFieldOptions(f.options_json)
              ? JSON.stringify(parseFieldOptions(f.options_json))
              : null,
            field_key: f.field_key,
            condition_json: serializeFieldCondition(f.field_type, parseFieldCondition(f.condition_json)),
            formula_json: serializeFieldFormula(f.field_type, parseFieldFormula(f.formula_json)),
            validation_json: serializeFieldValidation(f.field_type, parseFieldValidation(f.validation_json)),
            created_at: ctx.now,
            updated_at: ctx.now,
          },
        ];
      });
      if (fieldsToInsert.length > 0) {
        await ctx.trx.insertInto('ludy_sign.field').values(fieldsToInsert).execute();
      }

      const preMergeDetectedTagsByDoc = Object.fromEntries(
        docSpecs.map((d) => [String(d.doc_index), d.detectedTags]),
      );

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
          documentCount: docSpecs.length,
          preMergeDetectedTagsByDoc,
          ...(docSpecs.length === 1 ? { preMergeDetectedTags: docSpecs[0]!.detectedTags } : {}),
          ...(parentEnvelopeId ? { parentEnvelopeId, relationshipKind } : {}),
          ...(anyNeedsDocxMerge
            ? { pendingDocxMerge: true, pendingDocxMergeDocIds, pendingDocxMergeDocs }
            : {}),
          proposalId: ctx.proposalId,
          flowDraftOnly: true,
        },
        occurredAt: ctx.now,
      });

      for (const d of docSpecs) {
        const envDocId = docIdByIndex.get(d.doc_index);
        if (d.needsDocxMerge) {
          await ctx.emit('sign.docx_merge.queued', {
            envelopeId: env.id,
            templateId: tpl.id,
            ...(envDocId ? { documentId: envDocId, docIndex: d.doc_index } : {}),
            sourceDocxFileId: d.source_docx_file_id!,
            sourceDocxStorageKey: d.source_docx_storage_key!,
            sourceDocxGeneration: d.source_docx_generation!,
            sourceDocxSha256: d.source_docx_sha256!,
            createdBy: userId,
          });
        } else if (docSpecs.length === 1) {
          await ctx.emit('sign.envelope.inspect_queued', { envelopeId: env.id });
        } else if (envDocId) {
          await ctx.emit('sign.envelope.document_inspect_queued', {
            envelopeId: env.id,
            documentId: envDocId,
          });
        }
      }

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
        'SIGN_INVALID_SOURCE',
        422,
        'Draft creation requires either templateId, sourceFileId, or a non-confidential sourceEnvelopeId with a source file',
      );
    }
    const expiresAt = resolveDefaultEnvelopeExpiry(
      p.expiresAt,
      reminderDefaults.default_expiry_days,
      ctx.now,
    );
    if (p.expiresAt !== undefined) {
      assertValidEnvelopeExpiry(expiresAt, ctx.now);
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
    if (p.mergeValues && Object.keys(p.mergeValues).length > 0) {
      throw new DomainError(
        'SIGN_MERGE_NO_SOURCE_DOCX',
        422,
        'mergeValues is only supported for template-based draft proposals with a source Word (.docx) document',
      );
    }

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
      // Restore fixed internal member user_id bindings when renewing a non-template source envelope.
      const boundUserByRoleKey = new Map<string, string>();
      if (p.sourceEnvelopeId) {
        const srcSigners = await ctx.trx
          .selectFrom('ludy_sign.signer')
          .select(['role_key', 'signer_role', 'user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', p.sourceEnvelopeId)
          .execute();
        const candidateIds = Array.from(
          new Set(
            srcSigners
              .filter((s) => s.signer_role !== 'cc' && s.user_id !== null)
              .map((s) => s.user_id!),
          ),
        );
        if (candidateIds.length > 0) {
          const activeMembers = await ctx.trx
            .selectFrom('ludy_kernel.tenant_member')
            .select(['user_id', 'role'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', 'in', candidateIds)
            .where('role', 'in', ['owner', 'admin', 'member'])
            .execute();
          const activeSet = new Set(activeMembers.map((m) => m.user_id));
          const { rows: profileRows } = await sql<{ user_id: string; email: string | null }>`
            SELECT user_id, email FROM ludy_kernel.member_profiles(${candidateIds}::uuid[])
          `.execute(ctx.trx);
          const emailByUid = new Map(
            profileRows.map((pr) => [pr.user_id, pr.email ? pr.email.trim().toLowerCase() : null]),
          );
          const recByKey = new Map(
            p.recipients.filter((r) => r.signerRole !== 'cc').map((r) => [r.roleKey, r]),
          );
          const recByEmail = buildUnambiguousSignerEmailMap(p.recipients);
          for (const s of srcSigners) {
            if (s.signer_role === 'cc' || !s.user_id) continue;
            const memberEmail = emailByUid.get(s.user_id) ?? null;
            const rec =
              (s.role_key ? recByKey.get(s.role_key) : undefined) ??
              (memberEmail ? recByEmail.get(memberEmail) : undefined);
            if (!rec) continue;
            if (!activeSet.has(s.user_id)) {
              throw new DomainError(
                'SIGN_INVALID_SIGNER',
                422,
                `Assigned member ${s.user_id} is no longer an active writer in this organization`,
              );
            }
            const recEmail = rec.email ? rec.email.trim().toLowerCase() : null;
            if (memberEmail && recEmail && memberEmail !== recEmail) {
              throw new DomainError(
                'SIGN_INVALID_SIGNER',
                422,
                `Recipient email does not match assigned member for role ${rec.roleKey}`,
              );
            }
            boundUserByRoleKey.set(rec.roleKey, s.user_id);
          }
        }
      }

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
                user_id: r.signerRole === 'cc' ? null : (boundUserByRoleKey.get(r.roleKey) ?? null),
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
