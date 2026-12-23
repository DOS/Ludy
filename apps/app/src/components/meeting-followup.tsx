// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up email after a meeting (L3, #2590; personal note & unpublished draft #4292): the recorder of a meeting with a shared summary (or, for the recorder alone, a
// reviewed/manual unpublished draft) clicks "Soạn thư cảm ơn", picks either the structured minutes layout or a personal note prose style (optionally drafted by their own
// member-scoped Vy under meetings.followup_note), edits the text and the recipients, and sends it. Nothing is sent without that click.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  FOLLOWUP_CLOSING_MAX,
  FOLLOWUP_GREETING_MAX,
  FOLLOWUP_HINT_MAX,
  FOLLOWUP_LEAD_MAX,
  FOLLOWUP_NOTE_MAX,
  FOLLOWUP_RECIPIENTS_MAX,
  FOLLOWUP_SUBJECT_MAX,
  followupAddress,
  followupIsExternalAddress,
  type FollowupDraft,
  type FollowupNoteAnswer,
  type FollowupNoteStatus,
  type FollowupStage,
  type FollowupStyle,
  type FollowupWording,
  type MeetingLanguage,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { MeetingShareCheck } from './meeting-share-check.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { formatFollowupEmailPlainText } from '../lib/meeting-minutes-workbench.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';

const WORDING = { used: 'wording.used', off: 'wording.off', busy: 'wording.busy', budget: 'wording.budget', failed: 'wording.failed' } as const;
const NOTE_STATE = {
  used: 'noteState.used',
  none: 'noteState.none',
  off: 'noteState.off',
  busy: 'noteState.busy',
  budget: 'noteState.budget',
  failed: 'noteState.failed',
} as const;

// A draft is read fresh each time the dialog opens: the facts key must be the chosen stage's now.
const FRESH = { staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false } as const;

type ActionContext = {
  epoch: number;
  orgScope: string;
  meetingId: string;
};

function readOrgScope(): string {
  return (readLiveOrgSlug() ?? '').trim();
}

function stripUnsafeFollowupChars(value: string, preserveNewline: boolean): string {
  const normalizedInput = preserveNewline ? value.replace(/\r\n?/g, '\n') : value;
  let out = '';
  for (const ch of normalizedInput) {
    const code = ch.codePointAt(0) ?? 0;
    // Strip unpaired UTF-16 surrogates so broken code units never reach rendered UI or starter text.
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const isLineBreak = ch === '\n' || ch === '\r' || code === 0x0085 || code === 0x2028 || code === 0x2029;
    if (isLineBreak) {
      out += preserveNewline ? '\n' : ' ';
      continue;
    }
    if (ch === '\t') {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!isControl && !isBidi) {
      out += ch;
    }
  }
  return out.normalize('NFC');
}

/** Sanitizes a single-line server display string (recipient name, decision, item field) against C0/C1/bidi controls and lone surrogates. */
export function sanitizeFollowupDisplayInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeFollowupChars(value, false).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes a multiline server display string (summary, starter note prose) while preserving intentional line breaks. */
export function sanitizeFollowupDisplayMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeFollowupChars(value, true)
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim();
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function clampGraphemeSafe(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0 || text === '') return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  let out = '';
  if (GRAPHEME_SEGMENTER !== null) {
    for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
      if (out.length + segment.length > limit) break;
      out += segment;
    }
    return out;
  }
  for (const ch of text) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out;
}

function Label({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
      {children}
    </label>
  );
}

export function handleExtraAddressKeyDown(
  e: {
    key: string;
    keyCode?: number | undefined;
    nativeEvent: { isComposing?: boolean | undefined; keyCode?: number | undefined };
    preventDefault: () => void;
  },
  onSubmit: () => void,
): void {
  if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    onSubmit();
  }
}

export function buildPersonalNoteStarter(draft: FollowupDraft): string {
  const greeting = sanitizeFollowupDisplayInline(draft.words.greeting);
  const lead = sanitizeFollowupDisplayMultiline(draft.words.lead);
  const summary = sanitizeFollowupDisplayMultiline(draft.facts.summary);
  const closing = sanitizeFollowupDisplayMultiline(draft.words.closing);
  const parts: string[] = [greeting, '', lead];
  if (summary !== '') {
    parts.push('', summary);
  }
  const bullets = [
    ...draft.facts.decisions.map((d) => sanitizeFollowupDisplayInline(d)).filter((d) => d !== '').map((d) => `- ${d}`),
    ...draft.facts.items.map((item) => sanitizeFollowupDisplayInline(item.title)).filter((title) => title !== '').map((title) => `- ${title}`),
  ];
  if (bullets.length > 0) {
    parts.push('', ...bullets);
  }
  parts.push('', closing);
  return clampGraphemeSafe(parts.join('\n').normalize('NFC'), FOLLOWUP_NOTE_MAX);
}

export function FollowupForm({
  draft,
  noteStatus = null,
  noteStatusPending = false,
  noteStatusError = null,
  onRetryNoteStatus,
  retryingNoteStatus = false,
  reloading = false,
  initialStyle = 'structured',
  versionLanguage,
  bilingual = false,
  onStageChange,
  onVersionLanguageChange,
  onBilingualChange,
  onStyleChange,
  onSent,
  onReload,
  idPrefix = '',
}: {
  draft: FollowupDraft;
  noteStatus?: FollowupNoteStatus | null | undefined;
  noteStatusPending?: boolean | undefined;
  noteStatusError?: unknown;
  onRetryNoteStatus?: (() => Promise<unknown> | void) | undefined;
  retryingNoteStatus?: boolean | undefined;
  reloading?: boolean | undefined;
  initialStyle?: FollowupStyle | undefined;
  versionLanguage?: MeetingLanguage | undefined;
  bilingual?: boolean | undefined;
  onStageChange?: ((stage: FollowupStage) => void) | undefined;
  onVersionLanguageChange?: ((language: MeetingLanguage | undefined) => void) | undefined;
  onBilingualChange?: ((on: boolean) => void) | undefined;
  onStyleChange?: ((style: FollowupStyle) => void) | undefined;
  onSent: (queued: number) => void;
  onReload?: (() => Promise<unknown> | void) | undefined;
  idPrefix?: string | undefined;
}) {
  const t = useTranslations('meetings.followup');
  const tt = useTranslations('meetings.translationTargets');
  const reactId = useId();
  const safeAutoPrefix = `${reactId.replace(/[^A-Za-z0-9_-]/g, '') || 'followup'}-`;
  const fieldPrefix = idPrefix !== '' ? idPrefix : safeAutoPrefix;
  const subjectId = `${fieldPrefix}followup-subject`;
  const greetingId = `${fieldPrefix}followup-greeting`;
  const leadId = `${fieldPrefix}followup-lead`;
  const closingId = `${fieldPrefix}followup-closing`;
  const noteBodyId = `${fieldPrefix}followup-note-body`;
  const extraAddressErrorId = `${fieldPrefix}followup-extra-error`;

  const effectiveStage: FollowupStage = draft.stage ?? 'published';
  const availableVersions = (draft.availableVersions ?? []).filter((v): v is MeetingLanguage => v === 'vi' || v === 'en');
  const effectiveBilingual = effectiveStage === 'published' && availableVersions.length > 0 && (bilingual || draft.bilingual === true);
  const effectiveVersionLanguage: MeetingLanguage | undefined =
    !effectiveBilingual && effectiveStage === 'published' && versionLanguage && availableVersions.includes(versionLanguage) ? versionLanguage : undefined;
  const versionNames: Record<MeetingLanguage, string> = { vi: tt('names.vi'), en: tt('names.en') };
  const [style, setStyle] = useState<FollowupStyle>(effectiveBilingual ? 'structured' : initialStyle);
  const [subject, setSubject] = useState(draft.words.subject);
  const [greeting, setGreeting] = useState(draft.words.greeting);
  const [lead, setLead] = useState(draft.words.lead);
  const [closing, setClosing] = useState(draft.words.closing);
  const [fromVy, setFromVy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [hint, setHint] = useState('');
  const [before, setBefore] = useState<{ lead: string; closing: string } | null>(null);

  const [noteBody, setNoteBody] = useState(() => buildPersonalNoteStarter(draft));
  const [noteHint, setNoteHint] = useState('');
  const [noteFromVy, setNoteFromVy] = useState(false);
  const [noteReviewed, setNoteReviewed] = useState(false);
  const [noteBefore, setNoteBefore] = useState<string | null>(null);

  const [confirmUnpublished, setConfirmUnpublished] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(draft.recipients.filter((r) => !r.alreadySent).map((r) => r.email)));
  const [extra, setExtra] = useState<string[]>([]);
  const [extraText, setExtraText] = useState('');
  const [extraError, setExtraError] = useState(false);
  const [confirmed, setConfirmed] = useState<Set<string>>(() => new Set());
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  // A suggested reader on a domain outside the org (or on free mail) needs the same tick as a typed outsider (#12169): the server flags it, and the send refuses it without the tick. A contact linked to the meeting is labelled the same
  // way and needs none.
  const external = new Set(draft.recipients.filter((r) => r.external === true).map((r) => r.email));
  const flagged = new Set(draft.recipients.filter((r) => r.external === true && r.kind === 'attendee').map((r) => r.email));
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  // One key per version of the form: a double click or a retry of the same send is the same request, and any edit is a new one.
  const key = useRef<string>(crypto.randomUUID());
  const mountedRef = useRef(true);
  // Incremented only when the form's meeting scope changes (not on unmount) so an in-flight send can still report
  // confirmation to its parent if the user closes the dialog mid-send, while still fencing cross-meeting/org callbacks.
  const scopeEpochRef = useRef(0);
  const draftMeetingIdRef = useRef(draft.meetingId);
  draftMeetingIdRef.current = draft.meetingId;
  const leadRef = useRef(lead);
  leadRef.current = lead;
  const closingRef = useRef(closing);
  closingRef.current = closing;
  const noteBodyRef = useRef(noteBody);
  noteBodyRef.current = noteBody;
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  const sendLockRef = useRef(false);
  const aiLockRef = useRef(false);
  const reloadLockRef = useRef(false);
  const noteStatusRetryLockRef = useRef(false);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyFeedback = () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const prevMeetingIdRef = useRef(draft.meetingId);
  useEffect(() => {
    if (prevMeetingIdRef.current !== draft.meetingId) {
      prevMeetingIdRef.current = draft.meetingId;
      scopeEpochRef.current += 1;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopyState('idle');
    }
  }, [draft.meetingId]);

  const isStaleScope = (ctx: ActionContext | undefined): boolean =>
    !ctx ||
    scopeEpochRef.current !== ctx.epoch ||
    draftMeetingIdRef.current !== ctx.meetingId ||
    readOrgScope() !== ctx.orgScope;

  const isStaleFormAction = (ctx: ActionContext | undefined): boolean =>
    !mountedRef.current || isStaleScope(ctx);

  // A new version of the mail: a new key, and the refusal of the old one (its repeat ask, a stale reload) no longer stands for the edited mail.
  const touch = () => {
    key.current = crypto.randomUUID();
    clearCopyFeedback();
    send.reset();
  };
  // The repeat tick answers the server's ALREADY_SENT: it rotates the key but keeps that refusal on screen, or the tick would hide itself.
  const rotateKey = () => {
    key.current = crypto.randomUUID();
    clearCopyFeedback();
  };

  const wording = useMutation({
    mutationFn: (_ctx: ActionContext) =>
      orpc.meetings.followup.wording.call({
        meetingId: draft.meetingId,
        stage: effectiveStage,
        ...(effectiveVersionLanguage ? { versionLanguage: effectiveVersionLanguage } : {}),
        ...(hint.trim() ? { hint: hint.trim() } : {}),
      }),
    onSuccess: (answer: FollowupWording, ctx: ActionContext) => {
      if (isStaleFormAction(ctx)) return;
      if (!answer.words) return;
      // The words before Vy's first text: Undo goes back to these, never to an earlier Vy text that would lose its review tick.
      const snapshotLead = leadRef.current;
      const snapshotClosing = closingRef.current;
      setBefore((b) => b ?? { lead: snapshotLead, closing: snapshotClosing });
      setLead(answer.words.lead);
      setClosing(answer.words.closing);
      // Vy's words are the model's until the recorder says they read them.
      setFromVy(true);
      setReviewed(false);
      touch();
    },
    onSettled: () => {
      aiLockRef.current = false;
    },
  });

  const generateNote = useMutation({
    mutationFn: (_ctx: ActionContext) =>
      orpc.meetings.followup.note.call({
        meetingId: draft.meetingId,
        stage: effectiveStage,
        ...(effectiveVersionLanguage ? { versionLanguage: effectiveVersionLanguage } : {}),
        ...(noteHint.trim() ? { hint: noteHint.trim() } : {}),
      }),
    onSuccess: (answer: FollowupNoteAnswer, ctx: ActionContext) => {
      if (isStaleFormAction(ctx)) return;
      if (answer.ai !== 'used' || answer.note === null) return;
      const snapshotNoteBody = noteBodyRef.current;
      setNoteBefore((b) => b ?? snapshotNoteBody);
      setNoteBody(answer.note);
      setNoteFromVy(true);
      setNoteReviewed(false);
      touch();
    },
    onSettled: () => {
      aiLockRef.current = false;
    },
  });

  const send = useMutation({
    mutationFn: (_ctx: ActionContext) =>
      orpc.meetings.followup.send.call({
        meetingId: draft.meetingId,
        style,
        stage: effectiveStage,
        ...(effectiveBilingual && style === 'structured'
          ? { bilingual: true }
          : effectiveVersionLanguage
            ? { versionLanguage: effectiveVersionLanguage }
            : {}),
        factsKey: draft.factsKey,
        subject,
        ...(style === 'personal_note'
          ? {
              body: noteBody,
              fromVy: noteFromVy,
              reviewed: noteReviewed,
            }
          : {
              greeting,
              lead,
              closing,
              fromVy,
              reviewed,
            }),
        confirmUnpublished: effectiveStage === 'draft' ? confirmUnpublished : false,
        recipients: [...chosen],
        confirmedOutsiders: [...new Set([...extra, ...flagged])].filter((a) => chosen.has(a) && confirmed.has(a)),
        confirmRepeat,
        idempotencyKey: key.current,
      }),
    onSuccess: (sent, ctx: ActionContext) => {
      // Do not drop send confirmation if only the form unmounted (e.g. closing the dialog or switching tabs mid-send);
      // fence on meeting/org scope here and let the owning host (MeetingFollowup) fence on its own mount/scope.
      if (isStaleScope(ctx)) return;
      onSentRef.current(sent.queued);
    },
    onSettled: () => {
      sendLockRef.current = false;
    },
  });

  const suggested = new Set(draft.recipients.map((r) => r.email));
  const addExtra = () => {
    if (locked || sendLockRef.current || aiLockRef.current) return;
    const address = followupAddress(extraText);
    if (address === null) {
      setExtraError(true);
      return;
    }
    setExtraError(false);
    // Enforce FOLLOWUP_RECIPIENTS_MAX consistently across suggested, new outsider, and re-entered outsider branches.
    if (suggested.has(address)) {
      if (chosen.has(address)) {
        setExtraText('');
        return;
      }
      if (chosen.size >= FOLLOWUP_RECIPIENTS_MAX) return;
      setExtraText('');
      touch();
      setChosen((c) => (c.has(address) || c.size >= FOLLOWUP_RECIPIENTS_MAX ? c : new Set(c).add(address)));
      return;
    }
    if (!extra.includes(address)) {
      if (chosen.size >= FOLLOWUP_RECIPIENTS_MAX) return;
      // Keep extra bounded to FOLLOWUP_RECIPIENTS_MAX while allowing replacement of an unticked outsider if the user mistyped one.
      const evicted = extra.length >= FOLLOWUP_RECIPIENTS_MAX ? (extra.find((item) => !chosen.has(item)) ?? null) : null;
      if (extra.length >= FOLLOWUP_RECIPIENTS_MAX && evicted === null) return;
      setExtraText('');
      touch();
      setExtra((e) => {
        if (e.includes(address)) return e;
        if (e.length >= FOLLOWUP_RECIPIENTS_MAX) {
          if (evicted === null) return e;
          const idx = e.indexOf(evicted);
          if (idx === -1) return e;
          return [...e.slice(0, idx), ...e.slice(idx + 1), address];
        }
        return [...e, address];
      });
      if (evicted !== null) {
        setConfirmed((c) => {
          if (!c.has(evicted)) return c;
          const next = new Set(c);
          next.delete(evicted);
          return next;
        });
      }
      setChosen((c) => (c.has(address) || c.size >= FOLLOWUP_RECIPIENTS_MAX ? c : new Set(c).add(address)));
      return;
    }
    // An outsider added before and unticked: entering it again ticks it again, within the recipient cap.
    if (chosen.has(address)) {
      setExtraText('');
      return;
    }
    if (chosen.size >= FOLLOWUP_RECIPIENTS_MAX) return;
    setExtraText('');
    touch();
    setChosen((c) => (c.has(address) || c.size >= FOLLOWUP_RECIPIENTS_MAX ? c : new Set(c).add(address)));
  };
  const toggle = (address: string, on: boolean) => {
    if (locked || sendLockRef.current || aiLockRef.current) return;
    if (on && (chosen.has(address) || chosen.size >= FOLLOWUP_RECIPIENTS_MAX)) return;
    touch();
    setChosen((c) => {
      if (on && (c.has(address) || c.size >= FOLLOWUP_RECIPIENTS_MAX)) return c;
      const next = new Set(c);
      if (on) next.add(address);
      else next.delete(address);
      return next;
    });
  };
  const tick = (address: string, on: boolean) => {
    if (locked || sendLockRef.current || aiLockRef.current) return;
    touch();
    setConfirmed((c) => {
      const next = new Set(c);
      if (on) next.add(address);
      else next.delete(address);
      return next;
    });
  };

  const picked = [...chosen];
  const outsiders = picked.filter((a) => !suggested.has(a) || flagged.has(a));
  const repeats = draft.recipients.filter((r) => r.alreadySent && chosen.has(r.email));
  const sendCode = (send.error as { code?: string } | null)?.code;
  // The tick also shows when the server says an address (one the recorder added) already got the mail.
  const askRepeat = repeats.length > 0 || sendCode === 'ALREADY_SENT';
  const activeReviewBlocked = style === 'personal_note' ? noteFromVy && !noteReviewed : fromVy && !reviewed;
  const activeTextEmpty =
    style === 'personal_note'
      ? subject.trim() === '' || noteBody.trim() === ''
      : subject.trim() === '' || lead.trim() === '' || closing.trim() === '' || greeting.trim() === '';
  const blocked =
    picked.length === 0 ||
    picked.length > FOLLOWUP_RECIPIENTS_MAX ||
    draft.sendsLeft === 0 ||
    (effectiveStage === 'draft' && !confirmUnpublished) ||
    activeReviewBlocked ||
    outsiders.some((a) => !confirmed.has(a)) ||
    (askRepeat && !confirmRepeat) ||
    activeTextEmpty;

  const busyAi = wording.isPending || generateNote.isPending;
  // While a send is in flight its recipients and key must not change, and while Vy writes the text she replaces must not be edited (her answer would drop the edit).
  const locked = send.isPending || busyAi;
  const showRepeat = askRepeat || confirmRepeat;
  const emailPlainText = formatFollowupEmailPlainText({
    style,
    lang: draft.lang,
    subject,
    greeting,
    lead,
    closing,
    noteBody,
    facts: draft.facts,
    secondary: draft.secondary,
    taintedUnreviewed: activeReviewBlocked,
  });
  const handleCopyEmail = () => {
    if (emailPlainText === '' || busyAi || aiLockRef.current || activeReviewBlocked) return;
    const seq = ++copySeqRef.current;
    void copyPlainText(emailPlainText, typeof navigator === 'undefined' ? undefined : navigator.clipboard).then((ok) => {
      if (!mountedRef.current || copySeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopyState(ok ? 'copied' : 'failed');
      if (ok) {
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          setCopyState('idle');
          copyTimerRef.current = null;
        }, 2500);
      }
    });
  };
  const hasNoteStatusError = noteStatusError !== null && noteStatusError !== undefined;
  const noteAiOff = !hasNoteStatusError && noteStatus !== null && !noteStatus.enabled && noteStatus.reason === 'off';
  const noteAiDisabledReason =
    !hasNoteStatusError &&
    noteStatus !== null &&
    !noteStatus.enabled &&
    (noteStatus.reason === 'budget' || noteStatus.reason === 'paused' || noteStatus.reason === 'forbidden')
      ? noteStatus.reason
      : null;
  const noteAiBlocked =
    hasNoteStatusError ||
    noteStatusPending ||
    noteAiDisabledReason !== null ||
    (noteStatus !== null && !noteStatus.enabled);

  const handleReloadClick = () => {
    if (!onReload || locked || reloading || sendLockRef.current || aiLockRef.current || reloadLockRef.current) return;
    reloadLockRef.current = true;
    let pending: unknown;
    try {
      pending = onReload();
    } catch {
      reloadLockRef.current = false;
      return;
    }
    void Promise.resolve(pending)
      .catch(() => undefined)
      .finally(() => {
        reloadLockRef.current = false;
      });
  };

  const handleRetryNoteStatusClick = () => {
    if (!onRetryNoteStatus || locked || retryingNoteStatus || sendLockRef.current || aiLockRef.current || noteStatusRetryLockRef.current) return;
    noteStatusRetryLockRef.current = true;
    let pending: unknown;
    try {
      pending = onRetryNoteStatus();
    } catch {
      noteStatusRetryLockRef.current = false;
      return;
    }
    void Promise.resolve(pending)
      .catch(() => undefined)
      .finally(() => {
        noteStatusRetryLockRef.current = false;
      });
  };

  const primarySummary = sanitizeFollowupDisplayMultiline(draft.facts.summary);
  const primaryDecisions = draft.facts.decisions.map((d) => sanitizeFollowupDisplayInline(d)).filter((d) => d !== '');
  const primaryItems = draft.facts.items
    .map((item) => ({
      title: sanitizeFollowupDisplayInline(item.title),
      who: sanitizeFollowupDisplayInline(item.who),
      when: sanitizeFollowupDisplayInline(item.when),
    }))
    .filter((item) => item.title !== '');
  const secondarySummary = draft.secondary ? sanitizeFollowupDisplayMultiline(draft.secondary.facts.summary) : '';
  const secondaryDecisions = draft.secondary
    ? draft.secondary.facts.decisions.map((d) => sanitizeFollowupDisplayInline(d)).filter((d) => d !== '')
    : [];
  const secondaryItems = draft.secondary
    ? draft.secondary.facts.items
        .map((item) => ({
          title: sanitizeFollowupDisplayInline(item.title),
          who: sanitizeFollowupDisplayInline(item.who),
          when: sanitizeFollowupDisplayInline(item.when),
        }))
        .filter((item) => item.title !== '')
    : [];

  // The minutes the text rests on, shown beside the words in both layouts (the structured mail repeats them, the personal note does not, and its panel says so): the recorder who ticks "I have read it" has them in view to compare names, figures, dates and negations (#7189).
  const factsPanel = (note: string) => (
    <div className="space-y-1">
      <h4 className="text-xs font-medium text-muted-foreground">{t('factsTitle')}</h4>
      <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm" data-testid="followup-facts">
        {primarySummary && <p className="whitespace-pre-wrap">{primarySummary}</p>}
        {primaryDecisions.length > 0 && (
          <div>
            <p className="text-xs font-medium text-muted-foreground">{t('decisions')}</p>
            <ul className="list-disc space-y-1 pl-5">
              {primaryDecisions.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          </div>
        )}
        {primaryItems.length > 0 && (
          <div>
            <p className="text-xs font-medium text-muted-foreground">{t('items')}</p>
            <ul className="list-disc space-y-1 pl-5">
              {primaryItems.map((item, i) => (
                <li key={i}>
                  {item.title}
                  {item.who ? `, ${t('owner')}: ${item.who}` : ''}
                  {item.when ? `, ${t('due')}: ${item.when}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {draft.secondary && (
        <div className="space-y-1">
          <h4 className="text-xs font-medium text-muted-foreground">{t('secondaryFactsTitle', { language: versionNames[draft.secondary.lang] })}</h4>
          <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm" lang={draft.secondary.lang} data-testid="followup-facts-secondary">
            {secondarySummary && <p className="whitespace-pre-wrap">{secondarySummary}</p>}
            {secondaryDecisions.length > 0 && (
              <div>
                <p className="text-xs font-medium text-muted-foreground">{t('decisions')}</p>
                <ul className="list-disc space-y-1 pl-5">
                  {secondaryDecisions.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              </div>
            )}
            {secondaryItems.length > 0 && (
              <div>
                <p className="text-xs font-medium text-muted-foreground">{t('items')}</p>
                <ul className="list-disc space-y-1 pl-5">
                  {secondaryItems.map((item, i) => (
                    <li key={i}>
                      {item.title}
                      {item.who ? `, ${t('owner')}: ${item.who}` : ''}
                      {item.when ? `, ${t('due')}: ${item.when}` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{note}</p>
    </div>
  );

  return (
    <div className="space-y-4" data-testid="followup-form">
      <p className="text-xs text-muted-foreground">{t('note')}</p>

      {draft.hasPublished && draft.hasDraft && onStageChange && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('stageLabel')} data-testid="followup-stage-switch">
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            variant={effectiveStage === 'published' ? 'secondary' : 'outline'}
            aria-pressed={effectiveStage === 'published'}
            disabled={send.isPending || busyAi}
            onClick={() => {
              if (locked || sendLockRef.current || aiLockRef.current) return;
              onStageChange('published');
            }}
            data-testid="followup-stage-published"
          >
            {t('stagePublished')}
          </Button>
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            variant={effectiveStage === 'draft' ? 'secondary' : 'outline'}
            aria-pressed={effectiveStage === 'draft'}
            disabled={send.isPending || busyAi}
            onClick={() => {
              if (locked || sendLockRef.current || aiLockRef.current) return;
              onStageChange('draft');
            }}
            data-testid="followup-stage-draft"
          >
            {t('stageDraft')}
          </Button>
        </div>
      )}

      {effectiveStage === 'published' && availableVersions.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('versionLabel')} data-testid="followup-version-switch">
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            variant={!effectiveBilingual && effectiveVersionLanguage === undefined ? 'secondary' : 'outline'}
            aria-pressed={!effectiveBilingual && effectiveVersionLanguage === undefined}
            disabled={send.isPending || busyAi}
            onClick={() => {
              if (locked || sendLockRef.current || aiLockRef.current) return;
              onBilingualChange?.(false);
              onVersionLanguageChange?.(undefined);
            }}
            data-testid="followup-version-original"
          >
            {t('versionOriginal')}
          </Button>
          {availableVersions.map((lang) => (
            <Button
              key={lang}
              type="button"
              size="sm"
              className="min-h-11"
              variant={!effectiveBilingual && effectiveVersionLanguage === lang ? 'secondary' : 'outline'}
              aria-pressed={!effectiveBilingual && effectiveVersionLanguage === lang}
              lang={lang}
              disabled={send.isPending || busyAi}
              onClick={() => {
                if (locked || sendLockRef.current || aiLockRef.current) return;
                onBilingualChange?.(false);
                onVersionLanguageChange?.(lang);
              }}
              data-testid={`followup-version-${lang}`}
            >
              {versionNames[lang]}
            </Button>
          ))}
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            variant={effectiveBilingual ? 'secondary' : 'outline'}
            aria-pressed={effectiveBilingual}
            disabled={send.isPending || busyAi}
            onClick={() => {
              if (locked || sendLockRef.current || aiLockRef.current) return;
              setStyle('structured');
              onStyleChange?.('structured');
              onVersionLanguageChange?.(undefined);
              onBilingualChange?.(true);
            }}
            data-testid="followup-version-bilingual"
          >
            {t('versionBilingual')}
          </Button>
        </div>
      )}

      {effectiveStage === 'draft' && (
        <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="followup-unpublished-notice">
          <p className="text-xs text-foreground">{t('unpublishedNotice')}</p>
          <label className="flex cursor-pointer items-center gap-2 text-xs font-medium max-md:min-h-11" data-testid="followup-confirm-unpublished">
            <Checkbox
              checked={confirmUnpublished}
              disabled={locked}
              onCheckedChange={(on) => {
                if (locked || sendLockRef.current || aiLockRef.current) return;
                setConfirmUnpublished(on === true);
                touch();
              }}
            />
            <span>{t('confirmUnpublished')}</span>
          </label>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('styleLabel')} data-testid="followup-style-switch">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          variant={style === 'structured' ? 'secondary' : 'outline'}
          aria-pressed={style === 'structured'}
          disabled={send.isPending || busyAi}
          onClick={() => {
            if (locked || sendLockRef.current || aiLockRef.current) return;
            setStyle('structured');
            onStyleChange?.('structured');
            touch();
          }}
          data-testid="followup-style-structured"
        >
          {t('styleStructured')}
        </Button>
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          variant={style === 'personal_note' ? 'secondary' : 'outline'}
          aria-pressed={style === 'personal_note'}
          disabled={send.isPending || busyAi}
          onClick={() => {
            if (locked || sendLockRef.current || aiLockRef.current) return;
            setStyle('personal_note');
            onStyleChange?.('personal_note');
            if (effectiveBilingual) onBilingualChange?.(false);
            touch();
          }}
          data-testid="followup-style-personal"
        >
          {t('stylePersonalNote')}
        </Button>
      </div>

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t('wordsTitle')}</h3>
        <div className="space-y-1">
          <Label htmlFor={subjectId}>{t('subject')}</Label>
          <Input
            id={subjectId}
            className="max-md:min-h-11"
            value={subject}
            maxLength={FOLLOWUP_SUBJECT_MAX}
            disabled={locked}
            onChange={(e) => { setSubject(e.target.value); touch(); }}
            data-testid="followup-subject"
          />
        </div>

        {style === 'structured' ? (
          <>
            <div className="space-y-1">
              <Label htmlFor={greetingId}>{t('greeting')}</Label>
              <Input
                id={greetingId}
                className="max-md:min-h-11"
                value={greeting}
                maxLength={FOLLOWUP_GREETING_MAX}
                disabled={locked}
                onChange={(e) => { setGreeting(e.target.value); touch(); }}
                data-testid="followup-greeting"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={leadId}>{t('lead')}</Label>
              <Textarea
                id={leadId}
                value={lead}
                rows={3}
                maxLength={FOLLOWUP_LEAD_MAX}
                disabled={locked}
                onChange={(e) => { setLead(e.target.value); touch(); }}
                data-testid="followup-lead"
              />
            </div>
            {factsPanel(t('factsNote'))}
            <div className="space-y-1">
              <Label htmlFor={closingId}>{t('closing')}</Label>
              <Textarea
                id={closingId}
                value={closing}
                rows={2}
                maxLength={FOLLOWUP_CLOSING_MAX}
                disabled={locked}
                onChange={(e) => { setClosing(e.target.value); touch(); }}
                data-testid="followup-closing"
              />
            </div>
          </>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={noteBodyId}>{t('noteBody')}</Label>
              <span className="text-xs tabular-nums text-muted-foreground">
                {Array.from(noteBody).length} / {FOLLOWUP_NOTE_MAX}
              </span>
            </div>
            <Textarea
              id={noteBodyId}
              value={noteBody}
              rows={9}
              maxLength={FOLLOWUP_NOTE_MAX}
              disabled={locked}
              onChange={(e) => { setNoteBody(e.target.value); touch(); }}
              data-testid="followup-note-body"
            />
            <p className="text-xs text-muted-foreground">{t('noteBodyHelp')}</p>
            {factsPanel(t('factsCompare'))}
            <div className="space-y-1" data-testid="followup-footer">
              <h4 className="text-xs font-medium text-muted-foreground">{t('footerTitle')}</h4>
              <p className="rounded-md border bg-muted/30 p-3 text-xs text-muted-foreground" lang={draft.lang} data-testid="followup-footer-text">
                {t(draft.lang === 'vi' ? 'footerMail.vi' : 'footerMail.en')}
              </p>
              <p className="text-xs text-muted-foreground">{t('footerNote')}</p>
            </div>
          </div>
        )}
      </section>

      {style === 'structured' ? (
        <section className="space-y-2" data-testid="followup-vy">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={t('hint')}
              className="min-w-48 flex-1 max-md:min-h-11"
              value={hint}
              maxLength={FOLLOWUP_HINT_MAX}
              placeholder={t('hintExample')}
              disabled={send.isPending || busyAi}
              onChange={(e) => { setHint(e.target.value); wording.reset(); }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              loading={wording.isPending}
              disabled={locked}
              onClick={() => {
                if (locked || aiLockRef.current || sendLockRef.current) return;
                aiLockRef.current = true;
                wording.mutate({
                  epoch: scopeEpochRef.current,
                  orgScope: readOrgScope(),
                  meetingId: draft.meetingId,
                });
              }}
              data-testid="followup-wording"
            >
              {t('wordingButton')}
            </Button>
          </div>
          {wording.data && !isStaleFormAction(wording.variables) && (
            <p className="text-xs text-subtle-foreground" role="status" data-testid="followup-wording-state">
              {t(WORDING[wording.data.ai])}
            </p>
          )}
          {wording.error && !isStaleFormAction(wording.variables) && <ErrorText>{errorMessage(wording.error)}</ErrorText>}
          {before && wording.data?.words && !isStaleFormAction(wording.variables) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              disabled={locked}
              onClick={() => {
                if (locked || sendLockRef.current || aiLockRef.current) return;
                setLead(before.lead);
                setClosing(before.closing);
                setBefore(null);
                setFromVy(false);
                setReviewed(false);
                touch();
                wording.reset();
              }}
              data-testid="followup-wording-undo"
            >
              {t('wordingUndo')}
            </Button>
          )}
          {fromVy && (
            <label className="flex cursor-pointer items-center gap-2 text-sm max-md:min-h-11" data-testid="followup-review">
              <Checkbox
                checked={reviewed}
                disabled={locked}
                onCheckedChange={(on) => {
                  if (locked || sendLockRef.current || aiLockRef.current) return;
                  setReviewed(on === true);
                  touch();
                }}
              />
              <Badge variant="outline">{t('fromVy')}</Badge>
              <span>{t('reviewed')}</span>
            </label>
          )}
        </section>
      ) : (
        <section className="space-y-2" data-testid="followup-note-vy">
          {noteAiOff ? (
            <p className="text-xs text-muted-foreground" data-testid="followup-note-ai-off">
              {t('noteAiOff')}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label={t('hint')}
                className="min-w-48 flex-1 max-md:min-h-11"
                value={noteHint}
                maxLength={FOLLOWUP_HINT_MAX}
                placeholder={t('noteHintExample')}
                disabled={send.isPending || busyAi || noteAiBlocked}
                onChange={(e) => { setNoteHint(e.target.value); generateNote.reset(); }}
                data-testid="followup-note-hint"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                loading={generateNote.isPending}
                disabled={locked || noteAiBlocked}
                onClick={() => {
                  if (locked || noteAiBlocked || aiLockRef.current || sendLockRef.current) return;
                  aiLockRef.current = true;
                  generateNote.mutate({
                    epoch: scopeEpochRef.current,
                    orgScope: readOrgScope(),
                    meetingId: draft.meetingId,
                  });
                }}
                data-testid="followup-note-generate"
              >
                {t('noteButton')}
              </Button>
            </div>
          )}
          {hasNoteStatusError && (
            <div className="space-y-2" data-testid="followup-note-status-error">
              <ErrorText>{errorMessage(noteStatusError)}</ErrorText>
              {onRetryNoteStatus && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={retryingNoteStatus}
                  disabled={locked || retryingNoteStatus}
                  onClick={handleRetryNoteStatusClick}
                  data-testid="followup-note-status-retry"
                >
                  {t('reload')}
                </Button>
              )}
            </div>
          )}
          {noteAiDisabledReason && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="followup-note-disabled-reason">
              {t(`noteAiStatus.${noteAiDisabledReason}`)}
            </p>
          )}
          {generateNote.data && !isStaleFormAction(generateNote.variables) && (
            <p className="text-xs text-subtle-foreground" role="status" data-testid="followup-note-state">
              {t(NOTE_STATE[generateNote.data.ai])}
            </p>
          )}
          {generateNote.error && !isStaleFormAction(generateNote.variables) && <ErrorText>{errorMessage(generateNote.error)}</ErrorText>}
          {noteBefore !== null && noteFromVy && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              disabled={locked}
              onClick={() => {
                if (locked || sendLockRef.current || aiLockRef.current) return;
                setNoteBody(noteBefore);
                setNoteBefore(null);
                setNoteFromVy(false);
                setNoteReviewed(false);
                touch();
                generateNote.reset();
              }}
              data-testid="followup-note-undo"
            >
              {t('noteUndo')}
            </Button>
          )}
          {noteFromVy && (
            <label className="flex cursor-pointer items-center gap-2 text-sm max-md:min-h-11" data-testid="followup-review">
              <Checkbox
                checked={noteReviewed}
                disabled={locked}
                onCheckedChange={(on) => {
                  if (locked || sendLockRef.current || aiLockRef.current) return;
                  setNoteReviewed(on === true);
                  touch();
                }}
              />
              <Badge variant="outline">{t('fromVy')}</Badge>
              <span>{t('reviewed')}</span>
            </label>
          )}
        </section>
      )}

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t('recipientsTitle')}</h3>
        {draft.recipients.length === 0 && extra.length === 0 && (
          <p className="text-xs text-muted-foreground">{effectiveStage === 'draft' ? t('noRecipientsDraft') : t('noRecipients')}</p>
        )}
        <ul className="space-y-1 text-sm" data-testid="followup-recipients">
          {draft.recipients.map((r) => {
            const safeName = sanitizeFollowupDisplayInline(r.name);
            const safeEmail = sanitizeFollowupDisplayInline(r.email);
            return (
              <li key={r.email} className="space-y-1">
                <label className="flex cursor-pointer items-center gap-2 max-md:min-h-11">
                  <Checkbox checked={chosen.has(r.email)} disabled={locked} onCheckedChange={(on) => toggle(r.email, on === true)} />
                  <span>{safeName}</span>
                  <span className="text-xs text-muted-foreground">{safeEmail}</span>
                  {r.alreadySent && <Badge variant="outline">{t('alreadySent')}</Badge>}
                  {external.has(r.email) && <Badge variant="outline">{t('externalDomain')}</Badge>}
                </label>
                {flagged.has(r.email) && chosen.has(r.email) && (
                  <label className="flex cursor-pointer items-center gap-2 pl-6 text-xs max-md:min-h-11" data-testid="followup-external-confirm">
                    <Checkbox checked={confirmed.has(r.email)} disabled={locked} onCheckedChange={(on) => tick(r.email, on === true)} />
                    <span>{t('confirmExternal')}</span>
                  </label>
                )}
              </li>
            );
          })}
          {extra.map((address) => (
            <li key={address} className="space-y-1" data-testid="followup-outsider">
              <label className="flex cursor-pointer items-center gap-2 max-md:min-h-11">
                <Checkbox checked={chosen.has(address)} disabled={locked} onCheckedChange={(on) => toggle(address, on === true)} />
                <span className="text-xs">{address}</span>
                <Badge variant="outline">{t('outsider')}</Badge>
                {draft.internalDomains !== undefined && followupIsExternalAddress(address, draft.internalDomains) && <Badge variant="outline">{t('externalDomain')}</Badge>}
              </label>
              {chosen.has(address) && (
                <label className="flex cursor-pointer items-center gap-2 pl-6 text-xs max-md:min-h-11">
                  <Checkbox checked={confirmed.has(address)} disabled={locked} onCheckedChange={(on) => tick(address, on === true)} />
                  <span>{t('confirmOutsider')}</span>
                </label>
              )}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label={t('addAddress')}
            aria-invalid={extraError || undefined}
            aria-describedby={extraError ? extraAddressErrorId : undefined}
            className="min-w-48 flex-1 max-md:min-h-11"
            type="email"
            value={extraText}
            placeholder={t('addAddress')}
            maxLength={254}
            disabled={locked}
            onChange={(e) => { setExtraText(e.target.value); setExtraError(false); }}
            onKeyDown={(e) => handleExtraAddressKeyDown(e, () => { if (!locked) addExtra(); })}
            data-testid="followup-extra-input"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            onClick={addExtra}
            disabled={locked || extraText.trim() === ''}
            data-testid="followup-add"
          >
            {t('add')}
          </Button>
        </div>
        {extraError && <ErrorText id={extraAddressErrorId}>{t('addressInvalid')}</ErrorText>}
        {showRepeat && (
          <label className="flex cursor-pointer items-center gap-2 text-xs max-md:min-h-11" data-testid="followup-repeat">
            <Checkbox
              checked={confirmRepeat}
              disabled={locked}
              onCheckedChange={(on) => {
                if (locked || sendLockRef.current || aiLockRef.current) return;
                setConfirmRepeat(on === true);
                rotateKey();
              }}
            />
            <span>{t('confirmRepeat', { count: String(Math.max(repeats.length, 1)) })}</span>
          </label>
        )}
      </section>

      <div className="space-y-2 border-t pt-3">
        <p className="text-xs text-muted-foreground">{draft.sendsLeft === 0 ? t('limitReached') : t('sendsLeft', { count: String(draft.sendsLeft) })}</p>
        {send.error && <ErrorText>{errorMessage(send.error)}</ErrorText>}
        {sendCode === 'STALE_FOLLOWUP' && onReload && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={reloading}
            disabled={locked || reloading}
            onClick={handleReloadClick}
            data-testid="followup-reload"
          >
            {t('reload')}
          </Button>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            className="max-md:min-h-11"
            loading={send.isPending}
            disabled={blocked || locked}
            onClick={() => {
              if (blocked || locked || sendLockRef.current || aiLockRef.current) return;
              sendLockRef.current = true;
              send.mutate({
                epoch: scopeEpochRef.current,
                orgScope: readOrgScope(),
                meetingId: draft.meetingId,
              });
            }}
            data-testid="followup-send"
          >
            {t('send', { count: String(picked.length) })}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11"
            disabled={busyAi || activeReviewBlocked || emailPlainText === ''}
            onClick={handleCopyEmail}
            data-testid="followup-copy-email"
          >
            {t('copyEmail')}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="followup-copy-status">
          {copyState === 'copied' ? t('emailCopied') : copyState === 'failed' ? t('emailCopyFailed') : ''}
        </p>
      </div>
    </div>
  );
}

export function MeetingFollowup({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.followup');
  const common = useTranslations('common');
  const trimmedMeetingId = meetingId.trim();
  const orgScope = readOrgScope();
  const scopeKey = `${orgScope}:${trimmedMeetingId}`;
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<number | null>(null);
  // "Queued" and dialog state belong to the org + meeting they were opened for: switching org or meeting closes the dialog and drops "queued".
  const [scopeFor, setScopeFor] = useState(scopeKey);
  const shownScopeRef = useRef(scopeKey);
  shownScopeRef.current = scopeKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  if (scopeFor !== scopeKey) {
    setScopeFor(scopeKey);
    setDone(null);
    setOpen(false);
  }
  if (trimmedMeetingId === '') return null;
  return (
    <div className="space-y-1" data-testid="meeting-followup">
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) setDone(null);
        }}
      >
        <DialogTrigger render={<Button type="button" size="sm" variant="outline" className="max-md:min-h-11" />}>{t('open')}</DialogTrigger>
        <DialogContent closeLabel={common('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('desc')}</DialogDescription>
          </DialogHeader>
          {open && (
            <FollowupBody
              key={scopeKey}
              meetingId={trimmedMeetingId}
              onSent={(queued) => {
                // A send that ends after unmount or after another org/meeting is shown is not this scope's.
                if (!mountedRef.current || shownScopeRef.current !== scopeKey || readOrgScope() !== orgScope) return;
                setDone(queued);
                setOpen(false);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      {done !== null && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="followup-done">
          {t('queued', { count: String(done) })}
        </p>
      )}
    </div>
  );
}

/**
 * The stage to ask for after a failed load. A draft the recorder chose that was published (or removed) in another tab is gone: the default stage (published, else draft) is
 * asked for again instead of leaving the dialog on "no draft" until it is reopened (#4479).
 */
export function stageAfterLoadError(choice: FollowupStage | undefined, error: unknown): FollowupStage | undefined {
  const code = (error as { code?: string } | null)?.code;
  return choice === 'draft' && code === 'NO_DRAFT_SUMMARY' ? undefined : choice;
}

/**
 * The version language to ask for after a failed load. If the chosen published minutes version was taken down, lacks a part of the published minutes (the screen then says so) or the stage fell back to draft, reset to the original language.
 */
export function versionAfterLoadError(choice: MeetingLanguage | undefined, error: unknown): MeetingLanguage | undefined {
  const code = (error as { code?: string } | null)?.code;
  return choice !== undefined && (code === 'MINUTES_VERSION_NOT_FOUND' || code === 'MINUTES_VERSION_STAGE' || code === 'MINUTES_VERSION_INCOMPLETE' || code === 'NO_PUBLISHED_SUMMARY')
    ? undefined
    : choice;
}

/**
 * Bilingual mode after a failed load (#8238): reset to single-language original when the published translation is removed, incomplete or stage falls back to draft.
 */
export function bilingualAfterLoadError(choice: boolean, error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return choice && (code === 'MINUTES_VERSION_NOT_FOUND' || code === 'MINUTES_VERSION_STAGE' || code === 'MINUTES_VERSION_INCOMPLETE' || code === 'NO_PUBLISHED_SUMMARY')
    ? false
    : choice;
}

type FollowupBodyProps = {
  meetingId: string;
  onSent: (queued: number) => void;
  idPrefix?: string | undefined;
};

/** The choices (stage, version, bilingual, style) are one org + meeting's: another org or meeting starts from the defaults (#10008, #11376). */
export function FollowupBody(props: FollowupBodyProps) {
  const trimmedMeetingId = props.meetingId.trim();
  const orgScope = readOrgScope();
  const scopeKey = `${orgScope}:${trimmedMeetingId}`;
  return <FollowupBodyForMeeting key={scopeKey} {...props} meetingId={trimmedMeetingId} orgScope={orgScope} />;
}

function FollowupBodyForMeeting({
  meetingId,
  orgScope,
  onSent,
  idPrefix = '',
}: FollowupBodyProps & { orgScope: string }) {
  const enabled = meetingId !== '';
  const scopeKey = `${orgScope}:${meetingId}`;
  // Bumped once an asked reload has the fresh draft: the form starts again from it even when the facts key did not change (sends left, who already got it).
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [retryingNoteStatus, setRetryingNoteStatus] = useState(false);
  const [stageChoice, setStageChoice] = useState<FollowupStage | undefined>(undefined);
  const [versionChoice, setVersionChoice] = useState<MeetingLanguage | undefined>(undefined);
  const [bilingualChoice, setBilingualChoice] = useState(false);
  // Said above the form when the chosen version was refused as incomplete and the original is shown instead (#5784): never a silent switch.
  const [versionNotice, setVersionNotice] = useState<string | null>(null);
  const [style, setStyle] = useState<FollowupStyle>('structured');
  const bodyMountedRef = useRef(true);
  const bodyEpochRef = useRef(0);
  const bodyScopeRef = useRef(scopeKey);
  bodyScopeRef.current = scopeKey;
  const reloadLockRef = useRef(false);
  const noteStatusRetryLockRef = useRef(false);
  const onSentRef = useRef(onSent);
  onSentRef.current = onSent;
  useEffect(() => {
    bodyMountedRef.current = true;
    return () => {
      bodyMountedRef.current = false;
      bodyEpochRef.current += 1;
    };
  }, []);
  const effectiveBilingualChoice = stageChoice === 'draft' ? false : bilingualChoice;
  const effectiveVersionChoice = stageChoice === 'draft' || effectiveBilingualChoice ? undefined : versionChoice;
  const draftQueryOpts = orpc.meetings.followup.draft.queryOptions({
    input: {
      meetingId,
      ...(stageChoice ? { stage: stageChoice } : {}),
      ...(effectiveBilingualChoice ? { bilingual: true } : effectiveVersionChoice ? { versionLanguage: effectiveVersionChoice } : {}),
    },
  });
  const draft = useQuery({
    ...draftQueryOpts,
    queryKey: [...draftQueryOpts.queryKey, orgScope],
    ...FRESH,
    enabled,
  });
  const noteStatusQueryOpts = orpc.meetings.followup.noteStatus.queryOptions({ input: { meetingId } });
  const noteStatus = useQuery({
    ...noteStatusQueryOpts,
    queryKey: [...noteStatusQueryOpts.queryKey, orgScope],
    ...FRESH,
    enabled,
  });
  const fallback = draft.error ? stageAfterLoadError(stageChoice, draft.error) : stageChoice;
  const fallbackVersion = draft.error ? versionAfterLoadError(effectiveVersionChoice, draft.error) : effectiveVersionChoice;
  const fallbackBilingual = draft.error ? bilingualAfterLoadError(effectiveBilingualChoice, draft.error) : effectiveBilingualChoice;
  useEffect(() => {
    if (fallback !== stageChoice) setStageChoice(fallback);
  }, [fallback, stageChoice]);
  useEffect(() => {
    if (fallbackVersion !== effectiveVersionChoice && stageChoice !== 'draft') {
      if ((draft.error as { code?: string } | null)?.code === 'MINUTES_VERSION_INCOMPLETE') setVersionNotice(errorMessage(draft.error));
      setVersionChoice(fallbackVersion);
    }
  }, [fallbackVersion, effectiveVersionChoice, stageChoice, draft.error]);
  useEffect(() => {
    if (fallbackBilingual !== effectiveBilingualChoice && stageChoice !== 'draft') {
      if ((draft.error as { code?: string } | null)?.code === 'MINUTES_VERSION_INCOMPLETE') setVersionNotice(errorMessage(draft.error));
      setBilingualChoice(fallbackBilingual);
    }
  }, [fallbackBilingual, effectiveBilingualChoice, stageChoice, draft.error]);
  if (!enabled || draft.isPending) return null;
  // The default stage or original version is being asked for: nothing is shown for the one render before it loads, not the error of the version that is gone.
  if (draft.error && (fallback !== stageChoice || fallbackVersion !== effectiveVersionChoice || fallbackBilingual !== effectiveBilingualChoice)) return null;
  if (draft.error) return <ErrorText>{errorMessage(draft.error)}</ErrorText>;
  const handleReload = (): Promise<void> => {
    if (reloadLockRef.current) return Promise.resolve();
    reloadLockRef.current = true;
    setReloading(true);
    const callEpoch = bodyEpochRef.current;
    const callScope = scopeKey;
    const callOrg = orgScope;
    let pending: Promise<{ isError?: boolean }>;
    try {
      pending = Promise.resolve(draft.refetch());
    } catch {
      reloadLockRef.current = false;
      if (bodyMountedRef.current && bodyEpochRef.current === callEpoch) setReloading(false);
      return Promise.resolve();
    }
    return pending
      .then((r) => {
        if (
          !bodyMountedRef.current ||
          bodyEpochRef.current !== callEpoch ||
          bodyScopeRef.current !== callScope ||
          readOrgScope() !== callOrg
        ) {
          return;
        }
        if (!r?.isError) setReloadEpoch((n) => n + 1);
      })
      .catch(() => {
        // Refetch failure is surfaced via TanStack Query's draft.error; avoid unhandled rejection.
      })
      .finally(() => {
        reloadLockRef.current = false;
        if (bodyMountedRef.current && bodyEpochRef.current === callEpoch) {
          setReloading(false);
        }
      });
  };
  const handleRetryNoteStatus = (): Promise<void> => {
    if (noteStatusRetryLockRef.current) return Promise.resolve();
    noteStatusRetryLockRef.current = true;
    setRetryingNoteStatus(true);
    const callEpoch = bodyEpochRef.current;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(noteStatus.refetch());
    } catch {
      noteStatusRetryLockRef.current = false;
      if (bodyMountedRef.current && bodyEpochRef.current === callEpoch) setRetryingNoteStatus(false);
      return Promise.resolve();
    }
    return pending
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        noteStatusRetryLockRef.current = false;
        if (bodyMountedRef.current && bodyEpochRef.current === callEpoch) {
          setRetryingNoteStatus(false);
        }
      });
  };
  return (
    <>
      {versionNotice !== null && <ErrorText>{versionNotice}</ErrorText>}
      {/* The check reads the PUBLISHED minutes, so it is offered only while the mail is made from them (not from the recorder's unpublished draft). */}
      {(draft.data.stage ?? 'published') === 'published' && <MeetingShareCheck meetingId={meetingId} />}
      <FollowupForm
        key={`${orgScope}-${draft.data.meetingId}-${reloadEpoch}-${draft.data.stage ?? 'published'}-${draft.data.lang}-${effectiveBilingualChoice ? 'bi' : 'mono'}-${draft.data.factsKey}`}
        draft={draft.data}
        noteStatus={noteStatus.isError ? null : (noteStatus.data ?? null)}
        noteStatusPending={noteStatus.isPending}
        noteStatusError={noteStatus.isError ? (noteStatus.error ?? new Error('noteStatus failed')) : null}
        onRetryNoteStatus={handleRetryNoteStatus}
        retryingNoteStatus={retryingNoteStatus}
        reloading={reloading}
        initialStyle={style}
        versionLanguage={effectiveVersionChoice}
        bilingual={effectiveBilingualChoice}
        onStageChange={(next) => {
          setVersionNotice(null);
          setStageChoice(next);
          if (next === 'draft') {
            setVersionChoice(undefined);
            setBilingualChoice(false);
          }
        }}
        onVersionLanguageChange={(next) => {
          setVersionNotice(null);
          setVersionChoice(next);
        }}
        onBilingualChange={(next) => {
          setVersionNotice(null);
          setBilingualChoice(next);
        }}
        onStyleChange={setStyle}
        onSent={(queued) => {
          // Keep org + meeting scope fencing without dropping confirmation if the dialog/tab unmounted FollowupBody mid-send.
          if (bodyScopeRef.current !== scopeKey || readOrgScope() !== orgScope) return;
          onSentRef.current(queued);
        }}
        onReload={handleReload}
        idPrefix={idPrefix}
      />
    </>
  );
}
