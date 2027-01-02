// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 15I Slice 3 (#7804, Epic #7801):
//   1) Project Git Settings dialog: GitHub / GitLab / Bitbucket provider tabs, subgroup repo guidance, and webhook URL rotation
//   2) GitLab MR (!42) approved + passing CI and Bitbucket PR (#18) changes-requested + failing CI badges on board card & task detail,
//      deterministic 1-click Copy git branch name, and provider-aware Vy AI-off deterministic PR/MR summary
//   3) Provider-neutral Automation Studio copy (PR / MR trigger, starter template, and recommendation)
//   4) Axe WCAG 2.2 AA & 360px mobile horizontal overflow audits across light and dark themes
import { createHash, randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1680, height: 900 } });

interface SeedGitProviderInput {
  readonly orgId: string;
  readonly userId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly connectionProvider: 'gitlab_pat' | 'bitbucket_token';
  readonly gitProvider: 'gitlab' | 'bitbucket';
  readonly externalAccountId: string;
  readonly displayName: string;
  readonly taskKeyPrefix: string;
  readonly externalRepoId: string;
  readonly repoFullName: string;
  readonly externalNumber: number;
  readonly externalUrl: string;
  readonly externalTitle: string;
  readonly branchName: string;
  readonly authorLogin: string;
  readonly reviewState: 'approved' | 'changes_requested';
  readonly ciState: 'success' | 'failure';
  readonly ciDetailsUrl: string;
  readonly latestCommitSha: string;
  readonly latestCommitMessage: string;
}

function seedGitProviderLink(input: SeedGitProviderInput): void {
  const connId = randomUUID();
  const bindingId = randomUUID();
  const hookKeySha256 = createHash('sha256').update(randomUUID()).digest('hex');

  exec(
    `UPDATE ludy_projects.project_task
        SET task_number = 1
      WHERE org_id = :'orgId'::uuid
        AND project_id = :'projectId'::uuid
        AND task_id = :'taskId'::uuid`,
    { orgId: input.orgId, projectId: input.projectId, taskId: input.taskId },
  );

  exec(
    `INSERT INTO ludy_kernel.channel_connection (
       org_id, id, provider, external_account_id, display_name, status, connected_by
     ) VALUES (
       :'orgId'::uuid, :'connId'::uuid, :'connProvider', :'externalAccountId', :'displayName', 'active', :'userId'::uuid
     )`,
    {
      orgId: input.orgId,
      connId,
      connProvider: input.connectionProvider,
      externalAccountId: input.externalAccountId,
      displayName: input.displayName,
      userId: input.userId,
    },
  );

  exec(
    `INSERT INTO ludy_projects.github_webhook_hook (
       org_id, channel_connection_id, hook_key_sha256, created_by
     ) VALUES (
       :'orgId'::uuid, :'connId'::uuid, :'hookKeySha256', :'userId'::uuid
     )`,
    { orgId: input.orgId, connId, hookKeySha256, userId: input.userId },
  );

  exec(
    `INSERT INTO ludy_projects.github_project_binding (
       org_id, id, project_id, channel_connection_id, provider, github_enabled, task_key_prefix, next_task_number, created_by
     ) VALUES (
       :'orgId'::uuid, :'bindingId'::uuid, :'projectId'::uuid, :'connId'::uuid, :'gitProvider', true, :'taskKeyPrefix', 2, :'userId'::uuid
     )`,
    {
      orgId: input.orgId,
      bindingId,
      projectId: input.projectId,
      connId,
      gitProvider: input.gitProvider,
      taskKeyPrefix: input.taskKeyPrefix,
      userId: input.userId,
    },
  );

  exec(
    `INSERT INTO ludy_projects.github_project_repo (
       org_id, project_id, binding_id, provider, github_repo_id, external_repo_id, repo_full_name, default_branch, webhook_configured, created_by
     ) VALUES (
       :'orgId'::uuid, :'projectId'::uuid, :'bindingId'::uuid, :'gitProvider', NULL, :'externalRepoId', :'repoFullName', 'main', true, :'userId'::uuid
     )`,
    {
      orgId: input.orgId,
      projectId: input.projectId,
      bindingId,
      gitProvider: input.gitProvider,
      externalRepoId: input.externalRepoId,
      repoFullName: input.repoFullName,
      userId: input.userId,
    },
  );

  exec(
    `INSERT INTO ludy_projects.github_task_link (
       org_id, project_id, task_id, provider, repo_full_name, kind, external_number,
       external_url, external_title, external_state, branch_name, author_login,
       link_source, closes_task, hydrating, tainted, review_state, ci_state,
       ci_details_url, latest_commit_sha, latest_commit_message, last_check_at, created_by
     ) VALUES (
       :'orgId'::uuid, :'projectId'::uuid, :'taskId'::uuid, :'gitProvider', :'repoFullName', 'pull_request', (:'externalNumber')::integer,
       :'externalUrl', :'externalTitle', 'open', :'branchName', :'authorLogin',
       'branch', true, false, true, :'reviewState', :'ciState',
       :'ciDetailsUrl', :'latestCommitSha', :'latestCommitMessage', now(), :'userId'::uuid
     )`,
    {
      orgId: input.orgId,
      projectId: input.projectId,
      taskId: input.taskId,
      gitProvider: input.gitProvider,
      repoFullName: input.repoFullName,
      externalNumber: String(input.externalNumber),
      externalUrl: input.externalUrl,
      externalTitle: input.externalTitle,
      branchName: input.branchName,
      authorLogin: input.authorLogin,
      reviewState: input.reviewState,
      ciState: input.ciState,
      ciDetailsUrl: input.ciDetailsUrl,
      latestCommitSha: input.latestCommitSha,
      latestCommitMessage: input.latestCommitMessage,
      userId: input.userId,
    },
  );
}

async function createProjectViaUi(page: Page, slug: string, name: string): Promise<{ path: string; id: string }> {
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel('Tên dự án').fill(name);
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const path = new URL(page.url()).pathname;
  const id = path.split('/').at(-1) ?? '';
  return { path, id };
}

async function quickAddTask(page: Page, title: string): Promise<void> {
  const onboardingTrigger = page.getByTestId('empty-onboarding-add-task');
  const quickAddTrigger = page.getByTestId('quick-add-todo');
  await expect(onboardingTrigger.or(quickAddTrigger)).toBeVisible();
  if (await onboardingTrigger.isVisible()) {
    await onboardingTrigger.click();
    const addDialog = page.getByTestId('project-header-add-task-dialog');
    await addDialog.getByTestId('project-header-add-task-title').fill(title);
    await addDialog.getByTestId('project-header-add-task-submit').click();
    await expect(addDialog).toBeHidden();
    return;
  }
  await quickAddTrigger.click();
  const quickForm = page.getByTestId('quick-add-form-todo');
  await expect(quickForm).toBeVisible();
  await quickForm.getByLabel('Tên việc').fill(title);
  await quickForm.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(quickForm).toBeHidden();
}

async function checkHorizontalOverflow(page: Page, label: string, containerTestId?: string): Promise<string[]> {
  const problems: string[] = [];
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view) {
    problems.push(`${label}: page horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`);
  }
  if (containerTestId) {
    const boxWidths = await page.evaluate((testId) => {
      const el = document.querySelector(`[data-testid="${testId}"]`);
      if (!el) return null;
      return { scroll: el.scrollWidth, client: el.clientWidth };
    }, containerTestId);
    if (!boxWidths) {
      problems.push(`${label} [${containerTestId}]: container element not found for overflow check`);
    } else if (boxWidths.scroll > boxWidths.client + 1) {
      problems.push(`${label} [${containerTestId}]: horizontal overflow (${boxWidths.scroll}px > ${boxWidths.client}px)`);
    }
  }
  return problems;
}

async function runAxeAudit(page: Page, label: string, includeStructure: boolean): Promise<string[]> {
  const problems: string[] = [];
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  if (includeStructure) {
    const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
    for (const v of structure.violations) {
      problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
    }
  }
  return problems;
}

async function applyThemeAndGoto(page: Page, path: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

test('Wave 15I GitLab & Bitbucket parity: settings tabs, MR/PR badges, Vy AI-off summary, Automation Studio copy, and WCAG 2.2 AA (#7804)', async ({
  context,
  page,
}) => {
  test.setTimeout(240_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('proj-w15i-git');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Git Parity 15I Co');

  const gitlabProject = await createProjectViaUi(page, slug, 'GitLab Parity App');

  await test.step('Step 1: Project Git Settings dialog switches cleanly across GitHub, GitLab, and Bitbucket tabs', async () => {
    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-settings-button').click();
    await page.getByTestId('open-github-settings-button').click();

    const gitDialog = page.getByTestId('project-github-settings-dialog');
    await expect(gitDialog).toBeVisible();

    const githubTab = gitDialog.getByTestId('git-provider-tab-github');
    const gitlabTab = gitDialog.getByTestId('git-provider-tab-gitlab');
    const bitbucketTab = gitDialog.getByTestId('git-provider-tab-bitbucket');
    await expect(githubTab).toBeVisible();
    await expect(gitlabTab).toBeVisible();
    await expect(bitbucketTab).toBeVisible();

    // GitHub tab: verify App & PAT controls.
    await expect(gitDialog.getByTestId('github-tab-app')).toBeVisible();
    await gitDialog.getByTestId('github-tab-pat').click();
    await expect(gitDialog.getByTestId('github-pat-token-input')).toBeVisible();
    await expect(gitDialog.getByTestId('github-pat-secret-input')).toBeVisible();
    await expect(gitDialog.getByTestId('github-connect-pat-submit')).toBeVisible();

    // GitLab tab: verify token, webhook secret, display name, and GitLab Cloud host guidance.
    await gitlabTab.click();
    await expect(gitDialog.getByTestId('gitlab-connect-form')).toBeVisible();
    await expect(gitDialog.getByTestId('gitlab-token-input')).toBeVisible();
    await expect(gitDialog.getByTestId('gitlab-secret-input')).toBeVisible();
    await expect(gitDialog.getByTestId('gitlab-display-name-input')).toBeVisible();
    await expect(gitDialog.getByTestId('gitlab-connect-submit')).toBeVisible();
    await expect(gitDialog).toContainText('https://gitlab.com');

    // Bitbucket tab: verify workspace slug, token, webhook secret, and submit controls.
    await bitbucketTab.click();
    await expect(gitDialog.getByTestId('bitbucket-connect-form')).toBeVisible();
    await expect(gitDialog.getByTestId('bitbucket-workspace-input')).toBeVisible();
    await expect(gitDialog.getByTestId('bitbucket-token-input')).toBeVisible();
    await expect(gitDialog.getByTestId('bitbucket-secret-input')).toBeVisible();
    await expect(gitDialog.getByTestId('bitbucket-display-name-input')).toBeVisible();
    await expect(gitDialog.getByTestId('bitbucket-connect-submit')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(gitDialog).toBeHidden();
  });

  const [meta] = sql<{ org_id: string; user_id: string }>(
    `SELECT t.org_id, u.id AS user_id
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.user_account u ON lower(u.email) = lower(:'email')
      WHERE t.slug = :'slug'`,
    { slug, email },
  );
  if (!meta) throw new Error('Expected seeded org and user');
  const orgId = meta.org_id;
  const userId = meta.user_id;

  await test.step('Step 2A: GitLab MR !42 badges, approved + passing CI, subgroup repo settings, branch copy, and Vy AI-off summary', async () => {
    await quickAddTask(page, 'Đồng bộ GitLab MR');

    const [taskRow] = sql<{ task_id: string }>(
      `SELECT pt.task_id
         FROM ludy_projects.project_task pt
        WHERE pt.org_id = :'orgId'::uuid
          AND pt.project_id = :'projectId'::uuid
        ORDER BY pt.created_at DESC
        LIMIT 1`,
      { orgId, projectId: gitlabProject.id },
    );
    if (!taskRow) throw new Error('Expected created GitLab project task');

    seedGitProviderLink({
      orgId,
      userId,
      projectId: gitlabProject.id,
      taskId: taskRow.task_id,
      connectionProvider: 'gitlab_pat',
      gitProvider: 'gitlab',
      externalAccountId: `gl-user-701:${gitlabProject.id}`,
      displayName: 'Acme GitLab Cloud',
      taskKeyPrefix: 'WEB',
      externalRepoId: '9001',
      repoFullName: 'acme/platform/web',
      externalNumber: 42,
      externalUrl: 'https://gitlab.com/acme/platform/web/-/merge_requests/42',
      externalTitle: 'Sync GitLab MR pipeline status',
      branchName: 'feat/web-1-gitlab-sync',
      authorLogin: 'linh.dev',
      reviewState: 'approved',
      ciState: 'success',
      ciDetailsUrl: 'https://gitlab.com/acme/platform/web/-/pipelines/901',
      latestCommitSha: 'a1b2c3d4e5f6',
      latestCommitMessage: 'feat: verify GitLab pipeline webhook',
    });

    await page.reload();
    await page.waitForLoadState('networkidle');

    // Verify task card badges and safe GitLab pipeline link.
    await expect(page.getByTestId('task-github-key')).toContainText('WEB-1');
    await expect(page.getByTestId('task-github-link-count')).toContainText('GitLab: 1');
    await expect(page.getByTestId('task-git-branch-badge')).toContainText('feat/web-1-gitlab-sync');
    await expect(page.getByTestId('task-git-commit-badge')).toContainText('a1b2c3d');
    await expect(page.getByTestId('task-github-review-badge')).toContainText('Đã duyệt PR/MR');
    const cardCiLink = page.getByTestId('task-github-ci-badge');
    await expect(cardCiLink).toContainText('CI đạt');
    await expect(cardCiLink).toHaveAttribute('href', 'https://gitlab.com/acme/platform/web/-/pipelines/901');

    // Copy deterministic git branch name from task card.
    await page.getByTestId('card-copy-branch-btn').first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('chore/WEB-1-dong-bo-gitlab-mr');

    // Verify bound GitLab Settings dialog: subgroup repo guidance + live webhook URL rotation control.
    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-github-menu-item').click();
    const gitDialog = page.getByTestId('project-github-settings-dialog');
    await expect(gitDialog).toBeVisible();
    await expect(gitDialog.getByTestId('git-binding-provider-badge')).toHaveText('GitLab');
    await expect(gitDialog.getByTestId('github-pat-hook-standing')).toContainText('Webhook hoạt động');
    await expect(gitDialog.getByTestId('github-bound-repo-item')).toContainText('acme/platform/web');
    await expect(gitDialog).toContainText('hỗ trợ cả nhóm con GitLab');

    const rotateBtn = gitDialog.getByTestId('rotate-pat-hook-button');
    await expect(rotateBtn).toBeVisible();
    await rotateBtn.click();
    const webhookBanner = gitDialog.getByTestId('github-webhook-url-banner');
    await expect(webhookBanner).toBeVisible();
    await expect(webhookBanner).toContainText('X-Gitlab-Token');
    await expect(webhookBanner.locator('#github-webhook-url-readonly')).toHaveValue(/\/api\/projects\/gitlab\/webhook\/.+/);
    await page.keyboard.press('Escape');
    await expect(gitDialog).toBeHidden();

    // Open Task Detail dialog: check GitLab MR !42 badges, branch/SHA chips, clipboard copy, and Vy AI-off summary.
    await page.locator('[data-testid="project-task-card"] button[aria-label^="Sửa "]').first().click();
    const editDialog = page.getByTestId('edit-project-task-dialog');
    await expect(editDialog).toBeVisible();

    const linksSection = editDialog.getByTestId('project-task-github-links');
    await expect(linksSection).toBeVisible();
    await expect(linksSection.getByTestId('task-dialog-github-key')).toContainText('WEB-1');
    await expect(linksSection.getByTestId('git-link-provider-badge')).toContainText('GitLab MR !42');
    await expect(linksSection.getByTestId('github-link-review-badge')).toContainText('Đã duyệt PR/MR');
    const detailCiLink = linksSection.getByTestId('github-link-ci-badge');
    await expect(detailCiLink).toContainText('CI đạt');
    await expect(detailCiLink).toHaveAttribute('href', 'https://gitlab.com/acme/platform/web/-/pipelines/901');
    await expect(linksSection.getByTestId('git-link-branch-badge')).toContainText('feat/web-1-gitlab-sync');
    await expect(linksSection.getByTestId('git-link-commit-badge')).toContainText('a1b2c3d');
    await expect(linksSection.getByTestId('github-link-tainted-badge')).toBeVisible();

    await linksSection.getByTestId('github-copy-branch-btn').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('chore/WEB-1-dong-bo-gitlab-mr');

    await linksSection.getByTestId('github-pr-summary-btn').click();
    const gitlabSummary = linksSection.getByTestId('github-pr-summary-fallback');
    await expect(gitlabSummary).toBeVisible();
    await expect(gitlabSummary).toContainText('GitLab');
    await expect(gitlabSummary).toContainText('MR');
    await expect(gitlabSummary).toContainText('acme/platform/web!42');
    await expect(gitlabSummary).toContainText('đã duyệt');
    await expect(gitlabSummary).toContainText('CI đạt');

    await page.keyboard.press('Escape');
    await expect(editDialog).toBeHidden();
  });

  await test.step('Step 2B: Bitbucket PR #18 badges, changes-requested + failing CI, branch copy, and Vy AI-off summary', async () => {
    const bitbucketProject = await createProjectViaUi(page, slug, 'Bitbucket Parity API');
    await quickAddTask(page, 'Sửa chữ ký webhook Bitbucket');

    const [taskRow] = sql<{ task_id: string }>(
      `SELECT pt.task_id
         FROM ludy_projects.project_task pt
        WHERE pt.org_id = :'orgId'::uuid
          AND pt.project_id = :'projectId'::uuid
        ORDER BY pt.created_at DESC
        LIMIT 1`,
      { orgId, projectId: bitbucketProject.id },
    );
    if (!taskRow) throw new Error('Expected created Bitbucket project task');

    seedGitProviderLink({
      orgId,
      userId,
      projectId: bitbucketProject.id,
      taskId: taskRow.task_id,
      connectionProvider: 'bitbucket_token',
      gitProvider: 'bitbucket',
      externalAccountId: `acme-ws:${bitbucketProject.id}`,
      displayName: 'Acme Bitbucket Cloud',
      taskKeyPrefix: 'API',
      externalRepoId: '{bb-repo-18}',
      repoFullName: 'acme-ws/api',
      externalNumber: 18,
      externalUrl: 'https://bitbucket.org/acme-ws/api/pull-requests/18',
      externalTitle: 'Harden Bitbucket HMAC verification',
      branchName: 'fix/api-1-bitbucket-hmac',
      authorLogin: 'minh.dev',
      reviewState: 'changes_requested',
      ciState: 'failure',
      ciDetailsUrl: 'https://bitbucket.org/acme-ws/api/pipelines/results/77',
      latestCommitSha: 'f6e5d4c3b2a1',
      latestCommitMessage: 'fix: constant-time webhook HMAC',
    });

    await page.reload();
    await page.waitForLoadState('networkidle');

    // Verify task card badges and safe Bitbucket pipeline link.
    await expect(page.getByTestId('task-github-key')).toContainText('API-1');
    await expect(page.getByTestId('task-github-link-count')).toContainText('Bitbucket: 1');
    await expect(page.getByTestId('task-git-branch-badge')).toContainText('fix/api-1-bitbucket-hmac');
    await expect(page.getByTestId('task-git-commit-badge')).toContainText('f6e5d4c');
    await expect(page.getByTestId('task-github-review-badge')).toContainText('Cần sửa theo góp ý');
    const cardCiLink = page.getByTestId('task-github-ci-badge');
    await expect(cardCiLink).toContainText('CI lỗi');
    await expect(cardCiLink).toHaveAttribute('href', 'https://bitbucket.org/acme-ws/api/pipelines/results/77');

    await page.getByTestId('card-copy-branch-btn').first().click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('chore/API-1-sua-chu-ky-webhook-bitbucket');

    // Open Task Detail dialog: check Bitbucket PR #18 badges and Vy AI-off summary.
    await page.locator('[data-testid="project-task-card"] button[aria-label^="Sửa "]').first().click();
    const editDialog = page.getByTestId('edit-project-task-dialog');
    await expect(editDialog).toBeVisible();

    const linksSection = editDialog.getByTestId('project-task-github-links');
    await expect(linksSection).toBeVisible();
    await expect(linksSection.getByTestId('git-link-provider-badge')).toContainText('Bitbucket PR #18');
    await expect(linksSection.getByTestId('github-link-review-badge')).toContainText('Cần sửa theo góp ý');
    const detailCiLink = linksSection.getByTestId('github-link-ci-badge');
    await expect(detailCiLink).toContainText('CI lỗi');
    await expect(detailCiLink).toHaveAttribute('href', 'https://bitbucket.org/acme-ws/api/pipelines/results/77');
    await expect(linksSection.getByTestId('git-link-branch-badge')).toContainText('fix/api-1-bitbucket-hmac');
    await expect(linksSection.getByTestId('git-link-commit-badge')).toContainText('f6e5d4c');
    await expect(linksSection.getByTestId('github-link-tainted-badge')).toBeVisible();

    await linksSection.getByTestId('github-pr-summary-btn').click();
    const bbSummary = linksSection.getByTestId('github-pr-summary-fallback');
    await expect(bbSummary).toBeVisible();
    await expect(bbSummary).toContainText('Bitbucket');
    await expect(bbSummary).toContainText('PR');
    await expect(bbSummary).toContainText('acme-ws/api#18');
    await expect(bbSummary).toContainText('cần sửa');
    await expect(bbSummary).toContainText('CI lỗi');

    await page.keyboard.press('Escape');
    await expect(editDialog).toBeHidden();
  });

  await test.step('Step 3: Automation Studio displays provider-neutral PR / MR copy (GitHub, GitLab, Bitbucket)', async () => {
    await page.goto(gitlabProject.path);
    await page.waitForLoadState('networkidle');

    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-automations-button').click();

    const autoDialog = page.getByTestId('project-automations-dialog');
    await expect(autoDialog).toBeVisible();
    await expect(autoDialog.getByTestId('project-automation-studio')).toBeVisible();

    const prMergedCard = autoDialog.getByTestId('automation-template-card-pr_merged_done');
    await expect(prMergedCard).toBeVisible();
    await expect(prMergedCard).toContainText('Tự động hoàn thành khi gộp PR / MR');
    await expect(prMergedCard).toContainText('PR / MR (GitHub, GitLab, Bitbucket)');
    await expect(prMergedCard).toContainText('PR / MR đã gộp (GitHub, GitLab, Bitbucket)');

    const triggerOption = autoDialog.locator('[data-testid="automations-rule-trigger-select"] option[value="github.pr_merged"]');
    await expect(triggerOption).toHaveText('PR / MR đã gộp (GitHub, GitLab, Bitbucket)');

    const recommendationsBanner = autoDialog.getByTestId('automation-recommendations-banner');
    await expect(recommendationsBanner).toBeVisible();
    await expect(recommendationsBanner).toContainText('PR / MR');

    await page.keyboard.press('Escape');
    await expect(autoDialog).toBeHidden();
  });

  await test.step('Step 4: Axe WCAG 2.2 AA and 360px mobile overflow audits in light and dark themes', async () => {
    const problems: string[] = [];

    const auditProjectSurfaces = async (viewportLabel: string, theme: 'light' | 'dark') => {
      await applyThemeAndGoto(page, gitlabProject.path, theme);
      await expect(page.getByTestId('task-github-key')).toBeVisible();

      // 1) Board page
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} board`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} board`, true)));

      // 2) Task Detail dialog with GitLab MR badges & Vy AI-off summary
      const desktopEditBtn = page.getByRole('button', { name: 'Sửa Đồng bộ GitLab MR' });
      if ((await desktopEditBtn.count()) > 0 && (await desktopEditBtn.first().isVisible())) {
        await desktopEditBtn.first().click();
      } else {
        const listRow = page.locator('[data-testid="project-list-row"]', { hasText: 'Đồng bộ GitLab MR' }).first();
        await listRow.getByTestId('list-row-menu-trigger').click();
        await page.getByTestId('task-menu-edit-item').click();
      }
      const editDialog = page.getByTestId('edit-project-task-dialog');
      await expect(editDialog).toBeVisible();
      const linksSection = editDialog.getByTestId('project-task-github-links');
      await expect(linksSection.getByTestId('git-link-provider-badge')).toBeVisible();
      await linksSection.getByTestId('github-pr-summary-btn').click();
      await expect(linksSection.getByTestId('github-pr-summary-fallback')).toBeVisible();
      problems.push(
        ...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} task-detail`, 'project-task-github-links')),
      );
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} task-detail`, false)));
      await page.keyboard.press('Escape');
      await expect(editDialog).toBeHidden();

      // 3) Project Git Settings dialog
      await page.getByTestId('project-actions-menu-trigger').click();
      await page.getByTestId('project-github-menu-item').click();
      const gitDialog = page.getByTestId('project-github-settings-dialog');
      await expect(gitDialog).toBeVisible();
      await expect(gitDialog.getByTestId('git-binding-provider-badge')).toBeVisible();
      problems.push(
        ...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} git-settings`, 'project-github-settings-dialog')),
      );
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} git-settings`, false)));
      await page.keyboard.press('Escape');
      await expect(gitDialog).toBeHidden();

      // 4) Automation Studio dialog
      await page.getByTestId('project-actions-menu-trigger').click();
      await page.getByTestId('project-automations-button').click();
      const autoDialog = page.getByTestId('project-automations-dialog');
      await expect(autoDialog).toBeVisible();
      await expect(autoDialog.getByTestId('automation-template-card-pr_merged_done')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} automations`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} automations`, false)));
      await page.keyboard.press('Escape');
      await expect(autoDialog).toBeHidden();
    };

    // Desktop light & dark
    await auditProjectSurfaces('desktop', 'light');
    await auditProjectSurfaces('desktop', 'dark');

    // 360px mobile light & dark
    await page.setViewportSize({ width: 360, height: 800 });
    await auditProjectSurfaces('mobile-360', 'light');
    await auditProjectSurfaces('mobile-360', 'dark');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
