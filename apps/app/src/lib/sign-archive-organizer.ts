// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for post-sign archive organization, SME fiscal folder presets,
// deterministic auto-file planning, completed archive filters, and formula-safe CSV export.
import type { SignEnvelopeSummary, SignFolderSummary } from './sign-api.ts';

export const ARCHIVE_BULK_MAX = 20;

export type ArchiveLocale = 'vi' | 'en';
export type ArchiveQuarter = 1 | 2 | 3 | 4;
export type ArchiveQuarterFilter = 'all' | 'Q1' | 'Q2' | 'Q3' | 'Q4';
export type ArchiveFilingFilter = 'all' | 'filed' | 'unfiled';
export type ArchiveOriginFilter = 'all' | 'crm' | 'paper' | 'standalone';
export type AutoFileRuleMode = 'quarter' | 'origin';

export interface ArchiveFilterState {
  year: 'all' | number;
  quarter: ArchiveQuarterFilter;
  filing: ArchiveFilingFilter;
  origin: ArchiveOriginFilter;
}

export interface VietnamQuarterInfo {
  year: number;
  quarter: ArchiveQuarter;
  label: string;
}

export interface AutoFilePreviewRow {
  envelopeId: string;
  envelopeTitle: string;
  completedAt: string | null;
  targetFolderId: string | null;
  targetFolderName: string;
  needsCreation: boolean;
  reason: string;
}

export const SME_DEPARTMENT_PRESETS: Readonly<Record<ArchiveLocale, readonly string[]>> = {
  vi: ['Khách hàng', 'Nhà cung cấp', 'Nhân sự', 'Biên bản nghiệm thu'],
  en: ['Customers', 'Suppliers', 'HR', 'Acceptance Records'],
};

const CSV_UTF8_BOM = '\uFEFF';
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;

const ICT_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

interface VietnamDateParts {
  year: number;
  month: number;
  day: number;
  ymd: string;
}

function getVietnamDateParts(date: Date): VietnamDateParts | null {
  if (!Number.isFinite(date.getTime())) return null;
  const parts = ICT_DATE_PARTS_FORMATTER.formatToParts(date);
  const yearStr = parts.find((p) => p.type === 'year')?.value;
  const monthStr = parts.find((p) => p.type === 'month')?.value;
  const dayStr = parts.find((p) => p.type === 'day')?.value;
  if (!yearStr || !monthStr || !dayStr) return null;
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthStr, 10);
  const day = Number.parseInt(dayStr, 10);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return {
    year,
    month,
    day,
    ymd: `${yearStr}-${monthStr}-${dayStr}`,
  };
}

function parseIsoDateParts(isoDate: string | null | undefined): VietnamDateParts | null {
  if (!isoDate || typeof isoDate !== 'string') return null;
  const ms = Date.parse(isoDate);
  if (!Number.isFinite(ms)) return null;
  return getVietnamDateParts(new Date(ms));
}

export function getCurrentVietnamYear(now: Date = new Date()): number {
  const valid = Number.isFinite(now.getTime()) ? now : new Date();
  return getVietnamDateParts(valid)?.year ?? valid.getUTCFullYear();
}

export function getVietnamTodayYmd(now: Date = new Date()): string {
  const valid = Number.isFinite(now.getTime()) ? now : new Date();
  return getVietnamDateParts(valid)?.ymd ?? valid.toISOString().slice(0, 10);
}

export function normalizeFolderName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildFiscalQuarterPresetNames(year: number): readonly string[] {
  const safeYear = Math.trunc(year);
  return [`${safeYear} - Q1`, `${safeYear} - Q2`, `${safeYear} - Q3`, `${safeYear} - Q4`];
}

export function findMissingPresetFolderNames(
  presetNames: readonly string[],
  existingFolders: readonly Pick<SignFolderSummary, 'name'>[],
): { toCreate: string[]; skipped: string[] } {
  const seen = new Set(existingFolders.map((folder) => normalizeFolderName(folder.name)));
  const toCreate: string[] = [];
  const skipped: string[] = [];
  for (const rawName of presetNames) {
    const trimmed = rawName.trim();
    if (!trimmed) continue;
    const norm = normalizeFolderName(trimmed);
    if (!norm || seen.has(norm)) {
      skipped.push(trimmed);
      continue;
    }
    seen.add(norm);
    toCreate.push(trimmed);
  }
  return { toCreate, skipped };
}

export function getVietnamQuarterForIso(isoDate: string | null | undefined): VietnamQuarterInfo | null {
  const parts = parseIsoDateParts(isoDate);
  if (!parts) return null;
  const quarter = (Math.floor((parts.month - 1) / 3) + 1) as ArchiveQuarter;
  return {
    year: parts.year,
    quarter,
    label: `${parts.year} - Q${quarter}`,
  };
}

export function classifyArchiveOrigin(sourceKind: string): Exclude<ArchiveOriginFilter, 'all'> {
  if (sourceKind === 'crm_quote' || sourceKind === 'crm_order') return 'crm';
  if (sourceKind === 'external_archived') return 'paper';
  return 'standalone';
}

interface OriginBucketRule {
  vi: string;
  en: string;
  aliases: readonly string[];
  reasonVi: string;
  reasonEn: string;
}

const ORIGIN_BUCKETS: Readonly<Record<'customers' | 'suppliers' | 'hr' | 'acceptance' | 'paper', OriginBucketRule>> = {
  customers: {
    vi: 'Khách hàng',
    en: 'Customers',
    aliases: ['khach hang', 'customers', 'customer', 'kinh doanh', 'sales'],
    reasonVi: 'Hợp đồng khách hàng / kinh doanh',
    reasonEn: 'Customer or sales contract',
  },
  suppliers: {
    vi: 'Nhà cung cấp',
    en: 'Suppliers',
    aliases: ['nha cung cap', 'suppliers', 'supplier', 'vendor', 'dich vu'],
    reasonVi: 'Hợp đồng nhà cung cấp / mua dịch vụ',
    reasonEn: 'Supplier or vendor contract',
  },
  hr: {
    vi: 'Nhân sự',
    en: 'HR',
    aliases: ['nhan su', 'hr', 'lao dong', 'human resources'],
    reasonVi: 'Hồ sơ nhân sự / hợp đồng lao động',
    reasonEn: 'HR or employment contract',
  },
  acceptance: {
    vi: 'Biên bản nghiệm thu',
    en: 'Acceptance Records',
    aliases: ['bien ban nghiem thu', 'acceptance records', 'bien ban', 'bien ban hop', 'minutes'],
    reasonVi: 'Biên bản nghiệm thu / bàn giao',
    reasonEn: 'Acceptance or handover record',
  },
  paper: {
    vi: 'Hợp đồng giấy đã lưu',
    en: 'Archived Paper Contracts',
    aliases: ['hop dong giay da luu', 'archived paper contracts', 'hop dong giay', 'paper archive'],
    reasonVi: 'Hợp đồng giấy đã lưu trữ',
    reasonEn: 'Archived paper contract',
  },
};

function resolveOriginBucketKey(
  envelope: Pick<SignEnvelopeSummary, 'title' | 'sourceKind'>,
): keyof typeof ORIGIN_BUCKETS {
  if (envelope.sourceKind === 'hr_contract') return 'hr';
  if (envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order') return 'customers';
  if (envelope.sourceKind === 'project_acceptance' || envelope.sourceKind === 'meeting_minutes') {
    return 'acceptance';
  }
  const normTitle = normalizeFolderName(envelope.title);
  if (/\b(?:nhan su|lao dong|hdld|thu viec|employment|hr)\b/.test(normTitle)) return 'hr';
  if (/\b(?:nghiem thu|ban giao|bien ban|acceptance|handover)\b/.test(normTitle)) return 'acceptance';
  if (/\b(?:nha cung cap|cung cap|mua hang|supplier|vendor)\b/.test(normTitle)) return 'suppliers';
  if (envelope.sourceKind === 'external_archived') return 'paper';
  return 'customers';
}

export function planAutoFileAssignments(
  envelopes: readonly Pick<
    SignEnvelopeSummary,
    'id' | 'title' | 'status' | 'folderId' | 'sourceKind' | 'completedAt' | 'createdAt'
  >[],
  folders: readonly Pick<SignFolderSummary, 'id' | 'name'>[],
  mode: AutoFileRuleMode,
  locale: ArchiveLocale,
): AutoFilePreviewRow[] {
  const isEn = locale === 'en';
  const normalizedFolders = folders.map((folder) => ({
    id: folder.id,
    name: folder.name,
    norm: normalizeFolderName(folder.name),
  }));
  const folderByNorm = new Map(normalizedFolders.map((folder) => [folder.norm, folder] as const));

  const rows: AutoFilePreviewRow[] = [];
  for (const envelope of envelopes) {
    if (envelope.status !== 'completed' || envelope.folderId) continue;

    if (mode === 'quarter') {
      const quarter = getVietnamQuarterForIso(envelope.completedAt ?? envelope.createdAt);
      const fallbackName = isEn ? 'Signed Contracts' : 'Hợp đồng đã ký';
      const proposedName = quarter ? quarter.label : fallbackName;
      const matched = folderByNorm.get(normalizeFolderName(proposedName)) ?? null;
      rows.push({
        envelopeId: envelope.id,
        envelopeTitle: envelope.title,
        completedAt: envelope.completedAt ?? envelope.createdAt,
        targetFolderId: matched ? matched.id : null,
        targetFolderName: matched ? matched.name : proposedName,
        needsCreation: matched === null,
        reason: quarter
          ? isEn
            ? `Completed in ${quarter.label} (ICT)`
            : `Hoàn tất trong ${quarter.label} (giờ VN)`
          : isEn
            ? 'Fallback signed archive folder'
            : 'Thư mục lưu trữ mặc định',
      });
      continue;
    }

    const bucketKey = resolveOriginBucketKey(envelope);
    const bucket = ORIGIN_BUCKETS[bucketKey];
    const proposedName = isEn ? bucket.en : bucket.vi;
    const directMatch = folderByNorm.get(normalizeFolderName(proposedName)) ?? null;
    const aliasMatch =
      directMatch ??
      normalizedFolders.find((folder) => bucket.aliases.includes(folder.norm)) ??
      null;

    rows.push({
      envelopeId: envelope.id,
      envelopeTitle: envelope.title,
      completedAt: envelope.completedAt ?? envelope.createdAt,
      targetFolderId: aliasMatch ? aliasMatch.id : null,
      targetFolderName: aliasMatch ? aliasMatch.name : proposedName,
      needsCreation: aliasMatch === null,
      reason: isEn ? bucket.reasonEn : bucket.reasonVi,
    });
  }

  return rows;
}

export function filterArchiveEnvelopes<
  T extends Pick<SignEnvelopeSummary, 'folderId' | 'sourceKind' | 'completedAt' | 'createdAt'>,
>(envelopes: readonly T[], filters: ArchiveFilterState): T[] {
  return envelopes.filter((envelope) => {
    if (filters.filing === 'filed' && !envelope.folderId) return false;
    if (filters.filing === 'unfiled' && Boolean(envelope.folderId)) return false;

    if (filters.origin !== 'all' && classifyArchiveOrigin(envelope.sourceKind) !== filters.origin) {
      return false;
    }

    if (filters.year !== 'all' || filters.quarter !== 'all') {
      const quarterInfo = getVietnamQuarterForIso(envelope.completedAt ?? envelope.createdAt);
      if (!quarterInfo) return false;
      if (filters.year !== 'all' && quarterInfo.year !== filters.year) return false;
      if (filters.quarter !== 'all' && `Q${quarterInfo.quarter}` !== filters.quarter) return false;
    }

    return true;
  });
}

export function collectArchiveYears(
  envelopes: readonly Pick<SignEnvelopeSummary, 'completedAt' | 'createdAt'>[],
  currentYear: number = getCurrentVietnamYear(),
): number[] {
  const years = new Set<number>([Math.trunc(currentYear)]);
  for (const envelope of envelopes) {
    const info = getVietnamQuarterForIso(envelope.completedAt ?? envelope.createdAt);
    if (info) years.add(info.year);
  }
  return [...years].sort((a, b) => b - a);
}

export function sanitizeArchiveCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function formatOriginLabel(sourceKind: string, locale: ArchiveLocale): string {
  const origin = classifyArchiveOrigin(sourceKind);
  if (locale === 'en') {
    if (origin === 'crm') return 'CRM';
    if (origin === 'paper') return 'Archived paper';
    return 'Standalone';
  }
  if (origin === 'crm') return 'Từ CRM';
  if (origin === 'paper') return 'Hợp đồng giấy';
  return 'Ký trực tiếp';
}

export function buildArchiveLedgerCsv(
  envelopes: readonly Pick<
    SignEnvelopeSummary,
    | 'title'
    | 'folderId'
    | 'folderName'
    | 'sourceKind'
    | 'completedAt'
    | 'createdAt'
    | 'certificateCode'
    | 'signerSummary'
    | 'starred'
  >[],
  folders: readonly Pick<SignFolderSummary, 'id' | 'name'>[],
  locale: ArchiveLocale,
): string {
  const isEn = locale === 'en';
  const folderNameById = new Map(folders.map((folder) => [folder.id, folder.name] as const));

  const headers = isEn
    ? ['Title', 'Folder', 'Fiscal period', 'Source', 'Completed date (ICT)', 'Certificate code', 'Signers', 'Starred']
    : ['Tiêu đề', 'Thư mục', 'Kỳ lưu trữ', 'Nguồn', 'Ngày hoàn tất (giờ VN)', 'Mã chứng thư', 'Tiến độ ký', 'Gắn sao'];

  const lines: string[] = [headers.map(sanitizeArchiveCsvCell).join(',')];

  for (const envelope of envelopes) {
    const resolvedFolderName =
      envelope.folderName ??
      (envelope.folderId ? folderNameById.get(envelope.folderId) : undefined) ??
      (isEn ? 'Unfiled' : 'Chưa phân loại');
    const dateIso = envelope.completedAt ?? envelope.createdAt;
    const dateParts = parseIsoDateParts(dateIso);
    const quarterInfo = getVietnamQuarterForIso(dateIso);
    const row = [
      envelope.title,
      resolvedFolderName,
      quarterInfo ? quarterInfo.label : '',
      formatOriginLabel(envelope.sourceKind, locale),
      dateParts ? dateParts.ymd : '',
      envelope.certificateCode ?? '',
      `${envelope.signerSummary.signed}/${envelope.signerSummary.total}`,
      envelope.starred ? (isEn ? 'Yes' : 'Có') : isEn ? 'No' : 'Không',
    ];
    lines.push(row.map(sanitizeArchiveCsvCell).join(','));
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function archiveLedgerCsvFilename(todayYmd?: string): string {
  const safeDate = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : 'export';
  return `ludy-sign-archive-${safeDate}.csv`;
}
