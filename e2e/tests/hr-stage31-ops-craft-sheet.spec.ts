// SPDX-License-Identifier: AGPL-3.0-only
// Stage 31 (S31-3, #9373): End-to-end Playwright, reduced-motion, and WCAG 2.2 AA verification
// for Stage 31 (S31-1 #9371, S31-2 #9372) and permanent regression protection for #9271 Add Employee
// and Bulk Import/Export <Sheet> flows on /hr/employees and /hr/attendance.
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const ORG_NAME = 'Công ty Stage 31 Vận Hành';
const DEPT_NAME = 'Phòng Vận hành S31';

const LEAVE_APPROVE_FINAL_PATH = '/api/rpc/hr/leaveRequests/approveFinal';
const APPROVAL_BATCH_DECIDE_PATH = '/api/rpc/hr/approvals/batchDecide';
const CORRECTION_APPROVE_FINAL_PATH = '/api/rpc/hr/attendance/corrections/approveFinal';

const TOUCH_CONTROL_SELECTOR =
  'button:visible:not([role="checkbox"]), select:visible, a:visible, [role="tab"]:visible, [role="radio"]:visible, input:visible:not([type="checkbox"]):not([aria-hidden="true"]):not(.sr-only)';

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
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
  consoleErrors: string[];
  label: string;
}): Promise<{ token: string }> {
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
    memberPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        opts.consoleErrors.push(`${opts.label}Page: ${msg.text()}`);
      }
    });
    await signInNewUser(memberPage, opts.email);
    const token = await requireAccessToken(memberPage);
    const acceptRes = await postRpc(memberPage.request, 'invites/accept', token, null, {
      token: inviteToken,
    });
    expect(acceptRes.status, `invites/accept ${opts.label} failed: ${acceptRes.text}`).toBe(200);
    return { token };
  } finally {
    await ctx.close();
  }
}

async function effectiveOpacity(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    let opacity = 1;
    for (let node: Element | null = el; node; node = node.parentElement) {
      opacity *= Number.parseFloat(getComputedStyle(node).opacity || '1');
    }
    return opacity;
  });
}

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
      message: `${label} must settle at full opacity (> 0.99)`,
      timeout: 5_000,
    })
    .toBeGreaterThan(0.99);
}

async function holdRpc(
  page: Page,
  rpcPath: string,
): Promise<{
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
  const continuations: Array<Promise<void>> = [];
  const handler = async (route: Route) => {
    markSeen();
    await gate;
    const p = route.continue().catch(() => undefined);
    continuations.push(p);
    await p;
  };
  await page.route(`**${rpcPath}`, handler);
  return {
    release,
    seen,
    dispose: async () => {
      release();
      await Promise.allSettled(continuations);
      await page.unroute(`**${rpcPath}`, handler);
    },
  };
}

async function assertZeroDocumentOverflow(page: Page, label: string): Promise<void> {
  const widths = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    widths.docScroll,
    `${label}: document must not overflow sideways (${widths.docScroll}px in ${widths.innerWidth}px)`,
  ).toBeLessThanOrEqual(widths.innerWidth + 1);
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

async function scanA11y(page: Page, includeSelector: string, label: string): Promise<string[]> {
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
  await page.evaluate(async (selector) => {
    const el = document.querySelector(selector);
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
  }, includeSelector);

  const scan = await new AxeBuilder({ page })
    .include(includeSelector)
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

function pendingCorrectionsKpiValue(page: Page): Locator {
  return page
    .getByTestId('hr-attendance-stat-strip')
    .locator('[data-slot="stat-card"]')
    .filter({ hasText: 'Giải trình chờ duyệt' })
    .locator('span.tabular-nums')
    .first();
}

async function exerciseStage31Primitives(
  page: Page,
  slug: string,
  modeLabel: string,
): Promise<void> {
  await page.goto(`/${slug}/hr/employees`);
  await expect(page.getByTestId('hr-employees-tabs')).toBeVisible();

  const actionFeedPanel = page.getByTestId('hr-action-feed-panel');
  await actionFeedPanel.scrollIntoViewIfNeeded();
  await expect(actionFeedPanel.getByTestId('hr-action-feed-filters')).toBeVisible();
  await actionFeedPanel.getByTestId('hr-action-feed-filter-urgent').click();
  await expect(actionFeedPanel.getByTestId('hr-action-feed-filter-urgent')).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await actionFeedPanel.getByTestId('hr-action-feed-filter-all').click();
  await expect(actionFeedPanel.getByTestId('hr-action-feed-filter-all')).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expectSettledVisible(actionFeedPanel, `${modeLabel} /hr/employees action feed`);

  const conversionPanel = page.getByTestId('hr-contract-conversion-hub-panel');
  await conversionPanel.scrollIntoViewIfNeeded();
  await expect(conversionPanel.getByTestId('hr-contract-conversion-filters')).toBeVisible();
  await conversionPanel.getByTestId('hr-contract-conversion-filter-probation').click();
  await expect(
    conversionPanel.getByTestId('hr-contract-conversion-filter-probation'),
  ).toHaveAttribute('aria-checked', 'true');
  await conversionPanel.getByTestId('hr-contract-conversion-filter-all').click();
  await expect(conversionPanel.getByTestId('hr-contract-conversion-filter-all')).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expectSettledVisible(conversionPanel, `${modeLabel} /hr/employees conversion hub`);

  await page.getByTestId('hr-employee-new').click();
  const addSheet = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
  await expectSettledVisible(addSheet, `${modeLabel} Add Employee Sheet`);
  await page.keyboard.press('Escape');
  await expect(addSheet, `${modeLabel} Add Employee Sheet must close cleanly`).toBeHidden();

  await page.getByTestId('hr-employee-bulk').click();
  const bulkSheet = page.locator(
    '[data-slot="sheet-content"][data-testid="hr-employee-bulk-modal"]',
  );
  await expectSettledVisible(bulkSheet, `${modeLabel} Bulk Import/Export Sheet`);
  await bulkSheet.getByTestId('hr-bulk-tab-export').click();
  await expect(bulkSheet.getByTestId('hr-bulk-tab-export')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await bulkSheet.getByTestId('hr-bulk-tab-import').click();
  await expect(bulkSheet.getByTestId('hr-bulk-tab-import')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect(bulkSheet, `${modeLabel} Bulk Sheet must close cleanly`).toBeHidden();

  await page.goto(`/${slug}/hr/attendance`);
  await expect(page.getByTestId('hr-attendance-tabs')).toBeVisible();
  await expectSettledVisible(
    page.locator('#hr-attendance-tabpanel-attendance'),
    `${modeLabel} /hr/attendance attendance tabpanel`,
  );

  await page.getByTestId('hr-attendance-tab-shifts').click();
  await expect(page.getByTestId('hr-attendance-tab-shifts')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectSettledVisible(
    page.locator('#hr-attendance-tabpanel-shifts'),
    `${modeLabel} /hr/attendance shifts tabpanel`,
  );
  const shiftsGridContainer = page
    .locator('#hr-attendance-tabpanel-shifts [data-slot="table-container"]')
    .filter({ has: page.getByTestId('hr-shifts-grid') });
  await expect(shiftsGridContainer).toBeVisible();
  await expect(shiftsGridContainer).toHaveAttribute('tabindex', '0');
  await expect(shiftsGridContainer).toHaveAttribute('role', 'group');
  await expect(shiftsGridContainer).toHaveAttribute(
    'aria-label',
    'Lưới phân ca theo tuần cuộn ngang',
  );
  await shiftsGridContainer.focus();
  await expect(shiftsGridContainer).toBeFocused();
  await page.keyboard.press('ArrowRight');

  await page.getByTestId('hr-attendance-tab-approvals').click();
  await expect(page.getByTestId('hr-attendance-tab-approvals')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectSettledVisible(
    page.locator('#hr-attendance-tabpanel-approvals'),
    `${modeLabel} /hr/attendance approvals tabpanel`,
  );

  await page.getByTestId('hr-attendance-tab-timesheet').click();
  await expect(page.getByTestId('hr-attendance-tab-timesheet')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectSettledVisible(
    page.locator('#hr-attendance-tabpanel-timesheet'),
    `${modeLabel} /hr/attendance timesheet tabpanel`,
  );

  // Navigate away then arrive directly via #hr-attendance-tabpanel-approvals hash.
  await page.goto(`/${slug}/hr/employees`);
  await page.goto(`/${slug}/hr/attendance#hr-attendance-tabpanel-approvals`);
  await expect(page.getByTestId('hr-attendance-tab-approvals')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expectSettledVisible(
    page.locator('#hr-attendance-tabpanel-approvals'),
    `${modeLabel} /hr/attendance hash arrival approvals tabpanel`,
  );
}

test('Stage 31 (S31-3, #9373): #9271 Add Employee & Bulk Sheets, optimistic /hr/employees and /hr/attendance queues, reduced motion and desktop/375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(`ownerPage: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`ownerPage: ${msg.text()}`);
  });

  const ownerEmail = newEmail('hr-s31-owner');
  const mgrEmail = newEmail('hr-s31-mgr');
  const staffEmail = newEmail('hr-s31-staff');
  const newEmpName = 'Đặng Thị Hạnh S31';

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, ORG_NAME);
  const origin = new URL(page.url()).origin;

  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();
  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let leaveQueueId = '';
  let leaveHubId = '';
  let corrId = '';

  await test.step('0. Seed isolated org with department, L1 manager, probation staff, shift assignment, leave requests, and attendance correction', async () => {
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
      consoleErrors,
      label: 'mgr',
    });
    const staff = await inviteAndAcceptMember({
      browser,
      origin,
      ownerRequest: page.request,
      ownerToken,
      slug,
      email: staffEmail,
      pageErrors,
      consoleErrors,
      label: 'staff',
    });

    const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
    expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
    const members = (
      orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
    ).json.members;
    const mgrUserId = members.find((m) => m.email === mgrEmail)?.userId ?? '';
    const staffUserId = members.find((m) => m.email === staffEmail)?.userId ?? '';
    expect(mgrUserId).not.toBe('');
    expect(staffUserId).not.toBe('');

    const addDept = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: DEPT_NAME,
      code: 'VH31',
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

    const addMgr = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: 'Nguyễn Quản Lý S31',
      departmentId: deptId,
      jobTitle: 'Trưởng phòng Vận hành',
      employment: {
        effectiveFrom: `${priorYear}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '25000000',
        payFunction: 'admin',
      },
    });
    expect(addMgr.status, `employees/add mgr failed: ${addMgr.text}`).toBe(200);
    const mgrEmpId = (addMgr.json as { json: { employeeId: string } }).json.employeeId;
    const linkMgr = await postRpc(
      page.request,
      'hr/payroll/employees/linkMember',
      ownerToken,
      slug,
      { employeeId: mgrEmpId, userId: mgrUserId },
    );
    expect(linkMgr.status, `linkMember mgr failed: ${linkMgr.text}`).toBe(200);

    const addStaff = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: 'Trần Thị Nhân Viên S31',
      departmentId: deptId,
      jobTitle: 'Chuyên viên Vận hành',
      employment: {
        effectiveFrom: addDaysIso(todayVn, -44),
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        fixedTermSequence: 1,
        probationRoleTier: 'college_or_above',
        probationEndOn: addDaysIso(todayVn, 5),
        probationWage: '16000000',
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });
    expect(addStaff.status, `employees/add staff failed: ${addStaff.text}`).toBe(200);
    const staffEmpId = (addStaff.json as { json: { employeeId: string } }).json.employeeId;
    const linkStaff = await postRpc(
      page.request,
      'hr/payroll/employees/linkMember',
      ownerToken,
      slug,
      { employeeId: staffEmpId, userId: staffUserId },
    );
    expect(linkStaff.status, `linkMember staff failed: ${linkStaff.text}`).toBe(200);

    const seedShifts = await postRpc(
      page.request,
      'hr/shifts/templates/seedDefaults',
      ownerToken,
      slug,
      {},
    );
    expect(seedShifts.status, `seedDefaults failed: ${seedShifts.text}`).toBe(200);
    const tplId = (seedShifts.json as { json: { templates: Array<{ id: string }> } }).json
      .templates[0]?.id;
    expect(tplId).toBeTruthy();

    const assignStaff = await postRpc(
      page.request,
      'hr/shifts/assignments/upsert',
      ownerToken,
      slug,
      {
        employeeId: staffEmpId,
        shiftTemplateId: tplId,
        workDate: todayVn,
      },
    );
    expect(assignStaff.status, `assign staff shift failed: ${assignStaff.text}`).toBe(200);

    const leaveQueueRes = await postRpc(page.request, 'hr/self/leave/submit', staff.token, slug, {
      startOn: addDaysIso(todayVn, 7),
      endOn: addDaysIso(todayVn, 7),
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ phép hàng đợi nhân viên S31',
    });
    expect(leaveQueueRes.status, `leaveQueue submit failed: ${leaveQueueRes.text}`).toBe(200);
    leaveQueueId = (leaveQueueRes.json as { json: { requestId: string } }).json.requestId;

    const leaveHubRes = await postRpc(page.request, 'hr/self/leave/submit', staff.token, slug, {
      startOn: addDaysIso(todayVn, 12),
      endOn: addDaysIso(todayVn, 12),
      kind: 'annual_leave',
      days: '1',
      reason: 'Nghỉ phép hộp duyệt nhanh S31',
    });
    expect(leaveHubRes.status, `leaveHub submit failed: ${leaveHubRes.text}`).toBe(200);
    leaveHubId = (leaveHubRes.json as { json: { requestId: string } }).json.requestId;

    const approveHubL1 = await postRpc(
      page.request,
      'hr/leaveRequests/approveL1',
      mgr.token,
      slug,
      { requestId: leaveHubId },
    );
    expect(approveHubL1.status, `leaveHub approveL1 failed: ${approveHubL1.text}`).toBe(200);

    const corrRes = await postRpc(
      page.request,
      'hr/self/attendance/corrections/submit',
      staff.token,
      slug,
      {
        attendanceDate: todayVn,
        kind: 'time_adjustment',
        requestedCheckIn: `${todayVn}T08:30:00+07:00`,
        requestedCheckOut: `${todayVn}T17:30:00+07:00`,
        reason: 'Điều chỉnh giờ vào ra ca S31',
      },
    );
    expect(corrRes.status, `correction submit failed: ${corrRes.text}`).toBe(200);
    corrId = (corrRes.json as { json: { requestId: string } }).json.requestId;

    const approveCorrL1 = await postRpc(
      page.request,
      'hr/attendance/corrections/approveL1',
      mgr.token,
      slug,
      { requestId: corrId },
    );
    expect(approveCorrL1.status, `correction approveL1 failed: ${approveCorrL1.text}`).toBe(200);
  });

  await test.step('1. #9271 Add Employee & Bulk <Sheet> on /hr/employees: no tab jump, focus #hr-add-name, Escape close, submit -> directory above operational panels & reload persistence', async () => {
    await page.goto(`/${slug}/hr/employees`);
    await expect(page.getByTestId('hr-employees-tabs')).toBeVisible();

    await page.getByTestId('hr-employees-tab-settings').click();
    await expect(page.getByTestId('hr-employees-tab-settings')).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await page.getByTestId('hr-employee-new').click();
    const addSheet = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
    await expect(addSheet).toHaveAttribute('data-side', 'right');
    await expectSettledVisible(addSheet, 'Add Employee Sheet');
    await expect(page.getByTestId('hr-employees-tab-settings')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('#hr-add-name')).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(addSheet).toBeHidden();
    await expect(page.getByTestId('hr-employees-tab-settings')).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await page.getByTestId('hr-employee-new').click();
    await expectSettledVisible(addSheet, 'Add Employee Sheet reopen');
    await page.locator('#hr-add-name').fill(newEmpName);
    await page.locator('#hr-add-wage').fill('19500000');
    await addSheet.getByTestId('hr-employee-save').click();

    await expect(
      page.locator('[data-toast]').filter({ hasText: `Đã thêm nhân viên ${newEmpName}.` }),
    ).toBeVisible();
    await expect(addSheet).toBeHidden();
    await expect(page.getByTestId('hr-employees-tab-directory')).toHaveAttribute(
      'aria-selected',
      'true',
    );

    const newEmployeeRow = page.getByTestId('hr-employee-row').filter({ hasText: newEmpName });
    await expect(newEmployeeRow).toBeVisible();

    const actionFeedPanel = page.getByTestId('hr-action-feed-panel');
    const conversionPanel = page.getByTestId('hr-contract-conversion-hub-panel');
    await expect(actionFeedPanel).toBeAttached();
    await expect(conversionPanel).toBeAttached();

    const [rowBox, feedBox, conversionBox] = await Promise.all([
      newEmployeeRow.boundingBox(),
      actionFeedPanel.boundingBox(),
      conversionPanel.boundingBox(),
    ]);
    expect(rowBox, 'New employee row bounding box should exist').not.toBeNull();
    expect(feedBox, 'Action feed panel bounding box should exist').not.toBeNull();
    expect(conversionBox, 'Conversion hub panel bounding box should exist').not.toBeNull();
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(feedBox!.y);
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(conversionBox!.y);

    await page.reload();
    await expect(
      page.getByTestId('hr-employee-row').filter({ hasText: newEmpName }),
    ).toBeVisible();

    await page.getByTestId('hr-employee-bulk').click();
    const bulkSheet = page.locator(
      '[data-slot="sheet-content"][data-testid="hr-employee-bulk-modal"]',
    );
    await expect(bulkSheet).toHaveAttribute('data-side', 'right');
    await expectSettledVisible(bulkSheet, 'Bulk Import/Export Sheet');
    await page.keyboard.press('Escape');
    await expect(bulkSheet).toBeHidden();
  });

  await test.step('2. Optimistic operational approvals + toast() + reload & DB persistence across /hr/employees and /hr/attendance', async () => {
    // 2a. /hr/employees Approvals (LeaveApprovalQueue)
    await page.getByTestId('hr-employees-tab-approvals').click();
    const leaveQueue = page.getByTestId('hr-leave-queue');
    await expect(leaveQueue).toBeVisible();
    await leaveQueue.getByTestId('hr-leave-queue-filter').selectOption('pending_l1');
    const leaveRow = leaveQueue.locator(`[data-peek-row="${leaveQueueId}"]`);
    await expect(leaveRow).toBeVisible();

    const holdLeave = await holdRpc(page, LEAVE_APPROVE_FINAL_PATH);
    try {
      await leaveRow.getByTestId('hr-leave-queue-approve-final').click();
      await holdLeave.seen;
      await expect(leaveQueue.locator(`[data-peek-row="${leaveQueueId}"]`)).toHaveCount(0);
      holdLeave.release();
    } finally {
      holdLeave.release();
      await holdLeave.dispose();
    }

    await expect(
      page.locator('[data-toast]').filter({ hasText: 'Đã duyệt chốt đơn nghỉ phép.' }),
    ).toBeVisible();

    await page.reload();
    await page.getByTestId('hr-employees-tab-approvals').click();
    const reloadedLeaveRow = page
      .getByTestId('hr-leave-queue')
      .locator(`[data-peek-row="${leaveQueueId}"]`);
    await expect(reloadedLeaveRow).toBeVisible();
    await expect(reloadedLeaveRow).toContainText('Đã duyệt');
    await expect(reloadedLeaveRow.getByTestId('hr-leave-queue-approve-final')).toHaveCount(0);

    const leaveQueueDb = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.leave_request WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: leaveQueueId },
    );
    expect(leaveQueueDb[0]?.status).toBe('approved');

    // 2b. /hr/attendance Approvals (HrApprovalHubPanel)
    await page.goto(`/${slug}/hr/attendance#hr-attendance-tabpanel-approvals`);
    const hubPanel = page.getByTestId('hr-approval-hub-panel');
    await expect(hubPanel).toBeVisible();
    await expect(hubPanel.getByText('Tổng 2')).toBeVisible();
    await expect(hubPanel.getByTestId(`hr-hub-row-leave_request-${leaveHubId}`)).toBeVisible();
    await expect(
      hubPanel.getByTestId(`hr-hub-row-attendance_correction-${corrId}`),
    ).toBeVisible();

    const holdHub = await holdRpc(page, APPROVAL_BATCH_DECIDE_PATH);
    try {
      await hubPanel.getByTestId(`hr-hub-approve-${leaveHubId}`).click();
      await holdHub.seen;
      await expect(hubPanel.getByTestId(`hr-hub-row-leave_request-${leaveHubId}`)).toHaveCount(0);
      await expect(hubPanel.getByText('Tổng 1')).toBeVisible();
      await expect(
        hubPanel.getByTestId(`hr-hub-row-attendance_correction-${corrId}`),
      ).toBeVisible();
      holdHub.release();
    } finally {
      holdHub.release();
      await holdHub.dispose();
    }

    await expect(
      page.locator('[data-toast]').filter({ hasText: 'Đã duyệt thành công 1 đơn vận hành.' }),
    ).toBeVisible();

    await page.reload();
    await expect(hubPanel).toBeVisible();
    await expect(hubPanel.getByText('Tổng 1')).toBeVisible();
    await expect(hubPanel.getByTestId(`hr-hub-row-leave_request-${leaveHubId}`)).toHaveCount(0);

    const leaveHubDb = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.leave_request WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: leaveHubId },
    );
    expect(leaveHubDb[0]?.status).toBe('approved');

    // 2c. /hr/attendance Corrections (HrAttendanceCorrectionsQueuePanel + KPI StatCard)
    await page.getByTestId('hr-attendance-tab-attendance').click();
    const correctionsCard = page.getByTestId('hr-attendance-corrections-card');
    await expect(correctionsCard).toBeVisible();
    await expect(pendingCorrectionsKpiValue(page)).toHaveText('1');

    await correctionsCard
      .getByTestId('hr-attendance-corrections-filter')
      .selectOption('pending_final');
    const corrRow = correctionsCard.getByTestId('hr-attendance-correction-row');
    await expect(corrRow).toHaveCount(1);

    const holdCorr = await holdRpc(page, CORRECTION_APPROVE_FINAL_PATH);
    try {
      await corrRow.getByTestId('hr-attendance-corr-approve-final').click();
      await holdCorr.seen;
      await expect(correctionsCard.getByTestId('hr-attendance-correction-row')).toHaveCount(0);
      await expect(pendingCorrectionsKpiValue(page)).toHaveText('0');
      holdCorr.release();
    } finally {
      holdCorr.release();
      await holdCorr.dispose();
    }

    await expect(
      page
        .locator('[data-toast]')
        .filter({ hasText: 'Đã duyệt chính thức và cập nhật bảng công.' }),
    ).toBeVisible();

    await page.reload();
    await expect(pendingCorrectionsKpiValue(page)).toHaveText('0');
    const reloadedCorrRow = correctionsCard
      .getByTestId('hr-attendance-correction-row')
      .filter({ hasText: 'Điều chỉnh giờ vào ra ca S31' });
    await expect(reloadedCorrRow).toBeVisible();
    await expect(reloadedCorrRow).toContainText('Đã duyệt');
    await expect(reloadedCorrRow.getByTestId('hr-attendance-corr-approve-final')).toHaveCount(0);

    const corrDb = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.attendance_correction_request WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: corrId },
    );
    expect(corrDb[0]?.status).toBe('approved');
  });

  await test.step('3. Motion primitives under both normal motion and prefers-reduced-motion: reduce', async () => {
    await exerciseStage31Primitives(page, slug, 'normal motion');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
      expect(
        await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
      ).toBe(true);
      await exerciseStage31Primitives(page, slug, 'reduced motion');
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });

  await test.step('4. Desktop (1440x900) & Mobile (375x812) WCAG 2.2 AA, zero sideways overflow, and >= 44x44px mobile touch targets', async () => {
    // Desktop 1440x900
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/${slug}/hr/employees`);
    await expect(page.getByTestId('hr-employees-tabs')).toBeVisible();
    expect(
      await scanA11y(page, '[data-slot="page-canvas"]', 'desktop 1440px /hr/employees'),
    ).toEqual([]);

    await page.getByTestId('hr-employee-new').click();
    const addSheet = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
    await expectSettledVisible(addSheet, 'desktop 1440px Add Employee Sheet');
    expect(
      await scanA11y(page, '[data-testid="hr-employee-form"]', 'desktop 1440px Add Employee Sheet'),
    ).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(addSheet).toBeHidden();

    await page.getByTestId('hr-employee-bulk').click();
    const bulkSheet = page.locator(
      '[data-slot="sheet-content"][data-testid="hr-employee-bulk-modal"]',
    );
    await expectSettledVisible(bulkSheet, 'desktop 1440px Bulk Sheet');
    expect(
      await scanA11y(
        page,
        '[data-testid="hr-employee-bulk-modal"]',
        'desktop 1440px Bulk Sheet',
      ),
    ).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(bulkSheet).toBeHidden();

    await page.goto(`/${slug}/hr/attendance`);
    for (const tab of ['attendance', 'shifts', 'approvals', 'timesheet'] as const) {
      await page.getByTestId(`hr-attendance-tab-${tab}`).click();
      await expectSettledVisible(
        page.locator(`#hr-attendance-tabpanel-${tab}`),
        `desktop 1440px /hr/attendance ${tab}`,
      );
      if (tab === 'shifts') {
        await expect(page.getByTestId('hr-shifts-grid')).toBeVisible();
      }
      expect(
        await scanA11y(page, '[data-slot="page-canvas"]', `desktop 1440px /hr/attendance ${tab}`),
      ).toEqual([]);
    }

    // Mobile 375x812
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/${slug}/hr/employees`);
    await expect(page.getByTestId('hr-employees-tabs')).toBeVisible();
    await assertZeroDocumentOverflow(page, 'mobile 375px /hr/employees');
    await assertMinTouchTargets(
      page.getByTestId('hr-employees-tabs').getByRole('tab'),
      'mobile 375px /hr/employees tabs',
      4,
    );
    await assertMinTouchTargets(
      page.locator(
        '[data-testid="hr-employee-new"], [data-testid="hr-employee-bulk"]',
      ),
      'mobile 375px /hr/employees header actions',
      2,
    );
    await assertMinTouchTargets(
      page.getByTestId('hr-employees-table-card').locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px /hr/employees directory table card',
      3,
    );
    expect(
      await scanA11y(page, '[data-slot="page-canvas"]', 'mobile 375px /hr/employees'),
    ).toEqual([]);

    await page.getByTestId('hr-employee-new').click();
    await expectSettledVisible(addSheet, 'mobile 375px Add Employee Sheet');
    const addSheetOverflow = await addSheet
      .locator('[data-slot="sheet-body"]')
      .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(
      addSheetOverflow.scroll,
      `mobile 375px Add Employee Sheet body must not overflow sideways (${addSheetOverflow.scroll}px in ${addSheetOverflow.client}px)`,
    ).toBeLessThanOrEqual(addSheetOverflow.client + 1);
    await assertMinTouchTargets(
      addSheet.locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px Add Employee Sheet',
      10,
    );
    expect(
      await scanA11y(page, '[data-testid="hr-employee-form"]', 'mobile 375px Add Employee Sheet'),
    ).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(addSheet).toBeHidden();

    await page.getByTestId('hr-employee-bulk').click();
    await expectSettledVisible(bulkSheet, 'mobile 375px Bulk Sheet');
    const bulkSheetOverflow = await bulkSheet
      .locator('[data-slot="sheet-body"]')
      .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    expect(
      bulkSheetOverflow.scroll,
      `mobile 375px Bulk Sheet body must not overflow sideways (${bulkSheetOverflow.scroll}px in ${bulkSheetOverflow.client}px)`,
    ).toBeLessThanOrEqual(bulkSheetOverflow.client + 1);
    await assertMinTouchTargets(
      bulkSheet.locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px Bulk Sheet',
      5,
    );
    expect(
      await scanA11y(
        page,
        '[data-testid="hr-employee-bulk-modal"]',
        'mobile 375px Bulk Sheet',
      ),
    ).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(bulkSheet).toBeHidden();

    await page.goto(`/${slug}/hr/attendance`);
    await expect(page.getByTestId('hr-attendance-tabs')).toBeVisible();
    await assertMinTouchTargets(
      page.getByTestId('hr-attendance-tabs').getByRole('tab'),
      'mobile 375px /hr/attendance tabs',
      4,
    );

    for (const tab of ['attendance', 'shifts', 'approvals', 'timesheet'] as const) {
      await page.getByTestId(`hr-attendance-tab-${tab}`).click();
      const tabPanel = page.locator(`#hr-attendance-tabpanel-${tab}`);
      await expectSettledVisible(tabPanel, `mobile 375px /hr/attendance ${tab}`);
      if (tab === 'shifts') {
        await expect(page.getByTestId('hr-shifts-grid')).toBeVisible();
        const mobileGridContainer = page
          .locator('#hr-attendance-tabpanel-shifts [data-slot="table-container"]')
          .filter({ has: page.getByTestId('hr-shifts-grid') });
        await mobileGridContainer.focus();
        await expect(mobileGridContainer).toBeFocused();
        await page.keyboard.press('ArrowRight');
        await expect
          .poll(() => mobileGridContainer.evaluate((el) => el.scrollLeft), {
            message: 'hr-shifts-grid should scroll horizontally on ArrowRight at 375px',
          })
          .toBeGreaterThan(0);
      }
      await assertZeroDocumentOverflow(page, `mobile 375px /hr/attendance ${tab}`);
      await assertMinTouchTargets(
        tabPanel.locator(TOUCH_CONTROL_SELECTOR),
        `mobile 375px /hr/attendance ${tab}`,
        2,
      );
      expect(
        await scanA11y(page, '[data-slot="page-canvas"]', `mobile 375px /hr/attendance ${tab}`),
      ).toEqual([]);
    }

    await page.setViewportSize({ width: 1440, height: 900 });
  });

  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});
