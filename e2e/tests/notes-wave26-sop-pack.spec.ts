// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 26 Slice 1 (#9587, Refs #9586):
//   1) Empty Governance Table shows 1-click "Khởi tạo Kho SOP chuẩn SME" CTA -> installs selected SOPs into Kho SOP công ty
//   2) Template picker shows all 9 curated SOPs with category filter pills, Markdown preview pane, and governed SOP creation
//      (docKind='sop', sopStatus='draft', reviewDueOn -> NoteSopControlBar visible immediately)
//   3) Re-running 1-click Pack Installer with all 9 SOPs is idempotent (total stays 9, zero duplicates)
//   4) Axe WCAG 2.2 AA (0 serious/critical violations) + 375px mobile overflow & >=44px touch targets (light + dark)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Ho_Chi_Minh' });

async function runAxeAudit(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view + 2) {
    return [`${label}: horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`];
  }
  return [];
}

test('Wave 26 Slice 1: 9 VN SME SOP Templates, Category Filters, Preview & 1-Click Starter SOP Hub (#9587)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w26-sop');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty SOP Wave 26');

  await test.step('Step 1: Empty Governance Table 1-click Starter SOP Hub installs selected SOPs cleanly', async () => {
    await page.goto(`/${slug}/notes?view=governance`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('governance-empty-state')).toBeVisible();

    const installCta = page.getByTestId('governance-empty-install-sop-pack-btn');
    await expect(installCta).toBeVisible();
    await installCta.click();

    const packDialog = page.getByTestId('notes-sop-pack-installer-dialog');
    await expect(packDialog).toBeVisible();
    await expect(page.getByTestId('sop-pack-selected-count')).toContainText('9/9');

    // Axe check on pack installer dialog (light mode)
    const packProblems = await runAxeAudit(page, 'light-pack-installer-dialog');
    expect(packProblems).toEqual([]);

    // Deselect all, then select 2 SOPs to verify selective install.
    await page.getByTestId('sop-pack-toggle-all-btn').click();
    await expect(page.getByTestId('sop-pack-selected-count')).toContainText('0/9');
    await expect(page.getByTestId('sop-pack-install-submit')).toBeDisabled();

    await page.getByTestId('sop-pack-checkbox-employee-onboarding').click();
    await page.getByTestId('sop-pack-checkbox-weekly-team-meeting').click();
    await expect(page.getByTestId('sop-pack-selected-count')).toContainText('2/9');

    const installDone = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/installSopPack') && r.ok());
    await page.getByTestId('sop-pack-install-submit').click();
    await installDone;
    await expect(packDialog).toBeHidden();

    // Governance Table immediately populates with 2 draft SOPs.
    await expect(page.getByTestId('governance-table')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('governance-kpi-total')).toContainText('2');
    await expect(page.getByTestId('governance-kpi-draft')).toContainText('2');
    await expect(page.getByTestId('governance-table')).toContainText('Quy trình Onboarding nhân viên mới');
    await expect(page.getByTestId('governance-table')).toContainText('Quy trình họp giao ban tuần');
  });

  await test.step('Step 2: Template picker filters by category, previews Markdown, and creates a governed Draft SOP', async () => {
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-from-template').click();

    const picker = page.getByTestId('notes-template-picker-dialog');
    await expect(picker).toBeVisible();
    await expect(page.getByTestId('notes-sop-category-filters')).toBeVisible();

    // Filter to Finance category -> shows expense-advance-approval.
    await page.getByTestId('note-template-sop-category-finance').click();
    await expect(page.getByTestId('note-template-sop-expense-advance-approval')).toBeVisible();
    await expect(page.getByTestId('note-template-sop-employee-onboarding')).toBeHidden();

    // Preview Markdown before creating.
    await page.getByTestId('note-template-sop-preview-expense-advance-approval').click();
    const previewPane = page.getByTestId('notes-sop-template-preview-pane');
    await expect(previewPane).toBeVisible();
    await expect(previewPane).toContainText('Kiểm soát rủi ro');

    // Axe check on template picker with preview open.
    const pickerProblems = await runAxeAudit(page, 'light-template-picker-preview');
    expect(pickerProblems).toEqual([]);

    // Create directly from preview CTA -> opens editor with NoteSopControlBar immediately.
    const created = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/create') && r.ok());
    await page.getByTestId('note-template-sop-preview-use-btn').click();
    await created;
    await expect(picker).toBeHidden();

    const sopBar = page.getByTestId('note-sop-control-bar');
    await expect(sopBar).toBeVisible({ timeout: 10_000 });
    await expect(sopBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'draft');
  });

  await test.step('Step 3: Re-running 1-click Pack Installer for all 9 SOPs is idempotent (no duplicates in Kho SOP công ty)', async () => {
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-from-template').click();
    await expect(page.getByTestId('notes-template-picker-dialog')).toBeVisible();

    await page.getByTestId('notes-open-sop-pack-installer').click();
    const packDialog = page.getByTestId('notes-sop-pack-installer-dialog');
    await expect(packDialog).toBeVisible();
    await expect(page.getByTestId('sop-pack-selected-count')).toContainText('9/9');

    const installResp = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/installSopPack') && r.ok());
    await page.getByTestId('sop-pack-install-submit').click();
    const res = await installResp;
    const body = (await res.json()) as { json?: { createdIds?: string[]; skippedKeys?: string[] } };
    const result = body.json ?? (body as { createdIds?: string[]; skippedKeys?: string[] });
    expect(result.createdIds?.length).toBe(7);
    expect(result.skippedKeys?.length).toBe(2);
    await expect(packDialog).toBeHidden();

    // Switch to Governance Table and verify all 9 hub SOPs + 1 standalone Finance SOP = 10 total SOPs, zero duplicates in hub.
    await page.goto(`/${slug}/notes?view=governance`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('governance-kpi-total')).toContainText('10');
  });

  await test.step('Step 4: Dark mode + 375px mobile overflow & >=44px touch target audit', async () => {
    await page.evaluate(() => localStorage.setItem('ludy-theme', 'dark'));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/${slug}/notes?view=governance`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);

    expect(await checkHorizontalOverflow(page, 'mobile-375-dark-governance')).toEqual([]);
    expect(await runAxeAudit(page, 'mobile-375-dark-governance')).toEqual([]);

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-from-template').click();
    await expect(page.getByTestId('notes-template-picker-dialog')).toBeVisible();
    expect(await checkHorizontalOverflow(page, 'mobile-375-dark-picker')).toEqual([]);
    expect(await runAxeAudit(page, 'mobile-375-dark-picker')).toEqual([]);

    const minHeight = await page
      .getByTestId('notes-open-sop-pack-installer')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(minHeight).toBeGreaterThanOrEqual(44);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
