// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { RecordedMeetingAudio } from '../src/platform/audio-recorder.ts';
import {
  createActiveRecordingStore,
  createHeldRecordingStore,
  recordingBelongsTo,
  routeRefusedRecording,
  type ActiveRecordingSessionMeta,
  type HeldRecording,
} from '../src/screens/meetings/active-recording.ts';
import type { PendingRecordingNote } from '../src/screens/meetings/recording-model.ts';
import { SERVER } from './helpers.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makeMeta(overrides: Partial<ActiveRecordingSessionMeta> = {}): ActiveRecordingSessionMeta {
  return {
    serverUrl: SERVER,
    orgId: ORG_ID,
    orgSlug: 'acme-vn',
    userId: USER_UUID,
    title: 'Hop giao ban tuan',
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentPolicy: 'standard',
    ...overrides,
  };
}

function makeAsset(overrides: Partial<RecordedMeetingAudio> = {}): RecordedMeetingAudio {
  return {
    uri: 'file:///var/mobile/Library/Caches/ExpoAudio/held-01.m4a',
    filename: 'held-01.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: 4096,
    durationMs: 45_000,
    ...overrides,
  };
}

function makeHeld(overrides: Partial<HeldRecording> = {}): HeldRecording {
  return {
    meta: makeMeta(),
    asset: makeAsset(),
    reason: 'queue_full',
    ...overrides,
  };
}

describe('activeRecordingStore and heldRecordingStore listener isolation & safe subscribe (#10756)', () => {
  it('isolates throwing subscribers and handles mid-emit unsubscribe/subscribe in activeRecordingStore', () => {
    const store = createActiveRecordingStore();
    const events: string[] = [];

    let lateUnsub: (() => void) | null = null;
    let addedDuringEmitCalls = 0;

    const firstUnsub = store.subscribe(() => {
      events.push('first');
      firstUnsub();
      lateUnsub?.();
      store.subscribe(() => {
        addedDuringEmitCalls += 1;
      });
    });

    store.subscribe(() => {
      events.push('throwing');
      throw new Error('listener crash');
    });

    lateUnsub = store.subscribe(() => {
      events.push('skipped-unsubscribed');
    });

    store.subscribe(() => {
      events.push('survivor');
    });

    expect(() => store.set(makeMeta())).not.toThrow();
    expect(events).toEqual(['first', 'throwing', 'survivor']);
    expect(addedDuringEmitCalls).toBe(0);

    // Subsequent update invokes surviving listeners and the listener added during the first emit.
    events.length = 0;
    expect(() => store.update((cur) => ({ ...cur, title: 'Updated title' }))).not.toThrow();
    expect(events).toEqual(['throwing', 'survivor']);
    expect(addedDuringEmitCalls).toBe(1);

    // Clear also isolates throwing subscribers.
    events.length = 0;
    expect(() => store.clear()).not.toThrow();
    expect(events).toEqual(['throwing', 'survivor']);
    expect(addedDuringEmitCalls).toBe(2);
  });

  it('isolates throwing subscribers and handles mid-emit unsubscribe/subscribe in heldRecordingStore', () => {
    const store = createHeldRecordingStore();
    const events: string[] = [];

    let lateUnsub: (() => void) | null = null;
    let addedDuringEmitCalls = 0;

    const firstUnsub = store.subscribe(() => {
      events.push('first');
      firstUnsub();
      lateUnsub?.();
      store.subscribe(() => {
        addedDuringEmitCalls += 1;
      });
    });

    store.subscribe(() => {
      events.push('throwing');
      throw new Error('held listener crash');
    });

    lateUnsub = store.subscribe(() => {
      events.push('skipped-unsubscribed');
    });

    store.subscribe(() => {
      events.push('survivor');
    });

    expect(() => store.set(makeHeld())).not.toThrow();
    expect(events).toEqual(['first', 'throwing', 'survivor']);
    expect(addedDuringEmitCalls).toBe(0);

    events.length = 0;
    expect(() => store.clear()).not.toThrow();
    expect(events).toEqual(['throwing', 'survivor']);
    expect(addedDuringEmitCalls).toBe(1);
  });

  it('ignores non-function subscribe arguments and returns a no-op disposer in both stores', () => {
    const activeStore = createActiveRecordingStore();
    const heldStore = createHeldRecordingStore();
    const badListeners: unknown[] = [null, undefined, 'listener', 42, {}, []];

    for (const bad of badListeners) {
      const disposeActive = activeStore.subscribe(bad as () => void);
      const disposeHeld = heldStore.subscribe(bad as () => void);
      expect(typeof disposeActive).toBe('function');
      expect(typeof disposeHeld).toBe('function');
      expect(() => disposeActive()).not.toThrow();
      expect(() => disposeActive()).not.toThrow();
      expect(() => disposeHeld()).not.toThrow();
      expect(() => disposeHeld()).not.toThrow();
    }

    expect(() => activeStore.set(makeMeta())).not.toThrow();
    expect(() => heldStore.set(makeHeld())).not.toThrow();
    expect(activeStore.get()).not.toBeNull();
    expect(heldStore.get()).not.toBeNull();
  });
});

describe('fail-closed tenancy matching in matchesScope and recordingBelongsTo (#10756)', () => {
  it('rejects empty, whitespace, nullish, and malformed non-object inputs without throwing', () => {
    const store = createActiveRecordingStore();
    store.set(makeMeta());

    const malformedInputs: unknown[] = [null, undefined, '', 'acme', 0, true, []];
    for (const bad of malformedInputs) {
      expect(recordingBelongsTo(bad as ActiveRecordingSessionMeta, { serverUrl: SERVER, orgSlug: 'acme-vn', userId: USER_UUID })).toBe(false);
      expect(recordingBelongsTo(makeMeta(), bad as { serverUrl: string; orgSlug: string; userId: string | null })).toBe(false);
      expect(store.matchesScope(bad as { serverUrl: string; orgSlug: string; userId: string | null })).toBe(false);
    }

    // Empty or whitespace values on BOTH sides must never fail open.
    expect(
      recordingBelongsTo(
        { serverUrl: '', orgSlug: '', userId: '' },
        { serverUrl: '', orgSlug: '', userId: '' },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        { serverUrl: '   ', orgSlug: '   ', userId: '   ' },
        { serverUrl: '   ', orgSlug: '   ', userId: '   ' },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        { serverUrl: 'https://', orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: 'https://', orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        { serverUrl: 'https://?foo=1', orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: 'https://?foo=1', orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        { serverUrl: 'https://#frag', orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: 'https://#frag', orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        { serverUrl: '///', orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: '///', orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);

    // Missing/blank orgId on a recording object fails closed; Pick without orgId key still works.
    expect(
      recordingBelongsTo(
        makeMeta({ orgId: '' }),
        { serverUrl: SERVER, orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        makeMeta({ orgId: '   ' }),
        { serverUrl: SERVER, orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        makeMeta({ orgId: undefined as unknown as string }),
        { serverUrl: SERVER, orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);
    expect(
      recordingBelongsTo(
        { serverUrl: SERVER, orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: SERVER, orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(true);
  });

  it('normalizes serverUrl canonically (whitespace, trailing slashes, scheme/host case, default port, safe fallback) and matches userId case-insensitively and orgSlug trimmed', () => {
    const store = createActiveRecordingStore();
    store.set(
      makeMeta({
        serverUrl: '  HTTPS://API.EXAMPLE.TEST:443///  ',
        orgSlug: '  acme-vn  ',
        userId: `  ${USER_UUID.toUpperCase()}  `,
      }),
    );

    expect(store.get()?.serverUrl).toBe('https://api.example.test');
    expect(store.get()?.orgSlug).toBe('acme-vn');
    expect(store.get()?.userId).toBe(USER_UUID.toUpperCase());

    expect(
      store.matchesScope({
        serverUrl: 'https://api.example.test',
        orgSlug: 'acme-vn',
        userId: USER_UUID.toLowerCase(),
      }),
    ).toBe(true);
    expect(
      store.matchesScope({
        serverUrl: '  https://Api.Example.Test/  ',
        orgSlug: '  acme-vn  ',
        userId: `  ${USER_UUID.toLowerCase()}  `,
      }),
    ).toBe(true);

    // orgSlug is trimmed, not case-folded.
    expect(
      store.matchesScope({
        serverUrl: 'https://api.example.test',
        orgSlug: 'ACME-VN',
        userId: USER_UUID.toLowerCase(),
      }),
    ).toBe(false);

    // Path casing on serverUrl is preserved while trailing slashes are stripped.
    expect(
      recordingBelongsTo(
        { serverUrl: 'HTTPS://API.EXAMPLE.TEST/TenantA///', orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: 'https://api.example.test/TenantA', orgSlug: 'acme-vn', userId: USER_UUID.toUpperCase() },
      ),
    ).toBe(true);
    expect(
      recordingBelongsTo(
        { serverUrl: 'https://api.example.test/TenantA', orgSlug: 'acme-vn', userId: USER_UUID },
        { serverUrl: 'https://api.example.test/tenanta', orgSlug: 'acme-vn', userId: USER_UUID },
      ),
    ).toBe(false);

    // Non-default port must match; default port :80 on http normalizes cleanly.
    expect(
      recordingBelongsTo(
        { serverUrl: 'HTTP://LOCALHOST:80///', orgSlug: 'acme-vn', userId: 'User-1' },
        { serverUrl: 'http://localhost', orgSlug: 'acme-vn', userId: 'user-1' },
      ),
    ).toBe(true);
    expect(
      recordingBelongsTo(
        { serverUrl: 'http://localhost:3000/', orgSlug: 'acme-vn', userId: 'user-1' },
        { serverUrl: 'http://localhost:3001/', orgSlug: 'acme-vn', userId: 'user-1' },
      ),
    ).toBe(false);

    // Safe fallback when URL parsing throws (e.g., malformed IPv6 or bare host string).
    expect(
      recordingBelongsTo(
        { serverUrl: '  HTTPS://[BAD-HOST]/path///  ', orgSlug: 'acme-vn', userId: 'user-1' },
        { serverUrl: 'https://[bad-host]/path', orgSlug: 'acme-vn', userId: 'USER-1' },
      ),
    ).toBe(true);
    expect(
      recordingBelongsTo(
        { serverUrl: 'custom-host///', orgSlug: 'acme-vn', userId: 'user-1' },
        { serverUrl: 'custom-host', orgSlug: 'acme-vn', userId: 'user-1' },
      ),
    ).toBe(true);
  });
});

describe('immutable snapshots, validation, and guarded update() in activeRecordingStore (#10756)', () => {
  it('returns the exact Object.is reference across reads and deep-clones/freezes pendingNotes against aliasing', () => {
    const store = createActiveRecordingStore();
    const inputNotes: PendingRecordingNote[] = [
      { elapsedSeconds: 12, text: 'Chot gia' },
      { elapsedSeconds: 30 },
    ];
    const inputMeta = makeMeta({ pendingNotes: inputNotes, startedAtMs: 1_764_700_000_000 });

    store.set(inputMeta);

    const snap1 = store.get();
    const snap2 = store.get();
    expect(snap1).not.toBeNull();
    if (!snap1) return;
    expect(Object.is(snap1, snap2)).toBe(true);
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(Object.isFrozen(snap1.pendingNotes)).toBe(true);
    expect(Object.isFrozen(snap1.pendingNotes?.[0])).toBe(true);

    // External mutations to caller's objects must not alias into stored state.
    inputMeta.title = 'Mutated outside';
    inputMeta.orgSlug = 'evil-org';
    inputNotes[0]!.text = 'Tampered note';
    inputNotes.push({ elapsedSeconds: 99, text: 'Injected' });

    expect(store.get()?.title).toBe('Hop giao ban tuan');
    expect(store.get()?.orgSlug).toBe('acme-vn');
    expect(store.get()?.pendingNotes).toEqual([
      { elapsedSeconds: 12, text: 'Chot gia' },
      { elapsedSeconds: 30 },
    ]);

    // Mutating the returned snapshot directly throws in strict mode.
    const frozenNotes = snap1.pendingNotes;
    expect(frozenNotes).toBeDefined();
    if (!frozenNotes || !frozenNotes[0]) return;
    const firstNote = frozenNotes[0];
    expect(() => {
      (snap1 as ActiveRecordingSessionMeta).title = 'Direct tamper';
    }).toThrow(TypeError);
    expect(() => {
      frozenNotes.push({ elapsedSeconds: 45, text: 'Tamper push' });
    }).toThrow(TypeError);
    expect(() => {
      (firstNote as PendingRecordingNote).text = 'Tamper entry';
    }).toThrow(TypeError);
  });

  it('rejects invalid set() scope inputs fail-closed without poisoning existing state and clamps numeric fields', () => {
    const store = createActiveRecordingStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const invalidInputs: unknown[] = [
      null,
      undefined,
      'invalid',
      [],
      makeMeta({ serverUrl: '' }),
      makeMeta({ serverUrl: '   ' }),
      makeMeta({ serverUrl: 'https://' }),
      makeMeta({ orgId: '' }),
      makeMeta({ orgId: '   ' }),
      makeMeta({ orgSlug: '' }),
      makeMeta({ orgSlug: '   ' }),
      makeMeta({ userId: '' }),
      makeMeta({ userId: '   ' }),
    ];

    for (const bad of invalidInputs) {
      store.set(bad as ActiveRecordingSessionMeta);
    }
    expect(store.get()).toBeNull();
    expect(notifications).toBe(0);

    // Establish valid recording with bad numeric fields -> valid scope accepted, numeric fields clamped.
    store.set(
      makeMeta({
        startedAtMs: -500,
        pendingNotes: [
          { elapsedSeconds: -10, text: 'Negative clamped' },
          { elapsedSeconds: Number.NaN, text: 'NaN clamped' },
          { elapsedSeconds: 42.9, text: 'Floored' },
        ],
      }),
    );
    expect(notifications).toBe(1);
    const validSnap = store.get();
    expect(validSnap?.startedAtMs).toBe(0);
    expect(validSnap?.pendingNotes).toEqual([
      { elapsedSeconds: 0, text: 'Negative clamped' },
      { elapsedSeconds: 0, text: 'NaN clamped' },
      { elapsedSeconds: 42, text: 'Floored' },
    ]);

    // Subsequent invalid set() must not poison or overwrite existing valid state.
    store.set(makeMeta({ orgId: '   ', title: 'Poison' }));
    store.set(null as unknown as ActiveRecordingSessionMeta);
    expect(Object.is(store.get(), validSnap)).toBe(true);
    expect(notifications).toBe(1);

    // NaN / Infinity startedAtMs also clamp to 0.
    store.set(makeMeta({ startedAtMs: Number.NaN }));
    expect(store.get()?.startedAtMs).toBe(0);
    store.set(makeMeta({ startedAtMs: Number.POSITIVE_INFINITY }));
    expect(store.get()?.startedAtMs).toBe(0);
  });

  it('guards update() against non-function updaters, invalid returns, and cross-tenant identity mutation', () => {
    const store = createActiveRecordingStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    // Updating when empty is a no-op.
    store.update((cur) => ({ ...cur, title: 'Should not run' }));
    expect(store.get()).toBeNull();
    expect(notifications).toBe(0);

    store.set(makeMeta({ title: 'Initial', pendingNotes: [] }));
    const initialSnap = store.get();
    expect(notifications).toBe(1);

    // Non-function updaters are no-ops without wiping state.
    for (const badUpdater of [null, undefined, 'update', 123, {}]) {
      store.update(badUpdater as (cur: ActiveRecordingSessionMeta) => ActiveRecordingSessionMeta);
    }
    expect(Object.is(store.get(), initialSnap)).toBe(true);
    expect(notifications).toBe(1);

    // Nullish / primitive / array return values are no-ops without wiping state.
    for (const badReturn of [null, undefined, 'bad', 42, false, []]) {
      store.update(() => badReturn as unknown as ActiveRecordingSessionMeta);
    }
    expect(Object.is(store.get(), initialSnap)).toBe(true);
    expect(notifications).toBe(1);

    // Returning exact same snapshot reference is a no-op (no spurious emit).
    store.update((cur) => cur);
    expect(Object.is(store.get(), initialSnap)).toBe(true);
    expect(notifications).toBe(1);

    // Cross-tenant mutation attempt preserves immutable identity/tenant fields while applying valid field updates.
    const nextNotes: PendingRecordingNote[] = [{ elapsedSeconds: 18, text: 'Action item' }];
    store.update((cur) => ({
      ...cur,
      serverUrl: 'https://evil.example.test',
      orgId: '99999999-9999-4999-8999-999999999999',
      orgSlug: 'other-tenant',
      userId: 'attacker-user',
      title: 'Renamed safely',
      pendingNotes: nextNotes,
      startedAtMs: Number.NEGATIVE_INFINITY,
    }));

    expect(notifications).toBe(2);
    const updatedSnap = store.get();
    expect(updatedSnap).not.toBeNull();
    expect(Object.is(updatedSnap, store.get())).toBe(true);
    expect(updatedSnap?.serverUrl).toBe(SERVER);
    expect(updatedSnap?.orgId).toBe(ORG_ID);
    expect(updatedSnap?.orgSlug).toBe('acme-vn');
    expect(updatedSnap?.userId).toBe(USER_UUID);
    expect(updatedSnap?.title).toBe('Renamed safely');
    expect(updatedSnap?.startedAtMs).toBe(0);
    expect(updatedSnap?.pendingNotes).toEqual([{ elapsedSeconds: 18, text: 'Action item' }]);

    // External mutation of nextNotes after update() cannot leak into stored snapshot.
    nextNotes[0]!.text = 'Mutated post-update';
    expect(store.get()?.pendingNotes?.[0]?.text).toBe('Action item');
    expect(Object.isFrozen(updatedSnap?.pendingNotes)).toBe(true);
    expect(Object.isFrozen(updatedSnap?.pendingNotes?.[0])).toBe(true);

    // Re-entrant clear() inside updater is respected rather than overwritten by stale return.
    store.update((cur) => {
      store.clear();
      return { ...cur, title: 'Should not resurrect' };
    });
    expect(store.get()).toBeNull();
  });
});

describe('fail-closed heldRecordingStore and routeRefusedRecording (#10756)', () => {
  it('returns stable Object.is references and deeply isolates/freezes meta, pendingNotes, and asset', () => {
    const store = createHeldRecordingStore();
    const bytes = new Uint8Array([10, 20, 30]);
    const notes: PendingRecordingNote[] = [{ elapsedSeconds: 7, text: 'Bookmark' }];
    const held = makeHeld({
      meta: makeMeta({ pendingNotes: notes }),
      asset: makeAsset({ bytes, sizeBytes: -0, durationMs: -0 }),
    });

    store.set(held);

    const snap1 = store.get();
    const snap2 = store.get();
    expect(snap1).not.toBeNull();
    if (!snap1) return;
    expect(Object.is(snap1, snap2)).toBe(true);
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(Object.isFrozen(snap1.meta)).toBe(true);
    expect(Object.isFrozen(snap1.meta.pendingNotes)).toBe(true);
    expect(Object.isFrozen(snap1.asset)).toBe(true);
    expect(Object.is(snap1.asset.sizeBytes, 0)).toBe(true);
    expect(Object.is(snap1.asset.durationMs, 0)).toBe(true);

    // External mutations cannot alias into the held snapshot.
    held.reason = 'invalid_scope';
    held.meta.orgSlug = 'evil-org';
    notes[0]!.text = 'Tampered';
    held.asset.uri = 'file:///tampered.m4a';
    held.asset.sizeBytes = 999_999;
    bytes[0] = 255;

    expect(store.get()?.reason).toBe('queue_full');
    expect(store.get()?.meta.orgSlug).toBe('acme-vn');
    expect(store.get()?.meta.pendingNotes).toEqual([{ elapsedSeconds: 7, text: 'Bookmark' }]);
    expect(store.get()?.asset.uri).toBe('file:///var/mobile/Library/Caches/ExpoAudio/held-01.m4a');
    expect(store.get()?.asset.sizeBytes).toBe(0);
    expect(store.get()?.asset.bytes?.[0]).toBe(10);

    expect(() => {
      (snap1 as HeldRecording).reason = 'invalid_scope';
    }).toThrow(TypeError);
    expect(() => {
      (snap1.asset as RecordedMeetingAudio).uri = 'file:///override.m4a';
    }).toThrow(TypeError);
    expect(() => {
      (snap1.meta as ActiveRecordingSessionMeta).title = 'Override';
    }).toThrow(TypeError);
  });

  it('rejects invalid HeldRecording payloads fail-closed without poisoning existing held state', () => {
    const store = createHeldRecordingStore();
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    const invalidPayloads: unknown[] = [
      null,
      undefined,
      'held',
      [],
      makeHeld({ reason: 'too_large' as HeldRecording['reason'] }),
      makeHeld({ reason: 'queue_full ' as HeldRecording['reason'] }),
      makeHeld({ reason: '' as HeldRecording['reason'] }),
      makeHeld({ meta: null as unknown as ActiveRecordingSessionMeta }),
      makeHeld({ meta: makeMeta({ serverUrl: '   ' }) }),
      makeHeld({ meta: makeMeta({ orgId: '' }) }),
      makeHeld({ meta: makeMeta({ orgSlug: '  ' }) }),
      makeHeld({ meta: makeMeta({ userId: '' }) }),
      makeHeld({ asset: null as unknown as RecordedMeetingAudio }),
      makeHeld({ asset: makeAsset({ uri: null }) }),
      makeHeld({ asset: makeAsset({ uri: '' }) }),
      makeHeld({ asset: makeAsset({ uri: '   ' }) }),
      makeHeld({ asset: makeAsset({ sizeBytes: -1 }) }),
      makeHeld({ asset: makeAsset({ sizeBytes: Number.NaN }) }),
      makeHeld({ asset: makeAsset({ sizeBytes: Number.POSITIVE_INFINITY }) }),
      makeHeld({ asset: makeAsset({ sizeBytes: '1024' as unknown as number }) }),
      makeHeld({ asset: makeAsset({ durationMs: -1 }) }),
      makeHeld({ asset: makeAsset({ durationMs: Number.NaN }) }),
      makeHeld({ asset: makeAsset({ durationMs: Number.NEGATIVE_INFINITY }) }),
      makeHeld({ asset: makeAsset({ durationMs: undefined as unknown as number }) }),
    ];

    for (const bad of invalidPayloads) {
      store.set(bad as HeldRecording);
    }
    expect(store.get()).toBeNull();
    expect(notifications).toBe(0);

    // Set a valid held recording, then verify subsequent invalid writes do not poison it.
    store.set(makeHeld({ asset: makeAsset({ bytes: null }) }));
    const validHeld = store.get();
    expect(validHeld).not.toBeNull();
    expect(validHeld?.asset.bytes).toBeNull();
    expect(notifications).toBe(1);

    store.set(makeHeld({ asset: makeAsset({ uri: '   ' }) }));
    store.set(makeHeld({ asset: makeAsset({ sizeBytes: -5 }) }));
    store.set(makeHeld({ meta: makeMeta({ orgSlug: '' }) }));
    expect(Object.is(store.get(), validHeld)).toBe(true);
    expect(notifications).toBe(1);
  });

  it('routes refused recordings to hold ONLY when sessionMovedDuringSave === false and reason is an exact allowed hold reason', () => {
    expect(routeRefusedRecording('queue_full', false)).toBe('hold');
    expect(routeRefusedRecording('invalid_scope', false)).toBe('hold');

    // sessionMovedDuringSave === true or any non-boolean runtime value fails closed to 'delete'.
    const nonFalseMoved: unknown[] = [true, undefined, null, 0, '', 'false', {}, []];
    for (const moved of nonFalseMoved) {
      expect(routeRefusedRecording('queue_full', moved as boolean)).toBe('delete');
      expect(routeRefusedRecording('invalid_scope', moved as boolean)).toBe('delete');
    }

    // Non-holdable, padded, wrong-case, or non-string reasons fail closed to 'delete'.
    const nonHoldReasons: unknown[] = [
      'too_large',
      'empty',
      'viewer_forbidden',
      'invalid_source',
      'queue_full ',
      ' invalid_scope',
      'QUEUE_FULL',
      'INVALID_SCOPE',
      '',
      null,
      undefined,
      123,
      {},
    ];
    for (const reason of nonHoldReasons) {
      expect(routeRefusedRecording(reason as string, false)).toBe('delete');
    }
  });
});
