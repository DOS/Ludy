// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Sprint Delivery Analytics CSV export (formula-safe + UTF-8 BOM),
// chart SVG coordinates, and human-confirmed Project Note draft seeding (#6487, ADR-0065 section D2).
import {
  NOTE_TITLE_MAX,
  PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX,
  type ProjectCycleBurndownPoint,
  type ProjectDeliveryAnalytics,
  type ProjectDeliveryInsightsResult,
} from '@ludy/kernel-contract';

const CSV_LEADING_WS_OR_BOM = /[\s\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/;

function isCsvFormulaTrigger(s: string): boolean {
  if (s.length === 0) return false;
  if (s.charCodeAt(0) <= 0x1f) return true;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch.charCodeAt(0) <= 0x20 || CSV_LEADING_WS_OR_BOM.test(ch)) continue;
    return ch === '=' || ch === '+' || ch === '-' || ch === '@';
  }
  return false;
}

/**
 * Neutralizes spreadsheet formula injection tokens (=, +, -, @, tab, CR, vertical tab, form feed,
 * and leading ASCII/Unicode whitespace or control characters before them) with a leading single quote
 * before RFC-4180 quoting.
 */
export function csvFormulaSafeCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (isCsvFormulaTrigger(s)) {
    s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildAsciiSlug(value: string): string {
  const normalized = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return normalized || 'project';
}

export function buildDeliveryAnalyticsCsvFilename(projectName: string, dateIso: string): string {
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(dateIso) ? dateIso : new Date().toISOString().slice(0, 10);
  return `ludy-delivery-analytics-${buildAsciiSlug(projectName)}-${datePart}.csv`;
}

export function serializeDeliveryAnalyticsCsv(
  analytics: ProjectDeliveryAnalytics,
  locale: 'vi' | 'en' = 'vi',
): string {
  const unassignedLabel = locale === 'vi' ? 'Chưa gán cột mốc' : 'No milestone';
  const rows: Array<Array<string | number | null>> = [
    ['section', 'item', 'committed_or_total', 'completed_or_open', 'ratio_pct_or_hours', 'detail'],
    [
      'summary',
      analytics.projectName,
      analytics.velocity.length,
      analytics.leadTime.completedCount,
      analytics.predictability.averagePredictabilityPct,
      `overdue=${analytics.distribution.overdueCount};blocked=${analytics.distribution.blockedCount};stalled_pr=${analytics.distribution.stalledPrCount};hidden=${analytics.hiddenByEntityCount}`,
    ],
    [
      'lead_time',
      'completed_tasks',
      analytics.leadTime.completedCount,
      '',
      analytics.leadTime.medianHours ?? '',
      `p75_hours=${analytics.leadTime.p75Hours ?? ''}`,
    ],
  ];

  if (analytics.selectedCycle) {
    rows.push([
      'scope_creep',
      `#${analytics.selectedCycle.number} ${analytics.selectedCycle.name} committed`,
      analytics.scopeCreep.committedTasks,
      analytics.scopeCreep.committedPoints,
      '',
      'committed_at_sprint_start',
    ]);
    rows.push([
      'scope_creep',
      `#${analytics.selectedCycle.number} ${analytics.selectedCycle.name} added_mid_sprint`,
      analytics.scopeCreep.addedMidSprintTasks,
      analytics.scopeCreep.addedMidSprintPoints,
      '',
      'added_after_sprint_start',
    ]);
    rows.push([
      'scope_creep',
      `#${analytics.selectedCycle.number} ${analytics.selectedCycle.name} removed`,
      analytics.scopeCreep.removedTasks,
      analytics.scopeCreep.removedPoints,
      '',
      'removed_before_close',
    ]);
    rows.push([
      'scope_creep',
      `#${analytics.selectedCycle.number} ${analytics.selectedCycle.name} carried_over`,
      analytics.scopeCreep.carriedOverTasks,
      analytics.scopeCreep.carriedOverPoints,
      '',
      'carried_over_at_close',
    ]);
  }

  for (const point of analytics.burndown) {
    rows.push([
      'burndown',
      point.date,
      point.idealRemainingTasks,
      point.remainingTasks ?? '',
      point.idealRemainingPoints,
      point.remainingPoints === null ? '' : `actual_points=${point.remainingPoints}`,
    ]);
  }

  for (const c of analytics.predictability.cycles) {
    rows.push([
      'predictability',
      `#${c.number} ${c.name}`,
      c.committedPoints,
      c.completedPoints,
      c.ratioPct,
      `tasks=${c.completedTasks}/${c.committedTasks}`,
    ]);
  }

  for (const p of analytics.distribution.byPriority) {
    rows.push(['priority', p.priority, p.totalCount, p.openCount, p.doneCount, `points=${p.totalPoints}`]);
  }

  for (const it of analytics.distribution.byIssueType) {
    rows.push(['issue_type', it.issueType, it.totalCount, it.openCount, it.doneCount, `points=${it.totalPoints}`]);
  }

  for (const m of analytics.distribution.byMilestone) {
    rows.push([
      'milestone',
      m.milestoneId === null ? unassignedLabel : m.name,
      m.totalCount,
      m.openCount,
      m.doneCount,
      `points=${m.totalPoints}${m.targetOn ? `;target=${m.targetOn}` : ''}`,
    ]);
  }

  const csvBody = rows.map((row) => row.map((cell) => csvFormulaSafeCell(cell)).join(',')).join('\r\n');
  return `\uFEFF${csvBody}\r\n`;
}

export function triggerDeliveryCsvDownload(filename: string, csvContent: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface AnalyticsSvgCoord {
  x: number;
  y: number;
}

export function buildAnalyticsBurndownCoords(
  burndown: readonly ProjectCycleBurndownPoint[],
  usePoints: boolean,
  series: 'ideal' | 'actual',
  width: number,
  height: number,
): AnalyticsSvgCoord[] {
  if (burndown.length === 0) return [];
  const padX = 8;
  const padY = 8;
  const innerW = Math.max(1, width - padX * 2);
  const innerH = Math.max(1, height - padY * 2);
  const maxVal = Math.max(
    1,
    ...burndown.flatMap((p) => {
      const ideal = usePoints ? p.idealRemainingPoints : p.idealRemainingTasks;
      const actual = usePoints ? (p.remainingPoints ?? 0) : (p.remainingTasks ?? 0);
      return [ideal, actual];
    }),
  );

  const coords: AnalyticsSvgCoord[] = [];
  const stepX = burndown.length > 1 ? innerW / (burndown.length - 1) : 0;
  for (let i = 0; i < burndown.length; i += 1) {
    const point = burndown[i];
    if (!point) continue;
    const rawVal =
      series === 'ideal'
        ? usePoints
          ? point.idealRemainingPoints
          : point.idealRemainingTasks
        : usePoints
          ? point.remainingPoints
          : point.remainingTasks;
    if (rawVal === null) continue;
    const x = Number((padX + (burndown.length > 1 ? i * stepX : innerW / 2)).toFixed(1));
    const y = Number((padY + innerH - (rawVal / maxVal) * innerH).toFixed(1));
    coords.push({ x, y });
  }
  return coords;
}

export function buildAnalyticsNoteDraftSeed(
  insights: ProjectDeliveryInsightsResult,
  analytics: ProjectDeliveryAnalytics,
  aiPrefix: string,
): { title: string; body: string } {
  const rawTitle = (insights.suggestedNoteTitle ?? analytics.projectName).trim();
  const title = (rawTitle.startsWith(aiPrefix) ? rawTitle : `${aiPrefix} ${rawTitle}`).slice(0, NOTE_TITLE_MAX).trim();
  const parts: string[] = [];
  if (insights.suggestedNoteBody) {
    parts.push(insights.suggestedNoteBody.trim());
  } else {
    if (insights.summary) parts.push(insights.summary.trim());
    if (insights.retroSummary) parts.push(insights.retroSummary.trim());
  }
  const body = parts.join('\n\n').slice(0, PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX).trim();
  return { title, body };
}
