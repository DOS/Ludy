// SPDX-License-Identifier: AGPL-3.0-only
// The bank feed card in Settings (ADR-0039 point 3, issue #2099), with the finance module and only where the deployment
// offers a bank feed: owners and admins connect a feed, map each account it lists to a bank account (112) of the books,
// remap or unmap it, and see when each was last synced. Members and viewers only read which accounts are mapped.
// Read-only throughout: a feed brings in bank lines that a person reviews as before, nothing is paid or posted here.
// The server enforces every rule; the screen offers only what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useReducer, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, vietnamToday, type BankFeedAccountView, type LegalEntity } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { DateInput, hasInvalidDate } from '../components/date-input.tsx';
import { ConnectorProbeStatus } from '../components/connector-probe-status.tsx';
import { ConnectGocardlessForm, ConnectPlaidForm, ConnectStripeForm, ConnectWiseForm } from '../components/finance/global-bank-feed-forms.tsx';
import { IntegrationConfigDrawer, IntegrationSummaryCard } from '../components/finance/integration-config-drawer.tsx';
import { ErrorText, FieldError, fieldControl, focusFirstInvalid, LoadError, RowsSkeleton, useFieldErrors } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { serverOrigin } from '../lib/api-base.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { accountLabel, type ChartAccount } from '../lib/accounts.ts';
import { bankAccountChoices, feedAccountRows, feedFromMin, feedProviderName, hasFeedHook, hookAddress, hookReduce, hookViewStart, latestSync, mappedOf, type FeedAccountRow } from '../lib/bank-feeds.ts';
import type { Role } from '../lib/members.ts';

const refreshAccounts = () => queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.accounts.key() });
const refreshConnections = () => queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.connections.key() });
const refreshListed = () => queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.listed.key() });
const refreshHook = () => queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.hook.key() });

type ConnectionStatus = 'active' | 'expired' | 'revoked' | 'error';
interface Connection {
  id: string;
  provider: string;
  displayName: string;
  status: ConnectionStatus;
}

// What this deployment offers to connect (`/api/config` bankFeeds): sandbox, Tingee, SePay, Wise, Stripe, Plaid, and GoCardless.
export interface FeedOffers {
  sandbox: boolean;
  tingee: boolean;
  sepay?: boolean;
  wise?: boolean;
  stripe?: boolean;
  plaid?: boolean;
  gocardless?: boolean;
}

// Tingee: the business's own read credential. The guidance comes first because the permission groups are chosen in
// Tingee's portal, not here: only the account and transaction groups, never payouts, direct debit or refunds. The secret
// is sent once, sealed by the server, and never shown again; the field is cleared as soon as it has been sent.
function ConnectTingeeForm({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const t = useTranslations('bankFeeds');
  const tp = useTranslations('connectorProbe');
  const [clientId, setClientId] = useState('');
  const [secretToken, setSecretToken] = useState('');
  const [name, setName] = useState('');
  const clientIdId = useId();
  const secretId = useId();
  const nameId = useId();
  const fields = useFieldErrors<'clientId' | 'secretToken'>((field) => {
    if (field === 'clientId') return clientId.trim() ? null : t('tingee.clientIdNeeded');
    return secretToken.trim() ? null : t('tingee.secretNeeded');
  });
  // Pre-save probe (#8835): gcTime: 0 so candidate secrets never linger in cache; inputs stay intact on failed probe so the user can fix a typo and re-test.
  const probe = useMutation({
    ...orpc.bankFeeds.testTingee.mutationOptions(),
    gcTime: 0,
  });
  const probeResetRef = useRef(probe.reset);
  probeResetRef.current = probe.reset;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(
    () => () => {
      setClientId('');
      setSecretToken('');
      probeResetRef.current();
      onDirtyChangeRef.current?.(false);
    },
    [],
  );
  useEffect(() => {
    onDirtyChangeRef.current?.(clientId.trim() !== '' || secretToken.trim() !== '' || name.trim() !== '');
  }, [clientId, secretToken, name]);
  const connect = useMutation({
    ...orpc.bankFeeds.connectTingee.mutationOptions({
      onSuccess: async () => {
        setClientId('');
        setName('');
        fields.reset();
        probe.reset();
        await refreshConnections();
      },
      // Whatever the answer, the secret leaves the field: a refused one is typed again, never kept on screen.
      onSettled: () => setSecretToken(''),
    }),
    // The mutation holds the variables it was given: with no cache time it is dropped as soon as nothing watches it, so the secret does not linger in the client's memory.
    gcTime: 0,
  });
  const testConnection = () => {
    if (!clientId.trim() || !secretToken.trim()) return;
    probe.mutate({ clientId: clientId.trim(), secretToken: secretToken.trim() });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['clientId', 'secretToken'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    connect.mutate({ clientId: clientId.trim(), secretToken: secretToken.trim(), ...(name.trim() ? { displayName: name.trim() } : {}) });
  };
  return (
    <form className="accounting-panel-reveal mt-4 space-y-3" onSubmit={submit} aria-label={t('tingee.title')} noValidate>
      <p className="text-xs font-medium text-muted-foreground">{t('tingee.title')}</p>
      <p className="text-xs text-subtle-foreground">{t('tingee.intro')}</p>
      <div className="rounded-md border p-3 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">{t('tingee.guideTitle')}</p>
        <ol className="mt-1 list-decimal space-y-1 pl-4">
          <li>{t('tingee.guideCreate')}</li>
          <li>{t('tingee.guideGroups')}</li>
          <li>{t('tingee.guideNever')}</li>
          <li>{t('tingee.guideSecret')}</li>
        </ol>
      </div>
      <div className="space-y-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={clientIdId} className="text-xs font-normal text-muted-foreground">
            {t('tingee.clientIdLabel')}
          </Label>
          <Input
            {...fieldControl(clientIdId, { error: Boolean(fields.of('clientId')) })}
            className="min-h-11 pointer-coarse:min-h-11"
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            value={clientId}
            onChange={(e) => {
              setClientId(e.target.value);
              fields.edit('clientId');
              probe.reset();
            }}
            onBlur={(e) => fields.blur('clientId', e.target.value)}
          />
          <FieldError id={clientIdId}>{fields.of('clientId')}</FieldError>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={secretId} className="text-xs font-normal text-muted-foreground">
            {t('tingee.secretLabel')}
          </Label>
          <Input
            {...fieldControl(secretId, { error: Boolean(fields.of('secretToken')) })}
            className="min-h-11 pointer-coarse:min-h-11"
            type="password"
            maxLength={200}
            autoComplete="new-password"
            spellCheck={false}
            value={secretToken}
            onChange={(e) => {
              setSecretToken(e.target.value);
              fields.edit('secretToken');
              probe.reset();
            }}
            onBlur={(e) => fields.blur('secretToken', e.target.value)}
          />
          <FieldError id={secretId}>{fields.of('secretToken')}</FieldError>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
            {t('tingee.nameLabel')}
          </Label>
          <Input id={nameId} className="min-h-11 pointer-coarse:min-h-11" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          loading={probe.isPending}
          disabled={!clientId.trim() || !secretToken.trim() || probe.isPending || connect.isPending}
          onClick={testConnection}
          data-testid="tingee-probe-button"
        >
          {probe.isPending ? tp('testing') : tp('button')}
        </Button>
        <Button loading={connect.isPending} type="submit" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
          {t('tingee.connect')}
        </Button>
      </div>
      <ConnectorProbeStatus result={probe.data} error={probe.error} />
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

// SePay (#5492): the business's own API token, and optionally the Secret Key of its webhook. The guidance says what SePay's portal cannot
// do for us: a token has no permission levels, so the form says so and asks for a token made for Ludy alone. Both secrets are sent once, sealed
// by the server and never shown again; the fields are cleared as soon as the call is settled.
function ConnectSepayForm({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const t = useTranslations('bankFeeds');
  const tp = useTranslations('connectorProbe');
  const [apiToken, setApiToken] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [name, setName] = useState('');
  const tokenId = useId();
  const keyId = useId();
  const nameId = useId();
  const fields = useFieldErrors<'apiToken'>(() => (apiToken.trim() ? null : t('sepay.tokenNeeded')));
  // Pre-save probe (#8835): gcTime: 0 so candidate secrets never linger in cache; inputs stay intact on failed probe so the user can fix a typo and re-test.
  const probe = useMutation({
    ...orpc.bankFeeds.testSepay.mutationOptions(),
    gcTime: 0,
  });
  const probeResetRef = useRef(probe.reset);
  probeResetRef.current = probe.reset;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(
    () => () => {
      setApiToken('');
      setWebhookSecret('');
      probeResetRef.current();
      onDirtyChangeRef.current?.(false);
    },
    [],
  );
  useEffect(() => {
    onDirtyChangeRef.current?.(apiToken.trim() !== '' || webhookSecret.trim() !== '' || name.trim() !== '');
  }, [apiToken, webhookSecret, name]);
  const connect = useMutation({
    ...orpc.bankFeeds.connectSepay.mutationOptions({
      onSuccess: async () => {
        setName('');
        fields.reset();
        probe.reset();
        await refreshConnections();
      },
      // Whatever the answer, both secrets leave their fields: a refused one is typed again, never kept on screen.
      onSettled: () => {
        setApiToken('');
        setWebhookSecret('');
      },
    }),
    // The mutation holds the variables it was given: with no cache time it is dropped as soon as nothing watches it, so the secrets do not linger in the client's memory.
    gcTime: 0,
  });
  const testConnection = () => {
    if (!apiToken.trim()) return;
    probe.mutate({
      apiToken: apiToken.trim(),
      ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
    });
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['apiToken'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    connect.mutate({ apiToken: apiToken.trim(), ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}), ...(name.trim() ? { displayName: name.trim() } : {}) });
  };
  return (
    <form className="accounting-panel-reveal mt-4 space-y-3" onSubmit={submit} aria-label={t('sepay.title')} noValidate>
      <p className="text-xs font-medium text-muted-foreground">{t('sepay.title')}</p>
      <p className="text-xs text-subtle-foreground">{t('sepay.intro')}</p>
      <div className="rounded-md border p-3 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">{t('sepay.guideTitle')}</p>
        <ol className="mt-1 list-decimal space-y-1 pl-4">
          <li>{t('sepay.guideCreate')}</li>
          <li>{t('sepay.guideFull')}</li>
          <li>{t('sepay.guideSecret')}</li>
          <li>{t('sepay.guideKey')}</li>
        </ol>
        <p className="mt-2">{t('sepay.guidePlan')}</p>
        <p className="mt-1">{t('sepay.guideRotate')}</p>
      </div>
      <div className="space-y-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={tokenId} className="text-xs font-normal text-muted-foreground">
            {t('sepay.tokenLabel')}
          </Label>
          <Input
            {...fieldControl(tokenId, { error: Boolean(fields.of('apiToken')) })}
            className="min-h-11 pointer-coarse:min-h-11"
            type="password"
            maxLength={200}
            autoComplete="new-password"
            spellCheck={false}
            value={apiToken}
            onChange={(e) => {
              setApiToken(e.target.value);
              fields.edit('apiToken');
              probe.reset();
            }}
            onBlur={(e) => fields.blur('apiToken', e.target.value)}
          />
          <FieldError id={tokenId}>{fields.of('apiToken')}</FieldError>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={keyId} className="text-xs font-normal text-muted-foreground">
            {t('sepay.keyLabel')}
          </Label>
          <Input
            id={keyId}
            className="min-h-11 pointer-coarse:min-h-11"
            type="password"
            maxLength={200}
            autoComplete="new-password"
            spellCheck={false}
            value={webhookSecret}
            onChange={(e) => {
              setWebhookSecret(e.target.value);
              probe.reset();
            }}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
            {t('sepay.nameLabel')}
          </Label>
          <Input id={nameId} className="min-h-11 pointer-coarse:min-h-11" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          loading={probe.isPending}
          disabled={!apiToken.trim() || probe.isPending || connect.isPending}
          onClick={testConnection}
          data-testid="sepay-probe-button"
        >
          {probe.isPending ? tp('testing') : tp('button')}
        </Button>
        <Button loading={connect.isPending} type="submit" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
          {t('sepay.connect')}
        </Button>
      </div>
      <ConnectorProbeStatus result={probe.data} error={probe.error} />
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

function ConnectForm({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const t = useTranslations('bankFeeds');
  const [name, setName] = useState('');
  const nameId = useId();
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(name.trim() !== '');
  }, [name]);
  useEffect(() => () => onDirtyChangeRef.current?.(false), []);
  const fields = useFieldErrors<'name'>(() => (name.trim() ? null : t('nameNeeded')));
  const connect = useMutation(
    orpc.bankFeeds.connectSandbox.mutationOptions({
      onSuccess: async () => {
        setName('');
        fields.reset();
        await refreshConnections();
      },
    }),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!fields.checkAll(['name'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    connect.mutate({ displayName: name.trim() });
  };
  return (
    <form className="accounting-panel-reveal mt-4 space-y-2" onSubmit={submit} aria-label={t('connectTitle')} noValidate>
      <p className="text-xs font-medium text-muted-foreground">{t('connectTitle')}</p>
      <p className="text-xs text-subtle-foreground">{t('testNote')}</p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-48 flex-1 flex-col gap-1">
          <Label htmlFor={nameId} className="text-xs font-normal text-muted-foreground">
            {t('nameLabel')}
          </Label>
          <Input
            {...fieldControl(nameId, { error: Boolean(fields.of('name')) })}
            className="min-h-11 md:min-h-8 pointer-coarse:min-h-11"
            maxLength={200}
            placeholder={t('namePlaceholder')}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              fields.edit('name');
            }}
            onBlur={(e) => fields.blur('name', e.target.value)}
          />
        </div>
        <Button loading={connect.isPending} type="submit" variant="outline" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
          {t('connect')}
        </Button>
      </div>
      <FieldError id={nameId}>{fields.of('name')}</FieldError>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
    </form>
  );
}

function LastSynced({ account }: { account: BankFeedAccountView }) {
  const t = useTranslations('bankFeeds');
  const f = useFormat();
  return <>{account.lastSyncedAt ? t('syncedAt', { when: f.dateTime(account.lastSyncedAt) }) : t('neverSynced')}</>;
}

// Why the last pull of an account stopped, in one plain sentence per kind (#4244). It draws nothing after a good pull
// (the server clears the reason in the same transaction) or before any pull. `item` is 1-based; the sentence never
// carries the bank's own text.
function PullReason({ account }: { account: BankFeedAccountView }) {
  const t = useTranslations('bankFeeds');
  const last = account.lastPull;
  if (!last || last.outcome === 'ok') return null;
  return (
    <p className="text-xs text-warning" role="status">
      {last.outcome === 'bad_page' && last.item !== null ? t('pullReason.bad_page_item', { item: String(last.item) }) : t(`pullReason.${last.outcome}`)}
    </p>
  );
}

// One account the connection lists (or a mapped one it no longer lists): where its lines go, and the form to choose
// that. The legal entity is chosen only by an org with more than one, and stays with a mapping once made: another one
// takes an unmap first (the server refuses otherwise).
function AccountRow({
  connection,
  row,
  bankAccounts,
  entities,
  international,
  onDirtyChange,
}: {
  connection: Connection;
  row: FeedAccountRow;
  bankAccounts: readonly ChartAccount[];
  entities: readonly LegalEntity[];
  international?: boolean | undefined;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useTranslations('bankFeeds');
  const f = useFormat();
  const mapped = row.mapped;
  const defaultEntity = entities.find((e) => e.isDefault) ?? entities[0];
  const initialBankAccount = mapped?.bankAccount ?? '';
  const initialLegalEntityId = mapped?.legalEntityId ?? defaultEntity?.id ?? '';
  const initialFeedFrom = mapped?.feedFrom ?? '';
  const [bankAccount, setBankAccount] = useState(initialBankAccount);
  const [legalEntityId, setLegalEntityId] = useState(initialLegalEntityId);
  const [feedFrom, setFeedFrom] = useState(initialFeedFrom);
  const isDirty =
    bankAccount !== initialBankAccount ||
    legalEntityId !== initialLegalEntityId ||
    feedFrom !== initialFeedFrom;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);
  useEffect(() => () => {
    onDirtyChangeRef.current?.(false);
  }, []);
  const bankId = useId();
  const entityId = useId();
  const feedFromId = useId();
  const fields = useFieldErrors<'bankAccount'>(() => (bankAccount ? null : t('bankAccountNeeded')));
  const several = entities.length > 1;
  const switchedEntity =
    several && Boolean(international) && Boolean(legalEntityId) && legalEntityId !== defaultEntity?.id;
  const entityChart = useQuery({
    ...orpc.accounts.list.queryOptions({ input: { legalEntityId } }),
    enabled: switchedEntity,
  });
  const effectiveAccounts = switchedEntity ? (entityChart.data ?? []) : bankAccounts;
  const choices = bankAccountChoices(
    effectiveAccounts,
    mapped?.bankAccount,
    international !== undefined ? { international } : undefined,
  );
  const map = useMutation(orpc.bankFeeds.map.mutationOptions({ onSuccess: () => refreshAccounts() }));
  const unmap = useMutation(
    orpc.bankFeeds.unmap.mutationOptions({
      onSuccess: async () => {
        setBankAccount('');
        await Promise.all([refreshAccounts(), refreshConnections()]);
      },
    }),
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // A half-typed or out-of-range day never reaches the server as the old one: this form is `noValidate`, so it asks (#3649).
    if (hasInvalidDate(event.currentTarget)) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    if (!fields.checkAll(['bankAccount'])) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    map.mutate({
      connectionId: connection.id,
      externalAccountId: row.externalAccountId,
      bankAccount,
      feedFrom: feedFrom || null,
      ...(several && legalEntityId ? { legalEntityId } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };
  const active = connection.status === 'active';
  const revoked = connection.status === 'revoked';
  return (
    <li className="py-3 text-sm">
      <p className="flex flex-wrap items-center gap-2 text-foreground">
        <span className="truncate">{row.displayName}</span>
        {row.displayName !== row.externalAccountId && <span className="font-mono text-xs text-subtle-foreground">{row.externalAccountId}</span>}
      </p>
      {mapped && (
        <p className="text-xs text-subtle-foreground">
          {t('mappedTo', { account: mapped.bankAccount })} · <LastSynced account={mapped} />
          {mapped.feedFrom && ` · ${t('feedFromOn', { date: f.date(mapped.feedFrom) })}`}
        </p>
      )}
      {mapped && <PullReason account={mapped} />}
      {/* Expired connections already show expiredHint and have their listed cache pruned, so gone only applies to non-revoked, non-expired connections where the bank truly stopped listing the account. */}
      {row.gone && !revoked && connection.status !== 'expired' && (
        <p className="text-xs text-warning" role="status">
          {t('gone')}
        </p>
      )}
      {!row.gone && !revoked && (
        <form className="mt-2 space-y-2" onSubmit={submit} aria-label={t('mapForm', { name: row.displayName })} noValidate>
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={feedFromId} className="text-xs font-normal text-muted-foreground">
              {t('feedFromLabel')}
            </Label>
            <DateInput id={feedFromId} min={feedFromMin(connection.provider, mapped)} className="w-44" inputClassName="min-h-11 pointer-coarse:min-h-11" aria-describedby={`${feedFromId}-hint`} value={feedFrom} disabled={!active || mapped?.feedFromEarliest === null} onChange={setFeedFrom} />
          </div>
          <p id={`${feedFromId}-hint`} className="text-xs text-subtle-foreground">
            {t('feedFromHint')}
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex min-w-48 flex-1 flex-col gap-1">
              <Label htmlFor={bankId} className="text-xs font-normal text-muted-foreground">
                {t('bankAccount')}
              </Label>
              <NativeSelect
                {...fieldControl(bankId, { error: Boolean(fields.of('bankAccount')) })}
                className="w-full min-h-11 [&_select]:min-h-11 pointer-coarse:[&_select]:min-h-11"
                value={bankAccount}
                disabled={!active}
                onChange={(e) => {
                  setBankAccount(e.target.value);
                  fields.edit('bankAccount');
                }}
              >
                <NativeSelectOption value="">{t('chooseBankAccount')}</NativeSelectOption>
                {choices.map((a) => (
                  <NativeSelectOption key={a.code} value={a.code}>
                    {accountLabel(a)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            {several && (
              <div className="flex min-w-40 flex-col gap-1">
                <Label htmlFor={entityId} className="text-xs font-normal text-muted-foreground">
                  {t('legalEntity')}
                </Label>
                <NativeSelect
                  id={entityId}
                  className="w-full min-h-11 [&_select]:min-h-11 pointer-coarse:[&_select]:min-h-11"
                  value={legalEntityId}
                  disabled={!active || Boolean(mapped)}
                  title={mapped ? t('entityLocked') : undefined}
                  onChange={(e) => {
                    setLegalEntityId(e.target.value);
                    if (international) setBankAccount('');
                  }}
                >
                  {entities.map((e) => (
                    <NativeSelectOption key={e.id} value={e.id}>
                      {e.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <Button loading={map.isPending} type="submit" variant="outline" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={!active || map.isPending}>
              {mapped ? t('remap') : t('map')}
            </Button>
          </div>
          <FieldError id={bankId}>{fields.of('bankAccount')}</FieldError>
          {switchedEntity && entityChart.error && !entityChart.data ? (
            <LoadError error={entityChart.error} refetch={entityChart.refetch} isFetching={entityChart.isFetching} />
          ) : (
            choices.length === 0 &&
            !entityChart.isLoading && (
              <p className="text-xs text-subtle-foreground">
                {international ? t('noBankAccountsIntl') : t('noBankAccounts')}
              </p>
            )
          )}
        </form>
      )}
      {mapped && (
        <Button
          loading={unmap.isPending}
          type="button"
          variant="ghost"
          size="sm"
          className="mt-1 min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => unmap.mutate({ feedAccountId: mapped.id, idempotencyKey: crypto.randomUUID() })}
          aria-label={t('unmapOf', { name: row.displayName })}
        >
          {t('unmap')}
        </Button>
      )}
      {(map.error || unmap.error) && <ErrorText>{errorMessage(map.error ?? unmap.error)}</ErrorText>}
    </li>
  );
}

// The webhook of a hosted feed (Tingee #4204, SePay #5492): the address to paste in the business's provider portal, made by the server and shown once. The key
// lives only in this component's state: it is not in a query key, a URL or storage. It is read in the call's own onSuccess and the
// mutation is reset at once, so the answer (key included) is not kept in the mutation cache or the observer; hiding the address,
// starting another rotation or leaving the card discards what is left. Replacing the address stops the old one at once, so it
// takes a second click. The status read never carries the key.
function HookBlock({
  connection,
  mapped,
  onOneTimeSecretVisibleChange,
}: {
  connection: Connection;
  mapped: readonly BankFeedAccountView[];
  onOneTimeSecretVisibleChange?: (visible: boolean) => void;
}) {
  const t = useTranslations('bankFeeds.hook');
  const f = useFormat();
  const [view, dispatch] = useReducer(hookReduce, hookViewStart);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const status = useQuery(orpc.bankFeeds.hook.queryOptions({ input: { connectionId: connection.id } }));
  const make = useMutation({
    ...orpc.bankFeeds.hookSet.mutationOptions({
      // Whatever the outcome (even one the page is gone for), the status is read again: a key made but never seen, or an old one that stopped, shows there.
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.bankFeeds.hook.key() }),
    }),
    // The mutation holds its answer, the key included: with no cache time it is dropped as soon as nothing watches it.
    gcTime: 0,
  });
  const onOneTimeSecretRef = useRef(onOneTimeSecretVisibleChange);
  onOneTimeSecretRef.current = onOneTimeSecretVisibleChange;
  useEffect(() => {
    if (view.address !== null) inputRef.current?.focus();
    onOneTimeSecretRef.current?.(make.isPending || view.address !== null);
  }, [make.isPending, view.address]);
  useEffect(() => () => onOneTimeSecretRef.current?.(false), []);
  useEffect(() => {
    if (view.confirming) confirmRef.current?.focus();
  }, [view.confirming]);
  useEffect(() => {
    if (returnFocus.current && !view.confirming && view.address === null) {
      returnFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [view]);
  const run = () => {
    dispatch({ type: 'start' });
    setCopied(null);
    make.reset();
    make.mutate(
      { connectionId: connection.id },
      {
        onSuccess: (made) => {
          dispatch({ type: 'made', address: hookAddress(serverOrigin(), made.provider, made.key), created: made.created });
          make.reset();
        },
      },
    );
  };
  const hide = () => {
    returnFocus.current = true;
    setCopied(null);
    make.reset();
    dispatch({ type: 'hide' });
  };
  const cancel = () => {
    returnFocus.current = true;
    make.reset();
    dispatch({ type: 'cancel' });
  };
  const hook = status.data;
  const provider = feedProviderName(connection.provider);
  const lastPull = latestSync(mapped);
  return (
    <section className="accounting-panel-reveal mt-3 space-y-2 rounded-md border p-3" aria-label={t('title')}>
      <p className="text-xs font-medium text-muted-foreground">{t('title')}</p>
      <p className="text-xs text-subtle-foreground">{t('intro', { provider })}</p>
      {connection.provider === 'bank_sepay' && <p className="text-xs text-subtle-foreground">{t('sepayKey')}</p>}
      {status.error && !status.data && <LoadError error={status.error} refetch={status.refetch} isFetching={status.isFetching} />}
      {hook && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {hook.exists ? (
            <>
              {hook.createdAt && <li>{t('createdAt', { when: f.dateTime(hook.createdAt) })}</li>}
              {hook.rotatedAt && <li>{t('rotatedAt', { when: f.dateTime(hook.rotatedAt) })}</li>}
              <li>{hook.lastSeenAt ? t('lastSeen', { provider, when: f.dateTime(hook.lastSeenAt) }) : t('noNotice', { provider })}</li>
              <li>{t('rejected', { count: String(hook.rejectedCount) })}</li>
            </>
          ) : (
            <li>{t('none')}</li>
          )}
          <li>{lastPull ? t('lastPull', { when: f.dateTime(lastPull) }) : t('noPull')}</li>
        </ul>
      )}
      {hook?.stopped && (
        <p className="text-xs text-warning" role="alert">
          {t('stopped', { provider })}
        </p>
      )}
      {/* Always drawn, empty until the address appears, so a screen reader announces its arrival. */}
      <p className="text-xs text-foreground" role="status" aria-live="polite">
        {view.address !== null ? t('shownOnce') : ''}
      </p>
      {view.address !== null && (
        <div className="accounting-panel-reveal space-y-2 rounded-md bg-muted p-2">
          {view.replaced && <p className="text-xs text-warning">{t('replacedExisting', { provider })}</p>}
          <CopyField
            value={view.address}
            inputRef={inputRef}
            inputAriaLabel={t('addressLabel')}
            inputClassName="min-h-11 pointer-coarse:min-h-11 bg-background"
            buttonClassName="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            copyLabel={t('copy')}
            copiedLabel={t('copied')}
            onCopied={() => setCopied('yes')}
            onCopyError={() => setCopied('failed')}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={hide}>
              {t('close')}
            </Button>
          </div>
        </div>
      )}
      <p className="text-xs text-subtle-foreground" role="status" aria-live="polite">
        {copied === 'yes' ? t('copied') : copied === 'failed' ? t('copyFailed') : ''}
      </p>
      {view.confirming ? (
        <div className="accounting-panel-reveal space-y-2">
          <p className="text-xs text-warning" role="alert">
            {t('warnRotate', { provider })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button ref={confirmRef} loading={make.isPending} type="button" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={run}>
              {t('confirmRotate')}
            </Button>
            <Button type="button" variant="ghost" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={make.isPending} onClick={cancel}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      ) : (
        hook && (
          <Button ref={triggerRef} loading={make.isPending} type="button" variant="outline" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => (hook.exists ? dispatch({ type: 'ask' }) : run())}>
            {hook.exists ? t('rotate') : t('create')}
          </Button>
        )
      )}
      {make.error && (
        <ErrorText>
          {errorMessage(make.error)}
          {hook?.exists ? ` ${t('rotateFailed')}` : ''}
        </ErrorText>
      )}
    </section>
  );
}

function ConnectionItem({
  connection,
  mapped,
  bankAccounts,
  entities,
  international,
  onOneTimeSecretChange,
  onAccountDirtyChange,
}: {
  connection: Connection;
  mapped: readonly BankFeedAccountView[];
  bankAccounts: readonly ChartAccount[];
  entities: readonly LegalEntity[];
  international?: boolean | undefined;
  onOneTimeSecretChange?: (connectionId: string, visible: boolean) => void;
  onAccountDirtyChange?: (sourceKey: string, dirty: boolean) => void;
}) {
  const t = useTranslations('bankFeeds');
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const disconnectConfirmId = useId();
  const disconnectTriggerRef = useRef<HTMLButtonElement>(null);
  const confirmDisconnectRef = useRef<HTMLButtonElement>(null);
  const returnDisconnectFocus = useRef(false);
  const disconnect = useMutation(
    orpc.bankFeeds.disconnect.mutationOptions({
      onSuccess: async () => {
        returnDisconnectFocus.current = false;
        try {
          await Promise.all([refreshConnections(), refreshAccounts(), refreshListed(), refreshHook()]);
        } finally {
          setConfirmingDisconnect(false);
        }
      },
    }),
  );
  useEffect(() => {
    if (confirmingDisconnect) {
      confirmDisconnectRef.current?.focus();
    } else if (returnDisconnectFocus.current) {
      returnDisconnectFocus.current = false;
      disconnectTriggerRef.current?.focus();
    }
  }, [confirmingDisconnect]);
  const askDisconnect = () => {
    disconnect.reset();
    setConfirmingDisconnect(true);
  };
  const cancelDisconnect = () => {
    returnDisconnectFocus.current = true;
    disconnect.reset();
    setConfirmingDisconnect(false);
  };
  // The accounts the worker listed: none right after connecting, until the first sync, so ask again while it is empty.
  const listed = useQuery({
    ...orpc.bankFeeds.listed.queryOptions({ input: { connectionId: connection.id } }),
    // Every 5 seconds for two minutes: a listing that stays empty is the provider's answer, not a sync still to come.
    refetchInterval: (query) => (connection.status === 'active' && query.state.data?.length === 0 && query.state.dataUpdateCount + query.state.errorUpdateCount < 24 ? 5000 : false),
  });
  const rows = feedAccountRows(listed.data ?? null, mapped);
  const visibleRows = connection.status === 'revoked' ? rows.filter((r) => r.mapped !== null) : rows;
  return (
    <li className="py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="truncate font-medium text-foreground">{connection.displayName}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={connection.status === 'active' ? 'brand' : 'secondary'} className="accounting-status-badge">{t(`status.${connection.status}`)}</Badge>
          {connection.status !== 'revoked' && !confirmingDisconnect && (
            <Button
              ref={disconnectTriggerRef}
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t('disconnectOf', { name: connection.displayName })}
              onClick={askDisconnect}
            >
              {t('disconnect')}
            </Button>
          )}
        </div>
      </div>
      {connection.status !== 'revoked' && confirmingDisconnect && (
        <div
          className="accounting-panel-reveal mt-2 space-y-2 rounded-md border p-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          role="alertdialog"
          tabIndex={-1}
          aria-label={t('disconnectOf', { name: connection.displayName })}
          aria-describedby={disconnectConfirmId}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !disconnect.isPending) cancelDisconnect();
          }}
        >
          <div id={disconnectConfirmId} className="space-y-1 text-xs text-muted-foreground">
            <p>{t('disconnectConfirm', { name: connection.displayName })}</p>
            {hasFeedHook(connection.provider) && <p>{t('disconnectConfirmHook', { provider: feedProviderName(connection.provider) })}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              ref={confirmDisconnectRef}
              loading={disconnect.isPending}
              disabled={disconnect.isPending}
              type="button"
              variant="destructive"
              size="sm"
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => disconnect.mutate({ connectionId: connection.id, idempotencyKey: crypto.randomUUID() })}
            >
              {t('disconnectYes')}
            </Button>
            <Button type="button" variant="ghost" size="sm" className="min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" disabled={disconnect.isPending} onClick={cancelDisconnect}>
              {t('disconnectCancel')}
            </Button>
          </div>
          {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
        </div>
      )}
      {connection.status === 'expired' && (
        <p className="mt-1 text-xs text-warning" role="status">
          {t('expiredHint')}
        </p>
      )}
      {connection.status === 'revoked' && (
        <p className="mt-1 text-xs text-warning" role="status">
          {t('revokedHint')}
        </p>
      )}
      {connection.status === 'error' && (
        <p className="mt-1 text-xs text-warning" role="status">
          {t('errorHint')}
        </p>
      )}
      {hasFeedHook(connection.provider) && connection.status === 'active' && (
        <HookBlock
          connection={connection}
          mapped={mapped}
          onOneTimeSecretVisibleChange={(visible) => onOneTimeSecretChange?.(connection.id, visible)}
        />
      )}
      {listed.error && !listed.data && <LoadError error={listed.error} refetch={listed.refetch} isFetching={listed.isFetching} />}
      {listed.isLoading ? (
        <RowsSkeleton className="accounting-shimmer" />
      ) : visibleRows.length === 0 ? (
        connection.status === 'active' ? (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <p className="text-xs text-subtle-foreground">{t('waiting')}</p>
            <Button type="button" variant="ghost" size="sm" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => void listed.refetch()}>
              {t('refresh')}
            </Button>
          </div>
        ) : null
      ) : (
        <ul className="mt-1 divide-y">
          {visibleRows.map((row) => (
            // Keyed by the mapping too, so the form starts from a mapping made or removed since.
            <AccountRow
              key={`${row.externalAccountId}:${row.mapped?.id ?? ''}:${row.mapped?.bankAccount ?? ''}:${row.mapped?.feedFrom ?? ''}`}
              connection={connection}
              row={row}
              bankAccounts={bankAccounts}
              entities={entities}
              international={international}
              onDirtyChange={(dirty) => onAccountDirtyChange?.(`map:${connection.id}:${row.externalAccountId}`, dirty)}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

// What a member or viewer sees: which accounts bring in transactions, when each was last synced, and any cut-over day.
function ReadOnlyList({ accounts }: { accounts: readonly BankFeedAccountView[] }) {
  const t = useTranslations('bankFeeds');
  const f = useFormat();
  return (
    <Card className="accounting-entry-reveal block p-4" role="region" aria-label={t('title')}>
      <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
      <p className="mt-2 text-sm text-muted-foreground">{t('readOnlyIntro')}</p>
      <div className="accounting-table-region">
        <ul className="mt-3 divide-y">
          {accounts.map((a) => (
            <li key={a.id} className="py-2 text-sm">
              <p className="flex flex-wrap items-center gap-2 text-foreground">
                <span>{a.connectionName}</span>
                {a.connectionStatus !== 'active' && <Badge variant="secondary" className="accounting-status-badge">{t(`status.${a.connectionStatus}`)}</Badge>}
              </p>
              <p className="text-xs text-subtle-foreground">
                {t('mappedTo', { account: a.bankAccount })} · <LastSynced account={a} />
                {a.feedFrom && ` · ${t('feedFromOn', { date: f.date(a.feedFrom) })}`}
              </p>
              <PullReason account={a} />
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}

// The caller draws it only when the deployment offers a bank feed (lib/bank-feeds.ts bankFeedOffered).
export function BankFeedsCard({
  role,
  offers = { sandbox: true, tingee: false },
  isGlobal,
  orgSlug,
  layout = 'drawer',
}: {
  role: Role;
  offers?: FeedOffers;
  isGlobal?: boolean | undefined;
  orgSlug?: string | undefined;
  layout?: 'drawer' | 'inline';
}) {
  const t = useTranslations('bankFeeds');
  const tDrawer = useTranslations('integrationsHub.drawer');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dirtySources, setDirtySources] = useState<ReadonlySet<string>>(() => new Set());
  const setDirtySource = (key: string, dirty: boolean) => {
    setDirtySources((prev) => {
      const has = prev.has(key);
      if (has === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const todayYmd = vietnamToday();
  const canManage = role === 'owner' || role === 'admin';
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: canManage });
  const orgMatchesSlug =
    orgSlug === undefined || org.data?.slug === undefined || org.data.slug === orgSlug;
  const isGlobalOrg =
    isGlobal !== undefined
      ? isGlobal && orgMatchesSlug
      : Boolean(org.data && orgMatchesSlug && isGlobalPack(org.data));
  // A mapped account is pulled by the worker a moment after it is mapped, so ask again for two minutes while one has not
  // been synced yet; later changes show on the next visit or when the window is focused again.
  const accounts = useQuery({
    ...orpc.bankFeeds.accounts.queryOptions(),
    refetchInterval: (query) => (query.state.data?.some((a) => a.lastSyncedAt === null && a.connectionStatus === 'active') && query.state.dataUpdateCount + query.state.errorUpdateCount < 24
        ? 5000
        : false),
  });
  const connections = useQuery({ ...orpc.bankFeeds.connections.queryOptions(), enabled: canManage && orgMatchesSlug });
  const entities = useQuery({ ...orpc.legalEntities.list.queryOptions(), enabled: canManage && orgMatchesSlug });
  const defaultEntity = (entities.data ?? []).find((e) => e.isDefault) ?? entities.data?.[0];
  const explicitInternational =
    orgMatchesSlug && (isGlobal !== undefined || org.data !== undefined)
      ? isGlobalOrg
      : undefined;
  const chart = useQuery({
    ...(isGlobalOrg
      ? orpc.accounts.list.queryOptions({
          input: defaultEntity?.id ? { legalEntityId: defaultEntity.id } : { date: todayYmd },
        })
      : orpc.accounts.list.queryOptions()),
    enabled: canManage && orgMatchesSlug && (!isGlobalOrg || !entities.isLoading),
  });
  if (!canManage) {
    // Nothing to change and nothing mapped: nothing to show. A read that failed is not "nothing mapped": say so.
    if (accounts.data) return accounts.data.length > 0 ? <ReadOnlyList accounts={accounts.data} /> : null;
    return accounts.error ? (
      <Card className="block p-4" role="region" aria-label={t('title')}>
        <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
        <LoadError error={accounts.error} refetch={accounts.refetch} isFetching={accounts.isFetching} />
      </Card>
    ) : null;
  }
  // The rows start their forms from the chart and the entities, so wait for both.
  const scopedConnections = orgMatchesSlug ? (connections.data ?? []) : [];
  const scopedAccounts = orgMatchesSlug ? (accounts.data ?? []) : [];
  const scopedChart = orgMatchesSlug ? (chart.data ?? []) : [];
  const scopedEntities = orgMatchesSlug ? (entities.data ?? []) : [];
  const loading = !orgMatchesSlug || connections.isLoading || accounts.isLoading || chart.isLoading || entities.isLoading;
  const failure = connections.error ?? accounts.error ?? chart.error ?? entities.error;
  // Read again only what failed, so the retry does not refetch what is already shown.
  const refetchAll = () => Promise.all([connections, accounts, chart, entities].filter((q) => q.error).map((q) => q.refetch()));
  const needsAttention = (c: Connection) =>
    c.status !== 'active' ||
    mappedOf(scopedAccounts, c.id).some((a) => a.lastPull !== null && a.lastPull.outcome !== 'ok');
  const attentionCount = scopedConnections.filter(needsAttention).length;
  const activeCount = scopedConnections.filter((c) => !needsAttention(c)).length;
  const summaryStatusLabel = loading
    ? undefined
    : failure
      ? tDrawer('loadErrorStatus')
      : attentionCount > 0
        ? tDrawer('attentionSummary', { count: String(attentionCount) })
        : activeCount > 0
          ? tDrawer('connectedSummary', { count: String(activeCount) })
          : tDrawer('disconnectedSummary');
  const summaryStatusVariant = failure
    ? 'destructive'
    : attentionCount > 0
      ? 'warning'
      : activeCount > 0
        ? 'success'
        : 'secondary';
  const body = (
    <>
      <p className="sr-only" role="status" aria-live="polite" data-testid="bank-feeds-live-status">
        {failure ? '' : loading ? t('title') : `${t('title')}: ${scopedConnections.length}`}
      </p>
      {loading ? (
        <div aria-busy="true" className="accounting-shimmer" data-testid="bank-feeds-skeleton">
          <RowsSkeleton />
        </div>
      ) : failure ? (
        <LoadError error={failure} refetch={refetchAll} isFetching={connections.isFetching || accounts.isFetching || chart.isFetching || entities.isFetching} />
      ) : (
        <div className="accounting-entry-reveal">
          {scopedConnections.length === 0 ? (
            <p className="mt-3 text-sm text-subtle-foreground">{t('noConnections')}</p>
          ) : (
            <div className="accounting-table-region">
              <ul className="mt-3 divide-y">
                {scopedConnections.map((c) => (
                  <ConnectionItem
                    key={c.id}
                    connection={c}
                    mapped={mappedOf(scopedAccounts, c.id)}
                    bankAccounts={scopedChart}
                    entities={scopedEntities}
                    international={explicitInternational}
                    onOneTimeSecretChange={(connectionId, visible) => setDirtySource(`hook:${connectionId}`, visible)}
                    onAccountDirtyChange={setDirtySource}
                  />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {/* It needs only the connect call, so it stays when a read above failed. */}
      {!loading && offers.tingee && <ConnectTingeeForm onDirtyChange={(d) => setDirtySource('tingee', d)} />}
      {!loading && offers.sepay && <ConnectSepayForm onDirtyChange={(d) => setDirtySource('sepay', d)} />}
      {!loading && offers.wise && <ConnectWiseForm onDirtyChange={(d) => setDirtySource('wise', d)} />}
      {!loading && offers.stripe && <ConnectStripeForm onDirtyChange={(d) => setDirtySource('stripe', d)} />}
      {!loading && offers.plaid && <ConnectPlaidForm onDirtyChange={(d) => setDirtySource('plaid', d)} />}
      {!loading && offers.gocardless && <ConnectGocardlessForm orgSlug={orgSlug} />}
      {!loading && offers.sandbox && <ConnectForm onDirtyChange={(d) => setDirtySource('sandbox', d)} />}
    </>
  );

  if (layout === 'inline') {
    return (
      <Card className="block p-4" role="region" aria-label={t('title')}>
        <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
        <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
        {body}
      </Card>
    );
  }

  return (
    <>
      <IntegrationSummaryCard
        role="region"
        ariaLabel={t('title')}
        testId="bank-feeds-summary-card"
        triggerTestId="bank-feeds-open-drawer"
        title={t('title')}
        description={failure ? errorMessage(failure) : t('intro')}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        meta={!failure && scopedConnections.length > 0 ? <span>{scopedConnections.map((c) => c.displayName).join(' · ')}</span> : undefined}
        actionLabel={tDrawer('configure')}
        actionVariant={failure || attentionCount > 0 ? 'default' : activeCount > 0 ? 'outline' : 'default'}
        onOpen={() => setDrawerOpen(true)}
      />
      <IntegrationConfigDrawer
        open={drawerOpen}
        onClose={() => {
          setDirtySources(new Set());
          setDrawerOpen(false);
        }}
        title={t('title')}
        description={t('intro')}
        statusLabel={summaryStatusLabel}
        statusVariant={summaryStatusVariant}
        closeLabel={tDrawer('closeLabel')}
        dirty={dirtySources.size > 0}
        dirtyGuardTitle={tDrawer('dirtyTitle')}
        dirtyDiscardLabel={tDrawer('dirtyDiscard')}
        dirtyKeepEditingLabel={tDrawer('dirtyKeep')}
        size="xl"
        testId="bank-feeds-config-drawer"
      >
        {body}
      </IntegrationConfigDrawer>
    </>
  );
}
