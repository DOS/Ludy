// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for TK 33312 customs VAT tie-out engine (Refs #13836).
import { describe, expect, it } from 'vitest';
import { zCustomsNonNegativeMoney, zCustomsPositiveDecimal, type CustomsGntReceipt, type VnaccsDeclaration } from '@ludy/kernel-contract';
import {
  CustomsTieOutError,
  ZERO_CUSTOMS_LEDGER_SNAPSHOT,
  buildCustomsDraftVouchers,
  classifyCustomsGntReceipt,
  computeCustomsVat01Defaults,
  reconcileCustomsImportVat,
} from '../src/domain/customs-vat-tieout.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const LE = '22222222-2222-4222-8222-222222222222';

function decl(overrides: Partial<VnaccsDeclaration> = {}): VnaccsDeclaration {
  return {
    id: 'cd_test_1',
    orgId: ORG,
    legalEntityId: LE,
    period: '2026-09',
    declarationNo: '105001112220',
    declarationTypeCode: 'A11',
    direction: 'import',
    clearanceDate: '2026-09-12',
    currencyCode: 'VND',
    customsExchangeRate: '1',
    cifForeign: '100000000',
    cifVnd: '100000000',
    importDutyVnd: '5000000',
    sctVnd: '0',
    envTaxVnd: '0',
    importVatVnd: '10500000',
    totalTaxesVnd: '15500000',
    hsLines: [],
    sourceFormat: 'structured',
    warnings: [],
    ...overrides,
  };
}

function gnt(overrides: Partial<CustomsGntReceipt> = {}): CustomsGntReceipt {
  return {
    id: 'gnt_1',
    orgId: ORG,
    legalEntityId: LE,
    period: '2026-09',
    receiptNo: 'GNT-1702-01',
    paymentDate: '2026-09-14',
    taxType: 'VAT',
    budgetSubCode: '1702',
    amount: '10500000',
    ...overrides,
  };
}

describe('customs-vat-tieout', () => {
  it('returns no_data when org has zero declarations, GNT receipts, and TK 33312 ledger activity (#13707)', () => {
    const res = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(res.hasData).toBe(false);
    expect(res.status).toBe('no_data');
    expect(res.passed).toBe(false);
    expect(res.draftVouchers).toEqual([]);
    expect(
      computeCustomsVat01Defaults({ orgId: ORG, legalEntityId: LE, period: '2026-09', declarations: [] }),
    ).toBeUndefined();
  });

  it('reconciles exact TK 33312 & TK 3333 match and excludes domestic GNT subcodes and exports', () => {
    const res = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [
        decl(),
        decl({ id: 'cd_exp_1', declarationNo: '305001112220', direction: 'export', cifVnd: '90000000', importVatVnd: '0', importDutyVnd: '0', totalTaxesVnd: '0' }),
      ],
      gntReceipts: [
        gnt(),
        gnt({ id: 'gnt_dom_vat', receiptNo: 'GNT-DOM-1701', budgetSubCode: '1701', amount: '9999999' }),
        gnt({ id: 'gnt_dom_env', receiptNo: 'GNT-DOM-2001', budgetSubCode: '2001', amount: '500000' }),
      ],
      ledger: {
        tb33312PeriodCredit: '10500000',
        tb33312PeriodDebit: '10500000',
        tb33312ClosingNet: '0',
        tb1331PeriodDebit: '10500000',
        tb3333PeriodCredit: '5000000',
        tb3332PeriodCredit: '0',
        tb33381PeriodCredit: '0',
      },
      hasLedgerActivity: true,
      htkkCt23a: '105000000',
      htkkCt24a: '10500000',
    });

    expect(res.hasData).toBe(true);
    expect(res.passed).toBe(true);
    expect(res.status).toBe('matched');
    expect(res.totals.excludedExportCount).toBe(1);
    expect(res.totals.excludedDomesticGntCount).toBe(2);
    expect(res.totals.gntImportVatPaidVnd).toBe('10500000');
    expect(res.vat01GtgtSummary.ct23aComputed).toBe('105000000');
    expect(res.vat01GtgtSummary.ct24aComputed).toBe('10500000');
    expect(res.vat01GtgtSummary.ct24aBasis).toBe('gnt_verified_min');
    // Fully booked period emits no shortfall draft vouchers.
    expect(res.draftVouchers).toHaveLength(0);

    // Unbooked period emits accrual, payment, and duty drafts.
    const unbooked = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [decl()],
      gntReceipts: [gnt()],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(unbooked.draftVouchers.length).toBeGreaterThanOrEqual(2);

    // Per-declaration GNT cap: a 10M receipt linked only to decl A (1M VAT) must NOT verify decl B (9M VAT).
    const perDeclCap = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [
        decl({ id: 'cd_a', declarationNo: '105002223330', importVatVnd: '1000000' }),
        decl({ id: 'cd_b', declarationNo: '105004445550', importVatVnd: '9000000' }),
      ],
      gntReceipts: [gnt({ id: 'gnt_a', receiptNo: 'GNT-A', declarationNo: '105002223330', amount: '10000000' })],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(perDeclCap.vat01GtgtSummary.ct24aBasis).toBe('gnt_verified_min');
    expect(perDeclCap.vat01GtgtSummary.ct24aComputed).toBe('1000000');

    const perDeclDefaults = computeCustomsVat01Defaults({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      declarations: [
        decl({ id: 'cd_a', declarationNo: '105002223330', importVatVnd: '1000000' }),
        decl({ id: 'cd_b', declarationNo: '105004445550', importVatVnd: '9000000' }),
      ],
      gntReceipts: [gnt({ id: 'gnt_a', receiptNo: 'GNT-A', declarationNo: '105002223330', amount: '10000000' })],
    });
    expect(perDeclDefaults?.importedGoodsVat).toBe('1000000');
  });

  it('keeps [24a] unverified when only non-VAT GNT (1901) or unmatched declaration GNT (1702) is present', () => {
    const dutyOnly = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [decl({ importVatVnd: '10500000' })],
      gntReceipts: [gnt({ id: 'gnt-1901', receiptNo: 'GNT-1901-01', budgetSubCode: '1901', amount: '5000000' })],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(dutyOnly.sourcesPresent.gntReceipts).toBe(false);
    expect(dutyOnly.vat01GtgtSummary.ct24aBasis).toBe('declarations_only');
    expect(dutyOnly.vat01GtgtSummary.ct24aComputed).toBe('10500000');
    expect(dutyOnly.findings.map((f) => f.ruleCode)).toContain('MISSING_GNT_NSNN_RECEIPTS');

    const unmatched = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [decl({ importVatVnd: '10500000' })],
      gntReceipts: [gnt({ id: 'gnt-unm', receiptNo: 'GNT-1702-UNM', declarationNo: 'OTHER-999', amount: '3000000' })],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(unmatched.sourcesPresent.gntReceipts).toBe(false);
    expect(unmatched.vat01GtgtSummary.ct24aBasis).toBe('declarations_only');
    expect(unmatched.vat01GtgtSummary.ct24aComputed).toBe('10500000');
    expect(unmatched.findings.map((f) => f.ruleCode)).toContain('CUSTOMS_VAT_GNT_UNMATCHED_DECLARATION');

    const nextMonthGnt = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [decl({ importVatVnd: '10500000' })],
      gntReceipts: [gnt({ id: 'gnt-oct', receiptNo: 'GNT-1702-OCT', paymentDate: '2026-10-05', amount: '10500000' })],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(nextMonthGnt.findings.map((f) => f.ruleCode)).toContain('CUSTOMS_GNT_OUT_OF_PERIOD');
  });

  it('caps [24a] at min(VNACCS VAT, verified GNT 1702 paid) and rejects duplicates', () => {
    const res = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt99',
      declarations: [decl({ importVatVnd: '10500000' })],
      gntReceipts: [gnt({ amount: '8000000' })],
      ledger: {
        ...ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        tb33312PeriodCredit: '10500000',
        tb33312PeriodDebit: '8000000',
        tb33312ClosingNet: '2500000',
      },
      hasLedgerActivity: true,
    });

    expect(res.passed).toBe(false);
    expect(res.status).toBe('mismatch');
    expect(res.vat01GtgtSummary.ct24aComputed).toBe('8000000');
    expect(res.vat01GtgtSummary.ct24aBasis).toBe('gnt_verified_min');
    const ruleCodes = res.findings.map((f) => f.ruleCode);
    expect(ruleCodes).toContain('CUSTOMS_VAT_GNT_MISMATCH');
    expect(ruleCodes).toContain('CUSTOMS_VAT_TB_33312_CLOSING_BALANCE');
    const tt99PayDraft = res.draftVouchers.find((d) => d.kind === 'import_vat_payment');
    expect(tt99PayDraft).toBeUndefined();
    const tt99PreviewDrafts = buildCustomsDraftVouchers({
      period: '2026-09',
      entryDate: '2026-09-30',
      paymentEntryDate: '2026-09-20',
      regime: 'tt99',
      vnaccsImportVatVnd: '0',
      vnaccsImportDutyVnd: '0',
      gntImportVatPaidVnd: '8000000',
    });
    expect(tt99PreviewDrafts[0]?.lines.some((l) => l.account === '112' && l.credit === '8000000')).toBe(true);
    expect(tt99PreviewDrafts[0]?.description).toContain('[CUSTOMS:GNT1702:2026-09:2026-09-20]');

    // Multi-date GNT 1702 receipts emit one dated draft per date and subtract only each date's posted debit.
    const multiDate = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt99',
      declarations: [decl({ importVatVnd: '10500000' })],
      gntReceipts: [
        gnt({ id: 'g1', receiptNo: 'GNT-1', paymentDate: '2026-09-19', amount: '5000000' }),
        gnt({ id: 'g2', receiptNo: 'GNT-2', paymentDate: '2026-09-20', amount: '5500000' }),
      ],
      ledger: {
        ...ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        tb33312PeriodDebit: '5000000',
        tb33312DebitByDate: { '2026-09-19': '5000000' },
      },
      hasLedgerActivity: true,
    });
    const payDrafts = multiDate.draftVouchers.filter((d) => d.kind === 'import_vat_payment');
    expect(payDrafts).toHaveLength(1);
    expect(payDrafts[0]?.date).toBe('2026-09-20');
    expect(payDrafts[0]?.total).toBe('5500000');
    expect(payDrafts[0]?.description).toContain('[CUSTOMS:GNT1702:2026-09:2026-09-20]');

    // A manual Dr 33312 posted on a different bank-statement date still absorbs the receipt shortfall.
    const diffDateBooked = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt99',
      declarations: [decl({ importVatVnd: '10000000' })],
      gntReceipts: [gnt({ id: 'g3', receiptNo: 'GNT-3', paymentDate: '2026-09-19', amount: '10000000' })],
      ledger: {
        ...ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        tb33312PeriodDebit: '10000000',
        tb33312DebitByDate: { '2026-09-20': '10000000' },
      },
      hasLedgerActivity: true,
    });
    expect(diffDateBooked.draftVouchers.filter((d) => d.kind === 'import_vat_payment')).toHaveLength(0);

    // Reload scenario: day 1 (09-19) is already customs-tagged & posted; later session submits ONLY day 2 (09-20).
    // Day 1's tagged debit must NEVER reduce day 2's draft via FIFO.
    const day2Only = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt99',
      declarations: [decl({ importVatVnd: '10500000' })],
      gntReceipts: [gnt({ id: 'g4', receiptNo: 'GNT-4', paymentDate: '2026-09-20', amount: '5500000' })],
      ledger: {
        ...ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        tb33312PeriodDebit: '5000000',
        tb33312DebitByDate: { '2026-09-19': '5000000' },
        tb33312TaggedDebitByDate: { '2026-09-19': '5000000' },
        tb33312UntaggedDebitByDate: {},
        tb33312UntaggedDebit: '0',
      },
      hasLedgerActivity: true,
    });
    const day2Drafts = day2Only.draftVouchers.filter((d) => d.kind === 'import_vat_payment');
    expect(day2Drafts).toHaveLength(1);
    expect(day2Drafts[0]?.date).toBe('2026-09-20');
    expect(day2Drafts[0]?.total).toBe('5500000');

    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt133',
        declarations: [decl(), decl({ id: 'cd_dup' })],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_RECORD' }));

    // 12-digit amended declaration pair (same 11-digit base) must be rejected to prevent double-counting.
    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt133',
        declarations: [
          decl({ id: 'cd_orig', declarationNo: '105008887770' }),
          decl({ id: 'cd_amend', declarationNo: '105008887771' }),
        ],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_RECORD' }));

    // GNT referencing original 12-digit number (...0) matches amended declaration (...1).
    const amendedGntMatch = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [decl({ id: 'cd_amend', declarationNo: '105008887771', importVatVnd: '10500000' })],
      gntReceipts: [gnt({ declarationNo: '105008887770', amount: '10500000' })],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(amendedGntMatch.vat01GtgtSummary.ct24aBasis).toBe('gnt_verified_min');

    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'us_gaap',
        declarations: [],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(CustomsTieOutError);
  });

  it('refuses TT58 regime and cross-tenant/cross-period inputs', () => {
    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt58',
        declarations: [],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(CustomsTieOutError);

    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt133',
        declarations: [decl({ orgId: '99999999-9999-4999-8999-999999999999' })],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'TENANT_SCOPE_MISMATCH' }));

    // Regression: oversized malformed decimals must fail fast without quadratic regex backtracking.
    const started = Date.now();
    expect(zCustomsPositiveDecimal.safeParse(`0.${'1'.repeat(900_000)}x`).success).toBe(false);
    expect(zCustomsNonNegativeMoney.safeParse(`0.${'1'.repeat(900_000)}x`).success).toBe(false);
    expect(zCustomsPositiveDecimal.safeParse('0.0005').success).toBe(true);
    expect(zCustomsPositiveDecimal.safeParse('0.0').success).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('rejects contradictory GNT budgetSubCode vs customsTaxKind (Batch 109 P1 #2)', () => {
    const known = new Set(['10500111222']);

    // Domestic VAT subcode 1701 with import_vat must fail closed instead of inflating paid import VAT.
    expect(() =>
      classifyCustomsGntReceipt(gnt({ budgetSubCode: '1701', customsTaxKind: 'import_vat' }), known),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      classifyCustomsGntReceipt(gnt({ budgetSubCode: '2001', customsTaxKind: 'env_tax' }), known),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      classifyCustomsGntReceipt(gnt({ budgetSubCode: '1901', customsTaxKind: 'import_vat' }), known),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() =>
      classifyCustomsGntReceipt(gnt({ budgetSubCode: '1702', customsTaxKind: 'import_duty' }), known),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt133',
        declarations: [decl()],
        gntReceipts: [gnt({ budgetSubCode: '1701', customsTaxKind: 'import_vat' })],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    expect(() =>
      computeCustomsVat01Defaults({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        declarations: [decl()],
        gntReceipts: [gnt({ budgetSubCode: '1701', customsTaxKind: 'import_vat' })],
      }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));

    // Valid matching / omitted / unknown subcodes continue to classify cleanly, and domestic_vat excludes safely.
    expect(classifyCustomsGntReceipt(gnt({ budgetSubCode: '1702', customsTaxKind: 'import_vat' }), known)).toBe('import_vat');
    expect(classifyCustomsGntReceipt(gnt({ budgetSubCode: undefined, customsTaxKind: 'import_vat' }), known)).toBe('import_vat');
    expect(classifyCustomsGntReceipt(gnt({ budgetSubCode: '9999', customsTaxKind: 'import_vat' }), known)).toBe('import_vat');
    expect(classifyCustomsGntReceipt(gnt({ budgetSubCode: '1702', customsTaxKind: 'domestic_vat' }), known)).toBe('domestic_excluded');
    expect(classifyCustomsGntReceipt(gnt({ budgetSubCode: '1701', customsTaxKind: undefined }), known)).toBe('domestic_excluded');
  });

  it('deduplicates GNT receipts by canonical 11-digit VNACCS declaration key (Batch 109 P1 #3)', () => {
    const dupReceipts = [
      gnt({ id: 'gnt-orig', receiptNo: 'GNT-AMEND-1', budgetSubCode: '1702', declarationNo: '105008887770', amount: '5000000' }),
      gnt({ id: 'gnt-amend', receiptNo: 'GNT-AMEND-1', budgetSubCode: '1702', declarationNo: '105008887771', amount: '5000000' }),
    ];

    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt133',
        declarations: [decl({ declarationNo: '105008887770', importVatVnd: '10500000' })],
        gntReceipts: dupReceipts,
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_RECORD' }));

    expect(() =>
      computeCustomsVat01Defaults({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        declarations: [decl({ declarationNo: '105008887770', importVatVnd: '10500000' })],
        gntReceipts: dupReceipts,
      }),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_RECORD' }));

    // Blank vs omitted declarationNo also dedupes cleanly.
    expect(() =>
      computeCustomsVat01Defaults({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        declarations: [decl({ declarationNo: '105008887770', importVatVnd: '10500000' })],
        gntReceipts: [
          gnt({ id: 'gnt-blank-1', receiptNo: 'GNT-UNLINKED', budgetSubCode: '1702', declarationNo: undefined }),
          gnt({ id: 'gnt-blank-2', receiptNo: 'GNT-UNLINKED', budgetSubCode: '1702', declarationNo: '   ' }),
        ],
      }),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_RECORD' }));

    // Duplicate import VAT receipt where one copy omits budgetSubCode (inferred via VAT + declarationNo) is also rejected.
    expect(() =>
      reconcileCustomsImportVat({
        orgId: ORG,
        legalEntityId: LE,
        period: '2026-09',
        regime: 'tt133',
        declarations: [decl({ declarationNo: '105008887770', importVatVnd: '10500000' })],
        gntReceipts: [
          gnt({ id: 'gnt-sub-1702', receiptNo: 'GNT-OMIT-SUB', budgetSubCode: '1702', declarationNo: '105008887770', amount: '5000000' }),
          gnt({ id: 'gnt-sub-none', receiptNo: 'GNT-OMIT-SUB', budgetSubCode: undefined, taxType: 'VAT', declarationNo: '105008887771', amount: '5000000' }),
        ],
        ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
        hasLedgerActivity: false,
      }),
    ).toThrow(expect.objectContaining({ code: 'DUPLICATE_RECORD' }));

    // Same receipt number paying two distinct import duty subcodes (1901 vs 1902) remains valid.
    const distinctDuty = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [decl({ declarationNo: '105008887770', importDutyVnd: '5000000' })],
      gntReceipts: [
        gnt({ id: 'gnt-duty-1901', receiptNo: 'GNT-DUTY', budgetSubCode: '1901', declarationNo: '105008887770', amount: '2000000' }),
        gnt({ id: 'gnt-duty-1902', receiptNo: 'GNT-DUTY', budgetSubCode: '1902', declarationNo: '105008887770', amount: '3000000' }),
      ],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(distinctDuty.totals.gntImportDutyPaidVnd).toBe('5000000');

    // Same receipt number paying two distinct declarations remains valid.
    const distinct = reconcileCustomsImportVat({
      orgId: ORG,
      legalEntityId: LE,
      period: '2026-09',
      regime: 'tt133',
      declarations: [
        decl({ id: 'cd-1', declarationNo: '105008887770', importVatVnd: '5000000' }),
        decl({ id: 'cd-2', declarationNo: '105009998880', importVatVnd: '5000000' }),
      ],
      gntReceipts: [
        gnt({ id: 'gnt-d1', receiptNo: 'GNT-MULTI', budgetSubCode: '1702', declarationNo: '105008887770', amount: '5000000' }),
        gnt({ id: 'gnt-d2', receiptNo: 'GNT-MULTI', budgetSubCode: '1702', declarationNo: '105009998880', amount: '5000000' }),
      ],
      ledger: ZERO_CUSTOMS_LEDGER_SNAPSHOT,
      hasLedgerActivity: false,
    });
    expect(distinct.totals.gntImportVatPaidVnd).toBe('10000000');
  });
});
