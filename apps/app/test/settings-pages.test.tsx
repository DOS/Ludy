// SPDX-License-Identifier: AGPL-3.0-only
// The tabs of Settings rendered on the server (ST-1, ST-3, ST-6, ST-8, #3589): which cards each tab holds, one column and no two-column grid, one value then "Sửa" for the fields of
// the org, the reminders under the approval rule, and the members' tab for the owner alone to delete the org.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ current: ['kernel', 'finance', 'social', 'crm', 'meetings'] as string[] }));
// Whether the deployment runs the MCP endpoint: the connections of other AI tools show in Kết nối only then (lean nav F8, #4798).
const mcp = vi.hoisted(() => ({ enabled: false }));
// The #fragment of the address, which opens the collapsible section that holds the card it names (lean nav F9, #4799).
const loc = vi.hoisted(() => ({ hash: '' }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: client.current, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false, apiFetch: () => undefined };
});
vi.mock('../src/lib/auth.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), getConfig: () => ({ mcpEnabled: mcp.enabled }) }));
vi.mock('../src/lib/org-modules.ts', () => ({ installedModules: () => modules.current, useModulesVersion: () => 0 }));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocation: () => ({ hash: loc.hash }),
  useSearch: () => ({}),
  Link: ({ to, hash, children }: { to: string; hash?: string; children: unknown }) => <a href={`${to}${hash ? `#${hash}` : ''}`}>{children as never}</a>,
}));

// A card of another app, or one with its own tests, as a marker: what is checked here is which tab holds it.
const stub = (name: string) => () => <div data-card={name} />;
vi.mock('../src/components/conversation-retention.tsx', () => ({ ConversationRetentionCard: stub('conversation-retention') }));
vi.mock('../src/components/conversation-faq-card.tsx', () => ({ ConversationFaqCard: stub('conversation-faq') }));
vi.mock('../src/components/conversation-comment-automation-card.tsx', () => ({ ConversationCommentAutomationCard: stub('conversation-comment-automation') }));
vi.mock('../src/components/conversation-routing-card.tsx', () => ({ ConversationRoutingCard: stub('conversation-routing') }));
vi.mock('../src/components/engage-wake-rules.tsx', () => ({ EngageWakeRulesCard: stub('engage-wake-rules') }));
vi.mock('../src/components/extension-devices.tsx', () => ({ ExtensionDevices: stub('extension-devices') }));
vi.mock('../src/components/meeting-platforms.tsx', () => ({ MeetingPlatforms: stub('meeting-platforms') }));
vi.mock('../src/components/minutes-templates.tsx', () => ({ MinutesTemplatesCard: stub('minutes-templates') }));
vi.mock('../src/components/org-apps.tsx', () => ({ OrgAppsCard: stub('org-apps') }));
vi.mock('../src/components/org-extension-devices.tsx', () => ({ OrgExtensionDevices: stub('org-extension-devices') }));
vi.mock('../src/components/quote-settings-card.tsx', () => ({ QuoteSettingsCard: stub('quote-settings') }));
vi.mock('../src/components/rep-mailbox-settings-card.tsx', () => ({ RepMailboxSettingsCard: stub('rep-mailbox') }));
vi.mock('../src/components/sales-process-card.tsx', () => ({ SalesProcessCard: stub('sales-process') }));
vi.mock('../src/components/sessions.tsx', () => ({ MySessions: stub('my-sessions'), MemberSessions: stub('member-sessions') }));
vi.mock('../src/components/two-factor.tsx', () => ({ TwoFactorCard: stub('two-factor'), StepUpPrompt: stub('step-up') }));
vi.mock('../src/routes/account-rules.tsx', () => ({ AccountRulesCard: stub('account-rules') }));
vi.mock('../src/routes/accounts.tsx', () => ({ ChartOfAccountsCard: stub('chart-of-accounts') }));
vi.mock('../src/routes/approval-preset.tsx', () => ({ ApprovalPresetCard: ({ children }: { children?: unknown }) => <div data-card="approval-preset">{children as never}</div>, MEMBERS_CARD_ID: 'settings-members' }));
vi.mock('../src/routes/bank-account-numbers.tsx', () => ({ BankAccountNumbersCard: stub('bank-account-numbers') }));
vi.mock('../src/routes/bank-account-rules.tsx', () => ({ BankAccountRulesCard: stub('bank-account-rules') }));
vi.mock('../src/routes/bank-party-rules.tsx', () => ({ BankPartyRulesCard: stub('bank-party-rules') }));
vi.mock('../src/routes/event-types.tsx', () => ({ EventTypesCard: stub('event-types') }));
vi.mock('../src/routes/integrations.tsx', () => ({ IntegrationsSection: stub('integrations') }));
vi.mock('../src/routes/legal-entities.tsx', () => ({ LegalEntitiesCard: stub('legal-entities') }));
vi.mock('../src/routes/misa-goods-codes.tsx', () => ({ MisaGoodsCodesCard: stub('misa-goods-codes') }));
vi.mock('../src/routes/working-hours.tsx', () => ({ WorkingHoursCard: stub('working-hours') }));
vi.mock('../src/routes/settings/members-card.tsx', () => ({ MembersCard: stub('members') }));
vi.mock('../src/routes/settings/offboarding.tsx', () => ({ Offboarding: stub('offboarding') }));
vi.mock('../src/routes/settings/notifications-card.tsx', () => ({ NotificationPreferences: stub('notification-preferences') }));

const pages = await import('../src/routes/settings/pages.tsx');

const org = (
  role: 'owner' | 'admin' | 'member',
  externallySynced?: boolean,
  locale: { countryCode?: string; localizationPack?: 'vn' | 'global'; baseCurrency?: string } = {},
) => ({
  slug: 'acme',
  name: 'Acme',
  role,
  countryCode: locale.countryCode ?? 'VN',
  localizationPack: locale.localizationPack ?? 'vn',
  baseCurrency: locale.baseCurrency ?? 'VND',
  members: [{ userId: 'u1', email: 'a@example.test', displayName: 'An', role }],
  address: '12 Nguyễn Huệ',
  contactEmail: null,
  inboundAddress: null,
  inboundDroppedCount: 0,
  taxCode: '0101234567',
  vatFilingPeriod: 'quarter',
  approvalPreset: 'founder',
  ...(externallySynced !== undefined ? { externallySynced } : {}),
});

function render(
  page: keyof typeof pages,
  role: 'owner' | 'admin' | 'member' = 'owner',
  locale: 'vi' | 'en' = 'vi',
  externallySynced?: boolean,
  orgLocale?: { countryCode?: string; localizationPack?: 'vn' | 'global'; baseCurrency?: string },
): string {
  const qc = client.current;
  qc.clear();
  qc.setQueryData(['org', 'get'], org(role, externallySynced, orgLocale));
  qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [] });
  qc.setQueryData(['org', 'taxProfile'], { obligations: ['vat_return', 'pit_withholding'], pitFilingPeriod: 'month', fiscalYearEndMonth: 12 });
  qc.setQueryData(['org', 'proposalPolicy'], { remindAfterDays: 3, escalateAfterDays: 7, expireAfterDays: null });
  const Page = pages[page];
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <Page />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const cardsOf = (html: string) => [...html.matchAll(/data-card="([^"]+)"/g)].map((m) => m[1]);

describe('which cards each tab of Settings holds', () => {
  it('Tổ chức: who the org is, its tax profile and its legal entities', () => {
    const html = render('SettingsOrgPage');
    expect(cardsOf(html)).toEqual(['legal-entities']);
    expect(html).toContain('Acme');
    expect(html).toContain('12 Nguyễn Huệ');
    expect(html).toContain('Hồ sơ thuế');
    expect(html).toContain('data-testid="org-locale-field"');
  });

  it('Tổ chức (Global pack): hides Vietnam tax profile and MST/VAT prompts (#11155)', () => {
    const html = render('SettingsOrgPage', 'owner', 'en', false, {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    expect(html).toContain('Global / International');
    expect(html).toContain('USD');
    expect(html).not.toContain('Tax profile');
    expect(html).not.toContain('VAT filing period');
  });

  it('Thành viên và quyền: the members and the approval rule with its reminders under it', () => {
    const html = render('SettingsMembersPage');
    expect(cardsOf(html)).toEqual(['members', 'approval-preset']);
    // The reminders sit inside the approval card (ST-6).
    const approval = html.slice(html.indexOf('data-card="approval-preset"'));
    expect(approval).toContain('Nhắc duyệt đề xuất');
    expect(html.indexOf('Nhắc duyệt đề xuất')).toBeGreaterThan(html.indexOf('data-card="members"'));
  });

  it('General & Appearance: profile avatar, visual theme preview cards, and language selector (#14097)', () => {
    const html = render('SettingsGeneralPage');
    expect(html).toContain('data-testid="profile-avatar-card"');
    expect(html).toContain('data-testid="settings-appearance-card"');
    expect(html).toContain('data-testid="settings-theme-light"');
    expect(html).toContain('data-testid="settings-theme-dark"');
    expect(html).toContain('data-testid="settings-theme-system"');
    expect(html).toContain('data-testid="settings-language-vi"');
    expect(html).toContain('data-testid="settings-language-en"');
  });

  it('Notifications: hosts notification preferences directly on its own Personal page (#14097)', () => {
    const html = render('SettingsNotificationsPage');
    expect(cardsOf(html)).toEqual(['notification-preferences']);
  });

  it('Shortcuts & About: lists only real global shortcuts and About Ludy metadata (#14097)', () => {
    const html = render('SettingsAboutPage');
    expect(html).toContain('data-testid="settings-shortcuts-card"');
    expect(html).toContain('data-testid="settings-about-card"');
    expect(html).toContain('AGPL-3.0-only');
    expect(html).toContain('https://github.com/DOS/Ludy');
  });

  // Bán hàng holds the pages Bán hàng, Báo giá and Lịch hẹn as three collapsible DisclosureCard sections (lean nav F9, #4799; Wave 1F #7820).
  const sections = (html: string) => [...html.matchAll(/<div([^>]*)data-testid="settings-section-(\w+)"([^>]*)>/g)].map((m) => ({ id: m[2] as string, open: /\bdata-open=""/.test(`${m[1]}${m[3]}`) }));

  it('Bán hàng: three sections, all closed until one is asked for and so none built, because a closed section runs none of its cards and three open ones are over 1200 px', () => {
    const html = render('SettingsSalesPage');
    expect(sections(html)).toEqual([
      { id: 'sales', open: false },
      { id: 'quotes', open: false },
      { id: 'bookings', open: false },
    ]);
    expect(cardsOf(html)).toEqual([]);
    // The disclosure trigger is a keyboard button, 44 px high on a phone.
    expect(html).toMatch(/<button[^>]*class="[^"]*\bmin-h-11\b/);
  });

  it('Bán hàng: a member gets their own sales mailbox and booking sections (both closed until opened) and nothing of the owners\' sections', () => {
    const member = render('SettingsSalesPage', 'member');
    expect(cardsOf(member)).toEqual([]);
    expect(member).toContain('data-testid="settings-section-rep-mailbox"');
    expect(sections(member)).toEqual([{ id: 'bookings', open: false }]);
    loc.hash = '#rep-mailbox';
    try {
      expect(cardsOf(render('SettingsSalesPage', 'member'))).toEqual(['rep-mailbox']);
    } finally {
      loc.hash = '';
    }
    loc.hash = '#booking-settings';
    try {
      expect(cardsOf(render('SettingsSalesPage', 'member'))).toEqual(['working-hours', 'event-types']);
    } finally {
      loc.hash = '';
    }
  });

  it('Bán hàng: an address that names a card opens the section that holds it instead of the first, and builds only that', () => {
    for (const [hash, opened, cards] of [
      ['#quote-settings', 'quotes', ['quote-settings']],
      ['#booking-event-types', 'bookings', ['working-hours', 'event-types']],
      ['#booking-settings', 'bookings', ['working-hours', 'event-types']],
      ['#sales-process', 'sales', ['sales-process', 'engage-wake-rules', 'conversation-faq', 'conversation-comment-automation', 'conversation-routing']],
      ['#conversation-faq', 'sales', ['sales-process', 'engage-wake-rules', 'conversation-faq', 'conversation-comment-automation', 'conversation-routing']],
      ['#conversation-comment-automation', 'sales', ['sales-process', 'engage-wake-rules', 'conversation-faq', 'conversation-comment-automation', 'conversation-routing']],
      ['#conversation-routing', 'sales', ['sales-process', 'engage-wake-rules', 'conversation-faq', 'conversation-comment-automation', 'conversation-routing']],
    ] as const) {
      loc.hash = hash;
      try {
        const html = render('SettingsSalesPage');
        expect(sections(html).filter((s) => s.open).map((s) => s.id), hash).toEqual([opened]);
        expect(cardsOf(html), hash).toEqual(cards);
      } finally {
        loc.hash = '';
      }
    }
    // A member naming a card of an owner-only section gets no owner card opened.
    loc.hash = '#quote-settings';
    try {
      const html = render('SettingsSalesPage', 'member');
      expect(cardsOf(html)).toEqual([]);
      expect(sections(html)).toEqual([{ id: 'bookings', open: false }]);
    } finally {
      loc.hash = '';
    }
  });

  it('Security & Devices: two-factor and sessions open by default, devices collapsed until #meeting-platforms (#14097)', () => {
    const html = render('SettingsSecurityPage');
    expect(sections(html)).toEqual([
      { id: 'devices', open: false },
    ]);
    expect(cardsOf(html)).toEqual(['two-factor', 'my-sessions']);
    loc.hash = '#meeting-platforms';
    try {
      const devicesNamed = render('SettingsSecurityPage');
      expect(sections(devicesNamed).map((s) => s.open), '#meeting-platforms').toEqual([true]);
      expect(cardsOf(devicesNamed)).toEqual(['two-factor', 'my-sessions', 'meeting-platforms', 'extension-devices', 'org-extension-devices']);
    } finally {
      loc.hash = '';
    }
  });

  it('Kết nối: a card to the connections of other AI tools only where the deployment runs MCP, with the route unchanged (lean nav F8, #4798)', () => {
    expect(render('SettingsConnectionsPage')).not.toContain('settings-ai-connections-card');
    mcp.enabled = true;
    try {
      const html = render('SettingsConnectionsPage');
      expect(html).toContain('data-testid="settings-ai-connections-card"');
      expect(html).toContain('href="/$slug/ai-connections"');
      expect(html).toContain('Kết nối AI');
      expect(render('SettingsConnectionsPage', 'owner', 'en')).toContain('AI connections');
    } finally {
      mcp.enabled = false;
    }
  });

  it('Kết nối: the integrations, the bank account numbers, and the eSign link when sign runs', () => {
    expect(cardsOf(render('SettingsConnectionsPage'))).toEqual(['integrations', 'bank-account-numbers']);
    expect(cardsOf(render('SettingsConnectionsPage', 'member'))).toEqual(['integrations']);
    expect(render('SettingsConnectionsPage')).not.toContain('href="/$slug/sign/settings"');
    modules.current = ['kernel', 'finance', 'social', 'crm', 'meetings', 'sign'];
    try {
      const withSign = render('SettingsConnectionsPage');
      expect(withSign).toContain('href="/$slug/sign/settings"');
      expect(withSign).toContain('Chữ ký số &amp; con dấu');
      expect(render('SettingsConnectionsPage', 'owner', 'en')).toContain('CA &amp; stamps');
      modules.current = ['kernel', 'sign'];
      const signOnly = render('SettingsConnectionsPage');
      expect(cardsOf(signOnly)).toEqual([]);
      expect(signOnly).toContain('data-testid="settings-sign-card"');
      expect(signOnly).toContain('href="/$slug/sign/settings"');
    } finally {
      modules.current = ['kernel', 'finance', 'social', 'crm', 'meetings'];
    }
  });

  it('Bảo mật & Thiết bị: the person\'s own second factor and sessions open, and devices in their collapsible section', () => {
    expect(cardsOf(render('SettingsSecurityPage'))).toEqual(['two-factor', 'my-sessions']);
    loc.hash = '#meeting-platforms';
    try {
      expect(cardsOf(render('SettingsSecurityPage'))).toEqual(['two-factor', 'my-sessions', 'meeting-platforms', 'extension-devices', 'org-extension-devices']);
      expect(cardsOf(render('SettingsSecurityPage', 'member'))).toEqual(['two-factor', 'my-sessions', 'meeting-platforms', 'extension-devices']);
    } finally {
      loc.hash = '';
    }
  });

  it('Dữ liệu & quyền riêng tư: includes conversation retention for managers with social, and offboarding for owners (#14097)', () => {
    const owner = render('SettingsDataPage', 'owner');
    expect(cardsOf(owner)).toEqual(['conversation-retention', 'offboarding']);
    expect(owner).toContain('href="/$slug/personal-data"');
    expect(owner).toContain('href="/$slug/audit"');
    const admin = render('SettingsDataPage', 'admin');
    expect(cardsOf(admin)).toEqual(['conversation-retention']);
    expect(admin).toContain('Chỉ chủ sở hữu mới xóa được tổ chức.');
    const member = render('SettingsDataPage', 'member');
    expect(cardsOf(member)).toEqual([]);
    expect(member).not.toContain('href="/$slug/audit"');
    expect(member).toContain('Chỉ chủ sở hữu mới xóa được tổ chức.');
  });

  it('leaves out the cards of an app that is off', () => {
    modules.current = ['kernel'];
    try {
      expect(cardsOf(render('SettingsDataPage'))).toEqual(['offboarding']);
      // Without crm the page holds the booking section alone, open: the working hours.
      expect(cardsOf(render('SettingsSalesPage'))).toEqual(['working-hours']);
      expect(cardsOf(render('SettingsOrgPage'))).toEqual([]);
      // The connected devices are not tied to an app: Ludy Desktop is a general client (ADR-0055 slice 2, #4515), so they stay while Meetings is off.
      expect(cardsOf(render('SettingsSecurityPage'))).toEqual(['two-factor', 'my-sessions']);
      loc.hash = '#meeting-platforms';
      try {
        expect(cardsOf(render('SettingsSecurityPage'))).toEqual(['two-factor', 'my-sessions', 'extension-devices', 'org-extension-devices']);
      } finally {
        loc.hash = '';
      }
      expect(cardsOf(render('SettingsConnectionsPage'))).toEqual([]);
    } finally {
      modules.current = ['kernel', 'finance', 'social', 'crm', 'meetings'];
    }
  });
});

describe('one column and one pattern for the fields (ST-6, ST-8)', () => {
  it('lists the cards of a tab in one column, never a two-column grid, and hides redundant org-name subtitle under h1', () => {
    for (const page of ['SettingsGeneralPage', 'SettingsNotificationsPage', 'SettingsSecurityPage', 'SettingsAboutPage', 'SettingsOrgPage', 'SettingsMembersPage', 'SettingsSalesPage', 'SettingsAccountingPage', 'SettingsConnectionsPage', 'SettingsDataPage'] as const) {
      const html = render(page);
      expect(html, page).toContain('data-slot="page-canvas"');
      expect(html, page).toContain('class="grid w-full min-w-0 max-w-4xl grid-cols-1 gap-6 *:min-w-0"');
      expect(html, page).not.toContain('lg:grid-cols-2');
      expect(html, page).not.toContain('data-testid="page-header-subtitle"');
    }
  });

  it('shows each field of the tax profile as its value and a "Sửa" button, with no editor open', () => {
    const html = render('SettingsOrgPage');
    expect(html).toContain('0101234567');
    expect(html).toContain('Theo quý');
    expect(html).toContain('Tờ khai thuế GTGT, Tờ khai thuế TNCN khấu trừ');
    // Khu vực, Mã số thuế, Kỳ khai thuế GTGT and Lịch thuế, one edit button each; no select or checkbox until "Sửa" is pressed.
    expect(html.match(/>Sửa<\/button>/g)).toHaveLength(4);
    expect(html).not.toContain('<select');
    expect(html).not.toContain('type="checkbox"');
  });

  it('shows the reminders as three values and one "Sửa", with no select open', () => {
    const html = render('SettingsMembersPage');
    expect(html).toContain('Nhắc người duyệt sau: </span><span class="text-foreground">3 ngày');
    expect(html).toContain('Báo chủ sở hữu sau: </span><span class="text-foreground">7 ngày');
    expect(html).toContain('Không đặt hạn');
    expect(html.match(/>Sửa<\/button>/g)).toHaveLength(1);
    expect(html).not.toContain('<select');
  });

  it('offers no edit button to a member, and says the same in English', () => {
    const html = render('SettingsOrgPage', 'member');
    expect(html).not.toContain('>Sửa</button>');
    // The tax code keeps its own wording ("Change"); the other three (Region/Country, VAT period, Tax calendar) say "Edit".
    const en = render('SettingsOrgPage', 'admin', 'en');
    expect(en.match(/>Edit<\/button>/g)).toHaveLength(3);
    expect(en).toContain('>Change</button>');
  });

  it('shows the synced-org badge and read-only slug input with helper text only for externally synced orgs (ADR-0068 Step 3)', () => {
    const localHtml = render('SettingsOrgPage', 'owner', 'vi', false);
    expect(localHtml).toContain('data-testid="org-slug-value">acme</span>');
    expect(localHtml).toContain('data-testid="org-slug-edit"');
    expect(localHtml).not.toContain('data-testid="org-synced-badge"');
    expect(localHtml).not.toContain('data-testid="org-slug-readonly"');
    expect(localHtml).not.toContain('org-slug-synced-hint');

    const localAdmin = render('SettingsOrgPage', 'admin', 'vi', false);
    expect(localAdmin).toContain('<dd class="mt-0.5 break-all font-mono text-foreground">acme</dd>');
    expect(localAdmin).not.toContain('data-testid="org-slug-edit"');

    const syncedVi = render('SettingsOrgPage', 'owner', 'vi', true);
    expect(syncedVi).toContain('data-testid="org-synced-badge"');
    expect(syncedVi).toContain('Đồng bộ đăng nhập');
    expect(syncedVi).toContain('data-testid="org-slug-readonly"');
    expect(syncedVi).not.toContain('data-testid="org-slug-edit"');
    expect(syncedVi).toMatch(/readonly=""/i);
    expect(syncedVi).toContain('aria-readonly="true"');
    expect(syncedVi).toContain('aria-describedby="org-slug-synced-hint"');
    expect(syncedVi).toContain('value="acme"');
    expect(syncedVi).toContain('id="org-slug-synced-hint"');

    const syncedEn = render('SettingsOrgPage', 'owner', 'en', true);
    expect(syncedEn).toContain('data-testid="org-synced-badge"');
    expect(syncedEn).toContain('Synced');
    expect(syncedEn).toContain('This slug is synced from your identity provider and is read-only here.');
  });
});
