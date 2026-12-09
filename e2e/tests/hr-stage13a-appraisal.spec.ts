// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13A (#6740 S13-1) Playwright E2E test:
// 3-step SME performance appraisal workflow with AI off (100% deterministic fallback):
// 1. Owner creates org, hires & links employee, creates & opens an appraisal cycle on /hr/employees.
// 2. Employee submits Step 1 self-appraisal on /hr/my.
// 3. Owner drafts Step 2 with Ly deterministic fallback & submits, then finalizes Step 3 on /hr/employees.
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

function vietnamQuarterAndToday(): { today: string; quarter: string } {
  const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  const year = today.slice(0, 4);
  const monthNum = Number(today.slice(5, 7));
  const q = Math.floor((monthNum - 1) / 3) + 1;
  return { today, quarter: `${year}-Q${q}` };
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
  slug: string,
  input: unknown,
): Promise<{ status: number; json: unknown }> {
  const response = await request.post(`/api/rpc/${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-ludy-org': slug,
      'content-type': 'application/json',
    },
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

test('Stage 13A (#6740) 3-step SME appraisal flow completes end-to-end with AI off', async ({ page, browser }) => {
  const { today, quarter } = vietnamQuarterAndToday();
  const employeeName = 'Nguyễn Minh Đánh Giá';
  const cycleTitle = `Đánh giá ${quarter} E2E`;

  await page.goto('/');
  await signInNewUser(page, newEmail('hr-stage13a-owner'));
  const slug = await createOrg(page, 'Công ty Đánh Giá 13A');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  // Hire employee on /hr/employees.
  await page.goto(`/o/${slug}/hr/employees`);
  await page.getByTestId('hr-employee-new').click();
  const empForm = page.getByTestId('hr-employee-form');
  await empForm.getByLabel('Họ và tên').fill(employeeName);
  await empForm.getByTestId('hr-add-job-title').fill('Kỹ sư phần mềm');
  await empForm.locator('#hr-add-from').fill(today);
  await empForm.getByLabel('Lương cơ bản (đ/tháng)').fill('20000000');
  await page.getByTestId('hr-employee-save').click();
  await expect(page.getByTestId('hr-employee-row').filter({ hasText: employeeName })).toBeVisible();

  // Invite member & link to the employee record.
  const memberEmail = newEmail('hr-stage13a-emp');
  await page.goto(`/o/${slug}/settings/members`);
  await page.getByRole('button', { name: 'Mời thành viên' }).click();
  await page.getByPlaceholder(/^email@/).fill(memberEmail);
  await page.getByLabel('Vai trò', { exact: true }).selectOption('member');
  await page.getByRole('button', { name: 'Mời', exact: true }).click();
  const createdInvite = page.getByRole('status').filter({ hasText: `Đã tạo lời mời cho ${memberEmail}` });
  const inviteLink = (await createdInvite.getByText(/\/-\/invite#/).textContent())?.trim() ?? '';
  expect(inviteLink).toMatch(/\/-\/invite#/);

  const memberContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const memberPage = await memberContext.newPage();
    await signInNewUser(memberPage, memberEmail);
    await memberPage.goto(inviteLink);
    await memberPage.getByRole('button', { name: 'Chấp nhận lời mời' }).click();
    await expect(memberPage).toHaveURL(new RegExp(`/o/${slug}/overview$`));

    const ownerToken = await requireAccessToken(page);
    const memberToken = await requireAccessToken(memberPage);
    const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, undefined);
    expect(orgRes.status).toBe(200);
    const membersList = ((orgRes.json as { json?: { members?: Array<{ userId: string; email?: string }> } })?.json?.members ?? []);
    const memberUserId = membersList.find((m) => m.email === memberEmail)?.userId ?? '';
    expect(memberUserId).not.toBe('');

    const employeesRes = await postRpc(page.request, 'hr/payroll/employees/list', ownerToken, slug, { status: 'active', limit: 20 });
    const employeesList = ((employeesRes.json as { json?: Array<{ id: string; displayName: string }> })?.json ?? []);
    const employeeId = employeesList.find((e) => e.displayName === employeeName)?.id ?? '';
    expect(employeeId).not.toBe('');

    const linkRes = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId,
      userId: memberUserId,
    });
    expect(linkRes.status).toBe(200);

    // 1. Owner creates and opens an appraisal cycle on /hr/employees.
    await page.goto(`/o/${slug}/hr/employees`);
    await page.getByTestId('hr-employees-tab-records').click();
    const cyclesPanel = page.getByTestId('hr-appraisal-cycles-panel');
    await expect(cyclesPanel).toBeVisible();
    await page.getByTestId('hr-appraisal-cycle-new-btn').click();
    await page.locator('#appraisal-cycle-title').fill(cycleTitle);
    await page.locator('#appraisal-cycle-period').fill(quarter);
    await page.locator('#appraisal-cycle-okr-quarter').fill(quarter);
    await page.locator('#appraisal-starts-on').fill(today);
    await page.locator('#appraisal-ends-on').fill(today);
    await page.getByTestId('hr-appraisal-cycle-submit-btn').click();

    await expect(cyclesPanel.getByText(employeeName)).toBeVisible();

    const listRes = await postRpc(page.request, 'hr/appraisal/list', ownerToken, slug, { employeeId, limit: 10 });
    expect(listRes.status).toBe(200);
    const participantId = ((listRes.json as { json?: { participants?: Array<{ id: string }> } })?.json?.participants ?? [])[0]?.id ?? '';
    expect(participantId).not.toBe('');

    // 2. Employee submits Step 1 self-appraisal on /hr/my.
    await memberPage.goto(`/o/${slug}/hr/my`);
    const selfCard = memberPage.getByTestId('hr-self-appraisal-card');
    await expect(selfCard).toBeVisible();
    await memberPage.locator(`#self-band-${participantId}`).selectOption('meets');
    await memberPage.locator(`#self-summary-${participantId}`).fill('Hoàn thành các đầu việc được giao đúng hạn.');
    await memberPage.getByTestId(`hr-appraisal-self-submit-${participantId}`).click();
    await expect(memberPage.getByTestId(`hr-self-appraisal-item-${participantId}`)).toContainText('Chờ quản lý đánh giá');

    // Member cannot access /hr/employees or finalize via RPC.
    const illegalFin = await postRpc(memberPage.request, 'hr/appraisal/finalize', memberToken, slug, {
      participantId,
      finalRatingBand: 'exceeds',
      finalOutcome: 'commend',
    });
    expect(illegalFin.status).toBe(403);

    // 3. Owner checks Ly AI-off gating & deterministic RPC fallback, submits Step 2, and finalizes Step 3.
    await page.reload();
    await page.getByTestId('hr-employees-tab-records').click();
    await page.getByTestId(`hr-appraisal-manager-open-${participantId}`).click();
    const lyDraftBtn = page.getByTestId(`hr-appraisal-ly-draft-${participantId}`);
    await expect(lyDraftBtn).toHaveAttribute('aria-disabled', 'true');
    await expect(lyDraftBtn).toHaveAttribute('data-ai-blocked', 'off');

    const fallbackDraftRes = await postRpc(page.request, 'hr/appraisal/reviewDraft', ownerToken, slug, {
      participantId,
      language: 'vi',
    });
    expect(fallbackDraftRes.status).toBe(200);
    const fallbackDraft = (fallbackDraftRes.json as { json?: { status?: string; managerSummary?: string } })?.json;
    expect(fallbackDraft?.status).toBe('off');
    expect(fallbackDraft?.managerSummary ?? '').toContain('E1');

    await page.locator(`#mgr-band-${participantId}`).selectOption('exceeds');
    await page.locator(`#mgr-summary-${participantId}`).fill(fallbackDraft?.managerSummary ?? 'Hoàn thành tốt mục tiêu kỳ đánh giá.');
    await page.getByTestId(`hr-appraisal-manager-submit-${participantId}`).click();
    await expect(page.getByTestId(`hr-appraisal-step-${participantId}`)).toContainText('Chờ HR chốt');

    await page.getByTestId(`hr-appraisal-finalize-open-${participantId}`).click();
    await page.locator(`#fin-band-${participantId}`).selectOption('exceeds');
    await page.locator(`#fin-outcome-${participantId}`).selectOption('commend');
    await page.locator(`#fin-note-${participantId}`).fill('Ghi nhận đóng góp nổi bật trong kỳ.');
    await page.getByTestId(`hr-appraisal-finalize-submit-${participantId}`).click();

    await expect(page.getByTestId(`hr-appraisal-step-${participantId}`)).toContainText('Đã chốt');
    await expect(page.getByTestId(`hr-appraisal-final-band-${participantId}`)).toContainText('Vượt kỳ vọng');
    await expect(page.getByTestId(`hr-appraisal-final-outcome-${participantId}`)).toContainText('Biểu dương');
  } finally {
    await memberContext.close();
  }
});
