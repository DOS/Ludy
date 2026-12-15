// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 20 Slice 4 (#9021, Refs #9017):
//   1) Viewport-locked 3-pane shell on desktop (1440x900) with independent pane scroll & composer pinned
//   2) Auto-selection of first open thread on desktop (zero dashed Empty box) + mobile (< lg) drilldown preserved
//   3) Calm thread header (Resolve visible, @Vy menu, ... menu for Pin/Mute), cardless feed with hover/focus actions
//   4) Compact + composer (+ popover for Attach/Poll/Schedule, @ mention toggle, slim scheduled badge popover)
//   5) Lightweight Check-ins (unified summary + @Vy blocker summary slot + 2 selects + cardless entries)
//   6) Flattened Comms Inbox rows with Mark read + WCAG 2.2 AA, >=44px mobile targets, 0 overflow at 1440px & 375px (light & dark)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function assertMinTouchHeight(locator: Locator, label: string, minHeight = 44): Promise<void> {
  await expect(locator, `${label} visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box?.height ?? 0, `${label} height >= ${minHeight}px`).toBeGreaterThanOrEqual(minHeight);
}

async function auditSurface(page: Page, label: string, includeStructure = true): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => {
    const view = document.documentElement.clientWidth;
    const culprits =
      document.documentElement.scrollWidth > view
        ? Array.from(document.querySelectorAll<HTMLElement>('*'))
            .filter((el) => el.getBoundingClientRect().right > view + 0.5)
            .slice(0, 5)
            .map((el) => `${el.tagName.toLowerCase()}${el.dataset.testid ? `[${el.dataset.testid}]` : ''}(${Math.round(el.getBoundingClientRect().right)}px)`)
        : [];
    return { page: document.documentElement.scrollWidth, view, culprits };
  });
  if (widths.page > widths.view) {
    problems.push(
      `${label}: horizontal overflow (${widths.page}px > ${widths.view}px)${widths.culprits.length > 0 ? ` [${widths.culprits.join(', ')}]` : ''}`,
    );
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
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

test('Wave 20 Slice 4 Project Comms & Inbox declutter, viewport-locked 3-pane, hover actions, and WCAG 2.2 AA (#9021)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w20-comms'));
  const slug = await createOrg(page, 'Comms Wave20 Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Wave 20 Comms');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const commsUrl = `${projectPath}?view=comms`;

  // 1) Seed 2 threads on Comms so auto-selection + filter + hover actions can be audited
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();
  // 0 threads renders calm non-dashed state (no border-dashed on detail empty)
  await expect(page.getByTestId('comms-detail-empty')).toBeVisible();

  await page.getByTestId('comms-new-thread-button').click();
  const threadDialog = page.getByTestId('comms-new-thread-dialog');
  await threadDialog.getByTestId('comms-new-thread-title').fill('Chủ đề mở đầu tiên');
  await threadDialog.getByTestId('comms-new-thread-body').fill('Kiểm tra giao diện Comms 3 cột gọn nhẹ.');
  await threadDialog.getByTestId('comms-create-thread-submit').click();
  await expect(threadDialog).toBeHidden();
  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chủ đề mở đầu tiên');

  // Schedule a reply via compact + composer and verify slim scheduled badge popover (zero top strip)
  const problems: string[] = [];
  await page.getByTestId('comms-reply-input').fill('Tin nhắn hẹn giờ cho buổi sáng.');
  await page.getByTestId('comms-composer-plus-trigger').click();
  await expect(page.getByTestId('comms-composer-plus-popover')).toBeVisible();
  problems.push(...(await auditSurface(page, '1440px light plus-popover-open', false)));
  await page.getByTestId('comms-schedule-toggle').click();
  await page.getByTestId('comms-schedule-preset-tomorrow').click();
  await page.getByTestId('comms-reply-submit').click();
  await expect(page.getByTestId('comms-scheduled-popover-trigger')).toBeVisible();
  await expect(page.getByTestId('comms-scheduled-strip')).toBeHidden();

  // Reload ?view=comms WITHOUT threadId on 1440px desktop -> auto-selects first open thread cleanly
  await page.goto(commsUrl);
  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chủ đề mở đầu tiên');
  await expect(page.getByTestId('comms-blocker-summary-card')).toHaveCount(0);

  // Verify viewport-locked 3-pane shell & composer visible inside viewport
  const shellBox = await page.getByTestId('comms-3pane-shell').boundingBox();
  expect(shellBox && shellBox.height <= 900).toBe(true);
  const composerBox = await page.getByTestId('comms-reply-composer').boundingBox();
  expect(composerBox && composerBox.y + composerBox.height <= 900).toBe(true);

  // Verify hover/focus message action bar reveals cleanly on hover
  const firstMsg = page.locator('article[data-comms-message-id]').first();
  const msgId = await firstMsg.getAttribute('data-comms-message-id');
  expect(msgId).toBeTruthy();
  const actionBar = page.getByTestId(`comms-message-actions-${msgId}`);
  await page.mouse.move(0, 0);
  await expect.poll(() => actionBar.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
  await firstMsg.hover();
  await expect.poll(() => actionBar.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');

  // Calm thread header: Resolve visible, @Vy menu & ... menu work
  await expect(page.getByTestId('comms-thread-toggle-status')).toBeVisible();
  await page.getByTestId('comms-vy-menu-trigger').click();
  await expect(page.getByTestId('comms-vy-menu-content')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByTestId('comms-thread-more-trigger').click();
  await expect(page.getByTestId('comms-thread-more-content')).toBeVisible();
  await page.getByTestId('comms-thread-toggle-pin').click();

  // Pane 2 filter select + Unread/Saved tabs
  await expect(page.getByTestId('comms-filter-status')).toBeVisible();
  await expect(page.getByTestId('comms-filter-unread')).toBeVisible();
  await expect(page.getByTestId('comms-filter-bookmarks')).toBeVisible();

  // 2) Check-ins tab: unified strip + @Vy blocker summary + 2 compact selects + borderless list
  await page.getByTestId('comms-tab-checkins').click();
  await expect(page.getByTestId('comms-checkins-panel')).toBeVisible();
  await expect(page.getByTestId('comms-checkins-summary-strip')).toBeVisible();
  await expect(page.getByTestId('comms-checkins-vy-slot').getByTestId('comms-blocker-summary-card')).toBeVisible();
  await expect(page.getByTestId('comms-checkins-filter-cadence')).toBeVisible();
  await expect(page.getByTestId('comms-checkins-filter-mood')).toBeVisible();

  problems.push(...(await auditSurface(page, '1440px light checkins')));

  // 3) 1440px light & dark audits on Discussions
  await applyThemeAndGoto(page, commsUrl, 'light');
  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chủ đề mở đầu tiên');
  problems.push(...(await auditSurface(page, '1440px light discussions')));

  await applyThemeAndGoto(page, commsUrl, 'dark');
  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chủ đề mở đầu tiên');
  problems.push(...(await auditSurface(page, '1440px dark discussions')));

  // 4) 375px mobile light & dark audits + >=44px touch targets + drilldown preserved
  await page.setViewportSize({ width: 375, height: 812 });
  await applyThemeAndGoto(page, commsUrl, 'light');
  // Mobile (< lg) stays on Channels + Threads list until tapped
  await expect(page.getByTestId('comms-threads-pane')).toBeVisible();
  await assertMinTouchHeight(page.getByTestId('comms-tab-discussions'), 'mobile tab discussions');
  await assertMinTouchHeight(page.getByTestId('comms-tab-checkins'), 'mobile tab checkins');
  await assertMinTouchHeight(page.getByTestId('comms-new-poll-button'), 'mobile new poll');
  await assertMinTouchHeight(page.getByTestId('comms-new-checkin-button'), 'mobile new checkin');
  await assertMinTouchHeight(page.getByTestId('comms-new-thread-button'), 'mobile new thread');
  await assertMinTouchHeight(page.getByTestId('comms-filter-status'), 'mobile status select');
  await assertMinTouchHeight(page.getByTestId('comms-filter-unread'), 'mobile unread tab');
  await assertMinTouchHeight(page.getByTestId('comms-filter-bookmarks'), 'mobile saved tab');
  problems.push(...(await auditSurface(page, '375px light threads-list')));

  // Tap thread on 375px mobile -> opens detail pane with always-visible >=44px hover bar actions & + composer
  await page.locator('[data-testid^="comms-thread-item-"]').first().click();
  await expect(page.getByTestId('comms-detail-pane')).toBeVisible();
  await assertMinTouchHeight(page.getByTestId('comms-mobile-back'), 'mobile back');
  await assertMinTouchHeight(page.getByTestId('comms-thread-toggle-status'), 'mobile resolve');
  await assertMinTouchHeight(page.getByTestId('comms-vy-menu-trigger'), 'mobile vy menu');
  await assertMinTouchHeight(page.getByTestId('comms-thread-more-trigger'), 'mobile more menu');
  await assertMinTouchHeight(page.getByTestId(`comms-react-toggle-${msgId}`), 'mobile react button');
  await assertMinTouchHeight(page.getByTestId(`comms-convert-task-${msgId}`), 'mobile convert task button');
  await assertMinTouchHeight(page.getByTestId(`comms-bookmark-toggle-${msgId}`), 'mobile bookmark button');
  await assertMinTouchHeight(page.getByTestId('comms-composer-plus-trigger'), 'mobile composer + button');
  await assertMinTouchHeight(page.getByTestId('comms-reply-mention-toggle'), 'mobile @ mention button');
  await assertMinTouchHeight(page.getByTestId('comms-reply-submit'), 'mobile send button');
  problems.push(...(await auditSurface(page, '375px light thread-detail')));

  await applyThemeAndGoto(page, commsUrl, 'dark');
  await page.locator('[data-testid^="comms-thread-item-"]').first().click();
  await expect(page.getByTestId('comms-detail-pane')).toBeVisible();
  problems.push(...(await auditSurface(page, '375px dark thread-detail')));

  // 5) Cross-project Comms Inbox flat rows at 375px & 1440px
  const inboxPath = `/${slug}/projects`;
  await page.setViewportSize({ width: 1440, height: 900 });
  await applyThemeAndGoto(page, inboxPath, 'light');
  await page.getByTestId('projects-comms-inbox-tab').click();
  await expect(page.getByTestId('projects-comms-inbox-panel')).toBeVisible();
  await page.getByTestId('comms-inbox-filter-all').click();
  await expect(page.getByTestId('comms-inbox-list')).toContainText('Chủ đề mở đầu tiên');
  await expect(page.locator('[data-testid^="comms-inbox-snippet-"]').first()).toBeVisible();
  problems.push(...(await auditSurface(page, '1440px light inbox')));

  await page.setViewportSize({ width: 375, height: 812 });
  await applyThemeAndGoto(page, inboxPath, 'dark');
  await page.getByTestId('projects-comms-inbox-tab').click();
  await expect(page.getByTestId('projects-comms-inbox-panel')).toBeVisible();
  await page.getByTestId('comms-inbox-filter-all').click();
  await assertMinTouchHeight(page.getByTestId('comms-inbox-filter-all'), 'mobile inbox filter all');
  await assertMinTouchHeight(page.locator('[data-testid^="comms-inbox-item-"]').first(), 'mobile inbox row');
  problems.push(...(await auditSurface(page, '375px dark inbox')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
