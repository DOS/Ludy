// SPDX-License-Identifier: AGPL-3.0-only
// The zone the morning notice's sweep serves (#7312): the database's own spelling of the member's zone, or none.
import { describe, expect, it } from 'vitest';
import { servedZone } from '../src/morning.ts';

const LISTED = ['Asia/Ho_Chi_Minh', 'America/New_York', 'Europe/London', 'UTC', 'Etc/GMT+5'];

describe('servedZone', () => {
  it('takes a name the database lists as it is', () => {
    for (const name of LISTED) expect(servedZone(name, LISTED), name).toBe(name);
  });

  it('returns the database spelling for a name that differs in letter case only, as the sweep matches exactly', () => {
    expect(servedZone('asia/ho_chi_minh', LISTED)).toBe('Asia/Ho_Chi_Minh');
    expect(servedZone('AMERICA/NEW_YORK', LISTED)).toBe('America/New_York');
    expect(servedZone('utc', LISTED)).toBe('UTC');
    expect(servedZone('etc/gmt+5', LISTED)).toBe('Etc/GMT+5');
  });

  it('prefers the exact spelling when the list holds two that differ in case', () => {
    expect(servedZone('Etc/UTC', ['etc/utc', 'Etc/UTC'])).toBe('Etc/UTC');
  });

  it('returns null for a zone the database does not list, however it is spelled', () => {
    expect(servedZone('Europe/Kyiv', LISTED)).toBeNull();
    expect(servedZone('Asia/Saigon ', LISTED)).toBeNull();
    expect(servedZone('', LISTED)).toBeNull();
    expect(servedZone('Asia/Ho_Chi_Minh', [])).toBeNull();
  });
});
