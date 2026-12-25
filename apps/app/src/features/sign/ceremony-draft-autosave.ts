// SPDX-License-Identifier: AGPL-3.0-only
// Session-safe external signer ceremony field autosave helper (#12915, Wave 51B Slice 175).
// Stores ONLY non-sensitive form entries (text, date, checkbox, dropdown, radio, number) in sessionStorage,
// keyed by a deterministic non-raw token fingerprint (never the raw signing token), with a 2-hour TTL,
// strict exclusion of signatures/initials/stamps/attachments/KYC images, and graceful quota/privacy error handling.
import type { PublicSignField } from '../../lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../../lib/sign-ceremony-validation.ts';
import type { SignFieldType } from '../../lib/sign-fields.ts';
import { isInPersonCeremonyIsolated } from '../../lib/sign-hash.ts';
import type { StorageLike } from '../../lib/storage-migrate.ts';

export const CEREMONY_SESSION_DRAFT_STORAGE_PREFIX = 'ludy.sign.ceremony.session-draft.v1:';
export const CEREMONY_SESSION_DRAFT_SCHEMA_VERSION = 1 as const;
export const CEREMONY_SESSION_DRAFT_TTL_MS = 2 * 60 * 60 * 1000;
export const CEREMONY_SESSION_DRAFT_DEBOUNCE_MS = 350;
export const CEREMONY_SESSION_DRAFT_MAX_TEXT_LENGTH = 4_000;
export const CEREMONY_SESSION_DRAFT_MAX_BYTES = 64 * 1024;

const CEREMONY_SESSION_DRAFT_MAX_FUTURE_SKEW_MS = 60_000;

const AUTOSAVE_ALLOWED_FIELD_TYPES: ReadonlySet<SignFieldType> = new Set<SignFieldType>([
  'text',
  'date',
  'checkbox',
  'dropdown',
  'radio',
  'number',
]);

const SENSITIVE_KYC_KEY_PATTERN = /(^|[_-])(kyc|selfie|id[_-]?photo|cccd[_-]?photo|cmnd[_-]?photo|passport[_-]?photo|portrait)([_-]|$)/i;
const DATA_URI_PATTERN = /^\s*data:[a-z0-9.+-]+\/[a-z0-9.+-]+/i;

export interface CeremonySessionDraftStorage extends StorageLike {
  readonly length?: number;
  key?(index: number): string | null;
}

export interface CeremonySessionDraftEligibility {
  isInPerson?: boolean | undefined;
  inPersonMode?: boolean | undefined;
  isApproverCeremony?: boolean | undefined;
  inPersonIsolated?: boolean | undefined;
}

export interface CeremonySessionDraftAnswer {
  valueText?: string;
  valueChecked?: boolean;
}

export interface CeremonySessionDraftRecord {
  version: typeof CEREMONY_SESSION_DRAFT_SCHEMA_VERSION;
  savedAt: number;
  answers: Record<string, CeremonySessionDraftAnswer>;
}

export interface AppliedCeremonySessionDraftResult {
  answers: Record<string, CeremonyFieldAnswer>;
  restoredFieldCount: number;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function getDefaultSessionStorage(): CeremonySessionDraftStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Computes a deterministic 128-bit (32 lowercase hex chars) non-raw fingerprint using two
 * domain-separated 64-bit FNV-1a passes over UTF-8 bytes. Never exposes raw token characters
 * and works synchronously even when WebCrypto is unavailable.
 */
function fnv1a64Hex(input: string, offsetBasis: bigint): string {
  const bytes = new TextEncoder().encode(input);
  const prime = 0x00000100000001b3n;
  const mask = 0xffffffffffffffffn;
  let hash = offsetBasis;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

export function deriveCeremonySessionDraftKey(token: string): string | null {
  const cleanToken = token.trim();
  if (!cleanToken) return null;
  const laneA = fnv1a64Hex(`${CEREMONY_SESSION_DRAFT_STORAGE_PREFIX}a:${cleanToken}`, 0xcbf29ce484222325n);
  const laneB = fnv1a64Hex(`${CEREMONY_SESSION_DRAFT_STORAGE_PREFIX}b:${cleanToken}`, 0x84222325cbf29ce4n);
  return `${CEREMONY_SESSION_DRAFT_STORAGE_PREFIX}${laneA}${laneB}`;
}

export function isCeremonySessionDraftAllowed(params: CeremonySessionDraftEligibility = {}): boolean {
  if (params.isInPerson || params.inPersonMode || params.isApproverCeremony) {
    return false;
  }
  const isolated = params.inPersonIsolated ?? isInPersonCeremonyIsolated();
  return !isolated;
}

export function isCeremonyFieldAutosavable(
  field: Pick<PublicSignField, 'fieldType' | 'fieldKey'>,
): boolean {
  if (!AUTOSAVE_ALLOWED_FIELD_TYPES.has(field.fieldType)) {
    return false;
  }
  if (field.fieldKey && SENSITIVE_KYC_KEY_PATTERN.test(field.fieldKey)) {
    return false;
  }
  return true;
}

function sanitizeSingleSessionAnswer(raw: unknown): CeremonySessionDraftAnswer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const cleaned: CeremonySessionDraftAnswer = {};

  if (typeof candidate.valueText === 'string') {
    const trimmed = candidate.valueText.trim();
    if (trimmed.length > 0 && !DATA_URI_PATTERN.test(trimmed)) {
      cleaned.valueText = candidate.valueText.slice(0, CEREMONY_SESSION_DRAFT_MAX_TEXT_LENGTH);
    }
  }

  if (typeof candidate.valueChecked === 'boolean' && candidate.valueChecked) {
    cleaned.valueChecked = true;
  }

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function sanitizeCeremonySessionDraftAnswers(
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  fields?: readonly PublicSignField[],
): Record<string, CeremonySessionDraftAnswer> {
  const fieldById = fields ? new Map(fields.map((field) => [field.id, field])) : null;
  const sanitized: Record<string, CeremonySessionDraftAnswer> = {};

  for (const [fieldId, answer] of Object.entries(answers)) {
    if (!fieldId || !answer) continue;
    if (fieldById) {
      const field = fieldById.get(fieldId);
      if (!field || !isCeremonyFieldAutosavable(field)) {
        continue;
      }
    }
    const clean = sanitizeSingleSessionAnswer(answer);
    if (clean) {
      sanitized[fieldId] = clean;
    }
  }

  return sanitized;
}

function parseSessionDraftRecord(raw: string, now: number): CeremonySessionDraftRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CeremonySessionDraftRecord> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== CEREMONY_SESSION_DRAFT_SCHEMA_VERSION ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt) ||
      now - parsed.savedAt > CEREMONY_SESSION_DRAFT_TTL_MS ||
      parsed.savedAt > now + CEREMONY_SESSION_DRAFT_MAX_FUTURE_SKEW_MS ||
      !parsed.answers ||
      typeof parsed.answers !== 'object' ||
      Array.isArray(parsed.answers)
    ) {
      return null;
    }

    const cleanAnswers: Record<string, CeremonySessionDraftAnswer> = {};
    for (const [fieldId, value] of Object.entries(parsed.answers)) {
      if (!fieldId) continue;
      const cleaned = sanitizeSingleSessionAnswer(value);
      if (cleaned) {
        cleanAnswers[fieldId] = cleaned;
      }
    }

    if (Object.keys(cleanAnswers).length === 0) {
      return null;
    }

    return {
      version: CEREMONY_SESSION_DRAFT_SCHEMA_VERSION,
      savedAt: parsed.savedAt,
      answers: cleanAnswers,
    };
  } catch {
    return null;
  }
}

export function loadCeremonySessionDraft(
  token: string,
  options: CeremonySessionDraftEligibility & {
    storage?: CeremonySessionDraftStorage | null | undefined;
    now?: number | undefined;
  } = {},
): CeremonySessionDraftRecord | null {
  if (!isCeremonySessionDraftAllowed(options)) {
    return null;
  }
  const storage = options.storage === undefined ? getDefaultSessionStorage() : options.storage;
  if (!storage) return null;
  const key = deriveCeremonySessionDraftKey(token);
  if (!key) return null;

  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  const now = options.now ?? Date.now();
  const parsed = parseSessionDraftRecord(raw, now);
  if (!parsed) {
    try {
      storage.removeItem?.(key);
    } catch {
      // Ignore cleanup errors in private-browsing or restricted storage modes.
    }
    return null;
  }
  return parsed;
}

export function saveCeremonySessionDraft(
  token: string,
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  options: CeremonySessionDraftEligibility & {
    fields?: readonly PublicSignField[] | undefined;
    storage?: CeremonySessionDraftStorage | null | undefined;
    now?: number | undefined;
  } = {},
): boolean {
  if (!isCeremonySessionDraftAllowed(options)) {
    return false;
  }
  const storage = options.storage === undefined ? getDefaultSessionStorage() : options.storage;
  if (!storage) return false;
  const key = deriveCeremonySessionDraftKey(token);
  if (!key) return false;

  const cleanAnswers = sanitizeCeremonySessionDraftAnswers(answers, options.fields);
  if (Object.keys(cleanAnswers).length === 0) {
    try {
      storage.removeItem?.(key);
    } catch {
      // Ignore storage removal errors.
    }
    return false;
  }

  const now = options.now ?? Date.now();
  const serialized = JSON.stringify({
    version: CEREMONY_SESSION_DRAFT_SCHEMA_VERSION,
    savedAt: now,
    answers: cleanAnswers,
  } satisfies CeremonySessionDraftRecord);

  if (utf8ByteLength(serialized) > CEREMONY_SESSION_DRAFT_MAX_BYTES) {
    return false;
  }

  try {
    storage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

export function clearCeremonySessionDraft(
  token: string,
  options: { storage?: CeremonySessionDraftStorage | null | undefined } = {},
): void {
  const storage = options.storage === undefined ? getDefaultSessionStorage() : options.storage;
  if (!storage) return;
  const key = deriveCeremonySessionDraftKey(token);
  if (!key) return;
  try {
    storage.removeItem?.(key);
  } catch {
    // Ignore storage removal errors.
  }
}

export function applyCeremonySessionDraft(
  draft: CeremonySessionDraftRecord | null | undefined,
  viewFields: readonly PublicSignField[],
  currentAnswers: Readonly<Record<string, CeremonyFieldAnswer>> = {},
): AppliedCeremonySessionDraftResult {
  const merged: Record<string, CeremonyFieldAnswer> = { ...currentAnswers };
  if (!draft || !draft.answers || typeof draft.answers !== 'object') {
    return { answers: merged, restoredFieldCount: 0 };
  }

  const fieldById = new Map(viewFields.map((field) => [field.id, field]));
  let restoredFieldCount = 0;

  for (const [fieldId, rawDraftAnswer] of Object.entries(draft.answers)) {
    const field = fieldById.get(fieldId);
    if (!field || !isCeremonyFieldAutosavable(field)) {
      continue;
    }

    const clean = sanitizeSingleSessionAnswer(rawDraftAnswer);
    if (!clean) continue;

    if (field.fieldType === 'checkbox') {
      if (typeof clean.valueChecked !== 'boolean') continue;
      merged[fieldId] = {
        ...merged[fieldId],
        valueChecked: clean.valueChecked,
      };
      restoredFieldCount += 1;
      continue;
    }

    if (field.fieldType === 'dropdown' || field.fieldType === 'radio') {
      if (!clean.valueText) continue;
      if (Array.isArray(field.options) && field.options.length > 0 && !field.options.includes(clean.valueText)) {
        continue;
      }
      merged[fieldId] = {
        ...merged[fieldId],
        valueText: clean.valueText,
      };
      restoredFieldCount += 1;
      continue;
    }

    // text, date, number
    if (!clean.valueText) continue;
    merged[fieldId] = {
      ...merged[fieldId],
      valueText: clean.valueText,
    };
    restoredFieldCount += 1;
  }

  return { answers: merged, restoredFieldCount };
}
