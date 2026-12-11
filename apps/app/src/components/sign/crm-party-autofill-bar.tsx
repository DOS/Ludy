// SPDX-License-Identifier: AGPL-3.0-only
// Compact CRM & org profile quick-autofill bar for ContractDrafterDialog (Slice 55, #8071):
// 1-click Party A fill from orpc.org.get, searchable CRM company/MST picker for instant Party B autofill
// (company name, MST, address, linked legal representative with multi-rep selector), Vietnamese MST badge,
// and graceful CRM-off / SSR fallback.
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { orpc } from '../../lib/api.ts';
import {
  filterCrmAutofillContacts,
  isValidVietnameseTaxCode,
  resolvePartyAFromOrgProfile,
  resolvePartyBFromCrmContact,
  type SignAutofillLinkedRep,
  type SignAutofillPartyFields,
  type SignCrmAutofillContact,
  type SignOrgProfileInput,
  type SignPartyBAutofillResolution,
} from '../../lib/sign-crm-autofill.ts';

export interface CrmPartyAutofillBarProps {
  open: boolean;
  crmEnabled: boolean;
  crmContacts: readonly SignCrmAutofillContact[];
  selectedCrmContactId: string;
  partyBTaxCode: string;
  defaultPartyAName?: string | undefined;
  orgProfile?: SignOrgProfileInput | null | undefined;
  onSelectCrmContactId: (contactId: string) => void;
  onFillPartyA: (fields: SignAutofillPartyFields) => void;
  onFillPartyB: (fields: SignAutofillPartyFields) => void;
}

export function CrmPartyAutofillBar({
  open,
  crmEnabled,
  crmContacts,
  selectedCrmContactId,
  partyBTaxCode,
  defaultPartyAName = '',
  orgProfile: orgProfileProp,
  onSelectCrmContactId,
  onFillPartyA,
  onFillPartyB,
}: CrmPartyAutofillBarProps) {
  const t = useTranslations('sign.drafter.crmAutofill');

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRepId, setSelectedRepId] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const hasOrgGetOrpc = Boolean(
    (orpc as { org?: { get?: { queryOptions?: (args?: unknown) => unknown } } } | undefined)?.org?.get?.queryOptions,
  );
  const orgProfileQuery = useQuery(
    hasOrgGetOrpc && !orgProfileProp
      ? {
          ...orpc.org.get.queryOptions(),
          enabled: open,
          staleTime: 60_000,
        }
      : {
          queryKey: ['sign', 'drafter', 'org-profile', 'noop'],
          queryFn: async () => null as SignOrgProfileInput | null,
          enabled: false,
        },
  );
  const resolvedOrgProfile: SignOrgProfileInput | null =
    orgProfileProp ?? (orgProfileQuery.data as SignOrgProfileInput | null | undefined) ?? null;

  const filteredContacts = useMemo(
    () => filterCrmAutofillContacts(crmContacts, searchQuery),
    [crmContacts, searchQuery],
  );

  const selectedContact = useMemo(
    () => crmContacts.find((c) => c.id === selectedCrmContactId) ?? null,
    [crmContacts, selectedCrmContactId],
  );

  const activeResolution: SignPartyBAutofillResolution | null = useMemo(
    () =>
      selectedContact
        ? resolvePartyBFromCrmContact(selectedContact, crmContacts, selectedRepId || null)
        : null,
    [selectedContact, crmContacts, selectedRepId],
  );

  const linkedReps: readonly SignAutofillLinkedRep[] = activeResolution?.linkedReps ?? [];
  const partyBTaxValidity = isValidVietnameseTaxCode(partyBTaxCode);

  const handleFillPartyAFromOrg = () => {
    const profile: SignOrgProfileInput = resolvedOrgProfile ?? { name: defaultPartyAName };
    const fields = resolvePartyAFromOrgProfile(profile);
    if (!fields.name && defaultPartyAName.trim()) {
      const fallbackFields = resolvePartyAFromOrgProfile({ ...profile, name: defaultPartyAName });
      onFillPartyA(fallbackFields);
    } else {
      onFillPartyA(fields);
    }
    setStatusNotice(t('partyAFilledNotice'));
  };

  const applyCrmContact = (contactId: string) => {
    onSelectCrmContactId(contactId);
    if (!contactId) {
      setSelectedRepId('');
      return;
    }
    const picked = crmContacts.find((c) => c.id === contactId);
    if (!picked) return;
    const resolution = resolvePartyBFromCrmContact(picked, crmContacts);
    setSelectedRepId(resolution.selectedRepId ?? '');
    onFillPartyB(resolution);
    setStatusNotice(t('partyBFilledNotice', { name: resolution.name || picked.name }));
  };

  const handleSelectLinkedRep = (repId: string) => {
    setSelectedRepId(repId);
    if (!selectedContact) return;
    const resolution = resolvePartyBFromCrmContact(selectedContact, crmContacts, repId || null);
    onFillPartyB(resolution);
  };

  const canFillPartyA = Boolean(resolvedOrgProfile?.name?.trim() || defaultPartyAName.trim());
  const selectOptions = useMemo(() => {
    if (!selectedContact) return filteredContacts;
    if (filteredContacts.some((c) => c.id === selectedContact.id)) return filteredContacts;
    return [selectedContact, ...filteredContacts];
  }, [filteredContacts, selectedContact]);

  return (
    <div
      className="space-y-2.5 rounded-md border bg-muted/30 p-3"
      data-testid="drafter-crm-autofill-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="font-semibold text-foreground">{t('heading')}</p>
          {partyBTaxValidity === true ? (
            <Badge variant="secondary" data-testid="drafter-party-b-mst-valid">
              {t('taxCodeValidBadge')}
            </Badge>
          ) : null}
          {partyBTaxValidity === false ? (
            <Badge variant="destructive" data-testid="drafter-party-b-mst-invalid">
              {t('taxCodeInvalidBadge')}
            </Badge>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          disabled={!canFillPartyA}
          onClick={handleFillPartyAFromOrg}
          data-testid="drafter-fill-party-a-org-btn"
        >
          {t('partyAOrgButton')}
        </Button>
      </div>

      {crmEnabled && crmContacts.length > 0 ? (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="drafter-crm-autofill-search">{t('partyBSearchLabel')}</Label>
              <Input
                id="drafter-crm-autofill-search"
                type="search"
                value={searchQuery}
                placeholder={t('partyBSearchPlaceholder')}
                className="max-md:min-h-11"
                onChange={(e) => setSearchQuery(e.target.value)}
                data-testid="drafter-crm-autofill-search"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="drafter-crm-autofill-select">{t('partyBSelectLabel')}</Label>
              <NativeSelect
                id="drafter-crm-autofill-select"
                value={selectedCrmContactId}
                className="max-md:min-h-11 w-full"
                onChange={(e) => applyCrmContact(e.target.value)}
                data-testid="drafter-crm-autofill-select"
              >
                <NativeSelectOption value="">{t('partyBSelectPlaceholder')}</NativeSelectOption>
                {selectOptions.map((contact) => (
                  <NativeSelectOption key={contact.id} value={contact.id}>
                    {contact.taxCode ? `${contact.name} (${contact.taxCode})` : contact.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {searchQuery.trim() ? (
            filteredContacts.length > 0 ? (
              <div className="flex flex-wrap gap-1.5" data-testid="drafter-crm-autofill-quick-picks">
                {filteredContacts.slice(0, 4).map((contact) => (
                  <Button
                    key={contact.id}
                    type="button"
                    size="sm"
                    variant={contact.id === selectedCrmContactId ? 'secondary' : 'outline'}
                    className="max-md:min-h-11 h-auto py-1 text-left"
                    onClick={() => applyCrmContact(contact.id)}
                    data-testid={`drafter-crm-quick-pick-${contact.id}`}
                  >
                    {contact.taxCode ? `${contact.name} (${contact.taxCode})` : contact.name}
                  </Button>
                ))}
              </div>
            ) : (
              <p className="text-muted-foreground" data-testid="drafter-crm-autofill-empty">
                {t('partyBNoMatches')}
              </p>
            )
          ) : null}

          {linkedReps.length > 1 ? (
            <div className="space-y-1 sm:max-w-sm">
              <Label htmlFor="drafter-crm-rep-select">{t('partyBRepLabel')}</Label>
              <NativeSelect
                id="drafter-crm-rep-select"
                value={activeResolution?.selectedRepId ?? ''}
                className="max-md:min-h-11 w-full"
                onChange={(e) => handleSelectLinkedRep(e.target.value)}
                data-testid="drafter-crm-rep-select"
              >
                {linkedReps.map((rep) => (
                  <NativeSelectOption key={rep.id} value={rep.id}>
                    {rep.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-muted-foreground" data-testid="drafter-crm-disabled-hint">
          {t('crmDisabledHint')}
        </p>
      )}

      {statusNotice ? (
        <p
          role="status"
          aria-live="polite"
          className="rounded bg-card px-2.5 py-1.5 text-muted-foreground"
          data-testid="drafter-crm-autofill-notice"
        >
          {statusNotice}
        </p>
      ) : null}
    </div>
  );
}
