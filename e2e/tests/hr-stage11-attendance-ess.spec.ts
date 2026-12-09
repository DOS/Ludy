// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11A-D, 12A/B/D & 14A (#7050): End-to-end Playwright audit test on live Docker Compose (AI OFF)
// covering /hr/attendance (holiday calendar + OT cap, leave carryover, CSV import + reconcile, approval hub + OOO delegation),
// /hr/my & /hr/employees (ESS profile/bank change + verification letter PDF, kudos/recognition, document vault, Action Feed),
// 375x812 mobile overflow checks, and plain-member RBAC checks.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==',
  'base64',
);

function vietnamDateContext(): { todayVn: string; currentYear: number; weekdayDate: string; holidayDate: string } {
  const todayVn = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
  const currentYear = Number(todayVn.slice(0, 4));
  const currentMonthPrefix = todayVn.slice(0, 7);
  const candidateHoliday = `${currentYear}-08-15`;
  const holidayDate = todayVn === candidateHoliday ? `${currentYear}-08-16` : candidateHoliday;

  // Pick a guaranteed Mon-Fri date in the current month that does not collide with holidayDate.
  let weekdayDate = `${currentMonthPrefix}-01`;
  for (let day = 1; day <= 28; day += 1) {
    const candidate = `${currentMonthPrefix}-${String(day).padStart(2, '0')}`;
    const dow = new Date(`${candidate}T12:00:00Z`).getUTCDay();
    if (dow >= 1 && dow <= 5 && candidate !== holidayDate) {
      weekdayDate = candidate;
      break;
    }
  }
  return { todayVn, currentYear, weekdayDate, holidayDate };
}

async function enrollTotp(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận' }).click();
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
): Promise<{ status: number; json: unknown }> {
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
  return { status: response.status(), json };
}

test('Stage 11A-D, 12A/B/D & 14A (#7050): /hr/attendance, /hr/my, /hr/employees Action Feed, mobile 375px & RBAC', async ({
  page,
  browser,
}) => {
  const { todayVn, currentYear, weekdayDate, holidayDate } = vietnamDateContext();
  const ownerEmail = newEmail('hr-stage11-owner');
  const memberEmail = newEmail('hr-stage11-member');
  const ownerEmpName = 'Nguyễn Văn Tự Phục Vụ';
  const memberEmpName = 'Trần Thị Đồng Nghiệp';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Nhân Sự Stage 11');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);
  let memberToken = '';
  let memberUserId = '';
  let leaveRequestId = '';

  await test.step('seed linked owner employee, invite plain member, and submit member leave request for Approval Hub', async () => {
    const addEmp1 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: ownerEmpName,
      taxCode: '8123456789',
      employment: {
        effectiveFrom: `${currentYear - 1}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
      },
    });
    expect(addEmp1.status).toBe(200);
    const emp1Id = (addEmp1.json as { json: { employeeId: string } }).json.employeeId;

    const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
    expect(orgRes.status).toBe(200);
    const orgMembers = (orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json.members;
    const ownerUserId = orgMembers.find((m) => m.email === ownerEmail)?.userId ?? orgMembers[0]?.userId ?? '';
    expect(ownerUserId).not.toBe('');

    const linkOwner = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: emp1Id,
      userId: ownerUserId,
    });
    expect(linkOwner.status).toBe(200);

    const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
      email: memberEmail,
      role: 'member',
    });
    expect(inviteRes.status).toBe(200);
    const acceptPath = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath;
    const inviteToken = acceptPath.split('#')[1] ?? '';
    expect(inviteToken).not.toBe('');

    const memberContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const memberPage = await memberContext.newPage();
      await signInNewUser(memberPage, memberEmail);
      memberToken = await requireAccessToken(memberPage);

      const acceptRes = await postRpc(memberPage.request, 'invites/accept', memberToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status).toBe(200);

      const memberOrgRes = await postRpc(memberPage.request, 'org/get', memberToken, slug, {});
      expect(memberOrgRes.status).toBe(200);
      const membersAfter = (
        memberOrgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      memberUserId = membersAfter.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(memberUserId).not.toBe('');
    } finally {
      await memberContext.close();
    }

    const addEmp2 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: memberEmpName,
      employment: {
        effectiveFrom: `${currentYear - 1}-06-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    expect(addEmp2.status).toBe(200);
    const emp2Id = (addEmp2.json as { json: { employeeId: string } }).json.employeeId;

    const linkMember = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: emp2Id,
      userId: memberUserId,
    });
    expect(linkMember.status).toBe(200);

    const leaveRes = await postRpc(page.request, 'hr/self/leave/submit', memberToken, slug, {
      startOn: weekdayDate,
      endOn: weekdayDate,
      kind: 'annual_leave',
      days: '1',
      reason: 'Xin nghỉ phép kiểm thử E2E',
    });
    expect(leaveRes.status).toBe(200);
    leaveRequestId = (leaveRes.json as { json: { requestId: string } }).json.requestId;
    expect(leaveRequestId).not.toBe('');
  });

  await test.step('Step 1 (/hr/attendance): holiday calendar, OT cap, leave carryover, CSV import, and Approval Hub + OOO delegation', async () => {
    await page.goto(`/o/${slug}/hr/attendance`);

    // S11-1: Org holiday calendar override + Annual OT cap tracker (200h -> 300h)
    const holidayCard = page.getByTestId('hr-attendance-holiday-calendar');
    await expect(holidayCard).toBeVisible();
    await holidayCard.getByTestId('hr-holiday-date').fill(holidayDate);
    await holidayCard.getByTestId('hr-holiday-kind').selectOption('holiday');
    await holidayCard.getByTestId('hr-holiday-label').fill('Ngày nghỉ công ty E2E');
    await holidayCard.getByTestId('hr-holiday-save').click();
    await expect(holidayCard.getByTestId('hr-holiday-row').filter({ hasText: 'Ngày nghỉ công ty E2E' })).toBeVisible();

    const otCapCard = page.getByTestId('hr-attendance-ot-cap-card');
    await expect(otCapCard).toBeVisible();
    await expect(otCapCard).toContainText('200');
    await otCapCard.getByTestId('hr-ot-annual-cap-select').selectOption('300');
    await expect(otCapCard.getByTestId('hr-ot-annual-cap-select')).toHaveValue('300');

    // S11-2: Leave carry-over preview computes carried balance from prior year
    const carryoverPanel = page.getByTestId('hr-leave-carryover-panel');
    await expect(carryoverPanel).toBeVisible();
    await carryoverPanel.getByTestId('hr-carryover-preview-btn').click();
    await expect(carryoverPanel.getByTestId('hr-carryover-row').first()).toBeVisible();

    // S12-4: CSV punch sheet upload, preview, and reconcile commit
    await page.getByTestId('hr-attendance-open-import').click();
    const importPanel = page.getByTestId('hr-attendance-import-panel');
    await expect(importPanel).toBeVisible();

    const csvContent = [
      'Mã CC,Tên nhân viên,Ngày,Vào 1,Ra 1,Ghi chú',
      `${ownerEmail},${ownerEmpName},${todayVn},08:00,17:30,Ca hành chính E2E`,
      `${memberEmail},${memberEmpName},${todayVn},08:15,,Quên chấm ra E2E`,
    ].join('\n');

    await importPanel.getByTestId('hr-attendance-import-file').setInputFiles({
      name: 'ronald-jack-e2e.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(csvContent, 'utf8'),
    });
    const importPreview = importPanel.getByTestId('hr-attendance-import-preview');
    await expect(importPreview).toBeVisible();
    await expect(importPreview.locator('[data-testid^="hr-import-row-"]').first()).toContainText(ownerEmpName);

    await importPanel.getByTestId('hr-attendance-import-commit-btn').click();
    await expect(importPanel.getByTestId('hr-attendance-import-committed')).toBeVisible();

    // S12-2: Unified Approval Hub inbox batch approve + Ly deterministic triage (AI off) + OOO delegation create/revoke
    await page.getByTestId('hr-attendance-tab-approvals').click();
    const hub = page.getByTestId('hr-approval-hub-panel');
    await expect(hub).toBeVisible();

    const leaveRow = hub.getByTestId(`hr-hub-row-leave_request-${leaveRequestId}`);
    await expect(leaveRow).toBeVisible();
    await hub.getByTestId('hr-hub-select-clean').click();
    await hub.getByTestId('hr-hub-batch-approve').click();
    await expect(hub.getByTestId('hr-hub-batch-result')).toBeVisible();

    await hub.getByTestId('hr-hub-ly-triage-btn').click();
    await expect(hub.getByTestId('hr-hub-ly-triage-card').locator('p.font-medium')).toBeVisible();

    const delegationCard = hub.getByTestId('hr-hub-delegation-card');
    await expect(delegationCard.locator(`[data-testid="hr-del-delegate"] option[value="${memberUserId}"]`)).toBeAttached();
    await delegationCard.getByTestId('hr-del-delegate').selectOption(memberUserId);
    await delegationCard.getByTestId('hr-del-note').fill('Ủy quyền duyệt đơn L1 E2E');
    await delegationCard.getByTestId('hr-del-create-btn').click();

    const delRow = delegationCard.locator('[data-testid^="hr-del-row-"]').filter({ hasText: 'Ủy quyền duyệt đơn L1 E2E' });
    await expect(delRow).toBeVisible();
    await delRow.locator('[data-testid^="hr-del-revoke-"]').click();
    await expect(delRow.locator('[data-testid^="hr-del-revoke-"]')).toHaveCount(0);
  });

  await test.step('Step 2 (/hr/my & /hr/employees): ESS profile/letter + PDF, kudos, doc vault, and Action Feed', async () => {
    await page.goto(`/o/${slug}/hr/my`);
    await page.getByTestId('hr-my-tab-profile').click();

    // S11-3 (ESS submit): contact change + employment verification letter
    const profileCard = page.getByTestId('hr-my-profile-change-card');
    await expect(profileCard).toBeVisible();
    await profileCard.getByTestId('hr-my-profile-kind').selectOption('contact');
    await profileCard.getByTestId('hr-my-profile-phone').fill('0900000009');
    await profileCard.getByTestId('hr-my-profile-reason').fill('Đổi số điện thoại E2E');
    await profileCard.getByTestId('hr-my-profile-submit').click();
    await expect(profileCard.getByTestId('hr-my-profile-submit-success')).toBeVisible();
    await expect(profileCard.getByTestId('hr-my-profile-request-row').filter({ hasText: '0900000009' })).toBeVisible();

    const letterCard = page.getByTestId('hr-my-employment-letter-card');
    await expect(letterCard).toBeVisible();
    await letterCard.getByTestId('hr-my-letter-kind').selectOption('employment_verification');
    await letterCard.getByTestId('hr-my-letter-purpose').fill('Xác nhận công tác E2E');
    await letterCard.getByTestId('hr-my-letter-submit').click();
    await expect(letterCard.getByTestId('hr-my-letter-submit-success')).toBeVisible();
    await expect(
      letterCard.getByTestId('hr-my-letter-request-row').filter({ hasText: 'Xác nhận công tác E2E' }),
    ).toBeVisible();

    // S12-1 (Self document vault): checklist visible + upload synthetic PNG doc
    const myDocs = page.getByTestId('hr-my-documents');
    await expect(myDocs).toBeVisible();
    await expect(myDocs.getByTestId('hr-my-doc-checklist')).toBeVisible();
    await myDocs.getByTestId('hr-my-doc-upload-toggle').click();
    await myDocs.getByTestId('hr-my-doc-kind').selectOption('cccd_id');
    await myDocs.getByTestId('hr-my-doc-title').fill('CCCD E2E Test');
    await Promise.all([
      page.waitForResponse((res) => res.url().includes('/api/files') && res.ok()),
      myDocs.getByTestId('hr-my-doc-file').setInputFiles({
        name: 'cccd-e2e.png',
        mimeType: 'image/png',
        buffer: PNG_1X1,
      }),
    ]);
    await expect(myDocs.getByTestId('hr-my-doc-submit-btn')).toBeEnabled();
    await myDocs.getByTestId('hr-my-doc-submit-btn').click();
    await expect(myDocs.getByTestId('hr-my-doc-row').filter({ hasText: 'CCCD E2E Test' })).toBeVisible();

    // S11-4 (Self peer kudos): send kudos to linked peer employee
    await page.getByTestId('hr-my-tab-overview').click();
    const myRd = page.getByTestId('hr-my-recognition-discipline');
    await expect(myRd).toBeVisible();
    await myRd.getByTestId('hr-my-kudos-toggle').click();
    await myRd.getByTestId('hr-my-kudos-title').fill('Cảm ơn hỗ trợ sprint E2E');
    await myRd.getByTestId('hr-my-kudos-submit').click();
    await expect(myRd.getByTestId('hr-my-kudos-item').filter({ hasText: 'Cảm ơn hỗ trợ sprint E2E' })).toBeVisible();

    // Switch to /hr/employees
    await page.goto(`/o/${slug}/hr/employees`);

    // S14-1: HrActionFeedPanel renders zero-cost deterministic brief + bucket filter pills toggle cleanly
    const actionFeed = page.getByTestId('hr-action-feed-panel');
    await expect(actionFeed).toBeVisible();
    await expect(actionFeed.getByTestId('hr-action-feed-zero-cost')).toBeVisible();
    await expect(actionFeed.getByTestId('hr-action-feed-brief')).toBeVisible();
    await actionFeed.getByTestId('hr-action-feed-filter-urgent').click();
    await expect(actionFeed.getByTestId('hr-action-feed-filter-urgent')).toHaveAttribute('aria-pressed', 'true');
    await actionFeed.getByTestId('hr-action-feed-filter-all').click();
    await expect(actionFeed.getByTestId('hr-action-feed-filter-all')).toHaveAttribute('aria-pressed', 'true');

    // S12-1 (Admin Document Vault): checklist matrix + uploaded row + approve + Ly gap summary (AI off)
    await page.getByTestId('hr-employees-tab-records').click();
    const docsWorkspace = page.getByTestId('hr-employee-documents-workspace');
    await expect(docsWorkspace).toBeVisible();
    await expect(docsWorkspace.getByTestId('hr-doc-checklist-matrix')).toBeVisible();
    const docRow = docsWorkspace.getByTestId('hr-doc-row').filter({ hasText: 'CCCD E2E Test' });
    await expect(docRow).toBeVisible();
    await docRow.getByTestId('hr-doc-approve-btn').click();
    await expect(docRow.getByTestId('hr-doc-approve-btn')).toHaveCount(0);
    await docsWorkspace.getByTestId('hr-doc-ly-summary-btn').click();
    await expect(docsWorkspace.getByTestId('hr-doc-ly-summary')).toBeVisible();

    // S11-4 (Admin Recognition & Discipline): kudos visible + add recognition record
    const rdWorkspace = page.getByTestId('hr-rd-workspace');
    await expect(rdWorkspace).toBeVisible();
    await expect(rdWorkspace.getByTestId('hr-rd-row').filter({ hasText: 'Cảm ơn hỗ trợ sprint E2E' })).toBeVisible();
    await rdWorkspace.getByTestId('hr-rd-add-btn').click();
    await rdWorkspace.getByTestId('hr-rd-kind').selectOption('recognition');
    await rdWorkspace.getByTestId('hr-rd-title').fill('Khen thưởng tháng E2E');
    await rdWorkspace.getByTestId('hr-rd-submit').click();
    await expect(rdWorkspace.getByTestId('hr-rd-row').filter({ hasText: 'Khen thưởng tháng E2E' })).toBeVisible();

    // S11-3 (Admin approval + verification letter PDF download)
    await page.getByTestId('hr-employees-tab-approvals').click();
    const profileQueue = page.getByTestId('hr-employees-profile-change-queue');
    await expect(profileQueue).toBeVisible();
    const profileRow = profileQueue.getByTestId('hr-admin-profile-change-row').filter({ hasText: '0900000009' });
    await expect(profileRow).toBeVisible();
    await profileRow.getByTestId('hr-admin-profile-approve').click();
    await expect(profileRow).toHaveCount(0);

    const letterQueue = page.getByTestId('hr-employees-letter-queue');
    await expect(letterQueue).toBeVisible();
    const letterRow = letterQueue.getByTestId('hr-admin-letter-row').filter({ hasText: 'Xác nhận công tác E2E' });
    await expect(letterRow).toBeVisible();
    await letterRow.getByTestId('hr-admin-letter-issue').click();
    const pdfBtn = letterRow.getByTestId('hr-admin-letter-download-pdf');
    await expect(pdfBtn).toBeVisible();

    const [letterDownload] = await Promise.all([page.waitForEvent('download'), pdfBtn.click()]);
    expect(letterDownload.suggestedFilename()).toMatch(/\.pdf$/i);

    // Also verify self-service PDF download on /hr/my after issuance
    await page.goto(`/o/${slug}/hr/my`);
    await page.getByTestId('hr-my-tab-profile').click();
    const myIssuedLetter = page
      .getByTestId('hr-my-letter-request-row')
      .filter({ hasText: 'Xác nhận công tác E2E' });
    await expect(myIssuedLetter.getByTestId('hr-my-letter-download-pdf')).toBeVisible();
    const [selfDownload] = await Promise.all([
      page.waitForEvent('download'),
      myIssuedLetter.getByTestId('hr-my-letter-download-pdf').click(),
    ]);
    expect(selfDownload.suggestedFilename()).toMatch(/\.pdf$/i);
  });

  await test.step('Step 3: 375x812 mobile layout overflow checks & plain-member RBAC checks', async () => {
    await page.setViewportSize({ width: 375, height: 812 });

    const mobileChecks = [
      { path: `/o/${slug}/hr/attendance`, testId: 'hr-attendance-holiday-calendar' },
      { path: `/o/${slug}/hr/my?tab=profile`, testId: 'hr-my-profile-change-card' },
      { path: `/o/${slug}/hr/employees`, testId: 'hr-action-feed-panel' },
    ] as const;

    for (const check of mobileChecks) {
      await page.goto(check.path);
      await expect(page.locator('h1').first()).toBeVisible();
      await expect(page.getByTestId(check.testId)).toBeVisible();
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);
    }

    // Plain member must get 403 on manager-only attendance/ESS/docs/recognition RPCs
    const batchesForbidden = await postRpc(page.request, 'hr/attendance/import/batches', memberToken, slug, {});
    expect(batchesForbidden.status).toBe(403);

    const previewForbidden = await postRpc(page.request, 'hr/attendance/import/preview', memberToken, slug, {
      fileType: 'csv',
      vendorFormat: 'auto',
      fileName: 'rbac.csv',
      csvText: 'Email,Ngày,Giờ vào,Giờ ra\na@example.com,2026-01-01,08:00,17:00',
    });
    expect(previewForbidden.status).toBe(403);

    const holidayForbidden = await postRpc(page.request, 'hr/attendance/holidays/upsert', memberToken, slug, {
      overrideDate: holidayDate,
      kind: 'holiday',
      label: 'Blocked',
    });
    expect(holidayForbidden.status).toBe(403);

    const docsForbidden = await postRpc(page.request, 'hr/employeeDocuments/list', memberToken, slug, {});
    expect(docsForbidden.status).toBe(403);

    // Action Feed and Approval Hub inbox are member-accessible queries that return scoped empty items for non-managers
    const memberFeed = await postRpc(page.request, 'hr/today/actionFeed', memberToken, slug, { windowDays: 30 });
    expect(memberFeed.status).toBe(200);
    expect((memberFeed.json as { json: { items: unknown[] } }).json.items).toEqual([]);

    const memberInbox = await postRpc(page.request, 'hr/approvals/inbox', memberToken, slug, { limit: 20 });
    expect(memberInbox.status).toBe(200);
    expect((memberInbox.json as { json: { items: unknown[] } }).json.items).toEqual([]);
  });
});
