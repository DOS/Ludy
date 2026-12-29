// SPDX-License-Identifier: AGPL-3.0-only
// Formula-injection-safe UTF-8 BOM CSV exporter for Deals List View (#11030).
// Prepends UTF-8 BOM so Vietnamese diacritics render cleanly in Excel, formats VND amounts as exact
// decimal strings via decimal.js (never JS floats), and prefixes leading formula triggers (=, +, -, @, \t, \r)
// with a single quote before RFC 4180 quoting.
import {
  formatCustomFieldExportValue,
  vietnamDate,
  vietnamToday,
  type CrmCustomFieldDefinition,
  type CrmCustomFieldScalarValue,
  type Deal,
  type DealStageKind,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';

export const DEAL_CSV_UTF8_BOM = '\uFEFF';
export const DEAL_CSV_FILTERED_MAX = 5000;

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const PLAIN_SIGNED_NUMBER = /^-?\d+(?:\.\d+)?$/;

export function escapeCustomFieldCsvCell(def: Pick<CrmCustomFieldDefinition, 'fieldType'>, raw: string): string {
  // Plain signed numeric values (e.g. -5, -12.34, -2.1250) on number/decimal custom fields are not spreadsheet
  // formulas and are exported without a leading apostrophe so exported CSVs round-trip cleanly on re-import.
  if ((def.fieldType === 'number' || def.fieldType === 'decimal') && PLAIN_SIGNED_NUMBER.test(raw)) {
    return `"${raw}"`;
  }
  return escapeCsvCell(raw);
}

export interface DealCsvMember {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface DealCsvExportLabels {
  headers: {
    title: string;
    party: string;
    stage: string;
    status: string;
    amount: string;
    currency: string;
    expectedClose: string;
    owner: string;
    lostReason: string;
    closedAt: string;
    createdAt: string;
  };
  statusLabels: Readonly<Record<DealStageKind, string>>;
}

export function neutralizeCsvFormula(raw: string): string {
  if (FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart())) {
    return `'${raw}`;
  }
  return raw;
}

export function escapeCsvCell(raw: string): string {
  const safe = neutralizeCsvFormula(raw);
  // Always quote every cell so locale-specific spreadsheet delimiters (e.g. semicolon or tab)
  // cannot split embedded payloads such as `text;=1+1` into a new formula cell.
  return `"${safe.replaceAll('"', '""')}"`;
}

export function formatDealCsvAmount(amount: string): string {
  return toMoney(money(amount));
}

export interface DealCsvCustomFields {
  definitions: readonly CrmCustomFieldDefinition[];
  byEntityId: Readonly<Record<string, Readonly<Record<string, CrmCustomFieldScalarValue>>>>;
  yesLabel?: string;
  noLabel?: string;
}

export function buildDealsCsv(
  deals: readonly Deal[],
  stages: readonly PipelineStage[],
  members: readonly DealCsvMember[],
  labels: DealCsvExportLabels,
  customFields?: DealCsvCustomFields,
): string {
  const stageNameById = new Map(stages.map((s) => [s.id, s.name]));
  const memberLabelById = new Map(members.map((m) => [m.userId, m.displayName ?? m.email]));
  const cfDefs = customFields?.definitions ?? [];

  const headerCells = [
    labels.headers.title,
    labels.headers.party,
    labels.headers.stage,
    labels.headers.status,
    labels.headers.amount,
    labels.headers.currency,
    labels.headers.expectedClose,
    labels.headers.owner,
    labels.headers.lostReason,
    labels.headers.closedAt,
    labels.headers.createdAt,
    ...cfDefs.map((d) => d.name),
  ];

  const lines: string[] = [headerCells.map(escapeCsvCell).join(',')];

  for (const deal of deals) {
    const stageName = stageNameById.get(deal.stageId) ?? '';
    const statusLabel = labels.statusLabels[deal.stageKind] ?? deal.stageKind;
    const ownerLabel = deal.ownerUserId !== null ? (memberLabelById.get(deal.ownerUserId) ?? '') : '';
    const cfRow = cfDefs.length > 0 ? customFields?.byEntityId[deal.id] : undefined;
    const cfCells = cfDefs.map((def) =>
      formatCustomFieldExportValue(def, cfRow?.[def.id] ?? null, {
        ...(customFields?.yesLabel ? { trueLabel: customFields.yesLabel } : {}),
        ...(customFields?.noLabel ? { falseLabel: customFields.noLabel } : {}),
      }),
    );
    const baseCells = [
      deal.title,
      deal.partyName,
      stageName,
      statusLabel,
      formatDealCsvAmount(deal.amount),
      deal.currency,
      deal.expectedClose ?? '',
      ownerLabel,
      deal.lostReason ?? '',
      deal.closedAt ? vietnamDate(deal.closedAt) : '',
      vietnamDate(deal.createdAt),
    ];
    lines.push([
      ...baseCells.map(escapeCsvCell),
      ...cfCells.map((cell, i) => escapeCustomFieldCsvCell(cfDefs[i]!, cell)),
    ].join(','));
  }

  return `${DEAL_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function dealsCsvFilename(orgSlug?: string, dateStr?: string): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const datePart = dateStr ?? vietnamToday();
  return `${cleanSlug ? `${cleanSlug}-` : ''}deals-${datePart}.csv`;
}

export function downloadDealsCsv(filename: string, csvContent: string): void {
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
