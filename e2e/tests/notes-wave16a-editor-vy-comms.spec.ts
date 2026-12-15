// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 16A (#7874, Epic #7871):
//   1) Slice 1: Slash command palette (`/meeting` meeting brief) and Write / Split / Preview switcher
//   2) Slice 2: Selection Bar -> deterministic @Vy AI-off polish & action-items preview -> apply & 1-click Undo
//   3) Slice 3: Single-note .md download (slug filename + live content) & clean Print / Save PDF dialog
//   4) Slice 3: Share ONLY selected excerpt from a private note to Project Comms with mandatory ADR-0037 guard
//   5) Axe WCAG 2.2 AA (0 serious/critical violations) & 360px mobile overflow checks in light and dark themes
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1680, height: 900 } });

async function createProjectViaUi(page: Page, slug: string, name: string): Promise<{ path: string; id: string }> {
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel('Tên dự án', { exact: true }).fill(name);
  await createDialog.getByLabel('Tên dự án', { exact: true }).press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const path = new URL(page.url()).pathname;
  const id = path.split('/').at(-1) ?? '';
  return { path, id };
}

async function selectRangeInTextarea(body: Locator, start: number, end: number): Promise<void> {
  await body.focus();
  await body.evaluate(
    (el, range) => {
      const textarea = el as HTMLTextAreaElement;
      textarea.setSelectionRange(range.start, range.end);
    },
    { start, end },
  );
  await body.dispatchEvent('select');
  await body.dispatchEvent('mouseup');
}

async function selectAllInTextarea(body: Locator): Promise<void> {
  const len = await body.evaluate((el) => (el as HTMLTextAreaElement).value.length);
  await selectRangeInTextarea(body, 0, len);
}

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

test('Wave 16A full flow: slash commands, split preview, @Vy selection AI-off, .md export, print dialog, ADR-0037 Comms share & WCAG 2.2 AA (#7874)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w16a');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 16A Notes Co');

  const project = await createProjectViaUi(page, slug, 'Wave 16A Comms Project');

  const noteTitle = 'Ghi chú họp sản phẩm Đợt 3';
  let noteUrl = `/${slug}/notes`;

  await test.step('Step 1: Create private note, insert template via / slash command, and verify Write/Split/Preview switcher', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    await expect(titleInput).toBeVisible();
    await expect(page.getByRole('article').getByText('Riêng tư', { exact: true })).toBeVisible();

    await titleInput.fill(noteTitle);
    const body = page.getByLabel('Nội dung', { exact: true });
    await body.click();
    await body.type('/meeting');
    await expect(page.getByRole('listbox')).toBeVisible();
    await expect(page.getByTestId('note-slash-option-meetingBrief')).toBeVisible();
    await body.press('Enter');
    await expect(body).toHaveValue(/Biên bản họp nhanh/);

    // Reveal Write/Split/Preview switcher via Aa toggle, then switch to Split view.
    await page.getByTestId('note-format-toggle').click();
    await page.getByTestId('note-mode-split').click();
    const splitPreview = page.getByTestId('note-split-preview');
    await expect(splitPreview).toBeVisible();
    await expect(splitPreview).toContainText('Biên bản họp nhanh');

    // Switch to Preview-only mode and verify textarea is hidden.
    await page.getByTestId('note-mode-preview').click();
    await expect(body).toBeHidden();
    await expect(page.getByRole('article')).toContainText('Biên bản họp nhanh');

    // Return to Write mode.
    await page.getByTestId('note-mode-write').click();
    await expect(body).toBeVisible();
    noteUrl = page.url();
  });

  await test.step('Step 2: Selection Bar -> deterministic @Vy AI-off polish & action-items preview -> apply & 1-click Undo', async () => {
    const body = page.getByLabel('Nội dung', { exact: true });
    const rawDraft = '##Tieu de hop\n*  Can gui bao gia cho khach hang\n*  Can goi lai anh Minh';
    await body.fill(rawDraft);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    await selectAllInTextarea(body);
    await expect(page.getByTestId('note-selection-bar')).toBeVisible();
    await expect(page.getByTestId('note-selection-count')).toBeVisible();

    // Run deterministic Polish via @Vy trigger.
    await page.getByTestId('note-selection-vy-trigger').click();
    await page.getByTestId('note-selection-vy-mode-polish').click();
    const vyPanel = page.getByTestId('note-selection-vy-panel');
    await expect(vyPanel).toBeVisible();
    await expect(page.getByTestId('note-selection-vy-output')).toContainText('## Tieu de hop');

    // Apply replace and verify 1-click Undo restores original draft.
    await page.getByTestId('note-selection-vy-replace').click();
    await expect(body).toHaveValue(/## Tieu de hop/);
    await expect(page.getByTestId('note-selection-vy-undo-bar')).toBeVisible();
    await page.getByTestId('note-selection-vy-undo').click();
    await expect(body).toHaveValue(rawDraft);

    // Run deterministic Action items preview and verify create-todos CTA appears.
    await selectAllInTextarea(body);
    const actionItemsBtn = page.getByTestId('note-selection-vy-mode-action_items');
    if (!(await actionItemsBtn.isVisible())) {
      await page.getByTestId('note-selection-vy-trigger').click();
    }
    await actionItemsBtn.click();
    await expect(vyPanel).toBeVisible();
    await expect(page.getByTestId('note-selection-vy-create-todos')).toBeVisible();
    await page.getByTestId('note-selection-vy-dismiss').click();
    await expect(vyPanel).toBeHidden();
  });

  await test.step('Step 3: Export single note as .md and inspect Print / Save PDF preview dialog', async () => {
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-export-md').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('ghi-chu-hop-san-pham-dot-3.md');
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const content = readFileSync(downloadedPath!, 'utf8');
    expect(content).toContain(`# ${noteTitle}`);
    expect(content).toContain('Can gui bao gia cho khach hang');

    // Open Print / Save PDF dialog and verify clean printable sheet.
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-print-pdf').click();
    const printDialog = page.getByTestId('note-print-dialog');
    await expect(printDialog).toBeVisible();
    await expect(printDialog.getByTestId('note-print-sheet')).toBeVisible();
    await expect(printDialog.getByTestId('note-print-title')).toContainText(noteTitle);
    await expect(printDialog.getByTestId('note-print-trigger')).toBeVisible();
    await printDialog.getByTestId('note-print-close').click();
    await expect(printDialog).toBeHidden();
  });

  await test.step('Step 4: Share ONLY selected excerpt from private note to Project Comms with ADR-0037 guard', async () => {
    const body = page.getByLabel('Nội dung', { exact: true });
    const privateSecret = 'Ghi chú nội bộ riêng: không chia sẻ dòng này';
    const approvedExcerpt = 'Quyết định: chốt lịch phát hành thứ 6';
    const fullBody = `${privateSecret}\n${approvedExcerpt}`;
    await body.fill(fullBody);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    const excerptStart = fullBody.indexOf(approvedExcerpt);
    await selectRangeInTextarea(body, excerptStart, excerptStart + approvedExcerpt.length);
    await expect(page.getByTestId('note-selection-share-comms')).toBeVisible();
    await page.getByTestId('note-selection-share-comms').click();

    const shareDialog = page.getByTestId('note-share-comms-dialog');
    await expect(shareDialog).toBeVisible();

    // ADR-0037 guard: warning banner visible and submit disabled until checkbox is checked.
    await expect(shareDialog.getByTestId('note-share-comms-private-warning')).toBeVisible();
    const submitBtn = shareDialog.getByTestId('note-share-comms-submit');
    await expect(submitBtn).toBeDisabled();

    // Ensure project loaded and excerpt textarea contains ONLY the selected excerpt (not the unselected private secret).
    await expect(shareDialog.getByTestId('note-share-comms-project')).toBeVisible();
    await expect(shareDialog.getByTestId('note-share-comms-body')).toHaveValue(approvedExcerpt);

    const threadTitle = 'Quyết định họp Đợt 3';
    await shareDialog.getByTestId('note-share-comms-title').fill(threadTitle);
    await shareDialog.getByTestId('note-share-comms-private-checkbox').click();
    await expect(submitBtn).toBeEnabled();

    await submitBtn.click();
    await expect(shareDialog.getByTestId('note-share-comms-success')).toBeVisible();
    const openCommsLink = shareDialog.getByTestId('note-share-comms-open-link');
    await expect(openCommsLink).toBeVisible();

    // Verify in DB that the original note remained strictly private (never flipped to org).
    const noteRows = sql<{ visibility: string }>(
      `SELECT n.visibility
         FROM ludy_notes.note n
         JOIN ludy_kernel.tenant t ON t.org_id = n.org_id
        WHERE t.slug = :'slug'
          AND n.title = :'title'`,
      { slug, title: noteTitle },
    );
    expect(noteRows).toEqual([{ visibility: 'private' }]);

    // Verify in DB that the posted Comms message body equals ONLY the approved excerpt and does not leak the unselected line.
    const msgRows = sql<{ body: string }>(
      `SELECT m.body
         FROM ludy_projects.project_comms_message m
         JOIN ludy_projects.project_comms_thread th ON th.org_id = m.org_id AND th.id = m.thread_id
         JOIN ludy_kernel.tenant t ON t.org_id = m.org_id
        WHERE t.slug = :'slug'
          AND th.title = :'threadTitle'`,
      { slug, threadTitle },
    );
    expect(msgRows).toEqual([{ body: approvedExcerpt }]);

    // Navigate to Project Comms via the confirmation link and verify the posted thread appears.
    await openCommsLink.click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/${project.id}\\?view=comms`));
    await expect(page.getByText(threadTitle).first()).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 5: Axe WCAG 2.2 AA and 360px mobile overflow audits in light and dark themes', async () => {
    const problems: string[] = [];

    const auditNotesSurfaces = async (viewportLabel: string, theme: 'light' | 'dark') => {
      await applyThemeAndGoto(page, noteUrl, theme);
      await expect(page.getByTestId('note-doc-bar')).toBeVisible();

      // 1) Notes editor screen
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} notes-editor`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} notes-editor`, true)));

      // 2) Print / Save PDF dialog (via ... doc bar menu)
      await page.getByTestId('note-doc-more-btn').click();
      await page.getByTestId('note-print-pdf').click();
      const printDialog = page.getByTestId('note-print-dialog');
      await expect(printDialog).toBeVisible();
      await expect.poll(() => printDialog.evaluate((n) => getComputedStyle(n).opacity)).toBe('1');
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} print-dialog`, 'note-print-dialog')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} print-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(printDialog).toBeHidden();

      // 3) Share to Project Comms dialog (via Share popover, private note warning state)
      await page.getByTestId('note-share-popover-trigger').click();
      await page.getByTestId('note-share-comms').click();
      const shareDialog = page.getByTestId('note-share-comms-dialog');
      await expect(shareDialog).toBeVisible();
      await expect(shareDialog.getByTestId('note-share-comms-private-warning')).toBeVisible();
      await expect(shareDialog.getByTestId('note-share-comms-project')).toBeVisible();
      await expect.poll(() => shareDialog.evaluate((n) => getComputedStyle(n).opacity)).toBe('1');
      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} share-comms-dialog`, 'note-share-comms-dialog')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} share-comms-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(shareDialog).toBeHidden();
    };

    // Desktop light & dark
    await auditNotesSurfaces('desktop', 'light');
    await auditNotesSurfaces('desktop', 'dark');

    // 360px mobile light & dark
    await page.setViewportSize({ width: 360, height: 800 });
    await auditNotesSurfaces('mobile-360', 'light');
    await auditNotesSurfaces('mobile-360', 'dark');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
