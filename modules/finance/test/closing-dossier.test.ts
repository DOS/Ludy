// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for canonical closing dossier payload builder & SHA-256 checksum (#13401).
import { describe, expect, it } from 'vitest';
import { buildClosingDossierPayload } from '../src/domain/closing-dossier.ts';

describe('buildClosingDossierPayload', () => {
  it('sorts findings, receipts, and archive hashes deterministically for identical SHA-256', () => {
    const base = {
      period: '2026-11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      lockedThrough: '2026-11-30',
      orgSlug: 'demo-org',
      legalEntityName: 'Công ty Mẫu',
      legalEntityTaxCode: '0312345678',
      crossAudit: {
        score: 95,
        riskBand: 'low_risk',
        hardBlockers: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 1,
      },
    };
    const p1 = buildClosingDossierPayload({
      ...base,
      findings: [
        { findingKey: 'b', findingCode: 'CODE_B', disposition: 'accepted', explanation: 'B', version: 1 },
        { findingKey: 'a', findingCode: 'CODE_A', disposition: 'resolved', explanation: 'A', version: 2 },
      ],
      receipts: [
        { returnKind: '01/GTGT', period: '2026-11', receiptNumber: '2', submittedOn: '2026-12-19', fileSha256: 'b'.repeat(64) },
        { returnKind: '01/GTGT', period: '2026-11', receiptNumber: '1', submittedOn: '2026-12-18', fileSha256: 'a'.repeat(64) },
      ],
      archiveHashes: [
        { label: 'ledger', sha256: 'f'.repeat(64) },
        { label: 'brief', sha256: 'e'.repeat(64) },
      ],
    });
    const p2 = buildClosingDossierPayload({
      ...base,
      findings: [
        { findingKey: 'a', findingCode: 'CODE_A', disposition: 'resolved', explanation: 'A', version: 2 },
        { findingKey: 'b', findingCode: 'CODE_B', disposition: 'accepted', explanation: 'B', version: 1 },
      ],
      receipts: [
        { returnKind: '01/GTGT', period: '2026-11', receiptNumber: '1', submittedOn: '2026-12-18', fileSha256: 'A'.repeat(64) },
        { returnKind: '01/GTGT', period: '2026-11', receiptNumber: '2', submittedOn: '2026-12-19', fileSha256: 'B'.repeat(64) },
      ],
      archiveHashes: [
        { label: 'brief', sha256: 'E'.repeat(64) },
        { label: 'ledger', sha256: 'F'.repeat(64) },
      ],
    });

    expect(p1.payloadSha256).toBe(p2.payloadSha256);
    expect(p1.findings.map((f) => f.findingCode)).toEqual(['CODE_A', 'CODE_B']);
    expect(p1.archiveHashes.map((h) => h.label)).toEqual(['brief', 'ledger']);
  });

  it('preserves full 2000-character explanations and caps only beyond 2000 characters', () => {
    const exact2000 = 'x'.repeat(2000);
    const over2000 = `${exact2000}${'y'.repeat(100)}`;
    const payload = buildClosingDossierPayload({
      period: '2026-11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      lockedThrough: '2026-11-30',
      orgSlug: 'demo-org',
      legalEntityName: 'Công ty Mẫu',
      legalEntityTaxCode: '0312345678',
      crossAudit: {
        score: 95,
        riskBand: 'low_risk',
        hardBlockers: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 1,
      },
      findings: [
        { findingKey: 'f1', findingCode: 'CODE_1', disposition: 'explained', explanation: exact2000, version: 1 },
        { findingKey: 'f2', findingCode: 'CODE_2', disposition: 'explained', explanation: over2000, version: 1 },
      ],
      receipts: [],
      archiveHashes: [],
    });

    expect(payload.findings[0]?.explanation.length).toBe(2000);
    expect(payload.findings[0]?.explanation).toBe(exact2000);
    expect(payload.findings[1]?.explanation.length).toBe(2000);
  });
});
