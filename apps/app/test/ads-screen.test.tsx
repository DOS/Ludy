// SPDX-License-Identifier: AGPL-3.0-only
// The Ads screen's parts (ADR-0040, #2217), rendered on the server with the API's answers seeded in the cache: what the
// empty screen offers each role, the settings of an account, the totals with and without a result kind, the tables with
// the marker of a day that is not final yet, and the books strip (shown only for an account in dong, with exact
// differences), and the connection that can run ads (W0b): the owner's button, the badge and the note per account, the line that says
// whether an account can run ads or only reads, and the words of a closing. The page itself, which reads the address and the session,
// is covered end to end (e2e/tests/ads.spec.ts).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdAccountView, AdsChange, AdsCommitted, AdsSummary, AdsWriteState, LegalEntity } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale, translatorFor } from '../src/i18n/runtime.ts';
import { ADS_PREVIEW_CHARS, ADS_PREVIEW_LINES, adsChangeLine, adsChangePlan, adsChangeText, clampText, visibleBidi, type AdsPlanFormat } from '../src/lib/ads-change.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

// A link as an anchor that names where it leads: the route with its parameters filled in. The rest of the router stays the real
// one (the Ads page reads the address with it).
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params }: { children?: ReactNode; to: string; params?: Record<string, string> }) =>
      createElement('a', { href: to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '') }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  // orpc.<a>.<b>.queryOptions() / mutationOptions() / key(): the key is the path and the input, nothing is ever fetched.
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  // `client` is the plain oRPC client the Meta connect button starts its sign-in with; rendering never calls it.
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false, client: { channels: { oauthStart: () => Promise.reject(new Error('not called')) } } };
});

const { AdsBankLines } = await import('../src/components/ads-bank-lines.tsx');
const { AdsBooksStrip } = await import('../src/components/ads-books-strip.tsx');
const { AdsCommittedStrip } = await import('../src/components/ads-committed.tsx');
const { AccountHeader, AdsEmpty, AdsSettingsCard, Breakdowns, ConnectGoogle, ConnectLinkedIn, ConnectMeta, ConnectSandboxForm, ConnectTikTok, ConnectX, Totals } = await import('../src/routes/ads.tsx');
const { AdsWeeklyNoteCard } = await import('../src/components/ads-weekly-note.tsx');
const { AdsWriteCard, CapForm, capAmountOf, isCapAmount } = await import('../src/components/ads-write.tsx');
const { AdsProposalCard } = await import('../src/components/ads-proposal-card.tsx');
const { AdsRunStatus } = await import('../src/components/ads-run-status.tsx');
const { AdsCardError } = await import('../src/components/ads-card-error.tsx');
const { AdsFlagSettingsCard } = await import('../src/components/ads-flag-settings.tsx');

// useFormat() follows the app's active locale, not the IntlProvider below. Pinning it (and providing it through the app's
// own provider) makes the money and dates in the markup the rendered language's on every runtime: left alone, it is read
// from navigator.languages, which Node fills from the machine's locale and Bun leaves empty (so Vietnamese).
function render(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const at = '2026-11-01T00:00:00.000Z';
const entity = (id: string, name: string, isDefault: boolean): LegalEntity => ({ id, name, kind: 'company', taxCode: null, parentId: null, isDefault, createdAt: at, updatedAt: at });
const one = [entity('e1', 'Công ty TNHH Mẫu', true)];
const two = [...one, entity('e2', 'Chi nhánh Hà Nội', false)];

const account = (over: Partial<AdAccountView> = {}): AdAccountView => ({
  id: 'a1',
  connectionId: 'c1',
  connectionStatus: 'active',
  pausedSince: null,
  pausedReason: null,
  connectionExpiresAt: null,
  writeEnabled: false,
  writeConnectionStatus: null,
  canRunAds: false,
  extraScopes: [],
  provider: 'sandbox_ads',
  name: 'Quảng cáo cửa hàng',
  currency: 'VND',
  timeZone: 'Asia/Ho_Chi_Minh',
  legalEntityId: 'e1',
  expenseAccountCode: null,
  resultKind: null,
  resultKinds: ['purchase', 'lead'],
  backfillFrom: '2025-10-01',
  settledThrough: '2026-10-31',
  syncedThrough: '2026-11-02',
  lastRunAt: at,
  lastErrorKind: null,
  nextRunAt: null,
  ...over,
});

const metric = (over: Partial<AdsSummary['total']> = {}): AdsSummary['total'] => ({ spend: '1500000', impressions: 12000, clicks: 340, results: '10', costPerResult: '150000', ...over });
const summary = (over: Partial<AdsSummary> = {}): AdsSummary => ({
  adAccountId: 'a1',
  currency: 'VND',
  timeZone: 'Asia/Ho_Chi_Minh',
  resultKind: 'purchase',
  from: '2026-11-01',
  to: '2026-11-02',
  total: metric({ spend: '3000000', results: '20' }),
  months: [{ month: '2026-11', ...metric({ spend: '3000000', results: '20' }) }],
  campaigns: [{ externalObjectId: 'c1', name: 'Khuyến mãi tháng 11', ...metric() }],
  days: [
    { day: '2026-11-01', ...metric(), reach: 9000, settled: true },
    { day: '2026-11-02', ...metric(), reach: null, settled: false },
  ],
  settledThrough: '2026-10-31',
  syncedThrough: '2026-11-02',
  ...over,
});

// The attributes of the first <button> whose label is `label`, which hold `disabled=""` when it cannot be pressed.
const buttonBefore = (html: string, label: string): string | undefined => {
  const chunk = html.split('<button').find((c) => c.includes(`>${label}<`));
  return chunk?.slice(0, chunk.indexOf(`>${label}<`));
};
// An <option> of this value that is the selected one, whatever the order of its attributes.
const selectedOption = (value: string) => new RegExp(`<option(?=[^>]*value="${value}")(?=[^>]*selected="")[^>]*>`);

// A message as it reads once the product name is filled in (the catalogs name it {brand}; the default is Ludy).
const filled = (text: string): string => text.replaceAll('{brand}', 'Ludy');

beforeEach(() => client.current.clear());

describe('the empty Ads screen', () => {
  const empty = (canManage: boolean, sandbox: boolean, entities: readonly LegalEntity[] = one) =>
    render(<AdsEmpty canManage={canManage} sandbox={sandbox} entities={entities} onConnected={() => undefined} />);

  it.each(['owner', 'admin'])('as %s, with the test ad platform on: says what Ads shows and offers a single primary connect button', () => {
    const html = empty(true, true);
    expect(html).toContain(en.ads.emptyTitle);
    expect(html).toContain(`>${en.ads.connectDialog.openButton}<`);
    expect(html).toContain('data-testid="ads-connect-button"');
    expect(html).not.toContain(en.ads.noPlatform);
    // The connect form itself opens inside AdsConnectDialog, not stacked inline on the page.
    expect(html).not.toContain('<form');
  });

  it('ConnectSandboxForm offers currency and, for an org with several entities, the legal entity', () => {
    const single = render(<ConnectSandboxForm entities={one} onConnected={() => undefined} />);
    expect(single).toContain(`>${en.ads.connectTitle}<`);
    expect(single).toContain(en.ads.testNote);
    expect(single).toContain(`>${en.ads.connectName}<`);
    expect(single).toContain(`>${en.ads.connectCurrency}<`);
    expect(single).toContain(`>${en.ads.currencies.VND}<`);
    expect(single).toContain(`>${en.ads.currencies.USD}<`);
    expect(single).toContain(`>${en.ads.connect}<`);
    expect(single.match(/<select/g)).toHaveLength(1);

    const several = render(<ConnectSandboxForm entities={two} onConnected={() => undefined} />);
    expect(several).toContain(`>${en.ads.connectEntity}<`);
    expect(several).toContain('>Chi nhánh Hà Nội<');
    expect(several.match(/<select/g)).toHaveLength(2);
  });

  it.each(['member', 'viewer'])('as %s, with the test ad platform on: reads the explanation and nothing else', () => {
    const html = empty(false, true);
    expect(html).toContain(en.ads.emptyTitle);
    expect(html).toContain(en.ads.emptyMembers);
    expect(html).not.toContain('<form');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<select');
  });

  // #3640: only an owner or an admin can do anything about a deployment with no ad platform, so only they are told; a member reads the explanation and nothing else.
  it('tells an owner or admin that no ad platform is turned on, with who to ask, and a member nothing they cannot act on', () => {
    const owner = empty(true, false);
    expect(owner).toContain(en.ads.noPlatform);
    expect(owner).toContain('Ask whoever runs the system');
    expect(owner).not.toContain('<form');
    expect(owner).not.toContain('<button');
    const member = empty(false, false);
    expect(member).not.toContain(en.ads.noPlatform);
    expect(member).toContain(en.ads.emptyTitle);
    expect(member).not.toContain('<button');
  });

  it('has words in Vietnamese too', () => {
    const html = render(<AdsEmpty canManage sandbox entities={one} onConnected={() => undefined} />, 'vi');
    expect(html).toContain(viMessages.ads.emptyTitle);
    expect(html).toContain(`>${viMessages.ads.connectDialog.openButton}<`);
    const formHtml = render(<ConnectSandboxForm entities={one} onConnected={() => undefined} />, 'vi');
    expect(formHtml).toContain(`>${viMessages.ads.connectTitle}<`);
    expect(formHtml).toContain(`>${viMessages.ads.connect}<`);
  });
});

describe('the empty Ads screen where Meta ads is offered', () => {
  const meta = { slug: 'acme' };
  const empty = (canManage: boolean, sandbox: boolean, offered: boolean, locale: 'en' | 'vi' = 'en') =>
    render(<AdsEmpty canManage={canManage} sandbox={sandbox} meta={offered ? meta : undefined} entities={one} onConnected={() => undefined} />, locale);

  it.each(['owner', 'admin'])('as %s: offers the connect button when Meta is enabled, and ConnectMeta says it only reads reports', () => {
    const html = empty(true, false, true);
    expect(buttonBefore(html, en.ads.connectDialog.openButton)).toBeDefined();
    expect(html).not.toContain(en.ads.noPlatform);
    expect(html).not.toContain('<form');

    const metaHtml = render(<ConnectMeta slug="acme" />);
    expect(metaHtml).toContain(`>${en.ads.connectMeta.title}<`);
    expect(buttonBefore(metaHtml, en.ads.connectMeta.action)).toBeDefined();
    expect(buttonBefore(metaHtml, en.ads.connectMeta.action)).not.toContain('disabled=""');
    expect(metaHtml).toContain('only asks for permission to read ad reports');
    expect(metaHtml).toContain('creates or changes no campaign unless you turn on running ads');
    expect(metaHtml).not.toContain('ads_read');
    expect(metaHtml).toContain(en.ads.connectMeta.expiry);
  });

  it.each(['member', 'viewer'])('as %s: reads the explanation and has no connect button', () => {
    const html = empty(false, false, true);
    expect(html).toContain(en.ads.emptyMembers);
    expect(html).not.toContain(en.ads.connectDialog.openButton);
    expect(html).not.toContain('<button');
    expect(html).not.toContain(en.ads.noPlatform);
  });

  it.each([true, false])('offers no connect button where the deployment has no ad platform (can manage: %s)', (canManage) => {
    const html = empty(canManage, false, false);
    expect(html.includes(en.ads.noPlatform)).toBe(canManage);
    expect(html).not.toContain(en.ads.connectDialog.openButton);
    expect(html).not.toContain('<button');
  });

  it('has words in Vietnamese too', () => {
    const html = empty(true, false, true, 'vi');
    expect(buttonBefore(html, viMessages.ads.connectDialog.openButton)).toBeDefined();
    const metaHtml = render(<ConnectMeta slug="acme" />, 'vi');
    expect(buttonBefore(metaHtml, viMessages.ads.connectMeta.action)).toBeDefined();
    expect(metaHtml).toContain('Kết nối tài khoản quảng cáo Meta');
    expect(metaHtml).toContain('chỉ xin quyền đọc báo cáo quảng cáo');
    expect(metaHtml).toContain(viMessages.ads.connectMeta.expiry);
  });
});

describe('the Meta connection button on its own', () => {
  it('is the short form "connect another" for an org that has an ad account, without its own heading', () => {
    const html = render(<ConnectMeta slug="acme" another />);
    expect(buttonBefore(html, en.ads.connectMeta.another)).toBeDefined();
    expect(html).not.toContain(`>${en.ads.connectMeta.title}<`);
    expect(html).not.toContain('<h2');
    expect(html).toContain('only asks for permission to read ad reports');
  });
});

describe('the settings of an ad account', () => {
  const settings = (acc: AdAccountView, entities: readonly LegalEntity[] = one) => render(<AdsSettingsCard account={acc} entities={entities} />);

  it('shows the three settings as the server has them, with the saved result kind selected', () => {
    const html = settings(account({ resultKind: 'lead', expenseAccountCode: '6421' }));
    expect(html).toContain(`>${en.ads.settings.title}<`);
    expect(html).toContain(`>${en.ads.settings.resultKind}<`);
    expect(html).toContain(`>${en.ads.settings.noResultKind}<`);
    expect(html).toContain('>Purchases<');
    expect(html).toContain('>Leads<');
    expect(html).toMatch(selectedOption('lead'));
    expect(html).toContain(`>${en.ads.settings.expenseCode}<`);
    expect(html).toContain('value="6421"');
    expect(html).toContain(en.ads.settings.expenseCodeHint);
  });

  it('keeps Save out of reach while nothing has changed', () => {
    expect(buttonBefore(settings(account()), en.ads.settings.save)).toContain('disabled=""');
  });

  it('shows a result kind the platform no longer lists, so the select is never blank for a choice made', () => {
    const html = settings(account({ resultKind: 'messaging_started', resultKinds: ['purchase'] }));
    expect(html).toContain('>messaging_started<');
    expect(html).toMatch(selectedOption('messaging_started'));
  });

  it('says so, and leaves the select off, when the platform has no result kinds on this server', () => {
    const html = settings(account({ resultKinds: [] }));
    expect(html).toContain(en.ads.settings.noResultKinds);
    const select = html.slice(html.indexOf('<select'), html.indexOf('>', html.indexOf('<select')));
    expect(select).toContain('disabled=""');
  });

  it('offers the legal entity only to an org with several', () => {
    expect(settings(account(), one)).not.toContain(`>${en.ads.settings.legalEntity}<`);
    const html = settings(account({ legalEntityId: 'e2' }), two);
    expect(html).toContain(`>${en.ads.settings.legalEntity}<`);
    expect(html).toMatch(selectedOption('e2'));
  });

  it.each(['active', 'expired', 'error'] as const)('offers to disconnect a %s connection, behind a confirmation that is not open yet', (connectionStatus) => {
    const html = settings(account({ connectionStatus }));
    expect(html).toContain(en.ads.settings.disconnectHint);
    // The trigger opens a dialog; the question itself shows only once it is open.
    expect(buttonBefore(html, en.ads.settings.disconnect)).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain(en.ads.settings.disconnectTitle);
    // Outside the form of the settings: opening it is not saving them.
    expect(html.indexOf('</form>')).toBeLessThan(html.indexOf(`>${en.ads.settings.disconnect}<`));
  });

  it('offers nothing to disconnect on an account that already is, and keeps its settings', () => {
    const html = settings(account({ connectionStatus: 'revoked', resultKind: 'lead' }));
    expect(html).not.toContain(`>${en.ads.settings.disconnect}<`);
    // The one dialog left is the deletion of the stored history (#2219).
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(1);
    expect(html).not.toContain(en.ads.settings.disconnectHint);
    expect(html).toMatch(selectedOption('lead'));
    expect(buttonBefore(html, en.ads.settings.save)).toBeDefined();
  });

  it('keeps the way to disconnect while a connection that can run ads is still open, even when the account no longer reads', () => {
    const html = settings(account({ connectionStatus: 'revoked', writeConnectionStatus: 'active', canRunAds: true }));
    expect(buttonBefore(html, en.ads.settings.disconnect)).toContain('aria-haspopup="dialog"');
    // A write connection that is closed too leaves nothing to disconnect.
    expect(settings(account({ connectionStatus: 'revoked', writeConnectionStatus: 'revoked' }))).not.toContain(`>${en.ads.settings.disconnect}<`);
  });

  it.each(['active', 'expired', 'revoked', 'error'] as const)('offers to delete the stored history of a %s account, behind a confirmation that is not open yet', (connectionStatus) => {
    const html = settings(account({ connectionStatus }));
    expect(html).toContain(en.ads.settings.deleteHistoryHint);
    expect(buttonBefore(html, en.ads.settings.deleteHistory)).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain(en.ads.settings.deleteHistoryTitle);
    // Outside the form of the settings: opening it is not saving them.
    expect(html.indexOf('</form>')).toBeLessThan(html.indexOf(`>${en.ads.settings.deleteHistory}<`));
  });
});

describe('a paused ad account (#2219)', () => {
  const header = (acc: AdAccountView) => render(<AccountHeader account={acc} canRefresh onRequested={() => undefined} />);

  it.each([
    ['token_expired', 'expired', 'no longer accepts this account’s access token'],
    ['owner_left', 'expired', 'is no longer an owner or admin'],
    // Closed when running ads was switched off, because its token could also change campaigns: the screen asks for a read-only
    // reconnect after the app is removed in Facebook (Business integrations).
    ['spend_scopes', 'revoked', 'Connect it again for reading'],
  ] as const)('says why a %s account stopped and since when, and that no day is lost', (pausedReason, connectionStatus, words) => {
    const html = header(account({ connectionStatus, pausedReason, pausedSince: '2026-10-30T03:00:00.000Z' }));
    expect(html.replaceAll('&#x27;', '’')).toContain(words);
    expect(html).toContain('30');
    // A line that tells the person what resumes it, not the old generic one.
    expect(html).not.toContain(en.ads.connectionHint.expired);
  });

  it('keeps the quiet line of a disconnect the owner chose, whatever the reason recorded', () => {
    const html = header(account({ connectionStatus: 'revoked', pausedReason: 'disconnected', pausedSince: '2026-10-30T03:00:00.000Z' }));
    expect(html).toContain(en.ads.connectionHint.revoked);
  });

  it('falls back to the generic line for a connection with no recorded reason', () => {
    expect(header(account({ connectionStatus: 'expired', pausedReason: null, pausedSince: null }))).toContain('The connection of this account has expired');
  });

  it('offers to connect Meta again, in words of its own', () => {
    const html = render(<ConnectMeta slug="cong-ty" another reconnect />);
    expect(html).toContain(`>${en.ads.connectMeta.reconnect}<`);
    expect(html).not.toContain(`>${en.ads.connectMeta.another}<`);
  });
});

describe('running ads: the stops, the requests, the switches and the caps (#2294, W0a)', () => {
  const at2 = '2026-11-02T03:00:00.000Z';
  const stateOf = (over: Partial<AdsWriteState> = {}): AdsWriteState => ({ writeEnabled: false, launchesBlocked: false, updatedAt: null, caps: [], pending: [], tokenRevokes: [], ...over });
  const card = (state: AdsWriteState, role: 'owner' | 'admin', accounts: AdAccountView[] = [account()]) => {
    client.current.setQueryData(['ads', 'writeState'], state);
    return render(<AdsWriteCard role={role} accounts={accounts} slug="shop" />);
  };
  const cap = (over: Partial<AdsWriteState['caps'][number]>): AdsWriteState['caps'][number] => ({ scope: 'org', adAccountId: null, period: 'daily', amount: '5000000', currency: 'VND', setBy: 'u1', setAt: at2, ...over });
  const waiting = (proposalId: string, change: AdsChange): AdsWriteState['pending'][number] => ({ proposalId, change, requestedAt: at2 });
  const a2 = () => account({ id: 'a2', name: 'Tài khoản hai', writeEnabled: false });

  it('says it is off and lets the owner alone ask to turn it on: a request for the Inbox, never a button that turns it on', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = card(stateOf(), role);
      expect(html, role).toContain(`>${en.ads.write.off}<`);
      expect(html, role).toContain(en.ads.write.offHint);
      expect(html, role).not.toContain(`>${en.ads.write.disable}<`);
      expect(html, role).not.toContain(en.ads.write.accounts);
      expect(html, role).not.toContain(en.ads.write.pauseAll);
      expect(html, role).not.toContain(en.ads.write.pending);
    }
    const owner = card(stateOf(), 'owner');
    expect(buttonBefore(owner, en.ads.write.request)).toBeDefined();
    // Asking opens no confirmation and no second-factor prompt; it is not the change itself.
    expect(buttonBefore(owner, en.ads.write.request)).not.toContain('aria-haspopup');
    // The admin does not ask (the owner does, and an admin approves it in the Inbox).
    expect(card(stateOf(), 'admin')).not.toContain(`>${en.ads.write.request}<`);
  });

  it('shows what is on: the owner may turn it off behind a confirmation, an account off and ask to allow another, and owners and admins may stop it all', () => {
    const html = card(stateOf({ writeEnabled: true }), 'owner', [account({ writeEnabled: true }), a2()]);
    expect(html).toContain(`>${en.ads.write.on}<`);
    // Turned on: nothing to ask for at the top.
    expect(html).not.toContain(`>${en.ads.write.request}<`);
    expect(buttonBefore(html, en.ads.write.disable)).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain(en.ads.write.disableTitle);
    expect(html).toContain(en.ads.write.accounts);
    expect(html).toContain(`>${en.ads.write.accountOn}<`);
    expect(html).toContain(`>${en.ads.write.accountOff}<`);
    // One withdraw button, for the allowed account only, and one request to allow, for the other.
    expect(html.split(`>${en.ads.write.accountDisable}<`)).toHaveLength(2);
    expect(buttonBefore(html, en.ads.write.accountDisable)).toBeDefined();
    expect(html.split(`>${en.ads.write.accountRequest}<`)).toHaveLength(2);
    expect(buttonBefore(html, en.ads.write.accountRequest)).not.toContain('aria-haspopup');
    expect(buttonBefore(html, en.ads.write.pauseAll)).toContain('aria-haspopup="dialog"');
    // The admin: the state and the kill switch, none of the owner's stops and none of the owner's requests.
    const admin = card(stateOf({ writeEnabled: true }), 'admin', [account({ writeEnabled: true }), a2()]);
    expect(buttonBefore(admin, en.ads.write.pauseAll)).toBeDefined();
    expect(admin).not.toContain(`>${en.ads.write.accountRequest}<`);
    expect(admin).not.toContain(`>${en.ads.write.disable}<`);
    expect(admin).not.toContain(`>${en.ads.write.accountDisable}<`);
  });

  it('offers no request to allow an account while the org switch is off: the accounts list is not drawn', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = card(stateOf({ writeEnabled: false }), role, [a2()]);
      expect(html, role).not.toContain(en.ads.write.accounts);
      expect(html, role).not.toContain(`>${en.ads.write.accountRequest}<`);
    }
  });

  it('says launches are blocked and lets the owner alone ask to open them again; the kill switch is not offered while blocked', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = card(stateOf({ writeEnabled: true, launchesBlocked: true }), role);
      expect(html, role).toContain(en.ads.write.blocked);
      expect(html, role).not.toContain(`>${en.ads.write.pauseAll}<`);
    }
    const owner = card(stateOf({ writeEnabled: true, launchesBlocked: true }), 'owner');
    expect(buttonBefore(owner, en.ads.write.unblockRequest)).toBeDefined();
    expect(buttonBefore(owner, en.ads.write.unblockRequest)).not.toContain('aria-haspopup');
    expect(card(stateOf({ writeEnabled: true, launchesBlocked: true }), 'admin')).not.toContain(`>${en.ads.write.unblockRequest}<`);
    // Without a block there is nothing to open again.
    expect(card(stateOf({ writeEnabled: true }), 'owner')).not.toContain(`>${en.ads.write.unblockRequest}<`);
  });

  it('says "request sent" in place of a button for what already waits in the Inbox, so the same request is not made twice', () => {
    const enabling = card(stateOf({ pending: [waiting('p1', { change: 'write_enable' })] }), 'owner');
    expect(enabling).toContain(`>${en.ads.write.waitingBadge}<`);
    expect(enabling).not.toContain(`>${en.ads.write.request}<`);
    const unblocking = card(stateOf({ writeEnabled: true, launchesBlocked: true, pending: [waiting('p2', { change: 'launches_unblock' })] }), 'owner');
    expect(unblocking).toContain(`>${en.ads.write.waitingBadge}<`);
    expect(unblocking).not.toContain(`>${en.ads.write.unblockRequest}<`);
    // One account: a2 waits (its id may be spelled in capitals by the payload), a1 can still be asked for.
    const accounts = card(stateOf({ writeEnabled: true, pending: [waiting('p3', { change: 'account_enable', adAccountId: 'A2', adAccountName: 'Tài khoản hai' })] }), 'owner', [account(), a2()]);
    expect(accounts.split(`>${en.ads.write.waitingBadge}<`)).toHaveLength(2);
    expect(accounts.split(`>${en.ads.write.accountRequest}<`)).toHaveLength(2);
  });

  it('puts the whole plan of a waiting campaign launch behind an expander in the list, and none behind the other requests (#3296)', () => {
    const launch: AdsChange = {
      change: 'campaign_launch',
      draftId: 'd1',
      adAccountId: 'a1',
      adAccountName: 'Shop',
      amount: '700000',
      currency: 'VND',
      days: 7,
      origin: 'human',
      aiFields: [],
      plan: {
        name: 'Cà phê Mộc',
        objective: 'messenger',
        dailyBudget: '100000',
        startOn: '2027-01-02',
        endOn: '2027-01-08',
        targeting: { locations: [{ country: 'VN' }], ageMin: 20, ageMax: 45, gender: 'all', interests: [] },
        linkUrl: null,
        pageConnectionId: null,
        sourcePostId: null,
        mediaFileId: null,
        variants: [{ headline: 'Chi nhánh mới', primaryText: 'Ghé quán nhé.', callToAction: 'send_message' }],
      },
    };
    const html = card(stateOf({ pending: [waiting('p1', launch), waiting('p2', { change: 'launches_unblock' })] }), 'owner');
    expect(html.split('data-testid="ads-pending-plan"')).toHaveLength(2);
    expect(html).toContain('data-slot="disclosure-card"');
    expect(html).toContain(`>${en.ads.change.plan.showPlan}<`);
    expect(html).toContain('Show the whole plan of “Cà phê Mộc”');
    expect(html).toContain('aria-expanded="false"');
  });

  it('lists the requests waiting for approval, one line each, with the cap and its earlier value, and a link to each Inbox item', () => {
    const pending = [
      waiting('p1', { change: 'write_enable' }),
      waiting('p2', { change: 'account_enable', adAccountId: 'a2', adAccountName: 'Tài khoản hai' }),
      waiting('p3', { change: 'cap_set', scope: 'account', adAccountId: 'a1', adAccountName: 'Quảng cáo cửa hàng', period: 'monthly', amount: '8000000', currency: 'VND', previous: '5000000', previousCurrency: 'VND' }),
      waiting('p4', { change: 'cap_set', scope: 'org', adAccountId: null, adAccountName: null, period: 'daily', amount: '2000000', currency: 'VND', previous: null, previousCurrency: null }),
      waiting('p5', { change: 'launches_unblock' }),
    ];
    for (const role of ['owner', 'admin'] as const) {
      const html = card(stateOf({ pending }), role, [account(), a2()]);
      expect(html, role).toContain(`>${en.ads.write.pending}<`);
      expect(html, role).toContain(en.ads.write.pendingHint);
      expect(html.split(`>${en.ads.write.pendingOpen}<`), role).toHaveLength(pending.length + 1);
      for (const proposal of pending) expect(html, `${role} ${proposal.proposalId}`).toContain(`href="/shop/inbox/${proposal.proposalId}"`);
      expect(html, role).toContain(en.ads.change.writeEnable);
      expect(html, role).toContain('Allow running ads on the account Tài khoản hai.');
      expect(html, role).toContain('Set the monthly spend cap of the account Quảng cáo cửa hàng.');
      // The earlier value and the new one, each with its currency; a first cap says there was none.
      expect(html, role).toMatch(/From [^<]*5,000,000[^<]* to [^<]*8,000,000/);
      expect(html, role).toContain('Set the daily spend cap of the whole org.');
      expect(html, role).toMatch(/No cap is set yet; this sets the first one: [^<]*2,000,000/);
      expect(html, role).toContain(en.ads.change.launchesUnblock);
      // One line each: the longer explanation belongs to the Inbox card, not to this list.
      expect(html, role).not.toContain(en.ads.change.writeEnableDetail);
      expect(html, role).not.toContain(en.ads.change.launchesUnblockDetail);
    }
  });

  it('draws no waiting list when nothing waits', () => {
    expect(card(stateOf({ writeEnabled: true }), 'owner')).not.toContain(`>${en.ads.write.pending}<`);
  });

  it('lists the caps of the org and of each account in their currency and "not set" where there is none', () => {
    const state = stateOf({
      caps: [cap({}), cap({ period: 'monthly', amount: '100000000' }), cap({ scope: 'account', adAccountId: 'a1', amount: '1000000' }), cap({ scope: 'account', adAccountId: 'a1', period: 'monthly', amount: '20.50', currency: 'USD' })],
    });
    for (const role of ['owner', 'admin'] as const) {
      const html = card(state, role, [account(), account({ id: 'a2', name: 'Tài khoản hai' })]);
      expect(html).toContain(en.ads.write.capOrg);
      expect(html).toContain('Quảng cáo cửa hàng');
      expect(html).toContain('Tài khoản hai');
      // Decimal strings through the money formatter, never a number; the account without a cap says so.
      expect(html).toMatch(/5,000,000/);
      expect(html).toMatch(/100,000,000/);
      expect(html).toContain(en.ads.write.capNone);
    }
  });

  it('offers the owner a dialog trigger to set or edit caps, and the admin neither', () => {
    const state = stateOf({ caps: [cap({})] });
    const owner = card(state, 'owner');
    expect(buttonBefore(owner, en.ads.write.capEditButton)).toContain('aria-haspopup="dialog"');
    expect(owner).toContain('data-testid="ads-cap-dialog-trigger"');
    // The cap form opens inside the dialog rather than inline on the card.
    expect(owner).not.toContain(`aria-label="${en.ads.write.capForm}"`);
    // The admin reads the caps and approves a request in the Inbox; editing caps is the owner's.
    const admin = card(state, 'admin');
    expect(admin).not.toContain(`>${en.ads.write.capEditButton}<`);
    expect(admin).not.toContain('data-testid="ads-cap-dialog-trigger"');
    expect(admin).not.toContain('<input');
  });

  describe('the cap form on its own', () => {
    const accounts = [account(), account({ id: 'a2', name: 'Tài khoản chưa cập nhật', currency: null })];
    const form = (props: Partial<Parameters<typeof CapForm>[0]> = {}, locale: 'en' | 'vi' = 'en') =>
      render(<CapForm owner accounts={accounts} caps={[cap({})]} pending={[]} orgCurrency="VND" {...props} />, locale);

    it('asks to set or raise: the button asks, the currency is typed for the org, and an account without a known currency is not offered', () => {
      const org = form();
      expect(buttonBefore(org, en.ads.write.capRequest)).toBeDefined();
      expect(org).not.toContain(`>${en.ads.write.capLower}<`);
      expect(org).toContain(`>${en.ads.write.capCurrency}<`);
      expect(org).not.toContain(en.ads.write.capLowerHint);
      const account1 = form({ initial: { scope: 'account' } });
      expect(account1).toContain('>Quảng cáo cửa hàng<');
      expect(account1).not.toContain('Tài khoản chưa cập nhật');
      // The account's own currency stands in for the typed one.
      expect(account1).not.toContain(`>${en.ads.write.capCurrency}<`);
      expect(account1).toContain(en.ads.write.capAccountCurrency.replace('{currency}', 'VND'));
    });

    it('says why there is no account to choose while none has a known currency', () => {
      const html = form({ accounts: [account({ currency: null })], initial: { scope: 'account' } });
      expect(html).toContain(en.ads.write.capNoCurrency);
    });

    it('says a request for the same cap waits already, and says nothing for another scope or period', () => {
      const same = { proposalId: 'p9', requestedAt: at2, change: { change: 'cap_set', scope: 'org', adAccountId: null, adAccountName: null, period: 'daily', amount: '9000000', currency: 'VND', previous: '5000000', previousCurrency: 'VND' } } as const;
      expect(form({ pending: [same] })).toContain(en.ads.write.capRequestOpen);
      expect(form({ pending: [{ ...same, change: { ...same.change, period: 'monthly' } }] })).not.toContain(en.ads.write.capRequestOpen);
      expect(form({ pending: [{ ...same, change: { ...same.change, scope: 'account', adAccountId: 'a1', adAccountName: 'Quảng cáo cửa hàng' } }] })).not.toContain(en.ads.write.capRequestOpen);
      // The same cap of one account is the form's choice once it is the account scope.
      expect(form({ pending: [{ ...same, change: { ...same.change, scope: 'account', adAccountId: 'A1', adAccountName: 'Quảng cáo cửa hàng' } }], initial: { scope: 'account' } })).toContain(en.ads.write.capRequestOpen);
    });

    it('lowers at once, for the owner: its own button and hint, no typed currency, any account, and the cap in force beside it', () => {
      const html = form({ initial: { mode: 'lower' } });
      expect(buttonBefore(html, en.ads.write.capLower)).toBeDefined();
      expect(html).not.toContain(`>${en.ads.write.capRequest}<`);
      expect(html).toContain(en.ads.write.capLowerHint);
      expect(html).not.toContain(`>${en.ads.write.capCurrency}<`);
      expect(html).toMatch(/In force now: [^<]*5,000,000/);
      // Lowering also takes an account whose currency is unknown: the cap in force carries its own.
      expect(form({ initial: { mode: 'lower', scope: 'account' } })).toContain('Tài khoản chưa cập nhật');
    });

    it('does not let the owner lower a cap to the same amount or above it: submit is off and says why, however the amount is spelled', () => {
      // The cap in force is 5,000,000: the same amount, the same with decimals, and a larger one are not a lowering.
      for (const amount of ['5000000', '5000000.00', '5000000.5', '6000000']) {
        const html = form({ initial: { mode: 'lower', amount } });
        expect(buttonBefore(html, en.ads.write.capLower), amount).toContain('disabled=""');
        expect(html, amount).toContain(en.ads.write.capNotBelow);
      }
      // A lower amount is allowed, and nothing is said.
      for (const amount of ['4999999.99', '1']) {
        const html = form({ initial: { mode: 'lower', amount } });
        expect(buttonBefore(html, en.ads.write.capLower), amount).not.toContain('disabled=""');
        expect(html, amount).not.toContain(en.ads.write.capNotBelow);
      }
      // Asking for a raise is another matter: the same amount is not judged here (the server says it is not a raise).
      expect(form({ initial: { amount: '5000000' } })).not.toContain(en.ads.write.capNotBelow);
      // The same words in Vietnamese.
      expect(form({ initial: { mode: 'lower', amount: '5000000' } }, 'vi')).toContain(viMessages.ads.write.capNotBelow);
    });

    it('starts the currency of an org cap from the org cap of the period chosen, not from another period’s', () => {
      // A daily cap in VND and a monthly one in USD: each period opens on its own currency; none opens on the default.
      const caps = [cap({}), cap({ period: 'monthly', amount: '100', currency: 'USD' })];
      expect(form({ caps, initial: { period: 'monthly' } })).toContain('value="USD"');
      expect(form({ caps, initial: { period: 'daily' } })).toContain('value="VND"');
      expect(form({ caps: [cap({ period: 'monthly', currency: 'USD' })], initial: { period: 'daily' } })).toContain('value="VND"');
    });

    it('says there is no cap in force to lower, or to compare with, where none is set', () => {
      expect(form({ caps: [], initial: { mode: 'lower' } })).toContain(en.ads.write.capNoneYet);
      expect(form({ caps: [] })).toContain(en.ads.write.capNoneYet);
      expect(form()).not.toContain(en.ads.write.capNoneYet);
    });

    it('never offers lowering to an admin, even where the form starts in that mode', () => {
      const html = form({ owner: false, initial: { mode: 'lower' } });
      expect(html).not.toContain(`>${en.ads.write.capLower}<`);
      expect(html).not.toContain(en.ads.write.capLowerHint);
      expect(buttonBefore(html, en.ads.write.capRequest)).toBeDefined();
    });

    it('has the form words in Vietnamese', () => {
      const html = form({ initial: { mode: 'lower' } }, 'vi');
      expect(html).toContain(`aria-label="${viMessages.ads.write.capForm}"`);
      expect(html).toContain(`>${viMessages.ads.write.capLower}<`);
      expect(html).toContain(viMessages.ads.write.capLowerHint);
    });
  });

  it('accepts as a cap a decimal above zero with at most two decimals, as the server does', () => {
    for (const text of ['1', '5000000', '1.5', '20.50', ' 12 ', '0.01', '999999999999999']) expect(isCapAmount(text), text).toBe(true);
    for (const text of ['', '0', '0.00', '00', '-1', '1.2345', '1e6', 'abc', '1.', '.5', '1000000000000000']) expect(isCapAmount(text), text).toBe(false);
  });

  // #3641: a person types money the Vietnamese way, and the English one, and the cap is judged and sent as the canonical decimal string.
  it('accepts "5.000.000" and "5,000,000" as well as "5000000", and says what to type when it is not an amount', () => {
    for (const text of ['5.000.000', '5,000,000', '5 000 000', '1.234', '1,5', '5.000.000,50', '5,000,000.5', '20,5']) expect(isCapAmount(text), text).toBe(true);
    for (const text of ['5.00.000', '1.234,567', '1,234.567', '5..000', '12abc', '0.000', '0,00']) expect(isCapAmount(text), text).toBe(false);
    expect(capAmountOf('5.000.000')).toBe('5000000');
    expect(capAmountOf('5,000,000')).toBe('5000000');
    expect(capAmountOf('5.000.000,5')).toBe('5000000.5');
    expect(capAmountOf('20,50')).toBe('20.50');
    expect(en.ads.write.capAmountInvalid).toContain('5000000 or 5.000.000');
    expect(viMessages.ads.write.capAmountInvalid).toContain('Nhập số tiền, ví dụ 5000000 hoặc 5.000.000');
  });

  describe('the connection that can run ads (W0b)', () => {
    const both = { meta: true, google: true, tiktok: true, sandbox: true } as const;
    const on = stateOf({ writeEnabled: true });
    const withOffer = (state: AdsWriteState, role: 'owner' | 'admin', accounts: AdAccountView[], offer: Parameters<typeof AdsWriteCard>[0]['offer'] = both, locale: 'en' | 'vi' = 'en') => {
      client.current.setQueryData(['ads', 'writeState'], state);
      return render(<AdsWriteCard role={role} accounts={accounts} slug="shop" offer={offer} />, locale);
    };
    const meta = (over: Partial<AdAccountView> = {}) => account({ id: 'a2', name: 'Meta cửa hàng', provider: 'meta_ads', ...over });
    const live = (over: Partial<AdAccountView> = {}) => account({ id: 'a3', name: 'Tài khoản chạy được', writeEnabled: true, writeConnectionStatus: 'active', canRunAds: true, ...over });

    it('offers the owner a button to connect each account that cannot run ads yet, and none for one that can', () => {
      const html = withOffer(on, 'owner', [account(), meta(), live()]);
      // The sandbox account and the Meta account each get one; the account with a live connection gets none.
      expect(html.split(`>${en.ads.write.accountConnect}<`)).toHaveLength(3);
      expect(buttonBefore(html, en.ads.write.accountConnect)).toBeDefined();
      expect(buttonBefore(html, en.ads.write.accountConnect)).not.toContain('aria-haspopup');
      expect(buttonBefore(html, en.ads.write.accountConnect)).not.toContain('disabled=""');
      expect(html.split(`>${en.ads.write.accountCanRun}<`)).toHaveLength(2);
      expect(withOffer(on, 'owner', [live()])).not.toContain(`>${en.ads.write.accountConnect}<`);
    });

    it('draws no button while the org switch is off: the account list is not drawn at all', () => {
      const html = withOffer(stateOf({ writeEnabled: false }), 'owner', [account(), meta()]);
      expect(html).not.toContain(en.ads.write.accounts);
      expect(html).not.toContain(`>${en.ads.write.accountConnect}<`);
      expect(html).not.toContain(`>${en.ads.write.accountCanRun}<`);
    });

    it('shows an admin the badge and the note and no button', () => {
      const html = withOffer(on, 'admin', [account(), live(), meta({ writeConnectionStatus: 'expired' })]);
      expect(html).not.toContain(`>${en.ads.write.accountConnect}<`);
      expect(html).toContain(`>${en.ads.write.accountCanRun}<`);
      expect(html).toContain(en.ads.write.accountStopped);
    });

    it('says an account can run ads with a badge, and says nothing of a connection for one that has none', () => {
      const html = withOffer(on, 'owner', [account(), live()]);
      expect(html.split(`>${en.ads.write.accountCanRun}<`)).toHaveLength(2);
      expect(html).not.toContain(en.ads.write.accountStopped);
      // The badge is the connection's; the flag of the account keeps its own words.
      expect(html).toContain(`>${en.ads.write.accountOn}<`);
      expect(html).toContain(`>${en.ads.write.accountOff}<`);
    });

    it.each(['expired', 'error', 'revoked'] as const)('says the connection to run ads stopped for a %s one, and lets the owner connect it again', (writeConnectionStatus) => {
      const html = withOffer(on, 'owner', [account({ writeConnectionStatus })]);
      expect(html).toContain(en.ads.write.accountStopped);
      expect(html).not.toContain(`>${en.ads.write.accountCanRun}<`);
      expect(buttonBefore(html, en.ads.write.accountConnect)).toBeDefined();
    });

    it('offers each platform its own way only where the deployment has it, and none by default', () => {
      const googleAcc = account({ id: 'a4', name: 'Google cửa hàng', provider: 'google_ads' });
      const tiktok = account({ id: 'a5', name: 'TikTok cửa hàng', provider: 'tiktok_ads' });
      const xAcc = account({ id: 'a6', name: 'X cửa hàng', provider: 'x_ads' });
      const accounts = [account(), meta(), googleAcc, tiktok, xAcc];
      // Meta alone: Meta only. Google alone: Google only. TikTok alone: TikTok only. X alone: X only. Sandbox alone: sandbox only.
      expect(withOffer(on, 'owner', accounts, { meta: true, google: false, tiktok: false, x: false, sandbox: false }).split(`>${en.ads.write.accountConnect}<`)).toHaveLength(2);
      expect(withOffer(on, 'owner', accounts, { meta: false, google: true, tiktok: false, x: false, sandbox: false }).split(`>${en.ads.write.accountConnect}<`)).toHaveLength(2);
      expect(withOffer(on, 'owner', accounts, { meta: false, google: false, tiktok: true, x: false, sandbox: false }).split(`>${en.ads.write.accountConnect}<`)).toHaveLength(2);
      expect(withOffer(on, 'owner', accounts, { meta: false, google: false, tiktok: false, x: true, sandbox: false }).split(`>${en.ads.write.accountConnect}<`)).toHaveLength(2);
      expect(withOffer(on, 'owner', accounts, { meta: false, google: false, tiktok: false, x: false, sandbox: true }).split(`>${en.ads.write.accountConnect}<`)).toHaveLength(2);
      expect(withOffer(on, 'owner', accounts, { meta: false, google: false, tiktok: false, x: false, sandbox: false })).not.toContain(`>${en.ads.write.accountConnect}<`);
      // The card as the Ads screen drew it before the server could offer anything: no offer, no button.
      client.current.setQueryData(['ads', 'writeState'], on);
      expect(render(<AdsWriteCard role="owner" accounts={accounts} slug="shop" />)).not.toContain(`>${en.ads.write.accountConnect}<`);
    });

    it('leaves a disconnected account to be connected for reading first, as the server asks', () => {
      const html = withOffer(on, 'owner', [account({ connectionStatus: 'revoked' }), meta({ connectionStatus: 'expired' })]);
      // Only the Meta account whose read connection merely expired is offered the button.
      expect(html.split(`>${en.ads.write.accountConnect}<`)).toHaveLength(2);
    });

    it('words the badge, the note and the button in Vietnamese too', () => {
      const html = withOffer(on, 'owner', [account(), live(), meta({ writeConnectionStatus: 'expired' })], both, 'vi');
      expect(html).toContain(`>${viMessages.ads.write.accountConnect}<`);
      expect(html).toContain(`>${viMessages.ads.write.accountCanRun}<`);
      expect(html).toContain(viMessages.ads.write.accountStopped);
      expect(viMessages.ads.write.accountConnect).toBe('Kết nối để chạy quảng cáo');
    });

    it('renders TikTok-specific token revoke notices (pending and gave_up) in English and Vietnamese', () => {
      const tikTokRevokes: AdsWriteState['tokenRevokes'] = [
        {
          id: 'r-tt-1',
          adAccountId: 'a-tt-1',
          accountName: 'TikTok Shop A',
          provider: 'tiktokwrite_ads',
          externalAccountId: '7000111222333',
          kind: 'write',
          state: 'pending',
          giveUp: null,
          attempts: 2,
          nextAttemptAt: '2026-12-11T12:00:00Z',
          lastErrorKind: 'transient',
          createdAt: '2026-12-11T10:00:00Z',
        },
        {
          id: 'r-tt-2',
          adAccountId: 'a-tt-2',
          accountName: 'TikTok Shop B',
          provider: 'tiktokwrite_ads',
          externalAccountId: '7000111222334',
          kind: 'write',
          state: 'gave_up',
          giveUp: 'attempts',
          attempts: 10,
          nextAttemptAt: null,
          lastErrorKind: 'transient',
          createdAt: '2026-12-11T09:00:00Z',
        },
      ];
      const revokeState = stateOf({ writeEnabled: true, tokenRevokes: tikTokRevokes });
      const enHtml = withOffer(revokeState, 'owner', [account()], both, 'en');
      expect(enHtml).toContain('TikTok Ads for TikTok Shop A');
      expect(enHtml).toContain('TikTok Business Center (Authorized Apps)');
      const viHtml = withOffer(revokeState, 'owner', [account()], both, 'vi');
      expect(viHtml).toContain('TikTok Ads cho TikTok Shop A');
      expect(viHtml).toContain('TikTok Business Center (Ứng dụng đã cấp quyền)');
    });

    it('renders X Ads-specific token revoke notices (pending and gave_up) in English and Vietnamese', () => {
      const xRevokes: AdsWriteState['tokenRevokes'] = [
        {
          id: 'r-x-1',
          adAccountId: 'a-x-1',
          accountName: 'X Shop A',
          provider: 'xwrite_ads',
          externalAccountId: '18ce54d4x5t',
          kind: 'write',
          state: 'pending',
          giveUp: null,
          attempts: 2,
          nextAttemptAt: '2026-12-11T12:00:00Z',
          lastErrorKind: 'transient',
          createdAt: '2026-12-11T10:00:00Z',
        },
        {
          id: 'r-x-2',
          adAccountId: 'a-x-2',
          accountName: 'X Shop B',
          provider: 'xwrite_ads',
          externalAccountId: '18ce54d4x5u',
          kind: 'write',
          state: 'gave_up',
          giveUp: 'attempts',
          attempts: 10,
          nextAttemptAt: null,
          lastErrorKind: 'transient',
          createdAt: '2026-12-11T09:00:00Z',
        },
      ];
      const revokeState = stateOf({ writeEnabled: true, tokenRevokes: xRevokes });
      const enHtml = withOffer(revokeState, 'owner', [account()], both, 'en');
      expect(enHtml).toContain('X Ads permission for X Shop A');
      expect(enHtml).toContain('X settings (Connected apps)');
      const viHtml = withOffer(revokeState, 'owner', [account()], both, 'vi');
      expect(viHtml).toContain('X Ads cho X Shop A');
      expect(viHtml).toContain('cài đặt X (Ứng dụng đã kết nối)');
    });
  });

  it('has the same words in Vietnamese as in English for the card', () => {
    client.current.setQueryData(['ads', 'writeState'], stateOf({ writeEnabled: true, pending: [waiting('p1', { change: 'launches_unblock' })] }));
    const vi = render(<AdsWriteCard role="owner" accounts={[account({ writeEnabled: true }), a2()]} slug="shop" />, 'vi');
    expect(vi).toContain(viMessages.ads.write.title);
    expect(vi).toContain(viMessages.ads.write.pauseAll);
    expect(vi).toContain(`>${viMessages.ads.write.pending}<`);
    expect(vi).toContain(viMessages.ads.change.launchesUnblock);
    expect(vi).toContain(`>${viMessages.ads.write.accountRequest}<`);
    expect(Object.keys(viMessages.ads.write).sort()).toEqual(Object.keys(en.ads.write).sort());
    expect(Object.keys(viMessages.ads.write.capActions).sort()).toEqual(Object.keys(en.ads.write.capActions).sort());
    expect(Object.keys(viMessages.ads.change).sort()).toEqual(Object.keys(en.ads.change).sort());
  });
});

// What a request about running ads says, from the change the server read of it (ads.write.state, ads.proposal.change).
describe('the words of a request about running ads (#2294)', () => {
  const money = (amount: string, currency: string) => `${amount} ${currency}`;
  const capChange = (over: Partial<Extract<AdsChange, { change: 'cap_set' }>> = {}): AdsChange => ({
    change: 'cap_set',
    scope: 'account',
    adAccountId: 'a1',
    adAccountName: 'Shop',
    period: 'monthly',
    amount: '8000000',
    currency: 'VND',
    previous: '5000000',
    previousCurrency: 'VND',
    ...over,
  });

  it('says each change in one sentence, in English and in Vietnamese', () => {
    const inEn = translatorFor('en');
    const inVi = translatorFor('vi');
    expect(adsChangeText({ change: 'write_enable' }, inEn, money)).toEqual({ title: 'Turn on running ads for the org.', detail: en.ads.change.writeEnableDetail });
    expect(adsChangeText({ change: 'write_enable' }, inVi, money).title).toBe('Bật chạy quảng cáo cho tổ chức.');
    expect(adsChangeText({ change: 'account_enable', adAccountId: 'a1', adAccountName: 'Shop' }, inEn, money).title).toBe('Allow running ads on the account Shop.');
    expect(adsChangeText({ change: 'account_enable', adAccountId: 'a1', adAccountName: 'Shop' }, inVi, money).title).toBe('Cho phép chạy quảng cáo trên tài khoản Shop.');
    expect(adsChangeText({ change: 'launches_unblock' }, inEn, money).title).toBe('Open running ads again after the block.');
    expect(adsChangeText({ change: 'launches_unblock' }, inVi, money).title).toBe('Mở lại việc chạy quảng cáo sau khi bị chặn.');
  });

  it('says on the approval card that the AI coworker wrote the plan, with the fields it drafted that nobody has changed, and says nothing of it for a human plan', () => {
    const inEn = translatorFor('en');
    const inVi = translatorFor('vi');
    const plan = {
      name: 'Cà phê Mộc',
      objective: 'traffic' as const,
      dailyBudget: '100000',
      startOn: '2027-01-02',
      endOn: '2027-01-08',
      targeting: { locations: [{ country: 'VN' }], ageMin: 20, ageMax: 45, gender: 'all' as const, interests: [] },
      linkUrl: null,
      pageConnectionId: null,
      sourcePostId: null,
      mediaFileId: null,
      variants: [{ headline: 'Chi nhánh mới', primaryText: 'Ghé quán nhé.', callToAction: 'learn_more' as const }],
    };
    const launch = (over: { origin: 'human' | 'ai'; aiFields: string[] }) => ({ change: 'campaign_launch' as const, draftId: 'd1', adAccountId: 'a1', adAccountName: 'Shop', amount: '700000', currency: 'VND', days: 7, plan, ...over });
    const human = adsChangeText(launch({ origin: 'human', aiFields: [] }), inEn, money).detail;
    expect(human).not.toContain('AI coworker');
    const ai = adsChangeText(launch({ origin: 'ai', aiFields: ['name', 'targeting', 'variants'] }), inEn, money).detail;
    expect(ai).toContain(human);
    expect(ai).toContain('Drafted by the AI coworker: the name, the audience, the texts.');
    expect(adsChangeText(launch({ origin: 'ai', aiFields: ['name'] }), inVi, money).detail).toContain('Do đồng nghiệp AI soạn: tên.');
    // Every field of a draft is changed: it still says it began as the AI coworker's.
    expect(adsChangeText(launch({ origin: 'ai', aiFields: [] }), inEn, money).detail).toContain('It began as a draft of the AI coworker');
    expect(adsChangeLine(launch({ origin: 'ai', aiFields: ['name'] }), inEn, money)).toContain('Drafted by the AI coworker');
  });

  it('says a cap with its scope, its period and its amounts from the earlier value to the new one, each in its own currency', () => {
    const inEn = translatorFor('en');
    const inVi = translatorFor('vi');
    expect(adsChangeText(capChange(), inEn, money)).toEqual({ title: 'Set the monthly spend cap of the account Shop.', detail: 'From 5000000 VND to 8000000 VND.' });
    expect(adsChangeText(capChange(), inVi, money)).toEqual({ title: 'Đặt hạn mức chi tiêu quảng cáo theo tháng của tài khoản Shop.', detail: 'Từ 5000000 VND thành 8000000 VND.' });
    expect(adsChangeText(capChange({ scope: 'org', adAccountId: null, adAccountName: null, period: 'daily' }), inEn, money).title).toBe('Set the daily spend cap of the whole org.');
    expect(adsChangeText(capChange({ scope: 'org', adAccountId: null, adAccountName: null, period: 'daily' }), inVi, money).title).toBe('Đặt hạn mức chi tiêu quảng cáo theo ngày của cả tổ chức.');
    // A cap in another currency than the one in force reads as it was: the earlier amount in its own currency.
    expect(adsChangeText(capChange({ currency: 'USD', amount: '300', previous: '5000000', previousCurrency: 'VND' }), inEn, money).detail).toBe('From 5000000 VND to 300 USD.');
    // The first cap has no earlier value to compare with.
    expect(adsChangeText(capChange({ previous: null, previousCurrency: null }), inEn, money).detail).toBe('No cap is set yet; this sets the first one: 8000000 VND.');
    expect(adsChangeText(capChange({ previous: null, previousCurrency: null }), inVi, money).detail).toBe('Hiện chưa có hạn mức nào; đây là hạn mức đầu tiên: 8000000 VND.');
  });

  it('keeps the list to one line: a cap carries its amounts, the others the sentence alone', () => {
    const inEn = translatorFor('en');
    expect(adsChangeLine({ change: 'write_enable' }, inEn, money)).toBe('Turn on running ads for the org.');
    expect(adsChangeLine(capChange(), inEn, money)).toBe('Set the monthly spend cap of the account Shop. From 5000000 VND to 8000000 VND.');
  });
});

// The Inbox card of such a request: what changes if it is approved, from ads.proposal.change.
describe('the Inbox card of a request about running ads (#2294)', () => {
  const title = 'Đặt hạn mức chi tiêu quảng cáo theo ngày của cả tổ chức: 5000000 VND';
  const card = (change: AdsChange | null, locale: 'en' | 'vi' = 'en') => {
    client.current.setQueryData(['ads', 'proposal', { id: 'p1' }], { change });
    return render(<AdsProposalCard id="p1" title={title} slug="shop" />, locale);
  };

  it('says what changes in one clear sentence, with the cap from its earlier value to the new one and the currency', () => {
    const html = card({ change: 'cap_set', scope: 'org', adAccountId: null, adAccountName: null, period: 'daily', amount: '8000000', currency: 'VND', previous: '5000000', previousCurrency: 'VND' });
    expect(html).toContain(`>${en.inboxDetail.adsChange}<`);
    expect(html).toContain('Set the daily spend cap of the whole org.');
    expect(html).toMatch(/From [^<]*5,000,000[^<]* to [^<]*8,000,000[^<]*\./);
    // The server's own Vietnamese title is not the card's words.
    expect(html).not.toContain('Đặt hạn mức');
  });

  it('words each of the other changes', () => {
    expect(card({ change: 'write_enable' })).toContain(`>${en.ads.change.writeEnable}<`);
    expect(card({ change: 'write_enable' })).toContain(en.ads.change.writeEnableDetail);
    expect(card({ change: 'account_enable', adAccountId: 'a1', adAccountName: 'Shop' })).toContain('Allow running ads on the account Shop.');
    expect(card({ change: 'launches_unblock' })).toContain(`>${en.ads.change.launchesUnblock}<`);
    expect(card({ change: 'cap_set', scope: 'account', adAccountId: 'a1', adAccountName: 'Shop', period: 'monthly', amount: '1.50', currency: 'USD', previous: null, previousCurrency: null })).toContain(
      'Set the monthly spend cap of the account Shop.',
    );
  });

  it('shows the title alone for a request the server could not read', () => {
    const html = card(null);
    expect(html).toContain(`>${title}<`);
    expect(html).not.toContain('<p class="text-base');
    expect(html).not.toContain(en.ads.change.writeEnable);
  });

  it('waits for the answer with a skeleton, never a lone spinner', () => {
    const html = render(<AdsProposalCard id="other" title={title} slug="shop" />);
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('role="status"');
  });

  it('links to the Ads screen of the org and speaks Vietnamese to a reader of Vietnamese', () => {
    const html = card({ change: 'launches_unblock' }, 'vi');
    expect(html).toContain('href="/shop/ads"');
    expect(html).toContain(`>${viMessages.inboxDetail.adsOpenScreen}<`);
    expect(html).toContain(`>${viMessages.inboxDetail.adsChange}<`);
    expect(html).toContain(`>${viMessages.ads.change.launchesUnblock}<`);
  });
});

// The whole plan on the approval card (#3296): every field from the stored plan, the texts as text, the longest cut with an expander.
describe('the whole launch plan on the approval card (#3296)', () => {
  const fmt: AdsPlanFormat = { money: (amount, currency) => `${amount} ${currency}`, date: (day) => day, country: (code) => (code === 'VN' ? 'Vietnam' : code) };
  type Launch = Extract<AdsChange, { change: 'campaign_launch' }>;
  const launch = (over: Partial<Launch['plan']> = {}, rest: Partial<Launch> = {}): Launch => ({
    change: 'campaign_launch',
    draftId: 'd1',
    adAccountId: 'a1',
    adAccountName: 'Shop',
    amount: '700000',
    currency: 'VND',
    days: 7,
    origin: 'human',
    aiFields: [],
    plan: {
      name: 'Cà phê Mộc',
      objective: 'engagement',
      dailyBudget: '100000',
      startOn: '2027-01-02',
      endOn: '2027-01-08',
      targeting: { locations: [{ country: 'VN', region: 'Hà Nội' }, { country: 'US' }], ageMin: 20, ageMax: 45, gender: 'female', interests: ['cà phê', 'bánh ngọt'] },
      linkUrl: 'https://example.com/khai-truong',
      pageConnectionId: null,
      sourcePostId: null,
      mediaFileId: null,
      variants: [
        { headline: 'Chi nhánh mới', primaryText: 'Ghé quán nhé.', callToAction: 'shop_now' },
        { headline: 'Giảm giá', primaryText: 'Hôm nay.', callToAction: 'no_button' },
      ],
      ...over,
    },
    ...rest,
  });

  it('is only there for a campaign launch', () => {
    const inEn = translatorFor('en');
    expect(adsChangePlan({ change: 'write_enable' }, inEn, fmt)).toBeNull();
    expect(adsChangePlan({ change: 'launches_unblock' }, inEn, fmt)).toBeNull();
    expect(adsChangePlan({ change: 'account_enable', adAccountId: 'a1', adAccountName: 'Shop' }, inEn, fmt)).toBeNull();
  });

  it('reads the amount, the objective, the dates, the audience, the placements and each ad, in English', () => {
    const view = adsChangePlan(launch(), translatorFor('en'), fmt)!;
    expect(view.amount).toBe('700000 VND');
    expect(view.spend).toBe('7 days, 100000 VND a day.');
    expect(view.objective).toBe('Engagement');
    expect(view.schedule).toBe('2027-01-02 to 2027-01-08, both days included.');
    expect(view.audience).toEqual({ locations: 'Hà Nội, Vietnam; US', age: '20 to 45', gender: 'Women', interests: 'cà phê, bánh ngọt' });
    expect(view.placements).toBe('Automatic: the platform chooses.');
    expect(view.destination).toEqual({ shown: 'https://example.com/khai-truong', full: null });
    expect(view.ads).toEqual([
      { headline: { shown: 'Chi nhánh mới', full: null }, primaryText: { shown: 'Ghé quán nhé.', full: null }, button: 'Shop now' },
      { headline: { shown: 'Giảm giá', full: null }, primaryText: { shown: 'Hôm nay.', full: null }, button: 'No button' },
    ]);

    const withMedia = adsChangePlan(
      launch({
        mediaFileId: '00000000-0000-4000-8000-000000000001',
        variants: [
          { headline: 'Ad 1', primaryText: 'Body 1', callToAction: 'shop_now', mediaFileId: '00000000-0000-4000-8000-000000000002' },
          { headline: 'Ad 2', primaryText: 'Body 2', callToAction: 'learn_more' },
          { headline: 'Ad 3', primaryText: 'Body 3', callToAction: 'learn_more', mediaFileId: null },
        ],
      }),
      translatorFor('en'),
      fmt,
    )!;
    expect(withMedia.ads[0]?.mediaFileId).toBe('00000000-0000-4000-8000-000000000002');
    expect(withMedia.ads[1]?.mediaFileId).toBe('00000000-0000-4000-8000-000000000001');
    expect(withMedia.ads[2]?.mediaFileId).toBeUndefined();
  });

  it('reads the same plan in Vietnamese', () => {
    const view = adsChangePlan(launch({ objective: 'traffic', targeting: { locations: [{ country: 'VN' }], ageMin: 18, ageMax: 65, gender: 'male', interests: [] } }), translatorFor('vi'), fmt)!;
    expect(view.objective).toBe('Lượt truy cập');
    expect(view.spend).toBe('7 ngày, mỗi ngày 100000 VND.');
    expect(view.schedule).toBe('Từ 2027-01-02 đến 2027-01-08, tính cả hai ngày.');
    expect(view.audience.age).toBe('Từ 18 đến 65');
    expect(view.audience.gender).toBe('Nam');
    expect(view.placements).toBe('Tự động: nền tảng chọn.');
  });

  it('says so when there is no interest, no region and no link (a Messenger plan), and when the audience is everyone', () => {
    const inEn = translatorFor('en');
    const view = adsChangePlan(launch({ objective: 'messenger', linkUrl: null, targeting: { locations: [{ country: 'VN' }], ageMin: 18, ageMax: 65, gender: 'all', interests: [] } }), inEn, fmt)!;
    expect(view.audience).toEqual({ locations: 'Vietnam', age: '18 to 65', gender: 'All', interests: 'None chosen' });
    expect(view.destination).toEqual({ shown: 'A conversation with your Facebook Page', full: null });
    expect(view.objective).toBe('Messages');
    const inVi = adsChangePlan(launch({ linkUrl: null, targeting: { locations: [{ country: 'VN' }], ageMin: 18, ageMax: 65, gender: 'all', interests: [] } }), translatorFor('vi'), fmt)!;
    expect(inVi.audience.interests).toBe('Không chọn');
    expect(inVi.destination.shown).toBe('Cuộc trò chuyện với Trang Facebook của bạn');
  });

  it('keeps the words of the plan the same keys in both languages', () => {
    expect(Object.keys(viMessages.ads.change.plan).sort()).toEqual(Object.keys(en.ads.change.plan).sort());
  });

  it('cuts a long text with the whole kept for the expander, never mid-character, and leaves a short one alone', () => {
    expect(clampText('Ghé quán nhé.')).toEqual({ shown: 'Ghé quán nhé.', full: null });
    const long = 'x'.repeat(ADS_PREVIEW_CHARS + 50);
    const cut = clampText(long);
    expect(cut.full).toBe(long);
    expect(cut.shown).toBe(`${'x'.repeat(ADS_PREVIEW_CHARS)}…`);
    // A text of exactly the limit is not cut; an emoji (two UTF-16 units) is one character.
    expect(clampText('y'.repeat(ADS_PREVIEW_CHARS)).full).toBeNull();
    const emoji = clampText('😀'.repeat(ADS_PREVIEW_CHARS + 1));
    expect(emoji.shown).toBe(`${'😀'.repeat(ADS_PREVIEW_CHARS)}…`);
    expect(emoji.full).toBe('😀'.repeat(ADS_PREVIEW_CHARS + 1));
  });

  it('cuts a text of many short lines at the line limit, so a preview stays short', () => {
    const many = Array.from({ length: 40 }, (_, i) => `dòng ${i}`).join('\n');
    const cut = clampText(many);
    expect(cut.full).toBe(many);
    expect(cut.shown.split('\n')).toHaveLength(ADS_PREVIEW_LINES);
    expect(cut.shown.endsWith('\u2026')).toBe(true);
    expect(clampText('một\nhai\nba\nbốn').full).toBeNull();
    expect(clampText('\n'.repeat(200)).shown.split('\n').length).toBeLessThanOrEqual(ADS_PREVIEW_LINES);
  });

  it('shows the invisible characters as codes too, and leaves the joiners that emoji need', () => {
    expect(visibleBidi('a\u200Bb\u2060c\uFEFFd\u00ADe\u2028f')).toBe('a\u27e8U+200B\u27e9b\u27e8U+2060\u27e9c\u27e8U+FEFF\u27e9d\u27e8U+00AD\u27e9e\u27e8U+2028\u27e9f');
    expect(visibleBidi('x\u{E0067}y')).toBe('x\u27e8U+E0067\u27e9y');
    expect(visibleBidi('👨\u200D👩')).toBe('👨\u200D👩');
  });

  it('shows the characters that reorder text as visible codes instead of applying them', () => {
    expect(visibleBidi('a‮b‬c‏d⁦e')).toBe('a⟨U+202E⟩b⟨U+202C⟩c⟨U+200F⟩d⟨U+2066⟩e');
    expect(visibleBidi('plain')).toBe('plain');
    const view = adsChangePlan(launch({ variants: [{ headline: 'Sale‮3202', primaryText: 'ok‏', callToAction: 'learn_more' }] }), translatorFor('en'), fmt)!;
    expect(view.ads[0]!.headline.shown).toBe('Sale⟨U+202E⟩' + '3202');
    expect(view.ads[0]!.primaryText.shown).toBe('ok⟨U+200F⟩');
    // The title of the card says the name the same way.
    expect(adsChangeText(launch({ name: 'A‮b' }), translatorFor('en'), fmt.money).title).toContain('A⟨U+202E⟩b');
  });
});

describe('the Inbox card of a campaign launch (#3296)', () => {
  const hostile = '<script>alert(1)</script><img src=x onerror=alert(2)> ' + 'dài '.repeat(100) + '‮';
  const change = (over: Record<string, unknown> = {}): AdsChange => ({
    change: 'campaign_launch',
    draftId: 'd1',
    adAccountId: 'a1',
    adAccountName: 'Shop',
    amount: '700000',
    currency: 'VND',
    days: 7,
    origin: 'ai',
    aiFields: ['targeting', 'variants'],
    plan: {
      name: 'Cà phê Mộc',
      objective: 'traffic',
      dailyBudget: '100000',
      startOn: '2027-01-02',
      endOn: '2027-01-08',
      targeting: { locations: [{ country: 'VN' }], ageMin: 20, ageMax: 45, gender: 'all', interests: ['cà phê'] },
      linkUrl: 'https://example.com/khai-truong',
      pageConnectionId: null,
      sourcePostId: null,
      mediaFileId: null,
      variants: [{ headline: 'Chi nhánh mới', primaryText: hostile, callToAction: 'learn_more' }],
    },
    ...over,
  } as AdsChange);
  const card = (c: AdsChange, locale: 'en' | 'vi' = 'en') => {
    client.current.setQueryData(['ads', 'proposal', { id: 'p1' }], { change: c });
    return render(<AdsProposalCard id="p1" title="t" slug="shop" />, locale);
  };

  it('lists the objective, the dates, the audience, the placements and each ad text, with the largest amount first and loudest', () => {
    const html = card(change());
    expect(html).toContain(`>${en.ads.change.plan.title}<`);
    for (const label of ['objective', 'schedule', 'location', 'age', 'gender', 'interests', 'placements', 'destination']) {
      expect(html, label).toContain(`>${en.ads.change.plan[label as 'objective']}<`);
    }
    expect(html).toContain('>Traffic<');
    expect(html).toContain('Chi nhánh mới');
    expect(html).toContain('https://example.com/khai-truong');
    expect(html).toContain('>Button: Learn more<');
    // The amount is the first thing in the card and the biggest type on it.
    const amountAt = html.indexOf('data-testid="ads-plan-amount"');
    expect(amountAt).toBeGreaterThan(-1);
    expect(amountAt).toBeLessThan(html.indexOf('Approve the plan of the campaign'));
    expect(amountAt).toBeLessThan(html.indexOf('data-testid="ads-plan"'));
    expect(html).toMatch(/text-2xl font-bold[^>]*>[^<]*700,000/);
    // The AI coworker's marker is still there, from the stored fields: the card computes nothing.
    expect(html).toContain('Drafted by the AI coworker: the audience, the texts.');
  });

  it('shows hostile ad text as text: escaped, cut with an expander, its direction controls visible, the link not a link', () => {
    const html = card(change());
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('‮');
    expect(visibleBidi(hostile)).toContain('⟨U+202E⟩');
    expect(html).toContain('data-slot="disclosure-card"');
    expect(html).toContain(`>${en.ads.change.plan.showAll}<`);
    expect(html).not.toContain('href="https://example.com');
    // The part before the expander is cut; the whole is behind the closed DisclosureCard.
    const shown = html.split('data-slot="disclosure-card"')[0]!;
    expect(shown).not.toContain('⟨U+202E⟩');
  });

  it('has no expander for texts that fit', () => {
    const html = card(change({ plan: { ...(change() as Extract<AdsChange, { change: 'campaign_launch' }>).plan, variants: [{ headline: 'Ngắn', primaryText: 'Gọn.', callToAction: 'sign_up' }] } }));
    expect(html).not.toContain('data-slot="disclosure-card"');
    expect(html).toContain('Gọn.');
  });

  it('speaks Vietnamese to a reader of Vietnamese', () => {
    const html = card(change(), 'vi');
    expect(html).toContain(`>${viMessages.ads.change.plan.title}<`);
    expect(html).toContain(`>${viMessages.ads.change.plan.maxSpend}<`);
    expect(html).toContain(`>${viMessages.ads.change.plan.placements}<`);
    expect(html).toContain(viMessages.ads.change.plan.placementsAutomatic);
  });

  // #3344: a Messenger plan names the Page the chat opens with, from the name the server read; without one the card keeps its general words.
  describe('the Page of a Messenger plan (#3344)', () => {
    const base = (change() as Extract<AdsChange, { change: 'campaign_launch' }>).plan;
    const messenger = (over: Record<string, unknown> = {}) => change({ plan: { ...base, objective: 'messenger', linkUrl: null, pageConnectionId: 'c1', variants: [{ headline: 'Nhắn cho quán', primaryText: 'Hỏi gì cũng được.', callToAction: 'send_message' }] }, ...over });

    it('names the Page, in English and in Vietnamese', () => {
      const html = card(messenger({ pageName: 'Cà phê Mộc Quận 1' }));
      expect(html).toContain('A conversation with your Facebook Page “Cà phê Mộc Quận 1”');
      const vi = card(messenger({ pageName: 'Cà phê Mộc Quận 1' }), 'vi');
      expect(vi).toContain('Cuộc trò chuyện với Trang Facebook “Cà phê Mộc Quận 1” của bạn');
    });

    it('keeps the general words without a name: an older answer, or a Page no longer connected', () => {
      for (const over of [{}, { pageName: null }, { pageName: '' }, { pageName: '   ' }]) {
        const html = card(messenger(over));
        expect(html, JSON.stringify(over)).toContain(`>${en.ads.change.plan.messenger}<`);
        expect(html).not.toContain('Facebook Page “');
      }
      expect(card(messenger({ pageName: null }), 'vi')).toContain(`>${viMessages.ads.change.plan.messenger}<`);
    });

    it('shows a hostile Page name as text: escaped, its direction controls visible', () => {
      const html = card(messenger({ pageName: '<img src=x onerror=alert(1)>Quán\u202eA' }));
      expect(html).not.toContain('<img');
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;Quán⟨U+202E⟩A');
      expect(html).not.toContain('\u202e');
    });

    it('never names a Page for a plan with a link, which leads to the link', () => {
      const html = card(change({ pageName: 'Cà phê Mộc' }));
      expect(html).toContain('https://example.com/khai-truong');
      expect(html).not.toContain('Facebook Page “');
    });
  });

  // #3675: a deployment with no launch writer (ADS_LIVE_LAUNCH off) holds the amount and creates nothing, so the card must not promise a launch.
  describe('on a server that cannot launch (#3675)', () => {
    const asked = (canLaunch: boolean | null, locale: 'en' | 'vi' = 'en') => {
      client.current.setQueryData(['ads', 'proposal', { id: 'p1' }], { change: change(), canLaunch });
      return render(<AdsProposalCard id="p1" title="t" slug="shop" />, locale);
    };

    it('says plainly that approving holds the amount and does not create the campaign, and promises no launch', () => {
      const html = asked(false);
      expect(html).toContain('data-testid="ads-no-launcher"');
      expect(html).toContain(en.inboxDetail.adsNoLauncher);
      expect(html).toContain('This server has not turned on running real ads, so the campaign is not created');
      expect(html).not.toContain('Ludy holds');
      expect(html).not.toContain('creates the campaign at the ad platform paused');
      expect(html).toContain('If this server turns on running real ads later');
      const vi = asked(false, 'vi');
      expect(vi).toContain(viMessages.inboxDetail.adsNoLauncher);
      expect(vi).toContain('chưa tạo chiến dịch');
      expect(vi).not.toContain('tạo chiến dịch trên nền tảng quảng cáo ở trạng thái tạm dừng');
    });

    it('keeps the promise of a launch where the server can launch, and where it does not say', () => {
      for (const answer of [true, null]) {
        const html = asked(answer);
        expect(html).not.toContain('data-testid="ads-no-launcher"');
        expect(html).toContain('switches it on by itself from the start date');
      }
      // An older answer without the field reads as unknown, never as "cannot".
      client.current.setQueryData(['ads', 'proposal', { id: 'p1' }], { change: change() });
      expect(render(<AdsProposalCard id="p1" title="t" slug="shop" />)).not.toContain('data-testid="ads-no-launcher"');
    });

    it('says nothing about launching on a request that launches nothing', () => {
      client.current.setQueryData(['ads', 'proposal', { id: 'p1' }], { change: { change: 'write_enable' }, canLaunch: null });
      expect(render(<AdsProposalCard id="p1" title="t" slug="shop" />)).not.toContain('data-testid="ads-no-launcher"');
    });
  });

  it('adds no plan to a change that has none', () => {
    const html = card({ change: 'write_enable' });
    expect(html).not.toContain('data-testid="ads-plan"');
    expect(html).not.toContain('ads-plan-amount');
  });
});

describe('the header of an ad account', () => {
  const header = (acc: AdAccountView, canRefresh = true) => render(<AccountHeader account={acc} canRefresh={canRefresh} onRequested={() => undefined} />);
  const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
  const anHourAgo = () => new Date(Date.now() - 3_600_000).toISOString();

  it('says an account only reads when its connection can do nothing more, and says when it can do more than read ad reports', () => {
    const quiet = header(account({ provider: 'meta_ads' }));
    expect(quiet).not.toContain('can do more than read');
    expect(quiet).toContain(filled(en.ads.readOnly).split(':')[0]!);
    expect(quiet).toContain('data-slot="info-popover-trigger"');
    expect(quiet).not.toContain(en.ads.canRunAds.split(':')[0]!);
    const html = header(account({ provider: 'meta_ads', extraScopes: ['pages_manage_posts', 'pages_show_list'] }));
    expect(html).toContain('beyond reading ad reports');
    // The raw permission names are not shown to the owner (#3641); how many there are is.
    expect(html).toContain('2 permissions');
    expect(html).not.toContain('pages_manage_posts');
    // The note about extra permissions takes the place of the read-only line, not its company.
    expect(html).not.toContain(filled(en.ads.readOnly).split(':')[0]!);
  });

  it('says an account can run ads when it has a live connection that can change campaigns, in place of the read-only line', () => {
    const html = header(account({ provider: 'meta_ads', writeConnectionStatus: 'active', canRunAds: true }));
    expect(html).toContain(en.ads.canRunAds.split(':')[0]!);
    expect(html).toContain('data-slot="info-popover-trigger"');
    expect(html).not.toContain(filled(en.ads.readOnly).split(':')[0]!);
    expect(html).not.toContain('can do more than read');
    // The same line wins over the note about extra permissions: the account's own connection is what can change campaigns.
    expect(header(account({ provider: 'meta_ads', canRunAds: true, extraScopes: ['pages_show_list'] }))).not.toContain('can do more than read');
    // A connection that stopped can run nothing: the account reads only.
    const stopped = header(account({ provider: 'meta_ads', writeConnectionStatus: 'expired', canRunAds: false }));
    expect(stopped).toContain(filled(en.ads.readOnly).split(':')[0]!);
    expect(stopped).not.toContain(en.ads.canRunAds.split(':')[0]!);
  });

  it('says the same two lines in Vietnamese', () => {
    expect(render(<AccountHeader account={account({ provider: 'meta_ads' })} canRefresh onRequested={() => undefined} />, 'vi')).toContain(
      filled(viMessages.ads.readOnly).split(':')[0]!,
    );
    expect(render(<AccountHeader account={account({ provider: 'meta_ads', canRunAds: true })} canRefresh onRequested={() => undefined} />, 'vi')).toContain(
      viMessages.ads.canRunAds.split(':')[0]!,
    );
  });

  it('says the sandbox figures are made up, how far they run, and offers a refresh to those who may ask', () => {
    const html = header(account());
    expect(html).toContain('>Quảng cáo cửa hàng<');
    expect(html).toContain(`>${en.ads.sandboxBadge}<`);
    expect(html).toContain('Figures are up to date through');
    expect(buttonBefore(html, en.ads.refresh)).toBeDefined();
    expect(buttonBefore(html, en.ads.refresh)).not.toContain('disabled=""');
    expect(html).not.toContain(en.ads.refreshHold.replace(' {when}', ''));
  });

  it('shows a small Meta badge, not the sandbox one, for a Meta ad account, with its currency and time zone', () => {
    const html = header(account({ provider: 'meta_ads', name: 'Meta cửa hàng' }));
    expect(html).toContain('>Meta<');
    expect(html).not.toContain(en.ads.sandboxBadge);
    expect(html).toContain('Currency VND, Vietnam time (UTC+7)');
  });

  it('shows no platform badge for the sandbox other than its own', () => {
    expect(header(account())).not.toContain('>Meta<');
  });

  it('offers no refresh to a viewer', () => {
    const html = header(account(), false);
    expect(buttonBefore(html, en.ads.refresh)).toBeUndefined();
    expect(html).toContain('data-slot="info-popover-trigger"');
  });

  it('holds Refresh back while the platform limits the account, with the time beside it, and gives it back when that has passed', () => {
    const held = header(account({ nextRunAt: inAnHour(), lastErrorKind: 'rate_limited' }));
    expect(buttonBefore(held, en.ads.refresh)).toContain('disabled=""');
    expect(buttonBefore(held, en.ads.refresh)).toContain('aria-describedby=');
    expect(held).toContain('Refresh paused until');
    expect(held).toContain(en.ads.errors.rate_limited);
    const over = header(account({ nextRunAt: anHourAgo() }));
    expect(buttonBefore(over, en.ads.refresh)).not.toContain('disabled=""');
    expect(over).not.toContain('Refresh paused until');
  });

  it('shows a disconnected account quietly, with its figures as stored and nothing that claims it is live', () => {
    // It had failed and had a try planned before it was disconnected: neither is said.
    const html = header(account({ connectionStatus: 'revoked', lastErrorKind: 'transient', nextRunAt: inAnHour() }));
    expect(html).toContain(`>${en.ads.connection.revoked}<`);
    expect(html).toContain(en.ads.connectionHint.revoked);
    expect(html).toContain('Stored figures run through');
    expect(buttonBefore(html, en.ads.refresh)).toContain('disabled=""');
    expect(html).not.toContain('up to date');
    expect(html).not.toContain(en.ads.errors.transient);
    expect(html).not.toContain(en.ads.errors.keptFigures);
    expect(html).not.toContain('Next update');
    expect(html).not.toContain('Refresh paused until');
    // Quiet, not a warning: the warning color is for an expired connection or one in trouble.
    expect(html).not.toContain('text-warning');
  });

  it.each(['expired', 'error'] as const)('says an %s connection is not updated, who can fix it, and cannot be refreshed', (connectionStatus) => {
    const html = header(account({ connectionStatus }));
    expect(html).toContain(`>${en.ads.connection[connectionStatus]}<`);
    expect(html).toContain(en.ads.connectionHint[connectionStatus]);
    expect(buttonBefore(html, en.ads.refresh)).toContain('disabled=""');
    expect(html).not.toContain('up to date');
  });

  it('asks an owner or admin to connect an expired account again', () => {
    expect(header(account({ connectionStatus: 'expired' }))).toContain('An owner or admin must connect the account again');
    expect(render(<AccountHeader account={account({ connectionStatus: 'expired' })} canRefresh onRequested={() => undefined} />, 'vi')).toContain(
      'Chủ sở hữu hoặc quản trị viên cần kết nối lại tài khoản',
    );
  });

  it('says in words why an update failed, for an account that is live', () => {
    const html = header(account({ lastErrorKind: 'token_expired' }));
    expect(html).toContain(en.ads.errors.token_expired);
    expect(html).toContain('data-slot="info-popover-trigger"');
  });
});

describe('the totals of a period', () => {
  const totals = (s: AdsSummary, canManage = true) => render(<Totals summary={s} currency="VND" canManage={canManage} />);

  // #3641 (AD-6): the figures say their own period and currency.
  it('is headed with its own period, its dates and its currency', () => {
    const html = render(<Totals summary={summary()} currency="VND" canManage period={{ kind: 'last3Months', from: '2026-08-01', to: '2026-10-31' }} />);
    expect(html).toMatch(/Totals, [^<(]*\([^)]*to[^)]*\), VND/);
    expect(html).toContain('VND');
    const vi = render(<Totals summary={summary()} currency="VND" canManage period={{ kind: 'last3Months', from: '2026-08-01', to: '2026-10-31' }} />, 'vi');
    expect(vi).toMatch(/Tổng cộng, [^<(]*\([^)]*đến[^)]*\), VND/);
    // Without a period it is headed as before.
    expect(totals(summary())).toContain('>Totals<');
  });

  it('shows spend, impressions, clicks, the results of the chosen kind and the cost per result', () => {
    const html = totals(summary());
    for (const label of [en.ads.totals.spend, en.ads.totals.impressions, en.ads.totals.clicks, en.ads.totals.results, en.ads.totals.costPerResult]) expect(html).toContain(`>${label}<`);
    expect(html).toMatch(/3[.,]000[.,]000/);
    expect(html).toMatch(/150[.,]000/);
    expect(html).toContain('>Purchases<');
    expect(html).not.toContain(en.ads.chooseResultKind);
  });

  it('says there is no result yet, instead of a cost of zero', () => {
    const html = totals(summary({ total: metric({ results: '0', costPerResult: null }) }));
    expect(html).toContain(en.ads.noResultsYet);
    expect(html).toContain('>-<');
  });

  it('asks an owner or admin to choose a result kind, in place of results and cost per result', () => {
    const html = totals(summary({ resultKind: null, total: metric({ results: null, costPerResult: null }) }));
    expect(html).toContain(en.ads.chooseResultKind);
    expect(html).toContain(`>${en.ads.chooseResultKindAction}<`);
    expect(html).not.toContain(`>${en.ads.totals.costPerResult}<`);
    expect(html).toContain(`>${en.ads.totals.spend}<`);
  });

  it('tells a member or viewer who chooses it, with nothing to press', () => {
    const html = totals(summary({ resultKind: null, total: metric({ results: null, costPerResult: null }) }), false);
    expect(html).toContain(en.ads.chooseResultKindOther);
    expect(html).not.toContain('<button');
  });

  it('explains the terms and says nothing is converted', () => {
    expect(totals(summary())).toContain(en.ads.howToRead);
  });
});

describe('the tables of a period', () => {
  const tables = (s: AdsSummary, defaultTab: 'campaigns' | 'days' | 'months' = 'campaigns') => render(<Breakdowns summary={s} currency="VND" defaultTab={defaultTab} />);

  it('lists the months, the campaigns and the days across tabs, a day not final yet marked in words', () => {
    const campaignsHtml = tables(summary(), 'campaigns');
    expect(campaignsHtml).toContain('data-testid="ads-breakdowns-tabs"');
    expect(campaignsHtml).toContain(`>${en.ads.campaignsTitle}<`);
    expect(campaignsHtml).toContain(`>${en.ads.daysTitle}<`);
    expect(campaignsHtml).toContain(`>${en.ads.monthsTitle}<`);
    expect(campaignsHtml).toContain('Khuyến mãi tháng 11');

    const monthsHtml = tables(summary(), 'months');
    expect(monthsHtml).toContain('>11/2026<');

    const daysHtml = tables(summary(), 'days');
    expect(daysHtml).toContain('01/11/2026');
    expect(daysHtml).toContain('02/11/2026');
    // Only 2 November is not final.
    expect(daysHtml.match(new RegExp(`>${en.ads.notFinal}<`, 'g'))).toHaveLength(1);
    // Reach is a column of the days only; one without it shows a dash.
    expect(daysHtml.match(new RegExp(`>${en.ads.columns.reach}<`, 'g'))).toHaveLength(1);
    expect(daysHtml).toContain('>-<');
  });

  it('has the results columns in each of the three tables when a result kind is chosen', () => {
    for (const tab of ['months', 'campaigns', 'days'] as const) {
      const html = tables(summary(), tab);
      expect(html.match(new RegExp(`>${en.ads.columns.results}<`, 'g')), tab).toHaveLength(1);
      expect(html.match(new RegExp(`>${en.ads.columns.costPerResult}<`, 'g')), tab).toHaveLength(1);
    }
  });

  it('puts the results and their cost right after spend, so a phone that scrolls sideways does not hide them (AD-12)', () => {
    const headOf = (tab: 'months' | 'campaigns' | 'days') => {
      const html = tables(summary(), tab);
      const match = /<thead[^>]*>[\s\S]*?<\/thead>/.exec(html);
      return match ? [...match[0].matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((h) => h[1]) : [];
    };
    const c = en.ads.columns;
    expect(headOf('months')).toEqual([c.month, c.spend, c.results, c.costPerResult, c.impressions, c.clicks]);
    expect(headOf('campaigns')).toEqual([c.campaign, c.spend, c.results, c.costPerResult, c.impressions, c.clicks]);
    expect(headOf('days')).toEqual([c.day, c.spend, c.results, c.costPerResult, c.impressions, c.clicks, c.reach]);
  });

  it('leaves the results columns out when no result kind is chosen', () => {
    const none = metric({ results: null, costPerResult: null });
    const html = tables(
      summary({
        resultKind: null,
        total: none,
        months: [{ month: '2026-11', ...none }],
        campaigns: [{ externalObjectId: 'c1', name: 'Khuyến mãi tháng 11', ...none }],
        days: [{ day: '2026-11-01', ...none, reach: 9000, settled: true }],
      }),
    );
    expect(html).not.toContain(`>${en.ads.columns.results}<`);
    expect(html).not.toContain(`>${en.ads.columns.costPerResult}<`);
    expect(html).toContain(`>${en.ads.columns.spend}<`);
  });

  it('says when the platform reported no campaign in the period', () => {
    expect(tables(summary({ campaigns: [] }), 'campaigns')).toContain(en.ads.campaignsEmpty);
  });

  it('writes no tax figure and offers no way to change a campaign', () => {
    const html = tables(summary(), 'campaigns');
    expect(html).not.toMatch(/VAT|GTGT/);
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
  });
});

describe('the books strip', () => {
  const months = [
    { month: '2026-09', spend: '12000000' },
    { month: '2026-10', spend: '0' },
    { month: '2026-11', spend: '2000000' },
  ];
  // The ledger of the expense account as ledger.account answers: the lines of the month (a debit against 331, a credit
  // against 111 when given, and any more), whose debits less credits the strip adds up itself.
  type Line = { debit: string; credit: string; counterAccounts: string[]; reversal: boolean };
  const row = (debit: string, credit: string, counterAccounts: string[]): Line => ({ debit, credit, counterAccounts, reversal: false });
  const ledger = (debit: string, credit = '0.0000', more: Line[] = []) => ({
    account: { code: '6421', name: 'Chi phí bán hàng' },
    opening: '0',
    lines: [row(debit, '0.0000', ['331']), ...(credit === '0.0000' ? [] : [row('0.0000', credit, ['111'])]), ...more],
    debit,
    credit,
    closing: debit,
  });
  const strip = (acc: Pick<AdAccountView, 'id' | 'currency' | 'expenseAccountCode' | 'legalEntityId' | 'provider'>, seeds: Record<string, ReturnType<typeof ledger>> = {}, financeOn = true, list = months, todayMonth = '2026-11', shellEntityId: string | undefined = acc.legalEntityId) => {
    for (const [period, data] of Object.entries(seeds)) {
      client.current.setQueryData(['ledger', 'account', { period, accountCode: acc.expenseAccountCode, legalEntityId: acc.legalEntityId }], data);
    }
    return render(<AdsBooksStrip account={acc} slug="acme" months={list} todayMonth={todayMonth} financeOn={financeOn} shellEntityId={shellEntityId} />);
  };
  const vnd = { id: 'a1', currency: 'VND', expenseAccountCode: '6421', legalEntityId: 'e1', provider: 'sandbox_ads' };

  it('draws nothing where the finance module is not installed', () => {
    expect(strip(vnd, {}, false)).toBe('');
  });

  it('asks for an expense account first, and compares nothing without one', () => {
    const html = strip({ ...vnd, expenseAccountCode: null });
    expect(html).toContain(`>${en.ads.books.title}<`);
    expect(html).toContain(en.ads.books.noCode);
    expect(html).not.toContain('<table');
  });

  it('does not put a foreign currency beside the books in dong, and says why', () => {
    const html = strip({ ...vnd, currency: 'USD' });
    expect(html).toContain(en.ads.books.notVnd.replace('{currency}', 'USD'));
    expect(html).not.toContain('<table');
  });

  it('shows, per month with spend, the platform, the books and the exact difference, and leaves out a month with no spend', () => {
    const html = strip(vnd, { '2026-09': ledger('11500000.0000'), '2026-11': ledger('2300000.0000', '100000.0000') });
    expect(html).toContain(`>${en.ads.books.title}<`);
    for (const head of [en.ads.columns.month, en.ads.books.platform, en.ads.books.inBooks, en.ads.books.difference]) expect(html).toContain(`>${head}<`);
    expect(html).toContain('6421 Chi phí bán hàng');
    expect(html).toContain('09/2026');
    expect(html).toContain('11/2026');
    expect(html).not.toContain('10/2026');
    // September: 12,000,000 on the platform against 11,500,000 in the books is 500,000 more.
    expect(html).toMatch(/12[.,]000[.,]000/);
    expect(html).toMatch(/11[.,]500[.,]000/);
    expect(html).toMatch(/500[.,]000/);
    // November: 2,000,000 against 2,300,000 debit less 100,000 credit, which is 2,200,000: 200,000 less.
    expect(html).toMatch(/2[.,]200[.,]000/);
    expect(html).toMatch(/-200[.,]000|-₫200[.,]000|₫-200[.,]000/);
    // The month that is still open says so, and the difference is shown, not explained away.
    expect(html.match(new RegExp(`>${en.ads.books.monthOpen}<`, 'g'))).toHaveLength(1);
    expect(html).toContain('only shows the difference');
  });

  it('leaves the year closing out of December, so the books hold the month and not the month less the year', () => {
    // December's spend is 4,000,000 and the books hold exactly that; the closing entry of 31 December credits the whole
    // year's 40,000,000 against 911, which is not December's expense.
    const html = strip(
      vnd,
      { '2026-12': ledger('4000000.0000', '0.0000', [row('0.0000', '40000000.0000', ['911'])]) },
      true,
      [{ month: '2026-12', spend: '4000000' }],
      '2027-01',
    );
    expect(html).toContain('12/2026');
    expect(html).toMatch(/4[.,]000[.,]000/);
    // Counted with the closing line the books would read -36,000,000 and the difference 40,000,000.
    expect(html).not.toMatch(/36[.,]000[.,]000/);
    expect(html).not.toMatch(/40[.,]000[.,]000/);
    expect(html).toContain('year-end closing entry to account 911 is left out');
    expect(html).not.toContain(`>${en.ads.books.monthOpen}<`);
  });

  it('waits for the ledger with a skeleton and does not draw a half-filled table', () => {
    const html = strip(vnd);
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain(`>${en.ads.books.platform}<`);
  });

  // The documents beside the months (slice D1): finance.documents.list for the days of the months with spend, in the
  // account's legal entity. September and November have spend, October has none.
  describe('the documents column', () => {
    const doc = (partyName: string, issueDate: string, over: Record<string, unknown> = {}) => ({
      id: `d-${partyName}-${issueDate}`,
      direction: 'purchase',
      partyId: 'p1',
      partyName,
      series: 'C26TAA',
      number: '1',
      issueDate,
      subtotal: '100',
      vatAmount: '0',
      total: '100',
      journalEntryId: null,
      sourceFileId: null,
      voided: null,
      replacesDocumentId: null,
      foreign: null,
      corrects: null,
      correctedBy: [],
      ...over,
    });
    const seeded = { '2026-09': ledger('12000000.0000'), '2026-11': ledger('2000000.0000') };
    const seedDocuments = (list: readonly unknown[], legalEntityId = 'e1') => {
      client.current.setQueryData(['documents', 'list', { legalEntityId, from: '2026-09-01', to: '2026-11-30' }], list);
    };

    it('shows how many documents of the platform each month has, and the way to the Inbox for a month with none', () => {
      seedDocuments([doc('Sandbox Ads Pte. Ltd.', '2026-09-30'), doc('SANDBOX ADS', '2026-10-05')]);
      const html = strip(vnd, seeded);
      expect(html).toContain(`>${en.ads.books.documents}<`);
      // September has one document, and October (a document but no spend) is not listed.
      expect(html).toContain('1 document');
      expect(html).not.toContain('10/2026');
      // November has spend and no document: said in words, with the way to upload one.
      expect(html).toContain(`>${en.ads.books.documentMissing}<`);
      expect(html).toContain(`href="/acme/inbox">${en.ads.books.documentUpload}<`);
      expect(html.match(new RegExp(`>${en.ads.books.documentMissing}<`, 'g'))).toHaveLength(1);
      expect(html).toContain('never writes a document or posts an entry');
    });

    it('does not count a seller of another name, a sale, or a voided document', () => {
      seedDocuments([
        doc('Công ty Văn phòng phẩm', '2026-09-03'),
        doc('Sandbox Ads', '2026-09-04', { direction: 'sale' }),
        doc('Sandbox Ads', '2026-09-05', { voided: { reversalEntryId: 'r1', reason: 'sai', voidedAt: '2026-09-06T00:00:00.000Z' } }),
        doc('Sandbox Ads', '2026-11-02'),
      ]);
      const html = strip(vnd, seeded);
      expect(html.match(new RegExp(`>${en.ads.books.documentMissing}<`, 'g'))).toHaveLength(1);
      expect(html).toContain('1 document');
    });

    it('counts several documents in the plural', () => {
      seedDocuments([doc('Sandbox Ads', '2026-09-03'), doc('Sandbox Ads', '2026-09-20', { number: '2' }), doc('Sandbox Ads', '2026-11-02')]);
      expect(strip(vnd, seeded)).toContain('2 documents');
    });

    it('says it is checking while the documents load, and marks no month as missing yet', () => {
      client.current.removeQueries({ queryKey: ['documents', 'list'] });
      const html = strip(vnd, seeded);
      expect(html).toContain(en.ads.books.documentsChecking);
      expect(html).not.toContain(en.ads.books.documentMissing);
    });

    it('marks no month as missing from a full page of documents, which may have left some out, and says so', () => {
      seedDocuments(Array.from({ length: 1000 }, (_, i) => doc('Công ty khác', '2026-10-01', { id: `x${i}` })));
      const html = strip(vnd, seeded);
      expect(html).not.toContain(en.ads.books.documentMissing);
      expect(html).toContain(en.ads.books.documentsTooMany);
    });

    it('follows the account’s legal entity: another entity’s documents are another answer', () => {
      seedDocuments([doc('Sandbox Ads', '2026-09-03'), doc('Sandbox Ads', '2026-11-03')], 'e2');
      client.current.removeQueries({ queryKey: ['documents', 'list', { legalEntityId: 'e1', from: '2026-09-01', to: '2026-11-30' }] });
      expect(strip(vnd, seeded)).toContain(en.ads.books.documentsChecking);
      expect(strip({ ...vnd, legalEntityId: 'e2' }, { ...seeded })).toContain('1 document');
    });

    it('leaves the column out for a platform the app has no seller names for, and where the strip does not compare', () => {
      client.current.removeQueries({ queryKey: ['documents', 'list'] });
      const other = strip({ ...vnd, provider: 'other_ads' }, seeded);
      expect(other).toContain(`>${en.ads.books.difference}<`);
      expect(other).not.toContain(`>${en.ads.books.documents}<`);
      expect(strip({ ...vnd, expenseAccountCode: null })).not.toContain(en.ads.books.documents);
      expect(strip({ ...vnd, currency: 'USD' })).not.toContain(en.ads.books.documents);
      expect(strip(vnd, {}, false)).toBe('');
    });

    it('has the same words in Vietnamese and writes no tax figure', () => {
      seedDocuments([doc('Sandbox Ads', '2026-09-30')]);
      strip(vnd, seeded);
      const html = render(<AdsBooksStrip account={vnd} slug="acme" months={months} todayMonth="2026-11" financeOn shellEntityId="e1" />, 'vi');
      expect(html).toContain(`>${viMessages.ads.books.documents}<`);
      expect(html).toContain('1 chứng từ');
      expect(html).toContain(`>${viMessages.ads.books.documentMissing}<`);
      expect(html).not.toMatch(/VAT|GTGT/);
      expect(Object.keys(viMessages.ads.books).sort()).toEqual(Object.keys(en.ads.books).sort());
    });
  });
  // The bank and card lines that paid the platform (slice D2): finance.bank.platform_lines for the days of the months with
  // spend, in the account's legal entity. September and November have spend, October has none.
  describe('the bank and card lines', () => {
    const bankLine = (id: string, date: string, description: string, amount: string, bankAccount = '1121') => ({ id, bankAccount, date, description, amount, state: { status: 'open' } });
    const seeded = { '2026-09': ledger('12000000.0000'), '2026-11': ledger('2000000.0000') };
    const bankKey = (legalEntityId = 'e1', terms: string[] = ['Sandbox Ads']) => ['bank', 'platformLines', { legalEntityId, from: '2026-09-01', to: '2026-11-30', terms }];
    const seedLines = (lines: readonly unknown[], truncated = false, legalEntityId = 'e1') => {
      client.current.setQueryData(bankKey(legalEntityId), { from: '2026-09-01', to: '2026-11-30', lines, truncated });
    };
    const reset = () => client.current.removeQueries({ queryKey: ['bank', 'platformLines'] });

    it('lists each month’s lines with their date, account, amount and a link to the bank screen, and their total beside the spend', () => {
      seedLines([bankLine('b1', '2026-09-30', 'SANDBOX ADS 1234 CARD', '-3000000'), bankLine('b2', '2026-09-02', 'Sandbox Ads Pte', '-1000000'), bankLine('b3', '2026-10-05', 'Sandbox Ads', '-400000')]);
      const html = strip(vnd, seeded);
      expect(html).toContain(`>${en.ads.bankLines.title}<`);
      // September: two lines paid 4,000,000 against the 12,000,000 the platform reports.
      expect(html).toMatch(/2 lines, paid[^<]*4[.,]000[.,]000/);
      expect(html).toMatch(/The platform reports[^<]*12[.,]000[.,]000/);
      const expanded = render(<AdsBankLines account={vnd} slug="acme" rows={months.filter((m) => m.spend !== '0')} shellEntityId="e1" defaultOpen />);
      expect(expanded).toContain('>SANDBOX ADS 1234 CARD<');
      expect(expanded).toContain('href="/acme/bank"');
      // October has a line and no spend, so it is not listed; November has spend and no line, and says so.
      expect(expanded).not.toContain('>Sandbox Ads<');
      expect(html.match(new RegExp(`>${en.ads.bankLines.none}<`, 'g'))).toHaveLength(1);
      expect(html).toContain('never categorizes, matches or posts one');
    });

    it('nets a refund in the month’s total', () => {
      seedLines([bankLine('b1', '2026-09-03', 'Sandbox Ads', '-500000'), bankLine('b2', '2026-09-10', 'Sandbox Ads refund', '100000')]);
      expect(strip(vnd, seeded)).toMatch(/2 lines, paid[^<]*400[.,]000/);
    });

    it('says it is looking while the lines load, and marks no month as having none yet', () => {
      reset();
      const html = strip(vnd, seeded);
      expect(html).toContain(en.ads.bankLines.checking);
      expect(html).not.toContain(en.ads.bankLines.none);
    });

    it('marks no month as having none from a full page of lines, which may have left some out, and says so', () => {
      seedLines([], true);
      const html = strip(vnd, seeded);
      expect(html).not.toContain(`>${en.ads.bankLines.none}<`);
      expect(html).toContain('More than 500 lines name the platform');
    });

    it('does not present the total of a cut-off page as the month’s: it says at least, and puts nothing beside the spend', () => {
      seedLines([bankLine('b1', '2026-09-03', 'Sandbox Ads', '-500000'), bankLine('b2', '2026-09-04', 'Sandbox Ads', '-500000')], true);
      const html = strip(vnd, seeded);
      expect(html).toMatch(/2 lines found, at least[^<]*1[.,]000[.,]000 paid/);
      expect(html).not.toContain('The platform reports');
      expect(html).not.toMatch(/2 lines, paid/);
      expect(html).toContain('total of the oldest month may be incomplete');
    });

    it('opens the bank screen on a line only when the shell has chosen the account’s own legal entity', () => {
      seedLines([bankLine('b1', '2026-09-03', 'Sandbox Ads', '-500000')]);
      const own = render(<AdsBankLines account={vnd} slug="acme" rows={months} shellEntityId="e1" defaultOpen />);
      expect(own).toContain('href="/acme/bank"');
      expect(own).not.toContain(en.ads.bankLines.otherEntity);
      // Another entity chosen, or none chosen yet (the list is still loading): no link, the description stays.
      const elsewhere = render(<AdsBankLines account={vnd} slug="acme" rows={months} shellEntityId="e2" defaultOpen />);
      const unchosen = render(<AdsBankLines account={vnd} slug="acme" rows={months} shellEntityId={undefined} defaultOpen />);
      for (const other of [elsewhere, unchosen]) {
        expect(other).not.toContain('href="/acme/bank"');
        expect(other).toContain('>Sandbox Ads<');
        expect(other).toContain(en.ads.bankLines.otherEntity);
      }
    });

    it('lists the lines of an account in dollars with their total in dong, and puts no figure beside them and shows no difference', () => {
      seedLines([bankLine('b1', '2026-09-03', 'Sandbox Ads', '-2500000')]);
      const html = strip({ ...vnd, currency: 'USD' }, seeded);
      expect(html).toContain(`>${en.ads.bankLines.title}<`);
      expect(html).toMatch(/1 line, paid[^<]*2[.,]500[.,]000/);
      expect(html).toContain('the exchange rate and the card’s fee make the two figures differ');
      expect(html).not.toContain('The platform reports');
      expect(html).not.toContain('<table');
      expect(html).not.toContain(`>${en.ads.books.difference}<`);
    });

    it('follows the account’s legal entity', () => {
      reset();
      seedLines([bankLine('b1', '2026-09-03', 'Sandbox Ads', '-2500000')], false, 'e2');
      expect(strip(vnd, seeded)).toContain(en.ads.bankLines.checking);
      expect(strip({ ...vnd, legalEntityId: 'e2' }, seeded)).toContain('1 line, paid');
    });

    it('leaves the section out where the strip does not compare, for a platform with no names, and where finance is off', () => {
      reset();
      expect(strip({ ...vnd, provider: 'other_ads' }, seeded)).not.toContain(en.ads.bankLines.title);
      expect(strip({ ...vnd, expenseAccountCode: null })).not.toContain(en.ads.bankLines.title);
      expect(strip(vnd, {}, false)).toBe('');
    });

    it('has the same words in Vietnamese, in the same keys, and writes no tax figure', () => {
      seedLines([bankLine('b1', '2026-09-03', 'Sandbox Ads', '-2500000')]);
      strip(vnd, seeded);
      const html = render(<AdsBooksStrip account={vnd} slug="acme" months={months} todayMonth="2026-11" financeOn shellEntityId="e1" />, 'vi');
      expect(html).toContain(`>${viMessages.ads.bankLines.title}<`);
      expect(html).toMatch(/1 dòng, đã trả[^<]*2[.,]500[.,]000/);
      expect(html).toContain(`>${viMessages.ads.bankLines.none}<`);
      expect(html).not.toMatch(/VAT|GTGT/);
      expect(Object.keys(viMessages.ads.bankLines).sort()).toEqual(Object.keys(en.ads.bankLines).sort());
    });
  });

  describe('platform monthly invoices (slice D, #6735)', () => {
    const seeded = { '2026-09': ledger('12000000'), '2026-11': ledger('2000000') };
    const seedInvoices = (invoices: Array<Record<string, unknown>>, adAccountId = 'a1', fromMonth = '2026-09', toMonth = '2026-11') => {
      client.current.setQueryData(['ads', 'invoices', { adAccountId, fromMonth, toMonth }], invoices);
    };

    it('renders platform monthly invoices beside bank lines with stored file or PDF links and credit memo badge', () => {
      seedInvoices([
        {
          id: 'inv-1',
          adAccountId: 'a1',
          externalInvoiceId: 'INV-2026-09',
          month: '2026-09',
          issueDate: '2026-10-01',
          dueDate: '2026-10-30',
          amount: '12000000',
          currency: 'VND',
          invoiceType: 'invoice',
          pdfUrl: 'https://payments.google.com/invoices/INV-2026-09.pdf',
          fileId: null,
          fetchedAt: '2026-10-02T00:00:00.000Z',
        },
        {
          id: 'inv-2',
          adAccountId: 'a1',
          externalInvoiceId: 'CM-2026-09',
          month: '2026-09',
          issueDate: '2026-10-03',
          dueDate: null,
          amount: '-500000',
          currency: 'VND',
          invoiceType: 'credit_memo',
          pdfUrl: null,
          fileId: 'file-1',
          fetchedAt: '2026-10-03T00:00:00.000Z',
        },
      ]);
      const html = strip(vnd, seeded);
      expect(html).toContain(`>${en.ads.platformInvoices.title}<`);
      expect(html).toContain('INV-2026-09');
      expect(html).toContain('href="https://payments.google.com/invoices/INV-2026-09.pdf"');
      expect(html).toContain('CM-2026-09');
      expect(html).toContain(`>${en.ads.platformInvoices.creditMemo}<`);
      expect(html).toContain('href="/api/files/file-1"');
    });

    it('shows an empty note when no platform invoices exist and hides for unsupported providers', () => {
      seedInvoices([]);
      expect(strip(vnd, seeded)).toContain(en.ads.platformInvoices.noneAccount);
      expect(strip({ ...vnd, provider: 'meta_ads' }, seeded)).not.toContain(en.ads.platformInvoices.title);
      expect(Object.keys(viMessages.ads.platformInvoices).sort()).toEqual(Object.keys(en.ads.platformInvoices).sort());
    });
  });
});

describe('Google Ads connection, short refresh-token warning, and 7-day comparison note (#2220)', () => {
  it('offers Google Ads on the empty screen when configured, and ConnectGoogle states the single adwords scope and read-only calls', () => {
    const withGoogle = render(<AdsEmpty canManage sandbox={false} google={{ slug: 'acme' }} entities={one} onConnected={() => undefined} />);
    expect(withGoogle).toContain(en.ads.connectDialog.openButton);
    expect(withGoogle).not.toContain(en.ads.noPlatform);

    const googleCard = render(<ConnectGoogle slug="acme" />);
    expect(googleCard).toContain(en.ads.connectGoogle.title);
    expect(googleCard).toContain(en.ads.connectGoogle.action);
    expect(googleCard).toContain('single permission that covers both reading and writing');
    expect(googleCard).not.toMatch(/googleapis|adwords|customers:|googleAds:/);

    const reconnect = render(<ConnectGoogle slug="acme" another reconnect />, 'vi');
    expect(reconnect).toContain(viMessages.ads.connectGoogle.reconnect);
  });

  it('offers TikTok Ads on the empty screen when configured, renders ConnectTikTok and reconnect labels, and keeps VI/EN keys in parity (#7924)', () => {
    const withTikTok = render(<AdsEmpty canManage sandbox={false} tiktok={{ slug: 'acme' }} entities={one} onConnected={() => undefined} />);
    expect(withTikTok).toContain(en.ads.connectDialog.openButton);
    expect(withTikTok).not.toContain(en.ads.noPlatform);

    const tiktokCard = render(<ConnectTikTok slug="acme" />);
    expect(tiktokCard).toContain(en.ads.connectTikTok.title);
    expect(tiktokCard).toContain(en.ads.connectTikTok.action);

    const reconnect = render(<ConnectTikTok slug="acme" another reconnect />, 'vi');
    expect(reconnect).toContain(viMessages.ads.connectTikTok.reconnect);

    const active = render(<AccountHeader account={account({ provider: 'tiktok_ads' })} canRefresh onRequested={() => undefined} />);
    expect(active).toContain('TikTok Ads');
    expect(active).toContain(filled(en.ads.readOnly).split(':')[0]!);

    expect(Object.keys(viMessages.ads.connectTikTok).sort()).toEqual(Object.keys(en.ads.connectTikTok).sort());
    expect(Object.keys(viMessages.ads.connectDialog.platforms).sort()).toEqual(Object.keys(en.ads.connectDialog.platforms).sort());
  });

  it('offers X Ads on the empty screen when configured, renders ConnectX with read-only copy, and keeps VI/EN locale keys in sync (#7925)', () => {
    const withX = render(<AdsEmpty canManage sandbox={false} x={{ slug: 'acme' }} entities={one} onConnected={() => undefined} />);
    expect(withX).toContain(en.ads.connectDialog.openButton);
    expect(withX).not.toContain(en.ads.noPlatform);

    const xCard = render(<ConnectX slug="acme" />);
    expect(xCard).toContain(en.ads.connectX.title);
    expect(xCard).toContain(en.ads.connectX.action);
    expect(xCard).toContain('read-only permission');
    expect(xCard).not.toMatch(/ads-api\.x\.com|oauth2|ads\.read/);

    const xReconnect = render(<ConnectX slug="acme" another reconnect />, 'vi');
    expect(xReconnect).toContain(viMessages.ads.connectX.reconnect);

    const xHeader = render(<AccountHeader account={account({ provider: 'x_ads' })} canRefresh onRequested={() => undefined} />);
    expect(xHeader).toContain('X Ads');
    expect(Object.keys(viMessages.ads.connectX).sort()).toEqual(Object.keys(en.ads.connectX).sort());
    expect(Object.keys(viMessages.ads.connectDialog.platforms).sort()).toEqual(Object.keys(en.ads.connectDialog.platforms).sort());
  });

  it('states Google’s read-only usage on the account header and warns when a Testing consent screen refresh token has an expiry date', () => {
    const active = render(<AccountHeader account={account({ provider: 'google_ads', connectionExpiresAt: '2026-11-09T00:00:00.000Z' })} canRefresh onRequested={() => undefined} />);
    expect(active).toContain('Google Ads');
    expect(active).toContain(filled(en.ads.googleReadOnly).split(':')[0]!);
    expect(active).toContain('data-slot="info-popover-trigger"');
    expect(active).toContain('This connection expires on');
    expect(active).not.toMatch(/Testing|Production|Console|customers:/);
    expect(active).toContain('09/11/2026');

    const metaWithExpiry = render(<AccountHeader account={account({ provider: 'meta_ads', connectionExpiresAt: '2026-12-31T00:00:00.000Z' })} canRefresh onRequested={() => undefined} />);
    expect(metaWithExpiry).not.toContain('Testing mode issues 7-day tokens');
  });

  it('warns before a Meta connection ends, with the date, and says nothing for one that ends later, for Google, or for a paused account (#3476)', () => {
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const soon = render(<AccountHeader account={account({ provider: 'meta_ads', connectionExpiresAt: inDays(5) })} canRefresh onRequested={() => undefined} />);
    expect(soon).toContain('The connection to the ad platform ends on');
    expect(soon).toContain('Reconnect before then so the figures keep coming.');
    expect(soon).not.toContain('Testing mode issues 7-day tokens');
    expect(render(<AccountHeader account={account({ provider: 'meta_ads', connectionExpiresAt: inDays(40) })} canRefresh onRequested={() => undefined} />)).not.toContain('The connection to the ad platform ends on');
    expect(render(<AccountHeader account={account({ provider: 'meta_ads', connectionExpiresAt: null })} canRefresh onRequested={() => undefined} />)).not.toContain('The connection to the ad platform ends on');
    // Google keeps its own words, and a paused account says its own state instead.
    const google = render(<AccountHeader account={account({ provider: 'google_ads', connectionExpiresAt: inDays(5) })} canRefresh onRequested={() => undefined} />);
    expect(google).toContain('This connection expires on');
    expect(google).not.toContain('The connection to the ad platform ends on');
    expect(render(<AccountHeader account={account({ provider: 'meta_ads', connectionStatus: 'expired', connectionExpiresAt: inDays(5) })} canRefresh onRequested={() => undefined} />)).not.toContain('The connection to the ad platform ends on');
    // The same words in Vietnamese.
    const vi = render(<AccountHeader account={account({ provider: 'meta_ads', connectionExpiresAt: inDays(5) })} canRefresh onRequested={() => undefined} />, 'vi');
    expect(vi).toContain('Kết nối với nền tảng quảng cáo hết hạn vào');
  });

  it('renders Uy’s 7-day side-by-side comparison note across Meta and Google when seeded, and nothing when empty', () => {
    client.current.setQueryData(['ads', 'weeklyNote'], []);
    expect(render(<AdsWeeklyNoteCard />)).toBe('');

    client.current.setQueryData(
      ['ads', 'weeklyNote'],
      [
        {
          currency: 'VND',
          recentFrom: '2026-11-08',
          recentTo: '2026-11-14',
          priorFrom: '2026-11-01',
          priorTo: '2026-11-07',
          recentSpend: '2700000',
          priorSpend: '3000000',
          spendDelta: '-300000',
          platforms: [
            {
              provider: 'meta_ads',
              accountCount: 1,
              recentSpend: '1500000',
              priorSpend: '1000000',
              spendDelta: '500000',
              resultKind: 'purchase',
              recentResults: '10',
              priorResults: '10',
              recentCostPerResult: '150000',
              priorCostPerResult: '100000',
              cprDelta: '50000',
            },
            {
              provider: 'google_ads',
              accountCount: 1,
              recentSpend: '1200000',
              priorSpend: '2000000',
              spendDelta: '-800000',
              resultKind: 'conversion',
              recentResults: '15',
              priorResults: '20',
              recentCostPerResult: '80000',
              priorCostPerResult: '100000',
              cprDelta: '-20000',
            },
          ],
          topMover: {
            adAccountId: 'a2',
            accountName: 'Google Tìm kiếm',
            provider: 'google_ads',
            externalObjectId: 'g-1',
            campaignName: 'Brand Search VN',
            recentSpend: '1200000',
            priorSpend: '2000000',
            spendDelta: '-800000',
          },
          skippedAccounts: 1,
        },
      ],
    );
    const html = render(<AdsWeeklyNoteCard />, 'vi');
    expect(html).toContain('So sánh 7 ngày gần nhất, mọi tài khoản');
    expect(html).toContain('Meta');
    expect(html).toContain('Google Ads');
    expect(html).toContain('Brand Search VN');
    expect(html).toContain('Google Tìm kiếm');
    expect(html).toContain('Chưa tính trong VND');
  });
});

describe('LinkedIn Ads connection UI and locale parity (#7926)', () => {
  it('offers LinkedIn Ads on the empty screen when configured and renders ConnectLinkedIn copy cleanly in EN and VI', () => {
    const withLinkedIn = render(<AdsEmpty canManage sandbox={false} linkedin={{ slug: 'acme' }} entities={one} onConnected={() => undefined} />);
    expect(withLinkedIn).toContain(en.ads.connectDialog.openButton);
    expect(withLinkedIn).not.toContain(en.ads.noPlatform);

    const card = render(<ConnectLinkedIn slug="acme" />);
    expect(card).toContain(en.ads.connectLinkedIn.title);
    expect(card).toContain(en.ads.connectLinkedIn.action);
    expect(card).toContain(filled(en.ads.connectLinkedIn.note));
    expect(card).not.toMatch(/r_ads|api\.linkedin|adAnalytics/);

    const reconnect = render(<ConnectLinkedIn slug="acme" another reconnect />, 'vi');
    expect(reconnect).toContain(viMessages.ads.connectLinkedIn.reconnect);

    const header = render(<AccountHeader account={account({ provider: 'linkedin_ads', name: 'Acme B2B LinkedIn' })} canRefresh onRequested={() => undefined} />);
    expect(header).toContain('LinkedIn Ads');
    expect(header).toContain(filled(en.ads.readOnly).split(':')[0]!);

    expect(Object.keys(viMessages.ads.connectLinkedIn).sort()).toEqual(Object.keys(en.ads.connectLinkedIn).sort());
    expect(Object.keys(viMessages.ads.connectDialog.platforms.linkedin).sort()).toEqual(Object.keys(en.ads.connectDialog.platforms.linkedin).sort());
  });
});


describe('the committed spend of the month next to the actual spend (#3297)', () => {
  const state = (writeEnabled: boolean): AdsWriteState => ({ writeEnabled, launchesBlocked: false, updatedAt: null, caps: [], pending: [], tokenRevokes: [] });
  const line = (over: Partial<AdsCommitted['org']> = {}): AdsCommitted['org'] => ({ committed: '700000', cap: null, left: null, ...over });
  const data = (over: Partial<AdsCommitted> = {}): AdsCommitted => ({ adAccountId: 'a1', month: '2026-11', currency: 'VND', hasCap: true, capCurrencyMismatch: false, account: line(), org: line(), ...over });
  const strip = (committed: AdsCommitted | null, writeEnabled = true, locale: 'en' | 'vi' = 'en', acct = account()) => {
    client.current.setQueryData(['ads', 'writeState'], state(writeEnabled));
    client.current.removeQueries({ queryKey: ['ads', 'committed'] });
    if (committed) client.current.setQueryData(['ads', 'committed', { adAccountId: 'a1', month: '2026-11' }], committed);
    return render(<AdsCommittedStrip account={acct} month="2026-11" />, locale);
  };

  it('shows what is committed, the monthly cap and what is left, exactly, with the month', () => {
    const html = strip(data({ account: line({ cap: '1000000', left: '300000' }), org: line() }));
    expect(html).toContain('Committed for 11/2026');
    expect(html).toContain(en.ads.committed.committed);
    expect(html).toContain(en.ads.committed.cap);
    expect(html).toContain(en.ads.committed.left);
    expect(html).toContain('700,000');
    expect(html).toContain('1,000,000');
    expect(html).toContain('300,000');
    // The org's line adds nothing here (the same launches), so it is not drawn twice.
    expect(html).not.toContain(en.ads.committed.scopeOrg);
  });

  it('adds the org line when the org has a cap or counts launches of other accounts', () => {
    const html = strip(data({ account: line(), org: line({ committed: '910000', cap: '2000000', left: '1090000' }) }));
    expect(html).toContain(en.ads.committed.scopeAccount);
    expect(html).toContain(en.ads.committed.scopeOrg);
    expect(html).toContain('1,090,000');
    expect(html).toContain(en.ads.committed.noMonthlyCap);
  });

  it('says it is over, not a negative room, when a cap was lowered under what is committed', () => {
    const html = strip(data({ account: line({ cap: '500000', left: '-200000' }), org: line({ cap: '500000', left: '-200000' }) }));
    expect(html).toContain(en.ads.committed.over);
    expect(html).not.toContain(`>${en.ads.committed.left}<`);
    expect(html).not.toContain('-200');
    expect(html).toContain('200,000');
  });

  it('says no cap is set and that launches are refused until one is, in both languages', () => {
    const none = data({ hasCap: false, account: line({ committed: '0' }), org: line({ committed: '0' }) });
    const html = strip(none);
    expect(html).toContain(en.ads.committed.noCap);
    expect(html).not.toContain(en.ads.committed.cap);
    const vn = strip(none, true, 'vi');
    expect(vn).toContain(viMessages.ads.committed.noCap);
    expect(viMessages.ads.committed.noCap).toContain('Chưa đặt hạn mức');
    expect(viMessages.ads.committed.title).toBe('Đã cam kết tháng {month}');
  });

  it('says a cap in another currency blocks launches, in both languages, instead of a missing cap', () => {
    const html = strip(data({ hasCap: false, capCurrencyMismatch: true }));
    expect(html).toContain('ads-committed-cap-currency');
    expect(html).not.toContain(en.ads.committed.noCap);
    expect(html).toContain('VND');
    expect(strip(data({ hasCap: false, capCurrencyMismatch: true }), true, 'vi')).toContain('khác với VND');
  });

  it('is hidden while running ads is off, and for an account whose currency is not read yet', () => {
    expect(strip(data(), false)).toBe('');
    expect(strip(data(), true, 'en', account({ currency: null }))).toBe('');
  });
});

// #3640 (Engage audit AD-2, AD-3, AD-13, AD-14): the settings are apart from the figures, the empty screen has one primary action, the campaign page says when running ads is
// off, and the cards of the settings load as shapes and fail with a retry.
describe('the Ads settings apart from the working screen (#3640)', () => {
  // The buttons of a rendering that carry the primary fill: a button that is the one action to take.
  const primaryButtons = (html: string) => [...html.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]).filter((b) => /\bbg-primary\b/.test(b));

  it('shows one primary action on the empty screen when any platform is offered', () => {
    const html = render(<AdsEmpty canManage sandbox meta={{ slug: 'acme' }} google={{ slug: 'acme' }} entities={one} onConnected={() => undefined} />);
    expect(html).toContain(en.ads.connectDialog.openButton);
    expect(primaryButtons(html)).toHaveLength(1);
    // Google alone, or the test form alone, is the one action there.
    expect(primaryButtons(render(<AdsEmpty canManage sandbox={false} google={{ slug: 'acme' }} entities={one} onConnected={() => undefined} />))).toHaveLength(1);
    expect(primaryButtons(render(<AdsEmpty canManage sandbox entities={one} onConnected={() => undefined} />))).toHaveLength(1);
  });

  it('says the cost and results are next to the books and that running ads is turned on in the settings, not that Ludy only reads', () => {
    expect(en.ads.subtitle).toContain('To run ads from Ludy, turn it on in Ads settings');
    expect(viMessages.ads.subtitle).toBe('Chi phí và kết quả quảng cáo của bạn, cạnh sổ sách. Muốn chạy quảng cáo từ Ludy, bật ở Cài đặt quảng cáo.');
    for (const text of [en.ads.subtitle, en.ads.emptyHint, viMessages.ads.subtitle, viMessages.ads.emptyHint]) expect(text).not.toMatch(/chỉ để xem|never creates, edits or pauses|không tạo, sửa hay tắt/);
  });

  it('draws a one-line status of running ads with a link to the settings, for owners and admins', () => {
    client.current.setQueryData(['ads', 'writeState'], { writeEnabled: false, launchesBlocked: false, updatedAt: null, caps: [], pending: [], tokenRevokes: [] });
    const off = render(<AdsRunStatus slug="acme" canManage />);
    expect(off).toContain('data-testid="ads-run-status"');
    expect(off).toContain('Running ads: off');
    expect(off).toContain('href="/acme/ads"');
    expect(off).toContain('>Open settings<');
    expect(render(<AdsRunStatus slug="acme" canManage />, 'vi')).toContain('Chạy quảng cáo: đang tắt');
    client.current.setQueryData(['ads', 'writeState'], { writeEnabled: true, launchesBlocked: false, updatedAt: null, caps: [], pending: [], tokenRevokes: [] });
    expect(render(<AdsRunStatus slug="acme" canManage />)).toContain('Running ads: on');
    // A member has no such line.
    expect(render(<AdsRunStatus slug="acme" canManage={false} />)).toBe('');
  });

  it('tells the owner on the campaign page that running ads is off, and says nothing there once it is on', () => {
    client.current.setQueryData(['ads', 'writeState'], { writeEnabled: false, launchesBlocked: false, updatedAt: null, caps: [], pending: [], tokenRevokes: [] });
    const off = render(<AdsRunStatus slug="acme" canManage variant="campaigns" />);
    expect(off).toContain(en.ads.adsSettings.campaignsOff);
    expect(render(<AdsRunStatus slug="acme" canManage variant="campaigns" />, 'vi')).toContain(viMessages.ads.adsSettings.campaignsOff);
    client.current.setQueryData(['ads', 'writeState'], { writeEnabled: true, launchesBlocked: false, updatedAt: null, caps: [], pending: [], tokenRevokes: [] });
    expect(render(<AdsRunStatus slug="acme" canManage variant="campaigns" />)).toBe('');
  });

  it('draws the running-ads and threshold cards as skeletons while they load, never nothing', () => {
    client.current.clear();
    for (const html of [render(<AdsWriteCard role="owner" accounts={[]} slug="acme" />), render(<AdsFlagSettingsCard />)]) {
      expect(html).toContain('aria-busy="true"');
      expect(html).not.toBe('');
    }
  });

  it('shows what failed with a retry button, in both languages', () => {
    const html = render(<AdsCardError message="Mất kết nối" onRetry={() => undefined} />);
    expect(html).toContain('Mất kết nối');
    expect(html).toContain('data-testid="ads-card-retry"');
    expect(html).toContain('>Try again<');
    expect(render(<AdsCardError message="x" onRetry={() => undefined} />, 'vi')).toContain('>Thử lại<');
  });

  it('has the same keys of the settings words in both languages', () => {
    expect(Object.keys(viMessages.ads.adsSettings).sort()).toEqual(Object.keys(en.ads.adsSettings).sort());
    expect(Object.keys(viMessages.ads.adsSettings.status).sort()).toEqual(['off', 'on']);
  });
});
