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
  isValidBirthdayParts,
  type PartyLifecycleStage,
  type PartyProfile,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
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

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

function formatBirthdayDisplay(profile?: PartyProfile | null | undefined): string | null {
  if (!profile || profile.birthMonth == null || profile.birthDay == null) return null;
  const dd = String(profile.birthDay).padStart(2, '0');
  const mm = String(profile.birthMonth).padStart(2, '0');
  return profile.birthYear != null ? `${dd}/${mm}/${profile.birthYear}` : `${dd}/${mm}`;
}

export function ContactLifecycleEditor({
  partyId,
  partyKind = 'person',
  initialProfile,
  canEdit,
}: {
  partyId: string;
  partyKind?: 'person' | 'organization' | undefined;
  initialProfile?: PartyProfile | null | undefined;
  canEdit: boolean;
}) {
  const showBirthday = partyKind === 'person';
  const t = useTranslations('contacts.lifecycle');
  const [editing, setEditing] = useState(false);
  const [stage, setStage] = useState<PartyLifecycleStage>(initialProfile?.lifecycleStage ?? 'lead');
  const [tier, setTier] = useState<'' | TargetAccountTier>(initialProfile?.targetTier ?? '');
  const [ownerUserId, setOwnerUserId] = useState<string>(initialProfile?.targetOwnerUserId ?? '');
  const [notes, setNotes] = useState<string>(initialProfile?.targetNotes ?? '');
  const [birthMonth, setBirthMonth] = useState<string>(initialProfile?.birthMonth != null ? String(initialProfile.birthMonth) : '');
  const [birthDay, setBirthDay] = useState<string>(initialProfile?.birthDay != null ? String(initialProfile.birthDay) : '');
  const [birthYear, setBirthYear] = useState<string>(initialProfile?.birthYear != null ? String(initialProfile.birthYear) : '');
  const [birthdayError, setBirthdayError] = useState(false);

  const org = useQuery(orpc.org.get.queryOptions());
  const memberList = org.data?.members ?? [];

  const parseBirthday = (): { ok: true; birthMonth: number | null; birthDay: number | null; birthYear: number | null } | { ok: false } => {
    if (!showBirthday) {
      return { ok: true, birthMonth: null, birthDay: null, birthYear: null };
    }
    const mStr = birthMonth.trim();
    const dStr = birthDay.trim();
    const yStr = birthYear.trim();
    if (!mStr && !dStr && !yStr) {
      return { ok: true, birthMonth: null, birthDay: null, birthYear: null };
    }
    const m = mStr ? Number(mStr) : null;
    const d = dStr ? Number(dStr) : null;
    const y = yStr ? Number(yStr) : null;
    if (!isValidBirthdayParts(m, d, y)) return { ok: false };
    return { ok: true, birthMonth: m, birthDay: d, birthYear: y };
  };

  const save = useMutation({
    mutationFn: (parsedBirthday: { birthMonth: number | null; birthDay: number | null; birthYear: number | null }) =>
      client.crm.contacts.setProfile({
        partyId,
        lifecycleStage: stage,
        targetTier: tier === '' ? null : tier,
        targetOwnerUserId: ownerUserId === '' ? null : ownerUserId,
        targetNotes: notes.trim() === '' ? null : notes.trim(),
        ...(showBirthday
          ? {
              birthMonth: parsedBirthday.birthMonth,
              birthDay: parsedBirthday.birthDay,
              birthYear: parsedBirthday.birthYear,
            }
          : {}),
      }),
    onSuccess: () => {
      setEditing(false);
      setBirthdayError(false);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.getProfile.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.lifecycle.dueList.key() });
    },
  });

  const openEditor = () => {
    setStage(initialProfile?.lifecycleStage ?? 'lead');
    setTier(initialProfile?.targetTier ?? '');
    setOwnerUserId(initialProfile?.targetOwnerUserId ?? '');
    setNotes(initialProfile?.targetNotes ?? '');
    setBirthMonth(initialProfile?.birthMonth != null ? String(initialProfile.birthMonth) : '');
    setBirthDay(initialProfile?.birthDay != null ? String(initialProfile.birthDay) : '');
    setBirthYear(initialProfile?.birthYear != null ? String(initialProfile.birthYear) : '');
    setBirthdayError(false);
    setEditing(true);
  };

  const birthdayText = showBirthday ? formatBirthdayDisplay(initialProfile) : null;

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
          {birthdayText && (
            <div className="flex gap-2" data-testid="contact-birthday-value">
              <dt className="text-subtle-foreground">{t('birthday')}</dt>
              <dd className="tabular-nums text-foreground">{birthdayText}</dd>
            </div>
          )}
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

          {showBirthday && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={`birth-day-${partyId}`} className="text-xs text-subtle-foreground">
                  {t('birthdayLabel')}
                </Label>
                {(birthDay || birthMonth || birthYear) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setBirthDay('');
                      setBirthMonth('');
                      setBirthYear('');
                      setBirthdayError(false);
                    }}
                    data-testid="contact-birthday-clear"
                  >
                    {t('birthdayClear')}
                  </Button>
                )}
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                <Input
                  id={`birth-day-${partyId}`}
                  inputMode="numeric"
                  maxLength={2}
                  placeholder={t('birthDayPlaceholder')}
                  aria-label={t('birthDayLabel')}
                  className={PHONE_TARGET}
                  value={birthDay}
                  onChange={(e) => {
                    setBirthDay(e.target.value.replace(/\D/g, ''));
                    setBirthdayError(false);
                  }}
                  data-testid="contact-birth-day-input"
                />
                <NativeSelect
                  id={`birth-month-${partyId}`}
                  size="sm"
                  className={PHONE_TARGET}
                  aria-label={t('birthMonthLabel')}
                  value={birthMonth}
                  onChange={(e) => {
                    setBirthMonth(e.target.value);
                    setBirthdayError(false);
                  }}
                  data-testid="contact-birth-month-select"
                >
                  <NativeSelectOption value="">{t('birthMonthPlaceholder')}</NativeSelectOption>
                  {MONTHS.map((m) => (
                    <NativeSelectOption key={m} value={String(m)}>
                      {t('birthMonthOption', { month: String(m) })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <Input
                  id={`birth-year-${partyId}`}
                  inputMode="numeric"
                  maxLength={4}
                  placeholder={t('birthYearPlaceholder')}
                  aria-label={t('birthYearLabel')}
                  className={PHONE_TARGET}
                  value={birthYear}
                  onChange={(e) => {
                    setBirthYear(e.target.value.replace(/\D/g, ''));
                    setBirthdayError(false);
                  }}
                  data-testid="contact-birth-year-input"
                />
              </div>
              <p className="text-xs text-muted-foreground">{t('birthdayHint')}</p>
              {birthdayError && <ErrorText>{t('birthdayInvalid')}</ErrorText>}
            </div>
          )}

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
              onClick={() => {
                const parsed = parseBirthday();
                if (!parsed.ok) {
                  setBirthdayError(true);
                  return;
                }
                setBirthdayError(false);
                save.mutate(parsed);
              }}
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
