// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight PDPL-safe org ad-draft preference memory for Uy (#2474, docs/plan/ads-write.md §10 W1c).
// Stores ONLY compact, non-PII ad-drafting preferences (tone, headline length, CTA style, optional bounded
// brand-voice tagline <= 120 chars, and up to 8 closed-vocabulary deterministic edit-delta preference hints).
// NEVER stores raw customer PII, raw ad spend secrets, or arbitrary free-form prompts.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const ADS_STYLE_TONES = ['direct', 'friendly', 'professional', 'balanced'] as const;
export type AdsStyleTone = (typeof ADS_STYLE_TONES)[number];

export const ADS_STYLE_HEADLINE_LENGTHS = ['short', 'balanced', 'detailed'] as const;
export type AdsStyleHeadlineLength = (typeof ADS_STYLE_HEADLINE_LENGTHS)[number];

export const ADS_STYLE_CTA_STYLES = ['auto', 'learn_more', 'shop_now', 'sign_up', 'contact_us', 'send_message', 'no_button'] as const;
export type AdsStyleCtaStyle = (typeof ADS_STYLE_CTA_STYLES)[number];

export const ADS_STYLE_HINTS = [
  'prefer_short_headlines',
  'prefer_detailed_headlines',
  'prefer_concise_copy',
  'prefer_detailed_copy',
  'avoid_emoji',
  'allow_emoji',
  'prefer_direct_cta',
  'prefer_soft_cta',
  'prefer_messenger_cta',
  'prefer_local_targeting',
  'prefer_broad_targeting',
  'prefer_minimal_interests',
  'prefer_single_variant',
  'prefer_multiple_variants',
] as const;
export type AdsStyleHint = (typeof ADS_STYLE_HINTS)[number];

export const ADS_STYLE_HINTS_MAX = 8;
export const ADS_STYLE_TAGLINE_MAX = 120;

export const zAdsStyleTone = z.enum(ADS_STYLE_TONES);
export const zAdsStyleHeadlineLength = z.enum(ADS_STYLE_HEADLINE_LENGTHS);
export const zAdsStyleCtaStyle = z.enum(ADS_STYLE_CTA_STYLES);
export const zAdsStyleHint = z.enum(ADS_STYLE_HINTS);
export const zAdsStyleHints = z.array(zAdsStyleHint).max(ADS_STYLE_HINTS_MAX);

export const zAdsStyleProfile = z.strictObject({
  tone: zAdsStyleTone,
  headlineLength: zAdsStyleHeadlineLength,
  ctaStyle: zAdsStyleCtaStyle,
  brandTagline: z.string().max(ADS_STYLE_TAGLINE_MAX).nullable(),
  styleHints: zAdsStyleHints,
  updatedAt: z.iso.datetime().nullable(),
});
export type AdsStyleProfile = z.infer<typeof zAdsStyleProfile>;

export const DEFAULT_ADS_STYLE_PROFILE: AdsStyleProfile = {
  tone: 'balanced',
  headlineLength: 'balanced',
  ctaStyle: 'auto',
  brandTagline: null,
  styleHints: [],
  updatedAt: null,
};

export const zAdsStylePromptProfile = z.strictObject({
  tone: zAdsStyleTone,
  headlineLength: zAdsStyleHeadlineLength,
  ctaStyle: zAdsStyleCtaStyle,
  brandTagline: z.string().max(ADS_STYLE_TAGLINE_MAX).nullable(),
  styleHints: zAdsStyleHints,
});
export type AdsStylePromptProfile = z.infer<typeof zAdsStylePromptProfile>;

export const zAdsStyleProfileGetInput = z.strictObject({});
export type AdsStyleProfileGetInput = z.infer<typeof zAdsStyleProfileGetInput>;

export const zAdsStyleProfileSetInput = z.strictObject({
  tone: zAdsStyleTone,
  headlineLength: zAdsStyleHeadlineLength,
  ctaStyle: zAdsStyleCtaStyle,
  brandTagline: z
    .string()
    .trim()
    .max(ADS_STYLE_TAGLINE_MAX)
    .refine(noNul, 'NUL character')
    .nullable()
    .optional(),
  clearHints: z.boolean().optional(),
  reset: z.boolean().optional(),
});
export type AdsStyleProfileSetInput = z.infer<typeof zAdsStyleProfileSetInput>;

export const zAdsStyleProfileSetCall = zAdsStyleProfileSetInput.extend({ idempotencyKey: zId });
export type AdsStyleProfileSetCall = z.infer<typeof zAdsStyleProfileSetCall>;

// Mutually exclusive hint pairs: newer observed preference supersedes its direct opposite.
const OPPOSITE_HINT: Readonly<Partial<Record<AdsStyleHint, AdsStyleHint>>> = {
  prefer_short_headlines: 'prefer_detailed_headlines',
  prefer_detailed_headlines: 'prefer_short_headlines',
  prefer_concise_copy: 'prefer_detailed_copy',
  prefer_detailed_copy: 'prefer_concise_copy',
  avoid_emoji: 'allow_emoji',
  allow_emoji: 'avoid_emoji',
  prefer_direct_cta: 'prefer_soft_cta',
  prefer_soft_cta: 'prefer_direct_cta',
  prefer_local_targeting: 'prefer_broad_targeting',
  prefer_broad_targeting: 'prefer_local_targeting',
  prefer_single_variant: 'prefer_multiple_variants',
  prefer_multiple_variants: 'prefer_single_variant',
};

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const DIRECT_CTAS = new Set<string>(['shop_now', 'sign_up', 'contact_us', 'send_message']);
const SOFT_CTAS = new Set<string>(['learn_more', 'no_button']);

const charLen = (value: string): number => Array.from(value.trim()).length;

function averageLength(values: readonly string[]): number | null {
  const nonEmpty = values.map((v) => charLen(v)).filter((n) => n > 0);
  if (nonEmpty.length === 0) return null;
  return Math.round(nonEmpty.reduce((sum, n) => sum + n, 0) / nonEmpty.length);
}

export interface AdStyleComparablePlan {
  objective?: string | undefined;
  targeting?: {
    locations?: readonly { country: string; region?: string | null | undefined }[] | undefined;
    ageMin?: number | undefined;
    ageMax?: number | undefined;
    interests?: readonly string[] | undefined;
  } | null | undefined;
  variants?: readonly {
    headline: string;
    primaryText: string;
    callToAction: string;
  }[] | undefined;
}

function hasEmojiInVariants(variants: NonNullable<AdStyleComparablePlan['variants']>): boolean {
  return variants.some((v) => EMOJI_RE.test(v.headline) || EMOJI_RE.test(v.primaryText));
}

function hasRegionalLocation(plan: AdStyleComparablePlan): boolean {
  return (plan.targeting?.locations ?? []).some((loc) => typeof loc.region === 'string' && loc.region.trim() !== '');
}

function ageSpanOf(plan: AdStyleComparablePlan): number | null {
  const min = plan.targeting?.ageMin;
  const max = plan.targeting?.ageMax;
  if (typeof min !== 'number' || typeof max !== 'number' || max < min) return null;
  return max - min + 1;
}

/**
 * Deterministically derives bounded, closed-vocabulary ad-draft preference hints from the structural
 * delta between an Uy-drafted campaign plan (`before`) and a human member's edited plan (`after`).
 * NEVER extracts or copies raw customer text, prices, phone numbers, email addresses, URLs, or free-form strings.
 */
export function deriveAdStyleHintsFromEdit(before: AdStyleComparablePlan, after: AdStyleComparablePlan): AdsStyleHint[] {
  const hints: AdsStyleHint[] = [];
  const push = (hint: AdsStyleHint) => {
    if (!hints.includes(hint) && hints.length < ADS_STYLE_HINTS_MAX) hints.push(hint);
  };

  const beforeVariants = before.variants ?? [];
  const afterVariants = after.variants ?? [];

  if (beforeVariants.length > 0 && afterVariants.length > 0) {
    // 1. Headline length shift
    const beforeHeadlineAvg = averageLength(beforeVariants.map((v) => v.headline));
    const afterHeadlineAvg = averageLength(afterVariants.map((v) => v.headline));
    if (beforeHeadlineAvg !== null && afterHeadlineAvg !== null) {
      if (
        beforeHeadlineAvg - afterHeadlineAvg >= 6 &&
        (afterHeadlineAvg <= 30 || afterHeadlineAvg <= Math.floor(beforeHeadlineAvg * 0.75))
      ) {
        push('prefer_short_headlines');
      } else if (
        afterHeadlineAvg - beforeHeadlineAvg >= 10 &&
        afterHeadlineAvg >= Math.ceil(beforeHeadlineAvg * 1.3)
      ) {
        push('prefer_detailed_headlines');
      }
    }

    // 2. Primary copy length shift
    const beforeBodyAvg = averageLength(beforeVariants.map((v) => v.primaryText));
    const afterBodyAvg = averageLength(afterVariants.map((v) => v.primaryText));
    if (beforeBodyAvg !== null && afterBodyAvg !== null) {
      if (beforeBodyAvg >= 50 && beforeBodyAvg - afterBodyAvg >= 20 && afterBodyAvg <= Math.floor(beforeBodyAvg * 0.75)) {
        push('prefer_concise_copy');
      } else if (beforeBodyAvg >= 30 && afterBodyAvg - beforeBodyAvg >= 30 && afterBodyAvg >= Math.ceil(beforeBodyAvg * 1.35)) {
        push('prefer_detailed_copy');
      }
    }

    // 3. Emoji usage shift
    const beforeEmoji = hasEmojiInVariants(beforeVariants);
    const afterEmoji = hasEmojiInVariants(afterVariants);
    if (beforeEmoji && !afterEmoji) {
      push('avoid_emoji');
    } else if (!beforeEmoji && afterEmoji) {
      push('allow_emoji');
    }

    // 4. Call-to-action shift (primary variant)
    const beforeCta = beforeVariants[0]?.callToAction;
    const afterCta = afterVariants[0]?.callToAction;
    if (afterCta === 'send_message' && beforeCta !== 'send_message') {
      push('prefer_messenger_cta');
    } else if (beforeCta && afterCta && beforeCta !== afterCta) {
      if (DIRECT_CTAS.has(afterCta) && !DIRECT_CTAS.has(beforeCta)) {
        push('prefer_direct_cta');
      } else if (SOFT_CTAS.has(afterCta) && DIRECT_CTAS.has(beforeCta)) {
        push('prefer_soft_cta');
      }
    }

    // 5. Variant count preference shift
    if (beforeVariants.length >= 2 && afterVariants.length === 1) {
      push('prefer_single_variant');
    } else if (beforeVariants.length === 1 && afterVariants.length >= 2) {
      push('prefer_multiple_variants');
    }
  }

  // Objective switched explicitly to Messenger
  if (after.objective === 'messenger' && before.objective !== 'messenger') {
    push('prefer_messenger_cta');
  }

  // 6. Location granularity & age span targeting shifts
  const beforeRegional = hasRegionalLocation(before);
  const afterRegional = hasRegionalLocation(after);
  if (!beforeRegional && afterRegional) {
    push('prefer_local_targeting');
  } else if (beforeRegional && !afterRegional) {
    push('prefer_broad_targeting');
  } else {
    const beforeSpan = ageSpanOf(before);
    const afterSpan = ageSpanOf(after);
    if (beforeSpan !== null && afterSpan !== null && afterSpan - beforeSpan >= 10) {
      push('prefer_broad_targeting');
    }
  }

  // 7. Interest list trimming
  const beforeInterests = (before.targeting?.interests ?? []).filter((i) => i.trim() !== '');
  const afterInterests = (after.targeting?.interests ?? []).filter((i) => i.trim() !== '');
  if (
    (beforeInterests.length >= 3 && afterInterests.length <= beforeInterests.length - 2) ||
    (beforeInterests.length >= 2 && afterInterests.length === 0)
  ) {
    push('prefer_minimal_interests');
  }

  return hints.slice(0, ADS_STYLE_HINTS_MAX);
}

/** Prepends newest unique hints, drops superseded opposites, and caps at ADS_STYLE_HINTS_MAX (8). */
export function mergeAdStyleHints(
  existing: readonly AdsStyleHint[],
  incoming: readonly AdsStyleHint[],
): AdsStyleHint[] {
  const merged: AdsStyleHint[] = [];
  const blocked = new Set<AdsStyleHint>();
  for (const hint of [...incoming, ...existing]) {
    if (merged.includes(hint) || blocked.has(hint)) continue;
    merged.push(hint);
    const opp = OPPOSITE_HINT[hint];
    if (opp) blocked.add(opp);
    if (merged.length >= ADS_STYLE_HINTS_MAX) break;
  }
  return merged;
}
