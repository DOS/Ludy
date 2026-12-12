// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Meta Lead Ads webhook parsing, Graph lead fetch, leadgen subscription fallback,
// and read-only reply refusal (issue #8175, plan docs/plan/conversations-channels.md section 4.8).
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FACEBOOK_PAGE_INBOX_SCOPES,
  FacebookPagePublisher,
  InstagramPublisher,
  parseFacebookNotices,
  type Fetch,
} from '../src/index.ts';

const SECRET = 's'.repeat(32);
const PAGE_ID = '100200300400500';
const LEADGEN_ID = '88001122334455';
const PAGE_TOKEN = 'p'.repeat(24);
const TOKEN = JSON.stringify({ accessToken: PAGE_TOKEN });

function appSecretProof(token: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(token).digest('hex');
}

describe('Meta Lead Ads webhook parsing (#8175)', () => {
  it('includes leads_retrieval in Facebook Page inbox scopes', () => {
    expect(FACEBOOK_PAGE_INBOX_SCOPES).toContain('leads_retrieval');
  });

  it('parses leadgen changes, deduplicates leadgen_id, and ignores malformed or mismatched page_id entries', () => {
    const now = 1762000200 * 1000;
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000100,
          changes: [
            {
              field: 'leadgen',
              value: {
                leadgen_id: LEADGEN_ID,
                page_id: PAGE_ID,
                form_id: '5500112233',
                ad_id: '7700112233',
                created_time: 1762000050,
              },
            },
            // Duplicate leadgen_id in the same delivery is deduplicated.
            {
              field: 'leadgen',
              value: {
                leadgen_id: LEADGEN_ID,
                page_id: PAGE_ID,
                form_id: '5500112233',
                created_time: 1762000050,
              },
            },
            // Mismatched page_id is ignored.
            {
              field: 'leadgen',
              value: {
                leadgen_id: '9999999999',
                page_id: '999888777666',
                created_time: 1762000051,
              },
            },
            // Non-numeric leadgen_id is ignored.
            {
              field: 'leadgen',
              value: {
                leadgen_id: 'not-a-lead-id',
                page_id: PAGE_ID,
                created_time: 1762000052,
              },
            },
          ],
        },
      ],
    };

    const notices = parseFacebookNotices(new TextEncoder().encode(JSON.stringify(payload)), now);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.accountId).toBe(PAGE_ID);
    expect(notices[0]?.events).toEqual([]);
    expect(notices[0]?.leads).toEqual([
      {
        leadgenId: LEADGEN_ID,
        pageId: PAGE_ID,
        formId: '5500112233',
        adId: '7700112233',
        createdAt: new Date(1762000050 * 1000).toISOString(),
      },
    ]);
  });

  it('keeps feed comments and leadgen changes together on the same Page notice', () => {
    const now = 1762000200 * 1000;
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000100,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900_111',
                post_id: `${PAGE_ID}_900`,
                parent_id: `${PAGE_ID}_900`,
                created_time: 1762000010,
                message: 'Xin chao',
                from: { id: '777888999', name: 'Lan' },
              },
            },
            {
              field: 'leadgen',
              value: {
                leadgen_id: LEADGEN_ID,
                page_id: PAGE_ID,
                form_id: '5500112233',
                created_time: 1762000050,
              },
            },
          ],
        },
      ],
    };

    const notices = parseFacebookNotices(new TextEncoder().encode(JSON.stringify(payload)), now);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.events).toHaveLength(1);
    expect(notices[0]?.leads).toHaveLength(1);
  });
});

describe('FacebookPageConversations.fetchLead, subscribe fallback, and read-only reply refusal (#8175)', () => {
  it('fetches lead answers with Bearer auth and appsecret_proof and parses fields, form_name, and ad_name', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('authorization') });
      return new Response(
        JSON.stringify({
          id: LEADGEN_ID,
          created_time: '2025-12-12T08:00:00+0000',
          form_id: '5500112233',
          form_name: 'Tu van goi ke toan',
          ad_id: '7700112233',
          ad_name: 'Chien dich Thang 12',
          field_data: [
            { name: 'full_name', values: ['Nguyen Minh Anh'] },
            { name: 'phone_number', values: ['+84900000111'] },
            { name: 'email', values: ['anh@example.test'] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const conversations = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations!;
    const result = await conversations.fetchLead!({
      externalAccountId: PAGE_ID,
      secret: TOKEN,
      leadgenId: LEADGEN_ID,
    });

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.lead).toEqual({
        leadgenId: LEADGEN_ID,
        createdAt: '2025-12-12T08:00:00.000Z',
        formId: '5500112233',
        formName: 'Tu van goi ke toan',
        adId: '7700112233',
        adName: 'Chien dich Thang 12',
        fields: [
          { name: 'full_name', values: ['Nguyen Minh Anh'] },
          { name: 'phone_number', values: ['+84900000111'] },
          { name: 'email', values: ['anh@example.test'] },
        ],
      });
    }
    expect(calls).toHaveLength(1);
    const reqUrl = new URL(calls[0]!.url);
    expect(reqUrl.pathname).toContain(`/${LEADGEN_ID}`);
    expect(reqUrl.searchParams.get('fields')).toBe('id,created_time,field_data,form_id,ad_id,ad_name,form_name');
    expect(reqUrl.searchParams.get('appsecret_proof')).toBe(appSecretProof(PAGE_TOKEN));
    expect(calls[0]!.auth).toBe(`Bearer ${PAGE_TOKEN}`);
  });

  it('rejects ID mismatch and classifies Graph errors without returning PII', async () => {
    const mismatch = await new FacebookPagePublisher(
      { appSecret: SECRET },
      async () => new Response(JSON.stringify({ id: '1111111111', field_data: [] }), { status: 200 }),
    ).conversations!.fetchLead!({
      externalAccountId: PAGE_ID,
      secret: TOKEN,
      leadgenId: LEADGEN_ID,
    });
    expect(mismatch).toEqual({ kind: 'failed', code: 'LEAD_ID_MISMATCH', retry: false });

    const missingPerm = await new FacebookPagePublisher(
      { appSecret: SECRET },
      async () => new Response(JSON.stringify({ error: { code: 200, message: 'Requires leads_retrieval' } }), { status: 403 }),
    ).conversations!.fetchLead!({
      externalAccountId: PAGE_ID,
      secret: TOKEN,
      leadgenId: LEADGEN_ID,
    });
    expect(missingPerm).toEqual({ kind: 'failed', code: '200', retry: false });

    const transient = await new FacebookPagePublisher(
      { appSecret: SECRET },
      async () => new Response(JSON.stringify({ error: { code: 4, message: 'Application request limit reached' } }), { status: 429 }),
    ).conversations!.fetchLead!({
      externalAccountId: PAGE_ID,
      secret: TOKEN,
      leadgenId: LEADGEN_ID,
    });
    expect(transient).toEqual({ kind: 'failed', code: '4', retry: true });
  });

  it('falls back to subscribing without leadgen when Meta refuses leads_retrieval permission', async () => {
    const subscribedFields: string[] = [];
    const fetchImpl: Fetch = async (_input, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const params = new URLSearchParams(body);
      const fields = params.get('subscribed_fields') ?? '';
      subscribedFields.push(fields);
      if (fields.includes('leadgen')) {
        return new Response(JSON.stringify({ error: { code: 200, message: '(#200) Requires leads_retrieval permission' } }), { status: 403 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    const conversations = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations!;
    await conversations.subscribe!({
      externalAccountId: PAGE_ID,
      secret: TOKEN,
      fields: 'feed,leadgen',
    });
    expect(subscribedFields).toEqual(['feed,leadgen', 'feed']);
  });

  it('refuses reply on kind lead on both Facebook and Instagram adapters without calling Meta', async () => {
    let called = 0;
    const fetchImpl: Fetch = async () => {
      called++;
      return new Response('{}', { status: 200 });
    };
    const fb = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations!;
    const ig = new InstagramPublisher({ appSecret: SECRET }, fetchImpl).conversations!;

    expect(
      await fb.reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'lead',
        threadId: `lead:${LEADGEN_ID}`,
        postId: null,
        text: 'Hello',
        contactId: `lead:${LEADGEN_ID}`,
        callKey: 'call-1',
      }),
    ).toEqual({ kind: 'rejected', error: 'bad_request', code: 'FB_LEAD_READ_ONLY' });

    expect(
      await ig.reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'lead',
        threadId: `lead:${LEADGEN_ID}`,
        postId: null,
        text: 'Hello',
        contactId: `lead:${LEADGEN_ID}`,
        callKey: 'call-2',
      }),
    ).toEqual({ kind: 'rejected', error: 'bad_request', code: 'IG_LEAD_READ_ONLY' });

    expect(called).toBe(0);
  });
});
