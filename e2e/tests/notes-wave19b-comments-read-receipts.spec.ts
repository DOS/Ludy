// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 19B Slice 4 (#8781, Refs #8774):
//   1) Shared Active SOP hides comments while private, reveals Comments Panel & Read-Receipt bar once shared & active
//   2) Section-anchored comment with @mention, 1-level reply, resolve/reopen filter cycle, & 1-click Create personal to-do
//   3) 1-click SOP acknowledgement, manager completion tracker dialog (1/1), revision bump -> outdated warning -> re-ack
//   4) SOP Governance Table (?view=governance) live read-receipt progress, open comment badge, & Needs my ack filter pill
//   5) Axe WCAG 2.2 AA (0 serious/critical violations), light & dark themes, 375px mobile overflow & >=44px touch targets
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

test('Wave 19B Slice 4: Document comments, @mentions, SOP read-receipts & governance columns (#8781)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('notes-w19b-s4');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 19B Comments Co');

  const sopTitle = 'Quy trình duyệt chi nội bộ';
  let sopNoteId = '';

  await test.step('Step 1: Create a shared Active SOP with Auto-ToC headings', async () => {
    await page.goto(`/${slug}/notes`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Ghi chú', level: 1 })).toBeVisible();

    const titleInput = page.getByLabel('Tiêu đề', { exact: true });
    const bodyInput = page.getByLabel('Nội dung', { exact: true });

    await page.getByTestId('notes-new-menu-btn').click();
    await page.getByTestId('notes-new-blank-btn').click();
    await expect(titleInput).toBeVisible();
    await titleInput.fill(sopTitle);
    await bodyInput.fill('## Bước 1: Kiểm tra chứng từ\nKiểm tra hóa đơn VAT trước khi trình duyệt.\n\n## Bước 2: Phê duyệt\nQuản lý xác nhận trong 24 giờ.');
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    sopNoteId = new URL(page.url()).searchParams.get('note') ?? '';
    expect(sopNoteId).toMatch(/^[0-9a-f-]{36}$/i);

    // Private notes keep Inspector closed by default and never show Comments trigger/panel or SOP Read-Receipt tracker.
    await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
    await expect(page.getByTestId('note-doc-comments-btn')).toBeHidden();
    await expect(page.getByTestId('note-sop-control-bar')).toBeHidden();
    await expect(page.getByTestId('note-sop-read-receipt')).toBeHidden();

    // Share note with organization via Share popover, then open Comments tab in Inspector.
    await page.getByTestId('note-share-popover-trigger').click();
    await page.getByTestId('note-share-org-btn').click();
    const shareDialog = page.getByRole('alertdialog');
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Chuyển thành dùng chung', exact: true }).click();
    await expect(page.getByTestId('note-doc-comments-btn')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-doc-comments-btn').click();
    await expect(page.getByTestId('note-comments-panel')).toBeVisible({ timeout: 10_000 });

    // Promote to Active SOP via ... menu + Manage popover.
    await page.getByTestId('note-doc-more-btn').click();
    await page.getByTestId('note-sop-promote-btn').click();
    const sopControlBar = page.getByTestId('note-sop-control-bar');
    await expect(sopControlBar).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-sop-manage-trigger').click();
    await page.getByTestId('note-sop-status-select').selectOption('active');
    await expect(sopControlBar.getByTestId('note-sop-status-badge')).toHaveAttribute('data-sop-state', 'active', {
      timeout: 10_000,
    });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('note-sop-read-receipt')).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 2: Post section-anchored comment with @mention, reply, resolve/reopen, & create to-do', async () => {
    const commentsPanel = page.getByTestId('note-comments-panel');
    await expect(commentsPanel.getByTestId('note-comments-open-badge')).toContainText('0 mở');

    // Anchor comment to Auto-ToC section heading
    await commentsPanel.getByTestId('note-comment-section-select').selectOption('Bước 1: Kiểm tra chứng từ');

    // Pick org member from @mention picker (first non-empty option)
    const mentionSelect = commentsPanel.getByTestId('note-comment-mention-select');
    await expect(mentionSelect).toBeVisible();
    const firstMemberValue = await mentionSelect.locator('option').nth(1).getAttribute('value');
    expect(firstMemberValue).toBeTruthy();
    if (firstMemberValue) {
      await mentionSelect.selectOption(firstMemberValue);
    }
    await expect(commentsPanel.getByTestId('note-comment-selected-mentions')).toBeVisible();

    await commentsPanel.getByTestId('note-comment-composer-input').fill('Cần bổ sung hạn mức duyệt chi dưới 5 triệu.');
    await commentsPanel.getByTestId('note-comment-submit').click();

    await expect(commentsPanel.getByTestId('note-comments-open-badge')).toContainText('1 mở', { timeout: 10_000 });
    const thread = commentsPanel.locator('[data-testid^="note-comment-thread-"]').first();
    await expect(thread).toBeVisible();
    await expect(thread).toContainText('Bước 1: Kiểm tra chứng từ');
    await expect(thread).toContainText('Cần bổ sung hạn mức duyệt chi dưới 5 triệu.');
    await expect(thread.getByTestId('note-comment-mention-chip').first()).toBeVisible();

    // 1-level reply
    await thread.locator('[data-testid^="note-comment-reply-btn-"]').click();
    await thread.locator('[data-testid^="note-comment-reply-input-"]').fill('Đã ghi nhận, sẽ bổ sung vào bản tiếp theo.');
    await thread.locator('[data-testid^="note-comment-reply-submit-"]').click();
    await expect(thread.locator('li[data-testid^="note-comment-reply-"]').first()).toContainText(
      'Đã ghi nhận, sẽ bổ sung vào bản tiếp theo.',
      { timeout: 10_000 },
    );

    // 1-click Create personal to-do from comment
    const todoBtn = thread.locator('[data-testid^="note-comment-todo-btn-"]').first();
    await todoBtn.click();
    await expect(todoBtn).toContainText('Đã tạo việc', { timeout: 10_000 });

    // Resolve -> verify resolved tab -> Reopen so open comment count is 1 for Governance Table check
    await thread.locator('[data-testid^="note-comment-resolve-btn-"]').click();
    await expect(commentsPanel.getByTestId('note-comments-open-badge')).toContainText('0 mở', { timeout: 10_000 });

    await commentsPanel.getByTestId('note-comments-filter-resolved').click();
    const resolvedThread = commentsPanel.locator('[data-testid^="note-comment-thread-"]').first();
    await expect(resolvedThread).toHaveAttribute('data-resolved', 'true');
    await resolvedThread.locator('[data-testid^="note-comment-resolve-btn-"]').click();
    await expect(commentsPanel.getByTestId('note-comments-open-badge')).toContainText('1 mở', { timeout: 10_000 });
    await commentsPanel.getByTestId('note-comments-filter-open').click();
    await expect(commentsPanel.locator('[data-testid^="note-comment-thread-"]').first()).toBeVisible();
  });

  await test.step('Step 3: 1-click SOP ack, manager tracker (1/1), revision bump -> outdated warning -> Governance check -> re-ack', async () => {
    const ackBar = page.getByTestId('note-sop-read-receipt');
    await expect(ackBar.getByTestId('note-sop-ack-btn')).toBeVisible({ timeout: 10_000 });
    await ackBar.getByTestId('note-sop-ack-btn').click();

    await expect(ackBar.getByTestId('note-sop-ack-current-badge')).toBeVisible({ timeout: 10_000 });
    await expect(ackBar.getByTestId('note-sop-ack-tracker-trigger')).toContainText('1/1 thành viên đã đọc');

    // Open manager completion tracker dialog
    await ackBar.getByTestId('note-sop-ack-tracker-trigger').click();
    const trackerDialog = page.getByTestId('note-sop-ack-tracker-dialog');
    await expect(trackerDialog).toBeVisible();
    await expect(trackerDialog.getByTestId('note-sop-tracker-group-current')).toContainText('Đã đọc bản hiện tại (1)');
    await trackerDialog.getByRole('button', { name: 'Đóng', exact: true }).last().click();
    await expect(trackerDialog).toBeHidden();

    // Edit SOP body to bump revision -> verify outdated re-ack warning banner appears
    const bodyInput = page.getByLabel('Nội dung', { exact: true });
    await bodyInput.fill(
      '## Bước 1: Kiểm tra chứng từ\nKiểm tra hóa đơn VAT trước khi trình duyệt.\n\n## Bước 2: Phê duyệt\nQuản lý xác nhận trong 24 giờ.\n\n## Bước 3: Lưu trữ\nLưu chứng từ kế toán đầy đủ.',
    );
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 10_000 });
    await expect(ackBar.getByTestId('note-sop-ack-outdated-banner')).toBeVisible({ timeout: 10_000 });
    await expect(ackBar.getByTestId('note-sop-reack-btn')).toBeVisible();

    // Open SOP Governance Table (?view=governance) while SOP needs re-ack & has 1 open comment
    await page.getByTestId('notes-mode-governance').click();
    await expect(page).toHaveURL(/view=governance/);
    await expect(page.getByTestId('governance-table')).toBeVisible({ timeout: 10_000 });

    const sopRow = page.getByTestId(`governance-row-${sopNoteId}`);
    await expect(sopRow).toBeVisible();
    await expect(sopRow.getByTestId(`governance-ack-${sopNoteId}`)).toContainText('0/1 đã đọc');
    await expect(sopRow.getByTestId(`governance-ack-${sopNoteId}`)).toContainText('Cần xác nhận');
    await expect(sopRow.getByTestId(`governance-comments-${sopNoteId}`)).toContainText('1 mở');

    // Toggle "Cần tôi xác nhận đọc" filter pill
    const needsAckPill = page.getByTestId('governance-needs-ack-only');
    await needsAckPill.click();
    await expect(needsAckPill).toHaveAttribute('aria-pressed', 'true');
    await expect(sopRow).toBeVisible();

    // Open SOP back from Governance table and re-acknowledge new revision
    await page.getByTestId(`governance-open-${sopNoteId}`).click();
    await expect(page).toHaveURL(new RegExp(`note=${sopNoteId}`));
    await expect(page.getByTestId('note-sop-reack-btn')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('note-sop-reack-btn').click();
    await expect(page.getByTestId('note-sop-ack-current-badge')).toBeVisible({ timeout: 10_000 });

    // Confirm Governance Table now shows 1/1 đã đọc and Needs my ack filter becomes empty
    await page.getByTestId('notes-mode-governance').click();
    await expect(page.getByTestId(`governance-ack-${sopNoteId}`)).toContainText('1/1 đã đọc', { timeout: 10_000 });
    await page.getByTestId('governance-needs-ack-only').click();
    await expect(page.getByTestId('governance-filter-empty')).toBeVisible();
  });

  await test.step('Step 4: Axe WCAG 2.2 AA, light & dark themes, 375px mobile overflow & >=44px touch targets', async () => {
    const problems: string[] = [];
    const docPath = `/${slug}/notes?list=shared&note=${sopNoteId}`;
    const govPath = `/${slug}/notes?view=governance`;

    const auditDoc = async (viewportLabel: string, theme: 'light' | 'dark', isMobile: boolean) => {
      await page.evaluate(() => localStorage.removeItem('ludy:notes:inspector-open'));
      await applyThemeAndGoto(page, docPath, theme);
      await expect(page.getByTestId('note-sop-read-receipt')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
      await page.getByTestId('note-doc-comments-btn').click();
      await expect(page.getByTestId('note-comments-panel')).toBeVisible({ timeout: 10_000 });

      if (isMobile) {
        for (const tid of [
          'note-doc-comments-btn',
          'note-sop-ack-tracker-trigger',
          'note-comments-filter-open',
          'note-comment-submit',
        ]) {
          const box = await page.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${viewportLabel} ${theme} doc: ${tid} height < 44px (${box?.height ?? 0}px)`);
          }
        }
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} doc`, 'note-comments-panel')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} doc`, true)));
      await page.getByTestId('note-inspector-close-btn').click();
      await expect(page.getByTestId('notes-right-inspector')).toBeHidden();
    };

    const auditGov = async (viewportLabel: string, theme: 'light' | 'dark', isMobile: boolean) => {
      await applyThemeAndGoto(page, govPath, theme);
      await expect(page.getByTestId('notes-governance-view')).toBeVisible({ timeout: 10_000 });

      if (isMobile) {
        await expect(page.getByTestId('governance-mobile-list')).toBeVisible();
        await expect(page.getByTestId(`governance-mobile-ack-${sopNoteId}`)).toContainText('1/1 đã đọc');
        await expect(page.getByTestId(`governance-mobile-comments-${sopNoteId}`)).toContainText('1 mở');
        for (const tid of ['governance-needs-ack-only', `governance-mobile-open-${sopNoteId}`]) {
          const box = await page.getByTestId(tid).boundingBox();
          if (!box || box.height < 44) {
            problems.push(`${viewportLabel} ${theme} gov: ${tid} height < 44px (${box?.height ?? 0}px)`);
          }
        }
      } else {
        await expect(page.getByTestId('governance-table')).toBeVisible();
      }

      problems.push(...(await checkHorizontalOverflow(page, `${viewportLabel} ${theme} gov`, 'notes-governance-view')));
      problems.push(...(await runAxeAudit(page, `${viewportLabel} ${theme} gov`, true)));
    };

    await auditDoc('desktop', 'light', false);
    await auditDoc('desktop', 'dark', false);
    await auditGov('desktop', 'light', false);
    await auditGov('desktop', 'dark', false);

    await page.setViewportSize({ width: 375, height: 812 });
    await auditDoc('mobile-375', 'light', true);
    await auditDoc('mobile-375', 'dark', true);
    await auditGov('mobile-375', 'light', true);
    await auditGov('mobile-375', 'dark', true);

    expect(problems, `WCAG/overflow/touch-target issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
