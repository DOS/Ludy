// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt cho nhóm chat" (#8896): a short recap of the PUBLISHED decisions and action items of a meeting, to copy into a Zalo or Messenger group. Ludy sends nothing.
//   - the list built in code ("• title (owner, date)") shows with AI off, and is what an AI answer that fails a check falls back to;
//   - "Nhờ AI viết lại" has the caller's own coworker word it (the answer is checked line by line in code; nothing is stored);
//   - "Ngắn hơn" asks for at most three lines.
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { ChatRecapAnswer, ChatRecapStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { countLinesAndChars } from '../lib/meeting-minutes-workbench.ts';
import { execCopyFallback } from '../lib/meeting-recap-digest-workbench.ts';
import { copyText } from '../lib/minutes-link.ts';

// A sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const CHAT_RECAP_RUN_CODES = [
  'CHAT_RECAP_UNPARSABLE',
  'CHAT_RECAP_TIMEOUT',
  'CHAT_RECAP_FAILED',
  'CHAT_RECAP_BUSY',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'VY_RUN_BUSY',
] as const;

export const chatRecapRunCodeOf = (code: string | null): (typeof CHAT_RECAP_RUN_CODES)[number] | 'default' =>
  CHAT_RECAP_RUN_CODES.find((c) => c === code) ?? 'default';

/** Puts the recap on the clipboard, one line to a line; false when empty or when the clipboard is missing or refuses (the lines stay on the screen to select). */
export async function copyRecap(lines: readonly string[], clipboard: Pick<Clipboard, 'writeText'> | undefined): Promise<boolean> {
  const text = lines.join('\n');
  if (text.trim() === '') return false;
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export interface ChatRecapBodyProps {
  status: ChatRecapStatus;
  answer: ChatRecapAnswer | undefined;
  shorter: boolean;
  running: boolean;
  copied: boolean;
  copyFailed: boolean;
  error: string | null;
  editedText?: string | null | undefined;
  textareaRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  onEdit?: ((text: string) => void) | undefined;
  onReset?: (() => void) | undefined;
  onAsk: () => void;
  onToggleShorter: () => void;
  onCopy: () => void;
}

/** What the dialog shows: the editable recap preview, where it came from, live line/char count, and action buttons. A plain component of its props, so it renders on the server for the tests. */
export function ChatRecapBody({
  status,
  answer,
  shorter,
  running,
  copied,
  copyFailed,
  error,
  editedText,
  textareaRef,
  onEdit,
  onReset,
  onAsk,
  onToggleShorter,
  onCopy,
}: ChatRecapBodyProps) {
  const t = useTranslations('meetings.chatRecap');
  const f = useFormat();
  const editorId = useId();
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resolvedTextareaRef = textareaRef ?? internalTextareaRef;
  const [selectCount, setSelectCount] = useState(0);
  // The checked AI wording when there is one; otherwise the list built in code (an answer that fell back is that list, for the length asked then).
  const lines = answer?.state === 'written' ? answer.lines : shorter ? status.shortLines : status.lines;
  const generatedText = lines.join('\n');
  const previewText = editedText ?? generatedText;
  const hasEdits = editedText !== undefined && editedText !== null && editedText !== generatedText;
  const stats = countLinesAndChars(previewText);
  const fromAi = answer?.state === 'written';
  const fellBack = answer?.state === 'fallback';
  const totalEstimateTokens = status.estimate ? status.estimate.inputTokens + status.estimate.outputTokens : null;
  const blockedKey = status.reason === 'forbidden' ? 'blockedForbidden' : status.reason === 'paused' ? 'blockedPaused' : status.reason === 'budget' ? 'blockedBudget' : null;

  useEffect(() => {
    setSelectCount(0);
  }, [previewText, copied, copyFailed, running]);

  useEffect(() => {
    if (!copyFailed) return;
    const el = resolvedTextareaRef.current;
    if (el) {
      el.focus?.();
      el.select?.();
    }
  }, [copyFailed, resolvedTextareaRef]);

  return (
    <div className="space-y-3" data-testid="chat-recap-body">
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {fromAi ? <Badge variant="outline" data-testid="chat-recap-tainted-badge">{t('fromAi')}</Badge> : null}
        {hasEdits ? <Badge variant="secondary" data-testid="chat-recap-edited-badge">{t('edited')}</Badge> : null}
        <span data-testid="chat-recap-source">{fromAi ? t('aiNote') : fellBack ? t('fallbackNote') : t('codeBuilt')}</span>
      </p>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={editorId}>{t('editorLabel')}</Label>
          <span className="text-xs tabular-nums text-muted-foreground" data-testid="chat-recap-stats">
            {t('stats', { lines: stats.lines, chars: stats.chars })}
          </span>
        </div>
        <Textarea
          ref={resolvedTextareaRef}
          id={editorId}
          data-testid="chat-recap-lines"
          rows={Math.min(12, Math.max(4, stats.lines || 4))}
          value={previewText}
          readOnly={!onEdit || running}
          onChange={(e) => onEdit?.(e.target.value)}
          onKeyDown={(e) => {
            if (running || isImeComposing(e)) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && previewText.trim() !== '') {
              e.preventDefault();
              onCopy();
            }
          }}
        />
      </div>
      {status.total > lines.length && !fromAi && (
        <p className="text-xs text-muted-foreground" data-testid="chat-recap-cut">
          {t('cut', { shown: String(lines.length), total: String(status.total) })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" className="max-md:min-h-11" disabled={previewText.trim() === ''} onClick={onCopy} data-testid="chat-recap-copy">
          {copied ? t('copied') : t('copy')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          disabled={previewText === ''}
          onClick={() => {
            const el = resolvedTextareaRef.current;
            el?.focus?.();
            el?.select?.();
            setSelectCount((c) => c + 1);
          }}
          data-testid="chat-recap-select-all"
        >
          {t('selectAll')}
        </Button>
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={running} onClick={onToggleShorter} data-testid="chat-recap-shorter" aria-pressed={shorter}>
          {shorter ? t('fuller') : t('shorter')}
        </Button>
        {hasEdits && onReset && (
          <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={running} onClick={onReset} data-testid="chat-recap-reset">
            {t('reset')}
          </Button>
        )}
        {status.available && (
          <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={running} disabled={running} onClick={onAsk} data-testid="chat-recap-ask">
            {answer ? t('askAgain') : t('askAi')}
          </Button>
        )}
        {status.available && status.estimate && totalEstimateTokens !== null && (
          <span className="text-xs text-muted-foreground" data-testid="chat-recap-estimate">
            {status.estimate.cost !== null
              ? t('estimateCost', { tokens: f.number(totalEstimateTokens), cost: f.aiAmount(status.estimate.cost) })
              : t('estimateTokens', { tokens: f.number(totalEstimateTokens) })}
          </span>
        )}
      </div>
      <div role="status" aria-live="polite" className="space-y-1 empty:hidden" data-testid="chat-recap-status">
        {copied && <span className="sr-only" data-testid="chat-recap-copied-status">{t('copied')}</span>}
        {selectCount > 0 && (
          <span key={selectCount} className="sr-only" data-testid="chat-recap-select-status">
            {t('selectedStatus')}
          </span>
        )}
        {running && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {fellBack && answer?.errorCode ? <p className="text-xs text-muted-foreground" data-testid="chat-recap-code">{t(`codes.${chatRecapRunCodeOf(answer.errorCode)}`)}</p> : null}
        {blockedKey !== null && !status.available && (
          <p className="text-xs text-muted-foreground" data-testid="chat-recap-blocked">
            {t(blockedKey)}
          </p>
        )}
      </div>
      {(copyFailed || error !== null) && (
        <div className="space-y-1" data-testid="chat-recap-errors">
          {copyFailed && <ErrorText>{t('copyError')}</ErrorText>}
          {error !== null && <ErrorText>{error}</ErrorText>}
        </div>
      )}
    </div>
  );
}

interface ChatRecapRunVars {
  meetingId: string;
  shorter: boolean;
  epoch: number;
}

interface ChatRecapRunResult {
  meetingId: string;
  shorter: boolean;
  epoch: number;
  answer?: ChatRecapAnswer;
  error?: unknown;
}

/** The recap button and its dialog on the page of a published meeting, for any reader of its minutes (the recorder too). */
export function MeetingChatRecap({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.chatRecap');
  const common = useTranslations('common');
  const statusQuery = useQuery({ ...orpc.meetings.chatRecap.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const [open, setOpen] = useState(false);
  const [shorter, setShorter] = useState(false);
  const [activeEpoch, setActiveEpoch] = useState(0);
  const [runResult, setRunResult] = useState<ChatRecapRunResult | null>(null);
  const [editState, setEditState] = useState<{ meetingId: string; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const mountedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const askInFlightRef = useRef(false);
  const runEpochRef = useRef(0);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const prevMeetingIdRef = useRef(meetingId);

  const clearCopyFeedback = () => {
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopyFailed(false);
  };

  const run = useMutation({
    mutationFn: (input: ChatRecapRunVars) =>
      orpc.meetings.chatRecap.write.call({ meetingId: input.meetingId, shorter: input.shorter }),
    onSuccess: (res, vars) => {
      if (!mountedRef.current || vars.meetingId !== meetingIdRef.current || vars.epoch !== runEpochRef.current) return;
      setRunResult({ meetingId: vars.meetingId, shorter: vars.shorter, epoch: vars.epoch, answer: res });
      if (res.state === 'written') {
        setEditState(null);
        clearCopyFeedback();
      }
    },
    onError: (err, vars) => {
      if (!mountedRef.current || vars.meetingId !== meetingIdRef.current || vars.epoch !== runEpochRef.current) return;
      setRunResult({ meetingId: vars.meetingId, shorter: vars.shorter, epoch: vars.epoch, error: err });
    },
    onSettled: (_data, _error, vars) => {
      if (runEpochRef.current === vars.epoch) {
        askInFlightRef.current = false;
      }
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.chatRecap.status.queryKey({ input: { meetingId: vars.meetingId } }),
        exact: true,
      });
    },
  });
  const runResetRef = useRef(run.reset);
  runResetRef.current = run.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runEpochRef.current += 1;
      askInFlightRef.current = false;
      copySeqRef.current += 1;
      copyInFlightRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    runEpochRef.current += 1;
    setActiveEpoch(runEpochRef.current);
    askInFlightRef.current = false;
    setRunResult(null);
    setOpen(false);
    setShorter(false);
    setEditState(null);
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopyFailed(false);
    runResetRef.current();
  }, [meetingId]);

  const status = statusQuery.data;
  // Nothing to recap (not published, redacted, no decision or item left after the contact rule), or the status cannot be read: no button.
  if (!status || status.meetingId !== meetingId || !status.ready) return null;

  // Scope mutation and edit state synchronously to the active meetingId, length mode, and request epoch so switching meetings or toggling shorter never leaks prior state.
  const isCurrentRun =
    run.variables?.meetingId === meetingId &&
    run.variables?.shorter === shorter &&
    run.variables?.epoch === activeEpoch;
  const isCurrentResult =
    runResult !== null &&
    runResult.meetingId === meetingId &&
    runResult.shorter === shorter &&
    runResult.epoch === activeEpoch;
  const answer = isCurrentResult ? runResult.answer : undefined;
  const running = isCurrentRun && run.isPending;
  const runError = isCurrentResult && runResult.error !== undefined ? errorMessage(runResult.error) : null;
  const editedText = editState?.meetingId === meetingId ? editState.text : null;
  const generatedLines = answer?.state === 'written' ? answer.lines : shorter ? status.shortLines : status.lines;
  const generatedText = generatedLines.join('\n');
  const previewText = editedText ?? generatedText;
  const ask = (nextShorter: boolean) => {
    if (!mountedRef.current || !status.available || askInFlightRef.current) return;
    askInFlightRef.current = true;
    const epoch = ++runEpochRef.current;
    setActiveEpoch(epoch);
    setRunResult(null);
    run.mutate({ meetingId, shorter: nextShorter, epoch });
  };
  return (
    <section className="space-y-2" data-testid="meeting-chat-recap" aria-label={t('open')}>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          clearCopyFeedback();
        }}
      >
        <DialogTrigger render={<Button size="sm" variant="outline" className="max-md:min-h-11" data-testid="chat-recap-open" />}>{t('open')}</DialogTrigger>
        <DialogContent closeLabel={common('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('desc')}</DialogDescription>
          </DialogHeader>
          <ChatRecapBody
            status={status}
            answer={answer}
            shorter={shorter}
            running={running}
            copied={copied}
            copyFailed={copyFailed}
            error={runError}
            editedText={editedText}
            textareaRef={textareaRef}
            onEdit={(nextText) => {
              setEditState(nextText === generatedText ? null : { meetingId, text: nextText });
              clearCopyFeedback();
            }}
            onReset={() => {
              setEditState(null);
              clearCopyFeedback();
            }}
            onAsk={() => ask(shorter)}
            onToggleShorter={() => {
              const wasAskInFlight = askInFlightRef.current;
              const next = !shorter;
              const shouldReask = answer?.state === 'written' && status.available && !wasAskInFlight;
              const nextEpoch = ++runEpochRef.current;
              askInFlightRef.current = false;
              setActiveEpoch(nextEpoch);
              setRunResult(null);
              run.reset();
              setShorter(next);
              setEditState(null);
              clearCopyFeedback();
              // An AI wording on the screen is asked again for the other length only when AI is still available; the code-built list just switches.
              if (shouldReask) ask(next);
            }}
            onCopy={() => {
              if (previewText.trim() === '' || copyInFlightRef.current) return;
              copyInFlightRef.current = true;
              const seq = ++copySeqRef.current;
              void copyText(previewText, {
                clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
                execCopy: () => execCopyFallback(previewText, textareaRef.current),
              })
                .catch(() => false)
                .then((ok) => {
                  if (copySeqRef.current === seq) {
                    copyInFlightRef.current = false;
                  }
                  if (!mountedRef.current || copySeqRef.current !== seq) return;
                  if (copyTimerRef.current !== null) {
                    clearTimeout(copyTimerRef.current);
                    copyTimerRef.current = null;
                  }
                  setCopied(ok);
                  setCopyFailed(!ok);
                  if (ok) {
                    copyTimerRef.current = setTimeout(() => {
                      if (!mountedRef.current || copySeqRef.current !== seq) return;
                      setCopied(false);
                      copyTimerRef.current = null;
                    }, 2500);
                  } else {
                    textareaRef.current?.focus?.();
                    textareaRef.current?.select?.();
                  }
                });
            }}
          />
        </DialogContent>
      </Dialog>
    </section>
  );
}
