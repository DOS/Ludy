// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  createHeldRecordingStore,
  recordingBelongsTo,
  routeRefusedRecording,
  type ActiveRecordingSessionMeta,
  type HeldRecording,
} from '../src/screens/meetings/active-recording.ts';
import { SERVER } from './helpers.ts';

const META: ActiveRecordingSessionMeta = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
  title: 'Họp giao ban',
  language: 'vi',
  visibility: 'attendees',
  consentMethod: 'told_at_start',
  consentPolicy: 'standard',
};

const HELD: HeldRecording = {
  meta: META,
  asset: { uri: 'file:///var/mobile/held.m4a', filename: 'held.m4a', mimeType: 'audio/mp4', sizeBytes: 1024, durationMs: 60_000 },
  reason: 'queue_full',
};

describe('the held recording store', () => {
  it('holds a refused recording with its audio file and tells its subscribers', () => {
    const store = createHeldRecordingStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    expect(store.get()).toBeNull();
    store.set(HELD);
    expect(store.get()).toEqual(HELD);
    expect(calls).toBe(1);
    store.clear();
    expect(store.get()).toBeNull();
    expect(calls).toBe(2);
    store.clear();
    expect(calls).toBe(2);
    unsubscribe();
    store.set(HELD);
    expect(calls).toBe(2);
  });
});

describe('whose recording it is, and what becomes of one the queue refused', () => {
  it('belongs only to the same deployment, org and a known user', () => {
    expect(recordingBelongsTo(META, { serverUrl: SERVER, orgSlug: 'acme-vn', userId: 'user-1' })).toBe(true);
    expect(recordingBelongsTo(META, { serverUrl: SERVER, orgSlug: 'other-org', userId: 'user-1' })).toBe(false);
    expect(recordingBelongsTo(META, { serverUrl: SERVER, orgSlug: 'acme-vn', userId: 'user-2' })).toBe(false);
    expect(recordingBelongsTo(META, { serverUrl: SERVER, orgSlug: 'acme-vn', userId: null })).toBe(false);
    expect(recordingBelongsTo(META, { serverUrl: 'https://other.example', orgSlug: 'acme-vn', userId: 'user-1' })).toBe(false);
  });

  it('holds a recording refused for a reason that may pass, and never deletes it for a full queue', () => {
    expect(routeRefusedRecording('queue_full', false)).toBe('hold');
    expect(routeRefusedRecording('invalid_scope', false)).toBe('hold');
  });

  it('deletes one that can never be saved, and one whose session ended or moved during the save', () => {
    for (const reason of ['too_large', 'empty', 'viewer_forbidden', 'invalid_source']) {
      expect(routeRefusedRecording(reason, false)).toBe('delete');
    }
    expect(routeRefusedRecording('queue_full', true)).toBe('delete');
    expect(routeRefusedRecording('invalid_scope', true)).toBe('delete');
  });
});
