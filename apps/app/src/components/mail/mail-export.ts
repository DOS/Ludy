// SPDX-License-Identifier: AGPL-3.0-only
// Header-injection-safe RFC 5322 `.eml` summary archive builder for Ludy Mail (#13864).
// - Strips CR, LF, NUL, and all ASCII control characters from every header value.
// - Encodes non-ASCII header text as codepoint-safe RFC 2047 UTF-8 Base64 words (<= 75 chars each).
// - Normalizes body newlines to CRLF and encodes UTF-8 bodies as 76-char Base64 (RFC 2045).
// - Multi-message threads export as multipart/mixed with collision-free boundary and message/rfc822 parts.
// - Includes an explicit note that this is a summary archive (raw HTML source and attachment bytes are not embedded).
import {
  formatAttachmentSize,
  isValidEmailAddress,
  sanitizeAttachmentFilename,
} from './mail-utils.ts';
import type { MailAddress, MailAttachmentView, MailMessageView, MailThreadDetailView } from './types.ts';

const CRLF = '\r\n';
const EXPORT_SUMMARY_NOTE =
  'Exported by Ludy Mail (summary archive: plain-text body and metadata only; raw server HTML source and attachment binary bytes are not embedded).';

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    for (let j = 0; j < slice.length; j += 1) {
      binary += String.fromCharCode(slice[j]!);
    }
  }
  return btoa(binary);
}

function wrapLines(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  const lines: string[] = [];
  for (let i = 0; i < value.length; i += maxLen) {
    lines.push(value.slice(i, i + maxLen));
  }
  return lines.join(CRLF);
}

/**
 * Strips all ASCII control characters (including CR, LF, and NUL) and collapses whitespace
 * so untrusted strings can never inject extra RFC 5322 headers.
 */
export function sanitizeRfc5322HeaderValue(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (code <= 0x1f || code === 0x7f) {
      continue;
    } else {
      out += raw[i]!;
    }
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function foldAsciiHeader(clean: string, maxLen = 76): string | null {
  if (clean.length <= maxLen) return clean;
  const lines: string[] = [];
  let remaining = clean;
  while (remaining.length > maxLen) {
    const splitAt = remaining.lastIndexOf(' ', maxLen);
    if (splitAt <= 0) {
      // Single non-whitespace token exceeds maxLen (e.g. a long URL): return null so caller
      // RFC-2047-encodes it instead of inserting a space that alters the unfolded value.
      return null;
    }
    lines.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt + 1);
  }
  if (remaining.length > 0) lines.push(remaining);
  return lines.join(`${CRLF} `);
}

/**
 * Encodes a header value safely for RFC 5322: strips control chars first, folds
 * printable ASCII only at existing spaces (never splitting a long token), and encodes
 * non-ASCII strings, ASCII strings containing literal `=?`, or ASCII strings with
 * >76-char tokens into RFC 2047 Base64 words (each <= 75 chars, split strictly on
 * Unicode codepoint boundaries).
 */
export function encodeRfc2047Header(raw: string): string {
  const clean = sanitizeRfc5322HeaderValue(raw);
  if (!clean) return '';
  if (isPrintableAscii(clean) && !clean.includes('=?')) {
    const folded = foldAsciiHeader(clean);
    if (folded !== null) return folded;
  }

  const encoder = new TextEncoder();
  const words: string[] = [];
  let currentText = '';
  let currentByteLen = 0;
  // `=?UTF-8?B?` (10) + `?=` (2) = 12 chars overhead -> max 63 base64 chars -> max 45 raw bytes.
  const maxChunkBytes = 45;

  for (const ch of clean) {
    const chBytes = encoder.encode(ch);
    if (currentByteLen > 0 && currentByteLen + chBytes.length > maxChunkBytes) {
      words.push(`=?UTF-8?B?${bytesToBase64(encoder.encode(currentText))}?=`);
      currentText = ch;
      currentByteLen = chBytes.length;
    } else {
      currentText += ch;
      currentByteLen += chBytes.length;
    }
  }
  if (currentText.length > 0) {
    words.push(`=?UTF-8?B?${bytesToBase64(encoder.encode(currentText))}?=`);
  }
  return words.join(`${CRLF} `);
}

function escapeQuotedAscii(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function needsAsciiQuotes(raw: string): boolean {
  return /[()<>@,;:\\":.[\]]/.test(raw);
}

/**
 * Formats a single mailbox entry safely for `From`, `To`, `Cc`, or `Reply-To`.
 * Returns null if the address fails strict validation (blocking header/recipient injection).
 */
export function formatRfc5322Mailbox(entry: MailAddress): string | null {
  if (hasControlChars(entry.address)) {
    return null;
  }
  const rawAddr = entry.address.trim();
  if (!rawAddr || rawAddr.includes('<') || rawAddr.includes('>') || rawAddr.includes(',') || rawAddr.includes(';')) {
    return null;
  }
  const addr = rawAddr.toLowerCase();
  if (!isValidEmailAddress(addr)) {
    return null;
  }
  const cleanName = entry.name ? sanitizeRfc5322HeaderValue(entry.name) : '';
  if (!cleanName || cleanName.toLowerCase() === addr) {
    return `<${addr}>`;
  }
  if (isPrintableAscii(cleanName) && !cleanName.includes('=?')) {
    const formattedName = needsAsciiQuotes(cleanName) ? `"${escapeQuotedAscii(cleanName)}"` : cleanName;
    return `${formattedName} <${addr}>`;
  }
  return `${encodeRfc2047Header(cleanName)} <${addr}>`;
}

/**
 * Formats a list of addresses into an RFC 5322 mailbox list folded one address per line
 * so large recipient lists never exceed the 998-character line length limit.
 */
export function formatRfc5322MailboxList(addresses: readonly MailAddress[]): string {
  const out: string[] = [];
  for (const entry of addresses) {
    const formatted = formatRfc5322Mailbox(entry);
    if (formatted) out.push(formatted);
  }
  return out.join(`,${CRLF} `);
}

/**
 * Validates and normalizes an RFC 5322 Message-ID token (strictly angle-bracketed,
 * zero control characters, spaces, or nested angle brackets).
 */
export function sanitizeMessageIdHeader(raw: string | null | undefined): string | null {
  if (!raw || hasControlChars(raw)) return null;
  const clean = raw.trim();
  if (!clean) return null;
  const inner =
    clean.startsWith('<') && clean.endsWith('>') ? clean.slice(1, -1).trim() : clean;
  if (!inner || inner.length > 250) return null;
  if (/[\s<>]/.test(inner)) return null;
  if (!isPrintableAscii(inner)) return null;
  return `<${inner}>`;
}

/**
 * Formats an ISO timestamp as an IMF-fixdate string valid in RFC 5322 `Date:` headers.
 */
export function formatRfc5322Date(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toUTCString();
}

/**
 * Normalizes body newlines to CRLF, strips NUL bytes, encodes as UTF-8 Base64,
 * and wraps lines at 76 characters per RFC 2045 Section 6.8.
 */
export function encodeBase64MimeBody(text: string): string {
  const normalized = text
    .replaceAll('\0', '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\n', CRLF);
  const bytes = new TextEncoder().encode(normalized);
  return wrapLines(bytesToBase64(bytes), 76);
}

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function cleanEmlFilenamePart(raw: string, maxCodepoints = 80): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const code = ch.charCodeAt(0);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      ch === '/' ||
      ch === '\\' ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f
    ) {
      continue;
    }
    out += ch;
  }
  const normalized = out
    .replace(/[<>:"|?*]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return Array.from(normalized).slice(0, maxCodepoints).join('').replace(/[.-]+$/g, '');
}

/**
 * Produces a filesystem-safe `.eml` filename with control chars, separators,
 * bidi overrides, reserved characters, and Windows device names neutralized.
 * Falls back to `fallbackId` whenever `subject` is empty or holds only stripped chars.
 */
export function buildEmlFilename(subject: string, fallbackId: string): string {
  const fromSubject = cleanEmlFilenamePart(subject.trim());
  const fromFallback = cleanEmlFilenamePart(fallbackId.trim(), 40);
  const candidate = fromSubject || fromFallback || 'email';
  const finalBase = WINDOWS_RESERVED_NAME_RE.test(candidate) ? `_${candidate}` : candidate;
  return finalBase.toLowerCase().endsWith('.eml') ? finalBase : `${finalBase}.eml`;
}

function buildAttachmentMetadataSummary(attachments: readonly MailAttachmentView[]): string {
  const visible = attachments.filter((att) => !att.isInline);
  if (visible.length === 0) return '';
  const lines = visible.map((att) => {
    const safeName = sanitizeAttachmentFilename(att.filename);
    const safeType = sanitizeRfc5322HeaderValue(att.contentType || 'application/octet-stream');
    return `- ${safeName} (${safeType}, ${formatAttachmentSize(att.sizeBytes)})`;
  });
  return ['', '---', 'Attachments (metadata only; binary bytes not embedded in this summary export):', ...lines].join(CRLF);
}

function buildExportNoteFooter(hasAttachments: boolean): string {
  const note = hasAttachments
    ? EXPORT_SUMMARY_NOTE
    : 'Exported by Ludy Mail (summary archive: plain-text body and metadata only; raw server HTML source is not embedded).';
  return ['', '---', note].join(CRLF);
}

/**
 * Builds a single header-injection-safe RFC 5322 `.eml` message from a loaded MailMessageView.
 */
export function buildMessageEml(
  message: MailMessageView,
  options?: { includeExportNote?: boolean | undefined },
): string {
  const includeExportNote = options?.includeExportNote ?? true;
  const headers: string[] = [];

  const fromHeader = formatRfc5322Mailbox(message.from);
  if (fromHeader) headers.push(`From: ${fromHeader}`);

  const toHeader = formatRfc5322MailboxList(message.to);
  if (toHeader) headers.push(`To: ${toHeader}`);

  const ccHeader = formatRfc5322MailboxList(message.cc);
  if (ccHeader) headers.push(`Cc: ${ccHeader}`);

  if (message.replyTo && message.replyTo.length > 0) {
    const replyToHeader = formatRfc5322MailboxList(message.replyTo);
    if (replyToHeader) headers.push(`Reply-To: ${replyToHeader}`);
  }

  const subjectHeader = encodeRfc2047Header(message.subject);
  headers.push(`Subject: ${subjectHeader}`);

  const dateHeader = formatRfc5322Date(message.sentAt);
  if (dateHeader) headers.push(`Date: ${dateHeader}`);

  const messageId = sanitizeMessageIdHeader(message.rfcMessageId);
  if (messageId) headers.push(`Message-ID: ${messageId}`);

  const inReplyTo = sanitizeMessageIdHeader(message.inReplyTo);
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);

  if (message.referencesIds && message.referencesIds.length > 0) {
    const refs = message.referencesIds
      .map((ref) => sanitizeMessageIdHeader(ref))
      .filter((ref): ref is string => ref !== null);
    if (refs.length > 0) {
      headers.push(`References: ${refs.join(`${CRLF} `)}`);
    }
  }

  const visibleAttachments = message.attachments.filter((att) => !att.isInline);
  const safeStatus = sanitizeRfc5322HeaderValue(message.status);
  headers.push('MIME-Version: 1.0');
  if (safeStatus) {
    headers.push(`X-Ludy-Message-Status: ${safeStatus}`);
  }
  headers.push('X-Ludy-Export-Format: summary-archive');
  if (includeExportNote) {
    headers.push(`X-Ludy-Export-Note: ${sanitizeRfc5322HeaderValue(EXPORT_SUMMARY_NOTE)}`);
  }
  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push('Content-Transfer-Encoding: base64');

  const bodyParts: string[] = [];
  if (message.status !== 'received' && message.status !== 'sent') {
    bodyParts.push(`[Message status: ${safeStatus.toUpperCase()}]`);
  }
  bodyParts.push(message.bodyText || '');
  if (visibleAttachments.length > 0) {
    bodyParts.push(buildAttachmentMetadataSummary(message.attachments));
  }
  if (includeExportNote) {
    bodyParts.push(buildExportNoteFooter(visibleAttachments.length > 0));
  }
  const encodedBody = encodeBase64MimeBody(bodyParts.join(CRLF));

  return `${headers.join(CRLF)}${CRLF}${CRLF}${encodedBody}${CRLF}`;
}

function randomHexToken(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function generateSafeBoundary(parts: readonly string[], seed: string): string {
  const safeSeed = seed.replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'thread';
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `ludy-mail-${safeSeed}-${randomHexToken(12)}`;
    if (parts.every((part) => !part.includes(candidate))) {
      return candidate;
    }
  }
  return `ludy-mail-${safeSeed}-${randomHexToken(24)}`;
}

/**
 * Builds an RFC 5322 `.eml` archive for an entire thread:
 * - 1 message: direct RFC 5322 message.
 * - >= 2 messages: `multipart/mixed` containing each message as a `message/rfc822` part.
 * - 0 messages: minimal metadata summary `.eml`.
 */
export function buildThreadEml(thread: MailThreadDetailView): string {
  if (thread.messages.length === 1) {
    return buildMessageEml(thread.messages[0]!, { includeExportNote: true });
  }

  if (thread.messages.length === 0) {
    const headers: string[] = [
      `Subject: ${encodeRfc2047Header(thread.subject)}`,
      ...(formatRfc5322Date(thread.lastMessageAt)
        ? [`Date: ${formatRfc5322Date(thread.lastMessageAt)!}`]
        : []),
      'MIME-Version: 1.0',
      'X-Ludy-Export-Format: summary-archive',
      `X-Ludy-Export-Note: ${sanitizeRfc5322HeaderValue(EXPORT_SUMMARY_NOTE)}`,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
    ];
    const body = encodeBase64MimeBody(
      `${thread.snippet || ''}${buildExportNoteFooter(thread.hasAttachments)}`,
    );
    return `${headers.join(CRLF)}${CRLF}${CRLF}${body}${CRLF}`;
  }

  const messageParts = thread.messages.map((msg) => buildMessageEml(msg, { includeExportNote: false }));
  const boundary = generateSafeBoundary(messageParts, thread.id);
  const firstFrom = formatRfc5322Mailbox(thread.messages[0]!.from);
  const threadDate = formatRfc5322Date(thread.lastMessageAt);

  const outerHeaders: string[] = [
    ...(firstFrom ? [`From: ${firstFrom}`] : []),
    `Subject: ${encodeRfc2047Header(thread.subject)}`,
    ...(threadDate ? [`Date: ${threadDate}`] : []),
    'MIME-Version: 1.0',
    'X-Ludy-Export-Format: summary-archive-thread',
    `X-Ludy-Export-Note: ${sanitizeRfc5322HeaderValue(EXPORT_SUMMARY_NOTE)}`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];

  const hasAnyAttachment = thread.messages.some((msg) =>
    msg.attachments.some((att) => !att.isInline),
  );
  const introPart = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    encodeBase64MimeBody(
      `Thread: ${sanitizeRfc5322HeaderValue(thread.subject) || '(No subject)'}${CRLF}` +
        `Messages: ${thread.messages.length}` +
        buildExportNoteFooter(hasAnyAttachment),
    ),
  ].join(CRLF);

  const wrappedMessages = messageParts.map((part, idx) =>
    [
      `--${boundary}`,
      'Content-Type: message/rfc822',
      'Content-Transfer-Encoding: 8bit',
      `Content-Disposition: inline; filename="message-${idx + 1}.eml"`,
      '',
      part.replace(/\r\n$/, ''),
    ].join(CRLF),
  );

  return `${outerHeaders.join(CRLF)}${CRLF}${CRLF}${introPart}${CRLF}${wrappedMessages.join(CRLF)}${CRLF}--${boundary}--${CRLF}`;
}

/**
 * Triggers a client-side `.eml` download and revokes the temporary `blob:` URL cleanly.
 */
export function downloadEmlFile(filename: string, emlContent: string): void {
  const safeName = buildEmlFilename(filename.replace(/\.eml$/i, ''), 'email');
  const blob = new Blob([emlContent], { type: 'message/rfc822;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
