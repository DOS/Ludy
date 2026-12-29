// SPDX-License-Identifier: AGPL-3.0-only
import { Link, useLocation, useSearch } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { isGlobalPack } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { GlobalFinanceInfoNote } from '../../components/vn-only-guard.tsx';
import { useLegalEntity } from '../../components/entity-switcher.tsx';
import { GlobalBooksSettingsCard } from '../../components/finance/global-books-settings-card.tsx';
import { AccountingPartnerSettingsCard } from '../../components/finance/accounting-partner-settings-card.tsx';
import { AwayAutoReplyCard } from '../../components/away-auto-reply-card.tsx';
import { ConversationFaqCard } from '../../components/conversation-faq-card.tsx';
import { ConversationCommentAutomationCard } from '../../components/conversation-comment-automation-card.tsx';
import { ConversationRoutingCard } from '../../components/conversation-routing-card.tsx';
import { ZaloShareInfoCard } from '../../components/zalo-share-info-card.tsx';
import { ZaloBroadcastPanel } from '../../components/zalo-broadcast-panel.tsx';
import { WhatsAppTemplatesCard } from '../../components/whatsapp-templates-card.tsx';
import { ConversationRetentionCard } from '../../components/conversation-retention.tsx';
import { EngageWakeRulesCard } from '../../components/engage-wake-rules.tsx';
import { ExtensionDevices } from '../../components/extension-devices.tsx';
import { MeetingPlatforms } from '../../components/meeting-platforms.tsx';
import { GlossaryCard } from '../../components/glossary-card.tsx';
import { MinutesTemplatesCard } from '../../components/minutes-templates.tsx';
import { OrgApiKeysCard } from '../../components/org-api-keys-card.tsx';
import { ExternalMcpConnectorsCard } from '../../components/external-mcp-connectors.tsx';
import { EmailWebhooksCard } from '../../components/email-webhooks-card.tsx';
import { MailHostedDomainsCard } from '../../components/mail-hosted-domains.tsx';
import { OrgAppsCard } from '../../components/org-apps.tsx';
import { OrgExtensionDevices } from '../../components/org-extension-devices.tsx';
import { QuoteSettingsCard } from '../../components/quote-settings-card.tsx';
import { SalesProcessCard } from '../../components/sales-process-card.tsx';
import { MySessions } from '../../components/sessions.tsx';
import { ProfileAvatarCard } from '../../components/profile-avatar-card.tsx';
import { TwoFactorCard } from '../../components/two-factor.tsx';
import { AccountRulesCard } from '../account-rules.tsx';
import { ChartOfAccountsCard } from '../accounts.tsx';
import { aiConnectionsVisible } from '../../lib/agents.ts';
import { getConfig } from '../../lib/auth.ts';
import { ApprovalPresetCard } from '../approval-preset.tsx';
import { BankAccountNumbersCard } from '../bank-account-numbers.tsx';
import { BankAccountRulesCard } from '../bank-account-rules.tsx';
import { BankPartyRulesCard } from '../bank-party-rules.tsx';
import { BooksRegimeCard } from '../books-regime.tsx';
import { Tt58ProfileCard } from '../tt58-profile.tsx';
import { EventTypesCard } from '../event-types.tsx';
import { IntegrationsSection } from '../integrations.tsx';
import { MarketplaceVatRateCard } from '../marketplace-vat-rate.tsx';
import { LegalEntitiesCard } from '../legal-entities.tsx';
import { MisaGoodsCodesCard } from '../misa-goods-codes.tsx';
import { WorkingHoursCard } from '../working-hours.tsx';
import { AddressField, ContactEmailField, OrgLocaleField, OrgSlugField, ProposalRemindersField, RotateInboundAddress, TaxCalendarField, TaxCodeField, VatFilingPeriodField } from './fields.tsx';
import { CrmCustomFieldsSettings } from '../../components/crm-custom-fields-settings.tsx';
import { LoyaltyTiersSettings } from '../../components/loyalty-tiers-settings.tsx';
import { ReferralProgramPanel } from '../../components/referral-program-panel.tsx';
import { RepMailboxSettingsCard } from '../../components/rep-mailbox-settings-card.tsx';
import { Anchor, SettingsFrame, SettingsSection } from './frame.tsx';
import { MembersCard } from './members-card.tsx';
import { NotificationPreferences } from './notifications-card.tsx';
import { Offboarding } from './offboarding.tsx';
import { SETTINGS_CARD } from './tabs.ts';
import { TaxLookupSwitchCard } from './tax-lookup-switch-card.tsx';

// The eight tabs of Settings (ST-1, #3589; #3592; merged from eleven in lean nav F9, #4799), one screen each. A tab lists its cards in one column and stays under 1200 px at 1440 wide, which decides what sits together. The cards owned by another
// app (the booking and quote cards of Engage, the minutes templates of the meetings) have tabs of their own or sit under "Ứng dụng" until a later issue moves them into their own app's settings.
// A new card is one line in the page of its tab.

// Tổ chức: who the org is, what the tax office knows of it, and the legal entities its books are kept for.
export function SettingsOrgPage() {
  const t = useTranslations('settings');
  return (
    <SettingsFrame>
      {({ org, canManage, modules }) => (
        <>
          <Card padding="md" className="block min-w-0">
            <p className="text-sm font-semibold text-foreground">{t('org')}</p>
            <dl className="mt-3 space-y-3 text-sm">
              <div className="min-w-0">
                <dt className="text-subtle-foreground">{t('name')}</dt>
                <dd className="break-words text-foreground">{org.name}</dd>
              </div>
              <div className="min-w-0">
                <dt className="flex flex-wrap items-center gap-2 text-subtle-foreground">
                  <span>{t('slug')}</span>
                  {org.externallySynced && (
                    <Badge variant="secondary" data-testid="org-synced-badge">
                      <span aria-hidden="true">{t('orgSyncedBadge')}</span>
                      <span className="sr-only">{t('slugSyncedHint')}</span>
                    </Badge>
                  )}
                </dt>
                {org.externallySynced ? (
                  <>
                    <dd className="mt-1">
                      <Input
                        readOnly
                        aria-readonly="true"
                        aria-label={t('slug')}
                        aria-describedby="org-slug-synced-hint"
                        value={org.slug}
                        data-testid="org-slug-readonly"
                        className="max-w-xs cursor-default bg-muted/50 font-mono text-foreground"
                      />
                    </dd>
                    <dd id="org-slug-synced-hint" className="mt-1 break-words text-xs text-subtle-foreground">
                      {t('slugSyncedHint')}
                    </dd>
                  </>
                ) : org.role === 'owner' ? (
                  <OrgSlugField key={`slug:${org.slug}`} slug={org.slug} />
                ) : (
                  <dd className="break-all font-mono text-foreground">{org.slug}</dd>
                )}
              </div>
              {/* Global Mode v1 (#11155): region/pack, ISO-2 country, and base currency. */}
              <OrgLocaleField
                key={`locale:${org.slug}:${org.localizationPack}:${org.countryCode}:${org.baseCurrency}`}
                countryCode={org.countryCode}
                localizationPack={org.localizationPack}
                baseCurrency={org.baseCurrency}
                canManage={canManage}
              />
              {/* Keyed by org too: a value typed in one org must not stay in the form when the page shows another. */}
              <AddressField key={`address:${org.slug}:${org.address ?? ''}`} address={org.address ?? null} canManage={canManage} />
              {modules.includes('finance') && (
                <ContactEmailField key={`contact-email:${org.slug}:${org.contactEmail ?? ''}`} email={org.contactEmail ?? null} canManage={canManage} />
              )}
              <div className="min-w-0">
                <dt className="text-subtle-foreground">{t('inboundAddress')}</dt>
                <dd className="break-all font-mono text-foreground">{org.inboundAddress ?? t('inboundOff')}</dd>
                {/* Mail to an address retired in the last 30 days is dropped without a bounce; only the count is kept (#139). */}
                {(org.inboundDroppedCount ?? 0) > 0 && (
                  <dd className="mt-1 break-words text-xs text-warning" role="status">
                    {t('inboundDropped', { count: org.inboundDroppedCount ?? 0 })}
                  </dd>
                )}
              </div>
            </dl>
            {org.role === 'owner' && org.inboundAddress && <RotateInboundAddress />}
          </Card>
          {/* Vietnam tax registry lookup and Vietnam tax profile (MST, VAT filing period, VN tax calendar) are shown only for Vietnam pack orgs (#11155). */}
          {org.localizationPack !== 'global' && (
            <TaxLookupSwitchCard key={`tax-lookup-switch:${org.slug}`} canManage={canManage} />
          )}
          {/* What the tax office knows of the org: its tax code, VAT filing period and tax calendar, one value then "Sửa" each (ST-6). */}
          {modules.includes('finance') && org.localizationPack !== 'global' && (
          <Anchor id={SETTINGS_CARD.taxProfile}>
            <Card padding="md" className="block min-w-0">
              <h2 className="text-sm font-semibold text-foreground">{t('taxProfile')}</h2>
              <dl className="mt-3 space-y-3 text-sm">
                <TaxCodeField key={`tax-code:${org.slug}:${org.taxCode ?? ''}`} taxCode={org.taxCode ?? null} canManage={canManage} name={org.name} address={org.address ?? null} />
                <VatFilingPeriodField key={`vat-filing-period:${org.slug}:${org.vatFilingPeriod ?? ''}`} period={org.vatFilingPeriod ?? null} canManage={canManage} />
                <TaxCalendarField key={`tax-calendar:${org.slug}`} canManage={canManage} />
              </dl>
            </Card>
          </Anchor>
          )}
          {/* The legal entities the books are kept for (#1278), with the finance module; owners and admins only. */}
          {modules.includes('finance') && canManage && (
            <Anchor id={SETTINGS_CARD.legalEntities}>
              <LegalEntitiesCard key={`legal-entities:${org.slug}`} />
            </Anchor>
          )}
        </>
      )}
    </SettingsFrame>
  );
}

// Thành viên và quyền: the members and their roles, the invitations, and the approval rule with its reminders.
export function SettingsMembersPage() {
  const search: { invite?: string } = useSearch({ strict: false });
  return (
    <SettingsFrame>
      {({ org, me, canManage, isOwner, modules }) => (
        <>
          <MembersCard key={`members:${org.slug}`} members={org.members} me={me?.userId} isOwner={isOwner} canManage={canManage} inviteEmail={search.invite} />
          {/* Who approves the ledger's proposals (#1425), with the finance module; every member sees it, owners switch it. The reminders of a proposal nobody has decided sit under the rule (ST-6). */}
          {modules.includes('finance') && (
            <ApprovalPresetCard key={`approval-preset:${org.slug}:${org.approvalPreset}`} preset={org.approvalPreset} isOwner={isOwner}>
              <dl className="mt-4 border-t pt-4 text-sm">
                <ProposalRemindersField key={`proposal-reminders:${org.slug}`} canManage={canManage} />
              </dl>
            </ApprovalPresetCard>
          )}
        </>
      )}
    </SettingsFrame>
  );
}

// Ứng dụng: which apps the company uses (ADR-0053, #3312; every member sees the list, owners and admins switch it), then the retention of Engage's conversations and the meetings' minutes templates.
export function SettingsAppsPage() {
  return (
    <SettingsFrame>
      {({ org, canManage, modules }) => (
        <>
          <OrgAppsCard key={`org-apps:${org.slug}`} />
          {/* How long Engage's conversations are kept (CV6, #2305; moved here from the Inbox, #3582), with the social module; owners and admins. */}
          {modules.includes('social') && canManage && <ConversationRetentionCard key={`conversation-retention:${org.slug}`} />}
          {/* The minutes templates the org writes (#3578): owners and admins write them, every member picks one in a meeting. */}
          {modules.includes('meetings') && canManage && <MinutesTemplatesCard key={`minutes-templates:${org.slug}`} />}
          {/* The org's own terms (#4043): owners and admins keep them; nobody else reads the list. */}
          {modules.includes('meetings') && canManage && <GlossaryCard key={`glossary:${org.slug}`} />}
        </>
      )}
    </SettingsFrame>
  );
}

// Bán hàng (lean nav F9, #4799): the pages Bán hàng, Báo giá and Lịch hẹn in one, as three collapsible sections. The first the person can open starts open; a link to a card (#fragment) opens the section that holds it. The sales
// process and the quotes are owners' and admins', with the crm module (the wake rules also with social); the member's own working hours and the booking pages' event types (crm) are everyone's.
const SALES_SECTION_CARDS = {
  sales: [SETTINGS_CARD.salesProcess, 'conversation-faq', 'conversation-comment-automation', 'conversation-routing', 'whatsapp-templates'],
  repMailbox: [SETTINGS_CARD.repMailbox],
  customFields: [SETTINGS_CARD.crmCustomFields],
  loyalty: [SETTINGS_CARD.crmLoyalty],
  referrals: [SETTINGS_CARD.crmReferrals],
  quotes: [SETTINGS_CARD.quoteSettings],
  bookings: [SETTINGS_CARD.bookingSettings, SETTINGS_CARD.bookingEventTypes],
} as const;
// The section a #fragment names, of the sections the page shows; null when it names none of them.
const namedSection = <K extends string>(cards: Record<K, readonly string[]>, hash: string, shown: readonly K[]): K | null => {
  const target = decodeURIComponent(hash.replace(/^#/, ''));
  return shown.find((key) => cards[key].includes(target)) ?? null;
};

export function SettingsSalesPage() {
  const root = useTranslations();
  const { hash } = useLocation();
  return (
    <SettingsFrame>
      {({ org, me, canManage, modules }) => {
        const crm = modules.includes('crm');
        const showSales = canManage && (crm || modules.includes('social'));
        const showRepMailbox = crm && org.role !== 'viewer';
        const showQuotes = canManage && crm;
        const shown = [
          ...(showSales ? (['sales'] as const) : []),
          ...(showRepMailbox ? (['repMailbox'] as const) : []),
          ...(showQuotes ? (['customFields', 'loyalty', 'referrals', 'quotes'] as const) : []),
          'bookings' as const,
        ];
        // The section a link names opens, and nothing else: opening a booking card does not build the sales process, which sets up the default stages when it shows. With no link, the sections are closed (three
        // open cards are 1248 px tall at 1440 wide, over the page rule) unless the page has one section only, which is open.
        const first = namedSection(SALES_SECTION_CARDS, hash, shown) ?? (shown.length === 1 ? shown[0] : null);
        return (
          <>
            {showSales && (
              <SettingsSection id="sales" title={root('nav.settingsSales')} cards={SALES_SECTION_CARDS.sales} defaultOpen={first === 'sales'}>
                {/* The deal board's stages and the reminder for forgotten deals (#3647), with the crm module; owners and admins. */}
                {crm && <SalesProcessCard key={`sales-process:${org.slug}`} />}
                {/* When the inbox and the CRM raise work (Engage's wake rules, #3862): the hours and days after which Home and an AI coworker are told; owners and admins. Here, with the other follow-up rules, not on the crowded Apps tab. */}
                <EngageWakeRulesCard key={`engage-wake-rules:${org.slug}`} />
                {/* One fixed away message outside working hours (#6830, owner decision 2026-12-06): Messenger and Zalo OA only, text approved once by owner/admin. */}
                <AwayAutoReplyCard key={`away-auto-reply:${org.slug}`} />
                {/* Owner-approved fixed keyword/FAQ auto-replies and Uy/Dy weekly repeated-question mining (#12306, Wave E4). */}
                <ConversationFaqCard key={`conversation-faq:${org.slug}`} />
                {/* Facebook/Instagram comment anti-sniping auto-hide and keyword comment-to-DM funnel (#12845, Wave I1). */}
                <ConversationCommentAutomationCard key={`conversation-comment-automation:${org.slug}`} orgSlug={org.slug} />
                {/* Opt-in deterministic Inbox smart routing, team auto-assignment rules, overdue-reply threshold, and Uy workload bottleneck digest (#12124, Wave D4). */}
                <ConversationRoutingCard key={`conversation-routing:${org.slug}`} members={org.members} />
                {/* Fixed Zalo OA share-info card copy (#8183, owner decision 2026-12-12): owner-configured title & subtitle for Decree 13 consent capture. */}
                <ZaloShareInfoCard key={`zalo-share-info:${org.slug}`} />
                {/* Zalo OA follower broadcast (#8182, owner decision 2026-12-12): owner-configured monthly VND cap (default 0), 7-day cooldown, AI-off composer and Uy drafts. */}
                <ZaloBroadcastPanel key={`zalo-broadcast:${org.slug}`} isOwner={org.role === 'owner'} />
                {/* WhatsApp Business outbound templates under monthly VND cap (#9795): server-owned fixed templates, PDPL consent, Dy proposals, and AI-off send controls. */}
                {crm && <WhatsAppTemplatesCard key={`whatsapp-templates:${org.slug}`} canManage={canManage} />}
              </SettingsSection>
            )}
            {showRepMailbox && (
              <SettingsSection id="rep-mailbox" title={root('repMailbox.sectionTitle')} cards={SALES_SECTION_CARDS.repMailbox} defaultOpen={first === 'repMailbox'}>
                {/* Per-rep 2-way Gmail and Microsoft 365 mailbox sync (#13111, Wave J4): every non-viewer member connects their own mailbox. */}
                <RepMailboxSettingsCard key={`rep-mailbox:${org.slug}`} slug={org.slug} canEdit={org.role !== 'viewer'} />
              </SettingsSection>
            )}
            {showQuotes && (
              <SettingsSection id="crm-custom-fields" title={root('crmCustomFields.sectionTitle')} cards={SALES_SECTION_CARDS.customFields} defaultOpen={first === 'customFields'}>
                <CrmCustomFieldsSettings key={`crm-custom-fields:${org.slug}`} canManage={canManage} />
              </SettingsSection>
            )}
            {showQuotes && (
              <SettingsSection id="crm-loyalty" title={root('contacts.loyalty.settings.sectionTitle')} cards={SALES_SECTION_CARDS.loyalty} defaultOpen={first === 'loyalty'}>
                <LoyaltyTiersSettings key={`crm-loyalty:${org.slug}`} canManage={canManage} />
              </SettingsSection>
            )}
            {showQuotes && (
              <SettingsSection id="crm-referrals" title={root('deals.referrals.sectionTitle')} cards={SALES_SECTION_CARDS.referrals} defaultOpen={first === 'referrals'}>
                <ReferralProgramPanel key={`crm-referrals:${org.slug}`} canManage={canManage} canEdit={org.role !== 'viewer'} compactSettings />
              </SettingsSection>
            )}
            {showQuotes && (
              <SettingsSection id="quotes" title={root('nav.settingsQuotes')} cards={SALES_SECTION_CARDS.quotes} defaultOpen={first === 'quotes'}>
                {/* The letterhead, bank note, defaults and logo of the org's quotes (#3645), with the crm module; owners and admins. */}
                <QuoteSettingsCard key={`quote-settings:${org.slug}`} />
              </SettingsSection>
            )}
            <SettingsSection id="bookings" title={root('nav.settingsBookings')} cards={SALES_SECTION_CARDS.bookings} defaultOpen={first === 'bookings'}>
              {/* The member's own working hours and days off (#1313). */}
              <WorkingHoursCard key={`working-hours:${org.slug}`} canEdit={org.role !== 'viewer'} />
              {/* The booking pages' event types (#1314), with the crm module. */}
              {crm && me && <EventTypesCard key={`event-types:${org.slug}`} slug={org.slug} orgName={org.name} members={org.members} me={me.userId} role={org.role} />}
            </SettingsSection>
          </>
        );
      }}
    </SettingsFrame>
  );
}

function GlobalBooksSettingsSlot({
  slug,
  role,
  countryCode,
}: {
  slug: string;
  role: string | null | undefined;
  countryCode?: string | null | undefined;
}) {
  const { entities, entityId, settled } = useLegalEntity(slug);
  const chosenEntity =
    entities.find((e) => e.id === entityId) ??
    entities.find((e) => e.isDefault) ??
    entities[0];
  return (
    <GlobalBooksSettingsCard
      key={`global-books-settings:${slug}:${entityId ?? 'default'}`}
      role={role}
      countryCode={countryCode}
      isGlobalOrg
      legalEntityId={entityId ?? undefined}
      entityKind={chosenEntity?.kind}
      entityName={entities.length > 1 ? chosenEntity?.name : undefined}
      hasOtherEntities={entities.length > 1}
      ready={settled}
    />
  );
}

// Kế toán và thuế, with the finance module: the master data the books and the exports read.
export function SettingsAccountingPage() {
  const tPartner = useTranslations('accountingPartnerSettings');
  return (
    <SettingsFrame>
      {({ org, canManage }) => {
        const isGlobal = isGlobalPack(org);
        return (
          <>
            {isGlobal && <GlobalFinanceInfoNote />}
            {/* International accounting standard settings card (#11660, Refs #11253) for Global orgs. */}
            {isGlobal && (
              <Anchor id={SETTINGS_CARD.booksRegime}>
                <GlobalBooksSettingsSlot slug={org.slug} role={org.role} countryCode={org.countryCode} />
              </Anchor>
            )}
            {/* The regime the books follow, Circular 133 or 99, and the switch (#1403). Every member reads it; an owner chooses, an owner or an admin takes a choice back. */}
            {!isGlobal && (
              <Anchor id={SETTINGS_CARD.booksRegime}>
                <BooksRegimeCard key={`books-regime:${org.slug}`} role={org.role} />
              </Anchor>
            )}
            {/* Circular 58/2026/TT-BTC micro-enterprise opt-in profile (#8905, TT58-1; parent #8461). Optional view over TT133, Draft/Preview until #61. */}
            {!isGlobal && (
              <Anchor id={SETTINGS_CARD.tt58Profile}>
                <Tt58ProfileCard key={`tt58-profile:${org.slug}`} role={org.role} />
              </Anchor>
            )}
            {/* The chart of accounts belongs to the finance module (#319, #12112). */}
            <Anchor id={SETTINGS_CARD.chartOfAccounts}>
              <ChartOfAccountsCard key={`chart-of-accounts:${org.slug}`} canManage={canManage} isGlobal={isGlobal} orgSlug={org.slug} />
            </Anchor>
            {/* The MISA codes of stock purchases (#1398), for the goods purchase export. */}
            {!isGlobal && (
              <Anchor id={SETTINGS_CARD.misaGoodsCodes}>
                <MisaGoodsCodesCard key={`misa-goods:${org.slug}`} canManage={canManage} />
              </Anchor>
            )}
            {/* The account rules learned from approvals, and keyword rules (#1399). */}
            <Anchor id={SETTINGS_CARD.accountRules}>
              <AccountRulesCard key={`account-rules:${org.slug}`} canManage={canManage} />
            </Anchor>
            <Card className="block divide-y p-0">
              <Anchor id={SETTINGS_CARD.bankPartyRules}>
                <BankPartyRulesCard embedded key={`bank-party-rules:${org.slug}`} canManage={canManage} />
              </Anchor>
              {/* Learned bank-line account rules when no party is named (#5427). */}
              <Anchor id={SETTINGS_CARD.bankAccountRules}>
                <BankAccountRulesCard embedded key={`bank-account-rules:${org.slug}`} canManage={canManage} />
              </Anchor>
            </Card>
            {/* The VAT of marketplace sales (#4303): one closed line until opened, only where marketplace sales can exist. */}
            {!isGlobal && <MarketplaceVatRateCard key={`marketplace-vat-rate:${org.slug}`} role={org.role} />}
            {/* Accounting Partner Connect (#11761, Refs #11267, ADR-0070): collapsed by default so SettingsAccountingPage stays under 1200 px; opens automatically when linked via #accounting-partner. */}
            <SettingsSection
              id="accounting-partner"
              title={tPartner('title')}
              cards={[SETTINGS_CARD.accountingPartner]}
              defaultOpen={false}
            >
              <Anchor id={SETTINGS_CARD.accountingPartner}>
                <AccountingPartnerSettingsCard key={`accounting-partner:${org.slug}`} canManage={canManage} members={org.members} />
              </Anchor>
            </SettingsSection>
          </>
        );
      }}
    </SettingsFrame>
  );
}

// Kết nối, with the finance or sign module: the bank feed, the e-invoice provider, the numbers of the bank accounts, eSign setup (#4797), and the connections of other AI tools (lean nav F8, #4798).
export function SettingsConnectionsPage() {
  const t = useTranslations('settings');
  const root = useTranslations();
  return (
    <SettingsFrame
      actions={({ org }) => (
        <Link
          to="/$slug/settings/integrations"
          params={{ slug: org.slug }}
          className={buttonVariants({ variant: 'outline', size: 'lg' })}
          data-testid="settings-integrations-hub-link"
        >
          {root('integrationsHub.openHub')}
        </Link>
      )}
    >
      {({ org, canManage, modules }) => (
        <>
          {/* The bank feed (ADR-0039, #2099) and the e-invoice provider (ADR-0044, #2501), each only where the deployment offers one or the org has one connected. */}
          {modules.includes('finance') && (
            <IntegrationsSection
              key={`integrations:${org.slug}`}
              role={org.role}
              orgSlug={org.slug}
              isGlobalPack={isGlobalPack(org)}
            />
          )}
          {/* The numbers of the bank accounts (#2183): how a statement file finds its account without a bank feed; owners and admins. */}
          {modules.includes('finance') && canManage && (
            <Anchor id={SETTINGS_CARD.bankAccountNumbers}>
              <BankAccountNumbersCard
                key={`bank-account-numbers:${org.slug}`}
                canManage={canManage}
                isGlobal={isGlobalPack(org)}
                orgSlug={org.slug}
              />
            </Anchor>
          )}
          {/* eSign CA, company stamps, playbook rules, API keys, and deposit profile (#4797): one click from Settings when eSign is installed. */}
          {modules.includes('sign') && (
            <Anchor id={SETTINGS_CARD.signSettings}>
              <Card padding="md" className="flex-row flex-wrap items-center justify-between gap-3" data-testid="settings-sign-card">
                <div className="min-w-0 flex-1 space-y-1">
                  <h2 className="text-sm font-semibold text-foreground">{root('nav.apps.sign')}</h2>
                  <p className="text-sm text-subtle-foreground">{t('signSettingsHint')}</p>
                </div>
                <Link
                  to="/$slug/sign/settings"
                  params={{ slug: org.slug }}
                  className={buttonVariants({ variant: 'outline', size: 'lg' })}
                  data-testid="settings-sign-link"
                >
                  {root('nav.signSettings')}
                </Link>
              </Card>
            </Anchor>
          )}
          {/* Unified organization API keys (#10368), External Email API v1.1 signed delivery webhooks (#10370), Pillar 3 External MCP Connectors (#11758), and Hosted Mail Domains (#13551): share one collapsed section so Connections stays under 1200 px; opens automatically when linked via #org-api-keys, #email-webhooks, #external-mcp-connectors, or #mail-hosted-domains. */}
          <SettingsSection
            id="org-api-keys"
            title={modules.includes('email') ? t('emailWebhooks.combinedSectionTitle') : t('apiKeys.sectionTitle')}
            cards={[
              SETTINGS_CARD.orgApiKeys,
              ...(modules.includes('email') ? [SETTINGS_CARD.emailWebhooks] : []),
              SETTINGS_CARD.externalMcpConnectors,
              ...(modules.includes('mail') ? [SETTINGS_CARD.mailHostedDomains] : []),
            ]}
            defaultOpen={false}
          >
            <Anchor id={SETTINGS_CARD.orgApiKeys}>
              <OrgApiKeysCard key={`org-api-keys:${org.slug}`} slug={org.slug} role={org.role} />
            </Anchor>
            {modules.includes('email') && (
              <Anchor id={SETTINGS_CARD.emailWebhooks}>
                <EmailWebhooksCard key={`email-webhooks:${org.slug}`} slug={org.slug} role={org.role} />
              </Anchor>
            )}
            <Anchor id={SETTINGS_CARD.externalMcpConnectors}>
              <ExternalMcpConnectorsCard key={`external-mcp:${org.slug}`} canManage={canManage} />
            </Anchor>
            {modules.includes('mail') && (
              <Anchor id={SETTINGS_CARD.mailHostedDomains}>
                <MailHostedDomainsCard key={`mail-hosted:${org.slug}`} slug={org.slug} role={org.role} members={org.members} />
              </Anchor>
            )}
          </SettingsSection>
          {/* The connections of other AI tools (MCP) sit here with the other integrations (lean nav F8, #4798); the route keeps its address, and the deployment's rule (`aiConnectionsVisible`) still decides whether it shows. */}
          {aiConnectionsVisible(getConfig().mcpEnabled) && (
            <Card padding="md" className="flex-row flex-wrap items-center justify-between gap-3" data-testid="settings-ai-connections-card">
              <div className="min-w-0 flex-1 space-y-1">
                <h2 className="text-sm font-semibold text-foreground">{root('nav.apps.ai')}</h2>
                <p className="text-sm text-subtle-foreground">{t('aiConnectionsHint')}</p>
              </div>
              <Link
                to="/$slug/ai-connections"
                params={{ slug: org.slug }}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
                data-testid="settings-ai-connections-link"
              >
                {root('nav.aiConnections')}
              </Link>
            </Card>
          )}
        </>
      )}
    </SettingsFrame>
  );
}

// Tài khoản của tôi (lean nav F9, #4799): the person's own account in two collapsible sections, the security of the account (second factor, devices, meeting platform connections; the team's extension devices for owners and
// admins) and the notice preferences (NT-1, #3592: which notices the member gets and the daily brief by email, theirs alone). The security section starts open; a link to a notification card (#fragment, the daily brief mail's
// turn-off link) opens the other.
const ACCOUNT_SECTION_CARDS = {
  profile: [SETTINGS_CARD.profileAvatar],
  security: [SETTINGS_CARD.twoFactor, SETTINGS_CARD.sessions, SETTINGS_CARD.meetingPlatforms],
  notifications: [SETTINGS_CARD.notifications, SETTINGS_CARD.todayMail],
} as const;

export function SettingsSecurityPage() {
  const t = useTranslations('settings');
  const root = useTranslations();
  const { hash } = useLocation();
  const first = namedSection(ACCOUNT_SECTION_CARDS, hash, ['profile', 'security', 'notifications']) ?? 'security';
  return (
    <SettingsFrame>
      {({ org, me, canManage, modules }) => {
        const myAvatarFileId = me ? (org.members.find((m) => m.userId === me.userId)?.avatarFileId ?? null) : null;
        return (
        <>
          {me && (
            <SettingsSection id="profile" title={t('profileAvatar.title')} cards={ACCOUNT_SECTION_CARDS.profile} defaultOpen={first === 'profile'}>
              <Anchor id={SETTINGS_CARD.profileAvatar}>
                <ProfileAvatarCard
                  key={`profile-avatar:${org.slug}:${me.userId}`}
                  orgSlug={org.slug}
                  userId={me.userId}
                  displayName={me.displayName}
                  email={me.email}
                  avatarFileId={myAvatarFileId}
                />
              </Anchor>
            </SettingsSection>
          )}
          <SettingsSection id="security" title={t('accountSecurity')} cards={ACCOUNT_SECTION_CARDS.security} defaultOpen={first === 'security'}>
            <Anchor id={SETTINGS_CARD.twoFactor}>
              <TwoFactorCard />
            </Anchor>
            {me && (
              <Anchor id={SETTINGS_CARD.sessions}>
                <MySessions userId={me.userId} />
              </Anchor>
            )}
            {/* The member's own meeting platform connections (C1, #3173): the recordings they hold are suggested on the Meetings tab. */}
            {modules.includes('meetings') && (
              <Anchor id={SETTINGS_CARD.meetingPlatforms}>
                <MeetingPlatforms canConnect={org.role !== 'viewer'} />
              </Anchor>
            )}
            {/* Connected devices (the extension, and Ludy Desktop since ADR-0055 slice 2, #4515): not tied to the meetings module, the desktop app is a general client. */}
            <ExtensionDevices />
            {/* The other members' connected devices (#2868); owners and admins. */}
            {canManage && me && (org.role === 'owner' || org.role === 'admin') && (
              <OrgExtensionDevices key={`org-extension-devices:${org.slug}`} members={org.members} viewerRole={org.role} me={me.userId} />
            )}
          </SettingsSection>
          <SettingsSection id="notifications" title={root('nav.settingsNotifications')} cards={ACCOUNT_SECTION_CARDS.notifications} defaultOpen={first === 'notifications'}>
            <NotificationPreferences key={`notification-preferences:${org.slug}`} />
          </SettingsSection>
        </>
        );
      }}
    </SettingsFrame>
  );
}

// Dữ liệu và xóa tổ chức: the personal-data and audit screens, and the owner's offboarding.
export function SettingsDataPage() {
  const t = useTranslations('settings');
  const root = useTranslations();
  return (
    <SettingsFrame>
      {({ org, canManage, isOwner }) => (
        <>
          {canManage && (
            <Card padding="md" className="block">
              <h2 className="text-sm font-semibold text-foreground">{t('dataRecords')}</h2>
              <p className="mt-1 text-sm text-subtle-foreground">{t('dataRecordsHint')}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Link to="/$slug/personal-data" params={{ slug: org.slug }} className={buttonVariants({ variant: 'outline', size: 'lg' })}>
                  {root('personalData.open')}
                </Link>
                <Link to="/$slug/audit" params={{ slug: org.slug }} className={buttonVariants({ variant: 'outline', size: 'lg' })}>
                  {root('audit.open')}
                </Link>
              </div>
            </Card>
          )}
          {isOwner ? (
            <Offboarding name={org.name} slug={org.slug} />
          ) : (
            <Card padding="md" className="block">
              <p className="text-sm text-muted-foreground">{t('dataOwnerOnly')}</p>
            </Card>
          )}
        </>
      )}
    </SettingsFrame>
  );
}
