// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 26 Slice 2 (#9588, Refs #9586):
//   1) Create a collaborative SOP from a built-in template, make 2 edits (leaving 2 version snapshots), verify the SOP
//   2) Open Version History drawer -> verify author attribution, +N / -M delta badges, and all 3 compare modes
//      (So với bản hiện tại / Thay đổi ở bản này / So sánh 2 phiên bản bất kỳ) in unified & side-by-side views
//   3) Restore an earlier revision on a verified active SOP -> verify inline pre-restore verification-reset warning,
//      confirm restore -> verify body rolls back and verified badge clears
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

test('Wave 26 Slice 2: Collaborative Wiki & SOP Version History, Any-Pair Diff & Safe Restore (#9588)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w26-history');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Wiki History W26');

  const body = page.getByRole('textbox', { name: 'Nội dung' });
  const saved = page.getByRole('status').filter({ hasText: 'Đã lưu' });

  await test.step('Step 1: Create a shared collaborative SOP, make 2 edits, and verify it as Active', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-from-template').click();
    await expect(page.getByTestId('notes-template-picker-dialog')).toBeVisible();

    const created = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/create') && r.ok());
    await page.getByTestId('note-template-sop-sop-standard').click();
    await created;
    await expect(page.getByTestId('note-sop-control-bar')).toBeVisible({ timeout: 10_000 });

    // Edit 1 -> snapshots rev 1; Edit 2 -> snapshots rev 2.
    for (const nextBody of [
      'Bước 1: Tiếp nhận yêu cầu\nBước 2: Kiểm tra hồ sơ bản 1',
      'Bước 1: Tiếp nhận yêu cầu\nBước 2: Kiểm tra hồ sơ bản 2\nBước 3: Bàn giao kế toán',
    ]) {
      const updated = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/update') && r.ok());
      await body.fill(nextBody);
      await updated;
      await expect(saved).toBeVisible({ timeout: 10_000 });
    }

    // Verify SOP so it carries verifiedAt ("Đã xác nhận hiệu lực").
    await page.getByTestId('note-sop-manage-trigger').click();
    const verified = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/setSopStatus') && r.ok());
    await page.getByTestId('note-sop-verify-btn').click();
    await verified;
    await expect(page.getByTestId('note-sop-verified-meta')).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 2: History drawer displays author attribution, +N/-M deltas, all 3 compare modes, and passes Axe (1440px light)', async () => {
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-menu-version-history').click();
    const drawer = page.getByTestId('note-version-history-drawer');
    await expect(drawer).toBeVisible();

    const items = page.getByTestId('note-version-list').getByRole('button');
    await expect(items).toHaveCount(2);
    await expect(page.getByTestId('note-version-author-2')).toContainText('Lưu trước chỉnh sửa của');
    await expect(page.getByTestId('note-version-delta-2')).toBeVisible();
    await expect(page.getByTestId('note-version-delta-1')).toBeVisible();

    // Default compare mode ('current'): Rev #2 vs Current.
    await expect(page.getByTestId('note-version-unified-view')).toContainText('- Bước 2: Kiểm tra hồ sơ bản 1');
    await expect(page.getByTestId('note-version-unified-view')).toContainText('+ Bước 2: Kiểm tra hồ sơ bản 2');

    // Compare mode 2 ('previous'): Rev #2 vs Rev #1.
    await page.getByTestId('note-version-compare-previous').click();
    await expect(page.getByTestId('note-version-unified-view')).toContainText('+ Bước 2: Kiểm tra hồ sơ bản 1');

    // Compare mode 3 ('custom'): pick Rev #1 to compare against Rev #2, then check side-by-side view.
    await page.getByTestId('note-version-compare-custom').click();
    await expect(page.getByTestId('note-version-compare-target-select')).toBeVisible();
    await page.getByTestId('note-version-diff-side').click();
    await expect(page.getByTestId('note-version-side-view')).toBeVisible();
    await expect(page.getByTestId('note-version-side-left-heading')).toContainText('#1');
    await expect(page.getByTestId('note-version-side-right-heading')).toContainText('#2');

    // Switch back to unified view and run Axe WCAG 2.2 AA audit on the open drawer (1440px light).
    await page.getByTestId('note-version-diff-unified').click();
    expect(await runAxeAudit(page, 'desktop-light-history-drawer')).toEqual([]);
  });

  await test.step('Step 3: Restoring a verified active SOP shows inline verification-reset warning and clears verification on confirm', async () => {
    const drawer = page.getByTestId('note-version-history-drawer');
    await page.getByTestId('note-version-restore').click();

    const warning = page.getByTestId('note-version-sop-restore-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('Đã xác nhận hiệu lực');

    // Axe check with inline SOP warning visible.
    expect(await runAxeAudit(page, 'desktop-light-sop-restore-warning')).toEqual([]);

    // Confirm restore -> drawer closes, body rolls back, and verified badge clears.
    const restored = page.waitForResponse((r) => r.url().includes('/api/rpc/notes/restoreVersion') && r.ok());
    await page.getByTestId('note-version-sop-restore-confirm').click();
    await restored;
    await expect(drawer).toBeHidden();
    await expect(body).toHaveValue('Bước 1: Tiếp nhận yêu cầu\nBước 2: Kiểm tra hồ sơ bản 1');
    await expect(page.getByTestId('note-sop-verified-meta')).toBeHidden();
  });

  await test.step('Step 4: Dark mode + 375px mobile overflow, >=44px touch targets & Axe WCAG 2.2 AA audit', async () => {
    await page.evaluate(() => localStorage.setItem('ludy-theme', 'dark'));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);

    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-menu-version-history').click();
    const drawer = page.getByTestId('note-version-history-drawer');
    await expect(drawer).toBeVisible();
    // Now has 3 snapshots (rev 1, rev 2, and the pre-restore snapshot).
    await expect(page.getByTestId('note-version-list').getByRole('button')).toHaveCount(3);

    expect(await checkHorizontalOverflow(page, 'mobile-375-dark-history-drawer')).toEqual([]);
    expect(await runAxeAudit(page, 'mobile-375-dark-history-drawer')).toEqual([]);

    const compareBtnHeight = await page
      .getByTestId('note-version-compare-current')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(compareBtnHeight).toBeGreaterThanOrEqual(44);

    const restoreBtnHeight = await page
      .getByTestId('note-version-restore')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(restoreBtnHeight).toBeGreaterThanOrEqual(44);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
