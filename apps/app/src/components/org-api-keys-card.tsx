// SPDX-License-Identifier: AGPL-3.0-only
// Unified organization API keys management card (ludy_kernel.api_key, #10368).
// Owners and admins create scoped keys (MFA step-up required), copy the secret once,
// view dynamic PUBLIC_URL/origin-based API examples (zero hardcoded brand domains),
// and revoke keys with confirmation. Works completely with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { OrgApiKeyGraceWindow, OrgApiKeyRecord, OrgApiKeyScope } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { serverOrigin } from '../lib/api-base.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

export type OrgApiKeyExpiryPreset = 'none' | '30d' | '90d' | '365d';

const EXPIRING_SOON_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export interface OrgApiKeyRotatedBannerMeta {
  previousExpiresAt: string | null;
  previousRevokedAt: string | null;
}

export function computeOrgApiKeyExpiresAt(preset: OrgApiKeyExpiryPreset, nowMs = Date.now()): string | null {
  if (preset === 'none') return null;
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 365;
  return new Date(nowMs + days * 24 * 60 * 60 * 1000).toISOString();
}

export function buildEmailApiCurlExample(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return [
    `curl -X POST "${cleanOrigin}/api/v1/email/send" \\`,
    '  -H "Authorization: Bearer $LUDY_API_KEY" \\',
    '  -H "Idempotency-Key: order-1001" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"to":"customer@example.com","templateSlug":"order-receipt","variables":{"order_id":"1001"}}\'',
  ].join('\n');
}

export interface OrgApiKeysViewProps {
  role: string | null | undefined;
  items: readonly OrgApiKeyRecord[];
  createdSecret: string | null;
  rotatedBannerMeta?: OrgApiKeyRotatedBannerMeta | null;
  creating?: boolean;
  rotatingId?: string | null;
  revokingId?: string | null;
  createError?: unknown;
  rotateError?: unknown;
  apiOrigin?: string;
  onCreate: (input: { name: string; scopes: OrgApiKeyScope[]; expiresAt: string | null }) => void;
  onRotate?: (input: { apiKeyId: string; graceWindow: OrgApiKeyGraceWindow; expiresAt: string | null }) => void;
  onStepUpVerified?: () => void;
  onStepUpCancel?: () => void;
  onRotateStepUpVerified?: () => void;
  onRotateStepUpCancel?: () => void;
  onDismissSecret: () => void;
  onCopySecret?: (secret: string) => void;
  onRevoke: (apiKeyId: string) => void;
}

export function OrgApiKeysView({
  role,
  items,
  createdSecret,
  rotatedBannerMeta = null,
  creating = false,
  rotatingId = null,
  revokingId = null,
  createError = null,
  rotateError = null,
  apiOrigin,
  onCreate,
  onRotate,
  onStepUpVerified,
  onStepUpCancel,
  onRotateStepUpVerified,
  onRotateStepUpCancel,
  onDismissSecret,
  onCopySecret,
  onRevoke,
}: OrgApiKeysViewProps) {
  const t = useTranslations('settings.apiKeys');
  const common = useTranslations('common');
  const f = useFormat();
  const canManage = role === 'owner' || role === 'admin';

  const [keyName, setKeyName] = useState('');
  const [scopeEmailSend, setScopeEmailSend] = useState(true);
  const [scopeEmailRead, setScopeEmailRead] = useState(true);
  const [scopeEmailContacts, setScopeEmailContacts] = useState(false);
  const [expiryPreset, setExpiryPreset] = useState<OrgApiKeyExpiryPreset>('90d');
  const [formError, setFormError] = useState<string | null>(null);
  const [revokingKey, setRevokingKey] = useState<OrgApiKeyRecord | null>(null);
  const [rotatingKey, setRotatingKey] = useState<OrgApiKeyRecord | null>(null);
  const [rotateGraceWindow, setRotateGraceWindow] = useState<OrgApiKeyGraceWindow>('24h');
  const [rotateExpiryPreset, setRotateExpiryPreset] = useState<OrgApiKeyExpiryPreset>('90d');

  useEffect(() => {
    if (createdSecret) {
      setKeyName('');
      setScopeEmailContacts(false);
    }
  }, [createdSecret]);

  const resolvedOrigin = useMemo(() => {
    if (apiOrigin && apiOrigin.trim() !== '') return apiOrigin.trim();
    if (typeof window !== 'undefined') return serverOrigin(true);
    return 'https://api.example.com';
  }, [apiOrigin]);

  const curlSnippet = useMemo(() => buildEmailApiCurlExample(resolvedOrigin), [resolvedOrigin]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage) return;
    const trimmed = keyName.trim();
    if (!trimmed) {
      setFormError(t('nameRequired'));
      return;
    }
    const scopes: OrgApiKeyScope[] = [];
    if (scopeEmailSend) scopes.push('email:send');
    if (scopeEmailRead) scopes.push('email:read');
    if (scopeEmailContacts) scopes.push('email:contacts');
    if (scopes.length === 0) {
      setFormError(t('scopeRequired'));
      return;
    }
    setFormError(null);
    onCreate({
      name: trimmed,
      scopes,
      expiresAt: computeOrgApiKeyExpiresAt(expiryPreset),
    });
  };

  const handleCopied = (secret: string) => {
    if (onCopySecret) {
      onCopySecret(secret);
      return;
    }
    toast(t('copiedSecretToast'));
  };

  const nowMs = Date.now();
  const rotatedSourceIds = new Set<string>();
  for (const item of items) {
    if (item.rotatedFromId) rotatedSourceIds.add(item.rotatedFromId);
  }

  return (
    <div className="space-y-4" data-testid="org-api-keys-section">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-subtle-foreground">{t('subtitle')}</p>
      </div>

      {!canManage ? (
        <Alert data-testid="org-api-keys-readonly-notice">
          <AlertDescription>{t('memberReadOnlyNotice')}</AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-4">
          {createdSecret ? (
            <Card className="border-field-border" data-testid="org-api-key-secret-banner">
              <CardHeader className="pb-2">
                <CardTitle className="text-base">
                  {rotatedBannerMeta ? t('rotatedBannerTitle') : t('createdBannerTitle')}
                </CardTitle>
                <CardDescription>
                  {rotatedBannerMeta
                    ? rotatedBannerMeta.previousRevokedAt === null && rotatedBannerMeta.previousExpiresAt
                      ? t('rotatedBannerGraceHint', { date: f.dateTime(rotatedBannerMeta.previousExpiresAt) })
                      : t('rotatedBannerImmediateHint')
                    : t('createdBannerHint')}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <CopyField
                    value={createdSecret}
                    label={rotatedBannerMeta ? t('rotatedBannerTitle') : t('createdBannerTitle')}
                    copyLabel={t('copySecretButton')}
                    copiedLabel={t('copiedSecretToast')}
                    onCopied={handleCopied}
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    onClick={onDismissSecret}
                    data-testid="org-api-key-dismiss-btn"
                  >
                    {t('dismissSecretButton')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t('createCardTitle')}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <form className="space-y-4" onSubmit={handleSubmit} data-testid="org-api-key-create-form">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="org-api-key-name-input">{t('nameLabel')}</Label>
                    <Input
                      id="org-api-key-name-input"
                      className="min-h-11"
                      maxLength={120}
                      placeholder={t('namePlaceholder')}
                      value={keyName}
                      onChange={(e) => setKeyName(e.target.value)}
                      data-testid="org-api-key-name-input"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="org-api-key-expiry-select">{t('expiryLabel')}</Label>
                    <NativeSelect
                      id="org-api-key-expiry-select"
                      className="min-h-11 w-full"
                      value={expiryPreset}
                      onChange={(e) => setExpiryPreset(e.target.value as OrgApiKeyExpiryPreset)}
                      data-testid="org-api-key-expiry-select"
                    >
                      <NativeSelectOption value="30d">{t('expiry30d')}</NativeSelectOption>
                      <NativeSelectOption value="90d">{t('expiry90d')}</NativeSelectOption>
                      <NativeSelectOption value="365d">{t('expiry365d')}</NativeSelectOption>
                      <NativeSelectOption value="none">{t('expiryNone')}</NativeSelectOption>
                    </NativeSelect>
                  </div>
                </div>

                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">{t('scopesLabel')}</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label
                      htmlFor="org-api-key-scope-email-send"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="org-api-key-scope-email-send"
                        checked={scopeEmailSend}
                        onCheckedChange={(checked) => setScopeEmailSend(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="org-api-key-scope-email-send"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium font-mono">email:send</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeEmailSendHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="org-api-key-scope-email-read"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="org-api-key-scope-email-read"
                        checked={scopeEmailRead}
                        onCheckedChange={(checked) => setScopeEmailRead(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="org-api-key-scope-email-read"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium font-mono">email:read</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeEmailReadHint')}</span>
                      </span>
                    </label>
                    <label
                      htmlFor="org-api-key-scope-email-contacts"
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-field-border p-3"
                    >
                      <Checkbox
                        id="org-api-key-scope-email-contacts"
                        checked={scopeEmailContacts}
                        onCheckedChange={(checked) => setScopeEmailContacts(Boolean(checked))}
                        className="mt-1 shrink-0"
                        data-testid="org-api-key-scope-email-contacts"
                      />
                      <span className="space-y-0.5 text-sm">
                        <span className="block font-medium font-mono">email:contacts</span>
                        <span className="block text-xs text-muted-foreground">{t('scopeEmailContactsHint')}</span>
                      </span>
                    </label>
                  </div>
                </fieldset>

                {formError ? <ErrorText>{formError}</ErrorText> : null}

                <div className="flex justify-end">
                  <Button
                    type="submit"
                    className="min-h-11"
                    loading={creating}
                    data-testid="org-api-key-create-btn"
                  >
                    {t('createButton')}
                  </Button>
                </div>
              </form>

              {createError && isStepUpRequired(createError) ? (
                <div data-testid="org-api-key-step-up">
                  <StepUpPrompt
                    enroll={false}
                    action={t('stepUpCreate')}
                    onVerified={() => onStepUpVerified?.()}
                    onCancel={() => onStepUpCancel?.()}
                  />
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t('listCardTitle')}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {rotateError && isStepUpRequired(rotateError) ? (
                <div data-testid="org-api-key-rotate-step-up">
                  <StepUpPrompt
                    enroll={false}
                    action={t('stepUpRotate')}
                    onVerified={() => onRotateStepUpVerified?.()}
                    onCancel={() => onRotateStepUpCancel?.()}
                  />
                </div>
              ) : null}
              {items.length === 0 ? (
                <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
              ) : (
                <ul className="space-y-3" data-testid="org-api-key-list">
                  {items.map((item) => {
                    const isRevoked = item.revokedAt !== null;
                    const expiresMs = item.expiresAt !== null ? Date.parse(item.expiresAt) : null;
                    const isExpired = !isRevoked && expiresMs !== null && expiresMs <= nowMs;
                    const isExpiringSoon =
                      !isRevoked && !isExpired && expiresMs !== null && expiresMs - nowMs <= EXPIRING_SOON_WINDOW_MS;
                    const statusVariant = isRevoked
                      ? 'secondary'
                      : isExpired
                        ? 'destructive'
                        : isExpiringSoon
                          ? 'warning'
                          : 'default';
                    const statusLabel = isRevoked
                      ? t('revokedBadge')
                      : isExpired
                        ? t('expiredBadge')
                        : isExpiringSoon
                          ? t('expiringSoonBadge')
                          : t('activeBadge');
                    return (
                      <li
                        key={item.id}
                        className="flex flex-col justify-between gap-3 rounded-md border border-field-border p-3 sm:flex-row sm:items-center"
                        data-testid={`org-api-key-row-${item.id}`}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate font-medium text-sm">{item.name}</span>
                            <Badge variant={statusVariant} data-testid={`org-api-key-status-${item.id}`}>
                              {statusLabel}
                            </Badge>
                            {item.rotatedFromId ? (
                              <Badge variant="outline" data-testid={`org-api-key-rotated-badge-${item.id}`}>
                                {t('rotatedFromBadge')}
                              </Badge>
                            ) : null}
                            {item.scopes.map((scope) => (
                              <Badge key={scope} variant="outline" className="font-mono text-xs">
                                {scope}
                              </Badge>
                            ))}
                          </div>
                          <p className="font-mono text-xs text-muted-foreground">{item.keyPrefix}...</p>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {t('createdOn', { date: f.dateTime(item.createdAt) })}
                            {' · '}
                            <span data-testid={`org-api-key-requests-${item.id}`}>
                              {t('requestCount', { count: f.number(item.requestCount) })}
                            </span>
                            {' · '}
                            {item.lastUsedAt ? t('lastUsedOn', { date: f.dateTime(item.lastUsedAt) }) : t('neverUsed')}
                            {' · '}
                            {item.expiresAt ? t('expiresOn', { date: f.dateTime(item.expiresAt) }) : t('noExpiry')}
                          </p>
                        </div>
                        {!isRevoked ? (
                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {!isExpired && !rotatedSourceIds.has(item.id) && onRotate ? (
                              <Button
                                type="button"
                                variant="outline"
                                className="min-h-11 shrink-0"
                                loading={rotatingId === item.id}
                                onClick={() => {
                                  setRotateGraceWindow('24h');
                                  setRotateExpiryPreset('90d');
                                  setRotatingKey(item);
                                }}
                                data-testid={`org-api-key-rotate-btn-${item.id}`}
                              >
                                {t('rotateButton')}
                              </Button>
                            ) : null}
                            <Button
                              type="button"
                              variant="outline"
                              className="min-h-11 shrink-0"
                              loading={revokingId === item.id}
                              onClick={() => setRevokingKey(item)}
                              data-testid={`org-api-key-revoke-btn-${item.id}`}
                            >
                              {t('revokeButton')}
                            </Button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>

          <DisclosureCard title={t('quickStartTitle')} data-testid="org-api-key-quickstart">
            <div className="space-y-2 text-sm">
              <p className="text-muted-foreground">
                {t('quickStartHint', { endpoint: `${resolvedOrigin}/api/v1/email/send` })}
              </p>
              <pre
                className="overflow-x-auto rounded-md border border-field-border bg-muted/40 p-3 font-mono text-xs text-foreground"
                data-testid="org-api-key-curl-example"
              >
                {curlSnippet}
              </pre>
            </div>
          </DisclosureCard>
        </div>
      )}

      <Dialog
        open={rotatingKey !== null}
        onOpenChange={(open) => {
          if (!open) setRotatingKey(null);
        }}
      >
        <DialogContent closeLabel={common('close')} data-testid="org-api-key-rotate-dialog">
          <DialogHeader>
            <DialogTitle>{t('rotateDialogTitle')}</DialogTitle>
            <DialogDescription>
              {t('rotateDialogDescription', {
                name: rotatingKey?.name ?? '',
                prefix: rotatingKey?.keyPrefix ?? '',
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="org-api-key-rotate-grace">{t('rotateGraceLabel')}</Label>
              <NativeSelect
                id="org-api-key-rotate-grace"
                className="min-h-11 w-full"
                value={rotateGraceWindow}
                onChange={(e) => setRotateGraceWindow(e.target.value as OrgApiKeyGraceWindow)}
                data-testid="org-api-key-rotate-grace-select"
              >
                <NativeSelectOption value="24h">{t('rotateGrace24h')}</NativeSelectOption>
                <NativeSelectOption value="72h">{t('rotateGrace72h')}</NativeSelectOption>
                <NativeSelectOption value="immediate">{t('rotateGraceImmediate')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="org-api-key-rotate-expiry">{t('rotateNewExpiryLabel')}</Label>
              <NativeSelect
                id="org-api-key-rotate-expiry"
                className="min-h-11 w-full"
                value={rotateExpiryPreset}
                onChange={(e) => setRotateExpiryPreset(e.target.value as OrgApiKeyExpiryPreset)}
                data-testid="org-api-key-rotate-expiry-select"
              >
                <NativeSelectOption value="30d">{t('expiry30d')}</NativeSelectOption>
                <NativeSelectOption value="90d">{t('expiry90d')}</NativeSelectOption>
                <NativeSelectOption value="365d">{t('expiry365d')}</NativeSelectOption>
                <NativeSelectOption value="none">{t('expiryNone')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setRotatingKey(null)}
              data-testid="org-api-key-rotate-cancel-btn"
            >
              {t('rotateCancelButton')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              disabled={rotatingId !== null}
              onClick={() => {
                if (rotatingKey && onRotate) {
                  const targetId = rotatingKey.id;
                  setRotatingKey(null);
                  onRotate({
                    apiKeyId: targetId,
                    graceWindow: rotateGraceWindow,
                    expiresAt: computeOrgApiKeyExpiresAt(rotateExpiryPreset),
                  });
                }
              }}
              data-testid="org-api-key-rotate-confirm-btn"
            >
              {t('rotateConfirmButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
            onRevoke(targetId);
          }
        }}
      />
    </div>
  );
}

export function OrgApiKeysCard({ slug, role }: { slug: string; role: string | null | undefined }) {
  const t = useTranslations('settings.apiKeys');
  const canManage = role === 'owner' || role === 'admin';
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [rotatedBannerMeta, setRotatedBannerMeta] = useState<OrgApiKeyRotatedBannerMeta | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const keysQuery = useQuery({
    ...orpc.org.apiKeys.list.queryOptions({ input: {} }),
    enabled: Boolean(slug && canManage),
  });

  const invalidateKeys = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.org.apiKeys.list.key() });
  };

  const createMutation = useMutation(
    orpc.org.apiKeys.create.mutationOptions({
      onSuccess: async (res) => {
        setRotatedBannerMeta(null);
        setCreatedSecret(res.secret);
        toast(t('createdToast'));
        await invalidateKeys();
      },
      onError: (err) => {
        if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
      },
    }),
  );

  const rotateMutation = useMutation(
    orpc.org.apiKeys.rotate.mutationOptions({
      onMutate: (vars) => {
        setRotatingId(vars.apiKeyId);
      },
      onSuccess: async (res) => {
        setRotatedBannerMeta({
          previousExpiresAt: res.previousKey.expiresAt,
          previousRevokedAt: res.previousKey.revokedAt,
        });
        setCreatedSecret(res.secret);
        toast(t('rotatedToast'));
        await invalidateKeys();
      },
      onError: (err) => {
        if (!isStepUpRequired(err)) toast(errorMessage(err), 'error');
      },
      onSettled: () => setRotatingId(null),
    }),
  );

  const resetCreateMutation = createMutation.reset;
  const resetRotateMutation = rotateMutation.reset;
  useEffect(() => {
    setCreatedSecret(null);
    setRotatedBannerMeta(null);
    resetCreateMutation();
    resetRotateMutation();
  }, [slug, resetCreateMutation, resetRotateMutation]);

  const revokeMutation = useMutation(
    orpc.org.apiKeys.revoke.mutationOptions({
      onMutate: (vars) => {
        setRevokingId(vars.apiKeyId);
      },
      onSuccess: async () => {
        toast(t('revokedToast'));
        await invalidateKeys();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
      onSettled: () => setRevokingId(null),
    }),
  );

  if (canManage && keysQuery.isLoading) {
    return <ListSkeleton />;
  }
  if (canManage && keysQuery.error) {
    return <ErrorText>{errorMessage(keysQuery.error)}</ErrorText>;
  }

  return (
    <OrgApiKeysView
      role={role}
      items={keysQuery.data?.items ?? []}
      createdSecret={createdSecret}
      rotatedBannerMeta={rotatedBannerMeta}
      creating={createMutation.isPending}
      rotatingId={rotatingId}
      revokingId={revokingId}
      createError={createMutation.error}
      rotateError={rotateMutation.error}
      onCreate={(input) => createMutation.mutate(input)}
      onRotate={(input) => rotateMutation.mutate(input)}
      onStepUpVerified={() => createMutation.variables && createMutation.mutate(createMutation.variables)}
      onStepUpCancel={() => createMutation.reset()}
      onRotateStepUpVerified={() => rotateMutation.variables && rotateMutation.mutate(rotateMutation.variables)}
      onRotateStepUpCancel={() => rotateMutation.reset()}
      onDismissSecret={() => {
        setCreatedSecret(null);
        setRotatedBannerMeta(null);
      }}
      onRevoke={(apiKeyId) => revokeMutation.mutate({ apiKeyId })}
    />
  );
}
