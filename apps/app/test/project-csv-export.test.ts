// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 15F Slice 2 (#7605, Refs #7603): Safe CSV export with UTF-8 BOM,
// RFC 4180 quoting, exact decimal.js money formatting, and CSV formula-injection neutralization.
import { describe, expect, it } from 'vitest';
import type { ProjectCustomField, ProjectTaskCard, ProjectTaskCustomFieldValue } from '@ludy/kernel-contract';
import {
  CSV_UTF8_BOM,
  buildProjectTasksCsv,
  projectCsvFilename,
  sanitizeCsvCell,
  type ProjectCsvExportLabels,
} from '../src/lib/project-csv-export.ts';

const LABELS: ProjectCsvExportLabels = {
  headers: {
    taskKey: 'Mã việc',
    title: 'Tiêu đề',
    status: 'Trạng thái',
    priority: 'Ưu tiên',
    assignee: 'Phụ trách',
    due: 'Hạn chót',
  },
  statusLabels: {
    todo: 'Cần làm',
    in_progress: 'Đang làm',
    done: 'Hoàn thành',
  },
  priorityLabels: {
    high: 'Cao',
    medium: 'Trung bình',
    none: 'Không',
  },
  assigneeByPositionId: new Map([['pos-1', 'Nguyễn Minh Anh']]),
  boolTrue: 'Có',
  boolFalse: 'Không',
};

function makeField(overrides: Partial<ProjectCustomField> & Pick<ProjectCustomField, 'id' | 'key' | 'name' | 'fieldType'>): ProjectCustomField {
  return {
    projectId: 'proj-1',
    options: null,
    showOnCard: false,
    showInPortal: false,
    position: 0,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('project-csv-export (Wave 15F Slice 2 #7605)', () => {
  it('neutralizes CSV formula injection payloads and preserves RFC 4180 quoting', () => {
    expect(sanitizeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(sanitizeCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeCsvCell('-2+3')).toBe("'-2+3");
    expect(sanitizeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeCsvCell('\t=1')).toBe("'\t=1");
    expect(sanitizeCsvCell('\r=1')).toBe('"\'\r=1"');
    expect(sanitizeCsvCell('  =HYPERLINK("https://evil.example")')).toBe('"\'  =HYPERLINK(""https://evil.example"")"');
    expect(sanitizeCsvCell('Báo giá, "Quý 4"\nDòng 2')).toBe('"Báo giá, ""Quý 4""\nDòng 2"');
    expect(sanitizeCsvCell('Công việc bình thường')).toBe('Công việc bình thường');
  });

  it('builds UTF-8 BOM CSV with active custom fields, exact decimal.js money, option labels, and sanitized cells', () => {
    const budgetField = makeField({ id: 'f-budget', key: 'budget', name: 'Ngân sách', fieldType: 'money', position: 0 });
    const qtyField = makeField({ id: 'f-qty', key: 'qty', name: 'Số lượng', fieldType: 'number', position: 1 });
    const channelField = makeField({
      id: 'f-channel',
      key: 'channel',
      name: 'Kênh',
      fieldType: 'multi_select',
      position: 2,
      options: [
        { key: 'zalo', label: 'Zalo OA', colorToken: 'label-blue' },
        { key: 'fb', label: 'Facebook, Ads', colorToken: 'label-purple' },
      ],
    });
    const paidField = makeField({ id: 'f-paid', key: 'paid', name: 'Đã thu tiền', fieldType: 'checkbox', position: 3 });
    const archivedField = makeField({
      id: 'f-old',
      key: 'old',
      name: 'Trường cũ',
      fieldType: 'text',
      position: 4,
      archivedAt: '2026-12-02T00:00:00.000Z',
    });

    const tasks: Pick<
      ProjectTaskCard,
      'id' | 'taskKey' | 'title' | 'status' | 'priority' | 'assigneePositionId' | 'due' | 'customFields'
    >[] = [
      {
        id: 't-1',
        taskKey: 'LDY-1',
        title: '=SUM(A1:A5) Hợp đồng "A", đợt 1',
        status: 'in_progress',
        priority: 'high',
        assigneePositionId: 'pos-1',
        due: '2026-12-20T00:00:00.000Z',
        customFields: [],
      },
      {
        id: 't-2',
        taskKey: null,
        title: 'Chiến dịch Tết',
        status: 'done',
        priority: 'none',
        assigneePositionId: null,
        due: null,
        customFields: [],
      },
    ];

    const valuesByTaskId = new Map<string, ProjectTaskCustomFieldValue[]>([
      [
        't-1',
        [
          {
            fieldId: 'f-budget',
            key: 'budget',
            name: 'Ngân sách',
            fieldType: 'money',
            showOnCard: true,
            showInPortal: false,
            textValue: null,
            numericValue: '1500000.2500',
            currencyCode: 'VND',
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
          {
            fieldId: 'f-qty',
            key: 'qty',
            name: 'Số lượng',
            fieldType: 'number',
            showOnCard: false,
            showInPortal: false,
            textValue: null,
            numericValue: '12.5000',
            currencyCode: null,
            dateValue: null,
            boolValue: null,
            optionKeys: null,
          },
          {
            fieldId: 'f-channel',
            key: 'channel',
            name: 'Kênh',
            fieldType: 'multi_select',
            showOnCard: false,
            showInPortal: false,
            textValue: null,
            numericValue: null,
            currencyCode: null,
            dateValue: null,
            boolValue: null,
            optionKeys: ['zalo', 'fb'],
          },
          {
            fieldId: 'f-paid',
            key: 'paid',
            name: 'Đã thu tiền',
            fieldType: 'checkbox',
            showOnCard: false,
            showInPortal: false,
            textValue: null,
            numericValue: null,
            currencyCode: null,
            dateValue: null,
            boolValue: true,
            optionKeys: null,
          },
        ],
      ],
      [
        't-2',
        [
          {
            fieldId: 'f-paid',
            key: 'paid',
            name: 'Đã thu tiền',
            fieldType: 'checkbox',
            showOnCard: false,
            showInPortal: false,
            textValue: null,
            numericValue: null,
            currencyCode: null,
            dateValue: null,
            boolValue: false,
            optionKeys: null,
          },
        ],
      ],
    ]);

    const csv = buildProjectTasksCsv(
      tasks,
      [budgetField, qtyField, channelField, paidField, archivedField],
      valuesByTaskId,
      LABELS,
    );

    expect(csv.startsWith(CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(CSV_UTF8_BOM.length).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('Mã việc,Tiêu đề,Trạng thái,Ưu tiên,Phụ trách,Hạn chót,Ngân sách,Số lượng,Kênh,Đã thu tiền');
    expect(lines[1]).toBe(
      'LDY-1,"\'=SUM(A1:A5) Hợp đồng ""A"", đợt 1",Đang làm,Cao,Nguyễn Minh Anh,2026-12-20,1500000.25 VND,12.5,"Zalo OA, Facebook, Ads",Có',
    );
    expect(lines[2]).toBe(',Chiến dịch Tết,Hoàn thành,Không,,,,,,Không');
  });

  it('generates clean ASCII filenames for Vietnamese project names', () => {
    expect(projectCsvFilename('Dự án Thiết kế Đợt 1')).toBe('du-an-thiet-ke-dot-1-tasks.csv');
    expect(projectCsvFilename('   !!!   ')).toBe('project-tasks.csv');
  });
});
