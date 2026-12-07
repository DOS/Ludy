// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 12 Slice 3 (#6488, ADR-0065 D3):
//   - Project GitHub Settings opt-in inbound_reopen_on_issue_reopened toggle (>= 44px touch target)
//   - 1-click normalized git branch copy on board card & task detail dialog
//   - PR review_state & ci_state semantic badges with safe https://github.com/ link
//   - Explicit human confirmation modal before creating a GitHub Issue
//   - Light, dark, and 360px mobile WCAG 2.2 AA accessibility & overflow checks
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('deeper GitHub sync controls: reopen toggle, branch copy, review/CI badges, and create issue confirmation (#6488)', async ({
  context,
  page,
}) => {
  test.setTimeout(180_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-dp-s3'));
  const slug = await createOrg(page, 'GitHub Sync S3 Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await sidebar.getByRole('list', { name: 'Ứng dụng' }).getByRole('link', { name: 'Cộng tác', exact: true }).click();
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('GitHub Sync Pro');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/projects/[0-9a-f-]+$`));

  const projectUrl = new URL(page.url());
  const projectPath = projectUrl.pathname;
  const projectId = projectPath.split('/').at(-1) ?? '';

  // Create one task in To do
  await page.getByTestId('quick-add-todo').click();
  const quickForm = page.getByTestId('quick-add-form-todo');
  await quickForm.getByLabel('Tên việc').fill('Sửa lỗi đồng bộ Đặng');
  await quickForm.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(quickForm).toBeHidden();

  const bindingState = {
    id: '00000000-0000-4000-8000-000000000101',
    projectId,
    channelConnectionId: '00000000-0000-4000-8000-000000000102',
    provider: 'github_app',
    connectionDisplayName: 'octo-org',
    connectionStatus: 'active',
    externalAccountId: '777',
    githubEnabled: true,
    taskKeyPrefix: 'WEB',
    nextTaskNumber: 2,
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
        id: '00000000-0000-4000-8000-000000000103',
        githubRepoId: '1001',
        repoFullName: 'octo-org/web-app',
        defaultBranch: 'main',
        webhookConfigured: true,
        lastEventAt: null,
        createdAt: '2027-02-01T00:00:00Z',
      },
    ],
    updatedAt: '2027-02-01T00:00:00Z',
  };

  let savedReopenFlag = false;
  let createIssueRequested = false;

  await page.route('**/api/rpc/projects/board', async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as {
      json?: {
        project?: Record<string, unknown>;
        tasks?: Array<Record<string, unknown>>;
      };
    };
    if (json.json?.project) {
      json.json.project.githubEnabled = true;
      json.json.project.taskKeyPrefix = 'WEB';
    }
    if (Array.isArray(json.json?.tasks)) {
      json.json.tasks = json.json.tasks.map((task, idx) => ({
        ...task,
        taskNumber: idx + 1,
        taskKey: `WEB-${idx + 1}`,
        githubLinkCount: 1,
        githubReviewState: 'approved',
        githubCiState: 'failure',
        githubCiDetailsUrl: 'https://github.com/octo-org/web-app/actions/runs/77',
      }));
    }
    await route.fulfill({ response, json });
  });

  await page.route('**/api/rpc/projects/github/bindingGet', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          brokerConfigured: true,
          appConfigured: true,
          appSlug: 'ludy-test',
          binding: bindingState,
        },
      }),
    });
  });

  await page.route('**/api/rpc/projects/github/bindingSave', async (route) => {
    const req = route.request().postDataJSON() as { json?: { inboundReopenOnIssueReopened?: boolean } };
    savedReopenFlag = Boolean(req.json?.inboundReopenOnIssueReopened);
    bindingState.inboundReopenOnIssueReopened = savedReopenFlag;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ json: { binding: bindingState, backfilledCount: 0 } }),
    });
  });

  await page.route('**/api/rpc/projects/github/syncLog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ json: { entries: [] } }),
    });
  });

  await page.route('**/api/rpc/projects/github/taskLinks', async (route) => {
    const req = route.request().postDataJSON() as { json?: { taskId?: string } } | null;
    const taskId = req?.json?.taskId ?? '00000000-0000-4000-8000-000000000999';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          githubEnabled: true,
          taskKey: 'WEB-1',
          links: [
            {
              id: '00000000-0000-4000-8000-000000000201',
              projectId,
              taskId,
              repoFullName: 'octo-org/web-app',
              kind: 'pull_request',
              externalNumber: 42,
              externalUrl: 'https://github.com/octo-org/web-app/pull/42',
              externalTitle: 'Sync fix PR',
              externalState: 'open',
              branchName: 'chore/WEB-1-sua-loi-dong-bo-dang',
              authorLogin: 'dev',
              linkSource: 'branch',
              closesTask: true,
              hydrating: false,
              tainted: true,
              lastOutboundState: null,
              lastOutboundAt: null,
              reviewState: 'approved',
              ciState: 'failure',
              ciDetailsUrl: 'https://github.com/octo-org/web-app/actions/runs/77',
              lastCheckAt: '2027-02-01T12:00:00Z',
              lastSyncedAt: '2027-02-01T12:00:00Z',
              createdAt: '2027-02-01T10:00:00Z',
            },
          ],
        },
      }),
    });
  });

  await page.route('**/api/rpc/projects/github/createIssue', async (route) => {
    createIssueRequested = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          queued: true,
          alreadyLinked: false,
          existingLink: null,
          repoFullName: 'octo-org/web-app',
          title: 'Sửa lỗi đồng bộ Đặng',
        },
      }),
    });
  });

  // Reload to exercise live board with GitHub enabled + badges + copy branch on card.
  await page.reload();
  await page.waitForLoadState('networkidle');

  await expect(page.getByTestId('task-github-key')).toContainText('WEB-1');
  await expect(page.getByTestId('task-github-review-badge')).toContainText('Đã duyệt PR');
  await expect(page.getByTestId('task-github-ci-badge')).toContainText('CI lỗi');

  await page.getByTestId('card-copy-branch-btn').first().click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('chore/WEB-1-sua-loi-dong-bo-dang');

  // Toggle inbound_reopen_on_issue_reopened in Project GitHub settings.
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-settings-button').click();
  await page.getByTestId('open-github-settings-button').click();
  const reopenToggle = page.getByTestId('github-inbound-reopen-checkbox');
  await expect(reopenToggle).toBeVisible();
  await reopenToggle.click();
  await page.getByTestId('github-save-settings-btn').click();
  expect(savedReopenFlag).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-github-settings-dialog')).toBeHidden();

  // Open Edit task dialog: check PR badges, branch copy, and explicit Create GitHub Issue confirmation dialog.
  await page.locator('[data-testid="project-task-card"] button[aria-label^="Sửa "]').first().click();
  await expect(page.getByTestId('edit-project-task-dialog')).toBeVisible();
  await expect(page.getByTestId('github-copy-branch-btn')).toBeVisible();
  await expect(page.getByTestId('github-link-review-badge')).toContainText('Đã duyệt PR');
  await expect(page.getByTestId('github-link-ci-badge')).toContainText('CI lỗi');

  await page.getByTestId('github-create-issue-open-btn').click();
  await expect(page.getByTestId('github-create-issue-dialog')).toBeVisible();
  await page.getByTestId('github-create-issue-confirm-btn').click();
  expect(createIssueRequested).toBe(true);
  await expect(page.getByTestId('github-create-issue-notice')).toContainText('octo-org/web-app');
  await page.keyboard.press('Escape');

  // Accessibility & horizontal overflow audits across light, dark, and 360px mobile viewports.
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, projectPath, 'light')));
  problems.push(...(await auditScreen(page, projectPath, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, projectPath, 'light')));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
