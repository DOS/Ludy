// SPDX-License-Identifier: AGPL-3.0-only
// "Thêm tệp chép lời" on the transcript screen of a meeting that has no line yet (Meetings #7678, the remainder of #6177): the recorder picks the .vtt, .srt or .txt they already have, the screen reads it with the contract's
// own parser (so it says what is wrong, or how many turns of speech it found), and one click sends the text to the meeting. The server parses it again and decides; the lines land as the recorder's own draft, tainted,
// and nothing is published or sent anywhere. No AI is used. A meeting that has text, a running transcription, a waiting platform transcript or a recording in progress refuses, and the refusal is said in words.
import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { readTranscriptFile, type PickedTranscriptFile, type TranscriptFileProblem } from '../lib/transcript-file.ts';

const ATTACH_CODES = ['TRANSCRIPT_EXISTS', 'TRANSCRIBE_RUNNING', 'IMPORT_PENDING', 'MEETING_IN_PROGRESS', 'MEETING_NOT_FOUND'] as const;

// The words for a refusal of the command: its own code when it has words here, else the message the server sent.
export function attachRefusalCode(error: unknown): (typeof ATTACH_CODES)[number] | null {
  const code = (error as { code?: unknown } | null)?.code;
  return ATTACH_CODES.find((c) => c === code) ?? null;
}

export function TranscriptAttach({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings');
  const { locale } = useLocaleSetting();
  const inputId = useId();
  const [picked, setPicked] = useState<PickedTranscriptFile | null>(null);
  const [problem, setProblem] = useState<TranscriptFileProblem | null>(null);
  const [reading, setReading] = useState(false);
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
    attach.reset();
    setPicked(null);
    setProblem(null);
    if (file === null) return;
    setReading(true);
    try {
      const read = await readTranscriptFile(file, locale === 'vi' ? 'Người nói' : 'Speaker');
      if (read.ok) setPicked(read.file);
      else setProblem(read.problem);
    } catch {
      setProblem('read');
    } finally {
      setReading(false);
    }
  }
  const refusal = attach.error === null ? null : attachRefusalCode(attach.error);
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
          accept=".vtt,.srt,.txt,text/vtt,text/plain"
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
      {/* The live region is always on the page and filled afterwards, so a screen reader announces the count and the result. */}
      <div role="status" aria-live="polite" className="space-y-1">
        {picked !== null && !attach.isSuccess && (
          <p className="text-xs text-foreground" data-testid="transcript-attach-ready">
            {t('form.transcriptFileReady', { count: picked.count })}
            {picked.estimated ? ` ${t('form.transcriptFileEstimated')}` : ''}
          </p>
        )}
        {attach.isSuccess && <p data-testid="transcript-attach-done">{t('transcript.attach.done')}</p>}
      </div>
      {attach.isError && <ErrorText>{refusal !== null ? t(`transcript.attach.codes.${refusal}`) : errorMessage(attach.error)}</ErrorText>}
      <Button size="sm" loading={attach.isPending} disabled={picked === null || reading || attach.isSuccess} onClick={() => picked !== null && attach.mutate(picked)}>
        {t('transcript.attach.submit')}
      </Button>
    </section>
  );
}
