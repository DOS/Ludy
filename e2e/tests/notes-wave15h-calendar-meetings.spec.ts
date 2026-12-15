// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 15H (#7763, Refs #7760):
// 1) My Work Calendar tab: MyWorkCalendarSyncBar visible, per-todo Google Calendar link and .ics download button
//    in TodoDetailModal on a timeblocked personal to-do;
// 2) Notes ("Ghi chú") "Cuộc họp" bucket: NotesMeetingsHub visible, 1-click import of an unsaved summarized
//    meeting into Notes, meeting-aware NoteVyPanel deterministic checklist-to-todos creation and follow-up
//    recap copy flow (zero AI calls required);
// 3) Axe WCAG 2.2 AA audit in light and dark themes plus 360px mobile horizontal overflow checks.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

async function auditScreen(
  page: Page,
  label: string,
  theme: 'light' | 'dark',
  afterReload?: () => Promise<void>,
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  if (afterReload) await afterReload();

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${theme} ${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('Wave 15H calendar sync bar, quick export, Notes Meetings Hub, and meeting-aware Vy follow-up (#7763)', async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('w15h-cal-meet');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Lịch và Họp 15H');
  const myWorkPath = `/${slug}/my-work`;

  await test.step('My Work Calendar sync bar + per-todo Google Calendar link and .ics download', async () => {
    await page.goto(myWorkPath);
    await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

    const quickAdd = page.getByRole('textbox', { name: 'Thêm việc, Enter để lưu' });
    await quickAdd.fill('Chuẩn bị kế hoạch tuần');
    await quickAdd.press('Enter');

    const row = page.getByTestId('todo-row').filter({ hasText: 'Chuẩn bị kế hoạch tuần' });
    await expect(row).toBeVisible();

    // Timeblock the to-do so both Google Calendar deep-link and single-event .ics download appear.
    await row.getByTestId('todo-timeblock-trigger').click();
    await expect(page.getByTestId('timeblock-dialog')).toBeVisible();
    await page.getByTestId('timeblock-preset-60').click();
    await page.getByTestId('timeblock-save-btn').click();
    await expect(row.getByTestId('todo-timeblock-badge')).toBeVisible();

    // Open TodoDetailModal and verify per-todo export controls.
    await row.getByTestId('todo-title').click();
    const editor = page.getByTestId('todo-editor');
    await expect(editor).toBeVisible();
    await expect(editor.getByTestId('todo-editor-calendar-export')).toBeVisible();

    const googleLink = editor.getByTestId('todo-export-google-calendar');
    await expect(googleLink).toBeVisible();
    await expect(googleLink).toHaveAttribute('href', /^https:\/\/calendar\.google\.com\/calendar\/render\?/);

    const icsBtn = editor.getByTestId('todo-export-ics');
    await expect(icsBtn).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), icsBtn.click()]);
    expect(download.suggestedFilename()).toMatch(/^ludy-todo-.*\.ics$/);

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('todo-editor')).toHaveCount(0);

    // Switch to My Work Calendar tab and verify collapsed MyWorkCalendarSyncBar popover.
    await page.getByTestId('my-work-tab-calendar').click();
    await expect(page.getByTestId('my-work-calendar-view')).toBeVisible();
    const syncBar = page.getByTestId('my-work-calendar-sync-bar');
    await expect(syncBar).toBeVisible();
    await syncBar.getByTestId('calendar-sync-status-trigger').click();
    const syncPopover = page.getByTestId('calendar-sync-popover');
    await expect(syncPopover).toBeVisible();
    await expect(syncPopover.getByTestId('calendar-sync-manage-link')).toBeVisible();
    await expect(syncPopover.getByTestId('calendar-sync-feed-btn')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('Notes Meetings bucket hub, 1-click import, and deterministic Vy checklist-to-todos + recap copy', async () => {
    const meetingId = seedMeeting(slug, email, 'Họp đồng bộ lịch Wave 15H', { visibility: 'org' });
    publishOutcome(
      meetingId,
      ['Thống nhất đồng bộ 2 chiều qua CalDAV'],
      ['Gửi hướng dẫn kết nối Apple Calendar cho nhóm'],
      'Lan',
    );

    await page.goto(`/${slug}/notes?bucket=meetings`);
    const hub = page.getByTestId('notes-meetings-hub');
    await expect(hub).toBeVisible();

    const saveMeetingBtn = hub.getByTestId(`notes-hub-save-meeting-${meetingId}`);
    await expect(saveMeetingBtn).toBeVisible();
    await saveMeetingBtn.click();

    await expect(page.getByTestId('note-meeting-banner')).toBeVisible();
    await expect(page.getByTestId('note-editor-meeting-badge')).toBeVisible();

    // Ensure inspector pane is open so NoteVyPanel and meeting follow-up controls are visible.
    const inspectorToggle = page.getByTestId('notes-inspector-toggle');
    if ((await inspectorToggle.getAttribute('aria-pressed')) !== 'true') {
      await inspectorToggle.click();
    }
    const vyPanel = page.getByTestId('note-vy-panel');
    await expect(vyPanel).toBeVisible();

    const followup = vyPanel.getByTestId('note-vy-meeting-followup');
    await expect(followup).toBeVisible();

    // Deterministic checklist-to-todos creation (zero AI calls).
    const checklistBox = followup.getByTestId('note-vy-checklist-todos');
    await expect(checklistBox).toBeVisible();
    await checklistBox.getByTestId('note-vy-create-checklist-todos-btn').click();

    await expect
      .poll(() => {
        const rows = sql<{ title: string }>(
          `SELECT td.title
             FROM ludy_notes.todo td
             JOIN ludy_kernel.tenant t ON t.org_id = td.org_id
            WHERE t.slug = :'slug' AND td.deleted_at IS NULL AND td.title LIKE '%Gửi hướng dẫn kết nối Apple Calendar%'`,
          { slug },
        );
        return rows.length;
      })
      .toBeGreaterThanOrEqual(1);

    // Deterministic follow-up recap draft & clipboard copy.
    const draftRecapBtn = followup.getByTestId('note-vy-draft-recap-btn');
    if ((await draftRecapBtn.getAttribute('aria-expanded')) !== 'true') {
      await draftRecapBtn.click();
    }
    const recapBox = followup.getByTestId('note-vy-recap-box');
    await expect(recapBox).toBeVisible();
    const recapText = await recapBox.getByTestId('note-vy-recap-textarea').inputValue();
    expect(recapText).toContain('Họp đồng bộ lịch Wave 15H');

    await recapBox.getByTestId('note-vy-copy-recap-btn').click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(recapText);
  });

  await test.step('WCAG 2.2 AA audit in light/dark themes + 360px mobile overflow checks', async () => {
    const problems: string[] = [];

    // Desktop light & dark on Notes Meetings bucket.
    await page.goto(`/${slug}/notes?bucket=meetings`);
    const waitNotesHub = async () => {
      await expect(page.getByTestId('notes-meetings-hub')).toBeVisible();
    };
    await waitNotesHub();
    problems.push(...(await auditScreen(page, 'notes-meetings-desktop', 'light', waitNotesHub)));
    problems.push(...(await auditScreen(page, 'notes-meetings-desktop', 'dark', waitNotesHub)));

    // 360px mobile on My Work Calendar tab (light & dark) and Notes Meetings bucket (light).
    await page.setViewportSize({ width: 360, height: 780 });
    await page.goto(myWorkPath);
    const openCalendarTab = async () => {
      await page.getByTestId('my-work-tab-calendar').click();
      await expect(page.getByTestId('my-work-calendar-sync-bar')).toBeVisible();
    };
    problems.push(...(await auditScreen(page, 'my-work-calendar-mobile-360', 'light', openCalendarTab)));
    problems.push(...(await auditScreen(page, 'my-work-calendar-mobile-360', 'dark', openCalendarTab)));

    await page.goto(`/${slug}/notes?bucket=meetings`);
    problems.push(...(await auditScreen(page, 'notes-meetings-mobile-360', 'light', waitNotesHub)));

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
