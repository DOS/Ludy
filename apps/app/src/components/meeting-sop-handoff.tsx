// SPDX-License-Identifier: AGPL-3.0-only
// Shared Wave 18A SOP standardization dialog host for Meetings -> Notes SOP handoffs (#8597):
// keeps NoteSopVyDialog unmounted until explicitly opened (zero aria-haspopup="dialog" on SSR),
// persists Vy's suggested review cadence via notes.setSopStatus without risking the saved text edit,
// and works with both AI on and AI off (deterministic SOP structuring fallback).
import {
  DEFAULT_TIME_ZONE,
  zonedDate,
  type NoteSopReviewDays,
  type NoteSopStatus,
} from '@ludy/kernel-contract';
import { clientForOrg, orpc, queryClient } from '../lib/api.ts';
import { addDaysIsoDate } from '../lib/note-toc.ts';
import { toast } from '../lib/toast.ts';
import { NoteSopVyDialog } from './notes/note-sop-vy-dialog.tsx';

export function nextMeetingSopReviewDate(
  todayIso: string,
  suggestedReviewDays: NoteSopReviewDays,
): string {
  return addDaysIsoDate(todayIso, suggestedReviewDays);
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
  if (!open || !slug || !noteId || noteRevision === null) {
    return null;
  }

  return (
    <NoteSopVyDialog
      slug={slug}
      noteId={noteId}
      noteRevision={noteRevision}
      open={open}
      onOpenChange={onOpenChange}
      onApplied={async (nextRevision, { suggestedReviewDays }) => {
        const sopStatus: NoteSopStatus = currentSopStatus ?? 'draft';
        const todayIso = zonedDate(DEFAULT_TIME_ZONE, Date.now());
        const targetReviewDueOn = currentReviewDueOn ?? nextMeetingSopReviewDate(todayIso, suggestedReviewDays);
        let finalRevision = nextRevision;
        let finalReviewDueOn: string | null = currentReviewDueOn ?? null;

        if (currentReviewDueOn == null) {
          try {
            // Omit sopStatus so notes.note.set_sop_status preserves the current status (e.g. 'active')
            // without silently re-verifying (stamping verified_by/verified_at) after applying Vy's draft.
            const updated = await clientForOrg(slug).notes.setSopStatus({
              noteId,
              expectedRevision: nextRevision,
              docKind: 'sop',
              reviewDueOn: targetReviewDueOn,
            });
            finalRevision = updated.revision;
            finalReviewDueOn = targetReviewDueOn;
          } catch {
            // Degrade gracefully if caller cannot update SOP metadata; keep the already-saved note text update.
          }
        }

        void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
        onSuccess({
          revision: finalRevision,
          sopStatus,
          reviewDueOn: finalReviewDueOn,
        });
        toast(successToast);
      }}
    />
  );
}
