// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 21A Slice 3 (#9090, Refs #9087):
//   1) Create Project & Task in /$slug/projects
//   2) Insert {{task:<id>}} and {{project:<id>}} via /task & /project pickers in /$slug/notes
//   3) Preview live embed cards, toggle task status directly from embed card, verify persistence on board
//   4) Publish public share link /-/note/:token and verify redacted placeholder with zero leaked titles/UUIDs
//   5) Verify Print dialog renders static embed cards and Axe WCAG 2.2 AA + 0 horizontal overflow on 1440px & 375px light & dark
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Ho_Chi_Minh' });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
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
      problems.push(`${label} [${containerTestId}]: container not found`);
    } else if (boxWidths.scroll > boxWidths.client + 2) {
      problems.push(`${label} [${containerTestId}]: overflow (${boxWidths.scroll}px > ${boxWidths.client}px)`);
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

test('Wave 21A Slice 3: live task & project embeds, /task & /project pickers, quick toggle, print, public redaction, and WCAG 2.2 AA (#9090)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w21a-embeds');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 21A Embeds Co');

  const projectName = 'Dự án Triển khai Wave 21A';
  const taskTitle = 'Thiết kế thẻ nhúng trực tiếp';
  const secondTaskTitle = 'Kiểm tra tiến độ dự án';
  const noteTitle = 'Tài liệu tổng hợp tiến độ Wave 21A';
  let projectId = '';
  let taskId = '';
  let noteUrl = '';
  let publicShareUrl = '';

  await test.step('Step 1: Create a project and two tasks on /$slug/projects', async () => {
    await page.goto(`/${slug}/projects`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await waitOpacitySettled(createDialog);
    await createDialog.getByLabel('Tên dự án').fill(projectName);
    await createDialog.getByLabel('Tên dự án').press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
    projectId = new URL(page.url()).pathname.split('/').pop()!;
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/i);

    await page.getByTestId('empty-onboarding-add-task').click();
    const addDialog = page.getByTestId('project-header-add-task-dialog');
    await waitOpacitySettled(addDialog);
    await addDialog.getByTestId('project-header-add-task-title').fill(taskTitle);
    await addDialog.getByTestId('project-header-add-task-submit').click();
    await expect(addDialog).toBeHidden();

    const taskCard = page.locator('[data-testid="project-task-card"]').first();
    await expect(taskCard).toBeVisible({ timeout: 10_000 });
    taskId = (await taskCard.getAttribute('data-task-id')) ?? '';
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/i);

    // Add a second open task so the project embed card retains an expandable open-task preview list even after task 1 is toggled done.
    await page.getByTestId('quick-add-todo').click();
    const quickForm = page.getByTestId('quick-add-form-todo');
    await quickForm.getByLabel('Tên việc').fill(secondTaskTitle);
    await quickForm.getByRole('button', { name: 'Thêm', exact: true }).click();
    await expect(quickForm).toBeHidden();
    await expect(page.locator('[data-testid="project-task-card"]')).toHaveCount(2, { timeout: 10_000 });
  });

  await test.step('Step 2: Create a shared org note and insert task & project embeds via /task & /project pickers', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();

    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeVisible();
    await titleInput.fill(noteTitle);

    // Promote to shared org note so we can also create a public link later.
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByTestId('note-doc-comments-btn')).toBeVisible({ timeout: 10_000 });

    // Insert task via /task slash command.
    await bodyInput.click();
    await bodyInput.fill('Tổng hợp công việc đang triển khai:\n');
    await bodyInput.press('End');
    await bodyInput.type('/task');
    await expect(page.getByTestId('note-slash-option-embedTask')).toBeVisible();
    await page.getByTestId('note-slash-option-embedTask').click();

    const pickerDialog = page.getByTestId('note-embed-picker-dialog');
    await waitOpacitySettled(pickerDialog);
    await pickerDialog.getByTestId('note-embed-picker-search').fill('Thẻ nhúng');
    await pickerDialog.getByTestId(`note-embed-picker-item-${taskId}`).click();
    await expect(pickerDialog).toBeHidden();
    await expect(bodyInput).toHaveValue(new RegExp(`\\{\\{task:${taskId}\\}\\}`));

    // Insert project via /project slash command.
    await bodyInput.press('End');
    await bodyInput.type('/project');
    await expect(page.getByTestId('note-slash-option-embedProject')).toBeVisible();
    await page.getByTestId('note-slash-option-embedProject').click();

    await waitOpacitySettled(pickerDialog);
    await pickerDialog.getByTestId('note-embed-picker-search').fill('Wave 21A');
    await pickerDialog.getByTestId(`note-embed-picker-item-${projectId}`).click();
    await expect(pickerDialog).toBeHidden();
    await expect(bodyInput).toHaveValue(new RegExp(`\\{\\{project:${projectId}\\}\\}`));

    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    const noteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(noteId).toMatch(/^[0-9a-f-]{36}$/i);
    noteUrl = `/${slug}/notes?list=shared&note=${noteId}`;
  });

  await test.step('Step 3: Preview live cards, toggle task status from embedded card, and verify board persistence', async () => {
    await page.getByTestId('note-format-toggle').click();
    await expect(page.getByTestId('note-format-bar')).toBeVisible();
    await expect(page.getByTestId('note-insert-embed-btn')).toBeVisible();
    await page.getByTestId('note-mode-preview').click();

    const taskCard = page.getByTestId(`note-embed-task-${taskId}`);
    const projectCard = page.getByTestId(`note-embed-project-${projectId}`);
    await expect(taskCard).toBeVisible({ timeout: 10_000 });
    await expect(projectCard).toBeVisible({ timeout: 10_000 });
    await expect(taskCard.getByTestId('note-embed-task-title')).toContainText(taskTitle);
    await expect(taskCard.getByTestId('note-embed-task-project-chip')).toContainText(projectName);
    await expect(projectCard.getByTestId('note-embed-project-title')).toContainText(projectName);
    await expect(projectCard.getByTestId('note-embed-project-progress-text')).toContainText('0/2');

    // Expand project preview tasks mini-list and verify the open task appears.
    await projectCard.getByTestId(`note-embed-project-preview-toggle-${projectId}`).click();
    await expect(projectCard.getByTestId(`note-embed-project-preview-task-${taskId}`)).toContainText(taskTitle);

    // 1-click quick status toggle marks task done and updates both task & project embed cards.
    await taskCard.getByTestId(`note-embed-task-toggle-${taskId}`).click();
    await expect(taskCard.getByTestId(`note-embed-task-status-select-${taskId}`)).toHaveAttribute('data-status', 'done', {
      timeout: 10_000,
    });
    await expect(projectCard.getByTestId('note-embed-project-progress-text')).toContainText('1/2', {
      timeout: 10_000,
    });

    // Print dialog renders static non-interactive cards.
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-print-pdf').click();
    const printSheet = page.getByTestId('note-print-sheet');
    await expect(printSheet).toBeVisible({ timeout: 10_000 });
    await expect(printSheet.getByTestId(`note-embed-task-${taskId}`)).toBeVisible();
    await expect(printSheet.getByTestId(`note-embed-project-${projectId}`)).toBeVisible();
    await expect(printSheet.getByTestId(`note-embed-task-toggle-${taskId}`)).toHaveCount(0);
    await page.getByTestId('note-print-close').click();

    // Verify status change persisted on the project board.
    await page.goto(`/${slug}/projects/${projectId}`);
    await page.waitForLoadState('networkidle');
    const boardTask = page.locator(`[data-testid="project-task-card"][data-task-id="${taskId}"]`);
    await expect(boardTask).toHaveAttribute('data-task-status', 'done', { timeout: 10_000 });
  });

  await test.step('Step 4: Publish public share link and verify public-note redacts embeds with zero leaks', async () => {
    await page.goto(noteUrl);
    await page.waitForLoadState('networkidle');

    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-public-share-btn').click();
    const shareDialog = page.getByTestId('note-share-dialog');
    await waitOpacitySettled(shareDialog);
    await shareDialog.getByTestId('note-share-create-btn').click();

    const createdUrlInput = shareDialog.getByTestId('note-share-created-url');
    await expect(createdUrlInput).toBeVisible({ timeout: 10_000 });
    publicShareUrl = await createdUrlInput.inputValue();
    expect(publicShareUrl).toContain('/-/note/');

    const anonContext = await browser.newContext();
    try {
      const anonPage = await anonContext.newPage();
      await anonPage.goto(publicShareUrl);
      await anonPage.waitForLoadState('networkidle');

      const publicContent = anonPage.getByTestId('public-note-content');
      await expect(publicContent).toBeVisible({ timeout: 10_000 });
      await expect(publicContent.getByTestId('note-embed-public-redacted')).toHaveCount(2);

      const contentText = await publicContent.innerText();
      const contentHtml = await publicContent.innerHTML();
      expect(contentText).toContain('Mục nội bộ (ẩn trên liên kết công khai)');
      expect(contentText).not.toContain(taskTitle);
      expect(contentText).not.toContain(projectName);
      expect(contentHtml).not.toContain(taskId);
      expect(contentHtml).not.toContain(projectId);
      expect(contentHtml).not.toContain('/tasks/');
      expect(contentHtml).not.toContain('/projects/');
    } finally {
      await anonContext.close();
    }
  });

  await test.step('Step 5: Axe WCAG 2.2 AA and 0 overflow audits on 1440px and 375px in light & dark themes', async () => {
    const problems: string[] = [];

    const auditViewports = async (label: string, theme: 'light' | 'dark', isMobile: boolean) => {
      await applyThemeAndGoto(page, noteUrl, theme);
      await expect(page.getByTestId('note-doc-bar')).toBeVisible({ timeout: 10_000 });

      // Switch to preview to audit rendered embed cards.
      await page.getByTestId('note-format-toggle').click();
      await page.getByTestId('note-mode-preview').click();
      await expect(page.getByTestId(`note-embed-task-${taskId}`)).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId(`note-embed-project-${projectId}`)).toBeVisible({ timeout: 10_000 });

      if (isMobile) {
        for (const tid of [
          `note-embed-task-toggle-${taskId}`,
          `note-embed-task-status-select-${taskId}`,
          `note-embed-project-preview-toggle-${projectId}`,
        ]) {
          const box = await page.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${label} ${theme} ${tid}: touch target height ${box?.height ?? 0}px < 44px`);
          }
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${label} ${theme} notes-embeds`)));
      problems.push(...(await runAxeAudit(page, `${label} ${theme} notes-embeds`, true)));

      // Audit searchable embed picker dialog in Write mode.
      await page.getByTestId('note-mode-write').click();
      await page.getByTestId('note-insert-embed-btn').click();
      const pickerDialog = page.getByTestId('note-embed-picker-dialog');
      await waitOpacitySettled(pickerDialog);
      problems.push(
        ...(await checkHorizontalOverflow(page, `${label} ${theme} embed-picker-dialog`, 'note-embed-picker-dialog')),
      );
      problems.push(...(await runAxeAudit(page, `${label} ${theme} embed-picker-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(pickerDialog).toBeHidden();
    };

    await auditViewports('desktop-1440', 'light', false);
    await auditViewports('desktop-1440', 'dark', false);

    await page.setViewportSize({ width: 375, height: 812 });
    await auditViewports('mobile-375', 'light', true);
    await auditViewports('mobile-375', 'dark', true);

    // Also audit public redacted page on 375px dark & light.
    await applyThemeAndGoto(page, publicShareUrl, 'light');
    await expect(page.getByTestId('public-note-content')).toBeVisible({ timeout: 10_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375 light public-note-redacted')));
    problems.push(...(await runAxeAudit(page, 'mobile-375 light public-note-redacted', true)));

    await applyThemeAndGoto(page, publicShareUrl, 'dark');
    await expect(page.getByTestId('public-note-content')).toBeVisible({ timeout: 10_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375 dark public-note-redacted')));
    problems.push(...(await runAxeAudit(page, 'mobile-375 dark public-note-redacted', true)));

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
