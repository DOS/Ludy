// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 18A Slice 3 (#8534, Epic #8531):
//   1) Create a related workspace note + a rough process note in Notes
//   2) Trigger "Nhờ Vy chuẩn hóa SOP" -> verify AI-off deterministic SOP draft, @Vy draft badge,
//      review cycle badge, and verified internal [[Note Title]] link checkbox
//   3) Verify cancelling leaves the original note untouched (read-only proposal)
//   4) Reopen, confirm explicit human "Áp dụng vào ghi chú" -> verify SOP sections + Related Notes
//      [[Title]] wikilink persist across reload
//   5) Axe WCAG 2.2 AA (0 serious/critical violations) + 375px mobile overflow & >=44px touch targets
//      in light and dark themes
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

test('Wave 18A Slice 3: @Vy SOP Standardizer, verified internal link suggestions, explicit apply & 375px WCAG 2.2 AA (#8534)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w18a-sop');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 18A SOP Co');

  const relatedTitle = 'Chính sách hoàn tiền khách hàng';
  const roughTitle = 'Xử lý yêu cầu hoàn tiền đơn hàng';
  const roughBody = [
    'Mục tiêu: xử lý hoàn tiền nhanh cho khách hàng.',
    '- Tiếp nhận mã đơn hàng và hóa đơn gốc.',
    '- Kiểm tra điều kiện hoàn tiền trong 7 ngày.',
    'Lưu ý rủi ro: không duyệt chi nếu thiếu chứng từ đối chiếu.',
  ].join('\n');

  let relatedNoteId = '';
  let roughNoteUrl = `/${slug}/notes`;

  await test.step('Step 1: Create a related policy note and a rough workflow note', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    // Related policy note
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeVisible();
    await titleInput.fill(relatedTitle);
    await bodyInput.fill('Khách hàng được hoàn tiền trong vòng 7 ngày khi đơn hàng gặp lỗi kỹ thuật và có hóa đơn.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    relatedNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(relatedNoteId).toMatch(/^[0-9a-f-]{36}$/i);

    // Rough note to standardize into SOP
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toHaveValue('Ghi chú mới', { timeout: 10_000 });
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(relatedNoteId);
    await titleInput.fill(roughTitle);
    await bodyInput.fill(roughBody);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    roughNoteUrl = page.url();
  });

  await test.step('Step 2: Open @Vy SOP Standardizer, verify AI-off draft & link suggestion, cancel leaves note untouched', async () => {
    await page.getByTestId('note-doc-vy-btn').click();
    await page.getByTestId('note-standardize-sop-btn').click();
    const dialog = page.getByTestId('note-sop-vy-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('note-sop-vy-result')).toBeVisible({ timeout: 15_000 });

    await expect(dialog.getByTestId('note-sop-vy-draft-badge')).toContainText('Bản nháp từ @Vy');
    await expect(dialog.getByTestId('note-sop-vy-mode-badge')).toBeVisible();
    await expect(dialog.getByTestId('note-sop-vy-mode-hint')).toBeVisible();
    await expect(dialog.getByTestId('note-sop-vy-review-days')).toContainText('90 ngày');
    await expect(dialog.getByTestId('note-sop-vy-body-input')).toHaveValue(/## Mục tiêu/);
    await expect(dialog.getByTestId('note-sop-vy-body-input')).toHaveValue(/## Các bước thực hiện/);

    const linkItem = dialog.getByTestId(`note-sop-vy-link-item-${relatedNoteId}`);
    await expect(linkItem).toBeVisible();
    await expect(linkItem).toContainText(`[[${relatedTitle}]]`);

    // Cancel without applying: original note must remain unchanged.
    await dialog.getByTestId('note-sop-vy-cancel').click();
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(roughTitle);
    await expect(page.getByLabel('Nội dung', { exact: true })).toHaveValue(roughBody);
  });

  await test.step('Step 3: Reopen, confirm explicit human apply with checked link, and verify persistence after reload', async () => {
    await page.getByTestId('note-standardize-sop-btn').click();
    const dialog = page.getByTestId('note-sop-vy-dialog');
    await expect(dialog.getByTestId('note-sop-vy-result')).toBeVisible({ timeout: 15_000 });

    const linkCheckbox = dialog.getByTestId(`note-sop-vy-link-checkbox-${relatedNoteId}`);
    await expect(linkCheckbox).toBeVisible();
    await expect(linkCheckbox).toHaveAttribute('aria-checked', 'true');

    await dialog.getByTestId('note-sop-vy-apply').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(`SOP: ${roughTitle}`, { timeout: 10_000 });
    const appliedBody = await page.getByLabel('Nội dung', { exact: true }).inputValue();
    expect(appliedBody).toContain('## Mục tiêu');
    expect(appliedBody).toContain('## Kiểm soát rủi ro');
    expect(appliedBody).toContain('## Tài liệu liên quan');
    expect(appliedBody).toContain(`[[${relatedTitle}]]`);

    // Reload page and confirm persistence from DB, including auto-promoted Draft SOP badge.
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(`SOP: ${roughTitle}`, { timeout: 10_000 });
    await expect(page.getByLabel('Nội dung', { exact: true })).toHaveValue(new RegExp(`\\[\\[${relatedTitle}\\]\\]`));
    await expect(page.getByTestId('note-sop-status-badge').first()).toHaveAttribute('data-sop-state', 'draft');
  });

  await test.step('Step 4: Axe WCAG 2.2 AA, 375px mobile overflow & >=44px touch targets in light and dark themes', async () => {
    const problems: string[] = [];

    const auditSurface = async (viewportLabel: string, theme: 'light' | 'dark', checkTouchTargets: boolean) => {
      await page.evaluate(() => localStorage.removeItem('ludy:notes:inspector-open'));
      await applyThemeAndGoto(page, roughNoteUrl, theme);
      await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
      await page.getByTestId('note-doc-vy-btn').click();
      const triggerBtn = page.getByTestId('note-standardize-sop-btn');
      await expect(triggerBtn).toBeVisible();

      if (checkTouchTargets) {
        const triggerBox = await triggerBtn.boundingBox();
        if (!triggerBox || triggerBox.height < 44) {
          problems.push(`${viewportLabel} ${theme}: note-standardize-sop-btn height < 44px (${triggerBox?.height ?? 0}px)`);
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} notes-editor`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} notes-editor`, true)));

      await triggerBtn.click();
      const dialog = page.getByTestId('note-sop-vy-dialog');
      await expect(dialog.getByTestId('note-sop-vy-result')).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => dialog.evaluate((n) => getComputedStyle(n).opacity)).toBe('1');

      if (checkTouchTargets) {
        for (const tid of ['note-sop-vy-apply', 'note-sop-vy-cancel', `note-sop-vy-link-item-${relatedNoteId}`]) {
          const box = await dialog.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${viewportLabel} ${theme}: ${tid} height < 44px (${box?.height ?? 0}px)`);
          }
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} sop-vy-dialog`, 'note-sop-vy-dialog')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} sop-vy-dialog`, false)));

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await page.getByTestId('note-inspector-close-btn').click();
      await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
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
