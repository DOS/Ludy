// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in External Template Catalog (Open API) settings card for eSign Wave 37A-2 (#11284).
// Disabled by default ($0 self-host parity); owner/admin edits only; 375px mobile responsive
// with synchronous double-submit lock.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  SignTemplateCatalogDeleteInput,
  SignTemplateCatalogSourceView,
  SignTemplateCatalogUpsertInput,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface SignTemplateCatalogSettingsCardProps {
  slug?: string | null | undefined;
  role: string | null | undefined;
}

export function canManageTemplateCatalog(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function validateCatalogSourceForm(input: {
  name: string;
  baseUrl: string;
}): string | null {
  const name = input.name.trim();
  if (!name || name.length > 120) {
    return 'Tên nguồn mẫu phải từ 1 đến 120 ký tự.';
  }
  const rawUrl = input.baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'URL nguồn mẫu phải là địa chỉ HTTPS hợp lệ (ví dụ: https://luat.app/api/ludy-catalog).';
  }
  if (parsed.protocol !== 'https:') {
    return 'URL nguồn mẫu bắt buộc dùng giao thức HTTPS.';
  }
  if (parsed.username || parsed.password) {
    return 'URL nguồn mẫu không được chứa user:pass@.';
  }
  if (parsed.port && parsed.port !== '443') {
    return 'URL nguồn mẫu chỉ hỗ trợ cổng HTTPS mặc định (443).';
  }
  if (parsed.search || parsed.hash) {
    return 'URL nguồn mẫu không được chứa query string (?) hoặc fragment (#).';
  }
  return null;
}

export function SignTemplateCatalogSettingsCard({ slug, role }: SignTemplateCatalogSettingsCardProps) {
  const t = useTranslations('sign.templateCatalog');
  const idPrefix = useId();
  const canEdit = canManageTemplateCatalog(role);

  const listOpts = orpc.sign?.templateCatalog?.list?.queryOptions({ input: {} });
  const listQuery = useQuery({
    queryKey: listOpts?.queryKey ?? ['sign.template_catalog.list.unavailable'],
    queryFn: listOpts?.queryFn ?? (async () => ({ items: [] as SignTemplateCatalogSourceView[] })),
    enabled: Boolean(listOpts),
  });
  const sources = listQuery.data?.items ?? [];

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const submittingRef = useRef(false);
  const deletingIdRef = useRef<string | null>(null);

  const invalidateCatalogQueries = async () => {
    if (orpc.sign?.templateCatalog?.list) {
      await queryClient.invalidateQueries({
        queryKey: orpc.sign.templateCatalog.list.queryKey({ input: {} }),
      });
      await queryClient.invalidateQueries({
        queryKey: orpc.sign.templateCatalog.list.queryKey({ input: { onlyEnabled: true } }),
      });
    }
  };

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setBaseUrl('');
    setEnabled(false);
    setApiKey('');
    setClearApiKey(false);
    setValidationError(null);
  };

  const upsertMutationOpts = orpc.sign?.templateCatalog?.upsert?.mutationOptions({
    onSuccess: async () => {
      resetForm();
      await invalidateCatalogQueries();
      toast(t('savedToast'));
    },
    onSettled: () => {
      submittingRef.current = false;
    },
  });
  const upsertMutation = useMutation(
    upsertMutationOpts ?? {
      mutationFn: async (_input: SignTemplateCatalogUpsertInput) => {
        throw new Error('sign.template_catalog.upsert unavailable');
      },
    },
  );

  const deleteMutationOpts = orpc.sign?.templateCatalog?.delete?.mutationOptions({
    onSuccess: async (_res, variables) => {
      if (editingId === variables.sourceId) {
        resetForm();
      }
      await invalidateCatalogQueries();
      toast(t('deletedToast'));
    },
    onSettled: () => {
      deletingIdRef.current = null;
    },
  });
  const deleteMutation = useMutation(
    deleteMutationOpts ?? {
      mutationFn: async (_input: SignTemplateCatalogDeleteInput) => {
        throw new Error('sign.template_catalog.delete unavailable');
      },
    },
  );

  const startEdit = (item: SignTemplateCatalogSourceView) => {
    setEditingId(item.id);
    setName(item.name);
    setBaseUrl(item.baseUrl);
    setEnabled(item.enabled);
    setApiKey('');
    setClearApiKey(false);
    setValidationError(null);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canEdit || submittingRef.current || upsertMutation.isPending) return;
    const err = validateCatalogSourceForm({ name, baseUrl });
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    submittingRef.current = true;
    const payload: SignTemplateCatalogUpsertInput = {
      ...(editingId ? { sourceId: editingId } : {}),
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      enabled,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(editingId && clearApiKey ? { clearApiKey: true } : {}),
    };
    upsertMutation.mutate(payload);
  };

  const handleDelete = (sourceId: string) => {
    if (!canEdit || deletingIdRef.current || deleteMutation.isPending) return;
    deletingIdRef.current = sourceId;
    deleteMutation.mutate({ sourceId });
  };

  if (listQuery.isPending) {
    return (
      <Card data-testid="sign-template-catalog-settings-card" data-slug={slug ?? ''}>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ListSkeleton rows={2} />
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid="sign-template-catalog-settings-card" data-slug={slug ?? ''}>
      <CardHeader>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>{t('title')}</CardTitle>
            <CardDescription>{t('description')}</CardDescription>
          </div>
          <Badge variant={sources.some((s) => s.enabled) ? 'default' : 'secondary'}>
            {sources.some((s) => s.enabled) ? t('statusEnabled') : t('statusDisabled')}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <Alert>
          <AlertDescription>{t('privacyNotice')}</AlertDescription>
        </Alert>

        {listQuery.isError ? <ErrorText>{errorMessage(listQuery.error)}</ErrorText> : null}

        {sources.length > 0 ? (
          <div className="space-y-3" data-testid="sign-template-catalog-source-list">
            {sources.map((src) => (
              <div
                key={src.id}
                className="flex flex-col gap-3 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{src.name}</span>
                    <Badge variant={src.enabled ? 'default' : 'secondary'}>
                      {src.enabled ? t('badgeOn') : t('badgeOff')}
                    </Badge>
                    {src.credentialConfigured ? (
                      <Badge variant="outline">
                        {t('apiKeySet', { hint: src.credentialHint ?? '****' })}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">{src.baseUrl}</p>
                </div>
                {canEdit ? (
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      onClick={() => startEdit(src)}
                      data-testid={`sign-catalog-edit-${src.id}`}
                    >
                      {t('editButton')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      disabled={deleteMutation.isPending}
                      onClick={() => handleDelete(src.id)}
                      data-testid={`sign-catalog-delete-${src.id}`}
                    >
                      {t('deleteButton')}
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t('emptySources')}</p>
        )}

        {canEdit ? (
          <form onSubmit={handleSubmit} className="space-y-4 border-t border-border pt-4">
            <div className="text-sm font-medium text-foreground">
              {editingId ? t('formEditHeading') : t('formAddHeading')}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-name`}>{t('nameLabel')}</Label>
                <Input
                  id={`${idPrefix}-name`}
                  className="min-h-11"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('namePlaceholder')}
                  maxLength={120}
                  required
                  data-testid="sign-catalog-name-input"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-url`}>{t('baseUrlLabel')}</Label>
                <Input
                  id={`${idPrefix}-url`}
                  type="url"
                  className="min-h-11"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={t('baseUrlPlaceholder')}
                  maxLength={2048}
                  required
                  data-testid="sign-catalog-url-input"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-apikey`}>{t('apiKeyLabel')}</Label>
              <Input
                id={`${idPrefix}-apikey`}
                type="password"
                autoComplete="off"
                className="min-h-11"
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (e.target.value) setClearApiKey(false);
                }}
                placeholder={editingId ? t('apiKeyPlaceholderKeep') : t('apiKeyPlaceholderOptional')}
                maxLength={512}
                data-testid="sign-catalog-apikey-input"
              />
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-6">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={enabled}
                  onCheckedChange={(checked) => setEnabled(Boolean(checked))}
                  data-testid="sign-catalog-enabled-checkbox"
                />
                <span>{t('enabledLabel')}</span>
              </label>

              {editingId ? (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                  <Checkbox
                    checked={clearApiKey}
                    onCheckedChange={(checked) => {
                      const next = Boolean(checked);
                      setClearApiKey(next);
                      if (next) setApiKey('');
                    }}
                    data-testid="sign-catalog-clear-apikey-checkbox"
                  />
                  <span>{t('clearApiKeyLabel')}</span>
                </label>
              ) : null}
            </div>

            {validationError ? <ErrorText>{validationError}</ErrorText> : null}
            {upsertMutation.isError ? <ErrorText>{errorMessage(upsertMutation.error)}</ErrorText> : null}
            {deleteMutation.isError ? <ErrorText>{errorMessage(deleteMutation.error)}</ErrorText> : null}

            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                type="submit"
                className="min-h-11"
                disabled={upsertMutation.isPending}
                data-testid="sign-catalog-save-btn"
              >
                {upsertMutation.isPending
                  ? t('savingButton')
                  : editingId
                    ? t('updateButton')
                    : t('addButton')}
              </Button>
              {editingId ? (
                <Button type="button" variant="outline" className="min-h-11" onClick={resetForm}>
                  {t('cancelEditButton')}
                </Button>
              ) : null}
            </div>
          </form>
        ) : (
          <p className="text-xs text-muted-foreground">{t('readOnlyNotice')}</p>
        )}
      </CardContent>
    </Card>
  );
}
