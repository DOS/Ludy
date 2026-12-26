// SPDX-License-Identifier: AGPL-3.0-only
// CI source-guard invariant suite for packages/payment-disbursement (docs/plan/tingee-disbursement.md Section 4.3).
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PaymentDisbursementError,
  TINGEE_DISBURSEMENT_HOSTS,
  createTingeeDisbursementProvider,
} from '../../src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(HERE, '../../src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

describe('payment-disbursement source-guard invariants (ADR-0039 Addendum)', () => {
  const files = collectTsFiles(SRC_DIR);

  it('enforces credential isolation and zero process.env reads in src/**', () => {
    expect(files.length).toBeGreaterThan(0);
    const forbidden = [
      /\bbank_tingee\b/,
      /\bpayment_collection\b/,
      /\bCREDENTIAL_KEY\b/,
      /\bprocess\.env\b/,
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(content, `${file} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('enforces strict host allowlist and zero raw network imports or global fetch calls', () => {
    expect(TINGEE_DISBURSEMENT_HOSTS).toEqual(['open-api.tingee.vn', 'uat-open-api.tingee.vn']);
    const forbiddenNet = [
      /\bglobalThis\.fetch\b/,
      /(?<![A-Za-z0-9_])fetch\s*\(/,
      /['"]node:http['"]/,
      /['"]node:https['"]/,
      /['"]node:http2['"]/,
      /['"]node:net['"]/,
      /['"]node:tls['"]/,
      /['"]node:dns['"]/,
      /['"]undici['"]/,
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbiddenNet) {
        expect(content, `${file} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('enforces mandatory non-empty idempotencyKey before any outbound fetch call', async () => {
    let called = false;
    const provider = createTingeeDisbursementProvider({
      allowlistedFetch: async () => {
        called = true;
        return new Response('', { status: 200 });
      },
    });
    const secret = JSON.stringify({ clientId: 'c1', secretToken: 's1' });
    for (const badKey of ['', '   ', 'bad key with spaces']) {
      await expect(
        provider.submitBatch(secret, {
          batchId: 'b1',
          items: [
            {
              idempotencyKey: badKey,
              amount: '100000.0000',
              currency: 'VND',
              beneficiaryBankCode: 'VCB',
              beneficiaryAccountNumber: '0123456789',
              beneficiaryAccountName: 'SUPPLIER',
              description: 'test',
            },
          ],
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof PaymentDisbursementError && err.kind === 'config');
    }
    expect(called).toBe(false);
  });

  it('enforces zero database, runtime, or ledger coupling in src/**', () => {
    const forbiddenDb = [
      /['"]@ludy\/db['"]/,
      /['"]kysely['"]/,
      /['"]pg['"]/,
      /['"]@ludy\/kernel-runtime['"]/,
      /\bjournal_entry\b/,
      /\bjournal_line\b/,
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbiddenDb) {
        expect(content, `${file} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
