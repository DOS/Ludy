// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 19B Slice 1 (#8776, Refs #8774):
//   1) Multi-level sub-page creation L1 -> L2 -> L3 -> L4 (via editor button and sidebar tree + button)
//   2) Full clickable breadcrumb trail (Root / L1 / L2 / L3 / L4) and jump navigation
//   3) Recursive collapsible sidebar tree (expand/collapse toggle, aria-expanded, descendant count badge)
//   4) Safe reparenting picker (filters out self/descendants, moves L4 directly under L1, updates breadcrumbs & tree)
//   5) Axe WCAG 2.2 AA (0 serious/critical violations) & 360px mobile overflow checks in light and dark themes
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1680, height: 900 } });

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view + 2) {
    problems.push(`${label}: page horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`);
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

test('Wave 19B Slice 1: multi-level nested sub-pages (L1->L4), breadcrumbs, collapse/expand, reparenting & WCAG 2.2 AA (#8776)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w19b-s1');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 19B Wiki Tree Co');

  const l1Title = 'Sổ tay vận hành';
  const l2Title = 'Quy trình nhân sự';
  const l3Title = 'Nghỉ phép năm';
  const l4Title = 'Biểu mẫu phê duyệt';
  let l1Id = '';
  let l2Id = '';
  let l3Id = '';
  let l4Id = '';

  const renameActiveNote = async (title: string, body: string) => {
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    await expect(titleInput).toBeVisible({ timeout: 10_000 });
    await titleInput.fill(title);
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await bodyInput.fill(body);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
  };

  await test.step('Step 1: Create 4-level hierarchy L1 -> L2 -> L3 -> L4', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    // L1 root note
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).toMatch(/^[0-9a-f-]{36}$/i);
    l1Id = new URL(page.url()).searchParams.get('note') ?? '';
    await renameActiveNote(l1Title, 'Tài liệu gốc vận hành công ty.');

    // L2 via editor ... menu "+ Trang con"
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-add-subpage-btn').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(l1Id);
    l2Id = new URL(page.url()).searchParams.get('note') ?? '';
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue('Trang con mới', { timeout: 10_000 });
    await renameActiveNote(l2Title, 'Hướng dẫn quản lý nhân sự.');

    // L3 via editor ... menu "+ Trang con"
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-add-subpage-btn').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(l2Id);
    l3Id = new URL(page.url()).searchParams.get('note') ?? '';
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue('Trang con mới', { timeout: 10_000 });
    await renameActiveNote(l3Title, 'Quy định số ngày nghỉ phép năm.');

    // L4 via sidebar tree inline "+" button on L3
    const addUnderL3 = page.getByTestId(`note-tree-add-subpage-${l3Id}`);
    await expect(addUnderL3).toBeVisible({ timeout: 10_000 });
    await addUnderL3.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(l3Id);
    l4Id = new URL(page.url()).searchParams.get('note') ?? '';
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue('Trang con mới', { timeout: 10_000 });
    await renameActiveNote(l4Title, 'Mẫu đơn xin nghỉ có chữ ký quản lý.');

    // Verify descendant count badge on L1 shows 3 sub-pages recursively (L2 + L3 + L4).
    await expect(page.getByTestId(`note-subpages-count-${l1Id}`)).toContainText('3 trang con', { timeout: 10_000 });
  });

  await test.step('Step 2: Verify full breadcrumb trail and click breadcrumb to navigate to L2', async () => {
    const breadcrumbs = page.getByTestId('note-breadcrumbs');
    await expect(breadcrumbs).toBeVisible();
    await expect(breadcrumbs.getByTestId(`note-breadcrumb-link-${l1Id}`)).toHaveText(l1Title);
    await expect(breadcrumbs.getByTestId(`note-breadcrumb-link-${l2Id}`)).toHaveText(l2Title);
    await expect(breadcrumbs.getByTestId(`note-breadcrumb-link-${l3Id}`)).toHaveText(l3Title);
    await expect(breadcrumbs.getByTestId('note-breadcrumb-current')).toHaveText(l4Title);

    // Click L2 breadcrumb link to jump directly to L2.
    await breadcrumbs.getByTestId(`note-breadcrumb-link-${l2Id}`).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).toBe(l2Id);
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(l2Title);
  });

  await test.step('Step 3: Collapse and expand recursive sidebar tree branches', async () => {
    const l1Toggle = page.getByTestId(`note-subpages-toggle-${l1Id}`);
    await expect(l1Toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(`note-subpages-list-${l1Id}`)).toBeVisible();

    await l1Toggle.click();
    await expect(l1Toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId(`note-subpages-list-${l1Id}`)).toBeHidden();

    await l1Toggle.click();
    await expect(l1Toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(`note-subpages-list-${l1Id}`)).toBeVisible();
  });

  await test.step('Step 4: Reparent L4 directly under L1 via reparent picker and verify updated breadcrumbs', async () => {
    // Open L4 from sidebar tree
    await page.getByTestId('note-subpage-tree').getByRole('link', { name: new RegExp(l4Title) }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).toBe(l4Id);
    await expect(page.getByTestId('note-breadcrumb-current')).toHaveText(l4Title);

    // Open reparent picker via ... overflow menu
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-reparent-trigger').click();
    const picker = page.getByTestId('note-reparent-picker');
    await expect(picker).toBeVisible();

    const select = picker.getByTestId('note-reparent-select');
    // Self (L4) must NOT appear as an option.
    const optionValues = await select.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    expect(optionValues).not.toContain(l4Id);
    expect(optionValues).toContain(l1Id);

    // Move L4 directly under L1
    await select.selectOption(l1Id);
    await picker.getByTestId('note-reparent-apply-btn').click();
    await expect(picker).toBeHidden({ timeout: 10_000 });

    // Breadcrumb now shows Root / L1 / L4 (no L2 or L3)
    const breadcrumbs = page.getByTestId('note-breadcrumbs');
    await expect(breadcrumbs.getByTestId(`note-breadcrumb-link-${l1Id}`)).toBeVisible({ timeout: 10_000 });
    await expect(breadcrumbs.getByTestId(`note-breadcrumb-link-${l2Id}`)).toBeHidden();
    await expect(breadcrumbs.getByTestId(`note-breadcrumb-link-${l3Id}`)).toBeHidden();
    await expect(breadcrumbs.getByTestId('note-breadcrumb-current')).toHaveText(l4Title);
  });

  await test.step('Step 5: Axe WCAG 2.2 AA and 360px mobile overflow audits in light and dark themes', async () => {
    const problems: string[] = [];
    const noteUrl = `/${slug}/notes?list=mine&note=${l4Id}`;
    const listUrl = `/${slug}/notes?list=mine`;

    const auditSurfaces = async (viewportLabel: string, theme: 'light' | 'dark') => {
      await applyThemeAndGoto(page, noteUrl, theme);
      await expect(page.getByTestId('note-breadcrumbs')).toBeVisible({ timeout: 10_000 });

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} note-breadcrumbs`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} note-breadcrumbs`, true)));

      // Open reparent picker and audit it too
      await page.getByTestId('note-doc-more-btn').click();
      await page.getByTestId('note-reparent-trigger').click();
      await expect(page.getByTestId('note-reparent-picker')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} reparent-picker`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} reparent-picker`, true)));

      if (viewportLabel === 'mobile-360') {
        await applyThemeAndGoto(page, listUrl, theme);
        await expect(page.getByTestId('note-subpage-tree')).toBeVisible({ timeout: 10_000 });
        problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} subpage-tree`)));
        problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} subpage-tree`, true)));
      }
    };

    await auditSurfaces('desktop', 'light');
    await auditSurfaces('desktop', 'dark');

    await page.setViewportSize({ width: 360, height: 800 });
    await auditSurfaces('mobile-360', 'light');
    await auditSurfaces('mobile-360', 'dark');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
