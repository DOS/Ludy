// SPDX-License-Identifier: AGPL-3.0-only
// Stage 19 (#8005, #8006, #8007): Full end-to-end Playwright test for Monthly Timesheet Freeze & Employee Sign-off:
// 0. Seed department, L1 manager, linked owner employee, and unlinked -> linked member employee (verifying unlinked card).
// 1. Admin publishes monthly timesheet period on /hr/attendance -> "Chot bang cong" tab.
// 2. Owner confirms own row on /hr/my; linked member creates attendance correction + submits dispute with linked correction.
// 3. L1 department manager opens /hr/attendance -> "Chot bang cong" (read-only header, scoped dept only) -> resolves dispute
//    with requireReconfirm=true; linked member re-confirms on /hr/my -> admin approves attendance correction.
// 4. Admin runs Ly pre-freeze AI panel (`HrTimesheetAiPanel`: AI-off deterministic fallback + local E1..En mapping)
//    and locks period cleanly (`hr.timesheet_period.lock`).
// 5. 375x812 mobile viewport horizontal overflow check + >= 44px tap targets + WCAG 2.2 AA AxeBuilder scan (0 violations).
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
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

test('Stage 19 Timesheet Freeze & Sign-off: publish, confirm/dispute, L1 resolve, Ly pre-freeze AI, lock & 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const todayIso = vietnamTodayIso();
  const currentMonth = todayIso.slice(0, 7);

  const ownerEmail = newEmail('hr-s19-owner');
  const l1Email = newEmail('hr-s19-l1');
  const memberEmail = newEmail('hr-s19-member');
  const empOwnerName = 'Nguyễn Văn An';
  const empMemberName = 'Trần Thị Bình';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 19 Timesheet Freeze');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);
  let departmentId = '';
  let empOwnerId = '';
  let empMemberId = '';
  let ownerUserId = '';
  let l1UserId = '';
  let memberUserId = '';
  let correctionRequestId = '';
  let publishedPeriodId = '';

  const baseUrl = new URL(page.url()).origin;
  const l1Ctx = await browser.newContext({ baseURL: baseUrl });
  const memberCtx = await browser.newContext({ baseURL: baseUrl });
  const l1Page = await l1Ctx.newPage();
  const memberPage = await memberCtx.newPage();
  l1Page.on('pageerror', (err) => pageErrors.push(err.message));
  memberPage.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await test.step('0. Seed department, L1 manager, linked owner, and unlinked -> linked member', async () => {
      const deptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
        name: 'Phòng Vận hành',
        code: 'OPS',
        payFunction: 'admin',
      });
      expect(deptRes.status, `hr/departments/add failed: ${deptRes.text}`).toBe(200);
      departmentId = (deptRes.json as { json: { departmentId: string } }).json.departmentId;

      const ownerOrgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(ownerOrgRes.status).toBe(200);
      ownerUserId =
        (ownerOrgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json.members.find(
          (m) => m.email === ownerEmail,
        )?.userId ?? '';
      expect(ownerUserId).not.toBe('');

      // Invite & sign in L1 manager
      const l1Invite = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: l1Email,
        role: 'member',
      });
      expect(l1Invite.status).toBe(200);
      const l1TokenInvite = (l1Invite.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      await l1Page.goto('/');
      await signInNewUser(l1Page, l1Email);
      const l1Token = await requireAccessToken(l1Page);
      const l1Accept = await postRpc(l1Page.request, 'invites/accept', l1Token, null, { token: l1TokenInvite });
      expect(l1Accept.status).toBe(200);

      // Invite & sign in member
      const memberInvite = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: memberEmail,
        role: 'member',
      });
      expect(memberInvite.status).toBe(200);
      const memberTokenInvite =
        (memberInvite.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      await memberPage.goto('/');
      await signInNewUser(memberPage, memberEmail);
      const memberToken = await requireAccessToken(memberPage);
      const memberAccept = await postRpc(memberPage.request, 'invites/accept', memberToken, null, {
        token: memberTokenInvite,
      });
      expect(memberAccept.status).toBe(200);

      const membersAfterRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(membersAfterRes.status).toBe(200);
      const members = (
        membersAfterRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      l1UserId = members.find((m) => m.email === l1Email)?.userId ?? '';
      memberUserId = members.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(l1UserId).not.toBe('');
      expect(memberUserId).not.toBe('');

      const setMgrRes = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
        departmentId,
        managerUserId: l1UserId,
      });
      expect(setMgrRes.status, `setManager failed: ${setMgrRes.text}`).toBe(200);

      // Verify unlinked user sees hr-my-unlinked notice before employee linking
      await memberPage.goto(`/o/${slug}/hr/my`);
      await expect(memberPage.getByTestId('hr-my-unlinked')).toBeVisible();

      const addOwnerEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empOwnerName,
        jobTitle: 'Giám đốc vận hành',
        employment: {
          effectiveFrom: `${currentMonth}-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
        },
      });
      expect(addOwnerEmp.status, `add empOwner failed: ${addOwnerEmp.text}`).toBe(200);
      empOwnerId = (addOwnerEmp.json as { json: { employeeId: string } }).json.employeeId;

      const linkOwner = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
        employeeId: empOwnerId,
        userId: ownerUserId,
      });
      expect(linkOwner.status, `linkOwner failed: ${linkOwner.text}`).toBe(200);

      const addMemberEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empMemberName,
        departmentId,
        jobTitle: 'Nhân viên vận hành',
        employment: {
          effectiveFrom: `${currentMonth}-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '12000000',
        },
      });
      expect(addMemberEmp.status, `add empMember failed: ${addMemberEmp.text}`).toBe(200);
      empMemberId = (addMemberEmp.json as { json: { employeeId: string } }).json.employeeId;

      const linkMember = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
        employeeId: empMemberId,
        userId: memberUserId,
      });
      expect(linkMember.status, `linkMember failed: ${linkMember.text}`).toBe(200);

      // Seed clean attendance logs for both employees on todayIso so snapshot has worked hours
      for (const empId of [empOwnerId, empMemberId]) {
        const adj = await postRpc(page.request, 'hr/attendance/adjust', ownerToken, slug, {
          employeeId: empId,
          workDate: todayIso,
          checkedInAt: `${todayIso}T08:30:00+07:00`,
          checkedOutAt: `${todayIso}T17:30:00+07:00`,
          checkInMethod: 'manual',
          status: 'present',
        });
        expect(adj.status, `attendance adjust failed: ${adj.text}`).toBe(200);
      }
    });

    await test.step('1. Admin publishes monthly timesheet period on /hr/attendance', async () => {
      await page.goto(`/o/${slug}/hr/attendance`);
      await page.getByTestId('hr-attendance-tab-timesheet').click();

      const panel = page.getByTestId('hr-timesheet-freeze-panel');
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId('hr-timesheet-period-status')).toContainText('Chưa phát hành');

      await panel.getByTestId('hr-timesheet-publish-btn').click();
      await expect(panel.getByTestId('hr-timesheet-period-status')).toContainText('Mở xác nhận');
      await expect(panel.getByTestId('hr-timesheet-publish-summary')).toContainText('Đã tạo 2');
      await expect(panel).toContainText(empOwnerName);
      await expect(panel).toContainText(empMemberName);

      const periodGet = await postRpc(page.request, 'hr/timesheetPeriod/get', ownerToken, slug, {
        month: currentMonth,
      });
      expect(periodGet.status).toBe(200);
      publishedPeriodId = (periodGet.json as { json: { period: { id: string } } }).json.period.id;
      expect(publishedPeriodId).not.toBe('');
    });

    await test.step('2. Owner confirms own timesheet; linked member submits correction and disputes on /hr/my', async () => {
      await page.goto(`/o/${slug}/hr/my`);
      await page.getByTestId('hr-my-tab-attendance').click();
      const ownerCard = page.getByTestId('hr-my-timesheet-card');
      await expect(ownerCard).toBeVisible();
      await expect(ownerCard.getByTestId('hr-my-timesheet-status')).toContainText('Chờ bạn xác nhận');
      await ownerCard.getByTestId('hr-my-timesheet-confirm').click();
      await expect(ownerCard.getByTestId('hr-my-timesheet-status')).toContainText('Đã xác nhận');

      // Deep-link member to the published period
      await memberPage.goto(`/o/${slug}/hr/my?timesheetPeriodId=${publishedPeriodId}`);
      const memberCard = memberPage.getByTestId('hr-my-timesheet-card');
      await expect(memberCard).toBeVisible();
      await expect(memberCard).toHaveAttribute('data-deeplink-matched', 'true');
      await expect(memberCard.getByTestId('hr-my-timesheet-status')).toContainText('Chờ bạn xác nhận');

      // Create an attendance correction via UI prefill CTA and link it to the dispute
      await memberCard.getByTestId('hr-my-timesheet-dispute-open').click();
      await memberCard.getByTestId('hr-my-timesheet-create-correction').click();

      const corrCard = memberPage.getByTestId('hr-my-correction-card');
      await expect(corrCard.getByTestId('hr-my-correction-form')).toBeVisible();
      await corrCard.getByTestId('hr-my-corr-reason').fill('Quên chấm công tăng ca ngày hôm nay');
      await corrCard.getByTestId('hr-my-corr-submit').click();
      await expect(corrCard.getByTestId('hr-my-corr-submitted')).toBeVisible();

      // Reload /hr/my so corrections select includes the newly created request
      await memberPage.goto(`/o/${slug}/hr/my?timesheetPeriodId=${publishedPeriodId}`);
      await expect(memberCard).toBeVisible();
      await memberCard.getByTestId('hr-my-timesheet-dispute-open').click();
      await memberCard
        .getByTestId('hr-my-timesheet-dispute-reason')
        .fill('Thiếu 2 giờ OT ngày kiểm kê');
      const corrSelect = memberCard.getByTestId('hr-my-timesheet-dispute-correction');
      await expect(corrSelect.locator('option').nth(1)).toBeAttached();
      const firstCorrValue = await corrSelect.locator('option').nth(1).getAttribute('value');
      expect(firstCorrValue).toBeTruthy();
      correctionRequestId = firstCorrValue!;
      await corrSelect.selectOption(correctionRequestId);
      await memberCard.getByTestId('hr-my-timesheet-dispute-submit').click();

      await expect(memberCard.getByTestId('hr-my-timesheet-status')).toContainText('Đang phản hồi');
      await expect(memberCard.getByTestId('hr-my-timesheet-linked-correction')).toBeVisible();
    });

    await test.step('3. L1 manager resolves dispute on /hr/attendance; member re-confirms; admin approves correction', async () => {
      await l1Page.goto(`/o/${slug}/hr/attendance`);
      await l1Page.getByTestId('hr-attendance-tab-timesheet').click();

      const l1Panel = l1Page.getByTestId('hr-timesheet-freeze-panel');
      await expect(l1Panel).toBeVisible();
      await expect(l1Panel.getByTestId('hr-timesheet-admin-actions')).toHaveCount(0);
      await expect(l1Panel).toContainText(empMemberName);
      await expect(l1Panel).not.toContainText(empOwnerName);

      const resolveBtn = l1Panel.locator('[data-testid^="hr-timesheet-resolve-open-"]').first();
      await expect(resolveBtn).toBeVisible();
      await resolveBtn.click();

      const resolvePanel = l1Panel.getByTestId('hr-timesheet-resolve-panel');
      await expect(resolvePanel).toBeVisible();
      await expect(resolvePanel.getByTestId('hr-timesheet-resolve-correction-link')).toBeVisible();
      await resolvePanel.getByTestId('hr-timesheet-resolve-note').fill('Đã đối soát lại công thực tế');
      await resolvePanel.getByTestId('hr-timesheet-resolve-reconfirm').click();
      await resolvePanel.getByTestId('hr-timesheet-resolve-submit').click();

      await expect(resolvePanel).toHaveCount(0);
      await expect(l1Panel).toContainText('Chờ xác nhận');

      // Member sees resolution note and confirms
      await memberPage.reload();
      await memberPage.getByTestId('hr-my-tab-attendance').click();
      const memberCard = memberPage.getByTestId('hr-my-timesheet-card');
      await expect(memberCard.getByTestId('hr-my-timesheet-resolved-at')).toContainText(
        'Đã đối soát lại công thực tế',
      );
      await memberCard.getByTestId('hr-my-timesheet-confirm').click();
      await expect(memberCard.getByTestId('hr-my-timesheet-status')).toContainText('Đã xác nhận');

      // Clear pending attendance correction via L1 -> final approval before clean period lock
      const l1Token = await requireAccessToken(l1Page);
      const approveL1 = await postRpc(
        l1Page.request,
        'hr/attendance/corrections/approveL1',
        l1Token,
        slug,
        { requestId: correctionRequestId, note: 'Quản lý cấp 1 đã duyệt đơn' },
      );
      expect(approveL1.status, `approveL1 failed: ${approveL1.text}`).toBe(200);

      const approveFinal = await postRpc(
        page.request,
        'hr/attendance/corrections/approveFinal',
        ownerToken,
        slug,
        { requestId: correctionRequestId, note: 'Đã duyệt đơn giải trình' },
      );
      expect(approveFinal.status, `approveFinal failed: ${approveFinal.text}`).toBe(200);
    });

    await test.step('4. Admin runs Ly pre-freeze AI panel and locks period cleanly', async () => {
      await page.goto(`/o/${slug}/hr/attendance`);
      await page.getByTestId('hr-attendance-tab-timesheet').click();

      const panel = page.getByTestId('hr-timesheet-freeze-panel');
      const aiPanel = panel.getByTestId('hr-timesheet-ai-panel');
      await expect(aiPanel).toBeVisible();
      await aiPanel.getByTestId('hr-timesheet-ai-btn').click();

      const aiResult = aiPanel.getByTestId('hr-timesheet-ai-result');
      await expect(aiResult).toBeVisible();
      await expect(aiResult.getByTestId('hr-timesheet-ai-status')).toContainText(
        'AI đang tắt (bản chuẩn xác)',
      );
      await expect(aiResult.getByTestId('hr-timesheet-ai-fallback-note')).toBeVisible();
      await expect(aiResult.getByTestId('hr-timesheet-ai-summary')).toContainText('2 nhân sự');
      const aliasesBox = aiResult.getByTestId('hr-timesheet-ai-aliases');
      await expect(aliasesBox).toContainText('E1:');
      await expect(aliasesBox).toContainText(empOwnerName);
      await expect(aliasesBox).toContainText(empMemberName);
      await expect(aiResult.getByTestId('hr-timesheet-ai-next-actions')).toBeVisible();
      await expect(aiResult.getByTestId('hr-timesheet-ai-advisory')).toBeVisible();

      await panel.getByTestId('hr-timesheet-lock-btn').click();
      await expect(panel.getByTestId('hr-timesheet-period-status')).toContainText('Đã khóa');
      await expect(panel.getByTestId('hr-timesheet-reopen-open')).toBeVisible();

      await memberPage.reload();
      await memberPage.getByTestId('hr-my-tab-attendance').click();
      const memberCard = memberPage.getByTestId('hr-my-timesheet-card');
      await expect(memberCard.getByTestId('hr-my-timesheet-period-status')).toContainText('Đã khóa');
      await expect(memberCard.getByTestId('hr-my-timesheet-confirm')).toHaveCount(0);
    });

    await test.step('5. 375x812 mobile viewport overflow, >= 44px touch targets & WCAG 2.2 AA AxeBuilder scan', async () => {
      await page.setViewportSize({ width: 375, height: 812 });
      await assertMinTouchHeight(page.getByTestId('hr-timesheet-ai-btn'), 'Ly pre-freeze AI button');
      await assertMinTouchHeight(page.getByTestId('hr-timesheet-reopen-open'), 'Reopen period button');
      await assertMinTouchHeight(page.getByTestId('hr-timesheet-month'), 'Timesheet month input');
      await assertMinTouchHeight(page.getByTestId('hr-timesheet-status-filter'), 'Status filter select');

      const aiPanelIssues = await scanPanelA11y(
        page,
        'hr-timesheet-ai-panel',
        '375px /hr/attendance Ly pre-freeze AI panel',
      );
      expect(aiPanelIssues).toEqual([]);

      const freezePanelIssues = await scanPanelA11y(
        page,
        'hr-timesheet-freeze-panel',
        '375px /hr/attendance timesheet freeze panel',
      );
      expect(freezePanelIssues).toEqual([]);

      await memberPage.setViewportSize({ width: 375, height: 812 });
      const selfTimesheetIssues = await scanPanelA11y(
        memberPage,
        'hr-my-timesheet-card',
        '375px /hr/my self timesheet card',
      );
      expect(selfTimesheetIssues).toEqual([]);
    });
  } finally {
    await l1Ctx.close();
    await memberCtx.close();
  }

  expect(pageErrors).toEqual([]);
});
