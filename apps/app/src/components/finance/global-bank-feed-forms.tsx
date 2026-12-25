// SPDX-License-Identifier: AGPL-3.0-only
// Global Open Banking & Read-Only Bank Feed Connect forms (Wave 26-2, #12947):
// Wise Business (API token), Stripe (restricted read-only key rk_), Plaid (US/CA/UK Link-Token flow),
// and GoCardless Bank Account Data (UK/EU Open Banking OAuth requisition flow).
// Strictly read-only throughout: zero payment initiation, zero transfer scopes, zero coworker chat buttons.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, FieldError, fieldControl, focusFirstInvalid, useFieldErrors } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { rememberOAuthAttempt } from '../../lib/oauth.ts';

const refreshConnections = () => queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.connections.key() });

const PLAID_COUNTRIES = [
  { code: 'US', label: 'US' },
  { code: 'CA', label: 'CA' },
  { code: 'GB', label: 'UK (GB)' },
] as const;

const GOCARDLESS_COUNTRIES = [
  { code: 'GB', label: 'United Kingdom (GB)' },
  { code: 'DE', label: 'Germany (DE)' },
  { code: 'FR', label: 'France (FR)' },
  { code: 'NL', label: 'Netherlands (NL)' },
  { code: 'IE', label: 'Ireland (IE)' },
  { code: 'ES', label: 'Spain (ES)' },
  { code: 'IT', label: 'Italy (IT)' },
  { code: 'BE', label: 'Belgium (BE)' },
  { code: 'AT', label: 'Austria (AT)' },
  { code: 'SE', label: 'Sweden (SE)' },
] as const;

export function ConnectWiseForm() {
  const t = useTranslations('bankFeeds');
  const [apiToken, setApiToken] = useState('');
  const [name, setName] = useState('');
  const tokenId = useId();
  const nameId = useId();
  const fields = useFieldErrors<'apiToken'>(() => (apiToken.trim() ? null : t('wise.tokenNeeded')));
  useEffect(() => () => setApiToken(''), []);
  const connect = useMutation({
    ...orpc.bankFeeds.connectWise.mutationOptions({
      onSuccess: async () => {
        setName('');
        fields.reset();
        await refreshConnections();
      },
      onSettled: () => setApiToken(''),
    }),
    gcTime: 0,
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['apiToken'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    connect.mutate({ apiToken: apiToken.trim(), ...(name.trim() ? { displayName: name.trim() } : {}) });
  };
  return (
    <form className="accounting-panel-reveal mt-4 space-y-3 rounded-md border p-3" onSubmit={submit} aria-label={t('wise.title')} noValidate data-testid="connect-wise-form">
      <p className="text-xs font-medium text-foreground">{t('wise.title')}</p>
      <p className="text-xs text-muted-foreground">{t('wise.intro')}</p>
      <div className="space-y-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={tokenId} className="text-xs font-normal text-muted-foreground">
            {t('wise.tokenLabel')}
          </Label>
          <Input
            {...fieldControl(tokenId, { error: Boolean(fields.of('apiToken')) })}
            className="min-h-11 pointer-coarse:min-h-11"
            type="password"
            maxLength={300}
            autoComplete="new-password"
            spellCheck={false}
            value={apiToken}
            onChange={(e) => {
              setApiToken(e.target.value);
              fields.edit('apiToken');
            }}
            onBlur={(e) => fields.blur('apiToken', e.target.value)}
          />
          <FieldError id={tokenId}>{fields.of('apiToken')}</FieldError>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
            {t('wise.nameLabel')}
          </Label>
          <Input id={nameId} className="min-h-11 pointer-coarse:min-h-11" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </div>
      <Button loading={connect.isPending} type="submit" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
        {t('wise.connect')}
      </Button>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

export function ConnectStripeForm() {
  const t = useTranslations('bankFeeds');
  const [apiToken, setApiToken] = useState('');
  const [name, setName] = useState('');
  const tokenId = useId();
  const nameId = useId();
  const fields = useFieldErrors<'apiToken'>(() => {
    const trimmed = apiToken.trim();
    if (!trimmed) return t('stripe.tokenNeeded');
    if (!/^rk_(live|test)_[A-Za-z0-9_]+$/.test(trimmed)) return t('stripe.restrictedOnly');
    return null;
  });
  useEffect(() => () => setApiToken(''), []);
  const connect = useMutation({
    ...orpc.bankFeeds.connectStripe.mutationOptions({
      onSuccess: async () => {
        setName('');
        fields.reset();
        await refreshConnections();
      },
      onSettled: () => setApiToken(''),
    }),
    gcTime: 0,
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['apiToken'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    connect.mutate({ apiToken: apiToken.trim(), ...(name.trim() ? { displayName: name.trim() } : {}) });
  };
  return (
    <form className="accounting-panel-reveal mt-4 space-y-3 rounded-md border p-3" onSubmit={submit} aria-label={t('stripe.title')} noValidate data-testid="connect-stripe-form">
      <p className="text-xs font-medium text-foreground">{t('stripe.title')}</p>
      <p className="text-xs text-muted-foreground">{t('stripe.intro')}</p>
      <div className="space-y-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={tokenId} className="text-xs font-normal text-muted-foreground">
            {t('stripe.tokenLabel')}
          </Label>
          <Input
            {...fieldControl(tokenId, { error: Boolean(fields.of('apiToken')) })}
            className="min-h-11 pointer-coarse:min-h-11"
            type="password"
            maxLength={300}
            autoComplete="new-password"
            spellCheck={false}
            placeholder="rk_live_..."
            value={apiToken}
            onChange={(e) => {
              setApiToken(e.target.value);
              fields.edit('apiToken');
            }}
            onBlur={(e) => fields.blur('apiToken', e.target.value)}
          />
          <FieldError id={tokenId}>{fields.of('apiToken')}</FieldError>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
            {t('stripe.nameLabel')}
          </Label>
          <Input id={nameId} className="min-h-11 pointer-coarse:min-h-11" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </div>
      <Button loading={connect.isPending} type="submit" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
        {t('stripe.connect')}
      </Button>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

export function ConnectPlaidForm() {
  const t = useTranslations('bankFeeds');
  const [country, setCountry] = useState('US');
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [publicToken, setPublicToken] = useState('');
  const [name, setName] = useState('');
  const [showByo, setShowByo] = useState(false);
  const [session, setSession] = useState<{ linkToken: string; state: string } | null>(null);
  const countryId = useId();
  const clientIdInputId = useId();
  const secretInputId = useId();
  const publicTokenId = useId();
  const nameId = useId();

  useEffect(
    () => () => {
      setSecret('');
      setPublicToken('');
    },
    [],
  );

  const start = useMutation({
    ...orpc.bankFeeds.plaidLinkStart.mutationOptions({
      onSuccess: (data) => {
        setSession({ linkToken: data.linkToken, state: data.state });
      },
    }),
    gcTime: 0,
  });

  const complete = useMutation({
    ...orpc.bankFeeds.plaidLinkComplete.mutationOptions({
      onSuccess: async () => {
        setSession(null);
        setName('');
        setClientId('');
        setSecret('');
        await refreshConnections();
      },
      onSettled: () => setPublicToken(''),
    }),
    gcTime: 0,
  });

  const onStart = () => {
    start.mutate({
      countryCodes: [country],
      ...(clientId.trim() && secret.trim() ? { clientId: clientId.trim(), secret: secret.trim() } : {}),
    });
  };

  const onComplete = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!session || !publicToken.trim()) return;
    complete.mutate({
      state: session.state,
      publicToken: publicToken.trim(),
      ...(clientId.trim() && secret.trim() ? { clientId: clientId.trim(), secret: secret.trim() } : {}),
      ...(name.trim() ? { displayName: name.trim() } : {}),
    });
  };

  return (
    <div className="accounting-panel-reveal mt-4 space-y-3 rounded-md border p-3" data-testid="connect-plaid-form">
      <p className="text-xs font-medium text-foreground">{t('plaid.title')}</p>
      <p className="text-xs text-muted-foreground">{t('plaid.intro')}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={countryId} className="text-xs font-normal text-muted-foreground">
            {t('plaid.countryLabel')}
          </Label>
          <NativeSelect id={countryId} className="min-h-11 pointer-coarse:min-h-11" value={country} onChange={(e) => setCountry(e.target.value)}>
            {PLAID_COUNTRIES.map((c) => (
              <NativeSelectOption key={c.code} value={c.code}>
                {c.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
            {t('plaid.nameLabel')}
          </Label>
          <Input id={nameId} className="min-h-11 pointer-coarse:min-h-11" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </div>
      <div className="space-y-2 rounded-md border p-2 text-xs">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={showByo}
          className="min-h-11 w-full justify-start px-2 text-xs font-medium text-muted-foreground pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setShowByo((prev) => !prev)}
        >
          {t('plaid.byoSummary')}
        </Button>
        {showByo && (
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor={clientIdInputId} className="text-xs font-normal text-muted-foreground">
                {t('plaid.clientIdLabel')}
              </Label>
              <Input id={clientIdInputId} className="min-h-11 pointer-coarse:min-h-11" maxLength={300} autoComplete="off" value={clientId} onChange={(e) => setClientId(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={secretInputId} className="text-xs font-normal text-muted-foreground">
                {t('plaid.secretLabel')}
              </Label>
              <Input id={secretInputId} className="min-h-11 pointer-coarse:min-h-11" type="password" maxLength={300} autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
            </div>
          </div>
        )}
      </div>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
        loading={start.isPending}
        onClick={onStart}
      >
        {t('plaid.startLink')}
      </Button>
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
      {session && (
        <form className="space-y-2 rounded-md border p-3" onSubmit={onComplete} noValidate>
          <p className="text-xs font-medium text-foreground">{t('plaid.linkReady')}</p>
          <CopyField
            value={session.linkToken}
            inputAriaLabel={t('plaid.copyLinkToken')}
            inputClassName="min-h-11 pointer-coarse:min-h-11 bg-background"
            buttonClassName="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            copyLabel={t('plaid.copyLinkToken')}
            copiedLabel={t('plaid.copied')}
          />
          <div className="flex flex-col gap-1">
            <Label htmlFor={publicTokenId} className="text-xs font-normal text-muted-foreground">
              {t('plaid.publicTokenLabel')}
            </Label>
            <Input
              id={publicTokenId}
              className="min-h-11 pointer-coarse:min-h-11"
              type="password"
              maxLength={500}
              autoComplete="off"
              spellCheck={false}
              value={publicToken}
              onChange={(e) => setPublicToken(e.target.value)}
            />
          </div>
          <Button
            type="submit"
            variant="outline"
            className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            loading={complete.isPending}
            disabled={!publicToken.trim() || complete.isPending}
          >
            {t('plaid.completeLink')}
          </Button>
          {complete.error && <ErrorText>{errorMessage(complete.error)}</ErrorText>}
        </form>
      )}
    </div>
  );
}

export function ConnectGocardlessForm({ orgSlug }: { orgSlug?: string | undefined }) {
  const t = useTranslations('bankFeeds');
  const [country, setCountry] = useState('GB');
  const [institutionId, setInstitutionId] = useState('');
  const [secretId, setSecretId] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [showByo, setShowByo] = useState(false);
  const countryId = useId();
  const institutionSelectId = useId();
  const secretIdInputId = useId();
  const secretKeyInputId = useId();

  useEffect(() => () => setSecretKey(''), []);

  const institutions = useMutation({
    ...orpc.bankFeeds.gocardlessInstitutions.mutationOptions({
      onSuccess: (list) => {
        if (list.length > 0 && !list.some((item) => item.id === institutionId)) {
          setInstitutionId(list[0]!.id);
        }
      },
    }),
    gcTime: 0,
  });

  const start = useMutation({
    ...orpc.bankFeeds.gocardlessStart.mutationOptions({
      onSuccess: (data) => {
        if (orgSlug) rememberOAuthAttempt(data.state, orgSlug);
        window.location.assign(data.authorizeUrl);
      },
    }),
    gcTime: 0,
  });

  const loadBanks = () => {
    institutions.mutate({
      country,
      ...(secretId.trim() && secretKey.trim() ? { secretId: secretId.trim(), secretKey: secretKey.trim() } : {}),
    });
  };

  const onStart = () => {
    if (!institutionId) return;
    start.mutate({
      institutionId,
      ...(secretId.trim() && secretKey.trim() ? { secretId: secretId.trim(), secretKey: secretKey.trim() } : {}),
    });
  };

  return (
    <div className="accounting-panel-reveal mt-4 space-y-3 rounded-md border p-3" data-testid="connect-gocardless-form">
      <p className="text-xs font-medium text-foreground">{t('gocardless.title')}</p>
      <p className="text-xs text-muted-foreground">{t('gocardless.intro')}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={countryId} className="text-xs font-normal text-muted-foreground">
            {t('gocardless.countryLabel')}
          </Label>
          <NativeSelect id={countryId} className="min-h-11 pointer-coarse:min-h-11" value={country} onChange={(e) => setCountry(e.target.value)}>
            {GOCARDLESS_COUNTRIES.map((c) => (
              <NativeSelectOption key={c.code} value={c.code}>
                {c.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex items-end">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            loading={institutions.isPending}
            onClick={loadBanks}
          >
            {t('gocardless.loadBanks')}
          </Button>
        </div>
      </div>
      <div className="space-y-2 rounded-md border p-2 text-xs">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={showByo}
          className="min-h-11 w-full justify-start px-2 text-xs font-medium text-muted-foreground pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setShowByo((prev) => !prev)}
        >
          {t('gocardless.byoSummary')}
        </Button>
        {showByo && (
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <Label htmlFor={secretIdInputId} className="text-xs font-normal text-muted-foreground">
                {t('gocardless.secretIdLabel')}
              </Label>
              <Input id={secretIdInputId} className="min-h-11 pointer-coarse:min-h-11" maxLength={300} autoComplete="off" value={secretId} onChange={(e) => setSecretId(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={secretKeyInputId} className="text-xs font-normal text-muted-foreground">
                {t('gocardless.secretKeyLabel')}
              </Label>
              <Input id={secretKeyInputId} className="min-h-11 pointer-coarse:min-h-11" type="password" maxLength={300} autoComplete="new-password" value={secretKey} onChange={(e) => setSecretKey(e.target.value)} />
            </div>
          </div>
        )}
      </div>
      {institutions.error && <ErrorText>{errorMessage(institutions.error)}</ErrorText>}
      {institutions.data && institutions.data.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={institutionSelectId} className="text-xs font-normal text-muted-foreground">
              {t('gocardless.bankLabel')}
            </Label>
            <NativeSelect
              id={institutionSelectId}
              className="min-h-11 pointer-coarse:min-h-11"
              value={institutionId}
              onChange={(e) => setInstitutionId(e.target.value)}
            >
              {institutions.data.map((bank) => (
                <NativeSelectOption key={bank.id} value={bank.id}>
                  {bank.bic ? `${bank.name} (${bank.bic})` : bank.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            loading={start.isPending}
            disabled={!institutionId || start.isPending}
            onClick={onStart}
          >
            {t('gocardless.connect')}
          </Button>
          {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
        </div>
      )}
    </div>
  );
}
