// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt cho nhóm chat" (#8896): a short recap of the PUBLISHED decisions and action items of a meeting, to copy into a Zalo or Messenger group. Ludy sends nothing.
//   - the list built in code ("• title (owner, date)") shows with AI off, and is what an AI answer that fails a check falls back to;
//   - "Nhờ AI viết lại" has the caller's own coworker word it (the answer is checked line by line in code; nothing is stored);
//   - "Ngắn hơn" asks for at most three lines.
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { ChatRecapAnswer, ChatRecapStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@ludy/ui/components/dialog';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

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

/** Puts the recap on the clipboard, one line to a line; false when the clipboard is missing or refuses (the lines stay on the screen to select). */
export async function copyRecap(lines: readonly string[], clipboard: Pick<Clipboard, 'writeText'> | undefined): Promise<boolean> {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(lines.join('\n'));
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
  onAsk: () => void;
  onToggleShorter: () => void;
  onCopy: () => void;
}

/** What the dialog shows: the lines to copy, where they came from, and the buttons. A plain component of its props, so it renders on the server for the tests. */
export function ChatRecapBody({ status, answer, shorter, running, copied, copyFailed, error, onAsk, onToggleShorter, onCopy }: ChatRecapBodyProps) {
  const t = useTranslations('meetings.chatRecap');
  const f = useFormat();
  // The checked AI wording when there is one; otherwise the list built in code (an answer that fell back is that list, for the length asked then).
  const lines = answer?.state === 'written' ? answer.lines : shorter ? status.shortLines : status.lines;
  const fromAi = answer?.state === 'written';
  const fellBack = answer?.state === 'fallback';
  const totalEstimateTokens = status.estimate ? status.estimate.inputTokens + status.estimate.outputTokens : null;
  const blockedKey = status.reason === 'forbidden' ? 'blockedForbidden' : status.reason === 'paused' ? 'blockedPaused' : status.reason === 'budget' ? 'blockedBudget' : null;
  return (
    <div className="space-y-3" data-testid="chat-recap-body">
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {fromAi ? <Badge variant="outline">{t('fromAi')}</Badge> : null}
        <span data-testid="chat-recap-source">{fromAi ? t('aiNote') : fellBack ? t('fallbackNote') : t('codeBuilt')}</span>
      </p>
      <ul className="space-y-1 rounded-md border bg-muted/30 p-3 text-sm" data-testid="chat-recap-lines">
        {lines.map((line, idx) => (
          <li key={`${idx}-${line}`} className="whitespace-pre-wrap break-words">
            {line}
          </li>
        ))}
      </ul>
      {status.total > lines.length && !fromAi && (
        <p className="text-xs text-muted-foreground" data-testid="chat-recap-cut">
          {t('cut', { shown: String(lines.length), total: String(status.total) })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" onClick={onCopy} data-testid="chat-recap-copy">
          {copied ? t('copied') : t('copy')}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={running} onClick={onToggleShorter} data-testid="chat-recap-shorter" aria-pressed={shorter}>
          {shorter ? t('fuller') : t('shorter')}
        </Button>
        {status.available && (
          <Button type="button" size="sm" variant="outline" loading={running} disabled={running} onClick={onAsk} data-testid="chat-recap-ask">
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
      <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
        {running && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {copyFailed && <ErrorText>{t('copyError')}</ErrorText>}
        {error !== null && <ErrorText>{error}</ErrorText>}
        {fellBack && answer?.errorCode ? <p className="text-xs text-muted-foreground" data-testid="chat-recap-code">{t(`codes.${chatRecapRunCodeOf(answer.errorCode)}`)}</p> : null}
        {blockedKey !== null && !status.available && (
          <p className="text-xs text-muted-foreground" data-testid="chat-recap-blocked">
            {t(blockedKey)}
          </p>
        )}
      </div>
    </div>
  );
}

/** The recap button and its dialog on the page of a published meeting, for any reader of its minutes (the recorder too). */
export function MeetingChatRecap({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.chatRecap');
  const common = useTranslations('common');
  const statusQuery = useQuery({ ...orpc.meetings.chatRecap.status.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const [open, setOpen] = useState(false);
  const [shorter, setShorter] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const run = useMutation({ mutationFn: (input: { shorter: boolean }) => orpc.meetings.chatRecap.write.call({ meetingId, shorter: input.shorter }) });
  const status = statusQuery.data;
  // Nothing to recap (not published, redacted, no decision or item left after the contact rule), or the status cannot be read: no button.
  if (!status || !status.ready) return null;

  const answer = run.data;
  const ask = (nextShorter: boolean) => run.mutate({ shorter: nextShorter });
  return (
    <section className="space-y-2" data-testid="meeting-chat-recap" aria-label={t('open')}>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            setCopied(false);
            setCopyFailed(false);
          }
        }}
      >
        <DialogTrigger render={<Button size="sm" variant="outline" data-testid="chat-recap-open" />}>{t('open')}</DialogTrigger>
        <DialogContent closeLabel={common('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('desc')}</DialogDescription>
          </DialogHeader>
          <ChatRecapBody
            status={status}
            answer={answer}
            shorter={shorter}
            running={run.isPending}
            copied={copied}
            copyFailed={copyFailed}
            error={run.error ? errorMessage(run.error) : null}
            onAsk={() => ask(shorter)}
            onToggleShorter={() => {
              const next = !shorter;
              setShorter(next);
              setCopied(false);
              // An AI wording on the screen is asked again for the other length; the code-built list just switches.
              if (answer && answer.state === 'written') ask(next);
            }}
            onCopy={() => {
              const lines = answer?.state === 'written' ? answer.lines : shorter ? status.shortLines : status.lines;
              void copyRecap(lines, typeof navigator === 'undefined' ? undefined : navigator.clipboard).then((ok) => {
                setCopied(ok);
                setCopyFailed(!ok);
              });
            }}
          />
        </DialogContent>
      </Dialog>
    </section>
  );
}
