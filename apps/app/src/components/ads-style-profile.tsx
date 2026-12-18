// SPDX-License-Identifier: AGPL-3.0-only
// Compact org ad-draft preference memory card for Uy in Ads settings (#2474).
// Zero required setup: sensible defaults (balanced tone, balanced headline length, auto CTA, no tagline) work immediately.
// Strictly PDPL-safe: displays closed-vocabulary learned hints and optional bounded brand-voice tagline (<= 120 chars).
// Owners and admins adjust or reset preferences; members view read-only. Zero coworker chat buttons or drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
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
  type MemberRole,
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

export interface AdsStyleProfileCardProps {
  role: MemberRole;
  defaultOpen?: boolean;
}

export function AdsStyleProfileCard({ role, defaultOpen = false }: AdsStyleProfileCardProps) {
  const t = useTranslations('ads.styleProfile');
  const clearHintsId = useId();
  const canEdit = role === 'owner' || role === 'admin';
  const current = useQuery(styleProfileOptions());

  const [tone, setTone] = useState<AdsStyleTone>(DEFAULT_ADS_STYLE_PROFILE.tone);
  const [headlineLength, setHeadlineLength] = useState<AdsStyleHeadlineLength>(DEFAULT_ADS_STYLE_PROFILE.headlineLength);
  const [ctaStyle, setCtaStyle] = useState<AdsStyleCtaStyle>(DEFAULT_ADS_STYLE_PROFILE.ctaStyle);
  const [brandTagline, setBrandTagline] = useState('');
  const [clearHintsOnSave, setClearHintsOnSave] = useState(false);
  const [saved, setSaved] = useState(false);

  const profile = current.data;
  useEffect(() => {
    if (!profile) return;
    setTone(profile.tone);
    setHeadlineLength(profile.headlineLength);
    setCtaStyle(profile.ctaStyle);
    setBrandTagline(profile.brandTagline ?? '');
    setClearHintsOnSave(false);
  }, [profile]);

  const save = useMutation(
    orpc.ads.setStyleProfile.mutationOptions({
      onSuccess: (next: AdsStyleProfile) => {
        queryClient.setQueryData(styleProfileOptions().queryKey, next);
        setClearHintsOnSave(false);
        setSaved(true);
        toast(t('savedToast'));
      },
    }),
  );

  if (current.isError) return <AdsCardError message={t('error')} onRetry={() => void current.refetch()} />;
  if (!profile) return <CardSkeleton />;

  const taglineTrimmed = brandTagline.trim();
  const taglineTooLong = Array.from(taglineTrimmed).length > ADS_STYLE_TAGLINE_MAX;
  const hints = profile.styleHints;
  const isDefault =
    profile.tone === DEFAULT_ADS_STYLE_PROFILE.tone &&
    profile.headlineLength === DEFAULT_ADS_STYLE_PROFILE.headlineLength &&
    profile.ctaStyle === DEFAULT_ADS_STYLE_PROFILE.ctaStyle &&
    profile.brandTagline === null &&
    hints.length === 0;
  const dirty =
    tone !== profile.tone ||
    headlineLength !== profile.headlineLength ||
    ctaStyle !== profile.ctaStyle ||
    (taglineTrimmed === '' ? null : taglineTrimmed) !== profile.brandTagline ||
    clearHintsOnSave;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || taglineTooLong || !dirty) return;
    setSaved(false);
    save.mutate({
      tone,
      headlineLength,
      ctaStyle,
      brandTagline: taglineTrimmed === '' ? null : taglineTrimmed,
      ...(clearHintsOnSave ? { clearHints: true } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const resetDefaults = () => {
    if (!canEdit || isDefault) return;
    setSaved(false);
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
                value={tone}
                disabled={!canEdit || save.isPending}
                onChange={(e) => {
                  setTone(e.target.value as AdsStyleTone);
                  setSaved(false);
                }}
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
                value={headlineLength}
                disabled={!canEdit || save.isPending}
                onChange={(e) => {
                  setHeadlineLength(e.target.value as AdsStyleHeadlineLength);
                  setSaved(false);
                }}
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
                value={ctaStyle}
                disabled={!canEdit || save.isPending}
                onChange={(e) => {
                  setCtaStyle(e.target.value as AdsStyleCtaStyle);
                  setSaved(false);
                }}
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
              value={brandTagline}
              maxLength={ADS_STYLE_TAGLINE_MAX}
              placeholder={t('taglinePlaceholder')}
              disabled={!canEdit || save.isPending}
              onChange={(e) => {
                setBrandTagline(e.target.value);
                setSaved(false);
              }}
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
                    checked={clearHintsOnSave}
                    disabled={save.isPending}
                    onCheckedChange={(checked) => {
                      setClearHintsOnSave(checked === true);
                      setSaved(false);
                    }}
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
              disabled={taglineTooLong || !dirty}
              loading={save.isPending}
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
