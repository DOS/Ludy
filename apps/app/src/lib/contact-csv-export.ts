// SPDX-License-Identifier: AGPL-3.0-only
// Formula-injection-safe UTF-8 BOM CSV exporter for Contacts & Companies lists (#11198).
// Reuses the shared formula neutralization and RFC 4180 quoting primitives from deal-csv-export.ts,
// respects the organization's baseCurrency, and exports Vietnamese diacritics cleanly for Excel.
import {
  formatCustomFieldExportValue,
  vietnamDate,
  vietnamToday,
  type Contact,
  type CrmCustomFieldDefinition,
  type CrmCustomFieldScalarValue,
  type PartyLifecycleStage,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import { DEAL_CSV_UTF8_BOM, escapeCsvCell, escapeCustomFieldCsvCell, neutralizeCsvFormula } from './deal-csv-export.ts';

export const CONTACT_CSV_UTF8_BOM = DEAL_CSV_UTF8_BOM;
export const CONTACT_CSV_FILTERED_MAX = 5000;

export { escapeCsvCell, neutralizeCsvFormula };

export interface ContactCsvMember {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface ContactCsvExportLabels {
  headers: {
    name: string;
    company: string;
    email: string;
    phone: string;
    taxCode: string;
    website: string;
    address: string;
    jobTitle: string;
    peopleCount: string;
    lifecycleStage: string;
    targetTier: string;
    owner: string;
    tags: string;
    openDeals: string;
    baseCurrency: string;
    archived: string;
    createdAt: string;
  };
  lifecycleLabels: Readonly<Record<PartyLifecycleStage, string>>;
  tierLabels: Readonly<Record<TargetAccountTier, string>>;
  yesLabel: string;
  noLabel: string;
}

export interface ContactCsvCustomFields {
  definitions: readonly CrmCustomFieldDefinition[];
  byEntityId: Readonly<Record<string, Readonly<Record<string, CrmCustomFieldScalarValue>>>>;
}

export function buildContactsCsv(
  contacts: readonly Contact[],
  mode: 'people' | 'companies',
  members: readonly ContactCsvMember[],
  labels: ContactCsvExportLabels,
  baseCurrency = 'VND',
  customFields?: ContactCsvCustomFields,
): string {
  const memberLabelById = new Map(members.map((m) => [m.userId, m.displayName || m.email]));
  const currency = baseCurrency.trim() || 'VND';
  const cfDefs = customFields?.definitions ?? [];

  const headerCells = [
    ...(mode === 'companies'
      ? [
          labels.headers.name,
          labels.headers.taxCode,
          labels.headers.website,
          labels.headers.address,
          labels.headers.peopleCount,
          labels.headers.lifecycleStage,
          labels.headers.targetTier,
          labels.headers.owner,
          labels.headers.tags,
          labels.headers.openDeals,
          labels.headers.baseCurrency,
          labels.headers.archived,
          labels.headers.createdAt,
        ]
      : [
          labels.headers.name,
          labels.headers.company,
          labels.headers.email,
          labels.headers.phone,
          labels.headers.address,
          labels.headers.jobTitle,
          labels.headers.lifecycleStage,
          labels.headers.targetTier,
          labels.headers.owner,
          labels.headers.tags,
          labels.headers.openDeals,
          labels.headers.baseCurrency,
          labels.headers.archived,
          labels.headers.createdAt,
        ]),
    ...cfDefs.map((d) => d.name),
  ];

  const lines: string[] = [headerCells.map(escapeCsvCell).join(',')];

  for (const contact of contacts) {
    const stageKey: PartyLifecycleStage = contact.profile?.lifecycleStage ?? 'lead';
    const stageLabel = labels.lifecycleLabels[stageKey] ?? stageKey;
    const tierKey = contact.profile?.targetTier ?? null;
    const tierLabel = tierKey ? (labels.tierLabels[tierKey] ?? tierKey) : '';
    const ownerId = contact.profile?.targetOwnerUserId ?? null;
    const ownerLabel = ownerId ? (memberLabelById.get(ownerId) ?? '') : '';
    const tagsCell = (contact.profile?.tags ?? []).join('; ');
    const archivedLabel = contact.profile?.archivedAt ? labels.yesLabel : labels.noLabel;
    const createdDate = vietnamDate(contact.createdAt);
    const cfRow = cfDefs.length > 0 ? customFields?.byEntityId[contact.id] : undefined;
    const cfCells = cfDefs.map((def) =>
      formatCustomFieldExportValue(def, cfRow?.[def.id] ?? null, {
        trueLabel: labels.yesLabel,
        falseLabel: labels.noLabel,
      }),
    );

    const baseCells =
      mode === 'companies'
        ? [
            contact.name,
            contact.taxCode ?? '',
            contact.website ?? '',
            contact.address ?? '',
            String(contact.peopleCount),
            stageLabel,
            tierLabel,
            ownerLabel,
            tagsCell,
            String(contact.openDeals),
            currency,
            archivedLabel,
            createdDate,
          ]
        : [
            contact.name,
            contact.company?.name ?? '',
            contact.email ?? '',
            contact.phone ?? '',
            contact.address ?? '',
            contact.jobTitle ?? '',
            stageLabel,
            tierLabel,
            ownerLabel,
            tagsCell,
            String(contact.openDeals),
            currency,
            archivedLabel,
            createdDate,
          ];

    lines.push([
      ...baseCells.map(escapeCsvCell),
      ...cfCells.map((cell, i) => escapeCustomFieldCsvCell(cfDefs[i]!, cell)),
    ].join(','));
  }

  return `${CONTACT_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function contactsCsvFilename(mode: 'people' | 'companies', orgSlug?: string, dateStr?: string): string {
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
  const entityPart = mode === 'companies' ? 'companies' : 'contacts';
  return `${cleanSlug ? `${cleanSlug}-` : ''}${entityPart}-${datePart}.csv`;
}

export function downloadContactsCsv(filename: string, csvContent: string): void {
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
