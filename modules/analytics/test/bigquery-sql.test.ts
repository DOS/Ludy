// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for strict read-only BigQuery SQL validator (issue #9128, docs/plan/analytics-v1.md D-2 & D-3).
import { describe, expect, it } from 'vitest';
import {
  BIGQUERY_MAX_SQL_BYTES,
  assertReadOnlyBigQuerySql,
  validateBigQuerySql,
} from '../src/bigquery-sql.ts';

describe('validateBigQuerySql (#9128)', () => {
  it('accepts valid SELECT and WITH ... SELECT read-only queries', () => {
    const validQueries = [
      'SELECT 1',
      '  select event_date, count(*) as events from `my-project.analytics.events` group by 1 limit 100  ',
      `WITH daily AS (
         SELECT DATE(event_timestamp) AS d, user_id
         FROM \`prod-app.telemetry.events\`
         WHERE event_name = @event_name AND event_date >= @from_date
       ),
       dau AS (
         SELECT d, COUNT(DISTINCT user_id) AS active_users
         FROM daily
         GROUP BY d
       )
       SELECT d, active_users FROM dau ORDER BY d DESC LIMIT 90`,
      `/* leading block comment */
       -- leading line comment
       # hash comment
       SELECT
         'DROP TABLE users; DELETE FROM orders' AS safe_string,
         "INSERT INTO foo VALUES (1)" AS safe_double_quoted,
         r'CREATE TABLE raw_literal' AS safe_raw,
         b"""MERGE INTO triple_quoted""" AS safe_triple,
         'it\\'s a TRUNCATE string' AS safe_escaped,
         \`delete\`,
         \`set\`
       FROM \`my-proj.ds.tbl\`
       WHERE status = @delete AND updated_at > @update`,
      'SELECT IF(amount > 0, amount, 0) AS positive_amount, CASE WHEN active THEN 1 ELSE 0 END AS flag FROM t',
    ];

    for (const sql of validQueries) {
      const res = validateBigQuerySql(sql);
      expect(res.ok, `expected valid SQL to pass: ${sql}`).toBe(true);
    }
  });

  it('accepts SQL right at the 16 KB byte limit and rejects oversized SQL', () => {
    const prefix = 'SELECT ';
    const atLimit = prefix + '1'.repeat(BIGQUERY_MAX_SQL_BYTES - Buffer.byteLength(prefix, 'utf8'));
    expect(Buffer.byteLength(atLimit, 'utf8')).toBe(BIGQUERY_MAX_SQL_BYTES);
    expect(validateBigQuerySql(atLimit).ok).toBe(true);

    const overLimit = atLimit + '1';
    const res = validateBigQuerySql(overLimit);
    expect(res).toMatchObject({ ok: false, reason: 'SQL_TOO_LARGE' });

    // Multi-byte UTF-8 characters counted in bytes, not code units
    const multiByteOver = `SELECT '${'á'.repeat(Math.ceil(BIGQUERY_MAX_SQL_BYTES / 2))}'`;
    expect(validateBigQuerySql(multiByteOver)).toMatchObject({ ok: false, reason: 'SQL_TOO_LARGE' });
  });

  it('rejects empty, comment-only, and NUL-byte payloads', () => {
    expect(validateBigQuerySql('')).toMatchObject({ ok: false, reason: 'EMPTY_SQL' });
    expect(validateBigQuerySql('   \n\t  ')).toMatchObject({ ok: false, reason: 'EMPTY_SQL' });
    expect(validateBigQuerySql('-- only a comment\n/* block */')).toMatchObject({ ok: false, reason: 'EMPTY_SQL' });
    expect(validateBigQuerySql('SELECT 1\0')).toMatchObject({ ok: false, reason: 'NUL_BYTE' });
  });

  it('rejects semicolons and multi-statement payloads', () => {
    const multiStatements = [
      'SELECT 1;',
      'SELECT 1; SELECT 2',
      'SELECT 1; DROP TABLE users',
      'WITH x AS (SELECT 1) SELECT * FROM x; DELETE FROM y',
      'SELECT 1 /* comment */ ; -- trailing',
    ];

    for (const sql of multiStatements) {
      const res = validateBigQuerySql(sql);
      expect(res, `expected rejection for: ${sql}`).toMatchObject({ ok: false, reason: 'SEMICOLON_FORBIDDEN' });
    }
  });

  it('rejects all DDL, DML, and scripting statements', () => {
    const forbiddenStatements = [
      'INSERT INTO t VALUES (1)',
      'UPDATE t SET a = 1 WHERE id = 2',
      'DELETE FROM t WHERE id = 1',
      'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
      'CREATE TABLE t (id INT64)',
      'DROP TABLE t',
      'ALTER TABLE t ADD COLUMN c STRING',
      'TRUNCATE TABLE t',
      'UNDROP TABLE t',
      'GRANT `roles/bigquery.dataViewer` ON TABLE t TO "user:reader@example.com"',
      'REVOKE `roles/bigquery.dataViewer` ON TABLE t FROM "user:reader@example.com"',
      'CALL my_dataset.my_proc()',
      'EXECUTE IMMEDIATE "DROP TABLE t"',
      'EXPORT DATA OPTIONS(uri="gs://b/*.csv") AS SELECT 1',
      'LOAD DATA INTO t FROM FILES(uris=["gs://b/*.csv"])',
      'COPY t FROM s',
      'DECLARE x INT64 DEFAULT 1',
      'SET x = 2',
      'BEGIN TRANSACTION',
      'COMMIT TRANSACTION',
      'ROLLBACK TRANSACTION',
      'LOOP SELECT 1 END LOOP',
      'WHILE TRUE DO SELECT 1 END WHILE',
      'REPEAT SELECT 1 UNTIL TRUE END REPEAT',
      'ASSERT (SELECT COUNT(*) FROM t) > 0',
      'RAISE USING MESSAGE = "boom"',
    ];

    for (const sql of forbiddenStatements) {
      const res = validateBigQuerySql(sql);
      expect(res.ok, `expected rejection for: ${sql}`).toBe(false);
    }
  });

  it('rejects comments hiding forbidden tokens and CTEs without outer SELECT', () => {
    const bypasses = [
      '/* SELECT 1 */ DROP TABLE t',
      'SELECT 1 --\nDROP TABLE t',
      'SELECT 1 #\nDELETE FROM t',
      'SELECT 1 /* */ INSERT INTO t VALUES (1)',
      'WITH cte AS (SELECT 1) /* comment */ DELETE FROM t',
      'WITH cte AS (SELECT 1) UPDATE t SET x = 1',
      'WITH cte AS (SELECT 1)',
      '(SELECT 1)',
    ];

    for (const sql of bypasses) {
      const res = validateBigQuerySql(sql);
      expect(res.ok, `expected bypass rejection for: ${sql}`).toBe(false);
    }
  });

  it('rejects unclosed comments, strings, backticks, and unbalanced parentheses', () => {
    expect(validateBigQuerySql('SELECT 1 /* unclosed')).toMatchObject({ ok: false, reason: 'UNCLOSED_COMMENT' });
    expect(validateBigQuerySql("SELECT 'unclosed")).toMatchObject({ ok: false, reason: 'UNCLOSED_STRING' });
    expect(validateBigQuerySql('SELECT """unclosed')).toMatchObject({ ok: false, reason: 'UNCLOSED_STRING' });
    expect(validateBigQuerySql('SELECT `unclosed')).toMatchObject({ ok: false, reason: 'UNCLOSED_IDENTIFIER' });
    expect(validateBigQuerySql('SELECT (1 + 2')).toMatchObject({ ok: false, reason: 'UNBALANCED_PARENS' });
    expect(validateBigQuerySql('SELECT 1 + 2)')).toMatchObject({ ok: false, reason: 'UNBALANCED_PARENS' });
  });

  it('throws DomainError ANALYTICS_SQL_INVALID (422) from assertReadOnlyBigQuerySql', () => {
    expect(() => assertReadOnlyBigQuerySql('DROP TABLE prod.events')).toThrowError(
      expect.objectContaining({
        code: 'ANALYTICS_SQL_INVALID',
        status: 422,
      }),
    );

    expect(assertReadOnlyBigQuerySql('  SELECT 42 AS answer  ')).toEqual({
      normalizedSql: 'SELECT 42 AS answer',
      statementKind: 'SELECT',
    });
  });
});
