// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_AUDIENCE_KINDS,
  EMAIL_BEHAVIOUR_DEFAULT_DAYS,
  EMAIL_BEHAVIOUR_MAX_DAYS,
  EMAIL_BEHAVIOUR_MIN_DAYS,
  EMAIL_BEHAVIOUR_PRESETS,
  type EmailAudienceKind,
  type EmailBehaviourPreset,
  type EmailTopic,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const refreshAudiences = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.email.audiences.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.audience.key() });
};

export function EmailAudiencesPanel({ topics }: { topics: readonly EmailTopic[] }) {
  const t = useTranslations('email.audiences');
  const tCommon = useTranslations('common');
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [kind, setKind] = useState<EmailAudienceKind>('list');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [filterTopicId, setFilterTopicId] = useState('');
  const [filterVerifiedOnly, setFilterVerifiedOnly] = useState(false);
  const [filterPartyKind, setFilterPartyKind] = useState<'' | 'person' | 'organization'>('');
  const [filterQuery, setFilterQuery] = useState('');
  const [filterBehaviourPreset, setFilterBehaviourPreset] = useState<'' | EmailBehaviourPreset>('');
  const [filterBehaviourDays, setFilterBehaviourDays] = useState(String(EMAIL_BEHAVIOUR_DEFAULT_DAYS));
  const [previewTopicId, setPreviewTopicId] = useState('');
  const [contactSearch, setContactSearch] = useState('');
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [behaviourDaysError, setBehaviourDaysError] = useState<string | null>(null);

  const selectAudience = (nextId: string | null) => {
    setSelectedId(nextId);
    setSelectedContactIds([]);
  };

  const audiencesQuery = useQuery(orpc.email.audiences.queryOptions({ input: { includeArchived: false } }));
  const detailQuery = useQuery({
    ...orpc.email.audience.queryOptions({
      input: {
        id: selectedId ?? '',
        ...(previewTopicId ? { topicId: previewTopicId } : {}),
        limit: 100,
      },
    }),
    enabled: Boolean(selectedId),
  });
  const contactsQuery = useQuery({
    ...orpc.email.contacts.queryOptions({
      input: {
        ...(contactSearch.trim() ? { query: contactSearch.trim() } : {}),
        limit: 100,
      },
    }),
    enabled: Boolean(selectedId && detailQuery.data?.audience.kind === 'list'),
  });

  const createMutation = useMutation(
    orpc.email.createAudience.mutationOptions({
      onSuccess: () => {
        setName('');
        setDescription('');
        setFilterTopicId('');
        setFilterVerifiedOnly(false);
        setFilterPartyKind('');
        setFilterQuery('');
        setFilterBehaviourPreset('');
        setFilterBehaviourDays(String(EMAIL_BEHAVIOUR_DEFAULT_DAYS));
        setLocalError(null);
        setBehaviourDaysError(null);
        setCreateOpen(false);
        refreshAudiences();
        toast(t('createdToast'));
      },
    }),
  );

  const archiveMutation = useMutation(
    orpc.email.updateAudience.mutationOptions({
      onSuccess: (_res, vars) => {
        if (vars.archived && vars.id === selectedId) selectAudience(null);
        refreshAudiences();
        toast(t('archivedToast'));
      },
    }),
  );

  const addMembersMutation = useMutation(
    orpc.email.addAudienceMembers.mutationOptions({
      onSuccess: () => {
        setSelectedContactIds([]);
        refreshAudiences();
        toast(t('membersUpdatedToast'));
      },
    }),
  );

  const removeMembersMutation = useMutation(
    orpc.email.removeAudienceMembers.mutationOptions({
      onSuccess: () => {
        refreshAudiences();
        toast(t('membersUpdatedToast'));
      },
    }),
  );

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setLocalError(t('nameNeeded'));
      setBehaviourDaysError(null);
      return;
    }
    const parsedDays = Number(filterBehaviourDays);
    if (
      kind === 'segment' &&
      filterBehaviourPreset &&
      (!Number.isInteger(parsedDays) || parsedDays < EMAIL_BEHAVIOUR_MIN_DAYS || parsedDays > EMAIL_BEHAVIOUR_MAX_DAYS)
    ) {
      setLocalError(null);
      setBehaviourDaysError(
        t('behaviourDaysInvalid', {
          min: String(EMAIL_BEHAVIOUR_MIN_DAYS),
          max: String(EMAIL_BEHAVIOUR_MAX_DAYS),
        }),
      );
      return;
    }
    setLocalError(null);
    setBehaviourDaysError(null);
    createMutation.mutate({
      kind,
      name: trimmed,
      description: description.trim() || null,
      ...(kind === 'segment'
        ? {
            filter: {
              ...(filterTopicId ? { topicId: filterTopicId } : {}),
              ...(filterVerifiedOnly ? { verifiedOnly: true } : {}),
              ...(filterPartyKind ? { partyKind: filterPartyKind } : {}),
              ...(filterQuery.trim() ? { query: filterQuery.trim() } : {}),
              ...(filterBehaviourPreset
                ? {
                    behaviour: {
                      preset: filterBehaviourPreset,
                      withinDays: parsedDays,
                    },
                  }
                : {}),
            },
          }
        : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const audiences = audiencesQuery.data?.audiences ?? [];
  const detail = detailQuery.data;
  const currentMemberSet = new Set(detail?.contacts.map((c) => c.contactPointId) ?? []);
  const addableContacts = (contactsQuery.data?.contacts ?? []).filter(
    (c) => c.erasedAt === null && Boolean(c.valueNorm) && !currentMemberSet.has(c.id),
  );

  const togglePickContact = (id: string) => {
    setSelectedContactIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-medium text-foreground">{t('listTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button type="button" className={TOUCH_BUTTON} onClick={() => setCreateOpen(true)}>
          {t('newButton')}
        </Button>
      </div>

      {audiencesQuery.isLoading ? (
        <CardSkeleton />
      ) : audiencesQuery.isError ? (
        <ErrorText>{t('loadError')}</ErrorText>
      ) : audiences.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-2">
          {audiences.map((aud) => (
            <Card
              key={aud.id}
              className="flex flex-wrap items-center justify-between gap-3 p-3"
              data-testid="email-audience-card"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{aud.name}</span>
                  <Badge variant="outline">{t(`kinds.${aud.kind}`)}</Badge>
                  {aud.filter.behaviour && (
                    <Badge variant="outline">
                      {t('behaviourBadge', {
                        preset: t(`behaviourPresets.${aud.filter.behaviour.preset}`),
                        days: String(aud.filter.behaviour.withinDays),
                      })}
                    </Badge>
                  )}
                  <Badge variant="secondary">{t('memberCount', { count: String(aud.memberCount) })}</Badge>
                </div>
                {aud.description && <p className="text-sm text-muted-foreground">{aud.description}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant={selectedId === aud.id ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  onClick={() => selectAudience(aud.id)}
                >
                  {t('inspectButton')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  disabled={archiveMutation.isPending}
                  onClick={() => archiveMutation.mutate({ id: aud.id, archived: true, idempotencyKey: crypto.randomUUID() })}
                >
                  {t('archiveButton')}
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <Sheet
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) {
            setKind('list');
            setName('');
            setDescription('');
            setFilterTopicId('');
            setFilterVerifiedOnly(false);
            setFilterPartyKind('');
            setFilterQuery('');
            setFilterBehaviourPreset('');
            setFilterBehaviourDays(String(EMAIL_BEHAVIOUR_DEFAULT_DAYS));
            setLocalError(null);
            setBehaviourDaysError(null);
            createMutation.reset();
          }
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="email-audience-create-sheet">
          <SheetHeader>
            <SheetTitle>{t('createTitle')}</SheetTitle>
            <SheetDescription>{t('subtitle')}</SheetDescription>
          </SheetHeader>
          <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleCreate} noValidate>
            <SheetBody className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('kindLabel')} id="email-audience-kind">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={kind}
                      onChange={(e) => setKind(e.target.value as EmailAudienceKind)}
                    >
                      {EMAIL_AUDIENCE_KINDS.map((k) => (
                        <NativeSelectOption key={k} value={k}>
                          {t(`kinds.${k}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                <Field label={t('nameLabel')} id="email-audience-name" error={localError ?? undefined}>
                  {(control) => (
                    <Input
                      {...control}
                      className="min-h-11"
                      value={name}
                      placeholder={t('namePlaceholder')}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </Field>
              </div>

              <Field label={t('descriptionLabel')} id="email-audience-desc">
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    value={description}
                    placeholder={t('descriptionPlaceholder')}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                )}
              </Field>

              {kind === 'segment' && (
                <div className="space-y-3 rounded-md border border-border p-3">
                  <p className="text-sm font-medium text-foreground">{t('segmentRulesTitle')}</p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('filterTopic')} id="email-segment-topic">
                      {(control) => (
                        <NativeSelect
                          {...control}
                          className="min-h-11 w-full"
                          value={filterTopicId}
                          onChange={(e) => setFilterTopicId(e.target.value)}
                        >
                          <NativeSelectOption value="">{t('anyTopic')}</NativeSelectOption>
                          {topics
                            .filter((tp) => !tp.archivedAt)
                            .map((tp) => (
                              <NativeSelectOption key={tp.id} value={tp.id}>
                                {tp.name}
                              </NativeSelectOption>
                            ))}
                        </NativeSelect>
                      )}
                    </Field>
                    <Field label={t('filterPartyKind')} id="email-segment-party-kind">
                      {(control) => (
                        <NativeSelect
                          {...control}
                          className="min-h-11 w-full"
                          value={filterPartyKind}
                          onChange={(e) => setFilterPartyKind(e.target.value as '' | 'person' | 'organization')}
                        >
                          <NativeSelectOption value="">{t('anyPartyKind')}</NativeSelectOption>
                          <NativeSelectOption value="person">{t('partyKinds.person')}</NativeSelectOption>
                          <NativeSelectOption value="organization">{t('partyKinds.organization')}</NativeSelectOption>
                        </NativeSelect>
                      )}
                    </Field>
                  </div>
                  <Field label={t('filterQuery')} id="email-segment-query">
                    {(control) => (
                      <Input
                        {...control}
                        className="min-h-11"
                        value={filterQuery}
                        placeholder={t('filterQueryPlaceholder')}
                        onChange={(e) => setFilterQuery(e.target.value)}
                      />
                    )}
                  </Field>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('filterBehaviourPreset')} id="email-segment-behaviour-preset">
                      {(control) => (
                        <NativeSelect
                          {...control}
                          className="min-h-11 w-full"
                          value={filterBehaviourPreset}
                          onChange={(e) => setFilterBehaviourPreset(e.target.value as '' | EmailBehaviourPreset)}
                        >
                          <NativeSelectOption value="">{t('anyBehaviourPreset')}</NativeSelectOption>
                          {EMAIL_BEHAVIOUR_PRESETS.map((preset) => (
                            <NativeSelectOption key={preset} value={preset}>
                              {t(`behaviourPresets.${preset}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                    </Field>
                    {filterBehaviourPreset && (
                      <Field label={t('filterBehaviourDays')} id="email-segment-behaviour-days" error={behaviourDaysError ?? undefined}>
                        {(control) => (
                          <Input
                            {...control}
                            type="number"
                            inputMode="numeric"
                            min={EMAIL_BEHAVIOUR_MIN_DAYS}
                            max={EMAIL_BEHAVIOUR_MAX_DAYS}
                            className="min-h-11"
                            value={filterBehaviourDays}
                            onChange={(e) => {
                              setFilterBehaviourDays(e.target.value);
                              setBehaviourDaysError(null);
                            }}
                          />
                        )}
                      </Field>
                    )}
                  </div>
                  <label className="flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                    <input
                      type="checkbox"
                      checked={filterVerifiedOnly}
                      onChange={(e) => setFilterVerifiedOnly(e.target.checked)}
                    />
                    <span>{t('filterVerifiedOnly')}</span>
                  </label>
                </div>
              )}

              {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}
            </SheetBody>
            <SheetFooter>
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setCreateOpen(false)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" className={TOUCH_BUTTON} disabled={createMutation.isPending}>
                {t('createButton')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      <Sheet open={selectedId !== null} onOpenChange={(nextOpen) => { if (!nextOpen) selectAudience(null); }}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-xl" data-testid="email-audience-detail">
          {detailQuery.isLoading ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('listTitle')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <CardSkeleton />
              </SheetBody>
            </>
          ) : detailQuery.isError ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('listTitle')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <ErrorText>{t('loadError')}</ErrorText>
              </SheetBody>
            </>
          ) : detail ? (
            <>
              <SheetHeader>
                <SheetTitle>{detail.audience.name}</SheetTitle>
                <SheetDescription>{t('eligibleSummary', { count: String(detail.eligibleCount) })}</SheetDescription>
              </SheetHeader>
              <SheetBody className="space-y-4">
                <Field label={t('narrowByTopic')} id="email-audience-preview-topic">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={previewTopicId}
                      onChange={(e) => setPreviewTopicId(e.target.value)}
                    >
                      <NativeSelectOption value="">{t('anyTopic')}</NativeSelectOption>
                      {topics
                        .filter((tp) => !tp.archivedAt)
                        .map((tp) => (
                          <NativeSelectOption key={tp.id} value={tp.id}>
                            {tp.name}
                          </NativeSelectOption>
                        ))}
                    </NativeSelect>
                  )}
                </Field>

                {detail.audience.kind === 'list' && (
                  <div className="space-y-3 rounded-md border border-border p-3">
                    <p className="text-sm font-medium text-foreground">{t('addMembersTitle')}</p>
                    <Field label={t('searchContactsLabel')} id="email-audience-contact-search">
                      {(control) => (
                        <Input
                          {...control}
                          type="search"
                          className="min-h-11"
                          value={contactSearch}
                          placeholder={t('searchContactsPlaceholder')}
                          onChange={(e) => setContactSearch(e.target.value)}
                        />
                      )}
                    </Field>
                    {contactsQuery.isLoading ? (
                      <p className="text-sm text-muted-foreground">{t('loadingContacts')}</p>
                    ) : addableContacts.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t('noMoreContacts')}</p>
                    ) : (
                      <>
                        <div className="max-h-48 space-y-1 overflow-y-auto">
                          {addableContacts.map((c) => (
                            <label key={c.id} className="flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                              <input
                                type="checkbox"
                                checked={selectedContactIds.includes(c.id)}
                                onChange={() => togglePickContact(c.id)}
                              />
                              <span>
                                {c.partyName} ({c.valueNorm})
                              </span>
                            </label>
                          ))}
                        </div>
                        <Button
                          type="button"
                          className={TOUCH_BUTTON}
                          disabled={selectedContactIds.length === 0 || addMembersMutation.isPending}
                          onClick={() =>
                            addMembersMutation.mutate({
                              audienceId: detail.audience.id,
                              contactPointIds: selectedContactIds,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        >
                          {t('addSelectedButton')}
                        </Button>
                      </>
                    )}
                  </div>
                )}

                {detail.contacts.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('emptyMembers')}</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <caption className="sr-only">{detail.audience.name}</caption>
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th scope="col" className="py-2 pe-3 font-medium">{t('colName')}</th>
                          <th scope="col" className="py-2 pe-3 font-medium">{t('colEmail')}</th>
                          <th scope="col" className="py-2 pe-3 font-medium">{t('colTopicStatus')}</th>
                          {detail.audience.kind === 'list' && (
                            <th scope="col" className="py-2 font-medium">{t('colActions')}</th>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {detail.contacts.map((c) => (
                          <tr key={c.contactPointId} className="border-t border-border">
                            <td className="py-2 pe-3 text-foreground">{c.partyName}</td>
                            <td className="py-2 pe-3 font-mono text-xs text-foreground">{c.email ?? '-'}</td>
                            <td className="py-2 pe-3">
                              <div className="flex flex-wrap gap-1">
                                {c.subscribedToTopic === true && <Badge variant="secondary">{t('subscribedBadge')}</Badge>}
                                {c.subscribedToTopic === false && <Badge variant="outline">{t('notSubscribedBadge')}</Badge>}
                                {c.suppressed && <Badge variant="destructive">{t('suppressedBadge')}</Badge>}
                              </div>
                            </td>
                            {detail.audience.kind === 'list' && (
                              <td className="py-2">
                                <Button
                                  type="button"
                                  variant="outline"
                                  className={TOUCH_BUTTON}
                                  disabled={removeMembersMutation.isPending}
                                  onClick={() =>
                                    removeMembersMutation.mutate({
                                      audienceId: detail.audience.id,
                                      contactPointIds: [c.contactPointId],
                                      idempotencyKey: crypto.randomUUID(),
                                    })
                                  }
                                >
                                  {t('removeMemberButton')}
                                </Button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </SheetBody>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
