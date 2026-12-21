// SPDX-License-Identifier: AGPL-3.0-only
// The second-language version of a meeting's published minutes on its page (Meetings, #4777). Two parts:
//   MinutesVersionSwitch     every reader of the meeting: when the recorder has published a version, a switch between the original and that language. The original stays the record and is
//                            what shows first.
//   MinutesVersionPublisher  the recorder only: Vy's translation of the shared minutes (the card above, MeetingTranslation) becomes the draft they review segment by segment, edit, and
//                            publish with one click. Nothing is published without it, and every segment needs text (the server holds a version to the whole minutes, #5784). The server holds the text to the original it was made from.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { MinutesVersion, TranslationSegment, TranslationTarget } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  VERSION_SEGMENT_FILTERS,
  filterVersionSegments,
  formatPublishedMinutesVersionCopy,
  sanitizeShareCopyText,
  summarizeVersionSegments,
  type VersionSegmentFilter,
} from '../lib/meeting-share-governance-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { langTag } from '../lib/translation-targets.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import type { TranslationOriginal } from './meeting-translation.tsx';

const MOBILE_BUTTON_TARGET = `${PHONE_TARGET} max-md:min-w-11`;
const LINE_BREAK_PATTERN = /\r\n?|\u0085|\u2028|\u2029/g;
// Strip control chars (keeping tab/newline), Unicode format/bidi/tag chars, invisible fillers, and lone UTF-16 surrogates.
const UNSAFE_SEGMENT_CHARS =
  /(?:(?![\t\n])\p{Cc}|[\p{Cf}\p{Cs}\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;

/** Strips control, invisible/format/tag, and lone-surrogate characters, normalizes Vietnamese text to NFC, and trims. */
export function cleanSegmentText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value.replace(LINE_BREAK_PATTERN, '\n').replace(UNSAFE_SEGMENT_CHARS, '').normalize('NFC').trim();
}

function readDraftValue(draft: Readonly<Record<string, string>> | null | undefined, key: string): string {
  if (!draft || typeof draft !== 'object' || !Object.hasOwn(draft, key)) return '';
  const value = draft[key];
  return typeof value === 'string' ? value : '';
}

function safeLanguageName(names: Readonly<Record<string, string>>, code: string): string {
  if (Object.hasOwn(names, code)) {
    const label = names[code];
    if (typeof label === 'string' && label !== '') return label;
  }
  return code;
}

type SourcePayload = {
  hash?: unknown;
  to?: unknown;
  meetingId?: unknown;
  stage?: unknown;
};

function validSourceHash(
  data: SourcePayload | null | undefined,
  expected: { meetingId: string; language: TranslationTarget | null },
): string | null {
  if (!data || typeof data !== 'object' || expected.language === null) return null;
  const hash = cleanSegmentText(data.hash);
  if (hash === '') return null;
  if (data.to !== undefined && data.to !== expected.language) return null;
  if (data.meetingId !== undefined && data.meetingId !== expected.meetingId) return null;
  if (data.stage !== undefined && data.stage !== 'published') return null;
  return hash;
}

function computeTargets(
  originalLang: TranslationTarget,
  ready: ReadonlyArray<{ to: TranslationTarget }>,
  published: readonly MinutesVersion[],
): TranslationTarget[] {
  const defaultOther: TranslationTarget = originalLang === 'vi' ? 'en' : 'vi';
  const targets: TranslationTarget[] = [];
  for (const lang of [...ready.map((x) => x.to), ...published.map((v) => v.language), defaultOther]) {
    if (lang !== originalLang && !targets.includes(lang)) targets.push(lang);
  }
  return targets;
}

function isButtonFocusTarget(target: EventTarget | null): boolean {
  let node = target as { tagName?: string; parentNode?: unknown } | null;
  while (node && typeof node === 'object') {
    if (typeof node.tagName === 'string' && node.tagName.toLowerCase() === 'button') return true;
    node = (node.parentNode as { tagName?: string; parentNode?: unknown } | null) ?? null;
  }
  return false;
}

export type PublishableSegment = { key: string; text: string };

type PublishVariables = {
  language: TranslationTarget;
  hash: string;
  segments: PublishableSegment[];
};

// The segments the translation run works on, in the order the server reads them (readTranslationSource): the summary, each decision, the title of each item of the shown stage.
export function segmentsOf(original: TranslationOriginal): PublishableSegment[] {
  if (!original || typeof original !== 'object') return [];
  const out: PublishableSegment[] = [];
  const summary = cleanSegmentText(original.summary);
  if (summary !== '') out.push({ key: 'summary', text: summary });
  if (Array.isArray(original.decisions)) {
    original.decisions.forEach((d, i) => {
      const text = cleanSegmentText(d);
      if (text !== '') out.push({ key: `decision:${i}`, text });
    });
  }
  if (Array.isArray(original.items)) {
    for (const item of original.items) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const title = cleanSegmentText(item.title);
      if (id !== '' && title !== '') out.push({ key: `item:${id}`, text: title });
    }
  }
  return out;
}

// The text the review starts from: Vy's checked translation, with a refused segment empty (the recorder writes it or leaves it out).
export function draftFrom(original: TranslationOriginal, translated: readonly TranslationSegment[]): Record<string, string> {
  const safeTranslated = Array.isArray(translated) ? translated : [];
  const byKey = new Map(
    safeTranslated
      .filter((s): s is TranslationSegment => Boolean(s && typeof s === 'object' && typeof s.key === 'string'))
      .map((s) => [s.key, s]),
  );
  const draft: Record<string, string> = {};
  for (const { key } of segmentsOf(original)) {
    const s = byKey.get(key);
    draft[key] = s && s.state !== 'refused' ? cleanSegmentText(s.text) : '';
  }
  return draft;
}

// What is sent: the segments with text, in the original's order (the server holds the order and the keys).
export function publishable(original: TranslationOriginal, draft: Readonly<Record<string, string>>): PublishableSegment[] {
  return segmentsOf(original).flatMap(({ key }) => {
    const text = cleanSegmentText(readDraftValue(draft, key));
    return text === '' ? [] : [{ key, text }];
  });
}

// The segments of the original that have no text in the draft yet. The server holds a version to the WHOLE minutes (#5784), so the publish waits until none is left.
export function missingParts(original: TranslationOriginal, draft: Readonly<Record<string, string>>): string[] {
  return segmentsOf(original)
    .map(({ key }) => key)
    .filter((key) => cleanSegmentText(readDraftValue(draft, key)) === '');
}

const refreshVersions = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesVersion.key() });
};

function VersionLines({ version, original }: { version: MinutesVersion; original: TranslationOriginal }) {
  const safeSegments = Array.isArray(version?.segments) ? version.segments : [];
  const byKey = new Map(
    safeSegments
      .filter((s): s is MinutesVersion['segments'][number] => Boolean(s && typeof s === 'object' && typeof s.key === 'string'))
      .map((s) => [s.key, cleanSegmentText(s.text)]),
  );
  const rawSummary = byKey.get('summary');
  const summary = rawSummary !== undefined && rawSummary !== '' ? rawSummary : undefined;
  const safeDecisions = Array.isArray(original?.decisions) ? original.decisions : [];
  const decisions = safeDecisions.flatMap((_, i) => {
    const text = byKey.get(`decision:${i}`);
    return text === undefined || text === '' ? [] : [{ i, text }];
  });
  const safeItems = Array.isArray(original?.items) ? original.items : [];
  const items = safeItems.flatMap((item) => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') return [];
    const text = byKey.get(`item:${item.id}`);
    return text === undefined || text === '' ? [] : [{ id: item.id, text }];
  });
  return (
    <div className="space-y-2 text-sm" lang={langTag(version.language)} data-testid="minutes-version-text">
      {summary !== undefined && <p className="whitespace-pre-wrap">{summary}</p>}
      {decisions.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {decisions.map(({ i, text }) => (
            <li key={i}>{text}</li>
          ))}
        </ul>
      )}
      {items.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {items.map(({ id, text }) => (
            <li key={id}>{text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function VersionCopyAction({
  version,
  original,
  languageName,
}: {
  version: MinutesVersion;
  original: TranslationOriginal;
  languageName: string;
}) {
  const t = useTranslations('meetings.results.minutesVersion');
  const [copying, setCopying] = useState(false);
  const copyingRef = useRef(false);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const guardedCopy = useCallback(async (text: string) => {
    const seq = ++copySeqRef.current;
    copyingRef.current = true;
    setCopying(true);
    try {
      return await copyInsightsText(text);
    } catch {
      return false;
    } finally {
      if (copySeqRef.current === seq) {
        copyingRef.current = false;
        if (mountedRef.current) setCopying(false);
      }
    }
  }, []);
  const copy = useCopyFeedback(guardedCopy);
  const copyReset = copy.reset;
  const heading = `${t('title')} (${languageName})`;
  const copyDecisions = t('copyDecisions');
  const copyItems = t('copyItems');
  const note = t('note');
  const copyText = useMemo(() => {
    const safeSegments = (Array.isArray(version?.segments) ? version.segments : [])
      .filter((s): s is MinutesVersion['segments'][number] => Boolean(s && typeof s === 'object' && typeof s.key === 'string'))
      .map((s) => ({ key: s.key, text: cleanSegmentText(s.text) }));
    const safeOriginal = {
      decisions: Array.isArray(original?.decisions) ? original.decisions.map((d) => (typeof d === 'string' ? d : '')) : [],
      items: Array.isArray(original?.items)
        ? original.items.filter(
            (item): item is { id: string; title: string } =>
              Boolean(item && typeof item === 'object' && typeof item.id === 'string' && typeof item.title === 'string'),
          )
        : [],
    };
    const formatted = formatPublishedMinutesVersionCopy(
      { segments: safeSegments },
      safeOriginal,
      {
        heading,
        decisions: copyDecisions,
        items: copyItems,
        note,
      },
    );
    return cleanSegmentText(formatted);
  }, [version, original, heading, copyDecisions, copyItems, note]);
  const versionStamp = `${version.language}:${version.publishedAt}:${copyText}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyingRef.current = false;
    };
  }, []);

  useEffect(() => {
    copySeqRef.current += 1;
    copyingRef.current = false;
    setCopying(false);
    copyReset();
  }, [versionStamp, copyReset]);

  const canCopy = copyText !== '' && !copying;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={MOBILE_BUTTON_TARGET}
        disabled={!canCopy}
        data-testid="minutes-version-copy"
        onClick={() => {
          if (!canCopy || copyingRef.current) return;
          copy.run(copyText);
        }}
      >
        {t('copyVersion')}
      </Button>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="minutes-version-copy-status">
        {copy.state === 'copied' ? t('copyVersionCopied') : copy.state === 'failed' ? t('copyVersionFailed') : ''}
      </p>
    </div>
  );
}

// Readers: the original is the child; with a published version a switch shows the version instead, on the reader's own choice.
export function MinutesVersionSwitch({ meetingId, original, children }: { meetingId: string; original: TranslationOriginal; children: ReactNode }) {
  return (
    <MinutesVersionSwitchInner key={meetingId} meetingId={meetingId} original={original}>
      {children}
    </MinutesVersionSwitchInner>
  );
}

function MinutesVersionSwitchInner({ meetingId, original, children }: { meetingId: string; original: TranslationOriginal; children: ReactNode }) {
  const t = useTranslations('meetings.results.minutesVersion');
  const tt = useTranslations('meetings.translationTargets');
  const versions = useQuery({ ...orpc.meetings.minutesVersion.get.queryOptions({ input: { meetingId } }), staleTime: 0, refetchOnWindowFocus: false });
  const [shown, setShown] = useState<TranslationTarget | null>(null);
  const list = Array.isArray(versions.data?.versions) ? versions.data.versions : [];
  if (list.length === 0) return <>{children}</>;
  // Literal keys, one by one, so the translator keeps its narrow type.
  const names: Record<TranslationTarget, string> = { en: tt('names.en'), vi: tt('names.vi'), zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const active = shown === null ? null : (list.find((v) => v.language === shown) ?? null);
  return (
    <div className="space-y-2" data-testid="minutes-version-switch">
      <div role="group" aria-label={t('switchLabel')} className="flex flex-wrap items-center gap-1">
        <Button type="button" size="sm" className={MOBILE_BUTTON_TARGET} variant={active === null ? 'default' : 'outline'} aria-pressed={active === null} onClick={() => setShown(null)}>
          {t('original')}
        </Button>
        {list.map((v) => (
          <Button key={v.language} type="button" size="sm" className={MOBILE_BUTTON_TARGET} variant={active?.language === v.language ? 'default' : 'outline'} aria-pressed={active?.language === v.language} lang={langTag(v.language)} onClick={() => setShown(v.language)}>
            {safeLanguageName(names, v.language)}
          </Button>
        ))}
      </div>
      {active === null ? (
        children
      ) : (
        <div className="space-y-2">
          <VersionLines version={active} original={original} />
          <VersionCopyAction key={active.language} version={active} original={original} languageName={safeLanguageName(names, active.language)} />
          <p className="text-xs text-muted-foreground">{t('note')}</p>
        </div>
      )}
    </div>
  );
}

// The text the review starts from for a language: Vy's checked translation if current, else an already-published version's segments, else blank for AI-off manual entry (#8238).
function draftForLanguage(
  original: TranslationOriginal,
  lang: TranslationTarget,
  ready: ReadonlyArray<{ to: TranslationTarget; segments: readonly TranslationSegment[] }>,
  published: readonly MinutesVersion[],
): Record<string, string> {
  const ai = ready.find((x) => x.to === lang);
  if (ai) return draftFrom(original, ai.segments);
  const pub = published.find((v) => v.language === lang);
  if (pub) {
    const safeSegments = Array.isArray(pub.segments) ? pub.segments : [];
    const byKey = new Map(
      safeSegments
        .filter((s): s is MinutesVersion['segments'][number] => Boolean(s && typeof s === 'object' && typeof s.key === 'string'))
        .map((s) => [s.key, cleanSegmentText(s.text)]),
    );
    const out: Record<string, string> = {};
    for (const { key } of segmentsOf(original)) out[key] = byKey.get(key) ?? '';
    return out;
  }
  return {};
}

// The recorder: review, edit and publish the translation of the shared minutes (from Vy or typed manually when AI is off), or take a published one down (#4777, #8238).
export function MinutesVersionPublisher({ meetingId, original }: { meetingId: string; original: TranslationOriginal }) {
  return <MinutesVersionPublisherInner key={meetingId} meetingId={meetingId} original={original} />;
}

function MinutesVersionPublisherInner({ meetingId, original }: { meetingId: string; original: TranslationOriginal }) {
  const t = useTranslations('meetings.results.minutesVersion');
  const tt = useTranslations('meetings.translationTargets');
  const idPrefix = useId();
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState<TranslationTarget | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [segmentFilter, setSegmentFilter] = useState<VersionSegmentFilter>('all');
  // Snapshot of segment keys when the user selects "Missing", so typing or clicking "Copy original" never unmounts the active textarea mid-edit.
  const [pinnedMissingKeys, setPinnedMissingKeys] = useState<readonly string[] | null>(null);
  const [origCopyNote, setOrigCopyNote] = useState('');
  const [origCopyPending, setOrigCopyPending] = useState(false);
  const [lastStatus, setLastStatus] = useState<'published' | 'unpublished' | null>(null);
  // The button that opened the review (or the one that took a version down) is gone when the work is done: focus goes to the card, so a keyboard user is not dropped at the top of the page.
  const box = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const origCopyInFlightRef = useRef(false);
  const inFlightRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      origCopyInFlightRef.current = false;
    };
  }, []);
  const focusBox = () =>
    queueMicrotask(() => {
      if (mountedRef.current) box.current?.focus();
    });
  const mine = useQuery({ ...orpc.meetings.translation.get.queryOptions({ input: { meetingId } }), staleTime: 60_000, refetchOnWindowFocus: false });
  const versions = useQuery({ ...orpc.meetings.minutesVersion.get.queryOptions({ input: { meetingId } }), staleTime: 0, refetchOnWindowFocus: false });
  // The translations of the shared stage the recorder has that are still of the text on screen.
  const ready = (Array.isArray(mine.data?.translations) ? mine.data.translations : []).filter((x) => x.stage === 'published' && !x.stale);
  const published = Array.isArray(versions.data?.versions) ? versions.data.versions : [];
  const originalLang: TranslationTarget = versions.data?.from ?? 'vi';
  const targets = computeTargets(originalLang, ready, published);
  const activeLang: TranslationTarget | null =
    (language !== null && targets.includes(language) ? language : null) ?? targets[0] ?? null;
  const chosenReady = activeLang ? (ready.find((x) => x.to === activeLang) ?? null) : null;
  const chosenPublished = activeLang ? (published.find((v) => v.language === activeLang) ?? null) : null;
  const source = useQuery({
    ...orpc.meetings.translation.source.queryOptions({ input: { meetingId, stage: 'published', ...(activeLang ? { to: activeLang } : {}) } }),
    enabled: open && activeLang !== null,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const publish = useMutation({
    mutationFn: (vars: PublishVariables) =>
      orpc.meetings.minutesVersion.publish.call({
        meetingId,
        language: vars.language,
        hash: vars.hash,
        segments: vars.segments,
      }),
    onSuccess: () => {
      refreshVersions();
      if (!mountedRef.current) return;
      copySeqRef.current += 1;
      origCopyInFlightRef.current = false;
      setOrigCopyPending(false);
      setLastStatus('published');
      setOpen(false);
      setSegmentFilter('all');
      setPinnedMissingKeys(null);
      setOrigCopyNote('');
      focusBox();
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });
  const unpublish = useMutation({
    mutationFn: (to: TranslationTarget) => orpc.meetings.minutesVersion.unpublish.call({ meetingId, language: to }),
    onSuccess: (_data, to) => {
      refreshVersions();
      if (!mountedRef.current) return;
      copySeqRef.current += 1;
      origCopyInFlightRef.current = false;
      setOrigCopyPending(false);
      setOrigCopyNote('');
      if (open && to === activeLang) {
        const remainingPublished = published.filter((v) => v.language !== to);
        const remainingTargets = computeTargets(originalLang, ready, remainingPublished);
        const nextLang = remainingTargets.includes(to) ? to : (remainingTargets[0] ?? null);
        setSegmentFilter('all');
        setPinnedMissingKeys(null);
        if (nextLang !== null) {
          setLanguage(nextLang);
          setDraft(draftForLanguage(original, nextLang, ready, remainingPublished));
        } else {
          setOpen(false);
          setLanguage(null);
          setDraft({});
        }
      }
      setLastStatus('unpublished');
      focusBox();
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });
  const names: Record<TranslationTarget, string> = { en: tt('names.en'), vi: tt('names.vi'), zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const segments = segmentsOf(original);
  // Wait for the published-versions query before showing the card (keeps it hidden when empty or unloaded).
  if (segments.length === 0 || !versions.data || activeLang === null) return null;
  const chosenIsPublished = chosenPublished !== null;
  const isBusy = publish.isPending || unpublish.isPending;
  const start = () => {
    if (inFlightRef.current || isBusy) return;
    publish.reset();
    unpublish.reset();
    copySeqRef.current += 1;
    origCopyInFlightRef.current = false;
    setOrigCopyPending(false);
    setLastStatus(null);
    setLanguage(activeLang);
    setDraft(draftForLanguage(original, activeLang, ready, published));
    setSegmentFilter('all');
    setPinnedMissingKeys(null);
    setOrigCopyNote('');
    setOpen(true);
  };
  const selectLanguage = (lang: TranslationTarget) => {
    if (inFlightRef.current || isBusy) return;
    publish.reset();
    unpublish.reset();
    copySeqRef.current += 1;
    origCopyInFlightRef.current = false;
    setOrigCopyPending(false);
    setLastStatus(null);
    setLanguage(lang);
    setDraft(draftForLanguage(original, lang, ready, published));
    setSegmentFilter('all');
    setPinnedMissingKeys(null);
    setOrigCopyNote('');
  };
  const closeEditor = () => {
    if (inFlightRef.current || isBusy) return;
    publish.reset();
    unpublish.reset();
    copySeqRef.current += 1;
    origCopyInFlightRef.current = false;
    setOrigCopyPending(false);
    setLastStatus(null);
    setOpen(false);
    setSegmentFilter('all');
    setPinnedMissingKeys(null);
    setOrigCopyNote('');
    focusBox();
  };
  const cleanedDraft: Record<string, string> = {};
  const publishableSegments: PublishableSegment[] = [];
  let missingCount = 0;
  for (const { key } of segments) {
    const cleaned = cleanSegmentText(readDraftValue(draft, key));
    cleanedDraft[key] = cleaned;
    if (cleaned === '') missingCount += 1;
    else publishableSegments.push({ key, text: cleaned });
  }
  const nothingToPublish = publishableSegments.length === 0;
  const translatedSegments = chosenReady?.segments ?? [];
  const indexedSegments = segments.map((seg, index) => ({ ...seg, index }));
  const progress = summarizeVersionSegments(segments, cleanedDraft, translatedSegments);
  const visibleSegments =
    segmentFilter === 'missing' && pinnedMissingKeys !== null
      ? indexedSegments.filter((seg) => pinnedMissingKeys.includes(seg.key) || (cleanedDraft[seg.key] ?? '') === '')
      : filterVersionSegments(indexedSegments, segmentFilter, cleanedDraft, translatedSegments);
  const selectSegmentFilter = (next: VersionSegmentFilter) => {
    setSegmentFilter(next);
    setPinnedMissingKeys(
      next === 'missing' ? filterVersionSegments(segments, 'missing', cleanedDraft, translatedSegments).map((s) => s.key) : null,
    );
  };
  const filterCounts: Record<VersionSegmentFilter, number> = {
    all: progress.total,
    missing: progress.missing,
    needs_review: progress.needsReview,
  };
  const sourceHash =
    source.status === 'success' &&
    source.fetchStatus === 'idle' &&
    !source.isFetching &&
    !source.isError &&
    !source.isPlaceholderData
      ? validSourceHash(source.data, { meetingId, language: activeLang })
      : null;
  const canPublish = !isBusy && !nothingToPublish && missingCount === 0 && sourceHash !== null;
  const submitPublish = () => {
    if (inFlightRef.current || !canPublish || !activeLang || sourceHash === null) return;
    const payloadSegments = publishable(original, draft);
    if (payloadSegments.length === 0) return;
    const payload: PublishVariables = {
      language: activeLang,
      hash: sourceHash,
      segments: payloadSegments,
    };
    inFlightRef.current = true;
    unpublish.reset();
    setLastStatus(null);
    publish.mutate(payload);
  };
  const triggerUnpublish = (to: TranslationTarget) => {
    if (inFlightRef.current || isBusy) return;
    inFlightRef.current = true;
    publish.reset();
    setLastStatus(null);
    unpublish.mutate(to);
  };
  const openLabel = chosenReady ? (chosenIsPublished ? t('replace') : t('review')) : chosenIsPublished ? t('editPublished') : t('writeManual');
  return (
    <div ref={box} tabIndex={-1} className="space-y-2 rounded-lg border p-3 outline-none" data-testid="minutes-version-publisher">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{t('title')}</Badge>
        {published.map((v) => (
          <span key={v.language} className="inline-flex items-center gap-1 text-xs" lang={langTag(v.language)}>
            {safeLanguageName(names, v.language)}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={MOBILE_BUTTON_TARGET}
              loading={unpublish.isPending && unpublish.variables === v.language}
              disabled={isBusy}
              aria-label={`${t('unpublish')}: ${safeLanguageName(names, v.language)}`}
              data-testid={`minutes-version-unpublish-${v.language}`}
              onClick={() => triggerUnpublish(v.language)}
            >
              {t('unpublish')}
            </Button>
          </span>
        ))}
      </div>
      {!open && (
        <Button
          type="button"
          size="sm"
          variant={chosenIsPublished ? 'outline' : 'default'}
          className={MOBILE_BUTTON_TARGET}
          disabled={isBusy}
          data-testid="minutes-version-open"
          onClick={start}
        >
          {openLabel}
        </Button>
      )}
      {open && (
        <div
          className="space-y-3"
          data-testid="minutes-version-editor"
          onKeyDown={(e) => {
            if (
              (e.metaKey || e.ctrlKey) &&
              e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 &&
              !e.repeat &&
              !isImeComposing(e) &&
              !isButtonFocusTarget(e.target) &&
              canPublish
            ) {
              e.preventDefault();
              submitPublish();
            }
          }}
        >
          <p className="text-xs text-muted-foreground">{chosenReady ? t('reviewHint') : t('manualHint')}</p>
          {targets.length > 1 && (
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('language')}>
              {targets.map((lang) => (
                <Button
                  key={lang}
                  type="button"
                  size="sm"
                  className={MOBILE_BUTTON_TARGET}
                  variant={activeLang === lang ? 'default' : 'outline'}
                  aria-pressed={activeLang === lang}
                  disabled={isBusy}
                  lang={langTag(lang)}
                  data-testid={`minutes-version-lang-${lang}`}
                  onClick={() => selectLanguage(lang)}
                >
                  {safeLanguageName(names, lang)}
                </Button>
              ))}
            </div>
          )}
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground" data-testid="minutes-version-progress">
              {t('progressSummary', {
                filled: String(progress.filled),
                total: String(progress.total),
                refused: String(progress.refused),
                flagged: String(progress.flagged),
              })}
            </p>
            <div role="group" aria-label={t('filterLabel')} className="flex flex-wrap items-center gap-1" data-testid="minutes-version-filters">
              {VERSION_SEGMENT_FILTERS.map((key) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  variant={segmentFilter === key ? 'default' : 'outline'}
                  aria-pressed={segmentFilter === key}
                  className={MOBILE_BUTTON_TARGET}
                  onClick={() => selectSegmentFilter(key)}
                  data-testid={`minutes-version-filter-${key}`}
                >
                  {`${t(`filter.${key}`)} (${filterCounts[key]})`}
                </Button>
              ))}
            </div>
          </div>
          {visibleSegments.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" data-testid="minutes-version-filter-empty">
              <p className="text-xs text-muted-foreground">{t('filterEmpty')}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={MOBILE_BUTTON_TARGET}
                onClick={() => selectSegmentFilter('all')}
                data-testid="minutes-version-filter-reset"
              >
                {t('filterReset')}
              </Button>
            </div>
          ) : (
            <ol className="space-y-3">
              {visibleSegments.map(({ key, text, index }) => {
                const translated = translatedSegments.find((s) => s.key === key);
                const origId = `${idPrefix}-mv-orig-${key}`;
                return (
                  <li key={key} className="space-y-1" data-testid={`minutes-version-segment-${key}`}>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="min-w-0 flex-1 text-xs text-muted-foreground" id={origId}>
                        <span className="sr-only">{t('originalOf', { n: String(index + 1) })}: </span>
                        {text}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={`shrink-0 ${MOBILE_BUTTON_TARGET}`}
                        disabled={isBusy || origCopyPending}
                        aria-label={t('copyOriginalOf', { n: String(index + 1) })}
                        data-testid={`minutes-version-copy-orig-${key}`}
                        onClick={() => {
                          if (inFlightRef.current || isBusy || origCopyInFlightRef.current) return;
                          if ((cleanedDraft[key] ?? '') === '') {
                            copySeqRef.current += 1;
                            origCopyInFlightRef.current = false;
                            setOrigCopyPending(false);
                            setDraft((d) => ({ ...d, [key]: text }));
                            setOrigCopyNote(t('copiedOriginal', { n: String(index + 1) }));
                            return;
                          }
                          const clean = cleanSegmentText(sanitizeShareCopyText(text));
                          if (clean === '') {
                            setOrigCopyNote(t('copyVersionFailed'));
                            return;
                          }
                          const seq = ++copySeqRef.current;
                          origCopyInFlightRef.current = true;
                          setOrigCopyPending(true);
                          const runCopy = async () => {
                            try {
                              return await copyInsightsText(clean);
                            } catch {
                              return false;
                            }
                          };
                          void runCopy().then((ok) => {
                            if (!mountedRef.current || copySeqRef.current !== seq) return;
                            origCopyInFlightRef.current = false;
                            setOrigCopyPending(false);
                            setOrigCopyNote(ok ? t('copiedOriginalClipboard', { n: String(index + 1) }) : t('copyVersionFailed'));
                          });
                        }}
                      >
                        {t('copyOriginal')}
                      </Button>
                    </div>
                    <Textarea
                      aria-label={t('segment', { n: String(index + 1) })}
                      aria-describedby={origId}
                      lang={langTag(activeLang)}
                      value={readDraftValue(draft, key)}
                      maxLength={12000}
                      rows={key === 'summary' ? 5 : 2}
                      onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
                    />
                    {translated?.state === 'refused' && <p className="text-xs text-muted-foreground">{t('refused')}</p>}
                    {translated !== undefined && translated.state !== 'refused' && translated.codes.length > 0 && <p className="text-xs text-warning">{t('mark')}</p>}
                  </li>
                );
              })}
            </ol>
          )}
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="minutes-version-orig-copy-status">
            {origCopyNote}
          </p>
          {source.error && <ErrorText>{errorMessage(source.error)}</ErrorText>}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className={MOBILE_BUTTON_TARGET}
              loading={publish.isPending}
              disabled={!canPublish}
              onClick={submitPublish}
              data-testid="minutes-version-publish"
            >
              {chosenIsPublished ? t('replace') : t('publish')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={MOBILE_BUTTON_TARGET}
              disabled={isBusy}
              onClick={closeEditor}
              data-testid="minutes-version-cancel"
            >
              {t('cancel')}
            </Button>
            {missingCount > 0 ? (
              <span className="text-xs text-muted-foreground">{t('incomplete', { count: String(missingCount) })}</span>
            ) : (
              nothingToPublish && <span className="text-xs text-muted-foreground">{t('empty')}</span>
            )}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="minutes-version-shortcut-hint">
            {t('shortcutHint')}
          </p>
        </div>
      )}
      {publish.error && <ErrorText>{errorMessage(publish.error)}</ErrorText>}
      {unpublish.error && <ErrorText>{errorMessage(unpublish.error)}</ErrorText>}
      <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="minutes-version-status">
        {lastStatus === 'published' && !open ? t('published') : lastStatus === 'unpublished' ? t('unpublished') : null}
      </div>
    </div>
  );
}
