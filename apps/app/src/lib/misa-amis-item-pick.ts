// SPDX-License-Identifier: AGPL-3.0-only
// Picking the default item of a MISA connection from the catalogue's items (#4153): the pure parts of the picker. The list is the worker's answer (at most 300 active entries, code and name) held only in the
// picker's own state; the search below runs over those entries in the browser.
import type { MisaAmisItemEntry } from '@ludy/kernel-contract';

// The screen asks the worker and then reads the answer every two seconds, for a minute at most.
export const ITEM_PICK_POLL_MS = 2000;
export const ITEM_PICK_POLL_MAX_MS = 60 * 1000;

/** A text as the search reads it: the Vietnamese tone and shape marks (and đ) taken off, lower case, one space between words, so "ca phe" finds "Cà phê". */
export function foldSearch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/gu, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** The entries whose code or name holds the typed text; all of them while nothing is typed. */
export function filterItems(items: readonly MisaAmisItemEntry[], typed: string): MisaAmisItemEntry[] {
  const wanted = foldSearch(typed);
  if (wanted === '') return [...items];
  return items.filter((item) => foldSearch(item.code).includes(wanted) || (item.name !== null && foldSearch(item.name).includes(wanted)));
}
