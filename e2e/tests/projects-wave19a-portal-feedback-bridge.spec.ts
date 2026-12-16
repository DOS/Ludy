// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 19A Slice 2 (#8702, Refs #8697):
//   - Client Portal Feedback -> 1-Click Share to Project Comms (default channel + toast link jump)
//   - Client Portal Feedback -> 1-Click Create Revision Task (tainted = true + toast link open)
//   - Desktop & 360px mobile light/dark WCAG 2.2 AA & horizontal overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditPortalTab(page: Page, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Wave 19A Slice 2: Portal feedback 1-click Share to Comms & Create Revision Task + WCAG 2.2 AA audit (#8702)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w19a-s2'));
  const slug = await createOrg(page, 'Portal Bridge W19A Co');

  // 1) Create a project and a deliverable task
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Portal Bridge 19A');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Bàn giao trang chủ v1');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  // 2) Open Portal tab: create Client Portal link with client feedback enabled & allowlist task
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-portal')).toBeVisible();
  await page.getByTestId('view-toggle-portal').click();
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();

  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Cổng khách hàng 19A');
  await page.getByTestId('portal-create-feedback-toggle').click();
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  await expect(page.getByTestId('portal-one-time-url')).toBeVisible();
  const portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
  expect(portalUrl).toContain('/-/portal/');
  await page.keyboard.press('Escape');

  await page.getByTestId('portal-add-task-select').selectOption({ label: 'Bàn giao trang chủ v1' });
  await page.getByTestId('portal-add-task-btn').click();
  await expect(page.getByTestId('portal-allowlist-items')).toContainText('Bàn giao trang chủ v1');

  // 3) Unauthenticated client submits revision feedback on /-/portal/:token
  const publicContext = await browser.newContext({ viewport: { width: 1680, height: 900 } });
  const publicPage = await publicContext.newPage();
  try {
    await publicPage.goto(portalUrl);
    await expect(publicPage.getByTestId('portal-feedback-verdict')).toBeVisible();
    await publicPage.getByTestId('portal-feedback-deliverable').selectOption({ label: 'Bàn giao trang chủ v1' });
    await publicPage.getByTestId('portal-feedback-verdict').selectOption('changes_requested');
    await publicPage.getByTestId('portal-feedback-author').fill('Chị Lan');
    await publicPage.getByTestId('portal-feedback-body').fill('Cần đổi màu nút đăng ký và tăng cỡ chữ tiêu đề.');
    await publicPage.getByTestId('portal-feedback-submit-btn').click();
    await expect(publicPage.getByTestId('portal-feedback-success')).toBeVisible();
  } finally {
    await publicContext.close();
  }

  // 4) Reload Portal tab: verify client feedback card and 1-click Share to Comms
  await page.reload();
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();
  await expect(page.getByTestId('portal-feedback-list')).toContainText('Chị Lan');
  await expect(page.getByTestId('portal-feedback-list')).toContainText('Cần đổi màu nút đăng ký');

  // Click "Đưa vào Thảo luận" -> verify toast & jump straight to Comms thread
  const shareBtn = page.locator('[data-testid^="portal-feedback-share-comms-"]').first();
  await expect(shareBtn).toBeVisible();
  await expect(shareBtn).toContainText('Đưa vào Thảo luận');
  await shareBtn.click();

  const openThreadAction = page.locator('[data-toast] button', { hasText: 'Mở chủ đề' });
  await expect(openThreadAction).toBeVisible();
  await openThreadAction.click();

  await expect(page).toHaveURL(/[?&]view=comms/);
  await expect(page).toHaveURL(/[?&]channelId=/);
  await expect(page).toHaveURL(/[?&]threadId=/);
  await expect(page).toHaveURL(/[?&]messageId=/);
  await expect(page.getByTestId('comms-thread-title')).toContainText('Yêu cầu chỉnh sửa');
  await expect(page.getByTestId('comms-messages-list')).toContainText('Chị Lan');
  await expect(page.getByTestId('comms-messages-list')).toContainText('Cần đổi màu nút đăng ký');

  // 5) Return to Portal tab -> click "Tạo việc chỉnh sửa" -> verify task created & opens
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-portal')).toBeVisible();
  await page.getByTestId('view-toggle-portal').click();
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();

  const convertBtn = page.locator('[data-testid^="portal-feedback-convert-task-"]').first();
  await expect(convertBtn).toBeVisible();
  await convertBtn.click();

  const openTaskAction = page.locator('[data-toast] button', { hasText: 'Mở công việc' });
  await expect(openTaskAction).toBeVisible();
  await openTaskAction.click();

  const taskDialog = page.getByRole('dialog');
  await expect(taskDialog).toBeVisible();
  await expect(taskDialog.getByLabel('Tên việc')).toHaveValue('Chỉnh sửa: Bàn giao trang chủ v1');
  await expect(taskDialog.getByTestId('edit-task-priority-select')).toHaveValue('high');
  await page.keyboard.press('Escape');

  // Verify revision task is on the board as well
  await page.getByTestId('project-tab-work-items').click();
  await expect(page.getByTestId('project-board')).toContainText('Chỉnh sửa: Bàn giao trang chủ v1');

  // 6) WCAG 2.2 AA & 360px mobile overflow audit on Portal tab (light + dark)
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-portal')).toBeVisible();
  await page.getByTestId('view-toggle-portal').click();
  await expect(page.getByTestId('project-portal-panel')).toBeVisible();

  const problems: string[] = [];
  for (const [label, vp] of [
    ['desktop', { width: 1680, height: 900 }],
    ['mobile-360', { width: 360, height: 800 }],
  ] as const) {
    await page.setViewportSize(vp);
    for (const theme of ['light', 'dark'] as const) {
      problems.push(...(await auditPortalTab(page, theme, `portal-bridge-${label}`)));
    }
  }
  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
