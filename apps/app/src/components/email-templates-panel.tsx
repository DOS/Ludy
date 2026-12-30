// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_SLOT_MERGE_FIELDS,
  EMAIL_STARTER_TEMPLATE_CATEGORIES,
  EMAIL_TEMPLATE_KINDS,
  EMAIL_TEMPLATE_LOCALES,
  EMAIL_TEMPLATE_SLOTS,
  lintEmailContent,
  type EmailBlock,
  type EmailBuiltinTemplate,
  type EmailPreviewTicketInput,
  type EmailStarterTemplate,
  type EmailStarterTemplateCategory,
  type EmailTemplateKind,
  type EmailTemplateLocale,
  type EmailTemplateSlot,
  type EmailTemplateSummary,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { EmailBlockComposer, EmailSafeBlockPreview, type PreviewViewport } from './email-block-composer.tsx';
import { EmailLintChecklist } from './email-lint-checklist.tsx';
import type { EmailTemplateSeed } from './email-template-picker.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, fetchEmailPreviewTicket, isTrustedEmailPreviewUrl, orpc, queryClient } from '../lib/api.ts';
import { resolveEmailDefaultPack } from '../lib/email-defaults.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const refreshTemplates = () => queryClient.invalidateQueries({ queryKey: orpc.email.templates.key() });

const DEFAULT_NEW_BLOCKS_VI: EmailBlock[] = [
  { type: 'heading', level: 2, text: 'Tiêu đề thông báo cho {{org_name}}' },
  { type: 'text', text: 'Nội dung thư gửi từ {{brand_name}}.' },
];

const DEFAULT_NEW_BLOCKS_EN: EmailBlock[] = [
  { type: 'heading', level: 2, text: 'Update from {{org_name}}' },
  { type: 'text', text: 'Message sent via {{brand_name}}.' },
];

function defaultNewTemplateContent(locale: EmailTemplateLocale): { subject: string; blocks: EmailBlock[] } {
  if (locale === 'en') {
    return {
      subject: 'Invitation to join {{org_name}} on {{brand_name}}',
      blocks: DEFAULT_NEW_BLOCKS_EN.map((block) => ({ ...block })),
    };
  }
  return {
    subject: 'Lời mời tham gia {{org_name}} trên {{brand_name}}',
    blocks: DEFAULT_NEW_BLOCKS_VI.map((block) => ({ ...block })),
  };
}

type StarterCategoryFilter = 'all' | EmailStarterTemplateCategory;

function serializeTemplateSnapshot(input: {
  name: string;
  apiSlug: string;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
}): string {
  return JSON.stringify(input);
}

export function EmailTemplatesPanel({
  localizationPack,
  onCreateCampaignFromTemplate,
}: {
  localizationPack?: LocalizationPack | undefined;
  onCreateCampaignFromTemplate?: ((seed: EmailTemplateSeed) => void) | undefined;
} = {}) {
  const t = useTranslations('email.templates');
  const tCommon = useTranslations('common');
  const { dateTime } = useFormat();
  const appLocale: EmailTemplateLocale = useLocale() === 'en' ? 'en' : 'vi';
  const effectivePack = resolveEmailDefaultPack(localizationPack);

  const list = useQuery(orpc.email.templates.queryOptions());
  const [starterLocaleOverride, setStarterLocaleOverride] = useState<EmailTemplateLocale | null>(null);
  const starterLocale: EmailTemplateLocale = starterLocaleOverride ?? (effectivePack === 'global' ? 'en' : appLocale);
  const [starterCategory, setStarterCategory] = useState<StarterCategoryFilter>('all');
  const starters = useQuery(orpc.email.templateStarters.queryOptions({ input: { locale: starterLocale } }));

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [kind, setKind] = useState<EmailTemplateKind>('transactional');
  const [transactionalMode, setTransactionalMode] = useState<'slot' | 'api'>('slot');
  const [slot, setSlot] = useState<EmailTemplateSlot>('kernel.member.invite');
  const [apiSlug, setApiSlug] = useState('');
  const initialTemplateLocale: EmailTemplateLocale = effectivePack === 'global' ? 'en' : appLocale;
  const initialTemplateDefaults = defaultNewTemplateContent(initialTemplateLocale);
  const [locale, setLocale] = useState<EmailTemplateLocale>(initialTemplateLocale);
  const [name, setName] = useState('');
  const [subject, setSubject] = useState(initialTemplateDefaults.subject);
  const [preheader, setPreheader] = useState('');
  const [blocks, setBlocks] = useState<EmailBlock[]>(() => initialTemplateDefaults.blocks);
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [builtinSearch, setBuiltinSearch] = useState('');

  // Standalone sandboxed preview sheet (for list cards, builtins, and historical versions).
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [seedingTemplateId, setSeedingTemplateId] = useState<string | null>(null);
  const [seedError, setSeedError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const seedEpochRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seedEpochRef.current += 1;
    };
  }, []);

  const handleCreateCampaignFromTemplate = async (tpl: EmailTemplateSummary) => {
    if (!onCreateCampaignFromTemplate || tpl.publishedVersion === null || seedingTemplateId !== null) return;
    const myEpoch = seedEpochRef.current + 1;
    seedEpochRef.current = myEpoch;
    setSeedError(null);
    setSeedingTemplateId(tpl.id);
    try {
      // Load the immutable published version rather than mutable draft fields from email.template.list.
      const tplDetail = await queryClient.fetchQuery(
        orpc.email.template.queryOptions({ input: { id: tpl.id } }),
      );
      if (!mountedRef.current || seedEpochRef.current !== myEpoch) return;
      const published = tplDetail.versions.find((v) => v.version === tpl.publishedVersion);
      if (!published) {
        setSeedError(t('pickerLoadError'));
        return;
      }
      onCreateCampaignFromTemplate({
        name: tpl.name,
        locale: tpl.locale,
        subject: published.subject,
        preheader: published.preheader,
        blocks: structuredClone(published.blocks),
        aiDrafted: tpl.aiDrafted,
      });
    } catch {
      if (mountedRef.current && seedEpochRef.current === myEpoch) {
        setSeedError(t('pickerLoadError'));
      }
    } finally {
      if (mountedRef.current && seedEpochRef.current === myEpoch) {
        setSeedingTemplateId(null);
      }
    }
  };

  // Split-pane composer sandboxed preview state (for saved templates inside the editor).
  const [composerPreviewUrl, setComposerPreviewUrl] = useState<string | null>(null);
  const [composerPreviewError, setComposerPreviewError] = useState<string | null>(null);
  const [composerPreviewLoading, setComposerPreviewLoading] = useState(false);
  const composerPreviewReqRef = useRef(0);

  // Starter gallery preview sheet state.
  const [previewStarter, setPreviewStarter] = useState<EmailStarterTemplate | null>(null);
  const [starterPreviewViewport, setStarterPreviewViewport] = useState<PreviewViewport>('desktop');

  const detail = useQuery({
    ...orpc.email.template.queryOptions({ input: { id: editingId ?? '00000000-0000-0000-0000-000000000000' } }),
    enabled: editorOpen && editingId !== null,
  });

  const allowedFields =
    kind === 'campaign'
      ? EMAIL_CAMPAIGN_MERGE_FIELDS
      : transactionalMode === 'api'
        ? []
        : EMAIL_SLOT_MERGE_FIELDS[slot];

  const openPreview = async (target: EmailPreviewTicketInput) => {
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await fetchEmailPreviewTicket(target);
      if (!isTrustedEmailPreviewUrl(res.previewUrl)) {
        setPreviewUrl(null);
        setPreviewError(t('previewError'));
        return;
      }
      setPreviewUrl(res.previewUrl);
    } catch (error) {
      setPreviewError(errorMessage(error));
    } finally {
      setPreviewLoading(false);
    }
  };

  const openComposerPreview = async (templateId: string) => {
    const reqId = composerPreviewReqRef.current + 1;
    composerPreviewReqRef.current = reqId;
    setComposerPreviewLoading(true);
    setComposerPreviewError(null);
    try {
      const res = await fetchEmailPreviewTicket({ source: 'template', templateId });
      if (reqId !== composerPreviewReqRef.current) return;
      if (!isTrustedEmailPreviewUrl(res.previewUrl)) {
        setComposerPreviewUrl(null);
        setComposerPreviewError(t('previewError'));
        return;
      }
      setComposerPreviewUrl(res.previewUrl);
    } catch (error) {
      if (reqId !== composerPreviewReqRef.current) return;
      setComposerPreviewError(errorMessage(error));
    } finally {
      if (reqId === composerPreviewReqRef.current) {
        setComposerPreviewLoading(false);
      }
    }
  };

  const editingAiDrafted = list.data?.templates.find((tpl) => tpl.id === editingId)?.aiDrafted === true;

  const trustedPreviewUrl = previewUrl && isTrustedEmailPreviewUrl(previewUrl) ? previewUrl : null;
  const currentSnapshot = serializeTemplateSnapshot({ name, apiSlug, subject, preheader, blocks });
  const latestSnapshotRef = useRef(currentSnapshot);
  latestSnapshotRef.current = currentSnapshot;
  const submittedSnapshotRef = useRef<string | null>(null);
  const hasUnsavedChanges = editingId === null || savedSnapshot === null || savedSnapshot !== currentSnapshot;

  const createMut = useMutation(
    orpc.email.createTemplate.mutationOptions({
      onSuccess: async (created) => {
        toast(t('createdToast'));
        const syncedBlocks = structuredClone(created.blocks);
        const serverSnapshot = serializeTemplateSnapshot({
          name: created.name,
          apiSlug: created.apiSlug ?? '',
          subject: created.subject,
          preheader: created.preheader,
          blocks: syncedBlocks,
        });
        setEditingId(created.id);
        setSavedSnapshot(serverSnapshot);
        // Only overwrite local form fields with server-trimmed values if no edits happened while saving.
        if (submittedSnapshotRef.current !== null && latestSnapshotRef.current === submittedSnapshotRef.current) {
          setName(created.name);
          setApiSlug(created.apiSlug ?? '');
          setSubject(created.subject);
          setPreheader(created.preheader);
          setBlocks(syncedBlocks);
        }
        submittedSnapshotRef.current = null;
        await refreshTemplates();
        void openComposerPreview(created.id);
      },
    }),
  );

  const updateMut = useMutation(
    orpc.email.updateTemplate.mutationOptions({
      onSuccess: async (updated) => {
        toast(t('savedToast'));
        const syncedBlocks = structuredClone(updated.blocks);
        const serverSnapshot = serializeTemplateSnapshot({
          name: updated.name,
          apiSlug: updated.apiSlug ?? '',
          subject: updated.subject,
          preheader: updated.preheader,
          blocks: syncedBlocks,
        });
        setSavedSnapshot(serverSnapshot);
        if (submittedSnapshotRef.current !== null && latestSnapshotRef.current === submittedSnapshotRef.current) {
          setName(updated.name);
          setApiSlug(updated.apiSlug ?? '');
          setSubject(updated.subject);
          setPreheader(updated.preheader);
          setBlocks(syncedBlocks);
        }
        submittedSnapshotRef.current = null;
        await refreshTemplates();
        await queryClient.invalidateQueries({ queryKey: orpc.email.template.key({ input: { id: updated.id } }) });
        void openComposerPreview(updated.id);
      },
    }),
  );

  const publishMut = useMutation(
    orpc.email.publishTemplate.mutationOptions({
      onSuccess: async (res) => {
        toast(t('publishedToast', { version: String(res.version.version) }));
        await refreshTemplates();
        await queryClient.invalidateQueries({ queryKey: orpc.email.template.key({ input: { id: res.template.id } }) });
      },
    }),
  );

  const archiveMut = useMutation(
    orpc.email.archiveTemplate.mutationOptions({
      onSuccess: async () => {
        toast(t('archivedToast'));
        setEditingId(null);
        setEditorOpen(false);
        setSavedSnapshot(null);
        setPreviewUrl(null);
        setPreviewError(null);
        setComposerPreviewUrl(null);
        setComposerPreviewError(null);
        await refreshTemplates();
      },
    }),
  );

  const deleteMut = useMutation(
    orpc.email.deleteTemplate.mutationOptions({
      onSuccess: async () => {
        toast(t('deletedToast'));
        setEditingId(null);
        setEditorOpen(false);
        setSavedSnapshot(null);
        setPreviewUrl(null);
        setPreviewError(null);
        setComposerPreviewUrl(null);
        setComposerPreviewError(null);
        await refreshTemplates();
      },
    }),
  );

  const resetComposerPreview = () => {
    composerPreviewReqRef.current += 1;
    setComposerPreviewUrl(null);
    setComposerPreviewError(null);
    setComposerPreviewLoading(false);
  };

  const startNewTemplate = () => {
    const initialLocale: EmailTemplateLocale = effectivePack === 'global' ? 'en' : appLocale;
    const defaults = defaultNewTemplateContent(initialLocale);
    setEditingId(null);
    setKind('transactional');
    setTransactionalMode('slot');
    setSlot('kernel.member.invite');
    setApiSlug('');
    setLocale(initialLocale);
    setName('');
    setSubject(defaults.subject);
    setPreheader('');
    setBlocks(defaults.blocks);
    setSavedSnapshot(null);
    resetComposerPreview();
    setEditorOpen(true);
  };

  const loadTemplateIntoForm = (tpl: EmailTemplateSummary) => {
    setEditingId(tpl.id);
    setKind(tpl.kind);
    if (tpl.slot) {
      setTransactionalMode('slot');
      setSlot(tpl.slot);
    } else if (tpl.kind === 'transactional') {
      setTransactionalMode('api');
    }
    setApiSlug(tpl.apiSlug ?? '');
    setLocale(tpl.locale);
    setName(tpl.name);
    setSubject(tpl.subject);
    setPreheader(tpl.preheader);
    const clonedBlocks = structuredClone(tpl.blocks);
    setBlocks(clonedBlocks);
    setSavedSnapshot(
      serializeTemplateSnapshot({
        name: tpl.name,
        apiSlug: tpl.apiSlug ?? '',
        subject: tpl.subject,
        preheader: tpl.preheader,
        blocks: clonedBlocks,
      }),
    );
    resetComposerPreview();
    setEditorOpen(true);
    void openComposerPreview(tpl.id);
  };

  const startFromBuiltin = (builtin: EmailBuiltinTemplate) => {
    setEditingId(null);
    setKind('transactional');
    setTransactionalMode('slot');
    setSlot(builtin.slot);
    setApiSlug('');
    setLocale(builtin.locale);
    setName(`${builtin.slot} (${builtin.locale})`);
    setSubject(builtin.subject);
    setPreheader(builtin.preheader);
    setBlocks(structuredClone(builtin.blocks));
    setSavedSnapshot(null);
    resetComposerPreview();
    setEditorOpen(true);
  };

  const startFromStarter = (starter: EmailStarterTemplate) => {
    setPreviewStarter(null);
    setEditingId(null);
    setKind('campaign');
    setTransactionalMode('slot');
    setApiSlug('');
    setLocale(starter.locale);
    setName(starter.name);
    setSubject(starter.subject);
    setPreheader(starter.preheader);
    setBlocks(structuredClone(starter.blocks));
    setSavedSnapshot(null);
    resetComposerPreview();
    setEditorOpen(true);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    submittedSnapshotRef.current = currentSnapshot;
    const normalizedApiSlug = apiSlug.trim().toLowerCase() || null;
    if (editingId) {
      updateMut.mutate({
        id: editingId,
        name,
        ...(kind === 'transactional' && transactionalMode === 'api' ? { apiSlug: normalizedApiSlug } : {}),
        subject,
        preheader,
        blocks,
        idempotencyKey: crypto.randomUUID(),
      });
    } else {
      createMut.mutate({
        kind,
        slot: kind === 'transactional' && transactionalMode === 'slot' ? slot : null,
        apiSlug: kind === 'transactional' && transactionalMode === 'api' ? normalizedApiSlug : null,
        locale,
        name,
        subject,
        preheader,
        blocks,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  const activeError = createMut.error ?? updateMut.error ?? publishMut.error ?? archiveMut.error ?? deleteMut.error;
  const searchNeedle = builtinSearch.trim().toLowerCase();
  const filteredBuiltins = (list.data?.builtins ?? []).filter(
    (b) => !searchNeedle || b.slot.toLowerCase().includes(searchNeedle) || b.subject.toLowerCase().includes(searchNeedle),
  );

  const starterItems = starters.data?.starters ?? [];
  const filteredStarters =
    starterCategory === 'all' ? starterItems : starterItems.filter((item) => item.category === starterCategory);

  const previewOpen = previewLoading || previewError !== null || trustedPreviewUrl !== null;

  return (
    <div className="space-y-6" data-testid="email-templates-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button type="button" className={TOUCH_BUTTON} onClick={startNewTemplate}>
          {t('newButton')}
        </Button>
      </div>

      <section className="space-y-3" data-testid="email-starter-gallery">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <h3 className="text-balance text-base font-medium text-foreground">{t('startersHeading')}</h3>
            <InfoPopover label={t('startersInfoLabel')} title={t('startersHeading')}>
              {t('startersSubtitle')}
            </InfoPopover>
          </div>
          <SegmentedControl
            size="sm"
            value={starterLocale}
            onValueChange={setStarterLocaleOverride}
            aria-label={t('localeLabel')}
          >
            {EMAIL_TEMPLATE_LOCALES.map((loc) => (
              <SegmentedControlItem key={loc} value={loc} data-testid={`starter-locale-${loc}`}>
                {t(`locales.${loc}`)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('startersHeading')}>
          {(['all', ...EMAIL_STARTER_TEMPLATE_CATEGORIES] as const).map((cat) => (
            <Button
              key={cat}
              type="button"
              size="sm"
              variant={starterCategory === cat ? 'default' : 'outline'}
              className={TOUCH_BUTTON}
              aria-pressed={starterCategory === cat}
              data-testid={`starter-category-${cat}`}
              onClick={() => setStarterCategory(cat)}
            >
              {t(`starterCategories.${cat}`)}
            </Button>
          ))}
        </div>

        {starters.isError ? (
          <ErrorText>{t('starterLoadError')}</ErrorText>
        ) : !starters.data ? (
          <CardSkeleton />
        ) : filteredStarters.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('starterEmpty')}</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filteredStarters.map((starter) => (
              <Card
                key={`${starter.id}-${starter.locale}`}
                className="flex min-w-0 flex-col justify-between gap-3 p-4"
                data-testid="email-starter-card"
                data-starter-id={starter.id}
              >
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="secondary">{t(`starterCategories.${starter.category}`)}</Badge>
                    <Badge variant="outline">{starter.locale.toUpperCase()}</Badge>
                  </div>
                  <p className="text-balance font-medium text-foreground">{starter.name}</p>
                  <p className="text-pretty text-sm text-muted-foreground">{starter.description}</p>
                </div>
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    className={TOUCH_BUTTON}
                    data-testid={`use-starter-${starter.id}`}
                    onClick={() => startFromStarter(starter)}
                  >
                    {t('useStarter')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    data-testid={`preview-starter-${starter.id}`}
                    onClick={() => {
                      setStarterPreviewViewport('desktop');
                      setPreviewStarter(starter);
                    }}
                  >
                    {t('previewStarter')}
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {list.isError ? (
        <ErrorText>{t('loadError')}</ErrorText>
      ) : !list.data ? (
        <CardSkeleton />
      ) : (
        <div className="space-y-6">
          <section className="space-y-3">
            <h3 className="text-base font-medium text-foreground">{t('orgTemplatesHeading')}</h3>
            {seedError && <ErrorText>{seedError}</ErrorText>}
            {list.data.templates.length === 0 ? (
              <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
            ) : (
              <div className="space-y-3">
                {list.data.templates.map((tpl) => (
                  <Card key={tpl.id} className="space-y-2 p-4" data-testid="email-template-card">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{tpl.name}</span>
                        <Badge variant="outline">{t(`kinds.${tpl.kind}`)}</Badge>
                        {tpl.slot && <Badge variant="outline">{tpl.slot}</Badge>}
                        {tpl.apiSlug && (
                          <Badge variant="secondary" className="font-mono" data-testid="email-template-api-slug-badge">
                            API: {tpl.apiSlug}
                          </Badge>
                        )}
                        <Badge variant="outline">{tpl.locale.toUpperCase()}</Badge>
                        {tpl.aiDrafted && tpl.publishedVersion === null && !tpl.archivedAt && <Badge variant="outline">{t('aiDraftBadge')}</Badge>}
                        {tpl.archivedAt ? (
                          <Badge variant="destructive">{t('archivedBadge')}</Badge>
                        ) : tpl.publishedVersion ? (
                          <Badge variant="secondary">{t('publishedBadge', { version: String(tpl.publishedVersion) })}</Badge>
                        ) : (
                          <Badge variant="outline">{t('draftBadge')}</Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {!tpl.archivedAt && (
                          <>
                            <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => loadTemplateIntoForm(tpl)}>
                              {t('edit')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              className={TOUCH_BUTTON}
                              onClick={() => void openPreview({ source: 'template', templateId: tpl.id })}
                            >
                              {t('previewButton')}
                            </Button>
                            {onCreateCampaignFromTemplate && tpl.kind === 'campaign' && tpl.publishedVersion !== null && (
                              <Button
                                type="button"
                                variant="secondary"
                                className={TOUCH_BUTTON}
                                disabled={seedingTemplateId === tpl.id}
                                data-testid={`create-campaign-from-template-${tpl.id}`}
                                onClick={() => void handleCreateCampaignFromTemplate(tpl)}
                              >
                                {t('createCampaignFromTemplate')}
                              </Button>
                            )}
                          </>
                        )}
                        {tpl.publishedVersion === null ? (
                          <ConfirmDialog
                            render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                            title={t('deleteDraft')}
                            description={tpl.name}
                            confirm={t('deleteDraft')}
                            cancel={t('previewClose')}
                            destructive
                            onConfirm={() => deleteMut.mutate({ id: tpl.id, idempotencyKey: crypto.randomUUID() })}
                          >
                            {t('deleteDraft')}
                          </ConfirmDialog>
                        ) : !tpl.archivedAt ? (
                          <Button
                            type="button"
                            variant="outline"
                            className={TOUCH_BUTTON}
                            onClick={() => archiveMut.mutate({ id: tpl.id, idempotencyKey: crypto.randomUUID() })}
                          >
                            {t('archive')}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    <p className="text-sm text-muted-foreground">{tpl.subject}</p>
                    {tpl.lintIssues.length > 0 && (
                      <div className="space-y-1 text-xs text-destructive">
                        <p className="font-medium">{t('lintTitle')}</p>
                        {tpl.lintIssues.map((issue, idx) => (
                          <p key={idx}>{issue.detail}</p>
                        ))}
                      </div>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <h3 className="text-base font-medium text-foreground">{t('builtinsHeading')}</h3>
              <Field label={t('builtinsFilterLabel')} id="email-builtins-filter" className="min-w-60">
                {(control) => (
                  <Input
                    {...control}
                    type="search"
                    className="min-h-11"
                    value={builtinSearch}
                    placeholder={t('builtinsFilterPlaceholder')}
                    onChange={(e) => setBuiltinSearch(e.target.value)}
                  />
                )}
              </Field>
            </div>
            <div className="space-y-2">
              {filteredBuiltins.map((b) => (
                <Card key={`${b.slot}-${b.locale}`} className="flex flex-wrap items-center justify-between gap-3 p-3" data-testid="email-builtin-card">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{b.slot}</span>
                      <Badge variant="outline">{b.locale.toUpperCase()}</Badge>
                      <Badge variant={b.overridden ? 'secondary' : 'outline'}>
                        {b.overridden ? t('overriddenBadge') : t('builtinBadge')}
                      </Badge>
                    </div>
                    <p className="text-sm text-muted-foreground">{b.subject}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      onClick={() => void openPreview({ source: 'builtin', slot: b.slot, locale: b.locale })}
                    >
                      {t('previewButton')}
                    </Button>
                    {!b.overridden && (
                      <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => startFromBuiltin(b)}>
                        {t('customizeSlot')}
                      </Button>
                    )}
                  </div>
                </Card>
              ))}
            </div>
          </section>
        </div>
      )}

      <Sheet open={editorOpen} onOpenChange={setEditorOpen}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-5xl" data-testid="email-template-editor-sheet">
          <SheetHeader>
            <SheetTitle>{editingId ? name || t('title') : t('createTitle')}</SheetTitle>
            <SheetDescription>{t('subtitle')}</SheetDescription>
          </SheetHeader>
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            <SheetBody className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label={t('nameLabel')} id="email-tpl-name">
                  {(control) => (
                    <Input
                      {...control}
                      className="min-h-11"
                      value={name}
                      placeholder={t('namePlaceholder')}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('kindLabel')} id="email-tpl-kind">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11"
                      disabled={editingId !== null}
                      value={kind}
                      onChange={(e) => setKind(e.target.value as EmailTemplateKind)}
                    >
                      {EMAIL_TEMPLATE_KINDS.map((k) => (
                        <NativeSelectOption key={k} value={k}>
                          {t(`kinds.${k}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                {kind === 'transactional' && (
                  <>
                    <Field label={t('transactionalTargetLabel')} id="email-tpl-tx-mode">
                      {(control) => (
                        <NativeSelect
                          {...control}
                          className="min-h-11"
                          disabled={editingId !== null}
                          value={transactionalMode}
                          onChange={(e) => setTransactionalMode(e.target.value as 'slot' | 'api')}
                          data-testid="email-tpl-tx-mode"
                        >
                          <NativeSelectOption value="slot">{t('transactionalModeSlot')}</NativeSelectOption>
                          <NativeSelectOption value="api">{t('transactionalModeApi')}</NativeSelectOption>
                        </NativeSelect>
                      )}
                    </Field>
                    {transactionalMode === 'slot' ? (
                      <Field label={t('slotLabel')} id="email-tpl-slot">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11"
                            disabled={editingId !== null}
                            value={slot}
                            onChange={(e) => setSlot(e.target.value as EmailTemplateSlot)}
                          >
                            {EMAIL_TEMPLATE_SLOTS.map((s) => (
                              <NativeSelectOption key={s} value={s}>
                                {s}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    ) : (
                      <Field label={t('apiSlugLabel')} id="email-tpl-api-slug">
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11 font-mono"
                            value={apiSlug}
                            placeholder={t('apiSlugPlaceholder')}
                            onChange={(e) => setApiSlug(e.target.value)}
                            data-testid="email-tpl-api-slug"
                          />
                        )}
                      </Field>
                    )}
                  </>
                )}
                <Field label={t('localeLabel')} id="email-tpl-locale">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11"
                      disabled={editingId !== null}
                      value={locale}
                      onChange={(e) => setLocale(e.target.value as EmailTemplateLocale)}
                    >
                      {EMAIL_TEMPLATE_LOCALES.map((loc) => (
                        <NativeSelectOption key={loc} value={loc}>
                          {t(`locales.${loc}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              </div>

              <EmailBlockComposer
                kind={kind}
                locale={locale}
                localizationPack={effectivePack}
                subject={subject}
                preheader={preheader}
                blocks={blocks}
                allowedFields={allowedFields}
                aiDrafted={editingAiDrafted}
                onSubjectChange={setSubject}
                onPreheaderChange={setPreheader}
                onBlocksChange={setBlocks}
                sandboxedPreviewUrl={composerPreviewUrl}
                sandboxedPreviewLoading={composerPreviewLoading}
                sandboxedPreviewError={composerPreviewError}
                hasUnsavedChanges={hasUnsavedChanges}
                onRefreshSandboxedPreview={editingId ? () => void openComposerPreview(editingId) : undefined}
              />

              <EmailLintChecklist
                issues={lintEmailContent({
                  kind,
                  slot: kind === 'transactional' && transactionalMode === 'slot' ? slot : null,
                  subject,
                  preheader,
                  blocks,
                })}
                testId="email-template-lint-checklist"
              />

              {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

              {editingId && editingAiDrafted && (
                <p className="rounded-md border border-proposal bg-proposal/10 px-3 py-2 text-xs text-foreground" role="note" data-testid="email-template-ai-draft-note">
                  {t('aiDraftNote')}
                </p>
              )}

              {detail.data && detail.data.versions.length > 0 && (
                <div className="space-y-2 border-t border-border pt-3">
                  <h3 className="text-sm font-medium text-foreground">{t('versionsTitle')}</h3>
                  <ul className="space-y-1 text-sm text-muted-foreground">
                    {detail.data.versions.map((v) => (
                      <li key={v.id} className="flex flex-wrap items-center justify-between gap-2">
                        <span>{t('versionItem', { version: String(v.version), at: dateTime(v.publishedAt) })}</span>
                        <Button
                          type="button"
                          variant="outline"
                          className={TOUCH_BUTTON}
                          onClick={() => void openPreview({ source: 'template', templateId: v.templateId, version: v.version })}
                        >
                          {t('previewButton')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </SheetBody>
            <SheetFooter className="flex-wrap">
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setEditorOpen(false)}>
                {tCommon('close')}
              </Button>
              {editingId && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    disabled={previewLoading}
                    onClick={() => void openPreview({ source: 'template', templateId: editingId })}
                  >
                    {t('previewButton')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    disabled={publishMut.isPending}
                    onClick={() => publishMut.mutate({ id: editingId, idempotencyKey: crypto.randomUUID() })}
                  >
                    {t('publish')}
                  </Button>
                </>
              )}
              <Button type="submit" className={TOUCH_BUTTON} disabled={createMut.isPending || updateMut.isPending}>
                {editingId ? t('save') : t('create')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      <Sheet
        open={previewStarter !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPreviewStarter(null);
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="email-starter-preview-sheet">
          <SheetHeader>
            <SheetTitle>{previewStarter?.name ?? t('starterPreviewTitle')}</SheetTitle>
            {previewStarter && <SheetDescription>{previewStarter.description}</SheetDescription>}
          </SheetHeader>
          <SheetBody className="space-y-3">
            <div className="flex justify-end">
              <SegmentedControl
                size="sm"
                value={starterPreviewViewport}
                onValueChange={setStarterPreviewViewport}
                aria-label={t('previewPaneTitle')}
              >
                <SegmentedControlItem value="desktop">{t('previewDesktop')}</SegmentedControlItem>
                <SegmentedControlItem value="mobile">{t('previewMobile')}</SegmentedControlItem>
              </SegmentedControl>
            </div>
            {previewStarter && (
              <EmailSafeBlockPreview
                kind="campaign"
                locale={previewStarter.locale}
                localizationPack={effectivePack}
                subject={previewStarter.subject}
                preheader={previewStarter.preheader}
                blocks={previewStarter.blocks}
                viewport={starterPreviewViewport}
              />
            )}
          </SheetBody>
          <SheetFooter className="flex-wrap">
            <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setPreviewStarter(null)}>
              {t('previewClose')}
            </Button>
            {previewStarter && (
              <Button type="button" className={TOUCH_BUTTON} onClick={() => startFromStarter(previewStarter)}>
                {t('useStarter')}
              </Button>
            )}
          </SheetFooter>
        </SheetContent>
      </Sheet>

      <Sheet
        open={previewOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setPreviewUrl(null);
            setPreviewError(null);
          }
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="email-preview-card">
          <SheetHeader>
            <SheetTitle>{t('previewTitle')}</SheetTitle>
          </SheetHeader>
          <SheetBody className="space-y-3">
            {previewLoading && <p className="text-sm text-muted-foreground">{t('previewLoading')}</p>}
            {previewError && <ErrorText>{previewError}</ErrorText>}
            {trustedPreviewUrl && (
              <iframe
                title={t('previewFrameTitle')}
                sandbox=""
                src={trustedPreviewUrl}
                referrerPolicy="no-referrer"
                className="h-[540px] w-full rounded-md border border-border bg-background"
              />
            )}
          </SheetBody>
          <SheetFooter>
            <Button
              type="button"
              variant="outline"
              className={TOUCH_BUTTON}
              onClick={() => {
                setPreviewUrl(null);
                setPreviewError(null);
              }}
            >
              {t('previewClose')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
