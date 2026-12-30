// SPDX-License-Identifier: AGPL-3.0-only
// Global Top Bar Vy quick drawer (#4926, #7940): renders a non-modal docked right rail on desktop (>= 1024px)
// so main content reflows side-by-side without a dimmed backdrop, and falls back to a slide-over Sheet on
// mobile/tablet (< 1024px). Grounded in `vy.use` and AI meter state, with deterministic shortcuts when AI is off.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { type AiMeter as AiMeterData, type TodayItem } from '@ludy/kernel-contract';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { appOfPath } from '../lib/apps.ts';
import type { Role } from '../lib/members.ts';
import { matchHomeVyTargets } from '../lib/home-vy.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { resolveVyDrawerStatus } from '../lib/vy.ts';
import type { VyBackgroundRunStatus } from '../lib/vy-floating-dock.ts';
import { CoworkerChatPanel } from './coworker-chat-drawer.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';

import { queueRows } from '../lib/today.ts';
import { todayItemPath } from './today-list.tsx';
import { todayCoworkerKey, sortTodayItems, todayCurrency } from '@ludy/kernel-contract';
import { useFormat } from '../i18n/provider.tsx';
import { Badge } from '@ludy/ui/components/badge';
import { Skeleton } from '@ludy/ui/components/skeleton';
import {
  EMPTY_VY_ATTACHMENT_BRIDGE_STATE,
  VyChatComposer,
  type VyAttachmentBridgeState,
} from './vy-chat-attachments.tsx';


const FINANCE_QUICK_PROMPT_KEYS = ['apAr', 'cashflow30d', 'monthClose', 'marginRisk'] as const;

const DESKTOP_LG_QUERY = '(min-width: 1024px)';


export function isDesktopLgViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DESKTOP_LG_QUERY).matches
    : false;
}

// SSR-safe desktop breakpoint hook (>= 1024px) so only one VyDrawer mode mounts at a time (#7940).
export function useIsDesktopLg(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(isDesktopLgViewport);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(DESKTOP_LG_QUERY);
    setIsDesktop(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  return isDesktop;
}


function useTitle() {
  const t = useTranslations('today');
  const items = useTranslations('today.items');
  return (item: TodayItem): string => {
    const params = item.title.params ?? {};
    try {
      const translate = items as any;
      const text = translate(item.title.key, params);
      if (typeof text === 'string') {
        if (!text.includes(item.title.key)) return text;
      }
    } catch {}
    return t(`fallback.${item.kind}`);
  };
}

export function VyDrawerBody({
  orgId,
  slug,
  open,
  onClose,
  gmName,
  canUseVy,
  permissionsLoaded,
  aiMeter,
  todayItems,
  todayLoading,
  todayError,
  role,
  modules,
  prompt = null,
  canApproveFinance = false,
  keepStreamAliveWhenClosed = false,
  onBackgroundStatusChange,
}: {
  orgId?: string | undefined;
  slug: string;
  open: boolean;
  onClose?: (() => void) | undefined;
  gmName: string;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: AiMeterData | undefined;
  todayItems: readonly TodayItem[];
  todayLoading?: boolean;
  todayError?: boolean;
  role: Role | undefined;
  modules: readonly string[];
  prompt?: string | null | undefined;
  canApproveFinance?: boolean | undefined;
  keepStreamAliveWhenClosed?: boolean | undefined;
  onBackgroundStatusChange?: ((status: VyBackgroundRunStatus) => void) | undefined;
}) {
  const t = useTranslations('nav.vyDrawer');
  const tChat = useTranslations('coworkerChat');
  const tv = useTranslations('overview.vy.chips');
  const f = useFormat();
  const title = useTitle();
    
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const chatPanelRef = useRef<import('./coworker-chat-drawer.tsx').CoworkerChatPanelHandle>(null);
  const [chatIsReady, setChatIsReady] = useState(false);
  const [chatPanelLoadState, setChatPanelLoadState] = useState<{ orgId: string | undefined; loading: boolean } | null>(null);
  const [chatIsStreaming, setChatIsStreaming] = useState(false);
  const handleChatLoadingChange = useCallback(
    (loading: boolean) => {
      if (open) setChatPanelLoadState({ orgId, loading });
    },
    [orgId, open],
  );
  const [attachmentsState, setAttachmentsState] = useState<VyAttachmentBridgeState>(EMPTY_VY_ATTACHMENT_BRIDGE_STATE);
  const [activeTab, setActiveTab] = useState<'feed' | 'tasks'>('feed');
  const [taskFilter, setTaskFilter] = useState<'all' | 'proposal' | 'suggested' | 'scheduled'>('all');
  const { pathname } = useLocation();
  const isFinanceScreen = modules.includes('finance') && (appOfPath(pathname) === 'finance' || pathname.includes('finance'));
  const [selectedQuickPrompt, setSelectedQuickPrompt] = useState<string | null>(null);
  const [draftText, setDraftText] = useState(prompt ?? '');
  const [submittedPrompt, setSubmittedPrompt] = useState<string | null>(null);
  const status = resolveVyDrawerStatus({ canUseVy, permissionsLoaded, meter: aiMeter });
  const effectiveStatus = chatIsReady && status === 'aiOff' ? 'ready' : status;
  const chatPanelLoading = chatPanelLoadState && chatPanelLoadState.orgId === orgId ? chatPanelLoadState.loading : null;
  const isChatLoading =
    Boolean(orgId) &&
    open &&
    (chatPanelLoading === true || (chatPanelLoading === null && status === 'ready' && !chatIsReady));
  const financeStarterPrompts =
    isFinanceScreen && status !== 'noPermission'
      ? FINANCE_QUICK_PROMPT_KEYS.map((key) => ({
          id: key,
          label: tChat(`financePrompts.${key}.label`),
          prompt: tChat(`financePrompts.${key}.prompt`),
        }))
      : undefined;

  useEffect(() => {
    if (!prompt) {
      if (submittedPrompt !== null) setSubmittedPrompt(null);
      return;
    }
    if (prompt !== submittedPrompt) {
      setDraftText(prompt);
      composerRef.current?.focus();
      // Auto-submit the initial prompt as soon as CoworkerChatPanel finishes loading coworkersQuery
      if (effectiveStatus === 'ready' && chatPanelRef.current && chatIsReady && !chatIsStreaming) {
        const accepted = chatPanelRef.current.submitMessage(prompt);
        if (accepted) {
          setSubmittedPrompt(prompt);
          setDraftText('');
        }
      }
    }
  }, [prompt, effectiveStatus, submittedPrompt, chatIsReady, chatIsStreaming]);
  const effectivePrompt = selectedQuickPrompt ?? (draftText.trim() ? draftText : null);
  const matchedTargets = effectivePrompt ? matchHomeVyTargets(effectivePrompt, { modules, role, canApproveFinance }) : [];

  const hasBusyAttachments = attachmentsState.pending.some(
    (item) => item.status === 'uploading' || item.status === 'pending',
  );
  const hasReadyAttachments = attachmentsState.pending.some(
    (item) => item.serverId !== null && (item.status === 'ready' || item.status === 'image_no_text'),
  );
  const canSendDrawer = chatIsReady && !hasBusyAttachments && (draftText.trim() !== '' || hasReadyAttachments);

  const handleDrawerSubmit = () => {
    if (!canSendDrawer || !chatPanelRef.current) return;
    if (chatPanelRef.current.submitMessage(draftText)) {
      setDraftText('');
    }
  };

  const handleComposerKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && !event.shiftKey) {
      event.preventDefault();
      if (!draftText.trim() && !hasReadyAttachments) return;

      if (effectiveStatus === 'ready' && chatPanelRef.current) {
        if (canSendDrawer && !chatIsStreaming) {
          if (chatPanelRef.current.submitMessage(draftText)) {
            setDraftText('');
          }
        }
      } else {
        // Offline deterministic handling is inline in the feed. We keep the draftText so matched targets render.
      }
    }
  };
  
  const sortedItems = sortTodayItems(todayItems);
  const rows = queueRows(sortedItems);

  // Apply warning flags to proposals
  const totalProposalWarns = sortedItems.filter(i => i.annotates === 'proposal' && i.severity === 'warn').reduce((sum, i) => sum + (i.count ?? 1), 0);
  const totalProposalBlocks = sortedItems.filter(i => i.annotates === 'proposal' && i.severity === 'block').reduce((sum, i) => sum + (i.count ?? 1), 0);
  const itemsWithAnnotations = rows.map((item): TodayItem & { _warns?: number; _blocks?: number } => {
    if (item.kind !== 'proposal') return item;
    return { ...item, _warns: totalProposalWarns, _blocks: totalProposalBlocks };
  });

  const filteredTasks = itemsWithAnnotations.filter(item => {
    if (taskFilter === 'proposal') return item.kind === 'proposal';
    if (taskFilter === 'suggested') return item.kind === 'flag' || item.kind === 'message';
    if (taskFilter === 'scheduled') return item.kind === 'deadline';
    return true;
  });

  return (
    <div data-slot="vy-drawer-body" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 border-b border-border/70 px-4 py-1.5">
        <div //@ts-expect-error custom HTML attribute
          focusgroup="tablist nomemory" role="tablist" aria-label="Vy Workspace" className="flex gap-2">
          <Button
            role="tab"
            type="button"
            variant={activeTab === 'feed' ? 'secondary' : 'ghost'}
            size="sm"
            aria-selected={activeTab === 'feed'}
            //@ts-expect-error custom HTML attribute
            focusgroupstart={activeTab === 'feed' ? '' : undefined}
            onClick={() => setActiveTab('feed')}
            className={cn('relative', PHONE_TARGET)}
          >
            {t('feedTab')}
            {activeTab === 'feed' && (
              <span className="absolute inset-x-2 -bottom-[7px] border-b-2 border-primary" />
            )}
          </Button>
          <Button
            role="tab"
            type="button"
            variant={activeTab === 'tasks' ? 'secondary' : 'ghost'}
            size="sm"
            aria-selected={activeTab === 'tasks'}
            //@ts-expect-error custom HTML attribute
            focusgroupstart={activeTab === 'tasks' ? '' : undefined}
            onClick={() => setActiveTab('tasks')}
            className={cn('relative', PHONE_TARGET)}
          >
            {t('tasksTab')}
            {activeTab === 'tasks' && (
              <span className="absolute inset-x-2 -bottom-[7px] border-b-2 border-primary" />
            )}
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          role="tabpanel"
          id="vy-drawer-tabpanel-feed"
          aria-labelledby="vy-drawer-tab-feed"
          tabIndex={0}
          hidden={activeTab !== 'feed' ? true : undefined}
          className={cn(
            'outline-none',
            activeTab === 'feed'
              ? cn('flex min-h-0 flex-1 flex-col', chatIsReady ? 'overflow-hidden' : 'overflow-y-auto')
              : 'hidden',
          )}
        >
            {!chatIsReady && !isChatLoading && financeStarterPrompts && financeStarterPrompts.length > 0 && (
              <section
                className="shrink-0 space-y-1.5 px-4 pt-3"
                aria-label={tChat('financePromptsHeading')}
                data-testid="vy-drawer-finance-prompts"
              >
                <h3 className="text-xs font-medium text-subtle-foreground">{tChat('financePromptsHeading')}</h3>
                <div className="flex flex-wrap gap-1.5">
                  {financeStarterPrompts.map((item) => {
                    const active = effectivePrompt === item.prompt;
                    return (
                      <Button
                        key={item.id}
                        type="button"
                        size="xs"
                        variant={active ? 'secondary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => {
                          setSelectedQuickPrompt(item.prompt);
                          setDraftText(item.prompt);
                          composerRef.current?.focus();
                        }}
                        data-testid={`vy-finance-prompt-${item.id}`}
                        className={cn('max-md:min-w-11', PHONE_TARGET)}
                      >
                        {item.label}
                      </Button>
                    );
                  })}
                </div>
              </section>
            )}

            {!chatIsReady && matchedTargets.length > 0 && (
              <div className="shrink-0 max-h-40 overflow-y-auto px-4 pt-3">
                <ProposalSurface proposed={false} className="space-y-2 p-3">
                  <p className="text-sm font-medium text-foreground">{draftText}</p>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {matchedTargets.map((chip) => (
                      <Link
                        key={chip.id}
                        to={chip.to}
                        params={{ slug }}
                        {...(chip.search ? { search: chip.search as never } : {})}
                        onClick={onClose}
                        data-testid={`vy-drawer-chip-${chip.id}`}
                        className={cn(buttonVariants({ variant: 'outline', size: 'xs' }), PHONE_TARGET)}
                      >
                        {tv(chip.id)}
                      </Link>
                    ))}
                  </div>
                </ProposalSurface>
              </div>
            )}

            {orgId && (
              <CoworkerChatPanel
                ref={chatPanelRef}
                key={orgId}
                orgId={orgId}
                slug={slug}
                open={open}
                canUseVy={canUseVy}
                permissionsLoaded={permissionsLoaded}
                aiMeter={aiMeter}
                role={role}
                initialPrompt={null}
                onClose={onClose}
                embedded
                hideComposer
                hideThreadBar
                starterPrompts={financeStarterPrompts}
                starterPromptsAriaLabel={tChat('financePromptsHeading')}
                starterPromptsTestId="vy-drawer-finance-prompts"
                starterPromptTestIdPrefix="vy-finance-prompt-"
                onSelectStarterPrompt={(promptText) => {
                  setSelectedQuickPrompt(promptText);
                  setDraftText(promptText);
                  composerRef.current?.focus();
                }}
                onReadyChange={setChatIsReady}
                onLoadingChange={handleChatLoadingChange}
                onStreamingChange={setChatIsStreaming}
                onAttachmentsStateChange={setAttachmentsState}
                onSubmitFailed={(failedText) => setDraftText((prev) => (prev === '' ? failedText : prev))}
                keepStreamAliveWhenClosed={keepStreamAliveWhenClosed}
                onBackgroundStatusChange={onBackgroundStatusChange}
              />
            )}
          </div>

        <div
          role="tabpanel"
          id="vy-drawer-tabpanel-tasks"
          aria-labelledby="vy-drawer-tab-tasks"
          tabIndex={0}
          hidden={activeTab !== 'tasks' ? true : undefined}
          className={cn('space-y-4 overflow-y-auto p-4 outline-none', activeTab === 'tasks' ? 'min-h-0 flex-1' : 'hidden')}
        >
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant={taskFilter === 'all' ? 'secondary' : 'outline'} onClick={() => setTaskFilter('all')}>{t('filterAll')}</Button>
            <Button size="xs" variant={taskFilter === 'proposal' ? 'secondary' : 'outline'} onClick={() => setTaskFilter('proposal')}>{t('filterProposal')}</Button>
            <Button size="xs" variant={taskFilter === 'suggested' ? 'secondary' : 'outline'} onClick={() => setTaskFilter('suggested')}>{t('filterSuggested')}</Button>
            <Button size="xs" variant={taskFilter === 'scheduled' ? 'secondary' : 'outline'} onClick={() => setTaskFilter('scheduled')}>{t('filterScheduled')}</Button>
          </div>
          
          <div className="space-y-2">
            {todayLoading ? (
              <div className="space-y-3 p-4">
                <Skeleton className="h-20 w-full rounded-xl" />
                <Skeleton className="h-20 w-full rounded-xl" />
              </div>
            ) : todayError ? (
              <p className="text-sm text-destructive">{t('noTasks') /* fallback for error */}</p>
            ) : (
              <>
            {filteredTasks.map(item => (
              <ProposalSurface key={item.id} proposed={item.kind === 'proposal'} className="p-3">
                 <div className="flex items-center justify-between gap-2 mb-2">
                   <CoworkerAttribution coworker={todayCoworkerKey(item.app)} />
                   <div className="flex gap-1.5 items-center">
                     {item.kind === 'proposal' && <Badge variant="proposal">{t('filterProposal')}</Badge>}
                     {item._warns && item._warns > 0 ? <Badge variant="destructive" className="bg-destructive/10 text-destructive hover:bg-destructive/20">{`${item._warns} Cảnh báo`}</Badge> : null}
                     {item._blocks && item._blocks > 0 ? <Badge variant="destructive">{`${item._blocks} Chặn`}</Badge> : null}
                   </div>
                 </div>
                 <p className="text-sm font-medium text-foreground">{title(item)}</p>
                 <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      {item.amount !== undefined ? f.money(item.amount, todayCurrency(item)) : ''}
                      {item.amount !== undefined && item.dueAt !== undefined ? ' · ' : ''}
                      {item.dueAt !== undefined ? f.date(item.dueAt) : ''}
                    </span>
                    <Link to={todayItemPath(slug, item)} onClick={onClose} className={cn("font-medium text-primary hover:underline inline-flex items-center justify-center min-h-[44px] min-w-[44px] -mx-2 -my-2 px-2 py-2", PHONE_TARGET)}>
                      {item.kind === 'proposal' ? t('actionApprove') : t('actionView')}
                    </Link>
                 </div>
              </ProposalSurface>
            ))}
            {filteredTasks.length === 0 && (
              <p className="text-sm text-muted-foreground">{t('noTasks')}</p>
            )}
              </>
            )}
          </div>
        </div>
      </div>

      <div className="shrink-0 border-t border-border/70 bg-card px-4 py-3">
        <VyChatComposer
          inputId="vy-drawer-composer"
          textareaRef={composerRef}
          value={draftText}
          onChange={setDraftText}
          onKeyDown={handleComposerKeyDown}
          onSubmit={handleDrawerSubmit}
          onInterrupt={() => chatPanelRef.current?.interrupt()}
          placeholder={t('composerPlaceholder', { name: gmName })}
          inputLabel={t('composerPlaceholder', { name: gmName })}
          selectedName={gmName}
          slug={slug}
          rows={2}
          isStreaming={chatIsStreaming}
          canSend={canSendDrawer}
          attachmentsEnabled={chatIsReady}
          attachments={attachmentsState.pending}
          attachmentErrorText={attachmentsState.errorText}
          liveAnnouncement={attachmentsState.liveAnnouncement}
          installedModules={modules.length > 0 ? modules : attachmentsState.installedModules}
          dispatchedTargets={attachmentsState.dispatchedTargets}
          dispatchingKey={attachmentsState.dispatchingKey}
          onAttachFiles={(files) => chatPanelRef.current?.attachFiles(files)}
          onRemoveAttachment={(localId) => chatPanelRef.current?.removeAttachment(localId)}
          onDispatchAttachment={(attachmentId, target) => chatPanelRef.current?.dispatchAttachment(attachmentId, target)}
          onNavigate={onClose}
          formTestId="vy-drawer-composer-form"
          sendTestId="vy-drawer-send"
          interruptTestId="vy-drawer-interrupt"
          sendLabel={tChat('send')}
          interruptLabel={tChat('interrupt')}
          useFormWrapper={false}
        />
        {effectiveStatus !== 'ready' && draftText.trim() && (
          <p className="text-xs text-muted-foreground mt-2">{t('offlineHint')}</p>
        )}
      </div>
    </div>
  );
}
export function VyDrawer({
  orgId,
  slug,
  open,
  onOpenChange,
  gmName,
  canUseVy,
  permissionsLoaded,
  aiMeter,
  todayItems,
  role,
  modules,
  prompt = null,
  canApproveFinance = false,
  onBackgroundStatusChange,
}: {
  orgId?: string | undefined;
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  gmName: string;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: AiMeterData | undefined;
  todayItems: readonly TodayItem[];
  role: Role | undefined;
  modules: readonly string[];
  prompt?: string | null | undefined;
  canApproveFinance?: boolean | undefined;
  onBackgroundStatusChange?: ((status: VyBackgroundRunStatus) => void) | undefined;
}) {
  const t = useTranslations('nav.vyDrawer');
  const tc = useTranslations('common');
  
  const isDesktop = useIsDesktopLg();
  const [renderContent, setRenderContent] = useState(open);
  const [isBackgroundRunning, setIsBackgroundRunning] = useState(false);
  const showContent = open || renderContent;
  const asideRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const close = () => onOpenChange(false);

  const handleBackgroundStatusChange = useCallback(
    (next: VyBackgroundRunStatus) => {
      setIsBackgroundRunning(next.running);
      onBackgroundStatusChange?.(next);
    },
    [onBackgroundStatusChange],
  );

  useEffect(() => {
    setIsBackgroundRunning(false);
  }, [orgId]);

  useEffect(() => {
    if (!isDesktop) {
      setRenderContent(open);
      return;
    }
    if (open || isBackgroundRunning) {
      setRenderContent(true);
      return;
    }
    if (!renderContent) return;
    const timer = globalThis.setTimeout(() => {
      setRenderContent(false);
    }, 250);
    return () => globalThis.clearTimeout(timer);
  }, [open, isDesktop, renderContent, isBackgroundRunning]);

  useEffect(() => {
    if (open && isDesktop && typeof document !== 'undefined') {
      const active = document.activeElement;
      openerRef.current = active instanceof HTMLElement ? active : null;
    }
  }, [open, isDesktop]);

  const hadDockedFocusRef = useRef(false);
  const prevDesktopOpenRef = useRef(open);
  const restoreDockedFocus = () => {
    if (typeof document === 'undefined') return;
    const opener = openerRef.current;
    requestAnimationFrame(() => {
      if (opener && opener.isConnected) {
        opener.focus({ preventScroll: true });
        return;
      }
      const trigger = document.querySelector<HTMLElement>('[data-testid="topbar-vy-btn"]');
      trigger?.focus({ preventScroll: true });
    });
  };

  // Restore focus when desktop docked Vy closes externally (e.g., Cmd/Ctrl+J or top bar toggle)
  // while focus was inside the drawer before `inert` blurs it.
  useEffect(() => {
    const wasOpen = prevDesktopOpenRef.current;
    prevDesktopOpenRef.current = open;
    if (!isDesktop || !wasOpen || open) return;
    const shouldRestore =
      hadDockedFocusRef.current ||
      (typeof document !== 'undefined' &&
        asideRef.current !== null &&
        asideRef.current.contains(document.activeElement));
    hadDockedFocusRef.current = false;
    if (shouldRestore) {
      restoreDockedFocus();
    }
  }, [open, isDesktop]);

  const closeDocked = () => {
    const hadFocus =
      hadDockedFocusRef.current ||
      (typeof document !== 'undefined' &&
        asideRef.current !== null &&
        asideRef.current.contains(document.activeElement));
    hadDockedFocusRef.current = false;
    onOpenChange(false);
    if (hadFocus) {
      restoreDockedFocus();
    }
  };

  if (isDesktop) {
    return (
      <aside
        ref={asideRef}
        data-testid="vy-drawer"
        data-mode="docked"
        data-state={open ? 'open' : 'closed'}
        aria-label={t('title', { name: gmName })}
        aria-hidden={!open}
        inert={!open}
        onFocusCapture={() => {
          hadDockedFocusRef.current = true;
        }}
        onBlurCapture={(event) => {
          // When React flips `inert` to true on close, browsers fire blur with relatedTarget=null
          // before the close effect runs; keep hadDockedFocusRef intact so focus restores to opener.
          if (!open || event.currentTarget.inert) return;
          const next = event.relatedTarget as Node | null;
          if (!next || !asideRef.current?.contains(next)) {
            hadDockedFocusRef.current = false;
          }
        }}
        onKeyDown={(event) => {
          if (open && event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            closeDocked();
          }
        }}
        onTransitionEnd={(event) => {
          if (!open && !isBackgroundRunning && event.target === asideRef.current && event.propertyName === 'width') {
            setRenderContent(false);
          }
        }}
        className={cn(
          'sticky top-10 h-[calc(100dvh-var(--shell-topbar-h))] shrink-0 overflow-hidden bg-card transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none print:hidden',
          open
            ? 'w-[380px] xl:w-[420px] opacity-100 border-l border-border'
            : 'w-0 opacity-0 border-l-0 pointer-events-none',
        )}
      >
        {showContent ? (
          <div data-slot="vy-drawer-panel" className="flex h-full w-[380px] flex-col bg-card xl:w-[420px]">
            <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-4 md:h-12">
              <h2 className="sr-only">{t('title', { name: gmName })}</h2>
              <CoworkerAttribution coworker="gm" name={gmName} showRole className="min-w-0" />
              <div className="flex shrink-0 items-center gap-1">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Link
                        to="/$slug/vy"
                        params={{ slug }}
                        onClick={closeDocked}
                        aria-label={t('openFullPage')}
                        data-testid="vy-drawer-open-full"
                        className={cn(
                          buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                          'min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground md:min-h-8 md:min-w-8',
                        )}
                      />
                    }
                  >
                    <ProjectIcon name="externalLink" className="size-4" aria-hidden="true" />
                  </TooltipTrigger>
                  <TooltipContent>{t('openFullPage')}</TooltipContent>
                </Tooltip>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={closeDocked}
                  aria-label={tc('close')}
                  data-testid="vy-drawer-close"
                  className="min-h-11 min-w-11 shrink-0 md:min-h-8 md:min-w-8"
                >
                  <NavIcon name="close" className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
            <VyDrawerBody
              orgId={orgId}
              slug={slug}
              open={open}
              gmName={gmName}
              canUseVy={canUseVy}
              permissionsLoaded={permissionsLoaded}
              aiMeter={aiMeter}
              todayItems={todayItems}
              role={role}
              modules={modules}
              prompt={prompt}
              canApproveFinance={canApproveFinance}
              keepStreamAliveWhenClosed
              onBackgroundStatusChange={handleBackgroundStatusChange}
            />
          </div>
        ) : null}
      </aside>
    );
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={tc('close')} className="sm:max-w-lg" data-testid="vy-drawer" data-mode="sheet">
        <SheetHeader className="flex min-h-12 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/70 px-4 py-1 pr-14">
          <SheetTitle className="sr-only">{t('title', { name: gmName })}</SheetTitle>
          <CoworkerAttribution coworker="gm" name={gmName} showRole className="min-w-0" />
          <Link
            to="/$slug/vy"
            params={{ slug }}
            onClick={close}
            aria-label={t('openFullPage')}
            data-testid="vy-drawer-open-full"
            className={cn(
              buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
              'min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground',
            )}
          >
            <ProjectIcon name="externalLink" className="size-4" aria-hidden="true" />
          </Link>
        </SheetHeader>
        <VyDrawerBody
          orgId={orgId}
          slug={slug}
          open={open}
          onClose={close}
          gmName={gmName}
          canUseVy={canUseVy}
          permissionsLoaded={permissionsLoaded}
          aiMeter={aiMeter}
          todayItems={todayItems}
          role={role}
          modules={modules}
          prompt={prompt}
          canApproveFinance={canApproveFinance}
          onBackgroundStatusChange={handleBackgroundStatusChange}
        />
      </SheetContent>
    </Sheet>
  );
}
