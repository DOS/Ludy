// SPDX-License-Identifier: AGPL-3.0-only
// Reusable visual split-pane Email block composer (#8768):
// - Left pane: subject/preheader, 1-click merge-field chips, visual block toolbar, drag/keyboard reorder, duplicate, delete.
// - Right pane: Desktop / Mobile width toggle with live pure-React safe preview and server sandboxed iframe preview.
// Renders strictly through React nodes under Trusted Types.
import { useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { EmailBlock, EmailTemplateKind, EmailTemplateLocale, LocalizationPack } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, Field } from './ui.tsx';
import { isTrustedEmailPreviewUrl } from '../lib/api.ts';
import { resolveEmailDefaultPack, resolveEmailDefaultSiteUrl } from '../lib/email-defaults.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const STABLE_ITEM_IDS = new WeakMap<object, string>();
let stableItemSeq = 0;

function getStableId(item: object): string {
  const existing = STABLE_ITEM_IDS.get(item);
  if (existing) return existing;
  stableItemSeq += 1;
  const id = `eblk-${stableItemSeq}`;
  STABLE_ITEM_IDS.set(item, id);
  return id;
}

function preserveStableId(prev: object, next: object): void {
  STABLE_ITEM_IDS.set(next, getStableId(prev));
}

export type EmailBlockType = EmailBlock['type'];

export const MAX_COMPOSER_BLOCKS = 100;

export type PreviewViewport = 'desktop' | 'mobile';
export type PreviewMode = 'live' | 'sandboxed';

type MergeFieldTarget =
  | { kind: 'subject' }
  | { kind: 'preheader' }
  | { kind: 'block'; index: number; field: 'text' | 'label' | 'title' | 'body' | 'colHeading' | 'colText'; colIndex?: number };

const SAMPLE_PREVIEW_VALUES: Record<EmailTemplateLocale, Readonly<Record<string, string>>> = {
  vi: {
    org_name: 'Công ty Minh Phát',
    brand_name: 'Ludy',
    recipient_name: 'Minh Anh',
    recipient_email: 'khach@example.test',
    topic_name: 'Bản tin khách hàng',
    inviter: 'Nguyễn Lan',
    role_label: 'quản trị',
    customer_name: 'Công ty Minh Phát',
    guest_name: 'Trần Bình',
    sender_name: 'Đội ngũ hỗ trợ',
    period_label: '12/2026',
    invoice_number: 'HD-2026-0142',
    amount_due: '12.500.000 VND',
    due_date: '30/12/2026',
  },
  en: {
    org_name: 'Acme Co.',
    brand_name: 'Ludy',
    recipient_name: 'Alex Morgan',
    recipient_email: 'customer@example.test',
    topic_name: 'Customer Newsletter',
    inviter: 'Alex Morgan',
    role_label: 'admin',
    customer_name: 'Acme Co.',
    guest_name: 'Jordan Lee',
    sender_name: 'Support Team',
    period_label: '12/2026',
    invoice_number: 'INV-2026-0142',
    amount_due: '$1,250',
    due_date: '2026-12-30',
  },
};

function samplePreviewValuesFor(
  locale: EmailTemplateLocale,
  localizationPack?: LocalizationPack,
): Readonly<Record<string, string>> {
  const baseUrl = resolveEmailDefaultSiteUrl({
    localizationPack: localizationPack ?? (locale === 'en' ? 'global' : undefined),
  });
  return {
    ...SAMPLE_PREVIEW_VALUES[locale],
    app_url: baseUrl,
    unsubscribe_url: `${baseUrl}/email/unsubscribe`,
    preferences_url: `${baseUrl}/email/preferences`,
  };
}

export function makeDefaultEmailBlock(
  type: EmailBlockType,
  locale: EmailTemplateLocale = 'vi',
  options?: { localizationPack?: LocalizationPack | undefined; defaultUrl?: string | undefined },
): EmailBlock {
  const isEn = locale === 'en';
  const baseUrl =
    options?.defaultUrl?.trim() ||
    resolveEmailDefaultSiteUrl({
      localizationPack: options?.localizationPack ?? (isEn ? 'global' : undefined),
    });
  switch (type) {
    case 'heading':
      return { type: 'heading', level: 2, text: isEn ? 'New section heading' : 'Tiêu đề mới' };
    case 'text':
      return { type: 'text', text: isEn ? 'Write your message here.' : 'Nội dung đoạn văn mới.', tone: 'normal' };
    case 'button':
      return { type: 'button', label: isEn ? 'Learn more' : 'Xem chi tiết', url: baseUrl };
    case 'image':
      return { type: 'image', url: `${baseUrl}/logo.png`, alt: isEn ? 'Brand banner' : 'Hình minh họa', width: 520 };
    case 'divider':
      return { type: 'divider' };
    case 'columns':
      return {
        type: 'columns',
        columns: [
          { heading: isEn ? 'Column 1' : 'Cột 1', text: isEn ? 'Highlight detail 1.' : 'Nội dung nổi bật 1.' },
          { heading: isEn ? 'Column 2' : 'Cột 2', text: isEn ? 'Highlight detail 2.' : 'Nội dung nổi bật 2.' },
        ],
      };
    case 'promo':
      return {
        type: 'promo',
        badge: isEn ? 'Featured' : 'Ưu đãi',
        title: isEn ? 'Featured offer' : 'Ưu đãi nổi bật',
        body: isEn ? 'Share key details for your subscribers.' : 'Thông tin nổi bật dành cho khách hàng.',
        buttonLabel: isEn ? 'View details' : 'Xem thêm',
        buttonUrl: baseUrl,
      };
    case 'footer':
      return { type: 'footer', text: isEn ? 'Reply to this email if you need support.' : 'Phản hồi email này nếu bạn cần hỗ trợ.' };
  }
}

export function moveEmailBlock(blocks: readonly EmailBlock[], fromIndex: number, toIndex: number): EmailBlock[] {
  if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= blocks.length || toIndex < 0 || toIndex >= blocks.length) {
    return [...blocks];
  }
  const next = [...blocks];
  const [moved] = next.splice(fromIndex, 1);
  if (moved) next.splice(toIndex, 0, moved);
  return next;
}

export function duplicateEmailBlock(blocks: readonly EmailBlock[], index: number): EmailBlock[] {
  if (index < 0 || index >= blocks.length || blocks.length >= MAX_COMPOSER_BLOCKS) {
    return [...blocks];
  }
  const copy = structuredClone(blocks[index]!);
  const next = [...blocks];
  next.splice(index + 1, 0, copy);
  return next;
}

export function removeEmailBlock(blocks: readonly EmailBlock[], index: number): EmailBlock[] {
  if (blocks.length <= 1 || index < 0 || index >= blocks.length) {
    return [...blocks];
  }
  return blocks.filter((_, i) => i !== index);
}

export function insertMergeToken(
  current: string,
  field: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): string {
  const token = `{{${field}}}`;
  if (
    typeof selectionStart === 'number' &&
    typeof selectionEnd === 'number' &&
    selectionStart >= 0 &&
    selectionEnd >= selectionStart &&
    selectionEnd <= current.length
  ) {
    return `${current.slice(0, selectionStart)}${token}${current.slice(selectionEnd)}`;
  }
  if (!current) return token;
  const separator = /\s$/.test(current) ? '' : ' ';
  return `${current}${separator}${token}`;
}

export function resolvePreviewCopy(
  value: string,
  locale: EmailTemplateLocale,
  localizationPack?: LocalizationPack,
): string {
  const samples = samplePreviewValuesFor(locale, localizationPack);
  return value.replace(/\{\{([a-z0-9_]+)\}\}/g, (match, key: string) => samples[key] ?? match);
}

function isSafePreviewHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function ImageWidthInput({
  id,
  'aria-describedby': ariaDescribedBy,
  value,
  onChange,
}: {
  id: string;
  'aria-describedby'?: string | undefined;
  value: number | undefined;
  onChange: (next: number | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const displayed = draft ?? (value !== undefined ? String(value) : '');

  return (
    <Input
      id={id}
      aria-describedby={ariaDescribedBy}
      type="number"
      min={40}
      max={600}
      placeholder="560"
      className="min-h-11"
      value={displayed}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw.trim() === '') {
          onChange(undefined);
          return;
        }
        const num = Number(raw);
        if (Number.isFinite(num) && num >= 40 && num <= 600) {
          onChange(Math.round(num));
        }
      }}
      onBlur={() => {
        if (draft === null) return;
        const trimmed = draft.trim();
        setDraft(null);
        if (!trimmed) {
          onChange(undefined);
          return;
        }
        const num = Number(trimmed);
        if (!Number.isFinite(num)) {
          onChange(undefined);
          return;
        }
        const clamped = Math.min(600, Math.max(40, Math.round(num)));
        onChange(clamped);
      }}
    />
  );
}

export function EmailSafeBlockPreview({
  kind,
  locale,
  subject,
  preheader,
  blocks,
  viewport,
  aiDrafted = false,
  localizationPack,
}: {
  kind: EmailTemplateKind;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  viewport: PreviewViewport;
  aiDrafted?: boolean | undefined;
  localizationPack?: LocalizationPack | undefined;
}) {
  const t = useTranslations('email.templates');
  const effectivePack = resolveEmailDefaultPack(localizationPack);
  const resolvedSubject = resolvePreviewCopy(subject, locale, effectivePack).trim();
  const resolvedPreheader = resolvePreviewCopy(preheader, locale, effectivePack).trim();
  const frameWidthClass = viewport === 'mobile' ? 'max-w-[375px]' : 'max-w-[600px]';

  return (
    <div
      className="rounded-lg border border-border bg-muted/40 p-3 sm:p-4"
      data-testid="email-live-preview-pane"
      data-viewport={viewport}
    >
      <div className={`mx-auto w-full ${frameWidthClass} space-y-3 transition-all`}>
        <div className="space-y-1 rounded-md border border-border bg-background px-3 py-2 text-xs">
          <p className="break-words text-pretty font-medium text-foreground">
            <span className="text-muted-foreground">{t('previewSubjectLabel')} </span>
            {resolvedSubject || '-'}
          </p>
          {resolvedPreheader && (
            <p className="break-words text-pretty text-muted-foreground">
              <span>{t('previewPreheaderLabel')} </span>
              {resolvedPreheader}
            </p>
          )}
        </div>

        <div className="space-y-3 rounded-lg border border-border bg-card p-5 text-card-foreground shadow-xs">
          {blocks.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('previewEmpty')}</p>
          ) : (
            blocks.map((block) => {
              const pvKey = getStableId(block);
              switch (block.type) {
                case 'heading': {
                  const text = resolvePreviewCopy(block.text, locale, effectivePack);
                  const sizeClass =
                    block.level === 1 ? 'text-xl font-bold' : block.level === 2 ? 'text-lg font-semibold' : 'text-base font-semibold';
                  return (
                    <p key={pvKey} className={`${sizeClass} text-balance leading-snug text-foreground`}>
                      {text}
                    </p>
                  );
                }
                case 'text': {
                  const text = resolvePreviewCopy(block.text, locale, effectivePack);
                  const toneClass = block.tone === 'muted' ? 'text-xs text-muted-foreground' : 'text-sm text-foreground';
                  return (
                    <div key={pvKey} className={`space-y-2 whitespace-pre-line break-words text-pretty leading-relaxed ${toneClass}`}>
                      {text}
                    </div>
                  );
                }
                case 'button': {
                  const label = resolvePreviewCopy(block.label, locale, effectivePack);
                  return (
                    <div key={pvKey} className="py-1">
                      <span className="inline-flex min-h-10 items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
                        {label}
                      </span>
                    </div>
                  );
                }
                case 'image': {
                  const resolvedUrl = resolvePreviewCopy(block.url, locale, effectivePack);
                  const alt = resolvePreviewCopy(block.alt, locale, effectivePack) || t('blockTypes.image');
                  if (aiDrafted || !isSafePreviewHttpsUrl(resolvedUrl)) {
                    return (
                      <div
                        key={pvKey}
                        className="rounded-md border border-dashed border-border bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground"
                      >
                        {t('previewImageBlocked', { alt })}
                      </div>
                    );
                  }
                  return (
                    <div key={pvKey} className="rounded-md border border-border bg-muted/20 p-2 text-center">
                      <p className="text-xs font-medium text-foreground">{alt}</p>
                      <p className="truncate text-xs text-muted-foreground">{resolvedUrl}</p>
                    </div>
                  );
                }
                case 'divider':
                  return <hr key={pvKey} className="border-t border-border" />;
                case 'columns': {
                  const gridClass =
                    viewport === 'mobile'
                      ? 'grid-cols-1'
                      : block.columns.length === 3
                        ? 'grid-cols-3'
                        : 'grid-cols-2';
                  return (
                    <div key={pvKey} className={`grid gap-3 rounded-md border border-border bg-muted/30 p-3 ${gridClass}`}>
                      {block.columns.map((col) => (
                        <div key={getStableId(col)} className="space-y-1">
                          {col.heading && (
                            <p className="text-xs font-semibold text-foreground">{resolvePreviewCopy(col.heading, locale, effectivePack)}</p>
                          )}
                          <p className="whitespace-pre-line break-words text-xs leading-relaxed text-muted-foreground">
                            {resolvePreviewCopy(col.text, locale, effectivePack)}
                          </p>
                        </div>
                      ))}
                    </div>
                  );
                }
                case 'promo': {
                  const badge = block.badge ? resolvePreviewCopy(block.badge, locale, effectivePack) : '';
                  const title = resolvePreviewCopy(block.title, locale, effectivePack);
                  const body = resolvePreviewCopy(block.body, locale, effectivePack);
                  const btnLabel = block.buttonLabel ? resolvePreviewCopy(block.buttonLabel, locale, effectivePack) : '';
                  return (
                    <div key={pvKey} className="space-y-2 rounded-lg border border-border bg-muted/40 p-4">
                      {badge && <Badge variant="secondary">{badge}</Badge>}
                      <p className="text-base font-semibold text-foreground">{title}</p>
                      <p className="whitespace-pre-line break-words text-sm leading-relaxed text-muted-foreground">{body}</p>
                      {btnLabel && block.buttonUrl && (
                        <div className="pt-1">
                          <span className="inline-flex min-h-10 items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
                            {btnLabel}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                }
                case 'footer':
                  return (
                    <p key={pvKey} className="border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
                      {resolvePreviewCopy(block.text, locale, effectivePack)}
                    </p>
                  );
              }
            })
          )}

          {kind === 'campaign' && (
            <div className="space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
              <p>
                {SAMPLE_PREVIEW_VALUES[locale].org_name} ·{' '}
                {effectivePack === 'global'
                  ? locale === 'vi'
                    ? 'Quốc tế'
                    : 'International'
                  : locale === 'vi'
                    ? 'Việt Nam'
                    : 'Vietnam'}
              </p>
              <p>{t('previewFooterReason')}</p>
              <p className="text-primary underline">Hủy đăng ký / Unsubscribe · Tùy chọn nhận thư / Email preferences</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export type EmailHeaderMergeTracker = (
  target: 'subject' | 'preheader',
  el: HTMLInputElement | HTMLTextAreaElement,
) => void;

export interface EmailBlockComposerProps {
  kind: EmailTemplateKind;
  locale: EmailTemplateLocale;
  localizationPack?: LocalizationPack | undefined;
  subject: string;
  previewSubject?: string | undefined;
  preheader: string;
  blocks: EmailBlock[];
  allowedFields: readonly string[];
  aiDrafted?: boolean | undefined;
  idPrefix?: string | undefined;
  hideHeaderFields?: boolean | undefined;
  mergeTrackerRef?: { current: EmailHeaderMergeTracker | null } | undefined;
  onSubjectChange: (next: string) => void;
  onPreheaderChange: (next: string) => void;
  onBlocksChange: (next: EmailBlock[]) => void;
  sandboxedPreviewUrl?: string | null | undefined;
  sandboxedPreviewLoading?: boolean | undefined;
  sandboxedPreviewError?: string | null | undefined;
  hasUnsavedChanges?: boolean | undefined;
  onRefreshSandboxedPreview?: (() => void) | undefined;
}

export function EmailBlockComposer({
  kind,
  locale,
  localizationPack,
  subject,
  previewSubject,
  preheader,
  blocks,
  allowedFields,
  aiDrafted = false,
  idPrefix: composerIdPrefix = 'email-tpl',
  hideHeaderFields = false,
  mergeTrackerRef,
  onSubjectChange,
  onPreheaderChange,
  onBlocksChange,
  sandboxedPreviewUrl = null,
  sandboxedPreviewLoading = false,
  sandboxedPreviewError = null,
  hasUnsavedChanges = false,
  onRefreshSandboxedPreview,
}: EmailBlockComposerProps) {
  const t = useTranslations('email.templates');
  const [viewport, setViewport] = useState<PreviewViewport>('desktop');
  const [selectedPreviewMode, setSelectedPreviewMode] = useState<PreviewMode | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [reorderStatus, setReorderStatus] = useState('');

  const activeTargetRef = useRef<MergeFieldTarget>({ kind: 'subject' });
  const activeSelectionRef = useRef<{ start: number | null; end: number | null }>({ start: null, end: null });
  const dragHandleRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const resetMergeTarget = () => {
    activeTargetRef.current = { kind: 'subject' };
    activeSelectionRef.current = { start: null, end: null };
  };

  const focusDragHandle = (targetIndex: number) => {
    const focusNow = () => dragHandleRefs.current[targetIndex]?.focus();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusNow);
    } else {
      queueMicrotask(focusNow);
    }
  };

  const availableBlockTypes: readonly EmailBlockType[] =
    kind === 'campaign'
      ? ['heading', 'text', 'button', 'image', 'divider', 'columns', 'promo', 'footer']
      : ['heading', 'text', 'button', 'image', 'divider', 'columns', 'footer'];

  const trustedSandboxedUrl =
    sandboxedPreviewUrl && isTrustedEmailPreviewUrl(sandboxedPreviewUrl) ? sandboxedPreviewUrl : null;

  const canShowSandboxed = Boolean(onRefreshSandboxedPreview || trustedSandboxedUrl);
  const defaultPreviewMode: PreviewMode =
    !hasUnsavedChanges && (trustedSandboxedUrl !== null || sandboxedPreviewLoading || sandboxedPreviewError !== null)
      ? 'sandboxed'
      : 'live';
  const effectivePreviewMode: PreviewMode =
    hasUnsavedChanges || !canShowSandboxed ? 'live' : (selectedPreviewMode ?? defaultPreviewMode);

  const trackFocus = (target: MergeFieldTarget, el: HTMLInputElement | HTMLTextAreaElement) => {
    activeTargetRef.current = target;
    activeSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd };
  };

  if (mergeTrackerRef) {
    mergeTrackerRef.current = (fieldKind, el) => {
      trackFocus({ kind: fieldKind }, el);
    };
  }

  const handleInsertMergeField = (field: string) => {
    const target = activeTargetRef.current;
    const { start, end } = activeSelectionRef.current;

    if (target.kind === 'subject') {
      onSubjectChange(insertMergeToken(subject, field, start, end));
      activeSelectionRef.current = { start: null, end: null };
      return;
    }
    if (target.kind === 'preheader') {
      onPreheaderChange(insertMergeToken(preheader, field, start, end));
      activeSelectionRef.current = { start: null, end: null };
      return;
    }

    const block = blocks[target.index];
    if (!block) {
      onSubjectChange(insertMergeToken(subject, field));
      return;
    }

    let updated: EmailBlock | null = null;
    if ((block.type === 'heading' || block.type === 'text' || block.type === 'footer') && target.field === 'text') {
      updated = { ...block, text: insertMergeToken(block.text, field, start, end) };
    } else if (block.type === 'button' && target.field === 'label') {
      updated = { ...block, label: insertMergeToken(block.label, field, start, end) };
    } else if (block.type === 'promo' && target.field === 'title') {
      updated = { ...block, title: insertMergeToken(block.title, field, start, end) };
    } else if (block.type === 'promo' && target.field === 'body') {
      updated = { ...block, body: insertMergeToken(block.body, field, start, end) };
    } else if (block.type === 'columns' && target.colIndex !== undefined) {
      const col = block.columns[target.colIndex];
      if (col) {
        updated = {
          ...block,
          columns: block.columns.map((c, idx) => {
            if (idx !== target.colIndex) return c;
            const nextCol =
              target.field === 'colHeading'
                ? { ...c, heading: insertMergeToken(c.heading ?? '', field, start, end) }
                : { ...c, text: insertMergeToken(c.text, field, start, end) };
            preserveStableId(c, nextCol);
            return nextCol;
          }),
        };
      }
    }

    if (updated) {
      preserveStableId(block, updated);
      onBlocksChange(blocks.map((b, idx) => (idx === target.index ? updated : b)));
      activeSelectionRef.current = { start: null, end: null };
      return;
    }

    onSubjectChange(insertMergeToken(subject, field));
  };

  const handleDragStart = (index: number, e: DragEvent<HTMLButtonElement>) => {
    setDragIndex(index);
    setDropIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  };

  const handleDragOver = (index: number, e: DragEvent<HTMLDivElement>) => {
    if (dragIndex === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropIndex !== index) setDropIndex(index);
  };

  const handleDrop = (index: number, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (dragIndex !== null && dragIndex !== index) {
      resetMergeTarget();
      onBlocksChange(moveEmailBlock(blocks, dragIndex, index));
      setReorderStatus(t('blockMovedStatus', { index: String(index + 1) }));
    }
    setDragIndex(null);
    setDropIndex(null);
  };

  const handleDragEnd = () => {
    setDragIndex(null);
    setDropIndex(null);
  };

  const handleDragHandleKeyDown = (index: number, e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.altKey && e.key === 'ArrowUp' && index > 0) {
      e.preventDefault();
      resetMergeTarget();
      onBlocksChange(moveEmailBlock(blocks, index, index - 1));
      setReorderStatus(t('blockMovedStatus', { index: String(index) }));
      focusDragHandle(index - 1);
    } else if (e.altKey && e.key === 'ArrowDown' && index < blocks.length - 1) {
      e.preventDefault();
      resetMergeTarget();
      onBlocksChange(moveEmailBlock(blocks, index, index + 1));
      setReorderStatus(t('blockMovedStatus', { index: String(index + 2) }));
      focusDragHandle(index + 1);
    }
  };

  const updateBlock = (index: number, next: EmailBlock) => {
    const prev = blocks[index];
    if (prev) preserveStableId(prev, next);
    onBlocksChange(blocks.map((b, i) => (i === index ? next : b)));
  };

  return (
    <div
      className="grid gap-6 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]"
      data-testid="email-block-composer"
    >
      <div className="min-w-0 space-y-4">
        <p role="status" className="sr-only">
          {reorderStatus}
        </p>
        {!hideHeaderFields && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('subjectLabel')} id={`${composerIdPrefix}-subject`}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11"
                  value={subject}
                  onFocus={(e) => trackFocus({ kind: 'subject' }, e.currentTarget)}
                  onSelect={(e) => trackFocus({ kind: 'subject' }, e.currentTarget)}
                  onChange={(e) => {
                    trackFocus({ kind: 'subject' }, e.currentTarget);
                    onSubjectChange(e.target.value);
                  }}
                />
              )}
            </Field>
            <Field label={t('preheaderLabel')} id={`${composerIdPrefix}-preheader`}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11"
                  value={preheader}
                  onFocus={(e) => trackFocus({ kind: 'preheader' }, e.currentTarget)}
                  onSelect={(e) => trackFocus({ kind: 'preheader' }, e.currentTarget)}
                  onChange={(e) => {
                    trackFocus({ kind: 'preheader' }, e.currentTarget);
                    onPreheaderChange(e.target.value);
                  }}
                />
              )}
            </Field>
          </div>
        )}

        <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3" data-testid="email-merge-field-chips">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium text-foreground">{t('mergeFieldsTitle')}</span>
            <InfoPopover label={t('mergeFieldsInfoLabel')} title={t('mergeFieldsTitle')}>
              {t('mergeFieldsHint')}
            </InfoPopover>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {allowedFields.map((field) => (
              <Button
                key={field}
                type="button"
                variant="outline"
                size="sm"
                className={`${TOUCH_BUTTON} font-mono text-xs`}
                data-testid={`merge-chip-${field}`}
                onClick={() => handleInsertMergeField(field)}
              >
                {`{{${field}}}`}
              </Button>
            ))}
          </div>
        </div>

        <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="email-block-toolbar">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium text-foreground">{t('blockToolbarTitle')}</span>
            <InfoPopover label={t('blockToolbarInfoLabel')} title={t('blockToolbarTitle')}>
              {t('dragHint')}
            </InfoPopover>
          </div>
          <div className="flex flex-wrap gap-1.5" role="toolbar" aria-label={t('blockToolbarTitle')}>
            {availableBlockTypes.map((blockType) => (
              <Button
                key={blockType}
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH_BUTTON}
                disabled={blocks.length >= MAX_COMPOSER_BLOCKS}
                data-testid={`add-block-${blockType}`}
                onClick={() => {
                  if (blocks.length >= MAX_COMPOSER_BLOCKS) return;
                  onBlocksChange([...blocks, makeDefaultEmailBlock(blockType, locale, { localizationPack })]);
                }}
              >
                {`+ ${t(`blockTypes.${blockType}`)}`}
              </Button>
            ))}
          </div>
        </div>

        <div className="space-y-3" data-testid="email-block-list">
          {blocks.map((block, index) => {
            const blockId = getStableId(block);
            const idPrefix = `${composerIdPrefix}-block-${blockId}`;
            const isDropTarget = dropIndex === index && dragIndex !== null && dragIndex !== index;
            return (
              <div
                key={blockId}
                className={`space-y-3 rounded-lg border p-3.5 transition-colors has-[button[data-drag-handle]:focus-visible]:ring-2 has-[button[data-drag-handle]:focus-visible]:ring-ring/50 ${
                  isDropTarget ? 'border-primary bg-primary/5' : 'border-border bg-card'
                }`}
                data-testid={`email-block-editor-${index}`}
                onDragOver={(e) => handleDragOver(index, e)}
                onDrop={(e) => handleDrop(index, e)}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Button
                      ref={(el) => {
                        dragHandleRefs.current[index] = el;
                      }}
                      type="button"
                      variant="ghost"
                      size="sm"
                      draggable
                      data-drag-handle=""
                      className={`${TOUCH_BUTTON} cursor-grab touch-none select-none px-2 text-muted-foreground active:cursor-grabbing`}
                      aria-label={t('dragHandleLabel', { index: String(index + 1) })}
                      data-testid={`drag-handle-${index}`}
                      onDragStart={(e) => handleDragStart(index, e)}
                      onDragEnd={handleDragEnd}
                      onKeyDown={(e) => handleDragHandleKeyDown(index, e)}
                    >
                      <ProjectIcon name="grip" />
                    </Button>
                    <Badge variant="outline">{t(`blockTypes.${block.type}`)}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      aria-label={`${t('moveUp')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
                      disabled={index === 0}
                      onClick={() => {
                        resetMergeTarget();
                        onBlocksChange(moveEmailBlock(blocks, index, index - 1));
                        setReorderStatus(t('blockMovedStatus', { index: String(index) }));
                      }}
                    >
                      {t('moveUp')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      aria-label={`${t('moveDown')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
                      disabled={index === blocks.length - 1}
                      onClick={() => {
                        resetMergeTarget();
                        onBlocksChange(moveEmailBlock(blocks, index, index + 1));
                        setReorderStatus(t('blockMovedStatus', { index: String(index + 2) }));
                      }}
                    >
                      {t('moveDown')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      aria-label={`${t('duplicateBlock')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
                      disabled={blocks.length >= MAX_COMPOSER_BLOCKS}
                      onClick={() => {
                        resetMergeTarget();
                        onBlocksChange(duplicateEmailBlock(blocks, index));
                      }}
                    >
                      {t('duplicateBlock')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      aria-label={`${t('removeBlock')} ${t(`blockTypes.${block.type}`)} ${index + 1}`}
                      disabled={blocks.length <= 1}
                      onClick={() => {
                        resetMergeTarget();
                        onBlocksChange(removeEmailBlock(blocks, index));
                      }}
                    >
                      {t('removeBlock')}
                    </Button>
                  </div>
                </div>

                {block.type === 'heading' && (
                  <div className="grid gap-3 sm:grid-cols-[120px_1fr]">
                    <Field label={t('blockHeadingLevel')} id={`${idPrefix}-level`}>
                      {(control) => (
                        <NativeSelect
                          {...control}
                          className="min-h-11"
                          value={String(block.level)}
                          onChange={(e) => updateBlock(index, { ...block, level: Number(e.target.value) as 1 | 2 | 3 })}
                        >
                          <NativeSelectOption value="1">H1</NativeSelectOption>
                          <NativeSelectOption value="2">H2</NativeSelectOption>
                          <NativeSelectOption value="3">H3</NativeSelectOption>
                        </NativeSelect>
                      )}
                    </Field>
                    <Field label={t('blockTextLabel')} id={`${idPrefix}-text`}>
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          value={block.text}
                          onFocus={(e) => trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget)}
                          onSelect={(e) => trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget)}
                          onChange={(e) => {
                            trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget);
                            updateBlock(index, { ...block, text: e.target.value });
                          }}
                        />
                      )}
                    </Field>
                  </div>
                )}

                {block.type === 'text' && (
                  <div className="space-y-2">
                    <Field label={t('blockTextLabel')} id={`${idPrefix}-text`}>
                      {(control) => (
                        <Textarea
                          {...control}
                          rows={3}
                          value={block.text}
                          onFocus={(e) => trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget)}
                          onSelect={(e) => trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget)}
                          onChange={(e) => {
                            trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget);
                            updateBlock(index, { ...block, text: e.target.value });
                          }}
                        />
                      )}
                    </Field>
                    <div className="flex flex-wrap items-center gap-4">
                      <Field label={t('blockToneLabel')} id={`${idPrefix}-tone`}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11"
                            value={block.tone ?? 'normal'}
                            onChange={(e) => updateBlock(index, { ...block, tone: e.target.value as 'normal' | 'muted' })}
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
                            onCheckedChange={(checked) => updateBlock(index, { ...block, promotional: checked === true })}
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
                        <Input
                          {...control}
                          className="min-h-11"
                          value={block.label}
                          onFocus={(e) => trackFocus({ kind: 'block', index, field: 'label' }, e.currentTarget)}
                          onSelect={(e) => trackFocus({ kind: 'block', index, field: 'label' }, e.currentTarget)}
                          onChange={(e) => {
                            trackFocus({ kind: 'block', index, field: 'label' }, e.currentTarget);
                            updateBlock(index, { ...block, label: e.target.value });
                          }}
                        />
                      )}
                    </Field>
                    <Field label={t('blockButtonUrl')} id={`${idPrefix}-url`}>
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          value={block.url}
                          onChange={(e) => updateBlock(index, { ...block, url: e.target.value })}
                        />
                      )}
                    </Field>
                  </div>
                )}

                {block.type === 'image' && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field label={t('blockImageUrl')} id={`${idPrefix}-url`}>
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          value={block.url}
                          onChange={(e) => updateBlock(index, { ...block, url: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label={t('blockImageAlt')} id={`${idPrefix}-alt`}>
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          value={block.alt}
                          onChange={(e) => updateBlock(index, { ...block, alt: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field label={t('blockImageWidth')} id={`${idPrefix}-width`}>
                      {(control) => (
                        <ImageWidthInput
                          {...control}
                          value={block.width}
                          onChange={(width) => updateBlock(index, { ...block, width })}
                        />
                      )}
                    </Field>
                  </div>
                )}

                {block.type === 'divider' && <p className="text-xs text-muted-foreground">{t('dividerHint')}</p>}

                {block.type === 'promo' && (
                  <div className="space-y-2">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('blockPromoBadge')} id={`${idPrefix}-badge`}>
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={block.badge ?? ''}
                            onChange={(e) => updateBlock(index, { ...block, badge: e.target.value || undefined })}
                          />
                        )}
                      </Field>
                      <Field label={t('blockPromoTitle')} id={`${idPrefix}-title`}>
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={block.title}
                            onFocus={(e) => trackFocus({ kind: 'block', index, field: 'title' }, e.currentTarget)}
                            onSelect={(e) => trackFocus({ kind: 'block', index, field: 'title' }, e.currentTarget)}
                            onChange={(e) => {
                              trackFocus({ kind: 'block', index, field: 'title' }, e.currentTarget);
                              updateBlock(index, { ...block, title: e.target.value });
                            }}
                          />
                        )}
                      </Field>
                    </div>
                    <Field label={t('blockPromoBody')} id={`${idPrefix}-body`}>
                      {(control) => (
                        <Textarea
                          {...control}
                          rows={2}
                          value={block.body}
                          onFocus={(e) => trackFocus({ kind: 'block', index, field: 'body' }, e.currentTarget)}
                          onSelect={(e) => trackFocus({ kind: 'block', index, field: 'body' }, e.currentTarget)}
                          onChange={(e) => {
                            trackFocus({ kind: 'block', index, field: 'body' }, e.currentTarget);
                            updateBlock(index, { ...block, body: e.target.value });
                          }}
                        />
                      )}
                    </Field>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('blockButtonLabel')} id={`${idPrefix}-btn-label`}>
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={block.buttonLabel ?? ''}
                            onChange={(e) => updateBlock(index, { ...block, buttonLabel: e.target.value || undefined })}
                          />
                        )}
                      </Field>
                      <Field label={t('blockButtonUrl')} id={`${idPrefix}-btn-url`}>
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={block.buttonUrl ?? ''}
                            onChange={(e) => updateBlock(index, { ...block, buttonUrl: e.target.value || undefined })}
                          />
                        )}
                      </Field>
                    </div>
                  </div>
                )}

                {block.type === 'footer' && (
                  <Field label={t('blockFooterLabel')} id={`${idPrefix}-footer`}>
                    {(control) => (
                      <Input
                        {...control}
                        className="min-h-11"
                        value={block.text}
                        onFocus={(e) => trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget)}
                        onSelect={(e) => trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget)}
                        onChange={(e) => {
                          trackFocus({ kind: 'block', index, field: 'text' }, e.currentTarget);
                          updateBlock(index, { ...block, text: e.target.value });
                        }}
                      />
                    )}
                  </Field>
                )}

                {block.type === 'columns' && (
                  <div className="space-y-2">
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={TOUCH_BUTTON}
                        onClick={() => {
                          if (block.columns.length < 3) {
                            updateBlock(index, {
                              ...block,
                              columns: [
                                ...block.columns,
                                { heading: locale === 'en' ? 'Column 3' : 'Cột 3', text: locale === 'en' ? 'Detail 3.' : 'Nội dung 3.' },
                              ],
                            });
                          } else {
                            updateBlock(index, { ...block, columns: block.columns.slice(0, 2) });
                          }
                        }}
                      >
                        {block.columns.length < 3 ? t('addColumn') : t('removeColumn')}
                      </Button>
                    </div>
                    <div className={`grid gap-3 ${block.columns.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
                      {block.columns.map((col, colIdx) => (
                        <div key={getStableId(col)} className="space-y-2 rounded border border-border p-2">
                          <Field label={t('blockColumnHeading', { index: String(colIdx + 1) })} id={`${idPrefix}-col-${colIdx}-heading`}>
                            {(control) => (
                              <Input
                                {...control}
                                className="min-h-11"
                                value={col.heading ?? ''}
                                onFocus={(e) => trackFocus({ kind: 'block', index, field: 'colHeading', colIndex: colIdx }, e.currentTarget)}
                                onSelect={(e) => trackFocus({ kind: 'block', index, field: 'colHeading', colIndex: colIdx }, e.currentTarget)}
                                onChange={(e) => {
                                  trackFocus({ kind: 'block', index, field: 'colHeading', colIndex: colIdx }, e.currentTarget);
                                  updateBlock(index, {
                                    ...block,
                                    columns: block.columns.map((c, j) => {
                                      if (j !== colIdx) return c;
                                      const nextCol = { ...c, heading: e.target.value || undefined };
                                      preserveStableId(c, nextCol);
                                      return nextCol;
                                    }),
                                  });
                                }}
                              />
                            )}
                          </Field>
                          <Field label={t('blockTextLabel')} id={`${idPrefix}-col-${colIdx}-text`}>
                            {(control) => (
                              <Textarea
                                {...control}
                                rows={2}
                                value={col.text}
                                onFocus={(e) => trackFocus({ kind: 'block', index, field: 'colText', colIndex: colIdx }, e.currentTarget)}
                                onSelect={(e) => trackFocus({ kind: 'block', index, field: 'colText', colIndex: colIdx }, e.currentTarget)}
                                onChange={(e) => {
                                  trackFocus({ kind: 'block', index, field: 'colText', colIndex: colIdx }, e.currentTarget);
                                  updateBlock(index, {
                                    ...block,
                                    columns: block.columns.map((c, j) => {
                                      if (j !== colIdx) return c;
                                      const nextCol = { ...c, text: e.target.value };
                                      preserveStableId(c, nextCol);
                                      return nextCol;
                                    }),
                                  });
                                }}
                              />
                            )}
                          </Field>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <aside className="min-w-0 space-y-3 lg:sticky lg:top-0 lg:self-start" aria-label={t('previewPaneTitle')} data-testid="email-composer-preview-pane">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium text-foreground">{t('previewPaneTitle')}</span>
            {hasUnsavedChanges && canShowSandboxed && (
              <InfoPopover label={t('previewModeLive')} title={t('previewPaneTitle')}>
                {t('previewUnsavedNote')}
              </InfoPopover>
            )}
          </div>
          <SegmentedControl
            size="sm"
            value={viewport}
            onValueChange={setViewport}
            aria-label={t('previewPaneTitle')}
          >
            <SegmentedControlItem value="desktop" data-testid="preview-viewport-desktop">
              {t('previewDesktop')}
            </SegmentedControlItem>
            <SegmentedControlItem value="mobile" data-testid="preview-viewport-mobile">
              {t('previewMobile')}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        {canShowSandboxed && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl
              size="sm"
              value={effectivePreviewMode}
              onValueChange={(nextMode) => {
                setSelectedPreviewMode(nextMode);
                if (nextMode === 'sandboxed' && !trustedSandboxedUrl && onRefreshSandboxedPreview) {
                  onRefreshSandboxedPreview();
                }
              }}
              aria-label={t('previewModeSandboxed')}
            >
              <SegmentedControlItem value="live" data-testid="preview-mode-live">
                {t('previewModeLive')}
              </SegmentedControlItem>
              <SegmentedControlItem value="sandboxed" disabled={hasUnsavedChanges} data-testid="preview-mode-sandboxed">
                {t('previewModeSandboxed')}
              </SegmentedControlItem>
            </SegmentedControl>
            {onRefreshSandboxedPreview && !hasUnsavedChanges && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOUCH_BUTTON}
                disabled={sandboxedPreviewLoading}
                onClick={() => {
                  setSelectedPreviewMode('sandboxed');
                  onRefreshSandboxedPreview();
                }}
              >
                {t('previewRefresh')}
              </Button>
            )}
          </div>
        )}

        {effectivePreviewMode === 'sandboxed' ? (
          <div
            className="rounded-lg border border-border bg-muted/40 p-3"
            data-testid="email-sandboxed-preview-pane"
            data-viewport={viewport}
          >
            {sandboxedPreviewLoading && <p className="text-sm text-muted-foreground">{t('previewLoading')}</p>}
            {sandboxedPreviewError && <ErrorText>{sandboxedPreviewError}</ErrorText>}
            {trustedSandboxedUrl && (
              <div className={`mx-auto w-full ${viewport === 'mobile' ? 'max-w-[375px]' : 'max-w-[600px]'}`}>
                <iframe
                  aria-label={t('previewFrameTitle')}
                  sandbox=""
                  src={trustedSandboxedUrl}
                  referrerPolicy="no-referrer"
                  className="h-[520px] w-full rounded-md border border-border bg-background"
                />
              </div>
            )}
          </div>
        ) : (
          <EmailSafeBlockPreview
            kind={kind}
            locale={locale}
            localizationPack={localizationPack}
            subject={previewSubject ?? subject}
            preheader={preheader}
            blocks={blocks}
            viewport={viewport}
            aiDrafted={aiDrafted}
          />
        )}
      </aside>
    </div>
  );
}
