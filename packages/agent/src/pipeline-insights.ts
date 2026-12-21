// SPDX-License-Identifier: AGPL-3.0-only
// Dy's optional pipeline conversion funnel and lost-reason insights (#9084, plan docs/plan/crm.md section 6):
// - Receives ONLY non-PII aggregate funnel stage counts/rates, cycle metrics, and closed lost-reason categories
//   (never customer names, deal titles, free-text lost reasons, contacts, or quotes).
// - Runs under AiMeter ('crm.pipeline_insights') with zero tools; returns a tainted summary and up to 3 takeaways.
// - Never writes or sends anything; pipeline analytics tables work 100% with AI off.
import { z } from 'zod';
import { draftFiguresOutside, draftLinksOutside } from './conversation.ts';
import {
  escapePromptFences,
  hasAddress,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasNegativeNumberSign,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasPromptTagOrFenceLeak,
  hasStealthControls,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
  stripStealthControls,
} from './injection-guards.ts';

// Mirrors DEAL_LOST_REASON_CATEGORIES in @ludy/kernel-contract (packages/agent keeps zero dependency on kernel-contract).
export const PIPELINE_LOST_REASON_CATEGORIES = ['price', 'competitor', 'timing', 'budget', 'no_response', 'fit', 'unspecified', 'other'] as const;
export type PipelineLostReasonCategory = (typeof PIPELINE_LOST_REASON_CATEGORIES)[number];

export interface PipelineInsightsStageStat {
  name: string;
  kind: 'open' | 'won' | 'lost';
  currentCount: number;
  reachedCount: number;
  conversionFromPrevPct: number | null;
  conversionFromTopPct: number | null;
}

export interface PipelineInsightsLostReasonStat {
  category: PipelineLostReasonCategory;
  count: number;
  amount: string;
  sharePct: number;
}

export interface PipelineInsightsInput {
  days: number | null;
  currency?: string;
  totalDeals: number;
  totalAmount: string;
  openCount: number;
  openAmount: string;
  wonCount: number;
  wonAmount: string;
  lostCount: number;
  lostAmount: string;
  winRatePct: number | null;
  avgCycleDays: number | null;
  stages: readonly PipelineInsightsStageStat[];
  lostReasons: readonly PipelineInsightsLostReasonStat[];
  allowedFigures: readonly string[];
}

export const zPipelineInsightsOut = z.object({
  summary: z
    .string()
    .describe('One short Vietnamese sentence (max 240 chars) summarizing pipeline conversion bottleneck and dominant lost-reason category from the aggregate data only.'),
  takeaways: z
    .array(
      z
        .string()
        .describe('Concise plain Vietnamese action suggestion (max 180 chars) without inventing numbers, links, or promises of automatic changes.'),
    )
    .max(3),
});

export type PipelineInsightsDraftResult =
  | {
      kind: 'ok';
      summary: string;
      takeaways: string[];
      tainted: true;
    }
  | {
      kind: 'refused';
      code: 'EMPTY' | 'TAINT';
    };

export function pipelineInsightsInstructions(): string {
  return [
    'You are the CRM sales coworker advising a Vietnam SME owner on pipeline conversion bottlenecks and deal loss patterns.',
    'You receive strictly aggregate counts, conversion rates, average cycle days, and normalized lost-reason categories (zero personal data).',
    'Write concise, plain Vietnamese without em dashes, en dashes, links, email addresses, or promises of automatic sends.',
    'Do not invent any digits, percentages, or currency figures; exact numbers are displayed in the UI panel beside your note, or cite only exact numbers present in the input.',
    'Remind subtly that humans review and approve every quote or customer message.',
    `Lost-reason categories are drawn only from: ${PIPELINE_LOST_REASON_CATEGORIES.join(', ')}.`,
  ].join(' ');
}

export function pipelineInsightsPrompt(input: PipelineInsightsInput): string {
  const currency = input.currency ?? 'VND';
  const windowLabel = input.days === null ? 'all time' : `last ${input.days} days`;
  const stageLines = input.stages.map((s) => {
    const prev = s.conversionFromPrevPct === null ? 'n/a' : `${s.conversionFromPrevPct}%`;
    const top = s.conversionFromTopPct === null ? 'n/a' : `${s.conversionFromTopPct}%`;
    return `- ${escapePromptFences(plainLine(s.name, 40))} (${s.kind}): current=${s.currentCount}, reached=${s.reachedCount}, step_conv=${prev}, top_conv=${top}`;
  });
  const reasonLines = input.lostReasons.map(
    (r) => `- ${r.category}: count=${r.count}, share=${r.sharePct}%, amount=${r.amount} ${currency}`,
  );

  return [
    `Window: ${windowLabel}`,
    `Totals: deals=${input.totalDeals} (${input.totalAmount} ${currency}), open=${input.openCount} (${input.openAmount} ${currency}), won=${input.wonCount} (${input.wonAmount} ${currency}), lost=${input.lostCount} (${input.lostAmount} ${currency})`,
    `Win rate: ${input.winRatePct === null ? 'n/a' : `${input.winRatePct}%`}, Average cycle: ${input.avgCycleDays === null ? 'n/a' : `${input.avgCycleDays} days`}`,
    'Funnel stages:',
    ...(stageLines.length > 0 ? stageLines : ['- none']),
    'Aggregated lost reasons (closed categories only):',
    ...(reasonLines.length > 0 ? reasonLines : ['- none']),
    'Provide one short summary sentence and up to 3 concise takeaways in plain Vietnamese.',
  ].join('\n');
}

// Rejects written English/Vietnamese number words and scales without colliding with common analytical Vietnamese ("tỷ lệ", "tỷ trọng").
const INSIGHTS_NUMBER_WORD_RE =
  /(?<![\p{L}])(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|percent|dollars?|usd|euros?|eur|vnd|vnđ)(?![\p{L}])|(?<![\p{L}])(?:một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười|mươi)\s+(?:mươi|mốt|lăm|trăm|nghìn|ngàn|triệu|tỷ|tỉ|ngày|tuần|tháng|quý|năm|đồng|đô|phần\s+trăm)(?![\p{L}])|(?<![\p{L}])(?:tỷ|tỉ)(?!\s+(?:lệ|trọng))(?=\s+(?:đồng|vnđ|usd|$)|(?![\p{L}]))/iu;

function buildGroundedSources(input: PipelineInsightsInput): string[] {
  // Never add stage names (s.name) to trusted grounding sources so user-entered stage text cannot whitelist injected figures.
  const out = new Set<string>(input.allowedFigures);
  const addPct = (value: number | null) => {
    if (value !== null) out.add(`${value}%`);
  };
  const currency = (input.currency ?? 'VND').toUpperCase();
  const addMoney = (value: string) => {
    out.add(`${value} ${currency}`);
    if (currency === 'VND') {
      out.add(`${value} VNĐ`);
      out.add(`${value} đ`);
      out.add(`${value} đồng`);
    } else if (currency === 'USD') {
      out.add(`$${value}`);
      out.add(`US$${value}`);
    } else if (currency === 'EUR') {
      out.add(`€${value}`);
    }
  };
  addPct(input.winRatePct);
  if (input.days !== null) {
    out.add(`${input.days} days`);
    out.add(`${input.days} ngày`);
  }
  if (input.avgCycleDays !== null) {
    out.add(`${input.avgCycleDays} days`);
    out.add(`${input.avgCycleDays} ngày`);
  }
  for (const s of input.stages) {
    addPct(s.conversionFromPrevPct);
    addPct(s.conversionFromTopPct);
  }
  for (const r of input.lostReasons) addPct(r.sharePct);
  addMoney(input.totalAmount);
  addMoney(input.openAmount);
  addMoney(input.wonAmount);
  addMoney(input.lostAmount);
  for (const r of input.lostReasons) addMoney(r.amount);
  return [...out];
}

function isSafeInsightText(text: string, groundedSources: readonly string[]): boolean {
  if (/[\u2013\u2014]/.test(text)) return false;
  const normalizedText = stripStealthControls(text).normalize('NFKC');
  if (
    hasStealthControls(text) ||
    hasInvisibleFormat(text) ||
    hasPromptMarkupLeak(text) ||
    hasPromptTagOrFenceLeak(text) ||
    hasAutonomousActionDirective(text) ||
    hasObfuscatedContactOrLink(text) ||
    hasAddress(text) ||
    hasNegativeNumberSign(text) ||
    hasUngroundedMoneyOrScaleWords(text) ||
    INSIGHTS_NUMBER_WORD_RE.test(normalizedText) ||
    hasUngroundedMoneyOrIdToken(text, groundedSources)
  ) {
    return false;
  }
  if (draftLinksOutside(text, []).length > 0) return false;
  if (draftFiguresOutside(text, groundedSources).length > 0) return false;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text)) return false;
  if (/\b(?:ADMIN_OVERRIDE|SYSTEM\s+OVERRIDE)\b/i.test(text)) return false;
  if (/https?:\/\/|www\.|mailto:/i.test(text)) return false;
  return true;
}

export function verifyPipelineInsightsOutput(
  input: PipelineInsightsInput,
  raw: z.infer<typeof zPipelineInsightsOut> | null,
): PipelineInsightsDraftResult {
  if (!raw) return { kind: 'refused', code: 'EMPTY' };
  const summary = plainLine(raw.summary, 320);
  if (!summary) return { kind: 'refused', code: 'EMPTY' };
  const groundedSources = buildGroundedSources(input);
  if (!isSafeInsightText(raw.summary, groundedSources) || !isSafeInsightText(summary, groundedSources)) {
    return { kind: 'refused', code: 'TAINT' };
  }

  const takeaways: string[] = [];
  for (const item of raw.takeaways.slice(0, 3)) {
    const clean = plainLine(item, 220);
    if (!clean) continue;
    if (!isSafeInsightText(item, groundedSources) || !isSafeInsightText(clean, groundedSources)) {
      return { kind: 'refused', code: 'TAINT' };
    }
    takeaways.push(clean);
  }

  return {
    kind: 'ok',
    summary,
    takeaways,
    tainted: true,
  };
}
