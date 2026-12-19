// SPDX-License-Identifier: AGPL-3.0-only
// Attendance anomaly coworker ("Ly", COWORKER_BY_MODULE['hr'] === 'finance') narrator (#4447 Stage 5C, #5423 Stage 8B).
//
// Deterministic code computes every attendance anomaly (missing_checkout, short_day < 4h, long_day > 10h,
// weekend_work, holiday_work, out_of_zone) and rolls days/hours into draft payroll via decimal.js.
// The model sees ONLY randomized pseudonymized aliases ("E1", "E2", ...) and aggregate/event counts.
// Employee names, IDs, GPS coordinates, WiFi BSSIDs, and free-text notes never enter the prompt
// (verified with PayrollPromptLeakError). Any model refusal, budget exhaustion, rate limit, or error
// degrades cleanly to the deterministic summary; humans decide/approve check-in exceptions.
import { randomInt } from 'node:crypto';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError, promptLeaks } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { hasAddress } from './reminder.ts';

export type AttendanceAnomalyAiReason = 'ok' | 'off' | 'budget' | 'rate_limited' | 'unavailable' | 'refused';
export type AttendanceAnomalyKind =
  | 'missing_checkout'
  | 'short_day'
  | 'long_day'
  | 'weekend_work'
  | 'holiday_work'
  | 'out_of_zone';

export interface AttendanceAnomalyItem {
  logId: string;
  employeeId: string;
  employeeName: string;
  workDate: string;
  kind: AttendanceAnomalyKind;
  workedMinutes: number | null;
  distanceMeters?: number | null | undefined;
  exceptionStatus?: 'pending' | 'approved' | 'rejected' | null | undefined;
}

export interface AttendancePendingCorrectionItem {
  requestId: string;
  employeeId: string;
  employeeName: string;
  attendanceDate: string;
  kind: 'missed_checkin' | 'missed_checkout' | 'client_visit' | 'time_adjustment';
  status: string;
  matchesApprovedShift: boolean;
  matchesApprovedTrip: boolean;
  cleanMatch: boolean;
}

export interface AttendanceYtdOvertimeAlertItem {
  employeeId: string;
  employeeName: string;
  ytdHours: string;
  annualCapHours: 200 | 300;
  percentOfCap: number;
  level: 'near_cap' | 'exceeded';
}

export interface AttendanceCompensatoryOverlapItem {
  employeeId: string;
  employeeName: string;
  workDate: string;
  label: string;
  source: 'leave_request' | 'shift_assignment' | 'overtime_request';
}

export type AttendanceImportAnomalyKind =
  | 'missing_checkout'
  | 'unmatched_code'
  | 'exceeds_24h'
  | 'locked_period';

export interface AttendanceImportAnomalyItem {
  rowNumber: number;
  employeeId?: string | null | undefined;
  employeeName?: string | null | undefined;
  workDate: string | null;
  kind: AttendanceImportAnomalyKind;
}

export type AttendanceKioskAnomalyKind =
  | 'kiosk_burst_punch'
  | 'kiosk_off_shift'
  | 'kiosk_pin_failed_burst'
  | 'kiosk_offline_skew';

export interface AttendanceKioskAnomalyItem {
  kind: AttendanceKioskAnomalyKind;
  severity: 'high' | 'medium';
  employeeId?: string | null | undefined;
  employeeName?: string | null | undefined;
  deviceId?: string | null | undefined;
  deviceName?: string | null | undefined;
  workDate: string | null;
  count: number;
  clockSkewSeconds?: number | null | undefined;
  detail: string;
}

export const ATTENDANCE_SUMMARY_MAX = 360;
export const ATTENDANCE_HIGHLIGHT_MAX = 200;
export const ATTENDANCE_HIGHLIGHTS_MAX = 6;
export const ATTENDANCE_ALIASES_MAX = 60;

export interface AttendanceAnomalyNarrateInput {
  month: string;
  language: 'vi' | 'en';
  anomalies: readonly AttendanceAnomalyItem[];
  pendingCorrections?: readonly AttendancePendingCorrectionItem[];
  annualCapHours?: 200 | 300 | undefined;
  ytdOvertimeAlerts?: readonly AttendanceYtdOvertimeAlertItem[] | undefined;
  compensatoryWorkdayOverlaps?: readonly AttendanceCompensatoryOverlapItem[] | undefined;
  importAnomalies?: readonly AttendanceImportAnomalyItem[] | undefined;
  kioskAnomalies?: readonly AttendanceKioskAnomalyItem[] | undefined;
}

export interface AttendanceAnomalyNarrateResult {
  summary: string | null;
  highlights: string[];
  ai: {
    ok: boolean;
    reason: AttendanceAnomalyAiReason;
  };
}

const zAttendanceAnomalyAiOut = z.object({
  summary: z
    .string()
    .describe(`1 to 2 short sentences summarizing the month's attendance anomalies (<= ${ATTENDANCE_SUMMARY_MAX} chars, plain text, no markdown, no invented numbers)`),
  highlights: z
    .array(z.string())
    .max(ATTENDANCE_HIGHLIGHTS_MAX)
    .describe(`0 to ${ATTENDANCE_HIGHLIGHTS_MAX} action notes using E1..En aliases, no payroll edits or invented counts`),
});
export type AttendanceAnomalyAiOutput = z.infer<typeof zAttendanceAnomalyAiOut>;

export type AttendanceAnomalyGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: AttendanceAnomalyAiOutput | null; usage?: AiUsage }>;

export interface ReviewAttendanceAnomaliesOptions {
  generate?: AttendanceAnomalyGenerator | null;
  aiDisabledReason?: Exclude<AttendanceAnomalyAiReason, 'ok' | 'refused'>;
  onUsage?: (usage: AiUsage) => void;
}

function normalizeSentence(s: string, maxLen: number): string {
  const cleaned = s.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function deterministicSummaryAndHighlights(input: AttendanceAnomalyNarrateInput): {
  summary: string | null;
  highlights: string[];
} {
  const pendingCorrections = input.pendingCorrections ?? [];
  const ytdOvertimeAlerts = input.ytdOvertimeAlerts ?? [];
  const compensatoryOverlaps = input.compensatoryWorkdayOverlaps ?? [];
  const importAnomalies = input.importAnomalies ?? [];
  const kioskAnomalies = input.kioskAnomalies ?? [];
  const cleanCount = pendingCorrections.filter((c) => c.cleanMatch).length;
  const unverifiedCount = pendingCorrections.length - cleanCount;

  if (
    input.anomalies.length === 0 &&
    pendingCorrections.length === 0 &&
    ytdOvertimeAlerts.length === 0 &&
    compensatoryOverlaps.length === 0 &&
    importAnomalies.length === 0 &&
    kioskAnomalies.length === 0
  ) {
    return {
      summary:
        input.language === 'vi'
          ? `Tháng ${input.month} chưa ghi nhận bất thường chấm công nào.`
          : `No attendance anomalies recorded for ${input.month}.`,
      highlights: [],
    };
  }
  const counts: Record<AttendanceAnomalyKind, number> = {
    missing_checkout: 0,
    short_day: 0,
    long_day: 0,
    weekend_work: 0,
    holiday_work: 0,
    out_of_zone: 0,
  };
  for (const a of input.anomalies) counts[a.kind] += 1;

  const partsVi: string[] = [];
  const partsEn: string[] = [];
  if (counts.missing_checkout > 0) {
    partsVi.push(`${counts.missing_checkout} lượt thiếu check-out`);
    partsEn.push(`${counts.missing_checkout} missing check-out(s)`);
  }
  if (counts.out_of_zone > 0) {
    partsVi.push(`${counts.out_of_zone} lượt ngoài vùng chấm công quy định chờ duyệt`);
    partsEn.push(`${counts.out_of_zone} out-of-zone check-in(s) pending review`);
  }
  if (counts.short_day > 0) {
    partsVi.push(`${counts.short_day} ca dưới 4 giờ`);
    partsEn.push(`${counts.short_day} shift(s) under 4h`);
  }
  if (counts.long_day > 0) {
    partsVi.push(`${counts.long_day} ca trên 10 giờ`);
    partsEn.push(`${counts.long_day} shift(s) over 10h`);
  }
  if (counts.weekend_work > 0) {
    partsVi.push(`${counts.weekend_work} ngày làm Chủ nhật`);
    partsEn.push(`${counts.weekend_work} Sunday work entry(s)`);
  }
  if (counts.holiday_work > 0) {
    partsVi.push(`${counts.holiday_work} ngày làm dịp lễ`);
    partsEn.push(`${counts.holiday_work} holiday work entry(s)`);
  }
  if (pendingCorrections.length > 0) {
    partsVi.push(
      `${pendingCorrections.length} đơn giải trình công chờ duyệt (${cleanCount} khớp ca/công tác đã duyệt)`,
    );
    partsEn.push(
      `${pendingCorrections.length} pending correction(s) (${cleanCount} clean match vs approved shift/trip)`,
    );
  }
  if (ytdOvertimeAlerts.length > 0) {
    const exceededCount = ytdOvertimeAlerts.filter((a) => a.level === 'exceeded').length;
    const nearCount = ytdOvertimeAlerts.length - exceededCount;
    const cap = input.annualCapHours ?? ytdOvertimeAlerts[0]!.annualCapHours;
    partsVi.push(`${ytdOvertimeAlerts.length} nhân sự chạm/gần trần OT ${cap}h/năm (${exceededCount} vượt trần, ${nearCount} từ 80%)`);
    partsEn.push(`${ytdOvertimeAlerts.length} employee(s) near/over ${cap}h annual OT cap (${exceededCount} exceeded, ${nearCount} >= 80%)`);
  }
  if (compensatoryOverlaps.length > 0) {
    partsVi.push(`${compensatoryOverlaps.length} đơn trùng ngày làm bù của công ty`);
    partsEn.push(`${compensatoryOverlaps.length} request(s) overlapping compensatory workday(s)`);
  }
  const importCounts: Record<AttendanceImportAnomalyKind, number> = {
    missing_checkout: 0,
    unmatched_code: 0,
    exceeds_24h: 0,
    locked_period: 0,
  };
  for (const item of importAnomalies) importCounts[item.kind] += 1;
  if (importCounts.missing_checkout > 0) {
    partsVi.push(`${importCounts.missing_checkout} dòng nhập máy công thiếu check-out`);
    partsEn.push(`${importCounts.missing_checkout} imported row(s) missing check-out`);
  }
  if (importCounts.unmatched_code > 0) {
    partsVi.push(`${importCounts.unmatched_code} dòng chưa khớp mã/email nhân viên`);
    partsEn.push(`${importCounts.unmatched_code} row(s) with unmatched employee code/email`);
  }
  if (importCounts.exceeds_24h > 0) {
    partsVi.push(`${importCounts.exceeds_24h} dòng vượt quá 24 giờ`);
    partsEn.push(`${importCounts.exceeds_24h} row(s) exceeding 24h`);
  }
  if (importCounts.locked_period > 0) {
    partsVi.push(`${importCounts.locked_period} dòng rơi vào kỳ lương đã khóa`);
    partsEn.push(`${importCounts.locked_period} row(s) in locked payroll period`);
  }
  const kioskCounts: Record<AttendanceKioskAnomalyKind, number> = {
    kiosk_burst_punch: 0,
    kiosk_off_shift: 0,
    kiosk_pin_failed_burst: 0,
    kiosk_offline_skew: 0,
  };
  for (const ka of kioskAnomalies) kioskCounts[ka.kind] += 1;
  if (kioskCounts.kiosk_pin_failed_burst > 0) {
    partsVi.push(`${kioskCounts.kiosk_pin_failed_burst} cảnh báo nhập sai/khóa PIN kiosk`);
    partsEn.push(`${kioskCounts.kiosk_pin_failed_burst} kiosk PIN failed-attempt burst alert(s)`);
  }
  if (kioskCounts.kiosk_offline_skew > 0) {
    partsVi.push(`${kioskCounts.kiosk_offline_skew} lượt ngoại tuyến lệch giờ thiết bị`);
    partsEn.push(`${kioskCounts.kiosk_offline_skew} offline punch(es) with device clock skew`);
  }
  if (kioskCounts.kiosk_burst_punch > 0) {
    partsVi.push(`${kioskCounts.kiosk_burst_punch} cụm chấm công dồn trên kiosk`);
    partsEn.push(`${kioskCounts.kiosk_burst_punch} burst-punch cluster(s) on kiosk`);
  }
  if (kioskCounts.kiosk_off_shift > 0) {
    partsVi.push(`${kioskCounts.kiosk_off_shift} lượt kiosk ngoài lịch ca`);
    partsEn.push(`${kioskCounts.kiosk_off_shift} off-shift kiosk punch(es)`);
  }

  const summary =
    input.anomalies.length === 0 && partsVi.length > 0
      ? input.language === 'vi'
        ? `Tháng ${input.month} cần lưu ý: ${partsVi.join(', ')}.`
        : `${input.month} review items: ${partsEn.join(', ')}.`
      : input.language === 'vi'
        ? `Tháng ${input.month} có ${input.anomalies.length} bất thường cần rà soát trước khi chốt lương: ${partsVi.join(', ')}.`
        : `${input.anomalies.length} attendance anomalie(s) in ${input.month} to review before payroll rollup: ${partsEn.join(', ')}.`;

  const highlights: string[] = [];
  for (const ot of ytdOvertimeAlerts) {
    if (highlights.length >= ATTENDANCE_HIGHLIGHTS_MAX) break;
    highlights.push(
      normalizeSentence(
        input.language === 'vi'
          ? `${ot.employeeName}: tổng OT lũy kế ${ot.ytdHours}h/${ot.annualCapHours}h (${ot.percentOfCap}%) - ${ot.level === 'exceeded' ? 'đã vượt trần năm' : 'sắp chạm trần năm'}.`
          : `${ot.employeeName}: YTD overtime ${ot.ytdHours}h/${ot.annualCapHours}h (${ot.percentOfCap}%) - ${ot.level === 'exceeded' ? 'annual cap exceeded' : 'approaching annual cap'}.`,
        ATTENDANCE_HIGHLIGHT_MAX,
      ),
    );
  }
  for (const ov of compensatoryOverlaps) {
    if (highlights.length >= ATTENDANCE_HIGHLIGHTS_MAX) break;
    const kindText =
      input.language === 'vi'
        ? ov.source === 'leave_request'
          ? 'đơn nghỉ trùng ngày làm bù'
          : 'đơn OT chọn sai hệ số ngày nghỉ/lễ vào ngày làm bù'
        : ov.source === 'leave_request'
          ? 'leave request overlaps compensatory workday'
          : 'OT request uses weekend/holiday rate on compensatory workday';
    highlights.push(
      normalizeSentence(`${ov.employeeName} (${ov.workDate}): ${kindText}`, ATTENDANCE_HIGHLIGHT_MAX),
    );
  }
  if (pendingCorrections.length > 0) {
    if (cleanCount > 0) {
      highlights.push(
        normalizeSentence(
          input.language === 'vi'
            ? `Nhóm đơn sạch (${cleanCount}): khớp lịch ca hoặc đơn công tác đã duyệt, sẵn sàng để quản lý xem xét duyệt.`
            : `Clean batch (${cleanCount}): matches approved shift roster or business trip, ready for manager review.`,
          ATTENDANCE_HIGHLIGHT_MAX,
        ),
      );
    }
    if (unverifiedCount > 0) {
      highlights.push(
        normalizeSentence(
          input.language === 'vi'
            ? `Nhóm cần đối chiếu thêm (${unverifiedCount}): chưa thấy ca phân công hoặc lịch công tác khớp ngày.`
            : `Needs check (${unverifiedCount}): no matching approved shift or business trip found on that date.`,
          ATTENDANCE_HIGHLIGHT_MAX,
        ),
      );
    }
  }
  for (const a of input.anomalies) {
    if (highlights.length >= ATTENDANCE_HIGHLIGHTS_MAX) break;
    let label: string;
    if (a.kind === 'out_of_zone') {
      const distSuffixVi = typeof a.distanceMeters === 'number' ? `, cách ${a.distanceMeters}m` : '';
      const distSuffixEn = typeof a.distanceMeters === 'number' ? `, ${a.distanceMeters}m away` : '';
      label =
        input.language === 'vi'
          ? `Ngoài vùng chấm công quy định (chờ duyệt ngoại lệ${distSuffixVi})`
          : `Out-of-zone check-in (pending exception approval${distSuffixEn})`;
    } else {
      label =
        input.language === 'vi'
          ? {
              missing_checkout: 'Thiếu check-out',
              short_day: 'Ca ngắn (< 4h)',
              long_day: 'Ca dài (> 10h)',
              weekend_work: 'Làm việc Chủ nhật',
              holiday_work: 'Làm việc ngày lễ',
            }[a.kind]
          : {
              missing_checkout: 'Missing check-out',
              short_day: 'Short shift (< 4h)',
              long_day: 'Long shift (> 10h)',
              weekend_work: 'Sunday work',
              holiday_work: 'Holiday work',
            }[a.kind];
    }
    highlights.push(normalizeSentence(`${a.employeeName} (${a.workDate}): ${label}`, ATTENDANCE_HIGHLIGHT_MAX));
  }
  for (const imp of importAnomalies) {
    if (highlights.length >= ATTENDANCE_HIGHLIGHTS_MAX) break;
    const who = imp.employeeName ? imp.employeeName : input.language === 'vi' ? `Dòng ${imp.rowNumber}` : `Row ${imp.rowNumber}`;
    const datePart = imp.workDate ? ` (${imp.workDate})` : '';
    const impLabel =
      input.language === 'vi'
        ? {
            missing_checkout: 'Thiếu check-out từ máy chấm công',
            unmatched_code: 'Mã/email chưa khớp hồ sơ nhân viên',
            exceeds_24h: 'Thời lượng vào-ra vượt quá 24 giờ',
            locked_period: 'Kỳ lương đã khóa',
          }[imp.kind]
        : {
            missing_checkout: 'Missing check-out from attendance machine',
            unmatched_code: 'Unmatched employee code/email',
            exceeds_24h: 'Shift span exceeds 24 hours',
            locked_period: 'Locked payroll period',
          }[imp.kind];
    highlights.push(normalizeSentence(`${who}${datePart}: ${impLabel}`, ATTENDANCE_HIGHLIGHT_MAX));
  }
  for (const ka of kioskAnomalies) {
    if (highlights.length >= ATTENDANCE_HIGHLIGHTS_MAX) break;
    const subjectParts = [ka.employeeName, ka.deviceName].filter((v): v is string => Boolean(v));
    const subject =
      subjectParts.length > 0
        ? subjectParts.join(' @ ')
        : input.language === 'vi'
          ? 'Kiosk chấm công'
          : 'Kiosk';
    const datePart = ka.workDate ? ` (${ka.workDate})` : '';
    highlights.push(normalizeSentence(`${subject}${datePart}: ${ka.detail}`, ATTENDANCE_HIGHLIGHT_MAX));
  }
  return { summary: normalizeSentence(summary, ATTENDANCE_SUMMARY_MAX), highlights };
}

function restoreAttendanceAliases(text: string, names: ReadonlyMap<string, string>): string {
  return text
    .normalize('NFKC')
    .replace(/(?<![\p{L}\p{N}])[EK]\d+(?![\p{L}\p{N}])/giu, (alias) => names.get(alias.toUpperCase()) ?? alias);
}

// Static schema/enum words that naturally appear in the anonymized prompt JSON and must
// not cause a false-positive PayrollPromptLeakError when a kiosk device carries a generic
// single-word name such as "Kiosk" or "Shift".
const STATIC_KIOSK_PROMPT_WORDS = new Set([
  'kiosk',
  'high',
  'medium',
  'count',
  'shift',
  'burst',
  'skew',
  'offline',
  'punch',
  'failed',
  'pin',
  'month',
  'kind',
  'detail',
  'summary',
  'highlights',
  'anomalies',
  'employee',
  'device',
  'total',
  'pending',
  'approved',
  'rejected',
  'short',
  'long',
  'weekend',
  'holiday',
  'work',
  'date',
  'level',
  'source',
  'label',
  'clean',
  'match',
  'true',
  'false',
  'null',
]);

function isSafeStaticPromptToken(name: string): boolean {
  const clean = name.trim().toLowerCase();
  if (clean.length < 3) return true;
  return STATIC_KIOSK_PROMPT_WORDS.has(clean);
}

function buildAliases(
  anomalies: readonly AttendanceAnomalyItem[],
  pendingCorrections: readonly AttendancePendingCorrectionItem[] = [],
  ytdOvertimeAlerts: readonly AttendanceYtdOvertimeAlertItem[] = [],
  compensatoryOverlaps: readonly AttendanceCompensatoryOverlapItem[] = [],
  importAnomalies: readonly AttendanceImportAnomalyItem[] = [],
  kioskAnomalies: readonly AttendanceKioskAnomalyItem[] = [],
): {
  aliasByEmployeeId: Map<string, string>;
  aliasByDeviceId: Map<string, string>;
  realNameByAlias: Map<string, string>;
  forbidden: string[];
} {
  const uniqueEmployees = new Map<string, string>();
  const uniqueDevices = new Map<string, string>();
  for (const a of anomalies) {
    if (!uniqueEmployees.has(a.employeeId)) uniqueEmployees.set(a.employeeId, a.employeeName);
  }
  for (const c of pendingCorrections) {
    if (!uniqueEmployees.has(c.employeeId)) uniqueEmployees.set(c.employeeId, c.employeeName);
  }
  for (const ot of ytdOvertimeAlerts) {
    if (!uniqueEmployees.has(ot.employeeId)) uniqueEmployees.set(ot.employeeId, ot.employeeName);
  }
  for (const ov of compensatoryOverlaps) {
    if (!uniqueEmployees.has(ov.employeeId)) uniqueEmployees.set(ov.employeeId, ov.employeeName);
  }
  for (const imp of importAnomalies) {
    if (imp.employeeId && imp.employeeName && !uniqueEmployees.has(imp.employeeId)) {
      uniqueEmployees.set(imp.employeeId, imp.employeeName);
    }
  }
  for (const ka of kioskAnomalies) {
    if (ka.employeeId && ka.employeeName && !uniqueEmployees.has(ka.employeeId)) {
      uniqueEmployees.set(ka.employeeId, ka.employeeName);
    }
    if (ka.deviceId && ka.deviceName && !uniqueDevices.has(ka.deviceId)) {
      uniqueDevices.set(ka.deviceId, ka.deviceName);
    }
  }
  const entries = [...uniqueEmployees.entries()].slice(0, ATTENDANCE_ALIASES_MAX);
  for (let i = entries.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    const tmp = entries[i]!;
    entries[i] = entries[j]!;
    entries[j] = tmp;
  }
  const deviceEntries = [...uniqueDevices.entries()].slice(0, ATTENDANCE_ALIASES_MAX);
  for (let i = deviceEntries.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    const tmp = deviceEntries[i]!;
    deviceEntries[i] = deviceEntries[j]!;
    deviceEntries[j] = tmp;
  }
  const aliasByEmployeeId = new Map<string, string>();
  const aliasByDeviceId = new Map<string, string>();
  const realNameByAlias = new Map<string, string>();
  const forbidden: string[] = [];
  entries.forEach(([employeeId, displayName], idx) => {
    const alias = `E${idx + 1}`;
    aliasByEmployeeId.set(employeeId, alias);
    realNameByAlias.set(alias, displayName);
    if (displayName.trim().length >= 3) forbidden.push(displayName.trim());
  });
  deviceEntries.forEach(([deviceId, deviceName], idx) => {
    const alias = `K${idx + 1}`;
    aliasByDeviceId.set(deviceId, alias);
    realNameByAlias.set(alias, deviceName);
    const trimmed = deviceName.trim();
    if (trimmed.length >= 3 && !isSafeStaticPromptToken(trimmed)) {
      forbidden.push(trimmed);
    }
  });
  return { aliasByEmployeeId, aliasByDeviceId, realNameByAlias, forbidden };
}

function containsForbiddenPii(text: string, forbidden: readonly string[]): boolean {
  return promptLeaks(text, forbidden).length > 0;
}

function attendanceInstructions(lang: 'vi' | 'en'): string {
  return lang === 'vi'
    ? 'Bạn là Ly, cộng sự chấm công trong Ludy. Chỉ tóm tắt ngắn gọn các bất thường chấm công, cảnh báo kiosk (máy K1, K2...), trần OT năm và trùng ngày làm bù dựa trên dữ liệu đã ẩn danh (E1, E2..., K1, K2...) để quản lý/nhân sự xem xét duyệt ngoại lệ. Ghi khoảng cách bằng đơn vị mét. Không bịa số liệu, không tự động chỉnh công, duyệt ngoại lệ hay duyệt lương, trả về văn bản thuần tiếng Việt.'
    : 'You are Ly, the attendance coworker in Ludy. Concisely summarize the anonymized attendance, kiosk anomalies (K1, K2...), annual OT cap alerts, and compensatory workday overlaps (E1, E2..., K1, K2...) for manager/HR human review. Write distances using meters. Never invent numbers, never claim to modify attendance, approve exceptions, or approve payroll, plain text only.';
}

/** Creates the metered OpenAI-compatible generator for attendance anomaly narration (`hr.attendance_anomaly`). */
export function createAttendanceAnomalyGenerator(config: AiConfig): AttendanceAnomalyGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.attendance_anomaly', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zAttendanceAnomalyAiOut }),
        system,
        prompt,
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...retries,
      }),
    );
    return { output: output ?? null, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  };
}

/**
 * Generates deterministic anomaly summary plus optional pseudonymized Ly AI highlights.
 * Never prompts when anomalies are empty; refuses cleanly if PII leaks into prompt.
 */
export async function reviewAttendanceAnomalies(
  input: AttendanceAnomalyNarrateInput,
  options: ReviewAttendanceAnomaliesOptions = {},
): Promise<AttendanceAnomalyNarrateResult> {
  const fallback = deterministicSummaryAndHighlights(input);
  const pendingCorrections = input.pendingCorrections ?? [];
  const ytdOvertimeAlerts = input.ytdOvertimeAlerts ?? [];
  const compensatoryOverlaps = input.compensatoryWorkdayOverlaps ?? [];
  const importAnomalies = input.importAnomalies ?? [];
  const kioskAnomalies = input.kioskAnomalies ?? [];
  if (
    input.anomalies.length === 0 &&
    pendingCorrections.length === 0 &&
    ytdOvertimeAlerts.length === 0 &&
    compensatoryOverlaps.length === 0 &&
    importAnomalies.length === 0 &&
    kioskAnomalies.length === 0
  ) {
    return { ...fallback, ai: { ok: false, reason: options.aiDisabledReason ?? 'off' } };
  }
  if (options.aiDisabledReason) {
    return { ...fallback, ai: { ok: false, reason: options.aiDisabledReason } };
  }
  if (!options.generate) {
    return { ...fallback, ai: { ok: false, reason: 'off' } };
  }

  const { aliasByEmployeeId, aliasByDeviceId, realNameByAlias, forbidden } = buildAliases(
    input.anomalies,
    pendingCorrections,
    ytdOvertimeAlerts,
    compensatoryOverlaps,
    importAnomalies,
    kioskAnomalies,
  );
  const items = input.anomalies
    .filter((a) => aliasByEmployeeId.has(a.employeeId))
    .slice(0, ATTENDANCE_ALIASES_MAX)
    .map((a) => ({
      alias: aliasByEmployeeId.get(a.employeeId)!,
      date: a.workDate,
      kind: a.kind,
      workedMinutes: a.workedMinutes,
      ...(typeof a.distanceMeters === 'number' ? { distanceMeters: a.distanceMeters } : {}),
      ...(a.exceptionStatus ? { exceptionStatus: a.exceptionStatus } : {}),
    }));
  const correctionItems = pendingCorrections
    .filter((c) => aliasByEmployeeId.has(c.employeeId))
    .slice(0, ATTENDANCE_ALIASES_MAX)
    .map((c) => ({
      alias: aliasByEmployeeId.get(c.employeeId)!,
      date: c.attendanceDate,
      kind: c.kind,
      matchesApprovedShift: c.matchesApprovedShift,
      matchesApprovedTrip: c.matchesApprovedTrip,
      cleanMatch: c.cleanMatch,
    }));
  const ytdOtItems = ytdOvertimeAlerts
    .filter((ot) => aliasByEmployeeId.has(ot.employeeId))
    .slice(0, ATTENDANCE_ALIASES_MAX)
    .map((ot) => ({
      alias: aliasByEmployeeId.get(ot.employeeId)!,
      ytdHours: ot.ytdHours,
      annualCapHours: ot.annualCapHours,
      percentOfCap: ot.percentOfCap,
      level: ot.level,
    }));
  const overlapItems = compensatoryOverlaps
    .filter((ov) => aliasByEmployeeId.has(ov.employeeId))
    .slice(0, ATTENDANCE_ALIASES_MAX)
    .map((ov) => ({
      alias: aliasByEmployeeId.get(ov.employeeId)!,
      workDate: ov.workDate,
      source: ov.source,
    }));
  const importClusterItems = importAnomalies.slice(0, ATTENDANCE_ALIASES_MAX).map((imp) => ({
    rowNumber: imp.rowNumber,
    ...(imp.employeeId && aliasByEmployeeId.has(imp.employeeId)
      ? { alias: aliasByEmployeeId.get(imp.employeeId)! }
      : {}),
    ...(imp.workDate ? { workDate: imp.workDate } : {}),
    kind: imp.kind,
  }));
  const importKindCounts = {
    missing_checkout: importAnomalies.filter((i) => i.kind === 'missing_checkout').length,
    unmatched_code: importAnomalies.filter((i) => i.kind === 'unmatched_code').length,
    exceeds_24h: importAnomalies.filter((i) => i.kind === 'exceeds_24h').length,
    locked_period: importAnomalies.filter((i) => i.kind === 'locked_period').length,
  };
  const kioskAnomalyItems = kioskAnomalies.slice(0, ATTENDANCE_ALIASES_MAX).map((ka) => ({
    kind: ka.kind,
    severity: ka.severity,
    ...(ka.employeeId && aliasByEmployeeId.has(ka.employeeId)
      ? { employeeAlias: aliasByEmployeeId.get(ka.employeeId)! }
      : {}),
    ...(ka.deviceId && aliasByDeviceId.has(ka.deviceId)
      ? { kioskAlias: aliasByDeviceId.get(ka.deviceId)! }
      : {}),
    ...(ka.workDate ? { workDate: ka.workDate } : {}),
    count: ka.count,
    ...(typeof ka.clockSkewSeconds === 'number' ? { clockSkewSeconds: Math.abs(ka.clockSkewSeconds) } : {}),
  }));
  const cleanCorrectionCount = pendingCorrections.filter((c) => c.cleanMatch).length;

  const prompt = JSON.stringify({
    month: input.month,
    total: input.anomalies.length,
    items,
    ...(correctionItems.length > 0
      ? {
          pendingCorrectionsTotal: pendingCorrections.length,
          cleanCorrectionCount,
          corrections: correctionItems,
        }
      : {}),
    ...(ytdOtItems.length > 0
      ? {
          annualCapHours: input.annualCapHours ?? ytdOtItems[0]!.annualCapHours,
          ytdOvertimeAlertsTotal: ytdOtItems.length,
          ytdOvertimeAlerts: ytdOtItems,
        }
      : {}),
    ...(overlapItems.length > 0
      ? {
          compensatoryWorkdayOverlapsTotal: overlapItems.length,
          compensatoryWorkdayOverlaps: overlapItems,
        }
      : {}),
    ...(importClusterItems.length > 0
      ? {
          importAnomaliesTotal: importAnomalies.length,
          importKindCounts,
          importAnomalies: importClusterItems,
        }
      : {}),
    ...(kioskAnomalyItems.length > 0
      ? {
          kioskAnomaliesTotal: kioskAnomalies.length,
          kioskAnomalies: kioskAnomalyItems,
        }
      : {}),
  });
  if (containsForbiddenPii(prompt, forbidden)) {
    throw new PayrollPromptLeakError();
  }

  let generated: { output: AttendanceAnomalyAiOutput | null; usage?: AiUsage };
  try {
    generated = await options.generate({ system: attendanceInstructions(input.language), prompt });
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) throw error;
    if (error instanceof AiBudgetExhaustedError) {
      return { ...fallback, ai: { ok: false, reason: 'budget' } };
    }
    if (
      classifyAiError(error).kind === 'rate_limit' ||
      (typeof error === 'object' &&
        error !== null &&
        ((error as { status?: unknown }).status === 429 ||
          (error as { statusCode?: unknown }).statusCode === 429 ||
          (error as { code?: unknown }).code === 'RATE_LIMITED'))
    ) {
      return { ...fallback, ai: { ok: false, reason: 'rate_limited' } };
    }
    return { ...fallback, ai: { ok: false, reason: 'unavailable' } };
  }
  if (generated.usage) options.onUsage?.(generated.usage);

  const out = generated.output;
  if (!out) return { ...fallback, ai: { ok: false, reason: 'refused' } };

  const summaryRaw = normalizeSentence(out.summary, ATTENDANCE_SUMMARY_MAX);
  const highlightsRaw = out.highlights
    .map((h) => normalizeSentence(h, ATTENDANCE_HIGHLIGHT_MAX))
    .filter((h) => h.length > 0)
    .slice(0, ATTENDANCE_HIGHLIGHTS_MAX);

  const combined = `${summaryRaw}\n${highlightsRaw.join('\n')}`;
  const knownDistances = new Set(
    items.flatMap((i) => (typeof i.distanceMeters === 'number' ? [String(i.distanceMeters)] : [])),
  );
  const knownPercents = new Set(ytdOtItems.map((i) => String(i.percentOfCap)));
  const withMeters =
    knownDistances.size === 0
      ? combined
      : combined.replace(/(?<![\p{L}\p{N}.,])(\d+)\s*m(?![\p{L}\p{N}])/giu, (full, digits: string) =>
          knownDistances.has(digits) ? `${digits} meters` : full,
        );
  const combinedForFigures =
    knownPercents.size === 0
      ? withMeters
      : withMeters.replace(/(?<![\p{L}\p{N}.,])(\d+(?:[.,]\d+)?)\s*%/gu, (full, digits: string) =>
          knownPercents.has(digits) ? `${digits} pct` : full,
        );
  if (
    summaryRaw.length === 0 ||
    hasMarkdownNoise(combined) ||
    hasAddress(combined) ||
    containsForbiddenPii(combined, forbidden) ||
    statedFiguresProblem(combinedForFigures, [prompt]) !== null
  ) {
    return { ...fallback, ai: { ok: false, reason: 'refused' } };
  }

  return {
    summary: restoreAttendanceAliases(summaryRaw, realNameByAlias),
    highlights: highlightsRaw.map((h) => restoreAttendanceAliases(h, realNameByAlias)),
    ai: { ok: true, reason: 'ok' },
  };
}
