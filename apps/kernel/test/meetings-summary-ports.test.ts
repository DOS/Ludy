// SPDX-License-Identifier: AGPL-3.0-only
// Port wiring tests for meeting summary follow-ups (#2907): verifies with a fake runtime and custom ModelPort (no database) that
// (d) runMeetingSummary and runNotesEnhance pass an AbortSignal to ModelPort.generate and abort it at the deadline, and
// (g) refused status answers (not_recorder / off) never invoke meetings.summary.start.
import { describe, expect, it } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingSummary, runNotesEnhance } from '../src/member-vy-ports.ts';

const ORG_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a01';
const MEETING_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a02';
const RECORDER: UserActor = { type: 'user', userId: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a03', aal: 'aal1' };
const ATTENDEE: UserActor = { type: 'user', userId: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a04', aal: 'aal1' };
const METER: AiMeter = { admit: async () => undefined, record: async () => undefined };

function makeRuntime(status: { enabled: boolean; reason: 'off' | 'not_recorder' | null }) {
  const executed: string[] = [];
  const stored: Array<{ status: string; errorCode?: string | undefined }> = [];
  const runtime = {
    query: async (name: string) => {
      if (name === 'meetings.summary.status') return { meetingId: MEETING_ID, ...status };
      if (name === 'meetings.notes.get') return { body: 'Báo giá khách A' };
      if (name === 'meetings.transcript.get') {
        return {
          meetingId: MEETING_ID,
          stage: 'draft',
          segments: [{ id: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a05', startSeconds: 0, endSeconds: 15, speakerLabel: 'Lan', text: 'Chốt giữ giá cũ.' }],
        };
      }
      if (name === 'meetings.meeting.get') return { language: 'vi', summaryTemplate: 'general', minutesTemplate: null };
      if (name === 'meetings.summary.attendees') return { meetingId: MEETING_ID, names: ['Lan'] };
      if (name === 'meetings.glossary.for_meeting') return { meetingId: MEETING_ID, terms: [] };
      throw new Error(`Unexpected query: ${name}`);
    },
    execute: async (name: string, input: { outcome?: { status: string; errorCode?: string } }) => {
      executed.push(name);
      if (name === 'meetings.summary.start') return { meetingId: MEETING_ID, runId: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a06' };
      if (name === 'kernel.member_vy.result.store') {
        if (input.outcome) stored.push(input.outcome);
        return { stored: true, status: input.outcome?.status === 'failed' ? 'failed' : 'ready' };
      }
      return {};
    },
  } as unknown as Runtime;
  return { runtime, executed, stored };
}

describe('meeting summary port follow-ups (#2907)', () => {
  it('passes an AbortSignal to custom ModelPort.generate and aborts it at the deadline in runMeetingSummary and runNotesEnhance', async () => {
    for (const run of [runMeetingSummary, runNotesEnhance] as const) {
      const { runtime, stored } = makeRuntime({ enabled: true, reason: null });
      let seenSignal: AbortSignal | undefined;
      let abortedOnEntry = true;
      let abortFired = false;
      const hangingModel: ModelPort = {
        generate: async (_who, _prompt, options) => {
          seenSignal = options?.signal;
          abortedOnEntry = seenSignal?.aborted ?? true;
          seenSignal?.addEventListener('abort', () => {
            abortFired = true;
          });
          return new Promise<never>(() => undefined);
        },
      };
      const out = await run(
        { runtime, model: hangingModel, meter: () => METER, budget: new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 10 }), timeoutMs: 60 },
        ORG_ID,
        RECORDER,
        MEETING_ID,
      );
      expect(out).toMatchObject({ state: 'failed', errorCode: 'SUMMARY_TIMEOUT' });
      expect(seenSignal).toBeInstanceOf(AbortSignal);
      expect(abortedOnEntry).toBe(false);
      expect(seenSignal?.aborted).toBe(true);
      expect(abortFired).toBe(true);
      expect(stored).toEqual([{ status: 'failed', errorCode: 'SUMMARY_TIMEOUT' }]);
    }
  });

  it('does not abort the signal when a custom ModelPort finishes before the deadline', async () => {
    const { runtime } = makeRuntime({ enabled: true, reason: null });
    let seenSignal: AbortSignal | undefined;
    const fastModel: ModelPort = {
      generate: async (_who, _prompt, options) => {
        seenSignal = options?.signal;
        return { text: JSON.stringify({ summary: 'Chốt giữ giá cũ.', decisions: [], items: [] }), usage: { inputTokens: 10, outputTokens: 10 } };
      },
    };
    const out = await runMeetingSummary(
      { runtime, model: fastModel, meter: () => METER, budget: new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 10 }), timeoutMs: 1000 },
      ORG_ID,
      RECORDER,
      MEETING_ID,
    );
    expect(out).toMatchObject({ state: 'ready', errorCode: null });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
  });

  it('never executes meetings.summary.start when meetings.summary.status refuses a member or reports off', async () => {
    for (const [reason, expectedCode] of [['not_recorder', 'FORBIDDEN'], ['off', 'SUMMARY_OFF']] as const) {
      const { runtime, executed } = makeRuntime({ enabled: false, reason });
      const err = await runMeetingSummary(
        {
          runtime,
          model: { generate: async () => ({ text: '{}', usage: { inputTokens: 0, outputTokens: 0 } }) },
          meter: () => METER,
          budget: new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 10 }),
        },
        ORG_ID,
        ATTENDEE,
        MEETING_ID,
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe(expectedCode);
      expect(executed).toEqual([]);
    }
  });
});
