// SPDX-License-Identifier: AGPL-3.0-only
// Scoped Social REST API keys management card (/api/v1/social/*, #13453).
// Mirrors eSign API keys settings (#4441): owner/admin create/list/revoke with MFA step-up,
// one-time plaintext ludy_sk_ secret CopyField banner, 4 scope checkboxes, optional channel-set
// restriction multi-select, and expiry presets.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { SocialApiKeyCreateInput, SocialApiKeyRecord, SocialApiKeyScope } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';

type ExpiryPreset = '30d' | '90d' | '365d' | 'none';

function computeExpiresAt(preset: ExpiryPreset): string | null {
  if (preset === 'none') return null;
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 365;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function SocialApiKeysCard({ canManage }: { canManage: boolean }) {
  const t = useTranslations('social.apiKeys');
  const f = useFormat();

  const keysQuery = useQuery({
    ...orpc.social.apiKeys.list.queryOptions({ input: {} }),
    enabled: canManage,
  });
  const setsQuery = useQuery({
    ...orpc.social.channelSets.list.queryOptions({ input: {} }),
    enabled: canManage,
  });

  const [keyName, setKeyName] = useState('');
  const [scopeRead, setScopeRead] = useState(true);
  const [scopeMedia, setScopeMedia] = useState(true);
  const [scopeDraft, setScopeDraft] = useState(true);
  const [scopePublish, setScopePublish] = useState(false);
  const [selectedSetIds, setSelectedSetIds] = useState<string[]>([]);
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('90d');
  const [formError, setFormError] = useState<string | null>(null);
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [pendingCreate, setPendingCreate] = useState<SocialApiKeyCreateInput | null>(null);
  const [revokingKey, setRevokingKey] = useState<SocialApiKeyRecord | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const channelSets = setsQuery.data ?? [];
  const setNamesById = useMemo(
    () => new Map(channelSets.map((set) => [set.id, set.name])),
    [channelSets],
  );

  const refreshKeys = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.social.apiKeys.list.key() });
  };

  const createMutation = useMutation({
    mutationFn: (input: SocialApiKeyCreateInput) => client.social.apiKeys.create(input),
    onSuccess: (res) => {
      setCreatedSecret(res.secret);
      setPendingCreate(null);
      setKeyName('');
      setSelectedSetIds([]);
      setFormError(null);
      refreshKeys();
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (apiKeyId: string) => client.social.apiKeys.revoke({ apiKeyId }),
    onMutate: (apiKeyId) => {
      setRevokingId(apiKeyId);
    },
    onSettled: () => {
      setRevokingId(null);
    },
    onSuccess: () => {
      refreshKeys();
    },
  });

  const toggleChannelSet = (setId: string, checked: boolean) => {
    setSelectedSetIds((prev) => {
      if (checked) return prev.includes(setId) ? prev : [...prev, setId];
      return prev.filter((id) => id !== setId);
    });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || createMutation.isPending) return;
    const trimmed = keyName.trim();
    if (!trimmed) {
      setFormError(t('nameRequired'));
      return;
    }
    const scopes: SocialApiKeyScope[] = [];
    if (scopeRead) scopes.push('social:read');
    if (scopeMedia) scopes.push('social:media');
    if (scopeDraft) scopes.push('social:draft');
    if (scopePublish) scopes.push('social:publish');
    if (scopes.length === 0) {
      setFormError(t('scopeRequired'));
      return;
    }
    setFormError(null);
    const payload: SocialApiKeyCreateInput = {
      name: trimmed,
      scopes,
      ...(selectedSetIds.length > 0 ? { allowedChannelSetIds: selectedSetIds } : {}),
      expiresAt: computeExpiresAt(expiryPreset),
    };
    setPendingCreate(payload);
    createMutation.mutate(payload);
  };

  const items = keysQuery.data?.items ?? [];

  return (
    <div className="space-y-4" data-testid="social-api-keys-section">
      <div>
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
        <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
      </div>

      {!canManage ? (
        <Alert data-testid="social-api-keys-readonly-notice">
          <AlertDescription>{t('memberReadOnlyNotice')}</AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-4">
          {createdSecret ? (
            <Card className="border-field-border" data-testid="social-api-key-secret-banner">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">{t('createdBannerTitle')}</CardTitle>
                <CardDescription>{t('createdBannerHint')}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <CopyField
                    value={createdSecret}
                    label={t('createdBannerTitle')}
                    copyLabel={t('copySecretButton')}
                    copiedLabel={t('copiedSecretToast')}
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    onClick={() => setCreatedSecret(null)}
                    data-testid="social-api-key-dismiss-btn"
                  >
                    {t('dismissSecretButton')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('createCardTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <form className="space-y-4" onSubmit={handleSubmit} data-testid="social-api-key-create-form">
                  <div className="space-y-1.5">
                    <Label htmlFor="social-api-key-name-input">{t('nameLabel')}</Label>
                    <Input
                      id="social-api-key-name-input"
                      className="min-h-11"
                      maxLength={120}
                      placeholder={t('namePlaceholder')}
                      value={keyName}
                      onChange={(e) => setKeyName(e.target.value)}
                      data-testid="social-api-key-name-input"
                    />
                  </div>

                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium">{t('scopesLabel')}</legend>
                    <label
                      htmlFor="social-api-key-scope-read"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="social-api-key-scope-read"
                        checked={scopeRead}
                        onCheckedChange={(checked) => setScopeRead(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="social-api-key-scope-read"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopeReadLabel')}</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeReadHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="social-api-key-scope-media"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="social-api-key-scope-media"
                        checked={scopeMedia}
                        onCheckedChange={(checked) => setScopeMedia(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="social-api-key-scope-media"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopeMediaLabel')}</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeMediaHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="social-api-key-scope-draft"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="social-api-key-scope-draft"
                        checked={scopeDraft}
                        onCheckedChange={(checked) => setScopeDraft(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="social-api-key-scope-draft"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopeDraftLabel')}</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeDraftHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="social-api-key-scope-publish"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="social-api-key-scope-publish"
                        checked={scopePublish}
                        onCheckedChange={(checked) => setScopePublish(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="social-api-key-scope-publish"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium">{t('scopePublishLabel')}</span>
                        <span className="block text-xs text-muted-foreground">{t('scopePublishHint')}</span>
                      </span>
                    </label>
                  </fieldset>

                  {channelSets.length > 0 ? (
                    <fieldset className="space-y-2">
                      <legend className="text-sm font-medium">{t('channelSetsLabel')}</legend>
                      <p className="text-xs text-muted-foreground">{t('channelSetsHint')}</p>
                      <div className="space-y-2" data-testid="social-api-key-channel-sets">
                        {channelSets.map((set) => {
                          const checked = selectedSetIds.includes(set.id);
                          return (
                            <label
                              key={set.id}
                              htmlFor={`social-api-key-set-${set.id}`}
                              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-field-border px-3 py-2"
                            >
                              <Checkbox
                                id={`social-api-key-set-${set.id}`}
                                checked={checked}
                                onCheckedChange={(next) => toggleChannelSet(set.id, Boolean(next))}
                                className="shrink-0"
                                data-testid={`social-api-key-set-${set.id}`}
                              />
                              <span className="min-w-0 flex-1 truncate text-sm font-medium">{set.name}</span>
                              <span className="shrink-0 text-xs text-muted-foreground">
                                {t('channelSetCount', { count: f.number(set.connectionIds.length) })}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                  ) : null}

                  <div className="space-y-1.5">
                    <Label htmlFor="social-api-key-expiry-select">{t('expiryLabel')}</Label>
                    <NativeSelect
                      id="social-api-key-expiry-select"
                      className="min-h-11 w-full"
                      value={expiryPreset}
                      onChange={(e) => setExpiryPreset(e.target.value as ExpiryPreset)}
                      data-testid="social-api-key-expiry-select"
                    >
                      <NativeSelectOption value="30d">{t('expiry30d')}</NativeSelectOption>
                      <NativeSelectOption value="90d">{t('expiry90d')}</NativeSelectOption>
                      <NativeSelectOption value="365d">{t('expiry365d')}</NativeSelectOption>
                      <NativeSelectOption value="none">{t('expiryNone')}</NativeSelectOption>
                    </NativeSelect>
                  </div>

                  {formError ? <ErrorText>{formError}</ErrorText> : null}
                  {createMutation.error && !isStepUpRequired(createMutation.error) ? (
                    <ErrorText>{errorMessage(createMutation.error)}</ErrorText>
                  ) : null}

                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      className="min-h-11"
                      loading={createMutation.isPending}
                      data-testid="social-api-key-create-btn"
                    >
                      {t('createButton')}
                    </Button>
                  </div>
                </form>

                {createMutation.error && isStepUpRequired(createMutation.error) ? (
                  <div data-testid="social-api-key-step-up">
                    <StepUpPrompt
                      enroll={false}
                      action={t('stepUpCreate')}
                      onVerified={() => {
                        if (pendingCreate) createMutation.mutate(pendingCreate);
                      }}
                      onCancel={() => {
                        setPendingCreate(null);
                        createMutation.reset();
                      }}
                    />
                  </div>
                ) : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('listCardTitle')}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {keysQuery.error ? <ErrorText>{errorMessage(keysQuery.error)}</ErrorText> : null}
                {revokeMutation.error ? <ErrorText>{errorMessage(revokeMutation.error)}</ErrorText> : null}

                {items.length === 0 ? (
                  <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
                ) : (
                  <ul className="space-y-3" data-testid="social-api-key-list">
                    {items.map((item) => {
                      const isRevoked = item.revokedAt !== null;
                      const isExpired = !isRevoked && item.expiresAt !== null && Date.parse(item.expiresAt) <= Date.now();
                      const restrictedNames = item.allowedChannelSetIds
                        .map((id) => setNamesById.get(id) ?? id.slice(0, 8))
                        .join(', ');
                      return (
                        <li
                          key={item.id}
                          className="flex flex-col justify-between gap-3 rounded-md border border-field-border p-3 sm:flex-row sm:items-center"
                          data-testid={`social-api-key-row-${item.id}`}
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-sm font-medium">{item.name}</span>
                              <Badge variant={isRevoked || isExpired ? 'secondary' : 'default'}>
                                {isRevoked ? t('revokedBadge') : isExpired ? t('expiredBadge') : t('activeBadge')}
                              </Badge>
                              {item.scopes.map((scope) => (
                                <Badge key={scope} variant="outline" className="font-mono text-xs">
                                  {scope}
                                </Badge>
                              ))}
                            </div>
                            <p className="font-mono text-xs text-muted-foreground">{item.keyPrefix}...</p>
                            <p className="text-xs text-muted-foreground">
                              {item.allowedChannelSetIds.length > 0
                                ? t('restrictedSets', { sets: restrictedNames })
                                : t('allChannels')}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {t('createdOn', { date: f.dateTime(item.createdAt) })}
                              {' · '}
                              {item.lastUsedAt ? t('lastUsedOn', { date: f.dateTime(item.lastUsedAt) }) : t('neverUsed')}
                              {' · '}
                              {item.expiresAt ? t('expiresOn', { date: f.dateTime(item.expiresAt) }) : t('noExpiry')}
                            </p>
                          </div>
                          {!isRevoked ? (
                            <Button
                              type="button"
                              variant="outline"
                              className="min-h-11 shrink-0"
                              loading={revokingId === item.id}
                              onClick={() => setRevokingKey(item)}
                              data-testid={`social-api-key-revoke-btn-${item.id}`}
                            >
                              {t('revokeButton')}
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={revokingKey !== null}
        onOpenChange={(open) => {
          if (!open) setRevokingKey(null);
        }}
        title={t('revokeTitle')}
        description={t('revokeConfirm', { name: revokingKey?.name ?? '', prefix: revokingKey?.keyPrefix ?? '' })}
        confirm={t('revokeButton')}
        destructive
        disabled={revokingId !== null}
        onConfirm={() => {
          if (revokingKey) {
            const targetId = revokingKey.id;
            setRevokingKey(null);
            revokeMutation.mutate(targetId);
          }
        }}
      />
    </div>
  );
}
