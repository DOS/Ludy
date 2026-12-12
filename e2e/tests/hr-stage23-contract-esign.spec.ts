// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-3, #8480): End-to-end Playwright suite for Contract Lifecycle & Addendum eSign Sync:
// 1. Contract Lifecycle Queue & Labor Code Art. 20(2) + PDPL Zalo OA / Telegram Reminder Dispatch (S23-1, #8478):
//    - Seed active employees covering `fixed_term_expired` (fixedTermSequence = 2 -> Art. 20(2) conversion badge),
//      `fixed_term_expiring` (10 days remaining -> admin channel fallback), and `addendum_pending` (draft addendum).
//    - Verify Art. 20(2) warning counts/badges, milestone filter pills, 1-click PDPL reminder send,
//      2nd-click idempotency, zero-PII `ludy_hr.chat_delivery` DB check, and `?employeeId=...&tab=contracts` navigation.
// 2. SME Addendum Template Prefill -> 1-Click eSign Handoff -> Completed eSign Sync (S23-2, #8479):
//    - As owner: apply SME template (`salary_raise`), issue addendum, trigger 1-click eSign handoff (`hr.addendum.esign.link`).
//    - Complete the linked `ludy_sign.envelope` cleanly (touching ONLY `ludy_sign.envelope`, leaving `ludy_hr.contract_addendum` untouched).
//    - As separate admin (respecting `assertStage6bNotSelfApprover`): run 1-click eSign sync, verify badge transitions to `synced`,
//      void button disappears, `payroll_employment` & `payroll_employee.job_title` update, and repeat sync creates zero duplicates.
// 3. Desktop (1280x800) + Mobile (375x812) horizontal overflow, >= 44px touch targets & WCAG 2.2 AA AxeBuilder scans.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signIn, signInNewUser, storedSession } from '../lib/session.ts';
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

test('Stage 23 Contract Lifecycle Queue, Addendum eSign Handoff & Employment Sync + 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const todayIso = vietnamTodayIso();
  const currentYear = todayIso.slice(0, 4);

  const ownerEmail = newEmail('hr-s23-owner');
  const adminEmail = newEmail('hr-s23-admin');
  const empExpiredName = 'Nguyễn Văn Hết Hạn Hợp Đồng';
  const empExpiringName = 'Trần Thị Sắp Hết Hạn';
  const empAddendumName = 'Lê Minh Chờ Phụ Lục';
  const baseWageAddendum = '16000000';
  const newWageAddendum = '21500000';
  const newTitleAddendum = 'Trưởng phòng Dự án';

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 23 Hợp đồng');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let deptId = '';
  let empExpiredId = '';
  let empExpiringId = '';
  let empAddendumId = '';
  let empAddendumEmploymentId = '';
  let linkedEnvelopeId = '';
  const tgChannelId = randomUUID();
  const zaloChannelId = randomUUID();

  await test.step('0. Seed admin user, channels, manager PDPL opt-in, and contract lifecycle cohort', async () => {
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

    // Invite & accept a separate admin user so `assertStage6bNotSelfApprover` is respected when syncing eSign.
    const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
      email: adminEmail,
      role: 'admin',
    });
    expect(inviteRes.status, `org/invite failed: ${inviteRes.text}`).toBe(200);
    const inviteToken = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
    expect(inviteToken).not.toBe('');

    const adminCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const adminPage = await adminCtx.newPage();
      await signInNewUser(adminPage, adminEmail);
      const adminToken = await requireAccessToken(adminPage);
      const acceptRes = await postRpc(adminPage.request, 'invites/accept', adminToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status, `invites/accept failed: ${acceptRes.text}`).toBe(200);
    } finally {
      await adminCtx.close();
    }

    // Create department managed by owner.
    const deptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: 'Phòng Dự án',
      code: 'PROJ',
      payFunction: 'admin',
    });
    expect(deptRes.status, `hr/departments/add failed: ${deptRes.text}`).toBe(200);
    deptId = (deptRes.json as { json: { departmentId: string } }).json.departmentId;

    const setMgrRes = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
      departmentId: deptId,
      managerUserId: ownerUserId,
    });
    expect(setMgrRes.status, `setManager failed: ${setMgrRes.text}`).toBe(200);

    // Link owner to an active indefinite employee BEFORE calling hr/self/chatLink/save.
    const ownerHireYear = Number(currentYear) - 1;
    const addOwnerEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: 'Phạm Quản Lý Hợp Đồng',
      departmentId: deptId,
      jobTitle: 'Giám đốc Vận hành',
      employment: {
        effectiveFrom: `${ownerHireYear}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '25000000',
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

    // Seed standing Telegram admin fallback channel & Zalo OA channel in DB.
    exec(
      `INSERT INTO ludy_hr.chat_channel (org_id, id, kind, label, enabled, saved_by)
       VALUES
         (:'orgId'::uuid, :'tgId'::uuid, 'telegram', 'Telegram HR Admin S23', true, :'savedBy'::uuid),
         (:'orgId'::uuid, :'zaloId'::uuid, 'zalo_oa', 'Zalo OA HR S23', true, :'savedBy'::uuid)`,
      { orgId, tgId: tgChannelId, zaloId: zaloChannelId, savedBy: ownerUserId },
    );

    // Owner (department manager) grants PDPL chat opt-in on Zalo OA while linked as an active employee.
    const ownerOptIn = await postRpc(page.request, 'hr/self/chatLink/save', ownerToken, slug, {
      channelId: zaloChannelId,
      externalChatId: 'zalo_s23_mgr_01',
      consentAccepted: true,
    });
    expect(ownerOptIn.status, `owner chatLink save failed: ${ownerOptIn.text}`).toBe(200);

    // Employee 1: fixed_term_expired with fixedTermSequence = 2 -> triggers Art. 20(2) mustConvertToIndefinite.
    // Omit termMonths when passing an explicit contractEndOn so leap/non-leap spans never trip fixed_term_duration_mismatch.
    const expiredStart = addDaysIso(todayIso, -370);
    const expiredEnd = addDaysIso(todayIso, -5);
    const addExpired = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empExpiredName,
      departmentId: deptId,
      jobTitle: 'Kỹ sư Triển khai',
      employment: {
        effectiveFrom: expiredStart,
        contractType: 'fixed_term',
        contractEndOn: expiredEnd,
        fixedTermSequence: 2,
        region: 'I',
        baseWage: '19000000',
        payFunction: 'admin',
      },
    });
    expect(addExpired.status, `add empExpired failed: ${addExpired.text}`).toBe(200);
    empExpiredId = (addExpired.json as { json: { employeeId: string } }).json.employeeId;

    // Employee 2: fixed_term_expiring (ends in 10 days), no department -> routes to Telegram admin fallback.
    const expiringStart = addDaysIso(todayIso, -355);
    const expiringEnd = addDaysIso(todayIso, 10);
    const addExpiring = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empExpiringName,
      jobTitle: 'Chuyên viên Hỗ trợ',
      employment: {
        effectiveFrom: expiringStart,
        contractType: 'fixed_term',
        contractEndOn: expiringEnd,
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '14000000',
        payFunction: 'admin',
      },
    });
    expect(addExpiring.status, `add empExpiring failed: ${addExpiring.text}`).toBe(200);
    empExpiringId = (addExpiring.json as { json: { employeeId: string } }).json.employeeId;

    // Employee 3: addendum_pending (indefinite contract with 1 draft addendum, in deptId).
    const addAddendumEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empAddendumName,
      departmentId: deptId,
      jobTitle: 'Chuyên viên Dự án',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: baseWageAddendum,
        payFunction: 'admin',
      },
    });
    expect(addAddendumEmp.status, `add empAddendum failed: ${addAddendumEmp.text}`).toBe(200);
    const addendumEmpPayload = (addAddendumEmp.json as { json: { employeeId: string; employmentId: string } }).json;
    empAddendumId = addendumEmpPayload.employeeId;
    empAddendumEmploymentId = addendumEmpPayload.employmentId;

    const draftAddendumRes = await postRpc(page.request, 'hr/addendum/create', ownerToken, slug, {
      employeeId: empAddendumId,
      employmentId: empAddendumEmploymentId,
      addendumNumber: 'PL-01-NHAP',
      effectiveOn: todayIso,
      changeSummary: 'Dự thảo điều chỉnh phụ cấp công việc theo kỳ đánh giá.',
      issueImmediately: false,
    });
    expect(draftAddendumRes.status, `draft addendum create failed: ${draftAddendumRes.text}`).toBe(200);
  });

  await test.step('1. Contract lifecycle queue, Art. 20(2) badge, filters, idempotent PDPL reminders & contracts navigation', async () => {
    await page.goto(`/o/${slug}/hr/employees`);

    const panel = page.getByTestId('hr-contract-lifecycle-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('hr-contract-lifecycle-channel-status')).toContainText('Đã nối kênh quản trị');
    await expect(panel.getByTestId('hr-contract-lifecycle-art20-count')).toContainText('Cần chuyển HĐ vô thời hạn: 1');

    await expect(panel.getByTestId('hr-contract-lifecycle-filter-all')).toContainText('Tất cả (3)');
    await expect(panel.getByTestId('hr-contract-lifecycle-filter-fixed_term_expired')).toContainText('Quá hạn HĐ (1)');
    await expect(panel.getByTestId('hr-contract-lifecycle-filter-fixed_term_expiring')).toContainText(
      'Sắp hết hạn 30 ngày (1)',
    );
    await expect(panel.getByTestId('hr-contract-lifecycle-filter-addendum_pending')).toContainText(
      'Chờ phát hành phụ lục (1)',
    );

    const rows = panel.getByTestId('hr-contract-lifecycle-row');
    await expect(rows).toHaveCount(3);

    const expiredRow = rows.filter({ hasText: empExpiredName });
    const expiringRow = rows.filter({ hasText: empExpiringName });
    const addendumRow = rows.filter({ hasText: empAddendumName });

    await expect(expiredRow).toBeVisible();
    await expect(expiredRow.getByTestId('hr-contract-lifecycle-badge-fixed_term_expired')).toBeVisible();
    await expect(expiredRow.getByTestId('hr-contract-lifecycle-art20-badge')).toContainText(
      'Bắt buộc chuyển vô thời hạn (Điều 20(2))',
    );
    await expect(expiredRow.getByTestId('hr-contract-lifecycle-optin-badge')).toContainText('Quản lý đã bật nhận tin');

    await expect(expiringRow).toBeVisible();
    await expect(expiringRow.getByTestId('hr-contract-lifecycle-badge-fixed_term_expiring')).toBeVisible();
    await expect(expiringRow.getByTestId('hr-contract-lifecycle-optin-badge')).toContainText('Kênh quản trị chung');

    await expect(addendumRow).toBeVisible();
    await expect(addendumRow.getByTestId('hr-contract-lifecycle-badge-addendum_pending')).toBeVisible();
    await expect(addendumRow.getByTestId('hr-contract-lifecycle-optin-badge')).toContainText('Quản lý đã bật nhận tin');

    // Verify milestone filter pills.
    await panel.getByTestId('hr-contract-lifecycle-filter-fixed_term_expired').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(empExpiredName);

    await panel.getByTestId('hr-contract-lifecycle-filter-fixed_term_expiring').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(empExpiringName);

    await panel.getByTestId('hr-contract-lifecycle-filter-addendum_pending').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(empAddendumName);

    await panel.getByTestId('hr-contract-lifecycle-filter-all').click();
    await expect(rows).toHaveCount(3);

    // 1st click: queue reminders.
    const sendBtn = panel.getByTestId('hr-contract-lifecycle-send-btn');
    await sendBtn.click();
    const notice = panel.getByTestId('hr-contract-lifecycle-dispatch-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Đã xếp hàng 3 nhắc nhở, trùng lặp bỏ qua 0, thiếu kênh 0.');

    // 2nd click: strictly idempotent via dedupe_key.
    await sendBtn.click();
    await expect(notice).toContainText('Đã xếp hàng 0 nhắc nhở, trùng lặp bỏ qua 3, thiếu kênh 0.');

    // Inspect ludy_hr.chat_delivery in Postgres (race-safe status check, channel routing & zero PII).
    const deliveries = sql<{
      channel_id: string;
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
      status: string;
    }>(
      `SELECT channel_id, recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status
         FROM ludy_hr.chat_delivery
        WHERE org_id = :'orgId'::uuid AND kind = 'contract_lifecycle_reminder'
        ORDER BY dedupe_key ASC`,
      { orgId },
    );
    expect(deliveries).toHaveLength(3);
    for (const d of deliveries) {
      expect(d.kind).toBe('contract_lifecycle_reminder');
      expect(['queued', 'sent', 'skipped'].includes(d.status), `unexpected status ${d.status}`).toBe(true);
      expect(d.dedupe_key.startsWith('contract_rem:')).toBe(true);
      expect(d.deep_link_path.startsWith(`/o/${slug}/hr/employees?employeeId=`)).toBe(true);
      expect(d.deep_link_path.endsWith('&tab=contracts')).toBe(true);
      assertZeroPiiMeta(JSON.stringify(d.summary_meta), [
        empExpiredName,
        empExpiringName,
        empAddendumName,
        '19000000',
        '14000000',
        baseWageAddendum,
        newWageAddendum,
        'luong',
        'lương',
        'salary',
        'cccd',
      ]);
    }
    const expiredDelivery = deliveries.find(
      (d) => d.deep_link_path === `/o/${slug}/hr/employees?employeeId=${empExpiredId}&tab=contracts`,
    );
    const expiringDelivery = deliveries.find(
      (d) => d.deep_link_path === `/o/${slug}/hr/employees?employeeId=${empExpiringId}&tab=contracts`,
    );
    const addendumDelivery = deliveries.find(
      (d) => d.deep_link_path === `/o/${slug}/hr/employees?employeeId=${empAddendumId}&tab=contracts`,
    );
    expect(expiredDelivery?.channel_id).toBe(zaloChannelId);
    expect(expiredDelivery?.recipient_user_id).toBe(ownerUserId);
    expect(addendumDelivery?.channel_id).toBe(zaloChannelId);
    expect(addendumDelivery?.recipient_user_id).toBe(ownerUserId);
    expect(expiringDelivery?.channel_id).toBe(tgChannelId);
    expect(expiringDelivery?.recipient_user_id).toBeNull();

    // Desktop WCAG 2.2 AA scan on contract lifecycle panel.
    expect(await scanPanelA11y(page, 'hr-contract-lifecycle-panel', 'desktop /hr/employees contract lifecycle')).toEqual(
      [],
    );

    // Click Handle button on addendumRow -> opens employee detail + Contracts & Addendums panel.
    await addendumRow.getByTestId('hr-contract-lifecycle-handle-btn').click();
    await expect(page.getByTestId('hr-employee-detail')).toContainText(empAddendumName);
    await expect(page.getByTestId('hr-addendum-panel')).toBeVisible();
  });

  await test.step('2. SME addendum template prefill, 1-click eSign handoff, completed eSign sync & no duplicate employment rows', async () => {
    // Verify direct deep-link URL navigation to ?employeeId=...&tab=contracts opens Addendum panel cleanly.
    await page.goto(`/o/${slug}/hr/employees?employeeId=${empAddendumId}&tab=contracts`);
    await expect(page.getByTestId('hr-employee-detail')).toContainText(empAddendumName);

    const addendumPanel = page.getByTestId('hr-addendum-panel');
    await expect(addendumPanel).toBeVisible();
    // Wait for initial draft row (`PL-01-NHAP`) to load so template sequence picks `PL-LUONG-02` cleanly.
    await expect(addendumPanel.getByTestId('hr-addendum-row')).toHaveCount(1);

    await addendumPanel.getByTestId('hr-addendum-template-select').selectOption('salary_raise');
    const templateHints = addendumPanel.getByTestId('hr-addendum-template-hints');
    await expect(templateHints).toBeVisible();
    await expect(templateHints).toContainText('Cập nhật mức lương mới');
    await expect(addendumPanel.getByTestId('hr-addendum-number')).toHaveValue('PL-LUONG-02');
    await expect(addendumPanel.getByTestId('hr-addendum-summary')).not.toHaveValue('');

    await addendumPanel.getByTestId('hr-addendum-effective-on').fill(todayIso);
    await addendumPanel.getByTestId('hr-addendum-new-pay').fill(newWageAddendum);
    await addendumPanel.getByTestId('hr-addendum-new-title').fill(newTitleAddendum);

    const createAddendumResp = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/hr/addendum/create') && res.request().method() === 'POST',
    );
    await addendumPanel.getByTestId('hr-addendum-issue-now').click();
    expect((await createAddendumResp).status()).toBe(200);

    const issuedRow = addendumPanel.getByTestId('hr-addendum-row').filter({ hasText: 'PL-LUONG-02' });
    await expect(issuedRow).toBeVisible();
    await expect(issuedRow).toContainText('Đã phát hành');

    // Trigger 1-click eSign handoff from UI (`HrContractSignHandoff` -> `hr.addendum.esign.link`).
    const sendEsignBtn = issuedRow.getByTestId('hr-contract-send-esign');
    await expect(sendEsignBtn).toBeVisible();
    const linkRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/rpc/hr/addendum/esign/link') && res.request().method() === 'POST',
    );
    await sendEsignBtn.click();
    const linkResp = await linkRespPromise;
    expect(linkResp.status()).toBe(200);

    await expect(page).toHaveURL(new RegExp(`/o/${slug}/sign/envelopes/[^/]+$`), { timeout: 30_000 });
    linkedEnvelopeId = new URL(page.url()).pathname.split('/').pop() ?? '';
    expect(linkedEnvelopeId).toMatch(/^[0-9a-f-]{36}$/i);

    // Return to employee contracts tab as owner to verify draft envelope keeps sync bar hidden while badge shows pending_sign.
    await page.goto(`/o/${slug}/hr/employees?employeeId=${empAddendumId}&tab=contracts`);
    const issuedRowOwner = page
      .getByTestId('hr-addendum-panel')
      .getByTestId('hr-addendum-row')
      .filter({ hasText: 'PL-LUONG-02' });
    await expect(issuedRowOwner).toBeVisible();
    await expect(issuedRowOwner.getByTestId('hr-contract-sign-status')).toHaveAttribute('data-status', 'draft');
    await expect(issuedRowOwner.getByTestId('hr-addendum-esign-sync-badge')).toHaveAttribute(
      'data-state',
      'pending_sign',
    );
    await expect(page.getByTestId('hr-addendum-esign-sync-bar')).toHaveCount(0);

    // Complete ONLY `ludy_sign.envelope` in DB (leaving `ludy_hr.contract_addendum` 100% untouched).
    exec(
      `BEGIN;
       SET LOCAL session_replication_role = replica;
       UPDATE ludy_sign.envelope
          SET status = 'completed',
              completed_at = now(),
              seal_status = 'sealed',
              sealed_file_id = source_file_id
        WHERE org_id = :'orgId'::uuid
          AND id = :'envelopeId'::uuid;
       COMMIT`,
      { orgId, envelopeId: linkedEnvelopeId },
    );

    // Open in separate browser as the OTHER manager (`admin`) to respect `assertStage6bNotSelfApprover`.
    const adminCtx = await browser.newContext({
      baseURL: new URL(page.url()).origin,
      viewport: { width: 1280, height: 800 },
    });
    try {
      const adminPage = await adminCtx.newPage();
      adminPage.on('pageerror', (err) => pageErrors.push(`adminPage: ${err.message}`));
      await signIn(adminPage, adminEmail);
      await expect(adminPage).toHaveURL(new RegExp(`/o/${slug}/overview$`));
      const adminToken = await requireAccessToken(adminPage);

      await adminPage.goto(`/o/${slug}/hr/employees?employeeId=${empAddendumId}&tab=contracts`);
      const adminAddendumPanel = adminPage.getByTestId('hr-addendum-panel');
      await expect(adminAddendumPanel).toBeVisible();

      const adminIssuedRow = adminAddendumPanel.getByTestId('hr-addendum-row').filter({ hasText: 'PL-LUONG-02' });
      await expect(adminIssuedRow).toBeVisible();
      await expect(adminIssuedRow.getByTestId('hr-contract-sign-status')).toHaveAttribute('data-status', 'completed');
      await expect(adminIssuedRow.getByTestId('hr-addendum-esign-sync-badge')).toHaveAttribute(
        'data-state',
        'pending_sign',
      );

      const syncBar = adminAddendumPanel.getByTestId('hr-addendum-esign-sync-bar');
      await expect(syncBar).toBeVisible();
      const syncBtn = syncBar.getByTestId('hr-addendum-esign-sync-btn');
      await expect(syncBtn).toBeEnabled();

      // Desktop WCAG 2.2 AA scan on addendum panel with sync bar active.
      expect(
        await scanPanelA11y(adminPage, 'hr-addendum-panel', 'desktop /hr/employees addendum panel pre-sync'),
      ).toEqual([]);

      // Click 1-click Sync button -> drives addendum sync into payroll_employment + payroll_employee.job_title.
      const syncRespPromise = adminPage.waitForResponse(
        (res) => res.url().includes('/api/rpc/hr/addendum/esign/sync') && res.request().method() === 'POST',
      );
      await syncBtn.click();
      expect((await syncRespPromise).status()).toBe(200);

      const syncResult = syncBar.getByTestId('hr-addendum-esign-sync-result');
      await expect(syncResult).toBeVisible();
      await expect(syncResult).toContainText(
        'Đã kiểm tra 1 phụ lục: 1 đã đồng bộ lương, 0 từ chối/hủy, 0 xung đột cần xử lý.',
      );

      await expect(adminIssuedRow.getByTestId('hr-addendum-esign-sync-badge')).toHaveAttribute('data-state', 'synced');
      await expect(adminIssuedRow.getByTestId('hr-addendum-void-open')).toHaveCount(0);
      await expect(syncBtn).toBeDisabled();

      // UI employee detail shows updated title & new pay row.
      const detail = adminPage.getByTestId('hr-employee-detail');
      await expect(detail.getByTestId('hr-employee-job-title')).toHaveText(newTitleAddendum);
      await expect(detail.getByTestId('hr-terms-row')).toHaveCount(2);
      await expect(detail.getByTestId('hr-terms-row').filter({ hasText: /21[.,]500[.,]000/ })).toBeVisible();

      // Verify exact DB state: 2 employment rows (initial + synced 21500000.00), updated job_title, linked synced_employment_id.
      const employments = sql<{ id: string; effective_from: string; base_wage: string }>(
        `SELECT id, effective_from::text, base_wage::text
           FROM ludy_hr.payroll_employment
          WHERE org_id = :'orgId'::uuid AND employee_id = :'empId'::uuid
          ORDER BY effective_from ASC, created_at ASC`,
        { orgId, empId: empAddendumId },
      );
      expect(employments).toHaveLength(2);
      expect(employments[0]!.base_wage).toBe('16000000.00');
      expect(employments[1]!.effective_from).toBe(todayIso);
      expect(employments[1]!.base_wage).toBe('21500000.00');

      const empRowsDb = sql<{ job_title: string | null }>(
        `SELECT job_title
           FROM ludy_hr.payroll_employee
          WHERE org_id = :'orgId'::uuid AND id = :'empId'::uuid`,
        { orgId, empId: empAddendumId },
      );
      expect(empRowsDb[0]?.job_title).toBe(newTitleAddendum);

      const addendumDb = sql<{
        esign_status: string | null;
        synced_employment_id: string | null;
        synced_at: string | null;
        signed_pdf_file_id: string | null;
      }>(
        `SELECT esign_status, synced_employment_id, synced_at::text, signed_pdf_file_id
           FROM ludy_hr.contract_addendum
          WHERE org_id = :'orgId'::uuid
            AND employee_id = :'empId'::uuid
            AND addendum_number = 'PL-LUONG-02'`,
        { orgId, empId: empAddendumId },
      );
      expect(addendumDb).toHaveLength(1);
      expect(addendumDb[0]).toMatchObject({
        esign_status: 'completed',
        synced_employment_id: employments[1]!.id,
      });
      expect(addendumDb[0]!.synced_at).toBeTruthy();
      expect(addendumDb[0]!.signed_pdf_file_id).toBeTruthy();

      // Re-running sync via RPC MUST be idempotent and never create duplicate payroll_employment rows.
      const repeatSync = await postRpc(adminPage.request, 'hr/addendum/esign/sync', adminToken, slug, {
        employeeId: empAddendumId,
      });
      expect(repeatSync.status, `repeat sync failed: ${repeatSync.text}`).toBe(200);
      expect((repeatSync.json as { json: { checkedCount: number; syncedCount: number } }).json).toMatchObject({
        checkedCount: 0,
        syncedCount: 0,
      });
      const employmentsAfterRepeat = sql<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = :'orgId'::uuid AND employee_id = :'empId'::uuid`,
        { orgId, empId: empAddendumId },
      );
      expect(employmentsAfterRepeat).toHaveLength(2);

      // Step 3a: 375x812 mobile audit on Addendum panel (with sync result visible).
      await adminPage.setViewportSize({ width: 375, height: 812 });
      await expect(adminAddendumPanel).toBeVisible();
      await assertMinTouchHeight(adminAddendumPanel.getByTestId('hr-addendum-template-select'), 'Addendum template select');
      await assertMinTouchHeight(adminAddendumPanel.getByTestId('hr-addendum-effective-on'), 'Addendum effectiveOn');
      await assertMinTouchHeight(adminAddendumPanel.getByTestId('hr-addendum-new-pay'), 'Addendum newPay');
      await assertMinTouchHeight(adminAddendumPanel.getByTestId('hr-addendum-new-title'), 'Addendum newTitle');
      await assertMinTouchHeight(adminAddendumPanel.getByTestId('hr-addendum-issue-now'), 'Addendum issueNow btn');
      await assertMinTouchHeight(syncBtn, 'Addendum eSign sync btn');
      expect(
        await scanPanelA11y(adminPage, 'hr-addendum-panel', '375px /hr/employees addendum panel'),
      ).toEqual([]);
    } finally {
      await adminCtx.close();
    }
  });

  await test.step('3. 375x812 mobile horizontal overflow, >= 44px touch targets & WCAG 2.2 AA scan on lifecycle panel', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`/o/${slug}/hr/employees`);

    const panel = page.getByTestId('hr-contract-lifecycle-panel');
    await expect(panel).toBeVisible();

    await assertMinTouchHeight(panel.getByTestId('hr-contract-lifecycle-send-btn'), 'Contract lifecycle send btn');
    await assertMinTouchHeight(panel.getByTestId('hr-contract-lifecycle-filter-all'), 'Contract filter all');
    await assertMinTouchHeight(
      panel.getByTestId('hr-contract-lifecycle-filter-fixed_term_expired'),
      'Contract filter fixed_term_expired',
    );
    await assertMinTouchHeight(
      panel.getByTestId('hr-contract-lifecycle-filter-fixed_term_expiring'),
      'Contract filter fixed_term_expiring',
    );
    await assertMinTouchHeight(
      panel.getByTestId('hr-contract-lifecycle-filter-addendum_pending'),
      'Contract filter addendum_pending',
    );
    await assertMinTouchHeight(
      panel.getByTestId('hr-contract-lifecycle-handle-btn').first(),
      'Contract lifecycle handle btn',
    );

    expect(
      await scanPanelA11y(page, 'hr-contract-lifecycle-panel', '375px /hr/employees contract lifecycle'),
    ).toEqual([]);
  });

  expect(pageErrors).toEqual([]);
});
