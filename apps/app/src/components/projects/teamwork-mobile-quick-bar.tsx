// SPDX-License-Identifier: AGPL-3.0-only
// Sticky mobile-web / PWA quick-capture bar for /my-work (issue #10128):
// renders only below md breakpoint (md:hidden, zero desktop layout shift), enforces >=44px touch targets,
// preserves unsent drafts in localStorage across reloads/offline states, and works 100% deterministically with AI off.

import { useMutation } from '@tanstack/react-query';
import { Suspense, lazy, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { TODO_TITLE_MAX } from '@ludy/kernel-contract';
import { parseTodoQuickAdd } from '@ludy/l10n-vn';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { buildTodoCreatePayload, type TodoQuickAddListOption } from '../../lib/quick-add.ts';
import { toast } from '../../lib/toast.ts';
import { VoiceMicIcon } from './voice-mic-icon.tsx';

const LazyVoiceTaskCaptureSheet = lazy(() =>
  import('./voice-task-capture-sheet.tsx').then((m) => ({
    default: m.VoiceTaskCaptureSheet,
  })),
);

export const MOBILE_QUICK_BAR_DRAFT_PREFIX = 'ludy:my-work:mobile-draft:';

export function mobileQuickBarDraftKey(orgSlug: string): string {
  const safeSlug = orgSlug.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_') || 'default';
  return `${MOBILE_QUICK_BAR_DRAFT_PREFIX}${safeSlug}`;
}

function resolveBrowserStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  if (typeof globalThis === 'undefined') return null;
  try {
    return 'localStorage' in globalThis && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function readMobileQuickBarDraft(orgSlug: string, storage?: Storage | null): string {
  const target = resolveBrowserStorage(storage);
  if (!target) return '';
  try {
    const raw = target.getItem(mobileQuickBarDraftKey(orgSlug));
    if (typeof raw !== 'string') return '';
    return raw.slice(0, TODO_TITLE_MAX);
  } catch {
    return '';
  }
}

export function writeMobileQuickBarDraft(
  orgSlug: string,
  value: string,
  storage?: Storage | null,
): void {
  const target = resolveBrowserStorage(storage);
  if (!target) return;
  const key = mobileQuickBarDraftKey(orgSlug);
  const clipped = value.slice(0, TODO_TITLE_MAX);
  try {
    if (clipped.length === 0) {
      target.removeItem(key);
    } else {
      target.setItem(key, clipped);
    }
  } catch {
    // Ignore storage quota or private-mode security errors so typing never fails.
  }
}

export function clearMobileQuickBarDraft(orgSlug: string, storage?: Storage | null): void {
  const target = resolveBrowserStorage(storage);
  if (!target) return;
  try {
    target.removeItem(mobileQuickBarDraftKey(orgSlug));
  } catch {
    // Ignore storage errors on clear.
  }
}

function readNavigatorOnline(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') {
    return true;
  }
  return navigator.onLine;
}

export interface TeamworkMobileQuickBarProps {
  orgSlug: string;
  lists?: readonly TodoQuickAddListOption[] | undefined;
  projects?: readonly TodoQuickAddListOption[] | undefined;
  listId?: string | null | undefined;
  defaultProjectId?: string | null | undefined;
  defaultDueOn?: string | null | undefined;
  timeZoneOverride?: string | undefined;
  onCreated?: ((title: string) => void) | undefined;
  className?: string | undefined;
}

export function TeamworkMobileQuickBar({
  orgSlug,
  lists,
  projects,
  listId = null,
  defaultProjectId = null,
  defaultDueOn = null,
  timeZoneOverride,
  onCreated,
  className,
}: TeamworkMobileQuickBarProps) {
  const t = useTranslations('myWork.mobileQuickBar');
  const timeZone = timeZoneOverride ?? browserTimeZone();

  const [draft, setDraft] = useState<string>(() => readMobileQuickBarDraft(orgSlug));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [restoredFromStorage, setRestoredFromStorage] = useState<boolean>(
    () => readMobileQuickBarDraft(orgSlug).trim().length > 0,
  );
  const [isOnline, setIsOnline] = useState<boolean>(() => readNavigatorOnline());
  const [inlineNotice, setInlineNotice] = useState<{ tone: 'error' | 'warn'; text: string } | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);

  useEffect(() => {
    const saved = readMobileQuickBarDraft(orgSlug);
    draftRef.current = saved;
    setDraft(saved);
    setRestoredFromStorage(saved.trim().length > 0);
    setInlineNotice(null);
    setVoiceOpen(false);
  }, [orgSlug]);

  useEffect(() => {
    setIsOnline(readNavigatorOnline());
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const handleOnline = () => {
      setIsOnline(true);
      setInlineNotice((prev) => (prev?.tone === 'warn' ? null : prev));
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const createMutation = useMutation({
    mutationFn: async (input: { rawInput: string; targetOrgSlug: string }) => {
      const now = new Date();
      const parsed = parseTodoQuickAdd(input.rawInput, { now, timeZone, dismissedTokens: [] });
      const payload = buildTodoCreatePayload(input.rawInput, parsed, {
        now,
        lists,
        defaultListId: listId,
        defaultDueOn,
      });
      if (!payload) {
        throw new Error('EMPTY_TITLE');
      }
      await client.notes.todos.create(payload);
      return { title: payload.title, targetOrgSlug: input.targetOrgSlug, submittedRaw: input.rawInput };
    },
    onSuccess: ({ title: createdTitle, targetOrgSlug, submittedRaw }) => {
      if (targetOrgSlug === orgSlug) {
        if (draftRef.current.trim() === submittedRaw) {
          clearMobileQuickBarDraft(targetOrgSlug);
          draftRef.current = '';
          setDraft('');
          setRestoredFromStorage(false);
          setInlineNotice(null);
        }
      } else if (readMobileQuickBarDraft(targetOrgSlug).trim() === submittedRaw) {
        clearMobileQuickBarDraft(targetOrgSlug);
      }
      void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
      toast(t('created', { title: createdTitle }), 'success');
      onCreated?.(createdTitle);
    },
    onError: (err) => {
      if (err instanceof Error && err.message === 'EMPTY_TITLE') {
        setInlineNotice({ tone: 'error', text: t('emptyError') });
        return;
      }
      setInlineNotice({ tone: 'error', text: errorMessage(err) });
    },
  });

  function handleChange(nextRaw: string) {
    const clipped = nextRaw.slice(0, TODO_TITLE_MAX);
    setDraft(clipped);
    setRestoredFromStorage(false);
    writeMobileQuickBarDraft(orgSlug, clipped);
    if (inlineNotice) setInlineNotice(null);
  }

  function handleClearDraft() {
    clearMobileQuickBarDraft(orgSlug);
    setDraft('');
    setRestoredFromStorage(false);
    setInlineNotice(null);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) {
      setInlineNotice({ tone: 'error', text: t('emptyError') });
      return;
    }
    if (!isOnline) {
      writeMobileQuickBarDraft(orgSlug, draft);
      setInlineNotice({ tone: 'warn', text: t('offlineSubmitHint') });
      return;
    }
    if (createMutation.isPending) return;
    createMutation.mutate({ rawInput: trimmed, targetOrgSlug: orgSlug });
  }

  return (
    <section
      aria-label={t('label')}
      data-testid="teamwork-mobile-quick-bar"
      className={cn(
        'fixed inset-x-0 bottom-0 z-30 border-t border-border/80 bg-background/95 px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-sm backdrop-blur supports-[backdrop-filter]:bg-background/85 md:hidden',
        className,
      )}
    >
      {!isOnline && (
        <p
          role="status"
          data-testid="teamwork-mobile-quick-bar-offline"
          className="mb-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs font-medium text-warning-foreground"
        >
          {t('offlineBanner')}
        </p>
      )}
      {isOnline && restoredFromStorage && (
        <p
          role="status"
          data-testid="teamwork-mobile-quick-bar-restored"
          className="mb-1 text-xs text-muted-foreground"
        >
          {t('draftRestored')}
        </p>
      )}
      {inlineNotice && (
        <p
          role={inlineNotice.tone === 'error' ? 'alert' : 'status'}
          data-testid="teamwork-mobile-quick-bar-notice"
          className={cn(
            'mb-1.5 text-xs font-medium',
            inlineNotice.tone === 'error' ? 'text-destructive' : 'text-warning-foreground',
          )}
        >
          {inlineNotice.text}
        </p>
      )}
      <form
        onSubmit={handleSubmit}
        data-testid="teamwork-mobile-quick-bar-form"
        className="flex items-center gap-2"
      >
        <Input
          type="text"
          value={draft}
          disabled={createMutation.isPending}
          onChange={(e) => handleChange(e.target.value)}
          placeholder={t('placeholder')}
          aria-label={t('inputAria')}
          maxLength={TODO_TITLE_MAX}
          data-testid="teamwork-mobile-quick-bar-input"
          className="min-h-11 flex-1 text-sm"
        />
        {draft.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            disabled={createMutation.isPending}
            onClick={handleClearDraft}
            aria-label={t('clearDraft')}
            data-testid="teamwork-mobile-quick-bar-clear"
            className="min-h-11 min-w-11 shrink-0 px-2.5 text-xs"
          >
            {t('clearDraft')}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          disabled={createMutation.isPending}
          onClick={() => setVoiceOpen(true)}
          aria-label={t('voiceCapture')}
          data-testid="teamwork-mobile-quick-bar-voice"
          className="min-h-11 min-w-11 shrink-0 px-2.5"
        >
          <VoiceMicIcon />
        </Button>
        <Button
          type="submit"
          disabled={createMutation.isPending || draft.trim().length === 0}
          data-testid="teamwork-mobile-quick-bar-submit"
          className="min-h-11 min-w-11 shrink-0 gap-1.5 px-3 text-sm"
        >
          <ProjectIcon name="plus" className="size-4" />
          <span>{createMutation.isPending ? t('submitting') : t('submit')}</span>
        </Button>
      </form>
      {voiceOpen && (
        <Suspense fallback={null}>
          <LazyVoiceTaskCaptureSheet
            key={orgSlug}
            open={voiceOpen}
            onOpenChange={setVoiceOpen}
            orgSlug={orgSlug}
            defaultTarget="todo"
            defaultListId={listId}
            defaultProjectId={defaultProjectId}
            defaultDueOn={defaultDueOn}
            initialLists={lists}
            initialProjects={projects}
            timeZoneOverride={timeZone}
            initialTranscript={draft}
            onCreated={(created) => {
              if (draft.trim().length > 0) {
                clearMobileQuickBarDraft(orgSlug);
                draftRef.current = '';
                setDraft('');
                setRestoredFromStorage(false);
              }
              onCreated?.(created.title);
            }}
          />
        </Suspense>
      )}
    </section>
  );
}
