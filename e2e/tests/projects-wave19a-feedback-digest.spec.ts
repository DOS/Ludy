// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 19A Slice 4 (#8704, Refs #8697):
//   1) Seed a project, deliverable task, client portal link, curated task, and client feedback via API
//   2) Open Client Portal tab and click "Nhờ Vy tổng hợp phản hồi khách"
//   3) Verify deterministic AI-off digest card renders badge, verdict summary chips, summary, and grouped items
//   4) Click "Dùng câu trả lời nháp" -> verify reply input is prefilled without auto-sending
//   5) Click "Tạo việc chỉnh sửa" -> confirm inline editable title -> verify clickable task chip opens task dialog
//   6) Desktop (light & dark) and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditCurrentPage(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('Wave 19A Slice 4 @Vy Client Feedback Digest, draft reply prefill, and human-confirmed revision task E2E (#8704)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w19a4'));
  const slug = await createOrg(page, 'Portal Digest Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Tổng Hợp Phản Hồi Cổng');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const projectId = projectPath.split('/').pop() ?? '';
  expect(projectId).toBeTruthy();

  const session = await storedSession(page);
  expect(session?.access_token).toBeTruthy();
  const rpcHeaders = {
    authorization: `Bearer ${session?.access_token ?? ''}`,
    'x-ludy-org': slug,
    'content-type': 'application/json',
  };

  // 1) Seed a project task, portal link, curated deliverable, and two client feedback rows
  const taskRes = await page.request.post('/api/rpc/projects/createTask', {
    headers: rpcHeaders,
    data: {
      json: {
        projectId,
        title: 'Thiết kế trang chủ',
        assigneePositionId: null,
        idempotencyKey: randomUUID(),
      },
    },
  });
  expect(taskRes.status(), await taskRes.text()).toBe(200);
  const taskBody = (await taskRes.json()) as { json?: { taskId?: string } };
  const taskId = taskBody.json?.taskId ?? '';
  expect(taskId).toBeTruthy();

  const linkRes = await page.request.post('/api/rpc/projects/portal/linkCreate', {
    headers: rpcHeaders,
    data: {
      json: {
        projectId,
        label: 'Cổng Khách Hàng Acme Q4',
        allowClientFeedback: true,
        showDueDate: true,
        expiresInDays: 30,
      },
    },
  });
  expect(linkRes.status(), await linkRes.text()).toBe(200);
  const linkBody = (await linkRes.json()) as { json?: { link?: { id?: string }; token?: string } };
  const portalLinkId = linkBody.json?.link?.id ?? '';
  const portalToken = linkBody.json?.token ?? '';
  expect(portalLinkId).toBeTruthy();
  expect(portalToken).toBeTruthy();

  const addTaskRes = await page.request.post('/api/rpc/projects/portal/taskAdd', {
    headers: rpcHeaders,
    data: {
      json: {
        portalLinkId,
        taskId,
        clientTitle: 'Trang chủ phiên bản 1',
        idempotencyKey: randomUUID(),
      },
    },
  });
  expect(addTaskRes.status(), await addTaskRes.text()).toBe(200);
  const addTaskBody = (await addTaskRes.json()) as { json?: { portalTask?: { id?: string } } };
  const portalTaskId = addTaskBody.json?.portalTask?.id ?? '';
  expect(portalTaskId).toBeTruthy();

  const changesRes = await page.request.post('/api/projects/portal/feedback', {
    headers: { 'content-type': 'application/json' },
    data: {
      token: portalToken,
      portalTaskId,
      verdict: 'changes_requested',
      authorName: 'Anh Tuấn',
      body: 'Cần phóng to nút đăng ký đầu trang chủ để dễ bấm trên điện thoại.',
    },
  });
  expect(changesRes.status(), await changesRes.text()).toBe(201);
  const changesBody = (await changesRes.json()) as { feedback?: { id?: string } };
  const changesFeedbackId = changesBody.feedback?.id ?? '';
  expect(changesFeedbackId).toBeTruthy();

  const approvedRes = await page.request.post('/api/projects/portal/feedback', {
    headers: { 'content-type': 'application/json' },
    data: {
      token: portalToken,
      portalTaskId,
      verdict: 'approved',
      authorName: 'Chị Mai',
      body: 'Bố cục tổng thể đẹp, đồng ý giữ nguyên phần giới thiệu.',
    },
  });
  expect(approvedRes.status(), await approvedRes.text()).toBe(201);

  // 2) Open Client Portal tab and trigger "Nhờ Vy tổng hợp phản hồi khách"
  const portalUrl = `${projectPath}?view=portal`;
  await page.goto(portalUrl);
  await expect(page.getByTestId('portal-feedback-card')).toBeVisible();

  const triggerBtn = page.getByTestId('portal-feedback-digest-trigger');
  await expect(triggerBtn).toBeVisible();
  await expect(triggerBtn).toContainText('Nhờ Vy tổng hợp phản hồi khách');
  await triggerBtn.click();

  // 3) Verify deterministic AI-off digest card & counts
  const digestPanel = page.getByTestId('portal-feedback-digest-panel');
  await expect(digestPanel).toBeVisible();
  await expect(page.getByTestId('portal-feedback-digest-source-badge')).toContainText('Tổng hợp theo quy tắc');
  await expect(page.getByTestId('portal-feedback-digest-stats')).toContainText('1 cần chỉnh sửa');
  await expect(page.getByTestId('portal-feedback-digest-stats')).toContainText('1 đã duyệt');
  await expect(page.getByTestId('portal-feedback-digest-stats')).toContainText('2 chưa phản hồi');
  await expect(page.getByTestId('portal-feedback-digest-summary')).toContainText('2 phản hồi');

  const digestItem = page.getByTestId(`portal-feedback-digest-item-${changesFeedbackId}`);
  await expect(digestItem).toBeVisible();
  await expect(digestItem).toContainText('Cần phóng to nút đăng ký đầu trang chủ để dễ bấm trên điện thoại.');

  // Audit light desktop with feedback digest expanded
  const problems: string[] = [];
  problems.push(...(await auditCurrentPage(page, 'light desktop portal-feedback-digest-open')));

  // 4) Human-confirmed draft reply prefill (NEVER auto-sends)
  const expectedDraftReply = (
    await digestItem.getByTestId(`portal-feedback-digest-draft-reply-${changesFeedbackId}`).innerText()
  ).trim();
  expect(expectedDraftReply.length).toBeGreaterThan(10);

  await digestItem.getByTestId(`portal-feedback-digest-use-reply-${changesFeedbackId}`).click();
  const replyInput = page.getByTestId(`portal-feedback-reply-input-${changesFeedbackId}`);
  await expect(replyInput).toHaveValue(expectedDraftReply);
  await expect(page.getByTestId(`portal-feedback-row-${changesFeedbackId}`)).not.toContainText('Trả lời bởi');

  // 5) Human-confirmed inline revision task creation
  const createTaskBtn = digestItem.getByTestId(`portal-feedback-digest-create-task-${changesFeedbackId}`);
  await expect(createTaskBtn).toContainText('Tạo việc chỉnh sửa');
  await createTaskBtn.click();

  const confirmForm = digestItem.getByTestId(`portal-feedback-digest-confirm-form-${changesFeedbackId}`);
  await expect(confirmForm).toBeVisible();
  const titleInput = confirmForm.getByTestId(`portal-feedback-digest-confirm-title-${changesFeedbackId}`);
  await expect(titleInput).toHaveValue(/Chỉnh sửa/);
  await titleInput.fill('Phóng to nút đăng ký đầu trang chủ trên điện thoại');
  await confirmForm.getByTestId(`portal-feedback-digest-confirm-submit-${changesFeedbackId}`).click();

  const createdChip = digestItem.getByTestId(`portal-feedback-digest-created-task-${changesFeedbackId}`);
  await expect(createdChip).toBeVisible();
  await createdChip.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();

  // 6) Dark desktop and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks
  await page.evaluate(() => localStorage.setItem('ludy-theme', 'dark'));
  await page.goto(portalUrl);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await page.getByTestId('portal-feedback-digest-trigger').click();
  await expect(page.getByTestId('portal-feedback-digest-panel')).toBeVisible();
  problems.push(...(await auditCurrentPage(page, 'dark desktop portal-feedback-digest-open')));

  await page.setViewportSize({ width: 360, height: 800 });
  await page.evaluate(() => localStorage.setItem('ludy-theme', 'light'));
  await page.goto(portalUrl);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('portal-feedback-digest-trigger').click();
  await expect(page.getByTestId('portal-feedback-digest-panel')).toBeVisible();
  problems.push(...(await auditCurrentPage(page, 'light 360px mobile portal-feedback-digest-open')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
