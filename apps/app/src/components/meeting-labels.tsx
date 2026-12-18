// SPDX-License-Identifier: AGPL-3.0-only
// Labels on a meeting's page (#4955, plan docs/plan/meetings.md L28): up to five short plain-text labels the recorder put on the meeting, shown to everyone who may read it, and, for the recorder, a box to add one and a
// button to take one off. The text is checked by code before it is sent (no line break, no "@", no run of seven digits) and the page says to keep names of people out. Nothing here reads the transcript; no AI.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MEETING_LABELS_MAX, MEETING_LABEL_LENGTH_MAX, cleanLabelText, labelProblem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  availableQuickLabelPresets,
  hasDuplicateMeetingLabel,
  quickLabelPresetsForLocale,
} from '../lib/meeting-organization-workbench.ts';

const REFUSALS = ['MEETING_LABEL_INVALID', 'MEETING_LABEL_LIMIT', 'MEETING_LABEL_NOT_FOUND'] as const;

const refusalOf = (error: unknown): (typeof REFUSALS)[number] | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return REFUSALS.find((r) => r === code) ?? null;
};

/** Both the labels of a meeting and the rows of the meetings list, which carry the labels of their meetings (#4966), follow an add or a remove: the list does not wait for its stale time to show the change. */
export const refreshLabels = async (): Promise<void> => {
  await Promise.all([queryClient.invalidateQueries({ queryKey: orpc.meetings.label.key() }), queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() })]);
};

/** The labels of a meeting the caller may read; absent for a reader of a meeting with none, and when the read failed (as after the text retention date). */
export function MeetingLabels({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  return <MeetingLabelsInner key={meetingId} meetingId={meetingId} isRecorder={isRecorder} />;
}

function MeetingLabelsInner({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  const t = useTranslations('meetings.labels');
  const tw = useTranslations('meetings.labels.workbench');
  const locale = useLocale();
  const list = useQuery(orpc.meetings.label.list.queryOptions({ input: { meetingId } }));
  const [text, setText] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const add = useMutation({
    mutationFn: ({ targetMeetingId, label }: { targetMeetingId: string; label: string; source: 'form' | 'preset' }) =>
      orpc.meetings.label.add.call({ meetingId: targetMeetingId, label }),
    onMutate: () => {
      setStatusMessage(null);
    },
    onSuccess: (_done, vars) => {
      if (mountedRef.current && vars.targetMeetingId === meetingIdRef.current) {
        if (vars.source === 'form') setText('');
        setError(null);
        setStatusMessage(tw('addedStatus', { label: vars.label }));
      }
      return refreshLabels();
    },
    onError: (err, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setError(err);
    },
  });
  const remove = useMutation({
    mutationFn: ({ targetMeetingId, labelId }: { targetMeetingId: string; labelId: string; label: string }) =>
      orpc.meetings.label.remove.call({ meetingId: targetMeetingId, labelId }),
    onMutate: () => {
      setStatusMessage(null);
    },
    onSuccess: (_done, vars) => {
      if (mountedRef.current && vars.targetMeetingId === meetingIdRef.current) {
        setError(null);
        setStatusMessage(tw('removedStatus', { label: vars.label }));
      }
      return refreshLabels();
    },
    onError: (err, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setError(err);
    },
  });
  if (list.error || !list.data) return null;
  const labels = list.data.labels;
  if (!isRecorder && labels.length === 0) return null;
  const existingTexts = labels.map((l) => l.label);
  const full = labels.length >= MEETING_LABELS_MAX;
  const problem = text.trim() === '' ? null : labelProblem(text);
  const duplicate = text.trim() !== '' && problem === null && hasDuplicateMeetingLabel(existingTexts, text);
  const refusal = error === null || error === undefined ? null : refusalOf(error);
  const hasErrorText = problem !== null || duplicate || refusal !== null || (error !== null && error !== undefined);
  const presets = isRecorder && !full ? availableQuickLabelPresets(existingTexts, quickLabelPresetsForLocale(locale), MEETING_LABELS_MAX) : [];
  const submit = () => {
    setError(null);
    if (text.trim() === '' || problem !== null || duplicate || full || add.isPending) return;
    add.mutate({ targetMeetingId: meetingId, label: cleanLabelText(text), source: 'form' });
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
          {labels.map((l) => (
            <li key={l.id} className="flex items-center gap-1" data-testid="meeting-label">
              <Badge variant="outline">{l.label}</Badge>
              {isRecorder && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  className="max-md:min-h-11 max-md:min-w-11"
                  aria-label={t('remove', { label: l.label })}
                  loading={remove.isPending && remove.variables?.labelId === l.id}
                  onClick={() => {
                    setError(null);
                    remove.mutate({ targetMeetingId: meetingId, labelId: l.id, label: l.label });
                  }}
                >
                  {'×'}
                </Button>
              )}
            </li>
          ))}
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
              <label htmlFor={`meeting-label-${meetingId}`} className="text-xs text-muted-foreground">
                {t('add')}
              </label>
              <Input
                id={`meeting-label-${meetingId}`}
                className="max-md:min-h-11"
                value={text}
                maxLength={MEETING_LABEL_LENGTH_MAX + 40}
                disabled={full}
                aria-describedby={`meeting-label-hint-${meetingId}${hasErrorText ? ` meeting-label-error-${meetingId}` : ''}`}
                aria-invalid={problem !== null || duplicate}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isImeComposing(e) && text !== '') {
                    e.preventDefault();
                    setText('');
                    setError(null);
                  }
                }}
                onChange={(e) => {
                  setError(null);
                  setStatusMessage(null);
                  setText(e.target.value);
                }}
              />
            </div>
            <Button
              type="submit"
              size="sm"
              className="max-md:min-h-11"
              disabled={full || text.trim() === '' || problem !== null || duplicate || add.isPending}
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
                  disabled={add.isPending || remove.isPending}
                  onClick={() => {
                    setError(null);
                    add.mutate({ targetMeetingId: meetingId, label: preset, source: 'preset' });
                  }}
                  data-testid="meeting-label-preset"
                >
                  {preset}
                </Button>
              ))}
            </div>
          )}
          <p id={`meeting-label-hint-${meetingId}`} className="text-xs text-muted-foreground">
            {full ? t('full', { max: String(MEETING_LABELS_MAX) }) : t('hint', { max: String(MEETING_LABEL_LENGTH_MAX) })}
          </p>
          {problem !== null && <ErrorText id={`meeting-label-error-${meetingId}`}>{t(`problem.${problem}`, { max: String(MEETING_LABEL_LENGTH_MAX) })}</ErrorText>}
          {problem === null && duplicate && (
            <ErrorText id={`meeting-label-error-${meetingId}`}>
              <span data-testid="meeting-label-duplicate">{tw('duplicate')}</span>
            </ErrorText>
          )}
          {problem === null && !duplicate && error !== null && error !== undefined && (
            <ErrorText id={`meeting-label-error-${meetingId}`}>{refusal ? t(`errors.${refusal}`) : errorMessage(error)}</ErrorText>
          )}
        </form>
      )}
    </section>
  );
}
