// SPDX-License-Identifier: AGPL-3.0-only
// The sub-pages of Settings (#3589, #4499, #4799; redesigned to Lark/DingTalk layout in #14097). Each page is a screen with its own address, drawn in the secondary sidebar by the shell (`SETTINGS_ITEMS` in lib/apps.ts),
// split into Personal (`general`, `notifications`, `security`, `about`) and Organization (`org`, `members`, `sales`, `accounting`, `connections`, `data`). The redundant `settings/apps` tab was removed (redirects to `/apps?manage=1`).
// At 1440 wide the title and the cards of each stay under 1200 px (e2e/tests/settings-tabs.spec.ts measures them). A new card is one entry in the page of its tab.
export const SETTINGS_TABS = ['general', 'notifications', 'security', 'about', 'org', 'members', 'sales', 'accounting', 'connections', 'data'] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

// The screen of a tab, under /<slug>/.
export const SETTINGS_TAB_PATH = {
  general: 'settings/general',
  notifications: 'settings/notifications',
  security: 'settings/security',
  about: 'settings/about',
  org: 'settings',
  members: 'settings/members',
  sales: 'settings/sales',
  accounting: 'settings/accounting',
  connections: 'settings/connections',
  data: 'settings/data',
} as const satisfies Record<SettingsTab, string>;

// The router's `to` of each tab, for a link.
export const SETTINGS_TAB_TO = {
  general: '/$slug/settings/general',
  notifications: '/$slug/settings/notifications',
  security: '/$slug/settings/security',
  about: '/$slug/settings/about',
  org: '/$slug/settings',
  members: '/$slug/settings/members',
  sales: '/$slug/settings/sales',
  accounting: '/$slug/settings/accounting',
  connections: '/$slug/settings/connections',
  data: '/$slug/settings/data',
} as const satisfies Record<SettingsTab, string>;

// The anchors of the cards that other screens link to (#fragment of the address). Each card sits in one tab, which CARD_TAB says.
export const SETTINGS_CARD = {
  members: 'settings-members',
  taxProfile: 'tax-profile',
  legalEntities: 'legal-entities',
  bankAccountNumbers: 'bank-account-numbers',
  booksRegime: 'books-regime',
  tt58Profile: 'tt58-profile',
  chartOfAccounts: 'chart-of-accounts',
  misaGoodsCodes: 'misa-goods-codes',
  accountRules: 'account-rules',
  bankPartyRules: 'bank-party-rules',
  bankAccountRules: 'bank-account-rules',
  integrations: 'integrations',
  meetingPlatforms: 'meeting-platforms',
  twoFactor: 'two-factor',
  sessions: 'my-sessions',
  profileAvatar: 'profile-avatar',
  bookingSettings: 'booking-settings',
  bookingEventTypes: 'booking-event-types',
  quoteSettings: 'quote-settings',
  salesProcess: 'sales-process',
  crmCustomFields: 'crm-custom-fields',
  crmLoyalty: 'crm-loyalty-tiers',
  crmReferrals: 'crm-referrals',
  repMailbox: 'rep-mailbox',
  notifications: 'notification-settings',
  todayMail: 'daily-brief-mail',
  signSettings: 'sign-settings',
  orgApiKeys: 'org-api-keys',
  emailWebhooks: 'email-webhooks',
  externalMcpConnectors: 'external-mcp-connectors',
  accountingPartner: 'accounting-partner',
  mailHostedDomains: 'mail-hosted-domains',
  conversationRetention: 'conversation-retention',
} as const;

export const CARD_TAB: Readonly<Record<string, SettingsTab>> = {
  [SETTINGS_CARD.members]: 'members',
  [SETTINGS_CARD.taxProfile]: 'org',
  [SETTINGS_CARD.legalEntities]: 'org',
  [SETTINGS_CARD.bankAccountNumbers]: 'connections',
  [SETTINGS_CARD.booksRegime]: 'accounting',
  [SETTINGS_CARD.tt58Profile]: 'accounting',
  [SETTINGS_CARD.chartOfAccounts]: 'accounting',
  [SETTINGS_CARD.misaGoodsCodes]: 'accounting',
  [SETTINGS_CARD.accountRules]: 'accounting',
  [SETTINGS_CARD.bankPartyRules]: 'accounting',
  [SETTINGS_CARD.bankAccountRules]: 'accounting',
  [SETTINGS_CARD.integrations]: 'connections',
  [SETTINGS_CARD.meetingPlatforms]: 'security',
  [SETTINGS_CARD.twoFactor]: 'security',
  [SETTINGS_CARD.sessions]: 'security',
  [SETTINGS_CARD.profileAvatar]: 'general',
  [SETTINGS_CARD.bookingSettings]: 'sales',
  [SETTINGS_CARD.bookingEventTypes]: 'sales',
  [SETTINGS_CARD.quoteSettings]: 'sales',
  [SETTINGS_CARD.salesProcess]: 'sales',
  [SETTINGS_CARD.crmCustomFields]: 'sales',
  [SETTINGS_CARD.crmLoyalty]: 'sales',
  [SETTINGS_CARD.crmReferrals]: 'sales',
  [SETTINGS_CARD.repMailbox]: 'sales',
  [SETTINGS_CARD.notifications]: 'notifications',
  [SETTINGS_CARD.todayMail]: 'notifications',
  [SETTINGS_CARD.signSettings]: 'connections',
  [SETTINGS_CARD.orgApiKeys]: 'connections',
  [SETTINGS_CARD.emailWebhooks]: 'connections',
  [SETTINGS_CARD.externalMcpConnectors]: 'connections',
  [SETTINGS_CARD.accountingPartner]: 'accounting',
  [SETTINGS_CARD.mailHostedDomains]: 'connections',
  [SETTINGS_CARD.conversationRetention]: 'data',
};

// Where an old link to the single Settings page belongs now: the address `settings` with a card's #fragment (the booking cards, the quotes, the sales process, the members card, the integrations, notifications, profile avatar) or with
// `?invite=` (onboarding invites the new client's contact) lands on the tab that holds that card. Null: the link names nothing a tab moved, so the first tab is right.
export function legacySettingsTab(hash: string, search: { invite?: string | undefined }): SettingsTab | null {
  if (search.invite !== undefined) return 'members';
  const tab = CARD_TAB[hash.replace(/^#/, '')];
  return tab && tab !== 'org' ? tab : null;
}

// The pages that were merged into another (lean nav F9, #4799): the old address, the tab that holds its cards now, and the card its link opens when the link names none.
export const MOVED_SETTINGS_PAGES = {
  'settings/bookings': { tab: 'sales', card: SETTINGS_CARD.bookingSettings },
  'settings/quotes': { tab: 'sales', card: SETTINGS_CARD.quoteSettings },
} as const satisfies Record<string, { tab: SettingsTab; card: string }>;
