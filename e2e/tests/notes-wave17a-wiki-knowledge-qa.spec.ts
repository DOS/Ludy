// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 17A (#8345, Epic #8337):
//   1) Slice 1: Shared org note -> Collaborative Wiki toggle ON -> 2-level sub-page creation & tree display
//   2) Slice 3: @Vy Knowledge Base Q&A modal in Notes -> submit Vietnamese question -> deterministic AI-off
//      answer + clickable citation source chip -> jump straight to cited note
//   3) Slice 3: Global Cmd+K palette -> "Hỏi Vy trong Ghi chú" from another route -> opens Notes Q&A modal
//   4) Axe WCAG 2.2 AA (0 serious/critical violations) & 360px mobile overflow checks in light and dark themes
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

test('Wave 17A full flow: collaborative Wiki, 2-level sub-pages, @Vy Knowledge Q&A citations, Cmd+K & WCAG 2.2 AA (#8345)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w17a');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 17A Wiki Co');

  const wikiTitle = 'Sổ tay chính sách công ty';
  const subpageTitle = 'Chính sách hoàn tiền khách hàng';
  const privatePolicyTitle = 'Ghi chú riêng quy trình bảo hành';
  let wikiNoteId = '';
  let privateNoteId = '';
  let notesUrl = `/${slug}/notes`;

  await test.step('Step 1: Create shared org note, enable Collaborative Wiki, and add a 2-level sub-page', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    await expect(titleInput).toBeVisible();
    await titleInput.fill(wikiTitle);

    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await bodyInput.fill('Tổng hợp các quy định nội bộ dùng chung cho toàn đội ngũ.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    wikiNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(wikiNoteId).toMatch(/^[0-9a-f-]{36}$/i);

    // Promote note to shared org visibility via Share popover.
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    const shareDialog = page.getByRole('alertdialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByRole('article').getByText('Dùng chung', { exact: true })).toBeVisible({ timeout: 10_000 });

    // Enable Collaborative Wiki editing toggle inside document ... menu.
    await page.getByTestId('note-doc-more-btn').click();
    const wikiToggle = page.getByTestId('note-wiki-editable-toggle');
    await expect(wikiToggle).toBeVisible({ timeout: 10_000 });
    await expect(wikiToggle).toHaveAttribute('aria-checked', 'false');
    await wikiToggle.click();
    await expect(wikiToggle).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });

    // Create a level-2 sub-page under the shared Wiki note.
    if (!(await page.getByTestId('note-add-subpage-btn').isVisible())) {
      await page.getByTestId('note-doc-more-btn').click();
    }
    await page.getByTestId('note-add-subpage-btn').click();
    await expect(page.getByTestId('note-parent-breadcrumb')).toBeVisible({ timeout: 10_000 });
    await titleInput.fill(subpageTitle);
    await bodyInput.fill('Khách hàng được hoàn tiền trong vòng 7 ngày nếu sản phẩm có lỗi kỹ thuật.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    notesUrl = page.url();
  });

  await test.step('Step 2: Create a private note, ask @Vy Knowledge Base Q&A, verify citation chip & jump to note', async () => {
    const previousNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(previousNoteId);
    await titleInput.fill(privatePolicyTitle);
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await bodyInput.fill('Thời hạn bảo hành thiết bị tiêu chuẩn là 12 tháng kể từ ngày bàn giao.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    privateNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(privateNoteId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(privateNoteId).not.toBe(previousNoteId);

    // Open @Vy Knowledge Q&A modal from Notes header.
    await page.getByTestId('notes-ask-vy-btn').click();
    const qaDialog = page.getByTestId('note-knowledge-qa-dialog');
    await expect(qaDialog).toBeVisible();

    await qaDialog.getByTestId('note-knowledge-qa-input').fill('Chính sách hoàn tiền cho khách hàng là gì?');
    await qaDialog.getByTestId('note-knowledge-qa-submit').click();

    await expect(qaDialog.getByTestId('note-knowledge-qa-answer')).toBeVisible({ timeout: 15_000 });
    await expect(qaDialog.getByTestId('note-knowledge-qa-mode-badge')).toBeVisible();
    await expect(qaDialog.getByTestId('note-knowledge-qa-answer-text')).toContainText('7 ngày');

    const citationsList = qaDialog.getByTestId('note-knowledge-qa-citations');
    await expect(citationsList).toBeVisible();
    const refundCitation = citationsList.getByRole('button', { name: new RegExp(subpageTitle) });
    await expect(refundCitation).toBeVisible();

    // Clicking citation chip closes dialog and jumps directly to the cited note.
    await refundCitation.click();
    await expect(qaDialog).toBeHidden();
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(subpageTitle);
  });

  await test.step('Step 3: Trigger global Cmd+K palette from Overview and open "Hỏi Vy trong Ghi chú"', async () => {
    await page.goto(`/${slug}/overview`);
    await page.waitForLoadState('networkidle');

    await page.keyboard.press('Control+k');
    const combobox = page.getByRole('combobox');
    await expect(combobox).toBeVisible();
    await combobox.fill('Hỏi Vy');

    const askVyOption = page.getByRole('option', { name: /Hỏi Vy trong Ghi chú/ });
    await expect(askVyOption).toBeVisible();
    await askVyOption.click();

    await expect(page).toHaveURL(new RegExp(`/${slug}/notes`));
    const qaDialog = page.getByTestId('note-knowledge-qa-dialog');
    await expect(qaDialog).toBeVisible({ timeout: 10_000 });

    // Query private note through Cmd+K opened Q&A dialog and jump straight to it.
    await qaDialog.getByTestId('note-knowledge-qa-input').fill('Thời hạn bảo hành thiết bị bao lâu?');
    await qaDialog.getByTestId('note-knowledge-qa-submit').click();
    await expect(qaDialog.getByTestId('note-knowledge-qa-answer-text')).toContainText('12 tháng', { timeout: 15_000 });
    await qaDialog.getByTestId(`note-knowledge-qa-citation-${privateNoteId}`).click();
    await expect(qaDialog).toBeHidden();
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(privatePolicyTitle);
  });

  await test.step('Step 4: Axe WCAG 2.2 AA and 360px mobile overflow audits in light and dark themes', async () => {
    const problems: string[] = [];

    const auditSurfaces = async (viewportLabel: string, theme: 'light' | 'dark') => {
      await applyThemeAndGoto(page, notesUrl, theme);
      await expect(page.getByTestId('notes-ask-vy-btn')).toBeVisible();

      // 1) Notes workspace with Collaborative Wiki & sub-pages
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} notes-wiki`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} notes-wiki`, true)));

      // 2) @Vy Knowledge Base Q&A dialog (with rendered answer & citation chips)
      await page.getByTestId('notes-ask-vy-btn').click();
      const qaDialog = page.getByTestId('note-knowledge-qa-dialog');
      await expect(qaDialog).toBeVisible();
      await qaDialog.getByTestId('note-knowledge-qa-input').fill('hoàn tiền');
      await qaDialog.getByTestId('note-knowledge-qa-submit').click();
      await expect(qaDialog.getByTestId('note-knowledge-qa-citations')).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => qaDialog.evaluate((n) => getComputedStyle(n).opacity)).toBe('1');
      problems.push(
        ...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} knowledge-qa-dialog`, 'note-knowledge-qa-dialog')),
      );
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} knowledge-qa-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(qaDialog).toBeHidden();
    };

    // Desktop light & dark
    await auditSurfaces('desktop', 'light');
    await auditSurfaces('desktop', 'dark');

    // 360px mobile light & dark
    await page.setViewportSize({ width: 360, height: 800 });
    await auditSurfaces('mobile-360', 'light');
    await auditSurfaces('mobile-360', 'dark');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
