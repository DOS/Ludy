// SPDX-License-Identifier: AGPL-3.0-only
// The AI budget meter's door (#2382): what metered() asks before a call and tells after it.
import { NoObjectGeneratedError } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, AiMeterMissingError, aiCost, metered, withAiScope, type AiCall, type AiMeter, type AiUsage } from '../src/index.ts';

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

  it('settles a call that an abort or a deadline cut off at the caller\'s cut-off usage, else at the expected usage, instead of releasing it (#5816)', async () => {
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
    const timeout = () => new DOMException('The operation timed out.', 'TimeoutError');
    const abort = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    const expected = { inputTokens: 1800, outputTokens: 350 };
    const cutOff = { inputTokens: 900, outputTokens: 0 };

    // Cut off, the caller says what the provider already holds: counted at that.
    await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => { throw timeout(); }, undefined, expected, cutOff))).rejects.toHaveProperty('name', 'TimeoutError');
    // Cut off, only `expected` known: counted at it.
    await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => { throw abort(); }, undefined, expected))).rejects.toHaveProperty('name', 'AbortError');
    expect(events).toEqual(['record:res-cut', 'record:res-cut']);
    expect(used).toEqual([cutOff, expected]);

    // Wrapped aborts count too: an error whose cause is an abort (an HTTP client's wrapper), the AI SDK's ResponseAborted, and the transcription's own timeout kind.
    events.length = 0;
    used.length = 0;
    const wrapped = Object.assign(new Error('request failed'), { cause: timeout() });
    const responseAborted = Object.assign(new Error('aborted'), { name: 'ResponseAborted' });
    const transcriptionTimeout = Object.assign(new Error('transcription failed (timeout)'), { name: 'TranscriptionError', kind: 'timeout' });
    for (const thrown of [wrapped, responseAborted, transcriptionTimeout]) {
      await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => { throw thrown; }, undefined, expected))).rejects.toBe(thrown);
    }
    expect(events).toEqual(['record:res-cut', 'record:res-cut', 'record:res-cut']);
    expect(used).toEqual([expected, expected, expected]);

    // Cut off with nothing to settle at: the hold is released, as before.
    events.length = 0;
    await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => { throw timeout(); }))).rejects.toHaveProperty('name', 'TimeoutError');
    expect(events).toEqual(['release:res-cut']);

    // A provider failure that is not a cut-off still counts nothing, even with an expected usage (the provider refused or never took the call).
    events.length = 0;
    await expect(withAiScope({ orgId: 'org-1', meter }, () => metered('social.draft', async () => { throw new Error('provider 503'); }, undefined, expected, cutOff))).rejects.toThrow('provider 503');
    expect(events).toEqual(['release:res-cut']);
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
