// SPDX-License-Identifier: AGPL-3.0-only
// Calm minimal Clause Library management panel for /o/$slug/sign/templates (Slice 20, #7731).
// Works 100% deterministically with AI off; supports 6 SME starter clauses, category filtering,
// search, create/edit/delete for writers, viewer read-only mode, and org-switch state reset.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_CLAUSE_SNIPPET_CATEGORIES,
  SIGN_STARTER_TEMPLATE_KINDS,
  type SignClauseSnippetCategory,
  type SignClauseSnippetRecord,
  type SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { Empty, ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';

type CategoryFilter = 'all' | SignClauseSnippetCategory;

interface ClauseLibraryPanelProps {
  orgSlug?: string | undefined;
  canWrite: boolean;
}

export function ClauseLibraryPanel({ orgSlug, canWrite }: ClauseLibraryPanelProps) {
  const t = useTranslations('sign.clauseLibrary');
  const tDrafter = useTranslations('sign.drafter');
  const common = useTranslations('common');

  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [search, setSearch] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingSnippet, setEditingSnippet] = useState<SignClauseSnippetRecord | null>(null);
  const [titleInput, setTitleInput] = useState('');
  const [categoryInput, setCategoryInput] = useState<SignClauseSnippetCategory>('payment');
  const [bodyInput, setBodyInput] = useState('');
  const [templateKindsInput, setTemplateKindsInput] = useState<SignStarterTemplateKind[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SignClauseSnippetRecord | null>(null);

  const previousSlugRef = useRef(orgSlug);
  useEffect(() => {
    if (previousSlugRef.current === orgSlug) return;
    previousSlugRef.current = orgSlug;
    setCategoryFilter('all');
    setSearch('');
    setEditorOpen(false);
    setEditingSnippet(null);
    setTitleInput('');
    setCategoryInput('payment');
    setBodyInput('');
    setTemplateKindsInput([]);
    setFormError(null);
    setDeleteTarget(null);
  }, [orgSlug]);

  const trimmedSearch = search.trim();
  const listQuery = useQuery({
    queryKey: ['sign', 'clause-snippets', 'list', orgSlug ?? '', categoryFilter, trimmedSearch],
    queryFn: () =>
      signApi.listClauseSnippets({
        ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
        ...(trimmedSearch ? { search: trimmedSearch } : {}),
      }),
  });

  const effectiveCanManage = canWrite && (listQuery.data?.canManage ?? true);
  const snippets = useMemo(() => listQuery.data?.items ?? [], [listQuery.data?.items]);

  const invalidateSnippets = async () => {
    await queryClient.invalidateQueries({ queryKey: ['sign', 'clause-snippets'] });
  };

  const seedMutation = useMutation({
    mutationFn: () => signApi.seedDefaultClauseSnippets(),
    onSuccess: async (res) => {
      await invalidateSnippets();
      if (res.insertedCount > 0) {
        toast(t('seededToast', { count: res.insertedCount }));
      } else {
        toast(t('seededAlreadyToast'));
      }
    },
    onError: (err) => toast(errorMessage(err), { variant: 'error' }),
  });

  const upsertMutation = useMutation({
    mutationFn: () =>
      signApi.upsertClauseSnippet({
        ...(editingSnippet ? { snippetId: editingSnippet.id } : {}),
        title: titleInput.trim(),
        category: categoryInput,
        body: bodyInput.trim(),
        templateKinds: templateKindsInput,
      }),
    onSuccess: async () => {
      const wasEdit = Boolean(editingSnippet);
      setEditorOpen(false);
      setEditingSnippet(null);
      setFormError(null);
      await invalidateSnippets();
      toast(wasEdit ? t('updatedToast') : t('createdToast'));
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: (snippetId: string) => signApi.deleteClauseSnippet(snippetId),
    onSuccess: async () => {
      setDeleteTarget(null);
      await invalidateSnippets();
      toast(t('deletedToast'));
    },
    onError: (err) => toast(errorMessage(err), { variant: 'error' }),
  });

  const openCreateDialog = () => {
    setEditingSnippet(null);
    setTitleInput('');
    setCategoryInput(categoryFilter === 'all' ? 'payment' : categoryFilter);
    setBodyInput('');
    setTemplateKindsInput([]);
    setFormError(null);
    setEditorOpen(true);
  };

  const openEditDialog = (snippet: SignClauseSnippetRecord) => {
    setEditingSnippet(snippet);
    setTitleInput(snippet.title);
    setCategoryInput(snippet.category);
    setBodyInput(snippet.body);
    setTemplateKindsInput([...snippet.templateKinds]);
    setFormError(null);
    setEditorOpen(true);
  };

  const toggleTemplateKind = (kind: SignStarterTemplateKind) => {
    setTemplateKindsInput((prev) =>
      prev.includes(kind) ? prev.filter((item) => item !== kind) : [...prev, kind],
    );
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!titleInput.trim() || !bodyInput.trim()) {
      setFormError(t('validationRequired'));
      return;
    }
    upsertMutation.mutate();
  };

  return (
    <Card data-testid="clause-library-panel">
      <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <CardTitle className="text-base">{t('sectionTitle')}</CardTitle>
          <CardDescription>{t('sectionSubtitle')}</CardDescription>
        </div>
        {effectiveCanManage ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={seedMutation.isPending}
              onClick={() => seedMutation.mutate()}
              data-testid="clause-library-seed-btn"
            >
              {seedMutation.isPending ? t('seedingDefaultsButton') : t('seedDefaultsButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              onClick={openCreateDialog}
              data-testid="clause-library-create-btn"
            >
              {t('createButton')}
            </Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground" data-testid="clause-library-viewer-notice">
            {t('viewerNotice')}
          </p>
        )}
      </CardHeader>

      <CardContent className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('categoryLabel')}>
            <Button
              type="button"
              size="sm"
              variant={categoryFilter === 'all' ? 'secondary' : 'ghost'}
              className="max-md:min-h-11"
              onClick={() => setCategoryFilter('all')}
              data-testid="clause-library-filter-all"
            >
              {t('allCategories')}
            </Button>
            {SIGN_CLAUSE_SNIPPET_CATEGORIES.map((cat) => (
              <Button
                key={cat}
                type="button"
                size="sm"
                variant={categoryFilter === cat ? 'secondary' : 'ghost'}
                className="max-md:min-h-11"
                onClick={() => setCategoryFilter(cat)}
                data-testid={`clause-library-filter-${cat}`}
              >
                {t(`categories.${cat}`)}
              </Button>
            ))}
          </div>

          <div className="w-full sm:w-64">
            <Label htmlFor="clause-library-search" className="sr-only">
              {t('searchLabel')}
            </Label>
            <Input
              id="clause-library-search"
              type="search"
              placeholder={t('searchPlaceholder')}
              value={search}
              className="max-md:min-h-11"
              onChange={(e) => setSearch(e.target.value)}
              data-testid="clause-library-search-input"
            />
          </div>
        </div>

        {listQuery.isError ? <ErrorText>{errorMessage(listQuery.error)}</ErrorText> : null}

        {snippets.length === 0 ? (
          <Empty
            title={t('emptyTitle')}
            body={t('emptyDescription')}
            action={
              effectiveCanManage ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={seedMutation.isPending}
                  onClick={() => seedMutation.mutate()}
                  data-testid="clause-library-empty-seed-btn"
                >
                  {seedMutation.isPending ? t('seedingDefaultsButton') : t('seedDefaultsButton')}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-testid="clause-library-list">
            {snippets.map((snippet) => (
              <div
                key={snippet.id}
                className="flex flex-col justify-between gap-2.5 rounded-lg border bg-card p-3.5"
                data-testid={`clause-library-item-${snippet.id}`}
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-medium text-foreground">{snippet.title}</h3>
                    <Badge variant="secondary">{t(`categories.${snippet.category}`)}</Badge>
                  </div>
                  <p className="line-clamp-3 whitespace-pre-line text-xs text-muted-foreground">{snippet.body}</p>
                </div>

                {effectiveCanManage ? (
                  <div className="flex items-center justify-end gap-1.5 border-t pt-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      onClick={() => openEditDialog(snippet)}
                      data-testid={`clause-library-edit-${snippet.id}`}
                    >
                      {t('editButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 text-destructive"
                      onClick={() => setDeleteTarget(snippet)}
                      data-testid={`clause-library-delete-${snippet.id}`}
                    >
                      {t('deleteButton')}
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="sm:max-w-lg" closeLabel={common('close')}>
          <DialogHeader>
            <DialogTitle>{editingSnippet ? t('editDialogTitle') : t('createDialogTitle')}</DialogTitle>
            <DialogDescription>{t('dialogDescription')}</DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-3 text-xs">
            {formError ? <ErrorText>{formError}</ErrorText> : null}

            <div className="space-y-1">
              <Label htmlFor="clause-snippet-title">{t('titleLabel')}</Label>
              <Input
                id="clause-snippet-title"
                value={titleInput}
                placeholder={t('titlePlaceholder')}
                className="max-md:min-h-11"
                onChange={(e) => setTitleInput(e.target.value)}
                data-testid="clause-snippet-title-input"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="clause-snippet-category">{t('categoryLabel')}</Label>
              <NativeSelect
                id="clause-snippet-category"
                value={categoryInput}
                className="max-md:min-h-11 w-full"
                onChange={(e) => setCategoryInput(e.target.value as SignClauseSnippetCategory)}
                data-testid="clause-snippet-category-select"
              >
                {SIGN_CLAUSE_SNIPPET_CATEGORIES.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="clause-snippet-body">{t('bodyLabel')}</Label>
              <Textarea
                id="clause-snippet-body"
                rows={4}
                value={bodyInput}
                placeholder={t('bodyPlaceholder')}
                onChange={(e) => setBodyInput(e.target.value)}
                data-testid="clause-snippet-body-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label>{t('templateKindsLabel')}</Label>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {SIGN_STARTER_TEMPLATE_KINDS.map((kind) => (
                  <label
                    key={kind}
                    className="flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs"
                  >
                    <Checkbox
                      checked={templateKindsInput.includes(kind)}
                      onCheckedChange={() => toggleTemplateKind(kind)}
                    />
                    <span>{tDrafter(`kinds.${kind}`)}</span>
                  </label>
                ))}
              </div>
            </div>

            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => setEditorOpen(false)}
              >
                {t('cancelButton')}
              </Button>
              <Button
                type="submit"
                className="max-md:min-h-11"
                loading={upsertMutation.isPending}
                data-testid="clause-snippet-submit-btn"
              >
                {upsertMutation.isPending ? t('savingButton') : t('saveButton')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
        title={t('deleteConfirmTitle')}
        body={t('deleteConfirmDescription', { title: deleteTarget?.title ?? '' })}
        confirmLabel={t('deleteButton')}
        cancelLabel={t('cancelButton')}
        destructive
        loading={deleteMutation.isPending}
        onConfirm={() => {
          if (deleteTarget && !deleteMutation.isPending) {
            deleteMutation.mutate(deleteTarget.id);
          }
        }}
      />
    </Card>
  );
}
