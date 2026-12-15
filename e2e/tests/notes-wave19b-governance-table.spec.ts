// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 19B Slice 3 (#8780, Refs #8774):
//   1) Toggle between Document view and SOP Governance Table view (?view=governance) & verify empty state
//   2) Create an overdue Active SOP, a Draft SOP, and a Team Wiki page
//   3) Verify KPI strip counts, overdue highlighting, filtering by overdue SOPs, and 1-click inline Verify
//   4) Verify UTF-8 BOM CSV export download & contents
//   5) Verify opening a note from Governance Table navigates back cleanly to Document view
//   6) Axe WCAG 2.2 AA (0 serious/critical violations), 375px mobile overflow & >=44px touch targets (light + dark)
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 } });

async function checkHorizontalOverflow(page: Page, label: string, containerTestId?: string): Promise<string[]> {
  const problems: string[] = [];
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view + 2) {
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
    } else if (boxWidths.scroll > boxWidths.client + 2) {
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

test('Wave 19B Slice 3: Wiki & SOP Governance Table View, inline Verify, CSV export & WCAG 2.2 AA (#8780)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w19b-gov');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 19B Governance Co');

  const overdueSopTitle = 'Quy trình xuất hóa đơn điện tử';
  const draftSopTitle = 'Quy trình bàn giao ca kho';
  const wikiTitle = '=SUM(1,2) Sổ tay vận hành chung';

  let overdueSopId = '';
  let draftSopId = '';
  let wikiNoteId = '';

  await test.step('Step 1: Verify empty Governance Table state when no SOPs or Wiki pages exist yet', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    await page.getByTestId('notes-mode-governance').click();
    await expect(page).toHaveURL(/view=governance/);
    await expect(page.getByTestId('notes-governance-view')).toBeVisible();
    await expect(page.getByTestId('governance-empty-state')).toBeVisible();

    await page.getByTestId('governance-empty-open-docs-btn').click();
    await expect(page).not.toHaveURL(/view=governance/);
    await expect(page.getByTestId('notes-note-list')).toBeVisible();
  });

  await test.step('Step 2: Create an overdue Active SOP, a Draft SOP, and a Team Wiki page', async () => {
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });

    // 2a. Overdue Active SOP
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toBeVisible();
    await titleInput.fill(overdueSopTitle);
    await bodyInput.fill('Kiểm tra mã số thuế và ký số hóa đơn trước 17h hằng ngày.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    overdueSopId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(overdueSopId).toMatch(/^[0-9a-f-]{36}$/i);

    const sopControlBar = page.getByTestId('note-sop-control-bar');

    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    await expect(sopControlBar).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-sop-manage-trigger').click();
    await page.getByTestId('note-sop-status-select').selectOption('active');
    await expect(sopControlBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'active', {
      timeout: 10_000,
    });
    await page.getByTestId('note-sop-review-date-input').fill('2025-01-15');
    await expect(sopControlBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'review_due', {
      timeout: 10_000,
    });
    await page.keyboard.press('Escape');

    // 2b. Draft SOP
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(overdueSopId);
    await titleInput.fill(draftSopTitle);
    await bodyInput.fill('Đếm hàng tồn cuối ca và ghi biên bản chênh lệch.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    draftSopId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(draftSopId).toMatch(/^[0-9a-f-]{36}$/i);

    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    await expect(sopControlBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'draft', {
      timeout: 10_000,
    });

    // 2c. Shared Team Wiki page (with formula-like title prefix to verify CSV sanitization end-to-end)
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(draftSopId);
    await titleInput.fill(wikiTitle);
    await bodyInput.fill('Tài liệu dùng chung toàn công ty.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    wikiNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(wikiNoteId).toMatch(/^[0-9a-f-]{36}$/i);

    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    const shareDialog = page.getByRole('alertdialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByRole('article').getByText('Dùng chung', { exact: true })).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-doc-more-btn').click();
    const wikiToggle = page.getByTestId('note-wiki-editable-toggle');
    await expect(wikiToggle).toBeVisible({ timeout: 10_000 });
    await wikiToggle.click();
    await expect(wikiToggle).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
    await page.keyboard.press('Escape');
  });

  await test.step('Step 3: Governance KPI counts, overdue filter, inline Verify, CSV export & Open back to Document view', async () => {
    await page.getByTestId('notes-mode-governance').click();
    await expect(page).toHaveURL(/view=governance/);
    await expect(page.getByTestId('governance-table')).toBeVisible({ timeout: 10_000 });

    // KPI counts: 2 SOPs (1 active & overdue, 1 draft), 1 Wiki page
    await expect(page.getByTestId('governance-kpi-total')).toContainText('2');
    await expect(page.getByTestId('governance-kpi-active')).toContainText('1');
    await expect(page.getByTestId('governance-kpi-overdue')).toContainText('1');
    await expect(page.getByTestId('governance-kpi-draft')).toContainText('1');
    await expect(page.getByTestId('governance-kpi-wiki')).toContainText('1');

    // Overdue row highlighted and visible
    const overdueRow = page.getByTestId(`governance-row-${overdueSopId}`);
    await expect(overdueRow).toBeVisible();
    await expect(overdueRow).toHaveAttribute('data-overdue', 'true');

    // Filter to Overdue SOPs only
    await page.getByTestId('governance-filter-review_due').click();
    await expect(overdueRow).toBeVisible();
    await expect(page.getByTestId(`governance-row-${draftSopId}`)).toBeHidden();
    await expect(page.getByTestId(`governance-row-${wikiNoteId}`)).toBeHidden();

    // 1-click inline Verify clears overdue status and updates KPI
    await page.getByTestId(`governance-verify-${overdueSopId}`).click();
    await expect(page.getByTestId('governance-kpi-overdue')).toContainText('0', { timeout: 10_000 });

    // Switch back to All filter and confirm verified SOP is active and no longer overdue
    await page.getByTestId('governance-filter-all').click();
    await expect(overdueRow).toBeVisible({ timeout: 10_000 });
    await expect(overdueRow).toHaveAttribute('data-overdue', 'false');
    await expect(overdueRow.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'active');

    // CSV export triggers file download with UTF-8 BOM & CSV formula neutralization
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('governance-export-csv-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^ludy-sop-governance-.*\.csv$/);
    const csvPath = await download.path();
    expect(csvPath).toBeTruthy();
    if (csvPath) {
      const csvContent = readFileSync(csvPath, 'utf8');
      expect(csvContent.startsWith('\uFEFF')).toBe(true);
      expect(csvContent).toContain('Tiêu đề,Đường dẫn trang cha');
      expect(csvContent).toContain(overdueSopTitle);
      expect(csvContent).toContain(draftSopTitle);
      expect(csvContent).toContain('"\'=SUM(1,2) Sổ tay vận hành chung"');
    }

    // Open Draft SOP from table navigates cleanly to Document view
    await page.getByTestId(`governance-open-${draftSopId}`).click();
    await expect(page).not.toHaveURL(/view=governance/);
    await expect(page).toHaveURL(new RegExp(`note=${draftSopId}`));
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(draftSopTitle, { timeout: 10_000 });
  });

  await test.step('Step 4: Axe WCAG 2.2 AA, 375px mobile overflow & >=44px touch targets in light and dark themes', async () => {
    const problems: string[] = [];
    const governancePath = `/${slug}/notes?view=governance`;

    const auditSurface = async (viewportLabel: string, theme: 'light' | 'dark', checkTouchTargets: boolean) => {
      await applyThemeAndGoto(page, governancePath, theme);
      await expect(page.getByTestId('notes-governance-view')).toBeVisible();

      if (checkTouchTargets) {
        await expect(page.getByTestId('governance-mobile-list')).toBeVisible();
        for (const tid of [
          'notes-mode-governance',
          'governance-export-csv-btn',
          'governance-filter-review_due',
          `governance-mobile-open-${draftSopId}`,
          `governance-mobile-verify-${draftSopId}`,
        ]) {
          const box = await page.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${viewportLabel} ${theme}: ${tid} height < 44px (${box?.height ?? 0}px)`);
          }
        }
      } else {
        await expect(page.getByTestId('governance-table')).toBeVisible();
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} governance`, 'notes-governance-view')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} governance`, true)));
    };

    await auditSurface('desktop', 'light', false);
    await auditSurface('desktop', 'dark', false);

    await page.setViewportSize({ width: 375, height: 812 });
    await auditSurface('mobile-375', 'light', true);
    await auditSurface('mobile-375', 'dark', true);

    expect(problems, `WCAG/overflow/touch-target issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
