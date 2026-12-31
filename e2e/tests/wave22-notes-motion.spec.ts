// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 22 Slice 4 (#9219, Refs #9213):
//   1) Caret-anchored / & [[ floating popovers on desktop (1440px) & mobile (375px), clamping, bottom-edge flip, & Escape
//   2) Smooth tree (Collapsible), right Inspector slide/width, & desktop sidebar collapse/expand transitions
//   3) Zero-skeleton note switching (no ListSkeleton flash while notes.get loads)
//   4) 0ms optimistic NoteTaskEmbedCard Popover status picker (instant UI update + rollback on server error)
//   5) Axe WCAG 2.2 AA & 0 horizontal overflow on 1440px & 375px in light & dark themes
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectCspViolations } from '../lib/csp.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Ho_Chi_Minh' });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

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

test('Wave 22 Slice 4 (#9219): caret popovers, smooth transitions, zero-skeleton switching, optimistic embed Popover & WCAG 2.2 AA', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const violations = await collectCspViolations(page);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let expectingMockHttpError = false;
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (expectingMockHttpError && text.includes('500')) return;
      consoleErrors.push(text);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const ownerEmail = newEmail('notes-w22-s4');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Wave 22 Motion Co');

  let noteAId = '';
  let noteBId = '';
  let taskId = '';
  const projectName = 'Dự án Motion Wave 22';
  const noteATitle = 'Ghi chú Alpha';
  const noteBTitle = 'Ghi chú Beta';
  const childTitle = 'Trang con Alpha';
  const taskTitle = 'Nghiệm thu giao diện Wave 22';

  await test.step('Step 1: Seed project task, two notes, nested sub-page, and live task embed', async () => {
    await page.goto(`/${slug}/projects`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await waitOpacitySettled(createDialog);
    await createDialog.getByLabel('Tên dự án').fill(projectName);
    await createDialog.getByLabel('Tên dự án').press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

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

    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');

    // Note Beta (switch target + wikilink target)
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).toMatch(/^[0-9a-f-]{36}$/i);
    noteBId = new URL(page.url()).searchParams.get('note') ?? '';
    await page.getByLabel('Tiêu đề', { exact: true }).fill(noteBTitle);
    await page.getByLabel('Nội dung', { exact: true }).fill('Nội dung chi tiết của Beta.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    // Note Alpha (main note with embed + subpage)
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(noteBId);
    noteAId = new URL(page.url()).searchParams.get('note') ?? '';
    await page.getByLabel('Tiêu đề', { exact: true }).fill(noteATitle);
    await page.getByLabel('Nội dung', { exact: true }).fill(`Theo dõi công việc:\n\n{{task:${taskId}}}\n`);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    // Create subpage under Note Alpha to verify smooth tree collapse/expand
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-add-subpage-btn').click();
    await expect.poll(() => new URL(page.url()).searchParams.get('note')).not.toBe(noteAId);
    await page.getByLabel('Tiêu đề', { exact: true }).fill(childTitle);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    // Return to Note Alpha
    await page.goto(`/${slug}/notes?list=mine&note=${noteAId}`);
    await page.waitForLoadState('networkidle');
  });

  await test.step('Step 2: Caret-anchored / and [[ popovers on 1440px and 375px', async () => {
    const body = page.getByLabel('Nội dung', { exact: true });
    await body.click();
    const prefix = `Theo dõi công việc:\n\n{{task:${taskId}}}\n`;
    await body.fill(prefix);
    await body.press('End');

    await body.pressSequentially('/');
    const slashContainer = page.getByTestId('note-slash-menu-container');
    await expect(slashContainer).toBeVisible();
    await expect(slashContainer).toHaveAttribute('data-caret-anchored', 'true');
    const desktopSlashBox = await slashContainer.boundingBox();
    expect(desktopSlashBox).not.toBeNull();
    expect(desktopSlashBox!.x).toBeGreaterThanOrEqual(0);
    expect(desktopSlashBox!.x + desktopSlashBox!.width).toBeLessThanOrEqual(1440);

    // Escape dismisses without deleting typed `/`
    await body.press('Escape');
    await expect(slashContainer).toBeHidden();

    // Type [[Beta and select Ghi chú Beta via keyboard Enter
    await body.fill(`${prefix}\nXem [[Beta`);
    await body.press('End');
    const wikiContainer = page.getByTestId('note-wikilink-menu');
    await expect(wikiContainer).toBeVisible();
    await expect(wikiContainer).toHaveAttribute('data-caret-anchored', 'true');
    await body.press('Enter');
    await expect(body).toHaveValue(`${prefix}\nXem [[${noteBTitle}]]`);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    // Test mobile 375px clamping and bottom-edge flip
    await page.setViewportSize({ width: 375, height: 812 });
    const manyLines = Array.from({ length: 24 }, (_, idx) => `Dòng ${idx + 1}`).join('\n');
    await body.fill(`${manyLines}\n/`);
    await body.evaluate((el) => {
      const ta = el as HTMLTextAreaElement;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.scrollTop = ta.scrollHeight;
      ta.scrollIntoView({ block: 'end' });
      ta.dispatchEvent(new Event('scroll'));
    });
    await expect(slashContainer).toBeVisible();
    const mobileBox = await slashContainer.boundingBox();
    expect(mobileBox).not.toBeNull();
    expect(mobileBox!.x).toBeGreaterThanOrEqual(0);
    expect(mobileBox!.x + mobileBox!.width).toBeLessThanOrEqual(375);
    await expect(slashContainer).toHaveAttribute('data-placement', 'top');
    await body.press('Escape');

    // Restore body back to embed + clean markdown and desktop viewport
    await body.fill(`${prefix}\nXem [[${noteBTitle}]]`);
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step('Step 3: Smooth Collapsible tree, Inspector & Desktop Sidebar transitions', async () => {
    const subpagesList = page.getByTestId(`note-subpages-list-${noteAId}`);
    const subpagesToggle = page.getByTestId(`note-subpages-toggle-${noteAId}`);
    await expect(subpagesList).toBeVisible();
    const treeTransition = await subpagesList.evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(treeTransition).toContain('height');

    await subpagesToggle.click();
    await expect(subpagesToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(subpagesList).toBeHidden();
    await subpagesToggle.click();
    await expect(subpagesToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(subpagesList).toBeVisible();

    // Right Inspector slide/width transition
    await page.getByTestId('note-doc-outline-btn').click();
    const inspector = page.getByTestId('notes-right-inspector');
    await waitOpacitySettled(inspector);
    const inspectorTransition = await inspector.evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(inspectorTransition).toContain('margin-right');
    await page.getByTestId('note-inspector-close-btn').click();
    await expect(inspector).toBeHidden();

    // Standalone Notes has no secondary desktop sidebar (#13691); verify collapse transition on Work (/tasks).
    const desktopSidebar = page.getByTestId('desktop-sidebar');
    await expect(desktopSidebar).toHaveCount(0);
    await page.goto(`/${slug}/tasks`);
    await page.waitForLoadState('networkidle');
    const sidebarToggle = page.getByTestId('sidebar-toggle-btn');
    const sidebarTransition = await desktopSidebar.evaluate((el) => getComputedStyle(el).transitionProperty);
    expect(sidebarTransition).toContain('width');
    await sidebarToggle.click();
    await expect(desktopSidebar).toHaveAttribute('data-collapsed', 'true');
    await sidebarToggle.click();
    await expect(desktopSidebar).toHaveAttribute('data-collapsed', 'false');
  });

  await test.step('Step 4: Zero-skeleton note switching via summary placeholderData', async () => {
    // Force Save-Data for this reload so idle warming (#14125) keeps Note Beta cold
    // until clicked, allowing this step to verify the summary placeholderData loading state.
    await page.addInitScript(() => {
      if (sessionStorage.getItem('__w22_force_save_data') === '1') {
        Object.defineProperty(navigator, 'connection', {
          value: { saveData: true },
          configurable: true,
        });
      }
    });
    await page.evaluate(() => sessionStorage.setItem('__w22_force_save_data', '1'));
    try {
      await page.goto(`/${slug}/notes?list=mine&note=${noteAId}`);
      await page.waitForLoadState('networkidle');

      const betaGateState = createGate();
      let interceptedBeta = false;
      await page.route('**/api/rpc/notes/get**', async (route) => {
        const postData = route.request().postData() ?? '';
        if (!interceptedBeta && postData.includes(noteBId)) {
          interceptedBeta = true;
          await betaGateState.promise;
        }
        await route.continue();
      });

      await page.getByTestId('note-row').filter({ hasText: noteBTitle }).click();
      await expect.poll(() => interceptedBeta).toBe(true);

      const editorPane = page.getByTestId('notes-editor-pane');
      await expect(editorPane.locator('[data-slot="skeleton"]')).toHaveCount(0);
      await expect(editorPane.getByRole('textbox', { name: 'Tiêu đề' })).toHaveValue(noteBTitle);
      await expect(page.getByTestId('note-body-loading')).toBeVisible();

      betaGateState.release();
      await expect(page.getByTestId('note-body-loading')).toBeHidden({ timeout: 10_000 });
      await expect(editorPane.getByRole('textbox', { name: 'Nội dung' })).toHaveValue('Nội dung chi tiết của Beta.');
    } finally {
      await page.unroute('**/api/rpc/notes/get**');
      await page.evaluate(() => sessionStorage.removeItem('__w22_force_save_data'));
    }
  });

  await test.step('Step 5: 0ms optimistic NoteTaskEmbedCard Popover status picker and rollback on failure', async () => {
    await page.goto(`/${slug}/notes?list=mine&note=${noteAId}`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('note-format-toggle').click();
    await page.getByTestId('note-mode-preview').click();

    const taskCard = page.getByTestId(`note-embed-task-${taskId}`);
    const statusTrigger = taskCard.getByTestId(`note-embed-task-status-select-${taskId}`);
    await expect(statusTrigger).toBeVisible({ timeout: 10_000 });
    await expect(statusTrigger).toHaveAttribute('data-status', 'todo');

    const statusGateState = createGate();
    let delayedOnce = false;
    let shouldFailNext = false;

    await page.route('**/api/rpc/tasks/setStatus**', async (route) => {
      if (!delayedOnce) {
        delayedOnce = true;
        await statusGateState.promise;
        await route.continue();
        return;
      }
      if (shouldFailNext) {
        shouldFailNext = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ message: 'Mock status update failure' }),
        });
        return;
      }
      await route.continue();
    });

    // Open @ludy/ui Popover status picker and click 'in_progress'
    await statusTrigger.click();
    const popover = page.getByTestId(`note-embed-task-status-popover-${taskId}`);
    await waitOpacitySettled(popover);
    await popover.getByTestId('note-embed-task-status-option-in_progress').click();

    // Status reflects 0ms optimistically BEFORE server response resolves
    await expect(statusTrigger).toHaveAttribute('data-status', 'in_progress');
    statusGateState.release();
    await expect.poll(() => delayedOnce).toBe(true);
    await expect(statusTrigger).toHaveAttribute('data-status', 'in_progress');

    // Trigger failure and verify clean rollback to 'in_progress'
    shouldFailNext = true;
    expectingMockHttpError = true;
    await statusTrigger.click();
    const rollbackPopover = page.getByTestId(`note-embed-task-status-popover-${taskId}`);
    await waitOpacitySettled(rollbackPopover);
    await rollbackPopover.getByTestId('note-embed-task-status-option-done').click();
    await expect(statusTrigger).toHaveAttribute('data-status', 'in_progress', { timeout: 10_000 });
    expectingMockHttpError = false;
    await page.unroute('**/api/rpc/tasks/setStatus**');
  });

  await test.step('Step 6: Axe WCAG 2.2 AA & 0 overflow on 1440px & 375px light & dark themes', async () => {
    const problems: string[] = [];
    const noteUrl = `/${slug}/notes?list=mine&note=${noteAId}`;

    const auditViewport = async (label: string, theme: 'light' | 'dark') => {
      await applyThemeAndGoto(page, noteUrl, theme);
      await expect(page.getByTestId('note-doc-bar')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('note-doc-outline-btn').click();
      await waitOpacitySettled(page.getByTestId('notes-right-inspector'));
      problems.push(...(await checkHorizontalOverflow(page, `${label} ${theme} notes-motion-inspector`)));
      problems.push(...(await runAxeAudit(page, `${label} ${theme} notes-motion-inspector`, true)));
      await page.getByTestId('note-inspector-close-btn').click();

      await page.getByTestId('note-format-toggle').click();
      await page.getByTestId('note-mode-preview').click();
      const statusTrigger = page.getByTestId(`note-embed-task-status-select-${taskId}`);
      await expect(statusTrigger).toBeVisible({ timeout: 10_000 });
      await statusTrigger.click();
      await waitOpacitySettled(page.getByTestId(`note-embed-task-status-popover-${taskId}`));
      problems.push(...(await checkHorizontalOverflow(page, `${label} ${theme} embed-popover`)));
      problems.push(...(await runAxeAudit(page, `${label} ${theme} embed-popover`, true)));
      await page.keyboard.press('Escape');
    };

    await auditViewport('desktop-1440', 'light');
    await auditViewport('desktop-1440', 'dark');

    await page.setViewportSize({ width: 375, height: 812 });
    await auditViewport('mobile-375', 'light');
    await auditViewport('mobile-375', 'dark');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
    expect(await violations(), 'Trusted Types / CSP violations').toEqual([]);
  });
});
