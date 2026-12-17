// SPDX-License-Identifier: AGPL-3.0-only
// Compact per-rep writing style preferences for Dy draft bundles (#9314).
// Zero required setup: sensible defaults (auto salutation, balanced length, no sign-off) work immediately.
// Strictly user-scoped (crm.rep_style.get / crm.rep_style.set) and PDPL-safe (closed-vocabulary learned hints only).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  REP_STYLE_LENGTH_PREFS,
  REP_STYLE_SALUTATIONS,
  REP_STYLE_SIGN_OFF_MAX,
  type RepStyleLengthPref,
  type RepStyleProfile,
  type RepStyleSalutation,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';

const repStyleOptions = () => orpc.crm.repStyle.get.queryOptions({ input: {} });

export interface RepStyleSettingProps {
  /** Compact mode when embedded inside a collapsible DisclosureCard on Deal Sheet or Inbox. */
  compact?: boolean;
}

export function RepStyleSetting({ compact = false }: RepStyleSettingProps) {
  const t = useTranslations('deals.repStyle');
  const coworkers = useCoworkerNames();
  const headingId = useId();
  const current = useQuery(repStyleOptions());
  const [salutation, setSalutation] = useState<RepStyleSalutation>('auto');
  const [lengthPref, setLengthPref] = useState<RepStyleLengthPref>('balanced');
  const [defaultSignOff, setDefaultSignOff] = useState('');
  const [saved, setSaved] = useState(false);

  const profile = current.data;
  useEffect(() => {
    if (!profile) return;
    setSalutation(profile.salutation);
    setLengthPref(profile.lengthPref);
    setDefaultSignOff(profile.defaultSignOff ?? '');
  }, [profile]);

  const save = useMutation(
    orpc.crm.repStyle.set.mutationOptions({
      onSuccess: (data: RepStyleProfile) => {
        queryClient.setQueryData(repStyleOptions().queryKey, data);
        setSaved(true);
      },
    }),
  );

  const signOffTrimmed = defaultSignOff.trim();
  const signOffTooLong = signOffTrimmed.length > REP_STYLE_SIGN_OFF_MAX;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (signOffTooLong) return;
    setSaved(false);
    save.mutate({
      salutation,
      lengthPref,
      defaultSignOff: signOffTrimmed === '' ? null : signOffTrimmed,
    });
  };

  const clearHints = () => {
    if (signOffTooLong) return;
    setSaved(false);
    save.mutate({
      salutation,
      lengthPref,
      defaultSignOff: signOffTrimmed === '' ? null : signOffTrimmed,
      clearHints: true,
    });
  };

  const hints = profile?.styleHints ?? [];

  return (
    <form
      onSubmit={submit}
      aria-labelledby={headingId}
      className={compact ? 'space-y-3' : 'space-y-3 border-t border-border pt-4'}
      data-testid="rep-style-setting"
    >
      <div className="flex items-center gap-1.5">
        <p id={headingId} className="text-sm font-semibold text-foreground">
          {t('title', { sales: coworkers.sales })}
        </p>
        <InfoPopover label={t('privacyInfoLabel')} title={t('privacyInfoTitle')}>
          <p>{t('privacyInfoBody', { sales: coworkers.sales })}</p>
        </InfoPopover>
      </div>
      <p className="text-xs text-muted-foreground">{t('hint', { sales: coworkers.sales })}</p>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('salutationLabel')}>
          {(c) => (
            <NativeSelect
              {...c}
              value={salutation}
              disabled={current.isPending || save.isPending}
              onChange={(e) => {
                setSalutation(e.target.value as RepStyleSalutation);
                setSaved(false);
              }}
              data-testid="rep-style-salutation"
            >
              {REP_STYLE_SALUTATIONS.map((opt) => (
                <NativeSelectOption key={opt} value={opt}>
                  {t(`salutations.${opt}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>

        <Field label={t('lengthLabel')}>
          {(c) => (
            <NativeSelect
              {...c}
              value={lengthPref}
              disabled={current.isPending || save.isPending}
              onChange={(e) => {
                setLengthPref(e.target.value as RepStyleLengthPref);
                setSaved(false);
              }}
              data-testid="rep-style-length"
            >
              {REP_STYLE_LENGTH_PREFS.map((opt) => (
                <NativeSelectOption key={opt} value={opt}>
                  {t(`lengths.${opt}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
        </Field>
      </div>

      <Field label={t('signOffLabel')}>
        {(c) => (
          <Input
            {...c}
            value={defaultSignOff}
            maxLength={REP_STYLE_SIGN_OFF_MAX}
            placeholder={t('signOffPlaceholder')}
            disabled={current.isPending || save.isPending}
            onChange={(e) => {
              setDefaultSignOff(e.target.value);
              setSaved(false);
            }}
            data-testid="rep-style-signoff"
          />
        )}
      </Field>

      {hints.length > 0 && (
        <div className="space-y-1.5" data-testid="rep-style-hints">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('learnedHintsLabel')}</span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-auto px-2 py-1 text-xs max-md:min-h-11"
              disabled={save.isPending}
              onClick={clearHints}
              data-testid="rep-style-clear-hints"
            >
              {t('clearHints')}
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {hints.map((hint) => (
              <Badge key={hint} variant="secondary" className="text-xs">
                {t(`hints.${hint}`)}
              </Badge>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          className="max-md:min-h-11"
          disabled={signOffTooLong || current.isPending}
          loading={save.isPending}
          data-testid="rep-style-save"
        >
          {t('save')}
        </Button>
        {saved && (
          <span role="status" className="text-sm text-muted-foreground" data-testid="rep-style-saved">
            {t('saved')}
          </span>
        )}
      </div>

      {signOffTooLong && <ErrorText>{t('signOffTooLong', { max: String(REP_STYLE_SIGN_OFF_MAX) })}</ErrorText>}
      {current.error ? <ErrorText>{errorMessage(current.error)}</ErrorText> : null}
      {save.error ? <ErrorText>{errorMessage(save.error)}</ErrorText> : null}
    </form>
  );
}
