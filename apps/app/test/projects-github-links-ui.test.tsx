// SPDX-License-Identifier: AGPL-3.0-only
// UI render tests for ProjectTaskGithubLinks (#5223): verifies PAT cached-only Vietnamese hint,
// App live-fetch omission of PAT hint, candidate rendering, and >= 44px / keyboard focus a11y classes.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubIssueMatchRpcResult, GithubTaskLinksQueryResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  linksData: {
    githubEnabled: true,
    taskKey: 'S2-1',
    links: [],
  } as GithubTaskLinksQueryResult,
  issueMatchData: undefined as GithubIssueMatchRpcResult | undefined,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: async () => testState.linksData });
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
    useQuery: () => ({
      data: testState.linksData,
      isPending: false,
      error: null,
    }),
    useMutation: (options?: { mutationFn?: () => unknown }) => {
      const isIssueMatch = String(options?.mutationFn ?? '').includes('aiIssueMatch');
      return {
        data: isIssueMatch ? testState.issueMatchData : undefined,
        isPending: false,
        error: null,
        mutate: () => undefined,
        reset: () => undefined,
      };
    },
  };
});

const { ProjectTaskGithubLinks } = await import('../src/components/project-task-github-links.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000011';
const TASK_ID = '00000000-0000-4000-8000-000000000022';

function renderLinks(locale: 'vi' | 'en') {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <ProjectTaskGithubLinks projectId={PROJECT_ID} taskId={TASK_ID} githubEnabled canWrite />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('ProjectTaskGithubLinks PAT cached-only aiIssueMatch UI (#5223)', () => {
  beforeEach(() => {
    testState.linksData = { githubEnabled: true, taskKey: 'S2-1', links: [] };
    testState.issueMatchData = undefined;
  });

  it('renders the Vietnamese cached-only hint on PAT-bound projects including empty results', () => {
    testState.issueMatchData = {
      ai: 'used',
      cachedOnly: true,
      inspectedCount: 1,
      candidates: [
        {
          candidateId: 'octo-org/core-api#42',
          repoFullName: 'octo-org/core-api',
          externalNumber: 42,
          externalUrl: 'https://github.com/octo-org/core-api/issues/42',
          externalTitle: 'Fix cached PAT candidate',
          authorLogin: 'hoa',
          updatedAt: '2027-02-01T10:00:00Z',
          reason: 'Khop tu khoa cached.',
          tainted: true,
          deterministic: false,
        },
      ],
    };

    const htmlVi = renderLinks('vi');
    expect(htmlVi).toContain('data-testid="github-issue-match-panel"');
    expect(htmlVi).toContain('data-testid="github-issue-match-cached-hint"');
    expect(htmlVi).toContain('tối đa 40 issue đã liên kết');
    expect(htmlVi).toContain('focus-visible:ring-2');
    expect(htmlVi).toContain('min-h-11');

    testState.issueMatchData = {
      ai: 'empty',
      cachedOnly: true,
      inspectedCount: 0,
      candidates: [],
    };
    const emptyPatVi = renderLinks('vi');
    expect(emptyPatVi).toContain('data-testid="github-issue-match-cached-hint"');
    expect(emptyPatVi).toContain('data-testid="github-issue-match-empty"');

    const htmlEn = renderLinks('en');
    expect(htmlEn).toContain('data-testid="github-issue-match-cached-hint"');
    expect(htmlEn).toContain('up to 40 cached linked issues');
  });

  it('omits the PAT cached-only hint when live GitHub App matching is active', () => {
    testState.issueMatchData = {
      ai: 'used',
      cachedOnly: false,
      inspectedCount: 2,
      candidates: [
        {
          candidateId: 'octo-org/core-api#210',
          repoFullName: 'octo-org/core-api',
          externalNumber: 210,
          externalUrl: 'https://github.com/octo-org/core-api/issues/210',
          externalTitle: 'Live GitHub App candidate',
          authorLogin: 'minh',
          updatedAt: '2027-02-01T11:00:00Z',
          reason: 'Khop tu khoa.',
          tainted: true,
          deterministic: false,
        },
      ],
    };

    const htmlVi = renderLinks('vi');
    expect(htmlVi).toContain('data-testid="github-issue-match-panel"');
    expect(htmlVi).not.toContain('data-testid="github-issue-match-cached-hint"');
  });
});
