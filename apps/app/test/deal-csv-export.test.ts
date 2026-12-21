// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for formula-safe UTF-8 BOM Deals CSV export (#11030):
// formula neutralization (=, +, -, @, \t, \r, whitespace-leading formulas), RFC 4180 quoting,
// Vietnamese diacritics preservation, exact decimal-string VND amounts, and filename sanitization.
import { describe, expect, it, vi } from 'vitest';
import type { Deal, PipelineStage } from '@ludy/kernel-contract';
import {
  DEAL_CSV_UTF8_BOM,
  buildDealsCsv,
  dealsCsvFilename,
  downloadDealsCsv,
  escapeCsvCell,
  formatDealCsvAmount,
  neutralizeCsvFormula,
  type DealCsvExportLabels,
} from '../src/lib/deal-csv-export.ts';

const LABELS: DealCsvExportLabels = {
  headers: {
    title: 'Tên cơ hội',
    party: 'Khách hàng',
    stage: 'Giai đoạn',
    status: 'Trạng thái',
    amount: 'Giá trị',
    currency: 'Tiền tệ',
    expectedClose: 'Ngày dự kiến chốt',
    owner: 'Người phụ trách',
    lostReason: 'Lý do thua',
    closedAt: 'Ngày đóng',
    createdAt: 'Ngày tạo',
  },
  statusLabels: {
    open: 'Đang mở',
    won: 'Thắng',
    lost: 'Thua',
  },
};

const STAGES: PipelineStage[] = [
  { id: 'stage-open', name: 'Báo giá', kind: 'open', position: 1, winProbability: 50 },
  { id: 'stage-lost', name: 'Thua', kind: 'lost', position: 2, winProbability: 0 },
];

const MEMBERS = [{ userId: 'user-1', displayName: 'Nguyễn Minh Quân', email: 'quan@example.com' }];

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: '01900000-0000-7000-8000-000000000001',
    partyId: '01900000-0000-7000-8000-000000000010',
    partyName: 'Công ty TNHH Hòa Phát',
    title: 'Gói tư vấn thuế quý IV',
    amount: '15000000.00',
    currency: 'VND',
    stageId: 'stage-open',
    stageKind: 'open',
    expectedClose: '2026-12-31',
    ownerUserId: 'user-1',
    lostReason: null,
    closedAt: null,
    version: 1,
    canDelete: true,
    followUp: null,
    partyDuplicateOf: null,
    createdAt: '2026-12-01T09:30:00.000Z',
    updatedAt: '2026-12-05T09:30:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    referredByPartyId: null,
    referredByPartyName: null,
    referredByOrigin: 'ui',
    referralWonAt: null,
    ...overrides,
  };
}

describe('deal-csv-export (#11030)', () => {
  it('neutralizes all spreadsheet formula injection triggers including leading whitespace', () => {
    expect(neutralizeCsvFormula('=CMD("calc")')).toBe("'=CMD(\"calc\")");
    expect(neutralizeCsvFormula('+1+1')).toBe("'+1+1");
    expect(neutralizeCsvFormula('-100')).toBe("'-100");
    expect(neutralizeCsvFormula('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(neutralizeCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvFormula('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeCsvFormula('   =HYPERLINK("https://evil.example")')).toBe("'   =HYPERLINK(\"https://evil.example\")");
    expect(neutralizeCsvFormula('Gói dịch vụ chuẩn')).toBe('Gói dịch vụ chuẩn');
  });

  it('quotes every cell per RFC 4180 (including semicolon and tab dialects) after neutralizing formulas', () => {
    expect(escapeCsvCell('=1+1, "evil"')).toBe('"\'=1+1, ""evil"""');
    expect(escapeCsvCell('Line 1\nLine 2')).toBe('"Line 1\nLine 2"');
    expect(escapeCsvCell('\r=2+2')).toBe('"\'\r=2+2"');
    expect(escapeCsvCell('text;=1+1;tail')).toBe('"text;=1+1;tail"');
    expect(escapeCsvCell('text\t=1+1')).toBe('"text\t=1+1"');
    expect(escapeCsvCell('An toàn')).toBe('"An toàn"');
  });

  it('formats VND amounts as exact decimal strings via decimal.js without floating-point precision loss', () => {
    expect(formatDealCsvAmount('15000000.00')).toBe('15000000');
    expect(formatDealCsvAmount('15000000.50')).toBe('15000000.5');
    // Beyond Number.MAX_SAFE_INTEGER (9007199254740991)
    expect(formatDealCsvAmount('900719925474099312.75')).toBe('900719925474099312.75');
  });

  it('prepends UTF-8 BOM, preserves Vietnamese diacritics, and neutralizes dangerous fields across rows', () => {
    const csv = buildDealsCsv(
      [
        makeDeal(),
        makeDeal({
          id: '01900000-0000-7000-8000-000000000002',
          title: '=SUM(A1:A9)',
          partyName: '+84901234567, Công ty "ABC"',
          stageId: 'stage-lost',
          stageKind: 'lost',
          amount: '987654321098765432.25',
          expectedClose: null,
          ownerUserId: null,
          lostReason: '@IMPORTXML("http://bad")',
          // 18:00Z is 01:00 the next day in Asia/Ho_Chi_Minh (UTC+7).
          closedAt: '2026-12-09T18:00:00.000Z',
        }),
      ],
      STAGES,
      MEMBERS,
      LABELS,
    );

    expect(csv.startsWith(DEAL_CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      '"Tên cơ hội","Khách hàng","Giai đoạn","Trạng thái","Giá trị","Tiền tệ","Ngày dự kiến chốt","Người phụ trách","Lý do thua","Ngày đóng","Ngày tạo"',
    );
    expect(lines[1]).toBe(
      '"Gói tư vấn thuế quý IV","Công ty TNHH Hòa Phát","Báo giá","Đang mở","15000000","VND","2026-12-31","Nguyễn Minh Quân","","","2026-12-01"',
    );
    expect(lines[2]).toBe(
      '"\'=SUM(A1:A9)","\'+84901234567, Công ty ""ABC""","Thua","Thua","987654321098765432.25","VND","","","\'@IMPORTXML(""http://bad"")","2026-12-10","2026-12-01"',
    );
  });

  it('sanitizes Vietnamese slugs for filenames and triggers browser download cleanly', () => {
    expect(dealsCsvFilename('Công Ty Đệ Nhất!', '2026-12-21')).toBe('cong-ty-de-nhat-deals-2026-12-21.csv');
    expect(dealsCsvFilename(undefined, '2026-12-21')).toBe('deals-2026-12-21.csv');

    const click = vi.fn();
    const remove = vi.fn();
    const append = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:mock-url');
    const revokeObjectURL = vi.fn();
    const fakeAnchor = { href: '', download: '', style: { display: '' }, click, remove };

    const prevDoc = globalThis.document;
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;
    try {
      (globalThis as unknown as { document: unknown }).document = {
        createElement: () => fakeAnchor,
        body: { append },
      };
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;

      downloadDealsCsv('acme-deals-2026-12-21.csv', `${DEAL_CSV_UTF8_BOM}a,b`);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(fakeAnchor.download).toBe('acme-deals-2026-12-21.csv');
      expect(fakeAnchor.href).toBe('blob:mock-url');
      expect(append).toHaveBeenCalledWith(fakeAnchor);
      expect(click).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });
});
