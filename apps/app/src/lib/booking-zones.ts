// SPDX-License-Identifier: AGPL-3.0-only
// The time zones a visitor of the public booking page can read the times in (#13817): the device's own zone first, then every zone
// the browser knows, found by place, old city name, the zone's name in the page's language ("Giờ Nhật Bản", "Pacific Time") or offset.
import { foldVietnameseText } from '@ludy/kernel-contract';
import type { Locale } from '../i18n/locale.ts';
import { isVietnamZone } from './booking.ts';
import { timeZones, zoneLabel } from './calendar.ts';

export interface ZoneChoice {
  zone: string;
  /** "Tokyo (GMT+9)", never the IANA name (#3646). */
  label: string;
}

// For a browser that cannot list its zones: one place for each common offset.
const COMMON_ZONES: readonly string[] = [
  'UTC', 'Pacific/Honolulu', 'America/Anchorage', 'America/Los_Angeles', 'America/Denver', 'America/Phoenix', 'America/Chicago', 'America/New_York', 'America/Toronto',
  'America/Halifax', 'America/Sao_Paulo', 'America/Argentina/Buenos_Aires', 'Atlantic/Azores', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Africa/Lagos',
  'Europe/Athens', 'Africa/Cairo', 'Africa/Johannesburg', 'Europe/Istanbul', 'Europe/Moscow', 'Africa/Nairobi', 'Asia/Dubai', 'Asia/Karachi', 'Asia/Kolkata',
  'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Jakarta', 'Asia/Singapore', 'Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Taipei', 'Australia/Perth', 'Asia/Seoul', 'Asia/Tokyo',
  'Australia/Adelaide', 'Australia/Brisbane', 'Australia/Sydney', 'Pacific/Auckland',
];

// A city whose name changed: browsers list the zone under one name and people search the other.
const RENAMED: readonly (readonly [string, string])[] = [
  ['Asia/Calcutta', 'Asia/Kolkata'],
  ['Asia/Katmandu', 'Asia/Kathmandu'],
  ['Asia/Rangoon', 'Asia/Yangon'],
  ['Europe/Kiev', 'Europe/Kyiv'],
];
const otherName = (zone: string): string => {
  if (isVietnamZone(zone)) return 'Ho Chi Minh Saigon Hanoi Vietnam';
  const pair = RENAMED.find((p) => p.includes(zone));
  return pair ? pair.join(' ') : '';
};

/** Every zone to pick from, `detected` (the device's own) first and each once. `vietnam` is the word for Vietnam in the page's language. */
export function zoneChoices(detected: string, vietnam: string, at: number): ZoneChoice[] {
  const listed = timeZones(detected);
  // timeZones() has Vietnam and the device's own zone at most when the browser lists none.
  const all = listed.length > 2 ? listed : [...listed, ...COMMON_ZONES];
  const ordered = listed.includes(detected) ? [detected, ...all] : all;
  return [...new Set(ordered)].map((zone) => ({ zone, label: zoneLabel(zone, vietnam, at) }));
}

const TAG: Record<Locale, string> = { vi: 'vi-VN', en: 'en-US' };
function longName(zone: string, locale: Locale, at: number): string {
  try {
    return new Intl.DateTimeFormat(TAG[locale], { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

/** What a search reads for each choice. Naming four hundred zones takes a moment, so it is made on the first search, not with the list. */
export function zoneSearchIndex(choices: readonly ZoneChoice[], locale: Locale, at: number): Map<string, string> {
  return new Map(choices.map((c) => [c.zone, foldVietnameseText(`${c.label} ${c.zone.replaceAll(/[/_]/g, ' ')} ${otherName(c.zone)} ${longName(c.zone, locale, at)}`)]));
}

// "gmt+1" is that offset, not the start of "gmt+10"; people also write it "UTC+1", "GMT +1" or "GMT+01:00", and "UTC" or "GMT+0" for the label's "(GMT)".
function holds(text: string, word: string): boolean {
  if (/^(utc|(gmt|utc)?[+-]00?(:00)?)$/.test(word)) return text.includes('(gmt)');
  const offset = word.replace(/^utc(?=[+-])/, 'gmt').replace(/([+-])0(?=\d)/, '$1').replace(/([+-]\d{1,2}):00$/, '$1');
  if (!/^(gmt)?[+-]\d{1,2}$/.test(offset)) return text.includes(offset);
  return text.includes(`${offset})`) || text.includes(`${offset}:`);
}

/** The choices that hold every word of the query, in any case and without needing the accents. */
export function searchZones(choices: readonly ZoneChoice[], index: ReadonlyMap<string, string>, query: string): ZoneChoice[] {
  const words = foldVietnameseText(query.replaceAll(/[/_]/g, ' ')).replace(/\b(utc|gmt)\s+(?=[+-]\d)/g, '$1').split(/\s+/).filter(Boolean);
  return choices.filter((c) => words.every((w) => holds(index.get(c.zone) ?? '', w)));
}
