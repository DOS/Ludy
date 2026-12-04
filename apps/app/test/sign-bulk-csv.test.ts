// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for browser CSV/TSV/XLSX parsing, VN/EN header heuristics, deterministic validation,
// formula-safe csvCell export, template eligibility, and wizard SSR accessibility (#6297, Slice 8b).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { zSignBulkCreateInput } from '@ludy/kernel-contract';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { SignBulkWizard } from '../src/components/sign/sign-bulk-wizard.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignTemplateDetail } from '../src/lib/sign-api.ts';
import {
  BulkFileParseError,
  applyServerHeaderSuggestions,
  buildBulkResultsCsv,
  buildMappedBulkDraftRows,
  buildSampleBulkCsv,
  csvCell,
  evaluateBulkTemplateEligibility,
  guessBulkColumnMapping,
  parseBulkSpreadsheetFile,
  validateBulkDraftRows,
} from '../src/lib/sign-bulk-csv.ts';
import { writeWorkbook, zipStored } from '../src/lib/xlsx.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({
            queryKey: ['ai', 'meter'],
            queryFn: async () => null,
          }),
        },
      },
    },
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off', resetAt: null, percent: null }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'sign'], aiEnabled: false }),
}));

function makeEligibleTemplateDetail(overrides: Partial<SignTemplateDetail> = {}): SignTemplateDetail {
  return {
    template: {
      id: '01900000-0000-7000-8000-000000000010',
      title: 'Hop dong dich vu mau',
      description: null,
      routingMode: 'parallel',
      subject: null,
      message: null,
      expiresInHours: 168,
      status: 'active',
      inspectStatus: 'passed',
      inspectError: null,
      sourceFileId: '01900000-0000-7000-8000-000000000011',
      sourceSha256: 'a'.repeat(64),
      sourceDocxFileId: '01900000-0000-7000-8000-000000000012',
      mergeVariables: ['ten_cong_ty'],
      pageCount: 1,
      pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      version: 1,
      archivedAt: null,
      createdBy: '01900000-0000-7000-8000-000000000013',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    roles: [
      {
        id: '01900000-0000-7000-8000-000000000021',
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: 'Khach hang',
        routingOrder: 1,
        deliveryMode: 'email',
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ],
    fields: [
      {
        id: '01900000-0000-7000-8000-000000000031',
        templateRoleId: '01900000-0000-7000-8000-000000000021',
        roleKey: 'r1',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.7,
        wNorm: 0.24,
        hNorm: 0.08,
        label: 'Chu ky',
        required: true,
        fontSizePt: null,
      },
    ],
    directLink: null,
    ...overrides,
  };
}

describe('sign-bulk-csv parsing & validation (#6297)', () => {
  it('parses CSV and TSV with BOM and Vietnamese headers', async () => {
    const csvContent = '\uFEFFHọ và tên,Email,Số điện thoại,Tên công ty\nNguyễn Văn An,an@example.com,0901234567,Công ty An Phát\nTrần Bình,binh@example.com,0912345678,Công ty Bình Minh\n';
    const csvFile = new File([csvContent], 'recipients.csv', { type: 'text/csv' });
    const parsedCsv = await parseBulkSpreadsheetFile(csvFile);
    expect(parsedCsv.header).toEqual(['Họ và tên', 'Email', 'Số điện thoại', 'Tên công ty']);
    expect(parsedCsv.rows).toHaveLength(2);

    const tsvContent = 'Full Name\tEmail\tPhone\nLe Cuong\tcuong@example.com\t0988777666\n';
    const tsvFile = new File([tsvContent], 'recipients.tsv', { type: 'text/tab-separated-values' });
    const parsedTsv = await parseBulkSpreadsheetFile(tsvFile);
    expect(parsedTsv.header).toEqual(['Full Name', 'Email', 'Phone']);
    expect(parsedTsv.rows).toHaveLength(1);
  });

  it('parses valid .xlsx files and rejects macro and formula workbooks', async () => {
    const book = writeWorkbook([
      {
        name: 'Recipients',
        widths: [24, 28, 16, 24],
        headerRows: 1,
        textColumns: [2],
        rows: [
          ['Họ tên', 'Email', 'SĐT', 'ten_cong_ty'],
          ['Nguyễn Văn An', 'an@example.com', '0901234567', 'Công ty ABC'],
        ],
      },
    ]);
    const xlsxFile = new File([new Uint8Array(book)], 'recipients.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const parsed = await parseBulkSpreadsheetFile(xlsxFile);
    expect(parsed.header).toEqual(['Họ tên', 'Email', 'SĐT', 'ten_cong_ty']);
    expect(parsed.rows).toEqual([['Nguyễn Văn An', 'an@example.com', '0901234567', 'Công ty ABC']]);

    const enc = (s: string) => new TextEncoder().encode(s);
    const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    const buildRawXlsx = (sheetXml: string, extra: Array<{ name: string; data: Uint8Array }> = []) =>
      zipStored([
        { name: '[Content_Types].xml', data: enc('<Types/>') },
        {
          name: 'xl/workbook.xml',
          data: enc(
            `<workbook ${ns}><sheets><sheet name="A" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>`,
          ),
        },
        {
          name: 'xl/_rels/workbook.xml.rels',
          data: enc(
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
          ),
        },
        { name: 'xl/worksheets/sheet1.xml', data: enc(sheetXml) },
        ...extra,
      ]);

    const plainSheet = `<worksheet ${ns}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c></row></sheetData></worksheet>`;
    const macroBytes = buildRawXlsx(plainSheet, [{ name: 'xl/vbaProject.bin', data: enc('macro') }]);
    const macroFile = new File([new Uint8Array(macroBytes)], 'macro.xlsm.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    await expect(parseBulkSpreadsheetFile(macroFile)).rejects.toMatchObject({
      name: 'BulkFileParseError',
      code: 'macro',
    });

    const formulaSheet = `<worksheet ${ns}><sheetData><row r="1"><c r="A1"><f>SUM(B1:B2)</f><v>3</v></c></row></sheetData></worksheet>`;
    const formulaFile = new File([new Uint8Array(buildRawXlsx(formulaSheet))], 'formula.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    await expect(parseBulkSpreadsheetFile(formulaFile)).rejects.toMatchObject({
      name: 'BulkFileParseError',
      code: 'formula',
    });
  });

  it('rejects empty files, >200 rows, >60 headers, and unterminated quotes', async () => {
    await expect(parseBulkSpreadsheetFile(new File([], 'empty.csv', { type: 'text/csv' }))).rejects.toBeInstanceOf(
      BulkFileParseError,
    );
    await expect(
      parseBulkSpreadsheetFile(new File(['"unclosed,quote'], 'bad.csv', { type: 'text/csv' })),
    ).rejects.toMatchObject({ code: 'unterminated_csv' });

    const manyRows = ['name,email', ...Array.from({ length: 201 }, (_, i) => `User ${i},u${i}@example.com`)].join('\n');
    await expect(parseBulkSpreadsheetFile(new File([manyRows], '201.csv', { type: 'text/csv' }))).rejects.toMatchObject({
      code: 'too_many_rows',
    });

    const manyHeaders = [
      Array.from({ length: 61 }, (_, i) => `col_${i}`).join(','),
      Array.from({ length: 61 }, () => 'val').join(','),
    ].join('\n');
    await expect(
      parseBulkSpreadsheetFile(new File([manyHeaders], '61cols.csv', { type: 'text/csv' })),
    ).rejects.toMatchObject({ code: 'too_many_headers' });
  });

  it('guesses VN/EN column headers and applies server suggestions cleanly', () => {
    const headers = ['Họ và tên', 'Thư điện tử', 'SĐT', 'Tên công ty', 'Ghi chú'];
    const mapping = guessBulkColumnMapping(headers, ['ten_cong_ty']);
    expect(mapping).toEqual(['name', 'email', 'phone', 'var:ten_cong_ty', null]);

    const updated = applyServerHeaderSuggestions(
      ['Cot A', 'Cot B', 'Cot C'],
      [null, null, null],
      [
        { header: 'Cot A', targetField: 'name' },
        { header: 'Cot B', targetField: 'email' },
        { header: 'Cot C', targetField: 'ten_cong_ty' },
      ],
      ['ten_cong_ty'],
    );
    expect(updated).toEqual(['name', 'email', 'var:ten_cong_ty']);

    const ambiguous = applyServerHeaderSuggestions(
      ['Email', 'Email', 'Email-A'],
      [null, null, null],
      [
        { header: 'Email', targetField: 'email' },
        { header: 'Email-A', targetField: 'name' },
      ],
      [],
    );
    expect(ambiguous).toEqual([null, null, 'name']);

    const overrideEarlier = applyServerHeaderSuggestions(
      ['Col A', 'Col B'],
      ['email', null],
      [{ header: 'Col B', targetField: 'email' }],
      [],
    );
    expect(overrideEarlier).toEqual([null, 'email']);
  });

  it('validates duplicates, missing/invalid emails, missing merge vars, and strips tag injection', () => {
    const parsed = {
      header: ['ho_ten', 'email', 'sdt', 'ten_cong_ty'],
      rows: [
        ['Nguyen Van An', 'AN@example.com', '901234567', 'Cong ty {{signature, r1}} ABC'],
        ['', 'an@example.com', 'bad', ''],
        ['Tran Binh', 'not-an-email', '0912345678', 'Cong ty B'],
        ['Le Cuong', '', '0923456789', 'Cong ty C'],
      ],
      numeric: [
        [false, false, true, false],
        [false, false, false, false],
        [false, false, false, false],
        [false, false, false, false],
      ],
    };
    const draftRows = buildMappedBulkDraftRows(parsed, ['name', 'email', 'phone', 'var:ten_cong_ty'], ['ten_cong_ty']);
    expect(draftRows[0]?.phone).toBe('0901234567');

    const res = validateBulkDraftRows(draftRows, {
      deliveryMode: 'email',
      requireEmailOtp: false,
      mergeVariables: ['ten_cong_ty'],
      requireMergeValues: true,
    });

    expect(res.totalRows).toBe(4);
    expect(res.validRows).toBe(0);
    expect(res.invalidRows).toBe(4);
    expect(res.duplicateEmailCount).toBe(2);
    expect(res.missingNameCount).toBe(1);
    expect(res.invalidEmailCount).toBe(1);
    expect(res.missingEmailCount).toBe(1);
    expect(res.missingMergeVarCount).toBe(1);
    expect(res.tagInjectionSanitizedCount).toBe(1);
    expect(res.invalidPhoneCount).toBe(1);
    expect(res.rows[0]?.sanitizedMergeValues.ten_cong_ty).toBe('Cong ty signature, r1 ABC');

    const linkModeRes = validateBulkDraftRows(
      [
        {
          rowIndex: 1,
          name: 'Le Cuong',
          email: '',
          phone: '0923456789',
          crmPartyId: null,
          mergeValues: { ten_cong_ty: 'Cong ty C' },
          rawCells: {},
        },
      ],
      {
        deliveryMode: 'link',
        requireEmailOtp: false,
        mergeVariables: ['ten_cong_ty'],
        requireMergeValues: true,
      },
    );
    expect(linkModeRes.validRows).toBe(1);
    expect(linkModeRes.validRecipients[0]).toEqual({
      name: 'Le Cuong',
      phone: '0923456789',
      mergeValues: { ten_cong_ty: 'Cong ty C' },
    });

    const longPhoneRes = validateBulkDraftRows(
      [
        {
          rowIndex: 1,
          name: 'Le Cuong',
          email: '',
          phone: '0'.repeat(45),
          crmPartyId: null,
          mergeValues: {},
          rawCells: {},
        },
      ],
      {
        deliveryMode: 'link',
        requireEmailOtp: false,
        mergeVariables: [],
        requireMergeValues: false,
      },
    );
    expect(longPhoneRes.validRows).toBe(0);
    expect(longPhoneRes.invalidRows).toBe(1);
    expect(longPhoneRes.rows[0]?.errors[0]?.code).toBe('invalid_phone');
  });

  it('escapes formula injection in csvCell and builds formula-safe sample & results CSVs', () => {
    expect(csvCell('=SUM(A1:A2)')).toBe('"\'=SUM(A1:A2)"');
    expect(csvCell('+cmd|calc')).toBe('"\'+cmd|calc"');
    expect(csvCell('-1+2')).toBe('"\'-1+2"');
    expect(csvCell('@SUM(1,2)')).toBe('"\'@SUM(1,2)"');
    expect(csvCell('\t123')).toBe('"\'\t123"');
    expect(csvCell('+84 901 234 567')).toBe('"+84 901 234 567"');

    const sample = buildSampleBulkCsv(['ten_cong_ty'], 'vi');
    expect(sample.startsWith('\uFEFF')).toBe(true);
    expect(sample).toContain('"ho_ten","email","so_dien_thoai","ten_cong_ty"');

    const exported = buildBulkResultsCsv({
      recipients: [
        {
          id: '01900000-0000-7000-8000-000000000099',
          rowIndex: 1,
          recipientName: '=HYPERLINK("http://evil")',
          recipientEmail: 'evil@example.com',
          recipientPhone: null,
          crmPartyId: null,
          envelopeId: null,
          status: 'failed',
          errorCode: 'SIGN_BULK_DISPATCH_FAILED',
          attempts: 1,
          processedAt: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      locale: 'en',
      statusLabel: (s) => s,
      errorLabel: (c) => c ?? '',
    });
    expect(exported).toContain('"\'=HYPERLINK(""http://evil"")"');
  });

  it('evaluates template bulk send eligibility accurately', () => {
    const eligible = evaluateBulkTemplateEligibility(makeEligibleTemplateDetail());
    expect(eligible.eligible).toBe(true);
    expect(eligible.targetRole?.roleKey).toBe('r1');

    const twoWayEligible = evaluateBulkTemplateEligibility(
      makeEligibleTemplateDetail({
        roles: [
          {
            id: 'r1',
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
            fixedUserId: null,
          },
          {
            id: 'r2',
            roleKey: 'r2',
            signerRole: 'signer',
            roleLabel: 'Giam doc',
            routingOrder: 2,
            deliveryMode: 'link',
            requireEmailOtp: false,
            fixedUserId: '01900000-0000-7000-8000-000000000088',
          },
        ],
        fields: [
          {
            id: 'f1',
            templateRoleId: 'r1',
            roleKey: 'r1',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            label: null,
            required: true,
            fontSizePt: null,
          },
          {
            id: 'f2',
            templateRoleId: 'r2',
            roleKey: 'r2',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.6,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.08,
            label: null,
            required: true,
            fontSizePt: null,
          },
        ],
      }),
    );
    expect(twoWayEligible.eligible).toBe(true);

    const draftDetail = makeEligibleTemplateDetail();
    draftDetail.template.status = 'draft';
    expect(evaluateBulkTemplateEligibility(draftDetail)).toMatchObject({
      eligible: false,
      reason: 'not_active',
    });

    const twoExternalRoles = makeEligibleTemplateDetail({
      roles: [
        ...makeEligibleTemplateDetail().roles,
        {
          id: 'r2',
          roleKey: 'r2',
          signerRole: 'signer',
          roleLabel: 'Ben C',
          routingOrder: 2,
          deliveryMode: 'email',
          requireEmailOtp: false,
          fixedUserId: null,
        },
      ],
    });
    expect(evaluateBulkTemplateEligibility(twoExternalRoles)).toMatchObject({
      eligible: false,
      reason: 'invalid_roles',
    });
  });

  it('renders SignBulkWizard SSR step navigation with aria-current="step"', () => {
    const qc = new QueryClient();
    const detail = makeEligibleTemplateDetail();
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: qc,
        children: createElement(IntlProvider, {
          locale: 'vi',
          messages: catalog('vi'),
          children: createElement(SignBulkWizard, {
            templates: [],
            templatesLoading: false,
            templatesError: null,
            onRetryTemplates: () => {},
            selectedTemplateId: detail.template.id,
            onSelectTemplateId: () => {},
            templateDetail: detail,
            templateDetailLoading: false,
            templateDetailError: null,
            onRetryTemplateDetail: () => {},
            onBatchCreated: () => {},
          }),
        }),
      }),
    );
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('data-testid="sign-bulk-wizard"');
  });

  it('validates optional positive integer expectedTemplateVersion on zSignBulkCreateInput (#6333)', () => {
    const base = {
      templateId: '01900000-0000-7000-8000-000000000010',
      title: 'Batch title',
      deliveryMode: 'email' as const,
      confirmedCount: 1,
      recipients: [{ name: 'Alice', email: 'alice@example.com' }],
    };
    expect(zSignBulkCreateInput.safeParse(base).success).toBe(true);
    expect(zSignBulkCreateInput.safeParse({ ...base, expectedTemplateVersion: 3 }).success).toBe(true);
    expect(zSignBulkCreateInput.safeParse({ ...base, expectedTemplateVersion: 0 }).success).toBe(false);
    expect(zSignBulkCreateInput.safeParse({ ...base, expectedTemplateVersion: 1.5 }).success).toBe(false);
  });
});
