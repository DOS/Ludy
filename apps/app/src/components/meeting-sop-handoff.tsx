// SPDX-License-Identifier: AGPL-3.0-only
// Shared Wave 18A SOP standardization dialog host for Meetings -> Notes SOP handoffs (#8597):
// keeps NoteSopVyDialog unmounted until explicitly opened (zero aria-haspopup="dialog" on SSR),
// persists Vy's suggested review cadence via notes.setSopStatus without risking the saved text edit,
// and works with both AI on and AI off (deterministic SOP structuring fallback).
// Hardened in #11339: blank or invalid scope refuses to mount, an in-flight apply is fenced to its
// org/note scope and to the mounted host, and a second apply for the same scope is dropped.
import { useEffect, useRef } from 'react';
import {
  DEFAULT_TIME_ZONE,
  NOTE_SOP_REVIEW_DAYS,
  zonedDate,
  type NoteSopReviewDays,
  type NoteSopStatus,
} from '@ludy/kernel-contract';
import { clientForOrg, orpc, queryClient } from '../lib/api.ts';
import { addDaysIsoDate } from '../lib/note-toc.ts';
import { toast } from '../lib/toast.ts';
import { NoteSopVyDialog } from './notes/note-sop-vy-dialog.tsx';

const STRICT_ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True only for a real Gregorian calendar day written as `YYYY-MM-DD` (no 2026-02-30). */
export function isStrictIsoDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = STRICT_ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  dt.setUTCFullYear(year);
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function isReviewDays(value: unknown): value is NoteSopReviewDays {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    (NOTE_SOP_REVIEW_DAYS as readonly number[]).includes(value)
  );
}

/**
 * The next SOP review day: `todayIso` plus Vy's suggested cadence. An invalid `todayIso` falls back to
 * today in the default time zone, and a cadence outside the contract's choices to the shortest one.
 */
export function nextMeetingSopReviewDate(
  todayIso: string,
  suggestedReviewDays: NoteSopReviewDays,
): string {
  const base = isStrictIsoDay(todayIso) ? todayIso : zonedDate(DEFAULT_TIME_ZONE, Date.now());
  const days = isReviewDays(suggestedReviewDays) ? suggestedReviewDays : NOTE_SOP_REVIEW_DAYS[0];
  return addDaysIsoDate(base, days);
}

/** A saved review day, or null when it is missing, blank or not a real day (so cadence is computed). */
export function normalizeReviewDueOn(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return isStrictIsoDay(trimmed) ? trimmed : null;
}

function isUsableRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export interface MeetingSopVyDialogHostProps {
  slug: string | undefined;
  noteId: string | null;
  noteRevision: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentSopStatus?: NoteSopStatus | null | undefined;
  currentReviewDueOn?: string | null | undefined;
  successToast: string;
  onSuccess: (next: {
    revision: number;
    sopStatus: NoteSopStatus;
    reviewDueOn: string | null;
  }) => void;
}

export function MeetingSopVyDialogHost({
  slug,
  noteId,
  noteRevision,
  open,
  onOpenChange,
  currentSopStatus = null,
  currentReviewDueOn = null,
  successToast,
  onSuccess,
}: MeetingSopVyDialogHostProps) {
  const scope = typeof slug === 'string' && typeof noteId === 'string' ? `${slug}:${noteId}` : '';
  const mountedRef = useRef(true);
  const scopeRef = useRef(scope);
  // Bumped on every scope change, so an apply started in scope A stays stale after A -> B -> A.
  const epochRef = useRef(0);
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    epochRef.current += 1;
  }
  const applyingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      applyingRef.current = new Set();
    };
  }, []);

  if (
    !open ||
    typeof slug !== 'string' ||
    slug.trim() === '' ||
    typeof noteId !== 'string' ||
    noteId.trim() === '' ||
    !isUsableRevision(noteRevision)
  ) {
    return null;
  }

  const renderEpoch = epochRef.current;
  const isCurrent = (applyScope: string, applyEpoch: number) =>
    mountedRef.current && scopeRef.current === applyScope && epochRef.current === applyEpoch;

  return (
    <NoteSopVyDialog
      slug={slug}
      noteId={noteId}
      noteRevision={noteRevision}
      open={open}
      onOpenChange={onOpenChange}
      onApplied={async (nextRevision, { suggestedReviewDays }) => {
        const applyScope = scope;
        const applyEpoch = renderEpoch;
        if (!isCurrent(applyScope, applyEpoch) || applyingRef.current.has(applyScope)) return;
        const inFlight = applyingRef.current;
        inFlight.add(applyScope);
        try {
          const sopStatus: NoteSopStatus = currentSopStatus ?? 'draft';
          const savedReviewDueOn = normalizeReviewDueOn(currentReviewDueOn);
          let finalRevision = nextRevision;
          let finalReviewDueOn: string | null = savedReviewDueOn;

          if (savedReviewDueOn === null) {
            const todayIso = zonedDate(DEFAULT_TIME_ZONE, Date.now());
            const targetReviewDueOn = nextMeetingSopReviewDate(todayIso, suggestedReviewDays);
            try {
              // Omit sopStatus so notes.note.set_sop_status preserves the current status (e.g. 'active')
              // without silently re-verifying (stamping verified_by/verified_at) after applying Vy's draft.
              const updated = await clientForOrg(slug).notes.setSopStatus({
                noteId,
                expectedRevision: nextRevision,
                docKind: 'sop',
                reviewDueOn: targetReviewDueOn,
              });
              finalReviewDueOn = targetReviewDueOn;
              const revision: unknown = updated?.revision;
              if (isUsableRevision(revision) && revision >= nextRevision) {
                finalRevision = revision;
              }
            } catch {
              // Degrade gracefully if caller cannot update SOP metadata; keep the already-saved note text update.
            }
          }

          // The note text (and maybe its review day) is saved on the server either way, so refresh the notes
          // cache to avoid a stale revision; stay silent otherwise when the org or note changed or the host
          // unmounted while the request ran.
          void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
          if (!isCurrent(applyScope, applyEpoch)) return;
          onSuccess({
            revision: finalRevision,
            sopStatus,
            reviewDueOn: finalReviewDueOn,
          });
          toast(successToast);
        } finally {
          inFlight.delete(applyScope);
        }
      }}
    />
  );
}
