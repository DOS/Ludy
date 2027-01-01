// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted fake-DOM tests for Ludy Chat unified @mention autocomplete picker,
// mention pills, clickable AI coworker reply headers, unhired coworker notice card, and inline
// R2/R3 proposal approval cards (#13436, Refs #13378).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MessengerApprovalCardView,
  MessengerMentionCandidatesResult,
  MessengerMessageView,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildMentionCandidateGroups,
  coworkerAvatarTone,
  detectCoworkerMentionsClient,
  detectUnhiredCoworkerNotice,
  findActiveMentionQuery,
  humanInitials,
  insertMentionToken,
  isFourEyesOrNotEligibleError,
  mergeMentionCandidates,
  normalizeMentionSearchText,
  parseApprovalCardRisk,
  prunePickedHumansToDraft,
  resolveSubmissionMentions,
  tokenizeMessageMentions,
} from '../src/lib/messenger-mentions.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    time: () => '10:30',
    date: (v: string) => v.slice(0, 10),
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
  }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    ...rest
  }: { children?: ReactNode; to?: string; params?: Record<string, string> } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, search: _s, ...anchor } = rest;
    let href = typeof to === 'string' ? to : '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    return createElement('a', { href, ...anchor }, children);
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/messenger', searchStr: '' }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MessengerApprovalCard } = await import('../src/components/messenger/approval-card.tsx');
const { MessengerComposer } = await import('../src/components/messenger/message-composer.tsx');
const { MessengerMessageItem } = await import('../src/components/messenger/message-item.tsx');

const USER_ME = '01950000-0000-7000-8000-000000000001';
const USER_AN = '01950000-0000-7000-8000-000000000002';
const USER_LY_HUMAN = '01950000-0000-7000-8000-000000000003';
const CHANNEL_ID = '01950000-0000-7000-8000-000000000010';
const MSG_ID = '01950000-0000-7000-8000-000000000020';
const PROPOSAL_ID = '01950000-0000-7000-8000-000000000030';

const SAMPLE_CANDIDATES: MessengerMentionCandidatesResult = {
  humans: [
    { userId: USER_ME, displayName: 'Minh Phương', role: 'owner' },
    { userId: USER_AN, displayName: 'Nguyễn Văn An', role: 'member' },
    { userId: USER_LY_HUMAN, displayName: 'Ly', role: 'member' },
  ],
  coworkers: [
    { coworkerKey: 'gm', displayName: 'Vy', defaultName: 'Vy', roleTitle: 'Trợ lý điều hành', readiness: 'active' },
    { coworkerKey: 'finance', displayName: 'Ly', defaultName: 'Ly', roleTitle: 'Kế toán & Nhân sự', readiness: 'active' },
    { coworkerKey: 'marketing', displayName: 'Uy', defaultName: 'Uy', roleTitle: 'Tiếp thị & Quảng cáo', readiness: 'unhired' },
    { coworkerKey: 'sales', displayName: 'Dy Pro', defaultName: 'Dy', roleTitle: 'Bán hàng & CSKH', readiness: 'disabled' },
  ],
};

const MEMBER_NAMES = new Map<string, string>([
  [USER_ME, 'Minh Phương'],
  [USER_AN, 'Nguyễn Văn An'],
  [USER_LY_HUMAN, 'Ly'],
]);

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function setTextareaValue(node: FakeDomNode, value: string, cursor = value.length): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  (node as unknown as { selectionStart: number }).selectionStart = cursor;
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('messenger-mentions pure helpers (#13436)', () => {
  it('supports Vietnamese diacritic-insensitive prefix and compact filtering', () => {
    expect(normalizeMentionSearchText('Nguyễn Văn An')).toBe('nguyen van an');
    expect(normalizeMentionSearchText('Đức Mạnh')).toBe('duc manh');

    const byDiacriticless = buildMentionCandidateGroups(SAMPLE_CANDIDATES, 'an', {
      currentUserId: USER_ME,
    });
    expect(byDiacriticless.humans.map((h) => h.displayName)).toEqual(['Nguyễn Văn An']);

    const byCompact = buildMentionCandidateGroups(SAMPLE_CANDIDATES, 'nguyenvanan', {
      currentUserId: USER_ME,
    });
    expect(byCompact.humans.map((h) => h.userId)).toEqual([USER_AN]);

    const byCoworkerPrefix = buildMentionCandidateGroups(SAMPLE_CANDIDATES, 'uy', {
      currentUserId: USER_ME,
    });
    expect(byCoworkerPrefix.coworkers.map((c) => c.coworkerKey)).toEqual(['marketing']);
    expect(byCoworkerPrefix.coworkers[0]?.readiness).toBe('unhired');

    // Default roster name still matches even when org renamed the coworker ("Dy Pro").
    const byDefaultName = buildMentionCandidateGroups(SAMPLE_CANDIDATES, 'dy', {
      currentUserId: USER_ME,
    });
    expect(byDefaultName.coworkers.map((c) => c.displayName)).toEqual(['Dy Pro']);
  });

  it('finds active @query respecting word/email boundaries and inserts canonical tokens cleanly', () => {
    expect(findActiveMentionQuery('@ly', 3)).toEqual({ start: 0, end: 3, query: 'ly' });
    expect(findActiveMentionQuery('Nhờ @an', 7)).toEqual({ start: 4, end: 7, query: 'an' });
    expect(findActiveMentionQuery('user@example.com', 16)).toBeNull();
    expect(findActiveMentionQuery('@An kiểm tra', 12)).toBeNull();

    const range = findActiveMentionQuery('Nhờ @an kiểm tra', 7);
    expect(range).toEqual({ start: 4, end: 7, query: 'an' });
    const inserted = insertMentionToken('Nhờ @an kiểm tra', range!, 'Nguyễn Văn An');
    expect(inserted).toEqual({
      nextText: 'Nhờ @Nguyễn Văn An  kiểm tra',
      nextCursor: 19,
      token: '@Nguyễn Văn An ',
    });
  });

  it('resolves human submission mentions safely without human/coworker collision', () => {
    // Picking human "Nguyễn Văn An" persists their UUID; deleting the token prunes it.
    expect(
      resolveSubmissionMentions(
        'Nhờ @Nguyễn Văn An duyệt giúp',
        [{ userId: USER_AN, displayName: 'Nguyễn Văn An' }],
        SAMPLE_CANDIDATES,
      ),
    ).toEqual([USER_AN]);
    expect(
      resolveSubmissionMentions(
        'Không còn gắn thẻ ai',
        [{ userId: USER_AN, displayName: 'Nguyễn Văn An' }],
        SAMPLE_CANDIDATES,
      ),
    ).toEqual([]);

    // Picking AI coworker @Ly must NOT attach human teammate named "Ly".
    expect(
      resolveSubmissionMentions(
        '@Ly kiểm tra sổ phụ giúp',
        [],
        SAMPLE_CANDIDATES,
        new Set(['ly']),
      ),
    ).toEqual([]);

    // Explicitly picking human teammate named "Ly" attaches their UUID and excludes coworker trigger.
    expect(
      resolveSubmissionMentions(
        '@Ly gửi lại file giúp anh',
        [{ userId: USER_LY_HUMAN, displayName: 'Ly' }],
        SAMPLE_CANDIDATES,
      ),
    ).toEqual([USER_LY_HUMAN]);
    expect(
      detectCoworkerMentionsClient(
        '@Ly gửi lại file giúp anh',
        SAMPLE_CANDIDATES.coworkers,
        new Set(['ly']),
      ),
    ).toEqual([]);

    // Multi-word human teammate sharing coworker first name (@Ly Nguyễn, @Vy Lê) MUST NOT trigger coworker badge (#13571).
    expect(
      detectCoworkerMentionsClient(
        '@Ly Nguyễn gửi lại file giúp anh',
        SAMPLE_CANDIDATES.coworkers,
        new Set(['ly nguyễn']),
      ),
    ).toEqual([]);
    expect(
      detectCoworkerMentionsClient(
        '@Vy Lê, @Uy Trần và (@Dy Phạm) xem giúp',
        SAMPLE_CANDIDATES.coworkers,
        new Set(['vy lê', 'uy trần', 'dy phạm']),
      ),
    ).toEqual([]);
    expect(
      detectCoworkerMentionsClient(
        '@Ly Nguyễn và @Vy tóm tắt tuần này',
        SAMPLE_CANDIDATES.coworkers,
        new Set(['ly nguyễn']),
      ),
    ).toEqual(['gm']);
    expect(
      detectCoworkerMentionsClient(
        '@Ly Nguyễn và @Ly kiểm tra công nợ',
        SAMPLE_CANDIDATES.coworkers,
        new Set(['ly nguyễn']),
      ),
    ).toEqual(['finance']);

    // Stale cross-channel picked human UUID not in current channel candidates is dropped.
    expect(
      resolveSubmissionMentions(
        'Nhờ @Người Ngoài Kênh xem giúp',
        [{ userId: '00000000-0000-4000-8000-000000009999', displayName: 'Người Ngoài Kênh' }],
        SAMPLE_CANDIDATES,
      ),
    ).toEqual([]);

    // Replacing a picked teammate with another teammate sharing the same displayName drops the old UUID.
    const dupA = '01950000-0000-7000-8000-0000000000aa';
    const dupB = '01950000-0000-7000-8000-0000000000bb';
    expect(
      prunePickedHumansToDraft('Nhờ @Trùng Tên xem giúp', [
        { userId: dupA, displayName: 'Trùng Tên' },
        { userId: dupB, displayName: 'Trùng Tên' },
      ]),
    ).toEqual([{ userId: dupB, displayName: 'Trùng Tên' }]);
    // When two @Trùng Tên tokens exist in the draft, both distinct picks are retained.
    expect(
      prunePickedHumansToDraft('@Trùng Tên và @Trùng Tên cùng xem', [
        { userId: dupA, displayName: 'Trùng Tên' },
        { userId: dupB, displayName: 'Trùng Tên' },
      ]),
    ).toEqual([
      { userId: dupA, displayName: 'Trùng Tên' },
      { userId: dupB, displayName: 'Trùng Tên' },
    ]);

    // Server-searched candidates beyond the initial 50 merge without duplicating existing members.
    const merged = mergeMentionCandidates(SAMPLE_CANDIDATES, {
      humans: [
        { userId: USER_AN, displayName: 'Nguyễn Văn An', role: 'member' },
        { userId: dupB, displayName: 'Lê Thu Hà', role: 'member' },
      ],
      coworkers: SAMPLE_CANDIDATES.coworkers,
    });
    expect(merged?.humans.map((h) => h.userId)).toEqual([USER_ME, USER_AN, USER_LY_HUMAN, dupB]);

    // Longest-match isolation: picking "@An Bình" must NOT also attach teammate "@An".
    const prefixCandidates: MessengerMentionCandidatesResult = {
      humans: [
        { userId: dupA, displayName: 'An', role: 'member' },
        { userId: dupB, displayName: 'An Bình', role: 'member' },
      ],
      coworkers: SAMPLE_CANDIDATES.coworkers,
    };
    expect(
      resolveSubmissionMentions(
        '@An Bình xem giúp hợp đồng này',
        [{ userId: dupB, displayName: 'An Bình' }],
        prefixCandidates,
      ),
    ).toEqual([dupB]);
  });

  it('tokenizes @me, human, and AI coworker mention pills while ignoring code blocks and emails', () => {
    const segments = tokenizeMessageMentions(
      'Chào @Minh Phương và @Nguyễn Văn An, nhờ @Ly xem `@Uy` và mail@dy.example.com nhé!',
      {
        mentionedUserIds: [USER_ME, USER_AN],
        currentUserId: USER_ME,
        memberNames: MEMBER_NAMES,
        coworkers: SAMPLE_CANDIDATES.coworkers,
        gmName: 'Vy',
      },
    );

    expect(segments.filter((s) => s.kind !== 'text')).toEqual([
      { kind: 'me', text: '@Minh Phương', userId: USER_ME },
      { kind: 'human', text: '@Nguyễn Văn An', userId: USER_AN },
      { kind: 'coworker', text: '@Ly', coworkerKey: 'finance' },
    ]);
    // Preserves full text verbatim when re-joined.
    expect(segments.map((s) => s.text).join('')).toBe(
      'Chào @Minh Phương và @Nguyễn Văn An, nhờ @Ly xem `@Uy` và mail@dy.example.com nhé!',
    );

    // If two mentioned teammates share a displayName and one is currentUserId, @me wins.
    const dupMap = new Map<string, string>([
      [USER_AN, 'Trùng Tên'],
      [USER_ME, 'Trùng Tên'],
    ]);
    const dupSegments = tokenizeMessageMentions('Chào @Trùng Tên', {
      mentionedUserIds: [USER_AN, USER_ME],
      currentUserId: USER_ME,
      memberNames: dupMap,
      coworkers: SAMPLE_CANDIDATES.coworkers,
    });
    expect(dupSegments.find((s) => s.kind !== 'text')).toEqual({
      kind: 'me',
      text: '@Trùng Tên',
      userId: USER_ME,
    });
  });

  it('detects unhired/disabled coworker zero-token notices and approval card risk levels', () => {
    expect(
      detectUnhiredCoworkerNotice(
        'Uy hiện chưa được thuê cho tổ chức này. Quản trị viên có thể thuê hoặc bật lại đồng nghiệp Tiếp thị & Quảng cáo trong Cài đặt -> Đồng nghiệp AI.',
      ),
    ).toBe('unhired');
    expect(
      detectUnhiredCoworkerNotice(
        'Dy Pro hiện đang tạm tắt hoặc ứng dụng phụ trách của đồng nghiệp này chưa được bật cho tổ chức.',
      ),
    ).toBe('disabled');
    expect(detectUnhiredCoworkerNotice('Đã tóm tắt doanh thu tuần này.')).toBeNull();

    expect(
      parseApprovalCardRisk({
        kind: 'kernel.messenger_coworker_action',
        title: 'Ly (R3 - Giao dịch tài chính / kế toán): chuyển khoản 5 triệu',
      }),
    ).toBe('R3');
    expect(
      parseApprovalCardRisk({
        kind: 'kernel.messenger_coworker_action',
        title: 'Dy Pro (R2 - Gửi thông điệp / xuất bản ra ngoài): gửi báo giá cho khách A',
      }),
    ).toBe('R2');
    // Untrusted title containing "(R2)" never visually downgrades finance/ads R3 cards.
    expect(
      parseApprovalCardRisk({
        kind: 'finance.purchase.record',
        title: 'Hóa đơn (R2) 50.000.000 đ',
      }),
    ).toBe('R3');
    expect(isFourEyesOrNotEligibleError({ code: 'FOUR_EYES_REQUIRED' })).toBe(true);
    expect(isFourEyesOrNotEligibleError({ data: { code: 'NOT_ELIGIBLE' } })).toBe(true);
    expect(isFourEyesOrNotEligibleError({ code: 'STEP_UP_REQUIRED' })).toBe(false);
  });

  it('computes humanInitials ignoring parenthesized suffixes and edge punctuation (#14099)', () => {
    expect(humanInitials('Anh Le (JOY)')).toBe('AL');
    expect(humanInitials('(JOY)')).toBe('JO');
    expect(humanInitials('Nguyễn Văn An')).toBe('NA');
    expect(humanInitials('Ludy')).toBe('LU');
    expect(humanInitials('  (Admin)  ')).toBe('AD');
    expect(humanInitials('')).toBe('?');
    expect(humanInitials('   ')).toBe('?');
    expect(humanInitials('()')).toBe('?');
    expect(humanInitials('(JOY) Anh Le')).toBe('AL');
    expect(humanInitials('Anh (Team Lead) Le')).toBe('AL');
    expect(humanInitials('Anh - Le')).toBe('AL');
    expect(humanInitials('Anh(JOY)Le')).toBe('AL');
    expect(humanInitials('(John Doe)')).toBe('JD');
    expect(humanInitials('A\u0301nh')).toBe('ÁN');
  });

  it('uses text-link for coworkerAvatarTone("marketing") to preserve >= 4.5:1 contrast on selected bg-accent rows (#14149)', () => {
    const tone = coworkerAvatarTone('marketing');
    expect(tone).toContain('bg-primary/15');
    expect(tone).toContain('text-link');
    expect(tone).not.toContain('text-primary');
  });
});

describe('MessengerMessageItem & MessengerApprovalCard rendering (#13436)', () => {
  const baseMessage: MessengerMessageView = {
    id: MSG_ID,
    channelId: CHANNEL_ID,
    parentMessageId: null,
    senderKind: 'user',
    authorUserId: USER_AN,
    coworkerKey: null,
    appName: null,
    appCard: null,
    body: 'Nhờ @Minh Phương xem giúp cùng @Ly nhé',
    mentions: [USER_ME],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    replyCount: 0,
    reactions: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-28T03:30:00.000Z',
    updatedAt: '2026-12-28T03:30:00.000Z',
  };

  it('renders @me and AI coworker mention pills cleanly and escapes XSS payloads', () => {
    const html = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={{ ...baseMessage, body: 'Chào @Minh Phương & @Ly <script>alert(1)</script>' }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );
    expect(html).toContain('data-mention-kind="me"');
    expect(html).toContain('data-mention-kind="coworker"');
    expect(html).toContain('data-coworker-key="finance"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('renders distinct AI coworker reply header linking to /$slug/agents with custom name and role badge', () => {
    const coworkerMsg: MessengerMessageView = {
      ...baseMessage,
      senderKind: 'vy',
      authorUserId: null,
      coworkerKey: 'sales',
      body: 'Đã kiểm tra báo giá khách hàng A.',
      mentions: [],
    };
    const html = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={coworkerMsg}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );
    expect(html).toContain(`data-testid="messenger-coworker-link-${MSG_ID}"`);
    expect(html).toContain('href="/acme/agents"');
    expect(html).toContain('Dy Pro');
    expect(html).toContain('Bán hàng &amp; CSKH');
    expect(html).toContain('min-h-11');
  });

  it('renders zero-token unhired coworker notice card with manager CTA vs non-manager read-only text', () => {
    const unhiredMsg: MessengerMessageView = {
      ...baseMessage,
      senderKind: 'vy',
      authorUserId: null,
      coworkerKey: 'marketing',
      body: 'Uy hiện chưa được thuê cho tổ chức này. Quản trị viên có thể thuê hoặc bật lại đồng nghiệp Tiếp thị & Quảng cáo trong Cài đặt -> Đồng nghiệp AI.',
      mentions: [],
    };

    const managerHtml = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={unhiredMsg}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        canManageCoworkers={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );
    expect(managerHtml).toContain(`data-testid="messenger-unhired-notice-${MSG_ID}"`);
    expect(managerHtml).toContain(`data-testid="messenger-unhired-cta-${MSG_ID}"`);
    expect(managerHtml).toContain('href="/acme/agents"');
    expect(managerHtml).toContain('Chưa tuyển');

    const memberHtml = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={unhiredMsg}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={false}
        canManageCoworkers={false}
        onToggleReaction={() => {}}
      />,
      'en',
    );
    expect(memberHtml).toContain(`data-testid="messenger-unhired-readonly-${MSG_ID}"`);
    expect(memberHtml).not.toContain(`data-testid="messenger-unhired-cta-${MSG_ID}"`);
    expect(memberHtml).toContain('Not hired');
  });

  it('renders inline R2/R3 coworker proposal approval cards respecting owner/admin gate and Inbox link', () => {
    const r3Card: MessengerApprovalCardView = {
      id: PROPOSAL_ID,
      kind: 'kernel.messenger_coworker_action',
      title: 'Ly (R3 - Giao dịch tài chính / kế toán): chuyển khoản 15 triệu cho NCC ABC',
      status: 'pending',
      revision: 1,
    };

    const adminHtml = renderSsr(
      <MessengerApprovalCard
        slug="acme"
        card={r3Card}
        canApprove={true}
        isOrgAdmin={true}
        coworkerName="Ly"
      />,
      'vi',
    );
    expect(adminHtml).toContain(`data-testid="messenger-approval-risk-${PROPOSAL_ID}"`);
    expect(adminHtml).toContain('R3 · Rủi ro cao');
    expect(adminHtml).toContain(`data-testid="messenger-approval-approve-${PROPOSAL_ID}"`);
    expect(adminHtml).toContain(`data-testid="messenger-approval-reject-${PROPOSAL_ID}"`);
    expect(adminHtml).toContain(`href="/acme/inbox/${PROPOSAL_ID}"`);
    expect(adminHtml).toContain('border-dashed border-proposal/60');

    // A non-admin approver (e.g. chief accountant without owner/admin role) cannot inline-approve ENGAGE coworker actions.
    const nonAdminHtml = renderSsr(
      <MessengerApprovalCard
        slug="acme"
        card={r3Card}
        canApprove={true}
        isOrgAdmin={false}
        coworkerName="Ly"
      />,
      'en',
    );
    expect(nonAdminHtml).not.toContain(`data-testid="messenger-approval-approve-${PROPOSAL_ID}"`);
    expect(nonAdminHtml).toContain(`data-testid="messenger-approval-readonly-${PROPOSAL_ID}"`);

    // Fail-closed: omitting isOrgAdmin (e.g. while permissions are loading) also hides inline approve controls.
    const unknownRoleHtml = renderSsr(
      <MessengerApprovalCard
        slug="acme"
        card={r3Card}
        canApprove={true}
        coworkerName="Ly"
      />,
      'en',
    );
    expect(unknownRoleHtml).not.toContain(`data-testid="messenger-approval-approve-${PROPOSAL_ID}"`);
    expect(unknownRoleHtml).toContain(`data-testid="messenger-approval-readonly-${PROPOSAL_ID}"`);
    expect(nonAdminHtml).toContain('owners or admins');
  });
});

describe('MessengerComposer interactive @mention picker, keyboard nav & IME safety (#13436)', () => {
  const harness = createScopedDomHarness();
  let body!: FakeDomNode;

  beforeEach(() => {
    body = harness.installScopedDom();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('opens unified popover on @, navigates with ArrowDown/ArrowUp/Enter/Tab, closes on Escape, and sends human mentions[]', async () => {
    const sent: Array<{ body: string; mentions: string[] | undefined }> = [];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = (globalThis.document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement('div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MessengerComposer
              channelName="general"
              gmName="Vy"
              canUseVy={true}
              permissionsLoaded={true}
              aiStatus="ready"
              mentionCandidates={SAMPLE_CANDIDATES}
              currentUserId={USER_ME}
              onSend={(bodyText, mentions) => {
                sent.push({ body: bodyText, mentions });
              }}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const input = container.querySelector('[data-testid="messenger-composer-input"]');
    expect(input).not.toBeNull();
    expect(input!.getAttribute('role')).toBe('combobox');
    expect(input!.getAttribute('aria-expanded')).toBe('false');

    // Type "@" to open the unified picker with both Teammates and AI Coworkers groups.
    await act(async () => {
      setTextareaValue(input!, '@');
    });

    const popover = container.querySelector('[data-testid="messenger-composer-mention-popover"]');
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute('role')).toBe('listbox');
    expect(container.querySelector('[data-testid="messenger-composer-mention-group-humans"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="messenger-composer-mention-group-coworkers"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="messenger-composer-mention-unhired-marketing"]')?.textContent).toBe('Chưa tuyển');
    expect(input!.getAttribute('aria-expanded')).toBe('true');

    // Sorted non-self humans alphabetically: "Ly" first, then "Nguyễn Văn An", then self ("Minh Phương").
    const initialActive = input!.getAttribute('aria-activedescendant');
    expect(initialActive).toContain(`-opt-human:${USER_LY_HUMAN}`);

    // ArrowDown moves active descendant to "Nguyễn Văn An"; ArrowUp moves back; ArrowDown returns to "Nguyễn Văn An".
    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    const secondActive = input!.getAttribute('aria-activedescendant');
    expect(secondActive).toContain(`-opt-human:${USER_AN}`);

    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true, cancelable: true });
    });
    expect(input!.getAttribute('aria-activedescendant')).toBe(initialActive);

    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    expect(input!.getAttribute('aria-activedescendant')).toBe(secondActive);

    // Enter selects the active teammate ("Nguyễn Văn An") and inserts canonical token.
    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(input!.value).toBe('@Nguyễn Văn An ');
    expect(container.querySelector('[data-testid="messenger-composer-mention-popover"]')).toBeNull();
    expect(sent).toHaveLength(0);

    // Type "@uy" to filter AI coworker with unhired badge, then select via Tab.
    await act(async () => {
      setTextareaValue(input!, '@Nguyễn Văn An và @uy');
    });
    expect(container.querySelector('[data-testid="messenger-composer-mention-popover"]')).not.toBeNull();
    expect(input!.getAttribute('aria-activedescendant')).toContain('-opt-coworker:marketing');

    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'Tab', bubbles: true, cancelable: true });
    });
    expect(input!.value).toBe('@Nguyễn Văn An và @Uy ');

    // Open again with "@v" and dismiss via Escape.
    await act(async () => {
      setTextareaValue(input!, '@Nguyễn Văn An và @Uy @v');
    });
    expect(container.querySelector('[data-testid="messenger-composer-mention-popover"]')).not.toBeNull();
    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="messenger-composer-mention-popover"]')).toBeNull();

    // Clean up trailing "@v" and submit with Enter: sends body + exact human mentions UUID.
    await act(async () => {
      setTextareaValue(input!, '@Nguyễn Văn An và @Uy xem chiến dịch này');
    });
    await act(async () => {
      input!.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });

    expect(sent).toEqual([
      {
        body: '@Nguyễn Văn An và @Uy xem chiến dịch này',
        mentions: [USER_AN],
      },
    ]);
  });

  it('respects Vietnamese IME composition (isComposing / keyCode 229) and supports mouse selection with AI off', async () => {
    const sent: Array<{ body: string; mentions: string[] | undefined }> = [];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = (globalThis.document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement('div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MessengerComposer
              channelName="general"
              gmName="Vy"
              canUseVy={true}
              permissionsLoaded={true}
              aiStatus="off"
              mentionCandidates={SAMPLE_CANDIDATES}
              currentUserId={USER_ME}
              onSend={(bodyText, mentions) => {
                sent.push({ body: bodyText, mentions });
              }}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const input = container.querySelector('[data-testid="messenger-composer-input"]')!;
    await act(async () => {
      setTextareaValue(input, '@an');
    });
    expect(container.querySelector('[data-testid="messenger-composer-mention-popover"]')).not.toBeNull();

    // During Vietnamese IME composition, Enter / ArrowDown / Escape must NOT select or submit.
    await act(async () => {
      input.dispatchEvent({ type: 'compositionstart', bubbles: true });
      input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(input.value).toBe('@an');
    expect(sent).toHaveLength(0);

    await act(async () => {
      input.dispatchEvent({ type: 'compositionend', bubbles: true });
    });

    // Clicking the teammate option selects cleanly even when AI is turned off.
    const optionAn = container.querySelector(`[data-testid="messenger-composer-mention-option-human:${USER_AN}"]`);
    expect(optionAn).not.toBeNull();
    await act(async () => {
      clickNode(optionAn);
    });
    expect(input.value).toBe('@Nguyễn Văn An ');

    const form = container.querySelector('[data-testid="messenger-composer"]');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(sent).toEqual([{ body: '@Nguyễn Văn An', mentions: [USER_AN] }]);
  });

  it('preserves domain-app policy: zero "Hỏi Ly/Uy/Dy" copy in Messenger mention files and i18n catalogs', () => {
    const files = [
      '../src/components/messenger/mention-popover.tsx',
      '../src/components/messenger/message-composer.tsx',
      '../src/components/messenger/message-item.tsx',
      '../src/components/messenger/approval-card.tsx',
      '../src/routes/messenger.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
