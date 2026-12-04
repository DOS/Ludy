// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic first-party contact profile suggestions (#6494, Phase 1a of #6362):
// surfaces missing email, phone, and (for companies) taxCode found in verified senders,
// confirmed bookings, or inbound messages, applied via 1-click kernel.party.update.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ContactProfileSuggestionItem, ContactProfileSuggestions as ContactProfileSuggestionsData } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { refreshParties } from './party-edit.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { dismissProfileSuggestion, dismissedProfileSuggestions, profileSuggestionDismissKey } from '../lib/profile-suggestions-dismissed.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const SUGGESTIONS_STALE_MS = 5 * 60_000;

function isEmpty(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

export function buildProfileSuggestionPartyPatch(
  currentParty: ContactProfileSuggestionsData['currentParty'],
  accepted: readonly ContactProfileSuggestionItem[],
) {
  const nextValues: Partial<Record<'email' | 'phone' | 'taxCode', string>> = {};
  for (const item of accepted) {
    if (item.field === 'email' && isEmpty(currentParty.email)) nextValues.email = item.value;
    if (item.field === 'phone' && isEmpty(currentParty.phone)) nextValues.phone = item.value;
    if (item.field === 'taxCode' && currentParty.kind === 'organization' && isEmpty(currentParty.taxCode)) {
      nextValues.taxCode = item.value;
    }
  }
  return {
    partyId: currentParty.id,
    version: currentParty.version,
    name: currentParty.name,
    address: currentParty.address,
    email: isEmpty(currentParty.email) ? (nextValues.email ?? null) : currentParty.email,
    phone: isEmpty(currentParty.phone) ? (nextValues.phone ?? null) : currentParty.phone,
    taxCode: isEmpty(currentParty.taxCode) ? (nextValues.taxCode ?? null) : currentParty.taxCode,
  };
}

export function ContactProfileSuggestions({
  partyId,
  conversationId,
  canEdit,
}: {
  partyId: string;
  conversationId?: string;
  canEdit: boolean;
}) {
  const t = useTranslations('contacts.profileSuggestions');
  const headingId = useId();
  const [dismissedKeys, setDismissedKeys] = useState<string[]>(() => dismissedProfileSuggestions());
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  const suggestions = useQuery({
    ...orpc.crm.contacts.profileSuggestions.queryOptions({
      input: conversationId ? { partyId, conversationId } : { partyId },
    }),
    enabled: canEdit,
    staleTime: SUGGESTIONS_STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const apply = useMutation(
    orpc.parties.update.mutationOptions({
      onSuccess: () => {
        setPendingKey(null);
        setStatusMessage(t('applied'));
        refreshParties();
        void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.profileSuggestions.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
      },
      onError: (err) => {
        setPendingKey(null);
        setStatusMessage(errorMessage(err));
        refreshParties();
        void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.profileSuggestions.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
      },
    }),
  );

  if (!canEdit) return null;

  const data = suggestions.data;
  if (!data) return null;

  const visibleFields = data.fields.filter(
    (item) => !dismissedKeys.includes(profileSuggestionDismissKey(partyId, item.field, item.value)),
  );
  if (visibleFields.length === 0) return null;

  const touchClass = `${TOUCH_BUTTON} ${PHONE_TARGET}`;

  const handleApply = (items: readonly ContactProfileSuggestionItem[], key: string) => {
    setPendingKey(key);
    setStatusMessage(null);
    apply.mutate(buildProfileSuggestionPartyPatch(data.currentParty, items));
  };

  const handleDismiss = (item: ContactProfileSuggestionItem) => {
    const key = profileSuggestionDismissKey(partyId, item.field, item.value);
    dismissProfileSuggestion(partyId, item.field, item.value);
    setDismissedKeys((prev) => [...new Set([...prev, key])]);
    setStatusMessage(t('dismissed', { field: t(`fields.${item.field}`) }));
  };

  return (
    <section
      aria-labelledby={headingId}
      className="space-y-2 rounded-lg border border-border bg-card p-3"
      data-testid="contact-profile-suggestions"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold text-foreground">
          {t('title')}
        </h3>
        {visibleFields.length >= 2 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={touchClass}
            disabled={apply.isPending}
            loading={apply.isPending && pendingKey === 'all'}
            aria-label={t('applyAllAria')}
            data-testid="profile-suggestions-apply-all"
            onClick={() => handleApply(visibleFields, 'all')}
          >
            {t('applyAll')}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      <p className="sr-only" aria-live="polite" data-testid="profile-suggestions-status">
        {statusMessage ?? ''}
      </p>
      <ul className="divide-y divide-border rounded-md border border-border">
        {visibleFields.map((item) => {
          const fieldLabel = t(`fields.${item.field}`);
          const itemKey = `${item.field}:${item.value}`;
          return (
            <li key={itemKey} className="space-y-1.5 px-2.5 py-2" data-testid={`profile-suggestion-${item.field}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">{fieldLabel}</span>
                <Badge variant="outline">{t(`source.${item.sourceKind}`)}</Badge>
              </div>
              <p className="break-all text-sm font-medium text-foreground">{item.value}</p>
              {item.excerpt && <p className="break-words text-xs text-muted-foreground">{item.excerpt}</p>}
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={touchClass}
                  disabled={apply.isPending}
                  loading={apply.isPending && pendingKey === itemKey}
                  aria-label={t('applyAria', { field: fieldLabel, value: item.value })}
                  data-testid={`profile-suggestion-apply-${item.field}`}
                  onClick={() => handleApply([item], itemKey)}
                >
                  {t('apply')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={touchClass}
                  disabled={apply.isPending}
                  aria-label={t('dismissAria', { field: fieldLabel, value: item.value })}
                  data-testid={`profile-suggestion-dismiss-${item.field}`}
                  onClick={() => handleDismiss(item)}
                >
                  {t('dismiss')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {apply.error ? (
        <div data-testid="profile-suggestions-error">
          <ErrorText>{errorMessage(apply.error)}</ErrorText>
        </div>
      ) : null}
    </section>
  );
}
