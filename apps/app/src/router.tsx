import './zod-jitless.ts';
// Register route-focus's popstate listener before createRouter() attaches its own: AT_TARGET listeners on window run in
// registration order, so with OrgLayout lazy-loaded this must run before router creation (#2115, #8173).
import './lib/route-focus.ts';
import { CAREERS_PAGE_PREFIX, CUSTOMER_PORTAL_PAGE_PATH, FEEDBACK_PAGE_PATH, GIFT_CARD_PAGE_PATH, HR_ATTENDANCE_QR_TOKEN_MAX, HR_INTERVIEW_BOOKING_PAGE_PATH, HR_PREBOARDING_PAGE_PATH, MESSENGER_OBJECT_TYPES, MINUTES_PAGE_PATH, NOTEBOOK_SHARE_PAGE_PREFIX, NOTE_SHARE_PAGE_PREFIX, ORDER_PAGE_PATH, PROJECT_INTAKE_PAGE_PREFIX, PROJECT_PORTAL_PAGE_PREFIX, PROJECT_WORK_ORDER_PAGE_PREFIX, ROADMAP_PAGE_PREFIX, type MessengerObjectType } from '@ludy/kernel-contract';
import { Suspense, useState } from 'react';
import { createPublicSubdomainRewrite } from './lib/public-portal-url.ts';
import { Outlet, createRootRoute, createRoute, createRouter, lazyRouteComponent, notFound, redirect, useParams, useSearch, type RouteComponent } from '@tanstack/react-router';
import type { FetchInfiniteQueryOptions, FetchQueryOptions, QueryKey } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { ensureLocaleChunksLoaded, type LocaleChunkId } from './i18n/runtime.ts';
import { Button } from '@ludy/ui/components/button';
import { AppErrorPage } from './components/app-error-page.tsx';
import { DesktopDragStrip } from './components/desktop-drag-strip.tsx';
import { ScreenTitle } from './components/ui.tsx';
import { VnOnlyRouteGuard } from './components/vn-only-guard.tsx';
import { getCurrentOrg, isUnauthenticated, orpc, queryClient, setCurrentOrg } from './lib/api.ts';
import { isMfaRequired, isOrgAccessRevoked } from './lib/errors.ts';
import { accessToken, auth, getConfig, needsSecondFactor, needsSecondFactorNow, passwordResetBlocked, peekCallbackNotice, setCallbackNotice } from './lib/auth.ts';
import {
  clearOauthAccountNotAllowed,
  clearOauthLoginAttempt,
  clearOauthMfaAttempt,
  clearOauthSignedOut,
  detectDesktopOauthRedirectUri,
  isPostLogoutRedirectPending,
  maybeRedirectOauthLoginBeforeLoad,
} from './lib/oauth-login.ts';
import { normalizeCrmViewId, readStoredCrmView } from './lib/crm-view-prefs.ts';
import { normalizeDealView, type DealView } from './lib/deal-board.ts';
import { landingFor } from './lib/clients.ts';
import { parseHouseholdSearch, type HouseholdSearch } from './lib/household-search.ts';
import { parseAccountingOverviewSearch } from './lib/finance-overview.ts';
import { effectiveModules, outsideInstalled, screenInstalled, type OrgAppRow } from './lib/modules.ts';
import {
  maybeBounceOAuthCallbackOrigin,
  oauthBounceProviderForSurface,
  peekOAuthHandoff,
  type OAuthSurface,
} from './lib/oauth.ts';
import { isReservedNonOrgSlug } from './lib/org-path.ts';
import { installedModules, setOrgModules } from './lib/org-modules.ts';
import { pendingInvite, rememberInvite, takeTokenFromHash } from './lib/invite.ts';
import {
  CONNECT_DONE_PATH,
  CONNECT_PATH,
  LEGACY_CONNECT_PATH,
  forgetDesktopSignInOff,
  isDesktopSignInOffRequest,
  parseConnectRequest,
  pendingConnect,
  pendingDesktopSignInOff,
  rememberConnect,
  rememberDesktopSignInOff,
} from './lib/extension-connect.ts';
import { pendingInteraction, rememberInteraction, wellFormedUid } from './lib/oauth-consent.ts';
import { legacySettingsTab, MOVED_SETTINGS_PAGES, SETTINGS_CARD, SETTINGS_TAB_TO } from './routes/settings/tabs.ts';
import { inboxCountsInput, parseConversationInboxSearch } from './lib/conversation-inbox.ts';
import { defaultInboxGetInput, normalizeInboxUuid } from './lib/inbox-prefetch.ts';
import { defaultVoucherGetInput, normalizeVoucherUuid } from './lib/vouchers-prefetch.ts';
import { OCCASION_IDS } from './lib/social-occasions.ts';
import { parsePlanSearch } from './lib/social-plan-export.ts';
import { parseSocialSearch } from './lib/social.ts';
import { parseSocialListeningSearch } from './lib/social-listening.ts';
import { parseJournalSearch, parseTextSearch } from './lib/search.ts';
import { OPEN_TASK_STATUSES, parseTasksSearch } from './lib/agents.ts';
import { chooseEntity, keptEntity, type VisibleEntity } from './lib/legal-entity-choice.ts';
import { ROUTE_PREFETCH_DELAY_MS, prefetchOrgInfiniteQuery, prefetchOrgQuery } from './lib/route-prefetch.ts';
import {
  canPrefetchCalendarUnifiedRange,
  defaultCalendarUnifiedRangeInput,
  readCalendarLayerPrefs,
} from './lib/calendar-range.ts';
import {
  CRM_PARTY_VIEW_SCOPE,
  contactsListOrgQueryKey,
  defaultContactsListPageInput,
  defaultCrmCustomFieldsListInput,
  defaultCrmLoyaltyTiersInput,
  defaultMailFolderListInput,
  defaultMailMailboxListInput,
  defaultMailProviderStatusInput,
  defaultMailThreadListInput,
  defaultSavedViewsListInput,
  defaultVyActivityListInput,
  defaultVyOutputsListInput,
  defaultVyPendingInboxInput,
  defaultVyRoutinesListInput,
  defaultVyTasksListInput,
  resolveActiveMailFolder,
  resolveActiveMailMailbox,
} from './lib/rail-route-prefetch.ts';
import {
  cancelPendingHydration,
  confirmOrgAccess,
  consumeBootHydratedOrg,
  evictOrgScopedQueriesFromMemory,
  getHydratedQueryUpdatedAt,
  getSessionValidationToken,
  hydrateOrgContentQueryCache,
  hydrateOrgQueryCache,
  isOrgAccessConfirmed,
  isSessionValidationTokenCurrent,
  recordLiveMeOrgMappings,
  resolveKnownOrgId,
  resolveLiveVerifiedOrgId,
  revokeOrgAccessConfirmation,
  wipeQueryCache,
  type SessionValidationToken,
} from './lib/query-cache-idb.ts';
import { buildDefaultViewTransitionOption } from './lib/view-transitions.ts';
import { bumpCacheEpoch, getCacheEpoch } from './lib/cache-epoch.ts';
import { defaultMailThreadGetInput, invalidateAllMailPrefetch, normalizeMailUuid, prefetchMailThread } from './lib/mail-prefetch.ts';
import { browserTimeZone } from './lib/my-work.ts';
import { readMyWorkDisplayPrefs } from './lib/my-work-display-prefs.ts';
import { projectsInstalled } from './lib/projects.ts';
import { parseNotesSearch } from './lib/notes.ts';
import { parseAdsSearch } from './lib/ads.ts';
import { parseEmailSearch } from './lib/email-search.ts';
import { parseSalesInvoiceHandoffSearch } from './lib/project-acceptance-pdf.ts';
import { parseCampaignsSearch } from './lib/ads-campaigns.ts';
import { parseReportsSearch } from './lib/reports.ts';
import { parseLedgerSearch } from './lib/ledger.ts';
import { parseInboxSearch } from './lib/review.ts';
import { parseAuditSearch } from './lib/audit.ts';
import { parsePeriodSearch } from './lib/vat.ts';
import { parsePortalSearch } from './lib/portal-list.ts';
import { parseFctSearch } from './lib/fct.ts';
import { parseTaxCalendarSearch } from './lib/tax-calendar-hub.ts';
import { parseNotificationsSearch } from './lib/notifications.ts';
import { parseVouchersSearch } from './lib/vouchers.ts';
import { SHARE_PATH, forgetShare, pendingShare, readShareFragment, readShareOrg, rememberShare } from './lib/social-share.ts';
import { RecordingChip } from './components/recording-chip.tsx';
import { RecordingHost } from './components/recording-host.tsx';
import { RoutePendingSkeleton } from './components/route-pending-skeleton.tsx';
import { Toaster } from './components/toaster.tsx';
import { parseSignBulkSearch } from './lib/sign-bulk-search.ts';
import { parseSignTemplatesSearch } from './lib/sign-templates-search.ts';
import {
  SIGN_DIRECT_PAGE_PATH,
  SIGN_PAGE_PATH,
  SIGN_PUBLIC_HUB_PAGE_PREFIX,
  SIGN_VERIFY_PAGE_PATH,
} from './lib/sign-hash.ts';
import { enforceSessionGuard, ensureSignedOutListener } from './lib/ceremony-boot.ts';
import { parseClipParam, parseHighlightIdParam } from './lib/meeting-clips.ts';
import { parseDeepLinkSeconds } from './lib/meeting-instant-search-highlight.ts';
import { isMeetingDetailTab } from './lib/meeting-detail-tab.ts';
import { parseMeetingReelSearch, type MeetingReelSearch } from './lib/meeting-reel.ts';
import { parseMeetingKnowledgeSearch, type MeetingKnowledgeSearch } from './lib/meeting-knowledge-search.ts';
import { parseMeetingInsightsSearch, type MeetingInsightsSearch } from './lib/meeting-team-insights.ts';

// Load each route's JS bundle and its required locale chunks in parallel so navigation never flashes missing keys (#8173, #12172).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyPage<T extends Record<string, any>, TKey extends keyof T = 'default'>(
  chunks: readonly LocaleChunkId[],
  importer: () => Promise<T>,
  exportName?: TKey,
) {
  return lazyRouteComponent(async () => {
    const [mod] = await Promise.all([importer(), ensureLocaleChunksLoaded(chunks)]);
    return mod;
  }, exportName);
}

const PublishHoldBanner = lazyPage(['core', 'social'], () => import('./components/social-publish-hold.tsx'), 'PublishHoldBanner');
const SocialOAuthResultDialog = lazyPage(['core', 'email-ads', 'social'], () => import('./components/social-oauth-result.tsx'), 'SocialOAuthResultDialog');

// The result of an OAuth connection that just came back to this screen, in a dialog over it (#12694). Its code and words load only
// when there is one, so an ordinary visit to the screen downloads neither.
function OAuthResultHost({ slug, surface }: { slug: string; surface: OAuthSurface }) {
  const [waiting] = useState(() => peekOAuthHandoff(slug, surface) !== null);
  if (!waiting) return null;
  return (
    <Suspense fallback={null}>
      <SocialOAuthResultDialog slug={slug} surface={surface} />
    </Suspense>
  );
}

// The page keeps its own preload, so pointing at its link still fetches it ahead.
function withOAuthResult(Page: RouteComponent, surface: OAuthSurface): RouteComponent {
  const PageWithOAuthResult: RouteComponent = () => {
    const { slug } = useParams({ strict: false }) as { slug: string };
    return (
      <>
        <Page />
        <OAuthResultHost key={slug} slug={slug} surface={surface} />
      </>
    );
  };
  if (Page.preload) PageWithOAuthResult.preload = Page.preload;
  return PageWithOAuthResult;
}

const AdsPage = lazyPage(['core', 'email-ads', 'finance'], () => import('./routes/ads.tsx'), 'AdsPage');
const EmailPage = lazyPage(['core', 'email-ads', 'social'], () => import('./routes/email.tsx'), 'EmailPage');
const MailPage = lazyPage(['core', 'email-ads', 'settings'], () => import('./routes/mail.tsx'), 'MailPage');
const MessengerPage = lazyPage(['core', 'crm'], () => import('./routes/messenger.tsx'), 'MessengerPage');
const AnalyticsPage = lazyPage(['core'], () => import('./routes/analytics.tsx'), 'AnalyticsPage');
const AdsCampaignsPage = lazyPage(['core', 'email-ads', 'finance'], () => import('./routes/ads-campaigns.tsx'), 'AdsCampaignsPage');
const AppsPage = lazyPage(['core', 'settings'], () => import('./routes/apps.tsx'), 'AppsPage');
const AgentsPage = lazyPage(['core', 'settings'], () => import('./routes/agents.tsx'), 'AgentsPage');
const AgentProfilePage = lazyPage(['core', 'settings'], () => import('./routes/agent-profile.tsx'), 'AgentProfilePage');
const AiConnectionsPage = lazyPage(['core', 'settings'], () => import('./routes/ai-connections.tsx'), 'AiConnectionsPage');
const AiFlowsPage = lazyPage(['core', 'settings'], () => import('./routes/ai-flows.tsx'), 'AiFlowsPage');
const AiUsagePage = lazyPage(['core', 'settings'], () => import('./routes/ai-usage.tsx'), 'AiUsagePage');
const AuditPage = lazyPage(['core', 'commands', 'settings'], () => import('./routes/audit.tsx'), 'AuditPage');
const PersonalDataPage = lazyPage(['core', 'crm'], () => import('./routes/personal-data.tsx'), 'PersonalDataPage');
const AuthPage = lazyPage(['core'], () => import('./routes/auth.tsx'), 'AuthPage');
const DocumentsPage = lazyPage(['core', 'finance', 'notes'], () => import('./routes/documents.tsx'), 'DocumentsPage');
const IntakePage = lazyPage(['core', 'finance'], () => import('./routes/intake.tsx'), 'IntakePage');
const GuidePage = lazyPage(['core', 'crm', 'finance', 'settings'], () => import('./routes/guide.tsx'), 'GuidePage');
const InboxDetailPage = lazyPage(['core', 'crm', 'email-ads', 'finance'], () => import('./routes/inbox-detail.tsx'), 'InboxDetailPage');
const InboxPage = lazyPage(['core', 'crm', 'email-ads', 'finance', 'settings'], () => import('./routes/inbox.tsx'), 'InboxPage');
const OverviewPage = lazyPage(['core', 'finance', 'notes', 'projects'], () => import('./routes/overview.tsx'), 'OverviewPage');
const ReportsPage = lazyPage(['core', 'crm', 'email-ads', 'social'], () => import('./routes/reports.tsx'), 'ReportsPage');
const InvitePage = lazyPage(['public-core', 'public-misc'], () => import('./routes/invite.tsx'), 'InvitePage');
const ExtensionConnectPage = lazyPage(['core'], () => import('./routes/extension-connect.tsx'), 'ExtensionConnectPage');
const ConnectDonePage = lazyPage(['core'], () => import('./routes/connect-done.tsx'), 'ConnectDonePage');
const OauthConsentPage = lazyPage(['core'], () => import('./routes/oauth-consent.tsx'), 'OauthConsentPage');
const JournalPage = lazyPage(['core', 'finance', 'notes'], () => import('./routes/journal.tsx'), 'JournalPage');
const NotificationsPage = lazyPage(['core'], () => import('./routes/notifications.tsx'), 'NotificationsPage');
const LedgerPage = lazyPage(['core', 'finance', 'settings'], () => import('./routes/ledger.tsx'), 'LedgerPage');
const BankPage = lazyPage(['core', 'finance', 'hr'], () => import('./routes/bank.tsx'), 'BankPage');
const BankMatchedPage = lazyPage(['core', 'finance'], () => import('./routes/bank-matched.tsx'), 'BankMatchedPage');
const MfaPage = lazyPage(['core'], () => import('./routes/mfa.tsx'), 'MfaPage');
const OnboardingPage = lazyPage(['core'], () => import('./routes/onboarding.tsx'), 'OnboardingPage');
const OpeningBalancePage = lazyPage(['core', 'finance'], () => import('./routes/opening-balance.tsx'), 'OpeningBalancePage');
const OrgLayout = lazyPage(['core'], () => import('./routes/org-layout.tsx'), 'OrgLayout');
const ResetPasswordPage = lazyPage(['core'], () => import('./routes/reset-password.tsx'), 'ResetPasswordPage');
const SettingsAboutPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsAboutPage');
const SettingsAccountingPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsAccountingPage');
const SettingsConnectionsPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsConnectionsPage');
const SettingsIntegrationsHubPage = lazyPage(['core', 'settings'], () => import('./routes/settings-integrations.tsx'), 'SettingsIntegrationsHubPage');
const SettingsDataPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsDataPage');
const SettingsGeneralPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsGeneralPage');
const SettingsMembersPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsMembersPage');
const SettingsNotificationsPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsNotificationsPage');
const SettingsOrgPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsOrgPage');
const SettingsSalesPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsSalesPage');
const SettingsSecurityPage = lazyPage(['core', 'crm', 'finance', 'hr', 'meetings', 'notes', 'settings'], () => import('./routes/settings/pages.tsx'), 'SettingsSecurityPage');
const SocialPage = lazyPage(['core', 'social'], () => import('./routes/social.tsx'), 'SocialPage');
const SocialImportPage = lazyPage(['core', 'social'], () => import('./routes/social-import.tsx'), 'SocialImportPage');
const SocialSnippetsPage = lazyPage(['core', 'social'], () => import('./routes/social-snippets.tsx'), 'SocialSnippetsPage');
const SocialNotificationsPage = lazyPage(['core'], () => import('./routes/social-notifications.tsx'), 'SocialNotificationsPage');
const SocialInboxPage = lazyPage(['core', 'crm', 'meetings', 'projects', 'social'], () => import('./routes/social-inbox.tsx'), 'SocialInboxPage');
const SocialLabelsPage = lazyPage(['core', 'social'], () => import('./routes/social-labels.tsx'), 'SocialLabelsPage');
const SocialIdeasPage = lazyPage(['core', 'social'], () => import('./routes/social-ideas.tsx'), 'SocialIdeasPage');
const SocialBioPage = lazyPage(['core', 'social'], () => import('./routes/social-bio.tsx'), 'SocialBioPage');
const SocialLandingPagesPage = lazyPage(['core', 'social'], () => import('./routes/social-landing-pages.tsx'), 'SocialLandingPagesPage');
const SocialQrStudioPage = lazyPage(['core', 'social'], () => import('./routes/social-qr-studio.tsx'), 'SocialQrStudioPage');
const SocialCampaignsPage = lazyPage(['core', 'social'], () => import('./routes/social-campaigns.tsx'), 'SocialCampaignsPage');
const SocialFeedsPage = lazyPage(['core', 'social'], () => import('./routes/social-feeds.tsx'), 'SocialFeedsPage');
const SocialListeningPage = lazyPage(['core', 'social'], () => import('./routes/social-listening.tsx'), 'SocialListeningPage');
const SocialReviewPage = lazyPage(['public-core', 'social'], () => import('./routes/social-review.tsx'), 'SocialReviewPage');
const QuoteDocumentPage = lazyPage(['public-core', 'public-quote'], () => import('./routes/quote-document.tsx'), 'QuoteDocumentPage');
const OrderDocumentPage = lazyPage(['public-core', 'public-quote'], () => import('./routes/order-document.tsx'), 'OrderDocumentPage');
const CustomerPortalPage = lazyPage(['public-core', 'public-quote'], () => import('./routes/customer-portal.tsx'), 'CustomerPortalPage');
const GiftCardPublicPage = lazyPage(['public-core', 'public-quote'], () => import('./routes/gift-card-public.tsx'), 'GiftCardPublicPage');
const FeedbackPublicPage = lazyPage(['public-core', 'public-quote'], () => import('./routes/feedback-public.tsx'), 'FeedbackPublicPage');
const MinutesPublicPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/minutes-page.tsx'), 'MinutesPublicPage');
const DocumentRequestUploadPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/document-request-upload.tsx'), 'DocumentRequestUploadPage');
const BalanceConfirmPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/balance-confirm.tsx'), 'BalanceConfirmPage');
const SocialReportPage = lazyPage(['public-core', 'social'], () => import('./routes/social-report.tsx'), 'SocialReportPage');
const BookingPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/booking-page.tsx'), 'BookingPage');
const SocialPlanPrintPage = lazyPage(['core', 'social'], () => import('./routes/social-plan-print.tsx'), 'SocialPlanPrintPage');
const SocialChannelsPage = lazyPage(['core', 'crm', 'social'], () => import('./routes/social-channels.tsx'), 'SocialChannelsPage');
const OAuthCallbackPage = lazyPage(['core', 'email-ads', 'projects', 'social'], () => import('./routes/social-oauth.tsx'), 'OAuthCallbackPage');
const CalendarOAuthCallbackPage = lazyPage(['core'], () => import('./routes/calendar-oauth.tsx'), 'CalendarOAuthCallbackPage');
const RepMailboxOAuthCallbackPage = lazyPage(['core', 'crm'], () => import('./routes/rep-mailbox-oauth.tsx'), 'RepMailboxOAuthCallbackPage');
const MailOAuthCallbackPage = lazyPage(['core', 'email-ads'], () => import('./routes/mail-oauth.tsx'), 'MailOAuthCallbackPage');
const MarketplaceOAuthCallbackPage = lazyPage(['core', 'finance'], () => import('./routes/marketplace-oauth.tsx'), 'MarketplaceOAuthCallbackPage');
const SocialComposePage = lazyPage(['core', 'crm', 'email-ads', 'finance', 'projects', 'settings', 'social'], () => import('./routes/social-post.tsx'), 'SocialComposePage');
const SocialPostPage = lazyPage(['core', 'crm', 'email-ads', 'finance', 'projects', 'settings', 'social'], () => import('./routes/social-post.tsx'), 'SocialPostPage');
const SocialSharePage = lazyPage(['core', 'social'], () => import('./routes/social-share.tsx'), 'SocialSharePage');
const TaskDetailPage = lazyPage(['core', 'meetings', 'notes', 'projects', 'settings'], () => import('./routes/tasks.tsx'), 'TaskDetailPage');
const TasksPage = lazyPage(['core', 'meetings', 'notes', 'projects', 'settings'], () => import('./routes/tasks.tsx'), 'TasksPage');
const CalendarPage = lazyPage(['core'], () => import('./routes/calendar.tsx'), 'CalendarPage');
const ProjectDetailPage = lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/projects.tsx'), 'ProjectDetailPage');
const ProjectsPage = lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/projects.tsx'), 'ProjectsPage');
const BookingsPage = lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/bookings.tsx'), 'BookingsPage');
const ContactImportPage = lazyPage(['core', 'crm'], () => import('./routes/contact-import.tsx'), 'ContactImportPage');
const CompanyImportPage = lazyPage(['core', 'crm'], () => import('./routes/contact-import.tsx'), 'CompanyImportPage');
const ContactDetailPage = lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/contact-detail.tsx'), 'ContactDetailPage');
const CompanyDetailPage = lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/company-detail.tsx'), 'CompanyDetailPage');
const CompaniesPage = lazyPage(['core', 'crm'], () => import('./routes/contacts.tsx'), 'CompaniesPage');
const ContactsPage = lazyPage(['core', 'crm'], () => import('./routes/contacts.tsx'), 'ContactsPage');
const DealDetailPage = lazyPage(['core', 'crm', 'meetings', 'projects'], () => import('./routes/deal-detail.tsx'), 'DealDetailPage');
const DealsPage = lazyPage(['core', 'crm'], () => import('./routes/deals.tsx'), 'DealsPage');
const QuotesPage = lazyPage(['core', 'crm'], () => import('./routes/quotes.tsx'), 'QuotesPage');
const SalesOrdersPage = lazyPage(['core', 'crm'], () => import('./routes/sales-orders.tsx'), 'SalesOrdersPage');
const OrderReturnsPage = lazyPage(['core', 'crm'], () => import('./routes/order-returns.tsx'), 'OrderReturnsPage');
const GiftCardsPage = lazyPage(['core', 'crm'], () => import('./routes/gift-cards.tsx'), 'GiftCardsPage');
const AffiliatesPage = lazyPage(['core', 'crm'], () => import('./routes/affiliates.tsx'), 'AffiliatesPage');
const FeedbackPage = lazyPage(['core', 'crm'], () => import('./routes/feedback.tsx'), 'FeedbackPage');
const HelpCenterPage = lazyPage(['core', 'crm'], () => import('./routes/help-center.tsx'), 'HelpCenterPage');
const PublicHelpCenterPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/public-help-center.tsx'), 'PublicHelpCenterPage');
const PublicHelpArticlePage = lazyPage(['public-core', 'public-misc'], () => import('./routes/public-help-center.tsx'), 'PublicHelpArticlePage');
const NotesPage = lazyPage(['core', 'meetings', 'notes', 'projects', 'sign'], () => import('./routes/notes.tsx'), 'NotesPage');
const MyWorkPage = lazyPage(['core', 'meetings', 'notes', 'projects'], () => import('./routes/my-work.tsx'), 'MyWorkPage');
const VatPage = lazyPage(['core', 'finance', 'sign'], () => import('./routes/vat.tsx'), 'VatPage');
const PortalListPage = lazyPage(['core', 'finance', 'settings'], () => import('./routes/portal-list.tsx'), 'PortalListPage');
const VendorsPage = lazyPage(['core', 'crm', 'finance', 'notes'], () => import('./routes/vendors.tsx'), 'VendorsPage');
const CustomersPage = lazyPage(['core', 'crm', 'finance', 'notes'], () => import('./routes/customers.tsx'), 'CustomersPage');
const PaymentRemindersPage = lazyPage(['core', 'finance'], () => import('./routes/payment-reminders.tsx'), 'PaymentRemindersPage');
const AccountingOverviewPage = lazyPage(['core', 'finance'], () => import('./routes/accounting-overview.tsx'), 'AccountingOverviewPage');
const MonthEndHubPage = lazyPage(['core', 'finance', 'settings'], () => import('./routes/month-end-hub.tsx'), 'MonthEndHubPage');
const TaxCalendarPage = lazyPage(['core', 'finance'], () => import('./routes/tax-calendar.tsx'), 'TaxCalendarPage');
const AccountingAdvancesPage = lazyPage(['core', 'finance'], () => import('./routes/accounting-advances.tsx'), 'AccountingAdvancesPage');
const FinanceReportsPage = lazyPage(['core', 'finance'], () => import('./routes/finance-reports.tsx'), 'FinanceReportsPage');
const RiskControlPage = lazyPage(['core', 'finance'], () => import('./routes/risk-control.tsx'), 'RiskControlPage');
const Form01TndnPage = lazyPage(['core', 'finance'], () => import('./routes/form-01-tndn.tsx'), 'Form01TndnPage');
const FctPage = lazyPage(['core', 'finance'], () => import('./routes/fct.tsx'), 'FctPage');
const VoucherRecoveryPage = lazyPage(['core', 'finance'], () => import('./routes/voucher-recovery.tsx'), 'VoucherRecoveryPage');
const FinanceCostingPage = lazyPage(['core', 'finance'], () => import('./routes/finance-costing.tsx'), 'FinanceCostingPage');
const SalesInvoicesPage = lazyPage(['core', 'finance'], () => import('./routes/sales-invoices.tsx'), 'SalesInvoicesPage');
const RecurringSalesInvoicesPage = lazyPage(['core', 'finance'], () => import('./routes/recurring-sales-invoices.tsx'), 'RecurringSalesInvoicesPage');
const HrBankTemplatesPage = lazyPage(['core', 'hr'], () => import('./routes/hr-bank-templates.tsx'), 'HrBankTemplatesPage');
const HrEmployeesPage = lazyPage(['core', 'crm', 'hr', 'projects'], () => import('./routes/hr-employees.tsx'), 'HrEmployeesPage');
const HrSelfServicePage = lazyPage(['core', 'crm', 'hr', 'projects'], () => import('./routes/hr-my.tsx'), 'HrSelfServicePage');
const HrRecruitingPage = lazyPage(['core', 'hr'], () => import('./routes/hr-recruiting.tsx'), 'HrRecruitingPage');
const HrAttendancePage = lazyPage(['core', 'crm', 'hr', 'projects'], () => import('./routes/hr-attendance.tsx'), 'HrAttendancePage');
const HrKioskPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/hr-kiosk.tsx'), 'HrKioskPage');
const HrDeclarationsPage = lazyPage(['core', 'hr'], () => import('./routes/hr-declarations.tsx'), 'HrDeclarationsPage');
const HrPayrollPage = lazyPage(['core', 'hr'], () => import('./routes/hr-payroll.tsx'), 'HrPayrollPage');
const HouseholdPage = lazyPage(['core', 'finance'], () => import('./routes/household.tsx'), 'HouseholdPage');
const MarketplaceBalancePage = lazyPage(['core', 'finance'], () => import('./routes/marketplace-balance.tsx'), 'MarketplaceBalancePage');
const StockPage = lazyPage(['core', 'finance', 'sign'], () => import('./routes/stock.tsx'), 'StockPage');
const VouchersPage = lazyPage(['core', 'finance'], () => import('./routes/vouchers.tsx'), 'VouchersPage');
const VoucherPrintPage = lazyPage(['core', 'finance'], () => import('./routes/voucher-print.tsx'), 'VoucherPrintPage');
const FixedAssetsPage = lazyPage(['core', 'finance'], () => import('./routes/fixed-assets.tsx'), 'FixedAssetsPage');
const FinanceBudgetsPage = lazyPage(['core', 'finance'], () => import('./routes/finance-budgets.tsx'), 'FinanceBudgetsPage');
const SignCeremonyPage = lazyPage(['public-core', 'public-sign'], () => import('./routes/sign-ceremony.tsx'), 'SignCeremonyPage');
const SignBulkBatchDetailPage = lazyPage(['core', 'sign'], () => import('./routes/sign-bulk.tsx'), 'SignBulkBatchDetailPage');
const SignBulkPage = lazyPage(['core', 'sign'], () => import('./routes/sign-bulk.tsx'), 'SignBulkPage');
const SignDirectPage = lazyPage(['public-core', 'public-sign'], () => import('./routes/sign-direct.tsx'), 'SignDirectPage');
const SignEnvelopeDetailPage = lazyPage(['core', 'crm', 'settings', 'sign'], () => import('./routes/sign-envelope-detail.tsx'), 'SignEnvelopeDetailPage');
const SignEnvelopesPage = lazyPage(['core', 'settings', 'sign'], () => import('./routes/sign-envelopes.tsx'), 'SignEnvelopesPage');
const SignPublicHubPage = lazyPage(['public-core', 'public-sign'], () => import('./routes/sign-public-hub.tsx'), 'SignPublicHubPage');
const SignTemplatesPage = lazyPage(['core', 'settings', 'sign'], () => import('./routes/sign-templates.tsx'), 'SignTemplatesPage');
const SignPublicVerifyPage = lazyPage(['public-core', 'public-sign'], () => import('./routes/sign-verify.tsx'), 'SignPublicVerifyPage');
const SignVerifyPage = lazyPage(['core', 'sign'], () => import('./routes/sign-verify.tsx'), 'SignVerifyPage');
const SignSettingsPage = lazyPage(['core', 'hr', 'sign'], () => import('./routes/sign-settings.tsx'), 'SignSettingsPage');
const PublicRoadmapPage = lazyPage(['public-core', 'projects'], () => import('./routes/public-roadmap.tsx'), 'PublicRoadmapPage');
const PublicPortalHashPage = lazyPage(['public-core', 'projects', 'notes'], () => import('./routes/portal.$token.tsx'), 'PublicPortalHashPage');
const PublicPortalPage = lazyPage(['public-core', 'projects', 'notes'], () => import('./routes/portal.$token.tsx'), 'PublicPortalPage');
const PublicIntakeHashPage = lazyPage(['public-core', 'projects'], () => import('./routes/public-intake.tsx'), 'PublicIntakeHashPage');
const PublicIntakePage = lazyPage(['public-core', 'projects'], () => import('./routes/public-intake.tsx'), 'PublicIntakePage');
const PublicWorkOrderHashPage = lazyPage(['public-core', 'projects'], () => import('./routes/public-work-order.tsx'), 'PublicWorkOrderHashPage');
const PublicNoteHashPage = lazyPage(['public-core', 'public-misc', 'notes', 'projects'], () => import('./routes/public-note.tsx'), 'PublicNoteHashPage');
const PublicNotePage = lazyPage(['public-core', 'public-misc', 'notes', 'projects'], () => import('./routes/public-note.tsx'), 'PublicNotePage');
const PublicWikiHashPage = lazyPage(['public-core', 'public-misc', 'notes', 'projects'], () => import('./routes/public-wiki.tsx'), 'PublicWikiHashPage');
const PublicWikiPage = lazyPage(['public-core', 'public-misc', 'notes', 'projects'], () => import('./routes/public-wiki.tsx'), 'PublicWikiPage');
const PublicCareersPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/careers-public.tsx'), 'PublicCareersPage');
const InterviewBookingPublicPage = lazyPage(['public-core', 'public-misc'], () => import('./routes/interview-booking-public.tsx'), 'InterviewBookingPublicPage');
const PreboardingPublicPage = lazyPage(['public-core', 'public-misc', 'hr'], () => import('./routes/preboarding-public.tsx'), 'PreboardingPublicPage');

async function requireSession() {
  await enforceSessionGuard({
    onAuthenticated: () =>
      ensureSignedOutListener({
        navigateToLogin: () => {
          if (isPostLogoutRedirectPending()) return;
          void router.navigate({ to: '/login' });
        },
      }),
    onRedirectToLogin: () => {
      throw redirect({ to: '/login' });
    },
  });
}

// A user with a verified second factor finishes signing in on /mfa before seeing any data.
async function requireAuth() {
  await requireSession();
  if (await needsSecondFactor()) throw redirect({ to: '/mfa' });
  clearOauthMfaAttempt();
  clearOauthLoginAttempt();
  clearOauthSignedOut();
  clearOauthAccountNotAllowed();
}

// What an address the app has no page for shows, with a way back to the start (#1660).
function NotFoundMessage() {
  const t = useTranslations('common');
  return (
    <div className="max-w-md text-center">
      <ScreenTitle name={t('notFound')} />
      <h1 className="text-lg font-semibold text-foreground">{t('notFound')}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{t('notFoundHint')}</p>
      <div className="mt-6 flex justify-center">
        <Button variant="outline" size="lg" onClick={() => window.location.assign('/')}>
          {t('backHome')}
        </Button>
      </div>
    </div>
  );
}

// Outside an org: an unknown address, or a screen outside /$slug of a module this deployment leaves out, with nothing
// to sign in to.
function NotFoundPage() {
  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <NotFoundMessage />
    </main>
  );
}

// Inside an org (a mistyped /<slug>/... address): in the org's own frame, after its sign-in check.
function OrgNotFoundPage() {
  return (
    <div className="flex min-h-[50vh] items-center justify-center px-4">
      <NotFoundMessage />
    </div>
  );
}

// A screen outside /$slug of a module this deployment leaves out (LUDY_MODULES) is not found (ADR-0031 §3, #1660):
// its page would only fail, as the API answers the module's calls (the booking page, the review and report links) or as
// no part of the app starts it (the share target and the channel OAuth callback, which only social's screens begin).
// Before any sign-in, so a public link stays public. The module comes from the manifests, by the matched route's own
// path.
function requireInstalledOutside(matches: readonly { fullPath: unknown }[]) {
  const route = matches.at(-1)?.fullPath;
  if (typeof route === 'string' && !outsideInstalled(getConfig().modules, route)) throw notFound();
}

const rootRoute = createRootRoute({
  component: () => (
    <>
      <DesktopDragStrip />
      <Outlet />
      {/* The recording bar and the recorder's host (#3197): a recording can run on any screen, so they live above the org layout. */}
      <RecordingChip />
      <RecordingHost />
      <Toaster />
    </>
  ),
  errorComponent: AppErrorPage,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: async () => {
    await requireAuth();
    // An invite opened before signing in (or signing up) is answered first.
    if (pendingInvite()) throw redirect({ to: '/-/invite' });
    // So is the Ludy extension's sign-in (#2582), opened in a window before the member signed in.
    const desktopSignIn = getConfig().desktopSignIn !== false;
    if (pendingConnect(getConfig().extensionIds ?? [], Date.now(), { desktopSignIn, desktopCapture: Boolean(getConfig().meetingsDesktopCapture) })) throw redirect({ to: CONNECT_PATH });
    if (pendingDesktopSignInOff(Date.now(), { desktopSignIn })) throw redirect({ to: CONNECT_PATH });
    // So is an MCP client's consent page (#2975), opened before the person signed in.
    const waitingConsent = pendingInteraction();
    if (waitingConsent) throw redirect({ to: '/oauth/interaction/$uid', params: { uid: waitingConsent } });
    // So is a page shared before signing in (#1235), where social runs; elsewhere it is dropped.
    if (pendingShare()) {
      if (outsideInstalled(getConfig().modules, SHARE_PATH)) throw redirect({ to: SHARE_PATH });
      forgetShare();
    }
    const me = await queryClient.fetchQuery(orpc.me.get.queryOptions()).catch(async (error: unknown) => {
      if (!isUnauthenticated(error)) throw error;
      await auth().signOut({ scope: 'local' });
      throw redirect({ to: '/login' });
    });
    // Active synced org (ADR-0068 Step 3, #8039) or first org lands on its Vy home (#10889, #11001); no orgs lands on onboarding.
    const landing = landingFor(me.orgs, me.activeOrgId);
    if (landing.to === 'overview') throw redirect({ to: '/$slug/vy', params: { slug: landing.slug }, replace: true });
    throw redirect({ to: '/onboarding', replace: true });
  },
});

// Legacy /clients accounting-firm dashboard retired (#11001): redirect cleanly to / so existing links/bookmarks never
// 404 and no user is ever trapped without a back button.
const clientsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/clients',
  beforeLoad: async () => {
    await requireAuth();
    throw redirect({ to: '/', replace: true });
  },
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  beforeLoad: async ({ location }) => {
    const hasCallback = peekCallbackNotice() !== null;
    const signedIn = !isPostLogoutRedirectPending() && !hasCallback ? Boolean(await accessToken()) : false;
    if (signedIn) throw redirect({ to: '/', replace: true });
    const cfg = getConfig();
    const oauth = cfg.signIn === 'oauth' ? (cfg.oauthSignIn ?? null) : null;
    if (!oauth) return;
    const hash = location.hash ? (location.hash.startsWith('#') ? location.hash : `#${location.hash}`) : '';
    await maybeRedirectOauthLoginBeforeLoad({
      oauth,
      hasCallback,
      hasSession: async () => signedIn,
      origin: window.location.origin,
      pathname: location.pathname,
      search: location.searchStr,
      hash,
      replaceUrl: (nextUrl) => {
        if (typeof window.history?.replaceState === 'function') {
          window.history.replaceState(window.history.state, '', nextUrl);
        }
      },
      returnPath: '/',
      assign: (url) => window.location.assign(url),
      desktopRedirectUri: detectDesktopOauthRedirectUri(),
      onFailure: () => setCallbackNotice({ error: true, code: 'oauth_login_failed' }),
    });
  },
  component: AuthPage,
});

// A client's review link (#589): /-/review#<token>, no account and no sign-in; the token is the only credential.
const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/review',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: SocialReviewPage,
});
// A client's report link (#643): /-/report#<token>, the same way.
const reportRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/report',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: SocialReportPage,
});
// A booking page of the crm module (#1318): /-/b/<org>/<event type>, no account. The API answers 404 without crm.
const bookingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/b/$org/$type',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function BookingRouteView() {
    const { org, type } = bookingRoute.useParams();
    return <BookingPage org={org} type={type} />;
  },
});

// A sent quote's page of the crm module (#2694): /-/quote#<token>, no account. The API answers 404 without crm.
const quoteDocumentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/quote',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: QuoteDocumentPage,
});

// Public sales order tracking & VietQR payment page (#12303, Wave E1): /-/order#<token>, no account.
const orderDocumentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ORDER_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: OrderDocumentPage,
});

// Public Unified Customer Self-Service Hub (#12389, Wave F3): /-/customer#<token>, no account.
const customerPortalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: CUSTOMER_PORTAL_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: CustomerPortalPage,
});

// Public Digital Gift Card and Store Credit Balance Page (#12629, Wave H3): /-/gift#<token>, no account.
const giftCardPublicRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: GIFT_CARD_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: GiftCardPublicPage,
});

// Public Post-Order & Post-Booking CSAT Collector (#12508, Wave G4): /-/feedback#<token>, no account.
const feedbackPublicRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: FEEDBACK_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: FeedbackPublicPage,
});

// Public Customer Support Help Center portal (#13306, #13308): /-/help/$orgSlug and /-/help/$orgSlug/$articleSlug, with optional ?embed=1 compact mode.
const publicHelpCenterRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/help/$orgSlug',
  validateSearch: (search: Record<string, unknown>): { embed?: 1 } =>
    search.embed === '1' || search.embed === 1 ? { embed: 1 } : {},
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicHelpCenterRouteView() {
    const { orgSlug } = publicHelpCenterRoute.useParams();
    const { embed } = publicHelpCenterRoute.useSearch();
    return <PublicHelpCenterPage orgSlug={orgSlug} embed={embed === 1} />;
  },
});

const publicHelpArticleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/help/$orgSlug/$articleSlug',
  validateSearch: (search: Record<string, unknown>): { embed?: 1 } =>
    search.embed === '1' || search.embed === 1 ? { embed: 1 } : {},
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicHelpArticleRouteView() {
    const { orgSlug, articleSlug } = publicHelpArticleRoute.useParams();
    const { embed } = publicHelpArticleRoute.useSearch();
    return <PublicHelpArticlePage orgSlug={orgSlug} articleSlug={articleSlug} embed={embed === 1} />;
  },
});

// The shared minutes page of the meetings module (#4822): /-/minutes#<token>, no account. The API answers 404 without meetings, or when the link is not live.
const minutesPageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: MINUTES_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: MinutesPublicPage,
});

// Public Finance document-request upload page (#9726, Wave 4B Step 2-2): /-/doc-upload#<token>, no account.
const publicDocUploadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/doc-upload',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: DocumentRequestUploadPage,
});

// Public Finance online balance-confirmation page (#9889, Wave 5B-2): /-/balance-confirm#<token>, no account.
const publicBalanceConfirmRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/balance-confirm',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: BalanceConfirmPage,
});

// Public signing ceremony (#3325): /-/sign#<token>, no account. Token stays strictly in the URL hash fragment.
const signCeremonyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: SIGN_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: SignCeremonyPage,
});

// Public direct signing link ceremony (#3551): /-/sign/d#<token>, no account. Token stays strictly in the URL hash fragment.
const signDirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: SIGN_DIRECT_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: SignDirectPage,
});

// Public self-service eSign template hub (#3820): /-/sign/p/$orgSlug, no account. Lists only templates opted into the hub.
const signPublicHubRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${SIGN_PUBLIC_HUB_PAGE_PREFIX}/$orgSlug`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function SignPublicHubRouteView() {
    const { orgSlug } = signPublicHubRoute.useParams();
    return <SignPublicHubPage orgSlug={orgSlug} />;
  },
});

// Public zero-login PDF integrity verifier (#7831): /-/sign/verify#code=<certificateCode>, no account.
const signPublicVerifyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: SIGN_VERIFY_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: SignPublicVerifyPage,
});

// Public 2-tab Roadmap & Ideas portal (#4399, ADR-0057): /-/roadmap/$orgSlug/$boardSlug, no account.
const publicRoadmapRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${ROADMAP_PAGE_PREFIX}/$orgSlug/$boardSlug`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicRoadmapRouteView() {
    const { orgSlug, boardSlug } = publicRoadmapRoute.useParams();
    return <PublicRoadmapPage orgSlug={orgSlug} boardSlug={boardSlug} />;
  },
});

// Public read-only Client Portal (#5893, #6284, ADR-0062): /-/portal#<token> fragment parity plus backward-compatible /-/portal/$token, no account.
const publicPortalHashRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: PROJECT_PORTAL_PAGE_PREFIX,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: PublicPortalHashPage,
});

const publicPortalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${PROJECT_PORTAL_PAGE_PREFIX}/$token`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicPortalRouteView() {
    const { token } = publicPortalRoute.useParams();
    return <PublicPortalPage token={token} />;
  },
});

// Public shareable Project Intake Form (#8342, Wave 17F Slice 1): /-/intake/$token and /-/intake#<token>, zero CAPTCHA.
const publicIntakeHashRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: PROJECT_INTAKE_PAGE_PREFIX,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: PublicIntakeHashPage,
});

const publicIntakeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${PROJECT_INTAKE_PAGE_PREFIX}/$token`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicIntakeRouteView() {
    const { token } = publicIntakeRoute.useParams();
    return <PublicIntakePage token={token} />;
  },
});

// Zero-login Subcontractor / Freelancer Work Order Submission Page (#11107, Wave 36A Slice 2): fragment-only /-/work-order#<token>.
const publicWorkOrderHashRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: PROJECT_WORK_ORDER_PAGE_PREFIX.replace(/#$/, ''),
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: PublicWorkOrderHashPage,
});

// Public read-only shared Note page (#8344, Wave 17A Slice 2): /-/note/$token and /-/note#<token>, no account.
const publicNoteHashRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: NOTE_SHARE_PAGE_PREFIX,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: PublicNoteHashPage,
});

const publicNoteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${NOTE_SHARE_PAGE_PREFIX}/$token`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicNoteRouteView() {
    const { token } = publicNoteRoute.useParams();
    return <PublicNotePage token={token} />;
  },
});

// Public read-only multi-page Wiki viewer (#10692, Wave 34D Slice 2): /-/wiki#<token> and /-/wiki/$token, no account.
const publicWikiHashRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: NOTEBOOK_SHARE_PAGE_PREFIX,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: PublicWikiHashPage,
});

const publicWikiRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${NOTEBOOK_SHARE_PAGE_PREFIX}/$token`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicWikiRouteView() {
    const { token } = publicWikiRoute.useParams();
    return <PublicWikiPage token={token} />;
  },
});

// Opt-in public HR careers portal (#5383, Stage 7F, ADR-0053): /careers/$orgSlug, no account and zero CAPTCHA.
const publicCareersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: `${CAREERS_PAGE_PREFIX}/$orgSlug`,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: function PublicCareersRouteView() {
    const { orgSlug } = publicCareersRoute.useParams();
    return <PublicCareersPage orgSlug={orgSlug} />;
  },
});

// 1-time candidate interview slot-picker page (#6012, Stage 9D): /-/interview#<token>, no account and zero CAPTCHA.
const publicInterviewBookingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: HR_INTERVIEW_BOOKING_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: InterviewBookingPublicPage,
});

// 1-time candidate pre-boarding portal page (#7795, Stage 17B): /-/preboard#<token>, no account and zero CAPTCHA.
const publicPreboardingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: HR_PREBOARDING_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: PreboardingPublicPage,
});

// Shared branch attendance kiosk screen (#10096, Stage 38B): /kiosk (paired via #token= fragment or device token form, zero login).
const hrKioskRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/kiosk',
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: HrKioskPage,
});

// Accept links are /-/invite#<token>. The token is moved from the address bar to storage before the sign-in
// check, so it survives the detour through /login (and email confirmation after signing up).
const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/-/invite',
  beforeLoad: async () => {
    const token = takeTokenFromHash();
    if (token) rememberInvite(token);
    await requireAuth();
  },
  component: InvitePage,
});

function captureConnectSearch(): void {
  const cfg = getConfig();
  const desktopSignIn = cfg.desktopSignIn !== false;
  const request = parseConnectRequest(window.location.search, cfg.extensionIds ?? [], {
    desktopSignIn,
    desktopCapture: Boolean(cfg.meetingsDesktopCapture),
  });
  if (request) {
    rememberConnect(request);
  } else if (isDesktopSignInOffRequest(window.location.search, { desktopSignIn })) {
    rememberDesktopSignInOff();
  } else if (window.location.search) {
    forgetDesktopSignInOff();
  }
  if (window.location.search) window.history.replaceState(window.history.state, '', window.location.pathname);
}

// Unified Ludy device/app connection page (/connect, #8612; legacy /-/extension/connect kept as an alias for older builds).
const connectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: CONNECT_PATH,
  beforeLoad: async () => {
    captureConnectSearch();
    await requireAuth();
  },
  component: ExtensionConnectPage,
});

// Post-connect confirmation page (/connect/done, #8612): static completion view after Desktop loopback redirect.
const connectDoneRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: CONNECT_DONE_PATH,
  component: ConnectDonePage,
});

// Backwards-compatible alias for older Extension and Desktop builds opening /-/extension/connect (#2582, #8612).
const extensionConnectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: LEGACY_CONNECT_PATH,
  beforeLoad: async () => {
    captureConnectSearch();
    await requireAuth();
    throw redirect({ to: CONNECT_PATH });
  },
  component: ExtensionConnectPage,
});

// The consent page of an MCP client (#2975, ADR-0051 decision 2): the authorization server redirects the browser to /oauth/interaction/<uid> on this origin. The
// interaction id is kept in this tab while the person signs in (it is the path, so it survives /login and /mfa through the index route), then the page asks the
// server for the client's details and sends the answer.
const oauthConsentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/oauth/interaction/$uid',
  beforeLoad: async ({ params }) => {
    if (wellFormedUid(params.uid)) rememberInteraction(params.uid);
    await requireAuth();
  },
  component: function OauthConsentRoutePage() {
    const { uid } = oauthConsentRoute.useParams();
    return <OauthConsentPage uid={uid} />;
  },
});

// A page shared into a new Social draft (#1235): the share target's query, already moved to the fragment by
// share-boot.ts, or the bookmarklet's fragment (#org=&link=&text=). The share is moved from the address bar to this
// tab's storage before the sign-in check, so it survives the detour through /login.
const shareRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: SHARE_PATH,
  beforeLoad: async ({ matches }) => {
    // Nothing is kept of a share to a deployment without social, not even in the address bar.
    if (!outsideInstalled(getConfig().modules, SHARE_PATH) && window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname);
    requireInstalledOutside(matches);
    const shared = readShareFragment(window.location.hash);
    if (shared) rememberShare({ ...shared, org: readShareOrg(window.location.hash) });
    if (window.location.hash) window.history.replaceState(window.history.state, '', window.location.pathname);
    await requireAuth();
  },
  component: SocialSharePage,
});

const mfaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/mfa',
  beforeLoad: async () => {
    await requireSession();
    if (!(await needsSecondFactorNow())) {
      clearOauthMfaAttempt();
      clearOauthLoginAttempt();
      clearOauthSignedOut();
      throw redirect({ to: '/' });
    }
  },
  component: MfaPage,
});

// Reached from a recovery email link, which signs the user in for this one purpose.
const resetPasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reset-password',
  beforeLoad: async () => {
    // The password is the identity provider's when it is the only way in (AUTH_SIGN_IN=oauth, #4704).
    if (passwordResetBlocked()) throw redirect({ to: '/' });
    await requireSession();
  },
  component: ResetPasswordPage,
});

// Where a channel provider's OAuth dialog or GitHub App setup sends the browser back (<APP_URL>/channels/oauth/<provider>/callback).
// One address for every org: the attempt remembers its org (lib/oauth.ts). GitHub App OAuth belongs to Projects even when Social is off.
const oauthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/channels/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    if (params.provider === 'github_app') {
      if (!getConfig().modules.includes('projects')) throw notFound();
    } else {
      requireInstalledOutside(matches);
    }
    // Dual-domain bounce (#13286): check before requireAuth() so users signed in only on an allowlisted alias
    // origin (e.g. app.ludy.so) redirect cleanly with their query params intact instead of hitting APP_URL/login.
    if (await maybeBounceOAuthCallbackOrigin(params.provider)) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: OAuthCallbackPage,
});

// Where a calendar provider's OAuth dialog sends the browser back (#2123); the attempt remembers its org the same way.
const calendarOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/calendar/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    requireInstalledOutside(matches);
    const bounceProvider = oauthBounceProviderForSurface('calendar', params.provider);
    if (bounceProvider && (await maybeBounceOAuthCallbackOrigin(bounceProvider))) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: CalendarOAuthCallbackPage,
});

// Where a sales rep mailbox provider (Gmail / Microsoft 365, Wave J4 #13111) sends the browser back.
const repMailboxOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/crm/mailbox/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    requireInstalledOutside(matches);
    const bounceProvider = oauthBounceProviderForSurface('crm_mailbox', params.provider);
    if (bounceProvider && (await maybeBounceOAuthCallbackOrigin(bounceProvider))) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: RepMailboxOAuthCallbackPage,
});

// Where a Ludy Mail OAuth provider (Gmail / Outlook, #13558) sends the browser back.
const mailOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/mail/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    requireInstalledOutside(matches);
    const bounceProvider = oauthBounceProviderForSurface('mail', params.provider);
    if (bounceProvider && (await maybeBounceOAuthCallbackOrigin(bounceProvider))) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: MailOAuthCallbackPage,
});

// Where an Open Banking OAuth provider (GoCardless, Wave 26-2 #12947) sends the browser back.
const bankFeedOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/bank-feed/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    requireInstalledOutside(matches);
    const bounceProvider = oauthBounceProviderForSurface('bank_feed', params.provider);
    if (bounceProvider && (await maybeBounceOAuthCallbackOrigin(bounceProvider))) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: lazyPage(['core', 'finance'], () => import('./routes/bank-feed-oauth.tsx'), 'BankFeedOAuthCallbackPage'),
});

// Where a meeting platform's OAuth dialog sends the browser back (Zoom, C3, #3175); the attempt remembers its org the same way.
const meetingPlatformOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/meetings/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    requireInstalledOutside(matches);
    const bounceProvider = oauthBounceProviderForSurface('meetings', params.provider);
    if (bounceProvider && (await maybeBounceOAuthCallbackOrigin(bounceProvider))) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: lazyPage(['core', 'meetings'], () => import('./routes/meeting-platform-oauth.tsx'), 'MeetingPlatformOAuthCallbackPage'),
});

// Where a marketplace's consent page sends the seller back (Lazada, #4238); the authorization remembers its org the same way.
const marketplaceOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/marketplace/oauth/$provider/callback',
  beforeLoad: async ({ matches, params }) => {
    requireInstalledOutside(matches);
    const bounceProvider = oauthBounceProviderForSurface('marketplace', params.provider);
    if (bounceProvider && (await maybeBounceOAuthCallbackOrigin(bounceProvider))) {
      await new Promise<never>(() => {});
    }
    await requireAuth();
  },
  component: MarketplaceOAuthCallbackPage,
});

const onboardingRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/onboarding',
  beforeLoad: requireAuth,
  component: OnboardingPage,
});

// Signed in, and the org in the address is the one API calls name.
async function enterOrg(slug: string) {
  await requireAuth();
  const currentOrg = getCurrentOrg();
  if (currentOrg !== slug) {
    if (currentOrg === null) {
      const bootMatch = consumeBootHydratedOrg(slug);
      if (bootMatch === 'matched_org') {
        setCurrentOrg(slug);
        appsLoadedFor = null;
        appsDeniedFor = null;
        return;
      }
      if (bootMatch === 'user_only') {
        setCurrentOrg(slug);
        appsLoadedFor = null;
        appsDeniedFor = null;
        await hydrateOrgQueryCache({ queryClient, orgSlug: slug, tier: 'shell' });
        return;
      }
    }
    // Cached data belongs to one org; cancel any late IDB hydration, revoke prior org confirmation,
    // bump cache epoch, cancel in-flight prefetches and clear before switching orgs.
    cancelPendingHydration();
    revokeOrgAccessConfirmation(queryClient);
    bumpCacheEpoch(queryClient);
    invalidateAllMailPrefetch(queryClient);
    await queryClient.cancelQueries();
    queryClient.clear();
    setCurrentOrg(slug);
    appsLoadedFor = null;
    appsDeniedFor = null;
    await hydrateOrgQueryCache({ queryClient, orgSlug: slug, tier: 'shell' });
  }
}

function safeModuleInstalled(mod: 'crm' | 'finance' | 'notes' | 'projects' | 'messenger' | 'social' | 'mail'): boolean {
  try {
    return mod === 'projects' ? projectsInstalled() : installedModules().includes(mod);
  } catch {
    return false;
  }
}

function safeScreenInstalled(pathname: string): boolean {
  try {
    return screenInstalled(installedModules(), pathname);
  } catch {
    return false;
  }
}

// Opportunistically prefetches a single read-only query when the hovered route belongs to the active org (#7905).
function prefetchActiveOrg<
  TQueryFnData,
  TError,
  TData,
  TQueryKey extends QueryKey,
>(
  slug: string,
  options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): void {
  const activeOrg = getCurrentOrg();
  if (!activeOrg || activeOrg !== slug) return;
  void prefetchOrgQuery(queryClient, activeOrg, options);
}

// Opportunistically prefetches the first page of a read-only infinite query in the active org (#14489).
function prefetchActiveOrgInfinite<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
  TPageParam = unknown,
>(
  slug: string,
  options: FetchInfiniteQueryOptions<TQueryFnData, TError, TData, TQueryKey, TPageParam>,
): void {
  const activeOrg = getCurrentOrg();
  if (!activeOrg || activeOrg !== slug) return;
  void prefetchOrgInfiniteQuery(queryClient, activeOrg, options);
}

function prefetchPartyListRoute(
  slug: string,
  mode: 'people' | 'companies',
  deps: { readonly view?: string | undefined; readonly targetId?: string | undefined },
): void {
  if (!safeModuleInstalled('crm')) return;
  if (getCurrentOrg() !== slug) return;
  if (deps.targetId) return;
  prefetchActiveOrg(slug, orpc.savedViews.list.queryOptions({ input: defaultSavedViewsListInput(CRM_PARTY_VIEW_SCOPE) }));
  prefetchActiveOrg(slug, orpc.crm.crmCustomFields.list.queryOptions({ input: defaultCrmCustomFieldsListInput(mode) }));
  prefetchActiveOrg(slug, orpc.crm.loyalty.tiers.queryOptions({ input: defaultCrmLoyaltyTiersInput() }));
  const screen = mode === 'companies' ? 'companies' : 'contacts';
  if (deps.view || readStoredCrmView(slug, screen)) return;
  const listOptions = orpc.crm.contacts.list.infiniteOptions({
    input: (cursor: string | undefined) => defaultContactsListPageInput(mode, cursor),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  prefetchActiveOrgInfinite(slug, {
    ...listOptions,
    queryKey: contactsListOrgQueryKey(listOptions.queryKey, slug),
  });
}

// Resolves the active legal entity from the already-settled bookEntities cache so finance prefetches match
// useChosenEntity() exactly; returns undefined when entities have not loaded yet so we never prefetch the wrong books.
function cachedChosenEntityId(slug: string): string | null | undefined {
  const entities = queryClient.getQueryData<readonly VisibleEntity[]>(orpc.bookEntities.list.queryKey());
  if (!entities) return undefined;
  return chooseEntity(entities, keptEntity(slug));
}

function isOrgAppsAccessDenied(error: unknown): boolean {
  if (isMfaRequired(error)) return false;
  if (isOrgAccessRevoked(error) || isUnauthenticated(error)) return true;
  const record = error as { status?: unknown; code?: unknown } | null;
  return (
    record?.status === 401 ||
    record?.status === 403 ||
    record?.code === 'NOT_A_MEMBER' ||
    record?.code === 'FORBIDDEN'
  );
}

// The org's own apps (kernel.org.apps, ADR-0053 slice d): read before a screen opens, once for each org entered, so a menu or a screen never flashes for an app the org switched off.
// Later navigations in the same org use the answer the store has and refresh it in the background (the stream's org_apps hint keeps it fresh too), so no screen change waits for the
// network. Cached Tier 1 org.apps is ONLY used for zero-CLS Frame 1 shell chrome and NEVER counts as live org-access confirmation: an initial forced server fetch always runs and only
// on a verified non-cancelled live 200 OK paired with a live me.get (slug, orgId) mapping unlocks Tier 2 sensitive org content hydration from IndexedDB (#13315).
let appsLoadedFor: string | null = null;
let appsDeniedFor: { slug: string; token: SessionValidationToken } | null = null;
async function readOrgApps(slug: string, forceRefresh = false) {
  const startToken = getSessionValidationToken(queryClient);
  try {
    const orgAppsOptions = orpc.org.apps.queryOptions();
    const orgAppsHydratedAt = getHydratedQueryUpdatedAt(queryClient, orgAppsOptions.queryKey);
    const beforeAppsUpdateCount = queryClient.getQueryState(orgAppsOptions.queryKey)?.dataUpdateCount ?? 0;
    if (forceRefresh) {
      // Force live network validation even under device clock skew (#13315).
      void queryClient.invalidateQueries({
        queryKey: orgAppsOptions.queryKey,
        exact: true,
        refetchType: 'none',
      });
    }
    const baseOrgAppsQueryFn = orgAppsOptions.queryFn;
    let orgAppsFetchedFromNetwork = false;
    const answer = await queryClient.fetchQuery({
      ...orgAppsOptions,
      ...(typeof baseOrgAppsQueryFn === 'function'
        ? {
            queryFn: async (ctx) => {
              const res = await baseOrgAppsQueryFn(ctx);
              orgAppsFetchedFromNetwork = true;
              return res;
            },
          }
        : {}),
      staleTime: forceRefresh ? 0 : 30_000,
      retry: false,
    });
    if (getCurrentOrg() !== slug) return;
    if (!isSessionValidationTokenCurrent(queryClient, startToken)) return;

    const afterAppsState = queryClient.getQueryState(orgAppsOptions.queryKey);
    const orgAppsConfirmedLive =
      orgAppsFetchedFromNetwork ||
      (afterAppsState !== undefined &&
        afterAppsState.dataUpdateCount > beforeAppsUpdateCount &&
        (orgAppsHydratedAt === null || afterAppsState.dataUpdatedAt !== orgAppsHydratedAt));

    setOrgModules(effectiveModules(getConfig().modules, answer.apps));
    appsLoadedFor = slug;
    appsDeniedFor = null;

    // Never treat a cancelled/reverted fetchQuery (TanStack Query revert: true) as live server confirmation (#13315).
    if (!orgAppsConfirmedLive) return;

    // Resolve the authoritative (slug, orgId) pair ONLY from a live (non-hydrated) me.get response so a
    // slug rename cannot confirm a stale hydrated orgId (#13315).
    let verifiedOrgId = resolveLiveVerifiedOrgId(queryClient, slug);
    if (!verifiedOrgId) {
      const meOptions = orpc.me.get.queryOptions();
      const meHydratedAt = getHydratedQueryUpdatedAt(queryClient, meOptions.queryKey);
      const beforeMeState = queryClient.getQueryState(meOptions.queryKey);
      const beforeMeUpdateCount = beforeMeState?.dataUpdateCount ?? 0;
      if (meHydratedAt !== null && beforeMeState?.dataUpdatedAt === meHydratedAt) {
        void queryClient.invalidateQueries({
          queryKey: meOptions.queryKey,
          exact: true,
          refetchType: 'none',
        });
      }
      const baseMeQueryFn = meOptions.queryFn;
      let meFetchedFromNetwork = false;
      const liveMe = await queryClient.fetchQuery({
        ...meOptions,
        ...(typeof baseMeQueryFn === 'function'
          ? {
              queryFn: async (ctx) => {
                const res = await baseMeQueryFn(ctx);
                meFetchedFromNetwork = true;
                return res;
              },
            }
          : {}),
        staleTime: 0,
        retry: false,
      });
      if (getCurrentOrg() !== slug) return;
      if (!isSessionValidationTokenCurrent(queryClient, startToken)) return;
      const afterMeState = queryClient.getQueryState(meOptions.queryKey);
      const meConfirmedLive =
        meFetchedFromNetwork ||
        (afterMeState !== undefined &&
          afterMeState.dataUpdateCount > beforeMeUpdateCount &&
          (meHydratedAt === null || afterMeState.dataUpdatedAt !== meHydratedAt));
      if (!meConfirmedLive) return;
      recordLiveMeOrgMappings(queryClient, liveMe);
      verifiedOrgId = resolveLiveVerifiedOrgId(queryClient, slug);
    }
    if (!verifiedOrgId) return;

    const wasConfirmed = isOrgAccessConfirmed(queryClient, { orgSlug: slug, orgId: verifiedOrgId });
    if (confirmOrgAccess(queryClient, { orgSlug: slug, orgId: verifiedOrgId }) && !wasConfirmed) {
      void hydrateOrgContentQueryCache({ queryClient, orgSlug: slug, orgId: verifiedOrgId });
    }
  } catch (error) {
    if (isMfaRequired(error)) {
      // Session is valid pending 2nd factor (#1611/#1912): stay fail-closed for Tier 2 content
      // without wiping QueryClient/IDB so api.ts retryRefused can resume after MFA completes (#13315).
      revokeOrgAccessConfirmation(queryClient, slug);
      cancelPendingHydration();
      return;
    }
    if (isOrgAppsAccessDenied(error)) {
      revokeOrgAccessConfirmation(queryClient, slug);
      cancelPendingHydration();
      if (appsLoadedFor === slug) appsLoadedFor = null;
      const isForbiddenNotRevoked = !isUnauthenticated(error) && !isOrgAccessRevoked(error);
      // Resolve the known orgId before evicting org-scoped RAM queries, then evict stale cached org.apps
      // and other org-scoped queries so router.invalidate() from setOrgModules(null) never re-applies
      // denied cached modules or loops on 403 NOT_A_MEMBER (#13315).
      const deniedOrgId = isForbiddenNotRevoked ? resolveKnownOrgId(queryClient, slug) : null;
      evictOrgScopedQueriesFromMemory(queryClient);
      // 401/SESSION_REVOKED_IN_ORG are already wiped by api.ts QueryCache.onError; for 403/NOT_A_MEMBER,
      // purge ONLY the known cached orgId in IndexedDB without clearing user-level queries (avoiding
      // notMember flicker) and never escalate an unknown/typo slug into a global wipe (#13315).
      if (deniedOrgId) {
        void wipeQueryCache({
          reason: 'org_revoked',
          orgId: deniedOrgId,
        });
        const meKey = orpc.me.get.queryKey();
        const meHydratedAt = getHydratedQueryUpdatedAt(queryClient, meKey);
        const meState = queryClient.getQueryState(meKey);
        if (meHydratedAt !== null && meState?.dataUpdatedAt === meHydratedAt) {
          void queryClient.invalidateQueries({ queryKey: meKey, exact: true });
        }
      }
      // Capture session-scoped denial token AFTER wipeQueryCache (which bumps wipeGeneration synchronously)
      // and BEFORE setOrgModules(null) (which triggers router.invalidate() -> loadOrgApps()) (#13315).
      appsDeniedFor = isForbiddenNotRevoked ? { slug, token: getSessionValidationToken(queryClient) } : null;
      setOrgModules(null);
      return;
    }
    // The first read of an org that fails leaves the deployment's list; one that fails later keeps the last answer.
    if (appsLoadedFor !== slug) setOrgModules(null);
  }
}
async function loadOrgApps(slug: string): Promise<boolean> {
  // Keep 403/access-denied state stable within the same session/wipe epoch so router.invalidate()
  // from setOrgModules(null) never re-applies stale cached org.apps or loops, while allowing a
  // subsequent sign-out and re-login to the same org to revalidate cleanly (#13315).
  if (appsDeniedFor !== null) {
    if (appsDeniedFor.slug === slug && isSessionValidationTokenCurrent(queryClient, appsDeniedFor.token)) {
      return false;
    }
    appsDeniedFor = null;
  }
  // Only take the 30s SWR fast path when live server access was ALREADY confirmed in this session (#13315).
  if (appsLoadedFor === slug && isOrgAccessConfirmed(queryClient, { orgSlug: slug })) {
    void readOrgApps(slug);
    return true;
  }
  const cached = queryClient.getQueryData<{ apps?: readonly OrgAppRow[] }>(orpc.org.apps.queryKey());
  if (cached && Array.isArray(cached.apps)) {
    setOrgModules(effectiveModules(getConfig().modules, cached.apps));
    // Mark display state populated so a transient 5xx does not reset modules and trigger a router.invalidate() loop,
    // while keeping org-access confirmation false until forced live server validation succeeds (#13315).
    appsLoadedFor = slug;
    void readOrgApps(slug, true);
    return true;
  }
  await readOrgApps(slug, true);
  return false;
}

// A screen of a module this deployment leaves out (LUDY_MODULES) sends you to the overview (ADR-0031 §3, #3225). The module of
// every screen comes from the manifests (#1652), so a new module's screens are guarded without a line here. The screen
// is the matched route's own path ('/$slug/journal' for /acme/JOURNAL), not the address as typed.
async function requireInstalledScreen(
  slug: string,
  matches: readonly { fullPath: unknown }[],
  verifyFreshOnMiss = false,
) {
  const screen = matches.at(-1)?.fullPath;
  if (typeof screen !== 'string') return;
  if (screenInstalled(installedModules(), screen)) return;
  if (verifyFreshOnMiss) {
    // Cached org.apps may predate a newly-enabled app: confirm with the server before redirecting (#13280).
    await readOrgApps(slug, true);
    if (screenInstalled(installedModules(), screen)) return;
  }
  throw redirect({ to: '/$slug/vy', params: { slug } });
}

// Backward-compatible legacy /o/<slug> and /o/<slug>/* redirects to /<slug>/* preserving query string and hash (#8760).
function optionalHash(rawHash: string): { hash?: string } {
  const clean = rawHash.replace(/^#/, '');
  return clean ? { hash: clean } : {};
}

const legacyOrgIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/o/$slug',
  beforeLoad: ({ params, location }) => {
    throw redirect({
      to: '/$slug/vy',
      params: { slug: params.slug },
      search: true,
      ...optionalHash(location.hash),
      replace: true,
    });
  },
});

const legacyOrgSplatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/o/$slug/$',
  beforeLoad: ({ params, location }) => {
    const rawSplat = (params._splat ?? '').replace(/^\/+/, '');
    if (!rawSplat) {
      throw redirect({
        to: '/$slug/vy',
        params: { slug: params.slug },
        search: true,
        ...optionalHash(location.hash),
        replace: true,
      });
    }
    const encodedSplat = rawSplat.split('/').map(encodeURIComponent).join('/');
    throw redirect({
      to: `/${encodeURIComponent(params.slug)}/${encodedSplat}` as never,
      search: true,
      ...optionalHash(location.hash),
      replace: true,
    });
  },
});

export const orgRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/$slug',
  beforeLoad: async ({ params, matches, preload }) => {
    if (isReservedNonOrgSlug(params.slug)) throw notFound({ routeId: '__root__' });
    // Never mutate the active org or clear its cache while hovering a link to another org.
    if (preload && getCurrentOrg() !== params.slug) return;
    await enterOrg(params.slug);
    // Warm core shell boot queries in parallel with org.apps so OrgLayout renders with zero waterfall (#11741).
    prefetchActiveOrg(params.slug, orpc.me.get.queryOptions());
    prefetchActiveOrg(params.slug, orpc.org.get.queryOptions());
    prefetchActiveOrg(params.slug, orpc.ai.meter.queryOptions({ input: {} }));
    const usedCachedApps = await loadOrgApps(params.slug);
    await requireInstalledScreen(params.slug, matches, usedCachedApps);
  },
  component: OrgLayout,
  notFoundComponent: OrgNotFoundPage,
});

const orgIndexRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/',
  beforeLoad: ({ params, location }) => {
    throw redirect({
      to: '/$slug/vy',
      params: { slug: params.slug },
      search: true,
      ...optionalHash(location.hash),
      replace: true,
    });
  },
});

// What waits for the user in this org today (#1249): first in the app switcher, and where opening an org lands (#3225).
const overviewRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'overview',
  loader: ({ params }) => {
    // Warm core Home bootstrap reads in parallel during route transition instead of waiting for post-mount waterfalls (#8386).
    prefetchActiveOrg(params.slug, orpc.org.overview.queryOptions());
    prefetchActiveOrg(params.slug, orpc.today.list.queryOptions());
    prefetchActiveOrg(params.slug, orpc.overview.homeLayout.get.queryOptions());
    prefetchActiveOrg(params.slug, orpc.org.get.queryOptions());
  },
  component: OverviewPage,
});
// ?status= keeps the Inbox tab other than pending (#1513).
export const inboxRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'inbox',
  validateSearch: parseInboxSearch,
  loaderDeps: ({ search }) => ({ status: search.status ?? ('pending' as const) }),
  loader: ({ params, deps }) => {
    prefetchActiveOrg(params.slug, orpc.inbox.list.queryOptions({ input: { status: deps.status } }));
  },
  component: InboxPage,
});
export const inboxDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'inbox/$id',
  loader: ({ params }) => {
    const id = normalizeInboxUuid(params.id);
    if (id) {
      prefetchActiveOrg(params.slug, orpc.inbox.get.queryOptions({ input: defaultInboxGetInput(id) }));
    }
  },
  component: InboxDetailPage,
});
const intakeRoute = createRoute({ getParentRoute: () => orgRoute, path: 'intake', component: IntakePage });
// ?q= starts the documents and vendors filters, and ?from=&to= sets the journal's range: where the command palette's
// search results go (#673).
const documentsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'documents',
  validateSearch: parseTextSearch,
  component: DocumentsPage,
});
const vendorsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'vendors', validateSearch: parseTextSearch, component: VendorsPage });
// Customers of sales invoices and receivables (issue #670); ?q= opens it on a search (a tax code or a name).
const customersRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'customers',
  validateSearch: parseTextSearch,
  component: CustomersPage,
});
// The Tổng quan of the Kế toán app (#2631).
const accountingOverviewRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting',
  validateSearch: parseAccountingOverviewSearch,
  loader: ({ params }) => {
    const entityId = cachedChosenEntityId(params.slug);
    if (entityId === undefined) return;
    prefetchActiveOrg(
      params.slug,
      orpc.financeOverview.get.queryOptions({
        input: { range: 'last_30_days', ...(entityId ? { legalEntityId: entityId } : {}) },
      }),
    );
  },
  component: AccountingOverviewPage,
});
// Unified Month-End Close Hub (Wave 64c, Refs #7891; International period-close parity Refs #12017).
const monthEndHubRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/month-end',
  component: MonthEndHubPage,
});
// Unified SME Accounting Reports Hub (Wave 69c, Refs #8104).
const financeReportsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/reports',
  component: FinanceReportsPage,
});
// Accounting Risk Control & Internal Controls Hub (Wave 70a #8125; Wave 19-5 Global parity #12644).
const riskControlRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/risk-control',
  component: RiskControlPage,
});
// Circular 78/96 Form 01/TNDN: purchases without invoice (Wave 70d, Refs #8128).
const form01TndnRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/form-01-tndn',
  component: () => (
    <VnOnlyRouteGuard section="finance">
      <Form01TndnPage />
    </VnOnlyRouteGuard>
  ),
});
// Circular 103/2014 Form 01/NTNN: Foreign Contractor Tax (FCT-2, Refs #8574).
const fctRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/fct',
  validateSearch: parseFctSearch,
  component: () => (
    <VnOnlyRouteGuard section="finance">
      <FctPage />
    </VnOnlyRouteGuard>
  ),
});
// Unified Tax Compliance Calendar & Filing Readiness Hub (Wave 5A-2, Refs #9887; International guidance Refs #11956).
const taxCalendarRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/tax-calendar',
  validateSearch: parseTaxCalendarSearch,
  component: TaxCalendarPage,
});
// Standalone TK 141 Employee Advances & Expense Claims Workspace (Wave 5C-B2, Refs #10103).
const accountingAdvancesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/advances',
  component: AccountingAdvancesPage,
});
// Reversed & Voided Voucher Recovery Hub (Wave 70c, Refs #8127).
const voucherRecoveryRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/recovery',
  component: VoucherRecoveryPage,
});
// SME Costing & Profitability Hub (Wave 70b, Refs #8126).
const financeCostingRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/costing',
  component: FinanceCostingPage,
});
// The overdue customers and their reminder mails (#2488).
const paymentRemindersRoute = createRoute({ getParentRoute: () => orgRoute, path: 'payment-reminders', component: PaymentRemindersPage });
// The drafts of the sales e-invoices (#2500), plus ADR-0050 browser handoff search params (#3812).
const salesInvoicesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sales-invoices',
  validateSearch: parseSalesInvoiceHandoffSearch,
  component: function SalesInvoicesRoutePage() {
    const search = salesInvoicesRoute.useSearch();
    return <SalesInvoicesPage prefill={search} />;
  },
});
// Recurring sales invoice schedules & read-only Ly billing brief (Wave 5C-A2, #10101).
const recurringSalesInvoicesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sales-invoices/recurring',
  component: RecurringSalesInvoicesPage,
});
const stockRoute = createRoute({ getParentRoute: () => orgRoute, path: 'stock', component: StockPage });
// The Household screen opens on the household a notice is about (?legalEntityId=).
function HouseholdScreen() {
  const search: HouseholdSearch = useSearch({ strict: false });
  return (
    <VnOnlyRouteGuard section="finance">
      <HouseholdPage initialEntityId={search.legalEntityId} />
    </VnOnlyRouteGuard>
  );
}
const householdRoute = createRoute({ getParentRoute: () => orgRoute, path: 'household', validateSearch: parseHouseholdSearch, component: HouseholdScreen });
const marketplaceRoute = createRoute({ getParentRoute: () => orgRoute, path: 'marketplace', component: MarketplaceBalancePage });
type HrEmployeesTabParam =
  | 'directory'
  | 'records'
  | 'approvals'
  | 'settings'
  | 'probation'
  | 'offboarding'
  | 'contracts';

interface HrEmployeesSearch {
  action?: 'new';
  employeeId?: string;
  tab?: HrEmployeesTabParam;
  focus?: 'probation' | 'expiring';
}

const HR_EMPLOYEES_TABS: ReadonlySet<string> = new Set([
  'directory',
  'records',
  'approvals',
  'settings',
  'probation',
  'offboarding',
  'contracts',
]);
const HR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseHrEmployeesSearch(search: Record<string, unknown>): HrEmployeesSearch {
  const out: HrEmployeesSearch = {};
  if (search.action === 'new') out.action = 'new';
  if (typeof search.employeeId === 'string' && HR_UUID_RE.test(search.employeeId)) {
    out.employeeId = search.employeeId.toLowerCase();
  }
  if (typeof search.tab === 'string' && HR_EMPLOYEES_TABS.has(search.tab)) {
    out.tab = search.tab as HrEmployeesTabParam;
  }
  if (search.focus === 'probation' || search.focus === 'expiring') {
    out.focus = search.focus;
  }
  return out;
}

// The HR app's staff list (#2530), with the hr module: owners and admins only.
// Sensitive HR reads log access in Runtime.query(), so they are intentionally not prefetched on hover (#7905).
const hrEmployeesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'hr/employees',
  validateSearch: parseHrEmployeesSearch,
  component: HrEmployeesPage,
});
const hrAttendanceRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/attendance', remountDeps: ({ params }) => params, component: HrAttendancePage });
// Lightweight recruiting (#3425): job openings, candidate pipeline, calendar interviews, 1-click hire and Ly brief.
const hrRecruitingRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/recruiting', component: HrRecruitingPage });
// The HR app's pay run (#2531): the months, the sheet, the approval and the payslips.
const hrPayrollRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/payroll', component: HrPayrollPage });
// The HR app's declaration lists (#2533): the D02-LT, the quarterly and annual PIT data and the certificate data, to print, save as a PDF or download as xlsx.
const hrDeclarationsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'hr/declarations',
  component: () => (
    <VnOnlyRouteGuard section="hr">
      <HrDeclarationsPage />
    </VnOnlyRouteGuard>
  ),
});
const hrBankTemplatesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'hr/bank-templates',
  component: () => (
    <VnOnlyRouteGuard section="hr">
      <HrBankTemplatesPage />
    </VnOnlyRouteGuard>
  ),
});
type HrMyTabParam = 'overview' | 'attendance' | 'pay' | 'profile' | 'checkin' | 'timesheet' | 'shifts' | 'payslips';

interface HrMySearch {
  tab?: HrMyTabParam;
  runId?: string;
  timesheetPeriodId?: string;
  qr?: string;
}

const HR_MY_TABS: ReadonlySet<string> = new Set(['overview', 'attendance', 'pay', 'profile', 'checkin', 'timesheet', 'shifts', 'payslips']);

export function parseHrMySearch(search: Record<string, unknown>): HrMySearch {
  const out: HrMySearch = {};
  if (typeof search.tab === 'string' && HR_MY_TABS.has(search.tab)) {
    out.tab = search.tab as HrMyTabParam;
  }
  if (typeof search.runId === 'string' && HR_UUID_RE.test(search.runId)) {
    out.runId = search.runId.toLowerCase();
  }
  if (typeof search.timesheetPeriodId === 'string' && HR_UUID_RE.test(search.timesheetPeriodId)) {
    out.timesheetPeriodId = search.timesheetPeriodId.toLowerCase();
  }
  if (typeof search.qr === 'string') {
    const qr = search.qr.trim();
    if (qr !== '' && qr.length <= HR_ATTENDANCE_QR_TOKEN_MAX) {
      out.qr = qr;
    }
  }
  return out;
}

// Sensitive HR self-service profile reads log access in Runtime.query(), so intentionally not prefetched on hover (#7905).
const hrMyRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'hr/my',
  validateSearch: parseHrMySearch,
  remountDeps: ({ params, search }) => ({
    ...params,
    tab: search.tab,
    runId: search.runId,
    timesheetPeriodId: search.timesheetPeriodId,
  }),
  component: HrSelfServicePage,
});
const journalRoute = createRoute({ getParentRoute: () => orgRoute, path: 'journal', validateSearch: parseJournalSearch, component: JournalPage });
// Cash and bank vouchers (issue #327); ?type=&from=&to= keep the list's filters (#1513).
const vouchersRoute = createRoute({ getParentRoute: () => orgRoute, path: 'vouchers', validateSearch: parseVouchersSearch, component: VouchersPage });
// The print view of one posted cash voucher (#6814): a sibling of the list, so it is not drawn inside it; the shell around it hides itself when printing.
export const voucherPrintRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'vouchers/$id/print',
  loader: ({ params }) => {
    const id = normalizeVoucherUuid(params.id);
    if (id) {
      prefetchActiveOrg(params.slug, orpc.vouchers.get.queryOptions({ input: defaultVoucherGetInput(id) }));
    }
  },
  component: VoucherPrintPage,
});
// The register of fixed assets and prepaid costs (issue #919); optional ?period=YYYY-MM&guard=open deep-links the TT45 guard (#10817).
const fixedAssetsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'fixed-assets',
  validateSearch: (search: Record<string, unknown>): { period?: string; guard?: 'open' } => ({
    ...(typeof search.period === 'string' && /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/.test(search.period) ? { period: search.period } : {}),
    ...(search.guard === 'open' ? { guard: 'open' as const } : {}),
  }),
  component: FixedAssetsPage,
});
const financeBudgetsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'budgets', component: FinanceBudgetsPage });
// VAT working per month or quarter (issue #316); ?period= keeps the one picked (#1513), as on the portal list.
const vatRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'vat',
  validateSearch: parsePeriodSearch,
  component: () => (
    <VnOnlyRouteGuard section="finance">
      <VatPage />
    </VnOnlyRouteGuard>
  ),
});
// Reconciliation with the tax portal's purchase list (issue #465).
const portalListRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'portal-invoices',
  validateSearch: parsePortalSearch,
  component: () => (
    <VnOnlyRouteGuard section="finance">
      <PortalListPage />
    </VnOnlyRouteGuard>
  ),
});
// Ledger reports per month, quarter or year (issue #321); ?period=&report=&account= keep what is shown (#1513).
const ledgerRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ledger', validateSearch: parseLedgerSearch, component: LedgerPage });
// Bank statements per bank account (issue #326). ?account=1121&month=2026-09 opens that account and month (the Inbox
// links its open lines here).
const bankRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'bank',
  // The router reads a digits-only value (a hand-typed ?account=1121) as a number, so a whole number counts as its code.
  validateSearch: (search: Record<string, unknown>): { account?: string; month?: string; docRequests?: 'open' } => {
    const account = typeof search.account === 'number' && Number.isSafeInteger(search.account) ? String(search.account) : search.account;
    return {
      ...(typeof account === 'string' && /^[0-9A-Za-z._-]{3,50}$/.test(account) ? { account } : {}),
      ...(typeof search.month === 'string' && /^\d{4}-\d{2}$/.test(search.month) ? { month: search.month } : {}),
      ...(search.docRequests === 'open' ? { docRequests: 'open' as const } : {}),
    };
  },
  component: BankPage,
});
// The bank lines a voucher settles, with who approved each and how it matched (#2385).
const bankMatchedRoute = createRoute({ getParentRoute: () => orgRoute, path: 'bank/matched', component: BankMatchedPage });
// Opening balances from Excel (#320), reached from the journal.
const openingBalanceRoute = createRoute({ getParentRoute: () => orgRoute, path: 'journal/opening-balances', component: OpeningBalancePage });
// The Vietnamese quick guide (issue #310), linked from the empty Inbox; it walks through finance screens.
const guideRoute = createRoute({ getParentRoute: () => orgRoute, path: 'guide', component: GuidePage });
// Every Social page shows the org's publishing hold (#946) above it while one is on.
const socialRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'social',
  component: () => (
    <>
      <Suspense fallback={null}>
        <PublishHoldBanner />
      </Suspense>
      <Outlet />
    </>
  ),
});
const socialIndexRoute = createRoute({ getParentRoute: () => socialRoute, path: '/', validateSearch: parseSocialSearch, component: SocialPage });
// ?at=<ISO time>: the calendar starts a post planned for that time (#580); ?idea=<id>: a draft made from an idea (#701);
// ?channel=<id>: a post for that channel, from the notice of its queue running low (#1079); ?photo=<file id>: an AI draft
// from that library photo (#1191).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const socialNewRoute = createRoute({
  getParentRoute: () => socialRoute,
  path: 'new',
  validateSearch: (search: Record<string, unknown>): { at?: string; idea?: string; listening?: string; occasion?: string; on?: string; channel?: string; photo?: string; mail?: string } => ({
    ...(typeof search.at === 'string' && !Number.isNaN(Date.parse(search.at)) ? { at: new Date(search.at).toISOString() } : {}),
    // ?occasion=<id>&on=<YYYY-MM-DD>: a post for an occasion of the calendar (#702).
    ...(typeof search.occasion === 'string' && OCCASION_IDS.has(search.occasion) && typeof search.on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(search.on) ? { occasion: search.occasion, on: search.on } : {}),
    ...(typeof search.idea === 'string' && UUID.test(search.idea) ? { idea: search.idea.toLowerCase() } : {}),
    // ?listening=<id>: a response draft made from a Social Listening item (#10225).
    ...(typeof search.listening === 'string' && UUID.test(search.listening) ? { listening: search.listening.toLowerCase() } : {}),
    ...(typeof search.channel === 'string' && UUID.test(search.channel) ? { channel: search.channel.toLowerCase() } : {}),
    ...(typeof search.photo === 'string' && UUID.test(search.photo) ? { photo: search.photo.toLowerCase() } : {}),
    // ?mail=<inbound message id>: an AI draft from a forwarded mail of the Inbox (#779).
    ...(typeof search.mail === 'string' && UUID.test(search.mail) ? { mail: search.mail.toLowerCase() } : {}),
  }),
  component: SocialComposePage,
});
const socialChannelsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'channels', component: withOAuthResult(SocialChannelsPage, 'channels') });
const socialImportRoute = createRoute({ getParentRoute: () => socialRoute, path: 'import', component: SocialImportPage });
const socialSnippetsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'snippets', component: SocialSnippetsPage });
const socialNotificationsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'notifications', component: SocialNotificationsPage });
// The Inbox of the Social app (CV3, #2306): comments and private messages in three panes; ?status=&kind=&channel=&assignee=&q= keep the tab and the filters,
// ?c= the open thread (where Home's and a notification's links go).
const socialInboxRoute = createRoute({
  getParentRoute: () => socialRoute,
  path: 'inbox',
  validateSearch: parseConversationInboxSearch,
  loaderDeps: ({ search }) => ({
    ...(search.status ? { status: search.status } : {}),
    ...(search.kind ? { kind: search.kind } : {}),
    ...(search.channel ? { channel: search.channel } : {}),
    ...(search.post ? { post: search.post } : {}),
    ...(search.c ? { c: search.c } : {}),
  }),
  loader: ({ params, deps }) => {
    if (!safeModuleInstalled('social')) return;
    const countsInput = inboxCountsInput(deps);
    const status = deps.status ?? 'new';
    prefetchActiveOrg(params.slug, orpc.channels.list.queryOptions({ input: { includeMessaging: true } }));
    prefetchActiveOrg(params.slug, orpc.conversations.counts.queryOptions({ input: countsInput }));
    prefetchActiveOrg(params.slug, orpc.conversations.inboxFacets.queryOptions({ input: { ...countsInput, status } }));
    if (deps.c) {
      prefetchActiveOrg(params.slug, orpc.conversations.get.queryOptions({ input: { conversationId: deps.c } }));
    }
  },
  component: SocialInboxPage,
});
// The comment inbox of CV1 (#2303) moved into the Inbox group: its old address opens the Inbox on the comment threads.
const socialCommentsRoute = createRoute({
  getParentRoute: () => socialRoute,
  path: 'comments',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/$slug/social/inbox', params: { slug: (params as { slug: string }).slug }, search: { kind: 'comment_thread' } });
  },
});
const socialLabelsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'labels', component: SocialLabelsPage });
const socialIdeasRoute = createRoute({ getParentRoute: () => socialRoute, path: 'ideas', component: SocialIdeasPage });
const socialBioRoute = createRoute({ getParentRoute: () => socialRoute, path: 'bio', component: SocialBioPage });
const socialLandingPagesRoute = createRoute({ getParentRoute: () => socialRoute, path: 'landing-pages', component: SocialLandingPagesPage });
const socialQrStudioRoute = createRoute({ getParentRoute: () => socialRoute, path: 'qr-studio', component: SocialQrStudioPage });
const socialCampaignsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'campaigns', component: SocialCampaignsPage });
const socialFeedsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'feeds', component: SocialFeedsPage });
const socialListeningRoute = createRoute({ getParentRoute: () => socialRoute, path: 'listening', validateSearch: parseSocialListeningSearch, component: SocialListeningPage });
const socialPostRoute = createRoute({ getParentRoute: () => socialRoute, path: '$id', component: SocialPostPage });
// The content plan to print (#978), outside the org's frame so only the plan reaches the paper.
const socialPlanPrintRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/$slug/print/social-plan',
  beforeLoad: async ({ params, matches }) => {
    await enterOrg(params.slug);
    await readOrgApps(params.slug); // these routes do not mount the shell, so nothing else would send a switched-off screen away
    await requireInstalledScreen(params.slug, matches);
  },
  validateSearch: parsePlanSearch,
  component: SocialPlanPrintPage,
});
// Settings is eight tabs, each its own screen (#3589, merged from eleven in lean nav F9, #4799); the first keeps the address `settings`. ?invite=<email> fills the invite form: onboarding sends a firm here to invite the new client's
// contact (issue #324), and the form is on the members tab. An old link to a card of the single page (`settings#quote-settings`, `settings#integrations`...) goes to the tab that holds it, with its #fragment.
const parseSettingsSearch = (search: Record<string, unknown>): { invite?: string } => (typeof search.invite === 'string' ? { invite: search.invite.slice(0, 320) } : {});
// `?todayMail=off` on the notifications tab shows the one-click turn-off of the daily brief (#2406).
const parseTodayMailSearch = (search: Record<string, unknown>): { todayMail?: 'off' } => (search.todayMail === 'off' ? { todayMail: 'off' } : {});
export const vyWorkspaceRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'vy',
  loader: ({ params }) => {
    if (!safeScreenInstalled(`/${params.slug}/vy`)) return;
    // Warm core Vy Home bootstrap reads in parallel during route transition (#10889, #14489).
    // Strictly read-only DB/config queries: never prefetch HR actionFeed or AI model generation endpoints.
    prefetchActiveOrg(params.slug, orpc.today.list.queryOptions());
    prefetchActiveOrg(params.slug, orpc.tasks.list.queryOptions({ input: defaultVyTasksListInput() }));
    prefetchActiveOrg(params.slug, orpc.org.get.queryOptions());
    prefetchActiveOrg(params.slug, orpc.ai.meter.queryOptions({ input: {} }));
    prefetchActiveOrg(params.slug, orpc.vy.activity.list.queryOptions({ input: defaultVyActivityListInput() }));
    prefetchActiveOrg(params.slug, orpc.vy.outputs.list.queryOptions({ input: defaultVyOutputsListInput() }));
    prefetchActiveOrg(params.slug, orpc.inbox.list.queryOptions({ input: defaultVyPendingInboxInput() }));
    prefetchActiveOrg(params.slug, orpc.vy.routines.list.queryOptions({ input: defaultVyRoutinesListInput() }));
  },
  component: lazyPage(['core', 'hr'], () => import('./routes/vy-workspace.tsx'), 'VyWorkspacePage'),
});

const settingsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'settings',
  validateSearch: parseSettingsSearch,
  beforeLoad: ({ params, search, location }) => {
    const tab = legacySettingsTab(location.hash, search);
    if (tab) throw redirect({ to: SETTINGS_TAB_TO[tab], params: { slug: (params as { slug: string }).slug }, search, hash: location.hash.replace(/^#/, ''), replace: true });
  },
  component: SettingsOrgPage,
});
const settingsGeneralRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/general', component: SettingsGeneralPage });
const settingsMembersRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/members', validateSearch: parseSettingsSearch, component: SettingsMembersPage });
const settingsAppsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'settings/apps',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/$slug/apps', params: { slug: (params as { slug: string }).slug }, search: { manage: 1 }, replace: true });
  },
});
const settingsSalesRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/sales', component: SettingsSalesPage });
const settingsAccountingRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/accounting', component: SettingsAccountingPage });
const settingsConnectionsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/connections', component: SettingsConnectionsPage });
const settingsIntegrationsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/integrations', component: SettingsIntegrationsHubPage });
const settingsAboutRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/about', component: SettingsAboutPage });
// The pages that were merged into another (lean nav F9, #4799) keep their addresses: an old link, a mail, a bookmark lands on the page that holds the card now, with its #fragment (the card its page held when the link names none) and its search.
const movedSettingsRedirect = (page: keyof typeof MOVED_SETTINGS_PAGES, params: unknown, search: { todayMail?: 'off' }, hash: string) => {
  const moved = MOVED_SETTINGS_PAGES[page];
  return redirect({ to: SETTINGS_TAB_TO[moved.tab], params: { slug: (params as { slug: string }).slug }, search: search as never, hash: hash.replace(/^#/, '') || moved.card, replace: true });
};
const settingsBookingsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'settings/bookings',
  validateSearch: parseTodayMailSearch,
  beforeLoad: ({ params, search, location }) => {
    throw movedSettingsRedirect('settings/bookings', params, search, location.hash);
  },
});
const settingsQuotesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'settings/quotes',
  validateSearch: parseTodayMailSearch,
  beforeLoad: ({ params, search, location }) => {
    throw movedSettingsRedirect('settings/quotes', params, search, location.hash);
  },
});
const settingsNotificationsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'settings/notifications',
  validateSearch: parseTodayMailSearch,
  component: SettingsNotificationsPage,
});
const settingsSecurityRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'settings/security',
  validateSearch: parseTodayMailSearch,
  beforeLoad: ({ params, search, location }) => {
    const fragment = location.hash.replace(/^#/, '');
    if (fragment === SETTINGS_CARD.notifications || fragment === SETTINGS_CARD.todayMail) {
      throw redirect({ to: SETTINGS_TAB_TO.notifications, params: { slug: (params as { slug: string }).slug }, search: search as never, hash: fragment, replace: true });
    }
    if (fragment === SETTINGS_CARD.profileAvatar) {
      throw redirect({ to: SETTINGS_TAB_TO.general, params: { slug: (params as { slug: string }).slug }, hash: fragment, replace: true });
    }
  },
  component: SettingsSecurityPage,
});
const settingsDataRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/data', component: SettingsDataPage });
// The audit log (#672): owners and admins only, which the page checks and the server enforces.
// ?targetType=&targetId= (and the other filters) open it filtered: a decided proposal links here (#1445).
const auditRoute = createRoute({ getParentRoute: () => orgRoute, path: 'audit', validateSearch: parseAuditSearch, component: AuditPage });
const personalDataRoute = createRoute({ getParentRoute: () => orgRoute, path: 'personal-data', component: PersonalDataPage });
// AI agents and tasks (ADR-0029) belong to the kernel, so every deployment has them.
// In-app notifications of the kernel and finance (#671).
// The daily brief mail's turn-off link opens `notifications?todayMail=off` (the kernel writes it); the preferences sit on `settings/notifications` (#14097).
const notificationsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'notifications',
  validateSearch: parseNotificationsSearch,
  beforeLoad: ({ params, search }) => {
    if (search.todayMail === 'off') throw redirect({ to: SETTINGS_TAB_TO.notifications, params: { slug: (params as { slug: string }).slug }, search: { todayMail: 'off' as const }, hash: SETTINGS_CARD.todayMail, replace: true });
  },
  component: NotificationsPage,
});
// Unified Apps & AI Hub (#13388): full-page app catalog, coworkers, AI budgets, and MCP connections.
const appsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'apps',
  validateSearch: (search: Record<string, unknown>): { manage?: 1 } => (search.manage === '1' || search.manage === 1 ? { manage: 1 } : {}),
  component: AppsPage,
});
// kernel.chart.get reads the full org chart and member profiles, so AgentsPage fetches it on open rather than hover (#7905).
const agentsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'agents', component: AgentsPage });
const agentProfileRoute = createRoute({ getParentRoute: () => orgRoute, path: 'agents/$agentKey', component: AgentProfilePage });
// The AI use and budgets and the AI apps connected over MCP: screens of the Ludy AI app (#3225), moved off the org chart screen and Settings.
const aiFlowsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ai-flows', component: AiFlowsPage });
const aiUsageRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ai-usage', component: AiUsagePage });
const aiConnectionsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ai-connections', component: AiConnectionsPage });
// ?filter= keeps the tab of the tasks list (#1513).
const tasksRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'tasks',
  validateSearch: parseTasksSearch,
  loaderDeps: ({ search }) => ({ filter: search.filter ?? ('open' as const) }),
  loader: ({ params, deps }) => {
    const input = deps.filter === 'mine' ? { mine: true } : deps.filter === 'open' ? { status: [...OPEN_TASK_STATUSES] } : {};
    prefetchActiveOrg(params.slug, orpc.tasks.list.queryOptions({ input }));
  },
  component: TasksPage,
});
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const parseCalendarSearch = (search: Record<string, unknown>): { view?: 'day' | 'week' | 'month'; date?: string } => ({
  ...(search.view === 'day' || search.view === 'week' || search.view === 'month' ? { view: search.view } : {}),
  ...(typeof search.date === 'string' && CALENDAR_DATE_RE.test(search.date) ? { date: search.date } : {}),
});
// Unified Calendar Slice 1 (#13243): cross-module personal + operational calendar inside Teamwork.
export const calendarRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'calendar',
  validateSearch: parseCalendarSearch,
  loaderDeps: ({ search }) => ({
    ...(search.view ? { view: search.view } : {}),
    ...(search.date ? { date: search.date } : {}),
  }),
  loader: ({ params, deps }) => {
    if (!safeScreenInstalled(`/${params.slug}/calendar`)) return;
    if (getCurrentOrg() !== params.slug) return;
    prefetchActiveOrg(params.slug, orpc.calendar.connections.queryOptions());
    prefetchActiveOrg(params.slug, orpc.calendar.providers.queryOptions());
    // Wait until me.get is cached so per-(user, org) layer preferences match CalendarPage exactly;
    // also skip unifiedRange when hr_events is enabled (triggers audited sensitive hr.team.leave_calendar.read)
    // or when finance is installed and bookEntities.list has not settled yet (#14489).
    const me = queryClient.getQueryData<{
      userId?: string;
      orgs?: ReadonlyArray<{ slug: string; orgId?: string }>;
    }>(orpc.me.get.queryKey());
    const activeOrg = me?.orgs?.find((o) => o.slug === params.slug);
    if (!me?.userId || !activeOrg?.orgId) return;
    const enabledLayers = readCalendarLayerPrefs({
      orgId: activeOrg.orgId,
      userId: me.userId,
      slug: params.slug,
    });
    if (!canPrefetchCalendarUnifiedRange(enabledLayers)) return;
    const financeInstalled = safeModuleInstalled('finance');
    const entityId = financeInstalled ? cachedChosenEntityId(params.slug) : null;
    if (financeInstalled && entityId === undefined) return;
    prefetchActiveOrg(
      params.slug,
      orpc.calendar.unifiedRange.queryOptions({
        input: defaultCalendarUnifiedRangeInput({
          view: deps.view,
          date: deps.date,
          timeZone: browserTimeZone(),
          enabledLayers,
          legalEntityId: entityId,
        }),
      }),
    );
  },
  component: CalendarPage,
});
const BOOKING_TARGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const parseBookingsSearch = (search: Record<string, unknown>): { period?: 'upcoming' | 'past'; tab?: 'bookings' | 'event-types' | 'group-sessions'; booking?: string } => ({
  ...(search.period === 'past' || search.period === 'upcoming' ? { period: search.period } : {}),
  ...(search.tab === 'bookings' || search.tab === 'event-types' || search.tab === 'group-sessions' ? { tab: search.tab } : {}),
  ...(typeof search.booking === 'string' && BOOKING_TARGET_UUID_RE.test(search.booking) ? { booking: search.booking.toLowerCase() } : {}),
});
// The bookings of the public booking page (#1320, #8185, #10658), with the crm module.
const bookingsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'bookings', validateSearch: parseBookingsSearch, component: BookingsPage });
const CONTACT_TARGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const parseContactTargetSearch = (search: Record<string, unknown>): { c?: string; contact?: string; view?: string } => {
  const view = normalizeCrmViewId(search.view);
  return {
    ...(typeof search.c === 'string' && CONTACT_TARGET_UUID_RE.test(search.c) ? { c: search.c.toLowerCase() } : {}),
    ...(typeof search.contact === 'string' && CONTACT_TARGET_UUID_RE.test(search.contact) ? { contact: search.contact.toLowerCase() } : {}),
    ...(view ? { view } : {}),
  };
};
// The contacts of the CRM (#2228, #10565): the org's parties with search, filters and saved views.
// Legacy ?c=<uuid> and ?contact=<uuid> links redirect to the dedicated Contact Detail page.
export const contactsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'contacts',
  validateSearch: parseContactTargetSearch,
  beforeLoad: ({ params, search }) => {
    const targetId = search.c ?? search.contact;
    if (targetId) {
      throw redirect({
        to: '/$slug/contacts/$contactId',
        params: { slug: params.slug, contactId: targetId },
        search: {},
        replace: true,
      });
    }
  },
  loaderDeps: ({ search }) => ({
    ...(search.view ? { view: search.view } : {}),
    ...(search.c ?? search.contact ? { targetId: search.c ?? search.contact } : {}),
  }),
  loader: ({ params, deps }) => {
    prefetchPartyListRoute(params.slug, 'people', deps);
  },
  component: ContactsPage,
});
const CONTACT_DETAIL_TABS = new Set(['all', 'tasks', 'notes', 'email', 'calls', 'deals']);
// Dedicated 2-column Contact Detail page (#10565).
const contactDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'contacts/$contactId',
  validateSearch: (search: Record<string, unknown>): { tab?: 'all' | 'tasks' | 'notes' | 'email' | 'calls' | 'deals' } =>
    typeof search.tab === 'string' && CONTACT_DETAIL_TABS.has(search.tab)
      ? { tab: search.tab as 'all' | 'tasks' | 'notes' | 'email' | 'calls' | 'deals' }
      : {},
  loader: ({ params }) => {
    if (CONTACT_TARGET_UUID_RE.test(params.contactId)) {
      prefetchActiveOrg(params.slug, orpc.crm.contacts.get.queryOptions({ input: { partyId: params.contactId.toLowerCase() } }));
    }
  },
  component: ContactDetailPage,
});
const parseCompanyTargetSearch = (search: Record<string, unknown>): { c?: string; company?: string; view?: string } => {
  const view = normalizeCrmViewId(search.view);
  return {
    ...(typeof search.c === 'string' && CONTACT_TARGET_UUID_RE.test(search.c) ? { c: search.c.toLowerCase() } : {}),
    ...(typeof search.company === 'string' && CONTACT_TARGET_UUID_RE.test(search.company) ? { company: search.company.toLowerCase() } : {}),
    ...(view ? { view } : {}),
  };
};
// The companies, apart from the people (#2438, #10566): the same list with the kind fixed.
// Legacy ?c=<uuid> and ?company=<uuid> links redirect to the dedicated Company Detail page.
export const companiesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'companies',
  validateSearch: parseCompanyTargetSearch,
  beforeLoad: ({ params, search }) => {
    const targetId = search.c ?? search.company;
    if (targetId) {
      throw redirect({
        to: '/$slug/companies/$companyId',
        params: { slug: params.slug, companyId: targetId },
        search: {},
        replace: true,
      });
    }
  },
  loaderDeps: ({ search }) => ({
    ...(search.view ? { view: search.view } : {}),
    ...(search.c ?? search.company ? { targetId: search.c ?? search.company } : {}),
  }),
  loader: ({ params, deps }) => {
    prefetchPartyListRoute(params.slug, 'companies', deps);
  },
  component: CompaniesPage,
});
// Dedicated 2-column Company Detail page (#10566).
const companyDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'companies/$companyId',
  validateSearch: (search: Record<string, unknown>): { tab?: 'all' | 'tasks' | 'notes' | 'email' | 'calls' | 'deals' } =>
    typeof search.tab === 'string' && CONTACT_DETAIL_TABS.has(search.tab)
      ? { tab: search.tab as 'all' | 'tasks' | 'notes' | 'email' | 'calls' | 'deals' }
      : {},
  loader: ({ params }) => {
    if (CONTACT_TARGET_UUID_RE.test(params.companyId)) {
      prefetchActiveOrg(params.slug, orpc.crm.contacts.get.queryOptions({ input: { partyId: params.companyId.toLowerCase() } }));
    }
  },
  component: CompanyDetailPage,
});
// Importing contacts from a CSV (#2229) and companies on their dedicated route (#10659).
const contactImportRoute = createRoute({ getParentRoute: () => orgRoute, path: 'contacts/import', component: ContactImportPage });
const companyImportRoute = createRoute({ getParentRoute: () => orgRoute, path: 'companies/import', component: CompanyImportPage });
// The org's deals (#2225, #11029), with the crm module.
const dealsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'deals',
  validateSearch: (search: Record<string, unknown>): { deal?: string; quote?: string; tab?: DealView; view?: string } => {
    const view = normalizeCrmViewId(search.view);
    const tab = normalizeDealView(search.tab);
    return {
      ...(typeof search.deal === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.deal) ? { deal: search.deal.toLowerCase() } : {}),
      ...(typeof search.quote === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.quote) ? { quote: search.quote.toLowerCase() } : {}),
      ...(tab ? { tab } : {}),
      ...(view ? { view } : {}),
    };
  },
  loader: ({ params }) => {
    // Pipeline stages are bounded and shared by both board and list views on desktop and mobile.
    prefetchActiveOrg(params.slug, orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  },
  component: DealsPage,
});
const DEAL_DETAIL_TABS = new Set(['overview', 'activity', 'quotes', 'meetings']);
// Dedicated 2-column Clarify-style deal detail page (#10329).
const dealDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'deals/$dealId',
  validateSearch: (search: Record<string, unknown>): { quote?: string; tab?: 'overview' | 'activity' | 'quotes' | 'meetings' } => ({
    ...(typeof search.quote === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.quote) ? { quote: search.quote.toLowerCase() } : {}),
    ...(typeof search.tab === 'string' && DEAL_DETAIL_TABS.has(search.tab) ? { tab: search.tab as 'overview' | 'activity' | 'quotes' | 'meetings' } : {}),
  }),
  loader: ({ params }) => {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.dealId)) {
      prefetchActiveOrg(params.slug, orpc.crm.deals.get.queryOptions({ input: { dealId: params.dealId } }));
    }
    prefetchActiveOrg(params.slug, orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  },
  component: DealDetailPage,
});
const QUOTE_WORKSPACE_STATUSES = new Set(['draft', 'sent', 'accepted', 'declined', 'superseded']);
// Org-wide Quotes workspace (#10657), grouped under Deals tabs.
const quotesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'quotes',
  validateSearch: (search: Record<string, unknown>): { status?: 'draft' | 'sent' | 'accepted' | 'declined' | 'superseded'; q?: string } => ({
    ...(typeof search.status === 'string' && QUOTE_WORKSPACE_STATUSES.has(search.status)
      ? { status: search.status as 'draft' | 'sent' | 'accepted' | 'declined' | 'superseded' }
      : {}),
    ...(typeof search.q === 'string' && search.q.trim() ? { q: search.q.trim().slice(0, 100) } : {}),
  }),
  loader: ({ params }) => {
    const reportOpts = orpc.crm.quotes.report.queryOptions({ input: { days: null } });
    prefetchActiveOrg(params.slug, { ...reportOpts, queryKey: [...reportOpts.queryKey, params.slug] });
  },
  component: QuotesPage,
});
const SALES_ORDER_WORKSPACE_STATUSES = new Set(['pending_confirmation', 'confirmed', 'cancelled']);
// Org-wide Sales Orders workspace (#10657), grouped under Deals tabs.
const salesOrdersRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'orders',
  validateSearch: (search: Record<string, unknown>): { status?: 'pending_confirmation' | 'confirmed' | 'cancelled'; q?: string } => ({
    ...(typeof search.status === 'string' && SALES_ORDER_WORKSPACE_STATUSES.has(search.status)
      ? { status: search.status as 'pending_confirmation' | 'confirmed' | 'cancelled' }
      : {}),
    ...(typeof search.q === 'string' && search.q.trim() ? { q: search.q.trim().slice(0, 100) } : {}),
  }),
  component: SalesOrdersPage,
});
// CRM Sales Order Returns, Exchanges & Warranty Claims Queue (#12631, Wave H5).
const orderReturnsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'orders/returns',
  component: OrderReturnsPage,
});

// Digital Gift Cards & Prepaid Store Credit Wallets workspace (#12629, Wave H3).
const giftCardsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'gift-cards',
  component: GiftCardsPage,
});
// External Collaborator (CTV / KOC) Affiliate Tracking Links & Monthly Commission Statements (#12847, Wave I3).
const affiliatesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'affiliates',
  component: AffiliatesPage,
});
// CRM CSAT recovery queue & verified testimonials moderation workspace (#12508, Wave G4).
const feedbackRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'feedback',
  component: FeedbackPage,
});
// CRM Customer Support Help Center admin workspace (#13306, #13307).
const HELP_ARTICLE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const helpCenterRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'help-center',
  validateSearch: (search: Record<string, unknown>): { article?: string; source?: 'faq_draft' } => {
    const raw = typeof search.article === 'string' ? search.article.trim() : '';
    if (!HELP_ARTICLE_UUID_RE.test(raw)) return {};
    return search.source === 'faq_draft' ? { article: raw, source: 'faq_draft' } : { article: raw };
  },
  component: HelpCenterPage,
});
// Members' notes (#1671), with the notes module: ?list= a list, ?q= a search, ?note= the note open.
const notesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'notes',
  validateSearch: parseNotesSearch,
  loaderDeps: ({ search }) => ({
    list: search.list ?? ('mine' as const),
    ...(search.view ? { view: search.view } : {}),
    ...(search.notebook ? { notebook: search.notebook } : {}),
    ...(search.stack ? { stack: search.stack } : {}),
    ...(search.sop ? { sop: search.sop } : {}),
    ...(search.tag ? { tag: search.tag } : {}),
    ...(search.q ? { q: search.q } : {}),
  }),
  loader: ({ params, deps }) => {
    if (!safeModuleInstalled('notes')) return;
    prefetchActiveOrg(params.slug, orpc.notes.notebooks.list.queryOptions({ input: {} }));
    if (deps.view === 'governance' || deps.q) return;
    // Wait until me.get (role) is already cached (e.g. in-app hover preload) before prefetching notes.list;
    // on a cold load to /$slug/notes?note=..., prefetching notes.list ahead of me.get lets notes.tsx's summary
    // placeholder mount <Editor> while role === undefined and lock editorMode to 'preview'.
    if (!queryClient.getQueryData(orpc.me.get.queryKey())) return;
    const sopFilter = deps.list === 'trash' ? undefined : deps.sop;
    const sopQueryFilter =
      sopFilter === 'sop'
        ? { docKind: 'sop' as const }
        : sopFilter === 'review_due'
          ? { docKind: 'sop' as const, sopStatus: 'review_due' as const }
          : {};
    const notebookFilter = deps.notebook
      ? { notebookId: deps.notebook }
      : deps.stack
        ? { stackName: deps.stack }
        : {};
    const baseInput = { view: deps.list, ...notebookFilter, ...sopQueryFilter };
    prefetchActiveOrg(params.slug, orpc.notes.list.queryOptions({ input: baseInput }));
    if (deps.tag) {
      prefetchActiveOrg(params.slug, orpc.notes.list.queryOptions({ input: { ...baseInput, tag: deps.tag } }));
    }
  },
  component: NotesPage,
});
// The member's own to-dos (#1673), with the notes module.
const myWorkRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'my-work',
  loader: ({ params }) => {
    if (!safeModuleInstalled('notes')) return;
    const displayPrefs = readMyWorkDisplayPrefs(params.slug);
    prefetchActiveOrg(params.slug, orpc.notes.todos.lists.list.queryOptions({ input: {} }));
    prefetchActiveOrg(
      params.slug,
      orpc.notes.todos.myWork.queryOptions({
        input: {
          timeZone: browserTimeZone(),
          ...(displayPrefs.sortBy === 'priority' ? { sort: 'priority' as const } : {}),
        },
      }),
    );
  },
  component: MyWorkPage,
});
// AI Meeting Notes (#2576), with the meetings module.
const meetingsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings',
  validateSearch: (search: Record<string, unknown>): { meetingsTab?: 'recorded' | 'today' | 'upcoming' | 'decisions'; tool?: 'digest' | 'ask'; settings?: 1 } => ({
    ...(search.meetingsTab === 'recorded' || search.meetingsTab === 'today' || search.meetingsTab === 'upcoming' || search.meetingsTab === 'decisions' ? { meetingsTab: search.meetingsTab } : {}),
    ...(search.tool === 'digest' || search.tool === 'ask' ? { tool: search.tool } : {}),
    ...(search.settings === '1' || search.settings === 1 ? { settings: 1 } : {}),
  }),
  loader: ({ params }) => {
    prefetchActiveOrg(params.slug, orpc.meetings.list.queryOptions({ input: { limit: 200 } }));
  },
  component: lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/meetings.tsx'), 'MeetingsPage'),
});
// Record a meeting in the app (#2581).
const meetingRecordRoute = createRoute({ getParentRoute: () => orgRoute, path: 'meetings/record',
  component: lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/meeting-record.tsx'), 'MeetingRecordPage'),
  // A booking opens this screen prefilled and linked (L1, #2587): its title, its contact and its calendar event. All optional; the ids are checked by the server on save.
  // Project, customer, and deal pages can also prefill context targets (#8913).
  // The member's own calendar list opens it with the title and the cached event (B1, #3165); the server checks the event is theirs.
  validateSearch: (search: Record<string, unknown>): { title?: string; projectId?: string; partyId?: string; dealId?: string; calendarEventId?: string; agendaId?: string } => ({
    ...(typeof search.title === 'string' ? { title: search.title.slice(0, 200) } : {}),
    ...(typeof search.projectId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.projectId.trim())
      ? { projectId: search.projectId.trim().toLowerCase() }
      : {}),
    ...(typeof search.partyId === 'string' ? { partyId: search.partyId } : {}),
    ...(typeof search.dealId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.dealId.trim())
      ? { dealId: search.dealId.trim().toLowerCase() }
      : {}),
    ...(typeof search.calendarEventId === 'string' ? { calendarEventId: search.calendarEventId } : {}),
    ...(typeof search.agendaId === 'string' ? { agendaId: search.agendaId } : {}),
  }),
});
const meetingSampleRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/sample',
  component: lazyPage(['core', 'meetings'], () => import('./routes/meeting-sample.tsx'), 'MeetingSamplePage'),
});
// Multi-meeting Highlight Reels (#12393): sequential clip player across Customer, Deal, Project, selected meetings, or all accessible meetings.
const meetingReelRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/reel',
  validateSearch: (search: Record<string, unknown>): MeetingReelSearch => parseMeetingReelSearch(search),
  component: lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/meeting-reel.tsx'), 'MeetingReelPage'),
});
// Cross-Meeting Knowledge Search Workbench (#12524): unified bounded search across decisions, open actions, payment promises, highlights, and quotes.
const meetingKnowledgeRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/knowledge',
  validateSearch: (search: Record<string, unknown>): MeetingKnowledgeSearch => parseMeetingKnowledgeSearch(search),
  component: lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/meeting-knowledge.tsx'), 'MeetingKnowledgePage'),
});
// Team Meeting Intelligence & Coaching Trends Dashboard (#12574): zero-N+1 cadence, coverage, coaching leaderboard, and recurring trim signals.
const meetingInsightsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/insights',
  validateSearch: (search: Record<string, unknown>): MeetingInsightsSearch => parseMeetingInsightsSearch(search),
  component: lazyPage(['core', 'crm', 'meetings', 'notes', 'projects'], () => import('./routes/meeting-insights.tsx'), 'MeetingInsightsPage'),
});
const meetingDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/$id',
  component: lazyPage(['core', 'crm', 'meetings', 'notes', 'projects', 'settings', 'sign'], () => import('./routes/meeting-detail.tsx'), 'MeetingDetailPage'),
  // A search hit opens the transcript at its line (L2, #2589): ?seg= the transcript line to scroll to and mark.
  // Clip deep-links (#12057) add strict ?clip=start-end, optional UUID ?hl=, and ?tab=; instant search (#12968) adds integer ?t= (0..86400); only shape is validated here while access stays enforced by auth + RLS.
  validateSearch: (search: Record<string, unknown>): { seg?: string; clip?: string; hl?: string; tab?: string; t?: number } => ({ ...(typeof search.seg === 'string' && /^[0-9a-f-]{36}$/i.test(search.seg) ? { seg: search.seg.toLowerCase() } : {}), ...(typeof search.clip === 'string' && parseClipParam(search.clip) !== null ? { clip: search.clip } : {}), ...(typeof search.hl === 'string' && parseHighlightIdParam(search.hl) !== null ? { hl: search.hl.toLowerCase() } : {}), ...(typeof search.tab === 'string' && isMeetingDetailTab(search.tab) ? { tab: search.tab } : {}), ...(parseDeepLinkSeconds(search.t) !== null ? { t: parseDeepLinkSeconds(search.t)! } : {}) }),
});
// The printable minutes of a meeting, "Xem biên bản" (Meetings A4, #3162), outside the org's frame so only the sheet reaches the paper: only what the recorder published, read by the meeting's readers.
const meetingMinutesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/$slug/print/meeting-minutes/$id',
  beforeLoad: async ({ params, matches }) => {
    await enterOrg(params.slug);
    await readOrgApps(params.slug); // these routes do not mount the shell, so nothing else would send a switched-off screen away
    await requireInstalledScreen(params.slug, matches);
  },
  component: lazyPage(['core', 'crm', 'meetings', 'notes'], () => import('./routes/meeting-minutes.tsx'), 'MeetingMinutesPage'),
});
// The ad accounts' spend and results, read only, with the ads module (ADR-0040, #2217): ?account= the account shown and
// ?range= the period. A group of the Social app on the rail.
const emailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'email', validateSearch: parseEmailSearch, component: EmailPage });
// Ludy Mail Slice 3b (#13558, Refs #13355): 3-pane AI business webmail in Teamwork.
export const mailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'mail',
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    mailbox?: string;
    folder?: string;
    thread?: string;
    filter?: 'unread' | 'flagged' | 'important' | 'attachments';
    view?: 'attachments';
  } => ({
    ...(typeof search.mailbox === 'string' && UUID.test(search.mailbox.trim())
      ? { mailbox: search.mailbox.trim().toLowerCase() }
      : {}),
    ...(typeof search.folder === 'string' && search.folder.trim().length > 0 && search.folder.trim().length <= 64
      ? { folder: search.folder.trim() }
      : {}),
    ...(typeof search.thread === 'string' && UUID.test(search.thread.trim())
      ? { thread: search.thread.trim().toLowerCase() }
      : {}),
    ...(search.filter === 'unread' ||
    search.filter === 'flagged' ||
    search.filter === 'important' ||
    search.filter === 'attachments'
      ? { filter: search.filter }
      : {}),
    ...(search.view === 'attachments' ? { view: 'attachments' as const } : {}),
  }),
  loaderDeps: ({ search }) => ({
    ...(search.mailbox ? { mailbox: search.mailbox } : {}),
    ...(search.folder ? { folder: search.folder } : {}),
    ...(search.thread ? { thread: search.thread } : {}),
    ...(search.filter ? { filter: search.filter } : {}),
    ...(search.view ? { view: search.view } : {}),
  }),
  loader: ({ params, deps }) => {
    if (!safeModuleInstalled('mail')) return;
    if (getCurrentOrg() !== params.slug) return;
    const mailboxListOptions = orpc.mail.mailboxList.queryOptions({ input: defaultMailMailboxListInput() });
    prefetchActiveOrg(params.slug, mailboxListOptions);
    prefetchActiveOrg(params.slug, orpc.mail.providerStatus.queryOptions({ input: defaultMailProviderStatusInput() }));
    // When mailboxList (and folderList) are already cached in this org, warm folders and first thread page in parallel (#14489).
    // Strictly read-only metadata/list queries: never mint preview tickets, fetch remote images, or download attachments.
    const requestedMailboxId = normalizeMailUuid(deps.mailbox);
    const cachedMailboxes = queryClient.getQueryData<ReadonlyArray<{ id: string }>>(mailboxListOptions.queryKey);
    const activeMailbox =
      Array.isArray(cachedMailboxes) && cachedMailboxes.length > 0
        ? resolveActiveMailMailbox(cachedMailboxes, requestedMailboxId ?? undefined)
        : null;
    if (activeMailbox) {
      const folderListOptions = orpc.mail.folderList.queryOptions({
        input: defaultMailFolderListInput(activeMailbox.id),
      });
      prefetchActiveOrg(params.slug, folderListOptions);
      if (deps.view !== 'attachments') {
        const cachedFolders = queryClient.getQueryData<ReadonlyArray<{ id: string; kind: string }>>(
          folderListOptions.queryKey,
        );
        if (Array.isArray(cachedFolders) && cachedFolders.length > 0) {
          const activeFolder = resolveActiveMailFolder(cachedFolders, deps.folder);
          prefetchActiveOrg(
            params.slug,
            orpc.mail.threadList.queryOptions({
              input: defaultMailThreadListInput({
                mailboxId: activeMailbox.id,
                folderId: activeFolder?.id ?? null,
                filter: deps.filter,
              }),
            }),
          );
        }
      }
    }
    // Route ?thread= detail prefetch through bounded prefetchMailThread (2G/save-data, visibility, and LRU caps; #14507).
    // Defer until open when mailbox or user scope is unresolved.
    if (deps.thread && deps.view !== 'attachments') {
      const threadId = normalizeMailUuid(deps.thread);
      const activeMailboxId = normalizeMailUuid(activeMailbox?.id);
      const resolvedMailboxId =
        activeMailboxId && (!deps.mailbox || (requestedMailboxId !== null && activeMailboxId === requestedMailboxId))
          ? activeMailboxId
          : null;
      const me = queryClient.getQueryData<{ userId?: string }>(orpc.me.get.queryKey());
      const userId = typeof me?.userId === 'string' && me.userId.trim() ? me.userId.trim() : null;
      if (threadId && resolvedMailboxId && userId) {
        const originEpoch = getCacheEpoch(queryClient);
        void prefetchMailThread(
          {
            queryClient,
            orgSlug: params.slug,
            userId,
            mailboxId: resolvedMailboxId,
            getCurrentOrg: () => getCurrentOrg(),
            getQueryOptions: (id) =>
              orpc.mail.threadGet.queryOptions({ input: defaultMailThreadGetInput(id) }),
            isCancelled: () =>
              getCurrentOrg() !== params.slug ||
              getCacheEpoch(queryClient) !== originEpoch ||
              !safeModuleInstalled('mail'),
            getEpoch: () => getCacheEpoch(queryClient),
          },
          {
            threadId,
            mailboxId: resolvedMailboxId,
            unreadCount: undefined,
            isFlagged: undefined,
            isImportant: undefined,
            messageCount: undefined,
            lastMessageAt: undefined,
            updatedAt: undefined,
          },
        );
      }
    }
  },
  component: MailPage,
});
// Ludy Messenger Phase 2B (#9639, Refs #9274): channels, DMs, object-linked threads, inline Approval Cards, and @Vy.
const messengerRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'messenger',
  validateSearch: (
    search: Record<string, unknown>,
  ): { channel?: string; thread?: string; message?: string; objectType?: MessengerObjectType; objectId?: string } => ({
    ...(typeof search.channel === 'string' && UUID.test(search.channel.trim()) ? { channel: search.channel.trim().toLowerCase() } : {}),
    ...(typeof search.thread === 'string' && UUID.test(search.thread.trim()) ? { thread: search.thread.trim().toLowerCase() } : {}),
    ...(typeof search.message === 'string' && UUID.test(search.message.trim()) ? { message: search.message.trim().toLowerCase() } : {}),
    ...(typeof search.objectType === 'string' && (MESSENGER_OBJECT_TYPES as readonly string[]).includes(search.objectType)
      ? { objectType: search.objectType as MessengerObjectType }
      : {}),
    ...(typeof search.objectId === 'string' && UUID.test(search.objectId.trim()) ? { objectId: search.objectId.trim().toLowerCase() } : {}),
  }),
  loader: ({ params }) => {
    if (!safeModuleInstalled('messenger')) return;
    prefetchActiveOrg(params.slug, orpc.messenger.channelList.queryOptions({ input: { limit: 100 } }));
  },
  component: MessengerPage,
});
const analyticsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'analytics', component: AnalyticsPage });
const adsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ads', validateSearch: parseAdsSearch, component: withOAuthResult(AdsPage, 'ads') });
// The campaign builder of the ads module (W1c, #2295): ?draft= is the draft open in the builder. An item of the Marketing group, after the figures.
const adsCampaignsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ads/campaigns', validateSearch: parseCampaignsSearch, component: AdsCampaignsPage });
// The reports of the Engage app (#2435), the last item of its menu: ?area= is the tab shown (the conversations, the sales, the posts or the ads).
const reportsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'reports', validateSearch: parseReportsSearch, component: ReportsPage });
const taskDetailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'tasks/$id', component: TaskDetailPage });
const projectsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'projects',
  loader: ({ params }) => {
    if (!safeModuleInstalled('projects')) return;
    prefetchActiveOrg(params.slug, orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold', 'done'] } }));
    prefetchActiveOrg(params.slug, orpc.projects.settings.get.queryOptions({ input: {} }));
  },
  component: ProjectsPage,
});
const projectDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'projects/$id',
  loader: ({ params }) => {
    if (!safeModuleInstalled('projects')) return;
    if (!UUID.test(params.id)) return;
    const id = params.id.toLowerCase();
    prefetchActiveOrg(params.slug, orpc.projects.get.queryOptions({ input: { id } }));
    prefetchActiveOrg(params.slug, orpc.projects.board.queryOptions({ input: { projectId: id } }));
  },
  component: ProjectDetailPage,
});
// eSign Slice 1c (#3325): envelopes, field placer + Vy overlays, and offline SHA-256 verifier.
const signEnvelopesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sign/envelopes',
  loader: ({ params }) => {
    prefetchActiveOrg(params.slug, {
      queryKey: ['sign', 'envelopes', params.slug, 'all'] as const,
      queryFn: () => import('./routes/sign-envelopes.tsx').then((m) => m.fetchEnvelopesForTab('all')),
    });
  },
  component: SignEnvelopesPage,
});
const signEnvelopeDetailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'sign/envelopes/$id', component: SignEnvelopeDetailPage });
const signTemplatesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sign/templates',
  validateSearch: parseSignTemplatesSearch,
  component: SignTemplatesPage,
});
const signBulkRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sign/bulk',
  validateSearch: parseSignBulkSearch,
  component: SignBulkPage,
});
const signBulkDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sign/bulk/$batchId',
  component: SignBulkBatchDetailPage,
});
const signVerifyRoute = createRoute({ getParentRoute: () => orgRoute, path: 'sign/verify', component: SignVerifyPage });
const signSettingsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'sign/settings', component: SignSettingsPage });

// The CRM screens joined the Engage app (#2435) and kept their addresses. The `crm/...` addresses that docs/plan/crm.md wrote for them (the
// rail's CRM app once opened on its bookings) open the screen itself, with the search it had.
function crmAlias(path: string, to: '/$slug/bookings' | '/$slug/contacts' | '/$slug/contacts/import' | '/$slug/deals' | '/$slug/quotes') {
  return createRoute({
    getParentRoute: () => orgRoute,
    path,
    beforeLoad: ({ params }) => {
      throw redirect({ to, params: { slug: (params as { slug: string }).slug }, search: true });
    },
  });
}
const crmRoute = crmAlias('crm', '/$slug/bookings');
const crmBookingsRoute = crmAlias('crm/bookings', '/$slug/bookings');
const crmDealsRoute = crmAlias('crm/deals', '/$slug/deals');
const crmContactsRoute = crmAlias('crm/contacts', '/$slug/contacts');
const crmContactImportRoute = crmAlias('crm/contacts/import', '/$slug/contacts/import');
const crmQuotesRoute = crmAlias('crm/quotes', '/$slug/quotes');

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  reviewRoute,
  bookingRoute,
  reportRoute,
  quoteDocumentRoute,
  orderDocumentRoute,
  customerPortalRoute,
  giftCardPublicRoute,
  feedbackPublicRoute,
  publicHelpCenterRoute,
  publicHelpArticleRoute,
  minutesPageRoute,
  publicDocUploadRoute,
  publicBalanceConfirmRoute,
  signCeremonyRoute,
  signDirectRoute,
  signPublicHubRoute,
  signPublicVerifyRoute,
  publicRoadmapRoute,
  publicPortalHashRoute,
  publicPortalRoute,
  publicIntakeHashRoute,
  publicIntakeRoute,
  publicWorkOrderHashRoute,
  publicNoteHashRoute,
  publicNoteRoute,
  publicWikiHashRoute,
  publicWikiRoute,
  publicCareersRoute,
  publicInterviewBookingRoute,
  publicPreboardingRoute,
  hrKioskRoute,
  shareRoute,
  socialPlanPrintRoute,
  meetingMinutesRoute,
  inviteRoute,
  connectRoute,
  connectDoneRoute,
  extensionConnectRoute,
  oauthConsentRoute,
  mfaRoute,
  resetPasswordRoute,
  onboardingRoute,
  clientsRoute,
  oauthCallbackRoute,
  calendarOAuthCallbackRoute,
  repMailboxOAuthCallbackRoute,
  mailOAuthCallbackRoute,
  bankFeedOAuthCallbackRoute,
  meetingPlatformOAuthCallbackRoute,
  marketplaceOAuthCallbackRoute,
  legacyOrgIndexRoute,
  legacyOrgSplatRoute,
  orgRoute.addChildren([orgIndexRoute, vyWorkspaceRoute, overviewRoute, accountingOverviewRoute, monthEndHubRoute, financeReportsRoute, riskControlRoute, form01TndnRoute, fctRoute, taxCalendarRoute, accountingAdvancesRoute, voucherRecoveryRoute, financeCostingRoute, inboxRoute, inboxDetailRoute, intakeRoute, documentsRoute, customersRoute, paymentRemindersRoute, salesInvoicesRoute, recurringSalesInvoicesRoute, stockRoute, householdRoute, marketplaceRoute, vendorsRoute, journalRoute, vouchersRoute, voucherPrintRoute, fixedAssetsRoute, financeBudgetsRoute, vatRoute, portalListRoute, ledgerRoute, bankRoute, bankMatchedRoute, openingBalanceRoute, socialRoute.addChildren([socialIndexRoute, socialNewRoute, socialChannelsRoute, socialImportRoute, socialSnippetsRoute, socialLabelsRoute, socialIdeasRoute, socialFeedsRoute, socialListeningRoute, socialBioRoute, socialLandingPagesRoute, socialQrStudioRoute, socialCampaignsRoute, socialNotificationsRoute, socialInboxRoute, socialCommentsRoute, socialPostRoute]), notificationsRoute, appsRoute, agentsRoute, agentProfileRoute, aiFlowsRoute, aiUsageRoute, aiConnectionsRoute, tasksRoute, taskDetailRoute, calendarRoute, projectsRoute, projectDetailRoute, signEnvelopesRoute, signEnvelopeDetailRoute, signTemplatesRoute, signBulkRoute, signBulkDetailRoute, signVerifyRoute, signSettingsRoute, bookingsRoute, dealsRoute, dealDetailRoute, quotesRoute, salesOrdersRoute, orderReturnsRoute, giftCardsRoute, affiliatesRoute, feedbackRoute, helpCenterRoute, contactsRoute, contactImportRoute, contactDetailRoute, companiesRoute, companyImportRoute, companyDetailRoute, crmRoute, crmBookingsRoute, crmDealsRoute, crmContactsRoute, crmContactImportRoute, crmQuotesRoute, notesRoute, myWorkRoute, hrEmployeesRoute, hrAttendanceRoute, hrRecruitingRoute, hrPayrollRoute, hrDeclarationsRoute, hrBankTemplatesRoute, hrMyRoute, meetingsRoute, meetingRecordRoute, meetingSampleRoute, meetingReelRoute, meetingKnowledgeRoute, meetingInsightsRoute, meetingDetailRoute, messengerRoute, mailRoute, adsRoute, adsCampaignsRoute, emailRoute, analyticsRoute, reportsRoute, settingsRoute, settingsGeneralRoute, settingsMembersRoute, settingsAppsRoute, settingsBookingsRoute, settingsSalesRoute, settingsQuotesRoute, settingsAccountingRoute, settingsConnectionsRoute, settingsIntegrationsRoute, settingsNotificationsRoute, settingsSecurityRoute, settingsAboutRoute, settingsDataRoute, auditRoute, personalDataRoute, guideRoute]),
]);

export const router = createRouter({
  routeTree,
  rewrite: createPublicSubdomainRewrite(),
  defaultPendingComponent: RoutePendingSkeleton,
  defaultPendingMs: 80,
  defaultPendingMinMs: 0,
  defaultPreload: 'intent',
  defaultPreloadDelay: ROUTE_PREFETCH_DELAY_MS,
  // Let TanStack Query own cache freshness cleanly without double-caching stale loader results (#13280).
  defaultPreloadStaleTime: 0,
  defaultViewTransition: buildDefaultViewTransitionOption(),
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
