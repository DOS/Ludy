// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for formula-safe UTF-8 BOM Contacts & Companies CSV export (#11198):
// formula neutralization (=, +, -, @, \t, \r, leading-whitespace triggers), RFC 4180 quoting,
// Vietnamese diacritics preservation, baseCurrency column, people vs companies layouts, and filename sanitization.
import { describe, expect, it, vi } from 'vitest';
import type { Contact } from '@ludy/kernel-contract';
import {
  CONTACT_CSV_UTF8_BOM,
  buildContactsCsv,
  contactsCsvFilename,
  downloadContactsCsv,
  escapeCsvCell,
  neutralizeCsvFormula,
  type ContactCsvExportLabels,
} from '../src/lib/contact-csv-export.ts';

const LABELS: ContactCsvExportLabels = {
  headers: {
    name: 'Tên',
    company: 'Công ty',
    email: 'Email',
    phone: 'Điện thoại',
    taxCode: 'Mã số thuế',
    website: 'Website',
    address: 'Địa chỉ',
    jobTitle: 'Chức danh',
    peopleCount: 'Số người liên hệ',
    lifecycleStage: 'Giai đoạn khách hàng',
    targetTier: 'Hạng mục tiêu',
    owner: 'Người phụ trách',
    tags: 'Thẻ',
    openDeals: 'Deal mở',
    baseCurrency: 'Tiền tệ cơ sở',
    archived: 'Đã lưu trữ',
    createdAt: 'Ngày tạo',
  },
  lifecycleLabels: {
    target: 'Mục tiêu',
    lead: 'Lead',
    prospect: 'Tiềm năng',
    customer: 'Khách hàng',
    churned: 'Rời bỏ',
  },
  tierLabels: {
    a: 'Hạng A',
    b: 'Hạng B',
    c: 'Hạng C',
  },
  yesLabel: 'Có',
  noLabel: 'Không',
};

const MEMBERS = [{ userId: 'user-1', displayName: 'Nguyễn Minh Quân', email: 'quan@example.test' }];

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: '01900000-0000-7000-8000-000000000001',
    kind: 'person',
    name: 'Trần Thu Hà',
    taxCode: null,
    address: '12 Nguyễn Huệ, Q.1, TP.HCM',
    email: 'ha@example.test',
    phone: '0901234567',
    jobTitle: 'Giám đốc mua hàng',
    website: null,
    version: 1,
    createdAt: '2026-12-01T09:30:00.000Z',
    company: { id: '01900000-0000-7000-8000-000000000099', name: 'Công ty TNHH Ánh Dương' },
    peopleCount: 0,
    openDeals: 2,
    referrals: { customers: 0, won: 0 },
    actorOrigin: 'ui',
    tainted: false,
    profile: {
      id: '01900000-0000-7000-8000-000000000201',
      partyId: '01900000-0000-7000-8000-000000000001',
      lifecycleStage: 'prospect',
      targetTier: 'a',
      targetOwnerUserId: 'user-1',
      targetNotes: null,
      tags: ['vip', 'q2-2026'],
      archivedAt: null,
      updatedAt: '2026-12-05T09:30:00.000Z',
    },
    ...overrides,
  };
}

describe('contact-csv-export (#11198)', () => {
  it('neutralizes all spreadsheet formula injection triggers including leading whitespace', () => {
    expect(neutralizeCsvFormula('=CMD("calc")')).toBe("'=CMD(\"calc\")");
    expect(neutralizeCsvFormula('+84901234567')).toBe("'+84901234567");
    expect(neutralizeCsvFormula('-1+1')).toBe("'-1+1");
    expect(neutralizeCsvFormula('@SUM(A1:A5)')).toBe("'@SUM(A1:A5)");
    expect(neutralizeCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvFormula('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeCsvFormula('  =HYPERLINK("https://evil.example")')).toBe("'  =HYPERLINK(\"https://evil.example\")");
    expect(neutralizeCsvFormula('Công ty Ánh Dương')).toBe('Công ty Ánh Dương');
  });

  it('quotes every cell per RFC 4180 after neutralizing formulas', () => {
    expect(escapeCsvCell('=1+1, "evil"')).toBe('"\'=1+1, ""evil"""');
    expect(escapeCsvCell('Line 1\nLine 2')).toBe('"Line 1\nLine 2"');
    expect(escapeCsvCell('text;=CMD()')).toBe('"text;=CMD()"');
  });

  it('exports people rows with UTF-8 BOM, Vietnamese diacritics, org baseCurrency, and formula neutralization', () => {
    const csv = buildContactsCsv(
      [
        makeContact(),
        makeContact({
          id: '01900000-0000-7000-8000-000000000002',
          name: '=IMPORTXML("https://evil.example","//a")',
          phone: '+84909999888',
          email: '@bad@example.com',
          address: '-200 Đường Lê Lợi',
          jobTitle: '\t=2+2',
          company: { id: 'c2', name: '\r=3+3' },
          // 18:00Z is next day 01:00 in Asia/Ho_Chi_Minh (UTC+7).
          createdAt: '2026-12-09T18:00:00.000Z',
          profile: {
            id: 'p2',
            partyId: '01900000-0000-7000-8000-000000000002',
            lifecycleStage: 'customer',
            targetTier: null,
            targetOwnerUserId: null,
            targetNotes: null,
            tags: ['=SUM(A1:A2)', 'vip'],
            archivedAt: '2026-12-10T01:00:00.000Z',
            updatedAt: '2026-12-10T01:00:00.000Z',
          },
        }),
      ],
      'people',
      MEMBERS,
      LABELS,
      'USD',
    );

    expect(csv.startsWith(CONTACT_CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      '"Tên","Công ty","Email","Điện thoại","Địa chỉ","Chức danh","Giai đoạn khách hàng","Hạng mục tiêu","Người phụ trách","Thẻ","Deal mở","Tiền tệ cơ sở","Đã lưu trữ","Ngày tạo"',
    );
    expect(lines[1]).toBe(
      '"Trần Thu Hà","Công ty TNHH Ánh Dương","ha@example.test","0901234567","12 Nguyễn Huệ, Q.1, TP.HCM","Giám đốc mua hàng","Tiềm năng","Hạng A","Nguyễn Minh Quân","vip; q2-2026","2","USD","Không","2026-12-01"',
    );
    expect(lines[2]).toBe(
      '"\'=IMPORTXML(""https://evil.example"",""//a"")","\'\r=3+3","\'@bad@example.com","\'+84909999888","\'-200 Đường Lê Lợi","\'\t=2+2","Khách hàng","","","\'=SUM(A1:A2); vip","2","USD","Có","2026-12-10"',
    );
  });

  it('exports companies rows with taxCode, website, peopleCount, and default VND currency', () => {
    const company = makeContact({
      kind: 'organization',
      name: 'Công ty Cổ Phần Minh Phát',
      taxCode: '0312345678',
      website: 'https://minhphat.example',
      peopleCount: 5,
      openDeals: 3,
      company: null,
      profile: null,
    });
    const csv = buildContactsCsv([company], 'companies', MEMBERS, LABELS);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      '"Tên","Mã số thuế","Website","Địa chỉ","Số người liên hệ","Giai đoạn khách hàng","Hạng mục tiêu","Người phụ trách","Thẻ","Deal mở","Tiền tệ cơ sở","Đã lưu trữ","Ngày tạo"',
    );
    expect(lines[1]).toBe(
      '"Công ty Cổ Phần Minh Phát","0312345678","https://minhphat.example","12 Nguyễn Huệ, Q.1, TP.HCM","5","Lead","","","","3","VND","Không","2026-12-01"',
    );
  });

  it('sanitizes filenames for both contacts and companies and revokes blob URLs on download', () => {
    expect(contactsCsvFilename('people', 'Công Ty Đệ Nhất!', '2026-12-21')).toBe('cong-ty-de-nhat-contacts-2026-12-21.csv');
    expect(contactsCsvFilename('companies', 'Công Ty Đệ Nhất!', '2026-12-21')).toBe('cong-ty-de-nhat-companies-2026-12-21.csv');
    expect(contactsCsvFilename('people', undefined, '2026-12-21')).toBe('contacts-2026-12-21.csv');

    const click = vi.fn();
    const remove = vi.fn();
    const append = vi.fn();
    const createObjectURL = vi.fn(() => 'blob:mock-contacts');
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

      downloadContactsCsv('acme-contacts-2026-12-21.csv', `${CONTACT_CSV_UTF8_BOM}a,b`);
      expect(fakeAnchor.download).toBe('acme-contacts-2026-12-21.csv');
      expect(append).toHaveBeenCalledWith(fakeAnchor);
      expect(click).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-contacts');
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });
});
