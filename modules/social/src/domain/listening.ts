// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic VN + EN social listening & review classifier (#9894).
// Pure functions only: works identically with AI off, never reads DB or network.
import type { SocialListeningSentiment } from '@ludy/kernel-contract';

const COMBINING_MARKS = /[\u0300-\u036f]/g;
const NON_WORD = /[^a-z0-9\s]+/g;
const WHITESPACE = /\s+/g;

export function foldListeningText(value: string): string {
  return value
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(NON_WORD, ' ')
    .replace(WHITESPACE, ' ')
    .trim();
}

const CRISIS_TERMS: readonly string[] = [
  'lua dao',
  'tay chay',
  'boc phot',
  'ngo doc',
  'bao cong an',
  'kien cao',
  'khoi kien',
  'ro ri du lieu',
  'mat tien oan',
  'scam',
  'fraud',
  'boycott',
  'lawsuit',
  'food poisoning',
  'product recall',
  'data breach',
];

const NEGATIVE_TERMS: readonly string[] = [
  'that vong',
  'kem chat luong',
  'rat te',
  'qua te',
  'thai do kem',
  'khong tra loi',
  'hoan tien',
  'huy don',
  'giao cham',
  'giao sai',
  'bi hong',
  'bi loi',
  'hang gia',
  'hang nhai',
  'dich vu te',
  'khong bao gio quay lai',
  'terrible',
  'horrible',
  'worst',
  'broken',
  'refund',
  'rude',
  'disappointed',
  'poor quality',
  'never again',
  'awful',
  'unacceptable',
];

const POSITIVE_TERMS: readonly string[] = [
  'tuyet voi',
  'rat tot',
  'hai long',
  'ung ho',
  'nhiet tinh',
  'xuat sac',
  'chat luong tot',
  'nhanh chong',
  'de thuong',
  'chu dao',
  'cam on',
  '5 sao',
  'excellent',
  'amazing',
  'great service',
  'love it',
  'awesome',
  'highly recommend',
  '5 stars',
  'thank you',
  'wonderful',
];

function containsPhrase(foldedHaystack: string, foldedNeedle: string): boolean {
  if (!foldedNeedle) return false;
  return ` ${foldedHaystack} `.includes(` ${foldedNeedle} `);
}

export interface ListeningClassifyInput {
  title?: string | null;
  body: string;
  rating?: number | null;
  keywords?: readonly string[];
  negativeKeywords?: readonly string[];
}

export interface ListeningClassifyResult {
  sentiment: SocialListeningSentiment;
  matchedKeywords: string[];
  isUrgent: boolean;
  isNegativeOrUrgent: boolean;
}

export function classifyListeningItem(input: ListeningClassifyInput): ListeningClassifyResult {
  const combined = [input.title ?? '', input.body].filter(Boolean).join(' ');
  const folded = foldListeningText(combined);

  const matchedSet = new Set<string>();
  const matchedNegativeCustom: string[] = [];

  for (const kw of input.keywords ?? []) {
    const trimmed = kw.trim();
    if (!trimmed) continue;
    const f = foldListeningText(trimmed);
    if (f && containsPhrase(folded, f)) matchedSet.add(trimmed);
  }
  for (const kw of input.negativeKeywords ?? []) {
    const trimmed = kw.trim();
    if (!trimmed) continue;
    const f = foldListeningText(trimmed);
    if (f && containsPhrase(folded, f)) {
      matchedSet.add(trimmed);
      matchedNegativeCustom.push(trimmed);
    }
  }

  let crisisHits = 0;
  for (const term of CRISIS_TERMS) {
    if (containsPhrase(folded, term)) crisisHits++;
  }

  let negativeHits = 0;
  for (const term of NEGATIVE_TERMS) {
    if (containsPhrase(folded, term)) negativeHits++;
  }

  let positiveHits = 0;
  for (const term of POSITIVE_TERMS) {
    if (containsPhrase(folded, term)) positiveHits++;
  }

  const rating = input.rating ?? null;
  let sentiment: SocialListeningSentiment;
  if (crisisHits > 0 || rating === 1 || (rating === 2 && (matchedNegativeCustom.length > 0 || negativeHits > 0))) {
    sentiment = 'urgent_complaint';
  } else if (matchedNegativeCustom.length > 0 || (rating !== null && rating <= 2) || (negativeHits > 0 && negativeHits >= positiveHits)) {
    sentiment = 'negative';
  } else if ((rating !== null && rating >= 4 && negativeHits === 0) || (positiveHits > 0 && negativeHits === 0)) {
    sentiment = 'positive';
  } else {
    sentiment = 'neutral';
  }

  const matchedKeywords = [...matchedSet].slice(0, 20);
  const isUrgent = sentiment === 'urgent_complaint';
  const isNegativeOrUrgent = sentiment === 'negative' || sentiment === 'urgent_complaint';
  return { sentiment, matchedKeywords, isUrgent, isNegativeOrUrgent };
}

export function maskSecretHint(secret: string): string {
  const clean = secret.trim();
  if (clean.length <= 4) return '****';
  return `...${clean.slice(-4)}`;
}

export function sanitizeListeningUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 2000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function isListeningSpike(negativeCount24h: number, spikeThreshold: number): boolean {
  return spikeThreshold >= 1 && negativeCount24h >= spikeThreshold;
}
