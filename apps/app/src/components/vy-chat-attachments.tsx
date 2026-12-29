// SPDX-License-Identifier: AGPL-3.0-only
// Shared accessible attachment chips, message attachment pills, and composer drop/paste/paperclip UX
// for both the full-page Vy workspace and the floating Vy drawer (#13114, docs/plan/vy-chat-attachments.md).
import { Link } from '@tanstack/react-router';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Spinner } from '@ludy/ui/components/spinner';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../i18n/locale.ts';
import { extractClipboardFiles } from '../lib/attachments.ts';
import {
  VY_ATTACHMENT_ACCEPT,
  VY_ATTACHMENT_MAX_PER_TURN,
  attachmentKindForFile,
  filterAvailableWorkflows,
  isSafePreviewImageMime,
  type CoworkerAttachmentExtractionStatus,
  type CoworkerAttachmentWorkflowTarget,
  type MessageAttachmentPill,
} from '../lib/coworker-chat-attachments.ts';
import { formatFileSize } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

export const WORKSPACE_COMPOSER_MAX_HEIGHT_PX = 160;

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export type PendingAttachmentUiStatus = 'uploading' | CoworkerAttachmentExtractionStatus;

export interface PendingVyAttachment {
  readonly localId: string;
  readonly serverId: string | null;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly status: PendingAttachmentUiStatus;
  readonly previewUrl: string | null;
  readonly suggestedWorkflows: readonly CoworkerAttachmentWorkflowTarget[];
  readonly errorText: string | null;
}

export interface VyAttachmentBridgeState {
  readonly pending: readonly PendingVyAttachment[];
  readonly errorText: string | null;
  readonly liveAnnouncement: string;
  readonly dispatchedTargets: Readonly<Record<string, CoworkerAttachmentWorkflowTarget>>;
  readonly dispatchingKey: string | null;
  readonly installedModules: readonly string[];
}

export const EMPTY_VY_ATTACHMENT_BRIDGE_STATE: VyAttachmentBridgeState = {
  pending: [],
  errorText: null,
  liveAnnouncement: '',
  dispatchedTargets: {},
  dispatchingKey: null,
  installedModules: [],
};

const WORKFLOW_DESTINATION_ROUTE: Readonly<Record<CoworkerAttachmentWorkflowTarget, '/$slug/documents' | '/$slug/sign/envelopes' | '/$slug/companies' | '/$slug/hr/recruiting'>> = {
  finance_inbox: '/$slug/documents',
  esign_draft: '/$slug/sign/envelopes',
  crm_dossier: '/$slug/companies',
  hr_cv: '/$slug/hr/recruiting',
};

function AttachmentKindIcon({ filename, contentType }: { filename: string; contentType: string }) {
  const kind = attachmentKindForFile(filename, contentType);
  switch (kind) {
    case 'pdf':
      return <NavIcon name="documents" className="size-4 text-primary" />;
    case 'xml':
      return <NavIcon name="vat" className="size-4 text-primary" />;
    case 'word':
      return <ProjectIcon name="file" className="size-4 text-primary" />;
    case 'sheet':
      return <ProjectIcon name="table" className="size-4 text-primary" />;
    case 'image':
      return <NavIcon name="appAi" className="size-4 text-primary" />;
    case 'file':
      return <ProjectIcon name="paperclip" className="size-4 text-muted-foreground" />;
  }
}

function hasFileDragData(event: DragEvent<HTMLElement>): boolean {
  const dt = event.dataTransfer;
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  return false;
}

function WorkflowRouteMenu({
  attachmentId,
  filename,
  slug,
  suggestedWorkflows,
  installedModules,
  dispatchedTarget,
  dispatchingKey,
  onDispatch,
  onNavigate,
  compact = false,
}: {
  attachmentId: string;
  filename: string;
  slug: string;
  suggestedWorkflows: readonly CoworkerAttachmentWorkflowTarget[];
  installedModules: readonly string[];
  dispatchedTarget?: CoworkerAttachmentWorkflowTarget | undefined;
  dispatchingKey: string | null;
  onDispatch: (attachmentId: string, target: CoworkerAttachmentWorkflowTarget) => void;
  onNavigate?: (() => void) | undefined;
  compact?: boolean | undefined;
}) {
  const t = useTranslations('coworkerChat.attachments');
  const [open, setOpen] = useState(false);
  const available = filterAvailableWorkflows(suggestedWorkflows, installedModules);
  if (available.length === 0) return null;

  const isBusy = dispatchingKey !== null && dispatchingKey.startsWith(`${attachmentId}:`);

  if (dispatchedTarget) {
    return (
      <div
        className="flex flex-wrap items-center gap-1.5 text-xs"
        data-testid={`coworker-attachment-dispatched-${attachmentId}`}
      >
        <Badge variant="secondary" className="gap-1">
          <ProjectIcon name="check" className="size-3" />
          <span>{t('workflowDispatched', { target: t(`workflowTargets.${dispatchedTarget}`) })}</span>
        </Badge>
        <Link
          to={WORKFLOW_DESTINATION_ROUTE[dispatchedTarget]}
          params={{ slug }}
          onClick={onNavigate}
          data-testid={`coworker-attachment-dispatched-link-${attachmentId}`}
          className={cn(
            'inline-flex items-center font-medium text-link underline underline-offset-4 hover:opacity-80',
            PHONE_TARGET,
          )}
        >
          {t('workflowOpenTarget')}
        </Link>
      </div>
    );
  }

  return (
    <div
      className="relative"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <Button
        type="button"
        variant="ghost"
        size="xs"
        loading={isBusy}
        aria-expanded={open}
        aria-label={t('workflowTriggerAria', { name: filename })}
        onClick={() => setOpen((prev) => !prev)}
        data-testid={`coworker-attachment-workflow-toggle-${attachmentId}`}
        className={cn('min-h-11 gap-1 px-2 text-xs', compact && 'text-foreground')}
      >
        <ProjectIcon name="cornerDownRight" className="size-3.5" />
        <span>{t('workflowTrigger')}</span>
      </Button>
      {open && (
        <div
          role="menu"
          aria-label={t('workflowTriggerAria', { name: filename })}
          data-testid={`coworker-attachment-workflow-menu-${attachmentId}`}
          className="mt-1 flex flex-wrap gap-1 rounded-lg border border-border bg-popover p-1.5 text-popover-foreground shadow-sm"
        >
          {available.map((target) => {
            if (target === 'crm_dossier') {
              return (
                <Link
                  key={target}
                  to="/$slug/companies"
                  params={{ slug }}
                  onClick={() => {
                    setOpen(false);
                    onNavigate?.();
                  }}
                  aria-label={`${t(`workflowTargets.${target}`)} (${t('workflowCrmHint')})`}
                  data-testid={`coworker-attachment-dispatch-${attachmentId}-${target}`}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <NavIcon name="companies" className="size-3.5" />
                  <span>{t(`workflowTargets.${target}`)}</span>
                </Link>
              );
            }
            const itemBusy = dispatchingKey === `${attachmentId}:${target}`;
            return (
              <button
                key={target}
                type="button"
                role="menuitem"
                disabled={isBusy}
                onClick={() => {
                  setOpen(false);
                  onDispatch(attachmentId, target);
                }}
                data-testid={`coworker-attachment-dispatch-${attachmentId}-${target}`}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
              >
                {itemBusy ? <Spinner className="size-3.5" /> : <ProjectIcon name="cornerDownRight" className="size-3.5" />}
                <span>{t(`workflowTargets.${target}`)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function VyAttachmentChipsStrip({
  attachments,
  selectedName,
  slug,
  installedModules,
  dispatchedTargets,
  dispatchingKey,
  onRemove,
  onDispatch,
  onNavigate,
}: {
  attachments: readonly PendingVyAttachment[];
  selectedName: string;
  slug: string;
  installedModules: readonly string[];
  dispatchedTargets: Readonly<Record<string, CoworkerAttachmentWorkflowTarget>>;
  dispatchingKey: string | null;
  onRemove: (localId: string) => void;
  onDispatch: (attachmentId: string, target: CoworkerAttachmentWorkflowTarget) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('coworkerChat.attachments');
  const locale = useLocale() as Locale;
  if (attachments.length === 0) return null;

  return (
    <ul
      aria-label={t('listLabel')}
      data-testid="coworker-chat-attachments"
      className="flex flex-wrap gap-2"
    >
      {attachments.map((item) => {
        const showThumb = Boolean(item.previewUrl) && isSafePreviewImageMime(item.contentType);
        const canRoute =
          item.serverId !== null &&
          (item.status === 'ready' || item.status === 'image_no_text') &&
          item.suggestedWorkflows.length > 0;
        const dispatchedTarget = item.serverId ? dispatchedTargets[item.serverId] : undefined;

        return (
          <li
            key={item.localId}
            data-testid={`coworker-attachment-chip-${item.localId}`}
            {...(item.serverId ? { 'data-attachment-id': item.serverId } : {})}
            data-attachment-status={item.status}
            className={cn(
              'flex max-w-full flex-col gap-1 rounded-xl border bg-muted/30 px-2.5 py-1.5 text-xs',
              item.status === 'failed' ? 'border-destructive/50 bg-destructive/5' : 'border-border',
            )}
          >
            <div className="flex min-w-0 items-center gap-2">
              {showThumb && item.previewUrl ? (
                <img
                  src={item.previewUrl}
                  alt=""
                  data-testid={`coworker-attachment-thumb-${item.localId}`}
                  className="size-8 shrink-0 rounded-md border border-border object-cover"
                />
              ) : (
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-background/80">
                  <AttachmentKindIcon filename={item.filename} contentType={item.contentType} />
                </span>
              )}

              <div className="min-w-0 flex-1">
                <p className="max-w-44 truncate font-medium text-foreground sm:max-w-56">
                  {item.filename}
                </p>
                <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                  <span>{formatFileSize(item.sizeBytes, locale)}</span>
                  <span aria-hidden="true">·</span>
                  {item.status === 'uploading' && (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Spinner className="size-3" />
                      <span>{t('statusUploading')}</span>
                    </span>
                  )}
                  {item.status === 'pending' && (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Spinner className="size-3" />
                      <span>{t('statusPending')}</span>
                    </span>
                  )}
                  {item.status === 'ready' && (
                    <span className="inline-flex items-center gap-1 text-primary">
                      <ProjectIcon name="check" className="size-3" />
                      <span>{t('statusReady')}</span>
                    </span>
                  )}
                  {item.status === 'image_no_text' && (
                    <span
                      aria-label={t('statusImageNoTextHint', { name: selectedName })}
                      className="inline-flex items-center gap-1 text-muted-foreground"
                    >
                      <NavIcon name="info" className="size-3" />
                      <span>{t('statusImageNoText')}</span>
                    </span>
                  )}
                  {item.status === 'failed' && (
                    <span className="inline-flex items-center gap-1 text-destructive">
                      <ProjectIcon name="alertTriangle" className="size-3" />
                      <span>{item.errorText ?? t('statusFailed')}</span>
                    </span>
                  )}
                </div>
              </div>

              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onRemove(item.localId)}
                aria-label={t('removeFile', { name: item.filename })}
                data-testid={`coworker-attachment-remove-${item.localId}`}
                className="size-11 min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground"
              >
                <ProjectIcon name="remove" className="size-4" />
              </Button>
            </div>

            {canRoute && item.serverId && (
              <WorkflowRouteMenu
                attachmentId={item.serverId}
                filename={item.filename}
                slug={slug}
                suggestedWorkflows={item.suggestedWorkflows}
                installedModules={installedModules}
                dispatchedTarget={dispatchedTarget}
                dispatchingKey={dispatchingKey}
                onDispatch={onDispatch}
                onNavigate={onNavigate}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function VyMessageAttachments({
  attachments,
  slug,
  installedModules,
  dispatchedTargets,
  dispatchingKey,
  onDispatch,
  onNavigate,
}: {
  attachments: readonly MessageAttachmentPill[];
  slug: string;
  installedModules: readonly string[];
  dispatchedTargets: Readonly<Record<string, CoworkerAttachmentWorkflowTarget>>;
  dispatchingKey: string | null;
  onDispatch?: ((attachmentId: string, target: CoworkerAttachmentWorkflowTarget) => void) | undefined;
  onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('coworkerChat.attachments');
  const locale = useLocale() as Locale;
  if (attachments.length === 0) return null;

  return (
    <ul
      aria-label={t('sentListLabel')}
      data-testid="coworker-message-attachments"
      className="mt-2 flex flex-wrap gap-1.5"
    >
      {attachments.map((att) => {
        const workflows = att.suggestedWorkflows ?? [];
        const dispatchedTarget = dispatchedTargets[att.id];
        return (
          <li
            key={att.id}
            data-testid={`coworker-message-attachment-${att.id}`}
            className="flex max-w-full flex-col gap-1 rounded-lg border border-primary-foreground/20 bg-background/95 px-2.5 py-1.5 text-xs text-foreground"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <AttachmentKindIcon filename={att.filename} contentType={att.contentType} />
              <span className="max-w-44 truncate font-medium">
                {att.filename}
              </span>
              {att.sizeBytes > 0 && (
                <span className="shrink-0 text-muted-foreground">
                  {formatFileSize(att.sizeBytes, locale)}
                </span>
              )}
            </div>
            {onDispatch && workflows.length > 0 && (
              <WorkflowRouteMenu
                attachmentId={att.id}
                filename={att.filename}
                slug={slug}
                suggestedWorkflows={workflows}
                installedModules={installedModules}
                dispatchedTarget={dispatchedTarget}
                dispatchingKey={dispatchingKey}
                onDispatch={onDispatch}
                onNavigate={onNavigate}
                compact
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export interface VyChatComposerProps {
  inputId: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onFocus?: (() => void) | undefined;
  onSubmit: (event?: FormEvent<HTMLFormElement>) => void;
  onInterrupt: () => void;
  placeholder: string;
  inputLabel: string;
  selectedName: string;
  slug: string;
  rows?: number | undefined;
  isWorkspace?: boolean | undefined;
  isStreaming: boolean;
  isSubmitting?: boolean | undefined;
  isInterrupting?: boolean | undefined;
  canSend: boolean;
  attachmentsEnabled: boolean;
  attachments: readonly PendingVyAttachment[];
  attachmentErrorText: string | null;
  liveAnnouncement: string;
  installedModules: readonly string[];
  dispatchedTargets: Readonly<Record<string, CoworkerAttachmentWorkflowTarget>>;
  dispatchingKey: string | null;
  onAttachFiles: (files: readonly File[]) => void;
  onRemoveAttachment: (localId: string) => void;
  onDispatchAttachment: (attachmentId: string, target: CoworkerAttachmentWorkflowTarget) => void;
  onNavigate?: (() => void) | undefined;
  formTestId?: string | undefined;
  sendTestId?: string | undefined;
  interruptTestId?: string | undefined;
  sendLabel: string;
  sendingLabel?: string | undefined;
  interruptLabel: string;
  interruptingLabel?: string | undefined;
  useFormWrapper?: boolean | undefined;
}

export function VyChatComposer({
  inputId,
  textareaRef,
  value,
  onChange,
  onKeyDown,
  onFocus,
  onSubmit,
  onInterrupt,
  placeholder,
  inputLabel,
  selectedName,
  slug,
  rows = 2,
  isWorkspace = false,
  isStreaming,
  isSubmitting = false,
  isInterrupting = false,
  canSend,
  attachmentsEnabled,
  attachments,
  attachmentErrorText,
  liveAnnouncement,
  installedModules,
  dispatchedTargets,
  dispatchingKey,
  onAttachFiles,
  onRemoveAttachment,
  onDispatchAttachment,
  onNavigate,
  formTestId = 'coworker-chat-form',
  sendTestId = 'coworker-chat-send',
  interruptTestId = 'coworker-chat-interrupt',
  sendLabel,
  sendingLabel,
  interruptLabel,
  interruptingLabel,
  useFormWrapper = true,
}: VyChatComposerProps) {
  const t = useTranslations('coworkerChat.attachments');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);

  const atLimit = attachments.length >= VY_ATTACHMENT_MAX_PER_TURN;
  const attachButtonDisabled = !attachmentsEnabled || isStreaming || atLimit;

  const syncWorkspaceComposerHeight = useCallback(() => {
    if (!isWorkspace) return;
    const el = textareaRef.current;
    if (!el) return;
    if (value === '') {
      el.style.height = '';
      el.style.overflowY = 'hidden';
      return;
    }
    el.style.height = 'auto';
    const contentHeight = el.scrollHeight;
    if (contentHeight > 0) {
      const clampedHeight = Math.min(contentHeight, WORKSPACE_COMPOSER_MAX_HEIGHT_PX);
      el.style.height = `${clampedHeight}px`;
      el.style.overflowY = contentHeight > WORKSPACE_COMPOSER_MAX_HEIGHT_PX ? 'auto' : 'hidden';
    } else {
      el.style.height = '';
      el.style.overflowY = 'hidden';
    }
  }, [isWorkspace, value, textareaRef]);

  const syncWorkspaceComposerHeightRef = useRef(syncWorkspaceComposerHeight);
  useEffect(() => {
    syncWorkspaceComposerHeightRef.current = syncWorkspaceComposerHeight;
  }, [syncWorkspaceComposerHeight]);

  useIsomorphicLayoutEffect(() => {
    syncWorkspaceComposerHeight();
  }, [syncWorkspaceComposerHeight]);

  useEffect(() => {
    if (!isWorkspace || typeof ResizeObserver === 'undefined') return;
    const el = textareaRef.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      syncWorkspaceComposerHeightRef.current();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isWorkspace, textareaRef]);

  const handleDragEnter = (event: DragEvent<HTMLElement>) => {
    if (!hasFileDragData(event)) return;
    event.preventDefault();
    if (!attachmentsEnabled || isStreaming) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      return;
    }
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasFileDragData(event)) return;
    event.preventDefault();
    if (!attachmentsEnabled || isStreaming) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      if (dragActive) {
        dragDepthRef.current = 0;
        setDragActive(false);
      }
      return;
    }
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!dragActive) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    if (!hasFileDragData(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (!attachmentsEnabled || isStreaming) return;
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      onAttachFiles(dropped);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attachmentsEnabled || isStreaming) return;
    const plainText =
      typeof event.clipboardData?.getData === 'function' ? event.clipboardData.getData('text/plain').trim() : '';
    // Keep native text paste when clipboard carries both text and a rendered image (e.g., spreadsheet cells).
    if (plainText !== '') return;
    const files = extractClipboardFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    onAttachFiles(files);
  };

  const innerContent = (
    <>
      {dragActive && (
        <div
          data-testid="coworker-chat-drop-overlay"
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-0 z-10 flex items-center justify-center border-2 border-dashed border-primary bg-background/90 px-4 text-center text-sm font-medium text-primary',
            isWorkspace ? 'rounded-3xl' : 'rounded-xl',
          )}
        >
          {t('dropOverlay')}
        </div>
      )}

      <div aria-live="polite" className="sr-only" data-testid="coworker-chat-attachment-live">
        {liveAnnouncement}
      </div>

      <VyAttachmentChipsStrip
        attachments={attachments}
        selectedName={selectedName}
        slug={slug}
        installedModules={installedModules}
        dispatchedTargets={dispatchedTargets}
        dispatchingKey={dispatchingKey}
        onRemove={onRemoveAttachment}
        onDispatch={onDispatchAttachment}
        onNavigate={onNavigate}
      />

      {attachmentErrorText && (
        <div data-testid="coworker-chat-attachment-error">
          <ErrorText>{attachmentErrorText}</ErrorText>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={VY_ATTACHMENT_ACCEPT}
        disabled={attachButtonDisabled}
        aria-label={t('attachButton')}
        data-testid="coworker-chat-file-input"
        className="sr-only"
        onChange={(event) => {
          const selected = Array.from(event.target.files ?? []);
          event.currentTarget.value = '';
          if (selected.length > 0) {
            onAttachFiles(selected);
          }
        }}
      />

      {isWorkspace ? (
        <div className="flex items-end gap-1.5" data-testid="coworker-chat-composer-row">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={attachButtonDisabled}
            onClick={() => fileInputRef.current?.click()}
            aria-label={t('attachButton')}
            data-testid="coworker-chat-attach"
            className="size-11 min-h-11 min-w-11 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
          >
            <ProjectIcon name="paperclip" className="size-4" />
          </Button>

          <div className="min-w-0 flex-1">
            <label htmlFor={inputId} className="sr-only">
              {inputLabel}
            </label>
            <Textarea
              ref={textareaRef}
              id={inputId}
              value={value}
              onChange={(event) => onChange(event.target.value)}
              onKeyDown={onKeyDown}
              {...(onFocus ? { onFocus } : {})}
              onPaste={handlePaste}
              placeholder={placeholder}
              disabled={isStreaming}
              rows={rows}
              data-testid="coworker-chat-input"
              className="field-sizing-fixed min-h-11 max-h-[160px] resize-none overflow-y-hidden border-0 bg-transparent px-1.5 py-2.5 leading-5 shadow-none placeholder:truncate focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent"
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5 pb-1 max-md:pb-0">
            {attachments.length > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums" data-testid="coworker-chat-attachment-count">
                {t('countBadge', { count: String(attachments.length), max: String(VY_ATTACHMENT_MAX_PER_TURN) })}
              </span>
            )}
            {isStreaming ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onInterrupt}
                loading={isInterrupting}
                data-testid={interruptTestId}
                className={cn('rounded-full px-3.5 max-md:min-w-11', PHONE_TARGET)}
              >
                {isInterrupting && interruptingLabel ? interruptingLabel : interruptLabel}
              </Button>
            ) : (
              <Button
                type={useFormWrapper ? 'submit' : 'button'}
                size="sm"
                disabled={!canSend}
                loading={isSubmitting}
                {...(!useFormWrapper ? { onClick: () => onSubmit() } : {})}
                data-testid={sendTestId}
                className={cn('rounded-full px-4 max-md:min-w-11', PHONE_TARGET)}
              >
                {isSubmitting && sendingLabel ? sendingLabel : sendLabel}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <label htmlFor={inputId} className="sr-only">
            {inputLabel}
          </label>
          <Textarea
            ref={textareaRef}
            id={inputId}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
            {...(onFocus ? { onFocus } : {})}
            onPaste={handlePaste}
            placeholder={placeholder}
            disabled={isStreaming}
            rows={rows}
            data-testid="coworker-chat-input"
            className="field-sizing-fixed min-h-16 max-h-32 resize-none overflow-y-auto"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={attachButtonDisabled}
                onClick={() => fileInputRef.current?.click()}
                aria-label={t('attachButton')}
                data-testid="coworker-chat-attach"
                className="size-11 min-h-11 min-w-11 shrink-0"
              >
                <ProjectIcon name="paperclip" className="size-4" />
              </Button>
              {attachments.length > 0 && (
                <span className="text-xs text-muted-foreground" data-testid="coworker-chat-attachment-count">
                  {t('countBadge', { count: String(attachments.length), max: String(VY_ATTACHMENT_MAX_PER_TURN) })}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isStreaming ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onInterrupt}
                  loading={isInterrupting}
                  data-testid={interruptTestId}
                  className={cn('max-md:min-w-11', PHONE_TARGET)}
                >
                  {isInterrupting && interruptingLabel ? interruptingLabel : interruptLabel}
                </Button>
              ) : (
                <Button
                  type={useFormWrapper ? 'submit' : 'button'}
                  size="sm"
                  disabled={!canSend}
                  loading={isSubmitting}
                  {...(!useFormWrapper ? { onClick: () => onSubmit() } : {})}
                  data-testid={sendTestId}
                  className={cn('max-md:min-w-11', PHONE_TARGET)}
                >
                  {isSubmitting && sendingLabel ? sendingLabel : sendLabel}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );

  const containerClass = cn(
    'relative',
    isWorkspace
      ? 'shrink-0 space-y-1.5 rounded-3xl border border-border/90 bg-card px-2.5 py-1.5 shadow-sm transition-[border-color,box-shadow] motion-reduce:transition-none focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30'
      : 'space-y-2',
  );

  if (useFormWrapper) {
    return (
      <form
        onSubmit={onSubmit}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={containerClass}
        data-testid={formTestId}
      >
        {innerContent}
      </form>
    );
  }

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={containerClass}
      data-testid={formTestId}
    >
      {innerContent}
    </div>
  );
}
