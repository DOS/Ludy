// SPDX-License-Identifier: AGPL-3.0-only
// The documents bound of the aging readers with the invoices behind an opening balance (#6898): the bound (CASH_FORECAST_DOCUMENTS_MAX) is shared with the invoices of the books, the opening invoices take the room that is
// left after them, and one row more than the room, read to tell, means the bound was hit (the callers then answer `truncated`). The helpers are the arithmetic loadCustomers and purchaseDocuments use.
import { describe, expect, it } from 'vitest';
import { openingRoom, withinRoom } from '../src/opening-invoice-documents.ts';

describe('openingRoom', () => {
  it('is what the bound leaves after the invoices of the books, never below zero', () => {
    expect(openingRoom(10, 0)).toBe(10);
    expect(openingRoom(10, 7)).toBe(3);
    expect(openingRoom(10, 10)).toBe(0);
    expect(openingRoom(10, 11)).toBe(0);
  });
});

describe('withinRoom', () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => i);

  it('keeps every row and reports no hit while the rows fit the room, the room being filled exactly included', () => {
    expect(withinRoom(rows(2), 3)).toEqual({ kept: [0, 1], hit: false });
    expect(withinRoom(rows(3), 3)).toEqual({ kept: [0, 1, 2], hit: false });
    expect(withinRoom([], 0)).toEqual({ kept: [], hit: false });
  });

  it('opening rows alone at the bound: one row more than the room is a hit, and only the room is kept', () => {
    // Bound 3, no invoice of the books: room 3, four rows read (the room plus one).
    expect(withinRoom(rows(4), openingRoom(3, 0))).toEqual({ kept: [0, 1, 2], hit: true });
  });

  it('opening rows with the invoices of the books reaching the bound together: a hit', () => {
    // Bound 3, two invoices of the books: room 1, two opening rows read.
    expect(withinRoom(rows(2), openingRoom(3, 2))).toEqual({ kept: [0], hit: true });
    // The books alone fill the bound and an opening row exists: room 0, one row read, a hit with nothing kept.
    expect(withinRoom(rows(1), openingRoom(3, 3))).toEqual({ kept: [], hit: true });
    // The books fill the bound and no opening row exists: no hit.
    expect(withinRoom([], openingRoom(3, 3))).toEqual({ kept: [], hit: false });
  });
});
