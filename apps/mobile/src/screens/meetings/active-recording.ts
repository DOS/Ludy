// SPDX-License-Identifier: AGPL-3.0-only
// Runtime store for an active in-person meeting recording session, preserved across auto-lock unmounts and cleared on stop, org-switch, or sign-out (issue #4889, Slice 3b).

import type { RecordedMeetingAudio } from '../../platform/audio-recorder.ts';
import type { MeetingVisibility } from './model.ts';
import type {
  BuiltInSummaryTemplate,
  LiveConsentMethod,
  MeetingConsentPolicy,
  MeetingLanguage,
  PendingRecordingNote,
} from './recording-model.ts';

export interface ActiveRecordingSessionMeta {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  summaryTemplate?: BuiltInSummaryTemplate;
  consentMethod: LiveConsentMethod;
  consentPolicy: MeetingConsentPolicy;
  projectId?: string | null;
  partyId?: string | null;
  agendaId?: string | null;
  pendingNotes?: PendingRecordingNote[];
}

export interface ActiveRecordingStore {
  get(): ActiveRecordingSessionMeta | null;
  set(meta: ActiveRecordingSessionMeta): void;
  update(updater: (current: ActiveRecordingSessionMeta) => ActiveRecordingSessionMeta): void;
  clear(): void;
  matchesScope(params: { serverUrl: string; orgSlug: string; userId: string | null }): boolean;
  subscribe(listener: () => void): () => void;
}

export function createActiveRecordingStore(): ActiveRecordingStore {
  let current: ActiveRecordingSessionMeta | null = null;
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  return {
    get() {
      return current;
    },
    set(meta) {
      current = meta;
      emit();
    },
    update(updater) {
      if (!current) return;
      current = updater(current);
      emit();
    },
    clear() {
      if (current === null) return;
      current = null;
      emit();
    },
    matchesScope(params) {
      if (!current || !params.userId) return false;
      return (
        current.serverUrl === params.serverUrl &&
        current.orgSlug === params.orgSlug &&
        current.userId === params.userId
      );
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// A finished recording the queue refused (it was full, or the session was not the recording's at that moment). The audio file is kept, never deleted for that: the member
// saves it again once there is room, or discards it. Held in memory, so it survives the screen unmounting (the auto-lock), and cleared with the session.
export interface HeldRecording {
  meta: ActiveRecordingSessionMeta;
  asset: RecordedMeetingAudio;
  reason: 'queue_full' | 'invalid_scope';
}

export interface HeldRecordingStore {
  get(): HeldRecording | null;
  set(held: HeldRecording): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

// Whose recording this is: the same deployment, org and signed-in user. A user that is not known is nobody's.
export function recordingBelongsTo(
  meta: Pick<ActiveRecordingSessionMeta, 'serverUrl' | 'orgSlug' | 'userId'>,
  who: { serverUrl: string; orgSlug: string; userId: string | null },
): boolean {
  return who.userId !== null && meta.serverUrl === who.serverUrl && meta.orgSlug === who.orgSlug && meta.userId === who.userId;
}

export type RefusedRecordingRoute = 'hold' | 'delete';

// What becomes of a finished recording the queue refused. A refusal that may pass (a full queue, a session that was not the recording's at that moment) holds it: the member
// saves it again or discards it. Anything that can never succeed (too large, empty, no right to record) and a session that ended or moved while the save was in flight
// (the file belongs to an account that is gone) delete it.
export function routeRefusedRecording(reason: string, sessionMovedDuringSave: boolean): RefusedRecordingRoute {
  if (sessionMovedDuringSave) return 'delete';
  return reason === 'queue_full' || reason === 'invalid_scope' ? 'hold' : 'delete';
}

export function createHeldRecordingStore(): HeldRecordingStore {
  let current: HeldRecording | null = null;
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  return {
    get() {
      return current;
    },
    set(held) {
      current = held;
      emit();
    },
    clear() {
      if (current === null) return;
      current = null;
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
