// SPDX-License-Identifier: AGPL-3.0-only
// Linear-time RFC 5322 recipient validation and outbound MIME message builder for Ludy Mail (#13487).
// Rejects CR/LF/NUL header injection, enforces max 100 total recipients, and preserves threading headers.
import { randomBytes } from 'node:crypto';
import { DomainError } from '@ludy/kernel-runtime';

export const MAIL_MAX_RECIPIENTS = 100;
export const MAIL_MAX_SUBJECT_CHARS = 998;
export const MAIL_MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAIL_MAX_ATTACHMENTS = 20;

export interface MailRecipientAddress {
  email: string;
  name?: string | null | undefined;
}

export interface OutboundRfc822Attachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
  isInline?: boolean | undefined;
  contentId?: string | null | undefined;
}

export interface BuildOutboundRfc822Input {
  from: MailRecipientAddress;
  to: readonly MailRecipientAddress[];
  cc?: readonly MailRecipientAddress[] | undefined;
  bcc?: readonly MailRecipientAddress[] | undefined;
  subject: string;
  bodyText: string;
  bodyHtml?: string | null | undefined;
  rfcMessageId: string;
  inReplyTo?: string | null | undefined;
  references?: readonly string[] | undefined;
  date?: Date | undefined;
  attachments?: readonly OutboundRfc822Attachment[] | undefined;
  /**
   * Include `Bcc:` in the MIME headers. Must stay false for SMTP (which uses RCPT TO envelope
   * recipients and must never leak Bcc in headers), and true for Gmail `sendRaw` / Outlook Graph
   * `sendMime` (which parse Bcc from the MIME payload and strip it server-side before delivery).
   */
  includeBccHeader?: boolean | undefined;
}

const LOCAL_ALLOWED = new Set(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.!#$%&'*+/=?^_`{|}~-".split(''),
);

/**
 * Checks whether `raw` contains any ASCII control character (CR, LF, NUL, etc.) in O(n) time.
 */
export function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Linear-time RFC 5322 addr-spec validator (no backtracking regexes).
 * Rejects CR/LF/NUL, leading/trailing/consecutive dots, invalid labels, and lengths > 254.
 */
export function isValidRfc5322Email(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 3 || raw.length > 254) return false;
  if (raw !== raw.trim()) return false;
  if (hasControlChar(raw)) return false;

  const at = raw.indexOf('@');
  if (at <= 0 || at !== raw.lastIndexOf('@') || at >= raw.length - 1) return false;

  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  if (local.length === 0 || local.length > 64) return false;
  if (domain.length < 3 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;

  for (let i = 0; i < local.length; i += 1) {
    if (!LOCAL_ALLOWED.has(local[i]!)) return false;
  }

  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
    for (let i = 0; i < label.length; i += 1) {
      const ch = label.charCodeAt(i);
      const isAlphaNum =
        (ch >= 0x30 && ch <= 0x39) ||
        (ch >= 0x41 && ch <= 0x5a) ||
        (ch >= 0x61 && ch <= 0x7a) ||
        ch === 0x2d;
      if (!isAlphaNum) return false;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (tld.length < 2) return false;
  let allDigits = true;
  for (let i = 0; i < tld.length; i += 1) {
    const ch = tld.charCodeAt(i);
    if (ch < 0x30 || ch > 0x39) {
      allDigits = false;
      break;
    }
  }
  if (allDigits) return false;
  return true;
}

/**
 * Validates and normalizes recipient lists across To/Cc/Bcc (max 100 total, rejects CR/LF header injection).
 */
export function validateRecipientLists(input: {
  to: readonly MailRecipientAddress[];
  cc?: readonly MailRecipientAddress[] | undefined;
  bcc?: readonly MailRecipientAddress[] | undefined;
  requireAtLeastOne?: boolean;
}): {
  to: Array<{ email: string; name: string | null }>;
  cc: Array<{ email: string; name: string | null }>;
  bcc: Array<{ email: string; name: string | null }>;
  allEnvelopeRecipients: string[];
} {
  const normalizeList = (
    list: readonly MailRecipientAddress[] | undefined,
    field: string,
  ): Array<{ email: string; name: string | null }> => {
    const out: Array<{ email: string; name: string | null }> = [];
    for (const item of list ?? []) {
      if (typeof item.email !== 'string' || hasControlChar(item.email)) {
        throw new DomainError('MAIL_INVALID_RECIPIENT', 422, `${field}: địa chỉ email chứa ký tự điều khiển không hợp lệ`);
      }
      const email = item.email.trim().toLowerCase();
      if (!isValidRfc5322Email(email)) {
        throw new DomainError('MAIL_INVALID_RECIPIENT', 422, `${field}: địa chỉ email không hợp lệ`);
      }
      let name: string | null = null;
      if (typeof item.name === 'string') {
        if (hasControlChar(item.name)) {
          throw new DomainError('MAIL_HEADER_INJECTION', 422, `${field}: tên người nhận chứa ký tự điều khiển không hợp lệ`);
        }
        const trimmed = item.name.trim();
        if (trimmed.length > 200) {
          throw new DomainError('MAIL_INVALID_RECIPIENT', 422, `${field}: tên người nhận quá dài`);
        }
        name = trimmed.length > 0 ? trimmed : null;
      }
      out.push({ email, name });
    }
    return out;
  };

  const to = normalizeList(input.to, 'to');
  const cc = normalizeList(input.cc, 'cc');
  const bcc = normalizeList(input.bcc, 'bcc');
  const total = to.length + cc.length + bcc.length;
  if (input.requireAtLeastOne !== false && total === 0) {
    throw new DomainError('MAIL_RECIPIENT_REQUIRED', 422, 'Cần ít nhất một người nhận để gửi thư');
  }
  if (total > MAIL_MAX_RECIPIENTS) {
    throw new DomainError('MAIL_TOO_MANY_RECIPIENTS', 422, `Mỗi thư chỉ được gửi tối đa ${MAIL_MAX_RECIPIENTS} người nhận`);
  }

  const seen = new Set<string>();
  const allEnvelopeRecipients: string[] = [];
  for (const r of [...to, ...cc, ...bcc]) {
    if (!seen.has(r.email)) {
      seen.add(r.email);
      allEnvelopeRecipients.push(r.email);
    }
  }
  return { to, cc, bcc, allEnvelopeRecipients };
}

/**
 * Returns a canonical `<local@domain>` RFC 5322 Message-ID token when `raw` is conforming,
 * or `null` when `raw` is empty, oversized (>512), contains control chars/whitespace/nested angle brackets,
 * or lacks an `id-left@id-right` shape. Never throws.
 */
export function sanitizeRfcMessageId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  if (hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) {
    return null;
  }
  const inner = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  const at = inner.indexOf('@');
  if (
    inner.length < 3 ||
    inner.length > 510 ||
    inner.includes('<') ||
    inner.includes('>') ||
    /\s/.test(inner) ||
    at <= 0 ||
    at >= inner.length - 1
  ) {
    return null;
  }
  return `<${inner}>`;
}

/**
 * Validates an RFC 5322 Message-ID angle-bracket token (`<local@domain>`), rejecting CR/LF injection.
 */
export function normalizeRfcMessageId(raw: string): string {
  const sanitized = sanitizeRfcMessageId(raw);
  if (!sanitized) {
    throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Header Message-ID không hợp lệ');
  }
  return sanitized;
}

export function generateRfcMessageId(fromAddress: string, messageId: string): string {
  const at = fromAddress.indexOf('@');
  const domain = at > 0 ? fromAddress.slice(at + 1).toLowerCase() : 'ludy.local';
  const safeDomain = /^[a-z0-9.-]+$/.test(domain) ? domain : 'ludy.local';
  return `<${messageId}@${safeDomain}>`;
}

function encodeHeaderWords(value: string): string {
  if (hasControlChar(value)) {
    throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tiêu đề thư chứa ký tự điều khiển không hợp lệ');
  }
  let asciiOnly = true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      asciiOnly = false;
      break;
    }
  }
  if (asciiOnly) return foldAsciiHeaderValue(value);

  // Split by Unicode code points so each RFC 2047 encoded-word stays <= 75 octets (<= 42 raw UTF-8 bytes -> <= 56 base64 chars + 12 framing = 68 chars).
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (chunkBytes + chBytes > 42 && chunk.length > 0) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
      chunk = ch;
      chunkBytes = chBytes;
    } else {
      chunk += ch;
      chunkBytes += chBytes;
    }
  }
  if (chunk.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
  }
  return words.join('\r\n ');
}

function foldAsciiHeaderValue(value: string, maxLine = 78): string {
  if (value.length <= maxLine) return value;
  const parts = value.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const part of parts) {
    if (!current) {
      current = part;
    } else if (current.length + 1 + part.length <= maxLine) {
      current += ` ${part}`;
    } else {
      lines.push(current);
      current = part;
    }
  }
  if (current) lines.push(current);
  return lines.join('\r\n ');
}

function foldHeaderTokens(headerName: string, tokens: readonly string[], separator: ', ' | ' ', maxLine = 78): string {
  const prefix = `${headerName}: `;
  if (tokens.length === 0) return prefix.trimEnd();
  const lines: string[] = [];
  let current = `${prefix}${tokens[0]}`;
  for (let i = 1; i < tokens.length; i += 1) {
    const nextToken = tokens[i]!;
    if (current.length + separator.length + nextToken.length <= maxLine) {
      current += `${separator}${nextToken}`;
    } else {
      lines.push(separator === ', ' ? `${current},` : current);
      current = ` ${nextToken}`;
    }
  }
  lines.push(current);
  return lines.join('\r\n');
}

function formatAddress(addr: MailRecipientAddress): string {
  const email = addr.email.trim().toLowerCase();
  if (!isValidRfc5322Email(email)) {
    throw new DomainError('MAIL_INVALID_RECIPIENT', 422, 'Địa chỉ email không hợp lệ');
  }
  const name = addr.name?.trim();
  if (!name) return email;
  if (hasControlChar(name)) {
    throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tên hiển thị chứa ký tự điều khiển không hợp lệ');
  }
  let asciiOnly = true;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      asciiOnly = false;
      break;
    }
  }
  if (!asciiOnly) {
    return `${encodeHeaderWords(name)} <${email}>`;
  }
  const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}" <${email}>`;
}

function wrapBase64(bytes: Uint8Array): string {
  const b64 = Buffer.from(bytes).toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

const MAX_ATTACHMENT_FILENAME_CHARS = 200;
const MAX_FILENAME_EXTENSION_CHARS = 16;

/** Shortens `value` to at most `max` UTF-16 units without cutting a surrogate pair in half. */
function cutAtCodePoint(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** One-line file name in composed form (macOS hands out decomposed accents), cut before its extension when too long. */
function sanitizeAttachmentFilename(name: string): string {
  // oxlint-disable-next-line no-control-regex
  const stripped = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, '_').trim();
  if (stripped.length <= MAX_ATTACHMENT_FILENAME_CHARS) return stripped || 'attachment.bin';
  const dot = stripped.lastIndexOf('.');
  const extension = dot > 0 && stripped.length - dot <= MAX_FILENAME_EXTENSION_CHARS ? stripped.slice(dot) : '';
  const stem = extension ? stripped.slice(0, dot) : stripped;
  return `${cutAtCodePoint(stem, MAX_ATTACHMENT_FILENAME_CHARS - extension.length)}${extension}`;
}

/** Percent-encodes one character for an RFC 2231 extended parameter value. */
function encodeExtendedChar(ch: string): string {
  if (/^[A-Za-z0-9._-]$/.test(ch)) return ch;
  let out = '';
  for (const byte of Buffer.from(ch, 'utf8')) out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  return out;
}

/**
 * `Content-Type` and `Content-Disposition` lines of a file part. Header bytes must be ASCII, so any other name goes as
 * RFC 2231 `filename*` (in numbered sections when long, never split inside a character) and, for older mail apps, as
 * RFC 2047 encoded words in the `Content-Type` name.
 */
function buildFilePartHeaders(contentType: string, disposition: 'attachment' | 'inline', filename: string): string {
  const safeType = sanitizeContentType(contentType);
  const safeName = sanitizeAttachmentFilename(filename);
  if (/^[\x20-\x7e]*$/.test(safeName)) {
    return `Content-Type: ${safeType}; name="${safeName}"\r\nContent-Disposition: ${disposition}; filename="${safeName}"`;
  }

  const sections: string[] = [];
  let current = '';
  for (const ch of safeName) {
    const encoded = encodeExtendedChar(ch);
    if (current && current.length + encoded.length > 50) {
      sections.push(current);
      current = '';
    }
    current += encoded;
  }
  sections.push(current);
  const filenameParams =
    sections.length === 1
      ? `;\r\n filename*=UTF-8''${current}`
      : sections.map((section, i) => `;\r\n filename*${i}*=${i === 0 ? "UTF-8''" : ''}${section}`).join('');
  return `Content-Type: ${safeType};\r\n name="${encodeHeaderWords(safeName)}"\r\nContent-Disposition: ${disposition}${filenameParams}`;
}

function sanitizeContentType(ct: string): string {
  const cleaned = ct.trim().toLowerCase();
  if (hasControlChar(cleaned) || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleaned)) {
    return 'application/octet-stream';
  }
  return cleaned;
}

function sanitizeContentId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512 || hasControlChar(trimmed)) return null;
  const inner = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  if (inner.length === 0 || inner.includes('<') || inner.includes('>') || /\s/.test(inner)) return null;
  return `<${inner}>`;
}

/**
 * Builds an RFC 5322 / MIME outbound message string (CRLF line endings).
 * Never emits `Bcc` headers into the wire message; preserves `Message-ID`, `In-Reply-To`, and `References`.
 */
export function buildOutboundRfc822(input: BuildOutboundRfc822Input): {
  rawRfc822: string;
  envelopeRecipients: string[];
  rfcMessageId: string;
} {
  if (hasControlChar(input.subject)) {
    throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Tiêu đề thư chứa ký tự xuống dòng không hợp lệ');
  }
  if (input.subject.length > MAIL_MAX_SUBJECT_CHARS) {
    throw new DomainError('MAIL_SUBJECT_TOO_LONG', 422, 'Tiêu đề thư vượt quá giới hạn cho phép');
  }
  const validated = validateRecipientLists({
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    requireAtLeastOne: true,
  });

  const attachments = input.attachments ?? [];
  if (attachments.length > MAIL_MAX_ATTACHMENTS) {
    throw new DomainError('MAIL_TOO_MANY_ATTACHMENTS', 422, `Mỗi thư chỉ được đính kèm tối đa ${MAIL_MAX_ATTACHMENTS} tệp`);
  }
  let totalAttBytes = 0;
  for (const att of attachments) {
    totalAttBytes += att.content.byteLength;
    if (totalAttBytes > MAIL_MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
    }
  }

  const rfcMessageId = normalizeRfcMessageId(input.rfcMessageId);
  const dateHeader = (input.date ?? new Date()).toUTCString();
  const headers: string[] = [
    `Date: ${dateHeader}`,
    `From: ${formatAddress(input.from)}`,
  ];
  if (validated.to.length > 0) {
    headers.push(foldHeaderTokens('To', validated.to.map(formatAddress), ', '));
  }
  if (validated.cc.length > 0) {
    headers.push(foldHeaderTokens('Cc', validated.cc.map(formatAddress), ', '));
  }
  if (input.includeBccHeader === true && validated.bcc.length > 0) {
    headers.push(foldHeaderTokens('Bcc', validated.bcc.map(formatAddress), ', '));
  }
  headers.push(`Subject: ${encodeHeaderWords(input.subject)}`);
  headers.push(`Message-ID: ${rfcMessageId}`);
  if (input.inReplyTo) {
    if (hasControlChar(input.inReplyTo)) {
      throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Header Message-ID không hợp lệ');
    }
    const safeInReplyTo = sanitizeRfcMessageId(input.inReplyTo);
    if (safeInReplyTo) {
      headers.push(`In-Reply-To: ${safeInReplyTo}`);
    }
  }
  if (input.references && input.references.length > 0) {
    const seenRefs = new Set<string>();
    const refs: string[] = [];
    for (const rawRef of input.references.slice(-50)) {
      if (hasControlChar(rawRef)) {
        throw new DomainError('MAIL_HEADER_INJECTION', 422, 'Header Message-ID không hợp lệ');
      }
      const safeRef = sanitizeRfcMessageId(rawRef);
      if (safeRef && !seenRefs.has(safeRef)) {
        seenRefs.add(safeRef);
        refs.push(safeRef);
      }
    }
    if (refs.length > 0) {
      headers.push(foldHeaderTokens('References', refs, ' '));
    }
  }
  headers.push('MIME-Version: 1.0');

  const textPartBytes = Buffer.from(input.bodyText.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8');
  const hasHtml = typeof input.bodyHtml === 'string' && input.bodyHtml.length > 0;
  const htmlPartBytes = hasHtml ? Buffer.from(input.bodyHtml!.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8') : null;

  if (attachments.length === 0 && !htmlPartBytes) {
    headers.push('Content-Type: text/plain; charset="utf-8"');
    headers.push('Content-Transfer-Encoding: base64');
    return {
      rawRfc822: `${headers.join('\r\n')}\r\n\r\n${wrapBase64(textPartBytes)}`,
      envelopeRecipients: validated.allEnvelopeRecipients,
      rfcMessageId,
    };
  }

  const altBoundary = `ludy-alt-${randomBytes(12).toString('hex')}`;
  const buildBodySection = (): { contentTypeHeader: string; body: string } => {
    if (!htmlPartBytes) {
      return {
        contentTypeHeader: 'Content-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64',
        body: wrapBase64(textPartBytes),
      };
    }
    const parts = [
      `--${altBoundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(textPartBytes)}`,
      `--${altBoundary}\r\nContent-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(htmlPartBytes)}`,
      `--${altBoundary}--`,
    ];
    return {
      contentTypeHeader: `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      body: parts.join('\r\n'),
    };
  };

  let bodySection = buildBodySection();
  const inlineAttachments: Array<{ att: OutboundRfc822Attachment; safeCid: string }> = [];
  const regularAttachments: OutboundRfc822Attachment[] = [];
  for (const att of attachments) {
    const safeCid = sanitizeContentId(att.contentId);
    if (att.isInline === true && htmlPartBytes !== null && safeCid !== null) {
      inlineAttachments.push({ att, safeCid });
    } else {
      regularAttachments.push(att);
    }
  }

  if (inlineAttachments.length > 0) {
    const relBoundary = `ludy-rel-${randomBytes(12).toString('hex')}`;
    const relParts: string[] = [
      `--${relBoundary}\r\n${bodySection.contentTypeHeader}\r\n\r\n${bodySection.body}`,
    ];
    for (const { att, safeCid } of inlineAttachments) {
      relParts.push(
        `--${relBoundary}\r\n${buildFilePartHeaders(att.contentType, 'inline', att.filename)}\r\nContent-ID: ${safeCid}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(att.content)}`,
      );
    }
    relParts.push(`--${relBoundary}--`);
    bodySection = {
      contentTypeHeader: `Content-Type: multipart/related; boundary="${relBoundary}"`,
      body: relParts.join('\r\n'),
    };
  }

  if (regularAttachments.length === 0) {
    headers.push(bodySection.contentTypeHeader);
    return {
      rawRfc822: `${headers.join('\r\n')}\r\n\r\n${bodySection.body}`,
      envelopeRecipients: validated.allEnvelopeRecipients,
      rfcMessageId,
    };
  }

  const mixedBoundary = `ludy-mix-${randomBytes(12).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  const mixedParts: string[] = [
    `--${mixedBoundary}\r\n${bodySection.contentTypeHeader}\r\n\r\n${bodySection.body}`,
  ];
  for (const att of regularAttachments) {
    const disposition = att.isInline === true ? 'inline' : 'attachment';
    const safeCid = sanitizeContentId(att.contentId);
    const cidLine = safeCid ? `\r\nContent-ID: ${safeCid}` : '';
    mixedParts.push(
      `--${mixedBoundary}\r\n${buildFilePartHeaders(att.contentType, disposition, att.filename)}${cidLine}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(att.content)}`,
    );
  }
  mixedParts.push(`--${mixedBoundary}--`);

  return {
    rawRfc822: `${headers.join('\r\n')}\r\n\r\n${mixedParts.join('\r\n')}`,
    envelopeRecipients: validated.allEnvelopeRecipients,
    rfcMessageId,
  };
}

/** Attached file read back from a message of `buildOutboundRfc822`. */
export interface DetachedOutboundFile {
  filename: string;
  contentType: string;
  content: Buffer;
  isInline: boolean;
  contentId: string | null;
}

function readDetachedFile(part: string): DetachedOutboundFile | null {
  const headerEnd = part.indexOf('\r\n\r\n');
  if (headerEnd < 0) return null;
  const headers = part.slice(0, headerEnd).replace(/\r\n /g, ' ');
  const contentType = /^Content-Type: ([^;\r\n]+);/m.exec(headers)?.[1];
  const disposition = /^Content-Disposition: (attachment|inline);(.*)$/m.exec(headers);
  if (!contentType || !disposition || !/^Content-Transfer-Encoding: base64$/m.test(headers)) return null;
  const params = disposition[2]!;
  let filename = /^ filename="([^"]*)"$/.exec(params)?.[1];
  if (filename === undefined) {
    const encoded = [...params.matchAll(/; ?filename\*(?:\d+\*)?=([^;]*)|^ filename\*(?:\d+\*)?=([^;]*)/g)]
      .map((section) => section[1] ?? section[2] ?? '')
      .join('');
    if (!encoded.startsWith("UTF-8''")) return null;
    filename = decodeURIComponent(encoded.slice("UTF-8''".length));
  }
  return {
    filename,
    contentType,
    content: Buffer.from(part.slice(headerEnd + 4), 'base64'),
    isInline: disposition[1] === 'inline',
    contentId: /^Content-ID: <(.+)>$/m.exec(headers)?.[1] ?? null,
  };
}

/**
 * Takes the attached files out of a message of `buildOutboundRfc822`, for a provider that wants large files apart from
 * the message (#13982). Reads only what that builder writes; returns null for a message without attached files or of
 * another shape. Pictures shown inside the HTML body stay in the message.
 */
export function detachOutboundFiles(rawRfc822: string): { rawRfc822: string; files: DetachedOutboundFile[] } | null {
  const headerEnd = rawRfc822.indexOf('\r\n\r\n');
  if (headerEnd < 0) return null;
  // The builder writes this header last, and its boundary is random.
  const mixed = /\r\nContent-Type: multipart\/mixed; boundary="(ludy-mix-[0-9a-f]{24})"$/.exec(rawRfc822.slice(0, headerEnd));
  if (!mixed) return null;
  const sections = `\r\n${rawRfc822.slice(headerEnd + 4)}`.split(`\r\n--${mixed[1]}`);
  // Before the first boundary: nothing. After the last one: the closing `--`.
  if (sections.length < 4 || sections[0] !== '' || sections.at(-1) !== '--') return null;
  const parts = sections.slice(1, -1).map((section) => section.slice(2));
  const files: DetachedOutboundFile[] = [];
  for (const part of parts.slice(1)) {
    const file = readDetachedFile(part);
    if (!file) return null;
    files.push(file);
  }
  return { rawRfc822: `${rawRfc822.slice(0, mixed.index)}\r\n${parts[0]!}`, files };
}
