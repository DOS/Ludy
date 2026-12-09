// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1 + S15-3, #7128): Independent E2E suite for HR chat notifications:
// 1. Admin Slack channel setup, pause/enable toggle, test delivery queue, and Telegram toggle on /hr/attendance (Approvals tab) + 403 RBAC.
// 2. Employee /hr/my Telegram PDPL opt-in consent (Law 91/2025/QH15), revoke, and re-opt-in.
// 3. Admin explicit PDPL-safe link-only payslip publish Telegram notify on /hr/payroll (draft 409 gate, idempotency, zero salary/tax/BHXH/bank/PDF leak).
// 4. 375x812 mobile layout overflow check + WCAG 2.2 AA AxeBuilder scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signIn, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
// Built from pieces so secret scanners never flag synthetic fixture values.
const SLACK_WEBHOOK = [
  'https://hooks.slack.com/services',
  'T0000000A',
  'B0000000B',
  'stage15e2esecretxyz123',
].join('/');

function vietnamCurrentMonth(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 7);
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

test('Stage 15 HR chat notifications & PDPL-safe link-only payslip publish (#7128)', async ({
  page,
  browser,
}) => {
  const currentMonth = vietnamCurrentMonth();
  const ownerEmail = newEmail('hr-s15-owner');
  const memberEmail = newEmail('hr-s15-member');
  const memberEmpName = 'Nguyễn Thị Bảo Mật';
  const employeeWage = '18500000';
  const bankAccount = '001100009999';

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Thông Báo Nhân Sự 15');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);
  let ownerUserId = '';
  let orgId = '';
  let memberToken = '';
  let memberUserId = '';
  let memberEmpId = '';
  let runId = '';
  const tgChannelId = randomUUID();

  await test.step('seed org users, linked employee, and deterministic Telegram channel row', async () => {
    const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
    expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
    const orgPayload = orgRes.json as { json: { orgId?: string; id?: string; members: Array<{ userId: string; email: string }> } };
    ownerUserId =
      orgPayload.json.members.find((m) => m.email === ownerEmail)?.userId ??
      orgPayload.json.members[0]?.userId ??
      '';
    expect(ownerUserId).not.toBe('');

    const tenantRows = sql<{ org_id: string }>(
      `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
      { slug },
    );
    orgId = tenantRows[0]?.org_id ?? '';
    expect(orgId).not.toBe('');

    const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
      email: memberEmail,
      role: 'member',
    });
    expect(inviteRes.status, `org/invite failed: ${inviteRes.text}`).toBe(200);
    const acceptPath = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath;
    const inviteToken = acceptPath.split('#')[1] ?? '';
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

    const addEmpRes = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: memberEmpName,
      jobTitle: 'Chuyên viên Nhân sự',
      bankCode: 'VCB',
      accountNumber: bankAccount,
      employment: {
        effectiveFrom: `${currentMonth}-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: employeeWage,
      },
    });
    expect(addEmpRes.status, `hr/payroll/employees/add failed: ${addEmpRes.text}`).toBe(200);
    memberEmpId = (addEmpRes.json as { json: { employeeId: string } }).json.employeeId;
    expect(memberEmpId).not.toBe('');

    const linkRes = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: memberEmpId,
      userId: memberUserId,
    });
    expect(linkRes.status, `hr/payroll/employees/linkMember failed: ${linkRes.text}`).toBe(200);

    // Seed an enabled Telegram channel in DB so E2E never depends on external api.telegram.org.
    exec(
      `INSERT INTO ludy_hr.chat_channel (org_id, id, kind, label, enabled, saved_by)
       VALUES (:'orgId'::uuid, :'channelId'::uuid, 'telegram', 'Telegram HR E2E', true, :'savedBy'::uuid)`,
      { orgId, channelId: tgChannelId, savedBy: ownerUserId },
    );
  });

  await test.step('Step 1 (/hr/attendance): admin saves Slack channel, toggles enable/disable, queues test, and checks Telegram toggle', async () => {
    await page.goto(`/o/${slug}/hr/attendance`);
    await page.getByTestId('hr-attendance-tab-approvals').click();

    const panel = page.getByTestId('hr-chat-settings-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Telegram HR E2E');
    await expect(panel).toContainText('Chỉ gửi liên kết (PDPL)');

    // Create Slack Incoming Webhook channel via UI (no external HTTP call during Slack save).
    await panel.locator('#hr-chat-kind').selectOption('slack');
    await panel.locator('#hr-chat-label').fill('Slack HR E2E');
    await panel.locator('#hr-chat-slack-url').fill(SLACK_WEBHOOK);
    await panel.getByRole('button', { name: 'Lưu kênh thông báo' }).click();

    await expect(panel).toContainText('Đã xác thực và lưu kênh thông báo.');
    const slackRow = panel.locator('li').filter({ hasText: 'Slack HR E2E' });
    await expect(slackRow).toBeVisible();
    await expect(slackRow).toContainText('Đang bật');

    // Secret webhook token must never be rendered in UI or RPC output
    expect(await panel.textContent()).not.toContain('stage15e2esecretxyz123');
    const rpcChannels = await postRpc(page.request, 'hr/chat/channels', ownerToken, slug, {});
    expect(rpcChannels.status).toBe(200);
    expect(rpcChannels.text).not.toContain('stage15e2esecretxyz123');

    // Pause -> Enable -> Send test on Slack channel
    await slackRow.getByRole('button', { name: 'Tạm tắt', exact: true }).click();
    await expect(slackRow).toContainText('Đang tắt');
    await slackRow.getByRole('button', { name: 'Bật', exact: true }).click();
    await expect(slackRow).toContainText('Đang bật');
    await slackRow.getByRole('button', { name: 'Gửi thử', exact: true }).click();
    await expect(panel).toContainText('Đã đưa tin nhắn thử nghiệm vào hàng đợi gửi.');

    // Toggle seeded Telegram channel off then back on to verify toggle path
    const tgRow = panel.locator('li').filter({ hasText: 'Telegram HR E2E' });
    await expect(tgRow).toBeVisible();
    await tgRow.getByRole('button', { name: 'Tạm tắt', exact: true }).click();
    await expect(tgRow).toContainText('Đang tắt');
    await tgRow.getByRole('button', { name: 'Bật', exact: true }).click();
    await expect(tgRow).toContainText('Đang bật');

    expect(await scanPanelA11y(page, 'hr-chat-settings-panel', 'desktop /hr/attendance chat settings')).toEqual([]);
  });

  await test.step('Step 2 (/hr/my): employee opts in with PDPL Law 91/2025/QH15 consent, revokes, and re-opts in', async () => {
    const memberCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const memberPage = await memberCtx.newPage();
      await signIn(memberPage, memberEmail);
      await expect(memberPage).toHaveURL(/\/o\/[^/]+\/overview$/);
      await memberPage.goto(`/o/${slug}/hr/my`);
      await memberPage.getByTestId('hr-my-tab-profile').click();

      const card = memberPage.getByTestId('hr-self-chat-link-card');
      await expect(card).toBeVisible();
      await expect(card).toContainText('91/2025/QH15');
      await expect(card).toContainText('Chưa liên kết');

      const saveBtn = card.getByRole('button', { name: 'Bật thông báo Telegram', exact: true });
      await card.locator('#hr-self-chat-channel').selectOption(tgChannelId);
      await card.locator('#hr-self-telegram-id').fill('987654321');
      await expect(saveBtn).toBeDisabled();

      await card.locator('#hr-self-chat-consent').check();
      await expect(saveBtn).toBeEnabled();
      await saveBtn.click();

      await expect(card).toContainText('Đã liên kết');
      await expect(card).toContainText('987654321');

      // Revoke PDPL consent
      await card.getByRole('button', { name: 'Hủy liên kết Telegram', exact: true }).click();
      await expect(card).toContainText('Chưa liên kết');
      await expect(card.locator('#hr-self-telegram-id')).toBeVisible();

      // Re-opt-in so employee receives the upcoming payslip publish notification
      await card.locator('#hr-self-chat-channel').selectOption(tgChannelId);
      await card.locator('#hr-self-telegram-id').fill('987654321');
      await card.locator('#hr-self-chat-consent').check();
      await card.getByRole('button', { name: 'Bật thông báo Telegram', exact: true }).click();
      await expect(card).toContainText('Đã liên kết');

      // Mobile 375px overflow & WCAG scan on /hr/my
      await memberPage.setViewportSize({ width: 375, height: 812 });
      expect(await scanPanelA11y(memberPage, 'hr-self-chat-link-card', 'mobile 375px /hr/my chat link')).toEqual([]);
    } finally {
      await memberCtx.close();
    }
  });

  await test.step('Step 3: 403 RBAC for plain member on admin HR chat & payslip-chat RPCs', async () => {
    const rbacCalls: Array<[string, unknown]> = [
      ['hr/chat/channels', {}],
      ['hr/chat/save', { kind: 'slack', label: 'Blocked', webhookUrl: SLACK_WEBHOOK }],
      ['hr/chat/toggle', { channelId: tgChannelId, enabled: false }],
      ['hr/chat/remove', { channelId: tgChannelId }],
      ['hr/chat/test', { channelId: tgChannelId }],
    ];
    for (const [path, input] of rbacCalls) {
      const res = await postRpc(page.request, path, memberToken, slug, input);
      expect(res.status, `Expected 403 for member on ${path}, got ${res.status}: ${res.text}`).toBe(403);
    }
  });

  await test.step('Step 4 (/hr/payroll): draft gate, explicit PDPL link-only payslip Telegram notify, idempotency & zero-leak DB check', async () => {
    const runRes = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: currentMonth,
    });
    expect(runRes.status, `hr/payroll/runs/open failed: ${runRes.text}`).toBe(200);
    runId = (runRes.json as { json: { runId: string } }).json.runId;
    expect(runId).not.toBe('');

    // Draft gate must reject chatNotify with 409 HR_RUN_NOT_APPROVED and member with 403 FORBIDDEN
    const draftNotify = await postRpc(page.request, 'hr/payroll/payslips/chatNotify', ownerToken, slug, { runId });
    expect(draftNotify.status).toBe(409);
    expect(errorCodeOf(draftNotify.json)).toBe('HR_RUN_NOT_APPROVED');

    const memberStatusForbidden = await postRpc(page.request, 'hr/payroll/payslips/chatStatus', memberToken, slug, { runId });
    expect(memberStatusForbidden.status).toBe(403);
    const memberNotifyForbidden = await postRpc(page.request, 'hr/payroll/payslips/chatNotify', memberToken, slug, { runId });
    expect(memberNotifyForbidden.status).toBe(403);

    // Promote run to approved (E2E payroll rules have commentary items awaiting #61 sign-off)
    exec(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved',
              approved_by = created_by,
              approved_at = now(),
              approval = '{}'::jsonb
        WHERE id = :'runId'::uuid`,
      { runId },
    );

    await page.goto(`/o/${slug}/hr/payroll`);
    const runRow = page.getByTestId('hr-run-row').filter({ hasText: currentMonth }).first();
    await expect(runRow).toBeVisible();
    await runRow.getByTestId('hr-run-view').click();

    const publishPanel = page.getByTestId('hr-payslips-publish-panel');
    await expect(publishPanel).toBeVisible();
    await expect(publishPanel.getByTestId('hr-payslips-chat-pdpl-badge')).toContainText('Chỉ gửi liên kết (PDPL)');
    await expect(publishPanel.getByTestId('hr-payslips-chat-ready-badge')).toContainText('1/1');

    await publishPanel.getByTestId('hr-payslips-publish-btn').click();
    await expect(publishPanel.getByTestId('hr-payslips-publish-summary')).toBeVisible();

    const notifyBtn = publishPanel.getByTestId('hr-payslips-chat-notify-btn');
    await expect(notifyBtn).toBeEnabled();
    await notifyBtn.click();

    const resultBox = publishPanel.getByTestId('hr-payslips-chat-notify-result');
    await expect(resultBox).toContainText('Đã xếp hàng 1 thông báo Telegram chỉ gắn liên kết');

    // Second click is strictly idempotent via dedupe_key
    await notifyBtn.click();
    await expect(resultBox).toContainText('Đã xếp hàng 0 thông báo Telegram chỉ gắn liên kết (đã gửi trước đó: 1');

    // Inspect chat_delivery row in Postgres: PDPL link-only + zero salary/tax/BHXH/bank figures
    const deliveries = sql<{
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
      status: string;
    }>(
      `SELECT kind, dedupe_key, deep_link_path, summary_meta, status
       FROM ludy_hr.chat_delivery
       WHERE org_id = :'orgId'::uuid AND kind = 'payslip_published'`,
      { orgId },
    );
    expect(deliveries).toHaveLength(1);
    const d = deliveries[0]!;
    expect(d.dedupe_key).toBe(`payslip:${runId}:${memberEmpId}`);
    expect(d.deep_link_path).toBe(`/o/${slug}/hr/my?runId=${runId}`);
    expect(d.status).toBe('queued');

    const serializedMeta = JSON.stringify(d.summary_meta).toLowerCase();
    for (const forbidden of [
      employeeWage,
      '18.500.000',
      bankAccount,
      'luong',
      'lương',
      'salary',
      'gross',
      'net_pay',
      'thue',
      'thuế',
      'bhxh',
      'payslip.pdf',
      '987654321',
    ]) {
      expect(serializedMeta).not.toContain(forbidden.toLowerCase());
    }

    // Mobile 375px layout & WCAG 2.2 AA check on /hr/payroll publish panel and /hr/attendance chat settings
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await scanPanelA11y(page, 'hr-payslips-publish-panel', 'mobile 375px /hr/payroll publish panel')).toEqual([]);

    await page.goto(`/o/${slug}/hr/attendance`);
    await page.getByTestId('hr-attendance-tab-approvals').click();
    await expect(page.getByTestId('hr-chat-settings-panel')).toBeVisible();
    await expect(page.getByTestId('hr-chat-settings-panel')).toContainText('Telegram HR E2E');
    await expect(page.getByTestId('hr-chat-reminders-preview-btn')).toBeEnabled();
    await expect(page.getByTestId('hr-chat-reminders-run-btn')).toBeEnabled();
    expect(await scanPanelA11y(page, 'hr-chat-settings-panel', 'mobile 375px /hr/attendance chat settings')).toEqual([]);
  });

  expect(pageErrors).toEqual([]);
});
