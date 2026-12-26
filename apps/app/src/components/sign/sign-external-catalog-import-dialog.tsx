// SPDX-License-Identifier: AGPL-3.0-only
// "Nhập từ nguồn ngoài" (Import from External Template Catalog) button & dialog for /sign/templates (#11284).
// 375px mobile responsive, synchronous double-submit lock, zero customer data sent outbound.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  SignTemplateCatalogImportItemInput,
  SignTemplateCatalogImportItemResult,
  SignTemplateCatalogRemoteItemSummary,
  SignTemplateCatalogSourceView,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, orpc } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface SignExternalCatalogImportDialogProps {
  slug?: string | undefined;
  defaultOpen?: boolean | undefined;
  onImported: (result: SignTemplateCatalogImportItemResult) => void | Promise<void>;
}

export function SignExternalCatalogImportDialog({
  slug,
  defaultOpen = false,
  onImported,
}: SignExternalCatalogImportDialogProps) {
  const t = useTranslations('sign.templateCatalog');
  const tCommon = useTranslations('common');
  const [open, setOpen] = useState(defaultOpen);
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [categoryInput, setCategoryInput] = useState('');
  const [submittedCategory, setSubmittedCategory] = useState('');

  const importingItemRef = useRef<string | null>(null);
  const [importingItemId, setImportingItemId] = useState<string | null>(null);

  const sourcesOpts = orpc.sign?.templateCatalog?.list?.queryOptions({
    input: { onlyEnabled: true },
  });
  const sourcesQuery = useQuery({
    queryKey: sourcesOpts?.queryKey ?? ['sign.template_catalog.list.enabled.unavailable'],
    queryFn: sourcesOpts?.queryFn ?? (async () => ({ items: [] as SignTemplateCatalogSourceView[] })),
    enabled: open && Boolean(sourcesOpts),
  });
  const enabledSources = sourcesQuery.data?.items ?? [];
  const activeSourceId =
    selectedSourceId && enabledSources.some((s) => s.id === selectedSourceId)
      ? selectedSourceId
      : (enabledSources[0]?.id ?? '');

  const searchOpts = orpc.sign?.templateCatalog?.search?.queryOptions({
    input: {
      sourceId: activeSourceId,
      ...(submittedQuery.trim() ? { q: submittedQuery.trim() } : {}),
      ...(submittedCategory.trim() ? { category: submittedCategory.trim() } : {}),
    },
  });
  const searchQuery = useQuery({
    queryKey: searchOpts?.queryKey ?? ['sign.template_catalog.search.unavailable'],
    queryFn:
      searchOpts?.queryFn ??
      (async () => ({
        sourceId: activeSourceId,
        sourceName: '',
        items: [] as SignTemplateCatalogRemoteItemSummary[],
      })),
    enabled: open && Boolean(activeSourceId) && Boolean(searchOpts),
  });

  const importMutationOpts = orpc.sign?.templateCatalog?.import_item?.mutationOptions({
    onSuccess: async (res) => {
      toast(t('importedToast', { title: res.title }));
      setOpen(false);
      await onImported(res);
    },
    onSettled: () => {
      importingItemRef.current = null;
      setImportingItemId(null);
    },
  });
  const importMutation = useMutation(
    importMutationOpts ?? {
      mutationFn: async (_input: SignTemplateCatalogImportItemInput) => {
        throw new Error('sign.template_catalog.import_item unavailable');
      },
    },
  );

  const handleSearch = (event: FormEvent) => {
    event.preventDefault();
    setSubmittedQuery(searchInput);
    setSubmittedCategory(categoryInput);
  };

  const handleImport = (itemId: string) => {
    if (!activeSourceId || importingItemRef.current || importMutation.isPending) return;
    importingItemRef.current = itemId;
    setImportingItemId(itemId);
    importMutation.mutate({
      sourceId: activeSourceId,
      itemId,
    });
  };

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="min-h-11 gap-1.5"
        onClick={() => setOpen(true)}
        data-testid="sign-tpl-external-catalog-btn"
      >
        <span>{t('importButton')}</span>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl" closeLabel={t('closeButton')}>
          <div data-testid="sign-external-catalog-dialog" className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t('dialogTitle')}</DialogTitle>
            <DialogDescription>{t('dialogDescription')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <Alert>
              <AlertDescription>{t('privacyNotice')}</AlertDescription>
            </Alert>

            {sourcesQuery.isPending ? <ListSkeleton rows={2} /> : null}
            {sourcesQuery.isError ? (
              <div className="space-y-2" data-testid="sign-ext-catalog-sources-error">
                <ErrorText>{errorMessage(sourcesQuery.error)}</ErrorText>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => void sourcesQuery.refetch()}
                  data-testid="sign-ext-catalog-sources-retry-btn"
                >
                  {tCommon('retry')}
                </Button>
              </div>
            ) : null}

            {!sourcesQuery.isPending && !sourcesQuery.isError && enabledSources.length === 0 ? (
              <div className="space-y-3 rounded-lg border border-border p-4 text-sm text-muted-foreground">
                <p>{t('noEnabledSourceHint')}</p>
                {slug ? (
                  <Link
                    to="/$slug/sign/settings"
                    params={{ slug }}
                    className="inline-flex min-h-11 items-center font-medium text-primary underline"
                    onClick={() => setOpen(false)}
                  >
                    {t('openSettingsLink')}
                  </Link>
                ) : null}
              </div>
            ) : null}

            {enabledSources.length > 0 ? (
              <>
                <form onSubmit={handleSearch} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="sign-ext-catalog-source">{t('sourceSelectLabel')}</Label>
                    <NativeSelect
                      id="sign-ext-catalog-source"
                      className="min-h-11 w-full [&_select]:min-h-11"
                      value={activeSourceId}
                      onChange={(e) => {
                        setSelectedSourceId(e.target.value);
                        setSearchInput('');
                        setSubmittedQuery('');
                        setCategoryInput('');
                        setSubmittedCategory('');
                      }}
                    >
                      {enabledSources.map((src) => (
                        <NativeSelectOption key={src.id} value={src.id}>
                          {src.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor="sign-ext-catalog-query">{t('searchLabel')}</Label>
                    <Input
                      id="sign-ext-catalog-query"
                      className="min-h-11"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder={t('searchPlaceholder')}
                      maxLength={120}
                    />
                  </div>

                  <div className="flex items-end gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <Label htmlFor="sign-ext-catalog-category">{t('categoryLabel')}</Label>
                      <Input
                        id="sign-ext-catalog-category"
                        className="min-h-11"
                        value={categoryInput}
                        onChange={(e) => setCategoryInput(e.target.value)}
                        placeholder={t('categoryPlaceholder')}
                        maxLength={80}
                      />
                    </div>
                    <Button type="submit" variant="outline" className="min-h-11 shrink-0">
                      {t('searchButton')}
                    </Button>
                  </div>
                </form>

                {searchQuery.isPending ? <ListSkeleton rows={3} /> : null}
                {searchQuery.isError ? (
                  <div className="space-y-2" data-testid="sign-ext-catalog-search-error">
                    <ErrorText>{errorMessage(searchQuery.error)}</ErrorText>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      onClick={() => void searchQuery.refetch()}
                      data-testid="sign-ext-catalog-retry-btn"
                    >
                      {tCommon('retry')}
                    </Button>
                  </div>
                ) : null}
                {importMutation.isError ? <ErrorText>{errorMessage(importMutation.error)}</ErrorText> : null}

                {!searchQuery.isPending && !searchQuery.isError ? (
                  (searchQuery.data?.items ?? []).length === 0 ? (
                    <p className="py-4 text-center text-sm text-muted-foreground">{t('noResults')}</p>
                  ) : (
                    <div className="space-y-2.5" data-testid="sign-external-catalog-results">
                      {(searchQuery.data?.items ?? []).map((item) => {
                        const isImportingThis = importingItemId === item.id;
                        return (
                          <div
                            key={item.id}
                            className="flex flex-col gap-3 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="break-words font-medium text-foreground">{item.title}</span>
                                {item.category ? <Badge variant="secondary">{item.category}</Badge> : null}
                                {typeof item.variableCount === 'number' ? (
                                  <Badge variant="outline">
                                    {t('variableCountBadge', { count: String(item.variableCount) })}
                                  </Badge>
                                ) : null}
                              </div>
                              {item.description ? (
                                <p className="break-words text-xs text-muted-foreground">{item.description}</p>
                              ) : null}
                            </div>
                            <Button
                              type="button"
                              className="min-h-11 w-full shrink-0 sm:w-auto"
                              disabled={importMutation.isPending}
                              onClick={() => handleImport(item.id)}
                              data-testid={`sign-ext-catalog-import-${item.id}`}
                            >
                              {isImportingThis ? t('importingButton') : t('importItemButton')}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )
                ) : null}
              </>
            ) : null}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setOpen(false)}>
              {t('closeButton')}
            </Button>
          </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
