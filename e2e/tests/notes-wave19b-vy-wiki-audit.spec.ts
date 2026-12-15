// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 19B Slice 5 (#8782, Epic #8774):
//   1) Create a shared org Wiki note with a broken [[wikilink]] and a private note (must stay isolated)
//   2) Click "Vy rà soát Wiki/SOP" -> verify AI-off deterministic badge, scannedCount excludes private note,
//      severity-grouped finding appears with clickable note link
//   3) Confirm explicit human "Tạo việc rà soát" creates a review to-do and marks button as created
//   4) Click "Mở tài liệu" -> verify dialog closes and navigates to ?note=<id>
//   5) Axe WCAG 2.2 AA (0 serious/critical violations) + 375px mobile overflow & >=44px touch targets
//      in both light and dark themes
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

test('Wave 19B Slice 5: @Vy Wiki/SOP Auditor, deterministic fallback, human-confirmed to-do, open link & 375px WCAG 2.2 AA (#8782)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w19b-audit');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 19B Wiki Audit Co');

  const sharedWikiTitle = 'Sổ tay quy trình bán hàng dùng chung';
  const privateTitle = 'Ghi chú cá nhân bí mật không được quét';
  let sharedNoteId = '';
  let notesBaseUrl = `/${slug}/notes`;

  await test.step('Step 1: Create a shared org Wiki note with a broken [[wikilink]] and an isolated private note', async () => {
    await page.goto(notesBaseUrl);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    // Shared org Wiki note with a broken [[wikilink]]
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeVisible();
    await titleInput.fill(sharedWikiTitle);
    await bodyInput.fill('Hướng dẫn chốt đơn và đối chiếu theo [[Biểu mẫu chưa tồn tại]].');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    sharedNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(sharedNoteId).toMatch(/^[0-9a-f-]{36}$/i);

    // Promote to shared org visibility via Share popover
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    const shareDialog = page.getByRole('alertdialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await page.getByTestId('note-doc-more-btn').click();
    await expect(page.getByTestId('note-wiki-editable-toggle')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');

    // Create an isolated private note with a broken link too (MUST NOT be audited!)
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(sharedNoteId);
    await titleInput.fill(privateTitle);
    await bodyInput.fill('Nội dung riêng tư chứa [[Liên kết riêng tư không được lộ]].');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    notesBaseUrl = page.url();
  });

  const expectedFindingId = `det:broken_wikilink:${sharedNoteId}`;

  await test.step('Step 2: Run @Vy Wiki/SOP Audit, verify deterministic mode & privacy, create review to-do, and open linked note', async () => {
    await page.getByTestId('notes-workspace-more-btn').click();
    await page.getByTestId('notes-wiki-audit-btn').click();
    const dialog = page.getByTestId('note-wiki-audit-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('note-wiki-audit-result')).toBeVisible({ timeout: 15_000 });

    await expect(dialog.getByTestId('note-wiki-audit-mode-badge')).toContainText('Chế độ tự động (không cần AI)');
    await expect(dialog.getByTestId('note-wiki-audit-scanned-count')).toContainText('Đã quét 1 tài liệu');
    await expect(dialog).not.toContainText(privateTitle);
    await expect(dialog).not.toContainText('Liên kết riêng tư không được lộ');

    const mediumGroup = dialog.getByTestId('note-wiki-audit-group-medium');
    await expect(mediumGroup).toBeVisible();
    const findingCard = dialog.getByTestId(`note-wiki-audit-finding-${expectedFindingId}`);
    await expect(findingCard).toBeVisible();
    await expect(findingCard).toContainText('Biểu mẫu chưa tồn tại');

    // Explicitly click "Tạo việc rà soát" (human-confirmed to-do creation).
    const createTodoBtn = dialog.getByTestId(`note-wiki-audit-create-todo-btn-${expectedFindingId}`);
    await expect(createTodoBtn).toContainText('Tạo việc rà soát');
    await createTodoBtn.click();
    await expect(createTodoBtn).toContainText('Đã tạo việc rà soát', { timeout: 10_000 });
    await expect(createTodoBtn).toBeDisabled();

    // Click "Mở tài liệu" -> closes dialog and opens ?note=<sharedNoteId>.
    await dialog.getByTestId(`note-wiki-audit-open-btn-${expectedFindingId}`).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).toBe(sharedNoteId);
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(sharedWikiTitle, { timeout: 10_000 });
  });

  await test.step('Step 3: Axe WCAG 2.2 AA, 375px mobile overflow & >=44px touch targets in light and dark themes', async () => {
    const problems: string[] = [];

    const auditSurface = async (viewportLabel: string, theme: 'light' | 'dark', checkTouchTargets: boolean) => {
      await applyThemeAndGoto(page, notesBaseUrl, theme);
      const moreBtn = page.getByTestId('notes-workspace-more-btn');
      await expect(moreBtn).toBeVisible();

      if (checkTouchTargets) {
        const moreBox = await moreBtn.boundingBox();
        if (!moreBox || moreBox.height < 44) {
          problems.push(`${viewportLabel} ${theme}: notes-workspace-more-btn height < 44px (${moreBox?.height ?? 0}px)`);
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} notes-screen`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} notes-screen`, true)));

      await moreBtn.click();
      const triggerBtn = page.getByTestId('notes-wiki-audit-btn');
      await expect(triggerBtn).toBeVisible();
      if (checkTouchTargets) {
        const triggerBox = await triggerBtn.boundingBox();
        if (!triggerBox || triggerBox.height < 44) {
          problems.push(`${viewportLabel} ${theme}: notes-wiki-audit-btn height < 44px (${triggerBox?.height ?? 0}px)`);
        }
      }
      await triggerBtn.click();
      const dialog = page.getByTestId('note-wiki-audit-dialog');
      await expect(dialog.getByTestId('note-wiki-audit-result')).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => dialog.evaluate((n) => getComputedStyle(n).opacity)).toBe('1');

      if (checkTouchTargets) {
        for (const tid of [
          `note-wiki-audit-open-btn-${expectedFindingId}`,
          `note-wiki-audit-create-todo-btn-${expectedFindingId}`,
          `note-wiki-audit-note-link-${expectedFindingId}-${sharedNoteId}`,
          'note-wiki-audit-rerun',
          'note-wiki-audit-close',
        ]) {
          const box = await dialog.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${viewportLabel} ${theme}: ${tid} height < 44px (${box?.height ?? 0}px)`);
          }
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} wiki-audit-dialog`, 'note-wiki-audit-dialog')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} wiki-audit-dialog`, false)));

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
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
