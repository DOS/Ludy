// SPDX-License-Identifier: AGPL-3.0-only
// Strict read-only BigQuery Standard SQL validator (issue #9128, docs/plan/analytics-v1.md D-2 & D-3).
// Allows single-statement SELECT or WITH ... SELECT only; tokenizes comments, string literals,
// backtick identifiers, and @parameters safely to block DDL/DML/scripting/multi-statement payloads.
import { ANALYTICS_BIGQUERY_MAX_SQL_BYTES } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';

export const BIGQUERY_MAX_SQL_BYTES = ANALYTICS_BIGQUERY_MAX_SQL_BYTES;

const FORBIDDEN_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CREATE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'UNDROP',
  'GRANT',
  'REVOKE',
  'CALL',
  'EXECUTE',
  'EXPORT',
  'LOAD',
  'COPY',
  'DECLARE',
  'SET',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'TRANSACTION',
  'LOOP',
  'WHILE',
  'REPEAT',
  'LEAVE',
  'ITERATE',
  'RAISE',
  'ASSERT',
]);

export type BigQuerySqlRejectionReason =
  | 'EMPTY_SQL'
  | 'SQL_TOO_LARGE'
  | 'NUL_BYTE'
  | 'UNCLOSED_COMMENT'
  | 'UNCLOSED_STRING'
  | 'UNCLOSED_IDENTIFIER'
  | 'SEMICOLON_FORBIDDEN'
  | 'UNBALANCED_PARENS'
  | 'UNSUPPORTED_STATEMENT'
  | 'FORBIDDEN_KEYWORD'
  | 'MISSING_OUTER_SELECT';

export type BigQuerySqlValidationResult =
  | {
      ok: true;
      normalizedSql: string;
      statementKind: 'SELECT' | 'WITH';
    }
  | {
      ok: false;
      reason: BigQuerySqlRejectionReason;
      message: string;
      token?: string;
    };

function isWordStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isWordPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isWordStart(ch) || (code >= 48 && code <= 57);
}

function isStringPrefix(word: string): boolean {
  const lower = word.toLowerCase();
  return lower === 'r' || lower === 'b' || lower === 'rb' || lower === 'br';
}

function isRawPrefix(word: string): boolean {
  return word.toLowerCase().includes('r');
}

function skipStringLiteral(sql: string, quoteStart: number, raw: boolean): number {
  const quote = sql[quoteStart]!;
  const triple = sql[quoteStart + 1] === quote && sql[quoteStart + 2] === quote;
  const delim = triple ? quote + quote + quote : quote;
  let i = quoteStart + delim.length;

  while (i < sql.length) {
    if (!raw && sql[i] === '\\') {
      i += 2;
      continue;
    }
    if (triple) {
      if (sql[i] === quote && sql[i + 1] === quote && sql[i + 2] === quote) {
        return i + 3;
      }
      i += 1;
      continue;
    }
    if (sql[i] === quote) {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

function skipBacktickIdentifier(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === '\\') {
      i += 2;
      continue;
    }
    if (sql[i] === '`') {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

export function validateBigQuerySql(sql: string): BigQuerySqlValidationResult {
  if (typeof sql !== 'string') {
    return { ok: false, reason: 'EMPTY_SQL', message: 'SQL query must be a non-empty string' };
  }
  if (sql.includes('\0')) {
    return { ok: false, reason: 'NUL_BYTE', message: 'SQL query must not contain NUL bytes' };
  }
  if (Buffer.byteLength(sql, 'utf8') > BIGQUERY_MAX_SQL_BYTES) {
    return {
      ok: false,
      reason: 'SQL_TOO_LARGE',
      message: `SQL query exceeds the maximum allowed size of ${BIGQUERY_MAX_SQL_BYTES} bytes`,
    };
  }

  const normalizedSql = sql.trim();
  if (normalizedSql.length === 0) {
    return { ok: false, reason: 'EMPTY_SQL', message: 'SQL query must not be empty' };
  }

  let firstKeyword: string | null = null;
  let hasOuterSelect = false;
  let parenDepth = 0;
  let i = 0;

  while (i < normalizedSql.length) {
    const ch = normalizedSql[i]!;

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    // Line comments: -- ... or # ...
    if ((ch === '-' && normalizedSql[i + 1] === '-') || ch === '#') {
      const nl = normalizedSql.indexOf('\n', i);
      i = nl === -1 ? normalizedSql.length : nl + 1;
      continue;
    }

    // Block comments: /* ... */
    if (ch === '/' && normalizedSql[i + 1] === '*') {
      const close = normalizedSql.indexOf('*/', i + 2);
      if (close === -1) {
        return { ok: false, reason: 'UNCLOSED_COMMENT', message: 'SQL query contains an unclosed block comment' };
      }
      i = close + 2;
      continue;
    }

    // Semicolons are always rejected (single-statement SELECT / WITH only)
    if (ch === ';') {
      return {
        ok: false,
        reason: 'SEMICOLON_FORBIDDEN',
        message: 'Semicolons and multi-statement SQL payloads are not allowed',
      };
    }

    // Parentheses balance tracking
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return { ok: false, reason: 'UNBALANCED_PARENS', message: 'SQL query has unbalanced parentheses' };
      }
      i += 1;
      continue;
    }

    // String literals: '...', "...", '''...''', """..."""
    if (ch === "'" || ch === '"') {
      const end = skipStringLiteral(normalizedSql, i, false);
      if (end === -1) {
        return { ok: false, reason: 'UNCLOSED_STRING', message: 'SQL query contains an unclosed string literal' };
      }
      i = end;
      continue;
    }

    // Backtick-quoted identifiers: `project.dataset.table`
    if (ch === '`') {
      const end = skipBacktickIdentifier(normalizedSql, i);
      if (end === -1) {
        return { ok: false, reason: 'UNCLOSED_IDENTIFIER', message: 'SQL query contains an unclosed backtick identifier' };
      }
      i = end;
      continue;
    }

    // Named parameters: @param_name (or @@system_var -> keep scanning word after @)
    if (ch === '@') {
      i += 1;
      if (i < normalizedSql.length && normalizedSql[i] === '@') {
        i += 1;
      }
      while (i < normalizedSql.length && isWordPart(normalizedSql[i]!)) {
        i += 1;
      }
      continue;
    }

    // Words / keywords / prefixed string literals (r'...', b"...", rb"""...""")
    if (isWordStart(ch)) {
      const start = i;
      i += 1;
      while (i < normalizedSql.length && isWordPart(normalizedSql[i]!)) {
        i += 1;
      }
      const word = normalizedSql.slice(start, i);

      // Prefixed string literal: r'...', b'...', rb'...', br'...'
      if (isStringPrefix(word) && (normalizedSql[i] === "'" || normalizedSql[i] === '"')) {
        const end = skipStringLiteral(normalizedSql, i, isRawPrefix(word));
        if (end === -1) {
          return { ok: false, reason: 'UNCLOSED_STRING', message: 'SQL query contains an unclosed string literal' };
        }
        i = end;
        continue;
      }

      const upper = word.toUpperCase();
      if (firstKeyword === null) {
        firstKeyword = upper;
        if (upper !== 'SELECT' && upper !== 'WITH') {
          return {
            ok: false,
            reason: 'UNSUPPORTED_STATEMENT',
            message: 'Only read-only SELECT or WITH ... SELECT queries are allowed',
            token: upper,
          };
        }
      }

      if (FORBIDDEN_KEYWORDS.has(upper)) {
        return {
          ok: false,
          reason: 'FORBIDDEN_KEYWORD',
          message: `Forbidden SQL keyword "${upper}" is not allowed in read-only BigQuery queries`,
          token: upper,
        };
      }

      if (upper === 'SELECT' && parenDepth === 0) {
        hasOuterSelect = true;
      }

      continue;
    }

    // Operators, numbers, punctuation
    i += 1;
  }

  if (parenDepth !== 0) {
    return { ok: false, reason: 'UNBALANCED_PARENS', message: 'SQL query has unbalanced parentheses' };
  }

  if (firstKeyword === null) {
    return { ok: false, reason: 'EMPTY_SQL', message: 'SQL query contains no executable statement' };
  }

  if (!hasOuterSelect) {
    return {
      ok: false,
      reason: 'MISSING_OUTER_SELECT',
      message: 'WITH queries must end with a top-level SELECT statement',
    };
  }

  return {
    ok: true,
    normalizedSql,
    statementKind: firstKeyword as 'SELECT' | 'WITH',
  };
}

export function assertReadOnlyBigQuerySql(sql: string): { normalizedSql: string; statementKind: 'SELECT' | 'WITH' } {
  const result = validateBigQuerySql(sql);
  if (!result.ok) {
    throw new DomainError('ANALYTICS_SQL_INVALID', 422, result.message, {
      reason: result.reason,
      ...(result.token ? { token: result.token } : {}),
    });
  }
  return {
    normalizedSql: result.normalizedSql,
    statementKind: result.statementKind,
  };
}
