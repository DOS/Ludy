// SPDX-License-Identifier: AGPL-3.0-only
// Stage 29 (S29-3, #9078): End-to-end Playwright suite for L1 Team Manager Console on /hr/my
// (S29-1 #9076, S29-2 #9077): isolated Dept A & Dept B + non-manager RBAC hiding (403 on cross-dept RPC),
// 14-day coverage risk strip & day filter, clean-group batch approve + single reject/approve persistence
// across page.reload(), zero-PII Ly coverage advisor + audit_event verification, and Desktop (1440x900)
// & Mobile (375x812) WCAG 2.2 AA accessibility + >= 44x44px touch target + zero overflow audit.
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const RAW_CCCD_A1 = '079095001234';
const RAW_TAX_A1 = '8012349001';
const RAW_BHXH_A1 = '7920129001';
const RAW_BANK_A1 = '19038888999001';
const RAW_PHONE_A1 = '0900000001';

const DEPT_A_NAME = 'Phòng Kinh doanh S29';
const DEPT_B_NAME = 'Phòng Kế toán S29';
const ORG_NAME = 'Công ty Stage 29 Điều Phối Nhóm';

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
}

function expectedEmployeeCode(employeeId: string): string {
  const hex = employeeId.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return `NV-${hex.length >= 8 ? hex.slice(-8) : hex}`;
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

function errorCodeOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.code === 'string') return record.code;
  if (record.json && typeof record.json === 'object') {
    const nested = (record.json as Record<string, unknown>).code;
    if (typeof nested === 'string') return nested;
  }
  return null;
}

function assertZeroForbiddenTerms(
  serialized: string,
  forbiddenTerms: readonly string[],
  label: string,
): void {
  const normalized = serialized.replace(/\u00A0/g, ' ').toLowerCase();
  for (const term of forbiddenTerms) {
    const normalizedTerm = term.replace(/\u00A0/g, ' ').toLowerCase();
    expect(normalized, `${label} must not leak "${term}"`).not.toContain(normalizedTerm);
  }
}

async function assertAllConsoleControlsMinTouchTarget(
  panel: Locator,
  label: string,
  minSize = 44,
): Promise<void> {
  const controls = panel.locator('button:visible, select:visible, a:visible, input:visible');
  const count = await controls.count();
  expect(count, `${label} should render interactive console controls`).toBeGreaterThanOrEqual(8);
  for (let i = 0; i < count; i += 1) {
    const control = controls.nth(i);
    const testId = (await control.getAttribute('data-testid')) ?? `control-${i}`;
    await expect(control, `${label} ${testId} should be visible`).toBeVisible();
    const box = await control.boundingBox();
    expect(box?.height ?? 0, `${label} ${testId} height >= ${minSize}px`).toBeGreaterThanOrEqual(
      minSize,
    );
    expect(box?.width ?? 0, `${label} ${testId} width >= ${minSize}px`).toBeGreaterThanOrEqual(
      minSize,
    );
  }
}

async function scanContainerA11y(page: Page, testId: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return {
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
      elScroll: el ? el.scrollWidth : 0,
      elClient: el ? el.clientWidth : 0,
    };
  }, testId);
  if (widths.docScroll > widths.docClient + 1) {
    problems.push(
      `${label}: document overflows sideways (${widths.docScroll}px in ${widths.docClient}px)`,
    );
  }
  if (widths.elClient > 0 && widths.elScroll > widths.elClient + 1) {
    problems.push(
      `${label}: panel overflows sideways (${widths.elScroll}px in ${widths.elClient}px)`,
    );
  }
  await page.evaluate(async (id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return;
    const anims = el.getAnimations({ subtree: true });
    await Promise.allSettled(anims.map((a) => a.finished));
  }, testId);
  const scan = await new AxeBuilder({ page })
    .include(`[data-testid="${testId}"]`)
    .withTags(WCAG_TAGS)
    .analyze();
  for (const v of scan.violations.filter((x) => x.impact === 'serious' || x.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

async function inviteAndAcceptMember(opts: {
  browser: Browser;
  origin: string;
  ownerRequest: APIRequestContext;
  ownerToken: string;
  slug: string;
  email: string;
  keepOpen?: boolean;
  pageErrors: string[];
  label: string;
}): Promise<{ token: string; page: Page | null; close: () => Promise<void> }> {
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
  const memberPage = await ctx.newPage();
  memberPage.on('pageerror', (err) => opts.pageErrors.push(`${opts.label}Page: ${err.message}`));

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await ctx.close();
  };

  try {
    await signInNewUser(memberPage, opts.email);
    const token = await requireAccessToken(memberPage);
    const acceptRes = await postRpc(memberPage.request, 'invites/accept', token, null, {
      token: inviteToken,
    });
    expect(acceptRes.status, `invites/accept ${opts.label} failed: ${acceptRes.text}`).toBe(200);
    if (opts.keepOpen) {
      return { token, page: memberPage, close };
    }
    await close();
    return { token, page: null, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test('Stage 29 L1 Team Manager Console on /hr/my: Dept Isolation, Batch/Single Approvals, Zero-PII Ly Audit & Desktop/375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(`ownerPage: ${err.message}`));

  const ownerEmail = newEmail('hr-s29-owner');
  const mgrAEmail = newEmail('hr-s29-mgra');
  const mgrBEmail = newEmail('hr-s29-mgrb');
  const staffA1Email = newEmail('hr-s29-a1');
  const staffA2Email = newEmail('hr-s29-a2');
  const staffB1Email = newEmail('hr-s29-b1');

  const empMgrAName = 'Nguyễn Quản Lý A S29';
  const empA1Name = 'Trần Văn An S29';
  const empA2Name = 'Lê Thị Bình S29';
  const empA3Name = 'Hoàng Văn Cường S29';
  const empA4Name = 'Vũ Thị Đào S29';
  const empB1Name = 'Đỗ Thị Dung S29';

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, ORG_NAME);
  const origin = new URL(page.url()).origin;

  // Enroll TOTP on owner so R3 org/invite and hr/payroll/employees/* succeed
  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();
  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let todayVn = '';
  let tomorrowVn = '';
  let dayPlus2 = '';
  let dayPlus4 = '';
  let dayPlus7 = '';
  let deptAId = '';
  let deptBId = '';
  let mgrAUserId = '';
  let mgrBUserId = '';
  let staffA1UserId = '';
  let staffA2UserId = '';
  let staffB1UserId = '';

  let empMgrAId = '';
  let empA1Id = '';
  let empA2Id = '';
  let empB1Id = '';

  let leaveOverlapRiskId = '';
  let leaveCleanId = '';
  let otExceedingId = '';
  let otCleanWarningId = '';
  let corrCleanId = '';
  let swapMgrSelfId = '';
  let leaveDeptBId = '';

  let mgrAToken = '';
  let staffA1Token = '';
  let mgrAPage!: Page;
  let memberPage!: Page;
  let closeMgrACtx: () => Promise<void> = async () => {};
  let closeMemberCtx: () => Promise<void> = async () => {};

  try {
    await test.step('0. Seed isolated org, Dept A & Dept B, managers, employees, shifts, absences, YTD OT & pending L1 items', async () => {
      const tenantRows = sql<{ org_id: string }>(
        `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
        { slug },
      );
      orgId = tenantRows[0]?.org_id ?? '';
      expect(orgId).not.toBe('');

      const mgrASess = await inviteAndAcceptMember({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: mgrAEmail,
        keepOpen: true,
        pageErrors,
        label: 'mgrA',
      });
      mgrAToken = mgrASess.token;
      mgrAPage = mgrASess.page!;
      closeMgrACtx = mgrASess.close;

      const staffA1Sess = await inviteAndAcceptMember({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: staffA1Email,
        keepOpen: true,
        pageErrors,
        label: 'staffA1',
      });
      staffA1Token = staffA1Sess.token;
      memberPage = staffA1Sess.page!;
      closeMemberCtx = staffA1Sess.close;

      const mgrBSess = await inviteAndAcceptMember({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: mgrBEmail,
        pageErrors,
        label: 'mgrB',
      });
      const staffA2Sess = await inviteAndAcceptMember({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: staffA2Email,
        pageErrors,
        label: 'staffA2',
      });
      const staffB1Sess = await inviteAndAcceptMember({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: staffB1Email,
        pageErrors,
        label: 'staffB1',
      });

      const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
      const members = (
        orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;

      mgrAUserId = members.find((m) => m.email === mgrAEmail)?.userId ?? '';
      mgrBUserId = members.find((m) => m.email === mgrBEmail)?.userId ?? '';
      staffA1UserId = members.find((m) => m.email === staffA1Email)?.userId ?? '';
      staffA2UserId = members.find((m) => m.email === staffA2Email)?.userId ?? '';
      staffB1UserId = members.find((m) => m.email === staffB1Email)?.userId ?? '';
      expect(mgrAUserId).not.toBe('');
      expect(mgrBUserId).not.toBe('');
      expect(staffA1UserId).not.toBe('');
      expect(staffA2UserId).not.toBe('');
      expect(staffB1UserId).not.toBe('');

      // Compute Vietnam date anchor after browser user sign-ins so shift/leave dates match server todayVn.
      todayVn = vietnamTodayIso();
      tomorrowVn = addDaysIso(todayVn, 1);
      dayPlus2 = addDaysIso(todayVn, 2);
      dayPlus4 = addDaysIso(todayVn, 4);
      dayPlus7 = addDaysIso(todayVn, 7);
      const otYear = todayVn.slice(0, 4);
      const priorYear = Number(otYear) - 1;
      const seedMonth = ['03', '04', '05'].find((m) => m !== todayVn.slice(5, 7)) ?? '03';

      // Create Dept A (managed by mgrA) & Dept B (managed by mgrB)
      const addDeptA = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
        name: DEPT_A_NAME,
        code: 'KD29',
        payFunction: 'sales',
      });
      expect(addDeptA.status, `add deptA failed: ${addDeptA.text}`).toBe(200);
      deptAId = (addDeptA.json as { json: { departmentId: string } }).json.departmentId;

      const setMgrA = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
        departmentId: deptAId,
        managerUserId: mgrAUserId,
      });
      expect(setMgrA.status, `setManager deptA failed: ${setMgrA.text}`).toBe(200);

      const addDeptB = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
        name: DEPT_B_NAME,
        code: 'KT29',
        payFunction: 'admin',
      });
      expect(addDeptB.status, `add deptB failed: ${addDeptB.text}`).toBe(200);
      deptBId = (addDeptB.json as { json: { departmentId: string } }).json.departmentId;

      const setMgrB = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
        departmentId: deptBId,
        managerUserId: mgrBUserId,
      });
      expect(setMgrB.status, `setManager deptB failed: ${setMgrB.text}`).toBe(200);

      // Add employees: 5 active in Dept A (headcount = 5), 1 active in Dept B
      const addEmployee = async (input: {
        displayName: string;
        departmentId: string;
        baseWage: string;
        userId?: string;
        sealed?: boolean;
      }): Promise<string> => {
        const res = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
          displayName: input.displayName,
          departmentId: input.departmentId,
          ...(input.sealed
            ? {
                phone: RAW_PHONE_A1,
                identityNumber: RAW_CCCD_A1,
                taxCode: RAW_TAX_A1,
                insuranceNumber: RAW_BHXH_A1,
                bankCode: 'TCB',
                accountNumber: RAW_BANK_A1,
              }
            : {}),
          employment: {
            effectiveFrom: `${priorYear}-01-01`,
            contractType: 'indefinite',
            region: 'I',
            baseWage: input.baseWage,
          },
        });
        expect(res.status, `add ${input.displayName} failed: ${res.text}`).toBe(200);
        const employeeId = (res.json as { json: { employeeId: string } }).json.employeeId;
        expect(employeeId).not.toBe('');
        if (input.userId) {
          const link = await postRpc(
            page.request,
            'hr/payroll/employees/linkMember',
            ownerToken,
            slug,
            { employeeId, userId: input.userId },
          );
          expect(link.status, `linkMember ${input.displayName} failed: ${link.text}`).toBe(200);
        }
        return employeeId;
      };

      empMgrAId = await addEmployee({
        displayName: empMgrAName,
        departmentId: deptAId,
        baseWage: '25000000',
        userId: mgrAUserId,
      });
      empA1Id = await addEmployee({
        displayName: empA1Name,
        departmentId: deptAId,
        baseWage: '22000000',
        userId: staffA1UserId,
        sealed: true,
      });
      empA2Id = await addEmployee({
        displayName: empA2Name,
        departmentId: deptAId,
        baseWage: '18000000',
        userId: staffA2UserId,
      });
      await addEmployee({
        displayName: empA3Name,
        departmentId: deptAId,
        baseWage: '16000000',
      });
      await addEmployee({
        displayName: empA4Name,
        departmentId: deptAId,
        baseWage: '15000000',
      });
      empB1Id = await addEmployee({
        displayName: empB1Name,
        departmentId: deptBId,
        baseWage: '15000000',
        userId: staffB1UserId,
      });

      // Seed default shift templates & assign shifts:
      // - empMgrA on tomorrowVn (for self-blocked shift swap)
      // - empA1 on todayVn (so todayVn attendance correction matches a published shift cleanly)
      const seedShifts = await postRpc(
        page.request,
        'hr/shifts/templates/seedDefaults',
        ownerToken,
        slug,
        {},
      );
      expect(seedShifts.status, `seedDefaults failed: ${seedShifts.text}`).toBe(200);
      const tplId = (
        seedShifts.json as { json: { templates: Array<{ id: string }> } }
      ).json.templates[0]?.id;
      expect(tplId).toBeTruthy();

      const assignMgrA = await postRpc(
        page.request,
        'hr/shifts/assignments/upsert',
        ownerToken,
        slug,
        {
          employeeId: empMgrAId,
          shiftTemplateId: tplId,
          workDate: tomorrowVn,
        },
      );
      expect(assignMgrA.status, `assign empMgrA failed: ${assignMgrA.text}`).toBe(200);
      const mgrAAssignmentId = (assignMgrA.json as { json: { id: string } }).json.id;

      const assignA1 = await postRpc(
        page.request,
        'hr/shifts/assignments/upsert',
        ownerToken,
        slug,
        {
          employeeId: empA1Id,
          shiftTemplateId: tplId,
          workDate: todayVn,
        },
      );
      expect(assignA1.status, `assign empA1 failed: ${assignA1.text}`).toBe(200);

      // Seed approved leaves in Dept A:
      // - D3 (dayPlus2): staffA1 + mgrA approved (2/5 absent -> 60% coverage -> 'risk')
      // - D5 (dayPlus4): staffA1 approved (1/5 absent -> 80% coverage -> 'watch')
      const submitAndApproveLeave = async (
        token: string,
        date: string,
        needsL1: boolean,
        reason: string,
      ) => {
        const sub = await postRpc(page.request, 'hr/self/leave/submit', token, slug, {
          startOn: date,
          endOn: date,
          kind: 'annual_leave',
          days: '1',
          reason,
        });
        expect(sub.status, `leave submit ${reason} failed: ${sub.text}`).toBe(200);
        const requestId = (sub.json as { json: { requestId: string } }).json.requestId;
        if (needsL1) {
          const l1 = await postRpc(page.request, 'hr/leaveRequests/approveL1', mgrAToken, slug, {
            requestId,
          });
          expect(l1.status, `leave approveL1 ${reason} failed: ${l1.text}`).toBe(200);
        }
        const fin = await postRpc(page.request, 'hr/leaveRequests/approveFinal', ownerToken, slug, {
          requestId,
        });
        expect(fin.status, `leave approveFinal ${reason} failed: ${fin.text}`).toBe(200);
      };

      await submitAndApproveLeave(staffA1Token, dayPlus2, true, 'Nghỉ phép đã duyệt D3 A1');
      await submitAndApproveLeave(mgrAToken, dayPlus2, false, 'Nghỉ phép đã duyệt D3 MgrA');
      await submitAndApproveLeave(staffA1Token, dayPlus4, true, 'Nghỉ phép đã duyệt D5 A1');

      // Seed YTD OT in seedMonth (different month in otYear):
      // - staffA1: 8 * 24h = 192h approved + 18h pending on todayVn => 210h (105% -> 'exceeded')
      // - staffA2: 7 * 24h = 168h approved + 2h pending on todayVn => 170h (85% -> 'warning')
      const seedApprovedOt = async (token: string, count: number, label: string) => {
        for (let idx = 1; idx <= count; idx += 1) {
          const day = String(idx).padStart(2, '0');
          const sub = await postRpc(page.request, 'hr/self/overtime/submit', token, slug, {
            workDate: `${otYear}-${seedMonth}-${day}`,
            hours: '24',
            dayType: 'weekday',
            reason: `OT tích lũy ${label} ${idx}`,
          });
          expect(sub.status, `ot submit ${label} ${idx} failed: ${sub.text}`).toBe(200);
          const requestId = (sub.json as { json: { requestId: string } }).json.requestId;
          const l1 = await postRpc(page.request, 'hr/overtimeRequests/approveL1', mgrAToken, slug, {
            requestId,
          });
          expect(l1.status, `ot approveL1 ${label} ${idx} failed: ${l1.text}`).toBe(200);
          const fin = await postRpc(
            page.request,
            'hr/overtimeRequests/approveFinal',
            ownerToken,
            slug,
            { requestId },
          );
          expect(fin.status, `ot approveFinal ${label} ${idx} failed: ${fin.text}`).toBe(200);
        }
      };

      await seedApprovedOt(staffA1Token, 8, 'A1');
      await seedApprovedOt(staffA2Sess.token, 7, 'A2');

      // Pending Dept A items (6 items: 3 clean, 1 overlap risk, 1 OT cap exceeded, 1 self-blocked swap)
      const subOverlapRisk = await postRpc(
        page.request,
        'hr/self/leave/submit',
        staffA2Sess.token,
        slug,
        {
          startOn: dayPlus2,
          endOn: dayPlus2,
          kind: 'annual_leave',
          days: '1',
          reason: 'Nghỉ phép trùng ngày rủi ro D3 S29',
        },
      );
      expect(subOverlapRisk.status, `overlap leave failed: ${subOverlapRisk.text}`).toBe(200);
      leaveOverlapRiskId = (subOverlapRisk.json as { json: { requestId: string } }).json.requestId;

      const subCleanLeave = await postRpc(page.request, 'hr/self/leave/submit', staffA1Token, slug, {
        startOn: dayPlus7,
        endOn: dayPlus7,
        kind: 'annual_leave',
        days: '1',
        reason: 'Nghỉ phép sạch ngày D8 S29',
      });
      expect(subCleanLeave.status, `clean leave failed: ${subCleanLeave.text}`).toBe(200);
      leaveCleanId = (subCleanLeave.json as { json: { requestId: string } }).json.requestId;

      const subOtExceed = await postRpc(page.request, 'hr/self/overtime/submit', staffA1Token, slug, {
        workDate: todayVn,
        hours: '18',
        dayType: 'weekday',
        reason: 'OT vượt trần năm S29',
      });
      expect(subOtExceed.status, `otExceed failed: ${subOtExceed.text}`).toBe(200);
      otExceedingId = (subOtExceed.json as { json: { requestId: string } }).json.requestId;

      const subOtClean = await postRpc(
        page.request,
        'hr/self/overtime/submit',
        staffA2Sess.token,
        slug,
        {
          workDate: todayVn,
          hours: '2',
          dayType: 'weekday',
          reason: 'OT sạch dưới trần ngày S29',
        },
      );
      expect(subOtClean.status, `otClean failed: ${subOtClean.text}`).toBe(200);
      otCleanWarningId = (subOtClean.json as { json: { requestId: string } }).json.requestId;

      const subCorrClean = await postRpc(
        page.request,
        'hr/self/attendance/corrections/submit',
        staffA1Token,
        slug,
        {
          attendanceDate: todayVn,
          kind: 'missed_checkout',
          requestedCheckOut: `${todayVn}T17:30:00+07:00`,
          reason: 'Quên chấm công ra ca S29',
        },
      );
      expect(subCorrClean.status, `corrClean failed: ${subCorrClean.text}`).toBe(200);
      corrCleanId = (subCorrClean.json as { json: { requestId: string } }).json.requestId;

      const subSwapSelf = await postRpc(
        page.request,
        'hr/self/shifts/swapSubmit',
        mgrAToken,
        slug,
        {
          requesterAssignmentId: mgrAAssignmentId,
          targetEmployeeId: empA1Id,
          reason: 'Quản lý tự gửi đổi ca S29',
        },
      );
      expect(subSwapSelf.status, `swapSelf failed: ${subSwapSelf.text}`).toBe(200);
      swapMgrSelfId = (subSwapSelf.json as { json: { id: string } }).json.id;

      // Pending Dept B item (must NEVER appear in mgrA console or member /hr/my)
      const subDeptB = await postRpc(
        page.request,
        'hr/self/leave/submit',
        staffB1Sess.token,
        slug,
        {
          startOn: dayPlus2,
          endOn: dayPlus2,
          kind: 'annual_leave',
          days: '1',
          reason: 'Nghỉ phép Dept B bí mật S29',
        },
      );
      expect(subDeptB.status, `deptB leave failed: ${subDeptB.text}`).toBe(200);
      leaveDeptBId = (subDeptB.json as { json: { requestId: string } }).json.requestId;

      // Confirm mgrB's own console sees Dept B's pending L1 item (non-vacuous Dept B isolation baseline)
      const mgrBConsoleRes = await postRpc(
        page.request,
        'hr/team/managerConsole/read',
        mgrBSess.token,
        slug,
        {},
      );
      expect(mgrBConsoleRes.status, `mgrB console failed: ${mgrBConsoleRes.text}`).toBe(200);
      const mgrBConsole = (
        mgrBConsoleRes.json as {
          json: { managesTeam: boolean; pendingQueue: Array<{ id: string; departmentId: string }> };
        }
      ).json;
      expect(mgrBConsole.managesTeam).toBe(true);
      expect(mgrBConsole.pendingQueue.some((i) => i.id === leaveDeptBId)).toBe(true);
      expect(mgrBConsole.pendingQueue.every((i) => i.departmentId === deptBId)).toBe(true);
    });

    const piiAndSalaryTerms = [
      RAW_CCCD_A1,
      RAW_TAX_A1,
      RAW_BHXH_A1,
      RAW_BANK_A1,
      RAW_PHONE_A1,
      '25000000',
      '25.000.000',
      '22000000',
      '22.000.000',
      '18000000',
      '18.000.000',
      '16000000',
      '15000000',
    ];

    const deptBIsolationTerms = [DEPT_B_NAME, empB1Name, empB1Id, leaveDeptBId, deptBId];

    const empA1Code = expectedEmployeeCode(empA1Id);
    const empA2Code = expectedEmployeeCode(empA2Id);
    const empMgrACode = expectedEmployeeCode(empMgrAId);

    const lyZeroPiiTerms = [
      ...piiAndSalaryTerms,
      ...deptBIsolationTerms,
      ORG_NAME,
      DEPT_A_NAME,
      empMgrAName,
      empA1Name,
      empA2Name,
      empA3Name,
      empA4Name,
      empA1Code,
      empA2Code,
      empMgrACode,
      deptAId,
      empMgrAId,
      empA1Id,
      empA2Id,
      leaveOverlapRiskId,
      leaveCleanId,
      otExceedingId,
      otCleanWarningId,
      corrCleanId,
      swapMgrSelfId,
      ownerEmail,
      mgrAEmail,
      mgrBEmail,
      staffA1Email,
      staffA2Email,
      staffB1Email,
    ];

    await test.step('1. Dept A L1 manager sees Dept A console on /hr/my with zero Dept B data; 403 on Dept B RPC; non-manager hides console cleanly', async () => {
      await mgrAPage.setViewportSize({ width: 1440, height: 900 });
      const mgrConsoleProbePromise = mgrAPage.waitForResponse(
        (res) =>
          res.url().includes('/api/rpc/hr/team/managerConsole/read') && res.status() === 200,
      );
      await mgrAPage.goto(`/${slug}/hr/my`);
      const mgrProbeRes = await mgrConsoleProbePromise;
      const mgrProbeJson = (await mgrProbeRes.json()) as {
        json?: { asOfDate?: string; managesTeam?: boolean };
      };
      expect(mgrProbeJson.json?.managesTeam).toBe(true);
      expect(mgrProbeJson.json?.asOfDate).toBe(todayVn);

      const panel = mgrAPage.getByTestId('hr-team-manager-console-panel');
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId('hr-team-manager-console-active-dept')).toHaveText(
        DEPT_A_NAME,
      );
      await expect(panel).toContainText('5 nhân sự');

      // KPIs: 6 pending, 3 clean, 1 risk day (D3), 1 watch day (D5), 2 OT watch
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('6');
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-clean')).toHaveText('3');
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-risk-days')).toHaveText('1');
      await expect(panel.getByTestId('hr-team-manager-console-kpi-risk-days')).toContainText(
        'Cần chú ý: 1 ngày',
      );
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-ot-watch')).toHaveText('2');
      await expect(panel.getByTestId('hr-team-manager-console-kpi-ot-watch')).toContainText(
        'Vượt trần: 1 người',
      );

      // 14-day coverage strip
      const strip = panel.getByTestId('hr-team-manager-console-coverage-strip');
      await expect(strip.locator('[data-testid^="hr-team-manager-console-day-"]')).toHaveCount(14);
      const dayD3 = strip.getByTestId(`hr-team-manager-console-day-${dayPlus2}`);
      await expect(dayD3).toHaveAttribute('data-day-alias', 'D3');
      await expect(dayD3).toHaveAttribute('data-risk-level', 'risk');
      await expect(dayD3).toContainText('Độ phủ 60%');
      await expect(dayD3).toContainText('Nghỉ: 2 · Chờ: 1');

      const dayD5 = strip.getByTestId(`hr-team-manager-console-day-${dayPlus4}`);
      await expect(dayD5).toHaveAttribute('data-day-alias', 'D5');
      await expect(dayD5).toHaveAttribute('data-risk-level', 'watch');
      await expect(dayD5).toContainText('Độ phủ 80%');

      // All 6 pending Dept A items appear in unified L1 queue
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveCleanId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otExceedingId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otCleanWarningId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${corrCleanId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${swapMgrSelfId}`)).toBeVisible();

      // Self-blocked swap shows self-blocked badge and zero Approve/Reject controls
      await expect(
        panel.getByTestId(`hr-team-manager-console-self-blocked-${swapMgrSelfId}`),
      ).toBeVisible();
      await expect(
        panel.getByTestId(`hr-team-manager-console-no-action-${swapMgrSelfId}`),
      ).toBeVisible();
      await expect(
        panel.getByTestId(`hr-team-manager-console-approve-${swapMgrSelfId}`),
      ).toHaveCount(0);
      await expect(
        panel.getByTestId(`hr-team-manager-console-reject-${swapMgrSelfId}`),
      ).toHaveCount(0);

      // OT cap watch (>= 80%) renders A1 (105% exceeded) and A2 (85% warning)
      const otRowA1 = panel.getByTestId(`hr-team-manager-console-ot-row-${empA1Id}`);
      await expect(otRowA1).toContainText(empA1Name);
      await expect(otRowA1).toContainText(empA1Code);
      await expect(otRowA1).toContainText('210h / 200h');
      await expect(otRowA1).toContainText('105%');
      await expect(
        panel.getByTestId(`hr-team-manager-console-ot-status-${empA1Id}`),
      ).toHaveText('Vượt trần năm');

      const otRowA2 = panel.getByTestId(`hr-team-manager-console-ot-row-${empA2Id}`);
      await expect(otRowA2).toContainText(empA2Name);
      await expect(otRowA2).toContainText(empA2Code);
      await expect(otRowA2).toContainText('170h / 200h');
      await expect(otRowA2).toContainText('85%');
      await expect(
        panel.getByTestId(`hr-team-manager-console-ot-status-${empA2Id}`),
      ).toHaveText('Cảnh báo (80%+)');

      // Zero Dept B employees/requests and zero sealed PII/salaries in mgrA console DOM
      const panelText = (await panel.textContent()) ?? '';
      assertZeroForbiddenTerms(
        panelText,
        [...deptBIsolationTerms, ...piiAndSalaryTerms],
        'mgrA console DOM',
      );

      // Direct RPC call with Dept B departmentId as mgrA returns 403 FORBIDDEN
      const crossDeptRpc = await postRpc(
        mgrAPage.request,
        'hr/team/managerConsole/read',
        mgrAToken,
        slug,
        { departmentId: deptBId },
      );
      expect(crossDeptRpc.status).toBe(403);
      expect(errorCodeOf(crossDeptRpc.json)).toBe('FORBIDDEN');
      assertZeroForbiddenTerms(
        crossDeptRpc.text,
        [empB1Name, leaveDeptBId, DEPT_B_NAME],
        'mgrA 403 cross-dept RPC',
      );

      // Non-manager member visiting /hr/my sees zero manager console panel & zero peer/dept requests
      const memberConsoleProbePromise = memberPage.waitForResponse(
        (res) =>
          res.url().includes('/api/rpc/hr/team/managerConsole/read') && res.status() === 200,
      );
      await memberPage.goto(`/${slug}/hr/my`);
      const memberProbeRes = await memberConsoleProbePromise;
      const memberProbeJson = (await memberProbeRes.json()) as {
        json?: Record<string, unknown>;
      };
      expect(memberProbeJson.json).toEqual({
        managesTeam: false,
        asOfDate: todayVn,
        departments: [],
        selectedDepartmentId: null,
        kpis: {
          pendingCount: 0,
          cleanBatchEligibleCount: 0,
          highRiskDaysCount: 0,
          watchDaysCount: 0,
          otCapWatchCount: 0,
        },
        coverageStrip: [],
        pendingQueue: [],
        otCapWatch: [],
      });

      await expect(memberPage.getByTestId('hr-my-profile')).toBeVisible();
      await expect(memberPage.getByTestId('hr-self-service-hub-panel')).toBeVisible();
      await expect(memberPage.getByTestId('hr-self-hub-readiness')).toBeVisible();
      await expect(memberPage.getByTestId('hr-team-absence-list')).toBeVisible();
      await expect(memberPage.getByTestId('hr-team-manager-console-panel')).toHaveCount(0);

      const memberMainText = (await memberPage.locator('main').textContent()) ?? '';
      assertZeroForbiddenTerms(
        memberMainText,
        [
          ...piiAndSalaryTerms,
          empB1Name,
          empB1Id,
          leaveDeptBId,
          leaveOverlapRiskId,
          otCleanWarningId,
          swapMgrSelfId,
          'Nghỉ phép trùng ngày rủi ro D3 S29',
          'OT sạch dưới trần ngày S29',
          'Quản lý tự gửi đổi ca S29',
          'Nghỉ phép Dept B bí mật S29',
        ],
        'non-manager /hr/my main view',
      );

      const memberDeptRpc = await postRpc(
        memberPage.request,
        'hr/team/managerConsole/read',
        staffA1Token,
        slug,
        { departmentId: deptAId },
      );
      expect(memberDeptRpc.status).toBe(403);
      expect(errorCodeOf(memberDeptRpc.json)).toBe('FORBIDDEN');
    });

    await test.step('2. Coverage day & readiness filters work and Ly coverage advisor persists zero-PII audit_event', async () => {
      const panel = mgrAPage.getByTestId('hr-team-manager-console-panel');

      // Filter by risk day D3 -> shows overlapping leave only, then clear
      await panel.getByTestId(`hr-team-manager-console-day-${dayPlus2}`).click();
      await expect(panel.getByTestId('hr-team-manager-console-date-filter-banner')).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`)).toBeVisible();
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`),
      ).toContainText('Trùng ngày đang chọn');
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveCleanId}`)).toHaveCount(0);
      await panel.getByTestId('hr-team-manager-console-show-all-dates').click();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveCleanId}`)).toBeVisible();

      // Readiness filter (clean -> 3, review -> 3, all -> 6)
      await panel.getByTestId('hr-team-manager-console-filter-readiness-clean').click();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveCleanId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otCleanWarningId}`)).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${corrCleanId}`)).toBeVisible();
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`),
      ).toHaveCount(0);
      await panel.getByTestId('hr-team-manager-console-filter-readiness-all').click();

      // Trigger Ly coverage advisor
      await expect(panel.getByTestId('hr-team-manager-console-privacy-badge')).toContainText(
        'Ẩn danh 100%',
      );

      await panel.getByTestId('hr-team-manager-console-ly-advise').click();
      await expect(panel.getByTestId('hr-team-manager-console-ly-error')).toHaveCount(0);

      const lyResult = panel.getByTestId('hr-team-manager-console-ly-result');
      await expect(lyResult).toBeVisible();
      await expect(lyResult.getByTestId('hr-team-manager-console-ly-mode')).toHaveText(
        'AI đang tắt (bản chuẩn xác)',
      );
      await expect(lyResult.getByTestId('hr-team-manager-console-ly-fallback-banner')).toBeVisible();
      await expect(lyResult).toContainText(todayVn);
      await expect(lyResult).toContainText('D3');

      const lyText = (await lyResult.textContent()) ?? '';
      expect(lyText).not.toMatch(/[\u2013\u2014]/);
      assertZeroForbiddenTerms(lyText, lyZeroPiiTerms, 'Ly coverage advisor DOM');

      const auditRows = sql<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.team.manager_console.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
      expect(auditRows[0]?.detail).toMatchObject({
        asOfDate: todayVn,
        departmentCount: 1,
        pendingCount: 6,
        highRiskDaysCount: 1,
        otCapWatchCount: 2,
        aiMode: 'off',
      });
      assertZeroForbiddenTerms(
        JSON.stringify(auditRows),
        lyZeroPiiTerms,
        'audit_event hr.team.manager_console.ai_audit',
      );
    });

    await test.step('3. Single reject with reason & clean-group batch approve persist cleanly across page.reload()', async () => {
      const panel = mgrAPage.getByTestId('hr-team-manager-console-panel');

      // Single-item reject (with reason) on otExceedingId
      await panel.getByTestId(`hr-team-manager-console-reject-${otExceedingId}`).click();
      await panel
        .getByTestId(`hr-team-manager-console-reject-reason-${otExceedingId}`)
        .fill('Đã vượt trần OT năm 200h');
      await panel.getByTestId(`hr-team-manager-console-reject-confirm-${otExceedingId}`).click();

      await expect(panel.getByTestId('hr-team-manager-console-decision-feedback')).toHaveText(
        'Đã từ chối 1 đơn.',
      );
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otExceedingId}`)).toHaveCount(0);
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('5');

      await mgrAPage.reload();
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otExceedingId}`)).toHaveCount(0);
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('5');
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-clean')).toHaveText('3');
      await expect(
        panel.getByTestId(`hr-team-manager-console-ot-row-${empA1Id}`),
      ).toContainText('192h / 200h');
      await expect(
        panel.getByTestId(`hr-team-manager-console-ot-status-${empA1Id}`),
      ).toHaveText('Cảnh báo (80%+)');

      const rejectedOtRows = sql<{ status: string; decision_note: string | null }>(
        `SELECT status, decision_note
           FROM ludy_hr.overtime_request
          WHERE org_id = :'orgId'::uuid
            AND id = :'id'::uuid`,
        { orgId, id: otExceedingId },
      );
      expect(rejectedOtRows[0]).toEqual({
        status: 'rejected',
        decision_note: 'Đã vượt trần OT năm 200h',
      });

      // Clean-Group Batch Approve via hr.approvals.batchDecide
      const approveCleanBtn = panel.getByTestId('hr-team-manager-console-approve-clean-btn');
      await expect(approveCleanBtn).toBeEnabled();
      await expect(approveCleanBtn).toContainText('Duyệt nhóm sạch (3)');
      await approveCleanBtn.click();

      const confirmBar = panel.getByTestId('hr-team-manager-console-clean-confirm');
      await expect(confirmBar).toBeVisible();
      await expect(confirmBar).toContainText(
        'Sẽ duyệt 3 đơn sạch. Loại trừ: 1 tự gửi, 1 trùng độ phủ, 0 rủi ro OT.',
      );
      await expect(confirmBar).toContainText('Đã loại trừ 2 đơn cần rà soát riêng.');

      await panel
        .getByTestId('hr-team-manager-console-batch-note')
        .fill('Đủ độ phủ, duyệt nhóm sạch S29');
      await panel.getByTestId('hr-team-manager-console-clean-confirm-submit').click();

      await expect(panel.getByTestId('hr-team-manager-console-decision-feedback')).toHaveText(
        'Đã duyệt nhóm sạch thành công 3 đơn.',
      );
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveCleanId}`)).toHaveCount(0);
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otCleanWarningId}`)).toHaveCount(
        0,
      );
      await expect(panel.getByTestId(`hr-team-manager-console-row-${corrCleanId}`)).toHaveCount(0);
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`),
      ).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${swapMgrSelfId}`)).toBeVisible();

      // Reload persistence after batch approve
      await mgrAPage.reload();
      await expect(panel).toBeVisible();
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('2');
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-clean')).toHaveText('0');
      await expect(approveCleanBtn).toBeDisabled();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${leaveCleanId}`)).toHaveCount(0);
      await expect(panel.getByTestId(`hr-team-manager-console-row-${otCleanWarningId}`)).toHaveCount(
        0,
      );
      await expect(panel.getByTestId(`hr-team-manager-console-row-${corrCleanId}`)).toHaveCount(0);
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`),
      ).toBeVisible();
      await expect(panel.getByTestId(`hr-team-manager-console-row-${swapMgrSelfId}`)).toBeVisible();

      const batchDbStatuses = sql<{ kind: string; status: string }>(
        `SELECT 'leave_clean' AS kind, status FROM ludy_hr.leave_request WHERE org_id = :'orgId'::uuid AND id = :'leaveCleanId'::uuid
         UNION ALL
         SELECT 'leave_overlap' AS kind, status FROM ludy_hr.leave_request WHERE org_id = :'orgId'::uuid AND id = :'leaveOverlapRiskId'::uuid
         UNION ALL
         SELECT 'ot_clean' AS kind, status FROM ludy_hr.overtime_request WHERE org_id = :'orgId'::uuid AND id = :'otCleanWarningId'::uuid
         UNION ALL
         SELECT 'corr_clean' AS kind, status FROM ludy_hr.attendance_correction_request WHERE org_id = :'orgId'::uuid AND id = :'corrCleanId'::uuid
         UNION ALL
         SELECT 'swap_self' AS kind, status FROM ludy_hr.shift_swap_request WHERE org_id = :'orgId'::uuid AND id = :'swapMgrSelfId'::uuid`,
        { orgId, leaveCleanId, leaveOverlapRiskId, otCleanWarningId, corrCleanId, swapMgrSelfId },
      );
      expect(Object.fromEntries(batchDbStatuses.map((r) => [r.kind, r.status]))).toEqual({
        leave_clean: 'pending_final',
        leave_overlap: 'pending_l1',
        ot_clean: 'pending_final',
        corr_clean: 'pending_final',
        swap_self: 'pending',
      });
    });

    await test.step('4. Desktop (1440x900) & Mobile (375x812) WCAG 2.2 AA AxeBuilder audit, zero overflow & >= 44x44px touch targets', async () => {
      const panel = mgrAPage.getByTestId('hr-team-manager-console-panel');

      await mgrAPage.setViewportSize({ width: 1440, height: 900 });
      await expect(panel).toBeVisible();

      // Expand Ly coverage advisor card so full interactive console surface is audited
      await panel.getByTestId('hr-team-manager-console-ly-advise').click();
      await expect(panel.getByTestId('hr-team-manager-console-ly-result')).toBeVisible();

      expect(
        await scanContainerA11y(
          mgrAPage,
          'hr-team-manager-console-panel',
          'desktop 1440px L1 Team Manager Console',
        ),
      ).toEqual([]);

      // Also verify selected risk coverage day + highlighted queue row + date banner pass WCAG 2.2 AA
      await panel.getByTestId(`hr-team-manager-console-day-${dayPlus2}`).click();
      await expect(panel.getByTestId('hr-team-manager-console-date-filter-banner')).toBeVisible();
      expect(
        await scanContainerA11y(
          mgrAPage,
          'hr-team-manager-console-panel',
          'desktop 1440px L1 Team Manager Console (selected risk day)',
        ),
      ).toEqual([]);
      await panel.getByTestId('hr-team-manager-console-show-all-dates').click();
      await expect(panel.getByTestId('hr-team-manager-console-date-filter-banner')).toHaveCount(0);

      // Mobile 375x812: open inline reject box too so input + confirm/cancel touch targets are verified
      await mgrAPage.setViewportSize({ width: 375, height: 812 });
      await expect(panel.getByTestId('hr-team-manager-console-ly-result')).toBeVisible();
      await panel.getByTestId(`hr-team-manager-console-reject-${leaveOverlapRiskId}`).click();
      await expect(
        panel.getByTestId(`hr-team-manager-console-reject-box-${leaveOverlapRiskId}`),
      ).toBeVisible();

      await assertAllConsoleControlsMinTouchTarget(
        panel,
        'mobile 375px L1 Team Manager Console',
      );
      expect(
        await scanContainerA11y(
          mgrAPage,
          'hr-team-manager-console-panel',
          'mobile 375px L1 Team Manager Console',
        ),
      ).toEqual([]);

      await panel.getByTestId(`hr-team-manager-console-reject-cancel-${leaveOverlapRiskId}`).click();
      await expect(
        panel.getByTestId(`hr-team-manager-console-reject-box-${leaveOverlapRiskId}`),
      ).toHaveCount(0);
    });

    await test.step('5. Single-item approve updates queue and persists cleanly across page.reload()', async () => {
      const panel = mgrAPage.getByTestId('hr-team-manager-console-panel');
      await mgrAPage.setViewportSize({ width: 1440, height: 900 });

      await panel.getByTestId(`hr-team-manager-console-approve-${leaveOverlapRiskId}`).click();
      await expect(panel.getByTestId('hr-team-manager-console-decision-feedback')).toHaveText(
        'Đã duyệt thành công 1 đơn.',
      );
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`),
      ).toHaveCount(0);

      await mgrAPage.reload();
      await expect(panel).toBeVisible();
      await expect(
        panel.getByTestId(`hr-team-manager-console-row-${leaveOverlapRiskId}`),
      ).toHaveCount(0);
      await expect(kpiValue(panel, 'hr-team-manager-console-kpi-pending')).toHaveText('1');
      await expect(panel.getByTestId(`hr-team-manager-console-row-${swapMgrSelfId}`)).toBeVisible();

      const approvedLeaveRows = sql<{ status: string }>(
        `SELECT status
           FROM ludy_hr.leave_request
          WHERE org_id = :'orgId'::uuid
            AND id = :'id'::uuid`,
        { orgId, id: leaveOverlapRiskId },
      );
      expect(approvedLeaveRows[0]?.status).toBe('pending_final');
    });
  } finally {
    await closeMgrACtx();
    await closeMemberCtx();
  }

  expect(pageErrors).toEqual([]);
});
