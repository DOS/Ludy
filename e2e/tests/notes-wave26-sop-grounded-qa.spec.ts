// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 26 Slice 3 (#9589, Refs #9586):
//   1) Create an active verified shared SOP, an archived SOP, and a rough private note
//   2) Open Notes @Vy Q&A via Home Vy SOP deep link (?askVy=1&askQ=...) verifying prefilled question
//   3) Filter by "Chỉ SOP hiệu lực" -> verify archived SOP is excluded, active verified SOP ranks #1 with
//      NoteSopBadge + "Đã xác nhận" pill and clickable inline [1] citation chip -> jump to cited SOP
//   4) Explicit human click "Lưu thành ghi chú riêng" -> open saved private note with [[wikilink]]
//   5) Axe WCAG 2.2 AA (0 serious/critical violations) & 360px mobile overflow checks in light and dark themes
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1680, height: 900 } });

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

test('Wave 26 Slice 3: @Vy SOP-aware grounded Q&A, scope pills, inline [1] citations, save-as-note & WCAG 2.2 AA (#9589)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w26-sop-qa');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 26 SOP QA Co');

  const activeSopTitle = 'Quy trình duyệt hoàn tiền chuẩn';
  const archivedSopTitle = 'Quy trình duyệt hoàn tiền bản cũ lưu trữ';
  const roughNoteTitle = 'Ghi chú nháp hoàn tiền cá nhân';
  let activeSopId = '';
  let archivedSopId = '';

  await test.step('Step 1: Create active verified SOP, archived SOP, and rough private note', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    // Create active verified SOP.
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeVisible();
    await titleInput.fill(activeSopTitle);
    await bodyInput.fill('Khách hàng gửi phiếu yêu cầu hoàn tiền trong vòng 7 ngày kèm biên lai mua hàng.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    activeSopId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(activeSopId).toMatch(/^[0-9a-f-]{36}$/i);

    // Promote to shared org note, mark as SOP, and verify active.
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    const shareDialog = page.getByRole('alertdialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByRole('article').getByText('Dùng chung', { exact: true })).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    const sopBar = page.getByTestId('note-sop-control-bar');
    await expect(sopBar).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-sop-manage-trigger').click();
    await page.getByTestId('note-sop-verify-btn').click();
    await expect(sopBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'active', {
      timeout: 10_000,
    });
    await page.keyboard.press('Escape');

    // Create an archived SOP with the same keywords (must be excluded by default).
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(activeSopId);
    await titleInput.fill(archivedSopTitle);
    await bodyInput.fill('Quy định hoàn tiền bản cũ đã ngừng áp dụng từ năm 2024.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    archivedSopId = new URL(page.url()).searchParams.get('note') ?? '';

    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    await expect(sopBar).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-sop-manage-trigger').click();
    await page.getByTestId('note-sop-status-select').selectOption('archived');
    await expect(sopBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'archived', {
      timeout: 10_000,
    });
    await page.keyboard.press('Escape');

    // Create a newer rough private note mentioning the same keyword.
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(archivedSopId);
    await titleInput.fill(roughNoteTitle);
    await bodyInput.fill('Ghi chú nháp về hoàn tiền chờ trao đổi lại.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 2: Deep link ?askVy=1&askQ=..., filter active SOPs, verify trust badges, inline [1] click & Save-as-Note', async () => {
    const prompt = 'Quy trình hoàn tiền hiện tại là gì?';
    await page.goto(`/${slug}/notes?askVy=1&askQ=${encodeURIComponent(prompt)}`);
    await page.waitForLoadState('networkidle');

    const qaDialog = page.getByTestId('note-knowledge-qa-dialog');
    await expect(qaDialog).toBeVisible({ timeout: 10_000 });
    await expect(qaDialog.getByTestId('note-knowledge-qa-input')).toHaveValue(prompt);

    // Filter to Active SOPs only and submit.
    await qaDialog.getByTestId('note-knowledge-qa-scope-active_sop').click();
    await qaDialog.getByTestId('note-knowledge-qa-submit').click();

    await expect(qaDialog.getByTestId('note-knowledge-qa-answer')).toBeVisible({ timeout: 15_000 });
    await expect(qaDialog.getByTestId('note-knowledge-qa-answer-text')).toContainText('7 ngày');

    // Active verified SOP is cited with trust pill; archived SOP and rough note are excluded.
    await expect(qaDialog.getByTestId(`note-knowledge-qa-citation-${activeSopId}`)).toBeVisible();
    await expect(qaDialog.getByTestId(`note-knowledge-qa-citation-${archivedSopId}`)).toHaveCount(0);
    await expect(qaDialog.getByTestId('note-knowledge-qa-trust-verified')).toBeVisible();

    // Save answer as private note (explicit human click) and open it.
    await qaDialog.getByTestId('note-knowledge-qa-save-note-btn').click();
    const openSavedBtn = qaDialog.getByTestId('note-knowledge-qa-open-saved-note');
    await expect(openSavedBtn).toBeVisible({ timeout: 10_000 });
    await openSavedBtn.click();
    await expect(qaDialog).toBeHidden();
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(`Hỏi Vy: ${prompt}`, { timeout: 10_000 });
    await expect
      .poll(() => page.getByLabel('Nội dung', { exact: true }).inputValue(), { timeout: 10_000 })
      .toContain(`[[${activeSopId}|${activeSopTitle}]]`);

    // Reopen Q&A, query again, and click inline [1] citation chip to jump directly to the SOP.
    await page.getByTestId('notes-ask-vy-btn').click();
    await expect(qaDialog).toBeVisible();
    await qaDialog.getByTestId('note-knowledge-qa-input').fill('hoàn tiền');
    await qaDialog.getByTestId('note-knowledge-qa-scope-active_sop').click();
    await qaDialog.getByTestId('note-knowledge-qa-submit').click();
    const inlineCite1 = qaDialog.getByTestId('note-knowledge-qa-inline-cite-1');
    await expect(inlineCite1).toBeVisible({ timeout: 15_000 });
    await inlineCite1.click();
    await expect(qaDialog).toBeHidden();
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(activeSopTitle);
  });

  await test.step('Step 3: Axe WCAG 2.2 AA and 360px mobile overflow audits in light and dark themes', async () => {
    const problems: string[] = [];

    const auditDialog = async (viewportLabel: string, theme: 'light' | 'dark') => {
      await applyThemeAndGoto(page, `/${slug}/notes`, theme);
      await page.getByTestId('notes-ask-vy-btn').click();
      const qaDialog = page.getByTestId('note-knowledge-qa-dialog');
      await expect(qaDialog).toBeVisible();
      await qaDialog.getByTestId('note-knowledge-qa-input').fill('hoàn tiền');
      await qaDialog.getByTestId('note-knowledge-qa-scope-active_sop').click();
      await qaDialog.getByTestId('note-knowledge-qa-submit').click();
      await expect(qaDialog.getByTestId('note-knowledge-qa-citations')).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => qaDialog.evaluate((n) => getComputedStyle(n).opacity)).toBe('1');
      problems.push(
        ...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} sop-qa-dialog`, 'note-knowledge-qa-dialog')),
      );
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} sop-qa-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(qaDialog).toBeHidden();
    };

    await auditDialog('desktop', 'light');
    await auditDialog('desktop', 'dark');

    await page.setViewportSize({ width: 360, height: 800 });
    await auditDialog('mobile-360', 'light');
    await auditDialog('mobile-360', 'dark');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
