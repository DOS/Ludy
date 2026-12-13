// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16C (#7408, S16-3): 05-2/BK-QTT-TNCN appendix export for external contractors/CTVs
// (non-resident 20% & resident without labor contract 10% / 08/CK-TNCN).
// Pure builder + MFA-audited DB loader mirroring `declarations.ts` and `declaration-export.ts`.
// No HTKK XML export until #2536 XSD clearance; never stores decrypted PII or emits JS floats for money.
import { HR_DECLARATION_MAX_PEOPLE, HR_ERASED_NAME, type HrDeclarationDocument } from '@ludy/kernel-contract';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { CONTRACTOR_NATIONAL_ID_PLACE, CONTRACTOR_TAX_CODE_PLACE, contractorSubjectOf } from './contractors.ts';
import { assertLegalEntityAllowed, legalEntityScopeSql } from './employees.ts';
import {
  DECLARATION_NOT_SENT,
  DECLARATION_NOTICE,
  PLAN_ROWS_CONFIRMED,
  fallbackTaxCode,
  type DeclarationColumn,
  type DeclarationEmployer,
  type DeclarationSheet,
} from './declarations.ts';

export const CONTRACTOR_DECLARATION_KINDS = ['qtt_05_2'] as const;

export const QTT_05_2_LAYOUT = {
  form: '05-2/BK-QTT-TNCN (Thông tư 80/2021/TT-BTC)',
  version: 'ludy-hr-05-2-qtt/1',
} as const;

const PLAN_ROW_PIT = 14;

export function qtt052DraftBanner(): string | null {
  if (PLAN_ROWS_CONFIRMED.has(PLAN_ROW_PIT)) return null;
  return `BẢN NHÁP: dòng ${PLAN_ROW_PIT} của kế hoạch tiền lương (docs/plan/payroll.md, mục 5) chưa được kế toán xác nhận (#2535) và chưa có XSD HTKK chính thức (#2536). Hãy đối chiếu với biểu mẫu chính thức trước khi khai.`;
}

export interface Qtt052ContractorRow {
  contractorId: string;
  name: string;
  erased: boolean;
  residencyStatus: 'resident' | 'non_resident';
  taxCode: string | null;
  identityNumber: string | null;
  hasActiveCommitment08: boolean;
  payoutCount: number;
  gross: string;
  withheldBase: string;
  pit: string;
  net: string;
  splitWarningCount: number;
}

export interface Qtt052Input {
  year: number;
  employer: DeclarationEmployer;
  contractors: readonly Qtt052ContractorRow[];
  approvedPayoutCount?: number;
}

const text = (value: string | null | undefined): string => value ?? '';
const zero = (): DecimalValue => money(0);
const fixed = (value: DecimalValue): string => value.toDecimalPlaces(2).toFixed(2);
const byName = <T extends { name: string; contractorId: string }>(a: T, b: T): number =>
  a.name.localeCompare(b.name, 'vi') || a.contractorId.localeCompare(b.contractorId);

const QTT_05_2_COLUMNS: DeclarationColumn[] = [
  { key: 'seq', header: 'STT', kind: 'count' },
  { key: 'name', header: 'Họ và tên', kind: 'text' },
  { key: 'taxCode', header: 'Mã số thuế', kind: 'text' },
  { key: 'identityNumber', header: 'Số định danh / CCCD / Hộ chiếu', kind: 'text' },
  { key: 'residency', header: 'Cư trú / Không cư trú', kind: 'text' },
  { key: 'payoutCount', header: 'Số lượt chi trả', kind: 'count' },
  { key: 'gross', header: 'Tổng thu nhập chịu thuế đã chi trả', kind: 'money' },
  { key: 'withheldBase', header: 'Thu nhập tính thuế đã khấu trừ', kind: 'money' },
  { key: 'pit', header: 'Số thuế đã khấu trừ', kind: 'money' },
  { key: 'net', header: 'Thực chi sau thuế', kind: 'money' },
  { key: 'commitment08', header: 'Cam kết 08/CK-TNCN', kind: 'text' },
  { key: 'note', header: 'Ghi chú', kind: 'text' },
];

export function buildQtt052(input: Qtt052Input): Omit<HrDeclarationDocument, 'used'> {
  const sorted = [...input.contractors].sort(byName);
  let residentCount = 0;
  let nonResidentCount = 0;
  let commitmentCount = 0;
  let missingTaxCode = 0;
  let missingIdentity = 0;
  let splitWarnPeople = 0;
  let totalPayouts = 0;
  let totalGross = zero();
  let totalWithheldBase = zero();
  let totalPit = zero();
  let totalNet = zero();

  const rows: Record<string, string>[] = sorted.map((c, index) => {
    const gross = money(c.gross);
    const withheldBase = money(c.withheldBase);
    const pit = money(c.pit);
    const net = money(c.net);

    totalPayouts += c.payoutCount;
    totalGross = totalGross.plus(gross);
    totalWithheldBase = totalWithheldBase.plus(withheldBase);
    totalPit = totalPit.plus(pit);
    totalNet = totalNet.plus(net);

    if (c.residencyStatus === 'non_resident') nonResidentCount += 1;
    else residentCount += 1;
    if (c.hasActiveCommitment08) commitmentCount += 1;

    const issues: string[] = [];
    if (c.erased) {
      issues.push('Hồ sơ đã xóa thông tin định danh theo PDPL');
    } else {
      if (!c.taxCode) {
        missingTaxCode += 1;
        issues.push('Thiếu mã số thuế');
      }
      if (!c.identityNumber) {
        missingIdentity += 1;
        issues.push('Thiếu số CCCD/hộ chiếu');
      }
    }
    if (c.residencyStatus === 'non_resident') {
      issues.push('Không cư trú (khấu trừ 20%)');
    }
    if (c.splitWarningCount > 0) {
      splitWarnPeople += 1;
      issues.push(`Có ${c.splitWarningCount} lượt cảnh báo tách chi trả trong tháng`);
    }

    return {
      seq: String(index + 1),
      name: c.name,
      taxCode: text(c.taxCode),
      identityNumber: text(c.identityNumber),
      residency: c.residencyStatus === 'non_resident' ? 'Không cư trú' : 'Cư trú',
      payoutCount: String(c.payoutCount),
      gross: fixed(gross),
      withheldBase: fixed(withheldBase),
      pit: fixed(pit),
      net: fixed(net),
      commitment08: c.hasActiveCommitment08 ? `Có (năm ${input.year})` : '',
      note: issues.join('; '),
    };
  });

  const summarySheet: DeclarationSheet = {
    name: 'Tong hop 05-2',
    title: `Tổng hợp phụ lục 05-2/BK-QTT-TNCN năm ${input.year}`,
    columns: [
      { key: 'item', header: 'Chỉ tiêu', kind: 'text' },
      { key: 'value', header: 'Giá trị', kind: 'text' },
    ],
    rows: [
      { item: 'Tổng số cá nhân được chi trả trong năm', value: String(sorted.length) },
      { item: 'Trong đó: cá nhân cư trú (khấu trừ 10% / cam kết 08)', value: String(residentCount) },
      { item: 'Trong đó: cá nhân không cư trú (khấu trừ 20%)', value: String(nonResidentCount) },
      { item: 'Số cá nhân có cam kết 08/CK-TNCN', value: String(commitmentCount) },
      { item: 'Tổng số lượt chi trả đã duyệt hoặc đã chi', value: String(totalPayouts) },
      { item: 'Tổng thu nhập chịu thuế đã chi trả', value: fixed(totalGross) },
      { item: 'Thu nhập tính thuế đã khấu trừ (10% / 20%)', value: fixed(totalWithheldBase) },
      { item: 'Tổng số thuế TNCN đã khấu trừ', value: fixed(totalPit) },
      { item: 'Tổng thực chi sau thuế', value: fixed(totalNet) },
    ],
  };

  const detailSheet: DeclarationSheet = {
    name: '05-2-BK-QTT-TNCN',
    title: `Bảng kê chi tiết cá nhân nộp thuế toàn phần (05-2/BK-QTT-TNCN) năm ${input.year}`,
    columns: QTT_05_2_COLUMNS,
    rows,
    totals: {
      name: 'Cộng',
      payoutCount: String(totalPayouts),
      gross: fixed(totalGross),
      withheldBase: fixed(totalWithheldBase),
      pit: fixed(totalPit),
      net: fixed(totalNet),
    },
  };

  const notes: string[] = [
    'Số liệu lấy từ các lượt chi trả CTV/thời vụ đã duyệt hoặc đã chi trả trong năm; các khoản nháp hoặc đã hủy không nằm trong bảng kê.',
    'Chưa xuất tệp XML HTKK cho phụ lục 05-2/BK-QTT-TNCN cho đến khi chốt kiểm tra XSD chính thức (#2536).',
    'Ludy không nộp và không ký thay trên Cổng Thuế điện tử (thuedientu.gdt.gov.vn) hay HTKK.',
  ];
  if (missingTaxCode > 0) {
    notes.push(`${missingTaxCode} cá nhân chưa có mã số thuế trong hồ sơ: bổ sung trước khi khai.`);
  }
  if (missingIdentity > 0) {
    notes.push(`${missingIdentity} cá nhân chưa có số CCCD/hộ chiếu trong hồ sơ.`);
  }
  if (splitWarnPeople > 0) {
    notes.push(`${splitWarnPeople} cá nhân có cảnh báo tách nhỏ chi trả trong cùng tháng: kiểm tra lại nghĩa vụ khấu trừ 10%.`);
  }

  const header: { label: string; value: string }[] = [
    { label: 'Đơn vị', value: input.employer.name },
    { label: 'Mã số thuế', value: text(input.employer.taxCode) },
    { label: 'Địa chỉ', value: text(input.employer.address) },
    { label: 'Năm tính thuế', value: String(input.year) },
    {
      label: 'Lượt chi trả CTV đã duyệt/đã chi',
      value: String(input.approvedPayoutCount ?? totalPayouts),
    },
  ];

  return {
    kind: 'qtt_05_2',
    notice: DECLARATION_NOTICE,
    notSent: DECLARATION_NOT_SENT,
    layout: { form: QTT_05_2_LAYOUT.form, version: QTT_05_2_LAYOUT.version },
    draft: qtt052DraftBanner(),
    title: `${DECLARATION_NOTICE} 05-2/BK-QTT-TNCN năm ${input.year}`,
    header,
    sheets: [summarySheet, detailSheet],
    notes,
  };
}

export async function loadQtt052Document(
  ctx: QueryContext,
  legalEntityId: string,
  employer: DeclarationEmployer,
  year: number,
  options?: { openSealed?: boolean },
): Promise<HrDeclarationDocument> {
  await assertLegalEntityAllowed(ctx, legalEntityId);
  const openSealed = options?.openSealed ?? true;
  const fromMonth = `${year}-01`;
  const toMonth = `${year}-12`;

  const payoutRows = await ctx.trx
    .selectFrom('ludy_hr.contractor_payout')
    .select([
      'contractor_id',
      'gross_amount',
      'pit_amount',
      'net_amount',
      'exemption_commitment_id',
      'split_payment_warning',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('status', 'in', ['approved', 'paid'])
    .where('payout_month', '>=', fromMonth)
    .where('payout_month', '<=', toMonth)
    .where(legalEntityScopeSql('legal_entity_id'))
    .execute();

  const aggByContractor = new Map<
    string,
    {
      payoutCount: number;
      gross: DecimalValue;
      withheldBase: DecimalValue;
      pit: DecimalValue;
      net: DecimalValue;
      usedCommitment: boolean;
      splitWarningCount: number;
    }
  >();

  for (const p of payoutRows) {
    const gross = money(p.gross_amount);
    const pit = money(p.pit_amount);
    const net = money(p.net_amount);
    const prev = aggByContractor.get(p.contractor_id) ?? {
      payoutCount: 0,
      gross: zero(),
      withheldBase: zero(),
      pit: zero(),
      net: zero(),
      usedCommitment: false,
      splitWarningCount: 0,
    };
    prev.payoutCount += 1;
    prev.gross = prev.gross.plus(gross);
    if (pit.gt(0)) prev.withheldBase = prev.withheldBase.plus(gross);
    prev.pit = prev.pit.plus(pit);
    prev.net = prev.net.plus(net);
    if (p.exemption_commitment_id !== null) prev.usedCommitment = true;
    if (p.split_payment_warning) prev.splitWarningCount += 1;
    aggByContractor.set(p.contractor_id, prev);
  }

  const contractorIds = [...aggByContractor.keys()];
  if (contractorIds.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} cộng tác viên trong bảng kê này; không xuất được một lần`,
    );
  }

  const contractorRows =
    contractorIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.contractor')
          .select([
            'id',
            'display_name',
            'residency_status',
            'erased_at',
            'national_id_sealed',
            'tax_code_sealed',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('id', 'in', contractorIds)
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute();

  if (contractorRows.length !== contractorIds.length) {
    throw new DomainError('HR_CONTRACTOR_NOT_FOUND', 409, 'Một khoản chi trả nêu cộng tác viên không còn trong danh sách');
  }

  const commitmentRows =
    contractorIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.contractor_commitment')
          .select(['contractor_id'])
          .where('org_id', '=', ctx.orgId)
          .where('contractor_id', 'in', contractorIds)
          .where('tax_year', '=', year)
          .where('status', '=', 'active')
          .execute();
  const activeCommitments = new Set(commitmentRows.map((c) => c.contractor_id));

  // Open only tax code & national ID for non-erased contractors present in the period (never bank accounts, never erased records).
  const clearMap = new Map<string, { taxCode?: string; identityNumber?: string }>();
  if (openSealed) {
    const sealedItems: { sealed: string; place: string; ref: string }[] = [];
    const slots: { contractorId: string; field: 'taxCode' | 'identityNumber' }[] = [];
    for (const c of contractorRows) {
      if (c.erased_at !== null) continue;
      const ref = contractorSubjectOf(c.id);
      if (c.tax_code_sealed !== null) {
        sealedItems.push({ sealed: c.tax_code_sealed, place: CONTRACTOR_TAX_CODE_PLACE, ref });
        slots.push({ contractorId: c.id, field: 'taxCode' });
      }
      if (c.national_id_sealed !== null) {
        sealedItems.push({ sealed: c.national_id_sealed, place: CONTRACTOR_NATIONAL_ID_PLACE, ref });
        slots.push({ contractorId: c.id, field: 'identityNumber' });
      }
    }
    const opened = sealedItems.length === 0 ? [] : await ctx.openMany(sealedItems);
    slots.forEach((slot, i) => {
      const val = opened[i];
      if (typeof val === 'string') {
        const prev = clearMap.get(slot.contractorId) ?? {};
        clearMap.set(slot.contractorId, { ...prev, [slot.field]: val });
      }
    });
  }

  let taxCodeFromIdentity = 0;
  const contractors: Qtt052ContractorRow[] = contractorRows.map((c) => {
    const erased = c.erased_at !== null;
    const clear = clearMap.get(c.id) ?? {};
    const agg = aggByContractor.get(c.id)!;
    const fallback = !clear.taxCode ? fallbackTaxCode(clear.identityNumber) : null;
    if (!erased && !clear.taxCode && fallback !== null) {
      taxCodeFromIdentity += 1;
    }
    return {
      contractorId: c.id,
      name: erased ? HR_ERASED_NAME : c.display_name,
      erased,
      residencyStatus: c.residency_status as 'resident' | 'non_resident',
      taxCode: erased ? null : (clear.taxCode ?? fallback),
      identityNumber: erased ? null : (clear.identityNumber ?? null),
      hasActiveCommitment08: !erased && (activeCommitments.has(c.id) || agg.usedCommitment),
      payoutCount: agg.payoutCount,
      gross: agg.gross.toFixed(),
      withheldBase: agg.withheldBase.toFixed(),
      pit: agg.pit.toFixed(),
      net: agg.net.toFixed(),
      splitWarningCount: agg.splitWarningCount,
    };
  });

  const document = buildQtt052({
    year,
    employer,
    contractors,
    approvedPayoutCount: payoutRows.length,
  });

  if (taxCodeFromIdentity > 0) {
    document.notes.push(
      `${taxCodeFromIdentity} cá nhân chưa có mã số thuế riêng trong hồ sơ nên cột mã số thuế lấy số định danh cá nhân (từ 2025-07-01 hai số này thường trùng nhau): kiểm tra lại.`,
    );
  }
  if (employer.taxCode === null) {
    document.notes.push('Đơn vị chưa có mã số thuế trong hồ sơ pháp nhân.');
  }

  return {
    ...document,
    used: { months: [] },
  };
}
