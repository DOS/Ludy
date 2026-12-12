// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { digitPrefixRange, prefixConditionSql } from '../src/account-prefix-sql.ts';

const db = new Kysely<Record<string, Record<string, unknown>>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

describe('account-prefix-sql', () => {
  it('computes tight upper bounds for digit prefixes and null upper bound for all-9 prefixes', () => {
    expect(digitPrefixRange('111')).toEqual({ lower: '111', upper: '112' });
    expect(digitPrefixRange('141')).toEqual({ lower: '141', upper: '142' });
    expect(digitPrefixRange('156')).toEqual({ lower: '156', upper: '157' });
    expect(digitPrefixRange('2293')).toEqual({ lower: '2293', upper: '2294' });
    expect(digitPrefixRange('334')).toEqual({ lower: '334', upper: '335' });
    expect(digitPrefixRange('338')).toEqual({ lower: '338', upper: '339' });
    expect(digitPrefixRange('19')).toEqual({ lower: '19', upper: '2' });
    expect(digitPrefixRange('9')).toEqual({ lower: '9', upper: null });
    expect(digitPrefixRange('999')).toEqual({ lower: '999', upper: null });
  });

  it('rejects non-digit prefixes', () => {
    expect(() => digitPrefixRange('')).toThrow(/invalid account prefix/);
    expect(() => digitPrefixRange('111%')).toThrow(/invalid account prefix/);
    expect(() => digitPrefixRange('11a')).toThrow(/invalid account prefix/);
  });

  it('compiles leakproof COLLATE pg_catalog.ucs_basic range bounds paired with LIKE', () => {
    const compiled = db
      .selectFrom('ludy_finance.journal_line as l')
      .select('l.account_code')
      .where(prefixConditionSql(sql.ref('l.account_code'), '2293'))
      .compile();
    expect(compiled.sql).toContain(
      `("l"."account_code" COLLATE pg_catalog.ucs_basic >= '2293' AND "l"."account_code" COLLATE pg_catalog.ucs_basic < '2294' AND "l"."account_code" LIKE '2293%')`,
    );

    const allNine = db
      .selectFrom('ludy_finance.journal_line as l')
      .select('l.account_code')
      .where(prefixConditionSql(sql.ref('l.account_code'), '99'))
      .compile();
    expect(allNine.sql).toContain(
      `("l"."account_code" COLLATE pg_catalog.ucs_basic >= '99' AND "l"."account_code" LIKE '99%')`,
    );
    expect(allNine.sql).not.toContain('<');
  });
});
