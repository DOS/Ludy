// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static wiring tests for mobile RecordMeetingScreen resilience fixes (#9979):
// orphaned active-recording reconciliation on OS interruption, protected queue loads,
// live noteDraft flush on Stop & Save, and held-discard / clear-completed concurrency locks.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AudioRecorderStatus } from '../src/platform/audio-recorder.ts';
import { createActiveRecordingStore } from '../src/screens/meetings/active-recording.ts';
import {
  appendPendingRecordingNote,
  countNotesBodyPoints,
  flushDraftIntoPendingNotes,
  MAX_NOTE_ELAPSED_SECONDS,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  shouldClearOrphanedActiveRecording,
  type PendingRecordingNote,
} from '../src/screens/meetings/recording-model.ts';

describe('shouldClearOrphanedActiveRecording (#9979)', () => {
  it('returns true only when recorderState is idle, hasActiveRecording is true, and both locks are false', () => {
    const states: readonly AudioRecorderStatus['state'][] = ['idle', 'recording', 'paused', 'unavailable'];
    const flags = [false, true] as const;

    for (const recorderState of states) {
      for (const hasActiveRecording of flags) {
        for (const startLockActive of flags) {
          for (const actionLockActive of flags) {
            const expected =
              recorderState === 'idle' &&
              hasActiveRecording &&
              !startLockActive &&
              !actionLockActive;
            expect(
              shouldClearOrphanedActiveRecording({
                recorderState,
                hasActiveRecording,
                startLockActive,
                actionLockActive,
              }),
              `state=${recorderState} active=${String(hasActiveRecording)} startLock=${String(startLockActive)} actionLock=${String(actionLockActive)}`,
            ).toBe(expected);
          }
        }
      }
    }
  });

  it('reconciles activeRecordingStore cleanly when OS interrupts recording and preserves it while locked', () => {
    const store = createActiveRecordingStore();
    store.set({
      serverUrl: 'https://ludy.test',
      orgId: '11111111-1111-4111-8111-111111111111',
      orgSlug: 'acme',
      userId: 'user-1',
      title: 'Họp giao ban',
      language: 'vi',
      visibility: 'attendees',
      consentMethod: 'told_at_start',
      consentPolicy: 'standard',
      pendingNotes: [],
    });

    // While start/stop lock is held, an idle probe must NOT clear activeStore.
    expect(
      shouldClearOrphanedActiveRecording({
        recorderState: 'idle',
        hasActiveRecording: store.get() !== null,
        startLockActive: true,
        actionLockActive: false,
      }),
    ).toBe(false);
    expect(store.get()).not.toBeNull();

    // Once locks are clear and recorder reports idle, activeStore is reconciled and cleared.
    const shouldClear = shouldClearOrphanedActiveRecording({
      recorderState: 'idle',
      hasActiveRecording: store.get() !== null,
      startLockActive: false,
      actionLockActive: false,
    });
    expect(shouldClear).toBe(true);
    if (shouldClear) store.clear();
    expect(store.get()).toBeNull();
  });
});

describe('flushDraftIntoPendingNotes (#9979)', () => {
  it('appends trimmed and sanitized noteDraft at recorded durationMs without mutating input', () => {
    const initial: PendingRecordingNote[] = [{ elapsedSeconds: 12, text: 'Mở đầu' }];
    const snapshot = initial.map((n) => ({ ...n }));

    const flushed = flushDraftIntoPendingNotes(initial, '  Chốt\ngiá\u0007 với khách  ', 65_900);
    expect(flushed).toEqual([
      { elapsedSeconds: 12, text: 'Mở đầu' },
      { elapsedSeconds: 65, text: 'Chốt giá với khách' },
    ]);
    expect(initial).toEqual(snapshot);

    // Null or undefined pendingNotes starts a fresh array safely.
    expect(flushDraftIntoPendingNotes(undefined, 'Ghi chú cuối', 3_000)).toEqual([
      { elapsedSeconds: 3, text: 'Ghi chú cuối' },
    ]);
    expect(flushDraftIntoPendingNotes(null, 'Ghi chú cuối', -500)).toEqual([
      { elapsedSeconds: 0, text: 'Ghi chú cuối' },
    ]);
    expect(flushDraftIntoPendingNotes([], 'Cuộc họp dài', (MAX_NOTE_ELAPSED_SECONDS + 500) * 1000)).toEqual([
      { elapsedSeconds: MAX_NOTE_ELAPSED_SECONDS, text: 'Cuộc họp dài' },
    ]);
  });

  it('ignores empty, whitespace-only, and control-character-only drafts', () => {
    const existing: PendingRecordingNote[] = [{ elapsedSeconds: 10 }];
    expect(flushDraftIntoPendingNotes(existing, '', 20_000)).toEqual(existing);
    expect(flushDraftIntoPendingNotes(existing, '   \n\t  ', 20_000)).toEqual(existing);
    expect(flushDraftIntoPendingNotes(existing, '\u0000\u0007\u001f', 20_000)).toEqual(existing);
    expect(flushDraftIntoPendingNotes(undefined, '   ', 20_000)).toEqual([]);
  });

  it('truncates single draft over NOTES_APPEND_TEXT_MAX and preserves existing notes when NOTES_BODY_MAX would overflow', () => {
    const longDraft = 'a'.repeat(NOTES_APPEND_TEXT_MAX + 40);
    const single = flushDraftIntoPendingNotes([], longDraft, 5_000);
    expect(single).toHaveLength(1);
    expect(single[0]?.text?.length).toBe(NOTES_APPEND_TEXT_MAX);

    // Fill existing notes near NOTES_BODY_MAX.
    const bigLine = 'x'.repeat(NOTES_APPEND_TEXT_MAX);
    let existing: PendingRecordingNote[] = [];
    while (countNotesBodyPoints(existing) + 1 + `[01:15] ${bigLine}`.length <= NOTES_BODY_MAX) {
      const added = appendPendingRecordingNote(existing, { durationMs: 75_000, text: bigLine });
      expect(added.ok).toBe(true);
      if (!added.ok) break;
      existing = added.notes;
    }

    const beforeCount = existing.length;
    const beforePoints = countNotesBodyPoints(existing);
    expect(beforePoints).toBeLessThanOrEqual(NOTES_BODY_MAX);

    // Overflowing draft is safely skipped while keeping every existing note intact.
    const overflowed = flushDraftIntoPendingNotes(existing, bigLine, 90_000);
    expect(overflowed).toEqual(existing);
    expect(overflowed).toHaveLength(beforeCount);
    expect(countNotesBodyPoints(overflowed)).toBe(beforePoints);
  });
});

describe('RecordMeetingScreen resilience wiring and guardrails (#9979)', () => {
  const mobileRoot = join(import.meta.dirname, '..');
  const recordSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/RecordMeetingScreen.tsx'), 'utf8');
  const modelSrc = readFileSync(join(mobileRoot, 'src/screens/meetings/recording-model.ts'), 'utf8');

  it('protects refreshQueue and ctrl.subscribe ctrl.load with try/catch/finally and mount/scope guards', () => {
    const refreshStart = recordSrc.indexOf('const refreshQueue = useCallback(async () => {');
    const effectStart = recordSrc.indexOf('const unsub = ctrl.subscribe(() => {', refreshStart);
    const effectEnd = recordSrc.indexOf('}, [ctrl, scope, scopeKey, refreshQueue, onRecordingUploaded]);', effectStart);
    expect(refreshStart).toBeGreaterThan(-1);
    expect(effectStart).toBeGreaterThan(refreshStart);
    expect(effectEnd).toBeGreaterThan(effectStart);

    const refreshBody = recordSrc.slice(refreshStart, effectStart);
    expect(refreshBody).toContain('try {');
    expect(refreshBody).toContain('const loaded = await ctrl.load(scope);');
    expect(refreshBody).toContain('!mountedRef.current || scopeKeyRef.current !== targetKey');
    expect(refreshBody).toContain('} catch {');
    expect(refreshBody).toContain("t('meetings.record.error.generic')");
    expect(refreshBody).toContain('} finally {');
    expect(refreshBody).toContain('setLoadingQueue(false);');

    const subscribeBody = recordSrc.slice(effectStart, effectEnd);
    expect(subscribeBody).toContain('ctrl');
    expect(subscribeBody).toContain('.load(scope)');
    expect(subscribeBody).toContain('!mountedRef.current');
    expect(subscribeBody).toContain('scopeKeyRef.current !== targetKey');
    expect(subscribeBody).toContain('.catch(() => undefined)');
    expect(subscribeBody).toContain('.finally(');
  });

  it('re-syncs recorder.getStatus on foreground isAppActive and reconciles orphaned activeRecordingStore', () => {
    expect(recordSrc).toContain('shouldClearOrphanedActiveRecording');
    expect(recordSrc).toContain('const reconcileRecorderStatus = useCallback(');
    expect(recordSrc).toContain('activeStore.clear();');
    expect(recordSrc).toContain("tone: 'warn'");

    const fgIdx = recordSrc.indexOf('const wasActive = wasAppActiveRef.current;');
    expect(fgIdx).toBeGreaterThan(-1);
    const fgSlice = recordSrc.slice(fgIdx, fgIdx + 500);
    expect(fgSlice).toContain('if (!isAppActive || wasActive) return;');
    expect(fgSlice).toContain('.getStatus()');
    expect(fgSlice).toContain('reconcileRecorderStatus(status)');
  });

  it('flushes unsaved noteDraft via flushDraftIntoPendingNotes in handleStopAndSave before enqueueSafely and holdRecording', () => {
    const stopStart = recordSrc.indexOf('async function handleStopAndSave() {');
    const stopEnd = recordSrc.indexOf('async function handleSaveHeld() {', stopStart);
    expect(stopStart).toBeGreaterThan(-1);
    expect(stopEnd).toBeGreaterThan(stopStart);

    const stopBody = recordSrc.slice(stopStart, stopEnd);
    const flushPos = stopBody.indexOf('flushDraftIntoPendingNotes(');
    const holdNullScopePos = stopBody.indexOf("holdRecording(finalMeta, stopped.asset, 'invalid_scope')");
    const enqueuePos = stopBody.indexOf('enqueueSafely(scope, finalMeta, stopped.asset)');
    expect(flushPos).toBeGreaterThan(-1);
    expect(holdNullScopePos).toBeGreaterThan(flushPos);
    expect(enqueuePos).toBeGreaterThan(flushPos);
  });

  it('locks handleDiscardHeld with actionLockRef try/finally and guards clearCompleted with clearingCompletedRef/clearingCompleted', () => {
    const discardStart = recordSrc.indexOf('async function handleDiscardHeld() {');
    const discardEnd = recordSrc.indexOf('function holdRecording(', discardStart);
    expect(discardStart).toBeGreaterThan(-1);
    expect(discardEnd).toBeGreaterThan(discardStart);

    const discardBody = recordSrc.slice(discardStart, discardEnd);
    expect(discardBody).toContain('actionLockRef.current = true;');
    expect(discardBody).toContain('try {');
    expect(discardBody).toContain('} finally {');
    expect(discardBody).toContain('actionLockRef.current = false;');
    expect(discardBody).toContain('if (mountedRef.current)');

    const clearStart = recordSrc.indexOf('async function handleClearCompleted() {');
    const clearEnd = recordSrc.indexOf('async function enqueueSafely(', clearStart);
    expect(clearStart).toBeGreaterThan(-1);
    expect(clearEnd).toBeGreaterThan(clearStart);

    const clearBody = recordSrc.slice(clearStart, clearEnd);
    expect(clearBody).toContain('clearingCompletedRef.current');
    expect(clearBody).toContain('setClearingCompleted(true);');
    expect(clearBody).toContain('await ctrl.clearCompleted(targetScope);');
    expect(clearBody).toContain('setClearingCompleted(false);');
    expect(recordSrc).toContain('busy={clearingCompleted}');
    expect(recordSrc).toContain('onPress={() => void handleClearCompleted()}');
    expect(recordSrc).not.toContain('onPress={() => void ctrl.clearCompleted(scope)');
  });

  it('obeys mobile guardrails (zero kernel-contract refs, zero em dashes, zero console logs, zero dispose, live-region a11y)', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const src of [recordSrc, modelSrc]) {
      expect(src).not.toContain(forbiddenContract);
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
    }
    expect(recordSrc).not.toContain('recorder.dispose()');
    expect(recordSrc).toContain('accessibilityLiveRegion');
  });
});
