// The Apps of the shell (issue #1528; DESIGN.md 1.1: Suite -> App -> Feature Group -> Module). Each App has its own
// menu of Feature Groups; the switcher lists Apps that have at least one active Module in the org (LUDY_MODULES,
// ADR-0031, ADR-0053), and an item of an inactive Module is omitted. The org's own screens (Overview, Notifications,
// Settings) belong to no App and sit on the shell rail; Settings shows its sub-pages in the secondary sidebar (#4499).
// Modules declare screens and menu items through MODULE_SCREENS (#1652); the shell keeps presentation details
// (icons, group headings, item order), pinned by module-screens.test.ts.
import { APP_IDS, MODULE_SCREENS, type AppId as ContractAppId, type ModuleScreens } from '@ludy/kernel-contract';
import type { Messages } from '../i18n/messages/vi.ts';
import { installedItems } from './modules.ts';
import { parseOrgPathname } from './org-path.ts';

// The names of the screens in the menus: a key of `nav` in the messages that holds a string (tab labels and Ctrl K names are these too).
export type NavMessage = { [K in keyof Messages['nav']]: Messages['nav'][K] extends string ? K : never }[keyof Messages['nav']];

type Screens = typeof MODULE_SCREENS;
export type ModuleId = keyof Screens;
type NavDecl = Screens[ModuleId]['nav'][number];
type AppNavDecl = Extract<NavDecl, { app: string }>;

export type AppId = AppNavDecl['app'];
// `more` is the foot group of "Thêm" (#4790): the items a manifest flags `more: true`, never a group a manifest names.
export type AppGroupId = AppNavDecl['group'] | 'more';
export const MORE_GROUP = 'more' satisfies AppGroupId;
export type NavLabel = NavDecl['label'];
export interface NavItem {
  to: `/$slug/${NavDecl['path']}`;
  label: NavLabel;
  module: ModuleId;
  // Set for a screen that serves several modules (the reports, #2435): the item shows where any of them runs.
  modules?: readonly string[] | undefined;
  // Set for an item its manifest flags as used less than monthly (#4790): the menu draws it in the "Thêm" group, nothing else about it changes.
  more?: true;
}

export interface App {
  id: AppId;
  groups: readonly { id: AppGroupId; items: readonly NavItem[] }[];
}

const MODULES = Object.entries(MODULE_SCREENS) as Array<[ModuleId, ModuleScreens]>;
const isMore = (nav: object): boolean => 'more' in nav && nav.more === true;
const item = (module: ModuleId, screens: ModuleScreens, nav: { path: string; label: string; modules?: readonly string[] }): NavItem => {
  const modules = nav.modules ?? screens.routes.find((route) => route.path === nav.path)?.modules;
  return { to: `/$slug/${nav.path}` as NavItem['to'], label: nav.label as NavLabel, module, ...(modules ? { modules } : {}), ...(isMore(nav) ? { more: true as const } : {}) };
};

// The Apps in switcher order (Model B1 collaboration split, #13691): Chat, Mail, Calendar, Meetings, Work, Notes, Finance, CRM, Marketing, HR, eSign, Analytics, Apps & AI. The overview is not an App: it is the first entry of the switcher, notifications are
// the bell and Settings is at the foot.
export const APP_ORDER: readonly AppId[] = APP_IDS satisfies readonly ContractAppId[];

// The groups of an app whose modules do not give the order (#2435, #8777): CRM combines `social/inbox` and `crm` modules, and Marketing combines `social`, `ads`, `email` and `reports`.
// Tài chính has one group since lean nav F2 (#4792), so it names none. Every other app keeps the order its items first appear in the manifests. module-screens.test.ts holds each group of such an app to this list.
export const GROUP_ORDER: Partial<Record<AppId, readonly AppGroupId[]>> = {
  crm: ['inbox', 'crm'],
  marketing: ['marketing', 'reports'],
};

// The items of an app in the order its menu shows them, by path, when the modules do not give it (Work: the tasks, then the projects; Tài chính: the overview and
// the documents first, then the money jobs: Bán hàng, Mua hàng, Ngân hàng, Thuế; the items of "Thêm" follow the same list). An item not listed comes after the listed ones, in the order of the manifests.
export const ITEM_ORDER: Partial<Record<AppId, readonly string[]>> = {
  work: ['tasks', 'projects'],
  crm: ['social/inbox', 'help-center', 'contacts', 'deals', 'bookings'],
  marketing: ['social', 'ads', 'email', 'reports'],
  finance: ['accounting', 'inbox', 'sales-invoices', 'vendors', 'bank', 'vat', 'stock', 'journal'],
  hr: ['hr/employees', 'hr/attendance', 'hr/payroll', 'hr/recruiting', 'hr/my'],
  sign: ['sign/envelopes', 'sign/templates', 'sign/verify', 'sign/settings'],
  ai: ['apps', 'agents', 'ai-flows', 'ai-usage', 'ai-connections'],
};

// Every app with its groups, each in the order its first item appears in the manifests, unless GROUP_ORDER fixes it. An item a manifest flags `more` leaves its group for the app's last group, `more` (#4790),
// which is there only when the app has such an item; the items of `more` keep the order of the manifests, or ITEM_ORDER. Built from the given modules so a test can flag an item without touching the real ones.
export function buildApps(modules: ReadonlyArray<[ModuleId, ModuleScreens]>): App[] {
  const apps: Array<{ id: AppId; groups: Array<{ id: AppGroupId; items: NavItem[] }>; more: NavItem[] }> = [];
  for (const [module, screens] of modules) {
    for (const nav of screens.nav) {
      if (nav.app === null) continue;
      let app = apps.find((a) => a.id === nav.app);
      if (!app) apps.push((app = { id: nav.app as AppId, groups: [], more: [] }));
      if (isMore(nav)) {
        app.more.push(item(module, screens, nav));
        continue;
      }
      const groupId = nav.group as AppGroupId;
      let group = app.groups.find((g) => g.id === groupId);
      if (!group) app.groups.push((group = { id: groupId, items: [] }));
      group.items.push(item(module, screens, nav));
    }
  }
  const built: App[] = apps.map((app) => {
    const order = GROUP_ORDER[app.id];
    if (order) app.groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const items = ITEM_ORDER[app.id];
    if (items) {
      const rank = (entry: NavItem) => {
        const at = items.indexOf(entry.to.slice('/$slug/'.length));
        return at < 0 ? items.length : at;
      };
      for (const group of app.groups) group.items.sort((a, b) => rank(a) - rank(b));
      app.more.sort((a, b) => rank(a) - rank(b));
    }
    return { id: app.id, groups: app.more.length > 0 ? [...app.groups, { id: MORE_GROUP, items: app.more }] : app.groups };
  });
  built.sort((a, b) => APP_ORDER.indexOf(a.id) - APP_ORDER.indexOf(b.id));
  return built;
}
export const APPS: readonly App[] = buildApps(MODULES);

// Whether an app has a kernel screen no module switch turns off (Work's tasks, the calendar), so the app itself is never off.
export function hasAlwaysOnItem(appId: AppId): boolean {
  return Boolean(
    APPS.find((app) => app.id === appId)?.groups.some((group) =>
      group.items.some((entry) => entry.module === 'kernel' && (!entry.modules || entry.modules.length === 0)),
    ),
  );
}

type SettingsPath =
  | 'settings/general'
  | 'settings/notifications'
  | 'settings/security'
  | 'settings/about'
  | 'settings'
  | 'settings/members'
  | 'settings/sales'
  | 'settings/accounting'
  | 'settings/connections'
  | 'settings/data';
export type SettingsLabel =
  | 'settingsGeneral'
  | 'settingsNotifications'
  | 'settingsSecurity'
  | 'settingsAbout'
  | 'org'
  | 'settingsMembers'
  | 'settingsSales'
  | 'settingsAccounting'
  | 'settingsConnections'
  | 'settingsData';
export type SettingsGroupId = 'personal' | 'organization';
export interface SettingsNavItem {
  to: `/$slug/${SettingsPath}`;
  label: SettingsLabel;
  group: SettingsGroupId;
  module: ModuleId;
  modules?: readonly string[] | undefined;
}

const SETTINGS_SUB_PAGES: ReadonlyArray<{ path: SettingsPath; label: SettingsLabel; group: SettingsGroupId }> = [
  { path: 'settings/general', label: 'settingsGeneral', group: 'personal' },
  { path: 'settings/notifications', label: 'settingsNotifications', group: 'personal' },
  { path: 'settings/security', label: 'settingsSecurity', group: 'personal' },
  { path: 'settings/about', label: 'settingsAbout', group: 'personal' },
  { path: 'settings', label: 'org', group: 'organization' },
  { path: 'settings/members', label: 'settingsMembers', group: 'organization' },
  { path: 'settings/sales', label: 'settingsSales', group: 'organization' },
  { path: 'settings/accounting', label: 'settingsAccounting', group: 'organization' },
  { path: 'settings/connections', label: 'settingsConnections', group: 'organization' },
  { path: 'settings/data', label: 'settingsData', group: 'organization' },
];

// Settings sub-pages rendered in the secondary sidebar (#4499, #7771), filtered by installed modules via MODULE_SCREENS.kernel.routes.
const kernelScreens: ModuleScreens = MODULE_SCREENS.kernel;
export const SETTINGS_ITEMS: readonly SettingsNavItem[] = SETTINGS_SUB_PAGES.map(({ path, label, group }) => {
  const modules = kernelScreens.routes.find((route) => route.path === path)?.modules;
  return { to: `/$slug/${path}`, label, group, module: 'kernel', ...(modules ? { modules } : {}) };
});

export function isSettingsPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  const lower = parsed?.segments[0]?.toLowerCase();
  return Boolean(parsed?.slug) && (lower === 'settings' || lower === 'audit');
}

// The shell's own places (#3225): the overview, first in the switcher; the notifications, the bell; and the org's own screens (Settings) at the foot of the switcher, under every app.
const railItems = (rail: 'top' | 'bell' | 'foot'): readonly NavItem[] =>
  MODULES.flatMap(([module, screens]) => screens.nav.flatMap((nav) => (nav.app === null && nav.rail === rail ? [item(module, screens, nav)] : [])));
export const TOP_ITEMS: readonly NavItem[] = railItems('top');
export const BELL_ITEM: NavItem | undefined = railItems('bell')[0];
export const ADMIN_ITEMS: readonly NavItem[] = railItems('foot');

// The screens that are tabs of a menu item (#3225): the item opens on its first tab, and a strip over the screen switches between them. The screens keep their addresses. A tab label is a key under
// `nav` in the messages; `find` on the route of a tab that is not a menu item makes Ctrl K find it under that label.
export interface Tab {
  path: string;
  label: NavMessage;
  /** Secondary utility route folded into the RouteTabStrip overflow menu so primary tabs stay calm (<= 5). */
  secondary?: true;
}
export interface TabGroup {
  // The menu item the tabs belong to, by its path.
  menu: string;
  tabs: readonly Tab[];
}
export const TAB_GROUPS: readonly TabGroup[] = [
  // Việc (lean nav F4, #4794): the team's tasks, then the member's own to-dos. The menu item is the tasks screen, which every org has and the first tab; My work belongs to the notes module, so the strip shows only where
  // that module runs.
  { menu: 'tasks', tabs: [{ path: 'tasks', label: 'tasksTab' }, { path: 'my-work', label: 'myWorkTab' }] },
  // Liên hệ (lean nav F5, #4795): the people, then the companies they work at (the same parties, two kinds).
  { menu: 'contacts', tabs: [{ path: 'contacts', label: 'contacts' }, { path: 'companies', label: 'companies' }] },
  // Deals (#10657): the pipeline board/list, org-wide quotes, and org-wide sales orders.
  { menu: 'deals', tabs: [{ path: 'deals', label: 'deals' }, { path: 'quotes', label: 'quotes' }, { path: 'orders', label: 'salesOrders' }] },
  // Bài đăng (Navigation & Shell v2 Slice 2, #13301): 4 primary workflow tabs + 5 secondary tools in overflow dropdown.
  {
    menu: 'social',
    tabs: [
      { path: 'social', label: 'socialPosts' },
      { path: 'social/campaigns', label: 'socialCampaigns' },
      { path: 'social/ideas', label: 'socialIdeas' },
      { path: 'social/notifications', label: 'socialNotifications' },
      { path: 'social/bio', label: 'socialBio', secondary: true },
      { path: 'social/landing-pages', label: 'socialLandingPages', secondary: true },
      { path: 'social/qr-studio', label: 'socialQrStudio', secondary: true },
      { path: 'social/feeds', label: 'socialFeeds', secondary: true },
      { path: 'social/listening', label: 'socialListening', secondary: true },
    ],
  },
  // Chứng từ (lean nav F3, #4793; Wave 5C-B2, #10103; Shell v2 Slice 2, #13301): pending inbox, all documents, cash/bank vouchers, TK 141 advances, and voided voucher recovery.
  {
    menu: 'inbox',
    tabs: [
      { path: 'inbox', label: 'inbox' },
      { path: 'documents', label: 'documentsAll' },
      { path: 'vouchers', label: 'vouchers' },
      { path: 'accounting/advances', label: 'staffAdvances' },
      { path: 'accounting/recovery', label: 'voucherRecovery' },
    ],
  },
  // Bán hàng (lean nav F2, #4792; Wave 5C-A2, #10101): sales invoices, customers, payment reminders, and recurring invoice schedules.
  {
    menu: 'sales-invoices',
    tabs: [
      { path: 'sales-invoices', label: 'salesInvoices' },
      { path: 'customers', label: 'customers' },
      { path: 'payment-reminders', label: 'paymentReminders' },
      { path: 'sales-invoices/recurring', label: 'recurringSalesInvoices' },
    ],
  },
  // Sổ sách, in "Thêm" (lean nav F2, #4792; Shell v2 Slice 2, #13301): 5 primary ledger tabs + 3 secondary analysis hubs in overflow dropdown.
  {
    menu: 'journal',
    tabs: [
      { path: 'journal', label: 'journal' },
      { path: 'ledger', label: 'ledger' },
      { path: 'fixed-assets', label: 'fixedAssets' },
      { path: 'budgets', label: 'budgets' },
      { path: 'accounting/month-end', label: 'monthEndHub' },
      { path: 'accounting/risk-control', label: 'riskControl', secondary: true },
      { path: 'accounting/reports', label: 'financeReports', secondary: true },
      { path: 'accounting/costing', label: 'financeCosting', secondary: true },
    ],
  },
  { menu: 'stock', tabs: [{ path: 'stock', label: 'stockLevels' }, { path: 'marketplace', label: 'marketplace' }] },
  // Thuế (VN pack, Shell v2 Slice 2, #13301): 4 primary tax tabs + 2 secondary VN schedules in overflow dropdown.
  {
    menu: 'vat',
    tabs: [
      { path: 'vat', label: 'vat' },
      { path: 'accounting/tax-calendar', label: 'taxCalendarHub' },
      { path: 'portal-invoices', label: 'portalList' },
      { path: 'accounting/fct', label: 'fct' },
      { path: 'household', label: 'household', secondary: true },
      { path: 'accounting/form-01-tndn', label: 'form01Tndn', secondary: true },
    ],
  },
  // Bảng lương (lean nav F6, #4796): the payroll, its declarations, the bank templates of the salary file. Managers only, as the items were: the strip shows only the tabs the role may open.
  { menu: 'hr/payroll', tabs: [{ path: 'hr/payroll', label: 'payroll' }, { path: 'hr/declarations', label: 'declarations' }, { path: 'hr/bank-templates', label: 'bankTemplates' }] },
  { menu: 'ads', tabs: [{ path: 'ads', label: 'adsFigures' }, { path: 'ads/campaigns', label: 'adsCampaigns' }] },
];

// The tab group a screen is a tab of: the path after /<slug>/, exactly (a screen under a tab, a post or an invoice, is not one).
export function tabGroupOfPath(pathname: string): TabGroup | null {
  const parsed = parseOrgPathname(pathname);
  if (!parsed || parsed.segments.length === 0) return null;
  const screen = parsed.screen.toLowerCase();
  return TAB_GROUPS.find((group) => group.tabs.some((tab) => tab.path === screen)) ?? null;
}

// The one menu item that is current for a screen: the item whose path is the longest whole-segment prefix of the screen's path, so the Engage Posts item (`social`) is not
// also current on the Inbox (`social/inbox`, a screen under its path). A screen that is a tab of a menu item (#3225) belongs to that item alone. Only the menu's own entries compete (the
// overview, the apps' items, the bell, Settings and its sub-pages), never a tab or inner screen that names a `find` label. A screen under a tab (a customer under Khách hàng) belongs to the item of that tab's group,
// unless a longer menu path holds it. The shell marks an item current by this, not by the router's fuzzy match.
const MENU_ENTRIES: readonly (NavItem | SettingsNavItem)[] = [
  ...TOP_ITEMS,
  ...APPS.flatMap((a) => a.groups.flatMap((g) => g.items)),
  ...(BELL_ITEM ? [BELL_ITEM] : []),
  ...ADMIN_ITEMS,
  ...SETTINGS_ITEMS,
];
const screenOfItem = (entry: NavItem | SettingsNavItem) => entry.to.slice('/$slug/'.length).toLowerCase();
// Each tab's address with the menu item its group belongs to, so a screen under a tab that is no menu item (Khách hàng, Sổ sách, Tài sản) still marks its group's item.
const TAB_OWNERS: ReadonlyArray<readonly [string, NavItem['to']]> = TAB_GROUPS.flatMap((group) => group.tabs.map((tab) => [tab.path.toLowerCase(), `/$slug/${group.menu}` as NavItem['to']] as const));
// Every address that can hold a screen with the menu item it marks: the menu's entries and the tabs' owners. Static, so built once.
const SCREEN_HOLDERS: ReadonlyArray<readonly [string, NavItem['to'] | SettingsNavItem['to']]> = [...MENU_ENTRIES.map((entry) => [screenOfItem(entry), entry.to] as const), ...TAB_OWNERS];

export function currentMenuItem(pathname: string): NavItem['to'] | SettingsNavItem['to'] | null {
  const parsed = parseOrgPathname(pathname);
  if (!parsed || parsed.segments.length === 0) return null;
  const tabMenu = tabGroupOfPath(pathname)?.menu;
  if (tabMenu !== undefined) return `/$slug/${tabMenu}` as NavItem['to'];
  const screen = parsed.screen.toLowerCase();
  let best: { own: string; to: NavItem['to'] | SettingsNavItem['to'] } | null = null;
  for (const [own, to] of SCREEN_HOLDERS) {
    if ((screen === own || screen.startsWith(`${own}/`)) && (best === null || own.length > best.own.length)) best = { own, to };
  }
  return best?.to ?? null;
}

// Screens that are no menu item and that Ctrl K finds all the same: a tab, or a screen reached from another (a route that names a `find` label).
const FIND_ITEMS: readonly NavItem[] = MODULES.flatMap(([module, screens]) =>
  screens.routes.flatMap((route) => ('find' in route && typeof route.find === 'string' ? [item(module, screens, { path: route.path, label: route.find })] : [])),
);

// The groups that carry a heading in the menu: Engage's four grouped sections (Hộp thư, CRM, Marketing, Báo cáo; Audit Wave 1C, #7772)
// and the foot "Thêm" group (`more`, #4790), whose heading is the button that opens it.
export type HeadedGroupId = 'inbox' | 'crm' | 'marketing' | 'reports' | 'more';
export function isHeadedGroup(id: AppGroupId): id is HeadedGroupId {
  return id === 'inbox' || id === 'crm' || id === 'marketing' || id === 'reports' || id === MORE_GROUP;
}

// The job a Tài chính menu item is named by (lean nav F2, #4792), and so how Ctrl K lists it: "Bán hàng: Hóa đơn bán ra" starts with what the menu says and still holds the screen's own name, so typing
// "Bán hàng" lands on this item before the Settings page of the same name, and the old name finds it as before.
export const MENU_JOB_NAME: Partial<Record<NavLabel, NavMessage>> = {
  salesInvoices: 'sellMenu',
  vendors: 'buyMenu',
  journal: 'ledger',
  tasks: 'tasksMenu',
  contacts: 'contactsMenu',
  social: 'socialPosts',
  agents: 'aiCoworkersMenu',
  aiUsage: 'aiBudgetMenu',
};
// The name of a screen in Ctrl K: the screen's own, with its menu name before it where the menu names it differently.
export function paletteName(label: NavLabel, name: (key: NavMessage) => string): string {
  const job = MENU_JOB_NAME[label];
  return job ? `${name(job)}: ${name(label as NavMessage)}` : name(label as NavMessage);
}

// Words that find a menu item in Ctrl K without being shown (#3588): what an owner types for the thing, not the screen's name. Folded like the label, so
// "hoa don" finds Chứng từ (the screen that holds the purchase invoices) and "invoice" finds it in English. A label not listed has none.
export const NAV_KEYWORDS: Partial<Record<NavMessage, string>> = {
  documents: 'hoa don hóa đơn mua vao invoice bill',
  tax: 'thue vat gtgt tax to khai',
  // Tài chính (lean nav F2, #4792): the menu names the jobs (Bán hàng, Mua hàng, Ngân hàng, Sổ sách); what an owner typed before still finds the screen.
  salesInvoices: 'ban hang sell sales invoice hoa don ban ra',
  recurringSalesInvoices: 'hoa don dinh ky dinh ky recurring sales invoice schedule lich xuat hoa don',
  vendors: 'mua hang buy purchases chi tra tien nha cung cap supplier pay',
  bank: 'ngan hang sao ke ngan hang bank statement statements',
  journal: 'so sach but toan books journal ledger',
  financeReports: 'bao cao ke toan bctc b01 b02 b03 cong no ton kho vat reports',
  riskControl: 'kiem soat rui ro hoa don trung thieu mst de xuat treo doi chieu thue risk control',
  voucherRecovery: 'phuc hoi chung tu da huy but toan dao recovery voided reversed',
  financeCosting: 'gia thanh bien lai gop loi nhuan mat hang sku khach hang kenh ban costing profitability margin',
  staffAdvances: 'tam ung hoan ung quyet toan chi phi 141 advances expense claims reimbursement',
  // Settings sub-pages (Lark/DingTalk layout, #14097): Personal (General, Notifications, Security, About) and Organization.
  settingsGeneral: 'chung giao dien ngon ngu anh dai dien theme dark light language appearance profile avatar',
  settingsNotifications: 'thong bao email sang tuan push notifications daily brief',
  settingsSecurity: 'bao mat thiet bi 2fa phien dang nhap security devices sessions',
  settingsAbout: 'phim tat gioi thieu phien ban dieu khoan shortcuts about version',
  // Việc (lean nav F4, #4794): the two tab names, Cả nhóm and Của tôi, find their screens as well as the old names.
  tasks: 'ca nhom team tasks',
  calendar: 'lich calendar lich hop lich hen agenda schedule thoi khoa bieu',
  messenger: 'tin nhan chat kenh dm thao luan messenger channels',
  myWork: 'cua toi mine my work',
  signTemplates: 'mau tai lieu mau hop dong template templates esign',
  signVerify: 'xac minh tep xac minh pdf kiem tra sha256 chung chi verify esign',
  signSettings: 'chu ky so con dau ca vietqr api key stamp signature certificate esign',
  // CRM (#10657): org-wide Quotes and Sales Orders tabs under Deals.
  quotes: 'bao gia quote quotes proposal',
  salesOrders: 'don ban don hang sales order orders',
  giftCards: 'the qua tang vi tra truoc gift card store credit voucher',
  affiliates: 'ctv koc cong tac vien tiep thi lien ket hoa hong doi soat affiliate commission statement',
  helpCenter: 'tro giup ho tro faq cau hoi thuong gap trung tam tro giup help center knowledge base',
  // Nhân sự (Stage 34 S34-2, #9515): unaccented Vietnamese + English keywords for all 7 HR routes.
  appsHub: 'ung dung app apps catalog kho ung dung bat tat cai dat them go workspace launcher',
  aiFlows: 'tu dong hoa quy trinh luong automation flows workflow trigger',
  employees: 'nhan vien nhan su ho so hop dong thu viec nghi viec employee staff directory hr',
  hrAttendance: 'cham cong ca lam viec tang ca duyet don bang cong attendance shifts overtime timesheet hr',
  recruiting: 'tuyen dung ung vien phong van thu moi tiep nhan recruiting hiring candidates interviews offers hr',
  payroll: 'bang luong ky luong tinh luong phieu luong chi luong payroll salary payslip run hr',
  declarations: 'ke khai bhxh tncn d02 lt 05 kk c12 quyet toan thue declarations social insurance pit hr',
  bankTemplates: 'mau file luong ngan hang chuyen khoan vietqr bank templates salary export hr',
  hrMy: 'cong nhan vien cua toi xin nghi phep phieu luong cham cong ca nhan my hr self service payslips leave',
};

// Every screen of the menus, apps first, for the command palette (Ctrl K searches all of them, whatever the app): the overview, the apps' items, the bell, Settings, and the tabs and inner
// screens that name a `find` label (Sàn, Hộ kinh doanh, Nhắc thu nợ...).
export const ALL_NAV: readonly NavItem[] = [...TOP_ITEMS, ...APPS.flatMap((a) => a.groups.flatMap((g) => g.items)), ...(BELL_ITEM ? [BELL_ITEM] : []), ...ADMIN_ITEMS, ...FIND_ITEMS];

export interface InstalledApp {
  id: AppId;
  // The first screen of the app, where the switcher goes.
  home: NavItem['to'];
  groups: readonly { id: AppGroupId; items: readonly NavItem[] }[];
}

export const VN_ONLY_SHELL_ROUTES: ReadonlySet<string> = new Set([
  '/$slug/vat',
  '/$slug/accounting/fct',
  '/$slug/accounting/form-01-tndn',
  '/$slug/portal-invoices',
  '/$slug/household',
  '/$slug/hr/declarations',
  '/$slug/hr/bank-templates',
]);

export interface ShellVisibility {
  manager: boolean;
  hrMember: boolean;
  showAiConnections: boolean;
  isGlobalPack?: boolean | undefined;
}

export function isShellItemHidden(item: NavItem, visibility: ShellVisibility): boolean {
  if (visibility.isGlobalPack && VN_ONLY_SHELL_ROUTES.has(item.to)) {
    return true;
  }
  return (
    (item.module === 'hr' && (item.label === 'hrMy' ? !visibility.hrMember : !visibility.manager)) ||
    // Ngân sách AI and Kết nối AI are no menu items since lean nav F8 (#4798), but Ctrl K and the tab strip list them as screens: the same rules decide.
    (String(item.label) === 'aiUsage' && !visibility.manager) ||
    (String(item.label) === 'aiConnections' && !visibility.showAiConnections)
  );
}

// Role-filtered apps for the left switcher rail and drawer: recomputes each app's `home` from its first visible item
// so non-manager members land on `/$slug/hr/my` instead of the owner/admin `/$slug/hr/employees` route.
export function visibleApps(apps: readonly InstalledApp[], visibility: ShellVisibility): InstalledApp[] {
  return apps
    .filter((a) => visibility.hrMember || a.id !== 'hr')
    .map((a) => {
      const groups = a.groups
        .map((g) => ({ ...g, items: g.items.filter((i) => !isShellItemHidden(i, visibility)) }))
        .filter((g) => g.items.length > 0);
      return { ...a, home: groups[0]?.items[0]?.to ?? a.home, groups };
    })
    .filter((a) => a.groups.length > 0);
}

// The apps this deployment runs, each with its installed items; an app left with no item is not listed.
export function installedApps(modules: readonly string[]): InstalledApp[] {
  return APPS.flatMap((app) => {
    const groups = app.groups.map((g) => ({ id: g.id, items: installedItems(modules, g.items) })).filter((g) => g.items.length > 0);
    const first = groups[0]?.items[0];
    return first ? [{ id: app.id, home: first.to, groups }] : [];
  });
}

// Screens reached from inside an app rather than from its menu (a route that names its app).
const INNER_SCREENS: ReadonlyMap<string, AppId> = new Map(
  MODULES.flatMap(([, screens]) => screens.routes.flatMap((route) => (route.app ? [[route.path.split('/')[0] as string, route.app as AppId] as const] : []))),
);

// Whole-segment path prefixes mapped to their AppId so multi-segment routes sharing a first segment
// (e.g. `social/inbox` in `crm` vs `social` in `marketing`, #8777) resolve by longest prefix first.
const APP_EXACT_PREFIXES: ReadonlyArray<readonly [string, AppId]> = [
  ...APPS.flatMap((app) => app.groups.flatMap((group) => group.items.map((entry) => [entry.to.slice('/$slug/'.length).toLowerCase(), app.id] as const))),
  ...MODULES.flatMap(([, screens]) =>
    screens.routes.flatMap((route) => {
      if (!route.app) return [];
      const segments = route.path.split('/');
      const paramAt = segments.findIndex((seg) => seg.startsWith('$'));
      const prefix = (paramAt < 0 ? segments : segments.slice(0, paramAt)).join('/').toLowerCase();
      return prefix ? ([[prefix, route.app as AppId] as const]) : [];
    }),
  ),
];

// The app a path (/<slug>/<screen>/...) belongs to, so a deep link opens with its app selected; null for the org's
// own screens (the chart, Settings, the audit log) and for paths outside an org.
export function appOfPath(pathname: string): AppId | null {
  const parsed = parseOrgPathname(pathname);
  const rawScreen = parsed?.segments[0];
  if (!parsed || !rawScreen) return null;
  // The router matches without regard to case, so the shell does too.
  const full = parsed.screen.toLowerCase();
  let best: { prefix: string; app: AppId } | null = null;
  for (const [prefix, app] of APP_EXACT_PREFIXES) {
    if ((full === prefix || full.startsWith(`${prefix}/`)) && (best === null || prefix.length > best.prefix.length)) {
      best = { prefix, app };
    }
  }
  if (best) return best.app;
  const screen = rawScreen.toLowerCase();
  for (const app of APPS) {
    for (const group of app.groups) {
      if (group.items.some((entry) => entry.to.split('/')[2] === screen)) return app.id;
    }
  }
  return INNER_SCREENS.get(screen) ?? null;
}
