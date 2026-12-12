// SPDX-License-Identifier: AGPL-3.0-only
// Stage 21 (S21-3, #8269): End-to-end Playwright suite for Employee Lifecycle Automation:
// 1. Probation 30/60-day Queue & PDPL Reminder Flow (S21-1, #8267):
//    - Seed active employees within Labor Code 2019 Art. 25(2) inclusive 60-day probation cap (diff <= 59)
//      covering both `day_30_checkin` (with opted-in department manager) and `end_7d_warning` (admin channel fallback).
//    - Verify queue badges, milestone filters, 1-click reminder send, 2nd-click idempotency,
//      zero-PII `ludy_hr.chat_delivery` inspection (race-safe status in queued/sent/skipped), and deep-link to review.
// 2. Offboarding Pre-Exit Readiness, Clearance Reminder & Final Settlement Sync (S21-2, #8268):
//    - Seed exiting employee (`endedOn` in active month) with unreturned asset, opening leave balance,
//      linked member with PDPL chat opt-in, and open draft payroll run (with `daysNotEmployed` set).
//    - Verify `hr-offboarding-pre-exit-readiness` blocker counts, clearance reminder queue + idempotency + zero-PII DB check,
//      and `syncFinalSettlement` into draft payroll (`offboardingLeavePayout` + `offboardingSeverance`, zero proration, 0 PIT on severance).
// 3. Desktop + 375x812 mobile horizontal overflow, >= 44px touch target audit & WCAG 2.2 AA AxeBuilder scans.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { Decimal } from 'decimal.js';
import { randomUUID } from 'node:crypto';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function enrollTotp(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
}

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  const year = parts[0] ?? 2026;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return dt.toISOString().slice(0, 10);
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

async function assertMinTouchHeight(locator: Locator, label: string, minHeight = 44): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box?.height ?? 0, `${label} touch target height >= ${minHeight}px`).toBeGreaterThanOrEqual(minHeight);
}

async function scanPanelA11y(page: Page, testId: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label}: scrolls sideways (${widths.page}px in ${widths.view}px)`);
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

function assertZeroPiiMeta(serializedMeta: string, forbiddenTerms: readonly string[]): void {
  const lower = serializedMeta.toLowerCase();
  for (const term of forbiddenTerms) {
    expect(lower, `summary_meta must not leak "${term}"`).not.toContain(term.toLowerCase());
  }
}

test('Stage 21 Employee Lifecycle Automation: Probation Queue, Offboarding Readiness & Settlement + 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const todayIso = vietnamTodayIso();
  const currentMonth = todayIso.slice(0, 7);
  const currentYear = todayIso.slice(0, 4);

  const ownerEmail = newEmail('hr-s21-owner');
  const memberEmail = newEmail('hr-s21-member');
  const empProb30Name = 'Nguyễn Văn Thử Việc Ba Mươi';
  const empProbWarnName = 'Trần Thị Sắp Hết Thử Việc';
  const empExitName = 'Lê Văn Nghỉ Việc';
  const exitIdNumber = '079095001234';
  const exitBankAccount = '001100008888';
  const exitBaseWage = '15600000';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 21 Lifecycle');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let memberUserId = '';
  let memberToken = '';
  let deptId = '';
  let empProb30Id = '';
  let empProbWarnId = '';
  let empExitId = '';
  let draftRunId = '';
  let lineBeforeGross = '';
  let lineBeforeTaxable = '';
  let lineBeforeInsurance = '';
  const tgChannelId = randomUUID();

  await test.step('0. Seed standing Telegram channel, opted-in manager/member, probation cohort & exiting employee draft payroll', async () => {
    const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
    expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
    const orgMembers = (orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json.members;
    ownerUserId = orgMembers.find((m) => m.email === ownerEmail)?.userId ?? orgMembers[0]?.userId ?? '';
    expect(ownerUserId).not.toBe('');

    const tenantRows = sql<{ org_id: string }>(
      `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
      { slug },
    );
    orgId = tenantRows[0]?.org_id ?? '';
    expect(orgId).not.toBe('');

    // Invite & accept member user (linked to exiting employee)
    const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
      email: memberEmail,
      role: 'member',
    });
    expect(inviteRes.status, `org/invite failed: ${inviteRes.text}`).toBe(200);
    const inviteToken = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
    expect(inviteToken).not.toBe('');

    const memberCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const memberPage = await memberCtx.newPage();
      await signInNewUser(memberPage, memberEmail);
      memberToken = await requireAccessToken(memberPage);
      const acceptRes = await postRpc(memberPage.request, 'invites/accept', memberToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status, `invites/accept failed: ${acceptRes.text}`).toBe(200);
      const memberOrgRes = await postRpc(memberPage.request, 'org/get', memberToken, slug, {});
      expect(memberOrgRes.status).toBe(200);
      const membersAfter = (
        memberOrgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      memberUserId = membersAfter.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(memberUserId).not.toBe('');
    } finally {
      await memberCtx.close();
    }

    // Create department managed by owner
    const deptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: 'Phòng Kỹ thuật',
      code: 'TECH',
      payFunction: 'admin',
    });
    expect(deptRes.status, `hr/departments/add failed: ${deptRes.text}`).toBe(200);
    deptId = (deptRes.json as { json: { departmentId: string } }).json.departmentId;

    const setMgrRes = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
      departmentId: deptId,
      managerUserId: ownerUserId,
    });
    expect(setMgrRes.status, `setManager failed: ${setMgrRes.text}`).toBe(200);

    // Link owner to an active official employee record before hr/self/chatLink/save
    // (hr.self.chat_link.save requires an active linked employee via resolveSelfEmployee).
    const ownerHireYear = Number(currentYear) - 1;
    const addOwnerEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: 'Phạm Quản Lý Chính Thức',
      departmentId: deptId,
      jobTitle: 'Trưởng phòng Kỹ thuật',
      employment: {
        effectiveFrom: `${ownerHireYear}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
        payFunction: 'admin',
      },
    });
    expect(addOwnerEmp.status, `add owner employee failed: ${addOwnerEmp.text}`).toBe(200);
    const ownerEmpId = (addOwnerEmp.json as { json: { employeeId: string } }).json.employeeId;

    const linkOwner = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: ownerEmpId,
      userId: ownerUserId,
    });
    expect(linkOwner.status, `linkOwner failed: ${linkOwner.text}`).toBe(200);

    // Seed enabled Telegram channel in DB so E2E never relies on external api.telegram.org
    // and concurrent worker sweeps settle cleanly as 'skipped' (or remain 'queued').
    exec(
      `INSERT INTO ludy_hr.chat_channel (org_id, id, kind, label, enabled, saved_by)
       VALUES (:'orgId'::uuid, :'channelId'::uuid, 'telegram', 'Telegram HR S21', true, :'savedBy'::uuid)`,
      { orgId, channelId: tgChannelId, savedBy: ownerUserId },
    );

    // Owner (department manager) grants PDPL chat opt-in while linked as active employee
    const ownerOptIn = await postRpc(page.request, 'hr/self/chatLink/save', ownerToken, slug, {
      channelId: tgChannelId,
      externalChatId: '111222333',
      consentAccepted: true,
    });
    expect(ownerOptIn.status, `owner chatLink save failed: ${ownerOptIn.text}`).toBe(200);

    // Employee 1: day_30_checkin milestone (started 28 days ago, 60 inclusive days => diff = 59)
    const prob30Start = addDaysIso(todayIso, -28);
    const prob30End = addDaysIso(prob30Start, 59);
    const addProb30 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empProb30Name,
      departmentId: deptId,
      jobTitle: 'Kỹ sư Phần mềm',
      employment: {
        effectiveFrom: prob30Start,
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
        probationRoleTier: 'college_or_above',
        probationEndOn: prob30End,
        probationWage: '15500000',
      },
    });
    expect(addProb30.status, `add empProb30 failed: ${addProb30.text}`).toBe(200);
    empProb30Id = (addProb30.json as { json: { employeeId: string } }).json.employeeId;

    // Employee 2: end_7d_warning milestone (started 55 days ago, 60 inclusive days => ends in 4 days)
    const probWarnStart = addDaysIso(todayIso, -55);
    const probWarnEnd = addDaysIso(probWarnStart, 59);
    const addProbWarn = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empProbWarnName,
      jobTitle: 'Chuyên viên Vận hành',
      employment: {
        effectiveFrom: probWarnStart,
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '16000000',
        payFunction: 'admin',
        probationRoleTier: 'college_or_above',
        probationEndOn: probWarnEnd,
        probationWage: '14000000',
      },
    });
    expect(addProbWarn.status, `add empProbWarn failed: ${addProbWarn.text}`).toBe(200);
    empProbWarnId = (addProbWarn.json as { json: { employeeId: string } }).json.employeeId;

    // Employee 3: Exiting employee (>24 months tenure for statutory severance + unused leave + unreturned asset)
    const addExit = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empExitName,
      departmentId: deptId,
      jobTitle: 'Chuyên viên Hệ thống',
      identityNumber: exitIdNumber,
      bankCode: 'VCB',
      accountNumber: exitBankAccount,
      employment: {
        effectiveFrom: '2024-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: exitBaseWage,
        payFunction: 'admin',
      },
    });
    expect(addExit.status, `add empExit failed: ${addExit.text}`).toBe(200);
    empExitId = (addExit.json as { json: { employeeId: string } }).json.employeeId;

    const linkExit = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: empExitId,
      userId: memberUserId,
    });
    expect(linkExit.status, `linkMember failed: ${linkExit.text}`).toBe(200);

    // Member grants PDPL chat opt-in AFTER linking and BEFORE employees/end marks status = 'ended'
    const memberOptIn = await postRpc(page.request, 'hr/self/chatLink/save', memberToken, slug, {
      channelId: tgChannelId,
      externalChatId: '444555666',
      consentAccepted: true,
    });
    expect(memberOptIn.status, `member chatLink save failed: ${memberOptIn.text}`).toBe(200);

    // Ensure positive unused leave even in January via opening_balance
    const leaveSet = await postRpc(page.request, 'hr/payroll/leave/set', ownerToken, slug, {
      employeeId: empExitId,
      month: `${currentYear}-01`,
      kind: 'opening_balance',
      days: '3',
      approved: true,
    });
    expect(leaveSet.status, `leave/set failed: ${leaveSet.text}`).toBe(200);

    // Assign an unreturned asset to block pre-exit readiness
    const assignAsset = await postRpc(page.request, 'hr/assets/assign', ownerToken, slug, {
      employeeId: empExitId,
      assetCode: 'LAP-S21-01',
      assetName: 'Laptop Dell Latitude S21',
      handedOverOn: '2024-06-01',
    });
    expect(assignAsset.status, `assets/assign failed: ${assignAsset.text}`).toBe(200);

    // Mark employee ended in the active month (with asset override note)
    const endEmp = await postRpc(page.request, 'hr/payroll/employees/end', ownerToken, slug, {
      employeeId: empExitId,
      endedOn: todayIso,
      assetOverrideNote: 'Chờ bàn giao laptop trước ngày chốt bảng lương tháng này',
    });
    expect(endEmp.status, `employees/end failed: ${endEmp.text}`).toBe(200);

    // Open draft payroll run for active month and record baseline figures with daysNotEmployed = 13
    const openRun = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: currentMonth,
    });
    expect(openRun.status, `runs/open failed: ${openRun.text}`).toBe(200);
    draftRunId = (openRun.json as { json: { runId: string } }).json.runId;

    const sheetInit = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
      runId: draftRunId,
    });
    expect(sheetInit.status).toBe(200);
    const exitLineInit = (
      sheetInit.json as { json: { lines: Array<{ id: string; employeeId: string }> } }
    ).json.lines.find((l) => l.employeeId === empExitId);
    expect(exitLineInit).toBeTruthy();

    const setProration = await postRpc(page.request, 'hr/payroll/lines/setInputs', ownerToken, slug, {
      lineId: exitLineInit!.id,
      inputs: { daysNotEmployed: '13' },
    });
    expect(setProration.status, `setInputs failed: ${setProration.text}`).toBe(200);

    const sheetBefore = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
      runId: draftRunId,
    });
    expect(sheetBefore.status).toBe(200);
    const exitLineBefore = (
      sheetBefore.json as {
        json: {
          lines: Array<{
            employeeId: string;
            figures: { gross: string; taxableIncome: string; employeeInsurance: string } | null;
          }>;
        };
      }
    ).json.lines.find((l) => l.employeeId === empExitId);
    expect(exitLineBefore?.figures).toBeTruthy();
    lineBeforeGross = exitLineBefore!.figures!.gross;
    lineBeforeTaxable = exitLineBefore!.figures!.taxableIncome;
    lineBeforeInsurance = exitLineBefore!.figures!.employeeInsurance;
  });

  await test.step('1. Probation 30/60-day queue, filters, idempotent PDPL reminders, zero-PII DB check & review navigation', async () => {
    await page.goto(`/o/${slug}/hr/employees`);

    const queuePanel = page.getByTestId('hr-probation-queue-panel');
    await expect(queuePanel).toBeVisible();
    await expect(queuePanel.getByTestId('hr-probation-queue-channel-status')).toContainText('Đã nối kênh quản trị');

    await expect(queuePanel.getByTestId('hr-probation-filter-all')).toContainText('Tất cả (2)');
    await expect(queuePanel.getByTestId('hr-probation-filter-day_30_checkin')).toContainText('Check-in 30 ngày (1)');
    await expect(queuePanel.getByTestId('hr-probation-filter-end_7d_warning')).toContainText('Sắp hết thử việc (1)');

    const rows = queuePanel.getByTestId('hr-probation-queue-row');
    await expect(rows).toHaveCount(2);

    const prob30Row = rows.filter({ hasText: empProb30Name });
    const probWarnRow = rows.filter({ hasText: empProbWarnName });
    await expect(prob30Row).toBeVisible();
    await expect(prob30Row.getByTestId('hr-probation-badge-day_30_checkin')).toBeVisible();
    await expect(prob30Row.getByTestId('hr-probation-queue-optin-badge')).toContainText('Quản lý đã bật nhận tin');

    await expect(probWarnRow).toBeVisible();
    await expect(probWarnRow.getByTestId('hr-probation-badge-end_7d_warning')).toBeVisible();
    await expect(probWarnRow.getByTestId('hr-probation-queue-optin-badge')).toContainText('Kênh quản trị chung');

    // Filter by day_30_checkin then reset to all
    await queuePanel.getByTestId('hr-probation-filter-day_30_checkin').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(empProb30Name);
    await queuePanel.getByTestId('hr-probation-filter-all').click();
    await expect(rows).toHaveCount(2);

    // 1st click: queue reminders
    const sendBtn = queuePanel.getByTestId('hr-probation-queue-send-btn');
    await sendBtn.click();
    const notice = queuePanel.getByTestId('hr-probation-queue-dispatch-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Đã xếp hàng 2 nhắc nhở, trùng lặp bỏ qua 0, thiếu kênh 0.');

    // 2nd click: strictly idempotent via dedupe_key
    await sendBtn.click();
    await expect(notice).toContainText('Đã xếp hàng 0 nhắc nhở, trùng lặp bỏ qua 2, thiếu kênh 0.');

    // Inspect ludy_hr.chat_delivery in Postgres (race-safe status check & zero PII)
    const deliveries = sql<{
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
      status: string;
    }>(
      `SELECT kind, dedupe_key, deep_link_path, summary_meta, status
         FROM ludy_hr.chat_delivery
        WHERE org_id = :'orgId'::uuid AND kind = 'probation_milestone_reminder'
        ORDER BY dedupe_key ASC`,
      { orgId },
    );
    expect(deliveries).toHaveLength(2);
    for (const d of deliveries) {
      expect(d.kind).toBe('probation_milestone_reminder');
      expect(['queued', 'sent', 'skipped'].includes(d.status), `unexpected status ${d.status}`).toBe(true);
      expect(d.dedupe_key.startsWith('prob_rem:')).toBe(true);
      expect(d.deep_link_path.startsWith(`/o/${slug}/hr/employees?employeeId=`)).toBe(true);
      expect(d.deep_link_path.endsWith('&tab=probation')).toBe(true);
      assertZeroPiiMeta(JSON.stringify(d.summary_meta), [
        empProb30Name,
        empProbWarnName,
        '18000000',
        '15500000',
        '16000000',
        '14000000',
        exitIdNumber,
        exitBankAccount,
        'luong',
        'lương',
        'salary',
        'cccd',
        'gross',
        'net_pay',
      ]);
    }
    expect(deliveries.some((d) => d.deep_link_path === `/o/${slug}/hr/employees?employeeId=${empProb30Id}&tab=probation`)).toBe(true);
    expect(deliveries.some((d) => d.deep_link_path === `/o/${slug}/hr/employees?employeeId=${empProbWarnId}&tab=probation`)).toBe(true);

    // Desktop WCAG 2.2 AA scan on probation queue panel
    expect(await scanPanelA11y(page, 'hr-probation-queue-panel', 'desktop /hr/employees probation queue')).toEqual([]);

    // Click Review button in queue -> opens Probation Review panel directly
    await prob30Row.getByTestId('hr-probation-queue-review-btn').click();
    const probationPanel = page.getByTestId('hr-probation-panel');
    await expect(probationPanel).toBeVisible();
    await expect(page.getByTestId('hr-employee-detail')).toContainText(empProb30Name);

    // Direct deep-link URL navigation to ?employeeId=...&tab=probation also opens Probation Review panel
    await page.goto(`/o/${slug}/hr/employees?employeeId=${empProbWarnId}&tab=probation`);
    await expect(page.getByTestId('hr-probation-panel')).toBeVisible();
    await expect(page.getByTestId('hr-employee-detail')).toContainText(empProbWarnName);
  });

  await test.step('2. Offboarding Pre-Exit Readiness, Clearance Reminder & Final Settlement Sync', async () => {
    await page.goto(`/o/${slug}/hr/employees?employeeId=${empExitId}&tab=offboarding`);

    const offboardingPanel = page.getByTestId('hr-offboarding-panel');
    await expect(offboardingPanel).toBeVisible();

    const readiness = offboardingPanel.getByTestId('hr-offboarding-pre-exit-readiness');
    await expect(readiness).toBeVisible();
    await expect(readiness.getByTestId('hr-offboarding-blocking-badge')).toContainText('1 mục cần xử lý trước khi chốt');
    await expect(readiness.getByTestId('hr-offboarding-blocker-assets')).toContainText('Tài sản chưa trả: 1');
    await expect(readiness.getByTestId('hr-offboarding-draft-payroll-badge')).toContainText(currentMonth);

    // Send clearance reminder & verify 2nd-click idempotency
    const remindBtn = readiness.getByTestId('hr-offboarding-clearance-remind-btn');
    await expect(remindBtn).toBeEnabled();
    await remindBtn.click();
    const remindResult = readiness.getByTestId('hr-offboarding-remind-result');
    await expect(remindResult).toBeVisible();
    await expect(remindResult).toContainText('Đã xếp hàng 2 nhắc nhở (trùng: 0, chưa liên kết: 0)');

    await remindBtn.click();
    await expect(remindResult).toContainText('Đã xếp hàng 0 nhắc nhở (trùng: 2, chưa liên kết: 0)');

    // Inspect offboarding_clearance_reminder rows in DB
    const clearanceDeliveries = sql<{
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
      status: string;
    }>(
      `SELECT recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status
         FROM ludy_hr.chat_delivery
        WHERE org_id = :'orgId'::uuid AND kind = 'offboarding_clearance_reminder'
        ORDER BY recipient_user_id NULLS LAST`,
      { orgId },
    );
    expect(clearanceDeliveries).toHaveLength(2);
    for (const d of clearanceDeliveries) {
      expect(d.kind).toBe('offboarding_clearance_reminder');
      expect(['queued', 'sent', 'skipped'].includes(d.status), `unexpected status ${d.status}`).toBe(true);
      expect(d.dedupe_key.startsWith(`offboarding_clearance:${empExitId}:`)).toBe(true);
      assertZeroPiiMeta(JSON.stringify(d.summary_meta), [
        empExitName,
        exitBaseWage,
        '15.600.000',
        exitIdNumber,
        exitBankAccount,
        'luong',
        'lương',
        'salary',
        'cccd',
        'severance',
        'tro cap',
      ]);
    }
    const hrClearance = clearanceDeliveries.find((d) => d.recipient_user_id === null);
    const empClearance = clearanceDeliveries.find((d) => d.recipient_user_id === memberUserId);
    expect(hrClearance?.deep_link_path).toBe(`/o/${slug}/hr/employees?employeeId=${empExitId}`);
    expect(empClearance?.deep_link_path).toBe(`/o/${slug}/hr/my`);

    // Sync unused leave & severance to draft payroll run
    const syncBtn = readiness.getByTestId('hr-offboarding-sync-settlement-btn');
    await expect(syncBtn).toBeEnabled();
    await syncBtn.click();
    const syncDone = readiness.getByTestId('hr-offboarding-sync-settlement-done');
    await expect(syncDone).toBeVisible();
    await expect(syncDone).toContainText(currentMonth);

    // Desktop WCAG 2.2 AA scan on offboarding panel (with reminder + settlement sync feedback visible)
    expect(await scanPanelA11y(page, 'hr-offboarding-panel', 'desktop /hr/employees offboarding panel')).toEqual([]);

    // Inspect ludy_hr.payroll_line in DB: non-prorated leave payout + statutory severance with 0 PIT on severance
    const syncedRows = sql<{
      gross: string;
      employee_insurance: string;
      taxable_income: string;
      inputs: { offboardingLeavePayout?: string; offboardingSeverance?: string };
      breakdown: {
        pay?: { offboardingLeavePayout?: string; offboardingSeverance?: string };
        tax?: { exemptOffboardingSeverance?: string };
      };
    }>(
      `SELECT gross::text, employee_insurance::text, taxable_income::text, inputs, breakdown
         FROM ludy_hr.payroll_line
        WHERE org_id = :'orgId'::uuid
          AND run_id = :'runId'::uuid
          AND employee_id = :'empId'::uuid
          AND kind = 'pay'`,
      { orgId, runId: draftRunId, empId: empExitId },
    );
    expect(syncedRows).toHaveLength(1);
    const synced = syncedRows[0]!;
    const leavePayout = new Decimal(synced.inputs.offboardingLeavePayout ?? '0');
    const severance = new Decimal(synced.inputs.offboardingSeverance ?? '0');
    expect(leavePayout.gt(0)).toBe(true);
    expect(severance.gt(0)).toBe(true);
    expect(synced.breakdown.pay?.offboardingLeavePayout).toBe(synced.inputs.offboardingLeavePayout);
    expect(synced.breakdown.pay?.offboardingSeverance).toBe(synced.inputs.offboardingSeverance);
    expect(synced.breakdown.tax?.exemptOffboardingSeverance).toBe(synced.inputs.offboardingSeverance);

    // Gross rises by exact leavePayout + severance (zero mid-month proration even with daysNotEmployed = 13)
    expect(new Decimal(synced.gross).minus(new Decimal(lineBeforeGross)).eq(leavePayout.plus(severance))).toBe(true);

    // Taxable income rises ONLY by leavePayout (zero PIT on statutory severance)
    expect(new Decimal(synced.taxable_income).minus(new Decimal(lineBeforeTaxable)).eq(leavePayout)).toBe(true);

    // Both offboarding payouts remain outside BHXH insurable base
    expect(new Decimal(synced.employee_insurance).eq(new Decimal(lineBeforeInsurance))).toBe(true);

    // Verify synced run is visible in /hr/payroll
    await page.goto(`/o/${slug}/hr/payroll`);
    const runRow = page.getByTestId('hr-run-row').filter({ hasText: currentMonth }).first();
    await expect(runRow).toBeVisible();
    await runRow.getByTestId('hr-run-view').click();
    await expect(
      page.getByTestId('hr-line-row').filter({ hasText: empExitName }).getByRole('cell', { name: new RegExp(empExitName) }),
    ).toBeVisible();
  });

  await test.step('3. 375x812 mobile overflow, >= 44px touch targets & WCAG 2.2 AA AxeBuilder scan', async () => {
    await page.setViewportSize({ width: 375, height: 812 });

    await page.goto(`/o/${slug}/hr/employees`);
    const queuePanel = page.getByTestId('hr-probation-queue-panel');
    await expect(queuePanel).toBeVisible();

    await assertMinTouchHeight(queuePanel.getByTestId('hr-probation-queue-send-btn'), 'Probation queue send btn');
    await assertMinTouchHeight(queuePanel.getByTestId('hr-probation-filter-all'), 'Probation filter all');
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-probation-filter-day_30_checkin'),
      'Probation filter day_30_checkin',
    );
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-probation-filter-end_7d_warning'),
      'Probation filter end_7d_warning',
    );
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-probation-queue-review-btn').first(),
      'Probation queue review btn',
    );
    expect(
      await scanPanelA11y(page, 'hr-probation-queue-panel', '375px /hr/employees probation queue'),
    ).toEqual([]);

    await page.goto(`/o/${slug}/hr/employees?employeeId=${empExitId}&tab=offboarding`);
    const offboardingPanel = page.getByTestId('hr-offboarding-panel');
    await expect(offboardingPanel).toBeVisible();

    await assertMinTouchHeight(offboardingPanel.getByTestId('hr-offboarding-bootstrap'), 'Offboarding bootstrap btn');
    await assertMinTouchHeight(offboardingPanel.getByTestId('hr-offboarding-pdf'), 'Offboarding PDF btn');
    await assertMinTouchHeight(
      offboardingPanel.getByTestId('hr-offboarding-clearance-remind-btn'),
      'Offboarding clearance remind btn',
    );
    await assertMinTouchHeight(
      offboardingPanel.getByTestId('hr-offboarding-sync-settlement-btn'),
      'Offboarding sync settlement btn',
    );
    await assertMinTouchHeight(
      offboardingPanel.getByTestId('hr-offboarding-settle-month'),
      'Offboarding settle leave month input',
    );
    await assertMinTouchHeight(
      offboardingPanel.getByTestId('hr-offboarding-settle-leave-btn'),
      'Offboarding settle leave btn',
    );
    await assertMinTouchHeight(
      offboardingPanel.getByTestId('hr-offboarding-assets-ly-btn'),
      'Offboarding assets Ly btn',
    );
    await assertMinTouchHeight(
      offboardingPanel.locator('label').filter({ has: offboardingPanel.getByTestId('hr-offboarding-confirm-revoke') }),
      'Offboarding confirm revoke checkbox label',
    );
    await assertMinTouchHeight(offboardingPanel.getByTestId('hr-offboarding-revoke-btn'), 'Offboarding revoke btn');

    // Trigger idempotent feedback badges on mobile too so 375px horizontal-wrap is verified with them visible.
    await offboardingPanel.getByTestId('hr-offboarding-clearance-remind-btn').click();
    await expect(offboardingPanel.getByTestId('hr-offboarding-remind-result')).toBeVisible();
    await offboardingPanel.getByTestId('hr-offboarding-sync-settlement-btn').click();
    await expect(offboardingPanel.getByTestId('hr-offboarding-sync-settlement-done')).toBeVisible();

    expect(
      await scanPanelA11y(page, 'hr-offboarding-panel', '375px /hr/employees offboarding panel'),
    ).toEqual([]);
  });

  expect(pageErrors).toEqual([]);
});
