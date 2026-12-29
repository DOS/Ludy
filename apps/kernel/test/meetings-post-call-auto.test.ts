// SPDX-License-Identifier: AGPL-3.0-only
// Post-call automated private Vy transcription + summary chaining (#13450, Epic #13392, ADR-0049 2026-12-28 amendment):
// verifies authoritative recorder resolution via meetings.post_call.owner, start_daily metering & kill-switch skip handling,
// audio_used_at stamping, private member_vy_result-only writes, and chained meetings.summary using the meeting's template.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DomainError,
  encryptBlobBuffer,
  wrapMediaKeyWithSubkey,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  MEETINGS_TRANSCRIBE_BUSY_DELAYS_SECONDS,
  MEETINGS_TRANSCRIBE_BUSY_MAX_ATTEMPTS,
  meetingsTranscribeBusyDeferral,
  runMeetingsTranscribe,
  shouldAutoTranscribeRecordedMedia,
  type MeetingsSummaryWriter,
  type MeetingsTranscribeDeps,
} from '../src/meetings-transcribe.ts';

function setupAutoHarness(opts: {
  owner?: { meetingId: string; recorderUserId: string } | null;
  summaryOwner?: { meetingId: string; recorderUserId: string } | null;
  markUsed?: boolean;
  startDailyError?: DomainError;
  summaryStartError?: DomainError;
  summaryStoreError?: DomainError;
  summaryWriter?: MeetingsSummaryWriter | null;
  summaryTemplate?: 'general' | 'customer' | 'custom';
  minutesTemplateSections?: Array<{ title: string; key: string; hint: string }> | null;
  minutesTemplateHash?: string | null;
  transcribeOk?: boolean;
  summaryStore?: { stored: boolean; status: 'ready' | 'failed' };
  readyError?: Error;
} = {}) {
  const orgId = randomUUID();
  const meetingId = randomUUID();
  const recorderUserId = randomUUID();
  const agentId = randomUUID();
  const transcribeRunId = randomUUID();
  const transcribeResultId = randomUUID();
  const summaryRunId = randomUUID();
  const summaryResultId = randomUUID();
  const keyId = 'k-post-call';
  const subkey = createHash('sha256').update('post-call-subkey').digest();
  const dataKey = randomBytes(32);
  const binding = { orgId, meetingId, kind: 'audio' as const };
  const plain = Buffer.from('OggS-audio-bytes-for-post-call-test');
  const ciphertext = encryptBlobBuffer(plain, dataKey, binding);
  const wrappedKey = wrapMediaKeyWithSubkey(dataKey, { ...binding, keyId }, subkey);
  const sha256 = createHash('sha256').update(ciphertext).digest('hex');
  const storageKey = `org/${orgId}/files/${sha256}`;

  const calls: Array<{ kind: 'query' | 'execute'; name: string; input: unknown; actorType: string }> = [];
  const storedBodies: Array<{ runId: string; outcome: unknown }> = [];
  const finishedRuns: Array<{ runId: string; errorCode: string | null }> = [];

  const runtime = {
    query: vi.fn(async (name: string, input: unknown, ctx: { actor: { type: string } }) => {
      calls.push({ kind: 'query', name, input, actorType: ctx.actor.type });
      if (name === 'meetings.post_call.owner') {
        const inp = input as { requireUnused?: boolean };
        if (inp.requireUnused === false && opts.summaryOwner !== undefined) {
          return opts.summaryOwner;
        }
        if (opts.owner !== undefined) return opts.owner;
        return { meetingId, recorderUserId };
      }
      if (name === 'kernel.member_vy.run.check') {
        return { ok: true };
      }
      throw new Error(`Unexpected query ${name}`);
    }),
    execute: vi.fn(async (name: string, input: unknown, ctx: { actor: { type: string } }) => {
      calls.push({ kind: 'execute', name, input, actorType: ctx.actor.type });
      if (name === 'kernel.member_vy.run.start_daily') {
        const inp = input as { feature: string; userId: string; subjectId?: string; sourceResultId?: string };
        if (inp.feature === 'meetings.transcribe') {
          if (opts.startDailyError) throw opts.startDailyError;
          return { runId: transcribeRunId, resultId: transcribeResultId, agentId };
        }
        if (inp.feature === 'meetings.summary') {
          if (opts.summaryStartError) throw opts.summaryStartError;
          return { runId: summaryRunId, resultId: summaryResultId, agentId };
        }
      }
      if (name === 'meetings.post_call.mark_used') {
        return { meetingId, marked: opts.markUsed ?? true };
      }
      if (name === 'kernel.member_vy.meeting_audio.open') {
        return {
          language: 'vi',
          terms: ['Ludy'],
          summaryTemplate: opts.summaryTemplate ?? 'general',
          minutesTemplateSections: opts.minutesTemplateSections ?? null,
          minutesTemplateHash: opts.minutesTemplateHash ?? null,
          keyId,
          wrappedKey,
          segments: [
            {
              order: 0,
              startOffsetSeconds: 0,
              lengthSeconds: 15,
              fileId: randomUUID(),
              storageKey,
              generation: null,
              sizeBytes: ciphertext.byteLength,
              sha256,
              contentType: 'audio/ogg',
            },
          ],
        };
      }
      if (name === 'kernel.ai.budget.reserve') {
        return { allowed: true, reservationId: randomUUID() };
      }
      if (name === 'kernel.ai.usage.record' || name === 'kernel.ai.step.record' || name === 'kernel.ai.budget.release') {
        return { recorded: true };
      }
      if (name === 'kernel.member_vy.result.store') {
        const inp = input as { runId: string; outcome: { status: string; body?: string; errorCode?: string } };
        if (inp.runId === summaryRunId && inp.outcome.status === 'ready' && opts.summaryStoreError) {
          throw opts.summaryStoreError;
        }
        storedBodies.push(inp);
        if (inp.runId === summaryRunId && opts.summaryStore) return opts.summaryStore;
        return { stored: inp.outcome.status === 'ready', status: inp.outcome.status };
      }
      if (name === 'kernel.member_vy.run.finish') {
        const inp = input as { runId: string; errorCode: string | null };
        finishedRuns.push(inp);
        return { closed: true };
      }
      if (name === 'meetings.post_call.summary_ready') {
        if (opts.readyError) throw opts.readyError;
        return { queued: true };
      }
      throw new Error(`Unexpected execute ${name}`);
    }),
  } as unknown as Runtime;

  const store: BlobStore = {
    put: vi.fn(async () => 'gen1'),
    get: vi.fn(async () => new Uint8Array(ciphertext)),
    getRange: vi.fn(async () => new Uint8Array(ciphertext)),
    delete: vi.fn(async () => undefined),
  };

  const broker = {
    keyId,
    keyIds: [keyId],
    derive: () => Buffer.from(subkey),
    deriveKey: () => Buffer.from(subkey),
  } as unknown as CredentialBroker;

  const summaryWriter: MeetingsSummaryWriter | null =
    opts.summaryWriter !== undefined
      ? opts.summaryWriter
      : {
          writePostCallSummary: vi.fn(async () => ({
            body: JSON.stringify({ summary: 'Tom tat rieng tu', decisions: [], actionItems: [] }),
          })),
        };

  // Stub fetch for OpenAI-compatible transcription provider.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      opts.transcribeOk === false
        ? new Response('upstream error', { status: 502 })
        : new Response(
            JSON.stringify({
              segments: [{ start: 0, end: 12, text: '  Xin chao ca nhom.  ' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
    ),
  );

  const deps: MeetingsTranscribeDeps = {
    runtime,
    store,
    broker,
    measurer: {
      configured: true,
      measure: vi.fn(async () => 15),
      measureBytes: vi.fn(async () => 15),
    },
    provider: {
      baseURL: 'https://ai.example.test/v1',
      apiKey: 'test-key',
      model: 'whisper-1',
    },
    summaryWriter,
    price: { inputPerMTok: '0.10', outputPerMTok: '0.40', audioPerMinute: '0.006' },
  };

  return {
    orgId,
    meetingId,
    recorderUserId,
    transcribeRunId,
    transcribeResultId,
    summaryRunId,
    summaryResultId,
    deps,
    summaryWriter,
    calls,
    storedBodies,
    finishedRuns,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('runMeetingsTranscribe autoStart (#13450)', () => {
  it('resolves recorder authoritatively, transcribes privately, trims segments, and chains private meetings.summary', async () => {
    const h = setupAutoHarness({ summaryTemplate: 'customer' });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });

    expect(outcome).toBe('succeeded');
    expect(h.calls[0]).toEqual({
      kind: 'query',
      name: 'meetings.post_call.owner',
      input: { meetingId: h.meetingId },
      actorType: 'system',
    });
    expect(h.calls[1]).toEqual({
      kind: 'execute',
      name: 'kernel.member_vy.run.start_daily',
      input: { userId: h.recorderUserId, feature: 'meetings.transcribe', subjectId: h.meetingId },
      actorType: 'system',
    });
    expect(h.calls[2]).toEqual({
      kind: 'execute',
      name: 'meetings.post_call.mark_used',
      input: { meetingId: h.meetingId },
      actorType: 'system',
    });

    // Summary chains strictly under the recorder's member_vy run with trimmed segments, bound to the exact source transcript result row, and writes only member_vy_result.
    const summaryStart = h.calls.find(
      (c) => c.name === 'kernel.member_vy.run.start_daily' && (c.input as { feature: string }).feature === 'meetings.summary',
    );
    expect(summaryStart?.input).toEqual({
      userId: h.recorderUserId,
      feature: 'meetings.summary',
      subjectId: h.meetingId,
      sourceResultId: h.transcribeResultId,
    });
    expect(h.summaryWriter?.writePostCallSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: h.orgId,
        memberUserId: h.recorderUserId,
        memberRunId: h.summaryRunId,
        language: 'vi',
        glossary: ['Ludy'],
        segments: [expect.objectContaining({ text: 'Xin chao ca nhom.' })],
        template: expect.objectContaining({ code: 'customer' }),
      }),
    );
    expect(h.storedBodies.map((b) => b.runId)).toEqual([h.transcribeRunId, h.summaryRunId]);
    expect(h.finishedRuns).toEqual([
      { runId: h.transcribeRunId, errorCode: null },
      { runId: h.summaryRunId, errorCode: null },
    ]);
    // Never writes org-visible meeting tables directly.
    expect(h.calls.some((c) => c.name.startsWith('meetings.transcript.copy') || c.name.startsWith('meetings.summary.save') || c.name.startsWith('meetings.result.publish'))).toBe(false);
  });

  it('skips silently when meetings.post_call.owner returns null (already transcribed, expired, or inactive recorder)', async () => {
    const h = setupAutoHarness({ owner: null });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('skipped');
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.name).toBe('meetings.post_call.owner');
  });

  it.each(['AI_BUDGET_EXHAUSTED', 'KILL_SWITCH_ON', 'VY_NOT_ALLOWED', 'MODULE_OFF'] as const)(
    'skips cleanly without throwing when start_daily refuses with %s',
    async (code) => {
      const h = setupAutoHarness({ startDailyError: new DomainError(code, 422, code) });
      const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
      expect(outcome).toBe('skipped');
      expect(h.calls.some((c) => c.name === 'meetings.post_call.mark_used')).toBe(false);
    },
  );

  it('returns busy without stamping audio_used_at or calling provider when start_daily refuses with VY_RUN_BUSY', async () => {
    const h = setupAutoHarness({ startDailyError: new DomainError('VY_RUN_BUSY', 409, 'busy') });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('busy');
    expect(h.calls.some((c) => c.name === 'meetings.post_call.mark_used')).toBe(false);
    expect(h.calls.some((c) => c.name === 'kernel.member_vy.meeting_audio.open')).toBe(false);
  });

  it('auto-transcribe gate allows full uploads and verified complete finalizes, and skips recovery joins (#3187, #13450)', () => {
    expect(shouldAutoTranscribeRecordedMedia({ kind: 'audio', joinedFromPieces: false, complete: true })).toBe(true);
    expect(shouldAutoTranscribeRecordedMedia({ kind: 'audio', joinedFromPieces: true, complete: true })).toBe(true);
    expect(shouldAutoTranscribeRecordedMedia({ kind: 'audio', joinedFromPieces: true, complete: false })).toBe(false);
    expect(shouldAutoTranscribeRecordedMedia({ kind: 'audio', joinedFromPieces: true })).toBe(false);
    expect(shouldAutoTranscribeRecordedMedia({ kind: 'audio', joinedFromPieces: false })).toBe(true);
    expect(shouldAutoTranscribeRecordedMedia({ kind: 'video', joinedFromPieces: false, complete: true })).toBe(false);
  });

  it('aborts transcription without calling provider if meetings.post_call.mark_used returns marked=false', async () => {
    const h = setupAutoHarness({ markUsed: false });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('failed');
    expect(h.calls.some((c) => c.name === 'kernel.member_vy.meeting_audio.open')).toBe(false);
    expect(h.finishedRuns).toEqual([{ runId: h.transcribeRunId, errorCode: 'MEETING_NOT_FOUND' }]);
  });

  it('skips auto-summary cleanly when summaryWriter is null (MEETINGS_SUMMARY=off) or meeting disappeared before summary', async () => {
    const hOff = setupAutoHarness({ summaryWriter: null });
    expect(await runMeetingsTranscribe(hOff.deps, { orgId: hOff.orgId, meetingId: hOff.meetingId, autoStart: true })).toBe('succeeded');
    expect(hOff.calls.some((c) => c.name === 'kernel.member_vy.run.start_daily' && (c.input as { feature: string }).feature === 'meetings.summary')).toBe(false);

    const hDeleted = setupAutoHarness({ summaryOwner: null });
    expect(await runMeetingsTranscribe(hDeleted.deps, { orgId: hDeleted.orgId, meetingId: hDeleted.meetingId, autoStart: true })).toBe('succeeded');
    expect(hDeleted.summaryWriter?.writePostCallSummary).not.toHaveBeenCalled();
  });

  it('maps summary writer timeout/errors to valid MemberVyRunErrorCode when closing the run', async () => {
    const h = setupAutoHarness({
      summaryWriter: {
        writePostCallSummary: vi.fn(async () => ({ errorCode: 'SUMMARY_TIMEOUT' })),
      },
    });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('succeeded');
    expect(h.finishedRuns).toEqual([
      { runId: h.transcribeRunId, errorCode: null },
      { runId: h.summaryRunId, errorCode: 'TRANSCRIBE_TIMEOUT' },
    ]);
  });

  it('keeps transcription succeeded even when auto-summary is skipped due to budget exhaustion', async () => {
    const h = setupAutoHarness({ summaryStartError: new DomainError('AI_BUDGET_EXHAUSTED', 429, 'budget') });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('succeeded');
    expect(h.finishedRuns).toEqual([{ runId: h.transcribeRunId, errorCode: null }]);
    expect(h.summaryWriter?.writePostCallSummary).not.toHaveBeenCalled();
  });

  it('does not chain summary when transcription fails', async () => {
    const h = setupAutoHarness({ transcribeOk: false });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('failed');
    expect(h.summaryWriter?.writePostCallSummary).not.toHaveBeenCalled();
  });

  const announced = (h: ReturnType<typeof setupAutoHarness>) => h.calls.filter((c) => c.name === 'meetings.post_call.summary_ready');

  it('announces the automatic summary once stored as ready, passing the bounded preview after closing the run (#13392, #13619)', async () => {
    const h = setupAutoHarness();
    expect(await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true })).toBe('succeeded');
    expect(announced(h)).toEqual([
      {
        kind: 'execute',
        name: 'meetings.post_call.summary_ready',
        input: {
          meetingId: h.meetingId,
          runId: h.summaryRunId,
          language: 'vi',
          preview: { summary: 'Tom tat rieng tu', decisions: [], actionItems: [] },
        },
        actorType: 'system',
      },
    ]);
    expect(h.calls.at(-1)?.name).toBe('meetings.post_call.summary_ready');
  });

  it('announces nothing when the summary failed, was kept out by the store, was switched off, or was skipped (#13392)', async () => {
    const cases: Array<{ build: () => ReturnType<typeof setupAutoHarness>; outcome: string; wrote: boolean }> = [
      { build: () => setupAutoHarness({ summaryWriter: { writePostCallSummary: vi.fn(async () => ({ errorCode: 'SUMMARY_TIMEOUT' })) } }), outcome: 'succeeded', wrote: true },
      { build: () => setupAutoHarness({ summaryStore: { stored: false, status: 'failed' } }), outcome: 'succeeded', wrote: true },
      { build: () => setupAutoHarness({ summaryStore: { stored: true, status: 'failed' } }), outcome: 'succeeded', wrote: true },
      { build: () => setupAutoHarness({ summaryWriter: null }), outcome: 'succeeded', wrote: false },
      { build: () => setupAutoHarness({ summaryStartError: new DomainError('AI_BUDGET_EXHAUSTED', 429, 'budget') }), outcome: 'succeeded', wrote: false },
      { build: () => setupAutoHarness({ transcribeOk: false }), outcome: 'failed', wrote: false },
    ];
    for (const { build, outcome, wrote } of cases) {
      const h = build();
      expect(await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true })).toBe(outcome);
      if (h.summaryWriter) expect(h.summaryWriter.writePostCallSummary).toHaveBeenCalledTimes(wrote ? 1 : 0);
      expect(announced(h)).toEqual([]);
    }
  });

  it('keeps the finished summary when the ready notice cannot be queued (#13392)', async () => {
    const h = setupAutoHarness({ readyError: new DomainError('MODULE_OFF', 409, 'off') });
    expect(await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true })).toBe('succeeded');
    expect(h.finishedRuns).toEqual([
      { runId: h.transcribeRunId, errorCode: null },
      { runId: h.summaryRunId, errorCode: null },
    ]);
  });

  it.each(['SOURCE_RESULT_GONE', 'MEETING_NOT_FOUND'] as const)(
    'skips auto-summary without calling model when start_daily refuses with %s (#13488)',
    async (code) => {
      const h = setupAutoHarness({ summaryStartError: new DomainError(code, 409, code) });
      const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
      expect(outcome).toBe('succeeded');
      expect(h.summaryWriter?.writePostCallSummary).not.toHaveBeenCalled();
      expect(h.finishedRuns).toEqual([{ runId: h.transcribeRunId, errorCode: null }]);
    },
  );

  it('closes chained summary run as RUN_CANCELLED without storing ready body when result.store hits SOURCE_RESULT_GONE (#13488)', async () => {
    const h = setupAutoHarness({ summaryStoreError: new DomainError('SOURCE_RESULT_GONE', 409, 'source transcript removed') });
    const outcome = await runMeetingsTranscribe(h.deps, { orgId: h.orgId, meetingId: h.meetingId, autoStart: true });
    expect(outcome).toBe('succeeded');
    expect(h.finishedRuns).toEqual([
      { runId: h.transcribeRunId, errorCode: null },
      { runId: h.summaryRunId, errorCode: 'RUN_CANCELLED' },
    ]);
    expect(
      h.storedBodies.some(
        (b) => b.runId === h.summaryRunId && (b.outcome as { status?: string }).status === 'ready',
      ),
    ).toBe(false);
  });

  it('computes bounded backoff deferrals for autoStart VY_RUN_BUSY and stops at max attempts or manual jobs (#13488)', () => {
    const orgId = randomUUID();
    const meetingId = randomUUID();
    expect(
      meetingsTranscribeBusyDeferral({ orgId, meetingId, runId: randomUUID(), agentId: randomUUID() }),
    ).toBeNull();
    expect(
      meetingsTranscribeBusyDeferral({ orgId, meetingId, autoStart: true, deferAttempt: -1 }),
    ).toBeNull();
    expect(
      meetingsTranscribeBusyDeferral({ orgId, meetingId, autoStart: true, deferAttempt: 1.5 }),
    ).toBeNull();

    let current: { orgId: string; meetingId: string; autoStart: true; deferAttempt?: number } = {
      orgId,
      meetingId,
      autoStart: true,
    };
    const seenKeys = new Set<string>();
    for (let i = 0; i < MEETINGS_TRANSCRIBE_BUSY_MAX_ATTEMPTS; i++) {
      const next = meetingsTranscribeBusyDeferral(current);
      expect(next).not.toBeNull();
      expect(next!.data.deferAttempt).toBe(i + 1);
      expect(next!.startAfterSeconds).toBe(MEETINGS_TRANSCRIBE_BUSY_DELAYS_SECONDS[i]);
      expect(next!.keyTail).toBe(`auto:${meetingId}:defer:${i + 1}`);
      expect(seenKeys.has(next!.keyTail)).toBe(false);
      seenKeys.add(next!.keyTail);
      current = next!.data;
    }
    expect(meetingsTranscribeBusyDeferral(current)).toBeNull();
  });
});
