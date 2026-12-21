// SPDX-License-Identifier: AGPL-3.0-only
// The text another screen hands to a conversation's reply box while the Inbox is still opening (meetings integrations B5, #3169). The reply box only listens for REPLY_INSERT_EVENT
// while its thread is on screen, so a screen that has to navigate to the thread first leaves the text here and the box takes it once on mount. It lives in sessionStorage (this tab
// only), is keyed by the conversation, is taken once, is dropped when it is older than a few minutes or when another thread's box opens, and is never put in the address (a URL
// reaches logs and history). Nothing is sent from here: the person reads the text in the box, edits it and presses Send. No React imports, so it is unit tested.
const KEY = 'ludy:reply-handoff';
export const REPLY_HANDOFF_MAX_AGE_MS = 5 * 60_000;
export const REPLY_HANDOFF_MAX_CONVERSATION_ID_LENGTH = 256;
export const REPLY_HANDOFF_MAX_TEXT_LENGTH = 32_768;

// Worst-case JSON serialization escapes each code unit as \uXXXX (6 chars) plus envelope keys/metadata.
const REPLY_HANDOFF_MAX_RAW_JSON_LENGTH = REPLY_HANDOFF_MAX_TEXT_LENGTH * 6 + 1024;
const INVALID_CONVERSATION_ID_RE = /[\s\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]/u;
// Strips NUL and C0/C1 controls (preserving \t and \n), BiDi overrides/isolates/marks, zero-width spoilers,
// line/paragraph separators, BOM, Unicode Tags, and lone UTF-16 surrogates while preserving valid emoji pairs.
const UNSAFE_TEXT_CHARS_RE =
  /(?:(?![\t\n])\p{Cc}|[\u061C\u200B\u200C\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}\p{Cs}])/gu;

interface Handoff {
  conversationId: string;
  text: string;
  at: number;
}

const store = (): Storage | null => {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
};

function clearStoredHandoff(storage: Storage): void {
  try {
    storage.removeItem(KEY);
  } catch {
    // Best-effort cleanup so a stale prior-conversation handoff never lingers on failure.
  }
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function normalizeConversationId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > REPLY_HANDOFF_MAX_CONVERSATION_ID_LENGTH) return null;
  if (value.trim() !== value || INVALID_CONVERSATION_ID_RE.test(value)) return null;
  return value;
}

function sanitizeHandoffText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Bound raw input before regex/NFC work to avoid pathological memory use.
  if (value.length === 0 || value.length > REPLY_HANDOFF_MAX_TEXT_LENGTH * 2) return null;
  const cleaned = value
    .replace(/\r\n?/gu, '\n')
    .replace(UNSAFE_TEXT_CHARS_RE, '')
    .normalize('NFC')
    .replace(UNSAFE_TEXT_CHARS_RE, '');
  if (cleaned.length > REPLY_HANDOFF_MAX_TEXT_LENGTH || cleaned.trim().length === 0) return null;
  return cleaned;
}

/** Leaves the text for the reply box of this conversation. Returns false when the browser keeps nothing (the caller then opens the thread without a text). */
export function putReplyHandoff(conversationId: string, text: string, now: number = Date.now()): boolean {
  const s = store();
  if (!s) return false;
  const validId = normalizeConversationId(conversationId);
  const cleanText = sanitizeHandoffText(text);
  if (validId === null || cleanText === null || !isValidTimestamp(now)) {
    clearStoredHandoff(s);
    return false;
  }
  try {
    s.setItem(KEY, JSON.stringify({ conversationId: validId, text: cleanText, at: now } satisfies Handoff));
    return true;
  } catch {
    clearStoredHandoff(s);
    return false;
  }
}

/** What waits for this conversation's box, once: it is removed whatever it holds (taken, too old, or left for another thread), so it can never reach a later box. */
export function takeReplyHandoff(conversationId: string, now: number = Date.now()): string | null {
  const s = store();
  if (!s) return null;
  try {
    const raw = s.getItem(KEY);
    if (raw === null) return null;
    s.removeItem(KEY);
    const validId = normalizeConversationId(conversationId);
    if (validId === null || !isValidTimestamp(now)) return null;
    if (typeof raw !== 'string' || raw.length > REPLY_HANDOFF_MAX_RAW_JSON_LENGTH) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      !Object.hasOwn(record, 'conversationId') ||
      !Object.hasOwn(record, 'text') ||
      !Object.hasOwn(record, 'at') ||
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    ) {
      return null;
    }
    const storedId = normalizeConversationId(record.conversationId);
    if (storedId === null || storedId !== validId) return null;
    if (!isValidTimestamp(record.at)) return null;
    const age = now - record.at;
    if (!Number.isFinite(age) || age < 0 || age > REPLY_HANDOFF_MAX_AGE_MS) return null;
    return sanitizeHandoffText(record.text);
  } catch {
    return null;
  }
}
