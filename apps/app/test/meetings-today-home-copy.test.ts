// SPDX-License-Identifier: AGPL-3.0-only
// The words of Meetings' items on Home's "Hôm nay cần bạn" (#5978): every message key `meetings.today.home` uses has a clean Vietnamese and English text under `today.items.meetings`, the numbers and the clock
// time it is given appear in the text, the singular and plural read right in English, and the command label of the read exists in both catalogs. No coworker's name and no dash in the copy.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { translatorFor } from '../src/i18n/runtime.ts';

const TITLES: Array<{ key: string; params: Record<string, string | number> }> = [
  { key: 'meetings.draftsWaiting', params: { count: 2 } },
  { key: 'meetings.unrecordedEvents', params: { count: 3 } },
  { key: 'meetings.nextToday', params: { time: '15:00', count: 2 } },
];

// The keys the read really writes, from its source: a key added there without copy here fails this test.
function keysReferencedByTheRead(): string[] {
  const src = readFileSync(fileURLToPath(new URL('../../../modules/meetings/src/today-home.ts', import.meta.url)), 'utf8');
  const found = new Set<string>();
  const re = /key:\s*'(meetings\.[a-zA-Z0-9]+)'/g;
  for (let m = re.exec(src); m !== null; m = re.exec(src)) found.add(m[1]!);
  return [...found].sort();
}

type Say = (key: string, values?: Record<string, string | number>) => string;

describe('Meetings on Home Today: the copy', () => {
  it('has clean Vietnamese and English text for every key the read uses, with its numbers in it', () => {
    expect(keysReferencedByTheRead()).toEqual(TITLES.map((t) => t.key).sort());
    const viMap = viCatalog.today.items.meetings as Record<string, string>;
    const enMap = en.today.items.meetings as Record<string, string>;
    for (const { key, params } of TITLES) {
      const sub = key.slice('meetings.'.length);
      expect(typeof viMap[sub], key).toBe('string');
      expect(typeof enMap[sub], key).toBe('string');
      for (const locale of ['vi', 'en'] as const) {
        const rendered = (translatorFor(locale) as unknown as Say)(`today.items.${key}`, params);
        expect(rendered.length).toBeGreaterThan(0);
        expect(rendered).not.toContain('{');
        expect(rendered).not.toMatch(/[\u2014\u2013]/u);
        expect(rendered).not.toMatch(/\b(Vy|Ly|Dy|Uy)\b/u);
        for (const value of Object.values(params)) expect(rendered, `${locale} ${key}`).toContain(String(value));
      }
    }
  });

  it('reads right in the singular and the plural in English', () => {
    const say = translatorFor('en') as unknown as Say;
    expect(say('today.items.meetings.draftsWaiting', { count: 1 })).toContain('1 set of draft minutes is waiting');
    expect(say('today.items.meetings.draftsWaiting', { count: 2 })).toContain('2 sets of draft minutes are waiting');
    expect(say('today.items.meetings.unrecordedEvents', { count: 1 })).toContain('1 meeting in your calendar today has nothing recorded');
    expect(say('today.items.meetings.unrecordedEvents', { count: 4 })).toContain('4 meetings in your calendar today have nothing recorded');
  });

  it('labels the read in both catalogs', () => {
    expect((en.commands.meetings.today as Record<string, string>).home?.length).toBeGreaterThan(0);
    expect((viCatalog.commands.meetings.today as Record<string, string>).home?.length).toBeGreaterThan(0);
  });
});
