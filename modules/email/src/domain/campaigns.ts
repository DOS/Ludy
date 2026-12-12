// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for Email E7 campaigns: [QC] subject normalization, deterministic content hashing,
// warm-up daily cap progression, and 7-day rolling bounce/complaint guard evaluation (#544, email plan 3.3 / 3.7).
import { createHash } from 'node:crypto';
import {
  EMAIL_GUARD_MAX_COMPLAINT_RATE,
  EMAIL_GUARD_MAX_HARD_BOUNCE_RATE,
  lintEmailCampaignContent,
  vietnamDayBounds,
  vietnamYesterday,
  type EmailBlock,
  type EmailGuardPauseReason,
  type EmailTemplateLintIssue,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';
import { safeRenderedUrl, substituteFields } from './render.ts';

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
  topicId: string;
  audienceId: string;
  locale: EmailTemplateLocale;
  fromLocalPart: string;
  replyTo: string | null;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        topicId: input.topicId,
        audienceId: input.audienceId,
        locale: input.locale,
        fromLocalPart: input.fromLocalPart,
        replyTo: input.replyTo,
        subject: input.subject,
        preheader: input.preheader,
        blocks: input.blocks,
      }),
    )
    .digest('hex');
}

export function lintEmailCampaign(input: {
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  qcLabelEnabled?: boolean;
  textBody?: string;
}): EmailTemplateLintIssue[] {
  return lintEmailCampaignContent(input);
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
    const safe = safeRenderedUrl(resolved, ['https:', 'http:']);
    if (safe === '#' || safe.length > 2048) return;
    try {
      const parsed = new URL(safe);
      if (!parsed.hostname || parsed.username || parsed.password) return;
      if (parsed.pathname.startsWith('/-/u/')) return;
    } catch {
      return;
    }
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
