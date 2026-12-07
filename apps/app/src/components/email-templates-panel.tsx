// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_SLOT_MERGE_FIELDS,
  EMAIL_TEMPLATE_KINDS,
  EMAIL_TEMPLATE_LOCALES,
  EMAIL_TEMPLATE_SLOTS,
  lintEmailContent,
  type EmailBlock,
  type EmailBuiltinTemplate,
  type EmailPreviewTicketInput,
  type EmailTemplateKind,
  type EmailTemplateLocale,
  type EmailTemplateSlot,
  type EmailTemplateSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { EmailLintChecklist } from './email-lint-checklist.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, fetchEmailPreviewTicket, isTrustedEmailPreviewUrl, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const refreshTemplates = () => queryClient.invalidateQueries({ queryKey: orpc.email.templates.key() });

const DEFAULT_NEW_BLOCKS: EmailBlock[] = [
  { type: 'heading', level: 2, text: 'Tiêu đề thông báo cho {{org_name}}' },
  { type: 'text', text: 'Nội dung thư gửi từ {{brand_name}}.' },
];

type BlockType = EmailBlock['type'];

function makeDefaultBlock(type: BlockType): EmailBlock {
  switch (type) {
    case 'heading':
      return { type: 'heading', level: 2, text: 'Tiêu đề mới' };
    case 'text':
      return { type: 'text', text: 'Nội dung đoạn văn', tone: 'normal' };
    case 'button':
      return { type: 'button', label: 'Mở liên kết', url: 'https://ludy.vn' };
    case 'image':
      return { type: 'image', url: 'https://ludy.vn/logo.png', alt: 'Logo', width: 240 };
    case 'divider':
      return { type: 'divider' };
    case 'columns':
      return {
        type: 'columns',
        columns: [
          { heading: 'Cột 1', text: 'Nội dung 1' },
          { heading: 'Cột 2', text: 'Nội dung 2' },
        ],
      };
    case 'promo':
      return {
        type: 'promo',
        badge: 'Ưu đãi',
        title: 'Ưu đãi nổi bật',
        body: 'Thông tin chiến dịch tiếp thị.',
        buttonLabel: 'Xem thêm',
        buttonUrl: 'https://ludy.vn',
      };
    case 'footer':
      return { type: 'footer', text: 'Ghi chú chân trang.' };
  }
}

function BlockRowEditor({
  block,
  index,
  total,
  kind,
  onChange,
  onMove,
  onRemove,
}: {
  block: EmailBlock;
  index: number;
  total: number;
  kind: EmailTemplateKind;
  onChange: (next: EmailBlock) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
}) {
  const t = useTranslations('email.templates');
  const idPrefix = `email-block-${index}`;

  return (
    <div className="space-y-3 rounded-md border border-border p-3" data-testid={`email-block-editor-${index}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge variant="outline">{t(`blockTypes.${block.type}`)}</Badge>
        <div className="flex gap-1">
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            aria-label={`${t('moveUp')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          >
            {t('moveUp')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            aria-label={`${t('moveDown')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
            disabled={index === total - 1}
            onClick={() => onMove(1)}
          >
            {t('moveDown')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={TOUCH_BUTTON}
            aria-label={`${t('removeBlock')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
            disabled={total <= 1}
            onClick={onRemove}
          >
            {t('removeBlock')}
          </Button>
        </div>
      </div>

      {block.type === 'heading' && (
        <div className="grid gap-3 sm:grid-cols-[140px_1fr]">
          <Field label={t('blockHeadingLevel')} id={`${idPrefix}-level`}>
            {(control) => (
              <NativeSelect
                {...control}
                className="min-h-11"
                value={String(block.level)}
                onChange={(e) => onChange({ ...block, level: Number(e.target.value) as 1 | 2 | 3 })}
              >
                <NativeSelectOption value="1">H1</NativeSelectOption>
                <NativeSelectOption value="2">H2</NativeSelectOption>
                <NativeSelectOption value="3">H3</NativeSelectOption>
              </NativeSelect>
            )}
          </Field>
          <Field label={t('blockTextLabel')} id={`${idPrefix}-text`}>
            {(control) => (
              <Input {...control} className="min-h-11" value={block.text} onChange={(e) => onChange({ ...block, text: e.target.value })} />
            )}
          </Field>
        </div>
      )}

      {block.type === 'text' && (
        <div className="space-y-2">
          <Field label={t('blockTextLabel')} id={`${idPrefix}-text`}>
            {(control) => (
              <Textarea {...control} rows={3} value={block.text} onChange={(e) => onChange({ ...block, text: e.target.value })} />
            )}
          </Field>
          <div className="flex flex-wrap items-center gap-4">
            <Field label={t('blockToneLabel')} id={`${idPrefix}-tone`}>
              {(control) => (
                <NativeSelect
                  {...control}
                  className="min-h-11"
                  value={block.tone ?? 'normal'}
                  onChange={(e) => onChange({ ...block, tone: e.target.value as 'normal' | 'muted' })}
                >
                  <NativeSelectOption value="normal">{t('blockTones.normal')}</NativeSelectOption>
                  <NativeSelectOption value="muted">{t('blockTones.muted')}</NativeSelectOption>
                </NativeSelect>
              )}
            </Field>
            {kind === 'campaign' && (
              <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={Boolean(block.promotional)}
                  onCheckedChange={(checked) => onChange({ ...block, promotional: checked === true })}
                />
                {t('blockPromoCheckbox')}
              </label>
            )}
          </div>
        </div>
      )}

      {block.type === 'button' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('blockButtonLabel')} id={`${idPrefix}-label`}>
            {(control) => (
              <Input {...control} className="min-h-11" value={block.label} onChange={(e) => onChange({ ...block, label: e.target.value })} />
            )}
          </Field>
          <Field label={t('blockButtonUrl')} id={`${idPrefix}-url`}>
            {(control) => (
              <Input {...control} className="min-h-11" value={block.url} onChange={(e) => onChange({ ...block, url: e.target.value })} />
            )}
          </Field>
        </div>
      )}

      {block.type === 'image' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('blockImageUrl')} id={`${idPrefix}-url`}>
            {(control) => (
              <Input {...control} className="min-h-11" value={block.url} onChange={(e) => onChange({ ...block, url: e.target.value })} />
            )}
          </Field>
          <Field label={t('blockImageAlt')} id={`${idPrefix}-alt`}>
            {(control) => (
              <Input {...control} className="min-h-11" value={block.alt} onChange={(e) => onChange({ ...block, alt: e.target.value })} />
            )}
          </Field>
        </div>
      )}

      {block.type === 'promo' && (
        <div className="space-y-2">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('blockPromoBadge')} id={`${idPrefix}-badge`}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11"
                  value={block.badge ?? ''}
                  onChange={(e) => onChange({ ...block, badge: e.target.value || undefined })}
                />
              )}
            </Field>
            <Field label={t('blockPromoTitle')} id={`${idPrefix}-title`}>
              {(control) => (
                <Input {...control} className="min-h-11" value={block.title} onChange={(e) => onChange({ ...block, title: e.target.value })} />
              )}
            </Field>
          </div>
          <Field label={t('blockPromoBody')} id={`${idPrefix}-body`}>
            {(control) => (
              <Textarea {...control} rows={2} value={block.body} onChange={(e) => onChange({ ...block, body: e.target.value })} />
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('blockButtonLabel')} id={`${idPrefix}-btn-label`}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11"
                  value={block.buttonLabel ?? ''}
                  onChange={(e) => onChange({ ...block, buttonLabel: e.target.value || undefined })}
                />
              )}
            </Field>
            <Field label={t('blockButtonUrl')} id={`${idPrefix}-btn-url`}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11"
                  value={block.buttonUrl ?? ''}
                  onChange={(e) => onChange({ ...block, buttonUrl: e.target.value || undefined })}
                />
              )}
            </Field>
          </div>
        </div>
      )}

      {block.type === 'footer' && (
        <Field label={t('blockFooterLabel')} id={`${idPrefix}-footer`}>
          {(control) => (
            <Input {...control} className="min-h-11" value={block.text} onChange={(e) => onChange({ ...block, text: e.target.value })} />
          )}
        </Field>
      )}

      {block.type === 'columns' && (
        <div className="grid gap-3 sm:grid-cols-2">
          {block.columns.map((col, colIdx) => (
            <div key={colIdx} className="space-y-2 rounded border border-border p-2">
              <Field label={`${t('blockTypes.columns')} ${colIdx + 1}`} id={`${idPrefix}-col-${colIdx}-heading`}>
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    value={col.heading ?? ''}
                    onChange={(e) =>
                      onChange({
                        ...block,
                        columns: block.columns.map((c, j) => (j === colIdx ? { ...c, heading: e.target.value || undefined } : c)),
                      })
                    }
                  />
                )}
              </Field>
              <Field label={t('blockTextLabel')} id={`${idPrefix}-col-${colIdx}-text`}>
                {(control) => (
                  <Textarea
                    {...control}
                    rows={2}
                    value={col.text}
                    onChange={(e) =>
                      onChange({
                        ...block,
                        columns: block.columns.map((c, j) => (j === colIdx ? { ...c, text: e.target.value } : c)),
                      })
                    }
                  />
                )}
              </Field>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function EmailTemplatesPanel() {
  const t = useTranslations('email.templates');
  const tCommon = useTranslations('common');
  const { dateTime } = useFormat();
  const list = useQuery(orpc.email.templates.queryOptions());

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [kind, setKind] = useState<EmailTemplateKind>('transactional');
  const [slot, setSlot] = useState<EmailTemplateSlot>('kernel.member.invite');
  const [locale, setLocale] = useState<EmailTemplateLocale>('vi');
  const [name, setName] = useState('');
  const [subject, setSubject] = useState('Lời mời tham gia {{org_name}} trên {{brand_name}}');
  const [preheader, setPreheader] = useState('');
  const [blocks, setBlocks] = useState<EmailBlock[]>(DEFAULT_NEW_BLOCKS);
  const [newBlockType, setNewBlockType] = useState<BlockType>('text');
  const [builtinSearch, setBuiltinSearch] = useState('');

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const detail = useQuery({
    ...orpc.email.template.queryOptions({ input: { id: editingId ?? '00000000-0000-0000-0000-000000000000' } }),
    enabled: editorOpen && editingId !== null,
  });

  const allowedFields = kind === 'campaign' ? EMAIL_CAMPAIGN_MERGE_FIELDS : EMAIL_SLOT_MERGE_FIELDS[slot];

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

  const editingAiDrafted = list.data?.templates.find((tpl) => tpl.id === editingId)?.aiDrafted === true;

  const trustedPreviewUrl = previewUrl && isTrustedEmailPreviewUrl(previewUrl) ? previewUrl : null;

  const createMut = useMutation(
    orpc.email.createTemplate.mutationOptions({
      onSuccess: async (created) => {
        toast(t('createdToast'));
        setEditingId(created.id);
        await refreshTemplates();
      },
    }),
  );

  const updateMut = useMutation(
    orpc.email.updateTemplate.mutationOptions({
      onSuccess: async (updated) => {
        toast(t('savedToast'));
        await refreshTemplates();
        await queryClient.invalidateQueries({ queryKey: orpc.email.template.key({ input: { id: updated.id } }) });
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
        setPreviewUrl(null);
        setPreviewError(null);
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
        setPreviewUrl(null);
        setPreviewError(null);
        await refreshTemplates();
      },
    }),
  );

  const startNewTemplate = () => {
    setEditingId(null);
    setKind('transactional');
    setSlot('kernel.member.invite');
    setLocale('vi');
    setName('');
    setSubject('Lời mời tham gia {{org_name}} trên {{brand_name}}');
    setPreheader('');
    setBlocks([...DEFAULT_NEW_BLOCKS]);
    setEditorOpen(true);
  };

  const loadTemplateIntoForm = (tpl: EmailTemplateSummary) => {
    setEditingId(tpl.id);
    setKind(tpl.kind);
    if (tpl.slot) setSlot(tpl.slot);
    setLocale(tpl.locale);
    setName(tpl.name);
    setSubject(tpl.subject);
    setPreheader(tpl.preheader);
    setBlocks(tpl.blocks);
    setEditorOpen(true);
  };

  const startFromBuiltin = (builtin: EmailBuiltinTemplate) => {
    setEditingId(null);
    setKind('transactional');
    setSlot(builtin.slot);
    setLocale(builtin.locale);
    setName(`${builtin.slot} (${builtin.locale})`);
    setSubject(builtin.subject);
    setPreheader(builtin.preheader);
    setBlocks(builtin.blocks);
    setEditorOpen(true);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (editingId) {
      updateMut.mutate({ id: editingId, name, subject, preheader, blocks, idempotencyKey: crypto.randomUUID() });
    } else {
      createMut.mutate({
        kind,
        slot: kind === 'transactional' ? slot : null,
        locale,
        name,
        subject,
        preheader,
        blocks,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  const availableBlockTypes: BlockType[] =
    kind === 'campaign'
      ? ['heading', 'text', 'button', 'image', 'divider', 'columns', 'promo', 'footer']
      : ['heading', 'text', 'button', 'image', 'divider', 'columns', 'footer'];

  const activeError = createMut.error ?? updateMut.error ?? publishMut.error ?? archiveMut.error ?? deleteMut.error;
  const searchNeedle = builtinSearch.trim().toLowerCase();
  const filteredBuiltins = (list.data?.builtins ?? []).filter(
    (b) => !searchNeedle || b.slot.toLowerCase().includes(searchNeedle) || b.subject.toLowerCase().includes(searchNeedle),
  );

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

      {list.isError ? (
        <ErrorText>{t('loadError')}</ErrorText>
      ) : !list.data ? (
        <CardSkeleton />
      ) : (
        <div className="space-y-6">
          <section className="space-y-3">
            <h3 className="text-base font-medium text-foreground">{t('orgTemplatesHeading')}</h3>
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
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="email-template-editor-sheet">
          <SheetHeader>
            <SheetTitle>{editingId ? name || t('title') : t('createTitle')}</SheetTitle>
            <SheetDescription>{t('subtitle')}</SheetDescription>
          </SheetHeader>
          <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
            <SheetBody className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3">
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

              <div className="grid gap-3 sm:grid-cols-2">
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
                <Field label={t('preheaderLabel')} id="email-tpl-preheader">
                  {(control) => (
                    <Input {...control} className="min-h-11" value={preheader} onChange={(e) => setPreheader(e.target.value)} />
                  )}
                </Field>
              </div>

              <Field label={t('subjectLabel')} id="email-tpl-subject">
                {(control) => (
                  <Input {...control} className="min-h-11" value={subject} onChange={(e) => setSubject(e.target.value)} />
                )}
              </Field>

              <p className="text-xs text-muted-foreground">
                {t('allowedFieldsLabel')} {allowedFields.map((f) => `{{${f}}}`).join(', ')}
              </p>

              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium text-foreground">{t('blocksTitle')}</span>
                  <div className="flex items-center gap-2">
                    <NativeSelect
                      aria-label={t('addBlock')}
                      className="min-h-11"
                      value={newBlockType}
                      onChange={(e) => setNewBlockType(e.target.value as BlockType)}
                    >
                      {availableBlockTypes.map((bt) => (
                        <NativeSelectOption key={bt} value={bt}>
                          {t(`blockTypes.${bt}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <Button
                      type="button"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      onClick={() => setBlocks((prev) => [...prev, makeDefaultBlock(newBlockType)])}
                    >
                      {t('addBlock')}
                    </Button>
                  </div>
                </div>

                {blocks.map((block, index) => (
                  <BlockRowEditor
                    key={`${block.type}-${index}`}
                    block={block}
                    index={index}
                    total={blocks.length}
                    kind={kind}
                    onChange={(next) => setBlocks((prev) => prev.map((b, i) => (i === index ? next : b)))}
                    onMove={(delta) =>
                      setBlocks((prev) => {
                        const target = index + delta;
                        if (target < 0 || target >= prev.length) return prev;
                        const copy = [...prev];
                        const [item] = copy.splice(index, 1);
                        copy.splice(target, 0, item!);
                        return copy;
                      })
                    }
                    onRemove={() => setBlocks((prev) => prev.filter((_, i) => i !== index))}
                  />
                ))}
              </div>

              <EmailLintChecklist
                issues={lintEmailContent({
                  kind,
                  slot: kind === 'transactional' ? slot : null,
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
