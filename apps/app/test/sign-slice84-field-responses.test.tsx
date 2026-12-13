// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and i18n parity tests for eSign Wave 23 Package B / Slice 84 (#8634):
// - Formula-safe UTF-8 BOM CSV builder (=, +, -, @, tab, CR, LF, leading spaces, RFC 4180 quotes, Decimal totals)
// - Deterministic data-hygiene pass (Vietnamese 10/13-digit MST checksum, 12-digit CCCD, Decimal outliers,
//   blank expected vs blank optional vs conditionally hidden fields; zero 10-digit MST literals in source!)
// - SignFieldResponsesDrawerView SSR rendering (table, KPIs, truncation alerts, hygiene findings, confidential Vy lock)
// - VI/EN key parity for sign.fieldResponses with zero em/en dashes and zero "tro ly"/"assistant" copy
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import {
  zSignEnvelopeFieldResponsesInput,
  type SignEnvelopeFieldResponsesResult,
  type SignFieldResponseColumn,
  type SignFieldResponseRow,
} from '@ludy/kernel-contract';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_FIELD_RESPONSES_CSV_BOM,
  buildFieldResponsesCsv,
  fieldResponsesCsvFilename,
  isConfidentialFieldResponses,
  isTaxIdResponseColumn,
  resolveRowContractNumber,
  runFieldResponsesHygieneCheck,
  sanitizeFieldResponseCsvCell,
  sumResponseTotalsVnd,
  validateVietnameseTaxIdValue,
} from '../src/lib/sign-field-responses.ts';

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      'data-testid': testId,
      'aria-disabled': ariaDisabled,
    }: {
      children?: ReactNode;
      'data-testid'?: string;
      'aria-disabled'?: boolean;
    }) =>
      h(
        'button',
        {
          type: 'button',
          'data-testid': testId,
          ...(ariaDisabled ? { 'aria-disabled': 'true' } : {}),
        },
        children,
      ),
  };
});

import { SignFieldResponsesDrawerView } from '../src/components/sign/sign-field-responses-drawer.tsx';

const DASHES = /[\u2013\u2014]/;

// Construct synthetic MST strings at runtime so mst-fixture-guard.test.ts never flags test source literals.
const MST_PREFIX_9 = ['990', '000', '001'].join('');
const VALID_CHECK = enterpriseCheckDigit(MST_PREFIX_9)!;
const VALID_MST_10 = `${MST_PREFIX_9}${String(VALID_CHECK)}`;
const INVALID_MST_10 = `${MST_PREFIX_9}${String((VALID_CHECK + 1) % 10)}`;
const VALID_MST_13 = `${VALID_MST_10}-002`;
const INVALID_MST_13 = `${INVALID_MST_10}-002`;
const INDIVIDUAL_CCCD_12 = ['079', '095', '001', '234'].join('');

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

const SAMPLE_COLUMNS: readonly SignFieldResponseColumn[] = [
  {
    columnKey: 'key:ma_so_thue',
    fieldKey: 'ma_so_thue',
    label: 'Mã số thuế',
    fieldType: 'text',
    currency: null,
    decimals: null,
  },
  {
    columnKey: 'key:thong_tin_lien_he',
    fieldKey: 'thong_tin_lien_he',
    label: 'Thông tin liên hệ',
    fieldType: 'text',
    currency: null,
    decimals: null,
  },
  {
    columnKey: 'key:dong_y',
    fieldKey: 'dong_y',
    label: 'Đồng ý điều khoản',
    fieldType: 'checkbox',
    currency: null,
    decimals: null,
  },
  {
    columnKey: 'key:bang_gia',
    fieldKey: 'bang_gia',
    label: 'Gói dịch vụ',
    fieldType: 'pricing_table',
    currency: 'VND',
    decimals: 0,
  },
];

function makeRow(params: {
  id: number;
  title: string;
  mst: string;
  contact?: string;
  checked?: boolean | null;
  pricingDecimal: string;
  sourceKind?: SignFieldResponseRow['sourceKind'];
}): SignFieldResponseRow {
  return {
    envelopeId: uid(params.id),
    title: params.title,
    contractNumber: null,
    sourceKind: params.sourceKind ?? 'standalone',
    completedAt: '2026-11-20T03:30:00.000Z',
    certificateCode: 'CS-AAAA-BBBB-CCCC',
    templateId: uid(90),
    templateTitle: 'Mẫu dịch vụ chuẩn',
    folderId: null,
    folderName: null,
    signerName: 'Nguyễn Văn An',
    signerEmail: 'an@example.com',
    signerRole: 'Bên B',
    signers: [
      {
        signerId: uid(params.id + 100),
        name: 'Nguyễn Văn An',
        email: 'an@example.com',
        signerRole: 'signer',
        roleKey: 'ben_b',
        roleLabel: 'Bên B',
        signedAt: '2026-11-20T03:30:00.000Z',
      },
    ],
    totalDecimal: params.pricingDecimal,
    totalCurrency: 'VND',
    cells: {
      'key:ma_so_thue': {
        fieldType: 'text',
        displayValue: params.mst,
        decimalValue: null,
        checkedValue: null,
        packageName: null,
        required: true,
        filled: params.mst.length > 0,
        conditionallyHidden: false,
      },
      'key:thong_tin_lien_he': {
        fieldType: 'text',
        displayValue: params.contact ?? '',
        decimalValue: null,
        checkedValue: null,
        packageName: null,
        required: false,
        filled: Boolean(params.contact),
        conditionallyHidden: false,
      },
      'key:dong_y': {
        fieldType: 'checkbox',
        displayValue: params.checked === true ? 'true' : params.checked === false ? 'false' : '',
        decimalValue: null,
        checkedValue: params.checked ?? true,
        packageName: null,
        required: true,
        filled: true,
        conditionallyHidden: false,
      },
      'key:bang_gia': {
        fieldType: 'pricing_table',
        displayValue: params.pricingDecimal,
        decimalValue: params.pricingDecimal,
        checkedValue: null,
        packageName: 'Gói Chuẩn',
        required: true,
        filled: true,
        conditionallyHidden: false,
      },
    },
  };
}

describe('sign.envelope.field_responses input validation', () => {
  it('accepts valid date windows and rejects impossible calendar dates or inverted ranges', () => {
    expect(
      zSignEnvelopeFieldResponsesInput.safeParse({
        dateFrom: '2026-10-01',
        dateTo: '2026-10-31',
        limit: 50,
      }).success,
    ).toBe(true);
    expect(
      zSignEnvelopeFieldResponsesInput.safeParse({
        dateFrom: '2026-02-30',
      }).success,
    ).toBe(false);
    expect(
      zSignEnvelopeFieldResponsesInput.safeParse({
        dateFrom: '2026-11-10',
        dateTo: '2026-11-01',
      }).success,
    ).toBe(false);
  });
});

describe('formula-safe UTF-8 CSV export', () => {
  it('neutralizes =, +, -, @, tab, CR, LF, and leading-whitespace formula prefixes with RFC 4180 quoting', () => {
    expect(sanitizeFieldResponseCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(sanitizeFieldResponseCsvCell('+84 901 234')).toBe("'+84 901 234");
    expect(sanitizeFieldResponseCsvCell('-250000')).toBe("'-250000");
    expect(sanitizeFieldResponseCsvCell('@HYPERLINK("x")')).toBe(`"'@HYPERLINK(""x"")"`);
    expect(sanitizeFieldResponseCsvCell('  =1+1')).toBe("'  =1+1");
    expect(sanitizeFieldResponseCsvCell('\t=cmd')).toBe("'\t=cmd");
    expect(sanitizeFieldResponseCsvCell('\rcmd')).toBe(`"'\rcmd"`);
    expect(sanitizeFieldResponseCsvCell('\ncmd')).toBe(`"'\ncmd"`);
    expect(sanitizeFieldResponseCsvCell('Công ty A, Quận 1')).toBe('"Công ty A, Quận 1"');
  });

  it('builds UTF-8 BOM + CRLF CSV with exact Decimal totals and neutralized signer text', () => {
    const data: SignEnvelopeFieldResponsesResult = {
      columns: [...SAMPLE_COLUMNS],
      rows: [
        makeRow({
          id: 1,
          title: '01/2026/HĐDV-ABC - Hợp đồng Sao Mai',
          mst: VALID_MST_10,
          contact: '=CMD|"/C calc"!A0',
          checked: true,
          pricingDecimal: '16500000',
        }),
      ],
      totalMatched: 1,
      truncated: false,
      envelopesTruncated: false,
      columnsTruncated: false,
      hasConfidentialRows: false,
    };

    const csv = buildFieldResponsesCsv(data, {
      headers: {
        contractNumber: 'Số hợp đồng',
        title: 'Tên hợp đồng',
        completedAt: 'Hoàn tất lúc',
        signerName: 'Người ký',
        signerEmail: 'Email người ký',
        signerRole: 'Vai trò',
        totalValue: 'Tổng giá trị',
        currency: 'Tiền tệ',
      },
      yesLabel: 'Có',
      noLabel: 'Không',
    });

    expect(csv.startsWith(SIGN_FIELD_RESPONSES_CSV_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      'Số hợp đồng,Tên hợp đồng,Hoàn tất lúc,Người ký,Email người ký,Vai trò,Tổng giá trị,Tiền tệ,Mã số thuế,Thông tin liên hệ,Đồng ý điều khoản,Gói dịch vụ (VND)',
    );
    expect(lines[1]).toContain('01/2026/HĐDV-ABC');
    expect(lines[1]).toContain('16500000,VND');
    expect(lines[1]).toContain(`"'=CMD|""/C calc""!A0"`);
    expect(lines[1]).toContain(',Có,16500000');
  });

  it('builds safe CSV filenames and sums exact Decimal VND totals', () => {
    expect(fieldResponsesCsvFilename('2026-12-13', 'Mẫu Dịch vụ B2B')).toBe(
      'ludy-sign-field-responses-mau-dich-vu-b2b-2026-12-13.csv',
    );
    expect(fieldResponsesCsvFilename('../bad', null)).toBe(
      'ludy-sign-field-responses-export.csv',
    );
    const totals = sumResponseTotalsVnd([
      { totalDecimal: '16500000', totalCurrency: 'VND' },
      { totalDecimal: '3500000.50', totalCurrency: 'VND' },
      { totalDecimal: '999', totalCurrency: 'USD' },
    ]);
    expect(totals).toEqual({ totalVnd: '20000000.5', vndRowCount: 2 });
    expect(
      resolveRowContractNumber(
        {
          title: '01/2026/HĐDV-ABC - Hợp đồng',
          contractNumber: 'HD-MERGE-99',
        },
        '{seq:02}/{year}/{kind}-{org}',
      ),
    ).toBe('HD-MERGE-99');
    expect(
      resolveRowContractNumber(
        {
          title: 'ABC-HĐDV/2026/007 - Hợp đồng',
          contractNumber: 'HD-MERGE-99',
        },
        '{org}-{kind}/{year}/{seq:03}',
      ),
    ).toBe('ABC-HĐDV/2026/007');
  });
});

describe('deterministic data-hygiene pass (100% AI-off)', () => {
  it('identifies tax ID columns without false-positiving on Vietnamese "Thông tin"', () => {
    expect(isTaxIdResponseColumn({ fieldKey: 'ma_so_thue', label: 'Thông tin' })).toBe(true);
    expect(isTaxIdResponseColumn({ fieldKey: 'field_1', label: 'Mã số thuế doanh nghiệp' })).toBe(true);
    expect(isTaxIdResponseColumn({ fieldKey: 'field_2', label: 'Company Tax ID' })).toBe(true);
    expect(isTaxIdResponseColumn({ fieldKey: 'thong_tin_lien_he', label: 'Thông tin liên hệ' })).toBe(false);
  });

  it('validates 10-digit enterprise MST, 13-digit branch MST, and 12-digit CCCD deterministically', () => {
    expect(validateVietnameseTaxIdValue(VALID_MST_10)).toEqual({
      valid: true,
      kind: 'enterprise',
      normalized: VALID_MST_10,
    });
    expect(validateVietnameseTaxIdValue(VALID_MST_13)).toEqual({
      valid: true,
      kind: 'branch',
      normalized: VALID_MST_13,
    });
    expect(validateVietnameseTaxIdValue(INDIVIDUAL_CCCD_12)).toEqual({
      valid: true,
      kind: 'individual',
      normalized: INDIVIDUAL_CCCD_12,
    });
    expect(validateVietnameseTaxIdValue(INVALID_MST_10)).toMatchObject({
      valid: false,
      reason: 'checksum',
    });
    expect(validateVietnameseTaxIdValue(INVALID_MST_13)).toMatchObject({
      valid: false,
      reason: 'checksum',
    });
    expect(validateVietnameseTaxIdValue(`${VALID_MST_10}-000`)).toMatchObject({
      valid: false,
      reason: 'format',
    });
    expect(validateVietnameseTaxIdValue('12345')).toMatchObject({
      valid: false,
      reason: 'format',
    });
  });

  it('flags malformed MSTs, Decimal 5x outliers, and blank expected vs optional cells while ignoring conditionally hidden fields', () => {
    const rows: SignFieldResponseRow[] = [
      makeRow({ id: 1, title: 'HD 1', mst: VALID_MST_10, contact: 'Anh Minh', pricingDecimal: '10000000' }),
      makeRow({ id: 2, title: 'HD 2', mst: VALID_MST_13, contact: 'Chị Lan', pricingDecimal: '11000000' }),
      makeRow({ id: 3, title: 'HD 3 (sai MST + nhầm thêm số 0)', mst: INVALID_MST_10, contact: '', pricingDecimal: '110000000' }),
      makeRow({ id: 4, title: 'HD 4 (thiếu MST)', mst: '', contact: 'Anh Bảo', pricingDecimal: '10500000' }),
    ];
    // Add a conditionally hidden blank cell on row 1 -> must NOT count as blank_optional or blank_expected
    rows[0] = {
      ...rows[0]!,
      cells: {
        ...rows[0]!.cells,
        'key:thong_tin_lien_he': {
          ...rows[0]!.cells['key:thong_tin_lien_he']!,
          displayValue: '',
          filled: false,
          conditionallyHidden: true,
        },
      },
    };

    const report = runFieldResponsesHygieneCheck({
      columns: [...SAMPLE_COLUMNS],
      rows,
    });

    expect(report.malformedMstCount).toBe(1);
    expect(report.outlierCount).toBe(1);
    expect(report.blankExpectedCount).toBe(1);
    expect(report.blankOptionalCount).toBe(1);
    expect(report.findings.some((f) => f.kind === 'malformed_mst' && f.envelopeId === uid(3))).toBe(true);
    expect(
      report.findings.some(
        (f) => f.kind === 'decimal_outlier' && f.reason === 'high_outlier' && f.envelopeId === uid(3),
      ),
    ).toBe(true);
    expect(report.findings.some((f) => f.kind === 'blank_expected' && f.envelopeId === uid(4))).toBe(true);
  });
});

function renderView(overrides: Partial<Parameters<typeof SignFieldResponsesDrawerView>[0]> = {}, locale: 'vi' | 'en' = 'vi'): string {
  const sampleData: SignEnvelopeFieldResponsesResult = {
    columns: [...SAMPLE_COLUMNS],
    rows: [
      makeRow({ id: 1, title: '01/2026/HĐDV - Hợp đồng A', mst: VALID_MST_10, contact: 'Liên hệ A', pricingDecimal: '10000000' }),
      makeRow({ id: 2, title: '02/2026/HĐDV - Hợp đồng B', mst: INVALID_MST_10, contact: '', pricingDecimal: '12000000' }),
    ],
    totalMatched: 2,
    truncated: false,
    envelopesTruncated: false,
    columnsTruncated: false,
    hasConfidentialRows: false,
  };
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <SignFieldResponsesDrawerView
        templateId=""
        folderId=""
        dateFrom=""
        dateTo=""
        templates={[{ id: uid(90), title: 'Mẫu dịch vụ chuẩn' }]}
        folders={[{ id: uid(80), name: 'Khách hàng Q4' }]}
        onChangeTemplateId={() => undefined}
        onChangeFolderId={() => undefined}
        onChangeDateFrom={() => undefined}
        onChangeDateTo={() => undefined}
        onResetFilters={() => undefined}
        data={sampleData}
        isLoading={false}
        errorText={null}
        exportError={null}
        exporting={false}
        canAskVy
        aiOffOrBudgetStop={false}
        aiBudgetExhausted={false}
        vyState={{ phase: 'idle' }}
        announcement=""
        onExportCsv={() => undefined}
        onRunVyCheck={() => undefined}
        {...overrides}
      />
    </IntlProvider>,
  );
}

describe('SignFieldResponsesDrawerView SSR and i18n parity', () => {
  it('renders dynamic columns, formatted Decimal pricing totals, hygiene warnings, and empty initial live region', () => {
    const html = renderView();
    expect(html).toContain('data-testid="sign-field-responses-panel"');
    expect(html).toContain('data-testid="sign-field-responses-live"');
    expect(html).toContain('data-testid="sign-field-responses-table"');
    expect(html).toContain('01/2026/HĐDV');
    expect(html).toContain('Gói Chuẩn:');
    expect(html).toContain('data-testid="sign-field-responses-finding-malformed_mst"');
    expect(html).toContain('data-testid="sign-field-responses-blank-optional"');
  });

  it('locks Vy and renders confidential notice when hr_contract or meeting_minutes rows are present', () => {
    const confidentialRow = makeRow({
      id: 9,
      title: 'Hợp đồng lao động nhân sự',
      mst: VALID_MST_10,
      contact: 'Nội bộ',
      pricingDecimal: '25000000',
      sourceKind: 'hr_contract',
    });
    const data: SignEnvelopeFieldResponsesResult = {
      columns: [...SAMPLE_COLUMNS],
      rows: [confidentialRow],
      totalMatched: 1,
      truncated: true,
      envelopesTruncated: true,
      columnsTruncated: true,
      hasConfidentialRows: true,
    };
    expect(isConfidentialFieldResponses(data)).toBe(true);
    const html = renderView({ data }, 'en');
    expect(html).toContain('data-testid="sign-field-responses-confidential-badge"');
    expect(html).toContain('data-testid="sign-field-responses-confidential-note"');
    expect(html).toContain('data-testid="sign-field-responses-truncated-envelopes"');
    expect(html).toContain('data-testid="sign-field-responses-truncated-columns"');
  });

  it('keeps VI and EN sign.fieldResponses keys identical with zero em/en dashes and zero assistant wording', () => {
    const viBlock = vi.sign.fieldResponses as Record<string, string>;
    const enBlock = en.sign.fieldResponses as Record<string, string>;
    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const text of [...Object.values(viBlock), ...Object.values(enBlock)]) {
      expect(text).not.toMatch(DASHES);
      expect(text).not.toMatch(/trợ lý|\bassistant\b/i);
    }
  });
});
