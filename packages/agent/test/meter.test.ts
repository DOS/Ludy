// SPDX-License-Identifier: AGPL-3.0-only
// The AI budget meter's door (#2382): what metered() asks before a call and tells after it.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NoObjectGeneratedError } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  DEFAULT_MAX_OUTPUT_TOKENS,
  EMPTY_TOOLSET_HASH,
  aiCost,
  generateMeetingTitleText,
  hashPrompt,
  hashToolset,
  metered,
  noteModelRequest,
  projectedUsage,
  withAiScope,
  type AiCall,
  type AiMeter,
  type AiStep,
  type AiUsage,
} from '../src/index.ts';

function recorder(admit?: (call: AiCall) => void) {
  const admitted: AiCall[] = [];
  const recorded: { call: AiCall; usage: AiUsage }[] = [];
  const meter: AiMeter = {
    admit: async (call) => {
      admitted.push(call);
      admit?.(call);
    },
    record: async (call, usage) => {
      recorded.push({ call, usage });
    },
  };
  return { meter, admitted, recorded };
}

const answer = { usage: { inputTokens: 120, outputTokens: 30 } };

describe('metered', () => {
  it('refuses a call made outside an AI scope, before it runs', async () => {
    let ran = false;
    await expect(
      metered('social.draft', async () => {
        ran = true;
        return answer;
      }),
    ).rejects.toBeInstanceOf(AiMeterMissingError);
    expect(ran).toBe(false);
  });

  it('asks the meter first, runs the call, then records the feature, the org, the agent and the tokens', async () => {
    const { meter, admitted, recorded } = recorder();
    const seen: AiUsage[] = [];
    const result = await withAiScope({ orgId: 'org-1', agentId: 'agent-1', meter }, () =>
      metered('finance.invoice_extract', async () => answer, (u) => seen.push(u)),
    );
    expect(result).toBe(answer);
    expect(admitted).toEqual([{ feature: 'finance.invoice_extract', module: 'finance', orgId: 'org-1', agentId: 'agent-1', memberRunId: null }]);
    expect(recorded).toEqual([{ call: admitted[0], usage: { inputTokens: 120, outputTokens: 30 } }]);
    expect(seen).toEqual([{ inputTokens: 120, outputTokens: 30 }]);
  });

  it('gives the meter what the caller expects the call to use, when it says so, and nothing otherwise (#2863 item 8)', async () => {
    const { meter, admitted } = recorder();
    const expected: AiUsage = { inputTokens: 0, outputTokens: 0, audioSeconds: 600 };
    await withAiScope({ orgId: 'org-1', meter }, async () => {
      await metered('meetings.transcribe', async () => ({ usage: { inputTokens: 0, outputTokens: 0, audioSeconds: 600 } }), undefined, expected);
      await metered('social.draft', async () => answer);
    });
    expect(admitted[0]?.expected).toEqual(expected);
    expect(admitted[1]).not.toHaveProperty('expected');
  });

  it('does not run the call when the meter refuses it (a spent budget), and records nothing', async () => {
    const { meter, recorded } = recorder(() => {
      throw new AiBudgetExhaustedError('org', '2026-12-01T00:00:00.000Z');
    });
    let ran = false;
    await expect(
      withAiScope({ orgId: 'org-1', meter }, () =>
        metered('social.rewrite', async () => {
          ran = true;
          return answer;
        }),
      ),
    ).rejects.toMatchObject({ name: 'AiBudgetExhaustedError', scope: 'org', retryAt: '2026-12-01T00:00:00.000Z' });
    expect(ran).toBe(false);
    expect(recorded).toEqual([]);
  });

  it('counts nothing for a call that failed before an answer, and what a model that answered badly used', async () => {
    const failed = recorder();
    await expect(
      withAiScope({ orgId: 'org-1', meter: failed.meter }, () =>
        metered('social.hashtags', async () => {
          throw new Error('endpoint down');
        }),
      ),
    ).rejects.toThrow('endpoint down');
    expect(failed.recorded).toEqual([]);

    const unusable = recorder();
    const noObject = new NoObjectGeneratedError({
      message: 'bad json',
      text: 'x',
      response: { id: 'r', timestamp: new Date(), modelId: 'm' },
      usage: { inputTokens: 40, outputTokens: 7, totalTokens: 47 } as never,
      finishReason: 'stop',
    });
    await expect(
      withAiScope({ orgId: 'org-1', meter: unusable.meter }, () =>
        metered('social.draft', async () => {
          throw noObject;
        }),
      ),
    ).rejects.toBe(noObject);
    expect(unusable.recorded.map((r) => r.usage)).toEqual([{ inputTokens: 40, outputTokens: 7 }]);
  });

  it('never fails a finished call because the ledger could not be written', async () => {
    const meter: AiMeter = {
      admit: async () => {},
      record: async () => {
        throw new Error('database down');
      },
    };
    await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.ideas', async () => answer))).resolves.toBe(answer);
  });

  describe('a call cut off by an abort or a deadline (#5816)', () => {
    const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
    const abort = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    const expected = { inputTokens: 1800, outputTokens: 600 };
    const cutOff = { inputTokens: 900, outputTokens: 0 };
    function recording() {
      const events: string[] = [];
      const used: AiUsage[] = [];
      const meter: AiMeter = {
        admit: async () => 'res-cut',
        record: async (_call, usage, reservationId) => {
          events.push(`record:${reservationId ?? 'none'}`);
          used.push(usage);
        },
        release: async (_call, reservationId) => {
          events.push(`release:${reservationId}`);
        },
      };
      return { events, used, meter };
    }
    // A call whose request went out (it says so) and then failed with `thrown`.
    const sentThen = (thrown: unknown) => async (sent: () => void): Promise<never> => {
      sent();
      throw thrown;
    };
    // A call that failed before its request went out: it never says so.
    const neverSent = (thrown: unknown) => async (): Promise<never> => {
      throw thrown;
    };

    it('settles a call whose request went out at the caller\'s cut-off usage, else at the input part of the expected usage, never at the output it was expected to write', async () => {
      const { events, used, meter } = recording();
      await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', sentThen(timeout()), undefined, expected, cutOff))).rejects.toHaveProperty('name', 'TimeoutError');
      await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', sentThen(abort()), undefined, expected))).rejects.toHaveProperty('name', 'AbortError');
      expect(events).toEqual(['record:res-cut', 'record:res-cut']);
      // The second was counted at the 1800 tokens the provider read, not at the 600 it never wrote (#5823); an audio chunk keeps its seconds.
      expect(used).toEqual([cutOff, { inputTokens: 1800, outputTokens: 0 }]);
      used.length = 0;
      await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('meetings.transcribe', sentThen(timeout()), undefined, { inputTokens: 0, outputTokens: 0, audioSeconds: 600 }))).rejects.toHaveProperty('name', 'TimeoutError');
      expect(used).toEqual([{ inputTokens: 0, outputTokens: 0, audioSeconds: 600 }]);
    });

    it('counts the wrapped forms of a cut-off: an Error whose cause is an abort, the AI SDK\'s ResponseAborted, undici\'s header and body timeouts, and the transcription\'s own timeout', async () => {
      const { events, used, meter } = recording();
      const wrapped = Object.assign(new Error('request failed'), { cause: timeout() });
      const responseAborted = Object.assign(new Error('aborted'), { name: 'ResponseAborted' });
      const headersTimeout = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Headers Timeout Error'), { name: 'HeadersTimeoutError' }) });
      const bodyTimeout = Object.assign(new Error('Body Timeout Error'), { name: 'BodyTimeoutError' });
      const transcriptionTimeout = Object.assign(new Error('transcription failed (timeout)'), { name: 'TranscriptionError', kind: 'timeout' });
      for (const thrown of [wrapped, responseAborted, headersTimeout, bodyTimeout, transcriptionTimeout]) {
        await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', sentThen(thrown), undefined, expected))).rejects.toBe(thrown);
      }
      expect(events).toEqual(Array(5).fill('record:res-cut'));
      expect(used).toEqual(Array(5).fill({ inputTokens: 1800, outputTokens: 0 }));
    });

    it('settles nothing for a call whose request never went out: an abort or a deadline before it left is released, never counted', async () => {
      const { events, meter } = recording();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // A signal that was already aborted, a cancel before sending, a deadline that fired before the request left: the call never said it was sent.
        for (const thrown of [abort(), timeout(), Object.assign(new Error('transcription failed (timeout)'), { name: 'TranscriptionError', kind: 'timeout' })]) {
          await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', neverSent(thrown), undefined, expected, cutOff))).rejects.toBe(thrown);
        }
        expect(events).toEqual(Array(3).fill('release:res-cut'));
        // The warning is for a call that was sent and had nothing to settle at, not for one that never left.
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('releases a cut-off call on its own rule with nothing to settle at, and says so once by feature key', async () => {
      const { events, meter } = recording();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // The external agent gateway is not a call to the chat model: no projection, so a cut-off turn that said it was sent settles at nothing.
        await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('kernel.coworker_chat', sentThen(timeout())))).rejects.toHaveProperty('name', 'TimeoutError');
        expect(events).toEqual(['release:res-cut']);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain('kernel.coworker_chat');
        // The gateway call never says it was sent, so it is named when it is cut off all the same.
        await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('kernel.coworker_chat', neverSent(timeout())))).rejects.toHaveProperty('name', 'TimeoutError');
        expect(events).toEqual(['release:res-cut', 'release:res-cut']);
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
      }
    });

    it('settles a text call that passed neither cutOff nor expected at the input of its projection, never at zero (#5823)', async () => {
      const { events, used, meter } = recording();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // It said it was sent but not how big its prompt was: the default projection's input side, with no output (a cut-off call did not write it).
        await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', sentThen(timeout())))).rejects.toHaveProperty('name', 'TimeoutError');
        expect(events).toEqual(['record:res-cut']);
        expect(used).toEqual([{ inputTokens: projectedUsage({ feature: 'social.draft' })?.inputTokens, outputTokens: 0 }]);
        expect(used[0]?.inputTokens).toBeGreaterThan(0);
        // The prompt the chat model reported (noteModelRequest) is the more exact figure and wins over the default.
        await expect(
          withAiScope({ orgId: 'org-1', meter }, () =>
            metered('social.draft', async (sent) => {
              sent();
              noteModelRequest(2500);
              throw timeout();
            }),
          ),
        ).rejects.toHaveProperty('name', 'TimeoutError');
        expect(used[1]).toEqual({ inputTokens: 2500, outputTokens: 0 });
        // A call that never left (no request noted, nothing sent) is still released, not counted.
        await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', neverSent(timeout())))).rejects.toHaveProperty('name', 'TimeoutError');
        expect(events).toEqual(['record:res-cut', 'record:res-cut', 'release:res-cut']);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('does not take an error for a cut-off because it carries kind timeout: only the transcription\'s own error class does', async () => {
      const { events, meter } = recording();
      const lookalike = Object.assign(new Error('something else'), { kind: 'timeout' });
      await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', sentThen(lookalike), undefined, expected, cutOff))).rejects.toBe(lookalike);
      // And a provider failure that is not a cut-off counts nothing, even for a call that was sent.
      await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', sentThen(new Error('provider 503')), undefined, expected, cutOff))).rejects.toThrow('provider 503');
      expect(events).toEqual(['release:res-cut', 'release:res-cut']);
    });
  });

  describe('what a call is projected to use before it is made (#5823)', () => {
    it('is what the caller expects, else the default of a text call (a typical prompt in, the default output cap out), else nothing for a call on its own rule', () => {
      const expected = { inputTokens: 10, outputTokens: 5 };
      expect(projectedUsage({ feature: 'social.draft', expected })).toEqual(expected);
      expect(projectedUsage({ feature: 'finance.invoice_extract' })).toEqual({ inputTokens: 4000, outputTokens: DEFAULT_MAX_OUTPUT_TOKENS });
      expect(projectedUsage({ feature: 'kernel.coworker_chat' })).toBeUndefined();
      expect(projectedUsage({ feature: 'meetings.transcribe' })).toBeUndefined();
    });

    it('is priced by the same decimal arithmetic as a recorded call, with no JS number for money', () => {
      const projection = projectedUsage({ feature: 'social.draft' }) as AiUsage;
      expect(aiCost([projection], { inputPerMTok: '3', outputPerMTok: '15' })).toBe('0.134880');
      expect(aiCost([projection], undefined)).toBe('0');
    });
  });

  it('keeps the scopes of two orgs apart when their calls run at the same time', async () => {
    const a = recorder();
    const b = recorder();
    await Promise.all([
      withAiScope({ orgId: 'org-a', meter: a.meter }, () => metered('social.summary', async () => answer)),
      withAiScope({ orgId: 'org-b', meter: b.meter }, () => metered('social.summary', async () => answer)),
    ]);
    expect(a.admitted.map((c) => c.orgId)).toEqual(['org-a']);
    expect(b.admitted.map((c) => c.orgId)).toEqual(['org-b']);
  });

  it('forwards reservation ids to record and releases early on failures without usage', async () => {
    const events: string[] = [];
    const meter: AiMeter = {
      admit: async (call) => {
        events.push(`admit:${call.feature}`);
        return 'res-123';
      },
      record: async (_call, _usage, reservationId) => {
        events.push(`record:${reservationId ?? 'none'}`);
      },
      release: async (_call, reservationId) => {
        events.push(`release:${reservationId}`);
      },
    };

    await withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => answer));
    expect(events).toEqual(['admit:social.draft', 'record:res-123']);

    events.length = 0;
    await expect(
      withAiScope({ orgId: 'org-1', meter }, () =>
        metered('social.draft', async () => {
          throw new Error('provider 503');
        }),
      ),
    ).rejects.toThrow('provider 503');
    expect(events).toEqual(['admit:social.draft', 'release:res-123']);

    const brokenRelease: AiMeter = {
      admit: async () => 'res-456',
      record: async () => {},
      release: async () => {
        throw new Error('release failed');
      },
    };
    await expect(
      withAiScope({ orgId: 'org-1', meter: brokenRelease }, () =>
        metered('social.draft', async () => {
          throw new Error('original error');
        }),
      ),
    ).rejects.toThrow('original error');
    const brokenOnUsage: AiMeter = {
      admit: async () => 'res-789',
      record: async (_call, _usage, reservationId) => {
        events.push(`record:${reservationId ?? 'none'}`);
      },
      release: async (_call, reservationId) => {
        events.push(`release:${reservationId}`);
      },
    };
    events.length = 0;
    const onUsage = vi.fn(() => {
      throw new Error('onUsage boom');
    });
    await expect(
      withAiScope({ orgId: 'org-1', meter: brokenOnUsage }, () =>
        metered('social.draft', async () => answer, onUsage),
      ),
    ).resolves.toBe(answer);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['record:res-789']);
  });
});

describe('aiCost', () => {
  const price = { inputPerMTok: '3', outputPerMTok: '15' };
  it('prices tokens with decimal arithmetic, six decimals', () => {
    expect(aiCost([{ inputTokens: 2000, outputTokens: 500 }, { inputTokens: 1000, outputTokens: 0 }], price)).toBe('0.016500');
    expect(aiCost([{ inputTokens: 1, outputTokens: 1 }], { inputPerMTok: '0.1', outputPerMTok: '0.2' })).toBe('0.000000');
    expect(aiCost([], price)).toBe('0.000000');
  });
  it('costs nothing without a price', () => {
    expect(aiCost([{ inputTokens: 2000, outputTokens: 500 }], undefined)).toBe('0');
  });
});

// The per-call ledger (#7279): one step per metered call, whatever its outcome.
describe('metered steps (#7279)', () => {
  function stepper(admit?: () => void) {
    const steps: AiStep[] = [];
    const meter: AiMeter = {
      admit: async () => admit?.(),
      record: async () => {},
      step: async (_call, step) => {
        steps.push(step);
      },
    };
    return { meter, steps };
  }
  const zero = { inputTokens: 0, outputTokens: 0 };

  it('records one succeeded step with the tokens, and the model name and request id of the answer when they are safe labels', async () => {
    const { meter, steps } = stepper();
    await withAiScope({ orgId: 'org-1', meter }, () =>
      metered('social.draft', async () => ({ usage: { inputTokens: 5, outputTokens: 7 }, response: { id: 'req_abc-123', modelId: 'crove-fast' } })),
    );
    expect(steps).toEqual([{ outcome: 'succeeded', usage: { inputTokens: 5, outputTokens: 7 }, modelId: 'crove-fast', requestId: 'req_abc-123', promptHash: null, toolsetHash: null }]);
  });

  it('stores null for a model name or request id that is not a safe label, never the text', async () => {
    const { meter, steps } = stepper();
    await withAiScope({ orgId: 'org-1', meter }, () =>
      metered('social.draft', async () => ({ usage: { inputTokens: 1, outputTokens: 1 }, response: { id: 'a b\nc', modelId: 'x'.repeat(81) } })),
    );
    expect(steps[0]).toMatchObject({ outcome: 'succeeded', modelId: null, requestId: null, promptHash: null, toolsetHash: null });
  });

  it('records a refused step when the budget refuses, and no step when the meter itself fails', async () => {
    const refused = stepper(() => {
      throw new AiBudgetExhaustedError('org', null);
    });
    await expect(withAiScope({ orgId: 'org-1', meter: refused.meter }, () => metered('social.draft', async () => answer))).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    expect(refused.steps).toEqual([{ outcome: 'refused', usage: zero, modelId: null, requestId: null, promptHash: null, toolsetHash: null }]);
    const broken = stepper(() => {
      throw new Error('database down');
    });
    await expect(withAiScope({ orgId: 'org-1', meter: broken.meter }, () => metered('social.draft', async () => answer))).rejects.toThrow('database down');
    expect(broken.steps).toEqual([]);
  });

  it('records a failed step for a call that failed with nothing to settle, and an unusable one that was paid', async () => {
    const failed = stepper();
    await expect(withAiScope({ orgId: 'org-1', meter: failed.meter }, () => metered('social.draft', async () => { throw new Error('network'); }))).rejects.toThrow('network');
    expect(failed.steps).toEqual([{ outcome: 'failed', usage: zero, modelId: null, requestId: null, promptHash: null, toolsetHash: null }]);
    const unusable = stepper();
    const error = new NoObjectGeneratedError({ message: 'x', response: { id: 'r1', timestamp: new Date(), modelId: 'crove-reason' }, usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 } as never, finishReason: 'stop' });
    await expect(withAiScope({ orgId: 'org-1', meter: unusable.meter }, () => metered('social.draft', async () => { throw error; }))).rejects.toBe(error);
    expect(unusable.steps).toEqual([{ outcome: 'unusable', usage: { inputTokens: 9, outputTokens: 3 }, modelId: 'crove-reason', requestId: 'r1', promptHash: null, toolsetHash: null }]);
  });

  it('records a cut_off step at zero for a sent request cut off with nothing to settle at (a feature on its own rule that passes no usage), and a failed one for a request that never went out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cut = stepper();
    const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
    await expect(withAiScope({ orgId: 'org-1', meter: cut.meter }, () => metered('kernel.coworker_chat', async (sent: () => void) => { sent(); throw abortError; }))).rejects.toBe(abortError);
    expect(cut.steps).toEqual([{ outcome: 'cut_off', usage: zero, modelId: null, requestId: null, promptHash: null, toolsetHash: null }]);
    const early = stepper();
    await expect(withAiScope({ orgId: 'org-1', meter: early.meter }, () => metered('kernel.coworker_chat', async () => { throw abortError; }))).rejects.toBe(abortError);
    expect(early.steps).toEqual([{ outcome: 'failed', usage: zero, modelId: null, requestId: null, promptHash: null, toolsetHash: null }]);
    warn.mockRestore();
  });

  it('carries valid SHA-256 prompt and toolset hashes to meter.step and drops non-hash values to null (#7301)', async () => {
    const promptHash = hashPrompt({ system: 'sys', prompt: 'user prompt' });
    const toolsetHash = hashToolset(['b_tool', 'a_tool']);
    expect(promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(toolsetHash).toBe(hashToolset(['a_tool', 'b_tool']));
    expect(hashPrompt({ system: 'sys', prompt: 'user prompt', attachments: [new Uint8Array([1, 2, 3])] })).not.toBe(promptHash);

    const valid = stepper();
    await withAiScope({ orgId: 'org-1', meter: valid.meter }, () =>
      metered('social.draft', async () => answer, undefined, undefined, undefined, { promptHash, toolsetHash }),
    );
    expect(valid.steps[0]).toMatchObject({ outcome: 'succeeded', promptHash, toolsetHash });

    const invalid = stepper();
    await withAiScope({ orgId: 'org-1', meter: invalid.meter }, () =>
      metered('social.draft', async () => answer, undefined, undefined, undefined, {
        promptHash: 'raw prompt text must never pass through',
        toolsetHash: 'A'.repeat(64),
      }),
    );
    expect(invalid.steps[0]).toMatchObject({ outcome: 'succeeded', promptHash: null, toolsetHash: null });
  });

  it('writes prompt and toolset hashes for a converted caller against a fake model endpoint (#7301)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'fake-title-1',
          object: 'chat.completion',
          created: 0,
          model: 'fake-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Weekly sync' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      const { meter, steps } = stepper();
      const prompt = { system: 'Suggest a title.', user: 'Agenda: Q3 review' };
      const out = await withAiScope({ orgId: 'org-1', meter }, () =>
        generateMeetingTitleText({ baseURL, apiKey: 'test-key', model: 'fake-model' }, prompt),
      );
      expect(out.text).toBe('Weekly sync');
      expect(steps).toEqual([
        {
          outcome: 'succeeded',
          usage: { inputTokens: 15, outputTokens: 4 },
          modelId: 'fake-model',
          requestId: 'fake-title-1',
          promptHash: hashPrompt({ system: prompt.system, prompt: prompt.user }),
          toolsetHash: EMPTY_TOOLSET_HASH,
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not fail the call when the step cannot be written', async () => {
    const meter: AiMeter = { admit: async () => {}, record: async () => {}, step: async () => { throw new Error('boom'); } };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => answer))).resolves.toBe(answer);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
