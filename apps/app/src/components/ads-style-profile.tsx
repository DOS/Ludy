// SPDX-License-Identifier: AGPL-3.0-only
// Compact org ad-draft preference memory card for Uy in Ads settings (#2474).
// Zero required setup: sensible defaults (balanced tone, balanced headline length, auto CTA, no tagline) work immediately.
// Strictly PDPL-safe: displays closed-vocabulary learned hints and optional bounded brand-voice tagline (<= 120 chars).
// Owners and admins adjust or reset preferences; members view read-only. Zero coworker chat buttons or drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ADS_STYLE_CTA_STYLES,
  ADS_STYLE_HEADLINE_LENGTHS,
  ADS_STYLE_TAGLINE_MAX,
  ADS_STYLE_TONES,
  DEFAULT_ADS_STYLE_PROFILE,
  type AdsStyleCtaStyle,
  type AdsStyleHeadlineLength,
  type AdsStyleProfile,
  type AdsStyleTone,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { AdsCardError } from './ads-card-error.tsx';
import { CardSkeleton, ErrorText, Field } from './ui.tsx';

const styleProfileOptions = () => orpc.ads.styleProfile.queryOptions();

interface StyleForm {
  tone: AdsStyleTone;
  headlineLength: AdsStyleHeadlineLength;
  ctaStyle: AdsStyleCtaStyle;
  brandTagline: string;
  clearHintsOnSave: boolean;
}

const formOf = (profile: AdsStyleProfile): StyleForm => ({
  tone: profile.tone,
  headlineLength: profile.headlineLength,
  ctaStyle: profile.ctaStyle,
  brandTagline: profile.brandTagline ?? '',
  clearHintsOnSave: false,
});

export interface AdsStyleProfileCardProps {
  role: string | undefined;
  defaultOpen?: boolean;
}

export function AdsStyleProfileCard({ role, defaultOpen = false }: AdsStyleProfileCardProps) {
  const t = useTranslations('ads.styleProfile');
  const clearHintsId = useId();
  const canEdit = role === 'owner' || role === 'admin';
  const current = useQuery(styleProfileOptions());

  // Overlay draft state (matching AdsFlagSettingsCard): background refetches never clobber unsaved typing.
  const [draft, setDraft] = useState<StyleForm | null>(null);
  const [pendingAction, setPendingAction] = useState<'save' | 'reset' | null>(null);
  const [saved, setSaved] = useState(false);

  const save = useMutation(
    orpc.ads.setStyleProfile.mutationOptions({
      onSuccess: (next: AdsStyleProfile) => {
        queryClient.setQueryData(styleProfileOptions().queryKey, next);
        setDraft(null);
        setSaved(true);
        toast(t('savedToast'));
      },
      onSettled: () => {
        setPendingAction(null);
      },
    }),
  );

  if (current.isError) return <AdsCardError message={t('error')} onRetry={() => void current.refetch()} />;
  if (!current.data) return <CardSkeleton />;

  const profile = current.data;
  const stored = formOf(profile);
  const form = draft ?? stored;

  const taglineTrimmed = form.brandTagline.trim();
  const taglineTooLong = taglineTrimmed.length > ADS_STYLE_TAGLINE_MAX;
  const hints = profile.styleHints;
  const isDefault =
    profile.tone === DEFAULT_ADS_STYLE_PROFILE.tone &&
    profile.headlineLength === DEFAULT_ADS_STYLE_PROFILE.headlineLength &&
    profile.ctaStyle === DEFAULT_ADS_STYLE_PROFILE.ctaStyle &&
    profile.brandTagline === null &&
    hints.length === 0;
  const dirty =
    form.tone !== profile.tone ||
    form.headlineLength !== profile.headlineLength ||
    form.ctaStyle !== profile.ctaStyle ||
    (taglineTrimmed === '' ? null : taglineTrimmed) !== profile.brandTagline ||
    form.clearHintsOnSave;

  const updateForm = (patch: Partial<StyleForm>) => {
    setDraft({ ...form, ...patch });
    setSaved(false);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || taglineTooLong || !dirty || save.isPending) return;
    setSaved(false);
    setPendingAction('save');
    save.mutate({
      tone: form.tone,
      headlineLength: form.headlineLength,
      ctaStyle: form.ctaStyle,
      brandTagline: taglineTrimmed === '' ? null : taglineTrimmed,
      ...(form.clearHintsOnSave ? { clearHints: true } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const resetDefaults = () => {
    if (!canEdit || isDefault || save.isPending) return;
    setSaved(false);
    setPendingAction('reset');
    save.mutate({
      tone: DEFAULT_ADS_STYLE_PROFILE.tone,
      headlineLength: DEFAULT_ADS_STYLE_PROFILE.headlineLength,
      ctaStyle: DEFAULT_ADS_STYLE_PROFILE.ctaStyle,
      brandTagline: null,
      clearHints: true,
      reset: true,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const summary = t('summary', {
    tone: t(`tones.${profile.tone}`),
    headline: t(`headlineLengths.${profile.headlineLength}`),
  });

  return (
    <DisclosureCard
      title={t('title')}
      summary={summary}
      badge={hints.length > 0 ? <Badge variant="secondary">{t('learnedCount', { count: String(hints.length) })}</Badge> : undefined}
      defaultOpen={defaultOpen}
      data-testid="ads-style-profile-card"
    >
      <form onSubmit={submit} className="space-y-4" aria-label={t('title')} data-testid="ads-style-profile-form">
        <div className="flex items-start justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t('hint')}</p>
          <InfoPopover label={t('privacyInfoLabel')} title={t('privacyInfoTitle')}>
            <p>{t('privacyInfoBody')}</p>
          </InfoPopover>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t('toneLabel')}>
            {(control) => (
              <NativeSelect
                {...control}
                className="w-full max-md:min-h-11"
                value={form.tone}
                disabled={!canEdit || save.isPending}
                onChange={(e) => updateForm({ tone: e.target.value as AdsStyleTone })}
                data-testid="ads-style-tone"
              >
                {ADS_STYLE_TONES.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {t(`tones.${opt}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>

          <Field label={t('headlineLengthLabel')}>
            {(control) => (
              <NativeSelect
                {...control}
                className="w-full max-md:min-h-11"
                value={form.headlineLength}
                disabled={!canEdit || save.isPending}
                onChange={(e) => updateForm({ headlineLength: e.target.value as AdsStyleHeadlineLength })}
                data-testid="ads-style-headline-length"
              >
                {ADS_STYLE_HEADLINE_LENGTHS.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {t(`headlineLengths.${opt}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>

          <Field label={t('ctaStyleLabel')}>
            {(control) => (
              <NativeSelect
                {...control}
                className="w-full max-md:min-h-11"
                value={form.ctaStyle}
                disabled={!canEdit || save.isPending}
                onChange={(e) => updateForm({ ctaStyle: e.target.value as AdsStyleCtaStyle })}
                data-testid="ads-style-cta"
              >
                {ADS_STYLE_CTA_STYLES.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {t(`ctaStyles.${opt}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        </div>

        <Field
          label={t('taglineLabel')}
          hint={t('taglineHint', { max: String(ADS_STYLE_TAGLINE_MAX) })}
          error={taglineTooLong ? t('taglineTooLong', { max: String(ADS_STYLE_TAGLINE_MAX) }) : undefined}
        >
          {(control) => (
            <Input
              {...control}
              className="max-md:min-h-11"
              value={form.brandTagline}
              maxLength={ADS_STYLE_TAGLINE_MAX}
              placeholder={t('taglinePlaceholder')}
              disabled={!canEdit || save.isPending}
              onChange={(e) => updateForm({ brandTagline: e.target.value })}
              data-testid="ads-style-tagline"
            />
          )}
        </Field>

        <div className="space-y-2" data-testid="ads-style-hints">
          <span className="text-xs font-medium text-muted-foreground">{t('learnedHintsLabel')}</span>
          {hints.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="ads-style-hints-empty">
              {t('learnedHintsEmpty')}
            </p>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                {hints.map((hint) => (
                  <Badge key={hint} variant="secondary" className="text-xs">
                    {t(`hints.${hint}`)}
                  </Badge>
                ))}
              </div>
              {canEdit && (
                <label
                  htmlFor={clearHintsId}
                  className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground"
                >
                  <Checkbox
                    id={clearHintsId}
                    checked={form.clearHintsOnSave}
                    disabled={save.isPending}
                    onCheckedChange={(checked) => updateForm({ clearHintsOnSave: checked === true })}
                    data-testid="ads-style-clear-hints-checkbox"
                  />
                  <span>{t('clearHintsCheckbox')}</span>
                </label>
              )}
            </div>
          )}
        </div>

        {canEdit ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className="max-md:min-h-11"
              disabled={taglineTooLong || !dirty || save.isPending}
              loading={save.isPending && pendingAction === 'save'}
              data-testid="ads-style-save"
            >
              {t('save')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={save.isPending || isDefault}
              loading={save.isPending && pendingAction === 'reset'}
              onClick={resetDefaults}
              data-testid="ads-style-reset"
            >
              {t('reset')}
            </Button>
            {saved && (
              <span role="status" className="text-xs text-muted-foreground" data-testid="ads-style-saved">
                {t('saved')}
              </span>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="ads-style-readonly">
            {t('readOnlyNote')}
          </p>
        )}

        {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      </form>
    </DisclosureCard>
  );
}
