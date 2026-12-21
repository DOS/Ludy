// SPDX-License-Identifier: AGPL-3.0-only
// Contact Lifecycle Stage & Target Account badges + quick editor (#9551 Slice 2).
// Stored in ludy_crm.party_profile; works 100% with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PARTY_LIFECYCLE_STAGES,
  PARTY_PROFILE_NOTES_MAX,
  TARGET_ACCOUNT_TIERS,
  type PartyLifecycleStage,
  type PartyProfile,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

const STAGE_VARIANT: Readonly<Record<PartyLifecycleStage, 'brand' | 'secondary' | 'warning' | 'success' | 'outline'>> = {
  target: 'brand',
  lead: 'secondary',
  prospect: 'warning',
  customer: 'success',
  churned: 'outline',
};

const TIER_VARIANT: Readonly<Record<TargetAccountTier, 'brand' | 'secondary' | 'outline'>> = {
  a: 'brand',
  b: 'secondary',
  c: 'outline',
};

export function ContactLifecycleBadges({ profile }: { profile?: PartyProfile | null | undefined }) {
  const t = useTranslations('contacts.lifecycle');
  if (!profile) return null;
  const tags = profile.tags ?? [];
  const visibleTags = tags.slice(0, 3);
  const hiddenTagCount = tags.length - visibleTags.length;
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid="contact-lifecycle-badges">
      <Badge variant={STAGE_VARIANT[profile.lifecycleStage]} data-testid="contact-lifecycle-stage-badge">
        {t(`stage.${profile.lifecycleStage}`)}
      </Badge>
      {profile.targetTier !== null && (
        <Badge variant={TIER_VARIANT[profile.targetTier]} data-testid="contact-target-tier-badge">
          {t(`tier.${profile.targetTier}`)}
        </Badge>
      )}
      {profile.archivedAt && (
        <Badge variant="outline" data-testid="contact-archived-badge">
          {t('archivedBadge')}
        </Badge>
      )}
      {visibleTags.map((tag) => (
        <Badge key={tag} variant="secondary" data-testid="contact-tag-badge">
          {tag}
        </Badge>
      ))}
      {hiddenTagCount > 0 && (
        <Badge variant="outline" data-testid="contact-tag-overflow-badge">
          +{hiddenTagCount}
        </Badge>
      )}
    </span>
  );
}

export function ContactLifecycleEditor({
  partyId,
  initialProfile,
  canEdit,
}: {
  partyId: string;
  initialProfile?: PartyProfile | null | undefined;
  canEdit: boolean;
}) {
  const t = useTranslations('contacts.lifecycle');
  const [editing, setEditing] = useState(false);
  const [stage, setStage] = useState<PartyLifecycleStage>(initialProfile?.lifecycleStage ?? 'lead');
  const [tier, setTier] = useState<'' | TargetAccountTier>(initialProfile?.targetTier ?? '');
  const [ownerUserId, setOwnerUserId] = useState<string>(initialProfile?.targetOwnerUserId ?? '');
  const [notes, setNotes] = useState<string>(initialProfile?.targetNotes ?? '');

  const org = useQuery(orpc.org.get.queryOptions());
  const memberList = org.data?.members ?? [];

  const save = useMutation({
    mutationFn: () =>
      client.crm.contacts.setProfile({
        partyId,
        lifecycleStage: stage,
        targetTier: tier === '' ? null : tier,
        targetOwnerUserId: ownerUserId === '' ? null : ownerUserId,
        targetNotes: notes.trim() === '' ? null : notes.trim(),
      }),
    onSuccess: () => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.getProfile.key() });
    },
  });

  const openEditor = () => {
    setStage(initialProfile?.lifecycleStage ?? 'lead');
    setTier(initialProfile?.targetTier ?? '');
    setOwnerUserId(initialProfile?.targetOwnerUserId ?? '');
    setNotes(initialProfile?.targetNotes ?? '');
    setEditing(true);
  };

  const ownerMember = initialProfile?.targetOwnerUserId
    ? memberList.find((m) => m.userId === initialProfile.targetOwnerUserId)
    : undefined;
  const ownerName = initialProfile?.targetOwnerUserId
    ? (ownerMember?.displayName || ownerMember?.email || initialProfile.targetOwnerUserId.slice(0, 8))
    : null;

  return (
    <Card className="block space-y-3 p-3" data-testid="contact-lifecycle-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-foreground">{t('title')}</p>
          {initialProfile ? (
            <ContactLifecycleBadges profile={initialProfile} />
          ) : (
            <Badge variant="secondary" data-testid="contact-lifecycle-default-badge">
              {t('stage.lead')}
            </Badge>
          )}
        </div>
        {canEdit && !editing && (
          <Button type="button" variant="outline" size="sm" className={PHONE_TARGET} onClick={openEditor} data-testid="contact-lifecycle-edit">
            {t('edit')}
          </Button>
        )}
      </div>

      {!editing ? (
        <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
          {ownerName && (
            <div className="flex gap-2">
              <dt className="text-subtle-foreground">{t('owner')}</dt>
              <dd className="text-foreground">{ownerName}</dd>
            </div>
          )}
          {initialProfile?.targetNotes && (
            <div className="flex gap-2 sm:col-span-2">
              <dt className="text-subtle-foreground">{t('notes')}</dt>
              <dd className="whitespace-pre-wrap text-foreground">{initialProfile.targetNotes}</dd>
            </div>
          )}
        </dl>
      ) : (
        <div className="space-y-3" data-testid="contact-lifecycle-form">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`lifecycle-stage-${partyId}`} className="text-xs text-subtle-foreground">
                {t('stageLabel')}
              </Label>
              <NativeSelect
                id={`lifecycle-stage-${partyId}`}
                size="sm"
                className={PHONE_TARGET}
                value={stage}
                onChange={(e) => setStage(e.target.value as PartyLifecycleStage)}
                data-testid="contact-lifecycle-stage-select"
              >
                {PARTY_LIFECYCLE_STAGES.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {t(`stage.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`target-tier-${partyId}`} className="text-xs text-subtle-foreground">
                {t('tierLabel')}
              </Label>
              <NativeSelect
                id={`target-tier-${partyId}`}
                size="sm"
                className={PHONE_TARGET}
                value={tier}
                onChange={(e) => setTier(e.target.value as '' | TargetAccountTier)}
                data-testid="contact-target-tier-select"
              >
                <NativeSelectOption value="">{t('tierNone')}</NativeSelectOption>
                {TARGET_ACCOUNT_TIERS.map((tr) => (
                  <NativeSelectOption key={tr} value={tr}>
                    {t(`tier.${tr}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`target-owner-${partyId}`} className="text-xs text-subtle-foreground">
              {t('owner')}
            </Label>
            <NativeSelect
              id={`target-owner-${partyId}`}
              size="sm"
              className={PHONE_TARGET}
              value={ownerUserId}
              onChange={(e) => setOwnerUserId(e.target.value)}
              data-testid="contact-target-owner-select"
            >
              <NativeSelectOption value="">{t('ownerNone')}</NativeSelectOption>
              {memberList.map((m) => (
                <NativeSelectOption key={m.userId} value={m.userId}>
                  {m.displayName || m.email}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`target-notes-${partyId}`} className="text-xs text-subtle-foreground">
              {t('notes')}
            </Label>
            <Textarea
              id={`target-notes-${partyId}`}
              rows={2}
              maxLength={PARTY_PROFILE_NOTES_MAX}
              placeholder={t('notesPlaceholder')}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              data-testid="contact-target-notes-input"
            />
          </div>

          {save.error != null && <ErrorText>{errorMessage(save.error)}</ErrorText>}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={save.isPending}
              disabled={save.isPending}
              onClick={() => save.mutate()}
              data-testid="contact-lifecycle-save"
            >
              {t('save')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              disabled={save.isPending}
              onClick={() => setEditing(false)}
              data-testid="contact-lifecycle-cancel"
            >
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
