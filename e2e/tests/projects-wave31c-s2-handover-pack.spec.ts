// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 31C Slice 2 (Refs #10194):
//   - Open lazy-loaded Handover Pack drawer ("Gói bàn giao") from project workspace header
//   - Generate deterministic handover draft in 1 click (AI off)
//   - Edit client title & Markdown summary with live preview + explicit save
//   - Edit internal retrospective (went well, improve, structured action item) + 1-click Save to project Wiki + jump link
//   - Approve handover pack & publish to active Client Portal with human confirmation dialog
//   - Verify published handover highlights cleanly on /-/portal/:token with ZERO internal retro/margin leakage
//   - Verify Print / Save PDF preview renders strictly client-safe content with ZERO internal leakage
//   - Desktop (1680px) & mobile (360px) light/dark WCAG 2.2 AA & zero-overflow audit on public Client Portal.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1680, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditPage(
  page: Page,
  url: string,
  theme: 'light' | 'dark',
  label: string,
  readyTestId: string,
): Promise<string[]> {
  if (page.url() === 'about:blank') {
    await page.goto(url);
  }
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId(readyTestId)).toBeVisible({ timeout: 15_000 });
  await waitForMotionSettled(page);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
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

test('Wave 31C Slice 2 E2E: Client Handover Pack drawer, Wiki save, Portal publish, Print/PDF client-safety (#10194)', async ({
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

  await signInNewUser(page, newEmail('proj-w31c-handover'));
  const slug = await createOrg(page, 'Wave 31C Handover Studio');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Bàn Giao W31C');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const portalTabUrl = `${projectPath}?view=portal`;

  // Add one project task so the project workspace has concrete deliverable context.
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(addDialog);
  await addDialog.getByTestId('project-header-add-task-title').fill('Hoàn thiện giao diện bàn giao W31C');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  let portalUrl = '';

  await test.step('Step 1: Create an active Client Portal link for the project', async () => {
    await page.goto(portalTabUrl);
    await expect(page.getByTestId('project-portal-panel')).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('portal-create-link-btn').click();
    await page.getByTestId('portal-create-label').fill('Cổng bàn giao W31C');
    await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
    await expect(page.getByTestId('portal-one-time-url')).toBeVisible({ timeout: 10_000 });
    portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
    expect(portalUrl).toContain('/-/portal/');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('portal-one-time-url')).toBeHidden();
  });

  const clientTitle = 'Gói bàn giao hoàn tất - Dự án W31C';
  const clientSummaryLine = 'Đã hoàn thành bàn giao đầy đủ tài liệu hướng dẫn và bộ giao diện W31C cho khách hàng.';
  const secretRetroWell = 'INTERNAL_RETRO_WELL_W31C: Phối hợp nội bộ giữa thiết kế và kỹ thuật rất nhanh.';
  const secretRetroImprove = 'INTERNAL_RETRO_IMPROVE_W31C: Cần chốt danh sách hạng mục bổ sung trước tuần cuối.';
  const secretActionTitle = 'INTERNAL_ACTION_SOP_W31C: Cập nhật checklist nghiệm thu giao diện';

  await test.step('Step 2: Open lazy Handover Pack drawer, generate draft, edit summary & preview', async () => {
    await page.goto(projectPath);
    const trigger = page.getByTestId('project-handover-pack-trigger');
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.click();

    const drawer = page.getByTestId('project-handover-pack-drawer');
    await waitOpacitySettled(drawer);
    await expect(drawer.getByTestId('handover-pack-empty')).toBeVisible({ timeout: 10_000 });

    await drawer.getByTestId('handover-generate-draft-btn').click();
    await expect(drawer.getByTestId('handover-pack-status-badge')).toContainText('Nháp', { timeout: 15_000 });
    await expect(drawer.getByTestId('handover-client-metrics')).toBeVisible();
    await expect(drawer.getByTestId('project-handover-vy-bar-client')).toBeVisible();

    // Publish button must stay disabled with clear explanation until approved.
    await expect(drawer.getByTestId('handover-publish-portal-btn')).toBeDisabled();
    await expect(drawer.getByTestId('handover-publish-disabled-reason')).toContainText('duyệt');

    await drawer.getByTestId('handover-client-title-input').fill(clientTitle);
    const summaryBox = drawer.getByTestId('handover-client-summary-textarea');
    const existingMd = await summaryBox.inputValue();
    await summaryBox.fill(`${existingMd}\n\n## Ghi chú bàn giao\n- ${clientSummaryLine}`);

    // Verify live Markdown preview renders cleanly.
    await drawer.getByTestId('handover-summary-mode-preview').click();
    const preview = drawer.getByTestId('handover-client-summary-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText(clientTitle);
    await expect(preview).toContainText(clientSummaryLine);
    await drawer.getByTestId('handover-summary-mode-edit').click();

    // Leave Tab 1 edits unsaved across Step 3 to verify saving Tab 2 (retro/Wiki) never wipes Tab 1 drafts.
    await expect(drawer.getByTestId('handover-save-client-btn')).toBeEnabled();
    await expect(drawer.getByTestId('handover-approve-btn')).toBeDisabled();
  });

  await test.step('Step 3: Edit Internal Retrospective & save to project Wiki in 1 click', async () => {
    const drawer = page.getByTestId('project-handover-pack-drawer');
    await drawer.getByTestId('handover-tab-retro').click();
    await expect(drawer.getByTestId('handover-retro-tab-panel')).toBeVisible();
    await expect(drawer.getByTestId('project-handover-vy-bar-retro')).toBeVisible();

    await drawer.getByTestId('handover-retro-went-well').fill(secretRetroWell);
    await drawer.getByTestId('handover-retro-improve').fill(secretRetroImprove);
    await drawer.getByTestId('handover-action-add-btn').click();
    await drawer.getByTestId('handover-action-title-0').fill(secretActionTitle);
    await drawer.getByTestId('handover-action-owner-0').fill('Minh PM');
    await drawer.getByTestId('handover-action-due-0').fill('2027-01-15');
    await drawer.getByTestId('handover-action-sop-0').click();

    await drawer.getByTestId('handover-save-retro-btn').click();
    await expect(drawer.getByTestId('handover-save-retro-btn')).toBeDisabled({ timeout: 10_000 });

    await drawer.getByTestId('handover-save-wiki-btn').click();
    const wikiLink = drawer.getByTestId('handover-saved-wiki-link');
    await expect(wikiLink).toBeVisible({ timeout: 15_000 });
    const href = await wikiLink.getAttribute('href');
    expect(href).toContain(`/${slug}/notes`);
  });

  await test.step('Step 4: Verify unsaved Tab 1 draft survived, save, approve, publish & verify Print/PDF client-safety', async () => {
    const drawer = page.getByTestId('project-handover-pack-drawer');
    await drawer.getByTestId('handover-tab-client').click();
    await expect(drawer.getByTestId('handover-client-tab-panel')).toBeVisible();

    // Unsaved Tab 1 edits must survive pack.updatedAt changes from Tab 2 retro/Wiki saves.
    await expect(drawer.getByTestId('handover-client-title-input')).toHaveValue(clientTitle);
    await expect(drawer.getByTestId('handover-client-summary-textarea')).toHaveValue(
      new RegExp(clientSummaryLine),
    );
    await drawer.getByTestId('handover-save-client-btn').click();
    await expect(drawer.getByTestId('handover-save-client-btn')).toBeDisabled({ timeout: 10_000 });

    await drawer.getByTestId('handover-approve-btn').click();
    await expect(drawer.getByTestId('handover-pack-status-badge')).toContainText('Đã duyệt', { timeout: 15_000 });

    await expect(drawer.getByTestId('handover-publish-portal-btn')).toBeEnabled();
    await drawer.getByTestId('handover-publish-portal-btn').click();
    const confirmDialog = page.getByTestId('handover-publish-confirm-dialog');
    await waitOpacitySettled(confirmDialog);
    await expect(confirmDialog).toContainText('Cổng bàn giao W31C');
    await confirmDialog.getByTestId('handover-publish-confirm-btn').click();

    await expect(confirmDialog).toBeHidden({ timeout: 15_000 });
    await expect(drawer.getByTestId('handover-pack-status-badge')).toContainText('Đã công bố', { timeout: 15_000 });
    await expect(drawer.getByTestId('handover-published-banner')).toBeVisible();

    // Open client-safe Print / PDF preview and verify ZERO internal retro/margin leakage.
    await drawer.getByTestId('handover-print-pdf-btn').click();
    const printDialog = page.getByTestId('handover-pack-print-dialog');
    await waitOpacitySettled(printDialog);
    const printSheet = printDialog.getByTestId('handover-pack-print-sheet');
    await expect(printSheet).toContainText(clientTitle);
    await expect(printSheet).toContainText(clientSummaryLine);
    await expect(printSheet).not.toContainText(secretRetroWell);
    await expect(printSheet).not.toContainText(secretRetroImprove);
    await expect(printSheet).not.toContainText(secretActionTitle);
    await expect(printSheet.getByTestId('handover-internal-margin-card')).toHaveCount(0);

    await printDialog.getByTestId('handover-print-close-btn').click();
    await expect(printDialog).toBeHidden();
  });

  await test.step('Step 5: Verify published Handover section on public Client Portal with zero leakage & WCAG 2.2 AA', async () => {
    const publicContext = await browser.newContext({ viewport: { width: 1680, height: 900 } });
    const publicPage = await publicContext.newPage();
    publicPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[public] ${msg.text()}`);
    });
    publicPage.on('pageerror', (err) => pageErrors.push(`[public] ${String(err)}`));

    try {
      await publicPage.goto(portalUrl);
      const handoverSection = publicPage.getByTestId('client-portal-handover-section');
      await expect(handoverSection).toBeVisible({ timeout: 15_000 });
      await expect(handoverSection).toContainText(clientTitle);
      await expect(handoverSection).toContainText(clientSummaryLine);

      // Strictly verify zero internal retrospective or margin text leaks onto the public Client Portal.
      const portalBodyText = await publicPage.getByTestId('client-portal-page').innerText();
      expect(portalBodyText).not.toContain(secretRetroWell);
      expect(portalBodyText).not.toContain(secretRetroImprove);
      expect(portalBodyText).not.toContain(secretActionTitle);
      expect(portalBodyText).not.toContain('Biên lợi nhuận');

      // Desktop & 360px mobile light/dark WCAG 2.2 AA & zero-overflow audit.
      const problems: string[] = [];
      for (const [label, vp] of [
        ['desktop-public-portal-w31c', { width: 1680, height: 900 }],
        ['mobile-360-public-portal-w31c', { width: 360, height: 800 }],
      ] as const) {
        await publicPage.setViewportSize(vp);
        for (const theme of ['light', 'dark'] as const) {
          problems.push(...(await auditPage(publicPage, portalUrl, theme, label, 'client-portal-handover-section')));
        }
      }
      expect(problems, `Public portal handover WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    } finally {
      await publicContext.close();
    }
  });

  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
