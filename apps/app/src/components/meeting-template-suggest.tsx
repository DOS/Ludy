// SPDX-License-Identifier: AGPL-3.0-only
// "Gợi ý mẫu biên bản" (#4772): for the recorder of a meeting with a transcript that is still on the general summary, code suggests one of the other four minutes templates from the meeting itself (its series, a
// linked deal, words in its title, the number of people) with the reason in plain words, and one click "Dùng mẫu này" takes it by the existing set-template command: nothing changes before it. When code cannot tell,
// and only when this system lets Vy work, a button has the recorder's own Vy read the transcript and suggest one with a one-line reason and the time of the line it rests on; that answer lives only in this component's
// state. Absent for a person who is not the recorder, for a meeting with no transcript or already on a template, and when code cannot tell and Vy is off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SuggestableTemplate, TemplateReason, TemplateVyAnswer } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';

// The failures of a run the person is told about in their own words; any other code gets the general line.
const RUN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'TEMPLATE_SUGGEST_TIMEOUT', 'TEMPLATE_SUGGEST_FAILED', 'TEMPLATE_SUGGEST_TOO_LONG', 'TEMPLATE_SUGGEST_NO_TRANSCRIPT', 'TEMPLATE_SUGGEST_BUSY'] as const;
export const templateSuggestRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' => RUN_CODES.find((c) => c === code) ?? 'default';

const VY_AVAILABILITY_CODES = new Set<string>([
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'SUMMARY_OFF',
  'VY_NOT_ALLOWED',
  'FORBIDDEN',
  'MODULE_OFF',
]);

function isVyAvailabilityCode(code: unknown): boolean {
  return typeof code === 'string' && VY_AVAILABILITY_CODES.has(code);
}

function isVyAvailabilityError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; data?: { code?: unknown } | null };
  return isVyAvailabilityCode(record.code) || isVyAvailabilityCode(record.data?.code);
}

function cancelFocusRafHandle(ref: { current: number | null }): void {
  if (ref.current !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(ref.current);
    }
    ref.current = null;
  }
}

// The recorder's template select in the results panel (`TemplatePicker`). Its id is made per render, so it is found by its data attribute.
function focusTemplateSelect(): void {
  document.body.querySelector<HTMLElement>('[data-minutes-template-select]')?.focus();
}

export function MeetingTemplateSuggest(props: {
  meetingId: string;
  isRecorder: boolean;
  hasTranscript: boolean;
  template: string;
  onJump: (seconds: number) => void;
}) {
  return <MeetingTemplateSuggestInner key={props.meetingId} {...props} />;
}

function MeetingTemplateSuggestInner({
  meetingId,
  isRecorder,
  hasTranscript,
  template,
  onJump,
}: {
  meetingId: string;
  isRecorder: boolean;
  hasTranscript: boolean;
  template: string;
  onJump: (seconds: number) => void;
}) {
  const t = useTranslations('meetings.templateSuggest');
  const vyStatusId = useId();
  const eligible = isRecorder && hasTranscript && template === 'general';
  const code = useQuery({ ...orpc.meetings.templateSuggest.suggest.queryOptions({ input: { meetingId } }), enabled: eligible });
  const codeData = code.data && code.data.meetingId === meetingId ? code.data : undefined;
  const status = useQuery({
    ...orpc.meetings.templateSuggest.status.queryOptions({ input: { meetingId } }),
    enabled: eligible && codeData?.state === 'unknown',
  });
  const statusData = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  const [dismissedCode, setDismissedCode] = useState(false);
  const [dismissedVy, setDismissedVy] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<TemplateVyAnswer | undefined>(undefined);
  const [askError, setAskError] = useState<unknown>(null);
  const [takeError, setTakeError] = useState<unknown>(null);
  const [activeAskEpoch, setActiveAskEpoch] = useState(0);
  const [activeTakeEpoch, setActiveTakeEpoch] = useState(0);
  const askVyRef = useRef<HTMLButtonElement>(null);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const prevEligibleRef = useRef(eligible);
  const mountedRef = useRef(true);
  const askEpochRef = useRef(0);
  const takeEpochRef = useRef(0);
  const askInFlightRef = useRef(false);
  const takeInFlightRef = useRef(false);
  const focusRafRef = useRef<number | null>(null);

  const scheduleFocus = (callback: () => void) => {
    cancelFocusRafHandle(focusRafRef);
    if (typeof requestAnimationFrame !== 'function') return;
    const handle = requestAnimationFrame(() => {
      if (focusRafRef.current === handle) {
        focusRafRef.current = null;
      }
      callback();
    });
    focusRafRef.current = handle;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      askEpochRef.current += 1;
      takeEpochRef.current += 1;
      askInFlightRef.current = false;
      takeInFlightRef.current = false;
      cancelFocusRafHandle(focusRafRef);
    };
  }, []);

  const ask = useMutation({
    mutationFn: ({ targetMeetingId }: { targetMeetingId: string; epoch: number }) =>
      orpc.meetings.templateSuggest.vy.call({ meetingId: targetMeetingId }),
    onMutate: (vars) => {
      if (!mountedRef.current || !eligibleRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== askEpochRef.current) return;
      setDismissedVy(false);
      setAskError(null);
      setTakeError(null);
      setVyAnswer(undefined);
    },
    onSuccess: (data, vars) => {
      if (!mountedRef.current || !eligibleRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== askEpochRef.current) return;
      setVyAnswer(data);
    },
    onError: (err, vars) => {
      if (!mountedRef.current || !eligibleRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== askEpochRef.current) return;
      setAskError(err);
    },
    onSettled: (data, error, vars) => {
      if (vars.epoch === askEpochRef.current) {
        askInFlightRef.current = false;
      }
      const shouldInvalidateStatus =
        (data?.state === 'failed' && isVyAvailabilityCode(data.errorCode)) || isVyAvailabilityError(error);
      if (shouldInvalidateStatus) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.templateSuggest.status.key({ input: { meetingId: vars.targetMeetingId } }),
        });
      }
    },
  });
  const take = useMutation({
    mutationFn: ({ targetMeetingId, summaryTemplate }: { targetMeetingId: string; summaryTemplate: SuggestableTemplate; epoch: number }) =>
      orpc.meetings.setTemplate.call({ meetingId: targetMeetingId, summaryTemplate }),
    onMutate: (vars) => {
      if (!mountedRef.current || !eligibleRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== takeEpochRef.current) return;
      setTakeError(null);
      setAskError(null);
    },
    onSuccess: (_done, vars) => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.targetMeetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.templateSuggest.suggest.key({ input: { meetingId: vars.targetMeetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.templateSuggest.status.key({ input: { meetingId: vars.targetMeetingId } }) });
      if (!mountedRef.current || !eligibleRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== takeEpochRef.current) return;
      // The card is gone with the "general" type: the focus goes to the picker that now shows the new type.
      scheduleFocus(() => {
        if (mountedRef.current && vars.targetMeetingId === meetingIdRef.current) {
          focusTemplateSelect();
        }
      });
    },
    onError: (err, vars) => {
      if (!mountedRef.current || !eligibleRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== takeEpochRef.current) return;
      setTakeError(err);
    },
    onSettled: (_data, _error, vars) => {
      if (vars.epoch === takeEpochRef.current) {
        takeInFlightRef.current = false;
      }
    },
  });
  const askResetRef = useRef(ask.reset);
  askResetRef.current = ask.reset;
  const takeResetRef = useRef(take.reset);
  takeResetRef.current = take.reset;

  useEffect(() => {
    const wasEligible = prevEligibleRef.current;
    prevEligibleRef.current = eligible;
    if (!wasEligible || eligible) return;
    askEpochRef.current += 1;
    takeEpochRef.current += 1;
    askInFlightRef.current = false;
    takeInFlightRef.current = false;
    setActiveAskEpoch(askEpochRef.current);
    setActiveTakeEpoch(takeEpochRef.current);
    setDismissedCode(false);
    setDismissedVy(false);
    setVyAnswer(undefined);
    setAskError(null);
    setTakeError(null);
    askResetRef.current();
    takeResetRef.current();
  }, [eligible]);

  if (!eligible || !codeData || codeData.state === 'not_applicable') return null;
  if (codeData.state === 'suggested' && dismissedCode) return null;
  const vy = dismissedVy ? undefined : vyAnswer;
  // Code could not tell: Vy's button only where this system lets Vy work, otherwise nothing and no word about it.
  if (codeData.state === 'unknown' && !statusData?.enabled) return null;
  const asking = ask.isPending && ask.variables?.targetMeetingId === meetingId && ask.variables?.epoch === activeAskEpoch;
  const taking = take.isPending && take.variables?.targetMeetingId === meetingId && take.variables?.epoch === activeTakeEpoch;
  const suggested: { template: SuggestableTemplate; reasons: TemplateReason[]; vy: TemplateVyAnswer | null } | null =
    codeData.state === 'suggested' && codeData.template !== null ? { template: codeData.template, reasons: codeData.reasons, vy: null } : null;

  const handleAsk = () => {
    if (!mountedRef.current || !eligibleRef.current || !statusData?.enabled || askInFlightRef.current || takeInFlightRef.current) return;
    askInFlightRef.current = true;
    const epoch = ++askEpochRef.current;
    setActiveAskEpoch(epoch);
    ask.mutate({ targetMeetingId: meetingId, epoch });
  };

  const handleTake = (summaryTemplate: SuggestableTemplate) => {
    if (!mountedRef.current || !eligibleRef.current || askInFlightRef.current || takeInFlightRef.current) return;
    takeInFlightRef.current = true;
    const epoch = ++takeEpochRef.current;
    setActiveTakeEpoch(epoch);
    take.mutate({ targetMeetingId: meetingId, summaryTemplate, epoch });
  };

  const handleDismissCode = () => {
    if (takeInFlightRef.current) return;
    const targetMeetingId = meetingId;
    setDismissedCode(true);
    setTakeError(null);
    scheduleFocus(() => {
      if (mountedRef.current && targetMeetingId === meetingIdRef.current) {
        focusTemplateSelect();
      }
    });
  };
  const handleDismissVy = () => {
    if (takeInFlightRef.current) return;
    const targetMeetingId = meetingId;
    askEpochRef.current += 1;
    askInFlightRef.current = false;
    setActiveAskEpoch(askEpochRef.current);
    setDismissedVy(true);
    setVyAnswer(undefined);
    setAskError(null);
    setTakeError(null);
    askResetRef.current();
    scheduleFocus(() => {
      if (mountedRef.current && eligibleRef.current && targetMeetingId === meetingIdRef.current) {
        askVyRef.current?.focus();
      }
    });
  };
  return (
    <div className="mb-4 space-y-2 rounded-lg border border-border bg-card p-3" data-testid="template-suggest">
      <p className="text-sm font-semibold">{t('title')}</p>
      {suggested && (
        <CodeSuggestion
          template={suggested.template}
          reasons={suggested.reasons}
          taking={taking}
          onTake={() => handleTake(suggested.template)}
          onDismiss={handleDismissCode}
        />
      )}
      {codeData.state === 'unknown' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              ref={askVyRef}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              aria-controls={vyStatusId}
              loading={asking}
              disabled={asking || taking}
              onClick={handleAsk}
              data-testid="template-suggest-vy"
            >
              {vy && vy.state !== 'failed' ? t('again') : t('askVy')}
            </Button>
            <span className="text-xs text-muted-foreground">{t('unknown')}</span>
          </div>
          {/* One live region that is always in the page and holds the answer too, so the running word and the result are announced. */}
          <div id={vyStatusId} role="status" aria-live="polite" aria-busy={asking} className="space-y-2 empty:hidden">
            {asking && <p className="text-xs">{t('running')}</p>}
            {vy && vy.state !== 'failed' && !asking && (
              <VyResult
                answer={vy}
                taking={taking}
                onTake={handleTake}
                onJump={onJump}
                onDismiss={handleDismissVy}
              />
            )}
          </div>
          {vy && vy.state === 'failed' && !asking && (
            <VyResult
              answer={vy}
              taking={taking}
              onTake={handleTake}
              onJump={onJump}
              onDismiss={handleDismissVy}
            />
          )}
          {askError !== null && askError !== undefined && <ErrorText>{errorMessage(askError)}</ErrorText>}
        </div>
      )}
      {takeError !== null && takeError !== undefined && <ErrorText>{errorMessage(takeError)}</ErrorText>}
    </div>
  );
}

// Code's suggestion: the template's name, the reasons in plain words and the one click that takes it.
export function CodeSuggestion({
  template,
  reasons,
  taking,
  onTake,
  onDismiss,
}: {
  template: SuggestableTemplate;
  reasons: readonly TemplateReason[];
  taking: boolean;
  onTake: () => void;
  onDismiss?: () => void;
}) {
  const t = useTranslations('meetings.templateSuggest');
  const tw = useTranslations('meetings.templateSuggest.workbench');
  const tm = useTranslations('meetings');
  const nameId = useId();
  const name = tm(`templates.names.${template}`);
  return (
    <div
      className="flex flex-wrap items-center gap-2"
      data-testid="template-suggest-code"
      onKeyDown={(e) => {
        if (onDismiss && e.key === 'Escape' && !isImeComposing(e) && !taking) {
          e.preventDefault();
          onDismiss();
        }
      }}
    >
      <span id={nameId} className="text-sm font-medium">{name}</span>
      <span className="text-xs text-muted-foreground">{t('because', { reasons: reasons.map((reason) => t(`reasons.${reason}`)).join('; ') })}</span>
      <Button type="button" size="sm" className="max-md:min-h-11" aria-describedby={nameId} loading={taking} disabled={taking} onClick={onTake} data-testid="template-suggest-take">
        {t('take')}
      </Button>
      {onDismiss && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          aria-label={tw('dismissCodeAria')}
          disabled={taking}
          onClick={onDismiss}
          data-dismiss="template-suggest-code"
        >
          {tw('dismiss')}
        </Button>
      )}
    </div>
  );
}

// Vy's answer: the template, its one-line reason as plain text with the time of the line it rests on, and the one click; or "no template fits clearly", or the fixed words of a failure.
export function VyResult({
  answer,
  taking,
  onTake,
  onJump,
  onDismiss,
}: {
  answer: TemplateVyAnswer;
  taking: boolean;
  onTake: (template: SuggestableTemplate) => void;
  onJump: (seconds: number) => void;
  onDismiss?: () => void;
}) {
  const t = useTranslations('meetings.templateSuggest');
  const tw = useTranslations('meetings.templateSuggest.workbench');
  const tm = useTranslations('meetings');
  const nameId = useId();
  if (answer.state === 'none') {
    return (
      <div
        className="flex flex-wrap items-center gap-2"
        data-testid="template-suggest-none"
        onKeyDown={(e) => {
          if (onDismiss && e.key === 'Escape' && !isImeComposing(e)) {
            e.preventDefault();
            onDismiss();
          }
        }}
      >
        <p className="text-sm text-muted-foreground">{t('none')}</p>
        {onDismiss && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            aria-label={tw('dismissVyAria')}
            onClick={onDismiss}
            data-testid="template-suggest-vy-dismiss"
          >
            {tw('dismiss')}
          </Button>
        )}
      </div>
    );
  }
  if (answer.state === 'failed') {
    return (
      <div
        className="space-y-1"
        data-testid="template-suggest-failed"
        onKeyDown={(e) => {
          if (onDismiss && e.key === 'Escape' && !isImeComposing(e)) {
            e.preventDefault();
            onDismiss();
          }
        }}
      >
        <ErrorText>{`${t('failed')} ${t(`codes.${templateSuggestRunCodeOf(answer.errorCode)}`)}`}</ErrorText>
        {onDismiss && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            aria-label={tw('dismissVyAria')}
            onClick={onDismiss}
            data-testid="template-suggest-vy-dismiss"
          >
            {tw('dismiss')}
          </Button>
        )}
      </div>
    );
  }
  if (answer.template === null || answer.reason === null) return null;
  const template = answer.template;
  const validSeconds =
    typeof answer.seconds === 'number' && Number.isFinite(answer.seconds) && answer.seconds >= 0
      ? Math.floor(answer.seconds)
      : null;
  return (
    <div
      className="space-y-1"
      data-testid="template-suggest-vy-answer"
      onKeyDown={(e) => {
        if (onDismiss && e.key === 'Escape' && !isImeComposing(e) && !taking) {
          e.preventDefault();
          onDismiss();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span id={nameId} className="text-sm font-medium">{tm(`templates.names.${template}`)}</span>
        <Button type="button" size="sm" className="max-md:min-h-11" aria-describedby={nameId} loading={taking} disabled={taking} onClick={() => onTake(template)} data-testid="template-suggest-vy-take">
          {t('take')}
        </Button>
        {onDismiss && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            aria-label={tw('dismissVyAria')}
            disabled={taking}
            onClick={onDismiss}
            data-testid="template-suggest-vy-dismiss"
          >
            {tw('dismiss')}
          </Button>
        )}
      </div>
      <p className="flex flex-wrap items-baseline gap-2 text-sm">
        {/* Plain text: the reason is the model's words, never markup. */}
        <span>{answer.reason}</span>
        {validSeconds !== null && (
          <button
            type="button"
            className="inline-flex min-h-6 items-center font-mono text-xs text-link underline max-md:min-h-11"
            title={t('open', { time: clock(validSeconds) })}
            aria-label={t('open', { time: clock(validSeconds) })}
            onClick={() => onJump(validSeconds)}
            data-testid="template-suggest-jump"
          >
            {clock(validSeconds)}
          </button>
        )}
      </p>
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
