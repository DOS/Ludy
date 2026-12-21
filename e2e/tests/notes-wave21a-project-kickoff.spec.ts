// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 21A Slice 4 (#9091, Refs #9087):
//   1) Create a private planning note with ## milestones and - [ ] tasks in /$slug/notes
//   2) Open NoteProjectKickoffDialog from note-doc-more-btn (100% AI off!) and verify instant deterministic preview
//   3) Verify ADR-0037 private-note -> org-project warning alert when toggling visibility to org
//   4) Edit & confirm 1-click kickoff with "Embed project card" checked, verify {{project:<id>}} prepends & renders as live NoteProjectEmbedCard
//   5) Verify @Vy Inspector CTA trigger opens the dialog cleanly and dismisses with Escape
//   6) Navigate via embedded project card to /$slug/projects/$id and verify created milestones, tasks, and source note link
//   7) Audit Axe WCAG 2.2 AA + 0 horizontal overflow + >= 44px mobile touch targets on 1440px & 375px light & dark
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

test('Wave 21A Slice 4: 1-click project kickoff from notes (AI-off), ADR-0037 warning, live project embed, and WCAG 2.2 AA (#9091)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w21a-kickoff');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 21A Kickoff Co');

  const noteTitle = 'Kế hoạch ra mắt gói SME Q4';
  const editedProjectName = 'Dự án Ra mắt Gói SME Q4';
  const milestone1 = 'Giai đoạn 1: Chuẩn bị';
  const milestone2 = 'Giai đoạn 2: Ra mắt';
  const task1 = 'Chốt bảng giá dịch vụ';
  const task2 = 'Soạn hợp đồng mẫu';
  const task3 = 'Gửi thông báo khách hàng';
  let noteUrl = '';
  let projectId = '';

  await test.step('Step 1: Create a private planning note with ## milestones and - [ ] tasks', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();

    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeVisible();
    await titleInput.fill(noteTitle);
    await bodyInput.fill(
      [
        'Triển khai gói dịch vụ mới cho khách hàng doanh nghiệp nhỏ.',
        '',
        `## ${milestone1} 2026-11-15`,
        `- [ ] ${task1}`,
        `- [ ] ${task2}`,
        '',
        `## ${milestone2} 2026-12-01`,
        `- [ ] ${task3}`,
        '- [x] Họp khởi động nội bộ (đã hoàn thành)',
      ].join('\n'),
    );

    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    const noteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(noteId).toMatch(/^[0-9a-f-]{36}$/i);
    noteUrl = `/${slug}/notes?list=mine&note=${noteId}`;
  });

  await test.step('Step 2: Open kickoff dialog from ... menu (works with AI off), verify ADR-0037 warning, edit, and confirm with live embed', async () => {
    await page.getByTestId('note-doc-more-btn').click();
    await expect(page.getByTestId('note-kickoff-project-menu-item')).toBeVisible();
    await page.getByTestId('note-kickoff-project-menu-item').click();

    const dialog = page.getByTestId('note-project-kickoff-dialog');
    await waitOpacitySettled(dialog);

    // Instant deterministic preview works with AI off.
    await expect(dialog.getByTestId('note-kickoff-proposal-surface')).toHaveAttribute('data-source', 'deterministic');
    await expect(dialog.getByTestId('note-kickoff-name-input')).toHaveValue(noteTitle);
    await expect(dialog.getByTestId('note-kickoff-description-input')).toHaveValue(
      'Triển khai gói dịch vụ mới cho khách hàng doanh nghiệp nhỏ.',
    );
    await expect(dialog.getByTestId('note-kickoff-milestone-name-0')).toHaveValue(milestone1);
    await expect(dialog.getByTestId('note-kickoff-milestone-date-0')).toHaveValue('15/11/2026');
    await expect(dialog.getByTestId('note-kickoff-milestone-name-1')).toHaveValue(milestone2);
    await expect(dialog.getByTestId('note-kickoff-milestone-date-1')).toHaveValue('01/12/2026');
    await expect(dialog.getByTestId('note-kickoff-task-title-0')).toHaveValue(task1);
    await expect(dialog.getByTestId('note-kickoff-task-title-1')).toHaveValue(task2);
    await expect(dialog.getByTestId('note-kickoff-task-title-2')).toHaveValue(task3);
    await expect(dialog.locator('[data-testid^="note-kickoff-task-row-"]')).toHaveCount(3);

    // Private source note defaults to private visibility (no warning), switching to org shows ADR-0037 warning alert.
    const visibilitySelect = dialog.getByTestId('note-kickoff-visibility-select');
    await expect(visibilitySelect).toHaveValue('private');
    await expect(dialog.getByTestId('note-kickoff-privacy-warning')).toHaveCount(0);
    await visibilitySelect.selectOption('org');
    await expect(dialog.getByTestId('note-kickoff-privacy-warning')).toBeVisible();

    // Edit project name, task priority, and task due date before confirming.
    await dialog.getByTestId('note-kickoff-name-input').fill(editedProjectName);
    await dialog.getByTestId('note-kickoff-task-priority-0').selectOption('high');
    await dialog.getByTestId('note-kickoff-task-due-0').fill('18/11/2026');
    await expect(dialog.getByTestId('note-kickoff-link-note-checkbox')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('note-kickoff-embed-checkbox')).toHaveAttribute('aria-checked', 'true');

    await dialog.getByTestId('note-kickoff-confirm-btn').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // Toast includes direct action to open the created project.
    await expect(page.getByRole('button', { name: 'Mở dự án' })).toBeVisible({ timeout: 10_000 });

    // Note body was prepended with {{project:<id>}} cleanly.
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(bodyInput).toHaveValue(/^\{\{project:[0-9a-f-]{36}\}\}\n\n/i, { timeout: 10_000 });
    const bodyText = await bodyInput.inputValue();
    const match = /^\{\{project:([0-9a-f-]{36})\}\}/i.exec(bodyText);
    expect(match).not.toBeNull();
    projectId = match![1]!.toLowerCase();
  });

  await test.step('Step 3: Verify live NoteProjectEmbedCard in /notes preview & Inspector @Vy CTA trigger', async () => {
    await page.getByTestId('note-format-toggle').click();
    await page.getByTestId('note-mode-preview').click();

    const projectCard = page.getByTestId(`note-embed-project-${projectId}`);
    await expect(projectCard).toBeVisible({ timeout: 10_000 });
    await expect(projectCard.getByTestId('note-embed-project-title')).toContainText(editedProjectName);
    await expect(projectCard.getByTestId('note-embed-project-progress-text')).toContainText('0/3');

    // Inspector @Vy tab exposes compact Project Kickoff CTA button that opens the dialog and Escape closes it.
    await page.getByTestId('note-doc-vy-btn').click();
    const inspector = page.getByTestId('notes-right-inspector');
    await expect(inspector).toBeVisible();
    await expect(inspector.getByTestId('note-inspector-kickoff-project-btn')).toBeVisible();
    await inspector.getByTestId('note-inspector-kickoff-project-btn').click();

    const dialog = page.getByTestId('note-project-kickoff-dialog');
    await waitOpacitySettled(dialog);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await page.getByTestId('note-inspector-close-btn').click();
  });

  await test.step('Step 4: Navigate to /projects/:id via embedded card and verify milestones, tasks, and source note link', async () => {
    await page.getByTestId(`note-embed-project-${projectId}`).getByTestId('note-embed-project-title').click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/${projectId}`), { timeout: 15_000 });
    await page.waitForLoadState('networkidle');

    // Verify 3 created tasks on the board.
    await expect(page.locator('[data-testid="project-task-card"]')).toHaveCount(3, { timeout: 10_000 });
    const boardText = await page.locator('main').innerText();
    expect(boardText).toContain(task1);
    expect(boardText).toContain(task2);
    expect(boardText).toContain(task3);

    // Verify 2 created milestones inside the project milestones dialog (opened via more-tabs menu in default tabbed nav).
    await page.getByTestId('project-tabs-more-trigger').click();
    await expect(page.getByTestId('project-milestones-button')).toBeVisible();
    await page.getByTestId('project-milestones-button').click();
    const msDialog = page.getByTestId('project-milestones-dialog');
    await waitOpacitySettled(msDialog);
    await expect(msDialog).toContainText(milestone1);
    await expect(msDialog).toContainText(milestone2);
    await page.keyboard.press('Escape');
    await expect(msDialog).toBeHidden();

    // Verify source note backlink on the project's Notes tab.
    await page.getByTestId('view-toggle-notes').click();
    await expect(page.locator('main')).toContainText(noteTitle, { timeout: 10_000 });
  });

  await test.step('Step 5: Axe WCAG 2.2 AA, 0 horizontal overflow & >= 44px touch targets on 1440px and 375px light & dark', async () => {
    const problems: string[] = [];

    const auditViewport = async (label: string, theme: 'light' | 'dark', isMobile: boolean) => {
      await applyThemeAndGoto(page, noteUrl, theme);
      await expect(page.getByTestId('note-doc-bar')).toBeVisible({ timeout: 10_000 });

      // Preview mode with live embedded project card.
      await page.getByTestId('note-format-toggle').click();
      await page.getByTestId('note-mode-preview').click();
      await expect(page.getByTestId(`note-embed-project-${projectId}`)).toBeVisible({ timeout: 10_000 });
      problems.push(...(await checkHorizontalOverflow(page, `${label} ${theme} notes-preview`)));
      problems.push(...(await runAxeAudit(page, `${label} ${theme} notes-preview`, true)));

      // Open NoteProjectKickoffDialog via ... menu, trigger ADR-0037 warning, audit dialog + touch targets.
      await page.getByTestId('note-doc-more-btn').click();
      await page.getByTestId('note-kickoff-project-menu-item').click();
      const dialog = page.getByTestId('note-project-kickoff-dialog');
      await waitOpacitySettled(dialog);
      await dialog.getByTestId('note-kickoff-visibility-select').selectOption('org');
      await expect(dialog.getByTestId('note-kickoff-privacy-warning')).toBeVisible();

      if (isMobile) {
        for (const tid of [
          'note-kickoff-refine-btn',
          'note-kickoff-name-input',
          'note-kickoff-visibility-select',
          'note-kickoff-add-milestone-btn',
          'note-kickoff-add-task-btn',
          'note-kickoff-task-due-0',
          'note-kickoff-confirm-btn',
          'note-kickoff-cancel-btn',
        ]) {
          const box = await dialog.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${label} ${theme} ${tid}: touch target height ${box?.height ?? 0}px < 44px`);
          }
        }
      }

      problems.push(
        ...(await checkHorizontalOverflow(page, `${label} ${theme} kickoff-dialog`, 'note-project-kickoff-dialog')),
      );
      problems.push(...(await runAxeAudit(page, `${label} ${theme} kickoff-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    };

    await auditViewport('desktop-1440', 'light', false);
    await auditViewport('desktop-1440', 'dark', false);

    await page.setViewportSize({ width: 375, height: 812 });
    await auditViewport('mobile-375', 'light', true);
    await auditViewport('mobile-375', 'dark', true);

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
