// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM custom fields frontend helpers (#12122, Wave D2):
// - Formula-safe CSV exports for Contacts and Deals with active custom field columns.
// - Saved View `cf:<uuid>` filter chip labels and select option label resolution.
// - Deals CSV import preview mapping custom fields by field UUID.
import { describe, expect, it } from 'vitest';
import type { Contact, CrmCustomFieldDefinition, Deal, PipelineStage } from '@ludy/kernel-contract';
import { buildCustomFieldNameMap } from '../src/components/crm-custom-field-filter-controls.tsx';
import { conditionText, type ConditionWords } from '../src/lib/condition-label.ts';
import { buildContactsCsv, type ContactCsvExportLabels } from '../src/lib/contact-csv-export.ts';
import { buildDealsCsv, type DealCsvExportLabels } from '../src/lib/deal-csv-export.ts';
import { previewDealCsvRows } from '../src/lib/deal-csv.ts';

const CF_SELECT_ID = '01900000-0000-7000-8000-000000000301';
const CF_TEXT_ID = '01900000-0000-7000-8000-000000000302';
const CF_BOOL_ID = '01900000-0000-7000-8000-000000000303';
const CF_DEC_ID = '01900000-0000-7000-8000-000000000304';

const CUSTOM_DEFS: CrmCustomFieldDefinition[] = [
  {
    id: CF_SELECT_ID,
    entityType: 'deal',
    key: 'kenh_ban',
    name: 'Kênh bán',
    fieldType: 'select',
    dataClass: 'internal',
    options: [
      { key: 'zalo', label: 'Zalo OA', colorToken: 'blue' },
      { key: 'website', label: 'Website', colorToken: 'emerald' },
    ],
    position: 1,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  {
    id: CF_TEXT_ID,
    entityType: 'deal',
    key: 'ma_hop_dong',
    name: 'Mã hợp đồng',
    fieldType: 'text',
    dataClass: 'internal',
    options: null,
    position: 2,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  {
    id: CF_BOOL_ID,
    entityType: 'deal',
    key: 'da_ky_nda',
    name: 'Đã ký NDA',
    fieldType: 'boolean',
    dataClass: 'internal',
    options: null,
    position: 3,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  {
    id: CF_DEC_ID,
    entityType: 'deal',
    key: 'chiet_khau_pct',
    name: 'Chiết khấu (%)',
    fieldType: 'decimal',
    dataClass: 'internal',
    options: null,
    position: 4,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
];

const DEAL_LABELS: DealCsvExportLabels = {
  headers: {
    title: 'Tên cơ hội',
    party: 'Khách hàng',
    stage: 'Giai đoạn',
    status: 'Trạng thái',
    amount: 'Giá trị',
    currency: 'Tiền tệ',
    expectedClose: 'Ngày chốt',
    owner: 'Phụ trách',
    lostReason: 'Lý do thua',
    closedAt: 'Ngày đóng',
    createdAt: 'Ngày tạo',
  },
  statusLabels: { open: 'Đang mở', won: 'Thắng', lost: 'Thua' },
};

const CONTACT_LABELS: ContactCsvExportLabels = {
  headers: {
    name: 'Tên',
    company: 'Công ty',
    email: 'Email',
    phone: 'SĐT',
    taxCode: 'MST',
    website: 'Website',
    address: 'Địa chỉ',
    jobTitle: 'Chức danh',
    peopleCount: 'Số liên hệ',
    lifecycleStage: 'Vòng đời',
    targetTier: 'Hạng',
    owner: 'Phụ trách',
    tags: 'Thẻ',
    openDeals: 'Deal mở',
    baseCurrency: 'Tiền tệ',
    archived: 'Lưu trữ',
    createdAt: 'Ngày tạo',
  },
  lifecycleLabels: { target: 'Mục tiêu', lead: 'Tiềm năng', prospect: 'Đang chăm', customer: 'Khách hàng', churned: 'Rời đi' },
  tierLabels: { a: 'A', b: 'B', c: 'C' },
  yesLabel: 'Có',
  noLabel: 'Không',
};

const STAGES: PipelineStage[] = [
  { id: '01900000-0000-7000-8000-000000000401', name: 'Báo giá', kind: 'open', position: 1, winProbability: 50 },
];

describe('CRM custom fields CSV export, import mapping, and filter chips (#12122)', () => {
  it('appends active custom field columns to Deals CSV and neutralizes formula payloads', () => {
    const deal: Deal = {
      id: '01900000-0000-7000-8000-000000000501',
      partyId: '01900000-0000-7000-8000-000000000502',
      partyName: 'Công ty TNHH Ánh Dương',
      title: 'Gói CRM năm 2027',
      amount: '25000000.00',
      currency: 'VND',
      stageId: STAGES[0]!.id,
      stageKind: 'open',
      expectedClose: '2027-01-31',
      ownerUserId: null,
      lostReason: null,
      closedAt: null,
      version: 1,
      canDelete: true,
      followUp: null,
      partyDuplicateOf: null,
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
      actorOrigin: 'ui',
      tainted: false,
      referredByPartyId: null,
      referredByPartyName: null,
      referredByOrigin: 'ui',
      referralWonAt: null,
    };

    const csv = buildDealsCsv([deal], STAGES, [], DEAL_LABELS, {
      definitions: CUSTOM_DEFS,
      byEntityId: {
        [deal.id]: {
          [CF_SELECT_ID]: 'zalo',
          [CF_TEXT_ID]: '=HYPERLINK("https://evil.test")',
          [CF_BOOL_ID]: true,
          [CF_DEC_ID]: '12.50',
        },
      },
      yesLabel: 'Có',
      noLabel: 'Không',
    });

    const [headerLine = '', dataLine = ''] = csv.replace(/^\uFEFF/, '').split('\r\n');
    expect(headerLine).toContain('"Kênh bán","Mã hợp đồng","Đã ký NDA","Chiết khấu (%)"');
    expect(dataLine).toContain('"Zalo OA"');
    expect(dataLine).toContain('"\'=HYPERLINK(""https://evil.test"")"');
    expect(dataLine).toContain('"Có"');
    expect(dataLine).toContain('"12.50"');
  });

  it('appends active custom field columns to Contacts CSV export with localized booleans', () => {
    const contact: Contact = {
      id: '01900000-0000-7000-8000-000000000601',
      kind: 'person',
      name: 'Trần Minh Khôi',
      taxCode: null,
      email: 'khoi@example.test',
      phone: '0901234567',
      website: null,
      address: null,
      jobTitle: 'Giám đốc',
      company: null,
      peopleCount: 0,
      openDeals: 1,
      version: 1,
      referrals: { customers: 0, won: 0 },
      actorOrigin: 'ui',
      tainted: false,
      profile: null,
      createdAt: '2026-12-20T09:00:00.000Z',
    };

    const csv = buildContactsCsv([contact], 'people', [], CONTACT_LABELS, 'VND', {
      definitions: [CUSTOM_DEFS[0]!, CUSTOM_DEFS[2]!],
      byEntityId: {
        [contact.id]: {
          [CF_SELECT_ID]: 'website',
          [CF_BOOL_ID]: false,
        },
      },
    });
    const [headerLine = '', dataLine = ''] = csv.replace(/^\uFEFF/, '').split('\r\n');
    expect(headerLine).toContain('"Kênh bán","Đã ký NDA"');
    expect(dataLine).toContain('"Website","Không"');
  });

  it('resolves cf:<uuid> Saved View chip labels and select option names via buildCustomFieldNameMap', () => {
    const names = buildCustomFieldNameMap(CUSTOM_DEFS);
    const words: ConditionWords = {
      t: (key, values) => {
        if (key === 'filterChips.op.is') return `${values?.field}: ${values?.value}`;
        if (key === 'filterChips.op.contains') return `${values?.field} chứa ${values?.value}`;
        if (key === 'filterChips.op.isEmpty') return `${values?.field} đang trống`;
        if (key === 'filterChips.value.yes') return 'Có';
        if (key === 'filterChips.value.no') return 'Không';
        return key;
      },
      money: (v) => v,
      date: (d) => d,
      names,
    };

    expect(conditionText('deal', { field: `cf:${CF_SELECT_ID}`, op: 'is', value: 'zalo' }, words)).toBe('Kênh bán: Zalo OA');
    expect(conditionText('deal', { field: `cf:${CF_TEXT_ID}`, op: 'contains', value: 'HD-2027' }, words)).toBe('Mã hợp đồng chứa HD-2027');
    expect(conditionText('deal', { field: `cf:${CF_BOOL_ID}`, op: 'is', value: true }, words)).toBe('Đã ký NDA: Có');
    expect(conditionText('deal', { field: `cf:${CF_DEC_ID}`, op: 'is_empty' }, words)).toBe('Chiết khấu (%) đang trống');
    // Unknown cf:<uuid> (e.g. archived/deleted) returns null so UI folds it safely without printing raw UUIDs.
    expect(conditionText('deal', { field: 'cf:01900000-0000-7000-8000-999999999999', op: 'is_empty' }, words)).toBeNull();
  });

  it('maps deal CSV import custom field columns into payload.customFields keyed by field UUID', () => {
    const preview = previewDealCsvRows(
      [['Deal A', 'Báo giá', '15000000', '2027-02-01', 'Công ty ABC', 'Zalo OA', '12.50']],
      ['title', 'stageName', 'amount', 'expectedClose', 'companyName', null, null],
      STAGES,
      'VND',
      [null, null, null, null, null, CF_SELECT_ID, CF_DEC_ID],
    );
    expect(preview.validCount).toBe(1);
    expect(preview.items[0]?.payload.customFields).toEqual({
      [CF_SELECT_ID]: 'Zalo OA',
      [CF_DEC_ID]: '12.50',
    });
  });
});
