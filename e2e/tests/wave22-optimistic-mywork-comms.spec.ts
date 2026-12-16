// SPDX-License-Identifier: AGPL-3.0-only
// Wave 22 Slice 2 (#9215, Refs #9213): Playwright E2E + Axe WCAG 2.2 AA verification for:
//   1) 0ms My Work completion + Undo while complete RPC is still in-flight
//   2) 0ms Quick Add create + failure rollback restoring input & raising error toast
//   3) Zero ListSkeleton flash across My Work views (Open / Upcoming / Done) + content-visibility containment
//   4) TanStack Router hover preloading firing read queries before click
//   5) 0ms Project Comms reply send, reaction toggle, failure composer restore, and zero skeleton thread switching
//   6) WCAG 2.2 AA Axe & 0 horizontal overflow on 1440px desktop & 375px mobile (light & dark)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const STRUCTURE_RULES = ['landmark-one-main', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function auditViewport(page: Page, label: string, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (overflow.scrollWidth > overflow.innerWidth + 1) {
    problems.push(`${label} (${theme}): horizontal overflow ${overflow.scrollWidth}px > ${overflow.innerWidth}px`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} (${theme}): ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 2).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label} (${theme}): ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 2).join(', ')}`);
  }

  return problems;
}

test('Wave 22 Slice 2: 0ms Optimistic UI, keepPreviousData, hover preload & WCAG 2.2 AA (#9215)', async ({ page }) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let allowSimulatedHttpError = false;
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !allowSimulatedHttpError) {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto('/');
  await signInNewUser(page, newEmail('w22-optimistic'));
  const slug = await createOrg(page, 'Wave 22 Optimistic Co');
  const myWorkPath = `/${slug}/my-work`;

  await page.goto(myWorkPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

  const quickAdd = page.getByTestId('todo-quick-add-input');
  await quickAdd.fill('Việc hoàn thành 0ms');
  await quickAdd.press('Enter');
  const targetRow = page.getByTestId('todo-row').filter({ hasText: 'Việc hoàn thành 0ms' });
  await expect(targetRow).toBeVisible();

  await quickAdd.fill('Việc giữ cố định');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('todo-row').filter({ hasText: 'Việc giữ cố định' })).toBeVisible();

  await test.step('My Work complete removes row & raises Undo toast at 0ms while RPC is still pending, then Undo reopens', async () => {
    let completeEntered = false;
    let completeContinued = false;
    let releaseComplete: (() => void) | undefined;
    const completeGate = new Promise<void>((resolve) => {
      releaseComplete = resolve;
    });

    await page.route('**/api/rpc/notes/todos/complete**', async (route) => {
      completeEntered = true;
      await completeGate;
      await route.continue();
      completeContinued = true;
    });

    await targetRow.getByTestId('todo-priority-checkbox').click();
    await expect.poll(() => completeEntered).toBe(true);
    expect(completeContinued).toBe(false);

    // Visual completion and Undo toast are already live before complete RPC resolves.
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Việc hoàn thành 0ms' })).toHaveCount(0);
    const undoBtn = page.getByRole('status').getByRole('button', { name: 'Hoàn tác' }).last();
    await expect(undoBtn).toBeVisible();

    releaseComplete?.();
    await expect.poll(() => completeContinued).toBe(true);
    await page.unroute('**/api/rpc/notes/todos/complete**');

    await undoBtn.click();
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Việc hoàn thành 0ms' })).toBeVisible();
  });

  await test.step('Quick Add inserts at 0ms while create RPC pending, and failure restores input + rolls back', async () => {
    let createEntered = false;
    let createContinued = false;
    let releaseCreate: (() => void) | undefined;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });

    await page.route('**/api/rpc/notes/todos/create**', async (route) => {
      createEntered = true;
      await createGate;
      await route.continue();
      createContinued = true;
    });

    await quickAdd.fill('Việc Quick Add 0ms');
    await quickAdd.press('Enter');
    await expect.poll(() => createEntered).toBe(true);
    expect(createContinued).toBe(false);

    // Input cleared and optimistic row visible before create RPC settles.
    await expect(quickAdd).toHaveValue('');
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Việc Quick Add 0ms' })).toBeVisible();

    releaseCreate?.();
    await expect.poll(() => createContinued).toBe(true);
    await page.unroute('**/api/rpc/notes/todos/create**');

    // Simulated failure rolls back optimistic row, restores input text, and displays error toast.
    allowSimulatedHttpError = true;
    await page.route('**/api/rpc/notes/todos/create**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Simulated Quick Add error' }),
      });
    });

    await quickAdd.fill('Việc lỗi cần giữ lại');
    await quickAdd.press('Enter');
    await expect(quickAdd).toHaveValue('Việc lỗi cần giữ lại');
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Việc lỗi cần giữ lại' })).toHaveCount(0);
    await expect(page.getByRole('status').locator('[data-toast]').last()).toBeVisible();

    await page.unroute('**/api/rpc/notes/todos/create**');
    allowSimulatedHttpError = false;
    await quickAdd.fill('');
    const closeToastBtn = page.getByRole('status').getByRole('button', { name: 'Đóng' });
    while ((await closeToastBtn.count()) > 0) {
      await closeToastBtn.first().click();
    }
  });

  await test.step('My Work view transitions never flash ListSkeleton and apply content-visibility: auto', async () => {
    // Seed a completed item so streak/done cache stays warm, then hold notes/todos/list during Done switch.
    const rowToFinish = page.getByTestId('todo-row').filter({ hasText: 'Việc Quick Add 0ms' });
    await rowToFinish.getByTestId('todo-priority-checkbox').click();
    await expect(rowToFinish).toHaveCount(0);

    let listEntered = false;
    let listContinued = false;
    let releaseList: (() => void) | undefined;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const listHandler = async (route: Route) => {
      if (!listEntered) {
        listEntered = true;
        await listGate;
        await route.continue();
        listContinued = true;
        return;
      }
      await route.continue();
    };
    await page.route('**/api/rpc/notes/todos/list**', listHandler);

    await page.getByTestId('my-work-tab-upcoming').click();
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0);

    await page.getByTestId('my-work-tab-done').click();
    await expect.poll(() => listEntered).toBe(true);
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0);

    releaseList?.();
    await expect.poll(() => listContinued).toBe(true);
    await page.unroute('**/api/rpc/notes/todos/list**', listHandler);
    await expect(page.getByTestId('todo-row').filter({ hasText: 'Việc Quick Add 0ms' })).toBeVisible();

    await page.getByTestId('my-work-tab-open').click();
    const firstRow = page.getByTestId('todo-row').first();
    const cvMetrics = await firstRow.evaluate((el) => ({
      supported: CSS.supports('content-visibility', 'auto'),
      contentVisibility: getComputedStyle(el).contentVisibility,
      contain: getComputedStyle(el).contain,
    }));
    if (cvMetrics.supported) {
      expect(cvMetrics.contentVisibility).toBe('auto');
    } else {
      expect(cvMetrics.contain).toContain('layout');
    }
  });

  let commsUrl = '';
  await test.step('TanStack Router hover preloads projects.list before click & creates 2 Comms threads', async () => {
    const sidebar = page.getByRole('complementary');
    const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
    if ((await projectsNav.count()) === 0) {
      await openApp(page, 'Cộng tác');
    }

    await page.mouse.move(0, 0);
    const preloadReqPromise = page.waitForRequest(
      (req) => req.url().includes('/api/rpc/projects/list'),
      { timeout: 10_000 },
    );
    await projectsNav.hover();
    await preloadReqPromise;

    await projectsNav.click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects$`));

    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await createDialog.getByLabel('Tên dự án').fill('Dự án Wave 22 Comms');
    await createDialog.getByLabel('Tên dự án').press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

    const projectPath = new URL(page.url()).pathname;
    commsUrl = `${projectPath}?view=comms`;
    await page.goto(commsUrl);
    await expect(page.getByTestId('project-comms-workspace')).toBeVisible();

    await page.getByTestId('comms-new-thread-button').click();
    let dlg = page.getByTestId('comms-new-thread-dialog');
    await dlg.getByTestId('comms-new-thread-title').fill('Chủ đề một 0ms');
    await dlg.getByTestId('comms-new-thread-body').fill('Tin nhắn ban đầu chủ đề một');
    await dlg.getByTestId('comms-create-thread-submit').click();
    await expect(dlg).toBeHidden();

    await page.getByTestId('comms-new-thread-button').click();
    dlg = page.getByTestId('comms-new-thread-dialog');
    await dlg.getByTestId('comms-new-thread-title').fill('Chủ đề hai 0ms');
    await dlg.getByTestId('comms-new-thread-body').fill('Tin nhắn ban đầu chủ đề hai');
    await dlg.getByTestId('comms-create-thread-submit').click();
    await expect(dlg).toBeHidden();
  });

  await test.step('Project Comms 0ms send, reaction, failure restore, zero-skeleton thread switch & content-visibility', async () => {
    // 1. Send message at 0ms while create RPC is still pending.
    let msgEntered = false;
    let msgContinued = false;
    let releaseMsg: (() => void) | undefined;
    const msgGate = new Promise<void>((resolve) => {
      releaseMsg = resolve;
    });
    await page.route('**/api/rpc/projects/comms/messages/create**', async (route) => {
      msgEntered = true;
      await msgGate;
      await route.continue();
      msgContinued = true;
    });

    const composer = page.getByTestId('comms-reply-input');
    await composer.fill('Tin nhắn phản hồi 0ms');
    await page.getByTestId('comms-reply-submit').click();
    await expect.poll(() => msgEntered).toBe(true);
    expect(msgContinued).toBe(false);

    await expect(composer).toHaveValue('');
    await expect(page.getByTestId('comms-message-syncing')).toBeVisible();
    await expect(page.locator('[data-optimistic="true"]')).toContainText('Tin nhắn phản hồi 0ms');

    releaseMsg?.();
    await expect.poll(() => msgContinued).toBe(true);
    await page.unroute('**/api/rpc/projects/comms/messages/create**');
    await expect(page.getByTestId('comms-message-syncing')).toHaveCount(0);

    // 2. React at 0ms while react RPC is still pending.
    const firstMsg = page.locator('article[data-comms-message-id]').first();
    const firstMsgId = await firstMsg.getAttribute('data-comms-message-id');
    expect(firstMsgId).toBeTruthy();

    let reactEntered = false;
    let reactContinued = false;
    let releaseReact: (() => void) | undefined;
    const reactGate = new Promise<void>((resolve) => {
      releaseReact = resolve;
    });
    await page.route('**/api/rpc/projects/comms/messages/react**', async (route) => {
      reactEntered = true;
      await reactGate;
      await route.continue();
      reactContinued = true;
    });

    await firstMsg.hover();
    await page.getByTestId(`comms-react-toggle-${firstMsgId}`).click();
    const quickThumb = page.getByTestId(`comms-quick-react-${firstMsgId}-👍`);
    await expect(quickThumb).toBeVisible();
    await quickThumb.click();
    await expect.poll(() => reactEntered).toBe(true);
    expect(reactContinued).toBe(false);
    await expect(page.getByTestId(`comms-reaction-${firstMsgId}-👍`)).toContainText('1');

    releaseReact?.();
    await expect.poll(() => reactContinued).toBe(true);
    await page.unroute('**/api/rpc/projects/comms/messages/react**');

    // 3. Failure on send restores composer draft & rolls back optimistic row.
    allowSimulatedHttpError = true;
    await page.route('**/api/rpc/projects/comms/messages/create**', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Simulated Comms outage' }),
      });
    });

    await composer.fill('Tin nhắn bị lỗi cần giữ nguyên');
    await page.getByTestId('comms-reply-submit').click();
    await expect(composer).toHaveValue('Tin nhắn bị lỗi cần giữ nguyên');
    await expect(page.locator('[data-optimistic="true"]')).toHaveCount(0);
    await expect(page.getByRole('status').locator('[data-toast]').last()).toBeVisible();
    await page.unroute('**/api/rpc/projects/comms/messages/create**');
    allowSimulatedHttpError = false;
    await composer.fill('');
    const closeToastBtn = page.getByRole('status').getByRole('button', { name: 'Đóng' });
    while ((await closeToastBtn.count()) > 0) {
      await closeToastBtn.first().click();
    }

    // 4. Switching threads never flashes ListSkeleton even with delayed threads/get fetch.
    let getEntered = false;
    let getContinued = false;
    let releaseGet: (() => void) | undefined;
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const getHandler = async (route: Route) => {
      if (!getEntered) {
        getEntered = true;
        await getGate;
        await route.continue();
        getContinued = true;
        return;
      }
      await route.continue();
    };
    await page.route('**/api/rpc/projects/comms/threads/get**', getHandler);

    const otherThreadBtn = page.locator('[data-testid^="comms-thread-item-"]').filter({ hasText: 'Chủ đề một 0ms' });
    await otherThreadBtn.click();
    await expect.poll(() => getEntered).toBe(true);
    await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0);

    releaseGet?.();
    await expect.poll(() => getContinued).toBe(true);
    await page.unroute('**/api/rpc/projects/comms/threads/get**', getHandler);
    await expect(page.getByTestId('comms-thread-title')).toHaveText('Chủ đề một 0ms');
    await expect(firstMsg).toBeVisible();

    const msgCv = await firstMsg.evaluate((el) => ({
      supported: CSS.supports('content-visibility', 'auto'),
      contentVisibility: getComputedStyle(el).contentVisibility,
      contain: getComputedStyle(el).contain,
    }));
    if (msgCv.supported) {
      expect(msgCv.contentVisibility).toBe('auto');
    } else {
      expect(msgCv.contain).toContain('layout');
    }
  });

  await test.step('1440px & 375px light/dark Axe WCAG 2.2 AA & 0 horizontal overflow on My Work and Comms', async () => {
    const problems: string[] = [];

    await page.setViewportSize({ width: 1440, height: 900 });
    problems.push(...(await auditViewport(page, 'my-work-1440', myWorkPath, 'light')));
    problems.push(...(await auditViewport(page, 'my-work-1440', myWorkPath, 'dark')));
    problems.push(...(await auditViewport(page, 'comms-1440', commsUrl, 'light')));
    problems.push(...(await auditViewport(page, 'comms-1440', commsUrl, 'dark')));

    await page.setViewportSize({ width: 375, height: 812 });
    problems.push(...(await auditViewport(page, 'my-work-375', myWorkPath, 'light')));
    problems.push(...(await auditViewport(page, 'my-work-375', myWorkPath, 'dark')));
    problems.push(...(await auditViewport(page, 'comms-375', commsUrl, 'light')));
    problems.push(...(await auditViewport(page, 'comms-375', commsUrl, 'dark')));

    expect(problems, `Wave 22 E2E audit issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
