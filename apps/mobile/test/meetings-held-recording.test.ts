// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  createHeldRecordingStore,
  recordingBelongsTo,
  routeRefusedRecording,
  type ActiveRecordingSessionMeta,
  type HeldRecording,
} from '../src/screens/meetings/active-recording.ts';
import {
  acquireQueueItemLock,
  formatHeldRecordingMetaLine,
  MIN_RETRY_ALL_FAILED_COUNT,
  releaseQueueItemLock,
  resolveOpenableUploadedMeetingId,
  selectRetryableFailedIds,
  shouldShowRetryAllFailed,
  type QueueItemBusyAction,
} from '../src/screens/meetings/recording-model.ts';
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

describe('cross-org held metadata privacy and multi-item queue recovery helpers (#9900)', () => {
  it('hides held recording title when it belongs to another org or user and shows size only', () => {
    expect(
      formatHeldRecordingMetaLine({
        belongsToActiveScope: false,
        title: 'Thỏa thuận M&A bí mật',
        sizeLabel: '2.4 MB',
      }),
    ).toBe('2.4 MB');

    expect(
      formatHeldRecordingMetaLine({
        belongsToActiveScope: true,
        title: 'Họp giao ban',
        sizeLabel: '2.4 MB',
      }),
    ).toBe('Họp giao ban · 2.4 MB');

    expect(
      formatHeldRecordingMetaLine({
        belongsToActiveScope: true,
        title: '   ',
        sizeLabel: '512 KB',
      }),
    ).toBe('512 KB');
  });

  it('selects only retryable failed queue items and shows batch Retry all failed only at >= 2 items', () => {
    const items = [
      { id: 'q-1', status: 'queued' as const, retryable: true },
      { id: 'u-1', status: 'uploading' as const, retryable: true },
      { id: 'd-1', status: 'uploaded' as const, retryable: false },
      { id: 'f-perm', status: 'failed' as const, retryable: false },
      { id: 'f-1', status: 'failed' as const, retryable: true },
    ];

    expect(MIN_RETRY_ALL_FAILED_COUNT).toBe(2);
    expect(selectRetryableFailedIds(items)).toEqual(['f-1']);
    expect(shouldShowRetryAllFailed(items)).toBe(false);

    const twoRetryable = [...items, { id: 'f-2', status: 'failed' as const, retryable: true }];
    expect(selectRetryableFailedIds(twoRetryable)).toEqual(['f-1', 'f-2']);
    expect(shouldShowRetryAllFailed(twoRetryable)).toBe(true);
  });

  it('resolves openable uploaded meeting IDs strictly for uploaded rows with valid UUIDs', () => {
    const validId = '00000000-0000-4000-8000-000000000901';
    expect(
      resolveOpenableUploadedMeetingId({ status: 'uploaded', serverMeetingId: validId.toUpperCase() }),
    ).toBe(validId);
    expect(resolveOpenableUploadedMeetingId({ status: 'uploaded', serverMeetingId: null })).toBeNull();
    expect(resolveOpenableUploadedMeetingId({ status: 'uploaded', serverMeetingId: 'not-a-uuid' })).toBeNull();
    expect(resolveOpenableUploadedMeetingId({ status: 'failed', serverMeetingId: validId })).toBeNull();
    expect(resolveOpenableUploadedMeetingId({ status: 'queued', serverMeetingId: validId })).toBeNull();
    expect(resolveOpenableUploadedMeetingId({ status: 'uploading', serverMeetingId: validId })).toBeNull();
  });

  it('enforces deterministic per-item queue busy locks without mutating prior state', () => {
    const empty: Record<string, QueueItemBusyAction> = {};
    expect(acquireQueueItemLock(empty, '', 'retry')).toEqual({ acquired: false, next: {} });

    const first = acquireQueueItemLock(empty, 'rec-1', 'retry');
    expect(first.acquired).toBe(true);
    expect(first.next).toEqual({ 'rec-1': 'retry' });
    expect(empty).toEqual({});

    // Duplicate retry or concurrent discard on the same item is rejected.
    const dupRetry = acquireQueueItemLock(first.next, 'rec-1', 'retry');
    expect(dupRetry.acquired).toBe(false);
    const dupDiscard = acquireQueueItemLock(first.next, 'rec-1', 'discard');
    expect(dupDiscard.acquired).toBe(false);

    // Another item can still acquire its own independent lock.
    const second = acquireQueueItemLock(first.next, 'rec-2', 'discard');
    expect(second.acquired).toBe(true);
    expect(second.next).toEqual({ 'rec-1': 'retry', 'rec-2': 'discard' });

    const afterRelease = releaseQueueItemLock(second.next, 'rec-1');
    expect(afterRelease).toEqual({ 'rec-2': 'discard' });
    expect(second.next).toEqual({ 'rec-1': 'retry', 'rec-2': 'discard' });

    // Releasing an unlocked item is a safe no-op.
    expect(releaseQueueItemLock(afterRelease, 'missing')).toEqual({ 'rec-2': 'discard' });
  });

  it('wires RecordMeetingScreen privacy/race/recovery guards, MeetingsListScreen onOpenMeeting, and VI/EN i18n parity (#9900)', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const recordSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/RecordMeetingScreen.tsx'), 'utf8');
    const listSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/MeetingsListScreen.tsx'), 'utf8');
    const modelSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/recording-model.ts'), 'utf8');
    const uploaderSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/recording-uploader.ts'), 'utf8');

    // Cross-org held title never rendered directly; consent & confirmation state resets on scope switch.
    expect(recordSrc).not.toContain('heldRecording.meta.title');
    expect(recordSrc).toContain('formatHeldRecordingMetaLine');
    expect(recordSrc).toContain('setConsentConfirmed(false)');
    expect(recordSrc).toContain('setConsentMethod(null)');
    expect(recordSrc).toContain('setConfirmingDiscard(false)');
    expect(recordSrc).toContain('setConfirmingQueueDiscardId(null)');

    // Concurrency hardening: StrictMode-safe mountedRef, pre-await startLockRef, abortStartedRecording, handleSaveHeld epoch guard, handlePauseResume catch.
    expect(recordSrc).toContain('mountedRef.current = true');
    expect(recordSrc).toContain('startLockRef.current = true');
    expect(recordSrc).toContain('abortStartedRecording');
    expect(recordSrc).toContain('meetingRecordingQueueStore.epoch()');
    expect(recordSrc).toContain('meetings.record.error.pauseResumeFailed');

    // Safe queue recovery: 2-step discard confirmation, per-item locks, Retry all failed, Open meeting.
    expect(recordSrc).toContain('confirmingQueueDiscardId');
    expect(recordSrc).toContain('meetings.record.queueDiscardConfirm');
    expect(recordSrc).toContain('meetings.record.confirmDiscardButton');
    expect(recordSrc).toContain('meetings.record.cancelDiscardButton');
    expect(recordSrc).toContain('acquireQueueItemLock');
    expect(recordSrc).toContain('releaseQueueItemLock');
    expect(recordSrc).toContain('shouldShowRetryAllFailed');
    expect(recordSrc).toContain('ctrl.retryAllFailed');
    expect(recordSrc).toContain('resolveOpenableUploadedMeetingId');
    expect(recordSrc).toContain('meetings.record.openMeetingButton');
    expect(listSrc).toContain('onOpenMeeting={(meetingId) =>');

    // Default 1-click standard recording & fail-closed strict consent box (#9916).
    expect(recordSrc).toContain('const showConsentBox = requiresPreRecordingConsentBox(consentPolicy);');
    expect(recordSrc).toContain('{showConsentBox ? (');
    expect(recordSrc).toContain('policyRefetchingAfterReject');
    expect(recordSrc).toContain('collectNewConsentRejectionIds');
    expect(recordSrc).toContain('invalidateQueries');
    const consentBoxStart = recordSrc.indexOf('{showConsentBox ? (');
    expect(consentBoxStart).toBeGreaterThan(-1);
    expect(recordSrc.indexOf('RECORDING_NOTICE_TEXT[language]')).toBeGreaterThan(consentBoxStart);
    expect(recordSrc.indexOf('meetings.record.strictPolicyNote')).toBeGreaterThan(consentBoxStart);
    expect(recordSrc.indexOf('meetings.record.consentMethodLabel')).toBeGreaterThan(consentBoxStart);
    expect(recordSrc.indexOf('meetings.record.consentConfirmCheckbox')).toBeGreaterThan(consentBoxStart);

    // Mobile guardrails: zero kernel-contract imports/mentions, zero em/en dashes, zero dispose, zero coworker chat UI, live-region banners enabled (#10933).
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const src of [recordSrc, listSrc, modelSrc, uploaderSrc]) {
      expect(src).not.toContain(forbiddenContract);
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/u);
    }
    expect(recordSrc).not.toContain('recorder.dispose()');
    expect(recordSrc).toContain('accessibilityLiveRegion');

    // VI/EN parity for new i18n keys.
    const newKeys = [
      'meetings.record.retryAllFailed',
      'meetings.record.retryAllFailedA11y',
      'meetings.record.queueDiscardConfirm',
      'meetings.record.confirmDiscardButton',
      'meetings.record.confirmDiscardItemA11y',
      'meetings.record.cancelDiscardButton',
      'meetings.record.cancelDiscardItemA11y',
      'meetings.record.openMeetingButton',
      'meetings.record.openMeetingA11y',
      'meetings.record.error.pauseResumeFailed',
      'meetings.record.setupHeading',
      'meetings.admin.settings.consentPolicy',
      'meetings.admin.settings.consentPolicy.standard',
      'meetings.admin.settings.consentPolicy.strict',
      'meetings.admin.settings.standardNote',
      'meetings.admin.settings.strictNote',
    ] as const;

    for (const locale of ['vi', 'en'] as const) {
      for (const key of newKeys) {
        const value = MESSAGES[locale][key];
        expect(value, `${locale}.${key}`).toBeTypeOf('string');
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
        expect(value.length, `${locale}.${key}`).toBeLessThanOrEqual(140);
        expect(value, `${locale}.${key}`).not.toMatch(/[\u2014\u2013]/);
        expect(value.toLowerCase(), `${locale}.${key}`).not.toContain('assistant');
        expect(value.toLowerCase(), `${locale}.${key}`).not.toContain('trợ lý');
      }
    }
  });
});
