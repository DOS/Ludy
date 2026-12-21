import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { LocalizationPack, OrgKind } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Field, Logo, OrgLeftNotice, ScreenTitle, focusFirstInvalid, useFieldErrors } from '../components/ui.tsx';
import { DEFAULT_ORG_KIND, OrgKindPicker } from '../components/org-kind-picker.tsx';
import { SupportLink } from '../components/support-link.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  ORG_BASE_CURRENCIES,
  ORG_COUNTRIES,
  countryLabel,
  currentBrowserDefaultOrgLocale,
  defaultLocaleForPack,
  orgLocaleCopy,
} from '../lib/org-locale.ts';
import { signOut } from '../lib/session-actions.ts';

// A new org (#6923): only its name and organization kind are asked up front; tax code, address and invitations live in Settings.
export function OnboardingPage() {
  const navigate = useNavigate();
  const t = useTranslations('onboarding');
  const tc = useTranslations('common');
  const locale = useLocale();
  const copy = orgLocaleCopy(locale);
  const countryId = useId();
  const currencyId = useId();
  const me = useQuery(orpc.me.get.queryOptions());
  const hasOrgs = (me.data?.orgs.length ?? 0) > 0;
  const [name, setName] = useState('');
  // The type of the company (ADR-0053 amendment, #4802): "Một mình tôi" unless the owner says there is staff.
  const [kind, setKind] = useState<OrgKind>(DEFAULT_ORG_KIND);
  // Global Mode v1 (#11155): pre-select Global + USD on app.ludy.so or ?region=global, else Vietnam + VND.
  const [initialLocale] = useState(() => currentBrowserDefaultOrgLocale());
  const [localizationPack, setLocalizationPack] = useState<LocalizationPack>(initialLocale.localizationPack);
  const [countryCode, setCountryCode] = useState<string>(initialLocale.countryCode);
  const [baseCurrency, setBaseCurrency] = useState<string>(initialLocale.baseCurrency);
  // The field's problem sits under it (#1515): checked on submit.
  const fields = useFieldErrors<'name'>(() => (name.trim() ? null : t('nameRequired')));

  const handlePackChange = (nextPack: LocalizationPack) => {
    setLocalizationPack(nextPack);
    const defaults = defaultLocaleForPack(nextPack);
    setCountryCode(defaults.countryCode);
    setBaseCurrency(defaults.baseCurrency);
  };

  // One idempotency key per request payload: a retried submit returns the org the first one created instead of a second.
  const attempt = useRef<{ name: string; key: string } | null>(null);
  const create = useMutation({
    mutationFn: async (input: { name: string; kind: OrgKind; localizationPack: LocalizationPack; countryCode: string; baseCurrency: string }) => {
      // The type and locale are part of the request, so a retry that changed them is a new one.
      const attemptName = `${input.kind}:${input.localizationPack}:${input.countryCode}:${input.baseCurrency}:${input.name}`;
      if (attempt.current?.name !== attemptName) attempt.current = { name: attemptName, key: crypto.randomUUID() };
      return client.org.create({
        name: input.name,
        kind: input.kind,
        localizationPack: input.localizationPack,
        countryCode: input.countryCode,
        baseCurrency: input.baseCurrency,
        idempotencyKey: attempt.current.key,
      });
    },
    onSuccess: async (org) => {
      await queryClient.invalidateQueries();
      await navigate({ to: '/$slug/vy', params: { slug: org.slug } });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!fields.checkAll(['name'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    // The server trims the name, so the key follows the trimmed name.
    create.mutate({ name: name.trim(), kind, localizationPack, countryCode, baseCurrency });
  }

  return (
    <main className="flex min-h-full flex-col items-center justify-center bg-background px-4 py-16">
      <Card className="block w-full max-w-md p-6">
        <OrgLeftNotice />
        <Logo />
        <ScreenTitle name={hasOrgs ? t('titleAnother') : t('title')} />
        <h1 className="mt-6 text-lg font-semibold text-foreground">{hasOrgs ? t('titleAnother') : t('title')}</h1>
        <form className="mt-6 space-y-3" noValidate onSubmit={submit}>
          <Field label={t('nameLabel')} error={fields.of('name')}>
            {(control) => (
              <Input
                {...control}
                required
                maxLength={200}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  fields.edit('name');
                }}
                placeholder={t('namePlaceholder')}
              />
            )}
          </Field>
          <OrgKindPicker value={kind} onChange={setKind} />
          <fieldset className="space-y-2" data-testid="onboarding-locale-pack">
            <legend className="mb-1 text-sm text-muted-foreground">{copy.regionLegend}</legend>
            {(['vn', 'global'] as const).map((pack) => (
              <label
                key={pack}
                className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2 has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
              >
                <input
                  type="radio"
                  name="onboarding-localization-pack"
                  value={pack}
                  checked={localizationPack === pack}
                  onChange={() => handlePackChange(pack)}
                  className="mt-1 size-4 shrink-0 accent-primary"
                />
                <span className="flex flex-col">
                  <span className="text-sm font-medium text-foreground">
                    {pack === 'vn' ? copy.regionVietnam : copy.regionGlobal}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {pack === 'vn' ? copy.regionVietnamHint : copy.regionGlobalHint}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={countryId} className="block text-sm text-muted-foreground">
                {copy.countryLabel}
              </label>
              <NativeSelect
                id={countryId}
                value={countryCode}
                onChange={(e) => setCountryCode(e.target.value)}
                className="min-h-11 w-full"
                data-testid="onboarding-country-select"
              >
                {ORG_COUNTRIES.map((c) => (
                  <NativeSelectOption key={c.code} value={c.code}>
                    {countryLabel(c.code, locale)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <label htmlFor={currencyId} className="block text-sm text-muted-foreground">
                {copy.baseCurrencyLabel}
              </label>
              <NativeSelect
                id={currencyId}
                value={baseCurrency}
                disabled={localizationPack === 'vn'}
                onChange={(e) => setBaseCurrency(e.target.value)}
                className="min-h-11 w-full"
                data-testid="onboarding-currency-select"
              >
                {ORG_BASE_CURRENCIES.map((code) => (
                  <NativeSelectOption key={code} value={code}>
                    {code}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
          <Button type="submit" size="lg" className="w-full" loading={create.isPending}>
            {t('create')}
          </Button>
        </form>
        <div className="mt-4 flex items-center justify-between text-sm">
          {hasOrgs ? (
            <Link to="/" className="text-subtle-foreground hover:text-muted-foreground">
              {t('back')}
            </Link>
          ) : (
            <span />
          )}
          <button type="button" className="text-subtle-foreground hover:text-muted-foreground" onClick={() => void signOut()}>
            {tc('signOut')}
          </button>
        </div>
      </Card>
      {/* Help in the same place as on every screen of the app (DESIGN.md §7, 3.2.6; #1516). */}
      <SupportLink className="mt-4 text-sm text-link" />
    </main>
  );
}
