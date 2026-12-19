// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for OSS-safe RSS & owned-channel social listening worker sweep, scanNow, and mail links (#9894 Slice 2).
import { describe, expect, it, vi } from 'vitest';
import type { ExtractClient } from '@ludy/extract-contract';
import type { Db } from '@ludy/db';
import { EgressError, type guardedFetch, type Runtime } from '@ludy/kernel-runtime';
import type { ListeningMonitorSource } from '@ludy/mod-social';
import { renderNotificationMail } from '../src/notification-mail.ts';
import { scanListeningSourceNow, sweepSocialListening } from '../src/social-listening-worker.ts';

function mockWorkerDb(rowsByKind: { rss?: { org_id: string; source_id: string }[]; owned_mentions?: { org_id: string; source_id: string }[] }): Db {
  let call = 0;
  return {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: '', parameters: [], query: node }),
      executeQuery: async () => {
        call += 1;
        if (call === 1) return { rows: rowsByKind.rss ?? [] };
        if (call === 2) return { rows: rowsByKind.owned_mentions ?? [] };
        return { rows: [] };
      },
      withPlugins: () => ({}),
    }),
  } as unknown as Db;
}

function makeRuntime(overrides: Partial<Runtime> = {}): Runtime {
  return {
    installed: (id: string) => id === 'social',
    query: vi.fn(),
    execute: vi.fn(),
    ...overrides,
  } as unknown as Runtime;
}

describe('social listening worker sweep & scanNow (#9894 Slice 2)', () => {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const rssSourceId = '22222222-2222-4222-8222-222222222222';
  const ownedSourceId = '33333333-3333-4333-8333-333333333333';

  it('polls due RSS sources via readFeedOnce and scans due owned_mentions sources', async () => {
    const query = vi.fn().mockResolvedValueOnce({
      id: rssSourceId,
      kind: 'rss',
      name: 'Industry RSS',
      feedUrl: 'https://news.example.com/rss.xml',
      connectionIds: [],
      enabled: true,
      paused: false,
    } satisfies ListeningMonitorSource);

    const execute = vi
      .fn()
      .mockResolvedValueOnce({ inserted: 2, urgent: 1, paused: false, error: null })
      .mockResolvedValueOnce({ inserted: 3, urgent: 0, paused: false, error: null });

    const runtime = makeRuntime({ query, execute });
    const workerDb = mockWorkerDb({
      rss: [{ org_id: orgId, source_id: rssSourceId }],
      owned_mentions: [{ org_id: orgId, source_id: ownedSourceId }],
    });

    const fetchMock = vi.fn<typeof guardedFetch>().mockResolvedValue({
      status: 200,
      contentType: 'application/rss+xml; charset=utf-8',
      body: Buffer.from('<rss><channel><title>News</title><item><title>Brand alert</title></item></channel></rss>'),
      truncated: false,
      finalUrl: 'https://news.example.com/rss.xml',
    });

    const extractMock: ExtractClient = {
      extract: vi.fn().mockResolvedValue({
        ok: true,
        feed: {
          title: 'Industry News',
          items: [
            {
              key: 'item-1',
              title: 'Brand review',
              link: 'https://news.example.com/1',
              summary: 'Shipping was delayed',
              publishedAt: '2026-12-19T00:00:00.000Z',
            },
          ],
        },
      }),
    } as unknown as ExtractClient;

    const result = await sweepSocialListening({ runtime, workerDb, extract: extractMock, fetch: fetchMock });

    expect(result).toEqual({ rssInserted: 2, ownedInserted: 3, urgent: 1 });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://news.example.com/rss.xml',
      expect.objectContaining({ overLimit: 'truncate' }),
    );
    expect(execute).toHaveBeenNthCalledWith(
      1,
      'social.listening.rss_record',
      expect.objectContaining({
        sourceId: rssSourceId,
        result: expect.objectContaining({ ok: true, title: 'Industry News' }),
      }),
      { actor: { type: 'system', component: 'social.listening' }, orgId },
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      'social.listening.owned_scan_record',
      { sourceId: ownedSourceId },
      { actor: { type: 'system', component: 'social.listening' }, orgId },
    );
  });

  it('records SSRF egress errors so RSS sources can auto-pause after 5 consecutive failures', async () => {
    const query = vi.fn().mockResolvedValueOnce({
      id: rssSourceId,
      kind: 'rss',
      name: 'Blocked RSS',
      feedUrl: 'http://169.254.169.254/latest/meta-data/',
      connectionIds: [],
      enabled: true,
      paused: false,
    } satisfies ListeningMonitorSource);
    const execute = vi.fn().mockResolvedValueOnce({ inserted: 0, urgent: 0, paused: true, error: 'blocked' });
    const runtime = makeRuntime({ query, execute });
    const workerDb = mockWorkerDb({ rss: [{ org_id: orgId, source_id: rssSourceId }] });
    const fetchMock = vi.fn<typeof guardedFetch>().mockRejectedValue(new EgressError('blocked', 'private ip'));
    const extractMock = { extract: vi.fn() } as unknown as ExtractClient;

    const result = await sweepSocialListening({ runtime, workerDb, extract: extractMock, fetch: fetchMock });

    expect(result).toEqual({ rssInserted: 0, ownedInserted: 0, urgent: 0 });
    expect(extractMock.extract).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      'social.listening.rss_record',
      { sourceId: rssSourceId, result: { ok: false, error: 'blocked' } },
      { actor: { type: 'system', component: 'social.listening' }, orgId },
    );
  });

  it('leaves RSS source unpenalized when extract sandbox is temporarily unavailable', async () => {
    const query = vi.fn().mockResolvedValueOnce({
      id: rssSourceId,
      kind: 'rss',
      name: 'Good RSS',
      feedUrl: 'https://news.example.com/rss.xml',
      connectionIds: [],
      enabled: true,
      paused: false,
    } satisfies ListeningMonitorSource);
    const execute = vi.fn();
    const runtime = makeRuntime({ query, execute });
    const workerDb = mockWorkerDb({ rss: [{ org_id: orgId, source_id: rssSourceId }] });
    const fetchMock = vi.fn<typeof guardedFetch>().mockResolvedValue({
      status: 200,
      contentType: 'application/xml',
      body: Buffer.from('<rss></rss>'),
      truncated: false,
      finalUrl: 'https://news.example.com/rss.xml',
    });
    const extractMock = {
      extract: vi.fn().mockResolvedValue({ ok: false, code: 'unavailable' }),
    } as unknown as ExtractClient;

    await sweepSocialListening({ runtime, workerDb, extract: extractMock, fetch: fetchMock });

    expect(execute).not.toHaveBeenCalled();
  });

  it('skips sweeping altogether when social module is not installed', async () => {
    const runtime = makeRuntime({ installed: () => false });
    const workerDb = mockWorkerDb({ rss: [{ org_id: orgId, source_id: rssSourceId }] });
    const extractMock = { extract: vi.fn() } as unknown as ExtractClient;

    const res = await sweepSocialListening({ runtime, workerDb, extract: extractMock });
    expect(res).toEqual({ rssInserted: 0, ownedInserted: 0, urgent: 0 });
  });

  it('runs admin scanListeningSourceNow for RSS and owned_mentions with allowPaused and rejects webhook sources', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ inserted: 1, urgent: 0, paused: false, error: null })
      .mockResolvedValueOnce({ inserted: 2, urgent: 1, paused: false, error: null });
    const runtime = makeRuntime({ execute });
    const fetchMock = vi.fn<typeof guardedFetch>().mockResolvedValue({
      status: 200,
      contentType: 'application/rss+xml',
      body: Buffer.from('<rss></rss>'),
      truncated: false,
      finalUrl: 'https://news.example.com/rss.xml',
    });
    const extractMock = {
      extract: vi.fn().mockResolvedValue({ ok: true, title: 'Blog', feed: { title: 'Blog', items: [] } }),
    } as unknown as ExtractClient;

    const rssRes = await scanListeningSourceNow(
      { runtime, extract: extractMock, fetch: fetchMock },
      {
        orgId,
        source: {
          id: rssSourceId,
          kind: 'rss',
          name: 'RSS',
          feedUrl: 'https://news.example.com/rss.xml',
          connectionIds: [],
          enabled: true,
          paused: true,
        },
      },
    );
    expect(rssRes.inserted).toBe(1);
    expect(execute).toHaveBeenNthCalledWith(
      1,
      'social.listening.rss_record',
      expect.objectContaining({ sourceId: rssSourceId, allowPaused: true }),
      { actor: { type: 'system', component: 'social.listening.scan_now' }, orgId },
    );

    const ownedRes = await scanListeningSourceNow(
      { runtime },
      {
        orgId,
        source: {
          id: ownedSourceId,
          kind: 'owned_mentions',
          name: 'Owned',
          feedUrl: null,
          connectionIds: [],
          enabled: true,
          paused: false,
        },
      },
    );
    expect(ownedRes.urgent).toBe(1);
    expect(execute).toHaveBeenNthCalledWith(
      2,
      'social.listening.owned_scan_record',
      { sourceId: ownedSourceId, allowPaused: true },
      { actor: { type: 'system', component: 'social.listening.scan_now' }, orgId },
    );

    await expect(
      scanListeningSourceNow(
        { runtime },
        {
          orgId,
          source: {
            id: rssSourceId,
            kind: 'webhook',
            name: 'Webhook',
            feedUrl: null,
            connectionIds: [],
            enabled: true,
            paused: false,
          },
        },
      ),
    ).rejects.toThrow();

    await expect(
      scanListeningSourceNow(
        { runtime },
        {
          orgId,
          source: {
            id: rssSourceId,
            kind: 'rss',
            name: 'RSS',
            feedUrl: 'https://news.example.com/rss.xml',
            connectionIds: [],
            enabled: true,
            paused: false,
          },
        },
      ),
    ).rejects.toThrow();
  });

  it('renders urgent listening notification emails pointing to /social/listening?sentiment=urgent_complaint', async () => {
    const mail = await renderNotificationMail({
      messageId: 'm-listening-slice2',
      brand: 'Ludy',
      publicUrl: 'https://app.ludy.example',
      inboundAddress: null,
      subject: 'Có phản hồi khẩn cấp cần kiểm tra',
      payload: {
        kind: 'listening_urgent',
        org: 'Tiệm Bánh A',
        path: '/tiem-banh-a/social/listening?sentiment=urgent_complaint',
      },
      execute: () => Promise.reject(new Error('not used')),
    });
    expect(mail).not.toBeNull();
    expect(mail?.text).toContain('https://app.ludy.example/tiem-banh-a/social/listening?sentiment=urgent_complaint');

    const rejected = await renderNotificationMail({
      messageId: 'm-listening-bad-kind',
      brand: 'Ludy',
      publicUrl: 'https://app.ludy.example',
      inboundAddress: null,
      subject: 'Wrong kind',
      payload: {
        kind: 'failed',
        org: 'Tiệm Bánh A',
        path: '/tiem-banh-a/social/listening?sentiment=urgent_complaint',
      },
      execute: () => Promise.reject(new Error('not used')),
    });
    expect(rejected).toBeNull();
  });
});
