// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15F Slice 2 (#7605, Refs #7603): Safe client-side CSV export for project tasks and custom fields.
// Prepends UTF-8 BOM for Vietnamese Excel compatibility, formats money/number via decimal.js,
// and neutralizes CSV formula injection (^[=+\-@\t\r]) before RFC 4180 quoting.
import {
  PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
  type ProjectCustomField,
  type ProjectTaskCard,
  type ProjectTaskCustomFieldValue,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';

export const CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

export interface ProjectCsvExportLabels {
  headers: {
    taskKey: string;
    title: string;
    status: string;
    priority: string;
    assignee: string;
    due: string;
  };
  statusLabels: Readonly<Record<string, string>>;
  priorityLabels: Readonly<Record<string, string>>;
  assigneeByPositionId?: ReadonlyMap<string, string> | undefined;
  boolTrue: string;
  boolFalse: string;
}

export function sanitizeCsvCell(raw: string): string {
  const needsNeutralize = FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function formatCustomFieldCsvValue(
  field: ProjectCustomField,
  value: ProjectTaskCustomFieldValue | undefined,
  labels: Pick<ProjectCsvExportLabels, 'boolTrue' | 'boolFalse'>,
): string {
  if (!value) return '';
  switch (field.fieldType) {
    case 'text':
    case 'url':
      return value.textValue ?? '';
    case 'number':
      return value.numericValue !== null ? toMoney(money(value.numericValue)) : '';
    case 'money':
      return value.numericValue !== null
        ? `${toMoney(money(value.numericValue))} ${value.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY}`
        : '';
    case 'date':
      return value.dateValue ?? '';
    case 'checkbox':
      if (value.boolValue === null) return '';
      return value.boolValue ? labels.boolTrue : labels.boolFalse;
    case 'select':
    case 'multi_select': {
      const keys = value.optionKeys ?? [];
      if (keys.length === 0) return '';
      const labelByKey = new Map((field.options ?? []).map((o) => [o.key, o.label]));
      return keys.map((k) => labelByKey.get(k) ?? k).join(', ');
    }
  }
}

export function buildProjectTasksCsv(
  tasks: readonly Pick<
    ProjectTaskCard,
    'id' | 'taskKey' | 'title' | 'status' | 'priority' | 'assigneePositionId' | 'due' | 'customFields'
  >[],
  customFields: readonly ProjectCustomField[],
  customFieldsByTaskId: ReadonlyMap<string, readonly ProjectTaskCustomFieldValue[]> | undefined,
  labels: ProjectCsvExportLabels,
): string {
  const activeFields = customFields.filter((f) => f.archivedAt === null);
  const headerCells = [
    labels.headers.taskKey,
    labels.headers.title,
    labels.headers.status,
    labels.headers.priority,
    labels.headers.assignee,
    labels.headers.due,
    ...activeFields.map((f) => f.name),
  ];

  const lines: string[] = [headerCells.map(sanitizeCsvCell).join(',')];

  for (const task of tasks) {
    const taskValues = customFieldsByTaskId?.get(task.id) ?? task.customFields ?? [];
    const valueByFieldId = new Map(taskValues.map((v) => [v.fieldId, v]));

    const assignee =
      task.assigneePositionId !== null
        ? (labels.assigneeByPositionId?.get(task.assigneePositionId) ?? '')
        : '';
    const due = task.due !== null ? task.due.slice(0, 10) : '';
    const priorityKey = task.priority ?? 'none';

    const rowCells = [
      task.taskKey ?? '',
      task.title,
      labels.statusLabels[task.status] ?? task.status,
      labels.priorityLabels[priorityKey] ?? priorityKey,
      assignee,
      due,
      ...activeFields.map((field) => formatCustomFieldCsvValue(field, valueByFieldId.get(field.id), labels)),
    ];

    lines.push(rowCells.map(sanitizeCsvCell).join(','));
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function projectCsvFilename(projectName: string): string {
  const slug = projectName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug || 'project'}-tasks.csv`;
}

export function downloadProjectTasksCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
