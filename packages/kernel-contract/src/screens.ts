// Each module's screens in the app and its menu items (plan §5.2 `routes` and `nav`, DESIGN.md §9, ADR-0031, #1652).
// Every module's manifest names its entry here (`...MODULE_SCREENS.crm`), and the app's shell builds its apps, menus,
// command palette and module guard from this list, so the shell names no module's screen itself. They live in
// @ludy/kernel-contract because the app's bundle already reads it and it carries no server code.
// apps/app/test/module-screens.test.ts fails when a route of the app's router, under /$slug or outside it (#1660),
// has no entry or two, or a label has no message in Vietnamese or English; apps/kernel/test/manifest-screens.test.ts fails when a manifest drifts
// from its entry or a route names an undeclared permission. Modules are in the order of the app switcher.
import type { ModuleId } from './apps.ts';
import type { ModuleScreens } from './manifest.ts';

const KERNEL_SCREENS = {
  routes: [
    // What waits for the user in this org today (#1249): the landing page of an org (#3225), first in the app switcher and an app of no one.
    { path: 'overview' },
    // Vy Proactive Workspace (#9274)
    { path: 'vy' },
    // The AI Inbox of proposals: the first tab ("Chờ duyệt") of Tài chính > Chứng từ (#3225), where finance runs.
    { path: 'inbox', app: 'finance', find: 'inbox' },
    { path: 'inbox/$id', app: 'finance' },
  // Universal multi-file intake dropzone & 3-tier classifier (Wave 66a, #7989).
  { path: 'intake', app: 'finance' },
    // In-app notifications of the kernel and finance (#671), with the unread count: the bell of the shell, not an app (#3225).
    { path: 'notifications' },
    // The team's tasks (ADR-0029) are in Work and unified calendar (#13243) is standalone (#13691); the AI agents are in Ludy AI, with the AI use and the connections of other AI tools (#3225).
    { path: 'tasks' },
    { path: 'tasks/$id', app: 'work' },
    { path: 'calendar' },
    // Unified Apps & AI Hub (#13388): full-page app catalog, AI coworkers, monthly budgets (managers only), and MCP AI connections (when MCP is enabled).
    { path: 'apps' },
    { path: 'agents' },
    { path: 'agents/$agentKey', app: 'ai' },
    { path: 'ai-flows' },
    { path: 'ai-usage' },
    { path: 'ai-connections' },
    { path: 'settings' },
    // The other tabs of Settings (#3589), each with its own address; the first tab is `settings` itself. Ctrl K finds each by its tab name. The accounting tab opens where finance runs, the
    // connections tab (the bank feed, the e-invoice provider, the bank account numbers, and eSign setup #4797) where finance or sign runs. Since lean nav F9 (#4799) "Bán hàng" (`settings/sales`) also holds the quotes and the
    // booking cards, and "Tài khoản của tôi" (`settings/security`) the notification preferences: the addresses `settings/bookings`, `settings/quotes` and `settings/notifications` redirect to them (apps/app/src/router.tsx)
    // and are still found with Ctrl K by their old names (the quotes, as before, where crm runs: the quote card is crm's).
    { path: 'settings/general', find: 'settingsGeneral' },
    { path: 'settings/members', find: 'settingsMembers' },
    { path: 'settings/apps', find: 'settingsApps' },
    { path: 'settings/bookings', find: 'settingsBookings' },
    { path: 'settings/sales', find: 'settingsSales' },
    { path: 'settings/quotes', find: 'settingsQuotes', modules: ['crm'] },
    { path: 'settings/accounting', find: 'settingsAccounting', modules: ['finance'] },
    { path: 'settings/connections', find: 'settingsConnections' },
    { path: 'settings/integrations', find: 'settingsIntegrations' },
    { path: 'settings/notifications', find: 'settingsNotifications' },
    { path: 'settings/security', find: 'settingsSecurity' },
    { path: 'settings/about', find: 'settingsAbout' },
    { path: 'settings/data', find: 'settingsData' },
    // The audit log (#672): owners and admins only, which the page checks and the server enforces.
    { path: 'audit' },
    { path: 'personal-data' },
  ],
  // Signing in and the screens before an org: the landing redirect, the home of several orgs, sign-in, the second
  // factor, a password reset, an invite to accept and a new org.
  outside: [{ path: '/' }, { path: '/clients' }, { path: '/login' }, { path: '/mfa' }, { path: '/reset-password' }, { path: '/-/invite' }, { path: '/connect' }, { path: '/connect/done' }, { path: '/-/extension/connect' }, { path: '/oauth/interaction/$uid' }, { path: '/onboarding' }, { path: '/calendar/oauth/$provider/callback' }, { path: '/bank-feed/oauth/$provider/callback' }, { path: '/meetings/oauth/$provider/callback' }, { path: '/marketplace/oauth/$provider/callback' }, { path: '/o/$slug' }, { path: '/o/$slug/$' }],
  nav: [
    { app: null, rail: 'top', path: 'overview', label: 'overview' },
    { app: null, rail: 'bell', path: 'notifications', label: 'alerts' },
    { app: 'work', group: 'work', path: 'tasks', label: 'tasks' },
    { app: 'calendar', group: 'calendar', path: 'calendar', label: 'calendar' },
    // The Inbox is Finance's "Chứng từ" (its first tab is "Chờ duyệt"): shown where finance runs.
    { app: 'finance', group: 'books', path: 'inbox', label: 'documents', modules: ['finance'] },
    { app: 'ai', group: 'ai', path: 'apps', label: 'appsHub' },
    { app: 'ai', group: 'ai', path: 'agents', label: 'agents' },
    { app: 'ai', group: 'ai', path: 'ai-flows', label: 'aiFlows' },
    { app: 'ai', group: 'ai', path: 'ai-usage', label: 'aiUsage' },
    { app: 'ai', group: 'ai', path: 'ai-connections', label: 'aiConnections' },
    // The org's own screens, under every app.
    { app: null, rail: 'foot', path: 'settings', label: 'settings' },
  ],
} as const satisfies ModuleScreens;

const FINANCE_SCREENS = {
  routes: [
    // The Tổng quan of the Tài chính app (#2631, #3225): the cash, the profit, what customers owe and what is owed, first in its menu and where opening the app lands.
    { path: 'accounting' },
    // Unified Month-End Close Hub (Wave 64c): 6-pair tax risk cross-audit, Managerial P&L, filing receipts, and Ly brief.
    { path: 'accounting/month-end', app: 'finance', find: 'monthEndHub' },
    // Unified SME Accounting Reports Hub (Wave 69c): searchable Vietnamese SME report catalog, pinned favorites, and Excel export.
    { path: 'accounting/reports', app: 'finance', find: 'financeReports' },
    // MISA-style Risk Control Hub (Wave 70a): duplicate invoices, >= 20M missing MST, stale proposals, and 6-pair tax risk audit.
    { path: 'accounting/risk-control', app: 'finance', find: 'riskControl' },
    // Circular 78/96 Form 01/TNDN: purchases without invoice schedule (Wave 70d, #8128).
    { path: 'accounting/form-01-tndn', app: 'finance', find: 'form01Tndn' },
    // Circular 103/2014 Form 01/NTNN: Foreign Contractor Tax (FCT-2, #8574).
    { path: 'accounting/fct', app: 'finance', find: 'fct' },
    // Unified Tax Compliance Calendar & Filing Readiness Hub (Wave 5A-2, #9887).
    { path: 'accounting/tax-calendar', app: 'finance', find: 'taxCalendarHub' },
    // Standalone TK 141 Employee Advances & Expense Claims workspace (Wave 5C-B2, #10103).
    { path: 'accounting/advances', app: 'finance', find: 'staffAdvances' },
    // Reversed & Voided Voucher Recovery Hub (Wave 70c): review voided invoices and reversed vouchers, recreate safe drafts.
    { path: 'accounting/recovery', app: 'finance', find: 'voucherRecovery' },
    // SME Costing & Profitability Hub (Wave 70b, Refs #8126): gross margin by SKU, customer, and channel with MoM delta.
    { path: 'accounting/costing', app: 'finance', find: 'financeCosting' },
    // The list of the documents: the second tab of Chứng từ, after the Inbox's "Chờ duyệt".
    { path: 'documents', app: 'finance', find: 'documentsAll' },
    // The first tab of Sổ sách (Bút toán, Sổ sách, Tài sản; lean nav F2, #4792), in "Thêm".
    { path: 'journal' },
    // Opening balances from Excel (#320), reached from the journal.
    { path: 'bank/matched' },
    { path: 'journal/opening-balances' },
    // The third tab of Chứng từ, after "Chờ duyệt" and "Tất cả chứng từ" (lean nav F3, #4793): not a menu item, and found with Ctrl K as "Phiếu thu chi".
    { path: 'vouchers', app: 'finance', find: 'vouchers' },
    // The print view of one posted cash voucher (#6814), opened from its row in the list: not a menu item and not found with Ctrl K, and only where finance runs.
    { path: 'vouchers/$id/print', app: 'finance' },
    // The drafts of the sales e-invoices a business will issue (#2500).
    { path: 'sales-invoices' },
    // Recurring sales invoice schedules & read-only Ly billing brief (Wave 5C-A2, #10101): 4th tab of Bán hàng, not a primary nav item.
    { path: 'sales-invoices/recurring', app: 'finance', find: 'recurringSalesInvoices' },
    // The items of stock, their moves and the goods lines not yet assigned to an item (#2512).
    { path: 'stock' },
    // The books of a household business (#2517): reached from Settings (Pháp nhân) for an entity of kind household, and found with Ctrl K.
    { path: 'household', app: 'finance', find: 'household' },
    // Where each platform's money stands in the books: the Sàn screen (#2516), the second tab of Hàng hóa and found with Ctrl K.
    { path: 'marketplace', app: 'finance', find: 'marketplace' },
    { path: 'bank' },
    // The third and second tabs of Sổ sách: not menu items, and found with Ctrl K by their names.
    { path: 'fixed-assets', app: 'finance', find: 'fixedAssets' },
    { path: 'budgets', app: 'finance', find: 'budgets' },
    { path: 'ledger', app: 'finance', find: 'ledger' },
    { path: 'vat' },
    // The tax portal's list: the second tab of Thuế, after the VAT return.
    { path: 'portal-invoices', app: 'finance', find: 'portalList' },
    // The second tab of Bán hàng, after the sales invoices (lean nav F2, #4792): found with Ctrl K as "Khách hàng".
    { path: 'customers', app: 'finance', find: 'customers' },
    // The overdue customers and the reminder mails a person sends (#2488): the third tab of Bán hàng.
    { path: 'payment-reminders', app: 'finance', find: 'paymentReminders' },
    { path: 'vendors' },
    // The Vietnamese quick guide (issue #310), linked from the empty Inbox; it walks through finance screens.
    { path: 'guide', app: 'finance' },
  ],
  // Public document-request upload link (#9726, Wave 4B Step 2-2) and online balance confirmation (#9889, Wave 5B-2): no account.
  outside: [
    { path: '/-/doc-upload', public: true },
    { path: '/-/balance-confirm', public: true },
  ],
  // The menu of Tài chính (lean nav F2, #4792): one group, the overview and the documents first (Chứng từ has the vouchers as its third tab), then Bán hàng (its tabs: the sales invoices, the customers, the payment reminders), Mua hàng (the vendors), Ngân hàng and Thuế;
  // the goods and the books (Bút toán, Sổ sách, Tài sản as tabs) are `more`, in "Thêm" (apps/app/src/lib/apps.ts fixes the order). The Inbox is the kernel's, shown in this group as "Chứng từ".
  nav: [
    { app: 'finance', group: 'books', path: 'accounting', label: 'accountingOverview' },
    { app: 'finance', group: 'books', path: 'bank', label: 'bank' },
    { app: 'finance', group: 'books', path: 'sales-invoices', label: 'salesInvoices' },
    { app: 'finance', group: 'books', path: 'stock', label: 'stock', more: true },
    { app: 'finance', group: 'books', path: 'vendors', label: 'vendors' },
    { app: 'finance', group: 'books', path: 'journal', label: 'journal', more: true },
    { app: 'finance', group: 'books', path: 'vat', label: 'tax' },
  ],
} as const satisfies ModuleScreens;

const SOCIAL_SCREENS = {
  routes: [
    { path: 'social' },
    { path: 'social/new' },
    { path: 'social/channels', app: 'marketing', find: 'socialChannels' },
    { path: 'social/import' },
    { path: 'social/snippets', app: 'marketing', find: 'socialSnippets' },
    { path: 'social/labels', app: 'marketing', find: 'socialLabels' },
    { path: 'social/ideas', app: 'marketing', find: 'socialIdeas' },
    { path: 'social/feeds', app: 'marketing', find: 'socialFeeds' },
    { path: 'social/listening', app: 'marketing', find: 'socialListening' },
    { path: 'social/bio', app: 'marketing', find: 'socialBio' },
    { path: 'social/landing-pages', app: 'marketing', find: 'socialLandingPages' },
    { path: 'social/qr-studio', app: 'marketing', find: 'socialQrStudio' },
    { path: 'social/campaigns', app: 'marketing', find: 'socialCampaigns' },
    // The updates of the posts: the second tab of Bài đăng (#3225), found with Ctrl K as "Cập nhật bài đăng" (lean nav F5, #4795).
    { path: 'social/notifications', app: 'marketing', find: 'socialNotifications' },
    // The Inbox (CV3, #2306): comments and private messages together, in three panes. The path `inbox` is the kernel's documents Inbox, so Social's is
    // under `social/` and sits in CRM (#8777). The comment inbox of CV1 (#2303) keeps its address and redirects here.
    { path: 'social/inbox', app: 'crm' },
    { path: 'social/comments', app: 'crm' },
    { path: 'social/$id' },
    // The content plan to print (#978), outside the org's frame so only the plan reaches the paper.
    { path: 'print/social-plan' },
    // The reports of the one Engage app (#2435): a tab for each area whose module runs (conversations and posts: social; sales: crm;
    // ads: ads). The screen belongs to no one module, so it opens, and its menu item shows, where any of the three runs.
    { path: 'reports', modules: ['social', 'crm', 'ads'] },
  ],
  outside: [
    // A page shared into a new draft (#1235), before the org is known.
    { path: '/-/share' },
    // Where a channel provider's OAuth dialog sends the browser back (S6), one address for every org. The call that
    // finishes it is the kernel's, but only social's channel screen starts an attempt.
    { path: '/channels/oauth/$provider/callback' },
    // A client's review and report links (#589, #643): the token in the fragment is the only credential.
    { path: '/-/review', public: true },
    { path: '/-/report', public: true },
  ],
  // Split into CRM (`crm`: Hộp thư + CRM) and Marketing (`marketing`: Marketing + Báo cáo) in #8777 (owner decision 2026-12-14).
  nav: [
    // The Hộp thư group (CV3): one Inbox in CRM, shown when this module is enabled, with the comments of the org's posts and the private
    // messages together (a private message only to those who may read it).
    { app: 'crm', group: 'inbox', path: 'social/inbox', label: 'socialInbox' },
    // The post updates are a tab of Bài đăng, not an item of their own.
    { app: 'marketing', group: 'marketing', path: 'social', label: 'social' },
    // Báo cáo sits in its own Báo cáo group at the bottom of the Marketing sidebar (#7772, #8777).
    { app: 'marketing', group: 'reports', path: 'reports', label: 'reports' },
  ],
} as const satisfies ModuleScreens;

// The crm module's screens sit in the CRM app (#8777); the screens keep their addresses. The `crm/...`
// addresses the plan once wrote (docs/plan/crm.md) redirect to them.
const CRM_SCREENS = {
  // Bookings of the public booking page (#1320).
  routes: [
    { path: 'bookings' },
    { path: 'help-center' },
    { path: 'deals' },
    { path: 'deals/$dealId', app: 'crm' },
    // Org-wide Quotes, Sales Orders, Returns & Warranty, and CSAT Feedback workspaces (#10657, #12508, #12631): found in Ctrl K.
    { path: 'quotes', app: 'crm', find: 'quotes' },
    { path: 'orders', app: 'crm', find: 'salesOrders' },
    { path: 'orders/returns', app: 'crm', find: 'orderReturns' },
    { path: 'gift-cards', app: 'crm', find: 'giftCards' },
    { path: 'affiliates', app: 'crm', find: 'affiliates' },
    { path: 'feedback', app: 'crm', find: 'feedback' },
    { path: 'contacts' },
    { path: 'contacts/$contactId', app: 'crm' },
    { path: 'contacts/import' },
    // The companies, apart from the people (#2438): the same parties, the kind `organization`.
    { path: 'companies', app: 'crm', find: 'companies' },
    { path: 'companies/import', app: 'crm' },
    { path: 'companies/$companyId', app: 'crm' },
    { path: 'crm', app: 'crm' },
    { path: 'crm/bookings', app: 'crm' },
    { path: 'crm/deals', app: 'crm' },
    { path: 'crm/contacts', app: 'crm' },
    { path: 'crm/contacts/import', app: 'crm' },
    { path: 'crm/quotes', app: 'crm' },
  ],
  // The public booking page (#1318), sent quote page (#2694), public sales order tracking/payment page (#12303), customer self-service hub (#12389), digital gift card balance page (#12629), post-order/post-booking CSAT collector (#12508), Customer Support Help Center public FAQ portal (#13306), and authenticated sales rep mailbox OAuth callback (#13111).
  outside: [{ path: '/-/b/$org/$type', public: true }, { path: '/-/quote', public: true }, { path: '/-/order', public: true }, { path: '/-/customer', public: true }, { path: '/-/gift', public: true }, { path: '/-/feedback', public: true }, { path: '/-/help/$orgSlug', public: true }, { path: '/-/help/$orgSlug/$articleSlug', public: true }, { path: '/crm/mailbox/oauth/$provider/callback' }],
  nav: [
    // Customer Support Help Center (#13306): placed directly under Hộp thư (social/inbox) in the CRM sub-sidebar.
    { app: 'crm', group: 'inbox', path: 'help-center', label: 'helpCenter' },
    // The contacts: the org's parties with search, filters and saved views (K4, #2228).
    { app: 'crm', group: 'crm', path: 'contacts', label: 'contacts' },
    // The companies the people work at (#2438) are the second tab of Liên hệ, not an item of their own (lean nav F5, #4795).
    // The deals of the org's one pipeline (#2225, docs/plan/crm.md).
    { app: 'crm', group: 'crm', path: 'deals', label: 'deals' },
    // Lịch hẹn sits in the CRM group of the CRM sidebar (#7772, #8777); its setup is in Settings.
    { app: 'crm', group: 'crm', path: 'bookings', label: 'bookings' },
  ],
} as const satisfies ModuleScreens;

// Members' notes (#1671, notes plan §3.10): standalone Notes app (#13691); My work (#1673) is unified in Work beside the team's tasks (lean nav F4, #4794).
const NOTES_SCREENS = {
  routes: [{ path: 'notes' }, { path: 'my-work', app: 'work', find: 'myWork' }],
  // Public read-only shared org note links (#8344, Wave 17A Slice 2, ADR-0062) and multi-page wiki links (#10692, Wave 34D Slice 2): no account.
  outside: [
    { path: '/-/note', public: true },
    { path: '/-/note/$token', public: true },
    { path: '/-/wiki', public: true },
    { path: '/-/wiki/$token', public: true },
  ],
  nav: [{ app: 'notes', group: 'notes', path: 'notes', label: 'notes' }],
} as const satisfies ModuleScreens;

// Ads (#2217, ads plan docs/plan/ads.md section 2 "Where Ads sits in the app"): an item of the Marketing group of the Social app on the rail,
// after the posts (#2435). Its module's own entry, so the item shows only where the deployment runs the module; with Social off the app
// still shows, with this item alone.
const ADS_SCREENS = {
  // The campaign builder (W1c, #2295): drafts, the AI coworker's drafts and the requests for approval; the second tab of Quảng cáo, after the figures (#3225).
  routes: [{ path: 'ads' }, { path: 'ads/campaigns', find: 'adsCampaigns' }],
  nav: [{ app: 'marketing', group: 'marketing', path: 'ads', label: 'ads' }],
} as const satisfies ModuleScreens;

// Email (#540, email plan docs/plan/email.md section 2): the sender domains an org sends from, an item of the Marketing group of the Marketing app. Its module's
// own entry, so the item shows only where the deployment runs the module and the org keeps it on. Templates, contacts and campaigns join it in later steps.
const EMAIL_SCREENS = {
  routes: [{ path: 'email' }],
  nav: [{ app: 'marketing', group: 'marketing', path: 'email', label: 'email' }],
} as const satisfies ModuleScreens;

// HR (#2530, payroll plan 6.1): the people payroll is run for, in an app of its own (Ludy Nhân sự, owner decision 2026-11-04). Owners and admins only, which the database's policies and
// every query enforce; the item is hidden from everyone else by the app's role check.
const HR_SCREENS = {
  // The declarations follow payroll (lean nav F6, #4796): the second tab of Bảng lương, found with Ctrl K as "Bảng kê khai báo"; the bank templates of the salary file are its third tab (#3225).
  routes: [{ path: 'hr/employees' }, { path: 'hr/attendance' }, { path: 'hr/recruiting' }, { path: 'hr/payroll' }, { path: 'hr/declarations', find: 'declarations' }, { path: 'hr/bank-templates', find: 'bankTemplates' }, { path: 'hr/my' }],
  // Opt-in public careers portal (#5383 Stage 7F), candidate interview/preboard links, and shared branch kiosk terminal (#10096 Stage 38B): no account.
  outside: [{ path: '/careers/$orgSlug', public: true }, { path: '/-/interview', public: true }, { path: '/-/preboard', public: true }, { path: '/kiosk', public: true }],
  nav: [
    { app: 'hr', group: 'people', path: 'hr/employees', label: 'employees' },
    { app: 'hr', group: 'people', path: 'hr/attendance', label: 'hrAttendance' },
    // All 5 HRM items sit flat at top level (Navigation & Shell v2 Slice 2, #13301).
    { app: 'hr', group: 'people', path: 'hr/recruiting', label: 'recruiting' },
    { app: 'hr', group: 'people', path: 'hr/payroll', label: 'payroll' },
    { app: 'hr', group: 'people', path: 'hr/my', label: 'hrMy' },
  ],
} as const satisfies ModuleScreens;

// AI Meeting Notes (issue #2576, ADR-0047, meetings plan M2): "Cuộc họp" is an item of Cộng tác (#3225); the Cuộc họp tab inside Ghi chú stays; the in-app recorder at /$slug/meetings/record (M7, #2581)
// and individual meetings at /$slug/meetings/$id belong to the same app. The printable minutes ("Xem biên bản", A4, #3162) are outside the org's frame so only the sheet reaches the paper.
export const MEETINGS_SCREENS = {
  routes: [{ path: 'meetings' }, { path: 'meetings/record' }, { path: 'meetings/sample' }, { path: 'meetings/reel' }, { path: 'meetings/knowledge' }, { path: 'meetings/insights' }, { path: 'meetings/$id' }, { path: 'print/meeting-minutes/$id' }],
  // The page a minutes link opens for a person outside the org (#4822): /-/minutes#<token>, no account.
  outside: [{ path: '/-/minutes', public: true }],
  nav: [{ app: 'meetings', group: 'meetings', path: 'meetings', label: 'meetings' }],
} as const satisfies ModuleScreens;

// Projects and a task board on kernel tasks (issue #2591, ADR-0048, projects plan P2): in Work beside Tasks and My work (#13691).
export const PROJECTS_SCREENS = {
  routes: [{ path: 'projects' }, { path: 'projects/$id' }],
  outside: [
    { path: '/-/roadmap/$orgSlug/$boardSlug', public: true },
    { path: '/-/portal', public: true },
    { path: '/-/portal/$token', public: true },
    { path: '/-/intake', public: true },
    { path: '/-/intake/$token', public: true },
    { path: '/-/work-order', public: true },
  ],
  nav: [{ app: 'work', group: 'work', path: 'projects', label: 'projects' }],
} as const satisfies ModuleScreens;

// eSign (docs/plan/esign.md, #3325, #3526, #3551, #3554, #3820, #4797): Ky ket / eSign app in the switcher plus public signing links /-/sign, /-/sign/d, and /-/sign/p/$orgSlug.
export const SIGN_SCREENS = {
  routes: [
    { path: 'sign/envelopes' },
    { path: 'sign/envelopes/$id', app: 'sign' },
    { path: 'sign/templates', app: 'sign' },
    { path: 'sign/bulk', app: 'sign' },
    { path: 'sign/bulk/$batchId', app: 'sign' },
    { path: 'sign/verify', app: 'sign' },
    { path: 'sign/settings', app: 'sign' },
  ],
  outside: [
    { path: '/-/sign', public: true },
    { path: '/-/sign/d', public: true },
    { path: '/-/sign/p/$orgSlug', public: true },
    { path: '/-/sign/verify', public: true },
  ],
  nav: [
    { app: 'sign', group: 'sign', path: 'sign/envelopes', label: 'signEnvelopes' },
    { app: 'sign', group: 'sign', path: 'sign/templates', label: 'signTemplates' },
    { app: 'sign', group: 'sign', path: 'sign/verify', label: 'signVerify' },
    { app: 'sign', group: 'sign', path: 'sign/settings', label: 'signSettings' },
  ],
} as const satisfies ModuleScreens;

// Analytics V1 Wave 1 Slice 1 (#9060, D-1): per-org toggleable Analytics app (OFF by default).
const ANALYTICS_SCREENS = {
  routes: [{ path: 'analytics', app: 'analytics' }],
  nav: [{ app: 'analytics', group: 'analytics', path: 'analytics', label: 'analytics' }],
} as const satisfies ModuleScreens;

// Ludy Mail Slice 3b (#13558, Refs #13355; standalone app in #13691): 3-pane business webmail + OAuth callback.
const MAIL_SCREENS = {
  routes: [{ path: 'mail' }],
  outside: [{ path: '/mail/oauth/$provider/callback' }],
  nav: [{ app: 'mail', group: 'mail', path: 'mail', label: 'mail' }],
} as const satisfies ModuleScreens;

// Ludy Messenger Phase 2B (#9639, Refs #9274): channels, DMs, object-linked threads, inline Approval Cards, and @Vy.
const MESSENGER_SCREENS = {
  routes: [{ path: 'messenger' }],
  nav: [{ app: 'messenger', group: 'messenger', path: 'messenger', label: 'messenger' }],
} as const satisfies ModuleScreens;

export const MODULE_SCREENS = {
  kernel: KERNEL_SCREENS,
  finance: FINANCE_SCREENS,
  hr: HR_SCREENS,
  social: SOCIAL_SCREENS,
  ads: ADS_SCREENS,
  email: EMAIL_SCREENS,
  crm: CRM_SCREENS,
  notes: NOTES_SCREENS,
  meetings: MEETINGS_SCREENS,
  projects: PROJECTS_SCREENS,
  sign: SIGN_SCREENS,
  analytics: ANALYTICS_SCREENS,
  messenger: MESSENGER_SCREENS,
  mail: MAIL_SCREENS,
} as const satisfies Record<ModuleId, ModuleScreens>;
