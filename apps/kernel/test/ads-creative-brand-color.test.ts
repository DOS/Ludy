// SPDX-License-Identifier: AGPL-3.0-only
// The brand color in the Creative Studio worker (#13858): read by the server for the job's org, given to the template and to
// the AI writer, and never a reason for a request to fail. The query's own access and tenancy are in modules/sign's DB tests.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateDeterministicCreative, type AdsCreativeRequest, type AdsCreativeResult } from '@ludy/agent';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { runAdsCreative } from '../src/ads-creative-worker.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const REQUEST = '22222222-2222-4222-8222-222222222222';
const BRIEF = 'Cà phê rang mộc cho khách văn phòng';

const source = (mode: 'ai' | 'template') => ({
  requestId: REQUEST,
  orgId: ORG,
  orgName: 'Quán Mộc',
  requestedBy: '33333333-3333-4333-8333-333333333333',
  objective: 'traffic',
  aspectRatio: '1:1',
  mode,
  brief: BRIEF,
  sourcePostId: null,
  styleProfileId: null,
  adStyle: null,
});

function setup(mode: 'ai' | 'template', options: { sign: boolean; color?: () => string | null }) {
  const colorReads: unknown[] = [];
  const stored: Buffer[] = [];
  const runtime = {
    installed: (module: string) => module === 'sign' && options.sign,
    query: async (name: string, _input: unknown, call: unknown) => {
      if (name === 'ads.creative.request_source') return source(mode);
      if (name !== 'sign.branding.accent_color') throw new Error(`unexpected query ${name}`);
      colorReads.push(call);
      return { accentColor: options.color?.() ?? null };
    },
    execute: async (name: string) => (name === 'kernel.file.ingest' ? { fileId: REQUEST } : { recorded: true }),
  } as unknown as Runtime;
  const store = {
    put: async (_key: string, bytes: Uint8Array) => {
      stored.push(Buffer.from(bytes));
      return 'content:test';
    },
  } as unknown as BlobStore;
  return { runtime, store, colorReads, stored };
}

const template = (brandColor: string | null) =>
  Buffer.from(
    generateDeterministicCreative({ objective: 'traffic', aspectRatio: '1:1', brief: BRIEF, orgName: 'Quán Mộc', requestId: REQUEST, brandColor }).imageBytes,
  );

describe('Creative Studio worker: brand color', () => {
  afterEach(() => vi.restoreAllMocks());

  it('draws the template in the color of the org the job is for, read as the system', async () => {
    const t = setup('template', { sign: true, color: () => '#b45309' });
    expect(await runAdsCreative({ runtime: t.runtime, store: t.store, writer: null }, { orgId: ORG, requestId: REQUEST })).toBe('written');
    expect(t.colorReads).toEqual([{ actor: { type: 'system', component: 'ads' }, orgId: ORG }]);
    expect(t.stored).toHaveLength(1);
    expect(t.stored[0]?.equals(template('#b45309'))).toBe(true);
  });

  it('gives the AI writer the color', async () => {
    const t = setup('ai', { sign: true, color: () => '#0f766e' });
    const asked: AdsCreativeRequest[] = [];
    const writer = {
      generate: async (request: AdsCreativeRequest): Promise<AdsCreativeResult> => {
        asked.push(request);
        return { kind: 'none', code: 'COPY_EMPTY' };
      },
    };
    expect(await runAdsCreative({ runtime: t.runtime, store: t.store, writer }, { orgId: ORG, requestId: REQUEST })).toBe('none');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.brandColor).toBe('#0f766e');
  });

  it('keeps the standard picture without eSign, without a color, and when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = () => {
      throw new Error('app is off');
    };
    for (const options of [{ sign: false }, { sign: true }, { sign: true, color: failing }]) {
      const t = setup('template', options);
      expect(await runAdsCreative({ runtime: t.runtime, store: t.store, writer: null }, { orgId: ORG, requestId: REQUEST })).toBe('written');
      expect(t.colorReads).toHaveLength(options.sign ? 1 : 0);
      expect(t.stored[0]?.equals(template(null))).toBe(true);
    }
  });
});
