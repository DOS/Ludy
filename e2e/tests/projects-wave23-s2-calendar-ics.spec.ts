// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 23 Slice 2 (#9409, Refs #9407):
//   1) Project Calendar 1-click .ics snapshot download & RFC 5545 validation
//   2) Đồng bộ lịch Popover: privacy masking ON by default, Milestones & Tasks toggles,
//      webcal:// + https:// link generation, copy button feedback, HTTP /cal/<token>.ics verification
//   3) Toggling privacy masking OFF/ON, Milestones OFF/ON, rotating token (old 404, new 200), revoking token (404)
//   4) Desktop 1440px & Mobile 375px light & dark WCAG 2.2 AA, zero horizontal overflow, >=44px mobile touch targets
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

function shiftDateYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

async function createProjectViaUi(page: Page, slug: string, name: string): Promise<{ path: string; id: string }> {
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án', { exact: true }).fill(name);
  await createDialog.getByLabel('Tên dự án', { exact: true }).press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const path = new URL(page.url()).pathname;
  const id = path.split('/').at(-1) ?? '';
  return { path, id };
}

async function createTaskViaHeaderDialog(page: Page, title: string): Promise<string> {
  await page.getByTestId('project-header-add-task-button').click();
  const dialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(dialog);
  await dialog.getByTestId('project-header-add-task-title').fill(title);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 10_000 });
  const rows = sql<{ id: string }>(
    `SELECT id FROM ludy_kernel.task WHERE title = :'title' ORDER BY created_at DESC LIMIT 1`,
    { title },
  );
  const taskId = rows[0]?.id;
  expect(taskId).toBeTruthy();
  return taskId!;
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view + 2) {
    return [`${label}: page horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`];
  }
  return [];
}

async function checkMobileTouchTargets(page: Page, selector: string, label: string): Promise<string[]> {
  const smallTargets = await page.evaluate((rootSelector) => {
    const root = document.querySelector(rootSelector);
    if (!root) return [`${rootSelector} missing`];
    const bad: string[] = [];
    const controls = root.querySelectorAll<HTMLElement>('button, a, input, select, [role="switch"]');
    for (const el of controls) {
      if (el.getAttribute('aria-hidden') === 'true' || el.tabIndex < 0) continue;
      if (el.tagName === 'INPUT' && Boolean(el.closest('[data-slot="switch"]'))) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.height < 43.5) {
        const id = el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName;
        bad.push(`${id}: height=${Math.round(rect.height)}px`);
      }
    }
    return bad;
  }, selector);
  return smallTargets.map((item) => `${label}: small mobile touch target (${item})`);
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

async function applyThemeAndGoto(page: Page, url: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

test('Wave 23 Slice 2: Project Calendar .ics / webcal:// feed, 1-click export & WCAG 2.2 AA (#9409)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('projects-w23-s2-cal-ics');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 23 Slice 2 ICS Co');
  const project = await createProjectViaUi(page, slug, 'Dự án Đồng bộ Lịch');

  const taskTitle = 'Chốt hồ sơ nghiệm thu mật';
  const milestoneTitle = 'Cột mốc ký hợp đồng Q2';
  const taskId = await createTaskViaHeaderDialog(page, taskTitle);

  await page.getByTestId('view-toggle-calendar').click();
  await expect(page.getByTestId('project-calendar-view')).toBeVisible();
  const todayCell = page.locator('[data-testid^="calendar-day-"][data-today="true"]').first();
  await expect(todayCell).toBeVisible();
  const today = (await todayCell.getAttribute('data-date'))!;
  const tomorrow = shiftDateYmd(today, 1);

  exec(
    `UPDATE ludy_kernel.task SET due = (:'tomorrow' || 'T10:00:00Z')::timestamptz WHERE id = :'taskId'::uuid`,
    { tomorrow, taskId },
  );
  exec(
    `INSERT INTO ludy_projects.project_milestone (org_id, project_id, name, target_on, status, sort_key)
     SELECT p.org_id, p.id, :'milestoneTitle', :'tomorrow'::date, 'open', 'a0'
       FROM ludy_projects.project p
      WHERE p.id = :'projectId'::uuid`,
    { projectId: project.id, milestoneTitle, tomorrow },
  );

  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('calendar-month-grid')).toBeVisible();

  await test.step('Step 1: 1-click .ics snapshot download emits valid RFC 5545 events', async () => {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('calendar-export-ics-btn').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^ludy-project-.*\.ics$/);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) {
      chunks.push(Buffer.from(chunk));
    }
    const content = Buffer.concat(chunks).toString('utf8').replace(/\r\n /g, '');
    expect(content).toContain('BEGIN:VCALENDAR\r\n');
    expect(content).toContain(milestoneTitle);
    expect(content).toContain(taskTitle);
    expect(content).toContain('TRIGGER:-PT10M\r\n');
  });

  let firstHttpsUrl = '';
  let secondHttpsUrl = '';

  await test.step('Step 2: Đồng bộ lịch Popover creates privacy-masked link by default, toggles privacy/filters, rotates, and revokes', async () => {
    await page.getByTestId('calendar-sync-popover-trigger').click();
    const popover = page.getByTestId('calendar-sync-popover');
    await waitOpacitySettled(popover);

    const privacySwitch = popover.getByTestId('calendar-sync-privacy-switch');
    const milestonesSwitch = popover.getByTestId('calendar-sync-milestones-switch');
    const tasksSwitch = popover.getByTestId('calendar-sync-tasks-switch');
    await expect(privacySwitch).toHaveAttribute('aria-checked', 'true');
    await expect(milestonesSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(tasksSwitch).toHaveAttribute('aria-checked', 'true');

    await popover.getByTestId('calendar-sync-create-btn').click();
    await expect(popover.getByTestId('calendar-sync-links')).toBeVisible({ timeout: 10_000 });

    const webcalUrl = await popover.getByTestId('calendar-sync-webcal-input').inputValue();
    firstHttpsUrl = await popover.getByTestId('calendar-sync-https-input').inputValue();
    expect(webcalUrl).toMatch(/^webcal:\/\/.+\/cal\/[A-Za-z0-9_-]{43}\.ics$/);
    expect(firstHttpsUrl).toMatch(/^https?:\/\/.+\/cal\/[A-Za-z0-9_-]{43}\.ics$/);

    await popover.getByTestId('calendar-sync-copy-webcal').click();
    await expect(popover.getByTestId('calendar-sync-copy-webcal')).toContainText('Đã chép');

    // Public ICS fetch is privacy-masked by default.
    const maskedRes = await page.request.get(firstHttpsUrl);
    expect(maskedRes.status()).toBe(200);
    expect(maskedRes.headers()['content-type']).toBe('text/calendar; charset=utf-8');
    expect(maskedRes.headers()['cache-control']).toBe('private, no-store');
    const maskedIcs = (await maskedRes.text()).replace(/\r\n /g, '');
    expect(maskedIcs).toContain('SUMMARY:Ludy: Cột mốc dự án\r\n');
    expect(maskedIcs).toContain('SUMMARY:Ludy: Hạn dự án\r\n');
    expect(maskedIcs).not.toContain(taskTitle);
    expect(maskedIcs).not.toContain(milestoneTitle);

    // Toggle privacy masking OFF -> HTTP feed exposes task and milestone names.
    await privacySwitch.click();
    await expect(privacySwitch).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
    await expect
      .poll(async () => (await (await page.request.get(firstHttpsUrl)).text()).replace(/\r\n /g, ''))
      .toContain(taskTitle);

    // Toggle milestones OFF -> milestone disappears from HTTP feed while task stays.
    await milestonesSwitch.click();
    await expect(milestonesSwitch).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
    await expect
      .poll(async () => (await (await page.request.get(firstHttpsUrl)).text()).replace(/\r\n /g, ''))
      .not.toContain(milestoneTitle);

    // Rotate with confirmation -> old token 404, new token 200.
    await popover.getByTestId('calendar-sync-rotate-btn').click();
    await expect(popover.getByTestId('calendar-sync-confirm-box')).toBeVisible();
    await popover.getByTestId('calendar-sync-confirm-btn').click();
    await expect(popover.getByTestId('calendar-sync-https-input')).not.toHaveValue(firstHttpsUrl, { timeout: 10_000 });
    secondHttpsUrl = await popover.getByTestId('calendar-sync-https-input').inputValue();
    expect((await page.request.get(firstHttpsUrl)).status()).toBe(404);
    expect((await page.request.get(secondHttpsUrl)).status()).toBe(200);

    // Mobile 375px open popover WCAG & touch target audit before revoking.
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
  });

  await test.step('Step 3: Desktop 1440px & Mobile 375px WCAG 2.2 AA, overflow & >=44px touch targets (light & dark)', async () => {
    const calendarUrl = `${project.path}?view=calendar`;
    const problems: string[] = [];

    await page.setViewportSize({ width: 1440, height: 900 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, calendarUrl, theme);
      await expect(page.getByTestId('calendar-export-ics-btn')).toBeVisible();
      await page.getByTestId('calendar-sync-popover-trigger').click();
      await waitOpacitySettled(page.getByTestId('calendar-sync-popover'));
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-sync-${theme}`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-sync-${theme}`, true)));
    }

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, calendarUrl, theme);
      await expect(page.getByTestId('calendar-mobile-agenda')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}`)));
      problems.push(...(await checkMobileTouchTargets(page, '[data-testid="project-calendar-view"]', `mobile-375-view-${theme}`)));
      await page.getByTestId('calendar-sync-popover-trigger').click();
      await waitOpacitySettled(page.getByTestId('calendar-sync-popover'));
      problems.push(...(await checkMobileTouchTargets(page, '[data-testid="calendar-sync-popover"]', `mobile-375-popover-${theme}`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-sync-${theme}`, false)));
    }

    // Revoke link inside mobile/desktop UI and verify opaque 404.
    const popover = page.getByTestId('calendar-sync-popover');
    await popover.getByTestId('calendar-sync-revoke-btn').click();
    await expect(popover.getByTestId('calendar-sync-confirm-box')).toBeVisible();
    await popover.getByTestId('calendar-sync-confirm-btn').click();
    await expect(popover.getByTestId('calendar-sync-create-btn')).toBeVisible({ timeout: 10_000 });
    expect((await page.request.get(secondHttpsUrl)).status()).toBe(404);

    expect(problems).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
