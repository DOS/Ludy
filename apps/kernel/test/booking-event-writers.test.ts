// SPDX-License-Identifier: AGPL-3.0-only
// Who writes the events a visitor's booking page starts (#2139): the public-booking definers alone. The live calendar check
// runs for these events (the queue crm-booking-live), so a new writer would be a new way to make the worker call a provider.
// The sources are read as text: no database.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const EVENTS = ['crm.booking.requested', 'crm.booking.manage_requested'];

function files(dir: string, keep: (name: string) => boolean): string[] {
  // Sorted: readdir's order is the file system's and the runtime's, and the migrations are read in version order.
  return readdirSync(join(ROOT, dir)).sort().flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return [];
    const path = join(dir, name);
    return statSync(join(ROOT, path)).isDirectory() ? files(path, keep) : keep(name) ? [path] : [];
  });
}

// The writers of an event in one migration's text: an INSERT whose statement holds the event name, or a call of the kernel's emit
// function that names it (#2172), each with the function it is in.
function sqlWriters(text: string, file: string): Array<[string, string, string]> {
  const writers: Array<[string, string, string]> = [];
  for (const event of EVENTS) {
    for (let at = text.indexOf(`'${event}'`); at >= 0; at = text.indexOf(`'${event}'`, at + 1)) {
      const before = text.slice(0, at);
      const insert = before.lastIndexOf('INSERT INTO');
      const emit = /(?:crove|ludy)_kernel\.emit\(\s*$/.test(before);
      if (!emit && (insert < 0 || before.slice(insert).includes(';'))) continue;
      const fn = [...before.matchAll(/CREATE (?:OR REPLACE )?FUNCTION ((?:crove|ludy)_[a-z_]+\.[a-z_]+)/g)].at(-1)?.[1]?.replace(/^crove_/, 'ludy_') ?? '(none)';
      writers.push([event, fn, file]);
    }
  }
  return writers;
}
// A source that calls emit with the event as its first argument, or names the event at all, in single, double or template quotes.
const sourceEmits = (text: string) => /emit\(\s*['"`]crm\.booking\.(requested|manage_requested)/.test(text);
const sourceNames = (text: string) => EVENTS.some((event) => ["'", '"', '`'].some((q) => text.includes(`${q}${event}${q}`)));

describe('the writers of the booking request events (#2139)', () => {
  it('are the two existing public-booking definers, and no migration adds another writer', () => {
    const writers = files('supabase/migrations', (n) => n.endsWith('.sql')).flatMap((path) => sqlWriters(readFileSync(join(ROOT, path), 'utf8'), basename(path)));
    // A definer may be replaced by a later migration (a new cap, say): what counts is the set of functions that write each event.
    expect([...new Set(writers.map(([event, fn]) => `${event} ${fn}`))]).toEqual([
      'crm.booking.requested ludy_crm.booking_request',
      'crm.booking.manage_requested ludy_crm.booking_manage_request',
    ]);
    // Each began where it did; any later file naming one only replaces that same function.
    expect(writers.find(([event]) => event === 'crm.booking.requested')).toEqual(['crm.booking.requested', 'ludy_crm.booking_request', '20261031020000_crove_crm_bookings.sql']);
    expect(writers.find(([event]) => event === 'crm.booking.manage_requested')).toEqual(['crm.booking.manage_requested', 'ludy_crm.booking_manage_request', '20261031250000_crove_crm_booking_manage.sql']);
  });

  it('are not emitted by any command or other source, in any quoting', () => {
    const sources = ['apps', 'packages', 'modules'].flatMap((dir) => files(dir, (n) => /\.(ts|tsx|mjs|js)$/.test(n))).filter((p) => !p.includes('/test/') && !p.includes('.test.'));
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.filter((path) => sourceEmits(readFileSync(join(ROOT, path), 'utf8')))).toEqual([]);
    // The relay reads them (it does not write them): the only source that names them is the worker's routing.
    expect(sources.filter((path) => sourceNames(readFileSync(join(ROOT, path), 'utf8'))).map((p) => p.replaceAll('\\', '/'))).toEqual(['apps/kernel/src/worker.ts']);
  });

  it('are found by the checks above however a new writer is spelled (#2172)', () => {
    const insert = "CREATE FUNCTION ludy_crm.sneaky() RETURNS void AS $$ BEGIN INSERT INTO ludy_kernel.outbox_event (org_id, type) VALUES (o, 'crm.booking.requested'); END $$;";
    expect(sqlWriters(insert, 'x.sql')).toEqual([['crm.booking.requested', 'ludy_crm.sneaky', 'x.sql']]);
    for (const call of ["PERFORM ludy_kernel.emit('crm.booking.manage_requested'", "PERFORM crove_kernel.emit(\n    'crm.booking.manage_requested'"]) {
      expect(sqlWriters(`CREATE FUNCTION ludy_crm.sneaky() AS $$ BEGIN ${call}, '{}', NULL); END $$;`, 'x.sql')).toEqual([['crm.booking.manage_requested', 'ludy_crm.sneaky', 'x.sql']]);
    }
    expect(sqlWriters("SELECT 1 FROM t WHERE type = 'crm.booking.requested';", 'x.sql')).toEqual([]);
    for (const q of ["'", '"', '`']) {
      expect(sourceEmits(`ctx.emit(${q}crm.booking.requested${q}, {})`)).toBe(true);
      expect(sourceNames(`const t = ${q}crm.booking.manage_requested${q};`)).toBe(true);
    }
    expect(sourceEmits("ctx.emit('crm.booking.confirmed', {})")).toBe(false);
  });
});
