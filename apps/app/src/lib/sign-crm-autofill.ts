// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Slice 55 (#8071): instant CRM company, Vietnamese tax code (MST), address,
// and linked legal representative autofill in ContractDrafterDialog.
// Every filled string is neutralized via neutralizeClientContractText so tainted CRM data can never inject {{ or }}.
import { neutralizeClientContractText } from './sign-starter-pdf.ts';

export interface SignCrmAutofillContact {
  id: string;
  kind?: 'organization' | 'company' | 'person' | undefined;
  name: string;
  taxCode?: string | null | undefined;
  address?: string | null | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
  jobTitle?: string | null | undefined;
  company?: { id: string; name: string } | null | undefined;
}

export interface SignAutofillPartyFields {
  name: string;
  taxCode: string;
  address: string;
  representative: string;
}

export interface SignAutofillLinkedRep {
  id: string;
  name: string;
  jobTitle: string;
  label: string;
}

export interface SignPartyBAutofillResolution extends SignAutofillPartyFields {
  sourceContactId: string;
  selectedRepId: string | null;
  linkedReps: readonly SignAutofillLinkedRep[];
}

export interface SignOrgProfileInput {
  name?: string | null | undefined;
  taxCode?: string | null | undefined;
  address?: string | null | undefined;
  members?: ReadonlyArray<{ role: string; displayName?: string | null | undefined }> | undefined;
}

const VN_TAX_CODE_RE = /^\d{10}(?:-\d{3})?$/;

function cleanField(raw: string | null | undefined): string {
  if (!raw) return '';
  return neutralizeClientContractText(raw);
}

function normalizeSearchText(raw: string): string {
  return raw
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function formatRepresentative(name: string | null | undefined, jobTitle: string | null | undefined): string {
  const cleanName = cleanField(name);
  if (!cleanName) return '';
  const cleanTitle = cleanField(jobTitle);
  return cleanTitle ? `${cleanName} (${cleanTitle})` : cleanName;
}

function toLinkedRep(person: SignCrmAutofillContact): SignAutofillLinkedRep {
  const name = cleanField(person.name);
  const jobTitle = cleanField(person.jobTitle);
  return {
    id: person.id,
    name,
    jobTitle,
    label: formatRepresentative(name, jobTitle),
  };
}

export function isValidVietnameseTaxCode(taxCode: string | null | undefined): boolean | null {
  const cleaned = cleanField(taxCode);
  if (!cleaned) return null;
  return VN_TAX_CODE_RE.test(cleaned);
}

export function filterCrmAutofillContacts<T extends SignCrmAutofillContact>(
  contacts: readonly T[],
  query: string,
): T[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return [...contacts];
  const compactDigits = normalizedQuery.replace(/[\s-]+/g, '');
  const isDigitQuery = /^\d+$/.test(compactDigits);

  return contacts.filter((contact) => {
    if (normalizeSearchText(contact.name).includes(normalizedQuery)) return true;
    if (contact.taxCode) {
      const normalizedTax = normalizeSearchText(contact.taxCode);
      if (normalizedTax.includes(normalizedQuery)) return true;
      if (isDigitQuery && normalizedTax.replace(/[\s-]+/g, '').includes(compactDigits)) return true;
    }
    if (contact.company?.name && normalizeSearchText(contact.company.name).includes(normalizedQuery)) {
      return true;
    }
    return false;
  });
}

export function resolvePartyBFromCrmContact(
  contact: SignCrmAutofillContact,
  allContacts: readonly SignCrmAutofillContact[],
  selectedRepId?: string | null,
): SignPartyBAutofillResolution {
  if (contact.kind === 'person') {
    const parentCompany = contact.company?.id
      ? allContacts.find((c) => c.id === contact.company?.id && c.kind !== 'person') ?? null
      : null;

    if (parentCompany) {
      const linkedReps = allContacts
        .filter((c) => c.kind === 'person' && c.company?.id === parentCompany.id)
        .map(toLinkedRep);
      const chosenRep =
        (selectedRepId ? linkedReps.find((r) => r.id === selectedRepId) : undefined) ??
        linkedReps.find((r) => r.id === contact.id) ??
        toLinkedRep(contact);

      return {
        sourceContactId: contact.id,
        name: cleanField(parentCompany.name),
        taxCode: cleanField(parentCompany.taxCode ?? contact.taxCode),
        address: cleanField(parentCompany.address ?? contact.address),
        representative: chosenRep.label,
        selectedRepId: chosenRep.id,
        linkedReps,
      };
    }

    const repLabel = formatRepresentative(contact.name, contact.jobTitle);
    const companyNameFallback = cleanField(contact.company?.name);
    return {
      sourceContactId: contact.id,
      name: companyNameFallback || cleanField(contact.name),
      taxCode: cleanField(contact.taxCode),
      address: cleanField(contact.address),
      representative: repLabel,
      selectedRepId: contact.id,
      linkedReps: [],
    };
  }

  const linkedReps = allContacts
    .filter((c) => c.kind === 'person' && c.company?.id === contact.id)
    .map(toLinkedRep);
  const chosenRep =
    (selectedRepId ? linkedReps.find((r) => r.id === selectedRepId) : undefined) ??
    linkedReps[0] ??
    null;

  return {
    sourceContactId: contact.id,
    name: cleanField(contact.name),
    taxCode: cleanField(contact.taxCode),
    address: cleanField(contact.address),
    representative: chosenRep ? chosenRep.label : '',
    selectedRepId: chosenRep ? chosenRep.id : null,
    linkedReps,
  };
}

export function resolvePartyAFromOrgProfile(
  orgProfile: SignOrgProfileInput | null | undefined,
  callerDisplayName?: string | null,
): SignAutofillPartyFields {
  const ownerFallback = orgProfile?.members?.find((m) => m.role === 'owner' && m.displayName?.trim())?.displayName;
  const repRaw = callerDisplayName?.trim() ? callerDisplayName : ownerFallback;
  return {
    name: cleanField(orgProfile?.name),
    taxCode: cleanField(orgProfile?.taxCode),
    address: cleanField(orgProfile?.address),
    representative: cleanField(repRaw),
  };
}
