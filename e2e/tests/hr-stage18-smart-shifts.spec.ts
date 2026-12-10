// SPDX-License-Identifier: AGPL-3.0-only
// Stage 18 (#7864, #7865, #7866): Full end-to-end Playwright test for Smart Shifts:
// 1. Manager seeds/creates shift templates & assigns shift -> Copy Week into Draft -> Create Open Shift Slot.
// 2. Employee navigates to /hr/my -> Attendance/Shifts -> claims Open Shift (`hr.self.shift.open_claim.submit`).
// 3. Manager approves claim (slot auto-fills) + runs Ly schedule check (`HrShiftScheduleAiPanel` AI-off fallback
//    with local `E1: <Name>` badges) + Publishes Week.
// 4. Employee verifies published shift on /hr/my.
// 5. 375x812 mobile viewport horizontal overflow check + WCAG 2.2 AA AxeBuilder scan (0 violations).
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const DAY_MS = 86_400_000;

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function mondayOfWeekIso(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utc = Date.UTC(y!, m! - 1, d!);
  const dow = new Date(utc).getUTCDay();
  const offset = (dow + 6) % 7;
  return new Date(utc - offset * DAY_MS).toISOString().slice(0, 10);
}

function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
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

test('Stage 18 Smart Shifts: template, copy-week draft, open-shift pickup, Ly schedule check, publish & 375px a11y', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const todayIso = vietnamTodayIso();
  const thisWeekMonday = mondayOfWeekIso(todayIso);
  const nextWeekMonday = addDaysIso(thisWeekMonday, 7);
  const openSlotDate = addDaysIso(nextWeekMonday, 2);

  const ownerEmail = newEmail('hr-s18-owner');
  const memberEmail = newEmail('hr-s18-member');
  const empOwnerName = 'Nguyễn Văn An';
  const empMemberName = 'Trần Thị Bình';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 18 Smart Shifts');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);
  let empOwnerId = '';
  let empMemberId = '';
  let memberUserId = '';

  const memberCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
  const memberPage = await memberCtx.newPage();
  memberPage.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await test.step('0. Seed active employees and invite/link member user', async () => {
      const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: memberEmail,
        role: 'member',
      });
      expect(inviteRes.status, `org/invite failed: ${inviteRes.text}`).toBe(200);
      const acceptPath = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath;
      const inviteToken = acceptPath.split('#')[1] ?? '';
      expect(inviteToken).not.toBe('');

      await memberPage.goto('/');
      await signInNewUser(memberPage, memberEmail);
      const memberToken = await requireAccessToken(memberPage);
      const acceptRes = await postRpc(memberPage.request, 'invites/accept', memberToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status, `invites/accept failed: ${acceptRes.text}`).toBe(200);

      const memberOrgRes = await postRpc(memberPage.request, 'org/get', memberToken, slug, {});
      expect(memberOrgRes.status).toBe(200);
      const members = (
        memberOrgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      memberUserId = members.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(memberUserId).not.toBe('');

      const addOwnerEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empOwnerName,
        jobTitle: 'Trưởng ca',
        employment: {
          effectiveFrom: `${todayIso.slice(0, 7)}-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      });
      expect(addOwnerEmp.status, `add emp1 failed: ${addOwnerEmp.text}`).toBe(200);
      empOwnerId = (addOwnerEmp.json as { json: { employeeId: string } }).json.employeeId;

      const addMemberEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empMemberName,
        jobTitle: 'Nhân viên vận hành',
        employment: {
          effectiveFrom: `${todayIso.slice(0, 7)}-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '12000000',
        },
      });
      expect(addMemberEmp.status, `add emp2 failed: ${addMemberEmp.text}`).toBe(200);
      empMemberId = (addMemberEmp.json as { json: { employeeId: string } }).json.employeeId;

      const linkRes = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
        employeeId: empMemberId,
        userId: memberUserId,
      });
      expect(linkRes.status, `linkMember failed: ${linkRes.text}`).toBe(200);
    });

    await test.step('1. Manager seeds templates, assigns shift, copies week into draft, and creates open shift slot', async () => {
      await page.goto(`/o/${slug}/hr/attendance`);
      await page.getByTestId('hr-attendance-tab-shifts').click();

      const shiftsPanel = page.getByTestId('hr-shifts-panel');
      await expect(shiftsPanel).toBeVisible();

      await shiftsPanel.getByTestId('hr-shifts-seed-defaults').click();
      await expect(shiftsPanel.getByTestId('hr-shifts-grid')).toBeVisible();

      // Assign empOwner on thisWeekMonday
      const cellBtn = shiftsPanel.getByTestId(`hr-shift-cell-${empOwnerId}-${thisWeekMonday}`);
      await expect(cellBtn).toBeVisible();
      await cellBtn.click();
      const cellForm = shiftsPanel.getByTestId('hr-shifts-cell-form');
      await expect(cellForm).toBeVisible();
      await cellForm.getByTestId('hr-shifts-cell-save').click();
      await expect(cellBtn).toContainText('Đã phát hành');

      // Copy week into nextWeekMonday as draft
      await shiftsPanel.getByTestId('hr-shifts-copy-open').click();
      const copyForm = shiftsPanel.getByTestId('hr-shifts-copy-form');
      await expect(copyForm).toBeVisible();
      await expect(copyForm.getByTestId('hr-shifts-copy-source')).toHaveValue(thisWeekMonday);
      await expect(copyForm.getByTestId('hr-shifts-copy-target')).toHaveValue(nextWeekMonday);
      await expect(copyForm.getByTestId('hr-shifts-copy-status')).toHaveValue('draft');
      await copyForm.getByTestId('hr-shifts-copy-submit').click();

      await expect(shiftsPanel.getByTestId('hr-shifts-copy-result')).toContainText('Đã tạo 1 ca mới');
      await expect(shiftsPanel.getByTestId('hr-shifts-publish-counts')).toContainText('1 ca nháp');

      // Create an open shift slot on openSlotDate (Wednesday of nextWeekMonday)
      await shiftsPanel.getByTestId('hr-shifts-open-slot-new').click();
      const openSlotForm = shiftsPanel.getByTestId('hr-shifts-open-slot-form');
      await expect(openSlotForm).toBeVisible();
      await openSlotForm.getByTestId('hr-shifts-open-slot-date').fill(openSlotDate);
      await openSlotForm.getByTestId('hr-shifts-open-slot-count').fill('1');
      await openSlotForm.getByTestId('hr-shifts-open-slot-note').fill('Ca trống thứ Tư');
      await openSlotForm.getByTestId('hr-shifts-open-slot-submit').click();

      const openSlotsList = shiftsPanel.getByTestId('hr-shifts-open-slots-list');
      await expect(openSlotsList).toBeVisible();
      await expect(openSlotsList).toContainText(openSlotDate);
      await expect(openSlotsList).toContainText('0/1 đã nhận');
      await expect(openSlotsList).toContainText('Đang mở');
    });

    await test.step('2. Employee navigates to /hr/my -> Attendance/Shifts and claims Open Shift', async () => {
      await memberPage.goto(`/o/${slug}/hr/my`);
      await memberPage.getByTestId('hr-my-tab-attendance').click();

      const selfShiftsCard = memberPage.getByTestId('hr-my-shifts-card');
      await expect(selfShiftsCard).toBeVisible();
      await selfShiftsCard.getByTestId('hr-my-shifts-next').click();

      const openList = selfShiftsCard.getByTestId('hr-my-open-slots-list');
      await expect(openList).toContainText(openSlotDate);
      const claimBtn = openList.locator('[data-testid^="hr-my-open-slot-claim-"]').first();
      await expect(claimBtn).toBeVisible();
      await claimBtn.click();

      const statusBadge = openList.locator('[data-testid^="hr-my-open-slot-status-"]').first();
      await expect(statusBadge).toContainText('Chờ duyệt');
    });

    await test.step('3. Manager approves claim, runs Ly schedule check, and publishes week', async () => {
      await page.reload();
      await page.getByTestId('hr-attendance-tab-shifts').click();

      const shiftsPanel = page.getByTestId('hr-shifts-panel');
      await expect(shiftsPanel).toBeVisible();
      await shiftsPanel.getByTestId('hr-shifts-next-week').click();

      const claimsList = shiftsPanel.getByTestId('hr-shifts-open-claims-list');
      await expect(claimsList).toBeVisible();
      await expect(claimsList).toContainText(empMemberName);
      await expect(claimsList).toContainText('Chờ duyệt');

      await claimsList.locator('[data-testid^="hr-open-claim-approve-"]').first().click();
      await expect(claimsList).toContainText('Đã duyệt');

      const openSlotsList = shiftsPanel.getByTestId('hr-shifts-open-slots-list');
      await expect(openSlotsList).toContainText('1/1 đã nhận');
      await expect(openSlotsList).toContainText('Đã đủ người');

      // Run Ly weekly shift schedule check (deterministic AI-off fallback + local E1..En mapping)
      const aiPanel = shiftsPanel.getByTestId('hr-shift-schedule-ai-panel');
      await expect(aiPanel).toBeVisible();
      await aiPanel.getByTestId('hr-shift-schedule-ai-btn').click();

      const aiResult = aiPanel.getByTestId('hr-shift-schedule-ai-result');
      await expect(aiResult).toBeVisible();
      await expect(aiResult.getByTestId('hr-shift-schedule-ai-status')).toContainText(
        'AI đang tắt (bản chuẩn xác)',
      );
      await expect(aiResult.getByTestId('hr-shift-schedule-ai-summary')).toContainText('2 ca phân công');
      await expect(aiResult.getByTestId('hr-shift-schedule-ai-summary')).toContainText('1 nháp');
      const aliasesBox = aiResult.getByTestId('hr-shift-schedule-ai-aliases');
      await expect(aliasesBox).toContainText('E1:');
      await expect(aliasesBox).toContainText(empOwnerName);
      await expect(aliasesBox).toContainText(empMemberName);
      await expect(aiResult.getByTestId('hr-shift-schedule-ai-next-actions')).toBeVisible();
      await expect(aiResult.getByTestId('hr-shift-schedule-ai-advisory')).toBeVisible();

      // Publish the week
      await shiftsPanel.getByTestId('hr-shifts-publish-open').click();
      const publishForm = shiftsPanel.getByTestId('hr-shifts-publish-form');
      await expect(publishForm).toBeVisible();
      await publishForm.getByTestId('hr-shifts-publish-submit').click();

      await expect(shiftsPanel.getByTestId('hr-shifts-publish-result')).toContainText('Đã phát hành 1 ca');
      await expect(shiftsPanel.getByTestId('hr-shifts-publish-counts')).toContainText('2 ca đã phát hành');
    });

    await test.step('4. Employee verifies published shift on /hr/my', async () => {
      await memberPage.reload();
      await memberPage.getByTestId('hr-my-tab-attendance').click();

      const selfShiftsCard = memberPage.getByTestId('hr-my-shifts-card');
      await expect(selfShiftsCard).toBeVisible();
      await selfShiftsCard.getByTestId('hr-my-shifts-next').click();

      await expect(selfShiftsCard.getByTestId(`hr-my-shift-row-${openSlotDate}`)).toBeVisible();
    });

    await test.step('5. 375x812 mobile viewport horizontal overflow & WCAG 2.2 AA AxeBuilder scan', async () => {
      await page.setViewportSize({ width: 375, height: 812 });
      const aiPanelIssues = await scanPanelA11y(
        page,
        'hr-shift-schedule-ai-panel',
        '375px /hr/attendance Ly schedule check',
      );
      expect(aiPanelIssues).toEqual([]);

      const shiftsPanelIssues = await scanPanelA11y(
        page,
        'hr-shifts-panel',
        '375px /hr/attendance shifts panel',
      );
      expect(shiftsPanelIssues).toEqual([]);

      await memberPage.setViewportSize({ width: 375, height: 812 });
      const selfShiftsIssues = await scanPanelA11y(
        memberPage,
        'hr-my-shifts-card',
        '375px /hr/my self shifts card',
      );
      expect(selfShiftsIssues).toEqual([]);
    });
  } finally {
    await memberCtx.close();
  }

  expect(pageErrors).toEqual([]);
});
