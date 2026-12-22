// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17 (#7794, #7795, #7796): End-to-end Playwright test for HR Zalo OA notifications,
// zero-login public Pre-boarding portal, MFA PII reveal + 1-click approve, Ly readiness brief,
// and 375x812 mobile layout + WCAG 2.2 AA accessibility scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
// Built from parts so secret scanners never flag synthetic E2E fixtures.
const ZALO_OA_TOKEN = ['zaloOaE2eStage17', 'SyntheticToken', '00112233'].join('_');
const ZALO_OA_ID = '579745863508352884';
const ZALO_USER_ID = '1234567890123456789';

function vietnamFutureDay(daysAhead: number): string {
  return new Date(Date.now() + (7 * 3600 + daysAhead * 86_400) * 1000).toISOString().slice(0, 10);
}

async function enrollTotp(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  return secret;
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

test('Stage 17 Zalo OA opt-in, public Pre-boarding portal, MFA approve, Ly readiness & 375px a11y', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const ownerEmail = newEmail('hr-stage17-owner');
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 17 Preboard');

  await page.goto(`/${slug}/settings/security`);
  const totpSecret = await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);
  const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
  expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
  const members = (orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json.members;
  const ownerUserId = members.find((m) => m.email === ownerEmail)?.userId ?? members[0]?.userId ?? '';
  expect(ownerUserId).not.toBe('');

  let preboardUrl = '';
  let submittedInviteId = '';
  let approvedEmployeeId = '';

  await test.step('1. Configure Zalo OA HR chat notification channel on /hr/attendance', async () => {
    await page.goto(`/${slug}/hr/attendance`);
    await page.getByTestId('hr-attendance-tab-approvals').click();

    const panel = page.getByTestId('hr-chat-settings-panel');
    await expect(panel).toBeVisible();

    await panel.locator('#hr-chat-kind').selectOption('zalo_oa');
    await panel.locator('#hr-chat-label').fill('Zalo OA HR Stage 17');
    await panel.locator('#hr-chat-zalo-token').fill(ZALO_OA_TOKEN);
    await panel.locator('#hr-chat-zalo-oa-id').fill(ZALO_OA_ID);
    await panel.getByRole('button', { name: 'Lưu kênh thông báo' }).click();

    await expect(panel).toContainText('Đã xác thực và lưu kênh thông báo.');
    const zaloRow = panel.locator('li').filter({ hasText: 'Zalo OA HR Stage 17' });
    await expect(zaloRow).toBeVisible();
    await expect(zaloRow).toContainText('Đang bật');

    // Secret OA access token must never leak to UI or RPC list responses.
    expect(await panel.textContent()).not.toContain(ZALO_OA_TOKEN);
    const rpcChannels = await postRpc(page.request, 'hr/chat/channels', ownerToken, slug, {});
    expect(rpcChannels.status).toBe(200);
    expect(rpcChannels.text).not.toContain(ZALO_OA_TOKEN);
  });

  await test.step('2. Issue Pre-boarding invite from /hr/recruiting & submit via unauthenticated /-/preboard#<token>', async () => {
    await page.goto(`/${slug}/hr/recruiting`);
    const preboardPanel = page.getByTestId('hr-preboarding-panel');
    await expect(preboardPanel).toBeVisible();

    await preboardPanel.getByTestId('hr-preboarding-new-button').click();
    const createForm = preboardPanel.getByTestId('hr-preboarding-create-form');
    await expect(createForm).toBeVisible();

    await createForm.getByLabel('Ngày nhận việc dự kiến').fill(vietnamFutureDay(3));
    await createForm.getByLabel('Họ tên dự kiến').fill('Nguyễn Thị Tiếp Nhận');
    await createForm.getByLabel('Email').fill('tiepnhan17@example.invalid');
    await createForm
      .getByLabel('Lời chào / dặn dò trước ngày nhận việc')
      .fill('Chào mừng bạn gia nhập đội ngũ Stage 17');
    await createForm.getByRole('button', { name: 'Phát hành liên kết' }).click();

    const createdAlert = preboardPanel.getByTestId('hr-preboarding-created-link');
    await expect(createdAlert).toBeVisible();
    preboardUrl = await createdAlert.locator('input').inputValue();
    expect(preboardUrl).toContain('/-/preboard#');

    // Also create a second pending invite so Ly readiness summarizes both ready and pending hires.
    await preboardPanel.getByTestId('hr-preboarding-new-button').click();
    await createForm.getByLabel('Ngày nhận việc dự kiến').fill(vietnamFutureDay(5));
    await createForm.getByLabel('Họ tên dự kiến').fill('Trần Văn Chờ Gửi');
    await createForm.getByRole('button', { name: 'Phát hành liên kết' }).click();
    await expect(preboardPanel.locator('[data-testid^="hr-preboarding-item-"]')).toHaveCount(2);

    // Open unauthenticated browser context for public /-/preboard#<token>
    const publicCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const pubPage = await publicCtx.newPage();
      await pubPage.goto(preboardUrl);

      const welcome = pubPage.getByTestId('preboarding-welcome-card');
      await expect(welcome).toBeVisible();
      await expect(welcome).toContainText('Công ty Stage 17 Preboard');
      await expect(welcome).toContainText('Chào mừng bạn gia nhập đội ngũ Stage 17');

      const pubHtml = await pubPage.content();
      expect(pubHtml).not.toMatch(/captcha|turnstile|recaptcha/i);

      const form = pubPage.getByTestId('preboarding-public-form');
      await expect(form).toBeVisible();
      await form.getByTestId('preboarding-display-name').fill('Nguyễn Thị Tiếp Nhận');
      await form.getByTestId('preboarding-email').fill('tiepnhan17@example.invalid');
      await form.getByTestId('preboarding-phone').fill('0901234567');
      await form.getByTestId('preboarding-birth-date').fill('1995-03-15');
      await form.getByTestId('preboarding-national-id').fill('079095001234');
      await form.getByTestId('preboarding-address').fill('123 Lê Lợi, Quận 1, TP HCM');
      await form.getByTestId('preboarding-tax-code').fill('8234567901');
      await form.getByTestId('preboarding-insurance-number').fill('7920001234');
      await form.getByTestId('hr-bank-select').selectOption('VCB');
      await form.getByTestId('preboarding-bank-account').fill('0071005556667');
      await form.getByRole('checkbox').check();

      // Verify 375x812 mobile layout & WCAG 2.2 AA on public /-/preboard portal before submitting
      await pubPage.setViewportSize({ width: 375, height: 812 });
      const pubIssues = await scanPanelA11y(pubPage, 'preboarding-public-form', '375px /-/preboard');
      expect(pubIssues).toEqual([]);

      await form.getByTestId('preboarding-submit-button').click();

      await expect(pubPage.getByTestId('preboarding-public-submitted')).toBeVisible();
    } finally {
      await publicCtx.close();
    }
  });

  await test.step('3. Run Ly preboarding_readiness panel, MFA reveal PII, and 1-click approve to payroll_employee', async () => {
    await page.reload();
    const preboardPanel = page.getByTestId('hr-preboarding-panel');
    const submittedCard = preboardPanel
      .locator('[data-testid^="hr-preboarding-item-"]')
      .filter({ hasText: 'Nguyễn Thị Tiếp Nhận' });
    await expect(submittedCard).toBeVisible();
    await expect(submittedCard).toContainText('Chờ HR duyệt');
    await expect(submittedCard).toContainText('Đã đồng ý PDPL');
    await expect(submittedCard).toContainText('Có CCCD');
    await expect(submittedCard).toContainText('Có STK');

    const cardTestId = await submittedCard.getAttribute('data-testid');
    submittedInviteId = (cardTestId ?? '').replace('hr-preboarding-item-', '');
    expect(submittedInviteId).not.toBe('');

    // Run Ly pre-boarding readiness brief (AI off deterministic fallback in default E2E stack)
    const aiPanel = preboardPanel.getByTestId('hr-preboarding-ai-panel');
    await expect(aiPanel).toBeVisible();
    await aiPanel.getByTestId('hr-preboarding-ai-btn').click();
    const aiResult = aiPanel.getByTestId('hr-preboarding-ai-result');
    await expect(aiResult).toBeVisible();
    await expect(aiResult.getByTestId('hr-preboarding-ai-status')).toContainText(
      'AI đang tắt (bản chuẩn xác)',
    );
    await expect(aiResult.getByTestId('hr-preboarding-ai-summary')).toContainText('1 sẵn sàng HR duyệt');
    await expect(aiResult.getByTestId('hr-preboarding-ai-aliases')).toContainText(
      'C1: Nguyễn Thị Tiếp Nhận',
    );
    await expect(aiResult.getByTestId('hr-preboarding-ai-aliases')).toContainText(
      'C2: Trần Văn Chờ Gửi',
    );
    await expect(aiResult.getByTestId('hr-preboarding-ai-next-actions')).toBeVisible();
    await expect(aiResult.getByTestId('hr-preboarding-ai-advisory')).toBeVisible();

    // MFA reveal sensitive SubjectVault fields
    await submittedCard.getByTestId(`hr-preboarding-reveal-${submittedInviteId}`).click();
    const stepUpInput = submittedCard.getByLabel('Mã xác thực');
    const revealedNationalId = submittedCard.getByText('079095001234');
    await expect(stepUpInput.or(revealedNationalId)).toBeVisible();
    if (await stepUpInput.isVisible()) {
      const { code } = await nextTotp(totpSecret);
      await stepUpInput.fill(code);
      await submittedCard.getByRole('button', { name: 'Xác nhận', exact: true }).click();
    }
    await expect(submittedCard).toContainText('079095001234');
    await expect(submittedCard).toContainText('8234567901');
    await expect(submittedCard).toContainText('7920001234');
    await expect(submittedCard).toContainText('0071005556667');

    // 1-click approve -> payroll_employee created (approveMutation updates the badge optimistically,
    // so await the actual RPC response before querying payroll_employee).
    const approveResponsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        res.url().includes('/api/rpc/hr/preboarding/approve'),
    );
    await submittedCard.getByTestId(`hr-preboarding-approve-${submittedInviteId}`).click();
    const approveResponse = await approveResponsePromise;
    expect(approveResponse.status(), 'hr/preboarding/approve RPC should succeed').toBe(200);
    await expect(submittedCard).toContainText('Đã duyệt thành nhân viên');

    const listRes = await postRpc(page.request, 'hr/payroll/employees/list', ownerToken, slug, {
      status: 'active',
      limit: 20,
    });
    expect(listRes.status, `hr/payroll/employees/list failed: ${listRes.text}`).toBe(200);
    const emps = (listRes.json as { json: Array<{ id: string; displayName: string }> }).json;
    const createdEmp = emps.find((e) => e.displayName === 'Nguyễn Thị Tiếp Nhận');
    expect(createdEmp).toBeTruthy();
    approvedEmployeeId = createdEmp!.id;

    await page.goto(`/${slug}/hr/employees`);
    await expect(page.getByText('Nguyễn Thị Tiếp Nhận')).toBeVisible();
  });

  await test.step('4. Link approved employee to user & verify /hr/my Zalo OA PDPL opt-in', async () => {
    const linkRes = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: approvedEmployeeId,
      userId: ownerUserId,
    });
    expect(linkRes.status, `hr/payroll/employees/linkMember failed: ${linkRes.text}`).toBe(200);

    await page.goto(`/${slug}/hr/my`);
    await page.getByTestId('hr-my-tab-profile').click();
    const selfCard = page.getByTestId('hr-self-chat-link-card');
    await expect(selfCard).toBeVisible();
    await expect(selfCard).toContainText('Chưa liên kết');

    await selfCard.locator('#hr-self-chat-channel').selectOption({ index: 0 });
    await selfCard.locator('#hr-self-zalo-id').fill(ZALO_USER_ID);
    await selfCard.getByRole('checkbox').check();
    await selfCard.getByRole('button', { name: 'Bật thông báo Zalo OA' }).click();

    await expect(selfCard).toContainText('Đã liên kết tài khoản Zalo OA nhận thông báo.');
    await expect(selfCard).toContainText(ZALO_USER_ID);
    await expect(selfCard).toContainText('Đã liên kết');
  });

  await test.step('5. 375x812 mobile viewport overflow and WCAG 2.2 AA AxeBuilder scan', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/${slug}/hr/my`);
    await page.getByTestId('hr-my-tab-profile').click();
    await expect(page.getByTestId('hr-self-chat-link-card')).toBeVisible();

    const myIssues = await scanPanelA11y(page, 'hr-self-chat-link-card', '/hr/my Zalo OA opt-in');
    expect(myIssues).toEqual([]);

    await page.goto(`/${slug}/hr/attendance`);
    await page.getByTestId('hr-attendance-tab-approvals').click();
    await expect(page.getByTestId('hr-chat-settings-panel')).toBeVisible();
    const attendanceIssues = await scanPanelA11y(
      page,
      'hr-chat-settings-panel',
      '/hr/attendance Zalo OA settings',
    );
    expect(attendanceIssues).toEqual([]);

    await page.goto(`/${slug}/hr/recruiting`);
    await expect(page.getByTestId('hr-preboarding-panel')).toBeVisible();
    await page.getByTestId('hr-preboarding-ai-btn').click();
    await expect(page.getByTestId('hr-preboarding-ai-result')).toBeVisible();
    const preboardIssues = await scanPanelA11y(
      page,
      'hr-preboarding-panel',
      '/hr/recruiting Pre-boarding & Ly AI panel',
    );
    expect(preboardIssues).toEqual([]);
  });

  expect(pageErrors).toEqual([]);
});
