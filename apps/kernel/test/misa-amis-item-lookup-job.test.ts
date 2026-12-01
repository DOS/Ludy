// SPDX-License-Identifier: AGPL-3.0-only
// Browsing the items of a MISA AMIS or MISA ASP connection's catalogue, the worker's half (#4153, follow-up of S3b #4124 of #4103), against a fake MISA and a fake runtime (recorded responses only, no call to MISA):
// which pages it reads and with which access code, the list it records (active entries, narrowed by the typed term, in code order, at most 300), every way a lookup ends, and that no catalogue entry reaches a log
// line, the job's outcome or anything but the one record command's input.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAmisClient, type AmisRequest, type AmisResponse, type AmisTransport } from '@ludy/misa-amis';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { MISA_AMIS_ITEM_LOOKUP_MAX, zMisaAmisItemLookupRecord } from '@ludy/kernel-contract';
import { runMisaAmisItemLookup, runMisaAmisItemLookupExpire } from '../src/misa-amis-item-lookup-job.ts';

const CLIENT_ID = 'planted-client-id-0123456789';
const ACCESS_CODE = 'planted-access-code-abcdef';
const COMPANY = 'ludy-0123456789abcdef0123456789abcdef';
const ORG = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';
const CHANNEL = '33333333-3333-4333-8333-333333333333';
const ENTRY1 = '0194a1c2-8f3e-7b10-9d4a-1e2f3a4b5c6d';
const PLANTED_NAME = 'TEN-MAT-HANG-RIENG-CUA-AMIS';
const REQUESTED = '2026-10-31T09:00:00.000Z';

const ok = (data: unknown): AmisResponse => ({ status: 200, body: JSON.stringify({ Success: true, ErrorMessage: '', Data: data }) });
const fail = (code: string): AmisResponse => ({ status: 200, body: JSON.stringify({ Success: false, ErrorCode: code, ErrorMessage: `planted AMIS text ${ACCESS_CODE}` }) });

// An item catalogue served page by page as get_dictionary does: active and inactive entries, one without a name, a duplicated code, names that must never be logged.
const ITEMS = [
  { inventory_item_id: ENTRY1, inventory_item_code: 'DV_CHUNG', inventory_item_name: PLANTED_NAME },
  { inventory_item_code: 'HH_CU', inventory_item_name: 'Hàng cũ', inactive: true },
  { inventory_item_code: 'CA_PHE', inventory_item_name: 'Cà phê hạt' },
  { inventory_item_code: 'CODE_ONLY' },
  { inventory_item_code: 'TRUNG', inventory_item_name: 'Trùng mã một' },
  { inventory_item_code: 'TRUNG', inventory_item_name: 'Trùng mã hai' },
];

function fakeAmis(options: { items?: unknown[]; prefix?: string; behave?: (path: string, body: Record<string, unknown>) => AmisResponse | undefined } = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const prefix = options.prefix ?? '/amiskt/v1';
  const items = options.items ?? ITEMS;
  const transport: AmisTransport = async (request: AmisRequest) => {
    const path = new URL(request.url).pathname.replace(/^\/apis/, '');
    const body = JSON.parse(request.body) as Record<string, unknown>;
    calls.push({ path, body });
    const forced = options.behave?.(path, body);
    if (forced) return forced;
    if (request.headers.ClientID !== CLIENT_ID) return fail('InvalidAPPID');
    if (path === `${prefix}/token`) return body.access_code === ACCESS_CODE ? ok({ access_token: 'token-1', expired_time: '2027-01-19T20:00:00' }) : fail('InvalidAccessToken');
    if (request.headers['X-MISA-AccessToken'] !== 'token-1') return fail('InvalidToken');
    if (path === `${prefix}/get_dictionary`) {
      const rows = body.data_type === 2 ? items : [];
      return ok(rows.slice(Number(body.skip), Number(body.skip) + Number(body.take)));
    }
    return fail('InvalidParam');
  };
  return { transport, calls };
}

interface Harness {
  runtime: Runtime;
  broker: CredentialBroker;
  queries: Array<{ name: string; input: unknown }>;
  executed: Array<{ name: string; input: unknown; options: unknown }>;
  opened: unknown[];
}
function harness(options: { target?: unknown; credential?: () => unknown; recorded?: boolean; product?: 'amis' | 'asp'; term?: string | null } = {}): Harness {
  const queries: Harness['queries'] = [];
  const executed: Harness['executed'] = [];
  const opened: unknown[] = [];
  const target = options.target ?? { action: 'lookup', id: CONNECTION, product: options.product ?? 'amis', channelConnectionId: CHANNEL, orgCompanyCode: COMPANY, requestedAt: REQUESTED, term: options.term ?? null };
  const runtime = {
    query: async (name: string, input: unknown) => {
      queries.push({ name, input });
      if (name === 'finance.misa_amis_item_lookup.target') return target;
      if (name === 'kernel.channel.credential') {
        return options.credential ? options.credential() : { provider: options.product === 'asp' ? 'accounting_misa_asp' : 'accounting_misa_amis', externalAccountId: 'entity', keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') };
      }
      throw new Error(`unexpected query ${name}`);
    },
    execute: async (name: string, input: unknown, callOptions: unknown) => {
      executed.push({ name, input, options: callOptions });
      return options.recorded === undefined ? {} : { recorded: options.recorded };
    },
  } as unknown as Runtime;
  const broker = {
    open: (sealed: unknown, binding: unknown) => {
      opened.push({ sealed, binding });
      return ACCESS_CODE;
    },
  } as unknown as CredentialBroker;
  return { runtime, broker, queries, executed, opened };
}

const recorded = (h: Harness) => h.executed.filter((e) => e.name === 'finance.misa_amis_item_lookup.record').map((e) => e.input);
const run = (h: Harness, amis: ReturnType<typeof fakeAmis>) =>
  runMisaAmisItemLookup({ runtime: h.runtime, broker: h.broker, client: createAmisClient({ clientId: CLIENT_ID, transport: amis.transport }) }, { orgId: ORG, connectionId: CONNECTION });

afterEach(() => vi.restoreAllMocks());

describe('the MISA item lookup job (#4153)', () => {
  it('leaves a connection alone that is gone, no longer active or has no request waiting: nothing is asked, nothing is recorded', async () => {
    for (const reason of ['not_found', 'not_active', 'not_requested']) {
      const h = harness({ target: { action: 'none', reason } });
      const amis = fakeAmis();
      expect(await run(h, amis)).toEqual({ state: 'skipped', reason });
      expect(amis.calls).toEqual([]);
      expect(h.executed).toEqual([]);
      expect(h.opened).toEqual([]);
    }
  });

  it('reads the item catalogue in memory and records the active entries in code order, once, in the system context', async () => {
    const h = harness();
    const amis = fakeAmis();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const outcome = await run(h, amis);
    expect(outcome).toEqual({ state: 'ready' });
    // One token, one page of items; the access code and the connection's own company code go out.
    expect(amis.calls.map((c) => c.path)).toEqual(['/amiskt/v1/token', '/amiskt/v1/get_dictionary']);
    expect(amis.calls[0]?.body).toEqual({ access_code: ACCESS_CODE, org_company_code: COMPANY });
    expect(amis.calls[1]?.body).toMatchObject({ data_type: 2, skip: 0, take: 1000 });
    expect(h.opened).toEqual([{ sealed: { keyId: 'k1', envelope: Buffer.from('sealed') }, binding: { orgId: ORG, provider: 'accounting_misa_amis', externalAccountId: 'entity' } }]);
    // The inactive entry is not offered, a code two active entries share is left out, an entry with no name is listed by its code, and the order is the code's.
    const records = recorded(h);
    expect(records).toEqual([
      {
        connectionId: CONNECTION,
        requestedAt: REQUESTED,
        state: 'ready',
        failure: null,
        list: {
          items: [
            { code: 'CA_PHE', name: 'Cà phê hạt' },
            { code: 'CODE_ONLY', name: null },
            { code: 'DV_CHUNG', name: PLANTED_NAME },
          ],
          truncated: false,
        },
      },
    ]);
    expect(zMisaAmisItemLookupRecord.safeParse(records[0]).success).toBe(true);
    expect(h.executed.every((e) => JSON.stringify(e.options) === JSON.stringify({ actor: { type: 'system', component: 'finance.misa_amis' }, orgId: ORG }))).toBe(true);
    // Nothing of the catalogue is in the outcome or the log.
    expect(JSON.stringify(outcome)).not.toContain(PLANTED_NAME);
    expect(JSON.stringify(log.mock.calls)).not.toContain(PLANTED_NAME);
    expect(JSON.stringify(log.mock.calls)).not.toContain('Cà phê');
  });

  it('narrows the list by the typed term, without regard to case or diacritics, in the code or the name', async () => {
    const byName = harness({ term: 'ca phe' });
    await run(byName, fakeAmis());
    expect(recorded(byName)).toMatchObject([{ state: 'ready', list: { items: [{ code: 'CA_PHE', name: 'Cà phê hạt' }], truncated: false } }]);
    const byCode = harness({ term: 'code_' });
    await run(byCode, fakeAmis());
    expect(recorded(byCode)).toMatchObject([{ list: { items: [{ code: 'CODE_ONLY', name: null }] } }]);
    const none = harness({ term: 'khong co' });
    await run(none, fakeAmis());
    expect(recorded(none)).toMatchObject([{ state: 'ready', list: { items: [], truncated: false } }]);
  });

  it('keeps the first 300 entries by code and says there were more, reading a catalogue of more than a page page by page', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({ inventory_item_code: `SP${String(i).padStart(5, '0')}`, inventory_item_name: `Mặt hàng ${i}` }));
    const h = harness();
    const amis = fakeAmis({ items: many });
    expect(await run(h, amis)).toEqual({ state: 'ready' });
    expect(amis.calls.filter((c) => c.path === '/amiskt/v1/get_dictionary').map((c) => c.body.skip)).toEqual([0, 1000]);
    const [record] = recorded(h) as Array<{ list: { items: Array<{ code: string }>; truncated: boolean } }>;
    expect(record?.list.items).toHaveLength(MISA_AMIS_ITEM_LOOKUP_MAX);
    expect(record?.list.items[0]?.code).toBe('SP00000');
    expect(record?.list.items[MISA_AMIS_ITEM_LOOKUP_MAX - 1]?.code).toBe(`SP${String(MISA_AMIS_ITEM_LOOKUP_MAX - 1).padStart(5, '0')}`);
    expect(record?.list.truncated).toBe(true);
    expect(zMisaAmisItemLookupRecord.safeParse(record).success).toBe(true);
  });

  it('says a record was dropped (the request was filed again, closed or expired while it read) and says nothing when the record was taken', async () => {
    expect(await run(harness({ recorded: false }), fakeAmis())).toEqual({ state: 'ready', superseded: true });
    expect(await run(harness({ recorded: true }), fakeAmis())).toEqual({ state: 'ready' });
  });

  it('fails as catalogue_too_large, recording no list, when the catalogue is longer than 20 pages', async () => {
    const endless = Array.from({ length: 20_000 }, (_, i) => ({ inventory_item_code: `SP${i}`, inventory_item_name: PLANTED_NAME }));
    const h = harness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const amis = fakeAmis({ items: endless });
    expect(await run(h, amis)).toEqual({ state: 'failed', failure: 'catalogue_too_large' });
    expect(recorded(h)).toEqual([{ connectionId: CONNECTION, requestedAt: REQUESTED, state: 'failed', failure: 'catalogue_too_large', list: null }]);
    expect(amis.calls.filter((c) => c.path === '/amiskt/v1/get_dictionary')).toHaveLength(20);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PLANTED_NAME);
  });

  it('records why a list could not be made, as a fixed reason, with no text of AMIS\'s in a record or a log line', async () => {
    const cases: Array<[string, (path: string) => AmisResponse | undefined, string]> = [
      ['a refused access code', (path) => (path.endsWith('/token') ? fail('InvalidAccessToken') : undefined), 'credentials'],
      ['no accounting data connected', (path) => (path.endsWith('/token') ? fail('DBAmisNotConnectDBAC') : undefined), 'credentials'],
      ['the deployment\'s own ClientID unknown to MISA', (path) => (path.endsWith('/token') ? fail('InvalidAPPID') : undefined), 'unreachable'],
      ['a 503', () => ({ status: 503, body: 'planted gateway text' }), 'unreachable'],
      ['an answer in no known shape', (path) => (path.endsWith('/get_dictionary') ? { status: 200, body: 'not json' } : undefined), 'invalid_response'],
    ];
    for (const [label, behave, failure] of cases) {
      const h = harness();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const amis = fakeAmis({ behave: (path) => behave(path) });
      expect(await run(h, amis), label).toEqual({ state: 'failed', failure });
      expect(recorded(h), label).toEqual([{ connectionId: CONNECTION, requestedAt: REQUESTED, state: 'failed', failure, list: null }]);
      const logged = JSON.stringify(warn.mock.calls);
      for (const secret of [ACCESS_CODE, CLIENT_ID, 'planted']) expect(logged, label).not.toContain(secret);
      warn.mockRestore();
    }
  });

  it('never opens a credential sealed for another provider, and records refused credentials', async () => {
    const h = harness({ credential: () => ({ provider: 'einvoice_other', externalAccountId: 'x', keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') }) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const amis = fakeAmis();
    expect(await run(h, amis)).toEqual({ state: 'failed', failure: 'credentials' });
    expect(h.opened).toEqual([]);
    expect(amis.calls).toEqual([]);
  });

  it('records refused credentials, and marks the channel expired, when the member who connected it has left', async () => {
    const h = harness({
      credential: () => {
        throw new DomainError('CHANNEL_OWNER_LEFT', 409, 'x');
      },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await run(h, fakeAmis())).toEqual({ state: 'failed', failure: 'credentials' });
    expect(h.executed.map((e) => e.name)).toEqual(['kernel.channel.mark_expired', 'finance.misa_amis_item_lookup.record']);
  });

  it('reads ASP\'s own catalogue path with the ASP client and opens only a code sealed for ASP', async () => {
    const h = harness({ product: 'asp' });
    const amis = fakeAmis({ prefix: '/asp/v1' });
    const outcome = await runMisaAmisItemLookup(
      { runtime: h.runtime, broker: h.broker, client: null, aspClient: createAmisClient({ clientId: CLIENT_ID, product: 'asp', transport: amis.transport }) },
      { orgId: ORG, connectionId: CONNECTION },
    );
    expect(outcome).toEqual({ state: 'ready' });
    expect(amis.calls.map((c) => c.path)).toEqual(['/asp/v1/token', '/asp/v1/get_dictionary']);
    expect(h.opened).toEqual([{ sealed: { keyId: 'k1', envelope: Buffer.from('sealed') }, binding: { orgId: ORG, provider: 'accounting_misa_asp', externalAccountId: 'entity' } }]);
    // An AMIS-sealed code on an ASP connection is never opened.
    const wrong = harness({ product: 'asp', credential: () => ({ provider: 'accounting_misa_amis', externalAccountId: 'x', keyId: 'k1', envelope: Buffer.from('sealed').toString('base64') }) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const again = fakeAmis({ prefix: '/asp/v1' });
    expect(await runMisaAmisItemLookup({ runtime: wrong.runtime, broker: wrong.broker, client: null, aspClient: createAmisClient({ clientId: CLIENT_ID, product: 'asp', transport: again.transport }) }, { orgId: ORG, connectionId: CONNECTION })).toEqual({
      state: 'failed',
      failure: 'credentials',
    });
    expect(wrong.opened).toEqual([]);
  });

  it('leaves a connection alone whose product the deployment holds no client for: nothing is opened or asked, nothing is recorded', async () => {
    const h = harness({ product: 'asp' });
    const amis = fakeAmis();
    expect(await runMisaAmisItemLookup({ runtime: h.runtime, broker: h.broker, client: createAmisClient({ clientId: CLIENT_ID, transport: amis.transport }), aspClient: null }, { orgId: ORG, connectionId: CONNECTION })).toEqual({
      state: 'skipped',
      reason: 'product_off',
    });
    expect(amis.calls).toEqual([]);
    expect(h.opened).toEqual([]);
    expect(h.executed).toEqual([]);
  });
});

describe('the delayed expiry of a MISA item list', () => {
  it('runs the expire command as the system in the job\'s org, with nothing else and no catalogue access', async () => {
    const h = harness();
    expect(await runMisaAmisItemLookupExpire({ runtime: h.runtime }, { orgId: ORG, connectionId: CONNECTION })).toEqual({});
    expect(h.executed).toEqual([{ name: 'finance.misa_amis_item_lookup.expire', input: {}, options: { actor: { type: 'system', component: 'finance.misa_amis' }, orgId: ORG } }]);
    expect(h.queries).toEqual([]);
    expect(h.opened).toEqual([]);
  });
});
