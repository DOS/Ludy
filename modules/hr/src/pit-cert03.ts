// SPDX-License-Identifier: AGPL-3.0-only
// Shared 03/TNCN certificate advisory lock and sequential allocator (#8687) used by both
// pit-annual-pack.ts (batch_issue_03) and offboarding-pack.ts (settle_and_close).
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';

/** Acquires the transaction-scoped advisory lock for 03/TNCN certificate allocation per (org, entity, taxYear). */
export async function lockPitCert03Allocation(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string,
  taxYear: number,
): Promise<void> {
  const key = `hr_pit_cert03:${orgId.toLowerCase()}:${legalEntityId.toLowerCase()}:${taxYear}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Allocates a sequential, non-colliding 03/TNCN reference number (`03TNCN-YYYY-xxxx`). */
export function allocateSequential03TncnRef(options: {
  taxYear: number;
  existingRefs: Iterable<string>;
  alreadyIssuedCount: number;
  maxMatchedSeq?: number | undefined;
  refPrefix?: string | undefined;
}): { ref: string; nextSeq: number; usedRefs: Set<string> } {
  const prefix = options.refPrefix ?? `03TNCN-${options.taxYear}`;
  const usedRefs = new Set<string>();
  let computedMaxSeq = options.maxMatchedSeq ?? 0;
  const expectedHead = `${prefix}-`;
  for (const ref of options.existingRefs) {
    if (!ref) continue;
    usedRefs.add(ref);
    if (ref.startsWith(expectedHead)) {
      const tail = ref.slice(expectedHead.length);
      if (/^\d+$/.test(tail)) {
        const parsedSeq = Number(tail);
        if (Number.isSafeInteger(parsedSeq) && parsedSeq > computedMaxSeq) {
          computedMaxSeq = parsedSeq;
        }
      }
    }
  }
  let seq = Math.max(options.alreadyIssuedCount, computedMaxSeq) + 1;
  let ref = `${prefix}-${String(seq).padStart(4, '0')}`;
  while (usedRefs.has(ref)) {
    seq += 1;
    ref = `${prefix}-${String(seq).padStart(4, '0')}`;
  }
  usedRefs.add(ref);
  return { ref, nextSeq: seq + 1, usedRefs };
}
