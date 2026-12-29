// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 20 Slice 3 (#9020, Refs #9017):
//   1) Inspector closed by default, zero SOP chrome and zero breadcrumbs on personal root note
//   2) Borderless title + spacious canvas; / slash & [[ wikilink work with Aa format bar collapsed; Aa toggles modes/toolbar
//   3) Top doc bar + Share popover + ... overflow menu + tabbed slide-over Inspector (Outline | Comments (N) | Details | @Vy)
//   4) Slim active SOP strip + Manage popover; Tree-First rail above Notebooks with Scope & Filter dropdowns and <=1 status pill
//   5) Axe WCAG 2.2 AA (0 violations), 0 horizontal overflow, and >=44px mobile touch targets at 1440px and 375px in light & dark
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 }, timezoneId: 'Asia/Ho_Chi_Minh' });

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
  await page.evaluate(() =>
    Promise.all(
      document.getAnimations().map((a) => {
        const timing = a.effect?.getComputedTiming();
        if (timing?.iterations !== Infinity) return a.finished.catch(() => {});
      })
    )
  );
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

test('Wave 20 Slice 3: /notes decluttered docs canvas, tabbed inspector, slim SOP strip, and WCAG audits (#9020)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w20-ux');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 20 Declutter Co');

  const personalTitle = 'Nhật ký ý tưởng cá nhân';
  const sopTitle = 'SOP Bàn giao ca bán hàng';
  let personalNoteId = '';
  let sopNoteId = '';
  let sopUrl = `/${slug}/notes`;

  await test.step('Step 1: Personal root note starts calm (Inspector closed, zero SOP/breadcrumb chrome, Aa collapsed, slash & [[ active)', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    // Workspace header stays calm with Documents/Governance, Ask @Vy, New ▾, and ···
    await expect(page.getByTestId('notes-ask-vy-btn')).toBeVisible();
    await expect(page.getByTestId('notes-new-menu-btn')).toBeVisible();
    await expect(page.getByTestId('notes-workspace-more-btn')).toBeVisible();

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get('note') ?? '')
      .toMatch(/^[0-9a-f-]{36}$/i);
    personalNoteId = new URL(page.url()).searchParams.get('note') ?? '';

    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeVisible();
    await expect(titleInput).toBeEnabled();
    await titleInput.fill(personalTitle);

    // Inspector closed by default, zero SOP chrome, zero breadcrumbs on root note, Aa format bar collapsed.
    await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
    await expect(page.getByTestId('note-sop-control-bar')).toBeHidden();
    await expect(page.getByTestId('note-breadcrumbs')).toBeHidden();
    await expect(page.getByTestId('note-format-bar')).toBeHidden();
    await expect(page.getByTestId('note-doc-comments-btn')).toBeHidden();

    // Slash commands work without opening Aa.
    await bodyInput.click();
    await bodyInput.type('/h1');
    await expect(page.getByTestId('note-slash-option-h1')).toBeVisible();
    await bodyInput.press('Enter');
    await bodyInput.type('Mục tiêu cá nhân');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

    // Aa toggles Write | Split | Preview & formatting bar cleanly.
    await page.getByTestId('note-format-toggle').click();
    await expect(page.getByTestId('note-format-bar')).toBeVisible();
    await page.getByTestId('note-mode-split').click();
    await expect(page.getByTestId('note-split-preview')).toBeVisible();
    await page.getByTestId('note-mode-write').click();
    await page.getByTestId('note-format-toggle').click();
    await expect(page.getByTestId('note-format-bar')).toBeHidden();
  });

  await test.step('Step 2: Create shared Active SOP with headings & subpage, verify slim SOP strip & Tabbed Inspector', async () => {
    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect
      .poll(() => {
        const id = new URL(page.url()).searchParams.get('note') ?? '';
        return /^[0-9a-f-]{36}$/i.test(id) && id !== personalNoteId ? id : '';
      })
      .not.toBe('');
    sopNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(sopNoteId).not.toBe(personalNoteId);

    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await expect(titleInput).toBeEnabled();
    await titleInput.fill(sopTitle);
    await bodyInput.fill('# Mở đầu\nKiểm đếm két tiền đầu ca.\n\n## Kiểm tra [[Nhật ký ý tưởng cá nhân]]');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    expect(new URL(page.url()).searchParams.get('note')).toBe(sopNoteId);

    // Share with org via Share popover
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByTestId('note-doc-comments-btn')).toBeVisible({ timeout: 10_000 });

    // Promote to Active SOP via ... menu + Manage popover
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    const sopBar = page.getByTestId('note-sop-control-bar');
    await expect(sopBar).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('note-sop-cycle-90')).toBeHidden();

    await page.getByTestId('note-sop-manage-trigger').click();
    await expect(page.getByTestId('note-sop-manage-popover')).toBeVisible();
    await page.getByTestId('note-sop-status-select').selectOption('active');
    await expect(sopBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'active', {
      timeout: 10_000,
    });
    await page.getByTestId('note-sop-cycle-90').click();
    await expect(page.getByTestId('note-sop-verify-btn')).toBeEnabled({ timeout: 10_000 });
    await page.getByTestId('note-sop-verify-btn').click();
    await expect(page.getByTestId('note-sop-verified-meta')).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');

    // Slim strip shows inline read-receipt acknowledge trigger while Inspector stays closed by default.
    await expect(page.getByTestId('note-sop-read-receipt')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('notes-right-inspector')).toBeHidden();

    // Open each Inspector tab directly via top doc bar triggers.
    await page.getByTestId('note-doc-outline-btn').click();
    await expect(page.getByTestId('notes-right-inspector')).toBeVisible();
    await expect(page.getByTestId('note-toc')).toContainText('Mở đầu');

    await page.getByTestId('note-doc-comments-btn').click();
    await expect(page.getByTestId('note-comments-panel')).toBeVisible();
    await page.getByTestId('note-comment-composer-input').fill('Đã kiểm tra bước đầu.');
    await page.getByTestId('note-comment-submit').click();
    await expect(page.getByTestId('note-doc-comments-btn')).toContainText('(1)', { timeout: 10_000 });

    await page.getByTestId('note-doc-details-btn').click();
    await expect(page.getByTestId('note-notebook-select')).toBeVisible();
    await expect(page.getByTestId('note-backlinks')).toBeVisible();

    await page.getByTestId('note-doc-vy-btn').click();
    await expect(page.getByTestId('note-vy-panel')).toBeVisible();
    await expect(page.getByTestId('note-standardize-sop-btn')).toBeVisible();

    // Close Inspector so fresh-visit default stays closed cleanly.
    await page.getByTestId('note-inspector-close-btn').click();
    await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
    sopUrl = `/${slug}/notes?list=shared&note=${sopNoteId}`;
  });

  await test.step('Step 3: Left rail places Tree before Notebooks, Scope & Filter compact, and <=1 status pill per tree row', async () => {
    await page.goto(`/${slug}/notes?list=shared`);
    await expect(page.getByTestId('note-subpage-tree')).toBeVisible();
    await expect(page.getByTestId('notebooks-sidebar')).toBeVisible();

    const treeBeforeNotebooks = await page.evaluate(() => {
      const tree = document.querySelector('[data-testid="note-subpage-tree"]');
      const notebooks = document.querySelector('[data-testid="notebooks-sidebar"]');
      if (!tree || !notebooks) return false;
      return Boolean(tree.compareDocumentPosition(notebooks) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(treeBeforeNotebooks).toBe(true);

    // Filter popover narrows shared notes to SOPs cleanly.
    await page.getByTestId('notes-filter-trigger').click();
    await page.getByTestId('notes-filter-sop').click();
    await expect(page).toHaveURL(/sop=sop/);
    await expect(page.getByTestId('note-row')).toHaveCount(1);
    await expect(page.getByTestId('note-row').first()).toContainText(sopTitle);
    await page.keyboard.press('Escape');

    // Each note row shows at most 1 status pill (excluding descendant subpage count badge).
    const maxBadges = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-testid="note-row"]')];
      return Math.max(
        0,
        ...rows.map(
          (row) =>
            [...row.querySelectorAll('[data-slot="badge"]')].filter(
              (el) => !el.getAttribute('data-testid')?.startsWith('note-subpages-count-'),
            ).length,
        ),
      );
    });
    expect(maxBadges).toBeLessThanOrEqual(1);
  });

  await test.step('Step 4: Axe WCAG 2.2 AA, 0 overflow, & >=44px mobile touch targets across 1440px and 375px light & dark', async () => {
    const problems: string[] = [];

    const auditCanvasAndInspector = async (viewportLabel: string, theme: 'light' | 'dark', isMobile: boolean) => {
      // Ensure Inspector defaults closed on load
      await page.evaluate(() => localStorage.removeItem('ludy:notes:inspector-open'));
      await applyThemeAndGoto(page, sopUrl, theme);
      await expect(page.getByTestId('note-doc-bar')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('notes-right-inspector')).toBeHidden();

      if (isMobile) {
        for (const tid of [
          'note-format-toggle',
          'note-share-popover-trigger',
          'note-doc-comments-btn',
          'note-doc-outline-btn',
          'note-doc-more-btn',
          'note-sop-manage-trigger',
        ]) {
          const box = await page.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${viewportLabel} ${theme}: ${tid} height < 44px (${box?.height ?? 0}px)`);
          }
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} canvas-closed`)));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} canvas-closed`, true)));

      // Open slide-over Inspector to Comments tab and re-audit
      await page.getByTestId('note-doc-comments-btn').click();
      await expect(page.getByTestId('notes-right-inspector')).toBeVisible();
      await expect(page.getByTestId('note-comments-panel')).toBeVisible();

      if (isMobile) {
        const closeBox = await page.getByTestId('note-inspector-close-btn').boundingBox();
        if (!closeBox || closeBox.height < 44 || closeBox.width < 44) {
          problems.push(
            `${viewportLabel} ${theme}: note-inspector-close-btn < 44px (${closeBox?.width ?? 0}x${closeBox?.height ?? 0})`,
          );
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} inspector-open`, 'notes-right-inspector')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} inspector-open`, true)));
      await page.getByTestId('note-inspector-close-btn').click();
      await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
    };

    await auditCanvasAndInspector('desktop-1440', 'light', false);
    await auditCanvasAndInspector('desktop-1440', 'dark', false);

    await page.setViewportSize({ width: 375, height: 812 });
    await auditCanvasAndInspector('mobile-375', 'light', true);
    await auditCanvasAndInspector('mobile-375', 'dark', true);

    expect(problems, `WCAG/overflow/touch-target issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});

test('Delayed or failed New note creation locks the open editor, flushes prior edits, and never overwrites the old note (#13650)', async ({
  page,
}) => {
  test.setTimeout(120_000);

  const email = newEmail('notes-create-lock');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Notes Create Lock Co');

  await page.goto(`/${slug}/notes`);
  await page.waitForLoadState('networkidle');

  // Create Note A and save its initial content.
  await page.getByTestId('notes-new-menu-btn').click();
  await page.getByTestId('notes-new-blank-btn').click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get('note') ?? '')
    .toMatch(/^[0-9a-f-]{36}$/i);
  const oldNoteId = new URL(page.url()).searchParams.get('note') ?? '';

  const titleInput = page.getByLabel('Tiêu đề', { exact: true });
  const bodyInput = page.getByLabel('Nội dung', { exact: true });
  await expect(titleInput).toBeEnabled();
  await titleInput.fill('Ghi chú cũ ban đầu');
  await bodyInput.fill('Nội dung cũ cần giữ nguyên.');
  await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });

  const updates: Array<{ noteId?: string | undefined; title?: string | undefined; body?: string | undefined }> = [];
  await page.route('**/api/rpc/notes/update**', async (route) => {
    try {
      const raw = route.request().postDataJSON() as
        | { json?: { noteId?: string; title?: string; body?: string }; noteId?: string; title?: string; body?: string }
        | null;
      const payload = raw?.json ?? raw ?? {};
      updates.push({ noteId: payload.noteId, title: payload.title, body: payload.body });
    } catch {
      updates.push({});
    }
    await route.continue();
  });

  let createMode: 'fail' | 'delay' = 'fail';
  let releaseFailure!: () => void;
  const failureGate = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  await page.route('**/api/rpc/notes/create**', async (route) => {
    if (createMode === 'fail') {
      await failureGate;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ json: { message: 'Temporary create failure' } }),
      });
      return;
    }
    await new Promise((r) => setTimeout(r, 2_000));
    await route.continue();
  });

  // 1) Pre-click edit flushes to oldNoteId, typing after click is blocked, and a failed create leaves oldNoteId open and editable.
  const preClickTitle = 'Ghi chú cũ đã sửa trước khi tạo';
  await titleInput.fill(preClickTitle);
  await page.getByTestId('notes-new-menu-btn').click();
  await page.getByTestId('notes-new-blank-btn').click();

  await expect(titleInput).toBeDisabled();
  await expect(bodyInput).toBeDisabled();
  await page.keyboard.type('VAN BAN GO NHAM KHI LOI');
  releaseFailure();

  await expect(titleInput).toBeEnabled({ timeout: 10_000 });
  await expect(bodyInput).toBeEnabled();
  expect(new URL(page.url()).searchParams.get('note')).toBe(oldNoteId);
  await expect(titleInput).toHaveValue(preClickTitle);
  await expect(bodyInput).toHaveValue('Nội dung cũ cần giữ nguyên.');
  await expect
    .poll(() => updates.some((u) => u.noteId === oldNoteId && u.title === preClickTitle))
    .toBe(true);
  expect(updates.some((u) => (u.title ?? '').includes('GO NHAM') || (u.body ?? '').includes('GO NHAM'))).toBe(false);

  // 2) With notes.create delayed 2s, typing after New > Blank note never sends a notes/update for oldNoteId.
  await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
  updates.length = 0;
  createMode = 'delay';

  await page.getByTestId('notes-new-menu-btn').click();
  await page.getByTestId('notes-new-blank-btn').click();

  await expect(titleInput).toBeDisabled();
  await expect(bodyInput).toBeDisabled();
  await page.keyboard.type('VAN BAN GO NHAM KHI CHAM');

  await expect
    .poll(
      () => {
        const id = new URL(page.url()).searchParams.get('note') ?? '';
        return /^[0-9a-f-]{36}$/i.test(id) && id !== oldNoteId ? id : '';
      },
      { timeout: 15_000 },
    )
    .not.toBe('');
  const newNoteId = new URL(page.url()).searchParams.get('note') ?? '';
  expect(newNoteId).not.toBe(oldNoteId);

  await expect(titleInput).toBeEnabled({ timeout: 10_000 });
  expect(updates.filter((u) => u.noteId === oldNoteId)).toEqual([]);

  // Reload oldNoteId and confirm its saved title and body were not overwritten.
  await page.goto(`/${slug}/notes?list=mine&note=${oldNoteId}`);
  await expect(page.getByLabel('Tiêu đề', { exact: true })).toHaveValue(preClickTitle, { timeout: 10_000 });
  await expect(page.getByLabel('Nội dung', { exact: true })).toHaveValue('Nội dung cũ cần giữ nguyên.');
});
