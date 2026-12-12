// SPDX-License-Identifier: AGPL-3.0-only
// Leakproof bytewise (COLLATE pg_catalog.ucs_basic) account-code prefix predicate helpers.
// PostgreSQL RLS (security_barrier) forbids pushing non-leakproof LIKE into an index scan key,
// whereas text >= and < with COLLATE pg_catalog.ucs_basic are leakproof, immune to numeric ICU
// collations (where '1121' >= '113'), and push directly into COLLATE pg_catalog.ucs_basic B-tree
// indexes such as journal_line_entity_acct_pat_idx.
import { sql, type RawBuilder } from 'kysely';

export function digitPrefixRange(prefix: string): { lower: string; upper: string | null } {
  if (!/^[0-9]+$/.test(prefix)) throw new Error(`invalid account prefix: ${prefix}`);
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i);
    if (code < 57) {
      return { lower: prefix, upper: prefix.slice(0, i) + String.fromCharCode(code + 1) };
    }
  }
  return { lower: prefix, upper: null };
}

export function prefixLike(prefix: string): RawBuilder<string> {
  if (!/^[0-9]+$/.test(prefix)) throw new Error(`invalid account prefix: ${prefix}`);
  return sql.lit(`${prefix}%`);
}

export function prefixConditionSql(col: ReturnType<typeof sql.ref>, prefix: string): RawBuilder<boolean> {
  const { lower, upper } = digitPrefixRange(prefix);
  const like = prefixLike(prefix);
  return upper !== null
    ? sql<boolean>`(${col} COLLATE pg_catalog.ucs_basic >= ${sql.lit(lower)} AND ${col} COLLATE pg_catalog.ucs_basic < ${sql.lit(upper)} AND ${col} LIKE ${like})`
    : sql<boolean>`(${col} COLLATE pg_catalog.ucs_basic >= ${sql.lit(lower)} AND ${col} LIKE ${like})`;
}
