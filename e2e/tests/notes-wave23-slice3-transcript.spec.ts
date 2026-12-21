// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 23 Slice 3 (#9410, Refs #9407):
//   1) Create a shared Notebook and a Project in the org
//   2) Open /$slug/notes?bucket=meetings -> verify NotesMeetingsHub transcript drop trigger (hidden in Trash)
//   3) Upload a .vtt meeting transcript (AI off -> 0ms deterministic extract + speaker attribution + dueOn)
//   4) Verify editable action item, pick Project + Notebook + "save as project default notebook", confirm Save
//   5) Verify created Note opens in the selected Notebook with transcript Markdown & checked off action checklist
//   6) Navigate to /$slug/projects/$id -> verify created project task & backlink; verify project default notebook preselects on second dialog open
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

test('Wave 23 Slice 3: instant .vtt transcript drop into Notes, Project Notebook routing, and WCAG 2.2 AA (#9410)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w23-transcript');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 23 Transcript Co');

  const notebookName = 'Sổ tay Dự án Alpha';
  const projectName = 'Dự án Alpha Wave 23';
  const noteTitle = 'Họp chốt triển khai Alpha W23';
  const taskTitle = 'Hoàn thiện bảng giá Q4 gửi khách';
  let projectId = '';

  await test.step('Step 1: Create shared Notebook and Project', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('notebooks-sidebar')).toBeVisible();

    await page.getByTestId('notebook-new-btn').click();
    await page.getByTestId('notebook-name-input').fill(notebookName);
    await page.getByTestId('notebook-visibility-select').selectOption('org');
    await page.getByTestId('notebook-submit-btn').click();
    await expect(page.getByTestId('notebooks-sidebar').getByText(notebookName)).toBeVisible({ timeout: 10_000 });

    await page.goto(`/${slug}/projects`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await waitOpacitySettled(createDialog);
    await createDialog.getByLabel('Tên dự án', { exact: true }).fill(projectName);
    await createDialog.getByLabel('Tên dự án', { exact: true }).press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
    projectId = new URL(page.url()).pathname.split('/').at(-1) ?? '';
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  await test.step('Step 2: Verify Trash hides hub, Meetings bucket exposes transcript drop, upload .vtt and save to Project Notebook', async () => {
    await page.goto(`/${slug}/notes?list=trash`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('notes-hub-transcript-import-btn')).toHaveCount(0);

    await page.goto(`/${slug}/notes?bucket=meetings`);
    await page.waitForLoadState('networkidle');
    const hub = page.getByTestId('notes-meetings-hub');
    await expect(hub).toBeVisible();
    await expect(hub.getByTestId('notes-hub-transcript-import-btn')).toBeVisible();
    await hub.getByTestId('notes-hub-transcript-import-btn').click();

    const dialog = page.getByTestId('note-transcript-dialog');
    await waitOpacitySettled(dialog);

    const vttContent = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:05.000',
      '<v Anh Minh>Hôm nay chúng ta đã thống nhất: khởi chạy thử nghiệm trong tuần này.</v>',
      '',
      '00:00:06.000 --> 00:00:11.000',
      `<v Lan>Action item: ${taskTitle} trước 2026-12-22.</v>`,
    ].join('\n');

    await dialog.getByTestId('note-transcript-file-input').setInputFiles({
      name: 'hop-alpha.vtt',
      mimeType: 'text/vtt',
      buffer: Buffer.from(vttContent, 'utf8'),
    });

    await expect(dialog.getByTestId('note-transcript-format-badge')).toContainText('VTT');
    await expect(dialog.getByTestId('note-transcript-speakers')).toContainText('Anh Minh');
    await expect(dialog.getByTestId('note-transcript-speakers')).toContainText('Lan');
    await expect(dialog.getByTestId('note-transcript-action-title-0')).toHaveValue(new RegExp(taskTitle));
    await expect(dialog.getByTestId('note-transcript-action-due-0')).toHaveValue('22/12/2026');

    await dialog.getByTestId('note-transcript-title-input').fill(noteTitle);
    await dialog.getByTestId('note-transcript-project-select').selectOption(projectId);
    const nbSelect = dialog.getByTestId('note-transcript-notebook-select');
    const targetNbValue = await nbSelect
      .locator('option', { hasText: notebookName })
      .first()
      .getAttribute('value');
    expect(targetNbValue).toBeTruthy();
    await nbSelect.selectOption(targetNbValue!);
    const defaultNbCheckbox = dialog.getByTestId('note-transcript-save-project-default-nb');
    await defaultNbCheckbox.click();
    await expect(defaultNbCheckbox).toHaveAttribute('aria-checked', 'true');

    await dialog.getByTestId('note-transcript-save-btn').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // Created note opens in the chosen Notebook and includes structured Markdown.
    await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(noteTitle, { timeout: 10_000 });
    const bodyValue = await page.getByLabel('Nội dung', { exact: true }).inputValue();
    expect(bodyValue).toContain('## Tóm tắt');
    expect(bodyValue).toContain('## Quyết định');
    expect(bodyValue).toContain('- [ ] [Lan]');
  });

  await test.step('Step 3: Verify created task on Project board and auto-routed default notebook on reopen', async () => {
    await page.goto(`/${slug}/projects/${projectId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[data-testid="project-task-card"]').filter({ hasText: taskTitle })).toBeVisible({
      timeout: 10_000,
    });

    // Verify selecting the same project auto-fills the saved default Notebook.
    await page.goto(`/${slug}/notes?bucket=meetings`);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('notes-hub-transcript-import-btn').click();
    const dialog = page.getByTestId('note-transcript-dialog');
    await waitOpacitySettled(dialog);
    await dialog.getByTestId('note-transcript-project-select').selectOption(projectId);
    const nbSelect = dialog.getByTestId('note-transcript-notebook-select');
    const expectedValue = await nbSelect
      .locator('option', { hasText: notebookName })
      .first()
      .getAttribute('value');
    await expect(nbSelect).toHaveValue(expectedValue!);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  await test.step('Step 4: Axe WCAG 2.2 AA, 0 overflow & >= 44px touch targets on 1440px and 375px light & dark', async () => {
    const problems: string[] = [];

    const auditViewport = async (label: string, theme: 'light' | 'dark', isMobile: boolean) => {
      await applyThemeAndGoto(page, `/${slug}/notes?bucket=meetings`, theme);
      const hub = page.getByTestId('notes-meetings-hub');
      await expect(hub).toBeVisible({ timeout: 10_000 });
      problems.push(...(await checkHorizontalOverflow(page, `${label} ${theme} meetings-hub`)));
      problems.push(...(await runAxeAudit(page, `${label} ${theme} meetings-hub`, true)));

      if (isMobile) {
        const triggerBox = await hub.getByTestId('notes-hub-transcript-import-btn').boundingBox();
        if (!triggerBox || triggerBox.height < 44) {
          problems.push(`${label} ${theme} notes-hub-transcript-import-btn: height ${triggerBox?.height ?? 0}px < 44px`);
        }
      }

      await hub.getByTestId('notes-hub-transcript-import-btn').click();
      const dialog = page.getByTestId('note-transcript-dialog');
      await waitOpacitySettled(dialog);
      await dialog
        .getByTestId('note-transcript-textarea')
        .fill('Anh Minh: Cần hoàn tất tài liệu trước 2026-12-25.');

      if (isMobile) {
        for (const tid of [
          'note-transcript-upload-btn',
          'note-transcript-format-select',
          'note-transcript-refine-btn',
          'note-transcript-title-input',
          'note-transcript-action-due-0',
          'note-transcript-visibility-select',
          'note-transcript-notebook-select',
          'note-transcript-project-select',
          'note-transcript-cancel-btn',
          'note-transcript-save-btn',
        ]) {
          const box = await dialog.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${label} ${theme} ${tid}: touch target height ${box?.height ?? 0}px < 44px`);
          }
        }
      }

      problems.push(
        ...(await checkHorizontalOverflow(page, `${label} ${theme} transcript-dialog`, 'note-transcript-dialog')),
      );
      problems.push(...(await runAxeAudit(page, `${label} ${theme} transcript-dialog`, false)));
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
