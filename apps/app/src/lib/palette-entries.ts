// SPDX-License-Identifier: AGPL-3.0-only
// Pure builders for OrgLayout's Cmd+K recent entries, quick actions, and salary-safe employee search (#4525, #9515).
import type {
  ConversationSummary,
  HrTeamDirectoryMember,
  MessengerChannelView,
  MessengerMessageSearchHit,
} from '@ludy/kernel-contract';
import { LOCALE_NAMES, LOCALES, type Locale } from '../i18n/locale.ts';
import { ALL_NAV, type NavItem, type NavMessage, type ShellVisibility } from './apps.ts';
import { fold, MAX_PALETTE_CONVERSATIONS, MAX_PALETTE_EMPLOYEES, MAX_PALETTE_EXPANDED_RESULTS, type PaletteEntry } from './palette.ts';
import {
  detailSectionKeyForPath,
  filterVisibleRecentItems,
  stripSearchAndHash,
  type RecentItem,
} from './palette-recents.ts';
import { THEMES, type ThemeSetting } from './theme.ts';

const NAV_BY_PATH: ReadonlyMap<string, NavItem> = (() => {
  const map = new Map<string, NavItem>();
  for (const item of ALL_NAV) {
    const path = `/${item.to.slice('/$slug/'.length)}`.toLowerCase();
    if (!map.has(path)) map.set(path, item);
  }
  return map;
})();

const THEME_OPTIONS: readonly ThemeSetting[] = ['light', 'dark', 'system'];

const THEME_KEYWORDS: Readonly<Record<ThemeSetting, string>> = {
  light: 'theme giao dien sang light',
  dark: 'theme giao dien toi dark',
  system: 'theme giao dien theo he thong system',
};

export function buildRecentPaletteEntries({
  items,
  modules,
  visibility,
  tNav,
  onVisit,
}: {
  items: readonly RecentItem[];
  modules: readonly string[];
  visibility: ShellVisibility;
  tNav: (key: NavMessage) => string;
  onVisit: (item: RecentItem) => void;
}): PaletteEntry[] {
  const visible = filterVisibleRecentItems(items, { modules, visibility });
  return visible.map((item) => {
    const cleanPath = stripSearchAndHash(item.path).toLowerCase();
    const isExactScreen = item.kind === 'screen' && item.path.toLowerCase() === cleanPath;
    const navItem = isExactScreen ? NAV_BY_PATH.get(cleanPath) : undefined;
    const label = navItem ? tNav(navItem.label) : item.label;
    const sectionKey = item.kind === 'record' ? detailSectionKeyForPath(cleanPath) : null;
    const detail = item.detail ?? (sectionKey ? tNav(sectionKey) : undefined);
    return {
      id: `recent:${item.id}`,
      group: 'recent',
      label,
      ...(detail ? { detail } : {}),
      run: () => onVisit(item),
    };
  });
}

export type HrQuickActionRole = 'manager' | 'member' | 'none';

export interface HrQuickActionStrings {
  newEmployee: string;
  newEmployeeDetail: string;
  payroll: string;
  payrollDetail: string;
  attendance: string;
  attendanceDetail: string;
  declarations: string;
  declarationsDetail: string;
  bankTemplates: string;
  bankTemplatesDetail: string;
  recruiting: string;
  recruitingDetail: string;
  myHr: string;
  myHrDetail: string;
  myAttendance: string;
  myAttendanceDetail: string;
  myPay: string;
  myPayDetail: string;
}

export interface HrQuickActionHandlers {
  onNewEmployee: () => void;
  onPayroll: () => void;
  onAttendance: () => void;
  onDeclarations: () => void;
  onBankTemplates: () => void;
  onRecruiting: () => void;
  onMyHr: () => void;
  onMyAttendance: () => void;
  onMyPay: () => void;
}

interface HrQuickActionSpec {
  id: string;
  labelKey: keyof HrQuickActionStrings;
  detailKey: keyof HrQuickActionStrings;
  handlerKey: keyof HrQuickActionHandlers;
  keywords: string;
}

const MANAGER_HR_PRIMARY_ACTIONS: readonly HrQuickActionSpec[] = [
  {
    id: 'action:hr-new-employee',
    labelKey: 'newEmployee',
    detailKey: 'newEmployeeDetail',
    handlerKey: 'onNewEmployee',
    keywords: 'them nhan vien moi tao ho so nhan su add new employee hire staff hr',
  },
];

const MANAGER_HR_SECONDARY_ACTIONS: readonly HrQuickActionSpec[] = [
  {
    id: 'action:hr-payroll',
    labelKey: 'payroll',
    detailKey: 'payrollDetail',
    handlerKey: 'onPayroll',
    keywords: 'bang luong ky luong tinh luong monthly payroll salary run hr',
  },
  {
    id: 'action:hr-attendance',
    labelKey: 'attendance',
    detailKey: 'attendanceDetail',
    handlerKey: 'onAttendance',
    keywords: 'cham cong ca lam viec tang ca attendance shifts overtime hr',
  },
  {
    id: 'action:hr-declarations',
    labelKey: 'declarations',
    detailKey: 'declarationsDetail',
    handlerKey: 'onDeclarations',
    keywords: 'ke khai bhxh tncn d02 c12 05 kk hr declarations tax social insurance',
  },
  {
    id: 'action:hr-bank-templates',
    labelKey: 'bankTemplates',
    detailKey: 'bankTemplatesDetail',
    handlerKey: 'onBankTemplates',
    keywords: 'mau file luong ngan hang chuyen khoan vietqr bank salary templates export hr',
  },
  {
    id: 'action:hr-recruiting',
    labelKey: 'recruiting',
    detailKey: 'recruitingDetail',
    handlerKey: 'onRecruiting',
    keywords: 'tuyen dung ung vien phong van thu moi recruiting hiring candidates offers hr',
  },
  {
    id: 'action:hr-my',
    labelKey: 'myHr',
    detailKey: 'myHrDetail',
    handlerKey: 'onMyHr',
    keywords: 'cong nhan vien cua toi nghi phep phieu luong my hr self service',
  },
];

const MEMBER_HR_ACTIONS: readonly HrQuickActionSpec[] = [
  {
    id: 'action:hr-my-attendance',
    labelKey: 'myAttendance',
    detailKey: 'myAttendanceDetail',
    handlerKey: 'onMyAttendance',
    keywords: 'cham cong cua toi xin nghi phep tang ca ca lam viec my attendance leave overtime check in hr',
  },
  {
    id: 'action:hr-my-pay',
    labelKey: 'myPay',
    detailKey: 'myPayDetail',
    handlerKey: 'onMyPay',
    keywords: 'phieu luong cua toi thu nhap quyet toan thue my payslip salary pit hr',
  },
];

function mapHrQuickActions(
  specs: readonly HrQuickActionSpec[],
  strings: HrQuickActionStrings | undefined,
  handlers: Partial<HrQuickActionHandlers> | undefined,
): PaletteEntry[] {
  if (!strings || !handlers) return [];
  return specs.flatMap((spec) => {
    const run = handlers[spec.handlerKey];
    if (!run) return [];
    return [
      {
        id: spec.id,
        group: 'actions' as const,
        label: strings[spec.labelKey],
        detail: strings[spec.detailKey],
        keywords: spec.keywords,
        run,
      },
    ];
  });
}

/** Formats non-sensitive HR directory metadata for palette rows (never salary or sealed PII). */
export function formatEmployeeDirectoryDetail(
  member: Pick<HrTeamDirectoryMember, 'jobTitle' | 'departmentName' | 'workEmail'>,
): string | undefined {
  const parts = [member.jobTitle, member.departmentName, member.workEmail]
    .map((v) => v?.trim() ?? '')
    .filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Formats non-email HR metadata persisted to localStorage recent records (avoids storing workEmail). */
export function formatEmployeeRecentDetail(
  member: Pick<HrTeamDirectoryMember, 'jobTitle' | 'departmentName'>,
): string | undefined {
  const parts = [member.jobTitle, member.departmentName]
    .map((v) => v?.trim() ?? '')
    .filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Builds salary-safe Cmd+K employee quick-search entries capped at 8 active directory rows. */
export function buildEmployeePaletteEntries(
  members: readonly HrTeamDirectoryMember[],
  onSelect: (member: HrTeamDirectoryMember) => void,
): PaletteEntry[] {
  return members.slice(0, MAX_PALETTE_EMPLOYEES).map((member) => {
    const detail = formatEmployeeDirectoryDetail(member);
    return {
      id: `employee:${member.id}`,
      group: 'employees' as const,
      label: member.displayName,
      ...(detail ? { detail } : {}),
      run: () => onSelect(member),
    };
  });
}

export const MAX_PALETTE_MESSENGER_CHANNELS = 6;

export interface MessengerPaletteStrings {
  channel: string;
  dm: string;
  objectThread: string;
  threadReply: string;
}

function formatMessengerChannelLabel(channel: Pick<MessengerChannelView, 'kind' | 'name'>): string {
  if (channel.kind === 'dm') return channel.name;
  return `${channel.kind === 'private' ? '🔒 ' : '#'}${channel.name}`;
}

/** Builds local Cmd+K Messenger channel/DM entries matching the typed query (Vietnamese accent-insensitive). */
export function buildMessengerChannelPaletteEntries({
  channels,
  query,
  strings,
  onSelect,
}: {
  channels: readonly MessengerChannelView[];
  query: string;
  strings: Pick<MessengerPaletteStrings, 'channel' | 'dm' | 'objectThread'>;
  onSelect: (channel: MessengerChannelView) => void;
}): PaletteEntry[] {
  const foldedQuery = fold(query.trim());
  const words = foldedQuery.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const matches: Array<{ channel: MessengerChannelView; score: number; index: number }> = [];
  for (let index = 0; index < channels.length; index += 1) {
    const channel = channels[index]!;
    if (channel.archivedAt !== null) continue;
    const foldedName = fold(channel.name);
    const haystack = fold(`${channel.name} ${channel.slug ?? ''} ${channel.description}`);
    if (!words.every((w) => haystack.includes(w))) continue;
    const score = foldedName.startsWith(foldedQuery) ? 0 : foldedName.includes(foldedQuery) ? 1 : 2;
    matches.push({ channel, score, index });
  }

  matches.sort((a, b) => a.score - b.score || a.index - b.index);

  return matches.slice(0, MAX_PALETTE_MESSENGER_CHANNELS).map(({ channel }) => {
    const typeLabel =
      channel.kind === 'dm'
        ? strings.dm
        : channel.objectType !== null && channel.objectId !== null
          ? strings.objectThread
          : strings.channel;
    const description = channel.description.trim();
    const detail = description ? `${typeLabel} · ${description}` : typeLabel;
    const badge =
      channel.unreadCount > 0 ? (channel.unreadCount > 99 ? '99+' : String(channel.unreadCount)) : undefined;
    return {
      id: `messenger-channel:${channel.id}`,
      group: 'messengerChannels' as const,
      label: formatMessengerChannelLabel(channel),
      detail,
      ...(badge ? { badge } : {}),
      run: () => onSelect(channel),
    };
  });
}

/** Builds Cmd+K Messenger message hits returned by server search (`messenger.message.search`). */
export function buildMessengerMessagePaletteEntries({
  hits,
  strings,
  formatDate,
  onSelect,
}: {
  hits: readonly MessengerMessageSearchHit[];
  strings: Pick<MessengerPaletteStrings, 'threadReply'>;
  formatDate: (iso: string) => string;
  onSelect: (hit: MessengerMessageSearchHit) => void;
}): PaletteEntry[] {
  return hits.map((hit) => {
    const channelLabel =
      hit.channelKind === 'dm'
        ? hit.channelName
        : `${hit.channelKind === 'private' ? '🔒 ' : '#'}${hit.channelName}`;
    const detailParts = [
      channelLabel,
      hit.parentMessageId ? strings.threadReply : null,
      formatDate(hit.createdAt),
    ].filter((part): part is string => Boolean(part));
    return {
      id: `messenger-message:${hit.messageId}`,
      group: 'messengerMessages' as const,
      label: hit.excerpt,
      detail: detailParts.join(' · '),
      run: () => onSelect(hit),
    };
  });
}

export interface ConversationPaletteStrings {
  statusNew: string;
  statusPending: string;
  statusResolved: string;
  unknownCustomer: (tail: string) => string;
}

/** Builds Cmd+K CRM Inbox conversation hits returned by server search (`conversations.list`). */
export function buildConversationPaletteEntries({
  conversations,
  strings,
  formatDate,
  onSelect,
  searchAll,
}: {
  conversations: readonly ConversationSummary[];
  strings: ConversationPaletteStrings;
  formatDate: (iso: string) => string;
  onSelect: (conversation: ConversationSummary) => void;
  searchAll?:
    | {
        query: string;
        label: string;
        detail: string;
        onSelect: () => void;
      }
    | undefined;
}): PaletteEntry[] {
  const entries: PaletteEntry[] = conversations.slice(0, MAX_PALETTE_CONVERSATIONS).map((conv) => {
    const label =
      conv.contact.partyName?.trim() ||
      conv.contact.displayName?.trim() ||
      strings.unknownCustomer(conv.contact.idTail);
    const statusLabel =
      conv.status === 'new'
        ? strings.statusNew
        : conv.status === 'pending'
          ? strings.statusPending
          : strings.statusResolved;
    const preview = conv.preview.trim();
    const detailParts = [
      conv.channel.displayName,
      statusLabel,
      preview || null,
      conv.lastMessageAt ? formatDate(conv.lastMessageAt) : null,
    ].filter((part): part is string => Boolean(part));
    return {
      id: `conversation:${conv.id}`,
      group: 'conversations' as const,
      label,
      detail: detailParts.join(' · '),
      run: () => onSelect(conv),
    };
  });
  if (searchAll && searchAll.query.trim().length > 0) {
    entries.push({
      id: 'conversation:search-all',
      group: 'conversations',
      label: searchAll.label,
      detail: searchAll.detail,
      run: () => searchAll.onSelect(),
    });
  }
  return entries;
}

export interface QuickActionPaletteStrings {
  newTask: string;
  quickCapturePalette: string;
  tasksLabel: string;
  askNotesVy?: string | undefined;
  askNotesVyDetail?: string | undefined;
  hr?: HrQuickActionStrings | undefined;
  switchThemeAction: string;
  switchOrgAction: string;
  currentChoice: string;
  switchOrg: (name: string) => string;
  switchLocale: (name: string) => string;
  addOrg: string;
  themeName: (theme: ThemeSetting) => string;
  signOut: string;
}

export function buildQuickActionEntries({
  slug,
  orgs,
  currentOrgName,
  locale,
  theme,
  canQuickCapture,
  canCreateTeamTask,
  canAskNotesVy = false,
  hrRole = 'none',
  strings,
  onQuickCapture,
  onNewTeamTask,
  onAskNotesVy,
  hrHandlers,
  onSwitchOrg,
  onAddOrg,
  onSetLocale,
  onSetTheme,
  onSignOut,
}: {
  slug: string;
  orgs: readonly { orgId: string; slug: string; name: string }[];
  currentOrgName: string | undefined;
  locale: Locale;
  theme: ThemeSetting;
  canQuickCapture: boolean;
  canCreateTeamTask: boolean;
  canAskNotesVy?: boolean | undefined;
  hrRole?: HrQuickActionRole | undefined;
  strings: QuickActionPaletteStrings;
  onQuickCapture: () => void;
  onNewTeamTask: () => void;
  onAskNotesVy?: (() => void) | undefined;
  hrHandlers?: Partial<HrQuickActionHandlers> | undefined;
  onSwitchOrg: (orgSlug: string) => void;
  onAddOrg: () => void;
  onSetLocale: (locale: Locale) => void;
  onSetTheme: (theme: ThemeSetting) => void;
  onSignOut: () => void;
}): PaletteEntry[] {
  const otherOrgs = orgs.filter((o) => o.slug !== slug);
  const directOrgEntries: PaletteEntry[] = otherOrgs.map((o) => ({
    id: `org:${o.slug}`,
    group: 'orgs',
    label: strings.switchOrg(o.name),
    keywords: o.slug,
    run: () => onSwitchOrg(o.slug),
  }));

  const newTaskEntry: PaletteEntry[] = canQuickCapture
    ? [
        {
          id: 'action:new-task',
          group: 'actions',
          label: strings.newTask,
          detail: strings.quickCapturePalette,
          badge: 'Alt+Q',
          keywords: 'tao viec moi them nhanh viec can lam new task todo quick capture add task alt q',
          run: onQuickCapture,
        },
      ]
    : canCreateTeamTask
      ? [
          {
            id: 'action:new-task',
            group: 'actions',
            label: strings.newTask,
            detail: strings.tasksLabel,
            keywords: 'tao viec moi giao viec moi new task add task team tasks',
            run: onNewTeamTask,
          },
        ]
      : [];

  const switchThemeEntry: PaletteEntry = {
    id: 'action:switch-theme',
    group: 'actions',
    label: strings.switchThemeAction,
    badge: strings.themeName(theme),
    keywords: 'doi giao dien switch theme giao dien sang toi theo he thong light dark system appearance',
    run: () => {
      const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length] ?? 'light';
      onSetTheme(next);
    },
    children: THEME_OPTIONS.map((th) => ({
      id: `theme:${th}`,
      group: 'actions',
      label: strings.themeName(th),
      ...(th === theme ? { badge: strings.currentChoice } : {}),
      keywords: THEME_KEYWORDS[th],
      run: () => onSetTheme(th),
    })),
  };

  const orgSubmenuChildren: PaletteEntry[] = [
    ...otherOrgs.map((o) => ({
      id: `switch-org:${o.slug}`,
      group: 'orgs' as const,
      label: o.name,
      keywords: o.slug,
      run: () => onSwitchOrg(o.slug),
    })),
    {
      id: 'switch-org:add',
      group: 'orgs' as const,
      label: strings.addOrg,
      keywords: 'add organization new org onboarding them to chuc tao doanh nghiep',
      run: onAddOrg,
    },
  ];

  const switchOrgEntry: PaletteEntry = {
    id: 'action:switch-org',
    group: 'actions',
    label: strings.switchOrgAction,
    ...(currentOrgName ? { badge: currentOrgName } : {}),
    keywords: 'doi to chuc switch organization org doanh nghiep cong ty them to chuc add organization',
    run: () => {
      if (otherOrgs[0]) onSwitchOrg(otherOrgs[0].slug);
      else onAddOrg();
    },
    children: orgSubmenuChildren,
  };

  const localeEntries: PaletteEntry[] = LOCALES.filter((l) => l !== locale).map((l) => ({
    id: `locale:${l}`,
    group: 'actions',
    label: strings.switchLocale(LOCALE_NAMES[l]),
    keywords: 'language ngon ngu doi ngon ngu switch language',
    run: () => onSetLocale(l),
  }));

  const signOutEntry: PaletteEntry = {
    id: 'sign-out',
    group: 'actions',
    label: strings.signOut,
    keywords: 'dang xuat sign out logout',
    run: onSignOut,
  };

  const askNotesVyEntry: PaletteEntry[] =
    canAskNotesVy && strings.askNotesVy && onAskNotesVy
      ? [
          {
            id: 'action:notes-ask-vy',
            group: 'actions',
            label: strings.askNotesVy,
            ...(strings.askNotesVyDetail ? { detail: strings.askNotesVyDetail } : {}),
            keywords: 'hoi vy ghi chu ask vy knowledge base qa tim kiem wiki notes',
            run: onAskNotesVy,
          },
        ]
      : [];

  const hrPrimaryEntries =
    hrRole === 'manager'
      ? mapHrQuickActions(MANAGER_HR_PRIMARY_ACTIONS, strings.hr, hrHandlers)
      : hrRole === 'member'
        ? mapHrQuickActions(MEMBER_HR_ACTIONS, strings.hr, hrHandlers)
        : [];

  const hrSecondaryEntries =
    hrRole === 'manager' ? mapHrQuickActions(MANAGER_HR_SECONDARY_ACTIONS, strings.hr, hrHandlers) : [];

  return [
    ...directOrgEntries,
    ...newTaskEntry,
    ...askNotesVyEntry,
    ...hrPrimaryEntries,
    switchThemeEntry,
    switchOrgEntry,
    ...localeEntries,
    signOutEntry,
    ...hrSecondaryEntries,
  ];
}

// Expanded Cmd+K search builders (#13835): CRM deals & contacts/companies, Projects, Tasks, eSign envelopes, and Calendar events.

export interface PaletteDealItem {
  id: string;
  title: string;
  partyName: string;
  amount: string;
  currency: string;
  stageKind: string;
}

export function buildDealPaletteEntries({
  deals,
  formatMoney,
  stageLabel,
  onSelect,
}: {
  deals: readonly PaletteDealItem[];
  formatMoney: (amount: string, currency: string) => string;
  stageLabel?: (stageKind: string) => string | undefined;
  onSelect: (deal: PaletteDealItem) => void;
}): PaletteEntry[] {
  return deals.slice(0, MAX_PALETTE_EXPANDED_RESULTS).map((deal) => {
    const amountText = deal.amount ? formatMoney(deal.amount, deal.currency) : '';
    const detail = [deal.partyName.trim(), amountText].filter(Boolean).join(' · ');
    const badge = stageLabel?.(deal.stageKind);
    return {
      id: `deal:${deal.id}`,
      group: 'deals' as const,
      label: deal.title,
      ...(detail ? { detail } : {}),
      ...(badge ? { badge } : {}),
      run: () => onSelect(deal),
    };
  });
}

export interface PaletteContactItem {
  id: string;
  kind: 'organization' | 'person';
  name: string;
  company: { id: string; name: string } | null;
  email: string | null;
  phone: string | null;
  taxCode: string | null;
}

export function buildContactPaletteEntries({
  contacts,
  kindLabel,
  onSelect,
}: {
  contacts: readonly PaletteContactItem[];
  kindLabel: (kind: 'organization' | 'person') => string;
  onSelect: (contact: PaletteContactItem) => void;
}): PaletteEntry[] {
  return contacts.slice(0, MAX_PALETTE_EXPANDED_RESULTS).map((contact) => {
    const detailParts = [
      contact.kind === 'person' ? contact.company?.name?.trim() : null,
      contact.taxCode?.trim() || contact.email?.trim() || contact.phone?.trim() || null,
    ].filter((part): part is string => Boolean(part));
    return {
      id: `contact:${contact.id}`,
      group: 'contacts' as const,
      label: contact.name,
      ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
      badge: kindLabel(contact.kind),
      run: () => onSelect(contact),
    };
  });
}

export interface PaletteProjectItem {
  id: string;
  name: string;
  status: string;
  ownerName: string | null;
}

export function buildProjectPaletteEntries({
  projects,
  query,
  statusLabel,
  onSelect,
}: {
  projects: readonly PaletteProjectItem[];
  query: string;
  statusLabel?: (status: string) => string | undefined;
  onSelect: (project: PaletteProjectItem) => void;
}): PaletteEntry[] {
  const foldedQuery = fold(query.trim());
  const words = foldedQuery.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const matches: Array<{ project: PaletteProjectItem; score: number; index: number }> = [];
  for (let index = 0; index < projects.length; index += 1) {
    const project = projects[index]!;
    const foldedName = fold(project.name);
    const haystack = fold(`${project.name} ${project.ownerName ?? ''}`);
    if (!words.every((w) => haystack.includes(w))) continue;
    const score = foldedName.startsWith(foldedQuery) ? 0 : foldedName.includes(foldedQuery) ? 1 : 2;
    matches.push({ project, score, index });
  }

  matches.sort((a, b) => a.score - b.score || a.index - b.index);
  return matches.slice(0, MAX_PALETTE_EXPANDED_RESULTS).map(({ project }) => {
    const badge = statusLabel?.(project.status);
    return {
      id: `project:${project.id}`,
      group: 'projects' as const,
      label: project.name,
      ...(project.ownerName?.trim() ? { detail: project.ownerName.trim() } : {}),
      ...(badge ? { badge } : {}),
      run: () => onSelect(project),
    };
  });
}

export interface PaletteTaskItem {
  id: string;
  title: string;
  status: string;
  due: string | null;
}

export function buildTaskPaletteEntries({
  tasks,
  formatDate,
  statusLabel,
  onSelect,
}: {
  tasks: readonly PaletteTaskItem[];
  formatDate: (iso: string) => string;
  statusLabel?: (status: string) => string | undefined;
  onSelect: (task: PaletteTaskItem) => void;
}): PaletteEntry[] {
  return tasks.slice(0, MAX_PALETTE_EXPANDED_RESULTS).map((task) => {
    const detail = task.due ? formatDate(task.due) : undefined;
    const badge = statusLabel?.(task.status);
    return {
      id: `task:${task.id}`,
      group: 'tasks' as const,
      label: task.title,
      ...(detail ? { detail } : {}),
      ...(badge ? { badge } : {}),
      run: () => onSelect(task),
    };
  });
}

export interface PaletteSignEnvelopeItem {
  id: string;
  title: string;
  status: string;
  certificateCode: string | null;
  updatedAt: string;
}

export function buildSignEnvelopePaletteEntries({
  envelopes,
  formatDate,
  statusLabel,
  onSelect,
}: {
  envelopes: readonly PaletteSignEnvelopeItem[];
  formatDate: (iso: string) => string;
  statusLabel?: (status: string) => string | undefined;
  onSelect: (envelope: PaletteSignEnvelopeItem) => void;
}): PaletteEntry[] {
  return envelopes.slice(0, MAX_PALETTE_EXPANDED_RESULTS).map((env) => {
    const detailParts = [env.certificateCode?.trim() || null, env.updatedAt ? formatDate(env.updatedAt) : null].filter(
      (part): part is string => Boolean(part),
    );
    const badge = statusLabel?.(env.status);
    return {
      id: `sign-envelope:${env.id}`,
      group: 'signEnvelopes' as const,
      label: env.title,
      ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
      ...(badge ? { badge } : {}),
      run: () => onSelect(env),
    };
  });
}

export interface PaletteCalendarEventItem {
  id: string;
  title: string;
  startsAt: string;
  allDay: boolean;
  timeZone: string;
}

export function localYmdFromIso(iso: string, timeZone: string): string | undefined {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    return y && m && d ? `${y}-${m}-${d}` : undefined;
  } catch {
    return iso.slice(0, 10);
  }
}

export function buildCalendarEventPaletteEntries({
  events,
  query,
  timeZone,
  allDayLabel,
  formatDate,
  onSelect,
}: {
  events: readonly PaletteCalendarEventItem[];
  query: string;
  timeZone: string;
  allDayLabel: string;
  formatDate: (iso: string) => string;
  onSelect: (event: PaletteCalendarEventItem, dateYmd: string | undefined) => void;
}): PaletteEntry[] {
  const foldedQuery = fold(query.trim());
  const words = foldedQuery.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const matches: Array<{ event: PaletteCalendarEventItem; score: number; index: number }> = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const foldedTitle = fold(event.title);
    if (!words.every((w) => foldedTitle.includes(w))) continue;
    const score = foldedTitle.startsWith(foldedQuery) ? 0 : foldedTitle.includes(foldedQuery) ? 1 : 2;
    matches.push({ event, score, index });
  }

  matches.sort((a, b) => a.score - b.score || a.index - b.index);
  return matches.slice(0, MAX_PALETTE_EXPANDED_RESULTS).map(({ event }) => {
    // Always use the viewer's timezone so both the label and `?view=day&date=` match CalendarPage layout.
    const dateYmd = localYmdFromIso(event.startsAt, timeZone);
    const detailParts = [formatDate(dateYmd ?? event.startsAt), event.allDay ? allDayLabel : null].filter(
      (part): part is string => Boolean(part),
    );
    return {
      id: `calendar-event:${event.id}`,
      group: 'calendarEvents' as const,
      label: event.title,
      ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
      run: () => onSelect(event, dateYmd),
    };
  });
}
