import './zod-jitless.ts';
import { CAREERS_PAGE_PREFIX, HR_INTERVIEW_BOOKING_PAGE_PATH, HR_PREBOARDING_PAGE_PATH, MINUTES_PAGE_PATH, NOTE_SHARE_PAGE_PREFIX, PROJECT_INTAKE_PAGE_PREFIX, PROJECT_PORTAL_PAGE_PREFIX, ROADMAP_PAGE_PREFIX } from '@ludy/kernel-contract';
import { Outlet, createRootRoute, createRoute, createRouter, lazyRouteComponent, notFound, redirect, useSearch, type ErrorComponentProps } from '@tanstack/react-router';
import type { FetchQueryOptions, QueryKey } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ScreenTitle } from './components/ui.tsx';
import { errorMessage, getCurrentOrg, isUnauthenticated, orpc, queryClient, setCurrentOrg } from './lib/api.ts';
import { accessToken, auth, getConfig, needsSecondFactor, needsSecondFactorNow, passwordResetBlocked, peekCallbackNotice, setCallbackNotice } from './lib/auth.ts';
import { clearOauthLoginAttempt, clearOauthMfaAttempt, clearOauthSignedOut, maybeRedirectOauthLoginBeforeLoad } from './lib/oauth-login.ts';
import { landingFor } from './lib/clients.ts';
import { parseHouseholdSearch, type HouseholdSearch } from './lib/household-search.ts';
import { effectiveModules, outsideInstalled, screenInstalled } from './lib/modules.ts';
import { installedModules, setOrgModules } from './lib/org-modules.ts';
import { pendingInvite, rememberInvite, takeTokenFromHash } from './lib/invite.ts';
import {
  CONNECT_PATH,
  forgetDesktopSignInOff,
  isDesktopSignInOffRequest,
  parseConnectRequest,
  pendingConnect,
  pendingDesktopSignInOff,
  rememberConnect,
  rememberDesktopSignInOff,
} from './lib/extension-connect.ts';
import { signOut } from './lib/session-actions.ts';
import { AdsPage } from './routes/ads.tsx';
import { EmailPage } from './routes/email.tsx';
import { AdsCampaignsPage } from './routes/ads-campaigns.tsx';
import { AgentsPage } from './routes/agents.tsx';
import { AiConnectionsPage } from './routes/ai-connections.tsx';
import { AiUsagePage } from './routes/ai-usage.tsx';
import { AuditPage } from './routes/audit.tsx';
import { PersonalDataPage } from './routes/personal-data.tsx';
import { AuthPage } from './routes/auth.tsx';
import { ClientsPage } from './routes/clients.tsx';
import { DocumentsPage } from './routes/documents.tsx';
import { IntakePage } from './routes/intake.tsx';
import { GuidePage } from './routes/guide.tsx';
import { InboxDetailPage } from './routes/inbox-detail.tsx';
import { InboxPage } from './routes/inbox.tsx';
import { OverviewPage } from './routes/overview.tsx';
import { ReportsPage } from './routes/reports.tsx';
import { InvitePage } from './routes/invite.tsx';
import { ExtensionConnectPage } from './routes/extension-connect.tsx';
import { OauthConsentPage } from './routes/oauth-consent.tsx';
import { pendingInteraction, rememberInteraction, wellFormedUid } from './lib/oauth-consent.ts';
import { JournalPage } from './routes/journal.tsx';
import { NotificationsPage } from './routes/notifications.tsx';
import { LedgerPage } from './routes/ledger.tsx';
import { BankPage } from './routes/bank.tsx';
import { BankMatchedPage } from './routes/bank-matched.tsx';
import { MfaPage } from './routes/mfa.tsx';
import { OnboardingPage } from './routes/onboarding.tsx';
import { OpeningBalancePage } from './routes/opening-balance.tsx';
import { OrgLayout } from './routes/org-layout.tsx';
import { ResetPasswordPage } from './routes/reset-password.tsx';
import { SettingsAccountingPage, SettingsAppsPage, SettingsConnectionsPage, SettingsDataPage, SettingsMembersPage, SettingsOrgPage, SettingsSalesPage, SettingsSecurityPage } from './routes/settings/pages.tsx';
import { legacySettingsTab, MOVED_SETTINGS_PAGES, SETTINGS_CARD, SETTINGS_TAB_TO } from './routes/settings/tabs.ts';
import { SocialPage } from './routes/social.tsx';
import { SocialImportPage } from './routes/social-import.tsx';
import { SocialSnippetsPage } from './routes/social-snippets.tsx';
import { SocialNotificationsPage } from './routes/social-notifications.tsx';
import { SocialInboxPage } from './routes/social-inbox.tsx';
import { parseConversationInboxSearch } from './lib/conversation-inbox.ts';
import { SocialLabelsPage } from './routes/social-labels.tsx';
import { SocialIdeasPage } from './routes/social-ideas.tsx';
import { SocialBioPage } from './routes/social-bio.tsx';
import { SocialFeedsPage } from './routes/social-feeds.tsx';
import { OCCASION_IDS } from './lib/social-occasions.ts';
import { SocialReviewPage } from './routes/social-review.tsx';
import { QuoteDocumentPage } from './routes/quote-document.tsx';
import { MinutesPublicPage } from './routes/minutes-page.tsx';
import { SocialReportPage } from './routes/social-report.tsx';
import { BookingPage } from './routes/booking-page.tsx';
import { SocialPlanPrintPage } from './routes/social-plan-print.tsx';
import { parsePlanSearch } from './lib/social-plan-export.ts';
import { parseSocialSearch } from './lib/social.ts';
import { parseJournalSearch, parseTextSearch } from './lib/search.ts';
import { OPEN_TASK_STATUSES, parseTasksSearch } from './lib/agents.ts';
import { chooseEntity, keptEntity, type VisibleEntity } from './lib/legal-entity-choice.ts';
import { ROUTE_PREFETCH_DELAY_MS, ROUTE_PREFETCH_MIN_STALE_TIME_MS, prefetchOrgQuery } from './lib/route-prefetch.ts';
import { parseNotesSearch } from './lib/notes.ts';
import { parseAdsSearch } from './lib/ads.ts';
import { parseSalesInvoiceHandoffSearch } from './lib/project-acceptance-pdf.ts';
import { parseCampaignsSearch } from './lib/ads-campaigns.ts';
import { parseReportsSearch } from './lib/reports.ts';
import { parseLedgerSearch } from './lib/ledger.ts';
import { parseInboxSearch } from './lib/review.ts';
import { parseAuditSearch } from './lib/audit.ts';
import { parsePeriodSearch } from './lib/vat.ts';
import { parsePortalSearch } from './lib/portal-list.ts';
import { parseNotificationsSearch } from './lib/notifications.ts';
import { parseVouchersSearch } from './lib/vouchers.ts';
import { SocialChannelsPage } from './routes/social-channels.tsx';
import { OAuthCallbackPage } from './routes/social-oauth.tsx';
import { CalendarOAuthCallbackPage } from './routes/calendar-oauth.tsx';
import { MarketplaceOAuthCallbackPage } from './routes/marketplace-oauth.tsx';
import { SocialComposePage, SocialPostPage } from './routes/social-post.tsx';
import { SocialSharePage } from './routes/social-share.tsx';
import { SHARE_PATH, forgetShare, pendingShare, readShareFragment, readShareOrg, rememberShare } from './lib/social-share.ts';
import { TaskDetailPage, TasksPage } from './routes/tasks.tsx';
import { ProjectDetailPage, ProjectsPage } from './routes/projects.tsx';
import { BookingsPage } from './routes/bookings.tsx';
import { ContactImportPage } from './routes/contact-import.tsx';
import { CompaniesPage, ContactsPage } from './routes/contacts.tsx';
import { DealsPage } from './routes/deals.tsx';
import { NotesPage } from './routes/notes.tsx';
import { MyWorkPage } from './routes/my-work.tsx';
import { VatPage } from './routes/vat.tsx';
import { PortalListPage } from './routes/portal-list.tsx';
import { VendorsPage } from './routes/vendors.tsx';
import { CustomersPage } from './routes/customers.tsx';
import { PaymentRemindersPage } from './routes/payment-reminders.tsx';
import { AccountingOverviewPage } from './routes/accounting-overview.tsx';
import { MonthEndHubPage } from './routes/month-end-hub.tsx';
import { FinanceReportsPage } from './routes/finance-reports.tsx';
import { RiskControlPage } from './routes/risk-control.tsx';
import { Form01TndnPage } from './routes/form-01-tndn.tsx';
import { VoucherRecoveryPage } from './routes/voucher-recovery.tsx';
import { FinanceCostingPage } from './routes/finance-costing.tsx';
import { SalesInvoicesPage } from './routes/sales-invoices.tsx';
import { HrBankTemplatesPage } from './routes/hr-bank-templates.tsx';
import { HrEmployeesPage } from './routes/hr-employees.tsx';
import { HrSelfServicePage } from './routes/hr-my.tsx';
import { HrRecruitingPage } from './routes/hr-recruiting.tsx';
import { HrAttendancePage } from './routes/hr-attendance.tsx';
import { HrDeclarationsPage } from './routes/hr-declarations.tsx';
import { HrPayrollPage } from './routes/hr-payroll.tsx';
import { HouseholdPage } from './routes/household.tsx';
import { MarketplaceBalancePage } from './routes/marketplace-balance.tsx';
import { StockPage } from './routes/stock.tsx';
import { VouchersPage } from './routes/vouchers.tsx';
import { VoucherPrintPage } from './routes/voucher-print.tsx';
import { PublishHoldBanner } from './components/social-publish-hold.tsx';
import { RecordingChip } from './components/recording-chip.tsx';
import { RecordingHost } from './components/recording-host.tsx';
import { Toaster } from './components/toaster.tsx';
import { VersionBanner } from './components/version-banner.tsx';
import { FixedAssetsPage } from './routes/fixed-assets.tsx';
import { FinanceBudgetsPage } from './routes/finance-budgets.tsx';
import { SignCeremonyPage } from './routes/sign-ceremony.tsx';
import { SignBulkBatchDetailPage, SignBulkPage, parseSignBulkSearch } from './routes/sign-bulk.tsx';
import { SignDirectPage } from './routes/sign-direct.tsx';
import { SignEnvelopeDetailPage } from './routes/sign-envelope-detail.tsx';
import { SignEnvelopesPage, fetchEnvelopesForTab } from './routes/sign-envelopes.tsx';
import { SignPublicHubPage } from './routes/sign-public-hub.tsx';
import { SignTemplatesPage } from './routes/sign-templates.tsx';
import { parseSignTemplatesSearch } from './lib/sign-templates-search.ts';
import { SignPublicVerifyPage, SignVerifyPage } from './routes/sign-verify.tsx';
import { SignSettingsPage } from './routes/sign-settings.tsx';
import {
  SIGN_DIRECT_PAGE_PATH,
  SIGN_PAGE_PATH,
  SIGN_PUBLIC_HUB_PAGE_PREFIX,
  SIGN_VERIFY_PAGE_PATH,
} from './lib/sign-hash.ts';
import { enforceSessionGuard, ensureSignedOutListener } from './lib/ceremony-boot.ts';
import { PublicRoadmapPage } from './routes/public-roadmap.tsx';
import { PublicPortalHashPage, PublicPortalPage } from './routes/portal.$token.tsx';
import { PublicIntakeHashPage, PublicIntakePage } from './routes/public-intake.tsx';
import { PublicNoteHashPage, PublicNotePage } from './routes/public-note.tsx';
import { PublicCareersPage } from './routes/careers-public.tsx';
import { InterviewBookingPublicPage } from './routes/interview-booking-public.tsx';
import { PreboardingPublicPage } from './routes/preboarding-public.tsx';

async function requireSession() {
  await enforceSessionGuard({
    onAuthenticated: () => ensureSignedOutListener({ navigateToLogin: () => void router.navigate({ to: '/login' }) }),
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
}

function ErrorPage({ error }: ErrorComponentProps) {
  const t = useTranslations('common');
  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <ScreenTitle name={t('error')} />
        <h1 className="text-lg font-semibold text-foreground">{t('error')}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{error instanceof Error ? errorMessage(error) : t('unknownError')}</p>
        <div className="mt-6 flex justify-center gap-2">
          <Button variant="outline" size="lg" onClick={() => window.location.reload()}>{t('reload')}</Button>
          <Button variant="ghost" size="lg" onClick={() => void signOut().then(() => window.location.assign('/login'))}>
            {t('signOut')}
          </Button>
        </div>
      </div>
    </main>
  );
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

// Outside an org: an unknown address, or a screen outside /o/$slug of a module this deployment leaves out, with nothing
// to sign in to.
function NotFoundPage() {
  return (
    <main className="flex min-h-full items-center justify-center bg-background px-4">
      <NotFoundMessage />
    </main>
  );
}

// Inside an org (a mistyped /o/<slug>/... address): in the org's own frame, after its sign-in check.
function OrgNotFoundPage() {
  return (
    <div className="flex min-h-[50vh] items-center justify-center px-4">
      <NotFoundMessage />
    </div>
  );
}

// A screen outside /o/$slug of a module this deployment leaves out (LUDY_MODULES) is not found (ADR-0031 §3, #1660):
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
      <VersionBanner />
      <Outlet />
      {/* The recording bar and the recorder's host (#3197): a recording can run on any screen, so they live above the org layout. */}
      <RecordingChip />
      <RecordingHost />
      <Toaster />
    </>
  ),
  errorComponent: ErrorPage,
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
    // Active synced org (ADR-0068 Step 3, #8039) lands on its overview; otherwise several orgs land on clients, one on overview, none on onboarding.
    const landing = landingFor(me.orgs, me.activeOrgId);
    if (landing.to === 'clients') throw redirect({ to: '/clients' });
    if (landing.to === 'overview') throw redirect({ to: '/o/$slug/overview', params: { slug: landing.slug } });
    throw redirect({ to: '/onboarding' });
  },
});

// Every org of the user with what waits in it and its next VAT deadline (issue #318); the landing page with several
// orgs, and linked from the sidebar then.
const clientsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/clients', beforeLoad: requireAuth, component: ClientsPage });

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  beforeLoad: async () => {
    const cfg = getConfig();
    const oauth = cfg.signIn === 'oauth' ? (cfg.oauthSignIn ?? null) : null;
    if (!oauth) return;
    await maybeRedirectOauthLoginBeforeLoad({
      oauth,
      hasCallback: peekCallbackNotice() !== null,
      hasSession: async () => Boolean(await accessToken()),
      origin: window.location.origin,
      returnPath: '/',
      assign: (url) => window.location.assign(url),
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

// The shared minutes page of the meetings module (#4822): /-/minutes#<token>, no account. The API answers 404 without meetings, or when the link is not live.
const minutesPageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: MINUTES_PAGE_PATH,
  beforeLoad: ({ matches }) => requireInstalledOutside(matches),
  component: MinutesPublicPage,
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

// The Ludy extension's sign-in window (#2582, ADR-0047 point 10): /-/extension/connect?code_challenge=&redirect_uri=&state=.
// The request is moved from the address bar to this tab's storage before the sign-in check, so it survives the detour
// through /login and /mfa; a request that is not the extension's (its redirect address is not a chromiumapp.org one) is
// dropped and the page says so.
const extensionConnectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: CONNECT_PATH,
  beforeLoad: async () => {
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
    await requireAuth();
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
    await requireAuth();
  },
  component: OAuthCallbackPage,
});

// Where a calendar provider's OAuth dialog sends the browser back (#2123); the attempt remembers its org the same way.
const calendarOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/calendar/oauth/$provider/callback',
  beforeLoad: async ({ matches }) => {
    requireInstalledOutside(matches);
    await requireAuth();
  },
  component: CalendarOAuthCallbackPage,
});

// Where a meeting platform's OAuth dialog sends the browser back (Zoom, C3, #3175); the attempt remembers its org the same way.
const meetingPlatformOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/meetings/oauth/$provider/callback',
  beforeLoad: async ({ matches }) => {
    requireInstalledOutside(matches);
    await requireAuth();
  },
  component: lazyRouteComponent(() => import('./routes/meeting-platform-oauth.tsx'), 'MeetingPlatformOAuthCallbackPage'),
});

// Where a marketplace's consent page sends the seller back (Lazada, #4238); the authorization remembers its org the same way.
const marketplaceOAuthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/marketplace/oauth/$provider/callback',
  beforeLoad: async ({ matches }) => {
    requireInstalledOutside(matches);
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
  if (getCurrentOrg() !== slug) {
    // Cached data belongs to one org; cancel in-flight prefetches and clear before switching orgs.
    await queryClient.cancelQueries();
    queryClient.clear();
    setCurrentOrg(slug);
    appsLoadedFor = null;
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

// Resolves the active legal entity from the already-settled bookEntities cache so finance prefetches match
// useChosenEntity() exactly; returns undefined when entities have not loaded yet so we never prefetch the wrong books.
function cachedChosenEntityId(slug: string): string | null | undefined {
  const entities = queryClient.getQueryData<readonly VisibleEntity[]>(orpc.bookEntities.list.queryKey());
  if (!entities) return undefined;
  return chooseEntity(entities, keptEntity(slug));
}

// The org's own apps (kernel.org.apps, ADR-0053 slice d): read before a screen opens, once for each org entered, so a menu or a screen never flashes for an app the org switched off.
// Later navigations in the same org use the answer the store has and refresh it in the background (the stream's org_apps hint keeps it fresh too), so no screen change waits for the
// network. If the read fails the deployment's list stands: the API gates every call itself, so a failed read costs a menu item that answers "not available", never a way in.
let appsLoadedFor: string | null = null;
async function readOrgApps(slug: string) {
  try {
    const answer = await queryClient.fetchQuery({ ...orpc.org.apps.queryOptions(), staleTime: 30_000, retry: false });
    if (getCurrentOrg() !== slug) return;
    setOrgModules(effectiveModules(getConfig().modules, answer.apps));
    appsLoadedFor = slug;
  } catch {
    // The first read of an org that fails leaves the deployment's list; one that fails later keeps the last answer.
    if (appsLoadedFor !== slug) setOrgModules(null);
  }
}
async function loadOrgApps(slug: string) {
  if (appsLoadedFor === slug) void readOrgApps(slug);
  else await readOrgApps(slug);
}

// A screen of a module this deployment leaves out (LUDY_MODULES) sends you to the overview (ADR-0031 §3, #3225). The module of
// every screen comes from the manifests (#1652), so a new module's screens are guarded without a line here. The screen
// is the matched route's own path ('/o/$slug/journal' for /o/acme/JOURNAL), not the address as typed.
function requireInstalledScreen(slug: string, matches: readonly { fullPath: unknown }[]) {
  const screen = matches.at(-1)?.fullPath;
  if (typeof screen === 'string' && !screenInstalled(installedModules(), screen)) throw redirect({ to: '/o/$slug/overview', params: { slug } });
}

export const orgRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/o/$slug',
  beforeLoad: async ({ params, matches, preload }) => {
    // Never mutate the active org or clear its cache while hovering a link to another org.
    if (preload && getCurrentOrg() !== params.slug) return;
    await enterOrg(params.slug);
    await loadOrgApps(params.slug);
    requireInstalledScreen(params.slug, matches);
  },
  component: OrgLayout,
  notFoundComponent: OrgNotFoundPage,
});

const orgIndexRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/o/$slug/overview', params: { slug: params.slug } });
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
export const inboxDetailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'inbox/$id', component: InboxDetailPage });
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
// Unified Month-End Close Hub (Wave 64c, Refs #7891).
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
// MISA-style Risk Control Hub (Wave 70a, Refs #8125).
const riskControlRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/risk-control',
  component: RiskControlPage,
});
// Circular 78/96 Form 01/TNDN: purchases without invoice (Wave 70d, Refs #8128).
const form01TndnRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'accounting/form-01-tndn',
  component: Form01TndnPage,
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
const stockRoute = createRoute({ getParentRoute: () => orgRoute, path: 'stock', component: StockPage });
// The Household screen opens on the household a notice is about (?legalEntityId=).
function HouseholdScreen() {
  const search: HouseholdSearch = useSearch({ strict: false });
  return <HouseholdPage initialEntityId={search.legalEntityId} />;
}
const householdRoute = createRoute({ getParentRoute: () => orgRoute, path: 'household', validateSearch: parseHouseholdSearch, component: HouseholdScreen });
const marketplaceRoute = createRoute({ getParentRoute: () => orgRoute, path: 'marketplace', component: MarketplaceBalancePage });
// The HR app's staff list (#2530), with the hr module: owners and admins only.
// Sensitive HR reads log access in Runtime.query(), so they are intentionally not prefetched on hover (#7905).
const hrEmployeesRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/employees', component: HrEmployeesPage });
const hrAttendanceRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/attendance', remountDeps: ({ params }) => params, component: HrAttendancePage });
// Lightweight recruiting (#3425): job openings, candidate pipeline, calendar interviews, 1-click hire and Ly brief.
const hrRecruitingRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/recruiting', component: HrRecruitingPage });
// The HR app's pay run (#2531): the months, the sheet, the approval and the payslips.
const hrPayrollRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/payroll', component: HrPayrollPage });
// The HR app's declaration lists (#2533): the D02-LT, the quarterly and annual PIT data and the certificate data, to print, save as a PDF or download as xlsx.
const hrDeclarationsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/declarations', component: HrDeclarationsPage });
const hrBankTemplatesRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/bank-templates', component: HrBankTemplatesPage });
// Sensitive HR self-service profile reads log access in Runtime.query(), so intentionally not prefetched on hover (#7905).
const hrMyRoute = createRoute({ getParentRoute: () => orgRoute, path: 'hr/my', remountDeps: ({ params }) => params, component: HrSelfServicePage });
const journalRoute = createRoute({ getParentRoute: () => orgRoute, path: 'journal', validateSearch: parseJournalSearch, component: JournalPage });
// Cash and bank vouchers (issue #327); ?type=&from=&to= keep the list's filters (#1513).
const vouchersRoute = createRoute({ getParentRoute: () => orgRoute, path: 'vouchers', validateSearch: parseVouchersSearch, component: VouchersPage });
// The print view of one posted cash voucher (#6814): a sibling of the list, so it is not drawn inside it; the shell around it hides itself when printing.
const voucherPrintRoute = createRoute({ getParentRoute: () => orgRoute, path: 'vouchers/$id/print', component: VoucherPrintPage });
// The register of fixed assets and prepaid costs (issue #919).
const fixedAssetsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'fixed-assets', component: FixedAssetsPage });
const financeBudgetsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'budgets', component: FinanceBudgetsPage });
// VAT working per month or quarter (issue #316); ?period= keeps the one picked (#1513), as on the portal list.
const vatRoute = createRoute({ getParentRoute: () => orgRoute, path: 'vat', validateSearch: parsePeriodSearch, component: VatPage });
// Reconciliation with the tax portal's purchase list (issue #465).
const portalListRoute = createRoute({ getParentRoute: () => orgRoute, path: 'portal-invoices', validateSearch: parsePortalSearch, component: PortalListPage });
// Ledger reports per month, quarter or year (issue #321); ?period=&report=&account= keep what is shown (#1513).
const ledgerRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ledger', validateSearch: parseLedgerSearch, component: LedgerPage });
// Bank statements per bank account (issue #326). ?account=1121&month=2026-09 opens that account and month (the Inbox
// links its open lines here).
const bankRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'bank',
  // The router reads a digits-only value (a hand-typed ?account=1121) as a number, so a whole number counts as its code.
  validateSearch: (search: Record<string, unknown>): { account?: string; month?: string } => {
    const account = typeof search.account === 'number' && Number.isSafeInteger(search.account) ? String(search.account) : search.account;
    return {
      ...(typeof account === 'string' && /^[0-9A-Za-z._-]{3,50}$/.test(account) ? { account } : {}),
      ...(typeof search.month === 'string' && /^\d{4}-\d{2}$/.test(search.month) ? { month: search.month } : {}),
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
      <PublishHoldBanner />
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
  validateSearch: (search: Record<string, unknown>): { at?: string; idea?: string; occasion?: string; on?: string; channel?: string; photo?: string; mail?: string } => ({
    ...(typeof search.at === 'string' && !Number.isNaN(Date.parse(search.at)) ? { at: new Date(search.at).toISOString() } : {}),
    // ?occasion=<id>&on=<YYYY-MM-DD>: a post for an occasion of the calendar (#702).
    ...(typeof search.occasion === 'string' && OCCASION_IDS.has(search.occasion) && typeof search.on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(search.on) ? { occasion: search.occasion, on: search.on } : {}),
    ...(typeof search.idea === 'string' && UUID.test(search.idea) ? { idea: search.idea.toLowerCase() } : {}),
    ...(typeof search.channel === 'string' && UUID.test(search.channel) ? { channel: search.channel.toLowerCase() } : {}),
    ...(typeof search.photo === 'string' && UUID.test(search.photo) ? { photo: search.photo.toLowerCase() } : {}),
    // ?mail=<inbound message id>: an AI draft from a forwarded mail of the Inbox (#779).
    ...(typeof search.mail === 'string' && UUID.test(search.mail) ? { mail: search.mail.toLowerCase() } : {}),
  }),
  component: SocialComposePage,
});
const socialChannelsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'channels', component: SocialChannelsPage });
const socialImportRoute = createRoute({ getParentRoute: () => socialRoute, path: 'import', component: SocialImportPage });
const socialSnippetsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'snippets', component: SocialSnippetsPage });
const socialNotificationsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'notifications', component: SocialNotificationsPage });
// The Inbox of the Social app (CV3, #2306): comments and private messages in three panes; ?status=&kind=&channel=&assignee=&q= keep the tab and the filters,
// ?c= the open thread (where Home's and a notification's links go).
const socialInboxRoute = createRoute({ getParentRoute: () => socialRoute, path: 'inbox', validateSearch: parseConversationInboxSearch, component: SocialInboxPage });
// The comment inbox of CV1 (#2303) moved into the Inbox group: its old address opens the Inbox on the comment threads.
const socialCommentsRoute = createRoute({
  getParentRoute: () => socialRoute,
  path: 'comments',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/o/$slug/social/inbox', params: { slug: (params as { slug: string }).slug }, search: { kind: 'comment_thread' } });
  },
});
const socialLabelsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'labels', component: SocialLabelsPage });
const socialIdeasRoute = createRoute({ getParentRoute: () => socialRoute, path: 'ideas', component: SocialIdeasPage });
const socialBioRoute = createRoute({ getParentRoute: () => socialRoute, path: 'bio', component: SocialBioPage });
const socialFeedsRoute = createRoute({ getParentRoute: () => socialRoute, path: 'feeds', component: SocialFeedsPage });
const socialPostRoute = createRoute({ getParentRoute: () => socialRoute, path: '$id', component: SocialPostPage });
// The content plan to print (#978), outside the org's frame so only the plan reaches the paper.
const socialPlanPrintRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/o/$slug/print/social-plan',
  beforeLoad: async ({ params, matches }) => {
    await enterOrg(params.slug);
    await readOrgApps(params.slug); // these routes do not mount the shell, so nothing else would send a switched-off screen away
    requireInstalledScreen(params.slug, matches);
  },
  validateSearch: parsePlanSearch,
  component: SocialPlanPrintPage,
});
// Settings is eight tabs, each its own screen (#3589, merged from eleven in lean nav F9, #4799); the first keeps the address `settings`. ?invite=<email> fills the invite form: onboarding sends a firm here to invite the new client's
// contact (issue #324), and the form is on the members tab. An old link to a card of the single page (`settings#quote-settings`, `settings#integrations`...) goes to the tab that holds it, with its #fragment.
const parseSettingsSearch = (search: Record<string, unknown>): { invite?: string } => (typeof search.invite === 'string' ? { invite: search.invite.slice(0, 320) } : {});
// `?todayMail=off` on the notifications tab shows the one-click turn-off of the daily brief (#2406).
const parseTodayMailSearch = (search: Record<string, unknown>): { todayMail?: 'off' } => (search.todayMail === 'off' ? { todayMail: 'off' } : {});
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
const settingsMembersRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/members', validateSearch: parseSettingsSearch, component: SettingsMembersPage });
const settingsAppsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/apps', component: SettingsAppsPage });
const settingsSalesRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/sales', component: SettingsSalesPage });
const settingsAccountingRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/accounting', component: SettingsAccountingPage });
const settingsConnectionsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/connections', component: SettingsConnectionsPage });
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
  beforeLoad: ({ params, search, location }) => {
    throw movedSettingsRedirect('settings/notifications', params, search, location.hash);
  },
});
const settingsSecurityRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/security', validateSearch: parseTodayMailSearch, component: SettingsSecurityPage });
const settingsDataRoute = createRoute({ getParentRoute: () => orgRoute, path: 'settings/data', component: SettingsDataPage });
// The audit log (#672): owners and admins only, which the page checks and the server enforces.
// ?targetType=&targetId= (and the other filters) open it filtered: a decided proposal links here (#1445).
const auditRoute = createRoute({ getParentRoute: () => orgRoute, path: 'audit', validateSearch: parseAuditSearch, component: AuditPage });
const personalDataRoute = createRoute({ getParentRoute: () => orgRoute, path: 'personal-data', component: PersonalDataPage });
// AI agents and tasks (ADR-0029) belong to the kernel, so every deployment has them.
// In-app notifications of the kernel and finance (#671).
// The daily brief mail's turn-off link opens `notifications?todayMail=off` (the kernel writes it); the preferences are the Settings tab "Thông báo của tôi" now (#3592), so that link goes to its daily-brief card with its search.
const notificationsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'notifications',
  validateSearch: parseNotificationsSearch,
  beforeLoad: ({ params, search }) => {
    if (search.todayMail === 'off') throw redirect({ to: SETTINGS_TAB_TO.security, params: { slug: (params as { slug: string }).slug }, search: { todayMail: 'off' as const }, hash: SETTINGS_CARD.todayMail, replace: true });
  },
  component: NotificationsPage,
});
// kernel.chart.get reads the full org chart and member profiles, so AgentsPage fetches it on open rather than hover (#7905).
const agentsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'agents', component: AgentsPage });
// The AI use and budgets and the AI apps connected over MCP: screens of the Ludy AI app (#3225), moved off the org chart screen and Settings.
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
const parseBookingsSearch = (search: Record<string, unknown>): { period?: 'upcoming' | 'past' } =>
  search.period === 'past' || search.period === 'upcoming' ? { period: search.period } : {};
// The bookings of the public booking page (#1320, #8185), with the crm module.
const bookingsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'bookings', validateSearch: parseBookingsSearch, component: BookingsPage });
const parseContactTargetSearch = (search: Record<string, unknown>): { c?: string } =>
  typeof search.c === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.c)
    ? { c: search.c.toLowerCase() }
    : {};
// The contacts of the CRM (#2228): the org's parties with search, filters and saved views.
const contactsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'contacts', validateSearch: parseContactTargetSearch, component: ContactsPage });
// The companies, apart from the people (#2438): the same list with the kind fixed.
const companiesRoute = createRoute({ getParentRoute: () => orgRoute, path: 'companies', validateSearch: parseContactTargetSearch, component: CompaniesPage });
// Importing contacts from a CSV (#2229).
const contactImportRoute = createRoute({ getParentRoute: () => orgRoute, path: 'contacts/import', component: ContactImportPage });
// The org's deals (#2225), with the crm module.
const dealsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'deals',
  validateSearch: (search: Record<string, unknown>): { deal?: string; quote?: string } => ({
    ...(typeof search.deal === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.deal) ? { deal: search.deal.toLowerCase() } : {}),
    ...(typeof search.quote === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search.quote) ? { quote: search.quote.toLowerCase() } : {}),
  }),
  loader: ({ params }) => {
    // Pipeline stages are bounded and shared by both board and list views on desktop and mobile.
    prefetchActiveOrg(params.slug, orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  },
  component: DealsPage,
});
// Members' notes (#1671), with the notes module: ?list= a list, ?q= a search, ?note= the note open.
const notesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'notes',
  validateSearch: parseNotesSearch,
  loader: ({ params }) => {
    prefetchActiveOrg(params.slug, orpc.notes.notebooks.list.queryOptions({ input: {} }));
  },
  component: NotesPage,
});
// The member's own to-dos (#1673), with the notes module.
const myWorkRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'my-work',
  loader: ({ params }) => {
    prefetchActiveOrg(params.slug, orpc.notes.todos.lists.list.queryOptions({ input: {} }));
  },
  component: MyWorkPage,
});
// AI Meeting Notes (#2576), with the meetings module.
const meetingsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings',
  loader: ({ params }) => {
    prefetchActiveOrg(params.slug, orpc.meetings.list.queryOptions({ input: { limit: 200 } }));
  },
  component: lazyRouteComponent(() => import('./routes/meetings.tsx'), 'MeetingsPage'),
});
// Record a meeting in the app (#2581).
const meetingRecordRoute = createRoute({ getParentRoute: () => orgRoute, path: 'meetings/record',
  component: lazyRouteComponent(() => import('./routes/meeting-record.tsx'), 'MeetingRecordPage'),
  // A booking opens this screen prefilled and linked (L1, #2587): its title, its contact and its calendar event. All optional; the ids are checked by the server on save.
  // The member's own calendar list opens it with the title and the cached event (B1, #3165); the server checks the event is theirs.
  validateSearch: (search: Record<string, unknown>): { title?: string; partyId?: string; calendarEventId?: string; agendaId?: string } => ({
    ...(typeof search.title === 'string' ? { title: search.title.slice(0, 200) } : {}),
    ...(typeof search.partyId === 'string' ? { partyId: search.partyId } : {}),
    ...(typeof search.calendarEventId === 'string' ? { calendarEventId: search.calendarEventId } : {}),
    ...(typeof search.agendaId === 'string' ? { agendaId: search.agendaId } : {}),
  }),
});
const meetingSampleRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/sample',
  component: lazyRouteComponent(() => import('./routes/meeting-sample.tsx'), 'MeetingSamplePage'),
});
const meetingDetailRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'meetings/$id',
  component: lazyRouteComponent(() => import('./routes/meeting-detail.tsx'), 'MeetingDetailPage'),
  // A search hit opens the transcript at its line (L2, #2589): ?seg= the transcript line to scroll to and mark. Only the shape is checked here; the transcript shows the line only to a reader.
  validateSearch: (search: Record<string, unknown>): { seg?: string } => (typeof search.seg === 'string' && /^[0-9a-f-]{36}$/i.test(search.seg) ? { seg: search.seg.toLowerCase() } : {}),
});
// The printable minutes of a meeting, "Xem biên bản" (Meetings A4, #3162), outside the org's frame so only the sheet reaches the paper: only what the recorder published, read by the meeting's readers.
const meetingMinutesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/o/$slug/print/meeting-minutes/$id',
  beforeLoad: async ({ params, matches }) => {
    await enterOrg(params.slug);
    await readOrgApps(params.slug); // these routes do not mount the shell, so nothing else would send a switched-off screen away
    requireInstalledScreen(params.slug, matches);
  },
  component: lazyRouteComponent(() => import('./routes/meeting-minutes.tsx'), 'MeetingMinutesPage'),
});
// The ad accounts' spend and results, read only, with the ads module (ADR-0040, #2217): ?account= the account shown and
// ?range= the period. A group of the Social app on the rail.
const emailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'email', component: EmailPage });
const adsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ads', validateSearch: parseAdsSearch, component: AdsPage });
// The campaign builder of the ads module (W1c, #2295): ?draft= is the draft open in the builder. An item of the Marketing group, after the figures.
const adsCampaignsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'ads/campaigns', validateSearch: parseCampaignsSearch, component: AdsCampaignsPage });
// The reports of the Engage app (#2435), the last item of its menu: ?area= is the tab shown (the conversations, the sales, the posts or the ads).
const reportsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'reports', validateSearch: parseReportsSearch, component: ReportsPage });
const taskDetailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'tasks/$id', component: TaskDetailPage });
const projectsRoute = createRoute({ getParentRoute: () => orgRoute, path: 'projects', component: ProjectsPage });
const projectDetailRoute = createRoute({ getParentRoute: () => orgRoute, path: 'projects/$id', component: ProjectDetailPage });
// eSign Slice 1c (#3325): envelopes, field placer + Vy overlays, and offline SHA-256 verifier.
const signEnvelopesRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: 'sign/envelopes',
  loader: ({ params }) => {
    prefetchActiveOrg(params.slug, {
      queryKey: ['sign', 'envelopes', params.slug, 'all'] as const,
      queryFn: () => fetchEnvelopesForTab('all'),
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
function crmAlias(path: string, to: '/o/$slug/bookings' | '/o/$slug/contacts' | '/o/$slug/contacts/import' | '/o/$slug/deals') {
  return createRoute({
    getParentRoute: () => orgRoute,
    path,
    beforeLoad: ({ params }) => {
      throw redirect({ to, params: { slug: (params as { slug: string }).slug }, search: true });
    },
  });
}
const crmRoute = crmAlias('crm', '/o/$slug/bookings');
const crmBookingsRoute = crmAlias('crm/bookings', '/o/$slug/bookings');
const crmDealsRoute = crmAlias('crm/deals', '/o/$slug/deals');
const crmContactsRoute = crmAlias('crm/contacts', '/o/$slug/contacts');
const crmContactImportRoute = crmAlias('crm/contacts/import', '/o/$slug/contacts/import');

const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  reviewRoute,
  bookingRoute,
  reportRoute,
  quoteDocumentRoute,
  minutesPageRoute,
  signCeremonyRoute,
  signDirectRoute,
  signPublicHubRoute,
  signPublicVerifyRoute,
  publicRoadmapRoute,
  publicPortalHashRoute,
  publicPortalRoute,
  publicIntakeHashRoute,
  publicIntakeRoute,
  publicNoteHashRoute,
  publicNoteRoute,
  publicCareersRoute,
  publicInterviewBookingRoute,
  publicPreboardingRoute,
  shareRoute,
  socialPlanPrintRoute,
  meetingMinutesRoute,
  inviteRoute,
  extensionConnectRoute,
  oauthConsentRoute,
  mfaRoute,
  resetPasswordRoute,
  onboardingRoute,
  clientsRoute,
  oauthCallbackRoute,
  calendarOAuthCallbackRoute,
  meetingPlatformOAuthCallbackRoute,
  marketplaceOAuthCallbackRoute,
  orgRoute.addChildren([orgIndexRoute, overviewRoute, accountingOverviewRoute, monthEndHubRoute, financeReportsRoute, riskControlRoute, form01TndnRoute, voucherRecoveryRoute, financeCostingRoute, inboxRoute, inboxDetailRoute, intakeRoute, documentsRoute, customersRoute, paymentRemindersRoute, salesInvoicesRoute, stockRoute, householdRoute, marketplaceRoute, vendorsRoute, journalRoute, vouchersRoute, voucherPrintRoute, fixedAssetsRoute, financeBudgetsRoute, vatRoute, portalListRoute, ledgerRoute, bankRoute, bankMatchedRoute, openingBalanceRoute, socialRoute.addChildren([socialIndexRoute, socialNewRoute, socialChannelsRoute, socialImportRoute, socialSnippetsRoute, socialLabelsRoute, socialIdeasRoute, socialFeedsRoute, socialBioRoute, socialNotificationsRoute, socialInboxRoute, socialCommentsRoute, socialPostRoute]), notificationsRoute, agentsRoute, aiUsageRoute, aiConnectionsRoute, tasksRoute, taskDetailRoute, projectsRoute, projectDetailRoute, signEnvelopesRoute, signEnvelopeDetailRoute, signTemplatesRoute, signBulkRoute, signBulkDetailRoute, signVerifyRoute, signSettingsRoute, bookingsRoute, dealsRoute, contactsRoute, companiesRoute, contactImportRoute, crmRoute, crmBookingsRoute, crmDealsRoute, crmContactsRoute, crmContactImportRoute, notesRoute, myWorkRoute, hrEmployeesRoute, hrAttendanceRoute, hrRecruitingRoute, hrPayrollRoute, hrDeclarationsRoute, hrBankTemplatesRoute, hrMyRoute, meetingsRoute, meetingRecordRoute, meetingSampleRoute, meetingDetailRoute, adsRoute, adsCampaignsRoute, emailRoute, reportsRoute, settingsRoute, settingsMembersRoute, settingsAppsRoute, settingsBookingsRoute, settingsSalesRoute, settingsQuotesRoute, settingsAccountingRoute, settingsConnectionsRoute, settingsNotificationsRoute, settingsSecurityRoute, settingsDataRoute, auditRoute, personalDataRoute, guideRoute]),
]);

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  defaultPreloadDelay: ROUTE_PREFETCH_DELAY_MS,
  defaultPreloadStaleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
