// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the OS key store in the recording store tests: reversible, and unlike the plain text it protects (the same stand-in as test/token-store.test.ts).
import type { SecretBox } from '../../src/token-store.ts';

export function testBox(available = true): SecretBox {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.from(plain, 'utf8').reverse(),
    decrypt: (blob) => Buffer.from(blob).reverse().toString('utf8'),
  };
}
