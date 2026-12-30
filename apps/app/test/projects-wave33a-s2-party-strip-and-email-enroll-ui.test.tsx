// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33A Slice 2 (#10441): SSR & interactive FakeDomNode UI tests for:
//   - Customer 360 Projects Strip (ContactProjectsStrip): deployment/org module gating (0 RPCs when OFF),
//     client-safe delivery fields + badges + vySlot, silent hide on MODULE_OFF/FORBIDDEN, org/cache-epoch fencing,
//     and integration inside CS Inbox (ContactPanel) and CRM Contact/Company Detail Sheet (ContactsPage).
//   - Post-Handover Email Sequence Enrollment (ProjectHandoverEmailEnrollCard + ProjectHandoverPackDrawer):
//     lazy fetch gated by canWrite && !isArchived && emailEnabled, default Double Opt-In via clientForOrg.email.contactInvite,
//     optional direct human-attested opt-in disclosure with unchecked Checkbox + basis + origin + Escape focus return
//     calling email.changeSubscription or email.createContact, all 6 ineligibleReason blocks, fresh UUID per submit,
//     stale-response org/epoch fencing, and VI/EN i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_HANDOVER_EMAIL_INELIGIBLE_REASONS,
  type Contact,
  type ConversationDetail,
  type ProjectByPartyItem,
  type ProjectByPartyResult,
  type ProjectHandoverEmailEnrollOptionsResult,
  type ProjectHandoverEmailIneligibleReason,
  type ProjectHandoverEmailSequenceOption,
  type ProjectHandoverPack,
  type ProjectHandoverPackListResult,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_ID = '01900000-0000-7000-8000-000000001001';
const ORG_PARTY_ID = '01900000-0000-7000-8000-000000001002';
const PROJECT_1_ID = '01900000-0000-7000-8000-000000002001';
const PROJECT_2_ID = '01900000-0000-7000-8000-000000002002';
const PACK_1_ID = '01900000-0000-7000-8000-000000003001';
const CONTACT_POINT_ID = '01900000-0000-7000-8000-000000004001';
const TOPIC_1_ID = '01900000-0000-7000-8000-000000005001';
const TOPIC_2_ID = '01900000-0000-7000-8000-000000005002';
const SEQ_1_ID = '01900000-0000-7000-8000-000000006001';
const SEQ_2_ID = '01900000-0000-7000-8000-000000006002';
const CONV_1_ID = '01900000-0000-7000-8000-000000007001';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'acme' as string | null,
  routeSlug: 'acme',
  routeSearch: {} as { c?: string; tab?: string },
  modules: ['crm', 'projects', 'email', 'social'] as string[],
  orgApps: [
    { id: 'crm', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'email', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'social', deployment: true, entitled: true, enabled: true, effective: true },
  ] as Array<{ id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean }>,
  executedQueries: [] as Array<{ path: string; input: unknown }>,
  clientForOrgCalls: [] as Array<{ org: string; path: string; input: unknown }>,
  byPartyResult: null as ProjectByPartyResult | null,
  byPartyError: null as unknown,
  byPartyPending: null as {
    promise: Promise<ProjectByPartyResult>;
    resolve: (v: ProjectByPartyResult) => void;
    reject: (e: unknown) => void;
  } | null,
  enrollOptionsResult: null as ProjectHandoverEmailEnrollOptionsResult | null,
  enrollOptionsError: null as unknown,
  invitePending: null as {
    promise: Promise<unknown>;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  } | null,
  inviteResultStatus: 'pending' as 'pending' | 'already_subscribed' | 'suppressed',
  directPending: null as {
    promise: Promise<unknown>;
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  } | null,
  contactDetail: null as Contact | null,
  conversationDetail: null as ConversationDetail | null,
  toasts: [] as Array<{ text: string; tone?: string }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: false,
    modules: state.modules,
    channels: { oauth: [], sandbox: false },
  }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (text: string, tone?: string) => {
    state.toasts.push({ text, ...(tone ? { tone } : {}) });
  },
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
}));

vi.mock('../src/lib/use-document-visible.ts', () => ({
  useDocumentVisible: () => true,
}));

vi.mock('../src/components/contact-deals.tsx', () => ({
  ContactDeals: () => createElement('div', { 'data-testid': 'stub-contact-deals' }),
}));

vi.mock('../src/components/add-contact-panel.tsx', () => ({ AddContactPanel: () => null }));
vi.mock('../src/components/deal-create-dialog.tsx', () => ({ CreateDealDialog: () => null }));
vi.mock('../src/components/view-tabs.tsx', () => ({ ViewTabs: () => null }));
vi.mock('../src/components/company-link.tsx', () => ({ CompanyPeople: () => null, PersonCompany: () => null }));
vi.mock('../src/components/contact-attention.tsx', () => ({ ContactAttention: () => null }));
vi.mock('../src/components/company-dossier-panel.tsx', () => ({ CompanyDossierPanel: () => null }));
vi.mock('../src/components/contact-profile-suggestions.tsx', () => ({ ContactProfileSuggestions: () => null }));
vi.mock('../src/components/deal-activity-timeline.tsx', () => ({ DealActivityTimeline: () => null }));
vi.mock('../src/components/linked-meetings.tsx', () => ({
  LinkedMeetings: () => null,
  meetingsInstalled: () => false,
}));
vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));
vi.mock('../src/components/party-edit.tsx', () => ({
  DuplicateHints: () => null,
  EditParty: () => null,
  MergeParty: () => null,
  PartyDuplicates: () => null,
}));
vi.mock('../src/components/conversation-tasks.tsx', () => ({ ConversationTasks: () => null }));
vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({ RoadmapSignalModal: () => null }));
vi.mock('../src/components/conversation-erase.tsx', () => ({ PersonalDataSection: () => null }));
vi.mock('../src/components/meeting-ask-customer.tsx', () => ({ MeetingAskThread: () => null }));
vi.mock('../src/components/followup-draft.tsx', () => ({ FollowupReplyInsert: () => null }));
vi.mock('../src/components/quote-send.tsx', () => ({ QuoteReplyInsert: () => null }));
vi.mock('../src/components/order-settlement-chip.tsx', () => ({
  canShowVerifiedSettlement: () => false,
  ContactOrderSettlementSection: () => null,
}));
vi.mock('../src/components/projects/project-handover-vy-bar.tsx', () => ({
  ProjectHandoverVyBar: () => null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: state.routeSlug, contactId: PARTY_ID, companyId: ORG_PARTY_ID }),
  useSearch: () => state.routeSearch,
  useNavigate: () => () => Promise.resolve(),
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
  } & Record<string, unknown>) => {
    const href = (to ?? '').replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return createElement('a', { href, ...rest }, children);
  },
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Dialog: (p: { open?: boolean; children?: ReactNode }) =>
      p.open === false ? null : createElement('div', null, p.children),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
    DialogClose: pass('button'),
    DialogTrigger: pass('button'),
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Sheet: (p: { open?: boolean; children?: ReactNode }) =>
      p.open === false ? null : createElement('div', null, p.children),
    SheetBody: pass('div'),
    SheetClose: pass('button'),
    SheetContent: pass('div'),
    SheetDescription: pass('p'),
    SheetFooter: pass('div'),
    SheetHeader: pass('div'),
    SheetTitle: pass('h2'),
  };
});

vi.mock('@ludy/ui/components/tabs', () => ({
  Tabs: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TabsList: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'tablist' }, children),
  TabsTrigger: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement(
      'button',
      typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
      children,
    ),
  TabsContent: ({ children, value }: { children?: ReactNode; value?: string }) =>
    createElement('div', { 'data-tab-content': value }, children),
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  } & Record<string, unknown>) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': Boolean(checked),
      disabled: Boolean(disabled),
      onClick: () => {
        if (!disabled) onCheckedChange?.(!checked);
      },
      ...rest,
    }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[], pinnedOrg?: string): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.executedQueries.push({ path: joined, input: args?.input });
              if (joined === 'org.apps') {
                return { apps: state.orgApps, version: 1, canChange: true };
              }
              if (joined === 'org.get') {
                return { role: 'owner', members: [], conversationAddress: null };
              }
              if (joined === 'me.get') {
                return { userId: 'u1', orgs: [{ slug: state.routeSlug, role: 'owner' }] };
              }
              if (joined === 'projects.byParty') {
                if (state.byPartyPending) {
                  const p = state.byPartyPending;
                  state.byPartyPending = null;
                  return p.promise;
                }
                if (state.byPartyError) {
                  throw state.byPartyError;
                }
                return state.byPartyResult;
              }
              if (joined === 'projects.handoverPack.emailEnrollOptions') {
                if (state.enrollOptionsError) {
                  throw state.enrollOptionsError;
                }
                return state.enrollOptionsResult;
              }
              if (joined === 'crm.contacts.get') {
                return state.contactDetail;
              }
              if (joined === 'crm.contacts.hygiene') {
                return null;
              }
              if (joined === 'crm.contacts.conversations') {
                return [];
              }
              if (joined === 'crm.contacts.timeline') {
                return { events: [] };
              }
              if (joined === 'conversations.get') {
                return state.conversationDetail;
              }
              if (joined === 'conversations.tasks') {
                return { tasks: [] };
              }
              return {};
            },
          });
        }
        if (prop === 'infiniteOptions') {
          return (args?: { input?: (cursor: string | undefined) => unknown }) => ({
            queryKey: [...path, 'infinite', args?.input?.(undefined) ?? {}],
            initialPageParam: undefined as string | undefined,
            getNextPageParam: () => undefined,
            queryFn: async () => ({ items: [], next: null }),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: async () => ({}),
          });
        }
        if (prop === 'key') return () => path;
        return makeProxy([...path, prop], pinnedOrg);
      },
      apply: async (_t, _thisArg, args: unknown[]) => {
        const joined = path.join('.');
        if (pinnedOrg) {
          state.clientForOrgCalls.push({ org: pinnedOrg, path: joined, input: args[0] });
        }
        if (joined === 'email.contactInvite') {
          if (state.invitePending) {
            const pending = state.invitePending;
            state.invitePending = null;
            return pending.promise;
          }
          const payload = args[0] as { partyId: string; topicId: string };
          return {
            partyId: payload.partyId,
            contactPointId: CONTACT_POINT_ID,
            topicId: payload.topicId,
            status: state.inviteResultStatus,
            queued: state.inviteResultStatus === 'pending',
          };
        }
        if (joined === 'email.changeSubscription') {
          if (state.directPending) {
            const pending = state.directPending;
            state.directPending = null;
            return pending.promise;
          }
          const payload = args[0] as { contactPointId: string; topicId: string };
          return {
            id: '01900000-0000-7000-8000-000000009001',
            topicId: payload.topicId,
            topicName: 'Chăm sóc sau bàn giao',
            status: 'subscribed',
            latestEventId: '01900000-0000-7000-8000-000000009002',
            updatedAt: '2026-12-20T01:00:00.000Z',
          };
        }
        if (joined === 'email.createContact') {
          if (state.directPending) {
            const pending = state.directPending;
            state.directPending = null;
            return pending.promise;
          }
          const payload = args[0] as { partyId?: string; name?: string; email: string };
          return {
            id: CONTACT_POINT_ID,
            partyId: payload.partyId ?? PARTY_ID,
            partyName: payload.name ?? 'Khách hàng',
            kind: 'email',
            valueNorm: payload.email.toLowerCase(),
            sourceTrust: 'user',
            verifiedAt: null,
            erasedAt: null,
            suppressed: false,
            suppressionScope: null,
            suppressionReason: null,
            subscriptions: [],
            createdAt: '2026-12-20T01:00:00.000Z',
            updatedAt: '2026-12-20T01:00:00.000Z',
          };
        }
        return {};
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    clientForOrg: (org: string) => makeProxy([], org),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) =>
      typeof (e as { message?: unknown } | null)?.message === 'string'
        ? (e as { message: string }).message
        : String(e),
    getCurrentOrg: () => state.currentOrg,
    isStepUpRequired: () => false,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ContactProjectsStrip, isSilentProjectsStripError } = await import(
  '../src/components/projects/contact-projects-strip.tsx'
);
const {
  ProjectHandoverEmailEnrollCard,
  resolveHandoverEmailIneligibleReason,
} = await import('../src/components/projects/project-handover-email-enroll-card.tsx');
const { ProjectHandoverPackDrawer } = await import(
  '../src/components/projects/project-handover-pack-drawer.tsx'
);
const { ContactPanel } = await import('../src/components/conversation-contact-panel.tsx');
const { CompanyDetailPage } = await import('../src/routes/company-detail.tsx');
const { ContactDetailPage } = await import('../src/routes/contact-detail.tsx');

function makeProjectItem(over: Partial<ProjectByPartyItem> = {}): ProjectByPartyItem {
  return {
    id: PROJECT_1_ID,
    name: 'Triển khai Website Bán hàng',
    status: 'active',
    visibility: 'org',
    healthStatus: 'on_track',
    startOn: '2026-11-01',
    targetOn: '2026-12-30',
    nextDueOn: '2026-12-22',
    isOverdue: false,
    progressPct: 68,
    taskCount: 10,
    openTaskCount: 3,
    doneTaskCount: 7,
    overdueTaskCount: 0,
    milestoneCount: 3,
    completedMilestoneCount: 2,
    hasLivePortal: true,
    livePortalLinkCount: 1,
    pendingPortalDocCount: 2,
    awaitingReviewPortalDocCount: 0,
    overduePortalDocCount: 0,
    pendingDeliverableApprovalCount: 1,
    changesRequestedDeliverableCount: 0,
    handoverStatus: 'approved',
    handoverCompleted: false,
    latestHandoverPackId: PACK_1_ID,
    updatedAt: '2026-12-19T10:00:00.000Z',
    ...over,
  };
}

function makeByPartyResult(
  partyId = PARTY_ID,
  projects: ProjectByPartyItem[] = [makeProjectItem()],
  over: Partial<ProjectByPartyResult> = {},
): ProjectByPartyResult {
  return {
    partyId,
    totalVisible: projects.length,
    truncated: false,
    counts: {
      active: projects.filter((p) => p.status === 'active').length,
      onHold: projects.filter((p) => p.status === 'on_hold').length,
      done: projects.filter((p) => p.status === 'done').length,
      archived: projects.filter((p) => p.status === 'archived').length,
    },
    projects,
    ...over,
  };
}

function makeSequenceOption(
  over: Partial<ProjectHandoverEmailSequenceOption> = {},
): ProjectHandoverEmailSequenceOption {
  return {
    sequenceId: SEQ_1_ID,
    sequenceName: 'Chăm sóc 30 ngày sau bàn giao',
    topicId: TOPIC_1_ID,
    topicName: 'Chăm sóc sau bàn giao',
    stepCount: 3,
    stopOnReply: true,
    stopOnUnsubscribe: true,
    subscriptionStatus: null,
    eligible: true,
    ineligibleReason: null,
    recommendedAction: {
      command: 'email.contact.invite',
      rpcProcedure: 'email.contactInvite',
      mode: 'double_opt_in',
      params: { partyId: PARTY_ID, topicId: TOPIC_1_ID },
    },
    attestedOptInAction: {
      command: 'email.subscription.change',
      rpcProcedure: 'email.changeSubscription',
      mode: 'human_attested_opt_in',
      params: {
        contactPointId: CONTACT_POINT_ID,
        topicId: TOPIC_1_ID,
        action: 'opt_in',
        basis: 'in_person',
      },
    },
    ...over,
  };
}

function makeEnrollOptions(
  over: Partial<ProjectHandoverEmailEnrollOptionsResult> = {},
): ProjectHandoverEmailEnrollOptionsResult {
  return {
    projectId: PROJECT_1_ID,
    emailEnabled: true,
    contact: {
      partyId: PARTY_ID,
      partyName: 'Công ty TNHH Bình Minh',
      contactPointId: CONTACT_POINT_ID,
      email: 'khachhang@example.com',
      erased: false,
      suppressed: false,
      suppressionScope: null,
      suppressionReason: null,
    },
    sequences: [makeSequenceOption()],
    ...over,
  };
}

function makeHandoverPack(): ProjectHandoverPack {
  return {
    id: PACK_1_ID,
    projectId: PROJECT_1_ID,
    kind: 'completion',
    status: 'approved',
    clientSummaryMd: '# Gói bàn giao hoàn tất\n\nĐã hoàn thành toàn bộ hạng mục.',
    retroWhatWentWell: 'Phối hợp nhịp nhàng.',
    retroWhatToImprove: '',
    retroActionItems: [],
    snapshot: {
      generatedAt: '2026-12-19T10:00:00.000Z',
      kind: 'completion',
      project: {
        id: PROJECT_1_ID,
        name: 'Triển khai Website Bán hàng',
        status: 'done',
        billingMode: 'fixed_fee',
        startOn: '2026-11-01',
        targetOn: '2026-12-19',
      },
      milestones: [],
      hours: {
        totalLoggedHours: '42.00',
        billableHours: '40.00',
        nonBillableHours: '2.00',
        budgetHours: '50.00',
        hoursRemaining: '10.00',
        hoursUtilizationPct: '80.00',
      },
      budget: null,
      retainer: null,
      portal: {
        activeLinkId: null,
        activeLinkLabel: null,
        deliverableCount: 2,
        approvalRequiredCount: 2,
        approvedDeliverableCount: 2,
        changesRequestedCount: 0,
        deliverables: [],
      },
      internalMargin: null,
    },
    savedWikiNoteId: null,
    portalUpdateId: null,
    approvedBy: '01900000-0000-7000-8000-000000000010',
    approvedByName: 'Trần Quản Lý',
    approvedAt: '2026-12-19T12:00:00.000Z',
    createdBy: '01900000-0000-7000-8000-000000000010',
    createdByName: 'Trần Quản Lý',
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T12:00:00.000Z',
  };
}

function makeContact(kind: 'person' | 'organization', id: string): Contact {
  return {
    id,
    kind,
    name: kind === 'person' ? 'Nguyễn Thị Lan' : 'Công ty Cổ phần Sao Mai',
    taxCode: kind === 'organization' ? '0312345678' : null,
    address: 'TP. Hồ Chí Minh',
    phone: '0901234567',
    email: 'lan@example.com',
    jobTitle: kind === 'person' ? 'Giám đốc vận hành' : null,
    website: null,
    version: 1,
    company: null,
    peopleCount: kind === 'organization' ? 3 : 0,
    openDeals: 1,
    referrals: { customers: 0, won: 0 },
    profile: { stage: 'customer', source: 'direct', rating: null, tags: [] },
    actorOrigin: 'ui',
    tainted: false,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
  } as unknown as Contact;
}

function makeConversationDetail(partyId: string): ConversationDetail {
  return {
    conversation: {
      id: CONV_1_ID,
      kind: 'direct',
      status: 'open',
      lastSeq: 3,
      senderUnverified: false,
      channel: { id: 'ch-1', provider: 'facebook', displayName: 'Fanpage Chính' },
      contact: {
        id: 'cc-1',
        displayName: 'Nguyễn Thị Lan',
        address: null,
        partyId,
        partyName: 'Công ty TNHH Bình Minh',
        partyLinkedBy: 'member',
      },
    },
    messages: [],
    others: [],
    reply: { allowed: true, reason: null },
    shareConsent: null,
  } as unknown as ConversationDetail;
}

const wrapIntl = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const wrapI18n = (locale: 'vi' | 'en', node: ReactNode) => {
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={state.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>
  );
};

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  setActiveLocale('vi');
  state.queryClient.clear();
  state.currentOrg = 'acme';
  state.routeSlug = 'acme';
  state.routeSearch = {};
  state.modules = ['crm', 'projects', 'email', 'social'];
  state.orgApps = [
    { id: 'crm', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'email', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'social', deployment: true, entitled: true, enabled: true, effective: true },
  ];
  state.executedQueries.length = 0;
  state.clientForOrgCalls.length = 0;
  state.byPartyResult = makeByPartyResult();
  state.byPartyError = null;
  state.byPartyPending = null;
  state.enrollOptionsResult = makeEnrollOptions();
  state.enrollOptionsError = null;
  state.invitePending = null;
  state.inviteResultStatus = 'pending';
  state.directPending = null;
  state.contactDetail = null;
  state.conversationDetail = null;
  state.toasts.length = 0;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setActiveLocale('vi');
});

describe('Wave 33A Slice 2 ContactProjectsStrip (#10441)', () => {
  it('fires 0 projects.* queries and renders nothing when Projects is disabled (deployment, per-org, or paused)', () => {
    state.modules = ['crm', 'social'];
    const deployOffHtml = renderToStaticMarkup(
      wrapI18n('vi', <ContactProjectsStrip partyId={PARTY_ID} slug="acme" />),
    );
    expect(deployOffHtml).toBe('');
    expect(state.executedQueries.filter((q) => q.path.startsWith('projects.'))).toEqual([]);

    state.modules = ['crm', 'projects', 'social'];
    state.queryClient.clear();
    state.queryClient.setQueryData(['org', 'apps'], {
      apps: [{ id: 'projects', deployment: true, entitled: true, enabled: false, effective: false }],
      version: 1,
      canChange: true,
    });
    const orgOffHtml = renderToStaticMarkup(
      wrapI18n('vi', <ContactProjectsStrip partyId={PARTY_ID} slug="acme" />),
    );
    expect(orgOffHtml).toBe('');
    expect(state.executedQueries.filter((q) => q.path.startsWith('projects.'))).toEqual([]);

    state.queryClient.setQueryData(['org', 'apps'], {
      apps: state.orgApps,
      version: 1,
      canChange: true,
    });
    const pausedHtml = renderToStaticMarkup(
      wrapI18n('vi', <ContactProjectsStrip partyId={PARTY_ID} slug="acme" paused />),
    );
    expect(pausedHtml).toBe('');
  });

  it('renders client-safe delivery data, tabular-nums progress, badges, and vySlot without financial/PII leakage', () => {
    state.queryClient.setQueryData(['org', 'apps'], {
      apps: state.orgApps,
      version: 1,
      canChange: true,
    });
    const summary = makeByPartyResult(
      PARTY_ID,
      [
        makeProjectItem({
          id: PROJECT_1_ID,
          name: 'Triển khai Website Bán hàng',
          status: 'active',
          progressPct: 68,
          nextDueOn: '2026-12-22',
          isOverdue: true,
          overdueTaskCount: 2,
          overduePortalDocCount: 1,
          pendingDeliverableApprovalCount: 3,
          handoverStatus: 'approved',
        }),
        makeProjectItem({
          id: PROJECT_2_ID,
          name: 'Bảo trì hệ thống Q4',
          status: 'done',
          progressPct: 100,
          nextDueOn: null,
          targetOn: '2026-12-15',
          isOverdue: false,
          overduePortalDocCount: 0,
          pendingPortalDocCount: 0,
          pendingDeliverableApprovalCount: 0,
          handoverStatus: 'published_to_portal',
        }),
      ],
      { totalVisible: 7, truncated: true },
    );
    state.queryClient.setQueryData(
      ['projects', 'byParty', { partyId: PARTY_ID, limit: 5, includeArchived: false }, 'acme'],
      summary,
    );

    const html = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ContactProjectsStrip
          partyId={PARTY_ID}
          slug="acme"
          compact
          vySlot={(ctx) => (
            <div data-testid="vy-slot-test" data-count={String(ctx.summary?.totalVisible ?? 0)}>
              Vy slot ready
            </div>
          )}
        />,
      ),
    );

    expect(html).toContain('data-testid="contact-projects-strip"');
    expect(html).toContain(`/acme/projects/${PROJECT_1_ID}`);
    expect(html).toContain('Triển khai Website Bán hàng');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('68%');
    expect(html).toContain('2 việc quá hạn');
    expect(html).toContain('1 tài liệu quá hạn');
    expect(html).toContain('3 hạng mục chờ duyệt');
    expect(html).toContain('Bàn giao: Đã duyệt');
    expect(html).toContain('Đã bàn giao cổng');
    expect(html).toContain('data-testid="contact-projects-truncated"');
    expect(html).toContain('data-testid="vy-slot-test"');
    expect(html).toContain('data-count="7"');
    expect(html).not.toContain('khachhang@example.com');
    expect(html).not.toContain('VND');
  });

  it('hides silently on MODULE_OFF and FORBIDDEN errors with zero existence leak', () => {
    expect(isSilentProjectsStripError({ code: 'MODULE_OFF', data: { module: 'projects' } })).toBe(true);
    expect(isSilentProjectsStripError({ code: 'FORBIDDEN', status: 403 })).toBe(true);
    expect(isSilentProjectsStripError({ code: 'INTERNAL_SERVER_ERROR', status: 500 })).toBe(false);
  });

  it('fences stale cross-org responses when org switches mid-flight and hides silently on FORBIDDEN in interactive DOM', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let resolvePending!: (v: ProjectByPartyResult) => void;
    let rejectPending!: (e: unknown) => void;
    const pendingPromise = new Promise<ProjectByPartyResult>((res, rej) => {
      resolvePending = res;
      rejectPending = rej;
    });
    state.byPartyPending = {
      promise: pendingPromise,
      resolve: resolvePending,
      reject: rejectPending,
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapIntl('vi', <ContactProjectsStrip partyId={PARTY_ID} slug="acme" compact />));
      await flushAsync();
    });

    await waitUntil(
      () => state.executedQueries.some((q) => q.path === 'projects.byParty'),
      'projects.byParty query started',
    );
    expect(state.executedQueries.find((q) => q.path === 'projects.byParty')?.input).toEqual({
      partyId: PARTY_ID,
      limit: 5,
      includeArchived: false,
    });

    // Switch org while request is in flight -> stale response must be rejected silently.
    state.currentOrg = 'other-org';
    await act(async () => {
      resolvePending(makeByPartyResult(PARTY_ID, [makeProjectItem({ name: 'Dự án Org Cũ' })]));
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="contact-projects-strip"]')).toBeNull();
    expect(container.textContent).not.toContain('Dự án Org Cũ');

    // Now test FORBIDDEN silent hide in active org.
    state.currentOrg = 'acme';
    state.queryClient.clear();
    state.byPartyError = { code: 'FORBIDDEN', status: 403, message: 'Không có quyền truy cập' };
    await act(async () => {
      root.render(
        wrapIntl('vi', <ContactProjectsStrip key="forbidden-case" partyId={PARTY_ID} slug="acme" />),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="contact-projects-strip"]') === null,
      'strip hidden silently on FORBIDDEN',
    );
    expect(container.textContent).not.toContain('Không có quyền truy cập');

    // Cold load inside React StrictMode must render projects cleanly (no false stale rejection).
    state.byPartyError = null;
    state.queryClient.clear();
    state.byPartyResult = makeByPartyResult(PARTY_ID, [
      makeProjectItem({ name: 'Dự án StrictMode Cold Load' }),
    ]);
    await act(async () => {
      root.render(
        <StrictMode>
          {wrapIntl('vi', <ContactProjectsStrip key="strict-mode-case" partyId={PARTY_ID} slug="acme" />)}
        </StrictMode>,
      );
      await flushAsync();
    });
    await waitUntil(
      () => container.textContent.includes('Dự án StrictMode Cold Load'),
      'StrictMode cold load rendered projects strip',
    );

    // Org mismatch during route transition fires 0 queries and renders nothing.
    state.executedQueries.length = 0;
    state.currentOrg = 'org-a';
    const mismatchHtml = renderToStaticMarkup(
      wrapI18n('vi', <ContactProjectsStrip partyId={PARTY_ID} slug="org-b" />),
    );
    expect(mismatchHtml).toBe('');
    expect(state.executedQueries.filter((q) => q.path.startsWith('projects.'))).toEqual([]);
  });

  it('mounts inside CS Inbox ContactPanel (info tab) and CRM ContactsPage sheet for both person and organization', () => {
    state.queryClient.setQueryData(['org', 'apps'], {
      apps: state.orgApps,
      version: 1,
      canChange: true,
    });
    state.queryClient.setQueryData(['org', 'get'], {
      role: 'owner',
      members: [],
      conversationAddress: null,
    });
    state.queryClient.setQueryData(['me', 'get'], {
      userId: 'u1',
      orgs: [{ slug: 'acme', role: 'owner' }],
    });
    state.queryClient.setQueryData(
      ['conversations', 'get', { conversationId: CONV_1_ID }],
      makeConversationDetail(PARTY_ID),
    );
    state.queryClient.setQueryData(
      ['projects', 'byParty', { partyId: PARTY_ID, limit: 5, includeArchived: false }, 'acme'],
      makeByPartyResult(PARTY_ID, [makeProjectItem({ name: 'Dự án CS Inbox' })]),
    );

    const inboxHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ContactPanel conversationId={CONV_1_ID} onOpen={() => undefined} onErased={() => undefined} />,
      ),
    );
    expect(inboxHtml).toContain('data-testid="contact-projects-strip"');
    expect(inboxHtml).toContain('Dự án CS Inbox');
    expect(inboxHtml.indexOf('stub-contact-deals')).toBeLessThan(
      inboxHtml.indexOf('contact-projects-strip'),
    );

    // CRM Contact Detail page (person, Deals & Quotes tab)
    state.routeSearch = { tab: 'deals' };
    state.queryClient.setQueryData(
      ['crm', 'contacts', 'get', { partyId: PARTY_ID }],
      makeContact('person', PARTY_ID),
    );
    state.queryClient.setQueryData(
      ['projects', 'byParty', { partyId: PARTY_ID, limit: 10, includeArchived: false }, 'acme'],
      makeByPartyResult(PARTY_ID, [makeProjectItem({ name: 'Dự án Cá nhân CRM' })]),
    );
    const personHtml = renderToStaticMarkup(wrapI18n('vi', <ContactDetailPage />));
    expect(personHtml).toContain('data-testid="contact-projects-strip"');
    expect(personHtml).toContain('Dự án Cá nhân CRM');

    // CRM Company Detail page (organization, Deals & Quotes tab)
    state.routeSearch = { tab: 'deals' };
    state.queryClient.setQueryData(
      ['crm', 'contacts', 'get', { partyId: ORG_PARTY_ID }],
      makeContact('organization', ORG_PARTY_ID),
    );
    state.queryClient.setQueryData(
      ['projects', 'byParty', { partyId: ORG_PARTY_ID, limit: 10, includeArchived: false }, 'acme'],
      makeByPartyResult(ORG_PARTY_ID, [makeProjectItem({ name: 'Dự án Doanh nghiệp CRM' })]),
    );
    const orgHtml = renderToStaticMarkup(wrapI18n('vi', <CompanyDetailPage />));
    expect(orgHtml).toContain('data-testid="contact-projects-strip"');
    expect(orgHtml).toContain('Dự án Doanh nghiệp CRM');
  });
});

describe('Wave 33A Slice 2 ProjectHandoverEmailEnrollCard & Drawer integration (#10441)', () => {
  it('hides with 0 RPC calls when email is OFF, read-only, archived, or server reports emailEnabled=false', () => {
    const packList: ProjectHandoverPackListResult = {
      projectId: PROJECT_1_ID,
      canManage: true,
      packs: [makeHandoverPack()],
    };
    const project = {
      id: PROJECT_1_ID,
      name: 'Triển khai Website Bán hàng',
      status: 'done' as const,
      visibility: 'org' as const,
      canWrite: true,
      canManage: true,
    };

    // Email disabled in deployment
    state.modules = ['projects'];
    const emailOffHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ProjectHandoverPackDrawer
          open
          onOpenChange={() => undefined}
          project={project}
          slug="acme"
          initialListData={packList}
          initialPortalLinks={[]}
        />,
      ),
    );
    expect(emailOffHtml).not.toContain('handover-email-enroll-card');
    expect(
      state.executedQueries.filter((q) => q.path === 'projects.handoverPack.emailEnrollOptions'),
    ).toEqual([]);

    // Read-only user
    state.modules = ['projects', 'email'];
    const readOnlyHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ProjectHandoverPackDrawer
          open
          onOpenChange={() => undefined}
          project={{ ...project, canWrite: false, canManage: false }}
          slug="acme"
          emailEnabled
          initialListData={packList}
          initialPortalLinks={[]}
        />,
      ),
    );
    expect(readOnlyHtml).not.toContain('handover-email-enroll-card');

    // Archived project
    const archivedHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ProjectHandoverPackDrawer
          open
          onOpenChange={() => undefined}
          project={{ ...project, status: 'archived' }}
          slug="acme"
          emailEnabled
          initialListData={packList}
          initialPortalLinks={[]}
        />,
      ),
    );
    expect(archivedHtml).not.toContain('handover-email-enroll-card');

    // Server returns emailEnabled: false
    const serverOffHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ProjectHandoverEmailEnrollCard
          projectId={PROJECT_1_ID}
          slug="acme"
          canWrite
          isArchived={false}
          emailEnabled
          initialOptions={makeEnrollOptions({ emailEnabled: false, contact: null, sequences: [] })}
        />,
      ),
    );
    expect(serverOffHtml).toBe('');

    // Mounted directly below handover-portal-publish-card when canWrite && !isArchived && emailEnabled
    state.queryClient.setQueryData(
      ['projects', 'handoverPack', 'emailEnrollOptions', { projectId: PROJECT_1_ID }, 'acme'],
      makeEnrollOptions(),
    );
    const enabledDrawerHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ProjectHandoverPackDrawer
          open
          onOpenChange={() => undefined}
          project={project}
          slug="acme"
          emailEnabled
          initialListData={packList}
          initialPortalLinks={[]}
        />,
      ),
    );
    expect(enabledDrawerHtml).toContain('data-testid="handover-portal-publish-card"');
    expect(enabledDrawerHtml).toContain('data-testid="handover-email-enroll-card"');
    expect(enabledDrawerHtml.indexOf('handover-portal-publish-card')).toBeLessThan(
      enabledDrawerHtml.indexOf('handover-email-enroll-card'),
    );
  });

  it('disables submission and displays clear localized reason for all 6 ineligibleReason values and empty sequences', () => {
    for (const reason of PROJECT_HANDOVER_EMAIL_INELIGIBLE_REASONS) {
      const seq = makeSequenceOption({
        eligible: false,
        ineligibleReason: reason,
        recommendedAction: null,
        attestedOptInAction: null,
      });
      const options = makeEnrollOptions({
        contact:
          reason === 'no_client_party'
            ? null
            : {
                partyId: PARTY_ID,
                partyName: 'Công ty TNHH Bình Minh',
                contactPointId: CONTACT_POINT_ID,
                email: reason === 'no_email' || reason === 'erased' ? null : 'khachhang@example.com',
                erased: reason === 'erased',
                suppressed: reason === 'suppressed',
                suppressionScope: reason === 'suppressed' ? 'marketing' : null,
                suppressionReason: reason === 'suppressed' ? 'unsubscribe' : null,
              },
        sequences: [seq],
      });
      expect(resolveHandoverEmailIneligibleReason(seq, options)).toBe(reason);

      for (const locale of ['vi', 'en'] as const) {
        const html = renderToStaticMarkup(
          wrapI18n(
            locale,
            <ProjectHandoverEmailEnrollCard
              projectId={PROJECT_1_ID}
              slug="acme"
              canWrite
              isArchived={false}
              emailEnabled
              initialOptions={options}
            />,
          ),
        );
        expect(html).toContain(`data-reason="${reason}"`);
        expect(html).toContain('data-testid="handover-email-ineligible-reason"');
        // Both DOI button and Direct toggle must be disabled regardless of attribute ordering.
        const doiTag = html.match(/<button\b[^>]*data-testid="handover-email-doi-submit"[^>]*>/)?.[0] ?? '';
        const toggleTag =
          html.match(/<button\b[^>]*data-testid="handover-email-direct-toggle"[^>]*>/)?.[0] ?? '';
        expect(doiTag).toContain('disabled=""');
        expect(toggleTag).toContain('disabled=""');
      }
    }

    const emptyHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <ProjectHandoverEmailEnrollCard
          projectId={PROJECT_1_ID}
          slug="acme"
          canWrite
          isArchived={false}
          emailEnabled
          initialOptions={makeEnrollOptions({ sequences: [] })}
        />,
      ),
    );
    expect(emptyHtml).toContain('data-testid="handover-email-empty-sequences"');
    expect(emptyHtml).toContain('/acme/email');
  });

  it('submits default Double Opt-In invite via clientForOrg.email.contactInvite with fresh UUID and invalidates emailEnrollOptions', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <ProjectHandoverEmailEnrollCard
            projectId={PROJECT_1_ID}
            slug="acme"
            canWrite
            isArchived={false}
            emailEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="handover-email-doi-submit"]') !== null,
      'DOI submit button rendered',
    );

    const doiBtn = container.querySelector('[data-testid="handover-email-doi-submit"]');
    expect(doiBtn?.disabled).toBe(false);

    await act(async () => {
      doiBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await waitUntil(
      () => state.clientForOrgCalls.some((c) => c.path === 'email.contactInvite'),
      'email.contactInvite called',
    );

    const call1 = state.clientForOrgCalls.find((c) => c.path === 'email.contactInvite')!;
    expect(call1.org).toBe('acme');
    const payload1 = call1.input as { partyId: string; topicId: string; idempotencyKey: string };
    expect(payload1.partyId).toBe(PARTY_ID);
    expect(payload1.topicId).toBe(TOPIC_1_ID);
    expect(payload1.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(container.querySelector('[data-testid="handover-email-status-notice"]')?.textContent).toContain(
      'Chăm sóc 30 ngày sau bàn giao',
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ['projects', 'handoverPack', 'emailEnrollOptions', { projectId: PROJECT_1_ID }],
      }),
    );

    // Second submission generates a brand-new UUID.
    await act(async () => {
      doiBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    const inviteCalls = state.clientForOrgCalls.filter((c) => c.path === 'email.contactInvite');
    expect(inviteCalls).toHaveLength(2);
    expect((inviteCalls[1]!.input as { idempotencyKey: string }).idempotencyKey).not.toBe(
      payload1.idempotencyKey,
    );
    invalidateSpy.mockRestore();
  });

  it('supports direct human-attested opt-in via changeSubscription (with contactPointId) and createContact (without contactPointId) with Escape focus return', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <ProjectHandoverEmailEnrollCard
            projectId={PROJECT_1_ID}
            slug="acme"
            canWrite
            isArchived={false}
            emailEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="handover-email-direct-toggle"]') !== null,
      'direct toggle rendered',
    );

    const toggleBtn = container.querySelector('[data-testid="handover-email-direct-toggle"]')!;
    await act(async () => {
      toggleBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const directPanel = container.querySelector('[data-testid="handover-email-direct-panel"]');
    const basisSelect = container.querySelector('[data-testid="handover-email-basis-select"]');
    const originSelect = container.querySelector('[data-testid="handover-email-origin-select"]');
    const attestCheckbox = container.querySelector('[data-testid="handover-email-attest-checkbox"]');
    const directSubmit = container.querySelector('[data-testid="handover-email-direct-submit"]');
    expect(directPanel).not.toBeNull();
    expect(attestCheckbox?.getAttribute('aria-checked')).toBe('false');
    expect(directSubmit?.disabled).toBe(true);
    expect(globalThis.document.activeElement).toBe(basisSelect);

    // Escape closes inline disclosure and returns focus to toggle button.
    await act(async () => {
      directPanel!.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="handover-email-direct-panel"]')).toBeNull();
    expect(globalThis.document.activeElement).toBe(toggleBtn);

    // Re-open, select form + paper_form, attest checkbox, and submit -> calls email.changeSubscription.
    await act(async () => {
      toggleBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    const basisSelect2 = container.querySelector('[data-testid="handover-email-basis-select"]')!;
    const originSelect2 = container.querySelector('[data-testid="handover-email-origin-select"]')!;
    const attestCheckbox2 = container.querySelector('[data-testid="handover-email-attest-checkbox"]')!;
    const directPanel2 = container.querySelector('[data-testid="handover-email-direct-panel"]')!;

    await act(async () => {
      basisSelect2.value = 'form';
      basisSelect2.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      originSelect2.value = 'paper_form';
      originSelect2.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      attestCheckbox2.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="handover-email-direct-submit"]')?.disabled).toBe(false);

    await act(async () => {
      directPanel2.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await waitUntil(
      () => state.clientForOrgCalls.some((c) => c.path === 'email.changeSubscription'),
      'email.changeSubscription called',
    );
    const subCall = state.clientForOrgCalls.find((c) => c.path === 'email.changeSubscription')!;
    expect(subCall.org).toBe('acme');
    expect(subCall.input).toMatchObject({
      contactPointId: CONTACT_POINT_ID,
      topicId: TOPIC_1_ID,
      action: 'opt_in',
      basis: 'form',
      source: 'paper_form',
    });
    expect(originSelect).not.toBeNull();

    // Now test createContact path when contactPointId is null.
    state.clientForOrgCalls.length = 0;
    state.queryClient.clear();
    state.enrollOptionsResult = makeEnrollOptions({
      contact: {
        partyId: PARTY_ID,
        partyName: 'Công ty TNHH Bình Minh',
        contactPointId: null,
        email: 'moi@example.com',
        erased: false,
        suppressed: false,
        suppressionScope: null,
        suppressionReason: null,
      },
      sequences: [
        makeSequenceOption({
          sequenceId: SEQ_2_ID,
          topicId: TOPIC_2_ID,
          recommendedAction: {
            command: 'email.contact.invite',
            rpcProcedure: 'email.contactInvite',
            mode: 'double_opt_in',
            params: { partyId: PARTY_ID, topicId: TOPIC_2_ID },
          },
          attestedOptInAction: {
            command: 'email.contact.create',
            rpcProcedure: 'email.createContact',
            mode: 'human_attested_opt_in',
            params: {
              partyId: PARTY_ID,
              email: 'moi@example.com',
              topicIds: [TOPIC_2_ID],
              consentBasis: 'in_person',
            },
          },
        }),
      ],
    });

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <ProjectHandoverEmailEnrollCard
            key="create-contact-case"
            projectId={PROJECT_1_ID}
            slug="acme"
            canWrite
            isArchived={false}
            emailEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="handover-email-direct-toggle"]') !== null,
      'direct toggle rendered for createContact',
    );
    await act(async () => {
      container
        .querySelector('[data-testid="handover-email-direct-toggle"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    const attest3 = container.querySelector('[data-testid="handover-email-attest-checkbox"]')!;
    await act(async () => {
      attest3.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    await act(async () => {
      container
        .querySelector('[data-testid="handover-email-direct-panel"]')!
        .dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await waitUntil(
      () => state.clientForOrgCalls.some((c) => c.path === 'email.createContact'),
      'email.createContact called',
    );
    const createCall = state.clientForOrgCalls.find((c) => c.path === 'email.createContact')!;
    expect(createCall.org).toBe('acme');
    expect(createCall.input).toMatchObject({
      partyId: PARTY_ID,
      name: 'Công ty TNHH Bình Minh',
      email: 'moi@example.com',
      topicIds: [TOPIC_2_ID],
      consentBasis: 'in_person',
      consentSource: 'other',
    });
  });

  it('drops stale in-flight email enrollment responses when org switches mid-flight', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');

    let resolveInvite!: (v: unknown) => void;
    let rejectInvite!: (e: unknown) => void;
    const pendingInvite = new Promise<unknown>((res, rej) => {
      resolveInvite = res;
      rejectInvite = rej;
    });
    state.invitePending = {
      promise: pendingInvite,
      resolve: resolveInvite,
      reject: rejectInvite,
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <ProjectHandoverEmailEnrollCard
            projectId={PROJECT_1_ID}
            slug="acme"
            canWrite
            isArchived={false}
            emailEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="handover-email-doi-submit"]') !== null,
      'DOI button ready',
    );
    await act(async () => {
      container
        .querySelector('[data-testid="handover-email-doi-submit"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    // Switch org before invite resolves.
    state.currentOrg = 'beta-org';
    await act(async () => {
      resolveInvite({
        partyId: PARTY_ID,
        contactPointId: CONTACT_POINT_ID,
        topicId: TOPIC_1_ID,
        status: 'pending',
        queued: true,
      });
      await flushAsync();
    });

    expect(state.toasts).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();
    invalidateSpy.mockRestore();
  });

  it('resets direct attestation and aria-expanded when selected sequence changes or becomes ineligible on reload', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <ProjectHandoverEmailEnrollCard
            projectId={PROJECT_1_ID}
            slug="acme"
            canWrite
            isArchived={false}
            emailEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="handover-email-direct-toggle"]') !== null,
      'direct toggle rendered for reset test',
    );
    await act(async () => {
      container
        .querySelector('[data-testid="handover-email-direct-toggle"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    await act(async () => {
      container
        .querySelector('[data-testid="handover-email-attest-checkbox"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(
      container.querySelector('[data-testid="handover-email-direct-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('true');
    expect(
      container.querySelector('[data-testid="handover-email-attest-checkbox"]')?.getAttribute('aria-checked'),
    ).toBe('true');

    // Simulate reload where Sequence 1 disappears and falls back to Sequence 2 (different topic).
    state.enrollOptionsResult = makeEnrollOptions({
      sequences: [
        makeSequenceOption({
          sequenceId: SEQ_2_ID,
          sequenceName: 'Chuỗi gia hạn Q1',
          topicId: TOPIC_2_ID,
          topicName: 'Gia hạn hợp đồng',
        }),
      ],
    });
    await act(async () => {
      await state.queryClient.invalidateQueries({
        queryKey: ['projects', 'handoverPack', 'emailEnrollOptions', { projectId: PROJECT_1_ID }],
      });
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="handover-email-direct-panel"]') === null,
      'direct panel closed after sequence reload',
    );
    expect(
      container.querySelector('[data-testid="handover-email-direct-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
  });

  it('maintains strict VI/EN i18n parity with zero em/en dashes for partyStrip and emailEnroll keys', () => {
    const viProjects = (catalog('vi') as { projects: Record<string, unknown> }).projects;
    const enProjects = (catalog('en') as { projects: Record<string, unknown> }).projects;

    const collectLeafEntries = (obj: unknown, prefix = ''): Array<[string, string]> => {
      if (!obj || typeof obj !== 'object') return [];
      const out: Array<[string, string]> = [];
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') out.push([key, v]);
        else out.push(...collectLeafEntries(v, key));
      }
      return out;
    };

    const checkPair = (viNode: unknown, enNode: unknown) => {
      const viEntries = collectLeafEntries(viNode);
      const enEntries = collectLeafEntries(enNode);
      expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());
      for (const [, text] of [...viEntries, ...enEntries]) {
        expect(text.trim().length).toBeGreaterThan(0);
        expect(text).not.toMatch(/[—–]/);
      }
    };

    checkPair(viProjects.partyStrip, enProjects.partyStrip);
    checkPair(
      (viProjects.handoverPack as Record<string, unknown>).emailEnroll,
      (enProjects.handoverPack as Record<string, unknown>).emailEnroll,
    );

    // Every ProjectHandoverEmailIneligibleReason has both VI and EN copy.
    const viEmailEnroll = (viProjects.handoverPack as Record<string, unknown>).emailEnroll as {
      ineligible: Record<ProjectHandoverEmailIneligibleReason, string>;
    };
    const enEmailEnroll = (enProjects.handoverPack as Record<string, unknown>).emailEnroll as {
      ineligible: Record<ProjectHandoverEmailIneligibleReason, string>;
    };
    for (const reason of PROJECT_HANDOVER_EMAIL_INELIGIBLE_REASONS) {
      expect(viEmailEnroll.ineligible[reason].length).toBeGreaterThan(0);
      expect(enEmailEnroll.ineligible[reason].length).toBeGreaterThan(0);
    }
  });
});
