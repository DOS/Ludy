// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37D Slice 3 (#11783): Web & mobile-web Voice-to-Note quick capture dialog with live Web Speech
// dictation (vi-VN / en-US), manual/paste transcript fallback, 0ms deterministic note draft, optional
// on-demand metered @Vy structuring via api.notes.proposeFromTranscript (zero auto-spend on mount;
// deterministic fallback when AI is off/paused/over-budget/forbidden), ProposalSurface + CoworkerAttribution,
// org/cache-epoch/session staleness fencing, and explicit Save (create with stable idempotencyKey) or Append.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  NOTE_TRANSCRIPT_MAX_BYTES,
  NOTE_TRANSCRIPT_MAX_CHARS,
  isRealCalendarDate,
  zonedDate,
  type NoteTranscriptActionItemProposal,
  type NoteTranscriptProposeResult,
  type NoteVisibility,
  type NoteVyStatus,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import {
  buildClientTranscriptProposalPreview,
  measureUtf8Bytes,
  resolveTranscriptIdempotencyKey,
  type TranscriptIdempotencyEntry,
  type TranscriptLanguage,
} from '../../lib/note-transcript-import.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { toast } from '../../lib/toast.ts';
import {
  createVoiceSpeechSession,
  isVoiceSpeechSupported,
  voiceSpeechLocaleFor,
  type VoiceSpeechLocale,
  type VoiceSpeechSession,
  type VoiceSpeechState,
} from '../../lib/voice-speech.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { refreshNotes } from '../notes-panel.tsx';
import { VoiceMicIcon } from '../projects/voice-mic-icon.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

function filterNotebooksForVisibility(
  notebooks: readonly NotebookSummary[],
  visibility: NoteVisibility,
): NotebookSummary[] {
  if (visibility === 'org') {
    return notebooks.filter((nb) => nb.visibility === 'org');
  }
  return notebooks.filter((nb) => nb.visibility === 'org' || nb.mine);
}

export interface VoiceCaptureActiveNote {
  id: string;
  title: string;
  revision: number;
  body: string;
  editable: boolean;
  tainted?: boolean | undefined;
}

export interface NoteVoiceCaptureSavedResult {
  mode: 'create' | 'append';
  noteId: string;
  visibility: NoteVisibility;
  notebookId: string | null;
}

export interface NoteVoiceCaptureDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  notebooks: readonly NotebookSummary[];
  defaultNotebookId?: string | null | undefined;
  activeNote?: VoiceCaptureActiveNote | null | undefined;
  beforeAppend?: (() => Promise<void>) | undefined;
  onSaved?: ((result: NoteVoiceCaptureSavedResult) => void) | undefined;
}

type VoiceSaveMode = 'create' | 'append';
type VoiceBlockedReason = 'off' | 'noModel' | 'forbidden' | 'paused' | 'budget';

interface AiProvenanceState {
  title: boolean;
  body: boolean;
}

interface AppendAttemptState {
  signature: string;
  baseRevision: number;
  combinedBody: string;
  appendChunk: string;
  baseChunkOccurrences: number;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function resolveVoiceBlockedReason(
  status: NoteVyStatus | undefined,
  aiStatus: AiAvailabilityStatus,
): VoiceBlockedReason | null {
  if (status && !status.available) {
    if (status.reason === 'off' && aiStatus === 'off') return 'noModel';
    return status.reason ?? 'off';
  }
  if (aiStatus === 'off') return 'noModel';
  if (aiStatus === 'budgetStop') return 'budget';
  return null;
}

function normalizeVoiceFallbackKey(
  reason: string | null,
):
  | 'off'
  | 'noModel'
  | 'paused'
  | 'budget'
  | 'forbidden'
  | 'busy'
  | 'empty'
  | 'transcriptTooLong'
  | 'malformed'
  | 'unavailable' {
  switch (reason) {
    case 'off':
    case 'noModel':
    case 'paused':
    case 'budget':
    case 'forbidden':
    case 'busy':
    case 'empty':
    case 'malformed':
      return reason;
    case 'transcript_too_long':
      return 'transcriptTooLong';
    default:
      return 'unavailable';
  }
}

function isBrowserOnline(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') {
    return true;
  }
  return navigator.onLine;
}

function sliceSurrogateSafe(raw: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (raw.length <= maxLength) return raw;
  let end = maxLength;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function cleanSingleLine(raw: string): string {
  return raw
    .replace(/\u2014/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveVoiceTitleHint(rawTranscript: string, language: TranscriptLanguage): string {
  const cleaned = cleanSingleLine(rawTranscript);
  if (!cleaned) {
    return language === 'en' ? 'Voice note' : 'Ghi chú giọng nói';
  }
  const firstClause = cleaned.split(/[.!?;\n]/)[0]?.trim() ?? cleaned;
  const candidate = firstClause.length >= 4 ? firstClause : cleaned;
  const maxTitleHint = Math.min(NOTE_TITLE_MAX, 72);
  if (candidate.length <= maxTitleHint) return candidate;
  const sliced = sliceSurrogateSafe(candidate, maxTitleHint).trimEnd();
  const lastSpace = sliced.lastIndexOf(' ');
  return lastSpace >= 16 ? sliced.slice(0, lastSpace).trimEnd() : sliced;
}

/** Returns newly appended trailing speech ONLY when the transcript strictly grew at the end; otherwise null. */
export function extractTranscriptDelta(previousTranscript: string, currentTranscript: string): string | null {
  const prev = previousTranscript.trim();
  const curr = currentTranscript.trim();
  if (!curr) return null;
  if (!prev) return curr;
  if (!curr.startsWith(prev)) return null;
  const tail = curr.slice(prev.length).trim();
  return tail.length > 0 ? tail : null;
}

/** Formats a deterministic or @Vy-structured voice capture into clean Markdown. */
export function formatVoiceNoteMarkdown(params: {
  summary: string;
  bullets: readonly string[];
  decisions: readonly string[];
  actionItems: readonly NoteTranscriptActionItemProposal[];
  rawTranscript: string;
  language: TranscriptLanguage;
  fromAi: boolean;
}): string {
  const isEn = params.language === 'en';
  const summaryTrim = cleanSingleLine(params.summary);
  const cleanBullets = params.bullets.map(cleanSingleLine).filter(Boolean);
  const cleanDecisions = params.decisions.map(cleanSingleLine).filter(Boolean);
  const cleanActions: string[] = [];
  for (const item of params.actionItems) {
    const title = cleanSingleLine(item.title);
    if (!title) continue;
    const speaker = item.speaker ? cleanSingleLine(item.speaker).replace(/[[\]]/g, '') : '';
    const dueRaw = item.dueOn ? cleanSingleLine(item.dueOn) : '';
    const due = isRealCalendarDate(dueRaw) ? dueRaw : '';
    const prefix = speaker ? `[${speaker}] ` : '';
    const suffix = due ? ` (${due})` : '';
    cleanActions.push(`- [ ] ${prefix}${title}${suffix}`);
  }

  const sections: string[] = [];
  if (!params.fromAi) {
    // Deterministic mode always preserves 100% of the raw transcript without clipping to 300 chars.
    const rawTrim = params.rawTranscript.replace(/\u2014/g, ' ').trim();
    const hasExtractedExtras = cleanDecisions.length > 0 || cleanActions.length > 0;
    if (!hasExtractedExtras) {
      if (rawTrim) sections.push(rawTrim);
      else if (summaryTrim) sections.push(summaryTrim);
    } else {
      if (rawTrim) {
        sections.push(`${isEn ? '## Transcript' : '## Nội dung ghi âm'}\n${rawTrim}`);
      }
      if (cleanDecisions.length > 0) {
        sections.push(
          `${isEn ? '## Decisions' : '## Quyết định'}\n${cleanDecisions.map((d) => `- ${d}`).join('\n')}`,
        );
      }
      if (cleanActions.length > 0) {
        sections.push(
          `${isEn ? '## Action items' : '## Công việc cần làm'}\n${cleanActions.join('\n')}`,
        );
      }
    }
    return sections.join('\n\n');
  }

  if (summaryTrim) {
    sections.push(`${isEn ? '## Summary' : '## Tóm tắt'}\n${summaryTrim}`);
  }
  if (cleanBullets.length > 0) {
    sections.push(
      `${isEn ? '## Key points' : '## Nội dung chính'}\n${cleanBullets.map((b) => `- ${b}`).join('\n')}`,
    );
  }
  if (cleanDecisions.length > 0) {
    sections.push(
      `${isEn ? '## Decisions' : '## Quyết định'}\n${cleanDecisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }
  if (cleanActions.length > 0) {
    sections.push(
      `${isEn ? '## Action items' : '## Công việc cần làm'}\n${cleanActions.join('\n')}`,
    );
  }

  const full = sections.join('\n\n');
  if (full.length <= NOTE_BODY_MAX) return full;
  return `${sliceSurrogateSafe(full, NOTE_BODY_MAX - 3).trimEnd()}...`;
}

export interface DeterministicVoiceDraft {
  title: string;
  body: string;
  summary: string;
  bullets: string[];
  decisions: string[];
  actionItems: NoteTranscriptActionItemProposal[];
}

/** 0ms deterministic note draft from spoken or pasted text (zero AI calls). */
export function buildVoiceNoteDeterministicDraft(
  transcript: string,
  language: TranscriptLanguage,
  todayIso: string,
): DeterministicVoiceDraft {
  const trimmed = transcript.trim();
  if (!trimmed) {
    return { title: '', body: '', summary: '', bullets: [], decisions: [], actionItems: [] };
  }
  const titleHint = deriveVoiceTitleHint(trimmed, language);
  const preview = buildClientTranscriptProposalPreview({
    transcript: trimmed,
    titleHint,
    format: 'txt',
    today: todayIso,
    language,
  });
  const body = formatVoiceNoteMarkdown({
    summary: preview.summary,
    bullets: preview.bullets,
    decisions: preview.decisions,
    actionItems: preview.actionItems,
    rawTranscript: trimmed,
    language,
    fromAi: false,
  });
  return {
    title: preview.title,
    body,
    summary: preview.summary,
    bullets: preview.bullets,
    decisions: preview.decisions,
    actionItems: preview.actionItems,
  };
}

export function NoteVoiceCaptureDialog({
  open,
  onOpenChange,
  slug,
  notebooks,
  defaultNotebookId = null,
  activeNote = null,
  beforeAppend,
  onSaved,
}: NoteVoiceCaptureDialogProps) {
  const t = useTranslations('notes.voiceCapture');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const rawLocale = useLocale();
  const uiLanguage: TranscriptLanguage = rawLocale.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const idPrefix = useId();
  const fallbackBannerId = useId();

  // Read-only AI status check only (ZERO auto-spend on mount).
  const statusQuery = useQuery({
    ...orpc.notes.proposeFromTranscriptStatus.queryOptions({ input: {} }),
    enabled: open,
    retry: false,
  });
  const ai = useAiAvailability('notes', { enabled: open });

  const [speechLang, setSpeechLang] = useState<VoiceSpeechLocale>(() => voiceSpeechLocaleFor(uiLanguage));
  const captureLanguage: TranscriptLanguage = speechLang === 'en-US' ? 'en' : 'vi';
  const [speechState, setSpeechState] = useState<VoiceSpeechState>(() =>
    isVoiceSpeechSupported() ? 'idle' : 'unsupported',
  );
  const [rawTranscript, setRawTranscript] = useState('');
  const [interimText, setInterimText] = useState('');

  // Track AI provenance independently per field so editing + transcript changes can never strip taint.
  const [aiProvenance, setAiProvenance] = useState<AiProvenanceState>({ title: false, body: false });
  const aiProvenanceRef = useRef<AiProvenanceState>(aiProvenance);
  aiProvenanceRef.current = aiProvenance;
  const hasAiContent = aiProvenance.title || aiProvenance.body;
  const source: 'deterministic' | 'ai' = hasAiContent ? 'ai' : 'deterministic';

  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [decisionCount, setDecisionCount] = useState(0);
  const [actionItemCount, setActionItemCount] = useState(0);
  const [draftOutOfSync, setDraftOutOfSync] = useState(false);
  const draftOutOfSyncRef = useRef(false);
  draftOutOfSyncRef.current = draftOutOfSync;

  const canAppendActive = Boolean(activeNote && activeNote.editable);
  const activeNoteIsTainted = Boolean(activeNote?.tainted);
  const canAppendCurrentDraft = canAppendActive && !hasAiContent && !activeNoteIsTainted;
  const [saveMode, setSaveMode] = useState<VoiceSaveMode>('create');
  const [visibility, setVisibility] = useState<NoteVisibility>('private');
  const [notebookId, setNotebookId] = useState('');
  const [notebookWarning, setNotebookWarning] = useState<string | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const [structureError, setStructureError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const sessionRef = useRef<VoiceSpeechSession | null>(null);
  const activeSessionRef = useRef(0);
  const draftVersionRef = useRef(0);
  const titleDirtyRef = useRef(false);
  const bodyDirtyRef = useRef(false);
  const transcriptAtBodySyncRef = useRef('');
  const rawTranscriptRef = useRef('');
  rawTranscriptRef.current = rawTranscript;
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const wasOpenRef = useRef(false);
  const prevSlugRef = useRef(slug);
  const submittingRef = useRef(false);
  const noteCreateKeyRef = useRef<TranscriptIdempotencyEntry | null>(null);
  const appendAttemptRef = useRef<AppendAttemptState | null>(null);
  const transcriptRef = useRef<HTMLTextAreaElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  const updateAiProvenance = (next: AiProvenanceState) => {
    aiProvenanceRef.current = next;
    setAiProvenance(next);
  };

  const applyDeterministicDraft = (nextTranscript: string, lang: TranscriptLanguage) => {
    const trimmed = nextTranscript.trim();
    const prevProv = aiProvenanceRef.current;
    // Preserve both hand-edited fields and unedited @Vy-structured fields across transcript changes;
    // only an explicit "Replace draft from transcript" action clears AI provenance and overwrites them.
    const retainTitle = titleDirtyRef.current || prevProv.title;
    const retainBody = bodyDirtyRef.current || prevProv.body;
    updateAiProvenance({
      title: retainTitle ? prevProv.title : false,
      body: retainBody ? prevProv.body : false,
    });

    if (!trimmed) {
      setFallbackReason(null);
      if (!retainBody) {
        setDecisionCount(0);
        setActionItemCount(0);
        setBody('');
        transcriptAtBodySyncRef.current = '';
        setDraftOutOfSync(false);
      } else {
        setDraftOutOfSync(transcriptAtBodySyncRef.current.trim().length > 0);
      }
      if (!retainTitle) setTitle('');
      return;
    }

    const todayIso = zonedDate(browserTimeZone(), Date.now());
    const draft = buildVoiceNoteDeterministicDraft(trimmed, lang, todayIso);
    setFallbackReason(null);
    if (!retainTitle) {
      setTitle(draft.title);
    }
    if (!retainBody) {
      setBody(draft.body);
      setDecisionCount(draft.decisions.length);
      setActionItemCount(draft.actionItems.length);
      transcriptAtBodySyncRef.current = nextTranscript;
      setDraftOutOfSync(false);
    } else if (trimmed !== transcriptAtBodySyncRef.current.trim()) {
      setDraftOutOfSync(true);
    }
  };

  const applyDeterministicRef = useRef(applyDeterministicDraft);
  applyDeterministicRef.current = applyDeterministicDraft;

  const proposeMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (vars: {
      sessionId: number;
      draftVersion: number;
      originSlug: string;
      originEpoch: number;
      transcript: string;
      titleHint: string;
      language: TranscriptLanguage;
    }) => {
      const res = await clientForOrg(vars.originSlug).notes.proposeFromTranscript({
        transcript: vars.transcript,
        titleHint: vars.titleHint,
        format: 'txt',
        timeZone: browserTimeZone(),
        language: vars.language,
      });
      return { res, ...vars };
    },
    onSuccess: ({
      res,
      sessionId,
      draftVersion,
      originSlug,
      originEpoch,
      transcript,
      language,
    }: {
      res: NoteTranscriptProposeResult;
      sessionId: number;
      draftVersion: number;
      originSlug: string;
      originEpoch: number;
      transcript: string;
      language: TranscriptLanguage;
    }) => {
      if (
        sessionId !== activeSessionRef.current ||
        !isSameOrgContext(originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      // Keep user's existing draft & edits intact on deterministic fallback.
      if (res.source === 'deterministic') {
        setFallbackReason(res.fallbackReason ?? 'unavailable');
        setStructureError(null);
        return;
      }
      if (draftVersion !== draftVersionRef.current) return;
      const formattedBody = formatVoiceNoteMarkdown({
        summary: res.proposal.summary,
        bullets: res.proposal.bullets,
        decisions: res.proposal.decisions,
        actionItems: res.proposal.actionItems,
        rawTranscript: transcript,
        language,
        fromAi: true,
      });
      updateAiProvenance({ title: true, body: true });
      setFallbackReason(null);
      setTitle(res.proposal.title);
      setBody(formattedBody);
      setDecisionCount(res.proposal.decisions.length);
      setActionItemCount(res.proposal.actionItems.length);
      titleDirtyRef.current = false;
      bodyDirtyRef.current = false;
      transcriptAtBodySyncRef.current = transcript;
      setDraftOutOfSync(false);
      noteCreateKeyRef.current = null;
      appendAttemptRef.current = null;
      setStructureError(null);
      setValidationError(null);
    },
    onError: (err: unknown, vars) => {
      if (
        vars.sessionId !== activeSessionRef.current ||
        !isSameOrgContext(vars.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== vars.originEpoch
      ) {
        return;
      }
      setStructureError(errorMessage(err));
    },
  });

  const saveMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (vars: {
      sessionId: number;
      originSlug: string;
      originEpoch: number;
      mode: VoiceSaveMode;
      payloadTitle: string;
      payloadBody: string;
      payloadTags: string[];
      payloadVisibility: NoteVisibility;
      payloadTainted: boolean;
      payloadNotebookId: string | null;
      targetActiveNoteId: string | null;
    }) => {
      const api = clientForOrg(vars.originSlug);
      const isStale = () =>
        vars.sessionId !== activeSessionRef.current ||
        !isSameOrgContext(vars.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== vars.originEpoch;

      if (vars.mode === 'append' && vars.targetActiveNoteId && !vars.payloadTainted) {
        if (beforeAppend) {
          await beforeAppend();
        }
        if (isStale()) {
          return { ...vars, aborted: true as const, noteId: vars.targetActiveNoteId };
        }
        const latest = await api.notes.get({ noteId: vars.targetActiveNoteId });
        if (isStale()) {
          return { ...vars, aborted: true as const, noteId: vars.targetActiveNoteId };
        }
        if (latest.tainted) {
          throw new Error('APPEND_TAINTED_NOTE');
        }

        const attemptSignature = JSON.stringify({
          sessionId: vars.sessionId,
          slug: vars.originSlug,
          noteId: vars.targetActiveNoteId,
          title: vars.payloadTitle,
          body: vars.payloadBody,
        });
        const prevAttempt = appendAttemptRef.current;
        // Treat retry as already committed ONLY when the exact combined body matches OR a strictly new
        // occurrence of appendChunk appeared after baseRevision (never fooled by pre-existing text + tag bump).
        if (
          prevAttempt &&
          prevAttempt.signature === attemptSignature &&
          latest.revision > prevAttempt.baseRevision &&
          (latest.body === prevAttempt.combinedBody ||
            countOccurrences(latest.body, prevAttempt.appendChunk) > prevAttempt.baseChunkOccurrences)
        ) {
          return { ...vars, aborted: false as const, noteId: vars.targetActiveNoteId };
        }

        const heading = vars.payloadTitle ? `## ${vars.payloadTitle}\n\n` : '';
        const appendChunk = `${heading}${vars.payloadBody}`;
        const existing = latest.body.trimEnd();
        const combinedBody = existing ? `${existing}\n\n---\n\n${appendChunk}` : appendChunk;
        if (combinedBody.length > NOTE_BODY_MAX) {
          throw new Error('APPEND_BODY_TOO_LONG');
        }
        appendAttemptRef.current = {
          signature: attemptSignature,
          baseRevision: latest.revision,
          combinedBody,
          appendChunk,
          baseChunkOccurrences: countOccurrences(latest.body, appendChunk),
        };
        await api.notes.update({
          noteId: vars.targetActiveNoteId,
          revision: latest.revision,
          body: combinedBody,
        });
        return { ...vars, aborted: false as const, noteId: vars.targetActiveNoteId };
      }

      const keyState = resolveTranscriptIdempotencyKey(
        noteCreateKeyRef.current,
        JSON.stringify({
          sessionId: vars.sessionId,
          slug: vars.originSlug,
          title: vars.payloadTitle,
          body: vars.payloadBody,
          tags: vars.payloadTags,
          visibility: vars.payloadVisibility,
          tainted: vars.payloadTainted,
          notebookId: vars.payloadNotebookId,
        }),
      );
      noteCreateKeyRef.current = keyState;

      const written = await api.notes.create({
        title: vars.payloadTitle,
        body: vars.payloadBody,
        tags: vars.payloadTags,
        visibility: vars.payloadVisibility,
        tainted: vars.payloadTainted,
        idempotencyKey: keyState.key,
        ...(vars.payloadNotebookId ? { notebookId: vars.payloadNotebookId } : {}),
      });
      return { ...vars, aborted: false as const, noteId: written.noteId };
    },
    onSuccess: async (res) => {
      if (
        res.aborted ||
        !isSameOrgContext(res.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== res.originEpoch
      ) {
        return;
      }
      await refreshNotes();
      if (
        !isSameOrgContext(res.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== res.originEpoch
      ) {
        return;
      }
      toast(res.mode === 'append' ? t('appendedToast') : t('createdToast', { title: res.payloadTitle }), 'success');
      if (res.sessionId === activeSessionRef.current) {
        noteCreateKeyRef.current = null;
        appendAttemptRef.current = null;
        onOpenChange(false);
        onSaved?.({
          mode: res.mode,
          noteId: res.noteId,
          visibility: res.payloadVisibility,
          notebookId: res.payloadNotebookId,
        });
      }
    },
    onError: (err: unknown, vars) => {
      if (
        vars.sessionId !== activeSessionRef.current ||
        !isSameOrgContext(vars.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== vars.originEpoch
      ) {
        return;
      }
      if (err instanceof Error && err.message === 'APPEND_BODY_TOO_LONG') {
        setSaveError(t('errors.appendBodyTooLong'));
        return;
      }
      if (err instanceof Error && err.message === 'APPEND_TAINTED_NOTE') {
        setSaveMode('create');
        setSaveError(t('appendDisabledForTaintedNote'));
        return;
      }
      setSaveError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (vars.sessionId === activeSessionRef.current) {
        submittingRef.current = false;
      }
    },
  });

  const resetPropose = proposeMutation.reset;
  const resetSave = saveMutation.reset;

  // Reset all state & dispose speech recognition on open, close, or org switch.
  useEffect(() => {
    const slugChanged = prevSlugRef.current !== slug;
    prevSlugRef.current = slug;
    if ((open && !wasOpenRef.current) || (open && slugChanged)) {
      activeSessionRef.current += 1;
      draftVersionRef.current = 0;
      titleDirtyRef.current = false;
      bodyDirtyRef.current = false;
      transcriptAtBodySyncRef.current = '';
      submittingRef.current = false;
      noteCreateKeyRef.current = null;
      appendAttemptRef.current = null;
      sessionRef.current?.dispose();
      sessionRef.current = null;

      setSpeechLang(voiceSpeechLocaleFor(uiLanguage));
      setSpeechState(isVoiceSpeechSupported() ? 'idle' : 'unsupported');
      setRawTranscript('');
      setInterimText('');
      updateAiProvenance({ title: false, body: false });
      setFallbackReason(null);
      setTitle('');
      setBody('');
      setDecisionCount(0);
      setActionItemCount(0);
      setDraftOutOfSync(false);
      setSaveMode('create');
      setVisibility('private');
      const compatible = filterNotebooksForVisibility(notebooks, 'private');
      const initialNb =
        defaultNotebookId && compatible.some((nb) => nb.id === defaultNotebookId) ? defaultNotebookId : '';
      setNotebookId(initialNb);
      setNotebookWarning(null);
      setConfirmDiscardOpen(false);
      setStructureError(null);
      setValidationError(null);
      setSaveError(null);
      setSubmitAttempted(false);
      resetPropose();
      resetSave();
    } else if (!open && (wasOpenRef.current || slugChanged)) {
      activeSessionRef.current += 1;
      submittingRef.current = false;
      sessionRef.current?.dispose();
      sessionRef.current = null;
      setSpeechState(isVoiceSpeechSupported() ? 'idle' : 'unsupported');
      setInterimText('');
    }
    wasOpenRef.current = open;
  }, [open, slug, uiLanguage, notebooks, defaultNotebookId, resetPropose, resetSave]);

  // If the active note becomes unavailable or draft gains AI provenance, fall back cleanly to create mode.
  useEffect(() => {
    if (!canAppendCurrentDraft && saveMode === 'append') {
      setSaveMode('create');
    }
  }, [canAppendCurrentDraft, saveMode]);

  // Dispose Web Speech recognition and fence any in-flight callbacks cleanly on unmount.
  useEffect(() => {
    return () => {
      activeSessionRef.current += 1;
      submittingRef.current = false;
      sessionRef.current?.dispose();
      sessionRef.current = null;
    };
  }, []);

  const compatibleNotebooks = useMemo(
    () => filterNotebooksForVisibility(notebooks, visibility),
    [notebooks, visibility],
  );
  const effectiveNotebookId = useMemo(
    () => (compatibleNotebooks.some((nb) => nb.id === notebookId) ? notebookId : ''),
    [compatibleNotebooks, notebookId],
  );

  const blockedReason = useMemo(
    () => resolveVoiceBlockedReason(statusQuery.data, ai.status),
    [statusQuery.data, ai.status],
  );
  const resetOnLabel = statusQuery.data?.resetOn
    ? f.date(`${statusQuery.data.resetOn}T00:00:00Z`)
    : ai.resetAt
      ? f.date(ai.resetAt)
      : null;
  const blockedText = useMemo(() => {
    if (blockedReason === null) return null;
    if (blockedReason === 'budget') {
      return resetOnLabel ? t('fallback.budgetDate', { resetOn: resetOnLabel }) : t('fallback.budget');
    }
    return t(`fallback.${blockedReason}`);
  }, [blockedReason, resetOnLabel, t]);

  const fallbackBannerMessage = useMemo(() => {
    if (blockedText !== null) return blockedText;
    if (fallbackReason !== null) {
      const key = normalizeVoiceFallbackKey(fallbackReason);
      if (key === 'budget' && resetOnLabel) {
        return t('fallback.budgetDate', { resetOn: resetOnLabel });
      }
      return t(`fallback.${key}`);
    }
    return null;
  }, [blockedText, fallbackReason, resetOnLabel, t]);

  const rawByteCount = useMemo(() => (open ? measureUtf8Bytes(rawTranscript) : 0), [open, rawTranscript]);
  const isTranscriptOverLimit =
    rawByteCount > NOTE_TRANSCRIPT_MAX_BYTES || rawTranscript.length > NOTE_TRANSCRIPT_MAX_CHARS;
  const isBodyOverLimit = body.length > NOTE_BODY_MAX;
  const isListening = speechState === 'listening';
  const isStructuring = proposeMutation.isPending;
  const isSaving = saveMutation.isPending;
  const isBusy = isStructuring || isSaving;

  const speechStatusText =
    speechState === 'listening'
      ? t('statusListening')
      : speechState === 'unsupported'
        ? t('statusUnsupported')
        : speechState === 'permission_denied'
          ? t('statusPermissionDenied')
          : speechState === 'no_speech'
            ? t('statusNoSpeech')
            : speechState === 'network'
              ? t('statusNetwork')
              : speechState === 'error'
                ? t('statusError')
                : null;

  const handleToggleDictation = () => {
    if (isBusy) return;
    setValidationError(null);
    setSaveError(null);
    if (speechState === 'listening') {
      sessionRef.current?.stop();
      return;
    }
    if (!isVoiceSpeechSupported()) {
      setSpeechState('unsupported');
      return;
    }
    sessionRef.current?.dispose();
    const langAtStart = speechLang;
    const captureLangAtStart: TranscriptLanguage = langAtStart === 'en-US' ? 'en' : 'vi';
    const session = createVoiceSpeechSession({
      lang: langAtStart,
      continuous: true,
      interimResults: true,
      initialTranscript: rawTranscript,
      onStateChange: (nextState) => {
        setSpeechState(nextState);
        if (nextState !== 'listening') {
          setInterimText('');
        }
      },
      onTranscript: ({ combinedTranscript, interimTranscript }) => {
        draftVersionRef.current += 1;
        noteCreateKeyRef.current = null;
        appendAttemptRef.current = null;
        setInterimText(interimTranscript);
        setRawTranscript(combinedTranscript);
        setStructureError(null);
        applyDeterministicRef.current(combinedTranscript, captureLangAtStart);
      },
    });
    sessionRef.current = session;
    session.start(rawTranscript);
  };

  const handleTranscriptChange = (nextRaw: string) => {
    if (isListening || isBusy) return;
    draftVersionRef.current += 1;
    noteCreateKeyRef.current = null;
    appendAttemptRef.current = null;
    setRawTranscript(nextRaw);
    setStructureError(null);
    setValidationError(null);
    setSaveError(null);
    applyDeterministicRef.current(nextRaw, captureLanguage);
  };

  const handleSyncAppendNewSpeech = () => {
    if (isListening || isBusy) return;
    const delta = extractTranscriptDelta(transcriptAtBodySyncRef.current, rawTranscript);
    if (!delta) return;
    const existing = body.trimEnd();
    const merged = existing ? `${existing}\n\n${delta}` : delta;
    setBody(merged);
    bodyDirtyRef.current = true;
    transcriptAtBodySyncRef.current = rawTranscript;
    draftVersionRef.current += 1;
    noteCreateKeyRef.current = null;
    appendAttemptRef.current = null;
    setDraftOutOfSync(false);
    setValidationError(null);
  };

  const handleSyncReplaceFromTranscript = () => {
    if (isListening || isBusy) return;
    titleDirtyRef.current = false;
    bodyDirtyRef.current = false;
    updateAiProvenance({ title: false, body: false });
    draftVersionRef.current += 1;
    noteCreateKeyRef.current = null;
    appendAttemptRef.current = null;
    applyDeterministicRef.current(rawTranscript, captureLanguage);
    setDraftOutOfSync(false);
    setValidationError(null);
  };

  const handleSyncKeepManualEdits = () => {
    if (isListening || isBusy) return;
    transcriptAtBodySyncRef.current = rawTranscript;
    setDraftOutOfSync(false);
  };

  const handleSpeechLangChange = (nextLang: VoiceSpeechLocale) => {
    if (speechLang === nextLang || isListening || isBusy) return;
    const nextCaptureLang: TranscriptLanguage = nextLang === 'en-US' ? 'en' : 'vi';
    draftVersionRef.current += 1;
    noteCreateKeyRef.current = null;
    appendAttemptRef.current = null;
    setSpeechLang(nextLang);
    setStructureError(null);
    if (rawTranscript.trim().length > 0 && !hasAiContent) {
      applyDeterministicRef.current(rawTranscript, nextCaptureLang);
    }
  };

  const handleStructureWithVy = () => {
    if (isListening || isBusy) return;
    setStructureError(null);
    setValidationError(null);
    const trimmed = rawTranscript.trim();
    if (trimmed.length === 0) {
      setValidationError(t('errors.emptyTranscript'));
      transcriptRef.current?.focus();
      return;
    }
    if (isTranscriptOverLimit) {
      setValidationError(t('errors.transcriptTooLong'));
      transcriptRef.current?.focus();
      return;
    }
    if (!isBrowserOnline()) {
      setStructureError(t('errors.offline'));
      return;
    }
    const hint = title.trim() || deriveVoiceTitleHint(trimmed, captureLanguage);
    proposeMutation.mutate({
      sessionId: activeSessionRef.current,
      draftVersion: draftVersionRef.current,
      originSlug: slug,
      originEpoch: getCacheEpoch(queryClient),
      transcript: trimmed,
      titleHint: sliceSurrogateSafe(hint, NOTE_TITLE_MAX),
      language: captureLanguage,
    });
  };

  const handleVisibilityChange = (nextVis: NoteVisibility) => {
    if (isBusy) return;
    setVisibility(nextVis);
    setValidationError(null);
    noteCreateKeyRef.current = null;
    const nextCompatible = filterNotebooksForVisibility(notebooks, nextVis);
    if (notebookId && !nextCompatible.some((nb) => nb.id === notebookId)) {
      setNotebookId('');
      setNotebookWarning(t('orgNotePrivateNotebookCleared'));
    } else {
      setNotebookWarning(null);
    }
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submittingRef.current || isBusy || isListening || draftOutOfSync) return;
    setSubmitAttempted(true);
    setValidationError(null);
    setSaveError(null);

    if (isTranscriptOverLimit) {
      setValidationError(t('errors.transcriptTooLong'));
      transcriptRef.current?.focus();
      return;
    }

    const cleanTitle = title.trim();
    const cleanBody = body.trim() || rawTranscript.trim();

    if (!cleanBody) {
      setValidationError(t('errors.emptyTranscript'));
      transcriptRef.current?.focus();
      return;
    }

    const effectiveMode: VoiceSaveMode = saveMode === 'append' && canAppendCurrentDraft ? 'append' : 'create';
    if (effectiveMode === 'create' && !cleanTitle) {
      setValidationError(t('errors.titleRequired'));
      titleInputRef.current?.focus();
      return;
    }

    if (cleanBody.length > NOTE_BODY_MAX) {
      setValidationError(t('errors.bodyTooLong'));
      return;
    }

    if (!isBrowserOnline()) {
      setSaveError(t('errors.offline'));
      return;
    }

    setConfirmDiscardOpen(false);
    submittingRef.current = true;
    saveMutation.mutate({
      sessionId: activeSessionRef.current,
      originSlug: slug,
      originEpoch: getCacheEpoch(queryClient),
      mode: effectiveMode,
      payloadTitle: sliceSurrogateSafe(cleanTitle, NOTE_TITLE_MAX),
      payloadBody: cleanBody,
      payloadTags: [captureLanguage === 'en' ? 'voice' : 'giong-noi'],
      payloadVisibility: visibility,
      payloadTainted: hasAiContent,
      payloadNotebookId: effectiveNotebookId || null,
      targetActiveNoteId: effectiveMode === 'append' && activeNote ? activeNote.id : null,
    });
  };

  const hasUnsavedDraft = isListening || rawTranscript.trim().length > 0 || body.trim().length > 0;
  const pendingAppendDelta = draftOutOfSync
    ? extractTranscriptDelta(transcriptAtBodySyncRef.current, rawTranscript)
    : null;

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (isSaving) return;
      if (hasUnsavedDraft) {
        setConfirmDiscardOpen(true);
        return;
      }
      setConfirmDiscardOpen(false);
    }
    onOpenChange(nextOpen);
  };

  const canSave =
    !isListening &&
    !isBusy &&
    !draftOutOfSync &&
    !isTranscriptOverLimit &&
    !isBodyOverLimit &&
    (body.trim().length > 0 || rawTranscript.trim().length > 0) &&
    ((saveMode === 'append' && canAppendCurrentDraft) || title.trim().length > 0);

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={tCommon('close')}
        data-testid="note-voice-capture-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="min-w-0 space-y-4 text-sm">
          {/* 1. Live Web Speech dictation bar + language selector + editable transcript fallback */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant={isListening ? 'destructive' : 'default'}
                disabled={speechState === 'unsupported' || isBusy}
                aria-pressed={isListening}
                onClick={handleToggleDictation}
                data-testid="note-voice-record-btn"
                className="min-h-11 flex-1 gap-2"
              >
                <VoiceMicIcon />
                <span>{isListening ? t('stopDictation') : t('startDictation')}</span>
              </Button>

              <div
                className="flex items-center gap-1 rounded-md border border-border p-0.5"
                role="group"
                aria-label={t('languageLabel')}
              >
                <Button
                  type="button"
                  size="sm"
                  variant={speechLang === 'vi-VN' ? 'secondary' : 'ghost'}
                  disabled={isListening || isBusy}
                  aria-pressed={speechLang === 'vi-VN'}
                  onClick={() => handleSpeechLangChange('vi-VN')}
                  data-testid="note-voice-lang-vi"
                  className="min-h-11 px-2.5 text-xs md:min-h-9"
                >
                  VI
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={speechLang === 'en-US' ? 'secondary' : 'ghost'}
                  disabled={isListening || isBusy}
                  aria-pressed={speechLang === 'en-US'}
                  onClick={() => handleSpeechLangChange('en-US')}
                  data-testid="note-voice-lang-en"
                  className="min-h-11 px-2.5 text-xs md:min-h-9"
                >
                  EN
                </Button>
              </div>
            </div>

            {speechStatusText && (
              <p
                role={
                  speechState === 'permission_denied' || speechState === 'network' || speechState === 'error'
                    ? 'alert'
                    : 'status'
                }
                aria-live="polite"
                data-testid="note-voice-speech-status"
                className={cn(
                  'rounded-md border px-3 py-2 text-xs font-medium',
                  speechState === 'listening'
                    ? 'border-primary/40 bg-primary/10 text-foreground'
                    : speechState === 'unsupported' || speechState === 'no_speech'
                      ? 'border-warning/40 bg-warning/10 text-warning'
                      : 'border-destructive/40 bg-destructive/10 text-destructive',
                )}
              >
                {speechStatusText}
              </p>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={`${idPrefix}-transcript`} className="text-xs font-medium text-foreground">
                  {t('transcriptLabel')}
                </Label>
                <span
                  className={
                    isTranscriptOverLimit
                      ? 'text-xs font-medium text-destructive tabular-nums'
                      : 'text-xs text-subtle-foreground tabular-nums'
                  }
                  data-testid="note-voice-char-count"
                >
                  {rawTranscript.length}/{NOTE_TRANSCRIPT_MAX_CHARS}
                </span>
              </div>
              <Textarea
                ref={transcriptRef}
                id={`${idPrefix}-transcript`}
                rows={4}
                value={rawTranscript}
                readOnly={isListening || isBusy}
                aria-invalid={isTranscriptOverLimit || undefined}
                onChange={(e) => handleTranscriptChange(e.target.value)}
                placeholder={t('transcriptPlaceholder')}
                data-testid="note-voice-transcript"
              />
              {interimText && (
                <p
                  className="text-xs italic text-muted-foreground"
                  aria-live="polite"
                  data-testid="note-voice-interim"
                >
                  {interimText}
                </p>
              )}
            </div>

            {/* Explicit on-demand @Vy structuring trigger (ZERO auto-spend on mount; focusable when blocked) */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                loading={isStructuring}
                blockedReason={blockedText}
                {...(fallbackBannerMessage !== null ? { blockedReasonId: fallbackBannerId } : {})}
                disabled={
                  isListening ||
                  isSaving ||
                  (blockedText === null && (rawTranscript.trim().length === 0 || isTranscriptOverLimit))
                }
                onClick={handleStructureWithVy}
                className="min-h-11 gap-1.5 md:min-h-9"
                data-testid="note-voice-vy-btn"
              >
                <ProjectIcon name="sparkles" className="size-3.5" />
                <span>{isStructuring ? t('structuringWithVy') : t('structureWithVy')}</span>
              </AiActionButton>
              <span className="text-xs text-muted-foreground">{t('manualConfirmHint')}</span>
            </div>

            {fallbackBannerMessage !== null && (
              <div
                id={fallbackBannerId}
                role="status"
                data-testid="note-voice-fallback-banner"
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              >
                {fallbackBannerMessage}
              </div>
            )}
            {structureError !== null && (
              <Alert
                variant="destructive"
                className="border-destructive/30 bg-destructive/10"
                data-testid="note-voice-vy-error"
              >
                <AlertDescription>{structureError}</AlertDescription>
              </Alert>
            )}
          </div>

          {/* 2. Editable Draft Preview inside ProposalSurface + CoworkerAttribution */}
          <ProposalSurface
            proposed={hasAiContent}
            className="min-w-0 space-y-3"
            data-testid="note-voice-proposal-surface"
            data-source={source}
          >
            <CoworkerAttribution
              coworker="gm"
              title={hasAiContent ? t('proposalTitleAi') : t('proposalTitleDeterministic')}
              badgeLabel={hasAiContent ? t('aiBadge') : t('deterministicBadge')}
              badgeVariant={hasAiContent ? 'proposal' : 'secondary'}
              tag={hasAiContent ? 'ai' : null}
              source={hasAiContent ? t('proposalSourceAi') : t('proposalSourceDeterministic')}
              labelTestId="note-voice-coworker-label"
              badgeTestId="note-voice-source-badge"
              sourceTestId="note-voice-source-desc"
            />

            {draftOutOfSync && (
              <div
                role="status"
                aria-live="polite"
                data-testid="note-voice-sync-banner"
                className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
              >
                <p className="font-medium">{t('syncBannerTitle')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  {pendingAppendDelta !== null && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={isListening || isBusy}
                      onClick={handleSyncAppendNewSpeech}
                      data-testid="note-voice-sync-append-btn"
                      className="min-h-11 text-xs md:min-h-9"
                    >
                      {t('syncAppendBtn')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isListening || isBusy}
                    onClick={handleSyncReplaceFromTranscript}
                    data-testid="note-voice-sync-replace-btn"
                    className="min-h-11 text-xs md:min-h-9"
                  >
                    {t('syncReplaceBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isListening || isBusy}
                    onClick={handleSyncKeepManualEdits}
                    data-testid="note-voice-sync-keep-btn"
                    className="min-h-11 text-xs md:min-h-9"
                  >
                    {t('syncKeepBtn')}
                  </Button>
                </div>
              </div>
            )}

            {(decisionCount > 0 || actionItemCount > 0) && (
              <div className="flex flex-wrap items-center gap-1.5" data-testid="note-voice-summary-chips">
                {decisionCount > 0 && (
                  <Badge variant="outline" className="text-xs">
                    {t('decisionsCountChip', { count: decisionCount })}
                  </Badge>
                )}
                {actionItemCount > 0 && (
                  <Badge variant="outline" className="text-xs">
                    {t('actionsCountChip', { count: actionItemCount })}
                  </Badge>
                )}
              </div>
            )}

            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-title`} className="text-xs font-medium text-foreground">
                  {saveMode === 'append' ? t('sectionHeadingLabel') : t('titleLabel')}
                </Label>
                <Input
                  ref={titleInputRef}
                  id={`${idPrefix}-title`}
                  value={title}
                  maxLength={NOTE_TITLE_MAX}
                  required={saveMode === 'create'}
                  disabled={isBusy || isListening}
                  placeholder={t('titlePlaceholder')}
                  aria-invalid={(submitAttempted && saveMode === 'create' && title.trim().length === 0) || undefined}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    draftVersionRef.current += 1;
                    titleDirtyRef.current = nextVal.trim().length > 0;
                    noteCreateKeyRef.current = null;
                    appendAttemptRef.current = null;
                    setTitle(nextVal);
                    setValidationError(null);
                  }}
                  className="min-h-11 md:min-h-9"
                  data-testid="note-voice-title-input"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-body`} className="text-xs font-medium text-foreground">
                  {t('bodyLabel')}
                </Label>
                <Textarea
                  id={`${idPrefix}-body`}
                  rows={6}
                  value={body}
                  disabled={isBusy || isListening}
                  aria-invalid={isBodyOverLimit || undefined}
                  placeholder={t('bodyPlaceholder')}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    draftVersionRef.current += 1;
                    // Capture sync baseline only on clean -> dirty transition while in sync; never clear an active out-of-sync warning.
                    if (!bodyDirtyRef.current && !draftOutOfSyncRef.current) {
                      transcriptAtBodySyncRef.current = rawTranscriptRef.current;
                    }
                    bodyDirtyRef.current = nextVal.trim().length > 0;
                    noteCreateKeyRef.current = null;
                    appendAttemptRef.current = null;
                    setBody(nextVal);
                    setValidationError(null);
                  }}
                  data-testid="note-voice-body-input"
                />
              </div>
            </div>
          </ProposalSurface>

          {/* 3. Destination: Create new note (default private + notebook) or Append to active note */}
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
            {canAppendActive && activeNote && (
              <div className="space-y-1.5">
                <Label className="text-xs font-medium text-foreground">{t('saveModeLabel')}</Label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="group" aria-label={t('saveModeLabel')}>
                  <Button
                    type="button"
                    size="sm"
                    variant={saveMode === 'create' ? 'default' : 'outline'}
                    aria-pressed={saveMode === 'create'}
                    disabled={isBusy}
                    onClick={() => {
                      setSaveMode('create');
                      setValidationError(null);
                      setSaveError(null);
                    }}
                    data-testid="note-voice-mode-create"
                    className="min-h-11 text-xs md:min-h-9"
                  >
                    {t('saveModeCreate')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={saveMode === 'append' ? 'default' : 'outline'}
                    aria-pressed={saveMode === 'append'}
                    disabled={isBusy || !canAppendCurrentDraft}
                    onClick={() => {
                      if (!canAppendCurrentDraft) return;
                      setSaveMode('append');
                      setValidationError(null);
                      setSaveError(null);
                    }}
                    data-testid="note-voice-mode-append"
                    className="min-h-11 text-xs md:min-h-9"
                  >
                    {t('saveModeAppend')}
                  </Button>
                </div>
                {(hasAiContent || activeNoteIsTainted) && (
                  <p role="status" className="text-xs text-muted-foreground" data-testid="note-voice-append-ai-notice">
                    {hasAiContent ? t('appendDisabledForAi') : t('appendDisabledForTaintedNote')}
                  </p>
                )}
                {saveMode === 'append' && canAppendCurrentDraft && (
                  <p className="text-xs text-muted-foreground" data-testid="note-voice-append-target">
                    {t('appendTargetHint', { title: activeNote.title })}
                  </p>
                )}
              </div>
            )}

            {saveMode === 'create' && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-visibility`} className="text-xs font-medium text-foreground">
                    {t('visibilityLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-visibility`}
                    value={visibility}
                    disabled={isBusy}
                    onChange={(e) => handleVisibilityChange(e.target.value as NoteVisibility)}
                    className="min-h-11 w-full md:min-h-9"
                    data-testid="note-voice-visibility-select"
                  >
                    <NativeSelectOption value="private">{t('visibilityPrivate')}</NativeSelectOption>
                    <NativeSelectOption value="org">{t('visibilityOrg')}</NativeSelectOption>
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-notebook`} className="text-xs font-medium text-foreground">
                    {t('notebookLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-notebook`}
                    value={effectiveNotebookId}
                    disabled={isBusy}
                    onChange={(e) => {
                      noteCreateKeyRef.current = null;
                      setNotebookId(e.target.value);
                      setNotebookWarning(null);
                    }}
                    className="min-h-11 w-full md:min-h-9"
                    data-testid="note-voice-notebook-select"
                  >
                    <NativeSelectOption value="">{t('unfiledNotebookOption')}</NativeSelectOption>
                    {compatibleNotebooks.map((nb) => (
                      <NativeSelectOption key={nb.id} value={nb.id}>
                        {nb.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
            )}

            {notebookWarning !== null && (
              <p role="status" className="text-xs text-muted-foreground" data-testid="note-voice-notebook-warning">
                {notebookWarning}
              </p>
            )}
          </div>

          {isTranscriptOverLimit && <ErrorText>{t('errors.transcriptTooLong')}</ErrorText>}
          {!isTranscriptOverLimit && isBodyOverLimit && <ErrorText>{t('errors.bodyTooLong')}</ErrorText>}
          {validationError !== null && <ErrorText>{validationError}</ErrorText>}
          {saveError !== null && (
            <Alert
              variant="destructive"
              className="border-destructive/30 bg-destructive/10"
              data-testid="note-voice-save-error"
            >
              <AlertDescription>{saveError}</AlertDescription>
            </Alert>
          )}

          {confirmDiscardOpen && (
            <div
              role="alert"
              data-testid="note-voice-discard-confirm"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
            >
              <p className="font-medium">{t('discardConfirmPrompt')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setConfirmDiscardOpen(false)}
                  data-testid="note-voice-discard-cancel-btn"
                  className="min-h-11 text-xs md:min-h-9"
                >
                  {t('discardCancelBtn')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={isSaving}
                  onClick={() => {
                    if (isSaving) return;
                    setConfirmDiscardOpen(false);
                    onOpenChange(false);
                  }}
                  data-testid="note-voice-discard-confirm-btn"
                  className="min-h-11 text-xs md:min-h-9"
                >
                  {t('discardConfirmBtn')}
                </Button>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={isSaving}
              onClick={() => handleDialogOpenChange(false)}
              className="min-h-11 md:min-h-9"
              data-testid="note-voice-cancel-btn"
            >
              {tCommon('cancel')}
            </Button>
            <Button
              type="submit"
              loading={isSaving}
              disabled={!canSave}
              className="min-h-11 gap-1.5 md:min-h-9"
              data-testid="note-voice-save-btn"
            >
              <ProjectIcon name="check" className="size-3.5" />
              <span>
                {isSaving
                  ? t('saving')
                  : saveMode === 'append' && canAppendCurrentDraft
                    ? t('appendButton')
                    : t('saveButton')}
              </span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
