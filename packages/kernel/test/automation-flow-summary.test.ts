// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for PostgreSQL jsonb::text byte-length sizing in Ludy Flows step summaries (#13649).
import { describe, expect, it } from 'vitest';
import { FLOW_LIMITS, pgJsonbByteLength } from '@ludy/kernel-contract';
import { serializeStepSummary } from '../src/automation-flows.ts';

describe('pgJsonbByteLength (#13649)', () => {
  it('accounts for PostgreSQL jsonb::text spacing after colons and commas', () => {
    expect(pgJsonbByteLength({})).toBe(2);
    expect(pgJsonbByteLength([])).toBe(2);
    // Compact: {"a":1,"b":[2,3]} (17 bytes); PG jsonb::text: {"a": 1, "b": [2, 3]} (21 bytes).
    expect(pgJsonbByteLength({ a: 1, b: [2, 3] })).toBe(21);
  });

  it('counts multi-byte Vietnamese UTF-8, emoji, and JSON string escapes accurately', () => {
    // {"body": "ạ"} -> '{"body": "' (10) + 3 + '"}' (2) = 15 bytes.
    expect(pgJsonbByteLength({ body: 'ạ' })).toBe(15);
    // {"body": "🎉"} -> 10 + 4 + 2 = 16 bytes.
    expect(pgJsonbByteLength({ body: '🎉' })).toBe(16);
    // {"body": "\"\n\\"} -> '{"body": "' (10) + '\"' (2) + '\n' (2) + '\\' (2) + '"}' (2) = 18 bytes.
    expect(pgJsonbByteLength({ body: '"\n\\' })).toBe(18);
  });

  it('matches JSON.stringify omission, toJSON, and PostgreSQL plain-decimal numeric formatting', () => {
    const iso = '2026-12-29T08:00:00.000Z';
    const d = new Date(iso);
    // {"at": "2026-12-29T08:00:00.000Z"} -> 8 + 26 + 1 = 35 bytes; undefined/fn keys omitted.
    expect(
      pgJsonbByteLength({
        at: d,
        omitted: undefined,
        fn: () => 1,
        sym: Symbol('x'),
      }),
    ).toBe(Buffer.byteLength(`{"at": "${iso}"}`, 'utf8'));

    // Array undefined/function elements and sparse-array holes serialize as null.
    expect(pgJsonbByteLength([undefined, () => 1, 1])).toBe(
      Buffer.byteLength('[null, null, 1]', 'utf8'),
    );
    const sparse: unknown[] = [];
    sparse[2] = 1;
    expect(pgJsonbByteLength(sparse)).toBe(Buffer.byteLength('[null, null, 1]', 'utf8'));

    // Scientific notation expands to plain decimal in PostgreSQL jsonb numeric_out.
    expect(pgJsonbByteLength({ big: 1e21, small: 1e-7, bad: Number.NaN })).toBe(
      Buffer.byteLength('{"big": 1000000000000000000000, "small": 0.0000001, "bad": null}', 'utf8'),
    );
    expect(pgJsonbByteLength({ neg: -1.23e-7, frac: 1.25e21 })).toBe(
      Buffer.byteLength('{"neg": -0.000000123, "frac": 1250000000000000000000}', 'utf8'),
    );
  });
});

describe('serializeStepSummary (#13649)', () => {
  it('truncates Vietnamese AI draft payload whose compact JSON is 4096 bytes but PostgreSQL jsonb::text is 4099 bytes', () => {
    const payload = {
      subject: null,
      body: `${'ạ'.repeat(1356)}ab`,
    };
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBe(4096);
    expect(pgJsonbByteLength(payload)).toBe(4099);

    const serialized = serializeStepSummary(payload, false);
    const parsed = JSON.parse(serialized) as {
      subject: string | null;
      body: string;
      truncated?: boolean;
    };

    expect(parsed.subject).toBeNull();
    expect(parsed.truncated).toBe(true);
    expect(parsed.body.length).toBeGreaterThan(1000);
    expect(parsed.body).toBe('ạ'.repeat(parsed.body.length));
    expect(pgJsonbByteLength(parsed)).toBeLessThanOrEqual(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);
  });

  it('preserves a Vietnamese AI draft payload that fits at exactly 4096 PostgreSQL jsonb::text bytes without truncating', () => {
    const payload = {
      subject: null,
      body: `${'ạ'.repeat(1355)}ab`,
    };
    expect(Buffer.byteLength(JSON.stringify(payload), 'utf8')).toBe(4093);
    expect(pgJsonbByteLength(payload)).toBe(4096);

    const serialized = serializeStepSummary(payload, false);
    const parsed = JSON.parse(serialized) as {
      subject: string | null;
      body: string;
      truncated?: boolean;
    };

    expect(parsed.truncated).toBeUndefined();
    expect(parsed.body).toBe(payload.body);
    expect(pgJsonbByteLength(parsed)).toBe(4096);
  });

  it('falls back safely when dense keys stay under 4096 compact bytes but exceed 4096 PostgreSQL jsonb::text bytes', () => {
    const dense: Record<string, string> = {};
    for (let i = 0; i < 316; i += 1) {
      dense[`k${String(i).padStart(3, '0')}`] = 'a';
    }
    expect(Buffer.byteLength(JSON.stringify(dense), 'utf8')).toBe(3477);
    expect(pgJsonbByteLength(dense)).toBe(4108);

    const serialized = serializeStepSummary(dense, false);
    const parsed = JSON.parse(serialized) as { truncated?: boolean; keys?: string[] };

    expect(parsed.truncated).toBe(true);
    expect(Array.isArray(parsed.keys)).toBe(true);
    expect(parsed.keys).toHaveLength(16);
    expect(pgJsonbByteLength(parsed)).toBeLessThanOrEqual(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);
  });

  it('preserves nested ai.extract keys while trimming Vietnamese string values within the PostgreSQL byte budget', () => {
    const payload = {
      extracted: {
        customerName: 'Nguyễn Văn Định '.repeat(60),
        invoiceNote: 'Thanh toán hóa đơn đợt 1 '.repeat(80),
        deliveryAddress: 'Quận Bình Thạnh, TP. Hồ Chí Minh '.repeat(60),
      },
      extractedCount: 3,
    };
    expect(pgJsonbByteLength(payload)).toBeGreaterThan(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);

    const serialized = serializeStepSummary(payload, false);
    const parsed = JSON.parse(serialized) as {
      extracted: Record<string, string>;
      extractedCount: number;
      truncated?: boolean;
    };

    expect(parsed.truncated).toBe(true);
    expect(parsed.extractedCount).toBe(3);
    expect(Object.keys(parsed.extracted)).toEqual(['customerName', 'invoiceNote', 'deliveryAddress']);
    expect(pgJsonbByteLength(parsed)).toBeLessThanOrEqual(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);
  });

  it('handles heavily JSON-escaped strings and Date fields without exceeding PostgreSQL jsonb::text budget', () => {
    const at = new Date('2026-12-29T08:00:00.000Z');
    const payload = {
      at,
      body: '"'.repeat(2040),
    };
    expect(pgJsonbByteLength(payload)).toBeGreaterThan(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);

    const serialized = serializeStepSummary(payload, false);
    const parsed = JSON.parse(serialized) as { at: string; body: string; truncated?: boolean };

    expect(parsed.truncated).toBe(true);
    expect(parsed.at).toBe(at.toISOString());
    expect(pgJsonbByteLength(parsed)).toBeLessThanOrEqual(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);
  });

  it('bounds fallback key names when a summary has huge keys or a small maxBytes cap', () => {
    const hugeKeys: Record<string, number> = {};
    for (let i = 0; i < 20; i += 1) {
      hugeKeys[`khóa_${String(i).padStart(2, '0')}_${'ạ'.repeat(120)}`] = i;
    }

    const serialized = serializeStepSummary(hugeKeys, false);
    const parsed = JSON.parse(serialized) as { truncated?: boolean; keys?: string[] };
    expect(parsed.truncated).toBe(true);
    expect(pgJsonbByteLength(parsed)).toBeLessThanOrEqual(FLOW_LIMITS.MAX_STEP_SUMMARY_BYTES);

    const tiny = serializeStepSummary(hugeKeys, false, 120);
    expect(pgJsonbByteLength(JSON.parse(tiny))).toBeLessThanOrEqual(120);

    const micro = serializeStepSummary(hugeKeys, false, 10);
    expect(micro).toBe('{}');
  });

  it('always redacts confidential summaries to { redacted: true }', () => {
    const payload = {
      subject: null,
      body: `${'ạ'.repeat(1500)}`,
    };
    expect(serializeStepSummary(payload, true)).toBe('{"redacted":true}');
  });
});
