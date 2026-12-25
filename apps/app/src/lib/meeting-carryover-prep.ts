// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure helpers for Smart Pre-Meeting Prep & 1-click Carryover Agenda (Initiative 4J-1, #12886):
// merges recurring series BriefFacts, Customer/Project/Deal MeetingContextHistory, and 30-min AgendaPrepItem;
// deduplicates and classifies into 4 buckets (overdueActions, openActions, risksAndSignals, recentDecisions);
// formats Markdown carryover blocks; appends idempotently within NOTES_BODY_MAX code points; manages org/user/agenda
// scoped sessionStorage handoff with 15-min TTL; and holds self-contained VI/EN copy. 100% functional with AI off.
import {
  NOTES_BODY_MAX,
  briefItemOwner,
  groupedAmount,
  vietnamToday,
  vnDateOf,
  type AgendaPrepItem,
  type BriefFacts,
  type MeetingContextHistory,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import type { OpenActionMemberLike } from './open-actions-filters.ts';
import { foldWord } from './search-fold.ts';

export type CarryoverPrepLocale = 'vi' | 'en';

export type CarryoverSourceKind = 'series' | 'project' | 'party' | 'deal' | 'agenda_prep';

export type CarryoverItemKind = 'overdue_action' | 'open_action' | 'risk_signal' | 'decision';

export interface CarryoverActionItem {
  readonly id: string;
  readonly kind: 'overdue_action' | 'open_action';
  readonly title: string;
  readonly owner: string;
  readonly dueDay: string | null;
  readonly daysOverdue: number;
  readonly dueSoon: boolean;
  readonly unassigned: boolean;
  readonly taskStatus: string | null;
  readonly sourceMeetingTitle: string;
  readonly sourceMeetingId: string | null;
  readonly sourceKind: CarryoverSourceKind;
}

export type CarryoverRiskCategory =
  | 'receivable'
  | 'supplier'
  | 'esign_overdue'
  | 'esign_expiring'
  | 'stale_backlog';

export interface CarryoverRiskSignal {
  readonly id: string;
  readonly kind: 'risk_signal';
  readonly severity: 'high' | 'medium';
  readonly category: CarryoverRiskCategory;
  readonly title: string;
  readonly detail: string;
  readonly sourceKind: CarryoverSourceKind;
}

export interface CarryoverDecisionItem {
  readonly id: string;
  readonly kind: 'decision';
  readonly text: string;
  readonly sourceMeetingTitle: string;
  readonly sourceMeetingDate: string;
  readonly sourceMeetingId: string | null;
  readonly sourceKind: CarryoverSourceKind;
}

export type CarryoverSelectableItem =
  | CarryoverActionItem
  | CarryoverRiskSignal
  | CarryoverDecisionItem;

export interface CarryoverPrepModel {
  readonly overdueActions: readonly CarryoverActionItem[];
  readonly openActions: readonly CarryoverActionItem[];
  readonly risksAndSignals: readonly CarryoverRiskSignal[];
  readonly recentDecisions: readonly CarryoverDecisionItem[];
  readonly defaultSelectedIds: readonly string[];
  readonly previousTitle: string;
  readonly previousMeetingId: string | null;
  readonly totalCount: number;
  readonly isEmpty: boolean;
}

export interface BuildCarryoverPrepInput {
  readonly brief?: BriefFacts | null | undefined;
  readonly contextHistory?: MeetingContextHistory | null | undefined;
  readonly agendaPrep?: AgendaPrepItem | null | undefined;
  readonly nowMs?: number | undefined;
  readonly todayDay?: string | undefined;
  readonly members?: readonly OpenActionMemberLike[] | undefined;
  readonly locale?: CarryoverPrepLocale | undefined;
}

export interface FormatCarryoverAgendaOptions {
  readonly locale?: CarryoverPrepLocale | undefined;
  readonly eventTitle?: string | undefined;
  readonly previousTitle?: string | undefined;
}

export type AppendCarryoverNotesResult = {
  readonly kind: 'ok' | 'already' | 'full';
  readonly nextBody: string;
};

export type CarryoverNotesInsertResult =
  | { readonly kind: 'added' }
  | { readonly kind: 'already' }
  | { readonly kind: 'full' }
  | { readonly kind: 'dirty_notes' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'error'; readonly message: string };

export type CarryoverNotesInserter = (markdown: string) => Promise<CarryoverNotesInsertResult>;

const carryoverNotesInserters = new Map<string, CarryoverNotesInserter>();

/** Registers an active editor/scratchpad inserter for a meeting so carryover insertion never races or stales unsaved drafts. */
export function registerCarryoverNotesInserter(
  meetingId: string,
  inserter: CarryoverNotesInserter,
): () => void {
  carryoverNotesInserters.set(meetingId, inserter);
  return () => {
    if (carryoverNotesInserters.get(meetingId) === inserter) {
      carryoverNotesInserters.delete(meetingId);
    }
  };
}

export function getCarryoverNotesInserter(meetingId: string): CarryoverNotesInserter | undefined {
  return carryoverNotesInserters.get(meetingId);
}

export interface CarryoverStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface CarryoverHandoffScope {
  readonly orgSlug: string | null | undefined;
  readonly userId: string | null | undefined;
  readonly agendaId: string | null | undefined;
}

export interface PendingCarryoverAgenda {
  readonly v: 1;
  readonly orgSlug: string;
  readonly userId: string;
  readonly agendaId: string;
  readonly eventTitle: string;
  readonly markdown: string;
  readonly itemCount: number;
  readonly savedAtMs: number;
  readonly expiresAtMs: number;
}

export interface CarryoverPrepCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly expandLabel: string;
  readonly collapseLabel: string;
  readonly pillOverdue: (count: number) => string;
  readonly pillOpen: (count: number) => string;
  readonly pillDecisions: (count: number) => string;
  readonly pillRisks: (count: number) => string;
  readonly sectionOverdue: string;
  readonly sectionOpen: string;
  readonly sectionRisks: string;
  readonly sectionDecisions: string;
  readonly daysOverdue: (days: number) => string;
  readonly dueSoon: string;
  readonly unassigned: string;
  readonly dueLabel: (date: string) => string;
  readonly sourceLabels: Readonly<Record<CarryoverSourceKind, string>>;
  readonly selectedSummary: (selected: number, total: number) => string;
  readonly selectAll: string;
  readonly clearSelection: string;
  readonly addToNotes: string;
  readonly addingToNotes: string;
  readonly addedToNotes: string;
  readonly alreadyInNotes: string;
  readonly notesFull: (max: number) => string;
  readonly notesStale: string;
  readonly notesDirty: string;
  readonly notesNotReady: string;
  readonly retry: string;
  readonly buildAndRecord: string;
  readonly copyAgenda: string;
  readonly copiedAgenda: string;
  readonly copiedAgendaStatus: string;
  readonly copyAgendaFailed: string;
  readonly agendaHeading: string;
  readonly agendaHeadingWithEvent: (eventTitle: string) => string;
  readonly agendaSourceLine: (previousTitle: string) => string;
  readonly decisionPrefix: string;
  readonly pendingBannerTitle: string;
  readonly pendingBannerDesc: string;
  readonly pendingBannerCount: (count: number) => string;
  readonly pendingInsertButton: string;
  readonly pendingInserting: string;
  readonly pendingDismissButton: string;
  readonly pendingIdleReady: (count: number) => string;
  readonly riskReceivableOverdue: (count: number, totals: string, oldestDate: string) => string;
  readonly riskSupplierUnpaid: (count: number, totals: string, oldestDate: string) => string;
  readonly riskSignOverdue: (title: string, overdueCount: number, dueDate: string) => string;
  readonly riskSignExpiring: (title: string, date: string, daysLeft: number) => string;
  readonly riskStaleBacklog: (overdueCount: number, unassignedCount: number) => string;
  readonly riskSeverityHigh: string;
  readonly riskSeverityMedium: string;
}

export const CARRYOVER_HANDOFF_PREFIX = 'ludy:carryover:' as const;
export const CARRYOVER_HANDOFF_TTL_MS = 15 * 60_000;
const DEFAULT_OPEN_SELECTED_MAX = 3;
const RECENT_DECISIONS_MAX = 8;
const DUE_SOON_DAYS = 3;
const SIGN_EXPIRING_WINDOW_DAYS = 14;
const STALE_BACKLOG_THRESHOLD = 3;
const SUPPLIER_HIGH_AGE_DAYS = 14;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;
const FUTURE_CLOCK_SKEW_MS = 60_000;
const SCOPE_SEGMENT_MAX = 128;
const SAFE_SCOPE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[Tt ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])([01]\d|2[0-3]):?([0-5]\d))?)?$/;
const STRICT_DECIMAL_AMOUNT_RE = /^-?\d+(?:\.\d+)?$/;
const INVISIBLE_FILLERS_AND_FORMAT_RE =
  /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const RAW_UUID_PATTERN =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const RAW_UUID_EMAIL_PATTERN =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])@[^\s),;]+/gi;
const PAREN_UUID_PATTERN =
  /\(\s*(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])(?:@[^\s)]+)?\s*\)/gi;
const EN_LOCALE_RE = /^en(?:-|$)/i;

export const CARRYOVER_PREP_COPY: Readonly<Record<CarryoverPrepLocale, CarryoverPrepCopy>> = {
  vi: {
    title: 'Chuẩn bị họp thông minh',
    subtitle: 'Tự tổng hợp việc tồn đọng, rủi ro và quyết định gần nhất. Hoạt động 100% cả khi tắt AI.',
    expandLabel: 'Mở chuẩn bị họp',
    collapseLabel: 'Thu gọn',
    pillOverdue: (count) => `${count} quá hạn`,
    pillOpen: (count) => `${count} việc mở`,
    pillDecisions: (count) => `${count} quyết định`,
    pillRisks: (count) => `${count} rủi ro`,
    sectionOverdue: 'Việc quá hạn',
    sectionOpen: 'Việc đang mở',
    sectionRisks: 'Tín hiệu rủi ro & thương mại',
    sectionDecisions: 'Quyết định gần đây',
    daysOverdue: (days) => `Quá hạn ${days} ngày`,
    dueSoon: 'Sắp đến hạn',
    unassigned: 'Chưa giao',
    dueLabel: (date) => `Hạn ${date}`,
    sourceLabels: {
      series: 'Chuỗi họp',
      project: 'Dự án',
      party: 'Khách hàng',
      deal: 'Cơ hội',
      agenda_prep: 'Buổi trước',
    },
    selectedSummary: (selected, total) => `Đã chọn ${selected}/${total} mục`,
    selectAll: 'Chọn tất cả',
    clearSelection: 'Bỏ chọn',
    addToNotes: 'Đưa vào ghi chú họp',
    addingToNotes: 'Đang lưu vào ghi chú...',
    addedToNotes: 'Đã đưa chương trình kế thừa vào ghi chú họp.',
    alreadyInNotes: 'Chương trình này đã có sẵn trong ghi chú họp.',
    notesFull: (max) => `Ghi chú họp đã đạt giới hạn ${max} ký tự. Hãy rút gọn bớt ghi chú trước khi thêm.`,
    notesStale: 'Ghi chú vừa được cập nhật ở nơi khác. Nhấn "Thử lại" để đồng bộ và chèn chương trình.',
    notesDirty:
      'Bạn đang có thay đổi chưa lưu trong mục Ghi chú họp. Hãy lưu ghi chú trước rồi nhấn "Đưa vào ghi chú họp" lại để không mất nội dung đang gõ.',
    notesNotReady: 'Ghi chú họp chưa sẵn sàng hoặc đang gõ dở. Hãy thử lại sau giây lát.',
    retry: 'Thử lại',
    buildAndRecord: 'Tạo chương trình & Ghi họp',
    copyAgenda: 'Sao chép chương trình',
    copiedAgenda: 'Đã sao chép',
    copiedAgendaStatus: 'Đã sao chép chương trình kế thừa vào bộ nhớ tạm.',
    copyAgendaFailed: 'Không thể sao chép chương trình vào bộ nhớ tạm.',
    agendaHeading: '## Chương trình kế thừa',
    agendaHeadingWithEvent: (eventTitle) => `## Chương trình kế thừa: ${eventTitle}`,
    agendaSourceLine: (previousTitle) => `Nguồn: ${previousTitle}`,
    decisionPrefix: 'Quyết định trước',
    pendingBannerTitle: 'Chương trình kế thừa sẵn sàng',
    pendingBannerDesc: 'Đã chuẩn bị từ cuộc họp sắp tới. Chèn thẳng vào ghi chú trực tiếp mà không ghi đè nội dung bạn đang gõ.',
    pendingBannerCount: (count) => `${count} mục`,
    pendingInsertButton: 'Chèn chương trình kế thừa vào ghi chú',
    pendingInserting: 'Đang chèn vào ghi chú...',
    pendingDismissButton: 'Bỏ qua',
    pendingIdleReady: (count) =>
      `Chương trình kế thừa (${count} mục) đã sẵn sàng. Sau khi bắt đầu ghi, bạn có thể chèn 1 chạm vào ghi chú trực tiếp.`,
    riskReceivableOverdue: (count, totals, oldestDate) =>
      `Công nợ phải thu quá hạn: ${count} hóa đơn (${totals})${oldestDate ? `, cũ nhất từ ${oldestDate}` : ''}`,
    riskSupplierUnpaid: (count, totals, oldestDate) =>
      `Công nợ nhà cung cấp chưa thanh toán: ${count} hóa đơn (${totals})${oldestDate ? `, từ ${oldestDate}` : ''}`,
    riskSignOverdue: (title, overdueCount, dueDate) =>
      `Nghĩa vụ hợp đồng quá hạn: ${title} (${overdueCount} mục quá hạn${dueDate ? `, hạn ${dueDate}` : ''})`,
    riskSignExpiring: (title, date, daysLeft) =>
      daysLeft < 0
        ? `Hợp đồng/nghĩa vụ đã quá hạn hiệu lực: ${title} (hạn ${date})`
        : daysLeft === 0
          ? `Hợp đồng/nghĩa vụ hết hạn hôm nay: ${title} (${date})`
          : `Hợp đồng/nghĩa vụ sắp hết hạn sau ${daysLeft} ngày: ${title} (hạn ${date})`,
    riskStaleBacklog: (overdueCount, unassignedCount) => {
      const parts: string[] = [];
      if (overdueCount > 0) parts.push(`${overdueCount} quá hạn`);
      if (unassignedCount > 0) parts.push(`${unassignedCount} chưa giao`);
      return `Tồn đọng nhiều việc cần rà soát: ${parts.join(', ')}`;
    },
    riskSeverityHigh: 'Cảnh báo cao',
    riskSeverityMedium: 'Lưu ý',
  },
  en: {
    title: 'Smart pre-meeting prep',
    subtitle: 'Combines carryover actions, commercial signals, and recent decisions. Works 100% with AI off.',
    expandLabel: 'Expand prep',
    collapseLabel: 'Collapse',
    pillOverdue: (count) => `${count} overdue`,
    pillOpen: (count) => `${count} open`,
    pillDecisions: (count) => `${count} decisions`,
    pillRisks: (count) => `${count} signals`,
    sectionOverdue: 'Overdue actions',
    sectionOpen: 'Open actions',
    sectionRisks: 'Commercial & operational signals',
    sectionDecisions: 'Recent decisions',
    daysOverdue: (days) => `${days}d overdue`,
    dueSoon: 'Due soon',
    unassigned: 'Unassigned',
    dueLabel: (date) => `Due ${date}`,
    sourceLabels: {
      series: 'Series',
      project: 'Project',
      party: 'Customer',
      deal: 'Deal',
      agenda_prep: 'Previous meeting',
    },
    selectedSummary: (selected, total) => `${selected}/${total} selected`,
    selectAll: 'Select all',
    clearSelection: 'Clear',
    addToNotes: 'Add to meeting notes',
    addingToNotes: 'Saving to notes...',
    addedToNotes: 'Carryover agenda added to meeting notes.',
    alreadyInNotes: 'This carryover agenda is already in your meeting notes.',
    notesFull: (max) => `Meeting notes reached the ${max}-character limit. Shorten your notes first.`,
    notesStale: 'Notes changed elsewhere. Click Retry to sync and insert the agenda.',
    notesDirty:
      'You have unsaved edits in Meeting notes. Save your notes first, then click "Add to meeting notes" again so nothing is lost.',
    notesNotReady: 'Meeting notes are not ready yet or composition is in progress. Please try again.',
    retry: 'Retry',
    buildAndRecord: 'Build agenda & Record',
    copyAgenda: 'Copy agenda',
    copiedAgenda: 'Copied',
    copiedAgendaStatus: 'Copied carryover agenda to clipboard.',
    copyAgendaFailed: 'Could not copy carryover agenda to clipboard.',
    agendaHeading: '## Carryover agenda',
    agendaHeadingWithEvent: (eventTitle) => `## Carryover agenda: ${eventTitle}`,
    agendaSourceLine: (previousTitle) => `Source: ${previousTitle}`,
    decisionPrefix: 'Prior decision',
    pendingBannerTitle: 'Carryover agenda ready',
    pendingBannerDesc: 'Prepared from your upcoming event. Insert into live notes without overwriting what you typed.',
    pendingBannerCount: (count) => `${count} items`,
    pendingInsertButton: 'Insert carryover agenda into notes',
    pendingInserting: 'Inserting into notes...',
    pendingDismissButton: 'Dismiss',
    pendingIdleReady: (count) =>
      `Carryover agenda (${count} items) is ready. Once recording starts, you can insert it into live notes in 1 click.`,
    riskReceivableOverdue: (count, totals, oldestDate) =>
      `Overdue receivables: ${count} ${count === 1 ? 'invoice' : 'invoices'} (${totals})${oldestDate ? `, oldest from ${oldestDate}` : ''}`,
    riskSupplierUnpaid: (count, totals, oldestDate) =>
      `Unpaid supplier bills: ${count} ${count === 1 ? 'bill' : 'bills'} (${totals})${oldestDate ? `, since ${oldestDate}` : ''}`,
    riskSignOverdue: (title, overdueCount, dueDate) =>
      `Overdue contract obligation: ${title} (${overdueCount} overdue${dueDate ? `, due ${dueDate}` : ''})`,
    riskSignExpiring: (title, date, daysLeft) =>
      daysLeft < 0
        ? `Contract/obligation past expiry: ${title} (${date})`
        : daysLeft === 0
          ? `Contract/obligation expires today: ${title} (${date})`
          : `Contract/obligation expiring in ${daysLeft}d: ${title} (${date})`,
    riskStaleBacklog: (overdueCount, unassignedCount) => {
      const parts: string[] = [];
      if (overdueCount > 0) parts.push(`${overdueCount} overdue`);
      if (unassignedCount > 0) parts.push(`${unassignedCount} unassigned`);
      return `High carryover backlog: ${parts.join(', ')}`;
    },
    riskSeverityHigh: 'High risk',
    riskSeverityMedium: 'Notice',
  },
};

export function resolveCarryoverPrepLocale(rawLocale?: string | null): CarryoverPrepLocale {
  if (typeof rawLocale === 'string' && EN_LOCALE_RE.test(rawLocale.trim())) return 'en';
  return 'vi';
}

export function getCarryoverPrepCopy(locale: CarryoverPrepLocale): CarryoverPrepCopy {
  return CARRYOVER_PREP_COPY[locale];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanInline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(/\p{Cs}+/gu, '')
    .replace(INVISIBLE_FILLERS_AND_FORMAT_RE, '')
    .replace(/[\r\n\t\v\f\u0085\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/ {2,}/g, ' ')
    .normalize('NFC')
    .trim();
}

function cleanMultilineBlock(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(/\p{Cs}+/gu, '')
    .replace(INVISIBLE_FILLERS_AND_FORMAT_RE, '')
    .replace(/\r\n?|\u0085|[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/(?!\n)\p{Cc}/gu, '')
    .normalize('NFC')
    .split('\n')
    .map((line) => line.replace(/[\t\v\f]+/g, ' ').replace(/ {2,}/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function scrubUuidLabel(value: unknown): string {
  const cleaned = cleanInline(value);
  if (cleaned === '') return '';
  return cleaned
    .replace(PAREN_UUID_PATTERN, '')
    .replace(RAW_UUID_EMAIL_PATTERN, '')
    .replace(RAW_UUID_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseIsoDayParts(value: unknown): { year: number; month: number; day: number; iso: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = cleanInline(value);
  const match = ISO_DAY_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(utc.getTime()) ||
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, iso: trimmed };
}

function isoDayToEpochDay(isoDay: string): number | null {
  const parts = parseIsoDayParts(isoDay);
  if (!parts) return null;
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000);
}

/** Difference in whole calendar days: `targetDay - baseDay` (negative means overdue). */
function diffIsoDays(baseDay: string, targetDay: string | null): number | null {
  if (!targetDay) return null;
  const baseEpoch = isoDayToEpochDay(baseDay);
  const targetEpoch = isoDayToEpochDay(targetDay);
  if (baseEpoch === null || targetEpoch === null) return null;
  return targetEpoch - baseEpoch;
}

function safeParseIsoMs(raw: unknown): number {
  const clean = cleanInline(raw);
  if (clean === '') return Number.NaN;
  const match = STRICT_ISO_TIMESTAMP_RE.exec(clean);
  if (!match) return Number.NaN;
  if (!parseIsoDayParts(match[1])) return Number.NaN;
  let normalized =
    clean.length > 10 && clean.charAt(10) === ' '
      ? `${clean.slice(0, 10)}T${clean.slice(11)}`
      : clean;
  normalized = normalized.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_JS_DATE_MS) return Number.NaN;
  return parsed;
}

function resolveVnDayFromValue(raw: unknown): string | null {
  const clean = cleanInline(raw);
  if (clean === '') return null;
  if (ISO_DAY_RE.test(clean)) {
    return parseIsoDayParts(clean)?.iso ?? null;
  }
  const ms = safeParseIsoMs(clean);
  if (!Number.isFinite(ms)) return null;
  try {
    const vnDay = vnDateOf(new Date(ms).toISOString());
    return parseIsoDayParts(vnDay)?.iso ?? null;
  } catch {
    return null;
  }
}

/** Resolves today's Vietnam calendar day (`YYYY-MM-DD`) so callers can memoize models by day instead of live-clock ticks. */
export function resolveCarryoverTodayDay(nowMs?: number): string {
  if (typeof nowMs === 'number' && Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_JS_DATE_MS) {
    try {
      const day = vnDateOf(new Date(nowMs).toISOString());
      if (parseIsoDayParts(day)) return day;
    } catch {
      // Fallback below.
    }
  }
  return vietnamToday();
}

export function formatCarryoverDay(isoDay: string | null | undefined, locale: CarryoverPrepLocale): string {
  const parts = parseIsoDayParts(isoDay);
  if (!parts) return '';
  if (locale === 'vi') {
    const dd = String(parts.day).padStart(2, '0');
    const mm = String(parts.month).padStart(2, '0');
    const yyyy = String(parts.year).padStart(4, '0');
    return `${dd}/${mm}/${yyyy}`;
  }
  return parts.iso;
}

function formatMoneyTotals(totals: unknown): string {
  if (!Array.isArray(totals)) return '';
  const formatted: string[] = [];
  for (const entry of totals) {
    if (!isPlainRecord(entry)) continue;
    const rawAmount = cleanInline(entry.amount);
    if (rawAmount === '' || !STRICT_DECIMAL_AMOUNT_RE.test(rawAmount)) continue;
    const grouped = cleanInline(groupedAmount(rawAmount));
    if (grouped === '') continue;
    const currency = cleanInline(entry.currency);
    formatted.push(currency !== '' ? `${grouped} ${currency}` : grouped);
  }
  return formatted.join(', ');
}

function buildMemberLabelMap(members: readonly OpenActionMemberLike[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(members)) return map;
  for (const member of members) {
    if (!isPlainRecord(member)) continue;
    const key = cleanInline(member.userId).toLowerCase();
    if (key === '' || map.has(key)) continue;
    const displayName = member.displayName !== null ? scrubUuidLabel(member.displayName) : '';
    const label = displayName !== '' ? displayName : scrubUuidLabel(member.email);
    if (label !== '') map.set(key, label);
  }
  return map;
}

function resolveOpenItemOwner(
  item: SeriesOpenItem,
  memberMap: ReadonlyMap<string, string>,
): string {
  if (!isPlainRecord(item) || item.whoMoved === true) return '';
  if (typeof item.whoUserId === 'string' && item.whoUserId.trim() !== '') {
    const key = cleanInline(item.whoUserId).toLowerCase();
    const fromOrg = memberMap.get(key);
    if (fromOrg) return fromOrg;
    return scrubUuidLabel(item.who);
  }
  const safeOwner = briefItemOwner({
    who: typeof item.who === 'string' ? item.who : '',
    whoUserId: typeof item.whoUserId === 'string' ? item.whoUserId : null,
    assigneeSeat: typeof item.assigneeSeat === 'string' ? item.assigneeSeat : null,
    whoMoved: false,
  });
  return scrubUuidLabel(safeOwner);
}

function resolveOpenItemDueDay(item: SeriesOpenItem): string | null {
  if (typeof item.due === 'string' && item.due.trim() !== '') {
    const vnDue = resolveVnDayFromValue(item.due);
    if (vnDue !== null) return vnDue;
  }
  if (typeof item.whenDate === 'string' && item.whenDate.trim() !== '') {
    const whenDue = resolveVnDayFromValue(item.whenDate);
    if (whenDue !== null) return whenDue;
  }
  return null;
}

function normalizedTitleKey(value: string): string {
  return foldWord(cleanInline(value)).replace(/\s+/g, ' ').trim();
}

/** Case-folded NFC key that preserves Vietnamese tone marks so distinct Vietnamese phrases never falsely collide. */
function normalizedExactTitleKey(value: string): string {
  return cleanInline(value).toLocaleLowerCase('vi').replace(/\s+/g, ' ').trim();
}

function resolveContextScopeKind(
  matchedScopes: MeetingContextHistory['meetings'][number]['matchedScopes'] | undefined,
): CarryoverSourceKind {
  if (!Array.isArray(matchedScopes) || matchedScopes.length === 0) return 'project';
  const first = matchedScopes[0]?.kind;
  if (first === 'party' || first === 'deal' || first === 'project') return first;
  return 'project';
}

function stableHash(input: string): string {
  let a = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    a = Math.imul(a ^ input.charCodeAt(i), 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, '0');
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/**
 * Pure deterministic model builder for Smart Pre-Meeting Prep:
 * merges recurring series BriefFacts, Customer/Project/Deal MeetingContextHistory, and 30-min AgendaPrepItem,
 * deduplicates across sources, and classifies items into 4 actionable buckets.
 */
export function buildCarryoverPrepModel(input: BuildCarryoverPrepInput): CarryoverPrepModel {
  const locale = resolveCarryoverPrepLocale(input.locale);
  const copy = CARRYOVER_PREP_COPY[locale];
  const todayDay =
    (typeof input.todayDay === 'string' && parseIsoDayParts(input.todayDay)?.iso) ||
    resolveCarryoverTodayDay(input.nowMs);
  const memberMap = buildMemberLabelMap(input.members);
  const brief = isPlainRecord(input.brief) ? input.brief : null;
  const contextHistory = isPlainRecord(input.contextHistory) ? input.contextHistory : null;
  const agendaPrep = isPlainRecord(input.agendaPrep) ? input.agendaPrep : null;

  const seenActionIds = new Set<string>();
  const seenActionTitles = new Set<string>();
  const overdueActions: CarryoverActionItem[] = [];
  const openActions: CarryoverActionItem[] = [];

  const registerAction = (candidate: {
    rawId?: string | null | undefined;
    title: string;
    owner: string;
    dueDay: string | null;
    unassigned: boolean;
    taskStatus: string | null;
    sourceMeetingTitle: string;
    sourceMeetingId: string | null;
    sourceKind: CarryoverSourceKind;
  }) => {
    const title = cleanInline(candidate.title);
    if (title === '') return;
    const exactTitleKey = normalizedExactTitleKey(title);
    if (exactTitleKey === '') return;
    const rawIdKey = candidate.rawId ? cleanInline(candidate.rawId).toLowerCase() : '';
    if (rawIdKey !== '') {
      // Deduplicate items that carry a real server ID strictly by ID so distinct tasks sharing a title are never dropped.
      if (seenActionIds.has(rawIdKey)) return;
      seenActionIds.add(rawIdKey);
      seenActionTitles.add(exactTitleKey);
    } else {
      // ID-less sources (e.g. agendaPrep) deduplicate against exact NFC case-folded titles (preserving tone marks).
      if (seenActionTitles.has(exactTitleKey)) return;
      seenActionTitles.add(exactTitleKey);
    }

    const diff = diffIsoDays(todayDay, candidate.dueDay);
    const isOverdue = diff !== null && diff < 0;
    const daysOverdue = isOverdue ? -diff : 0;
    const dueSoon = !isOverdue && diff !== null && diff >= 0 && diff <= DUE_SOON_DAYS;
    const stableId = rawIdKey !== '' ? `act:${rawIdKey}` : `act:t:${stableHash(exactTitleKey)}`;

    const actionItem: CarryoverActionItem = {
      id: stableId,
      kind: isOverdue ? 'overdue_action' : 'open_action',
      title,
      owner: scrubUuidLabel(candidate.owner),
      dueDay: candidate.dueDay,
      daysOverdue,
      dueSoon,
      unassigned: candidate.unassigned,
      taskStatus: candidate.taskStatus ? cleanInline(candidate.taskStatus) : null,
      sourceMeetingTitle: cleanInline(candidate.sourceMeetingTitle),
      sourceMeetingId: candidate.sourceMeetingId ? cleanInline(candidate.sourceMeetingId) : null,
      sourceKind: candidate.sourceKind,
    };
    if (isOverdue) overdueActions.push(actionItem);
    else openActions.push(actionItem);
  };

  // 1. Recurring series BriefFacts open items (richest metadata).
  const briefPrevTitle = brief && isPlainRecord(brief.previous) ? cleanInline(brief.previous.title) : '';
  const briefPrevId = brief && isPlainRecord(brief.previous) ? cleanInline(brief.previous.meetingId) || null : null;
  if (brief && Array.isArray(brief.items)) {
    for (const item of brief.items) {
      if (!isPlainRecord(item) || item.taskHidden === true) continue;
      registerAction({
        rawId: typeof item.id === 'string' ? item.id : null,
        title: typeof item.title === 'string' ? item.title : '',
        owner: resolveOpenItemOwner(item, memberMap),
        dueDay: resolveOpenItemDueDay(item),
        unassigned: item.assigned !== true,
        taskStatus: typeof item.taskStatus === 'string' ? item.taskStatus : null,
        sourceMeetingTitle: briefPrevTitle,
        sourceMeetingId: briefPrevId,
        sourceKind: 'series',
      });
    }
  }

  // 2. Customer/Project/Deal contextHistory open items (ordered newest meeting first).
  const sortedHistoryMeetings =
    contextHistory && Array.isArray(contextHistory.meetings)
      ? [...contextHistory.meetings]
          .filter((m): m is MeetingContextHistory['meetings'][number] => isPlainRecord(m))
          .sort((a, b) => {
            const msA = safeParseIsoMs(a.startedAt);
            const msB = safeParseIsoMs(b.startedAt);
            const safeA = Number.isFinite(msA) ? msA : 0;
            const safeB = Number.isFinite(msB) ? msB : 0;
            return safeB - safeA;
          })
      : [];

  for (const meeting of sortedHistoryMeetings) {
    const scopeKind = resolveContextScopeKind(meeting.matchedScopes);
    const meetingTitle = cleanInline(meeting.title);
    const meetingId = cleanInline(meeting.meetingId) || null;
    if (!Array.isArray(meeting.openItems)) continue;
    for (const item of meeting.openItems) {
      if (!isPlainRecord(item) || item.taskHidden === true) continue;
      registerAction({
        rawId: typeof item.id === 'string' ? item.id : null,
        title: typeof item.title === 'string' ? item.title : '',
        owner: resolveOpenItemOwner(item, memberMap),
        dueDay: resolveOpenItemDueDay(item),
        unassigned: item.assigned !== true,
        taskStatus: typeof item.taskStatus === 'string' ? item.taskStatus : null,
        sourceMeetingTitle: meetingTitle,
        sourceMeetingId: meetingId,
        sourceKind: scopeKind,
      });
    }
  }

  // 3. 30-minute upcoming AgendaPrepItem open actions.
  const prepPrevTitle = agendaPrep ? cleanInline(agendaPrep.previousMeetingTitle) : '';
  const prepPrevId = agendaPrep ? cleanInline(agendaPrep.previousMeetingId) || null : null;
  if (agendaPrep && Array.isArray(agendaPrep.openActions)) {
    for (const action of agendaPrep.openActions) {
      if (!isPlainRecord(action)) continue;
      registerAction({
        rawId: null,
        title: typeof action.title === 'string' ? action.title : '',
        owner: '',
        dueDay: resolveVnDayFromValue(action.dueDate),
        unassigned: false,
        taskStatus: null,
        sourceMeetingTitle: prepPrevTitle,
        sourceMeetingId: prepPrevId,
        sourceKind: 'agenda_prep',
      });
    }
  }

  // Sort overdueActions: oldest-due first (largest daysOverdue first), tie-break by folded title.
  overdueActions.sort((a, b) => {
    if (b.daysOverdue !== a.daysOverdue) return b.daysOverdue - a.daysOverdue;
    return normalizedTitleKey(a.title).localeCompare(normalizedTitleKey(b.title));
  });

  // Sort openActions: dueSoon first, then unassigned, then earliest dueDay (nulls last), then title.
  openActions.sort((a, b) => {
    if (a.dueSoon !== b.dueSoon) return a.dueSoon ? -1 : 1;
    if (a.unassigned !== b.unassigned) return a.unassigned ? -1 : 1;
    if (a.dueDay !== b.dueDay) {
      if (a.dueDay === null) return 1;
      if (b.dueDay === null) return -1;
      return a.dueDay.localeCompare(b.dueDay);
    }
    return normalizedTitleKey(a.title).localeCompare(normalizedTitleKey(b.title));
  });

  // 4. Deterministic commercial/operational risksAndSignals.
  const risksAndSignals: CarryoverRiskSignal[] = [];
  const seenRiskKeys = new Set<string>();
  const registerRisk = (signal: CarryoverRiskSignal) => {
    const key = `${signal.category}:${normalizedTitleKey(signal.title)}`;
    if (signal.title === '' || seenRiskKeys.has(key)) return;
    seenRiskKeys.add(key);
    risksAndSignals.push(signal);
  };

  if (brief) {
    // 4a. Overdue customer receivables.
    if (isPlainRecord(brief.receivable)) {
      const overdueCount =
        typeof brief.receivable.overdueCount === 'number' && Number.isFinite(brief.receivable.overdueCount)
          ? Math.max(0, Math.trunc(brief.receivable.overdueCount))
          : 0;
      if (overdueCount > 0) {
        const totals =
          formatMoneyTotals(brief.receivable.overdueTotals) ||
          formatMoneyTotals(brief.receivable.openTotals);
        const oldestFormatted = formatCarryoverDay(brief.receivable.oldestOverdueDate, locale);
        registerRisk({
          id: `risk:receivable:${cleanInline(brief.receivable.partyId) || 'party'}`,
          kind: 'risk_signal',
          severity: 'high',
          category: 'receivable',
          title: copy.riskReceivableOverdue(overdueCount, totals || '-', oldestFormatted),
          detail: cleanInline(brief.customer?.name),
          sourceKind: 'party',
        });
      }
    }

    // 4b. Unpaid supplier bills.
    if (isPlainRecord(brief.supplier)) {
      const payableCount =
        typeof brief.supplier.payableCount === 'number' && Number.isFinite(brief.supplier.payableCount)
          ? Math.max(0, Math.trunc(brief.supplier.payableCount))
          : 0;
      if (payableCount > 0) {
        const totals = formatMoneyTotals(brief.supplier.payableTotals);
        const oldestDay = resolveVnDayFromValue(brief.supplier.oldestPayableDate);
        const oldestDiff = diffIsoDays(todayDay, oldestDay);
        const isAged = oldestDiff !== null && -oldestDiff >= SUPPLIER_HIGH_AGE_DAYS;
        const oldestFormatted = formatCarryoverDay(oldestDay, locale);
        registerRisk({
          id: `risk:supplier:${cleanInline(brief.supplier.partyId) || 'party'}`,
          kind: 'risk_signal',
          severity: isAged ? 'high' : 'medium',
          category: 'supplier',
          title: copy.riskSupplierUnpaid(payableCount, totals || '-', oldestFormatted),
          detail: cleanInline(brief.customer?.name),
          sourceKind: 'party',
        });
      }
    }

    // 4c. Expiring or overdue eSign contracts & obligations.
    if (isPlainRecord(brief.sign)) {
      if (Array.isArray(brief.sign.obligations)) {
        for (const obl of brief.sign.obligations) {
          if (!isPlainRecord(obl)) continue;
          const oblTitle = cleanInline(obl.title);
          if (oblTitle === '') continue;
          const envId = cleanInline(obl.envelopeId) || stableHash(oblTitle);
          const overdueCount =
            typeof obl.overdueCount === 'number' && Number.isFinite(obl.overdueCount)
              ? Math.max(0, Math.trunc(obl.overdueCount))
              : 0;
          const overduePending = Array.isArray(obl.pendingItems)
            ? obl.pendingItems.filter((p) => isPlainRecord(p) && p.overdue === true)
            : [];
          const effectiveOverdue = Math.max(overdueCount, overduePending.length);
          if (effectiveOverdue > 0) {
            const firstDue = overduePending.find((p) => typeof p.dueDate === 'string')?.dueDate ?? null;
            const formattedDue = formatCarryoverDay(resolveVnDayFromValue(firstDue), locale);
            registerRisk({
              id: `risk:sign-overdue:${envId}`,
              kind: 'risk_signal',
              severity: 'high',
              category: 'esign_overdue',
              title: copy.riskSignOverdue(oblTitle, effectiveOverdue, formattedDue),
              detail: cleanInline(brief.customer?.name),
              sourceKind: 'party',
            });
          }

          const expiryDay = resolveVnDayFromValue(obl.expiryDate) ?? resolveVnDayFromValue(obl.renewalNoticeDate);
          const expiryDiff = diffIsoDays(todayDay, expiryDay);
          if (expiryDay !== null && expiryDiff !== null && expiryDiff <= SIGN_EXPIRING_WINDOW_DAYS) {
            registerRisk({
              id: `risk:sign-expiring-obl:${envId}`,
              kind: 'risk_signal',
              severity: expiryDiff <= DUE_SOON_DAYS ? 'high' : 'medium',
              category: 'esign_expiring',
              title: copy.riskSignExpiring(oblTitle, formatCarryoverDay(expiryDay, locale), expiryDiff),
              detail: cleanInline(brief.customer?.name),
              sourceKind: 'party',
            });
          }
        }
      }

      if (Array.isArray(brief.sign.contracts)) {
        for (const contract of brief.sign.contracts) {
          if (!isPlainRecord(contract) || contract.status === 'completed') continue;
          const contractTitle = cleanInline(contract.title);
          if (contractTitle === '') continue;
          const expiresDay = resolveVnDayFromValue(contract.expiresAt);
          const diff = diffIsoDays(todayDay, expiresDay);
          if (expiresDay !== null && diff !== null && diff <= SIGN_EXPIRING_WINDOW_DAYS) {
            const contractId = cleanInline(contract.id) || stableHash(contractTitle);
            registerRisk({
              id: `risk:sign-expiring-contract:${contractId}`,
              kind: 'risk_signal',
              severity: diff <= DUE_SOON_DAYS ? 'high' : 'medium',
              category: 'esign_expiring',
              title: copy.riskSignExpiring(contractTitle, formatCarryoverDay(expiresDay, locale), diff),
              detail: cleanInline(brief.customer?.name),
              sourceKind: 'party',
            });
          }
        }
      }
    }
  }

  // 4d. High-count stale or unassigned open items.
  const unassignedCount =
    overdueActions.filter((item) => item.unassigned).length +
    openActions.filter((item) => item.unassigned).length;
  if (overdueActions.length >= STALE_BACKLOG_THRESHOLD || unassignedCount >= STALE_BACKLOG_THRESHOLD) {
    registerRisk({
      id: 'risk:stale-backlog',
      kind: 'risk_signal',
      severity: overdueActions.length >= STALE_BACKLOG_THRESHOLD ? 'high' : 'medium',
      category: 'stale_backlog',
      title: copy.riskStaleBacklog(overdueActions.length, unassignedCount),
      detail: '',
      sourceKind: brief ? 'series' : sortedHistoryMeetings.length > 0 ? resolveContextScopeKind(sortedHistoryMeetings[0]?.matchedScopes) : 'agenda_prep',
    });
  }

  // 5. Recent published decisions across brief, contextHistory, and agendaPrep.
  const recentDecisions: CarryoverDecisionItem[] = [];
  const seenDecisions = new Set<string>();
  const registerDecision = (candidate: {
    text: string;
    sourceMeetingTitle: string;
    sourceMeetingDate: string;
    sourceMeetingId: string | null;
    sourceKind: CarryoverSourceKind;
  }) => {
    if (recentDecisions.length >= RECENT_DECISIONS_MAX) return;
    const text = cleanInline(candidate.text);
    if (text === '') return;
    const key = normalizedExactTitleKey(text);
    if (key === '' || seenDecisions.has(key)) return;
    seenDecisions.add(key);
    recentDecisions.push({
      id: `dec:${stableHash(key)}`,
      kind: 'decision',
      text,
      sourceMeetingTitle: cleanInline(candidate.sourceMeetingTitle),
      sourceMeetingDate: candidate.sourceMeetingDate,
      sourceMeetingId: candidate.sourceMeetingId ? cleanInline(candidate.sourceMeetingId) : null,
      sourceKind: candidate.sourceKind,
    });
  };

  const briefPrevDate =
    brief && isPlainRecord(brief.previous) ? (resolveVnDayFromValue(brief.previous.startedAt) ?? '') : '';
  if (brief && Array.isArray(brief.decisions)) {
    for (const decision of brief.decisions) {
      if (typeof decision !== 'string') continue;
      registerDecision({
        text: decision,
        sourceMeetingTitle: briefPrevTitle,
        sourceMeetingDate: briefPrevDate,
        sourceMeetingId: briefPrevId,
        sourceKind: 'series',
      });
    }
  }

  for (const meeting of sortedHistoryMeetings) {
    if (!Array.isArray(meeting.decisions)) continue;
    const scopeKind = resolveContextScopeKind(meeting.matchedScopes);
    const meetingTitle = cleanInline(meeting.title);
    const meetingDate = resolveVnDayFromValue(meeting.startedAt) ?? '';
    const meetingId = cleanInline(meeting.meetingId) || null;
    for (const decision of meeting.decisions) {
      if (typeof decision !== 'string') continue;
      registerDecision({
        text: decision,
        sourceMeetingTitle: meetingTitle,
        sourceMeetingDate: meetingDate,
        sourceMeetingId: meetingId,
        sourceKind: scopeKind,
      });
    }
  }

  const prepPrevDate = agendaPrep ? (resolveVnDayFromValue(agendaPrep.previousMeetingDate) ?? '') : '';
  if (agendaPrep && Array.isArray(agendaPrep.decisions)) {
    for (const decision of agendaPrep.decisions) {
      if (typeof decision !== 'string') continue;
      registerDecision({
        text: decision,
        sourceMeetingTitle: prepPrevTitle,
        sourceMeetingDate: prepPrevDate,
        sourceMeetingId: prepPrevId,
        sourceKind: 'agenda_prep',
      });
    }
  }

  // Default zero-setup selection: all overdue items + top open items; fall back to signals/decisions if no actions exist.
  const defaultSelectedIds: string[] = [
    ...overdueActions.map((item) => item.id),
    ...openActions.slice(0, DEFAULT_OPEN_SELECTED_MAX).map((item) => item.id),
  ];
  if (defaultSelectedIds.length === 0) {
    defaultSelectedIds.push(...risksAndSignals.slice(0, DEFAULT_OPEN_SELECTED_MAX).map((r) => r.id));
  }
  if (defaultSelectedIds.length === 0) {
    defaultSelectedIds.push(...recentDecisions.slice(0, DEFAULT_OPEN_SELECTED_MAX).map((d) => d.id));
  }

  const previousTitle =
    briefPrevTitle ||
    (sortedHistoryMeetings[0] ? cleanInline(sortedHistoryMeetings[0].title) : '') ||
    prepPrevTitle;
  const previousMeetingId =
    briefPrevId ??
    (sortedHistoryMeetings[0] ? cleanInline(sortedHistoryMeetings[0].meetingId) || null : null) ??
    prepPrevId;

  const totalCount =
    overdueActions.length +
    openActions.length +
    risksAndSignals.length +
    recentDecisions.length;

  return {
    overdueActions,
    openActions,
    risksAndSignals,
    recentDecisions,
    defaultSelectedIds,
    previousTitle,
    previousMeetingId,
    totalCount,
    isEmpty: totalCount === 0,
  };
}

/** Collects all selectable items in canonical display order. */
export function allCarryoverItems(model: CarryoverPrepModel): CarryoverSelectableItem[] {
  return [
    ...model.overdueActions,
    ...model.openActions,
    ...model.risksAndSignals,
    ...model.recentDecisions,
  ];
}

/**
 * Formats selected carryover items into a clean Markdown agenda block (zero em dashes, scrubbed inline text).
 */
export function formatCarryoverAgendaMarkdown(
  selectedItems: readonly CarryoverSelectableItem[],
  options: FormatCarryoverAgendaOptions = {},
): string {
  if (!Array.isArray(selectedItems) || selectedItems.length === 0) return '';
  const locale = resolveCarryoverPrepLocale(options.locale);
  const copy = CARRYOVER_PREP_COPY[locale];
  const eventTitle = cleanInline(options.eventTitle);
  const previousTitle = cleanInline(options.previousTitle);

  const lines: string[] = [];
  for (const item of selectedItems) {
    if (!isPlainRecord(item)) continue;
    if (item.kind === 'overdue_action' || item.kind === 'open_action') {
      const title = cleanInline(item.title);
      if (title === '') continue;
      const meta: string[] = [];
      const owner = scrubUuidLabel(item.owner);
      if (owner !== '') meta.push(owner);
      if (item.unassigned) meta.push(copy.unassigned);
      if (item.dueDay) {
        const formattedDue = formatCarryoverDay(item.dueDay, locale);
        if (formattedDue !== '') meta.push(copy.dueLabel(formattedDue));
      }
      const prefix =
        item.kind === 'overdue_action' && item.daysOverdue > 0
          ? `[${copy.daysOverdue(item.daysOverdue)}] `
          : item.dueSoon
            ? `[${copy.dueSoon}] `
            : '';
      lines.push(meta.length > 0 ? `- [ ] ${prefix}${title} (${meta.join(' · ')})` : `- [ ] ${prefix}${title}`);
    } else if (item.kind === 'risk_signal') {
      const title = cleanInline(item.title);
      if (title === '') continue;
      lines.push(`- [!] ${title}`);
    } else if (item.kind === 'decision') {
      const text = cleanInline(item.text);
      if (text === '') continue;
      lines.push(`- ${copy.decisionPrefix}: ${text}`);
    }
  }

  if (lines.length === 0) return '';
  const header = eventTitle !== '' ? copy.agendaHeadingWithEvent(eventTitle) : copy.agendaHeading;
  const headerLines = [header];
  if (previousTitle !== '' && normalizedTitleKey(previousTitle) !== normalizedTitleKey(eventTitle)) {
    headerLines.push(copy.agendaSourceLine(previousTitle));
  }
  return [...headerLines, ...lines].join('\n');
}

const VOLATILE_ACTION_PREFIX_RE =
  /^(- \[ \] )(?:\[(?:Quá hạn \d+ ngày|Sắp đến hạn|\d+d overdue|Due soon)\]\s+)/u;

function canonicalizeCarryoverLineForDedup(line: string): string {
  const cleaned = cleanInline(line);
  if (cleaned === '') return '';
  return cleaned.replace(VOLATILE_ACTION_PREFIX_RE, '$1');
}

function normalizeParagraphForDedup(value: string): string {
  return cleanMultilineBlock(value)
    .split('\n')
    .map((line) => canonicalizeCarryoverLineForDedup(line))
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * Code-point-safe, idempotent carryover block appender for recorder meeting notes.
 * Returns `{ kind: 'ok' | 'already' | 'full', nextBody }` without truncating or corrupting existing notes.
 */
export function appendCarryoverBlockToNotes(
  existingBody: string,
  block: string,
  maxCodePoints: number = NOTES_BODY_MAX,
): AppendCarryoverNotesResult {
  const safeExisting = typeof existingBody === 'string' ? existingBody : '';
  const limit =
    typeof maxCodePoints === 'number' && Number.isFinite(maxCodePoints)
      ? Math.floor(maxCodePoints)
      : NOTES_BODY_MAX;
  const cleanBlock = cleanMultilineBlock(block);
  if (cleanBlock === '') {
    return { kind: 'already', nextBody: safeExisting };
  }
  if (limit <= 0) {
    return { kind: 'full', nextBody: safeExisting };
  }

  const normalizedBlock = normalizeParagraphForDedup(cleanBlock);
  const blockLines = cleanBlock
    .split('\n')
    .map((line) => cleanInline(line))
    .filter((line) => line !== '');
  if (blockLines.length === 0) {
    return { kind: 'already', nextBody: safeExisting };
  }

  const existingNormalized = cleanMultilineBlock(safeExisting);
  const existingParagraphs = existingNormalized
    .split(/\n{2,}/)
    .map((p) => normalizeParagraphForDedup(p))
    .filter((p) => p !== '');

  if (existingParagraphs.includes(normalizedBlock)) {
    return { kind: 'already', nextBody: safeExisting };
  }

  const existingLineSet = new Set(
    existingNormalized
      .split('\n')
      .map((line) => canonicalizeCarryoverLineForDedup(line))
      .filter((line) => line !== ''),
  );

  // Check if all non-empty lines of the block are already present (ignoring day-dependent overdue/due-soon prefixes).
  if (blockLines.every((line) => existingLineSet.has(canonicalizeCarryoverLineForDedup(line)))) {
    return { kind: 'already', nextBody: safeExisting };
  }

  // If the block heading is already present in notes, append only the new item lines to avoid duplicating items.
  const headingLine = blockLines[0]!;
  const headingAlreadyPresent = existingLineSet.has(canonicalizeCarryoverLineForDedup(headingLine));
  let textToAppend = cleanBlock;
  if (headingAlreadyPresent) {
    const missingLines = blockLines.filter(
      (line) => !existingLineSet.has(canonicalizeCarryoverLineForDedup(line)),
    );
    if (missingLines.length === 0) {
      return { kind: 'already', nextBody: safeExisting };
    }
    textToAppend = missingLines.join('\n');
  }

  const trimmedExisting = safeExisting.trimEnd();
  const lastNonEmptyLine = trimmedExisting
    .split('\n')
    .map((line) => cleanInline(line))
    .filter((line) => line !== '')
    .at(-1) ?? '';
  const trailingIsCarryoverLine =
    lastNonEmptyLine === headingLine ||
    lastNonEmptyLine.startsWith('- [ ] ') ||
    lastNonEmptyLine.startsWith('- [!] ') ||
    lastNonEmptyLine.startsWith('- Quyết định trước:') ||
    lastNonEmptyLine.startsWith('- Prior decision:') ||
    lastNonEmptyLine.startsWith('Nguồn:') ||
    lastNonEmptyLine.startsWith('Source:');
  const separator =
    trimmedExisting === ''
      ? ''
      : headingAlreadyPresent && trailingIsCarryoverLine
        ? '\n'
        : '\n\n';
  const nextBody = `${trimmedExisting}${separator}${textToAppend}`;

  if (countCodePoints(nextBody) > limit) {
    return { kind: 'full', nextBody: safeExisting };
  }
  return { kind: 'ok', nextBody };
}

function sanitizeScopeSegment(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.length > SCOPE_SEGMENT_MAX ||
    !SAFE_SCOPE_SEGMENT_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/** Builds a strictly scoped sessionStorage key: `ludy:carryover:${orgSlug}:${userId}:${agendaId}`. */
export function buildCarryoverHandoffKey(scope: CarryoverHandoffScope): string | null {
  const orgSlug = sanitizeScopeSegment(scope.orgSlug);
  const userId = sanitizeScopeSegment(scope.userId);
  const agendaId = sanitizeScopeSegment(scope.agendaId);
  if (!orgSlug || !userId || !agendaId) return null;
  return `${CARRYOVER_HANDOFF_PREFIX}${orgSlug}:${userId}:${agendaId}`;
}

function resolveSessionStorage(explicit?: CarryoverStorageLike | null): CarryoverStorageLike | null {
  if (explicit !== undefined) return explicit;
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export interface SavePendingCarryoverInput extends CarryoverHandoffScope {
  readonly eventTitle?: string | undefined;
  readonly markdown: string;
  readonly itemCount: number;
  readonly nowMs?: number | undefined;
  readonly storage?: CarryoverStorageLike | null | undefined;
}

let signOutCleanupRegistered = false;

function ensureCarryoverSignOutCleanupRegistered(): void {
  if (signOutCleanupRegistered || typeof window === 'undefined') return;
  signOutCleanupRegistered = true;
  void import('./ceremony-boot.ts')
    .then((mod) => {
      mod.subscribeCeremonySignedOut(() => {
        clearAllPendingCarryoverAgendas();
      });
    })
    .catch(() => {
      signOutCleanupRegistered = false;
    });
}

/** Saves scrubbed carryover agenda text into org/user/agenda-scoped sessionStorage with 15-min TTL. */
export function savePendingCarryoverAgenda(input: SavePendingCarryoverInput): boolean {
  const key = buildCarryoverHandoffKey(input);
  if (!key) return false;
  const storage = resolveSessionStorage(input.storage);
  if (!storage) return false;
  if (input.storage === undefined) {
    ensureCarryoverSignOutCleanupRegistered();
  }

  const orgSlug = sanitizeScopeSegment(input.orgSlug)!;
  const userId = sanitizeScopeSegment(input.userId)!;
  const agendaId = sanitizeScopeSegment(input.agendaId)!;
  const cleanMarkdown = cleanMultilineBlock(input.markdown);
  if (cleanMarkdown === '' || countCodePoints(cleanMarkdown) > NOTES_BODY_MAX) return false;

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const itemCount =
    typeof input.itemCount === 'number' && Number.isFinite(input.itemCount) && input.itemCount > 0
      ? Math.trunc(input.itemCount)
      : 1;
  const payload: PendingCarryoverAgenda = {
    v: 1,
    orgSlug,
    userId,
    agendaId,
    eventTitle: cleanInline(input.eventTitle),
    markdown: cleanMarkdown,
    itemCount,
    savedAtMs: nowMs,
    expiresAtMs: nowMs + CARRYOVER_HANDOFF_TTL_MS,
  };

  try {
    storage.setItem(key, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export interface ReadPendingCarryoverInput extends CarryoverHandoffScope {
  readonly nowMs?: number | undefined;
  readonly storage?: CarryoverStorageLike | null | undefined;
}

/** Reads and validates a pending carryover agenda from scoped sessionStorage, evicting expired/corrupt entries. */
export function readPendingCarryoverAgenda(input: ReadPendingCarryoverInput): PendingCarryoverAgenda | null {
  const key = buildCarryoverHandoffKey(input);
  if (!key) return null;
  const storage = resolveSessionStorage(input.storage);
  if (!storage) return null;
  if (input.storage === undefined) {
    ensureCarryoverSignOutCleanupRegistered();
  }

  const expectedOrg = sanitizeScopeSegment(input.orgSlug)!;
  const expectedUser = sanitizeScopeSegment(input.userId)!;
  const expectedAgenda = sanitizeScopeSegment(input.agendaId)!;

  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage cleanup errors.
    }
    return null;
  }

  const evictCorrupt = () => {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage cleanup errors.
    }
  };

  if (!isPlainRecord(parsed) || parsed.v !== 1) {
    evictCorrupt();
    return null;
  }
  if (
    parsed.orgSlug !== expectedOrg ||
    parsed.userId !== expectedUser ||
    parsed.agendaId !== expectedAgenda
  ) {
    return null;
  }

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const savedAtMs = typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs) ? parsed.savedAtMs : NaN;
  const expiresAtMs =
    typeof parsed.expiresAtMs === 'number' && Number.isFinite(parsed.expiresAtMs) ? parsed.expiresAtMs : NaN;
  if (
    !Number.isFinite(savedAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    nowMs > expiresAtMs ||
    savedAtMs > nowMs + FUTURE_CLOCK_SKEW_MS ||
    expiresAtMs - savedAtMs > CARRYOVER_HANDOFF_TTL_MS + 1_000
  ) {
    evictCorrupt();
    return null;
  }

  const cleanMarkdown = cleanMultilineBlock(parsed.markdown);
  if (cleanMarkdown === '' || countCodePoints(cleanMarkdown) > NOTES_BODY_MAX) {
    evictCorrupt();
    return null;
  }

  const itemCount =
    typeof parsed.itemCount === 'number' && Number.isFinite(parsed.itemCount) && parsed.itemCount > 0
      ? Math.trunc(parsed.itemCount)
      : 1;

  return {
    v: 1,
    orgSlug: expectedOrg,
    userId: expectedUser,
    agendaId: expectedAgenda,
    eventTitle: cleanInline(parsed.eventTitle),
    markdown: cleanMarkdown,
    itemCount,
    savedAtMs,
    expiresAtMs,
  };
}

export interface ClearPendingCarryoverInput extends CarryoverHandoffScope {
  readonly storage?: CarryoverStorageLike | null | undefined;
}

/** Clears a pending carryover agenda entry for the given org/user/agenda scope. */
export function clearPendingCarryoverAgenda(input: ClearPendingCarryoverInput): void {
  const key = buildCarryoverHandoffKey(input);
  if (!key) return;
  const storage = resolveSessionStorage(input.storage);
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

/** Clears every pending carryover agenda entry from sessionStorage (for sign-out hygiene). */
export function clearAllPendingCarryoverAgendas(
  explicitStorage?: (CarryoverStorageLike & { readonly length?: number; key?: (index: number) => string | null }) | null,
): void {
  const storage = resolveSessionStorage(explicitStorage) as
    | (CarryoverStorageLike & { readonly length?: number; key?: (index: number) => string | null })
    | null;
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') return;
  const matchingKeys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (typeof k === 'string' && k.startsWith(CARRYOVER_HANDOFF_PREFIX)) {
        matchingKeys.push(k);
      }
    }
    for (const k of matchingKeys) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage enumeration or removal errors.
  }
}
