// SPDX-License-Identifier: AGPL-3.0-only
// Contact profile suggestions (#6494 Phase 1a, #6496 Phase 1c of #6362):
// - Tier-1 deterministic suggestions (email, phone, website, and taxCode for organizations)
// - Optional on-demand Tier-2 Dy signature extraction (jobTitle, website, phone, companyHint)
//   triggered strictly by clicking "Ask Dy to read signature" and applied via 1-click kernel.party.update.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  ContactProfileExtractOutput,
  ContactProfileSuggestionItem,
  ContactProfileSuggestions as ContactProfileSuggestionsData,
  ProfileSuggestionField,
} from '@ludy/kernel-contract';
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

function isFieldMissing(
  party: ContactProfileSuggestionsData['currentParty'],
  field: ProfileSuggestionField,
): boolean {
  if (field === 'email') return isEmpty(party.email);
  if (field === 'phone') return isEmpty(party.phone);
  if (field === 'taxCode') return party.kind === 'organization' && isEmpty(party.taxCode);
  if (field === 'jobTitle') return isEmpty(party.jobTitle);
  return isEmpty(party.website);
}

export function buildProfileSuggestionPartyPatch(
  currentParty: ContactProfileSuggestionsData['currentParty'],
  accepted: readonly ContactProfileSuggestionItem[],
) {
  const nextValues: Partial<Record<ProfileSuggestionField, string>> = {};
  for (const item of accepted) {
    if (item.field === 'email' && isEmpty(currentParty.email)) nextValues.email = item.value;
    if (item.field === 'phone' && isEmpty(currentParty.phone)) nextValues.phone = item.value;
    if (item.field === 'taxCode' && currentParty.kind === 'organization' && isEmpty(currentParty.taxCode)) {
      nextValues.taxCode = item.value;
    }
    if (item.field === 'jobTitle' && isEmpty(currentParty.jobTitle)) nextValues.jobTitle = item.value;
    if (item.field === 'website' && isEmpty(currentParty.website)) nextValues.website = item.value;
  }
  return {
    partyId: currentParty.id,
    version: currentParty.version,
    name: currentParty.name,
    address: currentParty.address,
    email: isEmpty(currentParty.email) ? (nextValues.email ?? null) : currentParty.email,
    phone: isEmpty(currentParty.phone) ? (nextValues.phone ?? null) : currentParty.phone,
    taxCode: isEmpty(currentParty.taxCode) ? (nextValues.taxCode ?? null) : currentParty.taxCode,
    jobTitle: isEmpty(currentParty.jobTitle) ? (nextValues.jobTitle ?? null) : currentParty.jobTitle,
    website: isEmpty(currentParty.website) ? (nextValues.website ?? null) : currentParty.website,
  };
}

export function ContactProfileSuggestions({
  partyId,
  conversationId,
  hasCompany = false,
  canEdit,
  paused = false,
}: {
  partyId: string;
  conversationId?: string | undefined;
  hasCompany?: boolean | undefined;
  canEdit: boolean;
  paused?: boolean;
}) {
  const t = useTranslations('contacts.profileSuggestions');
  const headingId = useId();
  const [prevPartyId, setPrevPartyId] = useState(partyId);
  const [dismissedKeys, setDismissedKeys] = useState<string[]>(() => dismissedProfileSuggestions());
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [dyResult, setDyResult] = useState<ContactProfileExtractOutput | null>(null);
  const [dyError, setDyError] = useState<string | null>(null);

  if (prevPartyId !== partyId) {
    setPrevPartyId(partyId);
    setStatusMessage(null);
    setPendingKey(null);
    setDyResult(null);
    setDyError(null);
  }

  const suggestions = useQuery({
    ...orpc.crm.contacts.profileSuggestions.queryOptions({
      input: conversationId ? { partyId, conversationId } : { partyId },
    }),
    enabled: canEdit && !paused,
    staleTime: SUGGESTIONS_STALE_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: !paused,
  });

  const askDy = useMutation({
    mutationFn: () =>
      orpc.crm.contacts.profileExtract.call(conversationId ? { partyId, conversationId } : { partyId }),
    onMutate: () => {
      setDyError(null);
      setStatusMessage(null);
    },
    onSuccess: (res) => {
      setDyResult(res);
    },
    onError: (err) => {
      setDyError(errorMessage(err));
    },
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

  const currentDyResult = dyResult?.partyId === partyId ? dyResult : null;
  const activeParty =
    currentDyResult && currentDyResult.currentParty.version > data.currentParty.version
      ? currentDyResult.currentParty
      : data.currentParty;
  const partyHasCompany = hasCompany || activeParty.hasCompany === true;

  const visibleFields: ContactProfileSuggestionItem[] = [];
  const seenFields = new Set<ProfileSuggestionField>();
  for (const item of data.fields) {
    if (!isFieldMissing(activeParty, item.field)) continue;
    if (dismissedKeys.includes(profileSuggestionDismissKey(partyId, item.field, item.value))) continue;
    seenFields.add(item.field);
    visibleFields.push(item);
  }
  for (const item of currentDyResult?.fields ?? []) {
    if (seenFields.has(item.field)) continue;
    if (!isFieldMissing(activeParty, item.field)) continue;
    if (dismissedKeys.includes(profileSuggestionDismissKey(partyId, item.field, item.value))) continue;
    seenFields.add(item.field);
    visibleFields.push(item);
  }

  const hasMissingDyFields =
    isEmpty(activeParty.jobTitle) ||
    isEmpty(activeParty.website) ||
    isEmpty(activeParty.phone) ||
    (activeParty.kind === 'person' && !partyHasCompany);

  const companyHint = activeParty.kind === 'person' && !partyHasCompany ? (currentDyResult?.companyHint ?? null) : null;
  const dyNotice =
    currentDyResult === null
      ? null
      : currentDyResult.ai !== 'ok'
        ? t(`dyStates.${currentDyResult.ai}`)
        : currentDyResult.fields.length === 0 && !companyHint
          ? t('dyEmpty')
          : null;

  if (visibleFields.length === 0 && !hasMissingDyFields && !dyNotice && !dyError && !companyHint) {
    return null;
  }

  const touchClass = `${TOUCH_BUTTON} ${PHONE_TARGET}`;
  const isApplyBusy = apply.isPending || suggestions.isFetching;

  const handleApply = (items: readonly ContactProfileSuggestionItem[], key: string) => {
    if (isApplyBusy) return;
    setPendingKey(key);
    setStatusMessage(null);
    apply.mutate(buildProfileSuggestionPartyPatch(activeParty, items));
  };

  const handleDismiss = (item: ContactProfileSuggestionItem) => {
    const key = profileSuggestionDismissKey(partyId, item.field, item.value);
    dismissProfileSuggestion(partyId, item.field, item.value);
    setDismissedKeys((prev) => [...new Set([...prev, key])]);
    setStatusMessage(t('dismissed', { field: t(`fields.${item.field}`) }));
  };

  const askDyButton = hasMissingDyFields ? (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={touchClass}
      disabled={askDy.isPending || isApplyBusy}
      loading={askDy.isPending}
      data-testid="profile-suggestions-ask-dy"
      onClick={() => askDy.mutate()}
    >
      {askDy.isPending ? t('askingDy') : t('askDy')}
    </Button>
  ) : null;

  if (visibleFields.length === 0) {
    return (
      <section className="space-y-2" data-testid="contact-profile-suggestions">
        <div className="flex flex-wrap items-center gap-2">{askDyButton}</div>
        {companyHint ? (
          <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-foreground" data-testid="profile-suggestions-company-hint">
            {t('companyHint', { name: companyHint })}
          </p>
        ) : null}
        {dyNotice ? (
          <p className="text-xs text-muted-foreground" role="status" data-testid="profile-suggestions-dy-notice">
            {dyNotice}
          </p>
        ) : null}
        {dyError ? (
          <div data-testid="profile-suggestions-dy-error">
            <ErrorText>{dyError}</ErrorText>
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={isApplyBusy || undefined}
      className="space-y-1.5"
      data-testid="contact-profile-suggestions"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 id={headingId} className="text-sm font-semibold text-foreground">
            {t('title')}
          </h3>
          <Badge variant="secondary" className="tabular-nums">
            {visibleFields.length}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {askDyButton}
          {visibleFields.length >= 2 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={touchClass}
              disabled={isApplyBusy}
              loading={apply.isPending && pendingKey === 'all'}
              aria-label={t('applyAllAria')}
              data-testid="profile-suggestions-apply-all"
              onClick={() => handleApply(visibleFields, 'all')}
            >
              {t('applyAll')}
            </Button>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      <p className="sr-only" aria-live="polite" data-testid="profile-suggestions-status">
        {statusMessage ?? ''}
      </p>
      <ul className="divide-y divide-border rounded-md border border-border bg-card">
        {visibleFields.map((item) => {
          const fieldLabel = t(`fields.${item.field}`);
          const itemKey = `${item.field}:${item.value}`;
          return (
            <li
              key={itemKey}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-2.5 py-1.5"
              data-testid={`profile-suggestion-${item.field}`}
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className={`size-2 shrink-0 rounded-full ${item.sourceKind === 'dy_signature' ? 'bg-proposal' : 'bg-muted-foreground/50'}`} aria-hidden="true" />
                <span className="shrink-0 text-xs font-medium text-muted-foreground">{fieldLabel}</span>
                <span className="break-all text-sm font-medium text-foreground">{item.value}</span>
                <Badge variant={item.sourceKind === 'dy_signature' ? 'secondary' : 'outline'} className="shrink-0">
                  {t(`source.${item.sourceKind}`)}
                </Badge>
                {item.excerpt && (
                  <span className="max-w-48 truncate text-xs text-muted-foreground" title={item.excerpt}>
                    {item.excerpt}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={touchClass}
                  disabled={isApplyBusy}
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
                  disabled={isApplyBusy}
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
      {companyHint ? (
        <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-foreground" data-testid="profile-suggestions-company-hint">
          {t('companyHint', { name: companyHint })}
        </p>
      ) : null}
      {dyNotice ? (
        <p className="text-xs text-muted-foreground" role="status" data-testid="profile-suggestions-dy-notice">
          {dyNotice}
        </p>
      ) : null}
      {dyError ? (
        <div data-testid="profile-suggestions-dy-error">
          <ErrorText>{dyError}</ErrorText>
        </div>
      ) : null}
      {apply.error ? (
        <div data-testid="profile-suggestions-error">
          <ErrorText>{errorMessage(apply.error)}</ErrorText>
        </div>
      ) : null}
    </section>
  );
}
