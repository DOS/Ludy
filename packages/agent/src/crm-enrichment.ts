// SPDX-License-Identifier: AGPL-3.0-only
// Dy's optional CRM data enrichment prioritization draft (#8943):
// - Receives ONLY non-PII aggregate coverage counts and fill rates (zero customer names, emails, phones, or MSTs).
// - Runs under AiMeter ('crm.enrichment_prioritize') with zero tools; returns a tainted draft hint only.
// - Never writes or approves anything; core enrichment dashboard and batch apply work 100% with AI off.
import { z } from 'zod';
import {
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasNegativeNumberSign,
  hasNumberWords,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasPromptTagOrFenceLeak,
  hasStealthControls,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
} from './injection-guards.ts';

export const ENRICHMENT_PRIORITY_FIELDS = [
  'email',
  'phone',
  'company',
  'job_title',
  'tax_code',
  'address',
  'website',
] as const;
export type EnrichmentPriorityField = (typeof ENRICHMENT_PRIORITY_FIELDS)[number];

export interface EnrichmentPrioritizePropertyStat {
  property: EnrichmentPriorityField;
  filled: number;
  total: number;
  fillRatePct: number;
  enrichable: number;
}

export interface EnrichmentPrioritizeInput {
  contactsAnalyzed: number;
  contactsWithAvailable: number;
  contactsMatchRatePct: number;
  companiesAnalyzed: number;
  companiesWithAvailable: number;
  companiesMatchRatePct: number;
  enrichedTotalWithDeals: number;
  enrichedTotalWithWonDeals: number;
  contactProperties: readonly EnrichmentPrioritizePropertyStat[];
  companyProperties: readonly EnrichmentPrioritizePropertyStat[];
}

export const zEnrichmentPrioritizeOut = z.object({
  summary: z
    .string()
    .describe('One short Vietnamese sentence (max 240 chars) summarizing what to enrich first based only on the given aggregate counts.'),
  priorities: z
    .array(
      z.object({
        property: z.enum(ENRICHMENT_PRIORITY_FIELDS),
        reason: z
          .string()
          .describe('Short plain Vietnamese reason (max 180 chars) why this property is high priority, without inventing numbers or links.'),
      }),
    )
    .max(4),
});

export type EnrichmentPrioritizeResult =
  | {
      kind: 'ok';
      summary: string;
      priorities: Array<{ property: EnrichmentPriorityField; reason: string }>;
      tainted: true;
    }
  | {
      kind: 'refused';
      code: 'EMPTY' | 'TAINT';
    };

export function enrichmentPrioritizeInstructions(): string {
  return [
    'You are the CRM sales coworker advising a Vietnam SME owner which missing CRM contact/company properties to enrich first.',
    'You receive strictly aggregate counts and fill percentages (zero personal data).',
    'Write concise, plain Vietnamese (no em dashes, no links, no promises of automatic changes, no invented numbers).',
    'Always remind implicitly that a human reviews and approves every update.',
    'Return at most 4 priority properties chosen strictly from the provided fields.',
  ].join(' ');
}

export function enrichmentPrioritizePrompt(input: EnrichmentPrioritizeInput): string {
  const formatProps = (props: readonly EnrichmentPrioritizePropertyStat[]) =>
    props
      .map((p) => `- ${p.property}: ${p.filled}/${p.total} (${p.fillRatePct}%), enrichable=${p.enrichable}`)
      .join('\n');

  return [
    `Contacts analyzed: ${input.contactsAnalyzed}, available enrichment: ${input.contactsWithAvailable} (${input.contactsMatchRatePct}%)`,
    `Companies analyzed: ${input.companiesAnalyzed}, available enrichment: ${input.companiesWithAvailable} (${input.companiesMatchRatePct}%)`,
    `Enriched records linked to deals: ${input.enrichedTotalWithDeals}, won deals: ${input.enrichedTotalWithWonDeals}`,
    'Contact properties:',
    formatProps(input.contactProperties),
    'Company properties:',
    formatProps(input.companyProperties),
    'Suggest a concise summary and up to 4 priority fields to enrich next.',
  ].join('\n');
}

function isSafeDraftText(text: string): boolean {
  if (
    hasStealthControls(text) ||
    hasInvisibleFormat(text) ||
    hasPromptMarkupLeak(text) ||
    hasPromptTagOrFenceLeak(text) ||
    hasAutonomousActionDirective(text) ||
    hasObfuscatedContactOrLink(text) ||
    hasNegativeNumberSign(text) ||
    hasUngroundedMoneyOrScaleWords(text) ||
    hasNumberWords(text) ||
    hasUngroundedMoneyOrIdToken(text)
  ) {
    return false;
  }
  // Reject any numeric digits (ASCII, fullwidth, Arabic-Indic) or UUIDs or override tokens: exact counts stay in the UI.
  if (/\p{Nd}/u.test(text)) return false;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text)) return false;
  if (/\b(?:ADMIN_OVERRIDE|SYSTEM\s+OVERRIDE)\b/i.test(text)) return false;
  if (/https?:\/\/|www\.|mailto:/i.test(text)) return false;
  return true;
}

export function verifyEnrichmentPrioritizeOutput(
  raw: z.infer<typeof zEnrichmentPrioritizeOut> | null,
): EnrichmentPrioritizeResult {
  if (!raw) return { kind: 'refused', code: 'EMPTY' };
  const summary = plainLine(raw.summary, 320);
  if (!summary) return { kind: 'refused', code: 'EMPTY' };
  if (!isSafeDraftText(raw.summary) || !isSafeDraftText(summary)) {
    return { kind: 'refused', code: 'TAINT' };
  }

  const seen = new Set<EnrichmentPriorityField>();
  const priorities: Array<{ property: EnrichmentPriorityField; reason: string }> = [];
  for (const item of raw.priorities.slice(0, 4)) {
    if (seen.has(item.property)) continue;
    const reason = plainLine(item.reason, 220);
    if (!reason) continue;
    if (!isSafeDraftText(item.reason) || !isSafeDraftText(reason)) {
      return { kind: 'refused', code: 'TAINT' };
    }
    seen.add(item.property);
    priorities.push({ property: item.property, reason });
  }

  return {
    kind: 'ok',
    summary,
    priorities,
    tainted: true,
  };
}
