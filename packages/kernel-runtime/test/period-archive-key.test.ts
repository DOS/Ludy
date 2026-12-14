// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  assertContentAddress,
  assertStorageKey,
  isContentAddressedKey,
  isListedKey,
  periodArchiveKey,
  sha256Hex,
} from '../src/index.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const HASH = sha256Hex('ludy-period-archive-v1');

describe('periodArchiveKey (#8733)', () => {
  it('formats archive/<orgId>/period/<YYYY-MM>/<sha256> and passes assertStorageKey', () => {
    const key = periodArchiveKey(ORG, '2025-03', HASH);
    expect(key).toBe(`archive/${ORG}/period/2025-03/${HASH}`);
    expect(() => assertStorageKey(key)).not.toThrow();
    expect(isContentAddressedKey(key)).toBe(true);
    expect(() => assertContentAddress(key, HASH)).not.toThrow();
    expect(() => assertContentAddress(key, sha256Hex('other'))).toThrow(/does not match/);
  });

  it('is never returned by any sweepable list prefix', () => {
    const key = periodArchiveKey(ORG, '2025-12', HASH);
    for (const prefix of ['inbound/', 'export/', 'tmp/', 'org/'] as const) {
      expect(isListedKey(prefix, key)).toBe(false);
    }
  });

  it('rejects malformed months and paths', () => {
    for (const bad of [
      `archive/${ORG}/period/2025-00/${HASH}`,
      `archive/${ORG}/period/2025-13/${HASH}`,
      `archive/${ORG}/period/25-03/${HASH}`,
      `archive/${ORG}/period/2025/${HASH}`,
      `archive/${ORG}/period/2025-03/not-a-hash`,
      `archive/${ORG}/other/2025-03/${HASH}`,
      `archive/${ORG}/period/2025-03/../${HASH}`,
    ]) {
      expect(() => assertStorageKey(bad), bad).toThrow(/invalid storage key/);
    }
  });
});
