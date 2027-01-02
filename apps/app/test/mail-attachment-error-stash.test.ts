// SPDX-License-Identifier: AGPL-3.0-only
// Direct unit tests for the pure Mail composer attachment-error stash reducer (#13891).
import { describe, expect, it } from 'vitest';
import {
  createAttachmentErrorStashState,
  reduceAttachmentErrorStash,
  type AttachmentErrorStashAction,
  type AttachmentErrorStashState,
} from '../src/lib/mail-attachment-error-stash.ts';

function file(name: string, size = 1024, lastModified = 1000) {
  return { name, size, lastModified };
}

function applyAll(
  initial: AttachmentErrorStashState,
  actions: readonly AttachmentErrorStashAction[],
): AttachmentErrorStashState {
  return actions.reduce(reduceAttachmentErrorStash, initial);
}

describe('reduceAttachmentErrorStash', () => {
  it('parks outgoing draft A failures under draft:<id> on direct switch to draft B and restores A without leaking to B', () => {
    const fA = file('hop-dong-a.pdf', 2048, 10);
    const fB = file('bao-gia-b.pdf', 4096, 20);

    const state = applyAll(createAttachmentErrorStashState(), [
      {
        type: 'record',
        sessionId: 1,
        activeSessionId: 1,
        file: fA,
        reason: 'Upload failed A',
      },
      // Direct switch from draft A (session 1) to draft B (session 2) via openMessageInComposer.
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        clearIfEmpty: true,
        allowMailboxFallback: false,
      },
      {
        type: 'restore',
        nextSessionId: 2,
        draftId: 'draft-b',
        mailboxId: 'mb-1',
        allowMailboxFallback: false,
      },
    ]);

    expect(state.active).toBeNull();
    expect(state.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual(['hop-dong-a.pdf']);

    // Draft B hits its own failure, then user switches back to draft A.
    const backToA = applyAll(state, [
      {
        type: 'record',
        sessionId: 2,
        activeSessionId: 2,
        file: fB,
        reason: 'Upload failed B',
      },
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: 'draft-b',
        mailboxId: 'mb-1',
        clearIfEmpty: true,
        allowMailboxFallback: false,
      },
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        allowMailboxFallback: false,
      },
    ]);

    expect(backToA.active?.sessionId).toBe(3);
    expect(backToA.active?.failures.map((e) => e.filename)).toEqual(['hop-dong-a.pdf']);
    expect(backToA.parked.has('draft:draft-a')).toBe(false);
    expect(backToA.parked.get('draft:draft-b')?.failures.map((e) => e.filename)).toEqual(['bao-gia-b.pdf']);
  });

  it('preserves failure when switching directly to the same draft via openMessageInComposer', () => {
    const fA = file('invoice.pdf', 500, 1);
    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 4, activeSessionId: 4, file: fA, reason: 'Timeout' },
      {
        type: 'park',
        outgoingSessionId: 4,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        clearIfEmpty: true,
        allowMailboxFallback: false,
      },
      {
        type: 'restore',
        nextSessionId: 5,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        allowMailboxFallback: false,
      },
    ]);

    expect(state.active?.sessionId).toBe(5);
    expect(state.active?.failures.map((e) => e.filename)).toEqual(['invoice.pdf']);
    expect(state.parked.size).toBe(0);
  });

  it('tracks A->B->A implicit first-save lineage even when session 1 had no error before the first switch', () => {
    const fLate = file('late-on-s3.pdf', 1500, 30);

    const state = applyAll(createAttachmentErrorStashState(), [
      // S1 leaves mb-1 -> mb-2 while unsaved; switch assigns chainToken 77 and starts first save.
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 77,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      // S3 returns to mb-1 before the first save finishes.
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 77,
        allowMailboxFallback: true,
      },
      // User attaches a file on S3 that fails.
      { type: 'record', sessionId: 3, activeSessionId: 3, file: fLate, reason: 'Network error' },
      // User switches away again (or closes S3) while S1's first save is still in flight.
      {
        type: 'park',
        outgoingSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 77,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      // S1's first save resolves with draft-a (even if effectiveChainToken was null at enqueue).
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: null,
        requireMatchingSession: true,
        activeSessionId: 4,
        activeDraftId: null,
        activeHasLiveDraft: false,
      },
    ]);

    expect(state.parked.has('mailbox:mb-1:chain:77')).toBe(false);
    expect(state.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual([
      'late-on-s3.pdf',
    ]);
  });

  it('merges mailbox: and draft: entries without dropping distinct files or duplicating identical ones on promote', () => {
    const fFromMailbox = file('mailbox-only.pdf', 100, 1);
    const fFromDraft = file('draft-only.pdf', 200, 2);
    const fShared = file('shared.pdf', 300, 3);

    const state = applyAll(createAttachmentErrorStashState(), [
      // S1 starts unsaved in mb-1 and parks fFromMailbox + fShared under mailbox:mb-1.
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fFromMailbox, reason: 'MB fail' },
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fShared, reason: 'Old reason' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 10,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      // After draft-a id is recorded on a later session S3, an aborted upload stashes into draft:draft-a.
      {
        type: 'stashUnattached',
        files: [fFromDraft, fShared],
        startSessionId: 3,
        activeSessionId: 4,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Newer abort reason',
      },
      // Promote mailbox:mb-1 into draft:draft-a; both entries must merge with newer session reason winning.
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: 10,
        requireMatchingSession: true,
        activeSessionId: 4,
        activeDraftId: null,
        activeHasLiveDraft: false,
      },
    ]);

    expect(state.parked.has('mailbox:mb-1:chain:10')).toBe(false);
    const promoted = state.parked.get('draft:draft-a');
    expect(promoted?.failures.map((e) => e.filename)).toEqual([
      'mailbox-only.pdf',
      'draft-only.pdf',
      'shared.pdf',
    ]);
    const shared = promoted?.failures.find((e) => e.filename === 'shared.pdf');
    expect(shared?.reason).toBe('Newer abort reason');
  });

  it('keeps failures when closing an unsaved draft during its first save and promotes them on save completion', () => {
    const f1 = file('contract.pdf', 800, 50);
    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 10, activeSessionId: 10, file: f1, reason: 'Upload failed' },
      // User closes unsaved draft while first save is in flight (allowMailboxFallback: true).
      {
        type: 'park',
        outgoingSessionId: 10,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      // User immediately opens an unrelated saved draft B; B must not inherit mb-1 errors.
      {
        type: 'restore',
        nextSessionId: 11,
        draftId: 'draft-b',
        mailboxId: 'mb-1',
        allowMailboxFallback: false,
      },
    ]);

    expect(state.active).toBeNull();
    expect(state.parked.get('mailbox:mb-1:session:10')?.failures.map((e) => e.filename)).toEqual([
      'contract.pdf',
    ]);

    // First save resolves with draft-a; failure promotes to draft:draft-a without bleeding into draft-b.
    const promoted = reduceAttachmentErrorStash(state, {
      type: 'promote',
      mailboxId: 'mb-1',
      draftId: 'draft-a',
      originSessionId: 10,
      chainToken: null,
      requireMatchingSession: true,
      activeSessionId: 11,
      activeDraftId: 'draft-b',
      activeHasLiveDraft: true,
    });

    expect(promoted.active).toBeNull();
    expect(promoted.parked.has('mailbox:mb-1:session:10')).toBe(false);
    expect(promoted.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual([
      'contract.pdf',
    ]);
  });

  it('merges promoted failures straight into live active state when the same A->B->A draft is open', () => {
    const fAbort = file('aborted.pdf', 700, 9);
    const state = applyAll(createAttachmentErrorStashState(), [
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 55,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      {
        type: 'stashUnattached',
        files: [fAbort],
        startSessionId: 1,
        activeSessionId: 2,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Aborted on switch',
      },
      // Return to mb-1 (S3), still unsaved while first save resolves.
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 55,
        allowMailboxFallback: true,
      },
    ]);

    expect(state.active?.sessionId).toBe(3);
    expect(state.active?.failures.map((e) => e.filename)).toEqual(['aborted.pdf']);

    // Another late abort lands in mailbox:mb-1 before promote runs.
    const fLate = file('late-second.pdf', 700, 10);
    const withLate = applyAll(state, [
      {
        type: 'stashUnattached',
        files: [fLate],
        startSessionId: 1,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Late abort',
      },
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: 55,
        requireMatchingSession: true,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: 55,
        activeHasLiveDraft: true,
      },
    ]);

    expect(withLate.parked.has('mailbox:mb-1:chain:55')).toBe(false);
    expect(withLate.parked.has('draft:draft-a')).toBe(false);
    expect(withLate.active?.sessionId).toBe(3);
    expect(withLate.active?.failures.map((e) => e.filename)).toEqual([
      'late-second.pdf',
      'aborted.pdf',
    ]);
  });

  it('drops orphaned mailbox stash when a closed unsaved draft first save fails without stealing another draft entry', () => {
    const fA = file('a.pdf', 100, 1);
    const fB = file('b.pdf', 100, 2);

    const stateA = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA, reason: 'Fail A' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
    ]);
    const cleaned = reduceAttachmentErrorStash(stateA, {
      type: 'dropOrphanedMailbox',
      mailboxId: 'mb-1',
      originSessionId: 1,
      chainToken: null,
    });
    expect(cleaned.parked.has('mailbox:mb-1:session:1')).toBe(false);

    // Session 2 parking with a distinct chain keeps session 1's entry isolated, and session 1 cleanup
    // removes only session 1 without touching session 2.
    const stateB = applyAll(stateA, [
      { type: 'record', sessionId: 2, activeSessionId: 2, file: fB, reason: 'Fail B' },
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 22,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      {
        type: 'dropOrphanedMailbox',
        mailboxId: 'mb-1',
        originSessionId: 1,
        chainToken: null,
      },
    ]);
    expect(stateB.parked.has('mailbox:mb-1:session:1')).toBe(false);
    expect(stateB.parked.get('mailbox:mb-1:chain:22')?.failures.map((e) => e.filename)).toEqual([
      'b.pdf',
    ]);
  });

  it('never resurrects failures for a discarded A->B->A lineage and never steals unrelated mailbox entries', () => {
    const fA = file('discarded.pdf', 100, 1);
    const fB = file('fresh-b.pdf', 200, 2);

    const afterDiscard = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA, reason: 'Fail A' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 99,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 99,
        allowMailboxFallback: true,
      },
      // Discard S3 (which shares chainToken 99 with S1).
      {
        type: 'discard',
        sessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 99,
      },
      // Late abort from S1 must be ignored because chain 99 was discarded.
      {
        type: 'stashUnattached',
        files: [fA],
        startSessionId: 1,
        activeSessionId: 4,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Late abort after discard',
      },
    ]);

    expect(afterDiscard.active).toBeNull();
    expect(afterDiscard.parked.has('mailbox:mb-1:chain:99')).toBe(false);

    // Unrelated unsaved draft B (S5, chain 120) parks under mailbox:mb-1:chain:120.
    const withB = applyAll(afterDiscard, [
      { type: 'record', sessionId: 5, activeSessionId: 5, file: fB, reason: 'Fail B' },
      {
        type: 'park',
        outgoingSessionId: 5,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 120,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      // Discarded S1's first save resolves: must not promote or delete B's mailbox:mb-1:chain:120 entry.
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: 99,
        requireMatchingSession: true,
      },
    ]);

    expect(withB.parked.has('draft:draft-a')).toBe(false);
    expect(withB.parked.get('mailbox:mb-1:chain:120')?.failures.map((e) => e.filename)).toEqual([
      'fresh-b.pdf',
    ]);
  });

  it('clears a retried file from parked draft stash and live reopened draft without touching unrelated mailbox entries', () => {
    const f1 = file('retry-ok.pdf', 300, 1);
    const f2 = file('still-bad.pdf', 400, 2);
    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: f1, reason: 'Err 1' },
      { type: 'record', sessionId: 1, activeSessionId: 1, file: f2, reason: 'Err 2' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        clearIfEmpty: true,
        allowMailboxFallback: false,
      },
      // Unrelated unsaved draft in mb-1 happens to have same filename f1 failing.
      { type: 'record', sessionId: 2, activeSessionId: 2, file: f1, reason: 'Other draft err' },
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 200,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      // Old session 1 retry upload succeeds for draft-a.
      {
        type: 'clearFile',
        sessionId: 1,
        activeSessionId: 3,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        file: f1,
      },
    ]);

    expect(state.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual([
      'still-bad.pdf',
    ]);
    expect(state.parked.get('mailbox:mb-1:chain:200')?.failures.map((e) => e.filename)).toEqual([
      'retry-ok.pdf',
    ]);
  });

  it('clears stale draft entry on park when clearIfEmpty is true so dismissed errors do not resurrect', () => {
    const fA = file('dismissed.pdf', 250, 1);
    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA, reason: 'Err' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        clearIfEmpty: true,
        allowMailboxFallback: false,
      },
      // Re-park with empty active state (user dismissed banner).
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        clearIfEmpty: true,
        allowMailboxFallback: false,
      },
    ]);

    expect(state.parked.has('draft:draft-a')).toBe(false);
  });

  it('merges parked draft failures into rebound active state on conflict reload', () => {
    const fLive = file('live.pdf', 100, 1);
    const fParked = file('parked.pdf', 200, 2);
    const state = applyAll(createAttachmentErrorStashState(), [
      {
        type: 'stashUnattached',
        files: [fParked],
        startSessionId: 1,
        activeSessionId: 2,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Parked abort',
      },
      { type: 'record', sessionId: 2, activeSessionId: 2, file: fLive, reason: 'Live fail' },
      {
        type: 'rebind',
        fromSessionId: 2,
        nextSessionId: 3,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
      },
    ]);

    expect(state.parked.has('draft:draft-a')).toBe(false);
    expect(state.active?.sessionId).toBe(3);
    expect(state.active?.failures.map((e) => e.filename)).toEqual(['parked.pdf', 'live.pdf']);
  });

  it('does not cross-contaminate when an unparked switch is followed by a parked switch or conflicting draft ids', () => {
    const fA = file('draft-a-missing.pdf', 100, 1);
    const state = applyAll(createAttachmentErrorStashState(), [
      // Draft A (S1) leaves mb-1 -> mb-2 unparked (no chainToken passed).
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      // Draft B (S2) parks with chainToken 1 and returns as S3.
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: 'draft-b',
        mailboxId: 'mb-2',
        chainToken: 1,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: 'draft-b',
        mailboxId: 'mb-2',
        chainToken: 1,
        allowMailboxFallback: true,
      },
      // Draft A's upload loop aborts and stashes under draft-a: must not leak onto live draft-b.
      {
        type: 'stashUnattached',
        files: [fA],
        startSessionId: 1,
        activeSessionId: 3,
        activeDraftId: 'draft-b',
        activeChainToken: 1,
        activeHasLiveDraft: true,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Aborted on switch',
      },
    ]);

    expect(state.active).toBeNull();
    expect(state.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual([
      'draft-a-missing.pdf',
    ]);
  });

  it('never lets a chained unsaved draft claim a chainless orphan mailbox entry', () => {
    const fOrphan = file('orphan.pdf', 150, 1);
    const state = applyAll(createAttachmentErrorStashState(), [
      // Chainless orphan parked under mailbox:mb-1.
      {
        type: 'stashUnattached',
        files: [fOrphan],
        startSessionId: 1,
        activeSessionId: 2,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        allowMailboxStash: true,
        reason: 'Orphan abort',
      },
      // New unsaved draft C (S3, chainToken 42) leaves mb-1 -> mb-2 with no failures, then returns.
      {
        type: 'park',
        outgoingSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 42,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 4,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 42,
        allowMailboxFallback: true,
      },
    ]);

    expect(state.active).toBeNull();
    expect(state.parked.get('mailbox:mb-1:session:1')?.failures.map((e) => e.filename)).toEqual([
      'orphan.pdf',
    ]);
  });

  it('skips creating a mailbox fallback orphan when allowMailboxStash is false', () => {
    const fSkipped = file('closed-unsaved.pdf', 150, 1);
    const state = reduceAttachmentErrorStash(createAttachmentErrorStashState(), {
      type: 'stashUnattached',
      files: [fSkipped],
      startSessionId: 1,
      activeSessionId: 2,
      activeDraftId: null,
      activeHasLiveDraft: false,
      draftId: null,
      mailboxId: 'mb-1',
      allowMailboxStash: false,
      reason: 'Aborted after close',
    });

    expect(state.parked.size).toBe(0);
    expect(state.active).toBeNull();
  });

  it('keeps newer live active failure reason on fileKey collisions during promote and rebind', () => {
    const fShared = file('shared.pdf', 500, 10);

    // Promote case: S3 has newer live failure while mailbox:mb-1 holds an older reason for the same file.
    const afterPromote = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fShared, reason: 'Older MB reason' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 88,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 88,
        allowMailboxFallback: true,
      },
      // Re-record older reason in mailbox stash via late abort from S1, while S3 records newer live reason.
      {
        type: 'stashUnattached',
        files: [fShared],
        startSessionId: 1,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Older abort reason',
      },
      { type: 'record', sessionId: 3, activeSessionId: 3, file: fShared, reason: 'Newer live reason' },
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: 88,
        requireMatchingSession: true,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: 88,
        activeHasLiveDraft: true,
      },
    ]);

    expect(afterPromote.active?.failures).toHaveLength(1);
    expect(afterPromote.active?.failures[0]?.reason).toBe('Newer live reason');

    // Rebind case: live active reason beats parked draft reason for the same file.
    const afterRebind = applyAll(createAttachmentErrorStashState(), [
      {
        type: 'stashUnattached',
        files: [fShared],
        startSessionId: 1,
        activeSessionId: 2,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Older parked reason',
      },
      { type: 'record', sessionId: 2, activeSessionId: 2, file: fShared, reason: 'Newer live reason' },
      {
        type: 'rebind',
        fromSessionId: 2,
        nextSessionId: 3,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
      },
    ]);

    expect(afterRebind.active?.failures).toHaveLength(1);
    expect(afterRebind.active?.failures[0]?.reason).toBe('Newer live reason');
  });

  it('clears a retried file from live active state across A->B->A before draftId is written back', () => {
    const fRetry = file('retry.pdf', 300, 1);
    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fRetry, reason: 'Temp error' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 66,
        clearIfEmpty: true,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 66,
        allowMailboxFallback: true,
      },
      {
        type: 'clearFile',
        sessionId: 1,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: 66,
        activeHasLiveDraft: true,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        chainToken: 66,
        file: fRetry,
      },
    ]);

    expect(state.active).toBeNull();
  });

  it('caps parked entries FIFO at 64 to keep memory bounded', () => {
    const actions: AttachmentErrorStashAction[] = [];
    for (let i = 0; i < 70; i += 1) {
      actions.push({
        type: 'stashUnattached',
        files: [file(`f-${i}.pdf`, 100 + i, i)],
        startSessionId: i + 1,
        activeSessionId: 999,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: `draft-${i}`,
        mailboxId: 'mb-1',
        reason: 'Err',
      });
    }
    const state = applyAll(createAttachmentErrorStashState(), actions);
    expect(state.parked.size).toBe(64);
    expect(state.parked.has('draft:draft-0')).toBe(false);
    expect(state.parked.has('draft:draft-69')).toBe(true);
  });

  it('folds existing draft:<id> into live active state on promote even when mailbox:<id> is already empty', () => {
    const fParked = file('already-on-draft.pdf', 300, 1);
    const state = applyAll(createAttachmentErrorStashState(), [
      {
        type: 'stashUnattached',
        files: [fParked],
        startSessionId: 1,
        activeSessionId: 3,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Late abort',
      },
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: 77,
        requireMatchingSession: true,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: 77,
        activeHasLiveDraft: true,
      },
    ]);

    expect(state.parked.has('draft:draft-a')).toBe(false);
    expect(state.active?.sessionId).toBe(3);
    expect(state.active?.failures.map((e) => e.filename)).toEqual(['already-on-draft.pdf']);
  });

  it('folds draft:<id> into live active state on promote even when an unrelated mailbox:<id> entry exists', () => {
    const fUnrelated = file('unrelated-orphan.pdf', 100, 1);
    const fDraft = file('on-draft-a.pdf', 200, 2);
    const state = applyAll(createAttachmentErrorStashState(), [
      // Unrelated chainless entry under mailbox:mb-1.
      {
        type: 'stashUnattached',
        files: [fUnrelated],
        startSessionId: 9,
        activeSessionId: 3,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Orphan',
      },
      // Draft A's aborted upload already landed under draft:draft-a.
      {
        type: 'stashUnattached',
        files: [fDraft],
        startSessionId: 1,
        activeSessionId: 3,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Draft abort',
      },
      // Promote for draft-a must fold draft:draft-a into live S3 without touching the unrelated mailbox entry.
      {
        type: 'promote',
        mailboxId: 'mb-1',
        draftId: 'draft-a',
        originSessionId: 1,
        chainToken: 77,
        requireMatchingSession: true,
        activeSessionId: 3,
        activeDraftId: null,
        activeChainToken: 77,
        activeHasLiveDraft: true,
      },
    ]);

    expect(state.parked.has('draft:draft-a')).toBe(false);
    expect(state.parked.get('mailbox:mb-1:session:9')?.failures.map((e) => e.filename)).toEqual([
      'unrelated-orphan.pdf',
    ]);
    expect(state.active?.sessionId).toBe(3);
    expect(state.active?.failures.map((e) => e.filename)).toEqual(['on-draft-a.pdf']);
  });

  it('respects allowMailboxFallback: false when draftId is null so unrelated failed-send messages do not inherit closed unsaved draft errors', () => {
    const fA = file('unsaved-a.pdf', 320, 11);
    const parkedA = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA, reason: 'Upload failed A' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
    ]);

    // Open an unrelated failed-send message B (draftId: null) via openMessageInComposer (allowMailboxFallback: false).
    const openedB = reduceAttachmentErrorStash(parkedA, {
      type: 'restore',
      nextSessionId: 2,
      draftId: null,
      mailboxId: 'mb-1',
      chainToken: null,
      allowMailboxFallback: false,
    });

    expect(openedB.active).toBeNull();
    expect(openedB.parked.get('mailbox:mb-1:session:1')?.failures.map((e) => e.filename)).toEqual([
      'unsaved-a.pdf',
    ]);

    // When A's first save resolves, A's error promotes to draft:draft-a without bleeding into live B.
    const promotedA = reduceAttachmentErrorStash(openedB, {
      type: 'promote',
      mailboxId: 'mb-1',
      draftId: 'draft-a',
      originSessionId: 1,
      chainToken: null,
      requireMatchingSession: true,
      activeSessionId: 2,
      activeDraftId: null,
      activeChainToken: null,
      activeHasLiveDraft: true,
    });

    expect(promotedA.active).toBeNull();
    expect(promotedA.parked.has('mailbox:mb-1:session:1')).toBe(false);
    expect(promotedA.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual([
      'unsaved-a.pdf',
    ]);

    // Defensive check: allowMailboxFallback: false also blocks claiming a matching chainToken when draftId is null.
    const parkedChained = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 5, activeSessionId: 5, file: fA, reason: 'Chained fail' },
      {
        type: 'park',
        outgoingSessionId: 5,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 55,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 6,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 55,
        allowMailboxFallback: false,
      },
    ]);

    expect(parkedChained.active).toBeNull();
    expect(
      parkedChained.parked.get('mailbox:mb-1:chain:55')?.failures.map((e) => e.filename),
    ).toEqual(['unsaved-a.pdf']);
  });

  it('isolates multiple closed unsaved drafts without chain tokens in the same mailbox and promotes each warning to its own draft', () => {
    const fA = file('draft-a.pdf', 100, 1);
    const fB = file('draft-b.pdf', 200, 2);

    const bothParked = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA, reason: 'Fail A' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      { type: 'record', sessionId: 2, activeSessionId: 2, file: fB, reason: 'Fail B' },
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
    ]);

    expect(
      bothParked.parked.get('mailbox:mb-1:session:1')?.failures.map((e) => e.filename),
    ).toEqual(['draft-a.pdf']);
    expect(
      bothParked.parked.get('mailbox:mb-1:session:2')?.failures.map((e) => e.filename),
    ).toEqual(['draft-b.pdf']);

    const afterPromoteA = reduceAttachmentErrorStash(bothParked, {
      type: 'promote',
      mailboxId: 'mb-1',
      draftId: 'draft-a',
      originSessionId: 1,
      chainToken: null,
      requireMatchingSession: true,
    });
    expect(afterPromoteA.parked.has('mailbox:mb-1:session:1')).toBe(false);
    expect(afterPromoteA.parked.get('draft:draft-a')?.failures.map((e) => e.filename)).toEqual([
      'draft-a.pdf',
    ]);
    expect(
      afterPromoteA.parked.get('mailbox:mb-1:session:2')?.failures.map((e) => e.filename),
    ).toEqual(['draft-b.pdf']);

    const afterPromoteB = reduceAttachmentErrorStash(afterPromoteA, {
      type: 'promote',
      mailboxId: 'mb-1',
      draftId: 'draft-b',
      originSessionId: 2,
      chainToken: null,
      requireMatchingSession: true,
    });
    expect(afterPromoteB.parked.has('mailbox:mb-1:session:2')).toBe(false);
    expect(afterPromoteB.parked.get('draft:draft-b')?.failures.map((e) => e.filename)).toEqual([
      'draft-b.pdf',
    ]);
  });

  it('isolates multiple chained unsaved drafts across late aborts, restore, and promote', () => {
    const fA1 = file('a-first.pdf', 100, 1);
    const fA2 = file('a-abort.pdf', 120, 2);
    const fB1 = file('b-first.pdf', 200, 3);

    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA1, reason: 'Fail A1' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 101,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      { type: 'record', sessionId: 2, activeSessionId: 2, file: fB1, reason: 'Fail B1' },
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 202,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      // Late abort from draft A appends to chain 101 without overwriting chain 202.
      {
        type: 'stashUnattached',
        files: [fA2],
        startSessionId: 1,
        activeSessionId: 9,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Aborted A2',
      },
    ]);

    expect(state.parked.get('mailbox:mb-1:chain:101')?.failures.map((e) => e.filename)).toEqual([
      'a-first.pdf',
      'a-abort.pdf',
    ]);
    expect(state.parked.get('mailbox:mb-1:chain:202')?.failures.map((e) => e.filename)).toEqual([
      'b-first.pdf',
    ]);

    const restoredA = reduceAttachmentErrorStash(state, {
      type: 'restore',
      nextSessionId: 3,
      draftId: null,
      mailboxId: 'mb-1',
      chainToken: 101,
      allowMailboxFallback: true,
    });
    expect(restoredA.active?.sessionId).toBe(3);
    expect(restoredA.active?.failures.map((e) => e.filename)).toEqual([
      'a-first.pdf',
      'a-abort.pdf',
    ]);
    expect(restoredA.parked.has('mailbox:mb-1:chain:101')).toBe(false);
    expect(
      restoredA.parked.get('mailbox:mb-1:chain:202')?.failures.map((e) => e.filename),
    ).toEqual(['b-first.pdf']);

    const promotedB = reduceAttachmentErrorStash(restoredA, {
      type: 'promote',
      mailboxId: 'mb-1',
      draftId: 'draft-b',
      originSessionId: 2,
      chainToken: 202,
      requireMatchingSession: true,
      activeSessionId: 3,
      activeDraftId: null,
      activeChainToken: 101,
      activeHasLiveDraft: true,
    });
    expect(promotedB.active?.failures.map((e) => e.filename)).toEqual([
      'a-first.pdf',
      'a-abort.pdf',
    ]);
    expect(promotedB.parked.has('mailbox:mb-1:chain:202')).toBe(false);
    expect(promotedB.parked.get('draft:draft-b')?.failures.map((e) => e.filename)).toEqual([
      'b-first.pdf',
    ]);
  });

  it('migrates a session-scoped entry to a chain-scoped key without duplicating or leaving stale keys', () => {
    const f1 = file('shared-transition.pdf', 150, 1);
    const f2 = file('later-transition.pdf', 250, 2);

    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: f1, reason: 'Initial error' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      { type: 'record', sessionId: 1, activeSessionId: 1, file: f1, reason: 'Updated error' },
      { type: 'record', sessionId: 1, activeSessionId: 1, file: f2, reason: 'Second error' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: 77,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
    ]);

    expect(state.parked.has('mailbox:mb-1:session:1')).toBe(false);
    const migrated = state.parked.get('mailbox:mb-1:chain:77');
    expect(migrated?.failures.map((e) => e.filename)).toEqual([
      'shared-transition.pdf',
      'later-transition.pdf',
    ]);
    expect(migrated?.failures[0]?.reason).toBe('Updated error');
  });

  it('preserves active > existing targetKey > stale mailbox entry precedence on park collisions at the same sessionId', () => {
    const fShared = file('collision.pdf', 100, 1);
    const fOther = file('other-live.pdf', 200, 2);

    const state = applyAll(createAttachmentErrorStashState(), [
      // Older session-scoped mailbox entry at sessionId 1.
      {
        type: 'stashUnattached',
        files: [fShared],
        startSessionId: 1,
        activeSessionId: 9,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: null,
        mailboxId: 'mb-1',
        reason: 'Stale mailbox reason',
      },
      // Newer draft-scoped entry at the same sessionId 1.
      {
        type: 'stashUnattached',
        files: [fShared],
        startSessionId: 1,
        activeSessionId: 9,
        activeDraftId: null,
        activeHasLiveDraft: false,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        reason: 'Newer draft reason',
      },
      // Re-record a different file on active session 1 and park to draft-a.
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fOther, reason: 'Live error' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: 'draft-a',
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
    ]);

    expect(state.parked.has('mailbox:mb-1:session:1')).toBe(false);
    const parked = state.parked.get('draft:draft-a');
    expect(parked?.failures.find((e) => e.filename === 'collision.pdf')?.reason).toBe(
      'Newer draft reason',
    );
    expect(parked?.failures.find((e) => e.filename === 'other-live.pdf')?.reason).toBe(
      'Live error',
    );
  });

  it('does not sweep session-scoped mailbox entries on chainless restore even when allowMailboxFallback is true', () => {
    const fA = file('session-a.pdf', 100, 1);
    const fB = file('session-b.pdf', 200, 2);

    const state = applyAll(createAttachmentErrorStashState(), [
      { type: 'record', sessionId: 1, activeSessionId: 1, file: fA, reason: 'Fail A' },
      {
        type: 'park',
        outgoingSessionId: 1,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      { type: 'record', sessionId: 2, activeSessionId: 2, file: fB, reason: 'Fail B' },
      {
        type: 'park',
        outgoingSessionId: 2,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        clearIfEmpty: false,
        allowMailboxFallback: true,
      },
      {
        type: 'restore',
        nextSessionId: 3,
        draftId: null,
        mailboxId: 'mb-1',
        chainToken: null,
        allowMailboxFallback: true,
      },
    ]);

    expect(state.active).toBeNull();
    expect(state.parked.get('mailbox:mb-1:session:1')?.failures.map((e) => e.filename)).toEqual([
      'session-a.pdf',
    ]);
    expect(state.parked.get('mailbox:mb-1:session:2')?.failures.map((e) => e.filename)).toEqual([
      'session-b.pdf',
    ]);
  });
});
