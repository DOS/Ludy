// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy summary (#2580, M6 part B2) goes through the AI budget meter and nowhere else: outside an AI scope it is refused before any
// request, a spent budget refuses it before any request, and a provider failure is a fixed word that never quotes the provider.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, AiMeterMissingError, SummaryModelError, generateMeetingSummaryText, withAiScope, type AiConfig, type AiMeter } from '../src/index.ts';

// A port nothing listens on: any request that was made would fail as a network error, so the tests see it.
const CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:9/v1', apiKey: null, model: 'test-model' };
const PROMPT = { system: 'Tóm tắt', user: 'Bí mật của khách A' };

describe('generateMeetingSummaryText', () => {
  it('is refused outside an AI scope, before any request', async () => {
    await expect(generateMeetingSummaryText(CONFIG, PROMPT, 500)).rejects.toBeInstanceOf(AiMeterMissingError);
  });

  it('is refused when the member\'s meter refuses, and the meter was asked for this feature and run', async () => {
    const asked: Array<{ feature: string; memberRunId: string | null | undefined }> = [];
    const meter: AiMeter = {
      admit: async (call) => {
        asked.push({ feature: call.feature, memberRunId: call.memberRunId });
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => undefined,
    };
    await expect(withAiScope({ orgId: 'org-1', memberRunId: 'run-1', meter }, () => generateMeetingSummaryText(CONFIG, PROMPT, 500))).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    expect(asked).toEqual([{ feature: 'meetings.summary', memberRunId: 'run-1' }]);
  });

  it('turns a provider failure into a fixed word that quotes nothing', async () => {
    const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const error = await withAiScope({ orgId: 'org-1', memberRunId: 'run-1', meter }, () => generateMeetingSummaryText(CONFIG, PROMPT, 2000)).then(
      () => null,
      (e: unknown) => e as unknown,
    );
    expect(error).toBeInstanceOf(SummaryModelError);
    expect((error as SummaryModelError).message).toMatch(/^SUMMARY_(FAILED|TIMEOUT)$/);
    expect(String((error as Error).message) + String((error as Error).stack)).not.toContain('Bí mật');
  });

  it('aborts promptly with SummaryModelError(timeout) when the caller signal aborts (#2907)', async () => {
    const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    let requestSeen = false;
    let requestClosed = false;
    const server: Server = createServer((req, res) => {
      requestSeen = true;
      req.on('close', () => {
        requestClosed = true;
      });
      res.on('close', () => {
        requestClosed = true;
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), 60);
    const started = Date.now();
    try {
      const error = await withAiScope({ orgId: 'org-1', memberRunId: 'run-abort', meter }, () =>
        generateMeetingSummaryText({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: null, model: 'test-model' }, PROMPT, 10_000, controller.signal),
      ).then(
        () => null,
        (e: unknown) => e as unknown,
      );
      expect(Date.now() - started).toBeLessThan(2000);
      expect(requestSeen).toBe(true);
      expect(error).toBeInstanceOf(SummaryModelError);
      expect((error as SummaryModelError).kind).toBe('timeout');
      expect((error as SummaryModelError).message).toBe('SUMMARY_TIMEOUT');
      await new Promise((r) => setTimeout(r, 20));
      expect(requestClosed).toBe(true);
    } finally {
      clearTimeout(abortTimer);
      server.closeAllConnections();
      server.close();
    }
  });
});
