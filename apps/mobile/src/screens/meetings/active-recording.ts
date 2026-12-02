// SPDX-License-Identifier: AGPL-3.0-only
// Runtime store for an active in-person meeting recording session, preserved across auto-lock unmounts and cleared on stop, org-switch, or sign-out (issue #4889, Slice 3b).

import type { RecordedMeetingAudio } from '../../platform/audio-recorder.ts';
import type { MeetingVisibility } from './model.ts';
import type { LiveConsentMethod, MeetingConsentPolicy, MeetingLanguage } from './recording-model.ts';

export interface ActiveRecordingSessionMeta {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  consentMethod: LiveConsentMethod;
  consentPolicy: MeetingConsentPolicy;
}

export interface ActiveRecordingStore {
  get(): ActiveRecordingSessionMeta | null;
  set(meta: ActiveRecordingSessionMeta): void;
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
  matchesScope(params: { serverUrl: string; orgSlug: string; userId: string | null }): boolean;
  subscribe(listener: () => void): () => void;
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
    matchesScope(params) {
      if (!current || !params.userId) return false;
      return (
        current.meta.serverUrl === params.serverUrl &&
        current.meta.orgSlug === params.orgSlug &&
        current.meta.userId === params.userId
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
