// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for offline bitemporal Vietnamese tax-law citation registry (Wave 7A-1A, issue #10814).
import { describe, expect, it } from 'vitest';
import {
  LEGAL_CITATION_IDS,
  LEGAL_CITATION_REGISTRY,
  isLegalCitationId,
  listLegalCitations,
  listResolvedLegalCitations,
  resolveCitDeductibilityLegalRefId,
  resolveLegalCitation,
  resolveNonCashPaymentLegalRefId,
} from '../src/index.ts';

describe('Offline bitemporal VN tax-law registry (#10814)', () => {
  it('contains all 10 required canonical Vietnamese tax-law URIs with complete metadata', () => {
    const required = [
      'vn/luat/gtgt-48-2024-qh15/art-14',
      'vn/tt/219-2013-btc/art-15',
      'vn/nd/181-2025-nd-cp/art-26',
      'vn/tt/78-2014-btc/art-6',
      'vn/tt/96-2015-btc/art-4',
      'vn/tt/45-2013-btc/art-3',
      'vn/nd/123-2020-cp/art-10',
      'vn/nd/132-2020-cp/art-16',
      'vn/tt/103-2014-btc/art-1',
      'vn/tt/48-2019-btc/art-4',
    ] as const;

    for (const id of required) {
      expect(isLegalCitationId(id)).toBe(true);
      const entry = LEGAL_CITATION_REGISTRY[id];
      expect(entry.id).toBe(id);
      expect(entry.shortCode.length).toBeGreaterThan(0);
      expect(entry.titleVi.length).toBeGreaterThan(0);
      expect(entry.titleEn.length).toBeGreaterThan(0);
      expect(entry.summaryVi.length).toBeGreaterThan(0);
      expect(entry.summaryEn.length).toBeGreaterThan(0);
      expect(entry.effectiveFrom).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.officialSourceLabel.length).toBeGreaterThan(0);
    }
  });

  it('resolves pre-2025-07-01 TT219 as effective and Law 48 / ND 181 as not_yet_effective pointing back to TT219', () => {
    const tt219 = resolveLegalCitation('vn/tt/219-2013-btc/art-15', '2025-06-30');
    expect(tt219).not.toBeNull();
    expect(tt219?.status).toBe('effective');
    expect(tt219?.activeCitation?.id).toBe('vn/tt/219-2013-btc/art-15');

    const nd181 = resolveLegalCitation('vn/nd/181-2025-nd-cp/art-26', '2025-06-30');
    expect(nd181?.status).toBe('not_yet_effective');
    expect(nd181?.activeCitation?.id).toBe('vn/tt/219-2013-btc/art-15');

    const law48 = resolveLegalCitation('vn/luat/gtgt-48-2024-qh15/art-14', '2025-06-30');
    expect(law48?.status).toBe('not_yet_effective');
    expect(law48?.activeCitation?.id).toBe('vn/tt/219-2013-btc/art-15');

    expect(resolveNonCashPaymentLegalRefId('2025-06-30')).toBe('vn/tt/219-2013-btc/art-15');
  });

  it('resolves post-2025-07-01 TT219 as superseded by ND 181 and Law 48 / ND 181 as effective', () => {
    const tt219 = resolveLegalCitation('vn/tt/219-2013-btc/art-15', '2025-07-01');
    expect(tt219?.status).toBe('superseded');
    expect(tt219?.citation.supersededById).toBe('vn/nd/181-2025-nd-cp/art-26');
    expect(tt219?.activeCitation?.id).toBe('vn/nd/181-2025-nd-cp/art-26');

    const nd181 = resolveLegalCitation('vn/nd/181-2025-nd-cp/art-26', '2025-07-01');
    expect(nd181?.status).toBe('effective');
    expect(nd181?.activeCitation?.id).toBe('vn/nd/181-2025-nd-cp/art-26');

    const law48 = resolveLegalCitation('vn/luat/gtgt-48-2024-qh15/art-14', '2025-07-01');
    expect(law48?.status).toBe('effective');
    expect(law48?.activeCitation?.id).toBe('vn/luat/gtgt-48-2024-qh15/art-14');

    expect(resolveNonCashPaymentLegalRefId('2025-07-01')).toBe('vn/nd/181-2025-nd-cp/art-26');
  });

  it('resolves amended transitions for TT 78/2014 -> TT 96/2015 and ND 123/2020 -> ND 70/2025', () => {
    const tt78Before = resolveLegalCitation('vn/tt/78-2014-btc/art-6', '2015-08-05');
    expect(tt78Before?.status).toBe('effective');
    expect(tt78Before?.activeCitation?.id).toBe('vn/tt/78-2014-btc/art-6');
    expect(resolveCitDeductibilityLegalRefId('2015-08-05')).toBe('vn/tt/78-2014-btc/art-6');

    const tt78After = resolveLegalCitation('vn/tt/78-2014-btc/art-6', '2015-08-06');
    expect(tt78After?.status).toBe('amended');
    expect(tt78After?.activeCitation?.id).toBe('vn/tt/96-2015-btc/art-4');
    expect(resolveCitDeductibilityLegalRefId('2015-08-06')).toBe('vn/tt/96-2015-btc/art-4');

    const nd123Before = resolveLegalCitation('vn/nd/123-2020-cp/art-10', '2025-05-31');
    expect(nd123Before?.status).toBe('effective');
    const nd123After = resolveLegalCitation('vn/nd/123-2020-cp/art-10', '2025-06-01');
    expect(nd123After?.status).toBe('amended');
    expect(nd123After?.activeCitation?.id).toBe('vn/nd/123-2020-cp/art-10');

    const nd126Before = resolveLegalCitation('vn/nd/126-2020-cp/art-8', '2021-10-15');
    expect(nd126Before?.status).toBe('effective');
    expect(nd126Before?.citation.summaryEn).toContain('75%');
    const listed2021 = listLegalCitations('2021-10-15').find((c) => c.id === 'vn/nd/126-2020-cp/art-8');
    expect(listed2021?.summaryEn).toContain('75%');
    const nd126After = resolveLegalCitation('vn/nd/126-2020-cp/art-8', '2022-10-30');
    expect(nd126After?.status).toBe('amended');
    expect(nd126After?.citation.summaryEn).toContain('80%');
  });

  it('lists all citations without date and filters active citations by asOfDate', () => {
    const all = listLegalCitations();
    expect(all.length).toBe(LEGAL_CITATION_IDS.length);

    const pre = listLegalCitations('2025-06-30').map((c) => c.id);
    expect(pre).toContain('vn/tt/219-2013-btc/art-15');
    expect(pre).not.toContain('vn/nd/181-2025-nd-cp/art-26');
    expect(pre).not.toContain('vn/luat/gtgt-48-2024-qh15/art-14');

    const post = listLegalCitations('2025-07-01').map((c) => c.id);
    expect(post).not.toContain('vn/tt/219-2013-btc/art-15');
    expect(post).toContain('vn/nd/181-2025-nd-cp/art-26');
    expect(post).toContain('vn/luat/gtgt-48-2024-qh15/art-14');

    const resolvedAll = listResolvedLegalCitations('2026-03-15');
    expect(resolvedAll.length).toBe(LEGAL_CITATION_IDS.length);
  });

  it('returns null for unknown citation IDs and throws on invalid asOfDate', () => {
    expect(resolveLegalCitation('vn/unknown/123', '2026-01-01')).toBeNull();
    expect(() => resolveLegalCitation('vn/tt/45-2013-btc/art-3', '2026-02-30')).toThrow(RangeError);
    expect(() => listLegalCitations('not-a-date')).toThrow(RangeError);
  });
});
