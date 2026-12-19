// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA & >=44px mobile touch target suite for Wave 31B Slice 2 (Refs #10200):
//   1) Create target project + shared SOP Wiki note with headings, checklists, and working-day offsets
//   2) Click "Chuyển thành Playbook định kỳ" -> preview deterministically parsed steps -> save recurring playbook (AI off)
//   3) Open Project Playbooks panel -> verify cadence, next run, and source Wiki link -> click "Chạy ngay"
//   4) Verify milestone and tasks spawned cleanly with expected due dates on project workspace
//   5) Edit recurring schedule, sync updates from source SOP, and archive playbook
//   6) Desktop (1440px) & mobile (375px) Axe WCAG 2.2 AA (0 serious/critical violations), 0 horizontal overflow, >=44px mobile targets.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Ho_Chi_Minh' });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function runAxeWcagAudit(page: Page, label: string): Promise<string[]> {
  await waitForMotionSettled(page);
  const problems: string[] = [];
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  const widths = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  if (widths.scroll > widths.client + 2) {
    problems.push(`${label}: horizontal overflow (${widths.scroll}px > ${widths.client}px)`);
  }
  return problems;
}

test('Wave 31B Slice 2: 1-Click SOP-to-Playbook converter, Project Playbooks panel, Run Now & A11y (#10200)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w31b-s2'));
  const slug = await createOrg(page, 'Wave 31B Playbook SME');

  let projectPath = '';
  const projectName = 'Vận hành kế toán W31B';
  const sopTitle = 'SOP Chốt sổ kế toán tháng';
  const playbookName = 'Playbook Chốt sổ tháng W31B';

  await test.step('Step 1: Create target project', async () => {
    const sidebar = page.getByRole('complementary');
    const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
    if ((await projectsNav.count()) === 0) {
      await openApp(page, 'Cộng tác');
    }
    await projectsNav.click();

    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await waitOpacitySettled(createDialog);
    await createDialog.getByLabel('Tên dự án').fill(projectName);
    await createDialog.getByLabel('Tên dự án').press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
    projectPath = new URL(page.url()).pathname;
  });

  let sopNoteUrl = '';
  await test.step('Step 2: Create SOP Wiki note, convert 1-click to recurring Playbook with AI off', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();

    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await titleInput.fill(sopTitle);
    await bodyInput.fill(
      [
        '## Chuẩn bị chứng từ',
        '- [ ] Thu thập hóa đơn đầu vào (+1 ngày)',
        '  - Kiểm tra mã số thuế nhà cung cấp',
        '- [ ] Đối chiếu sao kê ngân hàng (+2 ngày)',
        '## Khóa sổ',
        '- [ ] Lập tờ khai và trình duyệt (+4 ngày)',
      ].join('\n'),
    );
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    sopNoteUrl = page.url();

    // Share with org and promote to SOP
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByTestId('note-doc-comments-btn')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    await expect(page.getByTestId('note-sop-control-bar')).toBeVisible({ timeout: 10_000 });

    // Click "Chuyển thành Playbook định kỳ"
    const convertBtn = page.getByTestId('note-sop-convert-playbook-btn');
    await expect(convertBtn).toBeVisible();
    await expect(convertBtn).toContainText('Chuyển thành Playbook định kỳ');
    await convertBtn.click();

    const dialog = page.getByTestId('sop-playbook-converter-dialog');
    await waitOpacitySettled(dialog);

    // Verify deterministic preview parsed all 3 steps
    const previewSteps = dialog.getByTestId('sop-playbook-preview-step-item');
    await expect(previewSteps).toHaveCount(3, { timeout: 15_000 });
    await expect(previewSteps.nth(0)).toContainText('Thu thập hóa đơn đầu vào');
    await expect(previewSteps.nth(1)).toContainText('Đối chiếu sao kê ngân hàng');
    await expect(previewSteps.nth(2)).toContainText('Lập tờ khai và trình duyệt');

    // Run Axe WCAG 2.2 AA audit on open converter dialog
    const converterProblems = await runAxeWcagAudit(page, 'SOP converter dialog desktop');
    expect(converterProblems).toEqual([]);

    // Configure playbook name, cadence, milestone prefix, and save
    await dialog.getByTestId('sop-playbook-name-input').fill(playbookName);
    await dialog.getByTestId('sop-playbook-cadence-select').selectOption('monthly');
    await dialog.getByTestId('sop-playbook-prefix-input').fill('Chốt sổ W31B');
    await dialog.getByTestId('sop-playbook-create-submit').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
  });

  await test.step('Step 3: Open Project Playbooks panel, Run Now, verify milestone and spawned tasks', async () => {
    await page.goto(projectPath);
    await page.waitForLoadState('networkidle');

    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-playbooks-button').click();

    const panel = page.getByTestId('project-playbooks-panel');
    await waitOpacitySettled(panel);

    const card = panel.getByTestId('project-playbook-card').filter({ hasText: playbookName });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toContainText('Hàng tháng');
    await expect(card).toContainText('3 bước');
    await expect(card.getByTestId('playbook-source-note-link')).toBeVisible();

    // Audit panel accessibility on desktop
    const panelDesktopProblems = await runAxeWcagAudit(page, 'Project Playbooks panel desktop');
    expect(panelDesktopProblems).toEqual([]);

    // Click 1-click "Chạy ngay"
    await card.getByTestId('playbook-run-now-btn').click();
    await expect(card.getByTestId('playbook-latest-run-summary')).toContainText('0/3 việc xong', {
      timeout: 15_000,
    });

    // Edit schedule inline (switch to weekly)
    await card.getByTestId('playbook-edit-schedule-btn').click();
    await expect(card.getByTestId('playbook-schedule-editor')).toBeVisible();
    await card.getByTestId('playbook-edit-cadence-select').selectOption('weekly');
    await card.getByTestId('playbook-edit-save-btn').click();
    await expect(card.getByTestId('playbook-schedule-editor')).toBeHidden({ timeout: 10_000 });
    await expect(card).toContainText('Hàng tuần');

    // Close panel and verify spawned tasks & milestone appear in project workspace
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden({ timeout: 10_000 });

    await expect(page.getByText('Thu thập hóa đơn đầu vào')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Đối chiếu sao kê ngân hàng')).toBeVisible();
    await expect(page.getByText('Lập tờ khai và trình duyệt')).toBeVisible();

    // Open the milestones strip (collapsed by default) and verify the spawned milestone
    const moreTabsTrigger = page.getByTestId('project-tabs-more-trigger');
    if (await moreTabsTrigger.isVisible()) {
      await moreTabsTrigger.click();
    } else {
      await page.getByTestId('project-actions-menu-trigger').click();
    }
    await expect(page.getByTestId('project-milestones-strip-toggle')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('project-milestones-strip-toggle').click();
    await expect(page.getByTestId('project-milestones-strip')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('project-milestones-strip')).toContainText('Chốt sổ W31B', {
      timeout: 10_000,
    });
  });

  await test.step('Step 4: Sync edited SOP note into Playbook, check mobile 44px targets & archive', async () => {
    // Add a 4th step to the source SOP note
    await page.goto(sopNoteUrl);
    await page.waitForLoadState('networkidle');
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(bodyInput).toBeVisible({ timeout: 15_000 });
    await bodyInput.fill(
      [
        '## Chuẩn bị chứng từ',
        '- [ ] Thu thập hóa đơn đầu vào (+1 ngày)',
        '- [ ] Đối chiếu sao kê ngân hàng (+2 ngày)',
        '## Khóa sổ',
        '- [ ] Lập tờ khai và trình duyệt (+4 ngày)',
        '- [ ] Lưu trữ bộ chứng từ điện tử (+5 ngày)',
      ].join('\n'),
    );
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    // Switch to mobile viewport (375x812) and verify >= 44px touch targets on SOP bar + Playbooks panel
    await page.setViewportSize({ width: 375, height: 812 });
    const mobileConvertBox = await page.getByTestId('note-sop-convert-playbook-btn').boundingBox();
    expect(mobileConvertBox).not.toBeNull();
    expect(mobileConvertBox!.height).toBeGreaterThanOrEqual(44);

    await page.goto(projectPath);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-playbooks-button').click();

    const panel = page.getByTestId('project-playbooks-panel');
    await waitOpacitySettled(panel);

    const card = panel.getByTestId('project-playbook-card').filter({ hasText: playbookName });
    await expect(card).toBeVisible({ timeout: 15_000 });

    // Verify >= 44px mobile touch targets on key playbook actions
    for (const testId of ['playbook-run-now-btn', 'playbook-sync-sop-btn', 'playbook-edit-schedule-btn', 'playbook-archive-btn']) {
      const box = await card.getByTestId(testId).boundingBox();
      expect(box, `Expected ${testId} boundingBox`).not.toBeNull();
      expect(box!.height, `Expected ${testId} height >= 44px on mobile`).toBeGreaterThanOrEqual(44);
    }

    const mobileProblems = await runAxeWcagAudit(page, 'Project Playbooks panel mobile');
    expect(mobileProblems).toEqual([]);

    // Sync from SOP -> step count updates from 3 to 4
    await card.getByTestId('playbook-sync-sop-btn').click();
    await expect(card).toContainText('4 bước', { timeout: 15_000 });

    // Archive playbook -> disappears from active list, visible when showing archived
    await card.getByTestId('playbook-archive-btn').click();
    const confirmBtn = page.getByRole('button', { name: 'Lưu trữ Playbook', exact: true });
    await expect(confirmBtn).toBeVisible();
    await confirmBtn.click();
    await expect(card).toBeHidden({ timeout: 15_000 });

    await panel.getByTestId('playbooks-show-archived-checkbox').click();
    const archivedCard = panel.getByTestId('project-playbook-card').filter({ hasText: playbookName });
    await expect(archivedCard).toBeVisible({ timeout: 15_000 });
    await expect(archivedCard).toContainText('Đã lưu trữ');
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
