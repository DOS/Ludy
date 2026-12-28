// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure Decree 70/2025/ND-CP e-invoice compliance guards (#13400).
import { describe, expect, it } from 'vitest';
import {
  DECREE_70_EFFECTIVE_FROM,
  MTT_MANDATED_SECTORS,
  evaluateDecree70Guards,
  isMttMandatedSector,
} from '../src/domain/decree-70-guards.ts';

describe('Decree 70/2025/ND-CP guards (#13400)', () => {
  it('emits no findings before 2025-06-01 cutoff', () => {
    const res = evaluateDecree70Guards({
      eventKind: 'cancellation',
      eventDate: '2025-05-31',
      buyerKind: 'business',
      hasWrittenAgreementMinutes: false,
      sector: 'retail',
    });
    expect(DECREE_70_EFFECTIVE_FROM).toBe('2025-06-01');
    expect(res.effective).toBe(false);
    expect(res.findings).toEqual([]);
  });

  it('flags unilateral cancellations dated >= 2025-06-01 as high severity commentary', () => {
    const res = evaluateDecree70Guards({
      eventKind: 'cancellation',
      eventDate: '2025-06-01',
      buyerKind: 'business',
    });
    expect(res.effective).toBe(true);
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]).toMatchObject({
      code: 'unilateral_cancellation_disallowed',
      severity: 'high',
      legalRefId: 'vn/nd/70-2025-nd-cp/art-1',
      status: 'commentary',
      requiresAccountantSignOff: true,
      neverAutoBlocks: true,
    });
  });

  it('checks B2B written agreement minutes for replacement and adjustment only', () => {
    const missing = evaluateDecree70Guards({
      eventKind: 'adjustment',
      eventDate: '2025-06-15',
      buyerKind: 'business',
      hasWrittenAgreementMinutes: false,
    });
    expect(missing.findings.map((f) => f.code)).toEqual(['b2b_agreement_minutes_missing']);

    const present = evaluateDecree70Guards({
      eventKind: 'replacement',
      eventDate: '2025-06-15',
      buyerKind: 'business',
      hasWrittenAgreementMinutes: true,
    });
    expect(present.findings).toEqual([]);

    const b2c = evaluateDecree70Guards({
      eventKind: 'replacement',
      eventDate: '2025-06-15',
      buyerKind: 'individual',
      hasWrittenAgreementMinutes: false,
    });
    expect(b2c.findings).toEqual([]);
  });

  it('surfaces MTT cash-register advisory for retail, F&B, hospitality, and passenger transport unless POS channel', () => {
    expect([...MTT_MANDATED_SECTORS]).toEqual([
      'retail',
      'food_and_beverage',
      'hospitality',
      'passenger_transport',
    ]);
    for (const sector of MTT_MANDATED_SECTORS) {
      expect(isMttMandatedSector(sector)).toBe(true);
      const standard = evaluateDecree70Guards({
        eventKind: 'issue',
        eventDate: '2025-06-01',
        buyerKind: 'individual',
        sector,
        invoiceChannel: 'standard',
      });
      expect(standard.findings.map((f) => f.code)).toEqual(['mtt_cash_register_advisory']);

      const pos = evaluateDecree70Guards({
        eventKind: 'issue',
        eventDate: '2025-06-01',
        buyerKind: 'individual',
        sector,
        invoiceChannel: 'pos_cash_register',
      });
      expect(pos.findings).toEqual([]);
    }

    const other = evaluateDecree70Guards({
      eventKind: 'issue',
      eventDate: '2025-06-01',
      buyerKind: 'business',
      sector: 'software_consulting',
    });
    expect(other.findings).toEqual([]);
  });
});
