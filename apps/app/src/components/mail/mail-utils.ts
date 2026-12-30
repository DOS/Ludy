// SPDX-License-Identifier: AGPL-3.0-only
// Pure, deterministic helpers for Ludy Mail UI: linear-time email validation, filename sanitization,
// preview URL safety checks, keyboard shortcut target guards, and formatting.
import { resolveMailReplyRecipients } from '@ludy/kernel-contract';
import type {
  MailAccountStatus,
  MailAddress,
  MailAiCategory,
  MailFolderKind,
  MailMessageView,
} from './types.ts';

export const MAIL_SANDBOX_POLICY = 'allow-popups allow-popups-to-escape-sandbox';

export const MAIL_MAX_RECIPIENTS = 100;

export const MAIL_FOLDER_LABELS: Record<MailFolderKind, string> = {
  inbox: 'Hộp thư đến',
  sent: 'Đã gửi',
  drafts: 'Nháp',
  archive: 'Lưu trữ',
  spam: 'Thư rác',
  trash: 'Thùng rác',
  custom: 'Thư mục',
};

export const MAIL_AI_CATEGORY_LABELS: Record<MailAiCategory, string> = {
  customer: 'Khách hàng',
  supplier: 'Nhà cung cấp',
  invoice: 'Hóa đơn',
  internal: 'Nội bộ',
  newsletter: 'Bản tin',
  other: 'Khác',
};

export const MAIL_ACCOUNT_STATUS_LABELS: Record<MailAccountStatus, string> = {
  active: 'Đang hoạt động',
  paused: 'Tạm dừng',
  needs_reauth: 'Cần kết nối lại',
  disconnected: 'Đã ngắt kết nối',
  suspended: 'Đã tạm khóa',
};

export const MAIL_SHORTCUTS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'j', label: 'Hội thoại tiếp theo' },
  { key: 'k', label: 'Hội thoại trước đó' },
  { key: 'r', label: 'Trả lời hội thoại đang mở' },
  { key: 'a', label: 'Trả lời tất cả' },
  { key: 'f', label: 'Chuyển tiếp hội thoại đang mở' },
  { key: 'e', label: 'Lưu trữ hội thoại đang mở hoặc đã chọn' },
  { key: 's', label: 'Gắn hoặc bỏ gắn sao' },
  { key: '#', label: 'Chuyển vào thùng rác' },
  { key: 'c', label: 'Soạn thư mới' },
  { key: '/', label: 'Tìm kiếm email' },
  { key: 'Escape', label: 'Đóng khung soạn hoặc quay lại' },
  { key: '?', label: 'Mở hoặc ẩn bảng phím tắt' },
];

const LOCAL_CHAR_OK = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_OK = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const PREVIEW_BASE_ORIGIN = 'https://ludy.invalid';

function hasAsciiControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strips trailing angle-bracket display format ("Name <user@example.com>") and normalizes casing.
 */
export function normalizeEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  const lt = trimmed.lastIndexOf('<');
  const gt = trimmed.lastIndexOf('>');
  if (lt !== -1 && gt === trimmed.length - 1 && gt > lt) {
    return trimmed.slice(lt + 1, gt).trim().toLowerCase();
  }
  return trimmed.toLowerCase();
}

/**
 * Linear-time RFC 5322 email address check (rejects header injection, control chars, whitespace, and oversized parts).
 */
export function isValidEmailAddress(raw: string): boolean {
  if (hasAsciiControlChars(raw)) return false;
  const trimmed = raw.trim();
  const lt = trimmed.lastIndexOf('<');
  const gt = trimmed.lastIndexOf('>');
  if ((lt !== -1 || gt !== -1) && !(lt !== -1 && gt === trimmed.length - 1 && gt > lt)) {
    return false;
  }
  const value = normalizeEmailAddress(trimmed);
  if (value.length < 3 || value.length > 254) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 32 || code === 127) return false;
  }
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > 64 || domain.length < 3 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (!LOCAL_CHAR_OK.test(local)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_OK.test(label)) return false;
  }
  const tld = labels[labels.length - 1] ?? '';
  return tld.length >= 2 && !/^\d+$/.test(tld);
}

/**
 * Splits a comma, semicolon, or newline delimited list of email addresses into valid and invalid entries.
 */
export function parseEmailInputList(raw: string): { valid: string[]; invalid: string[] } {
  const parts = raw
    .split(/[,;\n\r]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (isValidEmailAddress(part)) {
      const normalized = normalizeEmailAddress(part);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        valid.push(normalized);
      }
    } else {
      invalid.push(part);
    }
  }
  return { valid, invalid };
}

/**
 * Removes path traversal separators, control characters, and Unicode bidi overrides from attachment filenames.
 */
export function sanitizeAttachmentFilename(filename: string): string {
  let out = '';
  for (let i = 0; i < filename.length; i += 1) {
    const ch = filename[i]!;
    const code = ch.charCodeAt(0);
    // Skip ASCII control chars, DEL, path separators, and bidi override/isolate codepoints.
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
  const cleaned = out.trim().replace(/^\.+/, '');
  return cleaned.length > 0 ? cleaned.slice(0, 180) : 'tep-dinh-kem';
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/**
 * Allows only same-origin relative preview paths (/api/...) or explicit https/http URLs.
 * Rejects control characters, javascript:, data:, vbscript:, blob:, and protocol-relative // URLs.
 */
export function isSafePreviewUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  if (hasAsciiControlChars(url)) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return false;
    try {
      const resolved = new URL(trimmed, PREVIEW_BASE_ORIGIN);
      return resolved.origin === PREVIEW_BASE_ORIGIN;
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Resolves the safe iframe src URL for a message, respecting default-blocked remote images.
 */
export function resolvePreviewUrl(
  message: Pick<MailMessageView, 'htmlPreviewUrl' | 'htmlPreviewWithImagesUrl'>,
  allowRemoteImages: boolean,
): string | null {
  if (allowRemoteImages && isSafePreviewUrl(message.htmlPreviewWithImagesUrl)) {
    return message.htmlPreviewWithImagesUrl.trim();
  }
  if (!isSafePreviewUrl(message.htmlPreviewUrl)) {
    return null;
  }
  const baseUrl = message.htmlPreviewUrl.trim();
  if (!allowRemoteImages) {
    return baseUrl;
  }
  const isRelative = baseUrl.startsWith('/');
  const parsed = new URL(baseUrl, PREVIEW_BASE_ORIGIN);
  if (!parsed.searchParams.has('allowRemoteImages')) {
    parsed.searchParams.set('allowRemoteImages', '1');
  }
  return isRelative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
}

/**
 * Formats an address for display ("Nguyen An <an@example.com>" or just "an@example.com").
 */
export function formatMailAddress(entry: MailAddress): string {
  const name = entry.name?.trim();
  if (name && name.toLowerCase() !== entry.address.trim().toLowerCase()) {
    return `${name} <${entry.address}>`;
  }
  return entry.address;
}

/** The addresses answers go to when Reply-To sends them somewhere else than the sender, else an empty list. */
export function differentReplyTo(
  message: Pick<MailMessageView, 'direction' | 'from' | 'to' | 'replyTo'>,
  selfEmail: string,
): MailAddress[] {
  const entry = (a: MailAddress) => ({ email: a.address, name: a.name ?? null });
  const { to } = resolveMailReplyRecipients({
    direction: message.direction,
    from: entry(message.from),
    to: message.to.map(entry),
    cc: [],
    replyTo: (message.replyTo ?? []).map(entry),
    selfEmail,
    replyAll: false,
  });
  const replyTo = new Set((message.replyTo ?? []).map((a) => a.address.trim().toLowerCase()));
  const from = message.from.address.trim().toLowerCase();
  if (!to.every((a) => replyTo.has(a.email)) || !to.some((a) => a.email !== from)) return [];
  return to.map((a) => ({ address: a.email, name: a.name ?? null }));
}

export function formatParticipantLabel(participants: MailAddress[]): string {
  if (participants.length === 0) return 'Không rõ người gửi';
  const names = participants.slice(0, 2).map((p) => p.name?.trim() || p.address);
  if (participants.length > 2) {
    return `${names.join(', ')} +${participants.length - 2}`;
  }
  return names.join(', ');
}

/** Folds a header value to one line, so a sender name cannot add header lines to quoted text. */
export function toOneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Full date of a forwarded or quoted email, with its time zone. */
export function formatOriginalDate(iso: string, language: 'vi' | 'en'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : 'vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).format(date);
}

export function formatMailTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** True when all three panes are visible at once (the `lg` breakpoint); false on a phone or narrow window. */
export function isWideMailLayout(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(min-width: 1024px)').matches
  );
}

/**
 * Returns true when keyboard focus is inside an editable form field or contenteditable region
 * so single-key webmail shortcuts (j/k/r/a/f/e/s/#/c) do not hijack typing (WCAG 2.1 SC 2.1.4).
 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const node = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (node.isContentEditable) return true;
  if (typeof node.getAttribute === 'function') {
    const editableAttr = node.getAttribute('contenteditable');
    if (editableAttr === '' || editableAttr === 'true' || editableAttr === 'plaintext-only') return true;
    const role = node.getAttribute('role');
    if (role === 'textbox' || role === 'combobox' || role === 'searchbox') return true;
  }
  if (typeof node.closest === 'function') {
    if (node.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]')) return true;
  }
  return false;
}
