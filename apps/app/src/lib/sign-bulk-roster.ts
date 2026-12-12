// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 16 Package BH / Slice 71: Pure deterministic Bulk Send progress roster engine.
// Extracts branch/team tags, enriches rows with optional live envelope signing status,
// computes completion/branch stats, builds 1-tap group Zalo/SMS/Email reminders (never auto-sends),
// and exports formula-safe CSV + printable HTML attendance sheets.
import type { SignBulkRecipientSummary } from '@ludy/kernel-contract';
import type { SignEnvelopeSummary } from './sign-api.ts';
import type { SignEnvelopeStatus } from './sign-fields.ts';

export const BULK_ROSTER_STATUS_GROUPS = [
  'signed',
  'waiting',
  'sent_unverified',
  'declined_or_expired',
  'dispatch_failed',
  'queued',
  'cancelled',
] as const;
export type BulkRosterStatusGroup = (typeof BULK_ROSTER_STATUS_GROUPS)[number];

export const BULK_ROSTER_REMINDER_GROUPS = [
  'waiting',
  'dispatch_failed',
  'declined_or_expired',
] as const;
export type BulkRosterReminderGroup = (typeof BULK_ROSTER_REMINDER_GROUPS)[number];

export type BulkRosterReminderChannel = 'zalo_sms' | 'email';
export type BulkRosterLocale = 'vi' | 'en';
export type BulkRosterBranchSource = 'override' | 'name' | 'email_domain' | 'none';

export const BULK_ROSTER_STORAGE_PREFIX = 'ludy:sign:bulk-roster:branches:';
export const BULK_ROSTER_MAX_OVERRIDE_ENTRIES = 200;
export const BULK_ROSTER_MAX_TAG_LENGTH = 60;
export const BULK_ROSTER_MAX_STORAGE_BYTES = 16_384;
export const BRANCH_KEY_PREFIX = 'branch:';
export const UNASSIGNED_BRANCH_KEY = '__unassigned__';
export const BULK_ROSTER_CSV_UTF8_BOM = '\uFEFF';
export const BULK_ROSTER_PRINT_REVOKE_MS = 60_000;

export interface ExtractedBranchTag {
  branch: string | null;
  source: 'name' | 'email_domain' | 'none';
}

export interface BulkRosterRow {
  recipient: SignBulkRecipientSummary;
  envelope: SignEnvelopeSummary | null;
  statusGroup: BulkRosterStatusGroup;
  liveEnriched: boolean;
  branch: string;
  branchKey: string;
  branchSource: BulkRosterBranchSource;
  signedAt: string | null;
  sentAt: string | null;
  envelopeStatus: SignEnvelopeStatus | null;
}

export interface BulkRosterBranchSummary {
  branchKey: string;
  label: string;
  total: number;
  active: number;
  signed: number;
  waiting: number;
  sentUnverified: number;
  declinedOrExpired: number;
  dispatchFailed: number;
  queued: number;
  cancelled: number;
  completionPct: number;
}

export interface BulkRosterSummary {
  total: number;
  active: number;
  signed: number;
  waiting: number;
  sentUnverified: number;
  declinedOrExpired: number;
  dispatchFailed: number;
  queued: number;
  cancelled: number;
  liveMatchedCount: number;
  completionPct: number;
  totalCompletionPct: number;
  branches: readonly BulkRosterBranchSummary[];
}

export interface BulkRosterFilter {
  branchKey?: string | null | undefined;
  statusGroup?: BulkRosterStatusGroup | 'all' | null | undefined;
  search?: string | null | undefined;
}

export interface BulkRosterGroupReminderResult {
  subject: string;
  body: string;
  recipientCount: number;
  listedCount: number;
  overflowCount: number;
}

export interface StorageReadLike {
  getItem: (key: string) => string | null;
}

export interface StorageWriteLike {
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

const GENERIC_CONSUMER_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.com.vn',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
]);

const LEADING_BRACKET_RE = /^[[(]([^\]()]{1,40})[\])]\s+(.+)$/;
const TRAILING_BRACKET_RE = /^(.+?)\s+\[([^\]]{1,40})\]$/;
const PREFIX_DELIMITER_RE = /^([^|/:[\]()]{2,35}?)\s*(?:\||\/|:|\s+-\s+)\s*(.{2,})$/;
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;

function stripControlAndBidi(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const isCtrl = code <= 0x1f || code === 0x7f;
    const isBidi =
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff;
    out += isCtrl || isBidi ? ' ' : (raw[i] ?? '');
  }
  return out;
}

function cleanSingleLineText(raw: string | null | undefined): string {
  if (!raw) return '';
  return stripControlAndBidi(raw).replace(/\s+/g, ' ').trim();
}

export function isErasedRecipientName(name: string | null | undefined): boolean {
  return cleanSingleLineText(name).toLowerCase() === '[erased]';
}

export function sanitizeBranchTag(raw: string | null | undefined): string {
  const cleaned = cleanSingleLineText(raw);
  return cleaned ? cleaned.slice(0, BULK_ROSTER_MAX_TAG_LENGTH) : '';
}

export function normalizeSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeBranchKey(branch: string): string {
  const cleaned = sanitizeBranchTag(branch);
  if (!cleaned) return UNASSIGNED_BRANCH_KEY;
  const normalized = normalizeSearchText(cleaned);
  return normalized ? `${BRANCH_KEY_PREFIX}${normalized}` : UNASSIGNED_BRANCH_KEY;
}

function extractEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0 || atIdx >= trimmed.length - 1) return null;
  const domain = trimmed.slice(atIdx + 1).trim();
  if (!domain || !domain.includes('.') || /\s/.test(domain)) return null;
  if (GENERIC_CONSUMER_DOMAINS.has(domain)) return null;
  return sanitizeBranchTag(domain) || null;
}

export function extractRecipientBranchTag(
  recipient: Pick<SignBulkRecipientSummary, 'recipientName' | 'recipientEmail'>,
): ExtractedBranchTag {
  const cleanName = cleanSingleLineText(recipient.recipientName);
  if (cleanName.toLowerCase() === '[erased]') {
    return { branch: null, source: 'none' };
  }

  if (cleanName) {
    const leadingBracket = LEADING_BRACKET_RE.exec(cleanName);
    if (leadingBracket?.[1]) {
      const candidate = sanitizeBranchTag(leadingBracket[1]);
      if (candidate && candidate.toLowerCase() !== 'erased') {
        return { branch: candidate, source: 'name' };
      }
    }

    const trailingBracket = TRAILING_BRACKET_RE.exec(cleanName);
    if (trailingBracket?.[2]) {
      const candidate = sanitizeBranchTag(trailingBracket[2]);
      if (candidate && candidate.toLowerCase() !== 'erased') {
        return { branch: candidate, source: 'name' };
      }
    }

    const prefixDelim = PREFIX_DELIMITER_RE.exec(cleanName);
    if (prefixDelim?.[1] && prefixDelim[2]) {
      const candidate = sanitizeBranchTag(prefixDelim[1]);
      if (candidate && candidate.toLowerCase() !== 'erased') {
        return { branch: candidate, source: 'name' };
      }
    }
  }

  const domain = extractEmailDomain(recipient.recipientEmail);
  if (domain) {
    return { branch: domain, source: 'email_domain' };
  }

  return { branch: null, source: 'none' };
}

export function getBulkRosterBranchStorageKey(batchId: string): string {
  return `${BULK_ROSTER_STORAGE_PREFIX}${batchId.trim()}`;
}

function getBrowserStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadBulkRosterBranchOverrides(
  batchId: string,
  storage?: StorageReadLike | null,
): Record<string, string> {
  const cleanBatchId = batchId.trim();
  if (!cleanBatchId) return {};
  const targetStorage = storage === undefined ? getBrowserStorage() : storage;
  if (!targetStorage) return {};
  try {
    const raw = targetStorage.getItem(getBulkRosterBranchStorageKey(cleanBatchId));
    if (!raw || raw.length > BULK_ROSTER_MAX_STORAGE_BYTES) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    let count = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= BULK_ROSTER_MAX_OVERRIDE_ENTRIES) break;
      const cleanKey = key.trim();
      if (!cleanKey || typeof value !== 'string') continue;
      const cleanTag = sanitizeBranchTag(value);
      if (!cleanTag) continue;
      out[cleanKey] = cleanTag;
      count += 1;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveBulkRosterBranchOverrides(
  batchId: string,
  overrides: Readonly<Record<string, string>>,
  storage?: StorageWriteLike | null,
): boolean {
  const cleanBatchId = batchId.trim();
  if (!cleanBatchId) return false;
  const targetStorage = storage === undefined ? getBrowserStorage() : storage;
  if (!targetStorage) return false;

  const payload: Record<string, string> = {};
  let entryCount = 0;
  for (const [key, value] of Object.entries(overrides)) {
    const cleanKey = key.trim();
    const cleanTag = sanitizeBranchTag(value);
    if (!cleanKey || !cleanTag) continue;
    entryCount += 1;
    if (entryCount > BULK_ROSTER_MAX_OVERRIDE_ENTRIES) {
      return false;
    }
    payload[cleanKey] = cleanTag;
  }

  const storageKey = getBulkRosterBranchStorageKey(cleanBatchId);
  try {
    if (entryCount === 0) {
      targetStorage.removeItem(storageKey);
      return true;
    }
    const serialized = JSON.stringify(payload);
    if (serialized.length > BULK_ROSTER_MAX_STORAGE_BYTES) {
      return false;
    }
    targetStorage.setItem(storageKey, serialized);
    return true;
  } catch {
    return false;
  }
}

export function resolveBulkRosterStatusGroup(
  recipient: Pick<SignBulkRecipientSummary, 'status'>,
  envelope: Pick<SignEnvelopeSummary, 'status'> | null | undefined,
): BulkRosterStatusGroup {
  if (recipient.status === 'failed') return 'dispatch_failed';
  if (recipient.status === 'cancelled') return 'cancelled';
  if (recipient.status === 'queued' || recipient.status === 'merging') return 'queued';

  if (envelope) {
    switch (envelope.status) {
      case 'completed':
        return 'signed';
      case 'declined':
      case 'expired':
        return 'declined_or_expired';
      case 'voided':
        return 'cancelled';
      case 'sent':
      case 'in_progress':
      case 'draft':
        return 'waiting';
    }
  }

  return 'sent_unverified';
}

export function buildBulkRosterRows(input: {
  recipients: readonly SignBulkRecipientSummary[];
  envelopes?: readonly SignEnvelopeSummary[] | null | undefined;
  branchOverrides?: Readonly<Record<string, string>> | null | undefined;
}): BulkRosterRow[] {
  const envelopeById = new Map<string, SignEnvelopeSummary>();
  for (const env of input.envelopes ?? []) {
    envelopeById.set(env.id, env);
  }
  const overrides = input.branchOverrides ?? {};

  return input.recipients.map((recipient) => {
    const envelope = recipient.envelopeId ? (envelopeById.get(recipient.envelopeId) ?? null) : null;
    const statusGroup = resolveBulkRosterStatusGroup(recipient, envelope);

    let branch = '';
    let branchSource: BulkRosterBranchSource = 'none';
    if (!isErasedRecipientName(recipient.recipientName)) {
      const overrideTag = sanitizeBranchTag(overrides[recipient.id]);
      if (overrideTag) {
        branch = overrideTag;
        branchSource = 'override';
      } else {
        const extracted = extractRecipientBranchTag(recipient);
        branch = extracted.branch ?? '';
        branchSource = extracted.source;
      }
    }

    return {
      recipient,
      envelope,
      statusGroup,
      liveEnriched: envelope !== null,
      branch,
      branchKey: branch ? normalizeBranchKey(branch) : UNASSIGNED_BRANCH_KEY,
      branchSource,
      signedAt: envelope?.completedAt ?? null,
      sentAt: envelope?.sentAt ?? recipient.processedAt ?? null,
      envelopeStatus: envelope?.status ?? null,
    };
  });
}

function computeIntegerPct(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  return Math.min(100, Math.round((numerator / denominator) * 100));
}

export function computeBulkRosterSummary(rows: readonly BulkRosterRow[]): BulkRosterSummary {
  let signed = 0;
  let waiting = 0;
  let sentUnverified = 0;
  let declinedOrExpired = 0;
  let dispatchFailed = 0;
  let queued = 0;
  let cancelled = 0;
  let liveMatchedCount = 0;

  const branchAcc = new Map<
    string,
    {
      label: string;
      total: number;
      signed: number;
      waiting: number;
      sentUnverified: number;
      declinedOrExpired: number;
      dispatchFailed: number;
      queued: number;
      cancelled: number;
    }
  >();

  for (const row of rows) {
    if (row.liveEnriched) liveMatchedCount += 1;

    let entry = branchAcc.get(row.branchKey);
    if (!entry) {
      entry = {
        label: row.branch,
        total: 0,
        signed: 0,
        waiting: 0,
        sentUnverified: 0,
        declinedOrExpired: 0,
        dispatchFailed: 0,
        queued: 0,
        cancelled: 0,
      };
      branchAcc.set(row.branchKey, entry);
    } else if (!entry.label && row.branch) {
      entry.label = row.branch;
    }

    entry.total += 1;

    switch (row.statusGroup) {
      case 'signed':
        signed += 1;
        entry.signed += 1;
        break;
      case 'waiting':
        waiting += 1;
        entry.waiting += 1;
        break;
      case 'sent_unverified':
        sentUnverified += 1;
        entry.sentUnverified += 1;
        break;
      case 'declined_or_expired':
        declinedOrExpired += 1;
        entry.declinedOrExpired += 1;
        break;
      case 'dispatch_failed':
        dispatchFailed += 1;
        entry.dispatchFailed += 1;
        break;
      case 'queued':
        queued += 1;
        entry.queued += 1;
        break;
      case 'cancelled':
        cancelled += 1;
        entry.cancelled += 1;
        break;
    }
  }

  const total = rows.length;
  const active = Math.max(0, total - cancelled);

  const branches: BulkRosterBranchSummary[] = Array.from(branchAcc.entries())
    .map(([branchKey, stats]) => {
      const branchActive = Math.max(0, stats.total - stats.cancelled);
      return {
        branchKey,
        label: stats.label,
        total: stats.total,
        active: branchActive,
        signed: stats.signed,
        waiting: stats.waiting,
        sentUnverified: stats.sentUnverified,
        declinedOrExpired: stats.declinedOrExpired,
        dispatchFailed: stats.dispatchFailed,
        queued: stats.queued,
        cancelled: stats.cancelled,
        completionPct: computeIntegerPct(stats.signed, branchActive),
      };
    })
    .sort((a, b) => {
      if (a.branchKey === UNASSIGNED_BRANCH_KEY && b.branchKey !== UNASSIGNED_BRANCH_KEY) return 1;
      if (b.branchKey === UNASSIGNED_BRANCH_KEY && a.branchKey !== UNASSIGNED_BRANCH_KEY) return -1;
      if (b.total !== a.total) return b.total - a.total;
      return a.label.localeCompare(b.label);
    });

  return {
    total,
    active,
    signed,
    waiting,
    sentUnverified,
    declinedOrExpired,
    dispatchFailed,
    queued,
    cancelled,
    liveMatchedCount,
    completionPct: computeIntegerPct(signed, active),
    totalCompletionPct: computeIntegerPct(signed, total),
    branches,
  };
}

export function filterBulkRosterRows(
  rows: readonly BulkRosterRow[],
  filter: BulkRosterFilter,
): BulkRosterRow[] {
  const branchFilter = filter.branchKey?.trim() || 'all';
  const statusFilter = filter.statusGroup ?? 'all';
  const query = filter.search ? normalizeSearchText(filter.search) : '';

  return rows.filter((row) => {
    if (branchFilter !== 'all' && row.branchKey !== branchFilter) {
      return false;
    }
    if (statusFilter !== 'all' && row.statusGroup !== statusFilter) {
      return false;
    }
    if (!query) return true;

    const haystack = normalizeSearchText(
      [
        row.recipient.recipientName,
        row.recipient.recipientEmail ?? '',
        row.recipient.recipientPhone ?? '',
        row.branch,
        row.recipient.errorCode ?? '',
        String(row.recipient.rowIndex),
      ].join(' '),
    );
    return haystack.includes(query);
  });
}

function formatReminderRecipientLabel(row: BulkRosterRow): string {
  const cleanName = cleanSingleLineText(row.recipient.recipientName);
  if (!cleanName || cleanName.toLowerCase() === '[erased]') {
    return `#${String(row.recipient.rowIndex)}`;
  }
  return row.branch ? `${cleanName} (${row.branch})` : cleanName;
}

export function buildBulkRosterGroupReminder(input: {
  batchTitle: string;
  templateTitle?: string | null | undefined;
  statusGroup: BulkRosterReminderGroup;
  channel: BulkRosterReminderChannel;
  rows: readonly BulkRosterRow[];
  branchLabel?: string | null | undefined;
  locale: BulkRosterLocale;
  maxListedNames?: number | undefined;
}): BulkRosterGroupReminderResult {
  const matched = input.rows.filter((row) => row.statusGroup === input.statusGroup);
  const maxNames = Math.max(1, Math.min(50, input.maxListedNames ?? 20));
  const listed = matched.slice(0, maxNames);
  const overflowCount = Math.max(0, matched.length - listed.length);
  const cleanBatch =
    cleanSingleLineText(input.batchTitle) ||
    (input.locale === 'en' ? 'Bulk batch' : 'Lô ký hàng loạt');
  const cleanBranch = sanitizeBranchTag(input.branchLabel ?? '');
  const branchSuffix = cleanBranch ? ` [${cleanBranch}]` : '';
  const namesInline = listed.map(formatReminderRecipientLabel).join(', ');
  const namesNumbered = listed.map(
    (row, idx) => `${String(idx + 1)}. ${formatReminderRecipientLabel(row)}`,
  );

  if (input.locale === 'en') {
    const subjectMap: Record<BulkRosterReminderGroup, string> = {
      waiting: `[Signing reminder] ${cleanBatch}${branchSuffix} (${String(matched.length)} pending)`,
      dispatch_failed: `[Contact check needed] ${cleanBatch}${branchSuffix} (${String(matched.length)} failed)`,
      declined_or_expired: `[Resend / confirm signing] ${cleanBatch}${branchSuffix} (${String(matched.length)} declined or expired)`,
    };
    const nextStepMap: Record<BulkRosterReminderGroup, string> = {
      waiting:
        'Please open your signing link or email and complete your signature today. Reply if you need a fresh link.',
      dispatch_failed:
        'Delivery failed for the recipients below. Please confirm updated email addresses or phone numbers so we can resend.',
      declined_or_expired:
        'The signing links below were declined or expired. Please confirm if you need any correction or a new link.',
    };
    const overflowLine =
      overflowCount > 0 ? `... and ${String(overflowCount)} more recipient(s).` : '';
    const subject = subjectMap[input.statusGroup];

    if (input.channel === 'zalo_sms') {
      const parts = [
        `[${cleanBatch}${branchSuffix}]`,
        nextStepMap[input.statusGroup],
        matched.length > 0
          ? `Recipients (${String(matched.length)}): ${namesInline}${overflowCount > 0 ? ` (+${String(overflowCount)} more)` : ''}.`
          : 'No recipients currently in this group.',
      ];
      return {
        subject,
        body: parts.join('\n'),
        recipientCount: matched.length,
        listedCount: listed.length,
        overflowCount,
      };
    }

    const emailLines = [
      `Subject: ${subject}`,
      '',
      'Hello team,',
      '',
      `Batch: ${cleanBatch}${input.templateTitle ? ` (Template: ${cleanSingleLineText(input.templateTitle)})` : ''}`,
      ...(cleanBranch ? [`Branch / Group: ${cleanBranch}`] : []),
      nextStepMap[input.statusGroup],
      '',
      ...(matched.length > 0
        ? [
            `Recipients (${String(matched.length)}):`,
            ...namesNumbered,
            ...(overflowLine ? [overflowLine] : []),
          ]
        : ['No recipients currently in this group.']),
      '',
      'Thank you!',
    ];
    return {
      subject,
      body: emailLines.join('\n'),
      recipientCount: matched.length,
      listedCount: listed.length,
      overflowCount,
    };
  }

  const subjectMapVi: Record<BulkRosterReminderGroup, string> = {
    waiting: `[Nhắc ký] ${cleanBatch}${branchSuffix} (${String(matched.length)} người chưa ký)`,
    dispatch_failed: `[Cần kiểm tra thông tin gửi] ${cleanBatch}${branchSuffix} (${String(matched.length)} dòng lỗi)`,
    declined_or_expired: `[Cần xác nhận / cấp lại link ký] ${cleanBatch}${branchSuffix} (${String(matched.length)} hồ sơ)`,
  };
  const nextStepMapVi: Record<BulkRosterReminderGroup, string> = {
    waiting:
      'Vui lòng mở email hoặc liên kết ký để hoàn tất chữ ký trong hôm nay. Nhắn lại nếu cần cấp lại liên kết.',
    dispatch_failed:
      'Hệ thống chưa gửi được cho danh sách dưới đây. Vui lòng xác nhận lại email hoặc số điện thoại để gửi lại.',
    declined_or_expired:
      'Các hồ sơ dưới đây đã hết hạn hoặc bị từ chối ký. Vui lòng xác nhận nội dung cần chỉnh hoặc yêu cầu gửi lại link mới.',
  };
  const overflowLineVi =
    overflowCount > 0 ? `... và ${String(overflowCount)} người nhận khác.` : '';
  const subjectVi = subjectMapVi[input.statusGroup];

  if (input.channel === 'zalo_sms') {
    const parts = [
      `[${cleanBatch}${branchSuffix}]`,
      nextStepMapVi[input.statusGroup],
      matched.length > 0
        ? `Danh sách (${String(matched.length)} người): ${namesInline}${overflowCount > 0 ? ` (+${String(overflowCount)} người khác)` : ''}.`
        : 'Hiện không có người nhận nào trong nhóm này.',
    ];
    return {
      subject: subjectVi,
      body: parts.join('\n'),
      recipientCount: matched.length,
      listedCount: listed.length,
      overflowCount,
    };
  }

  const emailLinesVi = [
    `Tiêu đề: ${subjectVi}`,
    '',
    'Chào anh/chị,',
    '',
    `Lô ký: ${cleanBatch}${input.templateTitle ? ` (Mẫu: ${cleanSingleLineText(input.templateTitle)})` : ''}`,
    ...(cleanBranch ? [`Chi nhánh / Nhóm: ${cleanBranch}`] : []),
    nextStepMapVi[input.statusGroup],
    '',
    ...(matched.length > 0
      ? [
          `Danh sách (${String(matched.length)} người):`,
          ...namesNumbered,
          ...(overflowLineVi ? [overflowLineVi] : []),
        ]
      : ['Hiện không có người nhận nào trong nhóm này.']),
    '',
    'Xin cảm ơn!',
  ];
  return {
    subject: subjectVi,
    body: emailLinesVi.join('\n'),
    recipientCount: matched.length,
    listedCount: listed.length,
    overflowCount,
  };
}

export function neutralizeBulkRosterCsvValue(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  return needsNeutralize ? `'${raw}` : raw;
}

export function sanitizeBulkRosterCsvCell(raw: string): string {
  const safe = neutralizeBulkRosterCsvValue(raw);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildBulkRosterAttendanceCsv(input: {
  batchTitle: string;
  rows: readonly BulkRosterRow[];
  locale: BulkRosterLocale;
  statusLabel: (status: BulkRosterStatusGroup) => string;
  dispatchStatusLabel: (status: SignBulkRecipientSummary['status']) => string;
  unassignedBranchLabel: string;
  errorLabel?: ((errorCode: string | null) => string) | undefined;
}): string {
  const headers =
    input.locale === 'en'
      ? [
          'Batch',
          'Row',
          'Full name',
          'Branch / Group',
          'Email',
          'Phone',
          'Signing status',
          'Dispatch status',
          'Signed at',
          'Error / Note',
          'Envelope ID',
        ]
      : [
          'Lô gửi',
          'STT',
          'Họ và tên',
          'Chi nhánh / Nhóm',
          'Email',
          'Số điện thoại',
          'Trạng thái ký',
          'Trạng thái gửi',
          'Thời điểm ký',
          'Mã lỗi / Ghi chú',
          'Mã hồ sơ ký',
        ];

  const lines: string[] = [headers.map(sanitizeBulkRosterCsvCell).join(',')];

  for (const row of input.rows) {
    const branchText = row.branch || input.unassignedBranchLabel;
    const errorText = input.errorLabel
      ? input.errorLabel(row.recipient.errorCode)
      : (row.recipient.errorCode ?? '');
    const cells = [
      input.batchTitle,
      String(row.recipient.rowIndex),
      row.recipient.recipientName,
      branchText,
      row.recipient.recipientEmail ?? '',
      row.recipient.recipientPhone ?? '',
      input.statusLabel(row.statusGroup),
      input.dispatchStatusLabel(row.recipient.status),
      row.signedAt ?? '',
      errorText,
      row.recipient.envelopeId ?? '',
    ];
    lines.push(cells.map(sanitizeBulkRosterCsvCell).join(','));
  }

  return `${BULK_ROSTER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFileSlug(raw: string): string {
  return normalizeSearchText(raw)
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function bulkRosterCsvFilename(batchId: string, branchLabel?: string | null): string {
  const idPart = sanitizeFileSlug(batchId.slice(0, 8)) || 'batch';
  const branchPart = branchLabel ? sanitizeFileSlug(branchLabel) : '';
  return branchPart
    ? `ludy-bulk-roster-${idPart}-${branchPart}.csv`
    : `ludy-bulk-roster-${idPart}.csv`;
}

export function bulkRosterPrintFilename(batchId: string): string {
  const idPart = sanitizeFileSlug(batchId.slice(0, 8)) || 'batch';
  return `ludy-bulk-attendance-${idPart}.html`;
}

export function downloadBulkRosterCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function escapeBulkRosterHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function buildBulkRosterPrintableHtml(input: {
  batchTitle: string;
  templateTitle: string;
  generatedAtLabel: string;
  branchFilterLabel: string;
  statusFilterLabel: string;
  searchFilterLabel?: string | null | undefined;
  summary: BulkRosterSummary;
  rows: readonly BulkRosterRow[];
  locale: BulkRosterLocale;
  statusLabel: (status: BulkRosterStatusGroup) => string;
  unassignedBranchLabel: string;
  vyNote?: string | null | undefined;
}): string {
  const isEn = input.locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const heading = isEn ? 'Bulk Send Attendance Sheet' : 'Bảng điểm danh tiến độ ký hàng loạt';
  const labels = isEn
    ? {
        template: 'Template',
        generatedAt: 'Generated',
        filters: 'Active filters',
        signed: 'Signed',
        waiting: 'Waiting',
        failed: 'Failed / Attention',
        total: 'Total',
        branchHeading: 'Progress by branch / group',
        rosterHeading: 'Recipient attendance list',
        colRow: '#',
        colName: 'Full name',
        colBranch: 'Branch / Group',
        colContact: 'Contact',
        colStatus: 'Status',
        colSignedAt: 'Signed at',
        colCheckIn: 'Check-in / Note',
        colBranchTotal: 'Total',
        colBranchSigned: 'Signed',
        colBranchWaiting: 'Waiting',
        colBranchPct: 'Rate',
        emptyRows: 'No recipients match the selected filters.',
        vyHeading: 'Vy draft reminder note (human review required)',
        signaturePrep: 'Prepared by',
        signatureMgr: 'Reviewed by',
      }
    : {
        template: 'Mẫu tài liệu',
        generatedAt: 'Xuất lúc',
        filters: 'Bộ lọc đang áp dụng',
        signed: 'Đã ký',
        waiting: 'Chờ ký',
        failed: 'Lỗi / Cần xử lý',
        total: 'Tổng người nhận',
        branchHeading: 'Tiến độ theo chi nhánh / nhóm',
        rosterHeading: 'Danh sách điểm danh người nhận',
        colRow: 'STT',
        colName: 'Họ và tên',
        colBranch: 'Chi nhánh / Nhóm',
        colContact: 'Liên hệ',
        colStatus: 'Trạng thái',
        colSignedAt: 'Thời điểm ký',
        colCheckIn: 'Điểm danh / Ghi chú',
        colBranchTotal: 'Tổng',
        colBranchSigned: 'Đã ký',
        colBranchWaiting: 'Chờ ký',
        colBranchPct: 'Tỷ lệ',
        emptyRows: 'Không có người nhận nào khớp bộ lọc đang chọn.',
        vyHeading: 'Ghi chú nhắc ký do Vy gợi ý (cần người kiểm tra trước khi gửi)',
        signaturePrep: 'Người lập danh sách',
        signatureMgr: 'Người xác nhận',
      };

  const attentionCount = input.summary.dispatchFailed + input.summary.declinedOrExpired;
  const filterParts = [
    input.branchFilterLabel,
    input.statusFilterLabel,
    ...(input.searchFilterLabel?.trim() ? [input.searchFilterLabel.trim()] : []),
  ];

  const branchRowsHtml =
    input.summary.branches.length > 0
      ? `<h2>${escapeBulkRosterHtml(labels.branchHeading)}</h2>
<table>
<thead>
<tr>
  <th>${escapeBulkRosterHtml(labels.colBranch)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colBranchTotal)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colBranchSigned)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colBranchWaiting)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colBranchPct)}</th>
</tr>
</thead>
<tbody>
${input.summary.branches
  .map((branch) => {
    const label = branch.label || input.unassignedBranchLabel;
    return `<tr>
  <td>${escapeBulkRosterHtml(label)}</td>
  <td class="num">${escapeBulkRosterHtml(String(branch.total))}</td>
  <td class="num">${escapeBulkRosterHtml(String(branch.signed))}</td>
  <td class="num">${escapeBulkRosterHtml(String(branch.waiting))}</td>
  <td class="num">${escapeBulkRosterHtml(String(branch.completionPct))}%</td>
</tr>`;
  })
  .join('\n')}
</tbody>
</table>`
      : '';

  const rosterRowsHtml =
    input.rows.length === 0
      ? `<tr><td colspan="7" class="empty">${escapeBulkRosterHtml(labels.emptyRows)}</td></tr>`
      : input.rows
          .map((row) => {
            const branchText = row.branch || input.unassignedBranchLabel;
            const contactParts = [row.recipient.recipientEmail, row.recipient.recipientPhone].filter(
              (part): part is string => Boolean(part && part.trim()),
            );
            const contactText = contactParts.length > 0 ? contactParts.join(' | ') : '-';
            const signedText = row.signedAt ?? '-';
            const checkNote = row.recipient.errorCode ?? '';
            return `<tr>
  <td class="num">${escapeBulkRosterHtml(String(row.recipient.rowIndex))}</td>
  <td><strong>${escapeBulkRosterHtml(row.recipient.recipientName)}</strong></td>
  <td>${escapeBulkRosterHtml(branchText)}</td>
  <td>${escapeBulkRosterHtml(contactText)}</td>
  <td>${escapeBulkRosterHtml(input.statusLabel(row.statusGroup))}</td>
  <td class="num">${escapeBulkRosterHtml(signedText)}</td>
  <td>${escapeBulkRosterHtml(checkNote)}</td>
</tr>`;
          })
          .join('\n');

  const cleanVyNote = input.vyNote?.trim() ?? '';
  const vyStyleRule = cleanVyNote
    ? '\n.vy-box { border: 1px dashed color-mix(in srgb, currentColor 35%, transparent); border-radius: 6px; padding: 10px 12px; margin-top: 14px; }\n.vy-box pre { margin: 6px 0 0; white-space: pre-wrap; font-family: inherit; }'
    : '';
  const vySectionHtml = cleanVyNote
    ? `<section class="vy-box">
  <h2>${escapeBulkRosterHtml(labels.vyHeading)}</h2>
  <pre>${escapeBulkRosterHtml(cleanVyNote)}</pre>
</section>`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeBulkRosterHtml(`${heading} - ${input.batchTitle}`)}</title>
<style>
@page { size: A4 portrait; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 20px; font-size: 12px; line-height: 1.45; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; border-bottom: 2px solid currentColor; padding-bottom: 12px; margin-bottom: 14px; }
h1 { margin: 0 0 4px; font-size: 17px; font-weight: 700; }
.sub { font-size: 12px; opacity: 0.8; }
.meta { text-align: right; font-size: 12px; opacity: 0.85; }
h2 { font-size: 13px; font-weight: 700; margin: 16px 0 8px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 8px 10px; }
.kpi-label { font-size: 11px; opacity: 0.72; }
.kpi-value { font-size: 15px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; margin-top: 6px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 12px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
td.empty { text-align: center; opacity: 0.7; padding: 14px; }
.signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 20px; margin-top: 28px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 12px; margin-bottom: 48px; }${vyStyleRule}
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <h1>${escapeBulkRosterHtml(heading)}</h1>
    <div class="sub"><strong>${escapeBulkRosterHtml(input.batchTitle)}</strong></div>
    <div class="sub">${escapeBulkRosterHtml(labels.template)}: ${escapeBulkRosterHtml(input.templateTitle)}</div>
  </div>
  <div class="meta">
    <div>${escapeBulkRosterHtml(labels.generatedAt)}: ${escapeBulkRosterHtml(input.generatedAtLabel)}</div>
    <div>${escapeBulkRosterHtml(labels.filters)}: ${escapeBulkRosterHtml(filterParts.join(' | '))}</div>
  </div>
</div>

<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.total)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.summary.total))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.signed)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.summary.signed))} (${escapeBulkRosterHtml(String(input.summary.completionPct))}%)</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.waiting)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(input.summary.waiting))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeBulkRosterHtml(labels.failed)}</div><div class="kpi-value">${escapeBulkRosterHtml(String(attentionCount))}</div></div>
</div>

${branchRowsHtml}

<h2>${escapeBulkRosterHtml(labels.rosterHeading)}</h2>
<table>
<thead>
<tr>
  <th class="num">${escapeBulkRosterHtml(labels.colRow)}</th>
  <th>${escapeBulkRosterHtml(labels.colName)}</th>
  <th>${escapeBulkRosterHtml(labels.colBranch)}</th>
  <th>${escapeBulkRosterHtml(labels.colContact)}</th>
  <th>${escapeBulkRosterHtml(labels.colStatus)}</th>
  <th class="num">${escapeBulkRosterHtml(labels.colSignedAt)}</th>
  <th>${escapeBulkRosterHtml(labels.colCheckIn)}</th>
</tr>
</thead>
<tbody>
${rosterRowsHtml}
</tbody>
</table>

${vySectionHtml}

<div class="signatures">
  <div><div class="sig-title">${escapeBulkRosterHtml(labels.signaturePrep)}</div></div>
  <div><div class="sig-title">${escapeBulkRosterHtml(labels.signatureMgr)}</div></div>
</div>
</body>
</html>`;
}

export function openBulkRosterPrintableSheet(html: string, fallbackFilename: string): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const win = window.open('', '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      // Ignore if opener is read-only in a restricted environment.
    }
    win.location.replace(url);
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, BULK_ROSTER_PRINT_REVOKE_MS);
    return true;
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
  return false;
}
