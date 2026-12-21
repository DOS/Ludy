// SPDX-License-Identifier: AGPL-3.0-only
// The languages a member may translate a meeting into (E3, #3186): the picker's pure parts, shared by the summary card and the transcript panel and their tests.
import type { TranslationTarget } from '@ludy/kernel-contract';

const CONTROL_OR_INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
const MAX_RAW_TAG_LENGTH = 256;
const MAX_TAG_LENGTH = 64;
// Safe BCP-47 subset: 2-3 letter primary language, optional 4-letter script, optional 2-letter or 3-digit region, optional variant subtags.
const BCP47_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|\d{3}))?(?:-(?:[A-Za-z0-9]{5,8}|\d[A-Za-z0-9]{3}))*$/;

function normalizeTargetTag(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_RAW_TAG_LENGTH) return null;
  const cleaned = value.replace(CONTROL_OR_INVISIBLE_RE, '').trim();
  if (cleaned === '' || cleaned.length > MAX_TAG_LENGTH || !BCP47_TAG_RE.test(cleaned)) return null;
  return cleaned;
}

// The BCP 47 tag of a translated text, so a browser picks a font and line breaking for it: Chinese here is Simplified (the server asks the model for Simplified Chinese), the others are their own tags.
export function langTag(to: string): string {
  const normalized = normalizeTargetTag(to);
  if (normalized === null) return '';
  return normalized.toLowerCase() === 'zh' ? 'zh-Hans' : normalized;
}

// Whether a choice is worth showing: the status lists the other language of the pair and each language the deployment has switched on, so with only one there is nothing to pick (and the screens are as before the picker).
export function hasChoice(targets: readonly TranslationTarget[] | undefined): boolean {
  if (!Array.isArray(targets)) return false;
  const unique = new Set<string>();
  for (const entry of targets) {
    const normalized = normalizeTargetTag(entry);
    if (normalized !== null) {
      unique.add(normalized.toLowerCase());
      if (unique.size > 1) return true;
    }
  }
  return false;
}

// The target a screen asks for: what the member picked while the server still offers it, else none (the server then takes the other language of the pair).
export function pickedTarget(picked: TranslationTarget | undefined, targets: readonly TranslationTarget[] | undefined): TranslationTarget | undefined {
  if (typeof picked !== 'string' || !Array.isArray(targets)) return undefined;
  const normalizedPicked = normalizeTargetTag(picked);
  if (normalizedPicked === null) return undefined;
  const pickedKey = normalizedPicked.toLowerCase();
  for (const entry of targets) {
    const normalizedEntry = normalizeTargetTag(entry);
    if (normalizedEntry !== null && normalizedEntry.toLowerCase() === pickedKey) {
      return normalizedEntry as TranslationTarget;
    }
  }
  return undefined;
}
