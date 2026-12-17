// SPDX-License-Identifier: AGPL-3.0-only
// Shared internal bounds, Vietnamese normalization, and prompt-injection safety checks
// for @Vy project custom field and org meta field advisors.
import {
  hasAddress,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasNegativeNumberSign,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasPromptTagOrFenceLeak,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
} from './injection-guards.ts';

export const PROJECT_FIELD_MAX = 15;
export const PROJECT_FIELD_LABEL_MAX = 50;
export const PROJECT_FIELD_OPTION_LABEL_MAX = 60;
export const PROJECT_FIELD_OPTIONS_MAX = 30;
export const PROJECT_FIELD_OPTIONS_MAX_BYTES = 8192;
export const PROJECT_FIELD_TEXT_MAX = 500;
export const PROJECT_FIELD_AI_REASON_MAX = 240;

export const PROJECT_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
export const PROJECT_FIELD_OPTION_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const PROJECT_FIELD_DECIMAL_PATTERN = /^-?\d{1,14}(\.\d{1,4})?$/;
export const PROJECT_FIELD_CURRENCY_PATTERN = /^[A-Z]{3}$/;
export const PROJECT_FIELD_DEFAULT_CURRENCY = 'VND';

export const PROJECT_FIELD_OPTION_COLORS = [
  'neutral',
  'primary',
  'warning',
  'proposal',
  'success',
  'destructive',
  'label-red',
  'label-orange',
  'label-yellow',
  'label-green',
  'label-teal',
  'label-blue',
  'label-purple',
  'label-pink',
] as const;
export type ProjectFieldOptionColor = (typeof PROJECT_FIELD_OPTION_COLORS)[number];

export interface ProjectFieldOption {
  key: string;
  label: string;
  colorToken: ProjectFieldOptionColor;
}

export type ProjectFieldAiMode = 'ai' | 'deterministic';

export const PROJECT_FIELD_LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;

const MARKDOWN_OR_URL_RE = /(?:^#{1,6}\s|```|https?:\/\/|www\.)/iu;
const NON_ASCII_DIGIT_RE = /(?![0-9])\p{Nd}/u;

export function foldVietnamese(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

export function isSafeAdvisoryText(raw: string): boolean {
  if (hasInvisibleFormat(raw)) return false;
  if (hasPromptTagOrFenceLeak(raw) || hasPromptMarkupLeak(raw)) return false;
  if (MARKDOWN_OR_URL_RE.test(raw) || raw.includes('](')) return false;
  if (hasAutonomousActionDirective(raw)) return false;
  if (hasNegativeNumberSign(raw)) return false;
  if (NON_ASCII_DIGIT_RE.test(raw)) return false;
  if (hasUngroundedMoneyOrScaleWords(raw)) return false;
  if (hasUngroundedMoneyOrIdToken(raw, [])) return false;
  if (hasObfuscatedContactOrLink(raw) || hasAddress(raw)) return false;
  return true;
}

export function verifyFieldOptions(
  rawOptions:
    | ReadonlyArray<{
        key?: unknown;
        label?: unknown;
        colorToken?: ProjectFieldOptionColor | undefined;
      }>
    | null
    | undefined,
): 'skip' | 'poisoned' | ProjectFieldOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return 'skip';
  const optSeen = new Set<string>();
  const opts: ProjectFieldOption[] = [];
  for (const opt of rawOptions.slice(0, PROJECT_FIELD_OPTIONS_MAX)) {
    if (!opt || typeof opt.key !== 'string' || typeof opt.label !== 'string') return 'poisoned';
    if (!isSafeAdvisoryText(opt.label)) return 'poisoned';
    const optKey = opt.key.trim().toLowerCase();
    const optLabel = plainLine(opt.label, PROJECT_FIELD_OPTION_LABEL_MAX);
    if (!PROJECT_FIELD_OPTION_KEY_PATTERN.test(optKey) || !optLabel || optSeen.has(optKey)) continue;
    const colorToken: ProjectFieldOptionColor =
      opt.colorToken && PROJECT_FIELD_OPTION_COLORS.includes(opt.colorToken) ? opt.colorToken : 'neutral';
    const candidate = { key: optKey, label: optLabel, colorToken };
    const nextOpts = [...opts, candidate];
    const pgSerialized = `[${nextOpts
      .map(
        (o) =>
          `{"key": ${JSON.stringify(o.key)}, "label": ${JSON.stringify(o.label)}, "colorToken": ${JSON.stringify(o.colorToken)}}`,
      )
      .join(', ')}]`;
    if (new TextEncoder().encode(pgSerialized).length > PROJECT_FIELD_OPTIONS_MAX_BYTES) break;
    optSeen.add(optKey);
    opts.push(candidate);
  }
  return opts.length > 0 ? opts : 'skip';
}
