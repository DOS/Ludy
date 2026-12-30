// SPDX-License-Identifier: AGPL-3.0-only
// The marketplace connection card in Settings (#2519), rendered on the server with the API's answers seeded in the cache: what an owner or admin can do, what a member or viewer
// sees, the platforms no adapter serves greyed with the words "bring the report file" and no connect button, the state of the last test and of the last pull in words, and no card at
// all where nothing is offered. Plus the small pure helpers the card uses.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegalEntity, MarketplaceConnection, MarketplaceProviders } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { adapterIdOf, authorizeStateKey, canAuthorize, canPollNow, connectablePlatforms, disconnectInput, fieldIsSecret, incomePollStateKey, marketplaceCardShown, pollStateKey, REAUTHORIZE_NOTICE_DAYS, reauthorizeNotice, reauthorizeNoticeKey, RENEWAL_FAILURES_NOTICE, renewalFailingKey, signsShopeeInBrowser, testStateKey, wordsMode } from '../src/lib/marketplace-connections.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { MarketplaceConnectionsCard, DisconnectControls } = await import('../src/routes/marketplace-connections.tsx');

type Role = 'owner' | 'admin' | 'member' | 'viewer';
// The markup escapes an apostrophe.
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/'/g, '&#x27;');
const rx = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function controlByLabel(html: string, label: string): string {
  const match = new RegExp(`<label\\b([^>]*)\\bfor="([^"]+)"[^>]*>${rx(esc(label))}</label>`).exec(html);
  const id = match?.[2];
  expect(id, `visible <label for="..."> missing for "${label}"`).toBeTruthy();
  expect(match?.[0]).toContain('data-slot="label"');
  return html.match(new RegExp(`<(?:input|select)\\b[^>]*\\bid="${rx(id ?? '')}"[^>]*>`))?.[0] ?? '';
}
const at = '2026-11-03T00:00:00.000Z';
const entity = (id: string, name: string, isDefault: boolean): LegalEntity => ({ id, name, kind: 'company', taxCode: '0100109100', parentId: null, isDefault, createdAt: at, updatedAt: at });
const offered: MarketplaceProviders = {
  adapters: [{ id: 'sandbox', offline: true, push: false, connectFields: [], platforms: ['lazada', 'shopee', 'tiktok_shop'] }],
  platforms: [
    { platform: 'shopee', adapter: true, adapters: ['sandbox'] },
    { platform: 'tiktok_shop', adapter: true, adapters: ['sandbox'] },
    { platform: 'lazada', adapter: true, adapters: ['sandbox'] },
  ],
};
// A deployment with no adapter: every platform stays on the report file.
const none: MarketplaceProviders = { adapters: [], platforms: offered.platforms.map((p) => ({ platform: p.platform, adapter: false, adapters: [] })) };
// One platform with an adapter and two without.
const partial: MarketplaceProviders = {
  adapters: [{ id: 'sandbox', offline: true, push: false, connectFields: [], platforms: ['shopee'] }],
  platforms: [
    { platform: 'shopee', adapter: true, adapters: ['sandbox'] },
    { platform: 'tiktok_shop', adapter: false, adapters: [] },
    { platform: 'lazada', adapter: false, adapters: [] },
  ],
};
const connection = (over: Partial<MarketplaceConnection> = {}): MarketplaceConnection => ({
  id: 'k1',
  connectionId: 'c1',
  legalEntityId: 'e1',
  provider: 'marketplace_sandbox',
  platform: 'shopee',
  displayName: 'Sàn thử nghiệm (shopee)',
  status: 'active',
  lastTestState: null,
  lastTestedAt: null,
  lastPolledAt: null,
  lastPollState: null,
  ordersWaiting: 0,
  authorizeState: null,
  reauthorizeBy: null,
  autoConfirm: false,
  ...over,
});

interface Seed {
  providers?: MarketplaceProviders;
  connections?: MarketplaceConnection[];
  entities?: LegalEntity[];
  locale?: 'en' | 'vi';
}
function card(role: Role, seed: Seed = {}): string {
  const qc = client.current;
  qc.setQueryData(['marketplace', 'providers'], seed.providers ?? offered);
  qc.setQueryData(['marketplace', 'connections', 'list'], seed.connections ?? [connection()]);
  qc.setQueryData(['legalEntities', 'list'], seed.entities ?? [entity('e1', 'Công ty TNHH Mẫu', true)]);
  const locale = seed.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MarketplaceConnectionsCard role={role} orgSlug="acme" layout="inline" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MarketplaceConnectionsCard', () => {
  beforeEach(() => client.current.clear());

  it.each<Role>(['owner', 'admin'])('as %s: lists the connection with its status, the buttons to test, pull now and disconnect, and the connect form', (role) => {
    const html = card(role);
    // The card is a labelled group (a bare aria-label on a div is not announced), named by its visible title.
    expect(html).toMatch(/role="group"[^>]*aria-labelledby="([^"]+)"/);
    const labelId = /role="group"[^>]*aria-labelledby="([^"]+)"/.exec(html)?.[1] ?? '';
    // The title is the element that carries that id (compared as text, so no id character needs escaping).
    const at = html.indexOf(`id="${labelId}"`);
    expect(at).toBeGreaterThan(-1);
    expect(html.slice(at, at + 400)).toContain(`>${en.marketplaceConnections.title}<`);
    expect(html).toContain('Sàn thử nghiệm (shopee)');
    expect(html).toContain(`>${en.marketplaceConnections.status.active}<`);
    expect(html).toContain(en.marketplaceConnections.neverTested);
    expect(html).toContain(en.marketplaceConnections.neverPolled);
    expect(html).toContain(`>${en.marketplaceConnections.test}<`);
    expect(html).toContain(`>${en.marketplaceConnections.pollNow}<`);
    expect(html).toContain(`>${en.marketplaceConnections.disconnect}<`);
    expect(html).toContain(`aria-label="${en.marketplaceConnections.connectTitle}"`);
    expect(html).toContain(esc(en.marketplaceConnections.offlineNote));
    // One adapter and one entity: nothing to choose but the marketplace.
    expect(html).not.toContain(`>${en.marketplaceConnections.adapter}</label>`);
    expect(html).not.toContain(`>${en.marketplaceConnections.entity}</label>`);
    expect(controlByLabel(html, en.marketplaceConnections.platform)).toContain('<select');
    // The card says a pull only stages orders for a person to confirm.
    expect(html).toContain(esc(en.marketplaceConnections.intro));
  });

  it.each<Role>(['member', 'viewer'])('as %s: reads the connection, its test and its last pull, with no button and no form', (role) => {
    const html = card(role, { connections: [connection({ lastTestState: 'works', lastTestedAt: at, lastPolledAt: at, lastPollState: 'ok', ordersWaiting: 3 })] });
    expect(html).toContain(en.marketplaceConnections.testStates.works);
    expect(html).toContain(en.marketplaceConnections.pollStates.ok);
    expect(html).toContain('3 orders');
    expect(html).toContain('waiting in the Inbox');
    expect(html).not.toContain(`>${en.marketplaceConnections.test}<`);
    expect(html).not.toContain(`>${en.marketplaceConnections.pollNow}<`);
    expect(html).not.toContain(`>${en.marketplaceConnections.disconnect}<`);
    expect(html).not.toContain(`aria-label="${en.marketplaceConnections.connectTitle}"`);
  });

  it('greys a platform no adapter serves with the words "bring the report file", and offers no connect for it', () => {
    const html = card('owner', { providers: partial, connections: [] });
    const rows = html.match(/<li[^>]*data-testid="marketplace-platform"[^>]*>/g) ?? [];
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.includes('data-adapter="false"'))).toHaveLength(2);
    expect(html.match(new RegExp(esc(en.marketplaceConnections.fileOnly), 'g'))).toHaveLength(2);
    // Only the offline adapter serves it, so the row says there is a test version to try and does not promise a connection to the marketplace.
    expect(html).toContain(`>${en.marketplaceConnections.adapterTest}<`);
    expect(html).not.toContain(`>${en.marketplaceConnections.adapterOn}<`);
    // The connect form offers only the platform an adapter serves.
    const form = html.slice(html.indexOf(`aria-label="${en.marketplaceConnections.connectTitle}"`));
    expect(form).toContain('>Shopee<');
    expect(form).not.toContain('>TikTok Shop<');
    expect(form).not.toContain('>Lazada<');
    // In Vietnamese the words are the ones the screen promises.
    expect(card('owner', { providers: partial, connections: [], locale: 'vi' })).toContain('nhập file báo cáo');
  });

  it('draws no card when no adapter is on and nothing is connected, and keeps showing what the org has when the adapter was turned off', () => {
    expect(card('owner', { providers: none, connections: [] })).toBe('');
    const viewer = card('viewer', { providers: none, connections: [connection()] });
    expect(viewer).toContain('Sàn thử nghiệm (shopee)');
    expect(viewer.match(new RegExp(esc(en.marketplaceConnections.fileOnly), 'g'))).toHaveLength(3);
    // No adapter: no connect form for an owner either, and no pull button (the adapter is not offered).
    const owner = card('owner', { providers: none, connections: [connection()] });
    expect(owner).not.toContain(`aria-label="${en.marketplaceConnections.connectTitle}"`);
    expect(owner).not.toContain(`>${en.marketplaceConnections.pollNow}<`);
    expect(card('member', { providers: offered, connections: [] })).toContain(en.marketplaceConnections.noConnections);
  });

  it('says what the last test and the last pull found, in words and never in the platform\'s own text', () => {
    for (const state of ['works', 'wrong_credentials', 'api_not_enabled', 'ip_not_allowed', 'unreachable'] as const) {
      expect(card('owner', { connections: [connection({ lastTestState: state, lastTestedAt: at })] })).toContain(esc(en.marketplaceConnections.testStates[state]));
    }
    for (const state of ['ok', 'unreachable', 'credentials', 'rate_limited', 'too_large', 'not_recognized'] as const) {
      expect(card('owner', { connections: [connection({ lastPolledAt: at, lastPollState: state })] })).toContain(esc(en.marketplaceConnections.pollStates[state]));
    }
    const splitLegs = card('owner', { connections: [connection({ lastPolledAt: at, lastPollState: 'ok', lastIncomePolledAt: at, lastIncomePollState: 'rate_limited' })] });
    expect(splitLegs).toContain(esc(en.marketplaceConnections.pollStates.ok));
    expect(splitLegs).toContain(esc(en.marketplaceConnections.pollStates.rate_limited));
    expect(splitLegs).toContain('Income last pulled');
    const incomeOk = card('owner', { connections: [connection({ lastPolledAt: at, lastPollState: 'ok', lastIncomePolledAt: at, lastIncomePollState: 'ok' })] });
    expect(incomeOk).toContain(esc(en.marketplaceConnections.incomePollStates.ok));
    const incomeBad = card('owner', { connections: [connection({ lastPolledAt: at, lastPollState: 'ok', lastIncomePolledAt: at, lastIncomePollState: 'not_recognized' })] });
    expect(incomeBad).toContain(esc(en.marketplaceConnections.incomePollStates.not_recognized));
    expect(incomeBad).not.toContain(esc(en.marketplaceConnections.pollStates.not_recognized));
    expect(card('owner', { connections: [connection({ status: 'expired' })] })).toContain(en.marketplaceConnections.status.expired);
    // A connection that is no longer active has no test and no pull to run.
    const dead = card('owner', { connections: [connection({ status: 'error' })] });
    expect(dead).not.toContain(`>${en.marketplaceConnections.test}<`);
    expect(dead).not.toContain(`>${en.marketplaceConnections.pollNow}<`);
  });

  it('says a platform can be connected only where a real adapter serves it (ST-4)', () => {
    const real: MarketplaceProviders = { ...partial, adapters: [{ id: 'shopee_api', offline: false, push: false, connectFields: ['user', 'password'], platforms: ['shopee'] }] };
    const html = card('owner', { providers: real, connections: [] });
    expect(html).toContain(`>${en.marketplaceConnections.adapterOn}<`);
    expect(html).not.toContain(`>${en.marketplaceConnections.adapterTest}<`);
    expect(en.marketplaceConnections.adapterTest).not.toMatch(/server|sandbox/i);
  });

  it('offers no pull button for an adapter that is not the offline one: the worker polls it', () => {
    const real: MarketplaceProviders = { ...offered, adapters: [{ id: 'sandbox', offline: false, push: false, connectFields: ['user', 'password'], platforms: ['shopee'] }] };
    expect(card('owner', { providers: real })).not.toContain(`>${en.marketplaceConnections.pollNow}<`);
  });

  it('asks for the entity when the org has several, and shows a password field with visible labels for an adapter that names its fields', () => {
    const several = card('owner', { entities: [entity('e1', 'Công ty TNHH Mẫu', true), entity('e2', 'Chi nhánh Hà Nội', false)] });
    expect(controlByLabel(several, en.marketplaceConnections.entity)).toContain('<select');
    expect(several).toContain('Chi nhánh Hà Nội');
    const real = card('owner', {
      providers: {
        ...offered,
        adapters: [
          { id: 'shopee_api', offline: false, push: false, connectFields: ['user', 'password'], platforms: ['shopee'] },
          { id: 'sandbox', offline: true, push: false, connectFields: [], platforms: ['shopee'] },
        ],
      },
      connections: [],
    });
    expect(controlByLabel(real, en.marketplaceConnections.adapter)).toContain('<select');
    // The fields are named in words, not by the adapter's raw field name; a name with no words of its own is shown as it is.
    expect(controlByLabel(real, 'Password')).toContain('type="password"');
    expect(controlByLabel(real, 'Username')).toContain('type="text"');
    const odd = card('owner', { providers: { ...offered, adapters: [{ id: 'shopee_api', offline: false, push: false, connectFields: ['zzField'], platforms: ['shopee'] }] }, connections: [] });
    expect(controlByLabel(odd, 'zzField')).toContain('type="password"');
    expect(real).not.toMatch(/<label[^>]*class="[^"]*sr-only/);
    expect(real).toContain(en.marketplaceConnections.fieldsNote);
    expect(real).not.toContain(en.marketplaceConnections.offlineNote);
    const full = card('owner', {
      providers: {
        ...offered,
        adapters: [
          { id: 'shopee_api', offline: false, push: false, connectFields: ['user', 'password'], platforms: ['shopee'] },
          { id: 'sandbox', offline: true, push: false, connectFields: [], platforms: ['shopee'] },
        ],
      },
      entities: [entity('e1', 'Công ty TNHH Mẫu', true), entity('e2', 'Chi nhánh Hà Nội', false)],
      connections: [connection()],
    });
    const labels = [...full.matchAll(/<label\b([^>]*)>/g)];
    expect(labels).toHaveLength(6);
    const seenFor = new Set<string>();
    for (const match of labels) {
      const attrs = match[1] ?? '';
      expect(attrs).toContain('data-slot="label"');
      expect(attrs).toContain('font-normal');
      const forId = /\bfor="([^"]+)"/.exec(attrs)?.[1] ?? '';
      expect(forId).toBeTruthy();
      expect(seenFor.has(forId)).toBe(false);
      seenFor.add(forId);
      expect(full).toContain(`id="${forId}"`);
    }
    const ids = [...full.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('renders the disconnect confirmation state with a @ludy/ui Label for the discard checkbox, min-h-11, font-normal, and unique for/id pairs (#5720)', () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')}>
        <DisconnectControls ordersWaiting={3} confirming discard={false} pending={false} onStart={noop} onDiscardChange={noop} onConfirm={noop} onCancel={noop} />
        <DisconnectControls ordersWaiting={2} confirming discard pending={false} onStart={noop} onDiscardChange={noop} onConfirm={noop} onCancel={noop} />
      </IntlProvider>,
    );
    expect(html).toContain(en.marketplaceConnections.disconnectConfirm);
    expect(html).toContain(en.marketplaceConnections.disconnectYes);
    expect(html).toContain(en.marketplaceConnections.keep);
    expect(html).toContain(esc(en.marketplaceConnections.discardWaiting.replace('{count}', '3')));
    expect(html).toContain(esc(en.marketplaceConnections.discardWaiting.replace('{count}', '2')));
    const labels = [...html.matchAll(/<label\b([^>]*)>/g)];
    expect(labels).toHaveLength(2);
    const seenFor = new Set<string>();
    for (const match of labels) {
      const attrs = match[1] ?? '';
      expect(attrs).toContain('data-slot="label"');
      expect(attrs).toContain('font-normal');
      expect(attrs).toContain('min-h-11');
      const forId = /\bfor="([^"]+)"/.exec(attrs)?.[1] ?? '';
      expect(forId).toBeTruthy();
      expect(seenFor.has(forId)).toBe(false);
      seenFor.add(forId);
      expect(html).toMatch(new RegExp(`<input\\b[^>]*\\bid="${rx(forId)}"[^>]*type="checkbox"|<input\\b[^>]*type="checkbox"[^>]*\\bid="${rx(forId)}"`));
    }
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);

    const noWaiting = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')}>
        <DisconnectControls ordersWaiting={0} confirming discard={false} pending={false} onStart={noop} onDiscardChange={noop} onConfirm={noop} onCancel={noop} />
      </IntlProvider>,
    );
    expect(noWaiting).toContain(en.marketplaceConnections.disconnectConfirm);
    expect(noWaiting).not.toContain('<label');
  });

  it('draws the push address card only for an owner or admin, a live connection and an adapter this deployment can give an address for (#4348)', () => {
    const adapter = (push: boolean): MarketplaceProviders => ({ adapters: [{ id: 'shopee', offline: false, push, connectFields: ['partnerId', 'partnerKey'], platforms: ['shopee'] }], platforms: [{ platform: 'shopee', adapter: true, adapters: ['shopee'] }] });
    const mine = (over: Partial<MarketplaceConnection> = {}) => connection({ provider: 'marketplace_shopee', platform: 'shopee', displayName: 'shopee (shopee)', ...over });
    const title = esc(en.marketplaceConnections.pushHook.title);
    expect(card('owner', { providers: adapter(true), connections: [mine()] })).toContain(title);
    expect(card('admin', { providers: adapter(true), connections: [mine()] })).toContain(title);
    // The deployment cannot give an address (no public URL, no broker, an adapter that takes no push): no card, so no button that the command would refuse.
    expect(card('owner', { providers: adapter(false), connections: [mine()] })).not.toContain(title);
    // A member who cannot manage, a connection that is no longer live and an adapter the deployment does not offer.
    expect(card('member', { providers: adapter(true), connections: [mine()] })).not.toContain(title);
    expect(card('owner', { providers: adapter(true), connections: [mine({ status: 'revoked' })] })).not.toContain(title);
    expect(card('owner', { providers: { adapters: [], platforms: adapter(true).platforms }, connections: [mine()] })).not.toContain(title);
  });

  it('tells a Lazada seller who has not authorized the app apart from one whose key was refused, and shows the App Key as text and the App Secret hidden', () => {
    const lazada: MarketplaceProviders = { adapters: [{ id: 'lazada', offline: false, push: false, connectFields: ['appKey', 'appSecret'], platforms: ['lazada'] }], platforms: [{ platform: 'lazada', adapter: true, adapters: ['lazada'] }] };
    const mine = (over: Partial<MarketplaceConnection>) => connection({ provider: 'marketplace_lazada', platform: 'lazada', displayName: 'lazada (lazada)', ...over });
    const notYet = card('owner', { providers: lazada, connections: [mine({ lastTestState: 'api_not_enabled', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials' })] });
    expect(notYet).toContain(esc(en.marketplaceConnections.testStatesLazada.api_not_enabled));
    expect(notYet).toContain(esc(en.marketplaceConnections.pollStatesLazada.not_authorized));
    expect(notYet).not.toContain(esc(en.marketplaceConnections.pollStates.credentials));
    const refused = card('owner', { providers: lazada, connections: [mine({ lastTestState: 'wrong_credentials', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials' })] });
    expect(refused).toContain(esc(en.marketplaceConnections.testStatesLazada.wrong_credentials));
    expect(refused).toContain(esc(en.marketplaceConnections.pollStates.credentials));
    expect(refused).not.toContain(esc(en.marketplaceConnections.pollStatesLazada.not_authorized));
    // The sandbox keeps the generic words, and a Lazada state with no words of its own does too.
    expect(testStateKey('sandbox', 'api_not_enabled')).toBe('testStates.api_not_enabled');
    expect(testStateKey('lazada', 'unreachable')).toBe('testStates.unreachable');
    expect(pollStateKey(mine({ lastTestState: null }), 'credentials')).toBe('pollStates.credentials');
    expect(pollStateKey(connection({ lastTestState: 'api_not_enabled' }), 'credentials')).toBe('pollStates.credentials');
    expect(pollStateKey(mine({ lastTestState: 'api_not_enabled' }), 'ok')).toBe('pollStates.ok');
    // The form: the App Key is an identifier shown as typed, the App Secret is hidden, both in words.
    const form = card('owner', { providers: lazada, connections: [] });
    expect(controlByLabel(form, 'App Key')).toContain('type="text"');
    expect(controlByLabel(form, 'App Secret')).toContain('type="password"');
    // Vietnamese words exist for both.
    const viForm = card('owner', { providers: lazada, connections: [], locale: 'vi' });
    expect(controlByLabel(viForm, 'Mã bí mật ứng dụng (App Secret)')).toContain('type="password"');
  });

  it('offers Authorize on a live Lazada connection to an owner or admin, says where the authorization stands and until when, and offers it to no one else (#4238)', () => {
    const lazada: MarketplaceProviders = { adapters: [{ id: 'lazada', offline: false, push: false, connectFields: ['appKey', 'appSecret'], platforms: ['lazada'] }], platforms: [{ platform: 'lazada', adapter: true, adapters: ['lazada'] }] };
    const mine = (over: Partial<MarketplaceConnection>) => connection({ provider: 'marketplace_lazada', platform: 'lazada', displayName: 'lazada (lazada)', ...over });
    const fresh = card('owner', { providers: lazada, connections: [mine({})] });
    expect(fresh).toContain(`>${en.marketplaceConnections.authorize}<`);
    expect(fresh).not.toContain(`>${en.marketplaceConnections.authorizeAgain}<`);
    const done = card('admin', { providers: lazada, connections: [mine({ authorizeState: 'authorized', reauthorizeBy: '2027-05-20T08:00:00.000Z' })] });
    expect(done).toContain(`>${en.marketplaceConnections.authorizeAgain}<`);
    expect(done).toContain(en.marketplaceConnections.authorizeStates.authorized);
    expect(done).toContain('authorize again before');
    for (const state of ['pending', 'refused', 'failed'] as const) {
      expect(card('owner', { providers: lazada, connections: [mine({ authorizeState: state })] })).toContain(esc(en.marketplaceConnections.authorizeStates[state]));
    }
    // A seller who was not the seller of the connection (#4285) reads it in words, with the button to authorize again, in both languages.
    expect(card('owner', { providers: lazada, connections: [mine({ authorizeState: 'shop_changed' })] })).toContain(esc(en.marketplaceConnections.authorizeStates.shopChanged));
    expect(card('owner', { providers: lazada, connections: [mine({ authorizeState: 'shop_changed' })], locale: 'vi' })).toContain('không phải là người bán của kết nối này');
    // Members and viewers read it; no button. A dead connection and the sandbox have none.
    for (const role of ['member', 'viewer'] as const) expect(card(role, { providers: lazada, connections: [mine({ authorizeState: 'pending' })] })).not.toContain(`>${en.marketplaceConnections.authorize}<`);
    expect(card('owner', { providers: lazada, connections: [mine({ status: 'expired' })] })).not.toContain(`>${en.marketplaceConnections.authorize}<`);
    expect(card('owner')).not.toContain(`>${en.marketplaceConnections.authorize}<`);
    expect(canAuthorize(mine({}), lazada.adapters)).toBe(true);
    expect(canAuthorize(mine({}), [])).toBe(false);
    expect(canAuthorize(connection(), offered.adapters)).toBe(false);
    // Vietnamese words exist.
    expect(card('owner', { providers: lazada, connections: [mine({ authorizeState: 'refused' })], locale: 'vi' })).toContain('Cấp quyền lại');
  });

  it('words TikTok Shop on its own: not authorized yet, refused, the shop failure, and the Service ID as plain text (#4269)', () => {
    const tiktok: MarketplaceProviders = { adapters: [{ id: 'tiktok_shop', offline: false, push: false, connectFields: ['appKey', 'appSecret', 'serviceId'], platforms: ['tiktok_shop'] }], platforms: [{ platform: 'tiktok_shop', adapter: true, adapters: ['tiktok_shop'] }] };
    const mine = (over: Partial<MarketplaceConnection>) => connection({ provider: 'marketplace_tiktok_shop', platform: 'tiktok_shop', displayName: 'tiktok_shop (tiktok_shop)', ...over });
    const notYet = card('owner', { providers: tiktok, connections: [mine({ lastTestState: 'api_not_enabled', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials' })] });
    expect(notYet).toContain(esc(en.marketplaceConnections.testStatesTiktok.api_not_enabled));
    expect(notYet).toContain(esc(en.marketplaceConnections.pollStatesTiktok.not_authorized));
    expect(notYet).toContain(`>${en.marketplaceConnections.authorize}<`);
    const refused = card('owner', { providers: tiktok, connections: [mine({ lastTestState: 'wrong_credentials', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials' })] });
    expect(refused).toContain(esc(en.marketplaceConnections.testStatesTiktok.wrong_credentials));
    expect(refused).toContain(esc(en.marketplaceConnections.pollStates.credentials));
    expect(refused).not.toContain(esc(en.marketplaceConnections.pollStatesTiktok.not_authorized));
    // A failed authorization names the shops (the app must be bound to one); Lazada's failure does not.
    const failed = card('owner', { providers: tiktok, connections: [mine({ authorizeState: 'failed' })] });
    expect(failed).toContain(esc(en.marketplaceConnections.authorizeStatesTiktok.failed));
    expect(authorizeStateKey('lazada', 'failed')).toBe('authorizeStatesLazada.failed');
    expect(authorizeStateKey('tiktok_shop', 'failed')).toBe('authorizeStatesTiktok.failed');
    expect(authorizeStateKey('tiktok_shop', 'refused')).toBe('authorizeStates.refused');
    expect(testStateKey('tiktok_shop', 'unreachable')).toBe('testStates.unreachable');
    expect(canAuthorize(mine({}), tiktok.adapters)).toBe(true);
    const form = card('owner', { providers: tiktok, connections: [], locale: 'vi' });
    expect(controlByLabel(form, 'Mã dịch vụ của ứng dụng (Service ID)')).toContain('type="text"');
    expect(controlByLabel(form, 'Mã bí mật ứng dụng (App Secret)')).toContain('type="password"');
  });

  it('words Shopee on its own: not authorized yet, refused, the shop failure, the Partner ID as plain text and the Partner Key as a secret, and Authorize opens the retype step (#5471)', () => {
    const shopee: MarketplaceProviders = { adapters: [{ id: 'shopee', offline: false, push: true, connectFields: ['partnerId', 'partnerKey', 'shopId'], platforms: ['shopee'] }], platforms: [{ platform: 'shopee', adapter: true, adapters: ['shopee'] }] };
    const mine = (over: Partial<MarketplaceConnection>) => connection({ provider: 'marketplace_shopee', platform: 'shopee', displayName: 'shopee (shopee)', ...over });
    const notYet = card('owner', { providers: shopee, connections: [mine({ lastTestState: 'api_not_enabled', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials' })] });
    expect(notYet).toContain(esc(en.marketplaceConnections.testStatesShopee.api_not_enabled));
    expect(notYet).toContain(esc(en.marketplaceConnections.pollStatesShopee.not_authorized));
    // The Authorize button is there, and the key field only after it is pressed (nothing is asked at rest).
    expect(notYet).toContain(`>${en.marketplaceConnections.authorize}<`);
    expect(notYet).not.toContain('data-testid="shopee-authorize"');
    const refused = card('owner', { providers: shopee, connections: [mine({ lastTestState: 'wrong_credentials', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials' })] });
    expect(refused).toContain(esc(en.marketplaceConnections.testStatesShopee.wrong_credentials));
    expect(refused).not.toContain(esc(en.marketplaceConnections.pollStatesShopee.not_authorized));
    const failed = card('owner', { providers: shopee, connections: [mine({ authorizeState: 'failed' })] });
    expect(failed).toContain(esc(en.marketplaceConnections.authorizeStatesShopee.failed));
    expect(authorizeStateKey('shopee', 'failed')).toBe('authorizeStatesShopee.failed');
    expect(authorizeStateKey('shopee', 'refused')).toBe('authorizeStates.refused');
    expect(testStateKey('shopee', 'api_not_enabled')).toBe('testStatesShopee.api_not_enabled');
    expect(testStateKey('shopee', 'unreachable')).toBe('testStates.unreachable');
    expect(canAuthorize(mine({}), shopee.adapters)).toBe(true);
    expect(fieldIsSecret('partnerId')).toBe(false);
    expect(fieldIsSecret('partnerKey')).toBe(true);
    const form = card('owner', { providers: shopee, connections: [], locale: 'vi' });
    expect(controlByLabel(form, catalog('vi').marketplaceConnections.fieldLabels.partnerId)).toContain('type="text"');
    expect(controlByLabel(form, catalog('vi').marketplaceConnections.fieldLabels.partnerKey)).toContain('type="password"');
  });

  it('on Ludy\'s own partner app (#5491): the form asks for no key and says there is nothing to type, and a partner connection says how its orders arrive (an own-app connection and an own-app adapter show none of it)', () => {
    const partnerOf = (push: boolean): MarketplaceProviders => ({ adapters: [{ id: 'lazada', offline: false, push, connectFields: [], partnerApp: true, platforms: ['lazada'] }], platforms: [{ platform: 'lazada', adapter: true, adapters: ['lazada'] }] });
    const ownApp: MarketplaceProviders = { adapters: [{ id: 'lazada', offline: false, push: false, connectFields: ['appKey', 'appSecret'], platforms: ['lazada'] }], platforms: [{ platform: 'lazada', adapter: true, adapters: ['lazada'] }] };
    const mine = (over: Partial<MarketplaceConnection> = {}) => connection({ provider: 'marketplace_lazada', platform: 'lazada', displayName: 'lazada (lazada)', partnerApp: true, ...over });
    const pollNote = esc(en.marketplaceConnections.partnerPollNote);
    const pushNote = esc(catalog('en').marketplaceConnections.partnerPushNote);
    const pushTitle = esc(en.marketplaceConnections.pushHook.title);
    const form = card('owner', { providers: partnerOf(false), connections: [] });
    // No key field at all, and the words that say so.
    expect(form).not.toContain('type="password"');
    expect(form).toContain(esc(catalog('en').marketplaceConnections.partnerAppNote));
    expect(form).not.toContain(esc(en.marketplaceConnections.fieldsNote));
    // Where the deployment cannot receive pushes (no public URL or broker): the orders are read every 15 minutes, said in plain words, and no address is drawn.
    const polled = card('owner', { providers: partnerOf(false), connections: [mine({ lastTestState: 'api_not_enabled', lastTestedAt: at })] });
    expect(polled).toContain(pollNote);
    expect(polled).not.toContain(pushNote);
    expect(polled).not.toContain(pushTitle);
    expect(polled).toContain(`>${en.marketplaceConnections.authorize}<`);
    // Where it can (slice 4): Ludy receives the notifications for the seller, with nothing to paste; an owner sees the last one, a viewer only the line.
    const pushed = card('owner', { providers: partnerOf(true), connections: [mine()] });
    expect(pushed).toContain(pushNote);
    expect(pushed).toContain(esc(en.marketplaceConnections.partnerPushNoNotice));
    expect(pushed).not.toContain(pushTitle);
    expect(pushed).not.toContain(pollNote);
    const viewer = card('viewer', { providers: partnerOf(true), connections: [mine()] });
    expect(viewer).toContain(pushNote);
    expect(viewer).not.toContain(esc(en.marketplaceConnections.partnerPushNoNotice));
    // An own-app connection made before the deployment got its app keeps its own address card (and none of the partner lines); a connection that is not live shows neither.
    const older = card('owner', { providers: partnerOf(true), connections: [mine({ partnerApp: false })] });
    expect(older).toContain(pushTitle);
    expect(older).not.toContain(pushNote);
    expect(older).not.toContain(pollNote);
    expect(card('owner', { providers: partnerOf(true), connections: [mine({ status: 'revoked' })] })).not.toContain(pushNote);
    // A deployment where the seller brings their own app shows none of it, and still asks for the fields.
    const own = card('owner', { providers: ownApp, connections: [mine({ partnerApp: false })] });
    expect(own).not.toContain(pollNote);
    expect(own).not.toContain(esc(catalog('en').marketplaceConnections.partnerAppNote));
    expect(own).toContain('type="password"');
    // Vietnamese words exist, in plain words.
    expect(card('owner', { providers: partnerOf(false), connections: [mine()], locale: 'vi' })).toContain('Đơn hàng được lấy mỗi 15 phút một lần.');
    expect(card('owner', { providers: partnerOf(true), connections: [mine()], locale: 'vi' })).toContain('tự nhận thông báo của sàn cho bạn');
  });

  it('on Ludy\'s own Shopee partner app (#5491, slice 3): the form asks for no key and no shop id, the 15-minute line is shown, and the own-app Shopee form keeps its fields', () => {
    const partner: MarketplaceProviders = { adapters: [{ id: 'shopee', offline: false, push: false, connectFields: [], partnerApp: true, platforms: ['shopee'] }], platforms: [{ platform: 'shopee', adapter: true, adapters: ['shopee'] }] };
    const ownApp: MarketplaceProviders = { adapters: [{ id: 'shopee', offline: false, push: true, connectFields: ['partnerId', 'partnerKey', 'shopId'], platforms: ['shopee'] }], platforms: [{ platform: 'shopee', adapter: true, adapters: ['shopee'] }] };
    const mine = (over: Partial<MarketplaceConnection> = {}) => connection({ provider: 'marketplace_shopee', platform: 'shopee', displayName: 'shopee (shopee)', ...over });
    const form = card('owner', { providers: partner, connections: [] });
    expect(form).not.toContain('type="password"');
    expect(form).toContain(esc(catalog('en').marketplaceConnections.partnerAppNote));
    const listed = card('owner', { providers: partner, connections: [mine({ lastTestState: 'api_not_enabled', lastTestedAt: at, partnerApp: true })] });
    expect(listed).toContain(esc(en.marketplaceConnections.partnerPollNote));
    expect(listed).toContain(`>${en.marketplaceConnections.authorize}<`);
    expect(card('owner', { providers: ownApp, connections: [mine()] })).not.toContain(esc(en.marketplaceConnections.partnerPollNote));
    expect(card('owner', { providers: ownApp, connections: [] })).toContain('type="password"');
  });

  it('draws Shopee\'s key retype step by CONNECTION (#5491 follow-up): only a Shopee connection that is not on Ludy\'s partner app signs in the browser, whatever the deployment offers', () => {
    const shopee = (over: Partial<MarketplaceConnection> = {}) => connection({ provider: 'marketplace_shopee', platform: 'shopee', ...over });
    expect(signsShopeeInBrowser(shopee())).toBe(true);
    expect(signsShopeeInBrowser(shopee({ partnerApp: false }))).toBe(true);
    expect(signsShopeeInBrowser(shopee({ partnerApp: true }))).toBe(false);
    // Another platform never does, partner app or not.
    expect(signsShopeeInBrowser(connection({ provider: 'marketplace_lazada', platform: 'lazada' }))).toBe(false);
    expect(signsShopeeInBrowser(connection({ provider: 'marketplace_tiktok_shop', platform: 'tiktok_shop', partnerApp: true }))).toBe(false);
    // The step follows the flow flag alone (the API sets it from the public id, as the consent address is picked), never the wording flag: a changed partner connection has no flow flag, so it keeps the retype step.
    expect(signsShopeeInBrowser(shopee({ partnerAppChanged: true }))).toBe(true);
  });

  it('words a refusal of a connection on Ludy\'s own app whose app changed as "Ludy\'s app changed, connect again", and keeps the wrong-key words for a connection with the seller\'s own app (#5500)', () => {
    // The word keys: only a refusal of a partner connection whose app changed, nothing else.
    expect(testStateKey('lazada', 'wrong_credentials', 'changed')).toBe('partnerAppChanged.test');
    expect(testStateKey('lazada', 'wrong_credentials', 'own')).toBe('testStatesLazada.wrong_credentials');
    expect(testStateKey('lazada', 'wrong_credentials')).toBe('testStatesLazada.wrong_credentials');
    expect(testStateKey('lazada', 'unreachable', 'changed')).toBe('testStates.unreachable');
    // A changed connection cannot be authorized (#5565), so even "not authorized yet" (which says press Authorize) reads "Ludy's app changed" (#5577).
    expect(testStateKey('shopee', 'api_not_enabled', 'changed')).toBe('partnerAppChanged.test');
    const lz = (over: Partial<MarketplaceConnection>) => ({ provider: 'marketplace_lazada', lastTestState: null, ...over });
    expect(pollStateKey(lz({ partnerAppChanged: true }), 'credentials')).toBe('partnerAppChanged.poll');
    expect(pollStateKey(lz({}), 'credentials')).toBe('pollStates.credentials');
    expect(pollStateKey(lz({ partnerAppChanged: true }), 'unreachable')).toBe('pollStates.unreachable');
    expect(incomePollStateKey('credentials', 'changed')).toBe('partnerAppChanged.poll');
    expect(incomePollStateKey('credentials')).toBe('pollStates.credentials');
    // On the card, in both languages and both modes.
    const providers: MarketplaceProviders = { adapters: [{ id: 'lazada', offline: false, push: false, connectFields: [], partnerApp: true, platforms: ['lazada'] }], platforms: [{ platform: 'lazada', adapter: true, adapters: ['lazada'] }] };
    const refused = (over: Partial<MarketplaceConnection>) => connection({ provider: 'marketplace_lazada', platform: 'lazada', displayName: 'lazada (lazada)', lastTestState: 'wrong_credentials', lastTestedAt: at, lastPolledAt: at, lastPollState: 'credentials', ...over });
    const partner = card('owner', { providers, connections: [refused({ partnerAppChanged: true })] });
    expect(partner).toContain(esc(en.marketplaceConnections.partnerAppChanged.test));
    expect(partner).toContain(esc(en.marketplaceConnections.partnerAppChanged.poll));
    expect(partner).not.toContain(esc(en.marketplaceConnections.testStatesLazada.wrong_credentials));
    expect(partner).not.toContain(esc(en.marketplaceConnections.pollStates.credentials));
    const own = card('owner', { providers, connections: [refused({})] });
    expect(own).toContain(esc(en.marketplaceConnections.testStatesLazada.wrong_credentials));
    expect(own).toContain(esc(en.marketplaceConnections.pollStates.credentials));
    expect(own).not.toContain(esc(en.marketplaceConnections.partnerAppChanged.test));
    // A partner connection whose app is current reads its own partner words (#5577), never the "app changed" ones and never the wrong-key ones.
    const current = card('owner', { providers, connections: [refused({ partnerApp: true })] });
    expect(current).not.toContain(esc(en.marketplaceConnections.partnerAppChanged.test));
    expect(current).toContain(esc(en.marketplaceConnections.partnerWords.testRefused.authorize));
    expect(current).not.toContain(esc(en.marketplaceConnections.testStatesLazada.wrong_credentials));
    // Vietnamese, in plain words.
    const vi = card('owner', { providers, connections: [refused({ partnerAppChanged: true })], locale: 'vi' });
    expect(vi).toContain('Ứng dụng của Ludy cho sàn này đã thay đổi nên kết nối này không còn dùng được. Hãy ngắt kết nối rồi kết nối lại.');
    expect(vi).toContain('Hãy ngắt kết nối này rồi kết nối lại.');
  });

  it('offers no Authorize and no Shopee key retype step on a partner connection whose Ludy app changed (#5565), and everything else as before', () => {
    const adapters = [
      { id: 'lazada', offline: false, push: false, connectFields: [], partnerApp: true, platforms: ['lazada'] },
      { id: 'tiktok_shop', offline: false, push: false, connectFields: [], partnerApp: true, platforms: ['tiktok_shop'] },
      { id: 'shopee', offline: false, push: false, connectFields: [], partnerApp: true, platforms: ['shopee'] },
    ] as MarketplaceProviders['adapters'];
    const providers: MarketplaceProviders = { adapters, platforms: [{ platform: 'lazada', adapter: true, adapters: ['lazada'] }, { platform: 'tiktok_shop', adapter: true, adapters: ['tiktok_shop'] }, { platform: 'shopee', adapter: true, adapters: ['shopee'] }] };
    const on = (platform: 'lazada' | 'tiktok_shop' | 'shopee', over: Partial<MarketplaceConnection> = {}) => connection({ provider: `marketplace_${platform}`, platform, displayName: `${platform} (${platform})`, ...over });
    for (const platform of ['lazada', 'tiktok_shop', 'shopee'] as const) {
      // The helper: a changed connection is not offered it; a current one (the flow flag), an own-app one and one with nothing set are, exactly as before.
      expect(canAuthorize(on(platform, { partnerAppChanged: true }), adapters)).toBe(false);
      expect(canAuthorize(on(platform, { partnerAppChanged: true, authorizeState: 'authorized' }), adapters)).toBe(false);
      expect(canAuthorize(on(platform, { partnerApp: true }), adapters)).toBe(true);
      expect(canAuthorize(on(platform), adapters)).toBe(true);
      // The card, in both states (never authorized, authorized): no button (so no Shopee key step behind it), and the words that tell the seller to connect again are still there.
      for (const authorizeState of [null, 'authorized'] as const) {
        const changed = card('owner', { providers, connections: [on(platform, { partnerAppChanged: true, authorizeState, lastTestState: 'wrong_credentials', lastTestedAt: at })] });
        expect(changed).not.toContain(`>${en.marketplaceConnections.authorize}<`);
        expect(changed).not.toContain(`>${en.marketplaceConnections.authorizeAgain}<`);
        expect(changed).toContain(esc(en.marketplaceConnections.partnerAppChanged.test));
        // A connection that is not changed keeps its button.
        const normal = card('owner', { providers, connections: [on(platform, { partnerApp: true, authorizeState })] });
        expect(normal).toContain(`>${en.marketplaceConnections[authorizeState === 'authorized' ? 'authorizeAgain' : 'authorize']}<`);
      }
    }
    // The words in Vietnamese too (the card test above is English).
    const vi = card('owner', { providers, connections: [on('shopee', { partnerAppChanged: true, lastTestState: 'wrong_credentials', lastTestedAt: at })], locale: 'vi' });
    expect(vi).not.toContain(`>${catalog('vi').marketplaceConnections.authorize}<`);
    expect(vi).toContain('Hãy ngắt kết nối rồi kết nối lại.');
  });

  it('words the re-authorize notice of a changed partner connection as "disconnect and connect again", not as "re-enter your App Key" (#5565)', () => {
    const adapters = [{ id: 'shopee', offline: false, push: false, connectFields: [], partnerApp: true, platforms: ['shopee' as const] }];
    const providers: MarketplaceProviders = { adapters, platforms: [{ platform: 'shopee', adapter: true, adapters: ['shopee'] }] };
    const changed = (days: number) => connection({ provider: 'marketplace_shopee', platform: 'shopee', authorizeState: 'authorized', reauthorizeBy: new Date(Date.now() + days * 86_400_000).toISOString(), partnerAppChanged: true });
    // The key: the new words only for a changed connection; every other combination is as before.
    expect(reauthorizeNoticeKey('soon', false, 'changed')).toBe('reauthorizePartnerChanged');
    expect(reauthorizeNoticeKey('ended', false, 'changed')).toBe('reauthorizePartnerChanged');
    expect(reauthorizeNoticeKey('soon', false)).toBe('reauthorizeReconnect');
    expect(reauthorizeNoticeKey('soon', true, 'own')).toBe('reauthorizeSoon');
    expect(reauthorizeNoticeKey('ended', true, 'own')).toBe('reauthorizeEnded');
    // On the card, about to end and already ended, in both languages.
    for (const days of [5, -2]) {
      const en_ = card('owner', { providers, connections: [changed(days)] });
      expect(en_).toContain('data-testid="reauthorize-notice"');
      expect(en_).toContain(esc("Ludy's app for this marketplace has changed, so this connection cannot be authorized again. Disconnect it and connect again."));
      expect(en_).not.toContain(esc('Re-enter your App Key and Secret'));
      expect(en_).not.toContain(`>${en.marketplaceConnections.authorizeAgain}<`);
    }
    const vi = card('owner', { providers, connections: [changed(5)], locale: 'vi' });
    expect(vi).toContain('ứng dụng của Ludy cho sàn này đã thay đổi nên không cấp quyền lại được cho kết nối này. Hãy ngắt kết nối rồi kết nối lại.');
    expect(vi).not.toContain('Hãy nhập lại App Key và Secret');
  });

  it('is in Vietnamese with the same keys', () => {
    const html = card('owner', { locale: 'vi', connections: [connection({ lastTestState: 'works', lastTestedAt: at })] });
    expect(html).toContain('Kết nối dùng được');
    expect(html).toContain('Lấy đơn ngay');
    expect(html).toContain('Kiểm tra kết nối');
  });

  it('renders the auto-confirm toggle for owners and admins on active connections with >=44px target and explains the first-confirm gate (#2802)', () => {
    const viCatalog = catalog('vi').marketplaceConnections;
    const unconfirmed = card('owner', { connections: [connection({ autoConfirm: false, platformConfirmed: false })] });
    expect(unconfirmed).toContain('data-testid="marketplace-auto-confirm-toggle"');
    expect(unconfirmed).toContain(esc(en.marketplaceConnections.autoConfirmLabel));
    expect(unconfirmed).toContain(esc(en.marketplaceConnections.autoConfirmNeedsManualNote));
    expect(unconfirmed).not.toContain(esc(en.marketplaceConnections.autoConfirmReadyNote));
    const labelMatch = new RegExp(`<label\\b([^>]*)>([\\s\\S]*?${rx(esc(en.marketplaceConnections.autoConfirmLabel))}[\\s\\S]*?)<\\/label>`).exec(unconfirmed);
    const toggleLabel = labelMatch?.[1] ?? '';
    const toggleFor = /\bfor="([^"]+)"/.exec(toggleLabel)?.[1] ?? '';
    expect(toggleFor).not.toBe('');
    expect(unconfirmed).toMatch(new RegExp(`<input\\b[^>]*\\bid="${rx(toggleFor)}"[^>]*type="checkbox"|<input\\b[^>]*type="checkbox"[^>]*\\bid="${rx(toggleFor)}"`));
    expect(toggleLabel).toContain('min-h-11');
    expect(toggleLabel).toContain('data-slot="label"');
    expect(toggleLabel).toContain('font-normal');
    expect(labelMatch?.[2] ?? '').not.toContain('marketplace-auto-confirm-toggle');

    const readyVi = card('admin', { locale: 'vi', connections: [connection({ autoConfirm: true, platformConfirmed: true })] });
    expect(readyVi).toContain(esc(viCatalog.autoConfirmLabel));
    expect(readyVi).toContain(esc(viCatalog.autoConfirmReadyNote));
    expect(readyVi).not.toContain(esc(viCatalog.autoConfirmNeedsManualNote));

    // Members and viewers never see the toggle; they only see a read-only note when enabled, and nothing when off.
    for (const role of ['member', 'viewer'] as const) {
      expect(card(role, { connections: [connection({ autoConfirm: false })] })).not.toContain('marketplace-auto-confirm-toggle');
      expect(card(role, { connections: [connection({ autoConfirm: false })] })).not.toContain(esc(en.marketplaceConnections.autoConfirmReadOnlyOn));
      expect(card(role, { connections: [connection({ autoConfirm: true })] })).not.toContain('marketplace-auto-confirm-toggle');
      expect(card(role, { connections: [connection({ autoConfirm: true })] })).toContain(esc(en.marketplaceConnections.autoConfirmReadOnlyOn));
    }

    // Inactive connections never show the toggle.
    expect(card('owner', { connections: [connection({ status: 'expired', autoConfirm: true })] })).not.toContain('marketplace-auto-confirm-toggle');
  });
});

describe('the helpers of the card', () => {
  it('shows the card when an adapter is on or a connection exists', () => {
    expect(marketplaceCardShown(undefined, undefined)).toBe(false);
    expect(marketplaceCardShown([], [])).toBe(false);
    expect(marketplaceCardShown([{}], [])).toBe(true);
    expect(marketplaceCardShown([], [{}])).toBe(true);
  });
  it('reads the adapter of a connection and offers a pull only for a live connection of an offline adapter', () => {
    expect(adapterIdOf(connection())).toBe('sandbox');
    expect(canPollNow(connection(), offered.adapters)).toBe(true);
    expect(canPollNow(connection({ status: 'expired' }), offered.adapters)).toBe(false);
    expect(canPollNow(connection(), [])).toBe(false);
  });
  it('lists as connectable only the platforms an adapter serves', () => {
    expect(connectablePlatforms(partial.platforms).map((p) => p.platform)).toEqual(['shopee']);
  });
  it('hides what is typed unless the field is a plain identifier', () => {
    for (const name of ['user', 'username', 'appId', 'appKey', 'serviceId', 'shopId']) expect(fieldIsSecret(name)).toBe(false);
    for (const name of ['password', 'secret', 'appSecret', 'partnerKey', 'token']) expect(fieldIsSecret(name)).toBe(true);
  });
});

// The messages of the card exist in both languages with the same shape (the catalog test covers the rest).
describe('the card\'s messages', () => {
  it('have the same keys in English and Vietnamese', async () => {
    const { vi: vietnamese } = await import('../src/i18n/messages/vi.ts');
    const shape = (value: unknown): unknown => (value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)])) : typeof value);
    expect(shape(vietnamese.marketplaceConnections)).toEqual(shape(en.marketplaceConnections));
  });
});

describe('the re-authorize notice (#4240 S3b)', () => {
  const NOW = new Date('2026-11-21T08:00:00.000Z');
  const inDays = (days: number) => new Date(NOW.getTime() + days * 86_400_000).toISOString();
  const authorized = (reauthorizeBy: string | null, over: Partial<MarketplaceConnection> = {}) => connection({ provider: 'marketplace_lazada', platform: 'lazada', authorizeState: 'authorized', reauthorizeBy, ...over });

  it('says nothing until 14 days before the date, `soon` from then, and `ended` once it has passed', () => {
    expect(REAUTHORIZE_NOTICE_DAYS).toBe(14);
    expect(reauthorizeNotice(authorized(inDays(60)), NOW)).toBeNull();
    expect(reauthorizeNotice(authorized(inDays(14.01)), NOW)).toBeNull();
    expect(reauthorizeNotice(authorized(inDays(14)), NOW)).toBe('soon');
    expect(reauthorizeNotice(authorized(inDays(1)), NOW)).toBe('soon');
    expect(reauthorizeNotice(authorized(inDays(0)), NOW)).toBe('ended');
    expect(reauthorizeNotice(authorized(inDays(-3)), NOW)).toBe('ended');
  });

  it('has no notice without a date, for a connection that was not authorized, a disconnected one, or a date that is no date', () => {
    expect(reauthorizeNotice(authorized(null), NOW)).toBeNull();
    expect(reauthorizeNotice(authorized(inDays(3), { authorizeState: null }), NOW)).toBeNull();
    for (const state of ['pending', 'refused', 'failed'] as const) expect(reauthorizeNotice(authorized(inDays(3), { authorizeState: state }), NOW)).toBeNull();
    expect(reauthorizeNotice(authorized(inDays(3), { status: 'revoked' }), NOW)).toBeNull();
    expect(reauthorizeNotice(authorized('not a date'), NOW)).toBeNull();
    // An expired connection (the sweep refused its token) still tells the seller to authorize again once the date has passed.
    expect(reauthorizeNotice(authorized(inDays(-1), { status: 'expired' }), NOW)).toBe('ended');
  });

  it('tells a connection that cannot be authorized again (it has stopped) to disconnect and connect again, not to press a button the card does not show', () => {
    expect(reauthorizeNoticeKey('soon', true)).toBe('reauthorizeSoon');
    expect(reauthorizeNoticeKey('ended', true)).toBe('reauthorizeEnded');
    expect(reauthorizeNoticeKey('soon', false)).toBe('reauthorizeReconnect');
    expect(reauthorizeNoticeKey('ended', false)).toBe('reauthorizeReconnect');
    const lazada = { providers: { adapters: [{ id: 'lazada', offline: false, push: false, connectFields: ['appKey', 'appSecret'], platforms: ['lazada' as const] }], platforms: [{ platform: 'lazada' as const, adapter: true, adapters: ['lazada'] }] } };
    // The sweep marked it expired (the platform refused the refresh token): no Authorize button, so the notice says to connect again.
    const expired = card('owner', { ...lazada, connections: [authorized(new Date(Date.now() - 2 * 86_400_000).toISOString(), { status: 'expired' })] });
    expect(expired).toContain(esc('cannot be authorized again'));
    expect(expired).not.toContain(`>${en.marketplaceConnections.authorizeAgain}<`);
    expect(expired).not.toContain(esc('press Authorize again'));
    const vi = card('owner', { ...lazada, locale: 'vi', connections: [authorized(new Date(Date.now() - 2 * 86_400_000).toISOString(), { status: 'expired' })] });
    // Connecting again with the same App Key and Secret keeps the connection, its orders and its poll position: the words must not send the seller to disconnect (that deletes them).
    expect(vi).toContain('Hãy nhập lại App Key và Secret, rồi cấp quyền lại');
    expect(vi).toContain('không cần ngắt kết nối');
    expect(vi).not.toContain('ngắt kết nối rồi kết nối lại');
    expect(expired).toContain(esc('Re-enter your App Key and Secret, then authorize again'));
    expect(expired).toContain(esc('no need to disconnect'));
    expect(expired).not.toContain(esc('disconnect it and connect again'));
  });

  it('sends `deleteStaged` only when the member ticked it and orders are waiting', () => {
    expect(disconnectInput({ id: 'k1', ordersWaiting: 3 }, true)).toEqual({ id: 'k1', deleteStaged: true });
    expect(disconnectInput({ id: 'k1', ordersWaiting: 3 }, false)).toEqual({ id: 'k1' });
    expect(disconnectInput({ id: 'k1', ordersWaiting: 0 }, true)).toEqual({ id: 'k1' });
  });

  it('shows the notice on the card in both languages, and only when there is one', () => {
    const lazada = { providers: { adapters: [{ id: 'lazada', offline: false, push: false, connectFields: ['appKey', 'appSecret'], platforms: ['lazada' as const] }], platforms: [{ platform: 'lazada' as const, adapter: true, adapters: ['lazada'] }] } };
    const soon = card('owner', { ...lazada, connections: [authorized(new Date(Date.now() + 5 * 86_400_000).toISOString())] });
    expect(soon).toContain('data-testid="reauthorize-notice"');
    expect(soon).toContain(esc('The authorization given to the marketplace ends on'));
    const ended = card('owner', { ...lazada, connections: [authorized(new Date(Date.now() - 2 * 86_400_000).toISOString())] });
    expect(ended).toContain(esc('The authorization given to the marketplace ended on'));
    const vi = card('owner', { ...lazada, locale: 'vi', connections: [authorized(new Date(Date.now() + 5 * 86_400_000).toISOString())] });
    expect(vi).toContain('Quyền cấp cho sàn sẽ hết hạn ngày');
    const far = card('owner', { ...lazada, connections: [authorized(new Date(Date.now() + 90 * 86_400_000).toISOString())] });
    expect(far).not.toContain('reauthorize-notice');
    // A member reads the notice too (the date is not a secret), but is not offered the button.
    const member = card('member', { ...lazada, connections: [authorized(new Date(Date.now() + 5 * 86_400_000).toISOString())] });
    expect(member).toContain('data-testid="reauthorize-notice"');
    expect(member).not.toContain(`>${en.marketplaceConnections.authorizeAgain}<`);
  });
});

// D1 and D2 of the gap analysis on #5491 (#5577): a connection on Ludy's own app has no key, secret or partner key to check or type, so its lines say to authorize again (or to connect again when it cannot be authorized),
// and a renewal that keeps failing is said before orders stop. For each of the three adapters, partner and own-app, in English and Vietnamese.
describe('the partner wording of the marketplace card (#5577)', () => {
  beforeEach(() => client.current.clear());
  const ADAPTERS = [
    { adapter: 'lazada', platform: 'lazada', testGroup: 'testStatesLazada', pollGroup: 'pollStatesLazada' },
    { adapter: 'tiktok_shop', platform: 'tiktok_shop', testGroup: 'testStatesTiktok', pollGroup: 'pollStatesTiktok' },
    { adapter: 'shopee', platform: 'shopee', testGroup: 'testStatesShopee', pollGroup: 'pollStatesShopee' },
  ] as const;
  const providers: MarketplaceProviders = {
    adapters: ADAPTERS.map((a) => ({ id: a.adapter, offline: false, push: false, connectFields: [], partnerApp: true, platforms: [a.platform] })),
    platforms: ADAPTERS.map((a) => ({ platform: a.platform, adapter: true, adapters: [a.adapter] })),
  };
  const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
  const on = (platform: 'lazada' | 'tiktok_shop' | 'shopee', over: Partial<MarketplaceConnection> = {}) =>
    connection({ provider: `marketplace_${platform}`, platform, displayName: `${platform} (${platform})`, lastTestedAt: at, lastPolledAt: at, ...over });
  const mc = (locale: 'en' | 'vi') => catalog(locale).marketplaceConnections;

  it('picks the words by the connection: partner and changed never read a key, own-app keeps its words, for every adapter and state', () => {
    expect(wordsMode({})).toBe('own');
    expect(wordsMode({ partnerApp: true })).toBe('partner');
    expect(wordsMode({ partnerAppChanged: true })).toBe('changed');
    expect(wordsMode({ partnerApp: true, partnerAppChanged: true })).toBe('changed');
    for (const { adapter, testGroup, pollGroup } of ADAPTERS) {
      // The test line.
      expect(testStateKey(adapter, 'wrong_credentials', 'own')).toBe(`${testGroup}.wrong_credentials`);
      expect(testStateKey(adapter, 'wrong_credentials', 'partner', true)).toBe('partnerWords.testRefused.authorize');
      expect(testStateKey(adapter, 'wrong_credentials', 'partner', false)).toBe('partnerWords.testRefused.connect');
      expect(testStateKey(adapter, 'wrong_credentials', 'changed')).toBe('partnerAppChanged.test');
      expect(testStateKey(adapter, 'api_not_enabled', 'own')).toBe(`${testGroup}.api_not_enabled`);
      // "Not authorized yet" says press Authorize: right for a partner connection, except Shopee's "type the Partner Key", which a partner connection has no key for.
      expect(testStateKey(adapter, 'api_not_enabled', 'partner')).toBe(adapter === 'shopee' ? 'partnerWords.testNotAuthorizedShopee' : `${testGroup}.api_not_enabled`);
      expect(testStateKey(adapter, 'api_not_enabled', 'changed')).toBe('partnerAppChanged.test');
      for (const mode of ['own', 'partner', 'changed'] as const) expect(testStateKey(adapter, 'unreachable', mode)).toBe('testStates.unreachable');
      // The poll line and the income poll line.
      const row = (over: Partial<MarketplaceConnection>) => on(adapter, over);
      expect(pollStateKey(row({}), 'credentials')).toBe('pollStates.credentials');
      expect(pollStateKey(row({ partnerApp: true }), 'credentials', true)).toBe('partnerWords.pollRefused.authorize');
      expect(pollStateKey(row({ partnerApp: true }), 'credentials', false)).toBe('partnerWords.pollRefused.connect');
      expect(pollStateKey(row({ partnerAppChanged: true }), 'credentials')).toBe('partnerAppChanged.poll');
      expect(pollStateKey(row({ partnerApp: true, lastTestState: 'api_not_enabled' }), 'credentials')).toBe(`${pollGroup}.not_authorized`);
      expect(pollStateKey(row({ partnerApp: true }), 'unreachable')).toBe('pollStates.unreachable');
      expect(incomePollStateKey('credentials', 'own')).toBe('pollStates.credentials');
      expect(incomePollStateKey('credentials', 'partner', true)).toBe('partnerWords.pollRefused.authorize');
      expect(incomePollStateKey('credentials', 'partner', false)).toBe('partnerWords.pollRefused.connect');
      expect(incomePollStateKey('credentials', 'changed')).toBe('partnerAppChanged.poll');
      expect(incomePollStateKey('unreachable', 'partner')).toBe('pollStates.unreachable');
    }
    // The notice, whatever the adapter: only a partner connection that cannot be authorized has the "connect again, nothing to type" words.
    expect(reauthorizeNoticeKey('soon', false, 'partner')).toBe('reauthorizePartnerConnect');
    expect(reauthorizeNoticeKey('ended', false, 'partner')).toBe('reauthorizePartnerConnect');
    expect(reauthorizeNoticeKey('soon', true, 'partner')).toBe('reauthorizeSoon');
    expect(reauthorizeNoticeKey('ended', true, 'partner')).toBe('reauthorizeEnded');
    expect(reauthorizeNoticeKey('soon', false, 'own')).toBe('reauthorizeReconnect');
    expect(reauthorizeNoticeKey('ended', false, 'changed')).toBe('reauthorizePartnerChanged');
  });

  it('says a renewal keeps failing from the third failure, "authorize again" or "connect again", for every connection that is not disconnected', () => {
    expect(RENEWAL_FAILURES_NOTICE).toBe(3);
    for (const failures of [undefined, 0, 1, 2]) expect(renewalFailingKey({ status: 'active', refreshFailures: failures }, true), String(failures)).toBeNull();
    // A connection whose Ludy app changed has its own "disconnect and connect again" words on every other line, so no second instruction here.
    expect(renewalFailingKey({ status: 'expired', refreshFailures: 9, partnerAppChanged: true }, false)).toBeNull();
    for (const failures of [3, 4, 50]) {
      expect(renewalFailingKey({ status: 'active', refreshFailures: failures }, true)).toBe('renewalFailingAuthorize');
      expect(renewalFailingKey({ status: 'active', refreshFailures: failures }, false)).toBe('renewalFailingConnect');
      expect(renewalFailingKey({ status: 'expired', refreshFailures: failures }, false)).toBe('renewalFailingConnect');
      expect(renewalFailingKey({ status: 'revoked', refreshFailures: failures }, false)).toBeNull();
    }
  });

  for (const { adapter, platform, testGroup } of ADAPTERS) {
    for (const locale of ['en', 'vi'] as const) {
      it(`${adapter}, ${locale}: a partner connection reads "authorize again" or "connect again" on its test, poll, income and notice lines and no key; an own-app connection keeps its words`, () => {
        const m = mc(locale);
        // (The own-app notice `reauthorizeReconnect` holds a `{when}` placeholder that never appears in markup, so it is checked by its sentence below.)
        const wrongKeyWords = [(m as unknown as Record<string, { wrong_credentials: string }>)[testGroup]?.wrong_credentials, m.pollStates.credentials];
        // The one sentence that tells a partner seller to connect again (nothing to type), and the one that tells an own-app seller to re-enter the key.
        const connectSentence = locale === 'en' ? 'An owner or admin should press Connect (there is nothing to type), then Authorize' : 'Chủ sở hữu hoặc quản trị viên hãy bấm Kết nối (không cần nhập gì), rồi bấm Cấp quyền';
        const reenterSentence = locale === 'en' ? 'Re-enter your App Key and Secret' : 'Hãy nhập lại App Key và Secret';
        // A partner connection that can be authorized: its test and poll lines say authorize again (and the income line too).
        const live = card('owner', { providers, connections: [on(platform, { partnerApp: true, lastTestState: 'wrong_credentials', lastPollState: 'credentials', lastIncomePolledAt: at, lastIncomePollState: 'credentials' })], locale });
        expect(live).toContain(esc(m.partnerWords.testRefused.authorize));
        expect(live).toContain(esc(m.partnerWords.pollRefused.authorize));
        for (const words of wrongKeyWords) expect(live, words).not.toContain(esc(String(words)));
        // One that cannot (expired): connect again, nothing to type; its notice does not tell it to re-enter a key.
        const gone = card('owner', {
          providers,
          connections: [on(platform, { partnerApp: true, status: 'expired', authorizeState: 'authorized', reauthorizeBy: days(-2), lastTestState: 'wrong_credentials', lastPollState: 'credentials' })],
          locale,
        });
        expect(gone).toContain(esc(m.partnerWords.testRefused.connect));
        expect(gone).toContain(esc(m.partnerWords.pollRefused.connect));
        expect(gone).toContain('data-testid="reauthorize-notice"');
        expect(gone).not.toContain(esc(reenterSentence));
        // The notice by itself (a connection with no test or poll line, so its sentence cannot come from them): connect again, nothing to type, and no key to re-enter.
        const goneNotice = card('owner', { providers, connections: [on(platform, { partnerApp: true, status: 'expired', authorizeState: 'authorized', reauthorizeBy: days(-2), lastTestState: null, lastPollState: null })], locale });
        expect(goneNotice).toContain('data-testid="reauthorize-notice"');
        expect(goneNotice).toContain(esc(connectSentence));
        expect(goneNotice).not.toContain(esc(reenterSentence));
        for (const words of wrongKeyWords) expect(gone, words).not.toContain(esc(String(words)));
        expect(gone).not.toContain(`>${m.authorize}<`);
        // The connection with the seller's own app keeps today's words, on the same deployment.
        const own = card('owner', { providers, connections: [on(platform, { lastTestState: 'wrong_credentials', lastPollState: 'credentials' })], locale });
        expect(own).toContain(esc(String(wrongKeyWords[0])));
        expect(own).toContain(esc(m.pollStates.credentials));
        expect(own).not.toContain(esc(m.partnerWords.testRefused.authorize));
        expect(own).not.toContain(esc(m.partnerWords.pollRefused.authorize));
        const ownGone = card('owner', { providers, connections: [on(platform, { status: 'expired', authorizeState: 'authorized', reauthorizeBy: days(-2) })], locale });
        expect(ownGone).toContain(esc(reenterSentence));
        expect(ownGone).not.toContain(esc(connectSentence));
      });

      it(`${adapter}, ${locale}: the renewal line shows from 3 failures, for a partner and an own-app connection, "authorize again" while it can be authorized and "connect again" when it cannot`, () => {
        const m = mc(locale);
        for (const mode of [{}, { partnerApp: true }] as const) {
          const three = card('owner', { providers, connections: [on(platform, { ...mode, refreshFailures: 3 })], locale });
          expect(three).toContain('data-testid="renewal-failing"');
          expect(three).toContain(esc(m.renewalFailingAuthorize));
          const two = card('owner', { providers, connections: [on(platform, { ...mode, refreshFailures: 2 })], locale });
          expect(two).not.toContain('renewal-failing');
          const none = card('owner', { providers, connections: [on(platform, { ...mode })], locale });
          expect(none).not.toContain('renewal-failing');
          const expired = card('owner', { providers, connections: [on(platform, { ...mode, status: 'expired', refreshFailures: 5 })], locale });
          expect(expired).toContain(esc(m.renewalFailingConnect));
          expect(expired).not.toContain(esc(m.renewalFailingAuthorize));
          const revoked = card('owner', { providers, connections: [on(platform, { ...mode, status: 'revoked', refreshFailures: 5 })], locale });
          expect(revoked).not.toContain('renewal-failing');
        }
        // A connection whose Ludy app changed shows no renewal line (its other lines already say to disconnect and connect again).
        expect(card('owner', { providers, connections: [on(platform, { partnerAppChanged: true, status: 'expired', refreshFailures: 5 })], locale })).not.toContain('renewal-failing');
        // A member reads the line too (the failure is not a secret), as for the re-authorize notice.
        expect(card('member', { providers, connections: [on(platform, { refreshFailures: 3 })], locale })).toContain('data-testid="renewal-failing"');
      });
    }
  }
});
