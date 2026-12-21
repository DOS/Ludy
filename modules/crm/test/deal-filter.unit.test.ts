// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM deal saved-view filter compilation (#11028): Vietnam calendar month bounds for
// expected_close:this_month and EXISTS subquery compilation for needs_followup:is.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { describe, expect, it } from 'vitest';
import { filterCondition } from '@ludy/kernel';
import { dealFields, vietnamMonthBounds } from '../src/deal-filter.ts';

const db = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const compileWhere = (ast: Parameters<typeof filterCondition>[1], today = '2026-12-21') => {
  const expr = filterCondition('crm.deal', ast, dealFields(), {
    me: '0192a2b0-7c1e-7000-8000-000000000001',
    today,
    now: new Date(`${today}T05:00:00.000Z`),
  });
  return db.selectFrom('ludy_crm.deal as d').select('d.id').where(expr).compile();
};

describe('vietnamMonthBounds (#11028)', () => {
  it('computes inclusive month start and exclusive next-month start across regular, leap, and year-end dates', () => {
    expect(vietnamMonthBounds('2026-04-15')).toEqual({ start: '2026-04-01', nextStart: '2026-05-01' });
    expect(vietnamMonthBounds('2026-12-31')).toEqual({ start: '2026-12-01', nextStart: '2027-01-01' });
    expect(vietnamMonthBounds('2028-02-29')).toEqual({ start: '2028-02-01', nextStart: '2028-03-01' });
  });

  it('throws on malformed local dates', () => {
    expect(() => vietnamMonthBounds('2026-13-01')).toThrow();
    expect(() => vietnamMonthBounds('not-a-date')).toThrow();
  });
});

describe('dealFields dynamic operators (#11028)', () => {
  it('compiles expected_close:this_month against open stages using Vietnam month bounds', () => {
    const query = compileWhere({ v: 1, all: [{ field: 'expected_close', op: 'this_month' }] }, '2026-12-21');
    expect(query.sql).toContain("s.kind = 'open'");
    expect(query.sql).toContain('d.expected_close >= $1::date');
    expect(query.sql).toContain('d.expected_close < $2::date');
    expect(query.parameters).toEqual(['2026-12-01', '2027-01-01']);
  });

  it('compiles needs_followup:is true/false via org-scoped EXISTS subquery against ludy_crm.deal_next_step', () => {
    const yes = compileWhere({ v: 1, all: [{ field: 'needs_followup', op: 'is', value: true }] });
    expect(yes.sql).toContain('EXISTS (');
    expect(yes.sql).toContain('ludy_crm.deal_next_step');
    expect(yes.sql).toContain('ns.org_id = d.org_id');
    expect(yes.sql).toContain('ns.deal_id = d.id');
    expect(yes.sql).toContain("ns.status = 'open'");
    expect(yes.sql).not.toContain('NOT (EXISTS');

    const no = compileWhere({ v: 1, all: [{ field: 'needs_followup', op: 'is', value: false }] });
    expect(no.sql).toContain('NOT (EXISTS');
    expect(no.sql).toContain('ludy_crm.deal_next_step');
  });
});
