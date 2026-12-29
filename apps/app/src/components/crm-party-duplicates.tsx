// SPDX-License-Identifier: AGPL-3.0-only
// CRM duplicate detection and merge wrappers shared by Contact Detail and Company Detail.
// Reuses DuplicateHints, MergeParty, and PartyDuplicates from party-edit.tsx:
// - DuplicateHints calls kernel `parties.duplicateHints` (`inOrg`) with `sameKindOnly` (and `partyId` on detail pages).
// - PartyDuplicates reads already-merged children from `parties.pick` only when Finance is installed in the org.
// - CRM merge actions are gated on Finance being installed so users are never offered a merge without a UI path to separate it.
// - MergeParty loads same-kind candidates lazily from `crm.contacts.list` (`inCrm`) with debounced server search and truncation hint.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { CONTACT_PAGE_MAX, type Contact, type FilterAst } from '@ludy/kernel-contract';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { errorMessage, orpc } from '../lib/api.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { DuplicateHints, MergeParty, PartyDuplicates, type EditableParty } from './party-edit.tsx';
import { ErrorText } from './ui.tsx';

const MERGE_SEARCH_PAUSE_MS = 300;

export function useFinanceInstalled(): boolean {
  useModulesVersion();
  try {
    return installedModules().includes('finance');
  } catch {
    return false;
  }
}

function useFinancePartyDuplicates(partyId: string, partyName: string, enabled: boolean, financeInstalled: boolean) {
  const trimmedName = partyName.trim();
  const safeQuery = (() => {
    let out = '';
    for (const ch of trimmedName) {
      if (out.length + ch.length > 100) break;
      out += ch;
    }
    return out;
  })();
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
  const financeInstalled = useFinanceInstalled();
  return (
    <DuplicateHints
      canManage={canManage && financeInstalled}
      enabled={enabled}
      ns="contacts"
      partyId={partyId}
      sameKindOnly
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
  const financeInstalled = useFinanceInstalled();
  const duplicates = useFinancePartyDuplicates(partyId, partyName, enabled, financeInstalled);
  if (!enabled || !financeInstalled || duplicates.length === 0) return null;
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
  const t = useTranslations('contacts');
  const financeInstalled = useFinanceInstalled();
  const [searchText, setSearchText] = useState('');
  const term = useDebounced(searchText.trim(), MERGE_SEARCH_PAUSE_MS);
  const duplicates = useFinancePartyDuplicates(contact.id, contact.name, enabled, financeInstalled);
  const filters: FilterAst = {
    v: 1,
    all: [
      { field: 'kind', op: 'is', value: contact.kind },
      ...(term ? [{ field: 'search', op: 'contains' as const, value: term }] : []),
    ],
  };
  const candidatesQuery = useQuery({
    ...orpc.crm.contacts.list.queryOptions({ input: { filters, limit: CONTACT_PAGE_MAX } }),
    enabled: enabled && financeInstalled,
    retry: false,
    staleTime: 30_000,
  });
  if (!financeInstalled) return null;
  const others = (candidatesQuery.data?.items ?? []).filter((c) => c.id !== contact.id && !c.erasedAt);
  const truncated = Boolean(candidatesQuery.data?.next);
  const searchId = `merge-search-${contact.id}`;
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
    <div className="mt-4 space-y-2 border-t border-border pt-3" data-testid="crm-merge-party-section">
      {duplicates.length === 0 && (
        <div className="flex w-full min-w-0 flex-col gap-1 sm:w-auto">
          <Label htmlFor={searchId}>{t('mergeSearchLabel')}</Label>
          <Input
            id={searchId}
            type="search"
            maxLength={100}
            className="min-h-11 w-full max-w-full sm:w-72"
            placeholder={t('mergeSearchPlaceholder')}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            data-testid="crm-merge-search-input"
          />
          {truncated && (
            <p className="text-xs text-subtle-foreground" data-testid="crm-merge-search-truncated">
              {t('mergeSearchTruncated')}
            </p>
          )}
        </div>
      )}
      <MergeParty party={editable} others={others} ns="contacts" onMerged={onMerged} />
      {candidatesQuery.error && <ErrorText>{errorMessage(candidatesQuery.error)}</ErrorText>}
    </div>
  );
}
