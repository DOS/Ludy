// SPDX-License-Identifier: AGPL-3.0-only
// UI, i18n, and >= 44px touch-target tests for Wave 12 Slice 3 Deeper GitHub Sync (#6488, ADR-0065 D3).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubBindingGetResult, GithubTaskLinksQueryResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const APP_SRC = fileURLToPath(new URL('../src', import.meta.url));

const SLICE3_GITHUB_KEYS = [
  'inboundReopenLabel',
  'inboundReopenHint',
  'copyBranchBtn',
  'copyBranchCopied',
  'reviewStateApproved',
  'reviewStateChangesRequested',
  'reviewStateCommented',
  'reviewStatePending',
  'ciStateSuccess',
  'ciStateFailure',
  'ciStatePending',
  'ciStateNeutral',
  'createIssueBtn',
  'createIssueDialogTitle',
  'createIssueDialogDesc',
  'createIssueRepoLabel',
  'createIssuePreviewLabel',
  'createIssueIncludeDescLabel',
  'createIssueConfirmBtn',
  'createIssueQueuedNotice',
  'createIssueAlreadyLinked',
] as const;

const testState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  linksData: {
    githubEnabled: true,
    taskKey: 'WEB-42',
    links: [],
  } as GithubTaskLinksQueryResult,
  bindingData: {
    brokerConfigured: true,
    appConfigured: true,
    appSlug: 'ludy-test',
    binding: {
      id: '00000000-0000-4000-8000-000000000001',
      projectId: '00000000-0000-4000-8000-000000000011',
      channelConnectionId: '00000000-0000-4000-8000-000000000002',
      provider: 'github_app',
      connectionDisplayName: 'octo-org',
      connectionStatus: 'active',
      externalAccountId: '777',
      githubEnabled: true,
      taskKeyPrefix: 'WEB',
      nextTaskNumber: 43,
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
      hookStanding: 'none',
      hookLastSeenAt: null,
      repos: [
        {
          id: '00000000-0000-4000-8000-000000000099',
          githubRepoId: '1001',
          repoFullName: 'octo-org/web-app',
          defaultBranch: 'main',
          webhookConfigured: true,
          lastEventAt: null,
          createdAt: '2027-02-01T00:00:00Z',
        },
      ],
      updatedAt: '2027-02-01T00:00:00Z',
    },
  } as GithubBindingGetResult,
}));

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
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (opts?: { queryKey?: unknown[] }) => {
      const keyStr = JSON.stringify(opts?.queryKey ?? []);
      if (keyStr.includes('bindingGet')) {
        return { data: testState.bindingData, isPending: false, error: null };
      }
      return { data: testState.linksData, isPending: false, error: null };
    },
    useMutation: () => ({
      data: undefined,
      isPending: false,
      error: null,
      mutate: () => undefined,
      reset: () => undefined,
    }),
  };
});

const { ProjectTaskGithubLinks } = await import('../src/components/project-task-github-links.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000011';
const TASK_ID = '00000000-0000-4000-8000-000000000022';

function renderLinks(locale: 'vi' | 'en', overrides?: { taskTitle?: string; issueType?: string; canWrite?: boolean }) {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <ProjectTaskGithubLinks
          projectId={PROJECT_ID}
          taskId={TASK_ID}
          taskTitle={overrides?.taskTitle ?? 'Sửa lỗi OAuth Đặng'}
          issueType={overrides?.issueType ?? 'bug'}
          githubEnabled
          canWrite={overrides?.canWrite ?? true}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Projects GitHub Integration Slice 3 UI & i18n (#6488)', () => {
  beforeEach(() => {
    testState.linksData = { githubEnabled: true, taskKey: 'WEB-42', links: [] };
  });

  it('defines matching EN/VI messages with diacritics, zero em/en dashes, and zero assistant wording', () => {
    const catalogs = [
      { locale: 'en', data: en },
      { locale: 'vi', data: viMessages },
    ] as const;

    for (const { locale, data } of catalogs) {
      const gh = data.projects.github as Record<string, string>;
      for (const key of SLICE3_GITHUB_KEYS) {
        const val = gh[key];
        expect(typeof val, `${locale}.projects.github.${key}`).toBe('string');
        expect(val?.trim().length, `${locale}.projects.github.${key} non-empty`).toBeGreaterThan(0);
        expect(val, `${locale}.projects.github.${key} no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(val?.normalize('NFC'), `${locale}.projects.github.${key} no assistant wording`).not.toMatch(/assistant|trợ lý/i);
      }

      const cmdGh = data.commands.projects.github as unknown as Record<string, unknown>;
      expect(typeof cmdGh.create_issue).toBe('string');
      expect(typeof cmdGh.create_issue_context).toBe('string');
      expect(typeof cmdGh.record_created_issue).toBe('string');
      expect((data.kernelErrors.codes as Record<string, string>).GITHUB_REPO_REQUIRED).toBeTruthy();
    }
    expect((viMessages.projects.github as Record<string, string>).inboundReopenLabel).toMatch(/[ăâđêôơưàáảãạ]/i);
  });

  it('renders branch copy button, review/CI badges with safe GitHub URL check, and Create GitHub Issue button when no issue is linked', () => {
    const htmlVi = renderLinks('vi');
    expect(htmlVi).toContain('data-testid="github-copy-branch-btn"');
    expect(htmlVi).toContain('fix/WEB-42-sua-loi-oauth-dang');
    expect(htmlVi).toContain('data-testid="github-create-issue-open-btn"');
    expect(htmlVi).toContain('Tạo GitHub Issue');

    testState.linksData = {
      githubEnabled: true,
      taskKey: 'WEB-42',
      links: [
        {
          id: '00000000-0000-4000-8000-000000000033',
          projectId: PROJECT_ID,
          taskId: TASK_ID,
          provider: 'github',
          repoFullName: 'octo-org/web-app',
          kind: 'pull_request',
          externalNumber: 12,
          externalUrl: 'https://github.com/octo-org/web-app/pull/12',
          externalTitle: 'Fix Safari redirect',
          externalState: 'open',
          branchName: 'fix/WEB-42-sua-loi-oauth-dang',
          authorLogin: 'dev1',
          linkSource: 'branch',
          closesTask: true,
          hydrating: false,
          tainted: true,
          lastOutboundState: null,
          lastOutboundAt: null,
          reviewState: 'approved',
          ciState: 'failure',
          ciDetailsUrl: 'https://github.com/octo-org/web-app/actions/runs/9001',
          lastCheckAt: '2027-02-01T12:00:00Z',
          latestCommitSha: null,
          latestCommitMessage: null,
          lastSyncedAt: '2027-02-01T12:00:00Z',
          createdAt: '2027-02-01T10:00:00Z',
        },
        {
          id: '00000000-0000-4000-8000-000000000034',
          projectId: PROJECT_ID,
          taskId: TASK_ID,
          provider: 'github',
          repoFullName: 'octo-org/web-app',
          kind: 'pull_request',
          externalNumber: 13,
          externalUrl: 'https://github.com/octo-org/web-app/pull/13',
          externalTitle: 'Spoofed CI link',
          externalState: 'open',
          branchName: null,
          authorLogin: null,
          linkSource: 'manual',
          closesTask: false,
          hydrating: false,
          tainted: true,
          lastOutboundState: null,
          lastOutboundAt: null,
          reviewState: 'changes_requested',
          ciState: 'pending',
          ciDetailsUrl: 'javascript:alert(1)',
          lastCheckAt: null,
          latestCommitSha: null,
          latestCommitMessage: null,
          lastSyncedAt: '2027-02-01T12:00:00Z',
          createdAt: '2027-02-01T10:00:00Z',
        },
      ],
    };

    const htmlPrEn = renderLinks('en');
    expect(htmlPrEn).toContain('Approved');
    expect(htmlPrEn).toContain('CI failing');
    expect(htmlPrEn).toContain('https://github.com/octo-org/web-app/actions/runs/9001');
    expect(htmlPrEn).toContain('Changes requested');
    expect(htmlPrEn).toContain('CI pending');
    expect(htmlPrEn).not.toContain('javascript:alert(1)');
    expect(htmlPrEn).toContain('data-testid="github-create-issue-open-btn"');

    // Linking an issue hides the Create GitHub Issue trigger cleanly.
    testState.linksData.links.push({
      id: '00000000-0000-4000-8000-000000000035',
      projectId: PROJECT_ID,
      taskId: TASK_ID,
      provider: 'github',
      repoFullName: 'octo-org/web-app',
      kind: 'issue',
      externalNumber: 99,
      externalUrl: 'https://github.com/octo-org/web-app/issues/99',
      externalTitle: 'Tracked issue',
      externalState: 'open',
      branchName: null,
      authorLogin: null,
      linkSource: 'manual',
      closesTask: true,
      hydrating: false,
      tainted: true,
      lastOutboundState: 'open',
      lastOutboundAt: '2027-02-01T12:00:00Z',
      reviewState: null,
      ciState: null,
      ciDetailsUrl: null,
      lastCheckAt: null,
      latestCommitSha: null,
      latestCommitMessage: null,
      lastSyncedAt: '2027-02-01T12:00:00Z',
      createdAt: '2027-02-01T10:00:00Z',
    });
    const withIssue = renderLinks('en');
    expect(withIssue).not.toContain('data-testid="github-create-issue-open-btn"');
  });

  it('keeps >= 44px touch targets across Slice 3 controls with zero em/en dashes', () => {
    const settingsSrc = readFileSync(join(APP_SRC, 'components/project-github-settings.tsx'), 'utf8');
    const linksSrc = readFileSync(join(APP_SRC, 'components/project-task-github-links.tsx'), 'utf8');
    const boardSrc = readFileSync(join(APP_SRC, 'components/project-board.tsx'), 'utf8');

    expect(settingsSrc).not.toMatch(/[\u2014\u2013]/);
    expect(linksSrc).not.toMatch(/[\u2014\u2013]/);
    expect(boardSrc).not.toMatch(/[\u2014\u2013]/);

    expect(settingsSrc).toMatch(/flex min-h-11[\s\S]*github-inbound-reopen-checkbox/);
    expect(linksSrc).toMatch(/className="min-h-11[^"]*"[\s\S]*data-testid="github-copy-branch-btn"/);
    expect(linksSrc).toMatch(/className="min-h-11[^"]*"[\s\S]*data-testid="github-create-issue-open-btn"/);
    expect(linksSrc).toMatch(/className="min-h-11[^"]*"[\s\S]*data-testid="github-create-issue-confirm-btn"/);
    expect(boardSrc).toMatch(/card-copy-branch-btn[\s\S]*size-11/);
  });
});
