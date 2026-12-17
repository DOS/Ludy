// SPDX-License-Identifier: AGPL-3.0-only
// 1-Click Starter SME SOP Hub Pack Installer dialog (Wave 26 Slice 1, #9587, Refs #9586):
// lazily mounts only while open (#9293), pre-selects all 9 curated VN/EN SME SOPs for explicit human install,
// enforces cross-org and cache-epoch guards (#9331/#9364), and respects whole-org vs branch-restricted visibility.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  BUILTIN_NOTE_SOP_TEMPLATE_KEYS,
  NOTEBOOK_NAME_MAX,
  type BuiltinNoteSopTemplateKey,
  type NoteInstallSopPackResult,
  type NoteStarterTemplate,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { toast } from '../../lib/toast.ts';
import { refreshNotes } from '../notes-panel.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface SopPackInstallerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  role: string | undefined;
  onInstalled?: ((result: NoteInstallSopPackResult) => void) | undefined;
}

interface InstallVars {
  keys: BuiltinNoteSopTemplateKey[];
  language: 'vi' | 'en';
  notebookName: string;
  originSlug: string;
  originEpoch: number;
}

function SopPackInstallerDialogInner({
  onOpenChange,
  slug,
  role,
  onInstalled,
}: Omit<SopPackInstallerDialogProps, 'open'>) {
  const t = useTranslations('notes');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const queryClient = useQueryClient();
  const fieldId = useId();
  const api = useMemo(() => clientForOrg(slug), [slug]);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;

  const writer = role !== undefined && role !== 'viewer';
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const defaultNotebookName = t('templates.sopPackNotebookDefault');

  const [notebookName, setNotebookName] = useState(defaultNotebookName);
  const [selectedKeys, setSelectedKeys] = useState<Set<BuiltinNoteSopTemplateKey>>(
    () => new Set<BuiltinNoteSopTemplateKey>(BUILTIN_NOTE_SOP_TEMPLATE_KEYS),
  );

  const orgDetail = useQuery(orpc.org.get.queryOptions());
  const wholeOrgScope = orgDetail.data?.wholeOrgScope;
  const sopStartersQuery = useQuery({
    ...orpc.notes.starterTemplates.queryOptions({ input: { language } }),
    enabled: writer,
  });
  const starters: readonly NoteStarterTemplate[] = sopStartersQuery.data?.templates ?? [];

  const installMutation = useMutation({
    mutationFn: async (vars: InstallVars) =>
      api.notes.installSopPack({
        keys: vars.keys,
        language: vars.language,
        ...(vars.notebookName.trim() !== '' ? { notebookName: vars.notebookName.trim() } : {}),
      }),
    onSuccess: (result, vars) => {
      if (!isSameOrgContext(vars.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      void refreshNotes();
      const created = result.createdIds.length;
      const skipped = result.skippedKeys.length;
      if (created > 0 && skipped > 0) {
        toast(
          t('templates.sopPackInstalledPartialToast', {
            created: String(created),
            skipped: String(skipped),
          }),
          'success',
        );
      } else if (created > 0) {
        toast(t('templates.sopPackInstalledToast', { created: String(created) }), 'success');
      } else {
        toast(t('templates.sopPackAllSkippedToast', { skipped: String(skipped) }), 'success');
      }
      onOpenChange(false);
      onInstalled?.(result);
    },
  });

  if (!writer) return null;

  const availableKeys = starters.length > 0 ? starters.map((item) => item.key) : [...BUILTIN_NOTE_SOP_TEMPLATE_KEYS];
  const orderedSelectedKeys = availableKeys.filter((key) => selectedKeys.has(key));
  const selectedCount = orderedSelectedKeys.length;
  const allSelected = availableKeys.length > 0 && selectedCount === availableKeys.length;

  const toggleKey = (key: BuiltinNoteSopTemplateKey, checked: boolean) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const handleToggleAll = () => {
    if (allSelected) {
      setSelectedKeys(new Set());
    } else {
      setSelectedKeys(new Set(availableKeys));
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (selectedCount === 0 || installMutation.isPending) return;
    installMutation.mutate({
      keys: orderedSelectedKeys,
      language,
      notebookName,
      originSlug: slug,
      originEpoch: getCacheEpoch(queryClient),
    });
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="notes-sop-pack-installer-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('templates.sopPackDialogTitle')}</DialogTitle>
          <DialogDescription>{t('templates.sopPackDialogDescription')}</DialogDescription>
        </DialogHeader>

        <form className="space-y-4" onSubmit={handleSubmit} data-testid="sop-pack-install-form">
          <div className="space-y-1.5">
            <label htmlFor={`${fieldId}-notebook`} className="block text-xs font-medium text-muted-foreground">
              {t('templates.sopPackNotebookLabel')}
            </label>
            <Input
              id={`${fieldId}-notebook`}
              type="text"
              value={notebookName}
              maxLength={NOTEBOOK_NAME_MAX}
              disabled={installMutation.isPending}
              onChange={(e) => setNotebookName(e.target.value)}
              data-testid="sop-pack-notebook-name-input"
              className="max-md:min-h-11"
            />
          </div>

          {wholeOrgScope === true && (
            <p
              className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
              data-testid="sop-pack-scope-hint"
            >
              {t('templates.sopPackScopeOrgHint')}
            </p>
          )}
          {wholeOrgScope === false && (
            <p
              className="rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-warning"
              role="status"
              data-testid="sop-pack-scope-hint"
            >
              {t('templates.sopPackScopePrivateHint')}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground" data-testid="sop-pack-selected-count">
              {t('templates.sopPackSelectedCount', {
                count: String(selectedCount),
                total: String(availableKeys.length),
              })}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={installMutation.isPending || sopStartersQuery.isPending}
              onClick={handleToggleAll}
              data-testid="sop-pack-toggle-all-btn"
              className="max-md:min-h-11"
            >
              {allSelected ? t('templates.sopPackDeselectAll') : t('templates.sopPackSelectAll')}
            </Button>
          </div>

          {sopStartersQuery.isPending ? (
            <RowsSkeleton rows={4} />
          ) : sopStartersQuery.error ? (
            <ErrorText>{errorMessage(sopStartersQuery.error)}</ErrorText>
          ) : (
            <fieldset className="space-y-2" data-testid="sop-pack-checklist">
              <legend className="sr-only">{t('templates.sopPackSelectLabel')}</legend>
              <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                {starters.map((tpl) => {
                  const checkboxId = `${fieldId}-sop-${tpl.key}`;
                  const checked = selectedKeys.has(tpl.key);
                  return (
                    <label
                      key={tpl.key}
                      htmlFor={checkboxId}
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3 transition-colors hover:bg-muted/30"
                      data-testid={`sop-pack-row-${tpl.key}`}
                    >
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        disabled={installMutation.isPending}
                        onCheckedChange={(next) => toggleKey(tpl.key, next === true)}
                        data-testid={`sop-pack-checkbox-${tpl.key}`}
                        className="mt-0.5"
                      />
                      <span className="block min-w-0 flex-1 space-y-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">{tpl.name}</span>
                          <Badge variant="secondary" className="text-xs">
                            {t(`templates.sopCategories.${tpl.category}`)}
                          </Badge>
                          <Badge variant="outline" className="text-xs tabular-nums">
                            {t('templates.sopReviewCycleBadge', { days: String(tpl.defaultReviewCycleDays) })}
                          </Badge>
                        </span>
                        <span className="block text-xs text-muted-foreground">{tpl.description}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}

          {installMutation.error && <ErrorText>{errorMessage(installMutation.error)}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={installMutation.isPending}
              onClick={() => onOpenChange(false)}
              className="max-md:min-h-11"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              loading={installMutation.isPending}
              disabled={selectedCount === 0 || installMutation.isPending || sopStartersQuery.isPending}
              data-testid="sop-pack-install-submit"
              className="max-md:min-h-11"
            >
              {installMutation.isPending
                ? t('templates.sopPackInstalling')
                : t('templates.sopPackInstallBtn', { count: String(selectedCount) })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted wrapper so closed SOP pack dialogs never mount hooks or fetch starter templates (#9293). */
export function SopPackInstallerDialog(props: SopPackInstallerDialogProps) {
  if (!props.open) return null;
  return (
    <SopPackInstallerDialogInner
      onOpenChange={props.onOpenChange}
      slug={props.slug}
      role={props.role}
      onInstalled={props.onInstalled}
    />
  );
}
