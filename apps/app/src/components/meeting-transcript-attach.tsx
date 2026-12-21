// SPDX-License-Identifier: AGPL-3.0-only
// "Thêm tệp chép lời" on the transcript screen of a meeting that has no line yet (Meetings #7678, #7688, the remainder of #6177): the recorder picks the .vtt, .srt, .txt, .docx or .pdf they already have, the screen reads it
// (extracting .docx/.pdf text via /api/meetings/transcript-extract first) with the contract's own parser (so it says what is wrong, or how many turns of speech it found), and one click sends the text to the meeting. The server
// parses it again and decides; the lines land as the recorder's own draft, tainted, and nothing is published or sent anywhere. No AI is used. A meeting that has text, a running transcription, a waiting platform transcript or
// a recording in progress refuses, and the refusal is said in words.
import { useMutation, useQuery } from '@tanstack/react-query';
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

// Every piece of local state carries the (org, meeting) scope it was made for, so a switch of either never shows, sends or invalidates
// another scope's file (#10932).
type AttachTranscriptVars = { meetingId: string; scopeKey: string; file: PickedTranscriptFile };
type PickedState = { scopeKey: string; file: PickedTranscriptFile; rawBytes: number | null } | null;
type ProblemState = { scopeKey: string; problem: TranscriptFileProblem } | null;

// The org the screen is in: the caller's slug when given, else the org.get answer the meeting screen already holds.
export function resolveTranscriptAttachOrgScope(orgSlug: string | null | undefined, orgData: unknown): string {
  if (typeof orgSlug === 'string' && orgSlug.trim() !== '') return orgSlug.trim();
  if (orgData === null || typeof orgData !== 'object') return '';
  const record = orgData as { orgId?: unknown; slug?: unknown };
  if (typeof record.orgId === 'string' && record.orgId.trim() !== '') return record.orgId.trim();
  if (typeof record.slug === 'string' && record.slug.trim() !== '') return record.slug.trim();
  return '';
}

// A File's size comes from the browser, but a synthetic or broken one may report NaN, Infinity or a negative number: say nothing about
// the size then rather than a nonsense label.
export function safeTranscriptFileBytes(size: unknown): number | null {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? Math.floor(size) : null;
}

// Two scope keys name the same scope when equal, or when the stored one was made before the org was known (empty org) for the same
// meeting: the cached org answer arriving late must neither wipe a picked file nor skip the refresh after an attach.
export function sameTranscriptAttachScope(stored: string, current: string): boolean {
  if (stored === current) return true;
  const cut = stored.indexOf('\u0000');
  return cut === 0 && stored.slice(1) === current.slice(current.indexOf('\u0000') + 1);
}

// The attached meeting's caches belong to the org the attach was sent in: refresh them unless the screen is now in a known, different
// org (that org's cache must not be touched). A switch to another meeting of the same org, or leaving the screen, still refreshes them.
export function transcriptAttachOrgChanged(sent: string, current: string): boolean {
  const sentOrg = sent.slice(0, Math.max(0, sent.indexOf('\u0000')));
  const currentOrg = current.slice(0, Math.max(0, current.indexOf('\u0000')));
  return sentOrg !== '' && currentOrg !== '' && sentOrg !== currentOrg;
}

export function TranscriptAttach({ meetingId, orgSlug }: { meetingId: string; orgSlug?: string | undefined }) {
  const t = useTranslations('meetings');
  const { locale } = useLocaleSetting();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [pickedState, setPickedState] = useState<PickedState>(null);
  const [problemState, setProblemState] = useState<ProblemState>(null);
  const [readingScope, setReadingScope] = useState<string | null>(null);
  const [extractingScope, setExtractingScope] = useState<string | null>(null);

  // Shares the org.get cache with the rest of the meeting screen, so it is normally already there; fetched once otherwise.
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), staleTime: 60_000, refetchOnWindowFocus: false, retry: false });
  const orgScope = resolveTranscriptAttachOrgScope(orgSlug, orgQuery.data);
  const scopeKey = `${orgScope}\u0000${meetingId}`;

  const mountedRef = useRef(true);
  const latestScopeRef = useRef(scopeKey);
  latestScopeRef.current = scopeKey;
  const lastScopeRef = useRef(scopeKey);
  const pickSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  // Set before mutate() and released only when that attach settles, so a double click, Enter plus click or a switch of meeting while
  // an attach is still in flight can never start a second one (#10932).
  const submitLockRef = useRef(false);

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
    onSuccess: (_data, vars) => {
      // A late answer after a switch to another org must not refresh that org's cache; the left org reloads on its own when opened.
      if (transcriptAttachOrgChanged(vars.scopeKey, latestScopeRef.current)) return;
      const input = { meetingId: vars.meetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
      // The text is on the server now: drop the browser's File handle (only while this screen still shows that scope).
      if (mountedRef.current && sameTranscriptAttachScope(vars.scopeKey, latestScopeRef.current) && inputRef.current) {
        inputRef.current.value = '';
      }
    },
    onSettled: () => {
      submitLockRef.current = false;
    },
  });

  const attachResetRef = useRef(attach.reset);
  attachResetRef.current = attach.reset;

  useEffect(() => {
    const previous = lastScopeRef.current;
    lastScopeRef.current = scopeKey;
    if (!sameTranscriptAttachScope(previous, scopeKey)) {
      pickSeq.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setPickedState(null);
      setProblemState(null);
      setReadingScope(null);
      setExtractingScope(null);
      attachResetRef.current();
      if (inputRef.current) inputRef.current.value = '';
    }
  }, [scopeKey]);

  const picked = pickedState !== null && sameTranscriptAttachScope(pickedState.scopeKey, scopeKey) ? pickedState.file : null;
  const pickedBytes = pickedState !== null && sameTranscriptAttachScope(pickedState.scopeKey, scopeKey) ? pickedState.rawBytes : null;
  const problem = problemState !== null && sameTranscriptAttachScope(problemState.scopeKey, scopeKey) ? problemState.problem : null;
  const reading = readingScope !== null && sameTranscriptAttachScope(readingScope, scopeKey);
  const extracting = extractingScope !== null && sameTranscriptAttachScope(extractingScope, scopeKey);
  const attachMatches = attach.variables !== undefined && sameTranscriptAttachScope(attach.variables.scopeKey, scopeKey);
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
    setReadingScope(null);
    setExtractingScope(null);
    if (inputRef.current) {
      inputRef.current.value = '';
      if (focusInput) inputRef.current.focus();
    }
  }

  function clearInput() {
    if (inputRef.current) inputRef.current.value = '';
  }

  function submit() {
    if (picked === null || submitLockRef.current || attach.isPending || reading || extracting || attachSuccess) return;
    submitLockRef.current = true;
    attach.mutate({ meetingId, scopeKey, file: picked });
  }

  async function pick(file: File | null) {
    const targetScope = scopeKey;
    const seq = (pickSeq.current += 1);
    abortRef.current?.abort();
    abortRef.current = null;
    attach.reset();
    setPickedState(null);
    setProblemState(null);
    setExtractingScope(null);
    if (file === null) {
      setReadingScope(null);
      return;
    }
    const unsupported = unsupportedDocumentProblem(file.name);
    if (unsupported !== null) {
      setReadingScope(null);
      setProblemState({ scopeKey: targetScope, problem: unsupported });
      clearInput();
      return;
    }
    const defaultSpeaker = locale === 'vi' ? 'Người nói' : 'Speaker';
    let read: Awaited<ReturnType<typeof readTranscriptFile>>;
    if (needsServerTranscriptExtract(file.name)) {
      const sizeProblem = checkDocxTranscriptSize(file);
      if (sizeProblem !== null) {
        setReadingScope(null);
        setProblemState({ scopeKey: targetScope, problem: sizeProblem });
        clearInput();
        return;
      }
      const controller = new AbortController();
      abortRef.current = controller;
      setReadingScope(targetScope);
      setExtractingScope(targetScope);
      try {
        const extracted = await extractMeetingTranscriptDocx(file, { signal: controller.signal });
        if (!mountedRef.current || seq !== pickSeq.current || !sameTranscriptAttachScope(targetScope, latestScopeRef.current)) return;
        read = parseExtractedTranscriptText(file.name, extracted.text, defaultSpeaker);
      } catch (error) {
        if (!mountedRef.current || seq !== pickSeq.current || controller.signal.aborted || !sameTranscriptAttachScope(targetScope, latestScopeRef.current)) {
          return;
        }
        read = { ok: false, problem: transcriptExtractProblemOf(error) };
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    } else {
      setReadingScope(targetScope);
      try {
        read = await readTranscriptFile(file, defaultSpeaker);
        if (!mountedRef.current || seq !== pickSeq.current || !sameTranscriptAttachScope(targetScope, latestScopeRef.current)) return;
      } catch {
        read = { ok: false, problem: 'read' };
      }
    }
    if (!mountedRef.current || seq !== pickSeq.current || !sameTranscriptAttachScope(targetScope, latestScopeRef.current)) return;
    setReadingScope(null);
    setExtractingScope(null);
    if (read.ok) setPickedState({ scopeKey: targetScope, file: read.file, rawBytes: safeTranscriptFileBytes(file.size) });
    else {
      setProblemState({ scopeKey: targetScope, problem: read.problem });
      clearInput();
    }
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
          className="max-md:min-h-11"
          aria-describedby={`${inputId}-hint${problem !== null ? ` ${inputId}-error` : ''}`}
          aria-invalid={problem !== null}
          aria-busy={reading || extracting || attachPending}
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
        {reading && !extracting && (
          <p className="text-xs text-muted-foreground" data-testid="transcript-attach-reading">
            {t('form.transcriptFileReading')}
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
      {attachError && <ErrorText id={`${inputId}-attach-error`}>{errorMessage(attachError)}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          loading={attachPending}
          disabled={reading || extracting || attachPending || picked === null || attachSuccess}
          aria-describedby={attachError ? `${inputId}-attach-error` : undefined}
          onClick={submit}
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
