// SPDX-License-Identifier: AGPL-3.0-only
// CRM duplicate detection and merge wrappers shared by Contact Detail and Company Detail.
// Reuses DuplicateHints, MergeParty, and PartyDuplicates from party-edit.tsx with zero backend changes:
// - DuplicateHints calls kernel `parties.duplicateHints` (`inOrg`, works with or without Finance).
// - MergeParty loads same-kind candidates lazily from `crm.contacts.list` (`inCrm`) and calls `parties.markDuplicate` (`inOrg`).
// - PartyDuplicates reads already-merged children from `parties.pick` only when Finance is installed in the org.
import { useQuery } from '@tanstack/react-query';
import { CONTACT_PAGE_MAX, type Contact, type FilterAst } from '@ludy/kernel-contract';
import { errorMessage, orpc } from '../lib/api.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { DuplicateHints, MergeParty, PartyDuplicates, type EditableParty } from './party-edit.tsx';
import { ErrorText } from './ui.tsx';

function useFinancePartyDuplicates(partyId: string, partyName: string, enabled: boolean) {
  useModulesVersion();
  const financeInstalled = installedModules().includes('finance');
  const trimmedName = partyName.trim();
  const safeQuery = trimmedName ? Array.from(trimmedName).slice(0, 100).join('') : '';
  const query = useQuery({
    ...orpc.parties.pick.queryOptions({
      input: {
        all: true,
        ...(safeQuery ? { q: safeQuery } : {}),
        include: [partyId],
      },
    }),
    enabled: enabled && financeInstalled && Boolean(partyId),
    retry: false,
    staleTime: 30_000,
  });
  const match = financeInstalled ? query.data?.items.find((p) => p.id === partyId) : undefined;
  return match?.duplicates ?? [];
}

export function CrmPartyDuplicateHints({
  partyId,
  canManage,
  enabled,
  onMerged,
}: {
  partyId: string;
  canManage: boolean;
  enabled: boolean;
  onMerged?: ((merged: { partyId: string; keepId: string }) => void) | undefined;
}) {
  return (
    <DuplicateHints
      canManage={canManage}
      enabled={enabled}
      ns="contacts"
      partyId={partyId}
      onMerged={onMerged}
      testId="contact-duplicate-merge"
    />
  );
}

export function CrmPartyDuplicatesList({
  partyId,
  partyName,
  canManage,
  enabled,
}: {
  partyId: string;
  partyName: string;
  canManage: boolean;
  enabled: boolean;
}) {
  const duplicates = useFinancePartyDuplicates(partyId, partyName, enabled);
  if (!enabled || duplicates.length === 0) return null;
  return (
    <div className="border-t border-border pt-2">
      <PartyDuplicates party={{ duplicates }} canManage={canManage} ns="contacts" />
    </div>
  );
}

export function CrmMergePartySection({
  contact,
  enabled,
  onMerged,
}: {
  contact: Contact;
  enabled: boolean;
  onMerged?: ((merged: { partyId: string; keepId: string }) => void) | undefined;
}) {
  const duplicates = useFinancePartyDuplicates(contact.id, contact.name, enabled);
  const filters: FilterAst = { v: 1, all: [{ field: 'kind', op: 'is', value: contact.kind }] };
  const candidatesQuery = useQuery({
    ...orpc.crm.contacts.list.queryOptions({ input: { filters, limit: CONTACT_PAGE_MAX } }),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
  const others = (candidatesQuery.data?.items ?? []).filter((c) => c.id !== contact.id && !c.erasedAt);
  const editable: EditableParty = {
    id: contact.id,
    name: contact.name,
    taxCode: contact.taxCode,
    address: contact.address,
    email: contact.email,
    phone: contact.phone,
    version: contact.version,
    duplicates,
  };
  return (
    <div className="mt-4 border-t border-border pt-3" data-testid="crm-merge-party-section">
      <MergeParty party={editable} others={others} ns="contacts" onMerged={onMerged} />
      {candidatesQuery.error && <ErrorText>{errorMessage(candidatesQuery.error)}</ErrorText>}
    </div>
  );
}
