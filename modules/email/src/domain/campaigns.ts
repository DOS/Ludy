// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for Email E7 campaigns: [QC] subject normalization, deterministic content hashing,
// warm-up daily cap progression, and 7-day rolling bounce/complaint guard evaluation (#544, email plan 3.3 / 3.7).
import { createHash } from 'node:crypto';
import {
  EMAIL_AB_MAX_SPLIT_PERCENT,
  EMAIL_AB_MIN_RECIPIENTS,
  EMAIL_AB_MIN_SPLIT_PERCENT,
  EMAIL_GUARD_MAX_COMPLAINT_RATE,
  EMAIL_GUARD_MAX_HARD_BOUNCE_RATE,
  lintEmailCampaignContent,
  vietnamDayBounds,
  vietnamYesterday,
  type EmailAbPhase,
  type EmailAbWinner,
  type EmailAbWinnerMetric,
  type EmailBlock,
  type EmailGuardPauseReason,
  type EmailTemplateLintIssue,
  type EmailTemplateLocale,
  type ResolvedEmailUtmParams,
} from '@ludy/kernel-contract';
import { safeRenderedUrl, substituteFields } from './render.ts';
import { appendUtmParams, utmHashSegment } from './utm.ts';

export function stripQcPrefix(subject: string): string {
  let s = subject.trimStart();
  while (s.slice(0, 4).toLowerCase() === '[qc]') {
    s = s.slice(4).trimStart();
  }
  return s.trim();
}

export function normalizeCampaignSubject(subject: string, qcLabelEnabled: boolean): string {
  const base = stripQcPrefix(subject);
  if (!qcLabelEnabled) return subject.trim();
  return base ? `[QC] ${base}` : '[QC]';
}

export function campaignContentHash(input: {
  name?: string | null;
  topicId: string;
  audienceId: string;
  locale: EmailTemplateLocale;
  fromLocalPart: string;
  replyTo: string | null;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  abEnabled?: boolean;
  abSubjectB?: string | null;
  abPreheaderB?: string | null;
  abSplitPercent?: number | null;
  abWaitHours?: number | null;
  abWinnerMetric?: EmailAbWinnerMetric | null;
  utmEnabled?: boolean;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
}): string {
  const basePayload = {
    topicId: input.topicId,
    audienceId: input.audienceId,
    locale: input.locale,
    fromLocalPart: input.fromLocalPart,
    replyTo: input.replyTo,
    subject: input.subject,
    preheader: input.preheader,
    blocks: input.blocks,
  };
  const withAb = input.abEnabled
    ? {
        ...basePayload,
        abEnabled: true,
        abSubjectB: input.abSubjectB ?? null,
        abPreheaderB: input.abPreheaderB ?? null,
        abSplitPercent: input.abSplitPercent ?? null,
        abWaitHours: input.abWaitHours ?? null,
        abWinnerMetric: input.abWinnerMetric ?? null,
      }
    : basePayload;
  const utmSegment = utmHashSegment(input, input.name, 'campaign');
  const payload = utmSegment ? { ...withAb, ...utmSegment } : withAb;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function lintEmailCampaign(input: {
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  qcLabelEnabled?: boolean;
  textBody?: string;
  abEnabled?: boolean;
  abSubjectB?: string | null;
  abPreheaderB?: string | null;
}): EmailTemplateLintIssue[] {
  return lintEmailCampaignContent(input);
}

export interface AbSplitCandidate {
  readonly contactPointId: string;
  readonly email: string;
}

export interface AbSplitAssignment<T extends AbSplitCandidate> {
  readonly item: T;
  readonly abPhase: EmailAbPhase;
  readonly abVariant: EmailAbWinner | null;
}

export type AbSplitResult<T extends AbSplitCandidate> =
  | {
      readonly ok: true;
      readonly assignments: readonly AbSplitAssignment<T>[];
      readonly testACount: number;
      readonly testBCount: number;
      readonly remainderCount: number;
    }
  | {
      readonly ok: false;
      readonly code: 'CAMPAIGN_AB_MIN_RECIPIENTS';
      readonly minRequired: number;
      readonly actual: number;
    };

// Deterministic domain-stratified split for subject A/B tests (#8769):
// groups eligible recipients by receiving domain, orders each domain deterministically by
// sha256(campaignId:contactPointId), interleaves across domains, and splits abSplitPercent
// evenly between Variant A and Variant B while holding the remaining audience as remainder.
export function splitAbTestRecipients<T extends AbSplitCandidate>(
  campaignId: string,
  candidates: readonly T[],
  splitPercent: number,
): AbSplitResult<T> {
  if (candidates.length < EMAIL_AB_MIN_RECIPIENTS) {
    return {
      ok: false,
      code: 'CAMPAIGN_AB_MIN_RECIPIENTS',
      minRequired: EMAIL_AB_MIN_RECIPIENTS,
      actual: candidates.length,
    };
  }
  const boundedSplit = Math.min(
    EMAIL_AB_MAX_SPLIT_PERCENT,
    Math.max(EMAIL_AB_MIN_SPLIT_PERCENT, Math.round(splitPercent)),
  );
  const rawSample = Math.round((candidates.length * boundedSplit) / 100);
  const perVariant = Math.max(1, Math.floor(rawSample / 2));
  const testTotal = Math.min(candidates.length - 1, perVariant * 2);
  const actualPerVariant = Math.floor(testTotal / 2);
  const actualTestTotal = actualPerVariant * 2;

  const byDomain = new Map<string, Array<{ item: T; rank: string }>>();
  for (const item of candidates) {
    const domain = extractEmailDomain(item.email);
    const rank = createHash('sha256').update(`${campaignId}:${item.contactPointId}`, 'utf8').digest('hex');
    const bucket = byDomain.get(domain);
    if (bucket) bucket.push({ item, rank });
    else byDomain.set(domain, [{ item, rank }]);
  }

  const domains = [...byDomain.keys()].sort();
  for (const domain of domains) {
    byDomain.get(domain)!.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.item.contactPointId.localeCompare(b.item.contactPointId)));
  }

  const stratified: T[] = [];
  let activeDomains = domains;
  let cursor = 0;
  while (activeDomains.length > 0) {
    // Snake (boustrophedon) pass order prevents even domain counts from assigning 100% of one domain
    // to Variant A and 100% of another to Variant B when alternating A/B by index.
    const passOrder = cursor % 2 === 0 ? activeDomains : [...activeDomains].reverse();
    const nextActive: string[] = [];
    for (const domain of passOrder) {
      const bucket = byDomain.get(domain)!;
      if (cursor < bucket.length) {
        stratified.push(bucket[cursor]!.item);
      }
    }
    for (const domain of activeDomains) {
      if (cursor + 1 < byDomain.get(domain)!.length) {
        nextActive.push(domain);
      }
    }
    activeDomains = nextActive;
    cursor += 1;
  }

  const assignments: AbSplitAssignment<T>[] = stratified.map((item, idx) => {
    if (idx < actualTestTotal) {
      return {
        item,
        abPhase: 'test',
        abVariant: idx % 2 === 0 ? 'A' : 'B',
      };
    }
    return {
      item,
      abPhase: 'remainder',
      abVariant: null,
    };
  });

  return {
    ok: true,
    assignments,
    testACount: actualPerVariant,
    testBCount: actualPerVariant,
    remainderCount: candidates.length - actualTestTotal,
  };
}

export type EmailAbWinnerAutoReason =
  | 'higher_click_rate'
  | 'click_tie_fallback_delivered_rate'
  | 'higher_delivered_rate'
  | 'click_tracking_off_delivered_rate'
  | 'tie_default_a'
  | 'click_tracking_off_tie_default_a';

export interface AbWinnerVariantInput {
  readonly sent: number;
  readonly delivered: number;
  readonly clicked: number;
}

export interface AbWinnerDecision {
  readonly winner: EmailAbWinner;
  readonly winnerCode: EmailAbWinnerAutoReason;
  readonly metricUsed: EmailAbWinnerMetric;
}

// Exact integer cross-multiplication rate comparison (returns 1 if a > b, -1 if b > a, 0 if tied).
function compareRates(numA: number, denA: number, numB: number, denB: number): -1 | 0 | 1 {
  const safeNumA = Math.max(0, Math.floor(numA));
  const safeDenA = Math.max(0, Math.floor(denA));
  const safeNumB = Math.max(0, Math.floor(numB));
  const safeDenB = Math.max(0, Math.floor(denB));
  if (safeDenA === 0 && safeDenB === 0) return 0;
  if (safeDenA === 0) return safeNumB > 0 ? -1 : 0;
  if (safeDenB === 0) return safeNumA > 0 ? 1 : 0;
  const lhs = BigInt(safeNumA) * BigInt(safeDenB);
  const rhs = BigInt(safeNumB) * BigInt(safeDenA);
  if (lhs > rhs) return 1;
  if (rhs > lhs) return -1;
  return 0;
}

// Privacy-respecting deterministic winner evaluator (#8769):
// uses opt-in link click rate only when org click tracking is enabled and ab_winner_metric = 'clicks';
// otherwise evaluates delivered rate with deterministic tie-breaker to Variant A. Never uses open pixels.
export function evaluateAbTestWinner(input: {
  readonly metric: EmailAbWinnerMetric;
  readonly clickTrackingEnabled: boolean;
  readonly variantA: AbWinnerVariantInput;
  readonly variantB: AbWinnerVariantInput;
}): AbWinnerDecision {
  const clickDenA = input.variantA.delivered > 0 ? input.variantA.delivered : input.variantA.sent;
  const clickDenB = input.variantB.delivered > 0 ? input.variantB.delivered : input.variantB.sent;

  if (input.metric === 'clicks' && input.clickTrackingEnabled) {
    const clickCmp = compareRates(input.variantA.clicked, clickDenA, input.variantB.clicked, clickDenB);
    if (clickCmp > 0) return { winner: 'A', winnerCode: 'higher_click_rate', metricUsed: 'clicks' };
    if (clickCmp < 0) return { winner: 'B', winnerCode: 'higher_click_rate', metricUsed: 'clicks' };

    const delivCmp = compareRates(
      input.variantA.delivered,
      input.variantA.sent,
      input.variantB.delivered,
      input.variantB.sent,
    );
    if (delivCmp > 0) return { winner: 'A', winnerCode: 'click_tie_fallback_delivered_rate', metricUsed: 'delivered' };
    if (delivCmp < 0) return { winner: 'B', winnerCode: 'click_tie_fallback_delivered_rate', metricUsed: 'delivered' };
    return { winner: 'A', winnerCode: 'tie_default_a', metricUsed: 'clicks' };
  }

  const fallbackFromClicks = input.metric === 'clicks' && !input.clickTrackingEnabled;
  const delivCmp = compareRates(
    input.variantA.delivered,
    input.variantA.sent,
    input.variantB.delivered,
    input.variantB.sent,
  );
  if (delivCmp > 0) {
    return {
      winner: 'A',
      winnerCode: fallbackFromClicks ? 'click_tracking_off_delivered_rate' : 'higher_delivered_rate',
      metricUsed: 'delivered',
    };
  }
  if (delivCmp < 0) {
    return {
      winner: 'B',
      winnerCode: fallbackFromClicks ? 'click_tracking_off_delivered_rate' : 'higher_delivered_rate',
      metricUsed: 'delivered',
    };
  }
  return {
    winner: 'A',
    winnerCode: fallbackFromClicks ? 'click_tracking_off_tie_default_a' : 'tie_default_a',
    metricUsed: 'delivered',
  };
}

export function nextWarmupCap(currentWarmupCap: number, maxDailyCap: number): number {
  const safeCurrent = Math.max(50, Math.floor(currentWarmupCap));
  const safeMax = Math.max(safeCurrent, Math.floor(maxDailyCap));
  return Math.min(safeMax, safeCurrent * 2);
}

export interface WarmupScaleInput {
  currentWarmupCap: number;
  maxDailyCap: number;
  yesterdaySentCount: number;
  yesterdayHardBounceCount: number;
  yesterdayComplaintCount: number;
}

export interface WarmupScaleDecision {
  shouldScale: boolean;
  nextCap: number;
  minRequiredSent: number;
  complaintRate: number;
  hardBounceRate: number;
}

// Warm-up scales only after a Vietnam calendar day whose sent volume reached at least half of
// yesterday's cap and whose bounce and complaint rates stayed strictly under the pause thresholds.
export function evaluateWarmupScale(input: WarmupScaleInput): WarmupScaleDecision {
  const safeCurrent = Math.max(1, Math.floor(input.currentWarmupCap));
  const safeMax = Math.max(safeCurrent, Math.floor(input.maxDailyCap));
  const minRequiredSent = Math.ceil(safeCurrent / 2);
  const sent = Math.max(0, Math.floor(input.yesterdaySentCount));
  const guard = evaluateMarketingGuardRates({
    sentCount: sent,
    complaintCount: Math.max(0, Math.floor(input.yesterdayComplaintCount)),
    hardBounceCount: Math.max(0, Math.floor(input.yesterdayHardBounceCount)),
  });
  const ratesClean =
    guard.complaintRate < EMAIL_GUARD_MAX_COMPLAINT_RATE &&
    guard.hardBounceRate < EMAIL_GUARD_MAX_HARD_BOUNCE_RATE;
  const shouldScale = safeCurrent < safeMax && sent >= minRequiredSent && ratesClean;
  return {
    shouldScale,
    nextCap: shouldScale ? Math.min(safeMax, nextWarmupCap(safeCurrent, safeMax)) : safeCurrent,
    minRequiredSent,
    complaintRate: guard.complaintRate,
    hardBounceRate: guard.hardBounceRate,
  };
}

// Exact UTC [start, end) window for the previous Vietnam calendar day (UTC+7).
export function warmupYesterdayWindow(now: Date): { yesterday: string; start: Date; end: Date } {
  const yesterday = vietnamYesterday(now);
  const { start, end } = vietnamDayBounds(yesterday);
  return { yesterday, start, end };
}

export interface GuardEvaluation {
  complaintRate: number;
  hardBounceRate: number;
  breached: boolean;
  reason: EmailGuardPauseReason | null;
}

export function evaluateMarketingGuardRates(input: {
  sentCount: number;
  complaintCount: number;
  hardBounceCount: number;
}): GuardEvaluation {
  const sent = Math.max(0, input.sentCount);
  if (sent === 0) {
    return { complaintRate: 0, hardBounceRate: 0, breached: false, reason: null };
  }
  const complaintRate = Math.max(0, input.complaintCount) / sent;
  const hardBounceRate = Math.max(0, input.hardBounceCount) / sent;
  const complaintBreached = complaintRate > EMAIL_GUARD_MAX_COMPLAINT_RATE;
  const bounceBreached = hardBounceRate > EMAIL_GUARD_MAX_HARD_BOUNCE_RATE;
  let reason: EmailGuardPauseReason | null = null;
  if (complaintBreached && bounceBreached) reason = 'both';
  else if (complaintBreached) reason = 'complaint_rate';
  else if (bounceBreached) reason = 'hard_bounce_rate';
  return {
    complaintRate,
    hardBounceRate,
    breached: reason !== null,
    reason,
  };
}

export function extractEmailDomain(address: string): string {
  const at = address.lastIndexOf('@');
  if (at === -1 || at === address.length - 1) return 'unknown';
  return address.slice(at + 1).trim().toLowerCase() || 'unknown';
}

export interface CampaignOutboundLink {
  readonly urlSha256: string;
  readonly targetUrl: string;
}

export function extractCampaignOutboundLinks(
  blocks: readonly EmailBlock[],
  sharedFields: Readonly<Record<string, string | null | undefined>> = {},
  utmParams?: ResolvedEmailUtmParams | null,
): CampaignOutboundLink[] {
  const seen = new Set<string>();
  const links: CampaignOutboundLink[] = [];

  const consider = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '#') return;
    // Only record links whose merge tags are strictly campaign-shared fields; skip recipient-specific or unknown tags.
    for (const match of trimmed.matchAll(/\{\{([a-z0-9_]+)\}\}/g)) {
      const key = match[1]!;
      const val = sharedFields[key];
      if (val === undefined || val === null) return;
    }
    const resolved = substituteFields(trimmed, sharedFields).trim();
    if (!resolved || resolved === '#' || /\{\{[^}]*\}\}/.test(resolved)) return;
    const safeBase = safeRenderedUrl(resolved, ['https:', 'http:']);
    if (safeBase === '#') return;
    try {
      const parsed = new URL(safeBase);
      if (!parsed.hostname || parsed.username || parsed.password) return;
      if (parsed.pathname.startsWith('/-/u/')) return;
    } catch {
      return;
    }
    const safe = appendUtmParams(safeBase, utmParams);
    if (safe.length > 2048) return;
    if (seen.has(safe)) return;
    seen.add(safe);
    links.push({
      urlSha256: createHash('sha256').update(safe, 'utf8').digest('hex'),
      targetUrl: safe,
    });
  };

  for (const block of blocks) {
    if (block.type === 'button') {
      consider(block.url);
    } else if (block.type === 'promo') {
      consider(block.buttonUrl);
    }
  }
  return links;
}

const IMAGE_NOT_SHOWN: Record<string, string> = { vi: '(hình không hiển thị trong thư thử)', en: '(image not shown in a test mail)' };
// The blocks of a draft an AI app wrote with every image block turned into a line of text: its description, or a note that an image was there.
export function withoutRemoteImages(blocks: readonly EmailBlock[], locale: string): EmailBlock[] {
  return blocks.map((block): EmailBlock => (block.type === 'image' ? { type: 'text', text: block.alt.trim() || (IMAGE_NOT_SHOWN[locale] ?? IMAGE_NOT_SHOWN.en!) } : block));
}

export function computeLinkClickShare(clickCount: number, totalClicks: number): number {
  if (!Number.isFinite(clickCount) || !Number.isFinite(totalClicks) || clickCount <= 0 || totalClicks <= 0) {
    return 0;
  }
  const raw = Math.min(1, Math.max(0, clickCount / totalClicks));
  return Math.round(raw * 10_000) / 10_000;
}

export interface CampaignLinkClickInputRow {
  readonly targetUrl: string;
  readonly clickCount: number;
  readonly lastClickedAt: string | null;
}

export interface RankedCampaignLinkMetric {
  readonly rank: number;
  readonly url: string;
  readonly totalClicks: number;
  readonly uniqueClicks: null;
  readonly clickShare: number;
  readonly lastClickedAt: string | null;
}

/**
 * Aggregates campaign link rows strictly by destination URL (zero recipient PII),
 * ranks descending by totalClicks (tie-break lexicographically by URL), and computes
 * clickShare against the campaign's total clicks.
 */
export function buildRankedCampaignLinkBreakdown(
  rows: readonly CampaignLinkClickInputRow[],
  campaignTotalClicks?: number,
): RankedCampaignLinkMetric[] {
  const byUrl = new Map<string, { totalClicks: number; lastClickedAt: string | null }>();
  let summedClicks = 0;
  for (const row of rows) {
    const url = row.targetUrl.trim();
    if (!url) continue;
    const clicks = Number.isFinite(row.clickCount) && row.clickCount > 0 ? Math.trunc(row.clickCount) : 0;
    summedClicks += clicks;
    const prev = byUrl.get(url);
    if (!prev) {
      byUrl.set(url, { totalClicks: clicks, lastClickedAt: row.lastClickedAt });
      continue;
    }
    prev.totalClicks += clicks;
    if (row.lastClickedAt && (!prev.lastClickedAt || row.lastClickedAt > prev.lastClickedAt)) {
      prev.lastClickedAt = row.lastClickedAt;
    }
  }
  const denominator =
    campaignTotalClicks !== undefined && Number.isFinite(campaignTotalClicks) && campaignTotalClicks > 0
      ? Math.max(campaignTotalClicks, summedClicks)
      : summedClicks;
  const sorted = [...byUrl.entries()].sort((a, b) => {
    if (b[1].totalClicks !== a[1].totalClicks) return b[1].totalClicks - a[1].totalClicks;
    return a[0].localeCompare(b[0]);
  });
  return sorted.map(([url, entry], index) => ({
    rank: index + 1,
    url,
    totalClicks: entry.totalClicks,
    uniqueClicks: null,
    clickShare: computeLinkClickShare(entry.totalClicks, denominator),
    lastClickedAt: entry.lastClickedAt,
  }));
}
