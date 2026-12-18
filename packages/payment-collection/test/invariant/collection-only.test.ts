// SPDX-License-Identifier: AGPL-3.0-only
// Invariant source guard for packages/payment-collection (Issue #9532):
// enforces that the payment collection package remains strictly inbound-only with zero
// disbursement, payout, transfer, direct-debit, or refund paths.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('payment-collection collection-only invariant', () => {
  it('contains zero outbound disbursement, payout, transfer, direct-debit, or refund paths under src/**', () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
    const files = listTsFiles(srcDir);
    expect(files.length).toBeGreaterThanOrEqual(3);
    const forbidden = [
      /disburse/i,
      /payout/i,
      /transfer/i,
      /chi-ho/i,
      /chi hộ/i,
      /direct-debit/i,
      /direct_debit/i,
      /refund/i,
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(content, `${file} matched forbidden pattern ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
