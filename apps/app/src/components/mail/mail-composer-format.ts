// SPDX-License-Identifier: AGPL-3.0-only
// Pure, deterministic plain-text formatting, strict link validation, and file-drag helpers
// for the Ludy Mail composer (Refs #13883).
// Outbound composed mail sends `text/plain` only, so these helpers never emit raw Markdown
// syntax such as **bold**, *italic*, or [label](url).
import { isValidEmailAddress, sanitizeAttachmentFilename } from './mail-utils.ts';

export type MailLinkValidationError =
  | 'empty'
  | 'control_chars'
  | 'invalid_scheme'
  | 'invalid_url';

export type MailLinkValidationResult =
  | { ok: true; url: string; protocol: 'https:' | 'http:' | 'mailto:' }
  | { ok: false; reason: MailLinkValidationError };

export interface TextEditResult {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

const DISALLOWED_FORMAT_CHAR_TEST_RE = /\p{Cf}/u;
const DISALLOWED_FORMAT_CHAR_ALL_RE = /\p{Cf}/gu;
const DISALLOWED_UNICODE_SPACE_RE = /[\p{Z}\p{Zl}\p{Zp}]/u;

function hasUnsafeUrlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return DISALLOWED_FORMAT_CHAR_TEST_RE.test(value) || DISALLOWED_UNICODE_SPACE_RE.test(value);
}

function cleanLinkLabel(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += ' ';
    } else {
      out += raw[i];
    }
  }
  return out.replace(DISALLOWED_FORMAT_CHAR_ALL_RE, '').replace(/\s+/g, ' ').trim();
}

function extractMailtoTarget(url: string): string {
  const afterScheme = url.slice('mailto:'.length);
  const queryIdx = afterScheme.indexOf('?');
  const rawAddress = queryIdx === -1 ? afterScheme : afterScheme.slice(0, queryIdx);
  try {
    return decodeURIComponent(rawAddress).trim();
  } catch {
    return '';
  }
}

/**
 * Validates an outbound link URL strictly.
 * Allows only `https:`, `http:`, and `mailto:`. Rejects `javascript:`, `data:`, `vbscript:`,
 * protocol-relative URLs, embedded credentials, backslashes, whitespace, and control/format chars.
 */
export function validateMailLinkUrl(raw: string): MailLinkValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }
  if (hasUnsafeUrlChars(raw.replace(/^[ \t]+|[ \t]+$/g, ''))) {
    return { ok: false, reason: 'control_chars' };
  }
  if (trimmed.startsWith('//') || trimmed.includes('\\')) {
    return { ok: false, reason: 'invalid_url' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
    if (schemeMatch) {
      const scheme = schemeMatch[1]!.toLowerCase();
      if (scheme !== 'https' && scheme !== 'http' && scheme !== 'mailto') {
        return { ok: false, reason: 'invalid_scheme' };
      }
    }
    return { ok: false, reason: 'invalid_url' };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'mailto:') {
    const address = extractMailtoTarget(trimmed);
    if (!address || !isValidEmailAddress(address)) {
      return { ok: false, reason: 'invalid_url' };
    }
    return { ok: true, url: trimmed, protocol: 'mailto:' };
  }

  if (protocol !== 'https:' && protocol !== 'http:') {
    return { ok: false, reason: 'invalid_scheme' };
  }
  if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'invalid_url' };
  }

  return { ok: true, url: parsed.toString(), protocol };
}

/**
 * Inserts a validated link as clean plain text (`label (url)` or bare `url`) so recipients
 * using `text/plain` email clients never see raw Markdown `[label](url)` syntax.
 */
export function insertPlainTextLink(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  url: string,
  label?: string,
): TextEditResult {
  const safeStart = Math.max(0, Math.min(selectionStart, text.length));
  const safeEnd = Math.max(safeStart, Math.min(selectionEnd, text.length));
  const cleanUrl = url.trim();
  const selected = text.slice(safeStart, safeEnd);
  const resolvedLabel = label !== undefined ? cleanLinkLabel(label) : cleanLinkLabel(selected);

  let snippet = cleanUrl;
  if (resolvedLabel) {
    const labelLower = resolvedLabel.toLowerCase();
    const isSameAsUrl = labelLower === cleanUrl.toLowerCase();
    const isSameAsMailto =
      cleanUrl.toLowerCase().startsWith('mailto:') &&
      labelLower === extractMailtoTarget(cleanUrl).toLowerCase();
    if (!isSameAsUrl && !isSameAsMailto) {
      snippet = `${resolvedLabel} (${cleanUrl})`;
    }
  }

  const nextText = `${text.slice(0, safeStart)}${snippet}${text.slice(safeEnd)}`;
  const caret = safeStart + snippet.length;
  return { text: nextText, selectionStart: caret, selectionEnd: caret };
}

const BULLET_PREFIX_RE = /^([ \t]*)[-*][ \t]+/;
const NUMBER_PREFIX_RE = /^([ \t]*)\d+\.[ \t]+/;

/**
 * Toggles plain-text bulleted (`- `) or numbered (`1. `, `2. `, ...) prefixes on the lines
 * covered by the active selection (or the current caret line).
 */
export function applyPlainTextList(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  kind: 'bullet' | 'number',
): TextEditResult {
  const safeStart = Math.max(0, Math.min(selectionStart, text.length));
  const safeEnd = Math.max(safeStart, Math.min(selectionEnd, text.length));

  const lineStart = safeStart === 0 ? 0 : text.lastIndexOf('\n', safeStart - 1) + 1;
  // When a multi-line selection stops right after a newline, leave the untouched following line alone.
  const effectiveEnd =
    safeEnd > safeStart && text[safeEnd - 1] === '\n' ? safeEnd - 1 : safeEnd;
  const nextNewline = text.indexOf('\n', effectiveEnd);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;

  const block = text.slice(lineStart, lineEnd);
  const lines = block.split('\n');
  const hasNonEmpty = lines.some((line) => line.replace(/\r$/, '').trim().length > 0);
  const targetRe = kind === 'bullet' ? BULLET_PREFIX_RE : NUMBER_PREFIX_RE;
  const otherRe = kind === 'bullet' ? NUMBER_PREFIX_RE : BULLET_PREFIX_RE;

  const allAlreadyFormatted =
    hasNonEmpty &&
    lines.every((line) => {
      const stripped = line.replace(/\r$/, '');
      return stripped.trim().length === 0 || targetRe.test(stripped);
    });

  let counter = 1;
  const nextLines = lines.map((line) => {
    const hasCr = line.endsWith('\r');
    const content = hasCr ? line.slice(0, -1) : line;
    const cr = hasCr ? '\r' : '';

    if (allAlreadyFormatted) {
      return `${content.replace(targetRe, '$1')}${cr}`;
    }

    if (hasNonEmpty && content.trim().length === 0) {
      return line;
    }

    const indentMatch = /^([ \t]*)/.exec(content);
    const indent = indentMatch ? indentMatch[1]! : '';
    const withoutOther = content.replace(otherRe, '$1').replace(targetRe, '$1');
    const body = withoutOther.slice(indent.length);
    const prefix = kind === 'bullet' ? '- ' : `${counter}. `;
    counter += 1;
    return `${indent}${prefix}${body}${cr}`;
  });

  const nextBlock = nextLines.join('\n');
  const nextText = `${text.slice(0, lineStart)}${nextBlock}${text.slice(lineEnd)}`;

  if (safeStart === safeEnd && lines.length === 1) {
    const delta = nextBlock.length - block.length;
    const nextCaret = Math.max(lineStart, Math.min(safeStart + delta, lineStart + nextBlock.length));
    return { text: nextText, selectionStart: nextCaret, selectionEnd: nextCaret };
  }

  return {
    text: nextText,
    selectionStart: lineStart,
    selectionEnd: lineStart + nextBlock.length,
  };
}

/**
 * Returns the minimal `[start, end)` replacement slice between two strings so `execCommand('insertText')`
 * can preserve the textarea's native Undo/Redo stack in browsers.
 */
export function computeMinimalTextDiff(
  before: string,
  after: string,
): { start: number; end: number; replacement: string } {
  let start = 0;
  const minLen = Math.min(before.length, after.length);
  while (start < minLen && before[start] === after[start]) {
    start += 1;
  }
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (
    beforeEnd > start &&
    afterEnd > start &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return {
    start,
    end: beforeEnd,
    replacement: after.slice(start, afterEnd),
  };
}

/**
 * Checks whether a drag event carries files (ignoring plain text, link, or internal UI drags).
 */
export function hasDraggedFiles(
  dataTransfer: Pick<DataTransfer, 'types'> | null | undefined,
): boolean {
  if (!dataTransfer || !dataTransfer.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

/**
 * Extracts dropped `File` objects from a drag event's DataTransfer, returning an empty array for non-file drags.
 */
export function extractDroppedFiles(
  dataTransfer: Pick<DataTransfer, 'types' | 'files'> | null | undefined,
): File[] {
  if (!dataTransfer || !dataTransfer.files || !hasDraggedFiles(dataTransfer)) return [];
  return Array.from(dataTransfer.files);
}

/**
 * Splits dropped files into accepted and oversized batches synchronously before any async upload starts,
 * so oversized-file rejections are reported immediately and never lost behind later draft saves.
 */
export function partitionDroppedFilesBySize<T extends { size: number }>(
  files: readonly T[],
  maxBytes: number,
): { accepted: T[]; oversized: T[] } {
  const accepted: T[] = [];
  const oversized: T[] = [];
  for (const file of files) {
    if (file.size > maxBytes) {
      oversized.push(file);
    } else {
      accepted.push(file);
    }
  }
  return { accepted, oversized };
}

export interface AttachmentFileIdentity {
  name: string;
  size?: number | undefined;
  lastModified?: number | undefined;
}

export interface SessionAttachmentFailure {
  fileKey: string;
  filename: string;
  reason: string;
}

export interface SessionAttachmentFailureState {
  sessionId: number;
  failures: readonly SessionAttachmentFailure[];
}

function attachmentFileKey(file: AttachmentFileIdentity): string {
  const safeName = sanitizeAttachmentFilename(file.name).toLowerCase();
  const sizePart = typeof file.size === 'number' ? String(file.size) : '';
  const modPart = typeof file.lastModified === 'number' ? String(file.lastModified) : '';
  return `${safeName}\0${sizePart}\0${modPart}`;
}

/**
 * Records a rejected/failed/skipped attachment for a composer session, keyed by filename, size,
 * and lastModified so distinct same-named files never collide and consecutive drops accumulate.
 */
export function addSessionAttachmentFailure(
  state: SessionAttachmentFailureState | null,
  sessionId: number,
  file: AttachmentFileIdentity,
  reason: string,
): SessionAttachmentFailureState {
  const safeName = sanitizeAttachmentFilename(file.name);
  const fileKey = attachmentFileKey(file);
  const base = state && state.sessionId === sessionId ? state.failures : [];
  const next = base.filter((entry) => entry.fileKey !== fileKey);
  next.push({ fileKey, filename: safeName, reason });
  return { sessionId, failures: next };
}

/**
 * Clears a previously failed attachment entry once that exact file (name, size, lastModified)
 * uploads successfully.
 */
export function clearSessionAttachmentFailure(
  state: SessionAttachmentFailureState | null,
  sessionId: number,
  file: AttachmentFileIdentity,
): SessionAttachmentFailureState | null {
  if (!state || state.sessionId !== sessionId) return null;
  const fileKey = attachmentFileKey(file);
  const next = state.failures.filter((entry) => entry.fileKey !== fileKey);
  return next.length === 0 ? null : { sessionId, failures: next };
}

/**
 * Carries unresolved attachment failures to a new composer session id (for draft reload or mailbox restore).
 */
export function rebindSessionAttachmentFailures(
  state: SessionAttachmentFailureState | null,
  nextSessionId: number,
): SessionAttachmentFailureState | null {
  if (!state || state.failures.length === 0) return null;
  return { sessionId: nextSessionId, failures: [...state.failures] };
}

/**
 * Builds the actionable banner text listing every unresolved failed/skipped file in the session
 * plus an explicit instruction telling the user how to proceed without them.
 */
export function formatSessionAttachmentFailureSummary(
  state: SessionAttachmentFailureState | null,
  sessionId: number,
  dismissHint: string,
): string | null {
  if (!state || state.sessionId !== sessionId || state.failures.length === 0) return null;
  const parts = state.failures.map((entry) => `${entry.reason} (${entry.filename})`);
  return `${parts.join(' ')} ${dismissHint}`.trim();
}

/**
 * Checks whether a queued send's own session recorded a new upload failure while waiting,
 * ignoring failures from any other composer session.
 */
export function hasSessionUploadFailureSince(
  countsBySession: ReadonlyMap<number, { count: number; lastError: string | null }>,
  sessionId: number,
  failuresBefore: number,
): { failed: boolean; lastError: string | null } {
  const entry = countsBySession.get(sessionId);
  if (!entry || entry.count <= failuresBefore) {
    return { failed: false, lastError: null };
  }
  return { failed: true, lastError: entry.lastError };
}

export type UploadAttachmentOutcome = 'uploaded' | 'failed' | 'conflict' | 'aborted';

/**
 * Computes the stable lookup key for parked attachment failures across mailbox switches and reloads.
 * Uses the server draft id when known so reopening an unrelated draft in the same mailbox never inherits them.
 */
export function attachmentStashKey(
  draftId: string | null | undefined,
  mailboxId: string | null | undefined,
): string | null {
  if (draftId) return `draft:${draftId}`;
  if (mailboxId) return `mailbox:${mailboxId}`;
  return null;
}

/**
 * Returns the remaining slice of a batch that must be recorded as unattached after an abort or conflict:
 * includes the current item `index` when it was not uploaded, or starts at `index + 1` when it succeeded.
 */
export function remainingUnattachedSlice<T>(
  files: readonly T[],
  index: number,
  outcome: UploadAttachmentOutcome,
): T[] {
  const startIndex = outcome === 'uploaded' ? index + 1 : index;
  return startIndex < files.length ? files.slice(startIndex) : [];
}
