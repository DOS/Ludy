// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic pre-send readiness checklist and Vietnam mobile phone / MST validator
// for draft eSign envelopes (Slice 67). Runs 100% client-side with AI off and never mutates
// server-side send preconditions in checkSendReadiness.
import { parseTaxCode, type TaxCodeKind } from '@ludy/l10n-vn';
import type { SignSharedSummary } from '@ludy/kernel-contract';
import {
  normalizeChoiceOptions,
  type DraftFieldPlacement,
  type SignDeliveryMode,
  type SignInspectStatus,
  type SignRoutingMode,
  type SignSignerRole,
} from './sign-fields.ts';

type VietnamPhoneValidationReason = 'empty' | 'invalid_format';

interface VietnamPhoneValidationResult {
  valid: boolean;
  normalized: string | null;
  reason?: VietnamPhoneValidationReason | undefined;
}

type VietnamTaxCodeValidationReason = 'empty' | 'invalid_format' | 'invalid_checksum';

interface VietnamTaxCodeValidationResult {
  valid: boolean;
  kind?: TaxCodeKind | undefined;
  normalized?: string | undefined;
  reason?: VietnamTaxCodeValidationReason | undefined;
}

type PreSendCheckSeverity = 'blocker' | 'warning';

type PreSendCheckCategory =
  | 'document_fields'
  | 'placeholders'
  | 'contacts'
  | 'tax_code'
  | 'routing_expiry';

type PreSendCheckCode =
  | 'INSPECT_FAILED'
  | 'INSPECT_PENDING'
  | 'NO_SIGNERS'
  | 'MISSING_SIGNATURE_FIELD'
  | 'MISSING_CHOICE_OPTIONS'
  | 'UNSAVED_FIELD_CHANGES'
  | 'UNSAVED_META_CHANGES'
  | 'ADVISORY_MISSING_DATE_FIELD'
  | 'UNRESOLVED_PLACEHOLDER_META'
  | 'UNRESOLVED_PLACEHOLDER_CONTENT'
  | 'MISSING_SIGNER_EMAIL'
  | 'INVALID_SIGNER_EMAIL'
  | 'INVALID_VN_PHONE'
  | 'DUPLICATE_SIGNER_EMAIL'
  | 'DUPLICATE_SIGNER_PHONE'
  | 'INVALID_VN_TAX_CODE'
  | 'DUPLICATE_ROUTING_ORDER'
  | 'ROUTING_ORDER_GAP'
  | 'ENVELOPE_EXPIRED'
  | 'EXPIRING_SOON'
  | 'NO_EXPIRY_SET';

export interface PreSendJumpTarget {
  signerId?: string | undefined;
  page?: number | undefined;
  docKey?: string | undefined;
  focusSection?: 'meta' | 'fields' | 'signers' | undefined;
}

export interface PreSendCheckItem {
  id: string;
  severity: PreSendCheckSeverity;
  category: PreSendCheckCategory;
  code: PreSendCheckCode;
  detail: string;
  params?: Record<string, string> | undefined;
  jumpTarget?: PreSendJumpTarget | undefined;
}

export interface PreSendSignerInput {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  roleLabel?: string | null | undefined;
  signerRole: SignSignerRole | string;
  routingOrder: number;
  deliveryMode: SignDeliveryMode | string;
  requireEmailOtp: boolean;
}

export interface PreSendDocumentInput {
  id: string | null;
  inspectStatus: SignInspectStatus | string;
  pageCount: number | null;
}

export type PreSendFieldInput = Pick<
  DraftFieldPlacement,
  'localId' | 'documentId' | 'signerId' | 'fieldType' | 'pageNumber' | 'label' | 'options'
>;

export interface PreSendReadinessInput {
  inspectStatus: SignInspectStatus | string;
  documents?: readonly PreSendDocumentInput[] | undefined;
  routingMode: SignRoutingMode | string;
  title: string;
  subject?: string | null | undefined;
  message?: string | null | undefined;
  expiresAt?: string | null | undefined;
  sharedSummary?: SignSharedSummary | null | undefined;
  fieldsDirty?: boolean | undefined;
  metaDirty?: boolean | undefined;
  signers: readonly PreSendSignerInput[];
  fields: readonly PreSendFieldInput[];
  nowMs?: number | undefined;
}

interface PreSendReadinessReport {
  score: number;
  readyToSend: boolean;
  blockerCount: number;
  warningCount: number;
  items: PreSendCheckItem[];
}

const VN_MOBILE_LOCAL_RE = /^0([35789]\d{8})$/;
const VN_MOBILE_INTL_RE = /^(?:\+84|84)([35789]\d{8})$/;
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Explicit MST/tax-code label detector: requires an explicit prefix so dates, phone numbers,
// and contract serial numbers never produce false positives.
// Disjoint alternation inside the candidate token avoids backtracking and stops cleanly
// at sentence periods, spaces, or trailing alphanumeric boundaries.
const LABELED_MST_RE =
  /(?:^|[^\p{L}\p{N}_])(?:MST|M[ãa]\s+s[ốo]\s+thu[ếe]|Tax\s*(?:ID|Code|No\.?))(?:\s*[:#=-]\s*|\s+)([0-9][0-9A-Za-z]*(?:-[0-9A-Za-z]+)*)(?=$|[^\p{L}\p{N}])/giu;

const MUSTACHE_PLACEHOLDER_RE = /\{\{[^{}\r\n]{1,80}\}\}/g;
const BRACKET_PLACEHOLDER_RE = /\[\s*(?:TBD|TODO)\s*\]/gi;
const BLANK_UNDERSCORE_RE = /_{3,}/g;

const HOURS_24_MS = 24 * 60 * 60 * 1000;

export function validateVietnamMobilePhone(raw: string): VietnamPhoneValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, normalized: null, reason: 'empty' };
  }
  const compact = trimmed.replace(/[\s.\-()]/g, '');
  const localMatch = VN_MOBILE_LOCAL_RE.exec(compact);
  if (localMatch?.[1]) {
    return { valid: true, normalized: `0${localMatch[1]}` };
  }
  const intlMatch = VN_MOBILE_INTL_RE.exec(compact);
  if (intlMatch?.[1]) {
    return { valid: true, normalized: `0${intlMatch[1]}` };
  }
  return { valid: false, normalized: null, reason: 'invalid_format' };
}

export function validateVietnamTaxCodeInput(raw: string): VietnamTaxCodeValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, reason: 'empty' };
  }
  const parsed = parseTaxCode(trimmed);
  if (!parsed) {
    return { valid: false, reason: 'invalid_format' };
  }
  if (parsed.checksumValid === false) {
    return {
      valid: false,
      kind: parsed.kind,
      normalized: parsed.normalized,
      reason: 'invalid_checksum',
    };
  }
  return {
    valid: true,
    kind: parsed.kind,
    normalized: parsed.normalized,
  };
}

export function extractLabeledTaxCodeCandidates(text: string): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  LABELED_MST_RE.lastIndex = 0;
  let match = LABELED_MST_RE.exec(text);
  while (match !== null) {
    const candidate = (match[1] ?? '').trim();
    if (candidate.length >= 6 && candidate.length <= 18 && !seen.has(candidate)) {
      seen.add(candidate);
      results.push(candidate);
    }
    match = LABELED_MST_RE.exec(text);
  }
  return results;
}

export function findUnresolvedPlaceholders(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const regex of [MUSTACHE_PLACEHOLDER_RE, BRACKET_PLACEHOLDER_RE, BLANK_UNDERSCORE_RE]) {
    regex.lastIndex = 0;
    let match = regex.exec(text);
    while (match !== null) {
      const token = match[0].trim();
      if (token && !seen.has(token)) {
        seen.add(token);
        found.push(token);
      }
      match = regex.exec(text);
    }
  }
  return found;
}

function isBasicEmailValid(raw: string): boolean {
  return BASIC_EMAIL_RE.test(raw.trim());
}

function normalizePhoneForDedupe(raw: string): string {
  const vn = validateVietnamMobilePhone(raw);
  if (vn.valid && vn.normalized) return vn.normalized;
  return raw.trim().replace(/[\s.\-()]/g, '');
}

export function evaluatePreSendReadiness(input: PreSendReadinessInput): PreSendReadinessReport {
  const items: PreSendCheckItem[] = [];
  const nowMs = input.nowMs ?? Date.now();
  const docs = input.documents ?? [];
  const signers = input.signers;
  const fields = input.fields;

  // 1. Document & Field readiness
  const failedDoc = docs.find((d) => d.inspectStatus === 'failed');
  const pendingDoc = docs.find((d) => d.inspectStatus !== 'passed' || !d.pageCount || d.pageCount < 1);

  if (input.inspectStatus === 'failed' || failedDoc) {
    items.push({
      id: 'doc-inspect-failed',
      severity: 'blocker',
      category: 'document_fields',
      code: 'INSPECT_FAILED',
      detail: 'inspect_failed',
      ...(failedDoc?.id ? { jumpTarget: { docKey: failedDoc.id, page: 1 } } : {}),
    });
  } else if (input.inspectStatus !== 'passed' || pendingDoc) {
    items.push({
      id: 'doc-inspect-pending',
      severity: 'blocker',
      category: 'document_fields',
      code: 'INSPECT_PENDING',
      detail: 'inspect_pending',
      ...(pendingDoc?.id ? { jumpTarget: { docKey: pendingDoc.id, page: 1 } } : {}),
    });
  }

  const activeSigners = signers.filter((s) => s.signerRole !== 'cc');
  const signingSigners = activeSigners.filter((s) => s.signerRole === 'signer');

  if (activeSigners.length === 0) {
    items.push({
      id: 'signers-empty',
      severity: 'blocker',
      category: 'document_fields',
      code: 'NO_SIGNERS',
      detail: 'no_signers',
      jumpTarget: { focusSection: 'signers' },
    });
  }

  const sigCountBySigner = new Map<string, number>();
  let hasDateField = false;

  fields.forEach((field, idx) => {
    if (field.fieldType === 'signature' || field.fieldType === 'stamp') {
      sigCountBySigner.set(field.signerId, (sigCountBySigner.get(field.signerId) ?? 0) + 1);
    }
    if (field.fieldType === 'date') {
      hasDateField = true;
    }
    if (
      (field.fieldType === 'dropdown' || field.fieldType === 'radio') &&
      normalizeChoiceOptions(Array.isArray(field.options) ? field.options : null).length === 0
    ) {
      const label = field.label?.trim() || field.fieldType;
      items.push({
        id: `missing-choice-${field.localId || idx}`,
        severity: 'blocker',
        category: 'document_fields',
        code: 'MISSING_CHOICE_OPTIONS',
        detail: label,
        params: { label },
        jumpTarget: {
          signerId: field.signerId,
          page: field.pageNumber,
          ...(field.documentId ? { docKey: field.documentId } : {}),
          focusSection: 'fields',
        },
      });
    }
  });

  for (const signer of signingSigners) {
    if ((sigCountBySigner.get(signer.id) ?? 0) < 1) {
      const name = signer.name.trim() || signer.id;
      items.push({
        id: `missing-sig-${signer.id}`,
        severity: 'blocker',
        category: 'document_fields',
        code: 'MISSING_SIGNATURE_FIELD',
        detail: name,
        params: { name },
        jumpTarget: { signerId: signer.id, focusSection: 'fields' },
      });
    }
  }

  if (input.fieldsDirty) {
    items.push({
      id: 'unsaved-fields',
      severity: 'warning',
      category: 'document_fields',
      code: 'UNSAVED_FIELD_CHANGES',
      detail: 'fields_dirty',
      jumpTarget: { focusSection: 'fields' },
    });
  }

  if (input.metaDirty) {
    items.push({
      id: 'unsaved-meta',
      severity: 'warning',
      category: 'document_fields',
      code: 'UNSAVED_META_CHANGES',
      detail: 'meta_dirty',
      jumpTarget: { focusSection: 'meta' },
    });
  }

  if (signingSigners.length > 0 && !hasDateField) {
    items.push({
      id: 'advisory-missing-date',
      severity: 'warning',
      category: 'document_fields',
      code: 'ADVISORY_MISSING_DATE_FIELD',
      detail: 'missing_date_field',
      jumpTarget: {
        ...(signingSigners[0] ? { signerId: signingSigners[0].id } : {}),
        focusSection: 'fields',
      },
    });
  }

  // 2. Unresolved placeholders
  const metaSources: Array<{ key: string; value: string | null | undefined }> = [
    { key: 'title', value: input.title },
    { key: 'subject', value: input.subject },
    { key: 'message', value: input.message },
  ];
  const metaTokens: string[] = [];
  const seenMetaTokens = new Set<string>();
  for (const src of metaSources) {
    if (!src.value) continue;
    for (const token of findUnresolvedPlaceholders(src.value)) {
      if (!seenMetaTokens.has(token)) {
        seenMetaTokens.add(token);
        metaTokens.push(token);
      }
    }
  }
  if (metaTokens.length > 0) {
    const detail = metaTokens.slice(0, 3).join(', ');
    items.push({
      id: 'placeholder-meta',
      severity: 'blocker',
      category: 'placeholders',
      code: 'UNRESOLVED_PLACEHOLDER_META',
      detail,
      params: { detail },
      jumpTarget: { focusSection: 'meta' },
    });
  }

  const summaryTokens: string[] = [];
  const seenSummaryTokens = new Set<string>();
  if (input.sharedSummary) {
    const summaryTexts: string[] = [];
    if (input.sharedSummary.summaryText) summaryTexts.push(input.sharedSummary.summaryText);
    for (const term of input.sharedSummary.keyTerms) {
      summaryTexts.push(term.label, term.value);
    }
    for (const text of summaryTexts) {
      for (const token of findUnresolvedPlaceholders(text)) {
        if (!seenSummaryTokens.has(token)) {
          seenSummaryTokens.add(token);
          summaryTokens.push(token);
        }
      }
    }
  }
  if (summaryTokens.length > 0) {
    const detail = summaryTokens.slice(0, 3).join(', ');
    items.push({
      id: 'placeholder-summary',
      severity: 'warning',
      category: 'placeholders',
      code: 'UNRESOLVED_PLACEHOLDER_CONTENT',
      detail,
      params: { detail },
      jumpTarget: { focusSection: 'meta' },
    });
  }

  fields.forEach((field, idx) => {
    const fieldTexts: string[] = [];
    if (field.label) fieldTexts.push(field.label);
    if (Array.isArray(field.options)) {
      for (const opt of field.options) {
        if (typeof opt === 'string') fieldTexts.push(opt);
      }
    }
    const fieldTokens: string[] = [];
    const seenFieldTokens = new Set<string>();
    for (const text of fieldTexts) {
      for (const token of findUnresolvedPlaceholders(text)) {
        if (!seenFieldTokens.has(token)) {
          seenFieldTokens.add(token);
          fieldTokens.push(token);
        }
      }
    }
    if (fieldTokens.length > 0) {
      const detail = fieldTokens.slice(0, 3).join(', ');
      items.push({
        id: `placeholder-field-${field.localId || idx}`,
        severity: 'warning',
        category: 'placeholders',
        code: 'UNRESOLVED_PLACEHOLDER_CONTENT',
        detail,
        params: { detail },
        jumpTarget: {
          signerId: field.signerId,
          page: field.pageNumber,
          ...(field.documentId ? { docKey: field.documentId } : {}),
          focusSection: 'fields',
        },
      });
    }
  });

  // 3. Signer contacts (Email & VN Phone + duplicates)
  const emailOwners = new Map<string, PreSendSignerInput[]>();
  const phoneOwners = new Map<string, PreSendSignerInput[]>();

  for (const signer of signers) {
    const name = signer.name.trim() || signer.id;
    const email = signer.email?.trim() ?? '';
    const phone = signer.phone?.trim() ?? '';
    const emailRequired = signer.deliveryMode === 'email' || signer.requireEmailOtp;

    if (!email && emailRequired) {
      items.push({
        id: `missing-email-${signer.id}`,
        severity: 'blocker',
        category: 'contacts',
        code: 'MISSING_SIGNER_EMAIL',
        detail: name,
        params: { name },
        jumpTarget: { signerId: signer.id, focusSection: 'signers' },
      });
    } else if (email) {
      if (!isBasicEmailValid(email)) {
        items.push({
          id: `invalid-email-${signer.id}`,
          severity: emailRequired ? 'blocker' : 'warning',
          category: 'contacts',
          code: 'INVALID_SIGNER_EMAIL',
          detail: `${name}: ${email}`,
          params: { name, email },
          jumpTarget: { signerId: signer.id, focusSection: 'signers' },
        });
      } else {
        const lower = email.toLowerCase();
        const existing = emailOwners.get(lower);
        if (existing) {
          existing.push(signer);
        } else {
          emailOwners.set(lower, [signer]);
        }
      }
    }

    if (phone) {
      const vnCheck = validateVietnamMobilePhone(phone);
      if (!vnCheck.valid) {
        items.push({
          id: `invalid-phone-${signer.id}`,
          severity: 'warning',
          category: 'contacts',
          code: 'INVALID_VN_PHONE',
          detail: `${name}: ${phone}`,
          params: { name, phone },
          jumpTarget: { signerId: signer.id, focusSection: 'signers' },
        });
      }
      const dedupeKey = normalizePhoneForDedupe(phone);
      if (dedupeKey) {
        const existing = phoneOwners.get(dedupeKey);
        if (existing) {
          existing.push(signer);
        } else {
          phoneOwners.set(dedupeKey, [signer]);
        }
      }
    }
  }

  for (const [email, owners] of emailOwners) {
    if (owners.length >= 2) {
      const targetSigner = owners[1] ?? owners[0];
      const detail = `${email} (${owners.map((s) => s.name.trim() || s.id).join(', ')})`;
      items.push({
        id: `dup-email-${email}`,
        severity: 'warning',
        category: 'contacts',
        code: 'DUPLICATE_SIGNER_EMAIL',
        detail,
        params: { detail },
        jumpTarget: {
          ...(targetSigner ? { signerId: targetSigner.id } : {}),
          focusSection: 'signers',
        },
      });
    }
  }

  for (const [phone, owners] of phoneOwners) {
    if (owners.length >= 2) {
      const targetSigner = owners[1] ?? owners[0];
      const detail = `${phone} (${owners.map((s) => s.name.trim() || s.id).join(', ')})`;
      items.push({
        id: `dup-phone-${phone}`,
        severity: 'warning',
        category: 'contacts',
        code: 'DUPLICATE_SIGNER_PHONE',
        detail,
        params: { detail },
        jumpTarget: {
          ...(targetSigner ? { signerId: targetSigner.id } : {}),
          focusSection: 'signers',
        },
      });
    }
  }

  // 4. Vietnam MST check across labeled metadata, summary, and signer role labels
  const taxScanSources: Array<{ text: string; jumpTarget: PreSendJumpTarget }> = [
    { text: input.title, jumpTarget: { focusSection: 'meta' } },
    ...(input.subject ? [{ text: input.subject, jumpTarget: { focusSection: 'meta' as const } }] : []),
    ...(input.message ? [{ text: input.message, jumpTarget: { focusSection: 'meta' as const } }] : []),
  ];
  if (input.sharedSummary) {
    if (input.sharedSummary.summaryText) {
      taxScanSources.push({ text: input.sharedSummary.summaryText, jumpTarget: { focusSection: 'meta' } });
    }
    for (const term of input.sharedSummary.keyTerms) {
      taxScanSources.push({
        text: `${term.label}: ${term.value}`,
        jumpTarget: { focusSection: 'meta' },
      });
    }
  }
  for (const signer of signers) {
    if (signer.roleLabel) {
      taxScanSources.push({
        text: signer.roleLabel,
        jumpTarget: { signerId: signer.id, focusSection: 'signers' },
      });
    }
    if (signer.name) {
      taxScanSources.push({
        text: signer.name,
        jumpTarget: { signerId: signer.id, focusSection: 'signers' },
      });
    }
  }

  const seenInvalidMst = new Set<string>();
  for (const source of taxScanSources) {
    const candidates = extractLabeledTaxCodeCandidates(source.text);
    for (const candidate of candidates) {
      const check = validateVietnamTaxCodeInput(candidate);
      if (!check.valid) {
        const dedupeKey = candidate.replace(/[\s.]/g, '');
        if (seenInvalidMst.has(dedupeKey)) continue;
        seenInvalidMst.add(dedupeKey);
        items.push({
          id: `invalid-mst-${dedupeKey}`,
          severity: 'warning',
          category: 'tax_code',
          code: 'INVALID_VN_TAX_CODE',
          detail: candidate,
          params: { detail: candidate },
          jumpTarget: source.jumpTarget,
        });
      }
    }
  }

  // 5. Routing & Expiry
  if (input.routingMode === 'sequential' && activeSigners.length >= 2) {
    const byOrder = new Map<number, PreSendSignerInput[]>();
    for (const signer of activeSigners) {
      const list = byOrder.get(signer.routingOrder);
      if (list) {
        list.push(signer);
      } else {
        byOrder.set(signer.routingOrder, [signer]);
      }
    }

    const duplicateOrders: number[] = [];
    let firstDupSigner: PreSendSignerInput | undefined;
    for (const [order, list] of byOrder) {
      if (list.length >= 2) {
        duplicateOrders.push(order);
        if (!firstDupSigner) firstDupSigner = list[1] ?? list[0];
      }
    }
    if (duplicateOrders.length > 0) {
      duplicateOrders.sort((a, b) => a - b);
      const detail = duplicateOrders.map((n) => `#${n}`).join(', ');
      items.push({
        id: 'routing-dup-order',
        severity: 'warning',
        category: 'routing_expiry',
        code: 'DUPLICATE_ROUTING_ORDER',
        detail,
        params: { detail },
        jumpTarget: {
          ...(firstDupSigner ? { signerId: firstDupSigner.id } : {}),
          focusSection: 'signers',
        },
      });
    }

    const sortedUniqueOrders = [...byOrder.keys()].sort((a, b) => a - b);
    let hasGap = sortedUniqueOrders[0] !== undefined && sortedUniqueOrders[0] !== 1;
    let gappedOrder: number | undefined = hasGap ? sortedUniqueOrders[0] : undefined;
    for (let i = 1; i < sortedUniqueOrders.length; i += 1) {
      const prev = sortedUniqueOrders[i - 1];
      const curr = sortedUniqueOrders[i];
      if (prev !== undefined && curr !== undefined && curr - prev > 1) {
        hasGap = true;
        if (gappedOrder === undefined) gappedOrder = curr;
      }
    }
    if (hasGap) {
      const gappedSigner = gappedOrder !== undefined ? byOrder.get(gappedOrder)?.[0] : activeSigners[0];
      const detail = sortedUniqueOrders.map((n) => `#${n}`).join(' -> ');
      items.push({
        id: 'routing-order-gap',
        severity: 'warning',
        category: 'routing_expiry',
        code: 'ROUTING_ORDER_GAP',
        detail,
        params: { detail },
        jumpTarget: {
          ...(gappedSigner ? { signerId: gappedSigner.id } : {}),
          focusSection: 'signers',
        },
      });
    }
  }

  const rawExpires = input.expiresAt?.trim() ?? '';
  if (!rawExpires) {
    items.push({
      id: 'expiry-unset',
      severity: 'warning',
      category: 'routing_expiry',
      code: 'NO_EXPIRY_SET',
      detail: 'unset',
      jumpTarget: { focusSection: 'meta' },
    });
  } else {
    const expiresMs = Date.parse(rawExpires);
    if (!Number.isNaN(expiresMs)) {
      if (expiresMs <= nowMs) {
        items.push({
          id: 'expiry-past',
          severity: 'blocker',
          category: 'routing_expiry',
          code: 'ENVELOPE_EXPIRED',
          detail: rawExpires,
          jumpTarget: { focusSection: 'meta' },
        });
      } else if (expiresMs - nowMs < HOURS_24_MS) {
        items.push({
          id: 'expiry-soon',
          severity: 'warning',
          category: 'routing_expiry',
          code: 'EXPIRING_SOON',
          detail: rawExpires,
          jumpTarget: { focusSection: 'meta' },
        });
      }
    }
  }

  // Blockers first, warnings second (preserve insertion order within each tier)
  items.sort((a, b) => {
    if (a.severity === b.severity) return 0;
    return a.severity === 'blocker' ? -1 : 1;
  });

  let blockerCount = 0;
  let warningCount = 0;
  for (const item of items) {
    if (item.severity === 'blocker') blockerCount += 1;
    else warningCount += 1;
  }

  const rawScore = Math.max(0, 100 - blockerCount * 20 - warningCount * 7);
  const score = blockerCount > 0 ? Math.min(79, rawScore) : rawScore;

  return {
    score,
    readyToSend: blockerCount === 0,
    blockerCount,
    warningCount,
    items,
  };
}
