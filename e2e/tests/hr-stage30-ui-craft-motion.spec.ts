// SPDX-License-Identifier: AGPL-3.0-only
// Stage 30 (S30-3, #9206): end-to-end check of the Stage 30 UI craft and motion work on /hr/my and /hr/payroll
// (S30-1 #9202, S30-2 #9204): the L1 Team Manager Console removes a decided row and lowers the pending KPI while
// the decision is still in flight (optimistic), confirms with a toast and keeps the result across page.reload();
// the shared motion primitives (Tabs, DisclosureCard, Popover, Sheet dialog) settle fully visible and close fully
// under both normal motion and prefers-reduced-motion: reduce; and both screens pass WCAG 2.2 AA (axe, serious and
// critical), have no sideways overflow at 375x812 and keep their key controls at >= 44x44px on a phone.
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const ORG_NAME = 'Công ty Stage 30 Chuyển Động';
const DEPT_NAME = 'Phòng Vận hành S30';
const BATCH_DECIDE_PATH = '/api/rpc/hr/approvals/batchDecide';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
}

function kpiValue(panel: Locator, kpiTestId: string): Locator {
  return panel.getByTestId(kpiTestId).locator('p').nth(1);
}

async function enrollTotp(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
}

async function requireAccessToken(page: Page): Promise<string> {
  const session = await storedSession(page);
  if (!session?.access_token) throw new Error('Expected active browser session with access_token');
  return session.access_token;
}

async function postRpc(
  request: APIRequestContext,
  path: string,
  token: string,
  slug: string | null,
  input: unknown,
): Promise<{ status: number; text: string; json: unknown }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  if (slug) headers['x-ludy-org'] = slug;
  const response = await request.post(`/api/rpc/${path}`, {
    headers,
    data: { json: input },
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status(), text, json };
}

async function inviteAndAcceptMember(opts: {
  browser: Browser;
  origin: string;
  ownerRequest: APIRequestContext;
  ownerToken: string;
  slug: string;
  email: string;
  pageErrors: string[];
  label: string;
}): Promise<{ token: string; storageState: StorageState }> {
  const inviteRes = await postRpc(opts.ownerRequest, 'org/invite', opts.ownerToken, opts.slug, {
    email: opts.email,
    role: 'member',
  });
  expect(inviteRes.status, `org/invite ${opts.label} failed: ${inviteRes.text}`).toBe(200);
  const acceptPath = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath;
  const inviteToken = acceptPath.split('#')[1] ?? '';
  expect(inviteToken).not.toBe('');

  const ctx = await opts.browser.newContext({
    baseURL: opts.origin,
    viewport: { width: 1440, height: 900 },
  });
  try {
    const memberPage = await ctx.newPage();
    memberPage.on('pageerror', (err) => opts.pageErrors.push(`${opts.label}Page: ${err.message}`));
    await signInNewUser(memberPage, opts.email);
    const token = await requireAccessToken(memberPage);
    const acceptRes = await postRpc(memberPage.request, 'invites/accept', token, null, {
      token: inviteToken,
    });
    expect(acceptRes.status, `invites/accept ${opts.label} failed: ${acceptRes.text}`).toBe(200);
    const storageState = await ctx.storageState();
    return { token, storageState };
  } finally {
    await ctx.close();
  }
}

/** Product of the computed opacity of the element and every ancestor: what the user actually sees. */
async function effectiveOpacity(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    let opacity = 1;
    for (let node: Element | null = el; node; node = node.parentElement) {
      opacity *= Number.parseFloat(getComputedStyle(node).opacity || '1');
    }
    return opacity;
  });
}

/** Waits for finite animations inside the element to end (bounded), then for it to settle fully visible. */
async function expectSettledVisible(locator: Locator, label: string): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  await locator.evaluate(async (el) => {
    const finite = el
      .getAnimations({ subtree: true })
      .filter(
        (a) =>
          a.effect?.getTiming().iterations !== Infinity &&
          (!a.timeline || a.timeline instanceof DocumentTimeline),
      );
    await Promise.race([
      Promise.allSettled(finite.map((a) => a.finished)),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
  });
  await expect
    .poll(() => effectiveOpacity(locator), {
      message: `${label} must not stay stuck at a partial or zero opacity`,
      timeout: 5_000,
    })
    .toBeGreaterThan(0.99);
}

async function assertMinTouchTargets(
  controls: Locator,
  label: string,
  minCount: number,
): Promise<void> {
  const count = await controls.count();
  expect(count, `${label} should render at least ${minCount} controls`).toBeGreaterThanOrEqual(
    minCount,
  );
  for (let i = 0; i < count; i += 1) {
    const control = controls.nth(i);
    const name =
      (await control.getAttribute('data-testid')) ??
      (await control.getAttribute('aria-label')) ??
      ((await control.textContent())?.trim().slice(0, 40) || `control-${i}`);
    const box = await control.boundingBox();
    expect(box?.height ?? 0, `${label} "${name}" height >= 44px`).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0, `${label} "${name}" width >= 44px`).toBeGreaterThanOrEqual(44);
  }
}

async function scanA11y(page: Page, testId: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (widths.docScroll > widths.innerWidth + 1) {
    problems.push(
      `${label}: document overflows sideways (${widths.docScroll}px in ${widths.innerWidth}px)`,
    );
  }
  await page.evaluate(async (id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return;
    const finite = el
      .getAnimations({ subtree: true })
      .filter(
        (a) =>
          a.effect?.getTiming().iterations !== Infinity &&
          (!a.timeline || a.timeline instanceof DocumentTimeline),
      );
    await Promise.race([
      Promise.allSettled(finite.map((a) => a.finished)),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
  }, testId);
  const scan = await new AxeBuilder({ page })
    .include(`[data-testid="${testId}"]`)
    .withTags(WCAG_TAGS)
    .analyze();
  for (const v of scan.violations.filter(
    (x) => x.impact === 'serious' || x.impact === 'critical',
  )) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(', ')}`,
    );
  }
  return problems;
}

/** Holds every batchDecide call until release() so the optimistic state can be observed mid-flight. */
async function holdBatchDecide(page: Page): Promise<{
  release: () => void;
  seen: Promise<void>;
  dispose: () => Promise<void>;
}> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markSeen!: () => void;
  const seen = new Promise<void>((resolve) => {
    markSeen = resolve;
  });
  const handler = async (route: Route) => {
    markSeen();
    await gate;
    // The test may unroute right after release(); a torn-down interception must not raise.
    await route.continue().catch(() => undefined);
  };
  await page.route(`**${BATCH_DECIDE_PATH}`, handler);
  return {
    release,
    seen,
    dispose: () => page.unroute(`**${BATCH_DECIDE_PATH}`, handler),
  };
}

/** Tabs, Popover and Sheet dialog on /hr/my settle fully visible and close fully (manager view). */
async function exerciseHrMyPrimitives(page: Page, modeLabel: string): Promise<void> {
  const tabs = page.getByTestId('hr-my-tabs');
  await expect(tabs).toBeVisible();

  // Tabs: overview -> attendance -> overview, the active panel always settles at full opacity.
  await page.getByTestId('hr-my-tab-attendance').click();
  await expect(page.getByTestId('hr-my-tab-attendance')).toHaveAttribute('aria-selected', 'true');
  await expectSettledVisible(
    tabs.getByRole('tabpanel').first(),
    `${modeLabel} /hr/my attendance tab panel`,
  );
  await expectSettledVisible(
    page.getByTestId('hr-my-team-queue'),
    `${modeLabel} /hr/my team queue`,
  );

  // Sheet dialog: the J/K peek sheet opens fully visible and closes completely on Escape.
  await page.getByTestId('hr-my-team-peek-btn').first().click();
  const peek = page.getByTestId('hr-my-team-peek-sheet');
  await expectSettledVisible(peek, `${modeLabel} /hr/my peek sheet`);
  await page.keyboard.press('Escape');
  await expect(peek, `${modeLabel} /hr/my peek sheet must close fully`).toBeHidden();

  await page.getByTestId('hr-my-tab-overview').click();
  await expect(page.getByTestId('hr-my-tab-overview')).toHaveAttribute('aria-selected', 'true');
  await expectSettledVisible(
    tabs.getByRole('tabpanel').first(),
    `${modeLabel} /hr/my overview tab panel`,
  );
  await expectSettledVisible(
    page.getByTestId('hr-team-manager-console-panel'),
    `${modeLabel} /hr/my L1 Team Manager Console`,
  );

  // Popover: the account popover in the AppRail opens fully visible and closes completely on Escape.
  const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
  await appRail.getByRole('button', { name: /^Tài khoản:/ }).click();
  const accountPopover = appRail.getByTestId('account-popover');
  await expectSettledVisible(accountPopover, `${modeLabel} account popover`);
  await page.keyboard.press('Escape');
  await expect(accountPopover, `${modeLabel} account popover must close fully`).toBeHidden();
}

/** Tabs and DisclosureCard on /hr/payroll settle fully visible and collapse fully (owner view). */
async function exerciseHrPayrollPrimitives(page: Page, modeLabel: string): Promise<void> {
  const tabs = page.getByTestId('hr-payroll-tabs');
  await expect(tabs).toBeVisible();

  await page.getByTestId('hr-payroll-tab-contractors').click();
  await expect(page.getByTestId('hr-payroll-tab-contractors')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectSettledVisible(
    tabs.getByRole('tabpanel').first(),
    `${modeLabel} /hr/payroll contractors tab panel`,
  );
  await page.getByTestId('hr-payroll-tab-payroll').click();
  await expect(page.getByTestId('hr-payroll-tab-payroll')).toHaveAttribute('aria-selected', 'true');
  await expectSettledVisible(
    tabs.getByRole('tabpanel').first(),
    `${modeLabel} /hr/payroll payroll tab panel`,
  );

  for (const testId of ['hr-payroll-analytics-disclosure', 'hr-payroll-planning-disclosure']) {
    const card = page.getByTestId(testId);
    await card.scrollIntoViewIfNeeded();
    const trigger = card.locator('[aria-controls]').first();
    const content = card.locator('[data-slot="disclosure-card-content"]');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expectSettledVisible(content, `${modeLabel} ${testId} expanded content`);
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(content, `${modeLabel} ${testId} must collapse fully`).toBeHidden();
  }
}

test('Stage 30 UI craft & motion on /hr/my and /hr/payroll: optimistic L1 decisions with toast & reload persistence, motion primitives under normal and reduced motion, desktop/375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(`ownerPage: ${err.message}`));

  const ownerEmail = newEmail('hr-s30-owner');
  const mgrEmail = newEmail('hr-s30-mgr');
  const staffEmail = newEmail('hr-s30-staff');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, ORG_NAME);
  const origin = new URL(page.url()).origin;

  // TOTP on the owner so org/invite and hr/payroll/employees/* pass step-up.
  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();
  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let leaveApproveId = '';
  let leaveRejectId = '';
  let mgrStorage!: StorageState;

  const openMgrPage = async (reducedMotion: 'reduce' | 'no-preference') => {
    const ctx = await browser.newContext({
      baseURL: origin,
      viewport: { width: 1440, height: 900 },
      reducedMotion,
      storageState: mgrStorage,
    });
    const mgrPage = await ctx.newPage();
    mgrPage.on('pageerror', (err) => pageErrors.push(`mgrPage(${reducedMotion}): ${err.message}`));
    return { ctx, mgrPage };
  };

  await test.step('0. Seed an isolated org: one department with an L1 manager, a linked staff member and two pending L1 leave requests', async () => {
    orgId =
      sql<{ org_id: string }>(`SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`, {
        slug,
      })[0]?.org_id ?? '';
    expect(orgId).not.toBe('');

    const mgr = await inviteAndAcceptMember({
      browser,
      origin,
      ownerRequest: page.request,
      ownerToken,
      slug,
      email: mgrEmail,
      pageErrors,
      label: 'mgr',
    });
    mgrStorage = mgr.storageState;
    const staff = await inviteAndAcceptMember({
      browser,
      origin,
      ownerRequest: page.request,
      ownerToken,
      slug,
      email: staffEmail,
      pageErrors,
      label: 'staff',
    });

    const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
    expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
    const members = (
      orgRes.json as {
        json: { members: Array<{ userId: string; email: string }> };
      }
    ).json.members;
    const mgrUserId = members.find((m) => m.email === mgrEmail)?.userId ?? '';
    const staffUserId = members.find((m) => m.email === staffEmail)?.userId ?? '';
    expect(mgrUserId).not.toBe('');
    expect(staffUserId).not.toBe('');

    const addDept = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: DEPT_NAME,
      code: 'VH30',
      payFunction: 'admin',
    });
    expect(addDept.status, `departments/add failed: ${addDept.text}`).toBe(200);
    const deptId = (addDept.json as { json: { departmentId: string } }).json.departmentId;
    const setMgr = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
      departmentId: deptId,
      managerUserId: mgrUserId,
    });
    expect(setMgr.status, `departments/setManager failed: ${setMgr.text}`).toBe(200);

    const todayVn = vietnamTodayIso();
    const priorYear = Number(todayVn.slice(0, 4)) - 1;
    const addEmployee = async (displayName: string, baseWage: string, userId?: string) => {
      const res = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName,
        departmentId: deptId,
        employment: {
          effectiveFrom: `${priorYear}-01-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage,
        },
      });
      expect(res.status, `employees/add ${displayName} failed: ${res.text}`).toBe(200);
      const employeeId = (res.json as { json: { employeeId: string } }).json.employeeId;
      if (userId) {
        const link = await postRpc(
          page.request,
          'hr/payroll/employees/linkMember',
          ownerToken,
          slug,
          {
            employeeId,
            userId,
          },
        );
        expect(link.status, `linkMember ${displayName} failed: ${link.text}`).toBe(200);
      }
      return employeeId;
    };
    await addEmployee('Nguyễn Quản Lý S30', '25000000', mgrUserId);
    await addEmployee('Trần Thị Nhân Viên S30', '18000000', staffUserId);
    await addEmployee('Phạm Văn Hỗ Trợ S30', '16000000');
    await addEmployee('Lê Thị Dự Phòng S30', '15000000');

    const submitLeave = async (date: string, reason: string) => {
      const res = await postRpc(page.request, 'hr/self/leave/submit', staff.token, slug, {
        startOn: date,
        endOn: date,
        kind: 'annual_leave',
        days: '1',
        reason,
      });
      expect(res.status, `leave submit ${reason} failed: ${res.text}`).toBe(200);
      return (res.json as { json: { requestId: string } }).json.requestId;
    };
    leaveApproveId = await submitLeave(addDaysIso(todayVn, 7), 'Nghỉ phép duyệt lạc quan S30');
    leaveRejectId = await submitLeave(
      addDaysIso(todayVn, 9),
      'Nghỉ phép từ chối giảm chuyển động S30',
    );
  });

  await test.step('1. Normal motion: Tabs, Sheet dialog and Popover on /hr/my; Tabs and DisclosureCard on /hr/payroll settle and close cleanly', async () => {
    const { ctx, mgrPage } = await openMgrPage('no-preference');
    try {
      await mgrPage.goto(`/${slug}/hr/my`);
      await expect(mgrPage.getByTestId('hr-team-manager-console-panel')).toBeVisible();
      await exerciseHrMyPrimitives(mgrPage, 'normal motion');
    } finally {
      await ctx.close();
    }

    await page.goto(`/${slug}/hr/payroll`);
    await exerciseHrPayrollPrimitives(page, 'normal motion');
  });

  await test.step('2. Normal motion: single L1 approve is optimistic (row and KPI update before the server answers), shows a toast and persists across page.reload()', async () => {
    const { ctx, mgrPage } = await openMgrPage('no-preference');
    try {
      await mgrPage.goto(`/${slug}/hr/my`);
      const panel = mgrPage.getByTestId('hr-team-manager-console-panel');
      await expect(panel).toBeVisible();
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('2');
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveApproveId}`),
      ).toBeVisible();

      const hold = await holdBatchDecide(mgrPage);
      try {
        await panel.getByTestId(`hr-team-manager-console-approve-${leaveApproveId}`).click();
        await hold.seen;
        // The server has not answered yet: the queue and KPI already show the decision.
        await expect(
          panel.getByTestId(`hr-team-manager-console-row-${leaveApproveId}`),
        ).toHaveCount(0);
        await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('1');
        await expect(
          panel.getByTestId(`hr-team-manager-console-row-${leaveRejectId}`),
        ).toBeVisible();
        hold.release();
      } finally {
        hold.release();
        await hold.dispose();
      }

      await expect(
        mgrPage.locator('[data-toast]').filter({ hasText: 'Đã duyệt thành công 1 đơn.' }),
      ).toBeVisible();

      await mgrPage.reload();
      await expect(panel).toBeVisible();
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('1');
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveApproveId}`)).toHaveCount(
        0,
      );
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveRejectId}`)).toBeVisible();
    } finally {
      await ctx.close();
    }

    const rows = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.leave_request WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: leaveApproveId },
    );
    expect(rows[0]?.status).toBe('pending_final');
  });

  await test.step('3. Reduced motion: primitives settle with no stuck opacity, and a single L1 reject is optimistic, toasts and persists across page.reload()', async () => {
    const { ctx, mgrPage } = await openMgrPage('reduce');
    try {
      expect(
        await mgrPage.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
      ).toBe(true);
      await mgrPage.goto(`/${slug}/hr/my`);
      const panel = mgrPage.getByTestId('hr-team-manager-console-panel');
      await expect(panel).toBeVisible();
      await exerciseHrMyPrimitives(mgrPage, 'reduced motion');

      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('1');
      await panel.getByTestId(`hr-team-manager-console-reject-${leaveRejectId}`).click();
      const reasonBox = panel.getByTestId(`hr-team-manager-console-reject-box-${leaveRejectId}`);
      await expectSettledVisible(reasonBox, 'reduced motion inline reject box');
      await panel
        .getByTestId(`hr-team-manager-console-reject-reason-${leaveRejectId}`)
        .fill('Trùng lịch kiểm kê S30');

      const hold = await holdBatchDecide(mgrPage);
      try {
        await panel.getByTestId(`hr-team-manager-console-reject-confirm-${leaveRejectId}`).click();
        await hold.seen;
        await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveRejectId}`)).toHaveCount(
          0,
        );
        await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('0');
        hold.release();
      } finally {
        hold.release();
        await hold.dispose();
      }

      const toast = mgrPage.locator('[data-toast]').filter({ hasText: 'Đã từ chối 1 đơn.' });
      await expect(toast).toBeVisible();
      await expectSettledVisible(toast, 'reduced motion success toast');

      await mgrPage.reload();
      await expect(panel).toBeVisible();
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('0');
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveRejectId}`)).toHaveCount(
        0,
      );
    } finally {
      await ctx.close();
    }

    const rows = sql<{ status: string; decision_note: string | null }>(
      `SELECT status, decision_note FROM ludy_hr.leave_request WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: leaveRejectId },
    );
    expect(rows[0]).toEqual({
      status: 'rejected',
      decision_note: 'Trùng lịch kiểm kê S30',
    });

    await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
      await page.goto(`/${slug}/hr/payroll`);
      await exerciseHrPayrollPrimitives(page, 'reduced motion');
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });

  await test.step('4. Desktop (1440x900) & mobile (375x812) WCAG 2.2 AA, zero sideways overflow and >= 44x44px touch targets on /hr/my and /hr/payroll', async () => {
    const { ctx, mgrPage } = await openMgrPage('no-preference');
    try {
      await mgrPage.goto(`/${slug}/hr/my`);
      await expect(mgrPage.getByTestId('hr-team-manager-console-panel')).toBeVisible();
      expect(await scanA11y(mgrPage, 'hr-my-tabs', 'desktop 1440px /hr/my')).toEqual([]);

      await mgrPage.setViewportSize({ width: 375, height: 812 });
      await expect(mgrPage.getByTestId('hr-team-manager-console-panel')).toBeVisible();
      await assertMinTouchTargets(
        mgrPage.getByTestId('hr-my-tabs').getByRole('tab'),
        'mobile 375px /hr/my tabs',
        4,
      );
      await assertMinTouchTargets(
        mgrPage
          .getByTestId('hr-team-manager-console-panel')
          .locator('button:visible, select:visible, input:visible'),
        'mobile 375px /hr/my L1 Team Manager Console',
        1,
      );
      expect(await scanA11y(mgrPage, 'hr-my-tabs', 'mobile 375px /hr/my')).toEqual([]);
    } finally {
      await ctx.close();
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/${slug}/hr/payroll`);
    await expect(page.getByTestId('hr-payroll-tabs')).toBeVisible();
    await expect(page.getByTestId('hr-payroll-analytics-disclosure')).toBeVisible();
    expect(await scanA11y(page, 'hr-payroll-tabs', 'desktop 1440px /hr/payroll')).toEqual([]);

    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.getByTestId('hr-payroll-tabs')).toBeVisible();
    await assertMinTouchTargets(
      page.getByTestId('hr-payroll-tabs').getByRole('tab'),
      'mobile 375px /hr/payroll tabs',
      2,
    );
    await assertMinTouchTargets(
      page.locator(
        '[data-testid="hr-payroll-analytics-disclosure"] > [aria-controls], [data-testid="hr-payroll-planning-disclosure"] > [aria-controls]',
      ),
      'mobile 375px /hr/payroll disclosure triggers',
      2,
    );
    expect(await scanA11y(page, 'hr-payroll-tabs', 'mobile 375px /hr/payroll')).toEqual([]);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  expect(pageErrors).toEqual([]);
});
