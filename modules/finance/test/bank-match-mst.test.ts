// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  propagateBankMatchMstToDraft,
  type BankMatchInvoiceForPropagation,
  type UnpostedBankDraft,
} from '../src/domain/bank-match-mst.ts';

const ORG = 'org-1';
const ENTITY = 'entity-1';

function makeDraft(overrides: Partial<UnpostedBankDraft> = {}): UnpostedBankDraft {
  return {
    id: 'draft-1',
    orgId: ORG,
    legalEntityId: ENTITY,
    posted: false,
    periodLocked: false,
    partyId: null,
    partnerTaxCode: null,
    partnerName: null,
    approvalStatus: 'pending',
    approvedBy: null,
    approvedAt: null,
    lines: [{ lineNo: 1, account: '331', amount: '5500000.50' }],
    ...overrides,
  };
}

function makeInvoice(overrides: Partial<BankMatchInvoiceForPropagation> = {}): BankMatchInvoiceForPropagation {
  return {
    orgId: ORG,
    legalEntityId: ENTITY,
    partyId: 'party-a',
    series: 'C26TAA',
    number: '0000012',
    total: '5500000.50',
    partnerTaxCode: '9900000010 001',
    partnerName: '  Cong ty TNHH  Mau ABC ',
    ...overrides,
  };
}

describe('bank-match partner MST and name propagation (Wave 32-1, #13399)', () => {
  it('propagates normalized 13-digit branch MST and partner name onto unposted bank draft header and lines', () => {
    const res = propagateBankMatchMstToDraft({
      draft: makeDraft(),
      bankLine: { amount: '-5500000.50', description: 'TT HD 12 MST 9900000010-001', ambiguous: false },
      match: {
        group: 'clean',
        why: null,
        candidateCount: 1,
        suggestedPartyId: 'party-a',
        matchedInvoices: [makeInvoice()],
      },
    });
    expect(res.propagated).toBe(true);
    expect(res.reason).toBe('propagated');
    expect(res.identityChanged).toBe(true);
    expect(res.approvalInvalidated).toBe(false);
    expect(res.draft.partyId).toBe('party-a');
    expect(res.draft.partnerTaxCode).toBe('9900000010-001');
    expect(res.draft.partnerName).toBe('Cong ty TNHH Mau ABC');
    expect(res.draft.lines[0]?.partnerTaxCode).toBe('9900000010-001');
    expect(res.draft.lines[0]?.partnerName).toBe('Cong ty TNHH Mau ABC');
  });

  it('invalidates prior approval when propagated partner identity changes, and preserves it when identical', () => {
    const changed = propagateBankMatchMstToDraft({
      draft: makeDraft({
        partyId: 'party-old',
        partnerTaxCode: '0301234567',
        partnerName: 'Cong ty Cu',
        approvalStatus: 'approved',
        approvedBy: 'user-approver',
        approvedAt: '2026-12-01T10:00:00Z',
      }),
      bankLine: { amount: '-5500000.50', description: 'TT HD 12', ambiguous: false },
      match: {
        group: 'clean',
        why: null,
        candidateCount: 1,
        suggestedPartyId: 'party-a',
        matchedInvoices: [makeInvoice()],
      },
    });
    expect(changed.propagated).toBe(true);
    expect(changed.identityChanged).toBe(true);
    expect(changed.approvalInvalidated).toBe(true);
    expect(changed.draft.approvalStatus).toBe('pending');
    expect(changed.draft.approvedBy).toBeNull();
    expect(changed.draft.approvedAt).toBeNull();

    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft({
          partyId: 'party-a',
          partnerTaxCode: '9900000010-001',
          partnerName: 'Cong ty TNHH Mau ABC',
          approvalStatus: 'approved',
          approvedBy: 'user-approver',
          approvedAt: '2026-12-01T10:00:00Z',
          lines: [
            {
              lineNo: 1,
              account: '331',
              amount: '5500000.50',
              partnerTaxCode: '0309999999',
              partnerName: 'Cong ty Khac',
            },
          ],
        }),
        bankLine: { amount: '-5500000.50', description: 'TT HD 12', ambiguous: false },
        match: {
          group: 'clean',
          why: null,
          candidateCount: 1,
          suggestedPartyId: 'party-a',
          matchedInvoices: [makeInvoice()],
        },
      }),
    ).toMatchObject({
      propagated: true,
      identityChanged: true,
      approvalInvalidated: true,
      draft: { approvalStatus: 'pending', approvedBy: null, approvedAt: null },
    });

    const unchanged = propagateBankMatchMstToDraft({
      draft: makeDraft({
        partyId: 'party-a',
        partnerTaxCode: '9900000010-001',
        partnerName: 'Cong ty TNHH Mau ABC',
        approvalStatus: 'approved',
        approvedBy: 'user-approver',
        approvedAt: '2026-12-01T10:00:00Z',
        lines: [
          {
            lineNo: 1,
            account: '331',
            amount: '5500000.50',
            partnerTaxCode: '9900000010-001',
            partnerName: 'Cong ty TNHH Mau ABC',
          },
        ],
      }),
      bankLine: { amount: '-5500000.50', description: 'TT HD 12', ambiguous: false },
      match: {
        group: 'clean',
        why: null,
        candidateCount: 1,
        suggestedPartyId: 'party-a',
        matchedInvoices: [makeInvoice()],
      },
    });
    expect(unchanged.propagated).toBe(true);
    expect(unchanged.identityChanged).toBe(false);
    expect(unchanged.approvalInvalidated).toBe(false);
    expect(unchanged.draft.approvalStatus).toBe('approved');
    expect(unchanged.draft.approvedBy).toBe('user-approver');

    // Empty line metadata inherits an already-approved matching header without spuriously invalidating approval.
    const inheritedEmptyLine = propagateBankMatchMstToDraft({
      draft: makeDraft({
        partyId: 'party-a',
        partnerTaxCode: '9900000010-001',
        partnerName: 'Cong ty TNHH Mau ABC',
        approvalStatus: 'approved',
        approvedBy: 'user-approver',
        approvedAt: '2026-12-01T10:00:00Z',
        lines: [{ lineNo: 1, account: '331', amount: '5500000.50' }],
      }),
      bankLine: { amount: '-5500000.50', description: 'TT HD 12', ambiguous: false },
      match: {
        group: 'clean',
        why: null,
        candidateCount: 1,
        suggestedPartyId: 'party-a',
        matchedInvoices: [makeInvoice()],
      },
    });
    expect(inheritedEmptyLine.propagated).toBe(true);
    expect(inheritedEmptyLine.identityChanged).toBe(false);
    expect(inheritedEmptyLine.approvalInvalidated).toBe(false);
    expect(inheritedEmptyLine.draft.approvalStatus).toBe('approved');
    expect(inheritedEmptyLine.draft.lines[0]?.partnerTaxCode).toBe('9900000010-001');
    expect(inheritedEmptyLine.draft.lines[0]?.partnerName).toBe('Cong ty TNHH Mau ABC');
  });

  it('skips ambiguous, multi-MST, amount-mismatch, posted, locked, cross-entity, and 12-digit CCCD matches', () => {
    const cleanMatch = {
      group: 'clean' as const,
      why: null,
      candidateCount: 1,
      suggestedPartyId: 'party-a',
      matchedInvoices: [makeInvoice()],
    };
    const cleanLine = { amount: '-5500000.50', description: 'TT HD 12', ambiguous: false };

    expect(propagateBankMatchMstToDraft({ draft: makeDraft({ posted: true }), bankLine: cleanLine, match: cleanMatch }).reason).toBe('draft_already_posted');
    expect(propagateBankMatchMstToDraft({ draft: makeDraft({ periodLocked: true }), bankLine: cleanLine, match: cleanMatch }).reason).toBe('period_locked');
    expect(propagateBankMatchMstToDraft({ draft: makeDraft(), bankLine: { ...cleanLine, ambiguous: true }, match: cleanMatch }).reason).toBe('ambiguous_bank_line');
    expect(propagateBankMatchMstToDraft({ draft: makeDraft(), bankLine: cleanLine, match: { ...cleanMatch, group: 'look', why: 'several' } }).reason).toBe('match_not_clean');
    expect(propagateBankMatchMstToDraft({ draft: makeDraft(), bankLine: cleanLine, match: { ...cleanMatch, candidateCount: 2 } }).reason).toBe('ambiguous_candidates');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT 9900000010 va 0301234567' },
        match: cleanMatch,
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 0301234567' },
        match: cleanMatch,
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010002' },
        match: cleanMatch,
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010 002' },
        match: cleanMatch,
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010 123' },
        match: cleanMatch,
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010-12' },
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ partnerTaxCode: '9900000010' })] },
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010--001' },
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ partnerTaxCode: '9900000010' })] },
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010--001' },
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ partnerTaxCode: '9900000010-001' })] },
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010- -001' },
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ partnerTaxCode: '9900000010' })] },
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, description: 'TT MST 9900000010  001' },
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ partnerTaxCode: '9900000010' })] },
      }).reason,
    ).toBe('multi_mst_detected');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: { ...cleanLine, amount: '-5500000.51' },
        match: cleanMatch,
      }).reason,
    ).toBe('amount_mismatch');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: cleanLine,
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ legalEntityId: 'entity-2' })] },
      }).reason,
    ).toBe('scope_mismatch');
    expect(
      propagateBankMatchMstToDraft({
        draft: makeDraft(),
        bankLine: cleanLine,
        match: { ...cleanMatch, matchedInvoices: [makeInvoice({ partnerTaxCode: '001200012345' })] },
      }).reason,
    ).toBe('invalid_partner_mst');
  });
});
