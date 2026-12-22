// SPDX-License-Identifier: AGPL-3.0-only
// Labels on a meeting's page (#4955, plan docs/plan/meetings.md L28): up to five short plain-text labels the recorder put on the meeting, shown to everyone who may read it, and, for the recorder, a box to add one and a
// button to take one off. The text is checked by code before it is sent (no line break, no "@", no run of seven digits) and the page says to keep names of people out. Nothing here reads the transcript; no AI.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MEETING_LABELS_MAX, MEETING_LABEL_LENGTH_MAX, cleanLabelText, labelProblem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  availableQuickLabelPresets,
  hasDuplicateMeetingLabel,
  quickLabelPresetsForLocale,
} from '../lib/meeting-organization-workbench.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';

const REFUSALS = ['MEETING_LABEL_INVALID', 'MEETING_LABEL_LIMIT', 'MEETING_LABEL_NOT_FOUND'] as const;
const MAX_ERROR_DEPTH = 6;
const MAX_ERROR_NODES = 32;
const ERROR_WRAPPER_KEYS = ['data', 'cause', 'error', 'response'] as const;

// Strips C0/C1 controls, BiDi overrides/isolates, invisible format marks, blank fillers, and lone surrogates
// while preserving valid emoji ZWJ and subdivision flag sequences.
const LABEL_LINE_BREAKS_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const LABEL_UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}])/gu;
const LABEL_VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const LABEL_WHITESPACE_RUN_RE = /\s+/gu;

export type LabelOrgFence = {
  orgScope: string;
  cacheEpoch: number;
};

function readOrgScope(): string {
  const live = readLiveOrgSlug();
  const slug = live !== undefined ? live : getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
}

function isSameOrgFence(origin: LabelOrgFence): boolean {
  return readOrgScope() === origin.orgScope && getCacheEpoch(queryClient) === origin.cacheEpoch;
}

function readFieldSafely(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    return errorMessage(err);
  } catch {
    return errorMessage(null);
  }
}

function matchRefusal(value: unknown): (typeof REFUSALS)[number] | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return REFUSALS.find((r) => r === trimmed) ?? null;
}

/** Extracts known label refusal codes across direct and nested oRPC data/cause/error/response wrappers safely. */
export function refusalOf(error: unknown): (typeof REFUSALS)[number] | null {
  if (typeof error === 'string') return matchRefusal(error);
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return null;
  const seen = new Set<object>();
  const queue: Array<{ node: object; depth: number }> = [{ node: error, depth: 0 }];
  let messageFallback: (typeof REFUSALS)[number] | null = null;
  for (let head = 0; head < queue.length && seen.size < MAX_ERROR_NODES; head += 1) {
    const current = queue[head]!;
    if (seen.has(current.node)) continue;
    seen.add(current.node);

    const codeMatch = matchRefusal(readFieldSafely(current.node, 'code'));
    if (codeMatch !== null) return codeMatch;

    if (messageFallback === null) {
      messageFallback = matchRefusal(readFieldSafely(current.node, 'message'));
    }

    if (current.depth >= MAX_ERROR_DEPTH) continue;
    for (const key of ERROR_WRAPPER_KEYS) {
      const child = readFieldSafely(current.node, key);
      if (typeof child === 'string') {
        const childMatch = matchRefusal(child);
        if (childMatch !== null && messageFallback === null) {
          messageFallback = childMatch;
        }
      } else if (child !== null && (typeof child === 'object' || typeof child === 'function') && !seen.has(child)) {
        queue.push({ node: child, depth: current.depth + 1 });
      }
    }
  }
  return messageFallback;
}

/** Strips BiDi, C0/C1 control, lone surrogate, and invisible chars for safe single-line label display. */
export function sanitizeLabelDisplay(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LABEL_LINE_BREAKS_RE, ' ')
    .replace(LABEL_UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(LABEL_WHITESPACE_RUN_RE, ' ')
    .trim();
  return cleaned.replace(LABEL_VARIATION_SELECTORS_RE, '').trim() === '' ? '' : cleaned;
}

const invalidateQuery = (queryKey: readonly unknown[]): Promise<void> => {
  try {
    return Promise.resolve(queryClient.invalidateQueries({ queryKey }));
  } catch (err) {
    return Promise.reject(err);
  }
};

/** Both the labels of a meeting and the rows of the meetings list, which carry the labels of their meetings (#4966), follow an add or a remove: the list does not wait for its stale time to show the change. */
export const refreshLabels = async (meetingId?: string, origin?: LabelOrgFence): Promise<void> => {
  if (origin !== undefined && !isSameOrgFence(origin)) {
    return;
  }
  const scopedMeetingId = meetingId?.trim();
  const labelQueryKey = scopedMeetingId
    ? orpc.meetings.label.list.queryKey({ input: { meetingId: scopedMeetingId } })
    : orpc.meetings.label.key();
  await Promise.allSettled([
    invalidateQuery(labelQueryKey),
    invalidateQuery(orpc.meetings.list.key()),
  ]);
};

type AddLabelVars = {
  targetMeetingId: string;
  label: string;
  source: 'form' | 'preset';
  submittedRawText?: string;
  draftSeq?: number;
  seq: number;
  origin: LabelOrgFence;
};

type RemoveLabelVars = {
  targetMeetingId: string;
  labelId: string;
  label: string;
  seq: number;
  origin: LabelOrgFence;
};

/** The labels of a meeting the caller may read; absent for a reader of a meeting with none, and when the read failed (as after the text retention date). */
export function MeetingLabels({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  const orgScope = readOrgScope();
  const cacheEpoch = getCacheEpoch(queryClient);
  return (
    <MeetingLabelsInner
      key={`${orgScope}\0${cacheEpoch}\0${meetingId}`}
      meetingId={meetingId}
      isRecorder={isRecorder}
      originOrg={orgScope}
      originCacheEpoch={cacheEpoch}
    />
  );
}

function MeetingLabelsInner({
  meetingId,
  isRecorder,
  originOrg,
  originCacheEpoch,
}: {
  meetingId: string;
  isRecorder: boolean;
  originOrg: string;
  originCacheEpoch: number;
}) {
  const t = useTranslations('meetings.labels');
  const tw = useTranslations('meetings.labels.workbench');
  const locale = useLocale();
  const baseId = useId();
  const inputId = `${baseId}-input`;
  const hintId = `${baseId}-hint`;
  const errorId = `${baseId}-error`;
  const mountOrigin = useMemo<LabelOrgFence>(() => ({ orgScope: originOrg, cacheEpoch: originCacheEpoch }), [originOrg, originCacheEpoch]);
  const list = useQuery(orpc.meetings.label.list.queryOptions({ input: { meetingId } }));
  const [text, setText] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const textRef = useRef(text);
  textRef.current = text;
  const mountedRef = useRef(true);
  const mutationSeqRef = useRef(0);
  const draftSeqRef = useRef(0);
  const inFlightRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    meetingIdRef.current = meetingId;
    return () => {
      mountedRef.current = false;
      mutationSeqRef.current += 1;
      draftSeqRef.current += 1;
      inFlightRef.current = null;
    };
  }, [meetingId]);

  const isCurrentMutation = (targetMeetingId: string, seq: number, origin: LabelOrgFence): boolean =>
    mountedRef.current &&
    isSameOrgFence(origin) &&
    targetMeetingId === meetingIdRef.current &&
    seq === mutationSeqRef.current;

  const isCurrentFormDraft = (vars: AddLabelVars): boolean =>
    vars.source !== 'form' || vars.draftSeq === draftSeqRef.current;

  const add = useMutation({
    mutationFn: ({ targetMeetingId, label }: AddLabelVars) =>
      orpc.meetings.label.add.call({ meetingId: targetMeetingId, label }),
    onMutate: (vars) => {
      if (!isCurrentMutation(vars.targetMeetingId, vars.seq, vars.origin)) return;
      setStatusMessage(null);
    },
    onSuccess: (_done, vars) => {
      if (isCurrentMutation(vars.targetMeetingId, vars.seq, vars.origin) && isCurrentFormDraft(vars)) {
        if (vars.source === 'form' && textRef.current === vars.submittedRawText) {
          textRef.current = '';
          setText('');
        }
        setError(null);
        setStatusMessage(tw('addedStatus', { label: sanitizeLabelDisplay(vars.label) }));
      }
      return refreshLabels(vars.targetMeetingId, vars.origin);
    },
    onError: (err, vars) => {
      if (!isCurrentMutation(vars.targetMeetingId, vars.seq, vars.origin) || !isCurrentFormDraft(vars)) return;
      setError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (isSameOrgFence(vars.origin) && inFlightRef.current === vars.seq) {
        inFlightRef.current = null;
      }
    },
  });
  const remove = useMutation({
    mutationFn: ({ targetMeetingId, labelId }: RemoveLabelVars) =>
      orpc.meetings.label.remove.call({ meetingId: targetMeetingId, labelId }),
    onMutate: (vars) => {
      if (!isCurrentMutation(vars.targetMeetingId, vars.seq, vars.origin)) return;
      setStatusMessage(null);
    },
    onSuccess: (_done, vars) => {
      if (isCurrentMutation(vars.targetMeetingId, vars.seq, vars.origin)) {
        setError(null);
        setStatusMessage(tw('removedStatus', { label: sanitizeLabelDisplay(vars.label) }));
      }
      return refreshLabels(vars.targetMeetingId, vars.origin);
    },
    onError: (err, vars) => {
      if (!isCurrentMutation(vars.targetMeetingId, vars.seq, vars.origin)) return;
      setError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (isSameOrgFence(vars.origin) && inFlightRef.current === vars.seq) {
        inFlightRef.current = null;
      }
    },
  });
  if (list.error || !list.data || list.data.meetingId !== meetingId) return null;
  const labels = list.data.labels;
  if (!isRecorder && labels.length === 0) return null;
  const existingTexts = labels.map((l) => l.label);
  const full = labels.length >= MEETING_LABELS_MAX;
  const cleaned = cleanLabelText(text);
  const problem = cleaned === '' ? null : labelProblem(text);
  const duplicate = cleaned !== '' && problem === null && hasDuplicateMeetingLabel(existingTexts, cleaned);
  const refusal = error === null || error === undefined ? null : refusalOf(error);
  const hasErrorText = problem !== null || duplicate || refusal !== null || (error !== null && error !== undefined);
  const busy = add.isPending || remove.isPending;
  const presets = isRecorder && !full ? availableQuickLabelPresets(existingTexts, quickLabelPresetsForLocale(locale), MEETING_LABELS_MAX) : [];
  const submit = () => {
    if (!isSameOrgFence(mountOrigin) || inFlightRef.current !== null || busy) return;
    setError(null);
    if (cleaned === '' || problem !== null || duplicate || full) return;
    const seq = ++mutationSeqRef.current;
    const draftSeq = draftSeqRef.current;
    inFlightRef.current = seq;
    add.mutate({
      targetMeetingId: meetingId,
      label: cleaned,
      source: 'form',
      submittedRawText: text,
      draftSeq,
      seq,
      origin: mountOrigin,
    });
  };
  return (
    <section className="space-y-2" data-testid="meeting-labels">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium text-muted-foreground">{t('title')}</h2>
        <Badge
          variant={full ? 'secondary' : 'outline'}
          className="tabular-nums"
          aria-label={tw('capacityAria', { count: String(labels.length), max: String(MEETING_LABELS_MAX) })}
          data-testid="meeting-labels-capacity"
        >
          {`${labels.length}/${MEETING_LABELS_MAX}`}
        </Badge>
        {labels.length === 0 && <span className="text-xs text-muted-foreground">{t('none')}</span>}
        <ul className="flex flex-wrap items-center gap-2" aria-label={t('title')}>
          {labels.map((l) => {
            const safeLabel = sanitizeLabelDisplay(l.label);
            return (
              <li key={l.id} className="flex items-center gap-1" data-testid="meeting-label">
                <Badge variant="outline">{safeLabel}</Badge>
                {isRecorder && (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="max-md:min-h-11 max-md:min-w-11"
                    aria-label={t('remove', { label: safeLabel })}
                    loading={remove.isPending && remove.variables?.labelId === l.id}
                    disabled={busy}
                    onClick={() => {
                      if (!isSameOrgFence(mountOrigin) || inFlightRef.current !== null || busy) return;
                      setError(null);
                      const seq = ++mutationSeqRef.current;
                      inFlightRef.current = seq;
                      remove.mutate({
                        targetMeetingId: meetingId,
                        labelId: l.id,
                        label: safeLabel,
                        seq,
                        origin: mountOrigin,
                      });
                    }}
                  >
                    {'×'}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-labels-status">
        {statusMessage}
      </div>
      {isRecorder && (
        <form
          className="space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <label htmlFor={inputId} className="text-xs text-muted-foreground">
                {t('add')}
              </label>
              <Input
                id={inputId}
                className="max-md:min-h-11"
                value={text}
                maxLength={MEETING_LABEL_LENGTH_MAX + 40}
                disabled={full}
                aria-describedby={hasErrorText ? `${hintId} ${errorId}` : hintId}
                aria-invalid={problem !== null || duplicate}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isImeComposing(e) && text !== '') {
                    e.preventDefault();
                    draftSeqRef.current += 1;
                    textRef.current = '';
                    setText('');
                    setError(null);
                    setStatusMessage(null);
                  }
                }}
                onChange={(e) => {
                  const next = e.target.value;
                  draftSeqRef.current += 1;
                  textRef.current = next;
                  setError(null);
                  setStatusMessage(null);
                  setText(next);
                }}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              className="max-md:min-h-11"
              disabled={full || cleaned === '' || problem !== null || duplicate || busy}
              loading={add.isPending && add.variables?.source === 'form'}
            >
              {t('addButton')}
            </Button>
          </div>
          {presets.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="meeting-label-presets">
              <span className="text-xs text-muted-foreground">{tw('quickPresets')}</span>
              {presets.map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11 rounded-full"
                  aria-label={tw('addPresetAria', { label: preset })}
                  loading={add.isPending && add.variables?.source === 'preset' && add.variables.label === preset}
                  disabled={busy}
                  onClick={() => {
                    if (!isSameOrgFence(mountOrigin) || inFlightRef.current !== null || busy || full) return;
                    setError(null);
                    const seq = ++mutationSeqRef.current;
                    inFlightRef.current = seq;
                    add.mutate({ targetMeetingId: meetingId, label: preset, source: 'preset', seq, origin: mountOrigin });
                  }}
                  data-testid="meeting-label-preset"
                >
                  {preset}
                </Button>
              ))}
            </div>
          )}
          <p id={hintId} className="text-xs text-muted-foreground">
            {full ? t('full', { max: String(MEETING_LABELS_MAX) }) : t('hint', { max: String(MEETING_LABEL_LENGTH_MAX) })}
          </p>
          {problem !== null && <ErrorText id={errorId}>{t(`problem.${problem}`, { max: String(MEETING_LABEL_LENGTH_MAX) })}</ErrorText>}
          {problem === null && duplicate && (
            <ErrorText id={errorId}>
              <span data-testid="meeting-label-duplicate">{tw('duplicate')}</span>
            </ErrorText>
          )}
          {problem === null && !duplicate && error !== null && error !== undefined && (
            <ErrorText id={errorId}>{refusal ? t(`errors.${refusal}`) : safeErrorMessage(error)}</ErrorText>
          )}
        </form>
      )}
    </section>
  );
}
