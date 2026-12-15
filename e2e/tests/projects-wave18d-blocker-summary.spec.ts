// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 18D Slice 4 (#8658, Refs #8654):
//   1) Seed a weekly check-in with blocker via RPC
//   2) Open Project Comms and click "Nhờ Vy tổng hợp điểm nghẽn tuần"
//   3) Verify deterministic AI-off summary card renders badge, counts, summary paragraph, and blocker card
//   4) Click "Tạo việc xử lý điểm nghẽn" -> verify human confirmation step -> confirm task creation
//   5) Verify linked task chip replaces button and opens Task Detail cleanly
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

test('Wave 18D Slice 4 @Vy Weekly Check-in Blocker Summary & human-confirmed task creation E2E (#8658)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w18d4'));
  const slug = await createOrg(page, 'Blocker Summary Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Tổng Hợp Điểm Nghẽn');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const projectId = projectPath.split('/').pop() ?? '';
  expect(projectId).toBeTruthy();

  // 1) Seed a weekly blocked check-in via authenticated RPC
  const session = await storedSession(page);
  expect(session?.access_token).toBeTruthy();
  const seedRes = await page.request.post('/api/rpc/projects/comms/checkins/create', {
    headers: {
      authorization: `Bearer ${session?.access_token ?? ''}`,
      'x-ludy-org': slug,
      'content-type': 'application/json',
    },
    data: {
      json: {
        projectId,
        cadence: 'weekly',
        periodKey: '2026-W50',
        mood: 'blocked',
        doneText: 'Hoàn thiện cấu trúc giao diện đặt hàng.',
        nextText: 'Chốt mẫu phiếu giao hàng với bộ phận vận hành.',
        blockerText: 'Chưa nhận được xác nhận mẫu phiếu giao hàng từ kho.',
        idempotencyKey: randomUUID(),
      },
    },
  });
  expect(seedRes.status(), await seedRes.text()).toBe(200);
  const seedBody = (await seedRes.json()) as { json?: { messageId?: string } };
  const seededMessageId = seedBody.json?.messageId ?? '';
  expect(seededMessageId).toBeTruthy();

  // 2) Navigate to Project Comms Check-ins tab and click "Nhờ Vy tổng hợp điểm nghẽn tuần"
  const commsUrl = `${projectPath}?view=comms`;
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();
  await page.getByTestId('comms-tab-checkins').click();
  await expect(page.getByTestId('comms-checkins-panel')).toBeVisible();

  const triggerBtn = page.getByTestId('comms-blocker-summary-trigger');
  await expect(triggerBtn).toBeVisible();
  await expect(triggerBtn).toContainText('Nhờ Vy tổng hợp điểm nghẽn tuần');
  await triggerBtn.click();

  // 3) Verify deterministic AI-off summary card renders cleanly
  const summaryPanel = page.getByTestId('comms-blocker-summary-panel');
  await expect(summaryPanel).toBeVisible();
  await expect(page.getByTestId('comms-blocker-summary-source-badge')).toContainText('Chế độ không AI');
  await expect(page.getByTestId('comms-blocker-summary-stats')).toContainText('1 check-in');
  await expect(page.getByTestId('comms-blocker-summary-stats')).toContainText('1 bị chặn');
  await expect(page.getByTestId('comms-blocker-summary-text')).toContainText('1 check-in');

  const blockerItem = page.getByTestId(`comms-blocker-item-${seededMessageId}`);
  await expect(blockerItem).toBeVisible();
  await expect(blockerItem).toContainText('Chưa nhận được xác nhận mẫu phiếu giao hàng từ kho.');

  // Audit light desktop with blocker summary panel expanded
  const problems: string[] = [];
  problems.push(...(await auditCurrentPage(page, 'light desktop blocker-summary-open')));

  // 4) Human-confirmed 1-click task creation
  const createTaskBtn = blockerItem.getByTestId(`comms-blocker-create-task-${seededMessageId}`);
  await expect(createTaskBtn).toContainText('Tạo việc xử lý điểm nghẽn');
  await createTaskBtn.click();

  const confirmForm = blockerItem.getByTestId(`comms-blocker-confirm-form-${seededMessageId}`);
  await expect(confirmForm).toBeVisible();
  const titleInput = confirmForm.getByTestId(`comms-blocker-confirm-title-${seededMessageId}`);
  await expect(titleInput).toHaveValue(/Gỡ điểm nghẽn:/);
  await titleInput.fill('Chốt mẫu phiếu giao hàng với bộ phận kho');
  await confirmForm.getByTestId(`comms-blocker-confirm-submit-${seededMessageId}`).click();

  // 5) Linked task chip appears and opens Task Detail
  const linkedChip = blockerItem.getByTestId(`comms-blocker-linked-task-${seededMessageId}`);
  await expect(linkedChip).toBeVisible();
  await linkedChip.click();
  await expect(page.getByTestId('task-origin-comms-messages')).toBeVisible();

  // 6) Dark desktop and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks
  await page.evaluate(() => localStorage.setItem('ludy-theme', 'dark'));
  await page.goto(commsUrl);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await page.getByTestId('comms-tab-checkins').click();
  await page.getByTestId('comms-blocker-summary-trigger').click();
  await expect(page.getByTestId('comms-blocker-summary-panel')).toBeVisible();
  problems.push(...(await auditCurrentPage(page, 'dark desktop blocker-summary-open')));

  await page.setViewportSize({ width: 360, height: 800 });
  await page.evaluate(() => localStorage.setItem('ludy-theme', 'light'));
  await page.goto(commsUrl);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('comms-tab-checkins').click();
  await page.getByTestId('comms-blocker-summary-trigger').click();
  await expect(page.getByTestId('comms-blocker-summary-panel')).toBeVisible();
  problems.push(...(await auditCurrentPage(page, 'light 360px mobile blocker-summary-open')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
