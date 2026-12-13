// SPDX-License-Identifier: AGPL-3.0-only
// Dialogs to create a project from a starter or org template, or save an existing project as a template (#2607, #4908).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  BUILTIN_PROJECT_TEMPLATE_KEYS,
  PROJECT_TEMPLATE_CATEGORIES,
  type BuiltinProjectTemplateKey,
  type ProjectCreateFromTemplateResult,
  type ProjectTemplateCategory,
  type ProjectTemplateSummary,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { ProjectVisibilityField, refreshProjectQueries } from './project-task-dialog.tsx';
import { ErrorText, FieldError, RowsSkeleton, fieldControl } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { COLUMN_COLOR_DOT_CLASS } from '../lib/projects.ts';

export const DEFAULT_BUILTIN_PROJECT_TEMPLATE_KEY: BuiltinProjectTemplateKey = BUILTIN_PROJECT_TEMPLATE_KEYS[0];

function isNotesModuleEnabled(): boolean {
  try {
    return installedModules().includes('notes');
  } catch {
    return true;
  }
}

export type PlaybookCategoryFilter = 'all' | ProjectTemplateCategory;
export const PLAYBOOK_CATEGORY_FILTERS: readonly PlaybookCategoryFilter[] = ['all', ...PROJECT_TEMPLATE_CATEGORIES];

export function filterPlaybookTemplates(
  templates: readonly ProjectTemplateSummary[],
  category: PlaybookCategoryFilter,
): { builtins: ProjectTemplateSummary[]; customs: ProjectTemplateSummary[] } {
  const builtins = templates.filter(
    (item) => item.source === 'builtin' && (category === 'all' || item.category === category),
  );
  const customs = category === 'all' ? templates.filter((item) => item.source === 'custom') : [];
  return { builtins, customs };
}

export function nextTemplateRadioIndex(currentIndex: number, key: string, total: number): number | null {
  if (total <= 0) return null;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (currentIndex + 1) % total;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (currentIndex - 1 + total) % total;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return null;
}

function localTodayInZone(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${byType.year ?? '2026'}-${byType.month ?? '01'}-${byType.day ?? '01'}`;
}

export type ProjectTemplateDialogProps =
  | {
      mode: 'create';
      open: boolean;
      onOpenChange: (open: boolean) => void;
      onCreated: (projectId: string, result?: ProjectCreateFromTemplateResult) => void;
      notesEnabled?: boolean | undefined;
    }
  | {
      mode: 'save';
      open: boolean;
      onOpenChange: (open: boolean) => void;
      projectId: string;
      initialName: string;
      initialDescription: string | null;
      onSaved?: () => void;
    };

export function ProjectTemplateDialog(props: ProjectTemplateDialogProps) {
  const { mode, open, onOpenChange } = props;
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const language: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const tz = browserTimeZone();
  useModulesVersion();
  const notesOn = (mode === 'create' ? props.notesEnabled : undefined) ?? isNotesModuleEnabled();

  const [categoryFilter, setCategoryFilter] = useState<PlaybookCategoryFilter>('all');
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_BUILTIN_PROJECT_TEMPLATE_KEY);
  const [previewExpanded, setPreviewExpanded] = useState(true);
  const [includeStarterSops, setIncludeStarterSops] = useState(true);
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [descEdited, setDescEdited] = useState(false);
  const [startDate, setStartDate] = useState(() => localTodayInZone(tz));
  const [visibility, setVisibility] = useState<ProjectVisibility>('org');
  const [nameError, setNameError] = useState(false);
  const [templateError, setTemplateError] = useState(false);
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());
  const openRef = useRef(open);
  openRef.current = open;
  const categoryTabListRef = useRef<HTMLDivElement>(null);
  const radioGroupRef = useRef<HTMLDivElement>(null);
  const focusFrameRef = useRef<number | null>(null);
  const pendingArchiveFocusRef = useRef<string | null>(null);
  const succeededArchiveIdRef = useRef<string | null>(null);
  const archiveDialogVisibleRef = useRef(false);
  const archiveEpochRef = useRef(0);
  const [archivingEpochs, setArchivingEpochs] = useState<Record<string, number>>({});

  useEffect(
    () => () => {
      if (focusFrameRef.current !== null) {
        window.cancelAnimationFrame(focusFrameRef.current);
      }
    },
    [],
  );

  const getRestoreTargetRadio = (archivedId: string, archivedSucceeded = false): HTMLButtonElement | null => {
    const radios = Array.from(radioGroupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []).filter(
      (el) => el.isConnected !== false,
    );
    if (archivedSucceeded) {
      // Preserve an alternative selected radio (e.g. if selection changed while archiving) before falling back to the built-in default.
      const checkedRadio = radios.find((el) => el.getAttribute('aria-checked') === 'true');
      if (checkedRadio && checkedRadio.getAttribute('data-testid') !== `template-option-${archivedId}`) {
        return checkedRadio;
      }
      // Target the fallback built-in option deterministically on success instead of racing aria-checked before commit.
      return (
        radios.find((el) => el.getAttribute('data-testid') === `template-option-${DEFAULT_BUILTIN_PROJECT_TEMPLATE_KEY}`) ??
        radios.find((el) => el.getAttribute('data-testid') !== `template-option-${archivedId}`) ??
        null
      );
    }
    // Keep focus on the currently selected radio while pending or on failure; switch to another option once archived.
    return (
      radios.find((el) => el.getAttribute('aria-checked') === 'true') ??
      radios.find((el) => el.getAttribute('data-testid') !== `template-option-${archivedId}`) ??
      null
    );
  };

  const shouldRestoreRadioFocus = (archivedId: string, includeConfirmDialog = false): boolean => {
    const activeEl = document.activeElement;
    if (!activeEl || activeEl === document.body || activeEl === document.documentElement) return true;
    if ('isConnected' in activeEl && !(activeEl as { isConnected?: boolean }).isConnected) return true;
    const activeTestId = activeEl.getAttribute('data-testid');
    if (activeTestId === `template-option-${archivedId}` || activeTestId === `template-archive-${archivedId}`) {
      return true;
    }
    if (includeConfirmDialog && activeEl.closest?.('[data-slot="dialog-content"][data-variant="destructive"]')) {
      return true;
    }
    return false;
  };

  const restoreRadioFocus = (archivedId: string, includeConfirmDialog = false, archivedSucceeded = false) => {
    if (focusFrameRef.current !== null) {
      window.cancelAnimationFrame(focusFrameRef.current);
    }
    const archiveEpoch = archiveEpochRef.current;
    focusFrameRef.current = window.requestAnimationFrame(() => {
      focusFrameRef.current = null;
      if (!openRef.current || archiveEpoch !== archiveEpochRef.current || !shouldRestoreRadioFocus(archivedId, includeConfirmDialog)) {
        return;
      }
      const targetRadio = getRestoreTargetRadio(archivedId, archivedSucceeded);
      if (targetRadio?.isConnected !== false) {
        targetRadio?.focus();
      }
    });
  };

  const listQuery = useQuery({
    ...orpc.projects.listTemplates.queryOptions({ input: { language } }),
    enabled: open && mode === 'create',
  });

  const createFromTemplate = useMutation(orpc.projects.createFromTemplate.mutationOptions());
  const createTemplate = useMutation(orpc.projects.createTemplate.mutationOptions());
  const archiveTemplate = useMutation(
    orpc.projects.archiveTemplate.mutationOptions({
      onSuccess: () => {
        refreshProjectQueries();
      },
      onError: (_err, { templateId }) => {
        setArchivingEpochs((prev) => {
          if (!(templateId in prev)) return prev;
          const next = { ...prev };
          delete next[templateId];
          return next;
        });
      },
    }),
  );

  const templates = (listQuery.data?.templates ?? []).filter((item) => {
    const archivingEpoch = archivingEpochs[item.id];
    return archivingEpoch === undefined || archivingEpoch === archiveEpochRef.current;
  });
  const { builtins, customs } = filterPlaybookTemplates(templates, categoryFilter);
  const allTemplates = [...builtins, ...customs];
  const selectedTemplate: ProjectTemplateSummary | undefined =
    allTemplates.find((item) => item.id === selectedId) ??
    templates.find((item) => item.id === selectedId) ??
    (selectedId === DEFAULT_BUILTIN_PROJECT_TEMPLATE_KEY ? (allTemplates[0] ?? templates[0]) : undefined);
  const missingSelectedTemplate =
    mode === 'create' && !listQuery.isPending && !listQuery.error && templates.length > 0 && !selectedTemplate;
  const selectedSopCount = selectedTemplate?.starterSopCount ?? selectedTemplate?.starterSopPreviews?.length ?? 0;
  const selectedHasBundledSops = selectedTemplate?.source === 'builtin' && selectedSopCount > 0;

  const saveInitialName = mode === 'save' ? props.initialName : '';
  const saveInitialDesc = mode === 'save' ? (props.initialDescription ?? '') : '';

  useEffect(() => {
    if (focusFrameRef.current !== null) {
      window.cancelAnimationFrame(focusFrameRef.current);
      focusFrameRef.current = null;
    }
    pendingArchiveFocusRef.current = null;
    succeededArchiveIdRef.current = null;
    archiveDialogVisibleRef.current = false;
    archiveEpochRef.current += 1;
    if (!open) return;
    setNameError(false);
    setTemplateError(false);
    setIdemKey(crypto.randomUUID());
    if (mode === 'save') {
      setName(saveInitialName);
      setDescription(saveInitialDesc);
      setNameEdited(false);
      setDescEdited(false);
      createTemplate.reset();
    } else {
      setCategoryFilter('all');
      setSelectedId(DEFAULT_BUILTIN_PROJECT_TEMPLATE_KEY);
      setPreviewExpanded(true);
      setIncludeStarterSops(true);
      setNameEdited(false);
      setDescEdited(false);
      setStartDate(localTodayInZone(tz));
      setVisibility('org');
      createFromTemplate.reset();
      archiveTemplate.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, saveInitialName, saveInitialDesc]);

  useEffect(() => {
    if (!open || mode !== 'create' || !selectedTemplate) return;
    if (!nameEdited) setName(selectedTemplate.name);
    if (!descEdited) setDescription(selectedTemplate.description ?? '');
  }, [open, mode, selectedTemplate, nameEdited, descEdited]);

  const nameField = fieldControl(`template-dialog-name-${mode}`, { error: nameError });

  const handleSelectTemplate = (template: ProjectTemplateSummary) => {
    setSelectedId(template.id);
    setTemplateError(false);
    if (!nameEdited) setName(template.name);
    if (!descEdited) setDescription(template.description ?? '');
  };

  const handleSelectCategory = (cat: PlaybookCategoryFilter) => {
    setCategoryFilter(cat);
    const nextFiltered = filterPlaybookTemplates(templates, cat);
    const nextVisible = [...nextFiltered.builtins, ...nextFiltered.customs];
    if (nextVisible.length > 0 && !nextVisible.some((item) => item.id === selectedId)) {
      handleSelectTemplate(nextVisible[0]!);
    }
  };

  const handleCategoryTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    const total = PLAYBOOK_CATEGORY_FILTERS.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % total;
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + total) % total;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = total - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const targetCat = PLAYBOOK_CATEGORY_FILTERS[nextIndex];
    if (!targetCat) return;
    handleSelectCategory(targetCat);
    categoryTabListRef.current?.querySelector<HTMLButtonElement>(`[data-testid="playbook-category-tab-${targetCat}"]`)?.focus();
  };

  const handleRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    const nextIndex = nextTemplateRadioIndex(currentIndex, event.key, allTemplates.length);
    if (nextIndex === null) return;
    event.preventDefault();
    const target = allTemplates[nextIndex];
    if (!target) return;
    handleSelectTemplate(target);
    radioGroupRef.current?.querySelector<HTMLButtonElement>(`[data-template-radio-index="${nextIndex}"]`)?.focus();
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError(true);
      return;
    }
    if (mode === 'create' && !selectedTemplate) {
      setTemplateError(true);
      return;
    }
    if (!e.currentTarget.checkValidity()) {
      e.currentTarget.reportValidity();
      return;
    }
    const trimmedDesc = description.trim();
    if (mode === 'save') {
      createTemplate.mutate(
        {
          name: trimmedName,
          description: trimmedDesc || null,
          sourceProjectId: props.projectId,
          timeZone: tz,
          idempotencyKey: idemKey,
        },
        {
          onSuccess: () => {
            refreshProjectQueries();
            onOpenChange(false);
            props.onSaved?.();
          },
        },
      );
      return;
    }

    if (!selectedTemplate) {
      return;
    }

    const refPayload =
      selectedTemplate.source === 'builtin'
        ? {
            builtinKey: (selectedTemplate.builtinKey ?? selectedTemplate.id) as BuiltinProjectTemplateKey,
            includeStarterSops: notesOn && includeStarterSops,
          }
        : { templateId: selectedTemplate.id };

    createFromTemplate.mutate(
      {
        ...refPayload,
        name: trimmedName,
        description: trimmedDesc || null,
        ...(startDate ? { startDate } : {}),
        visibility,
        timeZone: tz,
        language,
        idempotencyKey: idemKey,
      },
      {
        onSuccess: (res) => {
          refreshProjectQueries();
          onOpenChange(false);
          props.onCreated(res.projectId, res);
        },
      },
    );
  };

  const pending = mode === 'create' ? createFromTemplate.isPending : createTemplate.isPending;
  const activeError = mode === 'create' ? (createFromTemplate.error ?? archiveTemplate.error) : createTemplate.error;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className={mode === 'create' ? 'sm:max-w-2xl' : 'sm:max-w-lg'}
        data-testid={mode === 'create' ? 'project-template-dialog' : 'save-project-template-dialog'}
      >
        <DialogHeader>
          <DialogTitle>{mode === 'create' ? t('templates.createTitle') : t('templates.saveTitle')}</DialogTitle>
          <DialogDescription>{mode === 'create' ? t('templates.createDesc') : t('templates.saveDesc')}</DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="space-y-4">
          {mode === 'create' && (
            <div className="space-y-3">
              {listQuery.isPending ? (
                <RowsSkeleton rows={3} />
              ) : listQuery.error ? (
                <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
              ) : (
                <>
                  <div
                    ref={categoryTabListRef}
                    role="tablist"
                    aria-label={t('templates.categoryFilterLabel')}
                    className="flex flex-wrap gap-1.5"
                    data-testid="playbook-category-tabs"
                  >
                    {PLAYBOOK_CATEGORY_FILTERS.map((cat, idx) => {
                      const active = categoryFilter === cat;
                      return (
                        <button
                          key={cat}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          tabIndex={active ? 0 : -1}
                          data-testid={`playbook-category-tab-${cat}`}
                          onClick={() => handleSelectCategory(cat)}
                          onKeyDown={(e) => handleCategoryTabKeyDown(e, idx)}
                          className={`inline-flex min-h-11 items-center rounded-full border px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8 ${
                            active
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                          }`}
                        >
                          {t(`templates.categories.${cat}`)}
                        </button>
                      );
                    })}
                  </div>

                  <div ref={radioGroupRef} role="radiogroup" aria-label={t('templates.pickerLabel')} className="space-y-3">
                    <div className="space-y-2" role="group" aria-labelledby="template-builtin-heading">
                      <p id="template-builtin-heading" className="text-xs font-medium text-muted-foreground">
                        {t('templates.builtinSection')}
                      </p>
                      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {builtins.map((tpl, idx) => {
                          const chosen = selectedTemplate?.id === tpl.id;
                          const focusable = chosen || (!selectedTemplate && idx === 0);
                          const msCount = tpl.milestoneCount ?? tpl.defaultMilestones?.length ?? 0;
                          const sopCount = tpl.starterSopCount ?? tpl.starterSopPreviews?.length ?? 0;
                          const metaParts = [
                            ...(msCount > 0 ? [t('templates.milestoneCount', { count: msCount })] : []),
                            t('templates.taskCount', { count: tpl.taskCount }),
                            ...(sopCount > 0 ? [t('templates.sopCount', { count: sopCount })] : []),
                          ];
                          return (
                            <button
                              key={tpl.id}
                              type="button"
                              role="radio"
                              aria-checked={chosen}
                              tabIndex={focusable ? 0 : -1}
                              data-template-radio-index={idx}
                              data-testid={`template-option-${tpl.id}`}
                              onClick={() => handleSelectTemplate(tpl)}
                              onKeyDown={(e) => handleRadioKeyDown(e, idx)}
                              className={`flex min-h-11 flex-col items-start justify-center gap-1 rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                                chosen ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'border-border hover:bg-muted/40'
                              }`}
                            >
                              <span className="text-sm font-medium text-foreground">{tpl.name}</span>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {metaParts.join(' · ')}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {categoryFilter === 'all' && (
                      <div className="space-y-2" role="group" aria-labelledby="template-custom-heading">
                        <p id="template-custom-heading" className="text-xs font-medium text-muted-foreground">
                          {t('templates.customSection')}
                        </p>
                        {customs.length === 0 ? (
                          <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">
                            {t('templates.customEmpty')}
                          </p>
                        ) : (
                          <div className="max-h-40 divide-y overflow-y-auto rounded-lg border">
                            {customs.map((tpl, idx) => {
                              const flatIndex = builtins.length + idx;
                              const chosen = selectedTemplate?.id === tpl.id;
                              const focusable = chosen || (!selectedTemplate && flatIndex === 0);
                              return (
                                <button
                                  key={tpl.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={chosen}
                                  tabIndex={focusable ? 0 : -1}
                                  data-template-radio-index={flatIndex}
                                  data-testid={`template-option-${tpl.id}`}
                                  onClick={() => handleSelectTemplate(tpl)}
                                  onKeyDown={(e) => handleRadioKeyDown(e, flatIndex)}
                                  className={`flex min-h-11 w-full flex-col justify-center px-3 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                                    chosen ? 'bg-primary/5 ring-1 ring-inset ring-primary' : 'hover:bg-muted/40'
                                  }`}
                                >
                                  <span className="truncate text-sm font-medium text-foreground">{tpl.name}</span>
                                  <span className="text-xs text-muted-foreground">
                                    {t('templates.taskCount', { count: tpl.taskCount })}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {selectedTemplate && (
                    <div data-testid="template-preview" className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <p className="text-xs font-medium text-foreground">{t('templates.previewTitle')}</p>
                          <span className="truncate text-xs text-muted-foreground">{selectedTemplate.name}</span>
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {(selectedTemplate.milestoneCount ?? selectedTemplate.defaultMilestones?.length ?? 0) > 0 && (
                            <Badge variant="outline" className="h-5 px-1.5 text-xs tabular-nums">
                              {t('templates.milestoneCount', {
                                count: selectedTemplate.milestoneCount ?? selectedTemplate.defaultMilestones?.length ?? 0,
                              })}
                            </Badge>
                          )}
                          <Badge variant="outline" className="h-5 px-1.5 text-xs tabular-nums">
                            {t('templates.taskCount', { count: selectedTemplate.taskCount })}
                          </Badge>
                          {selectedSopCount > 0 && (
                            <Badge variant="secondary" className="h-5 px-1.5 text-xs tabular-nums">
                              {t('templates.sopCount', { count: selectedSopCount })}
                            </Badge>
                          )}
                          <button
                            type="button"
                            aria-expanded={previewExpanded}
                            onClick={() => setPreviewExpanded((prev) => !prev)}
                            data-testid="template-preview-toggle"
                            className="inline-flex min-h-11 items-center rounded px-2 text-xs font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
                          >
                            {previewExpanded ? t('templates.previewCollapse') : t('templates.previewExpand')}
                          </button>
                          {selectedTemplate.source === 'custom' && selectedTemplate.canManage && (
                            <ConfirmDialog
                              destructive
                              title={t('templates.archiveConfirmTitle', { name: selectedTemplate.name })}
                              description={t('templates.archiveConfirmDesc')}
                              confirm={t('templates.archiveConfirmBtn')}
                              onOpenChange={(nextOpen) => {
                                if (nextOpen) {
                                  archiveDialogVisibleRef.current = true;
                                  pendingArchiveFocusRef.current = null;
                                  succeededArchiveIdRef.current = null;
                                }
                              }}
                              finalFocus={() => {
                                const archivedId = pendingArchiveFocusRef.current;
                                if (!archivedId) return true;
                                if (!shouldRestoreRadioFocus(archivedId, true)) return false;
                                return (
                                  getRestoreTargetRadio(archivedId, succeededArchiveIdRef.current === archivedId) ??
                                  radioGroupRef.current ??
                                  true
                                );
                              }}
                              onOpenChangeComplete={(nextOpen) => {
                                archiveDialogVisibleRef.current = nextOpen;
                                if (nextOpen) return;
                                const archivedId = pendingArchiveFocusRef.current;
                                if (!archivedId) return;
                                const archivedSucceeded = succeededArchiveIdRef.current === archivedId;
                                // Keep pendingArchiveFocusRef intact until onOpenChange(true) / dialog close so finalFocus sees it even if invoked after onOpenChangeComplete.
                                if (shouldRestoreRadioFocus(archivedId, true)) {
                                  restoreRadioFocus(archivedId, true, archivedSucceeded);
                                }
                              }}
                              onConfirm={() => {
                                const archivedId = selectedTemplate.id;
                                const archiveEpoch = archiveEpochRef.current;
                                pendingArchiveFocusRef.current = archivedId;
                                succeededArchiveIdRef.current = null;
                                setArchivingEpochs((prev) => ({ ...prev, [archivedId]: archiveEpoch }));
                                // Keep focus on the currently selected radio while pending or on error; switch to fallback on success unless user moved elsewhere.
                                restoreRadioFocus(archivedId);
                                archiveTemplate.mutate(
                                  { templateId: archivedId, idempotencyKey: crypto.randomUUID() },
                                  {
                                    onSuccess: () => {
                                      if (archiveEpoch !== archiveEpochRef.current || !openRef.current) return;
                                      const restoreFallbackFocus =
                                        pendingArchiveFocusRef.current === archivedId && shouldRestoreRadioFocus(archivedId, true);
                                      succeededArchiveIdRef.current = archivedId;
                                      setSelectedId((cur) => (cur === archivedId ? DEFAULT_BUILTIN_PROJECT_TEMPLATE_KEY : cur));
                                      if (restoreFallbackFocus) {
                                        restoreRadioFocus(archivedId, true, true);
                                      }
                                    },
                                    onSettled: () => {
                                      if (archiveEpoch !== archiveEpochRef.current) return;
                                      if (!archiveDialogVisibleRef.current) {
                                        pendingArchiveFocusRef.current = null;
                                      }
                                    },
                                  },
                                );
                              }}
                              render={
                                <Button
                                  type="button"
                                  size="icon-sm"
                                  variant="ghost"
                                  className="max-md:min-h-11 max-md:min-w-11"
                                  loading={archiveTemplate.isPending}
                                  aria-label={t('templates.archiveBtn', { name: selectedTemplate.name })}
                                  data-testid={`template-archive-${selectedTemplate.id}`}
                                />
                              }
                            >
                              <ProjectIcon name="archive" className="size-3.5" />
                            </ConfirmDialog>
                          )}
                        </div>
                      </div>
                      {previewExpanded && (
                        <div className="space-y-2.5">
                          {selectedTemplate.defaultMilestones && selectedTemplate.defaultMilestones.length > 0 && (
                            <div className="space-y-1" data-testid="template-preview-milestones">
                              <p className="text-xs font-medium text-foreground">{t('templates.milestonesPreviewTitle')}</p>
                              <ul className="space-y-1 text-xs">
                                {selectedTemplate.defaultMilestones.map((ms, idx) => (
                                  <li key={`${ms.name}-${idx}`} className="flex items-center justify-between gap-2 text-foreground">
                                    <span className="truncate">{ms.name}</span>
                                    <span className="shrink-0 tabular-nums text-muted-foreground">
                                      {t('templates.dueOffset', { days: ms.dueOffsetDays })}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {selectedTemplate.tasks.length === 0 ? (
                            <p className="text-xs text-muted-foreground">{t('templates.emptyTasks')}</p>
                          ) : (
                            <ul className="max-h-32 space-y-1 overflow-y-auto border-t border-border/60 pt-2 text-xs">
                              {selectedTemplate.tasks.map((item, idx) => (
                                <li key={`${item.title}-${idx}`} className="flex items-center justify-between gap-2 text-foreground">
                                  <span className="truncate">{item.title}</span>
                                  {item.dueOffsetDays !== undefined && item.dueOffsetDays !== null && (
                                    <span className="shrink-0 tabular-nums text-muted-foreground">
                                      {t('templates.dueOffset', { days: item.dueOffsetDays })}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          )}
                          {selectedTemplate.defaultColumns && selectedTemplate.defaultColumns.length > 0 && (
                            <div className="space-y-1.5 border-t border-border/60 pt-2" data-testid="template-preview-columns">
                              <p className="text-xs font-medium text-foreground">{t('templates.columnsPreviewTitle')}</p>
                              <div className="flex flex-wrap gap-1.5">
                                {selectedTemplate.defaultColumns.map((col, idx) => (
                                  <Badge key={`${col.taskStatus}-${idx}`} variant="outline" className="gap-1.5 px-2 py-0.5 text-xs">
                                    <span
                                      aria-hidden="true"
                                      className={`size-2 rounded-full ${COLUMN_COLOR_DOT_CLASS[col.color]}`}
                                    />
                                    <span>{col.name}</span>
                                  </Badge>
                                ))}
                              </div>
                            </div>
                          )}
                          {selectedTemplate.starterSopPreviews && selectedTemplate.starterSopPreviews.length > 0 && (
                            <div className="space-y-1.5 border-t border-border/60 pt-2" data-testid="template-preview-sops">
                              <p className="text-xs font-medium text-foreground">{t('templates.sopsPreviewTitle')}</p>
                              <ul className="space-y-1.5 text-xs">
                                {selectedTemplate.starterSopPreviews.map((sop) => (
                                  <li key={sop.key} className="rounded-md border border-border/70 bg-background/80 p-2">
                                    <p className="font-medium text-foreground">{sop.title}</p>
                                    <p className="text-muted-foreground">{sop.summary}</p>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {selectedHasBundledSops && (
                    notesOn ? (
                      <label
                        htmlFor="template-include-sops"
                        className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs"
                        data-testid="template-include-sops-container"
                      >
                        <Checkbox
                          id="template-include-sops"
                          checked={includeStarterSops}
                          onCheckedChange={(checked) => setIncludeStarterSops(Boolean(checked))}
                          data-testid="template-include-sops-checkbox"
                          className="mt-0.5"
                        />
                        <span className="space-y-0.5">
                          <span className="block font-medium text-foreground">{t('templates.includeStarterSopsLabel')}</span>
                          <span className="block text-muted-foreground">
                            {t('templates.includeStarterSopsHint', { count: selectedSopCount })}
                          </span>
                        </span>
                      </label>
                    ) : (
                      <p
                        className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground"
                        data-testid="template-sops-notes-off-hint"
                      >
                        {t('templates.includeStarterSopsNotesOffHint')}
                      </p>
                    )
                  )}
                </>
              )}
              {(templateError || missingSelectedTemplate) && <ErrorText>{t('templates.templateRequired')}</ErrorText>}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={nameField.id}>
              {mode === 'create' ? t('templates.nameLabel') : t('templates.templateNameLabel')}
            </Label>
            <Input
              {...nameField}
              required
              maxLength={200}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setNameEdited(true);
                if (nameError && e.target.value.trim()) setNameError(false);
              }}
            />
            <FieldError id={nameField.id}>{nameError ? t('templates.nameRequired') : null}</FieldError>
          </div>

          {mode === 'create' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="template-start-date">{t('templates.startDateLabel')}</Label>
                <DateInput
                  id="template-start-date"
                  value={startDate}
                  onChange={setStartDate}
                  aria-label={t('templates.startDateLabel')}
                />
              </div>
              <ProjectVisibilityField id="template-project-visibility" value={visibility} onChange={setVisibility} />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`template-desc-${mode}`}>{t('templates.descLabel')}</Label>
            <Textarea
              id={`template-desc-${mode}`}
              rows={2}
              maxLength={2000}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setDescEdited(true);
              }}
            />
          </div>

          {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{tc('cancel')}</DialogClose>
            <Button type="submit" loading={pending} disabled={mode === 'create' && !selectedTemplate}>
              <ProjectIcon name="template" className="size-3.5" />
              {mode === 'create' ? t('templates.createSubmit') : t('templates.saveSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
