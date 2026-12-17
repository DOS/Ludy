// SPDX-License-Identifier: AGPL-3.0-only
// Client-side ceremony draft autosave and safe 1-tap restore helper (#8118, Slice 57).
// Keys strictly by SHA-256 of the signing token (never raw token), fails closed when crypto.subtle
// is unavailable or in-person/approver mode is active, and enforces TTL, LRU, and byte caps.
import type { PublicSignField } from './sign-api.ts';
import type { CeremonyFieldAnswer } from './sign-ceremony-validation.ts';
import { isInPersonCeremonyIsolated, sha256Hex } from './sign-hash.ts';
import type { StorageLike } from './storage-migrate.ts';

export const SIGN_CEREMONY_DRAFT_STORAGE_PREFIX = 'ludy.sign.ceremony.draft.v1:';
export const SIGN_CEREMONY_DRAFT_SCHEMA_VERSION = 1 as const;
export const SIGN_CEREMONY_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const SIGN_CEREMONY_DRAFT_MAX_ENTRIES = 10;
export const SIGN_CEREMONY_DRAFT_MAX_BYTES = 256 * 1024;
export const SIGN_CEREMONY_DRAFT_MAX_SIGNATURE_BYTES = 128 * 1024;
export const SIGN_CEREMONY_DRAFT_DEBOUNCE_MS = 600;

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const SIGN_CEREMONY_DRAFT_MAX_FUTURE_SKEW_MS = 60_000;

export interface CeremonyDraftStorage extends StorageLike {
  readonly length: number;
  key(index: number): string | null;
}

export interface CeremonyDraftEligibility {
  isInPerson?: boolean | undefined;
  inPersonMode?: boolean | undefined;
  isApproverCeremony?: boolean | undefined;
  inPersonIsolated?: boolean | undefined;
}

export interface CeremonyDraftFieldAnswer {
  signaturePngDataUrl?: string;
  signatureKind?: 'drawn' | 'typed';
  signatureTypedText?: string;
  valueText?: string;
  valueChecked?: boolean;
}

export interface CeremonyDraftRecord {
  version: typeof SIGN_CEREMONY_DRAFT_SCHEMA_VERSION;
  savedAt: number;
  answers: Record<string, CeremonyDraftFieldAnswer>;
}

export interface RestorableDraftResult {
  answers: Record<string, CeremonyFieldAnswer>;
  restoredFieldCount: number;
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function getDefaultDraftStorage(): CeremonyDraftStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isCeremonyDraftAllowed(params: CeremonyDraftEligibility): boolean {
  if (params.isInPerson || params.inPersonMode || params.isApproverCeremony) {
    return false;
  }
  const isolated = params.inPersonIsolated ?? isInPersonCeremonyIsolated();
  return !isolated;
}

export async function deriveCeremonyDraftKey(token: string): Promise<string | null> {
  const cleanToken = token.trim();
  if (!cleanToken) return null;
  if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.subtle?.digest !== 'function') {
    return null;
  }
  try {
    const input = new TextEncoder().encode(`${SIGN_CEREMONY_DRAFT_STORAGE_PREFIX}${cleanToken}`);
    const digestHex = await sha256Hex(input);
    if (!digestHex || digestHex.length < 32) return null;
    return `${SIGN_CEREMONY_DRAFT_STORAGE_PREFIX}${digestHex.slice(0, 32)}`;
  } catch {
    return null;
  }
}

function isValidPngDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(PNG_DATA_URL_PREFIX) &&
    value.length > PNG_DATA_URL_PREFIX.length &&
    value.length <= SIGN_CEREMONY_DRAFT_MAX_SIGNATURE_BYTES
  );
}

function sanitizeSingleDraftAnswer(raw: unknown): CeremonyDraftFieldAnswer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const cleaned: CeremonyDraftFieldAnswer = {};

  if (typeof candidate.valueText === 'string' && candidate.valueText.trim().length > 0) {
    cleaned.valueText = candidate.valueText;
  }
  if (typeof candidate.valueChecked === 'boolean' && candidate.valueChecked) {
    cleaned.valueChecked = true;
  }
  if (isValidPngDataUrl(candidate.signaturePngDataUrl)) {
    cleaned.signaturePngDataUrl = candidate.signaturePngDataUrl;
    if (candidate.signatureKind === 'drawn' || candidate.signatureKind === 'typed') {
      cleaned.signatureKind = candidate.signatureKind;
    }
    if (typeof candidate.signatureTypedText === 'string' && candidate.signatureTypedText.trim().length > 0) {
      cleaned.signatureTypedText = candidate.signatureTypedText.slice(0, 200);
    }
  }

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export function sanitizeAnswersForDraft(
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  fields?: readonly PublicSignField[],
): Record<string, CeremonyDraftFieldAnswer> {
  const fieldById = fields ? new Map(fields.map((field) => [field.id, field])) : null;
  const sanitized: Record<string, CeremonyDraftFieldAnswer> = {};

  for (const [fieldId, answer] of Object.entries(answers)) {
    if (!fieldId || !answer) continue;
    if (fieldById) {
      const field = fieldById.get(fieldId);
      if (!field || field.fieldType === 'attachment' || field.fieldType === 'formula' || field.fieldType === 'image') {
        continue;
      }
    }
    const clean = sanitizeSingleDraftAnswer(answer);
    if (clean) {
      sanitized[fieldId] = clean;
    }
  }
  return sanitized;
}

function serializeWithSizeCap(record: CeremonyDraftRecord): string | null {
  let serialized = JSON.stringify(record);
  if (utf8ByteLength(serialized) <= SIGN_CEREMONY_DRAFT_MAX_BYTES) {
    return serialized;
  }

  // Drop largest signature PNGs first while keeping text/number/date/checkbox/choice/pricing answers.
  const trimmedAnswers: Record<string, CeremonyDraftFieldAnswer> = {};
  const sigEntries: Array<{ fieldId: string; bytes: number }> = [];
  for (const [fieldId, ans] of Object.entries(record.answers)) {
    trimmedAnswers[fieldId] = { ...ans };
    if (ans.signaturePngDataUrl) {
      sigEntries.push({ fieldId, bytes: utf8ByteLength(ans.signaturePngDataUrl) });
    }
  }
  sigEntries.sort((a, b) => b.bytes - a.bytes);

  for (const entry of sigEntries) {
    const target = trimmedAnswers[entry.fieldId];
    if (!target) continue;
    delete target.signaturePngDataUrl;
    delete target.signatureKind;
    delete target.signatureTypedText;
    if (Object.keys(target).length === 0) {
      delete trimmedAnswers[entry.fieldId];
    }
    serialized = JSON.stringify({ ...record, answers: trimmedAnswers });
    if (utf8ByteLength(serialized) <= SIGN_CEREMONY_DRAFT_MAX_BYTES) {
      return Object.keys(trimmedAnswers).length > 0 ? serialized : null;
    }
  }

  return null;
}

function parseDraftRecord(raw: string, now: number): CeremonyDraftRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CeremonyDraftRecord> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== SIGN_CEREMONY_DRAFT_SCHEMA_VERSION ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt) ||
      now - parsed.savedAt > SIGN_CEREMONY_DRAFT_TTL_MS ||
      parsed.savedAt > now + SIGN_CEREMONY_DRAFT_MAX_FUTURE_SKEW_MS ||
      !parsed.answers ||
      typeof parsed.answers !== 'object' ||
      Array.isArray(parsed.answers)
    ) {
      return null;
    }
    const cleanAnswers: Record<string, CeremonyDraftFieldAnswer> = {};
    for (const [fieldId, value] of Object.entries(parsed.answers)) {
      if (!fieldId) continue;
      const cleaned = sanitizeSingleDraftAnswer(value);
      if (cleaned) {
        cleanAnswers[fieldId] = cleaned;
      }
    }
    if (Object.keys(cleanAnswers).length === 0) {
      return null;
    }
    return {
      version: SIGN_CEREMONY_DRAFT_SCHEMA_VERSION,
      savedAt: parsed.savedAt,
      answers: cleanAnswers,
    };
  } catch {
    return null;
  }
}

function collectDraftStorageKeys(storage: CeremonyDraftStorage): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(SIGN_CEREMONY_DRAFT_STORAGE_PREFIX)) {
        keys.push(k);
      }
    }
  } catch {
    // Ignore storage enumeration errors.
  }
  return keys;
}

function extractDraftSavedAt(raw: string, now: number): number | null {
  const match = /"savedAt"\s*:\s*(\d+)/.exec(raw);
  if (!match?.[1]) return null;
  const savedAt = Number(match[1]);
  if (
    !Number.isFinite(savedAt) ||
    now - savedAt > SIGN_CEREMONY_DRAFT_TTL_MS ||
    savedAt > now + SIGN_CEREMONY_DRAFT_MAX_FUTURE_SKEW_MS
  ) {
    return null;
  }
  return savedAt;
}

function pruneAndEnforceLru(storage: CeremonyDraftStorage, activeKey: string, now: number): void {
  const keys = collectDraftStorageKeys(storage);
  const validOthers: Array<{ key: string; savedAt: number }> = [];

  for (const key of keys) {
    if (key === activeKey) continue;
    let raw: string | null = null;
    try {
      raw = storage.getItem(key);
    } catch {
      continue;
    }
    if (!raw) continue;
    const savedAt = extractDraftSavedAt(raw, now);
    if (savedAt === null) {
      try {
        storage.removeItem?.(key);
      } catch {
        // Ignore removal errors.
      }
      continue;
    }
    validOthers.push({ key, savedAt });
  }

  const maxOthers = Math.max(0, SIGN_CEREMONY_DRAFT_MAX_ENTRIES - 1);
  if (validOthers.length > maxOthers) {
    validOthers.sort((a, b) => a.savedAt - b.savedAt);
    const toEvict = validOthers.slice(0, validOthers.length - maxOthers);
    for (const item of toEvict) {
      try {
        storage.removeItem?.(item.key);
      } catch {
        // Ignore eviction errors.
      }
    }
  }
}

export async function loadCeremonyDraft(
  token: string,
  options: CeremonyDraftEligibility & {
    storage?: CeremonyDraftStorage | null | undefined;
    now?: number | undefined;
  } = {},
): Promise<CeremonyDraftRecord | null> {
  if (!isCeremonyDraftAllowed(options)) {
    return null;
  }
  const storage = options.storage === undefined ? getDefaultDraftStorage() : options.storage;
  if (!storage) return null;
  const key = await deriveCeremonyDraftKey(token);
  if (!key) return null;

  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  const now = options.now ?? Date.now();
  const parsed = parseDraftRecord(raw, now);
  if (!parsed) {
    try {
      storage.removeItem?.(key);
    } catch {
      // Ignore cleanup errors on corrupt or expired drafts.
    }
    return null;
  }
  return parsed;
}

export async function saveCeremonyDraft(
  token: string,
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  options: CeremonyDraftEligibility & {
    fields?: readonly PublicSignField[] | undefined;
    storage?: CeremonyDraftStorage | null | undefined;
    now?: number | undefined;
  } = {},
): Promise<boolean> {
  if (!isCeremonyDraftAllowed(options)) {
    return false;
  }
  const storage = options.storage === undefined ? getDefaultDraftStorage() : options.storage;
  if (!storage) return false;
  const key = await deriveCeremonyDraftKey(token);
  if (!key) return false;

  const cleanAnswers = sanitizeAnswersForDraft(answers, options.fields);
  if (Object.keys(cleanAnswers).length === 0) {
    try {
      storage.removeItem?.(key);
    } catch {
      // Ignore storage removal errors.
    }
    return false;
  }

  const now = options.now ?? Date.now();
  const serialized = serializeWithSizeCap({
    version: SIGN_CEREMONY_DRAFT_SCHEMA_VERSION,
    savedAt: now,
    answers: cleanAnswers,
  });
  if (!serialized) {
    return false;
  }

  pruneAndEnforceLru(storage, key, now);

  try {
    storage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

export async function clearCeremonyDraft(
  token: string,
  options: { storage?: CeremonyDraftStorage | null | undefined } = {},
): Promise<void> {
  const storage = options.storage === undefined ? getDefaultDraftStorage() : options.storage;
  if (!storage) return;
  const key = await deriveCeremonyDraftKey(token);
  if (!key) return;
  try {
    storage.removeItem?.(key);
  } catch {
    // Ignore storage removal errors.
  }
}

export function filterRestorableDraftAnswers(
  draft: CeremonyDraftRecord | null | undefined,
  viewFields: readonly PublicSignField[],
  currentAnswers: Readonly<Record<string, CeremonyFieldAnswer>> = {},
): RestorableDraftResult {
  const merged: Record<string, CeremonyFieldAnswer> = { ...currentAnswers };
  if (!draft || !draft.answers || typeof draft.answers !== 'object') {
    return { answers: merged, restoredFieldCount: 0 };
  }

  const fieldById = new Map(viewFields.map((field) => [field.id, field]));
  let restoredFieldCount = 0;

  for (const [fieldId, rawDraftAnswer] of Object.entries(draft.answers)) {
    const field = fieldById.get(fieldId);
    if (!field || field.fieldType === 'attachment' || field.fieldType === 'formula') {
      continue;
    }
    const clean = sanitizeSingleDraftAnswer(rawDraftAnswer);
    if (!clean) continue;

    if (field.fieldType === 'signature' || field.fieldType === 'initials' || field.fieldType === 'stamp') {
      if (!clean.signaturePngDataUrl) continue;
      merged[fieldId] = {
        ...merged[fieldId],
        signaturePngDataUrl: clean.signaturePngDataUrl,
        ...(clean.signatureKind ? { signatureKind: clean.signatureKind } : {}),
        ...(clean.signatureTypedText ? { signatureTypedText: clean.signatureTypedText } : {}),
      };
      restoredFieldCount += 1;
      continue;
    }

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

    // text, number, date, pricing_table
    if (!clean.valueText) continue;
    merged[fieldId] = {
      ...merged[fieldId],
      valueText: clean.valueText,
    };
    restoredFieldCount += 1;
  }

  return { answers: merged, restoredFieldCount };
}
