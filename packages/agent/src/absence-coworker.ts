// SPDX-License-Identifier: AGPL-3.0-only
// Team absence coverage coworker ("Ly", COWORKER_BY_MODULE['hr'] === 'finance') for HR Stage 7B (#5379).
//
// Deterministic logic computes department headcount, approved absences, pending requests,
// and teammate overlap counts. The model sees ONLY randomized pseudonymized aliases ("E1..En", "D1..Dk"),
// dates, and department totals. Employee names, department names, IDs, and free-text reasons never
// enter the prompt (verified with PayrollPromptLeakError). Any refusal, budget exhaustion, rate limit,
// or error falls back cleanly to deterministic output, and humans always make all approval decisions.
import { randomInt } from 'node:crypto';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError, promptLeaks, restoreAliases } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { hasAddress } from './reminder.ts';

export const ABSENCE_COVERAGE_SUMMARY_MAX = 360;
export const ABSENCE_COVERAGE_HIGHLIGHT_MAX = 200;
export const ABSENCE_COVERAGE_HIGHLIGHTS_MAX = 6;
export const ABSENCE_COVERAGE_ALIASES_MAX = 80;

export type HrAbsenceCoverageAiReason = 'ok' | 'off' | 'budget' | 'rate_limited' | 'unavailable' | 'refused';

export interface HrAbsenceCoverageDepartmentInput {
  departmentId: string | null;
  departmentName: string | null;
  activeHeadcount: number;
  absentCount: number;
  pendingCount: number;
}

export interface HrAbsenceCoverageEntryInput {
  requestId: string;
  source: 'leave' | 'trip';
  status: 'approved' | 'pending_l1' | 'pending_final';
  employeeId: string;
  employeeName: string;
  departmentId: string | null;
  departmentName: string | null;
  startOn: string;
  endOn: string;
}

export interface HrAbsenceCarryoverEntryInput {
  employeeId: string;
  employeeName: string;
  departmentId: string | null;
  departmentName: string | null;
  carriedDays: string;
  remainingCarriedDays: string;
  payoutDays: string;
  expiresOn: string;
  status: 'preview' | 'committed' | 'expired' | 'settled';
}

export interface HrAbsenceCarryoverSummaryInput {
  toYear: number;
  totalEntries: number;
  committedEntries: number;
  expiringSoonEntries: number;
  totalCarriedDays: string;
  totalRemainingCarriedDays: string;
  totalPayoutDays: string;
  totalPayoutAmount: string;
  entries: readonly HrAbsenceCarryoverEntryInput[];
}

export interface AbsenceCoverageSummaryInput {
  startOn: string;
  endOn: string;
  language: 'vi' | 'en';
  departments: readonly HrAbsenceCoverageDepartmentInput[];
  absences: readonly HrAbsenceCoverageEntryInput[];
  carryoverSummary?: HrAbsenceCarryoverSummaryInput;
}

export interface AbsenceCoverageSummaryResult {
  summary: string;
  highlights: string[];
  tainted: true;
  ai: {
    ok: boolean;
    reason: HrAbsenceCoverageAiReason;
  };
}

const zAbsenceCoverageAiOut = z.object({
  summary: z
    .string()
    .describe(`1 to 2 short plain-text sentences summarizing team absence coverage risks (<= ${ABSENCE_COVERAGE_SUMMARY_MAX} chars, no markdown, no invented numbers)`),
  highlights: z
    .array(z.string())
    .max(ABSENCE_COVERAGE_HIGHLIGHTS_MAX)
    .describe(`0 to ${ABSENCE_COVERAGE_HIGHLIGHTS_MAX} brief notes referencing D1..Dk and E1..En aliases only`),
});
export type AbsenceCoverageAiOutput = z.infer<typeof zAbsenceCoverageAiOut>;

export type AbsenceCoverageGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: AbsenceCoverageAiOutput | null; usage?: AiUsage }>;

export interface SummarizeAbsenceCoverageOptions {
  generate?: AbsenceCoverageGenerator | null;
  aiDisabledReason?: Exclude<HrAbsenceCoverageAiReason, 'ok' | 'refused'>;
  onUsage?: (usage: AiUsage) => void;
}

function normalizeSentence(s: string, maxLen: number): string {
  const cleaned = s.replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function departmentLabel(name: string | null, lang: 'vi' | 'en'): string {
  return name && name.trim() !== '' ? name : lang === 'vi' ? 'Chưa phân phòng ban' : 'Unassigned';
}

function countOverlappingApproved(
  entries: readonly HrAbsenceCoverageEntryInput[],
  departmentId: string | null,
): number {
  const deptEntries = entries.filter((e) => e.departmentId === departmentId);
  const approved = deptEntries.filter((e) => e.status === 'approved');
  const pending = deptEntries.filter((e) => e.status !== 'approved');
  let overlaps = 0;
  for (const p of pending) {
    if (approved.some((a) => a.employeeId !== p.employeeId && a.startOn <= p.endOn && a.endOn >= p.startOn)) {
      overlaps += 1;
    }
  }
  return overlaps;
}

function deterministicCarryoverLine(co: HrAbsenceCarryoverSummaryInput, lang: 'vi' | 'en'): string {
  const formattedVnd = co.totalPayoutAmount.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return lang === 'vi'
    ? `Chuyển phép năm ${co.toYear}: còn ${co.totalRemainingCarriedDays}/${co.totalCarriedDays} ngày tồn (${co.expiringSoonEntries} hồ sơ sắp hết hạn Q1); dự kiến thanh toán ${co.totalPayoutDays} ngày (${formattedVnd} VND).`
    : `Carry-over ${co.toYear}: ${co.totalRemainingCarriedDays}/${co.totalCarriedDays} carried day(s) remaining (${co.expiringSoonEntries} expiring soon in Q1); payout liability ${co.totalPayoutDays} day(s) (${formattedVnd} VND).`;
}

function deterministicAbsenceFallback(input: AbsenceCoverageSummaryInput): {
  summary: string;
  highlights: string[];
} {
  const co = input.carryoverSummary && input.carryoverSummary.totalEntries > 0 ? input.carryoverSummary : undefined;
  const coLine = co ? deterministicCarryoverLine(co, input.language) : null;

  if (input.absences.length === 0) {
    const baseSummary =
      input.language === 'vi'
        ? `Từ ${input.startOn} đến ${input.endOn} chưa có lịch nghỉ phép hoặc công tác nào.`
        : `No approved or pending leave or business trips between ${input.startOn} and ${input.endOn}.`;
    return {
      summary: normalizeSentence(coLine ? `${baseSummary} ${coLine}` : baseSummary, ABSENCE_COVERAGE_SUMMARY_MAX),
      highlights: coLine ? [normalizeSentence(coLine, ABSENCE_COVERAGE_HIGHLIGHT_MAX)] : [],
    };
  }

  const approvedTotal = input.absences.filter((a) => a.status === 'approved').length;
  const pendingTotal = input.absences.length - approvedTotal;
  const rankedDepts = [...input.departments]
    .filter((d) => d.absentCount > 0 || d.pendingCount > 0)
    .sort((a, b) => {
      const ratioA = a.activeHeadcount > 0 ? (a.absentCount + a.pendingCount) / a.activeHeadcount : a.absentCount + a.pendingCount;
      const ratioB = b.activeHeadcount > 0 ? (b.absentCount + b.pendingCount) / b.activeHeadcount : b.absentCount + b.pendingCount;
      return ratioB - ratioA || b.absentCount + b.pendingCount - (a.absentCount + a.pendingCount);
    });

  const topDept = rankedDepts[0];
  const topDeptText = topDept
    ? input.language === 'vi'
      ? ` Bộ phận cần chú ý: ${departmentLabel(topDept.departmentName, 'vi')} (${topDept.absentCount} đã duyệt, ${topDept.pendingCount} chờ duyệt trên ${topDept.activeHeadcount} nhân sự).`
      : ` Highest impact: ${departmentLabel(topDept.departmentName, 'en')} (${topDept.absentCount} approved, ${topDept.pendingCount} pending of ${topDept.activeHeadcount} active).`
    : '';

  const summary =
    input.language === 'vi'
      ? `Giai đoạn ${input.startOn} đến ${input.endOn} có ${approvedTotal} lịch vắng mặt đã duyệt và ${pendingTotal} đơn chờ duyệt.${topDeptText}`
      : `From ${input.startOn} to ${input.endOn}: ${approvedTotal} approved absence(s) and ${pendingTotal} pending request(s).${topDeptText}`;

  const highlights: string[] = [];
  for (const d of rankedDepts.slice(0, coLine ? ABSENCE_COVERAGE_HIGHLIGHTS_MAX - 1 : ABSENCE_COVERAGE_HIGHLIGHTS_MAX)) {
    const label = departmentLabel(d.departmentName, input.language);
    const overlaps = countOverlappingApproved(input.absences, d.departmentId);
    const line =
      input.language === 'vi'
        ? `${label}: ${d.absentCount} đã duyệt, ${d.pendingCount} chờ duyệt / ${d.activeHeadcount} nhân sự${overlaps > 0 ? ` (${overlaps} đơn trùng lịch đồng nghiệp)` : ''}.`
        : `${label}: ${d.absentCount} approved, ${d.pendingCount} pending / ${d.activeHeadcount} active${overlaps > 0 ? ` (${overlaps} overlapping teammate absence)` : ''}.`;
    highlights.push(normalizeSentence(line, ABSENCE_COVERAGE_HIGHLIGHT_MAX));
  }
  if (coLine) {
    highlights.push(normalizeSentence(coLine, ABSENCE_COVERAGE_HIGHLIGHT_MAX));
  }

  return {
    summary: normalizeSentence(summary, ABSENCE_COVERAGE_SUMMARY_MAX),
    highlights,
  };
}

function shufflePairs<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

function buildAbsenceAliases(input: AbsenceCoverageSummaryInput): {
  empAliasById: Map<string, string>;
  deptAliasById: Map<string, string>;
  realNameByEmpAlias: Map<string, string>;
  realNameByDeptAlias: Map<string, string>;
  forbidden: string[];
} {
  const uniqueEmps = new Map<string, string>();
  const uniqueDepts = new Map<string, string>();
  const forbiddenSet = new Set<string>();

  for (const d of input.departments) {
    const key = d.departmentId ?? '__unassigned__';
    const label = departmentLabel(d.departmentName, input.language);
    if (!uniqueDepts.has(key)) uniqueDepts.set(key, label);
    if (d.departmentId) forbiddenSet.add(d.departmentId);
    if (d.departmentName && d.departmentName.trim().length >= 3) {
      forbiddenSet.add(d.departmentName.trim());
    }
  }

  for (const a of input.absences) {
    if (!uniqueEmps.has(a.employeeId)) uniqueEmps.set(a.employeeId, a.employeeName);
    const deptKey = a.departmentId ?? '__unassigned__';
    if (!uniqueDepts.has(deptKey)) uniqueDepts.set(deptKey, departmentLabel(a.departmentName, input.language));
    forbiddenSet.add(a.employeeId);
    forbiddenSet.add(a.requestId);
    if (a.departmentId) forbiddenSet.add(a.departmentId);
    const trimmedName = a.employeeName.trim();
    if (trimmedName.length >= 2) forbiddenSet.add(trimmedName);
    if (a.departmentName && a.departmentName.trim().length >= 3) {
      forbiddenSet.add(a.departmentName.trim());
    }
  }

  for (const c of input.carryoverSummary?.entries ?? []) {
    if (!uniqueEmps.has(c.employeeId)) uniqueEmps.set(c.employeeId, c.employeeName);
    const deptKey = c.departmentId ?? '__unassigned__';
    if (!uniqueDepts.has(deptKey)) uniqueDepts.set(deptKey, departmentLabel(c.departmentName, input.language));
    forbiddenSet.add(c.employeeId);
    if (c.departmentId) forbiddenSet.add(c.departmentId);
    const trimmedName = c.employeeName.trim();
    if (trimmedName.length >= 2) forbiddenSet.add(trimmedName);
    if (c.departmentName && c.departmentName.trim().length >= 3) {
      forbiddenSet.add(c.departmentName.trim());
    }
  }

  const empAliasById = new Map<string, string>();
  const realNameByEmpAlias = new Map<string, string>();
  shufflePairs([...uniqueEmps.entries()].slice(0, ABSENCE_COVERAGE_ALIASES_MAX)).forEach(([id, name], idx) => {
    const alias = `E${idx + 1}`;
    empAliasById.set(id, alias);
    realNameByEmpAlias.set(alias, name);
  });

  const deptAliasById = new Map<string, string>();
  const realNameByDeptAlias = new Map<string, string>();
  shufflePairs([...uniqueDepts.entries()].slice(0, ABSENCE_COVERAGE_ALIASES_MAX)).forEach(([id, name], idx) => {
    const alias = `D${idx + 1}`;
    deptAliasById.set(id, alias);
    realNameByDeptAlias.set(alias, name);
  });

  return {
    empAliasById,
    deptAliasById,
    realNameByEmpAlias,
    realNameByDeptAlias,
    forbidden: [...forbiddenSet],
  };
}

const EMP_ALIAS_TOKEN = /(?<![\p{L}\p{N}])E\d+(?![\p{L}\p{N}])/giu;
const DEPT_ALIAS_TOKEN = /(?<![\p{L}\p{N}])D\d+(?![\p{L}\p{N}])/giu;

const stripAllAliases = (value: string): string =>
  value.normalize('NFKC').replace(EMP_ALIAS_TOKEN, ' ').replace(DEPT_ALIAS_TOKEN, ' ');

function hasUnissuedAbsenceAlias(
  text: string,
  issuedEmps: ReadonlyMap<string, string>,
  issuedDepts: ReadonlyMap<string, string>,
): boolean {
  const norm = text.normalize('NFKC');
  for (const match of norm.matchAll(EMP_ALIAS_TOKEN)) {
    if (!issuedEmps.has(match[0].toUpperCase())) return true;
  }
  for (const match of norm.matchAll(DEPT_ALIAS_TOKEN)) {
    if (!issuedDepts.has(match[0].toUpperCase())) return true;
  }
  return false;
}

function restoreAllAliases(
  text: string,
  empNames: ReadonlyMap<string, string>,
  deptNames: ReadonlyMap<string, string>,
): string {
  const withEmps = restoreAliases(text, empNames);
  return withEmps.replace(DEPT_ALIAS_TOKEN, (alias) => deptNames.get(alias.toUpperCase()) ?? alias);
}

const FORBIDDEN_ACTION_RE =
  /(?:^|[^\p{L}\p{N}])(?:đã\s+(?:duyệt|từ\s+chối|chấp\s+thuận|hủy|cập\s+nhật|xử\s+lý)|tự\s+động\s+(?:duyệt|từ\s+chối|hủy)|already\s+(?:approved|rejected|cancelled|decided)|auto[\s-]*(?:approved|rejected|cancelled)|have\s+(?:approved|rejected|cancelled))(?=$|[^\p{L}\p{N}])/iu;

function hasForbiddenActionClaim(text: string): boolean {
  const scrubbed = text
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(
      /(?:\d+\s+(?:người(?:\s+vắng)?|nhân\s+sự|nhân\s+viên|trường\s+hợp)\s+đã\s+duyệt|(?:nghỉ\s+phép|công\s+tác|lịch\s+vắng|lịch|đơn)\s+đã\s+duyệt)/giu,
      ' ',
    )
    .replace(/approved\s+(?:leave|trip|absence|request|people|person|staff)s?/giu, ' ');
  return FORBIDDEN_ACTION_RE.test(scrubbed);
}

function absenceCoverageInstructions(lang: 'vi' | 'en'): string {
  return lang === 'vi'
    ? 'Bạn là Ly, cộng sự nhân sự trong Ludy. Tóm tắt ngắn gọn rủi ro thiếu hụt nhân sự theo phòng ban dựa trên bí danh phòng ban (D1, D2...), bí danh nhân sự (E1, E2...), ngày nghỉ/công tác và quân số. Không bịa số liệu, không tự động duyệt hay từ chối đơn, chỉ trả lời văn bản thuần tiếng Việt.'
    : 'You are Ly, the HR coworker in Ludy. Concisely summarize department staffing coverage risks using only the provided department aliases (D1, D2...), employee aliases (E1, E2...), dates, and headcounts. Never invent numbers, never claim to approve or reject requests, plain text only.';
}

/** Creates the metered OpenAI-compatible generator for team absence coverage (`hr.absence_coverage_summary`). */
export function createAbsenceCoverageSummaryGenerator(config: AiConfig): AbsenceCoverageGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.absence_coverage_summary', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zAbsenceCoverageAiOut }),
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
 * Summarizes department staffing coverage risks across approved and pending leave/trip requests.
 * Prompts contain strictly pseudonymized E1..En / D1..Dk aliases + dates + counts (zero PII).
 */
export async function summarizeAbsenceCoverage(
  input: AbsenceCoverageSummaryInput,
  options: SummarizeAbsenceCoverageOptions = {},
): Promise<AbsenceCoverageSummaryResult> {
  const fallback = deterministicAbsenceFallback(input);
  const hasCarryover = (input.carryoverSummary?.totalEntries ?? 0) > 0;
  if (input.absences.length === 0 && !hasCarryover) {
    return { ...fallback, tainted: true, ai: { ok: false, reason: options.aiDisabledReason ?? 'off' } };
  }
  if (options.aiDisabledReason) {
    return { ...fallback, tainted: true, ai: { ok: false, reason: options.aiDisabledReason } };
  }
  if (!options.generate) {
    return { ...fallback, tainted: true, ai: { ok: false, reason: 'off' } };
  }

  const { empAliasById, deptAliasById, realNameByEmpAlias, realNameByDeptAlias, forbidden } = buildAbsenceAliases(input);

  const promptDepts = input.departments
    .filter((d) => deptAliasById.has(d.departmentId ?? '__unassigned__'))
    .map((d) => {
      const key = d.departmentId ?? '__unassigned__';
      return {
        deptAlias: deptAliasById.get(key)!,
        activeHeadcount: d.activeHeadcount,
        absentCount: d.absentCount,
        pendingCount: d.pendingCount,
        remainingHeadcount: Math.max(0, d.activeHeadcount - d.absentCount),
      };
    });

  const promptAbsences = input.absences
    .filter((a) => empAliasById.has(a.employeeId))
    .slice(0, ABSENCE_COVERAGE_ALIASES_MAX)
    .map((a) => ({
      alias: empAliasById.get(a.employeeId)!,
      deptAlias: deptAliasById.get(a.departmentId ?? '__unassigned__') ?? 'D1',
      source: a.source,
      status: a.status,
      startOn: a.startOn,
      endOn: a.endOn,
    }));

  const promptCarryover =
    input.carryoverSummary && input.carryoverSummary.totalEntries > 0
      ? {
          toYear: input.carryoverSummary.toYear,
          totalEntries: input.carryoverSummary.totalEntries,
          committedEntries: input.carryoverSummary.committedEntries,
          expiringSoonEntries: input.carryoverSummary.expiringSoonEntries,
          totalCarriedDays: input.carryoverSummary.totalCarriedDays,
          totalRemainingCarriedDays: input.carryoverSummary.totalRemainingCarriedDays,
          totalPayoutDays: input.carryoverSummary.totalPayoutDays,
          entries: input.carryoverSummary.entries
            .filter((e) => empAliasById.has(e.employeeId))
            .slice(0, ABSENCE_COVERAGE_ALIASES_MAX)
            .map((e) => ({
              alias: empAliasById.get(e.employeeId)!,
              deptAlias: deptAliasById.get(e.departmentId ?? '__unassigned__') ?? 'D1',
              carriedDays: e.carriedDays,
              remainingCarriedDays: e.remainingCarriedDays,
              payoutDays: e.payoutDays,
              expiresOn: e.expiresOn,
              status: e.status,
            })),
        }
      : undefined;

  const prompt = JSON.stringify({
    startOn: input.startOn,
    endOn: input.endOn,
    departments: promptDepts,
    absences: promptAbsences,
    ...(promptCarryover ? { carryoverSummary: promptCarryover } : {}),
  });

  if (promptLeaks(prompt, forbidden).length > 0) {
    throw new PayrollPromptLeakError();
  }

  let generated: { output: AbsenceCoverageAiOutput | null; usage?: AiUsage };
  try {
    generated = await options.generate({ system: absenceCoverageInstructions(input.language), prompt });
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) throw error;
    if (error instanceof AiBudgetExhaustedError) {
      return { ...fallback, tainted: true, ai: { ok: false, reason: 'budget' } };
    }
    if (
      classifyAiError(error).kind === 'rate_limit' ||
      (typeof error === 'object' &&
        error !== null &&
        ((error as { status?: unknown }).status === 429 ||
          (error as { statusCode?: unknown }).statusCode === 429 ||
          (error as { code?: unknown }).code === 'RATE_LIMITED'))
    ) {
      return { ...fallback, tainted: true, ai: { ok: false, reason: 'rate_limited' } };
    }
    return { ...fallback, tainted: true, ai: { ok: false, reason: 'unavailable' } };
  }
  if (generated.usage) options.onUsage?.(generated.usage);

  const out = generated.output;
  if (!out) return { ...fallback, tainted: true, ai: { ok: false, reason: 'refused' } };

  const summaryRaw = normalizeSentence(out.summary, ABSENCE_COVERAGE_SUMMARY_MAX);
  const highlightsRaw = out.highlights
    .map((h) => normalizeSentence(h, ABSENCE_COVERAGE_HIGHLIGHT_MAX))
    .filter((h) => h.length > 0)
    .slice(0, ABSENCE_COVERAGE_HIGHLIGHTS_MAX);

  const combined = `${summaryRaw}\n${highlightsRaw.join('\n')}`;
  if (
    summaryRaw.length === 0 ||
    hasMarkdownNoise(combined) ||
    hasAddress(combined) ||
    hasForbiddenActionClaim(combined) ||
    hasUnissuedAbsenceAlias(combined, realNameByEmpAlias, realNameByDeptAlias) ||
    promptLeaks(combined, forbidden).length > 0 ||
    statedFiguresProblem(stripAllAliases(combined), [stripAllAliases(prompt)]) !== null
  ) {
    return { ...fallback, tainted: true, ai: { ok: false, reason: 'refused' } };
  }

  return {
    summary: restoreAllAliases(summaryRaw, realNameByEmpAlias, realNameByDeptAlias),
    highlights: highlightsRaw.map((h) => restoreAllAliases(h, realNameByEmpAlias, realNameByDeptAlias)),
    tainted: true,
    ai: { ok: true, reason: 'ok' },
  };
}
