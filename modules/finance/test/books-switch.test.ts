// SPDX-License-Identifier: AGPL-3.0-only
// The state of an entity's books switch (issue #1403, slice B1, #5309): what is in force, a choice for a year to come, why a switch is not offered, and the first fiscal-year start it can start from.
import { describe, expect, it } from 'vitest';
import { firstFiscalYearStartAfter, switchState, type SwitchFacts } from '../src/domain/books-switch.ts';

const facts = (over: Partial<SwitchFacts> = {}): SwitchFacts => ({
  today: '2026-11-28',
  fiscalYearEndMonth: 12,
  rows: [],
  lastOrdinaryDate: null,
  openingEntries: [],
  ...over,
});

describe('switchState', () => {
  it('offers 1 January 2026 to an entity with no entries and no row, on TT133', () => {
    expect(switchState(facts())).toEqual({
      regime: 'tt133',
      chartVersion: '2026.1',
      since: null,
      scheduled: null,
      nextSwitchDate: '2026-01-01',
      nextSwitchRegime: 'tt99',
      blockers: [],
    });
  });

  it('offers the 1 January after the last entry, and says why earlier years are not offered', () => {
    expect(switchState(facts({ lastOrdinaryDate: '2026-11-20' }))).toMatchObject({
      nextSwitchDate: '2027-01-01',
      nextSwitchRegime: 'tt99',
      blockers: [{ code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: '2026-11-20', nextSwitchDate: '2027-01-01' }],
    });
    // An entry on 1 January itself is on the date the row would start: the year after.
    expect(switchState(facts({ lastOrdinaryDate: '2027-01-01' })).nextSwitchDate).toBe('2028-01-01');
    // An entry before 2026 does not hold back 2026 and offers no blocker.
    expect(switchState(facts({ lastOrdinaryDate: '2025-12-31' }))).toMatchObject({ nextSwitchDate: '2026-01-01', nextSwitchRegime: 'tt99', blockers: [] });
  });

  it('names a 31 December opening entry that keeps 1 January from being chosen, reversed or not, and the next free year', () => {
    const opening = { id: '11111111-1111-4111-8111-111111111111', entryDate: '2026-12-31' };
    for (const reversed of [false, true]) {
      const state = switchState(facts({ openingEntries: [{ ...opening, reversed }] }));
      expect(state.nextSwitchDate).toBe('2028-01-01');
      expect(state.nextSwitchRegime).toBe('tt99');
      expect(state.blockers).toEqual([
        { code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: '2027-01-01', nextSwitchDate: '2028-01-01' },
        { code: 'OPENING_ENTRY_BLOCKS', entryId: opening.id, entryDate: '2026-12-31', reversed, nextSwitchDate: '2028-01-01' },
      ]);
    }
  });

  it('does not blame the opening entry when ordinary entries reach the year as well, or when it is not dated 31 December', () => {
    const opening = { id: '11111111-1111-4111-8111-111111111111', entryDate: '2026-12-31', reversed: false };
    expect(switchState(facts({ lastOrdinaryDate: '2027-03-05', openingEntries: [opening] })).blockers.map((b) => b.code)).toEqual(['ENTRIES_ON_OR_AFTER']);
    expect(switchState(facts({ openingEntries: [{ ...opening, entryDate: '2026-06-30' }] })).blockers.map((b) => b.code)).toEqual(['ENTRIES_ON_OR_AFTER']);
  });

  it('offers switching back to Circular 133 after at least one full annual accounting period under Circular 99 (#5310)', () => {
    const row = { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2026-01-01' };
    // With entries in 2026 (first TT99 year), the next fiscal year start 2027-01-01 completes 1 full annual period and is offered cleanly.
    expect(switchState(facts({ rows: [row], lastOrdinaryDate: '2026-06-15' }))).toEqual({
      regime: 'tt99',
      chartVersion: '2026.1',
      since: '2026-01-01',
      scheduled: null,
      nextSwitchDate: '2027-01-01',
      nextSwitchRegime: 'tt133',
      blockers: [],
    });
    // With no entries yet in 2026, MIN_PERIOD_REQUIRED explains why 2026-01-01 is not offered and 2027-01-01 is the earliest switchback date.
    expect(switchState(facts({ rows: [row] }))).toEqual({
      regime: 'tt99',
      chartVersion: '2026.1',
      since: '2026-01-01',
      scheduled: null,
      nextSwitchDate: '2027-01-01',
      nextSwitchRegime: 'tt133',
      blockers: [{ code: 'MIN_PERIOD_REQUIRED', regime: 'tt99', effectiveFrom: '2026-01-01', earliestSwitchDate: '2027-01-01', nextSwitchDate: '2027-01-01' }],
    });
    // TT99 starting 2027-01-01 with entries only in 2026 cannot switch back in 2027-01-01; earliest is 2028-01-01 with MIN_PERIOD_REQUIRED.
    const row2027 = { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2027-01-01' };
    expect(switchState(facts({ today: '2027-02-01', rows: [row2027], lastOrdinaryDate: '2026-11-20' }))).toMatchObject({
      regime: 'tt99',
      since: '2027-01-01',
      nextSwitchDate: '2028-01-01',
      nextSwitchRegime: 'tt133',
      blockers: [{ code: 'MIN_PERIOD_REQUIRED', regime: 'tt99', effectiveFrom: '2027-01-01', earliestSwitchDate: '2028-01-01', nextSwitchDate: '2028-01-01' }],
    });
    // Entries in 2027 after a 2026 TT99 start push switchback to 2028-01-01 via ENTRIES_ON_OR_AFTER (no MIN_PERIOD_REQUIRED).
    expect(switchState(facts({ today: '2027-03-01', rows: [row], lastOrdinaryDate: '2027-02-01' }))).toMatchObject({
      regime: 'tt99',
      since: '2026-01-01',
      nextSwitchDate: '2028-01-01',
      nextSwitchRegime: 'tt133',
      blockers: [{ code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: '2027-02-01', nextSwitchDate: '2028-01-01' }],
    });
    // An opening entry dated 2026-12-31 under a 2026 TT99 row blocks 2027-01-01 switchback and pushes to 2028-01-01.
    const opening = { id: '33333333-3333-4333-8333-333333333333', entryDate: '2026-12-31', reversed: false };
    expect(switchState(facts({ today: '2026-12-31', rows: [row], openingEntries: [opening] }))).toMatchObject({
      nextSwitchDate: '2028-01-01',
      nextSwitchRegime: 'tt133',
      blockers: [
        { code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: '2027-01-01', nextSwitchDate: '2028-01-01' },
        { code: 'OPENING_ENTRY_BLOCKS', entryId: opening.id, entryDate: '2026-12-31', reversed: false, nextSwitchDate: '2028-01-01' },
      ],
    });
  });

  it('supports non-December fiscal years: offers the first fiscal-year start on or after 2026-01-01 and handles entries and opening entries on the day before', () => {
    // Fiscal year ending March (starts 1 April): earliest TT99 fiscal year is 2026-04-01.
    expect(switchState(facts({ fiscalYearEndMonth: 3 }))).toEqual({
      regime: 'tt133',
      chartVersion: '2026.1',
      since: null,
      scheduled: null,
      nextSwitchDate: '2026-04-01',
      nextSwitchRegime: 'tt99',
      blockers: [],
    });
    // Entries before 2026-04-01 do not hold back 2026-04-01 and emit no blocker.
    expect(switchState(facts({ fiscalYearEndMonth: 3, lastOrdinaryDate: '2026-03-31' }))).toMatchObject({
      nextSwitchDate: '2026-04-01',
      nextSwitchRegime: 'tt99',
      blockers: [],
    });
    // An ordinary entry on or after 2026-04-01 pushes to 2027-04-01; an entry in early 2027 (before April 1) stays before 2027-04-01.
    expect(switchState(facts({ fiscalYearEndMonth: 3, lastOrdinaryDate: '2026-04-01' }))).toMatchObject({
      nextSwitchDate: '2027-04-01',
      nextSwitchRegime: 'tt99',
      blockers: [{ code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: '2026-04-01', nextSwitchDate: '2027-04-01' }],
    });
    expect(switchState(facts({ fiscalYearEndMonth: 3, lastOrdinaryDate: '2027-03-31' })).nextSwitchDate).toBe('2027-04-01');
    expect(switchState(facts({ fiscalYearEndMonth: 3, lastOrdinaryDate: '2027-04-01' })).nextSwitchDate).toBe('2028-04-01');

    // Non-December TT99 switchback (March FY: 2026-04-01 -> 2027-04-01).
    expect(
      switchState(facts({ today: '2027-02-01', fiscalYearEndMonth: 3, rows: [{ regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2026-04-01' }], lastOrdinaryDate: '2026-05-01' })),
    ).toEqual({
      regime: 'tt99',
      chartVersion: '2026.1',
      since: '2026-04-01',
      scheduled: null,
      nextSwitchDate: '2027-04-01',
      nextSwitchRegime: 'tt133',
      blockers: [],
    });

    // An opening entry dated 31 March (day before 1 April), reversed or not, blocks that 1 April.
    const opening = { id: '22222222-2222-4222-8222-222222222222', entryDate: '2026-03-31' };
    for (const reversed of [false, true]) {
      const state = switchState(facts({ fiscalYearEndMonth: 3, openingEntries: [{ ...opening, reversed }] }));
      expect(state.nextSwitchDate).toBe('2027-04-01');
      expect(state.blockers).toEqual([
        { code: 'ENTRIES_ON_OR_AFTER', lastEntryDate: '2026-04-01', nextSwitchDate: '2027-04-01' },
        { code: 'OPENING_ENTRY_BLOCKS', entryId: opening.id, entryDate: '2026-03-31', reversed, nextSwitchDate: '2027-04-01' },
      ]);
    }

    // A 31 December opening entry under a March fiscal year is not on the day before a fiscal-year start, so it does not raise OPENING_ENTRY_BLOCKS.
    expect(
      switchState(facts({ fiscalYearEndMonth: 3, openingEntries: [{ ...opening, entryDate: '2026-12-31', reversed: false }] })).blockers.map((b) => b.code),
    ).toEqual(['ENTRIES_ON_OR_AFTER']);

    // Fiscal years ending in January (starts Feb 1), June (starts Jul 1), September (starts Oct 1).
    expect(firstFiscalYearStartAfter(null, 1)).toBe('2026-02-01');
    expect(firstFiscalYearStartAfter('2026-01-31', 1)).toBe('2026-02-01');
    expect(firstFiscalYearStartAfter('2026-02-01', 1)).toBe('2027-02-01');
    expect(firstFiscalYearStartAfter(null, 6)).toBe('2026-07-01');
    expect(firstFiscalYearStartAfter('2026-06-30', 6)).toBe('2026-07-01');
    expect(firstFiscalYearStartAfter('2026-07-01', 6)).toBe('2027-07-01');
    expect(firstFiscalYearStartAfter(null, 9)).toBe('2026-10-01');
    expect(firstFiscalYearStartAfter('2026-09-30', 9)).toBe('2026-10-01');
    expect(firstFiscalYearStartAfter('2026-10-01', 9)).toBe('2027-10-01');

    // Scheduled non-December choice cancellability with an opening entry on the preceding day.
    const scheduledRow = { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2027-04-01' };
    expect(switchState(facts({ fiscalYearEndMonth: 3, rows: [scheduledRow], lastOrdinaryDate: '2027-03-31' })).scheduled?.cancellable).toBe(true);
    expect(switchState(facts({ fiscalYearEndMonth: 3, rows: [scheduledRow], openingEntries: [{ ...opening, entryDate: '2027-03-31', reversed: false }] })).scheduled?.cancellable).toBe(false);
  });

  it('shows a choice for a year to come (both directions), whether it can still be taken back, and enforces 1-year minimum after an explicit TT133 switchback (#5310)', () => {
    const row = { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2027-01-01' };
    expect(switchState(facts({ rows: [row], lastOrdinaryDate: '2026-11-20' }))).toMatchObject({
      regime: 'tt133',
      since: null,
      scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: true },
      nextSwitchDate: null,
      nextSwitchRegime: null,
      blockers: [{ code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' }],
    });
    expect(switchState(facts({ today: '2026-12-30', rows: [row], lastOrdinaryDate: '2026-12-31', openingEntries: [] })).scheduled?.cancellable).toBe(true);
    // An opening entry dated 31 December is counted under 1 January: the choice is already used.
    expect(switchState(facts({ rows: [row], openingEntries: [{ id: '11111111-1111-4111-8111-111111111111', entryDate: '2026-12-31', reversed: true }] })).scheduled?.cancellable).toBe(false);
    expect(switchState(facts({ rows: [row], lastOrdinaryDate: '2027-01-02' })).scheduled?.cancellable).toBe(false);

    // Scheduled TT133 switchback while TT99 is in force.
    const switchbackRows = [
      { regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2026-01-01' },
      { regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2027-01-01' },
    ];
    expect(switchState(facts({ today: '2026-11-28', rows: switchbackRows, lastOrdinaryDate: '2026-10-15' }))).toEqual({
      regime: 'tt99',
      chartVersion: '2026.1',
      since: '2026-01-01',
      scheduled: { regime: 'tt133', effectiveFrom: '2027-01-01', cancellable: true },
      nextSwitchDate: null,
      nextSwitchRegime: null,
      blockers: [],
    });
    // An opening entry on 2026-12-31 counts under 2027-01-01 and locks the scheduled TT133 switchback.
    expect(
      switchState(facts({ today: '2026-12-31', rows: switchbackRows, openingEntries: [{ id: '44444444-4444-4444-8444-444444444444', entryDate: '2026-12-31', reversed: false }] })).scheduled,
    ).toEqual({ regime: 'tt133', effectiveFrom: '2027-01-01', cancellable: false });

    // Once the TT133 switchback is in force (today >= 2027-01-01), switching back to TT99 also obeys the 1-year minimum.
    expect(switchState(facts({ today: '2027-02-01', rows: switchbackRows, lastOrdinaryDate: '2026-12-01' }))).toEqual({
      regime: 'tt133',
      chartVersion: '2026.1',
      since: '2027-01-01',
      scheduled: null,
      nextSwitchDate: '2028-01-01',
      nextSwitchRegime: 'tt99',
      blockers: [{ code: 'MIN_PERIOD_REQUIRED', regime: 'tt133', effectiveFrom: '2027-01-01', earliestSwitchDate: '2028-01-01', nextSwitchDate: '2028-01-01' }],
    });

    // When multiple future rows exist, scheduled names the earliest upcoming switch and marks it non-cancellable (a later row blocks cancel).
    expect(switchState(facts({ today: '2026-11-28', rows: [{ regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2027-01-01' }, { regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2028-01-01' }] }))).toEqual({
      regime: 'tt133',
      chartVersion: '2026.1',
      since: null,
      scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: false },
      nextSwitchDate: null,
      nextSwitchRegime: null,
      blockers: [{ code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' }],
    });

    // A baseline TT133 row with no preceding TT99 row does not impose a 1-year minimum on switching to TT99.
    expect(switchState(facts({ today: '2026-02-01', rows: [{ regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2026-01-01' }] }))).toMatchObject({
      regime: 'tt133',
      since: '2026-01-01',
      nextSwitchDate: '2026-01-01',
      nextSwitchRegime: 'tt99',
      blockers: [],
    });
  });
});
