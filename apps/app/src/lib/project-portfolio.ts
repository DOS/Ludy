// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Cross-Project Portfolio Table CSV export and Multi-Project Roadmap Gantt geometry (Wave 17E, Refs #8341).
import {
  PROJECT_HEALTH_STATUSES,
  type ProjectHealthStatus,
  type ProjectMetaField,
  type ProjectPortfolioItem,
} from '@ludy/kernel-contract';
import { effectiveProjectBudgetBurnFloorInt } from '@ludy/l10n-vn';
import { CSV_UTF8_BOM, sanitizeCsvCell } from './project-csv-export.ts';
import { formatMetaFieldCsvValue } from './project-meta-fields.ts';

export type PortfolioGanttZoom = 'month' | 'quarter';

export const PORTFOLIO_HEALTH_OPTIONS: readonly ProjectHealthStatus[] = PROJECT_HEALTH_STATUSES;
export const MAX_PORTFOLIO_GANTT_MONTHS = 60;

export interface EffectiveProjectSpan {
  startOn: string;
  targetOn: string;
  isDerived: boolean;
}

/**
 * Resolves the effective start/target date span for a portfolio project.
 * Explicit project dates take priority; when either or both are missing, falls back
 * to derived task/milestone bounds so zero-setup SMEs immediately see timeline bars.
 */
export function resolveEffectiveProjectSpan(
  project: Pick<ProjectPortfolioItem, 'startOn' | 'targetOn' | 'derivedStartOn' | 'derivedTargetOn'>,
): EffectiveProjectSpan | null {
  const explicitStart = project.startOn;
  const explicitTarget = project.targetOn;

  if (explicitStart !== null && explicitTarget !== null) {
    return {
      startOn: explicitStart,
      targetOn: explicitTarget >= explicitStart ? explicitTarget : explicitStart,
      isDerived: false,
    };
  }

  if (explicitStart !== null) {
    const derivedEnd =
      project.derivedTargetOn !== null && project.derivedTargetOn >= explicitStart
        ? project.derivedTargetOn
        : explicitStart;
    return {
      startOn: explicitStart,
      targetOn: derivedEnd,
      isDerived: true,
    };
  }

  if (explicitTarget !== null) {
    const derivedStart =
      project.derivedStartOn !== null && project.derivedStartOn <= explicitTarget
        ? project.derivedStartOn
        : explicitTarget;
    return {
      startOn: derivedStart,
      targetOn: explicitTarget,
      isDerived: true,
    };
  }

  if (project.derivedStartOn !== null && project.derivedTargetOn !== null) {
    return {
      startOn: project.derivedStartOn,
      targetOn:
        project.derivedTargetOn >= project.derivedStartOn ? project.derivedTargetOn : project.derivedStartOn,
      isDerived: true,
    };
  }

  const single = project.derivedStartOn ?? project.derivedTargetOn;
  if (single !== null) {
    return {
      startOn: single,
      targetOn: single,
      isDerived: true,
    };
  }

  return null;
}

const MS_PER_DAY = 86_400_000;

export function parseIsoDayUtc(day: string): number {
  const parts = day.split('-').map((p) => Number(p));
  const year = parts[0] ?? 1970;
  const month = (parts[1] ?? 1) - 1;
  const date = parts[2] ?? 1;
  return Date.UTC(year, month, date);
}

export function formatIsoDayUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function addDaysIso(day: string, deltaDays: number): string {
  return formatIsoDayUtc(parseIsoDayUtc(day) + deltaDays * MS_PER_DAY);
}

export function daysBetweenIso(startDay: string, endDay: string): number {
  return Math.round((parseIsoDayUtc(endDay) - parseIsoDayUtc(startDay)) / MS_PER_DAY);
}

export interface PortfolioGanttBucket {
  key: string;
  label: string;
  startDay: string;
  endDay: string;
  leftPct: number;
  widthPct: number;
}

export interface PortfolioGanttWindow {
  windowStart: string;
  windowEnd: string;
  totalDays: number;
  buckets: PortfolioGanttBucket[];
  todayPct: number | null;
}

function monthStartIso(year: number, monthIndex: number): string {
  return formatIsoDayUtc(Date.UTC(year, monthIndex, 1));
}

function monthEndIso(year: number, monthIndex: number): string {
  return formatIsoDayUtc(Date.UTC(year, monthIndex + 1, 0));
}

function formatMonthBucketLabel(year: number, monthIndex: number, locale: 'vi' | 'en'): string {
  if (locale === 'vi') {
    return `Th${monthIndex + 1}/${year}`;
  }
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[monthIndex] ?? 'M'} ${year}`;
}

function formatQuarterBucketLabel(year: number, quarterIndex: number): string {
  return `Q${quarterIndex + 1} ${year}`;
}

export function computePortfolioGanttWindow(
  projects: readonly ProjectPortfolioItem[],
  asOfDate: string,
  zoom: PortfolioGanttZoom,
  locale: 'vi' | 'en',
): PortfolioGanttWindow {
  let minDay = asOfDate;
  let maxDay = asOfDate;

  for (const project of projects) {
    const span = resolveEffectiveProjectSpan(project);
    if (span) {
      if (span.startOn < minDay) minDay = span.startOn;
      if (span.targetOn > maxDay) maxDay = span.targetOn;
    }
    for (const ms of project.milestones) {
      if (ms.dueOn) {
        if (ms.dueOn < minDay) minDay = ms.dueOn;
        if (ms.dueOn > maxDay) maxDay = ms.dueOn;
      }
    }
  }

  const paddedMin = addDaysIso(minDay, zoom === 'quarter' ? -21 : -10);
  const paddedMax = addDaysIso(maxDay, zoom === 'quarter' ? 45 : 21);

  const startDate = new Date(parseIsoDayUtc(paddedMin));
  const endDate = new Date(parseIsoDayUtc(paddedMax));

  let startYear = startDate.getUTCFullYear();
  let startMonth = startDate.getUTCMonth();
  let endYear = endDate.getUTCFullYear();
  let endMonth = endDate.getUTCMonth();

  if (zoom === 'quarter') {
    startMonth = Math.floor(startMonth / 3) * 3;
    endMonth = Math.floor(endMonth / 3) * 3 + 2;
    // Guarantee at least 2 quarters visible.
    const totalMonths = (endYear - startYear) * 12 + (endMonth - startMonth) + 1;
    if (totalMonths < 6) {
      const extra = 6 - totalMonths;
      const extended = new Date(Date.UTC(endYear, endMonth + extra, 1));
      endYear = extended.getUTCFullYear();
      endMonth = Math.floor(extended.getUTCMonth() / 3) * 3 + 2;
    }
  } else {
    // Guarantee at least 3 months visible.
    const totalMonths = (endYear - startYear) * 12 + (endMonth - startMonth) + 1;
    if (totalMonths < 3) {
      const extra = 3 - totalMonths;
      const extended = new Date(Date.UTC(endYear, endMonth + extra, 1));
      endYear = extended.getUTCFullYear();
      endMonth = extended.getUTCMonth();
    }
  }

  // Bound maximum window to 60 months (20 quarters) centered around asOfDate to prevent extreme-date DOM explosion.
  const boundedTotalMonths = (endYear - startYear) * 12 + (endMonth - startMonth) + 1;
  if (boundedTotalMonths > MAX_PORTFOLIO_GANTT_MONTHS) {
    const anchor = new Date(parseIsoDayUtc(asOfDate));
    const clampedStart = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() - 24, 1));
    startYear = clampedStart.getUTCFullYear();
    startMonth =
      zoom === 'quarter' ? Math.floor(clampedStart.getUTCMonth() / 3) * 3 : clampedStart.getUTCMonth();
    const clampedEnd = new Date(Date.UTC(startYear, startMonth + MAX_PORTFOLIO_GANTT_MONTHS - 1, 1));
    endYear = clampedEnd.getUTCFullYear();
    endMonth = clampedEnd.getUTCMonth();
  }

  const windowStart = monthStartIso(startYear, startMonth);
  const windowEnd = monthEndIso(endYear, endMonth);
  const totalDays = Math.max(1, daysBetweenIso(windowStart, windowEnd) + 1);

  const buckets: PortfolioGanttBucket[] = [];
  if (zoom === 'month') {
    let y = startYear;
    let m = startMonth;
    while (y < endYear || (y === endYear && m <= endMonth)) {
      const bStart = monthStartIso(y, m);
      const bEnd = monthEndIso(y, m);
      const offset = daysBetweenIso(windowStart, bStart);
      const spanDays = daysBetweenIso(bStart, bEnd) + 1;
      buckets.push({
        key: `${y}-${String(m + 1).padStart(2, '0')}`,
        label: formatMonthBucketLabel(y, m, locale),
        startDay: bStart,
        endDay: bEnd,
        leftPct: (offset / totalDays) * 100,
        widthPct: (spanDays / totalDays) * 100,
      });
      m += 1;
      if (m >= 12) {
        m = 0;
        y += 1;
      }
    }
  } else {
    let y = startYear;
    let m = startMonth;
    while (y < endYear || (y === endYear && m <= endMonth)) {
      const qIdx = Math.floor(m / 3);
      const bStart = monthStartIso(y, qIdx * 3);
      const bEnd = monthEndIso(y, qIdx * 3 + 2);
      const offset = daysBetweenIso(windowStart, bStart);
      const spanDays = daysBetweenIso(bStart, bEnd) + 1;
      buckets.push({
        key: `${y}-Q${qIdx + 1}`,
        label: formatQuarterBucketLabel(y, qIdx),
        startDay: bStart,
        endDay: bEnd,
        leftPct: (offset / totalDays) * 100,
        widthPct: (spanDays / totalDays) * 100,
      });
      m += 3;
      if (m >= 12) {
        m -= 12;
        y += 1;
      }
    }
  }

  const todayOffset = daysBetweenIso(windowStart, asOfDate);
  const todayPct =
    todayOffset >= 0 && todayOffset <= totalDays
      ? ((todayOffset + 0.5) / totalDays) * 100
      : null;

  return {
    windowStart,
    windowEnd,
    totalDays,
    buckets,
    todayPct,
  };
}

export interface PortfolioGanttBar {
  leftPct: number;
  widthPct: number;
  startOn: string;
  targetOn: string;
  isDerived: boolean;
}

export function computePortfolioGanttBar(
  project: Pick<ProjectPortfolioItem, 'startOn' | 'targetOn' | 'derivedStartOn' | 'derivedTargetOn'>,
  windowStart: string,
  totalDays: number,
): PortfolioGanttBar | null {
  const span = resolveEffectiveProjectSpan(project);
  if (!span || totalDays <= 0) return null;

  const rawStart = daysBetweenIso(windowStart, span.startOn);
  const rawEnd = daysBetweenIso(windowStart, span.targetOn) + 1;
  if (rawEnd <= 0 || rawStart >= totalDays) return null;

  const clampedStart = Math.max(0, Math.min(totalDays, rawStart));
  const clampedEnd = Math.max(clampedStart, Math.min(totalDays, rawEnd));

  const leftPct = (clampedStart / totalDays) * 100;
  const rawWidthPct = ((clampedEnd - clampedStart) / totalDays) * 100;
  const widthPct = Math.min(100 - leftPct, Math.max(1.5, rawWidthPct));

  return {
    leftPct,
    widthPct,
    startOn: span.startOn,
    targetOn: span.targetOn,
    isDerived: span.isDerived,
  };
}

export function computePortfolioMilestonePosition(
  dueOn: string | null,
  windowStart: string,
  totalDays: number,
): number | null {
  if (!dueOn || totalDays <= 0) return null;
  const offset = daysBetweenIso(windowStart, dueOn);
  if (offset < 0 || offset > totalDays) return null;
  return Math.max(0.5, Math.min(99.5, ((offset + 0.5) / totalDays) * 100));
}

export interface PortfolioCsvLabels {
  headers: {
    project: string;
    status: string;
    visibility: string;
    health: string;
    startOn: string;
    targetOn: string;
    scheduleSource: string;
    progress: string;
    tasks: string;
    overdue: string;
    budgetBurn: string;
    actualCost?: string | undefined;
    grossMargin?: string | undefined;
    owner: string;
  };
  statusLabels: Readonly<Record<string, string>>;
  visibilityLabels: Readonly<Record<string, string>>;
  healthLabels: Readonly<Record<string, string>>;
  scheduleSourceExplicit: string;
  scheduleSourceDerived: string;
  scheduleSourceUnset: string;
  unassignedOwner: string;
}

export function buildPortfolioCsv(
  projects: readonly ProjectPortfolioItem[],
  labels: PortfolioCsvLabels,
  metaFields: readonly ProjectMetaField[] = [],
): string {
  const activeMetaFields = metaFields.filter((f) => f.archivedAt === null);
  const includeCostColumns = labels.headers.actualCost !== undefined || labels.headers.grossMargin !== undefined;
  const headerCells = [
    labels.headers.project,
    labels.headers.status,
    labels.headers.visibility,
    labels.headers.health,
    labels.headers.startOn,
    labels.headers.targetOn,
    labels.headers.scheduleSource,
    labels.headers.progress,
    labels.headers.tasks,
    labels.headers.overdue,
    labels.headers.budgetBurn,
    ...(labels.headers.actualCost !== undefined ? [labels.headers.actualCost] : []),
    ...(labels.headers.grossMargin !== undefined ? [labels.headers.grossMargin] : []),
    labels.headers.owner,
    ...activeMetaFields.map((f) => f.label),
  ];

  const lines: string[] = [headerCells.map(sanitizeCsvCell).join(',')];

  for (const project of projects) {
    const span = resolveEffectiveProjectSpan(project);
    const scheduleSource =
      span === null
        ? labels.scheduleSourceUnset
        : span.isDerived
          ? labels.scheduleSourceDerived
          : labels.scheduleSourceExplicit;

    const healthKey = project.healthStatus ?? 'unset';
    const burnFloor =
      project.budgetSummary?.hasBudget
        ? effectiveProjectBudgetBurnFloorInt(project.budgetSummary)
        : null;
    const budgetBurnText = burnFloor !== null ? `${burnFloor}%` : '';
    const margin = project.canManage ? project.marginSummary : undefined;
    const actualCostCsv = margin?.hasCostData ? `${margin.totalActualCostAmount} ${margin.currency}` : '';
    const grossMarginCsv = margin?.hasCostData && margin.grossMarginPct != null ? `${margin.grossMarginPct}%` : '';
    const metaValueByFieldId = new Map((project.metaFieldValues ?? []).map((v) => [v.fieldId, v]));

    const rowCells = [
      project.name,
      labels.statusLabels[project.status] ?? project.status,
      labels.visibilityLabels[project.visibility] ?? project.visibility,
      labels.healthLabels[healthKey] ?? healthKey,
      span?.startOn ?? '',
      span?.targetOn ?? '',
      scheduleSource,
      `${project.completionPct}%`,
      `${project.completedTasks}/${project.totalTasks}`,
      String(project.overdueTasks),
      budgetBurnText,
      ...(includeCostColumns && labels.headers.actualCost !== undefined ? [actualCostCsv] : []),
      ...(includeCostColumns && labels.headers.grossMargin !== undefined ? [grossMarginCsv] : []),
      project.ownerName ?? labels.unassignedOwner,
      ...activeMetaFields.map((field) => formatMetaFieldCsvValue(field, metaValueByFieldId.get(field.id))),
    ];

    lines.push(rowCells.map(sanitizeCsvCell).join(','));
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function downloadPortfolioCsv(csvContent: string, asOfDate: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `ludy-portfolio-${asOfDate}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
