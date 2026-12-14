// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional project/customer pre-tagging API helpers in the Chrome extension (#8723).
import { describe, expect, it } from 'vitest';
import { createClient, readLinkTargets } from '../src/api.ts';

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
      return jsonResponse(200, { json: { meetingId: 'mtg-1' } });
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
});
