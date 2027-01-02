// SPDX-License-Identifier: AGPL-3.0-only
// Unified Git providers (GitHub, GitLab, Bitbucket) UI, badge, URL parsing, i18n, and a11y tests (#7032, #7026).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseGitItemUrl,
  type GitAccountsListResult,
  type GitProvider,
  type GithubAvailableRepo,
  type GithubBindingGetResult,
  type GithubIssueMatchRpcResult,
  type GithubPrSummaryRpcResult,
  type GithubSyncLogQueryResult,
  type GithubTaskLinksQueryResult,
  type ProjectDetail,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { PROJECT_AUTOMATION_STARTER_TEMPLATES } from '../src/lib/project-automation-templates.ts';

const APP_SRC = fileURLToPath(new URL('../src', import.meta.url));

const WAVE15B_KEYS = [
  'providerSelectorLabel',
  'connectEmptyHint',
  'cardLinksProviderBadge',
  'gitlabHelpHint',
  'gitlabHostNote',
  'gitlabTokenLabel',
  'gitlabTokenPlaceholder',
  'gitlabSecretLabel',
  'gitlabSecretPlaceholder',
  'gitlabDisplayNamePlaceholder',
  'connectGitlabBtn',
  'bitbucketHelpHint',
  'bitbucketWorkspaceLabel',
  'bitbucketWorkspacePlaceholder',
  'bitbucketWorkspaceInvalid',
  'bitbucketTokenLabel',
  'bitbucketTokenPlaceholder',
  'bitbucketSecretLabel',
  'bitbucketSecretPlaceholder',
  'bitbucketDisplayNamePlaceholder',
  'connectBitbucketBtn',
  'webhookOnceAlertGitlab',
  'webhookOnceAlertBitbucket',
  'providerGitlabPat',
  'providerBitbucketToken',
  'linkTypeMr',
  'createIssueBtnProvider',
] as const;

const PROJECT_ID = '00000000-0000-4000-8000-000000000011';
const TASK_ID = '00000000-0000-4000-8000-000000000022';

const SAMPLE_PROJECT: ProjectDetail = {
  id: PROJECT_ID,
  name: 'Ludy Core',
  description: null,
  ownerUserId: null,
  ownerName: null,
  status: 'active',
  visibility: 'org',
  githubEnabled: true,
  taskKeyPrefix: 'CORE',
  canManage: true,
  canWrite: true,
  createdAt: '2027-02-01T00:00:00Z',
  updatedAt: '2027-02-01T00:00:00Z',
};

const testState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  bindingData: {
    brokerConfigured: true,
    appConfigured: true,
    appSlug: 'ludy-test',
    binding: null,
  } as GithubBindingGetResult,
  bindingError: null as unknown,
  accountsData: undefined as GitAccountsListResult | undefined,
  accountRepos: [] as GithubAvailableRepo[],
  syncLogData: {
    entries: [],
  } as GithubSyncLogQueryResult,
  linksData: {
    githubEnabled: true,
    taskKey: 'CORE-18',
    links: [],
  } as GithubTaskLinksQueryResult,
  prSummaryData: undefined as GithubPrSummaryRpcResult | undefined,
  issueMatchData: undefined as GithubIssueMatchRpcResult | undefined,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('button'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: async () => undefined });
        if (prop === 'mutationOptions') return (opts: unknown) => opts ?? {};
        if (prop === 'queryKey') return () => path;
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const api = node([]);
  return {
    orpc: api,
    client: api,
    queryClient: testState.client,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (opts?: { queryKey?: unknown[] }) => {
      const keyStr = JSON.stringify(opts?.queryKey ?? []);
      if (keyStr.includes('bindingGet')) {
        return { data: testState.bindingError ? undefined : testState.bindingData, isPending: false, error: testState.bindingError };
      }
      if (keyStr.includes('accountRepos')) {
        return { data: { repos: testState.accountRepos }, isPending: false, error: null };
      }
      if (keyStr.includes('"accounts"')) {
        return { data: testState.accountsData, isPending: false, error: null };
      }
      if (keyStr.includes('syncLog')) {
        return { data: testState.syncLogData, isPending: false, error: null };
      }
      return { data: testState.linksData, isPending: false, error: null };
    },
    useMutation: (options?: { mutationFn?: () => unknown }) => {
      const fnText = String(options?.mutationFn ?? '');
      const isSummary = fnText.includes('aiPrSummary');
      const isIssueMatch = fnText.includes('aiIssueMatch');
      return {
        data: isSummary ? testState.prSummaryData : isIssueMatch ? testState.issueMatchData : undefined,
        isPending: false,
        error: null,
        mutate: () => undefined,
        reset: () => undefined,
      };
    },
  };
});

const {
  ProjectGithubSettingsDialog,
  BITBUCKET_WORKSPACE_PATTERN,
  isTokenBasedProvider,
  providerBadgeMessageKey,
  webhookOnceAlertKey,
} = await import('../src/components/project-github-settings.tsx');

const { GitAccountsDialog } = await import('../src/components/git-accounts-dialog.tsx');

const {
  ProjectTaskGithubLinks,
  formatGitLinkBadge,
  formatGitLinkRef,
  gitProviderDisplayName,
  safeGitItemUrl,
  shortCommitSha,
} = await import('../src/components/project-task-github-links.tsx');

function renderSettings(locale: 'vi' | 'en', initialProviderTab: GitProvider = 'github') {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <ProjectGithubSettingsDialog
          open
          onOpenChange={() => undefined}
          orgSlug="acme"
          project={SAMPLE_PROJECT}
          columns={[]}
          initialProviderTab={initialProviderTab}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderLinks(locale: 'vi' | 'en') {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <ProjectTaskGithubLinks
          projectId={PROJECT_ID}
          taskId={TASK_ID}
          taskTitle="Fix OAuth callback"
          issueType="bug"
          githubEnabled
          canWrite
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 15B Slice 2: Unified Git Providers UI, Badges & Vy Support (#7032)', () => {
  beforeEach(() => {
    testState.bindingData = {
      brokerConfigured: true,
      appConfigured: true,
      appSlug: 'ludy-test',
      binding: null,
    };
    testState.bindingError = null;
    testState.accountsData = undefined;
    testState.accountRepos = [];
    testState.syncLogData = { entries: [] };
    testState.linksData = { githubEnabled: true, taskKey: 'CORE-18', links: [] };
    testState.prSummaryData = undefined;
    testState.issueMatchData = undefined;
  });

  it('defines matching EN and VI copy with full Vietnamese diacritics, zero em/en dashes, and zero assistant wording', () => {
    const catalogs = [
      { locale: 'en', data: en },
      { locale: 'vi', data: viMessages },
    ] as const;

    for (const { locale, data } of catalogs) {
      const gh = data.projects.github as Record<string, string>;
      for (const key of WAVE15B_KEYS) {
        const val = gh[key];
        expect(typeof val, `${locale}.projects.github.${key}`).toBe('string');
        expect(val?.trim().length, `${locale}.projects.github.${key} non-empty`).toBeGreaterThan(0);
        expect(val, `${locale}.projects.github.${key} no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(val?.normalize('NFC'), `${locale}.projects.github.${key} no assistant wording`).not.toMatch(/assistant|trợ lý/i);
      }
    }

    expect((viMessages.projects.github as Record<string, string>).gitlabHelpHint).toMatch(/[ăâđêôơưàáảãạ]/i);
    expect((viMessages.projects.github as Record<string, string>).bitbucketHelpHint).toMatch(/[ăâđêôơưàáảãạ]/i);
  });

  it('validates helper functions for providers, canonical MR/PR badges, commit SHAs, and safe multi-provider URLs', () => {
    expect(gitProviderDisplayName('github')).toBe('GitHub');
    expect(gitProviderDisplayName('gitlab')).toBe('GitLab');
    expect(gitProviderDisplayName('bitbucket')).toBe('Bitbucket');

    expect(isTokenBasedProvider('github_app')).toBe(false);
    expect(isTokenBasedProvider('github_pat')).toBe(true);
    expect(isTokenBasedProvider('gitlab_pat')).toBe(true);
    expect(isTokenBasedProvider('bitbucket_token')).toBe(true);

    expect(providerBadgeMessageKey('gitlab_pat')).toBe('providerGitlabPat');
    expect(providerBadgeMessageKey('bitbucket_token')).toBe('providerBitbucketToken');
    expect(webhookOnceAlertKey('gitlab')).toBe('webhookOnceAlertGitlab');
    expect(webhookOnceAlertKey('bitbucket')).toBe('webhookOnceAlertBitbucket');

    expect(BITBUCKET_WORKSPACE_PATTERN.test('acme-team_01')).toBe(true);
    expect(BITBUCKET_WORKSPACE_PATTERN.test('bad/workspace')).toBe(false);

    const labels = { issue: 'Issue', pr: 'PR', mr: 'MR' };
    expect(formatGitLinkBadge({ provider: 'github', kind: 'pull_request', externalNumber: 12 }, labels)).toBe('GitHub PR #12');
    expect(formatGitLinkBadge({ provider: 'gitlab', kind: 'pull_request', externalNumber: 12 }, labels)).toBe('GitLab MR !12');
    expect(formatGitLinkBadge({ provider: 'gitlab', kind: 'issue', externalNumber: 9 }, labels)).toBe('GitLab Issue #9');
    expect(formatGitLinkBadge({ provider: 'bitbucket', kind: 'pull_request', externalNumber: 7 }, labels)).toBe('Bitbucket PR #7');
    expect(formatGitLinkRef({ provider: 'gitlab', kind: 'pull_request', externalNumber: 33 })).toBe('!33');

    expect(shortCommitSha('A1B2C3D4E5F60718293A')).toBe('a1b2c3d');
    expect(shortCommitSha('abc1234')).toBe('abc1234');
    expect(shortCommitSha('short')).toBeNull();
    expect(shortCommitSha('zzzzzzz')).toBeNull();

    expect(safeGitItemUrl('https://github.com/org/repo/pull/1')).toBe('https://github.com/org/repo/pull/1');
    expect(safeGitItemUrl('https://gitlab.com/group/sub/repo/-/merge_requests/12')).toBe(
      'https://gitlab.com/group/sub/repo/-/merge_requests/12',
    );
    expect(safeGitItemUrl('https://bitbucket.org/ws/repo/pull-requests/5')).toBe(
      'https://bitbucket.org/ws/repo/pull-requests/5',
    );
    expect(safeGitItemUrl('https://evil.example.com/org/repo/pull/1')).toBeNull();
    expect(safeGitItemUrl('javascript:alert(1)')).toBeNull();
    expect(safeGitItemUrl('https://user:pass@gitlab.com/g/r/-/issues/1')).toBeNull();

    expect(parseGitItemUrl('https://github.com/acme/web/pull/42')?.provider).toBe('github');
    expect(parseGitItemUrl('https://gitlab.com/acme/platform/web/-/merge_requests/15')?.provider).toBe('gitlab');
    expect(parseGitItemUrl('https://bitbucket.org/acme-ws/api/pull-requests/8')?.provider).toBe('bitbucket');
    expect(parseGitItemUrl('https://example.com/acme/web/pull/42')).toBeNull();
  });

  it('renders empty provider selector tabs (GitHub, GitLab, Bitbucket) and provider-specific connect forms', () => {
    const htmlGithub = renderSettings('vi', 'github');
    expect(htmlGithub).toContain('data-testid="git-provider-tab-github"');
    expect(htmlGithub).toContain('data-testid="git-provider-tab-gitlab"');
    expect(htmlGithub).toContain('data-testid="git-provider-tab-bitbucket"');
    expect(htmlGithub).toContain('data-testid="github-tab-app"');
    expect(htmlGithub).toContain('data-testid="github-tab-pat"');

    const htmlGitlab = renderSettings('vi', 'gitlab');
    expect(htmlGitlab).toContain('data-testid="gitlab-connect-form"');
    expect(htmlGitlab).toContain('data-testid="gitlab-token-input"');
    expect(htmlGitlab).toContain('data-testid="gitlab-secret-input"');
    expect(htmlGitlab).toContain('data-testid="gitlab-connect-submit"');
    expect(htmlGitlab).toContain('https://gitlab.com');

    const htmlBitbucket = renderSettings('en', 'bitbucket');
    expect(htmlBitbucket).toContain('data-testid="bitbucket-connect-form"');
    expect(htmlBitbucket).toContain('data-testid="bitbucket-workspace-input"');
    expect(htmlBitbucket).toContain('data-testid="bitbucket-token-input"');
    expect(htmlBitbucket).toContain('data-testid="bitbucket-secret-input"');
    expect(htmlBitbucket).toContain('data-testid="bitbucket-connect-submit"');
  });

  it('offers the org accounts first, links to Integrations when there is none, and never asks for a token again (#14106)', () => {
    const none = renderSettings('vi');
    expect(none).toContain('data-testid="git-open-integrations-link"');
    expect(none).toContain('href="/acme/settings/integrations"');
    expect(none).not.toContain('data-testid="git-account-connect-btn"');

    const account = {
      id: '00000000-0000-4000-8000-0000000000a1',
      provider: 'gitlab_pat' as const,
      gitProvider: 'gitlab' as const,
      displayName: '@linh.dev',
      status: 'active',
      orgWide: true,
      projectCount: 1,
      hookStanding: 'stopped' as const,
      projectName: null,
      connectedAt: '2027-02-01T00:00:00Z',
    };
    testState.accountsData = {
      brokerConfigured: true,
      appConfigured: false,
      appSlug: null,
      accounts: [account, { ...account, id: '00000000-0000-4000-8000-0000000000a2', displayName: 'Private to one project', orgWide: false, projectName: 'Website' }],
    };
    testState.accountRepos = [
      { provider: 'gitlab', githubRepoId: '9001', externalRepoId: '9001', repoFullName: 'acme/platform/api', defaultBranch: 'main', privateRepo: true },
    ];
    const picker = renderSettings('vi');
    expect(picker).toContain('GitLab: @linh.dev');
    expect(picker).toContain('acme/platform/api');
    expect(picker).toContain('data-testid="git-account-connect-btn"');
    expect(picker).not.toContain('Private to one project');
    expect(picker).not.toContain('type="password"');

    const hub = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <GitAccountsDialog provider="gitlab" orgSlug="acme" onClose={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(hub.split('data-testid="git-account-row"')).toHaveLength(3);
    expect(hub).toContain('Kết nối riêng của dự án Website');
    expect(hub).toContain('Webhook tạm khóa');
    expect(hub).toContain('hãy nhập đúng secret đã đặt ở các kho');
    expect(hub).toContain('data-testid="git-account-token-input"');
    expect(hub).not.toContain('data-testid="git-account-connect-app"');
    expect(hub).not.toContain('data-testid="git-account-workspace-input"');
  });

  it('renders connected GitLab subgroup repos, Bitbucket bindings, rotate hook button, and error/broker states', () => {
    testState.bindingData = {
      brokerConfigured: true,
      appConfigured: true,
      appSlug: 'ludy-test',
      binding: {
        id: '00000000-0000-4000-8000-000000000001',
        projectId: PROJECT_ID,
        channelConnectionId: '00000000-0000-4000-8000-000000000002',
        provider: 'gitlab_pat',
        gitProvider: 'gitlab',
        connectionDisplayName: 'Acme GitLab',
        connectionStatus: 'active',
        externalAccountId: `42:${PROJECT_ID}`,
        githubEnabled: true,
        taskKeyPrefix: 'CORE',
        nextTaskNumber: 19,
        autoSyncInbound: true,
        autoLinkMentions: true,
        autoLinkBranch: true,
        inboundInProgressOnPr: true,
        inboundDoneOnMerge: true,
        inboundReopenOnIssueReopened: false,
        outboundCloseIssueOnDone: false,
        inboundColInProgress: null,
        inboundColInReview: null,
        inboundColDone: null,
        pausedReason: null,
        pausedAt: null,
        hookStanding: 'active',
        hookLastSeenAt: '2027-02-01T10:00:00Z',
        repos: [
          {
            id: '00000000-0000-4000-8000-000000000088',
            provider: 'gitlab',
            githubRepoId: '5511',
            externalRepoId: '5511',
            repoFullName: 'acme/platform/mobile-app',
            defaultBranch: 'main',
            webhookConfigured: true,
            lastEventAt: null,
            createdAt: '2027-02-01T00:00:00Z',
          },
        ],
        updatedAt: '2027-02-01T00:00:00Z',
      },
    };
    testState.syncLogData = {
      entries: [
        {
          id: '00000000-0000-4000-8000-000000000077',
          direction: 'inbound',
          deliveryId: 'gl-evt-1',
          eventType: 'gitlab.merge_request.merge',
          repoFullName: 'acme/platform/mobile-app',
          externalNumber: 12,
          taskId: TASK_ID,
          status: 'applied',
          errorCode: null,
          summary: 'Merged MR !12',
          receivedAt: '2027-02-01T11:00:00Z',
          processedAt: '2027-02-01T11:00:01Z',
        },
      ],
    };

    const htmlGitlabBound = renderSettings('vi');
    expect(htmlGitlabBound).toContain('data-testid="git-binding-provider-badge"');
    expect(htmlGitlabBound).toContain('GitLab');
    expect(htmlGitlabBound).toContain('GitLab PAT');
    expect(htmlGitlabBound).toContain('data-testid="rotate-pat-hook-button"');
    expect(htmlGitlabBound).toContain('acme/platform/mobile-app');
    expect(htmlGitlabBound).toContain('acme/platform/mobile-app!12');

    // On a shared org account the webhook is rotated in Integrations, where every project that uses it is counted (#14106).
    const own = testState.bindingData.binding;
    if (!own) throw new Error('Expected a binding');
    testState.bindingData = { ...testState.bindingData, binding: { ...own, externalAccountId: '42' } };
    const htmlShared = renderSettings('vi');
    expect(htmlShared).not.toContain('data-testid="rotate-pat-hook-button"');
    expect(htmlShared).toContain('data-testid="git-switch-account"');
    expect(htmlShared).not.toContain('data-testid="git-account-picker"');
    // Disconnected in Integrations: the project can pick another account or connect its own again.
    testState.bindingData = { ...testState.bindingData, binding: { ...own, connectionStatus: 'revoked' } };
    const htmlRevoked = renderSettings('vi');
    expect(htmlRevoked).toContain('data-testid="git-account-picker"');
    expect(htmlRevoked).toContain('data-testid="git-provider-tab-github"');
    expect(htmlRevoked.split('data-testid="github-task-prefix-input"')).toHaveLength(2);

    expect(htmlShared).toContain('data-testid="git-load-account-repos-btn"');
    expect(htmlShared).toContain('href="/acme/settings/integrations"');

    // Error state renders cleanly.
    testState.bindingError = new Error('Network unreachable');
    const htmlErr = renderSettings('en');
    expect(htmlErr).toContain('Network unreachable');

    // Broker missing alert renders cleanly.
    testState.bindingError = null;
    testState.bindingData = { brokerConfigured: false, appConfigured: false, appSlug: null, binding: null };
    const htmlNoBroker = renderSettings('en');
    expect(htmlNoBroker).toContain('credential encryption key');
  });

  it('renders GitLab MR, Bitbucket PR, branch badge, short commit SHA badge, taint badge, and Vy AI-off fallback', () => {
    testState.bindingData = {
      brokerConfigured: true,
      appConfigured: false,
      appSlug: null,
      binding: {
        id: '00000000-0000-4000-8000-000000000001',
        projectId: PROJECT_ID,
        channelConnectionId: '00000000-0000-4000-8000-000000000002',
        provider: 'gitlab_pat',
        gitProvider: 'gitlab',
        connectionDisplayName: 'Acme GitLab',
        connectionStatus: 'active',
        externalAccountId: `42:${PROJECT_ID}`,
        githubEnabled: true,
        taskKeyPrefix: 'CORE',
        nextTaskNumber: 19,
        autoSyncInbound: true,
        autoLinkMentions: true,
        autoLinkBranch: true,
        inboundInProgressOnPr: true,
        inboundDoneOnMerge: true,
        inboundReopenOnIssueReopened: false,
        outboundCloseIssueOnDone: false,
        inboundColInProgress: null,
        inboundColInReview: null,
        inboundColDone: null,
        pausedReason: null,
        pausedAt: null,
        hookStanding: 'active',
        hookLastSeenAt: null,
        repos: [
          {
            id: '00000000-0000-4000-8000-000000000088',
            provider: 'gitlab',
            githubRepoId: '5511',
            externalRepoId: '5511',
            repoFullName: 'acme/platform/web',
            defaultBranch: 'main',
            webhookConfigured: true,
            lastEventAt: null,
            createdAt: '2027-02-01T00:00:00Z',
          },
        ],
        updatedAt: '2027-02-01T00:00:00Z',
      },
    };
    testState.linksData = {
      githubEnabled: true,
      taskKey: 'CORE-18',
      links: [
        {
          id: '00000000-0000-4000-8000-000000000041',
          projectId: PROJECT_ID,
          taskId: TASK_ID,
          provider: 'gitlab',
          repoFullName: 'acme/platform/web',
          kind: 'pull_request',
          externalNumber: 12,
          externalUrl: 'https://gitlab.com/acme/platform/web/-/merge_requests/12',
          externalTitle: 'Add OAuth PKCE flow',
          externalState: 'merged',
          branchName: 'feat/CORE-18-pkce',
          authorLogin: 'linh.dev',
          linkSource: 'branch',
          closesTask: true,
          hydrating: false,
          tainted: true,
          lastOutboundState: null,
          lastOutboundAt: null,
          reviewState: 'approved',
          ciState: 'success',
          ciDetailsUrl: 'https://gitlab.com/acme/platform/web/-/pipelines/999',
          lastCheckAt: '2027-02-01T12:00:00Z',
          latestCommitSha: 'abcdef1234567890abcdef1234567890abcdef12',
          latestCommitMessage: 'feat: verify PKCE challenge',
          lastSyncedAt: '2027-02-01T12:00:00Z',
          createdAt: '2027-02-01T10:00:00Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000042',
          projectId: PROJECT_ID,
          taskId: TASK_ID,
          provider: 'bitbucket',
          repoFullName: 'acme-ws/api',
          kind: 'pull_request',
          externalNumber: 7,
          externalUrl: 'https://bitbucket.org/acme-ws/api/pull-requests/7',
          externalTitle: 'Harden webhook verifier',
          externalState: 'open',
          branchName: 'fix/CORE-18-hook',
          authorLogin: 'minh',
          linkSource: 'manual',
          closesTask: false,
          hydrating: false,
          tainted: true,
          lastOutboundState: null,
          lastOutboundAt: null,
          reviewState: null,
          ciState: null,
          ciDetailsUrl: null,
          lastCheckAt: null,
          latestCommitSha: '9876543210fedcba',
          latestCommitMessage: 'fix: constant-time HMAC check',
          lastSyncedAt: '2027-02-01T12:05:00Z',
          createdAt: '2027-02-01T10:05:00Z',
        },
      ],
    };
    testState.prSummaryData = {
      ai: 'off',
      summary: null,
      fallbackSummary: '2 linked items: GitLab MR !12 (merged), Bitbucket PR #7 (open).',
      linkCount: 2,
      tainted: true,
    };

    const htmlVi = renderLinks('vi');
    expect(htmlVi).toContain('GitLab MR !12');
    expect(htmlVi).toContain('Bitbucket PR #7');
    expect(htmlVi).toContain('data-testid="git-link-branch-badge"');
    expect(htmlVi).toContain('feat/CORE-18-pkce');
    expect(htmlVi).toContain('data-testid="git-link-commit-badge"');
    expect(htmlVi).toContain('abcdef1');
    expect(htmlVi).toContain('feat: verify PKCE challenge');
    expect(htmlVi).toContain('9876543');
    expect(htmlVi).toContain('data-testid="github-link-tainted-badge"');
    expect(htmlVi).toContain('Tạo GitLab Issue');
    expect(htmlVi).toContain('Vy tóm tắt tình trạng PR/MR &amp; Issue');
    expect(htmlVi).toContain('data-testid="github-pr-summary-fallback"');
  });

  it('keeps >= 44px touch targets on provider tabs and forms with zero em/en dashes', () => {
    const settingsSrc = readFileSync(join(APP_SRC, 'components/project-github-settings.tsx'), 'utf8');
    const linksSrc = readFileSync(join(APP_SRC, 'components/project-task-github-links.tsx'), 'utf8');
    const boardSrc = readFileSync(join(APP_SRC, 'components/project-board.tsx'), 'utf8');

    expect(settingsSrc).not.toMatch(/[\u2014\u2013]/);
    expect(linksSrc).not.toMatch(/[\u2014\u2013]/);
    expect(boardSrc).not.toMatch(/[\u2014\u2013]/);

    expect(settingsSrc).toMatch(/className="min-h-11[^"]*" data-testid="git-provider-tab-github"/);
    expect(settingsSrc).toMatch(/className="min-h-11[^"]*" data-testid="git-provider-tab-gitlab"/);
    expect(settingsSrc).toMatch(/className="min-h-11[^"]*" data-testid="git-provider-tab-bitbucket"/);
    expect(settingsSrc).toMatch(/className="min-h-11[^"]*"[\s\S]*data-testid="gitlab-connect-submit"/);
    expect(settingsSrc).toMatch(/className="min-h-11[^"]*"[\s\S]*data-testid="bitbucket-connect-submit"/);
  });

  it('maintains provider-neutral Automation Studio & Vy AI copy parity across EN and VI (#7803)', () => {
    expect(viMessages.projects.automations.triggers.github_pr_merged).toBe('PR / MR đã gộp (GitHub, GitLab, Bitbucket)');
    expect(en.projects.automations.triggers.github_pr_merged).toBe('PR / MR merged (GitHub, GitLab, Bitbucket)');
    expect(viMessages.notifications.detail.fields.automationTrigger_github_pr_merged).toBe(
      'PR / MR đã gộp (GitHub, GitLab, Bitbucket)',
    );
    expect(en.notifications.detail.fields.automationTrigger_github_pr_merged).toBe(
      'PR / MR merged (GitHub, GitLab, Bitbucket)',
    );
    expect(viMessages.projects.automations.recommendations.reason.pr_merged_done).toContain('PR / MR');
    expect(en.projects.automations.recommendations.reason.pr_merged_done).toContain('PR / MR');

    const prMergedTemplate = PROJECT_AUTOMATION_STARTER_TEMPLATES.find((tpl) => tpl.id === 'pr_merged_done');
    expect(prMergedTemplate).toBeDefined();
    expect(prMergedTemplate?.name.vi).toContain('PR / MR');
    expect(prMergedTemplate?.name.en).toContain('PR / MR');
    expect(prMergedTemplate?.description.vi).toContain('GitLab');
    expect(prMergedTemplate?.description.vi).toContain('Bitbucket');
    expect(prMergedTemplate?.description.en).toContain('GitLab');
    expect(prMergedTemplate?.description.en).toContain('Bitbucket');

    // Exact key parity on projects.github and projects.automations.triggers between VI and EN catalogs.
    expect(Object.keys(viMessages.projects.github).sort()).toEqual(Object.keys(en.projects.github).sort());
    expect(Object.keys(viMessages.projects.automations.triggers).sort()).toEqual(
      Object.keys(en.projects.automations.triggers).sort(),
    );
    expect(Object.keys(viMessages.projects.automations.recommendations.reason).sort()).toEqual(
      Object.keys(en.projects.automations.recommendations.reason).sort(),
    );

    // Zero em/en dashes in updated provider-neutral keys.
    for (const value of [
      viMessages.projects.automations.triggers.github_pr_merged,
      en.projects.automations.triggers.github_pr_merged,
      viMessages.projects.github.aiSummaryHint,
      en.projects.github.aiSummaryHint,
      viMessages.projects.github.aiIssueMatchTitle,
      en.projects.github.aiIssueMatchTitle,
      viMessages.projects.github.aiIssueMatchCachedOnlyHint,
      en.projects.github.aiIssueMatchCachedOnlyHint,
    ]) {
      expect(value).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('renders provider-aware GitLab and Bitbucket Vy issue match candidates and cached-only hint (#7803)', () => {
    testState.issueMatchData = {
      ai: 'used',
      provider: 'gitlab',
      cachedOnly: true,
      inspectedCount: 2,
      candidates: [
        {
          candidateId: 'acme/platform/web#19',
          provider: 'gitlab',
          repoFullName: 'acme/platform/web',
          externalNumber: 19,
          externalUrl: 'https://gitlab.com/acme/platform/web/-/issues/19',
          externalTitle: 'Fix OAuth callback on GitLab',
          authorLogin: 'linh.dev',
          updatedAt: '2027-02-01T12:00:00Z',
          reason: 'Matches OAuth callback keywords.',
          tainted: true,
          deterministic: false,
        },
        {
          candidateId: 'acme-ws/api#8',
          provider: 'bitbucket',
          repoFullName: 'acme-ws/api',
          externalNumber: 8,
          externalUrl: 'https://bitbucket.org/acme-ws/api/issues/8',
          externalTitle: 'Verify Bitbucket webhook signatures',
          authorLogin: 'minh',
          updatedAt: '2027-02-01T12:05:00Z',
          reason: 'Recent open Bitbucket issue in a bound repository',
          tainted: true,
          deterministic: true,
        },
      ],
    };

    const htmlVi = renderLinks('vi');
    expect(htmlVi).toContain('data-testid="github-issue-match-panel"');
    expect(htmlVi).toContain('data-testid="github-issue-match-cached-hint"');
    expect(htmlVi).toContain('GitHub PAT, GitLab, Bitbucket');
    expect(htmlVi).toContain('GitLab Issue #19');
    expect(htmlVi).toContain('Bitbucket Issue #8');
    expect(htmlVi).toContain('data-testid="github-issue-match-tainted-badge"');

    const htmlEn = renderLinks('en');
    expect(htmlEn).toContain('Vy suggested open issues (GitHub, GitLab, Bitbucket)');
    expect(htmlEn).toContain('GitHub PAT, GitLab, Bitbucket');
    expect(htmlEn).toContain('GitLab Issue #19');
    expect(htmlEn).toContain('Bitbucket Issue #8');
  });
});
