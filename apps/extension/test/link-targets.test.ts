// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional project/customer pre-tagging API helpers in the Chrome extension (#8723).
import { describe, expect, it } from 'vitest';
import { createClient, readLinkTargets, sanitizeLinkTargetName } from '../src/api.ts';

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PARTY_A = '22222222-2222-4222-8222-222222222222';

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('extension linkTargets (#8723)', () => {
  it('parses valid envelope and bare responses, trims names, and deduplicates ids', () => {
    const payload = {
      projects: [
        { id: PROJECT_A, name: `  ${'P'.repeat(250)}  ` },
        { id: PROJECT_A, name: 'Duplicate ignored' },
        { id: '33333333-3333-4333-8333-333333333333', name: '   ' },
      ],
      parties: [{ id: PARTY_A, name: 'Khách hàng A' }],
    };
    for (const raw of [payload, { json: payload }]) {
      const parsed = readLinkTargets(raw);
      expect(parsed).toEqual({
        projects: [{ id: PROJECT_A, name: 'P'.repeat(200) }],
        parties: [{ id: PARTY_A, name: 'Khách hàng A' }],
      });
    }
  });

  it('rejects malformed payloads, non-UUID ids, or more than 20 items', () => {
    expect(readLinkTargets(null)).toBeNull();
    expect(readLinkTargets({ json: { projects: 'bad', parties: [] } })).toBeNull();
    expect(readLinkTargets({ json: { projects: [{ id: 'not-uuid', name: 'A' }], parties: [] } })).toBeNull();
    expect(readLinkTargets({ json: { projects: [], parties: [{ id: PARTY_A, name: 42 }] } })).toBeNull();
    const tooMany = Array.from({ length: 21 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: `P${i}`,
    }));
    expect(readLinkTargets({ json: { projects: tooMany, parties: [] } })).toBeNull();
  });

  it('calls POST /api/rpc/meetings/linkTargets and degrades to null on 404/403/network errors', async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') });
      return jsonResponse(200, {
        json: {
          projects: [{ id: PROJECT_A, name: 'Dự án A' }],
          parties: [{ id: PARTY_A, name: 'Công ty X' }],
        },
      });
    });
    const res = await client.linkTargets();
    expect(res).toEqual({
      projects: [{ id: PROJECT_A, name: 'Dự án A' }],
      parties: [{ id: PARTY_A, name: 'Công ty X' }],
    });
    expect(calls).toEqual([
      {
        url: 'https://api.ludy.vn/api/rpc/meetings/linkTargets',
        body: { json: {} },
        auth: 'Bearer crx_tok',
      },
    ]);

    const oldServer = createClient('https://api.ludy.vn', 'crx_tok', async () => jsonResponse(404, { code: 'NOT_FOUND' }));
    expect(await oldServer.linkTargets()).toBeNull();

    const offline = createClient('https://api.ludy.vn', 'crx_tok', async () => {
      throw new TypeError('offline');
    });
    expect(await offline.linkTargets()).toBeNull();
  });

  it('forwards optional projectId and partyId in createMeeting and omits them when absent', async () => {
    const bodies: unknown[] = [];
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonResponse(200, { json: { meetingId: '99999999-9999-4999-8999-999999999999' } });
    });

    await client.createMeeting({
      title: 'Họp triển khai',
      keepVideo: false,
      consentMethod: 'in_call_chat',
      liveNotes: false,
      projectId: PROJECT_A,
      partyId: PARTY_A,
    });
    await client.createMeeting({
      title: 'Họp nội bộ',
      keepVideo: false,
      consentMethod: 'told_at_start',
      liveNotes: false,
    });

    expect((bodies[0] as { json: Record<string, unknown> }).json.projectId).toBe(PROJECT_A);
    expect((bodies[0] as { json: Record<string, unknown> }).json.partyId).toBe(PARTY_A);
    expect('projectId' in (bodies[1] as { json: Record<string, unknown> }).json).toBe(false);
    expect('partyId' in (bodies[1] as { json: Record<string, unknown> }).json).toBe(false);
  });

  it('strips ASCII/C1 control and Unicode bidi characters, skips empty-after-sanitization rows, and truncates by code points without splitting surrogates (#10165)', () => {
    const PROJECT_B = '33333333-3333-4333-8333-333333333333';
    const PROJECT_C = '44444444-4444-4444-8444-444444444444';
    const PARTY_B = '55555555-5555-4555-8555-555555555555';

    // 199 ASCII chars + 1 astral emoji (2 UTF-16 code units) + trailing chars -> 200 code points, intact emoji.
    const emojiBoundary = `${'A'.repeat(199)}🚀BC`;
    const parsed = readLinkTargets({
      json: {
        projects: [
          { id: PROJECT_A, name: '\u202eDự\u0000 án\u0007\u001f\u007f\u0085 \u2066Alpha\u2069\u200e\u200f\u061c' },
          { id: PROJECT_B, name: '\u0000\u001f\u007f\u202a\u202e\u2066\u2069\u200e\u200f\u061c   ' },
          { id: PROJECT_C, name: emojiBoundary },
        ],
        parties: [
          { id: PARTY_A, name: `Khách\ud83d hàng` },
          { id: PARTY_B, name: `${'B'.repeat(199)}   tail` },
        ],
      },
    });

    expect(parsed).toEqual({
      projects: [
        { id: PROJECT_A, name: 'Dự án Alpha' },
        { id: PROJECT_C, name: `${'A'.repeat(199)}🚀` },
      ],
      parties: [
        { id: PARTY_A, name: 'Khách\ufffd hàng' },
        { id: PARTY_B, name: 'B'.repeat(199) },
      ],
    });
    expect(parsed?.projects[1]?.name.isWellFormed()).toBe(true);
    expect(parsed?.parties[0]?.name.isWellFormed()).toBe(true);
    expect(sanitizeLinkTargetName('🚀'.repeat(205))).toBe('🚀'.repeat(200));
    expect(sanitizeLinkTargetName('Dự\nán\tAlpha\u2028Beta')).toBe('Dự án Alpha Beta');
    expect(sanitizeLinkTargetName('\u202e\u0000\t\n')).toBe('');
  });
});
