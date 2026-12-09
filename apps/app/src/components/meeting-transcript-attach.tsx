// SPDX-License-Identifier: AGPL-3.0-only
// "Thêm tệp chép lời" on the transcript screen of a meeting that has no line yet (Meetings #7678, #7688, the remainder of #6177): the recorder picks the .vtt, .srt, .txt, .docx or .pdf they already have, the screen reads it
// (extracting .docx/.pdf text via /api/meetings/transcript-extract first) with the contract's own parser (so it says what is wrong, or how many turns of speech it found), and one click sends the text to the meeting. The server
// parses it again and decides; the lines land as the recorder's own draft, tainted, and nothing is published or sent anywhere. No AI is used. A meeting that has text, a running transcription, a waiting platform transcript or
// a recording in progress refuses, and the refusal is said in words.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, extractMeetingTranscriptDocx, orpc, queryClient } from '../lib/api.ts';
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

export function TranscriptAttach({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings');
  const { locale } = useLocaleSetting();
  const inputId = useId();
  const [picked, setPicked] = useState<PickedTranscriptFile | null>(null);
  const [problem, setProblem] = useState<TranscriptFileProblem | null>(null);
  const [reading, setReading] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const pickSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );
  const attach = useMutation({
    mutationFn: (file: PickedTranscriptFile) => orpc.meetings.transcript.attachFile.call({ meetingId, format: file.format, text: file.text }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.key() });
    },
  });
  async function pick(file: File | null) {
    const seq = (pickSeq.current += 1);
    abortRef.current?.abort();
    abortRef.current = null;
    attach.reset();
    setPicked(null);
    setProblem(null);
    setExtracting(false);
    if (file === null) {
      setReading(false);
      return;
    }
    const unsupported = unsupportedDocumentProblem(file.name);
    if (unsupported !== null) {
      setReading(false);
      setProblem(unsupported);
      return;
    }
    const defaultSpeaker = locale === 'vi' ? 'Người nói' : 'Speaker';
    let read: Awaited<ReturnType<typeof readTranscriptFile>>;
    if (needsServerTranscriptExtract(file.name)) {
      const sizeProblem = checkDocxTranscriptSize(file);
      if (sizeProblem !== null) {
        setReading(false);
        setProblem(sizeProblem);
        return;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      setReading(true);
      setExtracting(true);
      try {
        const extracted = await extractMeetingTranscriptDocx(file, { signal: controller.signal });
        if (seq !== pickSeq.current) return;
        read = parseExtractedTranscriptText(file.name, extracted.text, defaultSpeaker);
      } catch (error) {
        if (seq !== pickSeq.current || controller.signal.aborted) return;
        read = { ok: false, problem: transcriptExtractProblemOf(error) };
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    } else {
      setReading(true);
      try {
        read = await readTranscriptFile(file, defaultSpeaker);
      } catch {
        read = { ok: false, problem: 'read' };
      }
    }
    if (seq !== pickSeq.current) return;
    setReading(false);
    setExtracting(false);
    if (read.ok) setPicked(read.file);
    else setProblem(read.problem);
  }
  return (
    <section className="space-y-2 text-sm" aria-labelledby={`${inputId}-title`} data-testid="transcript-attach">
      <h3 id={`${inputId}-title`} className="text-xs font-medium text-muted-foreground">
        {t('transcript.attach.title')}
      </h3>
      <div className="space-y-1">
        <Label htmlFor={inputId}>{t('transcript.attach.label')}</Label>
        <Input
          id={inputId}
          type="file"
          accept={TRANSCRIPT_ACCEPT}
          aria-describedby={`${inputId}-hint${problem !== null ? ` ${inputId}-error` : ''}`}
          aria-invalid={problem !== null}
          disabled={attach.isPending}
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
        {picked !== null && !attach.isSuccess && (
          <p className="text-xs text-foreground" data-testid="transcript-attach-ready">
            {t('form.transcriptFileReady', { count: picked.count })}
            {picked.estimated ? ` ${t('form.transcriptFileEstimated')}` : ''}
          </p>
        )}
        {attach.isSuccess && <p data-testid="transcript-attach-done">{t('transcript.attach.done')}</p>}
      </div>
      {attach.isError && <ErrorText>{errorMessage(attach.error)}</ErrorText>}
      <Button
        size="sm"
        loading={attach.isPending}
        disabled={reading || extracting || attach.isPending || picked === null || attach.isSuccess}
        onClick={() => picked !== null && attach.mutate(picked)}
      >
        {t('transcript.attach.submit')}
      </Button>
    </section>
  );
}
