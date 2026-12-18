// SPDX-License-Identifier: AGPL-3.0-only
// "Thêm tệp chép lời" on the transcript screen of a meeting that has no line yet (Meetings #7678, #7688, the remainder of #6177): the recorder picks the .vtt, .srt, .txt, .docx or .pdf they already have, the screen reads it
// (extracting .docx/.pdf text via /api/meetings/transcript-extract first) with the contract's own parser (so it says what is wrong, or how many turns of speech it found), and one click sends the text to the meeting. The server
// parses it again and decides; the lines land as the recorder's own draft, tainted, and nothing is published or sent anywhere. No AI is used. A meeting that has text, a running transcription, a waiting platform transcript or
// a recording in progress refuses, and the refusal is said in words.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, extractMeetingTranscriptDocx, orpc, queryClient } from '../lib/api.ts';
import { buildTranscriptFileSummary } from '../lib/meeting-notes-focus-workbench.ts';
import {
  checkDocxTranscriptSize,
  needsServerTranscriptExtract,
  parseExtractedTranscriptText,
  readTranscriptFile,
  transcriptExtractProblemOf,
  unsupportedDocumentProblem,
  type PickedTranscriptFile,
  type TranscriptFileProblem,
} from '../lib/transcript-file.ts';

const TRANSCRIPT_ACCEPT =
  '.vtt,.srt,.txt,.docx,.pdf,text/vtt,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf';

type AttachTranscriptVars = { meetingId: string; file: PickedTranscriptFile };
type PickedState = { meetingId: string; file: PickedTranscriptFile; rawBytes: number } | null;
type ProblemState = { meetingId: string; problem: TranscriptFileProblem } | null;

export function TranscriptAttach({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings');
  const { locale } = useLocaleSetting();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [pickedState, setPickedState] = useState<PickedState>(null);
  const [problemState, setProblemState] = useState<ProblemState>(null);
  const [readingMeetingId, setReadingMeetingId] = useState<string | null>(null);
  const [extractingMeetingId, setExtractingMeetingId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const latestMeetingIdRef = useRef(meetingId);
  latestMeetingIdRef.current = meetingId;
  const lastMeetingIdRef = useRef(meetingId);
  const pickSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pickSeq.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const attach = useMutation({
    mutationFn: (vars: AttachTranscriptVars) =>
      orpc.meetings.transcript.attachFile.call({
        meetingId: vars.meetingId,
        format: vars.file.format,
        text: vars.file.text,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.key() });
    },
  });

  const attachResetRef = useRef(attach.reset);
  attachResetRef.current = attach.reset;

  useEffect(() => {
    if (lastMeetingIdRef.current !== meetingId) {
      lastMeetingIdRef.current = meetingId;
      pickSeq.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setPickedState(null);
      setProblemState(null);
      setReadingMeetingId(null);
      setExtractingMeetingId(null);
      attachResetRef.current();
      if (inputRef.current) inputRef.current.value = '';
    }
  }, [meetingId]);

  const picked = pickedState?.meetingId === meetingId ? pickedState.file : null;
  const pickedBytes = pickedState?.meetingId === meetingId ? pickedState.rawBytes : null;
  const problem = problemState?.meetingId === meetingId ? problemState.problem : null;
  const reading = readingMeetingId === meetingId;
  const extracting = extractingMeetingId === meetingId;
  const attachMatches = attach.variables?.meetingId === meetingId;
  const attachPending = attach.isPending && attachMatches;
  const attachSuccess = attach.isSuccess && attachMatches;
  const attachError = attachMatches && attach.isError ? attach.error : null;

  function clearSelection(focusInput: boolean) {
    pickSeq.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    attach.reset();
    setPickedState(null);
    setProblemState(null);
    setReadingMeetingId(null);
    setExtractingMeetingId(null);
    if (inputRef.current) {
      inputRef.current.value = '';
      if (focusInput) inputRef.current.focus();
    }
  }

  async function pick(file: File | null) {
    const targetMeetingId = meetingId;
    const seq = (pickSeq.current += 1);
    abortRef.current?.abort();
    abortRef.current = null;
    attach.reset();
    setPickedState(null);
    setProblemState(null);
    setExtractingMeetingId(null);
    if (file === null) {
      setReadingMeetingId(null);
      return;
    }
    const unsupported = unsupportedDocumentProblem(file.name);
    if (unsupported !== null) {
      setReadingMeetingId(null);
      setProblemState({ meetingId: targetMeetingId, problem: unsupported });
      return;
    }
    const defaultSpeaker = locale === 'vi' ? 'Người nói' : 'Speaker';
    let read: Awaited<ReturnType<typeof readTranscriptFile>>;
    if (needsServerTranscriptExtract(file.name)) {
      const sizeProblem = checkDocxTranscriptSize(file);
      if (sizeProblem !== null) {
        setReadingMeetingId(null);
        setProblemState({ meetingId: targetMeetingId, problem: sizeProblem });
        return;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      setReadingMeetingId(targetMeetingId);
      setExtractingMeetingId(targetMeetingId);
      try {
        const extracted = await extractMeetingTranscriptDocx(file, { signal: controller.signal });
        if (!mountedRef.current || seq !== pickSeq.current || latestMeetingIdRef.current !== targetMeetingId) return;
        read = parseExtractedTranscriptText(file.name, extracted.text, defaultSpeaker);
      } catch (error) {
        if (!mountedRef.current || seq !== pickSeq.current || controller.signal.aborted || latestMeetingIdRef.current !== targetMeetingId) {
          return;
        }
        read = { ok: false, problem: transcriptExtractProblemOf(error) };
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    } else {
      setReadingMeetingId(targetMeetingId);
      try {
        read = await readTranscriptFile(file, defaultSpeaker);
      } catch {
        read = { ok: false, problem: 'read' };
      }
    }
    if (!mountedRef.current || seq !== pickSeq.current || latestMeetingIdRef.current !== targetMeetingId) return;
    setReadingMeetingId(null);
    setExtractingMeetingId(null);
    if (read.ok) setPickedState({ meetingId: targetMeetingId, file: read.file, rawBytes: file.size });
    else setProblemState({ meetingId: targetMeetingId, problem: read.problem });
  }

  const fileSummary = useMemo(
    () => (picked !== null && !attachSuccess ? buildTranscriptFileSummary(picked, pickedBytes) : null),
    [picked, pickedBytes, attachSuccess],
  );
  const showClear = (picked !== null || problem !== null || reading || extracting) && !attachPending && !attachSuccess;

  return (
    <section className="space-y-2 text-sm" aria-labelledby={`${inputId}-title`} data-testid="transcript-attach">
      <h3 id={`${inputId}-title`} className="text-xs font-medium text-muted-foreground">
        {t('transcript.attach.title')}
      </h3>
      <div className="space-y-1">
        <Label htmlFor={inputId}>{t('transcript.attach.label')}</Label>
        <Input
          ref={inputRef}
          id={inputId}
          type="file"
          accept={TRANSCRIPT_ACCEPT}
          aria-describedby={`${inputId}-hint${problem !== null ? ` ${inputId}-error` : ''}`}
          aria-invalid={problem !== null}
          disabled={attachPending}
          onChange={(e) => void pick(e.target.files?.[0] ?? null)}
        />
        <p id={`${inputId}-hint`} className="text-xs text-muted-foreground">
          {t('transcript.attach.hint')}
        </p>
        {problem !== null && <ErrorText id={`${inputId}-error`}>{t(`form.transcriptProblem.${problem}`)}</ErrorText>}
      </div>
      {/* The live region is always on the page and filled afterwards, so a screen reader announces progress, count and the result. */}
      <div role="status" aria-live="polite" className="space-y-1">
        {extracting && (
          <p className="text-xs text-muted-foreground" data-testid="transcript-attach-extracting">
            {t('form.transcriptFileExtracting')}
          </p>
        )}
        {picked !== null && !attachSuccess && (
          <p className="text-xs text-foreground" data-testid="transcript-attach-ready">
            {t('form.transcriptFileReady', { count: picked.count })}
            {picked.estimated ? ` ${t('form.transcriptFileEstimated')}` : ''}
          </p>
        )}
        {attachSuccess && <p data-testid="transcript-attach-done">{t('transcript.attach.done')}</p>}
      </div>
      {fileSummary !== null && (
        <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2.5 text-xs" data-testid="transcript-attach-preview">
          <p className="font-medium text-foreground" data-testid="transcript-attach-meta">
            {t('transcript.attach.workbench.meta', {
              name: fileSummary.name,
              format: fileSummary.formatLabel,
              size: fileSummary.sizeLabel,
              count: fileSummary.linesCount,
            })}
          </p>
          {fileSummary.previewLines.length > 0 && (
            <div className="space-y-1">
              <p className="text-muted-foreground">{t('transcript.attach.workbench.previewTitle')}</p>
              <ul className="space-y-0.5 font-mono text-xs text-foreground">
                {fileSummary.previewLines.map((line, idx) => (
                  <li key={idx} className="truncate" data-testid="transcript-attach-preview-line">
                    {line}
                  </li>
                ))}
              </ul>
              {fileSummary.truncated && (
                <p className="text-muted-foreground">{t('transcript.attach.workbench.previewMore')}</p>
              )}
            </div>
          )}
        </div>
      )}
      {attachError && <ErrorText>{errorMessage(attachError)}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          loading={attachPending}
          disabled={reading || extracting || attachPending || picked === null || attachSuccess}
          onClick={() => picked !== null && attach.mutate({ meetingId, file: picked })}
          data-testid="transcript-attach-submit"
        >
          {t('transcript.attach.submit')}
        </Button>
        {showClear && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            onClick={() => clearSelection(true)}
            data-testid="transcript-attach-clear"
          >
            {t('transcript.attach.workbench.clearFile')}
          </Button>
        )}
      </div>
    </section>
  );
}
