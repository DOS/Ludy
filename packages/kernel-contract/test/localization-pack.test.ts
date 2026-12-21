// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  countEffectiveLeaveWorkdays,
  isGlobalPack,
  isVietnamPack,
  listEffectiveHolidaysForYear,
} from '../src/index.ts';

describe('localization pack helpers (#11156)', () => {
  it('identifies global and vietnam packs from strings, camelCase objects, snake_case rows, and nullish values', () => {
    expect(isGlobalPack('global')).toBe(true);
    expect(isVietnamPack('global')).toBe(false);

    expect(isGlobalPack('vn')).toBe(false);
    expect(isVietnamPack('vn')).toBe(true);

    expect(isGlobalPack({ localizationPack: 'global' })).toBe(true);
    expect(isVietnamPack({ localizationPack: 'global' })).toBe(false);

    expect(isGlobalPack({ localization_pack: 'global' })).toBe(true);
    expect(isVietnamPack({ localization_pack: 'vn' })).toBe(true);

    expect(isGlobalPack(null)).toBe(false);
    expect(isVietnamPack(null)).toBe(true);
    expect(isGlobalPack(undefined)).toBe(false);
    expect(isVietnamPack(undefined)).toBe(true);
    expect(isGlobalPack({})).toBe(false);
    expect(isVietnamPack({})).toBe(true);
  });

  it('omits Vietnam statutory holiday defaults when includeVietnamDefaults is false', () => {
    const vnDefaults = listEffectiveHolidaysForYear(2026, []);
    expect(vnDefaults.some((h) => h.date === '2026-04-30' && h.source === 'statutory')).toBe(true);

    const globalNoOverrides = listEffectiveHolidaysForYear(2026, [], { includeVietnamDefaults: false });
    expect(globalNoOverrides).toEqual([]);

    const globalWithOverride = listEffectiveHolidaysForYear(
      2026,
      [{ id: 'ov-1', overrideDate: '2026-07-04', kind: 'holiday', label: 'Independence Day', note: null }],
      { includeVietnamDefaults: false },
    );
    expect(globalWithOverride).toHaveLength(1);
    expect(globalWithOverride[0]).toMatchObject({
      date: '2026-07-04',
      name: 'Independence Day',
      source: 'org_holiday',
    });

    // Leave workday calculation also respects includeVietnamDefaults=false (2026-04-30 is Thursday).
    expect(countEffectiveLeaveWorkdays('2026-04-30', '2026-04-30', [], 'mon_fri', true).workdays).toBe(0);
    expect(countEffectiveLeaveWorkdays('2026-04-30', '2026-04-30', [], 'mon_fri', false).workdays).toBe(1);
  });
});
