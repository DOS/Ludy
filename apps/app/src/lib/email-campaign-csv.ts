// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe RFC-4180 CSV export and ranked per-URL link click aggregation for Email campaigns (#11818).
// Contains zero recipient PII and zero React imports so it is deterministically unit tested.
import type { EmailCampaign, EmailCampaignDetail, EmailCampaignLinkAnalytics } from '@ludy/kernel-contract';

const FORMULA_LEADING = /^[=+\-@\t\r\n]/;
const FORMULA_AFTER_SPACE = /^\s+[=+\-@]/;

/**
 * Escapes a single CSV cell per RFC 4180 and neutralizes spreadsheet formula injection triggers
 * (=, +, -, @, \t, \r, \n, including leading whitespace before a formula prefix).
 */
export function escapeEmailCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value;
  const safe = FORMULA_LEADING.test(raw) || FORMULA_AFTER_SPACE.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export interface RankedCampaignLinkRow {
  readonly rank: number;
  readonly url: string;
  readonly totalClicks: number;
  readonly clickShare: number;
  readonly lastClickedAt: string | null;
}

/**
 * Aggregates campaign link rows by destination URL across revisions, ranks descending by totalClicks
 * (tie-breaking lexicographically by URL), and calculates clickShare against totalClicks.
 */
export function aggregateRankedCampaignLinks(
  links: readonly EmailCampaignLinkAnalytics[],
  campaignTotalClicks: number,
): RankedCampaignLinkRow[] {
  const byUrl = new Map<string, { totalClicks: number; lastClickedAt: string | null }>();
  let summed = 0;
  for (const link of links) {
    const url = link.targetUrl.trim();
    if (!url) continue;
    const clicks = Number.isFinite(link.clickCount) && link.clickCount > 0 ? Math.trunc(link.clickCount) : 0;
    summed += clicks;
    const prev = byUrl.get(url);
    if (!prev) {
      byUrl.set(url, { totalClicks: clicks, lastClickedAt: link.lastClickedAt });
      continue;
    }
    prev.totalClicks += clicks;
    if (link.lastClickedAt && (!prev.lastClickedAt || link.lastClickedAt > prev.lastClickedAt)) {
      prev.lastClickedAt = link.lastClickedAt;
    }
  }
  const denom = Math.max(
    Number.isFinite(campaignTotalClicks) && campaignTotalClicks > 0 ? Math.trunc(campaignTotalClicks) : 0,
    summed,
  );
  const sorted = [...byUrl.entries()].sort((a, b) => {
    if (b[1].totalClicks !== a[1].totalClicks) return b[1].totalClicks - a[1].totalClicks;
    return a[0].localeCompare(b[0]);
  });
  return sorted.map(([url, entry], idx) => ({
    rank: idx + 1,
    url,
    totalClicks: entry.totalClicks,
    clickShare: denom > 0 ? Math.round(Math.min(1, Math.max(0, entry.totalClicks / denom)) * 10_000) / 10_000 : 0,
    lastClickedAt: entry.lastClickedAt,
  }));
}

export interface CampaignMetricsCsvLabels {
  sectionCol: string;
  metricCol: string;
  valueCol: string;
  detailCol: string;
  timestampCol: string;
  summarySection: string;
  linksSection: string;
  campaignName: string;
  campaignId: string;
  status: string;
  sentAt: string;
  sent: string;
  delivered: string;
  bounced: string;
  hardBounced: string;
  softBounced: string;
  complaints: string;
  unsubscribes: string;
  replies: string;
  clickTracking: string;
  totalClicks: string;
  openTracking: string;
  opensDirectional: string;
  enabled: string;
  disabled: string;
  linksRankCol: string;
  linksUrlCol: string;
  linksClicksCol: string;
  linksShareCol: string;
  linksLastClickedCol: string;
}

const DEFAULT_CSV_LABELS: CampaignMetricsCsvLabels = {
  sectionCol: 'Section',
  metricCol: 'Metric / Destination URL',
  valueCol: 'Value / Clicks',
  detailCol: 'Rate / Click share',
  timestampCol: 'Timestamp / Rank',
  summarySection: 'Campaign summary',
  linksSection: 'Link click breakdown',
  campaignName: 'Campaign name',
  campaignId: 'Campaign ID',
  status: 'Status',
  sentAt: 'Sent at',
  sent: 'Sent',
  delivered: 'Delivered',
  bounced: 'Bounced (total)',
  hardBounced: 'Hard bounced',
  softBounced: 'Soft bounced',
  complaints: 'Spam complaints',
  unsubscribes: 'Unsubscribes',
  replies: 'Replies',
  clickTracking: 'Click tracking',
  totalClicks: 'Total tracked clicks',
  openTracking: 'Open tracking',
  opensDirectional: 'Opens (directional, Apple MPP)',
  enabled: 'Enabled',
  disabled: 'Disabled',
  linksRankCol: 'Rank',
  linksUrlCol: 'Destination URL',
  linksClicksCol: 'Total clicks',
  linksShareCol: 'Click share (%)',
  linksLastClickedCol: 'Last clicked at',
};

function pctString(numerator: number, denominator: number): string {
  if (denominator <= 0) return '0.0%';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function csvRow(cells: readonly (string | number | null | undefined)[]): string {
  return cells.map((cell) => escapeEmailCsvCell(cell)).join(',');
}

/**
 * Builds a UTF-8 BOM, RFC-4180, formula-safe CSV report containing aggregate campaign performance
 * metrics and ranked per-URL click breakdown. Never includes recipient email addresses or PII.
 */
export function buildCampaignMetricsCsv(
  detail: Pick<EmailCampaignDetail, 'campaign' | 'analytics'>,
  overrides?: Partial<CampaignMetricsCsvLabels>,
  rankedLinksOverride?: readonly RankedCampaignLinkRow[],
): string {
  const L: CampaignMetricsCsvLabels = { ...DEFAULT_CSV_LABELS, ...overrides };
  const { campaign, analytics } = detail;
  const deliveryBase = analytics.sentCount;
  const engagementBase = analytics.deliveredCount > 0 ? analytics.deliveredCount : analytics.sentCount;
  const rankedLinks = rankedLinksOverride ?? aggregateRankedCampaignLinks(analytics.links, analytics.totalClicks);

  // Uniform 5-column RFC-4180 layout across both summary and per-link sections so strict CSV parsers never reject row-width mismatches.
  const lines: string[] = [
    csvRow([L.sectionCol, L.metricCol, L.valueCol, L.detailCol, L.timestampCol]),
    csvRow([L.summarySection, L.campaignName, campaign.name, '', '']),
    csvRow([L.summarySection, L.campaignId, campaign.id, '', '']),
    csvRow([L.summarySection, L.status, campaign.status, '', '']),
    csvRow([L.summarySection, L.sentAt, campaign.sentAt ?? '', '', '']),
    csvRow([L.summarySection, L.sent, analytics.sentCount, '', '']),
    csvRow([L.summarySection, L.delivered, analytics.deliveredCount, pctString(analytics.deliveredCount, deliveryBase), '']),
    csvRow([L.summarySection, L.bounced, analytics.bouncedCount, pctString(analytics.bouncedCount, deliveryBase), '']),
    csvRow([L.summarySection, L.hardBounced, analytics.hardBouncedCount, pctString(analytics.hardBouncedCount, deliveryBase), '']),
    csvRow([L.summarySection, L.softBounced, analytics.softBouncedCount, pctString(analytics.softBouncedCount, deliveryBase), '']),
    csvRow([L.summarySection, L.complaints, analytics.complainedCount, pctString(analytics.complainedCount, engagementBase), '']),
    csvRow([L.summarySection, L.unsubscribes, analytics.unsubscribedCount, pctString(analytics.unsubscribedCount, engagementBase), '']),
    csvRow([L.summarySection, L.replies, analytics.replyCount ?? 0, '', '']),
    csvRow([L.summarySection, L.clickTracking, analytics.clickTrackingEnabled ? L.enabled : L.disabled, '', '']),
    csvRow([L.summarySection, L.totalClicks, analytics.totalClicks, pctString(analytics.totalClicks, engagementBase), '']),
    csvRow([L.summarySection, L.openTracking, analytics.openTrackingEnabled ? L.enabled : L.disabled, '', '']),
    csvRow([L.summarySection, L.opensDirectional, analytics.openCount, pctString(analytics.openCount, engagementBase), '']),
  ];

  for (const link of rankedLinks) {
    lines.push(
      csvRow([
        `${L.linksSection} (#${link.rank})`,
        link.url,
        link.totalClicks,
        `${(link.clickShare * 100).toFixed(1)}%`,
        link.lastClickedAt ?? '',
      ]),
    );
  }

  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function campaignMetricsCsvFilename(
  campaign: Pick<EmailCampaign, 'id' | 'name'>,
  now: Date = new Date(),
): string {
  const slug = campaign.name
    .normalize('NFD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 48);
  const date = now.toISOString().slice(0, 10);
  const suffix = slug || campaign.id.slice(0, 8);
  return `ludy-campaign-metrics-${suffix}-${date}.csv`;
}
