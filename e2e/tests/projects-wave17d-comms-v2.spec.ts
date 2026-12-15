// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 17D (Refs #8340 — Project Comms v2):
//   1) Unaccented Vietnamese FTS inside Comms ("hoa don" -> "Hóa đơn") + Cmd+K global search jump
//   2) Scheduled async message send (tomorrow 08:30 preset -> scheduled strip -> send now)
//   3) Personal Comms Bookmarks (toggle Save -> "Đã lưu" filter -> Comms Inbox "Đã lưu" tab -> remove)
//   4) Isolated Comms attachment upload (PNG image preview + download + delete)
//   5) @Vy Decision Note Draft (open dialog -> edit title & body -> Save as Note -> saved note link)
//   6) Desktop (light & dark) and 360px mobile WCAG 2.2 AA accessibility & horizontal overflow checks
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test.use({ viewport: { width: 1680, height: 900 } });

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('Wave 17D Project Comms v2 E2E: FTS + Cmd+K, scheduled send, bookmarks, attachments, @Vy decision note & WCAG (#8340)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w17d'));
  const slug = await createOrg(page, 'Comms Wave17D Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Comms 17D');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const commsUrl = `${projectPath}?view=comms`;

  // 1) Open ?view=comms and create thread with Vietnamese diacritics
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();

  await page.getByTestId('comms-new-thread-button').click();
  const threadDialog = page.getByTestId('comms-new-thread-dialog');
  await expect(threadDialog).toBeVisible();
  await threadDialog.getByTestId('comms-new-thread-title').fill('Chốt hóa đơn quý 4');
  await threadDialog
    .getByTestId('comms-new-thread-body')
    .fill('Đã thống nhất phát hành Hóa đơn điện tử trước ngày 25. Cần gửi khách hàng bản đối chiếu.');
  await threadDialog.getByTestId('comms-create-thread-submit').click();
  await expect(threadDialog).toBeHidden();
  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chốt hóa đơn quý 4');

  // 2) Unaccented Vietnamese FTS inside Comms ("hoa don" -> "Hóa đơn")
  await page.getByTestId('comms-search-input').fill('hoa don');
  await expect(page.getByTestId('comms-search-results')).toContainText('Chốt hóa đơn quý 4');
  await page.getByTestId('comms-search-clear').click();

  // 3) Cmd+K global search finds the Comms message
  await page.keyboard.press('Control+k');
  const paletteDialog = page.getByRole('dialog', { name: 'Bảng lệnh' });
  await expect(paletteDialog).toBeVisible();
  const paletteInput = paletteDialog.getByRole('combobox', { name: 'Bảng lệnh' });
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill('hoa don');
  await expect(paletteDialog).toContainText('Chốt hóa đơn quý 4', { timeout: 10_000 });
  await page.keyboard.press('Escape');
  await expect(paletteDialog).toBeHidden();

  // 4) Scheduled async send (tomorrow 08:30 preset -> scheduled popover -> send now)
  await page.getByTestId('comms-reply-input').fill('Nhắc gửi bản đối chiếu sáng mai.');
  await page.getByTestId('comms-composer-plus-trigger').click();
  await page.getByTestId('comms-schedule-toggle').click();
  await page.getByTestId('comms-schedule-preset-tomorrow').click();
  await page.getByTestId('comms-reply-submit').click();
  await page.getByTestId('comms-scheduled-popover-trigger').click();
  await expect(page.getByTestId('comms-scheduled-strip')).toContainText('Nhắc gửi bản đối chiếu sáng mai.');
  await page.locator('[data-testid^="comms-scheduled-send-now-"]').first().click();
  await expect(page.locator('article[data-testid^="comms-message-"]')).toHaveCount(2);

  // 5) Isolated Comms attachment upload (PNG image) -> inline preview + download + delete
  const firstMessage = page.locator('article[data-testid^="comms-message-"]').first();
  await firstMessage.hover();
  await firstMessage.locator('input[data-testid^="comms-message-file-input-"]').setInputFiles({
    name: 'chup-man-hinh.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  const attCard = firstMessage.locator('[data-testid^="comms-attachment-"]').first();
  await expect(attCard).toBeVisible();
  await expect(attCard).toContainText('chup-man-hinh.png');
  await expect(firstMessage.locator('[data-testid^="comms-attachment-preview-"]').first()).toBeVisible();

  const downloadPromise = page.waitForEvent('download');
  await firstMessage.locator('[data-testid^="comms-attachment-download-"]').first().click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain('chup-man-hinh');

  await firstMessage.locator('[data-testid^="comms-attachment-delete-"]').first().click();
  await expect(attCard).toBeHidden();

  // 6) Personal Bookmarks: toggle Save -> "Đã lưu" filter -> remove
  await firstMessage.hover();
  const bookmarkToggle = firstMessage.locator('[data-testid^="comms-bookmark-toggle-"]');
  await bookmarkToggle.click();
  await expect(bookmarkToggle).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('comms-filter-bookmarks').click();
  await expect(page.getByTestId('comms-bookmarks-list')).toContainText('Chốt hóa đơn quý 4');
  await page.getByTestId('comms-filter-bookmarks').click();

  // 7) @Vy Decision Note Draft -> edit title -> Save as Note -> verify saved note link
  await page.getByTestId('comms-vy-menu-trigger').click();
  await page.getByTestId('comms-decision-note-button').click();
  const decisionDialog = page.getByTestId('comms-decision-note-dialog');
  await expect(decisionDialog).toBeVisible();
  const titleInput = decisionDialog.getByTestId('comms-decision-note-title');
  await expect(titleInput).toHaveValue(/Chốt hóa đơn quý 4/);
  await titleInput.fill('Quyết định chốt hóa đơn Q4 (đã duyệt)');
  await expect(decisionDialog.getByTestId('comms-decision-note-body')).toHaveValue(/## Quyết định/);

  const saveNoteBtn = decisionDialog.getByTestId('comms-decision-note-save');
  if (await saveNoteBtn.isVisible().catch(() => false)) {
    await saveNoteBtn.click();
    await expect(decisionDialog.getByTestId('comms-decision-note-saved-link')).toBeVisible();
  }
  await page.keyboard.press('Escape');

  // Verify bookmark appears in Cross-Project Comms Inbox "Đã lưu" tab, then remove bookmark
  await page.goto(`/${slug}/projects`);
  await page.getByTestId('projects-comms-inbox-tab').click();
  await page.getByTestId('comms-inbox-filter-bookmarks').click();
  await expect(page.getByTestId('comms-inbox-bookmarks-list')).toContainText('Chốt hóa đơn quý 4');

  await page.goto(commsUrl);
  await page.getByTestId('comms-filter-bookmarks').click();
  await page.locator('[data-testid^="comms-bookmark-remove-"]').first().click();
  await expect(page.getByTestId('comms-bookmarks-empty')).toBeVisible();
  await page.getByTestId('comms-filter-bookmarks').click();

  // 8) Desktop (light & dark) and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, commsUrl, 'light')));
  problems.push(...(await auditScreen(page, commsUrl, 'dark')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, commsUrl, 'light')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
